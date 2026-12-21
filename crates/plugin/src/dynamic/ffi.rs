//! Dedicated `unsafe` C ABI v1 boundary for dynamic plugin loading, buffer ownership,
//! instance/context lifetimes, and callback invocations.
//!
//! All raw pointer dereferences, `libloading` symbol lookups, and `extern "C"` callback calls
//! in the dynamic plugin subsystem are isolated in this module to keep memory-safety auditing
//! focused and self-contained.

use std::collections::HashSet;
use std::ffi::c_void;
use std::path::Path;
use std::sync::Arc;

use spacegate_kernel::BoxError;
use spacegate_model::PluginMetaData;
use spacegate_plugin_abi::{
    AbiPluginMeta, AbiRequestAction, AbiResponseAction, SgAbiBytes, SgAbiEntryFn, SgAbiManifestV1, SgAbiOwnedBuffer, SgAbiPluginV1, SG_ABI_ENTRY_SYMBOL, SG_ABI_MAGIC,
    SG_ABI_MAJOR, SG_CAP_REQUEST_PHASE, SG_CAP_RESPONSE_PHASE, SG_CAP_SCHEMA_JSON, SG_HOST_SUPPORTED_CAPS_V1, SG_LEGACY_RUST_REGISTER_SYMBOL, SG_MANIFEST_FLAG_PANIC_UNWIND,
    SG_STATUS_INVALID_ARGUMENT, SG_STATUS_INVALID_CONFIG, SG_STATUS_OK, SG_STATUS_PANICKED, SG_STATUS_RUNTIME_ERROR, SG_STATUS_UNSUPPORTED,
};

use super::runtime::{FfiCallFailure, RuntimeGuards};
use super::types::{DylibLoadError, DylibLoadOptions};

pub(super) type OnRequestFn = unsafe extern "C" fn(
    handle: *mut c_void,
    req_meta_json: SgAbiBytes,
    req_body: SgAbiBytes,
    has_req_body: u8,
    out_action_json: *mut SgAbiOwnedBuffer,
    out_body: *mut SgAbiOwnedBuffer,
    out_req_ctx: *mut *mut c_void,
    out_err: *mut SgAbiOwnedBuffer,
) -> i32;

pub(super) type OnResponseFn = unsafe extern "C" fn(
    handle: *mut c_void,
    req_ctx: *mut c_void,
    resp_meta_json: SgAbiBytes,
    resp_body: SgAbiBytes,
    has_resp_body: u8,
    out_action_json: *mut SgAbiOwnedBuffer,
    out_body: *mut SgAbiOwnedBuffer,
    out_err: *mut SgAbiOwnedBuffer,
) -> i32;

pub(super) type DestroyReqCtxFn = unsafe extern "C" fn(req_ctx: *mut c_void) -> i32;

pub(super) struct LoadedAbiLibrary {
    _library: libloading::Library,
    free_buffer: unsafe extern "C" fn(ptr: *mut u8, len: usize, cap: usize),
}

// SAFETY: `libloading::Library` keeps the loaded shared object mapped for the lifetime of
// `LoadedAbiLibrary`, and `free_buffer` is an immutable function pointer into that library.
unsafe impl Send for LoadedAbiLibrary {}
unsafe impl Sync for LoadedAbiLibrary {}

pub(super) struct LoadedLibraryBundle {
    pub(super) abi_major: u32,
    pub(super) abi_minor: u32,
    pub(super) flags: u64,
    pub(super) plugin_count: usize,
    pub(super) library: Arc<LoadedAbiLibrary>,
    pub(super) descriptors: Vec<ValidatedPluginDescriptor>,
}

struct OwnedAbiBufferGuard {
    lib: Arc<LoadedAbiLibrary>,
    buf: SgAbiOwnedBuffer,
}

impl OwnedAbiBufferGuard {
    fn new(lib: Arc<LoadedAbiLibrary>, buf: SgAbiOwnedBuffer) -> Self {
        Self { lib, buf }
    }

