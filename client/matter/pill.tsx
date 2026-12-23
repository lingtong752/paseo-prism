import { useEffect } from "react";
import {
  useAgent,
  useAgents,
  useTranslation,
  type PluginClientContext,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import { MATTER_PANEL_ID } from "../../shared/matter-contracts";
import { isNativeSubagent, isReviewAgent, sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
import { acquireHideNativeSubagentPillOnWeb } from "../pill-harmony";
import { useCompanionPreferences } from "../settings";
import { useSidebarDisplayPrefs } from "../status/display-prefs";
import { classifyAgentLiveStatus } from "../status/model";
import { StatusComposerPill } from "../status/status-pill";
import { useSharedWorkspaceBoard } from "./board-store";
import { matterMessages } from "./messages";
import { formatMatterPillPresentation } from "./model";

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
  const { snapshot, driver } = useSharedWorkspaceBoard(workspaceId, agentId);

  // Zero-latency live status from Paseo's client agent store (same fast path as subagent-tree),
  // merged with board snapshot so the pill lights up in <10ms even before server push arrives.
  const liveGroups = useAgents({
    hosts: [host.id],
    where: (candidate) => {
      if (candidate.background) return false;
      if (candidate.status === "closed") return false;
      if (candidate.workspaceId !== workspaceId) return false;
      if (candidate.id === agentId) return false;
      if (sideChatSource(candidate) || isReviewAgent(candidate)) return false;
      // Track direct children of this main session (and any visible descendant tagged with this root).
      const isDirectChild =
        candidate.parentAgent?.hostId === host.id && candidate.parentAgent.id === agentId;
      const isRootTagged = candidate.labels?.["matter.root_agent_id"] === agentId;
      return isDirectChild || isRootTagged;
    },
    groupBy: (candidate) =>
      classifyAgentLiveStatus(
        candidate,
        candidate.requiresAttention && candidate.attentionReason === "finished",
      ),
  });

  const countGroup = (key: string) => liveGroups.find((g) => g.key === key)?.items.length ?? 0;
  const liveTotal = liveGroups.reduce((sum, g) => sum + g.items.length, 0);
  const presentation = formatMatterPillPresentation(
    snapshot,
    {
      permission: countGroup("permission"),
      error: countGroup("error"),
      running: countGroup("running"),
      unread: countGroup("unread"),
      total: liveTotal,
    },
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
        durSec={2.4}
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
      if (props.layout.platform !== "web" || !preferences.enableMatterBoard) return;
      return acquireHideNativeSubagentPillOnWeb();
    }, [preferences.enableMatterBoard, props.layout.platform]);

    if (!showBoardPill) return null;
    return <ActiveMatterBoardPill {...props} client={client} />;
  };
}
