import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { z } from "zod";
import {
  attachLegacyCompanionTabHealer,
  healLegacyCompanionTabs,
  installLegacyCompanionTabHealer,
  openMatterAgentFromClient,
  openMatterAgentInMainPane,
} from "../client/matter/open-agent.ts";
import {
  canDispatchFromAgent,
  planSideChatCloseAndReturn,
  reviewSourceKey,
  sourceKey,
} from "../client/companion/model.ts";
import { companionMessages } from "../client/companion/messages.ts";
import { prismMessages } from "../client/messages.ts";
import {
  legacySideChatSourceKey,
  reviewSourceKey as contractReviewSourceKey,
  sideChatSourceKey,
} from "../shared/contracts.ts";
import { MATTER_PANEL_ID } from "../shared/matter-contracts.ts";
import * as executionModel from "../client/matter/execution-panel-model.ts";
import * as matterModel from "../client/matter/model.ts";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
const plain = (value) => JSON.parse(JSON.stringify(value));

function transpileAndLoad(relPath, extraExports = "", modules = {}) {
  const absPath = path.join(ROOT_DIR, relPath);
  const source = readFileSync(absPath, "utf8");
  const suffix = extraExports ? `\nexport { ${extraExports} };` : "";
  const { outputText } = ts.transpileModule(source + suffix, {
    fileName: path.basename(absPath),
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exports = {};
  const emptyProxy = new Proxy({}, { get: () => () => {} });
  runInNewContext(
    outputText,
    {
      exports,
      module: { exports },
      require: (id) => (id in modules ? modules[id] : emptyProxy),
      console,
      setTimeout,
      clearTimeout,
      Promise,
      Date,
      Set,
      Map,
      URL,
    },
    { filename: absPath },
  );
  return exports;
}

function collectNodes(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  if (typeof node === "object" && "type" in node) {
    out.push(node);
    if (node.props?.children) collectNodes(node.props.children, out);
  }
  return out;
}

test("openMatterAgentInMainPane detects tabs inside hidden Explorer when panes omits kind=explorer", () => {
  const calls = [];
  const hiddenExplorerLayout = {
    get: () => ({
      explorer: { visible: false },
      panes: [
        { id: "pane_main", kind: "main", tabIds: ["tab_root"], activeTabId: "tab_root" },
      ],
      tabs: [
        { id: "tab_root", paneId: "pane_main", panelId: "paseo/agent", params: { agentId: "root" } },
        { id: "tab_hidden_exp", paneId: "pane_exp_hidden", panelId: "paseo/agent", params: { agentId: "child_hidden" } },
      ],
    }),
    open: (...args) => calls.push(["open", ...args]),
    move: (tabId, placement) => calls.push(["move", tabId, placement]),
    focus: (tabId) => calls.push(["focus", tabId]),
    explorer: {
      show: () => calls.push(["explorer.show"]),
      hide: () => calls.push(["explorer.hide"]),
    },
  };

  openMatterAgentInMainPane(hiddenExplorerLayout, "child_hidden");
  assert.deepEqual(calls, [
    ["move", "tab_hidden_exp", { type: "focused" }],
    ["focus", "tab_hidden_exp"],
  ]);

  calls.length = 0;
  openMatterAgentInMainPane(hiddenExplorerLayout, "child_hidden", { hideExplorer: true });
  assert.deepEqual(calls, [
    ["move", "tab_hidden_exp", { type: "focused" }],
    ["focus", "tab_hidden_exp"],
    ["explorer.hide"],
  ]);

  // Mobile Sheet (paneId === null) must NOT be misclassified as hidden Explorer.
  const sheetCalls = [];
  const sheetLayout = {
    get: () => ({
      explorer: { visible: true },
      panes: [{ id: "pane_main", kind: "main", tabIds: [], activeTabId: null }],
      tabs: [{ id: "tab_sheet", paneId: null, panelId: "paseo/agent", params: { agentId: "sheet_agent" } }],
    }),
    open: (...args) => sheetCalls.push(["open", ...args]),
    move: (...args) => sheetCalls.push(["move", ...args]),
    focus: (...args) => sheetCalls.push(["focus", ...args]),
    explorer: { hide: () => sheetCalls.push(["explorer.hide"]) },
  };
  openMatterAgentInMainPane(sheetLayout, "sheet_agent", { hideExplorer: true });
  assert.deepEqual(sheetCalls, [
    [
      "open",
      { panelId: "paseo/agent", params: { agentId: "sheet_agent" } },
      { placement: { type: "focused" }, intent: "reveal" },
    ],
    ["explorer.hide"],
  ]);
});

test("openMatterAgentFromClient handles same-workspace, cross-workspace fallback, and swallows unhydrated/archived errors", async () => {
  const ops = [];
  const sameLayout = {
    get: () => ({
      panes: [{ id: "pane_main", kind: "main", tabIds: [], activeTabId: null }],
      tabs: [],
    }),
    open: (target, options) => ops.push(["open", target.params.agentId, options]),
    move: () => {},
    focus: () => {},
    explorer: { hide: () => ops.push(["explorer.hide"]) },
  };

  const client = {
    workspaceLayout: (wsId) => {
      ops.push(["layout", wsId]);
      if (wsId === "ws-unhydrated") throw new Error("workspace not hydrated");
      return sameLayout;
    },
    composers: ({ agentId }) => {
      ops.push(["composers", agentId]);
      if (agentId === "agent-broken") throw new Error("archived");
      if (agentId === "agent-reject") {
        return [{ focus: () => Promise.reject(new Error("async reject")) }];
      }
      return [{ focus: async () => ops.push(["composer.focus", agentId]) }];
    },
  };

  // 1. Same workspace: opens directly via workspaceLayout without touching composers.
  const sameRes = openMatterAgentFromClient(client, {
    targetAgentId: "child-local",
    targetWorkspaceId: "ws-main",
    currentWorkspaceId: "ws-main",
  });
  assert.deepEqual(sameRes, { ok: true, fallbackUsed: false });
  assert.deepEqual(ops, [
    ["layout", "ws-main"],
    ["open", "child-local", { placement: { type: "focused" }, intent: "reveal" }],
  ]);

  // 2. Cross workspace (hydrated): opens target layout AND triggers composer.focus() route switch.
  ops.length = 0;
  const crossHydrated = openMatterAgentFromClient(client, {
    targetAgentId: "child-remote",
    targetWorkspaceId: "ws-other",
    currentWorkspaceId: "ws-main",
    hideExplorer: true,
  });
  assert.deepEqual(crossHydrated, { ok: true, fallbackUsed: true });
  assert.deepEqual(ops, [
    ["layout", "ws-other"],
    ["open", "child-remote", { placement: { type: "focused" }, intent: "reveal" }],
    ["explorer.hide"],
    ["layout", "ws-main"],
    ["explorer.hide"],
    ["composers", "child-remote"],
    ["composer.focus", "child-remote"],
  ]);

  // 3. Cross workspace (unhydrated): swallows workspaceLayout error, falls back to composer.focus().
  ops.length = 0;
  const crossUnhydrated = openMatterAgentFromClient(client, {
    targetAgentId: "child-unhydrated",
    targetWorkspaceId: "ws-unhydrated",
    currentWorkspaceId: "ws-main",
  });
  assert.deepEqual(crossUnhydrated, { ok: true, fallbackUsed: true });
  assert.deepEqual(ops, [
    ["layout", "ws-unhydrated"],
    ["composers", "child-unhydrated"],
    ["composer.focus", "child-unhydrated"],
  ]);

  // 4. Both layout and composer fail synchronously or asynchronously: never throws or leaks unhandled rejection.
  ops.length = 0;
  const bothBroken = openMatterAgentFromClient(client, {
    targetAgentId: "agent-broken",
    targetWorkspaceId: "ws-unhydrated",
    currentWorkspaceId: "ws-main",
  });
  assert.deepEqual(bothBroken, { ok: false, fallbackUsed: false });

  const asyncReject = openMatterAgentFromClient(client, {
    targetAgentId: "agent-reject",
    targetWorkspaceId: "ws-unhydrated",
    currentWorkspaceId: "ws-main",
  });
  assert.deepEqual(asyncReject, { ok: true, fallbackUsed: true });
  await new Promise((resolve) => setImmediate(resolve));
});

test("subagent-tree uses cross-workspace safe navigation and passes rowTap to AgentRow", () => {
  const openClientCalls = [];
  const capturedRows = [];
  const ui = transpileAndLoad("client/matter/subagent-tree.tsx", "Panel, AgentLine", {
    react: {
      useRef: (current) => ({ current }),
      useEffect() {},
      useLayoutEffect() {},
      useMemo: (fn) => fn(),
      useState: (value) => [typeof value === "function" ? value() : value, () => {}],
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { StyleSheet: { create: (styles) => styles }, Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {
      usePaseo: () => ({ agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }) } }),
      useAgent: () => null,
      useAgents: () => [],
      useTranslation: () => ({ locale: "zh-CN", t: (key) => key }),
    },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView", useToast: () => ({ show() {}, error() {} }) },
    "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true, enableSubagentTree: true }) },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, driver: null }) },
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: (props) => {
        capturedRows.push(props);
        return jsx("AgentRow", props);
      },
      ElapsedTotal: "ElapsedTotal",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      compactAgentRowHeight: 40,
      panelColors: () => ({ marks: {} }),
    },
    "./execution-panel-model": executionModel,
    "./execution-timeline": { createChildSampler: () => ({ request() {}, dispose() {} }), observeSubtasks: () => () => {} },
    "./generated-message": { translateMatterGeneratedMessage: () => null },
    "./messages": { matterMessages: {} },
    "./model": matterModel,
    "./open-agent": {
      openMatterAgentInMainPane,
      openMatterAgentFromClient: (client, input) => {
        openClientCalls.push(input);
        return openMatterAgentFromClient(client, input);
      },
    },
    "./shared-clock": { useSharedSecondClock: () => Date.now() },
  });

  const focused = [];
  const row = {
    id: "worker-remote",
    parentId: "root",
    depth: 1,
    workspaceId: "ws-remote",
    title: "远程执行",
    tone: "running",
    createdAtMs: 1000,
    observedAtMs: 1000,
    provider: "codex",
    model: "gpt-5.4",
    modeId: null,
    archived: false,
    matterId: null,
    matterTitle: null,
  };
  const panelTree = ui.Panel({
    client: {
      workspaceLayout: () => {
        throw new Error("remote workspace not hydrated");
      },
      composers: ({ agentId }) => [{ focus: async () => focused.push(agentId) }],
    },
    workspaceId: "ws-current",
    agentId: "root",
    selfTitle: "主会话",
    theme: { colors: {} },
    layout: { compact: true },
    tasks: { tasks: [], doneCount: 0, hasUnfinished: false, tracker: {} },
    rows: [row],
    byId: new Map(),
    approvals: new Map(),
    refs: new Map([["worker-remote", { id: "worker-remote", hostId: "h1" }]]),
    foreground: new Set(),
  });

  const lineNode = collectNodes(panelTree).find((node) => node.type === ui.AgentLine);
  assert.ok(lineNode, "expected AgentLine node");
  lineNode.props.open();
  assert.deepEqual(plain(openClientCalls), [
    {
      targetAgentId: "worker-remote",
      targetWorkspaceId: "ws-remote",
      currentWorkspaceId: "ws-current",
    },
  ]);
  assert.deepEqual(focused, ["worker-remote"]);

  const renderedLine = ui.AgentLine(lineNode.props);
  assert.equal(renderedLine.props.rowTap, true);
});