    fn as_slice_checked(&self, max_bytes: Option<usize>, label: &str) -> Result<&[u8], String> {
        if self.buf.len == 0 {
            return Ok(&[]);
        }
        if self.buf.ptr.is_null() {
            return Err(format!("plugin returned null {label} pointer with non-zero length"));
        }
        if self.buf.len > self.buf.cap {
            return Err(format!("plugin returned invalid {label} buffer len {} > cap {}", self.buf.len, self.buf.cap));
        }
        if let Some(limit) = max_bytes {
            if self.buf.len > limit {
                return Err(format!("plugin {label} size {} exceeds configured limit {limit}", self.buf.len));
            }
        }
        // SAFETY: Validated non-null, len <= cap, and alive until `Drop`.
        Ok(unsafe { std::slice::from_raw_parts(self.buf.ptr, self.buf.len) })
    }

    fn to_vec_checked(&self, max_bytes: Option<usize>, label: &str) -> Result<Vec<u8>, String> {
        Ok(self.as_slice_checked(max_bytes, label)?.to_vec())
    }

    fn to_string_lossy_bounded(&self, max_bytes: usize) -> String {
        if self.buf.len == 0 {
            return String::new();
        }
        if self.buf.ptr.is_null() {
            return "plugin returned null error buffer pointer".to_string();
        }
        if self.buf.len > self.buf.cap {
            return format!("plugin returned invalid error buffer len {} > cap {}", self.buf.len, self.buf.cap);
        }
        let clipped = self.buf.len.min(max_bytes);
        // SAFETY: Validated non-null and clipped <= buf.len <= buf.cap.
        let slice = unsafe { std::slice::from_raw_parts(self.buf.ptr, clipped) };
        let mut text = String::from_utf8_lossy(slice).into_owned();
        if self.buf.len > max_bytes {
            text.push_str("...(truncated)");
        }
        text
    }
}

impl Drop for OwnedAbiBufferGuard {
    fn drop(&mut self) {
        if !self.buf.ptr.is_null() && self.buf.cap > 0 {
            // SAFETY: Buffer was allocated by this same plugin library and has not been freed yet.
            unsafe {
                (self.lib.free_buffer)(self.buf.ptr, self.buf.len, self.buf.cap);
            }
            self.buf = SgAbiOwnedBuffer::empty();
        }
    }
}

#[derive(Clone)]
pub(super) struct ValidatedPluginDescriptor {
    pub(super) code: String,
    pub(super) mono: bool,
    pub(super) capabilities: u64,
    pub(super) meta: PluginMetaData,
    #[cfg(feature = "schema")]
    pub(super) schema: Option<schemars::schema::RootSchema>,
    create_instance: unsafe extern "C" fn(config_json: SgAbiBytes, out_handle: *mut *mut c_void, out_err: *mut SgAbiOwnedBuffer) -> i32,
    destroy_instance: unsafe extern "C" fn(handle: *mut c_void) -> i32,
    pub(super) on_request: Option<OnRequestFn>,
    pub(super) on_response: Option<OnResponseFn>,
    pub(super) destroy_req_ctx: Option<DestroyReqCtxFn>,
}

impl ValidatedPluginDescriptor {
    /// Instantiates a validated plugin over the C ABI v1 `create_instance` callback.
    pub(super) fn create_instance_handle(
        &self,
        lib: &Arc<LoadedAbiLibrary>,
        config_bytes: &[u8],
        options: &DylibLoadOptions,
    ) -> Result<Arc<AbiInstanceHandle>, BoxError> {
        let mut raw_handle: *mut c_void = std::ptr::null_mut();
        let mut out_err = SgAbiOwnedBuffer::empty();
        // SAFETY: `config_bytes` is alive for this call and output pointers are valid stack locations.
        let status = unsafe { (self.create_instance)(SgAbiBytes::from_slice(config_bytes), &mut raw_handle, &mut out_err) };
        let err_guard = OwnedAbiBufferGuard::new(lib.clone(), out_err);
        if status != SG_STATUS_OK {
            let detail = err_guard.to_string_lossy_bounded(options.max_error_bytes);
            return Err(format!("[Sg.Plugin.{}] create failed ({}): {}", self.code, status_label(status), detail).into());
        }
        if raw_handle.is_null() {
            return Err(format!("[Sg.Plugin.{}] create succeeded but returned null instance handle", self.code).into());
        }

        Ok(Arc::new(AbiInstanceHandle {
            lib: lib.clone(),
            raw: raw_handle,
            code: self.code.clone(),
            destroy_instance: self.destroy_instance,
            guards: RuntimeGuards::new(options),
        }))
    }
}

