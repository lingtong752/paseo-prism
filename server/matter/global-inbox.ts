import type {
  GlobalInboxItem,
  GlobalInboxSnapshot,
  GlobalWorkspaceSignal,
  MatterAttentionItem,
} from "../../shared/matter-contracts.ts";
import type { PaseoAgent } from "../paseo-types.ts";
import { buildWorkspaceBoardSnapshot, isCompanionHelperAgent } from "./board-engine.ts";
import { scopeAgentsFromList } from "./host-agent-cache.ts";
import type { MatterBoardStore } from "./store.ts";

export interface BuildGlobalInboxSnapshotInput {
  readonly allAgents: readonly PaseoAgent[];
  readonly store: MatterBoardStore;
  readonly revision: number;
  readonly nowIso?: string;
}

const MAX_GLOBAL_INBOX_ITEMS = 50;

const INBOX_KIND_PRIORITY: Readonly<Record<GlobalInboxItem["kind"], number>> = {
  approval: 0,
  error: 1,
  decision: 2,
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

export function buildGlobalInboxSnapshot(
  input: BuildGlobalInboxSnapshotInput,
): GlobalInboxSnapshot {
  const { allAgents, store, revision } = input;
  const nowIso = input.nowIso ?? new Date().toISOString();

  const visibleAgents = allAgents.filter((agent) => !isCompanionHelperAgent(agent));
  const agentsById = new Map<string, PaseoAgent>();
  const workspaceIds = new Set<string>();
  const liveWorkspaceSet = new Set<string>();
  const latestAgentActivityByWs = new Map<string, string>();

  for (const agent of visibleAgents) {
    agentsById.set(agent.id, agent);
    const wsId = nonEmptyString(agent.workspaceId);
    if (!wsId) continue;
    workspaceIds.add(wsId);
    if (!agent.archivedAt && agent.status !== "closed") {
      liveWorkspaceSet.add(wsId);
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
    }
  }

  const workspaces: GlobalWorkspaceSignal[] = [];
  const itemsById = new Map<string, GlobalInboxItem>();

  const sortedWorkspaceIds = [...workspaceIds].sort((left, right) => left.localeCompare(right));
  for (const workspaceId of sortedWorkspaceIds) {
    const scopedAgents = scopeAgentsFromList(visibleAgents, workspaceId);
    const snapshot = buildWorkspaceBoardSnapshot({
      workspaceId,
      agents: scopedAgents,
      store,
      focusedAgentId: null,
      allAgents: visibleAgents,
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

        const itemUpdatedAt =
          nonEmptyString(attention.timestamp) ?? nonEmptyString(card.lastActivityAt) ?? nowIso;
        const candidate: GlobalInboxItem = {
          itemId,
          kind,
          workspaceId: card.workspaceId,
          targetWorkspaceId,
          agentId: attention.agentId,
          matterId: nonEmptyString(card.matterId),
          matterTitle: card.title,
          agentTitle: attention.agentTitle || card.title,
          summary: attention.summary,
          detail,
          recommendation: attention.recommendation ?? null,
          permissionId,
          permissionLabel,
          updatedAt: itemUpdatedAt,
        };

        const existing = itemsById.get(itemId);
        if (!existing) {
          itemsById.set(itemId, candidate);
        } else {
          const existingNative = existing.workspaceId === existing.targetWorkspaceId;
          const candidateNative = candidate.workspaceId === candidate.targetWorkspaceId;
          if (
            (!existingNative && candidateNative) ||
            (existingNative === candidateNative &&
              parseIsoMs(candidate.updatedAt) > parseIsoMs(existing.updatedAt))
          ) {
            itemsById.set(itemId, candidate);
          }
        }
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
