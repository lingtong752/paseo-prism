import { selectCurrentBatchChildIds } from "./model.ts";
import { completedSpan } from "../../shared/matter-timing.ts";
import type { MatterCard } from "../../shared/matter-contracts";

type TaskStatus = "pending" | "in_progress" | "completed";
interface TaskItem {
  text: string;
  completed: boolean;
  id?: string;
  status?: TaskStatus;
  activeForm?: string;
}

export interface TimelineEntry {
  timestamp: string;
  item: { type: string; items?: readonly TaskItem[] };
  seqEnd?: number;
  turnId?: string;
  epoch?: string;
}

export interface Subtask {
  key: string;
  text: string;
  status: TaskStatus;
  startedAtMs: number | null;
  completedAtMs: number | null;
}

export interface SubtaskTracker {
  tasks: readonly Subtask[];
  timestamp: number;
  // Last reliable sequence survives unsequenced events.
  seq?: number;
  turnId?: string;
  boundary?: string;
  boundaryAtMs?: number;
}

export function taskElapsedMs(task: Subtask, nowMs: number): number | null {
  const end = task.status === "in_progress" ? nowMs : task.completedAtMs;
  if (task.status === "pending" || task.startedAtMs == null || end == null || end < task.startedAtMs) return null;
  return end - task.startedAtMs;
}

// A todo is a full snapshot. Keep only the current list so removed tasks and reused
// IDs in a new plan cannot inherit a duration from the previous plan.
export function extractSubtaskTimelineState(
  entries: readonly TimelineEntry[],
  prevTracker: SubtaskTracker | null | undefined,
  nowMs: number,
) {
  let tracker: SubtaskTracker = prevTracker ?? { tasks: [], timestamp: -Infinity };
  const snapshots = entries
    .filter(e => e.turnId || e.item.type === "user_message" || e.item.type === "todo")
    .map(e => ({ item: e.item, timestamp: Date.parse(e.timestamp), seq: e.seqEnd, turnId: e.turnId }))
    .sort((a, b) => a.timestamp - b.timestamp);
  // Sort numbered slots independently. Comparing mixed pairs by time and other
  // pairs by sequence in a single comparator would violate transitivity.
  const numbered = snapshots.filter(e => e.seq != null).sort((a, b) => a.seq! - b.seq!);
  let index = 0;
  for (const slot of snapshots) {
    const { item: snapshot, timestamp, seq, turnId } = slot.seq == null ? slot : numbered[index++];
    if (seq != null && tracker.seq != null ? seq <= tracker.seq : timestamp < tracker.timestamp) continue;
    const at = Number.isFinite(timestamp) ? timestamp : null;
    const user = snapshot.type === "user_message";
    const changed = !!turnId && turnId !== tracker.turnId;
    const todo = snapshot.type === "todo" && Array.isArray(snapshot.items);
    if (!user && !changed && !todo) continue;
    if (user || changed) {
      tracker = {
        tasks: [], timestamp: at ?? tracker.timestamp, seq: seq ?? tracker.seq,
        turnId, boundary: turnId || JSON.stringify([seq, at]), boundaryAtMs: at ?? undefined,
      };
    }
    if (!todo) continue;
    const items = snapshot.items!;
    const previous = new Map(tracker.tasks.map(task => [task.key, task]));
    const next = new Map<string, Subtask>();
    for (const item of items) {
      const key = item.id ? "id:" + item.id : "text:" + item.text;
      const status = item.completed ? "completed" : item.status ?? "pending";
      const old = previous.get(key);
      const restarted = old?.status === "completed" && status !== "completed";
      const entered = status === "in_progress" && old?.status !== "in_progress";
      const firstStart = restarted ? null : old?.startedAtMs;
      next.set(key, {
        key, status,
        text: status === "in_progress" ? item.activeForm?.trim() || item.text : item.text,
        startedAtMs: firstStart ?? (entered ? at : null),
        completedAtMs: status === "completed" ? (old?.status === "completed" ? old.completedAtMs : at) : null,
      });
    }
    tracker = { ...tracker, tasks: [...next.values()], timestamp: at ?? tracker.timestamp, seq: seq ?? tracker.seq };
  }
  const tasks = tracker.tasks.map(task => ({ ...task, elapsedMs: taskElapsedMs(task, nowMs) }));
  const doneCount = tasks.filter(task => task.status === "completed").length;
  return { tasks, tracker, doneCount, hasUnfinished: doneCount < tasks.length };
}

