import assert from "node:assert/strict";
import test from "node:test";
import { prismMessages } from "../client/messages.ts";
import { matterMessages } from "../client/matter/messages.ts";
import { isPeerWorkerAggregateCard, sanitizeMatterSummary } from "../client/matter/model.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import {
  MATTER_COMMON_PROMPT_MARKER,
  MATTER_LEAD_PROMPT_MARKER,
  MATTER_ORCHESTRATION_PROMPT_MARKER,
  MATTER_SYSTEM_GUIDANCE,
  MATTER_WORKER_PROMPT_MARKER,
  attachMatterToolsHook,
  buildLeadParallelGuidance,
  buildOrchestrationGuidance,
  buildRoleSystemPrompts,
  buildSmartDispatchGuidance,
  buildWorkerDeliveryGuidance,
  createMatterAgentTools,
} from "../server/matter/tools.ts";
import * as contracts from "../shared/matter-contracts.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";

function makeContext(overrides = {}) {
  return {
    role: "normal",
    rawRole: null,
    labels: {},
    agentId: "agent-root-1",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5.4",
    modeId: null,
    thinkingOptionId: null,
    ...overrides,
  };
}

test("L0 智能分流提示词包含总管控制态、直接执行态及核心边界约束", () => {
  const settings = normalizeOrchestrationSettings({
    enableOrchestration: true,
    maxL2Concurrency: 3,
  });
  const guidance = buildSmartDispatchGuidance(makeContext({ agentId: "main-l0" }), settings);

  assert.ok(guidance.includes(MATTER_ORCHESTRATION_PROMPT_MARKER));
  assert.match(guidance, /控制态（已有活跃子代理）/);
  assert.match(guidance, /不自己下场动手/);
  assert.match(guidance, /matter_spawn_agent.*并入活跃树/);
  assert.match(guidance, /至批次结束/);
  assert.match(guidance, /执行态（无活跃子代理）/);
  assert.match(guidance, /1层小事直做/);
  assert.match(guidance, /2层.*role="worker".*matterId.*matterTitle.*聚合/);
  assert.match(guidance, /②2层单项目并行子任务或单项目中小改动（含单轮 CR）优先直派 `role="worker"`.*不套空壳 L1/);
  assert.match(guidance, /3层.*role="lead".*降噪防火墙/);
  assert.match(guidance, /③3层仅多项目\/跨仓、多阶段大需求或需多轮自治降噪闭环.*才派常驻 `role="lead"`/);
  assert.match(guidance, /≤500字结论先行/);
  assert.match(guidance, /禁转过程流水账/);
  assert.match(guidance, /轻量纯问答可直回/);
  assert.match(guidance, /matterId.*matter_update.*clearAttention:true/);
  assert.match(guidance, /maxL2Concurrency.*3/);
  assert.match(guidance, /仅用 `matter_spawn_agent` 派发（禁内置子代理）/);
  assert.match(guidance, /仅不可用时按报错回退 create_agent，禁绕过拒绝或并发上限/);
  assert.doesNotMatch(guidance, /get_agent_status/);
  assert.doesNotMatch(guidance, /inspect_provider/);
  assert.doesNotMatch(guidance, /settings\.modeId/);
  assert.doesNotMatch(guidance, /matter_clear_attention/);
  assert.doesNotMatch(guidance, /matter_get_config/);

  const normalPrompts = buildRoleSystemPrompts(makeContext({ agentId: "main-l0" }), settings);
  assert.equal(normalPrompts.length, 1);
  assert.equal(normalPrompts.some((entry) => entry.includes(MATTER_COMMON_PROMPT_MARKER)), false);
  assert.ok(normalPrompts[0].includes(MATTER_ORCHESTRATION_PROMPT_MARKER));

  assert.equal(
    buildOrchestrationGuidance("normal", makeContext({ agentId: "main-l0" }), settings),
    guidance,
  );
});

