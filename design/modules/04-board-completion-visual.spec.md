# 模块 4：任务看板胶囊、右侧任务看板抽屉、批次完成摘要卡与 HTML 可视化卡片

> **基线来源**：`work/paseo-prism` 分支 `main` · `v1.3.1`（commit `8c4c984`，2026-12-30 同步校准）。100% 忠实于当前实现，不含未上线提案；所有图标均采用 `shared/icons.ts` 统一 `16×16 / 1.35px` 线性 SVG（零 emoji）。
> **高保真交互稿**：同目录 `04-board-completion-visual.html`（单文件零外链、零 Emoji，兼容独立打开与 `about:srcdoc` 无 `allow-same-origin` 沙箱嵌入，支持 `<html data-embedded="true">`、`?embed=1`、`window.self !== window.top` 识别、完整响应 `postMessage("prism-baseline-sync")` 的 `theme / device / effect / annotate / embedded` 字段、页面隐藏暂停 `data-paseo-comet-paused="true"`，并保证 `960px–1150px` 嵌入预览零横向溢出）。

---

## 4.0 源码映射清单

| 模块 | 核心源码 |
| --- | --- |
| 任务看板 v2.1 & 顶栏全局待处理 | `client/matter/board-panel.tsx`、`client/matter/global-inbox-panel.tsx`、`server/matter/global-inbox.ts`、`server/matter/board-engine.ts` |
| 只读「子仓 Diff」兜底面板 & 文件路径解析 | `client/matter/subrepo-diff-panel.tsx`、`client/matter/open-agent.ts`、`server/matter/diff-inspector.ts` |
| 批次完成摘要卡 & 交付证据条 | `client/matter/completion-card.tsx`、`server/matter/completion-batches.ts`、`server/matter/deliverable-evidence.ts`、`shared/matter-domain.ts` |
| HTML 交互可视化卡片 | `client/visual/card.tsx`、`client/visual/theme-doc.ts`、`client/visual/demo.ts` |

| 子模块 | 权威源码路径 | 核心职责 |
| --- | --- | --- |
| 统一图标与流光基元 | `shared/icons.ts`、`client/icons.ts`、`client/status/comet-border.tsx`、`client/host-compat/overlay-host.ts`、`client/ui-kit.tsx` | `16×16 / 1.35px` 线性 SVG 图标、`statusSurfaceColors` 四态表面色、`CometCardFrame` 24 层 SVG 极光流光、`CompactButton` |
| 任务看板胶囊 | `client/matter/pill.tsx`、`client/matter/model.ts`、`client/status/status-pill.tsx`、`client/matter/messages.ts` | 7 级优先级状态合成、桌面/手机短名适配、不透明预混色胶囊与 24 层流光边框 |
| 右侧任务看板抽屉 | `client/matter/board-panel.tsx`、`client/matter/model.ts`、`client/matter/done-filter.ts`、`client/matter/sort-order.ts`、`client/matter/execution-panel-elements.tsx`、`client/matter/execution-panel-model.ts`、`shared/matter-state.ts` | 断连横幅、顶部 3 枚筛选轻量选单 chip、搜索栏、4 种特殊态、5 组折叠分区、全形态卡片（含并列 Worker 提示）与内联审批/决策/追问 |
| 时间线批次完成摘要卡 | `client/matter/completion-card.tsx`、`client/matter/execution-panel-elements.tsx`、`shared/matter-timing.ts` | 实时防抖守卫、单/多子代理完成卡、树线几何、异常重试、摘要折叠与跳转看板 |
| HTML 交互可视化卡片 | `client/visual/card.tsx`、`client/visual/demo.ts`、`client/visual/messages.ts`、`client/visual/theme-doc.ts` | 头部工具栏、主题自适应沙箱、自动缩高/防裁切、超高/超宽底栏与全屏 Modal |

---

## 4.1 任务看板胶囊（`MatterBoardComposerPill`）

> 源码：`client/matter/pill.tsx:1-176`、`client/matter/model.ts:46-139`、`client/status/status-pill.tsx:1-421`、`client/host-compat/overlay-host.ts:351-362`

### 4.1.1 挂载边界与实时计数融合
- **显隐条件**（`pill.tsx:159-176`）：仅在 `preferences.enableMatterBoard === true` 且当前会话角色可见（非旁聊 `sideChatSource`、非评审代理 `isReviewAgent`、非原生子代理 `isNativeSubagent`）时显示。
- **隐藏宿主原生胶囊**：在 Web 端且显示看板胶囊时调用 `acquireHideNativeSubagentPillOnWeb()`，避免输入栏出现重复的子代理入口。
- **点击动作**（`pill.tsx:117-129`）：打开右侧 Explorer 中的 `matter-board` 面板（`wsLayout.open({ panelId: MATTER_PANEL_ID }, { placement: { type: "explorer" } })` 并 `wsLayout.explorer.show()`）。
- **零延迟信号融合**（`pill.tsx:26-85`、`model.ts:46-139`）：`countBoardAgents` 按 `card.status === "working" || card.hasRunningDescendant`（`pill.tsx:31`）与客户端 `useAgents()` 实时群组信号按 7 级 rank（`idle: 0 < unread: 1 < review: 2 < running: 3 < error: 4 < decision: 5 < permission: 6`）逐卡片取更高优先级，并在 `formatMatterPillPresentation` 中对每一级取 `Math.max(snapCount, liveCount)`，实现 `<10ms` 即时响应。

### 4.1.2 全部 7 级优先级与桌面/手机文案对照

- 桌面端（`layout.platform === "web"`，`compact = false`）基础名：`任务看板`（`en: Task Board`）
- 移动端（`layout.platform !== "web"`，`compact = true`）短名：`看板`（`en: Board`）
- 固定图标：`companionIcons.kanban`（`14px`）

