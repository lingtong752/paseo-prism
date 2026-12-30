# 模块 3：旁聊与划词引用现状设计规范

> **源码基线**：`work/paseo-prism` 分支 `main` · `v1.3.1`（commit `8c4c984`，2026-12-30 同步校准；100% 忠实于线上真实源码，不混入任何未上线改动）。
> **同模块交互稿**：`design/modules/03-companion-quote.html`（单文件零外链、真实 16×16/1.35px SVG 图标与 24 层 SVG 极光流光）。
> **覆盖范围**：`StatusComposerPill`（5 态胶囊与文案优先级）、`SideChatListPopover`（桌面/手机列表弹窗与 `CometCardFrame`）、旁聊内部上下文条与带回链路、Web 划词浮动条、`PendingQuotesPill` / `PendingQuotePopover`、`QuotedUserMessageCard`。

---

## 一、图标体系（`shared/icons.ts`）

全模块统一使用 `shared/icons.ts` 定义的 `16×16` 光学框（`1.75..14.25`）线性 SVG 图标，**严禁使用 emoji 替代**。统一描边参数：`stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" fill="none"`。

| 语义键 | 用途 | 渲染尺寸 | 源码行号 |
| --- | --- | --- | --- |
| `subagent` | 旁聊内原生返回父会话胶囊示意图标 | 胶囊 `14px` | `shared/icons.ts:18-24` |
| `sideChat` | 旁聊胶囊、划词条「问旁聊」 | 胶囊 `14px` / 划词条 `13px` | `shared/icons.ts:27-31` |
| `quote` | 划词条「引用/带回主框」、待发送引用胶囊/弹窗头、时间线引用块头 | 胶囊/弹窗头 `14px` / 划词条 `13px` / 时间线 `12px` | `shared/icons.ts:34-39` |
| `note` | 划词条「批注/批注带回」 | `13px` | `shared/icons.ts:42-44` |
| `bringBack` | 旁聊内「带回主会话」胶囊 | `14px` | `shared/icons.ts:47-50` |
| `insertDraft` | 待发送引用弹窗「插入到输入框」主按钮 | `14px` | `shared/icons.ts:53-56` |
| `plus` | 旁聊弹窗「新建 / 新旁聊」按钮 | `13.5px` | `shared/icons.ts:75` |
| `archive` | 旁聊行归档、「清理空旁聊」按钮 | 桌面行/清理钮 `13px` / 手机行 `15px` | `shared/icons.ts:78-82` |
| `close` | 「引用自：」关闭钮、待发送胶囊 `×`、引用卡片删除 `×` | 胶囊 `12px` / 条与卡片 `13px` | `shared/icons.ts:85` |
| `trash` | 待发送引用弹窗「清空」危险按钮 | `14px` | `shared/icons.ts:88-92` |

---

## 二、`StatusComposerPill` 五态胶囊与文案优先级

> 源码：`client/status/status-pill.tsx`、`client/status/comet-border.tsx`、`client/status/comet-math.ts`、`client/host-compat/overlay-host.ts`、`client/status/model.ts`、`client/status/messages.ts`、`client/companion/pill.tsx:632-729`

### 2.1 容器几何与五态边框差异

- **公共约束**：`minHeight: 32px`、`maxWidth: 260px`、`borderRadius: 16px`、图标槽 `14×14px`（Web 首个子容器 `overflow: visible`）、字号 `theme.fontSize?.sm ?? 13px`、单行省略、颜色过渡 `background-color 140ms ease, border-color 140ms ease, color 140ms ease`（`prefers-reduced-motion: reduce` 时取消过渡与呼吸动画）。
- **Web 挂载机制**：包裹 Paseo 原生 `ComposerPill`，通过 `mountStatusComposerPillChrome` 写入 `data-pc-pill-status` / `data-pc-pill-effect` / `data-pc-pill-theme` 及 `--pc-pill-*` CSS 变量，保留原生 Popover 锚点与 Tooltip。
- **Native（iOS/Android）差异**（`status-pill.tsx:342-395, 409-417`）：直接渲染 React Native `Pressable`，`paddingHorizontal: 10px`、`paddingVertical: 4px`，`idle` 时 `gap: 5px`，非 `idle` 时 `gap: 4.5px`，按下时 `opacity: 0.88` 并切换至 `hoverBg`；禁用态 `opacity: 0.55`；`running` 态的 `RunningCometOverlay` 传 `insetPx={-0.5}`（Web 端为 `insetPx: 0`）。

| 状态 (`LiveStatusKey`) | 边框宽度 | Web 间距与内边距 | 字重 | 特殊动效与边界行为 |
| --- | --- | --- | --- | --- |
| `idle` | `1px` | `gap: 6px; padding: 4px 12px`（Web 仅覆写 `padding-left/right: 12px`，纵向继承原生 `ComposerPill` `4px`） | `400` | 对齐 Paseo 原生 `ComposerPill` / `ParentAgentPill` 外观 |
| `running` | `1px` | `gap: 5px; padding: 4px 11px 4px 10px` | `500` | 非 `breathe` 时 `border-color: transparent !important; overflow: visible !important`，叠加 1B 24 层 SVG 极光（`rx=16, insetPx=0, lenPct=52, durSec=2.8`）；`breathe` 时直接对胶囊自身 `1px` 边框做 2.1s 呼吸动画，无双层边框 |
| `permission` | `1.25px` | `gap: 5px; padding: 4px 11px 4px 10px` | `500` | 静态琥珀色实底与 1.25px 边 |
| `unread` | `1.25px` | `gap: 5px; padding: 4px 11px 4px 10px` | `500` | 静态翠绿色实底与 1.25px 边 |
| `error` | `1.25px` | `gap: 5px; padding: 4px 11px 4px 10px` | `500` | 静态绯红色实底与 1.25px 边 |

### 2.2 不透明预混实底（防透出聊天文字）与悬停色

浮动胶囊直接覆盖在滚动的聊天消息上方，因此 `statusPillPalette`（`client/status/status-pill.tsx:38-101`）强制通过 `blendOverSurface(base, r, g, b, alpha, fallbackBase)` 将半透明色调预先合成为 **100% 不透明 `#rrggbb`**（公式：`ch = round(base * (1 - a) + tint * a)`），杜绝底层聊天正文透出。

