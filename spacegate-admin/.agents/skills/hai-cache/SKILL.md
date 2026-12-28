---
name: hai-cache
description: "使用 @h-ai/cache 接入 Redis 或开发 Memory，处理 TTL、集合、原子写入和分布式锁。"
---

# hai-cache

服务端通过 [配置与初始化](reference.md#使用步骤) 选择 Provider。生产使用共享 Redis；开发或显式测试可用单进程 Memory。先检查 init，再使用 KV 或集合，关闭时处理实际结果。缓存键、值结构和过期策略变化按 [hai-change-plan](../hai-change-plan/SKILL.md) 核对影响。

- 共享去重和互斥先核对条件写入、CAS 与锁。复用已有 Provider，应用负责业务键、有效期和最终写入约束，不能用进程内集合替代跨节点状态。
- 条件写入和单键 CAS 同时判断 `success` 与布尔 `data`。TTL、范围与 Cluster 原子性见 [Cache API](reference.md#核心-api)。
- [分布式锁](reference.md#分布式锁cachelock) 的续期和释放必须传本次 owner，丢锁后停止保护动作。最终共享写入还需资源自己的 CAS、版本条件或事务约束。
- 验证过期、连接失败、竞争及锁过期后的旧任务，生产故障按 [共享状态](reference.md#生产共享状态) 处理。
- 短期 SSE 正文可用 [Redis Streams 回放](reference.md#redis-replay)。最后的回复和业务历史应按应用的持久契约保存。