| 优先级 | 触发信号 | `tone`（映射 `LiveStatusKey`） | 桌面端文案（`zh-CN` / `en`） | 手机端短名（`compact: true`） | 边框与动效 |
| --- | --- | --- | --- | --- | --- |
| **1（最高）** | `approvalCount > 0` | `permission`（琥珀） | `任务看板 · N 待审批`<br>`Task Board · N approval(s)` | `看板 · N 待审批`<br>`Board · N approval(s)` | `1.25px` 实线琥珀框 |
| **2** | `decisionCount > 0` | `permission`（琥珀） | `任务看板 · N 待决策`<br>`Task Board · N decision(s)` | `看板 · N 待决策`<br>`Board · N decision(s)` | `1.25px` 实线琥珀框 |
| **3** | `errorCount > 0` | `error`（红） | `任务看板 · N 出错`<br>`Task Board · N error(s)` | `看板 · N 出错`<br>`Board · N error(s)` | `1.25px` 实线红框 |
| **4** | `workingCount > 0` | `running`（蓝紫） | `任务看板 · N 运行中`<br>`Task Board · N running` | **`看板 · N`**（注意 `model.ts:95-97` 使用 `counted` 省去“运行中”）<br>`Board · N` | `1px` 透明框 + **24 层 SVG 极光流光**（`rx=16, lenPct=52, durSec=2.8, insetPx=0`）或呼吸动效 |
| **5** | `reviewCount > 0` | `unread`（翠绿） | `任务看板 · N 待验收`<br>`Task Board · N review` | `看板 · N 待验收`<br>`Board · N review` | `1.25px` 实线翠绿框 |
| **6** | `unreadCount > 0` | `unread`（翠绿） | `任务看板 · N 新回复`<br>`Task Board · N new` | `看板 · N 新回复`<br>`Board · N new` | `1.25px` 实线翠绿框 |
| **7（兜底）** | 以上全为 `0` | `idle`（中性灰） | `N > 0`: `任务看板 · N`<br>`N = 0`: `任务看板` | `N > 0`: `看板 · N`<br>`N = 0`: `看板` | `1px` 边框，`surface1` 底色 |

### 4.1.3 `StatusComposerPill` 视觉与表面参数（`status-pill.tsx:36-245, 278-421`）
- **尺寸**：`minHeight: 32px`、`maxWidth: 260px`、`borderRadius: 16px`；图标容器 `14×14px`。
- **内边距与间距**（Web）：
  - `idle`：`padding: 0 12px`，`gap: 6px`，`borderWidth: 1px`，字重 `400`。
  - `running`：`padding: 0 11px 0 10px`，`gap: 5px`，`borderWidth: 1px`（流光态 `border-color: transparent`），字重 `500`。
  - `permission` / `unread` / `error`：`padding: 0 11px 0 10px`，`gap: 5px`，`borderWidth: 1.25px`，字重 `500`。
- **不透明预混底色**（`blendOverSurface(surface0, R, G, B, alpha)`，防文字透底；hover 或 `aria-expanded="true"` 时加深底色与边框色，`140ms ease`）：
  - **Light（`surface0 = #ffffff`）**：`running` `#eff4fe` / hover `#e0e9fc`；`permission` `#fcf2e8` / hover `#f9e9d7`；`unread` `#eaf7ef` / hover `#dcf1e4`；`error` `#fcecec` / hover `#fadede`。
  - **Dark（`surface0 = #14151a`）**：`running` `#182834` / hover `#243349`；`permission` `#342818` / hover `#463317`；`unread` `#162c23` / hover `#173828`；`error` `#342226` / hover `#46292d`。
- **呼吸态约束**（`status-pill.tsx:209-225`、`overlay-host.ts:352`）：`effectMode === "breathe"` 时胶囊本身直接运行 `paseoCompanionBreathe` / `paseoCompanionBreatheDark`（`2.1s ease-in-out infinite`），**不注入额外 `data-pc-breathe` 叠加层**，避免出现双层边框。
- **移动端 Native 差异**（`status-pill.tsx:339-388`、`comet-border.tsx:554-573`）：使用独立 `Pressable`（`paddingHorizontal: 10, paddingVertical: 4`，`gap: idle 5px / active 4.5px`，保留 `1px` `palette.border`），运行态统一挂载 `RunningCometOverlay`（`rx: 16, lenPct: 52, durSec: 2.8, insetPx: -0.5`，其中 `breathe` 渲染 `1px` 空心呼吸环）；Web 端非呼吸运行态在默认及 hover 下均保持 `border-color: transparent`（`status-pill.tsx:209-217`）。

---

## 4.2 右侧任务看板 v2.1 抽屉（`MatterBoardPanel` + `GlobalInboxPanel`）

> 源码：`client/matter/board-panel.tsx`、`client/matter/global-inbox-panel.tsx`、`client/matter/done-filter.ts`、`client/matter/sort-order.ts`、`client/matter/messages.ts`

面板根容器：`styles.root`（`flex: 1, minHeight: 0, backgroundColor: surface0`，`testID="paseo-matter-board-panel"`）。

### 4.2.0 顶栏范围切换器与全局待处理视图（`v1.3.1` 新增）
- **顶栏紧凑两档切换器**：位于右侧任务看板最顶部，提供 **当前工作区（`boardScopeCurrentWorkspace`）** 与 **全局待处理（`boardScopeGlobalInbox`）** 两档切换，右侧附实时全局待处理数量徽章；状态与看板共享单一实时快照订阅，零僵尸残留。
- **全局待处理视图（`client/matter/global-inbox-panel.tsx`）**：
  - 仅订阅当前在线主机（带 `itemId` 兜底去重，杜绝多在线 Host 2→4 重复），并通过 Paseo 原生 `WorkspaceRef` 与 `useWorkspaces()` 解析真实工作区名（避免暴露裸 `wks_...` 内部 ID）。
  - 严格按 `审批 > 异常 > 待决策 > 待验收`（`approval > error > decision > review`）优先级排序，集中处理跨工作区（含从未打开的后台仓库）待办：
    - `approval`：一键 **允许 / 拒绝**（统一单写源 RPC `boardRespondPermissionRpc`）与 **前往**；
    - `decision`：一键 **采纳**（3 层）或 **按建议执行 → 主会话**（2 层有 `parentAgentId` 时直达父级 L0 主会话并自动取 `targetWorkspaceId`，发送后服务端即时 `waiting_user → working` 并移出待处理；无 `parentAgentId` 隐藏按钮）；
    - `error`：展示报错摘要与 **前往**；
    - `review`：展示按波次收敛的交付证据（验证状态、变更文件数）与 **确认验收**、轻量 **归档**（`boardArchiveMatterRpc`，不发多余会话指令，随时可在已归档恢复）及 **前往查看**。
  - 空态展示友好引导卡（`暂无全局待处理事项`）。

### 4.2.1 断连缓存横幅（`board-panel.tsx:899-904`）
- **触发条件**：已有缓存快照且连接或拉取异常（`snapshot && (connectionStatus === "error" || boardStatus === "error")`）。
- **布局**：`styles.banner`（`flexDirection: row, paddingHorizontal: 10, gap: 8, alignItems: center`，透明底色、无下边框、无垂直 padding），左侧 `12px / lineHeight 17` 警示色文案（`statusWarning`）：`连接中断，当前显示缓存的任务。`（`en: Disconnected. Showing cached tasks.`），右侧 `Action` 按钮：`重新同步`（`theme.colors.accent`）。
- **交互约束**：断连态下 `connected === false`，顶部主线/排序 chip 及卡片内所有变更操作均置灰禁用，时间筛选 chip、缓存列表浏览与本地搜索保持可用。

