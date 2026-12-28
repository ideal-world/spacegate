---
name: hai-payment
description: "接入微信、支付宝或 Stripe 的下单、客户端调起、验签通知、查单、退款或幂等履约。"
---

# hai-payment

服务端从可信业务订单读取主体、金额、币种和可支付状态，保存订单后再发起渠道请求。凭据经私有配置注入。按 [渠道配置与下单](reference.md#使用步骤) 核对微信 jsapi/OpenID、支付宝 h5 或 Stripe Checkout 支持的组合；Stripe 使用已初始化的共享 RelDB。浏览器执行已验证的 [支付参数](reference.md#客户端-api)。

1. 渠道下单、通知处理和查单分别用 `payment.createOrder`、`payment.handleNotify` 和 `payment.queryOrder`。向通知处理传原始请求正文和头，验签通过后应用核对商户、渠道、订单、金额、币种及 `eventId`。以共享事务提交订单状态、通知去重与 outbox 后再应答。订单双向重试及外部履约采用稳定幂等键。
2. 客户端调起、渠道 HTTP 成功、支付完成与退款完成分别查看实际状态。Stripe 只有可信 `paid` 才履约。退款、关单或超出渠道幂等期限的未知结果先查单核对，避免重放或回退已支付状态。
3. 按 [服务端 API](reference.md#核心-api服务端) 与 [回调和退款示例](reference.md#常见模式) 测试重复、乱序、金额/身份不匹配和取消。真实支付在授权范围内验证，先关 Payment 再关其依赖。
