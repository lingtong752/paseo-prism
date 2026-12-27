import { z } from "zod";

export const MATTER_ATTENTION_KINDS = [
  "approval",
  "decision",
  "review",
  "unread",
  "none",
] as const;
export const matterAttentionKindSchema = z.enum(MATTER_ATTENTION_KINDS);
export type MatterAttentionKind = z.infer<typeof matterAttentionKindSchema>;

export const EXECUTION_STATES = [
  "running",
  "waiting_approval",
  "waiting_decision",
  "error",
  "canceled",
  "review",
  "done",
] as const;
export const executionStateSchema = z.enum(EXECUTION_STATES);
export type ExecutionState = z.infer<typeof executionStateSchema>;

export type VisualLiveStatus = "permission" | "error" | "running" | "unread" | "idle";
export type ExecutionRowTone = "running" | "permission" | "error" | "stopped" | "done";

export type MatterAttentionSource =
  | "permission"
  | "reported"
  | "error"
  | "subagent_permission"
  | "subagent_error";

export type BoardScopeName =
  | "sidebar"
  | "execution_panel"
  | "task_board"
  | "board_pill"
  | "completion_card";

export interface BoardScopeDefinition {
  readonly scope: BoardScopeName;
  readonly unit: "workspace_sessions" | "dispatch_batch" | "workspace_matters" | "settled_batch";
  readonly includesCrossWorkspaceDescendants: boolean;
  readonly excludesSideChatsAndHelpers: boolean;
}

export const BOARD_SCOPE_DEFINITIONS: Readonly<Record<BoardScopeName, BoardScopeDefinition>> = {
  sidebar: {
    scope: "sidebar",
    unit: "workspace_sessions",
    includesCrossWorkspaceDescendants: false,
    excludesSideChatsAndHelpers: false,
  },
  execution_panel: {
    scope: "execution_panel",
    unit: "dispatch_batch",
    includesCrossWorkspaceDescendants: true,
    excludesSideChatsAndHelpers: true,
  },
  task_board: {
    scope: "task_board",
    unit: "workspace_matters",
    includesCrossWorkspaceDescendants: true,
    excludesSideChatsAndHelpers: true,
  },
  board_pill: {
    scope: "board_pill",
    unit: "workspace_matters",
    includesCrossWorkspaceDescendants: true,
    excludesSideChatsAndHelpers: true,
  },
  completion_card: {
    scope: "completion_card",
    unit: "settled_batch",
    includesCrossWorkspaceDescendants: true,
    excludesSideChatsAndHelpers: true,
  },
};

export function classifyAttentionSource(source: MatterAttentionSource): "approval" | "decision" | "error" {
  switch (source) {
    case "permission":
    case "subagent_permission":
      return "approval";
    case "reported":
      return "decision";
    case "error":
    case "subagent_error":
      return "error";
  }
}

export function isApprovalAttentionSource(source: MatterAttentionSource): boolean {
  return source === "permission" || source === "subagent_permission";
}

export function isErrorAttentionSource(source: MatterAttentionSource): boolean {
  return source === "error" || source === "subagent_error";
}

export interface MatterStatusDerivable {
  readonly status: "waiting_user" | "error" | "working" | "review" | "done";
  readonly archived?: boolean;
  readonly needsUser?: boolean;
  readonly reportedStatus?: "working" | "waiting_user" | "review" | "done" | "blocked" | null;
  readonly agentStatus?: "initializing" | "idle" | "running" | "error" | "closed";
  readonly hasRunningDescendant?: boolean;
  readonly hasLiveError?: boolean;
  readonly hasUnread?: boolean;
  readonly turnOutcome?: "completed" | "failed" | "canceled" | null;
  readonly attentions?: readonly { readonly source: MatterAttentionSource }[];
}

export function hasPendingApproval(card: Pick<MatterStatusDerivable, "attentions">): boolean {
  return Boolean(card.attentions?.some((item) => isApprovalAttentionSource(item.source)));
}

export function hasDecisionAttention(
  card: Pick<MatterStatusDerivable, "attentions" | "status" | "needsUser" | "reportedStatus">,
): boolean {
  if (card.attentions?.some((item) => item.source === "reported")) return true;
  if (card.reportedStatus === "waiting_user" || card.reportedStatus === "blocked") return true;
  return card.status === "waiting_user" && !hasPendingApproval(card);
}

export function deriveMatterAttentionKind(card: MatterStatusDerivable): MatterAttentionKind {
  if (card.archived) return "none";
  if (hasPendingApproval(card)) return "approval";
  if (hasDecisionAttention(card)) return "decision";
  if (card.status === "review") return "review";
  if (card.hasUnread) return "unread";
  return "none";
}

