# Prism（棱镜工作台）现状设计规范

> **基线来源**：`work/paseo-prism` 分支 `main` · `v1.3.1`（commit `8c4c984`，2026-12-30 同步校准，100% 还原真实线上实现，不含未上线提案）。
> **统一融合设计稿**：同目录 `current-baseline.html`（真单文件版：含 3 栏全景联调 + `gzip` 内联 `srcdoc` 封装的 4 个模块级 1:1 工作室，兼容 Paseo `about:srcdoc` 预览；由 `scripts/panorama.tmpl` + `node design/scripts/build-baseline.mjs` 生成）。
> **分模块深度规范与独立原型**：
> - 模块 1（侧栏、24 层极光流光、40 枚图标、主会话高密精排、收敛设置页）：`modules/01-status-sidebar-settings.spec.md` / `modules/01-status-sidebar-settings.html`
> - 模块 2（主会话执行面板、子任务、L1/L2 子代理树、2 层多波合批与并排审批）：`modules/02-execution-panel.spec.md` / `modules/02-execution-panel.html`
> - 模块 3（旁聊弹窗、独立划词引用与移动端快捷引用、时间线气泡）：`modules/03-companion-quote.spec.md` / `modules/03-companion-quote.html`
> - 模块 4（任务看板 v2.1 顶栏全局待处理、交付证据与子仓 Diff 面板、完成摘要卡、可视化卡）：`modules/04-board-completion-visual.spec.md` / `modules/04-board-completion-visual.html`

---

## 一、全局视觉与设计令牌

### 1.1 执行面板与看板色板（`panelColors`，`client/matter/execution-panel-elements.tsx:14-35`）

| 语义键 | 浅色模式 (Light) | 深色模式 (Dark) | 用途 |
| --- | --- | --- | --- |
| `running` | `#3730a3` | `#c7d2fe` | 运行中文字、徽章文字、计时器 |
| `marks.running` | `#4338ca` | `#a5b4fc` | 运行中方块、机器人、树干线、徽章底 (`+ "1a"`)、`Box` 图标 |
| `done` | `#065f46` | `#6ee7b7` | 已完成徽章文字、完结操作文字 |
| `marks.done` | `#08785b` | `#34d399` | 已完成实心方块（无对勾）、机器人、进度段 |
| `permission` | `#854009` | `#fcd34d` | 待审批/待决策文字、计时器、审批详情 |
| `permissionInk` | `#ffffff` | `#291b04` | 实心「允许」按钮文字 |
| `marks.permission` | `#a54a08` | `#fbbf24` | 待审批机器人、树枝、实心允许按钮底、行底 (`+ "10"`) |
| `error` | `#991b1b` | `#fca5a5` | 异常文字、「停止」文字 |
| `marks.error` | `#bd2525` | `#f87171` | 异常机器人、树枝、进度段 |
| `stopped` | `#535c6c` | `#c3c8d5` | 已停止文字与后缀 |
| `marks.stopped` | `#666e7d` | `#a1a7b3` | 已停止机器人、树枝、进度段 |
| `pending` | `#666e7d` | `#a1a7b3` | 未开始子任务线框描边、进度段 |
| `line` | `#787f8e` | `#878d9b` | 已完成状态的 1px 树干/折线 |
| `muted` | `#535c6c` | `#c3c8d5` | 次要文案、模型/模式元数据、收起/展开按钮 |

### 1.2 极光四态表面色（`statusSurfaceColors`，`client/status/comet-border.tsx:140-330`）

用于 **左侧工作区侧栏卡片**、**旁聊列表行**、**右侧任务看板卡片** 与 **输入栏状态胶囊**（胶囊使用不透明预混色 `solidBackgroundColor`，防止滚过的聊天正文透底）：

| 状态 | 浅色底 / 边框 / 强调色 | 深色底 / 边框 / 强调色 |
| --- | --- | --- |
| `running` | `rgba(37,99,235,0.048~0.105)` / `rgba(37,99,235,0.16~0.30)` / `#1d4ed8` | `rgba(56,189,248,0.085~0.16)` / `rgba(96,165,250,0.20~0.36)` / `#60a5fa` |
| `permission` | `rgba(217,119,6,0.072~0.125)` / `rgba(217,119,6,0.22~0.34)` / `statusWarning` | `rgba(245,158,11,0.12~0.18)` / `rgba(245,158,11,0.28~0.38)` / `statusWarning` |
| `unread` | `rgba(22,163,74,0.068~0.115)` / `rgba(22,163,74,0.20~0.32)` / `statusSuccess` | `rgba(34,197,94,0.11~0.17)` / `rgba(34,197,94,0.26~0.36)` / `statusSuccess` |
| `error` | `rgba(220,38,38,0.068~0.115)` / `rgba(220,38,38,0.22~0.34)` / `statusDanger` | `rgba(248,113,113,0.12~0.18)` / `rgba(248,113,113,0.28~0.38)` / `statusDanger` |
| `idle`（未选 / 选中） | `rgba(255,255,255,0.48)` / 选中抬升纯白 `#ffffff` + `rgba(99,102,241,0.34)` 柔蓝紫框 + **左侧 `2.5px` 圆角 `selectedBar`** | `rgba(255,255,255,0.02)` / 选中抬升 `#22252f` + `rgba(129,140,248,0.42)` 框 + **左侧 `2.5px` 圆角 `selectedBar`** |