以下色值按基线 `surface0`（浅色 `#ffffff`，深色 `#14151a`）精确计算：

#### 浅色模式（Light, `surface0 = #ffffff`）

| 状态 | 正常底 `bg`（预混公式） | 悬停/展开底 `hoverBg` | 正常边框 `border` | 悬停边框 `hoverBorder` | 正常前景 `fg` | 悬停前景 `hoverFg` |
| --- | --- | --- | --- | --- | --- | --- |
| `idle` | `surface1` (`#f8f9fb`) | `surface2` (`#eef0f4`) | `border` (`rgba(24,24,27,0.10)`) | `border` | `foregroundMuted` (`#535c6c`) | `foreground` (`#18181b`) |
| `running` | `#eff4fe` (`rgb(37,99,235)` @ `0.073`) | `#e0e9fc` (`rgb(37,99,235)` @ `0.14`) | `rgba(37,99,235,0.16)`（极光态透明） | `rgba(37,99,235,0.32)`（极光态透明） | `#1d4ed8` | `#1e40af` |
| `permission` | `#fcf2e8` (`rgb(217,119,6)` @ `0.092`) | `#f9e9d7` (`rgb(217,119,6)` @ `0.16`) | `rgba(217,119,6,0.22)` | `rgba(217,119,6,0.36)` | `statusWarning` (`#b45309`) | `statusWarning` |
| `unread` | `#eaf7ef` (`rgb(22,163,74)` @ `0.088`) | `#dcf1e4` (`rgb(22,163,74)` @ `0.15`) | `rgba(22,163,74,0.20)` | `rgba(22,163,74,0.34)` | `statusSuccess` (`#15803d`) | `statusSuccess` |
| `error` | `#fcecec` (`rgb(220,38,38)` @ `0.088`) | `#fadede` (`rgb(220,38,38)` @ `0.15`) | `rgba(220,38,38,0.22)` | `rgba(220,38,38,0.36)` | `statusDanger` (`#dc2626`) | `statusDanger` |

#### 深色模式（Dark, `surface0 = #14151a`）

| 状态 | 正常底 `bg`（预混公式） | 悬停/展开底 `hoverBg` | 正常边框 `border` | 悬停边框 `hoverBorder` | 正常前景 `fg` | 悬停前景 `hoverFg` |
| --- | --- | --- | --- | --- | --- | --- |
| `idle` | `surface1` (`#1a1c23`) | `surface2` (`#232631`) | `border` (`rgba(255,255,255,0.10)`) | `border` | `foregroundMuted` (`#c3c8d5`) | `foreground` (`#f4f5f7`) |
| `running` | `#182834` (`rgb(56,189,248)` @ `0.115`) | `#243349` (`rgb(96,165,250)` @ `0.21`) | `rgba(96,165,250,0.20)`（极光态透明） | `rgba(96,165,250,0.36)`（极光态透明） | `#60a5fa` | `#93c5fd` |
| `permission` | `#342818` (`rgb(245,158,11)` @ `0.14`) | `#463317` (`rgb(245,158,11)` @ `0.22`) | `rgba(245,158,11,0.28)` | `rgba(245,158,11,0.38)` | `statusWarning` (`#fbbf24`) | `statusWarning` |
| `unread` | `#162c23` (`rgb(34,197,94)` @ `0.13`) | `#173828` (`rgb(34,197,94)` @ `0.20`) | `rgba(34,197,94,0.26)` | `rgba(34,197,94,0.36)` | `statusSuccess` (`#4ade80`) | `statusSuccess` |
| `error` | `#342226` (`rgb(248,113,113)` @ `0.14`) | `#46292d` (`rgb(248,113,113)` @ `0.22`) | `rgba(248,113,113,0.28)` | `rgba(248,113,113,0.38)` | `statusDanger` (`#f87171`) | `statusDanger` |

> 注：Web 端 `:hover` 与 `[aria-expanded="true"]` 共享同一套 `hoverBg` / `hoverBorder` / `hoverFg` 规则，且强制同步所有非极光 SVG 描边色为当前 `fg` / `hoverFg`。

### 2.3 1B 双弧极光丝光参数（24 层 SVG）

> 源码：`client/status/comet-border.tsx:74-126`、`client/host-compat/overlay-host.ts:181-257, 309-389`

- **几何映射**：`inset = insetPx ?? -0.75`（胶囊 `insetPx = 0`，`CometCardFrame` 默认 `-0.75`）；中心线圆角 `radius = max(0, rx - |inset|)`；SVG 宽/高为 `calc(100% + 2*|inset|px)`。
- **底座轨道**：1 条 `<rect>`，`stroke-width="0.85"`，浅色 `rgba(99,102,241,0.10)` / 深色 `rgba(125,211,252,0.11)`。
- **弧长与相位**：
  - `primaryLen = clamp(30, 40, round(lenPct * 0.7))`（胶囊 `lenPct=52 → 36`；旁聊卡片 `lenPct=46 → 32`）
  - `echoLen = max(22, round(primaryLen * 0.72))`（胶囊 `26`；旁聊卡片 `23`）
  - 回声弧相位偏移 `phaseOffsetPct = 50 + primaryLen - echoLen`（保证两弧头部严格相差 180°）
- **24 条流光层（逆向 alpha 合成 `u^1.98` 曲线，`pathLength="100"`）**：
  - **主弧（12 层，0°）**：`headWidth = 0.95px` → `tailScale = 0.45`（`0.43px`）；浅色渐变 `["#818cf8", "#3b82f6", "#2563eb", "#0ea5e9", "#06b6d4"]`；深色渐变 `["#818cf8", "#60a5fa", "#38bdf8", "#67e8f9", "#f0f9ff"]`。
  - **回声弧（12 层，180°）**：`headWidth = 0.75px` → `0.34px`，总不透明度额外乘 `0.72`；浅色 `["#c4b5fd", "#a5b4fc", "#818cf8", "#60a5fa", "#38bdf8"]`；深色 `["#a78bfa", "#818cf8", "#93c5fd", "#bae6fd", "#eef2ff"]`。
