//! Rebuild the server when migrations change and generate Rust types from the
//! `wearbase.admin.v1` protobuf IDL shared with the Web frontend.

use std::{env, fs, path::PathBuf};

// Build scripts are synchronous, so `std::fs::read` is the only way to load the
// descriptor set prost-build wrote; tokio's async counterpart is unusable here.
#[allow(
    clippy::disallowed_methods,
    reason = "build scripts run synchronously and cannot await tokio::fs::read"
)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo::rerun-if-changed=../../database/migrations");
    println!("cargo::rerun-if-changed=database/queue-migrations");
    println!("cargo::rerun-if-changed=../../proto");

    let proto_root = PathBuf::from("../../proto");
    let protos = [
        "wearbase/admin/v1/identity.proto",
        "wearbase/admin/v1/iam.proto",
        "wearbase/admin/v1/integrations.proto",
        "wearbase/admin/v1/observability.proto",
        "google/rpc/status.proto",
    ]
    .iter()
    .map(|path| proto_root.join(path))
    .collect::<Vec<_>>();

    let out_dir = PathBuf::from(env::var("OUT_DIR")?);
    let descriptor_path = out_dir.join("wearbase.admin.v1.bin");

    let mut config = prost_build::Config::new();
    // Fall back to a vendored `protoc` when the environment does not provide
    // one, so CI and developer machines without `protobuf-compiler` still build.
    if env::var_os("PROTOC").is_none() {
        config.protoc_executable(protoc_bin_vendored::protoc_bin_path()?);
    }
    config.skip_debug([
        ".wearbase.admin.v1.StorageCredentials",
        ".wearbase.admin.v1.SmtpCredentials",
    ]);
    config.file_descriptor_set_path(&descriptor_path);
    config.compile_protos(&protos, &[&proto_root])?;

    let descriptor_set = fs::read(&descriptor_path)?;
    // Keep compatibility with existing v1 clients. New monitoring inputs reject
    // arbitrary project selectors, query languages and nested unknown rule fields.
    let strict = [
        ".wearbase.admin.v1.MonitorQuery",
        ".wearbase.admin.v1.AlertQuery",
        ".wearbase.admin.v1.AlertRule",
    ];
    let strict_dir = out_dir.join("strict");
    fs::create_dir_all(&strict_dir)?;
    pbjson_build::Builder::new()
        .out_dir(strict_dir)
        .register_descriptors(&descriptor_set)?
        .build(&strict)?;
    pbjson_build::Builder::new()
        .exclude(strict)
        .register_descriptors(&descriptor_set)?
        .ignore_unknown_fields()
        .build(&[".wearbase.admin.v1"])?;

    Ok(())
}
