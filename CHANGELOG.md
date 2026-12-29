# Changelog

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