### 1.3 1B 极光双弧丝光流光（`COMET_LAYERS`，`client/status/comet-border.tsx:111-126`）

- 主弧（0°）：12 层逆向 alpha 合成，头宽 `0.95px` → 尾宽 `0.43px`。浅色 `#818cf8 → #3b82f6 → #2563eb → #0ea5e9 → #06b6d4`；深色 `#818cf8 → #60a5fa → #38bdf8 → #67e8f9 → #f0f9ff`。
- 回声弧（180°）：12 层，头宽 `0.75px` → 尾宽 `0.34px`。浅色 `#c4b5fd → #38bdf8`；深色 `#a78bfa → #eef2ff`。
- 外加 1 层 `0.85px` 基础底轨（共 25 枚 SVG `<rect>`），按 `buildInverseAlphaSilkLayers` 实时计算逆向 alpha 权重；后台标签页写入 `data-paseo-comet-paused="true"` 且离屏节点通过文档级共享 `IntersectionObserver` 写入 `data-paseo-comet-offscreen="true"` 自动暂停动画，遵守 `prefers-reduced-motion`。
- 3 种用户可切换效果（侧栏设置）：`comet`（边界流光）/ `subtle`（柔和流光）/ `breathe`（2.1s 轻缓呼吸）。

### 1.4 统一图标体系（`shared/icons.ts`，共 40 枚 `16×16 / 1.35px` 几何线性 SVG）

全部图标基于 `viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"`，**全界面零 Emoji**：
- **编排与对话**：`subagent`、`sideChat`、`quote`、`note`、`bringBack`、`insertDraft`、`visual`、`kanban`、`stop`、`send`、`search`
- **状态与元数据**：`alert`、`waiting`、`heartbeat`、`checkCircle`、`xCircle`、`diff`、`clock`、`branch`、`folder`、`host`、`pr`、`service`、`tag`、`pin`
- **控件与操作**：`settings`（双横滑块）、`switchView`、`plus`、`archive`、`close`、`trash`、`expand`、`chevronDown`、`chevronUp`、`chevronRight`、`checkbox`、`checkboxChecked`、`more`、`copy`、`download`
- **执行面板额外图标**：`Box`（模型）与 `Shield`（权限模式）采用 `12px` Lucide 线性 SVG；`Bot` 为 `14×14px` 自绘像素风机器人。

### 1.5 尺寸与触控规范

- 桌面行高 `agentRowHeight = 32px`（Web），移动端 `44px`；Compact 模式（`<470px` / 手机）行内双行堆叠（`compactTitleHeight: 24` + `secondLine`）且最小触控热区 `44×44px`。
- 胶囊描边规格：`StatusComposerPill` 在 `idle` / `running` 为 `1px`，`permission` / `unread` / `error` 为 `1.25px`；`PendingQuotesPill` 为 `1.5px` 运行态蓝胶囊（不挂极光）。
- 定宽计时器 `Timer`（`shared/matter-timing.ts:38-45`）：采用紧凑格式 `8s` / `1m32s` / `1h5m`（非中文「1 分 32 秒」），`11px / fontWeight: 400` 等宽数字（`tabular-nums`），桌面保留 `minWidth: 48px`（7 个等宽字符槽位），防止 `9s → 10s` 或 `59s → 1m0s` 导致前方标签抖动；仅 `running` / `permission` 着状态色，其余用 `muted`。
- 侧栏与旁聊行标题字重：`client/status/sidebar-view.tsx:286` 与 `client/companion/pill.tsx:280` 均使用 `12.5px / lineHeight: 17px`，活跃或选中态为 `fontWeight: 500`，空闲未选中为 `fontWeight: 400`（**严禁使用 `600` 加粗**）。

### 1.6 主会话高密精排与子仓文件芯片直达（`v1.2.0` → `v1.3.1`）

> 源码：`shared/chat-typography-settings.ts`、`client/chat-typography-bridge.tsx`、`client/host-compat/chat-typography.ts`、`client/native-chat-renderer.tsx`、`client/host-compat/subrepo-file-link.ts`、`server/matter/diff-inspector.ts`

