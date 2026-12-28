---
name: hai-scheduler
description: "使用 @h-ai/scheduler 装配定时或手动任务、HTTP/JS/Hook、共享回执或日志补写。"
---

# hai-scheduler

先初始化 RelDB，再按 [初始化与任务注册](reference.md#使用步骤) 装配任务、执行器和关闭钩子。任务合并使用唯一 ID；从共享状态读取启用、删除或改期结果。JS 执行器只运行可信代码，worker/vm 无安全隔离承诺。

- Fullstack 已有审计调度时，核对 `audit.schedulerPlan` 与宿主初始化入口。合并业务任务时保留已有计划，复核启用条件，不另起定时器重复触发。任务授权与业务幂等由宿主落实。
- 为 HTTP/Hook 明确 timeout、响应预算、信号与 `occurrenceId`。只有实际原子持久去重成立时才设置 `idempotent: true`，详见 [共享执行租约](reference.md#共享执行租约)。
- 区分业务执行和日志持久化。用 `execution.get` 核对回执，`pending` 按 [日志补写](reference.md#日志失败与补写) 修复。unknown 或 unconfirmed 先确认旧执行者已停止，再核对外部效果与共享记录；可信人工按版本裁定。
- 验证手动/定时竞争、时区、存储时钟与真正的锁等待、取消和任务定义变动。使用 `await scheduler.close()` 排空本模块，再关闭 RelDB。
