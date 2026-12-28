---
name: hai-datapipe
description: "使用 @h-ai/datapipe 清洗、分块或串联预处理文本，适用于 RAG 入库前准备。"
---

# hai-datapipe

`datapipe.clean`、`chunk`、`pipeline` 无模块生命周期。先核对现有知识入库流程是否已清洗和分块，避免二次切分。应用补充业务格式转换与来源标识。按原文结构选分块策略，明确 `maxSize`、`overlap` 和字符/词边界，再检查 HaiResult。目标模型的 token 预算与 embedding 另按模型契约处理。

从可信配置读取正则和转换函数。单块上限包含重叠，单次还有块数和累计长度限制。处理空文本、无效配置和自定义转换失败，保留入库所需元数据。具体计量、`CHUNK_LIMIT_EXCEEDED` 与 [清洗/分块 API](reference.md#核心-api)、[组合示例](reference.md#常见模式) 按当前版本核对。