- **100% 跟随宿主主题**：绝不切换或覆写 Paseo 全局主题，所有层次色阶均由宿主当前浅/深色与第三方主题变量经 `color-mix()` 与透明度派生；支持 3 档信息紧凑度预设：**超密（`tight`） / 高效（推荐，`efficient`，默认） / 均衡（`balanced`）**。
- **三阶视觉层次**：
  1. **强关注层**：标题、`strong` 核心结论、表格表头与带宿主主色左竖标的 `blockquote` 结论块保持 100% 前景对比；工具报错与待审批豁免退让。
  2. **常规正文层**：约 78% 柔化前景配紧致行高与邻接留白、紧致表格（`tabular-nums` 等宽数字与移动端统一列宽）、refined 代码块（带复制定时器清理）以及统一轻描边风格的紧凑用户气泡。
  3. **弱化过程与三轨链接**：折叠态顶层工具/过程条归零负外边距并齐平渲染 `1.5px` 中性左侧细轨（展开态与嵌套 `tool-call-group` 零双边框）；三轨链接清晰分流外链（柔线下划线 + `↗`）、本地源码路径芯片（中性灰等宽，悬停亮主色）与页内锚点。
- **双端渲染与子仓路径解析**：
  - 桌面/网页端由 `client/host-compat/chat-typography.ts` 经多消费者零 FOUC `Symbol.for` 单例样式租约注入纯 CSS（含 CSS Color 4 颜色解析与词边界暗色识别）；iOS/Android 原生端由 `client/native-chat-renderer.tsx` 对 AI 完成态回复应用原生精排，关闭总开关时彻底退场，并在组件卸载后守卫所有异步回调。
  - 聊天流、任务看板与完成卡中的本地相对路径芯片均接入只读 `boardResolveFileRpc`（`server/matter/diff-inspector.ts` 浅层子仓扫描 + `realpath` 边界防越狱）：桌面/Web 端由 `client/host-compat/subrepo-file-link.ts` 通过聊天滚动容器 DOM 锚点精确隔离多工作区/分屏归属（单仓零介入，多仓自动解析并跳行直达 `paseo/file`，打开失败时回放原生点击）。

---

## 二、五大模块真实线上界面与交互清单

### 模块 1：主会话执行面板（子任务 + 子代理树）

> 源码：`client/matter/subagent-tree.tsx`、`client/matter/execution-panel-elements.tsx`、`client/matter/execution-panel-model.ts`

1. **面板容器（`subagent-tree.tsx:368-402`）**
   - **挂载与控制开关**：由 `preferences.enableMatterBoard` 统一控制（已移除独立 `enableSubagentTree` 开关），仅在主会话与非辅助会话挂载。
   - 外边距 `paddingTop: 10, paddingBottom: 6`（compact `6/4`）；
   - 卡片 `borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 4, borderColor: border, backgroundColor: surface1`；
   - **当前没有流光边框**。
   - **已同步插件代码**：取消顶部独立占一行的 `总耗时`，改为直接内联至首区标题行右侧 `展开/收起` 之前（次区保留区头 `耗时`），避免空行浪费（`client/matter/subagent-tree.tsx`）。
   - **统一卡片顶栏右侧三段式规范（设计稿与插件代码均已落地，覆盖可视化卡 / 完成摘要卡 / 执行面板 / 看板卡）**：
     - 严格按 `[① 信息槽（微胶囊/等宽计时 tnum）] → [② 操作槽（24×24 图标组或 24px 高、6px 圆角文字按钮，默认透明底、hover 浮现语义柔和微底）] → [1px×12px 轻竖线] → [③ 折叠槽（固定最右侧「收起 ∧ / 展开 ∨」，11px/500 + 12px 线性箭头 + 同款 hover 微底）]` 排布，消除四类卡片右缘不对齐与交互反馈割裂。
2. **区块头 `SectionHeader`（`execution-panel-elements.tsx:53-76`）**
   - 布局：`[胶囊 badge] [短句总结 title] [suffix(条件)] [ElapsedTotal(条件)] [停止(条件)] [展开/收起]`。
   - `badge`：`minWidth: 72, borderRadius: 6, padding: 2px 5px`，背景 `marks[tone] + "1a"`，字号 `10.5px / lineHeight: 15px / fontWeight: 600`（非 `700`），显示 `子任务 x/y` 或 `子代理 x/y`（**无圆点、无图标**）。
   - `title`：`11.5px` `fontWeight: 600` 单行省略（`numberOfLines={1}`）；子代理标题经 `summarizeSubagentBatchPurpose` 总结全体子代理任务短句（不硬截字数），全部完成且收起时显示 `已完成`。
   - `suffix`：仅在 `approvals > 0` 时显示 `· 待审批 N`，或在 `tone === "stopped"` 时显示 `已停止`；**运行中不显示 `· N 运行中`**（已去重）。
   - 右侧操作按钮均为**纯文字、无图标**、高度对齐：`停止`/`确认停止`/`停止中`（红色 `colors.error`）与 `展开`/`收起`（次要灰 `colors.muted`）。