### 4.2.2 顶部工具栏（`board-panel.tsx:905-1002`）
- **容器**：`paddingHorizontal: 10, paddingVertical: 7, gap: 6, flexWrap: wrap`，底部 `hairline` 边框。
- **左侧 `headerLeft`**（`gap: 6`）：
  1. 图标：`companionIcons.kanban`（`size: 13`, `foregroundMuted`）
  2. 标题：`headingStyle`（`14px / 600`），`visibleCount > 0` 显示 `任务 · N`，否则（含无快照的加载/错误态）显示 `任务`
  3. 运行中蓝胶囊（仅 `runningCount > 0` 显示）：`padding: 1.5px 6px, borderRadius: 999, borderWidth: hairline`，文案 `N 运行中`（`10.5px / 600, lineHeight: 14`），色值：
     - Light：底 `rgba(37, 99, 235, 0.09)` / 框 `rgba(37, 99, 235, 0.28)` / 字 `#2563eb`
     - Dark：底 `rgba(59, 130, 246, 0.16)` / 框 `rgba(96, 165, 250, 0.36)` / 字 `#60a5fa`
- **右侧 `headerRight` 3 枚轻量选单 chip + 内联选单条**（`styles.chipBtn`：`minHeight/minWidth: agentRowHeight (桌面 32px / 手机 44px), paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6, borderWidth: hairline, gap: 3`，右侧配 `10px` `chevronDown/chevronUp` 指示展开态）：
  - 点击任意 chip 在 `.header` 正下方展开纯 React Native 内联选单条 `styles.filterMenuPanel`（`testID="matter-filter-menu-root|sort|time"`，无裸 Web DOM API，兼容 Web 与移动端）；包含标题（`主线视角` / `排序方式` / `时间范围`）、收起按钮及可换行选项胶囊 `filterOptionPill`（桌面 `minHeight: 26`、移动 `minHeight: 34`）。点选任意选项或再次点击同 chip 立即收起。
  1. **主线视角 chip**（`testID="matter-filter-chip-root"`，仅 `snapshot` 存在时显示，`maxWidth: 100`，`accessibilityLabel="切换主线视角"`）：展开后由 `buildRootFilterOptions` 列出 `auto`（`自动主线`）、所有 `rootCandidates` 标题及 `all_top_level`（`全部主线`）；展开或非 `auto` 时高亮蓝色 chip。
  2. **排序方式 chip**（`testID="matter-filter-chip-sort"`，`accessibilityLabel="选择事项排序方式"`）：展开后由 `buildSortFilterOptions` 列出 `default`（`优先级`）、`created`（`按时间`）、`manual`（`手动`）；展开或非 `default` 时高亮蓝色 chip，切至 `手动` 后卡片底部自动出现 `上移` / `下移` 按钮。
  3. **时间筛选 chip**（`testID="matter-filter-chip-time"`，`accessibilityLabel="选择时间筛选范围"`，断连时仍可点）：展开后由 `buildTimeFilterOptions` 列出 `BOARD_TIME_PRESET_ORDER` 5 项预设（`all 全部`、`today 今日`、`1d 过去 24 小时`、`7d 近7天`、`30d 近30天`）；展开或非 `all` 时高亮蓝色 chip。
     - **过滤作用域**：仅过滤 `done`（已完结）分组，使用 `completedAt → lastActivityAt → createdAt` 锚点。
     - **扩展能力说明**（`done-filter.ts:7, 159-215, 255-279`）：底层 `MatterTimeRangePreset` 同时定义了 `"custom"`（支持按天数 `近N天` 或 `YYYY-MM-DD` 起止日期 `日期` / `自定义` 及 4 类校验错误 `invalidDays / invalidStart / invalidEnd / invalidRange`），但当前面板顶栏选单仅呈现前 5 项预设，无自定义天数字段输入栏。

### 4.2.3 搜索栏（`board-panel.tsx:1005-1051`）
| 维度 | 桌面紧凑态（`platform === "web" && !compact`） | 手机/触控态（`compact` 或原生） |
| --- | --- | --- |
| 外行边距 `searchRow` | `padding: 6px 10px 3px` | `padding: 8px 10px 4px` |
| 壳体 `searchShell` | `minHeight: 30px, borderRadius: 8px, padding: 0 4px 0 9px` | `minHeight: 44px, borderRadius: 10px, padding: 0 6px 0 10px` |
| 搜索图标 `search` | `12px` | `13px` |
| 输入框 `searchInput` | `minHeight: 28px, fontSize: 12px, paddingVertical: 4px` | `minHeight: 44px, fontSize: 13px, paddingVertical: 6px` |
| 清除按钮 `close` (`×`) | `24×24px, borderRadius: 12px`（仅 `query.length > 0` 显示） | `44×44px, borderRadius: 14px` |

- 占位符：`搜索事项、阶段或子智能体…`（`en: Search tasks, stages, or subagents…`）
- 匹配规则（`board-panel.tsx:180-189` + `done-filter.ts:226-240`）：按空白拆多 token、大小写不敏感 `AND` 匹配事项标题、所有子代理标题、摘要、阶段及 `needsUserReason`；按 `Escape` 一键清空；搜索词非空时自动强制展开 `archived` 分组且禁用折叠。

### 4.2.4 特殊空/加载/错误态（`board-panel.tsx:1053-1135`）

| 状态 | 触发条件 | 视觉结构与文案 |
| --- | --- | --- |
| **错误态** | `boardStatus === "error" && !snapshot` | 居中 `emptyCard`（`maxWidth: 320, borderRadius: 12, padding: 18, surface1 + hairline border`）：`alert` 图标（`20px, statusDanger`）+ `事项看板暂不可用`（`13px/600`）+ 离线/超时原因文案 + 蓝色 `重新同步` 按钮（`resetFilterBtn`, `borderRadius: 8`） |
| **加载中** | `!snapshot` | 居中 `ActivityIndicator (small, accent)` + `正在同步工作区事项树…`（`12px muted`） |
| **空态卡片** | `!hasAnyMatters` | 居中 `emptyCard`：`kanban` 图标（`20px, muted`）+ `暂无子智能体事项`（`13px/600`）+ `主会话派发子智能体后会自动归集到这里（旁聊已自动隔离）。` |
| **无匹配态** | `!hasVisibleCards` | 居中 `当前筛选条件下没有匹配的事项` + 当 `hasActiveFilter` 为真时显示蓝色 `清空筛选条件` 按钮（重置搜索词与时间预设为 `all`） |

### 4.2.5 5 个折叠分组（`board-panel.tsx:1141-1166`、`model.ts:533-579`、`messages.ts:375-377, 457-458`）
`partitionBoardMattersV21` 严格按以下互斥顺序分桶（卡片只落入命中的第一组），滚动区 `padding: 6px 10px 16px, gap: 10`，组内 `gap: 7`：

