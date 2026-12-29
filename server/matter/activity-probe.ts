import { completionDigest } from "../../shared/matter-summary.ts";
import {
  buildAgentTree,
  collectDescendants,
  isAgentRunning,
  isAgentSelfRecoveredFromError,
  isCompanionHelperAgent,
  pickPrimaryMatterNode,
  resolveMatterGroupPeerMode,
} from "./board-engine.ts";
import type { MatterBoardStore, PersistedMatterRecord } from "./store.ts";
import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import type { MatterGeneratedMessage } from "../../shared/matter-contracts";

export interface LiveActivity {
  readonly text: string;
  readonly message?: MatterGeneratedMessage;
}

export interface ProbedActivity {
  readonly turnId: string | null;
  readonly activity: LiveActivity | null;
  readonly fetchedAt: number;
  readonly lastActivityAt: string | null;
  readonly unchangedCount: number;
  readonly ttlMs: number;
}

export interface CollectActivityProbeOptions {
  readonly eligibleAgentIds?: ReadonlySet<string>;
  readonly keepStreams?: boolean;
  readonly pruneStreams?: boolean;
}

export interface LiveActivityStreamTrackerOptions {
  readonly onActivityChange?: (
    agentId: string,
    workspaceIds: ReadonlySet<string>,
    activity: LiveActivity | null,
  ) => void;
  readonly fallbackProbe?: RunningActivityProbe;
}

export interface SelectActivityProbeCandidatesOptions {
  readonly workspaceId?: string;
  readonly focusedAgentIds?: readonly (string | null | undefined)[];
  readonly allAgents?: readonly PaseoAgent[];
  readonly hostCache?: { getAgent?(id: string): PaseoAgent | undefined };
}

const PROBE_BACKOFF_STEPS_MS = [5_000, 10_000, 15_000] as const;
const MAX_CONCURRENT_PROBES = 4;

type AgentTreeNode = ReturnType<typeof buildAgentTree>["topLevelNodes"][number];

function collapseLine(raw: string, maxChars = 96): string {
  const oneLine = raw
    .replace(/```[\s\S]*?```/g, "…")
    .replace(/\s+/g, " ")
    .trim();
  if (!oneLine) return "";
  const chars = Array.from(oneLine);
  return chars.length <= maxChars ? oneLine : `${chars.slice(0, maxChars - 1).join("")}…`;
}

function summarizeToolCall(item: Record<string, unknown>): LiveActivity {
  const name =
    (typeof item.name === "string" && item.name.trim()) ||
    (typeof item.toolName === "string" && item.toolName.trim()) ||
    "tool";
  const input =
    (item.input && typeof item.input === "object" ? (item.input as Record<string, unknown>) : null) ??
    (item.arguments && typeof item.arguments === "object"
      ? (item.arguments as Record<string, unknown>)
      : null);

  if (input) {
    if (typeof input.command === "string" && input.command.trim()) {
      const command = collapseLine(input.command, 78);
      return { text: `运行 ${command}`, message: { key: "activityRun", values: { command } } };
    }
    if (typeof input.path === "string" && input.path.trim()) {
      const shortPath = input.path.split("/").slice(-2).join("/");
      if (/edit|write/i.test(name)) {
        return { text: `编辑 ${shortPath}`, message: { key: "activityEdit", values: { path: shortPath } } };
      }
      if (/read/i.test(name)) {
        return { text: `读取 ${shortPath}`, message: { key: "activityRead", values: { path: shortPath } } };
      }
      return { text: `${name} ${shortPath}`, message: { key: "activityFile", values: { tool: name, path: shortPath } } };
    }
    if (typeof input.query === "string" && input.query.trim()) {
      const query = collapseLine(input.query, 68);
      return { text: `搜索 ${query}`, message: { key: "activitySearch", values: { query } } };
    }
    if (typeof input.prompt === "string" && input.prompt.trim()) {
      const prompt = collapseLine(input.prompt, 68);
      return { text: `派发 ${prompt}`, message: { key: "activityDelegate", values: { prompt } } };
    }
  }

  return { text: `执行 ${name}`, message: { key: "activityTool", values: { tool: name } } };
}