3. **子任务列表 `TaskList` / `TaskLine`（`execution-panel-elements.tsx:204-232`）**
   - 展开态每行 `height: 24px, gap: 5.5px`：`[12.5×12.5px borderRadius:3 方块] [11.5px 任务文字] [11px 定宽计时器]`。
   - 方块三态：
     - `pending`：空心线框（`borderWidth: 1.4, borderColor: pending`），文字 `400 / muted`；
     - `in_progress`：实心蓝紫（`backgroundColor: marks.running`），透明度柔和呼吸 `1.0 → 0.45`（`850ms` 单程，受 `EXECUTION_MOTION_TOKENS` 与 `prefers-reduced-motion` 控制），整行叠柔蓝圆角底（`marks.running + "0f", borderRadius: 5`，保持 `24px` 行高与树轴对齐），文字 `600 / text`，计时器 `running`；
     - `completed`：**实心翠绿纯色方块（无对勾 `✓`）**（`backgroundColor: marks.done`），文字 `400 / muted`，计时器 `muted`。
   - 超过 8 条进入 `maxHeight: 192px` 内嵌滚动；收起态仅显示 `2px` 高分段进度条 `Segments`（每项等宽，间距 `2px`）。
4. **子代理分支树 `AgentRow` / `Branch` / `Bot`（`execution-panel-elements.tsx:148-202, 234-276`）**
   - 树轴线 `axis = 6.25px`（与子任务 `12.5px` 方块中心严格对齐），层级缩进 `indent = 19px`（支持 L1 与 L2 嵌套）。
   - 机器人 `Bot`：`14×14px` 像素风（耳 `14×4.5`、头 `11×10 borderRadius:3.7`、双白眼 `2×2`）。运行态眼睛每 `3200ms` 眨眼一次（`90ms` 闭 + `130ms` 开，`scaleY: 1 → 0.18 → 1`，遵守 `prefers-reduced-motion`）。
   - 行内容：`[可点击标题文字(仅标题可点, hover下划线变蓝)] [· 子进度(可选)] [Box 模型名] [Shield 权限模式] [状态文字(主会话传 status={tone !== "done"}，运行中/待审批/出错/已停止与看板保持一致，done 保持静默)] [定宽计时器(复用 shared-clock 1s 时钟)] [并排「允许」/「拒绝」按钮(仅同工作区审批态，经服务端单写源 RPC boardRespondPermissionRpc 提交；跨仓保持只读)]`。
   - 行底色：`tone === "running"` 叠柔和浅蓝圆角行底（`marks.running + "0f", borderRadius: 5`），`tone === "permission"` 叠浅琥珀圆角行底（`marks.permission + "10", borderRadius: 5`），保持桌面 `32px` / 移动 `44px` 行高。
   - 审批态或异常态在行下方缩进显示 `11.5px` 详情说明；收起态仅保留待审批/出错 strip 行 + 底部 `2px` `Segments` 条。
   - **2 层多波次连续追加、派发正序与两层完工自动唤醒**：活跃批次通过稳定 `batchKey` 跨主会话插话与未完结 `matterId` 多波次保留已完成/进行中/动态新增兄弟节点（`0/2 → 1/2 → 1/3 → 3/3`），严格按派发时间正序（`createdAt` 升序）排列，与右侧任务看板完全一致；服务端延后合批并在显式终态、父回合收口或宽限超时时落 1 张波次收敛完成卡；同时通过「L0/L1 强约束立即调用 `subscribe_agent` + 服务端落卡后 5 秒空闲父会话合并兜底唤醒」杜绝漏调卡住且零重复唤醒。

---

### 模块 2：旁聊（Side Chat）

> 源码：`client/companion/pill.tsx`、`client/companion/model.ts`、`index.server.ts:620-647`

1. **底部输入栏胶囊 `SideChatComposerPill`（`pill.tsx:632-729`）**
   - 复用 `StatusComposerPill`（`minHeight: 32, borderRadius: 16, maxWidth: 260`）。
   - 文案优先级：`待审批`（琥珀）> `出错`（红）> `运行中`（蓝 + 极光流光）> `新回复`（绿）> `旁聊 · N` / `旁聊`（灰空闲）。
   - 数量 `0` 时点击直接新建并在右侧 Explorer 原生打开；数量 `> 0` 时点击打开 `SideChatListPopover`。
   - `relatedGroup` 保留未归档的 `idle` 与 `closed`（休眠）旁聊。
