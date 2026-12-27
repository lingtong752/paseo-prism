import type { MatterCard, MatterSortMode } from "../../shared/matter-contracts";

export interface CardLayoutMetrics {
  y: number;
  height: number;
}

/**
 * Pure helper to move an element from `fromIndex` to `toIndex` without mutating the input array.
 * Out-of-bounds target indices are clamped into `[0, ids.length - 1]`.
 */
export function reorderIds(
  ids: readonly string[],
  fromIndex: number,
  toIndex: number,
): string[] {
  if (ids.length <= 1) return [...ids];
  if (fromIndex < 0 || fromIndex >= ids.length) return [...ids];

  const clampedTo = Math.max(0, Math.min(ids.length - 1, Math.trunc(toIndex)));
  if (clampedTo === fromIndex) return [...ids];

  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return [...ids];
  next.splice(clampedTo, 0, moved);
  return next;
}

/**
 * Move a specific `agentId` one slot up (`-1`) or down (`1`) within `ids`.
 * Returns a shallow copy with no order change when already at the boundary or not found.
 */
export function moveIdByDelta(
  ids: readonly string[],
  agentId: string,
  delta: -1 | 1,
): string[] {
  const fromIndex = ids.indexOf(agentId);
  if (fromIndex < 0) return [...ids];
  return reorderIds(ids, fromIndex, fromIndex + delta);
}

/**
 * Compute the real-time insertion index for a card being dragged vertically by `dy` pixels.
 * Uses each card's measured layout `{ y, height }` in the list container:
 * - Dragging down advances targetIndex whenever the dragged card's vertical midpoint passes
 *   another card's vertical midpoint.
 * - Dragging up moves targetIndex upward whenever the dragged card's midpoint crosses above
 *   another card's midpoint.
 * - Falls back cleanly when a layout entry is missing or `dy` is non-finite.
 */
export function computeDropTargetIndex(
  orderedIds: readonly string[],
  layouts: ReadonlyMap<string, CardLayoutMetrics>,
  draggingId: string,
  dy: number,
): number {
  const currentIndex = orderedIds.indexOf(draggingId);
  if (currentIndex < 0) return -1;
  if (orderedIds.length <= 1 || !Number.isFinite(dy) || dy === 0) {
    return currentIndex;
  }

  const draggingLayout = layouts.get(draggingId);
  if (!draggingLayout) {
    // Fallback heuristic if layout wasn't measured yet: estimate ~110px per card.
    const estimatedShift = Math.round(dy / 110);
    return Math.max(0, Math.min(orderedIds.length - 1, currentIndex + estimatedShift));
  }

  const draggedCenter = draggingLayout.y + draggingLayout.height / 2 + dy;

  if (dy > 0) {
    let targetIndex = currentIndex;
    for (let i = currentIndex + 1; i < orderedIds.length; i += 1) {
      const otherLayout = layouts.get(orderedIds[i]!);
      if (!otherLayout) continue;
      const otherCenter = otherLayout.y + otherLayout.height / 2;
      if (draggedCenter > otherCenter) {
        targetIndex = i;
      } else {
        break;
      }
    }
    return targetIndex;
  }

  let targetIndex = currentIndex;
  for (let i = currentIndex - 1; i >= 0; i -= 1) {
    const otherLayout = layouts.get(orderedIds[i]!);
    if (!otherLayout) continue;
    const otherCenter = otherLayout.y + otherLayout.height / 2;
    if (draggedCenter < otherCenter) {
      targetIndex = i;
    } else {
      break;
    }
  }
  return targetIndex;
}

/**
 * Project a reordered visible subset back onto the full list of agent IDs while preserving
 * the exact slots and relative positions of all non-subset items (other tabs, filtered-out cards).
 */
