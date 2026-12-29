import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  acceptanceDecisionSchema,
  agentExecutionSchema,
  deliverableEvidenceSchema,
  deliveryResultSchema,
  executionBatchSchema,
  matterAcceptanceSummarySchema,
  turnOutcomeSchema,
  turnRecordSchema,
  verificationStatusSchema,
  type AcceptanceDecision,
  type AgentExecution,
  type DeliverableEvidence,
  type DeliveryResult,
  type ExecutionBatch,
  type MatterAcceptanceSummary,
  type TurnOutcome,
  type TurnRecord,
  type VerificationStatus,
} from "./matter-domain.ts";
import {
  EXECUTION_STATES,
  MATTER_ATTENTION_KINDS,
  executionStateSchema,
  matterAttentionKindSchema,
  type ExecutionState,
  type MatterAttentionKind,
} from "./matter-state.ts";

export {
  EXECUTION_STATES,
  MATTER_ATTENTION_KINDS,
  agentExecutionSchema,
  deliveryResultSchema,
  executionBatchSchema,
  executionStateSchema,
  matterAcceptanceSummarySchema,
  matterAttentionKindSchema,
  turnOutcomeSchema,
  turnRecordSchema,
  type AgentExecution,
  type DeliveryResult,
  type ExecutionBatch,
  type ExecutionState,
  type MatterAcceptanceSummary,
  type MatterAttentionKind,
  type TurnOutcome,
  type TurnRecord,
};

export const MATTER_PANEL_ID = "matter-board";

export const MATTER_REPORT_STATUSES = [
  "working",
  "waiting_user",
  "review",
  "done",
  "blocked",
] as const;

export const matterReportStatusSchema = z.enum(MATTER_REPORT_STATUSES);
export type MatterReportStatus = z.infer<typeof matterReportStatusSchema>;

export const MATTER_CARD_STATUSES = [
  "waiting_user",
  "error",
  "working",
  "review",
  "done",
] as const;

export const matterCardStatusSchema = z.enum(MATTER_CARD_STATUSES);
export type MatterCardStatus = z.infer<typeof matterCardStatusSchema>;

export const agentRuntimeStatusSchema = z.enum([
  "initializing",
  "idle",
  "running",
  "error",
  "closed",
]);
export type AgentRuntimeStatus = z.infer<typeof agentRuntimeStatusSchema>;

export const attentionSourceSchema = z.enum([
  "permission",
  "reported",
  "error",
  "subagent_permission",
  "subagent_error",
]);
export type AttentionSource = z.infer<typeof attentionSourceSchema>;

