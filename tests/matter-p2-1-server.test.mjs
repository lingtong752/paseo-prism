import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RunningActivityProbe,
  selectActivityProbeCandidates,
} from "../server/matter/activity-probe.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import * as contracts from "../shared/matter-contracts.ts";

const BASE_TIME = "2026-12-24T08:00:00.000Z";

function makeAgent(id, overrides = {}) {
  return {
    id,
    workspaceId: "w",
    title: id,
    status: "idle",
    provider: "codex",
    model: "gpt-5.4",
    currentModeId: "default",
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
  const store = new MatterBoardStore("/tmp/nonexistent-p2-1-test.json");
  store.ensureLoaded = async () => {};
  store.scheduleSave = () => {};
  store.flushSave = async () => {};
  return store;
}

function createHost(agents, overrides = {}) {
  const counters = {
    hostListCalls: 0,
    workspaceListCalls: 0,
    totalListCalls: 0,
    refetchCalls: [],
    archiveCalls: [],
    refreshCalls: [],
  };
  const resetCounters = () => {
    counters.hostListCalls = 0;
    counters.workspaceListCalls = 0;
    counters.totalListCalls = 0;
    counters.refetchCalls.length = 0;
    counters.archiveCalls.length = 0;
    counters.refreshCalls.length = 0;
  };
  const find = (id) => agents.find((item) => item.id === id) ?? null;

  const paseo = {
    agents: {
      list: async ({ filter } = {}) => {
        counters.totalListCalls += 1;
        if (filter?.workspaceId) {
          counters.workspaceListCalls += 1;
        } else {
          counters.hostListCalls += 1;
        }
        const filtered = agents.filter((item) => {
          if (filter?.workspaceId && item.workspaceId !== filter.workspaceId) return false;
          if (filter?.includeArchived === false && item.archivedAt) return false;
          return true;
        });
        return {
          entries: filtered.map((agent) => ({ agent })),
          pageInfo: { hasMore: false },
        };
      },
      ref: (id) => ({
        refresh: async () => {
          counters.refreshCalls.push(id);
          if (overrides.refresh) return overrides.refresh(id);
          const found = find(id);
          if (!found) throw new Error("not found");
          return { agent: found };
        },
        archive: async () => {
          counters.archiveCalls.push(id);
          const found = find(id);
          if (!found) throw new Error("not found");
          found.archivedAt = "2026-12-24T09:00:00.000Z";
          return { archivedAt: found.archivedAt };
        },
        timeline: {
          refetch: async (args) => {
            counters.refetchCalls.push({ id, args });
            if (overrides.refetch) return overrides.refetch(id, args);
            return { entries: [] };
          },
          append: async (row) => {
            if (overrides.append) return overrides.append(id, row);
          },
        },
      }),
    },
  };
  return { paseo, counters, resetCounters };
}

function createServerFixture(t, agents, overrides = {}, registerOptions = undefined) {
  const store = createMemoryStore();
  const { paseo, counters, resetCounters } = createHost(agents, overrides);
  const handlers = new Map();
  const hooks = new Map();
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
      return () => {};
    },
  };
  const dispose = registerMatterBoardServer(server, store, registerOptions);
  t.after(() => dispose());

  const rpc = (contract, input = {}, ctx = {}) => {
    const handler = handlers.get(contract);
    assert.ok(handler, `missing handler for ${contract.name}`);
    return handler({ workspaceId: "w", ...input }, { paseo, ...ctx });
  };
  const hook = async (name, payload) => {
    const list = hooks.get(name) ?? [];
    const results = [];
    for (const fn of list) results.push(await fn(payload, { paseo }));
    return results;
  };
  const subscribe = async (workspaceId = "w", focusedAgentId = null) => {
    const pushed = [];
    const controller = new AbortController();
    const unsub = await rpc(
      contracts.boardSubscribeContract,
      { workspaceId, focusedAgentId },
      {
        push: async (snapshot) => {
          pushed.push(contracts.boardSubscribeContract.event.parse(snapshot));
        },
        signal: controller.signal,
      },
    );
    return {
      pushed,
      unsubscribe: () => {
        controller.abort();
        unsub();
      },
    };
  };

  return { store, paseo, counters, resetCounters, rpc, hook, subscribe, dispose };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("P2-1: 写 RPC 仅扫描 1 次全主机列表并立即推送给同工作区订阅者（无 80ms 二次扫描）", async (t) => {
  const leadA = makeAgent("lead-a", { labels: { "matter.role": "lead" }, createdAt: "2026-12-24T08:00:00.000Z" });
  const leadB = makeAgent("lead-b", { labels: { "matter.role": "lead" }, createdAt: "2026-12-24T08:01:00.000Z" });
  const { rpc, subscribe, counters, resetCounters } = createServerFixture(t, [leadA, leadB]);

  const subDefault = await subscribe("w", null);
  const subFocused = await subscribe("w", "lead-a");
  assert.equal(subDefault.pushed.length, 1);
  assert.equal(subFocused.pushed.length, 1);
  resetCounters();

  const sortSnap = await rpc(contracts.boardSetSortModeRpc, { workspaceId: "w", sortMode: "created" });
  assert.equal(sortSnap.sortMode, "created");
  assert.equal(subDefault.pushed.at(-1).sortMode, "created");
  assert.equal(subFocused.pushed.at(-1).sortMode, "created");
  await delay(120);
  assert.equal(counters.hostListCalls, 1, "boardSetSortModeRpc should scan host agents exactly once");

  resetCounters();
  const prefsSnap = await rpc(contracts.boardSetWorkspacePrefsRpc, {
    workspaceId: "w",
    hideDone: true,
    viewMode: "all_top_level",
  });
  assert.equal(prefsSnap.hideDone, true);
  assert.equal(subDefault.pushed.at(-1).hideDone, true);
  await delay(120);
  assert.equal(counters.hostListCalls, 1, "boardSetWorkspacePrefsRpc should scan host agents exactly once");

  resetCounters();
  const orderSnap = await rpc(contracts.boardSetSortOrderRpc, {
    workspaceId: "w",
    orderedAgentIds: ["lead-b", "lead-a"],
  });
  assert.deepEqual(orderSnap.manualOrder, ["lead-b", "lead-a"]);
  assert.deepEqual(subDefault.pushed.at(-1).manualOrder, ["lead-b", "lead-a"]);
  await delay(120);
  assert.equal(counters.hostListCalls, 1, "boardSetSortOrderRpc should scan host agents exactly once");

  resetCounters();
  const updateSnap = await rpc(contracts.boardUpdateMatterRpc, {
    workspaceId: "w",
    agentId: "lead-a",
    summary: "阶段一完成",
    stage: "实现",
  });
  assert.equal(updateSnap.matters.find((m) => m.agentId === "lead-a").summary, "阶段一完成");
  assert.equal(subDefault.pushed.at(-1).matters.find((m) => m.agentId === "lead-a").summary, "阶段一完成");
  await delay(120);
  assert.equal(counters.hostListCalls, 1, "boardUpdateMatterRpc should scan host agents exactly once");

  resetCounters();
  const hideSnap = await rpc(contracts.boardToggleMatterHiddenRpc, {
    workspaceId: "w",
    agentId: "lead-b",
    hidden: true,
  });
  assert.equal(hideSnap.matters.find((m) => m.agentId === "lead-b").hidden, true);
  assert.equal(subDefault.pushed.at(-1).matters.find((m) => m.agentId === "lead-b").hidden, true);
  await delay(120);
  assert.equal(counters.hostListCalls, 1, "boardToggleMatterHiddenRpc should scan host agents exactly once");

  resetCounters();
  const restoreSnap = await rpc(contracts.boardRestoreAllHiddenRpc, { workspaceId: "w" });
  assert.equal(restoreSnap.matters.find((m) => m.agentId === "lead-b").hidden, false);
  assert.equal(subDefault.pushed.at(-1).matters.find((m) => m.agentId === "lead-b").hidden, false);
  await delay(120);
  assert.equal(counters.hostListCalls, 1, "boardRestoreAllHiddenRpc should scan host agents exactly once");

  resetCounters();
  const archiveSnap = await rpc(contracts.boardArchiveMatterRpc, {
    workspaceId: "w",
    agentId: "lead-b",
  });
  assert.equal(archiveSnap.matters.find((m) => m.agentId === "lead-b").archived, true);
  assert.equal(subDefault.pushed.at(-1).matters.find((m) => m.agentId === "lead-b").archived, true);
  await delay(120);
  assert.equal(counters.hostListCalls, 1, "boardArchiveMatterRpc should perform only 1 host scan after archive");
  assert.equal(counters.workspaceListCalls, 1, "boardArchiveMatterRpc keeps 1 strict workspace scan for safety");
});

