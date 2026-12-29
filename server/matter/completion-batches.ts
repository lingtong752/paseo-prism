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
  type MatterReportStatus, type TurnOutcome,
} from "../../shared/matter-contracts.ts";
import {
  MATTER_ID_LABEL,
  mergeTimedDeliverableEvidence,
  type DeliverableEvidence,
  type TimedDeliverableEvidenceInput,
} from "../../shared/matter-domain.ts";
import { extractCompletionConclusion } from "./activity-probe.ts";
import {
  extractDeliverableEvidence,
  type TimelineEntryLike,
} from "./deliverable-evidence.ts";
import {
  extractParentId,
  fetchHostAgents,
  hasActiveSiblingSubagents,
  isAgentRunning,
  isCompanionHelperAgent,
  shouldSuppressCompletionCard,
} from "./board-engine.ts";
import type { HostAgentDirectoryCache } from "./host-agent-cache.ts";
import type { MatterBoardStore } from "./store.ts";

const TTL_MS = 30 * 60_000;
const DELIVERED_TTL_MS = 24 * 60 * 60_000;
const MAX_DELIVERED_IDS = 500;
const DEFAULT_TIMELINE_TIMEOUT_MS = 2500;
const DEFAULT_APPEND_TIMEOUT_MS = 5_000;
const DEFAULT_EVIDENCE_MAX_TURNS = 6;
const DEFAULT_EVIDENCE_MAX_PAGES = 2;
const DEFAULT_EVIDENCE_BUDGET_MS = 3000;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_RETRY_BACKOFF_MS = 1000;
const MAX_RETRY_BACKOFF_MS = 60_000;
const DEFAULT_MULTIWAVE_GRACE_MS = 15_000;
const EXPLICIT_CLOSE_STATUSES: ReadonlySet<MatterReportStatus> = new Set([
  "review",
  "done",
  "waiting_user",
  "blocked",
]);

export interface BatchSettledEvent {
  readonly batchId: string;
  readonly parentAgentId: string;
  readonly matterId: string | null;
  readonly title: string;
  readonly headline: string;
  readonly outcome: "completed" | "failed";
  readonly entries: readonly SubagentBatchEntry[];
  readonly evidence: DeliverableEvidence;
  readonly isPeerWorkerGroup: boolean;
}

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
  readonly timelineTimeoutMs?: number;
  readonly appendTimeoutMs?: number;
  readonly evidenceMaxTurns?: number;
  readonly evidenceMaxPages?: number;
  readonly evidenceBudgetMs?: number;
  readonly evidenceLookbackMs?: number;
  readonly maxRetries?: number;
  readonly retryBackoffMs?: number;
  readonly multiwaveGraceMs?: number;
  readonly onDeferredFlushDue?: (parentAgentId: string, batchId: string) => void;
  readonly onBatchSettled?: (event: BatchSettledEvent) => void | Promise<void>;
}

