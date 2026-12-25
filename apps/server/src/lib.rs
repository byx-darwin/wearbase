//! `WearBase` admin server library.
//!
//! The Laravel application builder is shared by the binary and HTTP tests.
//! Business modules share a process and support tests without a network listener.

#![allow(
    clippy::multiple_crate_versions,
    reason = "Laravel, Volo, prost, and pbjson use different transitive versions"
)]

mod admin_bootstrap;
pub mod app;
mod audit_prune;
mod config;
mod deployment;
mod http;
mod infrastructure;
mod integration_prune;
mod modules;
pub mod pb;
pub mod pb_transport;
pub mod proto;
mod routes;
mod shared;
pub mod volo_adapter;

pub use http::handlers::{api, pb_http};
pub(crate) use infrastructure::integrations;
// Keep the library entry points used by the process and contract tests.
pub use infrastructure::{integrations::outbound_http, short_term, sql_store, store};
pub use shared::{context as service, types as domain};