- **3 种用户运行态偏好（`RunningEffectMode`）**：
  - `comet`（默认）：`dur = durSec`（胶囊 `2.8s` / 旁聊卡片 `3.0s`），`opacityScale = 1.0`。
  - `subtle`：`dur = durSec * 1.45`（胶囊 `4.06s` / 旁聊卡片 `4.35s`），`opacityScale = 0.62`。
- `breathe`：不注入 SVG，改用 2.1s 边框色呼吸动画（浅色 `rgba(37,99,235,0.18)` 切换为 `rgba(14,165,233,0.65)` 循环呼吸，深色 `rgba(96,165,250,0.22)` 切换为 `rgba(125,211,252,0.78)` 循环呼吸）。页面不可见时通过 `html[data-paseo-comet-paused="true"]` 统一暂停动画。

### 2.4 旁聊胶囊文案优先级公式与交互

> 源码：`client/status/model.ts:38-76`、`client/status/messages.ts:143-156`、`client/companion/pill.tsx:668-729`

渲染前先判断 `creating` 瞬态（`creating === true` → 文案 `创建旁聊…` / `Creating side chat…`，`tone = "running"`）；否则按严格优先级调用 `formatSideChatPillPresentation(counts, statusT)`：

| 优先级 | 命中条件 | `tone` | `total === 1` 文案（zh-CN / en） | `total > 1` 文案（zh-CN / en） |
| --- | --- | --- | --- | --- |
| 0（瞬态） | `creating === true` | `running` | `创建旁聊…` / `Creating side chat…` | 同左 |
| 1 | `permission > 0` | `permission` | `旁聊 · 待审批` / `Side chat · Approval needed` | `旁聊 {total} · {count} 待审批` / `Side chats {total} · {count} pending` |
| 2 | `error > 0` | `error` | `旁聊 · 出错` / `Side chat · Failed` | `旁聊 {total} · {count} 出错` / `Side chats {total} · {count} failed` |
| 3 | `running > 0` | `running` | `旁聊 · 运行中` / `Side chat · Running` | `旁聊 · {count}/{total} 运行中` / `Side chats · {count}/{total} running` |
| 4 | `unread > 0` | `unread` | `旁聊 · 新回复` / `Side chat · New reply` | `旁聊 {total} · {count} 新回复` / `Side chats {total} · {count} new reply(ies)` |
| 5（兜底） | 以上均为 0 | `idle` | `total > 0`: `旁聊 · {total}` / `Side chat(s) · {total}`；`total === 0`: `旁聊` / `Side chat` | `旁聊 · {total}` / `Side chats · {total}` |

- **显示门槛**：`preferences.enableCompanion && canLaunchSideChat(agent)`（仅非归档、非关闭、非旁聊自身、非历史 reviewer；子代理仅当 `matter.role === "lead"` 时允许启动旁聊）。
- **Tooltip**：`asideCount > 0` 时为「查看或新建分叉旁聊」，`0` 时为「新建并打开分叉旁聊」。
- **点击行为**：`asideCount > 0` → 打开 `SideChatListPopover`；`asideCount === 0` → 检查主机在线后调用 `createForkedSideChat` 并在右侧 Explorer 打开原生 `paseo/agent` Tab + 聚焦输入框。
- **未读追踪（`unread-tracker.ts`）**：后台旁聊从 `running`/`initializing` 变为 `idle` 且当前不在右侧 Explorer 活跃 Tab 展示时，记入 `localStorage["paseo.prism.sideChatUnread.v1"]`；一旦在 Explorer 打开或切换为活跃 Tab 即调用 `markSideChatViewed` 清除未读。

---

## 三、`SideChatListPopover` 桌面版与手机版规范

> 源码：`client/companion/model.ts:123-260`、`client/companion/pill.tsx:159-890`、`client/status/comet-border.tsx:140-330, 613-694, 759-767`

### 3.1 桌面版 vs 手机版布局与交互对照

| 维度 | 桌面版 (`layout.compact === false`) | 手机版 (`layout.compact === true`) |
| --- | --- | --- |
| 外层容器 | `width: 312px; maxWidth: 100%; maxHeight: 380px; padding: 7px 7px 6px; bg: surface0`（外层 12px 圆角与阴影由宿主 Popover 容器提供） | `width: 100%; padding: 0 14px 10px; bg: surface0`（全宽底部弹层） |
| 顶部标题栏 | **显示** `popHeaderBar`（`padding: 0 2px 5px`）：左 `旁聊` (`12.5px / 700`) + `· {N}` (`12px / 500 / muted`)；右 `[清理空旁聊（K）]`（仅 `emptyIds.length > 0`）+ `[+ 新建]` | **完全隐藏**（`layout.compact ? null : ...`） |
| 列表滚动区 | `maxHeight: 288px`，`gap: 4px`，`paddingVertical: 1px` | `maxHeight: 340px`，`gap: 5px`，`paddingTop: 0; paddingBottom: 2px` |
| 底部操作栏 | **无底栏** | **显示** `popFooterBarCompact`（`marginTop: 10px; paddingTop: 10px; borderTop: hairline`）：左 `清理空旁聊（K）`（有空壳时）或 `共 {N} 条旁聊`（无空壳时）；右 `[+ 新旁聊]` |
| 按钮尺寸与文案 | 清理钮 `padding: 4px 8px; radius: 8; 12px/500`；新建钮 `padding: 4px 9px; radius: 8; 12.5px/600`，文案 **`新建`**（创建中 `创建中…`） | 套用 `footerBtnCompact`：`minHeight: 34px; padding: 6px 12px; radius: 9`；新建钮文案 **`新旁聊`**（创建中 `创建中…`） |
| 行内右侧槽位（`当前` 绿标与归档按钮） | `asideRightSlot`（`minWidth: 26px; height: 19px`）：非 hover 且为 Explorer 当前项时显示 **`当前`** 绿标（`surface2` 底 / `statusSuccess` 字 / `10px / 600` / `padding: 1px 5px` / `radius: 999` / `marginRight: 2px`）；**hover 时隐藏 `当前` 绿标，原地浮现 `22×22px`（`radius: 6`）归档图标（`archive 13px`）**，hover 图标有轻背景（浅 `rgba(15,23,42,0.06)` / 深 `rgba(255,255,255,0.10)`）；对 `running`/`permission` 首次点击后常显内联高亮 **`确认归档`** 按钮（`height: 22px`，3.5 秒内再次点击确认） | `asideCompactRight`（`gap: 4px`）：**同时常显 `当前` 绿标（复用同款 `marginRight: 2px` 样式）与 `28×28px`（`radius: 7`）归档图标（`archive 15px`）**，无 hover 替换；进入二次确认态时临时隐藏 `当前` 绿标并展开为高亮 **`确认归档`** 按钮（`height: 28px`） |

