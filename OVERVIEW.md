Prism brings side chats, quotes, visual cards, a status sidebar, and parallel task tracking to Paseo. This overview describes the current source tree. The [installation guide](README.md#installation) pins the published `v1.0.0` release.

> The redesigned Task Board, parent history checks and coverage warnings, full card envelope limits, and queue cleanup after failed or cancelled turns have passed offline tests in the current source tree. Rendering and touch interactions still need testing on real desktop and mobile devices.

## Following parallel work

Use `/dispatch <task>` from the main conversation (L0). The **execution panel** above the composer combines the plan with a two-level tree of L1 leads and L2 workers. You can expand or fold `Subtasks x/y` and `Agents x/y` independently. The initial layout depends on how many items are in each section. Folded subtasks show just the title, count and segmented progress bar.

Select a subagent’s title to open its conversation. The model, permission mode and timer are read-only. On narrow screens the model and mode move below the title. Pending approvals and errors show details in the main conversation.

Each successful section folds to its count, progress and elapsed time. Expand it again to see individual results. Once both finish, the panel also shows the total from the earliest known start to the last finish. Overlapping work counts once and approval waits count toward the total. Individual durations stay blank if the start is unknown.

The folded tree keeps pending approvals visible in a strip. Inline approval is bound to the request ID and displayed details. If the live request changes, review it in the conversation. Stopping foreground turns from the section header requires a second confirmation. The panel respects Reduce Motion.

Use the **Task Board** in the right-hand Explorer panel to open conversations, mark work done, and archive or restore tasks through Paseo. In the parent timeline, expand a completed batch and select **Summary** for a short conclusion or the title for the full conversation. Failed batches open on the first error. The board uses the execution panel’s status colors and shows everyone in the current batch, including agents that finished or failed. In manual sort mode, use the up and down controls to move tasks within a group. If the connection drops, select **Retry** in the banner.

- **Automatic view** prefers the focused conversation’s eligible main thread, then another eligible root. With just one main session and no subtasks, the board stays quiet only when there are no pending approvals, unresolved errors, or explicit `matter_update` reports.
- **Live activity** reaches subscribed panels through the host. The probe covers `running` and `initializing` agents and uses a 5-second per-agent throttle.

## Side chats and quotes

Start a side chat in Explorer with `/side`, `/btw`, or `Mod+Alt+A`. Side chats run in the background and stay out of subagent counts and the board. To archive empty chats, manually choose **Clean up** in the side chat list. Prism checks each candidate again before archiving.

On desktop and web, select assistant text to quote, annotate, or ask a side question. Quotes use native attachments first, with a draft pill as fallback. On Paseo 0.22.1, searching earlier replies under **+** returns empty until the host provides workspace context (text-selection quotes still work). Insert fallback quotes from the drawer or press Enter once on web. Review the draft and attachments, then send with Paseo’s native control. iOS and Android retain the native subagent control.

Prism reconstructs context from parent history. The initial prompt has a 48K budget (48,000 Unicode code points). When space runs out, it keeps the beginning, an index of omitted entries, and the end. A single oversized entry also retains both ends. If Git is available, the prompt can include the current branch and a working tree status summary, including filenames.

Parent excerpts are marked as read-only data inside `<parent-reference>`. Prism masks recognizable sensitive parameters such as bearer tokens, passwords, and API keys before clipping. Review sensitive content before sharing. The side chat tools `read_parent_history` and `get_parent_latest_updates` verify the caller’s link to the parent before each lookup. They warn when history may be incomplete. If a read fails, Prism reports that it cannot determine whether there are updates.

## Visual cards and sidebar

- **Cards** from `render_visual`, `/visual`, and `/visual-demo` run in Paseo’s sandboxed `HtmlFrame`. Self-contained HTML, CSS, SVG, and JavaScript follow light and dark theme updates via `postMessage`. At the minimum scale of `0.35`, wider content scrolls horizontally. The modal opens at original size.
- **Size limits and queue cleanup** — Prism limits HTML to 46 KB (46,000 bytes) and the complete timeline item to 64 KiB (65,536 UTF-8 bytes) after `JSON.stringify`, including the ID, metadata, and JSON escaping. If a turn fails or is cancelled, Prism discards that turn’s unpublished cards from the queue.
- **Status sidebar** (`status-sidebar`) groups workspaces by project, host, or status. Activity and unread state are scoped by host and workspace. High-contrast badges accompany optional branch, PR, CI, service, label, waiting count, heartbeat, and diff indicators. Running workspaces support dual stars about 180° apart, subtle motion, or a 2100 ms breathing cycle. The sidebar respects Reduce Motion.

## Setup and data access

- Prism requires Paseo `>= 0.22.1`. Use Command Center or **Settings → Sidebar → Sidebar view** to switch sidebars. English and Simplified Chinese follow Paseo’s language setting. Existing content keeps its original language.
- In **Settings → Plugins → Prism**, toggle modules and configure L1/L2 providers, models, modes, thinking depth, and the L2 concurrency cap. On session open (`agent.open.before`), the server attaches tools as permitted. With orchestration enabled, eligible sessions receive dispatch guidance, `matter_get_config`, `matter_spawn_agent`, `matter_update`, and `matter_clear_attention`.
- First installation of the optional `skills/matter-board/` Skill requires confirmation in Settings. Targets include `~/.agents/skills`, `~/.claude/skills`, and `~/.gemini/config/skills`. Startup refreshes only plugin-owned copies whose contents match the last installed digest. Custom copies and local edits are preserved.
- Prism reuses Paseo’s providers and credentials. Prompts, sent quotes, parent excerpts, and Git summaries may reach the selected provider. Board state lives at `~/.paseo/plugin-data/paseo-prism/matter-board-state.json` (subject to `PASEO_HOME`). Migration reads legacy `paseo-companion` or `matter-board` files without modifying them. Paseo stores plugin preferences locally.

Both `assets/screenshot-en.png` and `assets/screenshot-zh-CN.png` show the earlier UI. They await recapture after testing on real desktop and mobile devices.
