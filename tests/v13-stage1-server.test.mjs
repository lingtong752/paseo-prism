import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import {
  boardGlobalInboxRpc,
  boardGlobalInboxSubscribeContract,
  boardRespondPermissionRpc,
  boardSubscribeContract,
  globalInboxSnapshotSchema,
  subagentResultSchema,
} from "../shared/matter-contracts.ts";
import {
  MATTER_ID_LABEL,
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROLE_LABEL,
  MATTER_ROOT_AGENT_ID_LABEL,
} from "../shared/matter-domain.ts";
import {
  extractDeliverableEvidence,
  mergeDeliverableEvidence,
} from "../server/matter/deliverable-evidence.ts";
import {
  CompletionBatches,
  pendingCompletionBatchesFilePath,
} from "../server/matter/completion-batches.ts";
import { buildGlobalInboxSnapshot } from "../server/matter/global-inbox.ts";
import { HostAgentDirectoryCache } from "../server/matter/host-agent-cache.ts";
import { MatterNotificationDispatcher } from "../server/matter/notifications.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";

function makeAgent(id, overrides = {}) {
  return {
    id,
    workspaceId: "ws-a",
    parentAgentId: null,
    title: id,
    provider: "codex",
    status: "idle",
    createdAt: "2026-12-28T01:00:00.000Z",
    updatedAt: "2026-12-28T01:00:00.000Z",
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

function createMockServer(options = {}) {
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
    ...(options.omitNotifications
      ? {}
      : {
          notifications: {
            async send(input) {
              if (options.onNotificationSend) {
                return options.onNotificationSend(input);
              }
              notificationsSent.push(input);
              return { status: "sent", notificationId: `notif-${notificationsSent.length}` };
            },
          },
        }),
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
  const agents = new Map(initialAgents.map((agent) => [agent.id, { ...agent }]));
  const appendedRows = [];
  const permissionResponses = [];
  const counters = { listCalls: 0, refetchCalls: 0, appendCalls: 0 };

  const paseo = {
    agents: {
      async list(opts = {}) {
        counters.listCalls += 1;
        if (handlers.onList) return handlers.onList(opts, agents);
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
      ...(handlers.subscribeAgents
        ? {
            subscribe: handlers.subscribeAgents,
          }
        : {}),
      ref(id) {
        return {
          async refresh() {
            const found = agents.get(id);
            return { agent: found ? { ...found } : undefined };
          },
          async respondToPermission(input) {
            permissionResponses.push({ agentId: id, ...input });
            if (handlers.onRespondToPermission) {
              return handlers.onRespondToPermission(id, input, agents);
            }
            const found = agents.get(id);
            if (found) {
              const remaining = (found.pendingPermissions ?? []).filter(
                (req) => req.id !== input.requestId,
              );
              agents.set(id, {
                ...found,
                pendingPermissions: remaining,
                attentionReason: remaining.length > 0 ? "permission" : null,
                status: "idle",
              });
            }
          },
          timeline: {
            async refetch(opts) {
              counters.refetchCalls += 1;
              if (handlers.onTimelineRefetch) {
                return handlers.onTimelineRefetch(id, opts);
              }
              return { entries: [], hasOlder: false, startCursor: null };
            },
            async append(row) {
              counters.appendCalls += 1;
              if (handlers.onTimelineAppend) {
                return handlers.onTimelineAppend(id, row);
              }
              appendedRows.push({ parentId: id, row });
              return { seq: appendedRows.length, epoch: "e1" };
            },
            ...(handlers.onTimelineSubscribe
              ? {
                  subscribe(listener) {
                    return handlers.onTimelineSubscribe(id, listener);
                  },
                }
              : {}),
          },
        };
      },
    },
  };
  return { paseo, agents, appendedRows, permissionResponses, counters };
}

function withIsolatedPaseoHome(t) {
  const prev = process.env.PASEO_HOME;
  const home = mkdtempSync(join(tmpdir(), "paseo-prism-v13-"));
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

// ──────────────────────────────────────────────────────────────────────────────
// Task A1: Multi-turn evidence extraction, latest convergence & mergeDeliverableEvidence
// ──────────────────────────────────────────────────────────────────────────────
test("A1: extractDeliverableEvidence 多轮汇总、sinceMs 过滤、最新验证收敛与单轮隔离互不干扰", () => {
  const t0 = Date.parse("2026-12-28T01:00:00.000Z");
  const t1 = Date.parse("2026-12-28T02:00:00.000Z");
  const t2 = Date.parse("2026-12-28T02:01:00.000Z");
  const t3 = Date.parse("2026-12-28T02:02:00.000Z");

  const entries = [
    {
      turnId: "turn-old",
      timestamp: new Date(t0).toISOString(),
      item: {
        type: "tool_call",
        name: "edit",
        status: "completed",
        detail: { type: "edit", filePath: "legacy/unrelated.ts" },
      },
    },
    {
      turnId: "turn-1",
      timestamp: new Date(t1).toISOString(),
      item: {
        type: "tool_call",
        name: "edit",
        status: "completed",
        detail: { type: "edit", filePath: "server/matter/register.ts" },
      },
    },
    {
      turnId: "turn-1",
      timestamp: new Date(t1 + 5000).toISOString(),
      item: {
        type: "tool_call",
        name: "shell",
        status: "failed",
        detail: {
          type: "shell",
          command: "node --test tests/v13.test.mjs",
          exitCode: 1,
          output: "# tests 12\n# pass 9\n# fail 3",
        },
      },
    },
    {
      turnId: "turn-2",
      timestamp: new Date(t2).toISOString(),
      item: {
        type: "tool_call",
        name: "edit",
        status: "completed",
        detail: { type: "edit", filePath: "server/matter/global-inbox.ts" },
      },
    },
    {
      turnId: "turn-2",
      timestamp: new Date(t2 + 5000).toISOString(),
      item: {
        type: "tool_call",
        name: "shell",
        status: "completed",
        detail: {
          type: "shell",
          command: "npm run typecheck && node --test tests/v13.test.mjs",
          exitCode: 0,
          output: "# tests 12\n# pass 12\n# fail 0",
        },
      },
    },
    {
      turnId: "turn-3",
      timestamp: new Date(t3).toISOString(),
      item: {
        type: "assistant_message",
        text: "全部改动与验证已收尾。",
      },
    },
  ];

  // Single-turn isolation remains strict when multiTurn is omitted/false
  const singleTurn = extractDeliverableEvidence({
    timelineEntries: entries,
    turnId: "turn-3",
  });
  assert.deepEqual(singleTurn.changedFiles, []);
  assert.deepEqual(singleTurn.commands, []);
  assert.equal(singleTurn.verificationStatus, "unverified");

  // Multi-turn with sinceMs excludes legacy turn-old, merges turn-1..3, and converges to passed
  const multiPassed = extractDeliverableEvidence({
    timelineEntries: entries,
    turnId: "turn-3",
    multiTurn: true,
    sinceMs: t1 - 60_000,
  });
  assert.deepEqual(multiPassed.changedFiles, [
    "server/matter/register.ts",
    "server/matter/global-inbox.ts",
  ]);
  assert.deepEqual(multiPassed.commands, [
    "node --test tests/v13.test.mjs",
    "npm run typecheck",
  ]);
  assert.equal(multiPassed.verificationStatus, "passed");
  assert.equal(multiPassed.testSummary, "12/12 passed");

  // Unrepaired failed category keeps verificationStatus === "failed"
  const unrepairedFail = extractDeliverableEvidence({
    timelineEntries: [
      {
        turnId: "t1",
        item: {
          type: "tool_call",
          name: "shell",
          status: "failed",
          detail: {
            type: "shell",
            command: "npm run typecheck",
            exitCode: 2,
            output: "server/a.ts(1,1): error TS2304: Cannot find name 'foo'.",
          },
        },
      },
      {
        turnId: "t2",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "node --test tests/a.test.mjs",
            exitCode: 0,
            output: "# tests 5\n# pass 5\n# fail 0",
          },
        },
      },
    ],
    multiTurn: true,
  });
  assert.equal(unrepairedFail.verificationStatus, "failed");

  // Later test failure without metrics clears stale passed metrics
  const regressedTest = extractDeliverableEvidence({
    timelineEntries: [
      {
        turnId: "t1",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "node --test tests/a.test.mjs",
            exitCode: 0,
            output: "# tests 8\n# pass 8\n# fail 0",
          },
        },
      },
      {
        turnId: "t2",
        item: {
          type: "tool_call",
          name: "shell",
          status: "failed",
          detail: {
            type: "shell",
            command: "node --test tests/a.test.mjs",
            exitCode: 1,
            output: "SyntaxError: Unexpected token",
          },
        },
      },
    ],
    multiTurn: true,
  });
  assert.equal(regressedTest.verificationStatus, "failed");
  assert.equal(regressedTest.testSummary, "tests failed");

  // mergeDeliverableEvidence deduplicates, enforces caps (20 files / 6 commands), and prioritizes failed > passed > unverified
  const evA = {
    changedFiles: Array.from({ length: 15 }, (_, idx) => `src/a-${idx}.ts`),
    commands: ["npm run typecheck", "npm test", "npm run lint", "npm run build"],
    testSummary: "20/20 passed",
    verificationStatus: "passed",
  };
  const evB = {
    changedFiles: ["src/a-0.ts", ...Array.from({ length: 10 }, (_, idx) => `src/b-${idx}.ts`)],
    commands: ["npm test", "pytest tests/api", "cargo test", "go test ./..."],
    testSummary: "8/10 passed (2 failed)",
    verificationStatus: "failed",
  };
  const evC = {
    changedFiles: ["README.md"],
    commands: [],
    testSummary: null,
    verificationStatus: "unverified",
  };
  const mergedFailed = mergeDeliverableEvidence([evA, evB, evC]);
  assert.equal(mergedFailed.changedFiles.length, 20);
  assert.equal(new Set(mergedFailed.changedFiles).size, 20);
  assert.equal(mergedFailed.commands.length, 6);
  assert.equal(new Set(mergedFailed.commands).size, 6);
  assert.equal(mergedFailed.verificationStatus, "failed");
  assert.equal(mergedFailed.testSummary, "8/10 passed (2 failed)");

  const mergedPassed = mergeDeliverableEvidence([evA, evC]);
  assert.equal(mergedPassed.verificationStatus, "passed");
  assert.equal(mergedPassed.testSummary, "20/20 passed");
});

