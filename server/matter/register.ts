import { createHash } from "node:crypto";
import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import type { PluginHookAgent, PluginServerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  boardAcceptDeliverableRpc,
  boardArchiveMatterRpc,
  boardAttentionRpc,
  boardClearAttentionRpc,
  boardCompleteMatterRpc,
  boardGetRpc,
  boardGlobalInboxRpc,
  boardGlobalInboxSubscribeContract,
  boardInspectDiffRpc,
  boardListProviderOptionsRpc,
  boardResolveFileRpc,
  boardRespondPermissionRpc,
  boardRestoreAllHiddenRpc,
  boardSendMessageRpc,
  boardSetSortModeRpc,
  boardSetSortOrderRpc,
  boardSetWorkspacePrefsRpc,
  boardStopMatterRpc,
  boardSubscribeContract,
  boardToggleMatterHiddenRpc,
  boardUnarchiveMatterRpc,
  boardUpdateMatterRpc,
  type BoardInspectDiffOutput,
  type BoardResolveFileOutput,
  type BoardResolutionInput,
  type GlobalInboxSnapshot,
  type MatterCard,
  type MatterSubagentItem,
  type WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts.ts";
import {
  matterOrchestrationSettings,
  normalizeOrchestrationSettings,
  type MatterOrchestrationSettings,
} from "../../shared/matter-settings.ts";
import {
  LiveActivityStreamTracker,
  selectActivityProbeCandidates,
  type LiveActivity,
} from "./activity-probe.ts";
import { MatterActionError } from "./action-error.ts";
import { archiveMatterWithPaseo, unarchiveMatterWithPaseo } from "./archive-linkage.ts";
import {
  assertMatterTarget,
  buildAgentTree,
  buildWorkspaceBoardSnapshot,
  collectDescendants,
  collectMatterPeerAndDescendantNodes,
  extractParentId,
  fetchHostAgents,
  isAgentRunning,
  isAgentSelfRecoveredFromError,
  requireMatterTarget,
  isCompanionHelperAgent,
} from "./board-engine.ts";
import {
  HostAgentDirectoryCache,
  scopeAgentsFromList,
  supportsHostAgentSubscribe,
  type HookAgentPatch,
} from "./host-agent-cache.ts";
import { buildGlobalInboxSnapshot } from "./global-inbox.ts";
import { inspectWorkspaceDiff, resolveWorkspaceFilePath } from "./diff-inspector.ts";
import { listProviderOptions } from "./provider-options.ts";
import { CompletionBatches, type BatchSettledEvent } from "./completion-batches.ts";
import { MatterNotificationDispatcher, hashNotificationToken } from "./notifications.ts";
import { MatterBoardStore } from "./store.ts";
import {
  MATTER_ID_LABEL,
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROLE_LABEL,
  attachMatterToolsHook,
  cacheAgentSnapshotsMeta,
  sendMessageWithQueueFallback,
} from "./tools.ts";
import { MATTER_ROOT_AGENT_ID_LABEL } from "../../shared/matter-domain.ts";
import { completionDigest } from "../../shared/matter-summary.ts";

interface WorkspaceSubscriber {
  id: string;
  workspaceId: string;
  focusedAgentId: string | null;
  paseo: PaseoApi;
  push(snapshot: WorkspaceBoardSnapshot): Promise<void>;
  signal: AbortSignal;
  lastDigest: string | null;
  lastPushedMs: number;
}

interface GlobalInboxSubscriber {
  id: string;
  paseo: PaseoApi;
  push(snapshot: GlobalInboxSnapshot): Promise<void>;
  signal: AbortSignal;
  lastDigest: string | null;
  lastPushedMs: number;
}

interface WorkspaceRevisionState {
  revision: number;
  lastAccessMs: number;
  lastDigestByRoot: Map<string, string>;
  lastRevisionByRoot: Map<string, number>;
}

interface PendingWakeupBatch {
  readonly event: BatchSettledEvent;
  readonly lastEntryFinishedMs: number;
  readonly lastEntryAgentId?: string;
}

const DEFAULT_DEBOUNCE_MS = 80;
const DEFAULT_BURST_DEBOUNCE_MS = 150;
const DEFAULT_GLOBAL_INBOX_DEBOUNCE_MS = 280;
const DEFAULT_GLOBAL_INBOX_BURST_DEBOUNCE_MS = 350;
const BURST_WINDOW_MS = 250;
const BURST_EVENT_THRESHOLD = 4;
const DEFAULT_ACTIVE_RECONCILE_MS = 15_000;
const DEFAULT_RECENT_IDLE_RECONCILE_MS = 60_000;
const DEFAULT_LONG_IDLE_RECONCILE_MS = 120_000;
const DEFAULT_RECENT_ACTIVITY_WINDOW_MS = 5 * 60_000;
const DEFAULT_FULL_RECONCILE_MS = 5 * 60_000;
const DEFAULT_MAX_WORKSPACE_REVISIONS = 128;
const DEFAULT_INACTIVE_WORKSPACE_REVISION_TTL_MS = 10 * 60_000;
const MAX_ROOT_KEYS_PER_WORKSPACE = 64;
const DEFAULT_PARENT_WAKEUP_FALLBACK_MS = 5_000;
const MAX_WAKEUP_TRACKED_ENTRIES = 500;
const MAX_PENDING_WAKEUP_BATCHES_PER_PARENT = 64;

export interface RegisterMatterBoardOptions {
  readonly onPaseoAvailable?: (paseo: PaseoApi) => void;
  readonly onOrchestrationSettingsChange?: (settings: MatterOrchestrationSettings) => void;
  readonly onTurnBefore?: (
    event: { readonly agent: PluginHookAgent; readonly turnId: string | null },
    context: { readonly paseo: PaseoApi },
  ) => void | Promise<void>;
  readonly onTurnAfter?: (
    event: {
      readonly agent: PluginHookAgent;
      readonly turnId: string | null;
      readonly outcome: PluginTurnOutcome;
    },
    context: { readonly paseo: PaseoApi },
  ) => void | Promise<void>;
  readonly onCloseAfter?: (
    event: { readonly agent: PluginHookAgent },
    context: { readonly paseo: PaseoApi },
  ) => void | Promise<void>;
  readonly onArchiveAfter?: (
    event: { readonly agent: PluginHookAgent; readonly archivedAt: string },
    context: { readonly paseo: PaseoApi },
  ) => void | Promise<void>;
  readonly batches?: CompletionBatches;
  readonly hostCache?: HostAgentDirectoryCache;
  readonly debounceMs?: number;
  readonly burstDebounceMs?: number;
  readonly globalInboxDebounceMs?: number;
  readonly globalInboxBurstDebounceMs?: number;
  readonly notificationTtlMs?: number;
  readonly notificationCrossChannelTtlMs?: number;
  readonly notificationMaxEntries?: number;
  readonly activeReconcileIntervalMs?: number;
  readonly recentIdleReconcileIntervalMs?: number;
  readonly longIdleReconcileIntervalMs?: number;
  readonly recentActivityWindowMs?: number;
  readonly fullReconcileIntervalMs?: number;
  readonly maxWorkspaceRevisions?: number;
  readonly inactiveWorkspaceRevisionTtlMs?: number;
  readonly parentWakeupFallbackMs?: number;
  readonly now?: () => number;
  readonly onSnapshotBuilt?: (workspaceId: string, effectiveRootAgentId: string | null) => void;
}

export type MatterBoardServerOptions = RegisterMatterBoardOptions;

async function reportActionFailure<Output>(action: () => Promise<Output>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof MatterActionError) return error.failure;
    throw error;
  }
}

function compactSubagentTuples(items: readonly MatterSubagentItem[] | undefined): unknown[] | null {
  if (!items || items.length === 0) return null;
  return items.map((item) => [
    item.agentId,
    item.parentAgentId,
    item.depth,
    item.workspaceId ?? null,
    item.title,
    item.titleMessage ?? null,
    item.status,
    item.pendingPermissionCount,
    item.lastError,
    Boolean(item.errorSuperseded),
    item.lastActivityAt,
    item.archived,
    item.provider,
    item.model,
    item.modeId ?? null,
    item.turnId ?? null,
    item.turnStartedAt ?? null,
    item.turnEndedAt ?? null,
    item.turnOutcome ?? null,
    item.turnBatchId ?? null,
  ]);
}

function computeCompactDigest(snapshot: WorkspaceBoardSnapshot): string {
  const compact = [
    snapshot.workspaceId,
    snapshot.viewMode,
    snapshot.selectedRootAgentId,
    snapshot.effectiveRootAgentId,
    snapshot.effectiveRootTitle,
    snapshot.effectiveRootTitleMessage ?? null,
    snapshot.hideDone,
    snapshot.sortMode,
    snapshot.manualOrder,
    snapshot.summary,
    snapshot.rootCandidates.map((candidate) => [
      candidate.agentId,
      candidate.title,
      candidate.titleMessage ?? null,
      candidate.status,
      candidate.directChildCount,
      candidate.totalDescendantCount,
      candidate.lastActivityAt,
      candidate.isAutoDefault,
    ]),
    snapshot.matters.map((card) => [
      card.resolutionToken ?? null,
      card.parentAgentId,
      card.parentWorkspaceId ?? null,
      card.rootAgentId,
      card.title,
      card.titleMessage ?? null,
      card.attentionKind ?? null,
      card.executionState ?? null,
      card.stage,
      card.summary,
      card.summaryMessage ?? null,
      card.progress,
      card.needsUserReason,
      card.needsUserReasonMessage ?? null,
      card.recommendation,
      card.recommendationMessage ?? null,
      card.lastActivityAt,
      card.lastTurnStartedAt,
      card.createdAt,
      card.completedAt,
      card.archivedAt,
      card.agentStatus,
      card.archived,
      card.paseoArchived,
      card.hidden,
      card.hasLiveError ?? null,
      card.hasUnread ?? null,
      card.hasRunningDescendant,
      card.turnOutcome ?? null,
      card.turnBatchId ?? null,
      card.leadAgentId ?? null,
      card.isPeerWorkerGroup ?? false,
      compactSubagentTuples(card.subagents),
      compactSubagentTuples(card.batchMembers),
      card.executorIds ?? null,
      card.executors
        ? card.executors.map((executor) => [
            executor.agentId,
            executor.executionState,
            executor.runtimeStatus,
            executor.attentionKind,
            executor.pendingPermissionCount,
            executor.lastError,
            Boolean(executor.errorSuperseded),
            executor.archived,
            executor.workspaceId ?? null,
            executor.currentTurn?.turnId ?? null,
            executor.currentTurn?.startedAt ?? null,
            executor.currentTurn?.endedAt ?? null,
            executor.currentTurn?.outcome ?? null,
          ])
        : null,
      card.batches
        ? card.batches.map((batch) => [
            batch.batchId,
            batch.status,
            batch.completedCount,
            batch.failedCount,
            batch.canceledCount,
            batch.endedAt,
            batch.agentIds.length,
          ])
        : null,
      card.results
        ? card.results.map((result) => [
            result.resultId,
            result.outcome,
            result.headline,
            result.finishedAt,
            result.acceptedAt,
            result.acceptanceDecision ?? null,
            result.acceptanceNote ?? null,
            result.evidence ?? null,
          ])
        : null,
      card.acceptance ?? null,
    ]),
  ];
  return createHash("sha256").update(JSON.stringify(compact)).digest("base64url").slice(0, 32);
}

function computeGlobalInboxDigest(snapshot: GlobalInboxSnapshot): string {
  const compact = [
    snapshot.workspaces.map((ws) => [
      ws.workspaceId,
      ws.attentionCount,
      ws.approvalCount,
      ws.decisionCount,
      ws.errorCount,
      ws.workingCount,
      ws.reviewCount,
      ws.unreadCount,
      ws.topReason,
      ws.topMatterTitle,
    ]),
    snapshot.items.map((item) => [
      item.itemId,
      item.kind,
      item.workspaceId,
      item.targetWorkspaceId,
      item.agentId,
      item.matterId,
      item.matterTitle,
      item.agentTitle,
      item.summary,
      item.detail ?? null,
      item.recommendation ?? null,
      item.permissionId ?? null,
      item.permissionLabel ?? null,
      item.resolutionToken ?? null,
      item.verificationStatus ?? null,
      item.changedFileCount ?? null,
      item.testSummary ?? null,
      item.isPeerWorkerGroup ?? false,
      item.updatedAt,
    ]),
  ];
  return createHash("sha256").update(JSON.stringify(compact)).digest("base64url").slice(0, 32);
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function createEffectiveRootKeyResolver(
  workspaceId: string,
  agents: readonly PaseoAgent[],
  store: MatterBoardStore,
  hostCache?: HostAgentDirectoryCache,
): (focusedAgentId: string | null) => string {
  const prefs = store.getWorkspacePrefs(workspaceId);
  if (prefs.viewMode === "all_top_level") {
    return () => "__all_top_level__";
  }
  const visibleAgents = agents.filter((agent) => !isCompanionHelperAgent(agent));
  const allKnownAgents = hostCache?.isReady() ? hostCache.getAllAgents() : visibleAgents;
  const { nodesById, childrenByParent, topLevelNodes: roots } = buildAgentTree(
    visibleAgents,
    store,
    { allAgents: allKnownAgents, hostCache },
  );
  if (
    prefs.viewMode === "root" &&
    prefs.selectedRootAgentId &&
    nodesById.get(prefs.selectedRootAgentId)?.agent.workspaceId === workspaceId
  ) {
    const pinnedKey = `root:${prefs.selectedRootAgentId}`;
    return () => pinnedKey;
  }

  const topLevelNodes = roots.filter((node) => node.agent.workspaceId === workspaceId);
  const eligibleRoots = new Set<string>();
  const scoredRoots: Array<{ agentId: string; score: number; lastActivityAt: string }> = [];

  const isArchivedNode = (node: (typeof topLevelNodes)[number]) => {
    const persisted = store.getMatter(node.id);
    const revived =
      !node.archived &&
      persisted?.archived === true &&
      (isAgentRunning(node.agent) ||
        parseIsoMs(node.lastActivityAt) > parseIsoMs(persisted.archivedAt));
    return node.archived || (persisted?.archived === true && !revived);
  };

  for (const node of topLevelNodes) {
    const directChildren = childrenByParent.get(node.id) ?? [];
    const descendants = collectDescendants(node.id, childrenByParent);
    if (
      node.role !== "lead" &&
      !isArchivedNode(node) &&
      descendants.some(({ node: descendant }) => !isArchivedNode(descendant))
    ) {
      eligibleRoots.add(node.id);
    }
    const hasLeadChild = directChildren.some((child) => child.role === "lead");
    const isMarkedRoot =
      node.role === "root" ||
      node.role === "l0" ||
      descendants.some(({ node: descendant }) => descendant.rootHintId === node.id);
    const score =
      (directChildren.length > 0 ? 1000 : 0) +
      (isMarkedRoot ? 500 : 0) +
      (hasLeadChild ? 300 : 0) +
      directChildren.length * 40 +
      descendants.length * 10 +
      (node.archived ? -2000 : 0);
    scoredRoots.push({ agentId: node.id, score, lastActivityAt: node.lastActivityAt });
  }

  if (eligibleRoots.size === 0) {
    return () => "__auto_default__";
  }
  scoredRoots.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return parseIsoMs(right.lastActivityAt) - parseIsoMs(left.lastActivityAt);
  });
  const defaultEligibleRootId =
    scoredRoots.find((candidate) => eligibleRoots.has(candidate.agentId))?.agentId ?? null;

  if (eligibleRoots.size === 1) {
    const singleKey = defaultEligibleRootId ? `root:${defaultEligibleRootId}` : "__auto_default__";
    return () => singleKey;
  }

  return (focusedAgentId: string | null) => {
    if (focusedAgentId && nodesById.has(focusedAgentId)) {
      let current = nodesById.get(focusedAgentId);
      const visited = new Set<string>();
      while (current?.effectiveParentId && !visited.has(current.id)) {
        visited.add(current.id);
        const parent = nodesById.get(current.effectiveParentId);
        if (!parent) break;
        current = parent;
      }
      if (current && eligibleRoots.has(current.id)) {
        return `root:${current.id}`;
      }
    }
    return defaultEligibleRootId ? `root:${defaultEligibleRootId}` : "__auto_default__";
  };
}

