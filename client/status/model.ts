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

export function formatSideChatPillPresentation(counts: AgentStatusCounts): {
  label: string;
  dotColor: "statusWarning" | "statusDanger" | "accent" | "statusSuccess" | null;
  tone: LiveStatusKey;
} {
  if (counts.permission > 0) {
    return {
      label: counts.total > 1 ? `旁聊 ${counts.total} · ${counts.permission} 待审批` : "旁聊 · 待审批",
      dotColor: "statusWarning",
      tone: "permission",
    };
  }
  if (counts.error > 0) {
    return {
      label: counts.total > 1 ? `旁聊 ${counts.total} · ${counts.error} 出错` : "旁聊 · 出错",
      dotColor: "statusDanger",
      tone: "error",
    };
  }
  if (counts.running > 0) {
    return {
      label: counts.total > 1 ? `旁聊 · ${counts.running}/${counts.total} 运行中` : "旁聊 · 运行中",
      dotColor: "accent",
      tone: "running",
    };
  }
  if (counts.unread > 0) {
    return {
      label: counts.total > 1 ? `旁聊 ${counts.total} · ${counts.unread} 新回复` : "旁聊 · 新回复",
      dotColor: "statusSuccess",
      tone: "unread",
    };
  }
  return {
    label: counts.total > 0 ? `旁聊 · ${counts.total}` : "旁聊",
    dotColor: null,
    tone: "idle",
  };
}

export function formatReviewPillPresentation(input: {
  running: number;
  error: number;
}): {
  label: string;
  dotColor: "accent" | "statusDanger" | null;
  tone: "running" | "error" | "idle";
} {
  if (input.running > 0) {
    return { label: "审阅中…", dotColor: "accent", tone: "running" };
  }
  if (input.error > 0) {
    return { label: "审阅出错", dotColor: "statusDanger", tone: "error" };
  }
  return { label: "AI 审阅", dotColor: null, tone: "idle" };
}

export function formatWorkspaceStatusBadge(input: {
  asidePermission: number;
  asideError: number;
  asideRunning: number;
  asideUnread: number;
  reviewRunning: number;
  reviewError: number;
}): {
  icon: string;
  label: string;
  tone: "warning" | "danger" | "info" | "success";
} | null {
  if (input.asidePermission > 0) {
    return {
      icon: "ShieldAlert",
      label: input.asidePermission > 1 ? `旁聊 ${input.asidePermission} 待审批` : "旁聊待审批",
      tone: "warning",
    };
  }
  if (input.asideError > 0) {
    return {
      icon: "AlertCircle",
      label: input.asideError > 1 ? `旁聊 ${input.asideError} 出错` : "旁聊出错",
      tone: "danger",
    };
  }
  if (input.reviewError > 0) {
    return {
      icon: "AlertCircle",
      label: "AI 审阅出错",
      tone: "danger",
    };
  }
  if (input.asideRunning > 0 && input.reviewRunning > 0) {
    return {
      icon: "MessagesSquare",
      label: `旁聊与审阅运行中`,
      tone: "info",
    };
  }
  if (input.asideRunning > 0) {
    return {
      icon: "MessagesSquare",
      label: input.asideRunning > 1 ? `旁聊 ${input.asideRunning} 运行中` : "旁聊运行中",
      tone: "info",
    };
  }
  if (input.reviewRunning > 0) {
    return {
      icon: "ShieldCheck",
      label: "AI 审阅中",
      tone: "info",
    };
  }
  if (input.asideUnread > 0) {
    return {
      icon: "MessagesSquare",
      label: input.asideUnread > 1 ? `旁聊 ${input.asideUnread} 新回复` : "旁聊新回复",
      tone: "success",
    };
  }
  return null;
}
