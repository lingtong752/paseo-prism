# Matter Board Tools, Board Controls & Settings Reference

This reference documents the injected Agent tools, Explorer board interactions, sorting/filtering behavior, archive linkage, and host-level orchestration settings.

## 1. Injected Agent Tools

Matter Board attaches its tools on interactive session open (`agent.open.before`) when host capabilities allow them. Board updates require a verified non-helper target in the caller’s workspace. Side chats, reviewers, background helpers and history opens never receive these tools.

### `matter_spawn_agent`

Prefer this tool for visible L1 and L2 sessions when host orchestration is enabled.

For cross-repository work, pass the target repository’s existing `workspaceId`. If `role` is omitted, a lead or a caller with a real parent session defaults to `worker`. Other callers default to `lead`. For automatic wakeup when a child finishes, call `subscribe_agent({ agentId })` immediately with the returned ID.

- Supply a trimmed `title` (1–60 characters) and a nonblank `prompt`. Optional string `labels` cannot override `matter.role`, `matter.root_agent_id` or `matter.parent_lead_id`.
- Omit `workspaceId` to use the refreshed caller workspace. An explicit target must exist. A failed caller refresh or workspace check stops creation.
- Optional `provider`, `model`, `modeId` and `thinkingOptionId` take precedence over role `custom` settings and then live caller values. On provider changes, specify a model or use the new provider's unique selectable default. The tool rejects unsupported explicit or configured modes when the mode list is available.
- Track `agentId`, `workspaceId`, `role`, `provider`, `model`, `modeId`, `thinkingOptionId` and `modeSource` (`explicit`, `config`, `inherited`, `mapped` or `unmapped`). With `unmapped`, the tool omits the mode, returns `modeId: null` and reports a `modeWarning`. Check the resulting permissions. Verify completion by ID.
- Different mode names require one unique match with explicit equal `permissionTier` values on both providers. Matching `isUnattended` flags alone cannot establish the tier.
- Only if the tool is unavailable may L0 and L1 use Paseo MCP `create_agent`. First call `get_agent_status` and pass live `currentModeId` explicitly as `settings.modeId` when inheriting. Across providers, first check `inspect_provider` for a safe same-name or unique same-tier match. Omit and report uncertain modes. Never default to `"auto"`, elevate access implicitly or bypass errors and concurrency caps. Keep `detached: false`, `subscribe: true` and the [role labels](three-tier-protocol.md).

### `matter_get_config`

Reads the host-scoped orchestration settings configured under **Settings → Plugins → Prism**.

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

Clears the `"Needs Attention"` highlight on a matter card once the user has answered or the blocker is resolved. If the report changes during refresh, review the new reminder before retrying.

```json
{
  "agentId": "<optional-target-L1-agentId>"
}
```

## 2. Explorer Matter Board Features

- **Lifecycle groups in the right-hand board**
  - **Active (`进行中`)**: matters currently running, waiting on user, in review, or errored.
  - **Done (`已完结`)**: matters marked completed by L1 or manually completed from the card.
  - **Archived (`已归档`)**: matters archived via Matter Board or Paseo native archiving.
- Search covers all three groups, including titles, summaries, stages and attention reasons. Time presets (`today`, `1d`, `7d`, `30d`, `all`) apply only to the Done group using `completedAt`.
- **Bidirectional Paseo Native Archive Linkage**:
  - Archiving a matter from the board archives the L1 session and its eligible descendants in the same workspace. Side chats and review helpers are excluded.
  - Archiving an agent natively in Paseo automatically moves the corresponding matter card into the Archived group. Unarchiving restores the card.
- **Three Sorting Modes**:
  - `default` puts unarchived cards in `waiting_user`, `error`, `review`, `working`, `done` order. Within each group the newest status change comes first (completion time for done cards). Archived cards follow by descending archive time. Ties use newest creation time, then ascending agent ID.
  - `created` sorts all cards by descending creation time, then ascending agent ID.
  - `manual` puts explicitly ordered cards first in workspace order and applies the default comparator to remaining cards.
- **Quick Intervention**:
  - Send queued follow-up messages directly from a matter card (`activeTurnBehavior: "queue"` with compatibility fallback).
  - Expand L2+ subagents to inspect their status. For a linked child in another workspace, open its session there to approve or intervene.

## 3. Native Settings Screen & Skill Sync

Open **Settings → Plugins → Prism** in Paseo to configure:

1. **L1 & L2 Role Agent Configuration**:
   - Choose `Inherit from caller` or `Custom` independently for L1 leads and L2 workers.
   - Dynamically discovers installed providers, selectable models, modes, thinking effort options, and provider-specific controls directly from the connected Paseo daemon.
2. **L2 Concurrency Cap (`maxL2Concurrency`)**:
   - Set `0` for unlimited parallel L2 workers or a positive integer (`1–50`) to cap concurrent L2 execution per L1 lead.
3. **Bundled Agent Skill Management**:
   - Inspect installation status (`missing`, `current`, `outdated`, `foreign`) across standard local agent skill directories (e.g., `~/.agents/skills/matter-board`, `~/.claude/skills/matter-board`, `~/.gemini/config/skills/matter-board`).
   - Install or update the bundled `skills/matter-board` package in one click while safely skipping externally managed or locally modified (`foreign`) directories. Startup only refreshes unmodified owned copies and never installs missing copies.
   - Preview the bundled `SKILL.md` markdown directly inside the settings screen.

## 4. Local Data & Privacy

- Workspace board state, matter metadata, sort order, and view preferences are stored locally at `~/.paseo/plugin-data/paseo-prism/matter-board-state.json` (respecting `PASEO_HOME`).
- Orchestration settings (`matter-orchestration`) are stored in Paseo's host-scoped plugin settings store.
- No telemetry or matter data is transmitted to any external service.
