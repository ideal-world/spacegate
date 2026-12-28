---
name: hai-audit
description: "接入 @h-ai/audit 记录和查询业务操作，配置保留、私有归档或分级告警。"
---

# hai-audit

在服务端先初始化 RelDB，再 `audit.init`，检查表和策略准备结果。关闭时先停使用审计的宿主任务，再关闭 Audit 和依赖。记录可信事件主体、请求关联和业务结果，按策略脱敏。强制审计与业务写入使用同一事务，提交前检查审计结果；回滚后的失败事件在入口记录。

- 后台日志查询复用 `audit.list`，资源名、动作或结果代码的关键词传 `search`。`audit.countByOutcome` 使用相同的授权范围和筛选。核对应用 contract 和共享查询状态是否透传，禁止逐页扫描或从本页推算统计。旧版未提供时按[公共缺口](../hai-app-create/framework-reuse.md#公共缺口)记录。
- [事件与查询](reference.md#核心-api) 包括主体快照、分类、按窗口统计、审计上下文和事务写入。Fullstack 重组时同时核对业务写入和管理端查询，应用限定可见范围与敏感字段。
- [配置、保留与归档](reference.md#使用步骤) 说明最低保留、私有 Storage 注入、稳定归档 ID 和校验。备份需要独立恢复证据。
- [分级告警](reference.md#分级告警) 说明共享领取与发送状态。启用归档或告警的定时任务时，由宿主将 `audit.schedulerPlan` 合入 Scheduler；验证实际提交/入队和失败状态。
