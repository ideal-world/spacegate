# 应用目录和依赖

先选当前工程的架构。只建承载实际职责的文件，保留现有公开入口和生成器注册点。新增业务放对应领域，避免把所有功能堆在一个 service、store 或数据库文件。迁移已有目录先核实调用方、脚本、部署入口和测试。

| 工程 | 入口与责任 |
| --- | --- |
| SvelteKit | 见 [路由示例](reference.md#目录结构约定)。src/routes 处理路由、load 和端点，src/lib/server 放服务端模块。组件、stores 和客户端服务放 src/lib 下对应目录。浏览器不引入服务端实现 |
| API | apps 下的 contract 放 schema、契约和类型，serv 下的 src/app.ts 装配应用，src/server/procedures 聚合接口。业务增长后在 src/server/modules 按领域扩展 |
| Fullstack | packages 下的 contract 不依赖具体实现。serv 的 src/app-server.ts 装配服务。shared 的 src/lib/pages 放路由页面，components 放展示，stores 和 api 负责状态、请求及适配。apps 下各端只做宿主接入和专属界面 |
| 纯客户端 | 入口 App.svelte 或既有路由。src/views 或 src/lib/pages 组织页面，复用组件和状态放 src/lib，平台适配隔离在宿主。仅通过公开客户端访问后端 |

多业务服务端以 src/server 为根。以订单为例，procedures 注册并校验接口，modules/orders/order-service.ts 落实权限和业务规则，复杂数据访问拆到同目录 order-repository.ts。其他领域调用公开服务，不能跨领域访问 repository。common 放跨领域错误与纯工具，infrastructure 管理资源启动、关闭和回滚。简单功能保留一个文件即可。语言资源见 [i18n](i18n.md)。

复查从路由跟到契约、procedure、服务和存储，记录本次触及的层与直接消费者。检查服务不引用组件、公共层不依赖具体业务、contract 不反向导入服务或客户端实现。

### 多机接流

使用具有独立实例 ID 的至少两个实例，数据库、Redis 与对象存储连接到具备切换能力的外部服务。Serv 用 `readiness` 探测依赖，遵守传入的取消信号。`/ready` 失败应摘流，`/health` 用于存活检查。Reach 延迟队列按 `queue.concurrency` 限制每个副本的在途投递数，按最大发布副本数和供应商配额分配预算。执行节点与入口、数据库分机部署，失去所有权的任务先核对外部效果。
