import type {
  GlobalInboxItem,
  GlobalInboxSnapshot,
  GlobalWorkspaceSignal,
  MatterAttentionItem,
  MatterCard,
} from "../../shared/matter-contracts.ts";
import {
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROOT_AGENT_ID_LABEL,
  mergeTimedDeliverableEvidence,
  type DeliveryResult,
} from "../../shared/matter-domain.ts";
import type { PaseoAgent } from "../paseo-types.ts";
import {
  buildWorkspaceBoardSnapshot,
  extractParentId,
  isCompanionHelperAgent,
} from "./board-engine.ts";
import type { HostAgentDirectoryCache } from "./host-agent-cache.ts";
import type { MatterBoardStore } from "./store.ts";

export interface BuildGlobalInboxSnapshotInput {
  readonly allAgents: readonly PaseoAgent[];
  readonly store: MatterBoardStore;
  readonly revision: number;
  readonly nowIso?: string;
  readonly hostCache?: HostAgentDirectoryCache;
}

const MAX_GLOBAL_INBOX_ITEMS = 50;

const INBOX_KIND_PRIORITY: Readonly<Record<GlobalInboxItem["kind"], number>> = {
  approval: 0,
  error: 1,
  decision: 2,
  review: 3,
};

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

function mapAttentionKind(source: MatterAttentionItem["source"]): GlobalInboxItem["kind"] {
  if (source === "permission" || source === "subagent_permission") return "approval";
  if (source === "error" || source === "subagent_error") return "error";
  return "decision";
}

function workspaceUrgencyRank(signal: GlobalWorkspaceSignal): number {
  if (signal.approvalCount > 0) return 0;
  if (signal.errorCount > 0) return 1;
  if (signal.decisionCount > 0 || signal.attentionCount > 0) return 2;
  if (signal.workingCount > 0) return 3;
  if (signal.reviewCount > 0) return 4;
  return 5;
}

function upsertInboxItem(itemsById: Map<string, GlobalInboxItem>, candidate: GlobalInboxItem): void {
  const existing = itemsById.get(candidate.itemId);
  if (!existing) {
    itemsById.set(candidate.itemId, candidate);
    return;
  }
  const existingNative = existing.workspaceId === existing.targetWorkspaceId;
  const candidateNative = candidate.workspaceId === candidate.targetWorkspaceId;
  if (
    (!existingNative && candidateNative) ||
    (existingNative === candidateNative &&
      parseIsoMs(candidate.updatedAt) > parseIsoMs(existing.updatedAt))
  ) {
    itemsById.set(candidate.itemId, candidate);
  }
}

function summarizeCardReviewEvidence(card: MatterCard): {
  readonly verificationStatus: GlobalInboxItem["verificationStatus"];
  readonly changedFileCount: number;
  readonly testSummary: string | null;
  readonly latestResult: DeliveryResult | null;
} {
  const results = Array.isArray(card.results) ? card.results : [];
  if (results.length === 0) {
    return {
      verificationStatus: "unverified",
      changedFileCount: 0,
      testSummary: null,
      latestResult: null,
    };
  }
  let latestOverall: DeliveryResult | null = null;
  for (const result of results) {
    if (!latestOverall || parseIsoMs(result.finishedAt) >= parseIsoMs(latestOverall.finishedAt)) {
      latestOverall = result;
    }
  }
  const merged = mergeTimedDeliverableEvidence(results);
  return {
    verificationStatus: merged.verificationStatus,
    changedFileCount: merged.changedFiles.length,
    testSummary: merged.testSummary,
    latestResult: latestOverall,
  };
}