const matterGeneratedMessageSchema = z.object({
  key: z.string(),
  values: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
export type MatterGeneratedMessage = z.infer<typeof matterGeneratedMessageSchema>;

const generatedMessage = matterGeneratedMessageSchema.optional();

export const matterAttentionItemSchema = z.object({
  workspaceId: z.string().optional(),
  source: attentionSourceSchema,
  agentId: z.string(),
  agentTitle: z.string(),
  agentTitleMessage: generatedMessage,
  isSubagent: z.boolean(),
  summary: z.string(),
  summaryMessage: generatedMessage,
  detail: z.string().nullable(),
  detailMessage: generatedMessage,
  recommendation: z.string().nullable(),
  recommendationMessage: generatedMessage,
  permissionId: z.string().nullable(),
  timestamp: z.string(),
});
export type MatterAttentionItem = z.infer<typeof matterAttentionItemSchema>;

// Optional for snapshots from hosts running an earlier Prism version.
const turnFields = {
  turnId: z.string().nullable().optional(),
  turnStartedAt: z.string().nullable().optional(),
  turnEndedAt: z.string().nullable().optional(),
  turnOutcome: z.enum(["completed", "failed", "canceled"]).nullable().optional(),
  turnBatchId: z.string().nullable().optional(),
};

export const matterSubagentItemSchema = z.object({
  workspaceId: z.string().optional(),
  agentId: z.string(),
  parentAgentId: z.string().nullable(),
  depth: z.number().int().min(1),
  title: z.string(),
  titleMessage: generatedMessage,
  status: agentRuntimeStatusSchema,
  pendingPermissionCount: z.number().int().min(0),
  lastError: z.string().nullable(),
  errorSuperseded: z.boolean().optional(),
  lastActivityAt: z.string(),
  archived: z.boolean(),
  provider: z.string(),
  model: z.string().nullable(),
  modeId: z.string().nullable().optional(),
  ...turnFields,
});
export type MatterSubagentItem = z.infer<typeof matterSubagentItemSchema>;

export const matterCardSchema = z.object({
  matterId: z.string(),
  agentId: z.string(),
  parentAgentId: z.string().nullable(),
  parentWorkspaceId: z.string().nullable().optional(),
  rootAgentId: z.string().nullable(),
  workspaceId: z.string(),
  title: z.string(),
  titleMessage: generatedMessage,
  status: matterCardStatusSchema,
  attentionKind: matterAttentionKindSchema.optional(),
  executionState: executionStateSchema.optional(),
  reportedStatus: matterReportStatusSchema.nullable(),
  // Opaque version of the turn, report and visible alerts, independent of board ordering.
  resolutionToken: z.string().optional(),
  stage: z.string().nullable(),
  summary: z.string().nullable(),
  summaryMessage: generatedMessage,
  progress: z.number().min(0).max(100).nullable(),
  needsUser: z.boolean(),
  needsUserReason: z.string().nullable(),
  needsUserReasonMessage: generatedMessage,
  recommendation: z.string().nullable(),
  recommendationMessage: generatedMessage,
  attentions: z.array(matterAttentionItemSchema),
  lastActivityAt: z.string(),
  lastTurnStartedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  statusChangedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  agentStatus: agentRuntimeStatusSchema,
  archived: z.boolean(),
  paseoArchived: z.boolean().default(false),
  hidden: z.boolean(),
  hasLiveError: z.boolean().optional(),
  hasUnread: z.boolean().optional(),
  hasRunningDescendant: z.boolean(),
  subagents: z.array(matterSubagentItemSchema),
  batchMembers: z.array(matterSubagentItemSchema).optional(),
  leadAgentId: z.string().nullable().optional(),
  isPeerWorkerGroup: z.boolean().optional(),
  executorIds: z.array(z.string()).optional(),
  executors: z.array(agentExecutionSchema).optional(),
  batches: z.array(executionBatchSchema).optional(),
  results: z.array(deliveryResultSchema).optional(),
  acceptance: matterAcceptanceSummarySchema.optional(),
  ...turnFields,
});
export type MatterCard = Omit<z.infer<typeof matterCardSchema>, "isPeerWorkerGroup"> & {
  readonly isPeerWorkerGroup?: boolean;
};

export const rootCandidateSchema = z.object({
  agentId: z.string(),
  title: z.string(),
  titleMessage: generatedMessage,
  status: agentRuntimeStatusSchema,
  directChildCount: z.number().int().min(0),
  totalDescendantCount: z.number().int().min(0),
  lastActivityAt: z.string(),
  isAutoDefault: z.boolean(),
});
export type RootCandidate = z.infer<typeof rootCandidateSchema>;

export const boardViewModeSchema = z.enum(["auto", "root", "all_top_level"]);
export type BoardViewMode = z.infer<typeof boardViewModeSchema>;

export const MATTER_SORT_MODES = ["default", "created", "manual"] as const;
export const matterSortModeSchema = z.enum(MATTER_SORT_MODES);
export type MatterSortMode = z.infer<typeof matterSortModeSchema>;

export const boardSummarySchema = z.object({
  totalCount: z.number().int().min(0),
  visibleCount: z.number().int().min(0),
  waitingUserCount: z.number().int().min(0),
  approvalCount: z.number().int().min(0).optional(),
  decisionCount: z.number().int().min(0).optional(),
  errorCount: z.number().int().min(0),
  workingCount: z.number().int().min(0),
  reviewCount: z.number().int().min(0),
  unreadCount: z.number().int().min(0).optional(),
  doneCount: z.number().int().min(0),
  archivedCount: z.number().int().min(0),
  hiddenDoneCount: z.number().int().min(0),
  attentionCount: z.number().int().min(0),
});
export type BoardSummary = z.infer<typeof boardSummarySchema>;

export const workspaceBoardSnapshotSchema = z.object({
  workspaceId: z.string(),
  updatedAt: z.string(),
  revision: z.number().int().nonnegative().optional(),
  digest: z.string().optional(),
  viewMode: boardViewModeSchema,
  selectedRootAgentId: z.string().nullable(),
  effectiveRootAgentId: z.string().nullable(),
  effectiveRootTitle: z.string().nullable(),
  effectiveRootTitleMessage: generatedMessage,
  hideDone: z.boolean(),
  sortMode: matterSortModeSchema.default("default"),
  manualOrder: z.array(z.string()).default([]),
  rootCandidates: z.array(rootCandidateSchema),
  matters: z.array(matterCardSchema),
  summary: boardSummarySchema,
});
export type WorkspaceBoardSnapshot = z.infer<typeof workspaceBoardSnapshotSchema>;

export const boardGetRpc = defineRpc({
  name: "matter.board.get",
  input: z.object({
    workspaceId: z.string().min(1),
    focusedAgentId: z.string().nullable().optional(),
  }),
  output: workspaceBoardSnapshotSchema,
});

export const boardSubscribeContract = defineSubscription({
  name: "matter.board.subscribe",
  input: z.object({
    workspaceId: z.string().min(1),
    focusedAgentId: z.string().nullable().optional(),
  }),
  event: workspaceBoardSnapshotSchema,
});

export const boardAttentionRpc = defineRpc({
  name: "matter.board.attention",
  input: z.object({
    workspaceId: z.string().min(1),
    focusedAgentId: z.string().nullable().optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    attentionCount: z.number().int().min(0),
    waitingUserCount: z.number().int().min(0),
    approvalCount: z.number().int().min(0).optional(),
    decisionCount: z.number().int().min(0).optional(),
    reviewCount: z.number().int().min(0).optional(),
    unreadCount: z.number().int().min(0).optional(),
    errorCount: z.number().int().min(0),
    topReason: z.string().nullable(),
    topMatterTitle: z.string().nullable(),
  }),
});

export const boardSetWorkspacePrefsRpc = defineRpc({
  name: "matter.board.set-prefs",
  input: z.object({
    workspaceId: z.string().min(1),
    viewMode: boardViewModeSchema.optional(),
    selectedRootAgentId: z.string().nullable().optional(),
    hideDone: z.boolean().optional(),
    sortMode: matterSortModeSchema.optional(),
    manualOrder: z.array(z.string().min(1)).optional(),
  }),
  output: workspaceBoardSnapshotSchema,
});

export const boardSetSortModeRpc = defineRpc({
  name: "matter.board.set-sort-mode",
  input: z.object({
    workspaceId: z.string().min(1),
    sortMode: matterSortModeSchema,
  }),
  output: workspaceBoardSnapshotSchema,
});

export const boardSetSortOrderRpc = defineRpc({
  name: "matter.board.set-sort-order",
  input: z.object({
    workspaceId: z.string().min(1),
    orderedAgentIds: z.array(z.string().min(1)),
    orderedMatterIds: z.array(z.string().min(1)).optional(),
  }),
  output: workspaceBoardSnapshotSchema,
});

export const boardSendMessageRpc = defineRpc({
  name: "matter.board.send-message",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    message: z.string().min(1),
    matterId: z.string().min(1).optional(),
    adoptRecommendation: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    deliveryMode: z.enum(["queue", "default"]),
    error: z.string().nullable(),
  }),
});

const boardResolutionInputSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  matterId: z.string().min(1).optional(),
  expectedResolutionToken: z.string().min(1).optional(),
  focusedAgentId: z.string().nullable().optional(),
});
export type BoardResolutionInput = z.infer<typeof boardResolutionInputSchema>;
const boardResolutionResultSchema = z.union([
  workspaceBoardSnapshotSchema,
  z.object({ issue: z.literal("stale") }),
]);

export const boardClearAttentionRpc = defineRpc({
  name: "matter.board.clear-attention",
  input: boardResolutionInputSchema,
  output: boardResolutionResultSchema,
});

export const boardToggleMatterHiddenRpc = defineRpc({
  name: "matter.board.toggle-hidden",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    matterId: z.string().min(1).optional(),
    hidden: z.boolean(),
  }),
  output: workspaceBoardSnapshotSchema,
});

export const boardRestoreAllHiddenRpc = defineRpc({
  name: "matter.board.restore-hidden",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: workspaceBoardSnapshotSchema,
});

export const boardCompleteMatterRpc = defineRpc({
  name: "matter.board.complete-matter",
  input: boardResolutionInputSchema,
  output: boardResolutionResultSchema,
});

const matterActionFailureSchema = z.object({
  issue: z.enum(["sessionMissing", "pendingApproval", "stillRunning", "restoreNotConfirmed", "actionFailed"]),
  title: z.string().optional(),
  details: z.array(z.string()).optional(),
});
export type MatterActionFailure = z.infer<typeof matterActionFailureSchema>;

