---
name: hai-app-create
description: "在 hai 应用中新增、修改或修复页面、API、服务及数据模型，复用当前版本的框架能力。"
---

# hai-app-create

先按 [架构](architecture.md) 与 [代码及交付检查](coding.md) 确认适用边界。用户可见文案读 [i18n](i18n.md)。涉及管理列表、表单或提示时，完整核对随前端交付的 hai-ui/crud.md、hai-ui/interaction.md 中相关动作。涉及接口、服务和存储时，在写代码前查相应的 contract、serv、reldb 等实际使用的 Skill 和公开类型。

1. 读取 [项目共同规则](project.md)、当前需求、应用入口和依赖。按 [应用开发决策](development.md#先确认应用与版本) 确认 SvelteKit、独立 API、Fullstack 或 Vite/原生布局。业务以用户当前要求与指定文档为准，差异按 [需求与模板的关系](development.md#需求与模板的关系) 处理。
2. 按[框架能力应用尽用](framework-reuse.md)逐项匹配需求，跨模块填写匹配表，按[能力表](development.md#将需求映射到现有能力)核对所选模块。适用能力必须复用，模板裁剪和自定义实现须有依据，公共缺口单列反馈。
3. 按 [hai-change-plan](../hai-change-plan/SKILL.md) 核对方案和影响的确认范围。从现有路由、契约或服务扩展业务。新增或改变行为时用目标用例验证，保留仍适用的回归。
4. 按[分轮验证](../hai-app-tests/validation.md)选择门禁，按[应用审查](../hai-app-review/SKILL.md)复核输入、权限和失败路径。完成[交付前复用审查](framework-reuse.md#交付前复用审查)，记录实际结果及同步项。

## 按任务读取

- 脚手架、新模块或生成文件，读 [CLI 安装与命令](development.md#cli-安装与命令)。修改配置时[核对实际生效值](development.md#核对实际生效值)。
- 从需求或设计文档统筹规划、执行或返修，进入 [hai-spec-implement](../hai-spec-implement/SKILL.md)。仅审查规格是否可生成时用 [hai-spec-review](../hai-spec-review/SKILL.md)。
- 页面、端点、服务与数据模型示例，见 [实现参考](reference.md#目录结构约定)。多模块启动与回滚用 [初始化顺序](reference.md#初始化顺序)。
- 新页面或明显改版按「设计 → 组件实现 → 真实页面走查」选择已交付的 `hai-ui-design`、`hai-ui`、`hai-ui-review`。局部修复沿用现有设计。引导与帮助的宿主约定见 [应用开发决策](development.md#先确认应用与版本)。
- 输入校验、请求权限、环境边界用 [契约与安全边界](development.md#落实契约与安全边界)。实现错误处理时用 [日志与错误诊断](logging.md)，配置请求来源与加密规则时用 [请求访问控制](request-access.md)。