test("completion-card uses current agent workspace for handleOpenBoard and cross-workspace safe open for child titles", () => {
  const openClientCalls = [];
  const boardOpenedWorkspaces = [];
  const focused = [];

  const mod = transpileAndLoad("client/matter/completion-card.tsx", "BatchTreeCard", {
    react: {
      useEffect() {},
      useMemo: (fn) => fn(),
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": {
      Pressable: "Pressable",
      StyleSheet: { create: (styles) => styles },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useAgent: (id, select) => select({ id, workspaceId: "ws-current-parent" }),
      useAgents: () => [],
      usePaseo: () => ({ agents: { ref: () => ({ send: async () => {} }) } }),
      useTranslation: () => ({ t: (key) => key }),
    },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", useToast: () => ({ show() {}, error() {} }) },
    "../icons": { companionIcons: {} },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { isDarkTheme: () => false },
    "./generated-message": { translateMatterGeneratedMessage: () => null },
    "./messages": { matterMessages: {} },
    "./model": matterModel,
    "./execution-panel-model": executionModel,
    "./execution-panel-elements": { AgentMetadata: "AgentMetadata", panelColors: () => ({}) },
    "./open-agent": {
      openMatterAgentInMainPane,
      openMatterAgentFromClient: (client, input) => {
        openClientCalls.push(input);
        return openMatterAgentFromClient(client, input);
      },
    },
    "../../shared/matter-contracts": { MATTER_PANEL_ID },
    "../../shared/matter-summary": { completionDigest: (v) => v ?? "" },
    "../../shared/matter-timing": { batchDurationMs: () => 5000 },
  });

  const client = {
    workspaceLayout: (wsId) => {
      if (wsId === "ws-child-unhydrated") throw new Error("unhydrated");
      return {
        open: (target, options) => boardOpenedWorkspaces.push([wsId, target.panelId, options]),
        explorer: { show: () => boardOpenedWorkspaces.push([wsId, "explorer.show"]) },
      };
    },
    composers: ({ agentId }) => [{ focus: async () => focused.push(agentId) }],
  };

  const ResultCard = mod.createSubagentResultCard(client);
  const cardElem = ResultCard({
    agentId: "parent-l0",
    host: { id: "h1" },
    theme: { colors: {} },
    layout: { compact: true },
    item: {
      type: "plugin",
      kind: "subagent-result",
      version: 1,
      data: {
        batchId: "batch-cross",
        agentId: "child-1",
        workspaceId: "ws-child-unhydrated",
        title: "跨仓子代理",
        outcome: "completed",
        finishedAt: "2026-12-26T00:00:00.000Z",
        entries: [
          {
            agentId: "child-1",
            workspaceId: "ws-child-unhydrated",
            title: "跨仓子代理",
            outcome: "completed",
            finishedAt: "2026-12-26T00:00:00.000Z",
            excerpt: "done",
          },
        ],
      },
    },
  });

  // Clicking "View Board" opens Explorer on the CURRENT session workspace, not the child workspace.
  cardElem.props.onOpenBoard();
  assert.deepEqual(plain(boardOpenedWorkspaces), [
    ["ws-current-parent", MATTER_PANEL_ID, { placement: { type: "explorer" } }],
    ["ws-current-parent", "explorer.show"],
  ]);

  // Clicking child title routes through openMatterAgentFromClient and falls back cleanly on unhydrated workspace.
  const tree = mod.BatchTreeCard(cardElem.props);
  const titleBtn = collectNodes(tree).find((n) => n.props.testID === "matter-result-title-child-1");
  assert.ok(titleBtn, "expected child title button");
  titleBtn.props.onPress();
  assert.deepEqual(plain(openClientCalls), [
    {
      targetAgentId: "child-1",
      targetWorkspaceId: "ws-child-unhydrated",
      currentWorkspaceId: "ws-current-parent",
    },
  ]);
  assert.deepEqual(focused, ["child-1"]);
});

