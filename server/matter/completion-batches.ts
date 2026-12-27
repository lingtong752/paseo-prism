import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import {
  createSerializedJsonWriter,
  prismPluginDataDir,
  readTextFileIfPresent,
  type SerializedJsonWriter,
} from "../atomic-json-store.ts";
import { batchDurationMs } from "../../shared/matter-timing.ts";
import { completionDigest } from "../../shared/matter-summary.ts";
import {
  subagentResultKind, subagentResultVersion, type SubagentBatchEntry, type MatterGeneratedMessage,
  type TurnOutcome,
} from "../../shared/matter-contracts.ts";
import { MATTER_ID_LABEL, type DeliverableEvidence } from "../../shared/matter-domain.ts";
import { extractCompletionConclusion } from "./activity-probe.ts";
import { extractDeliverableEvidence, type TimelineEntryLike } from "./deliverable-evidence.ts";
import {
  extractParentId,
  fetchHostAgents,
  hasActiveSiblingSubagents,
  isCompanionHelperAgent,
  shouldSuppressCompletionCard,
} from "./board-engine.ts";
import type { HostAgentDirectoryCache } from "./host-agent-cache.ts";
import type { MatterBoardStore } from "./store.ts";

const TTL_MS = 30 * 60_000;
const DELIVERED_TTL_MS = 24 * 60 * 60_000;
const MAX_DELIVERED_IDS = 500;

export function pendingCompletionBatchesFilePath(): string {
  return join(prismPluginDataDir(), "pending-completion-batches.json");
}

export interface CompletionBatchesOptions {
  /** Persist pendingFlush / deliveredBatchIds to disk. Defaults to store persistence or filePath presence. */
  readonly persist?: boolean;
  /** Custom persistence file path; defaults to $PASEO_HOME/plugin-data/paseo-prism/pending-completion-batches.json. */
  readonly filePath?: string;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly deliveredTtlMs?: number;
  readonly hostCache?: Pick<HostAgentDirectoryCache, "isLiveSubscribed" | "getAllAgents">;
}

export interface PersistedPendingBatch {
  readonly id: string;
  readonly parent: string;
  readonly matterId?: string | null;
  readonly updated: number;
  readonly revision: number;
  readonly accepting: boolean;
  readonly sealed: boolean;
  readonly active: ReadonlyArray<readonly [string, string]>;
  readonly terminated: readonly string[];
  readonly entries: ReadonlyArray<readonly [string, SubagentBatchEntry]>;
  readonly resultIds?: Readonly<Record<string, string>>;
}

export interface PersistedCompletionBatchesFile {
  readonly version: 1;
  readonly savedAt: string;
  readonly pendingFlush: readonly PersistedPendingBatch[];
  readonly activeBatches?: readonly PersistedPendingBatch[];
  readonly deliveredBatchIds: Readonly<Record<string, number>>;
  readonly deliveredKeys?: Readonly<Record<string, number>>;
}

