import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  LiveActivityStreamTracker,
  selectActivityProbeCandidates,
} from "../server/matter/activity-probe.ts";
import { CompletionBatches } from "../server/matter/completion-batches.ts";
import {
  HostAgentDirectoryCache,
  supportsHostAgentSubscribe,
} from "../server/matter/host-agent-cache.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import { createMatterAgentTools } from "../server/matter/tools.ts";
import * as contracts from "../shared/matter-contracts.ts";

const BASE_TIME = "2026-12-24T08:00:00.000Z";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeAgent(id, overrides = {}) {
  return {
    id,
    workspaceId: "ws-a",
    cwd: "/tmp/ws-a",
    title: id,
    status: "idle",
    provider: "codex",
    model: "gpt-5.4",
    currentModeId: "default",
    availableModes: [{ id: "default", label: "Default" }],
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    archivedAt: null,
    parentAgentId: null,
    labels: {},
    metadata: {},
    pendingPermissions: [],
    activeTurn: null,
    nextTurnPending: false,
    backgroundWork: null,
    attentionReason: null,
    attentionTimestamp: null,
    lastError: null,
    ...overrides,
  };
}

function createMemoryStore() {
  const store = new MatterBoardStore({ persist: false });
  store.ensureLoaded = async () => {};
  store.flushSave = async () => {};
  return store;
}

function createMockDaemon(initialAgents, options = {}) {
  const {
    enableAgentSubscribe = true,
    enableTimelineSubscribe = true,
    pageLimitDefault = 100,
    listDelayMs = 0,
    onRefetch,
  } = options;

  const agentsById = new Map(initialAgents.map((agent) => [agent.id, { ...agent }]));
  const agentSubscribers = new Set();
  const timelineSubscribers = new Map();
  const timelineEntriesById = new Map();

  const counters = {
    listCalls: 0,
    listWithArchived: 0,
    listActiveOnly: 0,
    listSubscribeFlagCalls: 0,
    agentSubscribeCalls: 0,
    agentUnsubscribeCalls: 0,
    ownedSubscriptionReleaseCalls: 0,
    refreshCalls: [],
    timelineRefetchCalls: [],
    timelineSubscribeCalls: [],
    timelineUnsubscribeCalls: [],
    createAgentCalls: [],
    sendMessageCalls: [],
  };

  const resetCounters = () => {
    counters.listCalls = 0;
    counters.listWithArchived = 0;
    counters.listActiveOnly = 0;
    counters.listSubscribeFlagCalls = 0;
    counters.agentSubscribeCalls = 0;
    counters.agentUnsubscribeCalls = 0;
    counters.ownedSubscriptionReleaseCalls = 0;
    counters.refreshCalls.length = 0;
    counters.timelineRefetchCalls.length = 0;
    counters.timelineSubscribeCalls.length = 0;
    counters.timelineUnsubscribeCalls.length = 0;
    counters.createAgentCalls.length = 0;
    counters.sendMessageCalls.length = 0;
  };

  let generation = "gen-1";
  let seq = 0;

  const emitAgentUpdate = (event) => {
    for (const handler of [...agentSubscribers]) {
      handler(event);
    }
  };

  const pushUpsert = (agent, overrides = {}) => {
    const stored = { ...agent };
    agentsById.set(stored.id, stored);
    const nextSeq = overrides.seq ?? ++seq;
    const nextGen = overrides.generation ?? generation;
    emitAgentUpdate({
      kind: "upsert",
      agent: { ...stored },
      generation: nextGen,
      seq: nextSeq,
    });
  };

  const pushRemove = (agentId, overrides = {}) => {
    agentsById.delete(agentId);
    const nextSeq = overrides.seq ?? ++seq;
    const nextGen = overrides.generation ?? generation;
    emitAgentUpdate({
      kind: "remove",
      agentId,
      generation: nextGen,
      seq: nextSeq,
    });
  };

  const setAgentSilent = (agent) => {
    agentsById.set(agent.id, { ...agent });
  };

  const removeAgentSilent = (agentId) => {
    agentsById.delete(agentId);
  };

  const setTimelineEntries = (agentId, entries) => {
    timelineEntriesById.set(agentId, entries);
  };

  const emitTimelineEvent = (agentId, event) => {
    const listeners = timelineSubscribers.get(agentId);
    if (!listeners) return;
    for (const handler of [...listeners]) {
      handler({ agentId, event });
    }
  };

  let createdSeq = 0;

  const agentsApi = {
    list: async (request = {}) => {
      counters.listCalls += 1;
      const filter = request.filter ?? {};
      if (filter.includeArchived === false) {
        counters.listActiveOnly += 1;
      } else {
        counters.listWithArchived += 1;
      }
      if (request.subscribe) {
        counters.listSubscribeFlagCalls += 1;
      }
      if (listDelayMs > 0) {
        await delay(listDelayMs);
      }
      const all = [...agentsById.values()].filter((item) => {
        if (filter.workspaceId && item.workspaceId !== filter.workspaceId) return false;
        if (filter.includeArchived === false && item.archivedAt) return false;
        if (filter.archivedOnly && !item.archivedAt) return false;
        return true;
      });
      const limit = request.page?.limit ?? pageLimitDefault;
      const offset = request.page?.cursor ? Number(request.page.cursor) : 0;
      const slice = all.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < all.length;
      const response = {
        entries: slice.map((agent) => ({ agent: { ...agent } })),
        pageInfo: hasMore ? { hasMore: true, nextCursor: String(nextOffset) } : { hasMore: false },
      };
      if (request.subscribe) {
        response.subscription = {
          release: () => {
            counters.ownedSubscriptionReleaseCalls += 1;
          },
        };
      }
      return response;
    },
    create: async (params) => {
      counters.createAgentCalls.push(params);
      const id = `spawned-${++createdSeq}`;
      const created = makeAgent(id, {
        workspaceId: params.workspaceId,
        title: params.title ?? id,
        status: "running",
        labels: params.labels ?? {},
        provider: params.config?.provider ?? "codex",
        model: params.config?.model ?? "gpt-5.4",
        currentModeId: params.config?.modeId ?? "default",
        activeTurn: { turnId: `turn-${createdSeq}`, startedAt: BASE_TIME },
      });
      agentsById.set(id, created);
      return { id, agent: { ...created } };
    },
    ref: (id) => {
      const timeline = {
        refetch: async (args) => {
          counters.timelineRefetchCalls.push({ id, args });
          if (onRefetch) return onRefetch(id, args);
          return { entries: timelineEntriesById.get(id) ?? [] };
        },
        append: async (row) => {
          counters.sendMessageCalls.push({ id, row });
          return { ok: true };
        },
      };
      if (enableTimelineSubscribe) {
        timeline.subscribe = (handler) => {
          counters.timelineSubscribeCalls.push(id);
          let set = timelineSubscribers.get(id);
          if (!set) {
            set = new Set();
            timelineSubscribers.set(id, set);
          }
          set.add(handler);
          let released = false;
          const unsub = () => {
            if (released) return;
            released = true;
            counters.timelineUnsubscribeCalls.push(id);
            set.delete(handler);
            if (set.size === 0) timelineSubscribers.delete(id);
          };
          unsub.ready = Promise.resolve();
          return unsub;
        };
      }
      return {
        refresh: async () => {
          counters.refreshCalls.push(id);
          const found = agentsById.get(id);
          if (!found) throw new Error(`Agent ${id} not found`);
          return { agent: { ...found } };
        },
        archive: async () => {
          const found = agentsById.get(id);
          if (!found) throw new Error(`Agent ${id} not found`);
          found.archivedAt = "2026-12-24T09:00:00.000Z";
          found.status = "closed";
          found.activeTurn = null;
          return { archivedAt: found.archivedAt };
        },
        reload: async () => {
          const found = agentsById.get(id);
          if (!found) throw new Error(`Agent ${id} not found`);
          found.archivedAt = null;
          found.status = "idle";
          return { agent: { ...found } };
        },
        sendMessage: async (message) => {
          counters.sendMessageCalls.push({ id, message });
          return { ok: true };
        },
        timeline,
      };
    },
  };

  if (enableAgentSubscribe) {
    agentsApi.subscribe = (handler) => {
      counters.agentSubscribeCalls += 1;
      agentSubscribers.add(handler);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        counters.agentUnsubscribeCalls += 1;
        agentSubscribers.delete(handler);
      };
    };
  }

  const paseo = {
    agents: agentsApi,
    workspaces: {
      list: async () => ({ workspaces: [] }),
      ref: (workspaceId) => ({
        refresh: async () => ({
          id: workspaceId,
          workspaceDirectory: `/tmp/${workspaceId}`,
          archivingAt: null,
        }),
        agents: {
          create: (params) => agentsApi.create({ ...params, workspaceId }),
        },
      }),
    },
    providers: {
      list: async () => ({
        providers: [
          {
            id: "codex",
            models: [{ id: "gpt-5.4" }],
            modes: [{ id: "default" }],
          },
        ],
      }),
      listModes: async (provider) => ({
        provider,
        modes: [{ id: "default", label: "Default" }],
      }),
      listModels: async (provider) => ({
        provider,
        models: [{ id: "gpt-5.4", provider, isDefault: true, isSelectable: true }],
      }),
    },
  };

  return {
    paseo,
    counters,
    resetCounters,
    agentsById,
    emitAgentUpdate,
    pushUpsert,
    pushRemove,
    setAgentSilent,
    removeAgentSilent,
    setTimelineEntries,
    emitTimelineEvent,
    setGeneration: (nextGen) => {
      generation = nextGen;
    },
  };
}

