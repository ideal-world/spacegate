# 部署与恢复参考

## 只读计划

使用模块接口时，`deploy.config` 提供独立快照。需要修改部署目标时使用新的配置调用 `deploy.init()`。

`hai deploy --env prod --plan` 使用已有制品校验工程根、服务目录、项目/环境、构建版本、配置来源、保留范围和恢复目录。它不构建、不创建凭据、不改变目标。只有需要远端证据时才加 `--inspect-remote`，以 SSH 读取 `current` 及成功发布目录，区分 verified、missing、unavailable 与未检查。计划失败时保留诊断。容器实际名称与 Compose 管理的服务分开，逻辑卷键不等于引擎卷名。

## 容器交付

```sh
# 把制品目录和环境替换为本次已经核对的值。
hai deploy --env prod --artifact-dir .hai/build/docker/selected-build --plan
# 只打离线包。
hai deploy --env prod --artifact-dir .hai/build/docker/selected-build --bundle-only
# 已有匹配基线时只更新 Web。
hai deploy --env prod --artifact-dir .hai/build/docker/selected-build --services web
```

默认消费已有制品，`--build` 才先构建选中的应用镜像。只有 `serv` 与 `web` 同时存在才生成同源 API 代理；网站目录及镜像格式见 [构建参考](../hai-build/reference.md#镜像和制品)。网站目录改变需要全量。容器名为 `hai-<项目>-<环境>-<角色>`；根目录的应用身份和镜像角色按构建记录。

选部署环境、私有配置与目标用户。SSH 使用 key/agent 或密码，私钥保留引用路径，密码使用隐藏输入或私有环境。交互式 `--bundle-only` 可保存目标配置，非交互参数沿用已配置的目标。完整包导出全部自建中间件镜像，服务器只加载本地镜像。外部服务仍需可达。目标机工具、环境优先级和离线准备见 [中间件参考](middleware.md)。

全量和增量部署都须在变更服务前核对实际卷及后端家族。已有卷须匹配 `persistent-backends`，缺少记录或活动卷时停止部署，先恢复核验过的备份。服务启动前写入账本，移除服务、首次安装失败和恢复都会保留。账本与 `managed-secrets.env`、数据卷成套备份。`previous-state-backends` 用于恢复前重新验证原绑定。

部署目标须使用固定的 SSH 用户、本机引擎和存储。普通 Docker 使用 `default` context，本机 Podman 可由普通用户运行。Rootless Docker 在 `remote` 指定 `runtime: docker` 与 `dockerMode: rootless`，由同一个非 root 用户启动引擎并写入 `baseDir`。部署及核对固定使用该用户的 `$XDG_RUNTIME_DIR/docker.sock`（变量未设置时取 `/run/user/<uid>/docker.sock`）。生产明确选择 `remote.runtime`。有意更换服务、服务器或存储时单独安排数据迁移。构建打包使用操作机所选引擎。

增量发布检查成功基线的端口、拓扑、未选服务和持久卷，只替换选中容器并保留网络、配置和卷。先验选中中间件健康，再启动应用。已停止或 Compose down 的基线先使用本地镜像恢复；失败时保留真实状态。自建 S3 的访问配置或全量边界见 [中间件参考](middleware.md#环境先行)。指定 `extra_hosts` 时用 `deploy.container.compose.services` 下角色的 IP 映射，并核对计划、归档和恢复快照。

离线交付目录包含 tar.gz、`deploy.sh`、`deploy.ps1`、`deploy-target.json`、`read-target.awk`、`deploy-local.sh` 和 `README.txt`。显式 `--output release.tar` 使用不压缩归档；不同批次不会覆盖已有交付。Linux/macOS 或 Windows 操作机用外层上传脚本，隔离服务器复制整个目录后执行 `sh deploy-local.sh`；只有归档时解压，按 `APPLY.txt` 执行 `sh ./apply.sh`。目标与归档含私有配置，按机密运送。SSH 上传校验归档摘要；`deploy-target.json` 仅保存密码变量引用，修改只影响本包。

## 公开 HTTPS 入口

已有网关时，设置 `expose.hostAddress`、`hostPort`、`publicUrl`。例如 `127.0.0.1:18070` 接收网关转发，用户访问 `https://app.example.com`。目标脚本查内部健康，CLI 和 SDK 使用公开地址验收。由网关配证书并覆盖转发头，在 `trustedEdgeProxies` 填部署侧看到的可信来源。更换入口用全量包。

由 Hai 管理证书时配置 `deploy.provider.expose.https`。外部 HTTPS 与 Hai 管理证书二选一，两者都省略时使用 HTTP。files指定domain、certificateFile、privateKeyFile（相对工程根），校验域名/期限/密钥并复制到私有包。letsencrypt指定domain、email、acceptTerms:true，HTTP hostPort必须80，公网DNS、80入站及CA出站须可达。固定版本官方Certbot申请并每12小时检查续期，Nginx自动重载。仅单域名HTTP-01，无DNS/通配符。HTTPS默认443、redirectHttp默认true。--yes复用配置。启停或改模式/域名/端口/本地证书需全量。状态在服务器https/acme及按域名隔离的https/certificates目录，需备份；续期失败保留旧证书并须及时处理，隔离目标用已有证书。打包/plan不申请证书。

files 只接收末级无软链接或硬链接的普通 PEM 文件，每份最多 1 MiB，父目录仍须可信。Certbot `live/` 软链需安全复制为受控目录中的普通文件，或使用框架 `letsencrypt` 模式。

Serv 生产登录的刷新 Cookie 默认带 `Secure`。受控内网或 VPN 的 HTTP 部署可在所选 `.env.prod.local` 配置 `HAI_SERV_REFRESH_COOKIE_SECURE=false` 和实际 `HAI_SERV_CORS_ORIGIN`，再重新部署后端。仅在工程使用 Serv 且已交付 `hai-serv` 时读取该技能 `reference.md` 的“Cookie 规格”。Kit 应用按自己的 `hai-kit` 认证契约处理，不加载未交付的 Serv 技能。

## 后端运行配置重载

SvelteKit SSR 的 HTTP/HTTPS 部署均通过独立 `gateway`，SSR 容器不映射公开端口。网关覆盖 Host 与标准转发头。Compose 固定 adapter-node 的协议/主机/客户端地址信任，业务 `.env.runtime` 不能覆盖。adapter-node 6 不再读取运行期 `ORIGIN`，旧直接公开 SSR 的部署必须重新生成全量交付包；源应用默认不固定 `paths.origin`，保持镜像跨环境复用。

外层 TLS 终止时，受管 Web 代理和独立 gateway 只接受 `trustedEdgeProxies` 白名单真实对端的单值 `http` / `https` 协议。外层必须覆盖 Host/XFF/协议头。未授权来源或组合值使用 gateway 自身协议，不直接透传外部 Forwarded、主机/端口转发值。

Node 后端（Serv / SvelteKit SSR）每次启动读取服务器 `<部署目录>/config/.env.runtime`。应用配置与托管连接在此合并，修改 `HAI_STORAGE_PUBLICENDPOINT` 等细项后重启对应后端即可。同一来源的细项覆盖父 JSON。配置目录只读挂载到 `/run/hai/config`，编辑器原子替换文件也会被下一次启动读取。私有代理标记和 Node 启动参数由部署装配管理。静态 Web、中间件原生环境、端口/挂载、Nginx 路由与限额变更仍需部署。仅更新 Web/中间件保留当前应用配置。后端局部更新保留服务器托管连接，其余值来自新包，全量更新采用新包并按已有凭据状态定稿。手工修改先备份，长期配置同步回源环境。

各 release 保留配置快照。单文件不超过 1 MiB，缺失、不可读、重复变量或超限阻止启动。Node 启动器按字面规则加载 dotenv，行末的 `# hai:json` 用于恢复值中的回车等转义字符，编辑时保留。同源细项覆盖 JSON，显式进程 HAI 配置优先。修改后重启并验证健康和受影响业务，失败时恢复备份再重启。

每个部署包的外层 `README.txt` 和归档内 `APPLY.txt` 都包含文件索引、环境优先级、当前包的变量名和排障步骤。解包目录的 `config/.env.runtime` 是发布输入，部署根下的是当前运行配置，`releases/<ID>/` 下的是历史记录。外部 PostgreSQL 改密后更新项目源环境并发布后端。部署校验拒绝 URL 与分字段密码冲突，增量切换外部与随包中间件需要改用全量发布。 `HAI_SERV_REFRESH_COOKIE_SECURE` 独立于 `HAI_SERV` 父配置，容器部署接受 `true`、`false` 或空值。

目标机部署成功后，以原部署账号在实际部署根运行 `./status.sh` 查询容器状态，或运行 `./logs.sh --tail 100 -f serv` 跟随服务日志。`./start.sh` 使用本地镜像启动或恢复容器，`./stop.sh` 停止容器，`./restart.sh` 重启现有容器。五个脚本均可指定服务名，默认操作 `current` 所指发布的全部服务。启停和重启与发布共用 `.deploy.lock`，容器停止后保留数据卷。已有目标下一次成功发布时获得脚本。

访问规则文件的快照、只读挂载和运维边界见 [请求访问控制](../hai-app-create/request-access.md#部署与公共边界)。

## 发布失败与回退

记录工具预检、基线、上传、摘要、容器和 HTTP 健康的真实阶段。服务验证通过才更新服务器 `current`。恢复时按旧发布的容器和健康入口核验，`recoveryStatus` 区分 not-needed/passed/failed/stopped。服务器已完成但外部网络失败时，先检查已完成的结果及入口。部署与恢复不撤销业务数据修改。

保留固定 `.deploy.lock`，Linux flock 在所有持有者退出后释放。强杀或断电可能没有终态；确认容器、镜像与 `current` 后用新包恢复。已成功发布后手工回退使用当前 CLI、旧完整应用制品与匹配配置，省略 `--build` 和 `--services`，重新生成全量交付。先核对持久卷、迁移兼容和备份；当前工具规划的中间件不保证与旧应用打包时的版本一致。

## SDK

deploy.init 后检查 HaiResult.success，deploy.deployApp 接收 artifactDir、bundleOnly、selectedServices、runtime 与 onProgress。finally 中 deploy.close。deploy.scan 和 deploy.credentials.* 不依赖 init。Vercel 只消费已有 .vercel/output，不执行源码构建，也不支持 Compose 离线/部分更新。

编排平台先用 `deploy.verifyBuildReceipt` 核对 CLI v1 回执和 v5 归档，再持久化私有包的部署 ID、路径和摘要。对同一个已登记的 SSH 目标调用 `deploy.executeBundle`，随后用 `deploy.verifyDeployment` 独立核对远端终态、运行镜像和健康入口。已断线或只有 `pending_verify` 时继续只读核对。框架校验冻结归档和实际运行容器的镜像身份。经典 Docker、Podman 与 Docker containerd 都使用 `deploy.verifyDeployment`。containerd 从实际容器的平台清单核对配置摘要。原包丢失时可重新从已登记制品准备归档。

下载源由 `--image-source official|cn|custom` 控制构建和打包中间件，`--npm-source` 只随 `--build` 作用于 Corepack/pnpm。SDK 的 DeployAppOptions.imageSource 接收 `{ type, registries? }`，proxy 接收 `{ mode, url?, bypass? }`。`deploy.resolveImageReference` 和 `deploy.resolveDownloadProxy` 无需初始化。镜像原始引用及映射结果都不能以 `-` 开头或包含空白、空路径段。打包时先验证原始引用，再查询本机缓存。配置、优先级与代理边界见 [hai-build 下载源与代理](../hai-build/reference.md#下载源与代理)。SDK 拉取子进程会覆盖代理变量，远程引擎仍需自身设置。镜像归档保持原始标签。

内部命令工具须显式枚举 `secrets`（包括转换后的敏感字面量），成功/失败/回调均跨块脱敏。不得向日志附加原始异常 cause。捕获默认每流末尾 1 Mi 字符，结构化消费先检查截断标志。异步输出回调按序等待并保持 pipe 背压。进度每行最多解析 512 字符，超时后确认远程执行状态。详细边界见 [middleware.md](middleware.md#命令输出)。

超时或输入/输出失败会终止本地受管理 Job/进程组并等待核验。Windows 用系统 PowerShell/.NET 内嵌 Job，先挂起创建、分配成功才恢复，失败不降级裸进程。POSIX 后代须保留继承的进程组。`terminationTimeoutMs` 默认 10000、最大 60000 毫秒，核验失败返回 unknown。失败分支用 `deploy.getDeployCommandState(error)` 读取 localTermination 和 remoteExecution，CLI 分别显示。仅新连接读到完整、ID 匹配的原子结果才确认远端 finished，并给出结果路径和退出码。状态未知时，先核对 current、步骤和实际服务，再决定是否重跑发布或回滚。

## Vercel

仅交付已有的 `.vercel/output`，先检查预构建制品。Vercel 请求只发往官方 API，拒绝重定向，单次 API 请求及 JSON 响应读取受 30 秒期限约束。超时、仍在构建或取消时保留平台部署 ID 和实际结果，通过平台只读查询决定下一步；环境变量部分写入失败时停止发布。