/**
 * Pure extractor: turns the latest projected timeline entries of a running subagent
 * into a concise T3-style 1-line live activity string (tool command or latest reply line).
 */
export function extractLiveActivityFromEntries(
  entries: readonly { turnId?: string | null; item?: object }[],
  turnId?: string | null,
): LiveActivity | null {
  if (turnId === null) return null;
  const expected = turnId ?? entries.at(-1)?.turnId;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item as Record<string, unknown> | undefined;
    if (item?.type === "user_message" || entries[i]?.turnId !== expected) break;
    if (!item || typeof item !== "object") continue;
    const type = item.type;
    if (type === "tool_call") {
      return summarizeToolCall(item);
    }
    if (type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      const line = collapseLine(item.text, 92);
      if (line) return { text: line };
    }
  }
  return null;
}

// Read only the final reply in this turn. The legacy excerpt field carries
// the same concise text so older clients also avoid rendering raw Markdown.
export function extractCompletionConclusion(
  entries: readonly { turnId?: string | null; item?: object }[],
  turnId?: string | null,
): { headline: string; excerpt: string } | null {
  if (turnId === null) return null;
  const expected = turnId ?? entries.at(-1)?.turnId;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item as Record<string, unknown> | undefined;
    if (item?.type === "user_message" || entries[i]?.turnId !== expected) break;
    if (!item || typeof item !== "object") continue;
    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      const headline = completionDigest(item.text);
      return headline ? { headline, excerpt: headline } : null;
    }
  }
  return null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function normalizeStatus(status: string | undefined): string {
  switch (status) {
    case "initializing":
    case "idle":
    case "running":
    case "error":
    case "closed":
      return status;
    default:
      return "idle";
  }
}

function hasExplicitMatterReport(persisted: PersistedMatterRecord | undefined): boolean {
  if (!persisted) return false;
  return Boolean(
    persisted.reportedAt ||
    persisted.reportedStatus ||
    nonEmptyString(persisted.title) ||
    nonEmptyString(persisted.stage) ||
    nonEmptyString(persisted.summary) ||
    typeof persisted.progress === "number" ||
    persisted.needsUser === true ||
    nonEmptyString(persisted.needsUserReason) ||
    nonEmptyString(persisted.recommendation),
  );
}

function isNodeCardArchived(
  node: AgentTreeNode,
  persisted: PersistedMatterRecord | undefined,
): boolean {
  const paseoArchived = node.archived;
  const revivedFromNativeUnarchive =
    !paseoArchived &&
    persisted?.archived === true &&
    (isAgentRunning(node.agent) ||
      parseIsoMs(node.lastActivityAt) > parseIsoMs(persisted.archivedAt));
  return paseoArchived || (persisted?.archived === true && !revivedFromNativeUnarchive);
}

function findRootAncestor(
  agentId: string,
  nodesById: ReadonlyMap<string, AgentTreeNode>,
): string | null {
  let current: AgentTreeNode | undefined = nodesById.get(agentId);
  const visited = new Set<string>();
  while (current?.effectiveParentId && !visited.has(current.id)) {
    visited.add(current.id);
    const parent = nodesById.get(current.effectiveParentId);
    if (!parent) break;
    current = parent;
  }
  return current?.id ?? null;
}