### 3.2 行内结构与全部 4 类副文本

每条 `SideChatPopoverRow` 外层为 `CometCardFrame (rx=9, lenPct=46, durSec=3.0)`，内层 `asideRowPressable`（`paddingLeft: 11px, paddingRight: 10px, paddingVertical: 6.5px, gap: 2px`）：

- **第 1 行 `asideTopLine`**（`minHeight: 18px, gap: 6px`）：
  - 标题 `rowTitle`：`12.5px / lineHeight: 17px`，`color: foreground`，单行省略；当 `liveStatus !== "idle" || isActiveInExplorer` 时字重 `500`，其余 `400`；标题回退链：`adaptiveTitle`（首条用户消息实时推导，最长 24 字）→ `asideDisplayTitle` → `新旁聊`。
  - 右侧槽位（见上表桌面/手机差异）。
- **第 2 行 `asideSubLine`**（`marginTop: 2px, gap: 6px`）：
  - **状态标签 `asideStatusTag`**（仅非 `idle` 时显示，`11px / 600`，`color: surface.accentColor`）：`运行中` / `待审批` / `出错` / `新回复`。
  - **副文本 `rowFacts`**（`11px / lineHeight: 14px / foregroundMuted`，单行省略），严格按 `pill.tsx:280-295` 分 4 类：

| 副文本类别 | 源码分支条件 | 文案格式 | 示例 |
| --- | --- | --- | --- |
| 1. 运行 / 待审批 / 出错 | `stateGroup === "active" \|\| stateGroup === "attention"` | `[model, relTime].join(" · ")` | `claude-sonnet-4 · 刚刚` |
| 2. 空普通旁聊 | `detectedEmpty === true && !forkQuote` | `尚未发消息 · {time}` | `尚未发消息 · 刚刚` |
| 3. 空引用旁聊 | `(detectedEmpty === true && forkQuote) \|\| (forkQuote && !resolvedTitle)` | `针对「{snippet}」 · {time}`（`stripMarkdownForPreview` 后截 14 码点） | `针对「buildThreePart…」 · 刚刚` |
| 4. 历史对话 | 其他空闲 / 休眠（已发过消息） | `[model, relTime].join(" · ")` | `gpt-5.4 · 昨天` / `gpt-5.4 · 6分钟前` |

> 相对时间规则区分：运行态 `pill.tsx:278` 实际调用 `client/companion/messages.ts:196-213` 的 `formatRelativeTime`（`< 45s` 显示 `刚刚`，其余经 `Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" })` 输出**无空格**格式，如 `1分钟前`、`6分钟前`、`昨天`）；`client/companion/model.ts:162-176` 另保留历史导出 `formatRelativeTimeZh`（带空格格式，如 `5 分钟前`、`3 小时前`、`昨天`），但 `SideChatPopoverRow` 未直接调用后者。

### 3.3 `CometCardFrame (rx=9)` 四态底色与选中态

> 源码：`client/status/comet-border.tsx:140-330, 613-694, 759-767`

- **外框**：`borderRadius: 9px`、`borderWidth: 1.5px`。当 `active === true`（`liveStatus === "running"`）且 Web 非 `breathe` 模式时，`borderColor: "transparent"`，由 `RunningCometOverlay (insetPx=-0.75, rx=9, lenPct=46, durSec=3.0)` 渲染 24 层 SVG 极光（`z-index: 2`）；`breathe` 模式下，源码 `comet-border.tsx:663-666` 与 `overlay-host.ts:275-286` 会同时保留外框 `borderColor` 并叠加 `inset: -0.75px` 的 `[data-pc-breathe]` 呼吸层，原型稿在 `breathe` 下令外框 `border-color: transparent` 并将呼吸环对齐至 `inset: -1.5px`（单轨 `1.5px`）以消除双层边框视觉重影。
- **选中态真实渲染细节（`selected = isActiveInExplorer`）**：
  1. 渲染左侧 **`selectedBar`**（`position: absolute; left: 2.5px; top: 7px; bottom: 7px; width: 2.5px; borderRadius: 999px; zIndex: 3`，色值为 `surface.barColor`：`idle` 浅 `#6366f1` / 深 `#818cf8`，其余四态同对应状态强调色）。
  2. 叠加 **`selectedShadow`**：浅色 `shadowColor: active ? "#2563eb" : "#4f46e5", shadowOpacity: 0.09, shadowRadius: 6, offset: (0, 1.5)`；深色 `shadowOpacity: 0.34, shadowRadius: 9, offset: (0, 1.5)`。
  3. 同步抬升底色与边框透明度（见下表）。

#### 浅色模式 (`statusSurfaceColors` Light)