export function formatCompactElapsed(elapsedMs: number | null | undefined): string {
  if (elapsedMs == null || !Number.isFinite(elapsedMs) || elapsedMs < 0) return "";
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m" + (seconds % 60) + "s";
  return Math.floor(minutes / 60) + "h" + (minutes % 60) + "m";
}

export function computeDefaultSubtasksExpanded(todoCount: number, subCount: number) {
  return todoCount > 0 && (!subCount || (todoCount <= 3 && todoCount + subCount <= 5));
}

export type AgentTone = "running" | "permission" | "error" | "stopped" | "done";
type TurnDetails = Pick<MatterCard, "turnId" | "turnBatchId" | "turnStartedAt" | "turnEndedAt" | "turnOutcome">;

export interface AgentClock {
  turnId?: string;
  turnBatchId?: string;
  turnStartedAtMs?: number;
  turnEndedAtMs?: number;
  observedAtMs?: number;
}

export function isLiveTone(tone: AgentTone) {
  return tone === "running" || tone === "permission";
}

// Owned by the session, outside collapsible rows and permission-specific UI.
// A live snapshot can precede the board push. Never start it on a previous end.
export function agentClock(
  tone: AgentTone, details: TurnDetails | undefined, previous: AgentClock | undefined, now: number,
): AgentClock {
  const live = isLiveTone(tone);
  const turn = live && details?.turnEndedAt ? undefined : details;
  const start = Date.parse(turn?.turnStartedAt ?? "");
  const end = Date.parse(turn?.turnEndedAt ?? "");
  const known = Number.isFinite(start) && start <= now;
  const different = !!((turn?.turnId && previous?.turnId && turn.turnId !== previous.turnId) ||
    (turn?.turnBatchId && previous?.turnBatchId && turn.turnBatchId !== previous.turnBatchId));
  if (live) {
    const same = different ? undefined : previous;
    return {
      turnId: turn?.turnId ?? same?.turnId,
      turnBatchId: turn?.turnBatchId ?? same?.turnBatchId,
      turnStartedAtMs: same?.turnStartedAtMs ?? (known ? start : undefined),
      observedAtMs: same?.observedAtMs ?? now,
    };
  }
  // Keep the current run's identity through delayed (or repeated) old pushes.
  // Only a matching terminal snapshot can turn an observation into a result.
  if (previous?.observedAtMs != null &&
    (different || !turn?.turnEndedAt || (!previous.turnId && end < previous.observedAtMs))) {
    return {
      turnId: previous.turnId, turnBatchId: previous.turnBatchId,
      turnStartedAtMs: previous.turnStartedAtMs, observedAtMs: previous.observedAtMs,
    };
  }
  return {
    turnId: turn?.turnId ?? undefined, turnBatchId: turn?.turnBatchId ?? undefined,
    turnStartedAtMs: known ? start : undefined,
    turnEndedAtMs: known && end >= start && end <= now ? end : undefined,
  };
}

export function rowElapsedMs(row: AgentClock & { tone: AgentTone }, now: number) {
  const live = isLiveTone(row.tone);
  const start = row.turnStartedAtMs ?? (live ? row.observedAtMs : undefined);
  const end = live ? now : row.turnEndedAtMs;
  return start != null && end != null && start <= end && end <= now ? end - start : null;
}

export function executionTotals(tasks: readonly Subtask[], rows: readonly BatchAgent[], now: number) {
  const taskRanges = tasks.map(task => ({
    start: task.startedAtMs, end: task.status === "completed" ? task.completedAtMs : null,
  }));
  const agentRanges = rows.map(row => ({
    start: row.turnStartedAtMs ?? null, end: row.tone === "done" ? row.turnEndedAtMs ?? null : null,
  }));
  return {
    tasks: completedSpan(taskRanges, now),
    agents: completedSpan(agentRanges, now),
    combined: tasks.length && rows.length ? completedSpan([...taskRanges, ...agentRanges], now) : null,
  };
}

export interface BatchAgent extends AgentClock {
  workspaceId?: string;
  id: string;
  parentId: string;
  title: string;
  tone: AgentTone;
  createdAtMs: number;
  archived?: boolean;
  provider?: string | null;
  model?: string | null;
  modeId?: string | null;
  error?: string | null;
}