test("openSideChatInExplorer moves side chat from main pane or mobile Sheet into Explorer before showing", () => {
  const pillMod = transpileAndLoad("client/companion/pill.tsx", "", {
    react: {
      useCallback: (fn) => fn,
      useEffect() {},
      useId: () => "id",
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
      useState: (v) => [v, () => {}],
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { Pressable: "Pressable", StyleSheet: { create: (s) => s }, Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {},
    "@getpaseo/plugin/client/ui": {},
    "../status/unread-tracker": { markSideChatViewed() {} },
    "./model": { planSideChatCloseAndReturn },
  });

  // 1. Side chat currently in main pane: move to Explorer + focus + explorer.show (no layout.open).
  const mainOps = [];
  pillMod.openSideChatInExplorer(
    {
      get: () => ({
        explorer: { visible: false },
        panes: [{ id: "pane_main", kind: "main" }, { id: "pane_exp", kind: "explorer" }],
        tabs: [
          { id: "tab_side_main", paneId: "pane_main", panelId: "paseo/agent", params: { agentId: "aside-1" } },
        ],
      }),
      move: (id, placement) => mainOps.push(["move", id, placement]),
      focus: (id) => mainOps.push(["focus", id]),
      open: (...args) => mainOps.push(["open", ...args]),
      explorer: { show: () => mainOps.push(["explorer.show"]) },
    },
    "aside-1",
    "host-1",
  );
  assert.deepEqual(plain(mainOps), [
    ["move", "tab_side_main", { type: "explorer" }],
    ["focus", "tab_side_main"],
    ["explorer.show"],
  ]);

  // 2. Side chat currently in phone Sheet (paneId === null): move to Explorer + focus + explorer.show.
  const sheetOps = [];
  pillMod.openSideChatInExplorer(
    {
      get: () => ({
        explorer: { visible: false },
        panes: [{ id: "pane_main", kind: "main" }],
        tabs: [{ id: "tab_side_sheet", paneId: null, panelId: "paseo/agent", params: { agentId: "aside-2" } }],
      }),
      move: (id, placement) => sheetOps.push(["move", id, placement]),
      focus: (id) => sheetOps.push(["focus", id]),
      open: (...args) => sheetOps.push(["open", ...args]),
      explorer: { show: () => sheetOps.push(["explorer.show"]) },
    },
    "aside-2",
    "host-1",
  );
  assert.deepEqual(plain(sheetOps), [
    ["move", "tab_side_sheet", { type: "explorer" }],
    ["focus", "tab_side_sheet"],
    ["explorer.show"],
  ]);

  // 3. Side chat already in Explorer (or absent): uses layout.open + explorer.show.
  const expOps = [];
  pillMod.openSideChatInExplorer(
    {
      get: () => ({
        explorer: { visible: false },
        panes: [{ id: "pane_main", kind: "main" }],
        tabs: [{ id: "tab_side_exp", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "aside-3" } }],
      }),
      move: (...args) => expOps.push(["move", ...args]),
      focus: (...args) => expOps.push(["focus", ...args]),
      open: (target, options) => expOps.push(["open", target, options]),
      explorer: { show: () => expOps.push(["explorer.show"]) },
    },
    "aside-3",
    "host-1",
  );
  assert.deepEqual(plain(expOps), [
    [
      "open",
      { panelId: "paseo/agent", params: { agentId: "aside-3" } },
      { placement: { type: "explorer" }, intent: "reveal" },
    ],
    ["explorer.show"],
  ]);

  // 4. If layout.move throws, safely falls back to layout.open + explorer.show.
  const fallbackOps = [];
  pillMod.openSideChatInExplorer(
    {
      get: () => ({
        explorer: { visible: false },
        panes: [{ id: "pane_main", kind: "main" }],
        tabs: [{ id: "tab_side_fail", paneId: "pane_main", panelId: "paseo/agent", params: { agentId: "aside-4" } }],
      }),
      move: () => {
        throw new Error("cannot move");
      },
      focus: (...args) => fallbackOps.push(["focus", ...args]),
      open: (target, options) => fallbackOps.push(["open", target, options]),
      explorer: { show: () => fallbackOps.push(["explorer.show"]) },
    },
    "aside-4",
    "host-1",
  );
  assert.deepEqual(plain(fallbackOps), [
    [
      "open",
      { panelId: "paseo/agent", params: { agentId: "aside-4" } },
      { placement: { type: "explorer" }, intent: "reveal" },
    ],
    ["explorer.show"],
  ]);
});

test("closeSideChatAndReturnToMain moves parent out of Explorer and skips focusComposer for compact phone Sheet", () => {
  const pillMod = transpileAndLoad("client/companion/pill.tsx", "", {
    react: {
      useCallback: (fn) => fn,
      useEffect() {},
      useId: () => "id",
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
      useState: (v) => [v, () => {}],
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { Pressable: "Pressable", StyleSheet: { create: (s) => s }, Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {},
    "@getpaseo/plugin/client/ui": {},
    "./model": { planSideChatCloseAndReturn },
  });

  // 1. Parent tab accidentally inside Explorer: move to focused BEFORE hiding Explorer, then focus parent.
  const expOps = [];
  pillMod.closeSideChatAndReturnToMain({
    client: {
      workspaceLayout: () => ({
        get: () => ({
          explorer: { visible: true },
          panes: [{ id: "pane_main", kind: "main" }],
          tabs: [
            { id: "tab_side", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "side-1" } },
            { id: "tab_parent_exp", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "parent-1" } },
          ],
        }),
        close: (id) => expOps.push(["close", id]),
        move: (id, placement) => expOps.push(["move", id, placement]),
        focus: (id) => expOps.push(["focus", id]),
        open: (...args) => expOps.push(["open", ...args]),
        explorer: { hide: () => expOps.push(["explorer.hide"]) },
      }),
      composers: ({ agentId }) => [{ focus: async () => expOps.push(["composer.focus", agentId]) }],
    },
    workspaceId: "ws-1",
    sideChatAgentId: "side-1",
    parentAgentId: "parent-1",
  });
  assert.deepEqual(plain(expOps), [
    ["close", "tab_side"],
    ["move", "tab_parent_exp", { type: "focused" }],
    ["explorer.hide"],
    ["focus", "tab_parent_exp"],
    ["composer.focus", "parent-1"],
  ]);

  // 2. Compact mobile Sheet parent (paneId === null): hides Explorer, focuses Sheet, SKIPS focusComposer.
  const sheetOps = [];
  pillMod.closeSideChatAndReturnToMain({
    client: {
      workspaceLayout: () => ({
        get: () => ({
          explorer: { visible: true },
          panes: [{ id: "pane_main", kind: "main" }],
          tabs: [
            { id: "tab_side", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "side-2" } },
            { id: "tab_parent_sheet", paneId: null, panelId: "paseo/agent", params: { agentId: "parent-l1" } },
          ],
        }),
        close: (id) => sheetOps.push(["close", id]),
        move: (id, placement) => sheetOps.push(["move", id, placement]),
        focus: (id) => sheetOps.push(["focus", id]),
        open: (...args) => sheetOps.push(["open", ...args]),
        explorer: { hide: () => sheetOps.push(["explorer.hide"]) },
      }),
      composers: ({ agentId }) => [{ focus: async () => sheetOps.push(["composer.focus", agentId]) }],
    },
    workspaceId: "ws-1",
    sideChatAgentId: "side-2",
    parentAgentId: "parent-l1",
    compact: true,
  });
  assert.deepEqual(plain(sheetOps), [
    ["close", "tab_side"],
    ["explorer.hide"],
    ["focus", "tab_parent_sheet"],
  ]);
});