| 顺序 | 分组 Key | 判定条件 | 分组标题（`zh-CN` / `en`） | 默认展开态 |
| --- | --- | --- | --- | --- |
| 1 | `actionRequired` | 未归档且 `approval`/`decision`/`waiting_user`/`error`/`hasLiveError` | `待处理 (N)` / `Action required (N)` | 展开 |
| 2 | `active` | 未归档且 `status === "working" \|\| hasRunningDescendant` | `进行中 N` / `Active N` | 展开 |
| 3 | `review` | 未归档且 `status === "review" \|\| acceptance?.readyForAcceptance` | `待验收 (N)` / `Ready to review (N)` | 展开 |
| 4 | `done` | 其余未归档卡片（叠加时间筛选器） | `已完结 N` / `Done N` | 展开 |
| 5 | `archived` | `card.archived === true` | `已归档 N` / `Archived N` | **默认折叠**（有搜索词时自动展开） |

> 注：分组头为 `sectionHeader`（`minHeight: agentRowHeight, gap: 4`），左侧 `chevronRight / chevronDown (12px, muted)` + `12px / 600` 标题。注意 `待处理 (N)`、`待验收 (N)` 带圆括号，`进行中 N`、`已完结 N`、`已归档 N` 不带圆括号（忠实于 `messages.ts` 原文）。

### 4.2.6 事项卡片解剖（`MatterBoardCardView`，`board-panel.tsx:297-568`）

1. **外框 `CometCardFrame`（`board-panel.tsx:338-344, 396-399`）**
   - 参数：`rx = 10`、`borderWidth = 1.5`、`lenPct = 44`、`durSec = 3.3`、`insetPx = -0.75`。
   - **流光激活**（`comet-border.tsx:663-666`）：`active = liveStatus === "running" && connected` 时渲染 24 层 SVG 极光流光；仅 Web 非呼吸态（`active && platform === "web" && effectMode !== "breathe"`）将底层 `1.5px` 外框置为 `transparent`，移动端及 `breathe` 模式保留底层 `surface.borderColor`。
   - **底色策略**：`cardNeedsCometOrTint(card)` 为真（`actionRequired` 或 `working`/`hasRunningDescendant`）时采用 `statusSurfaceColors` 柔和四态浅底与边框；否则（`review`/`done`/`archived`）采用中性表面——未归档 `surface0`、已归档 `surface1`，选中时边框变 `accent`。
   - **选中态**（`comet-border.tsx:180-189, 646-653`）：`selected = activeFocusedAgentId 命中主会话或任一子代理`，渲染左侧 `2.5px` 竖条（`left: 2.5, top: 7, bottom: 7, borderRadius: 999, backgroundColor: colors.marks[tone]`），且**所有状态卡片**（`running`/`permission`/`error`/中性）选中时均叠加阴影与选中边框色（`running` 选中边框在非流光态下切为 `borderSelected`）。
   - **内边距**：`styles.cardInner`（`paddingHorizontal: 11, paddingVertical: 6, gap: 4`）。
2. **卡片顶行：复用 `SectionHeader`（`board-panel.tsx:400-409`、`execution-panel-elements.tsx:53-77, 279-286`）**
   - 桌面与手机均不向 `SectionHeader` 传入 `compact`，外行恒为 `gap: 9px, minHeight: 30px`；右侧 `Action`（`展开`/`收起`）不传 `dense`，桌面与手机统一 `minHeight: 44px, minWidth: 44px, fontSize: 11px, fontWeight: 500`。
   - 结构：`[状态胶囊 badge (minWidth: 72, padding: 2px 5px, radius: 6, marks[tone]+"1a", 10.5px/600)]` + `[标题 11.5px/600]` + `[右侧计时列：未结算时为 CardElapsedTimer (11px monospace, minWidth: 48px，空串返回 null)，已结算时为 settledWallDuration (styles.detail 11.5px / lineHeight 17px, tabular-nums, muted)]` + `[展开 / 收起]`。
   - 胶囊文案映射（`model.ts:194-210`）：`已归档` / `待审批` / `待决策` / `出错` / `进行中` / `待验收` / `已完结`。
3. **摘要与目的行（`board-panel.tsx:410-418`）**
   - 整行可点跳主会话（`minHeight: agentRowHeight`）。
   - 收起态 `numberOfLines={1}`、展开态 `numberOfLines={4}`（`11.5px / lineHeight 17, muted`）。
   - 展开态且同时存在 `summary` 与不同于卡片标题的 `purposeLine` 时，额外渲染最多 2 行 `purposeLine`（`colors.text`）。
4. **领域统计元数据 `domainMeta`（`board-panel.tsx:419-423`、`model.ts:507-522`）**
   - `10.5px / lineHeight 15, tabular-nums, muted`，`numberOfLines={1}` 单行省略。
   - 有批次或结果时：`N 代理 · M 批 · K 结果`（`en: N agents · M batches · K results`）；否则当 `executorCount > 1` 时：`N 代理`（`en: N agents`）。
5. **后台任务提示（`board-panel.tsx:424-426`）**
   - 当主会话非运行但 `backgroundWork.count > 0` 且已有摘要/目的行时，渲染 `colors.running` 的 `仍有后台任务在运行。`。
6. **收起态进度条 `Segments`（`board-panel.tsx:427`）**
   - `!expanded` 时渲染 `2px` 高分段条（有子代理按各行 `tone` 分段，否则按卡片主 `tone` 单段）。
