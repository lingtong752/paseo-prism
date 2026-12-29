import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import {
  boardArchiveMatterRpc,
  boardCompleteMatterRpc,
  boardSetSortOrderRpc,
  boardSetWorkspacePrefsRpc,
  boardStopMatterRpc,
  boardUnarchiveMatterRpc,
} from "../shared/matter-contracts.ts";
import { matterOrchestrationSettings, normalizeOrchestrationSettings } from "../shared/matter-settings.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { createMatterAgentTools } from "../server/matter/tools.ts";
import { canLaunchSideChat, isMatterLeadAgent } from "../client/companion/model.ts";
import { sideChatSourceKey } from "../shared/contracts.ts";
import contributeServer from "../index.server.ts";

function makeAgent(overrides = {}) {
  const id = overrides.id ?? "agent-1";
  return {
    id,
    workspaceId: overrides.workspaceId ?? "ws-1",
    title: overrides.title ?? id,
    provider: overrides.provider ?? "codex",
    model: overrides.model ?? "gpt-5.4",
    currentModeId: overrides.currentModeId ?? "full-access",
    availableModes: overrides.availableModes ?? [{ id: "full-access", label: "Full Access" }],
    status: overrides.status ?? "idle",
    attentionReason: overrides.attentionReason ?? null,
    pendingPermissions: overrides.pendingPermissions ?? [],
    lastError: overrides.lastError ?? null,
    createdAt: overrides.createdAt ?? "2026-12-24T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-24T10:05:00.000Z",
    archivedAt: overrides.archivedAt ?? null,
    background: overrides.background ?? false,
    labels: overrides.labels ?? {},
    metadata: overrides.metadata ?? {},
    cwd: overrides.cwd ?? "/tmp/repo-a",
    activeTurn: overrides.activeTurn ?? null,
    ...overrides,
  };
}

function createMockServer(initialSettings = {}) {
  const rpcs = new Map();
  const hooks = new Map();
  const settingsListeners = new Set();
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
    registerSettings(def) {
      assert.equal(def.id, matterOrchestrationSettings.id);
      return {
        async read() {
          return { status: "ready", values: settingsValues };
        },
        subscribe(listener) {
          settingsListeners.add(listener);
          return () => settingsListeners.delete(listener);
        },
      };
    },
    emitSettings(next) {
      settingsValues = normalizeOrchestrationSettings(next);
      for (const listener of settingsListeners) {
        listener({ status: "ready", values: settingsValues });
      }
    },
  };
  return { server, rpcs, hooks };
}

function createMockPaseo(agentList, overrides = {}) {
  const agents = new Map(agentList.map((a) => [a.id, a]));
  const archivedCalls = [];
  const reloadCalls = [];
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
          address: { serverId: overrides.serverId ?? "local" },
          async refresh() {
            const agent = agents.get(id);
            return agent ? { agent } : null;
          },
          async archive() {
            archivedCalls.push(id);
            const agent = agents.get(id);
            const archivedAt = "2026-12-24T12:00:00.000Z";
            if (agent) {
              agents.set(id, { ...agent, archivedAt, status: "closed", activeTurn: null });
            }
            return { archivedAt };
          },
          async reload() {
            reloadCalls.push(id);
            const agent = agents.get(id);
            if (agent) {
              const next = { ...agent, archivedAt: null, status: "idle", activeTurn: null };
              agents.set(id, next);
              return { agent: next };
            }
            return undefined;
          },
          async setMetadata() {},
          timeline: {
            async refetch() {
              return { entries: [], hasOlder: false };
            },
            async append() {},
          },
        };
      },
    },
    workspaces: {
      ref(workspaceId) {
        return {
          async refresh() {
            return { id: workspaceId, workspaceDirectory: `/tmp/${workspaceId}`, archivingAt: null };
          },
          agents: {
            async create(input) {
              const created = makeAgent({
                id: `spawned-${agents.size + 1}`,
                workspaceId,
                title: input.title,
                labels: input.labels ?? {},
                parentAgentId: input.parent,
                status: "running",
              });
              agents.set(created.id, created);
              return created;
            },
          },
        };
      },
    },
    providers: {
      async listModes(provider) {
        return { provider, modes: [{ id: "full-access", label: "Full Access" }] };
      },
      async listModels(provider) {
        return { provider, models: [{ id: "gpt-5.4", provider, isDefault: true, isSelectable: true }] };
      },
    },
  };
  return { paseo, agents, archivedCalls, reloadCalls };
}