test("SideChatBringBackPill auto-closes Explorer and returns to parent on mobile compact after staging quote", async () => {
  const runBringBack = async (compact) => {
    const ops = [];
    const toasts = [];
    let stateSetter = null;
    const pillMod = transpileAndLoad("client/companion/pill.tsx", "", {
      react: {
        useCallback: (fn) => fn,
        useEffect() {},
        useId: () => "id",
        useMemo: (fn) => fn(),
        useRef: (v) => ({ current: v }),
        useState: (initial) => {
          if (initial === false && !stateSetter) {
            stateSetter = () => {};
            return [true, stateSetter];
          }
          return [typeof initial === "function" ? initial() : initial, () => {}];
        },
      },
      "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
      "react-native": { Pressable: "Pressable", StyleSheet: { create: (s) => s }, Text: "Text", View: "View" },
      "@getpaseo/plugin/client": {
        useAgent: (_id, select) =>
          select({
            hostId: "h1",
            workspaceId: "ws-1",
            ref: { hostId: "h1", id: "side-1" },
            title: "旁聊结论",
            updatedAt: "2026-12-26T00:00:00.000Z",
            status: "idle",
            metadata: { [sourceKey]: "parent-1" },
          }),
        usePaseo: () => ({
          agents: {
            ref: () => ({
              timeline: {
                refetch: async () => ({
                  entries: [{ seq: 1, item: { type: "assistant_message", text: "最终结论内容" } }],
                }),
              },
            }),
          },
        }),
        useTranslation: () => ({ t: (key) => key }),
      },
      "@getpaseo/plugin/client/ui": {
        useToast: () => ({
          show: (msg, opt) => toasts.push({ msg, opt }),
          error: (msg) => toasts.push({ msg, error: true }),
        }),
      },
      "../icons": { companionIcons: { bringBack: "icon" } },
      "../host-compat/composer-bridge": { bindNativeParentReturnPill: () => () => {} },
      "../matter/open-agent": { attachExplorerLinkRedirector: () => () => {} },
      "../settings": { useCompanionPreferences: () => ({ enableCompanion: true }) },
      "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
      "./messages": { companionMessages },
      "./model": {
        asideDisplayTitle: (a) => a.title,
        extractAssistantReplies: (entries) => entries.map((e) => ({ text: e.item.text })),
        planSideChatCloseAndReturn,
        sideChatSource: (a) => a.metadata[sourceKey] ?? null,
      },
      "./pending-quotes": {
        quoteAttachmentParams: (_composers, target, payload) => ({ target, payload }),
        quoteTargetKey: () => "k",
      },
      "./quote-attachment": {
        stageQuoteToComposer: () => {
          ops.push(["stageQuote"]);
          return "attached";
        },
      },
    });

    const client = {
      i18n: { t: (_mod, key) => key },
      composers: ({ agentId }) => [{ focus: async () => ops.push(["composer.focus", agentId]) }],
      workspaceLayout: () => ({
        get: () => ({
          explorer: { visible: true },
          panes: [{ id: "pane_main", kind: "main" }],
          tabs: [
            { id: "tab_side", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "side-1" } },
            { id: "tab_parent", paneId: null, panelId: "paseo/agent", params: { agentId: "parent-1" } },
          ],
        }),
        close: (id) => ops.push(["close", id]),
        move: (id, p) => ops.push(["move", id, p]),
        focus: (id) => ops.push(["focus", id]),
        open: (...args) => ops.push(["open", ...args]),
        explorer: { hide: () => ops.push(["explorer.hide"]) },
      }),
    };

    const Pill = pillMod.createSideChatBringBackPill(client);
    const tree = Pill({
      agentId: "side-1",
      workspaceId: "ws-1",
      host: { id: "h1" },
      theme: { colors: {} },
      layout: { compact, platform: compact ? "ios" : "web" },
    });
    const btn = collectNodes(tree).find(
      (n) => n.props.testID === "plugin-composer-pill-paseo-companion-side-chat-bring-back",
    );
    assert.ok(btn, "expected bring-back pill");
    btn.props.onPress();
    await new Promise((resolve) => setImmediate(resolve));
    return { ops, toasts };
  };

  const mobile = await runBringBack(true);
  assert.equal(mobile.toasts.length, 1);
  assert.equal(mobile.toasts[0].msg, "broughtBack");
  assert.deepEqual(plain(mobile.ops), [
    ["stageQuote"],
    ["close", "tab_side"],
    ["explorer.hide"],
    ["focus", "tab_parent"],
  ]);

  const desktop = await runBringBack(false);
  assert.equal(desktop.toasts.length, 1);
  assert.equal(desktop.toasts[0].msg, "broughtBack");
  assert.deepEqual(plain(desktop.ops), [["stageQuote"]]);
});

