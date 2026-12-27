<p align="center">
  <img src="assets/icon.png" alt="" width="88">
</p>
<h1 align="center">Prism</h1>
<p align="center"><strong>Keep the main conversation focused.</strong></p>
<p align="center">
  A <a href="https://paseo.sh/">Paseo</a> plugin for forked side chats, visual cards, and tracking parallel agents.
</p>
<p align="center">
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#installation">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#data-and-permissions">Data and permissions</a>
</p>

![Prism in Paseo: the status sidebar on the left, an interactive chart and live subagent tree in the main conversation, and the task board on the right.](assets/screenshot-en.png)

> The command below installs the published `v1.1.0` release ([Release Notes](CHANGELOG.md) · [Promo Videos & Assets](https://github.com/lingtong752/paseo-prism/releases/tag/v1.1.0)). The feature guide and screenshots (`assets/screenshot-en.png` and `assets/screenshot-zh-CN.png`, captured on Paseo Web `0.22.4` at `1440×900`) reflect the current source tree. Narrow-viewport Web (`390×844`) has been verified; physical iOS/Android native device QA is still pending.

## Installation

Prism requires **Paseo 0.22.1 or later** and uses the agent providers already configured in Paseo.

Run this on the machine hosting your Paseo daemon. Install only sources you trust: the plugin's server code runs on that host.

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.1.0
```

You don't need to install npm dependencies to use Prism. Run `paseo plugin ls paseo-prism` to check that it is running. For a source archive, extract it on the host and pass its directory to `paseo plugin install /path/to/paseo-prism`. See the [Paseo marketplace review](https://github.com/getpaseo/plugins/pull/6896) for listing status.

### Try it in a main conversation

1. Run `/visual-demo` to insert an interactive chart without calling a model.
2. Try `/side How can we test the retry path?` to ask a follow-up in a separate chat. Bring the useful answer back to the main conversation when you're ready.
3. Open **Task Board** above the composer to see where parallel work is running and what needs your attention.

### Promo Videos & Live Demos (`v1.1.0`)

- **Full Promo Video (52s, Chinese captions + soundtrack)**: [16:9 Widescreen MP4](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/prism-wide-16x9.mp4) · [9:16 Vertical MP4](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/prism-wechat-9x16.mp4)
- **Short Clips**: [Global Action Inbox](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/clip-1-global-inbox.mp4) · [Forked Side Chat](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/clip-2-side-chat.mp4) · [Deliverable Evidence & Acceptance](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/clip-3-evidence-accept.mp4)

| Global Action Inbox | Forked Side Chat (`/side`) | Deliverable Evidence & Acceptance |
| :---: | :---: | :---: |
| ![Global Action Inbox](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/gif-1-global-inbox.gif) | ![Forked Side Chat](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/gif-2-side-chat.gif) | ![Deliverable Evidence](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/gif-3-evidence-accept.gif) |

## Features

> The current source tree implements the Matter domain model (`Matter` / `Agent` / `Turn` / `Batch` / `Result`) and unified state calculation, Task Board v2.1, atomic delivery-queue persistence, an event-driven host directory cache, and centralized Web compatibility in `client/host-compat/`. Type checking and automated unit and integration tests covering the core state machine, persistence, and boundary gates pass; real desktop and mobile rendering and touch verification remain pending.

### Above the composer

The **execution panel** shows the current plan and a two-level tree of L1 leads and L2 workers, summarizes the batch purpose as a natural sentence, preserves completed siblings across main-session interjections, and dynamically incorporates newly spawned subagents. You can expand or fold `Subtasks x/y` and `Agents x/y` independently. The initial layout depends on how many items are in each section. Folded subtasks show just the title, count and segmented progress bar.

Select a subagent’s title to open its conversation. The model, permission mode and timer are read-only. On narrow screens the model and mode move below the title. Pending approvals and errors show details in the main conversation.

Each successful section folds to its count, progress and elapsed time. Expand it again to see individual results. Once both finish, the panel also shows the total from the earliest known start to the last finish. Overlapping work counts once and approval waits count toward the total. Individual durations stay blank if the start is unknown.

- Fold the tree to save space. A pending approval still appears in a strip with its details. Inline approval requires a matching live request and details. If they change, open the conversation to review the new request.
- Inline approvals provide side-by-side **Allow** and **Deny** controls (same-workspace rows; cross-workspace rows stay read-only), and cross-workspace jumps surface explicit feedback if switching fails or times out.
- Stopping a foreground turn requires a second confirmation. The panel respects Reduce Motion.

### In the right-hand Task Board

Use `/dispatch <task>` to delegate work under **dynamic 1/2/3-layer orchestration**: small tasks stay directly in the main session; well-scoped parallel subtasks inside a single project dispatch `role="worker"` directly with a shared `matterId` and `matterTitle` for board aggregation without an empty middle layer; multi-project tracks or multi-round closed-loop work spawn a persistent `role="lead"` L1 lead per track as an autonomous noise firewall. While subagents are active, the main conversation stays in supervisor mode and delegates follow-up execution into the live tree. Automatic view prefers the focused conversation’s main thread when eligible.

Task Board v2.1 manages independent `Matter` records across five mutually exclusive sections (**Action required** → **Active** → **Ready to review** → **Done** → **Archived**) with zero duplication. It separates filled **Approval** (**Allow** / **Deny**) actions from outline **Decision** (**Adopt** / **Follow up**) actions, shows `N agents · M batches · K results` metadata and settled wall duration, and surfaces a **deliverable evidence bar** (verification badge, expandable changed-file list, and test summary) on cards and completion summaries. Review-ready matters support **Accept** or **Return for evidence** (sending structured feedback back to the executor); two-step Matter-level **Stop all** verifies live turn IDs before stopping and reports skipped turns or partial failures accurately. Manual reordering and cross-workspace / sibling archive linkage are supported. On pure peer-Worker aggregate cards (multiple `role="worker"` siblings sharing a `matterId` without an L1 lead), the board treats the card as a batch container—hiding card-level **Follow up**, **Open session**, **Adopt**, and **Return for evidence**—while keeping per-row session entry and inline approval controls. If the connection drops, select **Sync again** in the banner.

In the parent timeline, expand a **completion card** to read digests, jump to subagent conversations, **Retry** failed or stopped subagents, or jump to the **Task Board**. Failed batches open on the first error. The server uses an event-driven incremental directory cache and `timeline.subscribe` live streams (eliminating 4-second idle full scans) and atomically persists pending completion batches and visual cards across hot reloads or restarts.

### Side chats and quotes

Open a side chat in Explorer from either a main conversation (L0) or an L1 Matter Lead with `/side`, `/btw`, or `Mod+Alt+A`. Side chats stay out of the task board and subagent counts, and Web unread badges persist across reloads. To archive empty chats, choose **Clean up** in the side chat list. Prism rechecks each chat before archiving it. Cleanup is manual.

Select text in an assistant reply on desktop or web to quote it, annotate it, or ask a side question. Prism tries a native composer attachment first and falls back to a draft pill. On Paseo 0.22.1, searching earlier replies from **+** returns empty until the host provides workspace context (text-selection quotes still work). Insert fallback quotes from the drawer or press Enter once on web. Review the draft and attachments, then send with Paseo’s native control.
On non-Web platforms (iOS/Android/native) and narrow/mobile Web viewports (`compact`), use the composer **Quote** pill to pick a recent assistant reply block to quote, annotate, or fork into a side chat.

### Visual cards and status sidebar

- **Visual cards** follow the Paseo theme. Use `/visual <topic>` for a chart, diagram, or preview, copy or export standalone themed HTML on desktop/web, or inspect raw HTML in the source modal on any platform. If a card hits a script, load, or CSP error, the inline notice provides **View source** and one-click **Fix in chat**, which carries the card’s stable `id` so `render_visual` replaces the broken card in place (legacy cards without an `id` degrade cleanly). If content still overflows at the minimum scale of `0.35`, scroll horizontally or open the original-size modal. Prism limits HTML to 46 KB (46,000 bytes) and the complete timeline item to 64 KiB (65,536 UTF-8 bytes) after `JSON.stringify`, including the ID, metadata, and JSON escaping. If a turn fails or is cancelled, Prism discards that turn’s unpublished cards from the queue.
- Choose **Settings → Sidebar → Sidebar view → Status sidebar** to group workspaces by project, host, or status (sorted by severity: `permission > error > running > unread > idle`). Each online host maintains a single lightweight global inbox subscription that delivers live Matter signals for **all workspaces—including unopened ones**—to status cards, native sidebar workspace badges, and a compact collapsible **Global Action Inbox** at the top of the sidebar (hidden when empty; supports inline **Allow** / **Deny**, **Adopt**, and cross-workspace jump). State is scoped by host and workspace. High-contrast badges show activity alongside optional PR, check, and service indicators. The two stars run about 180° apart. Breathing mode cycles every 2100 ms. The sidebar respects Reduce Motion. You can switch back to the default sidebar at any time.

## Settings and language

1. Open **Settings → Plugins → Prism** to turn core features on or off at the top (disabling visual replies syncs to the server to stop tool injection), with detailed sidebar display toggles folded into a collapsible advanced section (showing customization count and one-click reset).
2. Configure **L1 task lead** and **L2 worker** defaults inside collapsible concurrency and advanced model sections:
   - **Inherit:** spawned agents reuse the caller's provider, model, mode, and thinking level.
   - **Custom:** pick a separate provider, model, mode, or thinking level from those configured in your Paseo daemon.
3. Set the optional **Max concurrent L1 matter leads** (`maxL1Concurrency`, `0` for unlimited or `1–50` to cap active `role="lead"` tracks per L0 session) and **Max concurrent workers per session** (`maxL2Concurrency`, `0` for unlimited or `1–50` to cap active `role="worker"` children per L0 or L1 session and run excess work in batches). Orchestration guidance is injected dynamically by the server, so no separate Skill installation is needed.

The interface follows **Settings → Language** in Paseo. English and Simplified Chinese switch without reloading the plugin. Conversation history, agent output, and custom content stay in their original language.

## Data and permissions

- **Provider access** includes sent quotes and excerpts from the parent conversation. When Git is available on the host, a side chat may also include the current branch and a working tree status summary, including filenames. Check for sensitive information before sharing.
- **Side chat context** has a 48K budget (48,000 Unicode code points). Even a single oversized entry keeps its beginning and end. A `<parent-reference>` fence marks excerpts as read-only reference material. Prism masks recognized sensitive parameters. Prism verifies the side chat’s link to its parent before reading parent history and warns when the available history may be incomplete.
- **Local storage:** Task board state (`matter-board-state.json`) and persistent delivery queues (`pending-completion-batches.json`, `pending-visual-queue.json`) are stored locally under `~/.paseo/plugin-data/paseo-prism/` (respecting `PASEO_HOME`). Preferences use Paseo's local plugin settings store. Prism requires no separate account or API key and sends no telemetry.
- **Visuals:** HTML cards render in Paseo's sandboxed viewer. Keep them self-contained, without external assets.

See the [plugin overview](OVERVIEW.md) for more on capabilities, data access, and limits.

## Development & Verification

### Project structure

```text
paseo-prism/
├── paseo-plugin.json               # Plugin manifest, compatibility & i18n metadata
├── index.client.tsx                # Client entry (sidebar, panels, pills, commands, settings)
├── index.server.ts                 # Server entry (RPCs, hooks, visual & matter services)
├── client/
│   ├── host-compat/                # Centralized Web DOM, style leases, observers & host adapters
│   ├── companion/                  # Side chats, text selection, quote drawer
│   ├── visual/                     # Sandboxed themed HTML visual cards, HTML export & demo
│   ├── matter/                     # Execution panel, Task Board v2.1, global inbox store, shared clock & completion cards
│   └── status/                     # Status sidebar view, persisted unread badges & animated borders
├── server/
│   ├── atomic-json-store.ts        # Serialized write chain & atomic temp+rename helper
│   ├── fork-context.ts             # Side chat context & parent history excerpts
│   ├── visual-queue.ts             # Persistent visual card queue
│   └── matter/                     # Incremental host cache, board engine, Store v2, global inbox, deliverable evidence & archive linkage
├── shared/                         # Matter domain model, unified state derivation, Zod RPC contracts & settings
├── skills/matter-board/            # Reference dynamic 1/2/3-layer Skill docs (not packaged in releases; no automatic installer)
└── tests/                          # Automated unit and integration tests (state machine, persistence & boundary gates)
```

### Local build, test & hot reload

`@getpaseo/plugin` 0.22.1 requires `zod` 4.6.7 as a peer. Prism pins the same version for development. Clean installs passed type checking and the full test suite on Node.js 22.24.0 (npm 10.9.9) and 24.14.1 (npm 11.11.0).

Run these commands in a fresh checkout without `node_modules`. Check that Prism and the SDK resolve to the same `zod@4.6.7`.

```bash
npm install --ignore-scripts --no-package-lock
npm ls zod --all
npm run typecheck
npm test
```

Install from your local checkout and reload after edits without restarting the daemon:

```bash
paseo plugin install "$(pwd)"
npm run typecheck && paseo plugin reload paseo-prism
```

## Third-Party Notices & License

Prism is licensed under the [MIT License](LICENSE). The task board and reference Skill include work adapted from [paseo-matter-board](https://github.com/immrk/paseo-matter-board). See [third-party notices](THIRD_PARTY_NOTICES.md).