test("L1/L2 与公共事项看板提示词保持角色一致性锁与边界一致", () => {
  const leadCtx = makeContext({ role: "lead", rawRole: "lead", agentId: "lead-1" });
  const capped = normalizeOrchestrationSettings({ enableOrchestration: true, maxL2Concurrency: 4 });
  const unlimited = normalizeOrchestrationSettings({ enableOrchestration: true, maxL2Concurrency: 0 });

  const leadGuidance = buildLeadParallelGuidance(leadCtx, capped);
  assert.ok(leadGuidance.includes(MATTER_LEAD_PROMPT_MARKER));
  assert.match(leadGuidance, /控制态（已有活跃 L2）.*不自己下场动手/);
  assert.match(leadGuidance, /matter_spawn_agent.*role="worker"/);
  assert.match(leadGuidance, /并入活跃树至批次结束/);
  assert.match(leadGuidance, /执行态（无活跃 L2）/);
  assert.match(leadGuidance, /自治降噪防火墙/);
  assert.match(leadGuidance, /开发 ⇄ 只读 CR（0 P0 通过，≤3 轮）⇄ 修复/);
  assert.match(leadGuidance, /禁上抛中间态\/过程流水账/);
  assert.match(leadGuidance, /≤500 字/);
  assert.match(leadGuidance, /maxL2Concurrency.*4/);
  assert.match(leadGuidance, /仅用 `matter_spawn_agent` 派发（禁内置子代理）/);
  assert.match(leadGuidance, /仅不可用时按报错回退 create_agent，禁绕过拒绝或并发上限/);
  assert.doesNotMatch(leadGuidance, /get_agent_status/);
  assert.doesNotMatch(leadGuidance, /inspect_provider/);
  assert.doesNotMatch(leadGuidance, /settings\.modeId/);
  assert.doesNotMatch(leadGuidance, /matter_clear_attention/);
  assert.doesNotMatch(leadGuidance, /matter_get_config/);
  assert.equal(buildOrchestrationGuidance("lead", leadCtx, capped), leadGuidance);

  const unlimitedLeadGuidance = buildLeadParallelGuidance(leadCtx, unlimited);
  assert.doesNotMatch(unlimitedLeadGuidance, /maxL2Concurrency/);

  const workerGuidance = buildWorkerDeliveryGuidance();
  assert.ok(workerGuidance.includes(MATTER_WORKER_PROMPT_MARKER));
  assert.match(workerGuidance, /禁唤醒 L0 或越级打扰用户/);
  assert.match(workerGuidance, /禁操作任务看板/);
  assert.match(workerGuidance, /禁继续分裂 L3 子会话/);
  assert.match(workerGuidance, /禁擅自生产发布或不可逆高风险写操作/);
  assert.match(workerGuidance, /只读 CR 只提意见不改代码/);
  assert.doesNotMatch(workerGuidance, /matter_update|matter_spawn_agent|matter_clear_attention|matter_get_config/);
  assert.equal(buildOrchestrationGuidance("worker", makeContext({ role: "worker" }), capped), null);

  assert.ok(MATTER_SYSTEM_GUIDANCE.includes(MATTER_COMMON_PROMPT_MARKER));
  assert.match(MATTER_SYSTEM_GUIDANCE, /matter_update.*matterId/);
  assert.match(MATTER_SYSTEM_GUIDANCE, /clearAttention:true/);
  assert.match(MATTER_SYSTEM_GUIDANCE, /聚焦业务结论与决策/);
  assert.doesNotMatch(MATTER_SYSTEM_GUIDANCE, /matter_clear_attention|matter_get_config/);

  const leadPrompts = buildRoleSystemPrompts(leadCtx, capped);
  assert.equal(leadPrompts.length, 2);
  assert.ok(leadPrompts[0].includes(MATTER_COMMON_PROMPT_MARKER));
  assert.ok(leadPrompts[1].includes(MATTER_LEAD_PROMPT_MARKER));
  const workerPrompts = buildRoleSystemPrompts(makeContext({ role: "worker", rawRole: "worker" }), capped);
  assert.equal(workerPrompts.length, 1);
  assert.equal(workerPrompts.some((entry) => entry.includes(MATTER_COMMON_PROMPT_MARKER)), false);
  assert.ok(workerPrompts[0].includes(MATTER_WORKER_PROMPT_MARKER));
});

