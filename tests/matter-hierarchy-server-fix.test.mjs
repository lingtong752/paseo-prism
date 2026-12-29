import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MatterBoardStore } from "../server/matter/store.ts";
import { HostAgentDirectoryCache } from "../server/matter/host-agent-cache.ts";
import {
  assertMatterTarget,
  buildWorkspaceBoardSnapshot,
  pickPrimaryMatterNode,
  requireMatterTarget,
} from "../server/matter/board-engine.ts";
import { selectActivityProbeCandidates } from "../server/matter/activity-probe.ts";
import { CompletionBatches } from "../server/matter/completion-batches.ts";
import {
  archiveMatterWithPaseo,
  unarchiveMatterWithPaseo,
} from "../server/matter/archive-linkage.ts";
import {
  MATTER_ORCHESTRATION_PROMPT_MARKER,
  MATTER_WORKER_PROMPT_MARKER,
  attachMatterToolsHook,
  buildWorkerDeliveryGuidance,
  createMatterAgentTools,
  resolveMatterSpawnConfig,
} from "../server/matter/tools.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import {
  boardArchiveMatterRpc,
  boardSendMessageRpc,
  boardToggleMatterHiddenRpc,
  boardUnarchiveMatterRpc,
  boardUpdateMatterRpc,
} from "../shared/matter-contracts.ts";
import {
  MATTER_ID_LABEL,
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROLE_LABEL,
  MATTER_ROOT_AGENT_ID_LABEL,
  MATTER_TITLE_LABEL,
  buildMatterAcceptanceSummary,
} from "../shared/matter-domain.ts";
import { sideChatSourceKey } from "../shared/contracts.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";

function makeAgent(id, overrides = {}) {
  return {
    id,
    workspaceId: "ws-a",
    parentAgentId: null,
    cwd: "/repo/ws-a",
    provider: "codex",
    model: "gpt-5",
    currentModeId: "full-access",
    availableModes: [{ id: "full-access", permissionTier: "dangerous", isUnattended: true }],
    thinkingOptionId: "high",
    title: `Agent ${id}`,
    status: "idle",
    activeTurn: null,
    nextTurnPending: false,
    background: false,
    internal: false,
    archivedAt: null,
    attentionReason: null,
    attentionTimestamp: null,
    pendingPermissions: [],
    lastError: null,
    labels: {},
    metadata: {},
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T01:05:00.000Z",
    ...overrides,
  };
}

function createMockPaseo(initialAgents = []) {
  const byId = new Map(initialAgents.map((a) => [a.id, { ...a }]));
  const sentMessages = [];
  const timelineAppends = [];
  const archivedCalls = [];
  const reloadedCalls = [];

  const paseo = {
    agents: {
      list: async ({ filter } = {}) => {
        const list = [...byId.values()].filter((agent) => {
          if (!filter?.includeArchived && agent.archivedAt) return false;
          if (filter?.workspaceId && agent.workspaceId !== filter.workspaceId) return false;
          return true;
        });
        return {
          entries: list.map((agent) => ({ agent: { ...agent } })),
          pageInfo: { hasMore: false },
        };
      },
      ref: (id) => ({
        refresh: async () => {
          const found = byId.get(id);
          return found ? { agent: { ...found } } : null;
        },
        send: async (message, opts) => {
          sentMessages.push({ id, message, opts });
        },
        archive: async () => {
          const found = byId.get(id);
          if (!found) throw new Error("missing");
          const archivedAt = "2026-12-26T03:00:00.000Z";
          found.archivedAt = archivedAt;
          found.status = "closed";
          archivedCalls.push(id);
          return { archivedAt };
        },
        reload: async () => {
          const found = byId.get(id);
          if (!found) throw new Error("missing");
          found.archivedAt = null;
          found.status = "idle";
          reloadedCalls.push(id);
          return { agent: { ...found } };
        },
        timeline: {
          read: async () => ({
            entries: [
              {
                entry: {
                  kind: "assistant_message",
                  text: `Summary from ${id}`,
                  timestamp: "2026-12-26T01:10:00.000Z",
                },
              },
            ],
          }),
          append: async (entry) => {
            timelineAppends.push({ id, entry });
          },
        },
      }),
    },
    workspaces: {
      ref: (workspaceId) => ({
        refresh: async () => ({ id: workspaceId, workspaceDirectory: `/repo/${workspaceId}` }),
        agents: {
          create: async (req) => {
            const newId = `created-${byId.size + 1}`;
            const created = makeAgent(newId, {
              workspaceId,
              parentAgentId: req.parent ?? null,
              title: req.title,
              labels: req.labels ?? {},
              status: "initializing",
            });
            byId.set(newId, created);
            return { id: newId };
          },
        },
      }),
    },
    providers: {
      listModes: async (provider) => ({
        provider,
        modes: [{ id: "full-access", permissionTier: "dangerous", isUnattended: true }],
      }),
      listModels: async (provider) => ({
        provider,
        models: [{ id: "gpt-5", provider, isDefault: true, isSelectable: true }],
      }),
    },
  };

  return { paseo, byId, sentMessages, timelineAppends, archivedCalls, reloadedCalls };
}