pub(super) struct AbiInstanceHandle {
    lib: Arc<LoadedAbiLibrary>,
    raw: *mut c_void,
    code: String,
    destroy_instance: unsafe extern "C" fn(handle: *mut c_void) -> i32,
    pub(super) guards: RuntimeGuards,
}

// SAFETY: The ABI v1 contract requires plugin instances (`DynamicPlugin`) to be `Send + Sync`.
unsafe impl Send for AbiInstanceHandle {}
unsafe impl Sync for AbiInstanceHandle {}

impl AbiInstanceHandle {
    /// Invokes the plugin's `on_request` callback and converts its owned FFI output buffers into
    /// safe Rust types before freeing the plugin-allocated buffers.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn invoke_on_request(
        self: &Arc<Self>,
        on_request: OnRequestFn,
        destroy_req_ctx: Option<DestroyReqCtxFn>,
        req_meta_json: &[u8],
        req_body_bytes: Option<&[u8]>,
        max_action_json_bytes: Option<usize>,
        max_body_bytes: Option<usize>,
        max_error_bytes: usize,
    ) -> Result<(AbiRequestAction, Option<Vec<u8>>, ReqCtxGuard), FfiCallFailure> {
        let mut out_action = SgAbiOwnedBuffer::empty();
        let mut out_body = SgAbiOwnedBuffer::empty();
        let mut out_ctx: *mut c_void = std::ptr::null_mut();
        let mut out_err = SgAbiOwnedBuffer::empty();

        let (body_slice, has_body) = match req_body_bytes {
            Some(bytes) => (SgAbiBytes::from_slice(bytes), 1u8),
            None => (SgAbiBytes::empty(), 0u8),
        };

        // SAFETY: `self` keeps the library and instance alive; all slice/output pointers are valid.
        let status = unsafe {
            on_request(
                self.raw,
                SgAbiBytes::from_slice(req_meta_json),
                body_slice,
                has_body,
                &mut out_action,
                &mut out_body,
                &mut out_ctx,
                &mut out_err,
            )
        };

        let action_guard = OwnedAbiBufferGuard::new(self.lib.clone(), out_action);
        let body_guard = OwnedAbiBufferGuard::new(self.lib.clone(), out_body);
        let err_guard = OwnedAbiBufferGuard::new(self.lib.clone(), out_err);
        let ctx_guard = ReqCtxGuard::new(self.clone(), out_ctx, self.code.clone(), destroy_req_ctx);

        if status != SG_STATUS_OK {
            let detail = format!("on_request failed ({}): {}", status_label(status), err_guard.to_string_lossy_bounded(max_error_bytes));
            return Err(if status == SG_STATUS_PANICKED {
                FfiCallFailure::Panicked(detail)
            } else {
                FfiCallFailure::RuntimeError(detail)
            });
        }
        let action_bytes = action_guard
            .as_slice_checked(max_action_json_bytes, "on_request action JSON")
            .map_err(FfiCallFailure::RuntimeError)?;
        let action: AbiRequestAction = serde_json::from_slice(action_bytes)
            .map_err(|err| FfiCallFailure::RuntimeError(format!("invalid on_request action JSON: {err}")))?;
        let out_body_vec = if body_guard.buf.len > 0 || matches!(action, AbiRequestAction::ShortCircuit { .. }) {
            Some(
                body_guard
                    .to_vec_checked(max_body_bytes, "on_request body")
                    .map_err(FfiCallFailure::RuntimeError)?,
            )
        } else {
            None
        };
        Ok((action, out_body_vec, ctx_guard))
    }

    /// Invokes the plugin's `on_response` callback, consuming ownership of `raw_ctx_addr`
    /// produced by an earlier `invoke_on_request`.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn invoke_on_response(
        &self,
        on_response: OnResponseFn,
        raw_ctx_addr: usize,
        resp_meta_json: &[u8],
        resp_body_bytes: Option<&[u8]>,
        max_action_json_bytes: Option<usize>,
        max_body_bytes: Option<usize>,
        max_error_bytes: usize,
    ) -> Result<(AbiResponseAction, Option<Vec<u8>>), FfiCallFailure> {
        let mut out_action = SgAbiOwnedBuffer::empty();
        let mut out_body = SgAbiOwnedBuffer::empty();
        let mut out_err = SgAbiOwnedBuffer::empty();

        let (body_slice, has_body) = match resp_body_bytes {
            Some(bytes) => (SgAbiBytes::from_slice(bytes), 1u8),
            None => (SgAbiBytes::empty(), 0u8),
        };

        // SAFETY: `self` keeps the library and instance alive; `raw_ctx_addr` is transferred once.
        let status = unsafe {
            on_response(
                self.raw,
                raw_ctx_addr as *mut c_void,
                SgAbiBytes::from_slice(resp_meta_json),
                body_slice,
                has_body,
                &mut out_action,
                &mut out_body,
                &mut out_err,
            )
        };

        let action_guard = OwnedAbiBufferGuard::new(self.lib.clone(), out_action);
        let body_guard = OwnedAbiBufferGuard::new(self.lib.clone(), out_body);
        let err_guard = OwnedAbiBufferGuard::new(self.lib.clone(), out_err);

        if status != SG_STATUS_OK {
            let detail = format!("on_response failed ({}): {}", status_label(status), err_guard.to_string_lossy_bounded(max_error_bytes));
            return Err(if status == SG_STATUS_PANICKED {
                FfiCallFailure::Panicked(detail)
            } else {
                FfiCallFailure::RuntimeError(detail)
            });
        }
        let action_bytes = action_guard
            .as_slice_checked(max_action_json_bytes, "on_response action JSON")
            .map_err(FfiCallFailure::RuntimeError)?;
        let action: AbiResponseAction = serde_json::from_slice(action_bytes)
            .map_err(|err| FfiCallFailure::RuntimeError(format!("invalid on_response action JSON: {err}")))?;
        let out_body_vec = if body_guard.buf.len > 0 {
            Some(
                body_guard
                    .to_vec_checked(max_body_bytes, "on_response body")
                    .map_err(FfiCallFailure::RuntimeError)?,
            )
        } else {
            None
        };
        Ok((action, out_body_vec))
    }
}