| 状态 | 默认底色 / 边框 | Hover 底色 / 边框 | Selected 底色 / 边框 | `accentColor` / `barColor` |
| --- | --- | --- | --- | --- |
| `running` | `rgba(37,99,235,0.048)` / `rgba(37,99,235,0.16)` | `rgba(37,99,235,0.085)` / `rgba(37,99,235,0.24)` | `rgba(37,99,235,0.105)` / `rgba(37,99,235,0.30)` | `#1d4ed8` / `#1d4ed8` |
| `permission` | `rgba(217,119,6,0.072)` / `rgba(217,119,6,0.22)` | `rgba(217,119,6,0.105)` / `rgba(217,119,6,0.34)` | `rgba(217,119,6,0.125)` / `rgba(217,119,6,0.34)` | `statusWarning` |
| `unread` | `rgba(22,163,74,0.068)` / `rgba(22,163,74,0.20)` | `rgba(22,163,74,0.095)` / `rgba(22,163,74,0.32)` | `rgba(22,163,74,0.115)` / `rgba(22,163,74,0.32)` | `statusSuccess` |
| `error` | `rgba(220,38,38,0.068)` / `rgba(220,38,38,0.22)` | `rgba(220,38,38,0.095)` / `rgba(220,38,38,0.34)` | `rgba(220,38,38,0.115)` / `rgba(220,38,38,0.34)` | `statusDanger` |
| `idle` | `rgba(255,255,255,0.48)` / `rgba(24,24,27,0.06)` | `rgba(255,255,255,0.85)` / `rgba(24,24,27,0.10)` | `#ffffff` / `rgba(99,102,241,0.34)` | `muted` / `#6366f1` |

#### 深色模式 (`statusSurfaceColors` Dark)

| 状态 | 默认底色 / 边框 | Hover 底色 / 边框 | Selected 底色 / 边框 | `accentColor` / `barColor` |
| --- | --- | --- | --- | --- |
| `running` | `rgba(56,189,248,0.085)` / `rgba(96,165,250,0.20)` | `rgba(56,189,248,0.135)` / `rgba(96,165,250,0.28)` | `rgba(56,189,248,0.16)` / `rgba(96,165,250,0.36)` | `#60a5fa` / `#60a5fa` |
| `permission` | `rgba(245,158,11,0.12)` / `rgba(245,158,11,0.28)` | `rgba(245,158,11,0.155)` / `rgba(245,158,11,0.38)` | `rgba(245,158,11,0.18)` / `rgba(245,158,11,0.38)` | `statusWarning` |
| `unread` | `rgba(34,197,94,0.11)` / `rgba(34,197,94,0.26)` | `rgba(34,197,94,0.145)` / `rgba(34,197,94,0.36)` | `rgba(34,197,94,0.17)` / `rgba(34,197,94,0.36)` | `statusSuccess` |
| `error` | `rgba(248,113,113,0.12)` / `rgba(248,113,113,0.28)` | `rgba(248,113,113,0.155)` / `rgba(248,113,113,0.38)` | `rgba(248,113,113,0.18)` / `rgba(248,113,113,0.38)` | `statusDanger` |
| `idle` | `rgba(255,255,255,0.02)` / `rgba(255,255,255,0.06)` | `rgba(255,255,255,0.055)` / `rgba(255,255,255,0.10)` | `#22252f` / `rgba(129,140,248,0.42)` | `muted` / `#818cf8` |

---

## 四、旁聊内部专属态：上下文条、带回主会话与原生返回劫持

### 4.1 未发消息带 `forkQuote` 时的 `引用自：` 可关闭条

> 源码：`client/companion/selection-bar.tsx:385-459`

- **显示条件**：`enableCompanion && isSideChat && Boolean(forkQuote) && !dismissedQuote && !hasMessages && !hasMessagesMeta`（一旦旁聊发出第一条消息即自动消失）。
- **视觉规格**：
  - 外层 `quoteWrap`：`paddingHorizontal: 14px; paddingVertical: 6px`。
  - 条体 `quoteStrip`：`flexDirection: row; alignItems: center; gap: 8px; padding: 7px 10px; borderRadius: 8px; borderWidth: 1px; borderColor: border; backgroundColor: surface1`。
  - 左侧竖线 `quoteBar`：`width: 2.5px; alignSelf: stretch; borderRadius: 2px; backgroundColor: foregroundMuted`。
  - 正文 `quoteText`：`flex: 1; minWidth: 0; numberOfLines: 2`（2 行省略），`captionStyle`（`12px / foregroundMuted`）；前缀 `引用自：` 使用 `color: foreground; fontWeight: 500`，后续引用文本压缩连续空白符为单空格。
  - 右侧关闭按钮 `quoteDismiss`：`padding: 4px`，`companionIcons.close` `13px` `foregroundMuted`，点击仅设置本地 `dismissedQuote = true` 隐藏提示条。

### 4.2 有回复后的 `带回主会话` 胶囊

> 源码：`client/companion/pill.tsx:764-898`

- **显示条件**：在旁聊内且通过 `timeline.refetch({ direction: "tail", projection: "projected", limit: 20 })` 检测到 `extractAssistantReplies(entries).length > 0`（`hasReply === true`）。
- **视觉规格**：直接复用 `StatusComposerPill`，固定 `status="idle"`、`icon={companionIcons.bringBack}`、`label="带回主会话"`（en: `Bring back to main`）、`title="将旁聊最新结论作为引用添加到主会话输入框（不自动发送）"`。
- **点击行为**：拉取旁聊最新一条 `assistant_message`，通过 `stageQuoteToComposer` 优先调用主会话 `composer.addAttachment({ sourceId: "cite", item })`（`resourceType: "side-chat-quote"`, `sourceKind: "side-chat"`, `subtitle: asideTitle`），主会话 composer 不可用时降级暂存至主会话 `PendingQuotes`，不自动发送。

### 4.3 Web 端劫持原生「返回父会话」胶囊

> 源码：`client/companion/pill.tsx:736-822`、`client/host-compat/composer-bridge.ts:143-240`、`client/companion/model.ts:430-480`

