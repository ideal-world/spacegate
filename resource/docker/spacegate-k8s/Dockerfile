FROM mirror.gcr.io/library/rust:1.88-bookworm AS builder

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates pkg-config libssl-dev perl make cmake clang \
    && rm -rf /var/lib/apt/lists/*

# Avoid failing Rust dependency downloads on slow but still progressing registry connections.
ENV CARGO_NET_RETRY=10 \
    CARGO_HTTP_TIMEOUT=600 \
    CARGO_HTTP_LOW_SPEED_LIMIT=1 \
    CARGO_PROFILE_RELEASE_LTO=false \
    CARGO_PROFILE_RELEASE_PANIC=unwind

COPY . .
RUN cargo build --release -p spacegate --features build-k8s,wasm,dylib,static-openssl
FROM mirror.gcr.io/library/debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libssl3 tini \
    && mkdir -p /lib/spacegate/plugins \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/target/release/spacegate /usr/local/bin/spacegate

ENV CONFIG=k8s:default
ENV PLUGINS=/lib/spacegate/plugins
ENV RUST_LOG=info

EXPOSE 80 443 9993
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/spacegate"]