export const boardArchiveMatterRpc = defineRpc({
  name: "matter.board.archive-matter",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    matterId: z.string().min(1).optional(),
  }),
  output: z.union([workspaceBoardSnapshotSchema, matterActionFailureSchema]),
});

export const boardUnarchiveMatterRpc = defineRpc({
  name: "matter.board.unarchive-matter",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    matterId: z.string().min(1).optional(),
  }),
  output: z.union([workspaceBoardSnapshotSchema, matterActionFailureSchema]),
});

export const boardStopMatterRpc = defineRpc({
  name: "matter.board.stop-matter",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    matterId: z.string().min(1).optional(),
    expectedTurns: z.record(z.string(), z.string()).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    stoppedCount: z.number().int().min(0),
    failedCount: z.number().int().min(0),
    skippedCount: z.number().int().min(0).optional(),
    stoppedAgentIds: z.array(z.string()),
    failedAgentIds: z.array(z.string()).optional(),
    snapshot: workspaceBoardSnapshotSchema.optional(),
  }),
});

export const globalWorkspaceSignalSchema = z.object({
  workspaceId: z.string(),
  attentionCount: z.number().int().min(0),
  approvalCount: z.number().int().min(0),
  decisionCount: z.number().int().min(0),
  errorCount: z.number().int().min(0),
  workingCount: z.number().int().min(0),
  reviewCount: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
  topReason: z.string().nullable(),
  topMatterTitle: z.string().nullable(),
  updatedAt: z.string(),
});
export type GlobalWorkspaceSignal = z.infer<typeof globalWorkspaceSignalSchema>;

export const globalInboxItemSchema = z.object({
  itemId: z.string(),
  kind: z.enum(["approval", "error", "decision", "review"]),
  workspaceId: z.string(),
  targetWorkspaceId: z.string(),
  agentId: z.string(),
  matterId: z.string().nullable(),
  matterTitle: z.string(),
  agentTitle: z.string(),
  summary: z.string(),
  detail: z.string().nullable().optional(),
  recommendation: z.string().nullable().optional(),
  permissionId: z.string().nullable().optional(),
  permissionLabel: z.string().nullable().optional(),
  resolutionToken: z.string().nullable().optional(),
  verificationStatus: verificationStatusSchema.optional(),
  changedFileCount: z.number().int().min(0).optional(),
  testSummary: z.string().nullable().optional(),
  isPeerWorkerGroup: z.boolean().optional(),
  parentAgentId: z.string().nullable().optional(),
  updatedAt: z.string(),
});
export type GlobalInboxItem = z.infer<typeof globalInboxItemSchema>;

export const globalInboxSnapshotSchema = z.object({
  updatedAt: z.string(),
  revision: z.number().int().nonnegative(),
  workspaces: z.array(globalWorkspaceSignalSchema),
  items: z.array(globalInboxItemSchema),
});
export type GlobalInboxSnapshot = z.infer<typeof globalInboxSnapshotSchema>;

