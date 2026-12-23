import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { formatMatterActionFailure, translateMatterGeneratedMessage } from "../client/matter/generated-message.ts";
import { matterMessages } from "../client/matter/messages.ts";
import {
  createRunStartTracker,
  createSharedBoardRegistry,
  formatElapsed,
  formatMatterPillPresentation,
  formatMatterProgress,
  mapMatterCardToLiveStatus,
  sanitizeMatterSummary,
  selectCurrentBatchChildIds,
} from "../client/matter/model.ts";
import {
  installExplorerLinkRedirector,
  openMatterAgentInMainPane,
} from "../client/matter/open-agent.ts";
import {
  extractCompletionConclusion,
  extractLiveActivityFromEntries,
} from "../server/matter/activity-probe.ts";
import {
  hasActiveSiblingSubagents,
  isCompanionHelperAgent,
  shouldSuppressCompletionCard,
} from "../server/matter/board-engine.ts";
import { buildOrchestrationGuidance } from "../server/matter/tools.ts";
import {
  matterOrchestrationSettings,
  normalizeOrchestrationSettings,
} from "../shared/matter-settings.ts";

function translateMatter(locale) {
  const runtime = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
  return (key, values) => runtime.t(matterMessages, key, values);
}

const zhT = translateMatter("zh-CN");
const enT = translateMatter("en");
const formatChinesePill = (snapshot, counts, options) => formatMatterPillPresentation(snapshot, counts, options, zhT);

test("the clean plugin archive only uses host SDK types, not the transitive client package", () => {
  const root = new URL("../", import.meta.url);
  const paths = ["index.server.ts", ...readdirSync(new URL("server/", root), { recursive: true })
    .filter((path) => path.endsWith(".ts"))
    .map((path) => `server/${path}`)];
  for (const path of paths) {
    assert.doesNotMatch(readFileSync(new URL(path, root), "utf8"), /["']@getpaseo\/client(?:\/[^"']*)?["']/, path);
  }
});

function makeCard(overrides = {}) {
  return {
    matterId: "m1",
    agentId: "a1",
    parentAgentId: "root",
    rootAgentId: "root",
    workspaceId: "wks_1",
    title: "W1-T1 容量估算",
    status: "done",
    reportedStatus: null,
    stage: null,
    summary: null,
    progress: null,
    needsUser: false,
    needsUserReason: null,
    recommendation: null,
    attentions: [],
    lastActivityAt: "2026-12-22T12:00:00.000Z",
    createdAt: "2026-12-22T11:00:00.000Z",
    statusChangedAt: null,
    completedAt: null,
    archivedAt: null,
    agentStatus: "idle",
    archived: false,
    paseoArchived: false,
    hidden: false,
    hasRunningDescendant: false,
    subagents: [],
    ...overrides,
  };
}

function makeSnapshot(matters) {
  return {
    workspaceId: "wks_1",
    updatedAt: "2026-12-22T12:00:00.000Z",
    viewMode: "auto",
    selectedRootAgentId: "root",
    hideDone: false,
    sortMode: "default",
    manualOrder: [],
    rootCandidates: [],
    summary: {
      totalCount: matters.length,
      visibleCount: matters.length,
      waitingUserCount: 0,
      errorCount: 0,
      workingCount: 0,
      reviewCount: 0,
      doneCount: 0,
      archivedCount: 0,
      hiddenDoneCount: 0,
      attentionCount: 0,
    },
    matters,
  };
}

