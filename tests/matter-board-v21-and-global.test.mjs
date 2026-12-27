import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import * as matterModel from "../client/matter/model.ts";
import * as sharedClock from "../client/matter/shared-clock.ts";
import * as executionModel from "../client/matter/execution-panel-model.ts";
import * as doneFilter from "../client/matter/done-filter.ts";
import * as sortOrder from "../client/matter/sort-order.ts";
import * as generatedMsg from "../client/matter/generated-message.ts";
import * as matterTiming from "../shared/matter-timing.ts";
import * as matterState from "../shared/matter-state.ts";
import * as matterSummary from "../shared/matter-summary.ts";
import * as matterContracts from "../shared/matter-contracts.ts";
import * as statusModel from "../client/status/model.ts";
import {
  copyWebText,
  downloadWebHtmlFile,
  probeComposerDock,
  readWebStorageItem,
  resetComposerDockDriftWarningForTests,
  sanitizeDownloadFilename,
  writeWebStorageItem,
} from "../client/host-compat/index.ts";
import { visualMessages } from "../client/visual/messages.ts";
import { companionMessages } from "../client/companion/messages.ts";
import { migrateSidebarDisplayPrefs } from "../shared/sidebar-display-settings.ts";

const readClient = (relPath) =>
  readFileSync(new URL("../client/" + relPath, import.meta.url), "utf8");