interface Batch {
  id: string;
  parent: string;
  matterId: string | null;
  paseo: PaseoApi | null;
  updated: number;
  revision: number;
  active: Map<string, string>;
  preparing: Set<string>;
  terminated: Set<string>;
  accepting: boolean;
  entries: Map<string, SubagentBatchEntry>;
  resultIds: Map<string, string>;
  sealed: boolean;
  recovered?: boolean;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePersistedEntry(raw: unknown): SubagentBatchEntry | null {
  if (!isObjectRecord(raw)) return null;
  if (typeof raw.agentId !== "string" || !raw.agentId.trim()) return null;
  if (typeof raw.workspaceId !== "string" || !raw.workspaceId.trim()) return null;
  if (typeof raw.title !== "string") return null;
  if (typeof raw.provider !== "string") return null;
  if (raw.outcome !== "completed" && raw.outcome !== "failed") return null;
  if (typeof raw.headline !== "string" || typeof raw.excerpt !== "string") return null;
  if (typeof raw.finishedAt !== "string" || !raw.finishedAt.trim()) return null;
  const turnOutcome: TurnOutcome | undefined =
    raw.turnOutcome === "completed" || raw.turnOutcome === "failed" || raw.turnOutcome === "canceled"
      ? raw.turnOutcome
      : undefined;
  const durationMs =
    typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
      ? Math.round(raw.durationMs)
      : null;
  const entry: SubagentBatchEntry = {
    agentId: raw.agentId,
    workspaceId: raw.workspaceId,
    ...(typeof raw.matterId === "string" || raw.matterId === null ? { matterId: raw.matterId } : {}),
    title: raw.title,
    ...(isObjectRecord(raw.titleMessage) ? { titleMessage: raw.titleMessage as MatterGeneratedMessage } : {}),
    provider: raw.provider,
    model: typeof raw.model === "string" ? raw.model : null,
    outcome: raw.outcome,
    ...(turnOutcome ? { turnOutcome } : {}),
    headline: raw.headline,
    ...(isObjectRecord(raw.headlineMessage) ? { headlineMessage: raw.headlineMessage as MatterGeneratedMessage } : {}),
    excerpt: raw.excerpt,
    ...(isObjectRecord(raw.excerptMessage) ? { excerptMessage: raw.excerptMessage as MatterGeneratedMessage } : {}),
    durationMs,
    finishedAt: raw.finishedAt,
  };
  return entry;
}

function parsePersistedBatch(raw: unknown, forceSealed: boolean): PersistedPendingBatch | null {
  if (!isObjectRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (typeof raw.parent !== "string" || !raw.parent.trim()) return null;
  if (!Array.isArray(raw.entries)) return null;
  const entries: Array<readonly [string, SubagentBatchEntry]> = [];
  for (const pair of raw.entries) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string") continue;
    const parsedEntry = parsePersistedEntry(pair[1]);
    if (parsedEntry) entries.push([pair[0], parsedEntry]);
  }
  if (!entries.length) return null;
  const active: Array<readonly [string, string]> = [];
  if (Array.isArray(raw.active)) {
    for (const pair of raw.active) {
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string") {
        active.push([pair[0], pair[1]]);
      }
    }
  }
  const terminated: string[] = [];
  if (Array.isArray(raw.terminated)) {
    for (const id of raw.terminated) {
      if (typeof id === "string" && id.trim()) terminated.push(id);
    }
  }
  const resultIds: Record<string, string> = {};
  if (isObjectRecord(raw.resultIds)) {
    for (const [key, value] of Object.entries(raw.resultIds)) {
      if (typeof value === "string" && value.trim()) resultIds[key] = value;
    }
  }
  const parsedMatterId =
    typeof raw.matterId === "string" && raw.matterId.trim()
      ? raw.matterId.trim()
      : raw.matterId === null
        ? null
        : entries.find(([, entry]) => typeof entry.matterId === "string" && entry.matterId.trim())?.[1].matterId ??
          null;
  return {
    id: raw.id.trim(),
    parent: raw.parent.trim(),
    ...(parsedMatterId !== null ? { matterId: parsedMatterId } : {}),
    updated: typeof raw.updated === "number" && Number.isFinite(raw.updated) ? raw.updated : Date.now(),
    revision: typeof raw.revision === "number" && Number.isFinite(raw.revision) ? raw.revision : 0,
    accepting: forceSealed ? false : raw.accepting === true,
    sealed: forceSealed || raw.sealed === true,
    active: forceSealed ? [] : active,
    terminated,
    entries,
    ...(Object.keys(resultIds).length > 0 ? { resultIds } : {}),
  };
}

function trimTimestampRecord(map: Map<string, number>, maxSize: number): Record<string, number> {
  const sorted = [...map.entries()].sort((left, right) => right[1] - left[1]).slice(0, maxSize);
  if (map.size > maxSize) {
    map.clear();
    for (const [key, ts] of sorted) map.set(key, ts);
  }
  return Object.fromEntries(sorted);
}

export class CompletionBatches {
  private readonly store: MatterBoardStore;
  private readonly hostCache?: Pick<HostAgentDirectoryCache, "isLiveSubscribed" | "getAllAgents">;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly deliveredTtlMs: number;
  private readonly persistToDisk: boolean;
  private readonly filePath: string;
  private readonly writer: SerializedJsonWriter | null;
  private readonly batches = new Map<string, Batch>();
  private readonly delivered = new Map<string, number>();
  private readonly deliveredBatchIds = new Map<string, number>();
  private readonly chains = new Map<string, Promise<void>>();
  private paseo: PaseoApi | null = null;
  private hydrated = false;
  private hydratePromise: Promise<number> | null = null;
  private dirty = false;
  private hasPersistedFile = false;
  private disposed = false;

  constructor(store: MatterBoardStore, options: CompletionBatchesOptions = {}) {
    this.store = store;
    this.hostCache = options.hostCache;
    this.now = options.now ?? Date.now;
    this.ttlMs = Math.max(1, options.ttlMs ?? TTL_MS);
    this.deliveredTtlMs = Math.max(this.ttlMs, options.deliveredTtlMs ?? DELIVERED_TTL_MS);
    this.persistToDisk = options.persist ?? (Boolean(options.filePath) || store.isPersistenceEnabled());
    this.filePath = options.filePath ?? pendingCompletionBatchesFilePath();
    this.writer = this.persistToDisk
      ? createSerializedJsonWriter(this.filePath, "[matter-board/completion-batches]")
      : null;
    if (!this.persistToDisk) {
      this.hydrated = true;
    }
  }