test("Worker 会话在 agent.open.before 不挂载看板/派发工具，且服务端硬拒绝 worker 调用 matter_update（含 clearAttention）", async () => {
  const store = new MatterBoardStore({ persist: false });
  const hooks = new Map();
  const server = {
    addHook(name, handler) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {};
    },
  };
  const dispose = attachMatterToolsHook(server, {
    store,
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  try {
    const openHook = hooks.get("agent.open.before")[0];
    const capabilities = { tools: true, disabledTools: [], appendSystemPrompt: true };

    const leadOut = await openHook({
      request: {
        agentId: "lead-1",
        workspaceId: "ws-1",
        purpose: "interactive",
        labels: { "matter.role": "lead" },
        capabilities,
        tools: [{ name: "existing_tool" }],
      },
    });
    assert.ok(leadOut.tools.some((item) => item.name === "matter_spawn_agent"));
    assert.ok(leadOut.tools.some((item) => item.name === "matter_update"));
    assert.equal(leadOut.tools.some((item) => item.name === "matter_clear_attention"), false);
    assert.equal(leadOut.tools.some((item) => item.name === "matter_get_config"), false);

    const workerOut = await openHook({
      request: {
        agentId: "worker-1",
        workspaceId: "ws-1",
        purpose: "interactive",
        labels: { "matter.role": "worker", "matter.parent_lead_id": "lead-1" },
        capabilities,
        tools: [
          { name: "existing_tool" },
          { name: "matter_update" },
          { name: "matter_clear_attention" },
          { name: "matter_get_config" },
        ],
      },
    });
    assert.deepEqual(
      workerOut.tools.map((item) => item.name),
      ["existing_tool"],
    );
    assert.equal(workerOut.appendSystemPrompt.length, 1);
    assert.ok(workerOut.appendSystemPrompt[0].includes(MATTER_WORKER_PROMPT_MARKER));
    assert.equal(workerOut.appendSystemPrompt.some((s) => s.includes(MATTER_COMMON_PROMPT_MARKER)), false);
  } finally {
    dispose();
  }

  const leadAgent = {
    id: "lead-1",
    workspaceId: "ws-1",
    status: "idle",
    labels: { "matter.role": "lead", "matter.id": "mtr-1" },
  };
  const workerAgent = {
    id: "worker-1",
    workspaceId: "ws-1",
    parentAgentId: "lead-1",
    status: "running",
    labels: { "matter.role": "worker", "matter.parent_lead_id": "lead-1", "matter.id": "mtr-1" },
  };
  const agentsById = new Map([
    [leadAgent.id, leadAgent],
    [workerAgent.id, workerAgent],
  ]);
  const paseo = {
    agents: {
      ref(id) {
        return {
          async refresh() {
            const found = agentsById.get(id);
            return found ? { agent: found } : null;
          },
        };
      },
    },
  };

  const tools = createMatterAgentTools({ store, notifyWorkspaceChanged() {} });
  const updateTool = tools.find((item) => item.name === "matter_update");
  assert.equal(tools.find((item) => item.name === "matter_clear_attention"), undefined);
  assert.equal(tools.find((item) => item.name === "matter_get_config"), undefined);

  // Case 1: worker with labels on context.agent is rejected immediately (both self and parent L1)
  const updSelf = await updateTool.execute({ summary: "hijack" }, { agent: workerAgent, paseo });
  assert.equal(updSelf.isError, true);
  assert.equal(updSelf.structuredContent.code, "worker_forbidden");

  const updLead = await updateTool.execute(
    { agentId: leadAgent.id, summary: "hijack lead" },
    { agent: workerAgent, paseo },
  );
  assert.equal(updLead.isError, true);
  assert.equal(updLead.structuredContent.code, "worker_forbidden");

  const clrSelf = await updateTool.execute({ clearAttention: true }, { agent: workerAgent, paseo });
  assert.equal(clrSelf.isError, true);
  assert.equal(clrSelf.structuredContent.code, "worker_forbidden");

  // Case 2: worker whose context.agent lacks labels is still caught after live refresh
  const strippedWorker = { id: workerAgent.id, workspaceId: "ws-1" };
  const updStripped = await updateTool.execute(
    { agentId: leadAgent.id, summary: "sneak" },
    { agent: strippedWorker, paseo },
  );
  assert.equal(updStripped.isError, true);
  assert.equal(updStripped.structuredContent.code, "worker_forbidden");

  const clrStripped = await updateTool.execute(
    { agentId: leadAgent.id, clearAttention: true },
    { agent: strippedWorker, paseo },
  );
  assert.equal(clrStripped.isError, true);
  assert.equal(clrStripped.structuredContent.code, "worker_forbidden");

  assert.equal(store.getMatter(leadAgent.id), undefined);
  assert.equal(store.getMatter(workerAgent.id), undefined);
});

test("纯并列 Worker 聚合卡识别与设置页动态分层中英文文案对齐", () => {
  assert.equal(
    isPeerWorkerAggregateCard({
      leadAgentId: null,
      executors: [
        { role: "worker" },
        { role: "worker" },
      ],
    }),
    true,
  );
  assert.equal(
    isPeerWorkerAggregateCard({
      leadAgentId: "lead-1",
      executors: [
        { role: "lead" },
        { role: "worker" },
      ],
    }),
    false,
  );
  assert.equal(
    isPeerWorkerAggregateCard({
      leadAgentId: null,
      executors: [{ role: "worker" }],
    }),
    false,
  );

  assert.equal(sanitizeMatterSummary("正在推进中"), null);
  assert.equal(sanitizeMatterSummary("Working on this task"), null);

  const { en, "zh-CN": zh } = matterMessages.resources;
  assert.match(zh.orchestrationIntro, /动态 1\/2\/3 层分流/);
  assert.match(zh.leadModel, /LD/);
  assert.match(zh.workerModel, /Worker/);
  assert.match(zh.concurrency, /单会话并发 Worker 上限/);
  assert.equal(zh.summaryWorking, "正在推进中");
  assert.match(en.orchestrationIntro, /Dynamic 1\/2\/3-layer/i);
  assert.match(en.concurrency, /Max concurrent workers per session/i);
  assert.equal(en.summaryWorking, "Working on this task");
});

test("/dispatch 中英文提示词键名与插值对齐，且均包含总管控制态与直接执行态约束", () => {
  const { en, "zh-CN": zh } = prismMessages.resources;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());

  const placeholders = (text) => (text.match(/\{\{.*?\}\}/g) ?? []).sort();
  for (const key of Object.keys(en)) {
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), `placeholder mismatch for ${key}`);
  }

  assert.match(en.dispatchIntro, /Coordinator vs Direct Execution/i);
  assert.match(en.dispatchIntro, /1\/2\/3-layer/i);
  assert.match(en.dispatchIntro, /500 chars/i);
  assert.equal("dispatchReadConfig" in en, false);
  assert.match(en.dispatchDelegate, /Coordinator mode while any subagent is running/i);
  assert.match(en.dispatchDelegate, /do NOT execute them directly/i);
  assert.match(en.dispatchDelegate, /live subagent tree/i);
  assert.match(en.dispatchDelegate, /Direct execution mode when no subagents are running/i);
  assert.match(en.dispatchDelegate, /role="worker".*matterId.*matterTitle/);
  assert.match(
    en.dispatchDelegate,
    /single-project parallel subtasks or small\/medium changes \(including single-round CR\), prefer direct `role="worker"`.*no empty L1 shell/i,
  );
  assert.match(en.dispatchDelegate, /role="lead".*noise firewall/i);
  assert.match(
    en.dispatchDelegate,
    /only for multi-project\/cross-repo work, multi-phase large initiatives, or autonomous multi-round.*role="lead"/i,
  );
  assert.match(en.dispatchDelegate, /lightweight Q&A/i);
  assert.match(en.dispatchDelegate, /matter_spawn_agent/);
  assert.match(en.dispatchDelegate, /matterId.*matterTitle/);
  assert.match(en.dispatchDelegate, /workspaceId/);
  assert.match(en.dispatchDelegate, /maxL2Concurrency/);
  assert.doesNotMatch(en.dispatchDelegate, /get_agent_status/);
  assert.doesNotMatch(en.dispatchDelegate, /matter_get_config/);

  assert.match(zh.dispatchIntro, /总管控制态 vs 直接执行态/);
  assert.match(zh.dispatchIntro, /1\/2\/3 层/);
  assert.match(zh.dispatchIntro, /500 字/);
  assert.equal("dispatchReadConfig" in zh, false);
  assert.match(zh.dispatchDelegate, /总管控制态.*至少 1 个活跃子代理/);
  assert.match(zh.dispatchDelegate, /不要自己下场直接动手/);
  assert.match(zh.dispatchDelegate, /实时并入当前子代理树/);
  assert.match(zh.dispatchDelegate, /直到当前这批活跃子代理全部结束/);
  assert.match(zh.dispatchDelegate, /直接执行态.*无活跃子代理/);
  assert.match(zh.dispatchDelegate, /小事直做/);
  assert.match(zh.dispatchDelegate, /role="worker".*matterId.*matterTitle/);
  assert.match(
    zh.dispatchDelegate,
    /单项目并行子任务或单项目中小改动（含单轮 CR）优先直派 `role="worker"`.*不套空壳 L1/,
  );
  assert.match(zh.dispatchDelegate, /role="lead".*自治降噪防火墙/);
  assert.match(
    zh.dispatchDelegate,
    /仅多项目\/跨仓、多阶段大需求或需多轮.*自治闭环时，才派 1 个常驻 `role="lead"`/,
  );
  assert.match(zh.dispatchDelegate, /轻量纯问答.*直接回复/);
  assert.match(zh.dispatchDelegate, /matter_spawn_agent/);
  assert.match(zh.dispatchDelegate, /matterId.*matterTitle/);
  assert.match(zh.dispatchDelegate, /workspaceId/);
  assert.match(zh.dispatchDelegate, /maxL2Concurrency/);
  assert.doesNotMatch(zh.dispatchDelegate, /get_agent_status/);
  assert.doesNotMatch(zh.dispatchDelegate, /matter_get_config/);
});

