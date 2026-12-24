import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import type {
  BoardViewMode,
  MatterCard,
  MatterCardStatus,
  MatterReportStatus,
  MatterSortMode,
} from "../../shared/matter-contracts";

export interface PersistedMatterRecord {
  agentId: string;
  workspaceId: string | null;
  title: string | null;
  stage: string | null;
  summary: string | null;
  autoSummary?: boolean;
  reportedAt?: string | null;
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
  version: 1;
  matters: Record<string, PersistedMatterRecord>;
  workspaces: Record<string, PersistedWorkspacePrefs>;
  runtime: Record<string, PersistedAgentRuntimeRecord>;
  sessionMeta: Record<string, PersistedAgentSessionMeta>;
}

const EMPTY_DATA: PersistedDataFile = {
  version: 1,
  matters: {},
  workspaces: {},
  runtime: {},
  sessionMeta: {},
};

export function matterBoardDataDir(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "paseo-prism");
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

  return {
    agentId: typeof raw.agentId === "string" && raw.agentId ? raw.agentId : key,
    workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : null,
    title: typeof raw.title === "string" ? raw.title : null,
    stage: typeof raw.stage === "string" ? raw.stage : null,
    reportedAt: typeof raw.reportedAt === "string" ? raw.reportedAt : null,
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
    typeof labels["matter.role"] === "string" && labels["matter.role"].trim()
      ? labels["matter.role"].trim()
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

export class MatterBoardStore {
  private data: PersistedDataFile = {
    ...EMPTY_DATA,
    matters: {},
    workspaces: {},
    runtime: {},
    sessionMeta: {},
  };
  private loaded = false;
  private diskContent: string | null = null;
  private dirty = false;
  private disposed = false;
  private writeRevision = 0;
  private loadPromise: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly persistToDisk: boolean;

  constructor(options?: { persist?: boolean }) {
    this.persistToDisk = options?.persist ?? true;
    if (!this.persistToDisk) {
      this.loaded = true;
    }
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  dispose(): void {
    this.disposed = true;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  private markDirty(): void {
    this.dirty = true;
    this.writeRevision += 1;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.readFromDisk().then(() => {
      this.dirty = false;
      this.loaded = true;
    }).finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async readFromDisk(): Promise<void> {
    if (!this.persistToDisk) return;
    let source = stateFilePath();
    try {
      let content: string | null = null;
      for (source of [stateFilePath(), legacyCompanionStateFilePath(), legacyStateFilePath()]) {
        content = await this.readIfPresent(source);
        if (content !== null) break;
      }
      this.diskContent = source === stateFilePath() ? content : null;
      if (content === null) {
        this.data = { version: 1, matters: {}, workspaces: {}, runtime: {}, sessionMeta: {} };
        return;
      }
      const parsed: unknown = JSON.parse(content);
      if (!isObjectRecord(parsed) || !isObjectRecord(parsed.matters) ||
          (parsed.version !== undefined && parsed.version !== 1)) {
        throw new Error("Invalid or unsupported matter board state");
      }
      for (const field of ["matters", "workspaces", "runtime", "sessionMeta"]) {
        const records = parsed[field];
        if (records !== undefined && (!isObjectRecord(records) ||
            Object.values(records).some((record) => !isObjectRecord(record)))) {
          throw new Error("Invalid board state field: " + field);
        }
      }

      const matters: Record<string, PersistedMatterRecord> = {};
      if (isObjectRecord(parsed.matters)) {
        for (const [key, value] of Object.entries(parsed.matters)) {
          const item = normalizeMatterRecord(key, value);
          if (item) matters[key] = item;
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

      this.data = { version: 1, matters, workspaces, runtime, sessionMeta };
    } catch (error) {
      console.error("[matter-board] state unreadable, writes blocked:", source, error);
      throw error;
    }
  }

  private async readIfPresent(file: string): Promise<string | null> {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private scheduleSave(): void {
    if (!this.persistToDisk || this.disposed || !this.loaded) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flushSave();
    }, 150);
  }

  async flushSave(): Promise<void> {
    if (!this.persistToDisk || !this.loaded || !this.dirty) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const snapRevision = this.writeRevision;
    const snapshot = JSON.stringify(this.data);
    this.writeChain = this.writeChain
      .then(async () => {
        const dir = matterBoardDataDir();
        await mkdir(dir, { recursive: true });
        const target = stateFilePath();
        const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
        try {
          await writeFile(tmp, snapshot, "utf8");
          if (await this.readIfPresent(target) !== this.diskContent) {
            throw new Error("Board state changed externally, refusing overwrite: " + target);
          }
          await rename(tmp, target);
          this.diskContent = snapshot;
        } catch (error) {
          await unlink(tmp).catch(() => {});
          throw error;
        }
        if (this.writeRevision === snapRevision) {
          this.dirty = false;
        }
      })
      .catch((error) => {
        console.error("[matter-board] failed to persist state:", error);
      });
    return this.writeChain;
  }

  getMatter(agentId: string): PersistedMatterRecord | undefined {
    return this.data.matters[agentId];
  }

  upsertMatter(
    agentId: string,
    patch: Partial<Omit<PersistedMatterRecord, "agentId" | "updatedAt">>,
  ): PersistedMatterRecord {
    const now = new Date().toISOString();
    const prev = this.data.matters[agentId];
    const nextReportedStatus: MatterReportStatus | null =
      patch.reportedStatus !== undefined ? patch.reportedStatus : prev?.reportedStatus ?? null;
    // An explicit new decision supersedes a previous acknowledgement even
    // when both timestamps are identical. Ordinary edits retain the ack.
    const raisedAttention = patch.reportedAt != null &&
      (patch.needsUser === true || patch.reportedStatus === "waiting_user" || patch.reportedStatus === "blocked");

    let completedAt: string | null;
    if (patch.completedAt !== undefined) {
      completedAt = patch.completedAt;
    } else if (nextReportedStatus === "done") {
      completedAt = prev?.completedAt ?? now;
    } else if (patch.reportedStatus !== undefined && patch.reportedStatus !== null) {
      completedAt = null;
    } else {
      completedAt = prev?.completedAt ?? null;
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

    const next: PersistedMatterRecord = {
      agentId,
      workspaceId: patch.workspaceId !== undefined ? patch.workspaceId : prev?.workspaceId ?? null,
      title: patch.title !== undefined ? patch.title : prev?.title ?? null,
      stage: patch.stage !== undefined ? patch.stage : prev?.stage ?? null,
      reportedAt: patch.reportedAt ?? prev?.reportedAt ?? null,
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
        patch.lastCardStatus !== undefined ? patch.lastCardStatus : prev?.lastCardStatus ?? null,
      statusChangedAt:
        patch.statusChangedAt !== undefined ? patch.statusChangedAt : prev?.statusChangedAt ?? null,
      updatedAt: now,
    };
    this.data.matters[agentId] = next;
    this.markDirty();
    this.scheduleSave();
    return next;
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

  resolutionToken(card: MatterCard): string {
    const record = this.getMatter(card.agentId);
    // statusChangedAt stays fixed on repeat reports. Include alerts from descendants
    // as well, since acknowledging the parent also acknowledges their errors.
    return createHash("sha256").update(JSON.stringify([
      card.workspaceId, card.agentId, card.turnId, card.turnStartedAt, card.turnEndedAt,
      card.status, card.statusChangedAt, card.reportedStatus, card.needsUser,
      record?.reportedAt, record?.reportRevision ?? 0, record?.attentionAckAt,
      card.attentions,
    ])).digest("base64url");
  }

  // The RPC builds the current card after its last host read. Keep comparison
  // and mutation synchronous so a hook or matter_update cannot run between them.
  resolveFromBoard(card: MatterCard, action: "clear" | "complete", expectedToken?: string): boolean {
    const { agentId, workspaceId } = card;
    const runtime = this.getRuntime(agentId);
    if (card.archived || card.hidden || card.agentStatus === "error" || card.hasLiveError || card.status === "working" || card.hasRunningDescendant ||
        card.agentStatus === "running" || card.agentStatus === "initializing" ||
        (runtime?.turnStartedAt && !runtime.turnEndedAt) ||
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

    if (action === "complete") this.completeMatter(agentId, workspaceId);
    else this.clearAttention(agentId, workspaceId);
    return true;
  }

  completeMatter(agentId: string, workspaceId: string | null): PersistedMatterRecord {
    const now = new Date().toISOString();
    const prev = this.data.matters[agentId];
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
    const prev = this.data.matters[agentId];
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
    const prev = this.data.matters[agentId];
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

  syncObservedCardStatus(
    agentId: string,
    workspaceId: string | null,
    status: MatterCardStatus,
    fallbackChangedAt: string,
    fallbackCompletedAt: string | null,
  ): { statusChangedAt: string; completedAt: string | null } {
    const prev = this.data.matters[agentId];

    // A freshly observed active turn can precede the lifecycle hook (e.g. plugin reload).
    if (prev?.reportedStatus === "done" && status === "working") {
      prev.reportedStatus = null;
      prev.completedAt = null;
      this.markDirty();
      this.scheduleSave();
    }

    // Case 1: First observation (no record yet or missing lastCardStatus)
    if (!prev || prev.lastCardStatus === null) {
      const statusChangedAt = prev?.statusChangedAt ?? fallbackChangedAt;
      const completedAt =
        status === "done"
          ? prev?.completedAt ?? fallbackCompletedAt ?? fallbackChangedAt
          : null;

      if (prev) {
        prev.workspaceId = prev.workspaceId ?? workspaceId;
        prev.lastCardStatus = status;
        prev.statusChangedAt = statusChangedAt;
        prev.completedAt = completedAt;
      } else {
        this.data.matters[agentId] = {
          agentId,
          workspaceId,
          title: null,
          stage: null,
          summary: null,
          progress: null,
          reportedStatus: null,
          needsUser: false,
          needsUserReason: null,
          recommendation: null,
          attentionAckAt: null,
          hidden: false,
          archived: false,
          archivedAt: null,
          completedAt,
          lastCardStatus: status,
          statusChangedAt,
          updatedAt: fallbackChangedAt,
        };
      }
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
    const now = new Date().toISOString();
    const completedAt = status === "done" ? prev.completedAt ?? now : null;
    prev.workspaceId = prev.workspaceId ?? workspaceId;
    prev.lastCardStatus = status;
    prev.statusChangedAt = now;
    prev.completedAt = completedAt;
    this.markDirty();
    this.scheduleSave();
    return { statusChangedAt: now, completedAt };
  }

  clearAttention(agentId: string, workspaceId: string | null): PersistedMatterRecord {
    const now = new Date().toISOString();
    const prev = this.data.matters[agentId];
    const nextStatus =
      prev?.reportedStatus === "waiting_user" || prev?.reportedStatus === "blocked"
        ? null
        : prev?.reportedStatus ?? null;
    return this.upsertMatter(agentId, {
      workspaceId: workspaceId ?? prev?.workspaceId ?? null,
      needsUser: false,
      needsUserReason: null,
      recommendation: null,
      reportedStatus: nextStatus,
      attentionAckAt: now,
    });
  }

  hiddenAgentIds(workspaceId: string): string[] {
    return Object.values(this.data.matters)
      .filter((record) => record.workspaceId === workspaceId && record.hidden)
      .map((record) => record.agentId);
  }

  restoreAllHiddenInWorkspace(workspaceId: string, verified: ReadonlySet<string>): number {
    let restored = 0;
    const now = new Date().toISOString();
    for (const record of Object.values(this.data.matters)) {
      if (record.workspaceId === workspaceId && record.hidden && verified.has(record.agentId)) {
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
      pendingPermissions: {},
      updatedAt: new Date().toISOString(),
    };
    this.data.runtime[agentId] = created;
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
    rec.lastTurnOutcome = null;
    const matter = this.getMatter(agentId);
    if (matter?.autoSummary) {
      matter.summary = null;
      matter.autoSummary = false;
    }
    if (matter?.reportedStatus === "done") {
      matter.reportedStatus = null;
      matter.completedAt = null;
    }
    rec.updatedAt = now;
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
    if (outcome.kind === "failed") {
      rec.lastError = outcome.error.message || "执行失败";
      rec.lastErrorAt = now;
    } else if (outcome.kind === "completed") {
      rec.lastError = null;
      rec.lastErrorAt = null;
    }
    rec.updatedAt = now;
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
    rec.updatedAt = now;
    this.markDirty();
    this.scheduleSave();
  }

  recordPermissionAfter(agentId: string, workspaceId: string | null, requestId: string): void {
    const rec = this.ensureRuntime(agentId, workspaceId);
    if (requestId in rec.pendingPermissions) {
      delete rec.pendingPermissions[requestId];
      rec.updatedAt = new Date().toISOString();
      this.markDirty();
      this.scheduleSave();
    }
  }

  recordAgentClosed(agentId: string, workspaceId: string | null): void {
    const rec = this.ensureRuntime(agentId, workspaceId);
    if (rec.turnStartedAt && !rec.turnEndedAt) rec.turnEndedAt = new Date().toISOString();
    rec.pendingPermissions = {};
    rec.lastError = null;
    rec.lastErrorAt = null;
    rec.updatedAt = new Date().toISOString();
    this.markDirty();
    this.scheduleSave();
  }

  recordAgentArchived(
    agentId: string,
    workspaceId: string | null,
    archivedAt?: string,
  ): void {
    const now = new Date().toISOString();
    const effectiveArchivedAt =
      typeof archivedAt === "string" && archivedAt.trim() ? archivedAt.trim() : now;
    const rec = this.ensureRuntime(agentId, workspaceId);
    if (rec.turnStartedAt && !rec.turnEndedAt) rec.turnEndedAt = new Date().toISOString();
    rec.pendingPermissions = {};
    rec.lastError = null;
    rec.lastErrorAt = null;
    rec.updatedAt = now;

    const prev = this.data.matters[agentId];
    if (prev && prev.archived === false) {
      this.upsertMatter(agentId, {
        workspaceId: workspaceId ?? prev.workspaceId ?? null,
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
      typeof mergedLabels["matter.role"] === "string" && mergedLabels["matter.role"].trim()
        ? mergedLabels["matter.role"].trim()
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
    this.markDirty();
    this.scheduleSave();
    return next;
  }
}
