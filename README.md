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

> The command below installs the published `v1.0.0` release. The feature guide describes the current source tree. Both `assets/screenshot-en.png` and `assets/screenshot-zh-CN.png` still show the earlier UI. They await recapture after testing on real desktop and mobile devices.

## Installation

Prism requires **Paseo 0.22.1 or later** and uses the agent providers already configured in Paseo.

Run this on the machine hosting your Paseo daemon. Install only sources you trust: the plugin's server code runs on that host.

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.0.0
```

You don't need to install npm dependencies to use Prism. Run `paseo plugin ls paseo-prism` to check that it is running. For a source archive, extract it on the host and pass its directory to `paseo plugin install /path/to/paseo-prism`. See the [Paseo marketplace review](https://github.com/getpaseo/plugins/pull/6896) for listing status.

### Try it in a main conversation

1. Run `/visual-demo` to insert an interactive chart without calling a model.
2. Try `/side How can we test the retry path?` to ask a follow-up in a separate chat. Bring the useful answer back to the main conversation when you're ready.
3. Open **Task Board** above the composer to see where parallel work is running and what needs your attention.

## Features

> The redesigned Task Board, parent history checks and coverage warnings, full card envelope limits, and queue cleanup after failed or cancelled turns have passed offline tests in the current source tree. Rendering and touch interactions still need testing on real desktop and mobile devices.

### Above the composer

The **execution panel** shows the current plan and a two-level tree of L1 leads and L2 workers. You can expand or fold `Subtasks x/y` and `Agents x/y` independently. The initial layout depends on how many items are in each section. Folded subtasks show just the title, count and segmented progress bar.

Select a subagent’s title to open its conversation. The model, permission mode and timer are read-only. On narrow screens the model and mode move below the title. Pending approvals and errors show details in the main conversation.

Each successful section folds to its count, progress and elapsed time. Expand it again to see individual results. Once both finish, the panel also shows the total from the earliest known start to the last finish. Overlapping work counts once and approval waits count toward the total. Individual durations stay blank if the start is unknown.

- Fold the tree to save space. A pending approval still appears in a strip with its details. Inline approval requires a matching live request and details. If they change, open the conversation to review the new request.
- Stopping a foreground turn requires a second confirmation. The panel respects Reduce Motion.

### In the right-hand Task Board

Use `/dispatch <task>` to delegate independent work. Automatic view prefers the focused conversation’s main thread when eligible.

The board uses the execution panel’s status colors and shows everyone in the current batch, including agents that finished or failed. In manual sort mode, use the up and down controls to move tasks within a group. If the connection drops, select **Retry** in the banner.

Open a conversation from the board, mark work done, or archive it. In the parent timeline, expand a completed batch and select **Summary** for a short conclusion or the title for the full conversation. Failed batches open on the first error. Live activity checks cover both `running` and `initializing` agents, throttled to once per agent every 5 seconds. In automatic view, a lone main session without subtasks stays quiet only when it has no pending approval, unresolved error, or explicit `matter_update` report.

### Side chats and quotes

Open a side chat in Explorer with `/side`, `/btw`, or `Mod+Alt+A`. Side chats stay out of the task board and subagent counts. To archive empty chats, choose **Clean up** in the side chat list. Prism rechecks each chat before archiving it. Cleanup is manual.

Select text in an assistant reply on desktop or web to quote it, annotate it, or ask a side question. Prism tries a native composer attachment first and falls back to a draft pill. On Paseo 0.22.1, searching earlier replies from **+** returns empty until the host provides workspace context (text-selection quotes still work). Insert fallback quotes from the drawer or press Enter once on web. Review the draft and attachments, then send with Paseo’s native control.

### Visual cards and status sidebar

- **Visual cards** follow the Paseo theme. Use `/visual <topic>` for a chart, diagram, or preview. If content still overflows at the minimum scale of `0.35`, scroll horizontally or open the original-size modal. Prism limits HTML to 46 KB (46,000 bytes) and the complete timeline item to 64 KiB (65,536 UTF-8 bytes) after `JSON.stringify`, including the ID, metadata, and JSON escaping. If a turn fails or is cancelled, Prism discards that turn’s unpublished cards from the queue.
- Choose **Settings → Sidebar → Sidebar view → Status sidebar** to group workspaces by project, host, or status. State is scoped by host and workspace. High-contrast badges show activity alongside optional PR, check, and service indicators. The two stars run about 180° apart. Breathing mode cycles every 2100 ms. The sidebar respects Reduce Motion. You can switch back to the default sidebar at any time.

## Settings, Skill, and language

1. Open **Settings → Plugins → Prism** to turn individual features on or off.
2. Configure **L1 task lead** and **L2 worker** defaults:
   - **Inherit:** spawned agents reuse the caller's provider, model, mode, and thinking level.
   - **Custom:** pick a separate provider, model, mode, or thinking level from those configured in your Paseo daemon.
3. Set **Max L2 Concurrency** (`0` for unlimited parallel workers, or `1–50` to run workers in batches).
4. **Optional `matter-board` Skill:** Prism won't install it until you explicitly confirm in Settings. Syncing copies `skills/matter-board/` into local agent skill directories (`~/.agents/skills`, `~/.claude/skills`, `~/.gemini/config/skills`) and skips existing user-authored copies. At startup, Prism refreshes only its own copies whose contents still match the last installation. Local edits are preserved. You can also copy or symlink `skills/matter-board/` manually.

The interface follows **Settings → Language** in Paseo. English and Simplified Chinese switch without reloading the plugin. Conversation history, agent output, and custom content stay in their original language.

## Data and permissions

- **Provider access** includes sent quotes and excerpts from the parent conversation. When Git is available on the host, a side chat may also include the current branch and a working tree status summary, including filenames. Check for sensitive information before sharing.
- **Side chat context** has a 48K budget (48,000 Unicode code points). Even a single oversized entry keeps its beginning and end. A `<parent-reference>` fence marks excerpts as read-only reference material. Prism masks recognized sensitive parameters. Prism verifies the side chat’s link to its parent before reading parent history and warns when the available history may be incomplete.
- **Local storage:** Task board state is stored locally at `~/.paseo/plugin-data/paseo-prism/matter-board-state.json` (respecting `PASEO_HOME`). Preferences use Paseo's local plugin settings store. Prism requires no separate account or API key and sends no telemetry.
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
│   ├── companion/                  # Side chats, text selection, quote drawer
│   ├── visual/                     # Sandboxed themed HTML visual cards & demo
│   ├── matter/                     # Execution panel, task board & completion cards
│   └── status/                     # Status sidebar view, badges & animated borders
├── server/
│   ├── fork-context.ts             # Side chat context & parent history excerpts
│   ├── visual-queue.ts             # Visual card queue
│   └── matter/                     # Board engine, storage, archive linkage & Skill sync
├── shared/                         # Zod RPC contracts & settings schemas
├── skills/matter-board/            # Optional cross-agent L0 → L1 → L2 Skill package
└── tests/                          # Unit and integration tests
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

Prism is licensed under the [MIT License](LICENSE). The task board and bundled Skill include work adapted from [paseo-matter-board](https://github.com/immrk/paseo-matter-board). See [third-party notices](THIRD_PARTY_NOTICES.md).