test("/dispatch blocks worker, side chat, and background/review helper with friendly toast while keeping L0/L1 intact", async () => {
  const runWithLocale = async (locale) => {
    const contributions = new Map();
    const toasts = [];
    const sent = [];
    const client = new Proxy(
      {
        i18n: {
          locale,
          t: (mod, key) => mod.resources[locale]?.[key] ?? key,
        },
      },
      {
        get: (obj, key) => obj[key] ?? ((entry) => contributions.set(entry?.id ?? entry?.name, entry)),
      },
    );
    const plugin = transpileAndLoad("index.client.tsx", "", {
      zod: { z },
      "./client/companion/messages": { citeAttachmentSource: {}, companionMessages },
      "./client/companion/model": { canDispatchFromAgent },
      "./client/companion/pill": {
        canLaunchSideChat: () => true,
        createSideChatBringBackPill: () => () => null,
        createSideChatComposerPill: () => () => null,
        focusComposer: async () => {},
        openSideChatInExplorer: () => {},
        resolveOrCreateSideChat: async () => ({ id: "a", reused: false }),
        showCompanionInfoToast: (msg) => toasts.push(msg),
      },
      "./client/settings": {
        getLatestCompanionPreferences: () => ({ enableMatterBoard: true, enableCompanion: true, enableVisualReplies: true }),
        preferenceMessageKey: (key) => key,
      },
      "./client/icons": { companionIcons: {} },
      "./client/messages": { prismMessages },
      "./shared/contracts": {
        legacyReviewResultKind: "legacy-review",
        legacyReviewResultVersion: 1,
        legacySideChatSourceKey,
        publishVisualRpc: {},
        quotedUserMessageKind: "quoted",
        quotedUserMessageVersion: 1,
        quotedUserMessageSchema: z.unknown(),
        reviewSourceKey: contractReviewSourceKey,
        sideChatSourceKey,
        visualReplyKind: "visual",
        visualReplySchema: z.unknown(),
        visualReplyVersion: 1,
      },
      "./shared/matter-contracts": {
        MATTER_PANEL_ID,
        subagentResultKind: "subagent-result",
        subagentResultSchema: z.unknown(),
        subagentResultVersion: 1,
      },
    });
    plugin.default(client);
    const dispatchCmd = contributions.get("dispatch");
    const paseo = {
      agents: {
        ref: (id) => ({
          send: async (text) => sent.push({ id, text }),
        }),
      },
    };

    const blockedAgents = [
      { id: "w-label", labels: { "matter.role": "worker" }, metadata: {} },
      { id: "w-meta", labels: {}, metadata: { "matter.role": "worker" } },
      { id: "side-1", labels: {}, metadata: { [sideChatSourceKey]: "l0" } },
      { id: "bg-1", background: true, labels: {}, metadata: {} },
      { id: "rev-1", labels: {}, metadata: { [reviewSourceKey]: "l0" } },
    ];
    for (const agent of blockedAgents) {
      await dispatchCmd.onSubmit({ agent, args: "拆任务", paseo });
    }
    assert.equal(sent.length, 0, "blocked agents must never receive dispatch prompt");
    assert.equal(toasts.length, blockedAgents.length);

    const allowedAgents = [
      { id: "l0-main", labels: {}, metadata: {} },
      { id: "l1-lead", labels: { "matter.role": "lead" }, metadata: {} },
    ];
    for (const agent of allowedAgents) {
      await dispatchCmd.onSubmit({ agent, args: "拆任务", paseo });
    }
    assert.deepEqual(
      sent.map((entry) => entry.id),
      ["l0-main", "l1-lead"],
    );
    return toasts[0];
  };

  const zhToast = await runWithLocale("zh-CN");
  const enToast = await runWithLocale("en");
  assert.match(zhToast, /\/dispatch/);
  assert.match(enToast, /\/dispatch/);
  assert.notEqual(zhToast, enToast);
});