export const boardGlobalInboxRpc = defineRpc({
  name: "matter.board.global-inbox",
  input: z.object({}).optional(),
  output: globalInboxSnapshotSchema,
});

export const boardGlobalInboxSubscribeContract = defineSubscription({
  name: "matter.board.global-inbox.subscribe",
  input: z.object({}).optional(),
  event: globalInboxSnapshotSchema,
});

export const boardRespondPermissionRpc = defineRpc({
  name: "matter.board.respond-permission",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    requestId: z.string().min(1),
    behavior: z.enum(["allow", "deny"]),
    expectedLabel: z.string().optional(),
    expectedDescription: z.string().optional(),
    message: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    issue: z.enum(["stale", "sessionMissing", "actionFailed"]).optional(),
    error: z.string().nullable().optional(),
  }),
});

export const boardAcceptDeliverableRpc = defineRpc({
  name: "matter.board.accept-deliverable",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    matterId: z.string().min(1).optional(),
    resultId: z.string().min(1).optional(),
    decision: acceptanceDecisionSchema,
    note: z.string().max(1000).optional(),
    completeMatter: z.boolean().optional(),
    expectedResolutionToken: z.string().min(1).optional(),
    focusedAgentId: z.string().nullable().optional(),
  }),
  output: z.union([
    workspaceBoardSnapshotSchema,
    z.object({ issue: z.literal("stale") }),
    z.object({ issue: z.literal("actionFailed"), error: z.string().nullable().optional() }),
  ]),
});

export {
  acceptanceDecisionSchema,
  deliverableEvidenceSchema,
  verificationStatusSchema,
  type AcceptanceDecision,
  type DeliverableEvidence,
  type VerificationStatus,
};

export const boardUpdateMatterRpc = defineRpc({
  name: "matter.board.update-matter",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    matterId: z.string().min(1).optional(),
    title: z.string().nullable().optional(),
    stage: z.string().nullable().optional(),
    summary: z.string().nullable().optional(),
    progress: z.number().min(0).max(100).nullable().optional(),
    status: matterReportStatusSchema.nullable().optional(),
    needsUser: z.boolean().optional(),
    needsUserReason: z.string().nullable().optional(),
    recommendation: z.string().nullable().optional(),
  }),
  output: workspaceBoardSnapshotSchema,
});

export const subrepoDiffFileStatusSchema = z.enum([
  "modified",
  "added",
  "deleted",
  "renamed",
  "untracked",
]);
export type SubrepoDiffFileStatus = z.infer<typeof subrepoDiffFileStatusSchema>;

export const subrepoDiffFileSchema = z.object({
  path: z.string(),
  workspacePath: z.string(),
  status: subrepoDiffFileStatusSchema,
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  patch: z.string(),
  truncated: z.boolean().optional(),
});
export type SubrepoDiffFile = z.infer<typeof subrepoDiffFileSchema>;

export const boardInspectDiffOutputSchema = z.object({
  mode: z.enum(["host_native", "subrepo_fallback", "unavailable"]),
  workspaceCwd: z.string().nullable(),
  repoPath: z.string().nullable(),
  branch: z.string().nullable(),
  hasCommits: z.boolean(),
  reason: z.string().nullable(),
  totalAdditions: z.number().int().min(0),
  totalDeletions: z.number().int().min(0),
  truncated: z.boolean(),
  files: z.array(subrepoDiffFileSchema),
  resolvedFiles: z.record(z.string(), z.string()),
});
export type BoardInspectDiffOutput = z.infer<typeof boardInspectDiffOutputSchema>;

export const boardInspectDiffRpc = defineRpc({
  name: "matter.board.inspect-diff",
  input: z.object({
    workspaceId: z.string().min(1),
    candidateFiles: z.array(z.string().min(1)).max(50).optional(),
    repoPath: z.string().min(1).optional(),
    scope: z.enum(["all", "evidence"]).optional(),
  }),
  output: boardInspectDiffOutputSchema,
});