function createServerHarness(t, initialAgents, daemonOptions = {}, registerOptions = {}) {
  const store = createMemoryStore();
  const daemon = createMockDaemon(initialAgents, daemonOptions);
  const handlers = new Map();
  const hooks = new Map();
  const snapshotBuilds = [];

  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
      subscribe: () => () => {},
    }),
    handle: (contract, fn) => {
      handlers.set(contract, fn);
    },
    addHook: (name, fn) => {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => {
        const current = hooks.get(name) ?? [];
        const index = current.indexOf(fn);
        if (index >= 0) current.splice(index, 1);
      };
    },
  };

  const dispose = registerMatterBoardServer(server, store, {
    debounceMs: 15,
    burstDebounceMs: 30,
    activeReconcileIntervalMs: 60_000,
    recentIdleReconcileIntervalMs: 60_000,
    longIdleReconcileIntervalMs: 60_000,
    fullReconcileIntervalMs: 600_000,
    onSnapshotBuilt: (workspaceId, effectiveRootAgentId) => {
      snapshotBuilds.push({ workspaceId, effectiveRootAgentId });
    },
    ...registerOptions,
  });
  t.after(() => dispose());

  const rpc = (contract, input = {}, ctx = {}) => {
    const handler = handlers.get(contract);
    assert.ok(handler, `missing handler for ${contract.name}`);
    return handler({ workspaceId: "ws-a", ...input }, { paseo: daemon.paseo, ...ctx });
  };

  const hook = async (name, payload) => {
    const list = hooks.get(name) ?? [];
    const results = [];
    for (const fn of list) {
      results.push(await fn(payload, { paseo: daemon.paseo }));
    }
    return results;
  };

  const subscribe = async (workspaceId = "ws-a", focusedAgentId = null) => {
    const handler = handlers.get(contracts.boardSubscribeContract);
    assert.ok(handler, "missing subscribe handler");
    const controller = new AbortController();
    const snapshots = [];
    const cleanup = await handler(
      { workspaceId, focusedAgentId },
      {
        paseo: daemon.paseo,
        signal: controller.signal,
        push: async (snapshot) => {
          snapshots.push(snapshot);
        },
      },
    );
    const unsubscribe = () => {
      controller.abort();
      cleanup?.();
    };
    return { snapshots, unsubscribe };
  };

  return {
    store,
    daemon,
    rpc,
    hook,
    subscribe,
    snapshotBuilds,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// 1. HostAgentDirectoryCache: cold start, pagination, inflight dedup, indexes
// ---------------------------------------------------------------------------
test("HostAgentDirectoryCache: paginated cold start deduplicates concurrent ensureReady and buffers inflight updates", async (t) => {
  const initialAgents = Array.from({ length: 230 }, (_, index) =>
    makeAgent(`agent-${index}`, {
      workspaceId: index % 2 === 0 ? "ws-a" : "ws-b",
      archivedAt: index >= 150 ? BASE_TIME : null,
    }),
  );
  const daemon = createMockDaemon(initialAgents, { listDelayMs: 15 });
  const dirtyEvents = [];
  const cache = new HostAgentDirectoryCache({
    onDirtyWorkspaces: (wsIds, reason) => dirtyEvents.push({ wsIds: [...wsIds].sort(), reason }),
  });
  t.after(() => cache.dispose());

  const readyCalls = [
    cache.ensureReady(daemon.paseo),
    cache.ensureReady(daemon.paseo),
    cache.ensureReady(daemon.paseo),
    cache.ensureReady(daemon.paseo),
  ];
  // Emit an update for page-0 agent-0 after page 0 was already read but while page 1/2 are still paging.
  await delay(20);
  daemon.pushUpsert(
    makeAgent("agent-0", {
      workspaceId: "ws-a",
      title: "updated-during-cold-start",
      updatedAt: "2026-12-24T08:05:00.000Z",
    }),
  );

  await Promise.all(readyCalls);

  assert.equal(cache.isReady(), true);
  assert.equal(cache.isLiveSubscribed(), true);
  assert.equal(daemon.counters.listCalls, 3, "230 agents / 100 per page = 3 pages, shared across 4 concurrent callers");
  assert.equal(daemon.counters.listSubscribeFlagCalls, 1, "subscribe flag sent only on page 0");
  assert.equal(daemon.counters.agentSubscribeCalls, 1);
  assert.equal(cache.getAllAgents().length, 230);
  assert.equal(cache.getActiveAgents().length, 150);
  assert.equal(
    cache.getAgent("agent-0")?.title,
    "updated-during-cold-start",
    "buffered live upsert arrived during cold start is replayed after paging",
  );
  assert.deepEqual(dirtyEvents, [{ wsIds: ["ws-a"], reason: "agent_update:upsert" }]);

  // Subsequent ensureReady is a zero-IPC no-op.
  await cache.ensureReady(daemon.paseo);
  assert.equal(daemon.counters.listCalls, 3);

  cache.dispose();
  assert.equal(daemon.counters.agentUnsubscribeCalls, 1);
  assert.equal(daemon.counters.ownedSubscriptionReleaseCalls, 1);
  assert.equal(cache.isReady(), false);
  assert.equal(cache.isLiveSubscribed(), false);
});

test("HostAgentDirectoryCache: incremental upsert/remove, cross-workspace descendant dirtying, reparenting and fingerprint dedup", async (t) => {
  const l0 = makeAgent("l0", { workspaceId: "ws-a" });
  const l1 = makeAgent("l1", { workspaceId: "ws-a", parentAgentId: "l0" });
  const l2 = makeAgent("l2", { workspaceId: "ws-b", parentAgentId: "l1" });
  const l3 = makeAgent("l3", { workspaceId: "ws-c", parentAgentId: "l2" });
  const otherL1 = makeAgent("other-l1", { workspaceId: "ws-d" });
  const unrelated = makeAgent("unrelated", { workspaceId: "ws-z" });

  const daemon = createMockDaemon([l0, l1, l2, l3, otherL1, unrelated]);
  const dirtyLog = [];
  const cache = new HostAgentDirectoryCache({
    onDirtyWorkspaces: (wsIds, reason) => dirtyLog.push({ wsIds: [...wsIds].sort(), reason }),
  });
  t.after(() => cache.dispose());

  await cache.ensureReady(daemon.paseo);
  daemon.resetCounters();

  // Zero-IPC scoped queries include cross-workspace descendants.
  const scopedA = cache.getScopedBoardAgents("ws-a").map((item) => item.id).sort();
  assert.deepEqual(scopedA, ["l0", "l1", "l2", "l3"]);
  const scopedB = cache.getScopedBoardAgents("ws-b").map((item) => item.id).sort();
  assert.deepEqual(scopedB, ["l2", "l3"]);
  assert.equal(daemon.counters.listCalls, 0);

  // Upsert deep cross-workspace descendant -> marks ws-a, ws-b, ws-c dirty (not ws-d/ws-z).
  daemon.pushUpsert({ ...l3, status: "running", updatedAt: "2026-12-24T08:01:00.000Z" });
  assert.deepEqual(dirtyLog, [{ wsIds: ["ws-a", "ws-b", "ws-c"], reason: "agent_update:upsert" }]);

  // Identical fingerprint upsert does NOT emit dirty again.
  dirtyLog.length = 0;
  daemon.pushUpsert({ ...l3, status: "running", updatedAt: "2026-12-24T08:01:00.000Z" });
  assert.equal(dirtyLog.length, 0);

  // Reparent + move l2 from (ws-b, parent l1 in ws-a) to (ws-e, parent other-l1 in ws-d).
  daemon.pushUpsert({
    ...l2,
    workspaceId: "ws-e",
    parentAgentId: "other-l1",
    updatedAt: "2026-12-24T08:02:00.000Z",
  });
  assert.deepEqual(dirtyLog, [
    { wsIds: ["ws-a", "ws-b", "ws-d", "ws-e"], reason: "agent_update:upsert" },
  ]);
  assert.deepEqual(
    cache.getScopedBoardAgents("ws-a").map((item) => item.id).sort(),
    ["l0", "l1"],
  );
  assert.deepEqual(
    cache.getScopedBoardAgents("ws-d").map((item) => item.id).sort(),
    ["l2", "l3", "other-l1"],
  );

  // Remove l2 computes old workspace + ancestor + direct child workspace before unindexing.
  dirtyLog.length = 0;
  daemon.pushRemove("l2");
  assert.deepEqual(dirtyLog, [
    { wsIds: ["ws-c", "ws-d", "ws-e"], reason: "agent_update:remove" },
  ]);
  assert.equal(cache.getAgent("l2"), undefined);
  assert.deepEqual(cache.getDirectChildren("other-l1"), []);
  assert.equal(daemon.counters.listCalls, 0);
});

test("HostAgentDirectoryCache: generation change and seq gap self-heal via full reconcile while ignoring duplicate seq", async (t) => {
  const a1 = makeAgent("a1", { workspaceId: "ws-a" });
  const daemon = createMockDaemon([a1]);
  const dirtyLog = [];
  const cache = new HostAgentDirectoryCache({
    onDirtyWorkspaces: (wsIds, reason) => dirtyLog.push({ wsIds: [...wsIds].sort(), reason }),
  });
  t.after(() => cache.dispose());

  await cache.ensureReady(daemon.paseo);
  daemon.resetCounters();

  // Normal sequential events: seq 1 -> 2.
  daemon.pushUpsert({ ...a1, title: "v1" }, { generation: "gen-1", seq: 1 });
  daemon.pushUpsert({ ...a1, title: "v2" }, { generation: "gen-1", seq: 2 });
  assert.equal(daemon.counters.listCalls, 0);
  assert.equal(cache.getStats().gapReconcileCount, 0);

  // Out-of-order / duplicate seq <= 2 is ignored.
  dirtyLog.length = 0;
  daemon.pushUpsert({ ...a1, title: "stale-duplicate" }, { generation: "gen-1", seq: 2 });
  daemon.pushUpsert({ ...a1, title: "stale-old" }, { generation: "gen-1", seq: 1 });
  assert.equal(cache.getAgent("a1")?.title, "v2");
  assert.equal(dirtyLog.length, 0);
  assert.equal(daemon.counters.listCalls, 0);

  // Simulate missed agent on daemon + seq jump from 2 -> 5.
  daemon.setAgentSilent(makeAgent("missed-during-drop", { workspaceId: "ws-b" }));
  daemon.pushUpsert({ ...a1, title: "v5" }, { generation: "gen-1", seq: 5 });
  await delay(20);

  assert.equal(cache.getStats().gapReconcileCount, 1);
  assert.equal(daemon.counters.listWithArchived, 1, "gap triggers full reconcile");
  assert.ok(cache.getAgent("missed-during-drop"), "full reconcile restores missed agent");
  assert.ok(
    dirtyLog.some((entry) => entry.reason === "reconcile:gap" && entry.wsIds.includes("ws-b")),
    "reconcile marks workspace of recovered agent dirty",
  );

  // Generation change (daemon restart) resets seq tracking and triggers full reconcile.
  daemon.resetCounters();
  daemon.setAgentSilent(makeAgent("after-restart", { workspaceId: "ws-c" }));
  daemon.pushUpsert({ ...a1, title: "v-gen2" }, { generation: "gen-2", seq: 1 });
  await delay(20);

  assert.equal(cache.getStats().gapReconcileCount, 2);
  assert.equal(cache.getStats().lastGeneration, "gen-2");
  assert.equal(cache.getStats().lastSeq, 1);
  assert.equal(daemon.counters.listWithArchived, 1);
  assert.ok(cache.getAgent("after-restart"));
});

test("HostAgentDirectoryCache: activeOnly reconcile preserves archived agents, refreshes disappeared unarchived, and emits all dirty workspaces on full fallback", async (t) => {
  const archived = makeAgent("arch-1", { workspaceId: "ws-a", archivedAt: BASE_TIME, status: "closed" });
  const active1 = makeAgent("act-1", { workspaceId: "ws-a" });
  const active2 = makeAgent("act-2", { workspaceId: "ws-b" });
  const daemon = createMockDaemon([archived, active1, active2]);
  const dirtyLog = [];
  const cache = new HostAgentDirectoryCache({
    onDirtyWorkspaces: (wsIds, reason) => dirtyLog.push({ wsIds: [...wsIds].sort(), reason }),
  });
  t.after(() => cache.dispose());

  await cache.ensureReady(daemon.paseo);
  daemon.resetCounters();

  // Externally archive active2 without sending subscribe event.
  daemon.setAgentSilent({ ...active2, archivedAt: "2026-12-24T09:00:00.000Z", status: "closed" });
  await cache.reconcileNow(daemon.paseo, { activeOnly: true, reason: "periodic" });

  assert.equal(daemon.counters.listActiveOnly, 1);
  assert.equal(daemon.counters.listWithArchived, 0);
  assert.deepEqual(daemon.counters.refreshCalls, ["act-2"]);
  assert.ok(cache.getAgent("arch-1"), "known archived agent preserved across activeOnly reconcile");
  assert.equal(cache.getAgent("act-2")?.archivedAt, "2026-12-24T09:00:00.000Z");
  assert.ok(dirtyLog.some((entry) => entry.wsIds.includes("ws-b")));

  // Now test >5 missing unarchived agents + simultaneous active update in ws-a -> full fallback emits ws-a too.
  const manyAgents = [
    makeAgent("stay-active", { workspaceId: "ws-a" }),
    ...Array.from({ length: 7 }, (_, idx) => makeAgent(`vanish-${idx}`, { workspaceId: "ws-c" })),
  ];
  const daemon2 = createMockDaemon(manyAgents);
  const dirtyLog2 = [];
  const cache2 = new HostAgentDirectoryCache({
    onDirtyWorkspaces: (wsIds, reason) => dirtyLog2.push({ wsIds: [...wsIds].sort(), reason }),
  });
  t.after(() => cache2.dispose());
  await cache2.ensureReady(daemon2.paseo);
  daemon2.resetCounters();

  daemon2.setAgentSilent({ ...manyAgents[0], title: "updated-before-fallback" });
  for (let idx = 0; idx < 7; idx += 1) {
    daemon2.removeAgentSilent(`vanish-${idx}`);
  }
  await cache2.reconcileNow(daemon2.paseo, { activeOnly: true, reason: "periodic" });

  const allEmitted = new Set(dirtyLog2.flatMap((item) => item.wsIds));
  assert.equal(daemon2.counters.listActiveOnly, 1);
  assert.equal(daemon2.counters.listWithArchived, 1, "falls back to full reconcile when >5 active vanish");
  assert.equal(allEmitted.has("ws-a"), true, "dirty workspace from active pass is still emitted");
  assert.equal(allEmitted.has("ws-c"), true, "dirty workspace from vanished agents is emitted");
});

test("HostAgentDirectoryCache: smoothly degrades when mock paseo lacks agents.subscribe", async (t) => {
  const daemon = createMockDaemon([makeAgent("a1")], { enableAgentSubscribe: false });
  assert.equal(supportsHostAgentSubscribe(daemon.paseo), false);

  const cache = new HostAgentDirectoryCache();
  t.after(() => cache.dispose());
  await cache.ensureReady(daemon.paseo);
  assert.equal(cache.isReady(), true);
  assert.equal(cache.isLiveSubscribed(), false);
  assert.equal(cache.getScopedBoardAgents("ws-a").length, 1);
});

// ---------------------------------------------------------------------------
// 2. Event-driven scheduler, root dedup, revision/digest, hooks & reconcile
// ---------------------------------------------------------------------------
test("Event-driven scheduler: 0 idle IPC/builds, targeted dirty build, root dedup, and monotonic revision only on digest change", async (t) => {
  const l0a = makeAgent("l0-a", { workspaceId: "ws-a" });
  const l1a = makeAgent("l1-a", { workspaceId: "ws-a", parentAgentId: "l0-a", title: "Alpha" });
  const l2a = makeAgent("l2-a", { workspaceId: "ws-b", parentAgentId: "l1-a", title: "CrossWorker" });
  const l1c = makeAgent("l1-c", { workspaceId: "ws-c", title: "Gamma" });

  const harness = createServerHarness(t, [l0a, l1a, l2a, l1c]);

  // 3 subscribers on ws-a with different focusedAgentId resolving to the SAME effectiveRootAgentId ("l0-a"),
  // plus 1 subscriber on ws-c.
  const subA1 = await harness.subscribe("ws-a", null);
  const subA2 = await harness.subscribe("ws-a", "l1-a");
  const subA3 = await harness.subscribe("ws-a", "l2-a");
  const subC = await harness.subscribe("ws-c", null);
  t.after(() => {
    subA1.unsubscribe();
    subA2.unsubscribe();
    subA3.unsubscribe();
    subC.unsubscribe();
  });

  assert.equal(subA1.snapshots.length, 1);
  assert.equal(subA2.snapshots.length, 1);
  assert.equal(subA3.snapshots.length, 1);
  assert.equal(subC.snapshots.length, 1);
  assert.equal(subA1.snapshots[0].revision, 1);
  assert.equal(typeof subA1.snapshots[0].digest, "string");
  assert.ok(contracts.workspaceBoardSnapshotSchema.parse(subA1.snapshots[0]));

  // Backward compatibility: snapshot without revision/digest still parses.
  const legacySnapshot = { ...subA1.snapshots[0] };
  delete legacySnapshot.revision;
  delete legacySnapshot.digest;
  assert.ok(contracts.workspaceBoardSnapshotSchema.parse(legacySnapshot));

  // Reset counters after warm-up and verify complete idle silence (0 IPC, 0 builds, 0 pushes).
  harness.daemon.resetCounters();
  harness.snapshotBuilds.length = 0;
  await delay(180);
  assert.equal(harness.daemon.counters.listCalls, 0, "idle state incurs 0 agents.list IPC");
  assert.equal(harness.snapshotBuilds.length, 0, "idle state incurs 0 snapshot builds");
  assert.equal(subA1.snapshots.length, 1);
  assert.equal(subC.snapshots.length, 1);

  // Single agent_update in ws-a -> 0 agents.list, ONLY 1 build for all 3 ws-a subscribers, 0 builds for ws-c.
  harness.daemon.pushUpsert({
    ...l1a,
    title: "Alpha v2",
    updatedAt: "2026-12-24T08:05:00.000Z",
  });
  await delay(60);

  assert.equal(harness.daemon.counters.listCalls, 0);
  assert.equal(harness.snapshotBuilds.length, 1, "3 subscribers sharing effectiveRootAgentId share 1 snapshot build");
  assert.equal(harness.snapshotBuilds[0].workspaceId, "ws-a");
  assert.equal(subA1.snapshots.length, 2);
  assert.equal(subA2.snapshots.length, 2);
  assert.equal(subA3.snapshots.length, 2);
  assert.equal(subC.snapshots.length, 1, "unrelated ws-c receives 0 pushes");
  assert.equal(subA1.snapshots[1].revision, 2);
  assert.equal(subA2.snapshots[1].revision, 2);
  assert.equal(subA3.snapshots[1].revision, 2);
  assert.notEqual(subA1.snapshots[1].digest, subA1.snapshots[0].digest);

  // Hook on cross-workspace l2a (in ws-b, parent l1a in ws-a) marks ws-a dirty, NOT ws-c.
  harness.snapshotBuilds.length = 0;
  await harness.hook("agent.turn.before", {
    agent: { id: "l2-a", workspaceId: "ws-b", parentAgentId: "l1-a", title: "CrossWorker" },
    turnId: "turn-l2-1",
  });
  await delay(60);

  assert.equal(harness.daemon.counters.listCalls, 0);
  assert.equal(harness.snapshotBuilds.length, 1);
  assert.equal(harness.snapshotBuilds[0].workspaceId, "ws-a");
  assert.equal(subA1.snapshots.length, 3);
  assert.equal(subA1.snapshots[2].revision, 3);
  assert.equal(subC.snapshots.length, 1, "unrelated ws-c still untouched by cross-workspace hook");

  // Same-content read via boardGetRpc must NOT bump revision.
  const sameRead = await harness.rpc(contracts.boardGetRpc, { workspaceId: "ws-a" });
  assert.equal(sameRead.revision, 3);
  assert.equal(sameRead.digest, subA1.snapshots[2].digest);
  assert.equal(harness.daemon.counters.listCalls, 0);
});

test("Event-driven write RPCs, resolveMatter and unarchiveMatter incur 0 full host scans in live-subscribed mode", async (t) => {
  const l0 = makeAgent("l0", { workspaceId: "ws-a" });
  const l1 = makeAgent("l1", { workspaceId: "ws-a", parentAgentId: "l0", title: "Task 1" });
  const archived = makeAgent("l1-arch", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    title: "Archived Task",
    archivedAt: BASE_TIME,
    status: "closed",
  });
  const harness = createServerHarness(t, [l0, l1, archived]);
  const sub = await harness.subscribe("ws-a");
  t.after(() => sub.unsubscribe());

  harness.daemon.resetCounters();

  // 1. Update matter
  const updated = await harness.rpc(contracts.boardUpdateMatterRpc, {
    workspaceId: "ws-a",
    agentId: "l1",
    summary: "阶段一完成",
    needsUser: true,
    needsUserReason: "请确认发布",
  });
  assert.equal(harness.daemon.counters.listCalls, 0);
  assert.equal(updated.revision, 2);
  const card = updated.matters.find((item) => item.agentId === "l1");
  assert.ok(card?.resolutionToken);

  // 2. resolveMatter (complete)
  const completed = await harness.rpc(contracts.boardCompleteMatterRpc, {
    workspaceId: "ws-a",
    agentId: "l1",
    expectedResolutionToken: card.resolutionToken,
  });
  assert.equal("issue" in completed, false);
  assert.equal(harness.daemon.counters.listCalls, 0, "resolveMatter incurs 0 agents.list IPC");
  assert.equal(completed.revision, 3);

  // 3. Sort mode RPC
  const sorted = await harness.rpc(contracts.boardSetSortModeRpc, {
    workspaceId: "ws-a",
    sortMode: "created",
  });
  assert.equal(harness.daemon.counters.listCalls, 0);
  assert.equal(sorted.sortMode, "created");

  // 4. Unarchive RPC writes refreshed agent back to cache with 0 host scans.
  const unarchived = await harness.rpc(contracts.boardUnarchiveMatterRpc, {
    workspaceId: "ws-a",
    agentId: "l1-arch",
  });
  assert.equal("issue" in unarchived, false);
  assert.equal(harness.daemon.counters.listCalls, 0);
  assert.equal(unarchived.matters.find((item) => item.agentId === "l1-arch")?.archived, false);
});

