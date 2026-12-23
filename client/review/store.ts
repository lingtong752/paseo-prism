import { defineSettings } from "@getpaseo/plugin";
import type { PluginI18n, PluginPaseoApi } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { z } from "zod";
import {
  publishReviewCardRpc,
  reviewDiffScopeSchema,
  workspaceDiffRpc,
  type ReviewDiffScope,
  type ReviewResultPayload,
} from "../../shared/contracts";
import { extractAssistantReplies, normalizeProviderModel } from "../companion/model";
import { reviewMessages, type ReviewErrorMessage, type ReviewSummaryMessage, type ReviewTranslation } from "./messages";
import { buildReviewPrompt, parseReviewFindings, reviewSourceKey } from "./model";

export const reviewPreferencesSchema = z.object({
  providerModel: z.string().nullable().default(null),
  modelLabel: z.string().default("跟随主会话"),
  lastScope: reviewDiffScopeSchema.default("uncommitted"),
});

export type ReviewPreferences = z.output<typeof reviewPreferencesSchema>;
export const defaultReviewPreferences: ReviewPreferences = reviewPreferencesSchema.parse({});

export const reviewPreferencesSettings = defineSettings({
  id: "review_preferences",
  scope: "device",
  version: 1,
  schema: reviewPreferencesSchema,
});

// Lightweight in-memory tracking of active background reviews per parent agentId.
const activeReviews = new Map<string, { cardId: string; reviewerId?: string; cancelled: boolean }>();
const listeners = new Set<() => void>();

function emitChange() {
  for (const listener of listeners) listener();
}

export function isReviewRunning(agentId: string): boolean {
  return activeReviews.has(agentId);
}

export function useIsReviewRunning(agentId: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => activeReviews.has(agentId),
  );
}

