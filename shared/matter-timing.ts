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