test("P2-1: resolveMatter（清除提醒/完结）服务端扫描从 3x 降至 1x，且向后兼容透传 focusedAgentId", async (t) => {
  const rootA = makeAgent("root-a", { createdAt: "2026-12-24T08:00:00.000Z" });
  const leadA = makeAgent("lead-a", {
    parentAgentId: "root-a",
    labels: { "matter.role": "lead", "matter.root_agent_id": "root-a" },
  });
  const rootB = makeAgent("root-b", { createdAt: "2026-12-24T08:05:00.000Z" });
  const leadB = makeAgent("lead-b", {
    parentAgentId: "root-b",
    labels: { "matter.role": "lead", "matter.root_agent_id": "root-b" },
  });

  const { store, rpc, subscribe, counters, resetCounters } = createServerFixture(t, [
    rootA,
    leadA,
    rootB,
    leadB,
  ]);
  store.upsertMatter("lead-a", {
    workspaceId: "w",
    reportedStatus: "waiting_user",
    needsUser: true,
    needsUserReason: "请确认接口方案",
    reportedAt: "2026-12-24T08:10:00.000Z",
  });

  const subA = await subscribe("w", "root-a");
  const initialCard = subA.pushed.at(-1).matters.find((m) => m.agentId === "lead-a");
  assert.equal(initialCard.status, "waiting_user");
  assert.ok(initialCard.resolutionToken);

  // 1) boardClearAttentionRpc without focusedAgentId (legacy call) -> 1x host scan & immediate push
  resetCounters();
  const clearInput = contracts.boardClearAttentionRpc.input.parse({
    workspaceId: "w",
    agentId: "lead-a",
    expectedResolutionToken: initialCard.resolutionToken,
  });
  const cleared = await rpc(contracts.boardClearAttentionRpc, clearInput);
  assert.equal(cleared.effectiveRootAgentId, "root-a");
  assert.equal(cleared.matters.find((m) => m.agentId === "lead-a").status, "review");
  assert.equal(subA.pushed.at(-1).matters.find((m) => m.agentId === "lead-a").status, "review");
  await delay(120);
  assert.equal(counters.hostListCalls, 1, "boardClearAttentionRpc should scan host agents only once (down from 3x)");

  // 2) boardCompleteMatterRpc WITH explicit focusedAgentId -> 1x host scan, returns focused root view
  const reviewCard = cleared.matters.find((m) => m.agentId === "lead-a");
  resetCounters();
  const completeInput = contracts.boardCompleteMatterRpc.input.parse({
    workspaceId: "w",
    agentId: "lead-a",
    expectedResolutionToken: reviewCard.resolutionToken,
    focusedAgentId: "root-b",
  });
  const completed = await rpc(contracts.boardCompleteMatterRpc, completeInput);
  assert.equal(completed.effectiveRootAgentId, "root-b");
  assert.equal(completed.matters.some((m) => m.agentId === "lead-b"), true);
  assert.equal(subA.pushed.at(-1).matters.find((m) => m.agentId === "lead-a").status, "done");
  await delay(120);
  assert.equal(counters.hostListCalls, 1, "boardCompleteMatterRpc should scan host agents only once (down from 3x)");

  // 3) nullable focusedAgentId is accepted by both schemas
  assert.equal(
    contracts.boardClearAttentionRpc.input.parse({
      workspaceId: "w",
      agentId: "lead-b",
      focusedAgentId: null,
    }).focusedAgentId,
    null,
  );
});