export function summarizeSubagentBatchPurpose(agents: readonly Pick<BatchAgent, "tone" | "title">[]) {
  const active = agents.filter(a => a.tone !== "done" && a.tone !== "stopped");
  return {
    title: (active.length ? active : agents).slice(0, 2).map(a => a.title).join(" · "),
    running: active.filter(a => a.tone === "running").length,
    approvals: active.filter(a => a.tone === "permission").length,
    errors: active.filter(a => a.tone === "error").length,
  };
}

export interface TreeRow extends BatchAgent {
  depth: 1 | 2;
  isLastSibling: boolean;
  hasContinuingL1Trunk: boolean;
  branchTone: AgentTone;
  trunkTone: AgentTone;
  childTone?: AgentTone;
}

// Compute the strongest remaining signal once per sibling list, from the end.
function remainingTones(siblings: readonly BatchAgent[]) {
  const rank = { done: 0, stopped: 0, running: 1, error: 2, permission: 3 };
  const tones: AgentTone[] = [];
  let strongest: AgentTone = "done";
  for (let i = siblings.length - 1; i >= 0; i--) {
    const tone = siblings[i].tone;
    if (rank[tone] > rank[strongest]) strongest = tone;
    tones[i] = strongest;
  }
  return tones;
}

export function agentElapsedMs(
  tone: AgentTone, now: number, sampledStart: string | null, observedAt: number | null,
  completedAt?: string | null, cardStart?: string | null,
): number | null {
  const start = Date.parse(sampledStart ?? "");
  if (isLiveTone(tone)) {
    const anchor = Number.isFinite(start) && start <= now ? start : observedAt;
    return anchor != null && now >= anchor ? now - anchor : null;
  }
  // Only a sampled active turn can supply a completed interval. An observation
  // time is a lower bound, and a board record may still describe the prior turn.
  const end = Date.parse(completedAt ?? "");
  if (tone !== "done" || !(end >= start && end <= now) || Date.parse(cardStart ?? "") !== start) return null;
  return end - start;
}

export function buildNestedSubagentBatchTree(
  rootId: string,
  agents: readonly BatchAgent[],
  trackedIds: ReadonlySet<string> = new Set(),
  keepFinished = false,
  previousBatch: ReadonlySet<string> = new Set(),
): TreeRow[] {
  const visible = agents.filter(a => !a.archived);
  const byParent = new Map<string, BatchAgent[]>();
  for (const a of visible) {
    const siblings = byParent.get(a.parentId) ?? [];
    siblings.push(a);
    byParent.set(a.parentId, siblings);
  }
  const children = (id: string) => byParent.get(id) ?? [];
  const roots = children(rootId);
  const active = (a: BatchAgent) => isLiveTone(a.tone) || a.tone === "error";
  const dispatch = (a: BatchAgent) => Math.max(a.createdAtMs, a.turnStartedAtMs ?? a.observedAtMs ?? 0);
  // Anchor old, idle parents at their live child's dispatch time. Never let
  // the age of a reused session pull years of unrelated siblings into view.
  const candidates = roots.flatMap(parent => {
    const nested = children(parent.id);
    const live = nested.filter(active);
    const anchor = !active(parent) && live.length
      ? Math.min(...live.map(dispatch)) : dispatch(parent);
    return [
      { id: parent.id, isActive: active(parent) || live.length > 0, archived: false,
        createdAtMs: anchor, updatedAtMs: anchor },
      ...nested.map(child => ({
        id: child.id, isActive: active(child), archived: false,
        createdAtMs: dispatch(child), updatedAtMs: dispatch(child),
      })),
    ];
  });
  // Carry finished siblings only while a previously tracked agent is still active.
  const continuous = visible.some(a => active(a) && trackedIds.has(a.id));
  const selected = selectCurrentBatchChildIds({
    candidates: candidates.filter(c => c.isActive ||
      (!previousBatch.has(c.id) && (continuous || !trackedIds.has(c.id)))),
    trackedIds: continuous ? trackedIds : new Set(),
  });
  const ids = selected.totalCount ? new Set(selected.orderedIds) : keepFinished ? trackedIds : new Set<string>();
  const byTime = (a: BatchAgent, b: BatchAgent) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id);
  const batch = roots.filter(a => ids.has(a.id)).sort(byTime);
  const trunks = remainingTones(batch);
  const rows: TreeRow[] = [];
  batch.forEach((parent, i) => {
    const next = batch[i + 1];
    const nested = children(parent.id).filter(a => ids.has(a.id)).sort(byTime);
    const trunkTone = trunks[i + 1] ?? "done";
    const branches = remainingTones(nested);
    rows.push({ ...parent, depth: 1, isLastSibling: !next, hasContinuingL1Trunk: !!next,
      branchTone: parent.tone, trunkTone, childTone: branches[0] });
    nested.forEach((child, j) => rows.push({ ...child, depth: 2,
      isLastSibling: j === nested.length - 1, hasContinuingL1Trunk: !!next,
      branchTone: child.tone, trunkTone, childTone: branches[j + 1] }));
  });
  return rows;
}

