import type {
  MatterCard,
  MatterGeneratedMessage,
  WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts.ts";
import type { LiveStatusKey } from "../status/model.ts";
import { translateMatterGeneratedMessage } from "./generated-message.ts";
import type { MatterTranslate } from "./messages";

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
 * matching the exact priority & tone grammar of 「旁聊」:
 * permission (amber) > error (red) > running (blue comet) > unread (green) > idle.
 *
 * Merges zero-latency client `useAgents()` counts (`liveCounts`) with the server
 * `WorkspaceBoardSnapshot` so the pill reacts in <10ms the instant a subagent starts,
 * errors, or requests permission — never waiting on server poll intervals.
 */
export function formatMatterPillPresentation(
  snapshot: WorkspaceBoardSnapshot | null,
  liveCounts: MatterLiveAgentCounts | null | undefined,
  options: MatterPillFormatOptions | undefined,
  t: MatterTranslate,
): MatterPillPresentation {
  const compact = Boolean(options?.compact);
  const baseName = t(compact ? "pillShort" : "taskBoard");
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
      label: t("pillPermission", { board: baseName, count: permissionCount }),
      tone: "permission",
      attentionCount: permissionCount + errorCount,
      workingCount,
      totalActive: totalNonArchived,
    };
  }
  if (errorCount > 0) {
    return {
      label: t("pillError", { board: baseName, count: errorCount }),
      tone: "error",
      attentionCount: errorCount,
      workingCount,
      totalActive: totalNonArchived,
    };
  }
  if (workingCount > 0) {
    return {
      label: compact
        ? t("counted", { label: baseName, count: workingCount })
        : t("pillRunning", { board: baseName, count: workingCount }),
      tone: "running",
      attentionCount: 0,
      workingCount,
      totalActive: totalNonArchived,
    };
  }
  if (reviewCount > 0) {
    return {
      label: t("pillUnread", { board: baseName, count: reviewCount }),
      tone: "unread",
      attentionCount: 0,
      workingCount: 0,
      totalActive: totalNonArchived,
    };
  }
  return {
    label: totalNonArchived > 0 ? t("counted", { label: baseName, count: totalNonArchived }) : baseName,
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

export function formatElapsed(elapsedMs: number, t: MatterTranslate): string {
  const sec = Math.max(1, Math.floor(elapsedMs / 1000));
  if (sec < 60) return t("seconds", { count: sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return t("minutes", { count: min });
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? t("hoursMinutes", { hours: hr, minutes: remMin }) : t("hours", { count: hr });
}

export function formatMatterRelativeTime(input: string | null, t: MatterTranslate, nowMs = Date.now()): string {
  const ts = input ? Date.parse(input) : NaN;
  if (!Number.isFinite(ts)) return t("justNow");
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return t("justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("minutesAgo", { count: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t("hoursAgo", { count: diffHour });
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return t("yesterday");
  if (diffDay < 30) return t("daysAgo", { count: diffDay });
  return t("monthsAgo", { count: Math.floor(diffDay / 30) });
}

export function formatMatterProgress(card: MatterCard, t?: MatterTranslate, locale?: string): {
  readonly pct: number;
  readonly label: string;
} | null {
  if (typeof card.progress === "number" && Number.isFinite(card.progress)) {
    const pct = Math.max(0, Math.min(100, Math.round(card.progress)));
    return {
      pct,
      label: locale ? new Intl.NumberFormat(locale, { style: "percent" }).format(pct / 100) : `${pct}%`,
    };
  }
  if (card.subagents.length > 0) {
    const total = card.subagents.length;
    const done = card.subagents.filter(
      (s) => s.status === "idle" || s.status === "closed" || s.archived,
    ).length;
    return {
      pct: Math.round((done / total) * 100),
      label: t ? t("ratio", { current: done, total }) : `${done}/${total}`,
    };
  }
  return null;
}

export function matterStatusLabel(card: MatterCard, t: MatterTranslate): string {
  if (card.archived) return t("archived");
  switch (card.status) {
    case "waiting_user":
      return t("awaitingApproval");
    case "error":
      return t("error");
    case "working":
      return t("inProgress");
    case "review":
      return t("awaitingReview");
    case "done":
      return t("done");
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

const LONG_LOCAL_PATH_RE =
  /(^|[\s`"'(\[（【：:,，])((?:\/(?:Users|home|private|var|opt|tmp|Volumes|mnt)|[A-Za-z]:\\(?:Users|home))[^\s`"'()\[\]（）【】,:，。；;]+)/g;

function shortenLongLocalPaths(text: string): string {
  return text.replace(LONG_LOCAL_PATH_RE, (match, prefix: string, rawPath: string) => {
    const sep = rawPath.includes("\\") ? "\\" : "/";
    const segments = rawPath.split(/[\\/]+/).filter(Boolean);
    if (segments.length < 4) return match;
    const tailTwo = segments.slice(-2).join(sep);
    const shortened = tailTwo.length <= 34 ? tailTwo : segments[segments.length - 1];
    return `${prefix}…${sep}${shortened}`;
  });
}

/**
 * Strips repetitive boilerplate fallback summaries generated by the board engine so cards
 * and subagent rows only render meaningful conclusions, tool activity, or attention reasons.
 */
export function sanitizeMatterSummary(summary: string | null | undefined): string | null {
  const text = (summary ?? "").trim();
  if (!text || GENERIC_MATTER_SUMMARY_RE.test(text)) return null;
  return shortenLongLocalPaths(text);
}

export function formatMatterActivitySummary(
  summary: string | null | undefined,
  message: MatterGeneratedMessage | undefined,
  t: MatterTranslate,
): string | null {
  switch (message?.key) {
    case "summaryArchived":
    case "summaryReview":
    case "summaryDone":
    case "summaryWorking":
    case "summaryRunning":
    case "completedSummary":
      return null;
    default:
      return translateMatterGeneratedMessage(message, t) ?? sanitizeMatterSummary(summary);
  }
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
  const starts = new Map<string, { at: number; trusted: boolean; turnId?: string }>();

  return {
    resolve(
      agentId: string,
      isRunning: boolean,
      lastTurnStartedAt: string | null | undefined,
      nowMs: number,
      turnId?: string,
    ): number | null {
      if (!isRunning) {
        starts.delete(agentId);
        return null;
      }
      const turnMs = lastTurnStartedAt ? Date.parse(lastTurnStartedAt) : Number.NaN;
      const prior = starts.get(agentId);
      const existing = turnId && prior?.turnId && prior.turnId !== turnId ? undefined : prior;
      if (Number.isFinite(turnMs) && turnMs <= nowMs) {
        if (!existing?.trusted || (!turnId && turnMs > existing.at)) {
          starts.set(agentId, { at: turnMs, trusted: true, turnId });
          return turnMs;
        }
        return existing.at;
      }
      if (existing) return existing.at;
      starts.set(agentId, { at: nowMs, trusted: false, turnId });
      return nowMs;
    },

    peek(agentId: string): number | null {
      return starts.get(agentId)?.at ?? null;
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