function createMockServer() {
  const rpcs = new Map();
  const hooks = new Map();
  const server = {
    handle(contract, handler) {
      rpcs.set(contract.name ?? contract, handler);
      return () => rpcs.delete(contract.name ?? contract);
    },
    registerSettings() {
      return {
        read: async () => ({}),
        subscribe: () => () => {},
      };
    },
    addHook(name, handler) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {
        const current = hooks.get(name) ?? [];
        hooks.set(name, current.filter((fn) => fn !== handler));
      };
    },
  };
  return { server, rpcs, hooks };
}

// ──────────────────────────────────────────────────────────────────────────────
// Fix #1: MatterBoardStore freezes filePath at construction & never drifts
// ──────────────────────────────────────────────────────────────────────────────
test("Fix #1: MatterBoardStore 构造时固化 filePath，后续修改 PASEO_HOME 不漂移污染其他目录", async () => {
  const dirA = await mkdtemp(join(tmpdir(), "prism-fix1-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "prism-fix1-b-"));
  const prevHome = process.env.PASEO_HOME;
  let storeFromEnv;
  let storeExplicit;
  try {
    process.env.PASEO_HOME = dirA;
    storeFromEnv = new MatterBoardStore({ persist: true });
    const expectedA = join(dirA, "plugin-data", "paseo-prism", "matter-board-state.json");
    assert.equal(storeFromEnv.getFilePath(), expectedA);

    const explicitFile = join(dirA, "custom-state.json");
    storeExplicit = new MatterBoardStore({ persist: true, filePath: explicitFile });
    assert.equal(storeExplicit.getFilePath(), explicitFile);

    // Simulate env restore / drift before flushSave & dispose
    process.env.PASEO_HOME = dirB;
    await storeFromEnv.ensureLoaded();
    storeFromEnv.upsertMatter("m-frozen", { workspaceId: "ws-a", title: "冻结路径" });
    await storeFromEnv.flushSave();

    await storeExplicit.ensureLoaded();
    storeExplicit.upsertMatter("m-explicit", { workspaceId: "ws-a", title: "显式路径" });
    await storeExplicit.flushSave();

    assert.equal(existsSync(expectedA), true);
    assert.equal(existsSync(explicitFile), true);
    assert.equal(existsSync(join(dirB, "plugin-data", "paseo-prism", "matter-board-state.json")), false);
  } finally {
    if (storeFromEnv) await storeFromEnv.flushSave().catch(() => {});
    storeFromEnv?.dispose();
    if (storeExplicit) await storeExplicit.flushSave().catch(() => {});
    storeExplicit?.dispose();
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// Fix #2: No +1h fake duration on close/archive, real workspaceId on archive
// ──────────────────────────────────────────────────────────────────────────────
test("Fix #2: 关闭/归档不伪造 +1h 耗时，用户点开推高 updatedAt 不污染耗时，归档按子代理真实 workspaceId 落盘", async () => {
  const store = new MatterBoardStore({ persist: false });
  const hostCache = new HostAgentDirectoryCache();

  const root = makeAgent("l0", { workspaceId: "ws-a" });
  const worker = makeAgent("w-close", {
    workspaceId: "ws-b",
    parentAgentId: "l0",
    status: "running",
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T01:08:00.000Z",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ROOT_AGENT_ID_LABEL]: "l0" },
  });
  hostCache.replaceAll([root, worker]);
  assert.equal(hostCache.getLastNonClosedActiveAt("w-close"), "2026-12-26T01:08:00.000Z");

  // Closed snapshot arrives 2 hours later; lastNonClosedActiveAt must NOT be bumped to 03:08:00Z
  hostCache.upsertAgent({ ...worker, status: "closed", updatedAt: "2026-12-26T03:08:00.000Z" });
  assert.equal(hostCache.getLastNonClosedActiveAt("w-close"), "2026-12-26T01:08:00.000Z");

  // Close without endedAtHint and without prior turn.after: must NEVER stamp now/closeTime
  store.recordTurnBefore("w-no-hint", "ws-a", "turn-1");
  store.getRuntime("w-no-hint").turnStartedAt = "2026-12-26T01:00:00.000Z";
  store.getRuntime("w-no-hint").lastActiveAt = "2026-12-26T01:00:00.000Z";
  store.recordAgentClosed("w-no-hint", "ws-a", null);
  const rtNoHint = store.getRuntime("w-no-hint");
  assert.equal(rtNoHint.endedByCloseFallback, true);
  assert.equal(rtNoHint.turnEndedAt, null);

  // Later user clicks open w-no-hint, bumping updatedAt by +2h -> board card must NOT show +2h duration
  const clickedAgent = makeAgent("w-no-hint", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    status: "closed",
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T03:00:00.000Z",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ROOT_AGENT_ID_LABEL]: "l0" },
  });
  const snapshot = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-a",
    agents: [root, clickedAgent],
    store,
  });
  const card = snapshot.matters.find((m) => m.agentId === "w-no-hint");
  assert.ok(card);
  assert.equal(card.executors[0]?.currentTurn?.endedAt ?? null, null);
  assert.equal(card.acceptance.wallDurationMs, null);

  // buildMatterAcceptanceSummary excludes turns with outcome === null
  const summaryOnlyNull = buildMatterAcceptanceSummary({
    executors: [
      {
        agentId: "w-no-hint",
        matterId: "w-no-hint",
        title: "W",
        role: "worker",
        waveIndex: 1,
        executionState: "completed",
        runtimeStatus: "closed",
        attentionKind: "none",
        pendingPermissionCount: 0,
        lastError: null,
        archived: false,
        currentTurn: {
          turnId: "t1",
          startedAt: "2026-12-26T01:00:00.000Z",
          endedAt: "2026-12-26T03:00:00.000Z",
          outcome: null,
        },
      },
    ],
    batches: [],
    results: [],
    hasBlockingAttention: false,
    archived: false,
  });
  assert.equal(summaryOnlyNull.wallDurationMs, null);

  // archiveMatterWithPaseo records cross-workspace child's real workspaceId ("ws-b"), not parent's ("ws-a")
  const lead = makeAgent("lead-arch", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    status: "idle",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ROOT_AGENT_ID_LABEL]: "l0" },
  });
  const subCross = makeAgent("sub-cross", {
    workspaceId: "ws-b",
    parentAgentId: "lead-arch",
    status: "idle",
    updatedAt: "2026-12-26T01:12:00.000Z",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_PARENT_LEAD_ID_LABEL]: "lead-arch" },
  });
  const { paseo } = createMockPaseo([root, lead, subCross]);
  const archRes = await archiveMatterWithPaseo({
    paseo,
    workspaceId: "ws-a",
    agentId: "lead-arch",
    store,
    extraAgents: [root, lead, subCross],
  });
  assert.deepEqual(archRes.archivedAgentIds.sort(), ["lead-arch", "sub-cross"]);
  assert.equal(store.getRuntime("sub-cross")?.workspaceId, "ws-b");
  assert.equal(store.getRuntime("lead-arch")?.workspaceId, "ws-a");
  hostCache.dispose();
});

