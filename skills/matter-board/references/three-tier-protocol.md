# Three-Tier Matter Orchestration Protocol (L0 → L1 → L2)

This reference defines the full routing rules, session labels, concurrency batching behavior, and low-noise reporting conventions for the Paseo **Matter Board** plugin.

## 1. Role Responsibilities

| Tier | Label (`matter.role`) | Core Responsibilities | Prohibited Actions |
| --- | --- | --- | --- |
| **L0 — Work Master** | _(none / root)_ | Triage incoming user intents; spawn L1 leads for new matters; route follow-ups for existing matters to the owning L1 lead via `send_agent_prompt`; monitor top-level blockers. | Reading source code, running repo searches, inspecting logs, or editing files directly when a matter belongs to an L1 lead. |
| **L1 — Matter Lead** | `"lead"` | Decompose a matter into independent sub-workflows; check `matter_get_config`; spawn concurrent visible L2 workers via Paseo MCP `create_agent`; integrate and verify deliverables; sync concise business state via `matter_update` / `matter_clear_attention`. | Doing ≥ 2 independent sub-workflows serially alone; spawning hidden non-Paseo internal subagents; leaking internal worker counts into business summaries. |
| **L2 — Worker** | `"worker"` | Execute one clearly bounded subtask end-to-end; run targeted self-checks; return concrete results and verification output to the parent L1. | Spawning L3 subagents by default (anti-nesting); editing files outside the assigned boundary; triggering destructive or outward-facing actions without L1/user approval. |

## 2. Canonical Session Labels

Attach labels via Paseo MCP `create_agent` so the Matter Board server (`board-engine.ts`) builds an accurate session tree even across host restarts:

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
- Always set `notifyOnFinish: true` on spawned L1 and L2 sessions so parent agents are woken automatically when a child finishes without polling.

## 3. Visible Subsessions & Config Resolution

1. **Always use Paseo MCP `create_agent`** (`mcp__paseo__create_agent`) in the active workspace so every L1 and L2 session appears as a visible tab in Paseo UI and on the Matter Board. Never invoke hidden internal `Agent` / `invoke_subagent` tools.
2. **Resolve runtime parameters via `matter_get_config`** before creating L1 or L2 sessions:
   - If the role's `strategy` is `"custom"`, apply its configured `provider`, `model`, `modeId`, `thinkingOptionId`, and `features` (only overriding when the user explicitly requests a different model/mode in the prompt).
   - If the role's `strategy` is `"inherit"` (or `matter_get_config` is unavailable), inspect the current agent via `mcp__paseo__get_agent_status` and inherit `provider`, `model`, `modeId`, `thinkingOptionId`, `workspaceId`, and active `features`.
   - If a configured provider is unavailable on the current daemon, fall back cleanly to an available provider and state the actual configuration used.

## 4. L2 Concurrency Limit & Wave Batching

`matter_get_config` returns `maxL2Concurrency` (integer `0..50`, default `0`):

- **`maxL2Concurrency === 0`**: Unlimited concurrency. Launch all independent L2 workers simultaneously.
- **`maxL2Concurrency > 0` (e.g. `3`)**: Keep at most `N` active (running/initializing) L2 workers per L1 lead at any moment:
  1. Launch the first wave of up to `N` workers with `notifyOnFinish: true`.
  2. Queue remaining independent subtasks in L1's plan.
  3. As each worker finishes and notifies L1, launch the next queued worker until all waves complete.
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
