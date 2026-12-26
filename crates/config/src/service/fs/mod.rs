use std::{
    collections::HashSet,
    ffi::{OsStr, OsString},
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};
pub mod model;
use spacegate_model::{BoxError, BoxResult, Config, ConfigItem, PluginConfig, PluginInstanceId};
use tokio::sync::{Mutex, RwLock};

use crate::service::{config_format::ConfigFormat, decode_stored_plugin_config, encode_stored_plugin_config};

pub const GATEWAY_DIR: &str = "gateway";
pub const ROUTE_DIR: &str = "route";
pub const PLUGIN_DIR: &str = "plugin";
pub const MODULE_FILE_NAME: &str = "config";
/// # Filesystem Configuration Backend
///
/// ## Structure
/// ``` no_rust
/// |- config.json
/// |- plugin/
/// |  |- plugin_code.json
/// |- gateway/
/// |  |- admin/
/// |  |  |- config.json
/// |  |  |- route/
/// |  |  |  |- static.json
/// |  |  |  |- api.json
/// |  |- app.json
///
/// ```
#[derive(Debug, Clone)]
pub struct Fs<F> {
    pub dir: Arc<Path>,
    pub format: F,
    pub buffer: Arc<Mutex<Vec<u8>>>,
    pub prev_retrieve_time: Arc<RwLock<SystemTime>>,
    pub cached: Arc<RwLock<Config>>,
    // /// None for always expire
    // pub cache_expire: Option<Duration>,
}

