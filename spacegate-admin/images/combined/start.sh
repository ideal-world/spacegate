#!/bin/sh
set -eu

: "${CONFIG:?Set CONFIG=file:/etc/spacegate or k8s:namespace}"
: "${HAI_CRYPTO_TRANSPORT_SERVERKEYRING:?Inject the managed transport keyring}"
: "${HAI_SPACEGATE_ADMINSK:?Inject the Rust service credential}"
: "${HAI_RUST_JWT_KEY:?Inject a Base64 encoded Rust JWT signing key}"

export HAI_SPACEGATE_ADMINBASEURL=http://127.0.0.1:9081
export HAI_SPACEGATE_ADMINAK="${HAI_SPACEGATE_ADMINAK:-spacegate-admin}"
export HAI_SPACEGATE_ALLOWINSECURE=false
export HOST=127.0.0.1 PORT=3000
export HAI_SERV_SERVER_HOST=127.0.0.1 HAI_SERV_SERVER_PORT=3000
export PUBLIC_API_BASE_BASE64
PUBLIC_API_BASE_BASE64=$(printf '%s' "${PUBLIC_API_BASE:-}" | base64 | tr -d '\n')
envsubst '${PUBLIC_API_BASE_BASE64}' < /etc/spacegate-admin/runtime-config.js.template > /run/spacegate-admin/runtime-config.js

mkdir -p /app/data
chown node:node /app/data
nginx -t
. /usr/local/lib/spacegate-admin/supervisor.sh

# Rust 和 Node 都可能读取 HOST/PORT；每个进程显式指定自己的监听位置。
KEY="$HAI_RUST_JWT_KEY" SK="$HAI_SPACEGATE_ADMINSK" \
  /usr/local/bin/spacegate-admin-server -H 127.0.0.1 -p 9081 -c "$CONFIG" &
rust_pid=$!
gosu node node dist/index.js &
node_pid=$!
nginx -g 'daemon off;' &
nginx_pid=$!
supervise "rust:$rust_pid" "node:$node_pid" "nginx:$nginx_pid"
