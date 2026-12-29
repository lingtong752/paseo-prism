import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isPeerWorkerAggregateCard } from "../client/matter/model.ts";
import { unarchiveMatterWithPaseo } from "../server/matter/archive-linkage.ts";
import { buildWorkspaceBoardSnapshot } from "../server/matter/board-engine.ts";
import { CompletionBatches } from "../server/matter/completion-batches.ts";
import { HostAgentDirectoryCache } from "../server/matter/host-agent-cache.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import { createMatterAgentTools } from "../server/matter/tools.ts";
import {
  boardRestoreAllHiddenRpc,
  boardUnarchiveMatterRpc,
} from "../shared/matter-contracts.ts";
import { MATTER_ID_LABEL } from "../shared/matter-domain.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";

function makeAgent(id, overrides = {}) {
  return {
    id,
    workspaceId: "ws-main",
    title: overrides.title ?? id,
    provider: "codex",
    model: "gpt-5.4",
    currentModeId: "auto",
    status: "idle",
    attentionReason: null,
    pendingPermissions: [],
    labels: {},
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

function createMockServer() {
  const hooks = new Map();
  const rpcs = new Map();
  const server = {
    addHook(name, handler) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {
        const next = (hooks.get(name) ?? []).filter((fn) => fn !== handler);
        hooks.set(name, next);
      };
    },
    handle(contract, handler) {
      rpcs.set(contract.name, handler);
      return () => rpcs.delete(contract.name);
    },
    subscribe() {
      return () => {};
    },
    registerSettings() {
      return {
        read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
        subscribe: () => () => {},
      };
    },
    settings: {
      register() {
        return {
          read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
          subscribe: () => () => {},
        };
      },
    },
  };
  return { server, hooks, rpcs };
}

function createMockPaseo(initialAgents, options = {}) {
  const agents = new Map(initialAgents.map((item) => [item.id, item]));
  const reloadCalls = [];
  const createdAgents = [];
  const appended = [];
  let createSeq = 0;

  const paseo = {
    agents: {
      list: async ({ filter } = {}) => {
        const list = [...agents.values()].filter((item) => {
          if (filter?.workspaceId && item.workspaceId !== filter.workspaceId) return false;
          if (filter?.includeArchived === false && item.archivedAt) return false;
          return true;
        });
        return {
          entries: list.map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref: (id) => ({
        refresh: async () => {
          const found = agents.get(id);
          return found ? { agent: found } : null;
        },
        reload: async () => {
          reloadCalls.push(id);
          const found = agents.get(id);
          if (found) {
            found.archivedAt = null;
            found.status = "idle";
          }
          return found ? { agent: found } : undefined;
        },
        archive: async () => {
          const found = agents.get(id);
          const archivedAt = "2026-12-26T00:10:00.000Z";
          if (found) {
            found.archivedAt = archivedAt;
            found.status = "closed";
          }
          return { archivedAt };
        },
        timeline: {
          refetch: async () => ({
            entries: [
              {
                turnId: `turn-${id}`,
                item: { type: "assistant_message", text: `完成：${id}` },
              },
            ],
          }),
          append: async (item) => {
            appended.push({ agentId: id, item });
          },
        },
      }),
    },
    workspaces: {
      ref: (workspaceId) => ({
        refresh: async () => ({ id: workspaceId, workspaceDirectory: `/tmp/${workspaceId}` }),
        agents: {
          create: async (payload) => {
            createSeq += 1;
            const childId = `spawned-${createSeq}`;
            const child = makeAgent(childId, {
              workspaceId,
              parentAgentId: payload.parent,
              title: payload.title,
              labels: payload.labels ?? {},
              status: "running",
              createdAt: `2026-12-26T00:00:0${createSeq}.000Z`,
            });
            agents.set(childId, child);
            createdAgents.push({ id: childId, payload });
            options.onCreate?.(child);
            return { id: childId };
          },
        },
      }),
    },
    providers: {
      listModes: async () => ({ provider: "codex", modes: [{ id: "auto" }] }),
      listModels: async () => ({
        provider: "codex",
        models: [{ id: "gpt-5.4", provider: "codex", isDefault: true, isSelectable: true }],
      }),
    },
  };

  return { paseo, agents, reloadCalls, createdAgents, appended };
}

test("P0-1: L0 直派 worker 传 matterId 时不污染假 ID，且保留已有合法 leadAgentId", async () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("l0-root", { title: "总管" });
  const { paseo, createdAgents } = createMockPaseo([root]);
  const tools = createMatterAgentTools({
    store,
    notifyWorkspaceChanged: () => {},
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  const spawnTool = tools.find((item) => item.name === "matter_spawn_agent");
  const updateTool = tools.find((item) => item.name === "matter_update");
  const matterId = "mtr_peer_clean";

  const first = await spawnTool.execute(
    { role: "worker", matterId, matterTitle: "并列巡检", title: "子任务 1", prompt: "执行 1" },
    { agent: root, paseo },
  );
  const second = await spawnTool.execute(
    { role: "worker", matterId, title: "子任务 2", prompt: "执行 2" },
    { agent: root, paseo },
  );

  assert.notEqual(first.isError, true);
  assert.notEqual(second.isError, true);
  assert.equal(createdAgents.length, 2);
  const w1 = first.structuredContent.agentId;
  const w2 = second.structuredContent.agentId;

  const record = store.getMatterById(matterId);
  assert.equal(record?.matterId, matterId);
  assert.equal(record?.agentId, w1);
  assert.equal(record?.leadAgentId, null);
  assert.deepEqual(record?.executorIds, [w1, w2]);
  assert.equal(record?.executorIds?.includes(matterId), false);
  assert.equal(store.resolveMatterIdForAgent(w1), matterId);
  assert.equal(store.resolveMatterIdForAgent(w2), matterId);

  // matter_update 后仍保持 leadAgentId === null，不被误写成 primaryAgentId
  await updateTool.execute(
    { matterId, summary: "两个 worker 都在推进" },
    { agent: root, paseo, notifications: { send: async () => ({ status: "sent" }) } },
  );
  assert.equal(store.getMatterById(matterId)?.leadAgentId, null);

  // 已有合法 leadAgentId 的事项再挂载 worker 时，绝不覆盖原 leadAgentId
  const leadMatterId = "mtr_with_lead";
  store.linkAgentToMatter("lead-1", leadMatterId, "ws-main", {
    leadAgentId: "lead-1",
    title: "带 L1 事项",
  });
  store.linkAgentToMatter("worker-under-lead", leadMatterId, "ws-main", {
    leadAgentId: null,
  });
  const leadRecord = store.getMatterById(leadMatterId);
  assert.equal(leadRecord?.leadAgentId, "lead-1");
  assert.deepEqual(leadRecord?.executorIds, ["lead-1", "worker-under-lead"]);
});

test("P0-1: 兼容旧持久化异常记录（agentId === matterId 不在目录中），matter_update（含 clearAttention）与 boardRestoreAllHiddenRpc 优先解析活体 executor", async () => {
  const prevHome = process.env.PASEO_HOME;
  const tempHome = await mkdtemp(join(tmpdir(), "prism-p0-legacy-"));
  let store;
  try {
    process.env.PASEO_HOME = tempHome;
    const dataDir = join(tempHome, "plugin-data", "paseo-prism");
    await mkdir(dataDir, { recursive: true });
    const legacyMatterId = "mtr_legacy_polluted";
    const foreignMatterId = "mtr_legacy_foreign";
    const stateFile = join(dataDir, "matter-board-state.json");
    await writeFile(
      stateFile,
      JSON.stringify({
        version: 2,
        matters: {
          [legacyMatterId]: {
            matterId: legacyMatterId,
            agentId: legacyMatterId,
            leadAgentId: legacyMatterId,
            executorIds: [legacyMatterId, "w-archived", "w-live"],
            workspaceId: "ws-main",
            title: "旧污染共享事项",
            stage: null,
            summary: null,
            progress: null,
            reportedStatus: "waiting_user",
            needsUser: true,
            needsUserReason: "待确认",
            recommendation: null,
            attentionAckAt: null,
            hidden: true,
            archived: false,
            archivedAt: null,
            completedAt: null,
            lastCardStatus: "waiting_user",
            statusChangedAt: "2026-12-25T10:00:00.000Z",
            updatedAt: "2026-12-25T10:00:00.000Z",
          },
        },
        agentMatterLinks: {
          [legacyMatterId]: legacyMatterId,
          "w-archived": legacyMatterId,
          "w-live": legacyMatterId,
        },
        batches: {},
        results: {},
        workspaces: {},
        runtime: {},
        sessionMeta: {},
      }),
      "utf8",
    );

    store = new MatterBoardStore({ persist: true });
    await store.ensureLoaded();

    const root = makeAgent("l0-root", { workspaceId: "ws-main" });
    const wArchived = makeAgent("w-archived", {
      workspaceId: "ws-main",
      parentAgentId: root.id,
      status: "closed",
      archivedAt: "2026-12-25T12:00:00.000Z",
      labels: { "matter.role": "worker", [MATTER_ID_LABEL]: legacyMatterId },
    });
    const wLive = makeAgent("w-live", {
      workspaceId: "ws-main",
      parentAgentId: root.id,
      status: "idle",
      labels: { "matter.role": "worker", [MATTER_ID_LABEL]: legacyMatterId },
    });
    const { paseo } = createMockPaseo([root, wArchived, wLive]);

    const tools = createMatterAgentTools({
      store,
      notifyWorkspaceChanged: () => {},
    });
    const updateTool = tools.find((item) => item.name === "matter_update");
    assert.equal(tools.find((item) => item.name === "matter_clear_attention"), undefined);
    const ctx = {
      agent: root,
      paseo,
      notifications: { send: async () => ({ status: "sent" }) },
    };

    const updated = await updateTool.execute(
      { matterId: legacyMatterId, summary: "已切到活体会话" },
      ctx,
    );
    assert.notEqual(updated.isError, true);
    assert.equal(updated.structuredContent.agentId, "w-live");
    assert.equal(store.getMatterById(legacyMatterId)?.summary, "已切到活体会话");

    // 手动重新注入污染 agentId 以分别验证 matter_update({ clearAttention: true }) 与 boardRestoreAllHiddenRpc
    store.getMatterById(legacyMatterId).agentId = legacyMatterId;
    store.getMatterById(legacyMatterId).leadAgentId = legacyMatterId;
    const cleared = await updateTool.execute({ matterId: legacyMatterId, clearAttention: true }, ctx);
    assert.notEqual(cleared.isError, true);
    assert.equal(cleared.structuredContent.agentId, "w-live");
    assert.equal(cleared.structuredContent.cleared, true);

    // 验证 boardRestoreAllHiddenRpc 对假 agentId 记录解析活体并成功恢复 hidden=false
    store.getMatterById(legacyMatterId).agentId = legacyMatterId;
    store.getMatterById(legacyMatterId).hidden = true;
    const { server, rpcs } = createMockServer();
    const dispose = registerMatterBoardServer(server, store);
    try {
      const snap = await rpcs.get(boardRestoreAllHiddenRpc.name)(
        { workspaceId: "ws-main" },
        { paseo },
      );
      assert.equal(snap.workspaceId, "ws-main");
      assert.equal(store.getMatterById(legacyMatterId)?.hidden, false);

      // 跨工作区异常记录仍被严格拒绝
      const foreignWorker = makeAgent("w-foreign", { workspaceId: "ws-other" });
      const { paseo: foreignPaseo } = createMockPaseo([root, foreignWorker]);
      store.upsertMatter(foreignMatterId, {
        matterId: foreignMatterId,
        agentId: foreignMatterId,
        executorIds: [foreignMatterId, "w-foreign"],
        workspaceId: "ws-main",
        hidden: true,
      });
      await assert.rejects(
        rpcs.get(boardRestoreAllHiddenRpc.name)({ workspaceId: "ws-main" }, { paseo: foreignPaseo }),
        /sessionMissing/,
      );
    } finally {
      await dispose();
    }
  } finally {
    if (store) {
      await store.dispose();
    }
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("P0-2: 纯并列多 peer Worker 聚合卡满足 isPeerWorkerAggregateCard，包含全部成员且主节点稳定不漂移", () => {
  const store = new MatterBoardStore({ persist: false });
  const matterId = "mtr_peer_stable";
  const root = makeAgent("l0-root", { title: "主会话" });

  // 模拟旧数据污染了 leadAgentId === matterId，也应投影为 leadAgentId: null
  store.upsertMatter(matterId, {
    matterId,
    agentId: matterId,
    leadAgentId: matterId,
    workspaceId: "ws-main",
    title: "三路并列巡检",
  });
  const w1 = makeAgent("w-1", {
    title: "路 1",
    parentAgentId: root.id,
    status: "idle",
    createdAt: "2026-12-26T00:01:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: matterId },
  });
  const w2 = makeAgent("w-2", {
    title: "路 2",
    parentAgentId: root.id,
    status: "running",
    createdAt: "2026-12-26T00:02:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: matterId },
  });
  const w3 = makeAgent("w-3", {
    title: "路 3",
    parentAgentId: root.id,
    status: "idle",
    createdAt: "2026-12-26T00:03:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: matterId },
  });

  // 故意打乱数组顺序，验证主节点按稳定创建时间选择 w-1
  const snap1 = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, w3, w2, w1],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snap1.matters.length, 1);
  const card1 = snap1.matters[0];
  assert.equal(card1.leadAgentId, null);
  assert.equal(isPeerWorkerAggregateCard(card1), true);
  assert.equal(card1.agentId, "w-1");
  assert.deepEqual(card1.executors.map((item) => item.agentId).sort(), ["w-1", "w-2", "w-3"]);
  assert.deepEqual(card1.batchMembers.map((item) => item.agentId).sort(), ["w-1", "w-2", "w-3"]);

  // 切换瞬间运行态：w-2 停、w-3 跑，主节点仍稳定保持 w-1 不漂移
  w2.status = "idle";
  w3.status = "running";
  const snap2 = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, w3, w2, w1],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snap2.matters[0].agentId, "w-1");
  assert.equal(snap2.matters[0].status, "working");

  // 当 w-1 单独归档时，主节点平滑切换到最早创建的未归档 peer w-2，且卡片保持活跃
  w1.archivedAt = "2026-12-26T00:05:00.000Z";
  w1.status = "closed";
  const snap3 = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, w3, w2, w1],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snap3.matters[0].agentId, "w-2");
  assert.equal(snap3.matters[0].archived, false);
  assert.deepEqual(
    snap3.matters[0].batchMembers.map((item) => item.agentId).sort(),
    ["w-2", "w-3"],
  );
});

test("P0-3: 单 Worker 归档不误封共享事项卡，仅当全部成员归档后才置为 archived", async () => {
  const store = new MatterBoardStore({ persist: false });
  const matterId = "mtr_partial_archive";
  const root = makeAgent("l0-root", { title: "主会话" });
  const w1 = makeAgent("w-1", {
    parentAgentId: root.id,
    status: "idle",
    createdAt: "2026-12-26T00:01:00.000Z",
    updatedAt: "2026-12-26T00:02:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: matterId },
  });
  const w2 = makeAgent("w-2", {
    parentAgentId: root.id,
    status: "idle",
    createdAt: "2026-12-26T00:01:10.000Z",
    updatedAt: "2026-12-26T00:02:10.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: matterId },
  });
  store.linkAgentToMatter(w1.id, matterId, "ws-main", { leadAgentId: null, title: "共享事项" });
  store.linkAgentToMatter(w2.id, matterId, "ws-main", { leadAgentId: null });

  // 1. 单独归档 w-1（w-2 处于 idle 且无更新活动）：绝不误封共享事项
  w1.archivedAt = "2026-12-26T00:05:00.000Z";
  w1.status = "closed";
  store.recordAgentArchived(w1.id, "ws-main", w1.archivedAt);
  assert.equal(store.getMatterById(matterId)?.archived, false);

  const snapAfterOne = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, w1, w2],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snapAfterOne.matters.length, 1);
  assert.equal(snapAfterOne.matters[0].archived, false);
  assert.equal(snapAfterOne.matters[0].paseoArchived, false);

  // 2. 即使旧持久化被误标 archived=true，只要部分 peer 仍未归档，看板仍不误封
  store.getMatterById(matterId).archived = true;
  store.getMatterById(matterId).archivedAt = "2099-01-01T00:00:00.000Z";
  const snapHealed = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, w1, w2],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snapHealed.matters[0].archived, false);

  // 3. 当最后一个存活成员 w-2 也归档后，才真正封存共享事项
  store.getMatterById(matterId).archived = false;
  w2.archivedAt = "2026-12-26T00:06:00.000Z";
  w2.status = "closed";
  store.recordAgentArchived(w2.id, "ws-main", w2.archivedAt);
  assert.equal(store.getMatterById(matterId)?.archived, true);

  // 保持 root 作为活跃主会话（存在另一个活跃子事项），验证全员归档后的共享卡已正式归档
  const otherActive = makeAgent("other-active", {
    parentAgentId: root.id,
    status: "running",
    labels: { "matter.role": "lead" },
  });
  const snapAfterAll = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, w1, w2, otherActive],
    store,
    focusedAgentId: root.id,
  });
  const archivedSharedCard = snapAfterAll.matters.find((card) => card.matterId === matterId);
  assert.ok(archivedSharedCard);
  assert.equal(archivedSharedCard.archived, true);
  assert.equal(archivedSharedCard.paseoArchived, true);

  // 4. 有 L1 lead 的事项中，单独归档 L2 worker 也不误封 L1 事项
  const leadMatterId = "mtr_lead_keep";
  store.linkAgentToMatter("lead-keep", leadMatterId, "ws-main", { leadAgentId: "lead-keep" });
  store.linkAgentToMatter("l2-sub", leadMatterId, "ws-main", { leadAgentId: null });
  store.recordAgentArchived("l2-sub", "ws-main", "2026-12-26T00:07:00.000Z");
  assert.equal(store.getMatterById(leadMatterId)?.archived, false);
});