test("multi-peer matter: resolveMatter rejects when sibling peer is running, archive/unarchive covers all peers & cross-ws descendants, manualOrder accepts matterId", async () => {
  const root = makeAgent({ id: "l0-root", workspaceId: "ws-a", labels: { "matter.role": "root" } });
  const peer1 = makeAgent({
    id: "l1-peer-1",
    workspaceId: "ws-a",
    parentAgentId: "l0-root",
    status: "idle",
    labels: {
      "paseo.parent-agent-id": "l0-root",
      "matter.role": "lead",
      "matter.id": "matter-payments",
      "matter.title": "Payments Refactor",
    },
  });
  const peer2 = makeAgent({
    id: "l1-peer-2",
    workspaceId: "ws-a",
    parentAgentId: "l0-root",
    status: "running",
    activeTurn: { turnId: "t-2", startedAt: "2026-12-24T10:04:00.000Z" },
    labels: {
      "paseo.parent-agent-id": "l0-root",
      "matter.role": "lead",
      "matter.id": "matter-payments",
      "matter.title": "Payments Refactor",
    },
  });
  const crossWsWorker = makeAgent({
    id: "l2-cross-ws",
    workspaceId: "ws-b",
    parentAgentId: "l1-peer-1",
    status: "idle",
    labels: {
      "paseo.parent-agent-id": "l1-peer-1",
      "matter.role": "worker",
      "matter.id": "matter-payments",
    },
  });

  const store = new MatterBoardStore({ persist: false });
  store.linkAgentToMatter("l1-peer-1", "matter-payments", "ws-a", { leadAgentId: "l1-peer-1", title: "Payments Refactor" });
  store.linkAgentToMatter("l1-peer-2", "matter-payments", "ws-a");
  const { server, rpcs } = createMockServer();
  const { paseo, agents, archivedCalls, reloadCalls } = createMockPaseo([root, peer1, peer2, crossWsWorker]);
  const dispose = registerMatterBoardServer(server, store);
  try {
    // 1. resolveMatter must reject while peer2 (sibling sharing matter-payments) is still running
    const staleResult = await rpcs.get(boardCompleteMatterRpc.name)(
      { workspaceId: "ws-a", agentId: "l1-peer-1", matterId: "matter-payments" },
      { paseo },
    );
    assert.deepEqual(staleResult, { issue: "stale" });

    // 2. manualOrder & sortOrder must accept explicit matterId without throwing sessionMissing
    const prefsSnap = await rpcs.get(boardSetWorkspacePrefsRpc.name)(
      { workspaceId: "ws-a", manualOrder: ["matter-payments"] },
      { paseo },
    );
    assert.equal(prefsSnap.workspaceId, "ws-a");
    const sortSnap = await rpcs.get(boardSetSortOrderRpc.name)(
      { workspaceId: "ws-a", orderedAgentIds: ["l1-peer-1"], orderedMatterIds: ["matter-payments"] },
      { paseo },
    );
    assert.equal(sortSnap.workspaceId, "ws-a");

    // 3. boardStopMatterRpc stops running sibling peer2 across the matter
    const stopResult = await rpcs.get(boardStopMatterRpc.name)(
      { workspaceId: "ws-a", agentId: "l1-peer-1", matterId: "matter-payments" },
      { paseo },
    );
    assert.equal(stopResult.ok, true);
    assert.equal(stopResult.stoppedCount, 1);
    assert.deepEqual(stopResult.stoppedAgentIds, ["l1-peer-2"]);
    assert.deepEqual(reloadCalls, ["l1-peer-2"]);

    // 4. archiveMatterWithPaseo archives cross-ws worker deepest-first, then peer2, then peer1
    const archiveResult = await rpcs.get(boardArchiveMatterRpc.name)(
      { workspaceId: "ws-a", agentId: "l1-peer-1", matterId: "matter-payments" },
      { paseo },
    );
    assert.equal("issue" in archiveResult, false);
    assert.deepEqual(archivedCalls, ["l2-cross-ws", "l1-peer-2", "l1-peer-1"]);
    assert.equal(store.getMatterById("matter-payments")?.archived, true);

    // 5. unarchive restores peer1 + peer2 (leads), while keeping l2-cross-ws worker archived
    reloadCalls.length = 0;
    const unarchiveResult = await rpcs.get(boardUnarchiveMatterRpc.name)(
      { workspaceId: "ws-a", agentId: "l1-peer-1", matterId: "matter-payments" },
      { paseo },
    );
    assert.equal("issue" in unarchiveResult, false);
    assert.ok(reloadCalls.includes("l1-peer-1"));
    assert.ok(reloadCalls.includes("l1-peer-2"));
    assert.ok(!reloadCalls.includes("l2-cross-ws"));
    assert.equal(agents.get("l2-cross-ws").archivedAt !== null, true);
  } finally {
    await dispose();
  }
});