test("Adaptive low-frequency reconcile runs active/full cadence and stops completely once all subscribers leave", async (t) => {
  const l0 = makeAgent("l0", { workspaceId: "ws-a" });
  const l1 = makeAgent("l1", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    status: "running",
    activeTurn: { turnId: "t-1", startedAt: BASE_TIME },
  });
  const archived = makeAgent("l1-ext", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    archivedAt: BASE_TIME,
    status: "closed",
  });

  const harness = createServerHarness(
    t,
    [l0, l1, archived],
    {},
    {
      activeReconcileIntervalMs: 35,
      recentIdleReconcileIntervalMs: 70,
      longIdleReconcileIntervalMs: 100,
      fullReconcileIntervalMs: 110,
    },
  );
  const sub = await harness.subscribe("ws-a");
  harness.daemon.resetCounters();

  // Wait for at least one active reconcile (includeArchived: false).
  await delay(55);
  assert.ok(harness.daemon.counters.listActiveOnly >= 1, "active reconcile runs while running agent exists");

  // Silently unarchive l1-ext on daemon (simulating external unarchive without hook).
  harness.daemon.setAgentSilent({ ...archived, archivedAt: null, status: "idle" });
  await delay(130);
  assert.ok(harness.daemon.counters.listWithArchived >= 1, "full reconcile runs when fullReconcileIntervalMs elapses");
  const latest = sub.snapshots.at(-1);
  assert.equal(latest.matters.find((item) => item.agentId === "l1-ext")?.archived, false);

  // Unsubscribe last subscriber -> reconcile timer stops completely.
  sub.unsubscribe();
  await delay(30);
  harness.daemon.resetCounters();
  await delay(140);
  assert.equal(harness.daemon.counters.listCalls, 0, "no reconcile timers run with 0 subscribers and 0 pending batches");
});

