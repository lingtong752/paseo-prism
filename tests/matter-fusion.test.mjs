import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompletionBatches } from "../server/matter/completion-batches.ts";
import { MatterBoardStore, matterBoardDataDir } from "../server/matter/store.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { archiveMatterWithPaseo, unarchiveMatterWithPaseo } from "../server/matter/archive-linkage.ts";
import {
  buildOrchestrationGuidance, createMatterAgentTools, resolveMatterSpawnConfig, sendMessageWithQueueFallback,
} from "../server/matter/tools.ts";
import * as contracts from "../shared/matter-contracts.ts";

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
  openMatterAgentFromClient,
  openMatterAgentInMainPane,
} from "../client/matter/open-agent.ts";
import {
  RunningActivityProbe,
  extractCompletionConclusion,
  extractLiveActivityFromEntries,
} from "../server/matter/activity-probe.ts";
import {
  buildWorkspaceBoardSnapshot,
  hasActiveSiblingSubagents,
  isCompanionHelperAgent,
  shouldSuppressCompletionCard,
} from "../server/matter/board-engine.ts";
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

test("formatMatterPillPresentation 严格按 待审批 > 待决策 > 出错 > 运行中 > 待验收 > 新回复 > 空闲 输出「任务看板」胶囊态", () => {
  assert.equal(formatChinesePill(null).label, "任务看板");
  assert.equal(formatChinesePill(makeSnapshot([makeCard()])).label, "任务看板 · 1");
  assert.equal(
    formatChinesePill(makeSnapshot([makeCard({ status: "review" })])).tone,
    "unread",
  );
  assert.equal(
    formatChinesePill(makeSnapshot([makeCard({ status: "review" })])).label,
    "任务看板 · 1 待验收",
  );
  assert.equal(
    formatChinesePill(makeSnapshot([makeCard({ status: "done", hasUnread: true })])).label,
    "任务看板 · 1 新回复",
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
        makeCard({ agentId: "a3", status: "waiting_user", attentions: [{ source: "reported" }] }),
      ]),
    ).label,
    "任务看板 · 1 待决策",
  );
  assert.equal(
    formatChinesePill(
      makeSnapshot([
        makeCard({ status: "working" }),
        makeCard({ agentId: "a2", status: "error" }),
        makeCard({ agentId: "a3", status: "waiting_user", attentions: [{ source: "reported" }] }),
        makeCard({ agentId: "a4", status: "waiting_user", attentions: [{ source: "permission" }] }),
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

test("isCompanionHelperAgent 严格过滤旁聊与历史后台审阅会话，放行普通及 L1/L2 子智能体", () => {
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

test("mapMatterCardToLiveStatus、formatMatterProgress、formatElapsed 与默认开启二级编排开关", () => {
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
  assert.ok(guidance?.includes("matter_spawn_agent"));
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

test("openMatterAgentInMainPane 在 hideExplorer=true（移动端 compact）时打开/移回主区域后收起 Explorer 覆盖层", () => {
  const openCalls = [];
  const compactLayout = {
    get: () => ({
      panes: [
        { id: "pane_main", kind: "main", tabIds: ["tab_root"], activeTabId: "tab_root" },
      ],
      tabs: [
        { id: "tab_root", paneId: "pane_main", panelId: "paseo/agent", params: { agentId: "root" } },
      ],
      explorer: { visible: true },
    }),
    open: (target, options) => openCalls.push(["open", target, options]),
    move: (tabId, placement) => openCalls.push(["move", tabId, placement]),
    focus: (tabId) => openCalls.push(["focus", tabId]),
    explorer: {
      show: () => openCalls.push(["explorer.show"]),
      hide: () => openCalls.push(["explorer.hide"]),
      toggle: () => openCalls.push(["explorer.toggle"]),
    },
  };

  openMatterAgentInMainPane(compactLayout, "child_1");
  assert.deepEqual(openCalls, [
    [
      "open",
      { panelId: "paseo/agent", params: { agentId: "child_1" } },
      { placement: { type: "focused" }, intent: "reveal" },
    ],
  ]);

  openCalls.length = 0;
  openMatterAgentInMainPane(compactLayout, "child_1", { hideExplorer: true });
  assert.deepEqual(openCalls, [
    [
      "open",
      { panelId: "paseo/agent", params: { agentId: "child_1" } },
      { placement: { type: "focused" }, intent: "reveal" },
    ],
    ["explorer.hide"],
  ]);

  const moveCalls = [];
  const compactExplorerLayout = {
    get: () => ({
      panes: [
        { id: "pane_main", kind: "main", tabIds: ["tab_root"], activeTabId: "tab_root" },
        { id: "pane_exp", kind: "explorer", tabIds: ["tab_old"], activeTabId: "tab_old" },
      ],
      tabs: [
        { id: "tab_old", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "child_2" } },
      ],
      explorer: { visible: true },
    }),
    open: (...args) => moveCalls.push(["open", ...args]),
    move: (tabId, placement) => moveCalls.push(["move", tabId, placement]),
    focus: (tabId) => moveCalls.push(["focus", tabId]),
    explorer: {
      show: () => moveCalls.push(["explorer.show"]),
      hide: () => moveCalls.push(["explorer.hide"]),
      toggle: () => moveCalls.push(["explorer.toggle"]),
    },
  };

  openMatterAgentInMainPane(compactExplorerLayout, "child_2", { hideExplorer: true });
  assert.deepEqual(moveCalls, [
    ["move", "tab_old", { type: "focused" }],
    ["focus", "tab_old"],
    ["explorer.hide"],
  ]);

  // Explorer 隐藏时 panes 不含 kind="explorer"，仍应通过 !mainPaneIds.has(tab.paneId) 识别并移回主区域
  const hiddenMoveCalls = [];
  const hiddenExplorerLayout = {
    get: () => ({
      panes: [
        { id: "pane_main", kind: "main", tabIds: ["tab_root"], activeTabId: "tab_root" },
      ],
      tabs: [
        { id: "tab_hidden", paneId: "pane_exp_hidden", panelId: "paseo/agent", params: { agentId: "child_3" } },
      ],
      explorer: { visible: false },
    }),
    open: (...args) => hiddenMoveCalls.push(["open", ...args]),
    move: (tabId, placement) => hiddenMoveCalls.push(["move", tabId, placement]),
    focus: (tabId) => hiddenMoveCalls.push(["focus", tabId]),
    explorer: { hide: () => hiddenMoveCalls.push(["explorer.hide"]) },
  };
  openMatterAgentInMainPane(hiddenExplorerLayout, "child_3", { hideExplorer: true });
  assert.deepEqual(hiddenMoveCalls, [
    ["move", "tab_hidden", { type: "focused" }],
    ["focus", "tab_hidden"],
    ["explorer.hide"],
  ]);

  const focused = [];
  const crossResult = openMatterAgentFromClient(
    {
      workspaceLayout: () => {
        throw new Error("unhydrated");
      },
      composers: ({ agentId }) => [{ focus: async () => focused.push(agentId) }],
    },
    { targetAgentId: "child_remote", targetWorkspaceId: "ws_other", currentWorkspaceId: "ws_here" },
  );
  assert.deepEqual(crossResult, { ok: true, fallbackUsed: true });
  assert.deepEqual(focused, ["child_remote"]);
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

test("formatMatterPillPresentation 移动端 compact 模式输出紧凑短态以防挤出旁聊", () => {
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
      makeSnapshot([makeCard({ status: "waiting_user", attentions: [{ source: "permission" }] })]),
      null,
      { compact: true },
    ).label,
    "看板 · 1 待审批",
  );
  assert.equal(
    formatChinesePill(
      makeSnapshot([makeCard({ status: "waiting_user", attentions: [{ source: "reported" }] })]),
      null,
      { compact: true },
    ).label,
    "看板 · 1 待决策",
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

test("完成卡只保留本轮纯文本结论，过滤标题、表格和代码，旧 excerpt 也不再携带长回复", () => {
  const result = text => extractCompletionConclusion([{item:{type:"assistant_message",text}}]);
  const input = ["## C｜项目树", "**1. 设计立场**", "每个事项是一棵独立的小树。", "",
    "**2. 首屏**","| 时间 | 内容 |","|---|---|","|44px|标题|",
    "```js", "这里是代码", "```"].join("\n");
  const first = result(input);
  assert.equal(first.headline,"每个事项是一棵独立的小树。");
  assert.equal(first.excerpt,first.headline);
  assert.equal(result(input+"\n**总结**\n验证 `8` 项，均已通过。").headline,"总结: 验证 8 项，均已通过。");
  assert.equal(result(input+"\n**Summary:** All checks passed.").headline,"Summary: All checks passed.");
  assert.equal(result("~~~\nnot an answer\n~~~\n| A | B |"),null);
  assert.equal(Array.from(result("✨".repeat(300)).headline).length,120);
  assert.equal(result("x".repeat(200)).excerpt.includes("\n"),false);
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
    sanitizeMatterSummary("已完成 /Users/example/Desktop/demo/work/paseo-companion 的第三组修复"),
    "已完成 …/work/paseo-companion 的第三组修复",
  );
  assert.equal(
    sanitizeMatterSummary("检查 /Users/example/Desktop/demo/work/paseo-companion/client/matter/board-panel.tsx。"),
    "检查 …/matter/board-panel.tsx。",
  );
  assert.equal(
    sanitizeMatterSummary("查看 https://github.com/lingtong752/paseo-prism 与 client/matter/board-panel.tsx"),
    "查看 https://github.com/lingtong752/paseo-prism 与 client/matter/board-panel.tsx",
  );
});

test("buildWorkspaceBoardSnapshot 在单主会话无子代理时保持看板静默，派出子代理/并行会话/显式上报后自动上板", () => {
  const makeStubStore = (mattersById = {}, prefs = {}) => ({
    getWorkspacePrefs: () => ({
      viewMode: "auto",
      selectedRootAgentId: null,
      hideDone: false,
      sortMode: "default",
      manualOrder: [],
      ...prefs,
    }),
    getMatter: (id) => mattersById[id],
    getRuntime: () => undefined,
    syncObservedCardStatus: (_id, _ws, _status, initialChangedAt, fallbackCompletedAt) => ({
      statusChangedAt: initialChangedAt,
      completedAt: fallbackCompletedAt,
    }),
  });

  const mainRunning = {
    id: "main-1",
    workspaceId: "wks_solo",
    title: "单主会话任务",
    status: "running",
    createdAt: "2026-12-23T13:40:00.000Z",
    updatedAt: "2026-12-23T13:43:00.000Z",
    labels: {},
    metadata: {},
  };

  // 1) Standalone single running main session with 0 subagents & no explicit matter_update -> stays calm!
  const soloSnap = buildWorkspaceBoardSnapshot({
    workspaceId: "wks_solo",
    agents: [mainRunning],
    store: makeStubStore(),
    focusedAgentId: "main-1",
  });
  assert.equal(soloSnap.effectiveRootAgentId, "main-1");
  assert.equal(soloSnap.matters.length, 0);
  assert.deepEqual(formatChinesePill(soloSnap, null, { compact: true }), {
    label: "看板",
    tone: "idle",
    attentionCount: 0,
    workingCount: 0,
    totalActive: 0,
  });

  // 2) Spawning 1 visible subagent immediately puts that subagent on the board
  const child1 = {
    id: "sub-1",
    workspaceId: "wks_solo",
    title: "子任务 1",
    status: "running",
    createdAt: "2026-12-23T13:44:00.000Z",
    updatedAt: "2026-12-23T13:44:05.000Z",
    labels: { "paseo.parent-agent-id": "main-1" },
    metadata: {},
  };
  const withSubSnap = buildWorkspaceBoardSnapshot({
    workspaceId: "wks_solo",
    agents: [mainRunning, child1],
    store: makeStubStore(),
    focusedAgentId: "main-1",
  });
  assert.equal(withSubSnap.effectiveRootAgentId, "main-1");
  assert.equal(withSubSnap.matters.length, 1);
  assert.equal(withSubSnap.matters[0].agentId, "sub-1");
  assert.equal(formatChinesePill(withSubSnap, null, { compact: true }).tone, "running");

  // 3) Two parallel top-level sessions still surface on board in auto fallback
  const peerMain = {
    ...mainRunning,
    id: "main-2",
    title: "第二个平行主会话",
  };
  const parallelSnap = buildWorkspaceBoardSnapshot({
    workspaceId: "wks_solo",
    agents: [mainRunning, peerMain],
    store: makeStubStore(),
    focusedAgentId: "main-1",
  });
  assert.equal(parallelSnap.effectiveRootAgentId, null);
  assert.equal(parallelSnap.matters.length, 2);

  // 4) Single main session that explicitly called matter_update still surfaces on board (including status-only reports)
  const reportedSnap = buildWorkspaceBoardSnapshot({
    workspaceId: "wks_solo",
    agents: [mainRunning],
    store: makeStubStore({
      "main-1": {
        agentId: "main-1",
        workspaceId: "wks_solo",
        stage: "实机验收",
        summary: "已通过 5 项闭环测试",
      },
    }),
    focusedAgentId: "main-1",
  });
  assert.equal(reportedSnap.matters.length, 1);
  assert.equal(reportedSnap.matters[0].agentId, "main-1");

  const statusOnlyReportedSnap = buildWorkspaceBoardSnapshot({
    workspaceId: "wks_solo",
    agents: [mainRunning],
    store: makeStubStore({
      "main-1": {
        agentId: "main-1",
        workspaceId: "wks_solo",
        reportedStatus: "working",
      },
    }),
    focusedAgentId: "main-1",
  });
  assert.equal(statusOnlyReportedSnap.matters.length, 1);
  assert.equal(statusOnlyReportedSnap.matters[0].agentId, "main-1");

  // 5) Sole active session + archived historical top-level matter keeps archived item restorable while pill stays calm
  const archivedOld = {
    ...mainRunning,
    id: "old-archived",
    title: "已归档旧事项",
    status: "idle",
    archivedAt: "2026-12-22T12:00:00.000Z",
  };
  const withArchivedSnap = buildWorkspaceBoardSnapshot({
    workspaceId: "wks_solo",
    agents: [mainRunning, archivedOld],
    store: makeStubStore(),
    focusedAgentId: "main-1",
  });
  assert.equal(withArchivedSnap.effectiveRootAgentId, "main-1");
  assert.equal(
    withArchivedSnap.rootCandidates.find((c) => c.agentId === "main-1")?.isAutoDefault,
    true,
  );
  assert.equal(withArchivedSnap.matters.length, 1);
  assert.equal(withArchivedSnap.matters[0].agentId, "old-archived");
  assert.equal(withArchivedSnap.matters[0].archived, true);
  assert.equal(formatChinesePill(withArchivedSnap, null, { compact: true }).tone, "idle");

  // 6) Closed unarchived or legacy board-archived/hidden top-level peers do not break single-session silence
  const closedOld = {
    ...mainRunning,
    id: "old-closed",
    title: "已关闭旧会话",
    status: "closed",
  };
  const boardArchivedOld = {
    ...mainRunning,
    id: "old-board-archived",
    title: "旧版看板归档会话",
    status: "idle",
    createdAt: "2026-12-22T09:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
  };
  const hiddenOld = {
    ...mainRunning,
    id: "old-hidden",
    title: "已隐藏旧会话",
    status: "idle",
    createdAt: "2026-12-22T08:00:00.000Z",
    updatedAt: "2026-12-22T08:30:00.000Z",
  };
  const withInactivePeersSnap = buildWorkspaceBoardSnapshot({
    workspaceId: "wks_solo",
    agents: [mainRunning, closedOld, boardArchivedOld, hiddenOld],
    store: makeStubStore({
      "old-board-archived": {
        agentId: "old-board-archived",
        workspaceId: "wks_solo",
        archived: true,
        archivedAt: "2026-12-22T12:00:00.000Z",
      },
      "old-hidden": {
        agentId: "old-hidden",
        workspaceId: "wks_solo",
        hidden: true,
      },
    }),
    focusedAgentId: "main-1",
  });
  assert.equal(withInactivePeersSnap.effectiveRootAgentId, "main-1");
  assert.deepEqual(
    withInactivePeersSnap.matters.map((m) => m.agentId),
    ["old-board-archived"],
  );
  assert.equal(formatChinesePill(withInactivePeersSnap, null, { compact: true }).tone, "idle");
});

const agent = (id, fields = {}) => ({
  id, workspaceId: "w", provider: "test", title: id, labels: {}, metadata: {},
  status: "idle", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-05T00:00:00Z",
  ...fields,
});
const child = (id, fields = {}) => agent(id, { parentAgentId: "parent", ...fields });
const memoryStore = () => new MatterBoardStore({ persist: false });
function host(agents, overrides = {}) {
  return { agents: {
    list: async () => ({ entries: agents.map(agent => ({ agent })), pageInfo: { hasMore: false } }),
    ref: id => ({
      refresh: async () => ({ agent: agents.find(a => a.id === id) }),
      ...overrides,
    }),
  } };
}

function fixture(t, agents, overrides = {}, settings = {}, registerOptions = {}) {
  const store = memoryStore();
  const paseo = host(agents, overrides);
  const hooks = new Map(), handlers = new Map();
  const state = { status: "ready", values: { enableOrchestration: true } };
  let emit;
  const dispose = registerMatterBoardServer({
    handle(contract, handler) { handlers.set(contract.name, handler); },
    addHook(name, handler) {
      hooks.set(name, [...hooks.get(name) ?? [], handler]);
      return () => {};
    },
    registerSettings: () => ({
      read: settings.read ?? (async () => state),
      subscribe(cb) { emit = cb; return () => {}; },
    }),
  }, store, registerOptions);
  t.after(dispose);
  return {
    emit, store, paseo, dispose,
    rpc: (contract, input, ctx = {}) => handlers.get(contract.name)({ workspaceId: "w", ...input }, { paseo, ...ctx }),
    hook: (name, payload) => Promise.all(hooks.get("agent." + name).map(fn => fn(payload, { paseo }))),
  };
}

const spawnMode = (id, fields = {}) => ({ id, label: id, ...fields });
const autoMode = spawnMode("auto", { isUnattended: false });
const fullMode = spawnMode("full-access", { isUnattended: true });
const spawnTask = { title: "  实现  ", prompt: "检查并验证" };

function spawnFixture(fields = {}, settings = {}) {
  const caller = agent("caller", {
    cwd: "/caller", provider: "source", model: "live", thinkingOptionId: "high",
    currentModeId: "auto", availableModes: [autoMode, fullMode], ...fields,
  });
  const agents = [caller];
  const paseo = host(agents);
  const creations = [], checked = [];
  const workspace = {
    refresh: async id => ({ id, workspaceDirectory: "/" + id }),
    create: async (id, request) => {
      creations.push({ id, ...request });
      return { id: "child-" + creations.length };
    },
  };
  paseo.workspaces = { ref: id => ({
    refresh: () => { checked.push(id); return workspace.refresh(id); },
    agents: { create: request => workspace.create(id, request) },
  }) };
  paseo.providers = {
    listModes: async provider => ({ provider, modes: [autoMode] }),
    listModels: async provider => ({ provider, models: [{ id: "target-model", provider, isDefault: true }] }),
  };
  const store = memoryStore();
  store.upsertAgentSessionMeta(caller.id, { modeId: "auto", workspaceId: "stale", model: "old" });
  const tool = createMatterAgentTools({
    store, notifyWorkspaceChanged() {}, getOrchestrationSettings: () => settings,
  }).find(tool => tool.name === "matter_spawn_agent");
  const context = { agent: agent(caller.id, { workspaceId: "stale", currentModeId: "auto" }), paseo };
  const run = (input = {}) => tool.execute({ ...spawnTask, ...input }, context);
  return { caller, agents, paseo, workspace, creations, checked, tool, run };
}

test("matter_spawn_agent 校验输入，用实时 full-access 覆盖旧 auto，强制父关系和 lead 标签", async () => {
  const { creations, checked, tool, run } = spawnFixture({ currentModeId: "full-access" });
  for (const invalid of [
    { title: " " }, { title: "x".repeat(61) }, { prompt: "\n " }, { role: "root" },
    { workspaceId: " " }, { labels: { key: true } },
  ]) {
    assert.equal(tool.input.safeParse({ ...spawnTask, ...invalid }).success, false);
    assert.equal((await run(invalid)).structuredContent.code, "invalid_input");
  }
  assert.equal(tool.input.parse({ ...spawnTask, title: " " + "x".repeat(60) }).title.length, 60);
  const result = await run({ labels: {
    team: "test", "matter.role": "worker", "matter.root_agent_id": "other",
    "matter.parent_lead_id": "other", "paseo.parent-agent-id": "other",
  } });
  assert.deepEqual(checked, []);
  assert.deepEqual(creations, [{
    id: "w", parent: "caller", background: false, title: "实现", prompt: spawnTask.prompt,
    labels: { team: "test", "matter.role": "lead", "matter.root_agent_id": "caller" },
    config: { provider: "source/live", modeId: "full-access", thinkingOptionId: "high" },
  }]);
  assert.deepEqual(result.structuredContent, {
    agentId: "child-1", role: "lead", workspaceId: "w", provider: "source", model: "live",
    modeId: "full-access", thinkingOptionId: "high", modeSource: "inherited",
  });
  assert.match(result.text, /child-1.*full-access/);
});

test("matter_spawn_agent 按实时角色选 L2，显式参数优先于 custom，inherit 忽略残留配置", async () => {
  const settings = {
    l1: { strategy: "custom", model: "lead" },
    l2: { strategy: "custom", provider: "source", model: "custom", modeId: "full-access",
      thinkingOptionId: "medium", features: { fast: false } },
  };
  const { run, creations } = spawnFixture({
    labels: { "matter.role": "lead" }, options: { fast: true, other: "preserved" },
  }, settings);
  assert.equal((await run({ labels: {
    "matter.role": "lead", "matter.root_agent_id": "fake", "matter.parent_lead_id": "fake",
  } })).structuredContent.modeSource, "config");
  assert.deepEqual(creations[0].labels, { "matter.role": "worker", "matter.parent_lead_id": "caller" });
  assert.deepEqual(creations[0].config, {
    provider: "source/custom", modeId: "full-access", thinkingOptionId: "medium",
    options: { fast: true, other: "preserved" },
  });
  const result = await run({ provider: "target", model: "family/new", modeId: "auto", thinkingOptionId: "low" });
  assert.equal(result.structuredContent.modeSource, "explicit");
  assert.deepEqual(creations[1].config, {
    provider: "target/family/new", modeId: "auto", thinkingOptionId: "low",
  });
  settings.l2.strategy = "inherit";
  assert.equal((await run()).structuredContent.modeSource, "inherited");
  assert.equal(creations[2].config.provider, "source/live");
  assert.equal(creations[2].config.modeId, "auto");
  assert.equal(creations[2].config.thinkingOptionId, "high");
  const blockedLeadFromLead = await run({ role: "lead" });
  assert.equal(blockedLeadFromLead.isError, true);
  assert.equal(blockedLeadFromLead.structuredContent.code, "lead_spawn_lead_forbidden");
  const rootFixture = spawnFixture({}, settings);
  assert.equal((await rootFixture.run({ role: "lead" })).structuredContent.model, "lead");
});

test("matter_spawn_agent 跨 provider 同名继承，custom 切换后只取目标默认模型", async () => {
  const settings = { l1: { strategy: "custom", provider: "target" } };
  const { caller, paseo, run, creations } = spawnFixture({}, settings);
  const resolved = resolveMatterSpawnConfig({
    caller, input: spawnTask, settings: normalizeOrchestrationSettings(settings), targetModes: [autoMode],
  });
  assert.equal(resolved.model, null);
  assert.equal(resolved.modeSource, "inherited");
  assert.equal(resolved.modeId, "auto");
  const calls = [];
  paseo.providers.listModes = async (provider, { cwd }) => {
    calls.push([provider, cwd]);
    return { provider, modes: [autoMode] };
  };
  const result = await run({ workspaceId: "destination" });
  assert.deepEqual(calls, [["target", "/destination"]]);
  assert.equal(result.structuredContent.model, "target-model");
  assert.equal(creations[0].config.provider, "target/target-model");
  assert.equal(creations[0].config.modeId, "auto");
  paseo.providers.listModels = async provider => ({ provider, models: [{ provider, id: "guess" }] });
  assert.equal((await run()).structuredContent.code, "model_required");
  assert.equal(creations.length, 1);
});

test("matter_spawn_agent 缺少源模式说明时只允许无提权的同名继承", async () => {
  const { caller, run, paseo, creations } = spawnFixture({ currentModeId: "full-access", availableModes: [] });
  const dispatch = mode => {
    paseo.providers.listModes = async provider => ({ provider, modes: [mode] });
    return run({ provider: "target", model: "next" });
  };
  assert.equal((await dispatch(fullMode)).structuredContent.modeSource, "unmapped");
  assert.equal("modeId" in creations[0].config, false);
  assert.equal((await dispatch(spawnMode("bypass", { isUnattended: true }))).structuredContent.modeSource, "unmapped");
  caller.currentModeId = "auto";
  assert.equal((await dispatch(spawnMode("auto", { isUnattended: true }))).structuredContent.modeSource, "unmapped");
  assert.ok(creations.slice(1).every(({ config }) => !("modeId" in config)));
});

test("resolveMatterSpawnConfig 只映射唯一同档模式，拒绝越权、无元数据、同名升权及歧义", () => {
  const resolve = (current, targetModes) => resolveMatterSpawnConfig({
    caller: agent("source", { currentModeId: current.id, availableModes: [current] }),
    input: { ...spawnTask, provider: "target", model: "model" },
    settings: normalizeOrchestrationSettings({}), targetModes,
  });
  const moderate = id => spawnMode(id, { permissionTier: "moderate" });
  const safe = spawnMode("ask", { permissionTier: "safe" });
  const dangerous = spawnMode("bypass", { permissionTier: "dangerous" });
  for (const [current, targetModes, id] of [
    [moderate("auto"), [safe, moderate("edit"), dangerous], "edit"],
    [spawnMode("ask", { permissionTier: "safe", isUnattended: false }),
      [spawnMode("confirm", { permissionTier: "safe", isUnattended: false })], "confirm"],
  ]) {
    const resolved = resolve(current, targetModes);
    assert.equal(resolved.modeSource, "mapped");
    assert.equal(resolved.modeId, id);
  }
  for (const [current, targetModes] of [
    [spawnMode("plan", { isUnattended: false }), [spawnMode("write", { isUnattended: false })]],
    [spawnMode("plan", { permissionTier: "planning" }), [moderate("plan")]],
    [autoMode, [moderate("auto")]],
    [autoMode, [autoMode, fullMode, autoMode]],
    [autoMode, [fullMode, spawnMode("ask", { isUnattended: false })]],
    [fullMode, [spawnMode("unattended", { isUnattended: true })]],
    [moderate("auto"), [dangerous]], [autoMode, [fullMode]], [autoMode, [spawnMode("auto", { isUnattended: true })]],
    [spawnMode("auto", { isUnattended: true }), [fullMode]],
    [autoMode, [spawnMode("bypass", { colorTier: "dangerous", isUnattended: false })]],
    [autoMode, [spawnMode("full-access", { isUnattended: false })]],
    [moderate("auto"), [moderate("a"), moderate("b")]], [safe, [moderate("edit")]],
    [spawnMode("auto"), [spawnMode("edit")]], [spawnMode("auto", { colorTier: "safe" }), [safe]],
    [moderate("auto"), [spawnMode("edit", { permissionTier: "moderate", isUnattended: true })]],
    [autoMode, []],
  ]) {
    const resolved = resolve(current, targetModes);
    assert.equal(resolved.modeSource, "unmapped");
    assert.equal(resolved.modeId, null);
    assert.match(resolved.modeWarning, /modeId/);
  }
});

test("matter_spawn_agent 未映射时省略 modeId 并告警，已知不支持的显式或配置模式拒建", async () => {
  const settings = { l1: { strategy: "custom", provider: "target", model: "m" } };
  const { caller, paseo, run, creations } = spawnFixture({}, settings);
  paseo.providers.listModes = async provider => ({ provider, modes: [fullMode] });
  for (const overrides of [{ modeId: "auto" }, {}]) {
    settings.l1.modeId = overrides.modeId ? null : "not-valid";
    const result = await run(overrides);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "invalid_mode");
    assert.deepEqual(result.structuredContent.availableModes, ["full-access"]);
    assert.match(result.text, /full-access/);
  }
  assert.equal(creations.length, 0);
  settings.l1.modeId = null;
  for (const listModes of [
    paseo.providers.listModes, async () => { throw new Error("unavailable"); },
    async provider => ({ provider, error: "unavailable", modes: [autoMode] }),
  ]) {
    paseo.providers.listModes = listModes;
    const result = await run();
    assert.equal(result.structuredContent.modeSource, "unmapped");
    assert.equal(result.structuredContent.modeId, null);
    assert.ok(result.text.includes(result.structuredContent.modeWarning));
    assert.ok(!("modeId" in creations.at(-1).config));
  }
  caller.currentModeId = null;
  caller.runtimeInfo = { modeId: "auto" };
  assert.equal((await run({ provider: "source" })).structuredContent.modeSource, "unmapped");
  assert.ok(!("modeId" in creations.at(-1).config));
});

test("matter_spawn_agent 刷新失败、调用方失效、工作区缺失或显式目标不可用时不回退", async () => {
  const { caller, paseo, run, checked, workspace, creations } = spawnFixture({ workspaceId: undefined });
  assert.equal((await run()).structuredContent.code, "workspace_required");
  assert.equal((await run({ workspaceId: " other " })).structuredContent.workspaceId, "other");
  assert.deepEqual(checked, ["other"]);
  assert.equal(creations[0].id, "other");
  caller.workspaceId = "w";
  const denied = await run({ workspaceId: "other", modeId: "full-access" });
  assert.equal(denied.structuredContent.code, "invalid_mode");
  assert.deepEqual(denied.structuredContent.availableModes, ["auto"]);
  for (const refresh of [
    async () => null, async () => { throw new Error("unreachable"); },
    async () => ({ id: "w", workspaceDirectory: "/wrong" }), async id => ({ id, archivingAt: "now" }),
  ]) {
    workspace.refresh = refresh;
    assert.equal((await run({ workspaceId: "explicit" })).structuredContent.code, "workspace_unavailable");
  }
  for (const refresh of [
    async () => null, async () => { throw new Error("stale"); },
    ...[{ archivedAt: "then" }, { status: "closed" }, { id: "wrong" }, { background: true },
      { internal: true }, { metadata: { "paseo-companion.source-agent": "other" } },
    ].map(fields => async () => ({ agent: { ...caller, ...fields } })),
  ]) {
    paseo.agents.ref = () => ({ refresh });
    const result = await run();
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "caller_unavailable");
  }
  assert.equal(creations.length, 1);
});

test("matter_spawn_agent 跨工作区分页统计直属活跃子会话，达到上限或列表不完整时拒建", async () => {
  const { run, paseo, creations } = spawnFixture({ labels: { "matter.role": "lead" } }, { maxL2Concurrency: 3 });
  const direct = (id, fields) => agent(id, { labels: { "paseo.parent-agent-id": "caller" }, ...fields });
  const first = [
    direct("running", { status: "running" }), direct("init", { status: "initializing", workspaceId: "elsewhere" }),
    direct("archived", { status: "running", archivedAt: "past" }), direct("idle", {}),
    child("unrelated", { status: "running" }), direct("helper", { status: "running", background: true }),
  ];
  const second = [first[0], agent("working", {
    labels: { "matter.role": "worker", "matter.parent_lead_id": "caller" }, backgroundWork: { count: 1 },
  })];
  paseo.agents.list = async ({ page }) => ({
    entries: (page.cursor ? second : first).map(agent => ({ agent })),
    pageInfo: page.cursor ? { hasMore: false } : { hasMore: true, nextCursor: "p2" },
  });
  const blocked = await run({ workspaceId: "elsewhere" });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.code, "concurrency_limit");
  assert.equal(blocked.structuredContent.limit, 3);
  assert.equal(creations.length, 0);
  second[1].backgroundWork.count = 0;
  assert.equal((await run()).structuredContent.role, "worker");
  paseo.agents.list = async () => ({ entries: [], pageInfo: { hasMore: true } });
  assert.equal((await run()).structuredContent.code, "concurrency_check_failed");
  assert.equal(creations.length, 1);
  const blockedLeadFromLead = await run({ role: "lead" });
  assert.equal(blockedLeadFromLead.isError, true);
  assert.equal(blockedLeadFromLead.structuredContent.code, "lead_spawn_lead_forbidden");
  const rootFixture = spawnFixture({}, { maxL2Concurrency: 3 });
  rootFixture.paseo.agents.list = async () => ({ entries: [], pageInfo: { hasMore: true } });
  assert.equal((await rootFixture.run({ role: "lead" })).structuredContent.role, "lead");
});

test("matter_spawn_agent 同一调用方同时派发时复查余量，创建失败会释放检查", async () => {
  const { agents, workspace, run } = spawnFixture({}, { maxL2Concurrency: 1 });
  workspace.create = async () => { throw new Error("failed"); };
  assert.equal((await run({ role: "worker" })).structuredContent.code, "create_failed");
  workspace.create = async (id, { labels }) => {
    await new Promise(resolve => setImmediate(resolve));
    agents.push(agent("child", { status: "initializing", labels }));
    return { id: "child" };
  };
  const results = await Promise.all([run({ role: "worker" }), run({ role: "worker" })]);
  assert.deepEqual(results.map(r => r.structuredContent.code ?? r.structuredContent.agentId).sort(),
    ["child", "concurrency_limit"]);
});

test("matter_spawn_agent 只注入允许编排的交互会话，关闭后已挂载工具也拒绝执行", async t => {
  const { emit, hook, paseo } = fixture(t, [agent("caller")]);
  const capabilities = { tools: true, disabledTools: [], appendSystemPrompt: true };
  const open = async overrides => (await hook("open.before", { request: {
    agentId: "caller", workspaceId: "w", purpose: "interactive", capabilities, ...overrides,
  } }))[0]?.tools?.find(tool => tool.name === "matter_spawn_agent");
  emit({ status: "ready", values: { enableOrchestration: true } });
  const tool = await open({});
  assert.ok(tool);
  for (const overrides of [
    { purpose: "history" }, { background: true }, { internal: true },
    { capabilities: { ...capabilities, tools: false } },
    { capabilities: { ...capabilities, disabledTools: ["matter_spawn_agent"] } },
    ...["paseo-companion.source-agent", "conversation-companion.source-agent", "paseo-companion.review-source-agent"]
      .map(key => ({ metadata: { [key]: "main" } })),
  ]) assert.equal(await open(overrides), undefined);
  emit({ status: "ready", values: { enableOrchestration: false } });
  for (const labels of [{}, { "matter.role": "lead" }, { "matter.role": "worker" }]) {
    assert.equal(await open({ labels }), undefined);
  }
  const disabled = await tool.execute(spawnTask, { agent: agent("caller"), paseo });
  assert.equal(disabled.structuredContent.code, "orchestration_disabled");
});

test("L0 和 L1 均优先 matter_spawn_agent，精简回退说明不再内嵌冗长原生手册", () => {
  for (const role of ["normal", "lead"]) {
    const guidance = buildOrchestrationGuidance(role, { role, agentId: "self", modeId: "stale-mode" });
    assert.match(guidance, /matter_spawn_agent[\s\S]*仅不可用时按报错回退 create_agent，禁绕过拒绝或并发上限/);
    assert.doesNotMatch(guidance, /get_agent_status/);
    assert.doesNotMatch(guidance, /inspect_provider/);
    assert.doesNotMatch(guidance, /stale-mode/);
  }
});

test("工具与写 RPC 拒绝跨区、缺失、旁聊、审阅和后台目标，清除只返回确认", async t => {
  const targets = [
    agent("side", { metadata: { "paseo-companion.source-agent": "caller" } }),
    agent("review", { metadata: { "paseo-companion.review-source-agent": "caller" } }),
    agent("x", { workspaceId: "other" }), agent("bg", { background: true }),
    agent("internal", { internal: true }), agent("missing-ws", { workspaceId: null })];
  const caller = agent("caller");
  let writes = 0;
  const { store, paseo, rpc } = fixture(t, [caller, ...targets], {
    send: async () => { writes++; }, archive: async () => { writes++; },
  });
  const tools = createMatterAgentTools({ store, notifyWorkspaceChanged() {} });
  const ctx = { paseo, agent: caller };
  const update = tools.find(tool => tool.name === "matter_update");
  assert.equal(tools.find(tool => tool.name === "matter_clear_attention"), undefined);
  assert.equal(tools.find(tool => tool.name === "matter_get_config"), undefined);
  for (const agentId of [...targets.map(a => a.id), "gone"]) {
    const input = { agentId, summary: "no", message: "no", hidden: true };
    await assert.rejects(update.execute(input, ctx), /sessionMissing/);
    await assert.rejects(update.execute({ agentId, clearAttention: true }, ctx), /sessionMissing/);
    for (const contract of [contracts.boardSendMessageRpc, contracts.boardCompleteMatterRpc,
      contracts.boardUpdateMatterRpc, contracts.boardClearAttentionRpc, contracts.boardToggleMatterHiddenRpc]) {
      await assert.rejects(rpc(contract, input), /sessionMissing/);
    }
    for (const contract of [contracts.boardArchiveMatterRpc, contracts.boardUnarchiveMatterRpc]) {
      assert.equal((await rpc(contract, input)).issue, "sessionMissing");
    }
    assert.equal(store.getMatter(agentId), undefined);
  }
  assert.equal(writes, 0);
  const broken = host([], { refresh: async () => { throw new Error("offline"); } });
  await assert.rejects(update.execute({}, { ...ctx, paseo: broken }), /sessionMissing/);
  store.upsertMatter(caller.id, { summary: "private" });
  const clearRes = await update.execute({ clearAttention: true }, ctx);
  assert.equal(clearRes.isError, undefined);
  assert.equal(clearRes.structuredContent.agentId, caller.id);
  assert.equal(clearRes.structuredContent.cleared, true);
  assert.equal(clearRes.structuredContent.needsUser, false);
  assert.ok(clearRes.structuredContent.attentionAckAt);
});

const resolutions = [contracts.boardClearAttentionRpc, contracts.boardCompleteMatterRpc];

test("同轮再次上报 waiting_user 时，旧清除和完结请求均不能确认新提醒", async t => {
  for (const contract of resolutions) {
    const main = agent("main");
    const { store, rpc, paseo } = fixture(t, [main]);
    store.recordTurnBefore(main.id, "w", "turn");
    store.recordTurnAfter(main.id, "w", { kind: "completed" }, "turn");
    const report = (reportedAt, reason) => store.upsertMatter(main.id, {
      workspaceId: "w", reportedStatus: "waiting_user", needsUser: true,
      needsUserReason: reason, recommendation: reason, reportedAt,
    });
    const read = async () => contracts.boardGetRpc.output.parse(await rpc(contracts.boardGetRpc, {})).matters[0];
    const submit = async card => contract.output.parse(await rpc(contract, contract.input.parse({
      workspaceId: "w", agentId: main.id, expectedResolutionToken: card.resolutionToken,
    })));
    report("2026-01-03T00:00:00.000Z", "first");
    const first = await read();
    assert.ok(first.resolutionToken);
    const pushed = [];
    await rpc(contracts.boardSubscribeContract, {}, {
      push: async snapshot => pushed.push(contracts.boardSubscribeContract.event.parse(snapshot)),
      signal: new AbortController().signal,
    });
    assert.equal(pushed[0].matters[0].resolutionToken, first.resolutionToken);

    // Hold the last asynchronous host read open, then race a report against the old click.
    const list = paseo.agents.list;
    const pending = Promise.withResolvers(), started = Promise.withResolvers();
    paseo.agents.list = async () => {
      paseo.agents.list = list;
      started.resolve();
      return pending.promise;
    };
    const oldClick = submit(first);
    await started.promise;
    const timestamp = "2026-01-03T00:00:01.000Z";
    report(timestamp, "second");
    const second = await read();
    assert.equal(first.turnId, second.turnId);
    assert.equal(first.statusChangedAt, second.statusChangedAt);
    assert.notEqual(first.resolutionToken, second.resolutionToken);
    pending.resolve(await list());
    assert.deepEqual(await oldClick, { issue: "stale" });
    assert.deepEqual(await submit(first), { issue: "stale" });
    assert.equal(store.getMatter(main.id).attentionAckAt, null);
    assert.equal(store.getMatter(main.id).completedAt, null);
    assert.equal((await read()).attentions[0].timestamp, timestamp);
    assert.equal((await read()).needsUserReason, "second");

    // A duplicate timestamp and identical text still represent another explicit report.
    report(timestamp, "second");
    assert.deepEqual(await submit(second), { issue: "stale" });
    const current = await read();
    assert.equal(current.status, "waiting_user");
    assert.equal(current.needsUser, true);
    const result = await submit(current);
    assert.equal(result.matters[0].status, contract === contracts.boardClearAttentionRpc ? "review" : "done");
    assert.equal(result.matters[0].needsUser, false);
    assert.deepEqual(result.matters[0].attentions, []);
  }
});

test("清除同一毫秒内再次上报的提醒仍可见，只有新卡片能确认它", async t => {
  const { store, rpc } = fixture(t, [agent("main")]);
  const issue = { workspaceId: "w", reportedStatus: "waiting_user", needsUser: true };
  store.upsertMatter("main", { ...issue, reportedAt: "2026-01-01T00:00:00Z", needsUserReason: "first" });
  const read = async () => (await rpc(contracts.boardGetRpc, {})).matters[0];
  const clear = card => rpc(contracts.boardClearAttentionRpc, {
    agentId: "main", expectedResolutionToken: card.resolutionToken,
  });
  const first = await read();
  assert.equal((await clear(first)).matters[0].status, "review");
  const reportedAt = store.getMatter("main").attentionAckAt;
  assert.ok(reportedAt);
  store.upsertMatter("main", { ...issue, reportedAt, needsUserReason: "next" });
  assert.deepEqual(await clear(first), { issue: "stale" });
  const next = await read();
  assert.equal(next.attentions[0].source, "reported");
  assert.equal(next.attentions[0].summary, "next");
  assert.equal((await clear(next)).matters[0].status, "review");
});

test("写入前重新检查轮次、运行、主子审批以及无令牌旧请求", async t => {
  const main = agent("parent"), worker = child("worker");
  const { store, rpc } = fixture(t, [main, worker]);
  store.setWorkspacePrefs("w", { viewMode: "all_top_level" });
  store.upsertMatter(main.id, { workspaceId: "w", reportedStatus: "waiting_user", needsUser: true,
    reportedAt: "2026-01-04T00:00:00Z", needsUserReason: "decision" });
  const read = async () => (await rpc(contracts.boardGetRpc, {})).matters[0];
  const original = await read();
  const legacy = { agentId: main.id, workspaceId: "w" };
  const input = { ...legacy, expectedResolutionToken: original.resolutionToken };
  const reject = async args => {
    for (const contract of resolutions) {
      assert.deepEqual(await rpc(contract, contract.input.parse(args)), { issue: "stale" });
      assert.equal(store.getMatter(main.id).needsUserReason, "decision");
      assert.equal(store.getMatter(main.id).attentionAckAt, null);
    }
  };
  await reject(legacy);
  for (const target of [main, worker]) {
    target.status = "running";
    await reject(input);
    target.status = "idle";
    target.backgroundWork = { count: 1 };
    await reject(input);
    target.backgroundWork = null;
    target.pendingPermissions = [{ id: "req", name: "approve" }];
    await reject(input);
    target.pendingPermissions = [];
    store.recordPermissionBefore(target.id, "w", { id: "hook", name: "approve" });
    await reject(input);
    store.recordPermissionAfter(target.id, "w", "hook");
  }
  store.recordTurnBefore(main.id, "w", "next");
  await reject(input);
  store.recordTurnAfter(main.id, "w", { kind: "completed" }, "next");
  await reject(input);
  assert.equal((await read()).status, "waiting_user");
  store.upsertMatter(main.id, { reportedStatus: "review", needsUser: false });
  assert.equal((await rpc(contracts.boardCompleteMatterRpc, legacy)).matters[0].status, "done");
});

test("发送结果未知或运行中不重试，只有明确拒绝队列参数且空闲才允许一次降级", async () => {
  const unsupported = "Unknown option: activeTurnBehavior";
  for (const message of ["queue full", "invalid", "queue timeout", "lost receipt", "activeTurnBehavior timeout",
    "unsupported", unsupported]) {
    for (const status of ["running", "idle"]) {
      const calls = [];
      const paseo = host([agent("a", { status })], { send: async (_, options) => {
        calls.push(options);
        if (options) throw new Error(message);
      } });
      const fallback = message === unsupported && status === "idle";
      const result = await sendMessageWithQueueFallback(paseo, "a", "hello");
      assert.equal(result.ok, fallback);
      assert.deepEqual(calls, fallback ? [{ activeTurnBehavior: "queue" }, undefined] : [{ activeTurnBehavior: "queue" }]);
    }
  }
});

test("逐字段容错迁移保留开关、并发和嵌套合法配置，且宽容忽略已移除的旧 features 字段", () => {
  const settings = matterOrchestrationSettings.migrate({
    enableOrchestration: false, maxL2Concurrency: 51,
    l1: { strategy: "custom", provider: " test ", model: 1, features: { ok: false, bad: 0 } },
  });
  assert.equal(settings.enableOrchestration, false);
  assert.equal(settings.maxL2Concurrency, 0);
  assert.equal(settings.l1.provider, "test");
  assert.equal(settings.l1.model, null);
  assert.equal("features" in settings.l1, false);
  assert.equal(normalizeOrchestrationSettings({ l2: null, maxL2Concurrency: 2 }).maxL2Concurrency, 2);
});

test("单会话审批、错误、显式需求均上板，时间取自事件，纯归档子树不抢根", () => {
  const timestamp = "2026-01-02T00:00:00Z";
  for (const [fields, status] of [
    [{ pendingPermissions: [{ id: "r", name: "write", requestedAt: timestamp }] }, "waiting_user"],
    [{ attentionReason: "permission", attentionTimestamp: timestamp }, "waiting_user"],
    [{ status: "error", attentionReason: "error", attentionTimestamp: timestamp }, "error"],
  ]) {
    const agents = [agent("main", fields), agent("parent", { archivedAt: timestamp }), child("old", { archivedAt: timestamp })];
    const snapshot = buildWorkspaceBoardSnapshot({ workspaceId: "w", store: memoryStore(), agents, focusedAgentId: "old" });
    assert.equal(snapshot.effectiveRootAgentId, null);
    assert.equal(snapshot.matters[0].status, status);
    assert.equal(snapshot.matters[0].attentions[0].timestamp, timestamp);
  }
  const store = memoryStore();
  store.upsertMatter("main", { needsUser: true });
  assert.equal(buildWorkspaceBoardSnapshot({ workspaceId: "w", store, agents: [agent("main")] }).summary.waitingUserCount, 1);
});

test("后台任务计入后代运行状态，根提示与归档共用，拒绝截断分页及跨区恢复，忽略辅助后代", async () => {
  const parent = agent("parent");
  const sub = agent("sub", { labels: { "matter.role": "lead", "matter.root_agent_id": parent.id },
    backgroundWork: { count: 1 } });
  const store = memoryStore();
  store.setWorkspacePrefs("w", { viewMode: "all_top_level" });
  const agents = [parent, sub];
  const card = buildWorkspaceBoardSnapshot({ workspaceId: "w", store, agents }).matters[0];
  assert.equal(card.hasRunningDescendant, true);
  assert.equal(card.subagents[0].status, "running");
  let writes = 0;
  const paseo = host(agents, { archive: async () => { writes++; } });
  const params = { workspaceId: "w", agentId: parent.id, store, paseo };
  await assert.rejects(archiveMatterWithPaseo(params), /stillRunning/);
  sub.backgroundWork.count = 0;
  sub.background = true;
  assert.deepEqual((await archiveMatterWithPaseo(params)).archivedAgentIds, [parent.id]);
  paseo.agents.list = async () => ({ entries: Array(100).fill({ agent: parent }), pageInfo: { hasMore: true, nextCursor: "more" } });
  await assert.rejects(archiveMatterWithPaseo(params), /actionFailed/);
  parent.workspaceId = "other";
  await assert.rejects(unarchiveMatterWithPaseo(params), /sessionMissing/);
  assert.equal(writes, 1);
});

test("提取器遵守 user_message 与 turnId 边界，失败不引用上一轮成功", async t => {
  const old = { turnId: "old", item: { type: "assistant_message", text: "previous" } };
  for (const extract of [extractCompletionConclusion, extractLiveActivityFromEntries]) {
    assert.equal(extract([old], "new"), null);
    assert.equal(extract([old, { turnId: "old", item: { type: "user_message" } }]), null);
    assert.equal(extract([old, { turnId: "new", item: { type: "other" } }]), null);
  }
  const a = child("a");
  const cards = [];
  const { hook, store } = fixture(t, [a], { timeline: { refetch: async () => ({ entries: [old] }), append: async row => cards.push(row) } });
  store.completeMatter("a", "w");
  await hook("turn.before", { agent: a, turnId: "new" });
  assert.equal(store.getMatter("a").reportedStatus, null);
  await hook("turn.after", { agent: a, turnId: "new", outcome: { kind: "failed", error: { message: "current error" } } });
  assert.equal(cards[0].data.headline, "current error");
  assert.equal(store.getMatter("a").summary, "current error");
  await hook("turn.after", { agent: a, turnId: "old", outcome: { kind: "completed" } });
  assert.equal(cards.length, 1);
  const card = buildWorkspaceBoardSnapshot({ workspaceId: "w", agents: [a], store }).matters[0];
  assert.equal(card.turnId, "new");
  assert.ok(card.turnStartedAt && card.turnEndedAt);
  assert.equal(card.completedAt, null);
});

test("同父并发终态去重，失败重试沿用批次 ID，取消、关闭、归档不污染下一批", async t => {
  const a = child("a"), b = child("b");
  const attempts = [], cards = [];
  let clock = 1_700_000_000_000;
  const { hook, store } = fixture(t, [a, b], { timeline: {
    refetch: async () => ({ entries: [{ turnId: "a1", item: { type: "assistant_message", text: "ok" } }] }),
    append: async row => {
      attempts.push(row.id);
      if (attempts.length === 1) throw new Error("lost receipt");
      cards.push(row);
    },
  } }, {}, { now: () => clock });
  const start = (agent, turnId) => hook("turn.before", { agent, turnId });
  const finish = (agent, turnId, outcome = { kind: "completed" }) => hook("turn.after", { agent, turnId, outcome });
  await Promise.all([start(a, "a1"), start(b, "b1")]);
  await Promise.all([finish(a, "a1"), finish(b, "b1", { kind: "failed", error: { message: "boom" } })]);
  clock += 2_000;
  await finish(a, "a1");
  assert.equal(attempts[0], attempts[1]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].data.entries.length, 2);
  assert.equal(cards[0].data.outcome, "failed");
  assert.equal(store.getMatter("a").summary, "ok");
  for (const terminal of ["canceled", "close.after", "archive.after"]) {
    const index = cards.length;
    await start(a, "a" + terminal);
    await start(b, "b" + terminal);
    await finish(a, "a" + terminal);
    assert.equal(cards.length, index);
    if (terminal === "canceled") await finish(b, "b" + terminal, { kind: "canceled", reason: "stop" });
    else await hook(terminal, { agent: b, archivedAt: new Date().toISOString() });
    assert.equal(cards.length, index + 1);
    assert.equal(cards.at(-1).data.entries.length, 2);
    const entry = cards.at(-1).data.entries.find(item => item.agentId === b.id);
    assert.deepEqual(entry.headlineMessage, entry.excerptMessage);
    const en = translateMatterGeneratedMessage(entry.headlineMessage, enT);
    const zh = translateMatterGeneratedMessage(entry.excerptMessage, zhT);
    assert.ok(en && zh && en !== zh);
    if (terminal === "canceled") assert.match(en, /stop/);
    assert.equal(cards.at(-1).data.outcome, "failed");
  }
  await start(a, "last");
  await Promise.all([finish(a, "last"), finish(a, "last")]);
  assert.equal(cards.length, 5);
  assert.equal(cards.at(-1).data.entries.length, 1);
  assert.equal(new Set(cards.map(row => row.id)).size, 5);
});

test("订阅首次推送失败可重试，成功后同摘要去重且时间单调", async t => {
  const { rpc } = fixture(t, [agent("a")]);
  const seen = [];
  const subscribe = push => rpc(contracts.boardSubscribeContract, {}, { push, signal: new AbortController().signal });
  await subscribe(async snapshot => {
    seen.push(snapshot.updatedAt);
    if (seen.length === 1) throw new Error("push failed");
  });
  await subscribe(async () => {});
  await subscribe(async () => {});
  assert.equal(seen.length, 2);
  assert.ok(seen[1] > seen[0]);
});

test("看板快照按读取开始排序，迟到的旧 GET 不会带上比推送更新的时间", async t => {
  const { rpc, paseo } = fixture(t, [agent("new")]);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const list = paseo.agents.list;
  paseo.agents.list = async () => {
    paseo.agents.list = list;
    started.resolve();
    await release.promise;
    return { entries: [{ agent: agent("old") }], pageInfo: { hasMore: false } };
  };
  const late = rpc(contracts.boardGetRpc, {});
  await started.promise;
  const pushes = [];
  try {
    await rpc(contracts.boardSubscribeContract, {}, {
      push: async snapshot => pushes.push(snapshot), signal: new AbortController().signal,
    });
  } finally {
    release.resolve();
  }
  const old = await late;
  assert.equal(old.rootCandidates[0].agentId, "old");
  assert.equal(pushes[0].rootCandidates[0].agentId, "new");
  assert.ok(old.updatedAt < pushes[0].updatedAt);
});

test("初始配置迟到不覆盖订阅，读取失败时关闭自动注入", async t => {
  for (const failed of [true, false]) {
    const { promise, resolve, reject } = Promise.withResolvers();
    const { emit, hook } = fixture(t, [], {}, { read: () => promise });
    const open = async () => (await hook("open.before", { request: {
      agentId: "a", workspaceId: "w", capabilities: { tools: true, appendSystemPrompt: true },
    } }))[0];
    assert.equal(await open(), undefined);
    if (failed) reject(new Error("settings unavailable"));
    else {
      emit({ status: "ready", values: { enableOrchestration: false } });
      resolve({ status: "ready", values: { enableOrchestration: true } });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await open(), undefined);
    emit({ status: "ready", values: { enableOrchestration: true } });
    assert.ok((await open()).tools.length);
  }
});

test("销毁等待启动读取和批次追加收尾后再落盘", async t => {
  const settingsRead = Promise.withResolvers(), append = Promise.withResolvers(), started = Promise.withResolvers();
  const a = child("a");
  const { hook, store, dispose } = fixture(t, [a], { timeline: {
    append: async () => { started.resolve(); await append.promise; },
  } }, { read: () => settingsRead.promise });
  let flushed = false;
  store.flushSave = async () => { flushed = true; };
  await hook("turn.before", { agent: a, turnId: "a" });
  const work = hook("turn.after", { agent: a, turnId: "a", outcome: { kind: "canceled", reason: "stop" } });
  await started.promise;
  const done = dispose();
  settingsRead.resolve({ status: "ready", values: { enableOrchestration: true } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(flushed, false);
  append.resolve();
  await Promise.all([work, done]);
  assert.equal(flushed, true);
});

async function scratch(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "prism-unit-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("损坏状态阻断迁移和写盘，修复后可恢复，首次查看不写盘且轮次独立持久化", async t => {
  const home = await scratch(t);
  const old = process.env.PASEO_HOME;
  t.after(() => { if (old == null) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = old; });
  process.env.PASEO_HOME = home;
  const file = join(matterBoardDataDir(), "matter-board-state.json");
  await mkdir(matterBoardDataDir(), { recursive: true });
  const legacy = join(home, "plugin-data", "matter-board");
  await mkdir(legacy);
  await writeFile(join(legacy, "state.json"), '{"matters":{"old":{}}}');
  await writeFile(file, '{"matters":');
  const store = new MatterBoardStore();
  t.after(() => store.dispose());
  await assert.rejects(store.ensureLoaded());
  assert.equal(store.isLoaded(), false);
  store.upsertMatter("x", { summary: "unsafe" });
  await store.flushSave();
  assert.equal(await readFile(file, "utf8"), '{"matters":');
  const clean = '{"version":1,"matters":{}}';
  await writeFile(file, clean);
  await store.ensureLoaded();
  assert.equal(store.getMatter("old"), undefined);
  store.syncObservedCardStatus("x", "w", "working", new Date().toISOString(), null);
  await store.flushSave();
  assert.equal(await readFile(file, "utf8"), clean);
  store.recordTurnBefore("x", "w", "t2");
  store.recordTurnAfter("x", "w", { kind: "completed" }, "t2");
  await store.flushSave();
  const restored = new MatterBoardStore();
  await restored.ensureLoaded();
  assert.deepEqual(restored.getRuntime("x"), store.getRuntime("x"));
  restored.dispose();
  await writeFile(file, "broken");
  store.completeMatter("x", "w");
  await store.flushSave();
  assert.equal(await readFile(file, "utf8"), "broken");
});

test("旧轮读取晚到只结算原批，不覆盖新轮错误摘要", async t => {
  const a = child("a");
  const cards = [];
  const reading = Promise.withResolvers(), page = Promise.withResolvers();
  const { hook, store } = fixture(t, [a], { timeline: {
    refetch: () => { reading.resolve(); return page.promise; },
    append: async row => cards.push(row),
  } });
  await hook("turn.before", { agent: a, turnId: "old" });
  const slow = hook("turn.after", { agent: a, turnId: "old", outcome: { kind: "completed" } });
  await reading.promise;
  await hook("turn.before", { agent: a, turnId: "new" });
  await hook("turn.after", { agent: a, turnId: "new", outcome: { kind: "failed", error: { message: "new error" } } });
  page.resolve({ entries: [{ turnId: "old", item: { type: "assistant_message", text: "old success" } }] });
  await slow;
  assert.equal(store.getMatter(a.id).summary, "new error");
  assert.deepEqual(cards.map(row => row.data.headline).sort(), ["new error", "old success"]);
  assert.equal(new Set(cards.map(row => row.id)).size, 2);
  await hook("turn.before", { agent: a, turnId: "third" });
  assert.equal(store.getMatter(a.id).summary, null);
});

test("追加失败隔离重试，下一批不携带上一批成员", async t => {
  const a = child("a"), b = child("b");
  const attempts = [];
  let clock = 1_700_000_000_000;
  const { hook } = fixture(t, [a, b], { timeline: {
    append: async row => {
      attempts.push(row);
      if (attempts.length === 1) throw new Error("retry");
    },
  } }, {}, { now: () => clock });
  for (const agent of [a, b]) {
    const payload = { agent, turnId: agent.id };
    await hook("turn.before", payload);
    await hook("turn.after", { ...payload, outcome: { kind: "failed", error: { message: agent.id } } });
    clock += 2_000;
  }
  assert.deepEqual(attempts.map(row => row.data.entries.map(item => item.agentId)), [["a"], ["a"], ["b"]]);
  assert.equal(attempts[0].id, attempts[1].id);
  assert.notEqual(attempts[1].id, attempts[2].id);
});

test("关闭钩子到达时即使列表仍显示运行也能结算，并保留本批成员", async t => {
  const a = child("a"), b = child("b", { status: "running" });
  const agents = [agent("parent"), a, b];
  const cards = [];
  const { hook, store } = fixture(t, agents, { timeline: { append: async row => cards.push(row) } });
  await hook("turn.before", { agent: a, turnId: "t" });
  await hook("turn.after", { agent: a, turnId: "t", outcome: { kind: "failed", error: { message: "failed" } } });
  assert.equal(cards.length, 0);
  assert.equal(store.getRuntime("a").batchDelivered, false);
  store.setWorkspacePrefs("w", { viewMode: "all_top_level" });
  const snapshot = buildWorkspaceBoardSnapshot({ workspaceId: "w", agents, store });
  const card = contracts.matterCardSchema.parse(snapshot.matters[0]);
  assert.equal(card.batchMembers.find(item => item.agentId === "a").status, "error");
  assert.equal(card.subagents.length, 1);
  await hook("close.after", { agent: b });
  assert.equal(cards.length, 1);
  assert.equal(store.getRuntime("a").batchDelivered, true);
});

test("新活动快照先于钩子到达时不复用旧时间、错误或已完结状态", () => {
  const store = memoryStore();
  store.setWorkspacePrefs("w", { viewMode: "all_top_level" });
  store.recordTurnBefore("a", "w", "old");
  store.recordTurnAfter("a", "w", { kind: "failed", error: { message: "old error" } }, "old");
  store.upsertMatter("a", { summary: "old error", autoSummary: true });
  store.completeMatter("a", "w");
  const a = agent("a", { status: "running", activeTurn: { turnId: "new", startedAt: "2099-01-01T00:00:00Z" } });
  const read = () => buildWorkspaceBoardSnapshot({ workspaceId: "w", agents: [a], store }).matters[0];
  const card = read();
  assert.equal(card.turnId, "new");
  assert.equal(card.status, "working");
  assert.equal(card.turnEndedAt, null);
  assert.notEqual(card.summary, "old error");
  a.status = "idle";
  a.activeTurn = null;
  assert.notEqual(read().status, "done");
});

test("TTL 回收不丢未确认的批次，重试成功后才标记已投递", async () => {
  const a = child("a");
  const store = memoryStore();
  const batches = new CompletionBatches(store);
  const ids = [];
  const paseo = host([a], { timeline: { append: async row => {
    ids.push(row.id);
    if (ids.length === 1) throw new Error("unconfirmed");
  } } });
  const outcome = { kind: "failed", error: { message: "failed" } };
  store.recordTurnBefore("a", "w", "turn");
  batches.start(a, paseo);
  store.recordTurnAfter("a", "w", outcome, "turn");
  await batches.finish(a, paseo, outcome);
  assert.equal(store.getRuntime("a").batchDelivered, false);
  await batches.sweep(Date.now() + 3600000);
  assert.equal(store.getRuntime("a").batchDelivered, true);
  await batches.sweep(Date.now() + 7200000);
  await batches.finish(a, paseo, outcome);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test("matter_spawn_agent 默认角色参考真实 parentAgentId，畸形标签不误标子会话为 lead", () => {
  const settings = {
    enableOrchestration: true,
    l1: { strategy: "inherit", provider: null, model: null, modeId: null, thinkingOptionId: null },
    l2: { strategy: "inherit", provider: null, model: null, modeId: null, thinkingOptionId: null },
    maxL2Concurrency: 0,
  };
  const input = { title: "child", prompt: "run" };
  const topLevel = resolveMatterSpawnConfig({
    caller: { ...agent("root"), provider: "codex", model: "gpt-6.3-astra", currentModeId: "full-access", labels: {} },
    input,
    settings,
  });
  assert.equal(topLevel.role, "lead");
  assert.equal(topLevel.labels["matter.role"], "lead");
  assert.equal(topLevel.labels["matter.root_agent_id"], "root");

  const mangledChild = resolveMatterSpawnConfig({
    caller: {
      ...agent("mid"),
      provider: "codex",
      model: "gpt-6.3-astra",
      currentModeId: "full-access",
      labels: { '"matter.role"': "lead", "paseo.parent-agent-id": "root" },
    },
    input,
    settings,
  });
  assert.equal(mangledChild.role, "worker");
  assert.equal(mangledChild.labels["matter.role"], "worker");
  assert.equal(mangledChild.labels["matter.parent_lead_id"], "mid");
});

test("host snapshots include only linked descendants across pages and preserve workspace for approvals and errors", async t => {
  const root = agent("root"), lead = agent("lead", { labels: { "matter.root_agent_id": root.id } });
  const a = agent("a", { workspaceId: "w2", labels: { "matter.parent_lead_id": lead.id }, status: "running" });
  const b = agent("b", { workspaceId: "w3", parentAgentId: "a", pendingPermissions: [{ id: "req", name: "Read" }] });
  const error = agent("err", { workspaceId: "w2", labels: { "paseo.parent-agent-id": lead.id }, attentionReason: "error" });
  const helper = agent("helper", { workspaceId: "w2", parentAgentId: lead.id, status: "running",
    metadata: { "paseo-companion.review-source-agent": lead.id } });
  const unrelated = agent("unrelated", { workspaceId: "w2", status: "error" });
  const agents = [root, lead, helper, unrelated, b, a, error];
  const { store, paseo, rpc } = fixture(t, agents);
  const pages = [];
  paseo.agents.list = async ({ filter, page }) => {
    pages.push([filter.workspaceId, page.cursor]);
    return { entries: (page.cursor ? agents.slice(4) : agents.slice(0, 4)).map(agent => ({ agent })),
      pageInfo: page.cursor ? { hasMore: false } : { hasMore: true, nextCursor: "next" } };
  };
  const read = () => rpc(contracts.boardGetRpc, { focusedAgentId: root.id });
  const board = await read();
  assert.deepEqual(pages, [[undefined, undefined], [undefined, "next"]]);
  assert.deepEqual(board.rootCandidates.map(item => item.agentId), ["root"]);
  assert.deepEqual(board.matters.map(item => item.agentId), ["lead"]);
  const card = contracts.matterCardSchema.parse(board.matters[0]);
  assert.equal(card.hasRunningDescendant, true);
  assert.equal(card.hasLiveError, true);
  assert.deepEqual(card.subagents.map(item => [item.agentId, item.workspaceId, item.depth]), [["b","w3",2],["a","w2",1]]);
  assert.deepEqual(card.batchMembers.map(item => item.agentId).sort(), ["a","b","err"]);
  assert.deepEqual(card.attentions.map(item => [item.source, item.workspaceId]),
    [["subagent_permission","w3"],["subagent_error","w2"]]);
  assert.doesNotMatch(JSON.stringify(board), /unrelated|helper/);
  assert.equal(store.getAgentSessionMeta("unrelated"), undefined);
  assert.deepEqual(await rpc(contracts.boardCompleteMatterRpc, {
    agentId: "lead", expectedResolutionToken: card.resolutionToken,
  }), { issue: "stale" });
  const updatedDescendant = await rpc(contracts.boardUpdateMatterRpc, { agentId: "b", summary: "descendant ok" });
  assert.equal(updatedDescendant.matters[0].agentId, "lead");
  await assert.rejects(rpc(contracts.boardUpdateMatterRpc, { agentId: "unrelated", summary: "no" }), /sessionMissing/);
  lead.workspaceId = "w2";
  const foreign = (await read()).matters[0];
  assert.equal(foreign.workspaceId, "w2");
  assert.equal(foreign.hasRunningDescendant, true);
  assert.deepEqual(await rpc(contracts.boardCompleteMatterRpc, {
    agentId: "lead", expectedResolutionToken: foreign.resolutionToken,
  }), { issue: "stale" });
  await assert.rejects(rpc(contracts.boardCompleteMatterRpc, { agentId: "unrelated" }), /sessionMissing/);
});

test("cross-workspace siblings settle once after deeper work and complete pagination, ignoring helpers", async () => {
  const a = child("a"), b = child("b", { workspaceId: "w2" });
  const sub = agent("sub", { workspaceId: "w3", labels: { "matter.parent_lead_id": "b" }, status: "running" });
  const helper = child("helper", { workspaceId: "w2", status: "running", background: true });
  const cards = [], store = memoryStore(), batches = new CompletionBatches(store);
  const paseo = host([a, b, sub, helper], { timeline: {
    refetch: async () => ({ entries: [] }), append: async row => cards.push(row),
  } });
  const done = { kind: "completed" };
  for (const item of [a,b]) {
    store.recordTurnBefore(item.id, item.workspaceId, item.id);
    batches.start(item, paseo);
  }
  let broken = true;
  paseo.agents.list = async ({ filter, page }) => {
    assert.equal(filter.workspaceId, undefined);
    return { entries: (page.cursor ? [sub, helper] : [a, b]).map(agent => ({ agent })),
      pageInfo: page.cursor && !broken ? { hasMore: false } : { hasMore: true, nextCursor: "next" } };
  };
  for (const item of [a,b]) {
    store.recordTurnAfter(item.id, item.workspaceId, done, item.id);
    await batches.finish(item, paseo, done);
  }
  assert.equal(cards.length, 0);
  broken = false;
  await batches.sweep();
  assert.equal(cards.length, 0);
  sub.status = "idle";
  const late = child("late", { workspaceId: "w4", nextTurnPending: true });
  const list = paseo.agents.list;
  paseo.agents.list = async args => {
    const result = await list(args);
    if (args.page.cursor) result.entries.push({ agent: late });
    return result;
  };
  await batches.sweep();
  assert.equal(cards.length, 0);
  late.nextTurnPending = false;
  await batches.sweep();
  await batches.sweep();
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].data.entries.map(e => [e.agentId, e.workspaceId]), [["a","w"],["b","w2"]]);
});

test("matter_update({ clearAttention: true }) refuses a newer report arriving during refresh, even at the same timestamp", async () => {
  const store = memoryStore(), main = agent("main");
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const paseo = host([main], { refresh: async () => { started.resolve(); await gate.promise; return { agent: main }; } });
  const report = { reportedAt: main.updatedAt, reportedStatus: "blocked", needsUser: true };
  store.upsertMatter(main.id, report);
  let pushes = 0;
  const tools = createMatterAgentTools({ store, notifyWorkspaceChanged() { pushes++; } });
  assert.equal(tools.find(item => item.name === "matter_clear_attention"), undefined);
  const tool = tools.find(item => item.name === "matter_update");
  const pending = tool.execute({ clearAttention: true }, { agent: main, paseo });
  await started.promise;
  store.upsertMatter(main.id, { ...report, needsUserReason: "new" });
  gate.resolve();
  assert.equal((await pending).structuredContent.code, "stale_attention");
  assert.equal(store.getMatter(main.id).needsUserReason, "new");
  assert.equal(store.getMatter(main.id).attentionAckAt, null);
  assert.equal(pushes, 0);
  assert.equal((await tool.execute({ clearAttention: true }, { agent: main, paseo })).structuredContent.cleared, true);
  assert.equal(store.getMatter(main.id).reportedStatus, null);
});

test("live errors on either level are protected, historical errors require tokens and cleared idle cards can complete", async t => {
  const parent = agent("parent"), sub = child("worker");
  const { store, rpc } = fixture(t, [parent, sub]);
  store.setWorkspacePrefs("w", { viewMode: "all_top_level" });
  const read = async () => (await rpc(contracts.boardGetRpc, {})).matters[0];
  for (const target of [parent, sub]) {
    for (const key of ["status", "attentionReason"]) {
      target[key] = "error";
      const card = await read();
      assert.equal(card.hasLiveError, true);
      for (const contract of resolutions) {
        assert.deepEqual(await rpc(contract, { agentId: parent.id, expectedResolutionToken: card.resolutionToken }), { issue: "stale" });
        assert.equal(store.getMatter(parent.id)?.attentionAckAt ?? null, null);
      }
      target[key] = key === "status" ? "idle" : null;
    }
  }
  parent.lastError = "past";
  const historical = await read();
  assert.equal(historical.status, "error");
  for (const contract of resolutions) {
    assert.deepEqual(await rpc(contract, { agentId: parent.id }), { issue: "stale" });
    assert.deepEqual(await rpc(contract, { agentId: parent.id, expectedResolutionToken: "old" }), { issue: "stale" });
  }
  const clear = card => rpc(contracts.boardClearAttentionRpc, { agentId: parent.id, expectedResolutionToken: card.resolutionToken });
  assert.equal((await clear(historical)).matters[0].status, "review");
  parent.lastError = null;
  for (const status of ["blocked", "waiting_user"]) {
    await rpc(contracts.boardUpdateMatterRpc, { agentId: parent.id, status, needsUser: true, needsUserReason: "reason" });
    const idle = (await clear(await read())).matters[0];
    assert.equal(idle.status, "review");
    assert.equal(idle.reportedStatus, null);
    const result = await rpc(contracts.boardCompleteMatterRpc, { agentId: parent.id, expectedResolutionToken: idle.resolutionToken });
    assert.equal(result.matters[0].status, "done");
  }
  await rpc(contracts.boardUpdateMatterRpc, { agentId: parent.id, needsUser: true, needsUserReason: "old" });
  await rpc(contracts.boardUpdateMatterRpc, { agentId: parent.id, status: "review", needsUser: false });
  assert.equal(store.getMatter(parent.id).needsUserReason, null);
});

test("native archive skips side chats and reviews, checks live turns and refreshes each target before archive", async () => {
  const parent = agent("parent"), a = child("a"), b = child("b");
  const helpers = ["paseo-companion.source-agent","conversation-companion.source-agent","paseo-companion.review-source-agent"]
    .flatMap(key => [null, "past"].map(archivedAt => child(key + archivedAt, {
      archivedAt, status: "running", metadata: { [key]: "parent" },
    })));
  const store = memoryStore(), agents = [parent,a,b,...helpers], writes = [];
  const paseo = host(agents);
  let change;
  paseo.agents.ref = id => ({
    refresh: async () => ({ agent: { ...agents.find(item => item.id === id),
      ...(change?.id === id && writes.length ? change : {}) } }),
    archive: async () => { writes.push(id); },
  });
  const archive = () => archiveMatterWithPaseo({ paseo, store, workspaceId: "w", agentId: parent.id });
  for (const fields of [{ activeTurn: { turnId: "live" } }, { nextTurnPending: true }]) {
    Object.assign(a, fields);
    await assert.rejects(archive(), /stillRunning/);
    delete a.activeTurn;
    delete a.nextTurnPending;
  }
  store.recordTurnBefore("a", "w", "running");
  await assert.rejects(archive(), /stillRunning/);
  store.recordTurnAfter("a", "w", { kind: "completed" }, "running");
  assert.deepEqual(writes, []);
  for (const id of ["b", "parent"]) {
    change = { id, nextTurnPending: true };
    writes.length = 0;
    await assert.rejects(archive(), /stillRunning/);
    assert.deepEqual(writes, id === "b" ? ["a"] : ["a","b"]);
  }
  change = null;
  writes.length = 0;
  assert.deepEqual((await archive()).archivedAgentIds, ["a","b","parent"]);
  assert.deepEqual(writes, ["a","b","parent"]);
});

test("per-caller reservations count unlisted creations, deduplicate visible IDs and release closed children", async () => {
  const { run, creations, agents } = spawnFixture({ labels: { "matter.role": "lead" } }, { maxL2Concurrency: 2 });
  const first = await run();
  agents.push(child(first.structuredContent.agentId, { parentAgentId: "caller", status: "running" }));
  const results = await Promise.all([run(), run(), run()]);
  assert.equal(results.filter(r => r.structuredContent.code === "concurrency_limit").length, 2);
  assert.equal(creations.length, 2);
  agents[1].status = "closed";
  assert.equal((await run()).structuredContent.agentId, "child-3");
});

test("dispose waits for pending append, retries once with the original ID before flushing", async t => {
  const a = child("a"), ids = [];
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const { hook, dispose, store } = fixture(t, [a], { timeline: { append: async row => {
    ids.push(row.id);
    if (ids.length === 1) { entered.resolve(); await gate.promise; throw new Error("first append failed"); }
  } } });
  const payload = { agent: a, turnId: "turn" };
  await hook("turn.before", payload);
  const pending = hook("turn.after", { ...payload, outcome: { kind: "canceled" } });
  await entered.promise;
  const draining = dispose();
  gate.resolve();
  await Promise.all([pending, draining]);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(store.getRuntime("a").batchDelivered, true);
});

test("activity probe joins concurrent reads, separates workspace and turn, and caches for five seconds", async () => {
  const probe = new RunningActivityProbe(), waits = [];
  const paseo = host([], { timeline: { refetch: () => {
    const deferred = Promise.withResolvers();
    waits.push(deferred);
    return deferred.promise;
  } } });
  const read = (workspaceId, turnId, now) => probe.collectForRunningAgents(paseo, workspaceId,
    [agent("a", { status: "running", activeTurn: { turnId } })], now);
  const page = turnId => ({ entries: [{ turnId, item: { type: "assistant_message", text: turnId } }] });
  const first = [read("w","1",0), read("w","1",0), read("w","1",0)];
  const next = read("w","2",0), other = read("other","1",0);
  first.push(read("w","1",0));
  await Promise.resolve();
  assert.equal(waits.length, 3);
  waits[1].resolve(page("2"));
  assert.equal((await next).get("a").text, "2");
  waits[0].resolve(page("1"));
  waits[2].resolve(page("1"));
  for (const map of await Promise.all([...first,other])) assert.equal(map.get("a").text, "1");
  assert.equal((await read("w","2",4999)).get("a").text, "2");
  const expired = read("w","2",5000);
  await Promise.resolve();
  assert.equal(waits.length, 4);
  waits[3].reject(new Error("offline"));
  assert.equal((await expired).size, 0);
});

test("reservation expiry releases a missing child without ignoring a still-live child", async t => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const { run, agents } = spawnFixture({ labels: { "matter.role": "lead" } }, { maxL2Concurrency: 1 });
  assert.equal((await run()).structuredContent.agentId, "child-1");
  now += 29_999;
  assert.equal((await run()).structuredContent.code, "concurrency_limit");
  now += 1;
  assert.equal((await run()).structuredContent.agentId, "child-2");
  agents.push(child("child-2", { parentAgentId: "caller", status: "running" }));
  now += 30_001;
  assert.equal((await run()).structuredContent.code, "concurrency_limit");
});

test("a helper create hook never records matter session metadata or runtime", async t => {
  const { store, hook } = fixture(t, []);
  for (const helper of [
    child("side", { metadata: { "paseo-companion.source-agent": "main" } }),
    child("review", { metadata: { "paseo-companion.review-source-agent": "main" } }),
    child("background", { background: true }), child("internal", { internal: true }),
  ]) {
    await hook("create.after", { agent: helper });
    assert.equal(store.getAgentSessionMeta(helper.id), undefined);
    assert.equal(store.getRuntime(helper.id), undefined);
  }
});

test("a stale runtime batch never contributes a newly active permission-free idle member", () => {
  const store = memoryStore();
  store.setWorkspacePrefs("w", { viewMode: "all_top_level" });
  const a = child("a"), b = child("b", { workspaceId: "elsewhere" });
  for (const item of [a, b]) {
    store.recordTurnBefore(item.id, item.workspaceId, "old");
    store.recordTurnAfter(item.id, item.workspaceId, { kind: "completed" }, "old");
    store.getRuntime(item.id).batchId = "old-batch";
  }
  b.activeTurn = { turnId: "next" };
  b.archivedAt = "2026-01-02T00:00:00.000Z";
  const card = buildWorkspaceBoardSnapshot({ workspaceId: "w", store, agents: [agent("parent"), a, b] }).matters[0];
  assert.deepEqual(card.batchMembers.map(item => item.agentId), ["a"]);
});

test("审批不重置起点，错峰执行的看板与完成卡按最早开始到最晚结束计时", async t => {
  const start = Date.parse("2026-01-06T02:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const a = child("a", { currentModeId: "full-access", model: "test-model", status: "running" });
  const b = child("b", { currentModeId: "auto" });
  const agents = [agent("parent"), a, b];
  const receipts = [];
  const { store, hook } = fixture(t, agents, { timeline: {
    refetch: async () => ({ entries: [] }),
    append: async entry => receipts.push(entry),
  } });
  store.setWorkspacePrefs("w", { viewMode: "all_top_level" });
  function members() {
    const snapshot = buildWorkspaceBoardSnapshot({ workspaceId: "w", agents, store });
    const card = contracts.matterCardSchema.parse(snapshot.matters[0]);
    return new Map(card.batchMembers.map(m => [m.agentId, m]));
  }
  const runA = { agent: a, turnId: "one" }, runB = { agent: b, turnId: "two" };
  await hook("turn.before", runA);
  const origin = new Date().toISOString();
  t.mock.timers.tick(12000);
  a.activeTurn = { turnId: "one", startedAt: new Date().toISOString() };
  await hook("permission.before", { agent: a, request: { id: "check", name: "Read" } });
  const waiting = members().get("a");
  assert.equal(waiting.turnStartedAt, origin);
  assert.equal(waiting.turnEndedAt, null);
  assert.equal(waiting.modeId, "full-access");
  assert.equal(waiting.pendingPermissionCount, 1);
  t.mock.timers.tick(42000);
  await hook("permission.after", {agent:a,requestId:"check"});
  await hook("turn.before", runA);
  b.status = "running";
  await hook("turn.before", runB);
  assert.equal(members().get("a").turnStartedAt,origin);
  assert.equal(members().get("a").turnBatchId,members().get("b").turnBatchId);
  assert.equal(members().get("a").pendingPermissionCount,0);
  t.mock.timers.tick(56000);
  a.status = "idle";
  a.activeTurn = null;
  await hook("turn.after", {...runA,outcome:{kind:"completed"}});
  assert.equal(receipts.length,0);
  t.mock.timers.tick(51000);
  b.status = "idle";
  await hook("turn.after", {...runB,outcome:{kind:"completed"}});
  assert.equal(receipts.length,1);
  const result = receipts[0].data;
  assert.deepEqual(result.entries.map(e=>e.durationMs),[110000,107000]);
  assert.equal(result.durationMs,161000);
  assert.equal(result.finishedAt,new Date().toISOString());
  const done = members();
  assert.equal(done.get("a").turnOutcome,"completed");
  assert.equal(done.get("b").turnOutcome,"completed");
  assert.equal(Date.parse(done.get("b").turnEndedAt)-Date.parse(done.get("a").turnStartedAt),result.durationMs);
  t.mock.timers.tick(60000);
  await hook("turn.before",{agent:a,turnId:"again"});
  const fresh = members().get("a");
  assert.notEqual(fresh.turnBatchId,waiting.turnBatchId);
  assert.equal(fresh.turnStartedAt,new Date().toISOString());
  assert.equal(fresh.turnEndedAt,null);
  assert.equal(fresh.turnOutcome,null);
  await hook("turn.after",{agent:a,turnId:"again",outcome:{kind:"canceled",reason:"stop"}});
  assert.equal(members().get("a").turnOutcome,"canceled");
});
