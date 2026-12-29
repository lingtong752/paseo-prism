import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  boardAcceptDeliverableRpc,
  boardGlobalInboxRpc,
  boardGlobalInboxSubscribeContract,
  boardRespondPermissionRpc,
  boardStopMatterRpc,
  globalInboxSnapshotSchema,
} from "../shared/matter-contracts.ts";
import {
  MATTER_ID_LABEL,
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROLE_LABEL,
  MATTER_ROOT_AGENT_ID_LABEL,
  buildMatterAcceptanceSummary,
} from "../shared/matter-domain.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";
import { buildWorkspaceBoardSnapshot } from "../server/matter/board-engine.ts";
import { CompletionBatches } from "../server/matter/completion-batches.ts";
import { extractDeliverableEvidence } from "../server/matter/deliverable-evidence.ts";
import { buildGlobalInboxSnapshot } from "../server/matter/global-inbox.ts";
import { HostAgentDirectoryCache } from "../server/matter/host-agent-cache.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import { buildLeadParallelGuidance, buildSmartDispatchGuidance } from "../server/matter/tools.ts";

function makeAgent(id, overrides = {}) {
  return {
    id,
    workspaceId: overrides.workspaceId ?? "ws-a",
    parentAgentId: overrides.parentAgentId ?? null,
    title: overrides.title ?? `Agent ${id}`,
    provider: overrides.provider ?? "codex",
    model: overrides.model ?? "gpt-5.4",
    currentModeId: overrides.currentModeId ?? "full-access",
    status: overrides.status ?? "idle",
    createdAt: overrides.createdAt ?? "2026-12-26T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-26T00:05:00.000Z",
    archivedAt: overrides.archivedAt ?? null,
    pendingPermissions: overrides.pendingPermissions ?? [],
    attentionReason: overrides.attentionReason ?? null,
    attentionTimestamp: overrides.attentionTimestamp ?? null,
    lastError: overrides.lastError ?? null,
    labels: overrides.labels ?? {},
    metadata: overrides.metadata ?? {},
    cwd: overrides.cwd ?? "/tmp/repo-a",
    activeTurn: overrides.activeTurn ?? null,
    ...overrides,
  };
}

function createMockServer(initialSettings = { enableOrchestration: true }) {
  const rpcs = new Map();
  const hooks = new Map();
  let settingsValues = normalizeOrchestrationSettings(initialSettings);
  const server = {
    handle(contract, fn) {
      rpcs.set(contract.name, fn);
      return () => rpcs.delete(contract.name);
    },
    addHook(name, fn) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => {
        const arr = hooks.get(name) ?? [];
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
    registerSettings() {
      return {
        async read() {
          return { status: "ready", values: settingsValues };
        },
        subscribe() {
          return () => {};
        },
      };
    },
  };
  return { server, rpcs, hooks };
}

function createMockPaseo(initialAgents, handlers = {}) {
  const agents = new Map(initialAgents.map((agent) => [agent.id, agent]));
  const reloadCalls = [];
  const permissionResponses = [];
  const sentMessages = [];

  const paseo = {
    agents: {
      async list(opts = {}) {
        const wsFilter = opts.filter?.workspaceId;
        const includeArchived = opts.filter?.includeArchived !== false;
        const filtered = [...agents.values()].filter((agent) => {
          if (wsFilter && agent.workspaceId !== wsFilter) return false;
          if (!includeArchived && agent.archivedAt) return false;
          return true;
        });
        return { entries: filtered.map((agent) => ({ agent })), pageInfo: { hasMore: false } };
      },
      ref(id) {
        return {
          address: { serverId: "local" },
          async refresh() {
            if (handlers.onRefresh) {
              return handlers.onRefresh(id, agents);
            }
            const found = agents.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            reloadCalls.push(id);
            if (handlers.onReload) {
              return handlers.onReload(id, agents);
            }
            const found = agents.get(id);
            if (!found) return undefined;
            const next = { ...found, status: "idle", activeTurn: null };
            agents.set(id, next);
            return { agent: next };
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
              });
            }
          },
          async send(text, options) {
            sentMessages.push({ agentId: id, text, options });
            if (handlers.onSend) {
              return handlers.onSend(id, text, options, agents);
            }
          },
          timeline: {
            async refetch(opts) {
              if (handlers.onTimelineRefetch) {
                return handlers.onTimelineRefetch(id, opts);
              }
              return { entries: [], hasOlder: false };
            },
            async append() {},
          },
        };
      },
    },
  };

  return { paseo, agents, reloadCalls, permissionResponses, sentMessages };
}