test("matter tools: spawn ensures store loaded, enforces maxL1Concurrency with activeChildren slots, and allows cross-workspace matter_update (including clearAttention) by L0 ancestor only", async () => {
  const root = makeAgent({ id: "l0-root", workspaceId: "ws-a", labels: { "matter.role": "root" } });
  const crossLead = makeAgent({
    id: "l1-remote",
    workspaceId: "ws-b",
    parentAgentId: "l0-root",
    status: "idle",
    labels: {
      "paseo.parent-agent-id": "l0-root",
      "matter.role": "lead",
      "matter.root_agent_id": "l0-root",
      "matter.id": "matter-cross",
    },
  });
  const runningLead = makeAgent({
    id: "l1-busy",
    workspaceId: "ws-a",
    parentAgentId: "l0-root",
    title: "Existing Busy Lead",
    status: "running",
    labels: {
      "paseo.parent-agent-id": "l0-root",
      "matter.role": "lead",
    },
  });
  const unrelated = makeAgent({
    id: "unrelated-b",
    workspaceId: "ws-b",
    status: "idle",
  });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "prism-seams-"));
  const store = new MatterBoardStore({ persist: true, filePath: path.join(tmpDir, "state.json") });
  const { paseo } = createMockPaseo([root, crossLead, runningLead, unrelated]);
  const notifications = { async send() {} };
  let settings = normalizeOrchestrationSettings({
    enableOrchestration: true,
    maxL1Concurrency: 1,
    maxL2Concurrency: 2,
  });
  const tools = createMatterAgentTools({
    store,
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => settings,
  });
  const spawnTool = tools.find((item) => item.name === "matter_spawn_agent");
  const updateTool = tools.find((item) => item.name === "matter_update");
  assert.equal(tools.find((item) => item.name === "matter_clear_attention"), undefined);
  assert.equal(tools.find((item) => item.name === "matter_get_config"), undefined);

  // 1. maxL1Concurrency blocks when l1-busy occupies the single slot and lists occupying children
  const capped = await spawnTool.execute(
    { title: "Second Lead", prompt: "Do work", role: "lead", matterId: "matter-second" },
    { agent: root, paseo, notifications },
  );
  assert.equal(capped.isError, true);
  assert.equal(capped.structuredContent.code, "concurrency_limit");
  assert.equal(capped.structuredContent.maxL1Concurrency, 1);
  assert.equal(capped.structuredContent.maxL2Concurrency, 2);
  assert.equal(capped.structuredContent.activeChildren.length, 1);
  assert.equal(capped.structuredContent.activeChildren[0].agentId, "l1-busy");
  assert.match(capped.text, /Existing Busy Lead/);
  // Store must now be loaded even on first spawn call
  assert.equal(store.isLoaded(), true);

  // 2. L0 in ws-a can matter_update & clearAttention its cross-workspace L1 in ws-b
  const updated = await updateTool.execute(
    {
      agentId: "l1-remote",
      matterId: "matter-cross",
      status: "waiting_user",
      needsUser: true,
      needsUserReason: "Confirm API schema",
    },
    { agent: root, paseo, notifications },
  );
  assert.equal(updated.isError, undefined);
  assert.equal(store.getMatterById("matter-cross")?.needsUser, true);

  const cleared = await updateTool.execute(
    { agentId: "l1-remote", matterId: "matter-cross", clearAttention: true },
    { agent: root, paseo, notifications },
  );
  assert.equal(cleared.isError, undefined);
  assert.equal(cleared.structuredContent.cleared, true);
  assert.equal(store.getMatterById("matter-cross")?.needsUser, false);

  // 3. Unrelated agent in ws-b is still strictly rejected
  await assert.rejects(
    () =>
      updateTool.execute(
        { agentId: "unrelated-b", summary: "hijack" },
        { agent: root, paseo, notifications },
      ),
  );
  await assert.rejects(
    () =>
      updateTool.execute(
        { agentId: "unrelated-b", clearAttention: true },
        { agent: root, paseo, notifications },
      ),
  );

  await store.dispose();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("server visual toggle sync, worker prompt lean-down, and L1 lead side chat eligibility", async () => {
  // 1. Client eligibility: root & L1 lead allowed; unlabeled/worker subagents & side chats rejected
  assert.equal(canLaunchSideChat({ metadata: {}, parentAgent: null }), true);
  assert.equal(
    isMatterLeadAgent({ labels: { "matter.role": "lead" }, parentAgent: { id: "l0" } }),
    true,
  );
  assert.equal(
    canLaunchSideChat({ labels: { "matter.role": "lead" }, metadata: {}, parentAgent: { id: "l0" } }),
    true,
  );
  assert.equal(
    canLaunchSideChat({ labels: { "matter.role": "worker" }, metadata: {}, parentAgent: { id: "l1" } }),
    false,
  );
  assert.equal(canLaunchSideChat({ metadata: {}, parentAgent: { id: "l0" } }), false);

  // 2. Server hook: worker omits visual prompt hint; enableVisualReplies=false omits both tool & hint;
  //    L1 lead is accepted as a valid side-chat parent
  const prevHome = process.env.PASEO_HOME;
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "prism-home-"));
  process.env.PASEO_HOME = tmpHome;
  try {
    const { server, hooks } = createMockServer({ enableOrchestration: true, enableVisualReplies: true });
    const l1Lead = makeAgent({
      id: "l1-lead",
      workspaceId: "ws-1",
      parentAgentId: "l0-root",
      labels: { "paseo.parent-agent-id": "l0-root", "matter.role": "lead" },
    });
    const sideFromLead = makeAgent({
      id: "side-from-l1",
      workspaceId: "ws-1",
      background: true,
      parentAgentId: "l1-lead",
      labels: { "paseo.parent-agent-id": "l1-lead", "paseo.parent-server-id": "local" },
      metadata: { [sideChatSourceKey]: "l1-lead" },
    });
    const { paseo } = createMockPaseo([l1Lead, sideFromLead]);
    const cleanup = contributeServer(server);
    try {
      const openHook = hooks.get("agent.open.before")[0];

      // L2 worker mounts neither render_visual tool nor VISUAL_DESIGN_PROMPT_HINT
      const workerReq = {
        agentId: "l2-worker",
        workspaceId: "ws-1",
        cwd: "/tmp/ws-1",
        purpose: "turn",
        tools: [],
        labels: { "matter.role": "worker" },
        metadata: {},
        capabilities: { tools: true, appendSystemPrompt: true },
      };
      const workerOut = await openHook({ request: workerReq }, { paseo });
      assert.equal(workerOut.tools.some((t) => t.name === "render_visual"), false);
      assert.equal((workerOut.appendSystemPrompt ?? []).some((s) => s.includes("render_visual")), false);

      // L2 worker identified via metadata also omits render_visual tool & prompt hint
      const workerMetaOut = await openHook(
        {
          request: {
            ...workerReq,
            agentId: "l2-worker-meta",
            labels: {},
            metadata: { "matter.role": "worker" },
          },
        },
        { paseo },
      );
      assert.equal(workerMetaOut.tools.some((t) => t.name === "render_visual"), false);
      assert.equal((workerMetaOut.appendSystemPrompt ?? []).some((s) => s.includes("render_visual")), false);

      // L0 / normal session and L1 lead still mount render_visual tool & prompt hint
      const normalOut = await openHook(
        {
          request: {
            agentId: "main-root",
            workspaceId: "ws-1",
            cwd: "/tmp/ws-1",
            purpose: "turn",
            tools: [],
            labels: {},
            metadata: {},
            capabilities: { tools: true, appendSystemPrompt: true },
          },
        },
        { paseo },
      );
      assert.equal(normalOut.tools.some((t) => t.name === "render_visual"), true);
      assert.equal((normalOut.appendSystemPrompt ?? []).some((s) => s.includes("render_visual")), true);

      const leadOut = await openHook(
        {
          request: {
            agentId: "l1-lead",
            workspaceId: "ws-1",
            cwd: "/tmp/ws-1",
            purpose: "turn",
            tools: [],
            labels: { "matter.role": "lead" },
            metadata: {},
            capabilities: { tools: true, appendSystemPrompt: true },
          },
        },
        { paseo },
      );
      assert.equal(leadOut.tools.some((t) => t.name === "render_visual"), true);
      assert.equal((leadOut.appendSystemPrompt ?? []).some((s) => s.includes("render_visual")), true);

      // Side chat forked from L1 lead gets parent history tools
      const sideOut = await openHook(
        {
          request: {
            agentId: "side-from-l1",
            workspaceId: "ws-1",
            cwd: "/tmp/ws-1",
            purpose: "turn",
            background: true,
            tools: [],
            labels: sideFromLead.labels,
            metadata: sideFromLead.metadata,
            capabilities: { tools: true, appendSystemPrompt: true },
          },
        },
        { paseo },
      );
      assert.equal(sideOut.tools.some((t) => t.name === "render_visual"), true);
      assert.equal(sideOut.tools.some((t) => t.name === "read_parent_history"), true);
      assert.equal(sideOut.tools.some((t) => t.name === "get_parent_latest_updates"), true);

      // Disabling enableVisualReplies stops injecting render_visual tool & prompt hint
      server.emitSettings({ enableOrchestration: true, enableVisualReplies: false });
      const disabledOut = await openHook(
        {
          request: {
            agentId: "main-root",
            workspaceId: "ws-1",
            cwd: "/tmp/ws-1",
            purpose: "turn",
            tools: [],
            labels: {},
            metadata: {},
            capabilities: { tools: true, appendSystemPrompt: true },
          },
        },
        { paseo },
      );
      assert.equal(disabledOut.tools.some((t) => t.name === "render_visual"), false);
      assert.equal((disabledOut.appendSystemPrompt ?? []).some((s) => s.includes("render_visual")), false);
    } finally {
      await cleanup();
    }
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
