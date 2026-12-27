---
name: matter-board
description: 智能分流、并行派发可见子代理、多任务拆解与任务看板（动态 1/2/3 层事项编排）。Orchestrate Paseo dynamic 1/2/3-layer matter workflows with matter_spawn_agent, matter_get_config, matter_update, and matter_clear_attention. Use when 拆分子代理 / 并行干活 / 派子任务 / 多任务并行推进 / /dispatch, or for L0 dynamic routing, direct peer workers, persistent L1 leads, per-session worker concurrency caps, and business-state updates. Do not use for single-turn Q&A or small single-file edits.
metadata:
  author: Prism Contributors
  version: "0.1.0"
---

# Matter Board — Paseo Dynamic 1/2/3-Layer Orchestration

Coordinate Paseo work with **dynamic 1/2/3-layer routing** and a **supervisor vs. direct-execution consistency lock** so Explorer Task Board cards stay clean and decision-focused.

## Role Routing

1. **L0 (Main Session / Work Master)** — dynamic 1/2/3-layer router with role consistency lock:
   - **Supervisor mode (while ≥ 1 subagent is active)**: do not execute newly appended implementation, edit, or troubleshooting tasks directly in the main session; dynamically spawn additional visible subagents with `matter_spawn_agent` so they join the live subagent tree, and stay focused on decomposition, coordination, and final verification until the active batch finishes (lightweight Q&A or clarifications can still be answered directly).
   - **Direct execution mode (when no subagents are active)**:
     - **1-layer (direct)**: handle small work directly in L0 (single-turn Q&A, reading 1–2 files, or small single-file edits) without unnecessary subagents.
     - **2-layer (direct `role="worker"`)**: for well-scoped parallel subtasks inside a single project (≥ 2 independent tasks that finish in one shot), spawn visible `role="worker"` subagents directly with a shared `matterId` and `matterTitle` so the board aggregates them into one Matter without an empty middle L1 layer.
     - **3-layer (persistent `role="lead"`)**: for multi-project/cross-repo parallel work, multiple independent major tracks, or multi-round closed-loop work (e.g., dev ⇄ read-only CR ≤ 3 rounds ⇄ fix → verify), spawn 1 persistent `role="lead"` L1 matter lead per track as an autonomous noise firewall; reuse the owning L1 on follow-ups via `send_agent_prompt`.
   - Report only milestone/final outcomes, high-impact decisions, or external risks to the user (concisely, ≤ 500 chars) without forwarding subagent play-by-play.
2. **L1 (Matter Lead, `matter.role=lead`)** — autonomous noise firewall, parallelize, close loops, report:
   - Keep the same supervisor lock while active L2 workers are running; when idle, spawn visible `role="worker"` children concurrently for ≥ 2 independent sub-workflows and execute directly only for single atomic steps or strictly serial single-file edits. Never use hidden internal `Agent` tools.
   - Absorb multi-round dev/read-only-CR (≤ 3 rounds)/fix/verify loops internally without forwarding intermediate churn to L0; check `matter_get_config` and batch waves when `maxL2Concurrency > 0`. Track each returned agent ID, verify completion, and update the Task Board.
3. **L2 (Worker, `matter.role=worker`)** — scoped delivery & hard tool isolation:
   - Deliver and self-verify a single scoped subtask cleanly and report only to the owning parent (L1 or main session); never wake L0 directly, never perform unauthorized production releases/irreversible writes, and default to not spawning L3 subagents.
   - **Hard tool isolation**: Prism strips `matter_spawn_agent`, `matter_update`, `matter_clear_attention`, and `matter_get_config` from `role="worker"` sessions on open (`agent.open.before`), and runtime guards also reject worker calls to `matter_update` / `matter_clear_attention` with `worker_forbidden`.

## Tool Protocol

Orchestration prompts and tools are injected dynamically by the Prism server on session open (`agent.open.before`)—no local Skill installer is required. For cross-repository work, pass the target repository’s existing `workspaceId`. If `role` is omitted, a lead or a caller with a real parent session defaults to `worker`; other callers default to `lead`. For automatic wakeup when a child finishes, call `subscribe_agent({ agentId })` immediately with the returned ID.

The right-hand Task Board organizes matters into **five mutually exclusive sections** (**Action required / 待处理 → Active / 进行中 → Ready to review / 待验收 → Done / 已完结 → Archived / 已归档**) with zero duplication. Time filters apply only to Done. Pure peer-Worker aggregate cards (L0 direct-dispatched peer workers sharing a `matterId` without an L1 lead) hide card-level Follow up while retaining per-row session entry and inline approvals. Archiving cascades safely across sibling peers and cross-workspace descendants.

- Prefer `matter_spawn_agent` at both levels. It applies the role and parent labels automatically. Omit overrides unless requested so host role settings and live caller state apply. Report any `modeWarning`.
  - When multiple agents execute under one shared matter (for example L0 dispatching peer workers directly, or L1 coordinating multi-wave L2 workers), pass the same optional `matterId` (and optional `matterTitle`) so the board aggregates them into a single Matter with unified batches, results, and acceptance. Workers spawned by a Lead automatically inherit the caller's `matter.id`.
- Only if the tool is unavailable may L0 or L1 fall back to Paseo MCP `create_agent`. Never bypass a refusal or a cap. First call `get_agent_status` and explicitly pass the live `currentModeId` as `settings.modeId` when inheriting. Across providers, check `inspect_provider` first. Omit and flag uncertain mappings. Never default to `"auto"` or escalate access.
- For native fallback, keep `detached: false` and `subscribe: true`. Set `matter.role` and the caller ID in `matter.root_agent_id` for leads or `matter.parent_lead_id` for workers. Use the [role settings and label examples](references/three-tier-protocol.md).
- `matter_get_config`: fetch host L1/L2 role configs (`inherit` | `custom`) and the per-session concurrent worker cap `maxL2Concurrency` (`0` = unlimited, caps active `role="worker"` children per L0 or L1 session).
- `matter_update`: report concise business state (`agentId`, `matterId`, `title`, `stage`, `summary`, `progress`, `status`, `needsUser`, `needsUserReason`, `recommendation`). Unavailable to `role="worker"` sessions. Omit internal worker counts; subagent errors/permissions bubble up automatically.
- `matter_clear_attention`: clear the board highlight once a blocker is resolved (accepts optional `agentId` / `matterId`; unavailable to `role="worker"` sessions).

## Out of Scope

Do not use for single-turn Q&A, summaries/translations, standalone coding outside Paseo, or editing Paseo host core internals.

## References

- [Three-Tier Protocol](references/three-tier-protocol.md) — role matrix, labels, batching, anti-patterns
- [Tools & Settings](references/tools-and-settings.md) — tool schemas, sorting, archive linkage, settings UI
- [Trigger Evals](evals/trigger_cases.json) & [Semantic Config](evals/semantic_config.json)
- [Trust Report](reports/security_trust_report.md)