// ──────────────────────────────────────────────────────────────────────────────
// Deliverable 1: boardStopMatterRpc expectedTurns + post-reload verification
// ──────────────────────────────────────────────────────────────────────────────
test("D1: boardStopMatterRpc 停前校验 expectedTurns/运行态并跳过新轮次，reload 后二次校验 failedAgentIds", async () => {
  const root = makeAgent("l0", { workspaceId: "ws-a" });
  const lead = makeAgent("lead-1", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-stop" },
  });
  // w-ok: matching turnId -> stopped normally
  const wOk = makeAgent("w-ok", {
    workspaceId: "ws-a",
    parentAgentId: "lead-1",
    status: "running",
    activeTurn: { turnId: "turn-ok-1" },
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-stop" },
  });
  // w-new-turn: list shows turn-old, live refresh shows turn-new -> must skip
  const wNewTurn = makeAgent("w-new-turn", {
    workspaceId: "ws-a",
    parentAgentId: "lead-1",
    status: "running",
    activeTurn: { turnId: "turn-old" },
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-stop" },
  });
  // w-already-idle: list shows running, live refresh shows idle -> must skip
  const wAlreadyIdle = makeAgent("w-already-idle", {
    workspaceId: "ws-a",
    parentAgentId: "lead-1",
    status: "running",
    activeTurn: { turnId: "turn-idle" },
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-stop" },
  });
  // w-fallback-refresh: reload() returns undefined, post-reload refresh confirms idle -> stopped
  const wFallbackRefresh = makeAgent("w-fallback-refresh", {
    workspaceId: "ws-a",
    parentAgentId: "lead-1",
    status: "running",
    activeTurn: { turnId: "turn-fb" },
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-stop" },
  });
  // w-stuck: reload() still leaves activeTurn running -> must count as failed
  const wStuck = makeAgent("w-stuck", {
    workspaceId: "ws-a",
    parentAgentId: "lead-1",
    status: "running",
    activeTurn: { turnId: "turn-stuck" },
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-stop" },
  });

  const reloadState = new Set();
  const { paseo, reloadCalls } = createMockPaseo(
    [root, lead, wOk, wNewTurn, wAlreadyIdle, wFallbackRefresh, wStuck],
    {
      onRefresh(id, agents) {
        const base = agents.get(id);
        if (!base) return null;
        if (id === "w-new-turn") {
          return { agent: { ...base, status: "running", activeTurn: { turnId: "turn-new" } } };
        }
        if (id === "w-already-idle") {
          return { agent: { ...base, status: "idle", activeTurn: null } };
        }
        if (id === "w-fallback-refresh" && reloadState.has(id)) {
          return { agent: { ...base, status: "idle", activeTurn: null } };
        }
        return { agent: base };
      },
      onReload(id, agents) {
        reloadState.add(id);
        const base = agents.get(id);
        if (id === "w-fallback-refresh") {
          const next = { ...base, status: "idle", activeTurn: null };
          agents.set(id, next);
          return undefined;
        }
        if (id === "w-stuck") {
          return { agent: { ...base, status: "running", activeTurn: { turnId: "turn-stuck" } } };
        }
        const next = { ...base, status: "idle", activeTurn: null };
        agents.set(id, next);
        return { agent: next };
      },
    },
  );

  const { server, rpcs } = createMockServer();
  const store = new MatterBoardStore({ persist: false });
  const dispose = registerMatterBoardServer(server, store);
  try {
    const res = await rpcs.get(boardStopMatterRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-1",
        matterId: "mtr-stop",
        expectedTurns: {
          "w-ok": "turn-ok-1",
          "w-new-turn": "turn-old",
          "w-already-idle": "turn-idle",
          "w-fallback-refresh": "turn-fb",
          "w-stuck": "turn-stuck",
        },
      },
      { paseo },
    );

    assert.equal(res.ok, false);
    assert.equal(res.stoppedCount, 2);
    assert.equal(res.failedCount, 1);
    assert.equal(res.skippedCount, 2);
    assert.deepEqual([...res.stoppedAgentIds].sort(), ["w-fallback-refresh", "w-ok"]);
    assert.deepEqual(res.failedAgentIds, ["w-stuck"]);
    assert.equal(reloadCalls.includes("w-new-turn"), false);
    assert.equal(reloadCalls.includes("w-already-idle"), false);
    assert.ok(res.snapshot);
  } finally {
    await dispose();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// Deliverable 2: Incremental O(A) reconcileObservedAgents + lazy batches/results index
// ──────────────────────────────────────────────────────────────────────────────
test("D2: reconcileObservedAgents 仅增量处理观察到的事项，不触发全库自愈，且 batches/results 懒索引读写与失效正确", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "prism-v11-d2-"));
  const stateFile = join(tempDir, "matter-board-state.json");
  let store;
  try {
    // Seed a large disk file with 150 matters + 600 links to verify O(L) healPersistedData on load
    const matters = {};
    const agentMatterLinks = {};
    for (let idx = 0; idx < 150; idx += 1) {
      const mtrId = `mtr_${idx}`;
      matters[mtrId] = {
        matterId: mtrId,
        agentId: mtrId,
        leadAgentId: null,
        executorIds: [mtrId],
        workspaceId: "ws-a",
        title: `Matter ${idx}`,
        archived: false,
        updatedAt: "2026-12-26T00:00:00.000Z",
      };
      for (let sub = 0; sub < 4; sub += 1) {
        agentMatterLinks[`ag_${idx}_${sub}`] = mtrId;
      }
    }
    await writeFile(
      stateFile,
      JSON.stringify({
        version: 2,
        matters,
        agentMatterLinks,
        batches: {},
        results: {},
        workspaces: {},
        runtime: {},
        sessionMeta: {},
      }),
      "utf8",
    );

    store = new MatterBoardStore({ persist: true, filePath: stateFile });
    const startMs = Date.now();
    await store.ensureLoaded();
    const healElapsedMs = Date.now() - startMs;
    assert.ok(healElapsedMs < 2000, `expected fast O(L) load heal, got ${healElapsedMs}ms`);
    // Fake mtr_0 placeholder stripped & real executors hydrated from linkedRealAgentsByMatter
    assert.equal(store.getMatterById("mtr_0")?.agentId, "ag_0_0");
    assert.deepEqual(store.getMatterById("mtr_0")?.executorIds, [
      "ag_0_0",
      "ag_0_1",
      "ag_0_2",
      "ag_0_3",
    ]);

    // Add a stuck running batch on mtr_0 and another stuck running batch on unobserved mtr_1
    store.recordTurnBefore("ag_0_0", "ws-a", "t0");
    store.recordTurnAfter("ag_0_0", "ws-a", { kind: "completed" }, "t0");
    store.recordTurnBefore("ag_1_0", "ws-a", "t1");
    store.recordTurnAfter("ag_1_0", "ws-a", { kind: "completed" }, "t1");

    store.recordExecutionBatch({
      batchId: "batch-mtr0",
      matterId: "mtr_0",
      parentAgentId: "l0",
      waveIndex: 1,
      agentIds: ["ag_0_0"],
      status: "running",
      startedAt: "2026-12-26T00:01:00.000Z",
      endedAt: null,
      wallDurationMs: null,
      completedCount: 0,
      failedCount: 0,
      canceledCount: 0,
    });
    store.recordExecutionBatch({
      batchId: "batch-mtr1",
      matterId: "mtr_1",
      parentAgentId: "l0",
      waveIndex: 1,
      agentIds: ["ag_1_0"],
      status: "running",
      startedAt: "2026-12-26T00:01:00.000Z",
      endedAt: null,
      wallDurationMs: null,
      completedCount: 0,
      failedCount: 0,
      canceledCount: 0,
    });
    // Also insert an unscoped legacy batch & result
    store.recordExecutionBatch({
      batchId: "batch-unscoped",
      matterId: null,
      parentAgentId: "lead-legacy",
      waveIndex: 1,
      agentIds: ["w-legacy"],
      status: "settled",
      startedAt: "2026-12-26T00:02:00.000Z",
      endedAt: "2026-12-26T00:03:00.000Z",
      wallDurationMs: 60_000,
      completedCount: 1,
      failedCount: 0,
      canceledCount: 0,
    });
    store.recordDeliveryResult({
      resultId: "res-mtr0",
      matterId: "mtr_0",
      batchId: "batch-mtr0",
      agentId: "ag_0_0",
      workspaceId: "ws-a",
      title: "Agent 0",
      provider: "codex",
      model: "gpt-5.4",
      outcome: "completed",
      headline: "Done",
      excerpt: "Done",
      durationMs: 1000,
      finishedAt: "2026-12-26T00:02:00.000Z",
      acceptedAt: null,
    });
    store.recordDeliveryResult({
      resultId: "res-unscoped",
      matterId: null,
      batchId: "batch-unscoped",
      agentId: "w-legacy",
      workspaceId: "ws-a",
      title: "Legacy",
      provider: "codex",
      model: null,
      outcome: "completed",
      headline: "Legacy done",
      excerpt: "Legacy done",
      durationMs: 500,
      finishedAt: "2026-12-26T00:02:30.000Z",
      acceptedAt: null,
    });

    // Verify lazy index lookup for scoped + unscoped fallback
    assert.deepEqual(
      store.getBatchesForMatter("mtr_0").map((b) => b.batchId),
      ["batch-mtr0"],
    );
    assert.deepEqual(
      store.getBatchesForMatter("legacy-matter", new Set(["w-legacy"])).map((b) => b.batchId),
      ["batch-unscoped"],
    );
    assert.deepEqual(
      store.getResultsForMatter("mtr_0").map((r) => r.resultId),
      ["res-mtr0"],
    );
    assert.deepEqual(
      store.getResultsForMatter("legacy-matter", new Set(["w-legacy"])).map((r) => r.resultId),
      ["res-unscoped"],
    );

    // Reconcile ONLY ag_0_0..ag_0_3 (all archived): mtr_0 archives + batch-mtr0 settles,
    // while unobserved mtr_1's batch-mtr1 stays untouched (proving incremental O(A), NOT full heal!)
    const changed = store.reconcileObservedAgents([
      { id: "ag_0_0", archivedAt: "2026-12-26T01:00:00.000Z" },
      { id: "ag_0_1", archivedAt: "2026-12-26T01:00:00.000Z" },
      { id: "ag_0_2", archivedAt: "2026-12-26T01:00:00.000Z" },
      { id: "ag_0_3", archivedAt: "2026-12-26T01:00:00.000Z" },
    ]);
    assert.equal(changed, true);
    assert.equal(store.getMatterById("mtr_0")?.archived, true);
    assert.equal(store.getExecutionBatch("batch-mtr0")?.status, "settled");
    assert.equal(store.getExecutionBatch("batch-mtr1")?.status, "running");
    // Lazy index reflects settled status after invalidation
    assert.equal(store.getBatchesForMatter("mtr_0")[0]?.status, "settled");

    // Explicit healPersistedState settles remaining unobserved batch-mtr1
    assert.equal(store.healPersistedState(), true);
    assert.equal(store.getExecutionBatch("batch-mtr1")?.status, "settled");
    assert.equal(store.healPersistedState(), false);
  } finally {
    if (store) await store.flushSave().catch(() => {});
    store?.dispose();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("D6 Store stat-fingerprint: 正常落盘免全量重读，外部并发写入仍可准确检测并合并且损坏文件拒绝覆盖", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "prism-store-stat-"));
  const stateFile = join(tempDir, "matter-board-state.json");
  const storeA = new MatterBoardStore({ persist: true, filePath: stateFile });
  const storeB = new MatterBoardStore({ persist: true, filePath: stateFile });
  try {
    await storeA.ensureLoaded();
    storeA.upsertMatter("lead-a", {
      matterId: "mtr-a",
      agentId: "lead-a",
      workspaceId: "ws-stat",
      title: "来自进程 A 的事项",
      stage: "开发中",
    });
    await storeA.flushSave();

    // Load into storeB and write a distinct matter externally (new inode + mtime)
    await storeB.ensureLoaded();
    storeB.upsertMatter("lead-b", {
      matterId: "mtr-b",
      agentId: "lead-b",
      workspaceId: "ws-stat",
      title: "来自进程 B 的外部事项",
      stage: "待验收",
    });
    await storeB.flushSave();

    // Now mutate storeA and flush -> stat fingerprint detects external change and merges mtr-b
    storeA.upsertMatter("lead-a", {
      matterId: "mtr-a",
      agentId: "lead-a",
      workspaceId: "ws-stat",
      stage: "已更新",
    });
    await storeA.flushSave();

    const mergedOnDisk = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(mergedOnDisk.matters["mtr-a"]?.stage, "已更新");
    assert.equal(mergedOnDisk.matters["mtr-b"]?.title, "来自进程 B 的外部事项");

    // Externally corrupt the state file -> storeA must refuse to overwrite
    await writeFile(stateFile, "{ broken json", "utf8");
    storeA.upsertMatter("lead-a", {
      matterId: "mtr-a",
      agentId: "lead-a",
      workspaceId: "ws-stat",
      stage: "不应覆盖损坏文件",
    });
    await storeA.flushSave();
    const stillCorrupt = await readFile(stateFile, "utf8");
    assert.equal(stillCorrupt, "{ broken json");
  } finally {
    storeA.dispose();
    storeB.dispose();
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// Deliverable 3: L0 fallback guidance role alignment
// ──────────────────────────────────────────────────────────────────────────────
test("D3: L0/L1 派发提示词移除冗长 create_agent 回退手册，按角色区分 lead/worker 且保持精简", () => {
  const settings = normalizeOrchestrationSettings({ enableOrchestration: true, maxL2Concurrency: 3 });
  const l0Guidance = buildSmartDispatchGuidance(
    {
      role: "normal",
      rawRole: null,
      labels: {},
      agentId: "root-l0",
      workspaceId: "ws-a",
      provider: "codex",
      model: "gpt-5.4",
      modeId: null,
      thinkingOptionId: null,
    },
    settings,
  );
  assert.equal(
    l0Guidance.includes(`"matter.role": "lead", "${MATTER_ROOT_AGENT_ID_LABEL}": "root-l0"`),
    false,
  );
  assert.ok(l0Guidance.includes(`role="worker"`));
  assert.ok(l0Guidance.includes(`role="lead"`));
  assert.ok(l0Guidance.includes("create_agent"));
  assert.equal(l0Guidance.includes("get_agent_status"), false);

  const l1Guidance = buildLeadParallelGuidance(
    {
      role: "lead",
      rawRole: "lead",
      labels: { [MATTER_ROLE_LABEL]: "lead" },
      agentId: "lead-1",
      workspaceId: "ws-a",
      provider: "codex",
      model: "gpt-5.4",
      modeId: null,
      thinkingOptionId: null,
    },
    settings,
  );
  assert.ok(l1Guidance.includes(`role="worker"`));
  assert.ok(l1Guidance.includes("create_agent"));
  assert.equal(l1Guidance.includes("get_agent_status"), false);
});

// ──────────────────────────────────────────────────────────────────────────────
// Deliverable 4: Global Inbox snapshot + RPC/subscription + boardRespondPermissionRpc
// ──────────────────────────────────────────────────────────────────────────────
test("D4: buildGlobalInboxSnapshot 跨仓聚合、优先级排序（approval > error > decision）、50 条上限且跳过归档/隐藏/helper", () => {
  const store = new MatterBoardStore({ persist: false });

  const rootA = makeAgent("root-a", { workspaceId: "ws-a" });
  const leadA = makeAgent("lead-a", {
    workspaceId: "ws-a",
    parentAgentId: "root-a",
    title: "审批事项",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-a" },
    pendingPermissions: [
      {
        id: "perm-1",
        provider: "codex",
        name: "bash",
        title: "Run shell command",
        description: "rm -rf dist",
        kind: "tool",
      },
    ],
    attentionReason: "permission",
    attentionTimestamp: "2026-12-26T02:00:00.000Z",
    updatedAt: "2026-12-26T02:00:00.000Z",
  });
  const helperA = makeAgent("side-a", {
    workspaceId: "ws-a",
    metadata: { "paseo-companion.source-agent": "root-a" },
    status: "error",
    lastError: "helper error must be ignored",
  });

  const rootB = makeAgent("root-b", { workspaceId: "ws-b" });
  const errB = makeAgent("err-b", {
    workspaceId: "ws-b",
    parentAgentId: "root-b",
    title: "异常事项",
    status: "error",
    attentionReason: "error",
    lastError: "Build crashed",
    updatedAt: "2026-12-26T03:00:00.000Z",
  });
  const decB = makeAgent("dec-b", {
    workspaceId: "ws-b",
    parentAgentId: "root-b",
    title: "待决策事项",
    updatedAt: "2026-12-26T04:00:00.000Z",
  });
  const hiddenB = makeAgent("hidden-b", {
    workspaceId: "ws-b",
    parentAgentId: "root-b",
    title: "已隐藏事项",
    status: "error",
    lastError: "Hidden error",
  });
  const archivedC = makeAgent("arch-c", {
    workspaceId: "ws-c",
    archivedAt: "2026-12-26T01:00:00.000Z",
    status: "closed",
  });

  store.upsertMatter("dec-b", {
    workspaceId: "ws-b",
    reportedStatus: "waiting_user",
    needsUser: true,
    needsUserReason: "请选择发布方案 A 或 B",
    reportedAt: "2026-12-26T04:00:00.000Z",
  });
  store.upsertMatter("hidden-b", {
    workspaceId: "ws-b",
    hidden: true,
  });

  const allAgents = [rootA, leadA, helperA, rootB, errB, decB, hiddenB, archivedC];
  const snapshot = buildGlobalInboxSnapshot({
    allAgents,
    store,
    revision: 7,
    nowIso: "2026-12-26T05:00:00.000Z",
  });

  // Schema validation passes
  globalInboxSnapshotSchema.parse(snapshot);

  // ws-c only has an archived agent -> omitted; ws-a and ws-b included
  assert.deepEqual(
    snapshot.workspaces.map((ws) => ws.workspaceId),
    ["ws-a", "ws-b"],
  );
  const wsASignal = snapshot.workspaces.find((ws) => ws.workspaceId === "ws-a");
  const wsBSignal = snapshot.workspaces.find((ws) => ws.workspaceId === "ws-b");
  assert.equal(wsASignal?.approvalCount, 1);
  assert.equal(wsBSignal?.errorCount, 1);
  assert.equal(wsBSignal?.decisionCount, 1);

  // Parity check against buildWorkspaceBoardSnapshot
  const boardB = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-b",
    agents: [rootB, errB, decB, hiddenB],
    store,
    allAgents,
    readOnly: true,
  });
  assert.equal(wsBSignal?.attentionCount, boardB.summary.attentionCount);
  assert.equal(wsBSignal?.errorCount, boardB.summary.errorCount);
  assert.equal(wsBSignal?.decisionCount, boardB.summary.decisionCount);

  // Order: approval > error > decision (even though decision timestamp is newest!)
  assert.deepEqual(
    snapshot.items.map((item) => [item.kind, item.agentId]),
    [
      ["approval", "lead-a"],
      ["error", "err-b"],
      ["decision", "dec-b"],
    ],
  );
  assert.equal(snapshot.items[0].permissionId, "perm-1");
  assert.equal(snapshot.items[0].permissionLabel, "Run shell command");
  assert.equal(snapshot.items[0].detail, "rm -rf dist");

  // Verify 50-item cap
  const manyAgents = [makeAgent("root-many", { workspaceId: "ws-many" })];
  for (let idx = 0; idx < 60; idx += 1) {
    manyAgents.push(
      makeAgent(`err-${idx}`, {
        workspaceId: "ws-many",
        parentAgentId: "root-many",
        status: "error",
        attentionReason: "error",
        lastError: `Failure ${idx}`,
        updatedAt: new Date(Date.parse("2026-12-26T00:00:00.000Z") + idx * 1000).toISOString(),
      }),
    );
  }
  const capped = buildGlobalInboxSnapshot({
    allAgents: manyAgents,
    store: new MatterBoardStore({ persist: false }),
    revision: 1,
    nowIso: "2026-12-26T06:00:00.000Z",
  });
  assert.equal(capped.items.length, 50);
  assert.equal(capped.items[0].agentId, "err-59");
});

