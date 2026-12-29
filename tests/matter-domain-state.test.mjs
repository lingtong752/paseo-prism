import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import {
  BOARD_SCOPE_DEFINITIONS,
  deriveMatterAttentionKind,
  deriveMatterExecutionState,
  deriveSubagentExecutionState,
  deriveVisualLiveStatus,
  executionStateToAgentTone,
  summarizeBoardMatters,
} from "../shared/matter-state.ts";
import {
  MATTER_ID_LABEL,
  buildMatterAcceptanceSummary,
} from "../shared/matter-domain.ts";
import {
  computeClockElapsedMs,
  formatCompactElapsed,
  isContinuousTimingState,
  resolveTurnClock,
} from "../shared/matter-timing.ts";
import { matterMessages } from "../client/matter/messages.ts";
import { formatMatterPillPresentation, matterStatusLabel } from "../client/matter/model.ts";
import { buildWorkspaceBoardSnapshot } from "../server/matter/board-engine.ts";
import { CompletionBatches } from "../server/matter/completion-batches.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import { createMatterAgentTools, resolveMatterSpawnConfig } from "../server/matter/tools.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";

const translator = (locale) => {
  const runtime = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
  return (key, values) => runtime.t(matterMessages, key, values);
};
const zhT = translator("zh-CN");
const enT = translator("en");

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
    createdAt: "2026-12-24T10:00:00.000Z",
    updatedAt: "2026-12-24T10:00:00.000Z",
    ...overrides,
  };
}

test("P0-A: 统一状态推导严格区分待审批、待决策、待验收与真正未读", () => {
  const approvalCard = {
    status: "waiting_user",
    attentions: [{ source: "subagent_permission" }],
  };
  const decisionCard = {
    status: "waiting_user",
    reportedStatus: "blocked",
    needsUser: true,
    attentions: [{ source: "reported" }],
  };
  const reviewCard = {
    status: "review",
    attentions: [],
  };
  const unreadCard = {
    status: "done",
    hasUnread: true,
    attentions: [],
  };
  const canceledSubagent = {
    status: "idle",
    turnOutcome: "canceled",
    pendingPermissionCount: 0,
    archived: false,
  };

  assert.equal(deriveMatterAttentionKind(approvalCard), "approval");
  assert.equal(deriveMatterExecutionState(approvalCard), "waiting_approval");
  assert.equal(matterStatusLabel(approvalCard, zhT), "待审批");
  assert.equal(matterStatusLabel(approvalCard, enT), "Approval needed");

  assert.equal(deriveMatterAttentionKind(decisionCard), "decision");
  assert.equal(deriveMatterExecutionState(decisionCard), "waiting_decision");
  assert.equal(matterStatusLabel(decisionCard, zhT), "待决策");
  assert.equal(matterStatusLabel(decisionCard, enT), "Decision needed");

  assert.equal(deriveMatterAttentionKind(reviewCard), "review");
  assert.equal(deriveMatterExecutionState(reviewCard), "review");
  assert.equal(matterStatusLabel(reviewCard, zhT), "待验收");

  assert.equal(deriveMatterAttentionKind(unreadCard), "unread");
  assert.equal(deriveMatterExecutionState(unreadCard), "done");
  assert.equal(deriveVisualLiveStatus(unreadCard), "unread");

  assert.equal(deriveSubagentExecutionState(canceledSubagent), "canceled");
  assert.equal(executionStateToAgentTone("canceled"), "stopped");

  const summary = summarizeBoardMatters(
    [approvalCard, decisionCard, reviewCard, unreadCard, { status: "error", attentions: [{ source: "error" }] }],
    false,
  );
  assert.equal(summary.approvalCount, 1);
  assert.equal(summary.decisionCount, 1);
  assert.equal(summary.waitingUserCount, 2);
  assert.equal(summary.errorCount, 1);
  assert.equal(summary.reviewCount, 1);
  assert.equal(summary.unreadCount, 1);
  assert.equal(summary.attentionCount, 3);

  assert.equal(BOARD_SCOPE_DEFINITIONS.task_board.includesCrossWorkspaceDescendants, true);
  assert.equal(BOARD_SCOPE_DEFINITIONS.board_pill.includesCrossWorkspaceDescendants, true);
  assert.equal(
    formatMatterPillPresentation(
      { matters: [reviewCard] },
      null,
      {},
      enT,
    ).label,
    "Task Board · 1 review",
  );
});

