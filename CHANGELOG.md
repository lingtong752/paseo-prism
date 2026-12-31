# Changelog

## v1.3.2 (2026-12-31)

### Highlights · 核心升级

- **Dense Main-Chat Visual Polish · 主会话排版视觉精修**：
  - Refined inline code pills (borderless subtle tint) vs. clickable local file links (host-accent tinted mono chip with hover emphasis), added gentle secondary tiering (`70%` foreground mix + extra-muted markers) for nested lists and direct child paragraphs (`li > ul > li > p` / `li > ol > li > p`) without affecting nested blockquotes, and added breathing space above `[data-testid="turn-footer"]`. · 区分普通行内代码（无边框轻底）与可点击本地文件链接（宿主主题色微底细边芯片），为嵌套列表及其直接子段落（`li > ul > li > p` / `li > ol > li > p`）增加轻度退层且不误伤嵌套引用块，并为底部 `turn-footer` 增加呼吸缝。
- **Task Board & Global Inbox Contrast and Hierarchy · 任务看板与全局待处理层级与对比度优化**：
  - Consolidated the Task Board top scope switcher above the workspace toolbar with theme-aware elevated active tabs (`surface0` in light mode, `surface2` in dark mode) and high-contrast workspace count badges (`foreground` when active), eliminating redundant headers when switching to **Global inbox**. · 将任务看板顶栏切换条收敛至最上方并按浅/深色自动抬升激活态（浅色 `surface0`、深色 `surface2`）与高对比度激活计数（`foreground`），切入**全局待处理**时隐藏冗余工作区标题栏。
  - Split Global Inbox rows into a muted workspace eyebrow + 2-line primary subject headline, added a subtle action divider, differentiated primary vs. secondary/ghost buttons via host theme colors, and disabled trailing `marginLeft: "auto"` on compact mobile widths to prevent orphan wrapped archive buttons. · 将全局待处理条目拆分为弱化工作区眉标 + 双行主标题，增加操作区细分隔线并按宿主主题色拉开主/次操作层级，移动端窄屏取消归档按钮 `marginLeft: "auto"` 避免换行孤立右贴。
- **Compact Mobile Sidebar Cards · 移动端侧边栏工作区卡片紧致化**：
  - Tightened compact mobile workspace cards (`paddingVertical: 5.5`, `gap: 2`, `wsRightSlotCompact` `height: 18`, `wsTitle` `12.5px / 17`, `metaChipTextCompact` `11px / 15`) with Android `includeFontPadding: false` and `textAlignVertical: "center"` to eliminate top-heavy imbalance, gently muted mobile activity age (`opacity: 0.82`), and skipped empty `metaRow` containers when no metadata fields are visible. · 收紧移动端工作区卡片留白与行高（`paddingVertical: 5.5`、`gap: 2`、显式关闭 Android `includeFontPadding` 与垂直居中对齐）消除「上空下挤」，温和弱化移动端时间标签（`opacity: 0.82`），无可见元数据字段时跳过空 `metaRow` 占位。
  - Mounted the mobile More (`···`) hit target directly under `wsCardInner` (`38×36` + in-bounds `bottom: 4` on two-line cards, `38×29` + `top/bottom: 2` on single-line cards) with `metaRowCompact` right padding (`34dp`, total `43dp > 42dp`) so touch targets remain unclipped on iOS, bleed-free across adjacent cards on Android, and never obscure right-aligned `PR` chips while leaving desktop (`!compact`) unchanged. · 将移动端 More（`···`）按钮直挂 `wsCardInner` 并为 `metaRowCompact` 预留 `34dp` 右侧安全留白（总留白 `43dp > 42dp`），在保持桌面端零改动的同时避免 iOS 顶行热区截断、Android 单行卡邻卡串扰及遮挡右侧 `PR` 交互芯片。

