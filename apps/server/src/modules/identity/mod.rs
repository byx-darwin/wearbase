//! Enterprise authentication, account admission, session and profile verification.

pub mod access;
pub(crate) mod email;
pub(crate) mod enterprise;
pub(crate) mod handler;
pub(crate) mod profile_email;
pub(crate) mod replacement;
mod repository;
pub mod service;
pub(crate) mod totp;
