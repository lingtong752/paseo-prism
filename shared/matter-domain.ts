import { z } from "zod";
import {
  executionStateSchema,
  matterAttentionKindSchema,
  type ExecutionState,
} from "./matter-state.ts";
import { completedSpan } from "./matter-timing.ts";

export const MATTER_ID_LABEL = "matter.id";
export const MATTER_ROLE_LABEL = "matter.role";
export const MATTER_TITLE_LABEL = "matter.title";
export const MATTER_ROOT_AGENT_ID_LABEL = "matter.root_agent_id";
export const MATTER_PARENT_LEAD_ID_LABEL = "matter.parent_lead_id";

export const turnOutcomeSchema = z.enum(["completed", "failed", "canceled"]);
export type TurnOutcome = z.infer<typeof turnOutcomeSchema>;

export const verificationStatusSchema = z.enum(["passed", "failed", "unverified"]);
export type VerificationStatus = z.infer<typeof verificationStatusSchema>;

export const deliverableEvidenceSchema = z.object({
  changedFiles: z.array(z.string()).default([]),
  commands: z.array(z.string()).default([]),
  testSummary: z.string().nullable().default(null),
  verificationStatus: verificationStatusSchema.default("unverified"),
});
export type DeliverableEvidence = z.infer<typeof deliverableEvidenceSchema>;

export const acceptanceDecisionSchema = z.enum(["accepted", "returned"]);
export type AcceptanceDecision = z.infer<typeof acceptanceDecisionSchema>;

export const domainGeneratedMessageSchema = z.object({
  key: z.string(),
  values: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});