test("healLegacyCompanionTabs migrates active unavailable paseo-companion/matter-board tab to paseo-prism and closes stale tabs", () => {
  const events = [];
  const tabs = [
    { id: "files", paneId: "explorer", panelId: "paseo/files", params: {}, title: "文件" },
    { id: "changes_tree", paneId: "explorer", panelId: "paseo/changes", params: {}, title: "更改" },
    {
      id: "plugin_workspace_15_paseo-companion_12_matter-board",
      paneId: "explorer",
      panelId: "paseo-companion/matter-board",
      params: {},
      title: "Plugin unavailable",
    },
  ];
  const layout = {
    workspaceId: "wks_legacy_active",
    get: () => ({
      panes: [
        { id: "main", kind: "main", tabIds: ["agent_1"], activeTabId: "agent_1" },
        {
          id: "explorer",
          kind: "explorer",
          tabIds: tabs.map((tab) => tab.id),
          activeTabId: "plugin_workspace_15_paseo-companion_12_matter-board",
        },
      ],
      tabs,
      focusedPaneId: "main",
      focusedTabId: "agent_1",
      explorer: { visible: true },
    }),
    open: (panel, options) => events.push(["open", panel, options]),
    focus: (tabId) => events.push(["focus", tabId]),
    close: (tabId) => events.push(["close", tabId]),
    move: () => {},
    explorer: { show: () => {}, hide: () => {}, toggle: () => {} },
    subscribe: () => () => {},
  };

  const result = healLegacyCompanionTabs(layout, {
    enableMatterBoard: true,
    matterPanelId: MATTER_PANEL_ID,
  });

  assert.equal(result.migratedBoard, true);
  assert.deepEqual(result.closedTabIds, ["plugin_workspace_15_paseo-companion_12_matter-board"]);
  assert.deepEqual(events, [
    ["open", { panelId: MATTER_PANEL_ID }, { placement: { type: "explorer" }, intent: "reveal" }],
    ["close", "plugin_workspace_15_paseo-companion_12_matter-board"],
  ]);
});