test("CompletionBatches.settle and matter_spawn_agent countActiveChildren read live hostCache with 0 agents.list IPC and gracefully fall back without it", async (t) => {
  const lead = makeAgent("lead-1", { workspaceId: "ws-a", labels: { "matter.role": "lead" } });
  const worker1 = makeAgent("w-1", {
    workspaceId: "ws-a",
    parentAgentId: "lead-1",
    status: "running",
    activeTurn: { turnId: "t-w1", startedAt: BASE_TIME },
  });
  const worker2 = makeAgent("w-2", {
    workspaceId: "ws-b",
    parentAgentId: "lead-1",
    status: "running",
    activeTurn: { turnId: "t-w2", startedAt: BASE_TIME },
  });

  const daemon = createMockDaemon([lead, worker1, worker2]);
  daemon.setTimelineEntries("w-1", [
    { turnId: "t-w1", item: { type: "assistant_message", text: "Worker 1 finished cleanly" } },
  ]);
  const store = createMemoryStore();
  const cache = new HostAgentDirectoryCache();
  t.after(() => cache.dispose());
  await cache.ensureReady(daemon.paseo);

  // 1. CompletionBatches with live hostCache -> 0 agents.list on settle.
  const batches = new CompletionBatches(store, { persist: false, hostCache: cache });
  t.after(() => batches.dispose());
  daemon.resetCounters();

  store.recordTurnBefore("w-1", "ws-a", "t-w1");
  batches.start({ id: "w-1", workspaceId: "ws-a", parentAgentId: "lead-1", title: "W1" }, daemon.paseo);
  // Mark w-2 finished in cache so batch can seal and deliver.
  daemon.pushUpsert({ ...worker1, status: "idle", activeTurn: null });
  daemon.pushUpsert({ ...worker2, status: "idle", activeTurn: null });
  store.recordTurnAfter("w-1", "ws-a", { kind: "completed" }, "t-w1");
  await batches.finish({ id: "w-1", workspaceId: "ws-a", parentAgentId: "lead-1", title: "W1" }, daemon.paseo, {
    kind: "completed",
  });
  assert.equal(daemon.counters.listCalls, 0, "CompletionBatches.settle uses live hostCache with 0 agents.list");
  assert.equal(daemon.counters.sendMessageCalls.length, 1, "batch delivered completion message to parent lead");

  // 2. matter_spawn_agent countActiveChildren uses live hostCache with 0 agents.list.
  daemon.pushUpsert({ ...worker1, status: "running", activeTurn: { turnId: "t-2", startedAt: BASE_TIME } });
  daemon.pushUpsert({ ...worker2, status: "running", activeTurn: { turnId: "t-3", startedAt: BASE_TIME } });
  daemon.resetCounters();

  const tools = createMatterAgentTools({
    store,
    notifyWorkspaceChanged: () => {},
    getOrchestrationSettings: () => ({
      enableOrchestration: true,
      maxL2Concurrency: 2,
      leadConfig: { mode: "inherit" },
      workerConfig: { mode: "inherit" },
    }),
    hostCache: cache,
  });
  const spawnTool = tools.find((item) => item.name === "matter_spawn_agent");
  assert.ok(spawnTool);

  const blockedResult = await spawnTool.execute(
    { role: "worker", title: "W3", prompt: "do work", workspaceId: "ws-a" },
    { agent: { id: "lead-1", workspaceId: "ws-a" }, paseo: daemon.paseo },
  );
  assert.equal(blockedResult.isError, true);
  assert.equal(blockedResult.structuredContent?.code, "concurrency_limit");
  assert.equal(daemon.counters.listCalls, 0, "countActiveChildren reads hostCache with 0 agents.list");

  // Close w-2 in cache -> now 1 active child < limit 2 -> spawn succeeds with 0 agents.list.
  daemon.pushUpsert({ ...worker2, status: "closed", activeTurn: null });
  const okResult = await spawnTool.execute(
    { role: "worker", title: "W3", prompt: "do work", workspaceId: "ws-a" },
    { agent: { id: "lead-1", workspaceId: "ws-a" }, paseo: daemon.paseo },
  );
  assert.notEqual(okResult.isError, true);
  assert.equal(daemon.counters.listCalls, 0);
  assert.equal(daemon.counters.createAgentCalls.length, 1);

  // 3. Fallback when hostCache is not provided / not live-subscribed -> uses agents.list.
  const fallbackTools = createMatterAgentTools({
    store,
    notifyWorkspaceChanged: () => {},
    getOrchestrationSettings: () => ({
      enableOrchestration: true,
      maxL2Concurrency: 5,
      leadConfig: { mode: "inherit" },
      workerConfig: { mode: "inherit" },
    }),
  });
  const fallbackSpawn = fallbackTools.find((item) => item.name === "matter_spawn_agent");
  daemon.resetCounters();
  const fallbackOk = await fallbackSpawn.execute(
    { role: "worker", title: "W4", prompt: "fallback work", workspaceId: "ws-a" },
    { agent: { id: "lead-1", workspaceId: "ws-a" }, paseo: daemon.paseo },
  );
  assert.notEqual(fallbackOk.isError, true);
  assert.equal(daemon.counters.listCalls, 1, "falls back to agents.list when hostCache is absent");
});

