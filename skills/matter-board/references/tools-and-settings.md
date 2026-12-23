# Matter Board Tools, Board Controls & Settings Reference

This reference documents the injected Agent tools, Explorer board interactions, sorting/filtering behavior, archive linkage, and host-level orchestration settings.

## 1. Injected Agent Tools

Matter Board attaches its tools automatically on interactive session open (`agent.open.before`) when the host capability allows tools. Background helper agents and history opens never receive these tools.

### `matter_get_config`

Reads the host-scoped orchestration settings configured under **Settings → Plugins → Matter Board**.

- **Input**: `{}` (no required parameters)
- **Output fields**:
  - `l1`: `{ strategy: "inherit" | "custom", provider, model, modeId, thinkingOptionId, features }`
  - `l2`: `{ strategy: "inherit" | "custom", provider, model, modeId, thinkingOptionId, features }`
  - `maxL2Concurrency`: integer `0..50` (`0` means unlimited concurrent L2 workers per L1 lead)
- **When to call**:
  - By L0 right before spawning an L1 lead (to read `l1` config).
  - By L1 right before spawning L2 workers (to read `l2` config and `maxL2Concurrency`).

### `matter_update`

Publishes structured business-state progress for a matter card. Defaults to the calling session, or targets a specific L1 session via `agentId`.

| Field | Type | Purpose |
| --- | --- | --- |
| `agentId` | `string?` | Target L1 matter session ID (omit to update current session). |
| `title` | `string?` | Concise matter title overriding default session title (1–160 chars). |
| `stage` | `string?` | Short milestone tag such as `"Design"`, `"Implementation"`, `"Verification"` (`""` clears). |
| `summary` | `string?` | One-sentence decision-oriented summary (≤ 500 chars). |
| `progress` | `number \| null?` | Explicit `0–100` percentage, or `null` to clear. |
| `status` | enum? | `"working"` \| `"waiting_user"` \| `"review"` \| `"done"` \| `"blocked"`. |
| `needsUser` | `boolean?` | Escalate attention highlight (auto-`true` for `waiting_user` / `blocked`; auto-`false` for `working` / `review` / `done`). |
| `needsUserReason` | `string \| null?` | Concise explanation of the decision, approval, or risk requiring user input. |
| `recommendation` | `string \| null?` | Concrete recommended option or next action for the user. |

Example — reporting a milestone:

```json
{
  "stage": "Verification",
  "summary": "Server RPCs and RN client UI implemented; running cross-platform typecheck and unit tests.",
  "progress": 75,
  "status": "working"
}
```

Example — escalating a user decision (also triggers a native Paseo notification):

```json
{
  "stage": "Release Gate",
  "summary": "Ready to merge PR #42 after green CI; awaiting confirmation to tag v0.1.0.",
  "progress": 90,
  "status": "waiting_user",
  "needsUser": true,
  "needsUserReason": "Tagging and pushing v0.1.0 is an outward-facing release action.",
  "recommendation": "Approve release tag v0.1.0 and publish changelog."
}
```

### `matter_clear_attention`

Clears the `"Needs Attention"` highlight on a matter card once the user has answered or the blocker is resolved.

```json
{
  "agentId": "<optional-target-L1-agentId>"
}
```

## 2. Explorer Matter Board Features

- **3-Tab Lifecycle View**:
  - **Active (`进行中`)**: matters currently running, waiting on user, in review, or errored.
  - **Done (`已完结`)**: matters marked completed by L1 or manually completed from the card.
  - **Archived (`已归档`)**: matters archived via Matter Board or Paseo native archiving.
- **Global Search & Time Filtering**:
  - Keyword search across title, stage, summary, and attention reason across all 3 tabs.
  - Time range presets (`1d`, `7d`, `30d`, custom day count, custom date range, or `all`) anchored to each tab's natural timestamp (`lastActivityAt` for Active, `completedAt` for Done, `archivedAt` for Archived).
- **Bidirectional Paseo Native Archive Linkage**:
  - Archiving a matter from the board archives the L1 session and its descendant L2 sessions in Paseo natively.
  - Archiving an agent natively in Paseo automatically moves the corresponding matter card into the Archived tab; unarchiving restores it cleanly.
- **Three Sorting Modes**:
  - `default`: attention priority (`waiting_user` / `error` first) followed by latest activity.
  - `created`: ordered by matter creation timestamp.
  - `manual`: drag-and-drop manual card ordering persisted per workspace.
- **Quick Intervention**:
  - Send queued follow-up messages directly from a matter card (`activeTurnBehavior: "queue"` with compatibility fallback).
  - Expand folded L2+ subagents on demand to inspect individual status or jump to their tab.

## 3. Native Settings Screen & Skill Sync

Open **Settings → Plugins → Matter Board** in Paseo to configure:

1. **L1 & L2 Role Agent Configuration**:
   - Choose `Inherit from caller` or `Custom` independently for L1 leads and L2 workers.
   - Dynamically discovers installed providers, selectable models, modes, thinking effort options, and provider-specific controls directly from the connected Paseo daemon.
2. **L2 Concurrency Cap (`maxL2Concurrency`)**:
   - Set `0` for unlimited parallel L2 workers or a positive integer (`1–50`) to cap concurrent L2 execution per L1 lead.
3. **Bundled Agent Skill Management**:
   - Inspect installation status (`missing`, `current`, `outdated`, `foreign`) across standard local agent skill directories (e.g., `~/.agents/skills/matter-board`, `~/.claude/skills/matter-board`, `~/.codex/skills/matter-board`).
   - Install or update the bundled `skills/matter-board` package in one click while safely skipping externally managed (`foreign`) directories.
   - Preview the bundled `SKILL.md` markdown directly inside the settings screen.

## 4. Local Data & Privacy

- Workspace board state, matter metadata, sort order, and view preferences are stored locally at `~/.paseo/plugin-data/matter-board/state.json` (respecting `PASEO_HOME`).
- Orchestration settings (`matter-orchestration`) are stored in Paseo's host-scoped plugin settings store.
- No telemetry or matter data is transmitted to any external service.
