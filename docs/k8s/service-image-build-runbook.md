# SpaceGate 镜像构建 Runbook

本文档用于在工作区中构建通用 SpaceGate 网关镜像和可选的 SpaceGate Admin 合并镜像，并把镜像打包为可校验的离线制品。镜像由当前仓库源码构建，不依赖外部业务仓库。

相关文档：

- [生产部署](production-deployment.md)
- [基础安装](installation.md)
- [网关镜像 Dockerfile](../../resource/docker/spacegate-k8s/Dockerfile)
- [Admin 合并镜像 Dockerfile](../../spacegate-admin/images/combined.Dockerfile)

## 1. 准备变量

下面的命令从包含 `spacegate/` 和 `spacegate-admin/` 的工作区根目录执行：

```bash
cd /path/to/hai-series
export WORKSPACE_ROOT="$PWD"
export SPACEGATE_ROOT="$WORKSPACE_ROOT/spacegate"
export ADMIN_ROOT="$WORKSPACE_ROOT/spacegate-admin"
export VERSION="v2026.12.28-001"
export REGISTRY="registry.example.com/spacegate"
export SPACEGATE_IMAGE="$REGISTRY/spacegate:$VERSION"
export ADMIN_IMAGE="$REGISTRY/spacegate-admin:$VERSION"
export ARTIFACT_DIR="$WORKSPACE_ROOT/image-artifacts/$VERSION"
mkdir -p "$ARTIFACT_DIR"

test -f "$SPACEGATE_ROOT/resource/docker/spacegate-k8s/Dockerfile"
test -f "$ADMIN_ROOT/images/combined.Dockerfile"
```

版本号必须来自发布记录或 Git tag；不要用可变 tag 代替版本号。

## 2. 构建 SpaceGate 镜像

```bash
cd "$SPACEGATE_ROOT"
docker build --progress=plain \
  -f resource/docker/spacegate-k8s/Dockerfile \
  -t "$SPACEGATE_IMAGE" \
  .
docker image inspect "$SPACEGATE_IMAGE" >/dev/null
```

构建完成后记录镜像 digest：

```bash
docker image inspect "$SPACEGATE_IMAGE" \
  --format '{{index .RepoDigests 0}}' || true
```

## 3. 构建 Admin 合并镜像（可选）

该 Dockerfile 自己构建 Admin 前端、Node 服务和 Rust Admin Server，不需要单独的前端仓库：

```bash
cd "$WORKSPACE_ROOT"
docker build --progress=plain \
  --build-context spacegate_src="$SPACEGATE_ROOT" \
  -f "$ADMIN_ROOT/images/combined.Dockerfile" \
  -t "$ADMIN_IMAGE" \
  "$ADMIN_ROOT"
docker image inspect "$ADMIN_IMAGE" >/dev/null
```

镜像监听 `9080`，健康检查为 `/health`，就绪检查为 `/ready`。运行时配置和密钥通过目标环境 Secret 注入，不要把 `.env` 或 transport keyring 写入镜像。

## 4. 导出离线制品

```bash
cd "$WORKSPACE_ROOT"
docker save "$SPACEGATE_IMAGE" -o "$ARTIFACT_DIR/spacegate-${VERSION}.tar"
docker save "$ADMIN_IMAGE" -o "$ARTIFACT_DIR/spacegate-admin-${VERSION}.tar"
(
  cd "$ARTIFACT_DIR"
  sha256sum *.tar > SHA256SUMS
)
printf '%s\n' "$VERSION" > "$ARTIFACT_DIR/VERSION"
find "$ARTIFACT_DIR" -maxdepth 1 -type f -printf '%f %s bytes\n' | sort
```

交付目录应包含：

```text
image-artifacts/<version>/
  VERSION
  SHA256SUMS
  spacegate-<version>.tar
  spacegate-admin-<version>.tar
```

如果只部署网关，可以省略 Admin tar；如果只更新 Admin，仍应保留同批次的 `VERSION` 和校验文件。

## 5. 在目标服务器导入

把交付目录复制到目标服务器后执行：

```bash
cd /path/to/image-artifacts/<version>
sha256sum -c SHA256SUMS
docker load -i "spacegate-${VERSION}.tar"
docker load -i "spacegate-admin-${VERSION}.tar"
docker image inspect "$SPACEGATE_IMAGE" >/dev/null
docker image inspect "$ADMIN_IMAGE" >/dev/null
```

使用 containerd 的节点可以改用 `ctr -n k8s.io images import`。导入后确保每个会调度 SpaceGate Pod 的节点都有同一版本镜像，或把镜像推送到集群可访问的 registry。

## 6. 更新 Kubernetes

基础清单和更新顺序见 [生产部署](production-deployment.md)。镜像已导入或可拉取后：

```bash
kubectl set image daemonset/spacegate \
  spacegate="$SPACEGATE_IMAGE" \
  -n spacegate
kubectl rollout status daemonset/spacegate -n spacegate --timeout=300s

kubectl set image deployment/spacegate-admin \
  spacegate-admin="$ADMIN_IMAGE" \
  -n spacegate
kubectl rollout status deployment/spacegate-admin -n spacegate --timeout=300s
```

只更新实际部署的工作负载；不要因为 Admin 未启用而创建空 Deployment。滚动完成后检查 `kubectl get pods`, `kubectl get gateway,httproute -A` 和业务健康端点。

## 7. 构建和运行边界

- Docker build 的成功只证明当前构建机生成了镜像，不代表目标集群能拉取、调度或运行它。
- 离线制品必须和源码版本、目标平台、镜像 digest 一一对应。
- Wasm 或 native 插件属于独立制品，必须单独记录 URL、版本和校验和；不能通过修改镜像 tag 隐式替换插件。
- 生产验收要区分镜像导入、Pod 就绪、Gateway/Route 状态、TLS、业务请求和 OTLP 的证据。