function loadClientModule(relPath, extraExports = "", overrides = {}) {
  const source = readClient(relPath);
  const footer = extraExports ? `\nexport { ${extraExports} };` : "";
  const { outputText } = ts.transpileModule(source + footer, {
    fileName: relPath,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const modules = {
    "./model": matterModel,
    "./execution-panel-model": executionModel,
    "./done-filter": doneFilter,
    "./generated-message": generatedMsg,
    "./sort-order": sortOrder,
    "./shared-clock": sharedClock,
    "../../shared/matter-timing": matterTiming,
    "../../shared/matter-state": matterState,
    "../../shared/matter-summary": matterSummary,
    "../../shared/matter-contracts": matterContracts,
    react: {
      memo: (fn) => fn,
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useEffect() {},
      useLayoutEffect() {},
      useReducer: () => [0, () => {}],
      useRef: (initial) => ({ current: initial }),
      useState: (v) => [typeof v === "function" ? v() : v, () => {}],
      useId: () => "id-1",
      useSyncExternalStore: (_sub, getSnap) => getSnap(),
    },
    "react/jsx-runtime": {
      Fragment: "Fragment",
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
    },
    "react-native": {
      StyleSheet: { create: (v) => v, hairlineWidth: 1 },
      Platform: { OS: "web", select: (o) => o.web ?? o.default },
      Pressable: "Pressable",
      Text: "Text",
      View: "View",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
    },
    ...overrides,
  };
  const exports = {};
  new Function("exports", "require", outputText)(exports, (id) => modules[id] ?? {});
  return exports;
}

function collectNodes(node) {
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap(collectNodes);
  if (typeof node !== "object") return [];
  const children = node.props?.children;
  return [node, ...collectNodes(children)];
}

function textContent(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (typeof node === "object" && node.props) return textContent(node.props.children);
  return "";
}

function makeCard(overrides = {}) {
  return {
    agentId: "lead-1",
    matterId: "m-1",
    workspaceId: "ws-1",
    title: "Refactor auth",
    status: "working",
    agentStatus: "idle",
    attentionKind: "none",
    archived: false,
    hidden: false,
    hasRunningDescendant: false,
    hasLiveError: false,
    needsUser: false,
    pendingPermissionCount: 0,
    totalPendingPermissionCount: 0,
    pendingPermissions: [],
    attentions: [],
    members: [],
    updatedAt: "2026-12-25T00:00:00.000Z",
    agents: [],
    subagents: [],
    tasks: [],
    ...overrides,
  };
}

const mockTheme = {
  mode: "light",
  colors: {
    surface0: "#ffffff",
    surface1: "#f8fafc",
    surface2: "#f1f5f9",
    foreground: "#0f172a",
    foregroundMuted: "#64748b",
    border: "#e2e8f0",
    accent: "#2563eb",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  },
};

test("Board v2.1: partitionBoardMattersV21 partitions mutually exclusively with zero duplication and strict comet/tint rules", () => {
  const approvalRunning = makeCard({
    agentId: "lead-approval",
    matterId: "m-approval",
    status: "working",
    hasRunningDescendant: true,
    attentionKind: "approval",
    totalPendingPermissionCount: 1,
  });
  const decisionCard = makeCard({
    agentId: "lead-decision",
    matterId: "m-decision",
    status: "waiting_user",
    attentionKind: "decision",
    needsUser: true,
    recommendation: "Use PostgreSQL",
  });
  const errorCard = makeCard({
    agentId: "lead-error",
    matterId: "m-error",
    status: "error",
    hasLiveError: true,
  });
  const activeCard = makeCard({
    agentId: "lead-active",
    matterId: "m-active",
    status: "working",
    hasRunningDescendant: true,
  });
  const reviewCard = makeCard({
    agentId: "lead-review",
    matterId: "m-review",
    status: "review",
    acceptance: {
      executorCount: 3,
      batchCount: 2,
      resultCount: 3,
      readyForAcceptance: true,
      completedCount: 3,
      failedCount: 0,
      runningCount: 0,
      pendingApprovalCount: 0,
      needsDecision: false,
    },
  });
  const doneCard = makeCard({
    agentId: "lead-done",
    matterId: "m-done",
    status: "done",
  });
  const archivedCard = makeCard({
    agentId: "lead-archived",
    matterId: "m-archived",
    status: "waiting_user",
    attentionKind: "decision",
    archived: true,
  });

  const all = [approvalRunning, decisionCard, errorCard, activeCard, reviewCard, doneCard, archivedCard];
  const partitioned = matterModel.partitionBoardMattersV21(all);

  assert.deepEqual(partitioned.actionRequired.map((c) => c.agentId), ["lead-approval", "lead-decision", "lead-error"]);
  assert.deepEqual(partitioned.active.map((c) => c.agentId), ["lead-active"]);
  assert.deepEqual(partitioned.review.map((c) => c.agentId), ["lead-review"]);
  assert.deepEqual(partitioned.done.map((c) => c.agentId), ["lead-done"]);
  assert.deepEqual(partitioned.archived.map((c) => c.agentId), ["lead-archived"]);

  const seenIds = [
    ...partitioned.actionRequired,
    ...partitioned.active,
    ...partitioned.review,
    ...partitioned.done,
    ...partitioned.archived,
  ].map((c) => c.agentId);
  assert.equal(seenIds.length, all.length);
  assert.equal(new Set(seenIds).size, all.length);

  assert.equal(matterModel.cardNeedsCometOrTint(approvalRunning), true);
  assert.equal(matterModel.cardNeedsCometOrTint(decisionCard), true);
  assert.equal(matterModel.cardNeedsCometOrTint(errorCard), true);
  assert.equal(matterModel.cardNeedsCometOrTint(activeCard), true);
  assert.equal(matterModel.cardNeedsCometOrTint(reviewCard), false);
  assert.equal(matterModel.cardNeedsCometOrTint(doneCard), false);
  assert.equal(matterModel.cardNeedsCometOrTint(archivedCard), false);

  const zhT = (key, values = {}) => {
    if (key === "domainMeta") return `${values.agents} 代理 · ${values.batches} 批 · ${values.results} 结果`;
    if (key === "domainMetaAgentsOnly") return `${values.agents} 代理`;
    return key;
  };
  assert.equal(matterModel.formatMatterDomainMeta(reviewCard, zhT), "3 代理 · 2 批 · 3 结果");
  assert.equal(
    matterModel.formatMatterDomainMeta(makeCard({ executorIds: ["a", "b"] }), zhT),
    "2 代理",
  );
  assert.equal(matterModel.formatMatterDomainMeta(doneCard, zhT), null);
});

test("Board v2.1 UI: renders decision adopt action, domainMeta, confirmAccept on review, and 2-step stopAllMatter", () => {
  const { MatterBoardCardView } = loadClientModule("matter/board-panel.tsx", "MatterBoardCardView", {
    "@getpaseo/plugin/client": {
      useAgent: () => null,
      usePaseo: () => ({}),
      useRpc: () => async () => ({}),
      useTranslation: () => ({
        t: (key, vals = {}) => (
          key === "domainMeta"
            ? `${vals.agents} agents · ${vals.batches} batches · ${vals.results} results`
            : key
        ),
      }),
      useWorkspace: () => null,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../icons": { companionIcons: {} },
    "../status/comet-border": {
      CometCardFrame: "CometCardFrame",
      isDarkTheme: () => false,
      statusSurfaceColors: () => ({
        barColor: "#2563eb",
        accentColor: "#2563eb",
        backgroundColor: "#f8fafc",
        borderColor: "#e2e8f0",
      }),
    },
    "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, status: "ready", connectionStatus: "live", error: null, retry() {}, driver: null }) },
    "./messages": { matterMessages: {} },
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: "AgentRow",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      Timer: "Timer",
      agentRowHeight: () => 28,
      panelColors: () => ({
        accent: "#2563eb",
        running: "#4338ca",
        permission: "#a54a08",
        error: "#bd2525",
        stopped: "#666e7d",
        warn: "#d97706",
        danger: "#dc2626",
        done: "#16a34a",
        muted: "#64748b",
        fg: "#0f172a",
        ink: "#0f172a",
        text: "#0f172a",
        line: "#787f8e",
        marks: {
          running: "#4338ca",
          done: "#08785b",
          permission: "#a54a08",
          error: "#bd2525",
          stopped: "#666e7d",
        },
        border: "#e2e8f0",
        surface0: "#ffffff",
        surface1: "#f8fafc",
        surface2: "#f1f5f9",
      }),
    },
  });

  const t = (key, vals = {}) => {
    if (key === "domainMeta") return `${vals.agents} agents · ${vals.batches} batches · ${vals.results} results`;
    return key;
  };
  const adopted = [];
  const stopped = [];
  const completed = [];

  const decisionCard = makeCard({
    agentId: "lead-dec",
    status: "waiting_user",
    hasRunningDescendant: true,
    attentionKind: "decision",
    needsUser: true,
    needsUserReason: "Choose storage backend",
    recommendation: "SQLite WAL mode",
    acceptance: {
      executorCount: 4,
      batchCount: 2,
      resultCount: 3,
      readyForAcceptance: false,
      completedCount: 3,
      failedCount: 0,
      runningCount: 1,
      pendingApprovalCount: 0,
      needsDecision: true,
    },
  });

  const decisionTree = collectNodes(
    MatterBoardCardView({
      card: decisionCard,
      theme: mockTheme,
      compact: false,
      connected: true,
      expanded: false,
      promptDraft: "",
      hostId: "h1",
      run: async () => {},
      submitted: new Set(),
      onToggleExpand() {},
      onOpenAgent() {},
      onPromptDraftChange() {},
      onSendPrompt() {},
      t,
      canEdit: true,
      busy: false,
      focused: false,
      confirmingStop: false,
      onOpen() {},
      onComplete() {},
      onClearAttention() {},
      onToggleHidden() {},
      onArchive() {},
      onUnarchive() {},
      onPermissionDecision() {},
      onAdoptRecommendation: (rec) => adopted.push(rec),
      onStopMatter: () => stopped.push("stop-1"),
    }),
  );

  const metaNode = decisionTree.find((n) => n.props?.testID === "matter-domain-meta-lead-dec");
  assert.ok(metaNode, "renders domainMeta text");
  assert.equal(textContent(metaNode), "4 agents · 2 batches · 3 results");

  const adoptBtn = decisionTree.find(
    (n) => n.type === "Pressable" && textContent(n).includes("adoptRecommendation"),
  );
  assert.ok(adoptBtn, "renders outline adoptRecommendation action");
  adoptBtn.props.onPress();
  assert.deepEqual(adopted, ["SQLite WAL mode"]);

  const stopAction = decisionTree.find((n) => n.props?.label === "stopAllMatter");
  assert.ok(stopAction, "renders stopAllMatter button when matter has active work");
  stopAction.props.onPress();
  assert.deepEqual(stopped, ["stop-1"]);

  const reviewCard = makeCard({
    agentId: "lead-rev",
    status: "review",
    acceptance: {
      executorCount: 2,
      batchCount: 1,
      resultCount: 2,
      readyForAcceptance: true,
      completedCount: 2,
      failedCount: 0,
      runningCount: 0,
      pendingApprovalCount: 0,
      needsDecision: false,
    },
  });
  const reviewTree = collectNodes(
    MatterBoardCardView({
      card: reviewCard,
      theme: mockTheme,
      compact: false,
      connected: true,
      expanded: false,
      promptDraft: "",
      hostId: "h1",
      run: async () => {},
      submitted: new Set(),
      onToggleExpand() {},
      onOpenAgent() {},
      onPromptDraftChange() {},
      onSendPrompt() {},
      t,
      canEdit: true,
      busy: false,
      focused: false,
      confirmingStop: false,
      onOpen() {},
      onComplete: () => completed.push("accepted"),
      onClearAttention() {},
      onToggleHidden() {},
      onArchive() {},
      onUnarchive() {},
      onPermissionDecision() {},
    }),
  );
  const acceptAction = reviewTree.find((n) => n.props?.label === "confirmAccept");
  assert.ok(acceptAction, "promotes confirmAccept on review-ready cards");
  acceptAction.props.onPress();
  assert.deepEqual(completed, ["accepted"]);
});

test("Completion Card: BatchTreeCard shows onRetry only on failed/canceled entries and onOpenBoard in unified header/row", () => {
  const { BatchTreeCard } = loadClientModule("matter/completion-card.tsx", "BatchTreeCard", {
    "@getpaseo/plugin/client": {
      useAgents: () => [],
      usePaseo: () => ({}),
      useTranslation: () => ({ t: (k) => k }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../icons": { companionIcons: {} },
    "../status/comet-border": { isDarkTheme: () => false },
    "./messages": { matterMessages: {} },
    "./execution-panel-elements": {
      AgentMetadata: "AgentMetadata",
      panelColors: () => ({
        accent: "#2563eb",
        warn: "#d97706",
        danger: "#dc2626",
        done: "#16a34a",
        muted: "#64748b",
        fg: "#0f172a",
        ink: "#0f172a",
        border: "#e2e8f0",
        surface0: "#ffffff",
        surface1: "#f8fafc",
        surface2: "#f1f5f9",
      }),
    },
  });

  const retries = [];
  let openedBoard = 0;
  const data = {
    batchId: "b-1",
    completedAt: "2026-12-25T00:01:00.000Z",
    wallDurationMs: 12_000,
    entries: [
      { agentId: "w-ok", title: "Worker OK", outcome: "completed", summary: "Done", durationMs: 5_000 },
      { agentId: "w-fail", title: "Worker Fail", outcome: "failed", errorMessage: "Timeout", durationMs: 10_000 },
      { agentId: "w-cancel", title: "Worker Stop", outcome: "failed", turnOutcome: "canceled", durationMs: 3_000 },
    ],
  };

  const tree = collectNodes(
    BatchTreeCard({
      client: {},
      data,
      entries: data.entries,
      theme: mockTheme,
      compact: false,
      onRetry: (entry, title) => retries.push(`${entry.agentId}:${title}`),
      onOpenBoard: () => { openedBoard += 1; },
    }),
  );

  const retryButtons = tree.filter(
    (n) => n.type === "Pressable" && typeof n.props?.testID === "string" && n.props.testID.startsWith("matter-result-retry-"),
  );
  assert.equal(retryButtons.length, 2, "renders retry only on failed and canceled entries");
  for (const btn of retryButtons) btn.props.onPress();
  assert.deepEqual(retries, ["w-fail:Worker Fail", "w-cancel:Worker Stop"]);

  const openBoardBtn = tree.find((n) => n.type === "Pressable" && n.props?.testID === "matter-result-open-board");
  assert.ok(openBoardBtn, "renders openBoard action in header");
  openBoardBtn.props.onPress();
  assert.equal(openedBoard, 1);

  // Collapsed multi-agent all-succeeded card still exposes openBoard in header
  const collapsedData = {
    batchId: "b-ok",
    completedAt: "2026-12-25T00:01:00.000Z",
    entries: [
      { agentId: "ok-1", title: "Worker 1", outcome: "completed", durationMs: 3_000 },
      { agentId: "ok-2", title: "Worker 2", outcome: "completed", durationMs: 4_000 },
    ],
  };
  const collapsedTree = collectNodes(
    BatchTreeCard({
      client: {},
      data: collapsedData,
      entries: collapsedData.entries,
      theme: mockTheme,
      compact: false,
      onOpenBoard: () => { openedBoard += 1; },
    }),
  );
  assert.ok(
    collapsedTree.some((n) => n.type === "Pressable" && n.props?.testID === "matter-result-open-board"),
    "renders openBoard directly in collapsed multi-agent header",
  );
  assert.ok(
    collapsedTree.some((n) => n.type === "Pressable" && n.props?.testID === "matter-batch-toggle"),
    "renders unified collapse toggle button in header",
  );

  // Single-agent card renders openBoard inline alongside summary toggle
  const singleEntry = { agentId: "single-1", title: "Solo Worker", outcome: "completed", durationMs: 2_000 };
  const singleTree = collectNodes(
    BatchTreeCard({
      client: {},
      data: singleEntry,
      entries: [singleEntry],
      theme: mockTheme,
      compact: false,
      onOpenBoard: () => { openedBoard += 1; },
    }),
  );
  assert.ok(
    singleTree.some((n) => n.type === "Pressable" && n.props?.testID === "matter-result-open-board"),
    "renders openBoard inline on single-agent card",
  );
});

test("Passive board registry observe + summarizeBoardSnapshotSignal merge into SidebarWorkspaceCard without claiming ownerId", () => {
  const registry = matterModel.createSharedBoardRegistry();
  const observed = [];
  const unobserve = registry.observe("h1:ws1", (snap) => observed.push(snap));

  assert.equal(registry.getOwnerId("h1:ws1"), null, "passive observer never claims ownerId");

  const snapDecision = {
    workspaceId: "ws1",
    updatedAt: "2026-12-25T00:05:00.000Z",
    matters: [
      makeCard({ agentId: "l1", status: "waiting_user", attentionKind: "decision", needsUser: true }),
      makeCard({ agentId: "l2", status: "working", hasRunningDescendant: true }),
      makeCard({ agentId: "l3", status: "error", archived: true }),
      makeCard({ agentId: "l4", status: "error", hidden: true }),
    ],
  };

  const detachOwner = registry.attach("h1:ws1", "board-panel", {
    onSnapshot() {},
    onOwnerChange() {},
  });
  registry.publish("h1:ws1", snapDecision);
  assert.equal(observed.length, 1);
  assert.equal(registry.getOwnerId("h1:ws1"), "board-panel");

  detachOwner();
  assert.equal(registry.getOwnerId("h1:ws1"), null);
  assert.equal(registry.getSnapshot("h1:ws1"), null);
  assert.equal(registry.getCachedSnapshot("h1:ws1"), snapDecision, "cached snapshot survives active driver detach");

  unobserve();

  const signal = matterModel.summarizeBoardSnapshotSignal(snapDecision);
  assert.deepEqual(signal, {
    status: "permission",
    hasRunning: true,
    approvalCount: 0,
    decisionCount: 1,
    errorCount: 0,
    runningCount: 1,
    reviewCount: 0,
  });

  const runningSnap = {
    workspaceId: "ws1",
    updatedAt: "2026-12-25T00:06:00.000Z",
    matters: [makeCard({ agentId: "l2", status: "working" })],
  };
  const prefs = migrateSidebarDisplayPrefs({});
  const wsRef = { hostId: "h1", id: "ws1", key: "h1:ws1" };
  const project = { hostId: "h1", id: "p1", key: "h1:p1" };
  const workspace = {
    ref: wsRef,
    id: "ws1",
    name: "work",
    title: "Work",
    project,
    labels: [],
    createdAt: "2026-12-25T00:00:00.000Z",
    indicator: "done",
    status: "done",
  };

  const { createStatusFlowSidebarView } = loadClientModule("status/sidebar-view.tsx", "", {
    "@getpaseo/plugin/client": {
      openExternalUrl() {},
      useSettings: () => ({ status: "ready", values: prefs, revision: "r1", save: async () => true, reload: async () => {} }),
      useHosts: () => [{ serverId: "h1", label: "Local" }],
      usePaseo: () => ({}),
      useTranslation: () => ({ t: (k) => k }),
      useAgents: () => [],
      useWorkspace: (_ref, select) => select(workspace),
      useProject: () => project,
      useProjects: () => [project],
      useWorkspaceLayout: () => null,
      useWorkspaces: (query) => (
        query.groupBy
          ? query.groupBy(workspace).map((g) => ({ ...g, items: [wsRef] }))
          : []
      ),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      Modal: "Modal",
      ProjectIcon: "ProjectIcon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      copyText() {},
      useToast: () => ({ show() {}, error() {} }),
    },
    "../companion/model": { sideChatSource: () => null },
    "../icons": { companionIcons: {} },
    "../ui-kit": { CompactButton: "CompactButton", headingStyle: () => ({}), captionStyle: () => ({}) },
    "../matter/board-store": {
      getCachedWorkspaceBoardSnapshot: () => runningSnap,
      useCachedWorkspaceBoardSnapshot: () => runningSnap,
    },
    "../matter/model": matterModel,
    "./comet-border": {
      CometCardFrame: "CometCardFrame",
      isDarkTheme: () => false,
      statusSurfaceColors: (st) => ({ barColor: `bar:${st}`, accentColor: `accent:${st}` }),
    },
    "./display-prefs": { defaultSidebarDisplayPrefs: prefs, sidebarDisplaySettings: {} },
    "./messages": { statusMessages: {} },
    "./model": statusModel,
    "./runtime-parser": { formatWorkspaceChecks: () => null, formatWorkspacePr: () => null, formatWorkspaceServices: () => [] },
    "./unread-tracker": {
      explorerAgentId: () => null,
      isSideChatUnread: () => false,
      markSideChatViewed() {},
      useSideChatObservations() {},
      useSideChatUnreadVersion: () => 0,
    },
    "./workspace-runtime": { useWorkspaceRuntimeMap: () => ({}) },
  });

  const Sidebar = createStatusFlowSidebarView(async () => {});
  const rootNodes = collectNodes(
    Sidebar({ theme: mockTheme, layout: { platform: "web", compact: false }, active: {} }),
  );
  const cardNode = rootNodes.find((n) => n.props?.reference === wsRef);
  assert.ok(cardNode, "renders SidebarWorkspaceCard");
  const cardContent = collectNodes(cardNode.type(cardNode.props));
  const cometFrame = cardContent.find((n) => n.type === "CometCardFrame");
  assert.ok(cometFrame, "renders CometCardFrame");
  assert.equal(cometFrame.props.active, true, "cached running Matter activates workspace comet border");
  assert.equal(cometFrame.props.barColor, "bar:running");
});

test("unread-tracker persists side-chat unread set to web storage, hydrates across reloads, and tolerates corrupt JSON", () => {
  const backing = new Map();
  const storage = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => backing.set(key, value),
    removeItem: (key) => backing.delete(key),
  };
  const scope = { localStorage: storage };

  const loadTracker = () =>
    loadClientModule("status/unread-tracker.ts", "", {
      "../host-compat/env.ts": {
        readWebStorageItem: (k, s) => readWebStorageItem(k, s ?? scope),
        writeWebStorageItem: (k, v, s) => writeWebStorageItem(k, v, s ?? scope),
      },
    });

  const t1 = loadTracker();
  t1.observeSideChatStatus("h1", "sc-1", "running", false);
  t1.observeSideChatStatus("h1", "sc-1", "idle", false);
  assert.equal(t1.isSideChatUnread("h1", "sc-1"), true);
  assert.ok(backing.get(t1.SIDE_CHAT_UNREAD_STORAGE_KEY)?.includes("sc-1"));

  // Fresh module simulates app reload: hydrates unread state from storage.
  const t2 = loadTracker();
  assert.equal(t2.useSideChatUnreadVersion(), 0);
  assert.equal(t2.isSideChatUnread("h1", "sc-1"), true);
  t2.hydrateSideChatUnreadFromStorage(scope, { notify: false });
  t2.markSideChatViewed("h1", "sc-1");
  assert.equal(t2.isSideChatUnread("h1", "sc-1"), false);
  assert.equal(backing.has(t2.SIDE_CHAT_UNREAD_STORAGE_KEY), false);

  // Corrupt JSON does not crash hydration.
  backing.set(t2.SIDE_CHAT_UNREAD_STORAGE_KEY, "{not-valid-json");
  const t3 = loadTracker();
  assert.equal(t3.isSideChatUnread("h1", "sc-1"), false);
});

test("host-compat web storage, clipboard, HTML download, and one-time composer drift warning work cleanly", async () => {
  const map = new Map();
  const scope = {
    localStorage: {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, v),
      removeItem: (k) => map.delete(k),
    },
    navigator: {
      clipboard: {
        async writeText(text) {
          map.set("__clip__", text);
        },
      },
    },
    Blob: class MockBlob {
      constructor(parts, opts) {
        this.parts = parts;
        this.opts = opts;
      }
    },
    URL: {
      createObjectURL: () => "blob:mock-1",
      revokeObjectURL() {},
    },
  };

  assert.equal(writeWebStorageItem("k", "v", scope), true);
  assert.equal(readWebStorageItem("k", scope), "v");
  assert.equal(writeWebStorageItem("k", null, scope), true);
  assert.equal(readWebStorageItem("k", scope), null);

  assert.equal(await copyWebText("<html>ok</html>", scope), true);
  assert.equal(map.get("__clip__"), "<html>ok</html>");

  assert.equal(sanitizeDownloadFilename("Q4 / Latency: Report?"), "Q4-Latency-Report.html");
  assert.equal(sanitizeDownloadFilename("   "), "prism-visual.html");

  let clickedLink = null;
  const mockDoc = {
    body: {
      appendChild() {},
    },
    createElement(tag) {
      const el = {
        tag,
        style: {},
        click() {
          clickedLink = { href: el.href, download: el.download };
        },
        remove() {},
      };
      return el;
    },
  };
  assert.equal(downloadWebHtmlFile("My Report", "<html></html>", scope, mockDoc), true);
  assert.deepEqual(clickedLink, { href: "blob:mock-1", download: "My-Report.html" });

  // One-time composer DOM drift warning
  resetComposerDockDriftWarningForTests();
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    const driftedDoc = {
      getElementById: (id) => (id === "anchor-1" ? { id, closest: () => null } : null),
    };
    assert.equal(probeComposerDock("anchor-1", { doc: driftedDoc }), null);
    assert.equal(probeComposerDock("anchor-1", { doc: driftedDoc }), null);
    assert.equal(warnings.length, 1, "logs composer DOM drift warning only once per reason");
    assert.match(warnings[0], /Composer DOM structure drift detected \(dock-ancestry\)/);
  } finally {
    console.warn = origWarn;
    resetComposerDockDriftWarningForTests();
  }
});

test("VisualReplyCard renders Web Copy/Export HTML buttons, hides them on native, and keeps i18n keys aligned", async () => {
  const copied = [];
  const downloaded = [];
  const toasts = [];

  const { VisualReplyCard } = loadClientModule("visual/card.tsx", "", {
    "@getpaseo/plugin/client": {
      usePaseo: () => ({ agents: { ref: () => ({ send: async () => {} }) } }),
      useTranslation: () => ({ t: (k) => k }),
    },
    "@getpaseo/plugin/client/ui": {
      HtmlFrame: { $$typeof: Symbol.for("react.forward_ref") },
      Icon: "Icon",
      Modal: Object.assign("Modal", { Content: "ModalContent" }),
      ScrollView: "ScrollView",
      useToast: () => ({ show: (m) => toasts.push(m), error: (m) => toasts.push(`ERR:${m}`) }),
    },
    "./messages": { visualMessages },
    "./theme-doc": {
      buildThemeVars: () => ({}),
      wrapThemedVisualHtml: (html) => `<!doctype html><body>${html}</body>`,
    },
    "../icons": { companionIcons: { visual: {}, expand: {}, copy: {}, download: {}, note: {}, send: {}, chevronDown: {}, chevronUp: {} } },
    "../status/comet-border": { isDarkTheme: () => false },
    "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
    "../host-compat/env": {
      copyWebText: async (html) => {
        copied.push(html);
        return true;
      },
      downloadWebHtmlFile: (name, html) => {
        downloaded.push({ name, html });
        return true;
      },
    },
    "../host-compat/scroll-signal": { signalUserScrollUp() {} },
  });

  const baseProps = {
    item: { data: { title: "Latency Chart", subtitle: "P99", html: "<div>chart</div>" } },
    theme: mockTheme,
    host: { id: "h1" },
    agentId: "a1",
    timestamp: "2026-12-25T00:00:00.000Z",
  };

  const webNodes = collectNodes(
    VisualReplyCard({ ...baseProps, layout: { platform: "web", compact: false } }),
  );
  const copyBtn = webNodes.find((n) => n.props?.testID === "paseo-visual-copy-btn");
  const exportBtn = webNodes.find((n) => n.props?.testID === "paseo-visual-export-btn");
  const toggleBtn = webNodes.find((n) => n.props?.testID === "paseo-visual-toggle-btn");
  assert.ok(copyBtn && exportBtn, "renders Copy and Export HTML buttons on Web");
  assert.ok(toggleBtn, "renders unified visual collapse toggle button");
  copyBtn.props.onPress();
  await new Promise((resolve) => setImmediate(resolve));
  exportBtn.props.onPress();
  assert.deepEqual(copied, ["<!doctype html><body><div>chart</div></body>"]);
  assert.deepEqual(downloaded, [{ name: "Latency Chart", html: "<!doctype html><body><div>chart</div></body>" }]);
  assert.deepEqual(toasts, ["card.copiedHtml", "card.exportedHtml"]);

  const iosNodes = collectNodes(
    VisualReplyCard({ ...baseProps, layout: { platform: "ios", compact: true } }),
  );
  assert.equal(iosNodes.some((n) => n.props?.testID === "paseo-visual-copy-btn"), false);
  assert.equal(iosNodes.some((n) => n.props?.testID === "paseo-visual-export-btn"), false);
  assert.equal(iosNodes.some((n) => n.props?.testID === "paseo-visual-source-btn"), true);

  // Bilingual key parity checks
  const enCardKeys = Object.keys(visualMessages.resources.en.card).sort();
  const zhCardKeys = Object.keys(visualMessages.resources["zh-CN"].card).sort();
  assert.deepEqual(enCardKeys, zhCardKeys);
  const enCompKeys = Object.keys(companionMessages.resources.en).sort();
  const zhCompKeys = Object.keys(companionMessages.resources["zh-CN"]).sort();
  assert.deepEqual(enCompKeys, zhCompKeys);
});
