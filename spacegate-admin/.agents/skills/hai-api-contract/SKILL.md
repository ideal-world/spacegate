---
name: hai-api-contract
description: "使用 @h-ai/api-contract 声明共享 HTTP 操作、组合领域并连接 Serv、Kit 或类型化客户端。"
---

# hai-api-contract

1. 先查实际公开入口、现有领域与输入输出 Schema。例如反馈的管理与个人列表共用 `FeedbackListInputSchema`，新增筛选先查字段与调用方透传。仅为业务独有操作用 [route](reference.md#declare-routes) 声明 HTTP 方法、业务路径与输入输出。契约无需初始化，业务实现和凭据留在宿主。
2. 用 [create](reference.md#compose-domains) 组合领域，条件配置用 `satisfies CreateApiContractOptions` 保留具名类型。用 [pathOf](reference.md#read-route-path) 从已声明的操作读取业务路径；传输前缀按宿主配置。
3. 分别按 [Serv](reference.md#use-with-serv)、[Kit](reference.md#use-with-kit) 或 [客户端](reference.md#use-with-client) 核对挂载的操作、校验与返回。独立契约包实际构建声明，需要的上游公共类型从包入口导入。
4. 增删改接口前按 [hai-change-plan](../hai-change-plan/SKILL.md) 核对输入输出与消费者，验证实际挂载路径及正常、无权限和无效输入的结果。