test("P0-A: 统一计时规则保证审批等待期间连续计时、完成后冻结真实耗时", () => {
  assert.equal(isContinuousTimingState("running"), true);
  assert.equal(isContinuousTimingState("waiting_approval"), true);
  assert.equal(isContinuousTimingState("waiting_decision"), false);
  assert.equal(isContinuousTimingState("done"), false);

  const startIso = "2026-12-24T10:00:00.000Z";
  const endIso = "2026-12-24T10:01:35.000Z";
  const t0 = Date.parse(startIso);
  const tWait = t0 + 42_000;
  const tEnd = Date.parse(endIso);

  const runningClock = resolveTurnClock(true, { turnId: "t1", turnStartedAt: startIso }, undefined, t0 + 10_000);
  const approvalClock = resolveTurnClock(true, { turnId: "t1", turnStartedAt: startIso }, runningClock, tWait);
  assert.equal(computeClockElapsedMs(approvalClock, true, tWait), 42_000);

  const doneClock = resolveTurnClock(
    false,
    { turnId: "t1", turnStartedAt: startIso, turnEndedAt: endIso, turnOutcome: "completed" },
    approvalClock,
    tEnd + 20_000,
  );
  assert.equal(computeClockElapsedMs(doneClock, false, tEnd + 20_000), 95_000);
  assert.equal(formatCompactElapsed(95_000), "1m35s");
});

test("P0-B: 单事项两波次共派发 8 个执行者，聚合为 1 个事项、8 个执行者、2 个批次、8 份结果与 1 次最终验收", async () => {
  const store = new MatterBoardStore({ persist: false });
  const batches = new CompletionBatches(store);
  const matterId = "mtr_audit_8";
  const root = makeAgent("l0-root", { title: "主会话" });
  const lead = makeAgent("l1-lead", {
    title: "安全架构专项",
    parentAgentId: root.id,
    labels: {
      "matter.role": "lead",
      "matter.root_agent_id": root.id,
      [MATTER_ID_LABEL]: matterId,
    },
  });
  store.linkAgentToMatter(lead.id, matterId, "ws-main", { leadAgentId: lead.id, title: "安全架构专项" });

  const workers = Array.from({ length: 8 }, (_, idx) => {
    const id = `l2-worker-${idx + 1}`;
    const wave = idx < 4 ? 1 : 2;
    const worker = makeAgent(id, {
      title: `子任务 ${idx + 1}`,
      parentAgentId: lead.id,
      labels: {
        "matter.role": "worker",
        "matter.parent_lead_id": lead.id,
        [MATTER_ID_LABEL]: matterId,
      },
      createdAt: `2026-12-24T10:0${wave}:0${idx % 4}.000Z`,
      updatedAt: `2026-12-24T10:0${wave}:3${idx % 4}.000Z`,
    });
    store.linkAgentToMatter(id, matterId, "ws-main");
    return worker;
  });

  const allAgents = [root, lead, ...workers];
  const appended = [];
  const fakePaseo = {
    agents: {
      list: async () => ({
        entries: allAgents.map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (agentId) => ({
        timeline: {
          refetch: async () => ({
            entries: [{
              turnId: `turn-${agentId}`,
              item: { type: "assistant_message", text: `结论: ${agentId} 核查完成，无高危问题。` },
            }],
          }),
          append: async (item) => {
            appended.push({ agentId, item });
          },
        },
      }),
    },
  };

  // Wave 1 (workers 1..4) runs and settles, then Wave 2 (workers 5..8) runs and settles.
  for (const waveSlice of [workers.slice(0, 4), workers.slice(4, 8)]) {
    for (const worker of waveSlice) {
      store.recordTurnBefore(worker.id, "ws-main", `turn-${worker.id}`);
      batches.start(worker, fakePaseo);
    }
    for (const worker of waveSlice) {
      store.recordTurnAfter(worker.id, "ws-main", { kind: "completed" }, `turn-${worker.id}`);
      await batches.finish(worker, fakePaseo, { kind: "completed" });
    }
  }

  const snapshot = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: allAgents,
    store,
    focusedAgentId: root.id,
  });

  assert.equal(snapshot.matters.length, 1);
  const card = snapshot.matters[0];
  assert.equal(card.matterId, matterId);
  assert.equal(card.agentId, lead.id);
  assert.equal(card.executors?.length, 8);
  assert.equal(card.batches?.length, 2);
  assert.deepEqual(card.batches?.map((b) => b.waveIndex), [1, 2]);
  assert.equal(card.results?.length, 8);
  assert.equal(card.acceptance?.executorCount, 8);
  assert.equal(card.acceptance?.resultCount, 8);
  assert.equal(card.acceptance?.batchCount, 2);
  assert.equal(card.acceptance?.readyForAcceptance, true);
  assert.equal(appended.length, 2);
  assert.equal(appended[0].item.data.entries.every((e) => e.turnOutcome === "completed" && e.matterId === matterId), true);
});

