import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { matterMessages } from "../client/matter/messages.ts";
import {
  openMatterAgentFromClient,
  openMatterAgentInMainPane,
  openWorkspaceDiffInMainPane,
  openWorkspaceFileInMainPane,
  parseEvidenceFileTarget,
} from "../client/matter/open-agent.ts";
import {
  isUnregisteredPermissionRpcError,
  respondPermissionViaBoardRpc,
} from "../client/matter/permission-rpc.ts";
import * as matterModel from "../client/matter/model.ts";
import * as executionModel from "../client/matter/execution-panel-model.ts";
import * as sorting from "../client/matter/sort-order.ts";
import * as filters from "../client/matter/done-filter.ts";
import * as generated from "../client/matter/generated-message.ts";
import * as state from "../shared/matter-state.ts";
import * as summary from "../shared/matter-summary.ts";
import * as timing from "../shared/matter-timing.ts";
import { MATTER_PANEL_ID } from "../shared/matter-contracts.ts";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
const flush = () => new Promise((resolve) => setImmediate(resolve));

function createTranslator(locale) {
  const runtime = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe: () => () => {},
  });
  return (key, values) => runtime.t(matterMessages, key, values);
}

const tEn = createTranslator("en");
const tZh = createTranslator("zh-CN");

function collectNodes(node, out = [], options = {}) {
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out, options);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  if ("props" in node) {
    out.push(node);
    if (options.expandFunctions && typeof node.type === "function") {
      collectNodes(node.type(node.props), out, options);
    } else {
      collectNodes(node.props?.children, out, options);
    }
  }
  return out;
}

function collectText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (node && typeof node === "object" && "props" in node) return collectText(node.props?.children);
  return "";
}

function loadClientModule(relPath, extraExports = "", overrides = {}) {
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
  const defaults = {
    "./model": matterModel,
    "./execution-panel-model": executionModel,
    "./sort-order": sorting,
    "./done-filter": filters,
    "./generated-message": generated,
    "./open-agent": {
      openMatterAgentFromClient,
      openMatterAgentInMainPane,
      openWorkspaceFileInMainPane,
      openWorkspaceDiffInMainPane,
      parseEvidenceFileTarget,
    },
    "./permission-rpc": {
      isUnregisteredPermissionRpcError,
      respondPermissionViaBoardRpc,
    },
    "../../shared/matter-state": state,
    "../../shared/matter-summary": summary,
    "../../shared/matter-timing": timing,
    "../../shared/matter-contracts": { MATTER_PANEL_ID },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": {
      Platform: { OS: "web", select: (obj) => obj.web ?? obj.default },
      PixelRatio: { getFontScale: () => 1 },
      AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
      ActivityIndicator: "ActivityIndicator",
      Pressable: "Pressable",
      StyleSheet: { create: (styles) => styles, hairlineWidth: 1, absoluteFill: {} },
      Text: "Text",
      View: "View",
    },
  };
  const modules = { ...defaults, ...overrides };
  const exports = {};
  const mod = { exports };
  new Function("exports", "module", "require", outputText)(
    exports,
    mod,
    (id) => (id in modules ? modules[id] : {}),
  );
  return mod.exports;
}

function createHookHarness() {
  let cursor = 0;
  const slots = [];
  let cleanups = [];
  return {
    resetRender() {
      cursor = 0;
    },
    cleanup() {
      for (const fn of cleanups) {
        if (typeof fn === "function") fn();
      }
      cleanups = [];
    },
    react: {
      memo: (fn) => fn,
      useMemo: (fn) => fn(),
      useEffect(fn) {
        const dispose = fn();
        if (typeof dispose === "function") cleanups.push(dispose);
      },
      useLayoutEffect(fn) {
        const dispose = fn();
        if (typeof dispose === "function") cleanups.push(dispose);
      },
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) {
          slots[index] = typeof initial === "function" ? initial() : initial;
        }
        return [
          slots[index],
          (next) => {
            slots[index] = typeof next === "function" ? next(slots[index]) : next;
          },
        ];
      },
      useRef(initial) {
        const index = cursor++;
        if (!(index in slots)) {
          slots[index] = { current: initial };
        }
        return slots[index];
      },
    },
  };
}

test("Task A: parseEvidenceFileTarget normalizes paths/lines and rejects URL schemes and traversal", () => {
  assert.deepEqual(parseEvidenceFileTarget("  ./src\\checkout.ts:42  "), {
    path: "src/checkout.ts",
    lineStart: 42,
  });
  assert.deepEqual(parseEvidenceFileTarget("././client/matter/board-panel.tsx#L120"), {
    path: "client/matter/board-panel.tsx",
    lineStart: 120,
  });
  assert.deepEqual(parseEvidenceFileTarget("src/app.ts:18:5"), {
    path: "src/app.ts",
    lineStart: 18,
  });
  assert.deepEqual(parseEvidenceFileTarget("src/app.ts#L7C3-L19"), {
    path: "src/app.ts",
    lineStart: 7,
  });
  assert.deepEqual(parseEvidenceFileTarget("README:12"), {
    path: "README",
    lineStart: 12,
  });
  assert.deepEqual(parseEvidenceFileTarget("src/app.ts:0"), {
    path: "src/app.ts",
  });
  assert.deepEqual(parseEvidenceFileTarget("src/..hidden.ts"), {
    path: "src/..hidden.ts",
  });

  for (const invalid of [
    "",
    "   ",
    ".",
    "./",
    "/",
    "..",
    "../secret.ts",
    "src/../../etc/passwd",
    "src\\..\\secret.ts",
    "https://example.com/a.ts",
    "http://localhost:3000/a.ts",
    "file:///etc/passwd",
    "vscode://file/tmp/a.ts",
    "plugin://paseo/file",
    "javascript:alert(1)",
    "data:text/plain,hello",
    "about:blank",
    "src/\u0000bad.ts",
  ]) {
    assert.equal(parseEvidenceFileTarget(invalid), null, `expected null for ${JSON.stringify(invalid)}`);
  }
});

test("Task A: openWorkspaceFileInMainPane & openWorkspaceDiffInMainPane adhere to host schemas, compact hideExplorer, cross-workspace nav, and error fallback", () => {
  const openCalls = [];
  const hiddenWorkspaces = [];
  const navCalls = [];
  const client = {
    workspaceLayout: (wsId) => ({
      open: (target, options) => {
        openCalls.push({ wsId, target, options });
      },
      explorer: {
        hide: () => hiddenWorkspaces.push(wsId),
      },
    }),
  };

  // File open with parsed lineStart + compact hideExplorer + cross-workspace navigation
  let errors = 0;
  const fileRes = openWorkspaceFileInMainPane(client, {
    path: "./client\\matter\\board-panel.tsx:88",
    targetWorkspaceId: "ws-target",
    currentWorkspaceId: "ws-origin",
    hostId: "host-1",
    hideExplorer: true,
    navigation: { openWorkspace: (input) => navCalls.push(input) },
    onError: () => { errors += 1; },
  });
  assert.deepEqual(fileRes, { ok: true });
  assert.equal(errors, 0);
  assert.deepEqual(openCalls[0], {
    wsId: "ws-target",
    target: {
      panelId: "paseo/file",
      params: { path: "client/matter/board-panel.tsx", lineStart: 88 },
    },
    options: { placement: { type: "focused" } },
  });
  assert.deepEqual(hiddenWorkspaces, ["ws-target", "ws-origin"]);
  assert.deepEqual(navCalls, [{ workspaceId: "ws-target", serverId: "host-1" }]);

  // Diff open MUST NOT pass `params` or `path` (strict empty schema on host)
  openCalls.length = 0;
  hiddenWorkspaces.length = 0;
  navCalls.length = 0;
  const diffRes = openWorkspaceDiffInMainPane(client, {
    targetWorkspaceId: "ws-local",
    currentWorkspaceId: "ws-local",
    hideExplorer: true,
    navigation: { openWorkspace: (input) => navCalls.push(input) },
    onError: () => { errors += 1; },
  });
  assert.deepEqual(diffRes, { ok: true });
  assert.equal(errors, 0);
  assert.equal(openCalls.length, 1);
  assert.deepEqual(openCalls[0], {
    wsId: "ws-local",
    target: { panelId: "paseo/diff" },
    options: { placement: { type: "focused" } },
  });
  assert.equal("params" in openCalls[0].target, false, "paseo/diff must never receive params");
  assert.deepEqual(hiddenWorkspaces, ["ws-local"]);
  assert.deepEqual(navCalls, [], "same-workspace open does not re-navigate workspace");

  // Path traversal rejected cleanly with onError callback
  let traversalErrors = 0;
  const badFile = openWorkspaceFileInMainPane(client, {
    path: "../../etc/passwd",
    targetWorkspaceId: "ws-local",
    onError: () => { traversalErrors += 1; },
  });
  assert.deepEqual(badFile, { ok: false });
  assert.equal(traversalErrors, 1);

  // Throwing layout / unregistered panel degrades safely without uncaught error
  let throwErrors = 0;
  const brokenClient = {
    workspaceLayout: () => ({
      open: () => {
        throw new Error("Panel paseo/diff is not registered");
      },
    }),
  };
  assert.deepEqual(
    openWorkspaceDiffInMainPane(brokenClient, {
      targetWorkspaceId: "ws-local",
      onError: () => { throwErrors += 1; },
    }),
    { ok: false },
  );
  assert.equal(throwErrors, 1);

  let missingClientErrors = 0;
  assert.deepEqual(
    openWorkspaceFileInMainPane(null, {
      path: "src/index.ts",
      targetWorkspaceId: "ws-local",
      onError: () => { missingClientErrors += 1; },
    }),
    { ok: false },
  );
  assert.equal(missingClientErrors, 1);
});

