# 构建参考

## 源码与静态网站

先从入口和 scripts 区分 SvelteKit、独立 API、Fullstack 和 Vite SPA。独立 API 通常在 `apps/<项目>-serv`，Fullstack 后端通常在 `packages/<项目>-serv`，前端在 `apps/`。实际路径以项目为准。只在项目已使用 `@h-ai/kit/adapter` 时沿用该适配器，按项目的 Vite 插件与当前包签名切换模式。

website 模板默认 Node SSR，只安装 Core、Kit、UI。无服务端业务依赖的站点可以显式切到完整静态预渲染：

```sh
HAI_BUILD_STATIC=1 PUBLIC_BASE_PATH=/docs-site pnpm build
```

将 `/docs-site` 替换为发布目录，域名根用空字符串。PowerShell 先设置相同进程环境变量，再调用 `pnpm.cmd build`。静态开关只适用于 website 的 compile，省略或设为 0 使用 SSR。静态构建拒绝服务端业务模块、自定义 API/actions、未预渲染页面和静态目录中的 `.env`、`.env.*` 及符号链接。默认健康端点不发布。用 preview 验首页、深链刷新和资源，上传 Pages/CDN 时保留 `.nojekyll`。具体路径及部署验证见 [网站挂载目录](paths.md)。

源码与镜像构建不加载部署环境。Vite 的 `envDir` 与 SvelteKit 的 `kit.env.dir` 分开控制。开发/预览沿现有 Core loader，部署或原生宿主只提供白名单中的公开运行配置。使用临时非秘密哨兵检验两个构建入口的隔离。

## 镜像和制品

```sh
hai build --target image --images web --json
```

`--images` 省略时构建 `hai.json.build.images` 中全部角色，使用每项的独立 Dockerfile。镜像角色为 `serv` 和 `web`，原生 `app`/`desktop` 使用不同目标。默认最多两个镜像并行，`--concurrency 1` 串行，auto 探测优先选择可用 Podman，其次 Docker。先验证目标 Dockerfile、构建上下文及引擎可达。仅已授权修改或验证的可信构建上下文参与构建。

镜像记录使用工程根 `package.json.name` 的规范化身份与 `version`，不能缺省为框架或服务子包版本。引用格式为 `localhost/hai-<项目>-<角色>:<buildId>`。归档位于 `.hai/build/docker/` 下的构建批次目录，以 `latest` 记录最后成功批次的相对目录。全部目标成功并完成指针更新后才保留新批次；部署自动化使用本次回执的精确 `artifactDir`。

镜像清单统一使用 **格式 5**，域名根的 `webBasePath` 为空字符串，子目录记录实际前缀。`primaryService`、`hasWeb` 和可选端口表示完整拓扑，部分构建仍保留未选镜像的显式端口。归档记录实际 OS、架构、镜像引用及 SHA-256。构建来源 `source.dirty` 涵盖工程和所选 context/Dockerfile 的未忽略文件，跨仓库或检查不完整时为 null，发布仍需固定提交的受控检出。

`--json` 成功时输出单行 v1 回执，进度与失败在 stderr。TypeScript 编排可用 `deploy.verifyBuildReceipt(stdout, { projectDir, projectName })` 核对回执、v5 清单和归档，然后用返回的 `artifactDir` 交付。需要校验来源、平台和角色时按已安装版本指定对应条件。

构建器在 context 内的 `images/dependencies/` 准备安装输入和 `.managed.json`。file: 归档、补丁及 workspace 元数据须进入下载上下文，原生缓存区分 OS、架构和 ABI。缓存目录不能是符号链接或 junction，缓存文件不能是链接或多硬链接。只处理本次诊断的缓存路径，保留不变文件的时间戳。Dockerfile 用 `pnpm fetch` 后执行 `pnpm install --offline --frozen-lockfile`，用 `pnpm pm deploy` 避免碰到同名项目脚本。Linux 脚本与 Dockerfile 保留 LF，工具、基础和中间件镜像使用明确版本。默认生成的 CPU 镜像跳过 ONNX CUDA 下载，有 GPU 需求时定制实际目标镜像。

## 下载源与代理

```sh
pnpm build --target image --image-source cn --npm-source cn
pnpm build --target image --proxy-mode custom --proxy-url http://127.0.0.1:10808
pnpm build --target image --image-source custom --image-mirrors "docker.io=mirror.example.com/docker.io,ghcr.io=mirror.example.com/ghcr.io" --npm-source custom --npm-registry https://npm.example.com/registry
```

