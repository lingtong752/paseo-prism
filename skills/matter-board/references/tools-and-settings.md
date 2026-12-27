# Matter Board Tools, Board Controls & Settings Reference

This reference documents the injected Agent tools, Explorer board interactions, sorting/filtering behavior, archive linkage, and host-level orchestration settings.

## 1. Injected Agent Tools

Prism attaches Matter Board tools dynamically on interactive session open (`agent.open.before`) when host capabilities allow them and `enableOrchestration` is enabled (tagged `role="lead"` sessions retain board-reporting tools when orchestration is turned off, while `matter_spawn_agent` is disabled). Side chats, reviewers, background helpers, and history opens never receive these tools.

**Worker Hard Tool Isolation**: Sessions tagged `matter.role=worker` never receive `matter_spawn_agent`, `matter_update`, `matter_clear_attention`, or `matter_get_config` (all four are stripped in `agent.open.before`), and runtime execution guards in `matter_update` and `matter_clear_attention` also reject worker callers with `worker_forbidden`. Board updates require a verified related non-helper target (including cross-workspace descendants/matters authorized for an L0 ancestor).

### `matter_spawn_agent`

Prefer this tool for visible `role="lead"` (L1) and `role="worker"` (L2) sessions under dynamic 1/2/3-layer orchestration when host orchestration is enabled:
- **2-layer direct workers**: L0 dispatches well-scoped single-project parallel subtasks directly with `role: "worker"` and a shared `matterId` / `matterTitle` so the board aggregates them into one Matter without an empty middle L1 layer.
- **3-layer persistent lead**: L0 dispatches multi-project or multi-round closed-loop tracks with `role: "lead"` as an autonomous noise firewall; L1 then spawns parallel `role: "worker"` children (automatically inheriting the caller's `matter.id`).

For cross-repository work, pass the target repository’s existing `workspaceId`. If `role` is omitted, a lead or a caller with a real parent session defaults to `worker`. Other callers default to `lead`. For automatic wakeup when a child finishes, call `subscribe_agent({ agentId })` immediately with the returned ID.

- Supply a trimmed `title` (1–60 characters) and a nonblank `prompt`. Optional `matterId` (1–120 chars) and `matterTitle` (1–160 chars) group multi-wave or peer subagents under a single Matter card. Optional string `labels` cannot override reserved labels (`matter.id`, `matter.role`, `matter.root_agent_id`, `matter.parent_lead_id`, `paseo.parent-agent-id`, `paseo.parent-server-id`).
- Omit `workspaceId` to use the refreshed caller workspace. An explicit target must exist. A failed caller refresh or workspace check stops creation.
- Optional `provider`, `model`, `modeId` and `thinkingOptionId` take precedence over role `custom` settings and then live caller values. On provider changes, specify a model or use the new provider's unique selectable default. The tool rejects unsupported explicit or configured modes when the mode list is available.
- When `maxL2Concurrency > 0`, spawning `role="worker"` enforces the cap across all active direct children of the caller (L0 or L1) across workspaces, returning `concurrency_limit` with active slot details if full.
- Track `agentId`, `workspaceId`, `role`, `provider`, `model`, `modeId`, `thinkingOptionId` and `modeSource` (`explicit`, `config`, `inherited`, `mapped` or `unmapped`). With `unmapped`, the tool omits the mode, returns `modeId: null` and reports a `modeWarning`. Check the resulting permissions. Verify completion by ID.
- Different mode names require one unique match with explicit equal `permissionTier` values on both providers. Matching `isUnattended` flags alone cannot establish the tier.
- Only if the tool is unavailable may L0 and L1 use Paseo MCP `create_agent`. First call `get_agent_status` and pass live `currentModeId` explicitly as `settings.modeId` when inheriting. Across providers, first check `inspect_provider` for a safe same-name or unique same-tier match. Omit and report uncertain modes. Never default to `"auto"`, elevate access implicitly or bypass errors and concurrency caps. Keep `detached: false`, `subscribe: true` and the [role labels](three-tier-protocol.md).

### `matter_get_config`

Reads the host-scoped orchestration settings configured under **Settings → Plugins → Prism** (not exposed to `role="worker"` sessions).

- **Input**: `{}` (no required parameters)
- **Output fields**:
  - `l1`: `{ strategy: "inherit" | "custom", provider, model, modeId, thinkingOptionId, features }`
  - `l2`: `{ strategy: "inherit" | "custom", provider, model, modeId, thinkingOptionId, features }`
  - `maxL1Concurrency`: integer `0..50` (`0` means unlimited concurrent `role="lead"` children per L0 session)
  - `maxL2Concurrency`: integer `0..50` (`0` means unlimited concurrent `role="worker"` children per L0 or L1 session)
  - `concurrencyLabel`: human-readable summary of the active worker cap
  - `currentAgent`: `{ agentId, workspaceId }`
- **When to call**:
  - By L0 right before spawning an L1 lead (`l1` config) or direct peer workers (`l2` config and `maxL2Concurrency`).
  - By L1 right before spawning L2 workers (`l2` config and `maxL2Concurrency`).

### `matter_update`

Publishes structured business-state progress for a matter card. Defaults to the calling session, or targets an aggregated matter via `matterId` (takes precedence) or a specific related L1 session via `agentId`. Rejected with `worker_forbidden` if called by a `role="worker"` session.

| Field | Type | Purpose |
| --- | --- | --- |
| `agentId` | `string?` | Target L1 matter session ID (omit to update current session). |
| `matterId` | `string?` | Independent aggregated matter ID (1–120 chars; takes precedence over `agentId`). |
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

Clears the `"Action required"` highlight on a matter card once the user has answered or the blocker is resolved. Rejected with `worker_forbidden` for `role="worker"` callers, `stale_attention` if the reminder changed during refresh, and `active_attention` if live errors or pending permissions remain unresolved.

```json
{
  "agentId": "<optional-target-L1-agentId>",
  "matterId": "<optional-target-matterId>"
}
```

## 2. Explorer Matter Board Features

- **Five mutually exclusive sections in the right-hand Task Board (v2.1)** (zero duplication):
  - **Action required (`待处理`)**: matters with pending approvals, user decisions, blocked state, or runtime errors.
  - **Active (`进行中`)**: matters currently running or with active descendants (and no pending action required).
  - **Ready to review (`待验收`)**: settled matters in `review` or marked ready for acceptance.
  - **Done (`已完结`)**: matters marked completed by L1 or accepted/completed from the card.
  - **Archived (`已归档`)**: matters archived via Task Board or Paseo native archiving.
- Search covers all five sections, including titles, summaries, stages, attention reasons, and subagents. Time presets (`today`, `1d`, `7d`, `30d`, `all`) apply only to the **Done (`已完结`)** section using `completedAt`.
- **Approval vs. Decision & Pure Peer-Worker Cards**:
  - Approval controls use filled buttons bound to the live permission request ID and details; Decision cards use outline **Adopt** / **Follow up** controls; review-ready cards promote **Accept**; active matters support two-step Matter-level **Stop all**.
  - Pure peer-Worker aggregate cards (2+ `role="worker"` siblings sharing a `matterId` without an L1 lead) hide card-level **Follow up** so batch prompts are not misrouted to an arbitrary worker, while keeping per-row **Open session** navigation and inline approval controls.
- **Cross-Workspace & Sibling Peer Native Archive Linkage**:
  - Before archiving a matter from the board, Prism verifies no member or descendant has pending approvals or an active turn, then cascades archiving deepest-first across **sibling peers sharing the `matterId`** and **eligible descendants across workspaces** (excluding side chats and review helpers) before persisting board archive state.
  - Archiving an agent natively in Paseo automatically moves the corresponding matter card into **Archived (`已归档`)**. Restoring uses Paseo agent reload (with CLI fallback) and unarchives the card.
- **Three Sorting Modes**:
  - `default` puts unarchived cards in `waiting_user`, `error`, `review`, `working`, `done` order. Within each group the newest status change comes first (completion time for done cards). Archived cards follow by descending archive time. Ties use newest creation time, then ascending agent ID.
  - `created` sorts all cards by descending creation time, then ascending agent ID.
  - `manual` puts explicitly ordered cards first in workspace order and applies the default comparator to remaining cards.
- **Quick Intervention**:
  - Send queued follow-up messages directly from non-archived matter cards with a lead or single executor (`activeTurnBehavior: "queue"` with compatibility fallback; hidden on pure peer-Worker aggregate cards).
  - Expand L2+ subagents to inspect their status. For a linked child in another workspace, open its session there to approve or intervene.

## 3. Native Settings Screen & Dynamic Prompt Injection

Open **Settings → Plugins → Prism** in Paseo to configure:

1. **Smart Routing & Subagent Tools Toggle (`enableOrchestration`, on by default)**:
   - Injects dynamic 1/2/3-layer routing prompts and `matter_spawn_agent` / `matter_get_config` / `matter_update` / `matter_clear_attention` dynamically on session open (`agent.open.before`).
   - No local Skill installer is bundled or needed: `skills/matter-board/` stays in the source repository purely as reference documentation (excluded from release packages) and Prism never modifies `~/.agents/skills/` or provider skill directories.
2. **L1 & L2 Role Agent Configuration**:
   - Choose `Inherit caller` or `Custom` independently for L1 matter leads (`matter.role=lead`) and L2 workers (`matter.role=worker`).
   - Dynamically discovers installed providers, selectable models, execution modes (`modeId`), and reasoning depth (`thinkingOptionId`) directly from the connected Paseo daemon.
3. **Concurrency Caps (`maxL1Concurrency` & `maxL2Concurrency`)**:
   - **Max concurrent L1 matter leads (`maxL1Concurrency`)**: set `0` for unlimited or `1–50` to cap active `role="lead"` children per L0 session.
   - **Max concurrent workers per session (`maxL2Concurrency`)**: set `0` for unlimited or `1–50` to cap active `role="worker"` children per L0 or L1 session.

## 4. Local Data & Privacy

- Workspace board state (`matter-board-state.json`) and persistent delivery recovery queues (`pending-completion-batches.json`, `pending-visual-queue.json`) are stored locally under `~/.paseo/plugin-data/paseo-prism/` (respecting `PASEO_HOME`).
- Orchestration settings (`matter-orchestration`) are stored in Paseo's host-scoped plugin settings store.
- No telemetry or matter data is transmitted to any external service.