2. **旁聊列表弹窗 `SideChatListPopover`（`pill.tsx:432-630`）**
   - 桌面宽度 `312px`、`maxHeight: 380px`（列表 `288px`）；手机端全宽底部弹层（头栏隐藏，操作移至底栏 `共 N 条旁聊 / 清理空旁聊` + `新旁聊`）。
   - 桌面头栏：左 `旁聊 · N`；右 `[清理空旁聊（K）]`（仅 `emptyIds.length > 0` 显示）+ `[+ 新建]`。
   - 列表行 `SideChatPopoverRow`：外层 `CometCardFrame (rx=9)`；第 1 行 `[标题]` + 右侧 `[当前 绿标]`（桌面 hover 替换为 `22×22` 归档图标；手机同时常显）；第 2 行 `[运行中/待审批/出错/新回复 状态字]` + `[模型 · 相对时间 | 尚未发消息 · 刚刚 | 针对「…」· 刚刚]`。
   - **空旁聊防重复用**：无 `forkQuote` 且无初始提问点击 `+ 新建`、`/side` 或 `Mod+Alt+A`（已退役冗余 `/btw` 别名）时，校验父会话最新事件序号 `parentLatestSeq` 并实测候选旁聊空时间线；存在同父、未归档、`idle`、无消息、无 `forkQuote` 且 `forkSeq >= parentLatestSeq` 的最新空壳时直接聚焦复用并提示「已复用当前空旁聊」，父会话有新消息或带引用/提问时按最新上下文新建。服务端 `agent.open.before` 通过 350ms 有界等待同步落定 `forkSeqKey` 防竞态。
   - **活跃态归档护栏**：`idle`/`unread`/`error` 旁聊一键归档；`running`/`permission`（含 `initializing` 与后台任务）首次点击进入 `3.5s` 高亮「确认归档」态并弹警告提示，窗口内二次点击才执行归档。
3. **旁聊内部专属条与带回胶囊（`selection-bar.tsx:385-425`、`pill.tsx:764-898`）**
   - 带 `forkQuote` 且尚未发消息时，输入框上方展示 `引用自：...` 可关闭灰条。
   - 出现助手回复后，输入栏出现 `带回主会话` 空闲胶囊，点击把最新助手回复挂为主会话原生引用附件（不自动发送）。
   - Web 端劫持原生「返回父会话」胶囊，点击自动关闭旁聊 Tab、收起右侧 Explorer 并聚焦主会话输入框。

---

### 模块 3：划词引用、批注、引用附件与时间线气泡

> 源码：`client/host-compat/selection-overlay.ts`、`client/companion/selection-bar.tsx`、`client/companion/quote-pill.tsx`、`client/companion/quoted-user-message.tsx`

1. **Web 划词浮动条（`selection-overlay.ts:78-220`）**
   - `enableSelectionBar` 独立保留（与 `enableCompanion` 解耦）：关闭旁聊时，桌面/网页划词栏与移动端快捷引用照常向主会话引用与批注，仅隐藏 `[问旁聊]`。
   - 在助手消息内选中 ≥2 字符时出现于选区上方，白/深底 + `borderRadius: 9` + `0 8px 24px rgba(0,0,0,0.18)` 阴影，并在 `<314px` 窄视口自动收紧水平坐标防右溢。
   - 主会话与 L1 负责人会话（按 `enableCompanion && canLaunchSideChat` 判定）按钮：`[引用]`（accent 实心主按钮）`[批注]` `[问旁聊]`；L2 worker/普通子代理或关闭旁聊时仅显示 `[引用]` `[批注]`；旁聊内按钮：`[带回主框]` `[批注带回]`（无问旁聊）。
   - 点击 `批注` 原地展开单行批注输入框 + `添加 ↵` 按钮。
   - **非 Web 与窄屏/手机 Web 快捷引用胶囊（`client/companion/quick-quote.tsx`）**：在 `layout.platform !== "web"` 及窄屏/手机 Web（`compact`）下展示 `引用` 空闲胶囊，点击打开近期助手回复分块选择器（标题/段落/列表/代码与整条回复），支持一键引用、内联输入批注及按 `enableCompanion && canLaunchSideChat` 权限发起旁聊，桌面宽屏 Web 端完全隐藏零干扰。
2. **待发送引用胶囊与弹窗（`quote-pill.tsx:99-375`）**
   - 仅在有暂存引用时显示：运行态蓝胶囊 `[引号图标] [单行片段 (+N | · 批注)] [×]`。
   - 点击打开 `340px` 宽弹窗：头部提示「按 Enter 插入草稿，核对后再发送」；卡片列表带 `3px` 左侧 accent 竖线 + 单条删除 `×`；底部 `清空`（危险红）与 `插入到输入框`（主按钮）。
   - Web 端按 Enter 或点发送按钮前自动捕获，将暂存引用写入原生草稿/附件。
3. **时间线引用用户消息卡片（`quoted-user-message.tsx:9-180`）**
   - 自动将前置 `> ...` + `批注：...` 用户消息渲染为右对齐 `surface2` 气泡（`borderRadius: 16`, 右上角 `4px`），内嵌 `surface0` 引用子卡（`3px` 左侧 accent 边、超 90 字或含换行支持点击 `展开/收起`、底部分割线展示 `批注`）+ 正文 `14px`。

