# Changelog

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