test("registerMatterBoardServer 不再注册 skill RPC，且兼容新旧调用签名不报错", async (t) => {
  assert.equal("boardSkillStatusRpc" in contracts, false);
  assert.equal("boardSkillInstallRpc" in contracts, false);
  assert.equal("boardSkillReadRpc" in contracts, false);
  assert.equal("skillTargetStateSchema" in contracts, false);
  assert.equal("skillTargetStatusSchema" in contracts, false);

  const createServerMock = () => {
    const rpcNames = [];
    return {
      rpcNames,
      server: {
        handle(contract) {
          rpcNames.push(contract.name);
        },
        addHook() {
          return () => {};
        },
        registerSettings: () => ({
          read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
          subscribe: () => () => {},
        }),
      },
    };
  };

  // Standard signature: (server, store, options)
  const standard = createServerMock();
  const store1 = new MatterBoardStore({ persist: false });
  const dispose1 = registerMatterBoardServer(standard.server, store1, {});
  t.after(dispose1);
  assert.ok(standard.rpcNames.length > 0);
  assert.equal(standard.rpcNames.some((name) => name.includes("skill")), false);

  // Legacy 3rd/4th positional signature compatibility: (server, store, legacyRefreshFn, options)
  let legacyRefreshCalled = false;
  const legacy = createServerMock();
  const store2 = new MatterBoardStore({ persist: false });
  const dispose2 = registerMatterBoardServer(
    legacy.server,
    store2,
    async () => {
      legacyRefreshCalled = true;
    },
    {},
  );
  t.after(dispose2);
  assert.equal(legacyRefreshCalled, false);
  assert.equal(legacy.rpcNames.some((name) => name.includes("skill")), false);

  await dispose1();
  await dispose2();
});
