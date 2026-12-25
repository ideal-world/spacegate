ARG NODE_IMAGE=node:24.22.1-bookworm-slim
ARG RUST_IMAGE=rust:1.88-bookworm

FROM ${RUST_IMAGE} AS rust-build
ARG CARGO_BUILD_JOBS=2
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev && rm -rf /var/lib/apt/lists/*
COPY --from=spacegate_src . /workspace/spacegate
WORKDIR /workspace/spacegate/spacegate-admin
COPY Cargo.toml Cargo.lock ./
COPY rust ./rust
# 仅影响 Rust 构建，默认允许下载依赖，不进入最终运行镜像。
ARG CARGO_NET_OFFLINE=false
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/workspace/spacegate/target \
    CARGO_TARGET_DIR=/workspace/spacegate/target cargo build --locked --release --jobs "$CARGO_BUILD_JOBS" -p spacegate-admin-server \
    && install -Dm755 /workspace/spacegate/target/release/spacegate-admin-server /out/spacegate-admin-server

FROM ${NODE_IMAGE} AS node-build
ARG SQLITE_PREBUILD_MIRROR=
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV npm_config_better_sqlite3_binary_host_mirror=$SQLITE_PREBUILD_MIRROR
ENV COREPACK_NPM_REGISTRY=$NPM_REGISTRY npm_config_registry=$NPM_REGISTRY
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true ONNXRUNTIME_NODE_INSTALL_CUDA=skip
WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@12.11.2 --activate \
    && pnpm config set store-dir /pnpm/store && pnpm config set registry "$NPM_REGISTRY"
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY images/dependencies/ ./
COPY packages/spacegate-admin-contract/package.json packages/spacegate-admin-contract/package.json
COPY packages/spacegate-admin-serv/package.json packages/spacegate-admin-serv/package.json
COPY packages/spacegate-admin-shared/package.json packages/spacegate-admin-shared/package.json
COPY apps/spacegate-admin-web/package.json apps/spacegate-admin-web/package.json
COPY apps/spacegate-admin-app/package.json apps/spacegate-admin-app/package.json
COPY apps/spacegate-admin-desktop/package.json apps/spacegate-admin-desktop/package.json
COPY apps/spacegate-admin-miniapp/package.json apps/spacegate-admin-miniapp/package.json
RUN --mount=type=cache,id=spacegate-admin-pnpm,target=/pnpm/store pnpm install --frozen-lockfile --ignore-scripts
# 原生驱动属于依赖：在复制应用源码前安装，避免页面修改再次触发 GitHub 下载。
RUN --mount=type=cache,id=spacegate-admin-sqlite,target=/root/.npm/_prebuilds \
    cd node_modules/better-sqlite3 && \
    for attempt in 1 2 3; do \
      if node -e "require('node:child_process').execFileSync(process.execPath,[require.resolve('prebuild-install/bin.js'),'--verbose'],{stdio:'inherit'})"; then break; fi; \
      if [ "$attempt" -eq 3 ]; then exit 1; fi; \
      sleep 3; \
    done
COPY . .
RUN pnpm --filter spacegate-admin-shared paraglide:compile \
    && pnpm --filter spacegate-admin-web... --if-present build \
    && pnpm --filter spacegate-admin-serv --if-present build
RUN --mount=type=cache,id=spacegate-admin-pnpm,target=/pnpm/store \
    --mount=type=cache,id=spacegate-admin-sqlite,target=/root/.npm/_prebuilds \
    pnpm pm deploy --filter spacegate-admin-serv --prod /prod/service

FROM ${NODE_IMAGE} AS admin
RUN apt-get update && apt-get install -y --no-install-recommends nginx tini gosu gettext-base ca-certificates libssl3 \
    && rm -rf /var/lib/apt/lists/* /etc/nginx/sites-enabled/default \
    && mkdir -p /run/spacegate-admin /var/www /app/data
ENV NODE_ENV=production HOST=127.0.0.1 PORT=3000 RUST_LOG=info
WORKDIR /app
COPY --from=node-build --chown=node:node /prod/service ./
COPY --from=node-build /workspace/apps/spacegate-admin-web/dist /usr/share/nginx/html
COPY --from=rust-build /out/spacegate-admin-server /usr/local/bin/spacegate-admin-server
COPY images/combined/nginx.conf /etc/nginx/conf.d/spacegate-admin.conf
COPY images/web/runtime-config.js.template /etc/spacegate-admin/runtime-config.js.template
COPY images/combined/supervisor.sh /usr/local/lib/spacegate-admin/supervisor.sh
COPY --chmod=755 images/combined/start.sh /usr/local/bin/spacegate-admin
EXPOSE 9080
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD node -e "fetch('http://127.0.0.1:9080/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# 由监管脚本单独转发信号；进程组转发会使 Node 收到两次 SIGTERM，打断异步关闭。
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/spacegate-admin"]