7. **展开态内嵌子任务与子代理树（`board-panel.tsx:428-448`）**
   - 有子任务时渲染 `LiveTaskList`（`expanded=true`，`24px` 行高，`12.5×12.5px radius 3` 方块，超 8 条滚动）。
   - 有子代理时渲染计数行：`子代理 done/total` + 条件后缀 `· 待审批 N` 或 `· N 运行中`。
   - 渲染 `visibleTreeRows(rows, expanded)`：展开时显示完整 L1/L2 分支树；**收起态仍会透出全部 `tone === "permission"` 的待审批子代理行**！
   - **派发时间正序统一（`v1.3.1`）**：`server/matter/board-engine.ts` 对 `members`（派生 `subagents` / `batchMembers`）统一按 `createdAt` 升序排列（同时间戳按 `agentId.localeCompare` 兜底），早派在上、后波次向下追加，与底部活卡片排序 100% 对齐。
   - **五色去噪与 5 互斥分区（`v1.3.1`）**：仅「待处理」与「进行中」卡片启用强调背景或流光边框；「待验收」「已完结」「已归档」采用低噪表面；`buildMatterAcceptanceSummary` 与 `partitionBoardMattersV21` 严格确保 `done` 事项绝不设 `readyForAcceptance: true` 或混入「待验收」。
   - **关键差异（`board-panel.tsx:116-140, 438-444, 878, 1181`、`execution-panel-elements.tsx:107-113, 156-201, 250-253, 299-303`）**：
     - 看板调用 `LiveBoardAgentRow` 向 `AgentRow` **显式传入 `status={true}`**，每条子代理行都在计时器左侧显示语义状态字（`运行中` / `待审批` / **`出错`** / `已停止` / `已完成`，其中失败态走 `messages.ts:299` `t("error") = "出错"`，区别于完成摘要卡的 `t("failed") = "异常"`）；同时复用 `execution-panel-elements.tsx` 的 `runningRowBg`（`marks.running + "0f"`，圆角 `5px`）柔和浅蓝行底与 `EXECUTION_MOTION_TOKENS`（`1700ms` 任务呼吸 / `3420ms` 眨眼）。
   - **纯并列 Worker 聚合卡边界与 2 层主会话决策联动（`v1.3.1`）**：对于无 L1 负责人的纯并列 Worker 聚合卡，整卡保持隐藏「进入会话」与「退回补证」，并在摘要/元信息下方展示轻量提示条；若存在 `parentAgentId` 且处于待决策态，通过 `resolveCardFollowUpTarget(card)` 放行 **按建议执行 → 主会话**（`Adopt → Main`）与追问，目标工作区自动取 `card.parentWorkspaceId || workspaceId`（兼容跨仓 L0），发送成功后服务端 `store.markMatterAdopted` 即时切回 `working` 并双向推流刷新工作区看板与全局待处理；无 `parentAgentId` 的聚合卡继续屏蔽。
   - **`MatterBoardCardView` `memo` 回调稳定化**：`ActiveMatterBoardPanel` 通过 `useRef` 缓存按 `agentId` 索引的稳定回调包（`cardHandlersRef` + `latestPanelRef` + `stableOpenAgentRef`），并在 `snapshot.matters` 变化时清理失效 `agentId`，避免搜索输入、选单开合或单卡追问草稿编辑时击穿 `React.memo` 引发全列表未变化卡片重渲染。
     - 抽屉内实测宽度 `< 470px`（`narrow = width < 470`，且 `MatterBoardCardView` 传入 `compact={desktopCompact}`）：因此 356px 抽屉内 `small = compact || narrow` 恒为 `true`。含模型/模式元数据时强制双行堆叠 `stacked = true`（首行 `24px` 标题+状态+计时器，次行 `.secondLine` 右对齐换行展示 `AgentMetadata(wrap=true)` 且 `paddingBottom: 6px`）；无元数据时行高 `44px`。
8. **内联 `Approval` 审批块（`board-panel.tsx:234-298, 434, 445`）**
   - 挂在对应待审批子代理行下方（或主会话审批位于列表上方）。
   - 样式：`marginLeft: 6, paddingHorizontal: 8, paddingTop: 5, borderLeftWidth: 2, borderLeftColor: colors.marks.permission`（无额外 `gap`）。
   - 内容：`11.5px` 琥珀色审批详情（绑定完整工具参数指纹时展示工具名+描述+参数，否则兜底 `等待你的权限审批`）+ 操作行：当单请求绑定通过且未提交时并排显示 **`允许`**（`colors.permission`）与 **`拒绝`**（统一走服务端单写源 RPC `boardRespondPermissionRpc`），并始终配 `进入会话`（`colors.running`）。
9. **非审批提醒跳转与 `decisionBox` 决策采纳框（`board-panel.tsx:449-488`）**
   - 若存在非权限类 `otherAttention`（如 `reported` 或 `error`），展示最多 2 行可点提示（推荐文案或 `直达处理 →`）。
   - 当 `attentionKind === "decision"` 且存在建议或回调时，渲染 `decisionBox`：`marginTop: 2, paddingLeft: 8, borderLeftWidth: 2, borderColor: colors.marks.permission, gap: 6`，内含 2 枚圆角描边按钮（`minHeight: 28, padding: 4px 9px, borderRadius: 7, borderWidth: 1, fontSize: 11.5, fontWeight: 600`）：
     - `采纳建议`（3 层）或 **`按建议执行 → 主会话`**（2 层有 `parentAgentId` 聚合卡；琥珀描边与字色 `colors.permission`，携带 `matterId` 与 `adoptRecommendation: true` 触发即时 `waiting_user → working`）
     - `追问` / `收起`（中性边框 `border` 与 `colors.text`，切换内联输入框；2 层路由主会话时占位符为 `向主会话追问或微调指令...`）
9b. **交付证据条与内联验收/退回补证（`v1.3.0` → `v1.3.1`）**
   - 当卡片存在 `evidence`（验证状态、测试摘要、变更文件列表、退回次数）时渲染紧凑交付证据条：验证状态标签按时间/波次收敛（`通过` / `失败` / `未验证`，后波全绿自动覆盖前波失败，同波并发仍严格一票否决）；点击变更文件芯片通过只读 `boardResolveFileRpc` 自动解析嵌套子仓并跳行打开 `paseo/file`；点击 **查看 Diff** 通过只读 `boardInspectDiffRpc` 智能路由（标准单仓直达原生 `paseo/diff`，嵌套子仓与 0-commit `unborn_head` 无基线工作区自动切入只读 **子仓 Diff** 面板）。
   - 待验收卡片提供内联 **确认验收 / 退回补证**（带 `resolutionToken` 防并发冲突校验，退回时展开理由输入行发回执行者；纯并列 Worker 聚合卡不暴露卡片级退回补证）。
10. **底部纯文字操作栏 `actions`（`board-panel.tsx:489-515`）**
    - 容器：`flexDirection: row, flexWrap: wrap, alignItems: center, columnGap: 12`。桌面复用 `PanelAction`（`minHeight: 44, minWidth: 44, fontSize: 11px, fontWeight: 500`）；移动端走 `board-panel.tsx:65-73` 独立 `touchAction`（`minHeight: 44, minWidth: 44`）且文本样式为 `styles.detail`（`11.5px / lineHeight 17px / fontWeight 400`）。归档图标按钮无障碍标签为 `归档事项：{{title}}`。

| 操作 | 文案（`zh-CN` / `en`） | 颜色 | 显示条件 |
| --- | --- | --- | --- |
| 打开主会话 | `进入会话` / `Open session` | `colors.running` | 始终显示 |
| 内联追问 | `追问` / `收起` | `colors.running` | `!card.archived && !isDecisionCard && !isPeerWorkerAggregateCard(card)`（决策卡已放进 `decisionBox`；纯并列 Worker 聚合卡无 L1 负责人，隐藏整卡追问以防误发给单个 Worker） |
| 停止事项 | `停止全部` → `确认停止` | `colors.error` | `!card.archived && (status === "working" \|\| hasRunningDescendant)`；首次点击进入 **3500ms 二次确认态** |
| 手动排序 | `上移` / `下移` | `colors.muted` | 仅 `sortMode === "manual"` 且非组内首/尾项 |
| 清除提醒 | `清提醒` / `Clear alert` | `colors.permission` | `!protectedCard && (attentions.length > 0 \|\| needsUser)` |
| 验收/完结 | `确认验收` / `完结` | `colors.done` | `!protectedCard && status !== "done"`（`isReviewReady` 显示 `确认验收`，否则 `完结`） |
| 归档/恢复 | 归档图标 `archive (14px)` / `恢复` | `colors.muted` / `colors.running` | 已归档显示 `恢复`；未归档且 `!protectedCard && status !== "waiting_user"` 显示归档图标按钮 |