// ──────────────────────────────────────────────────────────────────────────────
// Task A2: Bounded multi-turn collection, timeout protection, retry cap & payload passthrough
// ──────────────────────────────────────────────────────────────────────────────
test("A2: CompletionBatches 多轮有界分页采集 + 完成卡 payload 透传 evidence/resultId/isPeerWorkerGroup", async () => {
  const store = new MatterBoardStore({ persist: false });
  const lead = makeAgent("lead-1", {
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-1" },
  });
  const worker1 = makeAgent("w-1", {
    parentAgentId: "lead-1",
    title: "后端实现",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-1" },
  });
  const worker2 = makeAgent("w-2", {
    parentAgentId: "lead-1",
    title: "测试补齐",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-1" },
  });
  store.upsertAgentSessionMeta("lead-1", {
    workspaceId: "ws-a",
    role: "lead",
    labels: lead.labels,
  });

  const refetchOpts = [];
  const { paseo, appendedRows } = createMockPaseo([lead, worker1, worker2], {
    onTimelineRefetch(id, opts) {
      refetchOpts.push({ id, opts });
      if (id === "w-1") {
        if (opts.direction === "tail") {
          return {
            entries: [
              {
                seqStart: 10,
                seqEnd: 10,
                turnId: "w1-t2",
                item: {
                  type: "tool_call",
                  name: "shell",
                  status: "completed",
                  detail: {
                    type: "shell",
                    command: "npm run typecheck",
                    exitCode: 0,
                    output: "",
                  },
                },
              },
              {
                seqStart: 11,
                seqEnd: 11,
                turnId: "w1-t3",
                item: {
                  type: "assistant_message",
                  text: "已完成后端改动并验证通过。",
                },
              },
            ],
            hasOlder: true,
            startCursor: { epoch: "e1", seq: 10 },
          };
        }
        // Page 2 (direction: "before") returns earlier edit turn
        return {
          entries: [
            {
              seqStart: 5,
              seqEnd: 5,
              turnId: "w1-t1",
              item: {
                type: "tool_call",
                name: "edit",
                status: "completed",
                detail: { type: "edit", filePath: "server/matter/completion-batches.ts" },
              },
            },
            {
              seqStart: 6,
              seqEnd: 6,
              turnId: "w1-t1",
              item: {
                type: "assistant_message",
                text: "第一轮旧回复（绝不能泄漏为本轮 headline）",
              },
            },
          ],
          // Even if hasOlder is true, evidenceMaxPages=2 caps paging
          hasOlder: true,
          startCursor: { epoch: "e1", seq: 5 },
        };
      }
      if (id === "w-2") {
        return {
          entries: [
            {
              seqStart: 1,
              seqEnd: 1,
              turnId: "w2-t1",
              item: {
                type: "tool_call",
                name: "write",
                status: "completed",
                detail: { type: "write", filePath: "tests/v13-stage1-server.test.mjs" },
              },
            },
            {
              seqStart: 2,
              seqEnd: 2,
              turnId: "w2-t1",
              item: {
                type: "tool_call",
                name: "shell",
                status: "completed",
                detail: {
                  type: "shell",
                  command: "node --test tests/v13-stage1-server.test.mjs",
                  exitCode: 0,
                  output: "# tests 10\n# pass 10\n# fail 0",
                },
              },
            },
            {
              seqStart: 3,
              seqEnd: 3,
              turnId: "w2-t1",
              item: { type: "assistant_message", text: "10 个单测全部通过。" },
            },
          ],
          hasOlder: false,
          startCursor: null,
        };
      }
      return { entries: [], hasOlder: false, startCursor: null };
    },
  });

  const batches = new CompletionBatches(store, { persist: false });
  store.recordTurnBefore("w-1", "ws-a", "w1-t3");
  store.recordTurnBefore("w-2", "ws-a", "w2-t1");
  batches.start(worker1, paseo);
  batches.start(worker2, paseo);

  store.recordTurnAfter("w-1", "ws-a", { kind: "completed" }, "w1-t3");
  await batches.finish(worker1, paseo, { kind: "completed" });
  store.recordTurnAfter("w-2", "ws-a", { kind: "completed" }, "w2-t1");
  await batches.finish(worker2, paseo, { kind: "completed" });

  // w-1 fetched at most 2 pages (tail + before), never more
  const w1Refetches = refetchOpts.filter((item) => item.id === "w-1");
  assert.equal(w1Refetches.length, 2);
  assert.equal(w1Refetches[0].opts.limit, 6);
  assert.equal(w1Refetches[0].opts.wholeTurns, true);
  assert.equal(w1Refetches[1].opts.direction, "before");

  assert.equal(appendedRows.length, 1);
  const payload = subagentResultSchema.parse(appendedRows[0].row.data);
  assert.equal(payload.matterId, "mtr-1");
  assert.ok(payload.resultId);
  assert.equal(payload.isPeerWorkerGroup, false);
  assert.equal(payload.entries?.length, 2);

  const w1Entry = payload.entries.find((e) => e.agentId === "w-1");
  assert.ok(w1Entry?.resultId);
  assert.equal(w1Entry.headline, "已完成后端改动并验证通过。");
  assert.deepEqual(w1Entry.evidence?.changedFiles, ["server/matter/completion-batches.ts"]);
  assert.deepEqual(w1Entry.evidence?.commands, ["npm run typecheck"]);
  assert.equal(w1Entry.evidence?.verificationStatus, "passed");

  // Top-level aggregated evidence merges both workers
  assert.deepEqual(payload.evidence?.changedFiles, [
    "server/matter/completion-batches.ts",
    "tests/v13-stage1-server.test.mjs",
  ]);
  assert.deepEqual(payload.evidence?.commands, [
    "npm run typecheck",
    "node --test tests/v13-stage1-server.test.mjs",
  ]);
  assert.equal(payload.evidence?.verificationStatus, "passed");

  // Parallel peer workers under L0 (no shared lead) mark isPeerWorkerGroup = true
  const root = makeAgent("l0");
  const peer1 = makeAgent("peer-1", { parentAgentId: "l0" });
  const peer2 = makeAgent("peer-2", { parentAgentId: "l0" });
  const peerHost = createMockPaseo([root, peer1, peer2]);
  store.recordTurnBefore("peer-1", "ws-a", "pt1");
  store.recordTurnBefore("peer-2", "ws-a", "pt2");
  batches.start(peer1, peerHost.paseo);
  batches.start(peer2, peerHost.paseo);
  store.recordTurnAfter("peer-1", "ws-a", { kind: "completed" }, "pt1");
  await batches.finish(peer1, peerHost.paseo, { kind: "completed" });
  store.recordTurnAfter("peer-2", "ws-a", { kind: "completed" }, "pt2");
  await batches.finish(peer2, peerHost.paseo, { kind: "completed" });
  const peerPayload = subagentResultSchema.parse(peerHost.appendedRows[0].row.data);
  assert.equal(peerPayload.isPeerWorkerGroup, true);
});

