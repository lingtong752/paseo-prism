import type { PaseoApi } from "../paseo-types.ts";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  boardArchiveMatterRpc,
  boardAttentionRpc,
  boardClearAttentionRpc,
  boardCompleteMatterRpc,
  boardGetRpc,
  boardListProviderOptionsRpc,
  boardRestoreAllHiddenRpc,
  boardSendMessageRpc,
  boardSetSortModeRpc,
  boardSetSortOrderRpc,
  boardSetWorkspacePrefsRpc,
  boardSkillInstallRpc,
  boardSkillReadRpc,
  boardSkillStatusRpc,
  boardSubscribeContract,
  boardToggleMatterHiddenRpc,
  boardUnarchiveMatterRpc,
  boardUpdateMatterRpc,
  subagentResultKind,
  subagentResultVersion,
  type MatterGeneratedMessage,
  type SubagentBatchEntry,
  type WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts.ts";
import {
  DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
  matterOrchestrationSettings,
  normalizeOrchestrationSettings,
  type MatterOrchestrationSettings,
} from "../../shared/matter-settings.ts";
import {
  extractCompletionConclusion,
  RunningActivityProbe,
  type LiveActivity,
} from "./activity-probe.ts";
import { MatterActionError } from "./action-error.ts";
import { archiveMatterWithPaseo, unarchiveMatterWithPaseo } from "./archive-linkage.ts";
import {
  buildWorkspaceBoardSnapshot,
  extractParentId,
  fetchWorkspaceAgents,
  hasActiveSiblingSubagents,
  isCompanionHelperAgent,
  shouldSuppressCompletionCard,
} from "./board-engine.ts";
import { listProviderOptions } from "./provider-options.ts";
import {
  getSkillStatus,
  installOrUpdateSkill,
  readBundledSkillMarkdown,
  resetCachedPaseoPluginDir,
} from "./skill-installer.ts";
import { MatterBoardStore } from "./store.ts";
import {
  attachMatterToolsHook,
  cacheAgentSnapshotsMeta,
  sendMessageWithQueueFallback,
} from "./tools.ts";

interface WorkspaceSubscriber {
  id: string;
  workspaceId: string;
  focusedAgentId: string | null;
  paseo: PaseoApi;
  push(snapshot: WorkspaceBoardSnapshot): Promise<void>;
  signal: AbortSignal;
  lastDigest: string | null;
}

async function reportActionFailure<Output>(action: () => Promise<Output>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof MatterActionError) return error.failure;
    throw error;
  }
}

function digestSnapshot(snapshot: WorkspaceBoardSnapshot): string {
  const { updatedAt: _ignored, ...stable } = snapshot;
  return JSON.stringify(stable);
}

/**
 * Registers the fused matter-board server engine inside paseo-companion:
 * - Strictly filters out companion side chats & AI reviewers (`isCompanionHelperAgent`)
 * - Auto-syncs bundled `skills/matter-board` on startup without overwriting foreign user skills
 * - Honors the host-scoped `enableOrchestration` switch (off by default for zero token bloat)
 */
