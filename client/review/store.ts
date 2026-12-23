import { defineSettings } from "@getpaseo/plugin";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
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
  readonly fetchDiff: (
    input: z.input<typeof workspaceDiffRpc.input>,
  ) => Promise<z.output<typeof workspaceDiffRpc.output>>;
  readonly publishCard: (
    input: z.input<typeof publishReviewCardRpc.input>,
  ) => Promise<z.output<typeof publishReviewCardRpc.output>>;
}

export async function runInlineReview(input: RunInlineReviewInput): Promise<void> {
  const { agentId, workspaceId, scope, providerModel, modelLabel, paseo, fetchDiff, publishCard } = input;
  if (activeReviews.has(agentId)) {
    throw new Error("当前会话已有进行中的 AI 审阅。");
  }

  const diffData = await fetchDiff({ workspaceId, scope });
  if (!diffData.isGitRepo) {
    throw new Error("当前工作区不是 Git 仓库，无法自动读取 Diff。");
  }
  if (!diffData.diff.trim()) {
    throw new Error(
      scope === "branch"
        ? "当前分支相对基线没有差异改动需要审阅。"
        : "当前工作区没有未提交改动；如果已 commit，请切换到「全分支」再审阅。",
    );
  }

  const sourceRef = await paseo.agents.ref(agentId).refresh();
  const sourceAgent = sourceRef?.agent;
  if (!sourceAgent || sourceAgent.archivedAt || sourceAgent.status === "closed") {
    throw new Error("主会话当前不可用。");
  }

  const useCrossModel = Boolean(providerModel);
  const resolvedProviderSpec =
    providerModel ||
    normalizeProviderModel(sourceAgent.provider, sourceAgent.model, sourceAgent.runtimeInfo?.model);
  const resolvedModelLabel = useCrossModel ? modelLabel : `${sourceAgent.provider}（同主模型）`;

  const cardId = `review-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const state = { cardId, reviewerId: undefined as string | undefined, cancelled: false };
  activeReviews.set(agentId, state);
  emitChange();

  const publish = (data: ReviewResultPayload) => publishCard({ agentId, id: cardId, data });

  try {
    await publish({
      status: "running",
      scope: diffData.scope,
      branch: diffData.branch,
      baseRef: diffData.baseRef,
      fileCount: diffData.fileCount,
      modelLabel: resolvedModelLabel,
      summary: "独立审阅员正在扫描 Diff…",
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
      title: `AI 审阅 · ${diffData.branch ?? "当前变更"}`,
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
        summary: "已取消本次审阅",
        findings: [],
        error: "用户已手动取消本次独立审阅。",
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
          summary: "已取消本次审阅",
          findings: [],
          error: "用户已手动取消本次独立审阅。",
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
          summary: "审阅会话执行异常",
          findings: [],
          error: "审阅会话提前出错或关闭，可点击查看原对话排查。",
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
          const parsed = parseReviewFindings(latest.text);
          await publish({
            status: "completed",
            scope: diffData.scope,
            branch: diffData.branch,
            baseRef: diffData.baseRef,
            fileCount: diffData.fileCount,
            modelLabel: resolvedModelLabel,
            reviewerAgentId: reviewer.id,
            summary: parsed.summary,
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
            summary: "审阅员未返回有效结果",
            findings: [],
            error: "审阅会话已回到空闲状态但未输出审阅内容，可点击查看原对话排查。",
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
        summary: "审阅超时",
        findings: [],
        error: "审阅超过 3 分钟仍未完成，可点查看原对话继续跟踪。",
      });
    }
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : "独立审阅执行发生异常。";
    await publish({
      status: "error",
      scope: diffData.scope,
      branch: diffData.branch,
      baseRef: diffData.baseRef,
      fileCount: diffData.fileCount,
      modelLabel: resolvedModelLabel,
      reviewerAgentId: state.reviewerId,
      summary: "独立审阅执行失败",
      findings: [],
      error: message,
    }).catch(() => {});
  } finally {
    if (activeReviews.get(agentId) === state) {
      activeReviews.delete(agentId);
      emitChange();
    }
  }
}
