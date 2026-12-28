---
name: hai-build
description: "构建或排查 hai 应用的源码、网站、容器镜像和原生安装包，选择实际构建入口与验证产物。"
---

# hai-build

先看当前工程的 README、`package.json`、锁文件及 `hai.json` 的 `build`。在根目录确认脚本、工具链和启用的构建目标；排错触及需确认的配置或核心流程时，按 [hai-change-plan](../hai-change-plan/SKILL.md) 取得方案确认。

| 目标 | 按需读取 |
| --- | --- |
| 源码编译，或 website 从 SSR 切换静态 | [源码与静态网站](reference.md#源码与静态网站) |
| Web 挂载在子目录 | [网站挂载目录](paths.md) |
| 容器镜像、构建批次及发布输入 | [镜像和制品](reference.md#镜像和制品) |
| 拉取镜像、安装依赖、代理或缓存故障 | [下载源与代理](reference.md#下载源与代理) |
| Android/iOS 或桌面安装包 | [原生构建](reference.md#原生构建) |

生成工程的 `pnpm build` 默认编译源码。一个 `hai build` 调用选择一个 target，按所选平台或运行时验证实际产物。容器交付时使用本次确切的 `artifactDir`，先核实项目、版本、架构、角色、目录和摘要，再按已交付的 `hai-deploy` 或工程部署文档继续。原生包按目标系统签名、安装及启动验证。多项独立门禁按 [分轮验证](../hai-app-tests/validation.md) 收集。