test("CR-Final P1-2: cross-workspace File/Diff open swallows rejecting composer.focus() when targetLayout.open() throws synchronously (0 unhandledRejection)", async () => {
  const unhandled = [];
  const onUnhandledRejection = (reason) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    let fileErrors = 0;
    let diffErrors = 0;
    const focusCalls = [];
    const throwingClient = {
      composers: () => [
        {
          focus: () => Promise.reject(new Error("composer focus failed")),
        },
      ],
      workspaceLayout: () => ({
        open: () => {
          throw new Error("targetLayout.open boom");
        },
        focus: (tabId) => {
          focusCalls.push(tabId);
        },
      }),
    };

    const fileRes = openWorkspaceFileInMainPane(throwingClient, {
      path: "src/app.ts:10",
      targetWorkspaceId: "ws-target",
      currentWorkspaceId: "ws-current",
      targetAgentId: "agent-target-1",
      onError: () => {
        fileErrors += 1;
      },
    });
    const diffRes = openWorkspaceDiffInMainPane(throwingClient, {
      targetWorkspaceId: "ws-target",
      currentWorkspaceId: "ws-current",
      targetAgentId: "agent-target-1",
      onError: () => {
        diffErrors += 1;
      },
    });
    assert.deepEqual(fileRes, { ok: false });
    assert.deepEqual(diffRes, { ok: false });
    assert.equal(fileErrors, 1);
    assert.equal(diffErrors, 1);

    // Also verify rejecting composer.focus() does not re-focus panel even when open() succeeds
    const openOkRejectFocusClient = {
      composers: () => [
        {
          focus: () => Promise.reject(new Error("focus rejected after open")),
        },
      ],
      workspaceLayout: () => ({
        open: () => ({ paneId: "main", tabId: "tab-should-not-refocus" }),
        focus: (tabId) => {
          focusCalls.push(tabId);
        },
      }),
    };
    const okButFocusRejected = openWorkspaceFileInMainPane(openOkRejectFocusClient, {
      path: "src/app.ts",
      targetWorkspaceId: "ws-target",
      currentWorkspaceId: "ws-current",
      targetAgentId: "agent-target-2",
    });
    assert.deepEqual(okButFocusRejected, { ok: true });

    // And resolving composer.focus() DOES restore focus to opened tabId
    const openOkResolveFocusClient = {
      composers: () => [
        {
          focus: () => Promise.resolve(),
        },
      ],
      workspaceLayout: () => ({
        open: () => ({ paneId: "main", tabId: "tab-restored-1" }),
        focus: (tabId) => {
          focusCalls.push(tabId);
        },
      }),
    };
    const okAndFocused = openWorkspaceDiffInMainPane(openOkResolveFocusClient, {
      targetWorkspaceId: "ws-target",
      currentWorkspaceId: "ws-current",
      targetAgentId: "agent-target-3",
    });
    assert.deepEqual(okAndFocused, { ok: true });

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(unhandled.length, 0, "must emit zero process unhandledRejection events");
    assert.deepEqual(focusCalls, ["tab-restored-1"]);
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
  }
});

