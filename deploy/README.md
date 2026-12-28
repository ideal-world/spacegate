# SpaceGate 通用部署指南

本文档说明如何构建、运行和发布通用 SpaceGate 网关，以及如何为网关加载 Proxy-Wasm 或 native 插件。这里不包含任何业务服务、业务队列或业务网关的部署步骤。

相关入口：

- [文档索引](../docs/README.md)
- [Kubernetes 基础安装](../docs/k8s/installation.md)
- [Kubernetes 生产部署](../docs/k8s/production-deployment.md)
- [Kubernetes 测试部署](../docs/k8s/test-deployment.md)
- [Proxy-Wasm 示例](../examples/wasm-hello/README.md)

## 1. 构建网关镜像

从 `spacegate` 仓库根目录构建 K8s 网关镜像。`resource/docker/spacegate-k8s/Dockerfile` 只构建当前仓库的通用 SpaceGate 二进制：

```bash
cargo build --release -p spacegate --features build-k8s,wasm,dylib,static-openssl
docker build \
  -f resource/docker/spacegate-k8s/Dockerfile \
  -t registry.example.com/spacegate:<version> \
  .
```

发布前使用不可变 tag 或 digest，并把镜像推送到目标环境可以访问的镜像仓库。不要在 Kubernetes manifest 中留下 `REPLACE_ME`、`latest` 或本地测试 tag。

## 2. 可选的管理镜像

SpaceGate Admin 是可选的通用管理台。它的合并镜像由 [`spacegate-admin/images/combined.Dockerfile`](../spacegate-admin/images/combined.Dockerfile) 构建，构建时需要同时提供 SpaceGate 和 Admin 两个 build context：

```bash
cd /path/to/hai-series
docker build \
  --build-context spacegate_src=./spacegate \
  -f spacegate-admin/images/combined.Dockerfile \
  -t registry.example.com/spacegate-admin:<version> \
  ./spacegate-admin
```

Admin 镜像监听 `9080`，管理 API 和前端由同一容器提供。Kubernetes 示例清单见 [`resource/kube-manifests/spacegate-admin-server.yaml`](../resource/kube-manifests/spacegate-admin-server.yaml)。

## 3. 本地文件配置

仓库自带的 Wasm 示例配置在 [`resource/wasm-hello-demo/`](../resource/wasm-hello-demo/)。启用 `wasm` feature 后，可以直接从仓库根目录启动：

```bash
RUST_LOG=info cargo run -p spacegate --features wasm -- \
  -c file:resource/wasm-hello-demo
```

示例监听 `127.0.0.1:18082`。请求 `/hello-world` 可验证插件短路响应；其他路径继续转发到配置中的上游。生产环境请把配置目录、插件文件和密钥放在受控卷中，不要把凭据写进镜像或提交记录。

## 4. 构建和加载 Wasm 插件

插件开发和配置格式见 [`examples/wasm-hello/README.md`](../examples/wasm-hello/README.md)。构建示例插件：

```bash
cd examples/wasm-hello
rustup target add wasm32-wasip1
cargo build --release --target wasm32-wasip1
```

网关支持三种 Wasm 来源：

- `file://`：适合本地文件或只读挂载卷；Kubernetes 示例把节点目录挂载到 `/plugins`。
- `http(s)://`：适合受控的内部制品服务，生产配置应固定 `sha256`。
- `oci://`：适合 OCI Wasm 制品仓库，生产配置应同时固定 digest 和认证 Secret。

手工发布 OCI 制品时，使用已构建的文件和 `oras`：

```bash
WASM=examples/wasm-hello/target/wasm32-wasip1/release/spacegate_wasm_hello.wasm
REGISTRY=registry.example.com/spacegate
VERSION=v1
oras push "${REGISTRY}/wasm-hello:${VERSION}" \
  --artifact-type application/vnd.module.wasm.content.layer.v1+wasm \
  "${WASM}:application/wasm"
```

## 5. Kubernetes 基础清单

通用的 namespace、GatewayClass、CRD 和网关 DaemonSet 清单位于 [`resource/kube-manifests/`](../resource/kube-manifests/)。典型安装顺序：

```bash
kubectl apply -f resource/kube-manifests/gateway-api-0.6.2-standard-china.yaml
kubectl apply -f resource/kube-manifests/namespace.yaml
kubectl apply -f resource/kube-manifests/spacegate-httproute.yaml
kubectl apply -f resource/kube-manifests/spacegate-mcproute.yaml
kubectl apply -f resource/kube-manifests/higress-wasmplugin-crd.yaml
kubectl apply -f resource/kube-manifests/gatewayclass.yaml
kubectl apply -f resource/kube-manifests/spacegate-gateway.yaml
```

在应用网关清单前，把镜像字段替换为已发布的不可变版本。部署后使用 `kubectl rollout status daemonset/spacegate -n spacegate` 验证滚动更新，并按需配置 `SPACEGATE_OTEL_*` 环境变量。

## 6. 离线交付

镜像交付和校验步骤见 [Kubernetes 镜像构建 Runbook](../docs/k8s/service-image-build-runbook.md)。离线包至少包含镜像 tar、版本说明和 `SHA256SUMS`；目标服务器导入镜像后再执行 Kubernetes rollout。构建成功只证明本机产物可用，目标集群仍需单独验证 CRD、Pod、路由和健康端点。