impl Drop for AbiInstanceHandle {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            // SAFETY: `self.raw` was created by `create_instance` and is destroyed exactly once here.
            let status = unsafe { (self.destroy_instance)(self.raw) };
            if status != SG_STATUS_OK {
                tracing::error!(
                    plugin = %self.code,
                    status = status_label(status),
                    "dynamic plugin destroy_instance returned error"
                );
            }
            self.raw = std::ptr::null_mut();
        }
    }
}

pub(super) struct ReqCtxGuard {
    _instance: Arc<AbiInstanceHandle>,
    raw: *mut c_void,
    code: String,
    destroy_req_ctx: Option<DestroyReqCtxFn>,
}

// SAFETY: The ABI v1 contract requires `RequestContext: Send`.
unsafe impl Send for ReqCtxGuard {}

impl ReqCtxGuard {
    fn new(instance: Arc<AbiInstanceHandle>, raw: *mut c_void, code: String, destroy_req_ctx: Option<DestroyReqCtxFn>) -> Self {
        Self {
            _instance: instance,
            raw,
            code,
            destroy_req_ctx,
        }
    }

    /// Transfers ownership of the opaque request context pointer (as `usize` so it can cross
    /// into a `spawn_blocking` closure) to `on_response`.
    pub(super) fn take_raw_addr(&mut self) -> usize {
        let ptr = self.raw;
        self.raw = std::ptr::null_mut();
        ptr as usize
    }
}

