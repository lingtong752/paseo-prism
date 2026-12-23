<p align="center">
  <img src="assets/icon.png" alt="" width="88">
</p>
<h1 align="center">Prism</h1>
<p align="center"><strong>Keep the main conversation focused.</strong></p>
<p align="center">
  A <a href="https://paseo.sh/">Paseo</a> plugin for side chats, independent code review, and tracking parallel agents.
</p>
<p align="center">
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#installation">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#data-and-permissions">Data and permissions</a>
</p>

![Prism in Paseo: the status sidebar on the left, an interactive chart and live subagent tree in the main conversation, and the task board on the right.](assets/screenshot-en.png)

## Installation

Prism requires **Paseo 0.22.1 or later** and uses the agent providers already configured in Paseo. For code review, `git` must be available on the host and the workspace must be a Git repository.

Run this on the machine hosting your Paseo daemon. Install only sources you trust: the plugin's server code runs on that host.

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.0.2
```

You don't need to install npm dependencies to use Prism. Run `paseo plugin ls paseo-prism` to check that it is running. For a source archive, extract it on the host and pass its directory to `paseo plugin install /path/to/paseo-prism`. See the [Paseo marketplace review](https://github.com/getpaseo/plugins/pull/6896) for listing status.

### Try it in a main conversation

1. Run `/visual-demo` to insert an interactive chart without calling a model.
2. Try `/side How can we test the retry path?` to ask a follow-up in a separate chat. Bring the useful answer back to the main conversation when you're ready.
3. Open **Task Board** above the composer to see where parallel work is running and what needs your attention.

## Features

### Workspace layout

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                              Paseo Workspace                               │
│                                                                            │
│  Left · Status Sidebar   Center · Main Conversation   Right · Explorer     │
│  ─────────────────────   ──────────────────────────   ───────────────────  │
│  • Group by project,     • /visual & /visual-demo     • /side, /btw        │
│    host, or status         themed interactive cards     forked side chats  │
│  • Animated borders      • /review & /review branch   • Task Board         │
│    for running tasks       cross-model AI review        Active / Done /    │
│  • PR, check & service   • Inline quote & annotate      Archived matters   │
│    status badges         • Live subagent tree +       • Upward approval &  │
│                            completion summary cards     error bubbling     │
└────────────────────────────────────┬───────────────────────────────────────┘
                                     │
                 ┌───────────────────┴───────────────────┐
                 ▼                                       ▼
      Settings → Plugins → Prism              Bundled Skill (Optional)
      • Toggle features on/off                • skills/matter-board/
      • L1/L2 model & mode overrides          • L0 → L1 → L2 workflow rules
      • Max L2 concurrency (0 or 1–50)        • Explicit opt-in sync
```

| Feature | What it does |
| --- | --- |
| **Side chats** | Use `/side`, `/btw`, or `Mod+Alt+A` to open a chat in Explorer with context from the main conversation. Side chats stay out of the task board and subagent counts. |
| **Quotes and notes** | On desktop and web, select text in an assistant reply to quote it, add a note, or ask about it in a side chat. Search older replies from the composer's **+** menu. On mobile, use the quote drawer to insert or send staged quotes. |
| **Independent AI review** | Run `/review` for uncommitted changes or `/review branch` for changes against the base branch. The **AI review** control lets you pick a different model. Findings appear in the main conversation; you decide which fixes to send back. |
| **Visual cards** | Use `/visual <topic>` to ask the agent for a chart, diagram, or preview in the conversation. Cards follow Paseo's light or dark theme and can open in a larger view. |
| **Parallel work** | Track progress and approvals in **Task Board**. Open the relevant conversation, mark tasks done, or archive finished work. The live subagent tree shows elapsed time above the composer, and completed work gets a summary card. `/dispatch <task>` asks the current agent to delegate independent work. |
| **Status sidebar** | Group workspaces by project, host, or status. Animated borders mark running workspaces, and badges can show pull requests, checks, or services. In **Settings → Sidebar → Sidebar view**, choose **Status sidebar**, or switch back to the default at any time. |

## Settings, Skill, and language

1. Open **Settings → Plugins → Prism** to turn individual features on or off.
2. Configure **L1 task lead** and **L2 worker** defaults:
   - **Inherit:** spawned agents reuse the caller's provider, model, mode, and thinking level.
   - **Custom:** pick a separate provider, model, mode, or thinking level from those configured in your Paseo daemon.
3. Set **Max L2 Concurrency** (`0` for unlimited parallel workers, or `1–50` to run workers in batches).
4. **Optional `matter-board` Skill:** Prism won't install it until you explicitly confirm in Settings. Syncing copies `skills/matter-board/` into local agent skill directories (`~/.agents/skills`, `~/.claude/skills`, `~/.gemini/config/skills`) and skips existing user-authored copies. You can also copy or symlink `skills/matter-board/` manually.

The interface follows **Settings → Language** in Paseo. English and Simplified Chinese switch without reloading the plugin. Conversation history, agent output, and custom content stay in their original language.

## Data and permissions

- **Agent providers:** Side chats can send excerpts from the main conversation to the selected provider. AI review reads Git changes on the host and sends the diff to the chosen reviewer model. Quotes you send become part of the conversation.
- **Local storage:** Task board state is stored locally at `~/.paseo/plugin-data/paseo-prism/matter-board-state.json` (respecting `PASEO_HOME`). Preferences use Paseo's local plugin settings store. Prism requires no separate account or API key and sends no telemetry.
- **Visuals:** HTML cards render in Paseo's sandboxed viewer. Keep them self-contained, without external assets.

See the [plugin overview](OVERVIEW.md) for more on capabilities, data access, and limits.

## Development & Verification

### Project structure

```text
paseo-prism/
├── paseo-plugin.json               # Plugin manifest, compatibility & i18n metadata
├── index.client.tsx                # Client entry (sidebar, panels, pills, commands, settings)
├── index.server.ts                 # Server entry (RPCs, hooks, review & matter services)
├── client/
│   ├── companion/                  # Side chats, text selection, quote drawer
│   ├── review/                     # Independent AI code review pill & result card
│   ├── visual/                     # Sandboxed themed HTML visual cards & demo
│   ├── matter/                     # Task board panel, subagent tree & completion cards
│   └── status/                     # Status sidebar view, badges & animated borders
├── server/                         # Fork context & matter board engine, store, archive sync, tools
├── shared/                         # Zod RPC contracts & settings schemas
├── skills/matter-board/            # Optional cross-agent L0 → L1 → L2 Skill package
└── tests/                          # Unit and integration tests
```

### Local build, test & hot reload

From the repository root, with Node.js 22 and npm:

```bash
npm install --ignore-scripts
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
