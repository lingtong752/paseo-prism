Prism extends Paseo with forked side chats, inline quote and annotation controls, independent cross-model code review, theme-aware visual cards, an optional status-flow workspace sidebar, and a high-density multi-subagent task board.

## What it does

- **Forked side chats (`/side`, `/btw`, `Mod+Alt+A`)**: Opens an isolated side conversation in Paseo's Explorer pane using a three-part parent context summary (up to 48K characters) plus `read_parent_history` and `get_parent_latest_updates` tools so tangential questions do not pollute the main thread. Side chats run as background helpers and stay excluded from native subagent counts and the task board.
- **Inline quote and annotate**: On desktop and web, selecting text inside an assistant reply opens a floating bar to quote, annotate, or branch into a side chat. Pending quotes collect in a composer pill and render as structured quote cards when sent. On mobile, staged quotes can be inserted into the composer or sent directly from the quote drawer, and historical replies remain searchable via the `+` attachment source.
- **Independent AI code review (`/review`, `Mod+Alt+R`)**: Runs a fresh background reviewer session against either uncommitted Git changes or the current branch relative to its base ref, with an optional persisted cross-model selection. Findings appear inline as a timeline card that collapses automatically when no high or medium issues are found and lets you insert or send selected fixes to the main chat.
- **Themed visual cards (`render_visual`, `/visual`, `/visual-demo`)**: Lets agents render self-contained HTML, CSS, and SVG diagrams or charts inline inside Paseo's sandboxed `HtmlFrame`, syncing light and dark theme variables over `postMessage` with a full-screen zoom modal.
- **Aurora status sidebar (`status-sidebar`)**: Provides an optional switchable sidebar view with project, host, and status grouping, display toggles for branch, host, pull request, CI checks, services, labels, waiting count, heartbeats, and diff stats, plus dual-star silk border animations (or subtle/breathing modes) for running workspaces. Switch back to Paseo's default sidebar at any time from the header or Command Center.
- **Task board and live subagent tree (`/dispatch`)**: Adds a unified Task Board composer pill, a compact Explorer panel for L0/L1/L2 subagent hierarchies with bottom-up Paseo archive linkage, an inline active subagent tree above the composer with turn-level timing and `reload()` interruption, and inline completion summary cards appended to the parent timeline when visible subagents finish.

## How it works

Prism runs a lightweight server module alongside its React Native client bundle:

- On session open (`agent.open.before`), the server attaches `render_visual` (when tools are enabled), attaches parent-history tools and forked context exclusively to Prism side chats, and optionally attaches `matter_get_config`, `matter_update`, and `matter_clear_attention` plus smart-dispatch guidance to non-helper sessions when orchestration is enabled.
- Workspace Git diffs for code review are computed locally by invoking `git` inside the active workspace directory.
- Task board state and workspace display preferences are tracked locally on the host and pushed to subscribed panels over plugin subscriptions, with a throttled 5-second live activity probe inspecting only currently running subagents.

## Setup

- **Requirements**: Paseo `>= 0.22.1` and `git` available on the host `PATH` for code review diff collection and branch metadata.
- **Language**: Prism's interface follows Paseo's language setting and supports English and Simplified Chinese. It does not translate existing conversations, custom content, or agent output.
- **No separate accounts or API keys**: Prism reuses the agent providers and credentials already configured in your Paseo host.
- **Switching the sidebar view**: Use the Command Center (`Switch between status and default sidebars`) on desktop or **Settings → Sidebar → Sidebar view** on mobile to opt into or out of the Prism status sidebar.
- **Optional companion skill**: Prism bundles a `matter-board` agent skill (`skills/matter-board/`) for L0/L1/L2 orchestration. On startup the plugin only updates copies that were previously installed by the plugin; installing the skill into `~/.agents/skills`, `~/.claude/skills`, or `~/.gemini/config/skills` requires clicking the explicit install button in **Settings -> Plugins -> Prism**. Existing user-authored skills with the same name are never overwritten.

## Capabilities, data access, and limitations

- **Data flow**: Prompts, selected quotes, parent conversation excerpts (for side chats), and workspace Git diffs (for AI code review, truncated at 36,000 characters) are sent to whichever agent provider and model you configure in Paseo.
- **Local storage**: Task board metadata and per-workspace preferences are stored locally at `~/.paseo/plugin-data/paseo-prism/matter-board-state.json` (with read-only migration from earlier `paseo-companion` or `matter-board` state files when present). Device-scoped module toggles and sidebar display preferences use Paseo's built-in plugin settings store.
- **Independent switches**: Every major module (side chats, desktop selection bar, AI code review, visual cards, task board, subagent tree, and smart-dispatch orchestration) can be toggled independently in **Settings -> Plugins -> Prism**, along with host-level L1/L2 provider, model, mode, thinking depth, and L2 concurrency caps.
- **Limitations**:
  - The floating text-selection bar and hiding Paseo's native `subagent` composer pill apply to Desktop and Web only; iOS and Android keep Paseo's native mobile controls and use touch-friendly drawers.
  - Visual cards accept self-contained HTML up to 46 KB without external CDN dependencies.
  - Forked side chats reconstruct context via system prompt injection and parent-history tools rather than provider-native KV-cache session forking.
