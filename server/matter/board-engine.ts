import { MatterActionError } from "./action-error.ts";
import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import {
  legacySideChatSourceKey,
  reviewSourceKey,
  sideChatSourceKey,
} from "../../shared/contracts.ts";
import type {
  AgentExecution,
  AgentRuntimeStatus,
  BoardSummary,
  DeliveryResult,
  ExecutionBatch,
  MatterAttentionItem,
  MatterCard,
  MatterCardStatus,
  MatterGeneratedMessage,
  MatterSortMode,
  MatterSubagentItem,
  RootCandidate,
  WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts";
import {
  MATTER_ID_LABEL,
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROLE_LABEL,
  MATTER_ROOT_AGENT_ID_LABEL,
  MATTER_TITLE_LABEL,
  buildMatterAcceptanceSummary,
} from "../../shared/matter-domain.ts";
import {
  deriveMatterAttentionKind,
  deriveMatterExecutionState,
  deriveSubagentExecutionState,
  summarizeBoardMatters,
} from "../../shared/matter-state.ts";
import type { LiveActivity } from "./activity-probe";
import type { MatterBoardStore, PersistedAgentRuntimeRecord, PersistedMatterRecord } from "./store";

const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

interface AgentNode {
  agent: PaseoAgent;
  id: string;
  parentId: string | null;
  parentLeadHintId: string | null;
  effectiveParentId: string | null;
  rootHintId: string | null;
  role: string | null;
  explicitMatterId: string | null;
  labelTitle: string | null;
  title: string;
  titleMessage?: MatterGeneratedMessage;
  lastActivityAt: string;
  archived: boolean;
  runtime: PersistedAgentRuntimeRecord | undefined;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function pickLatestIso(...values: Array<string | null | undefined>): string {
  let best = "";
  let bestMs = -1;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (!Number.isNaN(ms) && ms > bestMs) {
      bestMs = ms;
      best = value;
    }
  }
  return best || new Date(0).toISOString();
}

function isAfterAck(timestamp: string | null | undefined, ackAt: string | null | undefined): boolean {
  if (!ackAt) return true;
  if (!timestamp) return false;
  const tsMs = Date.parse(timestamp);
  const ackMs = Date.parse(ackAt);
  if (Number.isNaN(tsMs) || Number.isNaN(ackMs)) return true;
  return tsMs > ackMs;
}

function normalizeStatus(status: PaseoAgent["status"]): AgentRuntimeStatus {
  if (
    status === "initializing" ||
    status === "idle" ||
    status === "running" ||
    status === "error" ||
    status === "closed"
  ) {
    return status;
  }
  return "idle";
}

export function extractParentId(agent: PaseoAgent): string | null {
  const labels = agent.labels ?? {};
  const direct = nonEmptyString((agent as { parentAgentId?: string }).parentAgentId)
    ?? nonEmptyString(labels[PARENT_AGENT_ID_LABEL]);
  return direct ?? nonEmptyString(labels[MATTER_PARENT_LEAD_ID_LABEL])
    ?? nonEmptyString(labels[MATTER_ROOT_AGENT_ID_LABEL]);
}

function buildAgentTitle(
  agent: PaseoAgent,
): Pick<AgentNode, "title" | "titleMessage"> {
  const labels = agent.labels ?? {};
  const title =
    nonEmptyString(agent.title) ??
    nonEmptyString(labels[MATTER_TITLE_LABEL]);
  if (title) return { title };
  const id = agent.id.slice(0, 8);
  return { title: `会话 ${id}`, titleMessage: { key: "sessionTitle", values: { id } } };
}

function childTitleValues(node: AgentNode): Record<string, string | number> {
  return node.titleMessage?.values ?? { title: node.title };
}

function makePermissionAttention(
  node: AgentNode,
  isSubagent: boolean,
  request: {
    id: string;
    name: string;
    title?: string;
    description?: string | null;
    requestedAt: string;
  },
): MatterAttentionItem {
  const label = nonEmptyString(request.title) ?? nonEmptyString(request.name) ?? "";
  const summary = `等待权限审批：${label || "权限审批"}`;
  return {
    source: isSubagent ? "subagent_permission" : "permission",
    agentId: node.id,
    workspaceId: node.agent.workspaceId ?? undefined,
    agentTitle: node.title,
    agentTitleMessage: node.titleMessage,
    isSubagent,
    summary: isSubagent ? `下属执行会话「${node.title}」${summary}` : summary,
    summaryMessage: isSubagent
      ? { key: "subagentPermissionSummary", values: { ...childTitleValues(node), label } }
      : { key: "permissionSummary", values: { label } },
    detail: nonEmptyString(request.description),
    recommendation: isSubagent ? "点击子代理标题，进入会话核对审批请求。" : "点击打开事项主会话进行权限审批。",
    recommendationMessage: { key: isSubagent ? "subagentPermissionRecommendation" : "permissionRecommendation" },
    permissionId: request.id || null,
    timestamp: request.requestedAt,
  };
}

function collectPendingPermissions(
  node: AgentNode,
  isSubagent: boolean,
): MatterAttentionItem[] {
  const items: MatterAttentionItem[] = [];
  const seen = new Set<string>();
  if (node.archived) return items;
  const livePending = Array.isArray(node.agent.pendingPermissions) ? node.agent.pendingPermissions : [];

  for (const req of livePending) {
    seen.add(req.id);
    const requestedAt = nonEmptyString((req as { requestedAt?: unknown }).requestedAt) ??
      node.runtime?.pendingPermissions[req.id]?.requestedAt ??
      node.agent.attentionTimestamp ?? node.lastActivityAt;
    items.push(makePermissionAttention(node, isSubagent, { ...req, requestedAt }));
  }

  // Fallback to hook-recorded permissions only when live snapshot has not reported closed/archived
  if (items.length === 0 && !node.archived && node.agent.status !== "closed" && node.runtime) {
    for (const req of Object.values(node.runtime.pendingPermissions)) {
      if (seen.has(req.requestId)) continue;
      // Only trust hook fallback if agent is waiting/attention or permission was just recorded
      if (
        node.agent.attentionReason === "permission" ||
        Date.now() - Date.parse(req.requestedAt) < 15_000
      ) {
        items.push(makePermissionAttention(node, isSubagent, { ...req, id: req.requestId }));
      }
    }
  }

  if (!items.length && node.agent.attentionReason === "permission" && !node.archived) {
    items.push(makePermissionAttention(node, isSubagent, {
      id: "", name: "", requestedAt: node.agent.attentionTimestamp ?? node.lastActivityAt,
    }));
  }
  return items;
}

export function isAgentSelfRecoveredFromError(
  agent: PaseoAgent,
  runtime?: PersistedAgentRuntimeRecord | null,
): boolean {
  if (agent.status === "error") return false;
  if (isAgentRunning(agent)) return true;
  if (runtime?.lastTurnOutcome && runtime.lastTurnOutcome !== "failed") {
    const recoveryMs = parseIsoMs(runtime.turnEndedAt ?? runtime.turnStartedAt);
    if (recoveryMs <= 0) return false;
    const runtimeErrorMs = parseIsoMs(runtime.lastErrorAt);
    if (runtimeErrorMs > recoveryMs) return false;
    if (agent.attentionReason === "error") {
      const attentionErrorMs = parseIsoMs(agent.attentionTimestamp);
      if (attentionErrorMs > recoveryMs) return false;
    }
    return true;
  }
  return false;
}

function isNodeSelfRecoveredFromError(node: AgentNode): boolean {
  return isAgentSelfRecoveredFromError(node.agent, node.runtime);
}

function hasHostLiveError(agent: PaseoAgent): boolean {
  return agent.status === "error" || agent.attentionReason === "error";
}

function hasActiveRuntimeTurnFailure(
  node: AgentNode,
  ackAt?: string | null,
): boolean {
  if (node.agent.status === "closed") return false;
  if (node.runtime?.lastTurnOutcome !== "failed") return false;
  const hookErrorText = nonEmptyString(node.runtime.lastError);
  if (!hookErrorText) return false;
  const errorTimestamp =
    node.runtime.lastErrorAt ?? node.agent.updatedAt ?? node.lastActivityAt;
  return isAfterAck(errorTimestamp, ackAt);
}

function effectiveNodeRuntimeStatus(
  node: AgentNode,
  options?: { readonly superseded?: boolean; readonly ackAt?: string | null },
): AgentRuntimeStatus {
  if (isNodeSelfRecoveredFromError(node)) {
    return isAgentRunning(node.agent)
      ? node.agent.status === "initializing"
        ? "initializing"
        : "running"
      : normalizeStatus(node.agent.status);
  }
  if (options?.superseded) {
    if (isAgentRunning(node.agent)) {
      return node.agent.status === "initializing" ? "initializing" : "running";
    }
    return node.agent.status === "closed" ? "closed" : "idle";
  }
  if (hasHostLiveError(node.agent)) {
    return "error";
  }
  if (hasActiveRuntimeTurnFailure(node, options?.ackAt)) {
    return "error";
  }
  return runtimeStatus(node.agent);
}

function latestWaveKeyForAgent(
  matterResults: readonly DeliveryResult[] | undefined,
  agentId: string,
): string | null {
  if (!matterResults || matterResults.length === 0) return null;
  let latestKey: string | null = null;
  let latestMs = -Infinity;
  for (const result of matterResults) {
    if (result.agentId !== agentId || !result.batchId) continue;
    const ts = Date.parse(result.finishedAt);
    const score = Number.isFinite(ts) ? ts : -Infinity;
    if (latestKey === null || score >= latestMs) {
      latestKey = result.batchId;
      latestMs = score;
    }
  }
  return latestKey;
}

function isSupersededChildError(
  failedNode: AgentNode,
  errorTimestamp: string | null | undefined,
  context: {
    readonly primaryNode: AgentNode;
    readonly groupNodes: readonly AgentNode[];
    readonly isPeerWorkerGroup: boolean;
    readonly descendants: readonly { readonly node: AgentNode; readonly depth: number }[];
    readonly nodesById: ReadonlyMap<string, AgentNode>;
    readonly persisted?: PersistedMatterRecord;
    readonly matterResults?: readonly DeliveryResult[];
    readonly getExecutionBatch?: (batchId: string) => ExecutionBatch | undefined;
  },
): boolean {
  const errorMs = parseIsoMs(errorTimestamp);
  if (errorMs <= 0) return false;
  const {
    primaryNode,
    groupNodes,
    isPeerWorkerGroup,
    descendants,
    nodesById,
    persisted,
    matterResults,
    getExecutionBatch,
  } = context;

  if (persisted && persisted.needsUser !== true) {
    const status = persisted.reportedStatus;
    if (status === "working" || status === "review" || status === "done") {
      const reportMs = Math.max(
        parseIsoMs(persisted.statusReportedAt),
        status === "done" ? parseIsoMs(persisted.completedAt) : 0,
        parseIsoMs(persisted.attentionAckAt),
      );
      if (reportMs > errorMs) return true;
    }
  }

  const failedBatchId = nonEmptyString(failedNode.runtime?.batchId);
  const failedCreatedMs = parseIsoMs(failedNode.agent.createdAt);
  const replacementPool = isPeerWorkerGroup
    ? [...groupNodes, ...descendants.map(({ node: sub }) => sub)]
    : descendants.map(({ node: sub }) => sub);
  for (const candidate of replacementPool) {
    if (candidate.id === failedNode.id || candidate.archived) continue;
    const candidateBatchId = nonEmptyString(candidate.runtime?.batchId);
    if (failedBatchId && candidateBatchId && candidateBatchId === failedBatchId) {
      const sharedBatch = getExecutionBatch?.(failedBatchId);
      if (!sharedBatch || sharedBatch.waveIndex <= 1) {
        continue;
      }
      const failedWaveKey = latestWaveKeyForAgent(matterResults, failedNode.id);
      const candidateWaveKey = latestWaveKeyForAgent(matterResults, candidate.id);
      if (failedWaveKey && candidateWaveKey && failedWaveKey === candidateWaveKey) {
        continue;
      }
    }
    const candidateFailed =
      effectiveNodeRuntimeStatus(candidate) === "error" ||
      (!isNodeSelfRecoveredFromError(candidate) && candidate.runtime?.lastTurnOutcome === "failed");
    if (candidateFailed) continue;
    const candidateCreatedMs = parseIsoMs(candidate.agent.createdAt);
    if (candidateCreatedMs > errorMs && (failedCreatedMs <= 0 || candidateCreatedMs > failedCreatedMs)) {
      return true;
    }
  }

  if (!isPeerWorkerGroup) {
    const leadCandidates: AgentNode[] = [primaryNode];
    const directParent = failedNode.effectiveParentId ? nodesById.get(failedNode.effectiveParentId) : undefined;
    if (directParent && directParent.id !== primaryNode.id && directParent.id !== failedNode.id) {
      leadCandidates.push(directParent);
    }
    for (const lead of leadCandidates) {
      if (lead.archived || lead.agent.status === "error" || !isAgentRunning(lead.agent)) continue;
      const turnStartMs = Math.max(
        parseIsoMs(lead.agent.activeTurn?.startedAt),
        parseIsoMs(lead.runtime?.turnStartedAt),
      );
      if (turnStartMs > errorMs) return true;
    }
  }

  return false;
}

function collectNodeError(
  node: AgentNode,
  isSubagent: boolean,
  ackAt: string | null,
): MatterAttentionItem | null {
  if (node.archived) return null;
  const liveStatusError = node.agent.status === "error" || node.agent.attentionReason === "error";
  const liveErrorText = nonEmptyString(node.agent.lastError);
  const hookErrorText =
    node.runtime?.lastTurnOutcome === "failed" ? nonEmptyString(node.runtime.lastError) : null;

  const hasError = liveStatusError || Boolean(liveErrorText) || Boolean(hookErrorText);
  if (!hasError) return null;

  const errorTimestamp = node.runtime?.lastErrorAt ??
    (liveStatusError ? node.agent.attentionTimestamp : null) ??
    node.agent.updatedAt ?? node.lastActivityAt;
  if (isNodeSelfRecoveredFromError(node)) {
    return null;
  }
  // If user explicitly acknowledged this error and agent is no longer actively in error status, allow clearing.
  if (!liveStatusError && !isAfterAck(errorTimestamp, ackAt)) {
    return null;
  }

  const errorDetail = hookErrorText ?? liveErrorText;
  return {
    source: isSubagent ? "subagent_error" : "error",
    agentId: node.id,
    workspaceId: node.agent.workspaceId ?? undefined,
    agentTitle: node.title,
    agentTitleMessage: node.titleMessage,
    isSubagent,
    summary: isSubagent ? `下属执行会话「${node.title}」执行异常` : "事项主会话执行异常",
    summaryMessage: isSubagent ? { key: "subagentErrorSummary", values: childTitleValues(node) } : { key: "errorSummary" },
    detail: errorDetail ?? "执行出现异常，请查看会话详情。",
    detailMessage: errorDetail ? undefined : { key: "errorDetail" },
    recommendation: isSubagent
      ? "点击子代理标题排查异常，或进入主会话重试或接管。"
      : "点击打开事项主会话查看报错并恢复执行。",
    recommendationMessage: { key: isSubagent ? "subagentErrorRecommendation" : "errorRecommendation" },
    permissionId: null,
    timestamp: errorTimestamp,
  };
}

const COMPANION_HELPER_METADATA_KEYS = [
  sideChatSourceKey,
  legacySideChatSourceKey,
  reviewSourceKey,
] as const;

export function isCompanionHelperAgent(agent: {
  background?: boolean;
  internal?: boolean;
  metadata?: Record<string, unknown> | null;
}): boolean {
  if (agent.background || agent.internal) return true;
  const meta = agent.metadata;
  if (!meta || typeof meta !== "object") return false;
  for (const key of COMPANION_HELPER_METADATA_KEYS) {
    const val = meta[key];
    if (typeof val === "string" && val.trim().length > 0) return true;
  }
  return false;
}

export function isAgentRunning(agent: PaseoAgent): boolean {
  return agent.status === "running" || agent.status === "initializing" || !!agent.activeTurn || !!agent.nextTurnPending ||
    (agent.backgroundWork?.count ?? 0) > 0;
}

function runtimeStatus(agent: PaseoAgent): AgentRuntimeStatus {
  if (agent.status === "error") return "error";
  if (isAgentRunning(agent)) {
    return agent.status === "initializing" ? "initializing" : "running";
  }
  if (agent.attentionReason === "error") return "error";
  return normalizeStatus(agent.status);
}

export interface MatterTargetScopeContext {
  readonly agents?: readonly PaseoAgent[];
  readonly hostCache?: { getAgent?(id: string): PaseoAgent | undefined };
  readonly store?: MatterBoardStore;
}

function extractParentFromLabels(labels: Readonly<Record<string, string>> | undefined): string | null {
  if (!labels) return null;
  return (
    nonEmptyString(labels["paseo.parent-agent-id"]) ??
    nonEmptyString(labels[MATTER_PARENT_LEAD_ID_LABEL]) ??
    nonEmptyString(labels[MATTER_ROOT_AGENT_ID_LABEL])
  );
}

export function isTargetWithinWorkspaceScope(
  agent: PaseoAgent,
  workspaceId: string,
  context?: MatterTargetScopeContext,
): boolean {
  if (agent.workspaceId === workspaceId) return true;
  if (!context) return false;
  let agentsById: Map<string, PaseoAgent> | null = null;
  if (context.agents && context.agents.length > 0) {
    agentsById = new Map();
    for (const candidate of context.agents) {
      agentsById.set(candidate.id, candidate);
    }
  }
  let cursor = extractParentId(agent);
  const visited = new Set<string>([agent.id]);
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const ancestor = agentsById?.get(cursor) ?? context.hostCache?.getAgent?.(cursor);
    if (ancestor) {
      if (isCompanionHelperAgent(ancestor)) return false;
      if (ancestor.workspaceId === workspaceId) return true;
      cursor = extractParentId(ancestor);
      continue;
    }
    const meta = context.store?.getAgentSessionMeta?.(cursor);
    if (meta) {
      if (meta.workspaceId === workspaceId) return true;
      cursor = extractParentFromLabels(meta.labels);
      continue;
    }
    const rt = context.store?.getRuntime?.(cursor);
    if (rt?.workspaceId === workspaceId) return true;
    break;
  }
  return false;
}