---

### 模块 4：右侧任务看板 v2.1、主工作区只读子仓 Diff & 时间线完成摘要卡

> 源码：`client/matter/board-panel.tsx`、`client/matter/global-inbox-panel.tsx`、`client/matter/subrepo-diff-panel.tsx`、`client/matter/pill.tsx`、`client/matter/completion-card.tsx`、`server/matter/diff-inspector.ts`（详参 `modules/04-board-completion-visual.spec.md`）

1. **任务看板胶囊（`matter/pill.tsx`）**
   - 与旁聊统一 5 态胶囊语言，7 级优先级：`待审批` > `待决策`（均用琥珀）> `出错`（红）> `运行中`（蓝 + 极光流光）> `待验收` > `新回复`（均用绿）> `任务看板 · N` / `任务看板`（灰空闲）。手机端切短名 `看板`（运行中 `看板 · N`）。桌面端隐藏原生子代理胶囊。
2. **右侧任务看板抽屉（`board-panel.tsx` + `global-inbox-panel.tsx`）**
   - **断连缓存横幅**：服务断连且有缓存快照时顶部展示透明无下边框横幅（`padding: 0 10px`）与 `重新同步` 按钮。
   - **顶栏范围切换器（`当前工作区 / 全局待处理`）**：右侧任务看板顶栏内置紧凑两档视图切换，附实时全局待处理计数徽章。切入 **全局待处理**（`global-inbox-panel.tsx`）后，按单在线主机订阅（带 `itemId` 去重与原生 `WorkspaceRef` 真实工作区名解析），严格按 `审批 > 异常 > 待决策 > 待验收`（`approval > error > decision > review`）集中呈现跨工作区待办，提供一键 **允许 / 拒绝**（`boardRespondPermissionRpc`）、**采纳建议 / 按建议执行 → 主会话**、**确认验收**，并在待验收（`review`）卡提供轻量 **归档**（`boardArchiveMatterRpc`，不发多余消息，随时可在已归档恢复）。
   - **当前工作区头部栏**：左 `看板图标 + 任务 · N + [N 运行中 蓝胶囊]`（无快照加载/错误态归零为 `任务`）；右 3 枚筛选 chip 点击展开轻量内联选单条（纯 React Native 渲染、点选即生效并自动收起）：`主线视角`（自动主线 / 当前主线 / 全部主线）、`排序方式`（优先级 / 按时间 / 手动）、`时间范围`（全部 / 今日 / 过去 24 小时 / 近7天 / 近30天，严格 5 项无 `custom`）。
   - **搜索栏**：全宽圆角输入框（桌面紧凑 `30px` 高，移动端 `44px`），带搜索图标与一键清空 `×`（支持 `Esc` 重置）。
   - **5 个互斥折叠分组与五色去噪表面**：`待处理 (N)`（审批/决策/出错）、`进行中 (N)`、`待验收 (N)`（严格排除 `done` 卡）、`已完结 (N)`、`已归档 (N)`（默认折叠）；仅「待处理」与「进行中」启用强调表面色或流光边框，其余三区采用低噪中性表面。
   - **全部特殊态**：加载中骨架、空态引导卡、无匹配筛选（含 `清空筛选条件`）、错误态（含 `重新同步`）。
   - **事项卡片 `MatterBoardCardView`**：
     - 外层 `CometCardFrame (rx=10)`，运行态带 24 层极光流光，选中态带左侧 `2.5px` `selectedBar`，其他状态按 `statusSurfaceColors` 轻着色；
     - 内层 `padding: 6px 11px`：复用 `SectionHeader`（badge 为 `待审批/待决策/出错/运行中/待验收/已完结/已归档` + 右侧总耗时/实时计时 + `展开/收起`）；
     - 单行摘要（展开后最多 4 行）+ 领域元信息（`N 代理 · M 批 · K 结果`）+ 后台任务提示 + 收起态 `2px` `Segments` 条；
     - 展开后内嵌 `LiveTaskList` + 按派发时间正序（`createdAt` 升序）排列的 `LiveBoardAgentRow`（传 `status={true}` 显示状态字，356px 抽屉 `<470px` 下含元数据时恒为双行堆叠）+ 透明底内联 `Approval` 审批块（左侧 `2px` 琥珀线 + 详情 + 并排 `允许` / `拒绝`（`boardRespondPermissionRpc`） / `进入会话`）+ 透明底 `decisionBox` 决策采纳块（左侧 `2px` 琥珀线 + `采纳建议` / `追问`）；
     - **交付证据条与智能 Diff / 文件直达**：展示按最新有效验证批次收敛的验证状态（`通过 / 失败 / 未验证`）、变更文件芯片（点击经只读 `boardResolveFileRpc` 自动解析嵌套子仓并跳行直达 `paseo/file`）与 **查看 Diff**（经只读 `boardInspectDiffRpc` 智能路由：标准单仓打开原生 `paseo/diff`，嵌套子仓与 0-commit `unborn_head` 无基线工作区自动打开主工作区只读 **子仓 Diff**（`subrepo-diff`）面板）；
     - **2 层直派聚合卡边界与主会话联动**：对于无 L1 负责人的纯并列 Worker 聚合卡，整卡保持隐藏「进入会话」与「退回补证」；若存在 `parentAgentId` 的待决策卡，暴露 **按建议执行 → 主会话**（`Adopt → Main`）与追问，直达父级 L0 主会话（跨仓自动取 `parentWorkspaceId`）并在发送成功后即时将事项由 `waiting_user` 切回 `working` 并移出全局待处理；无 `parentAgentId` 的聚合卡仍隐藏上述按钮。
     - **内联验收与底部纯文字操作行**：待验收卡支持内联 **确认验收 / 退回补证**（带 `resolutionToken` 防并发冲突校验）；底部无顶分隔线操作含 `进入会话`、`追问`/`收起`、`停止全部` → 3.5s `确认停止`（校验 `expectedTurns` 并回读确认）、`上移`/`下移`（手动排序）、`清提醒`、`确认验收`/`完结`、归档图标/`恢复`。