test("Task B1: board-panel & completion-card evidence bars open native paseo/file and paseo/diff and show bilingual toast on error", () => {
  const boardOpenCalls = [];
  const boardHidden = [];
  const boardNavCalls = [];
  const boardErrors = [];
  let shouldThrow = false;

  const boardCard = {
    workspaceId: "ws-child",
    agentId: "lead-ev",
    matterId: "m-ev",
    title: "Evidence Feature",
    status: "review",
    agentStatus: "idle",
    archived: false,
    hidden: false,
    hasRunningDescendant: false,
    subagents: [],
    attentions: [],
    createdAt: "2026-12-27T00:00:00.000Z",
    lastActivityAt: "2026-12-27T00:00:00.000Z",
    results: [
      {
        resultId: "r-ev-1",
        matterId: "m-ev",
        batchId: null,
        agentId: "lead-ev",
        workspaceId: "ws-child",
        title: "Lead",
        provider: "codex",
        model: "gpt-5.4",
        outcome: "completed",
        headline: "Done",
        excerpt: "Done",
        durationMs: 4000,
        finishedAt: "2026-12-27T00:00:00.000Z",
        evidence: {
          changedFiles: ["./src/checkout.ts:24", "tests/checkout.test.ts"],
          commands: ["npm test"],
          testSummary: "12/12 passed",
          verificationStatus: "passed",
        },
      },
    ],
  };

  const panelHarness = createHookHarness();
  const boardMod = loadClientModule("client/matter/board-panel.tsx", "MatterBoardCardView", {
    react: panelHarness.react,
    "../../shared/matter-contracts": { MATTER_PANEL_ID },
    "@getpaseo/plugin/client": {
      useRpc: (rpc) => rpc,
      useAgent: () => null,
      usePaseo: () => ({ agents: { ref: () => null } }),
      useTranslation: () => ({ t: tZh }),
      useWorkspaceLayout: () => null,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      useToast: () => ({ show() {}, error: (msg) => boardErrors.push(msg) }),
    },
    "../icons": { companionIcons: {} },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({}) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "./board-store": {
      useSharedWorkspaceBoard: () => ({
        snapshot: {
          effectiveRootAgentId: "root-0",
          summary: { visibleCount: 1, workingCount: 0 },
          matters: [boardCard],
        },
        connectionStatus: "live",
        status: "ready",
        driver: null,
      }),
    },
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: "AgentRow",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      Timer: "Timer",
      agentRowHeight: 32,
      panelColors: () => ({
        done: "#065f46",
        error: "#991b1b",
        permission: "#854009",
        running: "#3730a3",
        muted: "#535c6c",
        text: "#111",
        sep: "#ddd",
        hoverBg: "#eee",
        marks: { done: "#08785b", error: "#bd2525", permission: "#a54a08", running: "#4338ca" },
      }),
    },
  });

  const boardClient = {
    i18n: { t: (_m, key, values) => tZh(key, values) },
    workspaceLayout: (wsId) => ({
      open: (target, options) => {
        if (shouldThrow) throw new Error("panel unavailable");
        boardOpenCalls.push({ wsId, target, options });
      },
      explorer: { hide: () => boardHidden.push(wsId) },
    }),
  };
  const BoardPanel = boardMod.createMatterBoardPanel(boardClient);
  panelHarness.resetRender();
  const outer = BoardPanel({
    workspaceId: "ws-main",
    host: { id: "h-board" },
    theme: { colors: {} },
    layout: { platform: "web", compact: true },
    navigation: { openWorkspace: (input) => boardNavCalls.push(input) },
  });
  const cardProps = collectNodes(outer.type(outer.props)).find(
    (node) => node.type === boardMod.MatterBoardCardView,
  ).props;

  const cardHarness = createHookHarness();
  const cardViewMod = loadClientModule("client/matter/board-panel.tsx", "MatterBoardCardView", {
    react: cardHarness.react,
    "../icons": { companionIcons: {} },
    "@getpaseo/plugin/client": {
      useAgent: () => null,
      usePaseo: () => ({ agents: { ref: () => null } }),
      useTranslation: () => ({ t: tZh }),
    },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => ({}) },
    "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: "AgentRow",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      Timer: "Timer",
      agentRowHeight: 32,
      panelColors: () => ({
        done: "#065f46",
        error: "#991b1b",
        permission: "#854009",
        running: "#3730a3",
        muted: "#535c6c",
        text: "#111",
        sep: "#ddd",
        hoverBg: "#eee",
        marks: { done: "#08785b", error: "#bd2525", permission: "#a54a08", running: "#4338ca" },
      }),
    },
  });
  const renderBoardCard = () => {
    cardHarness.resetRender();
    return collectNodes(cardViewMod.MatterBoardCardView(cardProps), [], { expandFunctions: true });
  };
  const collapsed = renderBoardCard();
  const diffBtn = collapsed.find((n) => n.props?.testID === "matter-evidence-diff-lead-ev");
  assert.ok(diffBtn, "board evidence bar renders View Diff button");
  assert.equal(collectText(diffBtn), "查看 Diff");
  diffBtn.props.onPress();
  assert.deepEqual(boardOpenCalls[0], {
    wsId: "ws-child",
    target: { panelId: "paseo/diff" },
    options: { placement: { type: "focused" } },
  });
  assert.deepEqual(boardNavCalls[0], { workspaceId: "ws-child", serverId: "h-board" });
  assert.deepEqual(boardHidden, ["ws-child", "ws-main"]);

  // Expand files and click first file
  collapsed.find((n) => n.props?.testID === "matter-evidence-files-toggle-lead-ev").props.onPress();
  const expanded = renderBoardCard();
  const firstFileBtn = expanded.find((n) => n.props?.testID === "matter-evidence-file-lead-ev-0");
  assert.ok(firstFileBtn, "expanded board file is a clickable Pressable");
  firstFileBtn.props.onPress();
  assert.deepEqual(boardOpenCalls[1], {
    wsId: "ws-child",
    target: { panelId: "paseo/file", params: { path: "src/checkout.ts", lineStart: 24 } },
    options: { placement: { type: "focused" } },
  });

  // Failure triggers bilingual toast
  shouldThrow = true;
  firstFileBtn.props.onPress();
  diffBtn.props.onPress();
  assert.deepEqual(boardErrors, [tZh("openEvidenceFileError"), tZh("openEvidenceDiffError")]);
  panelHarness.cleanup();
  cardHarness.cleanup();

  // completion-card evidence open file + open diff + missing workspaceLayout fallback
  const compOpenCalls = [];
  const compErrors = [];
  const compHarness = createHookHarness();
  const compMod = loadClientModule("client/matter/completion-card.tsx", "BatchTreeCard", {
    react: compHarness.react,
    "@getpaseo/plugin/client": { useTranslation: () => ({ t: tEn }) },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      TextInput: "TextInput",
      useToast: () => ({ show() {}, error: (msg) => compErrors.push(msg) }),
    },
    "../icons": { companionIcons: {} },
    "../status/comet-border": { isDarkTheme: () => false },
    "./execution-panel-elements": {
      AgentMetadata: "AgentMetadata",
      panelColors: () => ({
        done: "#065f46",
        error: "#991b1b",
        running: "#3730a3",
        muted: "#535c6c",
        text: "#111",
        marks: { done: "#08785b", error: "#bd2525", running: "#4338ca" },
      }),
    },
  });
  const singleData = {
    agentId: "worker-1",
    workspaceId: "ws-comp",
    matterId: "m-comp",
    resultId: "res-comp",
    title: "Worker 1",
    provider: "codex",
    model: null,
    outcome: "completed",
    headline: "Implemented feature",
    excerpt: "Implemented feature",
    finishedAt: "2026-12-27T00:00:00.000Z",
    evidence: {
      changedFiles: ["client/matter/open-agent.ts#L15"],
      commands: ["npm test"],
      testSummary: "8/8 passed",
      verificationStatus: "passed",
    },
  };
  const renderComp = (clientObj) => {
    compHarness.resetRender();
    return collectNodes(
      compMod.BatchTreeCard({
        client: clientObj,
        data: singleData,
        entries: [singleData],
        theme: { colors: {} },
        compact: false,
        currentWorkspaceId: "ws-comp",
      }),
      [],
      { expandFunctions: true },
    );
  };
  const healthyClient = {
    workspaceLayout: (wsId) => ({
      open: (target, options) => compOpenCalls.push({ wsId, target, options }),
    }),
  };
  const compNodes1 = renderComp(healthyClient);
  const compDiffBtn = compNodes1.find((n) => n.props?.testID === "matter-completion-evidence-diff-worker-1");
  assert.ok(compDiffBtn, "completion card renders View Diff button");
  assert.equal(collectText(compDiffBtn), "View Diff");
  compDiffBtn.props.onPress();
  assert.deepEqual(compOpenCalls[0], {
    wsId: "ws-comp",
    target: { panelId: "paseo/diff" },
    options: { placement: { type: "focused" } },
  });
  compNodes1.find((n) => n.props?.testID === "matter-completion-evidence-files-toggle-worker-1").props.onPress();
  const compNodes2 = renderComp(healthyClient);
  const compFileBtn = compNodes2.find((n) => n.props?.testID === "matter-completion-evidence-file-worker-1-0");
  assert.ok(compFileBtn, "completion card expanded file is clickable");
  compFileBtn.props.onPress();
  assert.deepEqual(compOpenCalls[1], {
    wsId: "ws-comp",
    target: { panelId: "paseo/file", params: { path: "client/matter/open-agent.ts", lineStart: 15 } },
    options: { placement: { type: "focused" } },
  });

  // Legacy / incomplete client without workspaceLayout degrades cleanly with English toast
  const brokenNodes = renderComp({});
  brokenNodes.find((n) => n.props?.testID === "matter-completion-evidence-diff-worker-1").props.onPress();
  brokenNodes.find((n) => n.props?.testID === "matter-completion-evidence-file-worker-1-0").props.onPress();
  assert.deepEqual(compErrors, [tEn("openEvidenceDiffError"), tEn("openEvidenceFileError")]);
  compHarness.cleanup();
});