// ──────────────────────────────────────────────────────────────────────────────
// Fix #3: Clean leadAgentId, legacy multi-lead peer card, & idempotent self-heal
// ──────────────────────────────────────────────────────────────────────────────
test("Fix #3: 历史多 lead 同父无 L2 兼容为 isPeerWorkerGroup 且主节点保留在 batchMembers，全成员参与状态与活动探测", () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("l0", { workspaceId: "ws-a" });
  const peerLeadA = makeAgent("legacy-lead-1", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    status: "idle",
    createdAt: "2026-12-24T10:00:00.000Z",
    updatedAt: "2026-12-24T10:05:00.000Z",
    attentionReason: "permission",
    pendingPermissions: [{ id: "perm-1", name: "Bash" }],
    labels: {
      [MATTER_ROLE_LABEL]: "lead",
      [MATTER_ID_LABEL]: "mtr-legacy-batch",
      [MATTER_ROOT_AGENT_ID_LABEL]: "l0",
    },
  });
  const peerLeadB = makeAgent("legacy-lead-2", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    status: "running",
    createdAt: "2026-12-24T10:00:05.000Z",
    updatedAt: "2026-12-24T10:06:00.000Z",
    labels: {
      [MATTER_ROLE_LABEL]: "lead",
      [MATTER_ID_LABEL]: "mtr-legacy-batch",
      [MATTER_ROOT_AGENT_ID_LABEL]: "l0",
    },
  });

  const snapshot = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-a",
    agents: [root, peerLeadA, peerLeadB],
    store,
  });
  assert.equal(snapshot.matters.length, 1);
  const card = snapshot.matters[0];
  assert.equal(card.isPeerWorkerGroup, true);
  assert.equal(card.leadAgentId, null);
  assert.deepEqual(
    card.batchMembers.map((m) => m.agentId).sort(),
    ["legacy-lead-1", "legacy-lead-2"],
  );
  // Primary node's own attention is marked isSubagent: true in peer worker group
  const primaryPerm = card.attentions.find((a) => a.agentId === "legacy-lead-1");
  assert.ok(primaryPerm);
  assert.equal(primaryPerm.isSubagent, true);
  // Both peerLeadA (permission) and peerLeadB (running) are visible in subagents
  assert.deepEqual(
    card.subagents.map((m) => m.agentId).sort(),
    ["legacy-lead-1", "legacy-lead-2"],
  );

  // activity-probe picks up running non-primary peer member
  const probeIds = selectActivityProbeCandidates([root, peerLeadA, peerLeadB], store, {
    workspaceId: "ws-a",
  });
  assert.equal(probeIds.has("legacy-lead-2"), true);
  assert.equal(typeof pickPrimaryMatterNode, "function");
});