impl Drop for ReqCtxGuard {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            if let Some(destroy) = self.destroy_req_ctx {
                // SAFETY: `self.raw` was produced by `on_request` and not consumed by `on_response`.
                let status = unsafe { destroy(self.raw) };
                if status != SG_STATUS_OK {
                    tracing::error!(
                        plugin = %self.code,
                        status = status_label(status),
                        "dynamic plugin destroy_req_ctx returned error"
                    );
                }
            }
            self.raw = std::ptr::null_mut();
        }
    }
}

/// Opens a native dynamic library via `libloading`, performs the C ABI v1 manifest handshake,
/// and validates every exported plugin descriptor.
///
/// # Safety
/// Calling `dlopen` executes library initializers and invoking the ABI entry point executes
/// foreign code inside the host process. Only call on trusted binaries that passed preflight.
pub(super) unsafe fn dlopen_and_handshake(display_path: &Path, load_path: &Path, options: &DylibLoadOptions) -> Result<LoadedLibraryBundle, DylibLoadError> {
    let library = libloading::Library::new(load_path).map_err(|err| DylibLoadError::LibraryOpen {
        path: display_path.to_path_buf(),
        reason: err.to_string(),
    })?;

    let entry: libloading::Symbol<'_, SgAbiEntryFn> = match library.get(SG_ABI_ENTRY_SYMBOL) {
        Ok(sym) => sym,
        Err(entry_err) => {
            if library.get::<*const c_void>(SG_LEGACY_RUST_REGISTER_SYMBOL).is_ok() {
                return Err(DylibLoadError::LegacyRustAbiRejected {
                    path: display_path.to_path_buf(),
                });
            }
            return Err(DylibLoadError::MissingEntrySymbol {
                path: display_path.to_path_buf(),
                symbol: String::from_utf8_lossy(SG_ABI_ENTRY_SYMBOL).into_owned(),
                reason: entry_err.to_string(),
            });
        }
    };

    let manifest_ptr = entry();
    let manifest = validate_manifest_header(manifest_ptr, display_path, options)?;
    let free_buffer = manifest.free_buffer;
    let abi_major = manifest.abi_major;
    let abi_minor = manifest.abi_minor;
    let flags = manifest.flags;
    let plugin_count = manifest.plugin_count;

    let loaded_lib = Arc::new(LoadedAbiLibrary {
        _library: library,
        free_buffer,
    });

    let descriptors = extract_plugin_descriptors(manifest, &loaded_lib, options)?;
    Ok(LoadedLibraryBundle {
        abi_major,
        abi_minor,
        flags,
        plugin_count,
        library: loaded_lib,
        descriptors,
    })
}

/// Validates a raw ABI v1 manifest pointer during handshake.
///
/// # Safety
/// `manifest_ptr` must point to a readable [`SgAbiManifestV1`] if non-null.
unsafe fn validate_manifest_header(manifest_ptr: *const SgAbiManifestV1, path: &Path, options: &DylibLoadOptions) -> Result<&'static SgAbiManifestV1, DylibLoadError> {
    if manifest_ptr.is_null() {
        return Err(DylibLoadError::NullManifest { path: path.to_path_buf() });
    }
    let manifest = &*manifest_ptr;
    if manifest.magic != SG_ABI_MAGIC {
        return Err(DylibLoadError::InvalidMagic { actual: manifest.magic });
    }
    let min_size = std::mem::size_of::<SgAbiManifestV1>();
    if (manifest.struct_size as usize) < min_size {
        return Err(DylibLoadError::InvalidManifestSize {
            actual: manifest.struct_size,
            minimum: min_size,
        });
    }
    if manifest.abi_major != SG_ABI_MAJOR {
        return Err(DylibLoadError::UnsupportedAbiMajor {
            plugin_major: manifest.abi_major,
            host_major: SG_ABI_MAJOR,
        });
    }
    let unsupported_mask = manifest.required_host_caps & !SG_HOST_SUPPORTED_CAPS_V1;
    if unsupported_mask != 0 {
        return Err(DylibLoadError::UnsupportedHostCapabilities { unsupported_mask });
    }
    if options.require_unwind_panic && (manifest.flags & SG_MANIFEST_FLAG_PANIC_UNWIND) == 0 {
        return Err(DylibLoadError::AbortPanicStrategyRejected);
    }
    if manifest.plugin_count == 0 || manifest.plugins.is_null() {
        return Err(DylibLoadError::EmptyPluginList);
    }
    Ok(manifest)
}