test("Task B2: completion-card inline acceptance (Accept / Return with note, concurrency lock, stale/error handling, peer aggregate safety boundary)", async () => {
  const rpcCalls = [];
  let rpcBehavior = async (input) => {
    rpcCalls.push(input);
    return { workspaceId: input.workspaceId, matters: [] };
  };
  const toasts = [];
  const errors = [];
  const createCompFixture = () => {
    const harness = createHookHarness();
    const mod = loadClientModule("client/matter/completion-card.tsx", "BatchTreeCard, resolveCompletionAcceptanceTarget", {
      react: harness.react,
      "../../shared/matter-contracts": {
        MATTER_PANEL_ID,
        boardAcceptDeliverableRpc: (input) => rpcBehavior(input),
      },
      "@getpaseo/plugin/client": {
        useRpc: (rpc) => rpc,
        useTranslation: () => ({ t: tZh }),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        TextInput: "TextInput",
        useToast: () => ({
          show: (msg, opts) => toasts.push({ msg, opts }),
          error: (msg) => errors.push(msg),
        }),
      },
      "../icons": { companionIcons: {} },
      "../status/comet-border": { isDarkTheme: () => false },
      "./execution-panel-elements": {
        AgentMetadata: "AgentMetadata",
        panelColors: () => ({
          done: "#065f46",
          error: "#991b1b",
          permission: "#854009",
          running: "#3730a3",
          muted: "#535c6c",
          text: "#111",
          sep: "#ddd",
          marks: { done: "#08785b", error: "#bd2525", permission: "#a54a08", running: "#4338ca" },
        }),
      },
    });
    return { harness, mod };
  };

  // 1. Single-member Accept + double-click lock
  {
    const { harness, mod } = createCompFixture();
    const pending = Promise.withResolvers();
    rpcBehavior = async (input) => {
      rpcCalls.push(input);
      return pending.promise;
    };
    const entry = {
      agentId: "w-accept",
      workspaceId: "ws-1",
      matterId: "m-1",
      resultId: "res-1",
      title: "Worker Accept",
      provider: "codex",
      model: null,
      outcome: "completed",
      headline: "Done",
      excerpt: "Done",
      finishedAt: "2026-12-27T00:00:00.000Z",
      evidence: { changedFiles: ["src/a.ts"], commands: [], testSummary: "ok", verificationStatus: "passed" },
    };
    const render = () => {
      harness.resetRender();
      return collectNodes(
        mod.BatchTreeCard({ client: {}, data: entry, entries: [entry], theme: { colors: {} }, compact: false }),
        [],
        { expandFunctions: true },
      );
    };
    const nodes = render();
    const acceptBtn = nodes.find((n) => n.props?.testID === "matter-completion-accept");
    assert.ok(acceptBtn, "single-member completion card renders Accept button");
    // Rapid double press -> only 1 RPC call due to lock
    acceptBtn.props.onPress();
    acceptBtn.props.onPress();
    assert.equal(rpcCalls.length, 1);
    assert.deepEqual(rpcCalls[0], {
      workspaceId: "ws-1",
      agentId: "w-accept",
      matterId: "m-1",
      resultId: "res-1",
      decision: "accepted",
      completeMatter: true,
    });
    pending.resolve({ workspaceId: "ws-1", matters: [] });
    await flush();
    const afterNodes = render();
    assert.equal(
      collectText(afterNodes.find((n) => n.props?.testID === "matter-completion-accepted-badge")),
      "已验收",
    );
    assert.deepEqual(toasts.at(-1), { msg: tZh("acceptedDeliverable"), opts: { variant: "success" } });
    harness.cleanup();
  }

  // 2. Single-member Return for evidence with note + stale / actionFailed handling
  {
    rpcCalls.length = 0;
    toasts.length = 0;
    errors.length = 0;
    const { harness, mod } = createCompFixture();
    const entry = {
      agentId: "w-ret",
      workspaceId: "ws-1",
      matterId: "m-ret",
      resultId: "res-ret",
      title: "Worker Return",
      provider: "codex",
      model: null,
      outcome: "completed",
      headline: "Done",
      excerpt: "Done",
      finishedAt: "2026-12-27T00:00:00.000Z",
    };
    const render = () => {
      harness.resetRender();
      return collectNodes(
        mod.BatchTreeCard({ client: {}, data: entry, entries: [entry], theme: { colors: {} }, compact: false }),
        [],
        { expandFunctions: true },
      );
    };
    const n1 = render();
    n1.find((n) => n.props?.testID === "matter-completion-return-toggle").props.onPress();
    const n2 = render();
    assert.ok(n2.find((n) => n.props?.testID === "matter-completion-return-form"));
    n2.find((n) => n.props?.testID === "matter-completion-return-input").props.onChangeText("缺少单测覆盖");

    // First attempt returns stale -> shows boardStale toast, keeps form open
    rpcBehavior = async (input) => {
      rpcCalls.push(input);
      return { issue: "stale" };
    };
    render().find((n) => n.props?.testID === "matter-completion-return-submit").props.onPress();
    await flush();
    assert.deepEqual(errors, [tZh("boardStale")]);

    // Second attempt returns actionFailed -> shows server error
    rpcBehavior = async (input) => {
      rpcCalls.push(input);
      return { issue: "actionFailed", error: "Session closed" };
    };
    render().find((n) => n.props?.testID === "matter-completion-return-submit").props.onPress();
    await flush();
    assert.deepEqual(errors, [tZh("boardStale"), "Session closed"]);

    // Third attempt succeeds -> shows Returned badge and toast
    rpcBehavior = async (input) => {
      rpcCalls.push(input);
      return { workspaceId: "ws-1", matters: [] };
    };
    render().find((n) => n.props?.testID === "matter-completion-return-submit").props.onPress();
    await flush();
    assert.deepEqual(rpcCalls.at(-1), {
      workspaceId: "ws-1",
      agentId: "w-ret",
      matterId: "m-ret",
      resultId: "res-ret",
      decision: "returned",
      note: "缺少单测覆盖",
    });
    const afterReturn = render();
    assert.equal(
      collectText(afterReturn.find((n) => n.props?.testID === "matter-completion-returned-badge")),
      "已退回",
    );
    assert.deepEqual(toasts.at(-1), { msg: tZh("returnedDeliverable"), opts: { variant: "info" } });
    harness.cleanup();
  }

  // 3. Peer worker group & multi-matter safety boundary vs shared single matterId
  {
    const { harness, mod } = createCompFixture();
    const mkEntry = (agentId, matterId) => ({
      agentId,
      workspaceId: "ws-1",
      matterId,
      title: `Worker ${agentId}`,
      provider: "codex",
      model: null,
      outcome: "completed",
      headline: "Done",
      excerpt: "Done",
      finishedAt: "2026-12-27T00:00:00.000Z",
    });

    // 3a. isPeerWorkerGroup === true -> NO card-level acceptance / return
    const peerEntries = [mkEntry("p1", "m-shared"), mkEntry("p2", "m-shared")];
    const peerData = { ...peerEntries[0], batchId: "b-peer", entries: peerEntries, isPeerWorkerGroup: true };
    assert.equal(mod.resolveCompletionAcceptanceTarget(peerData, peerEntries), null);
    harness.resetRender();
    const peerNodes = collectNodes(
      mod.BatchTreeCard({ client: {}, data: peerData, entries: peerEntries, theme: { colors: {} }, compact: false }),
    );
    assert.equal(peerNodes.some((n) => n.props?.testID === "matter-completion-return-toggle"), false);
    assert.equal(peerNodes.some((n) => n.props?.testID === "matter-completion-accept"), false);

    // 3b. Multiple distinct matterIds -> NO card-level acceptance / return
    const multiMatterEntries = [mkEntry("a1", "m-1"), mkEntry("a2", "m-2")];
    assert.equal(
      mod.resolveCompletionAcceptanceTarget(
        { ...multiMatterEntries[0], batchId: "b-multi", entries: multiMatterEntries },
        multiMatterEntries,
      ),
      null,
    );

    // 3c. Missing/null matterId on multi-member entries -> NO card-level acceptance / return
    const noMatterEntries = [mkEntry("n1", null), mkEntry("n2", null)];
    assert.equal(
      mod.resolveCompletionAcceptanceTarget(
        { ...noMatterEntries[0], batchId: "b-none", entries: noMatterEntries },
        noMatterEntries,
      ),
      null,
    );

    // 3d. Shared single non-empty matterId & non-peer -> ALLOWS card-level acceptance / return
    const sharedEntries = [mkEntry("s1", "m-shared"), mkEntry("s2", "m-shared")];
    const sharedTarget = mod.resolveCompletionAcceptanceTarget(
      { ...sharedEntries[0], batchId: "b-shared", entries: sharedEntries },
      sharedEntries,
    );
    assert.deepEqual(sharedTarget, {
      workspaceId: "ws-1",
      agentId: "s1",
      matterId: "m-shared",
      completeMatter: true,
    });
    harness.cleanup();
  }
});

