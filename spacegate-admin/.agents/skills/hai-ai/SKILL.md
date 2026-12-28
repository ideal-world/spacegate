---
name: hai-ai
description: "接入 @h-ai/ai 的模型调用、流式输出、工具/MCP、RAG、记忆、图像、语音、A2A 或 ACP。"
---

# hai-ai

先核对版本、服务端或浏览器入口，以及当前任务的模型和状态依赖。通常先检查 `ai.init()` 结果，再运行领域操作；`ai.tools.adapt`、`ai.stream` 和本地模式的 `ai.file.parse` 可独立使用。生产状态使用 [共享 Store](reference.md#初始化与依赖)，临时 Store 用于开发或显式测试。

接入模型前先核对已有模型路由、流事件、工具适配和知识检索流程。有前端时先查相应 AI 场景组件。应用提供资源授权、业务工具和内容策略，不在页面另写同一流解析或任务状态管理。

| 任务 | 读取 |
| --- | --- |
| 配置模型、回退、LLM 或流式处理 | [使用指南](guide.md#配置要点)、[LLM API](reference.md#llm) 或 [流式处理](guide.md#流式处理) |
| 工具定义与适配、MCP、媒体处理 | [AI 工具指南](tools.md) |
| Embedding、RAG、Knowledge、Memory 和 Context | [记忆、RAG 与知识库](guide.md#记忆rag-与知识库) 或 [Context 管理器](guide.md#context-管理器) |
| 服务端音频或图像、浏览器录制与播放 | [Audio](reference.md#audio)、[Image](reference.md#image) 或 [浏览器端](reference.md#浏览器端) |
| A2A 连接与发布 | [A2A](reference.md#a2a) |
| ACP 会话、事件、受管容器或 worktree | [ACP 接入](acp.md) |
| 模型、MCP、检索源与运行环境的配置和数据库清单 | [资源清单](resources.md) |

检查 HaiResult 的 `success`，按流迭代的实际抛错处理失败、取消和清理。浏览器与代理沿可信会话绑定调用者及主体，语音使用一次性票据。共享 Memory/Context 显式传入主体与 scope，跨节点读取前加载实际快照。工具、过期生成或未知外部效果先查证，再决定恢复。

## 分布式提取与订阅

原生数据库记忆的 `extract` 可传 `latestOnly: true` 和稳定的 `objectId`。只允许最新受理的提取继续写入，同主体内已提交的结果保留。不同资料使用不同主体标识。A2A 使用数据库事务时快照与增量事件一起提交。换代会清理上一轮事件，禁止混用新旧写节点，恢复时成组还原快照、事件和上下文。