3. **只读「子仓 Diff」（`subrepo-diff`）兜底面板（`client/matter/subrepo-diff-panel.tsx` + `server/matter/diff-inspector.ts`）**
   - 注册于主工作区（`locations: ["workspace"]`，`SUBREPO_DIFF_PANEL_ID = "subrepo-diff"`），纯 React Native 原语 100% 跟随 `theme.colors.*` 与跨平台安全等宽字体；
   - 展示子仓相对路径/分支/文件数与 `unborn_head`/嵌套子仓提示，支持 **本批次文件 / 全部未提交** 范围切换、刷新保持当前选中文件、文件列表（桌面左右分栏，手机/窄屏 `compact` 纵向堆叠且文件列表固定 `maxHeight: 180, flexGrow: 0` 防 0px 塌陷）、`+`/`-`/`@@` 行高亮、大文件/字节截断提示、**打开原文件** 与 **宿主 Diff** 手动回退。
4. **时间线批次完成摘要卡（`completion-card.tsx`）**
   - 圆角 `11px` 卡片：全成功为浅绿底/绿边（`rgba(22,163,74,0.055)` / 深色 `0.09`），含异常为浅红底/红边（`rgba(220,38,38,0.055)` / 深色 `0.11`）。
   - 单子代理卡无 `batchHeader`、无 `treeRail`，默认展开摘要（`marginLeft: 6`）；多子代理批默认折叠全成功卡、自动展开含异常卡并展开首个异常行；头栏 `[成功/失败圆标] [本批 N 个子代理已全部完成 / 完成（F 个异常）] [纯等宽耗时] [看看板] │ [收起 ∧ / 展开 ∨]`（右侧不再重复 `m/n` 计数，与执行面板、看板卡及子行耗时格式统一）。
   - 行内：`[13px treeRail (trunk left:4, 1px + L-branch)] [✓/✕/■ SVG 图标] [可点击标题(手机 2 行)] [Box 模型(手机折叠进 digest)] [耗时/异常/已停止] [重试(仅异常/停止)] [摘要/收起]`；展开后显示 `2px` 竖线缩进结论摘要；**已移除独立底栏 `看看板` 行**，改为置于多代理标题行 `chip` 与折叠按钮之间（单子代理卡内联在 `摘要/收起` 旁，`client/matter/completion-card.tsx`）。
   - **实时交付证据条与内联验收**：展示服务端按波次收敛的权威 `evidence`（`verificationStatus` / `testSummary` / 去重 `changedFiles` / `returnedCount`），支持点击文件芯片（`boardResolveFileRpc`）与 **查看 Diff**（`boardInspectDiffRpc`），并在符合条件时提供内联 **确认验收 / 退回补证**（由零 UI `AcceptDeliverableRpcSlot` 平级挂载、带 `resolutionToken` 防并发冲突校验；纯并列 Worker 聚合卡不暴露卡片级验收/退回）。

---

### 模块 5：左侧极光工作区状态侧栏、插件设置页 & HTML 交互可视化卡片

> 源码：`client/status/sidebar-view.tsx`、`client/status/workspace-badge.tsx`、`client/settings.tsx`、`client/matter/settings-section.tsx`、`client/visual/card.tsx`（详参 `modules/01-status-sidebar-settings.spec.md` 与 `modules/04-board-completion-visual.spec.md`）