export function applySubsetOrderToFull(
  fullIds: readonly string[],
  subsetOrderedIds: readonly string[],
): string[] {
  if (fullIds.length === 0) {
    return [...new Set(subsetOrderedIds)];
  }
  if (subsetOrderedIds.length === 0) {
    return [...fullIds];
  }

  const fullSet = new Set(fullIds);
  const validSubset: string[] = [];
  const subsetSet = new Set<string>();

  for (const id of subsetOrderedIds) {
    if (!fullSet.has(id) || subsetSet.has(id)) continue;
    subsetSet.add(id);
    validSubset.push(id);
  }

  if (validSubset.length === 0) {
    return [...fullIds];
  }

  // Replace the exact indices previously occupied by subset members in order.
  let subsetCursor = 0;
  const merged = fullIds.map((id) => {
    if (!subsetSet.has(id)) return id;
    const replacement = validSubset[subsetCursor];
    subsetCursor += 1;
    return replacement ?? id;
  });

  // Append any subset IDs that were not yet present in fullIds (defensive).
  const seen = new Set(merged);
  for (const id of subsetOrderedIds) {
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }

  return merged;
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function statusSortRank(status: MatterCard["status"]): number {
  switch (status) {
    case "waiting_user":
      return 0;
    case "error":
      return 1;
    case "review":
      return 2;
    case "working":
      return 3;
    case "done":
      return 4;
  }
}

function compareDefaultMatterCards(a: MatterCard, b: MatterCard): number {
  if (a.archived !== b.archived) return a.archived ? 1 : -1;

  if (a.archived && b.archived) {
    const archivedTimeA = parseIsoMs(a.archivedAt ?? a.completedAt ?? a.createdAt);
    const archivedTimeB = parseIsoMs(b.archivedAt ?? b.completedAt ?? b.createdAt);
    if (archivedTimeB !== archivedTimeA) return archivedTimeB - archivedTimeA;

    const createdDiff = parseIsoMs(b.createdAt) - parseIsoMs(a.createdAt);
    if (createdDiff !== 0) return createdDiff;

    return a.agentId.localeCompare(b.agentId);
  }

  const ra = statusSortRank(a.status);
  const rb = statusSortRank(b.status);
  if (ra !== rb) return ra - rb;

  const primaryTimeA =
    a.status === "done"
      ? parseIsoMs(a.completedAt ?? a.statusChangedAt ?? a.createdAt)
      : parseIsoMs(a.statusChangedAt ?? a.createdAt);
  const primaryTimeB =
    b.status === "done"
      ? parseIsoMs(b.completedAt ?? b.statusChangedAt ?? b.createdAt)
      : parseIsoMs(b.statusChangedAt ?? b.createdAt);
  if (primaryTimeB !== primaryTimeA) return primaryTimeB - primaryTimeA;

  const createdDiff = parseIsoMs(b.createdAt) - parseIsoMs(a.createdAt);
  if (createdDiff !== 0) return createdDiff;

  return a.agentId.localeCompare(b.agentId);
}

/**
 * Sorts matter cards according to the selected workspace sort mode:
 * - `"default"`: Unarchived first, grouped by status priority (`waiting_user` > `error` > `review` > `working` > `done`),
 *   ordered by `completedAt` (done) / `statusChangedAt` (active) desc, then `createdAt` desc, `agentId` asc;
 *   archived cards at the end by `archivedAt` desc.
 * - `"created"`: Strictly ordered by `createdAt` desc (newest first), with `agentId` asc as stable tie-breaker.
 * - `"manual"`: Ordered by `manualOrder` index asc; cards not present in `manualOrder` are placed after
 *   manually ordered cards and sorted among themselves using the `"default"` comparator.
 */
export function sortMatterCards(
  matters: readonly MatterCard[],
  sortMode: MatterSortMode = "default",
  manualOrder: readonly string[] = [],
): MatterCard[] {
  const sorted = [...matters];

  if (sortMode === "created") {
    sorted.sort((a, b) => {
      const createdDiff = parseIsoMs(b.createdAt) - parseIsoMs(a.createdAt);
      if (createdDiff !== 0) return createdDiff;
      return a.agentId.localeCompare(b.agentId);
    });
    return sorted;
  }

  if (sortMode === "manual") {
    const orderIndex = new Map<string, number>();
    for (let i = 0; i < manualOrder.length; i += 1) {
      const id = manualOrder[i]?.trim();
      if (id && !orderIndex.has(id)) {
        orderIndex.set(id, i);
      }
    }

    sorted.sort((a, b) => {
      const ia = orderIndex.get(a.matterId) ?? orderIndex.get(a.agentId);
      const ib = orderIndex.get(b.matterId) ?? orderIndex.get(b.agentId);
      if (ia !== undefined && ib !== undefined) {
        return ia - ib;
      }
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return compareDefaultMatterCards(a, b);
    });
    return sorted;
  }

  sorted.sort(compareDefaultMatterCards);
  return sorted;
}
