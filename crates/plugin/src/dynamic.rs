//! Versioned C ABI dynamic library plugin loader for SpaceGate.
//!
//! Dynamic libraries are loaded at startup via [`PluginRepository::register_dylib`] /
//! [`PluginRepository::reload_dylib_dirs`], or explicitly at runtime via the two-step
//! confirmation API ([`PluginRepository::preview_dylib_reload`] followed by
//! [`PluginRepository::confirm_reload_dylib_dirs`]).
//!
//! # Module Layout
//! - `types`: public configuration, preview/report DTOs, error types, and repository state.
//! - `preflight`: static pre-`dlopen` binary/symbol verification and SHA-256 hashing.
//! - `ffi`: dedicated `unsafe` C ABI v1 boundary (`libloading`, manifest handshake, buffer/handle
//!   lifetimes, and callback invocation).
//! - `runtime`: safe runtime guards (optional concurrency/timeout/circuit breaker) and HTTP <-> ABI
//!   payload translation.
//!
//! # Core Safeguards (Zero False Positives by Default)
//! 1. **Versioned C ABI v1 handshake + `catch_unwind`**: eliminates Rust ABI/feature layout
//!    mismatches (`SIGSEGV`) and prevents Rust panics from terminating the gateway process.
//! 2. **Pre-`dlopen` static check**: rejects unambiguous format/architecture mismatches and legacy
//!    `extern "Rust"` `register`-only libraries before `dlopen`, while deferring non-standard or
//!    sectionless valid binaries to the loader to avoid false positives.
//! 3. **Built-in plugin code protection**: dynamic libraries cannot overwrite built-in/static
//!    plugin codes (e.g. `auth`, `hai-auth`, `hai-quota`, `limit`, `wasm`).
//! 4. **Optional opt-in hardening** (disabled by default to avoid breaking valid slow/large plugins):
//!    - `SPACEGATE_DYLIB_ALLOWLIST`: SHA-256 hex allowlist
//!    - `SPACEGATE_DYLIB_CALL_TIMEOUT_MS`: per-call FFI timeout
//!    - `SPACEGATE_DYLIB_MAX_CONCURRENT_CALLS`: per-instance blocking call concurrency cap
//!    - `SPACEGATE_DYLIB_CB_THRESHOLD` / `SPACEGATE_DYLIB_CB_COOLDOWN_MS`: circuit breaker (counts
//!      only panics and timeouts, never normal plugin business errors)
//!    - `SPACEGATE_DYLIB_MAX_FILE_BYTES` / `SPACEGATE_DYLIB_MAX_BODY_BYTES`: optional size caps

mod ffi;
mod preflight;
mod runtime;
mod types;

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use spacegate_kernel::BoxResult;
pub use spacegate_plugin_abi as abi;
use spacegate_plugin_abi::SG_ABI_ENTRY_SYMBOL;

use self::ffi::dlopen_and_handshake;
use self::preflight::{preflight_library_file, sha256_hex, StaticSymbolProbe};
use self::runtime::build_plugin_definition;
pub(crate) use self::types::DylibRegistryState;
use self::types::{LoadedDylibRecord, PendingConfirmation, CONFIRM_TOKEN_TTL_SECS};
pub use self::types::{
    DylibCandidateStatus, DylibConfirmError, DylibLoadError, DylibLoadOptions, DylibReloadCandidate, DylibReloadFileResult, DylibReloadPreview, DylibReloadReport,
    DylibReloadRequest, DylibReloadResponse,
};
use crate::PluginDefinitionObject;

