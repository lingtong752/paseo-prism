import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  atomicWriteTextFile,
  prismPluginDataDir,
  readTextFileIfPresent,
  sameFileStatFingerprint,
  statFileFingerprintIfPresent,
  type FileStatFingerprint,
} from "../atomic-json-store.ts";
import { MATTER_ID_LABEL, MATTER_ROLE_LABEL } from "../../shared/matter-domain.ts";
import type {
  AcceptanceDecision,
  BoardViewMode,
  DeliverableEvidence,
  DeliveryResult,
  ExecutionBatch,
  MatterCard,
  MatterCardStatus,
  MatterGeneratedMessage,
  MatterReportStatus,
  MatterSortMode,
  TurnOutcome,
  VerificationStatus,
} from "../../shared/matter-contracts";

export interface PersistedMatterRecord {
  matterId?: string;
  agentId: string;
  leadAgentId?: string | null;
  executorIds?: string[];
  workspaceId: string | null;
  title: string | null;
  stage: string | null;
  summary: string | null;
  autoSummary?: boolean;
  reportedAt?: string | null;
  statusReportedAt?: string | null;
  reportRevision?: number;
  progress: number | null;
  reportedStatus: MatterReportStatus | null;
  needsUser: boolean;
  needsUserReason: string | null;
  recommendation: string | null;
  attentionAckAt: string | null;
  hidden: boolean;
  archived: boolean;
  archivedAt: string | null;
  completedAt: string | null;
  lastCardStatus: MatterCardStatus | null;
  statusChangedAt: string | null;
  updatedAt: string;
}

export interface PersistedWorkspacePrefs {
  workspaceId: string;
  viewMode: BoardViewMode;
  selectedRootAgentId: string | null;
  hideDone: boolean;
  sortMode: MatterSortMode;
  manualOrder: string[];
  updatedAt: string;
}

export interface PersistedAgentRuntimeRecord {
  agentId: string;
  workspaceId: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastTurnOutcome: "completed" | "failed" | "canceled" | null;
  batchId: string | null;
  batchDelivered: boolean;
  turnId: string | null;
  turnStartedAt: string | null;
  turnEndedAt: string | null;
  lastActiveAt?: string | null;
  endedByCloseFallback?: boolean;
  pendingPermissions: Record<
    string,
    {
      requestId: string;
      title: string;
      name: string;
      description: string | null;
      requestedAt: string;
    }
  >;
  updatedAt: string;
}

export interface PersistedAgentSessionMeta {
  agentId: string;
  workspaceId: string | null;
  role: string | null;
  labels: Record<string, string>;
  provider: string | null;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  updatedAt: string;
}

interface PersistedDataFile {
  version: 1 | 2;
  matters: Record<string, PersistedMatterRecord>;
  agentMatterLinks: Record<string, string>;
  batches: Record<string, ExecutionBatch>;
  results: Record<string, DeliveryResult>;
  workspaces: Record<string, PersistedWorkspacePrefs>;
  runtime: Record<string, PersistedAgentRuntimeRecord>;
  sessionMeta: Record<string, PersistedAgentSessionMeta>;
}

const MAX_PERSISTED_BATCHES = 200;
const MAX_PERSISTED_RESULTS = 500;
const DEFAULT_FLUSH_DELAY_MS = 600;
const DEFAULT_PRUNE_THROTTLE_MS = 60_000;
const MAX_OBSERVED_CARD_STATUS_ENTRIES = 1024;
const OBSERVED_CARD_STATUS_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ARCHIVED_MATTERS = 500;
const DEFAULT_ARCHIVED_MATTER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PERSISTED_RUNTIME = 500;
const DEFAULT_MAX_PERSISTED_SESSION_META = 500;
const DEFAULT_MAX_PERSISTED_AGENT_LINKS = 2000;
const DEFAULT_ORPHAN_ENTRY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const EMPTY_DATA: PersistedDataFile = {
  version: 2,
  matters: {},
  agentMatterLinks: {},
  batches: {},
  results: {},
  workspaces: {},
  runtime: {},
  sessionMeta: {},
};

export interface MatterBoardStoreOptions {
  readonly persist?: boolean;
  readonly filePath?: string;
  readonly now?: () => number;
  readonly flushDelayMs?: number;
  readonly pruneThrottleMs?: number;
  readonly maxArchivedMatters?: number;
  readonly archivedMatterTtlMs?: number;
  readonly maxPersistedRuntime?: number;
  readonly maxPersistedSessionMeta?: number;
  readonly maxPersistedAgentLinks?: number;
  readonly orphanEntryTtlMs?: number;
}

export interface MatterBoardStoreGcStats {
  readonly prunedMatters: number;
  readonly prunedRuntime: number;
  readonly prunedSessionMeta: number;
  readonly prunedLinks: number;
}

export interface MatterBoardStorePersistenceStats {
  readonly flushCount: number;
  readonly pruneCount: number;
  readonly softWatermarkGcCount: number;
  readonly lastPruneAtMs: number | null;
  readonly flushDelayMs: number;
  readonly pruneThrottleMs: number;
  readonly observedCardStatusCacheSize: number;
}

function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

export function matterBoardDataDir(): string {
  return prismPluginDataDir();
}

function stateFilePath(): string {
  return join(matterBoardDataDir(), "matter-board-state.json");
}

function legacyCompanionStateFilePath(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "paseo-companion", "matter-board-state.json");
}

function legacyStateFilePath(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "matter-board", "state.json");
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeMatterCardStatus(raw: unknown): MatterCardStatus | null {
  return raw === "waiting_user" ||
    raw === "error" ||
    raw === "working" ||
    raw === "review" ||
    raw === "done"
    ? raw
    : null;
}

function normalizeMatterRecord(key: string, raw: unknown): PersistedMatterRecord | null {
  if (!isObjectRecord(raw)) return null;
  const now = new Date().toISOString();
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : now;
  const progressRaw = typeof raw.progress === "number" && Number.isFinite(raw.progress) ? raw.progress : null;
  const reportedRaw = raw.reportedStatus;
  const reportedStatus: MatterReportStatus | null =
    reportedRaw === "working" ||
    reportedRaw === "waiting_user" ||
    reportedRaw === "review" ||
    reportedRaw === "done" ||
    reportedRaw === "blocked"
      ? reportedRaw
      : null;

  const rawArchivedAt =
    typeof raw.archivedAt === "string" && raw.archivedAt.trim() ? raw.archivedAt : null;
  const hasExplicitArchived = typeof raw.archived === "boolean";
  let archived: boolean;
  let archivedAt: string | null;
  let hidden: boolean;

  if (hasExplicitArchived) {
    archived = raw.archived === true;
    archivedAt = archived ? rawArchivedAt ?? updatedAt : null;
    hidden = archived ? false : raw.hidden === true;
  } else if (raw.hidden === true) {
    // Legacy state.json migration: historical "hidden" matters are migrated to board-archived.
    archived = true;
    archivedAt = rawArchivedAt ?? updatedAt;
    hidden = false;
  } else {
    archived = false;
    archivedAt = null;
    hidden = false;
  }

  const matterId =
    typeof raw.matterId === "string" && raw.matterId.trim() ? raw.matterId.trim() : key;
  const rawAgentId =
    typeof raw.agentId === "string" && raw.agentId.trim() ? raw.agentId.trim() : "";
  const leadAgentId =
    typeof raw.leadAgentId === "string" && raw.leadAgentId.trim()
      ? raw.leadAgentId.trim()
      : null;
  const executorIds = normalizeManualOrder(
    Array.isArray(raw.executorIds) ? raw.executorIds : rawAgentId ? [rawAgentId] : [],
  );
  const agentId = rawAgentId || executorIds[0] || matterId;
  if (executorIds.length === 0 && agentId && (agentId !== matterId || leadAgentId === agentId)) {
    executorIds.unshift(agentId);
  }

  return {
    matterId,
    agentId,
    leadAgentId,
    executorIds,
    workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : null,
    title: typeof raw.title === "string" ? raw.title : null,
    stage: typeof raw.stage === "string" ? raw.stage : null,
    reportedAt: typeof raw.reportedAt === "string" ? raw.reportedAt : null,
    statusReportedAt:
      typeof raw.statusReportedAt === "string"
        ? raw.statusReportedAt
        : reportedStatus && typeof raw.reportedAt === "string"
          ? raw.reportedAt
          : null,
    reportRevision: typeof raw.reportRevision === "number" && Number.isSafeInteger(raw.reportRevision)
      ? raw.reportRevision : 0,
    autoSummary: raw.autoSummary === true,
    summary: typeof raw.summary === "string" ? raw.summary : null,
    progress: progressRaw === null ? null : Math.max(0, Math.min(100, Math.round(progressRaw))),
    reportedStatus,
    needsUser: raw.needsUser === true,
    needsUserReason: typeof raw.needsUserReason === "string" ? raw.needsUserReason : null,
    recommendation: typeof raw.recommendation === "string" ? raw.recommendation : null,
    attentionAckAt: typeof raw.attentionAckAt === "string" ? raw.attentionAckAt : null,
    hidden,
    archived,
    archivedAt,
    completedAt: typeof raw.completedAt === "string" && raw.completedAt ? raw.completedAt : null,
    lastCardStatus: normalizeMatterCardStatus(raw.lastCardStatus),
    statusChangedAt:
      typeof raw.statusChangedAt === "string" && raw.statusChangedAt ? raw.statusChangedAt : null,
    updatedAt,
  };
}

function normalizeSortMode(raw: unknown): MatterSortMode {
  return raw === "default" || raw === "created" || raw === "manual" ? raw : "default";
}