test("Fix #3: MatterBoardStore 加载与对账幂等自愈（假占位、worker-e2e 残留、脏 leadAgentId、僵尸批次与全归档同步）", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "prism-fix3-heal-"));
  const stateFile = join(tempDir, "matter-board-state.json");
  let store;
  try {
    await writeFile(
      stateFile,
      JSON.stringify({
        version: 2,
        matters: {
          "worker-e2e": {
            matterId: "worker-e2e",
            agentId: "worker-e2e",
            leadAgentId: "worker-e2e",
            executorIds: ["worker-e2e"],
            workspaceId: "w",
            title: "e2e residue",
            archived: false,
          },
          "mtr-dirty": {
            matterId: "mtr-dirty",
            agentId: "mtr-dirty",
            leadAgentId: "w-1",
            executorIds: ["mtr-dirty", "w-1", "w-2"],
            workspaceId: "ws-a",
            title: "脏数据事项",
            archived: false,
          },
        },
        agentMatterLinks: {
          "worker-e2e": "worker-e2e",
          "mtr-dirty": "mtr-dirty",
          "w-1": "mtr-dirty",
          "w-2": "mtr-dirty",
        },
        sessionMeta: {
          "worker-e2e": { agentId: "worker-e2e", workspaceId: "w", role: "worker", labels: {} },
          "w-1": { agentId: "w-1", workspaceId: "ws-a", role: "worker", labels: { "matter.role": "worker" } },
          "w-2": { agentId: "w-2", workspaceId: "ws-a", role: "worker", labels: { "matter.role": "worker" } },
        },
        runtime: {
          "worker-e2e": { agentId: "worker-e2e", workspaceId: "w", pendingPermissions: {} },
          "w-1": {
            agentId: "w-1",
            workspaceId: "ws-a",
            turnStartedAt: "2026-12-26T01:00:00.000Z",
            turnEndedAt: "2026-12-26T01:05:00.000Z",
            lastTurnOutcome: "completed",
            pendingPermissions: {},
          },
          "w-2": {
            agentId: "w-2",
            workspaceId: "ws-a",
            turnStartedAt: "2026-12-26T01:00:00.000Z",
            turnEndedAt: "2026-12-26T01:06:00.000Z",
            lastTurnOutcome: "completed",
            pendingPermissions: {},
          },
        },
        batches: {
          "batch-zombie": {
            batchId: "batch-zombie",
            matterId: "mtr-dirty",
            parentAgentId: "l0",
            waveIndex: 1,
            agentIds: ["w-1", "w-2"],
            status: "running",
            startedAt: "2026-12-26T01:00:00.000Z",
            endedAt: null,
            wallDurationMs: null,
            completedCount: 0,
            failedCount: 0,
            canceledCount: 0,
          },
          "batch-settled": {
            batchId: "batch-settled",
            matterId: "mtr-dirty",
            parentAgentId: "l0",
            waveIndex: 1,
            agentIds: ["w-1", "w-2"],
            status: "settled",
            startedAt: "2026-12-26T01:00:00.000Z",
            endedAt: "2026-12-26T01:06:00.000Z",
            wallDurationMs: 360_000,
            completedCount: 2,
            failedCount: 0,
            canceledCount: 0,
          },
          "batch-stuck": {
            batchId: "batch-stuck",
            matterId: "mtr-dirty",
            parentAgentId: "l0",
            waveIndex: 2,
            agentIds: ["w-1"],
            status: "running",
            startedAt: "2026-12-26T01:00:00.000Z",
            endedAt: null,
            wallDurationMs: null,
            completedCount: 0,
            failedCount: 0,
            canceledCount: 0,
          },
        },
        results: {},
        workspaces: {},
      }),
      "utf8",
    );

    store = new MatterBoardStore({ persist: true, filePath: stateFile });
    await store.ensureLoaded();

    assert.equal(store.getMatterById("worker-e2e"), undefined);
    assert.equal(store.getRuntime("worker-e2e"), undefined);

    const dirty = store.getMatterById("mtr-dirty");
    assert.ok(dirty);
    assert.equal(dirty.leadAgentId, null);
    assert.notEqual(dirty.agentId, "mtr-dirty");
    assert.equal(dirty.executorIds.includes("mtr-dirty"), false);

    // Duplicate zombie running batch removed; stuck running batch settled
    assert.equal(store.getExecutionBatch("batch-zombie"), undefined);
    assert.equal(store.getExecutionBatch("batch-settled")?.status, "settled");
    assert.equal(store.getExecutionBatch("batch-stuck")?.status, "settled");

    // Reconcile when all real members are archived -> syncs matter archived: true
    store.reconcileObservedAgents([
      { id: "w-1", archivedAt: "2026-12-26T02:00:00.000Z" },
      { id: "w-2", archivedAt: "2026-12-26T02:01:00.000Z" },
    ]);
    assert.equal(store.getMatterById("mtr-dirty")?.archived, true);

    // Idempotent second call returns false
    assert.equal(store.healPersistedState(), false);

    await store.flushSave();
    const onDisk = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(onDisk.matters["worker-e2e"], undefined);
    assert.equal(onDisk.matters["mtr-dirty"].leadAgentId, null);
    assert.equal(onDisk.matters["mtr-dirty"].archived, true);
    assert.equal(onDisk.agentMatterLinks["mtr-dirty"], undefined);
  } finally {
    if (store) await store.flushSave().catch(() => {});
    store?.dispose();
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// Fix #4: L2 Worker completion doesn't overwrite shared summary or create orphans
// ──────────────────────────────────────────────────────────────────────────────
test("Fix #4: L2 Worker 完工仅写 deliveryResults，不覆写 L1 共享摘要/工作区且不造孤儿 matters；原生子代理继承 L1 matterId", async () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("l0", { workspaceId: "ws-a" });
  const lead = makeAgent("lead-1", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-shared" },
  });
  const workerNative = makeAgent("w-native", {
    workspaceId: "ws-b",
    parentAgentId: "lead-1",
    labels: {}, // spawned natively without matter.id
  });
  const workerTagged = makeAgent("w-tagged", {
    workspaceId: "ws-a",
    parentAgentId: "lead-1",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-shared" },
  });
  store.upsertAgentSessionMeta("lead-1", {
    workspaceId: "ws-a",
    role: "lead",
    labels: lead.labels,
  });
  store.upsertMatter("mtr-shared", {
    matterId: "mtr-shared",
    agentId: "lead-1",
    leadAgentId: "lead-1",
    workspaceId: "ws-a",
    title: "共享主线",
    summary: "L1 人工汇报摘要",
  });
  store.linkAgentToMatter("lead-1", "mtr-shared", "ws-a", { leadAgentId: "lead-1" });

  const { paseo, timelineAppends } = createMockPaseo([root, lead, workerNative, workerTagged]);
  const hostCache = new HostAgentDirectoryCache();
  hostCache.replaceAll([root, lead, workerNative, workerTagged]);
  const batches = new CompletionBatches(store, {
    hostCache,
    persist: false,
  });

  // Both workers start under lead-1 (one native without matter.id, one tagged with mtr-shared)
  store.recordTurnBefore("w-native", "ws-b", "t-n");
  store.recordTurnBefore("w-tagged", "ws-a", "t-t");
  batches.start(workerNative, paseo);
  batches.start(workerTagged, paseo);

  // First worker finishes while second is still running -> must NOT settle early (same inherited matterId!)
  store.recordTurnAfter("w-native", "ws-b", { kind: "completed" }, "t-n");
  await batches.finish(workerNative, paseo, { kind: "completed" });
  assert.equal(timelineAppends.length, 0);

  // Second worker finishes -> batch settles once together!
  store.recordTurnAfter("w-tagged", "ws-a", { kind: "completed" }, "t-t");
  await batches.finish(workerTagged, paseo, { kind: "completed" });
  assert.equal(timelineAppends.length, 1);

  // L1 shared matter summary & workspaceId untouched; no orphan matters created for w-native/w-tagged
  assert.equal(store.getMatterById("mtr-shared")?.summary, "L1 人工汇报摘要");
  assert.equal(store.getMatterById("mtr-shared")?.workspaceId, "ws-a");
  assert.equal(store.getMatterById("w-native"), undefined);
  assert.equal(store.getMatterById("w-tagged"), undefined);
  const matterResults = store.getResultsForMatter("mtr-shared", ["lead-1", "w-native", "w-tagged"]);
  assert.deepEqual(
    matterResults.map((r) => r.agentId).sort(),
    ["w-native", "w-tagged"],
  );
  hostCache.dispose();
});

