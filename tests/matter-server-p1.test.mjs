import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LiveActivityStreamTracker } from "../server/matter/activity-probe.ts";
import { HostAgentDirectoryCache } from "../server/matter/host-agent-cache.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore, matterBoardDataDir } from "../server/matter/store.ts";
import * as contracts from "../shared/matter-contracts.ts";

const BASE_TIME = "2026-12-25T10:00:00.000Z";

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

async function withTempPaseoHome(fn) {
  const prevHome = process.env.PASEO_HOME;
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-prism-p1-3-"));
  process.env.PASEO_HOME = tempDir;
  try {
    return await fn(tempDir);
  } finally {
    if (prevHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = prevHome;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

function createMemoryStore(options = {}) {
  return new MatterBoardStore({ persist: false, ...options });
}

function createMockDaemon(initialAgents = [], options = {}) {
  const {
    enableAgentSubscribe = true,
    enableTimelineSubscribe = true,
    listImpl,
    subscribeImpl,
    onTimelineRefetch,
  } = options;

  const agentsById = new Map(initialAgents.map((agent) => [agent.id, { ...agent }]));
  const agentSubscribers = new Set();
  const timelineSubscribers = new Map();
  const timelineEntriesById = new Map();

  const counters = {
    listCalls: 0,
    listActiveOnlyCalls: 0,
    listFullCalls: 0,
    agentSubscribeCalls: 0,
    agentUnsubscribeCalls: 0,
    timelineSubscribeCalls: [],
    timelineUnsubscribeCalls: [],
    timelineRefetchCalls: [],
  };

  const emitAgentUpdate = (event) => {
    for (const handler of [...agentSubscribers]) {
      handler(event);
    }
  };

  const setTimelineEntries = (agentId, entries) => {
    timelineEntriesById.set(agentId, entries);
  };

  const emitTimelineEvent = (agentId, event) => {
    const handlers = timelineSubscribers.get(agentId);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      handler({ agentId, event });
    }
  };

  const activeTimelineAgentIds = () =>
    [...timelineSubscribers.entries()]
      .filter(([, handlers]) => handlers.size > 0)
      .map(([agentId]) => agentId)
      .sort();

  const agentsApi = {
    list: async (params = {}) => {
      counters.listCalls += 1;
      if (params.filter?.includeArchived === false) {
        counters.listActiveOnlyCalls += 1;
      } else {
        counters.listFullCalls += 1;
      }
      if (listImpl) {
        return listImpl(params, { agentsById, emitAgentUpdate, counters });
      }
      const list = [...agentsById.values()]
        .filter((agent) => (params.filter?.includeArchived === false ? !agent.archivedAt : true))
        .map((agent) => ({ agent: { ...agent } }));
      return { entries: list, pageInfo: { hasMore: false, nextCursor: null } };
    },
    ref: (id) => {
      const timeline = {
        refetch: async (params) => {
          counters.timelineRefetchCalls.push({ id, params });
          if (onTimelineRefetch) {
            return onTimelineRefetch(id, params);
          }
          return { entries: timelineEntriesById.get(id) ?? [] };
        },
      };
      if (enableTimelineSubscribe) {
        timeline.subscribe = (handler) => {
          counters.timelineSubscribeCalls.push(id);
          let bucket = timelineSubscribers.get(id);
          if (!bucket) {
            bucket = new Set();
            timelineSubscribers.set(id, bucket);
          }
          bucket.add(handler);
          let released = false;
          return () => {
            if (released) return;
            released = true;
            counters.timelineUnsubscribeCalls.push(id);
            bucket.delete(handler);
            if (bucket.size === 0) timelineSubscribers.delete(id);
          };
        };
      }
      return {
        refresh: async () => {
          const found = agentsById.get(id);
          if (!found) throw new Error(`Agent ${id} not found`);
          return { agent: { ...found } };
        },
        timeline,
      };
    },
  };

  if (enableAgentSubscribe) {
    agentsApi.subscribe = (handler) => {
      counters.agentSubscribeCalls += 1;
      if (subscribeImpl) {
        return subscribeImpl(handler, { agentSubscribers, counters });
      }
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
      }),
    },
  };

  return {
    paseo,
    agentsById,
    counters,
    emitAgentUpdate,
    setTimelineEntries,
    emitTimelineEvent,
    activeTimelineAgentIds,
  };
}

// ---------------------------------------------------------------------------
// 1. MatterBoardStore: external disk change controlled merge + corruption guard
// ---------------------------------------------------------------------------