function hasPendingPermissionOrError(
  node: AgentTreeNode,
  ackAt: string | null,
): boolean {
  const livePerms = node.agent.pendingPermissions ?? [];
  const hookPermCount = node.runtime?.pendingPermissions
    ? Object.keys(node.runtime.pendingPermissions).length
    : 0;
  if (livePerms.length > 0 || hookPermCount > 0 || node.agent.attentionReason === "permission") {
    return true;
  }
  if (node.agent.status === "error") return true;
  if (isAgentSelfRecoveredFromError(node.agent, node.runtime)) return false;
  if (node.agent.attentionReason === "error") return true;
  if (node.runtime?.lastTurnOutcome && node.runtime.lastTurnOutcome !== "failed") {
    return false;
  }
  const lastError =
    (node.runtime?.lastTurnOutcome === "failed" ? nonEmptyString(node.runtime.lastError) : null) ??
    nonEmptyString(node.agent.lastError);
  if (!lastError) return false;
  if (!ackAt) return true;
  const errorTs =
    (node.runtime?.lastTurnOutcome === "failed"
      ? (node.runtime.lastErrorAt ?? node.runtime.turnEndedAt)
      : null) ??
    node.agent.updatedAt ??
    node.lastActivityAt;
  return parseIsoMs(errorTs) > parseIsoMs(ackAt);
}

function hasReportedSummary(
  node: AgentTreeNode,
  persisted: PersistedMatterRecord | undefined,
): boolean {
  const priorAutoSummary = Boolean(persisted?.autoSummary && node.agent.activeTurn && !node.runtime);
  const hasLiveFailedTurn =
    node.runtime?.lastTurnOutcome === "failed" &&
    !isAgentSelfRecoveredFromError(node.agent, node.runtime);
  const reportedSummary =
    hasLiveFailedTurn
      ? nonEmptyString(node.runtime?.lastError)
      : priorAutoSummary
        ? null
        : nonEmptyString(persisted?.summary);
  return reportedSummary !== null;
}

/**
 * Selects only the running L1 matter-card primary agents whose board summary will
 * actually consume `liveActivities` (non-helper, non-archived, no reportedSummary,
 * excluding L0 roots and L2/L3 sub-workers).
 */