  getPendingFlushBatchIds(): readonly string[] {
    return [...this.batches.values()]
      .filter((batch) => batch.sealed && batch.entries.size > 0)
      .map((batch) => batch.id);
  }

  getDeliveredBatchIds(): readonly string[] {
    return [...this.deliveredBatchIds.keys()];
  }

  hasPendingBatches(): boolean {
    return this.batches.size > 0;
  }

  attachPaseo(paseo: PaseoApi): boolean {
    this.paseo = paseo;
    let hasReadyPending = false;
    for (const batch of this.batches.values()) {
      if (!batch.paseo) batch.paseo = paseo;
      if (!batch.active.size && batch.entries.size > 0) hasReadyPending = true;
    }
    return hasReadyPending;
  }

  private serializeBatch(batch: Batch): PersistedPendingBatch {
    const resultIds = Object.fromEntries(batch.resultIds.entries());
    return {
      id: batch.id,
      parent: batch.parent,
      ...(batch.matterId !== null ? { matterId: batch.matterId } : {}),
      updated: batch.updated,
      revision: batch.revision,
      accepting: batch.accepting,
      sealed: batch.sealed,
      active: [...batch.active.entries()],
      terminated: [...batch.terminated],
      entries: [...batch.entries.entries()],
      ...(Object.keys(resultIds).length > 0 ? { resultIds } : {}),
    };
  }

  private serializeState(): string {
    const pendingFlush: PersistedPendingBatch[] = [];
    const activeBatches: PersistedPendingBatch[] = [];
    for (const batch of this.batches.values()) {
      if (!batch.entries.size || this.deliveredBatchIds.has(batch.id)) continue;
      const serialized = this.serializeBatch(batch);
      if (batch.sealed) pendingFlush.push(serialized);
      else activeBatches.push(serialized);
    }
    const payload: PersistedCompletionBatchesFile = {
      version: 1,
      savedAt: new Date(this.now()).toISOString(),
      pendingFlush,
      ...(activeBatches.length > 0 ? { activeBatches } : {}),
      deliveredBatchIds: trimTimestampRecord(this.deliveredBatchIds, MAX_DELIVERED_IDS),
      ...(this.delivered.size > 0
        ? { deliveredKeys: trimTimestampRecord(this.delivered, MAX_DELIVERED_IDS) }
        : {}),
    };
    return JSON.stringify(payload);
  }

  private schedulePersist(): void {
    if (!this.persistToDisk || !this.writer || this.disposed) return;
    this.dirty = true;
    this.hasPersistedFile = true;
    void this.writer.schedule(() => {
      this.dirty = false;
      return this.serializeState();
    });
  }

  async flushSave(force = false): Promise<void> {
    if (!this.persistToDisk || !this.writer) return;
    const shouldWrite = force || this.dirty;
    if (!shouldWrite) return this.writer.whenIdle();
    this.hasPersistedFile = true;
    return this.writer.flush(() => {
      this.dirty = false;
      return this.serializeState();
    }, true);
  }

  private pruneDelivered(now: number): boolean {
    let changed = false;
    for (const [key, at] of this.delivered) {
      if (now - at > this.ttlMs) {
        this.delivered.delete(key);
        changed = true;
      }
    }
    for (const [batchId, at] of this.deliveredBatchIds) {
      if (now - at > this.deliveredTtlMs) {
        this.deliveredBatchIds.delete(batchId);
        changed = true;
      }
    }
    return changed;
  }