test("P2-1: 跨工作区事项更新仅通知受影响的父工作区，不漏推也不误推无关工作区", async (t) => {
  const parentInW1 = makeAgent("root-w1", { workspaceId: "w1" });
  const childInW2 = makeAgent("lead-w2", {
    workspaceId: "w2",
    parentAgentId: "root-w1",
    labels: { "matter.role": "lead", "matter.root_agent_id": "root-w1" },
  });
  const unrelatedInW3 = makeAgent("lead-w3", { workspaceId: "w3", labels: { "matter.role": "lead" } });

  const { rpc, subscribe, counters, resetCounters } = createServerFixture(t, [
    parentInW1,
    childInW2,
    unrelatedInW3,
  ]);

  const subW1 = await subscribe("w1", null);
  const subW2 = await subscribe("w2", null);
  const subW3 = await subscribe("w3", null);
  assert.equal(subW1.pushed.length, 1);
  assert.equal(subW2.pushed.length, 1);
  assert.equal(subW3.pushed.length, 1);
  resetCounters();

  await rpc(contracts.boardUpdateMatterRpc, {
    workspaceId: "w2",
    agentId: "lead-w2",
    summary: "跨仓同步进度",
  });
  assert.equal(subW2.pushed.at(-1).matters.find((m) => m.agentId === "lead-w2"), undefined);
  assert.equal(counters.hostListCalls, 1);

  // Wait past 80ms debounce so parent workspace w1 receives its scheduled push, while w3 is untouched
  await delay(130);
  assert.equal(subW1.pushed.at(-1).matters.find((m) => m.agentId === "lead-w2").summary, "跨仓同步进度");
  assert.equal(subW3.pushed.length, 1, "unrelated workspace w3 should not receive extra pushes");
  assert.equal(counters.hostListCalls, 2, "only 1 immediate scan for w2 + 1 scheduled push for affected w1");
});

