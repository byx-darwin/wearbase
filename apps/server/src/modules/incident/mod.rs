//! Incident capture, diagnosis dispatch and human review.

pub(crate) mod agent;
pub(crate) mod handler;
pub(crate) mod monitor;
mod repository;

pub(crate) use repository::{Capture, matches_deployment};
pub(crate) mod service;
pub(crate) mod socket;