test("A2: timeline.refetch 超时保护不挂死结算 & 重试退避封顶防无限循环并保留 Store v2 交付结果", async (t) => {
  withIsolatedPaseoHome(t);
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args));
  t.mock.method(console, "error", () => {});

  const store = new MatterBoardStore({ persist: true });
  await store.ensureLoaded();
  const worker = makeAgent("w-timeout", {
    parentAgentId: "l0",
    labels: { [MATTER_ID_LABEL]: "mtr-timeout" },
  });
  let nowMs = 1_000_000;
  let appendAttempts = 0;

  const { paseo } = createMockPaseo([makeAgent("l0"), worker], {
    onTimelineRefetch() {
      // Never resolves — tests timeout protection
      return new Promise(() => {});
    },
    async onTimelineAppend() {
      appendAttempts += 1;
      throw new Error("permanent parent timeline failure");
    },
  });

  const batches = new CompletionBatches(store, {
    persist: true,
    now: () => nowMs,
    timelineTimeoutMs: 40,
    maxRetries: 3,
    retryBackoffMs: 100,
  });

  store.recordTurnBefore("w-timeout", "ws-a", "turn-hung");
  batches.start(worker, paseo);
  store.recordTurnAfter("w-timeout", "ws-a", { kind: "completed" }, "turn-hung");

  const startWall = performance.now();
  await batches.finish(worker, paseo, { kind: "completed" });
  const elapsed = performance.now() - startWall;
  assert.ok(elapsed < 500, `Expected timeline timeout to prevent hang, took ${elapsed}ms`);
  assert.equal(appendAttempts, 1);
  assert.equal(batches.getPendingFlushBatchIds().length, 1);

  // Backoff gates early sweep (< 100ms)
  nowMs += 50;
  await batches.sweep(nowMs, paseo);
  assert.equal(appendAttempts, 1);

  // Attempt 2 at +100ms fails -> next backoff is 200ms
  nowMs += 60;
  await batches.sweep(nowMs, paseo);
  assert.equal(appendAttempts, 2);
  assert.equal(batches.getPendingFlushBatchIds().length, 1);

  // Backoff gates early sweep (< 200ms)
  nowMs += 150;
  await batches.sweep(nowMs, paseo);
  assert.equal(appendAttempts, 2);

  // Attempt 3 hits maxRetries=3 -> drops batch, logs warning, preserves DeliveryResult, clears disk
  nowMs += 100;
  await batches.sweep(nowMs, paseo);
  assert.equal(appendAttempts, 3);
  assert.equal(batches.getPendingFlushBatchIds().length, 0);
  assert.equal(batches.hasPendingBatches(), false);
  assert.ok(warnings.some((args) => String(args[0]).includes("batch dropped after max retries")));
  assert.equal(store.getResultsForMatter("mtr-timeout").length, 1);

  // Disk persisted empty pendingFlush and further sweeps do nothing
  const persisted = JSON.parse(readFileSync(pendingCompletionBatchesFilePath(), "utf8"));
  assert.deepEqual(persisted.pendingFlush, []);
  nowMs += 10_000;
  await batches.sweep(nowMs, paseo);
  assert.equal(appendAttempts, 3);

  await batches.dispose();
  await store.flushSave();
  store.dispose();
});

