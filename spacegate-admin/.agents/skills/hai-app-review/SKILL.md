---
name: hai-app-review
description: "审查 hai 应用实现的路由、服务、框架复用、安全与业务行为，适用于应用审查或开发后自查。"
---

# hai-app-review

按用户指定范围审查现有实现。只读审查交付发现和验证建议。已有修复授权时，按 [hai-change-plan](../hai-change-plan/SKILL.md) 核对方案确认，再修复和定向复测。

1. 确认用户需求、应用架构、实际依赖与当前差异。只检查本次范围，关联 [验收与证据](../hai-spec-implement/handoff.md)。仅与模板默认行为不同的需求按 [模板适配](../hai-app-create/development.md#需求与模板的关系) 追踪。审查固定 PR、提交或分支的差异时，由 [hai-pr-review](../hai-pr-review/SKILL.md) 统筹比较与交付结论。
2. 做[框架复用专项审查](differential.md#框架复用专项审查)，沿实际调用链追踪输入、可信身份、资源授权、业务副作用、响应和用户反馈。按[项目共同规则](../hai-app-create/project.md#实现与安全)和[契约与安全边界](../hai-app-create/development.md#落实契约与安全边界)验证非法输入无写入、读取权限失败会拒绝、共享写入的事务/幂等及失败清理。
3. 区分传输、业务和外部效果。Serv 普通 procedure 可在 HTTP 200 返回失败 HaiResult，Kit 端点按自身响应契约传播状态，宿主控制流保留实际抛错语义。涉及上传、投递、支付、调度或订阅时，按[取消、重试与部分成功](differential.md#取消重试与部分成功)核对业务状态。出现空结果或降级时，从实现和测试确认依赖失败有可观察反馈。涉及错误处理时读 [日志与错误诊断](../hai-app-create/logging.md)。
4. 从现有单元、集成或 E2E 证据核对实际行为。涉及页面时检查完整业务与服务端权限，界面布局和交互交给已交付的 `hai-ui-review`，共享运行证据。typecheck 和 lint 提供静态证据，权限、状态、资源释放和恢复须有相应运行证据；缺口明确记录。

用 [差异审查](differential.md) 固定 Git 比较并复核直接调用方。按 [报告与影响评估](../hai-app-create/collaboration.md#审查报告与变更影响评估) 提交有位置、触发条件、用户影响和验收办法的发现。已有授权的修复按 [分轮验证](../hai-app-tests/validation.md) 记录当前验证和同步结果。

## 复核本轮差异

从最终差异反推实际涉及的层，重新核对 [目录](../hai-app-create/architecture.md)、[文案](../hai-app-create/i18n.md) 和实际复用。定位每项自定义实现，核实公开接口不足的证据。 按 [交付检查](../hai-app-create/coding.md) 核对报告、例外和缺失的运行证据。
