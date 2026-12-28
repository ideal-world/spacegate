---
name: hai-deploy
description: "计划、打包、发布或恢复 hai 应用部署，处理离线交付、全量或按服务更新、SSH 与 Vercel prebuilt。"
---

# hai-deploy

1. 从工程根确认 `hai.json.deploy`、目标环境、服务、引擎和所选构建目录；需要新制品时按 [hai-build](../hai-build/SKILL.md) 构建。先核对计划及部署授权；涉及配置、核心流程或数据变更时按 [hai-change-plan](../hai-change-plan/SKILL.md) 取得方案确认。`--yes` 只控制交互。
2. 按目标选择 [只读计划](reference.md#只读计划)、[容器交付](reference.md#容器交付) 或 [Vercel](reference.md#vercel)。容器交付检查制品摘要与真实卷，首次部署或拓扑改变走全量，局部更新以服务器最后成功发布为基线。离线包与服务器成功状态分别记录。
3. 验证实际运行镜像、健康入口和受影响业务流程。断线或远端结果不明时先只读核对目标、发布 ID、`current` 和服务，再决定恢复。保留持久数据和对应配置的备份，按 [发布失败与回退](reference.md#发布失败与回退) 解释验证范围。

## 按需读取

- 环境来源、SSH、受管中间件和 S3 直连，见 [中间件参考](middleware.md)。
- 对外 HTTPS、证书与运行环境，见 [公开 HTTPS 入口](reference.md#公开-https-入口) 和 [后端运行配置重载](reference.md#后端运行配置重载)。
- 自动化编排，见 [SDK](reference.md#sdk)。
