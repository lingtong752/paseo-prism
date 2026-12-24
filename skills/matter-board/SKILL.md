---
name: matter-board
description: 智能分流、并行派发可见子代理、多任务拆解与任务看板（L0-L1-L2 事项编排）。Orchestrate Paseo smart-dispatch & L0-L1-L2 three-tier matter workflows with matter_spawn_agent, matter_get_config, matter_update, and matter_clear_attention. Use when 拆分子代理 / 并行干活 / 派子任务 / 多任务并行推进 / /dispatch, or for L0 dispatch, follow-up routing, parallel visible L2 workers, L2 concurrency caps, and business-state updates. Do not use for single-turn Q&A or small single-file edits.
metadata:
  author: Matter Board Contributors
  version: "0.1.0"
---

# Matter Board — Paseo Three-Tier Orchestration

Coordinate multi-matter Paseo work with **L0 → L1 → L2** routing so Explorer cards stay clean and decision-focused.

## Role Routing

1. **L0 (Work Master)** — pure router and dispatcher:
   - Never do direct research, log checks, or code edits.
   - For a new matter, read `matter_get_config` when available and use `matter_spawn_agent` with `title`, `prompt` and `role: "lead"` to start a visible L1.
   - Existing matter follow-up: route immediately to the owning L1 via `send_agent_prompt`.
2. **L1 (Matter Lead, `matter.role=lead`)** — decompose, parallelize, verify, report:
   - With **≥ 2 independent sub-workflows**, use `matter_spawn_agent` with `role: "worker"` for concurrent visible L2 workers. Never use hidden internal `Agent` tools.
   - Check `matter_get_config` and batch waves when `maxL2Concurrency > 0`. Track each returned agent ID and verify completion.
   - Execute directly only for single atomic steps or strictly serial edits on one file.
3. **L2 (Worker, `matter.role=worker`)** — scoped delivery:
   - Deliver and self-verify the subtask cleanly; do not spawn L3 subagents unless strictly necessary.

## Tool Protocol

For cross-repository work, pass the target repository’s existing `workspaceId`. If `role` is omitted, a lead or a caller with a real parent session defaults to `worker`. Other callers default to `lead`. For automatic wakeup when a child finishes, call `subscribe_agent({ agentId })` immediately with the returned ID.

The right-hand board groups Active, Done and Archived matters in one view. The time filter applies only to Done.

- Prefer `matter_spawn_agent` at both levels. It applies the role and parent labels automatically. Omit overrides unless requested so host role settings and live caller state apply. Report any `modeWarning`.
- Only if the tool is unavailable may L0 or L1 fall back to Paseo MCP `create_agent`. Never bypass a refusal or a cap. First call `get_agent_status` and explicitly pass the live `currentModeId` as `settings.modeId` when inheriting. Across providers, check `inspect_provider` first. Omit and flag uncertain mappings. Never default to `"auto"` or escalate access.
- For native fallback, keep `detached: false` and `subscribe: true`. Set `matter.role` and the caller ID in `matter.root_agent_id` for leads or `matter.parent_lead_id` for workers. Use the [role settings and label examples](references/three-tier-protocol.md).
- `matter_get_config`: fetch host L1/L2 role configs (`inherit` | `custom`) and `maxL2Concurrency` (`0` = unlimited).
- `matter_update`: report concise business state (`title`, `stage`, `summary`, `progress`, `status`, `needsUser`, `needsUserReason`, `recommendation`). Omit internal worker counts; subagent errors/permissions bubble up automatically.
- `matter_clear_attention`: clear the board highlight once a blocker is resolved.

## Out of Scope

Do not use for single-turn Q&A, summaries/translations, standalone coding outside Paseo, or editing Paseo host core internals.

## References

- [Three-Tier Protocol](references/three-tier-protocol.md) — role matrix, labels, batching, anti-patterns
- [Tools & Settings](references/tools-and-settings.md) — tool schemas, sorting, archive linkage, settings UI
- [Trigger Evals](evals/trigger_cases.json) & [Semantic Config](evals/semantic_config.json)
- [Trust Report](reports/security_trust_report.md)