test("healLegacyCompanionTabs focuses existing prism board, closes inactive/retired tabs quietly, and leaves healthy companion tabs untouched", () => {
  const focusEvents = [];
  const existingBoardLayout = {
    workspaceId: "wks_both_open",
    get: () => ({
      panes: [
        {
          id: "explorer",
          kind: "explorer",
          tabIds: ["stale_board", "prism_board", "stale_companion"],
          activeTabId: "stale_board",
        },
      ],
      tabs: [
        { id: "stale_board", paneId: "explorer", panelId: "paseo-companion/matter-board", params: {}, title: "Plugin unavailable" },
        { id: "prism_board", paneId: "explorer", panelId: "paseo-prism/matter-board", params: {}, title: "任务看板" },
        { id: "stale_companion", paneId: "explorer", panelId: "paseo-companion/companion", params: {}, title: "Plugin unavailable" },
      ],
      focusedPaneId: "main",
      focusedTabId: "agent_1",
      explorer: { visible: true },
    }),
    open: () => focusEvents.push(["open"]),
    focus: (tabId) => focusEvents.push(["focus", tabId]),
    close: (tabId) => focusEvents.push(["close", tabId]),
    move: () => {},
    explorer: { show: () => {}, hide: () => {}, toggle: () => {} },
    subscribe: () => () => {},
  };
  const bothResult = healLegacyCompanionTabs(existingBoardLayout, { enableMatterBoard: true });
  assert.equal(bothResult.migratedBoard, true);
  assert.deepEqual(focusEvents, [
    ["focus", "prism_board"],
    ["close", "stale_board"],
    ["close", "stale_companion"],
  ]);

  const quietEvents = [];
  const inactiveLayout = {
    workspaceId: "wks_inactive_and_healthy",
    get: () => ({
      panes: [
        { id: "explorer", kind: "explorer", tabIds: ["files", "stale_board", "healthy_legacy"], activeTabId: "files" },
      ],
      tabs: [
        { id: "files", paneId: "explorer", panelId: "paseo/files", params: {}, title: "文件" },
        { id: "stale_board", paneId: "explorer", panelId: "paseo-companion/matter-board", params: {}, title: "Plugin unavailable" },
        { id: "healthy_legacy", paneId: "explorer", panelId: "paseo-companion/matter-board", params: {}, title: "任务看板" },
      ],
      focusedPaneId: "main",
      focusedTabId: "agent_1",
      explorer: { visible: true },
    }),
    open: () => quietEvents.push(["open"]),
    focus: (tabId) => quietEvents.push(["focus", tabId]),
    close: (tabId) => quietEvents.push(["close", tabId]),
    move: () => {},
    explorer: { show: () => {}, hide: () => {}, toggle: () => {} },
    subscribe: () => () => {},
  };
  const quietResult = healLegacyCompanionTabs(inactiveLayout, { enableMatterBoard: true });
  assert.equal(quietResult.migratedBoard, false);
  assert.deepEqual(quietResult.closedTabIds, ["stale_board"]);
  assert.deepEqual(quietEvents, [["close", "stale_board"]]);

  const disabledEvents = [];
  const disabledLayout = {
    workspaceId: "wks_disabled_board",
    get: () => ({
      panes: [
        { id: "explorer", kind: "explorer", tabIds: ["stale_board"], activeTabId: "stale_board" },
      ],
      tabs: [
        { id: "stale_board", paneId: "explorer", panelId: "paseo-companion/matter-board", params: {}, title: "Plugin unavailable" },
      ],
      focusedPaneId: "main",
      focusedTabId: "agent_1",
      explorer: { visible: true },
    }),
    open: () => disabledEvents.push(["open"]),
    focus: (tabId) => disabledEvents.push(["focus", tabId]),
    close: (tabId) => disabledEvents.push(["close", tabId]),
    move: () => {},
    explorer: { show: () => {}, hide: () => {}, toggle: () => {} },
    subscribe: () => () => {},
  };
  const disabledResult = healLegacyCompanionTabs(disabledLayout, { enableMatterBoard: false });
  assert.equal(disabledResult.migratedBoard, false);
  assert.deepEqual(disabledEvents, [["close", "stale_board"]]);
});

