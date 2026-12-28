# SpaceGate Kubernetes 生产部署

本文档描述通用 SpaceGate 网关在生产 Kubernetes 集群中的部署。管理台、Wasm 和 native 插件都是可选扩展；业务上游、认证、限流和数据存储由各自业务系统提供，不在本仓库中内置。

## 适用范围

- 使用 DaemonSet 运行 SpaceGate 数据面。
- 使用 Gateway API、HTTPRoute、MCPRoute、SgFilter 或 WasmPlugin 声明路由和插件。
- 可选部署通用 SpaceGate Admin 合并镜像。
- 使用内部 OTLP Collector、镜像仓库和制品仓库。

以下内容不属于本手册：本地 Compose、临时 mock 服务、业务插件源码和单容器 all-in-one 方案。

## 仓库资料

- [基础安装](installation.md)：CRD、GatewayClass 和 DaemonSet 的安装顺序。
- [测试部署](test-deployment.md)：适合 kind/k3d 或共享测试集群。
- [部署总览](../../deploy/README.md)：镜像、文件配置和 Wasm 发布入口。
- [网关镜像 Dockerfile](../../resource/docker/spacegate-k8s/Dockerfile)：当前 K8s 网关镜像的唯一构建入口。
- [Admin 合并镜像 Dockerfile](../../spacegate-admin/images/combined.Dockerfile)：可选管理台镜像入口。
- [Gateway API 兼容性](gateway-api-compatibility.md)：路由和插件资源的支持范围。

## 生产前置条件

1. `kubectl` 已连接目标集群，节点、网络入口和 DNS 规划已完成。
2. Gateway API 资源、SpaceGate CRD、RBAC 和 namespace 的版本已审查。
3. 镜像仓库和 Wasm 制品仓库可以被集群访问，生产使用不可变 tag 或 digest。
4. 每个节点都有一致的 Wasm 文件（使用 `file://` 时）或具备读取 OCI/HTTPS 制品的网络和凭据。
5. OTLP Collector、证书、密钥和业务上游由目标环境提供；敏感值通过 Secret 或外部密钥管理注入。

## 构建发布制品

### SpaceGate 网关镜像

在 `spacegate` 仓库根目录构建：

```bash
docker build --progress=plain \
  -f resource/docker/spacegate-k8s/Dockerfile \
  -t registry.example.com/spacegate:<version> \
  .
docker push registry.example.com/spacegate:<version>
```

该 Dockerfile 启用 K8s、Wasm、native dylib 和静态 OpenSSL 支持，运行时默认使用 `CONFIG=k8s:default`。发布前应在本机检查二进制版本、镜像平台和 digest，并把同一 digest 写入部署记录。

### SpaceGate Admin 镜像（可选）

从包含 `spacegate/` 和 `spacegate-admin/` 的工作区根目录构建：

```bash
docker build --progress=plain \
  --build-context spacegate_src=./spacegate \
  -f spacegate-admin/images/combined.Dockerfile \
  -t registry.example.com/spacegate-admin:<version> \
  ./spacegate-admin
docker push registry.example.com/spacegate-admin:<version>
```

镜像在 `9080` 提供前端、健康检查和管理 API。管理镜像只访问 SpaceGate Admin API，不替代网关数据面。

## 安装网关

先按 [`installation.md`](installation.md) 安装 Gateway API 和 SpaceGate CRD。生产清单位于 [`resource/kube-manifests/spacegate-gateway.yaml`](../../resource/kube-manifests/spacegate-gateway.yaml)：

```bash
kubectl apply -f resource/kube-manifests/gateway-api-0.6.2-standard-china.yaml
kubectl apply -f resource/kube-manifests/namespace.yaml
kubectl apply -f resource/kube-manifests/spacegate-httproute.yaml
kubectl apply -f resource/kube-manifests/spacegate-mcproute.yaml
kubectl apply -f resource/kube-manifests/higress-wasmplugin-crd.yaml
kubectl apply -f resource/kube-manifests/gatewayclass.yaml
kubectl apply -f resource/kube-manifests/spacegate-gateway.yaml
```

应用前替换 `spacegate-gateway.yaml` 中的示例镜像为不可变版本。也可以先应用清单，再使用同一个不可变版本执行：