// ---------------------------------------------------------------------------
// 3. MatterBoardStore.resolutionToken cache: exact SHA-256 parity + LRU bound
// ---------------------------------------------------------------------------
test("MatterBoardStore.resolutionToken: cache hits, 100% SHA-256 byte parity, invalidation, and bounded LRU size", (t) => {
  const store = createMemoryStore();
  t.after(() => store.dispose());

  const expectedHash = (card) => {
    const record = store.getMatter(card.matterId) ?? store.getMatter(card.agentId);
    return createHash("sha256")
      .update(
        JSON.stringify([
          card.workspaceId,
          card.matterId,
          card.agentId,
          card.turnId,
          card.turnStartedAt,
          card.turnEndedAt,
          card.status,
          card.statusChangedAt,
          card.reportedStatus,
          card.needsUser,
          record?.reportedAt,
          record?.reportRevision ?? 0,
          record?.attentionAckAt,
          card.attentions,
        ]),
      )
      .digest("base64url");
  };

  const baseCard = {
    matterId: "m-1",
    agentId: "a-1",
    parentAgentId: "l0",
    rootAgentId: "l0",
    workspaceId: "ws-a",
    title: "Test Card",
    status: "working",
    reportedStatus: null,
    stage: null,
    summary: null,
    progress: null,
    needsUser: false,
    needsUserReason: null,
    recommendation: null,
    attentions: [],
    lastActivityAt: BASE_TIME,
    lastTurnStartedAt: BASE_TIME,
    createdAt: BASE_TIME,
    statusChangedAt: BASE_TIME,
    completedAt: null,
    archivedAt: null,
    agentStatus: "running",
    archived: false,
    paseoArchived: false,
    hidden: false,
    hasRunningDescendant: false,
    subagents: [],
    turnId: "turn-1",
    turnStartedAt: BASE_TIME,
    turnEndedAt: null,
  };

  const token1 = store.resolutionToken(baseCard);
  assert.equal(token1, expectedHash(baseCard));
  assert.deepEqual(store.getResolutionTokenCacheStats(), { hits: 0, misses: 1, size: 1 });

  // Second call with identical inputs hits cache.
  const token2 = store.resolutionToken({ ...baseCard });
  assert.equal(token2, token1);
  assert.deepEqual(store.getResolutionTokenCacheStats(), { hits: 1, misses: 1, size: 1 });

  // Unrelated UI field (title/summary) change still hits cache and preserves exact token.
  const tokenTitleChanged = store.resolutionToken({ ...baseCard, title: "Renamed", summary: "New summary" });
  assert.equal(tokenTitleChanged, token1);
  assert.equal(store.getResolutionTokenCacheStats().hits, 2);

  // Mutating turnId, status, attentions, reportRevision, and attentionAckAt all invalidate cleanly.
  const cardNewTurn = { ...baseCard, turnId: "turn-2" };
  assert.equal(store.resolutionToken(cardNewTurn), expectedHash(cardNewTurn));
  assert.notEqual(store.resolutionToken(cardNewTurn), token1);

  const cardWithAttention = {
    ...cardNewTurn,
    status: "waiting_user",
    needsUser: true,
    attentions: [{ kind: "permission", agentId: "a-1", agentTitle: "Test Card", detail: "Approve" }],
  };
  assert.equal(store.resolutionToken(cardWithAttention), expectedHash(cardWithAttention));

  store.upsertMatter("m-1", { workspaceId: "ws-a", summary: "reported", reportedAt: BASE_TIME });
  const tokenAfterReport = store.resolutionToken(cardWithAttention);
  assert.equal(tokenAfterReport, expectedHash(cardWithAttention));

  store.clearAttention("m-1", "ws-a");
  const tokenAfterAck = store.resolutionToken(cardWithAttention);
  assert.equal(tokenAfterAck, expectedHash(cardWithAttention));
  assert.notEqual(tokenAfterAck, tokenAfterReport);

  // Bounded LRU size <= 1024.
  for (let i = 0; i < 1200; i += 1) {
    store.resolutionToken({ ...baseCard, matterId: `m-bulk-${i}`, agentId: `a-bulk-${i}` });
  }
  assert.ok(store.getResolutionTokenCacheStats().size <= 1024);

  store.dispose();
  assert.equal(store.getResolutionTokenCacheStats().size, 0);
});