test("P0-4: unarchiveMatterWithPaseo 区分纯同层 peer Worker（全量解档同层 peer）与有 L1 lead（不复活历史 L2）", async () => {
  // 场景 A: 无 L1 的纯同层 peer Worker 共享事项
  const storePeer = new MatterBoardStore({ persist: false });
  const peerMatterId = "mtr_unarch_peer";
  const root = makeAgent("l0-root");
  const pw1 = makeAgent("pw-1", {
    parentAgentId: root.id,
    status: "closed",
    archivedAt: "2026-12-26T00:05:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: peerMatterId },
  });
  const pw2 = makeAgent("pw-2", {
    parentAgentId: root.id,
    status: "closed",
    archivedAt: "2026-12-26T00:05:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: peerMatterId },
  });
  const pw3 = makeAgent("pw-3", {
    parentAgentId: root.id,
    status: "closed",
    archivedAt: "2026-12-26T00:05:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: peerMatterId },
  });
  // 挂在 pw-1 下不同层的历史 L3 子会话，解档时绝不应复活
  const deeperSub = makeAgent("pw-1-sub", {
    parentAgentId: pw1.id,
    status: "closed",
    archivedAt: "2026-12-26T00:04:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: peerMatterId },
  });
  storePeer.linkAgentToMatter(pw1.id, peerMatterId, "ws-main", { leadAgentId: null });
  storePeer.linkAgentToMatter(pw2.id, peerMatterId, "ws-main", { leadAgentId: null });
  storePeer.linkAgentToMatter(pw3.id, peerMatterId, "ws-main", { leadAgentId: null });
  storePeer.archiveMatter(peerMatterId, "ws-main", "2026-12-26T00:05:00.000Z");

  const { paseo: peerPaseo, agents: peerAgents, reloadCalls: peerReloads } = createMockPaseo([
    root,
    pw1,
    pw2,
    pw3,
    deeperSub,
  ]);
  const { server, rpcs } = createMockServer();
  const dispose = registerMatterBoardServer(server, storePeer);
  try {
    const snap = await rpcs.get(boardUnarchiveMatterRpc.name)(
      { workspaceId: "ws-main", agentId: pw1.id, matterId: peerMatterId },
      { paseo: peerPaseo },
    );
    assert.equal("issue" in snap, false);
    assert.deepEqual([...peerReloads].sort(), ["pw-1", "pw-2", "pw-3"]);
    assert.equal(peerAgents.get("pw-1").archivedAt, null);
    assert.equal(peerAgents.get("pw-2").archivedAt, null);
    assert.equal(peerAgents.get("pw-3").archivedAt, null);
    assert.notEqual(peerAgents.get("pw-1-sub").archivedAt, null);
    assert.equal(storePeer.getMatterById(peerMatterId)?.archived, false);
  } finally {
    await dispose();
  }

  // 场景 B: 有 L1 lead 的事项，解档时只解档 L1，绝不复活 L1 下属历史 L2 worker
  const storeLead = new MatterBoardStore({ persist: false });
  const leadMatterId = "mtr_unarch_lead";
  const lead = makeAgent("lead-1", {
    parentAgentId: root.id,
    status: "closed",
    archivedAt: "2026-12-26T00:05:00.000Z",
    labels: { "matter.role": "lead", [MATTER_ID_LABEL]: leadMatterId },
  });
  const l2a = makeAgent("l2-a", {
    parentAgentId: lead.id,
    status: "closed",
    archivedAt: "2026-12-26T00:04:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: leadMatterId },
  });
  const l2b = makeAgent("l2-b", {
    parentAgentId: lead.id,
    status: "closed",
    archivedAt: "2026-12-26T00:04:00.000Z",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: leadMatterId },
  });
  storeLead.linkAgentToMatter(lead.id, leadMatterId, "ws-main", { leadAgentId: lead.id });
  storeLead.linkAgentToMatter(l2a.id, leadMatterId, "ws-main", { leadAgentId: null });
  storeLead.linkAgentToMatter(l2b.id, leadMatterId, "ws-main", { leadAgentId: null });
  storeLead.archiveMatter(leadMatterId, "ws-main", "2026-12-26T00:05:00.000Z");

  const { paseo: leadPaseo, agents: leadAgents, reloadCalls: leadReloads } = createMockPaseo([
    root,
    lead,
    l2a,
    l2b,
  ]);
  const leadRes = await unarchiveMatterWithPaseo({
    paseo: leadPaseo,
    workspaceId: "ws-main",
    agentId: lead.id,
    matterId: leadMatterId,
    store: storeLead,
    agents: [root, lead, l2a, l2b],
  });
  assert.equal(leadRes.unarchivedInPaseo, true);
  assert.deepEqual(leadReloads, ["lead-1"]);
  assert.equal(leadAgents.get("lead-1").archivedAt, null);
  assert.notEqual(leadAgents.get("l2-a").archivedAt, null);
  assert.notEqual(leadAgents.get("l2-b").archivedAt, null);
});