test("D4: boardGlobalInboxRpc/Subscribe 防抖去重推送 & boardRespondPermissionRpc 校验、审批与刷新确认", async () => {
  const root = makeAgent("l0", { workspaceId: "ws-a" });
  const worker = makeAgent("w-perm", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    status: "running",
    attentionReason: "permission",
    pendingPermissions: [
      {
        id: "req-1",
        provider: "codex",
        name: "bash",
        title: "Run tests",
        description: "npm test",
        kind: "tool",
      },
    ],
  });
  const foreign = makeAgent("foreign-b", {
    workspaceId: "ws-b",
    status: "idle",
  });

  let keepPermissionPending = false;
  const { paseo, permissionResponses } = createMockPaseo([root, worker, foreign], {
    onRespondToPermission(id, input, agents) {
      if (keepPermissionPending) return;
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
  });

  const { server, rpcs } = createMockServer();
  const store = new MatterBoardStore({ persist: false });
  const dispose = registerMatterBoardServer(server, store, { debounceMs: 10 });
  try {
    // 1. RPC fetch
    const initial = await rpcs.get(boardGlobalInboxRpc.name)({}, { paseo });
    assert.equal(initial.items.length, 1);
    assert.equal(initial.items[0].permissionId, "req-1");
    assert.equal(initial.revision, 1);

    // Second unchanged fetch keeps revision monotonic without bumping
    const same = await rpcs.get(boardGlobalInboxRpc.name)({}, { paseo });
    assert.equal(same.revision, 1);

    // 2. Global inbox subscription receives initial snapshot
    const pushed = [];
    const abortController = new AbortController();
    const unsub = await rpcs.get(boardGlobalInboxSubscribeContract.name)(
      {},
      {
        paseo,
        signal: abortController.signal,
        async push(snap) {
          pushed.push(snap);
        },
      },
    );
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].items.length, 1);

    // 3. Respond permission guards:
    // 3a. sessionMissing for unrelated workspace target
    const missingRes = await rpcs.get(boardRespondPermissionRpc.name)(
      { workspaceId: "ws-a", agentId: "foreign-b", requestId: "req-1", behavior: "allow" },
      { paseo },
    );
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.issue, "sessionMissing");

    // 3b. stale on wrong requestId or mismatched expectedLabel / expectedDescription
    const staleReq = await rpcs.get(boardRespondPermissionRpc.name)(
      { workspaceId: "ws-a", agentId: "w-perm", requestId: "req-wrong", behavior: "allow" },
      { paseo },
    );
    assert.equal(staleReq.ok, false);
    assert.equal(staleReq.issue, "stale");

    const staleLabel = await rpcs.get(boardRespondPermissionRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "w-perm",
        requestId: "req-1",
        behavior: "allow",
        expectedLabel: "Different Tool",
      },
      { paseo },
    );
    assert.equal(staleLabel.ok, false);
    assert.equal(staleLabel.issue, "stale");

    const staleDesc = await rpcs.get(boardRespondPermissionRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "w-perm",
        requestId: "req-1",
        behavior: "allow",
        expectedDescription: "rm -rf /",
      },
      { paseo },
    );
    assert.equal(staleDesc.ok, false);
    assert.equal(staleDesc.issue, "stale");
    assert.equal(permissionResponses.length, 0);

    // 3c. actionFailed when post-refresh still shows pending permission
    keepPermissionPending = true;
    const stillPendingRes = await rpcs.get(boardRespondPermissionRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "w-perm",
        requestId: "req-1",
        behavior: "deny",
        expectedLabel: "Run tests",
        expectedDescription: "npm test",
        message: "Hold on",
      },
      { paseo },
    );
    assert.equal(stillPendingRes.ok, false);
    assert.equal(stillPendingRes.issue, "actionFailed");
    assert.deepEqual(permissionResponses[0], {
      agentId: "w-perm",
      requestId: "req-1",
      response: { behavior: "deny", message: "Hold on" },
    });

    // 3d. Success path clears permission and pushes updated global inbox snapshot
    keepPermissionPending = false;
    const allowRes = await rpcs.get(boardRespondPermissionRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "w-perm",
        requestId: "req-1",
        behavior: "allow",
        expectedLabel: "Run tests",
        expectedDescription: "npm test",
      },
      { paseo },
    );
    assert.equal(allowRes.ok, true);
    assert.deepEqual(permissionResponses[1], {
      agentId: "w-perm",
      requestId: "req-1",
      response: { behavior: "allow" },
    });

    // Wait past debounceMs for debounced global inbox push
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(pushed.length, 2);
    assert.equal(pushed[1].items.length, 0);
    assert.equal(pushed[1].revision, 2);

    unsub();
  } finally {
    await dispose();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// Deliverable 5: Deliverable evidence extraction + persistence + accept/return RPC
// ──────────────────────────────────────────────────────────────────────────────
test("D5: extractDeliverableEvidence 确定性提取变更文件、验证命令、测试摘要与状态，遵守上限与轮次隔离", () => {
  // Case 1: Fail -> fix -> pass converges to passed, respects turnId isolation
  const timelineEntries = [
    {
      turnId: "old-turn",
      item: {
        type: "tool_call",
        name: "edit",
        status: "completed",
        detail: { type: "edit", filePath: "old/ignored.ts" },
      },
    },
    {
      turnId: "t-1",
      item: {
        type: "tool_call",
        name: "edit",
        status: "completed",
        detail: { type: "edit", filePath: "server/matter/store.ts" },
      },
    },
    {
      turnId: "t-1",
      item: {
        type: "tool_call",
        name: "apply_patch",
        status: "completed",
        input: {
          input: "*** Begin Patch\n*** Add File: server/matter/global-inbox.ts\n+export {}\n*** End Patch",
        },
      },
    },
    {
      turnId: "t-1",
      item: {
        type: "tool_call",
        name: "shell",
        status: "failed",
        detail: {
          type: "shell",
          command: "node --test tests/a.test.mjs",
          exitCode: 1,
          output: "# tests 10\n# pass 8\n# fail 2",
        },
      },
    },
    {
      turnId: "t-1",
      item: {
        type: "tool_call",
        name: "shell",
        status: "completed",
        detail: {
          type: "shell",
          command: "npm run typecheck && node --test tests/a.test.mjs",
          exitCode: 0,
          output: "# tests 397\n# pass 397\n# fail 0",
        },
      },
    },
  ];

  const passed = extractDeliverableEvidence({
    summaryText: "已完成 `server/matter/register.ts` 修改并通过全部验证。",
    timelineEntries,
    turnId: "t-1",
  });
  assert.deepEqual(passed.changedFiles, [
    "server/matter/store.ts",
    "server/matter/global-inbox.ts",
    "server/matter/register.ts",
  ]);
  assert.deepEqual(passed.commands, ["node --test tests/a.test.mjs", "npm run typecheck"]);
  assert.equal(passed.testSummary, "397/397 passed");
  assert.equal(passed.verificationStatus, "passed");

  // Case 2: Failed verification
  const failed = extractDeliverableEvidence({
    timelineEntries: [
      {
        item: {
          type: "tool_call",
          name: "bash",
          status: "failed",
          input: { command: "pytest tests/api" },
          output: "12 passed, 2 failed",
          exitCode: 1,
        },
      },
    ],
  });
  assert.deepEqual(failed.commands, ["pytest tests/api"]);
  assert.equal(failed.testSummary, "12/14 passed (2 failed)");
  assert.equal(failed.verificationStatus, "failed");

  // Case 3: Unverified when only file edits without verification commands
  const unverified = extractDeliverableEvidence({
    summaryText: "更新了 client/app.tsx 的样式。",
    timelineEntries: [],
  });
  assert.deepEqual(unverified.changedFiles, ["client/app.tsx"]);
  assert.deepEqual(unverified.commands, []);
  assert.equal(unverified.testSummary, null);
  assert.equal(unverified.verificationStatus, "unverified");

  // Case 4: Caps (20 files, 6 commands)
  const manyFiles = Array.from({ length: 28 }, (_, idx) => ({
    item: {
      type: "tool_call",
      name: "write",
      status: "completed",
      detail: { type: "write", filePath: `src/file-${idx}.ts` },
    },
  }));
  const manyCommands = [
    "npm run typecheck",
    "npm test",
    "npm run build",
    "npm run lint",
    "pytest tests/unit",
    "cargo test",
    "go test ./...",
    "vitest run",
  ].map((cmd) => ({
    item: {
      type: "tool_call",
      name: "shell",
      status: "completed",
      detail: { type: "shell", command: cmd, exitCode: 0, output: "" },
    },
  }));
  const capped = extractDeliverableEvidence({
    timelineEntries: [...manyFiles, ...manyCommands],
  });
  assert.equal(capped.changedFiles.length, 20);
  assert.equal(capped.commands.length, 6);
  assert.equal(capped.verificationStatus, "passed");
});

test("D5: CompletionBatches 自动填充 DeliveryResult.evidence，磁盘持久化往返不丢字段，且 boardAcceptDeliverableRpc 完整支持验收与退回补证", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "prism-v12-d5-"));
  const stateFile = join(tempDir, "matter-board-state.json");
  let store;
  let dispose;
  try {
    const root = makeAgent("l0", { workspaceId: "ws-a" });
    const lead = makeAgent("lead-1", {
      workspaceId: "ws-a",
      parentAgentId: "l0",
      title: "交付事项",
      attentionReason: "finished",
      labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-deliver" },
    });
    const worker = makeAgent("w-1", {
      workspaceId: "ws-a",
      parentAgentId: "lead-1",
      title: "后端实现",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-deliver" },
    });

    const { paseo, agents, sentMessages } = createMockPaseo([root, lead, worker], {
      onTimelineRefetch(id) {
        if (id === "w-1") {
          return {
            entries: [
              {
                turnId: "turn-w1",
                item: {
                  type: "tool_call",
                  name: "edit",
                  status: "completed",
                  detail: { type: "edit", filePath: "server/matter/global-inbox.ts" },
                },
              },
              {
                turnId: "turn-w1",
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
                turnId: "turn-w1",
                item: {
                  type: "assistant_message",
                  text: "已完成 server/matter/global-inbox.ts 实现，npm run typecheck passed。",
                },
              },
            ],
            hasOlder: false,
          };
        }
        return { entries: [], hasOlder: false };
      },
    });

    store = new MatterBoardStore({ persist: true, filePath: stateFile });
    await store.ensureLoaded();
    store.upsertAgentSessionMeta("lead-1", {
      workspaceId: "ws-a",
      role: "lead",
      labels: lead.labels,
    });
    store.linkAgentToMatter("lead-1", "mtr-deliver", "ws-a", { leadAgentId: "lead-1" });
    store.linkAgentToMatter("w-1", "mtr-deliver", "ws-a", { leadAgentId: "lead-1" });

    const hostCache = new HostAgentDirectoryCache();
    hostCache.replaceAll([root, lead, worker]);
    const batches = new CompletionBatches(store, { hostCache, persist: false });

    // Simulate worker turn start + finish -> auto-populates evidence on DeliveryResult
    store.recordTurnBefore("w-1", "ws-a", "turn-w1");
    batches.start(worker, paseo);
    store.recordTurnAfter("w-1", "ws-a", { kind: "completed" }, "turn-w1");
    await batches.finish(worker, paseo, { kind: "completed" });

    const results = store.getResultsForMatter("mtr-deliver");
    assert.equal(results.length, 1);
    const firstResult = results[0];
    assert.deepEqual(firstResult.evidence?.changedFiles, ["server/matter/global-inbox.ts"]);
    assert.deepEqual(firstResult.evidence?.commands, ["npm run typecheck"]);
    assert.equal(firstResult.evidence?.verificationStatus, "passed");
    assert.equal(firstResult.evidence?.testSummary, "typecheck passed");

    // Verify acceptance summary surfaces changedFileCount & verificationStatus
    const summary = buildMatterAcceptanceSummary({
      executors: [],
      batches: store.getBatchesForMatter("mtr-deliver"),
      results,
      hasBlockingAttention: false,
      archived: false,
    });
    assert.equal(summary.changedFileCount, 1);
    assert.equal(summary.verificationStatus, "passed");

    // Wire registerMatterBoardServer to test boardAcceptDeliverableRpc
    const { server, rpcs } = createMockServer();
    dispose = registerMatterBoardServer(server, store, { batches, hostCache });

    // 1. Return deliverable with note -> writes acceptanceDecision="returned", sends structured message
    const returnSnap = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-1",
        matterId: "mtr-deliver",
        resultId: firstResult.resultId,
        decision: "returned",
        note: "请补充单测覆盖 50 条截断逻辑",
      },
      { paseo },
    );
    assert.equal("issue" in returnSnap, false);
    const afterReturn = store.getDeliveryResult(firstResult.resultId);
    assert.equal(afterReturn?.acceptanceDecision, "returned");
    assert.equal(afterReturn?.acceptanceNote, "请补充单测覆盖 50 条截断逻辑");
    assert.equal(afterReturn?.acceptedAt, null);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].agentId, "lead-1");
    assert.match(sentMessages[0].text, /交付物退回补证/);
    assert.match(sentMessages[0].text, /请补充单测覆盖 50 条截断逻辑/);

    // 2. Accept while worker is running -> returns stale and MUST NOT mutate acceptanceDecision
    agents.set("w-1", { ...worker, status: "running", activeTurn: { turnId: "turn-w2" } });
    hostCache.upsertAgent(agents.get("w-1"), { notify: false });
    const staleAccept = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-1",
        matterId: "mtr-deliver",
        resultId: firstResult.resultId,
        decision: "accepted",
      },
      { paseo },
    );
    assert.deepEqual(staleAccept, { issue: "stale" });
    assert.equal(store.getDeliveryResult(firstResult.resultId)?.acceptanceDecision, "returned");

    // 3. Accept with completeMatter=false while idle -> records acceptedAt without completing matter
    agents.set("w-1", { ...worker, status: "idle", activeTurn: null });
    hostCache.upsertAgent(agents.get("w-1"), { notify: false });
    const partialAccept = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-1",
        matterId: "mtr-deliver",
        resultId: firstResult.resultId,
        decision: "accepted",
        completeMatter: false,
      },
      { paseo },
    );
    assert.equal("issue" in partialAccept, false);
    assert.equal(store.getDeliveryResult(firstResult.resultId)?.acceptanceDecision, "accepted");
    assert.ok(store.getDeliveryResult(firstResult.resultId)?.acceptedAt);
    assert.notEqual(store.getMatterById("mtr-deliver")?.reportedStatus, "done");

    // 4. Accept with default completeMatter !== false -> completes matter + records acceptance
    const fullAccept = await rpcs.get(boardAcceptDeliverableRpc.name)(
      {
        workspaceId: "ws-a",
        agentId: "lead-1",
        matterId: "mtr-deliver",
        resultId: firstResult.resultId,
        decision: "accepted",
        note: "验收通过",
      },
      { paseo },
    );
    assert.equal("issue" in fullAccept, false);
    const acceptedCard = fullAccept.matters.find((card) => card.matterId === "mtr-deliver");
    assert.equal(acceptedCard?.status, "done");
    assert.equal(store.getDeliveryResult(firstResult.resultId)?.acceptanceDecision, "accepted");
    assert.equal(store.getDeliveryResult(firstResult.resultId)?.acceptanceNote, "验收通过");

    // 5. Flush to disk and reload in a fresh store -> verify evidence + acceptance fields survive round-trip
    await store.flushSave();
    const rawDisk = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(rawDisk.results[firstResult.resultId]?.evidence?.verificationStatus, "passed");
    assert.equal(rawDisk.results[firstResult.resultId]?.acceptanceDecision, "accepted");

    const reloadedStore = new MatterBoardStore({ persist: true, filePath: stateFile });
    try {
      await reloadedStore.ensureLoaded();
      const reloadedResult = reloadedStore.getDeliveryResult(firstResult.resultId);
      assert.deepEqual(reloadedResult?.evidence?.changedFiles, ["server/matter/global-inbox.ts"]);
      assert.equal(reloadedResult?.evidence?.verificationStatus, "passed");
      assert.equal(reloadedResult?.acceptanceDecision, "accepted");
      assert.equal(reloadedResult?.acceptanceNote, "验收通过");
      assert.ok(reloadedResult?.acceptedAt);
    } finally {
      reloadedStore.dispose();
    }
  } finally {
    if (dispose) await dispose();
    else store?.dispose();
    await rm(tempDir, { recursive: true, force: true });
  }
});