export function buildGlobalInboxSnapshot(
  input: BuildGlobalInboxSnapshotInput,
): GlobalInboxSnapshot {
  const { allAgents, store, revision, hostCache } = input;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const visibleAgents = allAgents.filter((agent) => !isCompanionHelperAgent(agent));
  const useHostCache =
    Boolean(hostCache?.isLiveSubscribed()) &&
    hostCache!.getStats().size === visibleAgents.length &&
    visibleAgents.every((agent) => hostCache!.getAgent(agent.id) === agent);
  const agentsById = new Map<string, PaseoAgent>();
  const candidateWorkspaceIds = new Set<string>();
  const liveWorkspaceSet = new Set<string>();
  const latestAgentActivityByWs = new Map<string, string>();
  const localAgentsByWs = useHostCache ? null : new Map<string, PaseoAgent[]>();
  const childrenByParent = useHostCache ? null : new Map<string, PaseoAgent[]>();

  for (const agent of visibleAgents) {
    agentsById.set(agent.id, agent);
    const wsId = nonEmptyString(agent.workspaceId);
    if (!wsId) continue;
    if (localAgentsByWs) {
      const list = localAgentsByWs.get(wsId) ?? [];
      list.push(agent);
      localAgentsByWs.set(wsId, list);
    }
    if (childrenByParent) {
      const parentId = extractParentId(agent);
      if (parentId) {
        const children = childrenByParent.get(parentId) ?? [];
        children.push(agent);
        childrenByParent.set(parentId, children);
      }
    }
    if (!agent.archivedAt && agent.status !== "closed") {
      liveWorkspaceSet.add(wsId);
      candidateWorkspaceIds.add(wsId);
      const candidateTs =
        nonEmptyString(agent.attentionTimestamp) ??
        nonEmptyString(agent.updatedAt) ??
        nonEmptyString(agent.createdAt);
      if (candidateTs) {
        const prevTs = latestAgentActivityByWs.get(wsId);
        if (!prevTs || parseIsoMs(candidateTs) > parseIsoMs(prevTs)) {
          latestAgentActivityByWs.set(wsId, candidateTs);
        }
      }
    } else if (!agent.archivedAt) {
      candidateWorkspaceIds.add(wsId);
    } else {
      const persisted = store.getMatter(agent.id);
      if (
        persisted &&
        !persisted.archived &&
        !persisted.hidden &&
        (persisted.needsUser ||
          persisted.reportedStatus === "review" ||
          persisted.reportedStatus === "waiting_user" ||
          persisted.reportedStatus === "blocked")
      ) {
        candidateWorkspaceIds.add(wsId);
      }
    }
  }

  const addAncestorWorkspaces = (startAgent: PaseoAgent): void => {
    const visited = new Set<string>([startAgent.id]);
    const queue: string[] = [];
    const enqueueHints = (
      agentLike: PaseoAgent | undefined,
      metaLabels?: Readonly<Record<string, string>>,
    ): void => {
      const hints = [
        agentLike ? extractParentId(agentLike) : null,
        nonEmptyString(agentLike?.labels?.[MATTER_PARENT_LEAD_ID_LABEL]),
        nonEmptyString(agentLike?.labels?.[MATTER_ROOT_AGENT_ID_LABEL]),
        nonEmptyString(metaLabels?.[MATTER_PARENT_LEAD_ID_LABEL]),
        nonEmptyString(metaLabels?.[MATTER_ROOT_AGENT_ID_LABEL]),
      ];
      for (const parentId of hints) {
        if (parentId && !visited.has(parentId)) {
          visited.add(parentId);
          queue.push(parentId);
        }
      }
    };

    const startMeta = store.getAgentSessionMeta(startAgent.id);
    enqueueHints(startAgent, startMeta?.labels);

    while (queue.length > 0) {
      const ancestorId = queue.shift()!;
      const ancestorAgent = agentsById.get(ancestorId);
      const ancestorMeta = store.getAgentSessionMeta(ancestorId);
      const ancestorWsId =
        nonEmptyString(ancestorAgent?.workspaceId) ??
        nonEmptyString(ancestorMeta?.workspaceId);
      if (ancestorWsId) {
        candidateWorkspaceIds.add(ancestorWsId);
      }
      if (ancestorAgent || ancestorMeta) {
        enqueueHints(ancestorAgent, ancestorMeta?.labels);
      }
    }
  };

  for (const agent of visibleAgents) {
    if (!agent.archivedAt) {
      addAncestorWorkspaces(agent);
    }
  }

  const resolveScopedAgents = (workspaceId: string): PaseoAgent[] => {
    if (useHostCache && hostCache) {
      return hostCache
        .getScopedBoardAgents(workspaceId)
        .filter((agent) => !isCompanionHelperAgent(agent));
    }
    const local = localAgentsByWs?.get(workspaceId) ?? [];
    if (local.length === 0) return [];
    const scoped = new Map<string, PaseoAgent>();
    for (const agent of local) {
      scoped.set(agent.id, agent);
    }
    for (const id of scoped.keys()) {
      for (const child of childrenByParent?.get(id) ?? []) {
        if (!scoped.has(child.id)) {
          scoped.set(child.id, child);
        }
      }
    }
    return [...scoped.values()];
  };

  const workspaces: GlobalWorkspaceSignal[] = [];
  const itemsById = new Map<string, GlobalInboxItem>();

  const sortedWorkspaceIds = [...candidateWorkspaceIds].sort((left, right) =>
    left.localeCompare(right),
  );
  for (const workspaceId of sortedWorkspaceIds) {
    const scopedAgents = resolveScopedAgents(workspaceId);
    const snapshot = buildWorkspaceBoardSnapshot({
      workspaceId,
      agents: scopedAgents,
      store,
      focusedAgentId: null,
      allAgents: visibleAgents,
      ...(useHostCache && hostCache ? { hostCache } : {}),
      readOnly: true,
    });

    const hasActiveSignal =
      liveWorkspaceSet.has(workspaceId) ||
      snapshot.summary.visibleCount > 0 ||
      snapshot.summary.attentionCount > 0 ||
      snapshot.summary.workingCount > 0 ||
      snapshot.summary.reviewCount > 0;
    if (!hasActiveSignal) continue;

    let workspaceUpdatedAt = latestAgentActivityByWs.get(workspaceId) ?? nowIso;
    let workspaceUpdatedMs = parseIsoMs(workspaceUpdatedAt);

    for (const card of snapshot.matters) {
      if (card.archived || card.hidden) continue;
      const cardMs = parseIsoMs(card.lastActivityAt);
      if (cardMs > workspaceUpdatedMs) {
        workspaceUpdatedMs = cardMs;
        workspaceUpdatedAt = card.lastActivityAt;
      }

      for (const attention of card.attentions) {
        const kind = mapAttentionKind(attention.source);
        const targetAgent = agentsById.get(attention.agentId);
        const targetWorkspaceId =
          nonEmptyString(attention.workspaceId) ??
          nonEmptyString(targetAgent?.workspaceId) ??
          card.workspaceId;

        let permissionId: string | null = null;
        let permissionLabel: string | null = null;
        let detail = attention.detail ?? null;

        if (kind === "approval") {
          const pendingPermissions = Array.isArray(targetAgent?.pendingPermissions)
            ? targetAgent.pendingPermissions
            : [];
          const matchedPerm = attention.permissionId
            ? pendingPermissions.find((req) => req.id === attention.permissionId)
            : pendingPermissions[0];
          permissionId = nonEmptyString(attention.permissionId) ?? nonEmptyString(matchedPerm?.id);
          const messageLabel =
            typeof attention.summaryMessage?.values?.label === "string"
              ? nonEmptyString(attention.summaryMessage.values.label)
              : null;
          permissionLabel =
            nonEmptyString(matchedPerm?.title) ??
            nonEmptyString(matchedPerm?.name) ??
            messageLabel;
          detail = detail ?? nonEmptyString(matchedPerm?.description);
        }

        const itemId =
          kind === "approval"
            ? `approval:${attention.agentId}:${permissionId ?? card.matterId}`
            : kind === "error"
              ? `error:${attention.agentId}`
              : `decision:${card.matterId || attention.agentId}`;

        const cardParentAgentId = nonEmptyString(card.parentAgentId);
        const routeDecisionToParent =
          kind === "decision" && Boolean(card.isPeerWorkerGroup) && Boolean(cardParentAgentId);
        const parentAgent = routeDecisionToParent ? agentsById.get(cardParentAgentId!) : undefined;
        const parentMeta =
          routeDecisionToParent && !parentAgent
            ? store.getAgentSessionMeta(cardParentAgentId!)
            : undefined;
        const effectiveAgentId = routeDecisionToParent ? cardParentAgentId! : attention.agentId;
        const effectiveTargetWorkspaceId = routeDecisionToParent
          ? (nonEmptyString(card.parentWorkspaceId) ??
              nonEmptyString(parentAgent?.workspaceId) ??
              nonEmptyString(parentMeta?.workspaceId) ??
              card.workspaceId)
          : targetWorkspaceId;

        const itemUpdatedAt =
          nonEmptyString(attention.timestamp) ?? nonEmptyString(card.lastActivityAt) ?? nowIso;
        const candidate: GlobalInboxItem = {
          itemId,
          kind,
          workspaceId: card.workspaceId,
          targetWorkspaceId: effectiveTargetWorkspaceId,
          agentId: effectiveAgentId,
          matterId: nonEmptyString(card.matterId),
          matterTitle: card.title,
          agentTitle: routeDecisionToParent
            ? nonEmptyString(parentAgent?.title) ?? (attention.agentTitle || card.title)
            : attention.agentTitle || card.title,
          summary: attention.summary,
          detail,
          recommendation: attention.recommendation ?? null,
          permissionId,
          permissionLabel,
          ...(kind === "decision"
            ? {
                isPeerWorkerGroup: Boolean(card.isPeerWorkerGroup),
                parentAgentId: cardParentAgentId,
              }
            : {}),
          updatedAt: itemUpdatedAt,
        };

        upsertInboxItem(itemsById, candidate);
      }

      if (card.status === "review") {
        const targetAgent = agentsById.get(card.agentId);
        const targetWorkspaceId = nonEmptyString(targetAgent?.workspaceId) ?? card.workspaceId;
        const reviewEvidence = summarizeCardReviewEvidence(card);
        const reviewSummary =
          nonEmptyString(card.summary) ??
          nonEmptyString(reviewEvidence.latestResult?.headline) ??
          card.title;
        const reviewItem: GlobalInboxItem = {
          itemId: `review:${card.matterId || card.agentId}`,
          kind: "review",
          workspaceId: card.workspaceId,
          targetWorkspaceId,
          agentId: card.agentId,
          matterId: nonEmptyString(card.matterId),
          matterTitle: card.title,
          agentTitle: card.title,
          summary: reviewSummary,
          detail: nonEmptyString(reviewEvidence.latestResult?.excerpt) ?? null,
          recommendation: nonEmptyString(card.recommendation),
          permissionId: null,
          permissionLabel: null,
          resolutionToken: card.resolutionToken ?? store.resolutionToken(card),
          verificationStatus: reviewEvidence.verificationStatus,
          changedFileCount: reviewEvidence.changedFileCount,
          testSummary: reviewEvidence.testSummary,
          isPeerWorkerGroup: Boolean(card.isPeerWorkerGroup),
          updatedAt: nonEmptyString(card.lastActivityAt) ?? nowIso,
        };
        upsertInboxItem(itemsById, reviewItem);
      }
    }

    const topMatter = snapshot.matters.find(
      (item) =>
        !item.hidden &&
        !item.archived &&
        (item.status === "waiting_user" || item.status === "error"),
    );

    workspaces.push({
      workspaceId,
      attentionCount: snapshot.summary.attentionCount,
      approvalCount: snapshot.summary.approvalCount ?? 0,
      decisionCount: snapshot.summary.decisionCount ?? 0,
      errorCount: snapshot.summary.errorCount,
      workingCount: snapshot.summary.workingCount,
      reviewCount: snapshot.summary.reviewCount,
      unreadCount: snapshot.summary.unreadCount ?? 0,
      topReason: topMatter?.needsUserReason ?? null,
      topMatterTitle: topMatter?.title ?? null,
      updatedAt: workspaceUpdatedAt,
    });
  }

  workspaces.sort((left, right) => {
    const rankDiff = workspaceUrgencyRank(left) - workspaceUrgencyRank(right);
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = parseIsoMs(right.updatedAt) - parseIsoMs(left.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return left.workspaceId.localeCompare(right.workspaceId);
  });

  const items = [...itemsById.values()]
    .sort((left, right) => {
      const kindDiff = INBOX_KIND_PRIORITY[left.kind] - INBOX_KIND_PRIORITY[right.kind];
      if (kindDiff !== 0) return kindDiff;
      const timeDiff = parseIsoMs(right.updatedAt) - parseIsoMs(left.updatedAt);
      if (timeDiff !== 0) return timeDiff;
      return left.itemId.localeCompare(right.itemId);
    })
    .slice(0, MAX_GLOBAL_INBOX_ITEMS);

  return {
    updatedAt: nowIso,
    revision,
    workspaces,
    items,
  };
}