/// Validates and parses all plugin descriptors in a verified ABI v1 manifest.
///
/// # Safety
/// `manifest` must have already passed [`validate_manifest_header`] and belong to `lib`.
unsafe fn extract_plugin_descriptors(
    manifest: &SgAbiManifestV1,
    lib: &Arc<LoadedAbiLibrary>,
    options: &DylibLoadOptions,
) -> Result<Vec<ValidatedPluginDescriptor>, DylibLoadError> {
    let min_desc_size = std::mem::size_of::<SgAbiPluginV1>();
    let desc_align = std::mem::align_of::<SgAbiPluginV1>();
    let first = &*manifest.plugins;
    let stride = first.struct_size as usize;
    #[allow(unknown_lints, clippy::manual_is_multiple_of)]
    let misaligned = stride % desc_align != 0;
    if stride < min_desc_size || misaligned {
        return Err(DylibLoadError::InvalidPluginDescriptor {
            index: 0,
            reason: format!("invalid descriptor struct_size {stride} (minimum {min_desc_size}, alignment {desc_align})"),
        });
    }

    let mut seen_codes = HashSet::with_capacity(manifest.plugin_count);
    let mut validated = Vec::with_capacity(manifest.plugin_count);

    for index in 0..manifest.plugin_count {
        let ptr = manifest.plugins.cast::<u8>().add(index * stride).cast::<SgAbiPluginV1>();
        let desc = &*ptr;
        if (desc.struct_size as usize) != stride {
            return Err(DylibLoadError::InvalidPluginDescriptor {
                index,
                reason: format!("inconsistent descriptor struct_size {} (expected {stride})", desc.struct_size),
            });
        }
        let code = desc
            .code
            .as_str()
            .map_err(|err| DylibLoadError::InvalidPluginDescriptor {
                index,
                reason: format!("invalid UTF-8 plugin code: {err}"),
            })?
            .trim()
            .to_string();
        if code.is_empty() {
            return Err(DylibLoadError::InvalidPluginDescriptor {
                index,
                reason: "plugin code must not be empty".to_string(),
            });
        }
        if !seen_codes.insert(code.clone()) {
            return Err(DylibLoadError::InvalidPluginDescriptor {
                index,
                reason: format!("duplicate plugin code '{code}' in dynamic library"),
            });
        }
        let unsupported_caps = desc.capabilities & !SG_HOST_SUPPORTED_CAPS_V1;
        if unsupported_caps != 0 {
            return Err(DylibLoadError::UnsupportedHostCapabilities {
                unsupported_mask: unsupported_caps,
            });
        }
        if (desc.capabilities & SG_CAP_REQUEST_PHASE) != 0 && desc.on_request.is_none() {
            return Err(DylibLoadError::InvalidPluginDescriptor {
                index,
                reason: format!("plugin '{code}' declares SG_CAP_REQUEST_PHASE without on_request callback"),
            });
        }
        if (desc.capabilities & SG_CAP_RESPONSE_PHASE) != 0 && desc.on_response.is_none() {
            return Err(DylibLoadError::InvalidPluginDescriptor {
                index,
                reason: format!("plugin '{code}' declares SG_CAP_RESPONSE_PHASE without on_response callback"),
            });
        }
        if (desc.capabilities & SG_CAP_SCHEMA_JSON) != 0 && desc.schema_json.is_none() {
            return Err(DylibLoadError::InvalidPluginDescriptor {
                index,
                reason: format!("plugin '{code}' declares SG_CAP_SCHEMA_JSON without schema_json callback"),
            });
        }
        if (desc.capabilities & (SG_CAP_REQUEST_PHASE | SG_CAP_RESPONSE_PHASE)) == 0 {
            return Err(DylibLoadError::InvalidPluginDescriptor {
                index,
                reason: format!("plugin '{code}' must declare at least one of SG_CAP_REQUEST_PHASE or SG_CAP_RESPONSE_PHASE"),
            });
        }

        let meta_raw = desc.meta_json.as_str().map_err(|err| DylibLoadError::InvalidMetadata {
            code: code.clone(),
            reason: format!("invalid UTF-8: {err}"),
        })?;
        let meta = parse_plugin_meta(&code, meta_raw)?;

        #[cfg(feature = "schema")]
        let schema = load_plugin_schema(&code, desc.schema_json, lib, options)?;
        #[cfg(not(feature = "schema"))]
        let _ = (lib, options);

        validated.push(ValidatedPluginDescriptor {
            code,
            mono: desc.mono != 0,
            capabilities: desc.capabilities,
            meta,
            #[cfg(feature = "schema")]
            schema,
            create_instance: desc.create_instance,
            destroy_instance: desc.destroy_instance,
            on_request: desc.on_request,
            on_response: desc.on_response,
            destroy_req_ctx: desc.destroy_req_ctx,
        });
    }

    Ok(validated)
}

