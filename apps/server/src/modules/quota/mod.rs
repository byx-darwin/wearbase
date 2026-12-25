//! Per-user and per-endpoint request limits.

pub(crate) mod domain;
pub(crate) mod handler;
pub(crate) mod ratelimit;
mod repository;
pub(crate) mod service;
