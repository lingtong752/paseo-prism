import { useEffect } from "react";
import {
  useAgents,
  useTranslation,
  useWorkspaceLayout,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { isReviewAgent, sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
import { useCompanionPreferences } from "../settings";
import { statusMessages } from "./messages";
import { classifyAgentLiveStatus, formatWorkspaceStatusBadge } from "./model";
import { isSideChatUnread, observeSideChatStatus, useSideChatUnreadVersion } from "./unread-tracker";

export function CompanionWorkspaceStatusBadge({
  workspaceId,
  host,
}: PluginWorkspaceRowBadgeItemProps) {
  const preferences = useCompanionPreferences();
  const { t } = useTranslation(statusMessages);
  const unreadVersion = useSideChatUnreadVersion();

  const activeExplorerAgentId = useWorkspaceLayout(workspaceId, (state) => {
    if (!state.explorer.visible) return null;
    const explorerPane = state.panes.find((p) => p.kind === "explorer");
    if (!explorerPane?.activeTabId) return null;
    const activeTab = state.tabs.find((t) => t.id === explorerPane.activeTabId);
    if (activeTab?.panelId === "paseo/agent" && typeof activeTab.params.agentId === "string") {
      return activeTab.params.agentId;
    }
    return null;
  });

  // Group all side chats & background AI reviewers in this workspace by live status.
  const groups = useAgents({
    hosts: [host.id],
    where: (agent) =>
      agent.workspaceId === workspaceId &&
      agent.status !== "closed" &&
      (Boolean(sideChatSource(agent)) || isReviewAgent(agent)),
    groupBy: (agent) => {
      if (isReviewAgent(agent)) {
        const st = classifyAgentLiveStatus(agent, false);
        if (st === "running") return "review_running";
        if (st === "error") return "review_error";
        return [];
      }
      const st = classifyAgentLiveStatus(agent, isSideChatUnread(agent.id));
      return `aside_${st}`;
    },
  });

  // Observe status transitions so background side chats reliably flip to "new reply" on completion.
  const runningAsides = groups.find((g) => g.key === "aside_running")?.items ?? [];
  const idleAsides = groups.find((g) => g.key === "aside_idle")?.items ?? [];
  const unreadAsides = groups.find((g) => g.key === "aside_unread")?.items ?? [];

  useEffect(() => {
    for (const ref of runningAsides) {
      observeSideChatStatus(ref.id, "running", ref.id === activeExplorerAgentId);
    }
    for (const ref of idleAsides) {
      observeSideChatStatus(ref.id, "idle", ref.id === activeExplorerAgentId);
    }
    for (const ref of unreadAsides) {
      observeSideChatStatus(ref.id, "idle", ref.id === activeExplorerAgentId);
    }
  }, [runningAsides, idleAsides, unreadAsides, activeExplorerAgentId]);

  void unreadVersion;
  if (!preferences.enableCompanion && !preferences.enableAiReview) return null;

  const count = (key: string) => groups.find((g) => g.key === key)?.items.length ?? 0;

  const badge = formatWorkspaceStatusBadge({
    asidePermission: count("aside_permission"),
    asideError: count("aside_error"),
    asideRunning: count("aside_running"),
    asideUnread: count("aside_unread"),
    reviewRunning: count("review_running"),
    reviewError: count("review_error"),
  }, t);

  if (!badge) return null;
  const resolvedIcon =
    badge.icon === "MessagesSquare"
      ? companionIcons.sideChat
      : badge.icon === "ShieldCheck"
        ? companionIcons.aiReview
        : badge.icon === "ShieldAlert" || badge.icon === "AlertCircle"
          ? companionIcons.alert
          : badge.icon;
  return <WorkspaceRowBadge icon={resolvedIcon} label={badge.label} tone={badge.tone} />;
}
