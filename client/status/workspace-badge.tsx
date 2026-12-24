import { useMemo } from "react";
import {
  useAgents,
  useTranslation,
  useWorkspaceLayout,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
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
  const activeExplorerAgentId = useWorkspaceLayout(workspaceId, explorerAgentId);

  // Group all side chats in this workspace by live status.
  const groups = useAgents({
    hosts: [host.id],
    where: (agent) =>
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
  useSideChatObservations(observations, host.id, activeExplorerAgentId);

  if (!preferences.enableCompanion) return null;

  const count = (key: string) => groups.find((g) => g.key === key)?.items.length ?? 0;

  const badge = formatWorkspaceStatusBadge({
    asidePermission: count("aside_permission"),
    asideError: count("aside_error"),
    asideRunning: count("aside_running"),
    asideUnread: count("aside_unread"),
  }, t);

  if (!badge) return null;
  const resolvedIcon =
    badge.icon === "MessagesSquare"
      ? companionIcons.sideChat
      : badge.icon === "ShieldAlert" || badge.icon === "AlertCircle"
        ? companionIcons.alert
        : badge.icon;
  return <WorkspaceRowBadge icon={resolvedIcon} label={badge.label} tone={badge.tone} />;
}
