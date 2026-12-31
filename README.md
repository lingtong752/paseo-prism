<p align="center">
  <img src="assets/icon.png" alt="" width="88">
</p>
<h1 align="center">Prism</h1>
<p align="center"><strong>Keep the main conversation focused.</strong></p>
<p align="center">
  A <a href="https://paseo.sh/">Paseo</a> plugin for dense main-chat hierarchy, forked side chats, visual cards, global action inbox, and parallel agent tracking.
</p>
<p align="center">
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#installation">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#data-and-permissions">Data and permissions</a>
</p>

![Prism in Paseo: the status sidebar on the left, an interactive chart and live subagent tree in the main conversation, and the task board on the right.](assets/screenshot-en.png)

> The command below installs the published `v1.3.2` GitHub Release ([Release Notes](CHANGELOG.md) · [Promo Videos & Assets](https://github.com/lingtong752/paseo-prism/releases/tag/v1.2.0)), matching the feature guide below. Screenshots (`assets/screenshot-en.png` and `assets/screenshot-zh-CN.png`) were captured on Paseo Web `0.22.4` at `1440×900`. Narrow-viewport Web (`390×844`) has been verified; full physical iOS/Android native QA coverage is ongoing.

## Installation

Prism requires **Paseo 0.22.1 or later** and uses the agent providers already configured in Paseo.

Run this on the machine hosting your Paseo daemon. Install only sources you trust: the plugin's server code runs on that host.

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.3.2
```

You don't need to install npm dependencies to use Prism. Run `paseo plugin ls paseo-prism` to check that it is running. For a source archive, extract it on the host and pass its directory to `paseo plugin install /path/to/paseo-prism`. See the [Paseo marketplace review](https://github.com/getpaseo/plugins/pull/7635) for listing status.

### Try it in a main conversation

1. Run `/visual-demo` to insert an interactive chart without calling a model.
2. Try `/side How can we test the retry path?` to ask a follow-up in a separate chat. Bring the useful answer back to the main conversation when you're ready.
3. Open **Task Board** above the composer to track parallel work in the current workspace or switch its top bar to **Global inbox** for cross-workspace actions.
4. Open **Settings → Plugins → Prism → Dense main chat typography** and switch between **Tight / Efficient / Balanced** densities to sharpen visual hierarchy without changing your Paseo theme.

### Promo Videos & Live Demos (`v1.2.0`)

- **Full Promo Video (52s, Chinese captions + soundtrack)**: [16:9 Widescreen MP4](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/prism-wide-16x9.mp4) · [9:16 Vertical MP4](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/prism-wechat-9x16.mp4)
- **Short Clips**: [Dense Main-Chat Hierarchy](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/clip-4-dense-chat.mp4) · [Global Action Inbox](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/clip-1-global-inbox.mp4) · [Forked Side Chat](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/clip-2-side-chat.mp4) · [Deliverable Evidence & Acceptance](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/clip-3-evidence-accept.mp4)

| Dense Main-Chat Hierarchy | Global Action Inbox |
| :---: | :---: |
| ![Dense Main-Chat Hierarchy](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-4-dense-chat.gif) | ![Global Action Inbox](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-1-global-inbox.gif) |
| **Forked Side Chat (`/side`)** | **Deliverable Evidence & Acceptance** |
| ![Forked Side Chat](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-2-side-chat.gif) | ![Deliverable Evidence](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-3-evidence-accept.gif) |

## Features

> The `v1.3.2` source tree implements Dense Main-Chat Hierarchy (Web & Native), the Matter domain model (`Matter` / `Agent` / `Turn` / `Batch` / `Result`) and unified state calculation, Task Board v2.1 with its top **Current workspace / Global inbox** scope switcher (`approval > error > decision > review`), review-card quick archiving, and unified single-write-source approvals, bounded multi-round deliverable evidence with latest-valid-batch verification convergence and native `paseo/file` / `paseo/diff` jumps and inline acceptance, single-host inbox subscriptions with `itemId` deduplication and native `WorkspaceRef` name resolution, compact mobile workspace sidebar cards, 4-category smart notifications, atomic delivery-queue persistence, an event-driven host directory cache, and centralized Web compatibility in `client/host-compat/`. Type checking and automated unit and integration tests covering the core state machine, typography gates, persistence, and host boundary gates pass; real desktop and mobile rendering and touch verification remain pending.

### Dense Main-Chat Hierarchy

Long agent replies and multi-step tool runs often blend into flat walls of text where key conclusions vanish under process noise. Prism's **Dense Main-Chat Hierarchy** raises information density and scanability without overriding or switching Paseo's global theme:

- **100% Host Theme Derivation**: Every surface tint, hairline border, softened body color, and accent callout bar derives dynamically from Paseo's active CSS variables via `color-mix()` and opacity—adapting seamlessly to built-in light, dark, and custom themes.
- **Three-Tier Visual Hierarchy (Dense, Not Inflated)**:
  - **Tier 1 — High Focus (100% foreground)**: Headings, bold takeaways, table headers, and accent-bar `blockquote` callouts stand out immediately; errors and pending approvals stay exempt from dimming.
  - **Tier 2 — Clean Body (~78% softened foreground)**: Tight line height with adjacent spacing, compact tables with `tabular-nums`, refined fenced code blocks, and slim user bubbles aligned with Prism quote cards.
  - **Tier 3 — Quiet Process Rails**: Collapsed top-level tool/process rows strip heavy boxes, zero negative horizontal margins, and align flush along a `1.5px` neutral left rail at full AA readability—with zero double borders on expanded tool cards or nested `tool-call-group` badges.
- **Three-Track Link Styling & Sub-Repo File Chip Resolution**: External links use a soft underline and `↗` cue; local file and code-path links render as neutral monospace chips (accented on hover); in-page anchors keep a distinct style. On Desktop/Web multi-repo workspaces, clicking local file chips inside a chat container automatically resolves nested sub-repo relative paths (with line-number jumps) via `boardResolveFileRpc` using container-anchored DOM matching (zero intrusion on single-repo workspaces and automatic native click replay when unresolved or open fails).
- **Cross-Platform Delivery & Safe Fallback**: Desktop/Web applies a centralized zero-FOUC multi-consumer CSS lease (`client/host-compat/chat-typography.ts`) with CSS Color 4 theme detection, zero DOM mutation, and full compatibility with text-selection quoting and host controls; iOS/Android native enhances completed assistant replies via a React Native Markdown renderer (`client/native-chat-renderer.tsx`) with uniform table column widths, safe cross-platform monospace font mapping, complete teardown when the main toggle is off, and automatic fallback to host `<Markdown>` for complex blocks.
- **Focused Settings**: One main toggle and three density presets (**Tight / Efficient (Recommended) / Balanced**), persisted in device `preferences` with fine-grained styling orchestrated uniformly by the selected preset and smooth zero-error upgrades from v1.2 legacy configs.

### Above the composer

The **execution panel** (controlled together with the right-hand board by **Task board and subagent coordination**, `enableMatterBoard`) shows the current plan and a two-level tree of L1 leads and L2 workers, summarizes the batch purpose as a natural sentence, preserves completed siblings across main-session interjections, and dynamically incorporates newly spawned subagents. You can expand or fold `Subtasks x/y` and `Agents x/y` independently. The initial layout depends on how many items are in each section. Folded subtasks show just the title, count and segmented progress bar.

Select a subagent’s title to open its conversation. The model, permission mode and timer are read-only. On narrow screens the model and mode move below the title. Pending approvals and errors show details in the main conversation.

Each successful section folds to its count, progress and elapsed time. Expand it again to see individual results. Once both finish, the panel also shows the total from the earliest known start to the last finish. Overlapping work counts once and approval waits count toward the total. Individual durations stay blank if the start is unknown.

- Fold the tree to save space. A pending approval still appears in a strip with its details. Inline approval requires a matching live request and details. If they change, open the conversation to review the new request.
- Inline approvals provide side-by-side **Allow** and **Deny** controls routed through the unified server-side single-write-source RPC (`boardRespondPermissionRpc`; same-workspace rows are actionable while cross-workspace rows stay read-only), and cross-workspace jumps surface explicit feedback if switching fails or times out.
- Stopping a foreground turn requires a second confirmation. The panel respects Reduce Motion.

### In the right-hand Task Board

Use `/dispatch <task>` to delegate work under **dynamic 1/2/3-layer orchestration**: small tasks stay directly in the main session; single-project parallel subtasks and small/medium single-project changes (including single-round CR) prefer 2-layer direct `role="worker"` dispatch with a shared `matterId` and `matterTitle` for board aggregation (no empty L1 shell); only multi-project/cross-repo tracks, multi-phase large initiatives, or work requiring autonomous multi-round noise-firewall loops spawn a persistent `role="lead"` L1 lead. While subagents are active, the main conversation stays in supervisor mode and delegates follow-up execution into the live tree. Automatic view prefers the focused conversation’s main thread when eligible.

Task Board v2.1 manages independent `Matter` records across five mutually exclusive sections (**Action required** → **Active** → **Ready to review** → **Done** → **Archived**) with zero duplication, and includes a compact **Current workspace / Global inbox** top scope switcher (with a live pending-count badge) for cross-workspace triage. In **Global inbox** view, items from **all workspaces—including unopened ones**—sort strictly by `approval > error > decision > review` via a single subscription to the surface's active host (with `itemId` fallback deduplication and native `WorkspaceRef` / `useWorkspaces()` name resolution), supporting one-click **Allow** / **Deny** approvals (via `boardRespondPermissionRpc`), **Adopt**, **Accept**, a lightweight **Archive** action on ready-to-review (`review`) cards alongside **Accept** and **Inspect** (reusing server-side `boardArchiveMatterRpc` to clear stale cross-workspace cards directly without sending extra session messages, restorable anytime from **Archived**), clean empty-state guidance, and direct cross-workspace navigation. The board separates filled **Approval** controls from outline **Decision** (**Adopt** / **Follow up**) actions, shows `N agents · M batches · K results` metadata and settled wall duration, and surfaces a **deliverable evidence bar** (verification badge, expandable changed-file list, and test summary) collected through bounded multi-round server extraction (with timeline read timeout protection, retry limits, and latest-valid-batch verification convergence while keeping strict single-veto failure within the same concurrent batch). Clicking changed files automatically resolves nested sub-repo relative paths (`boardResolveFileRpc`) before opening Paseo's native `paseo/file` panel; **View Diff** prefers native `paseo/diff` on normal single-repo workspaces and automatically falls back to Prism's read-only **Sub-repo Diff** panel (`paseo-prism/subrepo-diff` via `boardInspectDiffRpc`) for nested sub-repositories or 0-commit unborn-HEAD workspaces (surfacing clear guidance if a cross-workspace target or panel is unavailable). Review-ready matters support **Accept** or **Return** (sending structured feedback back to the executor) guarded by `resolutionToken` concurrency validation; two-step Matter-level **Stop all** verifies live turn IDs before stopping and reports skipped turns or partial failures accurately. Manual reordering and cross-workspace / sibling archive linkage are supported. On pure peer-Worker aggregate cards (multiple `role="worker"` siblings sharing a `matterId` without an L1 lead), the board keeps per-row session entry and inline approval controls while hiding card-level **Open session** and **Return for evidence**; when `parentAgentId` is present, 2-layer decision cards support **Adopt → Main** and **Follow up** routed directly to the parent main session (including cross-workspace routing via `parentWorkspaceId`) with immediate status linkage back to active, hiding those actions only when `parentAgentId` is absent. If the connection drops, select **Sync again** in the banner.

In the parent timeline, expand a **completion card** to read digests and real-time deliverable evidence, open changed files or workspace diffs directly in native `paseo/file` / `paseo/diff` views (with nested sub-repo path resolution and read-only `paseo-prism/subrepo-diff` fallback), perform inline **Accept** or **Return** (with `resolutionToken` conflict protection; pure peer-Worker aggregate cards omit card-level accept/return), jump to subagent conversations, **Retry** failed or stopped subagents, or jump to the **Task Board**. Failed batches open on the first error. The server uses an event-driven incremental directory cache and `timeline.subscribe` live streams (eliminating 4-second idle full scans) and atomically persists pending completion batches and visual cards across hot reloads or restarts.

### Side chats and quotes

Open a side chat in Explorer from either a main conversation (L0) or an L1 Matter Lead with `/side` or `Mod+Alt+A`. Side chats stay out of the task board and subagent counts, and Web unread badges persist across reloads. To archive empty chats, choose **Clean up** in the side chat list. Prism rechecks each chat before archiving it. Cleanup is manual.

Select text in an assistant reply on desktop or web to quote it, annotate it, or ask a side question. Prism tries a native composer attachment first and falls back to a draft pill. On Paseo 0.22.1, searching earlier replies from **+** returns empty until the host provides workspace context (text-selection quotes still work). Insert fallback quotes from the drawer or press Enter once on web. Review the draft and attachments, then send with Paseo’s native control.
On non-Web platforms (iOS/Android/native) and narrow/mobile Web viewports (`compact`), use the composer **Quote** pill to pick a recent assistant reply block to quote, annotate, or fork into a side chat. **Selection toolbar & mobile quick quote** (`enableSelectionBar`) stays independent from **Side chats**—turning off side chats keeps quoting and annotating to the main conversation intact on both desktop/web and mobile, hiding only **Ask in side chat**.

### Visual cards and status sidebar

- **Visual cards** follow the Paseo theme through all 11 `--paseo-*` theme variables (maintained in a single deduplicated source inside `render_visual`). Use `/visual <topic>` (or `/visual-demo` for an offline sample) for a chart, diagram, or preview, copy or export standalone themed HTML on desktop/web, or inspect and one-click copy raw HTML in the source modal on any platform (including iOS/Android). By default, L2 workers neither mount the `render_visual` tool nor inject its prompt hint (while L0/L1 and regular sessions keep them available). If a card hits a script, load, or CSP error, the inline notice provides **View source** and one-click **Fix in chat**, which carries the card’s stable `id` so `render_visual` replaces the broken card in place (legacy cards without an `id` degrade cleanly). If content still overflows at the minimum scale of `0.35`, scroll horizontally or open the original-size modal. Prism limits HTML to 46 KB (46,000 bytes) and the complete timeline item to 64 KiB (65,536 UTF-8 bytes) after `JSON.stringify`, including the ID, metadata, and JSON escaping. If a turn fails or is cancelled, Prism discards that turn’s unpublished cards from the queue.
- **Status sidebar**: Choose **Settings → Sidebar → Sidebar view → Status sidebar** to focus the left rail on a clean workspace list with row-level aurora borders and live status micro-badges grouped by project, host, or status (sorted by severity: `permission > error > running > unread > idle`), without stacking inbox cards at the top of the sidebar. Open **Display settings** in the Status Sidebar header to switch **Density preset** (**Compact / Standard / Full**, with a **Custom** badge and one-click **Reset to default**) at the top of the modal, or expand the default-collapsed **Custom card fields** drawer to fine-tune the 13 low-frequency card fields. A single lightweight global inbox subscription to the surface's active online host (filtering high-frequency `live-activity` noise with debounced coalescing, scanning only active/unarchived workspaces, applying `itemId` fallback deduplication, and maintaining disconnect keep-alive plus periodic reconciliation) delivers live Matter signals for **all workspaces—including unopened ones**—to left status rows and native sidebar workspace badges, while full cross-workspace action triage (**Global inbox**) lives in the right-hand Task Board's top scope switcher. State is scoped by host and workspace. High-contrast badges show activity alongside optional PR, check, and service indicators. The two stars run about 180° apart. Breathing mode cycles every 2100 ms. The sidebar respects Reduce Motion. You can switch back to the default sidebar at any time.
- **Smart notifications**: Native notifications cover 4 high-value event categories (**approval**, **error**, **decision**, and **review**) with TTL deduplication, per-target throttling, and strict L1 noise-firewall enforcement so intermediate worker chatter never interrupts the user.

## Settings and language

1. Open **Settings → Plugins → Prism**. The first screen converges to **7 core controls** plus **1 default-collapsed drawer**:
   - **Core features (4 toggles):** **Side chats**, **Selection toolbar & mobile quick quote** (`enableSelectionBar` stays independent—turning off side chats keeps main-conversation quoting and annotating working and only hides **Ask in side chat**), **Visual cards** (`enableVisualReplies`, backed by host `matter-orchestration` as the single source of truth so turning it off stops server-side `render_visual` injection), and **Task board and subagent coordination** (`enableMatterBoard`, which also includes the live subagent tree above the composer).
   - **Dense main chat typography (2 controls):** One main toggle and three density presets (**Tight / Efficient (Recommended) / Balanced**), stored in device `preferences`.
   - **Task Board · L1 / L2 Orchestration (1 toggle + 1 drawer):** **Enable smart routing and subagent tools** plus the default-collapsed **Advanced orchestration (concurrency & role models)** drawer. Its collapsed pill summarizes current L1/L2 limits and models, and host providers/models are lazily loaded only on first expansion:
     - **Concurrency limits:** Set **Max concurrent L1 matter leads** (`maxL1Concurrency`, `0` for unlimited or `1–50` per L0 session) and **Max concurrent workers per session** (`maxL2Concurrency`, `0` for unlimited or `1–50` per L0 or L1 session).
     - **Role models (L1 task lead & L2 worker):** Choose **Inherit** (reuse the caller's provider, model, mode, and thinking level) or **Custom** (override provider, model, mode, or thinking level from those configured in your Paseo daemon).
2. **Sidebar display presets** (**Compact / Standard / Full**, **Custom** badge, and **Reset to default**) live directly at the top of the **Display settings** modal in the left **Status Sidebar** header, with the 13 low-frequency card fields tucked inside a default-collapsed **Custom card fields** drawer.
3. **Converged storage & 3 server tools:** Plugin settings converge from 4 stores to **3** (`preferences` for device preferences including dense main-chat typography, `sidebar_display` for sidebar display prefs, and `matter-orchestration` for host orchestration including `enableVisualReplies` as the single source of truth), upgrading v1.2 legacy configs seamlessly without errors. Server-side agent tools converge from 5 to **3** (`render_visual`, `matter_update` with `clearAttention: true` and retained on L0 to close 2-layer direct-dispatch work, and `matter_spawn_agent` whose cap-exceeded errors directly report live `maxL1Concurrency` / `maxL2Concurrency` limits). Slimmed L0/L1 orchestration prompts and tool descriptions are injected dynamically by the server (L2 workers do not mount `render_visual`), so no separate Skill installation is needed.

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
│   ├── chat-typography-bridge.tsx  # Live settings bridge for dense main-chat typography
│   ├── monospace-font.ts           # Cross-platform safe monospace font mapping
│   ├── native-chat-markdown.ts     # Native dense Markdown parser & host theme color mixer
│   ├── native-chat-renderer.tsx    # iOS/Android completed-reply dense renderer (with native <Markdown> fallback)
│   ├── host-compat/                # Centralized Web DOM, CSS Color 4 theme detection, zero-FOUC CSS lease & observers
│   ├── companion/                  # Side chats, text selection, quote drawer
│   ├── visual/                     # Sandboxed themed HTML visual cards, HTML export & demo
│   ├── matter/                     # Execution panel, Task Board v2.1, global inbox store, shared clock & completion cards
│   └── status/                     # Status sidebar view, persisted unread badges & animated borders
├── server/
│   ├── atomic-json-store.ts        # Serialized write chain & atomic temp+rename helper
│   ├── fork-context.ts             # Side chat context & parent history excerpts
│   ├── visual-queue.ts             # Persistent visual card queue
│   └── matter/                     # Incremental host cache, board engine, Store v2, global inbox, deliverable evidence, smart notifications & archive linkage
├── shared/                         # Matter domain model, unified state derivation, 3 settings stores (preferences, sidebar_display, matter-orchestration) & Zod RPC contracts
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

## License

Prism is licensed under the [MIT License](LICENSE).
