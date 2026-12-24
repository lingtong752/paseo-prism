# Three-Tier Matter Orchestration Protocol (L0 → L1 → L2)

This reference defines the full routing rules, session labels, concurrency batching behavior, and low-noise reporting conventions for the Paseo **Matter Board** plugin.

## 1. Role Responsibilities

| Tier | Label (`matter.role`) | Core Responsibilities | Prohibited Actions |
| --- | --- | --- | --- |
| **L0 — Work Master** | _(none / root)_ | Triage incoming user intents; spawn L1 leads for new matters; route follow-ups for existing matters to the owning L1 lead via `send_agent_prompt`; monitor top-level blockers. | Reading source code, running repo searches, inspecting logs, or editing files directly when a matter belongs to an L1 lead. |
| **L1 — Matter Lead** | `"lead"` | Check `matter_get_config` and use `matter_spawn_agent` for independent visible L2 workers. Integrate and verify deliverables. Report business state via `matter_update` / `matter_clear_attention`. | Doing ≥ 2 independent sub-workflows serially alone; spawning hidden non-Paseo internal subagents; leaking internal worker counts into business summaries. |
| **L2 — Worker** | `"worker"` | Execute one clearly bounded subtask end-to-end; run targeted self-checks; return concrete results and verification output to the parent L1. | Spawning L3 subagents by default (anti-nesting); editing files outside the assigned boundary; triggering destructive or outward-facing actions without L1/user approval. |

## 2. Canonical Session Labels

For cross-repository work, pass the target repository’s existing `workspaceId`. If `role` is omitted, a lead or a caller with a real parent session defaults to `worker`. Other callers default to `lead`. For automatic wakeup when a child finishes, call `subscribe_agent({ agentId })` immediately with the returned ID.

The right-hand board shows Active, Done and Archived groups together. Time ranges filter only Done matters by completion time.

`matter_spawn_agent` sets the role and parent labels automatically. Only supply these labels manually for the native fallback. The optional `matter.title` overrides the session title on the board.

### When L0 spawns an L1 Matter Lead

```json
{
  "matter.role": "lead",
  "matter.title": "Concise human-readable matter title",
  "matter.root_agent_id": "<L0_AGENT_ID>"
}
```

### When L1 spawns an L2 Worker

```json
{
  "matter.role": "worker",
  "matter.parent_lead_id": "<L1_AGENT_ID>"
}
```

Notes:
- Paseo also records `paseo.parent-agent-id` automatically when an agent creates a child session; `matter.parent_lead_id` provides an explicit fallback so workers always attach to their owning L1 card.
- Track each returned `agentId` and verify completion. The managed SDK call has no completion subscription flag. Keep `subscribe: true` on the native fallback.

## 3. Visible Subsessions & Config Resolution

1. L0 and L1 should prefer `matter_spawn_agent` with `title` and `prompt`. Only target an existing workspace. Never invoke hidden internal `Agent` / `invoke_subagent` tools.
2. Check `matter_get_config` for the role's `provider`, `model`, `modeId`, `thinkingOptionId` and `features`. Explicit user overrides take priority over `custom` settings, then live caller values. Never carry the old model to a different provider. Surface errors and any `modeWarning`.
3. Only when the managed tool is unavailable may L0 or L1 use Paseo MCP `create_agent` with `detached: false`, `subscribe: true` and the labels above. Never bypass a rejection. Before each fallback call `get_agent_status` on the caller. When inheriting, pass the live `currentModeId` explicitly as `settings.modeId`. Across providers, first use `inspect_provider` to verify a safe same-name mode or a unique match at the same permission level. Omit the mode and report uncertainty if no safe match exists. Never default to `"auto"` or implicitly escalate permissions.

## 4. L2 Concurrency Limit & Wave Batching

`matter_get_config` returns `maxL2Concurrency` (integer `0..50`, default `0`):

- **`maxL2Concurrency === 0`**: Unlimited concurrency. Launch all independent L2 workers simultaneously.
- **`maxL2Concurrency > 0` (e.g. `3`)** counts active direct children across workspaces, including pending approvals and background work. Newly created workers reserve a slot for up to 30 seconds while the host list catches up. Each ID counts once.
  1. Launch up to `N` workers in the first wave.
  2. Queue remaining independent subtasks in L1's plan.
  3. Verify a worker has finished before filling its slot. Repeat until all waves complete.
  4. Never bypass the cap by spawning hidden internal subagents.

## 5. Low-Noise Reporting & Upward Bubbling

The Matter Board is designed for decision-makers, not raw telemetry:

- **What L1 should report**: current milestone (`stage`), one-sentence outcome (`summary`), optional `progress` (`0–100`), business `status` (`working`, `waiting_user`, `review`, `done`, `blocked`), and concrete decision prompts (`needsUserReason` + `recommendation`).
- **What L1 should NOT report**: internal subagent parallelism counts ("running 4 workers"), transient tool retries, or verbose logs.
- **Automatic bubbling**: pending permission requests and runtime errors on any descendant L2+ session automatically bubble up to the parent L1 card as urgent attention items and also surface in the composer attention pill.

## 6. Common Anti-Patterns

- **L0 doing implementation work**: L0 starts grepping files or editing code instead of delegating to an L1 lead.
- **Follow-up hijacking**: User sends a follow-up for an active matter in L0, and L0 spawns a duplicate L1 or answers directly instead of calling `send_agent_prompt` to the existing L1.
- **Serial L1**: L1 has 3 independent modules/docs/checks to update and does them one-by-one instead of launching parallel L2 workers.
- **Hidden subagents**: L1 calls an internal hidden subagent tool, making work invisible to Paseo tabs, permission bubbling, and the Matter Board.
- **L2 nesting**: An L2 worker spawns L3 workers for routine subtasks, fragmenting ownership and violating concurrency caps.
- **Stale attention highlights**: L1 resolves a user blocker or receives approval but forgets to call `matter_clear_attention` or update `status` back to `"working"` / `"done"`.