- **锚点机制**：Web 端在旁聊 composer 轨道内挂载 `0×0` 不可见节点 `parentPillAnchorId`（即便 `hasReply === false` 也会挂载以保障劫持生效），由 `probeParentReturnPill` 在同一 `[data-testid="composer-track-scroll"]` 内定位 Paseo 原生 `[data-testid="composer-parent-agent-pill"]`。
- **手机原生端边界（`pill.tsx:799, 874-876`）**：`bindNativeParentReturnPill` 仅在 `layout.platform === "web"` 执行；在 iOS/Android 上不挂载不可见锚点、不劫持原生父会话胶囊，且当 `!hasReply` 时 `SideChatBringBackPill` 直接返回 `null`。
- **Tooltip 覆写**：将原生胶囊 `title` 改写为 `关闭当前旁聊、收起侧边栏并回到主会话`（卸载时若未被覆盖则恢复原 `title`）。
- **事件拦截与关闭计划**：在 `document` 捕获阶段拦截鼠标左键 `click` 以及键盘 `Enter`/`Space`，调用 `preventDefault()` + `stopImmediatePropagation()`，执行 `closeSideChatAndReturnToMain` → `planSideChatCloseAndReturn`：
  1. 关闭该旁聊对应的全部 `paseo/agent` Tab；
  2. 若右侧 Explorer 当前可见且旁聊位于 Explorer（或无独立主区 Tab），调用 `wsLayout.explorer.hide()` 收起侧边栏；
  3. 聚焦主区中的父会话 Tab（若不存在则在主区重新打开），并 `focusComposer` 聚焦主会话输入框。
- **视觉协调（`client/host-compat/overlay-host.ts`）**：`pill-harmony` 同时检测原生父会话胶囊的状态圆点，空闲灰点自动隐藏，非空闲活跃态自动着色为 `1.5px` 不透明预混胶囊。

---

## 五、划词引用、批注、待发送引用弹窗与时间线气泡链路

### 5.1 Web 划词浮动条（`selection-overlay.ts` + `selection-bar.tsx`）

- **触发与作用域**：仅 `layout.platform === "web"` 且 `enableSelectionBar && !isReviewer`（v1.3.0 起 `enableSelectionBar` 与 `enableCompanion` 解耦：关闭旁聊时划词引用与批注继续可用，仅隐藏「问旁聊」按钮）；监听 `mouseup` / `selectionchange` / `Shift+Arrow`（10ms 防抖）。要求选区非折叠、单一 Range、去除空白后 Unicode 码点 `>= 2`，且 `anchorNode` 与 `focusNode` 位于**同一个 `[data-testid="assistant-message"]` 与同一个 `[data-testid="agent-chat-scroll"]`**，且不落在输入框、`contenteditable` 或浮动条自身内。
- **容器与定位**：
  - `position: fixed; z-index: 99999; display: flex; flex-direction: column; gap: 6px; padding: 5px; border-radius: 9px; border: 1px solid border; background: surface0; box-shadow: 0 8px 24px rgba(0,0,0,0.18)`。
  - 坐标与 `<314px` 窄视口防溢：`top = round(max(12, rect.top - 44))`；按实际测量宽度与 `viewportWidth` 动态收敛 `maxWidth` 及水平 `left` 边界，杜绝 `<314px` 极窄视口右侧溢出。
- **按钮行与双模式差异**：
  - 按钮统一：`display: inline-flex; align-items: center; gap: 5px; border-radius: 6px; padding: 4px 9px; font-size: 12px; font-weight: 500; line-height: 1.2; white-space: nowrap`，图标 `13×13px`；`mousedown` 调用 `preventDefault()` 防选区丢失。
  - **主按钮**（`primary=true`）：`border: 1px solid accent; background: accent; color: accentForeground`。
  - **次按钮**（`primary=false`）：`border: 1px solid border; background: surface1; color: foreground`。
- **主会话 / L1 模式**（`!isSide && enableCompanion && canLaunchSideChat(agent)`）：`[引用]`（主）`[批注]`（次）`[问旁聊]`（次）。*注：开启旁聊时 L0 与常驻 L1（`matter.role="lead"`）允许划词「问旁聊」；关闭旁聊、L2 Worker、普通原生子代理及旁聊会话隐藏「问旁聊」，仅渲染 `[引用]` `[批注]`。*
  - **旁聊模式**（`isSide === true`）：`[带回主框]`（主）`[批注带回]`（次），不渲染 `[问旁聊]`。
- **点击「批注」原地展开单行输入区（`selection-overlay.ts:212-280`）**：
  - 设置 `active.noteMode = true`（锁定滚动与 `selectionchange` 自动关闭），**保留上方按钮行**，在浮动条底部追加 `noteRow`（`display: flex; align-items: center; gap: 5px`）：
    - 单行 `<input type="text">`：`width: 210px; border-radius: 6px; padding: 5px 8px; font-size: 12px; outline: none; border: 1px solid border; background: surface1; color: foreground`，placeholder `输入批注后按回车…`，自动 `focus()`。
    - 主按钮 `添加 ↵`（`styleButton(..., true)`）；支持 `Enter`（排除 IME `isComposing || keyCode === 229`）提交、`Escape` 取消。
- **「问旁聊」分叉定位**：优先从消息行 `data-seq` / `data-message-id` 解析 `forkSeq`；若无则拉取最近 60 条时间线调用 `uniqueQuoteSeq`（去空白 ≥12 字且唯一匹配）；仍无法定位时传 `forkSeq: null` 并 toast 提示 `无法定位原消息，已带上选文和最新上下文打开旁聊。`。

### 5.1b 非 Web 与窄屏/手机 Web `QuickQuotePill` 与 `QuickQuotePopover`（`quick-quote.tsx`）

> 源码：`client/companion/quick-quote.tsx`、`client/companion/messages.ts`、`index.client.tsx`

- **显隐边界**：`shouldShowQuickQuotePill` 在桌面宽屏 Web（`platform === "web" && !compact`）返回 `false`（继续使用 5.1 划词浮条，不增加额外底栏胶囊）；在非 Web 原生端（`ios` / `android`）以及窄屏/手机 Web（`compact`）且 `enableSelectionBar && !isReviewer` 时于输入栏底轨挂载 `id: "quick-quote"` 的空闲态 `StatusComposerPill`（`companionIcons.quote`，触控热区遵循移动端 `44px` 规范）。关闭旁聊（`enableCompanion === false`）时仍照常提供引用与批注，仅隐藏「问旁聊」。
- **零 Web DOM 依赖弹窗 `QuickQuotePopover`**：点开后经宿主 RPC 读取当前会话近期时间线，复用 `extractAssistantReplies` + `splitReplyIntoBlocks` + `formatBlockForDisplay` 将最近助手回复拆分为标题 / 代码 / 列表 / 段落结构化片段：
  - 支持切换近期回复（`回复 #1 / #2 ...`）与一键「引用整条回复」；
  - 每个片段支持一键「引用」、内联展开输入批注并「添加」至 `stageQuoteToComposer`（复用原生 `cite` 附件或降级进入 `PendingQuotesPill`）；
  - 在 `!isSideChat && enableCompanion && canLaunchSideChat(agent)`（L0 / L1）下提供「问旁聊」按钮直达分叉旁聊；关闭旁聊或在 L2 Worker / 普通子代理 / 旁聊内部自动隐藏「问旁聊」，且旁聊内部通过 `resolveQuickQuoteTarget` 将引用自动路由带回 `sideChatOrigin` 主会话输入框。