fn parse_plugin_meta(code: &str, raw: &str) -> Result<PluginMetaData, DylibLoadError> {
    if raw.trim().is_empty() {
        return Ok(PluginMetaData::default());
    }
    let abi_meta: AbiPluginMeta = serde_json::from_str(raw).map_err(|err| DylibLoadError::InvalidMetadata {
        code: code.to_string(),
        reason: err.to_string(),
    })?;
    Ok(PluginMetaData {
        title: abi_meta.title.map(Into::into),
        authors: abi_meta.authors.map(Into::into),
        description: abi_meta.description.map(Into::into),
        version: abi_meta.version.map(Into::into),
        homepage: abi_meta.homepage.map(Into::into),
        repository: abi_meta.repository.map(Into::into),
    })
}

#[cfg(feature = "schema")]
fn load_plugin_schema(
    code: &str,
    schema_fn: Option<unsafe extern "C" fn(out_buf: *mut SgAbiOwnedBuffer, out_err: *mut SgAbiOwnedBuffer) -> i32>,
    lib: &Arc<LoadedAbiLibrary>,
    options: &DylibLoadOptions,
) -> Result<Option<schemars::schema::RootSchema>, DylibLoadError> {
    let Some(schema_fn) = schema_fn else {
        return Ok(None);
    };
    let mut out_buf = SgAbiOwnedBuffer::empty();
    let mut out_err = SgAbiOwnedBuffer::empty();
    // SAFETY: `out_buf` and `out_err` are valid writable stack locations.
    let status = unsafe { schema_fn(&mut out_buf, &mut out_err) };
    let buf_guard = OwnedAbiBufferGuard::new(lib.clone(), out_buf);
    let err_guard = OwnedAbiBufferGuard::new(lib.clone(), out_err);
    if status != SG_STATUS_OK {
        return Err(DylibLoadError::SchemaLoadFailed {
            code: code.to_string(),
            reason: format!("status {}: {}", status_label(status), err_guard.to_string_lossy_bounded(options.max_error_bytes)),
        });
    }
    let bytes = buf_guard
        .as_slice_checked(options.max_action_json_bytes, "schema_json")
        .map_err(|reason| DylibLoadError::SchemaLoadFailed {
            code: code.to_string(),
            reason,
        })?;
    if bytes.is_empty() {
        return Ok(None);
    }
    let schema: schemars::schema::RootSchema = serde_json::from_slice(bytes).map_err(|err| DylibLoadError::SchemaLoadFailed {
        code: code.to_string(),
        reason: err.to_string(),
    })?;
    Ok(Some(schema))
}