test("CR Regression P1: cross-workspace completion card sends parent currentWorkspaceId, toggles completeMatter for L1 lead vs L0 root, and forwards navigation on file/diff clicks", async () => {
  const rpcCalls = [];
  const openCalls = [];
  const navCalls = [];
  const toasts = [];
  const errors = [];

  const createResultCardFixture = ({ parentWorkspaceId, parentLabels = {} }) => {
    const cardHarness = createHookHarness();
    const treeHarness = createHookHarness();
    const mod = loadClientModule(
      "client/matter/completion-card.tsx",
      "BatchTreeCard, resolveCompletionAcceptanceTarget",
      {
        react: cardHarness.react,
        "../../shared/matter-contracts": {
          MATTER_PANEL_ID,
          boardAcceptDeliverableRpc: async (input) => {
            rpcCalls.push(input);
            return { workspaceId: input.workspaceId, matters: [] };
          },
        },
        "@getpaseo/plugin/client": {
          useRpc: (rpc) => rpc,
          useAgent: (id, select) => select({ id, workspaceId: parentWorkspaceId, labels: parentLabels }),
          useAgents: () => [],
          usePaseo: () => ({ agents: { ref: () => ({ send: async () => {} }) } }),
          useTranslation: () => ({ t: tZh }),
        },
        "@getpaseo/plugin/client/ui": {
          Icon: "Icon",
          TextInput: "TextInput",
          useToast: () => ({
            show: (msg, opts) => toasts.push({ msg, opts }),
            error: (msg) => errors.push(msg),
          }),
        },
        "../icons": { companionIcons: {} },
        "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
        "../status/comet-border": { isDarkTheme: () => false },
        "./execution-panel-elements": {
          AgentMetadata: "AgentMetadata",
          panelColors: () => ({
            done: "#065f46",
            error: "#991b1b",
            permission: "#854009",
            running: "#3730a3",
            muted: "#535c6c",
            text: "#111",
            sep: "#ddd",
            hoverBg: "#eee",
            marks: { done: "#08785b", error: "#bd2525", permission: "#a54a08", running: "#4338ca" },
          }),
        },
      },
    );
    const treeMod = loadClientModule("client/matter/completion-card.tsx", "BatchTreeCard", {
      react: treeHarness.react,
      "../../shared/matter-contracts": {
        MATTER_PANEL_ID,
        boardAcceptDeliverableRpc: async (input) => {
          rpcCalls.push(input);
          return { workspaceId: input.workspaceId, matters: [] };
        },
      },
      "@getpaseo/plugin/client": {
        useRpc: (rpc) => rpc,
        useTranslation: () => ({ t: tZh }),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        TextInput: "TextInput",
        useToast: () => ({
          show: (msg, opts) => toasts.push({ msg, opts }),
          error: (msg) => errors.push(msg),
        }),
      },
      "../icons": { companionIcons: {} },
      "../status/comet-border": { isDarkTheme: () => false },
      "./execution-panel-elements": {
        AgentMetadata: "AgentMetadata",
        panelColors: () => ({
          done: "#065f46",
          error: "#991b1b",
          permission: "#854009",
          running: "#3730a3",
          muted: "#535c6c",
          text: "#111",
          sep: "#ddd",
          hoverBg: "#eee",
          marks: { done: "#08785b", error: "#bd2525", permission: "#a54a08", running: "#4338ca" },
        }),
      },
    });
    const client = {
      workspaceLayout: (wsId) => ({
        open: (target, options) => openCalls.push({ wsId, target, options }),
        explorer: { hide() {}, show() {} },
      }),
    };
    return { cardHarness, treeHarness, mod, treeMod, client };
  };

  const crossWorkspaceData = {
    agentId: "child-cross-1",
    workspaceId: "ws-child",
    matterId: "m-cross-1",
    resultId: "res-cross-1",
    title: "Cross Repo Worker",
    provider: "codex",
    model: null,
    outcome: "completed",
    headline: "Done",
    excerpt: "Done",
    finishedAt: "2026-12-28T00:00:00.000Z",
    evidence: {
      changedFiles: ["src/cross.ts:19"],
      commands: ["npm test"],
      testSummary: "6/6 passed",
      verificationStatus: "passed",
    },
  };

  // 1a. L0 parent session -> workspaceId is ws-parent, completeMatter is true, navigation.openWorkspace called for file & diff
  {
    const { cardHarness, treeHarness, mod, treeMod, client } = createResultCardFixture({
      parentWorkspaceId: "ws-parent",
      parentLabels: {},
    });
    const ResultCard = mod.createSubagentResultCard(client);
    cardHarness.resetRender();
    const batchElem = ResultCard({
      agentId: "root-l0",
      host: { id: "host-cross", label: "Local" },
      theme: { colors: {} },
      layout: { compact: false, platform: "web" },
      navigation: { openWorkspace: (input) => navCalls.push(input) },
      timestamp: new Date("2026-12-28T00:00:00.000Z"),
      item: { type: "plugin", kind: "subagent-result", version: 1, data: crossWorkspaceData },
    });
    const renderTree = () => {
      treeHarness.resetRender();
      return collectNodes(treeMod.BatchTreeCard(batchElem.props), [], { expandFunctions: true });
    };
    const nodes1 = renderTree();
    nodes1.find((n) => n.props?.testID === "matter-completion-accept").props.onPress();
    await flush();
    assert.deepEqual(rpcCalls.at(-1), {
      workspaceId: "ws-parent",
      agentId: "child-cross-1",
      matterId: "m-cross-1",
      resultId: "res-cross-1",
      decision: "accepted",
      completeMatter: true,
    });

    // Diff click triggers cross-workspace navigation with host.id as serverId
    nodes1.find((n) => n.props?.testID === "matter-completion-evidence-diff-child-cross-1").props.onPress();
    assert.deepEqual(openCalls.at(-1), {
      wsId: "ws-child",
      target: { panelId: "paseo/diff" },
      options: { placement: { type: "focused" } },
    });
    assert.deepEqual(navCalls.at(-1), { workspaceId: "ws-child", serverId: "host-cross" });

    // File click triggers cross-workspace navigation with host.id as serverId
    nodes1.find((n) => n.props?.testID === "matter-completion-evidence-files-toggle-child-cross-1").props.onPress();
    const nodes2 = renderTree();
    nodes2.find((n) => n.props?.testID === "matter-completion-evidence-file-child-cross-1-0").props.onPress();
    assert.deepEqual(openCalls.at(-1), {
      wsId: "ws-child",
      target: { panelId: "paseo/file", params: { path: "src/cross.ts", lineStart: 19 } },
      options: { placement: { type: "focused" } },
    });
    assert.deepEqual(navCalls.at(-1), { workspaceId: "ws-child", serverId: "host-cross" });
    assert.equal(errors.length, 0);
    cardHarness.cleanup();
    treeHarness.cleanup();
  }

  // 1a-real. Real PluginTimelineItemProps (NO `navigation` prop) cross-workspace file & diff open:
  //   (i) without composers: opens in ws-child, emits bilingual openedInTargetWorkspace toast;
  //   (ii) with async composer.focus(): focus() runs BEFORE open(), and after focus() resolves
  //        targetLayout.focus(tabId) restores paseo/file / paseo/diff so chat tab NEVER overwrites it.
  {
    toasts.length = 0;
    errors.length = 0;
    openCalls.length = 0;
    const { cardHarness, treeHarness, mod, treeMod, client } = createResultCardFixture({
      parentWorkspaceId: "ws-parent",
      parentLabels: {},
    });
    const ResultCard = mod.createSubagentResultCard(client);
    cardHarness.resetRender();
    const batchElem = ResultCard({
      agentId: "root-l0",
      host: { id: "host-cross", label: "Local" },
      theme: { colors: {} },
      layout: { compact: false, platform: "web" },
      timestamp: new Date("2026-12-28T00:00:00.000Z"),
      item: { type: "plugin", kind: "subagent-result", version: 1, data: crossWorkspaceData },
    });
    assert.equal(batchElem.props.navigation, undefined, "real PluginTimelineItemProps omits navigation");
    const renderTree = () => {
      treeHarness.resetRender();
      return collectNodes(treeMod.BatchTreeCard(batchElem.props), [], { expandFunctions: true });
    };
    const nodes1 = renderTree();
    nodes1.find((n) => n.props?.testID === "matter-completion-evidence-diff-child-cross-1").props.onPress();
    assert.deepEqual(openCalls.at(-1), {
      wsId: "ws-child",
      target: { panelId: "paseo/diff" },
      options: { placement: { type: "focused" } },
    });
    assert.equal(toasts.at(-1)?.msg, tZh("openedInTargetWorkspace"));
    assert.equal(toasts.at(-1)?.opts?.variant, "info");

    nodes1.find((n) => n.props?.testID === "matter-completion-evidence-files-toggle-child-cross-1").props.onPress();
    const nodes2 = renderTree();
    nodes2.find((n) => n.props?.testID === "matter-completion-evidence-file-child-cross-1-0").props.onPress();
    assert.deepEqual(openCalls.at(-1), {
      wsId: "ws-child",
      target: { panelId: "paseo/file", params: { path: "src/cross.ts", lineStart: 19 } },
      options: { placement: { type: "focused" } },
    });
    assert.equal(toasts.filter((item) => item.msg === tZh("openedInTargetWorkspace")).length, 2);
    assert.equal(errors.length, 0);
    cardHarness.cleanup();
    treeHarness.cleanup();
  }

  {
    toasts.length = 0;
    errors.length = 0;
    const eventLog = [];
    let activeTabId = "tab-chat-child-cross-1";
    let nextTabSeq = 0;
    const pendingFocusResolvers = [];
    const { cardHarness, treeHarness, mod, treeMod } = createResultCardFixture({
      parentWorkspaceId: "ws-parent",
      parentLabels: {},
    });
    const asyncClient = {
      composers: (selector) => {
        eventLog.push({ kind: "composers", selector });
        return [
          {
            focus: () => {
              eventLog.push({ kind: "composer.focus.start", agentId: selector.agentId });
              return new Promise((resolve) => {
                pendingFocusResolvers.push(() => {
                  activeTabId = "tab-chat-child-cross-1";
                  eventLog.push({ kind: "composer.focus.resolved", activeTabId });
                  resolve();
                });
              });
            },
          },
        ];
      },
      workspaceLayout: (wsId) => ({
        open: (target, options) => {
          nextTabSeq += 1;
          const tabId = `tab-${target.panelId}-${nextTabSeq}`;
          activeTabId = tabId;
          eventLog.push({ kind: "layout.open", wsId, panelId: target.panelId, tabId, options });
          return { paneId: "pane-main", tabId };
        },
        focus: (tabId) => {
          activeTabId = tabId;
          eventLog.push({ kind: "layout.focus", wsId, tabId });
        },
        explorer: { hide() {}, show() {} },
      }),
    };
    const ResultCard = mod.createSubagentResultCard(asyncClient);
    cardHarness.resetRender();
    const batchElem = ResultCard({
      agentId: "root-l0",
      host: { id: "host-cross", label: "Local" },
      theme: { colors: {} },
      layout: { compact: false, platform: "web" },
      timestamp: new Date("2026-12-28T00:00:00.000Z"),
      item: { type: "plugin", kind: "subagent-result", version: 1, data: crossWorkspaceData },
    });
    const renderTree = () => {
      treeHarness.resetRender();
      return collectNodes(treeMod.BatchTreeCard(batchElem.props), [], { expandFunctions: true });
    };

    // Diff click: composer.focus starts BEFORE layout.open, and resolving focus restores paseo/diff tab
    const nodes1 = renderTree();
    nodes1.find((n) => n.props?.testID === "matter-completion-evidence-diff-child-cross-1").props.onPress();
    const diffStartIdx = eventLog.findIndex((e) => e.kind === "composer.focus.start");
    const diffOpenIdx = eventLog.findIndex((e) => e.kind === "layout.open" && e.panelId === "paseo/diff");
    assert.ok(diffStartIdx >= 0 && diffOpenIdx > diffStartIdx, "composer.focus must start before targetLayout.open");
    assert.equal(activeTabId, "tab-paseo/diff-1");
    pendingFocusResolvers.shift()();
    await flush();
    assert.equal(
      activeTabId,
      "tab-paseo/diff-1",
      "resolving async composer.focus() must not overwrite active paseo/diff tab",
    );

    // File click: same guarantee for paseo/file
    eventLog.length = 0;
    nodes1.find((n) => n.props?.testID === "matter-completion-evidence-files-toggle-child-cross-1").props.onPress();
    const nodes2 = renderTree();
    nodes2.find((n) => n.props?.testID === "matter-completion-evidence-file-child-cross-1-0").props.onPress();
    const fileStartIdx = eventLog.findIndex((e) => e.kind === "composer.focus.start");
    const fileOpenIdx = eventLog.findIndex((e) => e.kind === "layout.open" && e.panelId === "paseo/file");
    assert.ok(fileStartIdx >= 0 && fileOpenIdx > fileStartIdx, "composer.focus must start before targetLayout.open");
    assert.equal(activeTabId, "tab-paseo/file-2");
    pendingFocusResolvers.shift()();
    await flush();
    assert.equal(
      activeTabId,
      "tab-paseo/file-2",
      "resolving async composer.focus() must not overwrite active paseo/file tab",
    );
    assert.equal(errors.length, 0);
    cardHarness.cleanup();
    treeHarness.cleanup();
  }

  // 1b. L1 lead parent session -> workspaceId is ws-parent, completeMatter is false (also return uses ws-parent)
  {
    rpcCalls.length = 0;
    const { cardHarness, treeHarness, mod, treeMod, client } = createResultCardFixture({
      parentWorkspaceId: "ws-parent",
      parentLabels: { "matter.role": "lead" },
    });
    const ResultCard = mod.createSubagentResultCard(client);
    cardHarness.resetRender();
    const batchElem = ResultCard({
      agentId: "lead-l1",
      host: { id: "host-cross", label: "Local" },
      theme: { colors: {} },
      layout: { compact: false, platform: "web" },
      timestamp: new Date("2026-12-28T00:00:00.000Z"),
      item: { type: "plugin", kind: "subagent-result", version: 1, data: crossWorkspaceData },
    });
    const renderTree = () => {
      treeHarness.resetRender();
      return collectNodes(treeMod.BatchTreeCard(batchElem.props), [], { expandFunctions: true });
    };
    const nodes = renderTree();
    nodes.find((n) => n.props?.testID === "matter-completion-accept").props.onPress();
    await flush();
    assert.deepEqual(rpcCalls.at(-1), {
      workspaceId: "ws-parent",
      agentId: "child-cross-1",
      matterId: "m-cross-1",
      resultId: "res-cross-1",
      decision: "accepted",
      completeMatter: false,
    });

    // Also verify matterId === parentAgentId sets completeMatter: false even without parentRole label
    const byMatterIdTarget = mod.resolveCompletionAcceptanceTarget(
      { ...crossWorkspaceData, matterId: "lead-l1" },
      [{ ...crossWorkspaceData, matterId: "lead-l1" }],
      { currentWorkspaceId: "ws-parent", parentRole: null, parentAgentId: "lead-l1" },
    );
    assert.deepEqual(byMatterIdTarget, {
      workspaceId: "ws-parent",
      agentId: "child-cross-1",
      matterId: "lead-l1",
      resultId: "res-cross-1",
      completeMatter: false,
    });

    // And return-for-evidence also sends parent workspaceId
    rpcCalls.length = 0;
    const returnHarness = createHookHarness();
    const returnMod = loadClientModule("client/matter/completion-card.tsx", "BatchTreeCard", {
      react: returnHarness.react,
      "../../shared/matter-contracts": {
        MATTER_PANEL_ID,
        boardAcceptDeliverableRpc: async (input) => {
          rpcCalls.push(input);
          return { workspaceId: input.workspaceId, matters: [] };
        },
      },
      "@getpaseo/plugin/client": { useRpc: (rpc) => rpc, useTranslation: () => ({ t: tZh }) },
      "@getpaseo/plugin/client/ui": { Icon: "Icon", TextInput: "TextInput", useToast: () => ({ show() {}, error() {} }) },
      "../icons": { companionIcons: {} },
      "../status/comet-border": { isDarkTheme: () => false },
      "./execution-panel-elements": { AgentMetadata: "AgentMetadata", panelColors: () => ({ marks: {} }) },
    });
    const renderReturn = () => {
      returnHarness.resetRender();
      return collectNodes(returnMod.BatchTreeCard(batchElem.props), [], { expandFunctions: true });
    };
    renderReturn().find((n) => n.props?.testID === "matter-completion-return-toggle").props.onPress();
    renderReturn().find((n) => n.props?.testID === "matter-completion-return-input").props.onChangeText("补齐回归测试");
    renderReturn().find((n) => n.props?.testID === "matter-completion-return-submit").props.onPress();
    await flush();
    assert.deepEqual(rpcCalls.at(-1), {
      workspaceId: "ws-parent",
      agentId: "child-cross-1",
      matterId: "m-cross-1",
      resultId: "res-cross-1",
      decision: "returned",
      note: "补齐回归测试",
    });
    returnHarness.cleanup();
    cardHarness.cleanup();
    treeHarness.cleanup();
  }
});

