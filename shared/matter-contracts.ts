import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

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
  rootAgentId: z.string().nullable(),
  workspaceId: z.string(),
  title: z.string(),
  titleMessage: generatedMessage,
  status: matterCardStatusSchema,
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
  hasRunningDescendant: z.boolean(),
  subagents: z.array(matterSubagentItemSchema),
  batchMembers: z.array(matterSubagentItemSchema).optional(),
  ...turnFields,
});
export type MatterCard = z.infer<typeof matterCardSchema>;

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
  errorCount: z.number().int().min(0),
  workingCount: z.number().int().min(0),
  reviewCount: z.number().int().min(0),
  doneCount: z.number().int().min(0),
  archivedCount: z.number().int().min(0),
  hiddenDoneCount: z.number().int().min(0),
  attentionCount: z.number().int().min(0),
});
export type BoardSummary = z.infer<typeof boardSummarySchema>;

export const workspaceBoardSnapshotSchema = z.object({
  workspaceId: z.string(),
  updatedAt: z.string(),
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
  }),
  output: workspaceBoardSnapshotSchema,
});

export const boardSendMessageRpc = defineRpc({
  name: "matter.board.send-message",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    message: z.string().min(1),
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
  expectedResolutionToken: z.string().min(1).optional(),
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
  issue: z.enum(["sessionMissing", "pendingApproval", "stillRunning", "restoreNotConfirmed", "actionFailed", "skillMissing"]),
  title: z.string().optional(),
  details: z.array(z.string()).optional(),
});
export type MatterActionFailure = z.infer<typeof matterActionFailureSchema>;

export const boardArchiveMatterRpc = defineRpc({
  name: "matter.board.archive-matter",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  output: z.union([workspaceBoardSnapshotSchema, matterActionFailureSchema]),
});

export const boardUnarchiveMatterRpc = defineRpc({
  name: "matter.board.unarchive-matter",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  output: z.union([workspaceBoardSnapshotSchema, matterActionFailureSchema]),
});

export const boardUpdateMatterRpc = defineRpc({
  name: "matter.board.update-matter",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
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

export const skillTargetStateSchema = z.enum(["missing", "current", "outdated", "foreign"]);
export type SkillTargetState = z.infer<typeof skillTargetStateSchema>;

export const skillTargetStatusSchema = z.object({
  id: z.string(),
  label: z.string(),
  path: z.string(),
  state: skillTargetStateSchema,
});
export type SkillTargetStatus = z.infer<typeof skillTargetStatusSchema>;

export const boardSkillStatusRpc = defineRpc({
  name: "matter.board.skill.status",
  input: z.object({}),
  output: z.object({
    skillName: z.string(),
    sourceVersion: z.string(),
    targets: z.array(skillTargetStatusSchema),
  }),
});

export const boardSkillInstallRpc = defineRpc({
  name: "matter.board.skill.install",
  input: z.object({
    mode: z.enum(["install", "update"]).default("install"),
  }),
  output: z.union([z.object({
    skillName: z.string(),
    sourceVersion: z.string(),
    installedCount: z.number().int().min(0),
    updatedCount: z.number().int().min(0),
    skippedForeignCount: z.number().int().min(0),
    targets: z.array(skillTargetStatusSchema),
  }), matterActionFailureSchema]),
});

export const boardSkillReadRpc = defineRpc({
  name: "matter.board.skill.read",
  input: z.object({}),
  output: z.object({
    skillName: z.string(),
    sourceVersion: z.string(),
    markdown: z.string(),
  }),
});

export const subagentResultKind = "matter-subagent-result";
export const subagentResultVersion = 1;

export const subagentBatchEntrySchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  titleMessage: generatedMessage,
  provider: z.string(),
  model: z.string().nullable(),
  outcome: z.enum(["completed", "failed"]),
  headline: z.string(),
  headlineMessage: generatedMessage,
  excerpt: z.string(),
  excerptMessage: generatedMessage,
  durationMs: z.number().int().min(0).nullable().optional(),
  finishedAt: z.string(),
});
export type SubagentBatchEntry = z.infer<typeof subagentBatchEntrySchema>;

export const subagentResultSchema = subagentBatchEntrySchema.extend({
  /** Present on unified batch completion tree cards (Scheme A). */
  batchId: z.string().optional(),
  entries: z.array(subagentBatchEntrySchema).optional(),
});
export type SubagentResultPayload = z.infer<typeof subagentResultSchema>;
