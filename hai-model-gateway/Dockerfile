# Multi-stage BuildKit Dockerfile for `hai-model-gateway`
# Mirrors `hub-test-backend.Dockerfile` (Alpine 3.22 + mold + BuildKit cargo caches).

FROM rust:1.90-alpine3.22 AS builder

RUN apk add --no-cache build-base ca-certificates git mold musl-dev

ENV CARGO_BUILD_JOBS=2 \
    CARGO_PROFILE_DEV_DEBUG=0 \
    CARGO_HTTP_MULTIPLEXING=false \
    CARGO_HTTP_LOW_SPEED_LIMIT=1 \
    CARGO_NET_RETRY=10

WORKDIR /workspace/hai-model-gateway

COPY Cargo.toml Cargo.lock ./
COPY crates/ ./crates/
COPY migrations/ ./migrations/

ARG CARGO_BUILD_FLAGS=""

RUN --mount=type=cache,id=hai-model-gateway-target,target=/cargo-target,sharing=locked \
    --mount=type=cache,id=aios_cargo_registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=aios_cargo_git,target=/usr/local/cargo/git,sharing=locked \
    set -eu; \
    mold -run cargo build ${CARGO_BUILD_FLAGS} -p hai-model-gateway --target-dir /cargo-target; \
    install -D /cargo-target/debug/hai-model-gateway /out/hai-model-gateway

FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata libgcc libstdc++ wget
ENV TZ=Asia/Shanghai
WORKDIR /app
RUN mkdir -p /var/lib/hai-model-gateway/spool && chmod 0700 /var/lib/hai-model-gateway/spool
COPY --from=builder /out/hai-model-gateway /app/hai-model-gateway
COPY config.example.toml /app/config.example.toml
COPY migrations/ /app/migrations/
EXPOSE 18080
HEALTHCHECK --interval=5s --timeout=3s --retries=12 CMD wget -q -O /dev/null http://127.0.0.1:18080/healthz || exit 1
CMD ["/app/hai-model-gateway"]