11. **内联追问输入行 `quickPromptRow`（`board-panel.tsx:517-564`）**
    - 展开 `promptOpen` 时渲染于底部（`marginTop: 2, gap: 7`）：
      - 输入框：桌面 `minHeight: 30, radius: 8, padding: 4px 9px, fontSize: 12`；手机 `minHeight: 44, radius: 9, padding: 6px 10px, fontSize: 13`；底色 `surface0`、占位 `输入追问指令…`，支持 `Enter` 发送、`Escape` 收起。
      - 发送按钮：桌面 `30×30, radius: 8`；手机 `44×44, radius: 9`；图标 `companionIcons.send (13px)`；有草稿时为 `accent` 实底 + `borderWidth: 0` + `#ffffff` 图标，空草稿为 `surface2` 浅底 + `hairline` 描边 + `foregroundMuted` 图标（禁用，且保持 `opacity: 1` 不额外降透明）。

---

## 4.3 时间线批次完成摘要卡（`SubagentResultCard` / `BatchTreeCard`）

> 源码：`client/matter/completion-card.tsx:1-361`、`shared/matter-timing.ts:24-44`

### 4.3.1 防重渲染守卫与语义容器
- **实时防抖守卫**（`useLiveCompletionGuard`，`completion-card.tsx:66-99`）：对于非失败批次，若任一成员会话仍在运行、存在后台任务或待审批且未进入新轮次，完成卡返回 `null` 隐藏，避免与主会话底部活跃执行树同时出现。
- **外框样式**（`styles.batchCard`）：`borderRadius: 11px, borderWidth: 1px, overflow: hidden, marginVertical: 3px`。
- **双色主题表面**：
  - **全成功（浅绿）**：Light 底 `rgba(22, 163, 74, 0.055)` / 框 `rgba(22, 163, 74, 0.18)`；Dark 底 `rgba(34, 197, 94, 0.09)` / 框 `rgba(34, 197, 94, 0.24)`；强调色 `statusSuccess`。
  - **含异常（浅红，`entries.some(e => e.outcome === "failed")`）**：Light 底 `rgba(220, 38, 38, 0.055)` / 框 `rgba(220, 38, 38, 0.20)`；Dark 底 `rgba(248, 113, 113, 0.11)` / 框 `rgba(248, 113, 113, 0.28)`；强调色 `statusDanger`。
  - **树线颜色 `lineColor`**：Light `rgba(24, 24, 27, 0.13)`；Dark `rgba(255, 255, 255, 0.14)`。

### 4.3.2 单子代理卡 vs 多子代理批次卡对比

| 维度 | 单子代理卡（`entries.length === 1`） | 多子代理批次卡（`entries.length > 1`） |
| --- | --- | --- |
| 顶部 `batchHeader` | **不渲染** | 渲染（`minHeight: 34px` / 手机 `44px`，`paddingHorizontal: 11px, gap: 6px`）：`checkCircle`/`xCircle (14px)` + 标题 + 右侧 `chipBadge` + `chevronUp/Down (13px)` |
| 头部标题文案 | 无 | 桌面：`本批 N 个子代理已全部完成` / `本批 N 个子代理完成（F 个异常）`<br>手机（`compact`）：`本批 N 个子代理已完成` / `本批 F 个异常`（数量保留在标题，右侧仅展示纯等宽耗时 `3m12s`，与执行面板/看板卡格式统一） |
| 右侧 `chipBadge` | 无 | `padding: 1.5px 7px, borderRadius: 999, fontSize: 10.5px/600, tabular-nums`，显示 `ok/total · duration`（总墙钟时长由 `batchDurationMs` 跨成员并集计算） |
| 默认展开态 | 行列表始终显示；旧单条结构（`!data.entries?.length`）默认展开首行 `digest` | **全成功默认折叠**（`treeExpanded = false`）；**含异常默认展开**（`treeExpanded = true` 且默认展开首个异常行 `digest`） |
| 分隔线与树线 | 无顶部 hairline 分隔线、无 `treeRail`、`digest` 左边距 `6px` | 有顶部 hairline 分隔线、每行左侧带 `13px treeRail` 与 `trunk/branch` 树线、`digest` 左边距 `24px` |

### 4.3.3 成员行精确树线与桌面/手机差异（`completion-card.tsx:188-274, 298-361`）
- **树线几何**：
  - `trunk`（非末行 `idx < entries.length - 1`）：`position: absolute, left: 4px, top: 0, bottom: 0, width: 1px`（纵贯当前行及展开后的 `digest` 高度）。
  - `treeRail`（多条渲染）：`width: 13px, alignSelf: stretch, flexShrink: 0`。
  - `branch`：`position: absolute, left: 4px, top: 0, bottom: 50%, width: 9px, borderLeftWidth: 1px, borderBottomWidth: 1px, borderBottomLeftRadius: 4px`。
- **行内容顺序**（`styles.batchRow`：`minHeight: 30px, gap: 6px`）：
  1. **状态图标（`13px`）**：成功 `companionIcons.checkCircle`（`colors.done`）、异常 `companionIcons.xCircle`（`colors.error`）、已停止 `companionIcons.stop`（`colors.stopped`，对应 `turnOutcome === "canceled"`）。
  2. **可点标题 `titleLink`**：点击在主区打开该子代理会话；桌面 `12.5px / 500, 1 行`；手机 `11.5px / lineHeight 16, 2 行, minHeight 44px`；按下态变为 `colors.running`。
  3. **模型元数据 `AgentMetadata`**：
     - **桌面（`!compact`）**：位于行内（`Box 12px + 短模型名`）。
     - **手机（`compact`）**：从行内移除，折叠进展开后的 `digest` 底部（`styles.detailMeta`，`wrap=true`）。
  4. **状态/耗时标签 `batchRowMeta`**（`11px / 500, tabular-nums`）：异常显示 `异常`（红）、已停止显示 `已停止`（灰）、成功显示紧凑耗时（如 `42s`）或兜底 `已完成`（绿）。
  5. **重试按钮 `retryAction`**（仅 `failure || canceled` 时显示，`completion-card.tsx:219-236, 298-316`）：文字恒为 `重试`（`colors.running`），点击发送 `retryPrompt` 期间 `opacity: 0.68` 禁用，请求 `finally` 结束后恢复可点击（不切换为“已发送”）；所有按钮按下态 `:active` 统一 `opacity: 0.68`（`styles.pressed`）。
  6. **摘要展开钮 `summaryAction`**（`minWidth: 44px, minHeight: 30/44px, gap: 3px`）：`摘要 ▾`（`colors.muted`）/ `收起 ▴`（`rowAccent`），配 `11px` 箭头图标。