test("P2-1: agent.turn.after 合并重复 scheduleWorkspacePush，慢 batches.finish 只触发一次推送", async (t) => {
  const lead = makeAgent("lead", { status: "running", labels: { "matter.role": "lead" } });
  const worker = makeAgent("worker-1", {
    parentAgentId: "lead",
    status: "idle",
    labels: { "matter.role": "worker", "matter.parent_lead_id": "lead" },
  });
  const finishEntered = Promise.withResolvers();
  const finishGate = Promise.withResolvers();
  const stubBatches = {
    attachPaseo: () => false,
    hydrate: async () => 0,
    ensureHydrated: async () => {},
    sweep: async () => {},
    start: () => {},
    finish: async () => {
      finishEntered.resolve();
      await finishGate.promise;
    },
    dispose: async () => {},
  };
  const { hook, subscribe, counters, resetCounters } = createServerFixture(
    t,
    [lead, worker],
    {},
    { batches: stubBatches },
  );

  const sub = await subscribe("w", null);
  await hook("agent.turn.before", { agent: worker, turnId: "t1" });
  await delay(120);
  resetCounters();
  const pushCountBefore = sub.pushed.length;

  const turnAfterPromise = hook("agent.turn.after", {
    agent: worker,
    turnId: "t1",
    outcome: { kind: "completed" },
  });
  await finishEntered.promise;
  // Hold batches.finish open longer than the 80ms debounce window:
  // previously a duplicate scheduleWorkspacePush before batches.finish fired here.
  await delay(110);
  assert.equal(counters.hostListCalls, 0, "must not push before batches.finish settles");

  finishGate.resolve();
  await turnAfterPromise;
  await delay(140);
  assert.equal(counters.hostListCalls, 1, "agent.turn.after should schedule workspace push only once");
  assert.equal(sub.pushed.length, pushCountBefore + 1);
});