  async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    await this.hydrate();
  }

  async hydrate(): Promise<number> {
    if (!this.persistToDisk) {
      this.hydrated = true;
      return 0;
    }
    if (this.hydratePromise) return this.hydratePromise;
    this.hydratePromise = this.readFromDisk().finally(() => {
      this.hydratePromise = null;
    });
    return this.hydratePromise;
  }

  private async readFromDisk(): Promise<number> {
    await this.writer?.whenIdle();
    let content: string | null;
    try {
      content = await readTextFileIfPresent(this.filePath);
    } catch (error) {
      console.error("[matter-board/completion-batches] failed to read pending batches:", this.filePath, error);
      this.hydrated = true;
      return 0;
    }
    if (content === null) {
      this.hydrated = true;
      return 0;
    }
    this.hasPersistedFile = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      console.error("[matter-board/completion-batches] pending batches unreadable, starting empty:", this.filePath, error);
      this.hydrated = true;
      return 0;
    }
    if (!isObjectRecord(parsed) || (parsed.version !== undefined && parsed.version !== 1)) {
      console.error("[matter-board/completion-batches] invalid pending batches format, starting empty:", this.filePath);
      this.hydrated = true;
      return 0;
    }

    const now = this.now();
    let needsRewrite = false;

    if (isObjectRecord(parsed.deliveredBatchIds)) {
      for (const [batchId, at] of Object.entries(parsed.deliveredBatchIds)) {
        if (typeof at !== "number" || !Number.isFinite(at)) continue;
        if (now - at > this.deliveredTtlMs) {
          needsRewrite = true;
          continue;
        }
        const existing = this.deliveredBatchIds.get(batchId) ?? 0;
        if (at > existing) this.deliveredBatchIds.set(batchId, at);
      }
    }

    if (isObjectRecord(parsed.deliveredKeys)) {
      for (const [key, at] of Object.entries(parsed.deliveredKeys)) {
        if (typeof at !== "number" || !Number.isFinite(at)) continue;
        if (now - at > this.ttlMs) {
          needsRewrite = true;
          continue;
        }
        const existing = this.delivered.get(key) ?? 0;
        if (at > existing) this.delivered.set(key, at);
      }
    }

    const rawPendingFlush = Array.isArray(parsed.pendingFlush) ? parsed.pendingFlush : [];
    const rawActiveBatches = Array.isArray(parsed.activeBatches) ? parsed.activeBatches : [];
    const candidates: PersistedPendingBatch[] = [];
    for (const raw of rawPendingFlush) {
      const batch = parsePersistedBatch(raw, true);
      if (batch) candidates.push(batch);
      else needsRewrite = true;
    }
    for (const raw of rawActiveBatches) {
      const batch = parsePersistedBatch(raw, false);
      if (batch) candidates.push(batch);
      else needsRewrite = true;
    }

    let restored = 0;
    for (const candidate of candidates) {
      if (this.deliveredBatchIds.has(candidate.id) || this.batches.has(candidate.id)) {
        if (this.deliveredBatchIds.has(candidate.id)) needsRewrite = true;
        continue;
      }
      const remainingEntries = new Map<string, SubagentBatchEntry>();
      const remainingResultIds = new Map<string, string>();
      for (const [key, entry] of candidate.entries) {
        const runtime = this.store.getRuntime(entry.agentId);
        const alreadyDelivered =
          this.delivered.has(key) ||
          (runtime?.batchId === candidate.id && runtime.batchDelivered === true);
        if (alreadyDelivered) {
          needsRewrite = true;
          continue;
        }
        remainingEntries.set(key, entry);
        const savedResultId = candidate.resultIds?.[key];
        if (savedResultId) remainingResultIds.set(key, savedResultId);
      }
      if (!remainingEntries.size) {
        this.deliveredBatchIds.set(candidate.id, now);
        needsRewrite = true;
        continue;
      }
      this.batches.set(candidate.id, {
        id: candidate.id,
        parent: candidate.parent,
        matterId: candidate.matterId ?? null,
        paseo: this.paseo,
        updated: candidate.updated,
        revision: candidate.revision,
        active: new Map(candidate.active),
        preparing: new Set(),
        terminated: new Set(candidate.terminated),
        accepting: candidate.accepting,
        entries: remainingEntries,
        resultIds: remainingResultIds,
        sealed: candidate.sealed,
        recovered: true,
      });
      restored += 1;
    }

    this.hydrated = true;
    if (needsRewrite) {
      this.schedulePersist();
    }
    return restored;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      await this.writer?.whenIdle();
      return;
    }
    this.disposed = true;
    if (!this.persistToDisk || !this.writer) return;
    const hasData =
      this.dirty ||
      this.hasPersistedFile ||
      this.deliveredBatchIds.size > 0 ||
      [...this.batches.values()].some((batch) => batch.entries.size > 0);
    if (!hasData) {
      await this.writer.whenIdle();
      return;
    }
    const snapshot = this.serializeState();
    this.dirty = false;
    await this.writer.flush(() => snapshot, true);
  }

  private isParentLead(parentAgentId: string | null | undefined): boolean {
    if (!parentAgentId) return false;
    const meta = this.store.getAgentSessionMeta(parentAgentId);
    const role = (meta?.role ?? meta?.labels?.["matter.role"])?.trim().toLowerCase();
    return role === "lead";
  }

  private shouldWriteStandaloneAutoSummary(agent: PluginHookAgent): boolean {
    const hookLabels = (agent as { labels?: Record<string, string> }).labels;
    const meta = this.store.getAgentSessionMeta(agent.id);
    const role = (
      hookLabels?.["matter.role"] ??
      meta?.role ??
      meta?.labels?.["matter.role"]
    )
      ?.trim()
      .toLowerCase();
    if (role === "worker") return false;
    if (this.isParentLead(agent.parentAgentId)) return false;
    const matterId = this.resolveMatterId(agent);
    if (matterId && matterId !== agent.id) return false;
    const existing = this.store.getMatter(agent.id);
    if (
      existing &&
      ((existing.matterId && existing.matterId !== agent.id) ||
        (existing.executorIds?.length ?? 0) > 1)
    ) {
      return false;
    }
    return true;
  }

  private resolveMatterId(agent: PluginHookAgent): string | null {
    const hookLabels = (agent as { labels?: Record<string, string> }).labels;
    const labelMatterId =
      typeof hookLabels?.[MATTER_ID_LABEL] === "string" && hookLabels[MATTER_ID_LABEL].trim()
        ? hookLabels[MATTER_ID_LABEL].trim()
        : null;
    if (labelMatterId) return labelMatterId;
    const metaMatterId = this.store.getAgentSessionMeta(agent.id)?.labels?.[MATTER_ID_LABEL]?.trim();
    if (metaMatterId) return metaMatterId;
    const direct = this.store.resolveMatterIdForAgent(agent.id);
    if (direct) return direct;
    if (agent.parentAgentId && this.isParentLead(agent.parentAgentId)) {
      const parentMeta = this.store.getAgentSessionMeta(agent.parentAgentId);
      const parentLabelMatterId = parentMeta?.labels?.[MATTER_ID_LABEL]?.trim();
      if (parentLabelMatterId) return parentLabelMatterId;
      const parentMatterId = this.store.resolveMatterIdForAgent(agent.parentAgentId);
      if (parentMatterId) return parentMatterId;
      return agent.parentAgentId;
    }
    return null;
  }

  private resolveBatchMatterId(agent: PluginHookAgent): string | null {
    const hookLabels = (agent as { labels?: Record<string, string> }).labels;
    const labelMatterId =
      typeof hookLabels?.[MATTER_ID_LABEL] === "string" && hookLabels[MATTER_ID_LABEL].trim()
        ? hookLabels[MATTER_ID_LABEL].trim()
        : null;
    if (labelMatterId) return labelMatterId;
    const metaMatterId = this.store.getAgentSessionMeta(agent.id)?.labels?.[MATTER_ID_LABEL]?.trim();
    if (metaMatterId) return metaMatterId;
    const direct = this.store.resolveMatterIdForAgent(agent.id);
    if (direct && direct !== agent.id) return direct;
    if (agent.parentAgentId && this.isParentLead(agent.parentAgentId)) {
      const parentMeta = this.store.getAgentSessionMeta(agent.parentAgentId);
      const parentLabelMatterId = parentMeta?.labels?.[MATTER_ID_LABEL]?.trim();
      if (parentLabelMatterId) return parentLabelMatterId;
      const parentMatterId = this.store.resolveMatterIdForAgent(agent.parentAgentId);
      if (parentMatterId) return parentMatterId;
      return agent.parentAgentId;
    }
    return null;
  }

  private persistBatchSnapshot(batch: Batch, status: "running" | "settled"): void {
    const entries = [...batch.entries.values()];
    const memberIds = Array.from(new Set([...batch.active.keys(), ...entries.map((item) => item.agentId)]));
    const parentInheritedMatterId = this.isParentLead(batch.parent)
      ? this.store.resolveMatterIdForAgent(batch.parent) ?? batch.parent
      : null;
    const matterId =
      batch.matterId ??
      entries.find((item) => item.matterId)?.matterId ??
      memberIds.map((id) => this.store.resolveMatterIdForAgent(id)).find(Boolean) ??
      parentInheritedMatterId ??
      null;
    const startedCandidates: string[] = [];
    const existingBatch = this.store.getExecutionBatch(batch.id);
    if (existingBatch?.startedAt) startedCandidates.push(existingBatch.startedAt);
    for (const memberId of memberIds) {
      const started = this.store.getRuntime(memberId)?.turnStartedAt;
      if (started) startedCandidates.push(started);
    }
    for (const entry of entries) {
      if (entry.durationMs != null) {
        const endMs = Date.parse(entry.finishedAt);
        if (Number.isFinite(endMs)) {
          startedCandidates.push(new Date(endMs - entry.durationMs).toISOString());
        }
      }
    }
    startedCandidates.sort((a, b) => Date.parse(a) - Date.parse(b));
    const endedCandidates = entries
      .map((item) => item.finishedAt)
      .sort((a, b) => Date.parse(b) - Date.parse(a));
    const completedCount = entries.filter((item) => (item.turnOutcome ?? item.outcome) === "completed").length;
    const canceledCount = entries.filter((item) => item.turnOutcome === "canceled").length;
    const failedCount = entries.length - completedCount - canceledCount;
    const wallDurationMs = status === "settled" && entries.length > 0 ? batchDurationMs(entries) : null;
    this.store.recordExecutionBatch({
      batchId: batch.id,
      matterId,
      parentAgentId: batch.parent,
      waveIndex: 1,
      agentIds: memberIds,
      status,
      startedAt: startedCandidates[0] ?? null,
      endedAt: status === "settled" ? endedCandidates[0] ?? null : null,
      wallDurationMs: wallDurationMs != null ? Math.round(wallDurationMs) : null,
      completedCount,
      failedCount,
      canceledCount,
    });
  }

  private open(agent: PluginHookAgent, paseo: PaseoApi): Batch {
    const parent = agent.parentAgentId!;
    const matterId = this.resolveBatchMatterId(agent);
    for (const batch of this.batches.values()) {
      if (batch.sealed || !batch.accepting || batch.parent !== parent) continue;
      if (batch.matterId !== matterId) continue;
      // A later turn by the same child must not overwrite an earlier pending result.
      if (batch.active.has(agent.id) || [...batch.entries.values()].some((item) => item.agentId === agent.id)) {
        batch.accepting = false;
        continue;
      }
      return batch;
    }
    const batch: Batch = {
      id: randomUUID(), parent, matterId, paseo, updated: this.now(), revision: 0,
      active: new Map(), preparing: new Set(), terminated: new Set(),
      accepting: true, entries: new Map(), resultIds: new Map(), sealed: false,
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
    this.paseo = paseo;
    const batch = this.open(agent, paseo);
    batch.terminated.delete(agent.id);
    const runtime = this.store.ensureRuntime(agent.id, agent.workspaceId);
    runtime.batchId = batch.id;
    batch.active.set(agent.id, this.key(agent));
    batch.revision++;
    batch.updated = this.now();
    this.persistBatchSnapshot(batch, "running");
  }

  async finish(
    agent: PluginHookAgent, paseo: PaseoApi, outcome?: PluginTurnOutcome,
    termination?: "closed" | "archived",
  ): Promise<void> {
    if (!agent.parentAgentId || !agent.workspaceId || isCompanionHelperAgent(agent)) return;
    this.paseo = paseo;
    await this.ensureHydrated();
    const runtime = this.store.getRuntime(agent.id);
    const key = this.key(agent);
    const prior = runtime?.batchId ? this.batches.get(runtime.batchId) : undefined;
    if (prior && !prior.paseo) prior.paseo = paseo;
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
    batch.updated = this.now();
    const finishedAt = runtime?.turnEndedAt ?? new Date().toISOString();
    const startedAt = Date.parse(runtime?.turnStartedAt ?? "");
    const turnId = runtime?.turnId;
    const completed = outcome?.kind === "completed";
    let conclusion = null;
    let turnTimelineEntries: readonly TimelineEntryLike[] = [];
    if (completed && turnId) {
      try {
        const page = await paseo.agents.ref(agent.id).timeline.refetch({
          direction: "tail", projection: "projected", limit: 1, wholeTurns: true,
        });
        if (!page.error) {
          turnTimelineEntries = Array.isArray(page.entries) ? page.entries : [];
          conclusion = extractCompletionConclusion(page.entries, turnId);
        }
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
    if (summary && this.key(agent) === key && this.shouldWriteStandaloneAutoSummary(agent)) {
      const existingMatter = this.store.getMatter(agent.id);
      this.store.upsertMatter(agent.id, {
        workspaceId: existingMatter?.workspaceId ?? agent.workspaceId,
        summary,
        autoSummary: true,
      });
    }
    const title = agent.title?.trim();
    const turnOutcome: TurnOutcome = completed
      ? "completed"
      : outcome?.kind === "canceled" || !outcome
        ? "canceled"
        : "failed";
    const matterId = this.resolveMatterId(agent);
    const trustedEndMs =
      outcome || runtime?.turnEndedAt ? Date.parse(runtime?.turnEndedAt ?? finishedAt) : Number.NaN;
    const durationMs =
      Number.isFinite(trustedEndMs) && Number.isFinite(startedAt) && trustedEndMs >= startedAt
        ? trustedEndMs - startedAt
        : null;
    const entry: SubagentBatchEntry = {
      agentId: agent.id, workspaceId: agent.workspaceId, matterId, title: title || "子智能体",
      ...(!title && { titleMessage: { key: "subagentTitle" } }),
      provider: agent.provider, model: this.store.getAgentSessionMeta(agent.id)?.model ?? null,
      // Legacy timeline clients have two outcomes. Interrupted work must never appear successful.
      outcome: completed ? "completed" : "failed", turnOutcome, headline,
      excerpt: conclusion?.excerpt ?? headline,
      ...(message && { headlineMessage: message, excerptMessage: message }),
      durationMs,
      finishedAt,
    };
    batch.entries.set(key, entry);
    const resultId = `${batch.id}:${agent.id}:${turnId ?? finishedAt}`;
    batch.resultIds.set(key, resultId);
    const rawSummaryText =
      outcome?.kind === "failed"
        ? outcome.error.message
        : turnTimelineEntries.length > 0
          ? undefined
          : (conclusion?.excerpt ?? headline);
    const evidence = extractDeliverableEvidence({
      summaryText: rawSummaryText,
      timelineEntries: turnTimelineEntries,
      turnId,
    });
    this.ensureDeliveryResultRecorded(batch.id, resultId, entry, evidence);
    batch.active.delete(agent.id);
    batch.updated = this.now();
    batch.revision++;
    this.persistBatchSnapshot(batch, "running");
    this.schedulePersist();
    await this.enqueue(batch.parent);
  }

  private ensureDeliveryResultRecorded(
    batchId: string,
    resultId: string,
    entry: SubagentBatchEntry,
    evidence?: DeliverableEvidence,
  ): void {
    if (this.store.hasDeliveryResult(resultId)) return;
    const turnOutcome: TurnOutcome = entry.turnOutcome ?? entry.outcome;
    const resolvedEvidence =
      evidence ?? extractDeliverableEvidence({ summaryText: entry.excerpt || entry.headline });
    this.store.recordDeliveryResult({
      resultId,
      matterId: entry.matterId ?? this.store.resolveMatterIdForAgent(entry.agentId) ?? null,
      batchId,
      agentId: entry.agentId,
      workspaceId: entry.workspaceId,
      title: entry.title,
      ...(entry.titleMessage ? { titleMessage: entry.titleMessage } : {}),
      provider: entry.provider,
      model: entry.model,
      outcome: turnOutcome,
      headline: entry.headline,
      ...(entry.headlineMessage ? { headlineMessage: entry.headlineMessage } : {}),
      excerpt: entry.excerpt,
      ...(entry.excerptMessage ? { excerptMessage: entry.excerptMessage } : {}),
      durationMs: entry.durationMs != null ? Math.round(entry.durationMs) : null,
      finishedAt: entry.finishedAt,
      acceptedAt: null,
      evidence: resolvedEvidence,
    });
  }

  private async isBatchAlreadyOnParentTimeline(paseo: PaseoApi, parentAgentId: string, batchId: string): Promise<boolean> {
    const timeline = paseo.agents.ref(parentAgentId)?.timeline;
    if (!timeline || typeof timeline.refetch !== "function") return false;
    try {
      const page = await timeline.refetch({
        direction: "tail",
        projection: "projected",
        limit: 20,
      });
      if (!page || page.error || !Array.isArray(page.entries)) return false;
      const expectedId = "subagent-batch-" + batchId;
      return page.entries.some((entry) => {
        const item = entry?.item as { type?: string; kind?: string; id?: string } | undefined;
        return item?.type === "plugin" && item.kind === subagentResultKind && item.id === expectedId;
      });
    } catch {
      return false;
    }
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
          if (!this.disposed) {
            await this.flushSave(true);
          }
        }
      }
    }).finally(() => {
      if (this.chains.get(parent) === work) this.chains.delete(parent);
    });
    this.chains.set(parent, work);
    return work;
  }

  private resolveHostAgentMatterId(agent: PaseoAgent): string | null {
    const labelMatterId =
      typeof agent.labels?.[MATTER_ID_LABEL] === "string" && agent.labels[MATTER_ID_LABEL].trim()
        ? agent.labels[MATTER_ID_LABEL].trim()
        : null;
    if (labelMatterId) return labelMatterId;
    const metaMatterId = this.store.getAgentSessionMeta(agent.id)?.labels?.[MATTER_ID_LABEL]?.trim();
    if (metaMatterId) return metaMatterId;
    const direct = this.store.resolveMatterIdForAgent(agent.id);
    return direct && direct !== agent.id ? direct : null;
  }

  private scopeAgentsForSiblingCheck(batch: Batch, agents: readonly PaseoAgent[]): readonly PaseoAgent[] {
    const batchMemberIds = new Set<string>([
      ...batch.active.keys(),
      ...[...batch.entries.values()].map((entry) => entry.agentId),
    ]);
    const excludedRoots = new Set<string>();
    for (const agent of agents) {
      if (batchMemberIds.has(agent.id)) continue;
      if (extractParentId(agent) !== batch.parent) continue;
      const siblingMatterId = this.resolveHostAgentMatterId(agent);
      if (siblingMatterId !== batch.matterId) {
        excludedRoots.add(agent.id);
      }
    }
    if (!excludedRoots.size) return agents;
    const childrenByParent = new Map<string, string[]>();
    for (const agent of agents) {
      const parent = extractParentId(agent);
      if (!parent) continue;
      const list = childrenByParent.get(parent) ?? [];
      list.push(agent.id);
      childrenByParent.set(parent, list);
    }
    const excluded = new Set<string>(excludedRoots);
    for (const id of excluded) {
      for (const childId of childrenByParent.get(id) ?? []) {
        excluded.add(childId);
      }
    }
    return agents.filter((agent) => !excluded.has(agent.id));
  }

  private async settle(batch: Batch): Promise<void> {
    if (this.deliveredBatchIds.has(batch.id)) {
      this.batches.delete(batch.id);
      this.schedulePersist();
      return;
    }
    const paseo = batch.paseo ?? this.paseo;
    if (!paseo) return;
    batch.paseo = paseo;

    const entries = [...batch.entries.values()];
    if (!batch.sealed) {
      const revision = batch.revision;
      const agents = this.hostCache?.isLiveSubscribed()
        ? [...this.hostCache.getAllAgents()]
        : await fetchHostAgents(paseo);
      if (revision !== batch.revision) return;
      const finished = new Set([...batch.terminated, ...entries.map((entry) => entry.agentId)]);
      if (hasActiveSiblingSubagents({
        parentAgentId: batch.parent, finishedAgentId: entries[0].agentId,
        workspaceAgents: this.scopeAgentsForSiblingCheck(batch, agents), finishedIds: finished,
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
      this.schedulePersist();
    }

    const alreadyDelivered = batch.recovered
      ? await this.isBatchAlreadyOnParentTimeline(paseo, batch.parent, batch.id)
      : false;

    // Timeline reads can settle out of order. The last response may have finished first.
    if (!alreadyDelivered) {
      const last = entries.reduce((a, b) => Date.parse(a.finishedAt) > Date.parse(b.finishedAt) ? a : b);
      await paseo.agents.ref(batch.parent).timeline.append({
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
    }

    const deliveredAt = this.now();
    this.deliveredBatchIds.set(batch.id, deliveredAt);
    for (const [key, entry] of batch.entries) {
      this.delivered.set(key, deliveredAt);
      this.store.recordBatchDelivery(entry.agentId, batch.id);
      const resultId = batch.resultIds.get(key) ?? `${batch.id}:${entry.agentId}:${entry.finishedAt}`;
      this.ensureDeliveryResultRecorded(batch.id, resultId, entry);
    }
    this.persistBatchSnapshot(batch, "settled");
    this.batches.delete(batch.id);
    this.pruneDelivered(deliveredAt);
    if (!this.disposed) {
      await this.flushSave(true);
    }
  }

  async sweep(now = this.now(), paseo?: PaseoApi): Promise<void> {
    if (paseo) this.attachPaseo(paseo);
    await this.ensureHydrated();
    const parents = new Set<string>();
    let stateChanged = this.pruneDelivered(now);
    for (const batch of [...this.batches.values()]) {
      if (this.deliveredBatchIds.has(batch.id)) {
        this.batches.delete(batch.id);
        stateChanged = true;
        continue;
      }
      if (this.chains.has(batch.parent)) continue;
      if (now - batch.updated > this.ttlMs && !batch.preparing.size) {
        // Stop admitting new members. Never expire a result awaiting append confirmation.
        if (batch.accepting) {
          batch.accepting = false;
          stateChanged = true;
        }
        if (!batch.entries.size) {
          this.batches.delete(batch.id);
          stateChanged = true;
          continue;
        }
        if (batch.active.size) {
          // Lost terminal hooks must not hold the other results forever. A fresh
          // workspace read below still gates delivery on running siblings.
          batch.active.clear();
          batch.revision++;
          stateChanged = true;
        }
      }
      if (!batch.active.size && batch.entries.size > 0 && (batch.paseo ?? this.paseo)) {
        parents.add(batch.parent);
      }
    }
    if (stateChanged) this.schedulePersist();
    await Promise.all([...parents].map((parent) => this.enqueue(parent)));
  }
}
