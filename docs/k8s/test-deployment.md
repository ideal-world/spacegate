# SpaceGate Kubernetes 测试部署

本文档用于把当前仓库的通用 SpaceGate 网关部署到 kind、k3d 或共享测试集群。它只安装网关和通用 Gateway API 资源，业务后端和插件由测试用例另行提供。

## 前置条件

- `kubectl` 已指向测试集群。
- `docker` 可用；使用 kind/k3d 时还需要对应的镜像导入命令。
- 当前仓库可以完成 `cargo build`，并且目标节点架构与镜像平台一致。

## 构建测试镜像

从 `spacegate` 仓库根目录执行：

```bash
docker build --progress=plain \
  -f resource/docker/spacegate-k8s/Dockerfile \
  -t spacegate:test \
  .
```

kind 集群导入：

```bash
kind load docker-image spacegate:test --name <cluster>
```

k3d 集群导入：

```bash
k3d image import spacegate:test -c <cluster>
```

已有测试 registry 中的镜像可以跳过本地构建，直接在清单中使用已记录的不可变版本。

## 安装网关资源

测试集群可以使用仓库内的 Gateway API 镜像源替换版；需要其他版本时先审核 CRD 差异：

```bash
kubectl apply -f resource/kube-manifests/gateway-api-0.6.2-experimental-china.yaml
kubectl apply -f resource/kube-manifests/namespace.yaml
kubectl apply -f resource/kube-manifests/spacegate-httproute.yaml
kubectl apply -f resource/kube-manifests/spacegate-mcproute.yaml
kubectl apply -f resource/kube-manifests/higress-wasmplugin-crd.yaml
kubectl apply -f resource/kube-manifests/gatewayclass.yaml
kubectl apply -f resource/kube-manifests/spacegate-gateway.yaml
kubectl set image daemonset/spacegate spacegate=spacegate:test -n spacegate
kubectl rollout status daemonset/spacegate -n spacegate --timeout=180s
```

`spacegate-gateway.yaml` 中的默认镜像是占位值；测试部署必须显式替换为 `spacegate:test` 或 registry 中的测试版本。

## 创建测试路由

测试用例应创建自己的 Gateway、HTTPRoute 和后端 Service，确保资源与测试 namespace 隔离。最小的 HTTPRoute 需要：

1. `GatewayClass` 指向 `spacegate`。
2. `Gateway` listener 使用测试端口（例如 `9993`）。
3. `HTTPRoute.parentRefs` 指向该 Gateway。
4. `backendRefs` 指向测试用 HTTP Service。

如需插件，安装 `SgFilter` 或 `WasmPlugin` 后再将其挂到 Gateway/HTTPRoute。Wasm 文件、OCI URL、`sha256` 和 `failStrategy` 都应写入测试资源，避免依赖节点上的隐式状态。资源字段支持范围见 [Gateway API 兼容性](gateway-api-compatibility.md)，Wasm 开发示例见 [Proxy-Wasm 插件指南](../../examples/wasm-hello/README.md)。

## OTLP 测试配置（可选）

测试 Collector 由测试集群提供时，可以注入进程级环境变量：

```bash
kubectl set env daemonset/spacegate -n spacegate \
  SPACEGATE_OTEL_ENABLED=true \
  SPACEGATE_OTEL_SERVICE_NAME=spacegate-test \
  SPACEGATE_OTEL_ENDPOINT=http://otel-collector.observability.svc.cluster.local:4317 \
  SPACEGATE_OTEL_PROTOCOL=grpc \
  SPACEGATE_OTEL_TRACES_ENABLED=true \
  SPACEGATE_OTEL_METRICS_ENABLED=true \
  SPACEGATE_OTEL_LOGS_ENABLED=true
kubectl rollout status daemonset/spacegate -n spacegate --timeout=180s
```

不要把生产凭据、长期密钥或持久化观测数据放进测试清单。

## 验证

```bash
kubectl get pods -n spacegate -l app=spacegate -o wide
kubectl get gatewayclass,gateway,httproute -A
kubectl get mcproute,sgfilter,wasmplugin -A
kubectl logs -n spacegate -l app=spacegate --tail=100
curl -i http://<node-ip>:9993/<test-path>
```

如果路由没有生效，先检查 GatewayClass、listener、parentRefs、backend Service 和 Pod 日志，再检查插件资源是否被重复挂载。测试通过只证明测试集群上的当前镜像和资源组合可用，不代表生产环境已经验收。

## 回滚与清理

```bash
kubectl rollout undo daemonset/spacegate -n spacegate
kubectl rollout status daemonset/spacegate -n spacegate --timeout=180s
kubectl delete namespace spacegate
```

共享集群不要直接删除公共 namespace；只删除本次测试创建的 Gateway、HTTPRoute、插件和后端资源。
