import { useEffect, useMemo } from "react";
import {
  useAgents,
  useTranslation,
  useWorkspaceLayout,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
import {
  GlobalInboxDriver,
  recordSurfaceHostId,
  summarizeGlobalWorkspaceSignal,
  useGlobalWorkspaceSignal,
} from "../matter/global-inbox-store";
import { useCompanionPreferences } from "../settings";
import { statusMessages } from "./messages";
import { classifyAgentLiveStatus, formatWorkspaceStatusBadge } from "./model";
import { explorerAgentId, isSideChatUnread, useSideChatObservations, useSideChatUnreadVersion } from "./unread-tracker";

export function CompanionWorkspaceStatusBadge({
  workspaceId,
  host,
}: PluginWorkspaceRowBadgeItemProps) {
  const preferences = useCompanionPreferences();
  const { t } = useTranslation(statusMessages);
  useSideChatUnreadVersion();
  useEffect(() => {
    if (typeof recordSurfaceHostId === "function") {
      recordSurfaceHostId(host.id);
    }
  }, [host.id]);
  const activeExplorerAgentId = useWorkspaceLayout(workspaceId, explorerAgentId);
  const companionEnabled = Boolean(preferences.enableCompanion);
  const matterBoardEnabled = Boolean(preferences.enableMatterBoard);

  // Group all side chats in this workspace by live status.
  const groups = useAgents({
    hosts: [host.id],
    where: (agent) =>
      companionEnabled &&
      agent.workspaceId === workspaceId &&
      agent.status !== "closed" &&
      Boolean(sideChatSource(agent)),
    groupBy: (agent) => {
      const st = classifyAgentLiveStatus(agent, isSideChatUnread(host.id, agent.id));
      return `aside_${st}`;
    },
  });

  const observations = useMemo(() => groups.map((group) => ({
    status: group.key.slice("aside_".length),
    items: group.items,
  })), [groups]);
  useSideChatObservations(observations, host.id, activeExplorerAgentId, companionEnabled);

  const rawGlobalSignal =
    typeof useGlobalWorkspaceSignal === "function"
      ? useGlobalWorkspaceSignal(host.id, matterBoardEnabled ? workspaceId : null)
      : null;
  const matterSignal =
    matterBoardEnabled && typeof summarizeGlobalWorkspaceSignal === "function"
      ? summarizeGlobalWorkspaceSignal(rawGlobalSignal)
      : null;

  if (!companionEnabled && !matterBoardEnabled) return null;

  const count = (key: string) =>
    companionEnabled ? (groups.find((g) => g.key === key)?.items.length ?? 0) : 0;

  const badge = formatWorkspaceStatusBadge({
    asidePermission: count("aside_permission"),
    asideError: count("aside_error"),
    asideRunning: count("aside_running"),
    asideUnread: count("aside_unread"),
    matterApproval: matterSignal?.approvalCount ?? 0,
    matterDecision: matterSignal?.decisionCount ?? 0,
    matterError: matterSignal?.errorCount ?? 0,
    matterWorking: matterSignal?.workingCount ?? 0,
    matterReview: matterSignal?.reviewCount ?? 0,
    matterUnread: matterSignal?.unreadCount ?? 0,
  }, t);

  const driver =
    matterBoardEnabled && GlobalInboxDriver ? (
      <GlobalInboxDriver hostId={host.id} />
    ) : null;

  if (!badge && !driver) return null;
  const resolvedIcon = badge
    ? badge.icon === "MessagesSquare"
      ? companionIcons.sideChat
      : badge.icon === "Subagent"
        ? companionIcons.subagent
        : badge.icon === "CheckCircle"
          ? companionIcons.checkCircle
          : badge.icon === "AlertCircle"
            ? companionIcons.xCircle
            : badge.icon === "ShieldAlert"
              ? companionIcons.alert
              : badge.icon
    : null;
  return (
    <>
      {driver}
      {badge && resolvedIcon ? (
        <WorkspaceRowBadge icon={resolvedIcon} label={badge.label} tone={badge.tone} />
      ) : null}
    </>
  );
}
