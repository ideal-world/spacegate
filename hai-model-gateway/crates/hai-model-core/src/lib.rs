//! Pure Rust execution kernel for `hai-model-gateway`.
//!
//! Contains all M1a / M1.5 / M1b data-plane contracts cleanly decoupled from
//! concrete HTTP servers, Redis drivers, and external clients.

pub mod audit;
pub mod binding;
pub mod credentials;
pub mod entry;
pub mod guard;
pub mod pipeline;
pub mod retry;
pub mod selector;
pub mod spool;
pub mod trust;
