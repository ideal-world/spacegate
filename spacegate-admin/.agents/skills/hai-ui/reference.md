# hai-ui — 详细用法

> `@h-ai/ui` 是基于 Svelte 5 Runes 的多端 UI 组件库，采用 DaisyUI v5 + Tailwind CSS v4 + Bits UI v2，提供 15 个精选 DaisyUI 主题和四套共享主题，内置中英日文 i18n 与自动导入。内置 Shiki 代码高亮、Mermaid 图表渲染、Design Token 系统和 7 个移动端组件。

## 运行环境

> **面向 Svelte / SvelteKit 界面层。** 组件可用于 SvelteKit 的 SSR + CSR 页面，也可用于纯客户端 SPA / 原生壳 App；不要在纯 Node 服务模块里直接引用 UI 组件。

## 适用场景

- 构建管理后台页面（表单、表格、弹窗、导航等）
- 移动端/App 界面开发（SafeArea、BottomNav、PullRefresh 等）
- 使用 Bits UI headless 交互组件（Combobox、DatePicker、Calendar）
- 使用 IAM 场景组件（登录/注册/密码/权限守卫/用户资料表单）
- 使用 Storage 场景组件（文件上传/图片上传/头像上传/文件列表）
- 使用 CRUD 场景组件（列表过滤、详情/编辑面板、删除确认）
- 使用反馈提交、分页列表、双向回复和附件；接入持久化时按实际反馈宿主和已交付的 `hai-feedback` 核对
- 渲染 AI 输出（Markdown / Mermaid 文档、代码产物预览）
- 配置主题切换与 i18n 多语言
- 多端平台检测与适配

## 使用边界

`LoginForm` 自行按截止时刻计算验证码倒计时，到期或卸载即停止计时。服务端仍独立校验重发间隔。

- 加密输入变更会清空密文，乱序/清空/卸载后的旧结果不会回填；失败显示错误。提交前确认当前密文非空，不缓存上次密文。

- `EncryptedInput` 的 `onencrypt` 必须接入真实加密服务；`algorithm` 仅标注算法。缺少回调时显示不可用，不生成密文，不允许用编码代替加密。

- **适用的 `@h-ai/ui` 组件及内置行为必须复用**，检查场景的配置、事件、插槽和配套状态管理。
- **页面级文案与业务逻辑放在应用层**；`@h-ai/ui` 负责展示与交互，不承接业务服务、数据库访问或页面级 i18n 管理。
- **场景组件自带内置中英日文文案**（如 IAM / CRUD / AI / Storage 场景），除非组件显式提供覆盖 prop，否则不要把页面翻译样板再传进去。
- `Range` 与 DOM 的同名构造器冲突，须显式导入。类型用 `import type`。提示操作从 `@h-ai/ui/toast` 导入 `ui`，使用 `ui.toast` 或 `ui.notifyError`。
- 使用 `SafeArea` / `BottomNav` / `PullRefresh` / `ActionSheet` 时，务必同步引入 `design-tokens.css` 与 `mobile.css`。

## AI 使用顺序（先判断，再落地）

### 1. 先确认项目集成是否完整

- SvelteKit 3 在 `vite.config.*` 的 `sveltekit({...})` 中设置预处理；纯 Svelte/Vite 使用 `svelte.config.*`。两者都先执行 `vitePreprocess()` 或其他样式/模板语言转换，再执行 `ui.autoImport()`；后者按整份 Svelte AST 定位实例脚本，不直接接受转换前的 SCSS/Pug，直接 markup 调用保持同步。
- 自动导入只补模板中实际使用且未被脚本或模板局部作用域绑定的组件；注释、textarea 与脚本字符串里的组件示例不触发导入。
- `vite.config.*`：`ssr.noExternal` 包含 `@h-ai/ui` 和 `@h-ai/kit`，`optimizeDeps.exclude` 包含 `bits-ui`。
- `app.css`：已导入 `global.css` / `theme.css`；移动端还要导入 `design-tokens.css` / `mobile.css`。
- Tailwind：已配置 `@source` 扫描 `@h-ai/ui/dist/**/*.{svelte,js,ts}`。

### 2. 再选组件层级

