import { MatterActionError } from "./action-error.ts";
import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import {
  legacySideChatSourceKey,
  reviewSourceKey,
  sideChatSourceKey,
} from "../../shared/contracts.ts";
import type {
  AgentRuntimeStatus,
  BoardSummary,
  MatterAttentionItem,
  MatterCard,
  MatterCardStatus,
  MatterGeneratedMessage,
  MatterSortMode,
  MatterSubagentItem,
  RootCandidate,
  WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts";
import type { LiveActivity } from "./activity-probe";
import type { MatterBoardStore, PersistedAgentRuntimeRecord, PersistedMatterRecord } from "./store";

const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
const MATTER_ROLE_LABEL = "matter.role";
const MATTER_TITLE_LABEL = "matter.title";
const MATTER_ROOT_AGENT_ID_LABEL = "matter.root_agent_id";
const MATTER_PARENT_LEAD_ID_LABEL = "matter.parent_lead_id";

interface AgentNode {
  agent: PaseoAgent;
  id: string;
  parentId: string | null;
  parentLeadHintId: string | null;
  effectiveParentId: string | null;
  rootHintId: string | null;
  role: string | null;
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
  persisted?: PersistedMatterRecord,
): Pick<AgentNode, "title" | "titleMessage"> {
  const labels = agent.labels ?? {};
  const title =
    nonEmptyString(persisted?.title) ??
    nonEmptyString(labels[MATTER_TITLE_LABEL]) ??
    nonEmptyString(agent.title);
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
  if (agent.status === "error" || agent.attentionReason === "error") return "error";
  return isAgentRunning(agent) && agent.status !== "initializing" ? "running" : normalizeStatus(agent.status);
}

export function assertMatterTarget(agent: PaseoAgent | null | undefined, workspaceId: string | null,
  agentId: string): asserts agent is PaseoAgent {
  if (!workspaceId?.trim() || !agentId.trim() || !agent || agent.id !== agentId ||
      agent.workspaceId !== workspaceId || isCompanionHelperAgent(agent)) {
    throw new MatterActionError({ issue: "sessionMissing" });
  }
}

export async function requireMatterTarget(paseo: PaseoApi, workspaceId: string | null, agentId: string) {
  if (!workspaceId?.trim() || !agentId.trim()) throw new MatterActionError({ issue: "sessionMissing" });
  const refreshed = await paseo.agents.ref(agentId).refresh().catch(() => null);
  const agent = refreshed?.agent;
  assertMatterTarget(agent, workspaceId, agentId);
  return agent;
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
): boolean {
  const completedMs = parseIsoMs(completedAtIso);
  const runningDescendants = descendants.filter(
    ({ node: sub }) => !sub.archived && isAgentRunning(sub.agent),
  );
  const selfRunning = isAgentRunning(node.agent);
  if (!selfRunning && runningDescendants.length === 0) {
    return false;
  }

  // Without a valid completion timestamp, fall back to checking active running state.
  if (completedMs <= 0) {
    return true;
  }

  if (selfRunning && hasNodeActivityAfter(node, completedMs)) {
    return true;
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
  descendants: Array<{ node: AgentNode; depth: number }>;
  persisted?: PersistedMatterRecord;
  attentions: MatterAttentionItem[];
  hasRunningDescendant: boolean;
}): MatterCardStatus {
  const { node, descendants, persisted, attentions, hasRunningDescendant } = input;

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
          isAgentRunning(node.agent) ||
          hasRunningDescendant
        ) {
          return "working";
        }
        return "review";
      case "done":
        // Only reopen a completed matter if a new turn or subagent started AFTER completedAt.
        // Clicking 「完结」 while the current closing turn is still finishing must stay "done".
        if (hasPostCompletionWork(node, descendants, persisted.completedAt ?? persisted.updatedAt)) {
          return "working";
        }
        return "done";
      case "working":
        if (node.archived || node.agent.status === "closed") {
          return "done";
        }
        return "working";
    }
  }

  if (node.archived || node.agent.status === "closed") {
    return "done";
  }

  if (
    isAgentRunning(node.agent) ||
    hasRunningDescendant ||
    (node.agent.waitingOn ?? 0) > 0
  ) {
    return "working";
  }

  if (persisted?.attentionAckAt || node.agent.attentionReason === "finished" ||
      node.runtime?.lastTurnOutcome === "completed") {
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
      const ia = orderIndex.get(a.agentId);
      const ib = orderIndex.get(b.agentId);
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

function turnFields({ agent, runtime }: AgentNode) {
  // buildAgentTree has already excluded a saved runtime for a different active turn.
  // Keep the hook timestamp throughout the turn so settlement uses the same origin.
  return {
    turnId: agent.activeTurn?.turnId ?? runtime?.turnId ?? null,
    turnStartedAt: runtime?.turnStartedAt ?? agent.activeTurn?.startedAt ?? null,
    turnEndedAt: agent.activeTurn ? null : runtime?.turnEndedAt ?? null,
    turnOutcome: agent.activeTurn ? null : runtime?.lastTurnOutcome ?? null,
    turnBatchId: runtime?.batchId ?? null,
  };
}

export function buildAgentTree(agents: readonly PaseoAgent[], store: MatterBoardStore) {
  // 1. Build base node map
  const nodesById = new Map<string, AgentNode>();
  for (const agent of agents) {
    const labels = agent.labels ?? {};
    const persisted = store.getMatter(agent.id);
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
      labelTitle,
      ...buildAgentTitle(agent, persisted),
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
  const childrenByParent = new Map<string, AgentNode[]>();
  const topLevelNodes: AgentNode[] = [];
  for (const node of nodesById.values()) {
    if (node.effectiveParentId) {
      const list = childrenByParent.get(node.effectiveParentId) ?? [];
      list.push(node);
      childrenByParent.set(node.effectiveParentId, list);
    } else {
      topLevelNodes.push(node);
    }
  }

  return { nodesById, childrenByParent, topLevelNodes };
}

export function buildWorkspaceBoardSnapshot(input: {
  workspaceId: string;
  agents: PaseoAgent[];
  store: MatterBoardStore;
  focusedAgentId?: string | null;
  liveActivities?: ReadonlyMap<string, LiveActivity>;
}): WorkspaceBoardSnapshot {
  const { workspaceId, agents, store, focusedAgentId } = input;
  const prefs = store.getWorkspacePrefs(workspaceId);
  const nowIso = new Date().toISOString();

  const { nodesById, childrenByParent, topLevelNodes: roots } = buildAgentTree(scopeBoardAgents(agents, workspaceId), store);
  const topLevelNodes = roots.filter(node => node.agent.workspaceId === workspaceId);
  const eligibleRoots = new Set<string>();
  const isArchived = (node: AgentNode) => resolveNodeArchiveState(node, store.getMatter(node.id)).cardArchived;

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

  // 6. Build MatterCards with recursive L2+ aggregation & upward attention bubbling
  const matters: MatterCard[] = [];

  for (const node of matterNodes) {
    const persisted = store.getMatter(node.id);
    const ackAt = persisted?.attentionAckAt ?? null;
    const descendants = collectDescendants(node.id, childrenByParent);

    // Resolve archive state (Wave 6 Paseo native archive linkage):
    // 1) If the underlying Paseo agent is natively archived (`node.archived === true`), the card MUST
    //    always be treated as archived so Paseo-side native archives reverse-sync immediately even if
    //    the matter was previously updated or unarchived in board store.
    // 2) If the agent is no longer natively archived and is actively running/initializing or has
    //    activity newer than `persisted.archivedAt`, auto-heal out of `persisted.archived` so native
    //    unarchive immediately restores visibility & attentions.
    // 3) Legacy board-only archived records (`persisted.archived === true` while `!node.archived`) remain
    //    archived for backward compatibility and are tagged with `paseoArchived: false`.
    const { paseoArchived, cardArchived } = resolveNodeArchiveState(node, persisted);
    let cardArchivedAt: string | null = null;
    if (paseoArchived) {
      cardArchivedAt =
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
    attentions.push(...collectPendingPermissions(node, false));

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

    // 6d. Own error
    const ownError = collectNodeError(node, false, ackAt);
    if (ownError) attentions.push(ownError);

    // 6e. Descendant L2+ errors bubble up!
    for (const { node: sub } of descendants) {
      const subError = collectNodeError(sub, true, ackAt);
      if (subError) attentions.push(subError);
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
    const observedTiming = cardWorkspace !== workspaceId
      ? { statusChangedAt: persisted?.statusChangedAt ?? initialChangedAt, completedAt: fallbackCompletedAt }
      : store.syncObservedCardStatus(node.id, workspaceId, cardStatus, initialChangedAt, fallbackCompletedAt);
    const statusChangedAt = observedTiming.statusChangedAt;
    const completedAt = cardArchived
      ? nonEmptyString(persisted?.completedAt) ??
        nonEmptyString(observedTiming.completedAt) ??
        nonEmptyString(persisted?.updatedAt) ??
        cardArchivedAt
      : cardStatus === "done"
        ? observedTiming.completedAt
        : null;

    const members = descendants
      .map(({ node: sub, depth }) => {
        const subPerms = collectPendingPermissions(sub, true);
        const subErr =
          (sub.runtime?.lastTurnOutcome === "failed" ? nonEmptyString(sub.runtime.lastError) : null) ??
          nonEmptyString(sub.agent.lastError);
        const status = sub.runtime?.lastTurnOutcome === "failed" ? "error" : runtimeStatus(sub.agent);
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
            lastActivityAt: sub.lastActivityAt,
            archived: sub.archived,
            provider: sub.agent.provider,
            model: sub.agent.model ?? null,
            modeId: sub.agent.currentModeId ?? null,
            ...turnFields(sub),
          } satisfies MatterSubagentItem,
        };
      })
      .sort((a, b) => {
        const aRank =
          a.item.pendingPermissionCount > 0
            ? 0
            : a.item.status === "initializing"
              ? 1
              : a.item.status === "running"
                ? 2
                : 3;
        const bRank =
          b.item.pendingPermissionCount > 0
            ? 0
            : b.item.status === "initializing"
              ? 1
              : b.item.status === "running"
                ? 2
                : 3;
        if (aRank !== bRank) return aRank - bRank;
        const createdDiff = parseIsoMs(b.createdAt) - parseIsoMs(a.createdAt);
        if (createdDiff !== 0) return createdDiff;
        return a.item.agentId.localeCompare(b.item.agentId);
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
    const batchMembers = members.filter((item) => activeIds.has(item.agentId) || errorIds.has(item.agentId) ||
      (latestBatch && nodesById.get(item.agentId)?.runtime?.batchId === latestBatch));

    const primaryAttention = attentions[0] ?? null;
    const priorAutoSummary = persisted?.autoSummary && node.agent.activeTurn && !node.runtime;
    const reportedSummary = node.runtime?.lastTurnOutcome === "failed"
      ? nonEmptyString(node.runtime.lastError)
      : priorAutoSummary ? null : nonEmptyString(persisted?.summary);
    const summary = reportedSummary
      ? { text: reportedSummary }
      : input.liveActivities?.get(node.id) ?? defaultSummaryForCard(node, cardStatus, attentions, cardArchived);

    matters.push({
      matterId: node.id,
      agentId: node.id,
      parentAgentId: node.effectiveParentId,
      rootAgentId: effectiveRootAgentId ?? node.rootHintId,
      workspaceId: cardWorkspace,
      title: node.title,
      titleMessage: node.titleMessage,
      status: cardStatus,
      reportedStatus: persisted?.reportedStatus ?? null,
      stage: nonEmptyString(persisted?.stage),
      summary: summary.text,
      summaryMessage: summary.message,
      progress: persisted?.progress ?? null,
      needsUser: cardArchived ? false : cardStatus === "waiting_user" || cardStatus === "error",
      needsUserReason: cardArchived
        ? null
        : primaryAttention?.summary ?? nonEmptyString(persisted?.needsUserReason),
      needsUserReasonMessage: cardArchived ? undefined : primaryAttention?.summaryMessage,
      recommendation: cardArchived
        ? null
        : primaryAttention?.recommendation ?? nonEmptyString(persisted?.recommendation),
      recommendationMessage: cardArchived ? undefined : primaryAttention?.recommendationMessage,
      attentions: cardArchived ? [] : attentions,
      lastActivityAt,
      lastTurnStartedAt: node.agent.activeTurn?.startedAt ?? node.runtime?.turnStartedAt ?? null,
      ...turnFields(node),
      batchMembers,
      createdAt: node.agent.createdAt,
      statusChangedAt,
      completedAt,
      archivedAt: cardArchivedAt,
      agentStatus: runtimeStatus(node.agent),
      archived: cardArchived,
      paseoArchived,
      hidden: persisted?.hidden === true,
      hasLiveError: runtimeStatus(node.agent) === "error" ||
        descendants.some(({ node: sub }) => !sub.archived && runtimeStatus(sub.agent) === "error"),
      hasRunningDescendant,
      subagents,
    });
  }

  const sortedMatters = sortMatterCards(matters, prefs.sortMode, prefs.manualOrder);

  // 7. Compute summary counts
  let waitingUserCount = 0;
  let errorCount = 0;
  let workingCount = 0;
  let reviewCount = 0;
  let doneCount = 0;
  let archivedCount = 0;
  let hiddenDoneCount = 0;
  let visibleCount = 0;

  for (const card of sortedMatters) {
    if (card.archived) {
      archivedCount += 1;
      continue;
    }

    const isHiddenCard = card.hidden || (prefs.hideDone && card.status === "done");
    if (card.status === "done" && isHiddenCard) {
      hiddenDoneCount += 1;
    }
    if (card.hidden && card.status !== "done") {
      hiddenDoneCount += 1;
    }
    if (!isHiddenCard) {
      visibleCount += 1;
      switch (card.status) {
        case "waiting_user":
          waitingUserCount += 1;
          break;
        case "error":
          errorCount += 1;
          break;
        case "working":
          workingCount += 1;
          break;
        case "review":
          reviewCount += 1;
          break;
        case "done":
          doneCount += 1;
          break;
      }
    }
  }

  const summary: BoardSummary = {
    totalCount: sortedMatters.length,
    visibleCount,
    waitingUserCount,
    errorCount,
    workingCount,
    reviewCount,
    doneCount,
    archivedCount,
    hiddenDoneCount,
    attentionCount: waitingUserCount + errorCount,
  };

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