export function selectActivityProbeCandidates(
  agents: readonly PaseoAgent[],
  store: MatterBoardStore,
  options?: SelectActivityProbeCandidatesOptions,
): ReadonlySet<string> {
  const visibleAgents = agents.filter((agent) => !isCompanionHelperAgent(agent));
  if (visibleAgents.length === 0) return new Set();

  const { nodesById, childrenByParent, topLevelNodes: roots } = buildAgentTree(visibleAgents, store, {
    allAgents: options?.allAgents,
    hostCache: options?.hostCache,
  });
  const workspaceId = options?.workspaceId;
  const topLevelNodes = workspaceId
    ? roots.filter((node) => node.agent.workspaceId === workspaceId)
    : roots;
  const prefs = workspaceId ? store.getWorkspacePrefs(workspaceId) : null;

  const eligibleRoots = new Set<string>();
  const scoredRoots: Array<{ agentId: string; score: number; lastActivityAt: string }> = [];
  for (const node of topLevelNodes) {
    const directChildren = childrenByParent.get(node.id) ?? [];
    const descendants = collectDescendants(node.id, childrenByParent);
    if (
      node.role !== "lead" &&
      !isNodeCardArchived(node, store.getMatter(node.id)) &&
      descendants.some(({ node: desc }) => !isNodeCardArchived(desc, store.getMatter(desc.id)))
    ) {
      eligibleRoots.add(node.id);
    }
    const hasLeadChild = directChildren.some((child) => child.role === "lead");
    const isMarkedRoot =
      node.role === "root" ||
      node.role === "l0" ||
      descendants.some(({ node: desc }) => desc.rootHintId === node.id);
    const score =
      (directChildren.length > 0 ? 1000 : 0) +
      (isMarkedRoot ? 500 : 0) +
      (hasLeadChild ? 300 : 0) +
      directChildren.length * 40 +
      descendants.length * 10 +
      (node.archived ? -2000 : 0);
    scoredRoots.push({ agentId: node.id, score, lastActivityAt: node.lastActivityAt });
  }
  scoredRoots.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return parseIsoMs(right.lastActivityAt) - parseIsoMs(left.lastActivityAt);
  });
  const defaultEligibleRootId =
    scoredRoots.find((candidate) => eligibleRoots.has(candidate.agentId))?.agentId ?? null;

  const matterNodeMap = new Map<string, AgentTreeNode>();
  const addMatterNodes = (nodes: readonly AgentTreeNode[]) => {
    for (const node of nodes) matterNodeMap.set(node.id, node);
  };

  if (prefs?.viewMode === "all_top_level") {
    addMatterNodes(topLevelNodes);
  } else if (
    prefs?.viewMode === "root" &&
    prefs.selectedRootAgentId &&
    nodesById.get(prefs.selectedRootAgentId)?.agent.workspaceId === workspaceId
  ) {
    addMatterNodes(childrenByParent.get(prefs.selectedRootAgentId) ?? []);
  } else if (eligibleRoots.size > 0) {
    if (options?.focusedAgentIds && options.focusedAgentIds.length > 0) {
      const resolvedRootIds = new Set<string>();
      for (const focusedId of options.focusedAgentIds) {
        let rootId: string | null = null;
        if (focusedId && nodesById.has(focusedId)) {
          const ancestorId = findRootAncestor(focusedId, nodesById);
          if (ancestorId && eligibleRoots.has(ancestorId)) {
            rootId = ancestorId;
          }
        }
        const chosen = rootId ?? defaultEligibleRootId;
        if (chosen) resolvedRootIds.add(chosen);
      }
      for (const rootId of resolvedRootIds) {
        addMatterNodes(childrenByParent.get(rootId) ?? []);
      }
    } else {
      for (const rootId of eligibleRoots) {
        addMatterNodes(childrenByParent.get(rootId) ?? []);
      }
    }
  } else {
    const activeTopLevelNodes = topLevelNodes.filter((node) => {
      if (normalizeStatus(node.agent.status) === "closed") return false;
      const persisted = store.getMatter(node.id);
      if (persisted?.hidden === true) return false;
      return !isNodeCardArchived(node, persisted);
    });
    const soleActiveNode = activeTopLevelNodes.length === 1 ? activeTopLevelNodes[0] : null;
    const solePersisted = soleActiveNode ? store.getMatter(soleActiveNode.id) : undefined;
    const isStandaloneImplicitRoot = Boolean(
      soleActiveNode &&
      soleActiveNode.role !== "lead" &&
      !hasExplicitMatterReport(solePersisted) &&
      !hasPendingPermissionOrError(soleActiveNode, solePersisted?.attentionAckAt ?? null),
    );
    if (!isStandaloneImplicitRoot) {
      addMatterNodes(topLevelNodes);
    }
  }

  const matterGroups = new Map<string, AgentTreeNode[]>();
  for (const node of matterNodeMap.values()) {
    const key = node.explicitMatterId ?? node.id;
    const group = matterGroups.get(key);
    if (group) group.push(node);
    else matterGroups.set(key, [node]);
  }

  const eligible = new Set<string>();
  for (const [matterId, groupNodes] of matterGroups) {
    const persisted = store.getMatter(matterId) ?? store.getMatter(groupNodes[0].id);
    const { isPeerWorkerGroup } = resolveMatterGroupPeerMode(
      groupNodes,
      childrenByParent,
      persisted,
      nodesById,
    );
    const candidates = isPeerWorkerGroup
      ? groupNodes
      : [pickPrimaryMatterNode(groupNodes, persisted)];
    for (const candidate of candidates) {
      if (isNodeCardArchived(candidate, persisted)) continue;
      if (!isAgentRunning(candidate.agent)) continue;
      if (hasReportedSummary(candidate, persisted)) continue;
      eligible.add(candidate.id);
    }
  }
  return eligible;
}

function agentActivityMarker(agent: PaseoAgent): string | null {
  const candidates = [
    agent.updatedAt,
    agent.lastUserMessageAt,
    agent.attentionTimestamp,
    agent.activeTurn?.startedAt,
    (agent as { lastActivityAt?: string | null }).lastActivityAt,
  ];
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const value of candidates) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) {
      if (ms > latestMs) {
        latestMs = ms;
        latest = trimmed;
      }
    } else if (!latest) {
      latest = trimmed;
    }
  }
  return latest;
}