export const boardResolveFileOutputSchema = z.object({
  hasNestedSubrepos: z.boolean(),
  found: z.boolean(),
  directHit: z.boolean(),
  workspacePath: z.string().nullable(),
  subrepoPrefix: z.string().nullable(),
  lineStart: z.number().int().min(1).nullable(),
  column: z.number().int().min(1).nullable(),
});
export type BoardResolveFileOutput = z.infer<typeof boardResolveFileOutputSchema>;

export const boardResolveFileRpc = defineRpc({
  name: "matter.board.resolve-file",
  input: z.object({
    workspaceId: z.string().min(1),
    filePath: z.string().max(1024).optional(),
  }),
  output: boardResolveFileOutputSchema,
});

export const providerThinkingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
});
export type ProviderThinkingOption = z.infer<typeof providerThinkingOptionSchema>;

export const providerModelOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  isSelectable: z.boolean().optional(),
  thinkingOptions: z.array(providerThinkingOptionSchema).default([]),
  defaultThinkingOptionId: z.string().nullable().default(null),
});
export type ProviderModelOption = z.infer<typeof providerModelOptionSchema>;

export const providerModeOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
export type ProviderModeOption = z.infer<typeof providerModeOptionSchema>;

export const providerControlOptionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("toggle"),
    key: z.string(),
    label: z.string(),
    description: z.string().optional(),
    defaultValue: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("select"),
    key: z.string(),
    label: z.string(),
    description: z.string().optional(),
    defaultValue: z.string().optional(),
    choices: z.array(
      z.object({
        value: z.string(),
        label: z.string(),
        description: z.string().optional(),
      }),
    ),
  }),
]);
export type ProviderControlOption = z.infer<typeof providerControlOptionSchema>;

export const providerEntryOptionSchema = z.object({
  provider: z.string(),
  label: z.string(),
  available: z.boolean(),
  error: z.string().nullable().default(null),
});
export type ProviderEntryOption = z.infer<typeof providerEntryOptionSchema>;

export const boardListProviderOptionsRpc = defineRpc({
  name: "matter.board.provider-options",
  input: z.object({
    provider: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    modeId: z.string().nullable().optional(),
    thinkingOptionId: z.string().nullable().optional(),
    features: z.record(z.string(), z.union([z.boolean(), z.string()])).optional(),
    cwd: z.string().optional(),
  }),
  output: z.object({
    providers: z.array(providerEntryOptionSchema),
    selectedProvider: z.string().nullable(),
    models: z.array(providerModelOptionSchema),
    modes: z.array(providerModeOptionSchema),
    controls: z.array(providerControlOptionSchema),
    effectiveOptions: z.record(z.string(), z.union([z.boolean(), z.string()])),
    error: z.string().nullable(),
  }),
});

export const subagentResultKind = "matter-subagent-result";
export const subagentResultVersion = 1;

export const subagentBatchEntrySchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  matterId: z.string().nullable().optional(),
  resultId: z.string().optional(),
  title: z.string(),
  titleMessage: generatedMessage,
  provider: z.string(),
  model: z.string().nullable(),
  outcome: z.enum(["completed", "failed"]),
  turnOutcome: turnOutcomeSchema.optional(),
  headline: z.string(),
  headlineMessage: generatedMessage,
  excerpt: z.string(),
  excerptMessage: generatedMessage,
  durationMs: z.number().int().min(0).nullable().optional(),
  finishedAt: z.string(),
  evidence: deliverableEvidenceSchema.optional(),
});
export type SubagentBatchEntry = z.infer<typeof subagentBatchEntrySchema>;

export const subagentResultSchema = subagentBatchEntrySchema.extend({
  /** Present on unified batch completion tree cards (Scheme A). */
  batchId: z.string().optional(),
  entries: z.array(subagentBatchEntrySchema).optional(),
  results: z.array(deliveryResultSchema).optional(),
  acceptance: matterAcceptanceSummarySchema.optional(),
  isPeerWorkerGroup: z.boolean().optional(),
});
export type SubagentResultPayload = z.infer<typeof subagentResultSchema>;
