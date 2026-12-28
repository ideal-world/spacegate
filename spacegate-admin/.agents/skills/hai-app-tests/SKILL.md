---
name: hai-app-tests
description: "编写或修复 hai 应用的 Vitest/Playwright 测试，按受影响用户流程选择、执行和复核质量门禁。"
---

# hai-app-tests

1. 从需求、Git 差异和直接调用方确定待验证行为，沿用[交接契约](../hai-spec-implement/handoff.md)的验收编号。按[框架内置行为验收](reference.md#框架内置行为验收)核对实际接入效果。使用现有夹具，选能验证结果的最小测试层，关键跨层流程保留端到端证据。
2. 新增或修复行为时先验证目标用例因该行为缺失而失败。目标用例已通过时查是否已满足要求，保留仍适用的回归；过期模板断言按已确认的需求调整并写清依据。定义新契约的断言与实现按 [hai-change-plan](../hai-change-plan/SKILL.md) 核对确认，只复现当前行为的验证可继续。
3. 涉及脚本、脚手架或类型断言时先[验证命令与测试是否生效](validation.md#验证命令与测试是否生效)。按 [分轮验证](validation.md) 选范围、收集结果、集中修复和定向复测。分别报告静态、mock、浏览器、容器、原生或真实 Provider 证据，关联最终代码版本、环境和命令。纯文案与格式按影响验证。

按需要读取 [Vitest 示例](reference.md#单元测试vitest)、[Playwright 示例](reference.md#e2e-测试playwright) 或 [断言规范](reference.md#断言规范)。合并和删除用例前核对独有风险及剩余覆盖，见 [测试增删与排错](../hai-app-create/collaboration.md#测试增删与排错)。

## 复核本轮差异

用最终版本验证检查命令实际覆盖目标文件。用户任务覆盖首次加载、筛选翻页、编辑失败后纠错、语言切换与真实请求次数。核对动态键、互斥启动分支及服务端请求语言。 按 [交付检查](../hai-app-create/coding.md) 核对报告、例外和缺失的运行证据。