// ──────────────────────────────────────────────────────────────────────────────
// Task B1: live-activity silence + Global Inbox debounce + keep-alive reconcile
// ──────────────────────────────────────────────────────────────────────────────
test("B1: live-activity 绝不触发 Global Inbox 重算，默认防抖合并 burst，且仅开 Global Inbox 时断线保活与定时对账生效", async () => {
  const root = makeAgent("l0", { workspaceId: "ws-a" });
  const worker = makeAgent("w-live", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    status: "running",
    activeTurn: { turnId: "t-live" },
  });
  let streamListener = null;
  const { paseo, agents, counters } = createMockPaseo([root, worker], {
    onTimelineSubscribe(_id, listener) {
      streamListener = listener;
      const unsub = () => {
        streamListener = null;
      };
      unsub.ready = Promise.resolve();
      return unsub;
    },
  });

  const { server, rpcs } = createMockServer();
  const store = new MatterBoardStore({ persist: false });
  const dispose = registerMatterBoardServer(server, store, {
    debounceMs: 15,
    globalInboxDebounceMs: 60,
    activeReconcileIntervalMs: 35,
    recentIdleReconcileIntervalMs: 35,
  });

  try {
    const boardPushes = [];
    const inboxPushes = [];
    const boardAc = new AbortController();
    const inboxAc = new AbortController();

    const unsubBoard = await rpcs.get(boardSubscribeContract.name)(
      { workspaceId: "ws-a", focusedAgentId: "l0" },
      { paseo, signal: boardAc.signal, async push(snap) { boardPushes.push(snap); } },
    );
    const unsubInbox = await rpcs.get(boardGlobalInboxSubscribeContract.name)(
      {},
      { paseo, signal: inboxAc.signal, async push(snap) { inboxPushes.push(snap); } },
    );
    assert.equal(inboxPushes.length, 1);

    const listBeforeActivity = counters.listCalls;
    // Emit burst of live-activity events on the running worker timeline
    assert.ok(streamListener, "Expected LiveActivityStreamTracker to subscribe to running worker");
    for (let idx = 0; idx < 5; idx += 1) {
      streamListener({
        event: {
          type: "timeline",
          turnId: "t-live",
          item: {
            type: "tool_call",
            name: "shell",
            status: "running",
            detail: { type: "shell", command: `npm test -- step-${idx}` },
          },
        },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    // Workspace board gets updated, Global Inbox MUST NOT have been pushed again
    assert.ok(boardPushes.length >= 2);
    assert.equal(inboxPushes.length, 1);
    assert.ok(
      counters.listCalls <= listBeforeActivity + 2,
      `live-activity should not trigger global inbox full scans (listCalls=${counters.listCalls})`,
    );

    // Unsubscribe workspace board, keeping ONLY Global Inbox subscriber alive!
    unsubBoard();
    // Mutate host agent state to error so periodic reconcile detects it without workspace subscribers
    agents.set("w-live", {
      ...worker,
      status: "error",
      attentionReason: "error",
      lastError: "Out of memory",
      activeTurn: null,
      updatedAt: "2026-12-28T03:00:00.000Z",
    });

    // Wait for adaptive reconcile (35ms) + globalInboxDebounceMs (60ms)
    const deadline = Date.now() + 500;
    while (inboxPushes.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(
      inboxPushes.length >= 2,
      "Global-inbox-only subscription must keep adaptive reconcile alive and push updates",
    );
    assert.equal(inboxPushes.at(-1).items[0]?.kind, "error");
    assert.equal(inboxPushes.at(-1).items[0]?.agentId, "w-live");

    // Review evidence changes bump Global Inbox digest & revision
    const inboxCountBeforeReview = inboxPushes.length;
    const reviewAgent = makeAgent("w-rev-digest", {
      workspaceId: "ws-a",
      parentAgentId: "l0",
      title: "待验收摘要变化测试",
      attentionReason: "finished",
      labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-digest" },
    });
    agents.set("w-rev-digest", reviewAgent);
    store.upsertMatter("mtr-digest", {
      workspaceId: "ws-a",
      matterId: "mtr-digest",
      agentId: "w-rev-digest",
      title: "待验收摘要变化测试",
      summary: "初次交付",
      reportedStatus: "review",
      reportedAt: "2026-12-28T03:05:00.000Z",
    });
    store.recordDeliveryResult({
      resultId: "res-digest-1",
      matterId: "mtr-digest",
      batchId: "batch-digest-1",
      agentId: "w-rev-digest",
      workspaceId: "ws-a",
      title: "待验收摘要变化测试",
      provider: "codex",
      model: null,
      outcome: "completed",
      headline: "初次交付",
      excerpt: "初次交付",
      durationMs: 500,
      finishedAt: "2026-12-28T03:05:00.000Z",
      acceptedAt: null,
      evidence: {
        changedFiles: ["a.ts"],
        commands: ["node --test"],
        testSummary: "1/2 passed (1 failed)",
        verificationStatus: "failed",
      },
    });
    const revDeadline = Date.now() + 400;
    while (
      !inboxPushes.slice(inboxCountBeforeReview).some((s) => s.items.some((i) => i.itemId === "review:mtr-digest")) &&
      Date.now() < revDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const firstRevSnap = inboxPushes.at(-1);
    const firstRevItem = firstRevSnap.items.find((i) => i.itemId === "review:mtr-digest");
    assert.equal(firstRevItem?.verificationStatus, "failed");
    assert.equal(firstRevItem?.changedFileCount, 1);

    const revBeforeUpgrade = firstRevSnap.revision;
    store.recordDeliveryResult({
      resultId: "res-digest-2",
      matterId: "mtr-digest",
      batchId: "batch-digest-2",
      agentId: "w-rev-digest",
      workspaceId: "ws-a",
      title: "待验收摘要变化测试",
      provider: "codex",
      model: null,
      outcome: "completed",
      headline: "补测通过",
      excerpt: "补测通过",
      durationMs: 600,
      finishedAt: "2026-12-28T03:06:00.000Z",
      acceptedAt: null,
      evidence: {
        changedFiles: ["a.ts", "b.ts"],
        commands: ["node --test"],
        testSummary: "2/2 passed",
        verificationStatus: "passed",
      },
    });
    const upgradeDeadline = Date.now() + 400;
    while (
      inboxPushes.at(-1).items.find((i) => i.itemId === "review:mtr-digest")?.verificationStatus !== "passed" &&
      Date.now() < upgradeDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const upgradedSnap = inboxPushes.at(-1);
    const upgradedItem = upgradedSnap.items.find((i) => i.itemId === "review:mtr-digest");
    assert.ok(upgradedSnap.revision > revBeforeUpgrade);
    assert.equal(upgradedItem?.verificationStatus, "passed");
    assert.equal(upgradedItem?.changedFileCount, 2);
    assert.equal(upgradedItem?.testSummary, "2/2 passed");

    // Unsubscribing Global Inbox stops periodic reconcile completely
    unsubInbox();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const listAfterUnsub = counters.listCalls;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(counters.listCalls, listAfterUnsub);
  } finally {
    await dispose();
  }
});

test("B1-burst: Global Inbox 突发高频事件通过防抖平滑合并为单次推送", async () => {
  const root = makeAgent("l0", { workspaceId: "ws-burst" });
  const worker = makeAgent("w-burst", {
    workspaceId: "ws-burst",
    parentAgentId: "l0",
    status: "idle",
  });
  const { paseo, agents, counters } = createMockPaseo([root, worker]);
  const { server, rpcs, fireHook } = createMockServer();
  const store = new MatterBoardStore({ persist: false });
  const dispose = registerMatterBoardServer(server, store, {
    globalInboxDebounceMs: 60,
    globalInboxBurstDebounceMs: 90,
  });

  try {
    const pushes = [];
    const ac = new AbortController();
    const unsub = await rpcs.get(boardGlobalInboxSubscribeContract.name)(
      {},
      { paseo, signal: ac.signal, async push(snap) { pushes.push(snap); } },
    );
    assert.equal(pushes.length, 1);
    const listBeforeBurst = counters.listCalls;

    // Emit 6 rapid permission/state events within a few milliseconds
    for (let idx = 1; idx <= 6; idx += 1) {
      const updated = {
        ...worker,
        attentionReason: "permission",
        pendingPermissions: [
          { id: `p-${idx}`, provider: "codex", name: "bash", title: `Step ${idx}`, description: "ls", kind: "tool" },
        ],
        updatedAt: `2026-12-28T03:00:0${idx}.000Z`,
      };
      agents.set("w-burst", updated);
      await fireHook(
        "agent.permission.before",
        { agent: updated, request: updated.pendingPermissions[0] },
        { paseo },
      );
    }

    // Before debounce window elapses, no push yet
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(pushes.length, 1);

    // After burst debounce elapses, all 6 events coalesce into exactly 1 push
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(pushes.length, 2);
    assert.equal(pushes[1].items[0]?.permissionId, "p-6");
    assert.equal(counters.listCalls, listBeforeBurst + 1);

    unsub();
  } finally {
    await dispose();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// Task B2: Global Inbox review items, priority ordering & archived-workspace skip benchmark
// ──────────────────────────────────────────────────────────────────────────────
test("B2: Global Inbox 纳入 review 事项（approval > error > decision > review）并跳过纯归档空仓且复用 hostCache", async () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("l0", { workspaceId: "ws-live" });
  const approvalAgent = makeAgent("a-approval", {
    workspaceId: "ws-live",
    parentAgentId: "l0",
    title: "待审批任务",
    attentionReason: "permission",
    pendingPermissions: [
      { id: "p-1", provider: "codex", name: "bash", title: "Run command", description: "ls", kind: "tool" },
    ],
    updatedAt: "2026-12-28T01:00:00.000Z",
  });
  const errorAgent = makeAgent("a-error", {
    workspaceId: "ws-live",
    parentAgentId: "l0",
    title: "异常任务",
    status: "error",
    attentionReason: "error",
    lastError: "Compile error",
    updatedAt: "2026-12-28T02:00:00.000Z",
  });
  const decisionAgent = makeAgent("a-decision", {
    workspaceId: "ws-live",
    parentAgentId: "l0",
    title: "待决策任务",
    updatedAt: "2026-12-28T03:00:00.000Z",
  });
  store.upsertMatter("a-decision", {
    workspaceId: "ws-live",
    reportedStatus: "waiting_user",
    needsUser: true,
    needsUserReason: "确认发布窗口",
    reportedAt: "2026-12-28T03:00:00.000Z",
  });
  const reviewAgent = makeAgent("a-review", {
    workspaceId: "ws-live",
    parentAgentId: "l0",
    title: "待验收任务",
    attentionReason: "finished",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-review" },
    updatedAt: "2026-12-28T04:00:00.000Z",
  });
  store.upsertMatter("mtr-review", {
    workspaceId: "ws-live",
    matterId: "mtr-review",
    agentId: "a-review",
    title: "待验收任务",
    summary: "已完成服务端优化并跑通全部单测",
    reportedStatus: "review",
    reportedAt: "2026-12-28T04:00:00.000Z",
  });
  store.recordDeliveryResult({
    resultId: "res-review-1",
    matterId: "mtr-review",
    batchId: "batch-review-1",
    agentId: "a-review",
    workspaceId: "ws-live",
    title: "待验收任务",
    provider: "codex",
    model: null,
    outcome: "completed",
    headline: "已完成服务端优化",
    excerpt: "已完成服务端优化并跑通全部单测",
    durationMs: 1200,
    finishedAt: "2026-12-28T04:00:00.000Z",
    acceptedAt: null,
    evidence: {
      changedFiles: ["server/matter/global-inbox.ts", "server/matter/register.ts"],
      commands: ["npm run typecheck", "node --test"],
      testSummary: "48/48 passed",
      verificationStatus: "passed",
    },
  });

  // Add 60 pure-archived empty workspaces (4 archived agents each = 240 archived agents)
  const archivedAgents = [];
  for (let wsIdx = 0; wsIdx < 60; wsIdx += 1) {
    const wsId = `ws-arch-${String(wsIdx).padStart(2, "0")}`;
    for (let aIdx = 0; aIdx < 4; aIdx += 1) {
      archivedAgents.push(
        makeAgent(`arch-${wsIdx}-${aIdx}`, {
          workspaceId: wsId,
          archivedAt: "2026-12-20T00:00:00.000Z",
          status: "closed",
        }),
      );
    }
  }

  const initialAgents = [root, approvalAgent, errorAgent, decisionAgent, reviewAgent, ...archivedAgents];
  const { paseo } = createMockPaseo(initialAgents, {
    subscribeAgents() {
      const unsub = () => {};
      unsub.ready = Promise.resolve();
      return unsub;
    },
  });
  const hostCache = new HostAgentDirectoryCache();
  await hostCache.ensureReady(paseo);
  assert.equal(hostCache.isLiveSubscribed(), true);
  const allAgents = hostCache.getAllAgents();

  const scopedCalls = [];
  const origGetScoped = hostCache.getScopedBoardAgents.bind(hostCache);
  hostCache.getScopedBoardAgents = (wsId) => {
    scopedCalls.push(wsId);
    return origGetScoped(wsId);
  };

  try {
    const startMs = performance.now();
    const snapshot = buildGlobalInboxSnapshot({
      allAgents,
      store,
      revision: 3,
      nowIso: "2026-12-28T05:00:00.000Z",
      hostCache,
    });
    const elapsedMs = performance.now() - startMs;

    globalInboxSnapshotSchema.parse(snapshot);

    // Pure-archived empty workspaces skipped completely: getScopedBoardAgents called ONLY for ws-live!
    assert.deepEqual(scopedCalls, ["ws-live"]);
    assert.deepEqual(
      snapshot.workspaces.map((ws) => ws.workspaceId),
      ["ws-live"],
    );
    assert.ok(elapsedMs < 50, `Expected fast skip over 60 archived workspaces, took ${elapsedMs.toFixed(2)}ms`);

    // Strict priority order: approval > error > decision > review (even though review is newest)
    assert.deepEqual(
      snapshot.items.map((item) => [item.kind, item.agentId]),
      [
        ["approval", "a-approval"],
        ["error", "a-error"],
        ["decision", "a-decision"],
        ["review", "a-review"],
      ],
    );
    const reviewItem = snapshot.items[3];
    assert.equal(reviewItem.itemId, "review:mtr-review");
    assert.ok(reviewItem.resolutionToken);
    assert.equal(reviewItem.verificationStatus, "passed");
    assert.equal(reviewItem.changedFileCount, 2);
    assert.equal(reviewItem.testSummary, "48/48 passed");
    assert.equal(reviewItem.isPeerWorkerGroup, false);
    assert.equal(reviewItem.summary, "已完成服务端优化并跑通全部单测");
  } finally {
    hostCache.dispose();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// Task B3: Smart notifications (approval, error, review, decision) + dedup/throttle + best-effort
// ──────────────────────────────────────────────────────────────────────────────
test("B3: 智能通知覆盖 approval/error/review/decision 四类场景，按 (target, kind, token) 去重节流且异常静默降级", async () => {
  // Unit test MatterNotificationDispatcher TTL + capacity cap + throwing sender
  let mockNow = 10_000;
  const sentUnit = [];
  const dispatcher = new MatterNotificationDispatcher({
    now: () => mockNow,
    ttlMs: 120_000,
    maxEntries: 3,
    notifications: {
      async send(payload) {
        sentUnit.push(payload);
        return { status: "sent", notificationId: "n1" };
      },
    },
  });
  const r1 = await dispatcher.dispatch({
    targetId: "a1",
    kind: "approval",
    token: "req-1",
    title: "审批",
    body: "bash",
  });
  assert.equal(r1.dispatched, true);
  const rDup = await dispatcher.dispatch({
    targetId: "a1",
    kind: "approval",
    token: "req-1",
    title: "审批",
    body: "bash",
  });
  assert.equal(rDup.dispatched, false);
  assert.equal(rDup.reason, "deduplicated");
  assert.equal(sentUnit.length, 1);

  // After TTL expires, same tuple can send again
  mockNow += 120_001;
  const rAfterTtl = await dispatcher.dispatch({
    targetId: "a1",
    kind: "approval",
    token: "req-1",
    title: "审批",
    body: "bash",
  });
  assert.equal(rAfterTtl.dispatched, true);
  assert.equal(sentUnit.length, 2);

  // Capacity cap bounds memory (maxEntries = 3)
  for (let idx = 0; idx < 6; idx += 1) {
    await dispatcher.dispatch({
      targetId: `t-${idx}`,
      kind: "error",
      token: `tok-${idx}`,
      title: "err",
      body: "boom",
    });
  }
  assert.equal(dispatcher.getTrackedCount(), 3);

  // End-to-end via registerMatterBoardServer hooks (approval, error, review via batch settlement)
  const root = makeAgent("l0");
  const workerOk = makeAgent("w-ok", {
    parentAgentId: "l0",
    title: "正常子代理",
    labels: { [MATTER_ID_LABEL]: "mtr-ok" },
  });
  const workerErr = makeAgent("w-err", {
    parentAgentId: "l0",
    title: "异常子代理",
  });
  const leadOk = makeAgent("lead-ok", {
    parentAgentId: "l0",
    title: "负责人子代理",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-ok" },
  });
  const { paseo } = createMockPaseo([root, workerOk, workerErr, leadOk], {
    onTimelineRefetch(id) {
      if (id === "w-ok") {
        return {
          entries: [
            {
              turnId: "t-ok",
              item: {
                type: "tool_call",
                name: "shell",
                status: "completed",
                detail: { type: "shell", command: "node --test", exitCode: 0, output: "# tests 4\n# pass 4\n# fail 0" },
              },
            },
            { turnId: "t-ok", item: { type: "assistant_message", text: "交付完成" } },
          ],
        };
      }
      return { entries: [] };
    },
  });

  const { server, fireHook, notificationsSent } = createMockServer();
  const store = new MatterBoardStore({ persist: false });
  const dispose = registerMatterBoardServer(server, store, { debounceMs: 10 });
  const mockToolContext = (agent) => ({ agent, paseo, notifications: server.notifications });
  try {
    // 1. Approval notification (+ duplicate suppressed)
    const permReq = { id: "perm-99", title: "Run shell", name: "bash", description: "rm -rf build" };
    await fireHook("agent.permission.before", { agent: workerOk, request: permReq }, { paseo });
    await fireHook("agent.permission.before", { agent: workerOk, request: permReq }, { paseo });
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "approval").length, 1);

    // 2. Error notification on failed turn
    await fireHook("agent.turn.before", { agent: workerErr, turnId: "t-fail" }, { paseo });
    await fireHook(
      "agent.turn.after",
      { agent: workerErr, turnId: "t-fail", outcome: { kind: "failed", error: { message: "Test crashed" } } },
      { paseo },
    );
    const errNotifs = notificationsSent.filter((n) => n.data?.kind === "error");
    assert.equal(errNotifs.length, 1);
    assert.match(errNotifs[0].title, /异常子代理/);
    // Failed batch settlement must NOT emit a review notification
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 0);

    // 3. Review notification on successful batch settlement
    await fireHook("agent.turn.before", { agent: workerOk, turnId: "t-ok" }, { paseo });
    await fireHook(
      "agent.turn.after",
      { agent: workerOk, turnId: "t-ok", outcome: { kind: "completed" } },
      { paseo },
    );
    const reviewNotifs = notificationsSent.filter((n) => n.data?.kind === "review");
    assert.equal(reviewNotifs.length, 1);
    assert.match(reviewNotifs[0].body, /4\/4 passed/);

    // 4. matter_update tool triggers decision (needsUser) and review notifications with dedup
    const openResult = await fireHook(
      "agent.open.before",
      {
        request: {
          agentId: leadOk.id,
          workspaceId: leadOk.workspaceId,
          parentAgentId: leadOk.parentAgentId,
          title: leadOk.title,
          provider: leadOk.provider,
          labels: leadOk.labels,
          capabilities: { tools: true, appendSystemPrompt: false },
          tools: [],
        },
      },
      mockToolContext(leadOk),
    );
    const matterUpdateTool = openResult?.tools?.find((t) => t.name === "matter_update");
    assert.ok(matterUpdateTool, "Expected matter_update tool registered via agent.open.before");

    await matterUpdateTool.execute(
      {
        status: "waiting_user",
        needsUser: true,
        needsUserReason: "确认是否启用新索引",
      },
      mockToolContext(leadOk),
    );
    // Repeat identical needsUser reason -> deduplicated
    await matterUpdateTool.execute(
      {
        status: "waiting_user",
        needsUser: true,
        needsUserReason: "确认是否启用新索引",
      },
      mockToolContext(leadOk),
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "decision").length, 1);

    const reviewCountBeforeTool = notificationsSent.filter((n) => n.data?.kind === "review").length;
    await matterUpdateTool.execute(
      { status: "review", summary: "已补齐全部验证证据，等待验收" },
      mockToolContext(leadOk),
    );
    assert.equal(
      notificationsSent.filter((n) => n.data?.kind === "review").length,
      reviewCountBeforeTool + 1,
    );
  } finally {
    await dispose();
  }

  // Best-effort degradation: missing server.notifications or throwing send never throws
  const noNotifMock = createMockServer({ omitNotifications: true });
  const disposeNoNotif = registerMatterBoardServer(noNotifMock.server, new MatterBoardStore({ persist: false }));
  try {
    await noNotifMock.fireHook(
      "agent.permission.before",
      { agent: workerOk, request: { id: "perm-missing", name: "bash" } },
      { paseo },
    );
  } finally {
    await disposeNoNotif();
  }

  const throwingMock = createMockServer({
    onNotificationSend() {
      throw new Error("notification transport down");
    },
  });
  const disposeThrow = registerMatterBoardServer(throwingMock.server, new MatterBoardStore({ persist: false }));
  try {
    await throwingMock.fireHook(
      "agent.permission.before",
      { agent: workerOk, request: { id: "perm-throw", name: "bash" } },
      { paseo },
    );
  } finally {
    await disposeThrow();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// Task B4: Cross-workspace permission approval boundary & dirty propagation
// ──────────────────────────────────────────────────────────────────────────────
test("B4: 跨仓子代理审批支持目标仓与父工作区双入口且联动标脏，无关工作区伪造请求严格返回 sessionMissing", async () => {
  const rootParent = makeAgent("l0-parent", { workspaceId: "ws-parent" });
  const leadParent = makeAgent("lead-parent", {
    workspaceId: "ws-parent",
    parentAgentId: "l0-parent",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-cross" },
  });
  const crossWorker = makeAgent("w-cross", {
    workspaceId: "ws-child",
    parentAgentId: "lead-parent",
    status: "running",
    attentionReason: "permission",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-cross" },
    pendingPermissions: [
      {
        id: "req-cross-1",
        provider: "codex",
        name: "bash",
        title: "Run migration",
        description: "npm run migrate",
        kind: "tool",
      },
      {
        id: "req-cross-2",
        provider: "codex",
        name: "bash",
        title: "Run tests",
        description: "npm test",
        kind: "tool",
      },
    ],
  });
  const unrelated = makeAgent("other-root", { workspaceId: "ws-evil" });

  const { paseo, permissionResponses } = createMockPaseo([
    rootParent,
    leadParent,
    crossWorker,
    unrelated,
  ]);
  const { server, rpcs } = createMockServer();
  const store = new MatterBoardStore({ persist: false });
  const builtWorkspaces = [];
  const dispose = registerMatterBoardServer(server, store, {
    debounceMs: 10,
    onSnapshotBuilt(wsId) {
      builtWorkspaces.push(wsId);
    },
  });

  try {
    const parentPushes = [];
    const childPushes = [];
    const inboxPushes = [];
    const ac = new AbortController();

    const unsubParent = await rpcs.get(boardSubscribeContract.name)(
      { workspaceId: "ws-parent", focusedAgentId: "l0-parent" },
      { paseo, signal: ac.signal, async push(snap) { parentPushes.push(snap); } },
    );
    const unsubChild = await rpcs.get(boardSubscribeContract.name)(
      { workspaceId: "ws-child", focusedAgentId: null },
      { paseo, signal: ac.signal, async push(snap) { childPushes.push(snap); } },
    );
    const unsubInbox = await rpcs.get(boardGlobalInboxSubscribeContract.name)(
      {},
      { paseo, signal: ac.signal, async push(snap) { inboxPushes.push(snap); } },
    );

    // 1. Forged request from unrelated workspace strictly rejected with sessionMissing
    const forged = await rpcs.get(boardRespondPermissionRpc.name)(
      {
        workspaceId: "ws-evil",
        agentId: "w-cross",
        requestId: "req-cross-1",
        behavior: "allow",
      },
      { paseo },
    );
    assert.equal(forged.ok, false);
    assert.equal(forged.issue, "sessionMissing");
    assert.equal(permissionResponses.length, 0);

    // 2. Approve via parent workspace (ws-parent) succeeds and marks both parent + child + inbox dirty
    const viaParent = await rpcs.get(boardRespondPermissionRpc.name)(
      {
        workspaceId: "ws-parent",
        agentId: "w-cross",
        requestId: "req-cross-1",
        behavior: "allow",
        expectedLabel: "Run migration",
      },
      { paseo },
    );
    assert.equal(viaParent.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(parentPushes.length >= 2, "Parent workspace should receive refreshed snapshot");
    assert.ok(inboxPushes.length >= 2, "Global inbox should receive refreshed snapshot");

    // 3. Approve second request via targetWorkspaceId (ws-child) succeeds and clears all permissions
    const parentCountBefore = parentPushes.length;
    const childBuiltBefore = builtWorkspaces.filter((ws) => ws === "ws-child").length;
    const viaTarget = await rpcs.get(boardRespondPermissionRpc.name)(
      {
        workspaceId: "ws-child",
        agentId: "w-cross",
        requestId: "req-cross-2",
        behavior: "allow",
        expectedLabel: "Run tests",
      },
      { paseo },
    );
    assert.equal(viaTarget.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(parentPushes.length > parentCountBefore, "Parent workspace dirty after targetWorkspaceId approval");
    assert.ok(
      builtWorkspaces.filter((ws) => ws === "ws-child").length > childBuiltBefore,
      "Target workspace dirty and rebuilt after targetWorkspaceId approval",
    );
    const finalInbox = await rpcs.get(boardGlobalInboxRpc.name)({}, { paseo });
    assert.equal(finalInbox.items.filter((i) => i.kind === "approval").length, 0);

    unsubParent();
    unsubChild();
    unsubInbox();
  } finally {
    await dispose();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// CR Regression Suite (2 P1 + 4 P2)
// ──────────────────────────────────────────────────────────────────────────────
test("CR-1: 消除 L1 标准交付双通知、静默 L2->L1 内部批次通知、修复 matter_update review 相同摘要去重与 hasRecent 冷却", async () => {
  // 1. Unit test MatterNotificationDispatcher.hasRecent(kind, targetId)
  let mockNow = 50_000;
  const unitSent = [];
  const dispatcher = new MatterNotificationDispatcher({
    now: () => mockNow,
    ttlMs: 60_000,
    notifications: {
      async send(payload) {
        unitSent.push(payload);
        return { status: "sent", notificationId: `u-${unitSent.length}` };
      },
    },
  });
  assert.equal(dispatcher.hasRecent("review", "mtr-cool"), false);
  await dispatcher.dispatch({
    targetId: "mtr-cool",
    kind: "review",
    token: "tok-a",
    title: "交付待验收",
    body: "完成",
  });
  assert.equal(dispatcher.hasRecent("review", "mtr-cool"), true);
  assert.equal(dispatcher.hasRecent("decision", "mtr-cool"), false);
  mockNow += 60_001;
  assert.equal(dispatcher.hasRecent("review", "mtr-cool"), false);

  // 2. End-to-end via registerMatterBoardServer
  const root = makeAgent("l0-cr1");
  const lead = makeAgent("lead-cr1", {
    parentAgentId: "l0-cr1",
    title: "L1 负责人",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-cr1" },
  });
  const l2Worker = makeAgent("w-l2-cr1", {
    parentAgentId: "lead-cr1",
    title: "L2 执行子代理",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-cr1" },
  });
  const metaOnlyLead = makeAgent("lead-meta-only", {
    parentAgentId: "l0-cr1",
    title: "仅 sessionMeta 标 lead 的父会话",
  });
  const l2UnderMetaLead = makeAgent("w-l2-meta", {
    parentAgentId: "lead-meta-only",
    title: "L2 经 sessionMeta 识别父 lead",
  });
  const soloA = makeAgent("solo-a", {
    parentAgentId: "l0-cr1",
    title: "直派单成员 A",
    labels: { [MATTER_ROLE_LABEL]: "lead" },
  });
  const soloB = makeAgent("solo-b", {
    parentAgentId: "l0-cr1",
    title: "直派单成员 B",
  });

  const { paseo } = createMockPaseo([root, lead, l2Worker, metaOnlyLead, l2UnderMetaLead, soloA, soloB], {
    onTimelineRefetch(id) {
      return {
        entries: [{ turnId: `t-${id}`, item: { type: "assistant_message", text: `${id} 交付完成` } }],
      };
    },
  });

  const { server, fireHook, notificationsSent } = createMockServer();
  const store = new MatterBoardStore({ persist: false });
  store.upsertMatter("mtr-cr1", {
    workspaceId: "ws-a",
    matterId: "mtr-cr1",
    agentId: "lead-cr1",
    leadAgentId: "lead-cr1",
    title: "L1 负责人",
  });
  store.linkAgentToMatter("lead-cr1", "mtr-cr1");
  store.upsertAgentSessionMeta("lead-meta-only", {
    workspaceId: "ws-a",
    labels: { [MATTER_ROLE_LABEL]: "lead" },
  });
  const hostCache = new HostAgentDirectoryCache();
  hostCache.replaceAll([root, lead, l2Worker, metaOnlyLead, l2UnderMetaLead, soloA, soloB]);
  const dispose = registerMatterBoardServer(server, store, { debounceMs: 10, hostCache });
  const toolCtx = (agent) => ({ agent, paseo, notifications: server.notifications });

  try {
    // 2a. L2 -> L1 internal batch settlement must NOT send user-facing review notification (both hostCache & sessionMeta)
    await fireHook("agent.turn.before", { agent: l2Worker, turnId: "t-w-l2-cr1" }, { paseo });
    await fireHook(
      "agent.turn.after",
      { agent: l2Worker, turnId: "t-w-l2-cr1", outcome: { kind: "completed" } },
      { paseo },
    );
    await fireHook("agent.turn.before", { agent: l2UnderMetaLead, turnId: "t-w-l2-meta" }, { paseo });
    await fireHook(
      "agent.turn.after",
      { agent: l2UnderMetaLead, turnId: "t-w-l2-meta", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 0);

    // 2b. Standard L1 delivery: matter_update(review) x2 with same summary -> 1 notif; then L1 turn ends -> still 1 notif!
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
    const leadUpdateTool = openLead?.tools?.find((tool) => tool.name === "matter_update");
    assert.ok(leadUpdateTool);

    await fireHook("agent.turn.before", { agent: lead, turnId: "t-lead-cr1" }, { paseo });
    await leadUpdateTool.execute(
      { status: "review", summary: "全部验证通过，等待验收" },
      toolCtx(lead),
    );
    // Repeated report with same summary (even with extra whitespace and incremented reportRevision) -> deduplicated
    await leadUpdateTool.execute(
      { status: "review", summary: "  全部验证通过，等待验收  " },
      toolCtx(lead),
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 1);
    assert.match(notificationsSent[0].key, /^matter-review:mtr-cr1:/);

    // L1 turn finishes and triggers onBatchSettled under L0 -> suppressed because recent review already sent for mtr-cr1
    await fireHook(
      "agent.turn.after",
      { agent: lead, turnId: "t-lead-cr1", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 1);

    // 2c. Solo worker without matterId: matter_update(review) + turn end -> only 1 notif; sibling soloB still gets its own notif
    const openSoloA = await fireHook(
      "agent.open.before",
      {
        request: {
          agentId: soloA.id,
          workspaceId: soloA.workspaceId,
          parentAgentId: soloA.parentAgentId,
          title: soloA.title,
          provider: soloA.provider,
          labels: soloA.labels,
          capabilities: { tools: true, appendSystemPrompt: false },
          tools: [],
        },
      },
      toolCtx(soloA),
    );
    const soloAUpdateTool = openSoloA?.tools?.find((tool) => tool.name === "matter_update");
    assert.ok(soloAUpdateTool);

    await fireHook("agent.turn.before", { agent: soloA, turnId: "t-solo-a" }, { paseo });
    await soloAUpdateTool.execute({ status: "review", summary: "直派 A 完成" }, toolCtx(soloA));
    await fireHook(
      "agent.turn.after",
      { agent: soloA, turnId: "t-solo-a", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 2);

    await fireHook("agent.turn.before", { agent: soloB, turnId: "t-solo-b" }, { paseo });
    await fireHook(
      "agent.turn.after",
      { agent: soloB, turnId: "t-solo-b", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(notificationsSent.filter((n) => n.data?.kind === "review").length, 3);
  } finally {
    await dispose();
    hostCache.dispose();
  }
});

test("CR-2: buildGlobalInboxSnapshot 纳入跨仓活跃子代理的祖先工作区（含已归档根会话、sessionMeta 与环路防护）", () => {
  const store = new MatterBoardStore({ persist: false });
  // Pin ws-root to an archived root session to simulate "pinned root archived + cross-workspace active subagent"
  store.setWorkspacePrefs("ws-root", {
    viewMode: "root",
    selectedRootAgentId: "l0-archived",
  });

  // Archived root in ws-root with an active cross-workspace child in ws-child
  const archivedRoot = makeAgent("l0-archived", {
    workspaceId: "ws-root",
    archivedAt: "2026-12-20T00:00:00.000Z",
    status: "closed",
  });
  const crossChild = makeAgent("w-cross-live", {
    workspaceId: "ws-child",
    parentAgentId: "l0-archived",
    status: "running",
    attentionReason: "permission",
    pendingPermissions: [
      {
        id: "perm-cross-arch",
        provider: "codex",
        name: "bash",
        title: "Run check",
        description: "npm test",
        kind: "tool",
      },
    ],
  });

  // Multi-hop via labels + sessionMeta + cyclic parent references must not hang
  store.upsertAgentSessionMeta("meta-ancestor", {
    workspaceId: "ws-meta-root",
    labels: { [MATTER_ROOT_AGENT_ID_LABEL]: "cycle-a" },
  });
  const cycleA = makeAgent("cycle-a", {
    workspaceId: "ws-cycle",
    parentAgentId: "cycle-b",
    labels: {
      [MATTER_PARENT_LEAD_ID_LABEL]: "meta-ancestor",
      [MATTER_ROOT_AGENT_ID_LABEL]: "cycle-b",
    },
    status: "running",
  });
  const cycleB = makeAgent("cycle-b", {
    workspaceId: "ws-cycle",
    parentAgentId: "cycle-a",
    status: "running",
  });

  // Unrelated pure-archived workspace stays skipped
  const unrelatedArchived = makeAgent("arch-only", {
    workspaceId: "ws-archived-empty",
    archivedAt: "2026-12-20T00:00:00.000Z",
    status: "closed",
  });

  // Put child BEFORE archivedRoot intentionally to verify agentsById is populated before ancestor walk
  const snapshot = buildGlobalInboxSnapshot({
    allAgents: [crossChild, archivedRoot, cycleA, cycleB, unrelatedArchived],
    store,
    revision: 1,
    nowIso: "2026-12-28T06:00:00.000Z",
  });

  globalInboxSnapshotSchema.parse(snapshot);
  const workspaceIds = snapshot.workspaces.map((ws) => ws.workspaceId);
  assert.ok(workspaceIds.includes("ws-root"), `Expected archived ancestor workspace ws-root, got ${workspaceIds}`);
  assert.ok(workspaceIds.includes("ws-child"));
  assert.ok(!workspaceIds.includes("ws-archived-empty"));
  const rootSignal = snapshot.workspaces.find((ws) => ws.workspaceId === "ws-root");
  assert.equal(rootSignal?.approvalCount, 1);
  const approvalItem = snapshot.items.find((item) => item.kind === "approval" && item.agentId === "w-cross-live");
  assert.ok(approvalItem);
  assert.equal(approvalItem.targetWorkspaceId, "ws-child");
});

test("CR-3: buildGlobalInboxSnapshot 与 register.ts 仅在 hostCache.isLiveSubscribed() 且同源时复用缓存", async () => {
  const store = new MatterBoardStore({ persist: false });
  const staleAgent = makeAgent("a-stale", {
    workspaceId: "ws-stale",
    status: "error",
    attentionReason: "error",
    lastError: "stale error",
  });
  const freshAgent = makeAgent("a-fresh", {
    workspaceId: "ws-fresh",
    status: "error",
    attentionReason: "error",
    lastError: "fresh error",
  });

  // 1. Non-live-subscribed cache (isReady() === true, isLiveSubscribed() === false) must NOT be reused
  const nonLiveCache = new HostAgentDirectoryCache();
  nonLiveCache.replaceAll([staleAgent]);
  let nonLiveScopedCalls = 0;
  const origNonLiveScoped = nonLiveCache.getScopedBoardAgents.bind(nonLiveCache);
  nonLiveCache.getScopedBoardAgents = (wsId) => {
    nonLiveScopedCalls += 1;
    return origNonLiveScoped(wsId);
  };
  const snapNonLive = buildGlobalInboxSnapshot({
    allAgents: [freshAgent],
    store,
    revision: 1,
    nowIso: "2026-12-28T06:00:00.000Z",
    hostCache: nonLiveCache,
  });
  assert.equal(nonLiveScopedCalls, 0);
  assert.deepEqual(
    snapNonLive.items.map((item) => item.agentId),
    ["a-fresh"],
  );
  nonLiveCache.dispose();

  // 2. Live-subscribed cache with external mismatched allAgents must NOT be reused
  const { paseo: livePaseo } = createMockPaseo([staleAgent], {
    subscribeAgents() {
      const unsub = () => {};
      unsub.ready = Promise.resolve();
      return unsub;
    },
  });
  const liveCache = new HostAgentDirectoryCache();
  await liveCache.ensureReady(livePaseo);
  assert.equal(liveCache.isLiveSubscribed(), true);
  let liveScopedCalls = 0;
  const origLiveScoped = liveCache.getScopedBoardAgents.bind(liveCache);
  liveCache.getScopedBoardAgents = (wsId) => {
    liveScopedCalls += 1;
    return origLiveScoped(wsId);
  };
  try {
    const snapMismatched = buildGlobalInboxSnapshot({
      allAgents: [freshAgent],
      store,
      revision: 2,
      nowIso: "2026-12-28T06:00:00.000Z",
      hostCache: liveCache,
    });
    assert.equal(liveScopedCalls, 0);
    assert.deepEqual(
      snapMismatched.items.map((item) => item.agentId),
      ["a-fresh"],
    );

    // Same-origin allAgents from liveCache.getAllAgents() DOES reuse hostCache
    const snapSameOrigin = buildGlobalInboxSnapshot({
      allAgents: liveCache.getAllAgents(),
      store,
      revision: 3,
      nowIso: "2026-12-28T06:00:00.000Z",
      hostCache: liveCache,
    });
    assert.equal(liveScopedCalls, 1);
    assert.deepEqual(
      snapSameOrigin.items.map((item) => item.agentId),
      ["a-stale"],
    );
  } finally {
    liveCache.dispose();
  }

  // 3. register.ts fallback mode (no live subscribe): does not pass non-live hostCache into buildGlobalInboxSnapshot
  const fallbackCache = new HostAgentDirectoryCache();
  fallbackCache.replaceAll([staleAgent]);
  let fallbackScopedCalls = 0;
  const origFallbackScoped = fallbackCache.getScopedBoardAgents.bind(fallbackCache);
  fallbackCache.getScopedBoardAgents = (wsId) => {
    fallbackScopedCalls += 1;
    return origFallbackScoped(wsId);
  };
  const { paseo: fallbackPaseo } = createMockPaseo([freshAgent]);
  const { server, rpcs } = createMockServer();
  const dispose = registerMatterBoardServer(server, new MatterBoardStore({ persist: false }), {
    hostCache: fallbackCache,
  });
  try {
    const snap = await rpcs.get(boardGlobalInboxRpc.name)({}, { paseo: fallbackPaseo });
    assert.equal(fallbackScopedCalls, 0);
    assert.deepEqual(
      snap.items.map((item) => item.agentId),
      ["a-fresh"],
    );
  } finally {
    await dispose();
    fallbackCache.dispose();
  }
});

test("CR-4 & CR-5: sweep 同父多批次尊重退避 nextRetryAt（支持 ignoreBackoff 强刷）且 dropExhaustedBatch 同步落盘 ExecutionBatch 为 settled", async (t) => {
  withIsolatedPaseoHome(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  const store = new MatterBoardStore({ persist: true });
  await store.ensureLoaded();
  const root = makeAgent("l0-cr4");
  const failWorker = makeAgent("w-backoff", {
    parentAgentId: "l0-cr4",
    labels: { [MATTER_ID_LABEL]: "mtr-backoff" },
  });
  const okWorker = makeAgent("w-other-ok", {
    parentAgentId: "l0-cr4",
    labels: { [MATTER_ID_LABEL]: "mtr-other-ok" },
  });

  let nowMs = 2_000_000;
  let failAppendAttempts = 0;
  let okAppendAttempts = 0;
  const { paseo } = createMockPaseo([root, failWorker, okWorker], {
    async onTimelineAppend(_parentId, row) {
      const matterId = row?.data?.matterId;
      if (matterId === "mtr-backoff") {
        failAppendAttempts += 1;
        throw new Error("temporary failure for backoff batch");
      }
      okAppendAttempts += 1;
      if (okAppendAttempts === 1) {
        throw new Error("single transient failure for sibling batch");
      }
      return { seq: okAppendAttempts, epoch: "e1" };
    },
  });

  const batches = new CompletionBatches(store, {
    persist: true,
    now: () => nowMs,
    maxRetries: 3,
    retryBackoffMs: 500,
  });

  // Batch 1 attempt 1 fails -> retryCount=1, nextRetryAt = 2_000_500, ExecutionBatch stays running
  store.recordTurnBefore("w-backoff", "ws-a", "t-b1");
  batches.start(failWorker, paseo);
  store.recordTurnAfter("w-backoff", "ws-a", { kind: "completed" }, "t-b1");
  await batches.finish(failWorker, paseo, { kind: "completed" });
  assert.equal(failAppendAttempts, 1);
  const [backoffBatchId] = batches.getPendingFlushBatchIds();
  assert.ok(backoffBatchId);
  assert.equal(store.getExecutionBatch(backoffBatchId)?.status, "running");

  // At +100ms, sibling batch finishes -> must respect batch 1's backoff (2_000_500 > 2_000_100) while
  // attempting batch 2 (fails attempt 1, nextRetryAt = 2_000_600).
  nowMs += 100;
  store.recordTurnBefore("w-other-ok", "ws-a", "t-ok1");
  batches.start(okWorker, paseo);
  store.recordTurnAfter("w-other-ok", "ws-a", { kind: "completed" }, "t-ok1");
  await batches.finish(okWorker, paseo, { kind: "completed" });
  assert.equal(failAppendAttempts, 1, "finish() must not bypass sibling batch backoff");
  assert.equal(okAppendAttempts, 1);
  assert.equal(store.getExecutionBatch(backoffBatchId)?.status, "running");

  // At 2_000_500: batch 1's 500ms backoff expires -> attempt 2 fails (nextRetryAt = 2_001_500),
  // while batch 2 is still in backoff (2_000_600 > 2_000_500).
  nowMs = 2_000_500;
  await batches.sweep(nowMs, paseo);
  assert.equal(failAppendAttempts, 2);
  assert.equal(okAppendAttempts, 1);
  assert.equal(store.getExecutionBatch(backoffBatchId)?.status, "running");

  // At 2_000_700: batch 2 is ready (2_000_600 <= 2_000_700), while batch 1 is still in backoff (2_001_500 > 2_000_700).
  // sweep() must settle batch 2 without bypassing batch 1's nextRetryAt on the same parent!
  nowMs = 2_000_700;
  await batches.sweep(nowMs, paseo);
  assert.equal(okAppendAttempts, 2, "Ready sibling batch must settle during sweep");
  assert.equal(failAppendAttempts, 2, "sweep() must not bypass backoff on sibling batch under same parent");
  assert.equal(store.getExecutionBatch(backoffBatchId)?.status, "running");

  // Explicit force flush (ignoreBackoff: true) immediately retries batch 1 -> attempt 3 hits maxRetries and drops batch,
  // persisting ExecutionBatch as settled on disk.
  await batches.sweep(nowMs, paseo, { ignoreBackoff: true });
  assert.equal(failAppendAttempts, 3);
  assert.equal(batches.getPendingFlushBatchIds().length, 0);

  const settledBatch = store.getExecutionBatch(backoffBatchId);
  assert.equal(settledBatch?.status, "settled");
  assert.ok(settledBatch?.endedAt);

  await batches.dispose();
  await store.flushSave();
  store.dispose();

  // Reload store from isolated PASEO_HOME to verify settled status persisted on disk
  const reloadedStore = new MatterBoardStore({ persist: true });
  await reloadedStore.ensureLoaded();
  assert.equal(reloadedStore.getExecutionBatch(backoffBatchId)?.status, "settled");
  reloadedStore.dispose();
});

test("CR-6: extractDeliverableEvidence 结构化工具验证已通过时，不被自然语言总结中的旧失败数反覆写", () => {
  // Case A: structured test run passed (12/12 passed), summary recounts earlier 3 failed
  const evWithMetrics = extractDeliverableEvidence({
    multiTurn: true,
    timelineEntries: [
      {
        turnId: "t1",
        item: {
          type: "tool_call",
          name: "shell",
          status: "failed",
          detail: {
            type: "shell",
            command: "node --test tests/v13.test.mjs",
            exitCode: 1,
            output: "# tests 12\n# pass 9\n# fail 3",
          },
        },
      },
      {
        turnId: "t2",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "node --test tests/v13.test.mjs",
            exitCode: 0,
            output: "# tests 12\n# pass 12\n# fail 0",
          },
        },
      },
      {
        turnId: "t2",
        item: {
          type: "assistant_message",
          text: "已修复首轮 9 passed, 3 failed 的回归问题，重新执行单测全部通过。",
        },
      },
    ],
  });
  assert.equal(evWithMetrics.verificationStatus, "passed");
  assert.equal(evWithMetrics.testSummary, "12/12 passed");

  // Case B: structured typecheck passed (categoryStatus.size > 0, no test metrics), summary mentions prior 2 failed
  const evTypecheckOnly = extractDeliverableEvidence({
    multiTurn: true,
    summaryText: "修复了之前 8 passed, 2 failed 相关的类型错误，最终 typecheck 通过。",
    timelineEntries: [
      {
        turnId: "t1",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "npm run typecheck",
            exitCode: 0,
            output: "",
          },
        },
      },
    ],
  });
  assert.equal(evTypecheckOnly.verificationStatus, "passed");
  assert.equal(evTypecheckOnly.testSummary, "typecheck passed");

  // Case C: pure text summary without structured tool verification still extracts failure metrics
  const evTextOnlyFail = extractDeliverableEvidence({
    summaryText: "执行结果：8 passed, 2 failed，待修复。",
    timelineEntries: [],
  });
  assert.equal(evTextOnlyFail.verificationStatus, "failed");
  assert.equal(evTextOnlyFail.testSummary, "8/10 passed (2 failed)");
});

test("R1-P1: extractDeliverableEvidence 避免跨类别失败归因锁死与 exitCode=0 全绿日志含 error TS 误红", () => {
  const buildRecovered = extractDeliverableEvidence({
    multiTurn: true,
    timelineEntries: [
      {
        turnId: "t1",
        item: {
          type: "tool_call",
          name: "shell",
          status: "failed",
          detail: {
            type: "shell",
            command: "npm run build",
            exitCode: 2,
            output: "src/app.ts(10,3): error TS2322: Type 'string' is not assignable to type 'number'.",
          },
        },
      },
      {
        turnId: "t2",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "npm run build",
            exitCode: 0,
            output: "Build succeeded.",
          },
        },
      },
    ],
  });
  assert.equal(buildRecovered.verificationStatus, "passed");
  assert.equal(buildRecovered.testSummary, "build passed");

  const testTsRecovered = extractDeliverableEvidence({
    multiTurn: true,
    timelineEntries: [
      {
        turnId: "t1",
        item: {
          type: "tool_call",
          name: "shell",
          status: "failed",
          detail: {
            type: "shell",
            command: "npm test",
            exitCode: 1,
            output:
              "tests/a.ts(4,9): error TS2304: Cannot find name 'foo'.\n# tests 10\n# pass 9\n# fail 1",
          },
        },
      },
      {
        turnId: "t2",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "npm test",
            exitCode: 0,
            output: "# tests 10\n# pass 10\n# fail 0",
          },
        },
      },
    ],
  });
  assert.equal(testTsRecovered.verificationStatus, "passed");
  assert.equal(testTsRecovered.testSummary, "10/10 passed");

  const verifyFailEntry = {
    turnId: "t1",
    item: {
      type: "tool_call",
      name: "shell",
      status: "failed",
      detail: {
        type: "shell",
        command: "npm run verify",
        exitCode: 1,
        output: "# tests 10\n# pass 8\n# fail 2",
      },
    },
  };
  const verifyRecoveredWithMetrics = extractDeliverableEvidence({
    multiTurn: true,
    timelineEntries: [
      verifyFailEntry,
      {
        turnId: "t2",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "npm run verify",
            exitCode: 0,
            output: "# tests 10\n# pass 10\n# fail 0",
          },
        },
      },
    ],
  });
  assert.equal(verifyRecoveredWithMetrics.verificationStatus, "passed");
  assert.equal(verifyRecoveredWithMetrics.testSummary, "10/10 passed");

  const verifyRecoveredWithoutMetrics = extractDeliverableEvidence({
    multiTurn: true,
    timelineEntries: [
      verifyFailEntry,
      {
        turnId: "t2",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "npm run verify",
            exitCode: 0,
            output: "All checks passed.",
          },
        },
      },
    ],
  });
  assert.equal(verifyRecoveredWithoutMetrics.verificationStatus, "passed");
  assert.equal(verifyRecoveredWithoutMetrics.testSummary, "verification passed");

  const testLogWithTsTitle = extractDeliverableEvidence({
    timelineEntries: [
      {
        turnId: "t1",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "npm test",
            exitCode: 0,
            output:
              "ok 1 - parses error TS2322: Type 'string' is not assignable to type 'number'\n# tests 10\n# pass 10\n# fail 0",
          },
        },
      },
    ],
  });
  assert.equal(testLogWithTsTitle.verificationStatus, "passed");
  assert.equal(testLogWithTsTitle.testSummary, "10/10 passed");

  const compoundTscFailThenTestPass = extractDeliverableEvidence({
    timelineEntries: [
      {
        turnId: "t1",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "tsc --noEmit ; npm test",
            exitCode: 0,
            output:
              "server/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.\n# tests 10\n# pass 10\n# fail 0",
          },
        },
      },
    ],
  });
  assert.equal(compoundTscFailThenTestPass.verificationStatus, "failed");
  assert.equal(compoundTscFailThenTestPass.testSummary, "typecheck failed");

  const compoundTscRecovered = extractDeliverableEvidence({
    multiTurn: true,
    timelineEntries: [
      {
        turnId: "t1",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "tsc --noEmit ; npm test",
            exitCode: 0,
            output:
              "server/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.\n# tests 10\n# pass 10\n# fail 0",
          },
        },
      },
      {
        turnId: "t2",
        item: {
          type: "tool_call",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "tsc --noEmit",
            exitCode: 0,
            output: "",
          },
        },
      },
    ],
  });
  assert.equal(compoundTscRecovered.verificationStatus, "passed");
  assert.equal(compoundTscRecovered.testSummary, "10/10 passed");
});