### 5.2 `PendingQuotesPill`（待发送引用蓝胶囊）

> 源码：`client/companion/quote-attachment.ts`、`client/companion/quote-pill.tsx:208-410`、`client/companion/pending-quotes.ts`

- **出现条件**：划词引用或旁聊带回优先走 Paseo 原生附件 `composer.addAttachment({ sourceId: "cite", item })`；仅当目标 composer 不可用/锁定时降级进入 `pending-quotes` store，当 `quotes.length > 0` 时渲染 `PendingQuotesPill`。
- **视觉规格**：
  - 色彩直接复用 `statusPillPalette("running", theme)`（运行态不透明蓝实底、蓝边、蓝前景，Web 支持 hover 切至 `hoverBg`/`hoverBorder`），**不渲染极光流光**。
  - 外壳 `pillShell`：`minHeight: 32px; maxWidth: 260px; borderRadius: 16px; borderWidth: 1.5px; paddingLeft: 10px; paddingRight: 6px; gap: 4px; shadow: 0 1px 3px rgba(0,0,0,0.05)`。
  - 主点击区 `pillMain`（打开 `PendingQuotePopover`，`gap: 5px; paddingVertical: 4px`）：`companionIcons.quote` `14px` + 单行预览 `singleLineQuotePreview(latest.quote, 22)`（`13px / 500`）+ 后缀：
    - `quotes.length > 1` → ` (+${quotes.length - 1})`
    - 否则 `latest.note` 存在 → ` · 批注`（en: ` · Note`）
    - 否则无后缀
  - 右侧移除钮 `pillClose`：`padding: 4px; borderRadius: 999px`，`companionIcons.close` `12px`；仅 1 条时移除单条，多条时一次性清空全部暂存引用。
- **Web 端发送前自动捕获（`composer-bridge.ts:41-128`）**：在同会话 `message-input-root` 的捕获阶段监听 `Enter`（排除 Shift/Alt/IME）与发送按钮点击（忽略 `/` 斜杠命令），同步调用 `preparePendingQuotes` 将所有暂存引用格式化为 `> ...\n批注：...` 前置写入草稿并阻止本次提交，toast 提示「引用已插入草稿，请核对正文和附件后再发送。」。

### 5.3 `PendingQuotePopover`（待发送引用弹窗）

> 源码：`client/companion/quote-pill.tsx:99-206, 411-487`、`client/ui-kit.tsx:15-98`

- **容器**：桌面 `width: 340px; maxWidth: 100%; borderRadius: 12px; overflow: hidden; backgroundColor: surface0`；手机 Compact `width: 100%; paddingBottom: 16px`。
- **头部 `popoverHead`**（`padding: 10px 12px; gap: 3px; borderBottom: hairline`）：
  - 标题行（`gap: 6px`）：`companionIcons.quote` `14px`（`accent`）+ `待发送引用（{count}）`（`headingStyle`: `14px / 600 / foreground`）。
  - 副提示（`captionStyle`: `12px / foregroundMuted`）：Web 端「按 Enter 将引用插入草稿，核对正文和附件后再发送。」；原生端「插入引用后，请核对草稿和附件，再用原生发送按钮发送。」。
- **引用卡片列表 `popoverList`**（`maxHeight: 280px; padding: 10px; gap: 8px`）：
  - 单条卡片 `popoverCard`：`backgroundColor: surface1; borderWidth: hairline; borderColor: border; borderLeftWidth: 3px; borderLeftColor: accent; borderRadius: 8px; borderTopLeftRadius: 3px; borderBottomLeftRadius: 3px; padding: 7px 9px; gap: 4px`。
  - 卡片顶行：左来源标签（`11px / 600 / accent`，优先级：`note ? "批注引用" : (sourceLabel || (sourceKind === "side-chat" ? "旁聊结论" : "引用片段"))`）；右单条删除按钮（`companionIcons.close` `13px muted`, `padding: 2px`）。
  - **空队列自动收起（`quote-pill.tsx:110-112`）**：当逐条删除至 `quotes.length === 0` 时，弹窗通过 `useEffect` 自动调用 `close()` 关闭。
  - 引用正文：`12.5px / lineHeight: 18px / foreground`，`numberOfLines={4}`。
  - 批注行（仅 `entry.note` 存在）：`批注：{note}`（`12px / lineHeight: 17px / foregroundMuted`）。
- **底部操作栏 `popoverFooter`**（`padding: 8px 10px; borderTop: hairline; justifyContent: space-between; gap: 6px; flexWrap: wrap`）：
  - 左：`CompactButton` `清空`（`trash 14px`, `danger` → `statusDanger` 前景、`surface1` 底、`border` 边）。
  - 右：`CompactButton` `插入到输入框`（`insertDraft 14px`, `primary` → `accent` 实底、`accentForeground` 前景、`accent` 边）。
  - 按钮尺寸：桌面 `minHeight: 30px; padding: 4px 9px; radius: 6; 12px/500`；手机 Compact `minHeight: 44px; minWidth: 44px; padding: 6px 9px`。

### 5.4 `QuotedUserMessageCard`（时间线引用用户消息气泡）

> 源码：`client/companion/quoted-user-message.tsx:9-180`、`shared/aside-title.ts:28-52`、`index.client.tsx:182-218`