test("Task C1: board-panel & subagent-tree approvals prefer boardRespondPermissionRpc with exact label/description and fall back safely when RPC is unavailable/unregistered", async () => {
  const request = {
    id: "perm-99",
    name: "Bash",
    title: "Run tests",
    description: "Execute unit test suite",
    kind: "tool",
    input: { command: "npm test" },
    detail: { type: "shell", command: "npm test" },
  };
  const colors = {
    permission: "#854009",
    permissionInk: "#ffffff",
    error: "#991b1b",
    running: "#3730a3",
    muted: "#535c6c",
    text: "#111111",
    marks: { permission: "#a54a08", error: "#bd2525", running: "#4338ca", done: "#08785b" },
  };

  // 1. board-panel Approval prefers boardRespondPermissionRpc
  {
    const rpcCalls = [];
    const directCalls = [];
    const toasts = [];
    const errors = [];
    let pending = [request];
    let rpcImpl = async (input) => {
      rpcCalls.push(input);
      pending = [];
      return { ok: true };
    };
    const handle = {
      refresh: async () => ({ agent: { id: "child-1", workspaceId: "ws-1", pendingPermissions: pending } }),
      respondToPermission: async (payload) => {
        directCalls.push(payload);
        pending = [];
      },
    };
    const harness = createHookHarness();
    const mod = loadClientModule("client/matter/board-panel.tsx", "Approval, submitApproval, sampleBoardApproval", {
      react: harness.react,
      "../../shared/matter-contracts": {
        MATTER_PANEL_ID,
        boardRespondPermissionRpc: (input) => rpcImpl(input),
      },
      "@getpaseo/plugin/client": {
        useRpc: (rpc) => rpc,
        usePaseo: () => ({ agents: { ref: () => handle } }),
        useAgent: (_id, select) =>
          select({
            id: "child-1",
            hostId: "h1",
            workspaceId: "ws-1",
            ref: { id: "child-1", hostId: "h1" },
            lastActivityAt: "2026-12-27T00:00:00.000Z",
          }),
        useTranslation: () => ({ t: tZh }),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        useToast: () => ({ show: (msg, opts) => toasts.push({ msg, opts }), error: (msg) => errors.push(msg) }),
      },
      "../icons": { companionIcons: {} },
      "../status/comet-border": { isDarkTheme: () => false },
      "./execution-panel-elements": { Action: "Action", agentRowHeight: 32, panelColors: () => colors },
    });

    const card = {
      agentId: "lead-1",
      workspaceId: "ws-1",
      title: "Lead",
      archived: false,
      subagents: [{ agentId: "child-1", title: "Child", pendingPermissionCount: 1 }],
      attentions: [
        {
          agentId: "child-1",
          agentTitle: "Child",
          source: "subagent_permission",
          permissionId: "perm-99",
          detail: "Execute unit test suite",
          summaryMessage: { key: "subagentPermissionSummary", values: { title: "Child", label: "Run tests" } },
        },
      ],
    };
    const submitted = new Set();
    const render = () => {
      harness.resetRender();
      return mod.Approval({
        card,
        id: "child-1",
        hostId: "h1",
        workspaceId: "ws-1",
        colors,
        busy: false,
        connected: true,
        run: (fn) => void fn(),
        open() {},
        submitted,
      });
    };
    render();
    await flush();
    const allowBtn = collectNodes(render()).find((n) => n.props?.testID === "matter-board-approval-allow-child-1");
    assert.ok(allowBtn);
    allowBtn.props.onPress();
    await flush();
    assert.deepEqual(rpcCalls, [
      {
        workspaceId: "ws-1",
        agentId: "child-1",
        requestId: "perm-99",
        behavior: "allow",
        expectedLabel: "Run tests",
        expectedDescription: "Execute unit test suite",
      },
    ]);
    assert.deepEqual(directCalls, [], "direct respondToPermission is skipped when RPC succeeds");
    assert.deepEqual(toasts, [{ msg: tZh("panelApprovalSuccess"), opts: { variant: "success" } }]);

    // Server stale response MUST NOT fall back to direct write
    pending = [request];
    const binding = mod.sampleBoardApproval([request]);
    const staleOk = await mod.submitApproval(
      handle,
      "child-1",
      "ws-1",
      binding,
      () => true,
      "allow",
      async () => ({ ok: false, issue: "stale", error: null }),
    );
    assert.equal(staleOk, false);
    assert.deepEqual(directCalls, [], "stale RPC result must not double-submit via direct fallback");

    // Unregistered RPC error falls back cleanly to direct respondToPermission
    const fallbackOk = await mod.submitApproval(
      handle,
      "child-1",
      "ws-1",
      binding,
      () => true,
      "deny",
      async () => {
        throw new Error("RPC matter.board.respond-permission is not registered");
      },
    );
    assert.equal(fallbackOk, true);
    assert.deepEqual(directCalls, [{ requestId: "perm-99", response: { behavior: "deny" } }]);
    harness.cleanup();
  }

  // 2. subagent-tree Panel prefers boardRespondPermissionRpc with raw label/description (NOT concatenated binding.detail) & falls back on unregistered RPC
  {
    const rpcCalls = [];
    const directCalls = [];
    const shown = [];
    const errors = [];
    let pending = [request];
    let rpcImpl = async (input) => {
      rpcCalls.push(input);
      pending = [];
      return { ok: true };
    };
    const harness = createHookHarness();
    const mod = loadClientModule("client/matter/subagent-tree.tsx", "Panel, AgentLine", {
      react: harness.react,
      "../../shared/matter-contracts": {
        MATTER_PANEL_ID,
        boardRespondPermissionRpc: (input) => rpcImpl(input),
      },
      "@getpaseo/plugin/client": {
        useRpc: (rpc) => rpc,
        usePaseo: () => ({
          agents: {
            ref: () => ({
              refresh: async () => ({ agent: { id: "w-1", workspaceId: "ws-1", pendingPermissions: pending } }),
              respondToPermission: async (payload) => {
                directCalls.push(payload);
                pending = [];
              },
              timeline: { refetch: async () => ({ entries: [], agent: { id: "w-1", workspaceId: "ws-1", pendingPermissions: pending } }) },
            }),
          },
        }),
        useAgent: () => null,
        useAgents: () => [],
        useTranslation: () => ({ locale: "zh-CN", t: tZh }),
      },
      "@getpaseo/plugin/client/ui": {
        ScrollView: "ScrollView",
        useToast: () => ({
          show: (msg, opts) => shown.push({ msg, opts }),
          error: (msg) => errors.push(msg),
        }),
      },
      "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false },
      "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true, enableSubagentTree: true }) },
      "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, driver: null }) },
      "./execution-panel-elements": {
        Action: "Action",
        AgentRow: "AgentRow",
        ElapsedTotal: "ElapsedTotal",
        SectionHeader: "SectionHeader",
        Segments: "Segments",
        TaskList: "TaskList",
        compactAgentRowHeight: 44,
        panelColors: () => colors,
      },
      "./execution-timeline": { createChildSampler: () => ({ request() {}, dispose() {} }), observeSubtasks: () => () => {} },
      "./shared-clock": { useSharedSecondClock: () => Date.now() },
    });

    const localRow = {
      id: "w-1",
      parentId: "root",
      depth: 1,
      workspaceId: "ws-1",
      title: "Worker 1",
      tone: "permission",
      createdAtMs: 1,
      observedAtMs: 1,
      provider: "codex",
      model: null,
      modeId: null,
      archived: false,
    };
    const panelEl = mod.Panel({
      client: { workspaceLayout: () => ({ get: () => ({ panes: [], tabs: [] }), open() {} }) },
      workspaceId: "ws-1",
      agentId: "root",
      selfTitle: "Root",
      theme: { colors: {} },
      layout: { compact: false },
      tasks: { tasks: [], doneCount: 0, hasUnfinished: false, tracker: {} },
      rows: [localRow],
      byId: new Map(),
      approvals: new Map([["w-1", { agentId: "w-1", permissionId: "perm-99", source: "subagent_permission", summary: "Run tests" }]]),
      refs: new Map([["w-1", { id: "w-1", hostId: "h1" }]]),
      foreground: new Set(["w-1"]),
    });
    const line = collectNodes(panelEl).find((n) => n.type === mod.AgentLine);
    const binding = executionModel.sampleApproval([request]);
    assert.match(binding.detail, /·/, "binding.detail is concatenated display string");
    await line.props.allow("w-1", binding, () => true, () => {}, "allow");
    assert.deepEqual(rpcCalls, [
      {
        workspaceId: "ws-1",
        agentId: "w-1",
        requestId: "perm-99",
        behavior: "allow",
        expectedLabel: "Run tests",
        expectedDescription: "Execute unit test suite",
      },
    ]);
    assert.notEqual(rpcCalls[0].expectedDescription, binding.detail);
    assert.deepEqual(directCalls, []);
    assert.equal(errors.length, 0);
    assert.equal(shown.length, 1);

    // Unregistered RPC on a fresh request falls back smoothly to direct respondToPermission
    const request2 = { ...request, id: "perm-100" };
    pending = [request2];
    rpcImpl = async () => {
      throw new Error("Method not found: matter.board.respond-permission");
    };
    const panelEl2 = mod.Panel({
      client: { workspaceLayout: () => ({ get: () => ({ panes: [], tabs: [] }), open() {} }) },
      workspaceId: "ws-1",
      agentId: "root",
      selfTitle: "Root",
      theme: { colors: {} },
      layout: { compact: false },
      tasks: { tasks: [], doneCount: 0, hasUnfinished: false, tracker: {} },
      rows: [localRow],
      byId: new Map(),
      approvals: new Map([["w-1", { agentId: "w-1", permissionId: "perm-100", source: "subagent_permission", summary: "Run tests" }]]),
      refs: new Map([["w-1", { id: "w-1", hostId: "h1" }]]),
      foreground: new Set(["w-1"]),
    });
    const line2 = collectNodes(panelEl2).find((n) => n.type === mod.AgentLine);
    await line2.props.allow("w-1", executionModel.sampleApproval([request2]), () => true, () => {}, "deny");
    assert.deepEqual(directCalls, [{ requestId: "perm-100", response: { behavior: "deny" } }]);

    // CR Regression P2: RPC returning { ok: false, issue: "actionFailed", error: "no handler for downstream tool" }
    // MUST NOT fall back to handle.respondToPermission (no double-write).
    const request3 = { ...request, id: "perm-101" };
    pending = [request3];
    directCalls.length = 0;
    errors.length = 0;
    let openedCount = 0;
    rpcImpl = async (input) => {
      rpcCalls.push(input);
      return { ok: false, issue: "actionFailed", error: "no handler for downstream tool" };
    };
    const panelEl3 = mod.Panel({
      client: { workspaceLayout: () => ({ get: () => ({ panes: [], tabs: [] }), open() {} }) },
      workspaceId: "ws-1",
      agentId: "root",
      selfTitle: "Root",
      theme: { colors: {} },
      layout: { compact: false },
      tasks: { tasks: [], doneCount: 0, hasUnfinished: false, tracker: {} },
      rows: [localRow],
      byId: new Map(),
      approvals: new Map([["w-1", { agentId: "w-1", permissionId: "perm-101", source: "subagent_permission", summary: "Run tests" }]]),
      refs: new Map([["w-1", { id: "w-1", hostId: "h1" }]]),
      foreground: new Set(["w-1"]),
    });
    const line3 = collectNodes(panelEl3).find((n) => n.type === mod.AgentLine);
    await line3.props.allow("w-1", executionModel.sampleApproval([request3]), () => true, () => { openedCount += 1; }, "allow");
    assert.deepEqual(directCalls, [], "actionFailed RPC response whose error matches 'no handler' must never trigger fallback respondToPermission");
    assert.deepEqual(errors, [tZh("panelApprovalFailed")]);
    assert.equal(openedCount, 1);

    // Also verify stale RPC response does not fall back to direct respondToPermission
    const request4 = { ...request, id: "perm-102" };
    pending = [request4];
    errors.length = 0;
    openedCount = 0;
    rpcImpl = async (input) => {
      rpcCalls.push(input);
      return { ok: false, issue: "stale", error: null };
    };
    const panelEl4 = mod.Panel({
      client: { workspaceLayout: () => ({ get: () => ({ panes: [], tabs: [] }), open() {} }) },
      workspaceId: "ws-1",
      agentId: "root",
      selfTitle: "Root",
      theme: { colors: {} },
      layout: { compact: false },
      tasks: { tasks: [], doneCount: 0, hasUnfinished: false, tracker: {} },
      rows: [localRow],
      byId: new Map(),
      approvals: new Map([["w-1", { agentId: "w-1", permissionId: "perm-102", source: "subagent_permission", summary: "Run tests" }]]),
      refs: new Map([["w-1", { id: "w-1", hostId: "h1" }]]),
      foreground: new Set(["w-1"]),
    });
    const line4 = collectNodes(panelEl4).find((n) => n.type === mod.AgentLine);
    await line4.props.allow("w-1", executionModel.sampleApproval([request4]), () => true, () => { openedCount += 1; }, "deny");
    assert.deepEqual(directCalls, [], "stale RPC response must never trigger fallback respondToPermission");
    assert.deepEqual(shown.at(-1), { msg: tZh("boardStale"), opts: { variant: "info" } });
    assert.deepEqual(errors, []);
    assert.equal(openedCount, 0);
    harness.cleanup();
  }
});