test("P0-B: L0 直接携带同一 matterId 派发 8 个同级代理，看板聚合为 1 个事项而非 8 个 Agent 行", () => {
  const store = new MatterBoardStore({ persist: false });
  const matterId = "mtr_direct_8";
  const root = makeAgent("l0-root", { title: "主会话" });
  store.upsertMatter(matterId, { matterId, workspaceId: "ws-main", title: "跨仓统一巡检" });

  const peers = Array.from({ length: 8 }, (_, idx) => {
    const id = `peer-${idx + 1}`;
    store.linkAgentToMatter(id, matterId, "ws-main");
    store.recordDeliveryResult({
      resultId: `res-${id}`,
      matterId,
      batchId: idx < 4 ? "batch-1" : "batch-2",
      agentId: id,
      workspaceId: "ws-main",
      title: `模块 ${idx + 1}`,
      provider: "codex",
      model: "gpt-5.4",
      outcome: "completed",
      headline: `模块 ${idx + 1} 通过`,
      excerpt: `模块 ${idx + 1} 通过`,
      durationMs: 12_000,
      finishedAt: `2026-12-24T10:05:0${idx}.000Z`,
      acceptedAt: null,
    });
    return makeAgent(id, {
      title: `模块 ${idx + 1}`,
      parentAgentId: root.id,
      labels: {
        "matter.role": "worker",
        "matter.root_agent_id": root.id,
        [MATTER_ID_LABEL]: matterId,
      },
      createdAt: `2026-12-24T10:00:0${idx}.000Z`,
    });
  });

  const snapshot = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, ...peers],
    store,
    focusedAgentId: root.id,
  });

  assert.equal(snapshot.matters.length, 1);
  const card = snapshot.matters[0];
  assert.equal(card.matterId, matterId);
  assert.equal(card.title, "跨仓统一巡检");
  assert.equal(card.executors?.length, 8);
  assert.equal(card.results?.length, 8);
  assert.equal(card.acceptance?.executorCount, 8);
  assert.equal(card.acceptance?.resultCount, 8);
  assert.equal(card.acceptance?.readyForAcceptance, true);
});

