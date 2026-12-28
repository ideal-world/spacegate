# 操作与提示

## Toast 反馈

应用从轻量 `@h-ai/ui/toast` 导入 `ui`，根布局只挂载一次 `ToastContainer` 或复用它的 `MessageContainer`。即时操作结果用 `ui.notifySuccess`、`ui.notifyError`、`ui.notifyInfo` 或 `ui.notifyWarning`。字段旁保留错误标记、读屏关联和恢复动作，持续性的 info/success 可用 Alert。

Toast 默认右下角，FIFO 队列逐条展示并从展示时计时。默认 3 秒，notifyError 和 notifyWarning 默认 5 秒。`ui.toast.add` 支持六个位置，`duration: 0` 需手动关闭。悬停、聚焦或展开时暂停。验证 F8 聚焦或返回、Escape 关闭后焦点恢复，包含从 Modal 触发的提示。

向 `ui.notifyError` 传原始错误对象或安全本地化文案。包装领域错误时用 Error 的 cause 保留关联，普通 Error 和 5xx 仍使用兜底。有效 traceId 在排查图标展开后查看和复制。不要把编号直接拼进正文或只传 `error.message`。需要本地化时，用 `core.error.formatMessage({ message, traceId })` 交给 Toast，确保 Tailwind 已启用 Tabler 图标。响应式提示用 `ui.useToastFeedback` 去重，同一来源更新或清空时替换或移除旧通知。

## 统一交互

- 同类页面对照同一角色、同一任务的已有操作。沿用内置编辑、删除、详情。附加行操作与相邻操作共用尺寸、顺序和样式。图标按钮提供本地化可访问名称和提示，移动卡片保持可达。确认型操作保留危险提示与取消路径。
- 每个运行中的界面只保留一个有效容器。普通业务调用继承右下角默认值。产品另有约定时仅在根容器统一配置。演示位置能力时只在具体演示调用说明用途。互斥启动分支可以分别挂载。
- 同一结果只通知一次。表单校验就近定位、保留输入。持续故障显示恢复入口。失败路径明确由场景组件或调用方之一反馈，禁止把同一条错误同时写入 Toast 和状态区。
- 在真实页面按相同操作检查成功、失败、快速重试、弹窗与关闭后焦点。核对实际显示位置、每次操作提示次数、长文和窄屏。FIFO 一次可见一条，等待关闭后检查是否还有重复项。