### Install / Upgrade · 安装 / 升级

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.3.2
```

## v1.3.1 (2026-12-29)

### Highlights · 核心升级

- **Global Action Inbox Relocated to Task Board Top Scope Switcher · 全局待处理迁入右侧任务看板顶栏切换视图**：
  - Restored the left Aurora Status Sidebar to a pure workspace list with row-level aurora borders and live status micro-badges so inbox cards no longer crowd the first-screen viewport.
  - Added a compact two-option top scope switcher (**Current workspace / Global inbox** · **当前工作区 / 全局待处理**) to the right-hand Task Board header with a live pending-count badge, one-click approve/adopt/accept controls, clean empty-state guidance, and ghost-free live synchronization with the board.
  - Added a lightweight **Archive** (**归档**) cleanup action alongside **Accept** (**确认验收**) and **Inspect** (**前往查看**) on ready-to-review (`review`) cards in **Global inbox**, reusing server-side `boardArchiveMatterRpc` to clear stale cross-workspace cards directly without sending extra session messages (restorable anytime from **Archived**).
- **Tightened L0 2-Layer vs. 3-Layer Orchestration Routing · 收紧 L0 二层/三层分流口径**：
  - Refined L0 dispatch guidance (`server/matter/tools.ts`, `client/messages.ts`) so single-project parallel subtasks and small/medium single-project changes (including single-round CR) prefer 2-layer direct `role="worker"` dispatch (aggregated via shared `matterId`/`matterTitle` without an empty L1 shell), reserving persistent `role="lead"` L1 leads strictly for multi-project/cross-repo tracks, multi-phase large initiatives, or autonomous multi-round noise-firewall loops.
  - Clarified `DISPATCH_FALLBACK_GUIDANCE` (`server/matter/tools.ts`) to explicitly forbid falling back to built-in subagents (**禁内置子代理**), requiring `matter_spawn_agent` for all orchestration dispatches (falling back to `create_agent` only when `matter_spawn_agent` itself is unavailable).
- **2-Layer Multi-Wave Batch Merging, Dispatch-Order Alignment & Evidence Convergence · 2 层直派多波合批、子代理正序统一与交付证据按波次收敛**：2-layer direct-dispatched multi-wave `worker` runs now append continuously inside the bottom live card under the active `matterId`, deferring server-side settlement into a single summary completion card with wave-converged deliverable evidence; Task Board subagent lists (`batchMembers` / `subagents`) now follow the same ascending dispatch-time order (`createdAt` ascending) as the bottom live card so later waves append cleanly at the bottom. · 2 层直派多波次 `worker` 在底部活卡片内按未完结 `matterId` 连续追加，服务端延后合批收口落 1 张汇总完成卡并按波次收敛交付证据；右侧任务看板子代理列表（`batchMembers` / `subagents`）与底部活卡片统一为派发时间正序（早派在上、新波次向下追加）。
- **Two-Layer Completion Auto-Wakeup · 两层完工自动唤醒机制**：Hardened L0/L1 prompts and `matter_spawn_agent` descriptions/returns to require calling `subscribe_agent` immediately after every dispatch for native completion wakeup, and added a server-side 5-second idle-parent auto-wakeup fallback after batch settlement (coalescing multiple batches settled within the same grace window into one wakeup message) to prevent missed-call stalls with zero duplicate wakeups. · 强化 L0/L1 提示词与 `matter_spawn_agent` 描述及返回值，强约束每次派发后立即调用 `subscribe_agent` 建立原生完工唤醒；同时在服务端新增整批落卡后 5 秒空闲父会话自动唤醒兜底（同一宽限窗内落卡的多批次合并为单条唤醒消息），防止漏调卡住且零重复唤醒。
- **2-Layer Decision Card Routing to Main Session & Instant Working Transition · 2 层待决策卡路由主会话并即时切回运行中**：2-layer peer-worker decision cards in both the Task Board and Global Inbox now route **Adopt → Main** and follow-up replies to the parent L0 main session with the `matterId` reference; once sent, the server marks the matter adopted and immediately transitions it from `waiting_user` back to `working`, removing the pending decision item from Global Inbox without manual refresh. · 任务看板与全局待处理中的 2 层直派待决策卡现会将**按建议执行 → 主会话**及追问路由至父级 L0 主会话并携带 `matterId` 引用；发送成功后服务端立即标记采纳，将事项由 `waiting_user` 切回 `working` 并实时移出全局待处理列表。
- **Read-Only Sub-Repository & Unborn-HEAD Diff Fallback Panel · 嵌套子仓与无基线工作区只读 Diff 兜底面板**：Added a read-only **Sub-repo Diff** (`subrepo-diff`) main-pane workspace panel and server-side `boardInspectDiffRpc` router for completion cards and Task Board evidence bars; nested sub-repositories and 0-commit (`unborn_head`) workspaces automatically open the bounded read-only diff view with evidence/all scope switching and original file navigation, while standard single-repo workspaces keep opening Paseo's native `paseo/diff` panel unchanged, and relative sub-repository file links in chat streams, Task Board, and completion cards now automatically resolve and jump to the target line via read-only `boardResolveFileRpc`. · 为完成卡与任务看板交付证据条新增主工作区只读**子仓 Diff**（`subrepo-diff`）兜底面板与服务端 `boardInspectDiffRpc` 智能路由；嵌套子仓与 0-commit（`unborn_head`）无基线工作区自动切入有界只读 Diff 视图并支持证据/全部切换与原文件跳转，标准单仓工作区保持原生 `paseo/diff` 面板不变，同时主会话聊天流、任务看板与完成卡中的子仓相对文件路径点击现已通过只读 `boardResolveFileRpc` 自动解析并跳行直达。
- **Production Bug Fixes · 线上关键缺陷修复**：
  - **Multi-host duplicate inbox items (2→4) · 多在线 Host 下全局待处理重复（2→4 条）**：Scoped the subscription to the actual host backing the current surface and added `itemId`-keyed fallback deduplication in the multi-host aggregation output layer.
  - **Raw internal workspace IDs (`wks_...`) in inbox titles · 全局待处理标题露出裸内部 ID（`wks_...`）**：Resolved real workspace names consistently via Paseo's native `WorkspaceRef` and `useWorkspaces()`, falling back cleanly to the matter title when unresolved.
  - **Stale L2 Worker failures locking "Verification failed" · 早期 L2 Worker 历史失败永久锁死「验证失败」**：Adopted time/batch convergence semantics across deliverable evidence aggregation and acceptance summaries—when the latest valid verification batch passes, the status converges to passed while retaining strict single-veto failure within the same concurrent batch—and hardened multi-turn single-session `extractDeliverableEvidence` parsing.
  - **Superseded child errors locking matter/tree/pill & `done` cards leaking into "Ready to review" · 历史子代理失败锁死主线/活跃树/底部胶囊与「已完结」混入「待验收」**：Cleared stale error state on resumed/recovered agents (`host-agent-cache`, `board-engine`, `subagent-tree`, `status/model`), automatically superseded historical child failures once the parent/lead recovers via a newer turn, replacement wave, or `matter_update` (while preserving unrecovered, same-wave, and newer failures), and fixed `buildMatterAcceptanceSummary` / `partitionBoardMattersV21` so `done` matters never set `readyForAcceptance: true` or render under the **Ready to review** section.

### Install / Upgrade · 安装与升级

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.3.1
```