test("P0-5A: CompletionBatches 对同父不同 matterId 的并发子代理严格按 (parent, matterId) 隔离，不串台且独立结算", async () => {
  const store = new MatterBoardStore({ persist: false });
  const batches = new CompletionBatches(store, { persist: false });
  const root = makeAgent("l0-root", { title: "主会话" });
  const a1 = makeAgent("a-1", {
    parentAgentId: root.id,
    status: "running",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: "mtr_A" },
  });
  const a2 = makeAgent("a-2", {
    parentAgentId: root.id,
    status: "running",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: "mtr_A" },
  });
  const b1 = makeAgent("b-1", {
    parentAgentId: root.id,
    status: "running",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: "mtr_B" },
  });
  const b2 = makeAgent("b-2", {
    parentAgentId: root.id,
    status: "running",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: "mtr_B" },
  });
  store.linkAgentToMatter(a1.id, "mtr_A", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(a2.id, "mtr_A", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(b1.id, "mtr_B", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(b2.id, "mtr_B", "ws-main", { leadAgentId: null });

  const { paseo, appended } = createMockPaseo([root, a1, a2, b1, b2]);
  for (const worker of [a1, b1, a2, b2]) {
    store.recordTurnBefore(worker.id, "ws-main", `turn-${worker.id}`);
    batches.start(worker, paseo);
  }

  const batchIdA = store.getRuntime("a-1")?.batchId;
  const batchIdB = store.getRuntime("b-1")?.batchId;
  assert.ok(batchIdA && batchIdB);
  assert.notEqual(batchIdA, batchIdB);
  assert.equal(store.getRuntime("a-2")?.batchId, batchIdA);
  assert.equal(store.getRuntime("b-2")?.batchId, batchIdB);

  // mtr_A 的两个 worker 先完成，此时 mtr_B 的 b1/b2 仍在运行 -> mtr_A 应独立结算，不被 mtr_B 阻塞
  a1.status = "idle";
  a2.status = "idle";
  store.recordTurnAfter("a-1", "ws-main", { kind: "completed" }, "turn-a-1");
  await batches.finish(a1, paseo, { kind: "completed" });
  assert.equal(appended.length, 0);

  store.recordTurnAfter("a-2", "ws-main", { kind: "completed" }, "turn-a-2");
  await batches.finish(a2, paseo, { kind: "completed" });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].item.data.batchId, batchIdA);
  assert.deepEqual(
    appended[0].item.data.entries.map((e) => e.agentId).sort(),
    ["a-1", "a-2"],
  );

  // 随后 mtr_B 完成 -> 独立投递第 2 张完成卡
  b1.status = "idle";
  b2.status = "idle";
  store.recordTurnAfter("b-1", "ws-main", { kind: "completed" }, "turn-b-1");
  await batches.finish(b1, paseo, { kind: "completed" });
  store.recordTurnAfter("b-2", "ws-main", { kind: "completed" }, "turn-b-2");
  await batches.finish(b2, paseo, { kind: "completed" });
  assert.equal(appended.length, 2);
  assert.equal(appended[1].item.data.batchId, batchIdB);
  assert.deepEqual(
    appended[1].item.data.entries.map((e) => e.agentId).sort(),
    ["b-1", "b-2"],
  );

  const batchesA = store.getBatchesForMatter("mtr_A");
  const batchesB = store.getBatchesForMatter("mtr_B");
  assert.equal(batchesA.length, 1);
  assert.deepEqual([...batchesA[0].agentIds].sort(), ["a-1", "a-2"]);
  assert.equal(batchesB.length, 1);
  assert.deepEqual([...batchesB[0].agentIds].sort(), ["b-1", "b-2"]);

  // 双向隔离：带 matterId 的子代理与无标签/独立 L1 并发时互不阻塞结算
  const c1 = makeAgent("c-1", {
    parentAgentId: root.id,
    status: "running",
    labels: { "matter.role": "worker", [MATTER_ID_LABEL]: "mtr_C" },
  });
  const standaloneLead = makeAgent("lead-standalone", {
    parentAgentId: root.id,
    status: "running",
    labels: { "matter.role": "lead" },
  });
  store.linkAgentToMatter(c1.id, "mtr_C", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(standaloneLead.id, standaloneLead.id, "ws-main", { leadAgentId: standaloneLead.id });
  const { paseo: mixedPaseo, appended: mixedAppended } = createMockPaseo([root, c1, standaloneLead]);
  store.recordTurnBefore(c1.id, "ws-main", "turn-c-1");
  batches.start(c1, mixedPaseo);
  store.recordTurnBefore(standaloneLead.id, "ws-main", "turn-lead-standalone");
  batches.start(standaloneLead, mixedPaseo);

  c1.status = "idle";
  store.recordTurnAfter(c1.id, "ws-main", { kind: "completed" }, "turn-c-1");
  await batches.finish(c1, mixedPaseo, { kind: "completed" });
  assert.equal(mixedAppended.length, 1);
  assert.deepEqual(mixedAppended[0].item.data.entries.map((e) => e.agentId), ["c-1"]);
});

