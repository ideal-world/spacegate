# hai-model-gateway

Standalone enterprise LLM inference data-plane service implementing the **SpaceGate edge + `hai-model-gateway` model data-plane** architecture (`Hai-Gateway-M1契约冻结规范.md` v1.3 & `Hai-Gateway-模型数据面与ModelE协同架构方案.md` v2.4).

## Workspace Layout (Pure Core Crates + Thin Server Shell)

| Crate | Role | Runtime Dependencies |
| --- | --- | --- |
| `crates/hai-llm-protocol` | Pure Rust LLM protocol codec: `LlmProtocol` snake_case enum, 11-field `ModelCapabilityDescriptor`, zero-AST byte-span `RewritePlan`, `OpenAI Responses ↔ OpenAI Chat Completions` converter (incl. `reasoning_content`, Codex freeform `custom` / `apply_patch`, `previous_response_id` rejection), deterministic error renderers, `SseUsageTap` + O(1) `UsageEstimator` | Zero gateway/HTTP/Redis dependencies (`bytes`, `serde`, `serde_json` only) |
| `crates/hai-quota-core` | Concurrency, QPS, and priority-lane (`P0 > P1 > P2`) sync queue speaking the exact legacy SpaceGate 5-key `asset.lua` + `bootstrap.lua` Redis protocol, stripped of JSON `RewritePlan` and single-`AssetRecord` coupling | `tokio`, `redis`, `sha2`, `uuid` |
| `crates/hai-model-core` | Pure Rust execution engine kernel: HMAC-SHA256 edge trust (`§1.4`), 5+1 entry classifier (incl. `/queue/status`), `ModelAssetBindingV2` (`hai:model_binding:v2:*`), `cred_upsert.lua` monotonic floor, `Asia/Shanghai` `first_available` selector, 4-state evidence-based retry, protocol-aware output guard, immutable audit envelope + local RWO PVC Spool | Zero HTTP server framework dependencies |
| `crates/hai-model-gateway` | Thin Axum server binary + Redis/Hub/Upstream/S3/Observe clients, `/healthz`, `/readyz`, `/metrics`, and G1–G16 automated gate test suite | `axum`, `reqwest`, `redis`, `tokio` |

## Quick Start

```bash
# Run all unit tests and M1a / M1.5 / M1b gate tests (G1-G16)
cargo test --workspace

# Optional: run real Redis Lua integration tests (cred_upsert.lua + asset.lua G7/G8/G9)
TEST_REDIS_URL=redis://127.0.0.1:6379/0 cargo test --test redis_integration -- --ignored

# Start service locally
HAI_MGW_CONFIG=./config.example.toml cargo run -p hai-model-gateway
```
