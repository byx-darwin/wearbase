# Build manually on a trusted machine from the reviewed WearBase repository root.
# This image contains locked third-party dependencies, never the project source.
FROM node:22-bookworm-slim AS web
WORKDIR /deps
COPY apps/web/package.json apps/web/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim AS web-verify
COPY --from=web /deps/node_modules /node_modules
USER 65534:65534

# Component SHA-256 digests from the official Rust 1.100.1 channel manifest.
FROM node:22-bookworm-slim AS toolchain
RUN apt-get -o Acquire::Retries=1 update && apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils cmake build-essential pkg-config libssl-dev perl
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      arm64) arch=aarch64; \
        cargo=c1996df187de68a3b637a211424ad17988c78eed483199067333081f38989ee9; \
        std=0d3133492cb063e54073458f05dc59d7ec05a944f6942f47854b6aef74b6ec26; \
        rustc=1c195c642704e29d908f784e4df6b3fd90bc792f8ac8a1b222b1dfa36c8f9e40 ;; \
      amd64) arch=x86_64; \
        cargo=f0a81f7ea2e3238e85fadb3b9f5bc03111ed368697a04dd350567f6ed836d638; \
        std=27c6ff8ce7d6a968dc98c74e0c214a92a1e7b61d7c2b027189040bc649a4bdc1; \
        rustc=e8e8f0a79da23a7526aea34f2da59e96ea8f51e4ef5e5a3831f71f41e63a495e ;; \
      *) exit 1 ;; \
    esac; \
    for component in "cargo:$cargo" "rust-std:$std" "rustc:$rustc"; do \
      package="${component%:*}-1.100.1-$arch-unknown-linux-gnu"; \
      curl --retry 2 --max-time 150 -fsSLO "https://static.rust-lang.org/dist/2026-11-27/$package.tar.xz"; \
      echo "${component#*:}  $package.tar.xz" | sha256sum -c -; \
      tar -xf "$package.tar.xz"; \
      "$package/install.sh" --prefix=/usr/local --disable-ldconfig; \
      rm -r "$package" "$package.tar.xz"; \
    done; \
    rustc --version && cargo --version

FROM toolchain AS vendor
WORKDIR /deps
COPY Cargo.toml Cargo.lock ./
COPY crates/core/Cargo.toml crates/core/
COPY crates/server-support/Cargo.toml crates/server-support/
COPY apps/server/Cargo.toml apps/server/
RUN mkdir -p crates/core/src crates/core/benches crates/server-support/src apps/server/src \
 && touch crates/core/src/lib.rs crates/core/benches/config_bench.rs crates/server-support/src/lib.rs apps/server/src/main.rs \
 && cargo vendor --locked /vendor > /deps/config.toml \
 && chmod -R a+rX /vendor

FROM toolchain
COPY --from=web /deps/node_modules /node_modules
COPY --from=vendor /vendor /vendor
COPY --from=vendor /deps/config.toml /opt/cargo/config.toml
ENV CARGO_HOME=/opt/cargo
USER 65534:65534