function activityFingerprint(activity: LiveActivity | null): string {
  if (!activity) return "";
  return JSON.stringify([activity.text, activity.message ?? null]);
}

/**
 * Throttled per-agent cache that probes currently `running` agents with adaptive
 * unchanged backoff (5s -> 10s -> 15s) and instant reset on turn or activity changes.
 * Idle/finished/archived and ineligible agents incur zero daemon calls.
 */
export class RunningActivityProbe {
  private readonly cacheByWorkspace = new Map<string, Map<string, ProbedActivity>>();
  private readonly inFlight = new Map<string, Promise<ProbedActivity>>();

  dropWorkspace(workspaceId: string): void {
    this.cacheByWorkspace.delete(workspaceId);
  }

  async collectForRunningAgents(
    paseo: PaseoApi,
    workspaceId: string,
    agents: readonly PaseoAgent[],
    nowMs?: number,
    options?: CollectActivityProbeOptions,
  ): Promise<ReadonlyMap<string, LiveActivity>> {
    const eligibleAgentIds = options?.eligibleAgentIds;
    const pruneStreams = options?.pruneStreams !== false;
    const running = agents.filter(
      (agent) =>
        isAgentRunning(agent) &&
        !isCompanionHelperAgent(agent) &&
        (!eligibleAgentIds || eligibleAgentIds.has(agent.id)),
    );
    const keyOf = (a: PaseoAgent) => JSON.stringify([workspaceId, a.id, a.activeTurn?.turnId ?? null]);
    const active = new Set(running.map(keyOf));
    const cache = this.cacheByWorkspace.get(workspaceId) ?? new Map<string, ProbedActivity>();
    if (pruneStreams) {
      for (const key of cache.keys()) if (!active.has(key)) cache.delete(key);
    }
    if (!running.length) {
      if (pruneStreams) {
        this.dropWorkspace(workspaceId);
      }
      return new Map();
    }
    this.cacheByWorkspace.set(workspaceId, cache);

    const out = new Map<string, LiveActivity>();
    const probe = async (agent: PaseoAgent) => {
      const turnId = agent.activeTurn?.turnId ?? null;
      const activityMarker = agentActivityMarker(agent);
      const key = keyOf(agent);
      const prior = cache.get(key);
      const activityMarkerChanged = prior !== undefined && activityMarker !== prior.lastActivityAt;
      const now = nowMs ?? Date.now();
      if (prior && !activityMarkerChanged && now - prior.fetchedAt < prior.ttlMs) {
        if (prior.activity) out.set(agent.id, prior.activity);
        return;
      }
      // An older turn may still be settling while callers switch between snapshots.
      let pending = this.inFlight.get(key);
      if (!pending) {
        pending = Promise.resolve().then(async () => {
          let activity: LiveActivity | null = null;
          let failed = false;
          try {
            const res = await paseo.agents.ref(agent.id).timeline.refetch({
              direction: "tail", projection: "projected", limit: 4,
            });
            if (!res.error) {
              activity = extractLiveActivityFromEntries(res.entries, turnId);
            } else {
              failed = true;
            }
          } catch {
            // Cache a short negative result on failure too.
            failed = true;
          }
          const unchanged =
            prior !== undefined &&
            !activityMarkerChanged &&
            !failed &&
            activityFingerprint(activity) === activityFingerprint(prior.activity);
          const unchangedCount = unchanged ? prior.unchangedCount + 1 : 0;
          const ttlMs =
            PROBE_BACKOFF_STEPS_MS[Math.min(unchangedCount, PROBE_BACKOFF_STEPS_MS.length - 1)];
          const result: ProbedActivity = {
            turnId,
            activity,
            fetchedAt: nowMs ?? Date.now(),
            lastActivityAt: activityMarker,
            unchangedCount,
            ttlMs,
          };
          cache.set(key, result);
          return result;
        }).finally(() => this.inFlight.delete(key));
        this.inFlight.set(key, pending);
      }
      const result = await pending;
      if (result.activity) out.set(agent.id, result.activity);
    };
    for (let i = 0; i < running.length; i += MAX_CONCURRENT_PROBES) {
      await Promise.all(running.slice(i, i + MAX_CONCURRENT_PROBES).map(probe));
    }
    return out;
  }
}

