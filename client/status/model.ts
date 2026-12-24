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

export function formatWorkspaceStatusBadge(input: {
  asidePermission: number;
  asideError: number;
  asideRunning: number;
  asideUnread: number;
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
  if (input.asideRunning > 0) {
    return {
      icon: "MessagesSquare",
      label: input.asideRunning > 1 ? t("badge.runningCount", { count: input.asideRunning }) : t("badge.running"),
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

function mapIndicatorToLiveStatus(indicator: string): LiveStatusKey {
  switch (indicator) {
    case "needs_input":
      return "permission";
    case "failed":
      return "error";
    case "running":
    case "waiting":
      return "running";
    case "attention":
      return "unread";
    default:
      return "idle";
  }
}

function mergeStatusPriority(a: LiveStatusKey, b: LiveStatusKey): LiveStatusKey {
  const rank: Record<LiveStatusKey, number> = {
    permission: 0,
    error: 1,
    running: 2,
    unread: 3,
    idle: 4,
  };
  return rank[a] <= rank[b] ? a : b;
}

export interface AsideCounts {
  permission: number;
  error: number;
  running: number;
  unread: number;
  hasRunning: boolean;
}

export function summarizeWorkspaceStatus(
  workspace: { indicator: string; status: string },
  counts: AsideCounts | undefined,
  companionStatus: boolean,
) {
  const aside = companionStatus ? counts : undefined;
  const companion: LiveStatusKey = aside?.permission ? "permission" : aside?.error ? "error"
    : aside?.running ? "running" : aside?.unread ? "unread" : "idle";
  const native = mapIndicatorToLiveStatus(workspace.indicator);
  return {
    status: mergeStatusPriority(native, companion),
    companion,
    hasRunning: native === "running" || mapIndicatorToLiveStatus(workspace.status) === "running"
      || Boolean(aside?.running || aside?.hasRunning),
  };
}

// Synchronous lock also covers two presses before React commits the busy flag.
export function createArchiveGuard() {
  let target: string | null = null;
  let sequence = 0;
  let pending = false;
  return {
    select(key: string | null) {
      if (pending) return false;
      target = key;
      return true;
    },
    begin(key: string) {
      if (pending || key !== target) return null;
      pending = true;
      return ++sequence;
    },
    current(key: string, id: number) {
      return pending && target === key && sequence === id;
    },
    finish(key: string, id: number) {
      if (!this.current(key, id)) return false;
      pending = false;
      return true;
    },
    invalidate() {
      target = null;
      pending = false;
      sequence++;
    },
  };
}
