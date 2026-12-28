---
name: hai-ui
description: "使用 @h-ai/ui 实现 Svelte 5 界面的表单、列表、看板、引导、认证或 AI 工作区。"
---

# hai-ui

先检查安装版本的公开导出、Tailwind 扫描和主题 CSS。按[前端选择顺序](../hai-app-create/framework-reuse.md#前端选择顺序)核对场景、扩展点和控制器，记录需要降低复用层级的具体限制。新页面或明显改版用 [hai-ui-design](../hai-ui-design/SKILL.md) 规划，真实页面用 [hai-ui-review](../hai-ui-review/SKILL.md) 走查。

管理列表在编码前完整核对 [六项操作](crud.md)，涉及行操作、表单或反馈同时读 [交互规则](interaction.md)。复查按实际页面和请求重做。

| 任务 | 按需读取 |
| --- | --- |
| Vite、Tailwind、主题和公开导入 | [项目配置](reference.md#项目配置从-npm-安装)、[主题系统](reference.md#主题系统) |
| 认证、后台、设置、App、门户与可调整分栏 | [页面布局与分栏](reference.md#页面布局与分栏) |
| 管理列表、查询状态、编辑或反馈处理 | 先做 [CRUD 复用检查](crud.md)，再查[页面配置](reference.md#crudpage-配置重点)和[客户端控制器](reference.md#纯客户端控制器与惰性页签) |
| 表单、校验或提交 | [表单与布局](reference.md#表单布局与错误提示)、[真实提交与恢复](../hai-ui-review/checklist.md#同类组件与真实提交) |
| 列设置、排序与查询重置 | [表格偏好](reference.md#表格偏好) |
| 表格选择、分栏、目录与执行日志 | [列表选择与详情](reference.md#列表选择与详情) |
| 登录、会话恢复和敏感操作 | [认证页面](reference.md#配置驱动认证页面) |
| 操作结果、错误和追踪编号 | [Toast 反馈](interaction.md) |
| 指标卡、图表、看板 | [图表与看板](charts.md) |
| 操作引导、Cookie 提示、帮助中心 | [引导](guide.md) |
| 工具工作台、产物、原型修改与受限预览 | [宿主接入与预览](tool-workspaces.md) |
| AI 内容、源码工作区或 ACP | [AI 场景](reference.md#ai-场景组件)、[代码工作区](reference.md#代码工作区)、[ACP 控件](reference.md#acp-交互控件) |

应用提供数据、回调、权限和业务文案。组件内置翻译沿公开接口使用。SSR 避免直接访问浏览器全局，AI 文本、Markdown 和代码执行分别按实际内容边界处理。按真实页面验窄容器、长内容、键盘、主题、失败和重试；列表保留已提交条件和独立滚动，表单保持错误定位及可恢复输入。