test("MatterBoardStore merges valid external disk edits without permanent write lock-out", async () => {
  await withTempPaseoHome(async () => {
    const store = new MatterBoardStore({ persist: true });
    let reloaded = null;
    try {
      await store.ensureLoaded();
      store.upsertMatter("agent-shared", {
        workspaceId: "ws-a",
        title: "Initial shared title",
        stage: "plan",
      });
      await store.flushSave();

      const statePath = join(matterBoardDataDir(), "matter-board-state.json");
      const rawOnDisk = JSON.parse(await readFile(statePath, "utf8"));

      const futureTs = "2099-01-01T00:00:00.000Z";
      rawOnDisk.matters["agent-shared"] = {
        ...rawOnDisk.matters["agent-shared"],
        title: "Remote newer title",
        stage: "verify",
        reportRevision: 5,
        updatedAt: futureTs,
      };
      rawOnDisk.matters["agent-remote"] = {
        matterId: "agent-remote",
        agentId: "agent-remote",
        leadAgentId: "agent-remote",
        executorIds: ["agent-remote"],
        workspaceId: "ws-a",
        title: "Added externally",
        stage: "build",
        summary: "remote summary",
        autoSummary: false,
        reportedAt: futureTs,
        reportRevision: 2,
        progress: 60,
        reportedStatus: "working",
        needsUser: false,
        needsUserReason: null,
        recommendation: null,
        attentionAckAt: null,
        hidden: false,
        archived: false,
        archivedAt: null,
        completedAt: null,
        lastCardStatus: null,
        statusChangedAt: null,
        updatedAt: futureTs,
      };
      rawOnDisk.agentMatterLinks["agent-remote"] = "agent-remote";
      await writeFile(statePath, JSON.stringify(rawOnDisk), "utf8");

      store.upsertMatter("agent-local", {
        workspaceId: "ws-a",
        title: "Local concurrent matter",
        stage: "coding",
      });
      await store.flushSave();

      assert.equal(store.getMatter("agent-shared")?.title, "Remote newer title");
      assert.equal(store.getMatter("agent-remote")?.title, "Added externally");
      assert.equal(store.getMatter("agent-local")?.title, "Local concurrent matter");

      store.upsertMatter("agent-local-2", {
        workspaceId: "ws-a",
        title: "Follow-up write succeeds",
      });
      await store.flushSave();

      reloaded = new MatterBoardStore({ persist: true });
      await reloaded.ensureLoaded();
      assert.equal(reloaded.getMatter("agent-shared")?.title, "Remote newer title");
      assert.equal(reloaded.getMatter("agent-remote")?.title, "Added externally");
      assert.equal(reloaded.getMatter("agent-local")?.title, "Local concurrent matter");
      assert.equal(reloaded.getMatter("agent-local-2")?.title, "Follow-up write succeeds");
    } finally {
      store.dispose();
      reloaded?.dispose();
    }
  });
});