test("P0-5B: matter_spawn_agent 服务端硬拒绝 worker 调用（worker_forbidden）且按角色严格分桶统计并发", async () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("l0-root", { title: "总管" });
  const leadA = makeAgent("l1-a", {
    parentAgentId: root.id,
    status: "running",
    labels: { "matter.role": "lead", "matter.root_agent_id": root.id },
  });
  const leadB = makeAgent("l1-b", {
    parentAgentId: root.id,
    status: "running",
    labels: { "matter.role": "lead", "matter.root_agent_id": root.id },
  });
  const workerCaller = makeAgent("l2-worker", {
    parentAgentId: leadA.id,
    status: "running",
    labels: { "matter.role": "worker", "matter.parent_lead_id": leadA.id },
  });
  const { paseo, createdAgents } = createMockPaseo([root, leadA, leadB, workerCaller]);
  const tools = createMatterAgentTools({
    store,
    notifyWorkspaceChanged: () => {},
    getOrchestrationSettings: () =>
      normalizeOrchestrationSettings({
        enableOrchestration: true,
        maxL1Concurrency: 3,
        maxL2Concurrency: 2,
      }),
  });
  const spawnTool = tools.find((item) => item.name === "matter_spawn_agent");

  // 1. Worker 携带标签调用 matter_spawn_agent -> 立即硬拒绝 worker_forbidden
  const rejectedDirect = await spawnTool.execute(
    { title: "偷派 L3", prompt: "forbidden", role: "worker" },
    { agent: workerCaller, paseo },
  );
  assert.equal(rejectedDirect.isError, true);
  assert.equal(rejectedDirect.structuredContent.code, "worker_forbidden");

  // 2. Worker 剥离 context.agent.labels 绕过本地检测 -> refresh 后依然硬拒绝 worker_forbidden
  const rejectedAfterRefresh = await spawnTool.execute(
    { title: "绕过派 L3", prompt: "forbidden", role: "worker" },
    { agent: { id: workerCaller.id, workspaceId: "ws-main" }, paseo },
  );
  assert.equal(rejectedAfterRefresh.isError, true);
  assert.equal(rejectedAfterRefresh.structuredContent.code, "worker_forbidden");
  assert.equal(createdAgents.length, 0);

  // 3. L0 下已有 2 个运行中的常驻 L1 lead（=== maxL2Concurrency=2），直派 worker 仍可成功 2 个，第 3 个才触发上限
  const w1 = await spawnTool.execute(
    { title: "直派 W1", prompt: "work 1", role: "worker", matterId: "mtr_direct_bucket" },
    { agent: root, paseo },
  );
  const w2 = await spawnTool.execute(
    { title: "直派 W2", prompt: "work 2", role: "worker", matterId: "mtr_direct_bucket" },
    { agent: root, paseo },
  );
  const w3 = await spawnTool.execute(
    { title: "直派 W3", prompt: "work 3", role: "worker", matterId: "mtr_direct_bucket" },
    { agent: root, paseo },
  );
  assert.notEqual(w1.isError, true);
  assert.notEqual(w2.isError, true);
  assert.equal(w3.isError, true);
  assert.equal(w3.structuredContent.code, "concurrency_limit");

  // 4. L0 此时有 2 个运行中 worker + 2 个运行中 lead，maxL1Concurrency=3 -> 仍可再派 1 个 lead，再派才触发上限
  const l3 = await spawnTool.execute(
    { title: "新 L1", prompt: "lead work", role: "lead" },
    { agent: root, paseo },
  );
  const l4 = await spawnTool.execute(
    { title: "超限 L1", prompt: "lead work 2", role: "lead" },
    { agent: root, paseo },
  );
  assert.notEqual(l3.isError, true);
  assert.equal(l4.isError, true);
  assert.equal(l4.structuredContent.code, "concurrency_limit");

  // 5. 在线 hostCache 模式同样按角色分桶，不把常驻 L1 算进 maxL2Concurrency
  const cache = new HostAgentDirectoryCache();
  let onEvent = null;
  const cachePaseo = {
    ...paseo,
    agents: {
      ...paseo.agents,
      subscribe: (handler) => {
        onEvent = handler;
        return () => {
          onEvent = null;
        };
      },
    },
  };
  await cache.ensureReady(cachePaseo);
  assert.equal(cache.isLiveSubscribed(), true);
  const freshRoot = makeAgent("l0-cache-root");
  const cacheLead1 = makeAgent("cl-1", {
    parentAgentId: freshRoot.id,
    status: "running",
    labels: { "matter.role": "lead" },
  });
  const cacheLead2 = makeAgent("cl-2", {
    parentAgentId: freshRoot.id,
    status: "running",
    labels: { "matter.role": "lead" },
  });
  const { paseo: cacheOnlyPaseo } = createMockPaseo([freshRoot, cacheLead1, cacheLead2], {
    onCreate: (child) => cache.upsertAgent(child, { notify: false }),
  });
  cache.upsertAgent(freshRoot, { notify: false });
  cache.upsertAgent(cacheLead1, { notify: false });
  cache.upsertAgent(cacheLead2, { notify: false });
  const cacheTools = createMatterAgentTools({
    store,
    hostCache: cache,
    notifyWorkspaceChanged: () => {},
    getOrchestrationSettings: () =>
      normalizeOrchestrationSettings({
        enableOrchestration: true,
        maxL2Concurrency: 1,
      }),
  });
  const cacheSpawn = cacheTools.find((item) => item.name === "matter_spawn_agent");
  const okCachedWorker = await cacheSpawn.execute(
    { title: "Cache W1", prompt: "go", role: "worker" },
    { agent: freshRoot, paseo: cacheOnlyPaseo },
  );
  const blockedCachedWorker = await cacheSpawn.execute(
    { title: "Cache W2", prompt: "go 2", role: "worker" },
    { agent: freshRoot, paseo: cacheOnlyPaseo },
  );
  assert.notEqual(okCachedWorker.isError, true);
  assert.equal(blockedCachedWorker.isError, true);
  assert.equal(blockedCachedWorker.structuredContent.code, "concurrency_limit");
  cache.dispose();
  assert.equal(onEvent, null);
});