test("formatMatterPillPresentation 严格按 待审批 > 出错 > 运行中 > 新回复 > 空闲 输出「任务看板」胶囊五态", () => {
  assert.equal(formatChinesePill(null).label, "任务看板");
  assert.equal(formatChinesePill(makeSnapshot([makeCard()])).label, "任务看板 · 1");
  assert.equal(
    formatChinesePill(makeSnapshot([makeCard({ status: "review" })])).tone,
    "unread",
  );
  assert.equal(
    formatChinesePill(
      makeSnapshot([makeCard({ status: "working" }), makeCard({ agentId: "a2", status: "review" })]),
    ).label,
    "任务看板 · 1 运行中",
  );
  assert.equal(
    formatChinesePill(
      makeSnapshot([makeCard({ status: "working" }), makeCard({ agentId: "a2", status: "error" })]),
    ).tone,
    "error",
  );
  assert.equal(
    formatChinesePill(
      makeSnapshot([
        makeCard({ status: "working" }),
        makeCard({ agentId: "a2", status: "error" }),
        makeCard({ agentId: "a3", status: "waiting_user" }),
      ]),
    ).label,
    "任务看板 · 1 待审批",
  );
  // Zero-latency client liveCounts must light up the pill immediately even before server snapshot arrives.
  assert.deepEqual(
    formatChinesePill(null, {
      permission: 0,
      error: 0,
      running: 2,
      unread: 0,
      total: 2,
    }),
    {
      label: "任务看板 · 2 运行中",
      tone: "running",
      attentionCount: 0,
      workingCount: 2,
      totalActive: 2,
    },
  );
});

test("isCompanionHelperAgent 严格过滤旁聊与 AI 审阅员，放行普通及 L1/L2 子智能体", () => {
  assert.equal(isCompanionHelperAgent({ background: true }), true);
  assert.equal(isCompanionHelperAgent({ internal: true }), true);
  assert.equal(
    isCompanionHelperAgent({
      background: false,
      metadata: { "paseo-companion.source-agent": "parent-1" },
    }),
    true,
  );
  assert.equal(
    isCompanionHelperAgent({
      background: false,
      metadata: { "paseo-companion.review-source-agent": "parent-1" },
    }),
    true,
  );
  assert.equal(
    isCompanionHelperAgent({
      background: false,
      metadata: {},
    }),
    false,
  );
});

test("mapMatterCardToLiveStatus、formatMatterProgress、formatElapsed 与默认关闭二级编排开关", () => {
  assert.equal(mapMatterCardToLiveStatus(makeCard({ status: "waiting_user" })), "permission");
  assert.equal(mapMatterCardToLiveStatus(makeCard({ status: "working" })), "running");
  assert.equal(mapMatterCardToLiveStatus(makeCard({ status: "review" })), "unread");
  assert.equal(mapMatterCardToLiveStatus(makeCard({ status: "done", archived: true })), "idle");

  assert.deepEqual(formatMatterProgress(makeCard({ progress: 65 })), { pct: 65, label: "65%" });
  assert.deepEqual(
    formatMatterProgress(
      makeCard({
        subagents: [
          { status: "idle", archived: false },
          { status: "running", archived: false },
        ],
      }),
    ),
    { pct: 50, label: "1/2" },
  );

  assert.equal(formatElapsed(33_000, zhT), "33 秒");
  assert.equal(formatElapsed(51 * 60_000, zhT), "51 分钟");
  assert.equal(formatMatterPillPresentation(null, null, {}, enT).label, "Task Board");

  const defaults = normalizeOrchestrationSettings({});
  assert.equal(defaults.enableOrchestration, true);
  assert.equal(defaults.maxL2Concurrency, 0);

  const guidance = buildOrchestrationGuidance(
    "normal",
    {
      role: "normal",
      rawRole: null,
      labels: {},
      agentId: "main-1",
      workspaceId: "wks_1",
      provider: "claude",
      model: "opus",
      modeId: null,
      thinkingOptionId: null,
    },
    defaults,
  );
  assert.ok(guidance?.includes("小事直做"));
  assert.ok(guidance?.includes("create_agent"));
  assert.ok(guidance?.includes("main-1"));
});