- **展开摘要块 `digest`**：`borderLeftWidth: 2px, borderLeftColor: rowAccent, paddingLeft: 9px, paddingRight: 5px, marginBottom: 7px, marginTop: 1px, gap: 3px`，文本 `12px / lineHeight 18`（桌面 `numberOfLines={2}`、手机 `numberOfLines={3}`；失败行用 `colors.error`，其余用 `colors.text`）。
- **「看看板」入口（线上 `cardFooter` → 设计稿优化）**：线上 `completion-card.tsx:254-262` 在底部单独占一行渲染右对齐 `看看板`；**设计稿已移除独立底栏行**，多子代理卡直接置于外层标题行 `batchHeader` 中（位于 `chipBadge` 与折叠箭头之间，独立按钮不触发折叠），单子代理卡直接内联在单行右侧 `摘要/收起` 旁（`en: Board`，`colors.running`），节省一整行高度。
- **交付证据条、智能 Diff 与零 UI 内联验收 Slot（`v1.3.0` → `v1.3.1`）**：
  - 完成卡顶部/展开区支持实时交付证据条：`summarizeDeliverableEvidence` 优先采信服务端按波次收敛的顶层权威 `data.evidence.verificationStatus` 与 `testSummary`（跨 `evidence`/`results`/`entries` 去重合并 `changedFiles` 与 `returnedCount`），杜绝早期失败波次反向覆写为红态；
  - 变更文件芯片与 **查看 Diff** 通过 React 19 合规 `ErrorBoundary` + `useLayoutEffect` Slot（`ResolveFileRpcSlot` / `InspectDiffRpcSlot`）接入 `boardResolveFileRpc` 与 `boardInspectDiffRpc`；
  - 内联 **确认验收 / 退回补证**（带 `resolutionToken` 校验；纯并列 Worker 聚合卡不暴露卡片级验收/退回）通过平级零 UI `<AcceptDeliverableRpcSlot>` 挂载，无 `PluginRpcProvider` 时 0 崩溃且保留本地交互状态。

---

## 4.3b 主工作区只读「子仓 Diff」（`subrepo-diff`）兜底面板（`v1.3.1` 新增）

> 源码：`client/matter/subrepo-diff-panel.tsx`、`client/matter/open-agent.ts`、`server/matter/diff-inspector.ts`、`index.client.tsx`

- **注册与触发路由**：注册为 `addWorkspacePanel({ id: "subrepo-diff", locations: ["workspace"], title: "子仓 Diff", icon: companionIcons.diff })`。由任务看板与完成卡的 **查看 Diff** 调用只读 `boardInspectDiffRpc`（`server/matter/diff-inspector.ts`）智能分流：
  - 标准有 commit 单仓 → 直接打开 Paseo 原生 `paseo/diff`（`host_native`），零侵入；
  - 嵌套子仓或 0-commit（`unborn_head`）无基线工作区 → 自动打开主工作区 `subrepo-diff` 只读兜底面板（`subrepo_fallback`），严格受 `execFile("git", ...)`（6s 超时、`GIT_TERMINAL_PROMPT=0`、`GIT_OPTIONAL_LOCKS=0`、`GIT_LITERAL_PATHSPECS=1`）与 `realpath` 越狱防线保护（上限 40 文件 / 单文件 20KB / 总计 140KB，跳过二进制与 >128KB 大文件）。
- **纯 RN 视觉与布局规范**：100% 跟随 `theme.colors.*` 与跨平台安全等宽字体 `MONOSPACE_FONT_FAMILY`；
  - 顶栏展示子仓相对路径/分支/文件计数、范围切换按钮（**本批次文件** / **全部未提交**）、**刷新**（`pickInitialFilePath` 优先保留当前选中文件防回弹）、**打开原文件** 与 **宿主 Diff** 手动回退；
  - 桌面宽屏采用左侧文件列表 + 右侧 Diff 内容分栏；手机/窄屏（`layout.compact`）自动纵向堆叠，文件列表固定 `fileListScrollCompact: { maxHeight: 180, flexGrow: 0 }` 彻底防止无固定高度下 `flex: 1` 塌陷为 `0px`；
  - Diff 正文支持 `+` / `-` / `@@` 语义高亮与截断提示横幅；未跟踪文本文件提供前 200 行只读预览。

---

## 4.4 HTML 交互可视化卡片（`VisualReplyCard`）

> 源码：`client/visual/card.tsx:1-320`、`client/visual/demo.ts:1-116`、`client/visual/messages.ts:1-78`、`client/visual/theme-doc.ts:1-406`、`client/ui-kit.tsx:1-98`

### 4.4.1 卡片外框与头部工具栏（`card.tsx:163-250, 271-302`）
- **外框 `styles.card`**：`width: 100%, borderWidth: hairline, borderColor: border, borderRadius: 10px, backgroundColor: surface1, overflow: hidden, marginVertical: 4px`。
- **头部 `styles.header`**：`flexDirection: row, alignItems: center, gap: 8px, padding: 7px 11px`，展开时底部 `hairline` 边框，收起时 `transparent`。
  - **左侧 `headerMain`**（点击整区切换展开/收起，`accessibilityLabel="折叠/展开「title」"`、`accessibilityState={{ expanded }}`）：`companionIcons.visual (15px, theme.colors.accent)` + 垂直 `titleBox (gap: 1px)` 含单行主标题（`14px/600`）+ 可选单行副标题（`12px muted`）。
  - **右侧按钮组**（均复用 `CompactButton`，桌面 `minHeight: 30px` / 手机 `44×44px`，`radius: 6px`，`14px` 图标）：
    1. **全屏放大**（仅 `canRenderFrame` 为真时显示，`companionIcons.expand`，`accessibilityLabel="放大查看可视化卡片"`）
    2. **复制 HTML 源码**（仅 `layout.platform === "web"`，`companionIcons.copy`，成功后提示 `已复制 HTML 到剪贴板。`）
    3. **导出独立 HTML 文件**（仅 `layout.platform === "web"`，`companionIcons.download`）
    4. **查看源码图标钮**（仅非 Web 原生端替代复制/导出显示，`testID="paseo-visual-source-btn"`，`companionIcons.note` `13px`，打开跨端 HTML 源码 Modal）
    5. **收起/展开文字按钮**（`styles.collapseBtn`，`padding: 4px, gap: 4px`）：`收起` / `展开`（`12px muted`）+ `chevronUp / chevronDown (14px, muted)`。
  - **深浅色判定统一**：`client/visual/card.tsx` 复用 `isDarkTheme(theme)`（来自 `client/status/comet-border.tsx`），不再使用 `/^#[0-5]/i` 十六进制前缀启发式。