// A collapsed tree still exposes every approval as a self-contained row.
export function visibleTreeRows(rows: readonly TreeRow[], expanded: boolean): readonly TreeRow[] {
  if (expanded) return rows;
  const approvals = rows.filter(r => r.tone === "permission");
  return approvals.map((row, i) => ({ ...row, depth: 1, isLastSibling: i === approvals.length - 1,
    hasContinuingL1Trunk: i < approvals.length - 1, trunkTone: "permission", childTone: undefined }));
}

export interface SessionBatch {
  boundary?: string;
  rows: TreeRow[];
  prior: Set<string>;
}

export function sessionBatch(
  rootId: string, agents: readonly BatchAgent[], previous: SessionBatch,
  boundary?: string, boundaryAtMs?: number,
): SessionBatch {
  const old = new Map(previous.rows.map(row => [row.id, row]));
  // Keep the path to a live worker even if its parent finished in an older turn.
  const liveParents = new Set(agents.filter(a => !a.archived && isLiveTone(a.tone)).map(a => a.parentId));
  const current = agents.filter(a => !a.archived && (isLiveTone(a.tone) || liveParents.has(a.id) ||
    boundaryAtMs == null || a.turnEndedAtMs == null || a.turnEndedAtMs >= boundaryAtMs));
  const active = current.filter(a => isLiveTone(a.tone) || a.tone === "error");
  const continuous = active.some(a => {
    const earlier = old.get(a.id);
    return earlier && earlier.workspaceId === a.workspaceId &&
      (isLiveTone(earlier.tone) || earlier.tone === "error") &&
      (!earlier.turnId || !a.turnId || earlier.turnId === a.turnId);
  });
  const retain = (previous.boundary === boundary || previous.boundary == null) && (!active.length || continuous);
  const tracked = retain ? new Set(old.keys()) : new Set<string>();
  const prior = new Set(previous.prior);
  if (!retain) for (const id of old.keys()) prior.add(id);
  for (const agent of active) prior.delete(agent.id);

  // Restore a short batch that finished before the footer mounted, but only
  // with explicit membership and timing evidence from this parent turn.
  if (!active.length && boundaryAtMs != null) {
    const finished = current.filter(a => a.turnBatchId && a.turnStartedAtMs != null &&
      a.turnStartedAtMs >= boundaryAtMs && a.turnEndedAtMs != null && !prior.has(a.id));
    const latest = finished.filter(a => a.parentId === rootId)
      .sort((a, b) => b.turnEndedAtMs! - a.turnEndedAtMs!)[0];
    if (latest && (!tracked.size || previous.rows.every(row =>
        !isLiveTone(row.tone) && (row.turnEndedAtMs ?? Infinity) < latest.turnEndedAtMs!))) {
      tracked.clear();
      for (const a of finished) if (a.turnBatchId === latest.turnBatchId) tracked.add(a.id);
      for (const a of finished) if (tracked.has(a.parentId)) tracked.add(a.id);
    }
  }
  // Explicit batch membership takes priority over dispatch times.
  const batches = new Map<string, Set<string>>();
  for (const a of active) {
    if (!a.turnBatchId) continue;
    const ids = batches.get(a.parentId) ?? new Set<string>();
    ids.add(a.turnBatchId);
    batches.set(a.parentId, ids);
  }
  for (const a of current) {
    const ids = batches.get(a.parentId);
    if (!ids || !a.turnBatchId) continue;
    if (ids.has(a.turnBatchId)) {
      prior.delete(a.id);
      tracked.add(a.id);
    } else prior.add(a.id);
  }
  return { boundary, prior, rows: buildNestedSubagentBatchTree(rootId, current, tracked, true, prior) };
}