impl<F> Fs<F>
where
    F: ConfigFormat,
{
    pub fn entrance_config_path(&self) -> PathBuf {
        self.dir.join(MODULE_FILE_NAME).with_extension(self.format.extension())
    }

    pub async fn collect_config(&self) -> Result<Config, BoxError> {
        tracing::trace!("retrieve config");
        // main config file
        let mut config = {
            let main_config: Config = self.format.de(&tokio::fs::read(self.entrance_config_path()).await?)?;
            main_config
        };
        // collect plugin
        for plugin in self.collect_plugin_configs().await? {
            config.plugins.insert(plugin.id, plugin.spec);
        }
        // collect gateway
        {
            let dir_path = self.gateway_dir();
            let ext = self.format.extension();
            let gateway_dir = match tokio::fs::read_dir(&dir_path).await {
                Ok(directory) => Some(directory),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(error.into()),
            };
            if let Some(mut gateway_dir) = gateway_dir {
                let mut gateway_names = HashSet::new();
                while let Some(entry) = gateway_dir.next_entry().await? {
                    let path = entry.path();
                    if (path.is_file() && path.extension() == Some(ext)) || path.is_dir() {
                        if let Some(gateway_name) = path.file_stem().and_then(OsStr::to_str) {
                            tracing::debug!("detected entry {gateway_name}");
                            gateway_names.insert(gateway_name.to_string());
                        }
                    }
                }
                for gateway_name in gateway_names {
                    if let Some(gateway) = self.collect_gateway_item_config(&gateway_name).await? {
                        config.gateways.insert(gateway_name, gateway);
                    }
                }
            }
        }
        tracing::trace!("config: {config:?}");
        Ok(config)
    }

    pub async fn save_config(&self, config: Config) -> Result<(), BoxError> {
        crate::service::validate_config(&config)?;
        // save config
        let Config {
            plugins,
            gateways,
            api_port,
            observability,
        } = config;
        let main_config_to_save: Config = Config {
            api_port,
            observability,
            ..Default::default()
        };
        let b_main_config = self.format.ser(&main_config_to_save)?;
        tokio::fs::write(self.entrance_config_path(), &b_main_config).await?;
        if !plugins.is_empty() {
            tokio::fs::create_dir_all(self.plugin_dir()).await?;
            for (id, spec) in plugins.into_inner().into_iter() {
                let path = self.plugin_path(&id);
                let b_spec = self.format.ser(&spec)?;
                tokio::fs::write(&path, &b_spec).await?;
            }
        }
        for (gateway_name, item) in gateways.into_iter() {
            let dir = self.gateway_dir().join(&gateway_name);
            tokio::fs::create_dir_all(dir).await?;
            let gateway_path = self.gateway_main_config_path(&gateway_name);
            let b_gateway = self.format.ser(&ConfigItem {
                gateway: item.gateway,
                ..Default::default()
            })?;
            tokio::fs::write(&gateway_path, &b_gateway).await?;
            let route_dir_path = self.routes_dir(&gateway_name);
            tokio::fs::create_dir_all(&route_dir_path).await?;
            for (route_name, route) in item.routes.into_iter() {
                let route_path = self.route_path(&gateway_name, &route_name);
                let b_route = self.format.ser(&route)?;
                tokio::fs::write(&route_path, &b_route).await?;
            }
        }
        Ok(())
    }

    /// 读取单个插件文件，同时兼容旧版裸 spec 文件。
    pub async fn read_plugin_config(&self, id: &PluginInstanceId) -> Result<Option<PluginConfig>, BoxError> {
        let path = self.plugin_path(id);
        match tokio::fs::read(path).await {
            Ok(bytes) => {
                let config = self.format.de::<serde_json::Value>(&bytes).and_then(|value| decode_stored_plugin_config(id, value, false)).map_err(|error| -> BoxError {
                    Box::new(crate::service::InvalidConfigItem {
                        name: id.to_string(),
                        error: error.to_string(),
                    })
                })?;
                Ok(Some(config))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// 收集插件管理配置，保留展示名称等不进入运行时 spec 的字段。
    pub async fn collect_plugin_configs(&self) -> Result<Vec<PluginConfig>, BoxError> {
        let ext = self.format.extension();
        let mut plugins = Vec::new();
        let mut plugin_dir = match tokio::fs::read_dir(self.plugin_dir()).await {
            Ok(directory) => directory,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(plugins),
            Err(error) => return Err(error.into()),
        };
        while let Some(entry) = plugin_dir.next_entry().await? {
            let path = entry.path();
            if !path.is_file() || path.extension() != Some(ext) {
                continue;
            }
            let Some(file_stem) = path.file_stem().and_then(OsStr::to_str) else {
                continue;
            };
            let id = PluginInstanceId::from_file_stem(file_stem);
            let value = self.format.de::<serde_json::Value>(&tokio::fs::read(path).await?)?;
            plugins.push(decode_stored_plugin_config(&id, value, false)?);
        }
        Ok(plugins)
    }

    /// 写回插件管理配置，文件名始终由稳定实例 ID 决定。
    async fn save_plugin_configs(&self, plugins: Vec<PluginConfig>) -> Result<(), BoxError> {
        if plugins.is_empty() {
            return Ok(());
        }
        tokio::fs::create_dir_all(self.plugin_dir()).await?;
        for plugin in plugins {
            let path = self.plugin_path(&plugin.id);
            let bytes = self.format.ser(&encode_stored_plugin_config(plugin)?)?;
            tokio::fs::write(path, bytes).await?;
        }
        Ok(())
    }

    pub async fn collect_gateway_item_config(&self, gateway_name: &str) -> Result<Option<ConfigItem>, BoxError> {
        let ext = self.format.extension();
        let Some(mut main_config) = self.read_gateway_config(gateway_name).await? else {
            return Ok(None);
        };
        let route_dir = match tokio::fs::read_dir(self.routes_dir(gateway_name)).await {
            Ok(directory) => Some(directory),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        if let Some(mut route_dir) = route_dir {
            while let Some(entry) = route_dir.next_entry().await? {
                let path = entry.path();
                if path.is_file() && path.extension() == Some(ext) {
                    let Some(route_name) = path.file_stem().and_then(OsStr::to_str) else { continue };
                    let route = self.format.de::<spacegate_model::SgRoute>(&tokio::fs::read(&path).await?)?;
                    main_config.routes.insert(route_name.to_string(), route);
                }
            }
        }
        Ok(Some(main_config))
    }

    pub(crate) async fn read_gateway_config(&self, gateway_name: &str) -> Result<Option<ConfigItem>, BoxError> {
        for path in [self.gateway_main_config_path(gateway_name), self.legacy_gateway_config_path(gateway_name)] {
            match tokio::fs::read(path).await {
                Ok(bytes) => return Ok(Some(self.format.de(&bytes)?)),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(None)
    }

    pub async fn retrieve_cached<M, T>(&self, map: M) -> BoxResult<T>
    where
        M: FnOnce(&Config) -> T,
    {
        let config = self.collect_config().await?;
        let result = map(&config);
        Ok(result)
    }
    pub async fn modify_cached<M>(&self, map: M) -> BoxResult<()>
    where
        M: FnOnce(&mut Config) -> BoxResult<()>,
    {
        let display_names = self.collect_plugin_configs().await?.into_iter().map(|plugin| (plugin.id, plugin.display_name)).collect::<std::collections::HashMap<_, _>>();
        let mut config = self.collect_config().await?;
        map(&mut config)?;
        let plugins = config
            .plugins
            .clone()
            .into_inner()
            .into_iter()
            .map(|(id, spec)| PluginConfig {
                display_name: display_names.get(&id).cloned().flatten(),
                id,
                spec,
            })
            .collect();
        self.clear_config_dir().await?;
        self.save_config(config).await?;
        self.save_plugin_configs(plugins).await?;
        Ok(())
    }

    async fn clear_config_dir(&self) -> BoxResult<()> {
        tokio::fs::create_dir_all(&self.dir).await?;
        let mut entries = tokio::fs::read_dir(&self.dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            let path = entry.path();
            let file_type = entry.file_type().await?;
            if file_type.is_dir() {
                tokio::fs::remove_dir_all(path).await?;
            } else {
                tokio::fs::remove_file(path).await?;
            }
        }
        Ok(())
    }

    pub fn new<P: AsRef<Path>>(dir: P, format: F) -> Self {
        Self {
            buffer: Default::default(),
            dir: Arc::from(dir.as_ref().to_owned()),
            format,
            prev_retrieve_time: Arc::new(RwLock::new(SystemTime::UNIX_EPOCH)),
            cached: Default::default(), // cache: RwLock::new(None),
                                        // cache_expire: None,
        }
    }
    pub async fn clear_cache(&self) {
        *self.prev_retrieve_time.write().await = SystemTime::UNIX_EPOCH;
    }
    pub fn gateway_suffix(&self) -> OsString {
        let mut ext = OsString::from(GATEWAY_DIR);
        ext.push(OsStr::from_bytes(b"."));
        ext.push(self.format.extension());
        ext
    }

    pub fn gateway_dir(&self) -> PathBuf {
        self.dir.join(GATEWAY_DIR)
    }
    pub fn gateway_main_config_path(&self, gateway_name: &str) -> PathBuf {
        self.gateway_dir().join(gateway_name).join(MODULE_FILE_NAME).with_extension(self.format.extension())
    }

    /// Returns the legacy flat gateway configuration path kept for backward-compatible reads.
    pub fn legacy_gateway_config_path(&self, gateway_name: &str) -> PathBuf {
        self.gateway_dir().join(gateway_name).with_extension(self.format.extension())
    }

    /// Selects the persisted gateway configuration path without migrating legacy files during an update.
    pub fn existing_gateway_config_path(&self, gateway_name: &str) -> Option<PathBuf> {
        let current = self.gateway_main_config_path(gateway_name);
        if current.exists() {
            Some(current)
        } else {
            let legacy = self.legacy_gateway_config_path(gateway_name);
            legacy.exists().then_some(legacy)
        }
    }

    pub fn routes_dir(&self, gateway_name: &str) -> PathBuf {
        self.gateway_dir().join(gateway_name).join(ROUTE_DIR)
    }

    pub fn route_path(&self, gateway_name: &str, route_name: &str) -> PathBuf {
        self.routes_dir(gateway_name).join(route_name).with_extension(self.format.extension())
    }

    pub fn plugin_dir(&self) -> PathBuf {
        self.dir.join(PLUGIN_DIR)
    }

    pub fn plugin_path(&self, id: &PluginInstanceId) -> PathBuf {
        let file_name = format!("{}.{}", id.as_file_stem(), self.format.extension().to_string_lossy());
        self.plugin_dir().join(file_name)
    }
    pub fn extract_gateway_name_from_route_dir(&self, path: &Path) -> Option<String> {
        if path.file_name()? == OsStr::from_bytes(ROUTE_DIR.as_bytes()) {
            path.parent()?.file_name().and_then(OsStr::to_str).map(|f| f.to_string())
        } else {
            None
        }
    }
    pub fn extract_route_name(&self, path: &Path) -> Option<(String, String)> {
        let gateway_name = self.extract_gateway_name_from_route_dir(path.parent()?)?;
        if path.extension()? == self.format.extension() {
            let route_name = path.file_stem().and_then(OsStr::to_str).map(|f| f.to_string())?;
            Some((gateway_name, route_name))
        } else {
            None
        }
    }
}

mod create;
mod delete;
mod discovery;
mod listen;
mod retrieve;
mod update;

#[cfg(test)]
mod tests {
    use super::Fs;
    use crate::service::{config_format::Json, Create, Delete, Retrieve, Update};
    use serde_json::json;
    use spacegate_model::{Config, PluginConfig, PluginInstanceId, PluginInstanceName, SgGateway, SgHttpRoute, SgRoute};
    use std::{
        fs,
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn temp_config_dir(name: &str) -> PathBuf {
        let unique = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("spacegate-config-{name}-{unique}"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("config.json"), serde_json::to_vec(&Config::default()).unwrap()).unwrap();
        dir
    }

    fn named_wasm(name: &str) -> PluginInstanceId {
        PluginInstanceId {
            code: "wasm".into(),
            name: PluginInstanceName::Named { name: name.to_string() },
        }
    }

    fn test_gateway(name: &str) -> SgGateway {
        SgGateway {
            name: name.to_string(),
            ..Default::default()
        }
    }

    fn test_route(name: &str) -> SgRoute {
        SgHttpRoute {
            route_name: name.to_string(),
            ..Default::default()
        }
        .into()
    }

    #[test]
    fn route_report_separates_bad_items_and_propagates_io_errors() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let dir = temp_config_dir("route-report");
            let backend = Fs::new(&dir, Json::default());
            backend.create_config_item_gateway("edge", test_gateway("edge")).await.unwrap();
            backend.create_config_item_route("edge", "good", test_route("good")).await.unwrap();
            fs::write(backend.route_path("edge", "bad"), b"not-json").unwrap();
            let report = backend.retrieve_config_item_route_report("edge").await.unwrap();
            assert!(report.routes.contains_key("good"));
            assert_eq!(report.invalid_routes[0].name, "bad");
            assert!(backend.retrieve_config_item_all_routes("edge").await.is_err());
            fs::remove_dir_all(backend.routes_dir("edge")).unwrap();
            fs::write(backend.routes_dir("edge"), b"not-a-directory").unwrap();
            assert!(backend.retrieve_config_item_route_report("edge").await.is_err());
            fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn invalid_writes_do_not_modify_persisted_config() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let directory = temp_config_dir("write-validation");
            let backend = Fs::new(&directory, Json::default());
            backend.create_config_item_gateway("edge", test_gateway("edge")).await.unwrap();
            backend.create_config_item_route("edge", "orders", test_route("orders")).await.unwrap();
            let original = fs::read(backend.route_path("edge", "orders")).unwrap();
            assert!(backend.update_config_item_route("edge", "orders", test_route("")).await.is_err());
            assert_eq!(fs::read(backend.route_path("edge", "orders")).unwrap(), original);
            assert!(backend.create_config_item_gateway("../bad", test_gateway("../bad")).await.is_err());
            assert!(backend.create_plugin(PluginConfig::new(named_wasm("bad"), json!(false))).await.is_err());
            assert!(!backend.plugin_path(&named_wasm("bad")).exists());
            fs::remove_dir_all(directory).unwrap();
        });
    }

    #[test]
    fn fs_named_plugin_file_keeps_full_stem() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let dir = temp_config_dir("named-plugin");
            let fs_backend = Fs::new(&dir, Json::default());
            let id = named_wasm("third-party-authn");

            fs_backend
                .create_plugin(PluginConfig {
                    id: id.clone(),
                    display_name: None,
                    spec: json!({ "plugin_name": "authn" }),
                })
                .await
                .unwrap();

            assert!(dir.join("plugin/wasm.third-party-authn.json").exists());
            assert!(!dir.join("plugin/wasm.json").exists());
            let got = fs_backend.retrieve_plugin(&id).await.unwrap().unwrap();
            assert_eq!(got.id, id);
            assert_eq!(got.spec["plugin_name"], "authn");

            fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn fs_delete_plugin_only_removes_target_plugin_file() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let dir = temp_config_dir("delete-plugin");
            let fs_backend = Fs::new(&dir, Json::default());
            let first = named_wasm("first");
            let second = named_wasm("second");

            fs_backend
                .create_plugin(PluginConfig {
                    id: first.clone(),
                    display_name: None,
                    spec: json!({ "plugin_name": "first" }),
                })
                .await
                .unwrap();
            fs_backend
                .create_plugin(PluginConfig {
                    id: second.clone(),
                    display_name: None,
                    spec: json!({ "plugin_name": "second" }),
                })
                .await
                .unwrap();
            fs_backend.delete_plugin(&first).await.unwrap();

            assert!(!dir.join("plugin/wasm.first.json").exists());
            assert!(dir.join("plugin/wasm.second.json").exists());
            assert!(dir.join("config.json").exists());
            assert!(fs_backend.retrieve_plugin(&second).await.unwrap().is_some());

            fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn plugin_display_name_round_trips_without_changing_fs_path() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let dir = temp_config_dir("plugin-display-name");
            let fs_backend = Fs::new(&dir, Json::default());
            let id = named_wasm("third-party-authn");

            fs_backend
                .create_plugin(PluginConfig {
                    id: id.clone(),
                    display_name: Some("  生产鉴权  ".to_string()),
                    spec: json!({ "plugin_name": "authn" }),
                })
                .await
                .unwrap();

            let path = dir.join("plugin/wasm.third-party-authn.json");
            let stored: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            let got = fs_backend.retrieve_plugin(&id).await.unwrap().unwrap();

            assert_eq!(stored["_spacegate_format"], "plugin_config_v1");
            assert_eq!(got.display_name.as_deref(), Some("生产鉴权"));
            assert_eq!(got.spec, json!({ "plugin_name": "authn" }));
            assert_eq!(fs_backend.plugin_path(&id), path);

            fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn plugin_display_name_reads_legacy_raw_spec() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let dir = temp_config_dir("legacy-plugin-spec");
            let fs_backend = Fs::new(&dir, Json::default());
            let id = named_wasm("legacy-authn");
            fs::create_dir_all(dir.join("plugin")).unwrap();
            fs::write(fs_backend.plugin_path(&id), serde_json::to_vec(&json!({ "plugin_name": "legacy" })).unwrap()).unwrap();

            let got = fs_backend.retrieve_plugin(&id).await.unwrap().unwrap();

            assert_eq!(got.display_name, None);
            assert_eq!(got.spec, json!({ "plugin_name": "legacy" }));

            fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn plugin_display_name_survives_fs_config_rewrite() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let dir = temp_config_dir("plugin-display-name-rewrite");
            let fs_backend = Fs::new(&dir, Json::default());
            let id = named_wasm("rewrite-authn");
            fs_backend
                .create_plugin(PluginConfig {
                    id: id.clone(),
                    display_name: Some("生产鉴权".to_string()),
                    spec: json!({ "plugin_name": "authn" }),
                })
                .await
                .unwrap();

            fs_backend.modify_cached(|_| Ok(())).await.unwrap();

            let got = fs_backend.retrieve_plugin(&id).await.unwrap().unwrap();
            assert_eq!(got.display_name.as_deref(), Some("生产鉴权"));
            assert_eq!(got.spec, json!({ "plugin_name": "authn" }));

            fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn fs_route_update_only_writes_the_target_route_file() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let dir = temp_config_dir("route-update");
            let fs_backend = Fs::new(&dir, Json::default());
            fs_backend.create_config_item_gateway("gateway-a", test_gateway("gateway-a")).await.unwrap();
            fs_backend.create_config_item_route("gateway-a", "route-a", test_route("route-a")).await.unwrap();
            fs_backend.create_config_item_route("gateway-a", "route-b", test_route("route-b")).await.unwrap();

            let main_config_before = fs::read(dir.join("config.json")).unwrap();
            let sibling_route_before = fs::read(dir.join("gateway/gateway-a/route/route-b.json")).unwrap();
            let marker_path = dir.join("operator-managed-marker.txt");
            fs::write(&marker_path, b"must not be removed by a route update").unwrap();

            fs_backend.update_config_item_route("gateway-a", "route-a", test_route("route-a-updated")).await.unwrap();

            assert_eq!(fs::read(dir.join("config.json")).unwrap(), main_config_before);
            assert_eq!(fs::read(dir.join("gateway/gateway-a/route/route-b.json")).unwrap(), sibling_route_before);
            assert!(marker_path.exists());
            let route = fs_backend.retrieve_config_item_route("gateway-a", "route-a").await.unwrap().unwrap();
            assert_eq!(route.route_name(), "route-a-updated");

            fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn fs_route_delete_keeps_sibling_routes_and_gateway_config() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let dir = temp_config_dir("route-delete");
            let fs_backend = Fs::new(&dir, Json::default());
            fs_backend.create_config_item_gateway("gateway-a", test_gateway("gateway-a")).await.unwrap();
            fs_backend.create_config_item_route("gateway-a", "route-a", test_route("route-a")).await.unwrap();
            fs_backend.create_config_item_route("gateway-a", "route-b", test_route("route-b")).await.unwrap();
            let marker_path = dir.join("operator-managed-marker.txt");
            fs::write(&marker_path, b"must not be removed by a route delete").unwrap();

            fs_backend.delete_config_item_route("gateway-a", "route-a").await.unwrap();

            assert!(!dir.join("gateway/gateway-a/route/route-a.json").exists());
            assert!(dir.join("gateway/gateway-a/route/route-b.json").exists());
            assert!(dir.join("gateway/gateway-a/config.json").exists());
            assert!(marker_path.exists());
            assert_eq!(fs_backend.retrieve_config_item_route_names("gateway-a").await.unwrap(), vec!["route-b"]);

            fs::remove_dir_all(dir).unwrap();
        });
    }
}