export function cancelActiveReview(agentId: string) {
  const entry = activeReviews.get(agentId);
  if (!entry) return;
  entry.cancelled = true;
  emitChange();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RunInlineReviewInput {
  readonly agentId: string;
  readonly workspaceId: string;
  readonly scope: ReviewDiffScope;
  readonly providerModel: string | null;
  readonly modelLabel: string;
  readonly paseo: PluginPaseoApi;
  readonly i18n?: PluginI18n;
  readonly translation?: ReviewTranslation;
  readonly fetchDiff: (
    input: z.input<typeof workspaceDiffRpc.input>,
  ) => Promise<z.output<typeof workspaceDiffRpc.output>>;
  readonly publishCard: (
    input: z.input<typeof publishReviewCardRpc.input>,
  ) => Promise<z.output<typeof publishReviewCardRpc.output>>;
}

export async function runInlineReview(input: RunInlineReviewInput): Promise<void> {
  const { agentId, workspaceId, scope, providerModel, modelLabel, paseo, fetchDiff, publishCard, i18n, translation } = input;
  const t: ReviewTranslation["t"] | undefined = i18n
    ? (key, ...args) => i18n.t(reviewMessages, key, ...args)
    : translation?.t;
  const fallback = reviewMessages.resources.en;
  if (activeReviews.has(agentId)) {
    throw new Error(t?.("alreadyRunning") ?? fallback.alreadyRunning);
  }

  const diffData = await fetchDiff({ workspaceId, scope });
  if (!diffData.isGitRepo) {
    const key = diffData.workspaceMissing ? "workspaceMissing" : "diffUnavailable";
    throw new Error(t?.(key) ?? fallback[key]);
  }
  if (!diffData.diff.trim()) {
    const key = scope === "branch" ? "branchNoDiff" : "noDiff";
    throw new Error(t?.(key) ?? fallback[key]);
  }

  const sourceRef = await paseo.agents.ref(agentId).refresh();
  const sourceAgent = sourceRef?.agent;
  if (!sourceAgent || sourceAgent.archivedAt || sourceAgent.status === "closed") {
    throw new Error(t?.("mainUnavailable") ?? fallback.mainUnavailable);
  }

  const useCrossModel = Boolean(providerModel);
  const resolvedProviderSpec =
    providerModel ||
    normalizeProviderModel(sourceAgent.provider, sourceAgent.model, sourceAgent.runtimeInfo?.model);
  const resolvedModelLabel = useCrossModel
    ? modelLabel
    : t?.("sameMainModel", { provider: sourceAgent.provider }) ?? sourceAgent.provider;

  const cardId = `review-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const state = { cardId, reviewerId: undefined as string | undefined, cancelled: false };
  activeReviews.set(agentId, state);
  emitChange();

  const publish = (data: ReviewResultPayload) => publishCard({
    agentId,
    id: cardId,
    data: useCrossModel ? data : { ...data, mainProvider: sourceAgent.provider },
  });
  const withSummary = (key: Exclude<ReviewSummaryMessage, "summaryCount">) => ({
    summaryMessage: key,
    summary: t?.(key) ?? fallback[key],
  });
  const withError = (key: ReviewErrorMessage) => ({
    errorMessage: key,
    error: t?.(key) ?? fallback[key],
  });

  try {
    await publish({
      status: "running",
      scope: diffData.scope,
      branch: diffData.branch,
      baseRef: diffData.baseRef,
      fileCount: diffData.fileCount,
      modelLabel: resolvedModelLabel,
      ...withSummary("scanning"),
      findings: [],
    });

    const reviewer = await paseo.workspaces.ref(workspaceId).agents.create({
      parent: agentId,
      background: true,
      config: {
        provider: resolvedProviderSpec,
        ...(useCrossModel
          ? {}
          : {
              modeId: sourceAgent.currentModeId ?? sourceAgent.runtimeInfo?.modeId ?? undefined,
              thinkingOptionId: sourceAgent.thinkingOptionId ?? undefined,
              options: sourceAgent.options,
            }),
      },
      title: t?.("reviewAgentTitle", {
        branch: diffData.branch ?? t("currentChanges"),
      }) ?? `AI review · ${diffData.branch ?? fallback.currentChanges}`,
      metadata: { [reviewSourceKey]: agentId },
    });
    state.reviewerId = reviewer.id;

    if (state.cancelled) {
      await paseo.agents.ref(reviewer.id).archive().catch(() => {});
      await publish({
        status: "error",
        scope: diffData.scope,
        branch: diffData.branch,
        baseRef: diffData.baseRef,
        fileCount: diffData.fileCount,
        modelLabel: resolvedModelLabel,
        reviewerAgentId: reviewer.id,
        ...withSummary("cancelled"),
        findings: [],
        ...withError("cancelledDetail"),
      });
      return;
    }

    const prompt = buildReviewPrompt({
      branch: diffData.branch,
      baseRef: diffData.baseRef,
      scope: diffData.scope,
      stat: diffData.stat,
      diff: diffData.diff,
      truncated: diffData.truncated,
      locale: i18n?.locale ?? translation?.locale ?? "en",
    });
    await reviewer.send(prompt);

    // Poll cleanly with incremental backoff until reviewer settles.
    const deadline = Date.now() + 180_000;
    let settled = false;
    let pollAttempt = 0;
    let consecutiveEmptyIdle = 0;
    const MAX_CONSECUTIVE_EMPTY_IDLE = 8;

    while (Date.now() < deadline) {
      if (state.cancelled) {
        await paseo.agents.ref(reviewer.id).archive().catch(() => {});
        await publish({
          status: "error",
          scope: diffData.scope,
          branch: diffData.branch,
          baseRef: diffData.baseRef,
          fileCount: diffData.fileCount,
          modelLabel: resolvedModelLabel,
          reviewerAgentId: reviewer.id,
          ...withSummary("cancelled"),
          findings: [],
          ...withError("cancelledDetail"),
        });
        return;
      }

      const backoffMs = Math.min(2_000, 350 + pollAttempt * 200);
      pollAttempt += 1;
      await sleep(backoffMs);

      const snapshot = await paseo.agents.ref(reviewer.id).refresh().catch(() => null);
      const status = snapshot?.agent?.status;
      if (status === "error" || status === "closed") {
        await publish({
          status: "error",
          scope: diffData.scope,
          branch: diffData.branch,
          baseRef: diffData.baseRef,
          fileCount: diffData.fileCount,
          modelLabel: resolvedModelLabel,
          reviewerAgentId: reviewer.id,
          ...withSummary("sessionError"),
          findings: [],
          ...withError("sessionErrorDetail"),
        });
        return;
      }
      if (status === "idle") {
        const timeline = await paseo.agents
          .ref(reviewer.id)
          .timeline.refetch({ direction: "tail", projection: "projected", limit: 20 })
          .catch(() => null);
        const [latest] = timeline && !timeline.error ? extractAssistantReplies(timeline.entries) : [];
        if (latest) {
          const parsed = parseReviewFindings(latest.text, t);
          await publish({
            status: "completed",
            scope: diffData.scope,
            branch: diffData.branch,
            baseRef: diffData.baseRef,
            fileCount: diffData.fileCount,
            modelLabel: resolvedModelLabel,
            reviewerAgentId: reviewer.id,
            summary: parsed.summary,
            ...(parsed.summaryMessage ? { summaryMessage: parsed.summaryMessage } : {}),
            findings: [...parsed.findings],
          });
          settled = true;
          break;
        }
        consecutiveEmptyIdle += 1;
        if (consecutiveEmptyIdle >= MAX_CONSECUTIVE_EMPTY_IDLE) {
          await publish({
            status: "error",
            scope: diffData.scope,
            branch: diffData.branch,
            baseRef: diffData.baseRef,
            fileCount: diffData.fileCount,
            modelLabel: resolvedModelLabel,
            reviewerAgentId: reviewer.id,
            ...withSummary("noResult"),
            findings: [],
            ...withError("noResultDetail"),
          });
          return;
        }
      } else {
        consecutiveEmptyIdle = 0;
      }
    }

    if (!settled) {
      await publish({
        status: "error",
        scope: diffData.scope,
        branch: diffData.branch,
        baseRef: diffData.baseRef,
        fileCount: diffData.fileCount,
        modelLabel: resolvedModelLabel,
        reviewerAgentId: state.reviewerId,
        ...withSummary("timeout"),
        findings: [],
        ...withError("timeoutDetail"),
      });
    }
  } catch (err) {
    await publish({
      status: "error",
      scope: diffData.scope,
      branch: diffData.branch,
      baseRef: diffData.baseRef,
      fileCount: diffData.fileCount,
      modelLabel: resolvedModelLabel,
      reviewerAgentId: state.reviewerId,
      ...withSummary("failed"),
      findings: [],
      ...(err instanceof Error && err.message ? { error: err.message } : withError("unexpectedError")),
    }).catch(() => {});
  } finally {
    if (activeReviews.get(agentId) === state) {
      activeReviews.delete(agentId);
      emitChange();
    }
  }
}