export function registerMatterBoardServer(server: PluginServerContext): () => Promise<void> {
  const store = new MatterBoardStore();
  void store.ensureLoaded();

  let cachedOrchestrationSettings: MatterOrchestrationSettings =
    normalizeOrchestrationSettings(DEFAULT_MATTER_ORCHESTRATION_SETTINGS);
  const orchestrationSettings = server.registerSettings(matterOrchestrationSettings);

  const applySettingsState = (state: {
    status: string;
    values?: Partial<MatterOrchestrationSettings>;
  }) => {
    if (state.status === "ready" && state.values) {
      cachedOrchestrationSettings = normalizeOrchestrationSettings(state.values);
    } else {
      cachedOrchestrationSettings = normalizeOrchestrationSettings(
        DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
      );
    }
  };

  void orchestrationSettings
    .read()
    .then(applySettingsState)
    .catch((error) => {
      console.error("[paseo-companion/matter] failed to read orchestration settings:", error);
    });

  const cleanups: Array<() => void> = [];
  cleanups.push(
    orchestrationSettings.subscribe((state) => {
      applySettingsState(state);
    }),
  );

  // Only refresh already plugin-owned skill copies on daemon load (never create new skill directories without explicit user confirmation).
  void installOrUpdateSkill("update").catch((error) => {
    console.error("[paseo-prism/matter] background skill auto-update check failed:", error);
  });

  const subscribers = new Map<string, WorkspaceSubscriber>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlightPush = new Set<string>();
  const pendingPush = new Set<string>();
  const activityProbe = new RunningActivityProbe();
  let subscriberSeq = 0;
  let disposed = false;

  async function computeSnapshot(
    paseo: PaseoApi,
    workspaceId: string,
    focusedAgentId?: string | null,
  ): Promise<WorkspaceBoardSnapshot> {
    await store.ensureLoaded();
    const agents = await fetchWorkspaceAgents(paseo, workspaceId);
    cacheAgentSnapshotsMeta(store, agents);
    const liveActivities = await activityProbe.collectForRunningAgents(paseo, workspaceId, agents);
    return buildWorkspaceBoardSnapshot({
      workspaceId,
      agents,
      store,
      focusedAgentId: focusedAgentId ?? null,
      liveActivities,
    });
  }

  async function pushToWorkspace(workspaceId: string): Promise<void> {
    if (disposed) return;
    const targets = Array.from(subscribers.values()).filter(
      (sub) => sub.workspaceId === workspaceId && !sub.signal.aborted,
    );
    if (targets.length === 0) {
      activityProbe.dropWorkspace(workspaceId);
      return;
    }

    await store.ensureLoaded();
    if (disposed) return;
    const primaryPaseo = targets[0].paseo;
    let agents;
    let liveActivities: ReadonlyMap<string, LiveActivity>;
    try {
      agents = await fetchWorkspaceAgents(primaryPaseo, workspaceId);
      if (disposed) return;
      cacheAgentSnapshotsMeta(store, agents);
      liveActivities = await activityProbe.collectForRunningAgents(primaryPaseo, workspaceId, agents);
      if (disposed) return;
    } catch (error) {
      console.error("[paseo-companion/matter] failed to fetch workspace agents for push:", error);
      return;
    }

    await Promise.all(
      targets.map(async (sub) => {
        if (disposed || sub.signal.aborted) return;
        try {
          const snapshot = buildWorkspaceBoardSnapshot({
            workspaceId,
            agents,
            store,
            focusedAgentId: sub.focusedAgentId,
            liveActivities,
          });
          const digest = digestSnapshot(snapshot);
          if (digest === sub.lastDigest) return;
          sub.lastDigest = digest;
          await sub.push(snapshot);
        } catch (error) {
          console.error("[paseo-companion/matter] failed to push board snapshot:", error);
        }
      }),
    );
  }

  async function runWorkspacePush(workspaceId: string): Promise<void> {
    if (disposed) return;
    if (inFlightPush.has(workspaceId)) {
      pendingPush.add(workspaceId);
      return;
    }
    inFlightPush.add(workspaceId);
    try {
      do {
        pendingPush.delete(workspaceId);
        if (disposed) return;
        await pushToWorkspace(workspaceId);
      } while (!disposed && pendingPush.has(workspaceId));
    } finally {
      inFlightPush.delete(workspaceId);
    }
  }

  function scheduleWorkspacePush(workspaceId: string | null): void {
    if (disposed) return;
    if (!workspaceId) {
      const workspaceIds = new Set(Array.from(subscribers.values()).map((sub) => sub.workspaceId));
      for (const id of workspaceIds) {
        scheduleWorkspacePush(id);
      }
      return;
    }
    if (debounceTimers.has(workspaceId)) return;
    const timer = setTimeout(() => {
      debounceTimers.delete(workspaceId);
      if (disposed) return;
      void runWorkspacePush(workspaceId);
    }, 80);
    debounceTimers.set(workspaceId, timer);
  }

  const syncInterval = setInterval(() => {
    if (disposed) return;
    const workspaceIds = new Set(
      Array.from(subscribers.values())
        .filter((sub) => !sub.signal.aborted)
        .map((sub) => sub.workspaceId),
    );
    for (const id of workspaceIds) {
      void runWorkspacePush(id);
    }
  }, 4_000);

  // 1. RPCs & Live Subscription
  server.handle(boardGetRpc, async ({ workspaceId, focusedAgentId }, { paseo }) => {
    return computeSnapshot(paseo, workspaceId, focusedAgentId);
  });

  server.handle(boardAttentionRpc, async ({ workspaceId, focusedAgentId }, { paseo }) => {
    const snapshot = await computeSnapshot(paseo, workspaceId, focusedAgentId);
    const topMatter = snapshot.matters.find(
      (item) =>
        !item.hidden &&
        !item.archived &&
        (item.status === "waiting_user" || item.status === "error"),
    );
    return {
      workspaceId,
      attentionCount: snapshot.summary.attentionCount,
      waitingUserCount: snapshot.summary.waitingUserCount,
      errorCount: snapshot.summary.errorCount,
      topReason: topMatter?.needsUserReason ?? null,
      topMatterTitle: topMatter?.title ?? null,
    };
  });

  server.handle(boardSubscribeContract, async ({ workspaceId, focusedAgentId }, context) => {
    const id = `sub_${++subscriberSeq}`;
    const entry: WorkspaceSubscriber = {
      id,
      workspaceId,
      focusedAgentId: focusedAgentId ?? null,
      paseo: context.paseo,
      push: context.push,
      signal: context.signal,
      lastDigest: null,
    };
    subscribers.set(id, entry);

    try {
      const initial = await computeSnapshot(context.paseo, workspaceId, focusedAgentId);
      if (!context.signal.aborted) {
        entry.lastDigest = digestSnapshot(initial);
        await context.push(initial);
      }
    } catch (error) {
      console.error("[paseo-companion/matter] initial subscription push failed:", error);
    }

    return () => {
      subscribers.delete(id);
      const hasMoreForWorkspace = Array.from(subscribers.values()).some(
        (sub) => sub.workspaceId === workspaceId && !sub.signal.aborted,
      );
      if (!hasMoreForWorkspace) {
        activityProbe.dropWorkspace(workspaceId);
      }
    };
  });

  server.handle(boardSetWorkspacePrefsRpc, async (input, { paseo }) => {
    await store.ensureLoaded();
    store.setWorkspacePrefs(input.workspaceId, {
      ...(input.viewMode !== undefined ? { viewMode: input.viewMode } : {}),
      ...(input.selectedRootAgentId !== undefined
        ? { selectedRootAgentId: input.selectedRootAgentId }
        : {}),
      ...(input.hideDone !== undefined ? { hideDone: input.hideDone } : {}),
      ...(input.sortMode !== undefined ? { sortMode: input.sortMode } : {}),
      ...(input.manualOrder !== undefined ? { manualOrder: input.manualOrder } : {}),
    });
    const snapshot = await computeSnapshot(paseo, input.workspaceId, null);
    scheduleWorkspacePush(input.workspaceId);
    return snapshot;
  });

  server.handle(boardSetSortModeRpc, async ({ workspaceId, sortMode }, { paseo }) => {
    await store.ensureLoaded();
    store.setWorkspaceSortMode(workspaceId, sortMode);
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  });

  server.handle(boardSetSortOrderRpc, async ({ workspaceId, orderedAgentIds }, { paseo }) => {
    await store.ensureLoaded();
    store.setWorkspaceSortOrder(workspaceId, orderedAgentIds);
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  });

  server.handle(boardSendMessageRpc, async ({ workspaceId, agentId, message }, { paseo }) => {
    const result = await sendMessageWithQueueFallback(paseo, agentId, message);
    if (result.ok) {
      scheduleWorkspacePush(workspaceId);
    }
    return result;
  });

  server.handle(boardClearAttentionRpc, async ({ workspaceId, agentId }, { paseo }) => {
    await store.ensureLoaded();
    store.clearAttention(agentId, workspaceId);
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  });

  server.handle(boardToggleMatterHiddenRpc, async ({ workspaceId, agentId, hidden }, { paseo }) => {
    await store.ensureLoaded();
    store.upsertMatter(agentId, { workspaceId, hidden });
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  });

  server.handle(boardRestoreAllHiddenRpc, async ({ workspaceId }, { paseo }) => {
    await store.ensureLoaded();
    store.restoreAllHiddenInWorkspace(workspaceId);
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  });

  server.handle(boardCompleteMatterRpc, async ({ workspaceId, agentId }, { paseo }) => {
    await store.ensureLoaded();
    store.completeMatter(agentId, workspaceId);
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  });

  server.handle(boardArchiveMatterRpc, ({ workspaceId, agentId }, { paseo }) => reportActionFailure(async () => {
    await store.ensureLoaded();
    await archiveMatterWithPaseo({ paseo, workspaceId, agentId, store });
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  }));

  server.handle(boardUnarchiveMatterRpc, ({ workspaceId, agentId }, { paseo }) => reportActionFailure(async () => {
    await store.ensureLoaded();
    await unarchiveMatterWithPaseo({ paseo, workspaceId, agentId, store });
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  }));

  server.handle(boardUpdateMatterRpc, async (input, { paseo }) => {
    await store.ensureLoaded();
    const patch: Parameters<MatterBoardStore["upsertMatter"]>[1] = {
      workspaceId: input.workspaceId,
    };
    if (input.title !== undefined) patch.title = input.title;
    if (input.stage !== undefined) patch.stage = input.stage;
    if (input.summary !== undefined) patch.summary = input.summary;
    if (input.progress !== undefined) patch.progress = input.progress;
    if (input.status !== undefined) patch.reportedStatus = input.status;
    if (input.needsUser !== undefined) patch.needsUser = input.needsUser;
    if (input.needsUserReason !== undefined) patch.needsUserReason = input.needsUserReason;
    if (input.recommendation !== undefined) patch.recommendation = input.recommendation;

    store.upsertMatter(input.agentId, patch);
    const snapshot = await computeSnapshot(paseo, input.workspaceId, null);
    scheduleWorkspacePush(input.workspaceId);
    return snapshot;
  });

  server.handle(boardListProviderOptionsRpc, async (input, { paseo }) => {
    return listProviderOptions(paseo, input);
  });

  server.handle(boardSkillStatusRpc, async () => getSkillStatus());
  server.handle(boardSkillInstallRpc, ({ mode }) => reportActionFailure(() => installOrUpdateSkill(mode)));
  server.handle(boardSkillReadRpc, async () => readBundledSkillMarkdown());

  // 2. Lifecycle hooks (explicitly ignoring companion side chats & AI reviewers)
  cleanups.push(
    server.addHook("agent.create.after", async ({ agent }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.ensureRuntime(agent.id, agent.workspaceId);
        scheduleWorkspacePush(agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.create.after error:", error);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async ({ agent }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordTurnBefore(agent.id, agent.workspaceId);
        scheduleWorkspacePush(agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.turn.before error:", error);
      }
    }),
  );

  const parentBatches = new Map<
    string,
    {
      batchId: string;
      startedAtMs: number;
      entries: Map<string, { createdAtMs: number; entry: SubagentBatchEntry }>;
    }
  >();

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        const turnStartIso = store.getRuntime(agent.id)?.lastTurnStartedAt ?? null;
        store.recordTurnAfter(agent.id, agent.workspaceId, outcome);
        scheduleWorkspacePush(agent.workspaceId);

        // Scheme A unified batch tree completion card:
        // - While siblings in the same dispatch batch are still running, record this child's
        //   real conclusion into store + batch buffer and let the live bottom tree flip it
        //   green in place (zero scattered cards).
        // - Once the last sibling finishes, emit ONE collapsed batch tree card to the parent timeline.
        const parentAgentId =
          typeof (agent as { parentAgentId?: unknown }).parentAgentId === "string"
            ? (agent as { parentAgentId: string }).parentAgentId.trim()
            : "";
        if (parentAgentId && (outcome.kind === "completed" || outcome.kind === "failed")) {
          const existing = store.getMatter(agent.id);
          const workspaceAgents = agent.workspaceId
            ? await fetchWorkspaceAgents(paseo, agent.workspaceId).catch(() => [])
            : [];
          const selfSnapshot = workspaceAgents.find((a) => a.id === agent.id);
          const backgroundWorkCount =
            (agent as { backgroundWork?: { count?: number } }).backgroundWork?.count ??
            selfSnapshot?.backgroundWork?.count ??
            0;

          if (
            outcome.kind === "completed" &&
            shouldSuppressCompletionCard({
              agentId: agent.id,
              outcomeKind: outcome.kind,
              backgroundWorkCount,
              needsUser: existing?.needsUser,
              workspaceAgents,
            })
          ) {
            return;
          }

          const tl = await paseo.agents
            .ref(agent.id)
            .timeline.refetch({ direction: "tail", projection: "projected", limit: 8 })
            .catch(() => null);
          const conclusion = tl && !tl.error ? extractCompletionConclusion(tl.entries as any) : null;
          const failMsg = outcome.kind === "failed" ? outcome.error?.message?.trim() : "";

          // Persist real completion headline as the card summary so the live batch tree row
          // immediately shows the real conclusion when flipped green in place.
          const realSummary = conclusion?.headline || (outcome.kind === "failed" ? failMsg : "");
          if (realSummary) {
            if (!existing?.stage || !existing?.summary || existing.summary !== realSummary) {
              store.upsertMatter(agent.id, {
                workspaceId: agent.workspaceId ?? null,
                summary: realSummary,
              });
              scheduleWorkspacePush(agent.workspaceId);
            }
          }

          const nowMs = Date.now();
          const finishedAt = new Date(nowMs).toISOString();
          const turnStartMs = turnStartIso ? Date.parse(turnStartIso) : Number.NaN;
          const rawAgentCreatedAt = (agent as unknown as { createdAt?: unknown }).createdAt;
          const createdAtMs = selfSnapshot?.createdAt
            ? Date.parse(selfSnapshot.createdAt)
            : typeof rawAgentCreatedAt === "string"
              ? Date.parse(rawAgentCreatedAt)
              : nowMs;
          const durationAnchorMs = !Number.isNaN(turnStartMs)
            ? turnStartMs
            : !Number.isNaN(createdAtMs)
              ? createdAtMs
              : Number.NaN;
          const durationMs = !Number.isNaN(durationAnchorMs)
            ? Math.max(1000, nowMs - durationAnchorMs)
            : null;

          const failed = outcome.kind === "failed";
          const realHeadline = conclusion?.headline || (failed ? failMsg : "");
          const headline = realHeadline || (failed ? "子智能体执行遇到异常，点击查看详情。" : "子智能体已完成当前任务。");
          const headlineMessage: MatterGeneratedMessage | undefined = realHeadline
            ? undefined
            : { key: failed ? "failedSummary" : "completedSummary" };
          const excerpt = conclusion?.excerpt || headline;
          const title = agent.title?.trim();

          const entry: SubagentBatchEntry = {
            agentId: agent.id,
            workspaceId: agent.workspaceId ?? "",
            title: title || "子智能体",
            ...(!title && { titleMessage: { key: "subagentTitle" } }),
            provider: agent.provider ?? "",
            model:
              (agent as { model?: string | null }).model ??
              store.getAgentSessionMeta(agent.id)?.model ??
              null,
            outcome: outcome.kind,
            headline,
            ...(headlineMessage && { headlineMessage }),
            excerpt,
            ...(!conclusion?.excerpt && headlineMessage && { excerptMessage: headlineMessage }),
            durationMs,
            finishedAt,
          };

          let batch = parentBatches.get(parentAgentId);
          if (!batch) {
            batch = {
              batchId: `${parentAgentId.slice(0, 8)}-${nowMs}`,
              startedAtMs: !Number.isNaN(createdAtMs) ? createdAtMs : nowMs,
              entries: new Map(),
            };
            parentBatches.set(parentAgentId, batch);
          }
          batch.entries.set(agent.id, {
            createdAtMs: !Number.isNaN(createdAtMs) ? createdAtMs : nowMs,
            entry,
          });

          // If any sibling subagent under this parent is still active, stay silent in the timeline:
          // the live bottom batch tree already updates this node to green in place.
          if (
            hasActiveSiblingSubagents({
              parentAgentId,
              finishedAgentId: agent.id,
              workspaceAgents,
            })
          ) {
            return;
          }

          // Plugin reload resilience: if only this final sibling is in the in-memory batch map,
          // recover recently completed same-batch siblings from the workspace snapshot.
          if (batch.entries.size === 1 && !Number.isNaN(createdAtMs)) {
            const windowMs = 180_000;
            for (const candidate of workspaceAgents) {
              if (candidate.id === agent.id || batch.entries.has(candidate.id)) continue;
              if (isCompanionHelperAgent(candidate) || candidate.status === "closed") continue;
              if (extractParentId(candidate) !== parentAgentId) continue;
              const cCreated = candidate.createdAt ? Date.parse(candidate.createdAt) : Number.NaN;
              const cUpdated = candidate.updatedAt ? Date.parse(candidate.updatedAt) : Number.NaN;
              if (
                !Number.isNaN(cCreated) &&
                Math.abs(cCreated - createdAtMs) <= windowMs &&
                !Number.isNaN(cUpdated) &&
                nowMs - cUpdated <= 1_800_000
              ) {
                const siblingMatter = store.getMatter(candidate.id);
                const siblingSummary = siblingMatter?.summary?.trim();
                const siblingTitle = candidate.title?.trim();
                const siblingFailed = candidate.status === "error";
                const fallbackSummary = siblingFailed
                  ? "子智能体执行遇到异常，点击查看详情。"
                  : "子智能体已完成当前任务。";
                const siblingMessage = { key: siblingFailed ? "failedSummary" : "completedSummary" };
                batch.entries.set(candidate.id, {
                  createdAtMs: cCreated,
                  entry: {
                    agentId: candidate.id,
                    workspaceId: candidate.workspaceId ?? agent.workspaceId ?? "",
                    title: siblingTitle || "子智能体",
                    ...(!siblingTitle && { titleMessage: { key: "subagentTitle" } }),
                    provider: candidate.provider ?? "",
                    model:
                      (candidate as { model?: string | null }).model ??
                      store.getAgentSessionMeta(candidate.id)?.model ??
                      null,
                    outcome: siblingFailed ? "failed" : "completed",
                    headline: siblingSummary || fallbackSummary,
                    excerpt: siblingSummary || fallbackSummary,
                    ...(!siblingSummary && { headlineMessage: siblingMessage, excerptMessage: siblingMessage }),
                    durationMs:
                      !Number.isNaN(cUpdated) && cUpdated > cCreated
                        ? Math.max(1000, cUpdated - cCreated)
                        : null,
                    finishedAt: candidate.updatedAt ?? finishedAt,
                  },
                });
              }
            }
          }

          const orderedEntries = Array.from(batch.entries.values())
            .sort((a, b) => a.createdAtMs - b.createdAtMs)
            .map((item) => ({
              ...item.entry,
              durationMs: item.entry.durationMs ?? null,
            }));
          const batchId = batch.batchId;
          parentBatches.delete(parentAgentId);

          const hasAnyFailed = orderedEntries.some((item) => item.outcome === "failed");
          const totalDurationMs = orderedEntries.reduce(
            (max, item) => Math.max(max, item.durationMs ?? 0),
            0,
          );
          const primaryEntry = orderedEntries[orderedEntries.length - 1] ?? {
            ...entry,
            durationMs: entry.durationMs ?? null,
          };

          await paseo.agents.ref(parentAgentId).timeline.append({
            type: "plugin",
            id: `subagent-batch-${batchId}`,
            kind: subagentResultKind,
            version: subagentResultVersion,
            data: {
              ...primaryEntry,
              ...(orderedEntries.length > 1 && {
                title: `${orderedEntries.length} 个子智能体`,
                titleMessage: { key: "batchTitle", values: { count: orderedEntries.length } },
              }),
              outcome: hasAnyFailed ? "failed" : "completed",
              durationMs: totalDurationMs > 0 ? totalDurationMs : primaryEntry.durationMs ?? null,
              finishedAt,
              batchId,
              entries: orderedEntries,
            },
          });
        }
      } catch (error) {
        console.error("[paseo-companion/matter] agent.turn.after error:", error);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.permission.before", async ({ agent, request }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordPermissionBefore(agent.id, agent.workspaceId, request);
        scheduleWorkspacePush(agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.permission.before error:", error);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.permission.after", async ({ agent, requestId }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordPermissionAfter(agent.id, agent.workspaceId, requestId);
        scheduleWorkspacePush(agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.permission.after error:", error);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordAgentClosed(agent.id, agent.workspaceId);
        scheduleWorkspacePush(agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.close.after error:", error);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent, archivedAt }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordAgentArchived(agent.id, agent.workspaceId, archivedAt);
        scheduleWorkspacePush(agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.archive.after error:", error);
      }
    }),
  );

  // 3. Tools & role prompt hook (guarded by enableOrchestration + companion helper exclusion)
  cleanups.push(
    attachMatterToolsHook(server, {
      store,
      notifyWorkspaceChanged: scheduleWorkspacePush,
      getOrchestrationSettings: () => cachedOrchestrationSettings,
    }),
  );

  return async () => {
    disposed = true;
    clearInterval(syncInterval);
    for (const timer of debounceTimers.values()) {
      clearTimeout(timer);
    }
    debounceTimers.clear();
    pendingPush.clear();
    subscribers.clear();
    resetCachedPaseoPluginDir();
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // ignore teardown errors
      }
    }
    await store.flushSave();
    store.dispose();
  };
}