export interface PersistedPendingBatch {
  readonly id: string;
  readonly parent: string;
  readonly matterId?: string | null;
  readonly startedAt?: number;
  readonly updated: number;
  readonly revision: number;
  readonly accepting: boolean;
  readonly sealed: boolean;
  readonly waveIndex?: number;
  readonly entryWaves?: Readonly<Record<string, string>>;
  readonly deferredIdleSinceMs?: number;
  readonly parentSettledAfterEntries?: boolean;
  readonly retryCount?: number;
  readonly nextRetryAt?: number;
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
  startedAt: number;
  updated: number;
  revision: number;
  waveIndex: number;
  active: Map<string, string>;
  preparing: Set<string>;
  terminated: Set<string>;
  accepting: boolean;
  entries: Map<string, SubagentBatchEntry>;
  entryWaves: Map<string, string>;
  resultIds: Map<string, string>;
  sealed: boolean;
  deferredIdleSinceMs?: number;
  parentSettledAfterEntries: boolean;
  explicitlyClosed: boolean;
  retryCount: number;
  nextRetryAt: number;
  recovered?: boolean;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePersistedEvidence(raw: unknown): DeliverableEvidence | undefined {
  if (!isObjectRecord(raw)) return undefined;
  const verificationStatus =
    raw.verificationStatus === "passed" ||
    raw.verificationStatus === "failed" ||
    raw.verificationStatus === "unverified"
      ? raw.verificationStatus
      : null;
  if (!verificationStatus) return undefined;
  const changedFiles = Array.isArray(raw.changedFiles)
    ? raw.changedFiles.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 20)
    : [];
  const commands = Array.isArray(raw.commands)
    ? raw.commands.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 6)
    : [];
  const testSummary =
    typeof raw.testSummary === "string" && raw.testSummary.trim().length > 0
      ? raw.testSummary.trim()
      : null;
  return {
    changedFiles,
    commands,
    testSummary,
    verificationStatus,
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function readTimelineEntryTimestampMs(entry: TimelineEntryLike | null | undefined): number | null {
  if (!entry) return null;
  const parseCandidate = (value: unknown): number | null => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    if (typeof value === "string" && value.trim()) {
      const ms = Date.parse(value.trim());
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    return null;
  };
  const direct =
    parseCandidate(entry.timestamp) ??
    parseCandidate(entry.updatedAt) ??
    parseCandidate(entry.createdAt);
  if (direct !== null) return direct;
  const item = entry.item;
  if (!isObjectRecord(item)) return null;
  return (
    parseCandidate(item.timestamp) ??
    parseCandidate(item.completedAt) ??
    parseCandidate(item.updatedAt) ??
    parseCandidate(item.startedAt) ??
    parseCandidate(item.createdAt)
  );
}

function trimTimelineEntriesToRecentTurns(
  entries: readonly TimelineEntryLike[],
  maxTurns: number,
  requiredTurnId?: string | null,
): readonly TimelineEntryLike[] {
  if (entries.length === 0 || maxTurns <= 0) return entries;
  const turnOrder: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const tid = typeof entry?.turnId === "string" ? entry.turnId.trim() : "";
    if (!tid || seen.has(tid)) continue;
    seen.add(tid);
    turnOrder.push(tid);
  }
  if (turnOrder.length <= maxTurns) return entries;
  const keptTurns = new Set(turnOrder.slice(-maxTurns));
  if (requiredTurnId && requiredTurnId.trim()) {
    keptTurns.add(requiredTurnId.trim());
  }
  return entries.filter((entry) => {
    const tid = typeof entry?.turnId === "string" ? entry.turnId.trim() : "";
    return !tid || keptTurns.has(tid);
  });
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
    ...(typeof raw.resultId === "string" && raw.resultId.trim() ? { resultId: raw.resultId.trim() } : {}),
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
    ...(parsePersistedEvidence(raw.evidence) ? { evidence: parsePersistedEvidence(raw.evidence) } : {}),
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
  const entryWaves: Record<string, string> = {};
  if (isObjectRecord(raw.entryWaves)) {
    for (const [key, value] of Object.entries(raw.entryWaves)) {
      if (typeof value === "string" && value.trim()) entryWaves[key] = value.trim();
    }
  }
  const waveIndex =
    typeof raw.waveIndex === "number" && Number.isFinite(raw.waveIndex) && raw.waveIndex >= 1
      ? Math.floor(raw.waveIndex)
      : undefined;
  const deferredIdleSinceMs =
    !forceSealed &&
    typeof raw.deferredIdleSinceMs === "number" &&
    Number.isFinite(raw.deferredIdleSinceMs) &&
    raw.deferredIdleSinceMs > 0
      ? raw.deferredIdleSinceMs
      : undefined;
  const parentSettledAfterEntries =
    !forceSealed && raw.parentSettledAfterEntries === true ? true : undefined;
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
    ...(typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt) ? { startedAt: raw.startedAt } : {}),
    updated: typeof raw.updated === "number" && Number.isFinite(raw.updated) ? raw.updated : Date.now(),
    revision: typeof raw.revision === "number" && Number.isFinite(raw.revision) ? raw.revision : 0,
    accepting: forceSealed ? false : raw.accepting === true,
    sealed: forceSealed || raw.sealed === true,
    ...(waveIndex !== undefined && waveIndex > 1 ? { waveIndex } : {}),
    ...(Object.keys(entryWaves).length > 0 ? { entryWaves } : {}),
    ...(deferredIdleSinceMs !== undefined ? { deferredIdleSinceMs } : {}),
    ...(parentSettledAfterEntries ? { parentSettledAfterEntries } : {}),
    ...(typeof raw.retryCount === "number" && Number.isFinite(raw.retryCount) && raw.retryCount >= 0
      ? { retryCount: Math.floor(raw.retryCount) }
      : {}),
    ...(typeof raw.nextRetryAt === "number" && Number.isFinite(raw.nextRetryAt) && raw.nextRetryAt >= 0
      ? { nextRetryAt: raw.nextRetryAt }
      : {}),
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
  private readonly timelineTimeoutMs: number;
  private readonly appendTimeoutMs: number;
  private readonly evidenceMaxTurns: number;
  private readonly evidenceMaxPages: number;
  private readonly evidenceBudgetMs: number;
  private readonly maxRetries: number;
  private readonly retryBackoffMs: number;
  private readonly multiwaveGraceMs: number;
  private readonly onDeferredFlushDue?: (parentAgentId: string, batchId: string) => void;
  private readonly onBatchSettled?: (event: BatchSettledEvent) => void | Promise<void>;
  private readonly persistToDisk: boolean;
  private readonly filePath: string;
  private readonly writer: SerializedJsonWriter | null;
  private readonly batches = new Map<string, Batch>();
  private readonly delivered = new Map<string, number>();
  private readonly deliveredBatchIds = new Map<string, number>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly deferredTimers = new Map<string, ReturnType<typeof setTimeout>>();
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
    this.timelineTimeoutMs = Math.max(1, options.timelineTimeoutMs ?? DEFAULT_TIMELINE_TIMEOUT_MS);
    this.appendTimeoutMs = Math.max(1, options.appendTimeoutMs ?? DEFAULT_APPEND_TIMEOUT_MS);
    this.evidenceMaxTurns = Math.max(1, Math.floor(options.evidenceMaxTurns ?? DEFAULT_EVIDENCE_MAX_TURNS));
    this.evidenceMaxPages = Math.max(1, Math.floor(options.evidenceMaxPages ?? DEFAULT_EVIDENCE_MAX_PAGES));
    this.evidenceBudgetMs = Math.max(
      this.timelineTimeoutMs,
      options.evidenceBudgetMs ?? DEFAULT_EVIDENCE_BUDGET_MS,
    );
    this.maxRetries = Math.max(1, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this.retryBackoffMs = Math.max(0, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);
    this.multiwaveGraceMs = Math.max(0, options.multiwaveGraceMs ?? DEFAULT_MULTIWAVE_GRACE_MS);
    this.onDeferredFlushDue = options.onDeferredFlushDue;
    this.onBatchSettled = options.onBatchSettled;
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
      batch.paseo = paseo;
      if (!batch.active.size && batch.entries.size > 0) hasReadyPending = true;
    }
    return hasReadyPending;
  }

  private serializeBatch(batch: Batch): PersistedPendingBatch {
    const resultIds = Object.fromEntries(batch.resultIds.entries());
    const entryWaves = Object.fromEntries(batch.entryWaves.entries());
    return {
      id: batch.id,
      parent: batch.parent,
      ...(batch.matterId !== null ? { matterId: batch.matterId } : {}),
      startedAt: batch.startedAt,
      updated: batch.updated,
      revision: batch.revision,
      accepting: batch.accepting,
      sealed: batch.sealed,
      ...(batch.waveIndex > 1 ? { waveIndex: batch.waveIndex } : {}),
      ...(Object.keys(entryWaves).length > 0 ? { entryWaves } : {}),
      ...(!batch.sealed && batch.deferredIdleSinceMs !== undefined
        ? { deferredIdleSinceMs: batch.deferredIdleSinceMs }
        : {}),
      ...(!batch.sealed && batch.parentSettledAfterEntries
        ? { parentSettledAfterEntries: true }
        : {}),
      ...(batch.retryCount > 0 ? { retryCount: batch.retryCount } : {}),
      ...(batch.nextRetryAt > 0 ? { nextRetryAt: batch.nextRetryAt } : {}),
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
      const remainingEntryWaves = new Map<string, string>();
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
        const savedWaveKey = candidate.entryWaves?.[key];
        if (savedWaveKey) remainingEntryWaves.set(key, savedWaveKey);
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
        startedAt: candidate.startedAt ?? candidate.updated,
        updated: candidate.updated,
        revision: candidate.revision,
        waveIndex: candidate.waveIndex ?? 1,
        active: new Map(candidate.active),
        preparing: new Set(),
        terminated: new Set(candidate.terminated),
        accepting: candidate.accepting,
        entries: remainingEntries,
        entryWaves: remainingEntryWaves,
        resultIds: remainingResultIds,
        sealed: candidate.sealed,
        ...(candidate.deferredIdleSinceMs !== undefined
          ? { deferredIdleSinceMs: candidate.deferredIdleSinceMs }
          : {}),
        parentSettledAfterEntries: candidate.parentSettledAfterEntries === true,
        explicitlyClosed: false,
        retryCount: candidate.retryCount ?? 0,
        nextRetryAt: 0,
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
    for (const timer of this.deferredTimers.values()) {
      clearTimeout(timer);
    }
    this.deferredTimers.clear();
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

  private clearDeferredFlushTimer(batchId: string): void {
    const existing = this.deferredTimers.get(batchId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.deferredTimers.delete(batchId);
    }
  }

  private scheduleDeferredFlushTimer(batch: Batch, delayMs: number): void {
    if (this.disposed) return;
    this.clearDeferredFlushTimer(batch.id);
    const waitMs = Math.max(1, Math.ceil(delayMs));
    const timer = setTimeout(() => {
      this.deferredTimers.delete(batch.id);
      if (this.disposed) return;
      const current = this.batches.get(batch.id);
      if (!current || current.sealed || current.active.size > 0 || current.entries.size === 0) {
        return;
      }
      this.onDeferredFlushDue?.(current.parent, current.id);
      void this.enqueue(current.parent, { respectBackoff: true }).catch((error) => {
        console.error("[matter-board] deferred multiwave flush failed", current.id, error);
      });
    }, waitMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    this.deferredTimers.set(batch.id, timer);
  }

  private waveBatchIdFor(batch: Batch): string {
    return batch.waveIndex <= 1 ? batch.id : `${batch.id}:w${batch.waveIndex}`;
  }

  private parseWaveNum(batch: Batch, waveKey: string): number {
    if (waveKey === batch.id) return 1;
    const match = /:w(\d+)$/.exec(waveKey);
    return match ? Math.max(1, Number(match[1])) : 1;
  }

  private isExplicitTerminalMatter(
    matter: ReturnType<MatterBoardStore["getMatter"]>,
  ): boolean {
    if (!matter) return false;
    if (matter.reportedStatus && EXPLICIT_CLOSE_STATUSES.has(matter.reportedStatus)) {
      return true;
    }
    return Boolean(matter.archived || matter.archivedAt || matter.completedAt);
  }

  private mergeBatchEvidence(
    batch: Batch,
    enrichedPairs: ReadonlyArray<{ readonly key: string; readonly entry: SubagentBatchEntry }>,
  ): DeliverableEvidence {
    if (enrichedPairs.length === 1) {
      return enrichedPairs[0].entry.evidence!;
    }
    const waveItems = enrichedPairs.map(({ key, entry }) => {
      const waveKey = batch.entryWaves.get(key) ?? batch.id;
      return {
        entry,
        waveKey,
        waveNum: this.parseWaveNum(batch, waveKey),
      };
    });
    const distinctWaves = [...new Set(waveItems.map((item) => item.waveNum))].sort(
      (left, right) => left - right,
    );
    if (distinctWaves.length <= 1) {
      const singleWaveInputs: TimedDeliverableEvidenceInput[] = waveItems.map(({ entry, waveKey }) => ({
        agentId: entry.agentId,
        batchId: waveKey,
        finishedAt: entry.finishedAt,
        evidence: entry.evidence,
      }));
      return mergeTimedDeliverableEvidence(singleWaveInputs);
    }
    let prevWaveMaxMs = -Infinity;
    const effectiveFinishedAtByEntry = new Map<SubagentBatchEntry, string>();
    for (const waveNum of distinctWaves) {
      let waveMaxMs = prevWaveMaxMs;
      for (const item of waveItems) {
        if (item.waveNum !== waveNum) continue;
        const parsedMs = Date.parse(item.entry.finishedAt);
        const baseMs = Number.isFinite(parsedMs) ? parsedMs : this.now();
        const adjustedMs = baseMs > prevWaveMaxMs ? baseMs : prevWaveMaxMs + 1;
        effectiveFinishedAtByEntry.set(item.entry, new Date(adjustedMs).toISOString());
        if (adjustedMs > waveMaxMs) waveMaxMs = adjustedMs;
      }
      prevWaveMaxMs = waveMaxMs;
    }
    const multiWaveInputs: TimedDeliverableEvidenceInput[] = waveItems.map(({ entry, waveKey }) => ({
      agentId: entry.agentId,
      batchId: waveKey,
      finishedAt: effectiveFinishedAtByEntry.get(entry) ?? entry.finishedAt,
      evidence: entry.evidence,
    }));
    return mergeTimedDeliverableEvidence(multiWaveInputs);
  }

  async onMatterStatusChanged(
    matterId: string,
    status: MatterReportStatus | null | undefined,
    paseo?: PaseoApi,
  ): Promise<void> {
    const trimmedMatterId = typeof matterId === "string" ? matterId.trim() : "";
    if (!trimmedMatterId || !status || !EXPLICIT_CLOSE_STATUSES.has(status)) return;
    if (paseo) this.attachPaseo(paseo);
    await this.ensureHydrated();
    const parents = new Set<string>();
    for (const batch of this.batches.values()) {
      if (batch.sealed || batch.active.size > 0 || batch.entries.size === 0) continue;
      if (batch.matterId !== trimmedMatterId) continue;
      batch.explicitlyClosed = true;
      batch.deferredIdleSinceMs = undefined;
      this.clearDeferredFlushTimer(batch.id);
      parents.add(batch.parent);
    }
    if (!parents.size) return;
    await Promise.all(
      [...parents].map((parent) => this.enqueue(parent, { respectBackoff: true })),
    );
  }

  async onParentTurnAfter(parentAgentId: string, paseo?: PaseoApi): Promise<void> {
    const trimmedParentId = typeof parentAgentId === "string" ? parentAgentId.trim() : "";
    if (!trimmedParentId) return;
    if (paseo) this.attachPaseo(paseo);
    await this.ensureHydrated();
    if (this.isParentLead(trimmedParentId)) return;
    let matched = false;
    let shouldEnqueue = false;
    for (const batch of this.batches.values()) {
      const readyWithEntries = batch.active.size === 0 && batch.entries.size > 0;
      const allActivePreparing =
        batch.active.size > 0 &&
        [...batch.active.values()].every((entryKey) => batch.preparing.has(entryKey));
      if (
        batch.parent !== trimmedParentId ||
        batch.sealed ||
        !batch.matterId ||
        (!readyWithEntries && !allActivePreparing)
      ) {
        continue;
      }
      batch.parentSettledAfterEntries = true;
      batch.deferredIdleSinceMs = undefined;
      this.clearDeferredFlushTimer(batch.id);
      matched = true;
      if (readyWithEntries) {
        shouldEnqueue = true;
      }
    }
    if (!matched) return;
    this.schedulePersist();
    if (shouldEnqueue) {
      await this.enqueue(trimmedParentId, { respectBackoff: true });
    }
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
      waveIndex: batch.waveIndex,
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
      id: randomUUID(), parent, matterId, paseo, startedAt: this.now(), updated: this.now(), revision: 0,
      waveIndex: 1,
      active: new Map(), preparing: new Set(), terminated: new Set(),
      accepting: true, entries: new Map(), entryWaves: new Map(), resultIds: new Map(), sealed: false,
      parentSettledAfterEntries: false, explicitlyClosed: false,
      retryCount: 0, nextRetryAt: 0,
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
    if (batch.active.size === 0 && batch.entries.size > 0) {
      batch.waveIndex += 1;
    }
    batch.deferredIdleSinceMs = undefined;
    batch.parentSettledAfterEntries = false;
    batch.explicitlyClosed = false;
    this.clearDeferredFlushTimer(batch.id);
    batch.terminated.delete(agent.id);
    const runtime = this.store.ensureRuntime(agent.id, agent.workspaceId);
    runtime.batchId = batch.id;
    const entryKey = this.key(agent);
    batch.active.set(agent.id, entryKey);
    batch.entryWaves.set(entryKey, this.waveBatchIdFor(batch));
    batch.revision++;
    batch.updated = this.now();
    this.persistBatchSnapshot(batch, "running");
  }

  private async fetchBoundedMultiTurnTimeline(
    paseo: PaseoApi,
    agentId: string,
    turnId: string,
    sinceMs: number | undefined,
  ): Promise<{
    readonly conclusion: ReturnType<typeof extractCompletionConclusion>;
    readonly entries: readonly TimelineEntryLike[];
  }> {
    const timeline = paseo.agents.ref(agentId)?.timeline;
    if (!timeline || typeof timeline.refetch !== "function") {
      return { conclusion: null, entries: [] };
    }

    const startedClockMs = Date.now();
    const remainingBudgetMs = () => Math.max(0, this.evidenceBudgetMs - (Date.now() - startedClockMs));

    let tailEntries: TimelineEntryLike[] = [];
    let conclusion: ReturnType<typeof extractCompletionConclusion> = null;
    let page: Awaited<ReturnType<typeof timeline.refetch>> | null = null;

    try {
      const pageTimeout = Math.min(this.timelineTimeoutMs, Math.max(1, remainingBudgetMs()));
      page = await withTimeout(
        timeline.refetch({
          direction: "tail",
          projection: "projected",
          limit: this.evidenceMaxTurns,
          wholeTurns: true,
        }),
        pageTimeout,
        "timeline.refetch(tail)",
      );
      if (!page || page.error || !Array.isArray(page.entries)) {
        return { conclusion: null, entries: [] };
      }
      tailEntries = page.entries as TimelineEntryLike[];
      conclusion = extractCompletionConclusion(page.entries, turnId);
    } catch {
      // Missing or timed-out timeline data never justifies borrowing an earlier turn or hanging settlement.
      return { conclusion: null, entries: [] };
    }

    let allEntries: TimelineEntryLike[] = [...tailEntries];
    const seenTurns = new Set<string>();
    const collectTurns = (items: readonly TimelineEntryLike[]) => {
      for (const item of items) {
        const tid = typeof item?.turnId === "string" ? item.turnId.trim() : "";
        if (tid) seenTurns.add(tid);
      }
    };
    collectTurns(allEntries);

    let pagesFetched = 1;
    let currentPage = page as {
      hasOlder?: boolean;
      startCursor?: { epoch: string; seq: number } | null;
      entries?: readonly TimelineEntryLike[];
      error?: unknown;
    };

    while (
      pagesFetched < this.evidenceMaxPages &&
      currentPage.hasOlder === true &&
      currentPage.startCursor != null &&
      seenTurns.size < this.evidenceMaxTurns &&
      remainingBudgetMs() > 0
    ) {
      if (sinceMs !== undefined) {
        const timestamps = allEntries
          .map((item) => readTimelineEntryTimestampMs(item))
          .filter((ms): ms is number => ms !== null);
        if (timestamps.length > 0 && Math.min(...timestamps) < sinceMs) {
          break;
        }
      }
      const remainingTurns = Math.max(1, this.evidenceMaxTurns - seenTurns.size);
      const pageTimeout = Math.min(this.timelineTimeoutMs, Math.max(1, remainingBudgetMs()));
      try {
        const olderPage = await withTimeout(
          timeline.refetch({
            direction: "before",
            cursor: currentPage.startCursor,
            projection: "projected",
            limit: remainingTurns,
            wholeTurns: true,
          }),
          pageTimeout,
          "timeline.refetch(before)",
        );
        pagesFetched += 1;
        if (!olderPage || olderPage.error || !Array.isArray(olderPage.entries) || olderPage.entries.length === 0) {
          break;
        }
        const olderEntries = olderPage.entries as TimelineEntryLike[];
        const existingSeqs = new Set(
          allEntries
            .map((item) => (typeof item.seqStart === "number" ? item.seqStart : null))
            .filter((seq): seq is number => seq !== null),
        );
        const nonOverlappingOlder = olderEntries.filter(
          (item) => typeof item.seqStart !== "number" || !existingSeqs.has(item.seqStart),
        );
        if (nonOverlappingOlder.length === 0) break;
        allEntries = [...nonOverlappingOlder, ...allEntries];
        collectTurns(nonOverlappingOlder);
        currentPage = olderPage as typeof currentPage;
      } catch {
        break;
      }
    }

    return {
      conclusion,
      entries: trimTimelineEntriesToRecentTurns(allEntries, this.evidenceMaxTurns, turnId),
    };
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
      return this.enqueue(agent.parentAgentId, { respectBackoff: true });
    }

    // Reserve synchronously before reading the timeline. A concurrent sibling cannot
    // seal this batch while an entry is still being prepared.
    const batch = prior ?? this.open(agent, paseo);
    if (!prior && batch.active.size === 0 && batch.entries.size > 0) {
      batch.waveIndex += 1;
    }
    batch.deferredIdleSinceMs = undefined;
    batch.parentSettledAfterEntries = false;
    batch.explicitlyClosed = false;
    this.clearDeferredFlushTimer(batch.id);
    if (runtime) runtime.batchId = batch.id;
    batch.active.set(agent.id, key);
    if (!batch.entryWaves.has(key)) {
      batch.entryWaves.set(key, this.waveBatchIdFor(batch));
    }
    batch.preparing.add(key);
    batch.revision++;
    batch.updated = this.now();
    const finishedAt = runtime?.turnEndedAt ?? new Date().toISOString();
    const startedAt = Date.parse(runtime?.turnStartedAt ?? "");
    const turnId = runtime?.turnId;
    const completed = outcome?.kind === "completed";
    let conclusion = null;
    let turnTimelineEntries: readonly TimelineEntryLike[] = [];
    const existingBatchStartedMs = Date.parse(this.store.getExecutionBatch(batch.id)?.startedAt ?? "");
    const candidateBatchStartMs = [batch.startedAt, existingBatchStartedMs, startedAt].filter(
      (ms) => Number.isFinite(ms) && ms > 0,
    );
    const earliestBatchStartMs =
      candidateBatchStartMs.length > 0 ? Math.min(...candidateBatchStartMs) : undefined;
    const prevUpperBoundMs =
      Number.isFinite(startedAt) && startedAt > 0 ? startedAt : earliestBatchStartMs;
    const prevDeliveredFinishedAtMs =
      this.store.getLatestDeliveryResultFinishedAtMs?.(agent.id, prevUpperBoundMs) ?? null;
    const prevLowerBoundMs =
      prevDeliveredFinishedAtMs !== null
        ? Number.isFinite(startedAt) && prevDeliveredFinishedAtMs < startedAt
          ? prevDeliveredFinishedAtMs + 1
          : prevDeliveredFinishedAtMs
        : null;
    const evidenceSinceMs =
      earliestBatchStartMs !== undefined
        ? prevLowerBoundMs !== null
          ? Math.max(earliestBatchStartMs, prevLowerBoundMs)
          : earliestBatchStartMs
        : prevLowerBoundMs ?? undefined;
    if (completed && turnId) {
      const collected = await this.fetchBoundedMultiTurnTimeline(
        paseo,
        agent.id,
        turnId,
        evidenceSinceMs,
      );
      conclusion = collected.conclusion;
      turnTimelineEntries = collected.entries;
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
    const resultId = `${batch.id}:${agent.id}:${turnId ?? finishedAt}`;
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
      multiTurn: true,
      ...(evidenceSinceMs !== undefined ? { sinceMs: evidenceSinceMs } : {}),
    });
    const entry: SubagentBatchEntry = {
      agentId: agent.id, workspaceId: agent.workspaceId, matterId, resultId, title: title || "子智能体",
      ...(!title && { titleMessage: { key: "subagentTitle" } }),
      provider: agent.provider, model: this.store.getAgentSessionMeta(agent.id)?.model ?? null,
      // Legacy timeline clients have two outcomes. Interrupted work must never appear successful.
      outcome: completed ? "completed" : "failed", turnOutcome, headline,
      excerpt: conclusion?.excerpt ?? headline,
      ...(message && { headlineMessage: message, excerptMessage: message }),
      durationMs,
      finishedAt,
      evidence,
    };
    batch.entries.set(key, entry);
    batch.resultIds.set(key, resultId);
    const waveBatchId = batch.entryWaves.get(key) ?? batch.id;
    this.ensureDeliveryResultRecorded(waveBatchId, resultId, entry, evidence);
    batch.active.delete(agent.id);
    batch.deferredIdleSinceMs = undefined;
    batch.explicitlyClosed = false;
    this.clearDeferredFlushTimer(batch.id);
    batch.updated = this.now();
    batch.revision++;
    this.persistBatchSnapshot(batch, "running");
    this.schedulePersist();
    await this.enqueue(batch.parent, { respectBackoff: true });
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
      const page = await withTimeout(
        timeline.refetch({
          direction: "tail",
          projection: "projected",
          limit: 20,
        }),
        this.timelineTimeoutMs,
        "timeline.refetch(parent-dedup)",
      );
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

  private enqueue(
    parent: string,
    options?: { readonly respectBackoff?: boolean; readonly now?: number },
  ): Promise<void> {
    const respectBackoff = options?.respectBackoff ?? true;
    const previous = this.chains.get(parent) ?? Promise.resolve();
    const work = previous.then(async () => {
      for (const batch of [...this.batches.values()]) {
        if (batch.parent !== parent || batch.active.size || !batch.entries.size) continue;
        const currentNow = options?.now ?? this.now();
        if (respectBackoff && batch.nextRetryAt && batch.nextRetryAt > currentNow) {
          continue;
        }
        try {
          await this.settle(batch, currentNow);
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

  private computeIsPeerWorkerGroup(
    batch: Batch,
    entries: readonly SubagentBatchEntry[],
  ): boolean {
    if (entries.length <= 1) return false;
    const distinctMatterIds = new Set<string>();
    let allHaveMatterId = true;
    for (const entry of entries) {
      const mid = typeof entry.matterId === "string" ? entry.matterId.trim() : "";
      if (!mid) {
        allHaveMatterId = false;
      } else {
        distinctMatterIds.add(mid);
      }
    }
    if (!allHaveMatterId || distinctMatterIds.size !== 1) {
      return true;
    }
    if (this.isParentLead(batch.parent)) {
      return false;
    }
    const sharedMatterId = [...distinctMatterIds][0];
    const persisted = this.store.getMatter(sharedMatterId);
    const memberRoles = entries.map((entry) => {
      const meta = this.store.getAgentSessionMeta(entry.agentId);
      return (meta?.role ?? meta?.labels?.["matter.role"])?.trim().toLowerCase() ?? "";
    });
    if (memberRoles.every((role) => role === "worker")) {
      return true;
    }
    const hasLeadMember =
      memberRoles.some((role) => role === "lead") ||
      Boolean(
        persisted?.leadAgentId &&
          entries.some((entry) => entry.agentId === persisted.leadAgentId),
      );
    return !hasLeadMember;
  }

  private dropExhaustedBatch(batch: Batch, error?: unknown): void {
    console.warn("[matter-board] batch dropped after max retries", batch.id, batch.retryCount, error);
    this.clearDeferredFlushTimer(batch.id);
    const droppedAt = this.now();
    this.deliveredBatchIds.set(batch.id, droppedAt);
    for (const [key, entry] of batch.entries) {
      this.delivered.set(key, droppedAt);
      this.store.recordBatchDelivery(entry.agentId, batch.id);
      const resultId =
        entry.resultId ?? batch.resultIds.get(key) ?? `${batch.id}:${entry.agentId}:${entry.finishedAt}`;
      const waveBatchId = batch.entryWaves.get(key) ?? batch.id;
      this.ensureDeliveryResultRecorded(waveBatchId, resultId, entry, entry.evidence);
    }
    for (const agentId of batch.active.keys()) {
      this.store.recordBatchDelivery(agentId, batch.id);
    }
    this.persistBatchSnapshot(batch, "settled");
    this.batches.delete(batch.id);
    this.pruneDelivered(droppedAt);
  }

  private async settle(batch: Batch, currentNow = this.now()): Promise<void> {
    if (this.deliveredBatchIds.has(batch.id)) {
      this.clearDeferredFlushTimer(batch.id);
      this.batches.delete(batch.id);
      this.schedulePersist();
      return;
    }
    if (batch.retryCount >= this.maxRetries) {
      this.dropExhaustedBatch(batch);
      if (!this.disposed) {
        await this.flushSave(true);
      }
      return;
    }
    const paseo = this.paseo ?? batch.paseo;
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
      if (
        !this.isParentLead(batch.parent) &&
        Boolean(batch.matterId) &&
        batch.accepting &&
        !batch.explicitlyClosed
      ) {
        const persistedMatter =
          this.store.getMatterById(batch.matterId!) ?? this.store.getMatter(batch.matterId!);
        if (!this.isExplicitTerminalMatter(persistedMatter)) {
          const parentAgent = agents.find((agent) => agent.id === batch.parent);
          const parentClosedOrArchived = Boolean(
            parentAgent && (parentAgent.archivedAt || parentAgent.status === "closed"),
          );
          const parentIsRunning = Boolean(
            parentAgent &&
              !parentClosedOrArchived &&
              (isAgentRunning(parentAgent) || parentAgent.activeTurn),
          );
          if (parentIsRunning && !batch.parentSettledAfterEntries) {
            if (batch.deferredIdleSinceMs !== undefined) {
              batch.deferredIdleSinceMs = undefined;
              this.schedulePersist();
            }
            this.clearDeferredFlushTimer(batch.id);
            return;
          }
          if (
            !parentIsRunning &&
            !parentClosedOrArchived &&
            persistedMatter?.reportedStatus === "working" &&
            !batch.parentSettledAfterEntries
          ) {
            if (batch.deferredIdleSinceMs === undefined) {
              batch.deferredIdleSinceMs = batch.recovered
                ? Math.min(currentNow, batch.updated)
                : currentNow;
              this.schedulePersist();
            }
            const elapsedMs = currentNow - batch.deferredIdleSinceMs;
            if (elapsedMs < this.multiwaveGraceMs) {
              this.scheduleDeferredFlushTimer(batch, this.multiwaveGraceMs - elapsedMs);
              return;
            }
          }
        }
      }
      this.clearDeferredFlushTimer(batch.id);
      batch.deferredIdleSinceMs = undefined;
      batch.sealed = true;
      this.schedulePersist();
    }

    const alreadyDelivered = batch.recovered
      ? await this.isBatchAlreadyOnParentTimeline(paseo, batch.parent, batch.id)
      : false;

    const enrichedEntries: SubagentBatchEntry[] = [];
    const enrichedPairs: Array<{ readonly key: string; readonly entry: SubagentBatchEntry }> = [];
    for (const [key, entry] of batch.entries) {
      const resultId =
        entry.resultId ?? batch.resultIds.get(key) ?? `${batch.id}:${entry.agentId}:${entry.finishedAt}`;
      batch.resultIds.set(key, resultId);
      const resolvedEvidence =
        entry.evidence ??
        this.store.getDeliveryResult(resultId)?.evidence ??
        extractDeliverableEvidence({ summaryText: entry.excerpt || entry.headline });
      const enriched: SubagentBatchEntry = {
        ...entry,
        resultId,
        evidence: resolvedEvidence,
      };
      batch.entries.set(key, enriched);
      enrichedEntries.push(enriched);
      enrichedPairs.push({ key, entry: enriched });
    }

    const last = enrichedEntries.reduce((a, b) =>
      Date.parse(a.finishedAt) > Date.parse(b.finishedAt) ? a : b,
    );
    const topResultId = last.resultId ?? `${batch.id}:${last.agentId}:${last.finishedAt}`;
    const aggregatedEvidence = this.mergeBatchEvidence(batch, enrichedPairs);
    const batchMatterId =
      batch.matterId ??
      last.matterId ??
      enrichedEntries.find((item) => item.matterId)?.matterId ??
      null;
    const batchOutcome: "completed" | "failed" = (() => {
      if (batch.waveIndex > 1 && enrichedPairs.length > 0) {
        let maxWaveNum = 1;
        const pairWaves = enrichedPairs.map(({ key, entry }) => {
          const waveKey = batch.entryWaves.get(key) ?? batch.id;
          const waveNum = this.parseWaveNum(batch, waveKey);
          if (waveNum > maxWaveNum) maxWaveNum = waveNum;
          return { entry, waveNum };
        });
        return pairWaves.some(
          ({ entry, waveNum }) => waveNum === maxWaveNum && entry.outcome === "failed",
        )
          ? "failed"
          : "completed";
      }
      return enrichedEntries.some((entry) => entry.outcome === "failed") ? "failed" : "completed";
    })();
    const isPeerWorkerGroup = this.computeIsPeerWorkerGroup(batch, enrichedEntries);
    const cardTitle =
      enrichedEntries.length > 1 ? enrichedEntries.length + " 个子智能体" : last.title;

    // Timeline reads can settle out of order. The last response may have finished first.
    if (!alreadyDelivered) {
      try {
        await withTimeout(
          paseo.agents.ref(batch.parent).timeline.append({
            type: "plugin",
            id: "subagent-batch-" + batch.id,
            kind: subagentResultKind,
            version: subagentResultVersion,
            data: {
              ...last,
              ...(enrichedEntries.length > 1 && {
                title: cardTitle,
                titleMessage: { key: "batchTitle", values: { count: enrichedEntries.length } },
              }),
              matterId: batchMatterId,
              resultId: topResultId,
              outcome: batchOutcome,
              durationMs: batchDurationMs(enrichedEntries),
              batchId: batch.id,
              entries: enrichedEntries,
              evidence: aggregatedEvidence,
              isPeerWorkerGroup,
            },
          }),
          this.appendTimeoutMs,
          "timeline.append",
        );
      } catch (error) {
        batch.retryCount += 1;
        if (batch.retryCount >= this.maxRetries) {
          this.dropExhaustedBatch(batch, error);
          if (!this.disposed) {
            await this.flushSave(true);
          }
          return;
        }
        const backoffMs =
          this.retryBackoffMs > 0
            ? Math.min(MAX_RETRY_BACKOFF_MS, this.retryBackoffMs * 2 ** (batch.retryCount - 1))
            : 0;
        batch.nextRetryAt = this.now() + backoffMs;
        batch.updated = this.now();
        throw error;
      }
    }

    const deliveredAt = this.now();
    this.deliveredBatchIds.set(batch.id, deliveredAt);
    for (const [key, entry] of batch.entries) {
      this.delivered.set(key, deliveredAt);
      this.store.recordBatchDelivery(entry.agentId, batch.id);
      const resultId =
        entry.resultId ?? batch.resultIds.get(key) ?? `${batch.id}:${entry.agentId}:${entry.finishedAt}`;
      const waveBatchId = batch.entryWaves.get(key) ?? batch.id;
      this.ensureDeliveryResultRecorded(waveBatchId, resultId, entry, entry.evidence);
    }
    this.persistBatchSnapshot(batch, "settled");
    this.clearDeferredFlushTimer(batch.id);
    this.batches.delete(batch.id);
    this.pruneDelivered(deliveredAt);
    if (!this.disposed) {
      await this.flushSave(true);
    }
    if (!alreadyDelivered && this.onBatchSettled) {
      try {
        await this.onBatchSettled({
          batchId: batch.id,
          parentAgentId: batch.parent,
          matterId: batchMatterId,
          title: cardTitle,
          headline: last.headline,
          outcome: batchOutcome,
          entries: enrichedEntries,
          evidence: aggregatedEvidence,
          isPeerWorkerGroup,
        });
      } catch {
        // Best-effort settlement callback
      }
    }
  }

  async sweep(
    now = this.now(),
    paseo?: PaseoApi,
    options?: { readonly ignoreBackoff?: boolean },
  ): Promise<void> {
    if (paseo) this.attachPaseo(paseo);
    await this.ensureHydrated();
    const parents = new Set<string>();
    let stateChanged = this.pruneDelivered(now);
    for (const batch of [...this.batches.values()]) {
      if (this.deliveredBatchIds.has(batch.id)) {
        this.clearDeferredFlushTimer(batch.id);
        this.batches.delete(batch.id);
        stateChanged = true;
        continue;
      }
      if (batch.retryCount >= this.maxRetries) {
        this.dropExhaustedBatch(batch);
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
          this.clearDeferredFlushTimer(batch.id);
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
      if (!options?.ignoreBackoff && batch.nextRetryAt > now) {
        continue;
      }
      if (!batch.active.size && batch.entries.size > 0 && (batch.paseo ?? this.paseo)) {
        parents.add(batch.parent);
      }
    }
    if (stateChanged) this.schedulePersist();
    await Promise.all(
      [...parents].map((parent) =>
        this.enqueue(parent, { respectBackoff: !options?.ignoreBackoff, now }),
      ),
    );
  }
}
