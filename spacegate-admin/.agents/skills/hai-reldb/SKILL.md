---
name: hai-reldb
description: "使用 @h-ai/reldb 访问 SQLite、PostgreSQL 或 MySQL，编写 SQL、CRUD、DDL、事务和分页。"
---

# hai-reldb

先确认数据归属。框架模块的数据通过所属模块公开服务访问，不能绕过 IAM、Feedback、Audit 等直接查表。应用表先用现有 Repository、CRUD、分页和事务，业务范围与筛选同时用于数据和计数。模块查询确有不足时按[公共缺口](../hai-app-create/framework-reuse.md#公共缺口)反馈。

1. 从 [数据库配置](reference.md#使用步骤) 核对实际 Provider，校验 `_db.yml` 对应的 `db` 配置并检查 init。运行时只在服务端使用，纯配置验证可从 `@h-ai/reldb/schemas` 导入。表或索引的改动按 [hai-change-plan](../hai-change-plan/SKILL.md) 说明旧数据与调用方影响，按[列宽、时间与旧表](reference.md#验证列宽时间和旧表)检查实际写入。
2. SQL 值用参数，动态标识符和排序使用白名单。CRUD 的 `dbType` 与实际后端一致。用 [SQL、CRUD、分页和 JSON 参考](reference.md#核心-api) 核对后端差异及返回值。并发 JSON 更新应把 `reldb.json.merge` 的表达式和参数一起交给 UPDATE，回读核对未修改的字段。
3. 事务业务返回 HaiResult 时用 `tx.wrapResult`。普通值用 `tx.wrap`，它只在抛错时回滚。同一事务的全部操作共享回调给的 `tx`。并发准备 PostgreSQL 表结构用 `reldb.prepareSchema` 与回调给的 `ddl`、`sql`；详见 [事务与 schema](reference.md#事务--reldbtx)。
4. 按实际错误码区分唯一键冲突、池超时和排队失败，保留脱敏诊断。测试关键事务的提交和回滚，关闭时处理真实结果。HTTP/UI 掩码与关联号按 [日志与错误诊断](../hai-app-create/logging.md)。