interface TimelineStreamEventEnvelope {
  readonly agentId?: string;
  readonly event?: {
    readonly type?: string;
    readonly turnId?: string | null;
    readonly item?: object;
    readonly nextTurnPending?: boolean;
  };
}

interface TimelineStreamSubscription {
  (): void;
  readonly ready?: Promise<unknown>;
}

interface SubscribableTimelineHandle {
  refetch?: PaseoApi["agents"]["ref"] extends (id: string) => { timeline: infer T }
    ? T extends { refetch: infer R }
      ? R
      : never
    : never;
  subscribe: (handler: (message: TimelineStreamEventEnvelope) => void) => TimelineStreamSubscription | (() => void);
}

interface ActiveActivityStream {
  readonly agentId: string;
  readonly workspaces: Set<string>;
  paseo: PaseoApi;
  turnId: string | null;
  activity: LiveActivity | null;
  fingerprint: string;
  unsubscribe: () => void;
  hydrated: boolean;
  hydratingPromise: Promise<void> | null;
  liveEventVersion: number;
  disposed: boolean;
}

function resolveSubscribableTimeline(paseo: PaseoApi, agentId: string): SubscribableTimelineHandle | null {
  try {
    const handle = paseo.agents.ref(agentId);
    const timeline = handle?.timeline as Partial<SubscribableTimelineHandle> | undefined;
    if (timeline && typeof timeline.subscribe === "function") {
      return timeline as SubscribableTimelineHandle;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Event-driven live activity tracker for running L1 matter cards without reportedSummary.
 * Uses `timeline.subscribe` with a single `limit: 4` cold-start hydration when available,
 * and seamlessly falls back to `RunningActivityProbe` when the host/mock lacks streaming support.
 */
export class LiveActivityStreamTracker {
  private readonly streams = new Map<string, ActiveActivityStream>();
  private readonly fallbackProbe: RunningActivityProbe;
  private readonly onActivityChange?: LiveActivityStreamTrackerOptions["onActivityChange"];
  private disposed = false;

  constructor(options?: LiveActivityStreamTrackerOptions) {
    this.onActivityChange = options?.onActivityChange;
    this.fallbackProbe = options?.fallbackProbe ?? new RunningActivityProbe();
  }

  getActiveStreamCount(): number {
    return this.streams.size;
  }

  getActiveStreamAgentIds(): string[] {
    return [...this.streams.keys()];
  }

  getCachedActivity(agentId: string): LiveActivity | null {
    return this.streams.get(agentId)?.activity ?? null;
  }

  releaseAgent(agentId: string): void {
    const entry = this.streams.get(agentId);
    if (!entry) return;
    this.streams.delete(agentId);
    entry.disposed = true;
    try {
      entry.unsubscribe();
    } catch {
      // ignore teardown errors
    }
  }

  dropWorkspace(workspaceId: string): void {
    this.fallbackProbe.dropWorkspace(workspaceId);
    for (const [agentId, entry] of [...this.streams.entries()]) {
      entry.workspaces.delete(workspaceId);
      if (entry.workspaces.size === 0) {
        this.releaseAgent(agentId);
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const agentId of [...this.streams.keys()]) {
      this.releaseAgent(agentId);
    }
  }

  private updateEntryActivity(
    entry: ActiveActivityStream,
    nextActivity: LiveActivity | null,
    notify: boolean,
  ): void {
    if (this.disposed || entry.disposed) return;
    const nextFingerprint = activityFingerprint(nextActivity);
    if (nextFingerprint === entry.fingerprint) return;
    entry.activity = nextActivity;
    entry.fingerprint = nextFingerprint;
    if (notify && entry.workspaces.size > 0) {
      this.onActivityChange?.(entry.agentId, new Set(entry.workspaces), nextActivity);
    }
  }

  private hydrateStream(entry: ActiveActivityStream, notifyOnChange: boolean): Promise<void> {
    if (this.disposed || entry.disposed) return Promise.resolve();
    if (entry.hydratingPromise) return entry.hydratingPromise;
    const versionBefore = entry.liveEventVersion;
    const expectedTurnId = entry.turnId;
    const task = Promise.resolve()
      .then(async () => {
        try {
          const timeline = entry.paseo?.agents?.ref?.(entry.agentId)?.timeline;
          if (!timeline || typeof timeline.refetch !== "function") {
            entry.hydrated = true;
            return;
          }
          const response = await timeline.refetch({
            direction: "tail",
            projection: "projected",
            limit: 4,
          });
          if (this.disposed || entry.disposed) return;
          entry.hydrated = true;
          if (entry.liveEventVersion !== versionBefore || entry.turnId !== expectedTurnId) {
            return;
          }
          if (!response?.error && Array.isArray(response?.entries)) {
            const extracted = extractLiveActivityFromEntries(response.entries, expectedTurnId);
            this.updateEntryActivity(entry, extracted, notifyOnChange);
          }
        } catch {
          entry.hydrated = true;
        }
      })
      .finally(() => {
        if (entry.hydratingPromise === task) {
          entry.hydratingPromise = null;
        }
      });
    entry.hydratingPromise = task;
    return task;
  }

  private handleStreamEvent(entry: ActiveActivityStream, message: TimelineStreamEventEnvelope): void {
    if (this.disposed || entry.disposed || !message?.event) return;
    const event = message.event;
    switch (event.type) {
      case "timeline": {
        const item = event.item as Record<string, unknown> | undefined;
        if (!item || typeof item !== "object") return;
        const incomingTurnId =
          typeof event.turnId === "string" && event.turnId.length > 0 ? event.turnId : null;
        if (incomingTurnId && entry.turnId !== null && incomingTurnId !== entry.turnId) {
          entry.turnId = incomingTurnId;
        }
        const effectiveTurnId = incomingTurnId ?? entry.turnId;
        if (item.type === "user_message") {
          if (incomingTurnId) {
            entry.turnId = incomingTurnId;
          }
          entry.liveEventVersion += 1;
          this.updateEntryActivity(entry, null, true);
          return;
        }
        const extracted = extractLiveActivityFromEntries(
          [{ turnId: effectiveTurnId ?? undefined, item }],
          effectiveTurnId ?? undefined,
        );
        if (extracted !== null && extracted.text.trim().length > 0) {
          if (incomingTurnId) {
            entry.turnId = incomingTurnId;
          }
          entry.liveEventVersion += 1;
          this.updateEntryActivity(entry, extracted, true);
        }
        return;
      }
      case "turn_started": {
        if (typeof event.turnId === "string" && event.turnId.length > 0 && event.turnId !== entry.turnId) {
          entry.liveEventVersion += 1;
          entry.turnId = event.turnId;
          this.updateEntryActivity(entry, null, true);
        }
        return;
      }
      case "turn_completed":
      case "turn_failed":
      case "turn_canceled": {
        entry.liveEventVersion += 1;
        this.updateEntryActivity(entry, null, true);
        if (!event.nextTurnPending) {
          this.releaseAgent(entry.agentId);
        }
        return;
      }
      case "replacement":
      case "rewind":
      case "subscription_restored": {
        void this.hydrateStream(entry, true);
        return;
      }
      case "error": {
        this.releaseAgent(entry.agentId);
        return;
      }
      default:
        return;
    }
  }

  private attachStream(
    paseo: PaseoApi,
    workspaceId: string,
    agent: PaseoAgent,
    timeline: SubscribableTimelineHandle,
  ): ActiveActivityStream | null {
    const entry: ActiveActivityStream = {
      agentId: agent.id,
      workspaces: new Set([workspaceId]),
      paseo,
      turnId: agent.activeTurn?.turnId ?? null,
      activity: null,
      fingerprint: "",
      unsubscribe: () => {},
      hydrated: false,
      hydratingPromise: null,
      liveEventVersion: 0,
      disposed: false,
    };
    try {
      const sub = timeline.subscribe((message) => {
        this.handleStreamEvent(entry, message);
      });
      entry.unsubscribe = typeof sub === "function" ? sub : () => {};
      this.streams.set(agent.id, entry);
      const readyPromise = (sub as TimelineStreamSubscription)?.ready;
      if (readyPromise && typeof readyPromise.then === "function") {
        void readyPromise.then(
          () => {},
          () => {
            if (this.streams.get(agent.id) === entry) {
              this.releaseAgent(agent.id);
            }
          },
        );
      }
      return entry;
    } catch {
      return null;
    }
  }

  async collectForRunningAgents(
    paseo: PaseoApi,
    workspaceId: string,
    agents: readonly PaseoAgent[],
    nowMs?: number,
    options?: CollectActivityProbeOptions,
  ): Promise<ReadonlyMap<string, LiveActivity>> {
    if (this.disposed) return new Map();
    const eligibleAgentIds = options?.eligibleAgentIds;
    const keepStreams = options?.keepStreams !== false;
    const pruneStreams = options?.pruneStreams !== false;
    const running = agents.filter(
      (agent) =>
        isAgentRunning(agent) &&
        !isCompanionHelperAgent(agent) &&
        (!eligibleAgentIds || eligibleAgentIds.has(agent.id)),
    );
    const runningIds = new Set(running.map((agent) => agent.id));

    if (pruneStreams) {
      for (const [agentId, entry] of [...this.streams.entries()]) {
        if (!entry.workspaces.has(workspaceId)) continue;
        if (!runningIds.has(agentId)) {
          entry.workspaces.delete(workspaceId);
          if (entry.workspaces.size === 0) {
            this.releaseAgent(agentId);
          }
        }
      }
    }

    if (running.length === 0) {
      if (pruneStreams) {
        this.fallbackProbe.dropWorkspace(workspaceId);
      }
      return new Map();
    }

    const out = new Map<string, LiveActivity>();
    const fallbackAgents: PaseoAgent[] = [];
    const hydrations: Promise<void>[] = [];
    const hydratedEntries: ActiveActivityStream[] = [];

    for (const agent of running) {
      const existing = this.streams.get(agent.id);
      if (existing) {
        if (keepStreams) {
          existing.workspaces.add(workspaceId);
          existing.paseo = paseo;
        }
        const nextTurnId = agent.activeTurn?.turnId ?? null;
        if (nextTurnId !== existing.turnId) {
          existing.turnId = nextTurnId;
          existing.activity = null;
          existing.fingerprint = "";
          existing.hydrated = false;
          hydrations.push(this.hydrateStream(existing, false));
        } else if (!existing.hydrated && existing.hydratingPromise) {
          hydrations.push(existing.hydratingPromise);
        }
        hydratedEntries.push(existing);
        continue;
      }

      if (keepStreams) {
        const timeline = resolveSubscribableTimeline(paseo, agent.id);
        if (timeline) {
          const attached = this.attachStream(paseo, workspaceId, agent, timeline);
          if (attached) {
            hydrations.push(this.hydrateStream(attached, false));
            hydratedEntries.push(attached);
            continue;
          }
        }
      }

      fallbackAgents.push(agent);
    }

    if (hydrations.length > 0) {
      await Promise.all(hydrations);
    }
    for (const entry of hydratedEntries) {
      if (!entry.disposed && entry.activity) {
        out.set(entry.agentId, entry.activity);
      }
    }

    if (fallbackAgents.length > 0) {
      const fallbackActivities = await this.fallbackProbe.collectForRunningAgents(
        paseo,
        workspaceId,
        fallbackAgents,
        nowMs,
        { eligibleAgentIds, pruneStreams },
      );
      for (const [agentId, activity] of fallbackActivities) {
        out.set(agentId, activity);
      }
    }

    return out;
  }
}