function extractServerPaseo(server: PluginServerContext): PaseoApi | null {
  const candidate = (server as { readonly paseo?: unknown }).paseo;
  if (
    candidate &&
    typeof candidate === "object" &&
    "agents" in candidate &&
    candidate.agents &&
    typeof (candidate.agents as { readonly ref?: unknown }).ref === "function"
  ) {
    return candidate as PaseoApi;
  }
  return null;
}

/**
 * Prism orchestration defaults to enabled once valid host settings arrive.
 */
export function registerMatterBoardServer(
  server: PluginServerContext,
  store = new MatterBoardStore(),
  optionsOrLegacyRefresh?: RegisterMatterBoardOptions | (() => Promise<unknown>),
  legacyOptions?: RegisterMatterBoardOptions,
): () => Promise<void> {
  const options =
    typeof optionsOrLegacyRefresh === "function"
      ? legacyOptions
      : (optionsOrLegacyRefresh ?? legacyOptions);
  let disposed = false;
  const now = options?.now ?? (() => Date.now());
  const debounceMs = Math.max(0, options?.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const burstDebounceMs = Math.max(debounceMs, options?.burstDebounceMs ?? DEFAULT_BURST_DEBOUNCE_MS);
  const globalInboxDebounceMs = Math.max(
    0,
    options?.globalInboxDebounceMs !== undefined
      ? options.globalInboxDebounceMs
      : options?.debounceMs !== undefined
        ? options.debounceMs
        : DEFAULT_GLOBAL_INBOX_DEBOUNCE_MS,
  );
  const globalInboxBurstDebounceMs = Math.max(
    globalInboxDebounceMs,
    options?.globalInboxBurstDebounceMs !== undefined
      ? options.globalInboxBurstDebounceMs
      : options?.globalInboxDebounceMs === undefined && options?.debounceMs !== undefined
        ? (options?.burstDebounceMs ?? globalInboxDebounceMs)
        : DEFAULT_GLOBAL_INBOX_BURST_DEBOUNCE_MS,
  );
  const activeReconcileIntervalMs = Math.max(
    10,
    options?.activeReconcileIntervalMs ?? DEFAULT_ACTIVE_RECONCILE_MS,
  );
  const recentIdleReconcileIntervalMs = Math.max(
    activeReconcileIntervalMs,
    options?.recentIdleReconcileIntervalMs ?? DEFAULT_RECENT_IDLE_RECONCILE_MS,
  );
  const longIdleReconcileIntervalMs = Math.max(
    recentIdleReconcileIntervalMs,
    options?.longIdleReconcileIntervalMs ?? DEFAULT_LONG_IDLE_RECONCILE_MS,
  );
  const recentActivityWindowMs = Math.max(
    0,
    options?.recentActivityWindowMs ?? DEFAULT_RECENT_ACTIVITY_WINDOW_MS,
  );
  const fullReconcileIntervalMs = Math.max(
    activeReconcileIntervalMs,
    options?.fullReconcileIntervalMs ?? DEFAULT_FULL_RECONCILE_MS,
  );
  const maxWorkspaceRevisions = Math.max(
    1,
    Math.floor(options?.maxWorkspaceRevisions ?? DEFAULT_MAX_WORKSPACE_REVISIONS),
  );
  const inactiveWorkspaceRevisionTtlMs = Math.max(
    0,
    options?.inactiveWorkspaceRevisionTtlMs ?? DEFAULT_INACTIVE_WORKSPACE_REVISION_TTL_MS,
  );
  const parentWakeupFallbackMs =
    options?.parentWakeupFallbackMs === undefined
      ? DEFAULT_PARENT_WAKEUP_FALLBACK_MS
      : Number.isFinite(options.parentWakeupFallbackMs)
        ? options.parentWakeupFallbackMs
        : 0;
  const parentLastTurnBeforeMs = new Map<string, number>();
  const pendingWakeupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingWakeupBatches = new Map<string, PendingWakeupBatch[]>();
  const wokenBatchIds = new Set<string>();

  const hostCache =
    options?.hostCache ??
    new HostAgentDirectoryCache({
      now,
      onReconcileError: (error, reason) => {
        console.error(`[paseo-prism/matter] host cache reconcile (${reason}) failed:`, error);
      },
    });
  const ownsHostCache = !options?.hostCache;
  const notificationDispatcher = new MatterNotificationDispatcher({
    notifications: server.notifications,
    ttlMs: options?.notificationTtlMs,
    crossChannelTtlMs: options?.notificationCrossChannelTtlMs,
    maxEntries: options?.notificationMaxEntries,
    now,
  });

  function resolveAgentRole(agent: {
    readonly id: string;
    readonly labels?: Readonly<Record<string, string>> | null;
  }): string {
    const labelRole = agent.labels?.[MATTER_ROLE_LABEL]?.trim().toLowerCase();
    if (labelRole) return labelRole;
    const cachedRole = hostCache.getAgent(agent.id)?.labels?.[MATTER_ROLE_LABEL]?.trim().toLowerCase();
    if (cachedRole) return cachedRole;
    const meta = store.getAgentSessionMeta(agent.id);
    const metaRole =
      meta?.role?.trim().toLowerCase() ||
      meta?.labels?.[MATTER_ROLE_LABEL]?.trim().toLowerCase();
    return metaRole || "";
  }

  function isLeadAgent(agentId: string): boolean {
    const trimmed = agentId.trim();
    if (!trimmed) return false;
    const cachedRole = hostCache.getAgent(trimmed)?.labels?.[MATTER_ROLE_LABEL]?.trim().toLowerCase();
    if (cachedRole === "lead") return true;
    const meta = store.getAgentSessionMeta(trimmed);
    if (meta?.role?.trim().toLowerCase() === "lead") return true;
    if (meta?.labels?.[MATTER_ROLE_LABEL]?.trim().toLowerCase() === "lead") return true;
    return false;
  }

  function isWorkerUnderLead(agent: {
    readonly id: string;
    readonly parentAgentId?: string | null;
    readonly labels?: Readonly<Record<string, string>> | null;
  }): boolean {
    if (resolveAgentRole(agent) !== "worker") return false;
    const cached = hostCache.getAgent(agent.id);
    const meta = store.getAgentSessionMeta(agent.id);
    const parentCandidates = [
      agent.parentAgentId,
      cached ? extractParentId(cached) : null,
      agent.labels?.["paseo.parent-agent-id"],
      meta?.labels?.["paseo.parent-agent-id"],
      agent.labels?.[MATTER_PARENT_LEAD_ID_LABEL],
      cached?.labels?.[MATTER_PARENT_LEAD_ID_LABEL],
      meta?.labels?.[MATTER_PARENT_LEAD_ID_LABEL],
    ];
    return parentCandidates.some((parentId) => typeof parentId === "string" && isLeadAgent(parentId));
  }

  const batches =
    options?.batches ??
    new CompletionBatches(store, {
      hostCache,
      now,
      onBatchSettled: async (event) => {
        scheduleParentWakeupFallback(event);
        if (disposed || event.outcome === "failed") return;
        if (isLeadAgent(event.parentAgentId)) return;
        const matterTargetId = event.matterId?.trim() || null;
        const soloAgentId =
          event.entries.length === 1 ? event.entries[0]?.agentId?.trim() || null : null;
        const suppressTargets: string[] = [];
        if (matterTargetId) suppressTargets.push(matterTargetId);
        if (soloAgentId && soloAgentId !== matterTargetId) suppressTargets.push(soloAgentId);
        if (suppressTargets.some((id) => notificationDispatcher.hasRecent("review", id))) {
          return;
        }
        const targetId = matterTargetId || soloAgentId || `batch:${event.batchId}`;
        const body = event.evidence.testSummary
          ? `${event.headline}（${event.evidence.testSummary}）`
          : event.headline;
        await notificationDispatcher.dispatch({
          targetId,
          kind: "review",
          token: event.batchId,
          title: `Review · 待验收：${event.title}`,
          body,
          open: { type: "agent", agentId: event.parentAgentId },
          data: {
            kind: "review",
            batchId: event.batchId,
            agentId: event.parentAgentId,
            ...(event.matterId ? { matterId: event.matterId } : {}),
          },
        });
      },
    });
  const serverPaseo = extractServerPaseo(server);
  let latestPaseo: PaseoApi | null = serverPaseo;
  let lastActivityEventMs = now();
  let lastFullReconcileMs = now();
  let lastFallbackReplaceMs = 0;
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveReconcileFailures = 0;
  let reconcileBackoffUntilMs = 0;
  let batchSweepScheduled = false;

  function activeSubscriberPaseo(preferredWorkspaceId?: string | null): PaseoApi | null {
    let fallbackSubPaseo: PaseoApi | null = null;
    for (const sub of subscribers.values()) {
      if (sub.signal.aborted) continue;
      if (preferredWorkspaceId && sub.workspaceId === preferredWorkspaceId) {
        return sub.paseo;
      }
      if (!fallbackSubPaseo) {
        fallbackSubPaseo = sub.paseo;
      }
    }
    if (fallbackSubPaseo) return fallbackSubPaseo;
    for (const sub of globalInboxSubscribers.values()) {
      if (!sub.signal.aborted) return sub.paseo;
    }
    return null;
  }

  function resolveLongLivedPaseo(
    fallback?: PaseoApi | null,
    preferredWorkspaceId?: string | null,
  ): PaseoApi | null {
    return serverPaseo ?? activeSubscriberPaseo(preferredWorkspaceId) ?? fallback ?? latestPaseo;
  }

  function recordBoundedTimestamp(map: Map<string, number>, key: string, timestampMs: number): void {
    if (map.has(key)) {
      map.delete(key);
    }
    map.set(key, timestampMs);
    while (map.size > MAX_WAKEUP_TRACKED_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  function recordBoundedBatchId(set: Set<string>, batchId: string): void {
    if (set.has(batchId)) {
      set.delete(batchId);
    }
    set.add(batchId);
    while (set.size > MAX_WAKEUP_TRACKED_ENTRIES) {
      const oldestId = set.values().next().value;
      if (oldestId === undefined) break;
      set.delete(oldestId);
    }
  }

  function hasMatterRole(agentId: string): boolean {
    const cachedRole = hostCache.getAgent(agentId)?.labels?.[MATTER_ROLE_LABEL]?.trim();
    if (cachedRole) return true;
    const meta = store.getAgentSessionMeta(agentId);
    if (meta?.role?.trim()) return true;
    if (meta?.labels?.[MATTER_ROLE_LABEL]?.trim()) return true;
    return false;
  }

  function formatWakeupEntry(entry: BatchSettledEvent["entries"][number]): string {
    const entryTitle = entry.title?.trim() || entry.agentId.slice(0, 8);
    const statusLabel = entry.outcome === "failed" ? "失败" : "完成";
    return `${entryTitle}（${statusLabel}）`;
  }

  function buildParentWakeupText(events: readonly BatchSettledEvent[]): string {
    if (events.length === 1) {
      const event = events[0];
      const label = event.matterId?.trim() || event.title?.trim() || event.batchId;
      const summaryLines = event.entries.map((entry) => `- ${formatWakeupEntry(entry)}`);
      return [
        `【Prism 完工自动唤醒】批次「${label}」已有 ${event.entries.length} 个子会话完工落卡：`,
        ...summaryLines,
        "请核对上述子会话交付结果，并向用户给出精简结论汇总（后续通过 matter_spawn_agent 派发后，请立即调用 subscribe_agent 建立原生完工唤醒）。",
      ].join("\n");
    }
    const totalEntries = events.reduce((sum, event) => sum + event.entries.length, 0);
    const batchLines = events.map((event) => {
      const label = event.matterId?.trim() || event.title?.trim() || event.batchId;
      const entrySummaries = event.entries.map(formatWakeupEntry);
      return `- 批次「${label}」（${event.entries.length} 个）：${entrySummaries.join("、")}`;
    });
    return [
      `【Prism 完工自动唤醒】共有 ${events.length} 个批次、${totalEntries} 个子会话完工落卡：`,
      ...batchLines,
      "请核对上述各批次子会话交付结果，并向用户给出精简结论汇总（后续通过 matter_spawn_agent 派发后，请立即调用 subscribe_agent 建立原生完工唤醒）。",
    ].join("\n");
  }

  function scheduleParentWakeupFallback(event: BatchSettledEvent): void {
    const parentId = event.parentAgentId?.trim();
    if (
      disposed ||
      parentWakeupFallbackMs <= 0 ||
      !parentId ||
      event.entries.length === 0 ||
      wokenBatchIds.has(event.batchId)
    ) {
      return;
    }
    const isOrchestratedBatch =
      Boolean(event.matterId?.trim()) ||
      event.entries.some((entry) => hasMatterRole(entry.agentId));
    if (!isOrchestratedBatch) return;

    let lastEntryFinishedMs = 0;
    let lastEntry = event.entries[event.entries.length - 1];
    for (const entry of event.entries) {
      const finishedMs = parseIsoMs(entry.finishedAt);
      if (finishedMs > 0 && finishedMs >= lastEntryFinishedMs) {
        lastEntryFinishedMs = finishedMs;
        lastEntry = entry;
      }
    }
    if (lastEntryFinishedMs <= 0) {
      lastEntryFinishedMs = now();
    }

    const existingTimer = pendingWakeupTimers.get(parentId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      pendingWakeupTimers.delete(parentId);
    }
    while (pendingWakeupTimers.size >= MAX_WAKEUP_TRACKED_ENTRIES) {
      const oldestParentId = pendingWakeupTimers.keys().next().value;
      if (oldestParentId === undefined) break;
      const oldestTimer = pendingWakeupTimers.get(oldestParentId);
      if (oldestTimer) clearTimeout(oldestTimer);
      pendingWakeupTimers.delete(oldestParentId);
      pendingWakeupBatches.delete(oldestParentId);
    }

    const queuedBatches = pendingWakeupBatches.get(parentId) ?? [];
    if (pendingWakeupBatches.has(parentId)) {
      pendingWakeupBatches.delete(parentId);
    }
    if (!queuedBatches.some((item) => item.event.batchId === event.batchId)) {
      queuedBatches.push({
        event,
        lastEntryFinishedMs,
        lastEntryAgentId: lastEntry?.agentId?.trim() || undefined,
      });
      while (queuedBatches.length > MAX_PENDING_WAKEUP_BATCHES_PER_PARENT) {
        queuedBatches.shift();
      }
    }
    pendingWakeupBatches.set(parentId, queuedBatches);

    const timer = setTimeout(() => {
      if (pendingWakeupTimers.get(parentId) === timer) {
        pendingWakeupTimers.delete(parentId);
      }
      const queued = pendingWakeupBatches.get(parentId);
      pendingWakeupBatches.delete(parentId);
      if (disposed || !queued || queued.length === 0) return;
      if (cachedOrchestrationSettings.enableOrchestration === false) return;
      const parentLastBefore = parentLastTurnBeforeMs.get(parentId) ?? 0;
      const eligibleBatches = queued.filter((item) => {
        if (wokenBatchIds.has(item.event.batchId)) return false;
        if (parentLastBefore >= item.lastEntryFinishedMs) return false;
        if (item.event.matterId) {
          const matter =
            store.getMatterById?.(item.event.matterId) ?? store.getMatter(item.event.matterId);
          const statusReportedMs = parseIsoMs(matter?.statusReportedAt);
          if (
            statusReportedMs >= item.lastEntryFinishedMs &&
            (matter?.reportedStatus === "done" ||
              matter?.reportedStatus === "waiting_user" ||
              matter?.reportedStatus === "review")
          ) {
            return false;
          }
        }
        return true;
      });
      if (eligibleBatches.length === 0) return;
      const parent = hostCache.getAgent(parentId);
      if (
        !parent ||
        parent.archivedAt ||
        parent.status === "closed" ||
        isAgentRunning(parent) ||
        Boolean(parent.activeTurn)
      ) {
        return;
      }
      const hasRunningChild = hostCache
        .getAllAgents()
        .some(
          (candidate) =>
            extractParentId(candidate) === parentId &&
            !candidate.archivedAt &&
            (isAgentRunning(candidate) || Boolean(candidate.activeTurn)),
        );
      if (hasRunningChild) return;

      const longLivedPaseo = resolveLongLivedPaseo(undefined, parent.workspaceId ?? undefined);
      const handle = longLivedPaseo?.agents?.ref?.(parentId);
      if (!handle || typeof handle.send !== "function") return;

      let latestItem = eligibleBatches[eligibleBatches.length - 1];
      for (const item of eligibleBatches) {
        recordBoundedBatchId(wokenBatchIds, item.event.batchId);
        if (item.lastEntryFinishedMs >= latestItem.lastEntryFinishedMs) {
          latestItem = item;
        }
      }
      const sourceAgentId = latestItem?.lastEntryAgentId;
      const wakeupText = buildParentWakeupText(
        eligibleBatches.map((item) => item.event),
      );
      void track(
        (async () => {
          try {
            await handle.send(wakeupText, {
              ...(sourceAgentId ? { sourceAgentId } : {}),
              activeTurnBehavior: "queue",
            });
          } catch (error) {
            console.warn(
              `[paseo-prism/matter] parent wakeup fallback failed for ${parentId}:`,
              error,
            );
          }
        })(),
      );
    }, parentWakeupFallbackMs);
    timer.unref?.();
    pendingWakeupTimers.set(parentId, timer);
  }

  if (serverPaseo) {
    batches.attachPaseo(serverPaseo);
  }

  const pending = new Set<Promise<unknown>>();
  function track<T>(task: Promise<T>): Promise<T> {
    pending.add(task);
    const remove = () => pending.delete(task);
    void task.then(remove, remove);
    return task;
  }

  function tracked<A extends unknown[], T>(fn: (...args: A) => Promise<T>) {
    return (...args: A): Promise<T> => {
      if (disposed) return Promise.reject(new Error("Matter board disposed"));
      return track(fn(...args));
    };
  }

  function hasPendingBatches(): boolean {
    return typeof (batches as { hasPendingBatches?: () => boolean }).hasPendingBatches === "function"
      ? (batches as { hasPendingBatches: () => boolean }).hasPendingBatches()
      : false;
  }

  function hasActiveSubscribers(workspaceId?: string): boolean {
    for (const sub of subscribers.values()) {
      if (sub.signal.aborted) continue;
      if (!workspaceId || sub.workspaceId === workspaceId) return true;
    }
    return false;
  }

  function hasAnyActiveSubscriber(): boolean {
    return hasActiveSubscribers() || hasActiveGlobalInboxSubscribers();
  }

  function scheduleBatchSweepSoon(): void {
    const sweepPaseo = resolveLongLivedPaseo();
    if (disposed || batchSweepScheduled || !sweepPaseo || !hasPendingBatches()) return;
    batchSweepScheduled = true;
    queueMicrotask(() => {
      batchSweepScheduled = false;
      if (disposed || !hasPendingBatches()) return;
      void track(
        store.ensureLoaded()
          .then(() => batches.sweep(now(), resolveLongLivedPaseo() ?? sweepPaseo))
          .catch((error) => console.error("[matter-board] batch sweep failed:", error)),
      );
    });
  }

  function notePaseo(paseo: PaseoApi): void {
    if (disposed) return;
    const persistentPaseo = resolveLongLivedPaseo(paseo) ?? paseo;
    latestPaseo = persistentPaseo;
    const hasReadyPending = batches.attachPaseo(persistentPaseo);
    if (hasReadyPending) {
      void track(
        store.ensureLoaded()
          .then(() => batches.sweep(now(), persistentPaseo))
          .catch((error) => console.error("[matter-board] recovery sweep failed:", error)),
      );
    }
    options?.onPaseoAvailable?.(persistentPaseo);
    if (hasAnyActiveSubscriber() || hasPendingBatches()) {
      scheduleNextReconcile();
    }
  }

  void track(
    store.ensureLoaded()
      .then(() => batches.hydrate())
      .then((recoveredCount) => {
        if (recoveredCount > 0 && latestPaseo && !disposed) {
          return batches.sweep(now(), latestPaseo);
        }
      })
      .catch(() => {
        // The store logged the source error. Subsequent requests retry loading.
      }),
  );

  const disabled = normalizeOrchestrationSettings({ enableOrchestration: false });
  let cachedOrchestrationSettings = disabled;
  let settingsVersion = 0;
  const orchestrationSettings = server.registerSettings(matterOrchestrationSettings);

  const applySettingsState = (state: {
    status: string;
    values?: Partial<MatterOrchestrationSettings>;
  }) => {
    if (state.status === "ready" && state.values) {
      cachedOrchestrationSettings = normalizeOrchestrationSettings(state.values);
    } else {
      cachedOrchestrationSettings = disabled;
    }
    options?.onOrchestrationSettingsChange?.(cachedOrchestrationSettings);
  };

  const readVersion = settingsVersion;
  void track(orchestrationSettings.read().then((state) => {
    if (!disposed && readVersion === settingsVersion) applySettingsState(state);
  }).catch((error) => {
    console.error("[paseo-prism/matter] failed to read orchestration settings:", error);
  }));

  const cleanups: Array<() => void> = [];
  cleanups.push(
    orchestrationSettings.subscribe((state) => {
      settingsVersion++;
      if (!disposed) applySettingsState(state);
    }),
  );

  const subscribers = new Map<string, WorkspaceSubscriber>();
  const globalInboxSubscribers = new Map<string, GlobalInboxSubscriber>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const dirtyWorkspaces = new Set<string>();
  const workspaceBurstEvents = new Map<string, number[]>();
  const workspaceRevisions = new Map<string, WorkspaceRevisionState>();
  const inFlightPush = new Set<string>();
  const pendingPush = new Set<string>();
  let globalInboxDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let globalInboxDirty = false;
  let globalInboxInFlight = false;
  let globalInboxPending = false;
  let globalInboxRevision = 0;
  let lastGlobalInboxDigest: string | null = null;
  const globalInboxBurstEvents: number[] = [];
  const activityTracker = new LiveActivityStreamTracker({
    onActivityChange: (_agentId, workspaceIds) => {
      if (disposed) return;
      for (const workspaceId of workspaceIds) {
        markWorkspaceDirty(workspaceId, "live-activity");
      }
    },
  });
  let subscriberSeq = 0;
  let lastSnapshotMs = 0;

  cleanups.push(
    hostCache.onDirtyWorkspaces((workspaceIds, reason) => {
      if (disposed) return;
      lastActivityEventMs = now();
      for (const workspaceId of workspaceIds) {
        if (hasActiveSubscribers(workspaceId)) {
          markWorkspaceDirty(workspaceId, reason);
        }
      }
      if (workspaceIds.size > 0) {
        scheduleGlobalInboxPush();
      }
      if (hasPendingBatches()) {
        scheduleBatchSweepSoon();
      }
      scheduleNextReconcile();
    }),
  );

  // Order reads by start time. A slower agent list/probe must not win by finishing last.
  function startSnapshot(): string {
    lastSnapshotMs = Math.max(Date.now(), lastSnapshotMs + 1);
    return new Date(lastSnapshotMs).toISOString();
  }

  function versionSnapshot(
    workspaceId: string,
    snapshot: WorkspaceBoardSnapshot,
    updatedAt: string,
  ): { snapshot: WorkspaceBoardSnapshot; digest: string; revision: number } {
    const currentMs = now();
    snapshot.updatedAt = updatedAt;
    for (const card of snapshot.matters) card.resolutionToken = store.resolutionToken(card);
    const digest = computeCompactDigest(snapshot);
    const rootKey = snapshot.effectiveRootAgentId ?? "__none__";
    let state = workspaceRevisions.get(workspaceId);
    if (!state) {
      state = {
        revision: 0,
        lastAccessMs: currentMs,
        lastDigestByRoot: new Map(),
        lastRevisionByRoot: new Map(),
      };
      workspaceRevisions.set(workspaceId, state);
    }
    state.lastAccessMs = currentMs;
    if (state.lastDigestByRoot.get(rootKey) !== digest) {
      state.revision += 1;
      state.lastDigestByRoot.delete(rootKey);
      state.lastDigestByRoot.set(rootKey, digest);
      state.lastRevisionByRoot.delete(rootKey);
      state.lastRevisionByRoot.set(rootKey, state.revision);
      while (state.lastDigestByRoot.size > MAX_ROOT_KEYS_PER_WORKSPACE) {
        const oldestRoot = state.lastDigestByRoot.keys().next().value;
        if (oldestRoot === undefined) break;
        state.lastDigestByRoot.delete(oldestRoot);
        state.lastRevisionByRoot.delete(oldestRoot);
      }
    } else {
      const existingRevision = state.lastRevisionByRoot.get(rootKey);
      state.lastDigestByRoot.delete(rootKey);
      state.lastDigestByRoot.set(rootKey, digest);
      if (existingRevision !== undefined) {
        state.lastRevisionByRoot.delete(rootKey);
        state.lastRevisionByRoot.set(rootKey, existingRevision);
      }
    }
    const revision = state.lastRevisionByRoot.get(rootKey) ?? state.revision;
    snapshot.revision = revision;
    snapshot.digest = digest;
    pruneInactiveWorkspaceRevisions(currentMs, workspaceId);
    return { snapshot, digest, revision };
  }

  function hasLiveWorkspaceAgents(workspaceId: string): boolean {
    if (!hostCache.isReady()) return false;
    return hostCache
      .getScopedBoardAgents(workspaceId)
      .some((agent) => !agent.archivedAt && agent.status !== "closed");
  }

  function isWorkspaceActiveForRevisions(workspaceId: string): boolean {
    return (
      hasActiveSubscribers(workspaceId) ||
      dirtyWorkspaces.has(workspaceId) ||
      debounceTimers.has(workspaceId) ||
      inFlightPush.has(workspaceId) ||
      pendingPush.has(workspaceId) ||
      hasLiveWorkspaceAgents(workspaceId)
    );
  }

  function pruneInactiveWorkspaceRevisions(currentMs = now(), protectWorkspaceId?: string): void {
    if (workspaceRevisions.size === 0) return;
    if (inactiveWorkspaceRevisionTtlMs > 0) {
      for (const [workspaceId, state] of [...workspaceRevisions.entries()]) {
        if (workspaceId === protectWorkspaceId) continue;
        if (
          !isWorkspaceActiveForRevisions(workspaceId) &&
          currentMs - state.lastAccessMs >= inactiveWorkspaceRevisionTtlMs
        ) {
          workspaceRevisions.delete(workspaceId);
          workspaceBurstEvents.delete(workspaceId);
        }
      }
    }
    if (workspaceRevisions.size > maxWorkspaceRevisions) {
      const inactiveEntries = [...workspaceRevisions.entries()]
        .filter(
          ([workspaceId]) =>
            workspaceId !== protectWorkspaceId && !isWorkspaceActiveForRevisions(workspaceId),
        )
        .sort((left, right) => left[1].lastAccessMs - right[1].lastAccessMs);
      let overflow = workspaceRevisions.size - maxWorkspaceRevisions;
      for (const [workspaceId] of inactiveEntries) {
        if (overflow <= 0) break;
        workspaceRevisions.delete(workspaceId);
        workspaceBurstEvents.delete(workspaceId);
        overflow -= 1;
      }
    }
  }

  function clearWorkspaceDebounce(
    workspaceId: string,
    expectedTimer?: ReturnType<typeof setTimeout>,
  ): void {
    const existing = debounceTimers.get(workspaceId);
    if (!existing) {
      if (!expectedTimer) dirtyWorkspaces.delete(workspaceId);
      return;
    }
    if (expectedTimer && existing !== expectedTimer) return;
    clearTimeout(existing);
    debounceTimers.delete(workspaceId);
    dirtyWorkspaces.delete(workspaceId);
  }

  function activeWorkspaceSubscribers(workspaceId: string): WorkspaceSubscriber[] {
    return Array.from(subscribers.values()).filter(
      (sub) => sub.workspaceId === workspaceId && !sub.signal.aborted,
    );
  }

  function activeGlobalInboxSubscribers(): GlobalInboxSubscriber[] {
    return Array.from(globalInboxSubscribers.values()).filter((sub) => !sub.signal.aborted);
  }

  function hasActiveGlobalInboxSubscribers(): boolean {
    for (const sub of globalInboxSubscribers.values()) {
      if (!sub.signal.aborted) return true;
    }
    return false;
  }

  function clearGlobalInboxDebounce(): void {
    if (globalInboxDebounceTimer) {
      clearTimeout(globalInboxDebounceTimer);
      globalInboxDebounceTimer = null;
    }
    globalInboxDirty = false;
    globalInboxBurstEvents.length = 0;
  }

  async function loadAllHostAgents(paseo: PaseoApi, snapshotStartMs: number): Promise<PaseoAgent[]> {
    const cachePaseo = resolveLongLivedPaseo(paseo) ?? paseo;
    if (!disposed && !hostCache.isLiveSubscribed() && supportsHostAgentSubscribe(cachePaseo)) {
      const prevFullMs = hostCache.getStats().lastFullReconcileMs;
      await hostCache.ensureReady(cachePaseo);
      if (hostCache.getStats().lastFullReconcileMs !== prevFullMs) {
        lastFullReconcileMs = now();
      }
    }
    if (hostCache.isLiveSubscribed()) {
      return hostCache.getAllAgents();
    }
    const allAgents = await fetchHostAgents(cachePaseo);
    if (!disposed && snapshotStartMs >= lastFallbackReplaceMs) {
      lastFallbackReplaceMs = snapshotStartMs;
      hostCache.replaceAll(allAgents);
    }
    return allAgents;
  }

  async function computeGlobalInboxSnapshot(
    paseo: PaseoApi,
  ): Promise<{ snapshot: GlobalInboxSnapshot; digest: string }> {
    const updatedAt = startSnapshot();
    await store.ensureLoaded();
    const allAgents = await loadAllHostAgents(paseo, Date.parse(updatedAt));
    cacheAgentSnapshotsMeta(store, allAgents);
    const draft = buildGlobalInboxSnapshot({
      allAgents,
      store,
      revision: globalInboxRevision,
      nowIso: updatedAt,
      ...(hostCache.isLiveSubscribed() ? { hostCache } : {}),
    });
    const digest = computeGlobalInboxDigest(draft);
    if (digest !== lastGlobalInboxDigest) {
      globalInboxRevision += 1;
      lastGlobalInboxDigest = digest;
    }
    const snapshot: GlobalInboxSnapshot = {
      ...draft,
      revision: globalInboxRevision,
    };
    return { snapshot, digest };
  }

  async function pushGlobalInbox(): Promise<void> {
    if (disposed) return;
    const targets = activeGlobalInboxSubscribers();
    if (targets.length === 0) return;
    const primaryPaseo = serverPaseo ?? targets[0].paseo;
    let built: { snapshot: GlobalInboxSnapshot; digest: string };
    try {
      built = await computeGlobalInboxSnapshot(primaryPaseo);
      if (disposed) return;
    } catch (error) {
      console.error("[paseo-prism/matter] failed to build global inbox snapshot:", error);
      return;
    }
    const snapshotMs = Date.parse(built.snapshot.updatedAt);
    await Promise.all(
      targets.map(async (sub) => {
        if (disposed || sub.signal.aborted) return;
        try {
          if (snapshotMs < sub.lastPushedMs) return;
          if (built.digest === sub.lastDigest) return;
          await sub.push(built.snapshot);
          if (snapshotMs >= sub.lastPushedMs) {
            sub.lastDigest = built.digest;
            sub.lastPushedMs = snapshotMs;
          }
        } catch (error) {
          console.error("[paseo-prism/matter] failed to push global inbox snapshot:", error);
        }
      }),
    );
  }

  async function runGlobalInboxPush(): Promise<void> {
    if (disposed) return;
    if (globalInboxInFlight) {
      globalInboxPending = true;
      return;
    }
    globalInboxInFlight = true;
    try {
      do {
        globalInboxPending = false;
        if (disposed) return;
        await pushGlobalInbox();
      } while (!disposed && globalInboxPending);
    } finally {
      globalInboxInFlight = false;
    }
  }

  function resolveGlobalInboxDebounceMs(): number {
    const timestamp = now();
    while (globalInboxBurstEvents.length > 0 && timestamp - globalInboxBurstEvents[0] > BURST_WINDOW_MS) {
      globalInboxBurstEvents.shift();
    }
    globalInboxBurstEvents.push(timestamp);
    return globalInboxBurstEvents.length >= BURST_EVENT_THRESHOLD
      ? globalInboxBurstDebounceMs
      : globalInboxDebounceMs;
  }

  function scheduleGlobalInboxPush(): void {
    if (disposed || !hasActiveGlobalInboxSubscribers()) return;
    const waitMs = resolveGlobalInboxDebounceMs();
    globalInboxDirty = true;
    if (globalInboxDebounceTimer) return;
    globalInboxDebounceTimer = setTimeout(() => {
      globalInboxDebounceTimer = null;
      if (disposed || !globalInboxDirty) return;
      globalInboxDirty = false;
      void track(
        runGlobalInboxPush().catch((error) => console.error("[matter-board] global inbox push failed", error)),
      );
    }, waitMs);
  }

  async function requireAndCacheMatterTarget(
    paseo: PaseoApi,
    workspaceId: string | null,
    agentId: string,
  ): Promise<PaseoAgent> {
    const agent = await requireMatterTarget(paseo, workspaceId, agentId, { hostCache, store });
    if (hostCache.isLiveSubscribed() || hostCache.isReady()) {
      hostCache.upsertAgent(agent, { notify: false });
    }
    return agent;
  }

  async function loadBoardAgents(
    paseo: PaseoApi,
    workspaceId: string,
    snapshotStartMs: number,
  ): Promise<PaseoAgent[]> {
    const cachePaseo = resolveLongLivedPaseo(paseo, workspaceId) ?? paseo;
    if (!disposed && !hostCache.isLiveSubscribed() && supportsHostAgentSubscribe(cachePaseo)) {
      const prevFullMs = hostCache.getStats().lastFullReconcileMs;
      await hostCache.ensureReady(cachePaseo);
      if (hostCache.getStats().lastFullReconcileMs !== prevFullMs) {
        lastFullReconcileMs = now();
      }
    }
    if (hostCache.isLiveSubscribed()) {
      return hostCache.getScopedBoardAgents(workspaceId);
    }
    const allAgents = await fetchHostAgents(cachePaseo);
    if (!disposed && snapshotStartMs >= lastFallbackReplaceMs) {
      lastFallbackReplaceMs = snapshotStartMs;
      hostCache.replaceAll(allAgents);
    }
    return scopeAgentsFromList(allAgents, workspaceId);
  }

  function scheduleOtherAffectedWorkspaces(
    workspaceId: string,
    agents: readonly PaseoAgent[],
    affectedAgentIds?: Iterable<string>,
  ): void {
    if (disposed || !affectedAgentIds) return;
    const seedIds = new Set(affectedAgentIds);
    if (seedIds.size === 0) return;
    const otherSubscribed = new Set(
      Array.from(subscribers.values())
        .filter((sub) => !sub.signal.aborted && sub.workspaceId !== workspaceId)
        .map((sub) => sub.workspaceId),
    );
    if (otherSubscribed.size === 0) return;

    const localAgentIds = new Set(
      agents.filter((agent) => agent.workspaceId === workspaceId).map((agent) => agent.id),
    );
    const childrenByParent = new Map<string, string[]>();
    const agentById = new Map<string, PaseoAgent>();
    for (const agent of agents) {
      agentById.set(agent.id, agent);
      const parentId = extractParentId(agent);
      if (parentId) {
        const list = childrenByParent.get(parentId) ?? [];
        list.push(agent.id);
        childrenByParent.set(parentId, list);
      }
    }
    const expandedIds = new Set(seedIds);
    const queue = [...seedIds];
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      for (const childId of childrenByParent.get(currentId) ?? []) {
        if (!expandedIds.has(childId)) {
          expandedIds.add(childId);
          queue.push(childId);
        }
      }
    }

    const workspacesToNotify = new Set<string>();
    let needsConservativeBroadcast = false;

    for (const agentId of expandedIds) {
      const agent = agentById.get(agentId);
      if (!agent) continue;
      if (agent.workspaceId && agent.workspaceId !== workspaceId && otherSubscribed.has(agent.workspaceId)) {
        workspacesToNotify.add(agent.workspaceId);
      }
      if (!seedIds.has(agentId)) continue;
      const labels = agent.labels ?? {};
      const parentRefs = [
        extractParentId(agent),
        typeof labels[MATTER_PARENT_LEAD_ID_LABEL] === "string"
          ? labels[MATTER_PARENT_LEAD_ID_LABEL].trim()
          : null,
        typeof labels[MATTER_ROOT_AGENT_ID_LABEL] === "string"
          ? labels[MATTER_ROOT_AGENT_ID_LABEL].trim()
          : null,
      ];
      for (const parentId of parentRefs) {
        if (!parentId || localAgentIds.has(parentId)) continue;
        let resolvedAny = false;
        for (const cachedWs of hostCache.getAffectedWorkspaces(parentId)) {
          resolvedAny = true;
          if (cachedWs !== workspaceId && otherSubscribed.has(cachedWs)) {
            workspacesToNotify.add(cachedWs);
          }
        }
        const parentWorkspaceId = store.getAgentSessionMeta(parentId)?.workspaceId ?? null;
        if (parentWorkspaceId && parentWorkspaceId !== workspaceId) {
          resolvedAny = true;
          if (otherSubscribed.has(parentWorkspaceId)) {
            workspacesToNotify.add(parentWorkspaceId);
          }
        } else if (parentWorkspaceId === workspaceId) {
          resolvedAny = true;
        }
        if (!resolvedAny) {
          needsConservativeBroadcast = true;
        }
      }
    }

    const targets = needsConservativeBroadcast ? otherSubscribed : workspacesToNotify;
    for (const otherWorkspaceId of targets) {
      markWorkspaceDirty(otherWorkspaceId, "cross-workspace-write");
    }
  }

  async function deliverToSubscribers(
    targets: readonly WorkspaceSubscriber[],
    workspaceId: string,
    agents: PaseoAgent[],
    liveActivities: ReadonlyMap<string, LiveActivity>,
    updatedAt: string,
    precomputed?: {
      focusedAgentId: string | null;
      snapshot: WorkspaceBoardSnapshot;
      digest: string;
    },
  ): Promise<void> {
    if (disposed || targets.length === 0) return;
    const snapshotMs = Date.parse(updatedAt);
    const resolveRootKey = createEffectiveRootKeyResolver(workspaceId, agents, store, hostCache);
    const allKnownAgents = hostCache.isReady() ? hostCache.getAllAgents() : agents;
    const builtByRootKey = new Map<string, { snapshot: WorkspaceBoardSnapshot; digest: string }>();
    if (precomputed) {
      const precomputedRootKey = resolveRootKey(precomputed.focusedAgentId);
      builtByRootKey.set(precomputedRootKey, {
        snapshot: precomputed.snapshot,
        digest: precomputed.digest,
      });
    }

    await Promise.all(
      targets.map(async (sub) => {
        if (disposed || sub.signal.aborted) return;
        try {
          if (snapshotMs < sub.lastPushedMs) return;
          const rootKey = resolveRootKey(sub.focusedAgentId);
          let built = builtByRootKey.get(rootKey);
          if (!built) {
            const snapshot = buildWorkspaceBoardSnapshot({
              workspaceId,
              agents,
              store,
              focusedAgentId: sub.focusedAgentId,
              liveActivities,
              allAgents: allKnownAgents,
              hostCache,
            });
            options?.onSnapshotBuilt?.(workspaceId, snapshot.effectiveRootAgentId);
            const versioned = versionSnapshot(workspaceId, snapshot, updatedAt);
            built = { snapshot: versioned.snapshot, digest: versioned.digest };
            builtByRootKey.set(rootKey, built);
          }
          if (built.digest === sub.lastDigest) return;
          await sub.push(built.snapshot);
          if (snapshotMs >= sub.lastPushedMs) {
            sub.lastDigest = built.digest;
            sub.lastPushedMs = snapshotMs;
          }
        } catch (error) {
          console.error("[paseo-prism/matter] failed to push board snapshot:", error);
        }
      }),
    );
  }

  async function finalizeAndBroadcastSnapshot(
    paseo: PaseoApi,
    workspaceId: string,
    agents: PaseoAgent[],
    focusedAgentId: string | null,
    updatedAt: string,
    affectedAgentIds?: Iterable<string>,
  ): Promise<WorkspaceBoardSnapshot> {
    cacheAgentSnapshotsMeta(store, agents);
    const targets = activeWorkspaceSubscribers(workspaceId);
    const allKnownAgents = hostCache.isReady() ? hostCache.getAllAgents() : agents;
    let liveActivities: ReadonlyMap<string, LiveActivity>;
    if (targets.length === 0) {
      const eligibleAgentIds = selectActivityProbeCandidates(agents, store, {
        workspaceId,
        focusedAgentIds: [focusedAgentId],
        allAgents: allKnownAgents,
        hostCache,
      });
      liveActivities = await activityTracker.collectForRunningAgents(
        resolveLongLivedPaseo(paseo, workspaceId) ?? paseo,
        workspaceId,
        agents,
        undefined,
        { eligibleAgentIds, keepStreams: false, pruneStreams: false },
      );
    } else {
      const subscriberEligibleIds = selectActivityProbeCandidates(agents, store, {
        workspaceId,
        focusedAgentIds: targets.map((sub) => sub.focusedAgentId),
        allAgents: allKnownAgents,
        hostCache,
      });
      const requestEligibleIds = selectActivityProbeCandidates(agents, store, {
        workspaceId,
        focusedAgentIds: [focusedAgentId],
        allAgents: allKnownAgents,
        hostCache,
      });
      const subscriberActivities = await activityTracker.collectForRunningAgents(
        serverPaseo ?? targets[0]?.paseo ?? resolveLongLivedPaseo(paseo, workspaceId) ?? paseo,
        workspaceId,
        agents,
        undefined,
        { eligibleAgentIds: subscriberEligibleIds, keepStreams: true, pruneStreams: true },
      );
      const extraEligibleIds = new Set<string>();
      for (const id of requestEligibleIds) {
        if (!subscriberEligibleIds.has(id)) extraEligibleIds.add(id);
      }
      if (extraEligibleIds.size > 0) {
        const extraActivities = await activityTracker.collectForRunningAgents(
          resolveLongLivedPaseo(paseo, workspaceId) ?? paseo,
          workspaceId,
          agents,
          undefined,
          { eligibleAgentIds: extraEligibleIds, keepStreams: false, pruneStreams: false },
        );
        const merged = new Map(subscriberActivities);
        for (const [id, activity] of extraActivities) merged.set(id, activity);
        liveActivities = merged;
      } else {
        liveActivities = subscriberActivities;
      }
    }
    const rawSnapshot = buildWorkspaceBoardSnapshot({
      workspaceId,
      agents,
      store,
      focusedAgentId,
      liveActivities,
      allAgents: allKnownAgents,
      hostCache,
    });
    options?.onSnapshotBuilt?.(workspaceId, rawSnapshot.effectiveRootAgentId);
    const { snapshot, digest } = versionSnapshot(workspaceId, rawSnapshot, updatedAt);
    await deliverToSubscribers(targets, workspaceId, agents, liveActivities, updatedAt, {
      focusedAgentId,
      snapshot,
      digest,
    });
    scheduleOtherAffectedWorkspaces(workspaceId, agents, affectedAgentIds);
    scheduleGlobalInboxPush();
    return snapshot;
  }

  async function computeAndBroadcastWorkspaceSnapshot(
    paseo: PaseoApi,
    workspaceId: string,
    focusedAgentId?: string | null,
    affectedAgentIds?: Iterable<string>,
  ): Promise<WorkspaceBoardSnapshot> {
    notePaseo(paseo);
    clearWorkspaceDebounce(workspaceId);
    const updatedAt = startSnapshot();
    await store.ensureLoaded();
    const agents = await loadBoardAgents(paseo, workspaceId, Date.parse(updatedAt));
    return finalizeAndBroadcastSnapshot(
      paseo,
      workspaceId,
      agents,
      focusedAgentId ?? null,
      updatedAt,
      affectedAgentIds,
    );
  }

  async function computeSnapshot(
    paseo: PaseoApi,
    workspaceId: string,
    focusedAgentId?: string | null,
  ): Promise<WorkspaceBoardSnapshot> {
    const updatedAt = startSnapshot();
    await store.ensureLoaded();
    const agents = await loadBoardAgents(paseo, workspaceId, Date.parse(updatedAt));
    cacheAgentSnapshotsMeta(store, agents);
    const allKnownAgents = hostCache.isReady() ? hostCache.getAllAgents() : agents;
    const eligibleAgentIds = selectActivityProbeCandidates(agents, store, {
      workspaceId,
      focusedAgentIds: [focusedAgentId ?? null],
      allAgents: allKnownAgents,
      hostCache,
    });
    const liveActivities = await activityTracker.collectForRunningAgents(
      resolveLongLivedPaseo(paseo, workspaceId) ?? paseo,
      workspaceId,
      agents,
      undefined,
      { eligibleAgentIds, keepStreams: false, pruneStreams: false },
    );
    const snapshot = buildWorkspaceBoardSnapshot({
      workspaceId,
      agents,
      store,
      focusedAgentId: focusedAgentId ?? null,
      liveActivities,
      allAgents: allKnownAgents,
      hostCache,
    });
    options?.onSnapshotBuilt?.(workspaceId, snapshot.effectiveRootAgentId);
    return versionSnapshot(workspaceId, snapshot, updatedAt).snapshot;
  }

  async function pushToWorkspace(workspaceId: string): Promise<void> {
    if (disposed) return;
    const targets = activeWorkspaceSubscribers(workspaceId);
    if (targets.length === 0) {
      activityTracker.dropWorkspace(workspaceId);
      return;
    }

    const updatedAt = startSnapshot();
    await store.ensureLoaded();
    if (disposed) return;
    const primaryPaseo = serverPaseo ?? targets[0].paseo;
    let agents: PaseoAgent[];
    let liveActivities: ReadonlyMap<string, LiveActivity>;
    try {
      agents = await loadBoardAgents(primaryPaseo, workspaceId, Date.parse(updatedAt));
      if (disposed) return;
      cacheAgentSnapshotsMeta(store, agents);
      const allKnownAgents = hostCache.isReady() ? hostCache.getAllAgents() : agents;
      const eligibleAgentIds = selectActivityProbeCandidates(agents, store, {
        workspaceId,
        focusedAgentIds: targets.map((sub) => sub.focusedAgentId),
        allAgents: allKnownAgents,
        hostCache,
      });
      liveActivities = await activityTracker.collectForRunningAgents(
        serverPaseo ?? primaryPaseo,
        workspaceId,
        agents,
        undefined,
        { eligibleAgentIds, keepStreams: true, pruneStreams: true },
      );
      if (disposed) return;
    } catch (error) {
      console.error("[paseo-prism/matter] failed to fetch workspace agents for push:", error);
      return;
    }

    await deliverToSubscribers(targets, workspaceId, agents, liveActivities, updatedAt);
  }

  async function runWorkspacePush(workspaceId: string): Promise<void> {
    if (disposed) return;
    if (inFlightPush.has(workspaceId)) {
      pendingPush.add(workspaceId);
      return;
    }
    inFlightPush.add(workspaceId);
    try {
      do {
        pendingPush.delete(workspaceId);
        if (disposed) return;
        await pushToWorkspace(workspaceId);
      } while (!disposed && pendingPush.has(workspaceId));
    } finally {
      inFlightPush.delete(workspaceId);
    }
  }

  function resolveAdaptiveDebounceMs(workspaceId: string): number {
    const timestamp = now();
    const history = (workspaceBurstEvents.get(workspaceId) ?? []).filter(
      (entryMs) => timestamp - entryMs <= BURST_WINDOW_MS,
    );
    history.push(timestamp);
    workspaceBurstEvents.set(workspaceId, history);
    return history.length >= BURST_EVENT_THRESHOLD ? burstDebounceMs : debounceMs;
  }

  function markWorkspaceDirty(workspaceId: string | null, reason = "event"): void {
    if (disposed) return;
    lastActivityEventMs = now();
    if (reason !== "live-activity") {
      scheduleGlobalInboxPush();
    }
    if (!workspaceId) {
      const workspaceIds = new Set(
        Array.from(subscribers.values())
          .filter((sub) => !sub.signal.aborted)
          .map((sub) => sub.workspaceId),
      );
      for (const id of workspaceIds) {
        markWorkspaceDirty(id, reason);
      }
      return;
    }
    if (!hasActiveSubscribers(workspaceId)) return;
    dirtyWorkspaces.add(workspaceId);
    if (debounceTimers.has(workspaceId)) return;
    const waitMs = resolveAdaptiveDebounceMs(workspaceId);
    const timer = setTimeout(() => {
      debounceTimers.delete(workspaceId);
      if (disposed || !dirtyWorkspaces.delete(workspaceId)) return;
      void track(runWorkspacePush(workspaceId).catch((error) => console.error("[matter-board] push failed", error)));
    }, waitMs);
    debounceTimers.set(workspaceId, timer);
  }

  function markAffectedAgentWorkspacesDirty(
    agentId: string,
    workspaceId: string | null,
    reason: string,
    parentHints?: readonly (string | null | undefined)[],
  ): void {
    if (disposed) return;
    const metaLabels = store.getAgentSessionMeta(agentId)?.labels ?? {};
    const allParentHints = [
      ...(parentHints ?? []),
      typeof metaLabels[MATTER_PARENT_LEAD_ID_LABEL] === "string"
        ? metaLabels[MATTER_PARENT_LEAD_ID_LABEL].trim()
        : null,
      typeof metaLabels[MATTER_ROOT_AGENT_ID_LABEL] === "string"
        ? metaLabels[MATTER_ROOT_AGENT_ID_LABEL].trim()
        : null,
    ].filter((value): value is string => Boolean(value));

    const affected = new Set<string>(
      hostCache.getAffectedWorkspaces(agentId, workspaceId, allParentHints),
    );
    let unresolvedParent = false;
    for (const parentId of allParentHints) {
      const fromCache = hostCache.getAffectedWorkspaces(parentId);
      const fromMeta = store.getAgentSessionMeta(parentId)?.workspaceId ?? null;
      if (fromMeta) affected.add(fromMeta);
      if (fromCache.size === 0 && !fromMeta) {
        unresolvedParent = true;
      }
    }

    if (unresolvedParent || affected.size === 0) {
      markWorkspaceDirty(null, `${reason}:fallback`);
      return;
    }
    for (const affectedWs of affected) {
      markWorkspaceDirty(affectedWs, reason);
    }
  }

  function markAffectedByHook(
    agent: PluginHookAgent,
    event: HookAgentPatch["event"],
    extra?: { turnId?: string | null; archivedAt?: string | null; outcome?: PluginTurnOutcome },
  ): void {
    const storedLabels = store.getAgentSessionMeta(agent.id)?.labels;
    const rawHookLabels = (agent as { labels?: unknown }).labels;
    const hookLabels =
      rawHookLabels && typeof rawHookLabels === "object" && !Array.isArray(rawHookLabels)
        ? Object.fromEntries(
            Object.entries(rawHookLabels).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : undefined;
    const mergedLabels =
      storedLabels || hookLabels ? { ...(storedLabels ?? {}), ...(hookLabels ?? {}) } : undefined;
    const patchedWorkspaces = hostCache.patchFromHook({
      agent,
      event,
      ...extra,
      ...(mergedLabels ? { labels: mergedLabels } : {}),
    });
    const hasLabelParentHint = Boolean(
      (typeof mergedLabels?.[MATTER_PARENT_LEAD_ID_LABEL] === "string" &&
        mergedLabels[MATTER_PARENT_LEAD_ID_LABEL].trim()) ||
        (typeof mergedLabels?.[MATTER_ROOT_AGENT_ID_LABEL] === "string" &&
          mergedLabels[MATTER_ROOT_AGENT_ID_LABEL].trim()),
    );
    if (patchedWorkspaces.size > 0 && !agent.parentAgentId && !hasLabelParentHint) {
      for (const wsId of patchedWorkspaces) {
        markWorkspaceDirty(wsId, `hook:${event}`);
      }
      return;
    }
    markAffectedAgentWorkspacesDirty(agent.id, agent.workspaceId, `hook:${event}`, [
      agent.parentAgentId,
    ]);
  }

  function clearReconcileTimer(): void {
    if (reconcileTimer) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
  }

  function computeNextReconcileDelayMs(): number | null {
    if (disposed) return null;
    const hasSubs = hasAnyActiveSubscriber();
    const hasBatches = hasPendingBatches();
    if (!hasSubs && !hasBatches) return null;

    const currentMs = now();
    const hasRunning = hasBatches || hostCache.hasAnyRunningAgent();
    const idleDurationMs = currentMs - lastActivityEventMs;
    const activeCycleMs = hasRunning
      ? activeReconcileIntervalMs
      : idleDurationMs < recentActivityWindowMs
        ? recentIdleReconcileIntervalMs
        : longIdleReconcileIntervalMs;
    const remainingUntilFullMs = Math.max(
      10,
      lastFullReconcileMs + fullReconcileIntervalMs - currentMs,
    );
    const baseDelayMs = Math.min(activeCycleMs, remainingUntilFullMs);
    if (reconcileBackoffUntilMs > currentMs) {
      return Math.max(baseDelayMs, reconcileBackoffUntilMs - currentMs);
    }
    return baseDelayMs;
  }

  function scheduleNextReconcile(): void {
    clearReconcileTimer();
    const delayMs = computeNextReconcileDelayMs();
    if (delayMs === null) return;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      if (disposed) return;
      void track(
        runAdaptiveReconcile().catch((error) => {
          console.error("[matter-board] adaptive reconcile failed", error);
        }),
      );
    }, delayMs);
  }

  async function runAdaptiveReconcile(): Promise<void> {
    if (disposed) return;
    const activeSubPaseo = resolveLongLivedPaseo() ?? undefined;
    try {
      if (hasPendingBatches()) {
        await batches.sweep(now(), activeSubPaseo);
      }
      if (activeSubPaseo) {
        options?.onPaseoAvailable?.(activeSubPaseo);
        const currentMs = now();
        const needFull = currentMs - lastFullReconcileMs >= fullReconcileIntervalMs;
        if (hostCache.isLiveSubscribed()) {
          await hostCache.reconcileNow(activeSubPaseo, {
            activeOnly: !needFull,
            reason: "periodic",
          });
          if (needFull) {
            lastFullReconcileMs = now();
          }
        } else if (hasAnyActiveSubscriber()) {
          const prevFullMs = hostCache.getStats().lastFullReconcileMs;
          await hostCache.reconcileNow(activeSubPaseo, {
            activeOnly: !needFull,
            reason: "periodic",
          });
          if (needFull || hostCache.getStats().lastFullReconcileMs !== prevFullMs) {
            lastFullReconcileMs = now();
          }
          if (!hostCache.isLiveSubscribed() && hostCache.hasAnyRunningAgent()) {
            const subscribedWorkspaces = new Set(
              Array.from(subscribers.values())
                .filter((sub) => !sub.signal.aborted)
                .map((sub) => sub.workspaceId),
            );
            for (const wsId of subscribedWorkspaces) {
              const wsAgents = hostCache.getScopedBoardAgents(wsId);
              if (wsAgents.some((agent) => !agent.archivedAt && isAgentRunning(agent))) {
                markWorkspaceDirty(wsId, "reconcile:running-fallback");
              }
            }
          }
          if (hasActiveGlobalInboxSubscribers()) {
            scheduleGlobalInboxPush();
          }
        }
      }
      pruneInactiveWorkspaceRevisions();
      consecutiveReconcileFailures = 0;
      reconcileBackoffUntilMs = 0;
    } catch (error) {
      consecutiveReconcileFailures += 1;
      const backoffMs = Math.min(
        30_000,
        1_000 * 2 ** Math.min(5, consecutiveReconcileFailures - 1),
      );
      reconcileBackoffUntilMs = now() + backoffMs;
      throw error;
    } finally {
      scheduleNextReconcile();
    }
  }

  // 1. RPCs & Live Subscription
  server.handle(boardGetRpc, tracked(async ({ workspaceId, focusedAgentId }, { paseo }) => {
    notePaseo(paseo);
    return computeSnapshot(paseo, workspaceId, focusedAgentId);
  }));

  server.handle(boardAttentionRpc, tracked(async ({ workspaceId, focusedAgentId }, { paseo }) => {
    notePaseo(paseo);
    const snapshot = await computeSnapshot(paseo, workspaceId, focusedAgentId);
    const topMatter = snapshot.matters.find(
      (item) =>
        !item.hidden &&
        !item.archived &&
        (item.status === "waiting_user" || item.status === "error"),
    );
    return {
      workspaceId,
      attentionCount: snapshot.summary.attentionCount,
      waitingUserCount: snapshot.summary.waitingUserCount,
      approvalCount: snapshot.summary.approvalCount ?? 0,
      decisionCount: snapshot.summary.decisionCount ?? 0,
      reviewCount: snapshot.summary.reviewCount,
      unreadCount: snapshot.summary.unreadCount ?? 0,
      errorCount: snapshot.summary.errorCount,
      topReason: topMatter?.needsUserReason ?? null,
      topMatterTitle: topMatter?.title ?? null,
    };
  }));

  server.handle(boardSubscribeContract, tracked(async ({ workspaceId, focusedAgentId }, context) => {
    notePaseo(context.paseo);
    const id = `sub_${++subscriberSeq}`;
    const entry: WorkspaceSubscriber = {
      id,
      workspaceId,
      focusedAgentId: focusedAgentId ?? null,
      paseo: context.paseo,
      push: context.push,
      signal: context.signal,
      lastDigest: null,
      lastPushedMs: 0,
    };
    subscribers.set(id, entry);

    try {
      // Initial and periodic deliveries share the same serial queue and digest.
      await runWorkspacePush(workspaceId);
    } catch (error) {
      console.error("[paseo-prism/matter] initial subscription push failed:", error);
    }
    scheduleNextReconcile();

    return () => {
      subscribers.delete(id);
      const nextLongLived = resolveLongLivedPaseo();
      if (nextLongLived) {
        latestPaseo = nextLongLived;
        batches.attachPaseo(nextLongLived);
      }
      const hasMoreForWorkspace = Array.from(subscribers.values()).some(
        (sub) => sub.workspaceId === workspaceId && !sub.signal.aborted,
      );
      if (!hasMoreForWorkspace) {
        clearWorkspaceDebounce(workspaceId);
        workspaceBurstEvents.delete(workspaceId);
        activityTracker.dropWorkspace(workspaceId);
        if (!isWorkspaceActiveForRevisions(workspaceId)) {
          workspaceRevisions.delete(workspaceId);
        }
      }
      if (!hasAnyActiveSubscriber() && !hasPendingBatches()) {
        clearReconcileTimer();
      } else {
        scheduleNextReconcile();
      }
    };
  }));

  server.handle(boardGlobalInboxRpc, tracked(async (_input, { paseo }) => {
    notePaseo(paseo);
    const { snapshot } = await computeGlobalInboxSnapshot(paseo);
    return snapshot;
  }));

  server.handle(boardGlobalInboxSubscribeContract, tracked(async (_input, context) => {
    notePaseo(context.paseo);
    const id = `gsub_${++subscriberSeq}`;
    const entry: GlobalInboxSubscriber = {
      id,
      paseo: context.paseo,
      push: context.push,
      signal: context.signal,
      lastDigest: null,
      lastPushedMs: 0,
    };
    globalInboxSubscribers.set(id, entry);

    try {
      await runGlobalInboxPush();
    } catch (error) {
      console.error("[paseo-prism/matter] initial global inbox subscription push failed:", error);
    }
    scheduleNextReconcile();

    return () => {
      globalInboxSubscribers.delete(id);
      const nextLongLived = resolveLongLivedPaseo();
      if (nextLongLived) {
        latestPaseo = nextLongLived;
        batches.attachPaseo(nextLongLived);
      }
      if (!hasActiveGlobalInboxSubscribers()) {
        clearGlobalInboxDebounce();
      }
      if (!hasAnyActiveSubscriber() && !hasPendingBatches()) {
        clearReconcileTimer();
      } else {
        scheduleNextReconcile();
      }
    };
  }));

  server.handle(
    boardRespondPermissionRpc,
    tracked(
      async (
        { workspaceId, agentId, requestId, behavior, expectedLabel, expectedDescription, message },
        { paseo },
      ) => {
        notePaseo(paseo);
        await store.ensureLoaded();
        let target: PaseoAgent;
        try {
          target = await requireAndCacheMatterTarget(paseo, workspaceId, agentId);
        } catch (error) {
          if (error instanceof MatterActionError && error.failure.issue === "sessionMissing") {
            return { ok: false, issue: "sessionMissing" as const, error: null };
          }
          return {
            ok: false,
            issue: "actionFailed" as const,
            error: error instanceof Error ? error.message : String(error),
          };
        }

        if (target.archivedAt || target.status === "closed") {
          return { ok: false, issue: "stale" as const, error: null };
        }

        const pendingList = Array.isArray(target.pendingPermissions)
          ? target.pendingPermissions
          : [];
        const matched = pendingList.find((req) => req.id === requestId);
        if (!matched) {
          return { ok: false, issue: "stale" as const, error: null };
        }

        const actualLabel =
          (typeof matched.title === "string" && matched.title.trim()) ||
          (typeof matched.name === "string" && matched.name.trim()) ||
          "";
        const actualDescription =
          typeof matched.description === "string" ? matched.description.trim() : "";
        if (expectedLabel !== undefined && actualLabel !== expectedLabel.trim()) {
          return { ok: false, issue: "stale" as const, error: null };
        }
        if (expectedDescription !== undefined && actualDescription !== expectedDescription.trim()) {
          return { ok: false, issue: "stale" as const, error: null };
        }

        const handle = paseo.agents.ref(agentId);
        if (typeof handle.respondToPermission !== "function") {
          return {
            ok: false,
            issue: "actionFailed" as const,
            error: "respondToPermission is unavailable",
          };
        }

        const trimmedMessage =
          typeof message === "string" && message.trim() ? message.trim() : undefined;
        const response =
          behavior === "allow"
            ? ({ behavior: "allow" } as const)
            : ({
                behavior: "deny",
                ...(trimmedMessage ? { message: trimmedMessage } : {}),
              } as const);

        try {
          await handle.respondToPermission({ requestId, response });
        } catch (error) {
          return {
            ok: false,
            issue: "actionFailed" as const,
            error: error instanceof Error ? error.message : String(error),
          };
        }

        const afterRefreshed =
          typeof handle.refresh === "function"
            ? await handle.refresh().catch(() => null)
            : null;
        const afterAgent = afterRefreshed?.agent;
        const targetParentHints = [
          extractParentId(target),
          typeof target.labels?.[MATTER_PARENT_LEAD_ID_LABEL] === "string"
            ? target.labels[MATTER_PARENT_LEAD_ID_LABEL].trim()
            : null,
          typeof target.labels?.[MATTER_ROOT_AGENT_ID_LABEL] === "string"
            ? target.labels[MATTER_ROOT_AGENT_ID_LABEL].trim()
            : null,
        ];
        const markPermissionRelatedDirty = () => {
          markAffectedAgentWorkspacesDirty(
            agentId,
            target.workspaceId ?? workspaceId,
            "respond-permission",
            targetParentHints,
          );
          if (workspaceId && workspaceId !== target.workspaceId) {
            markWorkspaceDirty(workspaceId, "respond-permission");
          }
        };
        if (afterAgent) {
          hostCache.upsertAgent(afterAgent, { notify: false });
          const stillPending = Array.isArray(afterAgent.pendingPermissions)
            ? afterAgent.pendingPermissions.some((req) => req.id === requestId)
            : false;
          if (stillPending) {
            markPermissionRelatedDirty();
            return {
              ok: false,
              issue: "actionFailed" as const,
              error: "Permission request is still pending",
            };
          }
        }

        store.recordPermissionAfter(agentId, target.workspaceId ?? workspaceId, requestId);
        markPermissionRelatedDirty();
        return { ok: true };
      },
    ),
  );

  async function validateManualOrderId(
    paseo: PaseoApi,
    workspaceId: string,
    id: string,
  ): Promise<void> {
    const persisted = store.getMatterById(id);
    if (persisted && persisted.matterId === id && persisted.agentId && persisted.agentId !== id) {
      await requireAndCacheMatterTarget(paseo, workspaceId, persisted.agentId);
      return;
    }
    if (hostCache.isLiveSubscribed() || hostCache.isReady()) {
      const matchedPeer = hostCache
        .getScopedBoardAgents(workspaceId)
        .find((agent) => agent.workspaceId === workspaceId && agent.labels?.["matter.id"] === id);
      if (matchedPeer) {
        await requireAndCacheMatterTarget(paseo, workspaceId, matchedPeer.id);
        return;
      }
    }
    await requireAndCacheMatterTarget(paseo, workspaceId, id);
  }

  server.handle(boardSetWorkspacePrefsRpc, tracked(async (input, { paseo }) => {
    notePaseo(paseo);
    await store.ensureLoaded();
    if (input.selectedRootAgentId != null) {
      await requireAndCacheMatterTarget(paseo, input.workspaceId, input.selectedRootAgentId);
    }
    for (const id of new Set(input.manualOrder)) {
      await validateManualOrderId(paseo, input.workspaceId, id);
    }
    store.setWorkspacePrefs(input.workspaceId, {
      ...(input.viewMode !== undefined ? { viewMode: input.viewMode } : {}),
      ...(input.selectedRootAgentId !== undefined
        ? { selectedRootAgentId: input.selectedRootAgentId }
        : {}),
      ...(input.hideDone !== undefined ? { hideDone: input.hideDone } : {}),
      ...(input.sortMode !== undefined ? { sortMode: input.sortMode } : {}),
      ...(input.manualOrder !== undefined ? { manualOrder: input.manualOrder } : {}),
    });
    return computeAndBroadcastWorkspaceSnapshot(paseo, input.workspaceId, null);
  }));

  server.handle(boardSetSortModeRpc, tracked(async ({ workspaceId, sortMode }, { paseo }) => {
    notePaseo(paseo);
    await store.ensureLoaded();
    store.setWorkspaceSortMode(workspaceId, sortMode);
    return computeAndBroadcastWorkspaceSnapshot(paseo, workspaceId, null);
  }));

  server.handle(boardSetSortOrderRpc, tracked(async ({ workspaceId, orderedAgentIds, orderedMatterIds }, { paseo }) => {
    notePaseo(paseo);
    await store.ensureLoaded();
    for (const id of new Set(orderedAgentIds)) {
      await requireAndCacheMatterTarget(paseo, workspaceId, id);
    }
    for (const id of new Set(orderedMatterIds ?? [])) {
      await validateManualOrderId(paseo, workspaceId, id);
    }
    store.setWorkspaceSortOrder(workspaceId, orderedMatterIds?.length ? orderedMatterIds : orderedAgentIds);
    return computeAndBroadcastWorkspaceSnapshot(paseo, workspaceId, null);
  }));

  server.handle(
    boardSendMessageRpc,
    tracked(async ({ workspaceId, agentId, message, matterId, adoptRecommendation }, { paseo }) => {
      notePaseo(paseo);
      await store.ensureLoaded();
      const target = await requireAndCacheMatterTarget(paseo, workspaceId, agentId);
      const result = await sendMessageWithQueueFallback(
        paseo,
        agentId,
        message,
        target.workspaceId ?? workspaceId,
      );
      if (result.ok) {
        let adopted = false;
        if (adoptRecommendation === true) {
          const cleanMatterId =
            typeof matterId === "string" && matterId.trim() ? matterId.trim() : null;
          let adoptedKey = cleanMatterId ?? agentId;
          adopted = store.markMatterAdopted(adoptedKey);
          if (!adopted && cleanMatterId && cleanMatterId !== agentId) {
            adoptedKey = agentId;
            adopted = store.markMatterAdopted(agentId);
          }
          if (adopted) {
            const adoptedRecord = store.getMatterById(adoptedKey) ?? store.getMatter(adoptedKey);
            markAffectedAgentWorkspacesDirty(agentId, workspaceId, "adopt-recommendation");
            if (target.workspaceId && target.workspaceId !== workspaceId) {
              markWorkspaceDirty(target.workspaceId, "adopt-recommendation");
            }
            if (adoptedRecord?.agentId && adoptedRecord.agentId !== agentId) {
              markAffectedAgentWorkspacesDirty(
                adoptedRecord.agentId,
                adoptedRecord.workspaceId ?? workspaceId,
                "adopt-recommendation",
              );
            }
            for (const execId of adoptedRecord?.executorIds ?? []) {
              if (execId === agentId || execId === adoptedRecord?.agentId) continue;
              markAffectedAgentWorkspacesDirty(
                execId,
                adoptedRecord?.workspaceId ?? workspaceId,
                "adopt-recommendation",
              );
            }
            if (
              adoptedRecord?.workspaceId &&
              adoptedRecord.workspaceId !== workspaceId &&
              adoptedRecord.workspaceId !== target.workspaceId
            ) {
              markWorkspaceDirty(adoptedRecord.workspaceId, "adopt-recommendation");
            }
            const flushTasks: Promise<void>[] = [];
            const immediateWorkspaces = Array.from(dirtyWorkspaces);
            for (const dirtyWs of immediateWorkspaces) {
              clearWorkspaceDebounce(dirtyWs);
              if (hasActiveSubscribers(dirtyWs)) {
                flushTasks.push(
                  track(
                    runWorkspacePush(dirtyWs).catch((error) =>
                      console.error("[matter-board] push failed", error),
                    ),
                  ),
                );
              }
            }
            if (hasActiveGlobalInboxSubscribers()) {
              clearGlobalInboxDebounce();
              flushTasks.push(
                track(
                  runGlobalInboxPush().catch((error) =>
                    console.error("[matter-board] global inbox push failed", error),
                  ),
                ),
              );
            }
            scheduleNextReconcile();
            if (flushTasks.length > 0) {
              await Promise.allSettled(flushTasks);
            }
          }
        }
        if (!adopted) {
          markAffectedAgentWorkspacesDirty(agentId, workspaceId, "send-message");
        }
      }
      return result;
    }),
  );

  async function resolveMatter(
    paseo: PaseoApi,
    input: BoardResolutionInput,
    action: "clear" | "complete",
    onResolved?: (card: MatterCard) => void,
  ) {
    notePaseo(paseo);
    const { workspaceId, agentId, matterId, expectedResolutionToken } = input;
    const stale = { issue: "stale" } as const;
    await store.ensureLoaded();
    const target = await requireAndCacheMatterTarget(paseo, workspaceId, agentId);
    const priorDebounce = debounceTimers.get(workspaceId);
    const readStartMs = Date.now();
    const agents = await loadBoardAgents(paseo, workspaceId, readStartMs);
    const allKnownAgents = hostCache.isReady() ? hostCache.getAllAgents() : agents;
    const { nodesById, childrenByParent } = buildAgentTree(agents, store, {
      allAgents: allKnownAgents,
      hostCache,
    });
    const listed = nodesById.get(agentId)?.agent;
    assertMatterTarget(listed, workspaceId, agentId, { agents, hostCache, store });
    if (target.archivedAt || listed.archivedAt) return stale;

    // A hook may already have observed a new turn while the host list still says idle.
    const { peers, descendants } = collectMatterPeerAndDescendantNodes({
      matterId,
      agentId,
      nodesById,
      childrenByParent,
      store,
    });
    const checkedAgents = [
      target,
      listed,
      ...peers.map((peer) => peer.agent),
      ...descendants.map(({ node }) => node.agent),
    ];
    for (const agent of checkedAgents) {
      if (agent.archivedAt) continue;
      const runtime = store.getRuntime(agent.id);
      if (isAgentRunning(agent) ||
          agent.attentionReason === "permission" || agent.pendingPermissions?.length ||
          (runtime?.turnStartedAt && !runtime.turnEndedAt && !runtime.endedByCloseFallback)) return stale;
    }

    // From the final host read through the store write there is no await.
    store.reconcileObservedAgents(agents);
    const snapshotCards = buildWorkspaceBoardSnapshot({
      workspaceId,
      agents,
      store,
      focusedAgentId: agentId,
      allAgents: allKnownAgents,
      hostCache,
      readOnly: true,
    }).matters;
    const card =
      (matterId ? snapshotCards.find((item) => item.matterId === matterId) : undefined) ??
      snapshotCards.find((item) => item.agentId === agentId);
    const targetRuntime = store.getRuntime(target.id);
    const targetHasFreshLiveError =
      !isAgentSelfRecoveredFromError(target, targetRuntime) &&
      (target.status === "error" || target.attentionReason === "error") &&
      (listed.status !== target.status ||
        listed.attentionReason !== target.attentionReason ||
        (target.attentionTimestamp ?? null) !== (listed.attentionTimestamp ?? null) ||
        (target.lastError ?? null) !== (listed.lastError ?? null));
    if (
      targetHasFreshLiveError ||
      !card ||
      card.hasLiveError ||
      card.agentStatus === "error" ||
      !store.resolveFromBoard(card, action, expectedResolutionToken)
    ) {
      return stale;
    }
    onResolved?.(card);
    if (action === "complete") {
      const completedMatterId = card.matterId?.trim() || matterId?.trim() || agentId;
      if (completedMatterId) {
        await batches.onMatterStatusChanged?.(
          completedMatterId,
          "done",
          resolveLongLivedPaseo(paseo, workspaceId) ?? paseo,
        );
        scheduleNextReconcile();
      }
    }
    clearWorkspaceDebounce(workspaceId, priorDebounce);
    const updatedAt = startSnapshot();
    const responseFocusedAgentId = input.focusedAgentId !== undefined ? input.focusedAgentId : agentId;
    return finalizeAndBroadcastSnapshot(
      paseo,
      workspaceId,
      agents,
      responseFocusedAgentId,
      updatedAt,
      [agentId],
    );
  }

  async function verifyDeliverableResolutionToken(
    paseo: PaseoApi,
    input: {
      readonly workspaceId: string;
      readonly agentId: string;
      readonly matterId?: string;
      readonly resolvedMatterId: string;
      readonly expectedResolutionToken: string;
    },
  ): Promise<boolean> {
    const readStartMs = Date.now();
    const agents = await loadBoardAgents(paseo, input.workspaceId, readStartMs);
    const allKnownAgents = hostCache.isReady() ? hostCache.getAllAgents() : agents;
    store.reconcileObservedAgents(agents);
    const snapshotCards = buildWorkspaceBoardSnapshot({
      workspaceId: input.workspaceId,
      agents,
      store,
      focusedAgentId: input.agentId,
      allAgents: allKnownAgents,
      hostCache,
      readOnly: true,
    }).matters;
    const card =
      (input.matterId ? snapshotCards.find((item) => item.matterId === input.matterId) : undefined) ??
      snapshotCards.find((item) => item.agentId === input.agentId) ??
      (input.resolvedMatterId !== input.agentId
        ? snapshotCards.find((item) => item.matterId === input.resolvedMatterId)
        : undefined) ??
      snapshotCards.find((item) => item.subagents.some((member) => member.agentId === input.agentId));
    if (!card) return false;
    return store.resolutionToken(card) === input.expectedResolutionToken;
  }

  server.handle(boardClearAttentionRpc, tracked((input, { paseo }) => resolveMatter(paseo, input, "clear")));
  server.handle(boardCompleteMatterRpc, tracked((input, { paseo }) => resolveMatter(paseo, input, "complete")));

  server.handle(
    boardAcceptDeliverableRpc,
    tracked(
      async (
        {
          workspaceId,
          agentId,
          matterId,
          resultId,
          decision,
          note,
          completeMatter,
          expectedResolutionToken,
          focusedAgentId,
        },
        { paseo },
      ) => {
        notePaseo(paseo);
        await store.ensureLoaded();
        let target: PaseoAgent;
        try {
          target = await requireAndCacheMatterTarget(paseo, workspaceId, agentId);
        } catch (error) {
          return {
            issue: "actionFailed" as const,
            error: error instanceof Error ? error.message : String(error),
          };
        }

        const resolvedMatterId = matterId ?? store.resolveMatterIdForAgent(agentId) ?? agentId;
        if (resultId) {
          const existingResult = store.getDeliveryResult(resultId);
          if (!existingResult) {
            return { issue: "actionFailed" as const, error: "Delivery result not found" };
          }
          const candidateMatterId =
            existingResult.matterId ?? store.resolveMatterIdForAgent(existingResult.agentId) ?? null;
          const inScope =
            existingResult.agentId === agentId ||
            candidateMatterId === resolvedMatterId ||
            (Boolean(matterId) && candidateMatterId === matterId);
          if (!inScope) {
            return { issue: "actionFailed" as const, error: "Delivery result out of matter scope" };
          }
        }

        if (decision === "accepted") {
          if (completeMatter !== false) {
            return resolveMatter(
              paseo,
              {
                workspaceId,
                agentId,
                matterId,
                expectedResolutionToken,
                focusedAgentId,
              },
              "complete",
              (card) => {
                store.recordDeliverableAcceptance({
                  matterId: matterId ?? card.matterId,
                  agentId,
                  resultId,
                  decision: "accepted",
                  note,
                });
              },
            );
          }
          if (expectedResolutionToken !== undefined) {
            const trimmedExpectedToken = expectedResolutionToken.trim();
            if (!trimmedExpectedToken) {
              return { issue: "stale" as const };
            }
            const tokenMatches = await verifyDeliverableResolutionToken(paseo, {
              workspaceId,
              agentId,
              matterId,
              resolvedMatterId,
              expectedResolutionToken: trimmedExpectedToken,
            });
            if (!tokenMatches) {
              return { issue: "stale" as const };
            }
          }
          const updated = store.recordDeliverableAcceptance({
            matterId: resolvedMatterId,
            agentId,
            resultId,
            decision: "accepted",
            note,
          });
          if (resultId && !updated) {
            return { issue: "actionFailed" as const, error: "Delivery result not found" };
          }
          return computeAndBroadcastWorkspaceSnapshot(
            paseo,
            workspaceId,
            focusedAgentId ?? null,
            [agentId],
          );
        }

        if (expectedResolutionToken !== undefined) {
          const trimmedExpectedToken = expectedResolutionToken.trim();
          if (!trimmedExpectedToken) {
            return { issue: "stale" as const };
          }
          const tokenMatches = await verifyDeliverableResolutionToken(paseo, {
            workspaceId,
            agentId,
            matterId,
            resolvedMatterId,
            expectedResolutionToken: trimmedExpectedToken,
          });
          if (!tokenMatches) {
            return { issue: "stale" as const };
          }
        }

        const matchedResult = resultId
          ? store.getDeliveryResult(resultId)
          : (() => {
              const candidates = store.getResultsForMatter(resolvedMatterId, new Set([agentId]));
              const agentMatches = candidates.filter((item) => item.agentId === agentId);
              return (agentMatches.length > 0 ? agentMatches : candidates).at(-1);
            })();
        const trimmedNote = typeof note === "string" && note.trim() ? note.trim() : null;
        const returnMessage = [
          "【交付物退回补证】",
          ...(matchedResult?.title ? [`交付对象：${matchedResult.title}`] : []),
          ...(matchedResult?.headline ? [`原交付摘要：${matchedResult.headline}`] : []),
          ...(matchedResult?.resultId ? [`结果编号：${matchedResult.resultId}`] : []),
          `退回原因：${trimmedNote ?? "验收未通过，请补充修改与验证证据后重新汇报。"}`,
          "请针对上述退回原因完成修复并执行对应验证命令（如 typecheck / test / build），附变更文件清单与验证结果后重新提交。",
        ].join("\n");

        const sent = await sendMessageWithQueueFallback(
          paseo,
          agentId,
          returnMessage,
          target.workspaceId ?? workspaceId,
        );
        if (!sent.ok) {
          return {
            issue: "actionFailed" as const,
            error: sent.error ?? "Failed to send return message",
          };
        }

        store.recordDeliverableAcceptance({
          matterId: resolvedMatterId,
          agentId,
          resultId: matchedResult?.resultId ?? resultId,
          decision: "returned",
          note: trimmedNote,
        });
        return computeAndBroadcastWorkspaceSnapshot(
          paseo,
          workspaceId,
          focusedAgentId ?? null,
          [agentId],
        );
      },
    ),
  );

  server.handle(boardToggleMatterHiddenRpc, tracked(async ({ workspaceId, agentId, matterId, hidden }, { paseo }) => {
    notePaseo(paseo);
    await store.ensureLoaded();
    const target = await requireAndCacheMatterTarget(paseo, workspaceId, agentId);
    const existingByMatter = matterId ? store.getMatterById(matterId) : undefined;
    store.upsertMatter(matterId ?? agentId, {
      workspaceId: existingByMatter?.workspaceId ?? workspaceId,
      hidden,
      ...(matterId
        ? { matterId, ...(!existingByMatter ? { agentId: target.id } : {}) }
        : {}),
    });
    return computeAndBroadcastWorkspaceSnapshot(paseo, workspaceId, null, [agentId]);
  }));

  server.handle(boardRestoreAllHiddenRpc, tracked(async ({ workspaceId }, { paseo }) => {
    notePaseo(paseo);
    await store.ensureLoaded();
    const records = store.hiddenMatterRecords(workspaceId);
    const verifiedKeys = new Set<string>();
    const affectedAgentIds = new Set<string>();
    const hasCache = hostCache.isLiveSubscribed() || hostCache.isReady();
    for (const record of records) {
      const recordMatterId = record.matterId ?? null;
      const isLegacyMatterIdPrimary = Boolean(recordMatterId && record.agentId === recordMatterId);
      const candidates: string[] = [];
      const pushUnique = (id: string | null | undefined) => {
        const trimmed = id?.trim();
        if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
      };
      const realExecutors = (record.executorIds ?? []).filter(
        (id) => Boolean(id) && id !== recordMatterId,
      );
      const orderedExecutors = hasCache
        ? [...realExecutors].sort((left, right) => {
            const leftAgent = hostCache.getAgent(left);
            const rightAgent = hostCache.getAgent(right);
            const leftAlive = leftAgent && !leftAgent.archivedAt && leftAgent.status !== "closed" ? 0 : 1;
            const rightAlive = rightAgent && !rightAgent.archivedAt && rightAgent.status !== "closed" ? 0 : 1;
            return leftAlive - rightAlive;
          })
        : realExecutors;
      if (isLegacyMatterIdPrimary && hasCache && !hostCache.getAgent(record.agentId)) {
        for (const execId of orderedExecutors) pushUnique(execId);
        pushUnique(record.agentId);
      } else {
        pushUnique(record.agentId);
        if (isLegacyMatterIdPrimary) {
          for (const execId of orderedExecutors) pushUnique(execId);
        }
      }

      let resolvedAgent: PaseoAgent | null = null;
      let archivedFallback: PaseoAgent | null = null;
      let lastError: unknown = null;
      for (const candidateId of candidates) {
        try {
          const target = await requireAndCacheMatterTarget(paseo, workspaceId, candidateId);
          if (!target.archivedAt && target.status !== "closed") {
            resolvedAgent = target;
            break;
          }
          if (!archivedFallback) {
            archivedFallback = target;
          }
        } catch (error) {
          lastError = error;
        }
      }
      const verifiedAgent = resolvedAgent ?? archivedFallback;
      if (!verifiedAgent) {
        throw lastError;
      }
      affectedAgentIds.add(verifiedAgent.id);
      verifiedKeys.add(verifiedAgent.id);
      verifiedKeys.add(record.agentId);
      if (recordMatterId) verifiedKeys.add(recordMatterId);
    }
    store.restoreAllHiddenInWorkspace(workspaceId, verifiedKeys);
    return computeAndBroadcastWorkspaceSnapshot(paseo, workspaceId, null, affectedAgentIds);
  }));

  server.handle(boardArchiveMatterRpc, tracked(({ workspaceId, agentId, matterId }, { paseo }) => reportActionFailure(async () => {
    notePaseo(paseo);
    await store.ensureLoaded();
    const cachedCrossWs = hostCache.isLiveSubscribed() || hostCache.isReady()
      ? hostCache.getScopedBoardAgents(workspaceId)
      : undefined;
    const archived = await archiveMatterWithPaseo({
      paseo,
      workspaceId,
      agentId,
      ...(matterId ? { matterId } : {}),
      store,
      hostCache,
      ...(cachedCrossWs ? { extraAgents: cachedCrossWs } : {}),
    });
    for (const archivedId of archived.archivedAgentIds) {
      const existing = hostCache.getAgent(archivedId);
      if (existing) {
        hostCache.upsertAgent(
          { ...existing, archivedAt: archived.archivedAt, status: "closed", activeTurn: null },
          { notify: false },
        );
      }
    }
    return computeAndBroadcastWorkspaceSnapshot(paseo, workspaceId, null, archived.archivedAgentIds);
  })));

  server.handle(boardUnarchiveMatterRpc, tracked(({ workspaceId, agentId, matterId }, { paseo }) => reportActionFailure(async () => {
    notePaseo(paseo);
    await store.ensureLoaded();
    const cachedAgents = hostCache.isLiveSubscribed() || hostCache.isReady()
      ? hostCache.getScopedBoardAgents(workspaceId)
      : undefined;
    const unarchived = await unarchiveMatterWithPaseo({
      paseo,
      workspaceId,
      agentId,
      ...(matterId ? { matterId } : {}),
      store,
      hostCache,
      ...(cachedAgents ? { agents: cachedAgents } : {}),
    });
    const unarchivedIds = unarchived.unarchivedAgentIds?.length
      ? unarchived.unarchivedAgentIds
      : [agentId];
    if (hostCache.isLiveSubscribed() || hostCache.isReady()) {
      for (const restoredId of unarchivedIds) {
        const refreshed = await paseo.agents.ref(restoredId).refresh().catch(() => null);
        if (refreshed?.agent) {
          hostCache.upsertAgent(refreshed.agent, { notify: false });
        }
      }
    }
    return computeAndBroadcastWorkspaceSnapshot(paseo, workspaceId, null, unarchivedIds);
  })));

  server.handle(
    boardStopMatterRpc,
    tracked(async ({ workspaceId, agentId, matterId, expectedTurns }, { paseo }) => {
    notePaseo(paseo);
    await store.ensureLoaded();
    await requireAndCacheMatterTarget(paseo, workspaceId, agentId);
    const readStartMs = Date.now();
    const agents = await loadBoardAgents(paseo, workspaceId, readStartMs);
    const allKnownAgents = hostCache.isReady() ? hostCache.getAllAgents() : agents;
    const { nodesById, childrenByParent } = buildAgentTree(agents, store, {
      allAgents: allKnownAgents,
      hostCache,
    });
    const { peers, descendants } = collectMatterPeerAndDescendantNodes({
      matterId,
      agentId,
      nodesById,
      childrenByParent,
      store,
    });
    const candidateMap = new Map<string, PaseoAgent>();
    for (const peer of peers) candidateMap.set(peer.id, peer.agent);
    for (const { node } of descendants) candidateMap.set(node.id, node.agent);

    const runningCandidates = [...candidateMap.values()].filter(
      (candidate) => !candidate.archivedAt && (isAgentRunning(candidate) || Boolean(candidate.activeTurn)),
    );
    const stoppedAgentIds: string[] = [];
    const failedAgentIds: string[] = [];
    let failedCount = 0;
    let skippedCount = 0;

    await Promise.all(
      runningCandidates.map(async (candidate) => {
        const handle = paseo.agents.ref(candidate.id) as ReturnType<PaseoApi["agents"]["ref"]> & {
          refresh?: () => Promise<{ agent?: PaseoAgent } | null | undefined>;
          reload?: () => Promise<{ agent?: PaseoAgent } | null | undefined>;
        };
        let liveCandidate: PaseoAgent = candidate;
        if (typeof handle.refresh === "function") {
          try {
            const refreshed = await handle.refresh();
            if (refreshed?.agent) {
              liveCandidate = refreshed.agent;
              hostCache.upsertAgent(liveCandidate, { notify: false });
            }
          } catch {
            // Fall back to list snapshot if refresh fails.
          }
        }
        const stillRunning =
          !liveCandidate.archivedAt &&
          (isAgentRunning(liveCandidate) || Boolean(liveCandidate.activeTurn));
        if (!stillRunning) {
          skippedCount += 1;
          return;
        }
        const expectedTurnId = expectedTurns?.[candidate.id];
        const liveTurnId = liveCandidate.activeTurn?.turnId ?? null;
        if (expectedTurnId !== undefined && liveTurnId !== expectedTurnId) {
          skippedCount += 1;
          return;
        }
        if (typeof handle.reload !== "function") {
          failedCount += 1;
          failedAgentIds.push(candidate.id);
          return;
        }
        try {
          const reloaded = await handle.reload();
          let nextAgent = reloaded?.agent;
          if (!nextAgent && typeof handle.refresh === "function") {
            const postRefreshed = await handle.refresh().catch(() => null);
            nextAgent = postRefreshed?.agent;
          }
          if (nextAgent) {
            hostCache.upsertAgent(nextAgent, { notify: false });
          }
          if (nextAgent && !isAgentRunning(nextAgent) && !nextAgent.activeTurn) {
            stoppedAgentIds.push(candidate.id);
          } else {
            failedCount += 1;
            failedAgentIds.push(candidate.id);
          }
        } catch {
          failedCount += 1;
          failedAgentIds.push(candidate.id);
        }
      }),
    );

    const snapshot = await computeAndBroadcastWorkspaceSnapshot(
      paseo,
      workspaceId,
      null,
      stoppedAgentIds.length > 0 ? stoppedAgentIds : [agentId],
    );
    return {
      ok: failedCount === 0,
      stoppedCount: stoppedAgentIds.length,
      failedCount,
      skippedCount,
      stoppedAgentIds,
      failedAgentIds,
      snapshot,
    };
    }),
  );

  server.handle(boardUpdateMatterRpc, tracked(async (input, { paseo }) => {
    notePaseo(paseo);
    await store.ensureLoaded();
    const target = await requireAndCacheMatterTarget(paseo, input.workspaceId, input.agentId);
    const existingByMatter = input.matterId ? store.getMatterById(input.matterId) : undefined;
    const patch: Parameters<MatterBoardStore["upsertMatter"]>[1] = {
      workspaceId: existingByMatter?.workspaceId ?? input.workspaceId,
      reportedAt: new Date().toISOString(),
      ...(input.matterId
        ? { matterId: input.matterId, ...(!existingByMatter ? { agentId: target.id } : {}) }
        : {}),
    };
    if (input.title !== undefined) patch.title = input.title;
    if (input.stage !== undefined) patch.stage = input.stage;
    if (input.summary !== undefined) patch.summary = input.summary;
    if (input.progress !== undefined) patch.progress = input.progress;
    if (input.status !== undefined) patch.reportedStatus = input.status;
    if (input.needsUser !== undefined) patch.needsUser = input.needsUser;
    if (input.needsUserReason !== undefined) patch.needsUserReason = input.needsUserReason;
    else if (input.needsUser === false) patch.needsUserReason = null;
    if (input.recommendation !== undefined) patch.recommendation = input.recommendation;

    const saved = store.upsertMatter(input.matterId ?? input.agentId, patch);
    if (input.status !== undefined) {
      const statusMatterId = saved.matterId?.trim() || input.matterId?.trim() || input.agentId;
      await batches.onMatterStatusChanged?.(
        statusMatterId,
        saved.reportedStatus,
        resolveLongLivedPaseo(paseo, input.workspaceId) ?? paseo,
      );
      scheduleNextReconcile();
    }
    return computeAndBroadcastWorkspaceSnapshot(paseo, input.workspaceId, null, [input.agentId]);
  }));

  server.handle(boardListProviderOptionsRpc, tracked(async (input, { paseo }) => {
    return listProviderOptions(paseo, input);
  }));

  function extractWorkspaceDirectory(
    workspace:
      | {
          readonly id?: string;
          readonly workspaceDirectory?: string | null;
          readonly projectRootPath?: string | null;
          readonly workspaceKind?: string | null;
          readonly archivingAt?: string | null;
        }
      | null
      | undefined,
    expectedWorkspaceId: string,
  ): { readonly found: boolean; readonly cwd: string | null } {
    if (!workspace || workspace.id !== expectedWorkspaceId) {
      return { found: false, cwd: null };
    }
    if (workspace.archivingAt) {
      return { found: true, cwd: null };
    }
    const workspaceDir =
      typeof workspace.workspaceDirectory === "string" && workspace.workspaceDirectory.trim()
        ? workspace.workspaceDirectory.trim()
        : null;
    if (workspaceDir) {
      return { found: true, cwd: workspaceDir };
    }
    if (workspace.workspaceKind !== "worktree") {
      const rootPath =
        typeof workspace.projectRootPath === "string" && workspace.projectRootPath.trim()
          ? workspace.projectRootPath.trim()
          : null;
      if (rootPath) {
        return { found: true, cwd: rootPath };
      }
    }
    return { found: true, cwd: null };
  }

  function findAgentCwdForWorkspace(
    agents: readonly PaseoAgent[],
    workspaceId: string,
  ): string | null {
    let bestActive: { cwd: string; updatedMs: number } | null = null;
    let fallbackArchived: { cwd: string; updatedMs: number } | null = null;
    for (const agent of agents) {
      if (agent.workspaceId !== workspaceId) continue;
      const cwd = typeof agent.cwd === "string" && agent.cwd.trim() ? agent.cwd.trim() : null;
      if (!cwd) continue;
      const updatedMs = parseIsoMs(agent.updatedAt ?? agent.createdAt);
      if (!agent.archivedAt && !isCompanionHelperAgent(agent)) {
        if (!bestActive || updatedMs >= bestActive.updatedMs) {
          bestActive = { cwd, updatedMs };
        }
      } else if (!fallbackArchived || updatedMs >= fallbackArchived.updatedMs) {
        fallbackArchived = { cwd, updatedMs };
      }
    }
    return bestActive?.cwd ?? fallbackArchived?.cwd ?? null;
  }

  async function resolveWorkspaceCwd(
    paseo: PaseoApi,
    workspaceId: string,
  ): Promise<string | null> {
    const cleanId = workspaceId.trim();
    if (!cleanId) return null;
    try {
      const workspacesApi = (paseo as { workspaces?: PaseoApi["workspaces"] }).workspaces;
      if (typeof workspacesApi?.ref === "function") {
        const handle = workspacesApi.ref(cleanId);
        if (handle) {
          const directDir =
            typeof handle.directory === "string" && handle.directory.trim()
              ? handle.directory.trim()
              : null;
          const currentSnapshot =
            typeof handle.current === "function" ? handle.current() : null;
          const fromCurrent = extractWorkspaceDirectory(currentSnapshot, cleanId);
          if (fromCurrent.found) {
            if (fromCurrent.cwd) return fromCurrent.cwd;
            if (currentSnapshot?.archivingAt) return null;
          }
          if (directDir) return directDir;
          if (typeof handle.refresh === "function") {
            const refreshed = await handle.refresh();
            const fromRefreshed = extractWorkspaceDirectory(refreshed, cleanId);
            if (fromRefreshed.found) {
              return fromRefreshed.cwd;
            }
          }
        }
      }
      if (typeof workspacesApi?.list === "function") {
        const listed = await workspacesApi.list();
        const entries = Array.isArray(listed?.entries) ? listed.entries : [];
        const matched = entries.find((entry) => entry.id === cleanId);
        const fromListed = extractWorkspaceDirectory(matched, cleanId);
        if (fromListed.found) {
          return fromListed.cwd;
        }
      }
    } catch {
      // Fall back to agent directory cache below.
    }

    if (hostCache.isReady()) {
      const fromCache = findAgentCwdForWorkspace(hostCache.getAllAgents(), cleanId);
      if (fromCache) return fromCache;
    }

    try {
      const fetched = await fetchHostAgents(paseo);
      const fromFetched = findAgentCwdForWorkspace(fetched, cleanId);
      if (fromFetched) return fromFetched;
    } catch {
      // Return null to produce unavailable diff output.
    }

    return null;
  }

  function makeUnavailableInspectDiffOutput(
    workspaceCwd: string | null,
    reason: string,
  ): BoardInspectDiffOutput {
    return {
      mode: "unavailable",
      workspaceCwd,
      repoPath: null,
      branch: null,
      hasCommits: false,
      reason,
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      files: [],
      resolvedFiles: {},
    };
  }

  server.handle(
    boardInspectDiffRpc,
    tracked(async ({ workspaceId, repoPath, candidateFiles, scope }, { paseo }) => {
      notePaseo(paseo);
      const workspaceCwd = await resolveWorkspaceCwd(paseo, workspaceId);
      if (!workspaceCwd) {
        return makeUnavailableInspectDiffOutput(null, "workspace_not_found");
      }
      try {
        return await inspectWorkspaceDiff({
          workspaceCwd,
          repoPath,
          candidateFiles,
          scope,
        });
      } catch {
        return makeUnavailableInspectDiffOutput(workspaceCwd, "inspect_failed");
      }
    }),
  );

  function makeUnavailableResolveFileOutput(): BoardResolveFileOutput {
    return {
      hasNestedSubrepos: false,
      found: false,
      directHit: false,
      workspacePath: null,
      subrepoPrefix: null,
      lineStart: null,
      column: null,
    };
  }

  server.handle(
    boardResolveFileRpc,
    tracked(async ({ workspaceId, filePath }, { paseo }) => {
      notePaseo(paseo);
      const workspaceCwd = await resolveWorkspaceCwd(paseo, workspaceId);
      if (!workspaceCwd) {
        return makeUnavailableResolveFileOutput();
      }
      try {
        return await resolveWorkspaceFilePath({
          workspaceCwd,
          ...(filePath !== undefined ? { filePath } : {}),
        });
      } catch {
        return makeUnavailableResolveFileOutput();
      }
    }),
  );

  // 2. Lifecycle hooks (explicitly ignoring companion side chats & legacy helper sessions)
  cleanups.push(
    server.addHook("agent.create.after", tracked(async ({ agent }, { paseo }) => {
      try {
        notePaseo(paseo);
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.ensureRuntime(agent.id, agent.workspaceId);
        markAffectedByHook(agent, "create");
      } catch (error) {
        console.error("[paseo-prism/matter] agent.create.after error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.turn.before", tracked(async (event, context) => {
      const { agent, turnId } = event;
      const { paseo } = context;
      if (options?.onTurnBefore) {
        try {
          await options.onTurnBefore(event, context);
        } catch (error) {
          console.error("[paseo-prism/matter] onTurnBefore callback error:", error);
        }
      }
      try {
        notePaseo(paseo);
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        await batches.ensureHydrated();
        if (turnId && store.getRuntime(agent.id)?.turnId === turnId) return;
        recordBoundedTimestamp(parentLastTurnBeforeMs, agent.id, now());
        store.recordTurnBefore(agent.id, agent.workspaceId, turnId);
        batches.start(agent, resolveLongLivedPaseo(paseo, agent.workspaceId) ?? paseo);
        markAffectedByHook(agent, "turn_before", { turnId });
        scheduleNextReconcile();
      } catch (error) {
        console.error("[paseo-prism/matter] agent.turn.before error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.turn.after", tracked(async (event, context) => {
      const { agent, turnId, outcome } = event;
      const { paseo } = context;
      if (options?.onTurnAfter) {
        try {
          await options.onTurnAfter(event, context);
        } catch (error) {
          console.error("[paseo-prism/matter] onTurnAfter callback error:", error);
        }
      }
      try {
        notePaseo(paseo);
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        await batches.ensureHydrated();
        const runtime = store.getRuntime(agent.id);
        if (runtime?.turnId && runtime.turnId !== turnId) return;
        if (!runtime?.turnEndedAt || runtime.endedByCloseFallback) {
          store.recordTurnAfter(agent.id, agent.workspaceId, outcome, turnId);
        }
        const batchPaseo = resolveLongLivedPaseo(paseo, agent.workspaceId) ?? paseo;
        try {
          await batches.finish(agent, batchPaseo, outcome);
        } finally {
          markAffectedByHook(agent, "turn_after", { turnId, outcome });
          try {
            await batches.onParentTurnAfter?.(agent.id, batchPaseo);
          } finally {
            scheduleNextReconcile();
          }
        }
        if (outcome.kind === "failed" && !isWorkerUnderLead(agent)) {
          const errorText = outcome.error?.message?.trim() || "执行失败";
          const agentTitle = agent.title?.trim() || agent.id.slice(0, 8);
          const token = turnId?.trim() || hashNotificationToken(errorText);
          await notificationDispatcher.dispatch({
            targetId: agent.id,
            kind: "error",
            token,
            title: `Error · 异常：${agentTitle}`,
            body: completionDigest(errorText) || errorText.slice(0, 160),
            open: { type: "agent", agentId: agent.id },
            data: {
              kind: "error",
              agentId: agent.id,
              ...(turnId ? { turnId } : {}),
              ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
            },
          });
        }
      } catch (error) {
        console.error("[paseo-prism/matter] agent.turn.after error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.permission.before", tracked(async ({ agent, request }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordPermissionBefore(agent.id, agent.workspaceId, request);
        markAffectedByHook(agent, "permission_before");
        const agentTitle = agent.title?.trim() || agent.id.slice(0, 8);
        const permLabel =
          (typeof request.title === "string" && request.title.trim()) ||
          (typeof request.name === "string" && request.name.trim()) ||
          "";
        const permDesc =
          typeof request.description === "string" && request.description.trim()
            ? request.description.trim()
            : "";
        const body = permLabel && permDesc
          ? `${permLabel}：${permDesc}`
          : permLabel || permDesc || "需要你的权限确认";
        await notificationDispatcher.dispatch({
          targetId: agent.id,
          kind: "approval",
          token: request.id,
          title: `Approval · 审批：${agentTitle}`,
          body: body.slice(0, 160),
          open: { type: "agent", agentId: agent.id },
          data: {
            kind: "approval",
            agentId: agent.id,
            requestId: request.id,
            ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
          },
        });
      } catch (error) {
        console.error("[paseo-prism/matter] agent.permission.before error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.permission.after", tracked(async ({ agent, requestId }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordPermissionAfter(agent.id, agent.workspaceId, requestId);
        markAffectedByHook(agent, "permission_after");
      } catch (error) {
        console.error("[paseo-prism/matter] agent.permission.after error:", error);
      }
    })),
  );

  function resolveTrustedNonClosedActiveAt(agentId: string): string | null {
    const fromCache = hostCache.getLastNonClosedActiveAt(agentId);
    if (fromCache) return fromCache;
    const cachedAgent = hostCache.getAgent(agentId);
    if (cachedAgent && cachedAgent.status !== "closed" && !cachedAgent.archivedAt) {
      return cachedAgent.attentionTimestamp ?? cachedAgent.updatedAt ?? null;
    }
    return store.getRuntime(agentId)?.lastActiveAt ?? null;
  }

  cleanups.push(
    server.addHook("agent.close.after", tracked(async (event, context) => {
      const { agent } = event;
      const { paseo } = context;
      if (options?.onCloseAfter) {
        try {
          await options.onCloseAfter(event, context);
        } catch (error) {
          console.error("[paseo-prism/matter] onCloseAfter callback error:", error);
        }
      }
      try {
        notePaseo(paseo);
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        await batches.ensureHydrated();
        const closeEndedAtHint = resolveTrustedNonClosedActiveAt(agent.id);
        store.recordAgentClosed(agent.id, agent.workspaceId, closeEndedAtHint);
        await batches.finish(
          agent,
          resolveLongLivedPaseo(paseo, agent.workspaceId) ?? paseo,
          undefined,
          "closed",
        );
        markAffectedByHook(agent, "close");
        scheduleNextReconcile();
      } catch (error) {
        console.error("[paseo-prism/matter] agent.close.after error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.archive.after", tracked(async (event, context) => {
      const { agent, archivedAt } = event;
      const { paseo } = context;
      if (options?.onArchiveAfter) {
        try {
          await options.onArchiveAfter(event, context);
        } catch (error) {
          console.error("[paseo-prism/matter] onArchiveAfter callback error:", error);
        }
      }
      try {
        notePaseo(paseo);
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        await batches.ensureHydrated();
        const matterRecord = store.getMatter(agent.id);
        let hasOtherActiveMembers: boolean | undefined;
        if (matterRecord && (hostCache.isLiveSubscribed() || hostCache.isReady())) {
          const matterKey = matterRecord.matterId ?? null;
          const memberIds = new Set<string>(
            (matterRecord.executorIds ?? []).filter((id) => id && id !== agent.id),
          );
          if (matterKey) {
            for (const candidate of hostCache.getAllAgents()) {
              if (
                candidate.id !== agent.id &&
                candidate.labels?.[MATTER_ID_LABEL] === matterKey
              ) {
                memberIds.add(candidate.id);
              }
            }
          }
          if (memberIds.size > 0) {
            let sawAnyLiveMember = false;
            let allKnownArchived = true;
            for (const memberId of memberIds) {
              const cached = hostCache.getAgent(memberId);
              if (!cached) {
                if (memberId !== matterKey) {
                  allKnownArchived = false;
                }
                continue;
              }
              if (!cached.archivedAt) {
                sawAnyLiveMember = true;
                allKnownArchived = false;
                break;
              }
            }
            if (sawAnyLiveMember) {
              hasOtherActiveMembers = true;
            } else if (allKnownArchived) {
              hasOtherActiveMembers = false;
            }
          }
        }
        const archiveEndedAtHint = resolveTrustedNonClosedActiveAt(agent.id);
        store.recordAgentArchived(
          agent.id,
          agent.workspaceId,
          archivedAt,
          {
            ...(hasOtherActiveMembers !== undefined ? { hasOtherActiveMembers } : {}),
            endedAtHint: archiveEndedAtHint,
          },
        );
        await batches.finish(
          agent,
          resolveLongLivedPaseo(paseo, agent.workspaceId) ?? paseo,
          undefined,
          "archived",
        );
        markAffectedByHook(agent, "archive", { archivedAt });
        scheduleNextReconcile();
      } catch (error) {
        console.error("[paseo-prism/matter] agent.archive.after error:", error);
      }
    })),
  );

  // 3. Tools & role prompt hook (guarded by enableOrchestration + companion helper exclusion)
  cleanups.push(
    attachMatterToolsHook(server, {
      store,
      notifyWorkspaceChanged: (workspaceId) => markWorkspaceDirty(workspaceId, "tool"),
      notifyAgentChanged: (agentId, workspaceId) =>
        markAffectedAgentWorkspacesDirty(agentId, workspaceId, "tool"),
      onMatterStatusChanged: async (matterId, status, paseo) => {
        await batches.onMatterStatusChanged?.(
          matterId,
          status,
          resolveLongLivedPaseo(paseo) ?? undefined,
        );
        scheduleNextReconcile();
      },
      getOrchestrationSettings: () => cachedOrchestrationSettings,
      hostCache,
      notificationDispatcher,
      tracked,
    }),
  );

  return async () => {
    if (disposed) return;
    disposed = true;
    clearReconcileTimer();
    clearGlobalInboxDebounce();
    for (const timer of debounceTimers.values()) {
      clearTimeout(timer);
    }
    debounceTimers.clear();
    for (const timer of pendingWakeupTimers.values()) {
      clearTimeout(timer);
    }
    pendingWakeupTimers.clear();
    pendingWakeupBatches.clear();
    dirtyWorkspaces.clear();
    workspaceBurstEvents.clear();
    workspaceRevisions.clear();
    pendingPush.clear();
    subscribers.clear();
    globalInboxPending = false;
    globalInboxSubscribers.clear();
    activityTracker.dispose();
    if (ownsHostCache) {
      hostCache.dispose();
    }
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // ignore teardown errors
      }
    }
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One deadline for all stages. Do not race the last sweep against its own pending append.
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        expired = true;
        console.warn("[matter-board] timed out draining tasks", pending.size);
        resolve();
      }, 5000);
    });
    try {
      await Promise.race([Promise.allSettled([...pending]), deadline]);
      if (!expired) {
        await Promise.race([
          batches.sweep(Date.now(), resolveLongLivedPaseo() ?? undefined, { ignoreBackoff: true }),
          deadline,
        ]);
      }
      const flushWithGrace = async (task: Promise<void>) => {
        if (!expired) {
          await Promise.race([task, deadline]);
          return;
        }
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            task,
            new Promise<void>((resolve) => {
              graceTimer = setTimeout(resolve, 1000);
            }),
          ]);
        } finally {
          clearTimeout(graceTimer);
        }
      };
      await flushWithGrace(batches.dispose());
      await flushWithGrace(store.flushSave());
    } finally {
      clearTimeout(timer);
      store.dispose();
    }
  };
}
