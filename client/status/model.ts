import type { StatusTranslate } from "./messages";

export type LiveStatusKey = "permission" | "error" | "running" | "unread" | "idle";

export interface CompanionAgentStateLike {
  readonly id: string;
  readonly status: "initializing" | "running" | "idle" | "error" | "closed";
  readonly attentionReason: "permission" | "error" | "finished" | null;
  readonly requiresAttention: boolean;
  readonly backgroundWork: { readonly count: number };
}

export interface AgentStatusCounts {
  readonly total: number;
  readonly permission: number;
  readonly error: number;
  readonly running: number;
  readonly unread: number;
}

export function classifyAgentLiveStatus(
  agent: CompanionAgentStateLike,
  isLocallyUnread = false,
): LiveStatusKey {
  if (agent.attentionReason === "permission") return "permission";
  if (agent.status === "error" || (agent.requiresAttention && agent.attentionReason === "error")) {
    return "error";
  }
  if (agent.status === "initializing" || agent.status === "running" || agent.backgroundWork.count > 0) {
    return "running";
  }
  if (isLocallyUnread || (agent.requiresAttention && agent.attentionReason === "finished")) {
    return "unread";
  }
  return "idle";
}

export function formatSideChatPillPresentation(counts: AgentStatusCounts, t: StatusTranslate): {
  label: string;
  dotColor: "statusWarning" | "statusDanger" | "accent" | "statusSuccess" | null;
  tone: LiveStatusKey;
} {
  if (counts.permission > 0) {
    return {
      label: counts.total > 1 ? t("pill.permissionCount", { total: counts.total, count: counts.permission }) : t("pill.permission"),
      dotColor: "statusWarning",
      tone: "permission",
    };
  }
  if (counts.error > 0) {
    return {
      label: counts.total > 1 ? t("pill.errorCount", { total: counts.total, count: counts.error }) : t("pill.error"),
      dotColor: "statusDanger",
      tone: "error",
    };
  }
  if (counts.running > 0) {
    return {
      label: counts.total > 1 ? t("pill.runningCount", { total: counts.total, count: counts.running }) : t("pill.running"),
      dotColor: "accent",
      tone: "running",
    };
  }
  if (counts.unread > 0) {
    return {
      label: counts.total > 1 ? t("pill.unreadCount", { total: counts.total, count: counts.unread }) : t("pill.unread"),
      dotColor: "statusSuccess",
      tone: "unread",
    };
  }
  return {
    label: counts.total > 0 ? t("pill.sideChatCount", { count: counts.total }) : t("pill.sideChat"),
    dotColor: null,
    tone: "idle",
  };
}

export function formatReviewPillPresentation(input: {
  running: number;
  error: number;
}, t: StatusTranslate): {
  label: string;
  dotColor: "accent" | "statusDanger" | null;
  tone: "running" | "error" | "idle";
} {
  if (input.running > 0) {
    return { label: t("pill.reviewRunning"), dotColor: "accent", tone: "running" };
  }
  if (input.error > 0) {
    return { label: t("pill.reviewError"), dotColor: "statusDanger", tone: "error" };
  }
  return { label: t("pill.review"), dotColor: null, tone: "idle" };
}

export function formatWorkspaceStatusBadge(input: {
  asidePermission: number;
  asideError: number;
  asideRunning: number;
  asideUnread: number;
  reviewRunning: number;
  reviewError: number;
}, t: StatusTranslate): {
  icon: string;
  label: string;
  tone: "warning" | "danger" | "info" | "success";
} | null {
  if (input.asidePermission > 0) {
    return {
      icon: "ShieldAlert",
      label: input.asidePermission > 1 ? t("badge.permissionCount", { count: input.asidePermission }) : t("badge.permission"),
      tone: "warning",
    };
  }
  if (input.asideError > 0) {
    return {
      icon: "AlertCircle",
      label: input.asideError > 1 ? t("badge.errorCount", { count: input.asideError }) : t("badge.error"),
      tone: "danger",
    };
  }
  if (input.reviewError > 0) {
    return {
      icon: "AlertCircle",
      label: t("badge.reviewError"),
      tone: "danger",
    };
  }
  if (input.asideRunning > 0 && input.reviewRunning > 0) {
    return {
      icon: "MessagesSquare",
      label: t("badge.bothRunning"),
      tone: "info",
    };
  }
  if (input.asideRunning > 0) {
    return {
      icon: "MessagesSquare",
      label: input.asideRunning > 1 ? t("badge.runningCount", { count: input.asideRunning }) : t("badge.running"),
      tone: "info",
    };
  }
  if (input.reviewRunning > 0) {
    return {
      icon: "ShieldCheck",
      label: t("badge.reviewRunning"),
      tone: "info",
    };
  }
  if (input.asideUnread > 0) {
    return {
      icon: "MessagesSquare",
      label: input.asideUnread > 1 ? t("badge.unreadCount", { count: input.asideUnread }) : t("badge.unread"),
      tone: "success",
    };
  }
  return null;
}

export function formatCompactAge(iso: string | null, t: StatusTranslate, now: number): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.max(0, Math.floor((now - ms) / 60_000));
  if (minutes < 1) return t("age.now");
  if (minutes < 60) return t("age.minutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("age.hours", { count: hours });
  return t("age.days", { count: Math.floor(hours / 24) });
}