---

## v1.3.0 (2026-12-29)

### Highlights · 核心升级

- **Deliverable Evidence Loop, Native File/Diff Jumps & Inline Acceptance · 交付证据闭环、原生文件/Diff 验收台与内联验收**：
  - Added bounded multi-round server-side deliverable evidence collection with timeline read timeout protection and retry limits.
  - Completion cards now stream real-time deliverable evidence, jump directly to Paseo's native `paseo/file` and `paseo/diff` panels (with clear fallback guidance when cross-workspace targets are unavailable), and support inline **Accept** / **Return for evidence** (**确认验收 / 退回补证**) backed by `resolutionToken` concurrency validation while strictly preserving the pure peer-Worker aggregate card safety boundary.
- **Global Inbox Performance, Review Items, Single-Write-Source Approvals & Smart Notifications · 全局行动收件箱性能止血、待验收补齐与智能通知**：
  - Filtered high-frequency `live-activity` noise with debounced coalescing, narrowed scans to active/unarchived workspaces, and fixed disconnect keep-alive and periodic reconciliation when only the Global Action Inbox is open.
  - Added `review` items to the Global Action Inbox with strict priority `approval > error > decision > review` (**审批 > 异常 > 待决策 > 待验收**), surfacing deliverable summaries/evidence with one-click **Accept** (**确认验收**) and direct navigation.
  - Unified approvals across the Task Board, live subagent tree, and Status Sidebar onto a single server-side write-source RPC (`boardRespondPermissionRpc`).
  - Expanded native notifications to 4 deduplicated, throttled categories (**approval / error / decision / review** · **审批 / 异常 / 决策 / 待验收**) while enforcing the L1 noise firewall.
- **Stability Hardening & Web/Native Fixes · 稳定性护城河与 Web/Native 双端体验修复**：
  - Hardened `MatterBoardStore` with 600 ms write-flush debouncing, 60 s `pruneData` throttling, elimination of unnecessary baseline disk writes for ordinary sessions, and corrected archived soft-cap accounting.
  - Web fixes: short-circuited streaming DOM mutation observation, added CSS Color 4 color parsing and word-boundary dark-theme detection to avoid false positives, ensured zero-FOUC multi-consumer dense chat typography leasing, and prevented right-edge overflow of the text-selection overlay on `<314px` narrow viewports.
  - Native fixes: complete renderer teardown when the dense main-chat typography main toggle is disabled, uniform Markdown table column widths to prevent misalignment, copy-timer cleanup to prevent leaks, and safe cross-platform monospace font mapping.
