use std::sync::{atomic::AtomicU64, Arc};

use axum::{
    extract::{self, State},
    http::{Method, StatusCode},
    middleware::Next,
    response::Response,
};

use crate::AppState;
#[derive(Debug, Clone, Default)]
pub struct Version {
    pub version: Arc<AtomicU64>,
}

impl Version {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn update(&self) -> u64 {
        self.version.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.version.load(std::sync::atomic::Ordering::Relaxed)
    }
    pub fn equal(&self, version: u64) -> bool {
        self.version.load(std::sync::atomic::Ordering::Relaxed) == version
    }
    pub fn fetch(&self) -> u64 {
        self.version.load(std::sync::atomic::Ordering::Relaxed)
    }
}

pub async fn version_control<B>(State(state): State<AppState<B>>, request: extract::Request, next: Next) -> Response {
    const CLIENT_HEADER: &str = "X-Client-Version";
    const SERVER_HEADER: &str = "X-Server-Version";
    // do something with `request`...
    let client_version = request.headers().get(CLIENT_HEADER).and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).unwrap_or_default();
    let method = request.method().clone();
    if requires_version_control(&method, request.uri().path()) {
        if state.version.equal(client_version) {
            // up to date, update version
            state.version.update();
        } else {
            // out of date, tell client to update
            return Response::builder()
                .status(StatusCode::CONFLICT)
                .header(SERVER_HEADER, state.version.fetch())
                .body(axum::body::Body::empty())
                .expect("should be valid response");
        }
    }
    let version = state.version.fetch();
    let mut response = next.run(request).await;
    if method == Method::GET {
        response.headers_mut().insert(SERVER_HEADER, version.into());
    }
    response
}

fn requires_version_control(method: &Method, path: &str) -> bool {
    if method != Method::DELETE && method != Method::POST && method != Method::PUT {
        return false;
    }
    let is_read_only_post =
        path.ends_with("/wasm/schema/preview") || path.ends_with("/reload/dylibs/preview") || path == "/refresh" || path.ends_with("/plugin/refresh");
    !is_read_only_post
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wasm_schema_preview_post_is_read_only_and_skips_version_control() {
        assert!(!requires_version_control(&Method::POST, "/wasm/schema/preview"));
        assert!(!requires_version_control(&Method::POST, "/plugin/wasm/schema/preview"));
        assert!(!requires_version_control(&Method::POST, "/discovery/instance/reload/dylibs/preview"));
        assert!(requires_version_control(&Method::POST, "/discovery/instance/reload/dylibs"));
    }

    #[test]
    fn plugin_cache_refresh_post_is_read_only_and_skips_version_control() {
        assert!(!requires_version_control(&Method::POST, "/refresh"));
        assert!(!requires_version_control(&Method::POST, "/plugin/refresh"));
    }

    #[test]
    fn config_mutations_still_require_version_control() {
        assert!(requires_version_control(&Method::POST, "/config/plugin"));
        assert!(requires_version_control(&Method::PUT, "/config/plugin"));
        assert!(requires_version_control(&Method::DELETE, "/config/plugin"));
        assert!(!requires_version_control(&Method::GET, "/config/plugin"));
    }
}