首次交互保存尚未配置的 `hai.json.build.sources.image` / `.npm` 与 `build.proxy`。命令参数优先且不回写，已保存值其次；非交互未配置时官方源与 inherit 代理。image 形如 `{ "type": "custom", "registries": { "docker.io": "mirror.example.com/docker.io", "ghcr.io": "mirror.example.com/ghcr.io" } }`，npm 形如 `{ "type": "custom", "registry": "https://npm.example.com/registry" }`。official/cn 只需 type。cn 使用毫秒镜像的 docker.1ms.run / ghcr.1ms.run 及 registry.npmmirror.com；公共服务有同步延迟和限流，需验证实际版本。打包中间件会复用本地原始镜像，缺失时从所选源拉取并恢复原标签，离线包与部署身份保持一致。

代理形如 `{ "mode": "custom", "url": "http://127.0.0.1:10808", "bypass": "localhost,127.0.0.1" }`。inherit 使用进程变量；system 读取 Windows/macOS 静态代理，PAC/自动发现或其他平台用继承/自定义；none 清空本次代理变量，--no-http-proxy 等价 none。自定义地址不含认证，认证代理仅从环境继承。Podman 默认构建网络保留原代理地址，显式 --network pasta 等隔离网络时回环地址替换为 host.containers.internal；Docker 非 host 网络使用 host.docker.internal。须验证真实构建网络，run 结果不能代替；默认不通时显式试 --network pasta 或改用可达代理地址。Docker/远程 Podman 拉取使用引擎侧代理，不能用构建参数代替配置引擎，修改与重启独立安排。

容器 `run` 能访问 npm、而构建中的 Corepack 无法下载时，检查构建网络的 DNS 和代理。代理端口可达时，再核对 `corepack prepare` 是否通过该代理实际下载。受控 Podman 本地验证可用同一 Dockerfile 显式加 `--network host` 对照，保留默认网络的诊断结果。

Dockerfile 在 FROM 前声明 HAI_NODE_IMAGE / 适用的 HAI_NGINX_IMAGE，构建阶段用 HAI_NPM_REGISTRY 设置 COREPACK_NPM_REGISTRY、npm_config_registry、pnpm_config_registry。首个下载步骤验证代理 TCP 可达性。生成的 Dockerfile 仅为 `corepack prepare` 设置 `NODE_USE_ENV_PROXY=1`，让 Corepack 下载 pnpm 或 Yarn 时读取构建代理。代理变量和这个 Node 开关都只在构建阶段使用。显式 tarball/Git URL 和原生包按各自地址下载。SQLite 13 原生二进制随 npm 包交付，使用同一 npm 源。deploy 的 npm 参数须与 --build 一起使用。

## 原生构建

从工程根选择 `hai.json.build.app` 或 `build.desktop` 中已配置的工程。Android 调试容器入口是 `pnpm build --target app --platform android --runtime auto --debug`；省略 `--debug` 需发布签名，省略 runtime 使用本机工具链。iOS 需要 macOS/Xcode。App 先设置公开运行配置，再同步打包资源，生产构建拒绝 `CAPACITOR_SERVER_URL`。有已交付的 `hai-capacitor` 时查看其中 Android 容器打包示例。

已有 Android 工程、本机 JDK 和 Android SDK 时，可以在独立移动端或 Fullstack 的 App 工作区运行 `pnpm cap:build:android:debug`。该脚本调用工程根的 `hai build --target app --platform android --debug`，按宿主系统选择 Gradle wrapper。生成的 APK 保留在 Android 工程中，并复制到工程根的 `.hai/build/app/android/debug/` 下。用打包命令打印的路径取本次制品。

Desktop 通过 `pnpm build --target desktop --platform <系统> --arch <架构>` 或生成项目的 `pnpm tauri:build` 入口调用本地 Tauri，准备对应系统的 Rust target、SDK 和打包工具。开发/发布保持生成的 `run-tauri.mjs` 入口。桌面更新按工作区 README 配置清单、公钥及必要签名，在支持的正式包上验安装和重启。

原生名称复用 `_core.yml.name` 与 `HAI_CORE_NAME`；Fullstack 从工程根环境和服务端 YAML 解析。正式打包默认 prod，Tauri 开发默认 dev，环境可显式选择。缺省名称采用 Core 默认配置。版本和构建身份见本次目标清单，Capacitor/Tauri 中间目录由其工具链管理。成品归档到 `.hai/build/app/` 或 `.hai/build/desktop/`，区分平台、架构及构建类型。用实际归档验证签名、安装、启动和 API 请求。
