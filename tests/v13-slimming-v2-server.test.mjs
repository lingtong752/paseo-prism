import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import contributeServer from "../index.server.ts";
import { HostAgentDirectoryCache } from "../server/matter/host-agent-cache.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import {
  MATTER_COMMON_PROMPT_MARKER,
  MATTER_ID_LABEL,
  MATTER_LEAD_PROMPT_MARKER,
  MATTER_ORCHESTRATION_PROMPT_MARKER,
  MATTER_ROLE_LABEL,
  MATTER_SYSTEM_GUIDANCE,
  MATTER_WORKER_PROMPT_MARKER,
  buildLeadParallelGuidance,
  buildRoleSystemPrompts,
  buildSmartDispatchGuidance,
  buildWorkerDeliveryGuidance,
  createMatterAgentTools,
} from "../server/matter/tools.ts";
import {
  publishVisualRpc,
  sideChatSourceKey,
  visualReplyKind,
  visualReplyVersion,
} from "../shared/contracts.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";

const PASEO_THEME_VARS = [
  "--paseo-bg",
  "--paseo-surface",
  "--paseo-surface-2",
  "--paseo-text",
  "--paseo-muted",
  "--paseo-border",
  "--paseo-accent",
  "--paseo-accent-fg",
  "--paseo-success",
  "--paseo-warning",
  "--paseo-danger",
];

const LEGACY_BASELINE = {
  L0_SYSTEM_PROMPTS: 2010,
  L1_SYSTEM_PROMPTS: 1630,
  L2_SYSTEM_PROMPTS: 360,
};

function makeContext(overrides = {}) {
  return {
    role: "normal",
    rawRole: null,
    labels: {},
    agentId: "agent-l0",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5.4",
    modeId: null,
    thinkingOptionId: null,
    ...overrides,
  };
}

function makeAgent(overrides = {}) {
  const id = overrides.id ?? "agent-1";
  return {
    id,
    workspaceId: "ws-1",
    cwd: "/repo/ws-1",
    provider: "codex",
    model: "gpt-5.4",
    currentModeId: "full-access",
    availableModes: [
      { id: "full-access", permissionTier: "dangerous", isUnattended: true },
    ],
    title: overrides.title ?? id,
    status: "idle",
    archivedAt: null,
    background: false,
    internal: false,
    parentAgentId: null,
    attentionReason: null,
    pendingPermissions: [],
    labels: {},
    metadata: {},
    updatedAt: "2026-12-28T10:00:00.000Z",
    ...overrides,
  };
}

function createMockServer(initialSettings = {}) {
  const hooks = new Map();
  const rpcs = new Map();
  const settingsListeners = new Set();
  let settingsValues = normalizeOrchestrationSettings(initialSettings);

  const server = {
    handle(contract, handler) {
      rpcs.set(contract.name, handler);
      return () => rpcs.delete(contract.name);
    },
    addHook(name, handler) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {
        const next = (hooks.get(name) ?? []).filter((entry) => entry !== handler);
        hooks.set(name, next);
      };
    },
    registerSettings() {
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
  };

  return { server, hooks, rpcs };
}

