//! Administrative users, roles, permissions and menu grants.

pub(crate) mod confirmation;
pub(crate) mod handler;
pub(crate) mod menu_rules;
mod permission;

pub use permission::Permission;
mod repository;
pub(crate) mod role_change;
pub(crate) mod role_grants;
pub(crate) mod security;
pub mod service;
pub(crate) mod user_directory;