test("MatterBoardStore refuses overwriting corrupt external file and recovers once disk is valid JSON", async () => {
  await withTempPaseoHome(async () => {
    const store = new MatterBoardStore({ persist: true });
    try {
      await store.ensureLoaded();
      store.upsertMatter("agent-1", { workspaceId: "ws-a", title: "v1" });
      await store.flushSave();

      const statePath = join(matterBoardDataDir(), "matter-board-state.json");
      const validBackup = await readFile(statePath, "utf8");

      await writeFile(statePath, "{corrupt-json", "utf8");
      store.upsertMatter("agent-2", { workspaceId: "ws-a", title: "pending local write" });
      await store.flushSave();
      assert.equal(await readFile(statePath, "utf8"), "{corrupt-json");

      await writeFile(statePath, validBackup, "utf8");
      await store.flushSave();
      const persisted = JSON.parse(await readFile(statePath, "utf8"));
      assert.equal(persisted.matters["agent-1"]?.title, "v1");
      assert.equal(persisted.matters["agent-2"]?.title, "pending local write");
    } finally {
      store.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. MatterBoardStore: bounded GC for archived matters & orphan metadata
// ---------------------------------------------------------------------------

test("MatterBoardStore bounded GC prunes stale archived matters & orphans without deleting active matters", async () => {
  await withTempPaseoHome(async () => {
    const nowMs = Date.parse("2026-12-26T00:00:00.000Z");
    const dayMs = 24 * 60 * 60 * 1000;

    const storeInit = new MatterBoardStore({ persist: true, now: () => nowMs });
    try {
      await storeInit.ensureLoaded();
      storeInit.upsertMatter("seed", { workspaceId: "ws-a", title: "seed" });
      await storeInit.flushSave();
    } finally {
      storeInit.dispose();
    }

    const statePath = join(matterBoardDataDir(), "matter-board-state.json");
    const oldIso = new Date(nowMs - 60 * dayMs).toISOString();
    const recentIso = (daysAgo) => new Date(nowMs - daysAgo * dayMs).toISOString();

    const makeMatter = (id, archived, tsIso) => ({
      matterId: id,
      agentId: id,
      leadAgentId: id,
      executorIds: [id],
      workspaceId: "ws-a",
      title: id,
      stage: null,
      summary: null,
      autoSummary: false,
      reportedAt: null,
      reportRevision: 1,
      progress: null,
      reportedStatus: null,
      needsUser: false,
      needsUserReason: null,
      recommendation: null,
      attentionAckAt: null,
      hidden: false,
      archived,
      archivedAt: archived ? tsIso : null,
      completedAt: archived ? tsIso : null,
      lastCardStatus: archived ? "done" : "working",
      statusChangedAt: tsIso,
      updatedAt: tsIso,
    });

    const makeRuntime = (agentId, updatedAt, overrides = {}) => ({
      agentId,
      workspaceId: "ws-a",
      lastError: null,
      lastErrorAt: null,
      lastTurnOutcome: "completed",
      batchId: null,
      batchDelivered: true,
      turnId: "t-1",
      turnStartedAt: updatedAt,
      turnEndedAt: updatedAt,
      pendingPermissions: {},
      updatedAt,
      ...overrides,
    });

    const makeMeta = (agentId, updatedAt, labels = {}) => ({
      agentId,
      workspaceId: "ws-a",
      role: "lead",
      labels,
      provider: "codex",
      model: "gpt-5.4",
      modeId: "default",
      thinkingOptionId: null,
      updatedAt,
    });

    const seeded = {
      version: 2,
      matters: {
        "active-old-1": makeMatter("active-old-1", false, oldIso),
        "active-old-2": makeMatter("active-old-2", false, oldIso),
        "active-new-3": makeMatter("active-new-3", false, recentIso(1)),
        "arch-ttl-1": makeMatter("arch-ttl-1", true, recentIso(45)),
        "arch-ttl-2": makeMatter("arch-ttl-2", true, recentIso(35)),
        "arch-cap-old-1": makeMatter("arch-cap-old-1", true, recentIso(10)),
        "arch-cap-old-2": makeMatter("arch-cap-old-2", true, recentIso(8)),
        "arch-keep-1": makeMatter("arch-keep-1", true, recentIso(3)),
        "arch-keep-2": makeMatter("arch-keep-2", true, recentIso(1)),
      },
      agentMatterLinks: {
        "active-old-1": "active-old-1",
        "active-old-2": "active-old-2",
        "active-new-3": "active-new-3",
        "arch-ttl-1": "arch-ttl-1",
        "arch-keep-1": "arch-keep-1",
        "arch-keep-2": "arch-keep-2",
        "dangling-agent": "non-existent-matter",
      },
      batches: {},
      results: {},
      workspaces: {
        "ws-a": {
          workspaceId: "ws-a",
          viewMode: "root",
          selectedRootAgentId: "selected-root",
          hideDone: false,
          sortMode: "default",
          manualOrder: [],
          updatedAt: recentIso(1),
        },
      },
      runtime: {
        "active-old-1": makeRuntime("active-old-1", oldIso),
        "running-orphan": makeRuntime("running-orphan", oldIso, { turnEndedAt: null }),
        "perm-orphan": makeRuntime("perm-orphan", oldIso, {
          pendingPermissions: {
            p1: {
              requestId: "p1",
              title: "Allow",
              name: "exec",
              description: null,
              requestedAt: oldIso,
            },
          },
        }),
        "batch-orphan": makeRuntime("batch-orphan", oldIso, {
          batchId: "batch-undelivered",
          batchDelivered: false,
        }),
        "orphan-rt-ttl": makeRuntime("orphan-rt-ttl", recentIso(40)),
        "orphan-rt-1": makeRuntime("orphan-rt-1", recentIso(5)),
        "orphan-rt-2": makeRuntime("orphan-rt-2", recentIso(4)),
        "orphan-rt-3": makeRuntime("orphan-rt-3", recentIso(2)),
      },
      sessionMeta: {
        "active-old-1": makeMeta("active-old-1", oldIso, {
          "matter.parent_lead_id": "protected-parent",
        }),
        "protected-parent": makeMeta("protected-parent", oldIso, {
          "matter.root_agent_id": "protected-root",
        }),
        "protected-root": makeMeta("protected-root", oldIso),
        "selected-root": makeMeta("selected-root", oldIso),
        "orphan-meta-ttl": makeMeta("orphan-meta-ttl", recentIso(50)),
        "orphan-meta-1": makeMeta("orphan-meta-1", recentIso(6)),
        "orphan-meta-2": makeMeta("orphan-meta-2", recentIso(5)),
        "orphan-meta-3": makeMeta("orphan-meta-3", recentIso(1)),
      },
    };
    await writeFile(statePath, JSON.stringify(seeded), "utf8");

    const store = new MatterBoardStore({
      persist: true,
      now: () => nowMs,
      maxArchivedMatters: 2,
      archivedMatterTtlMs: 30 * dayMs,
      maxPersistedRuntime: 5,
      maxPersistedSessionMeta: 5,
      maxPersistedAgentLinks: 5,
      orphanEntryTtlMs: 30 * dayMs,
    });
    try {
      await store.ensureLoaded();

      assert.ok(store.getMatter("active-old-1"));
      assert.ok(store.getMatter("active-old-2"));
      assert.ok(store.getMatter("active-new-3"));

      assert.equal(store.getMatter("arch-ttl-1"), undefined);
      assert.equal(store.getMatter("arch-ttl-2"), undefined);
      assert.equal(store.getMatter("arch-cap-old-1"), undefined);
      assert.equal(store.getMatter("arch-cap-old-2"), undefined);
      assert.ok(store.getMatter("arch-keep-1"));
      assert.ok(store.getMatter("arch-keep-2"));

      assert.equal(store.resolveMatterIdForAgent("dangling-agent"), null);
      assert.equal(store.resolveMatterIdForAgent("arch-ttl-1"), null);
      assert.equal(store.resolveMatterIdForAgent("active-old-1"), "active-old-1");

      assert.ok(store.getRuntime("active-old-1"));
      assert.ok(store.getRuntime("running-orphan"));
      assert.ok(store.getRuntime("perm-orphan"));
      assert.ok(store.getRuntime("batch-orphan"));
      assert.equal(store.getRuntime("orphan-rt-ttl"), undefined);
      assert.equal(store.getRuntime("orphan-rt-1"), undefined);
      assert.equal(store.getRuntime("orphan-rt-2"), undefined);
      assert.ok(store.getRuntime("orphan-rt-3"));

      assert.ok(store.getAgentSessionMeta("active-old-1"));
      assert.ok(store.getAgentSessionMeta("protected-parent"));
      assert.ok(store.getAgentSessionMeta("protected-root"));
      assert.ok(store.getAgentSessionMeta("selected-root"));
      assert.equal(store.getAgentSessionMeta("orphan-meta-ttl"), undefined);
      assert.equal(store.getAgentSessionMeta("orphan-meta-1"), undefined);
      assert.equal(store.getAgentSessionMeta("orphan-meta-2"), undefined);
      assert.ok(store.getAgentSessionMeta("orphan-meta-3"));

      store.upsertMatter("active-new-3", { workspaceId: "ws-a", stage: "verified" });
      await store.flushSave();
      const saved = JSON.parse(await readFile(statePath, "utf8"));
      assert.equal(Object.keys(saved.matters).length, 5);
      assert.ok(Object.keys(saved.runtime).length <= 5);
      assert.ok(Object.keys(saved.sessionMeta).length <= 5);
      assert.ok(Object.keys(saved.agentMatterLinks).length <= 5);
    } finally {
      store.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. HostAgentDirectoryCache: cold-start anti-stale replay, seq wrap, reconnect, truncation
// ---------------------------------------------------------------------------

test("HostAgentDirectoryCache prevents stale buffered cold-start events from overwriting newer paginated snapshots", async (t) => {
  const daemon = createMockDaemon([], {
    listImpl: async (_params, ctx) => {
      ctx.emitAgentUpdate({
        kind: "upsert",
        seq: 1,
        generation: "gen-1",
        agent: makeAgent("agent-a", {
          title: "Stale buffered title",
          updatedAt: "2026-12-25T10:00:01.000Z",
        }),
      });
      ctx.emitAgentUpdate({
        kind: "upsert",
        seq: 2,
        generation: "gen-1",
        agent: makeAgent("agent-b", {
          title: "Newer buffered title",
          updatedAt: "2026-12-25T10:05:00.000Z",
        }),
      });
      return {
        entries: [
          {
            agent: makeAgent("agent-a", {
              title: "Fresh snapshot title",
              updatedAt: "2026-12-25T10:02:00.000Z",
            }),
          },
          {
            agent: makeAgent("agent-b", {
              title: "Older snapshot title",
              updatedAt: "2026-12-25T10:01:00.000Z",
            }),
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      };
    },
  });

  const cache = new HostAgentDirectoryCache();
  t.after(() => cache.dispose());

  await cache.ensureReady(daemon.paseo);
  assert.equal(cache.getAgent("agent-a")?.title, "Fresh snapshot title");
  assert.equal(cache.getAgent("agent-b")?.title, "Newer buffered title");
});

test("HostAgentDirectoryCache detects unversioned seq wrap/rollback and triggers async full reconcile", async (t) => {
  const agent = makeAgent("agent-1", {
    title: "initial",
    updatedAt: "2026-12-25T10:00:00.000Z",
  });
  const daemon = createMockDaemon([agent]);
  const cache = new HostAgentDirectoryCache();
  t.after(() => cache.dispose());

  await cache.ensureReady(daemon.paseo);
  const initialFullCalls = daemon.counters.listFullCalls;

  daemon.emitAgentUpdate({
    kind: "upsert",
    seq: 10,
    agent: makeAgent("agent-1", {
      title: "seq-10",
      updatedAt: "2026-12-25T10:01:00.000Z",
    }),
  });
  assert.equal(cache.getAgent("agent-1")?.title, "seq-10");
  assert.equal(cache.getStats().lastSeq, 10);

  daemon.agentsById.set(
    "agent-1",
    makeAgent("agent-1", { title: "post-wrap", updatedAt: "2026-12-25T10:02:00.000Z" }),
  );
  daemon.agentsById.set(
    "agent-2",
    makeAgent("agent-2", { title: "reconciled-after-wrap", updatedAt: "2026-12-25T10:02:00.000Z" }),
  );

  daemon.emitAgentUpdate({
    kind: "upsert",
    seq: 1,
    agent: makeAgent("agent-1", {
      title: "post-wrap",
      updatedAt: "2026-12-25T10:02:00.000Z",
    }),
  });

  assert.equal(cache.getAgent("agent-1")?.title, "post-wrap");
  assert.equal(cache.getStats().lastSeq, 1);
  assert.equal(cache.getStats().gapReconcileCount, 1);

  await delay(20);
  assert.equal(daemon.counters.listFullCalls, initialFullCalls + 1);
  assert.equal(cache.getAgent("agent-2")?.title, "reconciled-after-wrap");
});

test("HostAgentDirectoryCache reconnects after disconnect with exponential backoff and no storm", async (t) => {
  let nowMs = 1_000_000;
  let failNextSubscribe = false;
  const daemon = createMockDaemon([makeAgent("agent-1")], {
    subscribeImpl: (handler, ctx) => {
      if (failNextSubscribe) {
        throw new Error("subscribe temporarily unavailable");
      }
      ctx.agentSubscribers.add(handler);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        ctx.agentUnsubscribeCalls += 1;
        ctx.agentSubscribers.delete(handler);
      };
    },
  });

  const cache = new HostAgentDirectoryCache({
    now: () => nowMs,
    reconnectBackoffBaseMs: 5_000,
    reconnectBackoffMaxMs: 20_000,
  });
  t.after(() => cache.dispose());

  await cache.ensureReady(daemon.paseo);
  assert.equal(cache.isLiveSubscribed(), true);
  assert.equal(daemon.counters.agentSubscribeCalls, 1);

  daemon.emitAgentUpdate({ kind: "disconnected" });
  assert.equal(cache.isLiveSubscribed(), false);
  assert.equal(cache.getStats().reconnectAttempts, 1);

  nowMs += 4_000;
  await cache.reconcileNow(daemon.paseo, { activeOnly: true, reason: "periodic" });
  assert.equal(daemon.counters.agentSubscribeCalls, 1);
  assert.equal(cache.isLiveSubscribed(), false);

  failNextSubscribe = true;
  nowMs += 1_000;
  await cache.reconcileNow(daemon.paseo, { activeOnly: true, reason: "periodic" });
  assert.equal(daemon.counters.agentSubscribeCalls, 2);
  assert.equal(cache.isLiveSubscribed(), false);
  assert.equal(cache.getStats().reconnectAttempts, 2);

  failNextSubscribe = false;
  nowMs += 6_000;
  await cache.reconcileNow(daemon.paseo, { activeOnly: true, reason: "periodic" });
  assert.equal(daemon.counters.agentSubscribeCalls, 2);

  nowMs += 4_000;
  await cache.reconcileNow(daemon.paseo, { activeOnly: true, reason: "periodic" });
  assert.equal(daemon.counters.agentSubscribeCalls, 3);
  assert.equal(cache.isLiveSubscribed(), true);
  assert.equal(cache.getStats().reconnectCount, 1);
  assert.equal(cache.getStats().reconnectAttempts, 0);
});

test("HostAgentDirectoryCache gracefully truncates and warns beyond 100-page cap without crashing cold start", async (t) => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.warn = origWarn;
  });

  const daemon = createMockDaemon([], {
    listImpl: async (params) => {
      const cursor = params.page?.cursor;
      const pageIndex = cursor ? Number(cursor.replace("page-", "")) : 0;
      const hasMore = pageIndex < 104;
      return {
        entries: [{ agent: makeAgent(`agent-page-${pageIndex}`) }],
        pageInfo: { hasMore, nextCursor: hasMore ? `page-${pageIndex + 1}` : null },
      };
    },
  });

  const cache = new HostAgentDirectoryCache();
  t.after(() => cache.dispose());

  await cache.ensureReady(daemon.paseo);
  assert.equal(cache.isReady(), true);
  assert.equal(cache.isTruncated(), true);
  assert.equal(cache.getStats().truncated, true);
  assert.equal(cache.getStats().size, 100);
  assert.equal(daemon.counters.listCalls, 100);
  assert.ok(warnings.some((msg) => msg.includes("truncated at 100 pages")));

  daemon.emitAgentUpdate({
    kind: "upsert",
    seq: 1,
    generation: "gen-trunc",
    agent: makeAgent("agent-off-page", { title: "Off-page active" }),
  });
  assert.equal(cache.getAgent("agent-off-page")?.title, "Off-page active");
  await cache.reconcileNow(daemon.paseo, { activeOnly: false, reason: "periodic" });
  assert.equal(cache.getAgent("agent-off-page")?.title, "Off-page active");
});

// ---------------------------------------------------------------------------
// 4. LiveActivityStreamTracker & register.ts: hydration safety, stream isolation, revision GC
// ---------------------------------------------------------------------------

test("LiveActivityStreamTracker does not let non-activity stream events swallow initial hydration", async (t) => {
  let resolveRefetch;
  const refetchPromise = new Promise((resolve) => {
    resolveRefetch = resolve;
  });

  const runningLead = makeAgent("lead-1", {
    status: "running",
    activeTurn: { turnId: "turn-1", startedAt: BASE_TIME },
  });
  const daemon = createMockDaemon([runningLead], {
    onTimelineRefetch: () => refetchPromise,
  });

  const changes = [];
  const tracker = new LiveActivityStreamTracker({
    onActivityChange: (agentId, workspaces, activity) => {
      changes.push({ agentId, workspaces: [...workspaces], text: activity?.text ?? null });
    },
  });
  t.after(() => tracker.dispose());

  const collectPromise = tracker.collectForRunningAgents(
    daemon.paseo,
    "ws-a",
    [runningLead],
    Date.now(),
    { eligibleAgentIds: new Set(["lead-1"]), keepStreams: true, pruneStreams: true },
  );

  await delay(5);

  daemon.emitTimelineEvent("lead-1", {
    type: "timeline",
    turnId: "turn-1",
    item: { type: "thinking", text: "internal reasoning" },
  });
  daemon.emitTimelineEvent("lead-1", {
    type: "timeline",
    turnId: "turn-1",
    item: { type: "assistant_message", text: "   " },
  });
  daemon.emitTimelineEvent("lead-1", {
    type: "turn_started",
    turnId: "turn-1",
  });
  daemon.emitTimelineEvent("lead-1", {
    type: "system_meta",
    turnId: "turn-1",
  });

  resolveRefetch({
    entries: [
      {
        turnId: "turn-1",
        item: { type: "tool_call", name: "exec_command", status: "running" },
      },
    ],
  });

  const activities = await collectPromise;
  assert.ok(activities.get("lead-1")?.text.includes("exec_command"));
  assert.ok(tracker.getCachedActivity("lead-1")?.text.includes("exec_command"));

  let resolveSecondRefetch;
  const secondRefetchPromise = new Promise((resolve) => {
    resolveSecondRefetch = resolve;
  });
  const runningLead2 = makeAgent("lead-2", {
    status: "running",
    activeTurn: { turnId: "turn-2", startedAt: BASE_TIME },
  });
  const daemon2 = createMockDaemon([runningLead2], {
    onTimelineRefetch: () => secondRefetchPromise,
  });
  const collect2 = tracker.collectForRunningAgents(
    daemon2.paseo,
    "ws-a",
    [runningLead2],
    Date.now(),
    { eligibleAgentIds: new Set(["lead-2"]), keepStreams: true, pruneStreams: true },
  );
  await delay(5);
  daemon2.emitTimelineEvent("lead-2", {
    type: "timeline",
    turnId: "turn-2",
    item: { type: "assistant_message", text: "Live fresher step" },
  });
  resolveSecondRefetch({
    entries: [
      {
        turnId: "turn-2",
        item: { type: "assistant_message", text: "Stale hydrated step" },
      },
    ],
  });
  const activities2 = await collect2;
  assert.equal(activities2.get("lead-2")?.text, "Live fresher step");
  assert.ok(changes.some((entry) => entry.agentId === "lead-2" && entry.text === "Live fresher step"));
});

test("registerMatterBoardServer isolates ad-hoc focusedAgentId probes from workspace subscriber streams", async (t) => {
  const agents = [
    makeAgent("root-1", { workspaceId: "ws-a", title: "Root 1" }),
    makeAgent("lead-1", {
      workspaceId: "ws-a",
      parentAgentId: "root-1",
      status: "running",
      activeTurn: { turnId: "t1", startedAt: BASE_TIME },
      labels: { "matter.role": "lead" },
    }),
    makeAgent("root-2", { workspaceId: "ws-a", title: "Root 2" }),
    makeAgent("lead-2", {
      workspaceId: "ws-a",
      parentAgentId: "root-2",
      status: "running",
      activeTurn: { turnId: "t2", startedAt: BASE_TIME },
      labels: { "matter.role": "lead" },
    }),
  ];

  const daemon = createMockDaemon(agents);
  daemon.setTimelineEntries("lead-1", [
    { turnId: "t1", item: { type: "assistant_message", text: "Lead 1 working" } },
  ]);
  daemon.setTimelineEntries("lead-2", [
    { turnId: "t2", item: { type: "assistant_message", text: "Lead 2 working" } },
  ]);

  const store = createMemoryStore();
  const handlers = new Map();
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
      subscribe: () => () => {},
    }),
    handle: (contract, fn) => {
      handlers.set(contract, fn);
    },
    addHook: () => () => {},
  };

  const dispose = registerMatterBoardServer(server, store, {
    debounceMs: 10,
    burstDebounceMs: 20,
    activeReconcileIntervalMs: 60_000,
    recentIdleReconcileIntervalMs: 60_000,
    longIdleReconcileIntervalMs: 60_000,
    fullReconcileIntervalMs: 600_000,
  });
  t.after(async () => {
    await dispose();
    store.dispose();
  });

  const subscribeHandler = handlers.get(contracts.boardSubscribeContract);
  const getHandler = handlers.get(contracts.boardGetRpc);
  const attentionHandler = handlers.get(contracts.boardAttentionRpc);

  const ctrl1 = new AbortController();
  const ctrl2 = new AbortController();
  const unsub1 = await subscribeHandler(
    { workspaceId: "ws-a", focusedAgentId: "root-1" },
    { paseo: daemon.paseo, signal: ctrl1.signal, push: async () => {} },
  );
  const unsub2 = await subscribeHandler(
    { workspaceId: "ws-a", focusedAgentId: "root-2" },
    { paseo: daemon.paseo, signal: ctrl2.signal, push: async () => {} },
  );
  t.after(() => {
    ctrl1.abort();
    ctrl2.abort();
    unsub1?.();
    unsub2?.();
  });

  assert.deepEqual(daemon.activeTimelineAgentIds(), ["lead-1", "lead-2"]);
  const unsubCountBefore = daemon.counters.timelineUnsubscribeCalls.length;

  await getHandler({ workspaceId: "ws-a", focusedAgentId: "root-1" }, { paseo: daemon.paseo });
  await attentionHandler({ workspaceId: "ws-a", focusedAgentId: "root-1" }, { paseo: daemon.paseo });
  assert.deepEqual(daemon.activeTimelineAgentIds(), ["lead-1", "lead-2"]);
  assert.equal(daemon.counters.timelineUnsubscribeCalls.length, unsubCountBefore);

  ctrl2.abort();
  unsub2?.();
  daemon.emitAgentUpdate({
    kind: "upsert",
    seq: 1,
    generation: "gen-iso",
    agent: makeAgent("lead-1", {
      workspaceId: "ws-a",
      parentAgentId: "root-1",
      status: "running",
      activeTurn: { turnId: "t1", startedAt: BASE_TIME },
      labels: { "matter.role": "lead" },
      updatedAt: "2026-12-25T10:01:00.000Z",
    }),
  });
  await delay(40);
  assert.deepEqual(daemon.activeTimelineAgentIds(), ["lead-1"]);

  const adhocSnap = await getHandler(
    { workspaceId: "ws-a", focusedAgentId: "root-2" },
    { paseo: daemon.paseo },
  );
  assert.equal(adhocSnap.matters[0]?.summary, "Lead 2 working");
  assert.deepEqual(daemon.activeTimelineAgentIds(), ["lead-1"]);
});

test("registerMatterBoardServer prunes inactive workspaceRevisions by unsubscribe, TTL, and cap", async (t) => {
  let nowMs = 5_000_000;
  const daemon = createMockDaemon([
    makeAgent("active-agent", { workspaceId: "ws-active", status: "idle" }),
  ]);
  const store = createMemoryStore();
  const handlers = new Map();
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
      subscribe: () => () => {},
    }),
    handle: (contract, fn) => {
      handlers.set(contract, fn);
    },
    addHook: () => () => {},
  };

  const dispose = registerMatterBoardServer(server, store, {
    now: () => nowMs,
    maxWorkspaceRevisions: 2,
    inactiveWorkspaceRevisionTtlMs: 1_000,
    debounceMs: 10,
    burstDebounceMs: 20,
    activeReconcileIntervalMs: 60_000,
    recentIdleReconcileIntervalMs: 60_000,
    longIdleReconcileIntervalMs: 60_000,
    fullReconcileIntervalMs: 600_000,
  });
  t.after(async () => {
    await dispose();
    store.dispose();
  });

  const getHandler = handlers.get(contracts.boardGetRpc);
  const setPrefsHandler = handlers.get(contracts.boardSetWorkspacePrefsRpc);
  const subscribeHandler = handlers.get(contracts.boardSubscribeContract);

  const activeSnap1 = await getHandler({ workspaceId: "ws-active" }, { paseo: daemon.paseo });
  assert.equal(activeSnap1.revision, 1);
  await setPrefsHandler({ workspaceId: "ws-active", hideDone: true }, { paseo: daemon.paseo });
  const activeSnap2 = await getHandler({ workspaceId: "ws-active" }, { paseo: daemon.paseo });
  assert.equal(activeSnap2.revision, 2);

  const idleSnap1 = await getHandler({ workspaceId: "ws-idle-1" }, { paseo: daemon.paseo });
  assert.equal(idleSnap1.revision, 1);
  await setPrefsHandler({ workspaceId: "ws-idle-1", hideDone: true }, { paseo: daemon.paseo });
  const idleSnap2 = await getHandler({ workspaceId: "ws-idle-1" }, { paseo: daemon.paseo });
  assert.equal(idleSnap2.revision, 2);

  nowMs += 2_000;
  await getHandler({ workspaceId: "ws-idle-2" }, { paseo: daemon.paseo });

  const idleAfterTtl = await getHandler({ workspaceId: "ws-idle-1" }, { paseo: daemon.paseo });
  assert.equal(idleAfterTtl.revision, 1);

  await setPrefsHandler({ workspaceId: "ws-active", hideDone: false }, { paseo: daemon.paseo });
  const activeSnap3 = await getHandler({ workspaceId: "ws-active" }, { paseo: daemon.paseo });
  assert.equal(activeSnap3.revision, 3);

  // Within TTL, exceeding maxWorkspaceRevisions (2) evicts the oldest inactive workspace while preserving ws-active.
  nowMs += 10;
  await getHandler({ workspaceId: "ws-cap-1" }, { paseo: daemon.paseo });
  await setPrefsHandler({ workspaceId: "ws-cap-1", hideDone: true }, { paseo: daemon.paseo });
  const cap1Snap2 = await getHandler({ workspaceId: "ws-cap-1" }, { paseo: daemon.paseo });
  assert.equal(cap1Snap2.revision, 2);
  nowMs += 10;
  await getHandler({ workspaceId: "ws-cap-2" }, { paseo: daemon.paseo });
  const cap1AfterEvict = await getHandler({ workspaceId: "ws-cap-1" }, { paseo: daemon.paseo });
  assert.equal(cap1AfterEvict.revision, 1);
  await setPrefsHandler({ workspaceId: "ws-active", hideDone: true }, { paseo: daemon.paseo });
  const activeSnap4 = await getHandler({ workspaceId: "ws-active" }, { paseo: daemon.paseo });
  assert.equal(activeSnap4.revision, 4);

  const ctrl = new AbortController();
  const unsub = await subscribeHandler(
    { workspaceId: "ws-ephemeral" },
    { paseo: daemon.paseo, signal: ctrl.signal, push: async () => {} },
  );
  await setPrefsHandler({ workspaceId: "ws-ephemeral", hideDone: true }, { paseo: daemon.paseo });
  const ephemSnap2 = await getHandler({ workspaceId: "ws-ephemeral" }, { paseo: daemon.paseo });
  assert.equal(ephemSnap2.revision, 2);
  ctrl.abort();
  unsub?.();
  const ephemAfterUnsub = await getHandler({ workspaceId: "ws-ephemeral" }, { paseo: daemon.paseo });
  assert.equal(ephemAfterUnsub.revision, 1);
});