export function assertMatterTarget(
  agent: PaseoAgent | null | undefined,
  workspaceId: string | null,
  agentId: string,
  context?: MatterTargetScopeContext,
): asserts agent is PaseoAgent {
  if (
    !workspaceId?.trim() ||
    !agentId.trim() ||
    !agent ||
    agent.id !== agentId ||
    isCompanionHelperAgent(agent) ||
    !isTargetWithinWorkspaceScope(agent, workspaceId, context)
  ) {
    throw new MatterActionError({ issue: "sessionMissing" });
  }
}

export async function requireMatterTarget(
  paseo: PaseoApi,
  workspaceId: string | null,
  agentId: string,
  context?: MatterTargetScopeContext,
) {
  if (!workspaceId?.trim() || !agentId.trim()) throw new MatterActionError({ issue: "sessionMissing" });
  const refreshed = await paseo.agents.ref(agentId).refresh().catch(() => null);
  const agent = refreshed?.agent;
  if (!agent || agent.id !== agentId || isCompanionHelperAgent(agent)) {
    throw new MatterActionError({ issue: "sessionMissing" });
  }
  if (isTargetWithinWorkspaceScope(agent, workspaceId, context)) {
    return agent;
  }
  // Live ancestor walk via paseo.agents.ref for cross-workspace descendants not yet in cache
  let cursor = extractParentId(agent);
  const visited = new Set<string>([agent.id]);
  let depth = 0;
  while (cursor && !visited.has(cursor) && depth < 12) {
    visited.add(cursor);
    depth += 1;
    const ancestorRef = await paseo.agents.ref(cursor).refresh().catch(() => null);
    const ancestor = ancestorRef?.agent;
    if (!ancestor || isCompanionHelperAgent(ancestor)) break;
    if (ancestor.workspaceId === workspaceId) {
      return agent;
    }
    cursor = extractParentId(ancestor);
  }
  throw new MatterActionError({ issue: "sessionMissing" });
}

export async function requireRelatedMatterTarget(
  paseo: PaseoApi,
  caller: { readonly id: string; readonly workspaceId: string | null },
  targetAgentId: string,
  options?: {
    readonly store?: MatterBoardStore;
    readonly explicitMatterId?: string | null;
    readonly hostCache?: { getAgent?(id: string): PaseoAgent | undefined };
  },
): Promise<PaseoAgent> {
  if (!targetAgentId.trim()) throw new MatterActionError({ issue: "sessionMissing" });
  const refreshed = await paseo.agents.ref(targetAgentId).refresh().catch(() => null);
  const target = refreshed?.agent;
  if (!target || target.id !== targetAgentId || isCompanionHelperAgent(target)) {
    throw new MatterActionError({ issue: "sessionMissing" });
  }
  if (caller.workspaceId?.trim() && target.workspaceId === caller.workspaceId) {
    return target;
  }
  const labels = target.labels ?? {};
  if (
    extractParentId(target) === caller.id ||
    nonEmptyString(labels[MATTER_ROOT_AGENT_ID_LABEL]) === caller.id ||
    nonEmptyString(labels[MATTER_PARENT_LEAD_ID_LABEL]) === caller.id
  ) {
    return target;
  }
  if (options?.hostCache?.getAgent) {
    let cursor = extractParentId(target);
    const visited = new Set<string>([target.id]);
    while (cursor && !visited.has(cursor)) {
      if (cursor === caller.id) return target;
      visited.add(cursor);
      const ancestor = options.hostCache.getAgent(cursor);
      cursor = ancestor ? extractParentId(ancestor) : null;
    }
  }
  const matterId =
    nonEmptyString(options?.explicitMatterId) ??
    nonEmptyString(labels[MATTER_ID_LABEL]) ??
    options?.store?.resolveMatterIdForAgent(target.id) ??
    null;
  if (matterId && options?.store) {
    const persisted = options.store.getMatterById(matterId);
    const targetInMatter =
      nonEmptyString(labels[MATTER_ID_LABEL]) === matterId ||
      persisted?.agentId === target.id ||
      persisted?.leadAgentId === target.id ||
      Boolean(persisted?.executorIds?.includes(target.id));
    const callerInMatter =
      options.store.resolveMatterIdForAgent(caller.id) === matterId ||
      persisted?.agentId === caller.id ||
      persisted?.leadAgentId === caller.id ||
      Boolean(persisted?.executorIds?.includes(caller.id));
    if (targetInMatter && callerInMatter) {
      return target;
    }
  }
  throw new MatterActionError({ issue: "sessionMissing" });
}

