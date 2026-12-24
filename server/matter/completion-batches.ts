import { randomUUID } from "node:crypto";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { PaseoApi } from "../paseo-types.ts";
import { batchDurationMs } from "../../shared/matter-timing.ts";
import { completionDigest } from "../../shared/matter-summary.ts";
import {
  subagentResultKind, subagentResultVersion, type SubagentBatchEntry, type MatterGeneratedMessage,
} from "../../shared/matter-contracts.ts";
import { extractCompletionConclusion } from "./activity-probe.ts";
import { fetchHostAgents, hasActiveSiblingSubagents, isCompanionHelperAgent, shouldSuppressCompletionCard } from "./board-engine.ts";
import type { MatterBoardStore } from "./store.ts";

const TTL_MS = 30 * 60_000;

interface Batch {
  id: string;
  parent: string;
  paseo: PaseoApi;
  updated: number;
  revision: number;
  active: Map<string, string>;
  preparing: Set<string>;
  terminated: Set<string>;
  accepting: boolean;
  entries: Map<string, SubagentBatchEntry>;
  sealed: boolean;
}

export class CompletionBatches {
  private readonly store: MatterBoardStore;
  private readonly batches = new Map<string, Batch>();
  private readonly delivered = new Map<string, number>();
  private readonly chains = new Map<string, Promise<void>>();

  constructor(store: MatterBoardStore) {
    this.store = store;
  }

  private open(agent: PluginHookAgent, paseo: PaseoApi): Batch {
    const parent = agent.parentAgentId!;
    for (const batch of this.batches.values()) {
      if (batch.sealed || !batch.accepting || batch.parent !== parent) continue;
      // A later turn by the same child must not overwrite an earlier pending result.
      if (batch.active.has(agent.id) || [...batch.entries.values()].some((item) => item.agentId === agent.id)) {
        batch.accepting = false;
        continue;
      }
      return batch;
    }
    const batch: Batch = {
      id: randomUUID(), parent, paseo, updated: Date.now(), revision: 0,
      active: new Map(), preparing: new Set(), terminated: new Set(),
      accepting: true, entries: new Map(), sealed: false,
    };
    this.batches.set(batch.id, batch);
    return batch;
  }

  private key(agent: PluginHookAgent): string {
    const runtime = this.store.getRuntime(agent.id);
    return JSON.stringify([agent.id, runtime?.turnId ?? runtime?.turnStartedAt ?? runtime?.turnEndedAt]);
  }

  start(agent: PluginHookAgent, paseo: PaseoApi): void {
    if (!agent.parentAgentId || !agent.workspaceId || isCompanionHelperAgent(agent)) return;
    const batch = this.open(agent, paseo);
    batch.terminated.delete(agent.id);
    const runtime = this.store.ensureRuntime(agent.id, agent.workspaceId);
    runtime.batchId = batch.id;
    batch.active.set(agent.id, this.key(agent));
    batch.revision++;
    batch.updated = Date.now();
  }

  async finish(
    agent: PluginHookAgent, paseo: PaseoApi, outcome?: PluginTurnOutcome,
    termination?: "closed" | "archived",
  ): Promise<void> {
    if (!agent.parentAgentId || !agent.workspaceId || isCompanionHelperAgent(agent)) return;
    const runtime = this.store.getRuntime(agent.id);
    const key = this.key(agent);
    const prior = runtime?.batchId ? this.batches.get(runtime.batchId) : undefined;
    if (termination) {
      // A closing sibling can disappear before turn.before, or still look running in list().
      for (const batch of this.batches.values()) {
        if (!batch.sealed && batch.parent === agent.parentAgentId) {
          batch.terminated.add(agent.id);
          batch.revision++;
        }
      }
    }
    if (prior?.preparing.has(key)) return;
    if (runtime?.batchDelivered || this.delivered.has(key) || prior?.sealed || prior?.entries.has(key) ||
        (!outcome && !prior?.active.has(agent.id))) {
      // A close/archive can release an earlier sibling even without a turn.before.
      return this.enqueue(agent.parentAgentId);
    }

    // Reserve synchronously before reading the timeline. A concurrent sibling cannot
    // seal this batch while an entry is still being prepared.
    const batch = prior ?? this.open(agent, paseo);
    if (runtime) runtime.batchId = batch.id;
    batch.active.set(agent.id, key);
    batch.preparing.add(key);
    batch.revision++;
    batch.updated = Date.now();
    const finishedAt = runtime?.turnEndedAt ?? new Date().toISOString();
    const startedAt = Date.parse(runtime?.turnStartedAt ?? "");
    const turnId = runtime?.turnId;
    const completed = outcome?.kind === "completed";
    let conclusion = null;
    if (completed && turnId) {
      try {
        const page = await paseo.agents.ref(agent.id).timeline.refetch({
          direction: "tail", projection: "projected", limit: 1, wholeTurns: true,
        });
        if (!page.error) conclusion = extractCompletionConclusion(page.entries, turnId);
      } catch {
        // Missing timeline data never justifies borrowing an earlier turn.
      }
    }
    batch.preparing.delete(key);
    if (!this.batches.has(batch.id) || batch.active.get(agent.id) !== key || batch.entries.has(key)) return;
    const summary = outcome?.kind === "failed" ? completionDigest(outcome.error.message) : conclusion?.headline;
    const reason = outcome?.kind === "canceled" ? completionDigest(outcome.reason) : "";
    const message: MatterGeneratedMessage | undefined = summary ? undefined :
      outcome?.kind === "failed" ? { key: "failedSummary" } :
      outcome?.kind === "canceled" ? (reason
        ? { key: "canceledWithReason", values: { reason } } : { key: "canceledSummary" }) :
      !outcome ? { key: termination === "archived" ? "archivedSummary" : "closedSummary" } :
      { key: "completedSummary" };
    // Plain text is for older timeline clients. Persist only actual provider text.
    const headline = summary || (outcome?.kind === "failed" ? "Execution failed" :
      outcome?.kind === "canceled" ? (reason ? "Canceled · " + reason : "Canceled") :
      !outcome ? (termination === "archived" ? "Session archived" : "Session closed") : "Task completed");
    if (summary && this.key(agent) === key) {
      this.store.upsertMatter(agent.id, { workspaceId: agent.workspaceId, summary, autoSummary: true });
    }
    const title = agent.title?.trim();
    batch.entries.set(key, {
      agentId: agent.id, workspaceId: agent.workspaceId, title: title || "子智能体",
      ...(!title && { titleMessage: { key: "subagentTitle" } }),
      provider: agent.provider, model: this.store.getAgentSessionMeta(agent.id)?.model ?? null,
      // Legacy timeline clients have two outcomes. Interrupted work must never appear successful.
      outcome: completed ? "completed" : "failed", headline,
      excerpt: conclusion?.excerpt ?? headline,
      ...(message && { headlineMessage: message, excerptMessage: message }),
      durationMs: Date.parse(finishedAt) >= startedAt ? Date.parse(finishedAt) - startedAt : null,
      finishedAt,
    });
    batch.active.delete(agent.id);
    batch.updated = Date.now();
    batch.revision++;
    await this.enqueue(batch.parent);
  }