test("P0-B: matter_spawn_agent 透传与继承 matter.id，且屏蔽未授权 labels 覆盖", () => {
  const settings = normalizeOrchestrationSettings({ enableOrchestration: true });
  const leadCaller = makeAgent("lead-1", {
    labels: { "matter.role": "lead", [MATTER_ID_LABEL]: "mtr_inherited" },
  });

  const workerCfg = resolveMatterSpawnConfig({
    caller: leadCaller,
    input: { title: "w1", prompt: "do work", labels: { [MATTER_ID_LABEL]: "forged", custom: "ok" } },
    settings,
  });
  assert.equal(workerCfg.role, "worker");
  assert.equal(workerCfg.matterId, "mtr_inherited");
  assert.equal(workerCfg.labels[MATTER_ID_LABEL], "mtr_inherited");
  assert.equal(workerCfg.labels.custom, "ok");

  const explicitCfg = resolveMatterSpawnConfig({
    caller: makeAgent("root-1"),
    input: { title: "lead", prompt: "lead work", matterId: "mtr_explicit" },
    settings,
  });
  assert.equal(explicitCfg.role, "lead");
  assert.equal(explicitCfg.matterId, "mtr_explicit");
  assert.equal(explicitCfg.labels[MATTER_ID_LABEL], "mtr_explicit");
});

test("P0-B: matter_update（含 clearAttention）支持通过独立 matterId 更新聚合事项", async () => {
  const store = new MatterBoardStore({ persist: false });
  const lead = makeAgent("lead-x", { workspaceId: "ws-1" });
  store.linkAgentToMatter(lead.id, "mtr_custom", "ws-1", { leadAgentId: lead.id, title: "专项 A" });

  const notifications = [];
  const tools = createMatterAgentTools({
    store,
    notifyWorkspaceChanged: () => {},
  });
  const updateTool = tools.find((tool) => tool.name === "matter_update");
  assert.equal(tools.find((tool) => tool.name === "matter_clear_attention"), undefined);
  const fakeContext = {
    agent: { id: "root-0", workspaceId: "ws-1", title: "Root" },
    paseo: {
      agents: {
        ref: (id) => ({
          refresh: async () => ({ agent: id === lead.id ? lead : makeAgent(id, { workspaceId: "ws-1" }) }),
        }),
      },
    },
    notifications: {
      send: async (msg) => {
        notifications.push(msg);
        return { status: "sent" };
      },
    },
  };

  await updateTool.execute(
    { matterId: "mtr_custom", status: "waiting_user", needsUserReason: "请选择发布窗口", recommendation: "今晚 22:00" },
    fakeContext,
  );
  const updated = store.getMatterById("mtr_custom");
  assert.equal(updated?.matterId, "mtr_custom");
  assert.equal(updated?.needsUser, true);
  assert.equal(updated?.needsUserReason, "请选择发布窗口");
  assert.equal(notifications.length, 1);

  const cleared = await updateTool.execute({ matterId: "mtr_custom", clearAttention: true }, fakeContext);
  assert.equal(cleared.structuredContent.cleared, true);
  assert.equal(cleared.structuredContent.matterId, "mtr_custom");
  assert.equal(store.getMatterById("mtr_custom")?.needsUser, false);
});