test("extractLiveActivityFromEntries 与 extractCompletionConclusion 准确提取运行中命令与完成结论", () => {
  assert.deepEqual(
    extractLiveActivityFromEntries([
      { item: { type: "tool_call", name: "bash", input: { command: "pnpm test --filter matter" } } },
    ]),
    { text: "运行 pnpm test --filter matter", message: { key: "activityRun", values: { command: "pnpm test --filter matter" } } },
  );
  const edit = extractLiveActivityFromEntries([
    { item: { type: "tool_call", name: "edit", input: { path: "/repo/client/status/sidebar-view.tsx" } } },
  ]);
  assert.deepEqual(
    edit,
    { text: "编辑 status/sidebar-view.tsx", message: { key: "activityEdit", values: { path: "status/sidebar-view.tsx" } } },
  );
  assert.equal(translateMatterGeneratedMessage(edit.message, enT), "Editing status/sidebar-view.tsx");
  assert.equal(translateMatterGeneratedMessage(edit.message, zhT), edit.text);
  assert.deepEqual(
    extractLiveActivityFromEntries([
      { item: { type: "assistant_message", text: "用户原文 mixed language" } },
    ]),
    { text: "用户原文 mixed language" },
  );
  const conclusion = extractCompletionConclusion([
    {
      item: {
        type: "assistant_message",
        text: "### 验收结论\n所有 6 项回归测试均已 PASS，0 console error。\n详细日志见报告。",
      },
    },
  ]);
  assert.equal(conclusion?.headline, "验收结论: 所有 6 项回归测试均已 PASS，0 console error。");
  assert.ok(conclusion?.excerpt.includes("PASS"));
});

test("dashboard action errors localize plugin wording without rewriting raw diagnostic text", () => {
  const failure = { issue: "pendingApproval", title: "支付 {{case}}" };
  assert.equal(formatMatterActionFailure(failure, "archive", enT), "Approve the pending request in “支付 {{case}}” before archiving.");
  assert.equal(formatMatterActionFailure(failure, "archive", zhT), "请先处理「支付 {{case}}」中的待审批请求，再归档。");
  assert.equal(
    formatMatterActionFailure({ issue: "actionFailed", details: ["raw daemon 错误"] }, "restore", enT),
    "Could not restore the archived task.\nraw daemon 错误",
  );
});

test("createSharedBoardRegistry 在原房主卸载时立即确定性移交订阅所有权，不出现静默断流", () => {
  const registry = createSharedBoardRegistry();
  const ownersA = [];
  const ownersB = [];
  const snapsB = [];

  const detachA = registry.attach("wks_1", "panel", {
    onSnapshot: () => {},
    onOwnerChange: (owned) => ownersA.push(owned),
  });
  const detachB = registry.attach("wks_1", "pill", {
    onSnapshot: (s) => snapsB.push(s),
    onOwnerChange: (owned) => ownersB.push(owned),
  });

  assert.equal(registry.getOwnerId("wks_1"), "panel");
  assert.deepEqual(ownersA, [true]);
  assert.deepEqual(ownersB, [false]);

  const snap1 = { seq: 1 };
  registry.publish("wks_1", snap1);
  assert.equal(snapsB.at(-1), snap1);

  // Panel unmounts -> pill must immediately be promoted to owner without waiting for snapshot diff.
  detachA();
  assert.equal(registry.getOwnerId("wks_1"), "pill");
  assert.deepEqual(ownersB, [false, true]);

  detachB();
  assert.equal(registry.getOwnerId("wks_1"), null);
});

test("createRunStartTracker 在子代理完成清理后，第 2 轮精准从本轮起始时间重新计时", () => {
  const tracker = createRunStartTracker();
  const t1Start = Date.parse("2026-12-22T10:00:00.000Z");
  const t1Now = t1Start + 3_000;
  assert.equal(tracker.resolve("sub-1", true, "2026-12-22T10:00:00.000Z", t1Now), t1Start);

  // Turn 1 completes -> pruned from active set.
  tracker.prune(new Set());

  // Turn 2 starts 5 minutes later -> must NOT reuse Turn 1 start or stale timestamps.
  const t2Start = t1Start + 300_000;
  const t2Now = t2Start + 2_000;
  assert.equal(tracker.resolve("sub-1", true, "2026-12-22T10:05:00.000Z", t2Now), t2Start);
  assert.equal(formatElapsed(t2Now - t2Start, zhT), "2 秒");

  // Even without server lastTurnStartedAt, Turn 2 anchors cleanly to local observation time.
  tracker.prune(new Set());
  assert.equal(tracker.resolve("sub-1", true, null, t2Now + 10_000), t2Now + 10_000);
});