```bash
kubectl set image daemonset/spacegate \
  spacegate=registry.example.com/spacegate:<version> \
  -n spacegate
kubectl rollout status daemonset/spacegate -n spacegate --timeout=300s
```

不要把 `latest`、本地镜像或未审查的 `imagePullPolicy` 带入生产。

## 配置路由和插件

网关只负责读取 Kubernetes 资源并代理请求。业务 Gateway、HTTPRoute、MCPRoute、SgFilter 和 WasmPlugin 应由业务部署清单维护，并明确 namespace、GatewayClass、后端 Service、超时和 TLS 策略。

Wasm 插件可以通过 `file:///plugins/<name>.wasm`、HTTPS 或 OCI URL 加载。使用文件挂载时，每个节点的 `/opt/spacegate/wasm` 必须放置同一份已校验文件；使用 OCI/HTTPS 时，为 URL 配置固定 `sha256` 并通过 Secret 注入认证信息。插件资源只能挂载到需要的 Gateway 或 Route 一次，避免重复执行。

native dylib 只能在进程启动前放入 `/lib/spacegate/plugins` 或 `/var/lib/spacegate/plugins`，且必须匹配目标 Linux 架构。更新 native 插件后要滚动重启 DaemonSet；Wasm 实例可以按资源版本进行热更新。

## 部署管理台（可选）

使用 [`resource/kube-manifests/spacegate-admin-server.yaml`](../../resource/kube-manifests/spacegate-admin-server.yaml) 部署管理台。先在目标 namespace 创建 `spacegate-admin-config` Secret，再应用清单并替换镜像：

```bash
kubectl apply -f resource/kube-manifests/spacegate-admin-server.yaml
kubectl set image deployment/spacegate-admin \
  spacegate-admin=registry.example.com/spacegate-admin:<version> \
  -n spacegate
kubectl rollout status deployment/spacegate-admin -n spacegate --timeout=300s
```

管理台 Service 默认暴露 `9080`。Ingress 或 LoadBalancer 只应暴露经过认证的管理路径；网关数据面入口和管理台入口应分别设置网络策略。

## OTLP 与健康检查

生产 Collector 由目标环境运维。可以在 DaemonSet 上设置 `SPACEGATE_OTEL_*` 环境变量并滚动更新：

```bash
kubectl set env daemonset/spacegate -n spacegate \
  SPACEGATE_OTEL_ENABLED=true \
  SPACEGATE_OTEL_SERVICE_NAME=spacegate \
  SPACEGATE_OTEL_ENDPOINT=http://otel-collector.observability.svc.cluster.local:4317 \
  SPACEGATE_OTEL_PROTOCOL=grpc \
  SPACEGATE_OTEL_TRACES_ENABLED=true \
  SPACEGATE_OTEL_METRICS_ENABLED=true \
  SPACEGATE_OTEL_LOGS_ENABLED=true
kubectl rollout status daemonset/spacegate -n spacegate --timeout=300s
```

验证进程、CRD 和路由：

```bash
kubectl get pods -n spacegate -l app=spacegate -o wide
kubectl get gatewayclass,gateway,httproute -A
kubectl get mcproute,sgfilter,wasmplugin -A
kubectl logs -n spacegate -l app=spacegate --tail=100
```

验证网关业务入口时，使用已批准的 HTTPRoute 后端和测试请求；不要把管理台健康检查当作数据面验收。生产验收还应记录镜像 digest、CRD 版本、Pod rollout、路由状态、TLS 和 OTLP Collector 证据。

## 升级与回滚

1. 先构建并校验新镜像和插件 digest。
2. 在测试集群验证 CRD、路由和插件资源。
3. 更新 DaemonSet 镜像并等待 rollout；再按需更新 Admin Deployment 和 Wasm 资源。
4. 检查 Pod、Gateway、HTTPRoute、插件状态以及业务请求。
5. 发现回归时回滚到上一份已记录的镜像 digest 和 Wasm digest：

```bash
kubectl rollout undo daemonset/spacegate -n spacegate
kubectl rollout undo deployment/spacegate-admin -n spacegate
kubectl rollout status daemonset/spacegate -n spacegate --timeout=300s
```

回滚只恢复已验收的版本，不要直接重新使用可变 tag。每次生产变更都应保留 manifest、镜像 digest、插件校验和与 `kubectl` 状态输出。