test("P0-B: Store v2 无损读取 v1 磁盘数据（含旧版 lastTurnStartedAt/lastTurnAt）并在变更后持久化 v2", async () => {
  const prevHome = process.env.PASEO_HOME;
  const tempHome = await mkdtemp(join(tmpdir(), "prism-store-v2-"));
  try {
    process.env.PASEO_HOME = tempHome;
    const dataDir = join(tempHome, "plugin-data", "paseo-prism");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dataDir, { recursive: true });
    const statePath = join(dataDir, "matter-board-state.json");
    const legacyV1 = {
      version: 1,
      matters: {
        "agent-legacy-1": {
          agentId: "agent-legacy-1",
          workspaceId: "ws-legacy",
          title: "历史事项",
          stage: "验证中",
          summary: "旧版摘要",
          progress: 80,
          reportedStatus: "review",
          needsUser: false,
          needsUserReason: null,
          recommendation: null,
          attentionAckAt: null,
          hidden: false,
          archived: false,
          archivedAt: null,
          completedAt: null,
          lastCardStatus: "review",
          statusChangedAt: "2026-12-20T08:00:00.000Z",
          updatedAt: "2026-12-20T08:00:00.000Z",
        },
      },
      workspaces: {
        "ws-legacy": {
          workspaceId: "ws-legacy",
          viewMode: "auto",
          selectedRootAgentId: null,
          hideDone: false,
          sortMode: "default",
          manualOrder: [],
          updatedAt: "2026-12-20T08:00:00.000Z",
        },
      },
      runtime: {
        "agent-legacy-1": {
          agentId: "agent-legacy-1",
          workspaceId: "ws-legacy",
          lastError: null,
          lastErrorAt: null,
          lastTurnOutcome: "completed",
          lastTurnStartedAt: "2026-12-20T07:59:00.000Z",
          lastTurnAt: "2026-12-20T08:00:00.000Z",
          pendingPermissions: {},
          updatedAt: "2026-12-20T08:00:00.000Z",
        },
      },
      sessionMeta: {},
    };
    await writeFile(statePath, JSON.stringify(legacyV1), "utf8");

    const store = new MatterBoardStore();
    await store.ensureLoaded();
    const migrated = store.getMatter("agent-legacy-1");
    assert.equal(migrated?.matterId, "agent-legacy-1");
    assert.equal(migrated?.title, "历史事项");
    assert.equal(store.resolveMatterIdForAgent("agent-legacy-1"), "agent-legacy-1");
    assert.equal(store.getRuntime("agent-legacy-1")?.turnStartedAt, "2026-12-20T07:59:00.000Z");
    assert.equal(store.getRuntime("agent-legacy-1")?.turnEndedAt, "2026-12-20T08:00:00.000Z");

    // Link a new multi-agent matter and flush to disk as v2, then reload cleanly.
    store.linkAgentToMatter("worker-a", "mtr_v2", "ws-legacy", { title: "新版多代理事项" });
    store.recordDeliveryResult({
      resultId: "res-1",
      matterId: "mtr_v2",
      batchId: "batch-v2",
      agentId: "worker-a",
      workspaceId: "ws-legacy",
      title: "Worker A",
      provider: "codex",
      model: "gpt-5.4",
      outcome: "completed",
      headline: "完成",
      excerpt: "完成",
      durationMs: 5000,
      finishedAt: "2026-12-24T12:00:00.000Z",
      acceptedAt: null,
    });
    await store.flushSave();
    store.dispose();

    const rawSaved = JSON.parse(await readFile(statePath, "utf8"));
    assert.equal(rawSaved.version, 2);
    assert.equal(rawSaved.agentMatterLinks["worker-a"], "mtr_v2");

    const reloaded = new MatterBoardStore();
    await reloaded.ensureLoaded();
    assert.equal(reloaded.getMatter("agent-legacy-1")?.title, "历史事项");
    assert.equal(reloaded.getMatterById("mtr_v2")?.title, "新版多代理事项");
    assert.equal(reloaded.getResultsForMatter("mtr_v2").length, 1);
    reloaded.dispose();
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("P0-B: buildMatterAcceptanceSummary 对异常或仍在执行的事项不放行最终验收", () => {
  const failed = buildMatterAcceptanceSummary({
    executors: [
      {
        agentId: "w1",
        matterId: "m1",
        workspaceId: "ws",
        parentAgentId: "lead",
        role: "worker",
        title: "W1",
        provider: "codex",
        model: null,
        modeId: null,
        executionState: "error",
        runtimeStatus: "error",
        attentionKind: "none",
        pendingPermissionCount: 0,
        lastError: "boom",
        archived: false,
        currentTurn: null,
      },
    ],
    batches: [],
    results: [],
    hasBlockingAttention: true,
    archived: false,
  });
  assert.equal(failed.failedExecutorCount, 1);
  assert.equal(failed.readyForAcceptance, false);
});