test("openMatterAgentInMainPane 在主区域打开任务并将旧版 Explorer 标签挪回主区域", () => {
  const calls = [];
  const baseLayout = {
    get: () => ({
      panes: [
        { id: "pane_main", kind: "main", tabIds: ["tab_root"], activeTabId: "tab_root" },
        { id: "pane_exp", kind: "explorer", tabIds: ["tab_board"], activeTabId: "tab_board" },
      ],
      tabs: [
        { id: "tab_root", paneId: "pane_main", panelId: "paseo/agent", params: { agentId: "root" } },
      ],
    }),
    open: (target, options) => calls.push(["open", target, options]),
    move: (tabId, placement) => calls.push(["move", tabId, placement]),
    focus: (tabId) => calls.push(["focus", tabId]),
  };

  openMatterAgentInMainPane(baseLayout, "child_1");
  assert.deepEqual(calls, [
    [
      "open",
      { panelId: "paseo/agent", params: { agentId: "child_1" } },
      { placement: { type: "focused" }, intent: "reveal" },
    ],
  ]);

  const moveCalls = [];
  const explorerLayout = {
    get: () => ({
      panes: [
        { id: "pane_main", kind: "main", tabIds: ["tab_root"], activeTabId: "tab_root" },
        { id: "pane_exp", kind: "explorer", tabIds: ["tab_old"], activeTabId: "tab_old" },
      ],
      tabs: [
        { id: "tab_old", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "child_2" } },
      ],
    }),
    open: (...args) => moveCalls.push(["open", ...args]),
    move: (tabId, placement) => moveCalls.push(["move", tabId, placement]),
    focus: (tabId) => moveCalls.push(["focus", tabId]),
  };

  openMatterAgentInMainPane(explorerLayout, "child_2");
  assert.deepEqual(moveCalls, [
    ["move", "tab_old", { type: "focused" }],
    ["focus", "tab_old"],
  ]);
});

test("installExplorerLinkRedirector 自动将侧聊中新打开在 Explorer 的代码/Diff 链接挪回主区域且不抢手动拖拽", () => {
  let listener = null;
  let tabs = [
    { id: "tab_root", paneId: "pane_main", panelId: "paseo/agent", params: { agentId: "root" } },
    { id: "tab_aside", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "aside_1" } },
  ];
  const ops = [];
  const fakeLayout = {
    workspaceId: "wks_1",
    get: () => ({
      panes: [
        { id: "pane_main", kind: "main", tabIds: ["tab_root"], activeTabId: "tab_root" },
        { id: "pane_exp", kind: "explorer", tabIds: ["tab_aside"], activeTabId: "tab_aside" },
      ],
      tabs,
    }),
    subscribe: (fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
    move: (tabId, placement) => {
      ops.push(["move", tabId, placement]);
      tabs = tabs.map((t) => (t.id === tabId ? { ...t, paneId: "pane_main" } : t));
    },
    focus: (tabId) => ops.push(["focus", tabId]),
  };

  const dispose = installExplorerLinkRedirector(fakeLayout);

  // 1. Clicking a file link in side chat opens a new `paseo/file` tab inside Explorer -> auto moved to main!
  tabs = [
    ...tabs,
    { id: "tab_file_1", paneId: "pane_exp", panelId: "paseo/file", params: { path: "src/app.ts" } },
  ];
  listener?.({ type: "changed" });
  assert.deepEqual(ops, [
    ["move", "tab_file_1", { type: "focused" }],
    ["focus", "tab_file_1"],
  ]);

  // 2. Opening a new side chat (`paseo/agent`) in Explorer is NOT moved.
  ops.length = 0;
  tabs = [
    ...tabs,
    { id: "tab_aside_2", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "aside_2" } },
  ];
  listener?.({ type: "changed" });
  assert.deepEqual(ops, []);

  // 3. Manually dragging an already-known file tab back to Explorer is NOT fought.
  tabs = tabs.map((t) => (t.id === "tab_file_1" ? { ...t, paneId: "pane_exp" } : t));
  listener?.({ type: "changed" });
  assert.deepEqual(ops, []);

  dispose();
});

