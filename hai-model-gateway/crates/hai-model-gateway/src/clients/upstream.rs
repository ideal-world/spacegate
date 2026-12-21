//! Pooled reqwest upstream LLM transport distinguishing `NotDispatched`
//! (pre-transmit connect errors) from `DispatchedUnknown` (TTFT timeout / headerless reset).

use std::time::Duration;

use futures_util::TryStreamExt;
use hai_model_core::pipeline::{
    UpstreamRequest, UpstreamResponse, UpstreamTransport, UpstreamTransportError,
};

#[derive(Clone)]
pub struct ReqwestUpstreamTransport {
    client: reqwest::Client,
}

impl ReqwestUpstreamTransport {
    pub fn new() -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(64)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("failed to build upstream reqwest client: {e}"))?;
        Ok(Self { client })
    }
}

impl UpstreamTransport for ReqwestUpstreamTransport {
    async fn send(
        &self,
        req: UpstreamRequest,
    ) -> Result<UpstreamResponse, UpstreamTransportError> {
        let method = reqwest::Method::from_bytes(req.method.as_str().as_bytes())
            .map_err(|e| UpstreamTransportError::NotDispatched(format!("invalid method: {e}")))?;

        let mut builder = self.client.request(method, req.url).body(req.body);
        for (name, val) in &req.headers {
            builder = builder.header(name, val);
        }

        // Apply TTFT/header timeout cleanly (without capping long-running SSE body read).
        let send_res = tokio::time::timeout(req.timeout, builder.send()).await;

        let resp = match send_res {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => {
                if err.is_connect() || err.is_builder() {
                    return Err(UpstreamTransportError::NotDispatched(format!(
                        "upstream connect failed before dispatch: {err}"
                    )));
                }
                return Err(UpstreamTransportError::DispatchedUnknown(format!(
                    "upstream request failed after dispatch with unknown outcome: {err}"
                )));
            }
            Err(_) => {
                return Err(UpstreamTransportError::DispatchedUnknown(
                    "upstream time-to-first-byte timeout; execution outcome unknown".into(),
                ));
            }
        };

        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let stream = resp
            .bytes_stream()
            .map_err(|e| format!("upstream stream error: {e}"));

        Ok(UpstreamResponse {
            status,
            headers,
            body: Box::pin(stream),
        })
    }
}