export function normalizeManualOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Merges a newly ordered subset (e.g. a single tab's dragged order) into the full `existingOrder`:
 * - Normalizes & deduplicates both lists (trimming whitespace and dropping empty strings).
 * - If `subsetOrderedIds` is empty, preserves `existingOrder`.
 * - If `existingOrder` is empty, returns normalized `subsetOrderedIds`.
 * - If `subsetOrderedIds` overlaps `existingOrder`:
 *   - Overlapping IDs are filled back into the exact slot indices previously occupied by those
 *     overlapping IDs in `existingOrder`, preserving all non-overlapping IDs at their original
 *     positions so reordering within one tab never drops or scrambles other tabs' order.
 *   - Any brand-new IDs in `subsetOrderedIds` that did not exist in `existingOrder` are inserted
 *     at their relative position within `subsetOrderedIds`: immediately before the next overlapping
 *     ID in `subsetOrderedIds` (at its resolved slot), or appended right after the last overlapping
 *     slot if they come after all overlapping IDs.
 * - If `subsetOrderedIds` has no overlap with `existingOrder`, places `subsetOrderedIds` before
 *   the untouched `existingOrder` (so new manual reordering takes visible priority while retaining
 *   previously ordered IDs for other tabs).
 * - When `subsetOrderedIds` contains a full permutation of `existingOrder` (or all existing IDs
 *   plus new IDs), the output strictly equals normalized `subsetOrderedIds`.
 */
export function mergeManualOrder(
  existingOrder: readonly string[],
  subsetOrderedIds: readonly string[],
): string[] {
  const existing = normalizeManualOrder(existingOrder);
  const subset = normalizeManualOrder(subsetOrderedIds);

  if (subset.length === 0) return existing;
  if (existing.length === 0) return subset;

  const existingSet = new Set(existing);
  const subsetSet = new Set(subset);

  // If subset covers every existing ID (full reorder), return subset verbatim.
  if (existing.every((id) => subsetSet.has(id))) {
    return subset;
  }

  // Locate slot indices in `existing` that belong to IDs present in `subset`.
  const overlapSlots: number[] = [];
  for (let i = 0; i < existing.length; i += 1) {
    if (subsetSet.has(existing[i])) {
      overlapSlots.push(i);
    }
  }

  // Disjoint subset (e.g. first manual drag inside a tab whose cards weren't previously recorded):
  // place the new ordered subset ahead while keeping untouched existing IDs in order.
  if (overlapSlots.length === 0) {
    return [...subset, ...existing];
  }

  // Split `subset` into runs of new IDs anchored relative to each overlapping ID.
  // For k overlapping IDs:
  //   - `pendingNewBefore[j]` holds new IDs appearing in `subset` before the j-th overlapping ID.
  //   - `trailingNew` holds new IDs appearing in `subset` after the last overlapping ID.
  const overlappingInSubset: string[] = [];
  const pendingNewBefore: string[][] = [];
  let currentNewRun: string[] = [];

  for (const id of subset) {
    if (existingSet.has(id)) {
      pendingNewBefore.push(currentNewRun);
      overlappingInSubset.push(id);
      currentNewRun = [];
    } else {
      currentNewRun.push(id);
    }
  }
  const trailingNew = currentNewRun;

  const slotIndexToOverlapRank = new Map<number, number>();
  for (let rank = 0; rank < overlapSlots.length; rank += 1) {
    slotIndexToOverlapRank.set(overlapSlots[rank], rank);
  }
  const lastOverlapSlot = overlapSlots[overlapSlots.length - 1];

  const merged: string[] = [];
  for (let i = 0; i < existing.length; i += 1) {
    const overlapRank = slotIndexToOverlapRank.get(i);
    if (overlapRank !== undefined) {
      merged.push(...pendingNewBefore[overlapRank]);
      merged.push(overlappingInSubset[overlapRank]);
      if (i === lastOverlapSlot && trailingNew.length > 0) {
        merged.push(...trailingNew);
      }
    } else {
      merged.push(existing[i]);
    }
  }

  return merged;
}

function normalizeWorkspacePrefs(key: string, raw: unknown): PersistedWorkspacePrefs | null {
  if (!isObjectRecord(raw)) return null;
  const modeRaw = raw.viewMode;
  const viewMode: BoardViewMode =
    modeRaw === "auto" || modeRaw === "root" || modeRaw === "all_top_level" ? modeRaw : "auto";
  return {
    workspaceId: typeof raw.workspaceId === "string" && raw.workspaceId ? raw.workspaceId : key,
    viewMode,
    selectedRootAgentId: typeof raw.selectedRootAgentId === "string" ? raw.selectedRootAgentId : null,
    hideDone: raw.hideDone === true,
    sortMode: normalizeSortMode(raw.sortMode),
    manualOrder: normalizeManualOrder(raw.manualOrder),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

function normalizeRuntimeRecord(key: string, raw: unknown): PersistedAgentRuntimeRecord | null {
  if (!isObjectRecord(raw)) return null;
  const pending: PersistedAgentRuntimeRecord["pendingPermissions"] = {};
  if (isObjectRecord(raw.pendingPermissions)) {
    for (const [reqId, item] of Object.entries(raw.pendingPermissions)) {
      if (!isObjectRecord(item)) continue;
      pending[reqId] = {
        requestId: typeof item.requestId === "string" ? item.requestId : reqId,
        title: typeof item.title === "string" ? item.title : "权限审批",
        name: typeof item.name === "string" ? item.name : "permission",
        description: typeof item.description === "string" ? item.description : null,
        requestedAt: typeof item.requestedAt === "string" ? item.requestedAt : new Date().toISOString(),
      };
    }
  }
  const outcomeRaw = raw.lastTurnOutcome;
  const lastTurnOutcome =
    outcomeRaw === "completed" || outcomeRaw === "failed" || outcomeRaw === "canceled" ? outcomeRaw : null;

  return {
    agentId: typeof raw.agentId === "string" && raw.agentId ? raw.agentId : key,
    workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : null,
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    lastErrorAt: typeof raw.lastErrorAt === "string" ? raw.lastErrorAt : null,
    lastTurnOutcome,
    batchDelivered: raw.batchDelivered === true,
    batchId: typeof raw.batchId === "string" ? raw.batchId : null,
    turnId: typeof raw.turnId === "string" ? raw.turnId : null,
    turnStartedAt: typeof raw.turnStartedAt === "string" ? raw.turnStartedAt :
      typeof raw.lastTurnStartedAt === "string" ? raw.lastTurnStartedAt : null,
    turnEndedAt: typeof raw.turnEndedAt === "string" ? raw.turnEndedAt :
      lastTurnOutcome && typeof raw.lastTurnAt === "string" ? raw.lastTurnAt : null,
    lastActiveAt: typeof raw.lastActiveAt === "string" && raw.lastActiveAt ? raw.lastActiveAt : null,
    endedByCloseFallback: raw.endedByCloseFallback === true,
    pendingPermissions: pending,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

function normalizeStringRecord(raw: unknown): Record<string, string> {
  if (!isObjectRecord(raw)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") {
      result[k] = v;
    }
  }
  return result;
}

function normalizeSessionMetaRecord(key: string, raw: unknown): PersistedAgentSessionMeta | null {
  if (!isObjectRecord(raw)) return null;
  const labels = normalizeStringRecord(raw.labels);
  const roleFromField = typeof raw.role === "string" && raw.role.trim() ? raw.role.trim() : null;
  const roleFromLabel =
    typeof labels[MATTER_ROLE_LABEL] === "string" && labels[MATTER_ROLE_LABEL].trim()
      ? labels[MATTER_ROLE_LABEL].trim()
      : null;

  return {
    agentId: typeof raw.agentId === "string" && raw.agentId ? raw.agentId : key,
    workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : null,
    role: roleFromField ?? roleFromLabel,
    labels,
    provider: typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : null,
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null,
    modeId: typeof raw.modeId === "string" && raw.modeId.trim() ? raw.modeId.trim() : null,
    thinkingOptionId:
      typeof raw.thinkingOptionId === "string" && raw.thinkingOptionId.trim()
        ? raw.thinkingOptionId.trim()
        : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

function normalizeTurnOutcome(raw: unknown): TurnOutcome | null {
  return raw === "completed" || raw === "failed" || raw === "canceled" ? raw : null;
}

function normalizeVerificationStatus(raw: unknown): VerificationStatus {
  return raw === "passed" || raw === "failed" || raw === "unverified" ? raw : "unverified";
}

function normalizeAcceptanceDecision(raw: unknown): AcceptanceDecision | null {
  return raw === "accepted" || raw === "returned" ? raw : null;
}

function normalizeGeneratedMessage(raw: unknown): MatterGeneratedMessage | undefined {
  if (!isObjectRecord(raw) || typeof raw.key !== "string" || !raw.key.trim()) return undefined;
  let values: Record<string, string | number> | undefined;
  if (isObjectRecord(raw.values)) {
    const cleaned: Record<string, string | number> = {};
    for (const [entryKey, entryVal] of Object.entries(raw.values)) {
      if (typeof entryVal === "string" || (typeof entryVal === "number" && Number.isFinite(entryVal))) {
        cleaned[entryKey] = entryVal;
      }
    }
    if (Object.keys(cleaned).length > 0) values = cleaned;
  }
  return values ? { key: raw.key.trim(), values } : { key: raw.key.trim() };
}

function normalizeDeliverableEvidence(raw: unknown): DeliverableEvidence | undefined {
  if (!isObjectRecord(raw)) return undefined;
  const changedFiles = Array.isArray(raw.changedFiles)
    ? normalizeManualOrder(raw.changedFiles).slice(0, 20)
    : [];
  const commands = Array.isArray(raw.commands)
    ? normalizeManualOrder(raw.commands).slice(0, 6)
    : [];
  const testSummary =
    typeof raw.testSummary === "string" && raw.testSummary.trim() ? raw.testSummary.trim() : null;
  const verificationStatus = normalizeVerificationStatus(raw.verificationStatus);
  return {
    changedFiles,
    commands,
    testSummary,
    verificationStatus,
  };
}

function normalizeBatchRecord(key: string, raw: unknown): ExecutionBatch | null {
  if (!isObjectRecord(raw)) return null;
  const batchId = typeof raw.batchId === "string" && raw.batchId.trim() ? raw.batchId.trim() : key;
  const parentAgentId =
    typeof raw.parentAgentId === "string" && raw.parentAgentId.trim() ? raw.parentAgentId.trim() : "";
  if (!parentAgentId) return null;
  const status = raw.status === "running" || raw.status === "settled" ? raw.status : "settled";
  const waveIndex =
    typeof raw.waveIndex === "number" && Number.isInteger(raw.waveIndex) && raw.waveIndex >= 1
      ? raw.waveIndex
      : 1;
  const nonNegInt = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
  return {
    batchId,
    matterId: typeof raw.matterId === "string" && raw.matterId.trim() ? raw.matterId.trim() : null,
    parentAgentId,
    waveIndex,
    agentIds: normalizeManualOrder(raw.agentIds),
    status,
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : null,
    endedAt: typeof raw.endedAt === "string" ? raw.endedAt : null,
    wallDurationMs:
      typeof raw.wallDurationMs === "number" && Number.isFinite(raw.wallDurationMs) && raw.wallDurationMs >= 0
        ? Math.round(raw.wallDurationMs)
        : null,
    completedCount: nonNegInt(raw.completedCount),
    failedCount: nonNegInt(raw.failedCount),
    canceledCount: nonNegInt(raw.canceledCount),
  };
}

function normalizeDeliveryResultRecord(key: string, raw: unknown): DeliveryResult | null {
  if (!isObjectRecord(raw)) return null;
  const resultId = typeof raw.resultId === "string" && raw.resultId.trim() ? raw.resultId.trim() : key;
  const agentId = typeof raw.agentId === "string" && raw.agentId.trim() ? raw.agentId.trim() : "";
  const workspaceId = typeof raw.workspaceId === "string" ? raw.workspaceId : "";
  const finishedAt = typeof raw.finishedAt === "string" && raw.finishedAt ? raw.finishedAt : "";
  if (!agentId || !finishedAt) return null;
  const outcome = normalizeTurnOutcome(raw.outcome) ?? "completed";
  const titleMessage = normalizeGeneratedMessage(raw.titleMessage);
  const headlineMessage = normalizeGeneratedMessage(raw.headlineMessage);
  const excerptMessage = normalizeGeneratedMessage(raw.excerptMessage);
  const evidence = normalizeDeliverableEvidence(raw.evidence);
  const acceptanceDecision = normalizeAcceptanceDecision(raw.acceptanceDecision);
  const acceptanceNote =
    typeof raw.acceptanceNote === "string" && raw.acceptanceNote.trim()
      ? raw.acceptanceNote.trim()
      : null;
  return {
    resultId,
    matterId: typeof raw.matterId === "string" && raw.matterId.trim() ? raw.matterId.trim() : null,
    batchId: typeof raw.batchId === "string" && raw.batchId.trim() ? raw.batchId.trim() : null,
    agentId,
    workspaceId,
    title: typeof raw.title === "string" && raw.title ? raw.title : agentId,
    ...(titleMessage ? { titleMessage } : {}),
    provider: typeof raw.provider === "string" ? raw.provider : "",
    model: typeof raw.model === "string" ? raw.model : null,
    outcome,
    headline: typeof raw.headline === "string" ? raw.headline : "",
    ...(headlineMessage ? { headlineMessage } : {}),
    excerpt: typeof raw.excerpt === "string" ? raw.excerpt : "",
    ...(excerptMessage ? { excerptMessage } : {}),
    durationMs:
      typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
        ? Math.round(raw.durationMs)
        : null,
    finishedAt,
    acceptedAt: typeof raw.acceptedAt === "string" ? raw.acceptedAt : null,
    ...(evidence ? { evidence } : {}),
    ...(acceptanceDecision !== null ? { acceptanceDecision } : {}),
    ...(acceptanceNote !== null ? { acceptanceNote } : {}),
  };
}

function parsePersistedDataFile(content: string): PersistedDataFile {
  const parsed: unknown = JSON.parse(content);
  if (
    !isObjectRecord(parsed) ||
    !isObjectRecord(parsed.matters) ||
    (parsed.version !== undefined && parsed.version !== 1 && parsed.version !== 2)
  ) {
    throw new Error("Invalid or unsupported matter board state");
  }
  for (const field of ["matters", "workspaces", "runtime", "sessionMeta", "batches", "results"]) {
    const records = parsed[field];
    if (
      records !== undefined &&
      (!isObjectRecord(records) || Object.values(records).some((record) => !isObjectRecord(record)))
    ) {
      throw new Error("Invalid board state field: " + field);
    }
  }
  if (parsed.agentMatterLinks !== undefined && !isObjectRecord(parsed.agentMatterLinks)) {
    throw new Error("Invalid board state field: agentMatterLinks");
  }

  const matters: Record<string, PersistedMatterRecord> = {};
  const agentMatterLinks: Record<string, string> = {};
  if (isObjectRecord(parsed.matters)) {
    for (const [key, value] of Object.entries(parsed.matters)) {
      const item = normalizeMatterRecord(key, value);
      if (!item) continue;
      const canonicalKey = item.matterId ?? key;
      matters[canonicalKey] = item;
      if (!isPlaceholderMatterRecord(canonicalKey, item)) {
        agentMatterLinks[item.agentId] = canonicalKey;
      }
      for (const executorId of item.executorIds ?? []) {
        if (!agentMatterLinks[executorId]) {
          agentMatterLinks[executorId] = canonicalKey;
        }
      }
    }
  }
  if (isObjectRecord(parsed.agentMatterLinks)) {
    for (const [agentId, matterId] of Object.entries(parsed.agentMatterLinks)) {
      if (typeof matterId === "string" && matterId.trim() && agentId.trim()) {
        agentMatterLinks[agentId.trim()] = matterId.trim();
      }
    }
  }

  const batches: Record<string, ExecutionBatch> = {};
  if (isObjectRecord(parsed.batches)) {
    for (const [key, value] of Object.entries(parsed.batches)) {
      const item = normalizeBatchRecord(key, value);
      if (item) batches[item.batchId] = item;
    }
  }

  const results: Record<string, DeliveryResult> = {};
  if (isObjectRecord(parsed.results)) {
    for (const [key, value] of Object.entries(parsed.results)) {
      const item = normalizeDeliveryResultRecord(key, value);
      if (item) results[item.resultId] = item;
    }
  }

  const workspaces: Record<string, PersistedWorkspacePrefs> = {};
  if (isObjectRecord(parsed.workspaces)) {
    for (const [key, value] of Object.entries(parsed.workspaces)) {
      const item = normalizeWorkspacePrefs(key, value);
      if (item) workspaces[key] = item;
    }
  }

  const runtime: Record<string, PersistedAgentRuntimeRecord> = {};
  if (isObjectRecord(parsed.runtime)) {
    for (const [key, value] of Object.entries(parsed.runtime)) {
      const item = normalizeRuntimeRecord(key, value);
      if (item) runtime[key] = item;
    }
  }

  const sessionMeta: Record<string, PersistedAgentSessionMeta> = {};
  if (isObjectRecord(parsed.sessionMeta)) {
    for (const [key, value] of Object.entries(parsed.sessionMeta)) {
      const item = normalizeSessionMetaRecord(key, value);
      if (item) sessionMeta[key] = item;
    }
  }

  return {
    version: 2,
    matters,
    agentMatterLinks,
    batches,
    results,
    workspaces,
    runtime,
    sessionMeta,
  };
}

function pickNewerMatterRecord(
  remote: PersistedMatterRecord,
  local: PersistedMatterRecord,
): PersistedMatterRecord {
  const remoteMs = parseTimestampMs(remote.updatedAt);
  const localMs = parseTimestampMs(local.updatedAt);
  if (localMs !== remoteMs) {
    return localMs > remoteMs ? local : remote;
  }
  const remoteRev = remote.reportRevision ?? 0;
  const localRev = local.reportRevision ?? 0;
  if (localRev !== remoteRev) {
    return localRev > remoteRev ? local : remote;
  }
  return local;
}

function mergeRecordByUpdatedAt<T extends { updatedAt: string }>(
  remote: Readonly<Record<string, T>>,
  local: Readonly<Record<string, T>>,
): Record<string, T> {
  const merged: Record<string, T> = { ...remote };
  for (const [key, localValue] of Object.entries(local)) {
    const remoteValue = merged[key];
    if (!remoteValue) {
      merged[key] = localValue;
      continue;
    }
    const remoteMs = parseTimestampMs(remoteValue.updatedAt);
    const localMs = parseTimestampMs(localValue.updatedAt);
    merged[key] = localMs >= remoteMs ? localValue : remoteValue;
  }
  return merged;
}

function isPlaceholderMatterRecord(key: string, record: PersistedMatterRecord): boolean {
  return (
    record.agentId === key &&
    record.leadAgentId === null &&
    (record.executorIds?.length ?? 0) === 0
  );
}

function isFakeMatterIdPlaceholder(
  id: string,
  matterId: string,
  data: Pick<PersistedDataFile, "runtime" | "sessionMeta">,
): boolean {
  return id === matterId && !data.runtime[id] && !data.sessionMeta[id];
}

function isWorkerSessionMeta(meta: PersistedAgentSessionMeta | undefined): boolean {
  if (!meta) return false;
  return meta.role === "worker" || meta.labels?.[MATTER_ROLE_LABEL] === "worker";
}

function batchMemberSignature(batch: ExecutionBatch): string {
  const sorted = [...new Set(batch.agentIds)].sort();
  const scope = batch.matterId ? `m:${batch.matterId}` : `p:${batch.parentAgentId}`;
  return `${scope}::${sorted.join(",")}`;
}

function isRuntimeActivelyRunning(runtime: PersistedAgentRuntimeRecord | undefined): boolean {
  return Boolean(runtime?.turnStartedAt && !runtime.turnEndedAt && !runtime.endedByCloseFallback);
}

function findMatchingBatchResult(
  memberResults: readonly DeliveryResult[] | undefined,
  batch: ExecutionBatch,
  memberId: string,
  batchStartMs: number,
): DeliveryResult | undefined {
  if (!memberResults || memberResults.length === 0) return undefined;
  return memberResults.find(
    (result) =>
      result.agentId === memberId &&
      (result.batchId === batch.batchId ||
        result.batchId?.startsWith(`${batch.batchId}:w`) ||
        (Boolean(batch.matterId) && result.matterId === batch.matterId)) &&
      (batchStartMs === 0 || parseTimestampMs(result.finishedAt) >= batchStartMs),
  );
}

function trySettleStuckRunningBatch(
  batch: ExecutionBatch,
  data: Pick<PersistedDataFile, "runtime">,
  options: {
    readonly archivedAgentIds?: ReadonlySet<string>;
    readonly observedUpdatedAtById?: ReadonlyMap<string, string>;
    readonly getMemberResults: (memberId: string) => readonly DeliveryResult[] | undefined;
  },
): boolean {
  if (batch.status !== "running" || batch.agentIds.length === 0) return false;
  const batchStartMs = parseTimestampMs(batch.startedAt);
  let allStopped = true;
  let completedCount = batch.completedCount;
  let failedCount = batch.failedCount;
  let canceledCount = batch.canceledCount;
  const countedFromEvidence = completedCount + failedCount + canceledCount > 0;
  let bestTrustedEndIso: string | null = batch.endedAt;
  let bestTrustedEndMs = parseTimestampMs(batch.endedAt);
  const matchingResultsByMember = new Map<string, DeliveryResult>();

  for (const memberId of batch.agentIds) {
    const rt = data.runtime[memberId];
    if (isRuntimeActivelyRunning(rt)) {
      allStopped = false;
      break;
    }
    const matchingResult = findMatchingBatchResult(
      options.getMemberResults(memberId),
      batch,
      memberId,
      batchStartMs,
    );
    if (matchingResult) {
      matchingResultsByMember.set(memberId, matchingResult);
    }
    const stoppedByRuntime = Boolean(
      rt && (rt.turnEndedAt || rt.endedByCloseFallback === true || rt.lastTurnOutcome !== null),
    );
    const stoppedByArchive = Boolean(options.archivedAgentIds?.has(memberId));
    if (!stoppedByRuntime && !stoppedByArchive && !matchingResult) {
      allStopped = false;
      break;
    }
    if (matchingResult) {
      const endMs = parseTimestampMs(matchingResult.finishedAt);
      if (endMs > bestTrustedEndMs) {
        bestTrustedEndMs = endMs;
        bestTrustedEndIso = matchingResult.finishedAt;
      }
    } else if (rt?.turnEndedAt && (rt.lastTurnOutcome !== null || rt.endedByCloseFallback === true)) {
      const endMs = parseTimestampMs(rt.turnEndedAt);
      if (endMs > bestTrustedEndMs) {
        bestTrustedEndMs = endMs;
        bestTrustedEndIso = rt.turnEndedAt;
      }
    } else if (rt?.turnEndedAt && rt.lastTurnOutcome === null && !rt.endedByCloseFallback) {
      const observedUpdatedAt = options.observedUpdatedAtById?.get(memberId) ?? null;
      const rtEndMs = parseTimestampMs(rt.turnEndedAt);
      const obsMs = parseTimestampMs(observedUpdatedAt);
      const startMs = parseTimestampMs(rt.turnStartedAt);
      const clampedIso =
        observedUpdatedAt && obsMs > 0 && obsMs >= startMs && obsMs < rtEndMs
          ? observedUpdatedAt
          : null;
      if (clampedIso) {
        const endMs = parseTimestampMs(clampedIso);
        if (endMs > bestTrustedEndMs) {
          bestTrustedEndMs = endMs;
          bestTrustedEndIso = clampedIso;
        }
      }
    } else if (rt?.lastActiveAt && rt.lastActiveAt !== rt.turnStartedAt) {
      const observedUpdatedAt = options.observedUpdatedAtById?.get(memberId) ?? null;
      const activeMs = parseTimestampMs(rt.lastActiveAt);
      const obsMs = parseTimestampMs(observedUpdatedAt);
      const startMs = parseTimestampMs(rt.turnStartedAt);
      const candidateIso =
        observedUpdatedAt && obsMs > 0 && obsMs >= startMs && obsMs < activeMs
          ? observedUpdatedAt
          : rt.lastActiveAt;
      const endMs = parseTimestampMs(candidateIso);
      if (endMs > bestTrustedEndMs) {
        bestTrustedEndMs = endMs;
        bestTrustedEndIso = candidateIso;
      }
    }
  }

  if (!allStopped) return false;

  if (!countedFromEvidence) {
    completedCount = 0;
    failedCount = 0;
    canceledCount = 0;
    for (const memberId of batch.agentIds) {
      const matchingResult = matchingResultsByMember.get(memberId);
      const outcome = matchingResult?.outcome ?? data.runtime[memberId]?.lastTurnOutcome ?? null;
      if (outcome === "failed") failedCount += 1;
      else if (outcome === "canceled") canceledCount += 1;
      else completedCount += 1;
    }
  }

  batch.status = "settled";
  batch.completedCount = completedCount;
  batch.failedCount = failedCount;
  batch.canceledCount = canceledCount;
  if (bestTrustedEndIso) {
    batch.endedAt = bestTrustedEndIso;
    if (batch.startedAt && bestTrustedEndMs >= batchStartMs && batchStartMs > 0) {
      batch.wallDurationMs = Math.round(bestTrustedEndMs - batchStartMs);
    }
  }
  return true;
}

function healPersistedData(
  data: PersistedDataFile,
  options?: {
    readonly archivedAgentIds?: ReadonlySet<string>;
    readonly observedUpdatedAtById?: ReadonlyMap<string, string>;
  },
): boolean {
  let changed = false;
  const archivedAgentIds = options?.archivedAgentIds;
  const observedUpdatedAtById = options?.observedUpdatedAtById;

  // Rule (2): Clean unit-test residue (workspaceId === "w" && agentId === "worker-e2e")
  const hasWorkerE2eResidue =
    Object.entries(data.matters).some(
      ([key, record]) =>
        record.workspaceId === "w" && (record.agentId === "worker-e2e" || key === "worker-e2e"),
    ) ||
    data.runtime["worker-e2e"]?.workspaceId === "w" ||
    data.sessionMeta["worker-e2e"]?.workspaceId === "w" ||
    Object.values(data.results).some(
      (result) => result.workspaceId === "w" && result.agentId === "worker-e2e",
    );
  if (hasWorkerE2eResidue) {
    for (const [key, record] of Object.entries(data.matters)) {
      if (record.workspaceId === "w" && (record.agentId === "worker-e2e" || key === "worker-e2e")) {
        delete data.matters[key];
        changed = true;
      }
    }
    if (data.runtime["worker-e2e"]?.workspaceId === "w") {
      delete data.runtime["worker-e2e"];
      changed = true;
    }
    if (data.sessionMeta["worker-e2e"]?.workspaceId === "w") {
      delete data.sessionMeta["worker-e2e"];
      changed = true;
    }
    if (
      data.agentMatterLinks["worker-e2e"] &&
      !data.matters[data.agentMatterLinks["worker-e2e"]]
    ) {
      delete data.agentMatterLinks["worker-e2e"];
      changed = true;
    }
    for (const [resultId, result] of Object.entries(data.results)) {
      if (result.workspaceId === "w" && result.agentId === "worker-e2e") {
        delete data.results[resultId];
        changed = true;
      }
    }
    for (const [batchId, batch] of Object.entries(data.batches)) {
      if (
        batch.agentIds.length === 1 &&
        batch.agentIds[0] === "worker-e2e" &&
        (batch.parentAgentId === "parent" || batch.matterId === "worker-e2e")
      ) {
        delete data.batches[batchId];
        changed = true;
      }
    }
  }

  const linkedRealAgentsByMatter = new Map<string, string[]>();
  for (const [agentId, linkedId] of Object.entries(data.agentMatterLinks)) {
    if (agentId === linkedId) continue;
    let list = linkedRealAgentsByMatter.get(linkedId);
    if (!list) {
      list = [];
      linkedRealAgentsByMatter.set(linkedId, list);
    }
    list.push(agentId);
  }

  // Rule (1) & Rule (3) & Rule (6): Heal matter records
  for (const [key, record] of Object.entries(data.matters)) {
    const matterId = record.matterId ?? key;
    const rawExecutors = record.executorIds ?? [];
    const linkedRealAgents = linkedRealAgentsByMatter.get(matterId) ?? [];
    const hasFakeMatterToken = isFakeMatterIdPlaceholder(matterId, matterId, data);
    const realExecutors = normalizeManualOrder([
      ...rawExecutors.filter((id) => !isFakeMatterIdPlaceholder(id, matterId, data)),
      ...(hasFakeMatterToken && linkedRealAgents.length > 0 ? linkedRealAgents : []),
    ]);
    const treatMatterIdAsPlaceholder =
      hasFakeMatterToken &&
      (realExecutors.length > 0 ||
        matterId.startsWith("mtr_") ||
        (record.agentId === matterId && record.leadAgentId === null && rawExecutors.length === 0));

    if (treatMatterIdAsPlaceholder) {
      if (
        rawExecutors.length !== realExecutors.length ||
        rawExecutors.some((id, idx) => id !== realExecutors[idx])
      ) {
        record.executorIds = realExecutors;
        changed = true;
      }
      if (record.agentId === matterId && realExecutors.length > 0) {
        record.agentId = realExecutors[0];
        changed = true;
      }
      if (record.leadAgentId === matterId) {
        record.leadAgentId = null;
        changed = true;
      }
      if (data.agentMatterLinks[matterId] === matterId) {
        delete data.agentMatterLinks[matterId];
        changed = true;
      }
    }

    // Rule (3): Clear dirty leadAgentId pointing to a known worker
    if (record.leadAgentId && isWorkerSessionMeta(data.sessionMeta[record.leadAgentId])) {
      record.leadAgentId = null;
      changed = true;
    }

    // Rule (6): Sync archived: true when all real members are known archived
    if (record.archived === false && archivedAgentIds && archivedAgentIds.size > 0) {
      const memberIds =
        realExecutors.length > 0
          ? realExecutors
          : record.agentId && !treatMatterIdAsPlaceholder
            ? [record.agentId]
            : [];
      if (memberIds.length > 0 && memberIds.every((id) => archivedAgentIds.has(id))) {
        const nowIso = new Date().toISOString();
        record.archived = true;
        record.archivedAt = record.archivedAt ?? nowIso;
        record.completedAt = record.completedAt ?? record.archivedAt;
        record.hidden = false;
        record.needsUser = false;
        record.needsUserReason = null;
        record.recommendation = null;
        record.lastCardStatus = "done";
        record.statusChangedAt = record.statusChangedAt ?? record.archivedAt;
        record.updatedAt = nowIso;
        changed = true;
      }
    }
  }

  // Clean dangling/self fake agentMatterLinks
  for (const [agentId, linkedMatterId] of Object.entries(data.agentMatterLinks)) {
    if (
      agentId === linkedMatterId &&
      !data.runtime[agentId] &&
      !data.sessionMeta[agentId] &&
      (linkedMatterId.startsWith("mtr_") ||
        !data.matters[linkedMatterId] ||
        (data.matters[linkedMatterId].executorIds ?? []).some((id) => id !== linkedMatterId))
    ) {
      delete data.agentMatterLinks[agentId];
      changed = true;
    }
  }

  // Rule (4): Clean duplicate zombie running batches when settled batch exists for same matterId + members
  const settledBySig = new Map<string, number>();
  for (const batch of Object.values(data.batches)) {
    if (batch.status !== "settled" || batch.agentIds.length === 0) continue;
    const sig = batchMemberSignature(batch);
    const ts = parseTimestampMs(batch.endedAt ?? batch.startedAt);
    const prevTs = settledBySig.get(sig) ?? -1;
    if (ts >= prevTs) settledBySig.set(sig, ts);
  }
  for (const [batchId, batch] of Object.entries(data.batches)) {
    if (batch.status !== "running" || batch.agentIds.length === 0) continue;
    const sig = batchMemberSignature(batch);
    const settledTs = settledBySig.get(sig);
    if (settledTs === undefined) continue;
    const runningStartTs = parseTimestampMs(batch.startedAt);
    const anyActivelyRunning = batch.agentIds.some((id) =>
      isRuntimeActivelyRunning(data.runtime[id]),
    );
    if (!anyActivelyRunning || (runningStartTs > 0 && settledTs > 0 && runningStartTs <= settledTs)) {
      delete data.batches[batchId];
      changed = true;
    }
  }

  // Rule (5): Settle historical batches stuck in running whose members are all stopped
  const resultsByAgentId = new Map<string, DeliveryResult[]>();
  for (const result of Object.values(data.results)) {
    let list = resultsByAgentId.get(result.agentId);
    if (!list) {
      list = [];
      resultsByAgentId.set(result.agentId, list);
    }
    list.push(result);
  }
  for (const batch of Object.values(data.batches)) {
    if (
      trySettleStuckRunningBatch(batch, data, {
        archivedAgentIds,
        observedUpdatedAtById,
        getMemberResults: (memberId) => resultsByAgentId.get(memberId),
      })
    ) {
      changed = true;
    }
  }

  return changed;
}

function mergePersistedData(
  remote: PersistedDataFile,
  local: PersistedDataFile,
): PersistedDataFile {
  const matters: Record<string, PersistedMatterRecord> = { ...remote.matters };
  for (const [key, localRecord] of Object.entries(local.matters)) {
    const remoteRecord = matters[key];
    matters[key] = remoteRecord ? pickNewerMatterRecord(remoteRecord, localRecord) : localRecord;
  }

  const agentMatterLinks: Record<string, string> = { ...remote.agentMatterLinks };
  for (const [agentId, localMatterId] of Object.entries(local.agentMatterLinks)) {
    const remoteMatterId = agentMatterLinks[agentId];
    if (!remoteMatterId || remoteMatterId === localMatterId) {
      agentMatterLinks[agentId] = localMatterId;
      continue;
    }
    const remoteMatterMs = parseTimestampMs(matters[remoteMatterId]?.updatedAt);
    const localMatterMs = parseTimestampMs(matters[localMatterId]?.updatedAt);
    agentMatterLinks[agentId] = localMatterMs >= remoteMatterMs ? localMatterId : remoteMatterId;
  }
  for (const [key, record] of Object.entries(matters)) {
    if (isPlaceholderMatterRecord(key, record)) continue;
    const canonicalKey = record.matterId ?? key;
    agentMatterLinks[record.agentId] = canonicalKey;
    for (const executorId of record.executorIds ?? []) {
      agentMatterLinks[executorId] = canonicalKey;
    }
  }

  const batches: Record<string, ExecutionBatch> = { ...remote.batches };
  for (const [batchId, localBatch] of Object.entries(local.batches)) {
    const remoteBatch = batches[batchId];
    if (!remoteBatch) {
      batches[batchId] = localBatch;
      continue;
    }
    if (remoteBatch.status !== localBatch.status) {
      batches[batchId] = localBatch.status === "settled" ? localBatch : remoteBatch;
      continue;
    }
    const remoteMs = parseTimestampMs(remoteBatch.endedAt ?? remoteBatch.startedAt);
    const localMs = parseTimestampMs(localBatch.endedAt ?? localBatch.startedAt);
    batches[batchId] = localMs >= remoteMs ? localBatch : remoteBatch;
  }

  const results: Record<string, DeliveryResult> = { ...remote.results };
  for (const [resultId, localResult] of Object.entries(local.results)) {
    const remoteResult = results[resultId];
    if (!remoteResult) {
      results[resultId] = localResult;
      continue;
    }
    const remoteAcceptedMs = parseTimestampMs(remoteResult.acceptedAt);
    const localAcceptedMs = parseTimestampMs(localResult.acceptedAt);
    let chosen: DeliveryResult;
    let fallback: DeliveryResult;
    if (localAcceptedMs !== remoteAcceptedMs) {
      chosen = localAcceptedMs > remoteAcceptedMs ? localResult : remoteResult;
      fallback = chosen === localResult ? remoteResult : localResult;
    } else if (Boolean(localResult.acceptanceDecision) !== Boolean(remoteResult.acceptanceDecision)) {
      chosen = localResult.acceptanceDecision ? localResult : remoteResult;
      fallback = chosen === localResult ? remoteResult : localResult;
    } else {
      const remoteFinishedMs = parseTimestampMs(remoteResult.finishedAt);
      const localFinishedMs = parseTimestampMs(localResult.finishedAt);
      chosen = localFinishedMs >= remoteFinishedMs ? localResult : remoteResult;
      fallback = chosen === localResult ? remoteResult : localResult;
    }
    results[resultId] =
      !chosen.evidence && fallback.evidence
        ? { ...chosen, evidence: fallback.evidence }
        : chosen;
  }

  return {
    version: 2,
    matters,
    agentMatterLinks,
    batches,
    results,
    workspaces: mergeRecordByUpdatedAt(remote.workspaces, local.workspaces),
    runtime: mergeRecordByUpdatedAt(remote.runtime, local.runtime),
    sessionMeta: mergeRecordByUpdatedAt(remote.sessionMeta, local.sessionMeta),
  };
}

interface CachedResolutionToken {
  turnId: string | null;
  turnStartedAt: string | null;
  turnEndedAt: string | null;
  status: MatterCard["status"];
  statusChangedAt: string | null;
  reportedStatus: MatterCard["reportedStatus"];
  needsUser: boolean;
  reportedAt: string | null;
  reportRevision: number;
  attentionAckAt: string | null;
  attentionsJson: string;
  token: string;
}

interface ObservedCardStatusBaseline {
  lastCardStatus: MatterCardStatus;
  statusChangedAt: string;
  completedAt: string | null;
  observedAtMs: number;
}

const MAX_RESOLUTION_TOKEN_CACHE_ENTRIES = 1024;

export class MatterBoardStore {
  private data: PersistedDataFile = {
    ...EMPTY_DATA,
    matters: {},
    agentMatterLinks: {},
    batches: {},
    results: {},
    workspaces: {},
    runtime: {},
    sessionMeta: {},
  };
  private loaded = false;
  private diskFingerprint: FileStatFingerprint | null = null;
  private dirty = false;
  private disposed = false;
  private writeRevision = 0;
  private loadPromise: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly persistToDisk: boolean;
  private readonly filePath: string;
  private readonly legacyCompanionFilePath: string | null;
  private readonly legacyFilePath: string | null;
  private readonly now: () => number;
  private readonly flushDelayMs: number;
  private readonly pruneThrottleMs: number;
  private readonly maxArchivedMatters: number;
  private readonly archivedMatterTtlMs: number;
  private readonly maxPersistedRuntime: number;
  private readonly maxPersistedSessionMeta: number;
  private readonly maxPersistedAgentLinks: number;
  private readonly orphanEntryTtlMs: number;
  private lastPruneAtMs: number | null = null;
  private flushCount = 0;
  private pruneCount = 0;
  private softWatermarkGcCount = 0;
  private readonly observedCardStatusCache = new Map<string, ObservedCardStatusBaseline>();
  private readonly resolutionTokenCache = new Map<string, CachedResolutionToken>();
  private readonly archivedAgentIds = new Set<string>();
  private runtimeSeq = 0;
  private readonly runtimeUpdatedSeqByAgent = new Map<string, number>();
  private resolutionTokenCacheHits = 0;
  private resolutionTokenCacheMisses = 0;
  private batchesByMatterId: Map<string, ExecutionBatch[]> | null = null;
  private unscopedBatchesByAgentId: Map<string, ExecutionBatch[]> | null = null;
  private runningBatchesByAgentId: Map<string, ExecutionBatch[]> | null = null;
  private resultsByMatterId: Map<string, DeliveryResult[]> | null = null;
  private unscopedResultsByAgentId: Map<string, DeliveryResult[]> | null = null;

  constructor(options?: MatterBoardStoreOptions) {
    const resolvedOptions = isObjectRecord(options) ? (options as MatterBoardStoreOptions) : undefined;
    this.persistToDisk = resolvedOptions?.persist ?? true;
    const explicitFilePath =
      typeof resolvedOptions?.filePath === "string" && resolvedOptions.filePath.trim()
        ? resolvedOptions.filePath.trim()
        : null;
    this.filePath = explicitFilePath ?? stateFilePath();
    this.legacyCompanionFilePath = explicitFilePath ? null : legacyCompanionStateFilePath();
    this.legacyFilePath = explicitFilePath ? null : legacyStateFilePath();
    this.now = resolvedOptions?.now ?? (() => Date.now());
    this.flushDelayMs = normalizeNonNegativeMs(
      resolvedOptions?.flushDelayMs,
      DEFAULT_FLUSH_DELAY_MS,
    );
    this.pruneThrottleMs = normalizeNonNegativeMs(
      resolvedOptions?.pruneThrottleMs,
      DEFAULT_PRUNE_THROTTLE_MS,
    );
    this.maxArchivedMatters = Math.max(
      0,
      resolvedOptions?.maxArchivedMatters ?? DEFAULT_MAX_ARCHIVED_MATTERS,
    );
    this.archivedMatterTtlMs = Math.max(
      0,
      resolvedOptions?.archivedMatterTtlMs ?? DEFAULT_ARCHIVED_MATTER_TTL_MS,
    );
    this.maxPersistedRuntime = Math.max(
      0,
      resolvedOptions?.maxPersistedRuntime ?? DEFAULT_MAX_PERSISTED_RUNTIME,
    );
    this.maxPersistedSessionMeta = Math.max(
      0,
      resolvedOptions?.maxPersistedSessionMeta ?? DEFAULT_MAX_PERSISTED_SESSION_META,
    );
    this.maxPersistedAgentLinks = Math.max(
      0,
      resolvedOptions?.maxPersistedAgentLinks ?? DEFAULT_MAX_PERSISTED_AGENT_LINKS,
    );
    this.orphanEntryTtlMs = Math.max(
      0,
      resolvedOptions?.orphanEntryTtlMs ?? DEFAULT_ORPHAN_ENTRY_TTL_MS,
    );
    if (!this.persistToDisk) {
      this.loaded = true;
    }
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  isPersistenceEnabled(): boolean {
    return this.persistToDisk;
  }

  getFilePath(): string {
    return this.filePath;
  }

  getPersistenceStats(): MatterBoardStorePersistenceStats {
    return {
      flushCount: this.flushCount,
      pruneCount: this.pruneCount,
      softWatermarkGcCount: this.softWatermarkGcCount,
      lastPruneAtMs: this.lastPruneAtMs,
      flushDelayMs: this.flushDelayMs,
      pruneThrottleMs: this.pruneThrottleMs,
      observedCardStatusCacheSize: this.observedCardStatusCache.size,
    };
  }

  private invalidateBatchIndexes(): void {
    this.batchesByMatterId = null;
    this.unscopedBatchesByAgentId = null;
    this.runningBatchesByAgentId = null;
  }

  private invalidateResultIndexes(): void {
    this.resultsByMatterId = null;
    this.unscopedResultsByAgentId = null;
  }

  private invalidateCollectionIndexes(): void {
    this.invalidateBatchIndexes();
    this.invalidateResultIndexes();
  }

  private ensureBatchIndexes(): void {
    if (this.batchesByMatterId && this.unscopedBatchesByAgentId && this.runningBatchesByAgentId) {
      return;
    }
    const byMatter = new Map<string, ExecutionBatch[]>();
    const unscopedByAgent = new Map<string, ExecutionBatch[]>();
    const runningByAgent = new Map<string, ExecutionBatch[]>();
    const pushToMap = (map: Map<string, ExecutionBatch[]>, key: string, batch: ExecutionBatch) => {
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
      }
      list.push(batch);
    };
    for (const batch of Object.values(this.data.batches)) {
      if (batch.matterId) {
        pushToMap(byMatter, batch.matterId, batch);
      } else {
        pushToMap(unscopedByAgent, batch.parentAgentId, batch);
        for (const agentId of batch.agentIds) {
          if (agentId !== batch.parentAgentId) {
            pushToMap(unscopedByAgent, agentId, batch);
          }
        }
      }
      if (batch.status === "running") {
        for (const agentId of batch.agentIds) {
          pushToMap(runningByAgent, agentId, batch);
        }
      }
    }
    this.batchesByMatterId = byMatter;
    this.unscopedBatchesByAgentId = unscopedByAgent;
    this.runningBatchesByAgentId = runningByAgent;
  }

  private ensureResultIndexes(): void {
    if (this.resultsByMatterId && this.unscopedResultsByAgentId) {
      return;
    }
    const byMatter = new Map<string, DeliveryResult[]>();
    const unscopedByAgent = new Map<string, DeliveryResult[]>();
    const pushToMap = (map: Map<string, DeliveryResult[]>, key: string, result: DeliveryResult) => {
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
      }
      list.push(result);
    };
    for (const result of Object.values(this.data.results)) {
      if (result.matterId) {
        pushToMap(byMatter, result.matterId, result);
      } else {
        pushToMap(unscopedByAgent, result.agentId, result);
      }
    }
    this.resultsByMatterId = byMatter;
    this.unscopedResultsByAgentId = unscopedByAgent;
  }

  healPersistedState(options?: {
    readonly archivedAgentIds?: ReadonlySet<string>;
    readonly observedUpdatedAtById?: ReadonlyMap<string, string>;
  }): boolean {
    const archivedSet = options?.archivedAgentIds
      ? new Set<string>([...this.archivedAgentIds, ...options.archivedAgentIds])
      : this.archivedAgentIds;
    const healed = healPersistedData(this.data, {
      archivedAgentIds: archivedSet,
      observedUpdatedAtById: options?.observedUpdatedAtById,
    });
    if (healed) {
      this.invalidateCollectionIndexes();
      this.resolutionTokenCache.clear();
      this.markDirty();
      this.scheduleSave();
    }
    return healed;
  }

  reconcileObservedAgents(
    agents: readonly {
      readonly id: string;
      readonly archivedAt?: string | null;
      readonly updatedAt?: string | null;
      readonly labels?: Readonly<Record<string, string>> | null;
    }[],
  ): boolean {
    const observedUpdatedAtById = new Map<string, string>();
    const observedAgentIds = new Set<string>();
    const affectedMatterIds = new Set<string>();
    for (const agent of agents) {
      if (!agent?.id) continue;
      observedAgentIds.add(agent.id);
      if (agent.archivedAt) this.archivedAgentIds.add(agent.id);
      else this.archivedAgentIds.delete(agent.id);
      if (typeof agent.updatedAt === "string" && agent.updatedAt.trim()) {
        observedUpdatedAtById.set(agent.id, agent.updatedAt.trim());
      }
      const linkedMatterId = this.resolveMatterIdForAgent(agent.id);
      if (linkedMatterId) affectedMatterIds.add(linkedMatterId);
      const labelMatterId =
        typeof agent.labels?.[MATTER_ID_LABEL] === "string" ? agent.labels[MATTER_ID_LABEL].trim() : "";
      if (labelMatterId) affectedMatterIds.add(labelMatterId);
    }

    let changed = false;
    let batchChanged = false;

    if (this.archivedAgentIds.size > 0 && affectedMatterIds.size > 0) {
      for (const matterId of affectedMatterIds) {
        const record = this.data.matters[matterId];
        if (!record || record.archived !== false) continue;
        const rawExecutors = record.executorIds ?? [];
        const hasFakeMatterToken = isFakeMatterIdPlaceholder(matterId, matterId, this.data);
        const realExecutors = rawExecutors.filter(
          (id) => !isFakeMatterIdPlaceholder(id, matterId, this.data),
        );
        const treatMatterIdAsPlaceholder =
          hasFakeMatterToken &&
          (realExecutors.length > 0 ||
            matterId.startsWith("mtr_") ||
            (record.agentId === matterId && record.leadAgentId === null && rawExecutors.length === 0));
        const memberIds =
          realExecutors.length > 0
            ? realExecutors
            : record.agentId && !treatMatterIdAsPlaceholder
              ? [record.agentId]
              : [];
        if (memberIds.length > 0 && memberIds.every((id) => this.archivedAgentIds.has(id))) {
          const nowIso = new Date(this.now()).toISOString();
          record.archived = true;
          record.archivedAt = record.archivedAt ?? nowIso;
          record.completedAt = record.completedAt ?? record.archivedAt;
          record.hidden = false;
          record.needsUser = false;
          record.needsUserReason = null;
          record.recommendation = null;
          record.lastCardStatus = "done";
          record.statusChangedAt = record.statusChangedAt ?? record.archivedAt;
          record.updatedAt = nowIso;
          changed = true;
        }
      }
    }

    const candidateRunningBatches = new Set<ExecutionBatch>();
    if (affectedMatterIds.size > 0 || observedAgentIds.size > 0) {
      this.ensureBatchIndexes();
      for (const matterId of affectedMatterIds) {
        for (const batch of this.batchesByMatterId?.get(matterId) ?? []) {
          if (batch.status === "running") candidateRunningBatches.add(batch);
        }
      }
      for (const agentId of observedAgentIds) {
        for (const batch of this.runningBatchesByAgentId?.get(agentId) ?? []) {
          if (batch.status === "running") candidateRunningBatches.add(batch);
        }
      }
    }
    if (candidateRunningBatches.size > 0) {
      this.ensureResultIndexes();
      for (const batch of candidateRunningBatches) {
        const settled = trySettleStuckRunningBatch(batch, this.data, {
          archivedAgentIds: this.archivedAgentIds,
          observedUpdatedAtById,
          getMemberResults: (memberId) => {
            const scoped = batch.matterId ? this.resultsByMatterId?.get(batch.matterId) : undefined;
            const unscoped = this.unscopedResultsByAgentId?.get(memberId);
            if (scoped && unscoped) return [...scoped, ...unscoped];
            return scoped ?? unscoped;
          },
        });
        if (settled) {
          changed = true;
          batchChanged = true;
        }
      }
    }

    if (batchChanged) {
      this.invalidateBatchIndexes();
    }
    if (changed) {
      this.resolutionTokenCache.clear();
      this.markDirty();
      this.scheduleSave();
    }
    return changed;
  }

  hasDeliveryResult(resultId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.data.results, resultId);
  }

  getDeliveryResult(resultId: string): DeliveryResult | undefined {
    return this.data.results[resultId];
  }

  getExecutionBatch(batchId: string): ExecutionBatch | undefined {
    return this.data.batches[batchId];
  }

  dispose(): void {
    this.disposed = true;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.invalidateCollectionIndexes();
    this.resolutionTokenCache.clear();
    this.observedCardStatusCache.clear();
  }

  private markDirty(): void {
    this.dirty = true;
    this.writeRevision += 1;
  }

  private shouldRunRoutinePrune(nowMs: number): boolean {
    if (this.lastPruneAtMs === null) return true;
    if (this.pruneThrottleMs <= 0) return true;
    if (nowMs < this.lastPruneAtMs) return true;
    return nowMs - this.lastPruneAtMs >= this.pruneThrottleMs;
  }

  private countArchivedMatters(): number {
    let archivedCount = 0;
    for (const record of Object.values(this.data.matters)) {
      if (record.archived === true) {
        archivedCount += 1;
      }
    }
    return archivedCount;
  }

  private pruneExpiredObservedCardStatuses(nowMs: number): void {
    for (const [key, entry] of this.observedCardStatusCache.entries()) {
      if (
        Object.prototype.hasOwnProperty.call(this.data.matters, key) ||
        Object.prototype.hasOwnProperty.call(this.data.agentMatterLinks, key) ||
        nowMs - entry.observedAtMs > OBSERVED_CARD_STATUS_TTL_MS
      ) {
        this.observedCardStatusCache.delete(key);
      }
    }
  }

  private pruneObservedCardStatusesForPersistedMatters(): void {
    for (const key of this.observedCardStatusCache.keys()) {
      if (
        Object.prototype.hasOwnProperty.call(this.data.matters, key) ||
        Object.prototype.hasOwnProperty.call(this.data.agentMatterLinks, key)
      ) {
        this.observedCardStatusCache.delete(key);
      }
    }
  }

  private setObservedCardStatusBaseline(
    key: string,
    baseline: ObservedCardStatusBaseline,
  ): void {
    if (this.observedCardStatusCache.has(key)) {
      this.observedCardStatusCache.delete(key);
    } else if (this.observedCardStatusCache.size >= MAX_OBSERVED_CARD_STATUS_ENTRIES) {
      this.pruneExpiredObservedCardStatuses(baseline.observedAtMs);
      while (this.observedCardStatusCache.size >= MAX_OBSERVED_CARD_STATUS_ENTRIES) {
        const oldestKey = this.observedCardStatusCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.observedCardStatusCache.delete(oldestKey);
      }
    }
    this.observedCardStatusCache.set(key, baseline);
  }

  private consumeObservedCardStatusBaseline(
    matterKey: string,
    agentIds: readonly string[],
    allowAgentFallback: boolean,
  ): ObservedCardStatusBaseline | undefined {
    const nowMs = this.now();
    let matched: ObservedCardStatusBaseline | undefined;
    const keys = [matterKey, ...agentIds];
    for (const key of keys) {
      if (!key) continue;
      const entry = this.observedCardStatusCache.get(key);
      if (entry) {
        this.observedCardStatusCache.delete(key);
        const canInherit = allowAgentFallback || key === matterKey;
        if (
          canInherit &&
          !matched &&
          nowMs - entry.observedAtMs <= OBSERVED_CARD_STATUS_TTL_MS
        ) {
          matched = entry;
        }
      }
    }
    return matched;
  }

  private pruneData(nowMs: number): MatterBoardStoreGcStats {
    let prunedMatters = 0;
    let prunedRuntime = 0;
    let prunedSessionMeta = 0;
    let prunedLinks = 0;

    // 1. Prune only archived matters past TTL or exceeding maxArchivedMatters.
    //    Unarchived / active matters are never deleted.
    const survivingArchived: Array<{ key: string; ts: number }> = [];
    for (const [key, record] of Object.entries(this.data.matters)) {
      if (record.archived !== true) continue;
      const ts = parseTimestampMs(record.archivedAt) || parseTimestampMs(record.updatedAt);
      if (this.archivedMatterTtlMs > 0 && ts > 0 && nowMs - ts > this.archivedMatterTtlMs) {
        delete this.data.matters[key];
        this.archivedAgentIds.delete(record.agentId);
        for (const execId of record.executorIds ?? []) {
          this.archivedAgentIds.delete(execId);
        }
        prunedMatters += 1;
      } else {
        survivingArchived.push({ key, ts });
      }
    }
    if (survivingArchived.length > this.maxArchivedMatters) {
      survivingArchived.sort((left, right) => {
        if (left.ts !== right.ts) return left.ts - right.ts;
        return left.key.localeCompare(right.key);
      });
      const overflowCount = survivingArchived.length - this.maxArchivedMatters;
      for (let index = 0; index < overflowCount; index += 1) {
        const victim = survivingArchived[index];
        const record = this.data.matters[victim.key];
        delete this.data.matters[victim.key];
        if (record) {
          this.archivedAgentIds.delete(record.agentId);
          for (const execId of record.executorIds ?? []) {
            this.archivedAgentIds.delete(execId);
          }
        }
        prunedMatters += 1;
      }
    }

    // 2. Enforce caps on batches & results (e.g. after external merge or load).
    const batchKeys = Object.keys(this.data.batches);
    if (batchKeys.length > MAX_PERSISTED_BATCHES) {
      batchKeys.sort((left, right) => {
        const batchLeft = this.data.batches[left];
        const batchRight = this.data.batches[right];
        const timeLeft = parseTimestampMs(batchLeft.endedAt ?? batchLeft.startedAt);
        const timeRight = parseTimestampMs(batchRight.endedAt ?? batchRight.startedAt);
        return timeRight - timeLeft;
      });
      for (const staleKey of batchKeys.slice(MAX_PERSISTED_BATCHES)) {
        delete this.data.batches[staleKey];
      }
      this.invalidateBatchIndexes();
    }
    const resultKeys = Object.keys(this.data.results);
    if (resultKeys.length > MAX_PERSISTED_RESULTS) {
      resultKeys.sort((left, right) => {
        const timeLeft = parseTimestampMs(this.data.results[left].finishedAt);
        const timeRight = parseTimestampMs(this.data.results[right].finishedAt);
        return timeRight - timeLeft;
      });
      for (const staleKey of resultKeys.slice(MAX_PERSISTED_RESULTS)) {
        delete this.data.results[staleKey];
      }
      this.invalidateResultIndexes();
    }

    // 3. Collect protected & referenced agent sets from surviving matters/batches/results.
    const unarchivedMatterAgentIds = new Set<string>();
    const existingMatterAgentIds = new Set<string>();
    for (const [key, record] of Object.entries(this.data.matters)) {
      const ids = [key, record.matterId, record.agentId, record.leadAgentId, ...(record.executorIds ?? [])];
      for (const id of ids) {
        if (!id) continue;
        existingMatterAgentIds.add(id);
        if (record.archived !== true) {
          unarchivedMatterAgentIds.add(id);
        }
      }
    }

    // 4. Prune dangling agentMatterLinks pointing to removed/non-existent matters, then enforce cap.
    for (const [agentId, matterId] of Object.entries(this.data.agentMatterLinks)) {
      if (!Object.prototype.hasOwnProperty.call(this.data.matters, matterId)) {
        delete this.data.agentMatterLinks[agentId];
        prunedLinks += 1;
      } else if (this.data.matters[matterId].archived !== true) {
        unarchivedMatterAgentIds.add(agentId);
      }
    }
    const linkKeys = Object.keys(this.data.agentMatterLinks);
    if (linkKeys.length > this.maxPersistedAgentLinks) {
      const linkCandidates = linkKeys
        .filter((agentId) => !unarchivedMatterAgentIds.has(agentId))
        .map((agentId) => {
          const matter = this.data.matters[this.data.agentMatterLinks[agentId]];
          const ts = matter ? parseTimestampMs(matter.archivedAt) || parseTimestampMs(matter.updatedAt) : 0;
          const isNonMember = !existingMatterAgentIds.has(agentId);
          return { agentId, isNonMember, ts };
        })
        .sort((left, right) => {
          if (left.isNonMember !== right.isNonMember) return left.isNonMember ? -1 : 1;
          if (left.ts !== right.ts) return left.ts - right.ts;
          return left.agentId.localeCompare(right.agentId);
        });
      let overflow = linkKeys.length - this.maxPersistedAgentLinks;
      for (const candidate of linkCandidates) {
        if (overflow <= 0) break;
        delete this.data.agentMatterLinks[candidate.agentId];
        prunedLinks += 1;
        overflow -= 1;
      }
    }

    const referencedAgentIds = new Set<string>(existingMatterAgentIds);
    for (const agentId of Object.keys(this.data.agentMatterLinks)) {
      referencedAgentIds.add(agentId);
    }
    for (const batch of Object.values(this.data.batches)) {
      referencedAgentIds.add(batch.parentAgentId);
      for (const agentId of batch.agentIds) referencedAgentIds.add(agentId);
    }
    for (const result of Object.values(this.data.results)) {
      referencedAgentIds.add(result.agentId);
    }

    // 5. Prune orphan/historical runtime entries while strictly protecting active & unarchived agents.
    const protectedRuntimeIds = new Set<string>(unarchivedMatterAgentIds);
    for (const [agentId, rec] of Object.entries(this.data.runtime)) {
      const isRunningTurn = isRuntimeActivelyRunning(rec);
      const hasPendingPermissions = Object.keys(rec.pendingPermissions).length > 0;
      const hasUndeliveredBatch = Boolean(rec.batchId && !rec.batchDelivered);
      if (isRunningTurn || hasPendingPermissions || hasUndeliveredBatch) {
        protectedRuntimeIds.add(agentId);
      }
    }
    for (const [agentId, rec] of Object.entries(this.data.runtime)) {
      if (protectedRuntimeIds.has(agentId) || referencedAgentIds.has(agentId)) continue;
      const ts = parseTimestampMs(rec.updatedAt);
      if (this.orphanEntryTtlMs > 0 && ts > 0 && nowMs - ts > this.orphanEntryTtlMs) {
        delete this.data.runtime[agentId];
        this.runtimeUpdatedSeqByAgent.delete(agentId);
        prunedRuntime += 1;
      }
    }
    const runtimeKeys = Object.keys(this.data.runtime);
    if (runtimeKeys.length > this.maxPersistedRuntime) {
      const candidates = runtimeKeys
        .filter((agentId) => !protectedRuntimeIds.has(agentId))
        .map((agentId) => ({
          agentId,
          isOrphan: !referencedAgentIds.has(agentId),
          ts: parseTimestampMs(this.data.runtime[agentId].updatedAt),
        }))
        .sort((left, right) => {
          if (left.isOrphan !== right.isOrphan) return left.isOrphan ? -1 : 1;
          if (left.ts !== right.ts) return left.ts - right.ts;
          return left.agentId.localeCompare(right.agentId);
        });
      let overflow = runtimeKeys.length - this.maxPersistedRuntime;
      for (const candidate of candidates) {
        if (overflow <= 0) break;
        delete this.data.runtime[candidate.agentId];
        this.runtimeUpdatedSeqByAgent.delete(candidate.agentId);
        prunedRuntime += 1;
        overflow -= 1;
      }
    }

    // 6. Prune orphan/historical sessionMeta entries while protecting active, unarchived & parent/root agents.
    const protectedMetaIds = new Set<string>(protectedRuntimeIds);
    for (const prefs of Object.values(this.data.workspaces)) {
      if (prefs.selectedRootAgentId) protectedMetaIds.add(prefs.selectedRootAgentId);
    }
    const metaQueue = [...protectedMetaIds];
    while (metaQueue.length > 0) {
      const currentId = metaQueue.pop()!;
      const labels = this.data.sessionMeta[currentId]?.labels;
      if (!labels) continue;
      for (const labelKey of ["matter.parent_lead_id", "matter.root_agent_id", "paseo.parent-agent-id"]) {
        const parentId = labels[labelKey]?.trim();
        if (parentId && !protectedMetaIds.has(parentId)) {
          protectedMetaIds.add(parentId);
          metaQueue.push(parentId);
        }
      }
    }
    for (const [agentId, rec] of Object.entries(this.data.sessionMeta)) {
      if (protectedMetaIds.has(agentId) || referencedAgentIds.has(agentId)) continue;
      const ts = parseTimestampMs(rec.updatedAt);
      if (this.orphanEntryTtlMs > 0 && ts > 0 && nowMs - ts > this.orphanEntryTtlMs) {
        delete this.data.sessionMeta[agentId];
        prunedSessionMeta += 1;
      }
    }
    const sessionMetaKeys = Object.keys(this.data.sessionMeta);
    if (sessionMetaKeys.length > this.maxPersistedSessionMeta) {
      const candidates = sessionMetaKeys
        .filter((agentId) => !protectedMetaIds.has(agentId))
        .map((agentId) => ({
          agentId,
          isOrphan: !referencedAgentIds.has(agentId),
          ts: parseTimestampMs(this.data.sessionMeta[agentId].updatedAt),
        }))
        .sort((left, right) => {
          if (left.isOrphan !== right.isOrphan) return left.isOrphan ? -1 : 1;
          if (left.ts !== right.ts) return left.ts - right.ts;
          return left.agentId.localeCompare(right.agentId);
        });
      let overflow = sessionMetaKeys.length - this.maxPersistedSessionMeta;
      for (const candidate of candidates) {
        if (overflow <= 0) break;
        delete this.data.sessionMeta[candidate.agentId];
        prunedSessionMeta += 1;
        overflow -= 1;
      }
    }

    if (prunedMatters > 0 || prunedRuntime > 0) {
      this.resolutionTokenCache.clear();
    }
    this.pruneExpiredObservedCardStatuses(nowMs);
    this.lastPruneAtMs = nowMs;
    this.pruneCount += 1;

    return { prunedMatters, prunedRuntime, prunedSessionMeta, prunedLinks };
  }

  pruneHistory(nowMs?: number): MatterBoardStoreGcStats {
    const stats = this.pruneData(nowMs ?? this.now());
    if (
      stats.prunedMatters > 0 ||
      stats.prunedRuntime > 0 ||
      stats.prunedSessionMeta > 0 ||
      stats.prunedLinks > 0
    ) {
      this.markDirty();
      this.scheduleSave();
    }
    return stats;
  }

  private maybeRunSoftWatermarkGc(count: number, cap: number): void {
    const threshold = cap + Math.min(32, Math.max(1, Math.floor(cap / 10)));
    if (count > threshold) {
      this.softWatermarkGcCount += 1;
      this.pruneData(this.now());
    }
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.readFromDisk().then((healed) => {
      this.loaded = true;
      if (healed) {
        this.markDirty();
        this.scheduleSave();
      } else {
        this.dirty = false;
      }
    }).finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async readFromDisk(): Promise<boolean> {
    if (!this.persistToDisk) return false;
    const candidates = [
      this.filePath,
      ...(this.legacyCompanionFilePath ? [this.legacyCompanionFilePath] : []),
      ...(this.legacyFilePath ? [this.legacyFilePath] : []),
    ];
    let source = this.filePath;
    try {
      let content: string | null = null;
      for (source of candidates) {
        content = await readTextFileIfPresent(source);
        if (content !== null) break;
      }
      this.diskFingerprint =
        source === this.filePath && content !== null
          ? await statFileFingerprintIfPresent(this.filePath)
          : null;
      if (content === null) {
        this.data = {
          version: 2,
          matters: {},
          agentMatterLinks: {},
          batches: {},
          results: {},
          workspaces: {},
          runtime: {},
          sessionMeta: {},
        };
        this.invalidateCollectionIndexes();
        this.observedCardStatusCache.clear();
        return false;
      }
      this.data = parsePersistedDataFile(content);
      const healed = healPersistedData(this.data, { archivedAgentIds: this.archivedAgentIds });
      this.pruneData(this.now());
      this.invalidateCollectionIndexes();
      this.observedCardStatusCache.clear();
      return healed;
    } catch (error) {
      console.error("[matter-board] state unreadable, writes blocked:", source, error);
      throw error;
    }
  }

  private scheduleSave(): void {
    if (!this.persistToDisk || this.disposed || !this.loaded) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flushSave();
    }, this.flushDelayMs);
  }

  async flushSave(): Promise<void> {
    if (!this.persistToDisk || !this.loaded || !this.dirty) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.writeChain = this.writeChain
      .then(async () => {
        while (this.dirty) {
          let mergedExternal = false;
          const target = this.filePath;
          const currentFingerprint = await statFileFingerprintIfPresent(target);
          if (!sameFileStatFingerprint(currentFingerprint, this.diskFingerprint)) {
            if (currentFingerprint !== null) {
              const currentDisk = await readTextFileIfPresent(target);
              if (currentDisk !== null) {
                let remoteData: PersistedDataFile;
                try {
                  remoteData = parsePersistedDataFile(currentDisk);
                } catch (parseError) {
                  throw new Error(
                    `Board state changed externally and is unreadable, refusing overwrite: ${target} (${
                      parseError instanceof Error ? parseError.message : String(parseError)
                    })`,
                  );
                }
                const prevRuntimeFingerprints = new Map<string, string>();
                for (const [runtimeAgentId, runtimeRec] of Object.entries(this.data.runtime)) {
                  prevRuntimeFingerprints.set(
                    runtimeAgentId,
                    this.runtimeAttentionFingerprint(runtimeRec),
                  );
                }
                this.data = mergePersistedData(remoteData, this.data);
                healPersistedData(this.data, { archivedAgentIds: this.archivedAgentIds });
                for (const [runtimeAgentId, runtimeRec] of Object.entries(this.data.runtime)) {
                  if (
                    prevRuntimeFingerprints.get(runtimeAgentId) !==
                    this.runtimeAttentionFingerprint(runtimeRec)
                  ) {
                    this.bumpRuntimeSeq(runtimeAgentId);
                  }
                }
                this.pruneObservedCardStatusesForPersistedMatters();
                this.resolutionTokenCache.clear();
                this.invalidateCollectionIndexes();
                this.diskFingerprint = currentFingerprint;
                mergedExternal = true;
              } else {
                this.diskFingerprint = null;
              }
            } else {
              this.diskFingerprint = null;
            }
          }
          const flushNowMs = this.now();
          if (mergedExternal || this.shouldRunRoutinePrune(flushNowMs)) {
            this.pruneData(flushNowMs);
          }
          const snapRevision = this.writeRevision;
          const snapshot = JSON.stringify(this.data);
          await atomicWriteTextFile(target, snapshot);
          this.flushCount += 1;
          this.diskFingerprint = await statFileFingerprintIfPresent(target);
          if (this.writeRevision === snapRevision) {
            this.dirty = false;
          }
        }
      })
      .catch((error) => {
        console.error("[matter-board] failed to persist state:", error);
      });
    return this.writeChain;
  }

  resolveMatterIdForAgent(agentId: string): string | null {
    const linked = this.data.agentMatterLinks[agentId];
    if (linked) return linked;
    const direct = this.data.matters[agentId];
    return direct ? direct.matterId ?? agentId : null;
  }

  getMatterById(matterId: string): PersistedMatterRecord | undefined {
    return this.data.matters[matterId];
  }

  getMatter(idOrAgentId: string): PersistedMatterRecord | undefined {
    const direct = this.data.matters[idOrAgentId];
    if (direct) return direct;
    const linked = this.data.agentMatterLinks[idOrAgentId];
    return linked ? this.data.matters[linked] : undefined;
  }

  linkAgentToMatter(
    agentId: string,
    matterId: string,
    workspaceId: string | null,
    options?: { leadAgentId?: string | null; title?: string | null },
  ): PersistedMatterRecord {
    const canonicalMatterId = matterId.trim() || agentId;
    const prev = this.data.matters[canonicalMatterId];
    const prevIsPlaceholder =
      Boolean(prev) &&
      prev.agentId === canonicalMatterId &&
      canonicalMatterId !== agentId &&
      prev.leadAgentId === null &&
      (prev.executorIds?.length ?? 0) === 0;
    const baseExecutorIds = prevIsPlaceholder ? [] : (prev?.executorIds ?? []);
    const executorIds = normalizeManualOrder([...baseExecutorIds, agentId]);
    const nextAgentId = !prev || prevIsPlaceholder ? agentId : prev.agentId;
    const existingLead =
      prev?.leadAgentId && !isWorkerSessionMeta(this.data.sessionMeta[prev.leadAgentId])
        ? prev.leadAgentId
        : null;
    const isConfirmedLead = this.data.sessionMeta[agentId]?.role === "lead";
    const nextLeadAgentId = existingLead
      ? existingLead
      : options?.leadAgentId !== undefined
        ? options.leadAgentId
        : isConfirmedLead
          ? agentId
          : null;
    const prevLink = this.data.agentMatterLinks[agentId];
    this.data.agentMatterLinks[agentId] = canonicalMatterId;
    this.archivedAgentIds.delete(agentId);

    if (
      prev &&
      !prevIsPlaceholder &&
      prevLink === canonicalMatterId &&
      prev.agentId === nextAgentId &&
      (prev.executorIds?.length ?? 0) === executorIds.length &&
      (!options?.title || prev.title === options.title) &&
      (prev.leadAgentId ?? null) === (nextLeadAgentId ?? null) &&
      (!workspaceId || prev.workspaceId === workspaceId)
    ) {
      return prev;
    }

    return this.upsertMatter(canonicalMatterId, {
      matterId: canonicalMatterId,
      agentId: nextAgentId,
      leadAgentId: nextLeadAgentId,
      workspaceId: prev?.workspaceId ?? workspaceId,
      ...(options?.title && !prev?.title ? { title: options.title } : {}),
      executorIds,
    });
  }

  upsertMatter(
    idOrAgentId: string,
    patch: Partial<Omit<PersistedMatterRecord, "agentId" | "updatedAt">> & { agentId?: string },
  ): PersistedMatterRecord {
    const now = new Date().toISOString();
    const matterKey =
      patch.matterId?.trim() ||
      this.resolveMatterIdForAgent(idOrAgentId) ||
      idOrAgentId;
    const prev = this.data.matters[matterKey];
    const isMatterPlaceholder =
      !prev &&
      !patch.agentId?.trim() &&
      Boolean(patch.matterId?.trim()) &&
      idOrAgentId === matterKey &&
      !(patch.executorIds && patch.executorIds.length > 0);
    const prevIsPlaceholder =
      Boolean(prev) &&
      prev.agentId === matterKey &&
      prev.leadAgentId === null &&
      (prev.executorIds?.length ?? 0) === 0;
    const rawCandidateExecutors = isMatterPlaceholder
      ? []
      : normalizeManualOrder([
          ...(prevIsPlaceholder ? [] : (prev?.executorIds ?? [])),
          ...(patch.executorIds ?? []),
          ...(patch.agentId?.trim() ? [patch.agentId.trim()] : []),
          ...(prev && !prevIsPlaceholder && prev.agentId ? [prev.agentId] : []),
          ...(idOrAgentId !== matterKey ? [idOrAgentId] : []),
        ]);
    const nonMatterCandidates = rawCandidateExecutors.filter((id) => id !== matterKey);
    const stripFakeMatterKey =
      isMatterPlaceholder ||
      (nonMatterCandidates.length > 0 && isFakeMatterIdPlaceholder(matterKey, matterKey, this.data));
    const executorIds = isMatterPlaceholder
      ? []
      : stripFakeMatterKey
        ? nonMatterCandidates
        : rawCandidateExecutors.length > 0
          ? rawCandidateExecutors
          : [idOrAgentId];
    const candidatePrimary =
      patch.agentId?.trim() ||
      (prevIsPlaceholder && idOrAgentId !== matterKey ? idOrAgentId : prev?.agentId) ||
      idOrAgentId;
    const primaryAgentId =
      !isMatterPlaceholder && stripFakeMatterKey && candidatePrimary === matterKey
        ? executorIds[0] ?? candidatePrimary
        : candidatePrimary;
    const observedBaseline = this.consumeObservedCardStatusBaseline(
      matterKey,
      [idOrAgentId, primaryAgentId, ...executorIds],
      !prev,
    );
    const nextReportedStatus: MatterReportStatus | null =
      patch.reportedStatus !== undefined ? patch.reportedStatus : prev?.reportedStatus ?? null;
    const nextStatusReportedAt: string | null =
      patch.statusReportedAt !== undefined
        ? patch.statusReportedAt
        : patch.reportedStatus !== undefined
          ? patch.reportedStatus === null
            ? null
            : (patch.reportedAt ?? now)
          : prev?.statusReportedAt ?? null;
    // An explicit new decision supersedes a previous acknowledgement even
    // when both timestamps are identical. Ordinary edits retain the ack.
    const raisedAttention = patch.reportedAt != null &&
      (patch.needsUser === true || patch.reportedStatus === "waiting_user" || patch.reportedStatus === "blocked");

    let completedAt: string | null;
    if (patch.completedAt !== undefined) {
      completedAt = patch.completedAt;
    } else if (nextReportedStatus === "done") {
      completedAt = prev?.completedAt ?? observedBaseline?.completedAt ?? now;
    } else if (patch.reportedStatus !== undefined && patch.reportedStatus !== null) {
      completedAt = null;
    } else {
      completedAt = prev?.completedAt ?? observedBaseline?.completedAt ?? null;
    }

    let archived: boolean;
    let archivedAt: string | null;
    let hidden: boolean = patch.hidden !== undefined ? patch.hidden : prev?.hidden ?? false;

    if (patch.archived === true) {
      archived = true;
      archivedAt = patch.archivedAt ?? prev?.archivedAt ?? now;
      hidden = false;
    } else if (patch.archived === false) {
      archived = false;
      archivedAt = null;
      hidden = false;
    } else if (
      patch.reportedStatus !== undefined &&
      patch.reportedStatus !== null &&
      patch.reportedStatus !== "done"
    ) {
      // Reactivating a matter into a non-done status automatically unarchives it unless archived: true was explicitly passed.
      archived = false;
      archivedAt = null;
    } else {
      archived = prev?.archived ?? false;
      archivedAt = archived
        ? patch.archivedAt !== undefined
          ? patch.archivedAt
          : prev?.archivedAt ?? now
        : null;
    }

    const prevValidLead =
      prev?.leadAgentId &&
      !isWorkerSessionMeta(this.data.sessionMeta[prev.leadAgentId]) &&
      !(stripFakeMatterKey && prev.leadAgentId === matterKey)
        ? prev.leadAgentId
        : null;
    const requestedLead =
      patch.leadAgentId !== undefined
        ? patch.leadAgentId &&
          !isWorkerSessionMeta(this.data.sessionMeta[patch.leadAgentId]) &&
          !(stripFakeMatterKey && patch.leadAgentId === matterKey)
          ? patch.leadAgentId
          : null
        : undefined;
    const isConfirmedPrimaryLead =
      !isMatterPlaceholder && this.data.sessionMeta[primaryAgentId]?.role === "lead";
    const next: PersistedMatterRecord = {
      matterId: matterKey,
      agentId: primaryAgentId,
      leadAgentId:
        requestedLead !== undefined
          ? requestedLead
          : prev !== undefined
            ? prevValidLead
            : isConfirmedPrimaryLead
              ? primaryAgentId
              : null,
      executorIds,
      workspaceId: patch.workspaceId !== undefined ? patch.workspaceId : prev?.workspaceId ?? null,
      title: patch.title !== undefined ? patch.title : prev?.title ?? null,
      stage: patch.stage !== undefined ? patch.stage : prev?.stage ?? null,
      reportedAt: patch.reportedAt ?? prev?.reportedAt ?? null,
      statusReportedAt: nextStatusReportedAt,
      // Distinguish even identical reports that arrived in the same millisecond.
      reportRevision: (prev?.reportRevision ?? 0) + (patch.reportedAt != null ? 1 : 0),
      autoSummary: patch.summary !== undefined ? patch.autoSummary === true : prev?.autoSummary,
      summary: patch.summary !== undefined ? patch.summary : prev?.summary ?? null,
      progress:
        patch.progress !== undefined
          ? patch.progress === null
            ? null
            : Math.max(0, Math.min(100, Math.round(patch.progress)))
          : prev?.progress ?? null,
      reportedStatus: nextReportedStatus,
      needsUser: patch.needsUser !== undefined ? patch.needsUser : prev?.needsUser ?? false,
      needsUserReason:
        patch.needsUserReason !== undefined ? patch.needsUserReason : prev?.needsUserReason ?? null,
      recommendation:
        patch.recommendation !== undefined ? patch.recommendation : prev?.recommendation ?? null,
      attentionAckAt: patch.attentionAckAt !== undefined ? patch.attentionAckAt :
        raisedAttention ? null : prev?.attentionAckAt ?? null,
      hidden,
      archived,
      archivedAt,
      completedAt,
      lastCardStatus:
        patch.lastCardStatus !== undefined
          ? patch.lastCardStatus
          : prev?.lastCardStatus ?? observedBaseline?.lastCardStatus ?? null,
      statusChangedAt:
        patch.statusChangedAt !== undefined
          ? patch.statusChangedAt
          : prev?.statusChangedAt ?? observedBaseline?.statusChangedAt ?? null,
      updatedAt: now,
    };
    this.data.matters[matterKey] = next;
    if (!isMatterPlaceholder) {
      if (!(stripFakeMatterKey && primaryAgentId === matterKey)) {
        this.data.agentMatterLinks[primaryAgentId] = matterKey;
      }
      for (const executorId of executorIds) {
        this.data.agentMatterLinks[executorId] = matterKey;
      }
      if (stripFakeMatterKey && this.data.agentMatterLinks[matterKey] === matterKey) {
        delete this.data.agentMatterLinks[matterKey];
      }
    }
    if (archived) {
      this.maybeRunSoftWatermarkGc(this.countArchivedMatters(), this.maxArchivedMatters);
    }
    this.markDirty();
    this.scheduleSave();
    return next;
  }

  recordExecutionBatch(batch: ExecutionBatch): ExecutionBatch {
    const normalized: ExecutionBatch = {
      ...batch,
      agentIds: normalizeManualOrder(batch.agentIds),
    };
    this.data.batches[normalized.batchId] = normalized;
    const keys = Object.keys(this.data.batches);
    if (keys.length > MAX_PERSISTED_BATCHES) {
      const ordered = keys.sort((left, right) => {
        const batchLeft = this.data.batches[left];
        const batchRight = this.data.batches[right];
        const timeLeft = Date.parse(batchLeft.endedAt ?? batchLeft.startedAt ?? "") || 0;
        const timeRight = Date.parse(batchRight.endedAt ?? batchRight.startedAt ?? "") || 0;
        return timeRight - timeLeft;
      });
      for (const staleKey of ordered.slice(MAX_PERSISTED_BATCHES)) {
        delete this.data.batches[staleKey];
      }
    }
    this.invalidateBatchIndexes();
    this.markDirty();
    this.scheduleSave();
    return normalized;
  }

  getBatchesForMatter(matterId: string, fallbackAgentIds?: ReadonlySet<string>): ExecutionBatch[] {
    this.ensureBatchIndexes();
    const matches: ExecutionBatch[] = [];
    const seenBatchIds = new Set<string>();
    for (const batch of this.batchesByMatterId?.get(matterId) ?? []) {
      seenBatchIds.add(batch.batchId);
      matches.push(batch);
    }
    if (fallbackAgentIds && fallbackAgentIds.size > 0) {
      for (const agentId of fallbackAgentIds) {
        for (const batch of this.unscopedBatchesByAgentId?.get(agentId) ?? []) {
          if (seenBatchIds.has(batch.batchId)) continue;
          seenBatchIds.add(batch.batchId);
          matches.push(batch);
        }
      }
    }
    matches.sort((left, right) => {
      const timeLeft = Date.parse(left.startedAt ?? left.endedAt ?? "") || 0;
      const timeRight = Date.parse(right.startedAt ?? right.endedAt ?? "") || 0;
      if (timeLeft !== timeRight) return timeLeft - timeRight;
      return left.batchId.localeCompare(right.batchId);
    });
    return matches.map((batch, index) => ({
      ...batch,
      waveIndex: index + 1,
    }));
  }

  recordDeliveryResult(result: DeliveryResult): DeliveryResult {
    this.data.results[result.resultId] = { ...result };
    const keys = Object.keys(this.data.results);
    if (keys.length > MAX_PERSISTED_RESULTS) {
      const ordered = keys.sort((left, right) => {
        const timeLeft = Date.parse(this.data.results[left].finishedAt) || 0;
        const timeRight = Date.parse(this.data.results[right].finishedAt) || 0;
        return timeRight - timeLeft;
      });
      for (const staleKey of ordered.slice(MAX_PERSISTED_RESULTS)) {
        delete this.data.results[staleKey];
      }
    }
    this.invalidateResultIndexes();
    this.markDirty();
    this.scheduleSave();
    return this.data.results[result.resultId];
  }

  recordDeliverableAcceptance(input: {
    readonly matterId?: string | null;
    readonly agentId: string;
    readonly resultId?: string | null;
    readonly decision: AcceptanceDecision;
    readonly note?: string | null;
  }): DeliveryResult | null {
    const resolvedMatterId =
      (typeof input.matterId === "string" && input.matterId.trim() ? input.matterId.trim() : null) ??
      this.resolveMatterIdForAgent(input.agentId) ??
      input.agentId;

    let target: DeliveryResult | undefined;
    const requestedResultId =
      typeof input.resultId === "string" && input.resultId.trim() ? input.resultId.trim() : null;
    if (requestedResultId) {
      const candidate = this.data.results[requestedResultId];
      if (!candidate) return null;
      const candidateMatterId =
        candidate.matterId ?? this.resolveMatterIdForAgent(candidate.agentId) ?? null;
      const inScope =
        candidate.agentId === input.agentId ||
        candidateMatterId === resolvedMatterId ||
        (Boolean(input.matterId) && candidateMatterId === input.matterId);
      if (!inScope) return null;
      target = candidate;
    } else {
      const candidates = this.getResultsForMatter(resolvedMatterId, new Set([input.agentId]));
      const matchingAgent = candidates.filter((item) => item.agentId === input.agentId);
      target = (matchingAgent.length > 0 ? matchingAgent : candidates).at(-1);
      if (!target) return null;
    }

    const nowIso = new Date(this.now()).toISOString();
    const trimmedNote = typeof input.note === "string" && input.note.trim() ? input.note.trim() : null;
    const updated: DeliveryResult = {
      ...target,
      acceptanceDecision: input.decision,
      acceptanceNote: trimmedNote,
      acceptedAt: input.decision === "accepted" ? nowIso : null,
    };
    this.data.results[updated.resultId] = updated;
    this.invalidateResultIndexes();
    this.resolutionTokenCache.clear();
    this.markDirty();
    this.scheduleSave();
    return updated;
  }

  getResultsForMatter(matterId: string, fallbackAgentIds?: ReadonlySet<string>): DeliveryResult[] {
    this.ensureResultIndexes();
    const matches: DeliveryResult[] = [];
    const seenResultIds = new Set<string>();
    for (const result of this.resultsByMatterId?.get(matterId) ?? []) {
      seenResultIds.add(result.resultId);
      matches.push(result);
    }
    if (fallbackAgentIds && fallbackAgentIds.size > 0) {
      for (const agentId of fallbackAgentIds) {
        for (const result of this.unscopedResultsByAgentId?.get(agentId) ?? []) {
          if (seenResultIds.has(result.resultId)) continue;
          seenResultIds.add(result.resultId);
          matches.push(result);
        }
      }
    }
    matches.sort((left, right) => {
      const timeLeft = Date.parse(left.finishedAt) || 0;
      const timeRight = Date.parse(right.finishedAt) || 0;
      if (timeLeft !== timeRight) return timeLeft - timeRight;
      return left.resultId.localeCompare(right.resultId);
    });
    return matches;
  }

  getLatestDeliveryResultFinishedAtMs(agentId: string, maxTimestampMs?: number): number | null {
    let latestMs: number | null = null;
    for (const result of Object.values(this.data.results)) {
      if (result.agentId !== agentId) continue;
      const finishedMs = Date.parse(result.finishedAt);
      if (!Number.isFinite(finishedMs) || finishedMs <= 0) continue;
      if (
        typeof maxTimestampMs === "number" &&
        Number.isFinite(maxTimestampMs) &&
        finishedMs > maxTimestampMs
      ) {
        continue;
      }
      if (latestMs === null || finishedMs > latestMs) {
        latestMs = finishedMs;
      }
    }
    return latestMs;
  }

  private runtimeAttentionFingerprint(runtime: PersistedAgentRuntimeRecord | undefined): string {
    return JSON.stringify([
      runtime?.turnId,
      runtime?.turnStartedAt,
      runtime?.turnEndedAt,
      runtime?.lastErrorAt,
      runtime?.pendingPermissions,
    ]);
  }

  private bumpRuntimeSeq(agentId: string): void {
    this.runtimeSeq += 1;
    this.runtimeUpdatedSeqByAgent.set(agentId, this.runtimeSeq);
  }

  currentRuntimeSeq(): number {
    return this.runtimeSeq;
  }

  getRuntimeUpdatedSeq(agentId: string): number {
    return this.runtimeUpdatedSeqByAgent.get(agentId) ?? 0;
  }

  // Capture values, never a mutable runtime reference, before the tool refreshes the host.
  attentionVersion(agentId: string): string {
    const record = this.getMatter(agentId);
    const runtime = this.getRuntime(agentId);
    return JSON.stringify([
      record?.reportRevision, record?.reportedAt, record?.attentionAckAt, record?.reportedStatus,
      record?.needsUser, record?.needsUserReason, runtime?.turnId, runtime?.turnStartedAt,
      runtime?.turnEndedAt, runtime?.lastErrorAt, runtime?.pendingPermissions,
    ]);
  }

  getResolutionTokenCacheStats(): { hits: number; misses: number; size: number } {
    return {
      hits: this.resolutionTokenCacheHits,
      misses: this.resolutionTokenCacheMisses,
      size: this.resolutionTokenCache.size,
    };
  }

  resolutionToken(card: MatterCard): string {
    const record = this.getMatter(card.matterId) ?? this.getMatter(card.agentId);
    const turnId = card.turnId ?? null;
    const turnStartedAt = card.turnStartedAt ?? null;
    const turnEndedAt = card.turnEndedAt ?? null;
    const statusChangedAt = card.statusChangedAt ?? null;
    const reportedStatus = card.reportedStatus ?? null;
    const reportedAt = record?.reportedAt ?? null;
    const reportRevision = record?.reportRevision ?? 0;
    const attentionAckAt = record?.attentionAckAt ?? null;
    const attentionsJson = card.attentions.length === 0 ? "[]" : JSON.stringify(card.attentions);
    const cacheKey = `${card.workspaceId}\0${card.matterId}\0${card.agentId}`;

    const cached = this.resolutionTokenCache.get(cacheKey);
    if (
      cached &&
      cached.turnId === turnId &&
      cached.turnStartedAt === turnStartedAt &&
      cached.turnEndedAt === turnEndedAt &&
      cached.status === card.status &&
      cached.statusChangedAt === statusChangedAt &&
      cached.reportedStatus === reportedStatus &&
      cached.needsUser === card.needsUser &&
      cached.reportedAt === reportedAt &&
      cached.reportRevision === reportRevision &&
      cached.attentionAckAt === attentionAckAt &&
      cached.attentionsJson === attentionsJson
    ) {
      this.resolutionTokenCacheHits += 1;
      this.resolutionTokenCache.delete(cacheKey);
      this.resolutionTokenCache.set(cacheKey, cached);
      return cached.token;
    }

    this.resolutionTokenCacheMisses += 1;
    const token = createHash("sha256")
      .update(
        JSON.stringify([
          card.workspaceId, card.matterId, card.agentId, card.turnId, card.turnStartedAt, card.turnEndedAt,
          card.status, card.statusChangedAt, card.reportedStatus, card.needsUser,
          record?.reportedAt, reportRevision, record?.attentionAckAt,
          card.attentions,
        ]),
      )
      .digest("base64url");

    if (this.resolutionTokenCache.size >= MAX_RESOLUTION_TOKEN_CACHE_ENTRIES) {
      const oldestKey = this.resolutionTokenCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.resolutionTokenCache.delete(oldestKey);
      }
    }
    this.resolutionTokenCache.set(cacheKey, {
      turnId,
      turnStartedAt,
      turnEndedAt,
      status: card.status,
      statusChangedAt,
      reportedStatus,
      needsUser: card.needsUser,
      reportedAt,
      reportRevision,
      attentionAckAt,
      attentionsJson,
      token,
    });
    return token;
  }

  // The RPC builds the current card after its last host read. Keep comparison
  // and mutation synchronous so a hook or matter_update cannot run between them.
  resolveFromBoard(card: MatterCard, action: "clear" | "complete", expectedToken?: string): boolean {
    const { agentId, workspaceId } = card;
    const runtime = this.getRuntime(agentId);
    if (card.archived || card.hidden || card.agentStatus === "error" || card.hasLiveError || card.status === "working" || card.hasRunningDescendant ||
        card.agentStatus === "running" || card.agentStatus === "initializing" ||
        isRuntimeActivelyRunning(runtime) ||
        card.attentions.some(item => item.source === "permission" || item.source === "subagent_permission") ||
        (card.status === "waiting_user" && !card.attentions.some(item => item.source === "reported"))) {
      return false;
    }
    // Legacy requests carry no proof of which user decision was displayed.
    if (expectedToken === undefined) {
      if (card.status === "waiting_user" || card.status === "error") return false;
    } else if (expectedToken !== this.resolutionToken(card)) {
      return false;
    }

    const matterTarget = card.matterId || agentId;
    if (action === "complete") this.completeMatter(matterTarget, workspaceId);
    else this.clearAttention(matterTarget, workspaceId);
    return true;
  }

  completeMatter(agentId: string, workspaceId: string | null): PersistedMatterRecord {
    const now = new Date().toISOString();
    const prev = this.getMatter(agentId);
    return this.upsertMatter(agentId, {
      workspaceId: workspaceId ?? prev?.workspaceId ?? null,
      reportedStatus: "done",
      completedAt: now,
      needsUser: false,
      needsUserReason: null,
      recommendation: null,
      attentionAckAt: now,
      lastCardStatus: "done",
      statusChangedAt: now,
    });
  }

  archiveMatter(
    agentId: string,
    workspaceId: string | null,
    archivedAt?: string,
  ): PersistedMatterRecord {
    const now = new Date().toISOString();
    const effectiveArchivedAt =
      typeof archivedAt === "string" && archivedAt.trim() ? archivedAt.trim() : now;
    const prev = this.getMatter(agentId);
    return this.upsertMatter(agentId, {
      workspaceId: workspaceId ?? prev?.workspaceId ?? null,
      archived: true,
      archivedAt: effectiveArchivedAt,
      reportedStatus: "done",
      completedAt: prev?.completedAt ?? effectiveArchivedAt,
      needsUser: false,
      needsUserReason: null,
      recommendation: null,
      attentionAckAt: now,
      hidden: false,
      lastCardStatus: "done",
      statusChangedAt: prev?.statusChangedAt ?? effectiveArchivedAt,
    });
  }

  unarchiveMatter(agentId: string, workspaceId: string | null): PersistedMatterRecord {
    const now = new Date().toISOString();
    const prev = this.getMatter(agentId);
    this.archivedAgentIds.delete(agentId);
    if (prev) {
      this.archivedAgentIds.delete(prev.agentId);
      for (const execId of prev.executorIds ?? []) {
        this.archivedAgentIds.delete(execId);
      }
    }
    return this.upsertMatter(agentId, {
      workspaceId: workspaceId ?? prev?.workspaceId ?? null,
      archived: false,
      archivedAt: null,
      hidden: false,
      reportedStatus: "done",
      completedAt: prev?.completedAt ?? prev?.updatedAt ?? now,
      lastCardStatus: "done",
      statusChangedAt: now,
      needsUser: false,
    });
  }

  peekObservedCardStatus(
    matterKey: string,
  ): { lastCardStatus: MatterCardStatus; statusChangedAt: string; completedAt: string | null } | null {
    const resolvedKey = this.resolveMatterIdForAgent(matterKey) ?? matterKey;
    const existing = this.observedCardStatusCache.get(resolvedKey);
    if (!existing) return null;
    if (this.now() - existing.observedAtMs > OBSERVED_CARD_STATUS_TTL_MS) {
      return null;
    }
    return {
      lastCardStatus: existing.lastCardStatus,
      statusChangedAt: existing.statusChangedAt,
      completedAt: existing.completedAt,
    };
  }

  syncObservedCardStatus(
    matterKey: string,
    workspaceId: string | null,
    status: MatterCardStatus,
    fallbackChangedAt: string,
    fallbackCompletedAt: string | null,
    primaryAgentId?: string,
  ): { statusChangedAt: string; completedAt: string | null } {
    const resolvedKey = this.resolveMatterIdForAgent(matterKey) ?? matterKey;
    const prev = this.data.matters[resolvedKey];

    // A freshly observed active turn can precede the lifecycle hook (e.g. plugin reload).
    if (prev?.reportedStatus === "done" && status === "working") {
      prev.reportedStatus = null;
      prev.statusReportedAt = null;
      prev.completedAt = null;
      this.markDirty();
      this.scheduleSave();
    }

    if (!prev) {
      const nowMs = this.now();
      const existingObserved = this.observedCardStatusCache.get(resolvedKey);
      const isValidObserved =
        existingObserved !== undefined &&
        nowMs - existingObserved.observedAtMs <= OBSERVED_CARD_STATUS_TTL_MS;

      if (!isValidObserved) {
        const statusChangedAt = fallbackChangedAt;
        const completedAt =
          status === "done" ? fallbackCompletedAt ?? fallbackChangedAt : null;
        this.setObservedCardStatusBaseline(resolvedKey, {
          lastCardStatus: status,
          statusChangedAt,
          completedAt,
          observedAtMs: nowMs,
        });
        return { statusChangedAt, completedAt };
      }

      if (existingObserved.lastCardStatus === status) {
        const statusChangedAt = existingObserved.statusChangedAt || fallbackChangedAt;
        if (status === "done") {
          const completedAt =
            existingObserved.completedAt ?? fallbackCompletedAt ?? statusChangedAt;
          this.setObservedCardStatusBaseline(resolvedKey, {
            lastCardStatus: status,
            statusChangedAt,
            completedAt,
            observedAtMs: nowMs,
          });
          return { statusChangedAt, completedAt };
        }
        this.setObservedCardStatusBaseline(resolvedKey, {
          lastCardStatus: status,
          statusChangedAt,
          completedAt: null,
          observedAtMs: nowMs,
        });
        return { statusChangedAt, completedAt: null };
      }

      const nowIso = new Date(nowMs).toISOString();
      const completedAt = status === "done" ? existingObserved.completedAt ?? nowIso : null;
      this.setObservedCardStatusBaseline(resolvedKey, {
        lastCardStatus: status,
        statusChangedAt: nowIso,
        completedAt,
        observedAtMs: nowMs,
      });
      return { statusChangedAt: nowIso, completedAt };
    }

    this.observedCardStatusCache.delete(resolvedKey);
    if (primaryAgentId && primaryAgentId !== resolvedKey) {
      this.observedCardStatusCache.delete(primaryAgentId);
    }

    // Case 1: First observation of an existing persisted matter (missing lastCardStatus)
    if (prev.lastCardStatus === null) {
      const statusChangedAt = prev.statusChangedAt ?? fallbackChangedAt;
      const completedAt =
        status === "done"
          ? prev.completedAt ?? fallbackCompletedAt ?? fallbackChangedAt
          : null;

      prev.workspaceId = prev.workspaceId ?? workspaceId;
      prev.lastCardStatus = status;
      prev.statusChangedAt = statusChangedAt;
      prev.completedAt = completedAt;
      // Keep the initial baseline in memory. Only a transition requires a save.
      return { statusChangedAt, completedAt };
    }

    // Case 2: Status unchanged -> keep statusChangedAt untouched and avoid disk writes
    if (prev.lastCardStatus === status) {
      const statusChangedAt = prev.statusChangedAt ?? fallbackChangedAt;
      if (status === "done") {
        if (!prev.completedAt) {
          const backfilled = fallbackCompletedAt ?? prev.updatedAt ?? statusChangedAt;
          prev.completedAt = backfilled;
          if (!prev.statusChangedAt) {
            prev.statusChangedAt = statusChangedAt;
          }
          return { statusChangedAt, completedAt: backfilled };
        }
        return { statusChangedAt, completedAt: prev.completedAt };
      }
      return { statusChangedAt, completedAt: null };
    }

    // Case 3: Explicit status group transition occurred
    const nowIso = new Date(this.now()).toISOString();
    const completedAt = status === "done" ? prev.completedAt ?? nowIso : null;
    prev.workspaceId = prev.workspaceId ?? workspaceId;
    prev.lastCardStatus = status;
    prev.statusChangedAt = nowIso;
    prev.completedAt = completedAt;
    this.markDirty();
    this.scheduleSave();
    return { statusChangedAt: nowIso, completedAt };
  }

  clearAttention(
    agentId: string,
    workspaceId: string | null,
    options?: {
      readonly matterId?: string | null;
      readonly agentId?: string | null;
    },
  ): PersistedMatterRecord {
    const now = new Date().toISOString();
    const explicitMatterId =
      typeof options?.matterId === "string" && options.matterId.trim()
        ? options.matterId.trim()
        : undefined;
    const explicitAgentId =
      typeof options?.agentId === "string" && options.agentId.trim()
        ? options.agentId.trim()
        : undefined;
    const prev =
      (explicitMatterId ? this.getMatterById(explicitMatterId) : undefined) ??
      this.getMatter(agentId);
    const nextStatus =
      prev?.reportedStatus === "waiting_user" || prev?.reportedStatus === "blocked"
        ? null
        : prev?.reportedStatus ?? null;
    return this.upsertMatter(agentId, {
      ...(explicitMatterId ? { matterId: explicitMatterId } : {}),
      ...(explicitAgentId ? { agentId: explicitAgentId } : {}),
      workspaceId: workspaceId ?? prev?.workspaceId ?? null,
      needsUser: false,
      needsUserReason: null,
      recommendation: null,
      reportedStatus: nextStatus,
      attentionAckAt: now,
    });
  }

  markMatterAdopted(matterIdOrAgentId: string, nowIso?: string): boolean {
    const key = typeof matterIdOrAgentId === "string" ? matterIdOrAgentId.trim() : "";
    if (!key) return false;
    const storedKey = this.data.matters[key]
      ? key
      : this.data.agentMatterLinks[key];
    const record = storedKey ? this.data.matters[storedKey] : undefined;
    if (!storedKey || !record || record.archived || record.hidden) return false;
    const effectiveNow =
      typeof nowIso === "string" && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
    const keepDone = record.reportedStatus === "done";
    const next: PersistedMatterRecord = {
      ...record,
      needsUser: false,
      needsUserReason: null,
      recommendation: null,
      attentionAckAt: effectiveNow,
      reportedStatus: keepDone ? record.reportedStatus : "working",
      statusReportedAt: effectiveNow,
      completedAt: keepDone ? record.completedAt : null,
      updatedAt: effectiveNow,
    };
    this.data.matters[storedKey] = next;
    this.markDirty();
    this.scheduleSave();
    return true;
  }

  hiddenMatterRecords(workspaceId: string): PersistedMatterRecord[] {
    return Object.values(this.data.matters).filter(
      (record) => record.workspaceId === workspaceId && record.hidden,
    );
  }

  hiddenAgentIds(workspaceId: string): string[] {
    return this.hiddenMatterRecords(workspaceId).map((record) => record.agentId);
  }

  restoreAllHiddenInWorkspace(workspaceId: string, verified: ReadonlySet<string>): number {
    let restored = 0;
    const now = new Date().toISOString();
    for (const record of Object.values(this.data.matters)) {
      const isVerified =
        verified.has(record.agentId) ||
        (record.matterId !== undefined && verified.has(record.matterId)) ||
        (record.executorIds ?? []).some(
          (execId) => execId !== record.matterId && verified.has(execId),
        );
      if (record.workspaceId === workspaceId && record.hidden && isVerified) {
        record.hidden = false;
        record.updatedAt = now;
        restored += 1;
      }
    }
    const prefs = this.getWorkspacePrefs(workspaceId);
    if (prefs.hideDone) {
      this.setWorkspacePrefs(workspaceId, { hideDone: false });
    }
    if (restored > 0) {
      this.markDirty();
      this.scheduleSave();
    }
    return restored;
  }

  getWorkspacePrefs(workspaceId: string): PersistedWorkspacePrefs {
    return (
      this.data.workspaces[workspaceId] ?? {
        workspaceId,
        viewMode: "auto",
        selectedRootAgentId: null,
        hideDone: false,
        sortMode: "default",
        manualOrder: [],
        updatedAt: new Date(0).toISOString(),
      }
    );
  }

  setWorkspacePrefs(
    workspaceId: string,
    patch: Partial<
      Pick<
        PersistedWorkspacePrefs,
        "viewMode" | "selectedRootAgentId" | "hideDone" | "sortMode" | "manualOrder"
      >
    >,
  ): PersistedWorkspacePrefs {
    const prev = this.getWorkspacePrefs(workspaceId);
    const next: PersistedWorkspacePrefs = {
      workspaceId,
      viewMode: patch.viewMode ?? prev.viewMode,
      selectedRootAgentId:
        patch.selectedRootAgentId !== undefined
          ? patch.selectedRootAgentId
          : prev.selectedRootAgentId,
      hideDone: patch.hideDone !== undefined ? patch.hideDone : prev.hideDone,
      sortMode: patch.sortMode !== undefined ? normalizeSortMode(patch.sortMode) : prev.sortMode,
      manualOrder:
        patch.manualOrder !== undefined
          ? normalizeManualOrder(patch.manualOrder)
          : [...prev.manualOrder],
      updatedAt: new Date().toISOString(),
    };
    this.data.workspaces[workspaceId] = next;
    this.markDirty();
    this.scheduleSave();
    return next;
  }

  setWorkspaceSortMode(workspaceId: string, sortMode: MatterSortMode): PersistedWorkspacePrefs {
    return this.setWorkspacePrefs(workspaceId, { sortMode: normalizeSortMode(sortMode) });
  }

  setWorkspaceSortOrder(
    workspaceId: string,
    orderedAgentIds: readonly string[],
  ): PersistedWorkspacePrefs {
    const prev = this.getWorkspacePrefs(workspaceId);
    const mergedOrder = mergeManualOrder(prev.manualOrder, orderedAgentIds);
    return this.setWorkspacePrefs(workspaceId, {
      manualOrder: mergedOrder,
    });
  }

  getRuntime(agentId: string): PersistedAgentRuntimeRecord | undefined {
    return this.data.runtime[agentId];
  }

  ensureRuntime(agentId: string, workspaceId: string | null): PersistedAgentRuntimeRecord {
    const existing = this.data.runtime[agentId];
    if (existing) {
      if (workspaceId && !existing.workspaceId) {
        existing.workspaceId = workspaceId;
      }
      return existing;
    }
    const created: PersistedAgentRuntimeRecord = {
      agentId,
      workspaceId,
      lastError: null,
      lastErrorAt: null,
      lastTurnOutcome: null,
      batchId: null,
      batchDelivered: false,
      turnId: null,
      turnStartedAt: null,
      turnEndedAt: null,
      lastActiveAt: null,
      endedByCloseFallback: false,
      pendingPermissions: {},
      updatedAt: new Date().toISOString(),
    };
    this.data.runtime[agentId] = created;
    this.maybeRunSoftWatermarkGc(Object.keys(this.data.runtime).length, this.maxPersistedRuntime);
    return created;
  }

  recordBatchDelivery(agentId: string, batchId: string): void {
    const runtime = this.getRuntime(agentId);
    if (runtime?.batchId !== batchId || runtime.batchDelivered) return;
    runtime.batchDelivered = true;
    this.markDirty();
    this.scheduleSave();
  }

  recordTurnBefore(agentId: string, workspaceId: string | null, turnId: string | null = null): void {
    this.archivedAgentIds.delete(agentId);
    const rec = this.ensureRuntime(agentId, workspaceId);
    const now = new Date().toISOString();
    rec.lastError = null;
    rec.lastErrorAt = null;
    rec.batchId = null;
    rec.batchDelivered = false;
    rec.turnId = turnId;
    // Hosts may omit turn IDs. Keep the fallback key unique across rapid starts.
    rec.turnStartedAt = !turnId && rec.turnStartedAt && rec.turnStartedAt >= now
      ? new Date(Date.parse(rec.turnStartedAt) + 1).toISOString() : now;
    rec.turnEndedAt = null;
    rec.lastActiveAt = rec.turnStartedAt;
    rec.endedByCloseFallback = false;
    rec.lastTurnOutcome = null;
    const matter = this.getMatter(agentId);
    if (matter?.autoSummary) {
      matter.summary = null;
      matter.autoSummary = false;
    }
    if (matter?.reportedStatus === "done") {
      matter.reportedStatus = null;
      matter.statusReportedAt = null;
      matter.completedAt = null;
    }
    rec.updatedAt = now;
    this.bumpRuntimeSeq(agentId);
    this.markDirty();
    this.scheduleSave();
  }

  recordTurnAfter(
    agentId: string,
    workspaceId: string | null,
    outcome: { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string },
    turnId: string | null = null,
  ): void {
    const rec = this.ensureRuntime(agentId, workspaceId);
    const now = new Date().toISOString();
    if (turnId && rec.turnId && turnId !== rec.turnId) return;
    rec.lastTurnOutcome = outcome.kind;
    rec.turnId = turnId ?? rec.turnId;
    rec.turnEndedAt = now;
    rec.lastActiveAt = now;
    rec.endedByCloseFallback = false;
    if (outcome.kind === "failed") {
      rec.lastError = outcome.error.message || "执行失败";
      rec.lastErrorAt = now;
    } else if (outcome.kind === "completed") {
      rec.lastError = null;
      rec.lastErrorAt = null;
    }
    rec.updatedAt = now;
    this.bumpRuntimeSeq(agentId);
    this.markDirty();
    this.scheduleSave();
  }

  recordPermissionBefore(
    agentId: string,
    workspaceId: string | null,
    request: { id: string; title?: string; name: string; description?: string },
  ): void {
    const rec = this.ensureRuntime(agentId, workspaceId);
    const now = new Date().toISOString();
    rec.pendingPermissions[request.id] = {
      requestId: request.id,
      title: request.title?.trim() || request.name || "权限审批",
      name: request.name || "permission",
      description: request.description?.trim() || null,
      requestedAt: now,
    };
    rec.lastActiveAt = now;
    rec.updatedAt = now;
    this.bumpRuntimeSeq(agentId);
    this.markDirty();
    this.scheduleSave();
  }

  recordPermissionAfter(agentId: string, workspaceId: string | null, requestId: string): void {
    const rec = this.ensureRuntime(agentId, workspaceId);
    if (requestId in rec.pendingPermissions) {
      delete rec.pendingPermissions[requestId];
      const now = new Date().toISOString();
      rec.lastActiveAt = now;
      rec.updatedAt = now;
      this.bumpRuntimeSeq(agentId);
      this.markDirty();
      this.scheduleSave();
    }
  }

  private resolveTrustedCloseEndedAt(
    rec: PersistedAgentRuntimeRecord,
    endedAtHint: string | null | undefined,
    closeTimeIso: string,
  ): string | null {
    const startMs = parseTimestampMs(rec.turnStartedAt);
    const closeMs = parseTimestampMs(closeTimeIso);
    const hint = typeof endedAtHint === "string" && endedAtHint.trim() ? endedAtHint.trim() : null;
    if (hint) {
      const hintMs = parseTimestampMs(hint);
      if (hintMs > 0 && (startMs === 0 || hintMs >= startMs) && (closeMs === 0 || hintMs <= closeMs)) {
        return hint;
      }
    }
    const active = typeof rec.lastActiveAt === "string" && rec.lastActiveAt.trim() ? rec.lastActiveAt.trim() : null;
    if (active && active !== rec.turnStartedAt) {
      const activeMs = parseTimestampMs(active);
      if (activeMs > 0 && (startMs === 0 || activeMs > startMs) && (closeMs === 0 || activeMs <= closeMs)) {
        return active;
      }
    }
    return null;
  }

  recordAgentClosed(agentId: string, workspaceId: string | null, endedAtHint?: string | null): void {
    const rec = this.ensureRuntime(agentId, workspaceId);
    const now = new Date().toISOString();
    if (rec.turnStartedAt && !rec.turnEndedAt) {
      const resolved = this.resolveTrustedCloseEndedAt(rec, endedAtHint, now);
      rec.turnEndedAt = resolved;
      rec.endedByCloseFallback = true;
      if (resolved) {
        rec.lastActiveAt = resolved;
      }
    }
    rec.pendingPermissions = {};
    rec.lastError = null;
    rec.lastErrorAt = null;
    rec.updatedAt = now;
    this.bumpRuntimeSeq(agentId);
    this.markDirty();
    this.scheduleSave();
  }

  recordAgentArchived(
    agentId: string,
    workspaceId: string | null,
    archivedAt?: string,
    options?: { readonly hasOtherActiveMembers?: boolean; readonly endedAtHint?: string | null },
  ): void {
    const now = new Date().toISOString();
    const effectiveArchivedAt =
      typeof archivedAt === "string" && archivedAt.trim() ? archivedAt.trim() : now;
    const rec = this.ensureRuntime(agentId, workspaceId);
    if (rec.turnStartedAt && !rec.turnEndedAt) {
      const resolved = this.resolveTrustedCloseEndedAt(rec, options?.endedAtHint, effectiveArchivedAt);
      rec.turnEndedAt = resolved;
      rec.endedByCloseFallback = true;
      if (resolved) {
        rec.lastActiveAt = resolved;
      }
    }
    rec.pendingPermissions = {};
    rec.lastError = null;
    rec.lastErrorAt = null;
    rec.updatedAt = now;
    this.bumpRuntimeSeq(agentId);
    this.archivedAgentIds.add(agentId);

    const prev = this.getMatter(agentId);
    if (prev && prev.archived === false) {
      const isFakeMatterToken = (id: string): boolean =>
        Boolean(prev.matterId) &&
        id === prev.matterId &&
        (prev.executorIds?.length ?? 0) > 1 &&
        !this.data.runtime[id] &&
        !this.data.sessionMeta[id];
      const hasDistinctLead = Boolean(
        prev.leadAgentId &&
        prev.leadAgentId !== agentId &&
        !isFakeMatterToken(prev.leadAgentId),
      );
      const realExecutors = (prev.executorIds ?? []).filter(
        (id) => Boolean(id) && !isFakeMatterToken(id),
      );
      const otherExecutors = realExecutors.filter((id) => id !== agentId);
      const shouldArchiveSharedMatter =
        options?.hasOtherActiveMembers !== true &&
        !hasDistinctLead &&
        (options?.hasOtherActiveMembers === false ||
          otherExecutors.length === 0 ||
          otherExecutors.every((id) => this.archivedAgentIds.has(id)));
      if (shouldArchiveSharedMatter) {
        this.upsertMatter(prev.matterId ?? agentId, {
          workspaceId: prev.workspaceId ?? workspaceId ?? null,
          archived: true,
          archivedAt: effectiveArchivedAt,
          completedAt: prev.completedAt ?? effectiveArchivedAt,
          needsUser: false,
          needsUserReason: null,
          recommendation: null,
          attentionAckAt: now,
          hidden: false,
          lastCardStatus: "done",
          statusChangedAt: prev.statusChangedAt ?? effectiveArchivedAt,
        });
        return;
      }
    }

    this.markDirty();
    this.scheduleSave();
  }

  recordAgentClosedOrArchived(agentId: string, workspaceId: string | null): void {
    this.recordAgentClosed(agentId, workspaceId);
  }

  getAgentSessionMeta(agentId: string): PersistedAgentSessionMeta | undefined {
    return this.data.sessionMeta[agentId];
  }

  upsertAgentSessionMeta(
    agentId: string,
    patch: Partial<Omit<PersistedAgentSessionMeta, "agentId" | "updatedAt">> & {
      labels?: Record<string, string>;
    },
  ): PersistedAgentSessionMeta {
    const prev = this.data.sessionMeta[agentId];
    const mergedLabels: Record<string, string> = {
      ...(prev?.labels ?? {}),
      ...(patch.labels ?? {}),
    };
    const roleFromPatch =
      patch.role !== undefined
        ? patch.role && patch.role.trim()
          ? patch.role.trim()
          : null
        : undefined;
    const roleFromLabels =
      typeof mergedLabels[MATTER_ROLE_LABEL] === "string" && mergedLabels[MATTER_ROLE_LABEL].trim()
        ? mergedLabels[MATTER_ROLE_LABEL].trim()
        : null;

    const next: PersistedAgentSessionMeta = {
      agentId,
      workspaceId: patch.workspaceId !== undefined ? patch.workspaceId : prev?.workspaceId ?? null,
      role: roleFromPatch !== undefined ? roleFromPatch : roleFromLabels ?? prev?.role ?? null,
      labels: mergedLabels,
      provider: patch.provider !== undefined ? patch.provider : prev?.provider ?? null,
      model: patch.model !== undefined ? patch.model : prev?.model ?? null,
      modeId: patch.modeId !== undefined ? patch.modeId : prev?.modeId ?? null,
      thinkingOptionId:
        patch.thinkingOptionId !== undefined
          ? patch.thinkingOptionId
          : prev?.thinkingOptionId ?? null,
      updatedAt: prev?.updatedAt ?? new Date().toISOString(),
    };

    const unchanged =
      prev !== undefined &&
      prev.workspaceId === next.workspaceId &&
      prev.role === next.role &&
      prev.provider === next.provider &&
      prev.model === next.model &&
      prev.modeId === next.modeId &&
      prev.thinkingOptionId === next.thinkingOptionId &&
      Object.keys(prev.labels).length === Object.keys(next.labels).length &&
      Object.entries(next.labels).every(([k, v]) => prev.labels[k] === v);

    if (unchanged) {
      return prev;
    }

    next.updatedAt = new Date().toISOString();
    this.data.sessionMeta[agentId] = next;
    this.maybeRunSoftWatermarkGc(
      Object.keys(this.data.sessionMeta).length,
      this.maxPersistedSessionMeta,
    );
    this.markDirty();
    this.scheduleSave();
    return next;
  }
}