test("sanitizeMatterSummary 过滤所有机械占位词并保留真实业务进展与完成结论", () => {
  for (const boilerplate of [
    "",
    "   ",
    null,
    undefined,
    "事项已标记完成",
    "事项会话已归档",
    "事项已归档",
    "事项主会话正在推进中",
    "主会话已完成当前轮次，等待你验收或下发下一步",
    "事项持续推进中",
    "子任务推进中…",
    "子智能体已完成当前任务。",
  ]) {
    assert.equal(sanitizeMatterSummary(boilerplate), null);
  }

  assert.equal(
    sanitizeMatterSummary("6/6 项 E2E 验收通过，console/page error 均为 0"),
    "6/6 项 E2E 验收通过，console/page error 均为 0",
  );
  assert.equal(sanitizeMatterSummary("运行 pnpm test"), "运行 pnpm test");
});

test("matterOrchestrationSettings.migrate 保留显式设置的 enableOrchestration: false", () => {
  assert.equal(typeof matterOrchestrationSettings.migrate, "function");
  const migratedFalse = matterOrchestrationSettings.migrate({
    enableOrchestration: false,
    maxL2Concurrency: 4,
  });
  assert.equal(migratedFalse.enableOrchestration, false);
  assert.equal(migratedFalse.maxL2Concurrency, 4);

  const migratedEmpty = matterOrchestrationSettings.migrate({});
  assert.equal(migratedEmpty.enableOrchestration, true);
});

test("shouldSuppressCompletionCard 拦截 L1 等 L2/后台/审批时的假完成卡，并在最终收官或失败时放行", () => {
  // Running L2 child (direct parent) -> suppress premature green card
  assert.equal(
    shouldSuppressCompletionCard({
      agentId: "lead_1",
      outcomeKind: "completed",
      workspaceAgents: [
        { id: "lead_1", status: "idle", labels: {} },
        {
          id: "worker_1",
          status: "running",
          labels: { "paseo.parent-agent-id": "lead_1" },
        },
      ],
    }),
    true,
  );

  // Running L2 child linked via matter.parent_lead_id -> suppress
  assert.equal(
    shouldSuppressCompletionCard({
      agentId: "lead_1",
      outcomeKind: "completed",
      workspaceAgents: [
        { id: "lead_1", status: "idle", labels: {} },
        {
          id: "worker_2",
          status: "initializing",
          labels: { "matter.parent_lead_id": "lead_1" },
        },
      ],
    }),
    true,
  );

  // All L2 descendants idle -> allow final completion card
  assert.equal(
    shouldSuppressCompletionCard({
      agentId: "lead_1",
      outcomeKind: "completed",
      workspaceAgents: [
        { id: "lead_1", status: "idle", labels: {} },
        {
          id: "worker_1",
          status: "idle",
          labels: { "paseo.parent-agent-id": "lead_1" },
        },
      ],
    }),
    false,
  );

  // Background work or needsUser -> suppress
  assert.equal(
    shouldSuppressCompletionCard({
      agentId: "lead_1",
      outcomeKind: "completed",
      backgroundWorkCount: 1,
    }),
    true,
  );
  assert.equal(
    shouldSuppressCompletionCard({
      agentId: "lead_1",
      outcomeKind: "completed",
      needsUser: true,
    }),
    true,
  );

  // Failed turns are never suppressed
  assert.equal(
    shouldSuppressCompletionCard({
      agentId: "lead_1",
      outcomeKind: "failed",
      backgroundWorkCount: 2,
    }),
    false,
  );
});

test("formatMatterPillPresentation 移动端 compact 模式输出紧凑短态以防挤出旁聊与 AI 审阅", () => {
  assert.equal(
    formatChinesePill(null, null, { compact: true }).label,
    "看板",
  );
  assert.equal(
    formatChinesePill(
      null,
      { permission: 0, error: 0, running: 2, unread: 0, total: 2 },
      { compact: true },
    ).label,
    "看板 · 2",
  );
  assert.equal(
    formatChinesePill(
      makeSnapshot([makeCard({ status: "waiting_user" })]),
      null,
      { compact: true },
    ).label,
    "看板 · 1 待审批",
  );
  assert.equal(
    formatChinesePill(
      makeSnapshot([makeCard({ status: "error" })]),
      null,
      { compact: true },
    ).label,
    "看板 · 1 出错",
  );
});