- **转换触发条件**：时间线转换器监听无图片的 `user_message`，由 `parseQuotePrefix` 解析前置连续 `> ` 引用块（自动排除 `> 10`、`>=` 等数学比较表达式）及紧跟的 `批注：` / `Note:` 行，并提取后续正文 `body`。
- **外层与气泡容器**：
  - `outer`：`flexDirection: row; justifyContent: flex-end; marginTop: 10px; marginBottom: 8px`（右对齐）。
  - `bubble`：`maxWidth: 90%; minWidth: 0; flexShrink: 1; backgroundColor: surface2; borderColor: border; borderWidth: hairline; borderRadius: 16px; borderTopRightRadius: 4px`（即 `16px 4px 16px 16px`）`; padding: 10px 13px; gap: 8px`。
- **内嵌引用块 `QuoteBlock`**（堆叠 `gap: 6px`）：
  - 容器 `quoteCard`：`backgroundColor: surface0; borderWidth: hairline; borderColor: border; borderLeftWidth: 3px; borderLeftColor: accent; borderRadius: 8px; borderTopLeftRadius: 3px; borderBottomLeftRadius: 3px; padding: 6px 9px; gap: 4px`。
  - 折叠规则：`isLong = quote.length > 90 || quote.includes("\n")`；为 true 时整块 `Pressable` 可点击切换 `expanded`（按下 `opacity: 0.85`），默认折叠为 `numberOfLines={2}`（2 行省略）。
  - 头部 `quoteHeader`：左 `[quote 12px accent]` + `批注引用` / `引用片段`（`11px / 600 / accent`, `gap: 4px`）；右仅 `isLong` 时显示 `展开` / `收起`（`11px / foregroundMuted`）。
  - 引用内容 `quoteText`：`12.5px / lineHeight: 18px / foregroundMuted`。
  - 底部分割线批注区 `noteRow`（仅 `note` 存在）：`borderTopWidth: hairline; borderTopColor: border; paddingTop: 5px; marginTop: 2px; gap: 6px`，左 `批注` 标签（`11px / 600 / accent; marginTop: 1px`），右批注正文（`12.5px / lineHeight: 18px / foreground`）。
- **用户正文 `bodyText`**（仅 `body` 非空时）：`14px / lineHeight: 21px / foreground`。

---

## 六、P1-1 旁聊体验闭环（防重复用、归档护栏与 `forkSeqKey` 同步落定）

1. **基于 `forkSeq` 的空旁聊防重复用**（`client/companion/model.ts:191-260`、`client/companion/pill.tsx:159-275, 701-724, 960-976`、`index.client.tsx:247-272`）：
   - 触发入口：`SideChatListPopover` 的 `+ 新建` / `+ 新旁聊`、`SideChatComposerPill` 0 条直点，以及 `index.client.tsx` 注册的 `/side`、命令面板 `cmd-open-aside` 与快捷键 `Mod+Alt+A`（v1.3.0 起已退役冗余 `/btw` 别名）。
   - 复用条件：仅当**无 `forkQuote` 且无初始提问（`initialQuestion` 为空）**时，经 `resolveOrCreateSideChat` 读取父会话最新事件序号 `parentLatestSeq`，刷新候选旁聊快照并实测 `timeline.refetch({ limit: 1 })` 为空，再通过纯函数 `findReusableEmptySideChat` 校验：
     1. 属于同一 `parentAgentId`、未归档且处于 `idle`（无活跃回合/后台任务/审批或错误态）；
     2. 无用户/助手消息（`!lastUserMessageAt`、`metadata[asideHasMessagesKey] !== true` 且实测时间线为空）；
     3. 无 `forkQuote`（绝不劫持划词「问旁聊」生成的定点分叉空壳）；
     4. 当可读到 `parentLatestSeq > 0` 时严格要求 `forkSeq >= parentLatestSeq`（父会话推进新消息后不再复用旧空壳，避免旧上下文污染）。
   - 命中时直接聚焦打开该空旁聊并弹出轻提示「已复用当前空旁聊」（en: `Reused the existing empty side chat.`）；划词「问旁聊」或 `/side <问题>` 仍按最新上下文新建。
2. **运行/待审批态 3.5 秒归档二次确认护栏**（`client/companion/model.ts:123-148`、`client/companion/pill.tsx:419-550, 661-687, 727-758`）：
   - 纯函数 `isSideChatArchiveGuarded(state)` 精准识别 `running` / `permission`（及 `initializing` / 有后台任务）态旁聊。
   - `idle` / `unread` / `error` 维持顺滑一键归档；对 `running` 或 `permission` 首次点击归档时进入 `3500ms`（`SIDE_CHAT_ARCHIVE_CONFIRM_MS`）确认窗口：行内右侧切换为高亮「确认归档」按钮（运行中绯红 / 待审批琥珀）并弹出 3.5 秒提示，窗口内再次点击才执行归档并提示「已确认归档（状态）：「标题」」，超时或切换其他操作自动复位。
3. **服务端 `forkSeqKey` 超时可控同步写回**（`index.server.ts:172-220, 691-698`）：
   - 在 `agent.open.before` 补写缺失的 `forkSeqKey` 时，不再异步火忘，改由 `persistForkCursorBounded` 以 `350ms`（`FORK_CURSOR_PERSIST_TIMEOUT_MS`）安全超时同步等待 `setMetadata({ [forkSeqKey]: forkResult.maxSeq })` 完成，同时同步附带 `patchedMetadata` 返回。
   - 正常链路下 `open` 返回前即强一致落定 `forkSeqKey`；遇到串行阻塞 `setMetadata` 或写失败的宿主时，超时/异常兜底告警放行，永不死锁 `open`。
4. **两处源码细节核实备忘**：
   - `CometCardFrame`（`client/status/comet-border.tsx:682-690, 759-767`）在 `selected === true` 时实际渲染了 `2.5px` 宽的左侧圆角 `selectedBar`（`left: 2.5px, top: 7px, bottom: 7px`），并非无左竖条。
   - 划词浮动条点击「批注」时（`client/host-compat/selection-overlay.ts:212-280`），是在保留顶部按钮行的基础上**向下追加**单行输入框 + `添加 ↵` 的第二行，而非销毁原按钮行。