按[前端选择顺序](../hai-app-create/framework-reuse.md#前端选择顺序)选择覆盖目标流程的最高层组件。登录、文件上传、管理列表和文档编辑分别先查 `LoginForm`、`FileUpload`、`CrudPage` 和 `AiDocumentEditor`。需要一个特殊字段时，先找场景的字段配置和插槽，在插槽内使用适用的组合或基础控件。

### 3. 常见任务 → 首选组件

| 任务 | 首选组件 | 使用要点 |
| --- | --- | --- |
| 后台列表页 | `WorkspaceLayout` + `CrudPage` | 先做 [CRUD 复用检查](crud.md)。标题、查询操作和同口径总数各出现一次 |
| 表单页/弹层表单 | `Form` + `FormField` + `Input/Select/...` | 表单字段布局统一交给 `FormField` |
| 简单确认/详情弹层 | `Modal` / `Drawer` / `Confirm` | 根据桌面/移动端交互选择弹窗或抽屉 |
| 完整 CRUD 页面 | `CrudPage` | 优先通过 `form` / `pagination` / `density` 配置，不要拆开重写；仅显式配置后端支持的排序列、筛选栏自带「重置」 |
| 错误页（401/403/404/500/503） | `ErrorPage` | SvelteKit `+error.svelte` 中按 `page.status` 使用，`onhome`/`onback` 接管跳转 |
| 设置页 | `SettingsLayout` | 分区导航 + 内容区；`sections` + `active` + `onselect`，内容放入 children |
| 登录/注册页布局 | `AuthShell` + `LoginForm` / `RegisterForm` | `variant='card'` 或 `'split'`；split 需提供 `brand`、`illustration`、`illustrationUrl`、`description` 或 `highlights`。只给品牌标题和文字时显示卡片 |
| 登录/注册/资料页 | `LoginForm` / `RegisterForm` / `UserProfile` | 页面只负责路由和提交逻辑 |
| 文件/图片上传 | `FileUpload` / `ImageUpload` / `AvatarUpload` | 上传 URL、限制和业务状态由应用层提供 |
| 在线代码浏览与检查 | `CodeWorkspace` | 两个读取回调接入文件树与多标签，按需添加工作区搜索、检查面板和选区操作 |
| 移动端页面骨架 | `SafeArea` + `AppBar` + `BottomNav` | 原生壳页面优先这一套 |
| AI 文档/Markdown 展示 | `MarkdownRenderer` / `AiDocumentEditor` | Mermaid、代码高亮、复制/下载已内置 |
| ACP 会话交互 | [ACP 交互控件](#acp-交互控件) | 复用工具状态、计划、差异、终端和用户操作面板，宿主接入服务 |
| 工具运行和产物编辑 | `ToolWorkspace` / `ArtifactWorkspace` | 按 [工作台接入](tool-workspaces.md) 连接表单、回调、版本和授权媒体，不在应用重写通用编辑器 |

### 4. 最后再决定是否自定义样式

- 优先通过组件已有 props（`variant` / `size` / `outline` / `class` / snippet slot）调整。
- 在应用主题中使用公开 token 定义品牌样式。公共组件遮挡、裁切或焦点异常按[公共缺口](../hai-app-create/framework-reuse.md#公共缺口)反馈，不在业务 CSS 中依赖内部选择器或覆盖修补。

## 项目配置（从 npm 安装）

> 以下示例面向通过 `npm install @h-ai/ui` 引用发布包的项目。monorepo 内部使用 `workspace:*` 时路径略有不同。

### 1. 安装依赖

```bash
# 核心包
npm install @h-ai/ui @h-ai/core

# 必须的对等依赖与构建工具
npm install -D svelte @sveltejs/kit @sveltejs/vite-plugin-svelte
npm install -D tailwindcss @tailwindcss/vite daisyui

# 图标（可选但推荐）
npm install -D @iconify/tailwind4 @iconify-json/tabler
```

Node adapter 使用 Crypto、Kit 或 IAM 时，还需将 `sm-crypto@0.5.8` 作为直接生产依赖安装，保留 Node 原生模块解析。

### 2. package.json 的应用导入

```json
{ "imports": { "#lib/*": "./src/lib/*" } }
```

### 3. vite.config.ts

SvelteKit 3 的预处理、编译器和适配器统一配置在 Vite 插件；纯 Svelte/Vite 工程保留自己的 svelte.config.js。

```ts
import { ui } from '@h-ai/ui/auto-import'
import { haiOptimizeExclude, haiPrebundledDeps } from '@h-ai/ui/vite'
import adapter from '@sveltejs/adapter-node'
import { sveltekit } from '@sveltejs/kit/vite'
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    sveltekit({
      // 在构建时安装 UI 自动导入预处理器，为模板中使用的 Hai 组件补 import。
      preprocess: [vitePreprocess(), ui.autoImport()],
      compilerOptions: { runes: true },
      adapter: adapter(),
      paths: { relative: false },
    }),
    tailwindcss(),
  ],
  optimizeDeps: { exclude: [...haiOptimizeExclude], include: [...haiPrebundledDeps] },
  ssr: { noExternal: ['@h-ai/ui', '@h-ai/kit'], external: ['@h-ai/core', 'sm-crypto'] },
})
```

### 4. src/app.css

```css
/* ─── Tailwind CSS v4 ─── */
@import 'tailwindcss';

/* ─── @h-ai/ui 共享样式 ─── */
@import '@h-ai/ui/styles/global.css';   /* 基础重置、滚动条、焦点样式 */
@import '@h-ai/ui/styles/theme.css';    /* Tailwind v4 @theme Token（品牌色/阴影/动效） */

/* ─── 移动端项目追加（可选） ─── */
/* theme.css 已加载 design-tokens.css。仅移动端追加以下入口。 */
@import '@h-ai/ui/styles/mobile.css';        /* 安全区域/触摸优化/键盘适配 */

/* ─── 扫描 @h-ai/ui 组件中使用的 Tailwind 类名 ─── */
@source "../node_modules/@h-ai/ui/dist/**/*.{svelte,js,ts}";
@source "../../../node_modules/@h-ai/ui/dist/**/*.{svelte,js,ts}";

/* ─── DaisyUI 主题 ─── */
@plugin "daisyui" {
  themes:
    light --default,
    dark --prefersdark,
    cupcake,
    emerald,
    corporate,
    nord,
    dracula,
    night,
    dim,
    business,
    sunset;
}

/* ─── 图标（可选） ─── */
@plugin "@iconify/tailwind4" {
  prefixes: tabler;
}
```

> **关键**：`@source` 行让 TailwindCSS 扫描 `@h-ai/ui` 组件中使用的 class 名，否则组件样式会丢失。路径指向 npm 安装目录下的 `dist/`。

### 5. app.html 防闪烁脚本

```html
<!doctype html>
<html lang="%lang%">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <script>
    // 防止主题切换闪烁：在 DOM 渲染前应用已保存的主题
    (function(){var t='light';try{var s=localStorage.getItem('theme');if(s)t=s}catch{}document.documentElement.setAttribute('data-theme',t)})()
  </script>
  %sveltekit.head%
</head>
<body data-sveltekit-preload-data="hover">
  <div style="display: contents">%sveltekit.body%</div>
</body>
</html>
```

### 6. 平台检测

```typescript
import { ui } from '@h-ai/ui'

// 一次性检测
// 根据当前环境检测运行平台，返回 ios、android 或 web。
const platform = ui.detectPlatform() // 'ios' | 'android' | 'web'
// 判断当前设备是否为移动设备，返回布尔值。
const mobile = ui.isMobile() // boolean
// 判断是否运行在原生 App 宿主中，返回布尔值。
const native = ui.isNativeApp() // boolean（Capacitor 环境）

// Svelte 5 响应式（组件中使用）
// 返回可在 Svelte 中响应式读取的平台、移动端和原生宿主状态。
const p = ui.usePlatform()
// p.platform / p.isMobile / p.isNative
```

## 三层组件架构

### 原子组件（Primitives，20 个）

| 组件         | Props 要点                                                    | 说明     |
| ------------ | ------------------------------------------------------------- | -------- |
| `Button`     | `variant`, `size`, `loading`, `disabled`, `outline`, `circle` | 按钮     |
| `IconButton` | `icon: trusted SVG string \| Snippet`, `tooltip`, `variant`, `size` | 图标按钮 |
| `BareButton` | `ariaHasPopup`, `ariaExpanded`, `onclick` | 无样式原生按钮，可作为弹出内容的触发器 |
| `Input`      | `value`, `type`, `size`, `error`, `placeholder`               | 输入框   |
| `Textarea`   | `value`, `rows`, `autoResize`, `error`                        | 文本域   |
| `Select`     | `value`, `options: SelectOption[]`, `placeholder`             | 下拉选择 |
| `Checkbox`   | `checked`, `label`, `indeterminate`                           | 复选框   |
| `Switch`     | `checked`, `label`, `size`                                    | 开关     |
| `Radio`      | `name`, `value`, `options`, `direction` | 单选组 |
| `Range`      | `value`, `min`, `max`, `step`, `showSteps`, `variant`, `size` | 滑块。步长须为有限正数，超过 101 个刻度时隐藏刻度，保留滑动精度 |
| `Rating`     | `name`, `value`, `max`, `half` | 评分 |
| `Badge`      | `variant`, `size`, `outline`                                  | 徽标     |
| `Avatar`     | `src`, `name`, `placeholder`, `ring`, `size`, `shape`                                | 头像     |
| `Tag`        | `text`, `variant`, `size`, `outline`, `closable` | 标签 |
| `Spinner`    | `size`, `variant`                                             | 加载动画 |
| `Progress`   | `value`, `max`, `step`, `striped`, `animated`, `showLabel`, `variant`, `size`                   | 进度条   |

状态列用 `Badge`，可移除的筛选条件用 `Tag`。随 `theme.css` 使用语义色浅底和高对比文字，`outline` 保持轮廓。用本地化文字区分状态。自定义背景和前景须成对设置，切换主题后检查标签、提示和日志文字。

设置正数 `step` 时，`Progress` 按步长向下取整显示，完成时显示满格。`animated` 使用移动条纹并响应减少动效设置。

分批任务将本次确认的总量传给 `max`，将已提交的数量传给 `value`。例如重加密 230 个版本，首批提交 100 个后，`<Progress value={100} max={230} showLabel />` 显示 43%。请求中断后重新读取服务端剩余量。

使用 `BareButton` 触发弹出内容时，通过 `ariaHasPopup` 声明内容类型，通过 `ariaExpanded` 同步宿主管理的展开状态。未传时省略原生属性，显式 `false` 保留。弹层开关和焦点由宿主管理。

### 组合组件（Compounds）

由原子组件 + Bits UI headless 交互组合。

#### 桌面端组合组件

| 组件         | Props 要点                                                         | 说明          |
| ------------ | ------------------------------------------------------------------ | ------------- |
| `Form`       | `columns`, `labelPosition`, `labelWidth`, `loading`, `disabled`, `onsubmit`                                  | 表单容器      |
| `Breadcrumb` | `items`, `separator` | 自定义相邻层级的分隔文字 |
| `FormField`  | `name`, `label`, `for`, `colSpan`, `labelPosition`, `errorDisplay`, `error`, `hint`, `required`                       | 表单字段      |
| `Modal`      | `open`, `title`, `size`, `closeOnBackdrop`                         | 模态框，内置对话框语义、焦点约束和关闭后焦点恢复 |
| `Drawer`     | `open`, `position`, `size`, `width`, `resizable`, `widthStorageKey`, `footer`, `safeArea` | 正文独立滚动，底栏固定，默认避开安全区 |
| `DataTable`  | `data`, `columns`, `keyField`, `selection`, `selectedKeys`, `isRowSelectable`, `preferencesKey`, `sortKey`, `sortDir`, `onsort`, snippet slots | `sortable` 开启表头排序。指定稳定的 `preferencesKey` 可记住列设置与排序。 |
| `Combobox` | `options`, `value`, `multiple`, `option`, `summary`, `maxVisibleTags`, `onchange` | 自定义选项和多选摘要，折叠标签时仍可清空 |
| `TableToolbar` / `FilterBar` | `filterSummary`, `resultCount` | 展示已提交的来源、条件和结果数 |
| `MasterDetail` | `list`, `detail`, `empty`, `active`, `onback`, `handlePosition`, `resizable` | 窄容器单栏导航，返回后保留列表位置 |
| `TreeView` | `nodes`, `searchable`, `query`, `expanded`, `selected`, `item`, `onselect` | 搜索保留祖先，父节点也可选 |
| `Steps` | `items`, `current`, `selected`, `clickable`, `onchange` | 执行位置独立于查看位置，单项支持 status、description、disabled |
| `LogViewer` | `entries`, `query`, `level`, `follow`, `state`, `onretry` | 筛选纯文本日志、跟随末尾、定位最近错误 |
| `Calendar`   | `value`, `minValue`, `maxValue`                                    | 独立日历      |
| `DatePicker` | `value`, `minValue`, `maxValue`, `error`, `ariaLabel`                           | 日期输入+弹出 |
| `ScheduleInput` | `config`, `value`, `valid`, `name`, `required`, `disabled` | IANA 时区的分钟调度输入，可选五段 Cron |
| `CronExpressionBuilder` | `name`, `value`, `presets`, `labels`, `error`, `disabled` | 预设、周期和星期自适应换行，Esc 收起，默认语言跟随 UI |
| `TagInput` | `tags`, `maxTags`, `allowDuplicates`, `disabled` | 编辑标签 |
| `Tabs`       | `items: TabItem[]`, `active`, `type`                               | 标签页        |
| `Pagination` | `page`, `total`, `pageSize`, `showTotal`, `showJumper`, `showSizeChanger`, `showPageInfo`, `showFirstLast`, `onchange` | 分页（统一为 shadcn table 风格） |
| `Dropdown`   | `items: DropdownItem[]`, `trigger`                                 | 下拉菜单      |
| `Accordion`  | `items: AccordionItem[]`                                           | 折叠面板      |
| `Skeleton`   | `variant`, `count`, `animation`                                    | 骨架屏        |
| `Empty`      | `title`, `description`, `icon`                                     | 空状态        |

从 `@h-ai/ui` 接入 `ScheduleInput`，将 `x-hai-input` 经 `ui.normalizeScheduleInputConfig` 后用于 `config`。日期时间模式复用 Select 选择两位数小时（00–23）和分钟（00–59）。默认北京时间，明确指定其他 IANA 时区可得到对应日期的 UTC 偏移。通过 `name` 提交 ISO 或五段 Cron 字符串。纯 Node schema 处理可导入 `@h-ai/ui/components/compounds/schedule-input`。

滚动或裁剪容器中的 `Dropdown` 使用默认 `click` 或 `hover` 触发，菜单挂载到 `body`。由调用方控制开关时，使用 `trigger='manual'`，通过 `class` 切换 `dropdown-open` 显示内联菜单。`Popover` 默认挂载到 `body`，`click` 模式下键盘打开后焦点进入面板，Escape 关闭并返回触发控件。

#### 表格偏好

独立表格传入非空的 `preferencesKey` 后，点击表头「列设置」即可在按钮旁打开浮层。勾选显隐、上下移动和恢复默认列都立即生效。点击外部、再次点击按钮或按 Esc 收起浮层。至少保留一列，操作列固定。按稳定、唯一的列 `key` 恢复顺序、显隐和排序，新增列追加在末尾。相同来源和键共享浏览器偏好，需要区分账号或视图时分别指定非敏感键。列显隐只改变展示，宿主仍应按权限提供数据。

未传 `onsort` 时只对传入的 `data` 排序。受控表格优先采用传入的 `sortKey` 和 `sortDir`，无 `sortKey` 时会通过 `onsort` 请求恢复一次仍可排序的字段，可能触发额外查询。存储不可用时可在当前组件内操作。

受控列表要让首次查询就采用本地偏好，在发请求前从 `@h-ai/ui` 读取 `ui.readTableSort('orders', ['createdAt', 'amount'] as const)`。只传后端允许的字段，返回 `{ key, dir }` 或 `undefined`。显式路由排序优先，其次是通过校验的偏好，最后是业务默认值。把同一组排序传给请求和 DataTable。重置时调用 `ui.clearTableSort('orders')`，同步恢复受控字段和方向，从第一页重新查询。返回值表示存储写入是否成功。两个方法都使用表格的 `preferencesKey`。

#### 列表选择与详情

`DataTable` 和 `CrudPage` 表格模式可传 `selection='single'` 或 `selection='multiple'`，用 `bind:selectedKeys` 保存跨页键，或通过 `onselectionchange` 接收完整集合。行键使用稳定、唯一的字符串或数字。表头默认控制本页可选行，`isRowSelectable` 返回 false 时禁用。行选择不写入浏览器。应用决定换条件时是否清空、筛选内勾选数量和批量操作权限。

多选 `DataTable` 传当前筛选条件下所有页的可选主键 `allSelectableKeys`，排除其他页的禁选键。表头默认控制本页，勾满一页可选择全部筛选结果。可从表头菜单仅取消本页或清空当前筛选结果的选择。仅有总数时无法跨页全选。

父表和 `rowDetail` 内每级 `DataTable` 分别选择 `data` 或 `loadPage({ page, pageSize, sortKey, sortDir, signal })`。异步返回 `{ items, total }`，服务端先排序再分页，向请求传递 `signal`。保持加载函数引用稳定。异步默认启用内置分页，静态全量数据可传 `pagination`，也可传 `pagination={{ showSizeChanger: true, showJumper: true, pageSizeOptions: [10, 20] }}`。外置分页时传 `pagination={false}`，避免二次切片。每张表独立绑定 `page` 和 `pageSize`。子表继承最近父表的 `density`，显式指定可覆盖。内置分页随 `compact / normal / comfortable` 使用 `xs / sm / md`，每页条数不变。

`defaultExpanded` 和 `showExpandAll` 均默认关闭。前者仅在可展开的键首次出现时自动展开，手动收起后翻页和排序不重开，显式 `expandedKeys` 优先。后者只操作当前页的可展开行。收起后子表卸载，需跨收起保留的状态交给父级按稳定主键保存。

`DataTable` 的 `rowDetail(row)` 可嵌套独立的表格、`Pagination` 和行操作，按父键管理子表状态。用 `bind:expandedKeys` 控制展开，`isRowExpandable` 限制展开，`onexpandedchange` 监听展开键。默认 `striped` 只按主记录交替着色。用 `columns[].aggregate` 指定 `count`、`sum`、`avg`、`min`、`max` 或数组。

表头和表尾共用 `bind:selectionScope`。表尾切换范围保留勾选。`page` 读取当前 `data` 的原始字段，数值运算只接受有限数字。`all` 由 `loadAggregates({ columns, signal })` 按相同权限和筛选条件汇总全部匹配记录，接收 `[{ key: "hours", methods: ["sum", "avg"] }]` 并返回如 `{ hours: { sum: 84, avg: 14 } }`。向接口转发取消信号。条件或数据改变时更新 `aggregateKey`，翻页保持不变。大表只传当前页，用 `Pagination` 控制每页条数，用 `maxHeight` 限高滚动，`showDensity` 与 `bind:density` 支持 `compact`、`normal`、`comfortable`。

`TableToolbar` 传 `selectedCount`、`batchActions`、`onclearselection`。使用 `CrudPage` 时传 `batchActions`，计数和清空已接入，可开启 `showResultCount`。用 `filterSummary` 展示已提交条件，清除来源时保留手动条件。导出范围可在 `Dropdown` 的 `items[].suffix` 中分别显示数量。

FilterBar 的 `filterSummary` 搭配可关闭的 Tag，摘要与 resultCount 在请求成功后更新。移除一项从已生效的条件重新查询，保留其他草稿。分页可用 `showTotal={false}` 避免重复计数。审计页可将本页或所选记录按时间正序映射为 LogEntry，在 Drawer 中用 LogViewer 阅读。切换结果后清空所选键。资源路径去除查询参数和片段，详情单独按权限查看。

列表与详情共用 `MasterDetail`，限制容器高度后两侧独立滚动。当前键与勾选键分开维护，结果中找不到当前项时关闭详情。历史版本先用 `Drawer`、`DataTable` 和 `Timeline` 组合，选择历史值只更新草稿。多列跨页添加用抽屉与分页。

`TreeView` 的 `TreeNode.id` 在整棵树中唯一。`TreeNode.icon` 可传图标类名或接收 `(selected, expanded)` 的 Svelte 片段。图标与 `item` 正文均可选中节点，展开箭头独立。搜索名称和描述时临时展开匹配路径。字段选择可组合 `Popover`、`Tabs` 和搜索框或目录，传 `align='end'`、`panelClass`、`ariaLabel`。启用 `nativeTrigger` 时 `triggerContent` 只放图标或文字，按钮样式用 `triggerClass`。

执行日志用 `Steps.current` 标记运行位置，`selected` 控制查看位置。按时间顺序提供已脱敏的 `LogEntry[]`，级别用 `info`、`warning`、`error`。等待执行、等待日志、就绪和加载失败分别使用 `pending`、`waiting`、`ready`、`failed`。应用负责订阅、保留条数、取消和重试。

#### 移动端组合组件（7 个）

| 组件 | Props 要点 | 说明 |
| --- | --- | --- |
| `SafeArea` | `position: 'top' / 'bottom' / 'all'` | 需要引入移动样式，默认预留四边 |
| `AppBar` | `title`、`fixed`、`safeArea`、`leading` 和 `trailing` snippets | 顶部导航栏，返回等操作由宿主提供 |
| `BottomNav` | `items: BottomNavItem[]`、`active`、`onchange(id)` | 导航项使用 `id` 标识，宿主负责切换内容或页面 |
| `ActionSheet` | `open`、`items: ActionSheetItem[]`、`onselect(id)`、`onclose` | 底部操作面板，宿主在关闭回调更新 `open` |
| `PullRefresh` | `onrefresh`、`threshold`、`pullText`、`releaseText` | 下拉刷新，失败后复位并可重试 |
| `InfiniteScroll` | `hasMore`、`threshold`、`onloadmore`、`loadingText`、`noMoreText` | 页面或列表接近末尾时请求下一页 |
| `SwipeCell` | `actions: SwipeCellAction[]`、`onaction(id)` | 向左滑动，显示右侧操作 |

在应用根布局的样式入口引入 `@h-ai/ui/styles/mobile.css`。以下示例在点击导航时切换当前页签，下拉刷新完成后显示更新状态。实际业务可将这两个回调连接到导航和查询。

```svelte
<script lang='ts'>
  import { AppBar, BottomNav, PullRefresh, SafeArea } from '@h-ai/ui'
  import type { BottomNavItem } from '@h-ai/ui'

  const items: BottomNavItem[] = [
    { id: 'home', label: '首页', iconClass: 'icon-[tabler--home]' },
    { id: 'orders', label: '订单', iconClass: 'icon-[tabler--list]' },
  ]
  let active = $state('home')
  let refreshed = $state(false)

  async function refresh() {
    refreshed = true
  }
</script>

<SafeArea position='all'>
  <AppBar title={active === 'home' ? '首页' : '订单'} fixed={false} safeArea={false} />
  <PullRefresh onrefresh={refresh}>
    <p class='p-4'>{refreshed ? '已刷新' : '下拉刷新列表'}</p>
  </PullRefresh>
  <BottomNav {items} {active} safeArea={false} onchange={id => { active = id }} />
</SafeArea>
```

##### 底部菜单和滑动操作

`ActionSheet` 的 `onselect` 与 `SwipeCell` 的 `onaction` 接收操作 ID。依 ID 调用宿主逻辑，例如将当前订单标记为待归档。确认和授权由宿主处理。

```svelte
<script lang='ts'>
  import type { ActionSheetItem, SwipeCellAction } from '@h-ai/ui'
  import { ActionSheet, Button, SwipeCell } from '@h-ai/ui'

  let open = $state(false)
  let selected = $state('')
  const items: ActionSheetItem[] = [{ id: 'receipt', label: '下载回执' }]
  const actions: SwipeCellAction[] = [{ id: 'archive', label: '归档', variant: 'warning' }]
</script>

<Button onclick={() => { open = true }}>订单操作</Button>
<ActionSheet {open} title='选择操作' {items}
  onselect={id => { selected = id }} onclose={() => { open = false }} />
<SwipeCell {actions} onaction={id => { selected = id }}>
  <div class='p-4'>订单 #42</div>
</SwipeCell>
{#if selected}<p>已选择 {selected}</p>{/if}
```

### 场景组件（Scenes）

内置中英日文翻译的业务场景组件。

#### 代码工作区

需要从外部定位时传 `target: CodeWorkspaceSearchHit`，保留同一个 `source`。每次请求创建新目标对象，文件节点带上版本、祖先路径和范围。复用已打开的标签，版本不符时跳过旧范围。用 `onlocationchange(file, range)` 同步当前文件与选区，清空选区时范围为 null，关闭所有标签时文件也为 null。

`CodeWorkspace` 提供异步文件树、只读 Monaco 代码区和可选的检查面板。从 `@h-ai/ui/components/scenes/code/index` 导入组件和类型。

```svelte
<script lang="ts">
  import type { CodeWorkspaceSource } from '@h-ai/ui/components/scenes/code/index'
  import { CodeWorkspace } from '@h-ai/ui/components/scenes/code/index'

  const source: CodeWorkspaceSource = {
    listChildren: () => [{ kind: 'file', id: 'readme', name: 'README.md' }],
    readFile: () => ({ text: '# Hello', language: 'markdown' }),
  }
</script>

<!-- 读取传入的文件树并在选中文件时调用 readFile。示例打开 README.md 后显示 Markdown。 -->
<CodeWorkspace {source} />
```

- `listChildren(null, signal)` 读取根节点。目录展开时组件传入目录节点并复用已加载的结果。文件 ID 与版本用于复用标签和恢复视图。`initialFile` 与 `initialAncestors` 可预先打开文件并展开其父目录。保持 `source` 对象引用稳定，切换仓库或分支时替换对象。
- 可选的 `search({ mode, query, cursor }, signal)` 接入宿主索引。`mode` 是 `files` 或 `content`。命中包含 `node`，可附带 `ancestors`、`range` 和 `preview`。返回 `nextCursor` 启用续页。把收到的 `signal` 传给实际请求，后端负责授权与索引范围。回调失败时可抛错或拒绝 Promise，组件会提供重试入口。
- 节点的 `markers` 使用 `label` 提供可访问名称，按需附加 `text` 和 `tone`。`readFile` 返回的 `annotations` 使用 `range`、`label` 和可选的 `tone`、`display`，可在行前和对应范围内显示。搜索命中与标注应使用同一文件版本，行列从 1 开始，列按 UTF-16 计数，结束位置不含。
- `inspector` snippet 收到 `{ file, selection, reveal }`，其中 `selection` 可以为 `null`。`selectionActions` 收到非空选区、同一 `file`、`reveal` 和 `openInspector`。`reveal(range)` 仅在对应文档仍激活时跳转，`openInspector()` 可打开已有右栏。解释、标记保存等宿主操作从这两个入口接入。
- 工作区内 `Ctrl/⌘+P` 找文件，`Ctrl/⌘+Shift+F` 搜工作区内容；代码区 `Ctrl/⌘+F` 查找，`Ctrl/⌘+G` 跳行；`Alt+Shift+Enter` 聚焦可用的选区操作。通过 `options` 设置行号、缩略图、面包屑和换行的初始值，用户可在工具栏切换。
- `theme` 默认 `inherit`，另有 `vs-light`、`vs-dark`、`hc-light`、`hc-dark` 和 `github-dark`。自定义主题传入 `{ base, colors, tokens }`，其中 `base` 是 VS 或高对比预设，`colors` 和 `tokens` 可省略。同页 Monaco 实例共享编辑器主题。工作区外壳可 SSR，Monaco 及默认同源 worker 由 Vite 在浏览器按需加载。移动端和编辑器加载失败时使用纯文本视图。

行前图标和浮层可通过 `annotationIcon`、`annotationHover` Snippet 自定义，两者收到 `{ file, annotation }`。仅需提示文字时，在标注上传入 `hoverText`，它优先于浮层 Snippet。图标锚定标注起始行，支持悬停、键盘和点击。

#### 引导与帮助场景组件

| 组件 | Props 要点 | 说明 |
| --- | --- | --- |
| `GuideHost` | `guide`, `locale`, `scope`, `autoStart` | 首次邀请、操作导览和帮助弹窗 |
| `HelpCenter` | `articles`, `tours`, `locale`, `selectedId`, `onstart` | 可独立使用的搜索帮助中心 |

控制器与导航、偏好和业务 i18n 契约见 [guide.md](guide.md)。

#### IAM 场景组件

| 组件           | Props 要点                                      | 说明     |
| -------------- | ----------------------------------------------- | -------- |
| `AuthShell`    | `variant`('card'/'split'), `title`, `brandTitle`, `brandText`, `illustration`, `description`, `highlights` | 认证页布局（包裹登录/注册表单） |
| `LoginForm`    | `showForgotPassword`, `showRegisterLink`, `errors`  | 登录表单 |
| `RegisterForm` | `fields`, `minPasswordLength`, `errors`         | 注册表单 |
| `UserProfile`  | `user`, `editable`, `fields`, `avatarAccept`, `avatarHint` | 用户资料，选择器和提示对齐业务校验；最终验证和上传仍由回调负责 |

提供 `avatarUploadUrl` 后，`UserProfile` 将上传地址作为 `onavatarchange(file, avatarUploadUrl)` 的第二个参数传给应用。由应用校验文件、确认目标并上传。

`UserProfile.onsubmit` 必须返回 `true` / `false` 表示保存成功 / 失败；仅成功退出编辑，失败保留编辑器与草稿。宿主在失败时更新错误提示并返回 `false`，不要把失败转换成正常关闭。

#### 错误页 / 设置场景组件

| 组件             | Props 要点                                  | 说明     |
| ---------------- | ------------------------------------------- | -------- |
| `ErrorPage`      | `status`, `code`, `title`, `description`, `homeUrl`, `onhome`, `onback` | 通用错误页（内置 401/403/404/500/503） |
| `SettingsLayout` | `title`, `description`, `sections`, `active`, `onselect` | 设置页分区导航布局 |

#### Storage 场景组件

| 组件          | Props 要点                                     | 说明     |
| ------------- | ---------------------------------------------- | -------- |
| `FileUpload`  | `accept`, `maxSize`, `uploadHandler`, `autoUpload` | 文件上传 |
| `ImageUpload` | `value`, `uploadHandler`, `aspectRatio`            | 图片上传 |
| `AvatarUpload` | `value`, `uploadHandler`, `size`, `fallback`      | 头像上传 |
| `FileList`    | `files: FileItem[]`, `layout`, `showPreview`   | 文件列表 |

`FileUpload` 通过 `onchange` 提供选择列表。文件选择器不会以外层字段名提交空文件。传输失败或处理器自行取消后可重试。上传成功后若 `onupload` 失败，`onerror` 通知应用，文件保持成功状态，应用可用已返回的结果重试后续处理。

组件通过 `uploadHandler(file, { signal, onProgress })` 注入实现，并接收 `{ url?, response? }`。不要把 presign、认证头或 PUT/POST 细节塞进 UI 组件；图片与头像 handler 必须返回安全的 `url`。未提供 handler 时组件只负责文件选择或本地预览。宿主应把 `signal` 传给实际请求。清空列表、移除文件或卸载会停止相应的排队和在途上传，验证失败的文件不能重试。替换正在上传的图片或头像时，只采纳当前仍有效的请求结果。

`FileList` 的内置 PDF 预览逐页绘制到画布，关闭时取消读取并释放渲染资源。传入已授权的同源 HTTP(S)、可经 CORS 读取的地址或同源 Blob URL。响应须声明 `application/pdf` 并包含有效的 PDF 文件头，文件上限 20 MiB。应用可通过 `onpreview(file)` 接管预览。

#### AI 场景组件

| 组件                 | 说明                              |
| -------------------- | --------------------------------- |
| `MarkdownRenderer`   | Markdown 渲染（内置 Shiki 高亮，支持 `fontSize` / `allowHtmlTags`） |
| `AiDocumentDownloadMenu` | AI 文档下载菜单              |
| `AiDocumentEditor`   | AI 文档编辑器（支持 Mermaid、受控代码预览，以及 `fontSize` / `allowHtmlTags`） |
| `AiTableEditor`      | 用 `tableData` 传入 `table_columns` 与 `table_rows`，通过 `ontablechange` 接收更新快照，通过 `ondownloadtable` 接管 CSV 下载 |
| `AiMindMapEditor`    | mind/v1 脑图查看与编辑；支持节点标签管理、分支剪切与复制、布局切换、撤销重做、JSON 导入及 JSON/CSV/XLSX/XMind 导出 |

保存 `AiMindMapEditor` 的完整 `mind/v1` 快照，保留可选的全图标签定义和节点 `tags` 引用。手动调用 `ui.fromMindElixirData(snapshot, layout, previous)` 时传入上次快照来恢复标签。切换产物或改为只读前若要保留当前输入，先调用 `await editor.flushPendingChange()` 并等待宿主保存完成。

> AI 场景组件使用 Shiki（纯 ESM）进行代码高亮，支持 27 种语言，通过 CSS 变量 `--hai-hl-*` 自定义颜色。无需额外安装 Shiki，已内置。`AiDocumentEditor` 默认只允许 Markdown 内置预览；HTML / JS / CSS 等高风险预览需要显式启用 `allowUnsafeCodePreview`，或通过 `oncoderun` 返回受控的预览结果。
>
> Mermaid 开箱即用：
> - `sourceKind='document'` 时，文档中的 ```` ```mermaid ```` 代码块会在阅读态自动渲染为图表；
> - `sourceKind='code'` + `showCodePreviewToggle` 时，可在「代码 / 预览」之间切换查看 Mermaid 图表；
> - Mermaid 以 `securityLevel: 'strict'` 渲染为消毒后的 SVG，无需开启 `allowUnsafeCodePreview`。
>
> 展示层还支持：
> - `fontSize`：支持 `number`（按 px）或 CSS 长度字符串（如 `1.125rem`）
> - `allowHtmlTags`：默认关闭；开启后按安全白名单解析 `<b>` / `<i>` / `<u>` / `<mark>` 等标签，危险标签与属性仍会被消毒
> - 原始 `<img>` 的 `width` / `height` 仅接受 1–99999 的正整数像素值；为延迟加载图片预留空间，避免文档锚点和布局跳变。百分比、负数、小数、事件属性及任意 `style` 仍被移除。
> - 代码块：单行 `json` 围栏展示层展开为两空格缩进多行（输入超过 65,536 个 UTF-16 码元、嵌套超过 64 层、输出超过 262,144 个码元或字面量会被改写时保持原文），长行折行显示；复制按钮取展示文本，`codeBlocks`、源码页签与改写映射仍用原文。

文档模式用 `<AiDocumentEditor editable bind:content={documentMarkdown} />` 原位编辑并同步 Markdown。工具栏支持标题、行内格式、列表、引用、链接和插表。选择单元格后通过工具栏或表格边缘菜单增删行列，Tab 移动，整表删除须确认。可插入并编辑标准代码围栏和 Mermaid，支持语言切换、复制与图表实时预览。`remoteImages={false}` 时仅编辑图源。原始 HTML 和复杂块通过源码修改，保存由宿主负责。

`AiDocumentEditor` 的 `eyebrow`、`metaText`、`statusText` 和 `saveState` 显示在工具栏。设置 `onhistory` 显示历史按钮，`historyActionLabel` 优先于 `versionActionLabel`。

私有文档可以设置 `AiDocumentEditor remoteImages={false}`，网络图片显示替代文字，任意 HTML 运行预览和 Mermaid 显示源码。`onrewrite` 可拿到经核对的可选 `sourceRange`，位置相对于传入的 `content`。应用提交前应检查当前版本和原文片段。

```svelte
<!-- 以指定字号渲染传入的 Markdown，允许经过消毒的 HTML。 -->
<MarkdownRenderer content={markdown} fontSize='1.125rem' allowHtmlTags />

<!-- 以 18px 编辑传入的方案文档，显示工具栏，隐藏大纲。 -->
<AiDocumentEditor
  title="方案文档"
  editable
  bind:content={documentMarkdown}
  fontSize={18}
  allowHtmlTags
  showToolbar
  showOutline={false}
/>
```

##### ACP 交互控件

11 个 ACP 控件和配套类型也可从 `@h-ai/ui/acp` 导入。旧路径继续可用。`AcpElicitation` 的字符串字段支持 `writeOnly`，遮罩输入且不回填默认值。密码和令牌仍需外部授权。URL 必须为不带凭据的 HTTPS 地址。`validateUrl(href)` 可收紧条件，`onopenurl(href)` 由宿主打开，返回 false 或抛错时不确认。

`AcpToolCard` 展开时调用 `onexpand`，可用 `statusBadge`、`meta` 片段定制标题区。`AcpPlan` 支持 `actions`。`AcpPermission` 的 `status` 默认为 `pending`，切为 `approved`、`denied`、`expired` 或 `cancelled` 后仅展示状态、`resolvedSummary` 和 `details`，不显示审批按钮。

从 `@h-ai/ui/components/scenes/ai/index` 导入组件及展示类型。宿主按会话和工具调用 ID 合并流式更新，并根据 Agent 实际公布的能力、会话配置及到达的事件提供控件数据。

| 交互 | 组件及宿主传入值 |
| --- | --- |
| 回答和思考 | `MarkdownRenderer content` 展示累计回答，可传 `remoteImages={false}` 将网络图片显示为替代文字。`AcpThought content` 默认折叠 Agent 发出的思考内容。 |
| 工具和状态 | `AcpToolCard` 接收 `title`、`status`、`input`、`output`。宿主以最新状态更新同一张卡，可在 `children` 添加差异或终端结果。 |
| 文件差异 | `AcpDiff` 接收 `path` 和 `oldText`、`newText`，或直接传 `patch`，并通过 `truncated` 标记有界预览。组件以只读方式展示。 |
| 终端输出 | `AcpTerminal` 接收 `output` 及可选的 `exitCode`、`signal`、`truncated`。宿主负责终端能力协商与进程管理。 |
| 计划 | `AcpPlan` 接收 `entries` 或 `markdown`，展示当前计划及结构化条目状态。 |
| 授权 | `AcpPermission` 通过 `onselect(optionId)` 回传所选选项。`pending` 传等待回执的选项 ID，宿主校验当前请求与选项，再记录结果。 |
| 信息收集 | `AcpElicitation` 接收 `request`，通过 `onrespond` 返回 `accept`、`decline` 或 `cancel`。宿主绑定原请求 ID，按原 schema 校验表单值。URL 模式显示目标地址，接受只表示同意打开链接，外部操作完成由宿主继续处理。 |
| 模型与配置 | `AcpConfigOptions` 接收 `options`，支持选择和布尔开关。通过 `onchange(id, value)` 请求变更，宿主用服务端回执刷新配置。 |
| 斜杠命令 | `AcpCommandMenu` 接收 Agent 公布的 `commands`，`onselect(command)` 交由宿主填入输入框。 |
| 会话 | `AcpSessionList` 接收 `sessions`、`currentId` 和 `onselect(sessionId)`，按已支持的操作传入 `onnew` 及 `onloadmore`。 |
| 停止 | `AcpStopButton` 通过 `onstop()` 让宿主发起取消。等待结束时传 `pending`，收到任务结局后更新轮次状态。 |

下例中的 `approval` 和 `turn` 由宿主更新。`choosePermission` 的第一个参数关联原审批请求，`stopTurn` 接收宿主的任务 ID。两者通过应用已授权的服务接口操作，并将等待状态和回执反映到对应的 props。

```svelte
<script lang="ts">
  import type { AcpPermissionOption } from '@h-ai/ui/components/scenes/ai/index'
  import { AcpPermission, AcpStopButton } from '@h-ai/ui/components/scenes/ai/index'

  const { approval, turn, choosePermission, stopTurn }: {
    approval?: { id: string, options: readonly AcpPermissionOption[], pendingOption?: string }
    turn?: { id: string, stopping: boolean }
    choosePermission: (requestId: string, optionId: string) => void
    stopTurn: (turnId: string) => void
  } = $props()
</script>

{#if approval}
  <AcpPermission options={approval.options} pending={approval.pendingOption}
                 onselect={optionId => choosePermission(approval.id, optionId)} />
{/if}
{#if turn}
  <AcpStopButton pending={turn.stopping} onstop={() => stopTurn(turn.id)} />
{/if}
```

#### Charts 图表

`Chart type='line'` 默认使用 LayerChart 原生折线图；监控看板类场景需要“分段线 + 圆点 + 最近点 hover + 竖向参考线”时，使用 `lineVariant='segmented-point'`：

```svelte
<!-- 按 label 绘制传入的限流和熔断数据，指针选取最近分段点并显示十字线。 -->
<Chart
  type='line'
  data={trendData}
  x='label'
  y={['rateLimit', 'circuitBreak']}
  series={trendSeries}
  lineVariant='segmented-point'
  tooltipMode='nearest'
  showCrosshair
  legend
  grid
/>
```

#### CRUD 场景组件

- `CrudPage` 的 `title` 默认使用资源名，传 `false` 可隐藏。`description` 可省略。按需设置 `showCreate`、`showEdit`、`showDelete` 和 `rowClickDetail`。权限与实际接口仍约束写操作。空页头、空操作列会省略，剩余页头操作并入工具栏。
- 字段用 `filterable: true`，多选用 `filterMultiple: true` 或 `type: 'multi-select'`。`bind:filtersExpanded` 控制面板。多值逐项写入同名查询参数，在服务端用 `getAll` 读取并按接口校验，避免丢失 0、false 或包含逗号的值。没有静态选项时自定义多选回显字符串数组。
- `CrudPage`、`CrudFilterBar` 和 `TableToolbar` 的 `filterControl` 接收 `FilterControlContext`。根据 `field.id` 选择控件，实际输入使用 `controlId`。读 `value` 和 `values`，调用 `setValue` 或 `setValues` 更新筛选草稿，其余项通过 `{@render defaultControl()}` 呈现。提交查询回到第一页，翻页沿用已提交条件，应用负责加载远程选项。
- 用 `hint` 提前说明格式，`validation.message` 解释字段规则。需要关联字段时，`validation.validate(value, values)` 可读取当前草稿，返回具体错误文字或 `undefined`。设置 `form={{ errorDisplay: "inline", passwordPolicy: iamPublicConfig.password }}` 后，失焦或提交会显示当前密码策略的要求。单独用 `CrudEditPanel` 时直接传 `errorDisplay` 和 `passwordPolicy`。服务端仍须校验提交值。
- `CrudPage` 中未指定宽度的 `date` 和 `datetime` 列按内容保持单行。单独用 `DataTable` 时可为列设置 `width: "max-content"`。窄屏可在表格内横向滚动。将鼠标移到首行编辑按钮，或按 Tab 聚焦，可查看完整提示。按 Esc 关闭。 表格操作用 `IconButton tooltip={label}` 或 `Tooltip`，避免把提示写在可滚动的单元格里。

| 组件                | 说明 |
| ------------------- | ---- |
| `CrudPage`          | CRUD 主页面 |
| `CrudFilterBar`     | 过滤工具栏 |
| `CrudDetailPanel`   | 详情面板（抽屉/弹窗） |
| `CrudEditPanel`     | 编辑面板（抽屉/弹窗） |
| `CrudDeleteConfirm` | 删除确认框 |

`WorkspaceLayout` 的 `title` 为导航标题，`leading` / `actions` / `footer` 为 snippet，`data-*` 透传 main。`PageHeader` / `SettingsLayout` 自动省略同名标题。`CrudPage` 默认跟随工作区，`showHeader` 可覆盖，隐藏标题仍可显示 `headerActions`。

详见 [CRUD 复用检查](crud.md)。

### CrudPage 配置重点

全页列表省去外围卡片。宽屏工作区左右各留 24px，新建与搜索靠左，查询、重置和筛选开关靠右。数据较少时分页紧跟最后一行。数据超出可用高度时表体独立滚动，表头与分页保持可见。默认多于一页显示跳页输入，多于两页显示首页和末页按钮。`pagination.showJumper` 和 `pagination.showFirstLast` 可分别覆盖默认值。

新建与编辑共用 `form.variant`。短表单可选 `modal`，长表单可选 `drawer`。主体独立滚动，固定底栏显示取消与提交。使用 `form.errorDisplay: "inline"` 让校验信息靠近字段。

| 配置项 | 说明 |
| --- | --- |
| `form.variant` | `'drawer'`（抽屉，默认）或 `'modal'`（弹出窗口） |
| `form.drawerSize` / `form.drawerWidth` / `form.drawerResizable` | 抽屉尺寸预设 / 自定义 CSS 宽度 / 是否允许拖动并按资源记忆宽度（默认允许） |
| `form.modalSize` / `form.modalWidth` / `form.modalHeight` | 弹窗尺寸预设 / 自定义宽高 |
| `pagination.showSizeChanger` | 每页条数选择器（默认开启） |
| `pagination.pageSizeOptions` | 每页条数候选项（默认 `[10, 20, 50, 100]`） |
| `pagination.showJumper` / `pagination.showTotal` | 多于一页时默认显示跳页输入，总数默认显示 |
| `pagination.showPageInfo` / `pagination.showFirstLast` | 页码文案默认显示，多于两页时默认显示首页和末页按钮 |
| `density` | 列表密度：`'normal'`（默认）或 `'compact'`；仅影响列表行、行内操作、分页与创建/编辑/详情表单 |
| `showHeader` / `toolbarLeading` | 关闭默认页头并在列表上方放置标题或说明 |
| `toolbarActions` | 工具栏业务操作 snippet |
| `card` | 卡片列表项渲染 snippet；仍复用分页和独立滚动容器 |
| `detailColumns` | 点击后打开详情抽屉的列 key，例如 `['title']` |
| `sortableColumns` | 只声明后端支持的排序字段。为空时不显示排序按钮。 |
| `tablePreferencesKey` | 表格视图默认按 `crud.resource.name` 记忆选择。可传独立键，传空串关闭。查询重置清除记住的排序，保留列布局。 |
| `loading` / `loaded` / `error` / `onRetry` / `keepPreviousData` | 受控加载态：仅 `loaded && total===0` 显示空状态；首次显示查询中；失败显示错误+重试；`keepPreviousData`（默认 true）失败保留旧数据 |

### CrudPage 推荐用法

```svelte
<!-- 展示传入的角色记录，启用增删改和弹窗表单，按指定设置分页与排序。 -->
<CrudPage
  crud={roleCrud}
  {data}
  permissions={{ create: true, update: true, delete: true }}
  form={{ variant: 'modal', modalSize: 'lg' }}
  pagination={{ showSizeChanger: true, showJumper: true, pageSizeOptions: [10, 20, 50] }}
  density='compact'
  detailColumns={['name']}
  sortableColumns={[{ key: 'createdAt', label: '创建时间' }]}
  {nav}
/>
```

如果想维持侧边编辑体验，可改成：

```svelte
<CrudPage crud={roleCrud} {data} {nav} form={{ variant: 'drawer', drawerWidth: '40rem' }} />
```

抽屉默认可拖动左侧边缘调整宽度，并按 `crud.resource.name` 记忆；传 `drawerResizable: false` 可关闭。

### 纯客户端控制器与惰性页签

- 纯客户端管理列表默认用 `@h-ai/ui` 的 `ui.defineCrud` 声明资源，`const c = ui.createCrudController(crud)` 管理请求。把同一个实例接给 `<CrudPage {crud} data={c.data} nav={c.nav} loading={c.loading} loaded={c.loaded} error={c.error} onRetry={c.reload} />`。不要另写分页、请求序号、加载标记或挂载时重复拉取。
- 控制器合并相同参数的在途请求，仅最新响应可回写，失败默认保留旧数据。成功后回显筛选与排序，资源未配置 `defaultPageSize` 时每页 10 条。默认同步地址查询串，路由另有约定时核对 `syncUrl`。删除前检查随本次确认取消而失效，删除请求失败时保留确认框。
- `api.list(params, options)` 按后端能力转交 `options?.signal`。若服务返回 `HaiResult`，适配器先判断 `success`，成功才返回 `PaginatedResult`，失败沿列表加载的错误路径处理，不能返回空页掩盖失败。只需转换行数据时用 `ui.mapPaginated` 保留页码和总数。
- SvelteKit 已由 `load` 提供数据时，可沿用 `kit.crud.define`、页面 `data` 和导航适配器。Fullstack 已有跨端 `ManagementStore` 时，先评估控制器能否承接通用查询，写清须由共享状态保留的职责。每张列表只由一处驱动查询，不能并挂两套加载流程。
- `Tabs` 传 `lazy` 后未激活页签不渲染（`children` 提供 `isActivated(key)`），`onactivate(key)` 首次激活触发一次；配合 `ui.createCrudController(crud, { autoLoad: false })` 在页签首次可见时才 `load()`。

提示位置、队列及错误恢复见 [操作与提示](interaction.md)。

## Design Token 系统

### theme.css — Tailwind v4 `@theme` Token

通过 `@import '@h-ai/ui/styles/theme.css'` 导入，提供全局设计 Token：

```css
@theme {
  --color-brand: oklch(0.6 0.2 275);
  --shadow-xs / --shadow-soft / --shadow-lifted / --shadow-float / --shadow-overlay
  --ease-out-expo / --ease-in-out
  --font-feature-tabular: 'tnum';
}
```

应用可在导入后追加自己的 `@theme` 块覆盖或扩展。

### design-tokens.css — CSS 自定义属性

```css
--hai-spacing-xs: 4px;   --hai-spacing-sm: 8px;
--hai-spacing-md: 16px;  --hai-spacing-lg: 24px;
--hai-radius-sm: 4px;    --hai-radius-md: 8px;
--hai-touch-target-min: 44px;
--hai-safe-area-top: env(safe-area-inset-top);
--hai-z-dropdown: 1000;  --hai-z-modal: 2000;  --hai-z-toast: 3000;
--hai-transition-fast: 150ms ease;
--hai-transition-normal: 250ms ease;
```

### mobile.css 提供的全局类

| 类名                    | 用途                            |
| ----------------------- | ------------------------------- |
| `.hai-safe-top`         | 上方安全区域 padding            |
| `.hai-safe-bottom`      | 下方安全区域 padding            |
| `.hai-safe-all`         | 四周安全区域 padding            |
| `.hai-scroll-container` | 优化的滚动容器（momentum 滚动） |
| `.hai-keyboard-aware`   | 虚拟键盘弹起时自动调整内容      |

## 主题系统

共享 `@h-ai/ui/styles/theme.css` 提供 `high-contrast` 高对比、`formal` 直角商务、`eye-care` 暖绿护眼和 `liquid-glass` 液态玻璃主题。fullstack 生成应用默认可选择液态玻璃。应用显式设置 `fullstack.theme.themes` 时，可在该名单添加 `liquid-glass`。`ThemeSelector` 的可选属性 `themeIds` 将选项限制在已注册且列入名单的主题，省略时显示已注册的所有主题。验收液态玻璃时，在同一控件内移动鼠标检查高光位置。检查叠层后的前景文字与折光，以及后景柔化、密集表格的可读性、键盘焦点、减少动态效果和减少透明度偏好。

```typescript
import { THEMES, THEME_GROUPS, ui } from '@h-ai/ui/theme'

// 把当前文档切换为 dark，并在浏览器支持时保存偏好。
ui.applyTheme('dark')      // 应用主题（自动持久化 localStorage）
// 读取当前文档主题，示例返回 dark。
ui.getCurrentTheme()        // 获取当前主题名
// 读取已保存主题，未保存时返回传入的 corporate。
ui.getSavedTheme('corporate') // 存储为空或不可用时使用应用默认主题
// 判断 dracula 是否属于暗色主题，返回 true。
ui.isDarkTheme('dracula')   // 检查是否暗色主题
```

## 代码高亮（Shiki）

AI 场景组件（`MarkdownRenderer`、`AiDocumentEditor`）内置 Shiki 代码高亮（纯 ESM，支持 Vite SSR/Client 双模式）。

### 支持语言（27 种）

typescript, javascript, python, java, go, rust, c, cpp, csharp, ruby, php, swift, kotlin, sql, html, css, json, yaml, toml, markdown, bash, shell, powershell, dockerfile, xml, graphql, plaintext

### 自定义高亮颜色

通过 CSS 变量覆盖（在 `app.css` 或组件作用域内）：

```css
:root {
  --hai-hl-keyword: #c586c0;
  --hai-hl-string: #ce9178;
  --hai-hl-comment: #6a9955;
  --hai-hl-function: #dcdcaa;
  --hai-hl-variable: #9cdcfe;
  --hai-hl-type: #4ec9b0;
  --hai-hl-number: #b5cea8;
  --hai-hl-operator: #d4d4d4;
  --hai-hl-punctuation: #808080;
  --hai-hl-foreground: #d4d4d4;
  --hai-hl-background: #1e1e1e;
}
```

## 页面布局与分栏

在[布局模板](https://framework.hai-infra.com/ui/layouts/)切换六种页面，按应用已有路由和权限替换 Svelte 5 Snippet。使用 [UI 组件](https://framework.hai-infra.com/ui/)试参数、查看事件、默认值和完整配置。演示数据与本地回调只用于预览。

| 任务 | 组合与扩展点 |
| --- | --- |
| 登录、注册、找回与重置密码 | `AuthPanel` 使用现有 config 和 actions。自定义外壳用 `AuthShell` 包裹 embedded 面板，按需替换 brand、children、footer。 |
| 后台与多栏工作区 | [后台布局](https://framework.hai-infra.com/ui/layouts/#admin)用两层 `SplitPane` 依次放一级菜单、二级菜单和 `WorkspaceLayout`。已有菜单收起按钮时，两层均设为 `handlePosition="hidden"`，保留调宽功能。没有可访问的子项时省略内层 `first`。窄屏将两级导航放入同一 `Drawer`。leading、actions、footer 可省略。 |
| 分区设置 | `SettingsLayout` 使用 sections、active、onselect 或替换 navigation，表单放 children，操作放 headerActions。 |
| 手机 App | `PageLayout mobile` 配合移动样式、AppBar、SafeArea 和 BottomNav。详情页提供返回入口，按路由省略底栏。 |
| 列表详情 | `MasterDetail` 替换 list、detail 和 empty，通过 bind:active 切换窄屏视图。 |
| 门户 | `PageLayout` 以 header、children、footer 组合页面，正文按需嵌入分栏。 |

`SplitPane` 可嵌套。首栏默认占可用宽度的 32%，或用 `bind:width` 指定像素。`minFirst`、`minSecond` 限制两栏宽度。`bind:collapsed` 取 `none`、`first`、`second`，隐藏后内容仍挂载。容器低于 breakpoint（默认 680px）或放不下两栏时改用 compact 的 stack、first、second 或 inline。inline 适合由宿主管理移动抽屉。拖动和方向键调整，Home/End 到边界，双击重置。宽度不自动持久化。

`SplitPane`、`MasterDetail`、`SettingsLayout` 和分栏模式的 `AuthShell` 共用两个选项。用 `handlePosition` 选择 `top`、`center`、`bottom` 或 `hidden`。分栏模式的 `AuthShell` 默认隐藏手柄，其他三种组件默认居中。隐藏手柄时仍能调宽，已收起的栏保留一个恢复箭头。`resizable` 默认为 `true`，设为 `false` 后停止拖动调宽、键盘调宽和双击复位，仍可收起两栏中的任意一栏，窄屏布局不变。

## 配置驱动认证页面

密码登录只接收 identifier/password；AuthPanel 将 LoginForm 的 username 映射为 identifier。会话期限来自服务端 session.maxAge/refreshTokenMaxAge，不增加未实现的登录偏好字段或持久会话选择框。

配置同时提供协议 Markdown 正文和 URL 时，弹窗先显示正文，链接提供另一个查看入口。使用安全 MarkdownRenderer，关闭原始 HTML、脚本和代码复制。仅有 URL 时使用隔离 iframe。协议字段可从安装版本的公开 IAM 配置或已交付的 `hai-iam` 核对。

AuthPanel 直接接收 IAM 白名单配置和 actions，内置登录（密码/LDAP/OAuth2/邮件/短信）、注册、找回、重置及协议展示。使用 `config.ui` 配置卡片/分栏、标题、品牌、Logo 和配图。`LoginForm` 提供 methods、onsendotp、otpLength、resendInterval；密码表单接受 passwordPolicy。组件只渲染与交互，网络和 Token 存储通过 actions 注入。认证提示复用 `ui.authErrorMessage`，状态层从 `@h-ai/ui/i18n` 导入。账号不存在、密码错误和账号停用共用提示。其他安全错误码和服务端校时走内置映射。自定义业务提示先转为安全本地化文案。

`AuthPanel` 根据 `config.externalProviders` 显示 LDAP 目录和 OAuth2 按钮。回调地址指向同源登录页。仅启用 OAuth2 时同时提供 `startOAuth2` 和 `loginWithOAuth2`，由面板显示失败提示。收到 `bindingRequired` 时通过 `bindExternal` 验证本地密码，取消后清空表单，绑定完成前不触发 `onauthenticated`。个人中心将 `requireOldPassword` 设为 `!user.localPasswordPending`，由服务端验证首次设密资格。

开启 `config.captcha.enabled` 时保留标准认证 actions 的 `createCaptcha` 和提交字段，取消或卸载时结束当次鉴别。会话失效用 `ui.createSessionRecovery` 与 `SessionRecoveryDialog`，按原身份恢复并使用请求级回调。敏感操作用 `ui.createSensitiveActions` 与 `ReauthenticationDialog`，取消时不发业务请求，一次性证明仅用于本次请求，服务端仍核对权限与用途。

AuthPanel 在 SSR 阶段禁用原生表单控件，客户端挂载并绑定事件后自动开放输入，避免接管时丢失早到的输入。应用无需额外的就绪适配；E2E 等待控件可编辑，并覆盖客户端脚本延迟加载的场景。

认证链接指向当前完整 URL 时，AuthPanel 只切换场景并阻止重复导航，返回登录后可立即输入。路径、查询串或 hash 不同时交给应用路由处理；Ctrl/Cmd 等修改键点击保留浏览器行为。不要为切换场景额外调用 goto 或 location.reload。


协议在 Modal 内显示并保留表单输入；使用 URL 时，协议页面须允许 iframe 嵌入，组件禁用其脚本，另提供新窗口查看入口。登录/注册表单使用 `header/extraFields/footer` snippet，AuthPanel 透传 `loginHeader/loginFields/loginFooter` 和 `registerHeader/registerFields/registerFooter`，底部保留内置导航。自定义字段由应用绑定状态和提交，不会隐式写入 IAM 用户模型。

```svelte
<!-- config 来自 IAM 公开配置，actions 来自 Kit/API client；m 为应用翻译。 -->
<!-- 用应用提供的 IAM 配置和认证动作展示表单，登录和注册插槽在对应界面可见。 -->
<AuthPanel config={config} {actions}>
  {#snippet loginHeader()}
    <p>{m.loginHelp()}</p>
  {/snippet}
  {#snippet registerFields()}
    <label><input type='checkbox' bind:checked={subscribe} />{m.subscribe()}</label>
  {/snippet}
</AuthPanel>
```

上例的 subscribe 为应用自身的 $state，应用包装 register 动作校验/提交扩展业务数据；如需单独组合表单，使用 `<RegisterForm> {#snippet extraFields()}...{/snippet} </RegisterForm>`。扩展里的按钮须为 `type="button"`，避免误提交。


## 重要约定

1. **Svelte 5 Runes**：使用 `$state`、`$derived`、`$effect`
2. **Snippet 插槽**：使用 `{#snippet name()}...{/snippet}` 语法
3. 自动导入只处理支持的模板组件。配置和例外见[使用边界](#使用边界)。
4. **Combobox 统一单选/多选**：`MultiSelect` 已删除
5. **移动端样式**：务必引入 `design-tokens.css` + `mobile.css`，使用 SafeArea 包裹原生 App 页面
6. **`@source` 必须配置**：未配置则 TailwindCSS 无法扫描 `@h-ai/ui` 组件中的 class，样式会丢失
7. **响应式布局**：后台工作区和数据列表使用可用宽度，避免外壳固定 max-width 造成宽屏两侧留白。flex/grid 子项设 min-width: 0，表格在自身容器滚动；正文和登录框保留阅读宽度。至少验证 390、1440、1920、2560、3840px 的内容占宽、导航与全页溢出。
8. **`ssr.noExternal`**：Svelte 组件及 `@h-ai/kit/client` 的 `$app/*` 路由别名需要 Vite 编译，UI 和 Kit 保持 noExternal，core 及其他纯服务端包保留原生加载；本地链接的框架包也要显式 external，避免日志、数据库等原生依赖被重复打包。sm-crypto 使用动态 CommonJS require，应放入 `ssr.external`，并以明确版本列入应用 dependencies；adapter-node 只根据直接生产依赖排除二次打包，不能仅依赖它作为框架的传递依赖。
9. **data-* 属性透传**：公开 Svelte 组件会把调用方传入的 `data-*` 属性透传到根节点或主交互节点。包括 ACP 控件和反馈组件，`AcpStopButton` 透传到按钮，`FeedbackForm` 透传到表单，`FeedbackModal` 透传到 `dialog`。测试和自动化可直接使用 `data-testid`、`data-analytics-id`。

## 导出路径

新手引导与帮助中心使用公开 `@h-ai/ui/guide` 入口；`ui.createGuide` 控制器、`GuideHost` 和独立 `HelpCenter` 的接入、首次偏好和导航契约见 [guide.md](guide.md)。

| 路径                        | 用途                                   |
| --------------------------- | -------------------------------------- |
| `@h-ai/ui`                 | 主入口：所有组件、工具函数、类型       |
| `@h-ai/ui/theme`           | 轻量主题元数据与工具，不经过组件根入口 |
| `@h-ai/ui/i18n`            | 轻量语言工具，供状态层使用，不加载组件或引导 CSS |
| `@h-ai/ui/auto-import`     | Svelte 预处理器：组件自动导入          |
| `@h-ai/ui/toast` | 通过 `ui` 发送或撤销通知 |
| `@h-ai/ui/components/primitives/index` | 按名称导入 Button、Input 等原子组件，其他组件路径以包的 `exports` 为准 |
| `@h-ai/ui/components/scenes/code/index` | `CodeWorkspace` 与代码工作区接入类型 |
| `@h-ai/ui/styles/global.css`       | 全局基础样式（重置/滚动条/焦点）       |
| `@h-ai/ui/styles/theme.css`        | Tailwind v4 `@theme` Token            |
| `@h-ai/ui/styles/design-tokens.css`| CSS 自定义属性（间距/圆角/z-index）    |
| `@h-ai/ui/styles/mobile.css`       | 移动端优化（安全区域/触摸/键盘）       |

## 相关 Skills

- `hai-kit`：SvelteKit 集成（hooks.server.ts、API 端点、认证守卫）
- `hai-iam`：IAM 模块 API（与 LoginForm/RegisterForm 配合）
- `hai-capacitor`：原生 App 开发（与 SafeArea/AppBar 配合）
- `hai-api-client`：客户端数据获取

## 表单布局与错误提示

`Form`、`FormLayout` 和 `FormField` 可设 `errorDisplay="inline"`，字段配置优先，默认 `toast`。CRUD 的 `form.errorDisplay` 同样适用。普通提示沿用根布局统一位置，默认右下角。产品有特殊要求时统一调整根容器。长表单放入 `Drawer` 正文，`footer` 内的提交按钮通过 `form` 属性关联表单 ID，外层已有安全区时设 `safeArea={false}`。

`FormField.name` 提供内部 UI 控件的默认提交名，控件自身的 `name` 优先。原生输入元素需直接指定 `name`。`Radio`、`Rating` 提交选中的值，禁用的 `CronExpressionBuilder` 不参与提交。将 `TagInput` 放在 `<FormField name="tags">` 内，用 `new FormData(form).getAll('tags')` 读取已确认的标签，草稿不参与提交。

数据新增/修改统一使用 `Form`（托管提交）或原生 `<form>` + `FormLayout`，不要在应用复制字段 grid。两者支持 `columns={1 | 2}`、`labelPosition='top' | 'left'`、`labelWidth`；默认单列/标签在上，窄容器自动收拢。`FormField.colSpan='auto'` 自动让多行文本、上传和多选占两列，`1` / `2` 可覆盖；自定义宽控件标注 `data-form-wide`。已有控件 ID 或原生控件给 FormField 配 `for`，避免重复或失效的标签。

IAM 表单、AuthPanel、UserProfile、FeedbackModal 直接接收同组参数；CRUD 使用 `form={{ columns: 2, labelPosition: 'left', labelWidth: '6rem' }}`，字段支持 `colSpan` 和延迟翻译的 `validation.message: () => m.required()`。通用字段的 `label/error/hint`、Input/Textarea/Select 的 `validationMessage` 支持翻译函数。内置必填、类型、长度和范围错误由 UI 提供；应用只提供业务文案。通过 UI 的 `ui.setGlobalLocale` / `ui.createLocaleStore` 同步语言，已显示的错误随之更新；自定义提示只用于失败，不能把固定提示直接设成持续的 customValidity。FormField 或控件发送含字段名的 Toast，避免父子重复；修正后移除旧通知，关联说明以读屏可读文本保留。

控件在产生输入并失焦时校验，空的未操作字段保留至提交校验。Enter 走原生表单，使用 `Button` 的 `submitHint` 提示；输入法确认不应提交。CrudEditPanel 编辑时只提交可写字段，新建按声明允许填写。保留空值、false 和 0，由服务端重新校验。文件输入用 `currentTarget.files` 读取，避免绑定本地文件路径。

验证一列/双列与两种标签位置、自动/显式跨列、窄抽屉/手机、无效提交与修正、切换语言后的错误、按钮和回车提交，以及关闭重开后的状态。


```svelte
<!-- m、save、name、notes 为应用自己的翻译、提交回调和状态 -->
<!-- 布局为两列，左侧标签宽 6rem。有效提交将字段交给 save，必填失败阻止提交。 -->
<Form columns={2} labelPosition="left" labelWidth="6rem" onsubmit={save}>
  <!-- 以应用翻译展示必填姓名字段。 -->
  <FormField label={() => m.name()} required>
    <!-- 将姓名输入与 name 状态同步，提交字段名为 name。 -->
    <Input name="name" bind:value={name} required />
  </FormField>
  <!-- 以应用翻译展示可选备注字段。 -->
  <FormField label={() => m.notes()}>
    <!-- 将备注输入同步至 notes，提交字段名为 notes。 -->
    <Textarea name="notes" bind:value={notes} />
  </FormField>
  <!-- 点击带应用文案的按钮触发表单校验及提交。 -->
  <Button type="submit">{m.save()}</Button>
</Form>
```

浏览器状态层从 `@h-ai/ui/i18n` 导入 `ui.setGlobalLocale` 或 `ui.createLocaleStore`。SSR 保留请求级语言上下文，组件状态不会修改进程默认语言。

`@h-ai/ui/i18n` 的 `ui.createLocaleStore` 按“可解析的持久化值 → 完整 navigator.languages（再检查 navigator.language）→ defaultLocale → 支持列表首项”选择语言；首个不支持的候选不触发默认回退。匹配大小写、语言简写及逐级区域/脚本回退，返回 supportedLocales 中的配置代码；同语言多个变体按列表顺序选择。detectBrowserLocale 无实际命中返回 null，不插入框架默认值；空支持列表最终保留调用方默认值。SSR 不读取浏览器候选或修改全局语言。应用若使用 Paraglide，仍需用该项目的 setLocale 同步应用翻译；内置 UI 字典的覆盖范围不因自定义 store 列表而自动增加。

## 设计、实现与审查交接

新页面/较大改版由 [hai-ui-design](../hai-ui-design/SKILL.md) 记录任务、信息结构、状态与组件映射；本参考负责公开用法；[hai-ui-review](../hai-ui-review/SKILL.md) 查看真实页面。theme.css 已引入 design-tokens.css；--hai-focus-color 缺省跟随主题 primary。

Tabs 提供单一 Tab 入口、方向键/Home/End、跳过禁用项和 children 内容关联。DataTable 提供 aria-sort、aria-busy、加载文字及行键盘激活。Pagination 导航与输入名称走 UI i18n，外部 page 同步跳页草稿，触摸设备扩大按钮。TableToolbar 与 CrudFilterBar 共用原生查询表单，查询/重置常驻，展开条件遵循文档焦点顺序，视图按钮带 aria-pressed。查询或 Enter 提交搜索及全部筛选值，编辑草稿和折叠保留输入。分页与排序沿用上次已提交的条件，重置时重新查第一页。应用实现实际的数据和视图更新。Empty/Alert 可容纳长内容与恢复操作；全局样式响应减少动态效果。

### 默认交互验收

- Card 的圆角、字号与阴影由 --hai-radius-lg、--hai-font-size-md 和 --hai-shadow-sm 控制。检查计算样式和主题切换，显式传入的 Modal radius 优先。
- ActionSheet 和 InfiniteScroll 省略可选文案时跟随当前语言。切换语言后再次核对，再验证显式覆盖。无滚动条时仍可手动加载，失败后可重试。
- CrudPage 对同步导航器调用 refresh。返回 Promise 的宿主路由自行加载，取消导航时保留当前结果。排序、换页沿用已提交条件并保留搜索草稿。
