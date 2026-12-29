import assert from "node:assert/strict";
import test from "node:test";
import {
  boardAcceptDeliverableRpc,
  boardGlobalInboxRpc,
} from "../shared/matter-contracts.ts";
import {
  MATTER_ID_LABEL,
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROLE_LABEL,
} from "../shared/matter-domain.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";
import { buildWorkspaceBoardSnapshot } from "../server/matter/board-engine.ts";
import { CompletionBatches } from "../server/matter/completion-batches.ts";
import { extractDeliverableEvidence } from "../server/matter/deliverable-evidence.ts";
import { buildGlobalInboxSnapshot } from "../server/matter/global-inbox.ts";
import { HostAgentDirectoryCache } from "../server/matter/host-agent-cache.ts";
import { MatterNotificationDispatcher } from "../server/matter/notifications.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import {
  buildLeadParallelGuidance,
  buildRoleSystemPrompts,
  buildSmartDispatchGuidance,
} from "../server/matter/tools.ts";

function makeAgent(id, overrides = {}) {
  return {
    id,
    workspaceId: "ws-a",
    parentAgentId: null,
    title: id,
    provider: "codex",
    model: "gpt-5.4",
    status: "idle",
    attentionReason: null,
    attentionTimestamp: null,
    pendingPermissions: [],
    lastError: null,
    createdAt: "2026-12-28T09:00:00.000Z",
    updatedAt: "2026-12-28T09:00:00.000Z",
    lastUserMessageAt: "2026-12-28T09:00:00.000Z",
    archivedAt: null,
    background: false,
    labels: {},
    metadata: {},
    cwd: "/tmp/ws-a",
    ...overrides,
  };
}