test("Task C2: compareGlobalInboxEntries orders strictly by approval > error > decision > review", () => {
  const storeMod = loadClientModule("client/matter/global-inbox-store.tsx", "", {
    react: { useEffect() {}, useMemo: (fn) => fn(), useRef: (v) => ({ current: v }), useState: (v) => [v, () => {}] },
    "@getpaseo/plugin/client": {
      useRpc: () => () => {},
      useSubscription: () => ({ status: "live" }),
      useWorkspace: () => "h1",
    },
  });
  const entries = [
    { hostId: "h1", item: { itemId: "rev-new", kind: "review", updatedAt: "2026-12-28T10:00:00.000Z" } },
    { hostId: "h1", item: { itemId: "dec-new", kind: "decision", updatedAt: "2026-12-28T09:00:00.000Z" } },
    { hostId: "h1", item: { itemId: "err-old", kind: "error", updatedAt: "2026-12-28T08:00:00.000Z" } },
    { hostId: "h1", item: { itemId: "app-oldest", kind: "approval", updatedAt: "2026-12-28T07:00:00.000Z" } },
    { hostId: "h1", item: { itemId: "err-newer", kind: "error", updatedAt: "2026-12-28T08:30:00.000Z" } },
  ];
  entries.sort(storeMod.compareGlobalInboxEntries);
  assert.deepEqual(
    entries.map((entry) => [entry.item.kind, entry.item.itemId]),
    [
      ["approval", "app-oldest"],
      ["error", "err-newer"],
      ["error", "err-old"],
      ["decision", "dec-new"],
      ["review", "rev-new"],
    ],
  );
});