1. **左侧极光工作区状态侧栏**
   - 回归纯粹的工作区列表（顶部不再堆积全局收件箱卡片，仅对当前在线主机维护 1 条轻量 `GlobalInboxDriver` 订阅驱动工作区行级实时信号与原生工作区徽标）；顶栏标题为 `工作区`（非 `极光工作区`），右侧依次为 `settings`（双横滑块显示设置）与 `switchView`（一键切回原生侧栏）；支持置顶分区（`已置顶 · N`）+ 按项目/主机/状态/无分组（每组默认展示前 7 项 + `再显示 N 个`）；默认显示字段 `branch: false, diffStat: false`（`shared/sidebar-display-settings.ts:15`）。
   - 每条工作区卡片使用 `CometCardFrame`，四态半透明柔底 + 24 层极光丝光；选中态为纯白/深板岩对称抬升 + 柔蓝紫框 + 左侧 `2.5px` `selectedBar`（`borderRadius: 999`）；卡片标题 `12.5px / 17px`，活跃/选中 `500`、空闲 `400`（不加粗）；分组头采用宿主彩色首字母方块 `ProjectIcon`（`9px / 600`）；零抖动右侧槽位（`waiting`/`heartbeat`、桌面 hover `时间切换归档`、常显 `more`）；相对时间为中文 `刚刚 / N 分钟 / N 小时 / N 天`；9 类元数据行含主机、分支、PR、服务（`N 个服务`）、CI、标签（上限 3 枚、无 `tag` 图标）、旁聊活态提示（`旁聊出错`，侧栏用 `xCircle`、原生徽章用 `alert`）、Git Diff 统计（Unicode 减号 `−` `U+2212`）。
   - 含 4 个原生弹窗：工作区显示设置弹窗（顶部内嵌 **信息密度预设**：`紧凑 / 标准 / 完整` + `已自定义` 徽标 + `恢复默认`，13 个低频卡片字段收进默认折叠的 **自定义卡片字段** 抽屉）、工作区操作表、重命名弹窗、归档风险确认弹窗。
2. **完整插件设置页（`settings.tsx` + `settings-section.tsx`）**
   - 首屏收敛为 **7 项核心控件** + **1 个默认折叠「高级编排（并发与角色模型）」抽屉**（3 套配置存储：`preferences` v2、`sidebar_display` v2、`matter-orchestration` v3，兼容 v1.2 老配置无错平滑迁移）：
     1. 功能模块 4 项开关：`enableCompanion`（主线分叉旁聊，`/side`）、独立保留的 `enableSelectionBar`（划词引用栏与移动端快捷引用）、主机单真源 `enableVisualReplies`（对话内可视化卡片）、已并入活跃子智能体树的 `enableMatterBoard`（任务看板与子智能体协作）；
     2. **主会话高密精排** 2 项控件：总开关 `chatTypographyEnabled` + 紧凑度三档 `超密 / 高效（推荐）/ 均衡`；
     3. 主机编排 1 项核心开关：`enableOrchestration`（动态 1/2/3 层智能分流，关闭时下方抽屉置灰 `opacity: 0.45`）；
     4. 默认折叠的 **高级编排（并发与角色模型）** 抽屉：收起态展示当前 L1/L2 并发与模型摘要，首次展开才懒加载主机 Provider/模型列表（初始展示 8 项可展开），内置 L1/L2 默认模型、权限模式、思考档位以及独立的 `maxL1Concurrency` / `maxL2Concurrency`（默认 `0`「不限」，支持 `[0,2,4,6,8]` 预设与 `0–50` 输入）。
   - 服务端代理工具同步由 5 个收敛为 **3 个**（`render_visual`、`matter_update` 含 `clearAttention: true`、`matter_spawn_agent` 超限直出实时并发上限），并配 4 类智能原生通知（**审批 / 异常 / 决策 / 待验收**）。
3. **HTML 交互可视化卡片（`visual/card.tsx`）**
   - `borderRadius: 10` 全宽卡片；由 `render_visual`（单源完整保留 11 个 `--paseo-*` 主题变量，L2 Worker 默认不挂载）、`/visual` 或 `/visual-demo` 触发，开关真源位于主机 `matter-orchestration.enableVisualReplies`；头栏 `[visual 图标] [标题 + 副标题] [全屏 / Web 复制与导出（非 Web 切源码图标）] │ [收起/展开]`；内嵌主题自适应 `--paseo-*` 沙箱 iframe（复用 `isDarkTheme` 并防向上滚轮劫持聊天历史）；内容超高/超宽时底部显示 `overflowBar` 条；遇到 `load`/`script`/`csp` 异常时报错条提供「查看源码」（跨端等宽可选中 `Modal`）与「一键修复」（带防重态及原卡稳定 `id` 回传当前会话原地覆写重绘）；宿主不支持 `HtmlFrame` 时降级区仍保留「查看源码」入口。