// ──────────────────────────────────────────────────────────────────────────────
// Fix #5: Cross-layer permission hard isolation & labels
// ──────────────────────────────────────────────────────────────────────────────
test("Fix #5: 原生子代理降权、L1 禁派 lead、看板与派发工具统一守卫、共享提醒全成员校验、关闭编排仍剥离 worker 工具及 L0 直派标签", async () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("l0", { workspaceId: "ws-a" });
  const lead = makeAgent("lead-1", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-sec" },
  });
  const worker = makeAgent("w-1", {
    workspaceId: "ws-a",
    parentAgentId: "lead-1",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-sec" },
  });
  const workerErr = makeAgent("w-2", {
    workspaceId: "ws-b",
    parentAgentId: "lead-1",
    status: "idle",
    attentionReason: "permission",
    pendingPermissions: [{ id: "p-1", name: "Write" }],
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-sec" },
  });
  const nativeDepth1 = makeAgent("native-d1", {
    workspaceId: "ws-a",
    parentAgentId: "l0",
    labels: {},
  });
  const nativeUnderLead = makeAgent("native-d2", {
    workspaceId: "ws-a",
    parentAgentId: "lead-1",
    labels: {},
  });
  const asideHelper = makeAgent("aside-1", {
    workspaceId: "ws-a",
    metadata: { [sideChatSourceKey]: "l0" },
  });

  const hostCache = new HostAgentDirectoryCache();
  hostCache.replaceAll([root, lead, worker, workerErr, nativeDepth1, nativeUnderLead, asideHelper]);
  store.upsertAgentSessionMeta("lead-1", { workspaceId: "ws-a", role: "lead", labels: lead.labels });
  store.upsertAgentSessionMeta("w-1", { workspaceId: "ws-a", role: "worker", labels: worker.labels });
  store.linkAgentToMatter("lead-1", "mtr-sec", "ws-a", { leadAgentId: "lead-1", title: "安全事项" });
  store.linkAgentToMatter("w-1", "mtr-sec", "ws-a", { leadAgentId: null });
  store.linkAgentToMatter("w-2", "mtr-sec", "ws-b", { leadAgentId: null });

  const { paseo } = createMockPaseo([root, lead, worker, workerErr, nativeDepth1, nativeUnderLead, asideHelper]);
  const tools = createMatterAgentTools({
    store,
    hostCache,
    notifyWorkspaceChanged: () => {},
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.equal(byName.matter_clear_attention, undefined);
  assert.equal(byName.matter_get_config, undefined);
  const notif = { send: async () => ({ status: "sent" }) };

  // 1) L1 lead explicitly passing role: "lead" is rejected
  const leadSpawnLead = await byName.matter_spawn_agent.execute(
    { title: "嵌套 lead", prompt: "do work", role: "lead" },
    { agent: lead, paseo, notifications: notif },
  );
  assert.equal(leadSpawnLead.isError, true);
  assert.equal(leadSpawnLead.structuredContent.code, "lead_spawn_lead_forbidden");

  // 2) All matter_* tools (including matter_update clearAttention) hard-reject worker, native subagent, and companion helper
  for (const [toolName, payload] of [
    ["matter_spawn_agent", { title: "x", prompt: "y" }],
    ["matter_update", { summary: "x" }],
    ["matter_update", { clearAttention: true }],
  ]) {
    const resWorker = await byName[toolName].execute(payload, { agent: worker, paseo, notifications: notif });
    assert.equal(resWorker.isError, true, `${toolName} must reject worker`);
    assert.equal(resWorker.structuredContent.code, "worker_forbidden");

    const resNative = await byName[toolName].execute(payload, { agent: nativeDepth1, paseo, notifications: notif });
    assert.equal(resNative.isError, true, `${toolName} must reject native subagent`);
    assert.equal(resNative.structuredContent.code, "worker_forbidden");

    const resAside = await byName[toolName].execute(payload, { agent: asideHelper, paseo, notifications: notif });
    assert.equal(resAside.isError, true, `${toolName} must reject aside helper`);
    assert.equal(resAside.structuredContent.code, "caller_unavailable");
  }

  // 3) matter_update({ clearAttention: true }) checks ALL active members of shared matter (w-2 has pending permission -> blocked)
  const clearBlocked = await byName.matter_update.execute(
    { matterId: "mtr-sec", clearAttention: true },
    { agent: lead, paseo, notifications: notif },
  );
  assert.equal(clearBlocked.isError, true);
  assert.equal(clearBlocked.structuredContent.code, "active_attention");

  // 4) matter_update targeting cross-workspace executor w-2 does NOT overwrite shared matter's ws-a workspaceId
  const updCross = await byName.matter_update.execute(
    { matterId: "mtr-sec", agentId: "w-2", summary: "跨仓进度更新" },
    { agent: lead, paseo, notifications: notif },
  );
  assert.notEqual(updCross.isError, true);
  assert.equal(store.getMatterById("mtr-sec")?.workspaceId, "ws-a");
  assert.equal(store.getMatterById("mtr-sec")?.leadAgentId, "lead-1");

  // 5) L0 direct-spawning worker writes matter.root_agent_id + matter.title and keeps title even without matterId
  const spawnCfg = resolveMatterSpawnConfig({
    caller: root,
    input: { title: "单点修复", prompt: "fix", role: "worker", matterTitle: "登录修复专项" },
    settings: normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  assert.equal(spawnCfg.labels[MATTER_ROOT_AGENT_ID_LABEL], "l0");
  assert.equal(spawnCfg.labels[MATTER_PARENT_LEAD_ID_LABEL], undefined);
  assert.equal(spawnCfg.labels[MATTER_TITLE_LABEL], "登录修复专项");

  const l0SpawnRes = await byName.matter_spawn_agent.execute(
    { title: "单点修复", prompt: "fix", role: "worker", matterTitle: "登录修复专项" },
    { agent: root, paseo, notifications: notif },
  );
  assert.notEqual(l0SpawnRes.isError, true);
  const spawnedId = l0SpawnRes.structuredContent.agentId;
  const savedSingle = store.getMatterById(spawnedId);
  assert.equal(savedSingle?.title, "登录修复专项");
  assert.equal(savedSingle?.leadAgentId, null);

  // 6) Worker guidance enforces semantic redlines (no L3 splitting, no tool name leak, no "除非任务极复杂" loophole)
  const workerGuidance = buildWorkerDeliveryGuidance();
  assert.match(workerGuidance, /禁继续分裂 L3 子会话/);
  assert.doesNotMatch(workerGuidance, /matter_spawn_agent|matter_update|matter_clear_attention|matter_get_config/);
  assert.doesNotMatch(workerGuidance, /除非任务极复杂/);

  // 7) agent.open.before: native subagent downgraded & orchestration=false still strips/guides cached worker
  let orchestrationEnabled = true;
  const { server, hooks } = createMockServer();
  const detach = attachMatterToolsHook(server, {
    store,
    hostCache,
    notifyWorkspaceChanged: () => {},
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: orchestrationEnabled }),
  });
  try {
    const openHook = hooks.get("agent.open.before")[0];
    const createBefore = hooks.get("agent.create.before")[0];
    const capabilities = { tools: true, disabledTools: [], appendSystemPrompt: true };

    // Native depth-1 subagent: no L0 prompt, matter_* tools stripped
    const d1Out = await openHook({
      request: {
        agentId: "native-d1",
        parentAgentId: "l0",
        workspaceId: "ws-a",
        purpose: "interactive",
        labels: {},
        capabilities,
        tools: [{ name: "read" }, { name: "matter_spawn_agent" }],
      },
    });
    assert.deepEqual(d1Out.tools.map((t) => t.name), ["read"]);
    assert.equal(d1Out.appendSystemPrompt.some((s) => s.includes(MATTER_ORCHESTRATION_PROMPT_MARKER)), false);
    assert.equal(d1Out.appendSystemPrompt.length, 0);

    // Native subagent under lead -> converges to worker
    const d2Out = await openHook({
      request: {
        agentId: "native-d2",
        parentAgentId: "lead-1",
        workspaceId: "ws-a",
        purpose: "interactive",
        labels: {},
        capabilities,
        tools: [{ name: "read" }, { name: "matter_update" }],
      },
    });
    assert.deepEqual(d2Out.tools.map((t) => t.name), ["read"]);
    assert.equal(d2Out.appendSystemPrompt.length, 1);
    assert.ok(d2Out.appendSystemPrompt[0].includes(MATTER_WORKER_PROMPT_MARKER));

    // enableOrchestration === false: worker identified from cached sessionMeta still stripped & guided
    orchestrationEnabled = false;
    const offWorkerOut = await openHook({
      request: {
        agentId: "w-1",
        workspaceId: "ws-a",
        purpose: "interactive",
        labels: {}, // omitted in request, must resolve from cached sessionMeta!
        capabilities,
        tools: [{ name: "read" }, { name: "matter_update" }, { name: "matter_spawn_agent" }],
      },
    });
    assert.deepEqual(offWorkerOut.tools.map((t) => t.name), ["read"]);
    assert.equal(offWorkerOut.appendSystemPrompt.length, 1);
    assert.ok(offWorkerOut.appendSystemPrompt[0].includes(MATTER_WORKER_PROMPT_MARKER));

    // agent.create.before filters aside helper without crashing
    const asideCreateRes = await createBefore({
      request: {
        workspaceId: "ws-a",
        config: {
          cwd: "/repo/ws-a",
          provider: "codex",
          title: "Aside",
          internal: false,
          metadata: { [sideChatSourceKey]: "l0" },
        },
      },
    });
    assert.equal(asideCreateRes, undefined);
  } finally {
    detach();
    hostCache.dispose();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// Fix #6: Cross-workspace write RPCs allowed, target-workspace ghost card eliminated,
//         unarchive restores archived peers when primary is active, shared metadata preserved
// ──────────────────────────────────────────────────────────────────────────────
test("Fix #6: 跨工作区写 RPC 放通、目标仓不产生幽灵顶层卡、主节点未归档仍解档 peer、隐藏/更新不覆写共享元数据", async () => {
  const store = new MatterBoardStore({ persist: false });
  const rootA = makeAgent("root-a", { workspaceId: "ws-a", title: "Root A" });
  const leadA = makeAgent("lead-a", {
    workspaceId: "ws-a",
    parentAgentId: "root-a",
    title: "Lead A",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-xws" },
  });
  const childB = makeAgent("child-b", {
    workspaceId: "ws-b",
    parentAgentId: "lead-a",
    title: "Cross Worker B",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_PARENT_LEAD_ID_LABEL]: "lead-a", [MATTER_ID_LABEL]: "mtr-xws" },
  });
  const unrelatedB = makeAgent("unrelated-b", {
    workspaceId: "ws-b",
    title: "Unrelated B",
  });

  store.linkAgentToMatter("lead-a", "mtr-xws", "ws-a", { leadAgentId: "lead-a", title: "跨仓事项" });
  store.linkAgentToMatter("child-b", "mtr-xws", "ws-b", { leadAgentId: null });

  const allAgents = [rootA, leadA, childB, unrelatedB];
  const hostCache = new HostAgentDirectoryCache();
  hostCache.replaceAll(allAgents);
  const { paseo, sentMessages } = createMockPaseo(allAgents);

  // 1) assertMatterTarget / requireMatterTarget allow cross-ws descendant of ws-a, reject unrelated ws-b agent
  assert.doesNotThrow(() => assertMatterTarget(childB, "ws-a", "child-b", { agents: allAgents, hostCache, store }));
  const verifiedChild = await requireMatterTarget(paseo, "ws-a", "child-b", { hostCache, store });
  assert.equal(verifiedChild.id, "child-b");
  await assert.rejects(() => requireMatterTarget(paseo, "ws-a", "unrelated-b", { hostCache, store }), /sessionMissing/);

  // 2) Workspace B board snapshot MUST NOT promote child-b into a ghost top-level card
  const snapB = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-b",
    agents: allAgents,
    allAgents,
    hostCache,
    store,
  });
  assert.equal(snapB.matters.some((m) => m.agentId === "child-b"), false);

  // 3) Cross-workspace write RPCs via registerMatterBoardServer (send, toggle-hidden, update)
  const { server, rpcs, hooks } = createMockServer();
  const dispose = registerMatterBoardServer(server, store, { hostCache });
  try {
    // agent.create.after merges labels into hostCache
    const createAfter = hooks.get("agent.create.after")[0];
    await createAfter(
      {
        agent: {
          id: "new-hook-child",
          workspaceId: "ws-b",
          parentAgentId: "lead-a",
          labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-xws" },
        },
      },
      { paseo },
    );
    assert.equal(hostCache.getAgent("new-hook-child")?.labels?.[MATTER_ROLE_LABEL], "worker");

    const sendRes = await rpcs.get(boardSendMessageRpc.name)(
      { workspaceId: "ws-a", agentId: "child-b", message: "继续推进" },
      { paseo },
    );
    assert.equal(sendRes.ok, true);
    assert.equal(sentMessages[0].id, "child-b");

    // toggle-hidden & update-matter on shared matterId targeting child-b do NOT overwrite agentId/leadAgentId/workspaceId
    await rpcs.get(boardToggleMatterHiddenRpc.name)(
      { workspaceId: "ws-a", agentId: "child-b", matterId: "mtr-xws", hidden: true },
      { paseo },
    );
    assert.equal(store.getMatterById("mtr-xws")?.agentId, "lead-a");
    assert.equal(store.getMatterById("mtr-xws")?.leadAgentId, "lead-a");
    assert.equal(store.getMatterById("mtr-xws")?.workspaceId, "ws-a");
    assert.equal(store.getMatterById("mtr-xws")?.hidden, true);

    await rpcs.get(boardUpdateMatterRpc.name)(
      { workspaceId: "ws-a", agentId: "child-b", matterId: "mtr-xws", summary: "看板人工更新" },
      { paseo },
    );
    assert.equal(store.getMatterById("mtr-xws")?.agentId, "lead-a");
    assert.equal(store.getMatterById("mtr-xws")?.leadAgentId, "lead-a");
    assert.equal(store.getMatterById("mtr-xws")?.workspaceId, "ws-a");

    // Cross-workspace archive & unarchive RPC
    await rpcs.get(boardArchiveMatterRpc.name)(
      { workspaceId: "ws-a", agentId: "child-b" },
      { paseo },
    );
    assert.ok(hostCache.getAgent("child-b")?.archivedAt);

    await rpcs.get(boardUnarchiveMatterRpc.name)(
      { workspaceId: "ws-a", agentId: "child-b" },
      { paseo },
    );
    assert.equal(hostCache.getAgent("child-b")?.archivedAt, null);
  } finally {
    await dispose();
  }

  // 4) unarchiveMatterWithPaseo restores archived peer even when primary node is NOT archived
  const peerStore = new MatterBoardStore({ persist: false });
  const pRoot = makeAgent("p-root", { workspaceId: "ws-a" });
  const peerLive = makeAgent("peer-1", {
    workspaceId: "ws-a",
    parentAgentId: "p-root",
    archivedAt: null,
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-peers" },
  });
  const peerArchived = makeAgent("peer-2", {
    workspaceId: "ws-b",
    parentAgentId: "p-root",
    status: "closed",
    archivedAt: "2026-12-26T02:00:00.000Z",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-peers" },
  });
  peerStore.linkAgentToMatter("peer-1", "mtr-peers", "ws-a", { leadAgentId: null });
  peerStore.linkAgentToMatter("peer-2", "mtr-peers", "ws-b", { leadAgentId: null });
  const { paseo: peerPaseo, reloadedCalls } = createMockPaseo([pRoot, peerLive, peerArchived]);
  const unarchRes = await unarchiveMatterWithPaseo({
    paseo: peerPaseo,
    workspaceId: "ws-a",
    agentId: "peer-1",
    matterId: "mtr-peers",
    store: peerStore,
    agents: [pRoot, peerLive, peerArchived],
  });
  assert.equal(unarchRes.unarchivedInPaseo, true);
  assert.deepEqual(unarchRes.unarchivedAgentIds, ["peer-2"]);
  assert.deepEqual(reloadedCalls, ["peer-2"]);
  hostCache.dispose();
});
