//! `WearBase` admin server library.
//!
//! Exposes the transport-independent domain, store, and service layers plus
//! the HTTP transport, so integration tests can drive the v0.1 backend without
//! a running process. The binary in `main.rs` wires these into Laravel +
//! Volo-HTTP.

#![allow(
    clippy::multiple_crate_versions,
    reason = "Laravel, Volo, prost, and pbjson use different transitive versions"
)]

pub mod api;
pub mod domain;
pub mod pb;
pub mod pb_http;
pub mod pb_transport;
pub mod proto;
pub mod service;
pub mod short_term;
pub mod sql_store;
pub mod store;
