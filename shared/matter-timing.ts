import type { ExecutionState } from "./matter-state.ts";

// Wall time counts overlapping work once and includes time spent waiting for approval.
// A missing start is common for to-dos first observed in a completed snapshot.
export interface TimeRange {
  start: number | null;
  end: number | null;
}

export function completedSpan(ranges: readonly TimeRange[], now = Date.now()): number | null {
  let first = Infinity;
  let last = -Infinity;
  for (const { start, end } of ranges) {
    if (end == null || !Number.isFinite(end) || end > now) return null;
    if (start != null) {
      if (!Number.isFinite(start) || start > end) return null;
      first = Math.min(first, start);
    }
    last = Math.max(last, end);
  }
  return Number.isFinite(first) ? last - first : null;
}

export function batchDurationMs(
  entries: readonly { finishedAt: string; durationMs?: number | null }[],
  now = Date.now(),
) {
  return completedSpan(entries.map(entry => {
    const end = Date.parse(entry.finishedAt);
    return { start: entry.durationMs == null ? null : end - entry.durationMs, end };
  }), now);
}

export function isContinuousTimingState(state: ExecutionState): boolean {
  return state === "running" || state === "waiting_approval";
}

export function formatCompactElapsed(elapsedMs: number | null | undefined): string {
  if (elapsedMs == null || !Number.isFinite(elapsedMs) || elapsedMs < 0) return "";
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

export interface TurnClockState {
  turnId?: string;
  turnBatchId?: string;
  turnStartedAtMs?: number;
  turnEndedAtMs?: number;
  observedAtMs?: number;
}

export interface TurnClockDetails {
  readonly turnId?: string | null;
  readonly turnBatchId?: string | null;
  readonly turnStartedAt?: string | null;
  readonly turnEndedAt?: string | null;
  readonly turnOutcome?: "completed" | "failed" | "canceled" | null;
}

// Owned by the session, outside collapsible rows and permission-specific UI.
// A live snapshot can precede the board push. Never start it on a previous end.
export function resolveTurnClock(
  live: boolean,
  details: TurnClockDetails | undefined,
  previous: TurnClockState | undefined,
  now: number,
): TurnClockState {
  const turn = live && details?.turnEndedAt ? undefined : details;
  const start = Date.parse(turn?.turnStartedAt ?? "");
  const end = Date.parse(turn?.turnEndedAt ?? "");
  const known = Number.isFinite(start) && start <= now;
  const different = Boolean(
    (turn?.turnId && previous?.turnId && turn.turnId !== previous.turnId) ||
    (turn?.turnBatchId && previous?.turnBatchId && turn.turnBatchId !== previous.turnBatchId),
  );
  if (live) {
    const same = different ? undefined : previous;
    return {
      turnId: turn?.turnId ?? same?.turnId,
      turnBatchId: turn?.turnBatchId ?? same?.turnBatchId,
      turnStartedAtMs: same?.turnStartedAtMs ?? (known ? start : undefined),
      observedAtMs: same?.observedAtMs ?? now,
    };
  }
  if (
    previous?.observedAtMs != null &&
    (different || !turn?.turnEndedAt || (!previous.turnId && end < previous.observedAtMs))
  ) {
    return {
      turnId: previous.turnId,
      turnBatchId: previous.turnBatchId,
      turnStartedAtMs: previous.turnStartedAtMs,
      observedAtMs: previous.observedAtMs,
    };
  }
  return {
    turnId: turn?.turnId ?? undefined,
    turnBatchId: turn?.turnBatchId ?? undefined,
    turnStartedAtMs: known ? start : undefined,
    turnEndedAtMs: known && end >= start && end <= now ? end : undefined,
  };
}

export function computeClockElapsedMs(clock: TurnClockState, live: boolean, now: number): number | null {
  const start = clock.turnStartedAtMs ?? (live ? clock.observedAtMs : undefined);
  const end = live ? now : clock.turnEndedAtMs;
  return start != null && end != null && start <= end && end <= now ? end - start : null;
}

export function computeTurnElapsedMs(input: {
  readonly live: boolean;
  readonly done: boolean;
  readonly now: number;
  readonly sampledStart: string | null;
  readonly observedAt: number | null;
  readonly completedAt?: string | null;
  readonly cardStart?: string | null;
}): number | null {
  const start = Date.parse(input.sampledStart ?? "");
  if (input.live) {
    const anchor = Number.isFinite(start) && start <= input.now ? start : input.observedAt;
    return anchor != null && input.now >= anchor ? input.now - anchor : null;
  }
  const end = Date.parse(input.completedAt ?? "");
  if (!input.done || !(end >= start && end <= input.now) || Date.parse(input.cardStart ?? "") !== start) {
    return null;
  }
  return end - start;
}
