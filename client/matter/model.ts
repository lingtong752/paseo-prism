import type {
  MatterCard,
  WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts.ts";
import type { LiveStatusKey } from "../status/model.ts";

export interface MatterPillPresentation {
  readonly label: string;
  readonly tone: LiveStatusKey;
  readonly attentionCount: number;
  readonly workingCount: number;
  readonly totalActive: number;
}

export interface MatterLiveAgentCounts {
  readonly permission: number;
  readonly error: number;
  readonly running: number;
  readonly unread: number;
  readonly total: number;
}

export interface MatterPillFormatOptions {
  /** Compact mobile wording (e.g. "看板 · 2") so narrow composer bars keep adjacent pills visible. */
  readonly compact?: boolean;
}

/**
 * Computes the unified 5-state 「任务看板」 ComposerPill presentation,
 * matching the exact priority & tone grammar of 「旁聊」 and 「AI 审阅」:
 * permission (amber) > error (red) > running (blue comet) > unread (green) > idle.
 *
 * Merges zero-latency client `useAgents()` counts (`liveCounts`) with the server
 * `WorkspaceBoardSnapshot` so the pill reacts in <10ms the instant a subagent starts,
 * errors, or requests permission — never waiting on server poll intervals.
 */
export function formatMatterPillPresentation(
  snapshot: WorkspaceBoardSnapshot | null,
  liveCounts?: MatterLiveAgentCounts | null,
  options?: MatterPillFormatOptions,
): MatterPillPresentation {
  const compact = Boolean(options?.compact);
  const baseName = compact ? "看板" : "任务看板";
  const visible = snapshot ? snapshot.matters.filter((m) => !m.hidden && !m.archived) : [];
  const snapPermission = visible.filter((m) => m.status === "waiting_user").length;
  const snapError = visible.filter((m) => m.status === "error").length;
  const snapWorking = visible.filter((m) => m.status === "working" || m.hasRunningDescendant).length;
  const snapReview = visible.filter((m) => m.status === "review").length;

  const permissionCount = Math.max(snapPermission, liveCounts?.permission ?? 0);
  const errorCount = Math.max(snapError, liveCounts?.error ?? 0);
  const workingCount = Math.max(snapWorking, liveCounts?.running ?? 0);
  const reviewCount = Math.max(snapReview, liveCounts?.unread ?? 0);
  const totalNonArchived = Math.max(visible.length, liveCounts?.total ?? 0);

  if (permissionCount > 0) {
    return {
      label: `${baseName} · ${permissionCount} 待审批`,
      tone: "permission",
      attentionCount: permissionCount + errorCount,
      workingCount,
      totalActive: totalNonArchived,
    };
  }
  if (errorCount > 0) {
    return {
      label: `${baseName} · ${errorCount} 出错`,
      tone: "error",
      attentionCount: errorCount,
      workingCount,
      totalActive: totalNonArchived,
    };
  }
  if (workingCount > 0) {
    return {
      label: compact ? `${baseName} · ${workingCount}` : `${baseName} · ${workingCount} 运行中`,
      tone: "running",
      attentionCount: 0,
      workingCount,
      totalActive: totalNonArchived,
    };
  }
  if (reviewCount > 0) {
    return {
      label: `${baseName} · ${reviewCount} 新回复`,
      tone: "unread",
      attentionCount: 0,
      workingCount: 0,
      totalActive: totalNonArchived,
    };
  }
  return {
    label: totalNonArchived > 0 ? `${baseName} · ${totalNonArchived}` : baseName,
    tone: "idle",
    attentionCount: 0,
    workingCount: 0,
    totalActive: totalNonArchived,
  };
}

export function mapMatterCardToLiveStatus(card: MatterCard): LiveStatusKey {
  if (card.archived) return "idle";
  if (card.status === "waiting_user") return "permission";
  if (card.status === "error") return "error";
  if (card.status === "working" || card.hasRunningDescendant) return "running";
  if (card.status === "review") return "unread";
  return "idle";
}

export function formatElapsedZh(elapsedMs: number): string {
  const sec = Math.max(1, Math.floor(elapsedMs / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr} 小时 ${remMin} 分` : `${hr} 小时`;
}

export function formatMatterProgress(card: MatterCard): {
  readonly pct: number;
  readonly label: string;
} | null {
  if (typeof card.progress === "number" && Number.isFinite(card.progress)) {
    const pct = Math.max(0, Math.min(100, Math.round(card.progress)));
    return { pct, label: `${pct}%` };
  }
  if (card.subagents.length > 0) {
    const total = card.subagents.length;
    const done = card.subagents.filter(
      (s) => s.status === "idle" || s.status === "closed" || s.archived,
    ).length;
    return {
      pct: Math.round((done / total) * 100),
      label: `${done}/${total}`,
    };
  }
  return null;
}

export function matterStatusLabelZh(card: MatterCard): string {
  if (card.archived) return "已归档";
  switch (card.status) {
    case "waiting_user":
      return "待审批";
    case "error":
      return "出错";
    case "working":
      return "进行中";
    case "review":
      return "待验收";
    case "done":
      return "已完结";
  }
}

export function shortenModelLabel(provider: string, model: string | null): string {
  const raw = (model || provider || "").trim();
  if (!raw) return "";
  const parts = raw.split("/");
  return parts[parts.length - 1] || raw;
}

const GENERIC_MATTER_SUMMARY_RE =
  /^(事项主会话正在推进中|主会话已完成当前轮次，等待你验收或下发下一步|事项已标记完成|事项会话已归档|事项已归档|事项持续推进中|子任务推进中…?|正在推进中|推进中|运行中|子智能体已完成当前任务。?)$/;

/**
 * Strips repetitive boilerplate fallback summaries generated by the board engine so cards
 * and subagent rows only render meaningful conclusions, tool activity, or attention reasons.
 */
export function sanitizeMatterSummary(summary: string | null | undefined): string | null {
  const text = (summary ?? "").trim();
  if (!text || GENERIC_MATTER_SUMMARY_RE.test(text)) return null;
  return text;
}

export interface BatchChildCandidate {
  readonly id: string;
  readonly isActive: boolean;
  readonly archived: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface CurrentBatchSelection {
  readonly activeIds: readonly string[];
  readonly orderedIds: readonly string[];
  readonly doneCount: number;
  readonly totalCount: number;
}

const DEFAULT_BATCH_WINDOW_MS = 180_000;

/**
 * Selects all direct subagents belonging to the currently running dispatch batch:
 * - While >= 1 subagent is active, keeps both currently active children and siblings that
 *   already finished in this same batch (either already tracked in memory or created within
 *   the dispatch window around the earliest active sibling) so finished nodes turn green
 *   in place instead of disappearing from the tree.
 * - Once 0 subagents remain active, returns an empty selection so the live footer tree yields
 *   cleanly to the single collapsed batch completion card in the timeline.
 */
export function selectCurrentBatchChildIds(input: {
  readonly candidates: readonly BatchChildCandidate[];
  readonly trackedIds: ReadonlySet<string>;
  readonly windowMs?: number;
}): CurrentBatchSelection {
  const active = input.candidates.filter((c) => c.isActive && !c.archived);
  if (active.length === 0) {
    return { activeIds: [], orderedIds: [], doneCount: 0, totalCount: 0 };
  }

  const windowMs = input.windowMs ?? DEFAULT_BATCH_WINDOW_MS;
  let minActiveCreatedMs = Number.POSITIVE_INFINITY;
  for (const item of active) {
    if (item.createdAtMs > 0 && item.createdAtMs < minActiveCreatedMs) {
      minActiveCreatedMs = item.createdAtMs;
    }
  }
  const hasAnchor = Number.isFinite(minActiveCreatedMs);
  const windowFloorMs = hasAnchor ? minActiveCreatedMs - windowMs : 0;

  const selected = input.candidates.filter((c) => {
    if (c.archived) return false;
    if (c.isActive) return true;
    if (input.trackedIds.has(c.id)) return true;
    if (hasAnchor && c.createdAtMs >= windowFloorMs && c.updatedAtMs >= windowFloorMs) {
      return true;
    }
    return false;
  });

  selected.sort((a, b) => {
    if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
    return a.id.localeCompare(b.id);
  });

  const activeIds = active.map((c) => c.id);
  const orderedIds = selected.map((c) => c.id);
  const doneCount = selected.filter((c) => !c.isActive).length;

  return {
    activeIds,
    orderedIds,
    doneCount,
    totalCount: orderedIds.length,
  };
}

/**
 * Deterministic per-workspace subscription ownership registry:
 * when the owning component unmounts, the next attached listener immediately receives
 * `onOwnerChange(true)` without relying on React re-rendering on an unchanged snapshot reference.
 */
export function createSharedBoardRegistry<T>() {
  interface ListenerEntry {
    readonly id: string;
    readonly onSnapshot: (snapshot: T | null) => void;
    readonly onOwnerChange: (isOwner: boolean) => void;
  }

  interface Bucket {
    snapshot: T | null;
    ownerId: string | null;
    entries: ListenerEntry[];
  }

  const buckets = new Map<string, Bucket>();

  function getOrCreate(key: string): Bucket {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { snapshot: null, ownerId: null, entries: [] };
      buckets.set(key, bucket);
    }
    return bucket;
  }

  return {
    getSnapshot(key: string): T | null {
      return buckets.get(key)?.snapshot ?? null;
    },

    getOwnerId(key: string): string | null {
      return buckets.get(key)?.ownerId ?? null;
    },

    publish(key: string, snapshot: T): void {
      const bucket = getOrCreate(key);
      bucket.snapshot = snapshot;
      for (const entry of bucket.entries) {
        entry.onSnapshot(snapshot);
      }
    },

    attach(
      key: string,
      id: string,
      callbacks: {
        onSnapshot(snapshot: T | null): void;
        onOwnerChange(isOwner: boolean): void;
      },
    ): () => void {
      const bucket = getOrCreate(key);
      const entry: ListenerEntry = { id, ...callbacks };
      bucket.entries.push(entry);
      entry.onSnapshot(bucket.snapshot);

      if (!bucket.ownerId) {
        bucket.ownerId = id;
        entry.onOwnerChange(true);
      } else {
        entry.onOwnerChange(bucket.ownerId === id);
      }

      return () => {
        bucket.entries = bucket.entries.filter((item) => item.id !== id);
        if (bucket.entries.length === 0) {
          buckets.delete(key);
          return;
        }
        if (bucket.ownerId === id) {
          const nextOwner = bucket.entries[0];
          bucket.ownerId = nextOwner.id;
          nextOwner.onOwnerChange(true);
        }
      };
    },
  };
}

/**
 * Tracks exact per-turn run start timestamps for active subagents and prunes finished ones,
 * guaranteeing Turn 2+ restarts cleanly from 1s instead of reusing stale creation/Turn-1 timestamps.
 */
export function createRunStartTracker() {
  const starts = new Map<string, number>();

  return {
    resolve(
      agentId: string,
      isRunning: boolean,
      lastTurnStartedAt: string | null | undefined,
      nowMs: number,
    ): number | null {
      if (!isRunning) {
        starts.delete(agentId);
        return null;
      }
      const turnMs = lastTurnStartedAt ? Date.parse(lastTurnStartedAt) : Number.NaN;
      const existing = starts.get(agentId);
      if (Number.isFinite(turnMs) && turnMs <= nowMs) {
        if (existing === undefined || turnMs > existing) {
          starts.set(agentId, turnMs);
          return turnMs;
        }
        return existing;
      }
      if (existing !== undefined) return existing;
      starts.set(agentId, nowMs);
      return nowMs;
    },

    prune(liveAgentIds: ReadonlySet<string>): void {
      for (const id of starts.keys()) {
        if (!liveAgentIds.has(id)) starts.delete(id);
      }
    },

    clear(): void {
      starts.clear();
    },
  };
}
