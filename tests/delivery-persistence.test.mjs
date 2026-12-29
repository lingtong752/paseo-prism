import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { createSerializedJsonWriter } from "../server/atomic-json-store.ts";
import {
  createPendingVisualQueue,
  pendingVisualQueueFilePath,
} from "../server/visual-queue.ts";
import {
  CompletionBatches,
  pendingCompletionBatchesFilePath,
} from "../server/matter/completion-batches.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import {
  boardGetRpc,
  subagentResultKind,
} from "../shared/matter-contracts.ts";
import { citeSearchRpc, visualReplyKind } from "../shared/contracts.ts";

function withIsolatedPaseoHome(t) {
  const prev = process.env.PASEO_HOME;
  const home = mkdtempSync(join(tmpdir(), "paseo-prism-persist-"));
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function makeCard(id, title = id, html = `<div>${id}</div>`) {
  return { id, title, html };
}

function makeAgent(id, fields = {}) {
  return {
    id,
    workspaceId: "w",
    provider: "codex",
    title: id,
    labels: {},
    metadata: {},
    status: "idle",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:01:00.000Z",
    ...fields,
  };
}

function makeChild(id, fields = {}) {
  return makeAgent(id, { parentAgentId: "parent", ...fields });
}

function makeHost(agents, overrides = {}) {
  return {
    agents: {
      list: async () => ({
        entries: agents.map((agent) => ({ agent })),
        pageInfo: { hasMore: false },
      }),
      ref: (id) => ({
        refresh: async () => ({ agent: agents.find((agent) => agent.id === id) }),
        ...overrides,
      }),
    },
  };
}

test("Visual queue 持久化 -> dispose 保活 -> 热重载恢复 -> 成功 flush 后磁盘清空且不重复发送", async (t) => {
  const home = withIsolatedPaseoHome(t);
  const filePath = pendingVisualQueueFilePath();
  assert.equal(filePath, join(home, "plugin-data", "paseo-prism", "pending-visual-queue.json"));

  let fakeNow = 1_760_000_000_000;
  const q1 = createPendingVisualQueue({
    persist: true,
    maxRetries: 0,
    now: () => fakeNow,
  });

  // Enqueue pending cards across turns, overwrite same-turn version, retain a failed card, and discard a failed turn
  q1.enqueue("agent-1", makeCard("c1", "v1"), "turn-1");
  q1.enqueue("agent-1", makeCard("c1", "v2"), "turn-1");
  q1.enqueue("agent-1", makeCard("c-cancel", "should-drop"), "turn-canceled");
  q1.discardTurn("agent-1", "turn-canceled");
  q1.enqueue("agent-2", makeCard("c2", "retryable"), "turn-2");
  await q1.flush("agent-2", async () => {
    throw new Error("transient offline");
  });

  // Dispose must preserve undelivered cards on disk instead of wiping them
  await q1.dispose();
  assert.deepEqual(q1.enqueue("agent-1", makeCard("late")), { accepted: false, reason: "disposed" });
  assert.equal(existsSync(filePath), true);

  const savedBeforeReload = JSON.parse(readFileSync(filePath, "utf8"));
  assert.equal(savedBeforeReload.version, 1);
  assert.equal(savedBeforeReload.entries.length, 2);
  assert.deepEqual(
    savedBeforeReload.entries.map((entry) => [entry.agentId, entry.card.id, entry.card.title, entry.turnId, Boolean(entry.retained)]),
    [
      ["agent-1", "c1", "v2", "turn-1", false],
      ["agent-2", "c2", "retryable", "turn-2", true],
    ],
  );

  // Simulate hot-reload / process restart by creating a brand new instance
  const q2 = createPendingVisualQueue({
    persist: true,
    maxRetries: 0,
    now: () => fakeNow + 5_000,
  });
  assert.deepEqual(q2.peek("agent-1", "turn-1").map((c) => [c.id, c.title]), [["c1", "v2"]]);
  assert.deepEqual(q2.peek("agent-2", "turn-2").map((c) => [c.id, c.title]), [["c2", "retryable"]]);
  assert.deepEqual(q2.peek("agent-1", "turn-canceled"), []);

  const appended = [];
  const flushedCount = await q2.flushAll(async (agentId, card) => {
    appended.push([agentId, card.id, card.title]);
  });
  assert.equal(flushedCount, 2);
  assert.deepEqual(appended, [
    ["agent-1", "c1", "v2"],
    ["agent-2", "c2", "retryable"],
  ]);

  // Immediately cleared from disk after successful append
  const savedAfterFlush = JSON.parse(readFileSync(filePath, "utf8"));
  assert.deepEqual(savedAfterFlush.entries, []);
  await q2.dispose();

  // Reloading again emits nothing (no duplicate delivery)
  const q3 = createPendingVisualQueue({ persist: true, now: () => fakeNow + 10_000 });
  assert.deepEqual(q3.pendingAgentIds(), []);
  assert.equal(await q3.flushAll(async (agentId, card) => appended.push([agentId, card.id, card.title])), 0);
  assert.equal(appended.length, 2);
  await q3.dispose();
});

test("Visual queue 恢复时自动丢弃 TTL 过期卡片，坏 JSON 文件安全降级不崩溃", async (t) => {
  withIsolatedPaseoHome(t);
  t.mock.method(console, "error", () => {});

  const filePath = pendingVisualQueueFilePath();
  let fakeNow = 1_760_000_000_000;
  const q1 = createPendingVisualQueue({ persist: true, ttlMs: 10_000, now: () => fakeNow });
  q1.enqueue("a", makeCard("old"), "t1");
  fakeNow += 6_000;
  q1.enqueue("a", makeCard("fresh"), "t2");
  await q1.dispose();

  // Advance past old's TTL (10_000) but before fresh's TTL (16_000)
  fakeNow = 1_760_000_012_000;
  const q2 = createPendingVisualQueue({ persist: true, ttlMs: 10_000, now: () => fakeNow });
  assert.deepEqual(q2.peek("a").map((c) => c.id), ["fresh"]);
  await q2.flushSave();
  const cleaned = JSON.parse(readFileSync(filePath, "utf8"));
  assert.deepEqual(cleaned.entries.map((entry) => entry.card.id), ["fresh"]);
  await q2.dispose();

  // Corrupt JSON degrades safely without crashing and recovers on next valid write
  writeFileSync(filePath, "{broken-json", "utf8");
  const qCorrupt = createPendingVisualQueue({ persist: true, now: () => fakeNow });
  assert.deepEqual(qCorrupt.pendingAgentIds(), []);
  assert.equal(await qCorrupt.hydrate(), 0);
  assert.equal(qCorrupt.enqueue("a", makeCard("healed"), "t3").accepted, true);
  await qCorrupt.flushSave();
  const healed = JSON.parse(readFileSync(filePath, "utf8"));
  assert.deepEqual(healed.entries.map((entry) => entry.card.id), ["healed"]);
  await qCorrupt.dispose();

  // Invalid schema also degrades safely
  writeFileSync(filePath, JSON.stringify({ version: 1, entries: "not-an-array" }), "utf8");
  const qInvalid = createPendingVisualQueue({ persist: true, now: () => fakeNow });
  assert.deepEqual(qInvalid.pendingAgentIds(), []);
  await qInvalid.dispose();
});

test("index.server.ts 重启恢复：空闲会话自动补发且按时间线去重，运行中回合等待 turn.after，已归档会话丢弃", async (t) => {
  withIsolatedPaseoHome(t);
  const filePath = pendingVisualQueueFilePath();

  // Pre-seed persisted queue as if previous Prism instance exited with 4 pending cards
  const now = Date.now();
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      savedAt: new Date(now).toISOString(),
      entries: [
        { agentId: "idle-agent", card: makeCard("c-idle", "Idle Card"), turnId: "t-idle", expiresAt: now + 60_000 },
        { agentId: "dup-agent", card: makeCard("c-dup", "Already Delivered"), turnId: "t-dup", expiresAt: now + 60_000 },
        { agentId: "run-agent", card: makeCard("c-run", "Running Turn"), turnId: "t-live", expiresAt: now + 60_000 },
        { agentId: "arch-agent", card: makeCard("c-arch", "Archived"), turnId: "t-arch", expiresAt: now + 60_000 },
      ],
    }),
    "utf8",
  );

  // Load index.server.ts with stubbed matter board registration
  const isolation = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./server/matter/register.ts") {
        const stub = `export const registerMatterBoardServer = (server, _s, _c, opts = {}) => {
          const cleanups = [];
          if (opts.onTurnBefore) cleanups.push(server.addHook("agent.turn.before", opts.onTurnBefore));
          if (opts.onTurnAfter) cleanups.push(server.addHook("agent.turn.after", opts.onTurnAfter));
          if (opts.onCloseAfter) cleanups.push(server.addHook("agent.close.after", opts.onCloseAfter));
          if (opts.onArchiveAfter) cleanups.push(server.addHook("agent.archive.after", opts.onArchiveAfter));
          return () => { for (const fn of cleanups) fn?.(); };
        };`;
        return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(stub)}` };
      }
      return next(specifier, context);
    },
  });
  const { default: contribute } = await import("../index.server.ts?persist-recovery-test");
  isolation.deregister();

  const hooks = new Map();
  const handlers = new Map();
  const appended = [];
  const agents = new Map([
    ["idle-agent", makeAgent("idle-agent", { status: "idle" })],
    ["dup-agent", makeAgent("dup-agent", { status: "idle" })],
    ["run-agent", makeAgent("run-agent", { status: "running", activeTurn: { turnId: "t-live" } })],
    ["arch-agent", makeAgent("arch-agent", { status: "idle", archivedAt: "2026-12-24T00:02:00.000Z" })],
  ]);
  const paseo = {
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: (id) => ({
        refresh: async () => ({ agent: agents.get(id) }),
        timeline: {
          append: async (row) => {
            appended.push([id, row.id, row.data.title]);
          },
          refetch: async () => ({
            entries:
              id === "dup-agent"
                ? [
                    {
                      seqStart: 1,
                      seqEnd: 1,
                      item: {
                        type: "plugin",
                        kind: visualReplyKind,
                        id: "c-dup",
                        data: { title: "Already Delivered", html: "<div>c-dup</div>" },
                      },
                    },
                  ]
                : [],
          }),
        },
      }),
    },
  };

  const cleanup = contribute({
    addHook(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
    handle(contract, handler) {
      handlers.set(contract.name, handler);
    },
  });
  try {
    // Trigger recovery via any RPC receiving a live paseo handle
    await handlers.get(citeSearchRpc.name)({ query: "", workspaceId: "w" }, { paseo });
  // Wait for async recovery microtasks + disk flush
  let afterInitialRecovery = null;
  for (let i = 0; i < 100; i++) {
    if (appended.length > 0) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8"));
        const ids = parsed.entries.map((entry) => [entry.agentId, entry.card.id]);
        if (ids.length === 1 && ids[0][0] === "run-agent" && ids[0][1] === "c-run") {
          afterInitialRecovery = parsed;
          break;
        }
      } catch {
        // wait for atomic rename to settle under heavy parallel test load
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!afterInitialRecovery) {
    afterInitialRecovery = JSON.parse(readFileSync(filePath, "utf8"));
  }

  // Only idle-agent should have been appended; dup-agent deduplicated; arch-agent cleared; run-agent still waiting
  assert.deepEqual(appended, [["idle-agent", "c-idle", "Idle Card"]]);
  assert.deepEqual(afterInitialRecovery.entries.map((entry) => [entry.agentId, entry.card.id]), [
    ["run-agent", "c-run"],
  ]);

  // Now run-agent finishes turn t-live -> turn.after flushes c-run and empties disk
  await hooks.get("agent.turn.after")(
    { agent: agents.get("run-agent"), turnId: "t-live", outcome: { kind: "completed" } },
    { paseo },
  );
  assert.deepEqual(appended, [
    ["idle-agent", "c-idle", "Idle Card"],
    ["run-agent", "c-run", "Running Turn"],
  ]);
  const afterTurnFinish = JSON.parse(readFileSync(filePath, "utf8"));
  assert.deepEqual(afterTurnFinish.entries, []);
  } finally {
    await cleanup();
  }
});

test("CompletionBatches 追加失败/提前退出 -> 持久化 pendingFlush -> 重建恢复重试成功且 deliveredBatchIds 阻止重复追加，Store v2 不重复不丢单", async (t) => {
  const home = withIsolatedPaseoHome(t);
  t.mock.method(console, "error", () => {});
  const batchFile = pendingCompletionBatchesFilePath();
  assert.equal(batchFile, join(home, "plugin-data", "paseo-prism", "pending-completion-batches.json"));

  const worker = makeChild("worker-1", { labels: { "matter.id": "matter-1" } });
  const outcome = { kind: "completed" };

  // Instance 1: append fails transiently, then process exits via dispose()
  const store1 = new MatterBoardStore({ persist: true });
  await store1.ensureLoaded();
  const batches1 = new CompletionBatches(store1, { persist: true });
  const firstAttempts = [];
  const failingPaseo = makeHost([worker], {
    timeline: {
      refetch: async () => ({
        entries: [{ seqStart: 1, seqEnd: 1, turnId: "turn-1", item: { type: "assistant_message", text: "任务完成摘要" } }],
      }),
      append: async (row) => {
        firstAttempts.push(row.id);
        throw new Error("parent timeline unavailable");
      },
    },
  });

  store1.recordTurnBefore("worker-1", "w", "turn-1");
  batches1.start(worker, failingPaseo);
  store1.recordTurnAfter("worker-1", "w", outcome, "turn-1");
  await batches1.finish(worker, failingPaseo, outcome);

  assert.equal(firstAttempts.length, 1);
  assert.equal(store1.getRuntime("worker-1")?.batchDelivered, false);
  const pendingBatchId = batches1.getPendingFlushBatchIds()[0];
  assert.ok(pendingBatchId);

  // Dispose flushes pendingCompletionBatches and store state cleanly
  await batches1.dispose();
  await store1.flushSave();
  store1.dispose();

  const persistedBeforeRestart = JSON.parse(readFileSync(batchFile, "utf8"));
  assert.equal(persistedBeforeRestart.version, 1);
  assert.equal(persistedBeforeRestart.pendingFlush.length, 1);
  assert.equal(persistedBeforeRestart.pendingFlush[0].id, pendingBatchId);
  assert.equal(persistedBeforeRestart.pendingFlush[0].sealed, true);

  // Instance 2: restart with fresh store & CompletionBatches, retry succeeds
  const store2 = new MatterBoardStore({ persist: true });
  await store2.ensureLoaded();
  const batches2 = new CompletionBatches(store2, { persist: true });
  assert.equal(await batches2.hydrate(), 1);
  assert.deepEqual(batches2.getPendingFlushBatchIds(), [pendingBatchId]);

  const deliveredRows = [];
  const healthyPaseo = makeHost([worker], {
    timeline: {
      refetch: async () => ({ entries: [] }),
      append: async (row) => {
        deliveredRows.push(row);
      },
    },
  });

  await batches2.sweep(Date.now(), healthyPaseo);
  assert.equal(deliveredRows.length, 1);
  assert.equal(deliveredRows[0].id, "subagent-batch-" + pendingBatchId);
  assert.equal(deliveredRows[0].id, firstAttempts[0]);
  assert.equal(store2.getRuntime("worker-1")?.batchDelivered, true);
  assert.deepEqual(batches2.getPendingFlushBatchIds(), []);
  assert.ok(batches2.getDeliveredBatchIds().includes(pendingBatchId));

  // Verify Store v2 has exact 1 settled ExecutionBatch and exact 1 DeliveryResult (no duplicates)
  const store2Batches = store2.getBatchesForMatter("matter-1");
  const store2Results = store2.getResultsForMatter("matter-1");
  assert.equal(store2Batches.length, 1);
  assert.equal(store2Batches[0].batchId, pendingBatchId);
  assert.equal(store2Batches[0].status, "settled");
  assert.equal(store2Results.length, 1);
  assert.equal(store2Results[0].batchId, pendingBatchId);

  // Disk now has empty pendingFlush and records pendingBatchId in deliveredBatchIds
  const persistedAfterDelivery = JSON.parse(readFileSync(batchFile, "utf8"));
  assert.deepEqual(persistedAfterDelivery.pendingFlush, []);
  assert.ok(typeof persistedAfterDelivery.deliveredBatchIds[pendingBatchId] === "number");
  await batches2.dispose();
  await store2.flushSave();
  store2.dispose();

  // Instance 3: even if a stale duplicate pendingFlush entry re-appears alongside deliveredBatchIds, idempotency blocks re-append
  writeFileSync(
    batchFile,
    JSON.stringify({
      ...persistedBeforeRestart,
      deliveredBatchIds: persistedAfterDelivery.deliveredBatchIds,
    }),
    "utf8",
  );
  const store3 = new MatterBoardStore({ persist: true });
  await store3.ensureLoaded();
  const batches3 = new CompletionBatches(store3, { persist: true });
  assert.equal(await batches3.hydrate(), 0);
  await batches3.sweep(Date.now(), healthyPaseo);
  assert.equal(deliveredRows.length, 1);
  assert.equal(store3.getBatchesForMatter("matter-1").length, 1);
  assert.equal(store3.getResultsForMatter("matter-1").length, 1);
  await batches3.dispose();
  store3.dispose();
});

test("CompletionBatches 崩溃发生在 Store v2 落盘前或 timeline.append 已成功后，恢复时补齐 Store v2 且不重复追加时间线", async (t) => {
  withIsolatedPaseoHome(t);
  t.mock.method(console, "error", () => {});
  const batchFile = pendingCompletionBatchesFilePath();

  const worker = makeChild("worker-crash", { labels: { "matter.id": "matter-crash" } });
  const outcome = { kind: "completed" };

  // Simulate Store v2 never flushed to disk (in-memory store1), while CompletionBatches persisted pendingFlush
  const store1 = new MatterBoardStore({ persist: false });
  const batches1 = new CompletionBatches(store1, { persist: true, filePath: batchFile });
  const failPaseo = makeHost([worker], {
    timeline: {
      refetch: async () => ({ entries: [] }),
      append: async () => {
        throw new Error("crash mid-append");
      },
    },
  });
  store1.recordTurnBefore("worker-crash", "w", "turn-c");
  batches1.start(worker, failPaseo);
  store1.recordTurnAfter("worker-crash", "w", outcome, "turn-c");
  await batches1.finish(worker, failPaseo, outcome);
  const batchId = batches1.getPendingFlushBatchIds()[0];
  await batches1.dispose();

  // Restart with a fresh Store v2 that lost the unflushed DeliveryResult & ExecutionBatch,
  // AND parent timeline ALREADY has the batch card from right before crash
  const store2 = new MatterBoardStore({ persist: false });
  const batches2 = new CompletionBatches(store2, { persist: true, filePath: batchFile });
  assert.equal(await batches2.hydrate(), 1);
  let appendCalls = 0;
  const alreadyAppendedPaseo = makeHost([worker], {
    timeline: {
      refetch: async () => ({
        entries: [
          {
            seqStart: 9,
            seqEnd: 9,
            item: {
              type: "plugin",
              kind: subagentResultKind,
              id: "subagent-batch-" + batchId,
            },
          },
        ],
      }),
      append: async () => {
        appendCalls += 1;
      },
    },
  });

  await batches2.sweep(Date.now(), alreadyAppendedPaseo);
  assert.equal(appendCalls, 0);
  // Store v2 backfilled exact 1 ExecutionBatch (settled) and exact 1 DeliveryResult (no drop!)
  assert.equal(store2.getBatchesForMatter("matter-crash").length, 1);
  assert.equal(store2.getBatchesForMatter("matter-crash")[0].status, "settled");
  assert.equal(store2.getResultsForMatter("matter-crash").length, 1);
  assert.ok(batches2.getDeliveredBatchIds().includes(batchId));
  await batches2.dispose();

  // Corrupt JSON in pending-completion-batches.json degrades cleanly
  writeFileSync(batchFile, "<<<corrupt>>>", "utf8");
  const batchesCorrupt = new CompletionBatches(new MatterBoardStore({ persist: false }), {
    persist: true,
    filePath: batchFile,
  });
  assert.equal(await batchesCorrupt.hydrate(), 0);
  assert.deepEqual(batchesCorrupt.getPendingFlushBatchIds(), []);
  await batchesCorrupt.dispose();
});

test("registerMatterBoardServer 热重载端到端：首次同步自动恢复 pendingFlush 并补发，dispose 刷盘不丢单", async (t) => {
  withIsolatedPaseoHome(t);
  t.mock.method(console, "error", () => {});

  const lead = makeAgent("parent");
  const worker = makeChild("worker-e2e");
  const appended = [];
  let shouldFailAppend = true;

  const createServerHarness = () => {
    const hooks = new Map();
    const handlers = new Map();
    const store = new MatterBoardStore({ persist: true });
    const paseo = makeHost([lead, worker], {
      timeline: {
        refetch: async () => ({ entries: [] }),
        append: async (row) => {
          if (shouldFailAppend) throw new Error("network down");
          appended.push(row.id);
        },
      },
    });
    const dispose = registerMatterBoardServer(
      {
        handle(contract, handler) {
          handlers.set(contract.name, handler);
        },
        addHook(name, handler) {
          hooks.set(name, [...(hooks.get(name) ?? []), handler]);
          return () => {};
        },
        registerSettings: () => ({
          read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
          subscribe: () => () => {},
        }),
      },
      store,
      async () => {},
    );
    return {
      store,
      paseo,
      dispose,
      hook: (name, payload) => Promise.all((hooks.get("agent." + name) ?? []).map((fn) => fn(payload, { paseo }))),
      rpc: (contract, input) => handlers.get(contract.name)({ workspaceId: "w", ...input }, { paseo }),
    };
  };

  // Server #1: worker finishes while append fails, then plugin unloads
  const s1 = createServerHarness();
  await s1.hook("turn.before", { agent: worker, turnId: "t-e2e" });
  await s1.hook("turn.after", { agent: worker, turnId: "t-e2e", outcome: { kind: "completed" } });
  assert.equal(appended.length, 0);
  await s1.dispose();

  // Server #2: reload after network recovers; first boardGetRpc supplies paseo and triggers recovery sweep
  shouldFailAppend = false;
  const s2 = createServerHarness();
  try {
    await s2.rpc(boardGetRpc, { focusedAgentId: "parent" });
    for (let i = 0; i < 20 && appended.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(appended.length, 1);

    // Calling boardGetRpc again must not re-deliver
    await s2.rpc(boardGetRpc, { focusedAgentId: "parent" });
    await nextTick();
    assert.equal(appended.length, 1);
  } finally {
    await s2.dispose();
  }
});

test("并发写盘通过 writeChain + temp+rename 保持顺序与原子性，且 PASEO_HOME 严格隔离不产生临时残留", async (t) => {
  const home = withIsolatedPaseoHome(t);
  const targetFile = join(home, "plugin-data", "paseo-prism", "concurrent-test.json");
  const writer = createSerializedJsonWriter(targetFile, "[test]");

  // Fire 40 rapid concurrent scheduled writes
  const promises = [];
  for (let i = 1; i <= 40; i++) {
    const value = i;
    promises.push(writer.schedule(() => JSON.stringify({ seq: value, payload: "x".repeat(value * 10) })));
  }
  await Promise.all(promises);
  await writer.whenIdle();

  const finalData = JSON.parse(readFileSync(targetFile, "utf8"));
  assert.equal(finalData.seq, 40);

  // Ensure no stray .tmp files were left behind
  const dirFiles = readdirSync(dirname(targetFile));
  assert.equal(dirFiles.some((name) => name.endsWith(".tmp")), false);

  // Verify Visual queue concurrent enqueue + flush + discard maintains consistent valid JSON and no .tmp files
  const visualFile = pendingVisualQueueFilePath();
  const q = createPendingVisualQueue({ persist: true, maxCardsPerAgent: 32, maxRetries: 0 });
  for (let i = 0; i < 25; i++) {
    q.enqueue("concurrent-agent", makeCard(`card-${i}`, `Title ${i}`), i % 2 === 0 ? "even" : "odd");
  }
  q.discardTurn("concurrent-agent", "odd");
  await q.flush("concurrent-agent", async () => {}, undefined, { turnId: "even" });
  q.enqueue("concurrent-agent", makeCard("survivor", "Survivor"), "final");
  await q.dispose();

  const parsedVisual = JSON.parse(readFileSync(visualFile, "utf8"));
  assert.deepEqual(parsedVisual.entries.map((entry) => entry.card.id), ["survivor"]);
  assert.equal(
    readdirSync(dirname(visualFile)).some((name) => name.endsWith(".tmp")),
    false,
  );

  // Verify persist: false never creates files on disk
  const noPersistHome = mkdtempSync(join(tmpdir(), "paseo-prism-nopersist-"));
  t.after(() => rmSync(noPersistHome, { recursive: true, force: true }));
  const customNoPersistPath = join(noPersistHome, "should-not-exist.json");
  const memVisual = createPendingVisualQueue({ persist: false, filePath: customNoPersistPath });
  memVisual.enqueue("a", makeCard("x"), "t");
  await memVisual.dispose();
  assert.equal(existsSync(customNoPersistPath), false);

  const memBatches = new CompletionBatches(new MatterBoardStore({ persist: false }), {
    persist: false,
    filePath: customNoPersistPath,
  });
  await memBatches.hydrate();
  await memBatches.dispose();
  assert.equal(existsSync(customNoPersistPath), false);
});

test("Visual queue 在 append 挂起期间触发 dispose() 时，在途卡片仍原子落盘并在重启后恢复补发", async (t) => {
  withIsolatedPaseoHome(t);
  const filePath = pendingVisualQueueFilePath();

  const q1 = createPendingVisualQueue({ persist: true, appendTimeoutMs: 5_000, maxRetries: 0 });
  q1.enqueue("agent-inflight", makeCard("inflight-card", "In-Flight"), "t-live");

  const started = Promise.withResolvers();
  const flushPromise = q1.flush("agent-inflight", async () => {
    started.resolve();
    return new Promise(() => {});
  });
  await started.promise;

  // Dispose while append is still hung in flight
  await q1.dispose();
  assert.equal(await flushPromise, 0);

  const onDisk = JSON.parse(readFileSync(filePath, "utf8"));
  assert.deepEqual(onDisk.entries.map((entry) => entry.card.id), ["inflight-card"]);

  // Reload recovers the in-flight card and delivers it cleanly
  const q2 = createPendingVisualQueue({ persist: true, maxRetries: 0 });
  const delivered = [];
  assert.equal(await q2.flushAll(async (agentId, card) => delivered.push([agentId, card.id])), 1);
  assert.deepEqual(delivered, [["agent-inflight", "inflight-card"]]);
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")).entries, []);
  await q2.dispose();
});

test("CompletionBatches 多子会话活跃未结算批次（activeBatches）跨热重载恢复，后续兄弟完成后合并投递一次", async (t) => {
  withIsolatedPaseoHome(t);
  const w1 = makeChild("w1", { status: "idle", labels: { "matter.id": "m-multi" } });
  const w2 = makeChild("w2", { status: "running", labels: { "matter.id": "m-multi" } });
  const outcome = { kind: "completed" };

  // Instance 1: w1 and w2 start together, w1 finishes while w2 is still running -> unsealed activeBatch
  const store1 = new MatterBoardStore({ persist: true });
  await store1.ensureLoaded();
  const batches1 = new CompletionBatches(store1, { persist: true });
  const appended = [];
  const paseo = makeHost([w1, w2], {
    timeline: {
      refetch: async () => ({ entries: [] }),
      append: async (row) => appended.push(row),
    },
  });

  store1.recordTurnBefore("w1", "w", "t1");
  store1.recordTurnBefore("w2", "w", "t2");
  batches1.start(w1, paseo);
  batches1.start(w2, paseo);
  store1.recordTurnAfter("w1", "w", outcome, "t1");
  await batches1.finish(w1, paseo, outcome);
  assert.equal(appended.length, 0);

  await batches1.dispose();
  await store1.flushSave();
  store1.dispose();

  const persisted = JSON.parse(readFileSync(pendingCompletionBatchesFilePath(), "utf8"));
  assert.equal(persisted.pendingFlush.length, 0);
  assert.equal(persisted.activeBatches.length, 1);

  // Instance 2: hot-reload restores activeBatch, then w2 finishes -> unified card with both w1 & w2
  const store2 = new MatterBoardStore({ persist: true });
  await store2.ensureLoaded();
  const batches2 = new CompletionBatches(store2, { persist: true });
  assert.equal(await batches2.hydrate(), 1);

  w2.status = "idle";
  store2.recordTurnAfter("w2", "w", outcome, "t2");
  await batches2.finish(w2, paseo, outcome);

  assert.equal(appended.length, 1);
  assert.deepEqual(
    appended[0].data.entries.map((entry) => entry.agentId).sort(),
    ["w1", "w2"],
  );
  assert.equal(store2.getBatchesForMatter("m-multi").length, 1);
  assert.equal(store2.getBatchesForMatter("m-multi")[0].status, "settled");
  assert.equal(store2.getResultsForMatter("m-multi").length, 2);
  await batches2.dispose();
  await store2.flushSave();
  store2.dispose();
});