// ---------------------------------------------------------------------------
// 4. LiveActivityStreamTracker: stream events, dedup, release & fallback
// ---------------------------------------------------------------------------
test("LiveActivityStreamTracker: hydrates once, streams tool_call/assistant_message, deduplicates unchanged text, and releases on finish/summary/dropWorkspace", async (t) => {
  const l1 = makeAgent("l1", {
    workspaceId: "ws-a",
    status: "running",
    activeTurn: { turnId: "turn-1", startedAt: BASE_TIME },
  });
  const daemon = createMockDaemon([l1], { enableTimelineSubscribe: true });
  daemon.setTimelineEntries("l1", [
    {
      turnId: "turn-1",
      item: { type: "tool_call", name: "Read", input: { path: "server/matter/register.ts" } },
    },
  ]);

  const changes = [];
  const tracker = new LiveActivityStreamTracker({
    onActivityChange: (agentId, workspaceIds, activity) => {
      changes.push({ agentId, workspaceIds: [...workspaceIds], text: activity?.text ?? null });
    },
  });
  t.after(() => tracker.dispose());

  // Cold attach: 1 subscribe + 1 limit:4 hydration refetch.
  const first = await tracker.collectForRunningAgents(daemon.paseo, "ws-a", [l1], Date.now(), {
    eligibleAgentIds: new Set(["l1"]),
    keepStreams: true,
  });
  assert.equal(first.get("l1")?.text, "读取 matter/register.ts");
  assert.equal(daemon.counters.timelineSubscribeCalls.length, 1);
  assert.equal(daemon.counters.timelineRefetchCalls.length, 1);
  assert.equal(daemon.counters.timelineRefetchCalls[0].args.limit, 4);
  assert.equal(tracker.getActiveStreamCount(), 1);

  // Subsequent collect for same turn incurs 0 additional refetch/subscribe calls.
  await tracker.collectForRunningAgents(daemon.paseo, "ws-a", [l1], Date.now() + 1000, {
    eligibleAgentIds: new Set(["l1"]),
    keepStreams: true,
  });
  assert.equal(daemon.counters.timelineSubscribeCalls.length, 1);
  assert.equal(daemon.counters.timelineRefetchCalls.length, 1);

  // Push live tool_call -> updates activity & notifies once.
  daemon.emitTimelineEvent("l1", {
    type: "timeline",
    turnId: "turn-1",
    item: { type: "tool_call", name: "Bash", input: { command: "npm test" } },
  });
  assert.equal(tracker.getCachedActivity("l1")?.text, "运行 npm test");
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], { agentId: "l1", workspaceIds: ["ws-a"], text: "运行 npm test" });

  // Duplicate tool_call with identical extracted text does NOT trigger onActivityChange.
  daemon.emitTimelineEvent("l1", {
    type: "timeline",
    turnId: "turn-1",
    item: { type: "tool_call", name: "Bash", input: { command: "npm test" } },
  });
  assert.equal(changes.length, 1);

  // Push assistant_message -> updates activity & notifies.
  daemon.emitTimelineEvent("l1", {
    type: "timeline",
    turnId: "turn-1",
    item: { type: "assistant_message", text: "正在验收测试结果" },
  });
  assert.equal(changes.length, 2);
  assert.equal(changes[1].text, "正在验收测试结果");

  // Release condition 1: L1 reports summary (no longer in eligibleAgentIds) -> immediately unsubscribes.
  await tracker.collectForRunningAgents(daemon.paseo, "ws-a", [l1], Date.now() + 2000, {
    eligibleAgentIds: new Set(),
    keepStreams: true,
  });
  assert.equal(tracker.getActiveStreamCount(), 0);
  assert.equal(daemon.counters.timelineUnsubscribeCalls.length, 1);

  // Re-attach for Release condition 2: turn_completed releases stream immediately.
  await tracker.collectForRunningAgents(daemon.paseo, "ws-a", [l1], Date.now() + 3000, {
    eligibleAgentIds: new Set(["l1"]),
    keepStreams: true,
  });
  assert.equal(tracker.getActiveStreamCount(), 1);
  daemon.emitTimelineEvent("l1", { type: "turn_completed", turnId: "turn-1", nextTurnPending: false });
  assert.equal(tracker.getActiveStreamCount(), 0);
  assert.equal(daemon.counters.timelineUnsubscribeCalls.length, 2);

  // Re-attach for Release condition 3: dropWorkspace (last subscriber leaves) releases stream immediately.
  await tracker.collectForRunningAgents(daemon.paseo, "ws-a", [l1], Date.now() + 4000, {
    eligibleAgentIds: new Set(["l1"]),
    keepStreams: true,
  });
  assert.equal(tracker.getActiveStreamCount(), 1);
  tracker.dropWorkspace("ws-a");
  assert.equal(tracker.getActiveStreamCount(), 0);
  assert.equal(daemon.counters.timelineUnsubscribeCalls.length, 3);
});