test("Peer workers keep individual agent titles while card keeps shared matterTitle, and idle-reaper close timestamps are clamped", () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("root-p1", { title: "总控会话", createdAt: "2026-12-26T01:00:00.000Z" });
  const workers = [
    makeAgent("w-p1-1", {
      title: "P1-1 旁聊防重与归档护栏",
      parentAgentId: root.id,
      status: "closed",
      createdAt: "2026-12-26T01:05:03.000Z",
      updatedAt: "2026-12-26T01:20:10.000Z",
      labels: { "matter.role": "worker", "matter.id": "prism-p1", "matter.title": "Prism P1 体验补齐与架构加固" },
    }),
    makeAgent("w-p1-2", {
      title: "P1-2 执行面板与看板可读性",
      parentAgentId: root.id,
      status: "closed",
      createdAt: "2026-12-26T01:05:11.000Z",
      updatedAt: "2026-12-26T01:19:41.000Z",
      labels: { "matter.role": "worker", "matter.id": "prism-p1", "matter.title": "Prism P1 体验补齐与架构加固" },
    }),
    makeAgent("w-p1-3", {
      title: "P1-3 服务端 Store GC",
      parentAgentId: root.id,
      status: "closed",
      createdAt: "2026-12-26T01:05:16.000Z",
      updatedAt: "2026-12-26T01:26:40.000Z",
      labels: { "matter.role": "worker", "matter.id": "prism-p1", "matter.title": "Prism P1 体验补齐与架构加固" },
    }),
    makeAgent("w-p1-4", {
      title: "P1-4 侧栏性能优化",
      parentAgentId: root.id,
      status: "closed",
      createdAt: "2026-12-26T01:05:19.000Z",
      updatedAt: "2026-12-26T01:18:33.000Z",
      labels: { "matter.role": "worker", "matter.id": "prism-p1", "matter.title": "Prism P1 体验补齐与架构加固" },
    }),
  ];

  for (const w of workers) {
    store.linkAgentToMatter(w.id, "prism-p1", "ws-main", {
      leadAgentId: null,
      title: "Prism P1 体验补齐与架构加固",
    });
    store.recordTurnBefore(w.id, "ws-main", `turn-${w.id}`);
    const rt = store.getRuntime(w.id);
    rt.turnStartedAt = w.createdAt;
    rt.batchId = "batch-p1-stale";
  }
  // Simulate legacy idle-reaper close stamping +60m on w-p1-3 (no turn.after outcome)
  store.getRuntime("w-p1-3").turnEndedAt = "2026-12-26T02:27:34.000Z";
  // Simulate new recordAgentClosed passing endedAtHint on w-p1-4
  store.recordAgentClosed("w-p1-4", "ws-main", "2026-12-26T01:18:33.000Z");
  assert.equal(store.getRuntime("w-p1-4").turnEndedAt, "2026-12-26T01:18:33.000Z");
  store.recordAgentClosed("w-p1-1", "ws-main", "2026-12-26T01:20:10.000Z");
  store.recordAgentClosed("w-p1-2", "ws-main", "2026-12-26T01:19:41.000Z");

  // Persist stale "running" batch to verify snapshot reconciliation when all agents are closed
  store.recordExecutionBatch({
    batchId: "batch-p1-stale",
    matterId: "prism-p1",
    parentAgentId: root.id,
    waveIndex: 1,
    agentIds: workers.map((w) => w.id),
    status: "running",
    startedAt: "2026-12-26T01:05:03.000Z",
    endedAt: null,
    wallDurationMs: null,
    completedCount: 0,
    failedCount: 0,
    canceledCount: 0,
  });

  const snapshot = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, ...workers],
    store,
  });
  assert.equal(snapshot.matters.length, 1);
  const card = snapshot.matters[0];
  assert.equal(card.title, "Prism P1 体验补齐与架构加固");
  assert.equal(card.leadAgentId, null);
  assert.equal(card.batchMembers.length, 4);
  const titlesById = new Map(card.batchMembers.map((m) => [m.agentId, m.title]));
  assert.equal(titlesById.get("w-p1-1"), "P1-1 旁聊防重与归档护栏");
  assert.equal(titlesById.get("w-p1-2"), "P1-2 执行面板与看板可读性");
  assert.equal(titlesById.get("w-p1-3"), "P1-3 服务端 Store GC");
  assert.equal(titlesById.get("w-p1-4"), "P1-4 侧栏性能优化");

  const execTitles = new Map(card.executors.map((e) => [e.agentId, e.title]));
  assert.equal(execTitles.get("w-p1-2"), "P1-2 执行面板与看板可读性");

  // Clamped legacy idle-reaper timestamp on w-p1-3 (01:26:40Z instead of 02:27:34Z)
  const member3 = card.batchMembers.find((m) => m.agentId === "w-p1-3");
  assert.equal(member3.turnEndedAt, "2026-12-26T01:26:40.000Z");
  // Card settled wall duration should be ~21m37s (01:05:03 -> 01:26:40), NOT >1h
  assert.ok(card.acceptance.wallDurationMs > 20 * 60_000 && card.acceptance.wallDurationMs < 23 * 60_000);

  // Stale running batch reconciled to settled
  assert.equal(card.batches.length, 1);
  assert.equal(card.batches[0].status, "settled");
  assert.equal(card.batches[0].completedCount, 4);
});
