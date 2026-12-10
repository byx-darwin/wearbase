//! Laravel route groups and their middleware boundaries.

pub(crate) mod api;
pub(crate) mod pb;

use laravel::{config::Config, routing::Routing};

use crate::{deployment::Deployment, http::handlers::operations};

pub(crate) fn register(routing: &mut Routing, config: &Config) {
    let version = config.section::<Deployment>().version.clone();

    routing.routes(|routes| {
        routes.get("/health", operations::health);
        routes.get("/stream", || async { operations::streamed_response() });
    });
    routing.routes(pb::register);
    routing.api(api::register);
    routing.api(move |routes| {
        routes.get("/version", move || std::future::ready(version.clone()));
    });
    routing.web(|routes| {
        routes.get("/session", operations::session_counter);
    });
}
