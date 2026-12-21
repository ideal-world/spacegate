# 每个服务一份部署配置

每个环境只交付两份配置文件，普通参数、密码、token 和密钥写在各自服务的同一份文件中，不再拆分通用、环境或 secrets 文件。现有镜像支持此方式，无需重新构建。

| 文件 | 内容 |
| --- | --- |
| `spacegate-admin.env` | Admin 运行模式、数据库、Redis、头像存储、内部凭据、SM2 密钥环和队列管理目标/token |
| `spacegate.env` | 网关启动模式、namespace、插件目录、队列管理 token、请求体存储 AK/SK |

模板为同名的 `.env.example`，所有活动配置项已填写有效格式的公开示例或有意留空。按 `[需替换]`、`[需核对]` 修改；示例不是本地真实凭据。首次配置独立密钥，已有环境升级复用原值；SM2 密钥环与 JWT 必须保留要求的格式，不能用普通 UUID 替代。生产模式还需在 Admin 同一文件内填写真实 `HAI_REACH_PROVIDERS`。

两份文件的 `HAI_QUEUE_ADMIN_TOKEN` 必须完全一致。网关的队列 Redis、并发/等待容量、匹配规则、请求体存储 endpoint/bucket 等仍由网关和 `hai-quota` 插件配置维护；这些部署文件不创建或绑定业务插件。

## 1. 准备配置

在 Admin 仓库根目录执行。`cp -n` 不覆盖已有环境的配置：

```bash
export ENV_DIR="$HOME/.local/state/spacegate-environments/test"
umask 077
mkdir -p "$ENV_DIR"
cp -n deploy/k8s/spacegate-admin.env.example "$ENV_DIR/spacegate-admin.env"
cp -n deploy/k8s/spacegate.env.example "$ENV_DIR/spacegate.env"
chmod 600 "$ENV_DIR/"*.env
```

编辑这两份文件即可。每行 `KEY=value`，JSON 单行，不写 `export`，不加 shell 外层引号，也不执行 `source`。需要原样保留数字密码等特殊字符串时遵循 [发布手册第 6.5 节](../../../docs/k8s/native-queue-release-runbook.md) 的 HAI 类型解析说明。不要把源码根目录 `.env` 原样复制过来。

## 2. 整体导入 K8s

在运维机设置收到的配置目录、发布版本和各服务的 namespace。`VERSION` 使用镜像交付目录内 `VERSION` 文件的值；不是在发布时重新生成一次时间。下面只生成 YAML，不修改集群：

```bash
export ENV_DIR="$HOME/.local/state/spacegate-environments/test"
export VERSION=v2026.11.21-153045
export NS=spacegate
export GATEWAY_NS=spacegate
export OUTPUT_DIR="$ENV_DIR/$VERSION"
umask 077
mkdir -m 700 "$OUTPUT_DIR"
kubectl -n "$NS" create secret generic "spacegate-admin-config-$VERSION" --from-env-file="$ENV_DIR/spacegate-admin.env" --dry-run=client -o yaml > "$OUTPUT_DIR/admin-config.yaml"
kubectl -n "$GATEWAY_NS" create secret generic "spacegate-config-$VERSION" --from-env-file="$ENV_DIR/spacegate.env" --dry-run=client -o yaml > "$OUTPUT_DIR/gateway-config.yaml"
```

每份文件整体生成一个 K8s Secret，并由对应服务的 `envFrom` 统一加载。普通项和凭据不再分类，运维只维护两份文件，无须逐项添加 Deployment 变量。生成对象包含凭据，不打印到公共日志或提交 Git。Admin 与网关在不同 namespace 时，以上命令会各自在对应 namespace 创建对象。

## 3. 发布与回滚

按 [K8s 发布文件包](../../../resource/kube-manifests/native-queue-release/README.md) 检查补丁和现场资源差异，备份后发布。补丁中的版本必须与上面对象名、镜像 tag 一致。

- `admin.patch.yaml` 只引用 `spacegate-admin-config-<版本>`。
- `gateway.patch.yaml` 只引用 `spacegate-config-<版本>`。
- 显式 `env` 优先于 `envFrom`，两个补丁会清除接管字段的旧值；其他现场必要的 `envFrom` 引用需合并保留。
- 更新配置需要重建 Pod；推荐使用新版本对象和更新补丁引用触发 rollout。后续仅更新镜像时可继续引用旧的已验收配置，密钥不随镜像版本改变。
- 保留旧配置对象和工作负载 revision 供回滚，不删除数据库、Redis 或 S3 数据。

本次调整只改变交付模板与 K8s 导入方法，不修改或重启本地测试服务。已导出的历史交付包仍是旧布局，重新导出时使用根目录新版 [镜像导出与配置交付](../../../镜像导出与配置交付.md)；不要把新补丁与旧的四份配置混用。