test("installLegacyCompanionTabHealer and attachLegacyCompanionTabHealer heal on hydration, avoid loops, and ref-count cleanly", () => {
  let hydrated = false;
  let listeners = new Set();
  let subscribedCount = 0;
  let unsubscribedCount = 0;
  const calls = [];
  const layout = {
    workspaceId: "wks_hydrated_later",
    get: () =>
      hydrated
        ? {
            panes: [
              { id: "explorer", kind: "explorer", tabIds: ["stale_board"], activeTabId: "stale_board" },
            ],
            tabs: [
              {
                id: "stale_board",
                paneId: "explorer",
                panelId: "paseo-companion/matter-board",
                params: {},
                title: "Plugin unavailable",
              },
            ],
            focusedPaneId: "main",
            focusedTabId: "agent_1",
            explorer: { visible: true },
          }
        : { panes: [], tabs: [], focusedPaneId: null, focusedTabId: null, explorer: { visible: false } },
    open: (panel) => {
      calls.push(["open", panel.panelId]);
      for (const listener of listeners) listener();
    },
    focus: () => {},
    close: (tabId) => {
      calls.push(["close", tabId]);
      for (const listener of listeners) listener();
    },
    move: () => {},
    explorer: { show: () => {}, hide: () => {}, toggle: () => {} },
    subscribe: (listener) => {
      subscribedCount += 1;
      listeners.add(listener);
      return () => {
        unsubscribedCount += 1;
        listeners.delete(listener);
      };
    },
  };

  const detachFirst = attachLegacyCompanionTabHealer(layout, { isMatterBoardEnabled: () => true });
  const detachSecond = attachLegacyCompanionTabHealer(layout, { isMatterBoardEnabled: () => true });
  assert.equal(subscribedCount, 1);
  assert.deepEqual(calls, []);

  hydrated = true;
  for (const listener of listeners) listener();
  // Second notification with the same unremoved tab must not spin.
  for (const listener of listeners) listener();

  assert.deepEqual(calls, [
    ["open", "matter-board"],
    ["close", "stale_board"],
  ]);

  detachFirst();
  assert.equal(unsubscribedCount, 0);
  detachSecond();
  assert.equal(unsubscribedCount, 1);

  const directCalls = [];
  const directLayout = {
    ...layout,
    open: (panel) => directCalls.push(["open", panel.panelId]),
    close: (tabId) => directCalls.push(["close", tabId]),
    subscribe: () => () => {},
  };
  const dispose = installLegacyCompanionTabHealer(directLayout);
  dispose();
  assert.deepEqual(directCalls, [
    ["open", "matter-board"],
    ["close", "stale_board"],
  ]);
});

test("MatterBoardComposerPill waits for settings ready before migrating legacy companion tabs", () => {
  const pillSource = readFileSync(new URL("../client/matter/pill.tsx", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(pillSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: "client/matter/pill.tsx",
  });

  let ready = false;
  let enableMatterBoard = false;
  let effects = [];
  const attachCalls = [];
  const fakeLayout = { workspaceId: "wks_cold_start" };

  const exports = {};
  runInNewContext(
    outputText,
    {
      exports,
      require(id) {
        if (id === "react") {
          return {
            useEffect(effect) {
              effects.push(effect);
            },
            useMemo(factory) {
              return factory();
            },
          };
        }
        if (id === "react/jsx-runtime") {
          return { jsx: (type, props) => ({ type, props }), Fragment: Symbol.for("fragment") };
        }
        if (id === "@getpaseo/plugin/client") {
          return {
            useAgent: () => ({ hidden: false }),
            useAgents: () => [],
            useTranslation: () => ({ t: (key) => key }),
          };
        }
        if (id === "../settings") {
          return {
            useCompanionPreferences: () => ({ enableMatterBoard }),
            areCompanionPreferencesReady: () => ready,
          };
        }
        if (id === "./open-agent") {
          return {
            attachLegacyCompanionTabHealer: (layout, options) => {
              attachCalls.push({ layout, enabled: options.isMatterBoardEnabled(), panelId: options.matterPanelId });
              return () => {};
            },
            healLegacyCompanionTabs: () => ({ migratedBoard: false, closedTabIds: [] }),
          };
        }
        if (id === "../../shared/matter-contracts") return { MATTER_PANEL_ID };
        if (id === "../pill-harmony") return { acquireHideNativeSubagentPillOnWeb: () => () => {} };
        if (id === "../companion/model") {
          return { isNativeSubagent: () => false, isReviewAgent: () => false, sideChatSource: () => null };
        }
        return {};
      },
    },
    { filename: "client/matter/pill.tsx" },
  );

  const Pill = exports.createMatterBoardComposerPill({
    workspaceLayout: () => fakeLayout,
  });
  const props = {
    agentId: "agent_1",
    workspaceId: "wks_cold_start",
    host: { id: "host_1" },
    theme: {},
    layout: { platform: "web", compact: false },
  };

  Pill(props);
  for (const effect of effects) effect();
  assert.equal(attachCalls.length, 0, "must not run legacy tab healer while settings are still loading");

  effects = [];
  ready = true;
  enableMatterBoard = true;
  Pill(props);
  for (const effect of effects) effect();
  assert.deepEqual(attachCalls, [
    { layout: fakeLayout, enabled: true, panelId: MATTER_PANEL_ID },
  ]);
});
