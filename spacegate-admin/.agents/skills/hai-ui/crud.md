# CRUD 复用检查

后台管理列表默认使用 `CrudPage`。逐项对照已安装版本的公开类型和实际调用。记录由哪一层执行，业务确实不需要的项可省略。不得再加等效筛选弹窗、分页器、查询或刷新按钮、重复总数和第二套查询状态。

| 用户操作 | 先查内置能力 | 应用边界 |
| --- | --- | --- |
| 搜索、筛选、查询与重置 | 资源 `searchable`，字段 `filterable`、`filterMultiple`、`date-range` 的 `startKey` / `endKey`，`filtersExpanded`、`filterControl` | 仅替换专属输入。查询或 Enter 提交，翻页和排序使用已提交条件。应用转换业务时区、校验服务端参数 |
| 排序、分页与列设置 | `sortableColumns`、`pagination`、`tablePreferencesKey` | 仅开放后端支持的排序。表格按资源隔离偏好。启用 `showResultCount` 时用 `pagination.showTotal: false` 避免重复显示 |
| 选择、批量与行操作 | `selection`、`selectedKeys`、`isRowSelectable`、`batchActions`、`listItemActions` | 按稳定行键处理，服务端重新校验每个目标。业务列用 `tableCell`，业务命令用 `toolbarActions` |
| 创建、编辑、详情和删除 | `form`、字段布局与校验、`editFormExtra`、`detailColumns`、`detailExtra`、内置删除确认 | 应用提供写入接口、权限及专属字段。先用内置 `CrudEditPanel`，独立编辑场景再核对单独使用该面板，不能直接手拼 `Drawer` 和表单 |
| 加载、空态、失败与重试 | `loading`、`loaded`、`error`、`onRetry`、`keepPreviousData` | 连接同一查询来源。核对首次加载、空结果、刷新失败、重试与迟到响应 |
| 移动端卡片 | `card` 插槽替代表格，沿用查询与分页 | 按业务决定何时切换和展示哪些操作。卡片不会自动继承表格的列设置和选择列 |

只有上层公开入口无法表达目标流程时才组合 `CrudFilterBar`、`CrudDetailPanel`、`CrudEditPanel` 或 `TableToolbar`、`DataTable`、`Pagination`。例如必须展开独立分页子表时，先查 `CrudPage` 是否透传 `rowDetail`，再决定是否使用 `DataTable`。独立 `FilterBar` 的 `onreset` 由宿主清空条件并查询。`TableToolbar` / `CrudFilterBar` 的 `onfilterchange` 只通知草稿变化。

个人反馈和只需要状态、分页与对话的处理队列可用 `FeedbackList`。管理端要求与其他资源页一致的多条件查询和列设置时，先评估 `CrudPage` 配合 `FeedbackDetail`，复用授权后的反馈操作和服务端过滤，避免另写对话或叠加两个列表。

## 实施与复查

1. 先核对上述六行。记录同类页面、当前安装版本的公开入口、每个适用动作由谁负责。写自定义代码前在原任务中列出上层缺少的具体行为与剩余复用范围。一个异步选项来源只替换该字段。需要游标时先在数据层适配，不虚构总数或允许无效跳页。
2. 沿 [配置](reference.md#crudpage-配置重点) 与 [控制器](reference.md#纯客户端控制器与惰性页签) 核实实现。SvelteKit 使用路由 load 和导航，SPA 使用控制器或已有的单一查询来源。Fullstack 从 shared 下的 users.svelte 和 audit.svelte 追到 API。轻量示例假设已有声明过 list 的资源 crud，且当前在组件初始化中。

```svelte
<script lang="ts">
  import { CrudPage, ui } from '@h-ai/ui'
  import { crud } from './resource.js'
  const c = ui.createCrudController(crud, { syncUrl: false })
</script>

<CrudPage {crud} data={c.data} nav={c.nav} loading={c.loading}
  loaded={c.loaded} error={c.error} onRetry={c.reload} />
```

3. 对照最终差异和 [交互验收](interaction.md)。录下首次加载、筛选、重置、换页各自实际发出的请求与条件。检查同一资源只出现一套操作、总数和分页，切换到慢网、空结果及失败后重试。扩展行操作核对权限、键盘和可访问名称。