export function deriveMatterExecutionState(card: MatterStatusDerivable): ExecutionState {
  if (card.archived) return "done";
  if (hasPendingApproval(card)) return "waiting_approval";
  if (card.status === "waiting_user" || hasDecisionAttention(card)) return "waiting_decision";
  if (card.status === "error" || card.hasLiveError || card.agentStatus === "error") return "error";
  if (
    card.status === "working" ||
    card.hasRunningDescendant ||
    card.agentStatus === "running" ||
    card.agentStatus === "initializing"
  ) {
    return "running";
  }
  if (card.turnOutcome === "canceled") return "canceled";
  if (card.status === "review") return "review";
  return "done";
}

export interface SubagentStatusDerivable {
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly pendingPermissionCount?: number;
  readonly archived?: boolean;
  readonly turnOutcome?: "completed" | "failed" | "canceled" | null;
  readonly lastError?: string | null;
}

export function deriveSubagentExecutionState(item: SubagentStatusDerivable): ExecutionState {
  if (item.archived || item.status === "closed") return "done";
  if ((item.pendingPermissionCount ?? 0) > 0) return "waiting_approval";
  if (item.status === "running" || item.status === "initializing") return "running";
  if (item.status === "error" || item.turnOutcome === "failed") return "error";
  if (item.turnOutcome === "canceled") return "canceled";
  return "done";
}

export function executionStateToAgentTone(state: ExecutionState): ExecutionRowTone {
  switch (state) {
    case "waiting_approval":
    case "waiting_decision":
      return "permission";
    case "error":
      return "error";
    case "running":
      return "running";
    case "canceled":
      return "stopped";
    case "review":
    case "done":
      return "done";
  }
}

export function deriveVisualLiveStatus(card: MatterStatusDerivable): VisualLiveStatus {
  if (card.archived) return "idle";
  const attentionKind = deriveMatterAttentionKind(card);
  if (attentionKind === "approval" || attentionKind === "decision") return "permission";
  if (card.status === "error" || card.hasLiveError) return "error";
  if (card.status === "working" || card.hasRunningDescendant) return "running";
  if (attentionKind === "review" || attentionKind === "unread") return "unread";
  return "idle";
}

export interface UnifiedBoardCounts {
  readonly totalCount: number;
  readonly visibleCount: number;
  readonly waitingUserCount: number;
  readonly approvalCount: number;
  readonly decisionCount: number;
  readonly errorCount: number;
  readonly workingCount: number;
  readonly reviewCount: number;
  readonly unreadCount: number;
  readonly doneCount: number;
  readonly archivedCount: number;
  readonly hiddenDoneCount: number;
  readonly attentionCount: number;
}

export function summarizeBoardMatters(
  matters: readonly (MatterStatusDerivable & { readonly hidden?: boolean })[],
  hideDone: boolean,
): UnifiedBoardCounts {
  let approvalCount = 0;
  let decisionCount = 0;
  let errorCount = 0;
  let workingCount = 0;
  let reviewCount = 0;
  let unreadCount = 0;
  let doneCount = 0;
  let archivedCount = 0;
  let hiddenDoneCount = 0;
  let visibleCount = 0;

  for (const card of matters) {
    if (card.archived) {
      archivedCount += 1;
      continue;
    }

    const isHiddenCard = Boolean(card.hidden) || (hideDone && card.status === "done");
    if (card.status === "done" && isHiddenCard) {
      hiddenDoneCount += 1;
    }
    if (card.hidden && card.status !== "done") {
      hiddenDoneCount += 1;
    }
    if (isHiddenCard) continue;

    visibleCount += 1;
    const attentionKind = deriveMatterAttentionKind(card);
    switch (card.status) {
      case "waiting_user":
        if (attentionKind === "approval") {
          approvalCount += 1;
        } else {
          decisionCount += 1;
        }
        break;
      case "error":
        errorCount += 1;
        break;
      case "working":
        workingCount += 1;
        break;
      case "review":
        reviewCount += 1;
        break;
      case "done":
        doneCount += 1;
        if (attentionKind === "unread") {
          unreadCount += 1;
        }
        break;
    }
  }

  const waitingUserCount = approvalCount + decisionCount;
  return {
    totalCount: matters.length,
    visibleCount,
    waitingUserCount,
    approvalCount,
    decisionCount,
    errorCount,
    workingCount,
    reviewCount,
    unreadCount,
    doneCount,
    archivedCount,
    hiddenDoneCount,
    attentionCount: waitingUserCount + errorCount,
  };
}