export function collectMatterPeerAndDescendantNodes(input: {
  readonly matterId?: string | null;
  readonly agentId: string;
  readonly nodesById: Map<string, AgentNode>;
  readonly childrenByParent: Map<string, AgentNode[]>;
  readonly store: MatterBoardStore;
}): {
  readonly effectiveMatterId: string;
  readonly peers: AgentNode[];
  readonly descendants: Array<{ node: AgentNode; depth: number }>;
} {
  const { agentId, nodesById, childrenByParent, store } = input;
  const primaryNode = nodesById.get(agentId);
  const resolvedMatterId =
    nonEmptyString(input.matterId) ??
    primaryNode?.explicitMatterId ??
    store.resolveMatterIdForAgent(agentId) ??
    agentId;
  const persisted = store.getMatterById(resolvedMatterId) ?? store.getMatter(agentId);
  const peerMap = new Map<string, AgentNode>();
  if (primaryNode) peerMap.set(primaryNode.id, primaryNode);

  const isExplicitMatter =
    resolvedMatterId !== agentId ||
    (persisted?.executorIds && persisted.executorIds.length > 1) ||
    Boolean(primaryNode?.explicitMatterId);

  if (isExplicitMatter) {
    for (const candidate of nodesById.values()) {
      if (candidate.explicitMatterId === resolvedMatterId) {
        if (
          !primaryNode ||
          candidate.id === primaryNode.id ||
          candidate.effectiveParentId === primaryNode.effectiveParentId
        ) {
          peerMap.set(candidate.id, candidate);
        }
      }
    }
    for (const execId of persisted?.executorIds ?? []) {
      const candidate = nodesById.get(execId);
      if (!candidate) continue;
      if (
        !primaryNode ||
        candidate.id === primaryNode.id ||
        candidate.effectiveParentId === primaryNode.effectiveParentId
      ) {
        peerMap.set(candidate.id, candidate);
      }
    }
  }

  const peers = [...peerMap.values()];
  const seenDescendantIds = new Set<string>(peerMap.keys());
  const descendants: Array<{ node: AgentNode; depth: number }> = [];
  for (const peer of peers) {
    for (const desc of collectDescendants(peer.id, childrenByParent)) {
      if (seenDescendantIds.has(desc.node.id)) continue;
      seenDescendantIds.add(desc.node.id);
      descendants.push(desc);
    }
  }
  return { effectiveMatterId: resolvedMatterId, peers, descendants };
}

// A Paseo API instance is scoped to one host. Never expose the raw host list to clients.
async function fetchAgents(
  paseo: PaseoApi,
  workspaceId: string | undefined,
  strict = false,
): Promise<PaseoAgent[]> {
  const results: PaseoAgent[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let received = 0;

  const cursors = new Set<string>();
  const maxPages = workspaceId ? 20 : 100;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const response = await paseo.agents.list({
      filter: {
        ...(workspaceId ? { workspaceId } : {}),
        includeArchived: true,
        includeBackground: strict,
        includeInternal: strict,
      },
      page: cursor ? { limit: 100, cursor } : { limit: 100 },
    });

    received += response.entries.length;
    const { hasMore, nextCursor } = response.pageInfo;
    if ((strict && received >= 2000) ||
        (hasMore && (!nextCursor || cursors.has(nextCursor) || pageIndex + 1 >= maxPages))) {
      throw new MatterActionError({ issue: "actionFailed", details: ["Incomplete workspace agent list"] });
    }
    for (const entry of response.entries) {
      const agent = entry.agent;
      if (isCompanionHelperAgent(agent)) continue;
      if (!strict && workspaceId && agent.workspaceId !== workspaceId) continue;
      if (strict && agent.workspaceId !== workspaceId) throw new MatterActionError({ issue: "sessionMissing" });
      if (seen.has(agent.id)) continue;
      seen.add(agent.id);
      results.push(agent);
    }

    if (!response.pageInfo.hasMore || !response.pageInfo.nextCursor) {
      break;
    }
    cursor = response.pageInfo.nextCursor;
    cursors.add(cursor);
  }

  return results;
}

export function fetchWorkspaceAgents(paseo: PaseoApi, workspaceId: string, strict = false) {
  return fetchAgents(paseo, workspaceId, strict);
}

export function fetchHostAgents(paseo: PaseoApi) {
  return fetchAgents(paseo, undefined);
}

// Traverse down only. A local child never imports its foreign ancestors or their other branches.
function scopeBoardAgents(agents: readonly PaseoAgent[], workspaceId: string) {
  const children = new Map<string, PaseoAgent[]>();
  const scoped = new Map<string, PaseoAgent>();
  for (const agent of agents) {
    if (isCompanionHelperAgent(agent) || !agent.workspaceId) continue;
    if (agent.workspaceId === workspaceId) scoped.set(agent.id, agent);
    const parent = extractParentId(agent);
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(agent);
    children.set(parent, list);
  }
  // Map iteration also visits children appended during traversal.
  for (const id of scoped.keys()) {
    for (const child of children.get(id) ?? []) scoped.set(child.id, child);
  }
  return [...scoped.values()];
}

export async function fetchBoardAgents(paseo: PaseoApi, workspaceId: string) {
  return scopeBoardAgents(await fetchHostAgents(paseo), workspaceId);
}

export function collectDescendants(
  rootId: string,
  childrenByParent: Map<string, AgentNode[]>,
): Array<{ node: AgentNode; depth: number }> {
  const collected: Array<{ node: AgentNode; depth: number }> = [];
  const visited = new Set<string>([rootId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: rootId, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current.id) ?? [];
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const depth = current.depth + 1;
      collected.push({ node: child, depth });
      queue.push({ id: child.id, depth });
    }
  }

  return collected;
}

function isDescendantOf(
  candidateId: string,
  ancestorId: string,
  nodesById: Map<string, AgentNode>,
): boolean {
  let cursor: string | null = candidateId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    if (cursor === ancestorId) return true;
    visited.add(cursor);
    cursor = nodesById.get(cursor)?.effectiveParentId ?? null;
  }
  return false;
}

function findRootAncestor(agentId: string, nodesById: Map<string, AgentNode>): string | null {
  let cursor: string | null = agentId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const node = nodesById.get(cursor);
    if (!node) return null;
    if (!node.effectiveParentId) return node.id;
    cursor = node.effectiveParentId;
  }
  return null;
}

function hasNodeActivityAfter(node: AgentNode, thresholdMs: number): boolean {
  const candidates = [
    node.agent.activeTurn?.startedAt,
    node.agent.lastUserMessageAt,
    node.runtime?.turnStartedAt,
  ];
  for (const iso of candidates) {
    if (parseIsoMs(iso) > thresholdMs) {
      return true;
    }
  }
  return false;
}

function hasPostCompletionWork(
  node: AgentNode,
  descendants: Array<{ node: AgentNode; depth: number }>,
  completedAtIso: string | null | undefined,
  groupNodes?: readonly AgentNode[],
): boolean {
  const completedMs = parseIsoMs(completedAtIso);
  const primaryNodes = groupNodes && groupNodes.length > 0 ? groupNodes : [node];
  const runningDescendants = descendants.filter(
    ({ node: sub }) => !sub.archived && isAgentRunning(sub.agent),
  );
  const runningPrimaries = primaryNodes.filter(
    (candidate) => !candidate.archived && isAgentRunning(candidate.agent),
  );
  if (runningPrimaries.length === 0 && runningDescendants.length === 0) {
    return false;
  }

  // Without a valid completion timestamp, fall back to checking active running state.
  if (completedMs <= 0) {
    return true;
  }

  for (const primary of runningPrimaries) {
    if (hasNodeActivityAfter(primary, completedMs)) {
      return true;
    }
  }

  for (const { node: sub } of runningDescendants) {
    if (parseIsoMs(sub.agent.createdAt) > completedMs || hasNodeActivityAfter(sub, completedMs)) {
      return true;
    }
  }

  return false;
}

function deriveCardStatus(input: {
  node: AgentNode;
  groupNodes?: readonly AgentNode[];
  isPeerWorkerGroup?: boolean;
  descendants: Array<{ node: AgentNode; depth: number }>;
  persisted?: PersistedMatterRecord;
  attentions: MatterAttentionItem[];
  hasRunningDescendant: boolean;
}): MatterCardStatus {
  const { node, groupNodes, isPeerWorkerGroup, descendants, persisted, attentions, hasRunningDescendant } = input;
  const primaryNodes = isPeerWorkerGroup && groupNodes && groupNodes.length > 0 ? groupNodes : [node];
  const anyPrimaryRunning = primaryNodes.some(
    (candidate) => !candidate.archived && isAgentRunning(candidate.agent),
  );
  const allPrimaryArchivedOrClosed = primaryNodes.every(
    (candidate) => candidate.archived || candidate.agent.status === "closed",
  );
  const anyPrimaryWaitingOn = primaryNodes.some(
    (candidate) => !candidate.archived && (candidate.agent.waitingOn ?? 0) > 0,
  );
  const anyPrimaryFinished = primaryNodes.some(
    (candidate) =>
      !candidate.archived &&
      (candidate.agent.attentionReason === "finished" ||
        candidate.runtime?.lastTurnOutcome === "completed"),
  );

  const hasPermissionOrReportedAttention = attentions.some(
    (item) =>
      item.source === "permission" ||
      item.source === "subagent_permission" ||
      item.source === "reported",
  );
  if (hasPermissionOrReportedAttention) {
    return "waiting_user";
  }

  const hasErrorAttention = attentions.some(
    (item) => item.source === "error" || item.source === "subagent_error",
  );
  if (hasErrorAttention) {
    return "error";
  }

  if (persisted?.reportedStatus) {
    switch (persisted.reportedStatus) {
      case "waiting_user":
      case "blocked":
        return "waiting_user";
      case "review":
        if (
          anyPrimaryRunning ||
          hasRunningDescendant
        ) {
          return "working";
        }
        return "review";
      case "done":
        // Only reopen a completed matter if a new turn or subagent started AFTER completedAt.
        // Clicking 「完结」 while the current closing turn is still finishing must stay "done".
        if (
          hasPostCompletionWork(
            node,
            descendants,
            persisted.completedAt ?? persisted.updatedAt,
            primaryNodes,
          )
        ) {
          return "working";
        }
        return "done";
      case "working":
        if (allPrimaryArchivedOrClosed && !hasRunningDescendant) {
          return "done";
        }
        return "working";
    }
  }

  if (allPrimaryArchivedOrClosed && !hasRunningDescendant) {
    return "done";
  }

  if (
    anyPrimaryRunning ||
    hasRunningDescendant ||
    anyPrimaryWaitingOn
  ) {
    return "working";
  }

  if (persisted?.attentionAckAt || anyPrimaryFinished) {
    return "review";
  }

  return "working";
}

