import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  boardCompleteMatterRpc,
  boardSetSortModeRpc,
  boardSubscribeContract,
  boardUpdateMatterRpc,
} from "../shared/matter-contracts.ts";
import {
  MATTER_ID_LABEL,
  MATTER_ROLE_LABEL,
  buildMatterAcceptanceSummary,
} from "../shared/matter-domain.ts";
import { buildWorkspaceBoardSnapshot } from "../server/matter/board-engine.ts";
import { LiveActivityStreamTracker } from "../server/matter/activity-probe.ts";
import { CompletionBatches } from "../server/matter/completion-batches.ts";
import { inspectWorkspaceDiff } from "../server/matter/diff-inspector.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import {
  buildLeadParallelGuidance,
  buildSmartDispatchGuidance,
  createMatterAgentTools,
} from "../server/matter/tools.ts";

function makeAgent(id, overrides = {}) {
  return {
    id,
    workspaceId: "ws-main",
    parentAgentId: null,
    title: id,
    provider: "codex",
    status: "idle",
    createdAt: "2026-12-29T01:00:00.000Z",
    updatedAt: "2026-12-29T01:00:00.000Z",
    archivedAt: null,
    attentionReason: null,
    attentionTimestamp: null,
    lastError: null,
    pendingPermissions: [],
    activeTurn: null,
    labels: {},
    metadata: {},
    ...overrides,
  };
}

function createMockServer() {
  const rpcs = new Map();
  const hooks = new Map();
  const notificationsSent = [];
  const server = {
    registerSettings() {
      return {
        read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
        subscribe: () => () => {},
      };
    },
    handle(contract, handler) {
      rpcs.set(contract.name, handler);
    },
    addHook(name, handler) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {};
    },
    notifications: {
      async send(input) {
        notificationsSent.push(input);
        return { status: "sent", notificationId: `notif-${notificationsSent.length}` };
      },
    },
  };
  return {
    server,
    rpcs,
    hooks,
    notificationsSent,
    async fireHook(name, payload, context) {
      let lastResult;
      for (const fn of hooks.get(name) ?? []) {
        const res = await fn(payload, context);
        if (res !== undefined) lastResult = res;
      }
      return lastResult;
    },
  };
}

function createMockPaseo(initialAgents, handlers = {}) {
  const agents = new Map(initialAgents.map((agent) => [agent.id, agent]));
  const appendedRows = [];
  const sentMessages = [];

  const paseo = {
    agents: {
      async list(opts = {}) {
        const filter = opts.filter ?? {};
        const list = [...agents.values()].filter((agent) => {
          if (filter.workspaceId && agent.workspaceId !== filter.workspaceId) return false;
          if (!filter.includeArchived && agent.archivedAt) return false;
          return true;
        });
        return {
          entries: list.map((agent) => ({ agent })),
          pageInfo: { hasMore: false },
        };
      },
      async get(agentId) {
        const found = agents.get(agentId);
        if (!found) throw new Error(`Agent not found: ${agentId}`);
        return found;
      },
      ref(agentId) {
        return {
          async refresh() {
            const found = agents.get(agentId);
            if (!found) return { agent: null };
            return { agent: found };
          },
          async send(text, options) {
            sentMessages.push({ targetAgentId: agentId, text, options });
            if (handlers.onSend) {
              return handlers.onSend(agentId, text, options);
            }
          },
          timeline: {
            async refetch(opts) {
              if (handlers.onRefetch) {
                return handlers.onRefetch(agentId, opts);
              }
              return { entries: [], hasOlder: false, startCursor: null };
            },
            async append(row) {
              appendedRows.push({ targetAgentId: agentId, row });
              return { seq: appendedRows.length, epoch: "e1" };
            },
          },
        };
      },
    },
  };

  return { paseo, agents, appendedRows, sentMessages };
}

async function runWorkerTurn(store, batches, paseo, worker, turnId, options = {}) {
  const workspaceId = worker.workspaceId ?? "ws-main";
  worker.status = "running";
  store.recordTurnBefore(worker.id, workspaceId, turnId);
  if (options.startedAt) {
    const rt = store.getRuntime(worker.id);
    if (rt) rt.turnStartedAt = options.startedAt;
  }
  batches.start(worker, paseo);
  worker.status = "idle";
  const outcome = options.outcome ?? { kind: "completed" };
  store.recordTurnAfter(worker.id, workspaceId, outcome, turnId);
  if (options.finishedAt) {
    const rt = store.getRuntime(worker.id);
    if (rt) rt.turnEndedAt = options.finishedAt;
  }
  await batches.finish(worker, paseo, outcome);
}

test("1. 2 层带 matterId 串行 3 波（父运行中 + working 宽限交接）-> 显式 matter_update(review) 落 1 张汇总完成卡", async () => {
  let nowMs = Date.parse("2026-12-29T02:00:00.000Z");
  const store = new MatterBoardStore({ persist: false, now: () => nowMs });
  const batches = new CompletionBatches(store, {
    persist: false,
    now: () => nowMs,
    multiwaveGraceMs: 15_000,
  });
  try {
    const root = makeAgent("l0-root", {
      title: "主会话",
      status: "running",
      activeTurn: { turnId: "parent-t1", startedAt: "2026-12-29T02:00:00.000Z" },
    });
    const wave1Worker = makeAgent("w-wave1", {
      parentAgentId: root.id,
      title: "Wave1 后端",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_3wave" },
    });
    const wave2Worker = makeAgent("w-wave2", {
      parentAgentId: root.id,
      title: "Wave2 前端",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_3wave" },
    });
    const wave3Worker = makeAgent("w-wave3", {
      parentAgentId: root.id,
      title: "Wave3 联调验证",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_3wave" },
    });

    store.linkAgentToMatter(wave1Worker.id, "mtr_3wave", "ws-main", { leadAgentId: null });
    store.upsertMatter("mtr_3wave", {
      workspaceId: "ws-main",
      matterId: "mtr_3wave",
      reportedStatus: "working",
      stage: "Wave 1",
    });

    const { paseo, agents, appendedRows } = createMockPaseo([root, wave1Worker]);

    // Wave 1 completes while parent is running -> must defer (0 appends)
    await runWorkerTurn(store, batches, paseo, wave1Worker, "t-w1", {
      startedAt: "2026-12-29T02:00:01.000Z",
      finishedAt: "2026-12-29T02:00:10.000Z",
    });
    assert.equal(appendedRows.length, 0, "Wave 1 should defer while parent is running");
    const batchId = store.getRuntime(wave1Worker.id)?.batchId;
    assert.ok(batchId);

    // Wave 2 starts -> absorbed into the same batch, waveIndex becomes 2
    nowMs += 2_000;
    agents.set(wave2Worker.id, wave2Worker);
    store.linkAgentToMatter(wave2Worker.id, "mtr_3wave", "ws-main", { leadAgentId: null });
    // Parent briefly goes idle during handoff, matter is still reportedStatus="working"
    root.status = "idle";
    root.activeTurn = null;
    await runWorkerTurn(store, batches, paseo, wave2Worker, "t-w2", {
      startedAt: "2026-12-29T02:00:12.000Z",
      finishedAt: "2026-12-29T02:00:20.000Z",
    });
    assert.equal(appendedRows.length, 0, "Wave 2 should stay deferred inside working grace window");
    assert.equal(store.getRuntime(wave2Worker.id)?.batchId, batchId);
    assert.equal(store.getExecutionBatch(batchId)?.waveIndex, 2);

    // Intermediate matter_update(status="working") must NOT seal the batch
    const [matterUpdateTool] = createMatterAgentTools({
      store,
      notifyWorkspaceChanged: () => {},
      onMatterStatusChanged: async (matterId, status, api) => {
        await batches.onMatterStatusChanged(matterId, status, api);
      },
    });
    await matterUpdateTool.execute(
      { matterId: "mtr_3wave", status: "working", stage: "Wave 3" },
      { agent: root, paseo },
    );
    assert.equal(appendedRows.length, 0, "working status update must not seal batch");

    // Wave 3 starts within grace window -> parent wakes up & runs Wave 3
    nowMs += 5_000;
    root.status = "running";
    root.activeTurn = { turnId: "parent-t2", startedAt: "2026-12-29T02:00:25.000Z" };
    agents.set(wave3Worker.id, wave3Worker);
    store.linkAgentToMatter(wave3Worker.id, "mtr_3wave", "ws-main", { leadAgentId: null });
    await runWorkerTurn(store, batches, paseo, wave3Worker, "t-w3", {
      startedAt: "2026-12-29T02:00:25.000Z",
      finishedAt: "2026-12-29T02:00:35.000Z",
    });
    assert.equal(appendedRows.length, 0, "Wave 3 still defers while parent is running final synthesis");
    assert.equal(store.getRuntime(wave3Worker.id)?.batchId, batchId);
    assert.equal(store.getExecutionBatch(batchId)?.waveIndex, 3);

    // Parent explicitly closes matter via matter_update(status="review") -> seals 1 merged card immediately
    await matterUpdateTool.execute(
      { matterId: "mtr_3wave", status: "review", summary: "3 波全部完成，请验收" },
      { agent: root, paseo },
    );
    assert.equal(appendedRows.length, 1, "Explicit matter_update(review) must seal into 1 merged card");
    const cardData = appendedRows[0].row.data;
    assert.equal(cardData.batchId, batchId);
    assert.equal(cardData.matterId, "mtr_3wave");
    assert.deepEqual(
      cardData.entries.map((entry) => entry.agentId),
      ["w-wave1", "w-wave2", "w-wave3"],
    );
    const settledBatch = store.getExecutionBatch(batchId);
    assert.equal(settledBatch?.status, "settled");
    assert.equal(settledBatch?.waveIndex, 3);
    assert.equal(settledBatch?.completedCount, 3);
  } finally {
    await batches.dispose();
    store.dispose();
  }
});