/// Deprecated macro for the legacy unsafe `extern "Rust"` plugin registration mechanism.
///
/// New native dynamic plugins must implement [`spacegate_plugin_abi::DynamicPlugin`] and export
/// themselves with [`spacegate_plugin_abi::export_dynamic_plugins!`].
#[deprecated(note = "use spacegate_plugin_abi::export_dynamic_plugins! with DynamicPlugin for versioned C ABI safety")]
#[macro_export]
macro_rules! dynamic_lib {
    ($(
        $(#[$m:meta])*
        $Type:ty
    ),*) => {
        #[no_mangle]
        pub extern "Rust" fn register(repo: &$crate::PluginRepository) {
            $(
                $(#[$m])*
                repo.register::<$Type>();
            )*
        }
    };
}

enum LoadOutcome {
    Unchanged {
        codes: Vec<String>,
        sha256: String,
    },
    Loaded {
        abi_major: u32,
        abi_minor: u32,
        flags: u64,
        plugin_count: usize,
        registered_codes: Vec<String>,
        sha256: String,
    },
}

fn is_platform_dylib_path(path: &Path) -> bool {
    let Some(file_name) = path.file_name().and_then(OsStr::to_str) else {
        return false;
    };
    if file_name.starts_with('.') {
        return false;
    }
    let ext = path.extension();
    if cfg!(target_os = "windows") {
        ext == Some(OsStr::new("dll"))
    } else if cfg!(target_os = "macos") {
        ext == Some(OsStr::new("dylib"))
    } else {
        ext == Some(OsStr::new("so"))
    }
}

fn stage_updated_library(original: &Path, sha256: &str) -> Result<PathBuf, DylibLoadError> {
    let staging_dir = std::env::temp_dir().join(format!("spacegate-dylib-staging-{}", std::process::id()));
    std::fs::create_dir_all(&staging_dir).map_err(|err| DylibLoadError::StagingFailed {
        path: original.to_path_buf(),
        reason: err.to_string(),
    })?;
    let base_name = original.file_name().and_then(OsStr::to_str).unwrap_or("plugin.so");
    let short_hash = &sha256[..sha256.len().min(12)];
    let staged = staging_dir.join(format!("{short_hash}-{base_name}"));
    std::fs::copy(original, &staged).map_err(|err| DylibLoadError::StagingFailed {
        path: original.to_path_buf(),
        reason: err.to_string(),
    })?;
    Ok(staged)
}

fn log_dylib_info(path: &Path, abi_major: u32, abi_minor: u32, flags: u64, plugin_count: usize, sha256: &str, registered_codes: &[String]) {
    let short_hash = &sha256[..sha256.len().min(12)];
    if tracing::dispatcher::has_been_set() {
        tracing::info!(
            path = %path.display(),
            abi_major,
            abi_minor,
            flags,
            plugin_count,
            sha256 = short_hash,
            plugins = ?registered_codes,
            "loaded native dynamic plugin library via C ABI v1"
        );
    } else {
        // Some binaries (e.g. HAI gateway) scan PLUGIN_DIR before installing the global
        // tracing subscriber; fall back to stderr so load diagnostics stay visible.
        eprintln!(
            "[Sg.Plugin.Dylib] INFO loaded native dynamic plugin library {} (abi=v{}.{}, flags=0x{:x}, sha256={}, plugins={:?})",
            path.display(),
            abi_major,
            abi_minor,
            flags,
            short_hash,
            registered_codes
        );
    }
}

fn log_dylib_warn(path: &Path, err: &DylibLoadError) {
    if tracing::dispatcher::has_been_set() {
        tracing::warn!(
            path = %path.display(),
            error = %err,
            "failed to load native dynamic plugin library"
        );
    } else {
        eprintln!(
            "[Sg.Plugin.Dylib] WARN failed to load native dynamic plugin library {}: {}",
            path.display(),
            err
        );
    }
}

fn reload_risk_warnings(candidates: &[DylibReloadCandidate]) -> Vec<String> {
    let mut warnings = vec![
        "原生 .so 动态插件在网关同一进程内执行，无操作系统级内存隔离，仅可加载可信来源的产物；不可信第三方扩展请使用 WASM 插件。".to_string(),
        "C ABI v1 握手与 catch_unwind 可防止 ABI 布局错位和普通 Rust panic 导致崩溃，但无法隔离原生代码的 SIGSEGV、abort() 或进程内存访问。".to_string(),
    ];
    if candidates.iter().any(|c| c.status == DylibCandidateStatus::Upgrade) {
        warnings.push("检测到同名动态库热升级：新版本将复制到独立 staging 文件加载，旧库代码页会驻留内存直至存量实例/进程退出；建议仅在受控窗口执行。".to_string());
    }
    warnings
}

fn compute_confirm_token(candidates: &[DylibReloadCandidate]) -> String {
    let mut raw = String::from("sg-dylib-confirm-v1:");
    for c in candidates {
        let status = match c.status {
            DylibCandidateStatus::New => "new",
            DylibCandidateStatus::Upgrade => "upgrade",
            DylibCandidateStatus::Unchanged => "unchanged",
            DylibCandidateStatus::Rejected => "rejected",
        };
        let hash = c.sha256.as_deref().unwrap_or("-");
        raw.push_str(&c.path);
        raw.push('|');
        raw.push_str(status);
        raw.push('|');
        raw.push_str(hash);
        raw.push('\n');
    }
    sha256_hex(raw.as_bytes())
}

impl crate::PluginRepository {
    /// Registers a directory to be scanned for dynamic plugin libraries on startup or via the
    /// explicit two-step reload API.
    pub fn register_dylib_dir<P: AsRef<Path>>(&self, dir: P) {
        let path = dir.as_ref().to_path_buf();
        if path.as_os_str().is_empty() {
            return;
        }
        if let Ok(mut state) = self.dylib_state.lock() {
            if !state.dirs.contains(&path) {
                state.dirs.push(path);
            }
        }
    }

    /// Registers plugin directories from `PLUGIN_DIR` / `PLUGINS` environment variables when no
    /// directories have been explicitly registered yet.
    pub fn register_dylib_dirs_from_env(&self) {
        let already_configured = self.dylib_state.lock().map(|s| !s.dirs.is_empty()).unwrap_or(false);
        if already_configured {
            return;
        }
        for key in ["PLUGIN_DIR", "PLUGINS"] {
            if let Ok(raw) = std::env::var(key) {
                for dir in raw.split(',').map(str::trim).filter(|d| !d.is_empty()) {
                    self.register_dylib_dir(dir);
                }
            }
        }
    }

    fn collect_candidate_paths(&self) -> (Vec<PathBuf>, Vec<PathBuf>) {
        let dirs = self.dylib_state.lock().map(|s| s.dirs.clone()).unwrap_or_default();
        let mut candidates = Vec::new();
        for dir in &dirs {
            let Ok(entries) = std::fs::read_dir(dir) else {
                continue;
            };
            let mut paths: Vec<PathBuf> = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.is_file() && is_platform_dylib_path(path))
                .collect();
            paths.sort();
            candidates.extend(paths);
        }
        (dirs, candidates)
    }

    fn scan_candidates_static(&self, options: &DylibLoadOptions) -> (Vec<PathBuf>, Vec<DylibReloadCandidate>) {
        let (dirs, paths) = self.collect_candidate_paths();
        let loaded_snapshot = self.dylib_state.lock().map(|s| s.loaded_by_path.clone()).unwrap_or_default();
        let mut results = Vec::with_capacity(paths.len());

        for path in paths {
            let canonical = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            let path_str = canonical.display().to_string();
            let file_size = std::fs::metadata(&canonical).map(|m| m.len()).unwrap_or(0);

            match preflight_library_file(&canonical, options.max_file_bytes) {
                Err(reason) => results.push(DylibReloadCandidate {
                    path: path_str,
                    file_size,
                    sha256: None,
                    status: DylibCandidateStatus::Rejected,
                    reason: Some(reason),
                }),
                Ok(info) => {
                    let sha = info.sha256_hex;
                    if let Some(ref allowlist) = options.allowed_sha256 {
                        if !allowlist.contains(&sha) {
                            results.push(DylibReloadCandidate {
                                path: path_str,
                                file_size: info.file_size,
                                sha256: Some(sha),
                                status: DylibCandidateStatus::Rejected,
                                reason: Some("sha256 not in SPACEGATE_DYLIB_ALLOWLIST".to_string()),
                            });
                            continue;
                        }
                    }
                    match info.probe {
                        StaticSymbolProbe::LegacyRustRegisterOnly => {
                            results.push(DylibReloadCandidate {
                                path: path_str,
                                file_size: info.file_size,
                                sha256: Some(sha),
                                status: DylibCandidateStatus::Rejected,
                                reason: Some("legacy unsafe extern \"Rust\" plugin ('register' symbol without spacegate_plugin_abi_v1)".to_string()),
                            });
                            continue;
                        }
                        StaticSymbolProbe::MissingEntrySymbol => {
                            results.push(DylibReloadCandidate {
                                path: path_str,
                                file_size: info.file_size,
                                sha256: Some(sha),
                                status: DylibCandidateStatus::Rejected,
                                reason: Some("missing required ABI symbol 'spacegate_plugin_abi_v1'".to_string()),
                            });
                            continue;
                        }
                        StaticSymbolProbe::HasAbiV1Entry | StaticSymbolProbe::DeferredToLoader => {}
                    }

                    let status = match loaded_snapshot.get(&canonical) {
                        Some(existing) if existing.sha256 == sha => DylibCandidateStatus::Unchanged,
                        Some(_) => DylibCandidateStatus::Upgrade,
                        None => DylibCandidateStatus::New,
                    };
                    results.push(DylibReloadCandidate {
                        path: path_str,
                        file_size: info.file_size,
                        sha256: Some(sha),
                        status,
                        reason: None,
                    });
                }
            }
        }

        (dirs, results)
    }

    /// Step 1 of explicit runtime reload: statically inspects plugin directories (without calling
    /// `dlopen`), returns candidate details, risk warnings, and a short-lived `confirm_token`.
    pub fn preview_dylib_reload(&self) -> DylibReloadPreview {
        self.preview_dylib_reload_with_options(&DylibLoadOptions::default())
    }

    /// Step 1 of explicit runtime reload with custom [`DylibLoadOptions`].
    pub fn preview_dylib_reload_with_options(&self, options: &DylibLoadOptions) -> DylibReloadPreview {
        self.register_dylib_dirs_from_env();
        let (dirs, candidates) = self.scan_candidates_static(options);
        let pending_changes = candidates
            .iter()
            .filter(|c| matches!(c.status, DylibCandidateStatus::New | DylibCandidateStatus::Upgrade))
            .count();
        let confirm_token = compute_confirm_token(&candidates);
        let warnings = reload_risk_warnings(&candidates);

        if let Ok(mut state) = self.dylib_state.lock() {
            state.pending_confirm = Some(PendingConfirmation {
                token: confirm_token.clone(),
                expires_at: Instant::now() + Duration::from_secs(CONFIRM_TOKEN_TTL_SECS),
            });
        }

        DylibReloadPreview {
            dirs: dirs.into_iter().map(|d| d.display().to_string()).collect(),
            candidates,
            pending_changes,
            confirm_token,
            expires_in_secs: CONFIRM_TOKEN_TTL_SECS,
            warnings,
        }
    }

    /// Step 2 of explicit runtime reload: verifies the confirmation token against the live plugin
    /// directory contents (preventing TOCTOU swaps) and executes [`Self::reload_dylib_dirs`].
    pub fn confirm_reload_dylib_dirs(&self, confirm_token: &str) -> Result<DylibReloadReport, DylibConfirmError> {
        self.confirm_reload_dylib_dirs_with_options(confirm_token, DylibLoadOptions::default())
    }

    /// Step 2 of explicit runtime reload with custom [`DylibLoadOptions`].
    pub fn confirm_reload_dylib_dirs_with_options(&self, confirm_token: &str, options: DylibLoadOptions) -> Result<DylibReloadReport, DylibConfirmError> {
        let token = confirm_token.trim();
        if token.is_empty() {
            return Err(DylibConfirmError::MissingOrInvalidToken);
        }
        {
            let Ok(mut state) = self.dylib_state.lock() else {
                return Err(DylibConfirmError::MissingOrInvalidToken);
            };
            let Some(pending) = state.pending_confirm.as_ref() else {
                return Err(DylibConfirmError::MissingOrInvalidToken);
            };
            if Instant::now() > pending.expires_at {
                state.pending_confirm = None;
                return Err(DylibConfirmError::TokenExpired);
            }
            if pending.token != token {
                return Err(DylibConfirmError::MissingOrInvalidToken);
            }
        }

        // Re-verify live directory fingerprint to prevent file swaps between preview and confirm.
        let (_, current_candidates) = self.scan_candidates_static(&options);
        let live_token = compute_confirm_token(&current_candidates);
        if live_token != token {
            if let Ok(mut state) = self.dylib_state.lock() {
                state.pending_confirm = None;
            }
            return Err(DylibConfirmError::CandidatesChanged);
        }

        // Consume one-time token before loading.
        if let Ok(mut state) = self.dylib_state.lock() {
            state.pending_confirm = None;
        }

        Ok(self.reload_dylib_dirs_with_options(options))
    }

    /// Incrementally scans all registered dynamic plugin directories using default options.
    pub fn reload_dylib_dirs(&self) -> DylibReloadReport {
        self.reload_dylib_dirs_with_options(DylibLoadOptions::default())
    }

    /// Incrementally scans all registered dynamic plugin directories with custom [`DylibLoadOptions`].
    pub fn reload_dylib_dirs_with_options(&self, options: DylibLoadOptions) -> DylibReloadReport {
        let dirs = self.dylib_state.lock().map(|s| s.dirs.clone()).unwrap_or_default();
        let mut report = DylibReloadReport::default();

        for dir in dirs {
            let entries = match std::fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(err) => {
                    if tracing::dispatcher::has_been_set() {
                        tracing::warn!(dir = %dir.display(), error = %err, "skipping unreadable dynamic plugin directory");
                    } else {
                        eprintln!("[Sg.Plugin.Dylib] WARN skipping unreadable plugin dir {}: {err}", dir.display());
                    }
                    continue;
                }
            };

            let mut candidate_paths: Vec<PathBuf> = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.is_file() && is_platform_dylib_path(path))
                .collect();
            candidate_paths.sort();

            for path in candidate_paths {
                // SAFETY: Every candidate passes pre-`dlopen` binary/symbol preflight, optional
                // SHA-256 allowlist, ABI handshake, and built-in plugin code protection.
                match unsafe { self.load_dylib_inner(&path, options.clone()) } {
                    Ok(LoadOutcome::Unchanged { codes, sha256 }) => {
                        report.skipped_unchanged += 1;
                        report.results.push(DylibReloadFileResult {
                            path: path.display().to_string(),
                            status: "unchanged".to_string(),
                            codes,
                            sha256: Some(sha256),
                            error: None,
                        });
                    }
                    Ok(LoadOutcome::Loaded {
                        abi_major,
                        abi_minor,
                        flags,
                        plugin_count,
                        registered_codes,
                        sha256,
                    }) => {
                        log_dylib_info(&path, abi_major, abi_minor, flags, plugin_count, &sha256, &registered_codes);
                        report.updated_codes.extend(registered_codes.clone());
                        report.results.push(DylibReloadFileResult {
                            path: path.display().to_string(),
                            status: "loaded".to_string(),
                            codes: registered_codes,
                            sha256: Some(sha256),
                            error: None,
                        });
                    }
                    Err(err) => {
                        report.rejected_count += 1;
                        log_dylib_warn(&path, &err);
                        report.results.push(DylibReloadFileResult {
                            path: path.display().to_string(),
                            status: "rejected".to_string(),
                            codes: Vec::new(),
                            sha256: None,
                            error: Some(err.to_string()),
                        });
                    }
                }
            }
        }

        report
    }

    /// Loads a native dynamic plugin library using the versioned SpaceGate C ABI v1 with default
    /// handshake options.
    ///
    /// # Safety
    /// Loading native code from disk executes library initializers and FFI callbacks inside the
    /// host process. Only load trusted plugin binaries.
    pub unsafe fn register_dylib<P: AsRef<OsStr>>(&self, path: P) -> BoxResult<()> {
        self.register_dylib_with_options(path, DylibLoadOptions::default())
    }

    /// Loads a native dynamic plugin library using the versioned SpaceGate C ABI v1 with custom
    /// [`DylibLoadOptions`].
    ///
    /// # Safety
    /// See [`Self::register_dylib`].
    pub unsafe fn register_dylib_with_options<P: AsRef<OsStr>>(&self, path: P, options: DylibLoadOptions) -> BoxResult<()> {
        let path_buf = PathBuf::from(path.as_ref());
        match self.load_dylib_inner(&path_buf, options) {
            Ok(LoadOutcome::Unchanged { codes, .. }) => {
                if tracing::dispatcher::has_been_set() {
                    tracing::debug!(path = %path_buf.display(), plugins = ?codes, "dynamic plugin library unchanged; skipping reload");
                }
                Ok(())
            }
            Ok(LoadOutcome::Loaded {
                abi_major,
                abi_minor,
                flags,
                plugin_count,
                registered_codes,
                sha256,
            }) => {
                log_dylib_info(&path_buf, abi_major, abi_minor, flags, plugin_count, &sha256, &registered_codes);
                Ok(())
            }
            Err(err) => {
                log_dylib_warn(&path_buf, &err);
                Err(Box::new(err))
            }
        }
    }

    unsafe fn load_dylib_inner(&self, path: &Path, options: DylibLoadOptions) -> Result<LoadOutcome, DylibLoadError> {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());

        // Step 1: Pre-`dlopen` file & static binary/symbol preflight.
        let preflight = preflight_library_file(&canonical, options.max_file_bytes).map_err(|reason| DylibLoadError::PreflightFailed {
            path: canonical.clone(),
            reason,
        })?;
        let sha256 = preflight.sha256_hex;

        // Step 2: Optional SHA-256 trust allowlist enforcement.
        if let Some(ref allowlist) = options.allowed_sha256 {
            if !allowlist.contains(&sha256) {
                return Err(DylibLoadError::UntrustedLibraryHash {
                    path: canonical,
                    sha256,
                });
            }
        }

        // Step 3: Deduplicate unchanged libraries; stage in-place upgrades to avoid overwriting mapped pages.
        let mut needs_staging = false;
        if let Ok(state) = self.dylib_state.lock() {
            if let Some(existing) = state.loaded_by_path.get(&canonical) {
                if existing.sha256 == sha256 {
                    return Ok(LoadOutcome::Unchanged {
                        codes: existing.codes.clone(),
                        sha256,
                    });
                }
                needs_staging = true;
            }
        }

        // Step 4: Static symbol rejection before `dlopen` when export table unambiguously proves mismatch.
        match preflight.probe {
            StaticSymbolProbe::LegacyRustRegisterOnly => {
                return Err(DylibLoadError::LegacyRustAbiRejected { path: canonical });
            }
            StaticSymbolProbe::MissingEntrySymbol => {
                return Err(DylibLoadError::MissingEntrySymbol {
                    path: canonical,
                    symbol: String::from_utf8_lossy(SG_ABI_ENTRY_SYMBOL).into_owned(),
                    reason: "symbol absent from static export table (rejected before dlopen)".to_string(),
                });
            }
            StaticSymbolProbe::HasAbiV1Entry | StaticSymbolProbe::DeferredToLoader => {}
        }

        // Step 5: Stage in-place upgraded binaries to an immutable temp path before `dlopen`.
        let (load_path, staged_path) = if needs_staging {
            let staged = stage_updated_library(&canonical, &sha256)?;
            (staged.clone(), Some(staged))
        } else {
            (canonical.clone(), None)
        };

        let bundle = match dlopen_and_handshake(&canonical, &load_path, &options) {
            Ok(bundle) => bundle,
            Err(err) => {
                if let Some(staged) = staged_path {
                    let _ = std::fs::remove_file(staged);
                }
                return Err(err);
            }
        };

        let definitions: Vec<PluginDefinitionObject> = bundle
            .descriptors
            .into_iter()
            .map(|desc| build_plugin_definition(desc, bundle.library.clone(), options.clone()))
            .collect();

        // Step 6: Protect built-in/static plugins from being hijacked by a dynamic `.so`.
        let registered_codes: Vec<String> = definitions.iter().map(|def| def.code.to_string()).collect();
        {
            let plugins_guard = self.plugins.read().expect("SgPluginRepository register error");
            let state_guard = self.dylib_state.lock().expect("SgPluginRepository dylib state lock");
            for code in &registered_codes {
                if plugins_guard.contains_key(code) && !state_guard.dylib_owned_codes.contains(code) {
                    let err = DylibLoadError::ProtectedPluginCodeConflict {
                        path: canonical.clone(),
                        code: code.clone(),
                    };
                    drop(state_guard);
                    drop(plugins_guard);
                    if let Some(staged) = staged_path {
                        let _ = std::fs::remove_file(staged);
                    }
                    return Err(err);
                }
            }
        }

        // Step 7: Commit validated plugin definitions and record fingerprints.
        for def in definitions {
            self.register_custom(def);
        }
        if let Ok(mut state) = self.dylib_state.lock() {
            for code in &registered_codes {
                state.dylib_owned_codes.insert(code.clone());
            }
            state.loaded_by_path.insert(
                canonical,
                LoadedDylibRecord {
                    sha256: sha256.clone(),
                    codes: registered_codes.clone(),
                },
            );
            if let Some(staged) = staged_path {
                state.staging_files.push(staged);
            }
        }

        Ok(LoadOutcome::Loaded {
            abi_major: bundle.abi_major,
            abi_minor: bundle.abi_minor,
            flags: bundle.flags,
            plugin_count: bundle.plugin_count,
            registered_codes,
            sha256,
        })
    }
}