test("extractCompletionConclusion 清洗行内反引号、链接与末尾孤立冒号", () => {
  const res = extractCompletionConclusion([
    {
      item: {
        type: "assistant_message",
        text: "已启动对 `paseo-companion` (v0.8.3) 的 **并行深度 Review**，拆分为 3 个子任务：",
      },
    },
  ]);
  assert.equal(
    res?.headline,
    "已启动对 paseo-companion (v0.8.3) 的 并行深度 Review，拆分为 3 个子任务",
  );
});

test("selectCurrentBatchChildIds 在同批仍有运行节点时原地保留已完成兄弟，全部结束后平滑退场", () => {
  const base = 1_760_000_000_000;
  const oldHistorical = {
    id: "old_1",
    isActive: false,
    archived: false,
    createdAtMs: base - 3_600_000,
    updatedAtMs: base - 3_500_000,
  };
  const s1Done = {
    id: "b1",
    isActive: false,
    archived: false,
    createdAtMs: base + 1000,
    updatedAtMs: base + 35_000,
  };
  const s2Done = {
    id: "b2",
    isActive: false,
    archived: false,
    createdAtMs: base + 2000,
    updatedAtMs: base + 60_000,
  };
  const s3Running = {
    id: "b3",
    isActive: true,
    archived: false,
    createdAtMs: base + 3000,
    updatedAtMs: base + 90_000,
  };

  // Even without in-memory trackedIds (e.g. after reopen/refresh), dispatch window keeps b1 & b2 in place while excluding old_1.
  const mid = selectCurrentBatchChildIds({
    candidates: [oldHistorical, s3Running, s1Done, s2Done],
    trackedIds: new Set(),
  });
  assert.deepEqual(mid.orderedIds, ["b1", "b2", "b3"]);
  assert.deepEqual(mid.activeIds, ["b3"]);
  assert.equal(mid.doneCount, 2);
  assert.equal(mid.totalCount, 3);

  // Once b3 also finishes, live footer tree yields cleanly to the single timeline batch card.
  const end = selectCurrentBatchChildIds({
    candidates: [oldHistorical, { ...s3Running, isActive: false }, s1Done, s2Done],
    trackedIds: new Set(["b1", "b2", "b3"]),
  });
  assert.deepEqual(end.orderedIds, []);
  assert.equal(end.totalCount, 0);
});

test("hasActiveSiblingSubagents 仅在同父存在活跃兄弟时阻止发散装卡，全部完成后放行合并卡", () => {
  assert.equal(
    hasActiveSiblingSubagents({
      parentAgentId: "root_1",
      finishedAgentId: "child_1",
      workspaceAgents: [
        { id: "child_1", status: "idle", labels: { "paseo.parent-agent-id": "root_1" } },
        { id: "child_2", status: "running", labels: { "paseo.parent-agent-id": "root_1" } },
      ],
    }),
    true,
  );

  // Side chats and closed/idle siblings do not block final batch emission
  assert.equal(
    hasActiveSiblingSubagents({
      parentAgentId: "root_1",
      finishedAgentId: "child_2",
      workspaceAgents: [
        { id: "child_1", status: "idle", labels: { "paseo.parent-agent-id": "root_1" } },
        { id: "child_2", status: "idle", labels: { "paseo.parent-agent-id": "root_1" } },
        {
          id: "aside_1",
          status: "running",
          labels: { "paseo.parent-agent-id": "root_1" },
          metadata: { "paseo-companion.source-agent": "root_1" },
        },
      ],
    }),
    false,
  );
});

test("sanitizeMatterSummary 自动缩写超长本机绝对路径并保留 URL 与相对路径", () => {
  assert.equal(
    sanitizeMatterSummary("已完成 /Users/bytedance/Desktop/home-repo/work/paseo-companion 的第三组修复"),
    "已完成 …/work/paseo-companion 的第三组修复",
  );
  assert.equal(
    sanitizeMatterSummary("检查 /Users/bytedance/Desktop/home-repo/work/paseo-companion/client/matter/board-panel.tsx。"),
    "检查 …/matter/board-panel.tsx。",
  );
  assert.equal(
    sanitizeMatterSummary("查看 https://github.com/lingtong752/paseo-prism 与 client/matter/board-panel.tsx"),
    "查看 https://github.com/lingtong752/paseo-prism 与 client/matter/board-panel.tsx",
  );
});
