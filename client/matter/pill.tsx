import { useEffect } from "react";
import {
  useAgent,
  useAgents,
  useTranslation,
  type PluginClientContext,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import { MATTER_PANEL_ID, type WorkspaceBoardSnapshot } from "../../shared/matter-contracts";
import { isNativeSubagent, isReviewAgent, sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
import { acquireHideNativeSubagentPillOnWeb } from "../pill-harmony";
import { useCompanionPreferences } from "../settings";
import { useSidebarDisplayPrefs } from "../status/display-prefs";
import { classifyAgentLiveStatus, type LiveStatusKey } from "../status/model";
import { StatusComposerPill } from "../status/status-pill";
import { useSharedWorkspaceBoard } from "./board-store";
import { matterMessages } from "./messages";
import { formatMatterPillPresentation, mapMatterCardToLiveStatus } from "./model";

function countBoardAgents(
  snapshot: WorkspaceBoardSnapshot | null,
  groups: readonly { key: string; items: readonly { id: string }[] }[],
) {
  const rank = { idle: 0, unread: 1, running: 2, error: 3, permission: 4 };
  const tones = new Map<string, LiveStatusKey>();
  const excluded = new Set<string>();
  for (const card of snapshot?.matters ?? []) {
    if (card.archived || card.hidden || (snapshot?.hideDone && card.status === "done")) {
      excluded.add(card.agentId);
    } else {
      tones.set(card.agentId, mapMatterCardToLiveStatus(card));
    }
  }
  for (const group of groups) {
    const tone = group.key as LiveStatusKey;
    for (const { id } of group.items) {
      if (excluded.has(id)) continue;
      const prior = tones.get(id);
      if (!prior || rank[tone] > rank[prior]) tones.set(id, tone);
    }
  }
  const counts = { permission: 0, error: 0, running: 0, unread: 0, total: tones.size };
  for (const tone of tones.values()) if (tone !== "idle") counts[tone]++;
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
  const topLevel = new Set(snapshot?.matters.map(card => card.agentId));
  const liveGroups = useAgents({
    hosts: [host.id],
    where: candidate => {
      if (candidate.background || candidate.status === "closed" || candidate.workspaceId !== workspaceId ||
          sideChatSource(candidate) || isReviewAgent(candidate)) return false;
      if (!rootId) return topLevel.has(candidate.id);
      if (candidate.parentAgent && candidate.parentAgent.hostId !== host.id) return false;
      const parent = candidate.parentAgent?.id ?? candidate.parentAgentId ??
        candidate.labels["paseo.parent-agent-id"] ?? candidate.labels["matter.parent_lead_id"];
      return parent === rootId && candidate.id !== rootId;
    },
    groupBy: candidate => classifyAgentLiveStatus(candidate),
  });
  const presentation = formatMatterPillPresentation(
    null,
    countBoardAgents(snapshot, liveGroups),
    { compact: layout.platform !== "web" },
    t,
  );

  function handleOpenBoard() {
    const wsLayout = client.workspaceLayout(workspaceId);
    wsLayout.open({ panelId: MATTER_PANEL_ID }, { placement: { type: "explorer" } });
    wsLayout.explorer.show();
  }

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
    const role = useAgent(props.agentId, (agent) => ({
      hidden: Boolean(sideChatSource(agent)) || isReviewAgent(agent) || isNativeSubagent(agent),
    }));

    const showBoardPill = preferences.enableMatterBoard && Boolean(role && !role.hidden);

    useEffect(() => {
      if (props.layout.platform !== "web" || !showBoardPill) return;
      return acquireHideNativeSubagentPillOnWeb();
    }, [showBoardPill, props.layout.platform]);

    if (!showBoardPill) return null;
    return <ActiveMatterBoardPill {...props} client={client} />;
  };
}
