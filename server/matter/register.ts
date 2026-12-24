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
  type BoardResolutionInput,
  type WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts.ts";
import {
  matterOrchestrationSettings,
  normalizeOrchestrationSettings,
  type MatterOrchestrationSettings,
} from "../../shared/matter-settings.ts";
import {
  RunningActivityProbe,
  type LiveActivity,
} from "./activity-probe.ts";
import { MatterActionError } from "./action-error.ts";
import { archiveMatterWithPaseo, unarchiveMatterWithPaseo } from "./archive-linkage.ts";
import {
  assertMatterTarget,
  buildAgentTree,
  buildWorkspaceBoardSnapshot,
  collectDescendants,
  isAgentRunning,
  requireMatterTarget,
  fetchBoardAgents,
  isCompanionHelperAgent,
} from "./board-engine.ts";
import { listProviderOptions } from "./provider-options.ts";
import {
  getSkillStatus,
  installOrUpdateSkill,
  readBundledSkillMarkdown,
  resetCachedPaseoPluginDir,
} from "./skill-installer.ts";
import { CompletionBatches } from "./completion-batches.ts";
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
 * Prism orchestration defaults to enabled once valid host settings arrive.
 * Startup only refreshes owned copies and never creates missing skill directories.
 */
export function registerMatterBoardServer(
  server: PluginServerContext,
  store = new MatterBoardStore(),
  refreshSkill: () => Promise<unknown> = () => installOrUpdateSkill("update"),
): () => Promise<void> {
  let disposed = false;
  const batches = new CompletionBatches(store);
  const pending = new Set<Promise<unknown>>();
  function track<T>(task: Promise<T>): Promise<T> {
    pending.add(task);
    const remove = () => pending.delete(task);
    void task.then(remove, remove);
    return task;
  }

  function tracked<A extends unknown[], T>(fn: (...args: A) => Promise<T>) {
    return (...args: A): Promise<T> => {
      if (disposed) return Promise.reject(new Error("Matter board disposed"));
      return track(fn(...args));
    };
  }

  void track(store.ensureLoaded().catch(() => {
    // The store logged the source error. Subsequent requests retry loading.
  }));

  const disabled = normalizeOrchestrationSettings({ enableOrchestration: false });
  let cachedOrchestrationSettings = disabled;
  let settingsVersion = 0;
  const orchestrationSettings = server.registerSettings(matterOrchestrationSettings);

  const applySettingsState = (state: {
    status: string;
    values?: Partial<MatterOrchestrationSettings>;
  }) => {
    if (state.status === "ready" && state.values) {
      cachedOrchestrationSettings = normalizeOrchestrationSettings(state.values);
    } else {
      cachedOrchestrationSettings = disabled;
    }
  };

  const readVersion = settingsVersion;
  void track(orchestrationSettings.read().then((state) => {
    if (!disposed && readVersion === settingsVersion) applySettingsState(state);
  }).catch((error) => {
    console.error("[paseo-prism/matter] failed to read orchestration settings:", error);
  }));

  const cleanups: Array<() => void> = [];
  cleanups.push(
    orchestrationSettings.subscribe((state) => {
      settingsVersion++;
      if (!disposed) applySettingsState(state);
    }),
  );

  void track(refreshSkill().catch((error) => {
    console.error("[paseo-prism/matter] background skill auto-update check failed:", error);
  }));

  const subscribers = new Map<string, WorkspaceSubscriber>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlightPush = new Set<string>();
  const pendingPush = new Set<string>();
  const activityProbe = new RunningActivityProbe();
  let subscriberSeq = 0;
  let lastSnapshotMs = 0;
  // Order reads by start time. A slower agent list/probe must not win by finishing last.
  function startSnapshot(): string {
    lastSnapshotMs = Math.max(Date.now(), lastSnapshotMs + 1);
    return new Date(lastSnapshotMs).toISOString();
  }

  function versionSnapshot(snapshot: WorkspaceBoardSnapshot, updatedAt: string) {
    snapshot.updatedAt = updatedAt;
    for (const card of snapshot.matters) card.resolutionToken = store.resolutionToken(card);
    return snapshot;
  }

  async function computeSnapshot(
    paseo: PaseoApi,
    workspaceId: string,
    focusedAgentId?: string | null,
  ): Promise<WorkspaceBoardSnapshot> {
    const updatedAt = startSnapshot();
    await store.ensureLoaded();
    const agents = await fetchBoardAgents(paseo, workspaceId);
    cacheAgentSnapshotsMeta(store, agents);
    const liveActivities = await activityProbe.collectForRunningAgents(paseo, workspaceId, agents);
    const snapshot = buildWorkspaceBoardSnapshot({
      workspaceId,
      agents,
      store,
      focusedAgentId: focusedAgentId ?? null,
      liveActivities,
    });
    return versionSnapshot(snapshot, updatedAt);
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

    const updatedAt = startSnapshot();
    await store.ensureLoaded();
    if (disposed) return;
    const primaryPaseo = targets[0].paseo;
    let agents;
    let liveActivities: ReadonlyMap<string, LiveActivity>;
    try {
      agents = await fetchBoardAgents(primaryPaseo, workspaceId);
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
          versionSnapshot(snapshot, updatedAt);
          const digest = digestSnapshot(snapshot);
          if (digest === sub.lastDigest) return;
          await sub.push(snapshot);
          sub.lastDigest = digest;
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
      void track(runWorkspacePush(workspaceId).catch((error) => console.error("[matter-board] push failed", error)));
    }, 80);
    debounceTimers.set(workspaceId, timer);
  }

  const syncInterval = setInterval(() => {
    if (disposed) return;
    void track(batches.sweep());
    const workspaceIds = new Set(
      Array.from(subscribers.values())
        .filter((sub) => !sub.signal.aborted)
        .map((sub) => sub.workspaceId),
    );
    for (const id of workspaceIds) {
      void track(runWorkspacePush(id).catch((error) => console.error("[matter-board] push failed", error)));
    }
  }, 4_000);

  // 1. RPCs & Live Subscription
  server.handle(boardGetRpc, tracked(async ({ workspaceId, focusedAgentId }, { paseo }) => {
    return computeSnapshot(paseo, workspaceId, focusedAgentId);
  }));

  server.handle(boardAttentionRpc, tracked(async ({ workspaceId, focusedAgentId }, { paseo }) => {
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
  }));

  server.handle(boardSubscribeContract, tracked(async ({ workspaceId, focusedAgentId }, context) => {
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
      // Initial and periodic deliveries share the same serial queue and digest.
      await runWorkspacePush(workspaceId);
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
  }));

  server.handle(boardSetWorkspacePrefsRpc, tracked(async (input, { paseo }) => {
    await store.ensureLoaded();
    if (input.selectedRootAgentId != null) {
      await requireMatterTarget(paseo, input.workspaceId, input.selectedRootAgentId);
    }
    for (const id of new Set(input.manualOrder)) await requireMatterTarget(paseo, input.workspaceId, id);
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
  }));

  server.handle(boardSetSortModeRpc, tracked(async ({ workspaceId, sortMode }, { paseo }) => {
    await store.ensureLoaded();
    store.setWorkspaceSortMode(workspaceId, sortMode);
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  }));

  server.handle(boardSetSortOrderRpc, tracked(async ({ workspaceId, orderedAgentIds }, { paseo }) => {
    await store.ensureLoaded();
    for (const id of new Set(orderedAgentIds)) await requireMatterTarget(paseo, workspaceId, id);
    store.setWorkspaceSortOrder(workspaceId, orderedAgentIds);
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  }));

  server.handle(boardSendMessageRpc, tracked(async ({ workspaceId, agentId, message }, { paseo }) => {
    await requireMatterTarget(paseo, workspaceId, agentId);
    const result = await sendMessageWithQueueFallback(paseo, agentId, message, workspaceId);
    if (result.ok) {
      scheduleWorkspacePush(workspaceId);
    }
    return result;
  }));

  async function resolveMatter(paseo: PaseoApi, input: BoardResolutionInput, action: "clear" | "complete") {
    const { workspaceId, agentId, expectedResolutionToken } = input;
    const stale = { issue: "stale" } as const;
    await store.ensureLoaded();
    const target = await requireMatterTarget(paseo, workspaceId, agentId);
    const agents = await fetchBoardAgents(paseo, workspaceId);
    const { nodesById, childrenByParent } = buildAgentTree(agents, store);
    const listed = nodesById.get(agentId)?.agent;
    assertMatterTarget(listed, workspaceId, agentId);
    if (target.archivedAt || listed.archivedAt) return stale;

    // A hook may already have observed a new turn while the host list still says idle.
    const descendants = collectDescendants(agentId, childrenByParent).map(({ node }) => node.agent);
    for (const agent of [target, listed, ...descendants]) {
      if (agent.archivedAt) continue;
      const runtime = store.getRuntime(agent.id);
      if (isAgentRunning(agent) || agent.status === "error" || agent.attentionReason === "error" ||
          agent.attentionReason === "permission" || agent.pendingPermissions?.length ||
          (runtime?.turnStartedAt && !runtime.turnEndedAt)) return stale;
    }

    // From the final host read through the store write there is no await.
    const card = buildWorkspaceBoardSnapshot({ workspaceId, agents, store, focusedAgentId: agentId })
      .matters.find(m => m.agentId === agentId);
    if (!card || !store.resolveFromBoard(card, action, expectedResolutionToken)) return stale;
    scheduleWorkspacePush(workspaceId);
    return computeSnapshot(paseo, workspaceId, agentId);
  }

  server.handle(boardClearAttentionRpc, tracked((input, { paseo }) => resolveMatter(paseo, input, "clear")));
  server.handle(boardCompleteMatterRpc, tracked((input, { paseo }) => resolveMatter(paseo, input, "complete")));

  server.handle(boardToggleMatterHiddenRpc, tracked(async ({ workspaceId, agentId, hidden }, { paseo }) => {
    await store.ensureLoaded();
    await requireMatterTarget(paseo, workspaceId, agentId);
    store.upsertMatter(agentId, { workspaceId, hidden });
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  }));

  server.handle(boardRestoreAllHiddenRpc, tracked(async ({ workspaceId }, { paseo }) => {
    await store.ensureLoaded();
    const ids = new Set(store.hiddenAgentIds(workspaceId));
    for (const id of ids) await requireMatterTarget(paseo, workspaceId, id);
    store.restoreAllHiddenInWorkspace(workspaceId, ids);
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  }));

  server.handle(boardArchiveMatterRpc, tracked(({ workspaceId, agentId }, { paseo }) => reportActionFailure(async () => {
    await store.ensureLoaded();
    await archiveMatterWithPaseo({ paseo, workspaceId, agentId, store });
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  })));

  server.handle(boardUnarchiveMatterRpc, tracked(({ workspaceId, agentId }, { paseo }) => reportActionFailure(async () => {
    await store.ensureLoaded();
    await unarchiveMatterWithPaseo({ paseo, workspaceId, agentId, store });
    const snapshot = await computeSnapshot(paseo, workspaceId, null);
    scheduleWorkspacePush(workspaceId);
    return snapshot;
  })));

  server.handle(boardUpdateMatterRpc, tracked(async (input, { paseo }) => {
    await store.ensureLoaded();
    await requireMatterTarget(paseo, input.workspaceId, input.agentId);
    const patch: Parameters<MatterBoardStore["upsertMatter"]>[1] = {
      workspaceId: input.workspaceId,
      reportedAt: new Date().toISOString(),
    };
    if (input.title !== undefined) patch.title = input.title;
    if (input.stage !== undefined) patch.stage = input.stage;
    if (input.summary !== undefined) patch.summary = input.summary;
    if (input.progress !== undefined) patch.progress = input.progress;
    if (input.status !== undefined) patch.reportedStatus = input.status;
    if (input.needsUser !== undefined) patch.needsUser = input.needsUser;
    if (input.needsUserReason !== undefined) patch.needsUserReason = input.needsUserReason;
    else if (input.needsUser === false) patch.needsUserReason = null;
    if (input.recommendation !== undefined) patch.recommendation = input.recommendation;

    store.upsertMatter(input.agentId, patch);
    const snapshot = await computeSnapshot(paseo, input.workspaceId, null);
    scheduleWorkspacePush(input.workspaceId);
    return snapshot;
  }));

  server.handle(boardListProviderOptionsRpc, tracked(async (input, { paseo }) => {
    return listProviderOptions(paseo, input);
  }));

  server.handle(boardSkillStatusRpc, tracked(async () => getSkillStatus()));
  server.handle(boardSkillInstallRpc, tracked(({ mode }) => reportActionFailure(() => installOrUpdateSkill(mode))));
  server.handle(boardSkillReadRpc, tracked(async () => readBundledSkillMarkdown()));

  // 2. Lifecycle hooks (explicitly ignoring companion side chats & legacy helper sessions)
  cleanups.push(
    server.addHook("agent.create.after", tracked(async ({ agent }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.ensureRuntime(agent.id, agent.workspaceId);
        scheduleWorkspacePush(agent.parentAgentId ? null : agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.create.after error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.turn.before", tracked(async ({ agent, turnId }, { paseo }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        if (turnId && store.getRuntime(agent.id)?.turnId === turnId) return;
        store.recordTurnBefore(agent.id, agent.workspaceId, turnId);
        batches.start(agent, paseo);
        scheduleWorkspacePush(agent.parentAgentId ? null : agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.turn.before error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.turn.after", tracked(async ({ agent, turnId, outcome }, { paseo }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        const runtime = store.getRuntime(agent.id);
        if (runtime?.turnId && runtime.turnId !== turnId) return;
        if (!runtime?.turnEndedAt) {
          store.recordTurnAfter(agent.id, agent.workspaceId, outcome, turnId);
        }
        scheduleWorkspacePush(agent.parentAgentId ? null : agent.workspaceId);
        await batches.finish(agent, paseo, outcome);
        scheduleWorkspacePush(agent.parentAgentId ? null : agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.turn.after error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.permission.before", tracked(async ({ agent, request }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordPermissionBefore(agent.id, agent.workspaceId, request);
        scheduleWorkspacePush(agent.parentAgentId ? null : agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.permission.before error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.permission.after", tracked(async ({ agent, requestId }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordPermissionAfter(agent.id, agent.workspaceId, requestId);
        scheduleWorkspacePush(agent.parentAgentId ? null : agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.permission.after error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.close.after", tracked(async ({ agent }, { paseo }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordAgentClosed(agent.id, agent.workspaceId);
        await batches.finish(agent, paseo, undefined, "closed");
        scheduleWorkspacePush(agent.parentAgentId ? null : agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.close.after error:", error);
      }
    })),
  );

  cleanups.push(
    server.addHook("agent.archive.after", tracked(async ({ agent, archivedAt }, { paseo }) => {
      try {
        if (isCompanionHelperAgent(agent)) return;
        await store.ensureLoaded();
        store.recordAgentArchived(agent.id, agent.workspaceId, archivedAt);
        await batches.finish(agent, paseo, undefined, "archived");
        scheduleWorkspacePush(agent.parentAgentId ? null : agent.workspaceId);
      } catch (error) {
        console.error("[paseo-companion/matter] agent.archive.after error:", error);
      }
    })),
  );

  // 3. Tools & role prompt hook (guarded by enableOrchestration + companion helper exclusion)
  cleanups.push(
    attachMatterToolsHook(server, {
      store,
      notifyWorkspaceChanged: scheduleWorkspacePush,
      getOrchestrationSettings: () => cachedOrchestrationSettings,
      tracked,
    }),
  );

  return async () => {
    if (disposed) return;
    disposed = true;
    clearInterval(syncInterval);
    for (const timer of debounceTimers.values()) {
      clearTimeout(timer);
    }
    debounceTimers.clear();
    pendingPush.clear();
    subscribers.clear();
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // ignore teardown errors
      }
    }
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One deadline for all stages. Do not race the last sweep against its own pending append.
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        expired = true;
        console.warn("[matter-board] timed out draining tasks", pending.size);
        resolve();
      }, 5000);
    });
    try {
      await Promise.race([Promise.allSettled([...pending]), deadline]);
      if (!expired) await Promise.race([batches.sweep(), deadline]);
      await Promise.race([store.flushSave(), deadline]);
    } finally {
      clearTimeout(timer);
      resetCachedPaseoPluginDir();
      store.dispose();
    }
  };
}