test("P2-1: RunningActivityProbe 仅探测无 reportedSummary 的 L1，跳过 L0、已有摘要 L1、6 个 L2、L3 和 helper", async (t) => {
  const root = makeAgent("l0", { status: "running", activeTurn: { turnId: "t-l0" } });
  const l1NoSummary = makeAgent("l1-plain", {
    parentAgentId: "l0",
    status: "running",
    activeTurn: { turnId: "t-l1-a" },
    labels: { "matter.role": "lead", "matter.root_agent_id": "l0" },
  });
  const l1WithSummary = makeAgent("l1-reported", {
    parentAgentId: "l0",
    status: "running",
    activeTurn: { turnId: "t-l1-b" },
    labels: { "matter.role": "lead", "matter.root_agent_id": "l0" },
  });
  const l1Idle = makeAgent("l1-idle", {
    parentAgentId: "l0",
    status: "idle",
    labels: { "matter.role": "lead", "matter.root_agent_id": "l0" },
  });
  const l2Workers = Array.from({ length: 6 }, (_, index) =>
    makeAgent(`l2-${index + 1}`, {
      parentAgentId: "l1-plain",
      status: "running",
      activeTurn: { turnId: `t-l2-${index + 1}` },
      labels: { "matter.role": "worker", "matter.parent_lead_id": "l1-plain" },
    }),
  );
  const l3Worker = makeAgent("l3-1", {
    parentAgentId: "l2-1",
    status: "running",
    activeTurn: { turnId: "t-l3-1" },
    labels: { "matter.role": "worker", "matter.parent_lead_id": "l2-1" },
  });
  const helper = makeAgent("side-helper", {
    parentAgentId: "l1-plain",
    status: "running",
    activeTurn: { turnId: "t-helper" },
    metadata: { "paseo-companion.source-agent": "l1-plain" },
  });

  const allAgents = [root, l1NoSummary, l1WithSummary, l1Idle, ...l2Workers, l3Worker, helper];
  const { store, rpc, counters, resetCounters } = createServerFixture(t, allAgents, {
    refetch: async (id) => ({
      entries: [
        {
          turnId: id === "l1-plain" ? "t-l1-a" : "other",
          item: { type: "tool_call", name: "exec_command", input: { command: "npm test" } },
        },
      ],
    }),
  });
  store.upsertMatter("l1-reported", {
    workspaceId: "w",
    summary: "已主动上报摘要",
  });

  // Direct unit check on selectActivityProbeCandidates
  const candidates = selectActivityProbeCandidates(allAgents, store, {
    workspaceId: "w",
    focusedAgentIds: [null],
  });
  assert.deepEqual([...candidates], ["l1-plain"]);

  // End-to-end check via boardGetRpc
  const snapshot = await rpc(contracts.boardGetRpc, { workspaceId: "w" });
  assert.deepEqual(
    counters.refetchCalls.map((call) => call.id),
    ["l1-plain"],
    "only the single running L1 without reportedSummary should trigger timeline.refetch",
  );
  assert.equal(snapshot.matters.find((m) => m.agentId === "l1-plain").summary, "运行 npm test");
  assert.equal(snapshot.matters.find((m) => m.agentId === "l1-reported").summary, "已主动上报摘要");

  // Once l1-plain reports a summary, zero timeline.refetch calls should happen
  resetCounters();
  await rpc(contracts.boardUpdateMatterRpc, {
    workspaceId: "w",
    agentId: "l1-plain",
    summary: "子任务汇总完成",
  });
  assert.equal(counters.refetchCalls.length, 0, "no timeline.refetch once all running L1s have reportedSummary");

  // Auto-summary from a previous turn on a new activeTurn without runtime must still be eligible
  const autoSummaryStore = createMemoryStore();
  autoSummaryStore.upsertMatter("l1-plain", {
    workspaceId: "w",
    summary: "上一轮自动摘要",
    autoSummary: true,
  });
  const autoCandidates = selectActivityProbeCandidates(allAgents, autoSummaryStore, {
    workspaceId: "w",
  });
  assert.equal(autoCandidates.has("l1-plain"), true);
});

