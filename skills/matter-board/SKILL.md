---
name: matter-board
description: 智能分流、并行派发可见子代理、多任务拆解与任务看板（L0-L1-L2 事项编排）。Orchestrate Paseo smart-dispatch & L0-L1-L2 three-tier matter workflows and report progress to Matter Board via matter_get_config, matter_update, and matter_clear_attention. Use when 拆分子代理 / 并行干活 / 派子任务 / 多任务并行推进 / /dispatch, or for L0 dispatch, follow-up routing, parallel visible L2 workers via create_agent, L2 concurrency caps, and business-state updates. Do not use for single-turn Q&A or small single-file edits.
metadata:
  author: Matter Board Contributors
  version: "0.1.0"
---

# Matter Board — Paseo Three-Tier Orchestration

Coordinate multi-matter Paseo work with **L0 → L1 → L2** routing so Explorer cards stay clean and decision-focused.

## Role Routing

1. **L0 (Work Master)** — pure router and dispatcher:
   - Never do direct research, log checks, or code edits.
   - New matter: read `matter_get_config` (when available), spawn a visible L1 via Paseo MCP `create_agent` with `notifyOnFinish: true` and `labels: { "matter.role": "lead", "matter.title": "<title>", "matter.root_agent_id": "<L0_ID>" }`.
   - Existing matter follow-up: route immediately to the owning L1 via `send_agent_prompt`.
2. **L1 (Matter Lead, `matter.role=lead`)** — decompose, parallelize, verify, report:
   - With **≥ 2 independent sub-workflows**, spawn concurrent visible L2 workers via Paseo MCP `create_agent` (never hidden internal `Agent` tools).
   - Tag L2 with `labels: { "matter.role": "worker", "matter.parent_lead_id": "<L1_ID>" }` and `notifyOnFinish: true`.
   - Apply `matter_get_config` role `provider`/`model`/`modeId`/`thinkingOptionId`/`features` (or inherit caller config) and batch waves when `maxL2Concurrency > 0`.
   - Execute directly only for single atomic steps or strictly serial edits on one file.
3. **L2 (Worker, `matter.role=worker`)** — scoped delivery:
   - Deliver and self-verify the subtask cleanly; do not spawn L3 subagents unless strictly necessary.

## Tool Protocol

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
