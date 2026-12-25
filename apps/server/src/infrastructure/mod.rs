//! Persistence backends, short-lived state and external clients.

pub(crate) mod integrations;
pub mod short_term;
pub mod sql_store;
pub mod store;