function createMockPaseo(initialAgents, hooks = {}) {
  const agents = new Map(initialAgents.map((agent) => [agent.id, agent]));
  const appendedRows = [];
  const sentMessages = [];

  const paseo = {
    agents: {
      async list() {
        return {
          entries: [...agents.values()].map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(id) {
        return {
          address: { serverId: "local" },
          async refresh() {
            const agent = agents.get(id);
            return agent ? { agent } : null;
          },
          async send(message, options) {
            sentMessages.push({ agentId: id, message, options });
            if (hooks.onSend) {
              return hooks.onSend(id, message, options);
            }
            return { ok: true };
          },
          timeline: {
            async refetch(opts) {
              if (hooks.onTimelineRefetch) {
                return hooks.onTimelineRefetch(id, opts);
              }
              return { entries: [], hasOlder: false, startCursor: null };
            },
            async append(row) {
              if (hooks.onTimelineAppend) {
                await hooks.onTimelineAppend(id, row);
              }
              appendedRows.push({ agentId: id, row });
            },
          },
        };
      },
    },
  };

  return { paseo, agents, appendedRows, sentMessages };
}

function createMockServer() {
  const rpcs = new Map();
  const hooks = new Map();
  const notificationsSent = [];

  const server = {
    notifications: {
      async send(payload) {
        notificationsSent.push(payload);
        return { status: "sent", notificationId: `notif-${notificationsSent.length}` };
      },
    },
    handle(contract, handler) {
      rpcs.set(contract.name, handler);
      return () => rpcs.delete(contract.name);
    },
    addHook(name, handler) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {
        const current = hooks.get(name) ?? [];
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    registerSettings() {
      return {
        async read() {
          return { status: "ready", revision: "1", values: normalizeOrchestrationSettings({}) };
        },
        subscribe() {
          return () => {};
        },
      };
    },
  };

  async function fireHook(name, event, context) {
    let result;
    for (const handler of hooks.get(name) ?? []) {
      const next = await handler(event, context);
      if (next !== undefined) result = next;
    }
    return result;
  }

  return { server, rpcs, fireHook, notificationsSent };
}

// ──────────────────────────────────────────────────────────────────────────────
// P0-1: Global Inbox resolutionToken parity & read-only peekObservedCardStatus
// ──────────────────────────────────────────────────────────────────────────────
test("P0-1: 未调 matter_update 的事项 working -> review 后，peekObservedCardStatus 严格只读且 Global Inbox 一键验收不返 stale", async () => {
  let nowMs = Date.parse("2026-12-28T10:00:00.000Z");
  const store = new MatterBoardStore({ persist: false, now: () => nowMs });

  const root = makeAgent("l0-p01");
  const worker = makeAgent("w-p01", {
    parentAgentId: "l0-p01",
    title: "未上报事项子代理",
    status: "running",
    createdAt: "2026-12-28T09:50:00.000Z",
    updatedAt: "2026-12-28T10:00:00.000Z",
  });
  const { paseo, agents } = createMockPaseo([root, worker]);
  const { server, rpcs } = createMockServer();
  const dispose = registerMatterBoardServer(server, store, { debounceMs: 10, now: () => nowMs });

  try {
    // Case A: Workspace board observes working -> review, then Global Inbox reads token and accepts
    store.recordTurnBefore(worker.id, "ws-a", "t-p01-a");
    const workingSnap = buildWorkspaceBoardSnapshot({
      workspaceId: "ws-a",
      agents: [root, worker],
      store,
      focusedAgentId: "l0-p01",
    });
    assert.equal(workingSnap.matters[0].status, "working");

    nowMs += 30_000;
    store.recordTurnAfter(worker.id, "ws-a", { kind: "completed" }, "t-p01-a");
    const finishedWorker = {
      ...worker,
      status: "idle",
      updatedAt: new Date(nowMs).toISOString(),
    };
    agents.set(worker.id, finishedWorker);

    const reviewSnap = buildWorkspaceBoardSnapshot({
      workspaceId: "ws-a",
      agents: [root, finishedWorker],
      store,
      focusedAgentId: "l0-p01",
    });
    const reviewCard = reviewSnap.matters.find((card) => card.agentId === worker.id);
    assert.ok(reviewCard);
    assert.equal(reviewCard.status, "review");
    assert.equal(reviewCard.statusChangedAt, new Date(nowMs).toISOString());
    assert.equal(store.getMatter(worker.id), undefined, "matter_update was never called");

    // peekObservedCardStatus is strictly read-only and returns cached review transition
    const statsBeforePeek = store.getPersistenceStats();
    const peeked = store.peekObservedCardStatus(worker.id);
    assert.deepEqual(peeked, {
      lastCardStatus: "review",
      statusChangedAt: new Date(nowMs).toISOString(),
      completedAt: null,
    });
    assert.equal(store.getPersistenceStats().flushCount, statsBeforePeek.flushCount);
    assert.equal(
      store.getPersistenceStats().observedCardStatusCacheSize,
      statsBeforePeek.observedCardStatusCacheSize,
    );

    // Global Inbox (readOnly: true) produces the exact same resolutionToken as workspace board
    const inbox = await rpcs.get(boardGlobalInboxRpc.name)({}, { paseo });
    const inboxReview = inbox.items.find(
      (item) => item.kind === "review" && item.agentId === worker.id,
    );
    assert.ok(inboxReview?.resolutionToken);
    assert.equal(inboxReview.resolutionToken, store.resolutionToken(reviewCard));

    // One-click acceptance via Global Inbox token succeeds (never stale!)
    const acceptResult = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: worker.id,
        matterId: inboxReview.matterId,
        decision: "accepted",
        completeMatter: true,
        expectedResolutionToken: inboxReview.resolutionToken,
      },
      { paseo },
    );
    assert.equal("issue" in acceptResult, false, `Expected success, got ${JSON.stringify(acceptResult)}`);
    const acceptedCard = acceptResult.matters.find((card) => card.agentId === worker.id);
    assert.equal(acceptedCard?.status, "done");

    // Case B: Workspace board observed working, then ONLY Global Inbox observed review before Accept
    const workerB = makeAgent("w-p01-b", {
      parentAgentId: "l0-p01",
      title: "仅 Global Inbox 观测 review 的事项",
      status: "running",
      createdAt: "2026-12-28T09:55:00.000Z",
      updatedAt: "2026-12-28T10:00:30.000Z",
    });
    agents.set(workerB.id, workerB);
    store.recordTurnBefore(workerB.id, "ws-a", "t-p01-b");
    buildWorkspaceBoardSnapshot({
      workspaceId: "ws-a",
      agents: [root, finishedWorker, workerB],
      store,
      focusedAgentId: "l0-p01",
    });
    assert.equal(store.peekObservedCardStatus(workerB.id)?.lastCardStatus, "working");

    nowMs += 45_000;
    store.recordTurnAfter(workerB.id, "ws-a", { kind: "completed" }, "t-p01-b");
    const finishedWorkerB = {
      ...workerB,
      status: "idle",
      updatedAt: new Date(nowMs).toISOString(),
    };
    agents.set(workerB.id, finishedWorkerB);

    // Directly query Global Inbox without rebuilding workspace board first
    const inboxB = buildGlobalInboxSnapshot({
      allAgents: [root, finishedWorker, finishedWorkerB],
      store,
      revision: 2,
      nowIso: new Date(nowMs).toISOString(),
    });
    const itemB = inboxB.items.find(
      (item) => item.kind === "review" && item.agentId === workerB.id,
    );
    assert.ok(itemB?.resolutionToken);
    const acceptB = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: workerB.id,
        matterId: itemB.matterId,
        decision: "accepted",
        completeMatter: true,
        expectedResolutionToken: itemB.resolutionToken,
      },
      { paseo },
    );
    assert.equal("issue" in acceptB, false, `Expected Case B accept to succeed, got ${JSON.stringify(acceptB)}`);

    // TTL expiration check: peekObservedCardStatus returns null after > 24h without mutating cache
    store.syncObservedCardStatus("ephemeral-ttl", "ws-a", "review", new Date(nowMs).toISOString(), null);
    assert.ok(store.peekObservedCardStatus("ephemeral-ttl"));
    nowMs += 24 * 60 * 60 * 1000 + 1;
    assert.equal(store.peekObservedCardStatus("ephemeral-ttl"), null);
  } finally {
    await dispose();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// P0-2: boardAcceptDeliverableRpc validates expectedResolutionToken across all 3 branches
// ──────────────────────────────────────────────────────────────────────────────
test("P0-2: boardAcceptDeliverableRpc 在 completeMatter: false 与 returned 分支严格校验 expectedResolutionToken，stale 时零写入零发消息且无 token 向后兼容", async () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("l0-p02");
  const lead = makeAgent("lead-p02", {
    parentAgentId: "l0-p02",
    title: "P0-2 验收事项",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-p02" },
  });
  store.upsertMatter("mtr-p02", {
    workspaceId: "ws-a",
    matterId: "mtr-p02",
    agentId: "lead-p02",
    leadAgentId: "lead-p02",
    title: "P0-2 验收事项",
    reportedStatus: "review",
  });
  store.linkAgentToMatter("lead-p02", "mtr-p02");
  store.recordDeliveryResult({
    resultId: "res-p02-1",
    matterId: "mtr-p02",
    batchId: "batch-p02-1",
    agentId: "lead-p02",
    workspaceId: "ws-a",
    title: "P0-2 验收事项",
    provider: "codex",
    model: "gpt-5.4",
    outcome: "completed",
    headline: "首轮交付完成",
    excerpt: "首轮交付完成",
    durationMs: 1200,
    finishedAt: "2026-12-28T10:05:00.000Z",
    acceptedAt: null,
  });

  const { paseo, sentMessages } = createMockPaseo([root, lead]);
  const { server, rpcs } = createMockServer();
  const dispose = registerMatterBoardServer(server, store, { debounceMs: 10 });

  try {
    const readCurrentToken = () => {
      const snap = buildWorkspaceBoardSnapshot({
        workspaceId: "ws-a",
        agents: [root, lead],
        store,
        focusedAgentId: "lead-p02",
      });
      const card = snap.matters.find((item) => item.matterId === "mtr-p02");
      assert.ok(card);
      return store.resolutionToken(card);
    };

    // 1. completeMatter: false with stale token -> returns stale, zero mutation
    const staleAcceptOnly = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-p02",
        matterId: "mtr-p02",
        resultId: "res-p02-1",
        decision: "accepted",
        completeMatter: false,
        expectedResolutionToken: "stale-token-accept-only",
      },
      { paseo },
    );
    assert.deepEqual(staleAcceptOnly, { issue: "stale" });
    assert.equal(store.getDeliveryResult("res-p02-1")?.acceptanceDecision, undefined);

    // 1b. empty string expectedResolutionToken on completeMatter: false & returned -> returns stale
    const emptyTokenAcceptOnly = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-p02",
        matterId: "mtr-p02",
        resultId: "res-p02-1",
        decision: "accepted",
        completeMatter: false,
        expectedResolutionToken: "   ",
      },
      { paseo },
    );
    assert.deepEqual(emptyTokenAcceptOnly, { issue: "stale" });
    const emptyTokenReturn = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-p02",
        matterId: "mtr-p02",
        resultId: "res-p02-1",
        decision: "returned",
        note: "空白 token 应返回 stale",
        expectedResolutionToken: "",
      },
      { paseo },
    );
    assert.deepEqual(emptyTokenReturn, { issue: "stale" });
    assert.equal(sentMessages.length, 0);

    // 2. decision: "returned" with stale token -> returns stale, zero message sent & zero mutation
    const staleReturn = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-p02",
        matterId: "mtr-p02",
        resultId: "res-p02-1",
        decision: "returned",
        note: "需要补充单测",
        expectedResolutionToken: "stale-token-return",
      },
      { paseo },
    );
    assert.deepEqual(staleReturn, { issue: "stale" });
    assert.equal(sentMessages.length, 0);
    assert.equal(store.getDeliveryResult("res-p02-1")?.acceptanceDecision, undefined);

    // 3. completeMatter: false with matching token -> succeeds
    const validToken1 = readCurrentToken();
    const okAcceptOnly = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-p02",
        matterId: "mtr-p02",
        resultId: "res-p02-1",
        decision: "accepted",
        completeMatter: false,
        expectedResolutionToken: validToken1,
      },
      { paseo },
    );
    assert.equal("issue" in okAcceptOnly, false);
    assert.equal(store.getDeliveryResult("res-p02-1")?.acceptanceDecision, "accepted");

    // 4. decision: "returned" with matching token -> sends message & records return
    const validToken2 = readCurrentToken();
    const okReturn = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-p02",
        matterId: "mtr-p02",
        resultId: "res-p02-1",
        decision: "returned",
        note: "补齐边界单测",
        expectedResolutionToken: validToken2,
      },
      { paseo },
    );
    assert.equal("issue" in okReturn, false);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].message, /补齐边界单测/);
    assert.equal(store.getDeliveryResult("res-p02-1")?.acceptanceDecision, "returned");

    // 5. Legacy call without expectedResolutionToken remains backward compatible
    const legacyAcceptOnly = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-p02",
        matterId: "mtr-p02",
        resultId: "res-p02-1",
        decision: "accepted",
        completeMatter: false,
      },
      { paseo },
    );
    assert.equal("issue" in legacyAcceptOnly, false);
    assert.equal(store.getDeliveryResult("res-p02-1")?.acceptanceDecision, "accepted");
  } finally {
    await dispose();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// P1-1: dropExhaustedBatch unlocks GC, finish() respects backoff, append timeout prevents deadlock
// ──────────────────────────────────────────────────────────────────────────────
test("P1-1: 淘汰超限批次解除 hasUndeliveredBatch GC 锁死 + finish() 尊重退避 + timeline.append 超时防死锁", async (t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  // Part A: Exhausted batch marks deliveredBatchIds + runtime.batchDelivered=true so GC can reclaim
  let nowMs = Date.now();
  const gcStore = new MatterBoardStore({
    persist: false,
    now: () => nowMs,
    orphanEntryTtlMs: 1_000,
    maxPersistedRuntime: 1,
    maxPersistedSessionMeta: 1,
  });
  const l0 = makeAgent("l0-p11");
  const gcWorker = makeAgent("w-gc", {
    parentAgentId: "l0-p11",
    labels: { [MATTER_ID_LABEL]: "mtr-gc" },
  });
  gcStore.upsertAgentSessionMeta("w-gc", {
    workspaceId: "ws-a",
    role: "worker",
    labels: gcWorker.labels,
  });
  const gcHost = createMockPaseo([l0, gcWorker], {
    async onTimelineAppend() {
      throw new Error("permanent failure");
    },
  });
  const gcBatches = new CompletionBatches(gcStore, {
    persist: false,
    now: () => nowMs,
    maxRetries: 2,
    retryBackoffMs: 100,
  });
  gcStore.recordTurnBefore("w-gc", "ws-a", "t-gc");
  gcBatches.start(gcWorker, gcHost.paseo);
  gcStore.recordTurnAfter("w-gc", "ws-a", { kind: "completed" }, "t-gc");
  await gcBatches.finish(gcWorker, gcHost.paseo, { kind: "completed" });
  const [droppedBatchId] = gcBatches.getPendingFlushBatchIds();
  assert.ok(droppedBatchId);
  assert.equal(gcStore.getRuntime("w-gc")?.batchDelivered, false);

  nowMs += 200;
  await gcBatches.sweep(nowMs, gcHost.paseo);
  assert.equal(gcBatches.getPendingFlushBatchIds().length, 0);
  assert.equal(gcBatches.getDeliveredBatchIds().includes(droppedBatchId), true);
  assert.equal(gcStore.getRuntime("w-gc")?.batchDelivered, true);
  assert.equal(gcStore.getExecutionBatch(droppedBatchId)?.status, "settled");
  assert.equal(gcStore.getResultsForMatter("mtr-gc").length, 1);

  // Even if the batch/result ages out of caps, runtime & sessionMeta are no longer locked by hasUndeliveredBatch
  // Push 501 newer results & 201 newer batches to age out old references, then advance clock > orphanEntryTtlMs
  nowMs += 5_000;
  for (let idx = 0; idx < 501; idx += 1) {
    gcStore.recordDeliveryResult({
      resultId: `newer-res-${idx}`,
      matterId: "mtr-newer",
      batchId: `newer-batch-${idx}`,
      agentId: "w-newer",
      workspaceId: "ws-a",
      title: "newer",
      provider: "codex",
      model: "gpt-5.4",
      outcome: "completed",
      headline: "done",
      excerpt: "done",
      durationMs: 10,
      finishedAt: new Date(nowMs + idx).toISOString(),
      acceptedAt: null,
    });
  }
  for (let idx = 0; idx < 201; idx += 1) {
    gcStore.recordExecutionBatch({
      batchId: `newer-batch-${idx}`,
      matterId: "mtr-newer",
      parentAgentId: "l0-p11",
      waveIndex: 1,
      agentIds: ["w-newer"],
      status: "settled",
      startedAt: new Date(nowMs + idx).toISOString(),
      endedAt: new Date(nowMs + idx).toISOString(),
      wallDurationMs: 10,
      completedCount: 1,
      failedCount: 0,
      canceledCount: 0,
    });
  }
  nowMs += 10_000;
  const gcStats = gcStore.pruneHistory();
  assert.ok(gcStats.prunedRuntime >= 1, "Expected w-gc runtime to be reclaimed after dropExhaustedBatch");
  assert.equal(gcStore.getRuntime("w-gc"), undefined);
  assert.equal(gcStore.getAgentSessionMeta("w-gc"), undefined);

  // Part B: finish() respects backoff on failed sibling batch while settling ready sibling batch
  let backoffNow = 5_000_000;
  const backoffStore = new MatterBoardStore({ persist: false, now: () => backoffNow });
  const wFail = makeAgent("w-fail", {
    parentAgentId: "l0-p11",
    labels: { [MATTER_ID_LABEL]: "mtr-fail" },
  });
  const wReady = makeAgent("w-ready", {
    parentAgentId: "l0-p11",
    labels: { [MATTER_ID_LABEL]: "mtr-ready" },
  });
  let failAttempts = 0;
  let readyAttempts = 0;
  const backoffHost = createMockPaseo([l0, wFail, wReady], {
    async onTimelineAppend(_parentId, row) {
      if (row.data.matterId === "mtr-fail") {
        failAttempts += 1;
        if (failAttempts < 2) throw new Error("transient append error");
        return;
      }
      if (row.data.matterId === "mtr-ready") {
        readyAttempts += 1;
      }
    },
  });
  const backoffBatches = new CompletionBatches(backoffStore, {
    persist: false,
    now: () => backoffNow,
    maxRetries: 3,
    retryBackoffMs: 1_000,
  });
  backoffStore.recordTurnBefore("w-fail", "ws-a", "t-f1");
  backoffBatches.start(wFail, backoffHost.paseo);
  backoffStore.recordTurnAfter("w-fail", "ws-a", { kind: "completed" }, "t-f1");
  await backoffBatches.finish(wFail, backoffHost.paseo, { kind: "completed" });
  assert.equal(failAttempts, 1);

  // 100ms later, ready sibling finishes -> settles ready batch without bypassing w-fail backoff
  backoffNow += 100;
  backoffStore.recordTurnBefore("w-ready", "ws-a", "t-r1");
  backoffBatches.start(wReady, backoffHost.paseo);
  backoffStore.recordTurnAfter("w-ready", "ws-a", { kind: "completed" }, "t-r1");
  await backoffBatches.finish(wReady, backoffHost.paseo, { kind: "completed" });
  assert.equal(readyAttempts, 1);
  assert.equal(failAttempts, 1, "finish() must respect w-fail nextRetryAt backoff");

  // Duplicate finish on w-fail during backoff also respects backoff
  backoffNow += 100;
  await backoffBatches.finish(wFail, backoffHost.paseo, { kind: "completed" });
  assert.equal(failAttempts, 1);

  // After 1000ms backoff expires, sweep succeeds on attempt 2
  backoffNow = 5_001_000;
  await backoffBatches.sweep(backoffNow, backoffHost.paseo);
  assert.equal(failAttempts, 2);
  assert.equal(backoffBatches.hasPendingBatches(), false);

  // Part C: timeline.append timeout aborts hung append and unblocks parent chains
  let hangNow = 8_000_000;
  const hangStore = new MatterBoardStore({ persist: false, now: () => hangNow });
  const wHang = makeAgent("w-hang", {
    parentAgentId: "l0-p11",
    labels: { [MATTER_ID_LABEL]: "mtr-hang" },
  });
  const wAfterHang = makeAgent("w-after-hang", {
    parentAgentId: "l0-p11",
    labels: { [MATTER_ID_LABEL]: "mtr-after-hang" },
  });
  let hangAppendCount = 0;
  const hangHost = createMockPaseo([l0, wHang, wAfterHang], {
    onTimelineAppend(_parentId, row) {
      if (row.data.matterId === "mtr-hang") {
        hangAppendCount += 1;
        if (hangAppendCount === 1) {
          return new Promise(() => {});
        }
      }
      return Promise.resolve();
    },
  });
  const hangBatches = new CompletionBatches(hangStore, {
    persist: false,
    now: () => hangNow,
    appendTimeoutMs: 40,
    maxRetries: 3,
    retryBackoffMs: 100,
  });

  hangStore.recordTurnBefore("w-hang", "ws-a", "t-hang");
  hangBatches.start(wHang, hangHost.paseo);
  hangStore.recordTurnAfter("w-hang", "ws-a", { kind: "completed" }, "t-hang");
  const startedWall = performance.now();
  await hangBatches.finish(wHang, hangHost.paseo, { kind: "completed" });
  const elapsedWall = performance.now() - startedWall;
  assert.ok(elapsedWall < 500, `append timeout should abort quickly, took ${elapsedWall}ms`);
  assert.equal(hangAppendCount, 1);

  // Next sibling under the SAME parent settles cleanly (parent chain is not deadlocked)
  hangNow += 20;
  hangStore.recordTurnBefore("w-after-hang", "ws-a", "t-after-hang");
  hangBatches.start(wAfterHang, hangHost.paseo);
  hangStore.recordTurnAfter("w-after-hang", "ws-a", { kind: "completed" }, "t-after-hang");
  await hangBatches.finish(wAfterHang, hangHost.paseo, { kind: "completed" });
  assert.equal(hangHost.appendedRows.length, 1);
  assert.equal(hangHost.appendedRows[0].row.data.matterId, "mtr-after-hang");

  // Retry after backoff settles w-hang cleanly
  hangNow += 150;
  await hangBatches.sweep(hangNow, hangHost.paseo);
  assert.equal(hangAppendCount, 2);
  assert.equal(hangHost.appendedRows.length, 2);
  assert.equal(hangBatches.hasPendingBatches(), false);
});

// ──────────────────────────────────────────────────────────────────────────────
// P1-2: Multi-turn upper-bound cutoff & strict evidenceSinceMs lower bound (no -10min bleed)
// ──────────────────────────────────────────────────────────────────────────────
test("P1-2: 多轮证据采集上界截断排除后续并发新轮次，且去掉 -10min 回溯并按上一条已交付结果隔离任务", async () => {
  const baseMs = Date.parse("2026-12-28T11:00:00.000Z");

  // 1. Unit test upper-bound cutoff in extractDeliverableEvidence (both with and without sinceMs)
  const timelineEntries = [
    {
      turnId: "t1",
      timestamp: new Date(baseMs).toISOString(),
      item: { type: "tool_call", name: "edit", status: "completed", detail: { type: "edit", filePath: "server/a.ts" } },
    },
    {
      turnId: "t2",
      timestamp: new Date(baseMs + 10_000).toISOString(),
      item: {
        type: "tool_call",
        name: "shell",
        status: "completed",
        detail: { type: "shell", command: "npm test", exitCode: 0, output: "# tests 5\n# pass 5\n# fail 0" },
      },
    },
    {
      turnId: "t3",
      timestamp: new Date(baseMs + 20_000).toISOString(),
      item: { type: "assistant_message", text: "本轮交付完成。" },
    },
    // Concurrent subsequent turn started while t3's turn.after was fetching timeline
    {
      turnId: "t4-next",
      timestamp: new Date(baseMs + 21_000).toISOString(),
      item: { type: "tool_call", name: "edit", status: "completed", detail: { type: "edit", filePath: "server/leaked.ts" } },
    },
    {
      turnId: "t4-next",
      timestamp: new Date(baseMs + 22_000).toISOString(),
      item: {
        type: "tool_call",
        name: "shell",
        status: "completed",
        detail: { type: "shell", command: "npm test", exitCode: 1, output: "# tests 5\n# pass 3\n# fail 2" },
      },
    },
  ];

  for (const sinceMs of [baseMs - 1_000, undefined]) {
    const ev = extractDeliverableEvidence({
      timelineEntries,
      turnId: "t3",
      multiTurn: true,
      ...(sinceMs !== undefined ? { sinceMs } : {}),
    });
    assert.deepEqual(ev.changedFiles, ["server/a.ts"]);
    assert.equal(ev.verificationStatus, "passed");
    assert.equal(ev.testSummary, "5/5 passed");
  }

  // 2. Integration: CompletionBatches removes -10min lookback bleed
  let nowMs = Date.parse("2026-12-28T12:05:00.000Z");
  const store = new MatterBoardStore({ persist: false, now: () => nowMs });
  const l0 = makeAgent("l0-p12");
  const worker = makeAgent("w-p12", {
    parentAgentId: "l0-p12",
    labels: { [MATTER_ID_LABEL]: "mtr-p12" },
  });
  const { paseo, appendedRows } = createMockPaseo([l0, worker], {
    onTimelineRefetch() {
      return {
        entries: [
          // 5 minutes before batch start — previously swallowed by -10min lookback!
          {
            turnId: "t-old-unrelated",
            timestamp: "2026-12-28T12:00:00.000Z",
            item: { type: "tool_call", name: "edit", status: "completed", detail: { type: "edit", filePath: "old-unrelated.ts" } },
          },
          {
            turnId: "t-old-unrelated",
            timestamp: "2026-12-28T12:00:30.000Z",
            item: {
              type: "tool_call",
              name: "shell",
              status: "completed",
              detail: { type: "shell", command: "npm test", exitCode: 1, output: "# fail 1" },
            },
          },
          // Current batch task
          {
            turnId: "t-cur-1",
            timestamp: "2026-12-28T12:05:10.000Z",
            item: { type: "tool_call", name: "edit", status: "completed", detail: { type: "edit", filePath: "current-task.ts" } },
          },
          {
            turnId: "t-cur-2",
            timestamp: "2026-12-28T12:05:30.000Z",
            item: {
              type: "tool_call",
              name: "shell",
              status: "completed",
              detail: { type: "shell", command: "npm run typecheck", exitCode: 0, output: "" },
            },
          },
          {
            turnId: "t-cur-2",
            timestamp: "2026-12-28T12:05:35.000Z",
            item: { type: "assistant_message", text: "当前任务已完成。" },
          },
        ],
        hasOlder: false,
        startCursor: null,
      };
    },
  });
  const batches = new CompletionBatches(store, { persist: false, now: () => nowMs });
  store.recordTurnBefore("w-p12", "ws-a", "t-cur-2");
  const rt = store.getRuntime("w-p12");
  rt.turnStartedAt = "2026-12-28T12:05:00.000Z";
  batches.start(worker, paseo);
  store.recordTurnAfter("w-p12", "ws-a", { kind: "completed" }, "t-cur-2");
  await batches.finish(worker, paseo, { kind: "completed" });

  assert.equal(appendedRows.length, 1);
  assert.deepEqual(appendedRows[0].row.data.evidence.changedFiles, ["current-task.ts"]);
  assert.equal(appendedRows[0].row.data.evidence.verificationStatus, "passed");

  // 3. Reused agent joining an earlier-started batch is isolated by previous DeliveryResult.finishedAt
  let reuseNow = Date.parse("2026-12-28T13:00:00.000Z");
  const reuseStore = new MatterBoardStore({ persist: false, now: () => reuseNow });
  const sibEarly = makeAgent("w-sib-early", {
    parentAgentId: "l0-p12",
    labels: { [MATTER_ID_LABEL]: "mtr-reuse" },
  });
  const wReuse = makeAgent("w-reuse", {
    parentAgentId: "l0-p12",
    labels: { [MATTER_ID_LABEL]: "mtr-reuse" },
  });
  // Previous task delivered by w-reuse at 13:02:00
  reuseStore.recordDeliveryResult({
    resultId: "prev-res-w-reuse",
    matterId: "mtr-prev",
    batchId: "prev-batch",
    agentId: "w-reuse",
    workspaceId: "ws-a",
    title: "w-reuse",
    provider: "codex",
    model: "gpt-5.4",
    outcome: "completed",
    headline: "前序任务",
    excerpt: "前序任务",
    durationMs: 1000,
    finishedAt: "2026-12-28T13:02:00.000Z",
    acceptedAt: null,
  });
  const reuseHost = createMockPaseo([l0, sibEarly, wReuse], {
    onTimelineRefetch(id) {
      if (id === "w-reuse") {
        return {
          entries: [
            {
              turnId: "t-prev",
              timestamp: "2026-12-28T13:01:30.000Z",
              item: { type: "tool_call", name: "edit", status: "completed", detail: { type: "edit", filePath: "prev-delivered.ts" } },
            },
            {
              turnId: "t-task2",
              timestamp: "2026-12-28T13:03:20.000Z",
              item: { type: "tool_call", name: "edit", status: "completed", detail: { type: "edit", filePath: "task2.ts" } },
            },
            {
              turnId: "t-task2",
              timestamp: "2026-12-28T13:03:30.000Z",
              item: { type: "assistant_message", text: "任务 2 完成" },
            },
          ],
          hasOlder: false,
          startCursor: null,
        };
      }
      return {
        entries: [{ turnId: "t-sib", item: { type: "assistant_message", text: "兄弟完成" } }],
        hasOlder: false,
        startCursor: null,
      };
    },
  });
  const reuseBatches = new CompletionBatches(reuseStore, { persist: false, now: () => reuseNow });
  // Sibling opens batch at 13:00:00 (BEFORE w-reuse's previous delivery at 13:02:00)
  reuseStore.recordTurnBefore("w-sib-early", "ws-a", "t-sib");
  reuseStore.getRuntime("w-sib-early").turnStartedAt = "2026-12-28T13:00:00.000Z";
  reuseBatches.start(sibEarly, reuseHost.paseo);

  // w-reuse starts Task 2 at 13:03:00 inside the same batch
  reuseNow = Date.parse("2026-12-28T13:03:00.000Z");
  reuseStore.recordTurnBefore("w-reuse", "ws-a", "t-task2");
  reuseStore.getRuntime("w-reuse").turnStartedAt = "2026-12-28T13:03:00.000Z";
  reuseBatches.start(wReuse, reuseHost.paseo);

  reuseStore.recordTurnAfter("w-sib-early", "ws-a", { kind: "completed" }, "t-sib");
  await reuseBatches.finish(sibEarly, reuseHost.paseo, { kind: "completed" });
  reuseStore.recordTurnAfter("w-reuse", "ws-a", { kind: "completed" }, "t-task2");
  await reuseBatches.finish(wReuse, reuseHost.paseo, { kind: "completed" });

  assert.equal(reuseHost.appendedRows.length, 1);
  const reuseEntry = reuseHost.appendedRows[0].row.data.entries.find((e) => e.agentId === "w-reuse");
  assert.deepEqual(reuseEntry?.evidence?.changedFiles, ["task2.ts"]);
});

// ──────────────────────────────────────────────────────────────────────────────
// P1-7: Symmetric 15s mutual suppression, no parentAgentId swallowing, decision hash, L1 firewall, bilingual titles
// ──────────────────────────────────────────────────────────────────────────────
test("P1-7: 通知 15s 双向互抑 + 不拿 parentAgentId 误吞批次 + decision 哈希防撞 + L1 防火墙 + 双语标题", async () => {
  // 1. Dispatcher 15s cross-channel TTL vs 120s exact dedup TTL
  let unitNow = 100_000;
  const unitSent = [];
  const dispatcher = new MatterNotificationDispatcher({
    now: () => unitNow,
    notifications: {
      async send(payload) {
        unitSent.push(payload);
        return { status: "sent", notificationId: `u-${unitSent.length}` };
      },
    },
  });
  await dispatcher.dispatch({
    targetId: "mtr-sym",
    kind: "review",
    token: "tok-1",
    title: "Review · 待验收：demo",
    body: "done",
  });
  unitNow += 14_999;
  assert.equal(dispatcher.hasRecent("review", "mtr-sym"), true);
  unitNow += 1;
  assert.equal(dispatcher.hasRecent("review", "mtr-sym"), false);
  // Exact same token is still deduplicated within 120s
  const dup = await dispatcher.dispatch({
    targetId: "mtr-sym",
    kind: "review",
    token: "tok-1",
    title: "Review · 待验收：demo",
    body: "done",
  });
  assert.equal(dup.dispatched, false);
  assert.equal(dup.reason, "deduplicated");

  // 2. End-to-end via registerMatterBoardServer
  let nowMs = 200_000;
  const root = makeAgent("l0-p17", { title: "L0 总管" });
  const lead = makeAgent("lead-p17", {
    parentAgentId: "l0-p17",
    title: "L1 主线",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-p17" },
  });
  const l2UnderLead = makeAgent("w-l2-p17", {
    parentAgentId: "lead-p17",
    title: "L1 下属 L2",
    labels: {
      [MATTER_ROLE_LABEL]: "worker",
      [MATTER_ID_LABEL]: "mtr-p17",
      [MATTER_PARENT_LEAD_ID_LABEL]: "lead-p17",
    },
  });
  const l0DirectWorker = makeAgent("w-l0-p17", {
    parentAgentId: "l0-p17",
    title: "L0 直派 Worker",
    labels: { [MATTER_ROLE_LABEL]: "worker" },
  });
  // Two consecutive multi-worker peer batches under l0 WITHOUT matterId
  const peer1a = makeAgent("peer-1a", { parentAgentId: "l0-p17", title: "并行 1A" });
  const peer1b = makeAgent("peer-1b", { parentAgentId: "l0-p17", title: "并行 1B" });
  const peer2a = makeAgent("peer-2a", { parentAgentId: "l0-p17", title: "并行 2A" });
  const peer2b = makeAgent("peer-2b", { parentAgentId: "l0-p17", title: "并行 2B" });

  const allAgents = [root, lead, l2UnderLead, l0DirectWorker, peer1a, peer1b, peer2a, peer2b];
  const { paseo } = createMockPaseo(allAgents, {
    onTimelineRefetch(id) {
      return {
        entries: [{ turnId: `t-${id}`, item: { type: "assistant_message", text: `${id} 已完成` } }],
      };
    },
  });
  const { server, fireHook, notificationsSent } = createMockServer();
  const store = new MatterBoardStore({ persist: false, now: () => nowMs });
  store.upsertMatter("mtr-p17", {
    workspaceId: "ws-a",
    matterId: "mtr-p17",
    agentId: "lead-p17",
    leadAgentId: "lead-p17",
    title: "L1 主线",
  });
  store.linkAgentToMatter("lead-p17", "mtr-p17");
  const hostCache = new HostAgentDirectoryCache({ now: () => nowMs });
  hostCache.replaceAll(allAgents);

  const dispose = registerMatterBoardServer(server, store, {
    debounceMs: 10,
    hostCache,
    now: () => nowMs,
  });
  const toolCtx = (agent) => ({ agent, paseo, notifications: server.notifications });

  try {
    // 2a. Approval bilingual title
    await fireHook(
      "agent.permission.before",
      { agent: l0DirectWorker, request: { id: "perm-bilingual", name: "bash", title: "Run build" } },
      { paseo },
    );
    const approvalNotif = notificationsSent.find((n) => n.data?.kind === "approval");
    assert.ok(approvalNotif);
    assert.match(approvalNotif.title, /^Approval · 审批：/);

    // 2b. L1 firewall: L2 under L1 failing does NOT send error notification; L0-direct worker / L1 / L0 DO send!
    await fireHook("agent.turn.before", { agent: l2UnderLead, turnId: "t-l2-err" }, { paseo });
    await fireHook(
      "agent.turn.after",
      { agent: l2UnderLead, turnId: "t-l2-err", outcome: { kind: "failed", error: { message: "L2 transient failure" } } },
      { paseo },
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "error").length, 0);

    for (const [failingAgent, tid] of [
      [l0DirectWorker, "t-l0w-err"],
      [lead, "t-lead-err"],
      [root, "t-root-err"],
    ]) {
      await fireHook("agent.turn.before", { agent: failingAgent, turnId: tid }, { paseo });
      await fireHook(
        "agent.turn.after",
        { agent: failingAgent, turnId: tid, outcome: { kind: "failed", error: { message: `${tid} boom` } } },
        { paseo },
      );
    }
    const errorNotifs = notificationsSent.filter((n) => n.data?.kind === "error");
    assert.equal(errorNotifs.length, 3);
    assert.ok(errorNotifs.every((n) => /^Error · 异常：/.test(n.title)));

    // 2c. Open matter_update tool on lead
    const openLead = await fireHook(
      "agent.open.before",
      {
        request: {
          agentId: lead.id,
          workspaceId: lead.workspaceId,
          parentAgentId: lead.parentAgentId,
          title: lead.title,
          provider: lead.provider,
          labels: lead.labels,
          capabilities: { tools: true, appendSystemPrompt: false },
          tools: [],
        },
      },
      toolCtx(lead),
    );
    const leadUpdate = openLead?.tools?.find((tool) => tool.name === "matter_update");
    assert.ok(leadUpdate);

    // 2d. decision uses hashNotificationToken (two reasons sharing identical first 45 chars both notify!)
    const sharedPrefix =
      "请确认生产环境数据库索引迁移与灰度切流方案是否按原定计划在今晚低峰维护窗口执行并启用自动回滚预案：";
    assert.ok(sharedPrefix.length > 40);
    await leadUpdate.execute(
      { status: "waiting_user", needsUser: true, needsUserReason: `${sharedPrefix}方案 A` },
      toolCtx(lead),
    );
    await leadUpdate.execute(
      { status: "waiting_user", needsUser: true, needsUserReason: `${sharedPrefix}方案 B` },
      toolCtx(lead),
    );
    // Duplicate of 方案 B is deduplicated
    await leadUpdate.execute(
      { status: "waiting_user", needsUser: true, needsUserReason: `${sharedPrefix}方案 B` },
      toolCtx(lead),
    );
    const decisionNotifs = notificationsSent.filter((n) => n.data?.kind === "decision");
    assert.equal(decisionNotifs.length, 2);
    assert.ok(decisionNotifs.every((n) => /^Action Needed · 待处理：/.test(n.title)));

    // 2e. Symmetric 15s mutual suppression: onBatchSettled -> matter_update(review) within 15s suppressed; >15s allowed
    store.clearAttention("mtr-p17", "ws-a");
    await fireHook("agent.turn.before", { agent: lead, turnId: "t-lead-p17" }, { paseo });
    await fireHook(
      "agent.turn.after",
      { agent: lead, turnId: "t-lead-p17", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 1);
    assert.match(
      notificationsSent.find((n) => n.data?.kind === "review").title,
      /^Review · 待验收：/,
    );

    // Within 15s: matter_update(review) on mtr-p17 is suppressed!
    nowMs += 5_000;
    await leadUpdate.execute(
      { matterId: "mtr-p17", status: "review", summary: "5 秒内重复通道上报" },
      toolCtx(lead),
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 1);

    // After >15s: matter_update(review) dispatches!
    nowMs += 11_000;
    await leadUpdate.execute(
      { matterId: "mtr-p17", status: "review", summary: "16 秒后新一轮验收" },
      toolCtx(lead),
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 2);
    assert.match(
      notificationsSent.filter((n) => n.data?.kind === "review")[1].title,
      /^Review · 待验收：/,
    );

    // Reverse direction within 15s: onBatchSettled for mtr-p17 is suppressed!
    nowMs += 3_000;
    await fireHook("agent.turn.before", { agent: lead, turnId: "t-lead-p17-2" }, { paseo });
    await fireHook(
      "agent.turn.after",
      { agent: lead, turnId: "t-lead-p17-2", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 2);

    // 2f. Multi-worker peer batches without matterId under SAME parentAgentId (2s apart) must NOT swallow each other!
    const reviewsBeforePeers = notificationsSent.filter((n) => n.data?.kind === "review").length;
    await fireHook("agent.turn.before", { agent: peer1a, turnId: "t-peer-1a" }, { paseo });
    await fireHook("agent.turn.before", { agent: peer1b, turnId: "t-peer-1b" }, { paseo });
    await fireHook("agent.turn.after", { agent: peer1a, turnId: "t-peer-1a", outcome: { kind: "completed" } }, { paseo });
    await fireHook("agent.turn.after", { agent: peer1b, turnId: "t-peer-1b", outcome: { kind: "completed" } }, { paseo });
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, reviewsBeforePeers + 1);

    nowMs += 2_000;
    await fireHook("agent.turn.before", { agent: peer2a, turnId: "t-peer-2a" }, { paseo });
    await fireHook("agent.turn.before", { agent: peer2b, turnId: "t-peer-2b" }, { paseo });
    await fireHook("agent.turn.after", { agent: peer2a, turnId: "t-peer-2a", outcome: { kind: "completed" } }, { paseo });
    await fireHook("agent.turn.after", { agent: peer2b, turnId: "t-peer-2b", outcome: { kind: "completed" } }, { paseo });
    assert.equal(
      notificationsSent.filter((n) => n.data?.kind === "review").length,
      reviewsBeforePeers + 2,
      "Second peer batch under same parentAgentId must not be swallowed",
    );
  } finally {
    await dispose();
    hostCache.dispose();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// P2-14: Concise create_agent fallback redlines with >= 40% prompt reduction preserved
// ──────────────────────────────────────────────────────────────────────────────
test("P2-14: L0/L1 补回精简 create_agent 回退红线（matter.role / detached: false / 禁隐式 auto 提权）且降幅仍远超 40%", () => {
  const settings = normalizeOrchestrationSettings({ enableOrchestration: true });
  const l0Ctx = {
    role: "normal",
    rawRole: null,
    labels: {},
    agentId: "root-l0",
    workspaceId: "ws-a",
    provider: "codex",
    model: "gpt-5.4",
    modeId: null,
    thinkingOptionId: null,
  };
  const l1Ctx = {
    ...l0Ctx,
    role: "lead",
    rawRole: "lead",
    agentId: "lead-1",
    labels: { [MATTER_ROLE_LABEL]: "lead" },
  };

  const l0Guidance = buildSmartDispatchGuidance(l0Ctx, settings);
  const l1Guidance = buildLeadParallelGuidance(l1Ctx, settings);
  for (const guidance of [l0Guidance, l1Guidance]) {
    assert.match(guidance, /create_agent/);
    assert.match(guidance, /matter\.role/);
    assert.match(guidance, /detached:\s*false/);
    assert.match(guidance, /禁隐式\s*"auto"\s*提权/);
    assert.match(guidance, /禁绕过拒绝或并发上限/);
  }

  const l0Total = buildRoleSystemPrompts(l0Ctx, settings).reduce((sum, text) => sum + text.length, 0);
  const l1Total = buildRoleSystemPrompts(l1Ctx, settings).reduce((sum, text) => sum + text.length, 0);
  assert.ok(l0Total <= 1050, `Expected L0 <= 1050, got ${l0Total}`);
  assert.ok(l1Total <= 920, `Expected L1 <= 920, got ${l1Total}`);
  assert.ok((2010 - l0Total) / 2010 >= 0.4, `Expected L0 reduction >= 40%, got ${((2010 - l0Total) / 2010 * 100).toFixed(1)}%`);
  assert.ok((1630 - l1Total) / 1630 >= 0.4, `Expected L1 reduction >= 40%, got ${((1630 - l1Total) / 1630 * 100).toFixed(1)}%`);
});