function defaultSummaryForCard(
  node: AgentNode,
  status: MatterCardStatus,
  attentions: MatterAttentionItem[],
  cardArchived: boolean,
): LiveActivity {
  if (attentions.length > 0 && !cardArchived) {
    return { text: attentions[0].summary, message: attentions[0].summaryMessage };
  }
  if (cardArchived) {
    return { text: "事项已归档", message: { key: "summaryArchived" } };
  }
  switch (status) {
    case "waiting_user":
      return { text: "等待你确认或介入处理", message: { key: "summaryWaiting" } };
    case "error": {
      const text = nonEmptyString(node.agent.lastError);
      return text ? { text } : { text: "执行遇到异常，请打开主会话排查", message: { key: "summaryError" } };
    }
    case "review":
      return { text: "主会话已完成当前轮次，等待你验收或下发下一步", message: { key: "summaryReview" } };
    case "done":
      return node.archived
        ? { text: "事项会话已归档", message: { key: "summaryArchived" } }
        : { text: "事项已标记完成", message: { key: "summaryDone" } };
    case "working":
      if (isAgentRunning(node.agent)) {
        return { text: "事项主会话正在推进中", message: { key: "summaryRunning" } };
      }
      return { text: "事项持续推进中", message: { key: "summaryWorking" } };
  }
}

function parseIsoMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function statusSortRank(status: MatterCardStatus): number {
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

function resolveNodeArchiveState(
  node: AgentNode,
  persisted: PersistedMatterRecord | undefined,
): { paseoArchived: boolean; revivedFromNativeUnarchive: boolean; cardArchived: boolean } {
  const paseoArchived = node.archived;
  const revivedFromNativeUnarchive =
    !paseoArchived &&
    persisted?.archived === true &&
    (isAgentRunning(node.agent) ||
      parseIsoMs(node.lastActivityAt) > parseIsoMs(persisted.archivedAt));
  const cardArchived =
    paseoArchived || (persisted?.archived === true && !revivedFromNativeUnarchive);
  return { paseoArchived, revivedFromNativeUnarchive, cardArchived };
}

function turnFields({ agent, runtime }: AgentNode, latestResult?: DeliveryResult | null) {
  // buildAgentTree has already excluded a saved runtime for a different active turn.
  // Keep the hook timestamp throughout the turn so settlement uses the same origin.
  const turnStartedAt = runtime?.turnStartedAt ?? agent.activeTurn?.startedAt ?? null;
  let turnEndedAt = agent.activeTurn ? null : runtime?.turnEndedAt ?? null;
  const turnOutcome = agent.activeTurn ? null : runtime?.lastTurnOutcome ?? null;
  if (!agent.activeTurn && !isAgentRunning(agent) && !turnOutcome) {
    if (latestResult && latestResult.durationMs != null && latestResult.finishedAt) {
      const resultEndMs = parseIsoMs(latestResult.finishedAt);
      const startMs = parseIsoMs(turnStartedAt);
      if (resultEndMs > 0 && (startMs === 0 || resultEndMs >= startMs)) {
        return {
          turnId: runtime?.turnId ?? null,
          turnStartedAt:
            turnStartedAt ?? new Date(resultEndMs - latestResult.durationMs).toISOString(),
          turnEndedAt: latestResult.finishedAt,
          turnOutcome: latestResult.outcome,
          turnBatchId: runtime?.batchId ?? null,
        };
      }
    }
    if (runtime?.endedByCloseFallback) {
      const startMs = parseIsoMs(turnStartedAt);
      const activeAt =
        runtime.lastActiveAt && runtime.lastActiveAt !== turnStartedAt
          ? runtime.lastActiveAt
          : null;
      const activeMs = parseIsoMs(activeAt);
      const attentionAt = nonEmptyString(agent.attentionTimestamp);
      const attentionMs = parseIsoMs(attentionAt);
      const endMs = parseIsoMs(turnEndedAt);
      if (
        turnEndedAt &&
        endMs > 0 &&
        (startMs === 0 || endMs >= startMs) &&
        (!activeMs || endMs <= activeMs)
      ) {
        // Keep trusted pre-close endedAtHint; ignore later bumped agent.updatedAt
      } else if (activeAt && activeMs > startMs) {
        turnEndedAt = activeAt;
      } else if (attentionAt && attentionMs >= startMs && (endMs === 0 || attentionMs <= endMs)) {
        turnEndedAt = attentionAt;
      } else {
        turnEndedAt = null;
      }
    } else if (turnStartedAt && turnEndedAt) {
      const startMs = parseIsoMs(turnStartedAt);
      const endMs = parseIsoMs(turnEndedAt);
      const activeAt =
        runtime?.lastActiveAt && runtime.lastActiveAt !== turnStartedAt
          ? runtime.lastActiveAt
          : null;
      const attentionAt = nonEmptyString(agent.attentionTimestamp);
      const updatedAt = nonEmptyString(agent.updatedAt);
      let clamped = false;
      for (const candidate of [activeAt, attentionAt, updatedAt]) {
        if (!candidate) continue;
        const hintMs = parseIsoMs(candidate);
        if (hintMs >= startMs && hintMs < endMs) {
          turnEndedAt = candidate;
          clamped = true;
          break;
        }
      }
      if (
        !clamped &&
        agent.status === "closed" &&
        startMs > 0 &&
        endMs - startMs >= 55 * 60_000
      ) {
        const updatedMs = parseIsoMs(updatedAt);
        if (updatedMs >= endMs || !updatedAt) {
          turnEndedAt = null;
        }
      }
    }
  }
  return {
    turnId: agent.activeTurn?.turnId ?? runtime?.turnId ?? null,
    turnStartedAt,
    turnEndedAt,
    turnOutcome,
    turnBatchId: runtime?.batchId ?? null,
  };
}

export interface BuildAgentTreeOptions {
  readonly allAgents?: readonly PaseoAgent[];
  readonly hostCache?: { getAgent?(id: string): PaseoAgent | undefined };
}

export function pickPrimaryMatterNode(
  group: readonly AgentNode[],
  persisted?: PersistedMatterRecord,
): AgentNode {
  if (group.length === 1) return group[0];
  const sorted = [...group].sort((left, right) => {
    const createdDiff = parseIsoMs(left.agent.createdAt) - parseIsoMs(right.agent.createdAt);
    return createdDiff !== 0 ? createdDiff : left.id.localeCompare(right.id);
  });
  const unarchived = sorted.filter((candidate) => !candidate.archived);
  const openUnarchived = unarchived.filter((candidate) => candidate.agent.status !== "closed");
  const pool =
    openUnarchived.length > 0
      ? openUnarchived
      : unarchived.length > 0
        ? unarchived
        : sorted;
  if (persisted?.leadAgentId) {
    const matchedLead = pool.find((candidate) => candidate.id === persisted.leadAgentId);
    if (matchedLead && matchedLead.role?.toLowerCase() !== "worker") return matchedLead;
  }
  const taggedLead = pool.find((candidate) => candidate.role?.toLowerCase() === "lead");
  if (taggedLead) return taggedLead;
  if (persisted?.agentId) {
    const matchedPrimary = pool.find((candidate) => candidate.id === persisted.agentId);
    if (matchedPrimary) return matchedPrimary;
  }
  return pool[0];
}

export function resolveMatterGroupPeerMode(
  groupNodes: readonly AgentNode[],
  childrenByParent: ReadonlyMap<string, AgentNode[]>,
  persisted?: PersistedMatterRecord,
  nodesById?: ReadonlyMap<string, AgentNode>,
): { readonly isPeerWorkerGroup: boolean; readonly resolvedLeadAgentId: string | null } {
  const isMultiPeerGroup = groupNodes.length > 1;
  if (!isMultiPeerGroup) {
    const sole = groupNodes[0];
    const soleRole = sole?.role?.toLowerCase();
    const persistedLead =
      persisted?.leadAgentId && persisted.leadAgentId === sole?.id && soleRole !== "worker"
        ? persisted.leadAgentId
        : null;
    const resolvedLeadAgentId =
      persistedLead ?? (soleRole === "worker" ? null : sole?.id ?? null);
    return { isPeerWorkerGroup: false, resolvedLeadAgentId };
  }

  const allGroupWorkers = groupNodes.every((candidate) => candidate.role?.toLowerCase() === "worker");
  const firstParentId = groupNodes[0]?.effectiveParentId ?? groupNodes[0]?.parentId ?? null;
  const allSameParent =
    Boolean(firstParentId) &&
    groupNodes.every(
      (candidate) => (candidate.effectiveParentId ?? candidate.parentId ?? null) === firstParentId,
    );
  const allGroupLeads = groupNodes.every((candidate) => candidate.role?.toLowerCase() === "lead");
  const noneHasL2Children = groupNodes.every(
    (candidate) => (childrenByParent.get(candidate.id)?.length ?? 0) === 0,
  );
  if (allGroupWorkers || (allSameParent && allGroupLeads && noneHasL2Children)) {
    return { isPeerWorkerGroup: true, resolvedLeadAgentId: null };
  }

  const persistedLeadNode = persisted?.leadAgentId
    ? groupNodes.find((candidate) => candidate.id === persisted.leadAgentId)
    : undefined;
  const taggedLeadNode = groupNodes.find((candidate) => candidate.role?.toLowerCase() === "lead");
  const resolvedLeadAgentId =
    persistedLeadNode && persistedLeadNode.role?.toLowerCase() !== "worker"
      ? persistedLeadNode.id
      : taggedLeadNode
        ? taggedLeadNode.id
        : persisted?.leadAgentId &&
            nodesById?.has(persisted.leadAgentId) &&
            nodesById.get(persisted.leadAgentId)?.role?.toLowerCase() !== "worker"
          ? persisted.leadAgentId
          : null;
  return {
    isPeerWorkerGroup: resolvedLeadAgentId === null,
    resolvedLeadAgentId,
  };
}

export function buildAgentTree(
  agents: readonly PaseoAgent[],
  store: MatterBoardStore,
  options?: BuildAgentTreeOptions,
) {
  // 1. Build base node map
  const nodesById = new Map<string, AgentNode>();
  for (const agent of agents) {
    const labels = agent.labels ?? {};
    const labelMatterId = nonEmptyString(labels[MATTER_ID_LABEL]);
    const explicitMatterId = labelMatterId ?? store.resolveMatterIdForAgent?.(agent.id) ?? null;
    const persisted = (explicitMatterId ? store.getMatter(explicitMatterId) : undefined) ?? store.getMatter(agent.id);
    const parentId = extractParentId(agent);
    const parentLeadHintId = nonEmptyString(labels[MATTER_PARENT_LEAD_ID_LABEL]);
    const rootHintId = nonEmptyString(labels[MATTER_ROOT_AGENT_ID_LABEL]);
    const role = nonEmptyString(labels[MATTER_ROLE_LABEL]);
    const labelTitle = nonEmptyString(labels[MATTER_TITLE_LABEL]);
    const savedRuntime = store.getRuntime(agent.id);
    const runtime = agent.activeTurn && agent.activeTurn.turnId !== savedRuntime?.turnId
      ? undefined : savedRuntime;
    const lastActivityAt = pickLatestIso(
      agent.updatedAt,
      agent.lastUserMessageAt,
      agent.attentionTimestamp,
      persisted?.updatedAt,
      runtime?.updatedAt,
      agent.createdAt,
    );

    nodesById.set(agent.id, {
      agent,
      id: agent.id,
      parentId,
      parentLeadHintId,
      effectiveParentId: null,
      rootHintId,
      role,
      explicitMatterId,
      labelTitle,
      ...buildAgentTitle(agent),
      lastActivityAt,
      archived: Boolean(agent.archivedAt),
      runtime,
    });
  }

  // 2. Only link to parents present in this scoped tree.
  for (const node of nodesById.values()) {
    if (node.parentId && node.parentId !== node.id && nodesById.has(node.parentId)) {
      node.effectiveParentId = node.parentId;
    } else if (
      node.role?.toLowerCase() === "worker" &&
      node.parentLeadHintId &&
      node.parentLeadHintId !== node.id &&
      nodesById.has(node.parentLeadHintId)
    ) {
      node.effectiveParentId = node.parentLeadHintId;
    } else if (
      node.role?.toLowerCase() === "lead" &&
      node.rootHintId &&
      node.rootHintId !== node.id &&
      nodesById.has(node.rootHintId)
    ) {
      node.effectiveParentId = node.rootHintId;
    }
  }

  // Break any accidental cycles defensively
  for (const node of nodesById.values()) {
    if (node.effectiveParentId && isDescendantOf(node.effectiveParentId, node.id, nodesById)) {
      node.effectiveParentId = null;
    }
  }

  // 3. Build parent -> children adjacency list
  let externalAgentsById: Map<string, PaseoAgent> | null = null;
  if (options?.allAgents && options.allAgents.length > 0) {
    externalAgentsById = new Map();
    for (const candidate of options.allAgents) {
      externalAgentsById.set(candidate.id, candidate);
    }
  }
  const resolveKnownWorkspace = (agentId: string): string | null =>
    nonEmptyString(nodesById.get(agentId)?.agent.workspaceId) ??
    nonEmptyString(externalAgentsById?.get(agentId)?.workspaceId) ??
    nonEmptyString(options?.hostCache?.getAgent?.(agentId)?.workspaceId) ??
    nonEmptyString(store.getAgentSessionMeta?.(agentId)?.workspaceId) ??
    nonEmptyString(store.getRuntime?.(agentId)?.workspaceId);

  const childrenByParent = new Map<string, AgentNode[]>();
  const topLevelNodes: AgentNode[] = [];
  for (const node of nodesById.values()) {
    if (node.effectiveParentId) {
      const list = childrenByParent.get(node.effectiveParentId) ?? [];
      list.push(node);
      childrenByParent.set(node.effectiveParentId, list);
    } else {
      const foreignParentHint =
        node.parentId ??
        (node.role?.toLowerCase() === "worker" ? node.parentLeadHintId : null) ??
        (node.role?.toLowerCase() === "lead" ? node.rootHintId : null);
      if (foreignParentHint && foreignParentHint !== node.id && !nodesById.has(foreignParentHint)) {
        const parentWorkspaceId = resolveKnownWorkspace(foreignParentHint);
        if (parentWorkspaceId && node.agent.workspaceId && parentWorkspaceId !== node.agent.workspaceId) {
          continue;
        }
      }
      topLevelNodes.push(node);
    }
  }

  return { nodesById, childrenByParent, topLevelNodes, resolveKnownWorkspace };
}

export function buildWorkspaceBoardSnapshot(input: {
  workspaceId: string;
  agents: PaseoAgent[];
  store: MatterBoardStore;
  focusedAgentId?: string | null;
  liveActivities?: ReadonlyMap<string, LiveActivity>;
  allAgents?: readonly PaseoAgent[];
  hostCache?: { getAgent?(id: string): PaseoAgent | undefined };
  readOnly?: boolean;
}): WorkspaceBoardSnapshot {
  const { workspaceId, agents, store, focusedAgentId } = input;
  const prefs = store.getWorkspacePrefs(workspaceId);
  const nowIso = new Date().toISOString();
  if (!input.readOnly) {
    store.reconcileObservedAgents?.(agents);
  }

  const { nodesById, childrenByParent, topLevelNodes: roots, resolveKnownWorkspace } = buildAgentTree(
    scopeBoardAgents(agents, workspaceId),
    store,
    { allAgents: input.allAgents ?? agents, hostCache: input.hostCache },
  );
  const topLevelNodes = roots.filter(node => node.agent.workspaceId === workspaceId);
  const eligibleRoots = new Set<string>();
  const nodesByExplicitMatter = new Map<string, AgentNode[]>();
  for (const candidate of nodesById.values()) {
    if (!candidate.explicitMatterId) continue;
    const list = nodesByExplicitMatter.get(candidate.explicitMatterId) ?? [];
    list.push(candidate);
    nodesByExplicitMatter.set(candidate.explicitMatterId, list);
  }
  const isArchived = (node: AgentNode) => {
    if (node.archived) return true;
    const persisted = store.getMatter(node.id);
    if (persisted?.archived !== true) return false;
    if (node.explicitMatterId) {
      const peers = nodesByExplicitMatter.get(node.explicitMatterId);
      if (peers && peers.length > 1 && peers.some((peer) => peer.archived)) {
        return false;
      }
    }
    return resolveNodeArchiveState(node, persisted).cardArchived;
  };

  // 4. Identify L0 root candidates
  const rootCandidateList: Array<RootCandidate & { _score: number }> = [];
  for (const node of topLevelNodes) {
    const directChildren = childrenByParent.get(node.id) ?? [];
    const descendants = collectDescendants(node.id, childrenByParent);
    if (node.role !== "lead" && !isArchived(node) && descendants.some(({ node: child }) => !isArchived(child))) {
      eligibleRoots.add(node.id);
    }
    const hasLeadChild = directChildren.some((child) => child.role === "lead");
    const isMarkedRoot =
      node.role === "root" ||
      node.role === "l0" ||
      descendants.some((d) => d.node.rootHintId === node.id);

    const score =
      (directChildren.length > 0 ? 1000 : 0) +
      (isMarkedRoot ? 500 : 0) +
      (hasLeadChild ? 300 : 0) +
      directChildren.length * 40 +
      descendants.length * 10 +
      (node.archived ? -2000 : 0);

    rootCandidateList.push({
      agentId: node.id,
      title: node.title,
      titleMessage: node.titleMessage,
      status: runtimeStatus(node.agent),
      directChildCount: directChildren.length,
      totalDescendantCount: descendants.length,
      lastActivityAt: node.lastActivityAt,
      isAutoDefault: false,
      _score: score,
    });
  }

  rootCandidateList.sort((a, b) => {
    if (b._score !== a._score) return b._score - a._score;
    return Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt);
  });

  // Determine automatic default L0 root:
  // 1) If focusedAgentId is a root that has children (or its root ancestor has children), prefer it
  // 2) Else pick top-scoring candidate that has at least 1 child
  // 3) Else if focusedAgentId is a root with 0 children and there are multiple top-level nodes, don't force an empty tree unless explicitly chosen
  let autoRootId: string | null = null;
  if (focusedAgentId && nodesById.has(focusedAgentId)) {
    const focusedRootId = findRootAncestor(focusedAgentId, nodesById);
    if (focusedRootId) {
      const candidate = rootCandidateList.find((item) => item.agentId === focusedRootId);
      if (candidate && eligibleRoots.has(candidate.agentId)) {
        autoRootId = candidate.agentId;
      }
    }
  }
  if (!autoRootId) {
    const withChildren = rootCandidateList.find((item) => eligibleRoots.has(item.agentId));
    if (withChildren) {
      autoRootId = withChildren.agentId;
    }
  }

  // 5. Resolve effective view mode & matter nodes (L1)
  let effectiveRootAgentId: string | null = null;
  let resolvedAutoRootId: string | null = autoRootId;
  let matterNodes: AgentNode[] = [];

  if (prefs.viewMode === "all_top_level") {
    effectiveRootAgentId = null;
    matterNodes = topLevelNodes;
  } else if (
    prefs.viewMode === "root" &&
    prefs.selectedRootAgentId &&
    nodesById.get(prefs.selectedRootAgentId)?.agent.workspaceId === workspaceId
  ) {
    effectiveRootAgentId = prefs.selectedRootAgentId;
    matterNodes = childrenByParent.get(effectiveRootAgentId) ?? [];
  } else {
    // auto mode (or fallback if previously pinned root was deleted)
    if (autoRootId) {
      effectiveRootAgentId = autoRootId;
      matterNodes = childrenByParent.get(autoRootId) ?? [];
    } else {
      const activeTopLevelNodes = topLevelNodes.filter((n) => {
        if (normalizeStatus(n.agent.status) === "closed") return false;
        const persisted = store.getMatter(n.id);
        if (persisted?.hidden === true) return false;
        return !resolveNodeArchiveState(n, persisted).cardArchived;
      });
      const soleActiveNode = activeTopLevelNodes.length === 1 ? activeTopLevelNodes[0] : null;
      if (soleActiveNode && soleActiveNode.role !== "lead" && !hasExplicitMatterReport(store.getMatter(soleActiveNode.id)) &&
          !collectPendingPermissions(soleActiveNode, false).length &&
          !collectNodeError(soleActiveNode, false, store.getMatter(soleActiveNode.id)?.attentionAckAt ?? null)) {
        // Standalone single-session workspace (0 subagents, 0 active parallel peers, no explicit matter_update):
        // treat the sole active main session as the implicit L0 root so the Task Board pill stays calm ("看板")
        // instead of counting itself as "看板 · 1" and glowing on its own Thinking turn, while keeping historical
        // archived top-level matters visible & restorable in the Archived group.
        effectiveRootAgentId = soleActiveNode.id;
        resolvedAutoRootId = soleActiveNode.id;
        matterNodes = topLevelNodes.filter(
          (n) =>
            n.id !== soleActiveNode.id &&
            resolveNodeArchiveState(n, store.getMatter(n.id)).cardArchived,
        );
      } else {
        // Zero-config fallback: parallel top-level sessions or explicit matter_update -> show top-level agents as matters
        effectiveRootAgentId = null;
        matterNodes = topLevelNodes;
      }
    }
  }

  const rootCandidates: RootCandidate[] = rootCandidateList.map(({ _score: _ignored, ...rest }) => ({
    ...rest,
    isAutoDefault: rest.agentId === resolvedAutoRootId,
  }));

  const effectiveRoot = effectiveRootAgentId ? nodesById.get(effectiveRootAgentId) : undefined;

  // 6. Group L1/top-level nodes by independent matterId and aggregate across waves
  const matterGroups = new Map<string, AgentNode[]>();
  for (const node of matterNodes) {
    const key = node.explicitMatterId ?? node.id;
    const group = matterGroups.get(key);
    if (group) {
      group.push(node);
    } else {
      matterGroups.set(key, [node]);
    }
  }

  function normalizeExecutorRole(role: string | null): AgentExecution["role"] {
    const lower = role?.toLowerCase();
    if (lower === "root" || lower === "l0") return "root";
    if (lower === "lead") return "lead";
    if (lower === "worker") return "worker";
    return "normal";
  }

  function buildExecutorRecord(
    execNode: AgentNode,
    matterId: string,
    waveByAgent: ReadonlyMap<string, number>,
    latestResultByAgent: ReadonlyMap<string, DeliveryResult>,
    supersededErrorIds: ReadonlySet<string>,
    activeErrorNodeIds: ReadonlySet<string>,
    ackAt: string | null,
  ): AgentExecution {
    const pendingPerms = collectPendingPermissions(execNode, true);
    const selfRecovered = isNodeSelfRecoveredFromError(execNode);
    const superseded = !selfRecovered && supersededErrorIds.has(execNode.id);
    const ackCleared =
      !execNode.archived &&
      !selfRecovered &&
      !superseded &&
      !activeErrorNodeIds.has(execNode.id) &&
      !hasHostLiveError(execNode.agent) &&
      Boolean(ackAt);
    const lastError = selfRecovered || superseded || ackCleared
      ? null
      : (execNode.runtime?.lastTurnOutcome === "failed" ? nonEmptyString(execNode.runtime.lastError) : null) ??
        nonEmptyString(execNode.agent.lastError);
    const liveStatus = effectiveNodeRuntimeStatus(execNode, { superseded, ackAt });
    const fields = turnFields(execNode, latestResultByAgent.get(execNode.id));
    const historicalFailedCleared =
      fields.turnOutcome === "failed" &&
      !hasHostLiveError(execNode.agent) &&
      !hasActiveRuntimeTurnFailure(execNode, ackAt);
    const executionState = deriveSubagentExecutionState({
      status: liveStatus,
      pendingPermissionCount: pendingPerms.length,
      archived: execNode.archived,
      turnOutcome:
        (superseded || ackCleared || historicalFailedCleared) && fields.turnOutcome === "failed"
          ? "canceled"
          : fields.turnOutcome,
      lastError,
    });
    const startMs = parseIsoMs(fields.turnStartedAt);
    const endMs = parseIsoMs(fields.turnEndedAt);
    const durationMs =
      startMs > 0 && endMs >= startMs ? Math.round(endMs - startMs) : null;
    const currentTurn =
      fields.turnId || fields.turnStartedAt || fields.turnEndedAt || fields.turnOutcome
        ? {
            turnId: fields.turnId ?? null,
            agentId: execNode.id,
            matterId,
            batchId: fields.turnBatchId ?? null,
            startedAt: fields.turnStartedAt ?? null,
            endedAt: fields.turnEndedAt ?? null,
            outcome: fields.turnOutcome ?? null,
            durationMs,
          }
        : null;
    const attentionKind =
      pendingPerms.length > 0
        ? "approval"
        : !execNode.archived && execNode.agent.attentionReason === "finished"
          ? "unread"
          : "none";
    const waveIndex = waveByAgent.get(execNode.id);
    return {
      agentId: execNode.id,
      matterId,
      workspaceId: execNode.agent.workspaceId ?? null,
      parentAgentId: execNode.effectiveParentId,
      role: normalizeExecutorRole(execNode.role),
      title: execNode.title,
      ...(execNode.titleMessage ? { titleMessage: execNode.titleMessage } : {}),
      provider: execNode.agent.provider,
      model: execNode.agent.model ?? null,
      modeId: execNode.agent.currentModeId ?? null,
      executionState,
      runtimeStatus: liveStatus,
      attentionKind,
      pendingPermissionCount: pendingPerms.length,
      lastError,
      ...(superseded ? { errorSuperseded: true } : {}),
      archived: execNode.archived,
      currentTurn,
      ...(waveIndex !== undefined ? { waveIndex } : {}),
    };
  }

  const matters: MatterCard[] = [];

  for (const [matterId, groupNodes] of matterGroups) {
    const persisted = store.getMatter(matterId) ?? store.getMatter(groupNodes[0].id);
    const node = pickPrimaryMatterNode(groupNodes, persisted);
    const ackAt = persisted?.attentionAckAt ?? null;
    const isMultiPeerGroup = groupNodes.length > 1;
    const { isPeerWorkerGroup, resolvedLeadAgentId } = resolveMatterGroupPeerMode(
      groupNodes,
      childrenByParent,
      persisted,
      nodesById,
    );
    const seenMemberIds = new Set<string>([node.id]);
    const descendants: Array<{ node: AgentNode; depth: number }> = [];
    for (const rootNode of groupNodes) {
      if (rootNode.id !== node.id && !seenMemberIds.has(rootNode.id)) {
        seenMemberIds.add(rootNode.id);
        descendants.push({ node: rootNode, depth: 1 });
      }
      const depthOffset = rootNode.id === node.id ? 0 : 1;
      for (const desc of collectDescendants(rootNode.id, childrenByParent)) {
        if (seenMemberIds.has(desc.node.id)) continue;
        seenMemberIds.add(desc.node.id);
        descendants.push({ node: desc.node, depth: desc.depth + depthOffset });
      }
    }

    // Resolve archive state (Wave 6 Paseo native archive linkage):
    // 1) If the underlying Paseo agent is natively archived (`node.archived === true`), the card MUST
    //    always be treated as archived so Paseo-side native archives reverse-sync immediately even if
    //    the matter was previously updated or unarchived in board store.
    // 2) If the agent is no longer natively archived and is actively running/initializing or has
    //    activity newer than `persisted.archivedAt`, auto-heal out of `persisted.archived` so native
    //    unarchive immediately restores visibility & attentions.
    // 3) Legacy board-only archived records (`persisted.archived === true` while `!node.archived`) remain
    //    archived for backward compatibility and are tagged with `paseoArchived: false`.
    const primaryArchive = resolveNodeArchiveState(node, persisted);
    const allGroupArchived = groupNodes.every((candidate) => candidate.archived);
    const someGroupArchived = groupNodes.some((candidate) => candidate.archived);
    const anyGroupActive = groupNodes.some(
      (candidate) => !candidate.archived && (isAgentRunning(candidate.agent) || parseIsoMs(candidate.lastActivityAt) > parseIsoMs(persisted?.archivedAt)),
    );
    const paseoArchived = isMultiPeerGroup ? allGroupArchived : primaryArchive.paseoArchived;
    const cardArchived = isMultiPeerGroup
      ? allGroupArchived || (!someGroupArchived && persisted?.archived === true && !anyGroupActive)
      : primaryArchive.cardArchived;
    let cardArchivedAt: string | null = null;
    if (paseoArchived) {
      const latestPeerArchivedAt = isMultiPeerGroup
        ? groupNodes
            .map((candidate) => nonEmptyString(candidate.agent.archivedAt))
            .filter((value): value is string => Boolean(value))
            .sort((left, right) => parseIsoMs(right) - parseIsoMs(left))[0] ?? null
        : null;
      cardArchivedAt =
        latestPeerArchivedAt ??
        nonEmptyString(node.agent.archivedAt) ??
        nonEmptyString(persisted?.archivedAt) ??
        nonEmptyString(persisted?.completedAt) ??
        nonEmptyString(persisted?.updatedAt) ??
        nonEmptyString(node.agent.updatedAt) ??
        node.agent.createdAt;
    } else if (cardArchived) {
      cardArchivedAt =
        nonEmptyString(persisted?.archivedAt) ??
        nonEmptyString(persisted?.completedAt) ??
        nonEmptyString(persisted?.updatedAt) ??
        nonEmptyString(node.agent.updatedAt) ??
        node.agent.createdAt;
    }

    const attentions: MatterAttentionItem[] = [];

    // 6a. Own pending permissions (never suppressed by ack)
    attentions.push(...collectPendingPermissions(node, isPeerWorkerGroup));

    // 6b. Descendant L2+ pending permissions bubble up!
    for (const { node: sub } of descendants) {
      attentions.push(...collectPendingPermissions(sub, true));
    }

    // 6c. Structured reported needsUser / waiting_user / blocked from L1
    const reportedWantsUser =
      persisted?.needsUser === true ||
      persisted?.reportedStatus === "waiting_user" ||
      persisted?.reportedStatus === "blocked";

    if (reportedWantsUser && isAfterAck(persisted?.reportedAt ?? persisted?.updatedAt, ackAt)) {
      const reason = nonEmptyString(persisted?.needsUserReason);
      const blocked = persisted?.reportedStatus === "blocked";
      attentions.push({
        source: "reported",
        agentId: node.id,
        agentTitle: node.title,
        agentTitleMessage: node.titleMessage,
        isSubagent: false,
        summary: reason ?? (blocked ? "事项处于阻塞状态，需要你的决策或介入" : "事项需要你的确认或决策"),
        summaryMessage: reason ? undefined : { key: blocked ? "reportedBlocked" : "reportedNeedsUser" },
        detail: nonEmptyString(persisted?.summary),
        recommendation: nonEmptyString(persisted?.recommendation),
        permissionId: null,
        timestamp: persisted?.reportedAt ?? persisted?.updatedAt ?? node.lastActivityAt,
      });
    }

    const allMatterAgentIds = new Set<string>([node.id, ...descendants.map(({ node: sub }) => sub.id)]);
    const matterResults = store.getResultsForMatter?.(matterId, allMatterAgentIds) ?? [];
    const latestResultByAgent = new Map<string, DeliveryResult>();
    for (const result of matterResults) {
      const prev = latestResultByAgent.get(result.agentId);
      if (!prev || parseIsoMs(result.finishedAt) >= parseIsoMs(prev.finishedAt)) {
        latestResultByAgent.set(result.agentId, result);
      }
    }

    const supersededErrorIds = new Set<string>();
    const activeErrorNodeIds = new Set<string>();
    const supersedeContext = {
      primaryNode: node,
      groupNodes,
      isPeerWorkerGroup,
      descendants,
      nodesById,
      persisted,
      matterResults,
      getExecutionBatch: (batchId: string) => store.getExecutionBatch?.(batchId),
    };

    // 6d. Own error
    const ownError = collectNodeError(node, isPeerWorkerGroup, ackAt);
    if (ownError) {
      if (isPeerWorkerGroup && isSupersededChildError(node, ownError.timestamp, supersedeContext)) {
        supersededErrorIds.add(node.id);
      } else {
        activeErrorNodeIds.add(node.id);
        attentions.push(ownError);
      }
    }

    // 6e. Descendant L2+ errors bubble up unless superseded by parent/matter recovery!
    for (const { node: sub } of descendants) {
      const subError = collectNodeError(sub, true, ackAt);
      if (subError) {
        if (isSupersededChildError(sub, subError.timestamp, supersedeContext)) {
          supersededErrorIds.add(sub.id);
        } else {
          activeErrorNodeIds.add(sub.id);
          attentions.push(subError);
        }
      }
    }

    // Sort attentions: permissions first, then reported needsUser, then errors; latest first within priority
    const attentionPriority = (source: MatterAttentionItem["source"]): number => {
      switch (source) {
        case "permission":
          return 0;
        case "subagent_permission":
          return 1;
        case "reported":
          return 2;
        case "error":
          return 3;
        case "subagent_error":
          return 4;
      }
    };
    attentions.sort((a, b) => {
      const pa = attentionPriority(a.source);
      const pb = attentionPriority(b.source);
      if (pa !== pb) return pa - pb;
      return Date.parse(b.timestamp) - Date.parse(a.timestamp);
    });

    const hasRunningDescendant = descendants.some(
      ({ node: sub }) => !sub.archived && isAgentRunning(sub.agent),
    );

    const cardStatus: MatterCardStatus = cardArchived
      ? "done"
      : deriveCardStatus({
          node,
          groupNodes,
          isPeerWorkerGroup,
          descendants,
          persisted,
          attentions,
          hasRunningDescendant,
        });

    const lastActivityAt = pickLatestIso(
      node.lastActivityAt,
      ...descendants.map(({ node: sub }) => sub.lastActivityAt),
    );

    const fallbackCompletedAt =
      cardStatus === "done"
        ? nonEmptyString(persisted?.completedAt) ??
          nonEmptyString(persisted?.updatedAt) ??
          nonEmptyString(cardArchivedAt) ??
          nonEmptyString(node.agent.archivedAt) ??
          nonEmptyString(node.agent.updatedAt) ??
          node.agent.createdAt
        : null;

    const initialChangedAt =
      cardStatus === "done"
        ? nonEmptyString(persisted?.completedAt) ??
          nonEmptyString(persisted?.updatedAt) ??
          nonEmptyString(cardArchivedAt) ??
          nonEmptyString(node.agent.archivedAt) ??
          node.agent.createdAt
        : node.agent.createdAt;

    const cardWorkspace = node.agent.workspaceId ?? workspaceId;
    let observedTiming: { statusChangedAt: string; completedAt: string | null };
    if (input.readOnly || cardWorkspace !== workspaceId) {
      const peeked = store.peekObservedCardStatus?.(matterId);
      if (peeked && peeked.lastCardStatus === cardStatus) {
        observedTiming = {
          statusChangedAt: persisted?.statusChangedAt ?? peeked.statusChangedAt,
          completedAt: cardStatus === "done" ? (peeked.completedAt ?? fallbackCompletedAt) : null,
        };
      } else {
        observedTiming = {
          statusChangedAt: persisted?.statusChangedAt ?? initialChangedAt,
          completedAt: fallbackCompletedAt,
        };
      }
    } else {
      observedTiming = store.syncObservedCardStatus(
        matterId,
        workspaceId,
        cardStatus,
        initialChangedAt,
        fallbackCompletedAt,
        node.id,
      );
    }
    const statusChangedAt = observedTiming.statusChangedAt;
    const completedAt = cardArchived
      ? nonEmptyString(persisted?.completedAt) ??
        nonEmptyString(observedTiming.completedAt) ??
        nonEmptyString(persisted?.updatedAt) ??
        cardArchivedAt
      : cardStatus === "done"
        ? observedTiming.completedAt
        : null;

    const memberEntries = isPeerWorkerGroup
      ? [{ node, depth: 1 }, ...descendants]
      : descendants;
    const members = memberEntries
      .map(({ node: sub, depth }) => {
        const subPerms = collectPendingPermissions(sub, true);
        const subSelfRecovered = isNodeSelfRecoveredFromError(sub);
        const subSuperseded = !subSelfRecovered && supersededErrorIds.has(sub.id);
        const subAckCleared =
          !sub.archived &&
          !subSelfRecovered &&
          !subSuperseded &&
          !activeErrorNodeIds.has(sub.id) &&
          !hasHostLiveError(sub.agent) &&
          Boolean(ackAt);
        const subErr = subSelfRecovered || subSuperseded || subAckCleared
          ? null
          : (sub.runtime?.lastTurnOutcome === "failed" ? nonEmptyString(sub.runtime.lastError) : null) ??
            nonEmptyString(sub.agent.lastError);
        const status = effectiveNodeRuntimeStatus(sub, { superseded: subSuperseded, ackAt });
        const rawSubTurn = turnFields(sub, latestResultByAgent.get(sub.id));
        const subTurn =
          (subSuperseded || subAckCleared) && rawSubTurn.turnOutcome === "failed"
            ? { ...rawSubTurn, turnOutcome: "canceled" as const }
            : rawSubTurn;
        return {
          createdAt: sub.agent.createdAt,
          item: {
            agentId: sub.id,
            workspaceId: sub.agent.workspaceId ?? undefined,
            parentAgentId: sub.effectiveParentId,
            depth,
            title: sub.title,
            titleMessage: sub.titleMessage,
            status,
            pendingPermissionCount: subPerms.length,
            lastError: subErr,
            ...(subSuperseded ? { errorSuperseded: true } : {}),
            lastActivityAt: sub.lastActivityAt,
            archived: sub.archived,
            provider: sub.agent.provider,
            model: sub.agent.model ?? null,
            modeId: sub.agent.currentModeId ?? null,
            ...subTurn,
          } satisfies MatterSubagentItem,
        };
      })
      .sort((left, right) => {
        const createdDiff = parseIsoMs(left.createdAt) - parseIsoMs(right.createdAt);
        if (createdDiff !== 0) return createdDiff;
        return left.item.agentId.localeCompare(right.item.agentId);
      })
      .map(({ item }) => item);

    const subagents = members.filter((item) => !item.archived &&
      (item.pendingPermissionCount > 0 || isAgentRunning(nodesById.get(item.agentId)!.agent)));
    const activeIds = new Set(subagents.map((item) => item.agentId));
    const latestBatch = descendants.map(({ node: child }) => child.runtime)
      .filter((runtime) => runtime?.batchId)
      .sort((a, b) => parseIsoMs(b?.turnStartedAt ?? b?.turnEndedAt) -
        parseIsoMs(a?.turnStartedAt ?? a?.turnEndedAt))[0]?.batchId;
    const errorIds = new Set(attentions.filter(a => a.source === "subagent_error").map(a => a.agentId));
    const unarchivedMembers = members.filter((item) => !item.archived);
    const batchMembers = isMultiPeerGroup
      ? (unarchivedMembers.length > 0 ? unarchivedMembers : members)
      : members.filter((item) => activeIds.has(item.agentId) || errorIds.has(item.agentId) ||
          (latestBatch && nodesById.get(item.agentId)?.runtime?.batchId === latestBatch));

    const persistedBatches = store.getBatchesForMatter?.(matterId, allMatterAgentIds) ?? [];
    const batchesById = new Map<string, ExecutionBatch>(
      persistedBatches.map((batch) => {
        if (batch.status !== "running") return [batch.batchId, batch];
        const batchNodes = batch.agentIds
          .map((memberId) => nodesById.get(memberId))
          .filter((candidate): candidate is AgentNode => Boolean(candidate));
        if (batchNodes.length === 0) return [batch.batchId, batch];
        const anyRunning = batchNodes.some((candidate) => !candidate.archived && isAgentRunning(candidate.agent));
        if (anyRunning) return [batch.batchId, batch];
        const reconciledEnds = batchNodes
          .map((candidate) => turnFields(candidate, latestResultByAgent.get(candidate.id)).turnEndedAt)
          .filter((value): value is string => Boolean(value));
        const failedCount = batchNodes.filter(
          (candidate) =>
            effectiveNodeRuntimeStatus(candidate, {
              superseded: supersededErrorIds.has(candidate.id),
              ackAt,
            }) === "error",
        ).length;
        const canceledCount = batchNodes.filter(
          (candidate) => candidate.runtime?.lastTurnOutcome === "canceled",
        ).length;
        const completedCount = Math.max(0, batchNodes.length - failedCount - canceledCount);
        return [
          batch.batchId,
          {
            ...batch,
            status: "settled",
            endedAt: batch.endedAt ?? reconciledEnds.sort((a, b) => parseIsoMs(b) - parseIsoMs(a))[0] ?? null,
            completedCount: Math.max(batch.completedCount, completedCount),
            failedCount: Math.max(batch.failedCount, failedCount),
            canceledCount: Math.max(batch.canceledCount, canceledCount),
          },
        ];
      }),
    );
    const liveBatchMembers = new Map<string, AgentNode[]>();
    for (const candidate of [node, ...descendants.map(({ node: sub }) => sub)]) {
      const batchId = candidate.runtime?.batchId;
      if (!batchId || batchesById.has(batchId)) continue;
      const list = liveBatchMembers.get(batchId) ?? [];
      list.push(candidate);
      liveBatchMembers.set(batchId, list);
    }
    for (const [batchId, batchNodes] of liveBatchMembers) {
      const starts = batchNodes.map((candidate) => candidate.runtime?.turnStartedAt).filter((value): value is string => Boolean(value));
      const ends = batchNodes.map((candidate) => candidate.runtime?.turnEndedAt).filter((value): value is string => Boolean(value));
      const anyRunning = batchNodes.some((candidate) => !candidate.archived && isAgentRunning(candidate.agent));
      batchesById.set(batchId, {
        batchId,
        matterId,
        parentAgentId: batchNodes[0].effectiveParentId ?? node.id,
        waveIndex: batchesById.size + 1,
        agentIds: batchNodes.map((candidate) => candidate.id),
        status: anyRunning ? "running" : "settled",
        startedAt: starts.sort((a, b) => parseIsoMs(a) - parseIsoMs(b))[0] ?? null,
        endedAt: !anyRunning && ends.length === batchNodes.length ? ends.sort((a, b) => parseIsoMs(b) - parseIsoMs(a))[0] ?? null : null,
        wallDurationMs: null,
        completedCount: batchNodes.filter((candidate) => candidate.runtime?.lastTurnOutcome === "completed").length,
        failedCount: batchNodes.filter(
          (candidate) =>
            effectiveNodeRuntimeStatus(candidate, {
              superseded: supersededErrorIds.has(candidate.id),
              ackAt,
            }) === "error",
        ).length,
        canceledCount: batchNodes.filter((candidate) => candidate.runtime?.lastTurnOutcome === "canceled").length,
      });
    }
    const matterBatches: ExecutionBatch[] = [...batchesById.values()]
      .sort((left, right) => {
        const timeLeft = parseIsoMs(left.startedAt ?? left.endedAt);
        const timeRight = parseIsoMs(right.startedAt ?? right.endedAt);
        if (timeLeft !== timeRight) return timeLeft - timeRight;
        return left.batchId.localeCompare(right.batchId);
      })
      .map((batch, index) => ({ ...batch, waveIndex: index + 1 }));

    const waveByAgent = new Map<string, number>();
    for (const batch of matterBatches) {
      for (const memberId of batch.agentIds) {
        waveByAgent.set(memberId, batch.waveIndex);
      }
    }

    const executorNodes =
      !isMultiPeerGroup && descendants.length > 0 && node.role?.toLowerCase() !== "worker"
        ? descendants.map(({ node: sub }) => sub)
        : [node, ...descendants.map(({ node: sub }) => sub)];
    const executors = executorNodes.map((execNode) =>
      buildExecutorRecord(
        execNode,
        matterId,
        waveByAgent,
        latestResultByAgent,
        supersededErrorIds,
        activeErrorNodeIds,
        ackAt,
      ),
    );
    const acceptance = buildMatterAcceptanceSummary({
      executors,
      batches: matterBatches,
      results: matterResults,
      hasBlockingAttention: cardStatus === "waiting_user" || cardStatus === "error",
      archived: cardArchived,
      matterStatus: cardStatus,
      hasActivePrimary: groupNodes.some((candidate) => !candidate.archived && isAgentRunning(candidate.agent)),
    });

    const primaryAttention = attentions[0] ?? null;
    const priorAutoSummary = persisted?.autoSummary && node.agent.activeTurn && !node.runtime;
    const primaryHasLiveTurnError =
      activeErrorNodeIds.has(node.id) &&
      hasActiveRuntimeTurnFailure(node, ackAt) &&
      !isNodeSelfRecoveredFromError(node) &&
      !supersededErrorIds.has(node.id);
    const reportedSummary = primaryHasLiveTurnError
      ? nonEmptyString(node.runtime?.lastError)
      : priorAutoSummary ? null : nonEmptyString(persisted?.summary);
    const summary = reportedSummary
      ? { text: reportedSummary }
      : input.liveActivities?.get(node.id) ??
        (isPeerWorkerGroup
          ? groupNodes.map((candidate) => input.liveActivities?.get(candidate.id)).find(Boolean)
          : undefined) ?? defaultSummaryForCard(node, cardStatus, attentions, cardArchived);
    const sharedLabelTitle =
      nonEmptyString(node.labelTitle) ??
      groupNodes.map((candidate) => nonEmptyString(candidate.labelTitle)).find(Boolean) ??
      null;
    const cardTitle = nonEmptyString(persisted?.title) ?? sharedLabelTitle ?? node.title;
    const cardTitleMessage =
      nonEmptyString(persisted?.title) || sharedLabelTitle ? undefined : node.titleMessage;
    const hasUnsupersededHostLiveError = (candidate: AgentNode): boolean =>
      !candidate.archived &&
      !supersededErrorIds.has(candidate.id) &&
      !isNodeSelfRecoveredFromError(candidate) &&
      hasHostLiveError(candidate.agent);
    const hasActiveNodeLiveError = (candidate: AgentNode): boolean => {
      if (candidate.archived || supersededErrorIds.has(candidate.id)) return false;
      if (effectiveNodeRuntimeStatus(candidate, { ackAt }) !== "error") return false;
      return activeErrorNodeIds.has(candidate.id) || hasUnsupersededHostLiveError(candidate);
    };
    const hasLiveError =
      groupNodes.some(hasActiveNodeLiveError) ||
      descendants.some(({ node: sub }) => hasActiveNodeLiveError(sub));
    const resolveCardNodeStatus = (candidate: AgentNode): AgentRuntimeStatus => {
      const superseded = supersededErrorIds.has(candidate.id);
      const status = effectiveNodeRuntimeStatus(candidate, { superseded, ackAt });
      if (
        !candidate.archived &&
        status === "error" &&
        !activeErrorNodeIds.has(candidate.id) &&
        !hasUnsupersededHostLiveError(candidate)
      ) {
        return candidate.agent.status === "closed" ? "closed" : "idle";
      }
      return status;
    };
    const effectiveCardAgentStatus: AgentRuntimeStatus = (() => {
      if (!isPeerWorkerGroup) {
        return resolveCardNodeStatus(node);
      }
      const activePeers = groupNodes.filter((candidate) => !candidate.archived);
      const statusPool = activePeers.length > 0 ? activePeers : groupNodes;
      const peerStatuses = statusPool.map(resolveCardNodeStatus);
      if (peerStatuses.includes("running")) return "running";
      if (peerStatuses.includes("initializing")) return "initializing";
      if (peerStatuses.includes("error")) return "error";
      if (peerStatuses.includes("idle")) return "idle";
      return peerStatuses[0] ?? "closed";
    })();
    const hasUnread =
      !cardArchived &&
      cardStatus === "done" &&
      [...groupNodes, ...descendants.map(({ node: sub }) => sub)].some(
        (candidate) => !candidate.archived && candidate.agent.attentionReason === "finished",
      );
    const rawOwnTurn = turnFields(node, latestResultByAgent.get(node.id));
    const ownErrorCleared =
      supersededErrorIds.has(node.id) ||
      (!node.archived &&
        !activeErrorNodeIds.has(node.id) &&
        !hasUnsupersededHostLiveError(node) &&
        !isNodeSelfRecoveredFromError(node) &&
        rawOwnTurn.turnOutcome === "failed" &&
        effectiveNodeRuntimeStatus(node, { ackAt }) !== "error");
    const ownTurn =
      ownErrorCleared && rawOwnTurn.turnOutcome === "failed"
        ? { ...rawOwnTurn, turnOutcome: null }
        : rawOwnTurn;
    const visibleAttentions = cardArchived ? [] : attentions;
    const needsUserFlag = cardArchived ? false : cardStatus === "waiting_user" || cardStatus === "error";
    const attentionKind = deriveMatterAttentionKind({
      status: cardStatus,
      archived: cardArchived,
      needsUser: needsUserFlag,
      reportedStatus: persisted?.reportedStatus ?? null,
      attentions: visibleAttentions,
      hasUnread,
    });
    const executionState = deriveMatterExecutionState({
      status: cardStatus,
      archived: cardArchived,
      needsUser: needsUserFlag,
      reportedStatus: persisted?.reportedStatus ?? null,
      agentStatus: effectiveCardAgentStatus,
      hasRunningDescendant,
      hasLiveError,
      hasUnread,
      turnOutcome: ownTurn.turnOutcome,
      attentions: visibleAttentions,
    });

    const cardParentAgentId = node.effectiveParentId;
    const cardParentWorkspaceId = cardParentAgentId
      ? resolveKnownWorkspace(cardParentAgentId)
      : null;

    matters.push({
      matterId,
      agentId: node.id,
      leadAgentId: resolvedLeadAgentId,
      ...(isPeerWorkerGroup ? { isPeerWorkerGroup: true } : {}),
      parentAgentId: cardParentAgentId,
      parentWorkspaceId: cardParentWorkspaceId,
      rootAgentId: effectiveRootAgentId ?? node.rootHintId,
      workspaceId: cardWorkspace,
      title: cardTitle,
      titleMessage: cardTitleMessage,
      status: cardStatus,
      attentionKind,
      executionState,
      reportedStatus: persisted?.reportedStatus ?? null,
      stage: nonEmptyString(persisted?.stage),
      summary: summary.text,
      summaryMessage: summary.message,
      progress: persisted?.progress ?? null,
      needsUser: needsUserFlag,
      needsUserReason: cardArchived
        ? null
        : primaryAttention?.summary ?? nonEmptyString(persisted?.needsUserReason),
      needsUserReasonMessage: cardArchived ? undefined : primaryAttention?.summaryMessage,
      recommendation: cardArchived
        ? null
        : primaryAttention?.recommendation ?? nonEmptyString(persisted?.recommendation),
      recommendationMessage: cardArchived ? undefined : primaryAttention?.recommendationMessage,
      attentions: visibleAttentions,
      lastActivityAt,
      lastTurnStartedAt: node.agent.activeTurn?.startedAt ?? node.runtime?.turnStartedAt ?? null,
      ...ownTurn,
      batchMembers,
      executorIds: executors.map((executor) => executor.agentId),
      executors,
      batches: matterBatches,
      results: matterResults,
      acceptance,
      createdAt: node.agent.createdAt,
      statusChangedAt,
      completedAt,
      archivedAt: cardArchivedAt,
      agentStatus: effectiveCardAgentStatus,
      archived: cardArchived,
      paseoArchived,
      hidden: persisted?.hidden === true,
      hasLiveError,
      hasUnread,
      hasRunningDescendant,
      subagents,
    });
  }

  const sortedMatters = sortMatterCards(matters, prefs.sortMode, prefs.manualOrder);

  // 7. Compute unified summary counts via shared/matter-state.ts
  const summary: BoardSummary = summarizeBoardMatters(sortedMatters, prefs.hideDone);

  return {
    workspaceId,
    updatedAt: nowIso,
    viewMode: prefs.viewMode,
    selectedRootAgentId: prefs.selectedRootAgentId,
    effectiveRootAgentId,
    effectiveRootTitle: effectiveRoot?.title ?? null,
    effectiveRootTitleMessage: effectiveRoot?.titleMessage,
    hideDone: prefs.hideDone,
    sortMode: prefs.sortMode,
    manualOrder: [...prefs.manualOrder],
    rootCandidates,
    matters: sortedMatters,
    summary,
  };
}