  private enqueue(parent: string): Promise<void> {
    const previous = this.chains.get(parent) ?? Promise.resolve();
    const work = previous.then(async () => {
      for (const batch of [...this.batches.values()]) {
        if (batch.parent !== parent || batch.active.size || !batch.entries.size) continue;
        try {
          await this.settle(batch);
        } catch (error) {
          console.error("[matter-board] batch pending retry", batch.id, error);
        }
      }
    }).finally(() => {
      if (this.chains.get(parent) === work) this.chains.delete(parent);
    });
    this.chains.set(parent, work);
    return work;
  }

  private async settle(batch: Batch): Promise<void> {
    const entries = [...batch.entries.values()];
    if (!batch.sealed) {
      const revision = batch.revision;
      const agents = await fetchHostAgents(batch.paseo);
      if (revision !== batch.revision) return;
      const finished = new Set([...batch.terminated, ...entries.map((entry) => entry.agentId)]);
      if (hasActiveSiblingSubagents({
        parentAgentId: batch.parent, finishedAgentId: entries[0].agentId,
        workspaceAgents: agents, finishedIds: finished,
      })) return;
      for (const entry of entries) {
        const self = agents.find((agent) => agent.id === entry.agentId);
        if (batch.terminated.has(entry.agentId) || self?.archivedAt || self?.status === "closed" ||
            this.store.getRuntime(entry.agentId)?.batchId !== batch.id) continue;
        if (shouldSuppressCompletionCard({
          agentId: entry.agentId, outcomeKind: entry.outcome,
          backgroundWorkCount: self?.backgroundWork?.count,
          needsUser: this.store.getMatter(entry.agentId)?.needsUser, workspaceAgents: agents,
        })) return;
      }
      batch.sealed = true;
    }

    // Timeline reads can settle out of order. The last response may have finished first.
    const last = entries.reduce((a, b) => Date.parse(a.finishedAt) > Date.parse(b.finishedAt) ? a : b);
    await batch.paseo.agents.ref(batch.parent).timeline.append({
      type: "plugin", id: "subagent-batch-" + batch.id, kind: subagentResultKind,
      version: subagentResultVersion,
      data: {
        ...last,
        ...(entries.length > 1 && {
          title: entries.length + " 个子智能体",
          titleMessage: { key: "batchTitle", values: { count: entries.length } },
        }),
        outcome: entries.some((entry) => entry.outcome === "failed") ? "failed" : "completed",
        durationMs: batchDurationMs(entries),
        batchId: batch.id, entries,
      },
    });
    for (const [key, entry] of batch.entries) {
      this.delivered.set(key, Date.now());
      this.store.recordBatchDelivery(entry.agentId, batch.id);
    }
    this.batches.delete(batch.id);
  }

  async sweep(now = Date.now()): Promise<void> {
    const parents = new Set<string>();
    for (const [key, at] of this.delivered) if (now - at > TTL_MS) this.delivered.delete(key);
    for (const batch of this.batches.values()) {
      if (this.chains.has(batch.parent)) continue;
      if (now - batch.updated > TTL_MS && !batch.preparing.size) {
        // Stop admitting new members. Never expire a result awaiting append confirmation.
        batch.accepting = false;
        if (!batch.entries.size) {
          this.batches.delete(batch.id);
          continue;
        }
        if (batch.active.size) {
          // Lost terminal hooks must not hold the other results forever. A fresh
          // workspace read below still gates delivery on running siblings.
          batch.active.clear();
          batch.revision++;
        }
      }
      if (!batch.active.size) parents.add(batch.parent);
    }
    await Promise.all([...parents].map((parent) => this.enqueue(parent)));
  }
}