### 4.4.2 主题自适应沙箱框体（`theme-doc.ts` + `card.tsx:28-115`）
- **容器 `styles.frameWrap`**：`backgroundColor: theme.colors.surface0, width: 100%, overflow: hidden`。
- **12 枚注入 CSS 变量**：`--paseo-bg`、`--paseo-surface`、`--paseo-surface-2`、`--paseo-text`、`--paseo-muted`、`--paseo-border`、`--paseo-accent`、`--paseo-accent-fg`、`--paseo-success`、`--paseo-warning`、`--paseo-danger` 及 `color-scheme: light | dark`。
- **工具与开关边界（`v1.3.0` → `v1.3.1`）**：`render_visual` 工具描述单源完整保留全部 11 个 `--paseo-*` 主题变量名（禁止缩写），保留 `/visual` 与 `/visual-demo`；开关单一真源位于主机 `matter-orchestration.enableVisualReplies`，关闭时服务端同步停注工具与提示词；L2 Worker 默认既不挂载 `render_visual` 也不注入可视化提示词。
- **无损主题热切换**：初始 HTML 仅构建一次，后续宿主浅/深色切换通过 `postMessage({ type: "paseo-theme", vars })` 更新 `:root` 变量，**不重载 iframe、保留卡片内部交互状态**。
- **自适应高度与宽度缩放**：
  - 沙箱内包裹 `[data-paseo-fit-box] > [data-paseo-fit-bounds] > [data-paseo-fit-stage]`；宽于视口时等比缩放（最低 `0.35`），否则 `1:1` 显示。
  - 上报 `paseo-visual-height`（桌面内联上限 `2800px`、手机 `2400px`，最小 `110px`，默认初高 `Math.min(data.height ?? 260, 680/420)`）及 `paseo-visual-overflow`。
  - 虚拟列表滚出卸载时通过 LRU `recentLayouts`（上限 64 条）记住高度与折叠状态防跳动。
- **内置标准 Demo（`demo.ts`）**：标题「结账链路 P99 延迟对比」、副标题「沙箱交互卡片 · 自动跟随 Paseo 浅/深色主题」，内含指标切换按钮组（`P99 延迟` / `报错率`）、3 条水平对比条（`旧版结账`、`新版结账`、`支付回调`）与 3 列汇总指标卡（`-60.4% 核心接口延迟降幅`、`0.01% 并发冲突报错率`、`3.2× 吞吐量提升`）。

### 4.4.3 超高/超宽底栏、脚本提示与全屏 Modal（`card.tsx:96-118, 241-267, 304-320`）
- **超高/超宽底栏 `styles.overflowBar`**：当 `tooWide || measuredHeight > inlineMaxHeight` 时显示于框体底部（`borderTopWidth: hairline, backgroundColor: surface1, padding: 8px 12px, gap: 6px`，居中）：
  - 图标 `companionIcons.expand (13px, accent)` + `12px/600` 强调色文案：
    - 超高：`内容较长 · 点击按原尺寸查看`（`en: Content exceeds preview height · Open at original size`）
    - 超宽：`左右滑动查看，或点击按原尺寸打开`（`en: Swipe horizontally or open at original size`）
- **全屏 Modal 弹层**：点击右上放大图标或底部 `overflowBar` 弹出 `<Modal title={item.data.title}>`，`Modal.Content` 内边距桌面 `12px` / 手机 `8px`，内嵌 `originalSize = true`（`fill: true, scrollEnabled: true`）原尺寸无裁切沙箱。
- **异常容错闭环与源码 Modal（`card.tsx:160-198, 229-245, 412-516`）**：
  - **脚本/沙箱异常条（`testID="paseo-visual-error-bar"`）**：报错时在 `frameWrap` 底部渲染顶分隔线 + `statusWarning` 提示（`可视化脚本提示：{{message}}`，自动忽略 Chromium 首次 `ResizeObserver loop`），并附两个操作按钮：**查看源码**（`paseo-visual-view-source-btn`）与 **一键修复**（`paseo-visual-repair-btn`，主色按钮，点击后调用 `buildVisualRepairPrompt` 并通过 `paseo.agents.ref(agentId).send(prompt)` 将异常发回当前会话请求助手修复重绘，发送期置 `repairing` 防连点并切换文案为 `发送中…`，成功后提示 `已将异常信息发回当前会话，等待助手修复重绘。`）。
  - **旧宿主降级态**：无 `HtmlFrame` 时隐藏全屏按钮，在 `styles.fallback` 中渲染提示 `当前 Paseo 版本暂不支持内联可视化渲染。` 与 **查看源码** 按钮（`paseo-visual-fallback-source-btn`）。
  - **跨端 HTML 源码 Modal（`testID="paseo-visual-source-modal"`）**：标题 `HTML 源码 · {{title}}`，含说明文案、Web 端可选复制按钮、报错态同步提供 **一键修复** 按钮、异常高亮提示及可选中复制的等宽源码滚动区。

---

## 4.5 24 层 SVG 极光流光与实装参数速查

> 源码：`client/status/comet-border.tsx:69-126, 613-781`、`client/host-compat/overlay-host.ts:181-389`

- **算法**：`buildInverseAlphaSilkLayers` 以 `u^1.98` 累进不透明度反解每层独立 `stroke-opacity`，生成 **1 条 `0.85px` 基础底轨 + 12 层 0° 主弧（`0.95px → 0.43px`）+ 12 层 180° 回声弧（`0.75px → 0.34px`）**，共 24 层动态 `<rect class="pc-comet-seg" pathLength="100">`。
- **弧长换算**：`primaryLen = clamp(round(lenPct * 0.7), 30, 40)`，`echoLen = max(22, round(primaryLen * 0.72))`，回声弧相位偏移 `50 + primaryLen - echoLen`、整体透明度系数 `0.72`。
- **模块 4 挂载点参数**：
  - 任务看板胶囊（`running` 态）：Web `rx = 16, lenPct = 52, durSec = 2.8, insetPx = 0`（`centerlineRadius = 16`）；移动端 Native `insetPx = -0.5`（`centerlineRadius = 15.5`）
  - 任务看板卡片（`running` 态）：`rx = 10, lenPct = 44, durSec = 3.3, insetPx = -0.75`（`centerlineRadius = 9.25`）
- **三档动效模式**：`comet`（标准流光）、`subtle`（周期 `×1.45`、透明度 `×0.62`）、`breathe`（`2.1s ease-in-out` 边框呼吸）；遵循 `prefers-reduced-motion: reduce` 与页面隐藏暂停（`data-paseo-comet-paused="true"`）。