test("LiveActivityStreamTracker: seamlessly falls back to RunningActivityProbe when timeline.subscribe is absent", async (t) => {
  const l1 = makeAgent("l1", {
    workspaceId: "ws-a",
    status: "running",
    activeTurn: { turnId: "turn-1", startedAt: BASE_TIME },
  });
  const daemon = createMockDaemon([l1], { enableTimelineSubscribe: false });
  daemon.setTimelineEntries("l1", [
    {
      turnId: "turn-1",
      item: { type: "tool_call", name: "Bash", input: { command: "npm run typecheck" } },
    },
  ]);

  const tracker = new LiveActivityStreamTracker();
  t.after(() => tracker.dispose());

  const first = await tracker.collectForRunningAgents(daemon.paseo, "ws-a", [l1], 10_000, {
    eligibleAgentIds: new Set(["l1"]),
    keepStreams: true,
  });
  assert.equal(first.get("l1")?.text, "运行 npm run typecheck");
  assert.equal(tracker.getActiveStreamCount(), 0);
  assert.equal(daemon.counters.timelineRefetchCalls.length, 1);

  // Within 5s TTL backoff, probe returns cached result with 0 extra refetch calls.
  const second = await tracker.collectForRunningAgents(daemon.paseo, "ws-a", [l1], 13_000, {
    eligibleAgentIds: new Set(["l1"]),
    keepStreams: true,
  });
  assert.equal(second.get("l1")?.text, "运行 npm run typecheck");
  assert.equal(daemon.counters.timelineRefetchCalls.length, 1);
});