/**
 * Pure gate for inline parent-chat completion cards:
 * suppresses premature green "已完成" cards when an L1 lead finishes an intermediate turn
 * while its L2 descendants / background work are still running or waiting on user approval.
 * Failed turns are never suppressed so errors always surface promptly.
 */
export function shouldSuppressCompletionCard(input: {
  agentId: string;
  outcomeKind: string;
  backgroundWorkCount?: number;
  needsUser?: boolean;
  workspaceAgents?: readonly PaseoAgent[];
}): boolean {
  if (input.outcomeKind !== "completed") return false;
  if ((input.backgroundWorkCount ?? 0) > 0) return true;
  if (input.needsUser) return true;

  return hasActiveDescendant(input.agentId, input.workspaceAgents ?? []);
}

function hasActiveDescendant(root: string, agents: readonly PaseoAgent[], finished?: ReadonlySet<string>) {
  const children = new Map<string, PaseoAgent[]>();
  for (const agent of agents) {
    if (isCompanionHelperAgent(agent)) continue;
    const parent = extractParentId(agent);
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(agent);
    children.set(parent, list);
  }
  const seen = new Set([root]);
  for (const id of seen) {
    for (const agent of children.get(id) ?? []) {
      if (seen.has(agent.id)) continue;
      seen.add(agent.id);
      if (finished?.has(agent.id) || agent.archivedAt || agent.status === "closed") continue;
      if (isAgentRunning(agent) || agent.attentionReason === "permission" || agent.pendingPermissions?.length) return true;
    }
  }
  return false;
}

/**
 * Checks whether the parent session still has any active child or deeper descendant
 * (running, initializing, waiting on permission, or owning active background work).
 * Used by Scheme A so intermediate completions stay inside the live bottom batch tree
 * instead of emitting fragmented timeline cards while siblings are still running.
 */
export function hasActiveSiblingSubagents(input: {
  parentAgentId: string;
  finishedAgentId: string;
  finishedIds?: ReadonlySet<string>;
  workspaceAgents?: readonly PaseoAgent[];
}): boolean {
  return hasActiveDescendant(input.parentAgentId, input.workspaceAgents ?? [],
    input.finishedIds ?? new Set([input.finishedAgentId]));
}