pub(super) fn status_label(status: i32) -> &'static str {
    match status {
        SG_STATUS_OK => "OK",
        SG_STATUS_INVALID_CONFIG => "INVALID_CONFIG",
        SG_STATUS_INVALID_ARGUMENT => "INVALID_ARGUMENT",
        SG_STATUS_RUNTIME_ERROR => "RUNTIME_ERROR",
        SG_STATUS_PANICKED => "PANICKED",
        SG_STATUS_UNSUPPORTED => "UNSUPPORTED",
        _ => "UNKNOWN",
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use spacegate_plugin_abi::{SgAbiStr, SG_ABI_MINOR};

    use super::*;

    unsafe extern "C" fn noop_free(_ptr: *mut u8, _len: usize, _cap: usize) {}

    unsafe extern "C" fn dummy_create(_config: SgAbiBytes, _out_handle: *mut *mut c_void, _out_err: *mut SgAbiOwnedBuffer) -> i32 {
        SG_STATUS_OK
    }

    unsafe extern "C" fn dummy_destroy(_handle: *mut c_void) -> i32 {
        SG_STATUS_OK
    }

    unsafe extern "C" fn dummy_on_request(
        _handle: *mut c_void,
        _req_meta_json: SgAbiBytes,
        _req_body: SgAbiBytes,
        _has_req_body: u8,
        _out_action_json: *mut SgAbiOwnedBuffer,
        _out_body: *mut SgAbiOwnedBuffer,
        _out_req_ctx: *mut *mut c_void,
        _out_err: *mut SgAbiOwnedBuffer,
    ) -> i32 {
        SG_STATUS_OK
    }

    fn sample_plugin() -> SgAbiPluginV1 {
        SgAbiPluginV1 {
            struct_size: std::mem::size_of::<SgAbiPluginV1>() as u32,
            mono: 0,
            _reserved: [0; 3],
            capabilities: SG_CAP_REQUEST_PHASE,
            code: SgAbiStr::from_static("sample"),
            meta_json: SgAbiStr::empty(),
            schema_json: None,
            create_instance: dummy_create,
            destroy_instance: dummy_destroy,
            on_request: Some(dummy_on_request),
            on_response: None,
            destroy_req_ctx: None,
        }
    }

    fn sample_manifest(plugins: *const SgAbiPluginV1) -> SgAbiManifestV1 {
        SgAbiManifestV1 {
            magic: SG_ABI_MAGIC,
            struct_size: std::mem::size_of::<SgAbiManifestV1>() as u32,
            abi_major: SG_ABI_MAJOR,
            abi_minor: SG_ABI_MINOR,
            _reserved: 0,
            flags: SG_MANIFEST_FLAG_PANIC_UNWIND,
            required_host_caps: SG_CAP_REQUEST_PHASE,
            provided_caps: SG_CAP_REQUEST_PHASE,
            plugin_count: 1,
            plugins,
            free_buffer: noop_free,
        }
    }

    #[test]
    fn handshake_rejects_bad_magic_major_caps_and_abort_panic() {
        let plugin = sample_plugin();
        let path = PathBuf::from("test.so");
        let opts = DylibLoadOptions::default();

        let mut bad_magic = sample_manifest(&plugin);
        bad_magic.magic = *b"BADMAGIC";
        assert!(matches!(unsafe { validate_manifest_header(&bad_magic, &path, &opts) }, Err(DylibLoadError::InvalidMagic { .. })));

        let mut bad_major = sample_manifest(&plugin);
        bad_major.abi_major = SG_ABI_MAJOR + 1;
        assert!(matches!(unsafe { validate_manifest_header(&bad_major, &path, &opts) }, Err(DylibLoadError::UnsupportedAbiMajor { .. })));

        let mut bad_caps = sample_manifest(&plugin);
        bad_caps.required_host_caps = 1u64 << 60;
        assert!(matches!(
            unsafe { validate_manifest_header(&bad_caps, &path, &opts) },
            Err(DylibLoadError::UnsupportedHostCapabilities { .. })
        ));

        let mut abort_panic = sample_manifest(&plugin);
        abort_panic.flags = 0;
        assert!(matches!(unsafe { validate_manifest_header(&abort_panic, &path, &opts) }, Err(DylibLoadError::AbortPanicStrategyRejected)));

        let relaxed = DylibLoadOptions {
            require_unwind_panic: false,
            ..Default::default()
        };
        assert!(unsafe { validate_manifest_header(&abort_panic, &path, &relaxed) }.is_ok());
    }
}