// ---------------------------------------------------------------------------
// 5. 500-Agent Scale Mock Daemon Quantitative Benchmark
// ---------------------------------------------------------------------------
test("Benchmark (500 agents, 80% archived, 3 workspaces x 3 tabs, 1 L1 + 6 running L2s): O(1) incremental IPC and 0 idle churn", async (t) => {
  const workspaces = ["ws-0", "ws-1", "ws-2"];
  const agents = [];

  // 3 roots + 3 L1 leads + 6 running L2s under ws-0's L1 + 88 other active agents = 100 active.
  for (const wsId of workspaces) {
    agents.push(makeAgent(`root-${wsId}`, { workspaceId: wsId, title: `Root ${wsId}` }));
  }
  agents.push(
    makeAgent("lead-ws-0", {
      workspaceId: "ws-0",
      parentAgentId: "root-ws-0",
      title: "Lead ws-0",
      status: "running",
      activeTurn: { turnId: "turn-lead-0", startedAt: BASE_TIME },
    }),
  );
  for (let i = 0; i < 6; i += 1) {
    agents.push(
      makeAgent(`l2-ws-0-${i}`, {
        workspaceId: i % 2 === 0 ? "ws-0" : "ws-1",
        parentAgentId: "lead-ws-0",
        title: `Worker ${i}`,
        status: "running",
        activeTurn: { turnId: `turn-l2-${i}`, startedAt: BASE_TIME },
      }),
    );
  }
  agents.push(
    makeAgent("lead-ws-1", {
      workspaceId: "ws-1",
      parentAgentId: "root-ws-1",
      title: "Lead ws-1",
      status: "idle",
    }),
    makeAgent("lead-ws-2", {
      workspaceId: "ws-2",
      parentAgentId: "root-ws-2",
      title: "Lead ws-2",
      status: "idle",
    }),
  );
  while (agents.length < 100) {
    const idx = agents.length;
    const wsId = workspaces[idx % workspaces.length];
    agents.push(
      makeAgent(`active-${idx}`, {
        workspaceId: wsId,
        parentAgentId: `root-${wsId}`,
        status: "idle",
      }),
    );
  }
  // 400 archived agents (80% of 500).
  while (agents.length < 500) {
    const idx = agents.length;
    const wsId = workspaces[idx % workspaces.length];
    agents.push(
      makeAgent(`archived-${idx}`, {
        workspaceId: wsId,
        parentAgentId: `root-${wsId}`,
        status: "closed",
        archivedAt: BASE_TIME,
      }),
    );
  }
  assert.equal(agents.length, 500);

  const harness = createServerHarness(t, agents);
  harness.daemon.setTimelineEntries("lead-ws-0", [
    {
      turnId: "turn-lead-0",
      item: { type: "tool_call", name: "Bash", input: { command: "npm run benchmark" } },
    },
  ]);

  // Open 3 workspaces x 3 tabs = 9 subscribers.
  const subs = [];
  for (const wsId of workspaces) {
    for (const focused of [null, `root-${wsId}`, `lead-${wsId}`]) {
      subs.push(await harness.subscribe(wsId, focused));
    }
  }
  t.after(() => {
    for (const sub of subs) sub.unsubscribe();
  });

  // Cold start: exactly 5 host list pages (500 / 100) total across ALL 9 subscribers!
  assert.equal(harness.daemon.counters.listCalls, 5, "500 agents paged once (5 IPC calls total) for all 9 subscribers");
  // Timeline subscribe + cold hydration ONLY for the 1 running L1 without summary (0 for the 6 running L2s!).
  assert.deepEqual(harness.daemon.counters.timelineSubscribeCalls, ["lead-ws-0"]);
  assert.equal(harness.daemon.counters.timelineRefetchCalls.length, 1);
  assert.equal(harness.daemon.counters.timelineRefetchCalls[0].id, "lead-ws-0");
  // Verify selectActivityProbeCandidates picked ONLY lead-ws-0.
  const candidates = selectActivityProbeCandidates(
    agents.filter((item) => item.workspaceId === "ws-0" || item.parentAgentId === "lead-ws-0"),
    harness.store,
    { workspaceId: "ws-0" },
  );
  assert.deepEqual([...candidates], ["lead-ws-0"]);

  // Steady idle window: 0 agents.list, 0 snapshot builds, 0 timeline refetch.
  harness.daemon.resetCounters();
  harness.snapshotBuilds.length = 0;
  await delay(200);
  assert.equal(harness.daemon.counters.listCalls, 0);
  assert.equal(harness.snapshotBuilds.length, 0);
  assert.equal(harness.daemon.counters.timelineRefetchCalls.length, 0);

  // Incremental agent_update in ws-1: O(1) -> 0 agents.list, exactly 1 build (shared by 3 ws-1 tabs).
  harness.daemon.pushUpsert({
    ...harness.daemon.agentsById.get("lead-ws-1"),
    title: "Lead ws-1 updated",
    updatedAt: "2026-12-24T08:10:00.000Z",
  });
  await delay(50);
  assert.equal(harness.daemon.counters.listCalls, 0);
  assert.equal(harness.snapshotBuilds.length, 1);
  assert.equal(harness.snapshotBuilds[0].workspaceId, "ws-1");

  // Live timeline stream push for lead-ws-0 -> 0 agents.list, 0 refetch, 1 build for ws-0.
  harness.snapshotBuilds.length = 0;
  harness.daemon.emitTimelineEvent("lead-ws-0", {
    type: "timeline",
    turnId: "turn-lead-0",
    item: { type: "tool_call", name: "Edit", input: { path: "server/matter/host-agent-cache.ts" } },
  });
  await delay(50);
  assert.equal(harness.daemon.counters.listCalls, 0);
  assert.equal(harness.daemon.counters.timelineRefetchCalls.length, 0);
  assert.equal(harness.snapshotBuilds.length, 1);
  assert.equal(harness.snapshotBuilds[0].workspaceId, "ws-0");

  // Single write RPC (boardUpdateMatterRpc): 0 agents.list, 1 build.
  harness.snapshotBuilds.length = 0;
  const updated = await harness.rpc(contracts.boardUpdateMatterRpc, {
    workspaceId: "ws-1",
    agentId: "lead-ws-1",
    summary: "已完成验证",
    status: "review",
  });
  assert.equal(harness.daemon.counters.listCalls, 0);
  assert.equal(harness.snapshotBuilds.length, 1);
  const token = updated.matters.find((item) => item.agentId === "lead-ws-1")?.resolutionToken;
  assert.ok(token);

  // Single resolveMatter (boardCompleteMatterRpc): 0 agents.list (only 1 targeted refresh).
  harness.daemon.resetCounters();
  harness.snapshotBuilds.length = 0;
  const completed = await harness.rpc(contracts.boardCompleteMatterRpc, {
    workspaceId: "ws-1",
    agentId: "lead-ws-1",
    expectedResolutionToken: token,
  });
  assert.equal("issue" in completed, false);
  assert.equal(harness.daemon.counters.listCalls, 0, "resolveMatter incurs 0 full host scans at 500-agent scale");
  assert.deepEqual(harness.daemon.counters.refreshCalls, ["lead-ws-1"]);
  assert.equal(harness.snapshotBuilds.length, 1);
});
