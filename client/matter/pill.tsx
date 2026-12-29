import { useEffect, useMemo } from "react";
import {
  useAgent,
  useAgents,
  useTranslation,
  type PluginClientContext,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import { MATTER_PANEL_ID, type WorkspaceBoardSnapshot } from "../../shared/matter-contracts";
import { deriveMatterAttentionKind } from "../../shared/matter-state";
import { isNativeSubagent, isReviewAgent, sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
import { acquireHideNativeSubagentPillOnWeb } from "../pill-harmony";
import { areCompanionPreferencesReady, useCompanionPreferences } from "../settings";
import { useSidebarDisplayPrefs } from "../status/display-prefs";
import { classifyAgentLiveStatus, type LiveStatusKey } from "../status/model";
import { StatusComposerPill } from "../status/status-pill";
import { useSharedWorkspaceBoard } from "./board-store";
import { recordSurfaceHostId } from "./global-inbox-store";
import { matterMessages } from "./messages";
import { formatMatterPillPresentation } from "./model";
import { attachLegacyCompanionTabHealer, healLegacyCompanionTabs } from "./open-agent";

type BoardPillSignal = "idle" | "unread" | "review" | "running" | "error" | "decision" | "permission";
type PillAgentSnapshot = Parameters<NonNullable<NonNullable<Parameters<typeof useAgents>[0]>["where"]>>[0];

function cardPillSignal(card: WorkspaceBoardSnapshot["matters"][number]): BoardPillSignal {
  if (card.archived) return "idle";
  const attentionKind = card.attentionKind ?? deriveMatterAttentionKind(card);
  if (attentionKind === "approval") return "permission";
  if (attentionKind === "decision") return "decision";
  if (card.status === "error") return "error";
  if (card.status === "working" || card.hasRunningDescendant) return "running";
  if (attentionKind === "review") return "review";
  if (attentionKind === "unread") return "unread";
  return "idle";
}

type PillGroupKey = LiveStatusKey | "error_stale_reason";

function countBoardAgents(
  snapshot: WorkspaceBoardSnapshot | null,
  groups: readonly { key: string; items: readonly { id: string }[] }[],
) {
  const rank: Record<BoardPillSignal, number> = {
    idle: 0,
    unread: 1,
    review: 2,
    running: 3,
    error: 4,
    decision: 5,
    permission: 6,
  };
  const signals = new Map<string, BoardPillSignal>();
  const excluded = new Set<string>();
  const agentToCardKey = new Map<string, string>();
  const activeErrorIds = new Set<string>();
  const supersededErrorIds = new Set<string>();
  const selfRecoveredIds = new Set<string>();
  for (const card of snapshot?.matters ?? []) {
    const cardKey = card.matterId || card.agentId;
    agentToCardKey.set(card.agentId, cardKey);
    for (const executorId of card.executorIds ?? []) {
      agentToCardKey.set(executorId, cardKey);
    }
    for (const item of card.attentions ?? []) {
      if (item.source === "error" || item.source === "subagent_error") {
        activeErrorIds.add(item.agentId);
      }
    }
    if (
      card.agentStatus !== "error" &&
      (card.turnOutcome === "completed" || card.turnOutcome === "canceled")
    ) {
      selfRecoveredIds.add(card.agentId);
    }
    for (const exec of card.executors ?? []) {
      if (exec.errorSuperseded) {
        supersededErrorIds.add(exec.agentId);
      } else if (
        exec.runtimeStatus !== "error" &&
        exec.executionState !== "error" &&
        !exec.lastError &&
        (exec.currentTurn?.outcome === "completed" || exec.currentTurn?.outcome === "canceled")
      ) {
        selfRecoveredIds.add(exec.agentId);
      }
    }
    for (const member of [...(card.batchMembers ?? []), ...(card.subagents ?? [])]) {
      if (member.errorSuperseded) {
        supersededErrorIds.add(member.agentId);
      } else if (
        member.status !== "error" &&
        !member.lastError &&
        (member.turnOutcome === "completed" || member.turnOutcome === "canceled")
      ) {
        selfRecoveredIds.add(member.agentId);
      }
    }
    if (card.archived || card.hidden || (snapshot?.hideDone && card.status === "done")) {
      excluded.add(cardKey);
      excluded.add(card.agentId);
    } else {
      signals.set(cardKey, cardPillSignal(card));
    }
  }
  for (const group of groups) {
    const rawKey = group.key as PillGroupKey;
    const isStaleErrorReason = rawKey === "error_stale_reason";
    const tone: LiveStatusKey = isStaleErrorReason ? "error" : rawKey;
    for (const { id } of group.items) {
      const cardKey = agentToCardKey.get(id) ?? id;
      if (excluded.has(id) || excluded.has(cardKey)) continue;
      const prior = signals.get(cardKey);
      if (tone === "error" && !activeErrorIds.has(id)) {
        if (supersededErrorIds.has(id)) continue;
        if (isStaleErrorReason && selfRecoveredIds.has(id)) continue;
      }
      if (!prior || rank[tone] > rank[prior]) signals.set(cardKey, tone);
    }
  }
  const counts = {
    permission: 0,
    decision: 0,
    error: 0,
    running: 0,
    review: 0,
    unread: 0,
    total: signals.size,
  };
  for (const signal of signals.values()) if (signal !== "idle") counts[signal]++;
  return counts;
}

function ActiveMatterBoardPill({
  client,
  agentId,
  workspaceId,
  host,
  theme,
  layout,
}: PluginComposerPillItemProps & { client: PluginClientContext }) {
  const displayPrefs = useSidebarDisplayPrefs();
  const { t } = useTranslation(matterMessages);
  const { snapshot, driver } = useSharedWorkspaceBoard(workspaceId, agentId, host.id);

  // The board already rolls grandchildren up to their L1. Only overlay the
  // corresponding direct children, or known top-level cards in the all view.
  const rootId = snapshot ? snapshot.effectiveRootAgentId : agentId;
  const topLevel = useMemo(
    () => new Set(snapshot?.matters.map(card => card.agentId)),
    [snapshot?.matters],
  );
  const hosts = useMemo(() => [host.id], [host.id]);
  const where = useMemo(() => {
    return (candidate: PillAgentSnapshot) => {
      if (candidate.background || candidate.status === "closed" ||
          sideChatSource(candidate) || isReviewAgent(candidate)) return false;
      if (!rootId) return topLevel.has(candidate.id);
      if (candidate.parentAgent && candidate.parentAgent.hostId !== host.id) return false;
      const parent = candidate.parentAgent?.id ?? candidate.parentAgentId ??
        candidate.labels["paseo.parent-agent-id"] ?? candidate.labels["matter.parent_lead_id"];
      return parent === rootId && candidate.id !== rootId;
    };
  }, [host.id, rootId, topLevel]);
  const groupBy = useMemo(
    () => (candidate: PillAgentSnapshot): PillGroupKey => {
      const live = classifyAgentLiveStatus(candidate);
      if (live === "error" && candidate.status !== "error" && candidate.attentionReason === "error") {
        return "error_stale_reason";
      }
      return live;
    },
    [],
  );
  const liveGroups = useAgents({ hosts, where, groupBy });
  const counts = useMemo(() => countBoardAgents(snapshot, liveGroups), [snapshot, liveGroups]);
  const compact = layout.platform !== "web";
  const presentation = useMemo(
    () => formatMatterPillPresentation(null, counts, { compact }, t),
    [counts, compact, t],
  );

  const handleOpenBoard = useMemo(
    () => () => {
      const wsLayout = client.workspaceLayout(workspaceId);
      wsLayout.open({ panelId: MATTER_PANEL_ID }, { placement: { type: "explorer" } });
      wsLayout.explorer.show();
      if (typeof healLegacyCompanionTabs === "function") {
        healLegacyCompanionTabs(wsLayout, { enableMatterBoard: true, matterPanelId: MATTER_PANEL_ID });
      }
    },
    [client, workspaceId],
  );

  return (
    <>
      {driver}
      <StatusComposerPill
        icon={companionIcons.kanban}
        label={presentation.label}
        title={t("pillHint")}
        status={presentation.tone}
        effectMode={displayPrefs.runningEffect}
        platform={layout.platform}
        theme={theme}
        lenPct={52}
        durSec={2.8}
        onPress={handleOpenBoard}
      />
    </>
  );
}

export function createMatterBoardComposerPill(client: PluginClientContext) {
  return function MatterBoardComposerPill(props: PluginComposerPillItemProps) {
    const preferences = useCompanionPreferences();
    const preferencesReady =
      typeof areCompanionPreferencesReady === "function" ? areCompanionPreferencesReady() : true;
    const role = useAgent(props.agentId, (agent) => ({
      hidden: Boolean(sideChatSource(agent)) || isReviewAgent(agent) || isNativeSubagent(agent),
    }));

    const showBoardPill = preferences.enableMatterBoard && Boolean(role && !role.hidden);

    useEffect(() => {
      if (props.host?.id && typeof recordSurfaceHostId === "function") {
        recordSurfaceHostId(props.host.id);
      }
    }, [props.host?.id]);

    useEffect(() => {
      if (
        !props.workspaceId ||
        !preferencesReady ||
        typeof attachLegacyCompanionTabHealer !== "function" ||
        typeof client?.workspaceLayout !== "function"
      ) {
        return;
      }
      try {
        return attachLegacyCompanionTabHealer(client.workspaceLayout(props.workspaceId), {
          isMatterBoardEnabled: () => preferences.enableMatterBoard,
          matterPanelId: MATTER_PANEL_ID,
        });
      } catch {
        return undefined;
      }
    }, [client, props.workspaceId, preferencesReady, preferences.enableMatterBoard]);

    useEffect(() => {
      if (props.layout.platform !== "web" || !showBoardPill) return;
      return acquireHideNativeSubagentPillOnWeb();
    }, [showBoardPill, props.layout.platform]);

    if (!showBoardPill) return null;
    return <ActiveMatterBoardPill {...props} client={client} />;
  };
}
