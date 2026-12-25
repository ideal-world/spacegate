# SpaceGate Admin 部署入口

默认交付已改为新 Web + Node API + Rust admin-server 的合并镜像，网关独立运行。

- [构建、部署与配置变量](../README.md#构建与部署)
- [`compose.yaml`](./compose.yaml)：合并后台，端口 9080；网关配置目录通过 `SPACEGATE_CONFIG_DIR` 挂载。
- [`prepare-local-env.mjs`](./prepare-local-env.mjs)：创建本地私有配置，拒绝覆盖已有文件。
- [`k8s/README.md`](./k8s/README.md)：各环境每个服务一份完整 `.env` 配置，普通项和凭据放在一起；整体导入 K8s，复用现有镜像，无需逐项添加环境变量。
- [`compose.split.yaml`](./compose.split.yaml)：保留旧的 API/Web 拆分评估方式，需要另行部署 Rust 上游。

本地联调与生产均连接现有数据库、Redis 和 S3，首次运行自动建立应用表；先准备空数据库、账号权限、bucket、密钥和上游配置。模板中的凭据字段故意留空；本地用 `prepare-local-env.mjs` 生成私有配置，生产通过部署平台注入，不从镜像内加载 `.env.prod`。

本地 Hub 测试编排已分别使用 `spacegate:hub-test` 和 `spacegate-admin:hub-test`，资产入口保留 8080，管理入口为 9080。历史 all-in-one 联调文档仅作迁移前参考，不再作为当前启动流程。