- **Settings & Prompt/Tool Slimming · 设置页与提示词大瘦身**：
  - Converged the Settings first screen to **7 core controls** + **1 default-collapsed "Advanced orchestration (concurrency & role models)" drawer** (lazy-loading host providers/models only on first expand), folded the live subagent tree into `enableMatterBoard`, kept `enableSelectionBar` independent (desktop selection toolbar and mobile quick quote continue quoting and annotating into the main conversation when side chats are disabled, hiding only **Ask in side chat**), and moved sidebar density presets (**Compact / Standard / Full** + **Custom** badge + **Reset to default**) to the top of the Status Sidebar header's **Display settings** modal with 13 low-frequency card fields tucked into a default-collapsed **Custom card fields** drawer.
  - Converged plugin settings storage from 4 stores to **3** (`preferences` device preferences including dense main-chat typography, `sidebar_display` sidebar display, and host `matter-orchestration` with `enableVisualReplies` as single source of truth), with seamless zero-error migration from v1.2 legacy configs.
  - Converged server-side agent tools from 5 to **3** (`render_visual` retaining all 11 `--paseo-*` theme variables with single-source deduplication, `matter_update` adding `clearAttention: true` and retained on L0 for 2-layer direct-dispatch closeout, and `matter_spawn_agent` directly reporting live `maxL1Concurrency` / `maxL2Concurrency` caps on concurrency rejections), reduced L0/L1 system prompts and tool descriptions by over 45%, stopped mounting `render_visual` on L2 workers, consolidated 4 duplicate server lifecycle hooks, retired the redundant legacy side-chat command alias, and cleaned up dead `review-result` paths (keeping `/side` and `/visual-demo` intact).

### Install / Upgrade · 安装与升级

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.3.0
```

---

## v1.2.0 (2026-12-28)

### Highlights · 核心升级

- **Dense Main-Chat Hierarchy (Web & Native) · 主会话高密精排（桌面/网页 + 移动端原生）**：
  - Follows Paseo's active light/dark theme 100% via host CSS variables and `color-mix()` without overriding or switching the app's global theme.
  - Establishes a 3-tier contrast hierarchy: 100% headings, bold takeaways, and accent-bar conclusion callouts > 78% softened body text > flush-aligned `1.5px` neutral left rails for collapsed tool/process rows (full AA readability, zero double borders on expanded cards or nested `tool-call-group` badges, errors and pending approvals exempt).
  - Distinguishes 3 link tracks (external links with soft underline + `↗`, neutral monospace local file/code chips that accent on hover, and anchor links), tightens tables with `tabular-nums`, and aligns user bubbles with Prism quote cards.
  - Desktop/Web uses a centralized live CSS lease (`client/host-compat/chat-typography.ts`); iOS/Android native enhances completed assistant replies with a React Native Markdown renderer (`client/native-chat-renderer.tsx`) that automatically falls back to host `<Markdown>` for complex blocks.
  - Adds a main toggle, 3 density modes (**Tight / Efficient / Balanced** · **超密 / 高效 / 均衡**), and a default-collapsed fine-tune group (4 switches) in Settings.
- **Mobile Native Stability, Side-Chat Reuse & Navigation Fixes · 移动端稳定修复、旁聊复用与跨仓导航**：
  - Guarded `Intl.RelativeTimeFormat` and `Intl.NumberFormat` constructors with bilingual fallbacks so Android Hermes runtimes without full ICU no longer crash when opening the Side Chat sheet or formatting progress/demos.
  - Improved empty side-chat reuse across parent turn progression and transient probe errors, and hardened cross-workspace tab navigation and legacy panel cleanup.
- **Cross-Platform Visual Source Copy & Architecture Hardening · 可视化全端源码复制与架构优化**：
  - Visual Card Source Modal now supports cross-platform `copyText` fallback on iOS/Android in addition to Desktop/Web clipboard copy.
  - Replaced `MatterBoardStore` permanent `diskContent` heap copy and full-file disk re-reads on every 150ms flush with `fs.stat` bigint fingerprinting (`ino` / `size` / `mtimeNs` / `ctimeNs`), preserving external-edit merging and corrupted-file overwrite protection.
  - Added a 512-entry LRU cap to `memorySessionMeta` with cleanup on `dispose()`, and unified duplicated `matter.*` label constants from `shared/matter-domain.ts`.

### Promo Videos & Media Assets · 宣传视频与演示素材

- [16:9 Widescreen Promo Video (`prism-wide-16x9.mp4`)](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/prism-wide-16x9.mp4)
- [9:16 Vertical Promo Video (`prism-wechat-9x16.mp4`)](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/prism-wechat-9x16.mp4)
- Feature GIFs & Clips: [Dense Main-Chat Hierarchy](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-4-dense-chat.gif) · [Global Action Inbox](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-1-global-inbox.gif) · [Forked Side Chat](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-2-side-chat.gif) · [Deliverable Evidence](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-3-evidence-accept.gif)
- All covers and MP4/GIF assets are attached to the [v1.2.0 GitHub Release](https://github.com/lingtong752/paseo-prism/releases/tag/v1.2.0).

### Install / Upgrade · 安装与升级

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.2.0
```