export const turnRecordSchema = z.object({
  turnId: z.string().nullable(),
  agentId: z.string(),
  matterId: z.string().nullable(),
  batchId: z.string().nullable(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  outcome: turnOutcomeSchema.nullable(),
  durationMs: z.number().int().min(0).nullable(),
});
export type TurnRecord = z.infer<typeof turnRecordSchema>;

export const agentExecutionSchema = z.object({
  agentId: z.string(),
  matterId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  parentAgentId: z.string().nullable(),
  role: z.enum(["root", "lead", "worker", "normal"]),
  title: z.string(),
  titleMessage: domainGeneratedMessageSchema.optional(),
  provider: z.string(),
  model: z.string().nullable(),
  modeId: z.string().nullable(),
  executionState: executionStateSchema,
  runtimeStatus: z.enum(["initializing", "idle", "running", "error", "closed"]),
  attentionKind: matterAttentionKindSchema,
  pendingPermissionCount: z.number().int().min(0),
  lastError: z.string().nullable(),
  archived: z.boolean(),
  currentTurn: turnRecordSchema.nullable(),
  waveIndex: z.number().int().min(1).optional(),
});
export type AgentExecution = z.infer<typeof agentExecutionSchema>;

export const executionBatchSchema = z.object({
  batchId: z.string(),
  matterId: z.string().nullable(),
  parentAgentId: z.string(),
  waveIndex: z.number().int().min(1),
  agentIds: z.array(z.string()),
  status: z.enum(["running", "settled"]),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  wallDurationMs: z.number().int().min(0).nullable(),
  completedCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  canceledCount: z.number().int().min(0),
});
export type ExecutionBatch = z.infer<typeof executionBatchSchema>;

export const deliveryResultSchema = z.object({
  resultId: z.string(),
  matterId: z.string().nullable(),
  batchId: z.string().nullable(),
  agentId: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  titleMessage: domainGeneratedMessageSchema.optional(),
  provider: z.string(),
  model: z.string().nullable(),
  outcome: turnOutcomeSchema,
  headline: z.string(),
  headlineMessage: domainGeneratedMessageSchema.optional(),
  excerpt: z.string(),
  excerptMessage: domainGeneratedMessageSchema.optional(),
  durationMs: z.number().int().min(0).nullable(),
  finishedAt: z.string(),
  acceptedAt: z.string().nullable().optional(),
  evidence: deliverableEvidenceSchema.optional(),
  acceptanceDecision: acceptanceDecisionSchema.nullable().optional(),
  acceptanceNote: z.string().nullable().optional(),
});
export type DeliveryResult = z.infer<typeof deliveryResultSchema>;

export const matterAcceptanceSummarySchema = z.object({
  executorCount: z.number().int().min(0),
  activeExecutorCount: z.number().int().min(0),
  completedExecutorCount: z.number().int().min(0),
  failedExecutorCount: z.number().int().min(0),
  canceledExecutorCount: z.number().int().min(0),
  batchCount: z.number().int().min(0),
  resultCount: z.number().int().min(0),
  wallDurationMs: z.number().int().min(0).nullable(),
  readyForAcceptance: z.boolean(),
  changedFileCount: z.number().int().min(0).optional(),
  verificationStatus: verificationStatusSchema.optional(),
  returnedCount: z.number().int().min(0).optional(),
});
export type MatterAcceptanceSummary = z.infer<typeof matterAcceptanceSummarySchema>;

function isActiveExecutionState(state: ExecutionState): boolean {
  return state === "running" || state === "waiting_approval" || state === "waiting_decision";
}

export function buildMatterAcceptanceSummary(input: {
  readonly executors: readonly AgentExecution[];
  readonly batches: readonly ExecutionBatch[];
  readonly results: readonly DeliveryResult[];
  readonly hasBlockingAttention: boolean;
  readonly archived: boolean;
  readonly nowMs?: number;
}): MatterAcceptanceSummary {
  const { executors, batches, results, hasBlockingAttention, archived, nowMs = Date.now() } = input;
  let activeExecutorCount = 0;
  let completedExecutorCount = 0;
  let failedExecutorCount = 0;
  let canceledExecutorCount = 0;

  const ranges: Array<{ start: number | null; end: number | null }> = [];

  for (const executor of executors) {
    if (isActiveExecutionState(executor.executionState)) {
      activeExecutorCount += 1;
    } else if (executor.executionState === "error") {
      failedExecutorCount += 1;
    } else if (executor.executionState === "canceled") {
      canceledExecutorCount += 1;
    } else {
      completedExecutorCount += 1;
    }

    if (
      executor.currentTurn?.outcome != null &&
      executor.currentTurn.startedAt &&
      executor.currentTurn.endedAt
    ) {
      const start = Date.parse(executor.currentTurn.startedAt);
      const end = Date.parse(executor.currentTurn.endedAt);
      if (Number.isFinite(start) && Number.isFinite(end)) {
        ranges.push({ start, end });
      }
    }
  }

  for (const batch of batches) {
    if (batch.status !== "settled" || !batch.endedAt) continue;
    const end = Date.parse(batch.endedAt);
    if (!Number.isFinite(end)) continue;
    const start =
      batch.wallDurationMs != null
        ? end - batch.wallDurationMs
        : batch.startedAt
          ? Date.parse(batch.startedAt)
          : NaN;
    ranges.push({ start: Number.isFinite(start) ? start : null, end });
  }

  for (const result of results) {
    const end = Date.parse(result.finishedAt);
    if (Number.isFinite(end)) {
      const start = result.durationMs == null ? null : end - result.durationMs;
      ranges.push({ start, end });
    }
  }

  const wallDurationMs = activeExecutorCount === 0 && ranges.length > 0
    ? completedSpan(ranges, nowMs)
    : null;

  const hasSettledWork = results.length > 0 || completedExecutorCount > 0;
  const readyForAcceptance =
    !archived &&
    !hasBlockingAttention &&
    activeExecutorCount === 0 &&
    failedExecutorCount === 0 &&
    hasSettledWork;

  const uniqueFiles = new Set<string>();
  let passedEvidenceCount = 0;
  let failedEvidenceCount = 0;
  let returnedCount = 0;
  for (const result of results) {
    if (result.acceptanceDecision === "returned") returnedCount += 1;
    const evidence = result.evidence;
    if (!evidence) continue;
    for (const filePath of evidence.changedFiles) {
      if (filePath.trim()) uniqueFiles.add(filePath.trim());
    }
    if (evidence.verificationStatus === "failed") failedEvidenceCount += 1;
    else if (evidence.verificationStatus === "passed") passedEvidenceCount += 1;
  }
  const verificationStatus: VerificationStatus | undefined =
    failedEvidenceCount > 0
      ? "failed"
      : passedEvidenceCount > 0
        ? "passed"
        : results.some((result) => Boolean(result.evidence))
          ? "unverified"
          : undefined;

  return {
    executorCount: executors.length,
    activeExecutorCount,
    completedExecutorCount,
    failedExecutorCount,
    canceledExecutorCount,
    batchCount: batches.length,
    resultCount: results.length,
    wallDurationMs: wallDurationMs !== null ? Math.round(wallDurationMs) : null,
    readyForAcceptance,
    ...(uniqueFiles.size > 0 ? { changedFileCount: uniqueFiles.size } : {}),
    ...(verificationStatus ? { verificationStatus } : {}),
    ...(returnedCount > 0 ? { returnedCount } : {}),
  };
}