test("Task C3: matterMessages en and zh-CN keep 100% key and {{...}} interpolation symmetry including v1.3 keys", () => {
  const en = matterMessages.resources.en;
  const zh = matterMessages.resources["zh-CN"];
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const extractPlaceholders = (text) => (text.match(/\{\{[^}]+\}\}/g) ?? []).sort();
  for (const key of Object.keys(en)) {
    assert.deepEqual(
      extractPlaceholders(en[key]),
      extractPlaceholders(zh[key]),
      `interpolation mismatch for key "${key}"`,
    );
  }
  for (const requiredKey of [
    "evidenceViewDiff",
    "evidenceOpenFile",
    "openEvidenceFileError",
    "openEvidenceDiffError",
    "completionAccept",
    "completionAccepted",
    "completionReturned",
    "completionReturnCancel",
    "completionReturnSubmit",
    "acceptDeliverableError",
  ]) {
    assert.ok(requiredKey in en, `missing en key ${requiredKey}`);
    assert.ok(requiredKey in zh, `missing zh-CN key ${requiredKey}`);
  }
  assert.equal(tEn("evidenceViewDiff"), "View Diff");
  assert.equal(tZh("evidenceViewDiff"), "查看 Diff");
  assert.equal(tEn("evidenceOpenFile", { path: "src/a.ts" }), "Open file src/a.ts");
  assert.equal(tZh("evidenceOpenFile", { path: "src/a.ts" }), "打开文件 src/a.ts");
});