function createMockPaseo(initialAgents = [], options = {}) {
  const agents = new Map(initialAgents.map((agent) => [agent.id, agent]));
  const appended = [];
  const metadataPatches = [];

  const paseo = {
    agents: {
      ref(id) {
        return {
          address: { serverId: "local" },
          async refresh() {
            if (options.onRefresh) {
              return options.onRefresh(id, agents.get(id) ?? null);
            }
            const found = agents.get(id);
            return found ? { agent: found } : null;
          },
          async setMetadata(patch) {
            metadataPatches.push({ id, patch });
            const found = agents.get(id);
            if (found) {
              found.metadata = { ...(found.metadata ?? {}), ...patch };
            }
          },
          timeline: {
            async append(entry) {
              appended.push({ id, entry });
            },
            async refetch() {
              return {
                entries: options.timelineEntries?.get(id) ?? [],
                hasOlder: false,
                startCursor: null,
              };
            },
          },
        };
      },
      async list() {
        return {
          entries: [...agents.values()].map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      subscribe() {
        return () => {};
      },
    },
    workspaces: {
      ref(workspaceId) {
        return {
          async refresh() {
            return { id: workspaceId, workspaceDirectory: `/repo/${workspaceId}` };
          },
          agents: {
            async create(payload) {
              if (options.onCreate) {
                return options.onCreate(workspaceId, payload);
              }
              const created = makeAgent({
                id: `spawned-${agents.size + 1}`,
                workspaceId,
                parentAgentId: payload.parent,
                title: payload.title,
                labels: payload.labels,
                status: "running",
              });
              agents.set(created.id, created);
              return created;
            },
          },
        };
      },
      async list() {
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
    },
    providers: {
      async listModes(provider) {
        return {
          provider,
          modes: [{ id: "full-access", permissionTier: "dangerous", isUnattended: true }],
        };
      },
      async listModels(provider) {
        return {
          provider,
          models: [{ id: "gpt-5.4", provider, isDefault: true, isSelectable: true }],
        };
      },
    },
  };

  return { paseo, agents, appended, metadataPatches };
}

async function runOpenBeforePipeline(hooks, request, paseo) {
  let current = request;
  for (const hook of hooks.get("agent.open.before") ?? []) {
    const next = await hook({ request: current }, { paseo });
    if (next) current = next;
  }
  return current;
}

async function withTempPaseoHome(fn) {
  const prevHome = process.env.PASEO_HOME;
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "prism-v13-v2-"));
  process.env.PASEO_HOME = tmpHome;
  try {
    return await fn(tmpHome);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
}

test("① 工具 5->3 精确契约：L0/L1 仅挂载 3 工具，L2 挂载 0 工具并剥离历史工具，旁聊挂载 3 旁聊工具", async () => {
  await withTempPaseoHome(async () => {
    const { server, hooks } = createMockServer({
      enableOrchestration: true,
      enableVisualReplies: true,
    });
    const l0 = makeAgent({ id: "l0-root", labels: {} });
    const l1 = makeAgent({
      id: "l1-lead",
      parentAgentId: "l0-root",
      labels: { "paseo.parent-agent-id": "l0-root", [MATTER_ROLE_LABEL]: "lead" },
    });
    const sideChat = makeAgent({
      id: "side-1",
      background: true,
      parentAgentId: "l1-lead",
      labels: {
        "paseo.parent-agent-id": "l1-lead",
        "paseo.parent-server-id": "local",
      },
      metadata: { [sideChatSourceKey]: "l1-lead" },
    });
    const { paseo } = createMockPaseo([l0, l1, sideChat]);
    const dispose = contributeServer(server);
    try {
      const capabilities = { tools: true, disabledTools: [], appendSystemPrompt: true };

      // L0 mounts exactly render_visual, matter_update, matter_spawn_agent
      const l0Out = await runOpenBeforePipeline(
        hooks,
        {
          agentId: "l0-root",
          workspaceId: "ws-1",
          cwd: "/repo/ws-1",
          provider: "codex",
          purpose: "interactive",
          labels: {},
          metadata: {},
          capabilities,
          tools: [],
          appendSystemPrompt: [],
        },
        paseo,
      );
      assert.deepEqual(
        l0Out.tools.map((tool) => tool.name),
        ["render_visual", "matter_update", "matter_spawn_agent"],
      );
      assert.equal(l0Out.tools.some((tool) => tool.name === "matter_clear_attention"), false);
      assert.equal(l0Out.tools.some((tool) => tool.name === "matter_get_config"), false);

      // L1 mounts exactly render_visual, matter_update, matter_spawn_agent
      const l1Out = await runOpenBeforePipeline(
        hooks,
        {
          agentId: "l1-lead",
          workspaceId: "ws-1",
          cwd: "/repo/ws-1",
          provider: "codex",
          purpose: "interactive",
          labels: { [MATTER_ROLE_LABEL]: "lead" },
          metadata: {},
          capabilities,
          tools: [],
          appendSystemPrompt: [],
        },
        paseo,
      );
      assert.deepEqual(
        l1Out.tools.map((tool) => tool.name),
        ["render_visual", "matter_update", "matter_spawn_agent"],
      );
      assert.equal(l1Out.tools.some((tool) => tool.name === "matter_clear_attention"), false);
      assert.equal(l1Out.tools.some((tool) => tool.name === "matter_get_config"), false);

      // L2 Worker mounts 0 Prism tools on fresh open
      const l2FreshOut = await runOpenBeforePipeline(
        hooks,
        {
          agentId: "l2-worker-fresh",
          workspaceId: "ws-1",
          cwd: "/repo/ws-1",
          provider: "codex",
          purpose: "interactive",
          parentAgentId: "l1-lead",
          labels: { [MATTER_ROLE_LABEL]: "worker", "matter.parent_lead_id": "l1-lead" },
          metadata: {},
          capabilities,
          tools: [],
          appendSystemPrompt: [],
        },
        paseo,
      );
      assert.deepEqual(l2FreshOut.tools.map((tool) => tool.name), []);

      // L2 Worker also strips any pre-existing legacy matter_* tool names while keeping non-Prism tools
      const l2StripOut = await runOpenBeforePipeline(
        hooks,
        {
          agentId: "l2-worker-legacy",
          workspaceId: "ws-1",
          cwd: "/repo/ws-1",
          provider: "codex",
          purpose: "interactive",
          parentAgentId: "l1-lead",
          labels: { [MATTER_ROLE_LABEL]: "worker", "matter.parent_lead_id": "l1-lead" },
          metadata: {},
          capabilities,
          tools: [
            { name: "host_read_file" },
            { name: "matter_update" },
            { name: "matter_spawn_agent" },
            { name: "matter_clear_attention" },
            { name: "matter_get_config" },
          ],
          appendSystemPrompt: [],
        },
        paseo,
      );
      assert.deepEqual(l2StripOut.tools.map((tool) => tool.name), ["host_read_file"]);

      // Side chat mounts render_visual + read_parent_history + get_parent_latest_updates (no matter_* tools)
      const sideOut = await runOpenBeforePipeline(
        hooks,
        {
          agentId: "side-1",
          workspaceId: "ws-1",
          cwd: "/repo/ws-1",
          provider: "codex",
          purpose: "interactive",
          background: true,
          labels: sideChat.labels,
          metadata: sideChat.metadata,
          capabilities,
          tools: [],
          appendSystemPrompt: [],
        },
        paseo,
      );
      assert.deepEqual(
        sideOut.tools.map((tool) => tool.name),
        ["render_visual", "read_parent_history", "get_parent_latest_updates"],
      );
      assert.equal(sideOut.tools.some((tool) => tool.name.startsWith("matter_")), false);
    } finally {
      await dispose();
    }
  });
});

test("② matter_update({ clearAttention: true }) 全边界：冲突拒收、stale_attention、active_attention（自身与聚合全成员）、单清与组合更新保留 attentionAckAt 并触发 review 通知", async () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent({ id: "l0-root", workspaceId: "ws-1", title: "L0" });
  const lead = makeAgent({
    id: "l1-lead",
    workspaceId: "ws-1",
    parentAgentId: "l0-root",
    title: "支付重构",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-pay" },
  });
  const workerErr = makeAgent({
    id: "w-err",
    workspaceId: "ws-1",
    parentAgentId: "l1-lead",
    title: "Worker Err",
    status: "idle",
    attentionReason: "permission",
    pendingPermissions: [{ id: "perm-1", name: "Bash" }],
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-pay" },
  });
  const hostCache = new HostAgentDirectoryCache();
  hostCache.replaceAll([root, lead, workerErr]);
  store.linkAgentToMatter(lead.id, "mtr-pay", "ws-1", { leadAgentId: lead.id, title: "支付重构" });
  store.linkAgentToMatter(workerErr.id, "mtr-pay", "ws-1", { leadAgentId: null });
  store.upsertMatter("mtr-pay", {
    matterId: "mtr-pay",
    workspaceId: "ws-1",
    reportedStatus: "waiting_user",
    needsUser: true,
    needsUserReason: "需要确认灰度比例",
  });

  let workspacePushCount = 0;
  let refreshHook = null;
  const { paseo } = createMockPaseo([root, lead, workerErr], {
    onRefresh: async (id, found) => {
      if (refreshHook) return refreshHook(id, found);
      return found ? { agent: found } : null;
    },
  });
  const sentNotifications = [];
  const notifications = {
    async send(payload) {
      sentNotifications.push(payload);
      return { status: "sent" };
    },
  };
  const tools = createMatterAgentTools({
    store,
    hostCache,
    notifyWorkspaceChanged() {
      workspacePushCount += 1;
    },
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  const updateTool = tools.find((tool) => tool.name === "matter_update");
  assert.ok(updateTool);

  // 2.1 Conflicts with needsUser=true, status="waiting_user", status="blocked" -> invalid_input
  for (const conflictingInput of [
    { matterId: "mtr-pay", clearAttention: true, needsUser: true },
    { matterId: "mtr-pay", clearAttention: true, status: "waiting_user" },
    { matterId: "mtr-pay", clearAttention: true, status: "blocked" },
  ]) {
    const conflictRes = await updateTool.execute(conflictingInput, { agent: lead, paseo, notifications });
    assert.equal(conflictRes.isError, true);
    assert.equal(conflictRes.structuredContent.code, "invalid_input");
  }
  assert.equal(store.getMatterById("mtr-pay")?.needsUser, true);
  assert.equal(workspacePushCount, 0);

  // 2.2 New report arriving during refresh triggers stale_attention
  const refreshStarted = Promise.withResolvers();
  const refreshGate = Promise.withResolvers();
  refreshHook = async (id, found) => {
    if (id === lead.id) {
      refreshStarted.resolve();
      await refreshGate.promise;
    }
    return found ? { agent: found } : null;
  };
  const stalePending = updateTool.execute(
    { matterId: "mtr-pay", clearAttention: true },
    { agent: lead, paseo, notifications },
  );
  await refreshStarted.promise;
  store.upsertMatter("mtr-pay", {
    workspaceId: "ws-1",
    reportedStatus: "blocked",
    needsUser: true,
    needsUserReason: "刷新期间新增阻塞",
  });
  refreshGate.resolve();
  const staleRes = await stalePending;
  refreshHook = null;
  assert.equal(staleRes.isError, true);
  assert.equal(staleRes.structuredContent.code, "stale_attention");
  assert.equal(store.getMatterById("mtr-pay")?.needsUserReason, "刷新期间新增阻塞");
  assert.equal(store.getMatterById("mtr-pay")?.attentionAckAt, null);
  assert.equal(workspacePushCount, 0);

  // 2.3 Target live error triggers active_attention
  lead.status = "error";
  const targetErrRes = await updateTool.execute(
    { matterId: "mtr-pay", clearAttention: true },
    { agent: lead, paseo, notifications },
  );
  assert.equal(targetErrRes.isError, true);
  assert.equal(targetErrRes.structuredContent.code, "active_attention");
  lead.status = "idle";

  // 2.4 Active member pending permission triggers active_attention
  const memberPermRes = await updateTool.execute(
    { matterId: "mtr-pay", clearAttention: true },
    { agent: lead, paseo, notifications },
  );
  assert.equal(memberPermRes.isError, true);
  assert.equal(memberPermRes.structuredContent.code, "active_attention");

  // Resolve member permission; verify live error on member also triggers active_attention
  workerErr.attentionReason = null;
  workerErr.pendingPermissions = [];
  workerErr.status = "error";
  const memberErrRes = await updateTool.execute(
    { matterId: "mtr-pay", clearAttention: true },
    { agent: lead, paseo, notifications },
  );
  assert.equal(memberErrRes.isError, true);
  assert.equal(memberErrRes.structuredContent.code, "active_attention");
  workerErr.status = "idle";

  // 2.5 Pure clearAttention clears alert, sets attentionAckAt, returns cleared: true
  const pureClear = await updateTool.execute(
    { matterId: "mtr-pay", clearAttention: true },
    { agent: lead, paseo, notifications },
  );
  assert.equal(pureClear.isError, undefined);
  assert.equal(pureClear.structuredContent.cleared, true);
  assert.equal(pureClear.structuredContent.matterId, "mtr-pay");
  assert.equal(store.getMatterById("mtr-pay")?.needsUser, false);
  assert.equal(store.getMatterById("mtr-pay")?.reportedStatus, null);
  assert.ok(store.getMatterById("mtr-pay")?.attentionAckAt);
  assert.equal(sentNotifications.length, 0);

  // 2.6 Combined update (clearAttention: true + status: "review" + summary) preserves attentionAckAt & triggers review notification
  store.upsertMatter("mtr-pay", {
    workspaceId: "ws-1",
    reportedStatus: "waiting_user",
    needsUser: true,
    needsUserReason: "待复核发布方案",
    attentionAckAt: null,
  });
  const combinedClear = await updateTool.execute(
    {
      matterId: "mtr-pay",
      clearAttention: true,
      status: "review",
      summary: "支付重构与回归自测已全部通过，等待验收",
    },
    { agent: lead, paseo, notifications },
  );
  assert.equal(combinedClear.isError, undefined);
  assert.equal(combinedClear.structuredContent.cleared, true);
  assert.equal(combinedClear.structuredContent.reportedStatus, "review");
  assert.equal(combinedClear.structuredContent.summary, "支付重构与回归自测已全部通过，等待验收");
  assert.ok(combinedClear.structuredContent.attentionAckAt);

  const savedMatter = store.getMatterById("mtr-pay");
  assert.equal(savedMatter?.needsUser, false);
  assert.equal(savedMatter?.needsUserReason, null);
  assert.equal(savedMatter?.reportedStatus, "review");
  assert.equal(savedMatter?.summary, "支付重构与回归自测已全部通过，等待验收");
  assert.ok(savedMatter?.attentionAckAt);
  assert.equal(sentNotifications.length, 1);
  assert.match(sentNotifications[0].title, /Review · 待验收/);
  assert.equal(sentNotifications[0].body, "支付重构与回归自测已全部通过，等待验收");
  hostCache.dispose();
});

test("③ 下线 matter_get_config + concurrency_limit 实时返回 L1/L2 上限与占位详情", async () => {
  const store = new MatterBoardStore({ persist: false });
  const settings = normalizeOrchestrationSettings({
    enableOrchestration: true,
    maxL1Concurrency: 1,
    maxL2Concurrency: 2,
  });

  const root = makeAgent({ id: "l0-root", workspaceId: "ws-1" });
  const busyLead = makeAgent({
    id: "lead-busy",
    workspaceId: "ws-1",
    parentAgentId: "l0-root",
    title: "核心检索重构",
    status: "running",
    labels: { "paseo.parent-agent-id": "l0-root", [MATTER_ROLE_LABEL]: "lead" },
  });
  const busyWorker1 = makeAgent({
    id: "worker-busy-1",
    workspaceId: "ws-1",
    parentAgentId: "lead-busy",
    title: "后端接口改造",
    status: "running",
    labels: { "paseo.parent-agent-id": "lead-busy", [MATTER_ROLE_LABEL]: "worker" },
  });
  const busyWorker2 = makeAgent({
    id: "worker-busy-2",
    workspaceId: "ws-1",
    parentAgentId: "lead-busy",
    title: "单测补齐",
    status: "idle",
    attentionReason: "permission",
    pendingPermissions: [{ id: "p-1", name: "Edit" }],
    labels: { "paseo.parent-agent-id": "lead-busy", [MATTER_ROLE_LABEL]: "worker" },
  });

  const { paseo } = createMockPaseo([root, busyLead, busyWorker1, busyWorker2]);
  const tools = createMatterAgentTools({
    store,
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => settings,
  });

  assert.deepEqual(tools.map((tool) => tool.name), ["matter_update", "matter_spawn_agent"]);
  assert.equal(tools.find((tool) => tool.name === "matter_get_config"), undefined);
  assert.equal(tools.find((tool) => tool.name === "matter_clear_attention"), undefined);

  const spawnTool = tools.find((tool) => tool.name === "matter_spawn_agent");

  // L1 concurrency limit
  const l1Limited = await spawnTool.execute(
    { title: "新专项 Lead", prompt: "do work", role: "lead" },
    { agent: root, paseo },
  );
  assert.equal(l1Limited.isError, true);
  assert.equal(l1Limited.structuredContent.code, "concurrency_limit");
  assert.equal(l1Limited.structuredContent.role, "lead");
  assert.equal(l1Limited.structuredContent.limit, 1);
  assert.equal(l1Limited.structuredContent.activeCount, 1);
  assert.equal(l1Limited.structuredContent.maxL1Concurrency, 1);
  assert.equal(l1Limited.structuredContent.maxL2Concurrency, 2);
  assert.deepEqual(l1Limited.structuredContent.activeChildren, [
    { agentId: "lead-busy", title: "核心检索重构", status: "running", pendingPermissions: 0 },
  ]);
  assert.match(l1Limited.text, /lead/);
  assert.match(l1Limited.text, /activeCount=1\/1/);
  assert.match(l1Limited.text, /maxL1Concurrency=1/);
  assert.match(l1Limited.text, /maxL2Concurrency=2/);
  assert.match(l1Limited.text, /核心检索重构/);

  // L2 concurrency limit (including pending permission slot)
  const l2Limited = await spawnTool.execute(
    { title: "第三个 Worker", prompt: "do more", role: "worker" },
    { agent: busyLead, paseo },
  );
  assert.equal(l2Limited.isError, true);
  assert.equal(l2Limited.structuredContent.code, "concurrency_limit");
  assert.equal(l2Limited.structuredContent.role, "worker");
  assert.equal(l2Limited.structuredContent.limit, 2);
  assert.equal(l2Limited.structuredContent.activeCount, 2);
  assert.equal(l2Limited.structuredContent.maxL1Concurrency, 1);
  assert.equal(l2Limited.structuredContent.maxL2Concurrency, 2);
  assert.deepEqual(l2Limited.structuredContent.activeChildren, [
    { agentId: "worker-busy-1", title: "后端接口改造", status: "running", pendingPermissions: 0 },
    { agentId: "worker-busy-2", title: "单测补齐", status: "idle", pendingPermissions: 1 },
  ]);
  assert.match(l2Limited.text, /worker/);
  assert.match(l2Limited.text, /activeCount=2\/2/);
  assert.match(l2Limited.text, /maxL1Concurrency=1/);
  assert.match(l2Limited.text, /maxL2Concurrency=2/);
  assert.match(l2Limited.text, /后端接口改造/);
  assert.match(l2Limited.text, /单测补齐.*pending_approval/);
});

test("④ L0 两层直派看板锚点、L1/L2 瘦身红线与 6 大核心红线全覆盖及 Prompt 预算", () => {
  const capped = normalizeOrchestrationSettings({
    enableOrchestration: true,
    maxL1Concurrency: 2,
    maxL2Concurrency: 3,
  });
  const unlimitedL2 = normalizeOrchestrationSettings({
    enableOrchestration: true,
    maxL1Concurrency: 0,
    maxL2Concurrency: 0,
  });

  const l0Ctx = makeContext({ role: "normal", agentId: "l0-main" });
  const l1Ctx = makeContext({ role: "lead", rawRole: "lead", agentId: "l1-main", labels: { [MATTER_ROLE_LABEL]: "lead" } });
  const l2Ctx = makeContext({ role: "worker", rawRole: "worker", agentId: "l2-main", labels: { [MATTER_ROLE_LABEL]: "worker" } });

  const l0Guidance = buildSmartDispatchGuidance(l0Ctx, capped);
  const l1Guidance = buildLeadParallelGuidance(l1Ctx, capped);
  const l1Unlimited = buildLeadParallelGuidance(l1Ctx, unlimitedL2);
  const l2Guidance = buildWorkerDeliveryGuidance();

  // L0 retains matterId + matter_update + clearAttention anchor for 2-layer direct dispatch
  assert.ok(l0Guidance.includes(MATTER_ORCHESTRATION_PROMPT_MARKER));
  assert.match(l0Guidance, /2层直派收口或跨卡更新传 `matterId` 调 `matter_update`（清提醒加 `clearAttention:true`）/);

  // Redline 1: Coordinator lock vs Direct execution mode (L0 & L1)
  assert.match(l0Guidance, /控制态（已有活跃子代理）.*不自己下场动手.*matter_spawn_agent.*并入活跃树.*至批次结束/);
  assert.match(l0Guidance, /执行态（无活跃子代理）/);
  assert.match(l1Guidance, /控制态（已有活跃 L2）.*不自己下场动手.*matter_spawn_agent.*role="worker".*并入活跃树至批次结束/);
  assert.match(l1Guidance, /执行态（无活跃 L2）/);

  // Redline 2: Dynamic 1/2/3-layer routing
  assert.match(l0Guidance, /动态 1\/2\/3 层调度/);
  assert.match(l0Guidance, /①1层小事直做/);
  assert.match(l0Guidance, /②2层.*role="worker".*matterId.*matterTitle.*聚合/);
  assert.match(l0Guidance, /③3层.*role="lead".*降噪防火墙/);

  // Redline 3: <=500 chars outcome-first + no play-by-play
  assert.match(l0Guidance, /≤500字结论先行.*禁转过程流水账/);
  assert.match(l1Guidance, /禁上抛中间态\/过程流水账.*≤500 字结论先行/);

  // Redline 4: L1 autonomous dev <-> read-only CR (0 P0 pass, <=3 rounds) <-> fix loop
  assert.match(l1Guidance, /开发 ⇄ 只读 CR（0 P0 通过，≤3 轮）⇄ 修复 → 验证/);

  // L1 concurrency cap omitted cleanly when maxL2Concurrency=0, present when >0
  assert.match(l1Guidance, /并发上限：`maxL2Concurrency=3`/);
  assert.doesNotMatch(l1Unlimited, /maxL2Concurrency/);
  assert.doesNotMatch(l1Unlimited, /并发上限：/);
  assert.doesNotMatch(l1Unlimited, /不设.*并发上限/);

  // Redline 5: L2 semantic redlines without leaking any matter_* tool names
  assert.ok(l2Guidance.includes(MATTER_WORKER_PROMPT_MARKER));
  assert.doesNotMatch(
    l2Guidance,
    /matter_update|matter_spawn_agent|matter_clear_attention|matter_get_config/,
  );
  assert.match(l2Guidance, /只向父会话汇报精确结果/);
  assert.match(l2Guidance, /禁唤醒 L0 或越级打扰用户/);
  assert.match(l2Guidance, /禁操作任务看板/);
  assert.match(l2Guidance, /禁继续分裂 L3 子会话/);
  assert.match(l2Guidance, /禁擅自生产发布或不可逆高风险写操作/);
  assert.match(l2Guidance, /只读 CR 只提意见不改代码/);

  // Redline 6: Single-line create_agent fallback redline on L0 & L1
  const fallbackPattern =
    /仅用 `matter_spawn_agent` 派发（禁内置子代理）；仅不可用时按报错回退 create_agent，禁绕过拒绝或并发上限（设 matter\.role、detached: false、禁隐式 "auto" 提权）。/;
  assert.match(l0Guidance, fallbackPattern);
  assert.match(l1Guidance, fallbackPattern);

  // Common guidance for L1 keeps concise matter_update + clearAttention anchor
  assert.ok(MATTER_SYSTEM_GUIDANCE.includes(MATTER_COMMON_PROMPT_MARKER));
  assert.match(MATTER_SYSTEM_GUIDANCE, /matter_update.*matterId.*clearAttention:true/);

  // Prompt character budgets vs legacy baseline
  const defaultSettings = normalizeOrchestrationSettings({ enableOrchestration: true });
  const l0Total = buildRoleSystemPrompts(l0Ctx, defaultSettings).reduce((sum, part) => sum + part.length, 0);
  const l1Total = buildRoleSystemPrompts(l1Ctx, defaultSettings).reduce((sum, part) => sum + part.length, 0);
  const l2Total = buildRoleSystemPrompts(l2Ctx, defaultSettings).reduce((sum, part) => sum + part.length, 0);

  assert.ok(l0Total <= 700, `Expected L0 prompt <= 700 chars, got ${l0Total}`);
  assert.ok(l1Total <= 720, `Expected L1 prompt <= 720 chars, got ${l1Total}`);
  assert.ok(l2Total <= 220, `Expected L2 prompt <= 220 chars, got ${l2Total}`);
  assert.ok(l0Total < LEGACY_BASELINE.L0_SYSTEM_PROMPTS * 0.4);
  assert.ok(l1Total < LEGACY_BASELINE.L1_SYSTEM_PROMPTS * 0.45);
  assert.ok(l2Total < LEGACY_BASELINE.L2_SYSTEM_PROMPTS * 0.65);
});

test("⑤ render_visual 单源去重：VISUAL_DESIGN_PROMPT_HINT <= 145 字无变量重复，工具 description 精确覆盖全部 11 个 --paseo-* 与布局/体积/无外链约束", async () => {
  await withTempPaseoHome(async () => {
    const { server, hooks } = createMockServer({
      enableOrchestration: true,
      enableVisualReplies: true,
    });
    const l0 = makeAgent({ id: "l0-vis" });
    const { paseo } = createMockPaseo([l0]);
    const dispose = contributeServer(server);
    try {
      const openOut = await runOpenBeforePipeline(
        hooks,
        {
          agentId: "l0-vis",
          workspaceId: "ws-1",
          cwd: "/repo/ws-1",
          provider: "codex",
          purpose: "interactive",
          labels: {},
          metadata: {},
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true },
          tools: [],
          appendSystemPrompt: [],
        },
        paseo,
      );

      const visualHint = openOut.appendSystemPrompt.find((part) => part.includes("render_visual"));
      assert.ok(visualHint, "Expected VISUAL_DESIGN_PROMPT_HINT in appendSystemPrompt");
      assert.ok(
        visualHint.length <= 145,
        `Expected VISUAL_DESIGN_PROMPT_HINT length <= 145, got ${visualHint.length}`,
      );
      assert.match(visualHint, /UI mockups.*prototypes.*comparisons.*charts.*diagrams/i);
      assert.match(visualHint, /no ASCII wireframes/i);
      assert.match(visualHint, /file markers/i);
      assert.equal(visualHint.includes("--paseo-"), false, "Prompt hint must not duplicate full CSS var list");

      const visualTool = openOut.tools.find((tool) => tool.name === "render_visual");
      assert.ok(visualTool, "Expected render_visual tool");
      for (const cssVar of PASEO_THEME_VARS) {
        assert.ok(
          visualTool.description.includes(cssVar),
          `render_visual.description missing CSS var ${cssVar}`,
        );
      }
      assert.ok(visualTool.description.includes("minmax(0, 1fr)"));
      assert.ok(visualTool.description.includes("46 KB"));
      assert.match(visualTool.description, /no external URLs\/CDNs/i);
    } finally {
      await dispose();
    }
  });
});

test("⑥ /visual-demo（publishVisualRpc）完整保留 & agent.turn.before 保持只读合并监听不做关键字懒注入", async () => {
  await withTempPaseoHome(async () => {
    const { server, hooks, rpcs } = createMockServer({
      enableOrchestration: true,
      enableVisualReplies: true,
    });
    const main = makeAgent({ id: "main-demo", title: "Main Demo" });
    const { paseo, appended } = createMockPaseo([main]);
    const dispose = contributeServer(server);
    try {
      // 6.1 publishVisualRpc publishes a visual card into the agent timeline and rejects oversized payloads
      const publishHandler = rpcs.get(publishVisualRpc.name);
      assert.equal(typeof publishHandler, "function");

      const published = await publishHandler(
        {
          agentId: main.id,
          id: "demo-card-1",
          title: "Theme Demo",
          subtitle: "Interactive preview",
          html: "<div style='color:var(--paseo-text)'>Hello Prism</div>",
          height: 320,
        },
        { paseo },
      );
      assert.deepEqual(published, { ok: true, id: "demo-card-1" });
      assert.equal(appended.length, 1);
      assert.equal(appended[0].id, main.id);
      assert.equal(appended[0].entry.type, "plugin");
      assert.equal(appended[0].entry.kind, visualReplyKind);
      assert.equal(appended[0].entry.version, visualReplyVersion);
      assert.equal(appended[0].entry.data.title, "Theme Demo");
      assert.equal(appended[0].entry.data.height, 320);

      await assert.rejects(
        () =>
          publishHandler(
            {
              agentId: main.id,
              title: "Too Big",
              html: "x".repeat(50_000),
            },
            { paseo },
          ),
        /exceeds/i,
      );

      // 6.2 agent.turn.before is a single consolidated read-only listener returning undefined (no keyword lazy injection)
      const turnBeforeHooks = hooks.get("agent.turn.before") ?? [];
      assert.equal(turnBeforeHooks.length, 1);

      const retKeywordTurn = await turnBeforeHooks[0](
        {
          agent: main,
          turnId: "turn-visual-kw",
          prompt: "请画一个 UI mockup 对比图和架构图 diagram",
        },
        { paseo },
      );
      assert.equal(retKeywordTurn, undefined);

      const retPlainTurn = await turnBeforeHooks[0](
        {
          agent: main,
          turnId: "turn-plain",
          prompt: "帮我看下这个函数的返回值",
        },
        { paseo },
      );
      assert.equal(retPlainTurn, undefined);
    } finally {
      await dispose();
    }
  });
});

test("⑦ CR R1 回归（P1-2）：空白 agentId/matterId 边界、聚合事项刷新期执行者 runtime 变动触发 stale_attention 且无关工作区变动零误报", async () => {
  const store = new MatterBoardStore({ persist: false });
  const lead = makeAgent({
    id: "lead-pay",
    workspaceId: "ws-1",
    title: "支付主会话",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-pay" },
  });
  const worker = makeAgent({
    id: "worker-pay",
    workspaceId: "ws-1",
    parentAgentId: "lead-pay",
    title: "支付执行者",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-pay" },
  });
  const lateDiscoveredWorker = makeAgent({
    id: "worker-late",
    workspaceId: "ws-1",
    parentAgentId: "lead-pay",
    title: "刷新后发现的成员",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-pay" },
  });
  const unrelated = makeAgent({
    id: "agent-other-ws",
    workspaceId: "ws-other",
    title: "无关工作区会话",
  });

  const hostCache = new HostAgentDirectoryCache();
  hostCache.replaceAll([lead, worker, unrelated]);
  store.linkAgentToMatter(lead.id, "mtr-pay", "ws-1", { leadAgentId: lead.id, title: "支付专项" });
  store.linkAgentToMatter(worker.id, "mtr-pay", "ws-1", { leadAgentId: null });
  store.upsertMatter("mtr-pay", {
    matterId: "mtr-pay",
    workspaceId: "ws-1",
    reportedStatus: "waiting_user",
    needsUser: true,
    needsUserReason: "待确认方案",
  });

  let refreshHook = null;
  const { paseo } = createMockPaseo([lead, worker, lateDiscoveredWorker, unrelated], {
    onRefresh: async (id, found) => {
      if (refreshHook) return refreshHook(id, found);
      return found ? { agent: found } : null;
    },
  });
  const tools = createMatterAgentTools({
    store,
    hostCache,
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  const updateTool = tools.find((tool) => tool.name === "matter_update");
  assert.ok(updateTool);

  // 7.1 Schema rejects whitespace-only agentId / matterId; direct execute safely falls back instead of passing ""
  assert.equal(updateTool.input.safeParse({ agentId: "   " }).success, false);
  assert.equal(updateTool.input.safeParse({ matterId: "   " }).success, false);
  const whitespaceDirect = await updateTool.execute(
    { agentId: "   ", clearAttention: true },
    { agent: lead, paseo },
  );
  assert.equal(whitespaceDirect.isError, undefined);
  assert.equal(whitespaceDirect.structuredContent.cleared, true);
  assert.equal(whitespaceDirect.structuredContent.agentId, lead.id);

  // Helper to run clearAttention while mutating store during refresh
  async function runClearDuringRefresh(mutateDuringRefresh) {
    store.upsertMatter("mtr-pay", {
      matterId: "mtr-pay",
      workspaceId: "ws-1",
      reportedStatus: "waiting_user",
      needsUser: true,
      needsUserReason: "待复核",
      attentionAckAt: null,
    });
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    refreshHook = async (id, found) => {
      if (id === lead.id) {
        started.resolve();
        await gate.promise;
      }
      return found ? { agent: found } : null;
    };
    const pending = updateTool.execute(
      { matterId: "mtr-pay", clearAttention: true },
      { agent: lead, paseo },
    );
    await started.promise;
    mutateDuringRefresh();
    gate.resolve();
    const res = await pending;
    refreshHook = null;
    return res;
  }

  // 7.2 Aggregated executor runtime changes during refresh -> stale_attention (error / permission / turn)
  const errStale = await runClearDuringRefresh(() => {
    store.recordTurnAfter(worker.id, "ws-1", { kind: "failed", error: { message: "payment timeout" } });
  });
  assert.equal(errStale.isError, true);
  assert.equal(errStale.structuredContent.code, "stale_attention");

  const permStale = await runClearDuringRefresh(() => {
    store.recordPermissionBefore(worker.id, "ws-1", { id: "perm-new", name: "Bash" });
  });
  assert.equal(permStale.isError, true);
  assert.equal(permStale.structuredContent.code, "stale_attention");

  const turnStale = await runClearDuringRefresh(() => {
    store.recordTurnBefore(worker.id, "ws-1", "turn-fresh-1");
  });
  assert.equal(turnStale.isError, true);
  assert.equal(turnStale.structuredContent.code, "stale_attention");

  // 7.3 Member discovered only after refresh starts whose runtime changed during refresh -> stale_attention
  const lateMemberStale = await runClearDuringRefresh(() => {
    hostCache.upsertAgent(lateDiscoveredWorker, { notify: false });
    store.recordTurnBefore(lateDiscoveredWorker.id, "ws-1", "turn-late-1");
  });
  assert.equal(lateMemberStale.isError, true);
  assert.equal(lateMemberStale.structuredContent.code, "stale_attention");

  // 7.4 Unrelated workspace agent runtime mutation during refresh MUST NOT trigger stale_attention
  const unrelatedMutationRes = await runClearDuringRefresh(() => {
    store.recordTurnBefore(unrelated.id, "ws-other", "turn-other-1");
    store.recordPermissionBefore(unrelated.id, "ws-other", { id: "perm-other", name: "Write" });
    store.recordTurnAfter(unrelated.id, "ws-other", { kind: "failed", error: { message: "other ws err" } });
  });
  assert.equal(unrelatedMutationRes.isError, undefined);
  assert.equal(unrelatedMutationRes.structuredContent.cleared, true);
  assert.equal(store.getMatterById("mtr-pay")?.needsUser, false);
  assert.ok(store.getMatterById("mtr-pay")?.attentionAckAt);
  hostCache.dispose();
});

test("⑧ CR R1 回归（P1-3）：无 hostCache 或未实时订阅时，id === matterId 的真实 L1 Lead 仍被刷新并拦下 active_attention", async () => {
  for (const mode of ["no_cache", "unsubscribed_cache"]) {
    const store = new MatterBoardStore({ persist: false });
    const root = makeAgent({ id: "l0-root", workspaceId: "ws-1", title: "L0" });
    const lead = makeAgent({
      id: "lead-self-id",
      workspaceId: "ws-1",
      parentAgentId: "l0-root",
      title: "真实 L1 Lead",
      status: "error",
      labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "lead-self-id" },
    });
    const worker = makeAgent({
      id: "worker-sub",
      workspaceId: "ws-1",
      parentAgentId: "lead-self-id",
      title: "子执行者",
      status: "idle",
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "lead-self-id" },
    });

    store.upsertAgentSessionMeta(lead.id, {
      workspaceId: "ws-1",
      role: "lead",
      labels: lead.labels,
    });
    store.linkAgentToMatter(lead.id, lead.id, "ws-1", { leadAgentId: lead.id, title: "L1 事项" });
    store.linkAgentToMatter(worker.id, lead.id, "ws-1", { leadAgentId: null });
    assert.equal(store.getMatterById(lead.id)?.leadAgentId, lead.id);
    store.upsertMatter(lead.id, {
      matterId: lead.id,
      workspaceId: "ws-1",
      reportedStatus: "waiting_user",
      needsUser: true,
      needsUserReason: "待处理",
    });

    const refreshedIds = [];
    const { paseo } = createMockPaseo([root, lead, worker], {
      onRefresh: async (id, found) => {
        refreshedIds.push(id);
        return found ? { agent: found } : null;
      },
    });
    const hostCache = mode === "unsubscribed_cache" ? new HostAgentDirectoryCache() : undefined;
    const tools = createMatterAgentTools({
      store,
      hostCache,
      notifyWorkspaceChanged() {},
      getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
    });
    const updateTool = tools.find((tool) => tool.name === "matter_update");

    // Lead in live error state -> must refresh lead and return active_attention
    const errBlocked = await updateTool.execute(
      { matterId: lead.id, agentId: worker.id, clearAttention: true },
      { agent: root, paseo },
    );
    assert.equal(errBlocked.isError, true, `mode=${mode} should reject live error on L1 lead`);
    assert.equal(errBlocked.structuredContent.code, "active_attention");
    assert.ok(refreshedIds.includes(lead.id), `mode=${mode} must refresh L1 lead`);

    // Lead with pendingPermission -> must also return active_attention
    lead.status = "idle";
    lead.attentionReason = "permission";
    lead.pendingPermissions = [{ id: "perm-lead-1", name: "Bash" }];
    const permBlocked = await updateTool.execute(
      { matterId: lead.id, agentId: worker.id, clearAttention: true },
      { agent: root, paseo },
    );
    assert.equal(permBlocked.isError, true, `mode=${mode} should reject pendingPermission on L1 lead`);
    assert.equal(permBlocked.structuredContent.code, "active_attention");
    hostCache?.dispose();
  }
});

test("⑨ CR R1 回归（P1-4）：纯 { matterId, clearAttention: true } 在首次建卡与 placeholder 状态下写入真实 agentId 且不污染 executorIds", async () => {
  const store = new MatterBoardStore({ persist: false });
  const lead = makeAgent({
    id: "lead-clean",
    workspaceId: "ws-1",
    title: "清爽主会话",
    labels: { [MATTER_ROLE_LABEL]: "lead" },
  });
  const { paseo } = createMockPaseo([lead]);
  const tools = createMatterAgentTools({
    store,
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  const updateTool = tools.find((tool) => tool.name === "matter_update");

  // 9.1 Brand-new virtual matterId
  const freshRes = await updateTool.execute(
    { matterId: "mtr-new", clearAttention: true },
    { agent: lead, paseo },
  );
  assert.equal(freshRes.isError, undefined);
  assert.equal(freshRes.structuredContent.cleared, true);
  const freshSaved = store.getMatterById("mtr-new");
  assert.ok(freshSaved);
  assert.equal(freshSaved.matterId, "mtr-new");
  assert.equal(freshSaved.agentId, lead.id);
  assert.deepEqual(freshSaved.executorIds, [lead.id]);
  assert.equal(freshSaved.executorIds.includes("mtr-new"), false);
  assert.ok(freshSaved.attentionAckAt);

  // 9.2 Existing placeholder record (agentId === matterId, executorIds === [])
  store.upsertMatter("mtr-placeholder", {
    matterId: "mtr-placeholder",
    workspaceId: "ws-1",
    reportedStatus: "waiting_user",
    needsUser: true,
    needsUserReason: "占位待确认",
  });
  const beforePlaceholder = store.getMatterById("mtr-placeholder");
  assert.equal(beforePlaceholder?.agentId, "mtr-placeholder");
  assert.deepEqual(beforePlaceholder?.executorIds, []);

  const placeholderRes = await updateTool.execute(
    { matterId: "mtr-placeholder", clearAttention: true },
    { agent: lead, paseo },
  );
  assert.equal(placeholderRes.isError, undefined);
  assert.equal(placeholderRes.structuredContent.cleared, true);
  const healedSaved = store.getMatterById("mtr-placeholder");
  assert.ok(healedSaved);
  assert.equal(healedSaved.matterId, "mtr-placeholder");
  assert.equal(healedSaved.agentId, lead.id);
  assert.deepEqual(healedSaved.executorIds, [lead.id]);
  assert.equal(healedSaved.executorIds.includes("mtr-placeholder"), false);
  assert.equal(healedSaved.needsUser, false);
  assert.equal(healedSaved.needsUserReason, null);
  assert.ok(healedSaved.attentionAckAt);
});

test("⑩ CR R1 回归（P2-2）：clearAttention: true 拒绝非空 needsUserReason 并放行 null 与空串", async () => {
  const store = new MatterBoardStore({ persist: false });
  const lead = makeAgent({
    id: "lead-p22",
    workspaceId: "ws-1",
    labels: { [MATTER_ROLE_LABEL]: "lead" },
  });
  const { paseo } = createMockPaseo([lead]);
  const tools = createMatterAgentTools({
    store,
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  const updateTool = tools.find((tool) => tool.name === "matter_update");

  store.upsertMatter(lead.id, {
    workspaceId: "ws-1",
    reportedStatus: "waiting_user",
    needsUser: true,
    needsUserReason: "原待确认原因",
  });

  // Non-empty needsUserReason conflicts with clearAttention: true
  const conflict = await updateTool.execute(
    { clearAttention: true, needsUserReason: "等待确认" },
    { agent: lead, paseo },
  );
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.code, "invalid_input");
  assert.equal(store.getMatter(lead.id)?.needsUser, true);
  assert.equal(store.getMatter(lead.id)?.needsUserReason, "原待确认原因");

  // null is allowed
  const allowNull = await updateTool.execute(
    { clearAttention: true, needsUserReason: null },
    { agent: lead, paseo },
  );
  assert.equal(allowNull.isError, undefined);
  assert.equal(allowNull.structuredContent.cleared, true);
  assert.equal(store.getMatter(lead.id)?.needsUser, false);
  assert.equal(store.getMatter(lead.id)?.needsUserReason, null);

  // Empty string and whitespace-only string are allowed
  for (const blankReason of ["", "   "]) {
    store.upsertMatter(lead.id, {
      workspaceId: "ws-1",
      reportedStatus: "waiting_user",
      needsUser: true,
      needsUserReason: "再次待确认",
      attentionAckAt: null,
    });
    const allowBlank = await updateTool.execute(
      { clearAttention: true, needsUserReason: blankReason },
      { agent: lead, paseo },
    );
    assert.equal(allowBlank.isError, undefined);
    assert.equal(allowBlank.structuredContent.cleared, true);
    assert.equal(store.getMatter(lead.id)?.needsUser, false);
    assert.equal(store.getMatter(lead.id)?.needsUserReason, null);
  }
});
