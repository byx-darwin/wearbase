//! `WearBase` admin server library.
//!
//! The Laravel application builder is shared by the binary and HTTP tests.
//! The domain and service modules also support tests without a running process.

#![allow(
    clippy::multiple_crate_versions,
    reason = "Laravel, Volo, prost, and pbjson use different transitive versions"
)]

mod admin_bootstrap;
pub mod app;
mod audit_prune;
mod config;
mod deployment;
pub mod domain;
mod http;
mod integration_prune;
mod integrations;
pub mod pb;
pub mod pb_transport;
pub mod proto;
mod routes;
pub mod service;
pub mod short_term;
pub mod sql_store;
pub mod store;
#[cfg(test)]
mod volo_adapter;

pub use http::handlers::{api, pb_http};
pub use integrations::outbound_http;