test("1b. registerMatterBoardServer 端到端：boardUpdateMatterRpc(done) 立即触发多波合批落卡", async () => {
  const store = new MatterBoardStore({ persist: false });
  const { server, rpcs, fireHook } = createMockServer();
  const dispose = registerMatterBoardServer(server, store);
  try {
    const root = makeAgent("l0-rpc", {
      title: "L0",
      status: "running",
      activeTurn: { turnId: "pt-1", startedAt: "2026-12-29T02:10:00.000Z" },
    });
    const worker1 = makeAgent("w-rpc-1", {
      parentAgentId: root.id,
      status: "running",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_rpc" },
    });
    const worker2 = makeAgent("w-rpc-2", {
      parentAgentId: root.id,
      status: "running",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_rpc" },
    });
    store.linkAgentToMatter(worker1.id, "mtr_rpc", "ws-main", { leadAgentId: null });
    store.linkAgentToMatter(worker2.id, "mtr_rpc", "ws-main", { leadAgentId: null });
    store.upsertMatter("mtr_rpc", {
      workspaceId: "ws-main",
      matterId: "mtr_rpc",
      reportedStatus: "working",
    });

    const { paseo, agents, appendedRows } = createMockPaseo([root, worker1]);

    // Wave 1 via hooks
    await fireHook("agent.turn.before", { agent: worker1, turnId: "t-rpc-1" }, { paseo });
    worker1.status = "idle";
    await fireHook(
      "agent.turn.after",
      { agent: worker1, turnId: "t-rpc-1", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(appendedRows.length, 0);

    // Wave 2 via hooks
    agents.set(worker2.id, worker2);
    await fireHook("agent.turn.before", { agent: worker2, turnId: "t-rpc-2" }, { paseo });
    worker2.status = "idle";
    await fireHook(
      "agent.turn.after",
      { agent: worker2, turnId: "t-rpc-2", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(appendedRows.length, 0);

    // Explicit RPC status transition to done -> seals immediately into 1 card
    const updateHandler = rpcs.get(boardUpdateMatterRpc.name);
    assert.ok(updateHandler);
    await updateHandler(
      { workspaceId: "ws-main", agentId: worker1.id, matterId: "mtr_rpc", status: "done" },
      { paseo },
    );
    assert.equal(appendedRows.length, 1);
    assert.deepEqual(
      appendedRows[0].row.data.entries.map((entry) => entry.agentId),
      ["w-rpc-1", "w-rpc-2"],
    );
  } finally {
    await dispose();
    store.dispose();
  }
});

test("2. 父回合 onParentTurnAfter / agent.turn.after 兜底：活跃波次时不早封，无活跃子代理结束 turn 立即落卡", async () => {
  const store = new MatterBoardStore({ persist: false });
  const { server, fireHook } = createMockServer();
  const dispose = registerMatterBoardServer(server, store);
  try {
    const root = makeAgent("l0-turn-after", {
      title: "L0",
      status: "running",
      activeTurn: { turnId: "root-t1", startedAt: "2026-12-29T03:00:00.000Z" },
    });
    const worker1 = makeAgent("w-ta-1", {
      parentAgentId: root.id,
      status: "running",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_ta" },
    });
    const worker2 = makeAgent("w-ta-2", {
      parentAgentId: root.id,
      status: "running",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_ta" },
    });
    store.linkAgentToMatter(worker1.id, "mtr_ta", "ws-main", { leadAgentId: null });
    store.linkAgentToMatter(worker2.id, "mtr_ta", "ws-main", { leadAgentId: null });
    // Even with reportedStatus="working", parent turn end must settle immediately without waiting 15s
    store.upsertMatter("mtr_ta", {
      workspaceId: "ws-main",
      matterId: "mtr_ta",
      reportedStatus: "working",
    });

    const { paseo, agents, appendedRows } = createMockPaseo([root, worker1]);

    // Wave 1 completes while parent is running -> deferred
    await fireHook("agent.turn.before", { agent: worker1, turnId: "tw1" }, { paseo });
    worker1.status = "idle";
    await fireHook(
      "agent.turn.after",
      { agent: worker1, turnId: "tw1", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(appendedRows.length, 0);

    // Parent dispatches Wave 2 and finishes its own turn while Wave 2 is still running -> MUST NOT seal
    agents.set(worker2.id, worker2);
    await fireHook("agent.turn.before", { agent: worker2, turnId: "tw2" }, { paseo });
    root.status = "idle";
    root.activeTurn = null;
    await fireHook(
      "agent.turn.after",
      { agent: root, turnId: "root-t1", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(appendedRows.length, 0, "Parent turn end while Wave 2 is active must not seal");

    // Parent wakes up when Wave 2 finishes, then ends turn WITHOUT calling matter_update -> settles immediately
    root.status = "running";
    root.activeTurn = { turnId: "root-t2", startedAt: "2026-12-29T03:01:00.000Z" };
    await fireHook("agent.turn.before", { agent: root, turnId: "root-t2" }, { paseo });
    worker2.status = "idle";
    await fireHook(
      "agent.turn.after",
      { agent: worker2, turnId: "tw2", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(appendedRows.length, 0, "Still deferred while parent synthesizes Wave 2");

    // Note: even if daemon list() momentarily still reports root as running during turn.after,
    // parentSettledAfterEntries ensures immediate settlement.
    await fireHook(
      "agent.turn.after",
      { agent: root, turnId: "root-t2", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(appendedRows.length, 1, "Parent turn.after without matter_update must settle immediately");
    assert.deepEqual(
      appendedRows[0].row.data.entries.map((entry) => entry.agentId),
      ["w-ta-1", "w-ta-2"],
    );
  } finally {
    await dispose();
    store.dispose();
  }
});

test("3. 防孤儿宽限超时自动落卡 + dispose() 清理定时器无泄漏 + 重启恢复不永久卡死", async () => {
  // Part A: real short timer fires automatically after multiwaveGraceMs
  const store = new MatterBoardStore({ persist: false });
  const dueEvents = [];
  const batches = new CompletionBatches(store, {
    persist: false,
    multiwaveGraceMs: 45,
    onDeferredFlushDue: (parentId, batchId) => {
      dueEvents.push({ parentId, batchId });
    },
  });
  try {
    const root = makeAgent("l0-grace", { status: "idle" });
    const worker = makeAgent("w-grace-1", {
      parentAgentId: root.id,
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_grace" },
    });
    store.linkAgentToMatter(worker.id, "mtr_grace", "ws-main", { leadAgentId: null });
    store.upsertMatter("mtr_grace", {
      workspaceId: "ws-main",
      matterId: "mtr_grace",
      reportedStatus: "working",
    });
    const { paseo, appendedRows } = createMockPaseo([root, worker]);

    await runWorkerTurn(store, batches, paseo, worker, "t-g1");
    assert.equal(appendedRows.length, 0, "Should defer inside multiwaveGraceMs when working");

    const deadline = Date.now() + 800;
    while (appendedRows.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(appendedRows.length, 1, "Grace timeout must automatically flush orphan batch");
    assert.equal(dueEvents.length, 1);
  } finally {
    await batches.dispose();
    store.dispose();
  }

  // Part B: dispose() cancels active grace timer cleanly (no late append)
  const disposeStore = new MatterBoardStore({ persist: false });
  const disposeDue = [];
  const disposeBatches = new CompletionBatches(disposeStore, {
    persist: false,
    multiwaveGraceMs: 40,
    onDeferredFlushDue: (parentId, batchId) => disposeDue.push({ parentId, batchId }),
  });
  const disposeRoot = makeAgent("l0-dispose", { status: "idle" });
  const disposeWorker = makeAgent("w-dispose-1", {
    parentAgentId: disposeRoot.id,
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_dispose" },
  });
  disposeStore.linkAgentToMatter(disposeWorker.id, "mtr_dispose", "ws-main", { leadAgentId: null });
  disposeStore.upsertMatter("mtr_dispose", {
    workspaceId: "ws-main",
    matterId: "mtr_dispose",
    reportedStatus: "working",
  });
  const disposeHost = createMockPaseo([disposeRoot, disposeWorker]);
  await runWorkerTurn(disposeStore, disposeBatches, disposeHost.paseo, disposeWorker, "t-disp");
  assert.equal(disposeHost.appendedRows.length, 0);
  await disposeBatches.dispose();
  disposeStore.dispose();
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(disposeHost.appendedRows.length, 0, "Disposed instance must not fire deferred timer");
  assert.equal(disposeDue.length, 0);

  // Part C: persistence & restart recovery respects deferredIdleSinceMs without stalling
  const tempDir = mkdtempSync(join(tmpdir(), "prism-v131-mw-"));
  const batchFile = join(tempDir, "pending-completion-batches.json");
  const storeFile = join(tempDir, "matter-board-state.json");
  let clockMs = Date.parse("2026-12-29T04:00:00.000Z");
  try {
    const store1 = new MatterBoardStore({ persist: true, filePath: storeFile, now: () => clockMs });
    await store1.ensureLoaded();
    const batches1 = new CompletionBatches(store1, {
      persist: true,
      filePath: batchFile,
      now: () => clockMs,
      multiwaveGraceMs: 15_000,
    });
    const root = makeAgent("l0-recover", { status: "idle" });
    const worker = makeAgent("w-recover-1", {
      parentAgentId: root.id,
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_recover" },
    });
    store1.linkAgentToMatter(worker.id, "mtr_recover", "ws-main", { leadAgentId: null });
    store1.upsertMatter("mtr_recover", {
      workspaceId: "ws-main",
      matterId: "mtr_recover",
      reportedStatus: "working",
    });
    const host1 = createMockPaseo([root, worker]);
    await runWorkerTurn(store1, batches1, host1.paseo, worker, "t-rec-1");
    assert.equal(host1.appendedRows.length, 0);
    await batches1.dispose();
    await store1.flushSave();
    store1.dispose();

    const persistedRaw = JSON.parse(readFileSync(batchFile, "utf8"));
    assert.equal(persistedRaw.version, 1);
    assert.equal(persistedRaw.activeBatches?.length, 1);
    assert.equal(persistedRaw.activeBatches[0].deferredIdleSinceMs, clockMs);

    // Reload 10s later -> still inside 15s grace
    clockMs += 10_000;
    const store2 = new MatterBoardStore({ persist: true, filePath: storeFile, now: () => clockMs });
    await store2.ensureLoaded();
    const batches2 = new CompletionBatches(store2, {
      persist: true,
      filePath: batchFile,
      now: () => clockMs,
      multiwaveGraceMs: 15_000,
    });
    const host2 = createMockPaseo([root, worker]);
    await batches2.sweep(clockMs, host2.paseo);
    assert.equal(host2.appendedRows.length, 0, "10s after original idle is still inside 15s grace");

    // Advance +6s (total 16s >= 15s) -> sweep settles immediately
    clockMs += 6_000;
    await batches2.sweep(clockMs, host2.paseo);
    assert.equal(host2.appendedRows.length, 1, "Recovered deferred batch must settle once grace expires");
    await batches2.dispose();
    store2.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("4. 多波次证据时序收敛：后波修复覆盖前波失败，同波并发 1 绿 1 红仍判 failed，未验证波次不掩盖失败", async () => {
  const timelines = new Map();
  const makeShellEntry = (turnId, command, exitCode, output, changedFile) => {
    const items = [];
    if (changedFile) {
      items.push({
        turnId,
        item: {
          type: "tool_call",
          name: "edit",
          status: "completed",
          detail: { type: "edit", filePath: changedFile },
        },
      });
    }
    if (command) {
      items.push({
        turnId,
        item: {
          type: "tool_call",
          name: "shell",
          status: exitCode === 0 ? "completed" : "failed",
          detail: { type: "shell", command, exitCode, output },
        },
      });
    }
    items.push({
      turnId,
      item: { type: "assistant_message", text: `完成 ${turnId}` },
    });
    return items;
  };

  // Case A: Wave 1 has 1 failed + 1 passed; Wave 2 fixes and passes -> merged card & acceptance summary converge to "passed"
  {
    const store = new MatterBoardStore({ persist: false });
    const batches = new CompletionBatches(store, { persist: false });
    try {
      const root = makeAgent("l0-ev-a", {
        status: "running",
        activeTurn: { turnId: "pt-a", startedAt: "2026-12-29T05:00:00.000Z" },
      });
      const w1Fail = makeAgent("w1-fail", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_ev_a" },
      });
      const w1Pass = makeAgent("w1-pass", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_ev_a" },
      });
      const w2Fix = makeAgent("w2-fix", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_ev_a" },
      });
      for (const worker of [w1Fail, w1Pass, w2Fix]) {
        store.linkAgentToMatter(worker.id, "mtr_ev_a", "ws-main", { leadAgentId: null });
      }
      timelines.set(
        w1Fail.id,
        makeShellEntry("t-1f", "npm test", 1, "8 passed, 2 failed", "server/a.ts"),
      );
      timelines.set(
        w1Pass.id,
        makeShellEntry("t-1p", "npm run typecheck", 0, "typecheck ok", "server/b.ts"),
      );
      timelines.set(
        w2Fix.id,
        makeShellEntry("t-2f", "npm test", 0, "# tests 12\n# pass 12\n# fail 0", "server/a.ts"),
      );

      const { paseo, agents, appendedRows } = createMockPaseo([root, w1Fail, w1Pass], {
        onRefetch: async (agentId) => ({
          entries: timelines.get(agentId) ?? [],
          hasOlder: false,
          startCursor: null,
        }),
      });

      // Wave 1 concurrent pair (same wave)
      w1Fail.status = "running";
      w1Pass.status = "running";
      store.recordTurnBefore(w1Fail.id, "ws-main", "t-1f");
      batches.start(w1Fail, paseo);
      store.recordTurnBefore(w1Pass.id, "ws-main", "t-1p");
      batches.start(w1Pass, paseo);

      w1Fail.status = "idle";
      store.recordTurnAfter(w1Fail.id, "ws-main", { kind: "completed" }, "t-1f");
      store.getRuntime(w1Fail.id).turnEndedAt = "2026-12-29T05:00:10.000Z";
      await batches.finish(w1Fail, paseo, { kind: "completed" });

      w1Pass.status = "idle";
      store.recordTurnAfter(w1Pass.id, "ws-main", { kind: "completed" }, "t-1p");
      store.getRuntime(w1Pass.id).turnEndedAt = "2026-12-29T05:00:11.000Z";
      await batches.finish(w1Pass, paseo, { kind: "completed" });
      assert.equal(appendedRows.length, 0);

      // Wave 2 fix worker (even with identical timestamp tie to verify wave-order monotonicity)
      agents.set(w2Fix.id, w2Fix);
      await runWorkerTurn(store, batches, paseo, w2Fix, "t-2f", {
        startedAt: "2026-12-29T05:00:11.000Z",
        finishedAt: "2026-12-29T05:00:11.000Z",
      });
      assert.equal(appendedRows.length, 0);

      store.upsertMatter("mtr_ev_a", {
        workspaceId: "ws-main",
        matterId: "mtr_ev_a",
        reportedStatus: "review",
      });
      await batches.onMatterStatusChanged("mtr_ev_a", "review", paseo);
      assert.equal(appendedRows.length, 1);
      const evidence = appendedRows[0].row.data.evidence;
      assert.equal(evidence.verificationStatus, "passed");
      assert.equal(evidence.testSummary, "12/12 passed");
      assert.deepEqual(evidence.changedFiles, ["server/a.ts", "server/b.ts"]);
      assert.equal(appendedRows[0].row.data.outcome, "completed");

      // Also verify store DeliveryResults for board acceptance summary converge when Wave 2 has later timestamp
      const results = store.getResultsForMatter("mtr_ev_a");
      assert.equal(results.length, 3);
      assert.notEqual(
        results.find((item) => item.agentId === w2Fix.id)?.batchId,
        results.find((item) => item.agentId === w1Fail.id)?.batchId,
      );
      const summary = buildMatterAcceptanceSummary({
        executors: [],
        batches: store.getBatchesForMatter("mtr_ev_a"),
        results: results.map((item) =>
          item.agentId === w2Fix.id
            ? { ...item, finishedAt: "2026-12-29T05:00:20.000Z" }
            : item,
        ),
        hasBlockingAttention: false,
        archived: false,
      });
      assert.equal(summary.verificationStatus, "passed");
    } finally {
      await batches.dispose();
      store.dispose();
    }
  }

  // Case B: Same-wave concurrent 1 pass + 1 fail MUST stay "failed"
  {
    const store = new MatterBoardStore({ persist: false });
    const batches = new CompletionBatches(store, { persist: false });
    try {
      const root = makeAgent("l0-ev-b", { status: "idle" });
      const sameFail = makeAgent("w-same-fail", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_ev_b" },
      });
      const samePass = makeAgent("w-same-pass", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_ev_b" },
      });
      timelines.set(
        sameFail.id,
        makeShellEntry("t-sf", "npm test", 1, "4 passed, 1 failed", "server/x.ts"),
      );
      timelines.set(
        samePass.id,
        makeShellEntry("t-sp", "npm test", 0, "# tests 5\n# pass 5\n# fail 0", "server/y.ts"),
      );
      const { paseo, appendedRows } = createMockPaseo([root, sameFail, samePass], {
        onRefetch: async (agentId) => ({
          entries: timelines.get(agentId) ?? [],
          hasOlder: false,
          startCursor: null,
        }),
      });

      sameFail.status = "running";
      samePass.status = "running";
      store.recordTurnBefore(sameFail.id, "ws-main", "t-sf");
      batches.start(sameFail, paseo);
      store.recordTurnBefore(samePass.id, "ws-main", "t-sp");
      batches.start(samePass, paseo);

      sameFail.status = "idle";
      store.recordTurnAfter(sameFail.id, "ws-main", { kind: "completed" }, "t-sf");
      store.getRuntime(sameFail.id).turnEndedAt = "2026-12-29T05:10:01.000Z";
      await batches.finish(sameFail, paseo, { kind: "completed" });

      samePass.status = "idle";
      store.recordTurnAfter(samePass.id, "ws-main", { kind: "completed" }, "t-sp");
      store.getRuntime(samePass.id).turnEndedAt = "2026-12-29T05:10:05.000Z";
      await batches.finish(samePass, paseo, { kind: "completed" });

      assert.equal(appendedRows.length, 1);
      assert.equal(appendedRows[0].row.data.evidence.verificationStatus, "failed");
      assert.equal(appendedRows[0].row.data.evidence.testSummary, "4/5 passed (1 failed)");
    } finally {
      await batches.dispose();
      store.dispose();
    }
  }

  // Case C: Wave 1 failed, Wave 2 unverified (docs-only) -> MUST still stay "failed"
  {
    const store = new MatterBoardStore({ persist: false });
    const batches = new CompletionBatches(store, { persist: false });
    try {
      const root = makeAgent("l0-ev-c", {
        status: "running",
        activeTurn: { turnId: "pt-c", startedAt: "2026-12-29T05:20:00.000Z" },
      });
      const w1Fail = makeAgent("w-c1-fail", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_ev_c" },
      });
      const w2Docs = makeAgent("w-c2-docs", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_ev_c" },
      });
      timelines.set(
        w1Fail.id,
        makeShellEntry("t-c1", "npm test", 1, "1 passed, 1 failed", "server/c.ts"),
      );
      timelines.set(w2Docs.id, makeShellEntry("t-c2", null, 0, "", "README.md"));
      const { paseo, agents, appendedRows } = createMockPaseo([root, w1Fail], {
        onRefetch: async (agentId) => ({
          entries: timelines.get(agentId) ?? [],
          hasOlder: false,
          startCursor: null,
        }),
      });
      await runWorkerTurn(store, batches, paseo, w1Fail, "t-c1", {
        finishedAt: "2026-12-29T05:20:10.000Z",
      });
      agents.set(w2Docs.id, w2Docs);
      await runWorkerTurn(store, batches, paseo, w2Docs, "t-c2", {
        finishedAt: "2026-12-29T05:20:20.000Z",
      });
      await batches.onParentTurnAfter(root.id, paseo);
      assert.equal(appendedRows.length, 1);
      assert.equal(appendedRows[0].row.data.evidence.verificationStatus, "failed");
      assert.deepEqual(appendedRows[0].row.data.evidence.changedFiles, ["server/c.ts", "README.md"]);
    } finally {
      await batches.dispose();
      store.dispose();
    }
  }
});

test("5. 隔离与零回归：3 层 L1 父会话不延后、无 matterId 直派不延后、不同 matterId 并发互不干扰", async () => {
  const store = new MatterBoardStore({ persist: false });
  const batches = new CompletionBatches(store, { persist: false });
  try {
    // 5A: 3-layer (parent is lead, running, matter reportedStatus="working") -> settles immediately
    const leadParent = makeAgent("l1-lead", {
      status: "running",
      activeTurn: { turnId: "lead-t1", startedAt: "2026-12-29T06:00:00.000Z" },
      labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr_3layer" },
    });
    store.upsertAgentSessionMeta(leadParent.id, {
      role: "lead",
      labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr_3layer" },
    });
    store.upsertMatter("mtr_3layer", {
      workspaceId: "ws-main",
      matterId: "mtr_3layer",
      reportedStatus: "working",
    });
    const l2Worker = makeAgent("l2-worker", {
      parentAgentId: leadParent.id,
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_3layer" },
    });
    const leadHost = createMockPaseo([leadParent, l2Worker]);
    await runWorkerTurn(store, batches, leadHost.paseo, l2Worker, "t-l2");
    assert.equal(
      leadHost.appendedRows.length,
      1,
      "3-layer L2 under running lead must preserve original immediate settlement",
    );

    // 5B: No matterId direct spawn under running L0 parent -> settles immediately
    const runningRoot = makeAgent("l0-iso", {
      status: "running",
      activeTurn: { turnId: "iso-t1", startedAt: "2026-12-29T06:05:00.000Z" },
    });
    const plainChild = makeAgent("w-plain", { parentAgentId: runningRoot.id });
    const plainHost = createMockPaseo([runningRoot, plainChild]);
    await runWorkerTurn(store, batches, plainHost.paseo, plainChild, "t-plain");
    assert.equal(
      plainHost.appendedRows.length,
      1,
      "Single-wave child without matterId must settle immediately even when parent is running",
    );

    // 5C: Two different matterIds concurrent under same running L0 parent -> isolated closure
    const mtrXWorker1 = makeAgent("w-x1", {
      parentAgentId: runningRoot.id,
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_X" },
    });
    const mtrYWorker1 = makeAgent("w-y1", {
      parentAgentId: runningRoot.id,
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_Y" },
    });
    const mtrYWorker2 = makeAgent("w-y2", {
      parentAgentId: runningRoot.id,
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_Y" },
    });
    store.upsertMatter("mtr_X", {
      workspaceId: "ws-main",
      matterId: "mtr_X",
      reportedStatus: "working",
    });
    store.upsertMatter("mtr_Y", {
      workspaceId: "ws-main",
      matterId: "mtr_Y",
      reportedStatus: "working",
    });
    const multiHost = createMockPaseo([runningRoot, mtrXWorker1, mtrYWorker1]);

    await runWorkerTurn(store, batches, multiHost.paseo, mtrXWorker1, "t-x1");
    await runWorkerTurn(store, batches, multiHost.paseo, mtrYWorker1, "t-y1");
    assert.equal(multiHost.appendedRows.length, 0, "Both matter batches defer while L0 is running");

    // Close only mtr_X -> only mtr_X settles; mtr_Y stays open and absorbs Wave 2
    store.upsertMatter("mtr_X", {
      workspaceId: "ws-main",
      matterId: "mtr_X",
      reportedStatus: "review",
    });
    await batches.onMatterStatusChanged("mtr_X", "review", multiHost.paseo);
    assert.equal(multiHost.appendedRows.length, 1);
    assert.equal(multiHost.appendedRows[0].row.data.matterId, "mtr_X");
    assert.deepEqual(
      multiHost.appendedRows[0].row.data.entries.map((entry) => entry.agentId),
      ["w-x1"],
    );

    multiHost.agents.set(mtrYWorker2.id, mtrYWorker2);
    await runWorkerTurn(store, batches, multiHost.paseo, mtrYWorker2, "t-y2");
    assert.equal(multiHost.appendedRows.length, 1, "mtr_Y Wave 2 stays deferred until mtr_Y closes");

    store.upsertMatter("mtr_Y", {
      workspaceId: "ws-main",
      matterId: "mtr_Y",
      reportedStatus: "waiting_user",
    });
    await batches.onMatterStatusChanged("mtr_Y", "waiting_user", multiHost.paseo);
    assert.equal(multiHost.appendedRows.length, 2);
    assert.equal(multiHost.appendedRows[1].row.data.matterId, "mtr_Y");
    assert.deepEqual(
      multiHost.appendedRows[1].row.data.entries.map((entry) => entry.agentId),
      ["w-y1", "w-y2"],
    );

    // 5D: Already completed/archived matter never defers even if parent is running
    const mtrArchivedWorker = makeAgent("w-arch", {
      parentAgentId: runningRoot.id,
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_arch" },
    });
    store.upsertMatter("mtr_arch", {
      workspaceId: "ws-main",
      matterId: "mtr_arch",
      completedAt: "2026-12-29T06:00:00.000Z",
    });
    const archHost = createMockPaseo([runningRoot, mtrArchivedWorker]);
    await runWorkerTurn(store, batches, archHost.paseo, mtrArchivedWorker, "t-arch");
    assert.equal(
      archHost.appendedRows.length,
      1,
      "Matter with completedAt set must seal immediately without deferral",
    );

    // 5E: Multi-wave merged batch with Wave 1 failed worker + Wave 2 healthy replacement allows matter_update(clearAttention: true, status: "review") and seals 1 card
    const clearStore = new MatterBoardStore({ persist: false });
    const clearBatches = new CompletionBatches(clearStore, { persist: false });
    try {
      const clearRoot = makeAgent("l0-clear", {
        status: "running",
        activeTurn: { turnId: "pt-clear", startedAt: "2026-12-29T07:00:00.000Z" },
      });
      const w1Failed = makeAgent("w-clear-1", {
        parentAgentId: clearRoot.id,
        createdAt: "2026-12-29T07:00:01.000Z",
        updatedAt: "2026-12-29T07:00:05.000Z",
        status: "error",
        attentionReason: "error",
        attentionTimestamp: "2026-12-29T07:00:05.000Z",
        lastError: "Wave 1 boom",
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_clear" },
      });
      const w2Replacement = makeAgent("w-clear-2", {
        parentAgentId: clearRoot.id,
        createdAt: "2026-12-29T07:00:10.000Z",
        updatedAt: "2026-12-29T07:00:20.000Z",
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_clear" },
      });
      clearStore.linkAgentToMatter(w1Failed.id, "mtr_clear", "ws-main", { leadAgentId: null });
      clearStore.linkAgentToMatter(w2Replacement.id, "mtr_clear", "ws-main", { leadAgentId: null });
      clearStore.upsertMatter("mtr_clear", {
        workspaceId: "ws-main",
        matterId: "mtr_clear",
        reportedStatus: "working",
      });
      const clearHost = createMockPaseo([clearRoot, w1Failed]);
      await runWorkerTurn(clearStore, clearBatches, clearHost.paseo, w1Failed, "t-cl-1", {
        startedAt: "2026-12-29T07:00:01.000Z",
        finishedAt: "2026-12-29T07:00:05.000Z",
        outcome: { kind: "failed", error: { message: "Wave 1 boom" } },
      });
      w1Failed.status = "error";
      w1Failed.attentionReason = "error";
      clearStore.getRuntime(w1Failed.id).lastErrorAt = "2026-12-29T07:00:05.000Z";

      clearHost.agents.set(w2Replacement.id, w2Replacement);
      await runWorkerTurn(clearStore, clearBatches, clearHost.paseo, w2Replacement, "t-cl-2", {
        startedAt: "2026-12-29T07:00:10.000Z",
        finishedAt: "2026-12-29T07:00:20.000Z",
      });
      assert.equal(clearHost.appendedRows.length, 0);

      const [clearTool] = createMatterAgentTools({
        store: clearStore,
        notifyWorkspaceChanged: () => {},
        onMatterStatusChanged: async (matterId, status, api) => {
          await clearBatches.onMatterStatusChanged(matterId, status, api);
        },
      });
      const clearResult = await clearTool.execute(
        {
          matterId: "mtr_clear",
          clearAttention: true,
          status: "review",
          summary: "Wave 2 已修复并交付",
        },
        { agent: clearRoot, paseo: clearHost.paseo },
      );
      assert.equal(clearResult.structuredContent?.cleared, true);
      assert.equal(clearHost.appendedRows.length, 1);
      assert.deepEqual(
        clearHost.appendedRows[0].row.data.entries.map((entry) => entry.agentId),
        ["w-clear-1", "w-clear-2"],
      );
    } finally {
      await clearBatches.dispose();
      clearStore.dispose();
    }
  } finally {
    await batches.dispose();
    store.dispose();
  }
});

test("6. [P0] 2 层多波合批后波健康 worker（运行中与已完成）正确 supersede 前波报错，同波 1 错 1 对仍保持 hasLiveError=true", async () => {
  // Part A & B: Wave 1 failed -> Wave 2 running & completed -> supersedes Wave 1 error
  {
    const store = new MatterBoardStore({ persist: false });
    const batches = new CompletionBatches(store, { persist: false, multiwaveGraceMs: 15_000 });
    try {
      const root = makeAgent("l0-p0", {
        title: "L0",
        status: "running",
        activeTurn: { turnId: "pt-p0", startedAt: "2026-12-29T08:00:00.000Z" },
      });
      const w1Failed = makeAgent("w-p0-1", {
        parentAgentId: root.id,
        title: "Wave1 失败",
        createdAt: "2026-12-29T08:00:01.000Z",
        updatedAt: "2026-12-29T08:00:05.000Z",
        status: "error",
        attentionReason: "error",
        attentionTimestamp: "2026-12-29T08:00:05.000Z",
        lastError: "Wave 1 crashed",
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p0" },
      });
      const w2Healthy = makeAgent("w-p0-2", {
        parentAgentId: root.id,
        title: "Wave2 接力修复",
        createdAt: "2026-12-29T08:00:10.000Z",
        updatedAt: "2026-12-29T08:00:10.000Z",
        status: "running",
        activeTurn: { turnId: "t-p0-2", startedAt: "2026-12-29T08:00:10.000Z" },
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p0" },
      });

      store.linkAgentToMatter(w1Failed.id, "mtr_p0", "ws-main", { leadAgentId: null });
      store.linkAgentToMatter(w2Healthy.id, "mtr_p0", "ws-main", { leadAgentId: null });

      const { paseo, agents } = createMockPaseo([root, w1Failed]);
      await runWorkerTurn(store, batches, paseo, w1Failed, "t-p0-1", {
        startedAt: "2026-12-29T08:00:01.000Z",
        finishedAt: "2026-12-29T08:00:05.000Z",
        outcome: { kind: "failed", error: { message: "Wave 1 crashed" } },
      });
      w1Failed.status = "error";
      w1Failed.attentionReason = "error";
      w1Failed.attentionTimestamp = "2026-12-29T08:00:05.000Z";
      w1Failed.lastError = "Wave 1 crashed";
      store.getRuntime(w1Failed.id).lastErrorAt = "2026-12-29T08:00:05.000Z";

      // Wave 2 starts (running, no DeliveryResult yet, shares batchId with Wave 1, waveIndex === 2)
      agents.set(w2Healthy.id, w2Healthy);
      store.recordTurnBefore(w2Healthy.id, "ws-main", "t-p0-2");
      store.getRuntime(w2Healthy.id).turnStartedAt = "2026-12-29T08:00:10.000Z";
      batches.start(w2Healthy, paseo);
      const sharedBatchId = store.getRuntime(w1Failed.id)?.batchId;
      assert.ok(sharedBatchId);
      assert.equal(store.getRuntime(w2Healthy.id)?.batchId, sharedBatchId);
      assert.equal(store.getExecutionBatch(sharedBatchId)?.waveIndex, 2);

      // State 1: Wave 2 running -> Wave 1 error must already be superseded
      const snapWhileRunning = buildWorkspaceBoardSnapshot({
        workspaceId: "ws-main",
        agents: [root, w1Failed, w2Healthy],
        store,
      });
      const cardRunning = snapWhileRunning.matters.find((item) => item.matterId === "mtr_p0");
      assert.ok(cardRunning);
      assert.equal(cardRunning.hasLiveError, false, "Wave 2 running must supersede Wave 1 error");
      assert.equal(
        cardRunning.attentions.some((item) => item.source === "error" || item.source === "subagent_error"),
        false,
      );
      assert.equal(
        cardRunning.executors?.find((exec) => exec.agentId === w1Failed.id)?.errorSuperseded,
        true,
      );

      // State 2: Wave 2 completes -> Wave 1 error stays superseded, hasLiveError=false, resolveFromBoard=true
      w2Healthy.status = "idle";
      w2Healthy.activeTurn = null;
      w2Healthy.updatedAt = "2026-12-29T08:00:20.000Z";
      store.recordTurnAfter(w2Healthy.id, "ws-main", { kind: "completed" }, "t-p0-2");
      store.getRuntime(w2Healthy.id).turnEndedAt = "2026-12-29T08:00:20.000Z";
      await batches.finish(w2Healthy, paseo, { kind: "completed" });

      const snapCompleted = buildWorkspaceBoardSnapshot({
        workspaceId: "ws-main",
        agents: [root, w1Failed, w2Healthy],
        store,
      });
      const cardDone = snapCompleted.matters.find((item) => item.matterId === "mtr_p0");
      assert.ok(cardDone);
      assert.equal(cardDone.hasLiveError, false, "Wave 2 completed must keep Wave 1 error superseded");
      assert.notEqual(cardDone.agentStatus, "error");
      assert.equal(
        cardDone.executors?.find((exec) => exec.agentId === w1Failed.id)?.errorSuperseded,
        true,
      );
      assert.equal(
        store.resolveFromBoard(cardDone, "complete", store.resolutionToken(cardDone)),
        true,
        "Board resolution (canResolveFromBoard) must succeed once Wave 2 replaces Wave 1 failure",
      );
    } finally {
      await batches.dispose();
      store.dispose();
    }
  }

  // Control group: Same-wave Wave 1 concurrent 1 fail + 1 pass MUST keep hasLiveError=true
  {
    const store = new MatterBoardStore({ persist: false });
    const batches = new CompletionBatches(store, { persist: false });
    try {
      const root = makeAgent("l0-p0-ctrl", { status: "idle" });
      const wSameFail = makeAgent("w-same-1", {
        parentAgentId: root.id,
        createdAt: "2026-12-29T08:10:01.000Z",
        updatedAt: "2026-12-29T08:10:05.000Z",
        status: "error",
        attentionReason: "error",
        attentionTimestamp: "2026-12-29T08:10:05.000Z",
        lastError: "Same-wave error",
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p0_ctrl" },
      });
      const wSameOk = makeAgent("w-same-2", {
        parentAgentId: root.id,
        createdAt: "2026-12-29T08:10:06.000Z",
        updatedAt: "2026-12-29T08:10:10.000Z",
        status: "idle",
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p0_ctrl" },
      });
      store.linkAgentToMatter(wSameFail.id, "mtr_p0_ctrl", "ws-main", { leadAgentId: null });
      store.linkAgentToMatter(wSameOk.id, "mtr_p0_ctrl", "ws-main", { leadAgentId: null });
      const { paseo } = createMockPaseo([root, wSameFail, wSameOk]);

      // Start both concurrently in Wave 1 (waveIndex stays 1)
      store.recordTurnBefore(wSameFail.id, "ws-main", "t-ctrl-1");
      batches.start(wSameFail, paseo);
      store.recordTurnBefore(wSameOk.id, "ws-main", "t-ctrl-2");
      batches.start(wSameOk, paseo);

      store.recordTurnAfter(
        wSameFail.id,
        "ws-main",
        { kind: "failed", error: { message: "Same-wave error" } },
        "t-ctrl-1",
      );
      store.getRuntime(wSameFail.id).turnEndedAt = "2026-12-29T08:10:05.000Z";
      store.getRuntime(wSameFail.id).lastErrorAt = "2026-12-29T08:10:05.000Z";
      await batches.finish(wSameFail, paseo, { kind: "failed", error: { message: "Same-wave error" } });

      store.recordTurnAfter(wSameOk.id, "ws-main", { kind: "completed" }, "t-ctrl-2");
      store.getRuntime(wSameOk.id).turnEndedAt = "2026-12-29T08:10:10.000Z";
      await batches.finish(wSameOk, paseo, { kind: "completed" });

      const snapCtrl = buildWorkspaceBoardSnapshot({
        workspaceId: "ws-main",
        agents: [root, wSameFail, wSameOk],
        store,
      });
      const ctrlCard = snapCtrl.matters.find((item) => item.matterId === "mtr_p0_ctrl");
      assert.ok(ctrlCard);
      assert.equal(ctrlCard.hasLiveError, true, "Same-wave concurrent failure must NEVER be superseded");
      assert.equal(
        store.resolveFromBoard(ctrlCard, "complete", store.resolutionToken(ctrlCard)),
        false,
      );
    } finally {
      await batches.dispose();
      store.dispose();
    }
  }
});

test("7. [P2-1/P2-2/P2-3/P2-4] 多波 batchOutcome 收口与 onBatchSettled、preparing 期间父结束承接、resolveMatter(complete) 即时冲刷、findMatchingBatchResult 兼容 :wN", async () => {
  // P2-1: Multi-wave Wave 1 fail -> Wave 2 pass => batchOutcome="completed" & onBatchSettled fires; single-wave stays "failed"
  {
    const store = new MatterBoardStore({ persist: false });
    const settledEvents = [];
    const batches = new CompletionBatches(store, {
      persist: false,
      onBatchSettled: (event) => {
        settledEvents.push(event);
      },
    });
    try {
      const root = makeAgent("l0-p21", {
        status: "running",
        activeTurn: { turnId: "pt-p21", startedAt: "2026-12-29T09:00:00.000Z" },
      });
      const w1 = makeAgent("w-p21-1", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p21" },
      });
      const w2 = makeAgent("w-p21-2", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p21" },
      });
      const { paseo, agents, appendedRows } = createMockPaseo([root, w1]);

      await runWorkerTurn(store, batches, paseo, w1, "t-p21-1", {
        startedAt: "2026-12-29T09:00:01.000Z",
        finishedAt: "2026-12-29T09:00:05.000Z",
        outcome: { kind: "failed", error: { message: "Wave 1 failure" } },
      });
      agents.set(w2.id, w2);
      await runWorkerTurn(store, batches, paseo, w2, "t-p21-2", {
        startedAt: "2026-12-29T09:00:10.000Z",
        finishedAt: "2026-12-29T09:00:15.000Z",
        outcome: { kind: "completed" },
      });
      await batches.onParentTurnAfter(root.id, paseo);

      assert.equal(appendedRows.length, 1);
      assert.equal(appendedRows[0].row.data.outcome, "completed");
      assert.equal(settledEvents.length, 1);
      assert.equal(settledEvents[0].outcome, "completed");

      // Single-wave control: 1 fail + 1 pass in wave 1 stays "failed"
      const singleRoot = makeAgent("l0-p21-single", { status: "idle" });
      const s1 = makeAgent("w-s-1", {
        parentAgentId: singleRoot.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p21_s" },
      });
      const s2 = makeAgent("w-s-2", {
        parentAgentId: singleRoot.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p21_s" },
      });
      const singleHost = createMockPaseo([singleRoot, s1, s2]);
      store.recordTurnBefore(s1.id, "ws-main", "t-s1");
      batches.start(s1, singleHost.paseo);
      store.recordTurnBefore(s2.id, "ws-main", "t-s2");
      batches.start(s2, singleHost.paseo);
      store.recordTurnAfter(s1.id, "ws-main", { kind: "failed", error: { message: "s1 fail" } }, "t-s1");
      await batches.finish(s1, singleHost.paseo, { kind: "failed", error: { message: "s1 fail" } });
      store.recordTurnAfter(s2.id, "ws-main", { kind: "completed" }, "t-s2");
      await batches.finish(s2, singleHost.paseo, { kind: "completed" });

      assert.equal(singleHost.appendedRows.length, 1);
      assert.equal(singleHost.appendedRows[0].row.data.outcome, "failed");
      assert.equal(settledEvents.length, 2);
      assert.equal(settledEvents[1].outcome, "failed");
    } finally {
      await batches.dispose();
      store.dispose();
    }
  }

  // P2-2: Parent turn ends while Wave 2 worker is in `preparing` (awaiting timeline refetch) -> settles immediately upon finish()
  {
    const store = new MatterBoardStore({ persist: false });
    const batches = new CompletionBatches(store, {
      persist: false,
      multiwaveGraceMs: 60_000,
    });
    try {
      const root = makeAgent("l0-p22", {
        status: "running",
        activeTurn: { turnId: "pt-p22", startedAt: "2026-12-29T09:10:00.000Z" },
      });
      const w1 = makeAgent("w-p22-1", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p22" },
      });
      const w2 = makeAgent("w-p22-2", {
        parentAgentId: root.id,
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p22" },
      });
      store.upsertMatter("mtr_p22", {
        workspaceId: "ws-main",
        matterId: "mtr_p22",
        reportedStatus: "working",
      });

      let releaseW2Refetch;
      let w2RefetchEntered;
      const w2RefetchEnteredPromise = new Promise((resolve) => {
        w2RefetchEntered = resolve;
      });
      const w2RefetchGate = new Promise((resolve) => {
        releaseW2Refetch = resolve;
      });

      const { paseo, agents, appendedRows } = createMockPaseo([root, w1], {
        onRefetch: async (agentId) => {
          if (agentId === w2.id) {
            w2RefetchEntered();
            await w2RefetchGate;
          }
          return { entries: [], hasOlder: false, startCursor: null };
        },
      });

      // Wave 1 completes while parent is running
      await runWorkerTurn(store, batches, paseo, w1, "t-p22-1", {
        startedAt: "2026-12-29T09:10:01.000Z",
        finishedAt: "2026-12-29T09:10:05.000Z",
      });
      assert.equal(appendedRows.length, 0);

      // Wave 2 starts and enters finish() -> blocks inside preparing timeline refetch
      agents.set(w2.id, w2);
      w2.status = "running";
      store.recordTurnBefore(w2.id, "ws-main", "t-p22-2");
      batches.start(w2, paseo);
      w2.status = "idle";
      store.recordTurnAfter(w2.id, "ws-main", { kind: "completed" }, "t-p22-2");
      const finishPromise = batches.finish(w2, paseo, { kind: "completed" });
      await w2RefetchEnteredPromise;

      // Parent finishes turn while w2 is still in preparing
      root.status = "idle";
      root.activeTurn = null;
      await batches.onParentTurnAfter(root.id, paseo);
      assert.equal(appendedRows.length, 0, "Must not settle before preparing finishes");

      // Release w2 timeline refetch -> settles immediately without waiting 60s multiwaveGraceMs
      releaseW2Refetch();
      await finishPromise;
      assert.equal(appendedRows.length, 1, "Must settle immediately once preparing completes");
      assert.deepEqual(
        appendedRows[0].row.data.entries.map((entry) => entry.agentId),
        ["w-p22-1", "w-p22-2"],
      );
    } finally {
      await batches.dispose();
      store.dispose();
    }
  }

  // P2-3: resolveMatter(complete) via boardCompleteMatterRpc immediately flushes deferred batch
  {
    const store = new MatterBoardStore({ persist: false });
    const { server, rpcs, fireHook } = createMockServer();
    const dispose = registerMatterBoardServer(server, store);
    try {
      const root = makeAgent("l0-p23", {
        title: "L0",
        status: "running",
        activeTurn: { turnId: "pt-p23", startedAt: "2026-12-29T09:20:00.000Z" },
      });
      const w1 = makeAgent("w-p23-1", {
        parentAgentId: root.id,
        status: "running",
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p23" },
      });
      const w2 = makeAgent("w-p23-2", {
        parentAgentId: root.id,
        status: "running",
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p23" },
      });
      store.linkAgentToMatter(w1.id, "mtr_p23", "ws-main", { leadAgentId: null });
      store.linkAgentToMatter(w2.id, "mtr_p23", "ws-main", { leadAgentId: null });
      const { paseo, agents, appendedRows } = createMockPaseo([root, w1]);

      await fireHook("agent.turn.before", { agent: w1, turnId: "t-p23-1" }, { paseo });
      w1.status = "idle";
      await fireHook(
        "agent.turn.after",
        { agent: w1, turnId: "t-p23-1", outcome: { kind: "completed" } },
        { paseo },
      );
      agents.set(w2.id, w2);
      await fireHook("agent.turn.before", { agent: w2, turnId: "t-p23-2" }, { paseo });
      w2.status = "idle";
      await fireHook(
        "agent.turn.after",
        { agent: w2, turnId: "t-p23-2", outcome: { kind: "completed" } },
        { paseo },
      );
      assert.equal(appendedRows.length, 0, "Deferred while L0 root is still running");

      const snapBefore = buildWorkspaceBoardSnapshot({
        workspaceId: "ws-main",
        agents: [root, w1, w2],
        store,
        readOnly: true,
      });
      const cardBefore = snapBefore.matters.find((item) => item.matterId === "mtr_p23");
      assert.ok(cardBefore);

      const completeHandler = rpcs.get(boardCompleteMatterRpc.name);
      assert.ok(completeHandler);
      const completeRes = await completeHandler(
        {
          workspaceId: "ws-main",
          agentId: cardBefore.agentId,
          matterId: "mtr_p23",
          expectedResolutionToken: store.resolutionToken(cardBefore),
        },
        { paseo },
      );
      assert.equal("issue" in completeRes, false, "boardCompleteMatterRpc should succeed");
      assert.equal(appendedRows.length, 1, "resolveMatter(complete) must immediately flush deferred batch");
      assert.deepEqual(
        appendedRows[0].row.data.entries.map((entry) => entry.agentId),
        ["w-p23-1", "w-p23-2"],
      );
    } finally {
      await dispose();
      store.dispose();
    }
  }

  // P2-4: findMatchingBatchResult matches `${batchId}:w2` when settling stuck running batch
  {
    const store = new MatterBoardStore({ persist: false });
    try {
      store.recordExecutionBatch({
        batchId: "batch-w2-stuck",
        parentAgentId: "l0-p24",
        matterId: null,
        workspaceId: "ws-main",
        waveIndex: 2,
        status: "running",
        agentIds: ["w-p24-1", "w-p24-2"],
        startedAt: "2026-12-29T09:30:00.000Z",
        endedAt: null,
        completedCount: 0,
        failedCount: 0,
        canceledCount: 0,
      });
      store.recordDeliveryResult({
        resultId: "res-p24-1",
        matterId: null,
        batchId: "batch-w2-stuck",
        agentId: "w-p24-1",
        workspaceId: "ws-main",
        title: "Wave 1",
        provider: "codex",
        model: null,
        outcome: "completed",
        headline: "W1 ok",
        excerpt: "W1 ok",
        durationMs: 1000,
        finishedAt: "2026-12-29T09:30:10.000Z",
      });
      store.recordDeliveryResult({
        resultId: "res-p24-2",
        matterId: null,
        batchId: "batch-w2-stuck:w2",
        agentId: "w-p24-2",
        workspaceId: "ws-main",
        title: "Wave 2",
        provider: "codex",
        model: null,
        outcome: "completed",
        headline: "W2 ok",
        excerpt: "W2 ok",
        durationMs: 2000,
        finishedAt: "2026-12-29T09:30:25.000Z",
      });

      store.reconcileObservedAgents([
        makeAgent("w-p24-1", { status: "idle", updatedAt: "2026-12-29T09:30:10.000Z" }),
        makeAgent("w-p24-2", { status: "idle", updatedAt: "2026-12-29T09:30:25.000Z" }),
      ]);

      const settled = store.getExecutionBatch("batch-w2-stuck");
      assert.equal(settled?.status, "settled");
      assert.equal(settled?.completedCount, 2);
      assert.equal(settled?.endedAt, "2026-12-29T09:30:25.000Z");
    } finally {
      store.dispose();
    }
  }
});

test("8. [回归] buildWorkspaceBoardSnapshot 的 batchMembers 与 subagents 统一按派发时间 createdAt 升序排列，后派运行中子代理不跳到顶部", () => {
  const store = new MatterBoardStore({ persist: false });
  try {
    const root = makeAgent("l0-order", {
      title: "L0",
      status: "idle",
      createdAt: "2026-12-29T08:59:00.000Z",
      updatedAt: "2026-12-29T09:05:00.000Z",
    });
    const wave1Done = makeAgent("w-order-1", {
      parentAgentId: root.id,
      title: "Wave 1 Done",
      status: "idle",
      createdAt: "2026-12-29T09:00:00.000Z",
      updatedAt: "2026-12-29T09:01:00.000Z",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_order" },
    });
    const wave2Perm = makeAgent("w-order-2", {
      parentAgentId: root.id,
      title: "Wave 2 Pending",
      status: "idle",
      pendingPermissions: [{ id: "perm-1", name: "Bash" }],
      createdAt: "2026-12-29T09:02:00.000Z",
      updatedAt: "2026-12-29T09:02:30.000Z",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_order" },
    });
    const wave3RunningB = makeAgent("w-order-3b", {
      parentAgentId: root.id,
      title: "Wave 3 Running B",
      status: "running",
      createdAt: "2026-12-29T09:05:00.000Z",
      updatedAt: "2026-12-29T09:05:10.000Z",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_order" },
    });
    const wave3RunningA = makeAgent("w-order-3a", {
      parentAgentId: root.id,
      title: "Wave 3 Running A",
      status: "running",
      createdAt: "2026-12-29T09:05:00.000Z",
      updatedAt: "2026-12-29T09:05:20.000Z",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_order" },
    });

    for (const worker of [wave3RunningB, wave3RunningA, wave2Perm, wave1Done]) {
      store.linkAgentToMatter(worker.id, "mtr_order", "ws-main", { leadAgentId: null });
    }
    store.upsertMatter("mtr_order", {
      workspaceId: "ws-main",
      matterId: "mtr_order",
      title: "多波次派发顺序回归",
      reportedStatus: "working",
    });

    // 故意以倒序/打乱顺序传入 agents，验证输出严格按 createdAt 升序（同时间戳按 agentId 升序）
    const snapshot = buildWorkspaceBoardSnapshot({
      workspaceId: "ws-main",
      focusedAgentId: root.id,
      agents: [root, wave3RunningB, wave2Perm, wave3RunningA, wave1Done],
      store,
      updatedAt: "2026-12-29T09:05:30.000Z",
    });

    const card = snapshot.matters.find((item) => item.matterId === "mtr_order");
    assert.ok(card);
    assert.deepEqual(
      card.batchMembers.map((member) => member.agentId),
      ["w-order-1", "w-order-2", "w-order-3a", "w-order-3b"],
      "batchMembers 必须按 createdAt 升序排列，不得因后派子代理运行中而跳到顶部",
    );
    assert.deepEqual(
      card.subagents.map((member) => member.agentId),
      ["w-order-2", "w-order-3a", "w-order-3b"],
      "subagents 同样必须按 createdAt 升序排列且同时间戳按 agentId 稳定排序",
    );
  } finally {
    store.dispose();
  }
});

test("9. [回归] server.paseo 隔离短命 caller-scoped context.paseo 且对账失败触发指数退避不陷入 10ms 死循环", async () => {
  const root = makeAgent("l0-scoped", {
    title: "L0 Scoped",
    status: "idle",
  });
  const worker = makeAgent("w-scoped-1", {
    parentAgentId: root.id,
    status: "running",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_scoped" },
  });
  const { paseo: longLivedPaseo, appendedRows } = createMockPaseo([root, worker]);

  function createCallerScopedPaseo() {
    let closed = false;
    const ensureOpen = () => {
      if (closed) {
        throw new Error(
          "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.",
        );
      }
    };
    return {
      paseo: {
        agents: {
          list: async (opts) => {
            ensureOpen();
            return longLivedPaseo.agents.list(opts);
          },
          ref: (id) => ({
            refresh: async () => {
              ensureOpen();
              return longLivedPaseo.agents.ref(id).refresh();
            },
            timeline: {
              refetch: async (opts) => {
                ensureOpen();
                return longLivedPaseo.agents.ref(id).timeline.refetch(opts);
              },
              append: async (row) => {
                ensureOpen();
                return longLivedPaseo.agents.ref(id).timeline.append(row);
              },
            },
          }),
        },
      },
      close() {
        closed = true;
      },
    };
  }

  const store = new MatterBoardStore({ persist: false });
  const { server, fireHook } = createMockServer();
  server.paseo = longLivedPaseo;
  const dispose = registerMatterBoardServer(server, store, {
    activeReconcileIntervalMs: 30,
    fullReconcileIntervalMs: 30,
  });
  try {
    store.linkAgentToMatter(worker.id, "mtr_scoped", "ws-main", { leadAgentId: null });
    store.upsertMatter("mtr_scoped", {
      workspaceId: "ws-main",
      matterId: "mtr_scoped",
      reportedStatus: "working",
    });

    const scope1 = createCallerScopedPaseo();
    await fireHook("agent.turn.before", { agent: worker, turnId: "t-sc-1" }, { paseo: scope1.paseo });
    scope1.close();

    worker.status = "idle";
    const scope2 = createCallerScopedPaseo();
    await fireHook(
      "agent.turn.after",
      { agent: worker, turnId: "t-sc-1", outcome: { kind: "completed" } },
      { paseo: scope2.paseo },
    );
    scope2.close();

    // 模拟父会话空闲回合结束触发延后合批结算，且该 hook 的 context.paseo 返回后立即关闭
    const scope3 = createCallerScopedPaseo();
    await fireHook(
      "agent.turn.after",
      { agent: root, turnId: "t-root-1", outcome: { kind: "completed" } },
      { paseo: scope3.paseo },
    );
    scope3.close();

    assert.equal(appendedRows.length, 1, "应通过长生命周期 server.paseo 正常落卡而非受短命 context.paseo 污染");
    assert.equal(appendedRows[0].targetAgentId, root.id);
  } finally {
    await dispose();
    store.dispose();
  }

  // Part B: 对账失败时触发指数退避（不得每 10ms 死循环刷错）
  const store2 = new MatterBoardStore({ persist: false });
  const { server: server2, rpcs: rpcs2 } = createMockServer();
  let failCalls = 0;
  const failingPaseo = {
    agents: {
      list: async () => {
        failCalls += 1;
        throw new Error("simulated transient daemon failure");
      },
      ref: () => ({
        refresh: async () => {
          throw new Error("simulated transient daemon failure");
        },
        timeline: {
          refetch: async () => ({ entries: [] }),
          append: async () => {},
        },
      }),
    },
  };
  server2.paseo = failingPaseo;
  let fakeNow = 1_000_000;
  const dispose2 = registerMatterBoardServer(server2, store2, {
    now: () => fakeNow,
    activeReconcileIntervalMs: 10,
    fullReconcileIntervalMs: 10,
  });
  const origError = console.error;
  let reconcileErrorCount = 0;
  console.error = (...args) => {
    if (String(args[0] ?? "").includes("adaptive reconcile failed")) {
      reconcileErrorCount += 1;
      return;
    }
    origError(...args);
  };
  try {
    const subHandler = rpcs2.get("matter.board.subscribe");
    assert.ok(subHandler);
    const controller = new AbortController();
    const cleanup = await subHandler(
      { workspaceId: "ws-main" },
      { paseo: failingPaseo, push: async () => {}, signal: controller.signal },
    );
    fakeNow += 100;
    // 等待 120ms：若无指数退避会以 10ms 周期刷错 ~10 次；有 1s 退避时最多触发 1 次
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(
      reconcileErrorCount >= 1 && reconcileErrorCount <= 1,
      `对账失败必须退避，120ms 内应触发 1 次并退避（实际 ${reconcileErrorCount} 次）`,
    );
    assert.ok(
      failCalls >= 1 && failCalls <= 3,
      `应触发失败且不应高频轮询（实际 list 调用 ${failCalls} 次）`,
    );
    controller.abort();
    if (typeof cleanup === "function") cleanup();
  } finally {
    console.error = origError;
    await dispose2();
    store2.dispose();
  }
});

test("10. [CR-Server P1] LiveActivityStreamTracker: keepStreams=false 绝不覆写活跃流 paseo，且 hydrateStream 同步抛错不产生未捕获 rejection", async () => {
  const tracker = new LiveActivityStreamTracker();
  let longLivedRefetchCalls = 0;
  let shortLivedRefCalls = 0;
  let shouldThrowOnRef = false;

  const longLivedPaseo = {
    agents: {
      ref(agentId) {
        if (shouldThrowOnRef) {
          throw new Error(`Disposed handle for ${agentId}`);
        }
        return {
          timeline: {
            subscribe() {
              return () => {};
            },
            async refetch() {
              longLivedRefetchCalls += 1;
              return {
                entries: [
                  {
                    turnId: "turn-2",
                    item: { type: "tool_call", name: "bash", input: { command: "npm test" } },
                  },
                ],
              };
            },
          },
        };
      },
    },
  };

  const shortLivedPaseo = {
    agents: {
      ref() {
        shortLivedRefCalls += 1;
        throw new Error("Caller-scoped context.paseo cannot be used after handler returned");
      },
    },
  };

  const runningAgent = makeAgent("w-stream-1", {
    status: "running",
    activeTurn: { turnId: "turn-1" },
  });

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // 1. 订阅路径建立长连接流
    await tracker.collectForRunningAgents(longLivedPaseo, "ws-main", [runningAgent], undefined, {
      keepStreams: true,
      pruneStreams: true,
    });
    assert.equal(tracker.getActiveStreamCount(), 1);
    assert.equal(longLivedRefetchCalls, 1);

    // 2. 短命 RPC（keepStreams: false）绝不可覆写已有流的 existing.paseo
    await tracker.collectForRunningAgents(shortLivedPaseo, "ws-main", [runningAgent], undefined, {
      keepStreams: false,
      pruneStreams: false,
    });
    assert.equal(shortLivedRefCalls, 0);

    // 3. 切换 turnId 触发重新 hydrate：必须仍使用 longLivedPaseo，而非 shortLivedPaseo
    runningAgent.activeTurn = { turnId: "turn-2" };
    const activities = await tracker.collectForRunningAgents(
      shortLivedPaseo,
      "ws-main",
      [runningAgent],
      undefined,
      { keepStreams: false, pruneStreams: false },
    );
    assert.equal(shortLivedRefCalls, 0, "keepStreams=false 不得覆写或调用短命 paseo");
    assert.equal(longLivedRefetchCalls, 2, "重新 hydrate 必须沿用长命 paseo");
    assert.equal(activities.get("w-stream-1")?.text, "运行 npm test");

    // 4. 长命句柄失效在 hydrateStream 同步抛错时，必须被 try 块吞掉而不产生 UnhandledPromiseRejection
    shouldThrowOnRef = true;
    runningAgent.activeTurn = { turnId: "turn-3" };
    await tracker.collectForRunningAgents(longLivedPaseo, "ws-main", [runningAgent], undefined, {
      keepStreams: true,
      pruneStreams: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(unhandled.length, 0, "hydrateStream 抛错不得触发 UnhandledPromiseRejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    tracker.dispose();
  }
});

test("11. [第一层自动唤醒] L0/L1 提示词与 matter_spawn_agent 描述/返回值均强制要求立即调用 subscribe_agent", async () => {
  const l0Guidance = buildSmartDispatchGuidance({ role: "normal", agentId: "l0" });
  const l1Guidance = buildLeadParallelGuidance({ role: "lead", agentId: "l1" });
  assert.match(l0Guidance, /派发后必立即调 `subscribe_agent\(\{ agentId \}\)` 建立完工唤醒/);
  assert.match(l1Guidance, /派发后必立即调 `subscribe_agent\(\{ agentId \}\)` 建立完工唤醒/);

  const store = new MatterBoardStore({ persist: false });
  const caller = makeAgent("l0-caller", {
    provider: "codex",
    model: "gpt-5",
    cwd: "/repo/ws-main",
    currentModeId: "full-access",
    availableModes: [{ id: "full-access", label: "Full Access", isUnattended: true }],
  });
  const { paseo } = createMockPaseo([caller]);
  paseo.workspaces = {
    ref() {
      return {
        agents: {
          async create() {
            return { id: "child-sub-1" };
          },
        },
      };
    },
  };
  paseo.providers = {
    async listModes() {
      return { provider: "codex", modes: caller.availableModes };
    },
    async listModels() {
      return {
        provider: "codex",
        models: [{ provider: "codex", id: "gpt-5", isDefault: true, isSelectable: true }],
      };
    },
  };
  try {
    const tools = createMatterAgentTools({
      store,
      notifyWorkspaceChanged() {},
      getOrchestrationSettings: () => ({
        enableOrchestration: true,
        maxL1Concurrency: 0,
        maxL2Concurrency: 0,
      }),
    });
    const spawnTool = tools.find((tool) => tool.name === "matter_spawn_agent");
    assert.ok(spawnTool);
    assert.match(spawnTool.description, /subscribe_agent/);

    const result = await spawnTool.execute(
      { title: "核查模块", prompt: "请核查模块", role: "worker" },
      { agent: caller, paseo },
    );
    assert.equal(result.isError, undefined);
    assert.match(
      result.text,
      /下一步必须立即调用 `subscribe_agent\(\{ agentId: "child-sub-1" \}\)` 建立完工自动唤醒/,
    );
    assert.doesNotMatch(result.text, /顺手调用/);
  } finally {
    store.dispose();
  }
});

test("12. [第二层自动唤醒兜底] 漏调 subscribe_agent 且父会话空闲时精准唤醒 1 次；已唤醒/运行中/关闭/归档/仍有子代理/dispose 均 0 重复唤醒", async () => {
  async function waitMs(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Case A: 漏调 subscribe_agent、父会话空闲 -> 宽限期后精确发送 1 次 queue 唤醒消息（使用长命 server.paseo）
  {
    const root = makeAgent("l0-wake-idle", { title: "L0 主控", status: "idle" });
    const worker = makeAgent("w-wake-1", {
      title: "子任务 A",
      parentAgentId: root.id,
      status: "running",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_wake_idle" },
    });
    const { paseo: longLivedPaseo, appendedRows, sentMessages } = createMockPaseo([root, worker]);
    const store = new MatterBoardStore({ persist: false });
    const { server, rpcs, fireHook } = createMockServer();
    server.paseo = longLivedPaseo;
    const dispose = registerMatterBoardServer(server, store, {
      parentWakeupFallbackMs: 35,
    });
    try {
      // 预热 hostCache 让 root 处于可见空闲态
      const getBoard = rpcs.get("matter.board.get");
      await getBoard({ workspaceId: "ws-main" }, { paseo: longLivedPaseo });

      // 模拟短命 hook context.paseo 返回后立即关闭，验证兜底唤醒严格走长命 server.paseo
      let closed = false;
      const shortPaseo = {
        agents: {
          list: async (opts) => {
            if (closed) throw new Error("closed context.paseo");
            return longLivedPaseo.agents.list(opts);
          },
          ref: (id) => ({
            refresh: async () => {
              if (closed) throw new Error("closed context.paseo");
              return longLivedPaseo.agents.ref(id).refresh();
            },
            send: async () => {
              throw new Error("must not use short-lived context.paseo for wakeup");
            },
            timeline: {
              refetch: async (opts) => {
                if (closed) throw new Error("closed context.paseo");
                return longLivedPaseo.agents.ref(id).timeline.refetch(opts);
              },
              append: async (row) => {
                if (closed) throw new Error("closed context.paseo");
                return longLivedPaseo.agents.ref(id).timeline.append(row);
              },
            },
          }),
        },
      };

      await fireHook("agent.turn.before", { agent: worker, turnId: "tw-1" }, { paseo: shortPaseo });
      worker.status = "idle";
      await fireHook(
        "agent.turn.after",
        { agent: worker, turnId: "tw-1", outcome: { kind: "completed" } },
        { paseo: shortPaseo },
      );
      closed = true;

      assert.equal(appendedRows.length, 1, "单波子代理完工后应立即落卡");
      await waitMs(80);
      assert.equal(sentMessages.length, 1, "漏调 subscribe_agent 且父空闲应精确唤醒 1 次");
      assert.equal(sentMessages[0].targetAgentId, root.id);
      assert.deepEqual(sentMessages[0].options, {
        sourceAgentId: worker.id,
        activeTurnBehavior: "queue",
      });
      assert.match(sentMessages[0].text, /mtr_wake_idle/);
      assert.match(sentMessages[0].text, /子任务 A/);
      assert.match(sentMessages[0].text, /subscribe_agent/);
    } finally {
      await dispose();
      store.dispose();
    }
  }

  // Case B: 已因 subscribe_agent 触发父会话 agent.turn.before（晚于 lastEntryFinishedMs）-> 0 次兜底唤醒
  {
    const root = makeAgent("l0-wake-subscribed", { title: "L0 已订阅", status: "idle" });
    const worker = makeAgent("w-wake-sub", {
      title: "子任务 Sub",
      parentAgentId: root.id,
      status: "running",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_wake_sub" },
    });
    const { paseo, sentMessages } = createMockPaseo([root, worker]);
    const store = new MatterBoardStore({ persist: false });
    const { server, rpcs, fireHook } = createMockServer();
    server.paseo = paseo;
    const dispose = registerMatterBoardServer(server, store, {
      parentWakeupFallbackMs: 40,
    });
    try {
      await rpcs.get("matter.board.get")({ workspaceId: "ws-main" }, { paseo });
      await fireHook("agent.turn.before", { agent: worker, turnId: "ts-1" }, { paseo });
      worker.status = "idle";
      await fireHook(
        "agent.turn.after",
        { agent: worker, turnId: "ts-1", outcome: { kind: "completed" } },
        { paseo },
      );
      // 在宽限期内父会话因 subscribe_agent 开启新回合（即使很快又回到 idle）
      await waitMs(5);
      root.status = "running";
      await fireHook("agent.turn.before", { agent: root, turnId: "root-sub-turn" }, { paseo });
      root.status = "idle";
      await fireHook(
        "agent.turn.after",
        { agent: root, turnId: "root-sub-turn", outcome: { kind: "completed" } },
        { paseo },
      );
      await waitMs(70);
      assert.equal(sentMessages.length, 0, "父会话已自行触发新回合时必须 0 次兜底唤醒");
    } finally {
      await dispose();
      store.dispose();
    }
  }

  // Case C: 父会话运行中 / 已关闭 / 已归档 / 仍有其他子代理运行 / dispose 提前调用 -> 全部 0 次唤醒
  const skipScenarios = [
    {
      name: "parent_running",
      parentOverrides: { status: "running", activeTurn: { turnId: "p-run" } },
      extraChild: null,
      disposeEarly: false,
    },
    {
      name: "parent_closed",
      parentOverrides: { status: "closed" },
      extraChild: null,
      disposeEarly: false,
    },
    {
      name: "parent_archived",
      parentOverrides: { archivedAt: "2026-12-29T02:00:00.000Z" },
      extraChild: null,
      disposeEarly: false,
    },
    {
      name: "other_running_child",
      parentOverrides: { status: "idle" },
      extraChild: (parentId) =>
        makeAgent("w-sibling-running", {
          parentAgentId: parentId,
          status: "running",
          labels: { [MATTER_ROLE_LABEL]: "worker" },
        }),
      disposeEarly: false,
    },
    {
      name: "disposed_early",
      parentOverrides: { status: "idle" },
      extraChild: null,
      disposeEarly: true,
    },
  ];

  for (const scenario of skipScenarios) {
    const root = makeAgent(`l0-skip-${scenario.name}`, {
      title: `L0 ${scenario.name}`,
      ...scenario.parentOverrides,
    });
    const worker = makeAgent(`w-skip-${scenario.name}`, {
      title: `Worker ${scenario.name}`,
      parentAgentId: root.id,
      status: "running",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: `mtr_skip_${scenario.name}` },
    });
    const initialAgents = [root, worker];
    const { paseo, agents, sentMessages } = createMockPaseo(initialAgents);
    const store = new MatterBoardStore({ persist: false });
    const { server, rpcs, fireHook } = createMockServer();
    server.paseo = paseo;
    const dispose = registerMatterBoardServer(server, store, {
      parentWakeupFallbackMs: 40,
    });
    try {
      await rpcs.get("matter.board.get")({ workspaceId: "ws-main" }, { paseo });
      await fireHook("agent.turn.before", { agent: worker, turnId: `t-${scenario.name}` }, { paseo });
      worker.status = "idle";
      await fireHook(
        "agent.turn.after",
        { agent: worker, turnId: `t-${scenario.name}`, outcome: { kind: "completed" } },
        { paseo },
      );
      if (scenario.extraChild) {
        const sibling = scenario.extraChild(root.id);
        agents.set(sibling.id, sibling);
        await fireHook("agent.create.after", { agent: sibling }, { paseo });
        await fireHook("agent.turn.before", { agent: sibling, turnId: "t-sib-run" }, { paseo });
      }
      if (scenario.disposeEarly) {
        await dispose();
      }
      await waitMs(75);
      assert.equal(sentMessages.length, 0, `场景 ${scenario.name} 必须 0 次兜底唤醒`);
    } finally {
      await dispose();
      store.dispose();
    }
  }
});

test("13. [CR-Server P2-2] inspectWorkspaceDiff 拦截包含控制字符或空字节的 workspaceCwd", async () => {
  const nulRes = await inspectWorkspaceDiff({ workspaceCwd: "/tmp/repo\u0000evil" });
  assert.equal(nulRes.mode, "unavailable");
  assert.equal(nulRes.reason, "invalid_workspace_cwd");

  const ctrlRes = await inspectWorkspaceDiff({ workspaceCwd: "/tmp/repo\u001b[31m" });
  assert.equal(ctrlRes.mode, "unavailable");
  assert.equal(ctrlRes.reason, "invalid_workspace_cwd");
});

test("14. [CR-R2 P1-1] 无 server.paseo 时优先复用活跃订阅长命句柄：兜底唤醒走 subPaseo，且写 RPC 不覆写 ActiveActivityStream.paseo", async () => {
  async function waitMs(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  const streamRoot = makeAgent("l0-p11-stream", { title: "L0 流根", status: "idle" });
  const streamLead = makeAgent("l1-p11-running", {
    title: "运行中主线",
    parentAgentId: streamRoot.id,
    status: "running",
    activeTurn: { turnId: "t-stream-1", startedAt: "2026-12-29T10:00:00.000Z" },
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr_p11_stream" },
  });
  const wakeRoot = makeAgent("l0-p11-wake", { title: "L0 唤醒根", status: "idle" });
  const worker = makeAgent("w-p11-1", {
    title: "子任务 P1-1",
    parentAgentId: wakeRoot.id,
    status: "running",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_p11_wake" },
  });

  const { paseo: basePaseo, appendedRows, sentMessages } = createMockPaseo([
    streamRoot,
    streamLead,
    wakeRoot,
    worker,
  ]);

  const streamHandlers = new Map();
  let subRefetchCalls = 0;
  const subPaseo = {
    agents: {
      list: (opts) => basePaseo.agents.list(opts),
      get: (agentId) => basePaseo.agents.get(agentId),
      ref(agentId) {
        const baseRef = basePaseo.agents.ref(agentId);
        return {
          refresh: () => baseRef.refresh(),
          send: (text, opts) => baseRef.send(text, opts),
          timeline: {
            subscribe(handler) {
              streamHandlers.set(agentId, handler);
              return () => {
                if (streamHandlers.get(agentId) === handler) {
                  streamHandlers.delete(agentId);
                }
              };
            },
            async refetch(opts) {
              if (agentId === streamLead.id) {
                subRefetchCalls += 1;
                return {
                  entries: [
                    {
                      turnId: "t-stream-1",
                      item: { type: "tool_call", name: "bash", input: { command: "npm run typecheck" } },
                    },
                  ],
                  hasOlder: false,
                  startCursor: null,
                };
              }
              return baseRef.timeline.refetch(opts);
            },
            append: (row) => baseRef.timeline.append(row),
          },
        };
      },
    },
  };

  const store = new MatterBoardStore({ persist: false });
  const { server, rpcs, fireHook } = createMockServer();
  assert.equal("paseo" in server, false, "测试前提：宿主 server 不提供 server.paseo");

  const dispose = registerMatterBoardServer(server, store, {
    parentWakeupFallbackMs: 40,
  });
  const controller = new AbortController();
  let unsubscribeBoard;
  try {
    const subscribeHandler = rpcs.get(boardSubscribeContract.name);
    assert.ok(subscribeHandler);
    unsubscribeBoard = await subscribeHandler(
      { workspaceId: "ws-main", focusedAgentId: streamRoot.id },
      { paseo: subPaseo, push: async () => {}, signal: controller.signal },
    );
    assert.ok(streamHandlers.has(streamLead.id), "活跃订阅应建立运行中代理的实时流");
    assert.equal(subRefetchCalls, 1, "首次建流应通过 subPaseo 完成冷启动 hydrate");

    let rpcClosed = false;
    let shortRpcRefCalls = 0;
    const shortRpcPaseo = {
      agents: {
        list: async (opts) => {
          if (rpcClosed) throw new Error("closed shortRpcPaseo");
          return basePaseo.agents.list(opts);
        },
        ref() {
          shortRpcRefCalls += 1;
          if (rpcClosed) {
            throw new Error("Caller-scoped shortRpcPaseo must not be retained by ActiveActivityStream");
          }
          return {
            refresh: async () => {
              throw new Error("shortRpcPaseo.refresh should not be called");
            },
            send: async () => {
              throw new Error("shortRpcPaseo.send must not be called");
            },
            timeline: {
              subscribe() {
                throw new Error("shortRpcPaseo.subscribe must not be called");
              },
              refetch: async () => {
                throw new Error("shortRpcPaseo.refetch must not be called");
              },
              append: async () => {
                throw new Error("shortRpcPaseo.append must not be called");
              },
            },
          };
        },
      },
    };

    const setSortMode = rpcs.get(boardSetSortModeRpc.name);
    assert.ok(setSortMode);
    await setSortMode(
      { workspaceId: "ws-main", sortMode: "manual" },
      { paseo: shortRpcPaseo },
    );
    rpcClosed = true;
    assert.equal(shortRpcRefCalls, 0, "finalizeAndBroadcastSnapshot 在 targets.length > 0 时不得触碰短命 RPC paseo");

    streamHandlers.get(streamLead.id)({
      agentId: streamLead.id,
      event: { type: "subscription_restored" },
    });
    await waitMs(20);
    assert.equal(shortRpcRefCalls, 0, "流重连 hydrate 不得调用已关闭的短命 RPC paseo");
    assert.ok(
      subRefetchCalls >= 2,
      `ActiveActivityStream.paseo 必须保持为长命 subPaseo（实际 refetch=${subRefetchCalls}）`,
    );

    let hookClosed = false;
    let shortHookSendCalls = 0;
    const shortHookPaseo = {
      agents: {
        list: async (opts) => {
          if (hookClosed) throw new Error("closed shortHookPaseo");
          return basePaseo.agents.list(opts);
        },
        ref(agentId) {
          const baseRef = basePaseo.agents.ref(agentId);
          return {
            refresh: async () => {
              if (hookClosed) throw new Error("closed shortHookPaseo");
              return baseRef.refresh();
            },
            send: async () => {
              shortHookSendCalls += 1;
              throw new Error("must not use short-lived hook context.paseo for wakeup");
            },
            timeline: {
              refetch: async (opts) => {
                if (hookClosed) throw new Error("closed shortHookPaseo");
                return baseRef.timeline.refetch(opts);
              },
              append: async (row) => {
                if (hookClosed) throw new Error("closed shortHookPaseo");
                return baseRef.timeline.append(row);
              },
            },
          };
        },
      },
    };

    await fireHook("agent.turn.before", { agent: worker, turnId: "t-p11-w" }, { paseo: shortHookPaseo });
    worker.status = "idle";
    await fireHook(
      "agent.turn.after",
      { agent: worker, turnId: "t-p11-w", outcome: { kind: "completed" } },
      { paseo: shortHookPaseo },
    );
    hookClosed = true;

    assert.equal(appendedRows.length, 1);
    await waitMs(80);
    assert.equal(shortHookSendCalls, 0, "兜底唤醒绝不可调用短命 hook context.paseo");
    assert.equal(sentMessages.length, 1, "无 server.paseo 时应复用长命 subPaseo 精准唤醒 1 次");
    assert.equal(sentMessages[0].targetAgentId, wakeRoot.id);
    assert.match(sentMessages[0].text, /mtr_p11_wake/);
  } finally {
    controller.abort();
    if (typeof unsubscribeBoard === "function") unsubscribeBoard();
    await dispose();
    store.dispose();
  }
});

test("15. [CR-R2 P1-2] 父派发回合晚于子代理完工才触发 agent.turn.after（未调 subscribe_agent）仍精准兜底唤醒 1 次", async () => {
  async function waitMs(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  const scenarios = [
    {
      name: "immediate_settle_no_matter_id",
      matterId: null,
      expectedRowsBeforeParentAfter: 1,
    },
    {
      name: "deferred_settle_with_matter_id",
      matterId: "mtr_p12_deferred",
      expectedRowsBeforeParentAfter: 0,
    },
  ];

  for (const scenario of scenarios) {
    const baseMs = Date.parse("2026-12-29T10:30:00.000Z");
    let clockMs = baseMs;
    const root = makeAgent(`l0-p12-${scenario.name}`, {
      title: `L0 ${scenario.name}`,
      status: "running",
      activeTurn: { turnId: "pt-dispatch", startedAt: new Date(baseMs).toISOString() },
    });
    const worker = makeAgent(`w-p12-${scenario.name}`, {
      title: `子任务 ${scenario.name}`,
      parentAgentId: root.id,
      status: "running",
      labels: {
        [MATTER_ROLE_LABEL]: "worker",
        ...(scenario.matterId ? { [MATTER_ID_LABEL]: scenario.matterId } : {}),
      },
    });
    const { paseo, appendedRows, sentMessages } = createMockPaseo([root, worker]);
    const store = new MatterBoardStore({ persist: false, now: () => clockMs });
    const { server, rpcs, fireHook } = createMockServer();
    server.paseo = paseo;
    const dispose = registerMatterBoardServer(server, store, {
      now: () => clockMs,
      parentWakeupFallbackMs: 50,
    });
    try {
      await rpcs.get("matter.board.get")({ workspaceId: "ws-main" }, { paseo });

      clockMs = baseMs;
      await fireHook("agent.turn.before", { agent: root, turnId: "pt-dispatch" }, { paseo });

      clockMs = baseMs + 100;
      await fireHook("agent.turn.before", { agent: worker, turnId: "wt-fast" }, { paseo });

      clockMs = baseMs + 200;
      worker.status = "idle";
      await fireHook(
        "agent.turn.after",
        { agent: worker, turnId: "wt-fast", outcome: { kind: "completed" } },
        { paseo },
      );
      assert.equal(appendedRows.length, scenario.expectedRowsBeforeParentAfter);

      clockMs = baseMs + 500;
      root.status = "idle";
      root.activeTurn = null;
      await fireHook(
        "agent.turn.after",
        { agent: root, turnId: "pt-dispatch", outcome: { kind: "completed" } },
        { paseo },
      );
      assert.equal(appendedRows.length, 1, `场景 ${scenario.name} 父回合收尾后应已落卡`);

      await waitMs(90);
      assert.equal(
        sentMessages.length,
        1,
        `场景 ${scenario.name} 父派发回合 t=500 才结束不得抑制兜底唤醒，应精准唤醒 1 次`,
      );
      assert.equal(sentMessages[0].targetAgentId, root.id);
      assert.equal(sentMessages[0].options?.sourceAgentId, worker.id);
      assert.equal(sentMessages[0].options?.activeTurnBehavior, "queue");
    } finally {
      await dispose();
      store.dispose();
    }
  }
});

test("16. [CR-R2 P2-1/P2-2] 同父会话 5s 宽限窗内先后落卡多个不同批次合并为单条唤醒不丢失，且已由看板更新的批次按 getMatterById 过滤", async () => {
  async function waitMs(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  const root = makeAgent("l0-p21-merge", { title: "L0 合批唤醒", status: "idle" });
  const workerA = makeAgent("w-p21-a", {
    title: "子任务甲",
    parentAgentId: root.id,
    status: "running",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_merge_a" },
  });
  const workerB = makeAgent("w-p21-b", {
    title: "子任务乙",
    parentAgentId: root.id,
    status: "running",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_merge_b" },
  });
  const workerC = makeAgent("w-p21-c", {
    title: "子任务丙已验收",
    parentAgentId: root.id,
    status: "running",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr_merge_c" },
  });

  const { paseo, agents, appendedRows, sentMessages } = createMockPaseo([root, workerA]);
  const store = new MatterBoardStore({ persist: false });
  const { server, rpcs, fireHook } = createMockServer();
  server.paseo = paseo;
  const dispose = registerMatterBoardServer(server, store, {
    parentWakeupFallbackMs: 65,
  });
  try {
    await rpcs.get("matter.board.get")({ workspaceId: "ws-main" }, { paseo });

    await fireHook("agent.turn.before", { agent: workerA, turnId: "tm-a" }, { paseo });
    workerA.status = "idle";
    await fireHook(
      "agent.turn.after",
      { agent: workerA, turnId: "tm-a", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(appendedRows.length, 1);

    await waitMs(15);
    agents.set(workerB.id, workerB);
    await fireHook("agent.turn.before", { agent: workerB, turnId: "tm-b" }, { paseo });
    workerB.status = "idle";
    await fireHook(
      "agent.turn.after",
      { agent: workerB, turnId: "tm-b", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(appendedRows.length, 2);

    await waitMs(15);
    agents.set(workerC.id, workerC);
    await fireHook("agent.turn.before", { agent: workerC, turnId: "tm-c" }, { paseo });
    workerC.status = "idle";
    await fireHook(
      "agent.turn.after",
      { agent: workerC, turnId: "tm-c", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(appendedRows.length, 3);

    store.upsertMatter("agent-key-c", {
      workspaceId: "ws-main",
      matterId: "mtr_merge_c",
      reportedStatus: "review",
    });

    await waitMs(110);
    assert.equal(sentMessages.length, 1, "同宽限窗内多个不同批次必须合并为 1 条唤醒消息");
    assert.equal(sentMessages[0].targetAgentId, root.id);
    assert.match(sentMessages[0].text, /共有 2 个批次/);
    assert.match(sentMessages[0].text, /mtr_merge_a/);
    assert.match(sentMessages[0].text, /子任务甲/);
    assert.match(sentMessages[0].text, /mtr_merge_b/);
    assert.match(sentMessages[0].text, /子任务乙/);
    assert.doesNotMatch(
      sentMessages[0].text,
      /mtr_merge_c/,
      "已通过 getMatterById 查到 review 状态上报的批次应被过滤",
    );
    assert.equal(sentMessages[0].options?.sourceAgentId, workerB.id);
    assert.equal(sentMessages[0].options?.activeTurnBehavior, "queue");
  } finally {
    await dispose();
    store.dispose();
  }
});
