# Prism 活体设计稿管理约定

本目录随 `paseo-prism` 仓库一起纳入 Git 版本控制（不打包进 npm 插件发布产物），作为 Prism（棱镜工作台）唯一权威的 **UI 与交互设计基线**，避免设计稿散落或跨设备丢失。

## 目录内容

- `CURRENT_SPEC.zh-CN.md`：总设计规范文档（汇总设计令牌、40 枚图标体系、源码核验勘误与全模块索引）。
- `current-baseline.html`：**真单文件**高保真融合总设计稿（内置 1:1 三栏全景工作台 + 以 Base64 内联 `srcdoc` 嵌入的 4 个模块级精还原工作室，兼容 Paseo 内置 `about:srcdoc` 文件预览与双击直开；支持浅色/深色、桌面/手机、极光动效与源码标注全局同步）。
- `scripts/`：`panorama.tmpl`（全景母版，非 `.html` 后缀避免误开）与 `build-baseline.mjs`（零依赖 `gzip + base64` 打包脚本）。更新母版或任一 `modules/0*.html` 后，执行 `node design/scripts/build-baseline.mjs` 即可重新生成单文件 `current-baseline.html`。
- `modules/`：4 份按功能域拆分的 1:1 源码级深度规范与可独立打开的高保真交互原型：
  - `01-status-sidebar-settings.{spec.md,html}`：纯净工作区极光状态侧栏、1B 24 层丝光算法、状态胶囊、40 枚 SVG 图标、显示设置（信息密度预设 + 自定义卡片字段抽屉）等 4 个侧栏弹窗、主会话高密精排与收敛 7 项核心控件 + 默认折叠高级编排抽屉的插件设置页
  - `02-execution-panel.{spec.md,html}`：主会话执行面板（子任务列表 + L1/L2 嵌套子代理分支树、统一单写源并排允许/拒绝审批、2 层多波次按未完结 `matterId` 连续追加与派发时间正序、两层完工自动唤醒兜底）
  - `03-companion-quote.{spec.md,html}`：旁聊胶囊/列表弹窗/内部态（`/side` + `Mod+Alt+A`）、独立 `enableSelectionBar`、`<314px` 窄屏防溢 Web 划词浮动条、非 Web 与窄屏/手机 Web 快捷引用胶囊、待发送引用弹窗与时间线引用气泡
  - `04-board-completion-visual.{spec.md,html}`：任务看板胶囊（7 级）、右侧任务看板 v2.1 抽屉（顶栏 `当前工作区 / 全局待处理` 两档切换、交付证据条、内联验收/退回、2 层待决策卡 `按建议执行 → 主会话` 联动与派发正序）、主工作区只读 `子仓 Diff`（`subrepo-diff`）兜底面板、时间线批次完成摘要卡与 HTML 交互可视化卡片
- `proposals/`（按需新增）：面向具体迭代议题的增量对比原型（必须严格以「现状 vs 优化方案」形式对照 `current-baseline.html`）。

## 迭代硬性规则

1. **先核对现状，严禁凭记忆猜**：发起任何样式或交互改造前，必须先核对 `CURRENT_SPEC.zh-CN.md`、`current-baseline.html` 与 `client/` 真实源码。
2. **基于现状做增量对比**：每个 UI/交互提案必须把「线上真实基线」放在对照位，只改动提案范围内的元素，不得无故篡改未讨论的既有视觉语言。
3. **零 Emoji / 真实图标与动效**：所有设计稿必须复用 `shared/icons.ts` 的 `16×16 / 1.35px` SVG 与真实的 24 层逆向 alpha 极光丝光算法，禁止用 emoji 或近似渐变敷衍。
4. **代码落地即同步基线**：每次 UI 改动合并并验证通过后，同步更新 `CURRENT_SPEC.zh-CN.md`、`modules/*` 与 `scripts/panorama.tmpl`，并运行 `node design/scripts/build-baseline.mjs` 重新生成 `current-baseline.html`，确保设计稿始终等于线上现状。
5. **不随插件发布膨胀体积**：`package.json` 的 `files` 字段不包含 `design/`，仅在仓库中做设计资产沉淀。