---

## v1.1.0 (2026-12-27)

### Highlights · 核心升级

- **Global Action Inbox & Multi-Workspace Awareness · 跨仓全局行动收件箱**：
  - Each online host maintains a single lightweight global inbox subscription (`boardGlobalInboxSubscribeContract` / `boardGlobalInboxRpc`), eliminating blind spots for unopened workspaces across the Aurora Status Sidebar, native workspace badges, and a collapsible top **Global Action Inbox** (`allow` / `deny`, adopt recommendations, and direct cross-workspace navigation).
  - Status grouping sorts by severity (`permission > error > running > unread > idle`).
- **Task Board v2.1 & Deliverable Evidence Acceptance · 任务看板 v2.1 与交付证据验收**：
  - Unified Matter domain model (`Matter` / `Agent` / `Turn` / `Batch` / `Result`), five mutually exclusive sections (**Needs Attention → In Progress → Ready for Review → Done → Archived**), and strict peer-worker batch container semantics.
  - Deterministic deliverable evidence extraction (changed files, verification commands, test summary, verification status) displayed on review cards and completion cards, with **Accept** and **Return for Revision** (`boardAcceptDeliverableRpc`).
  - Side-by-side **Allow / Deny** inline approvals in both the Task Board and the live subagent tree, plus turn-verified **Stop All** (`expectedTurns` check & post-stop verification).
- **Execution Panel, Dynamic 1/2/3-Layer Routing & Server Hardening · 统一执行面板与服务端加固**：
  - Live subagent tree summarizes the entire batch purpose as a natural sentence, preserves completed siblings across main-session interjections, and supports safe cross-workspace jumping with explicit error/timeout feedback.
  - Event-driven `HostAgentDirectoryCache` (zero 4s idle polling), atomic JSON persistence for completion batches and pending visual queues across hot reloads/restarts, idempotent store self-healing with lazy indexes, and strict worker/subagent tool isolation.
- **Mobile Web Quick-Quote, In-Place Visual Repair & Settings Convergence · 手机 Web 引用、可视化原地修复与设置收敛**：
  - Enabled the composer **Quote** pill on narrow/mobile Web (`compact`) in addition to native mobile, plus automatic side-chat close on bring-back.
  - Visual card **One-Click Repair** now preserves the original card `id` so `render_visual` overwrites the broken card in place.
  - Collapsed sidebar fine-grained options into a default-folded advanced section with custom count summary & one-click reset, alongside collapsible concurrency and model sections.

### Promo Videos & Media Assets · 宣传视频与演示素材

- [16:9 Widescreen Promo Video (`prism-wide-16x9.mp4`)](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/prism-wide-16x9.mp4)
- [9:16 Vertical Promo Video (`prism-wechat-9x16.mp4`)](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/prism-wechat-9x16.mp4)
- Feature GIFs & Clips: [Global Action Inbox](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/gif-1-global-inbox.gif) · [Forked Side Chat](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/gif-2-side-chat.gif) · [Deliverable Evidence](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/gif-3-evidence-accept.gif)
- All covers and MP4/GIF assets are attached to the [v1.1.0 GitHub Release](https://github.com/lingtong752/paseo-prism/releases/tag/v1.1.0).

### Install / Upgrade · 安装与升级

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.1.0
```

---

## v1.0.0 (2026-12-23)

- Initial consolidated release of Prism (forked side chats, inline quote & annotate, themed visual cards, aurora status sidebar, and multi-subagent task board).