export function canApproveInline(
  requests: readonly { id: string; kind: string }[],
  expectedId?: string | null,
): boolean {
  const request = requests[0];
  return typeof expectedId === "string" && expectedId.trim().length > 0 &&
    requests.length === 1 && request?.kind === "tool" && request.id === expectedId;
}

type PermissionSample = {
  id: string; kind: string; description?: string | null; title?: string | null; name?: string | null;
  input?: unknown; detail?: unknown; mcp?: unknown; provider?: string; actions?: readonly unknown[];
};
export interface ApprovalBinding {
  requestId: string;
  kind: string;
  detail: string;
  fingerprint: string;
}

// Canonical JSON stays in memory. Keep array order and every argument, never compare a truncated preview.
function canonical(value: unknown, depth = 0): string {
  if (depth > 24) throw new Error("Nested operation");
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(v => canonical(v, depth + 1)).join(",") + "]";
  if (typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error("Invalid operation");
  }
  return "{" + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key], depth + 1)).join(",") + "}";
}

function hasOperationArguments(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOperationArguments);
  if (value && typeof value === "object") return Object.entries(value).some(([key, v]) =>
    !["type", "name", "label", "title", "description", "icon", "output"].includes(key) && hasOperationArguments(v));
  return typeof value === "string" ? !!value.trim() : value != null;
}

export function sampleApproval(requests: readonly PermissionSample[]): ApprovalBinding | null {
  if (requests.length !== 1) return null;
  const { id, kind, description, title, name, input, detail, mcp, provider, actions } = requests[0];
  if (!id.trim() || kind !== "tool" || !name?.trim() || actions?.length) return null;
  try {
    const operation = { input: input ?? null, detail: detail ?? null };
    const fingerprint = canonical([name, title ?? null, description ?? null, operation, mcp ?? null, provider ?? null]);
    // A tool label or generic description alone cannot show what will run.
    if (!hasOperationArguments(operation) || fingerprint.length > 2000) return null;
    const display = [name.trim(), title?.trim(), description?.trim(),
      mcp && canonical(mcp), input && canonical(input), detail && canonical(detail)].filter(Boolean).join(" · ");
    return { requestId: id, kind, fingerprint, detail: display };
  } catch {
    return null;
  }
}

export function boundApproval(sample: ApprovalBinding | null, permissionId?: string | null) {
  if (!sample || sample.kind !== "tool" || !sample.requestId.trim() || !sample.detail.trim() || !sample.fingerprint) return null;
  return permissionId == null || permissionId === sample.requestId ? sample : null;
}

export function matchesApproval(binding: ApprovalBinding, requests: readonly PermissionSample[]) {
  const current = sampleApproval(requests);
  return binding.kind === "tool" && canApproveInline(requests, binding.requestId) &&
    !!current && current.fingerprint === binding.fingerprint && current.detail === binding.detail;
}

export function createPanelLock() {
  let held = false;
  return {
    async run(action: () => Promise<void>) {
      if (held) return false;
      held = true;
      try { await action(); return true; }
      finally { held = false; }
    },
  };
}

interface StopSnapshot {
  id: string;
  workspaceId?: string | null;
  status: string;
  activeTurn?: { turnId: string } | null;
  backgroundWork?: { count: number };
  pendingPermissions?: readonly unknown[];
  nextTurnPending?: boolean;
}
export function foregroundTurn(agent: StopSnapshot | undefined, id: string, workspaceId: string) {
  if (agent?.id !== id || agent.workspaceId !== workspaceId || agent.status !== "running" ||
    agent.pendingPermissions?.length) return null;
  return agent.activeTurn?.turnId?.trim() ? agent.activeTurn.turnId : null;
}

export function confirmedStopped(agent: StopSnapshot | undefined, id: string, workspaceId: string) {
  return agent?.id === id && agent.workspaceId === workspaceId &&
    (agent.status === "idle" || agent.status === "closed") &&
    !agent.activeTurn && !agent.nextTurnPending && !agent.backgroundWork?.count && !agent.pendingPermissions?.length;
}