test("P2-1: RunningActivityProbe 连续无变化退避 TTL（5s -> 10s -> 15s）并在 lastActivityAt/摘要/turnId 变化时立即复位", async () => {
  const probe = new RunningActivityProbe();
  let currentText = "Running build";
  let refetchCount = 0;
  const { paseo } = createHost([], {
    refetch: async () => {
      refetchCount += 1;
      return {
        entries: [{ turnId: currentTurnId, item: { type: "assistant_message", text: currentText } }],
      };
    },
  });

  let currentTurnId = "turn-1";
  let updatedAt = "2026-12-24T08:00:00.000Z";
  const runAt = (nowMs) =>
    probe.collectForRunningAgents(
      paseo,
      "w",
      [
        makeAgent("l1", {
          status: "running",
          updatedAt,
          activeTurn: { turnId: currentTurnId },
        }),
      ],
      nowMs,
    );

  // Initial probe at t = 0 -> base TTL = 5_000ms
  assert.equal((await runAt(0)).get("l1").text, "Running build");
  assert.equal(refetchCount, 1);

  // Within 5s -> cache hit
  assert.equal((await runAt(4_999)).get("l1").text, "Running build");
  assert.equal(refetchCount, 1);

  // At t = 5_000 -> 1st re-probe returns identical summary -> backoff to 10_000ms
  assert.equal((await runAt(5_000)).get("l1").text, "Running build");
  assert.equal(refetchCount, 2);

  // At t = 10_000 and t = 14_999 -> still within 10s backoff TTL
  assert.equal((await runAt(10_000)).get("l1").text, "Running build");
  assert.equal((await runAt(14_999)).get("l1").text, "Running build");
  assert.equal(refetchCount, 2);

  // At t = 15_000 -> 2nd re-probe returns identical summary -> backoff to 15_000ms
  assert.equal((await runAt(15_000)).get("l1").text, "Running build");
  assert.equal(refetchCount, 3);

  // At t = 25_000 and t = 29_999 -> still within 15s backoff TTL
  assert.equal((await runAt(25_000)).get("l1").text, "Running build");
  assert.equal((await runAt(29_999)).get("l1").text, "Running build");
  assert.equal(refetchCount, 3);

  // At t = 30_000 -> 3rd re-probe returns identical summary -> capped at 15_000ms
  assert.equal((await runAt(30_000)).get("l1").text, "Running build");
  assert.equal(refetchCount, 4);
  assert.equal((await runAt(44_999)).get("l1").text, "Running build");
  assert.equal(refetchCount, 4);

  // Mid-backoff: updatedAt / lastActivityAt changes -> immediate probe & reset to 5s TTL
  updatedAt = "2026-12-24T08:00:32.000Z";
  currentText = "Running tests";
  assert.equal((await runAt(32_000)).get("l1").text, "Running tests");
  assert.equal(refetchCount, 5);

  // Verify TTL was reset back to 5s (hit at +4_999, miss at +5_000)
  assert.equal((await runAt(36_999)).get("l1").text, "Running tests");
  assert.equal(refetchCount, 5);

  // At +5_000, summary changes again -> stays at 5s TTL
  currentText = "Reviewing diff";
  assert.equal((await runAt(37_000)).get("l1").text, "Reviewing diff");
  assert.equal(refetchCount, 6);
  assert.equal((await runAt(41_999)).get("l1").text, "Reviewing diff");
  assert.equal(refetchCount, 6);
  assert.equal((await runAt(42_000)).get("l1").text, "Reviewing diff");
  assert.equal(refetchCount, 7);

  // Now backed off to 10s (since 42_000 returned identical "Reviewing diff")
  assert.equal((await runAt(47_000)).get("l1").text, "Reviewing diff");
  assert.equal(refetchCount, 7);

  // turnId change mid-backoff -> immediate probe & reset to 5s TTL
  currentTurnId = "turn-2";
  currentText = "New turn active";
  assert.equal((await runAt(48_000)).get("l1").text, "New turn active");
  assert.equal(refetchCount, 8);
  assert.equal((await runAt(52_999)).get("l1").text, "New turn active");
  assert.equal(refetchCount, 8);
  assert.equal((await runAt(53_000)).get("l1").text, "New turn active");
  assert.equal(refetchCount, 9);
});
