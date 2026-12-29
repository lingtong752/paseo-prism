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
} from "../client/matter/open-agent.ts";
import * as matterModel from "../client/matter/model.ts";
import * as executionModel from "../client/matter/execution-panel-model.ts";
import * as sorting from "../client/matter/sort-order.ts";
import * as filters from "../client/matter/done-filter.ts";
import * as generated from "../client/matter/generated-message.ts";
import * as state from "../shared/matter-state.ts";
import * as summary from "../shared/matter-summary.ts";
import * as timing from "../shared/matter-timing.ts";
import * as domain from "../shared/matter-domain.ts";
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

function flattenStyle(style) {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return typeof style === "object" ? style : {};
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
    "../../shared/matter-state": state,
    "../../shared/matter-summary": summary,
    "../../shared/matter-timing": timing,
    "../../shared/matter-domain": domain,
    "../../shared/matter-contracts": { MATTER_PANEL_ID },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": {
      Platform: { OS: "web", select: (obj) => obj.web ?? obj.default },
      PixelRatio: { getFontScale: () => 1 },
      AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
      Animated: {
        Value: class { constructor(v) { this.v = v; } setValue(v) { this.v = v; } },
        View: "AnimatedView",
        timing: () => ({ start() {}, stop() {} }),
        delay: () => ({}),
        sequence: () => ({}),
        loop: () => ({ start() {}, stop() {} }),
      },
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

test("i18n: messages.ts keeps en and zh-CN keys and {{...}} interpolations 100% aligned including v1.1/v1.2 keys", () => {
  const en = matterMessages.resources.en;
  const zh = matterMessages.resources["zh-CN"];
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const placeholders = (text) => (text.match(/\{\{[^}]+\}\}/g) ?? []).sort();
  for (const key of Object.keys(en)) {
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), `interpolation mismatch for ${key}`);
  }
  assert.equal(tZh("panelDeny"), "拒绝");
  assert.equal(tEn("panelDeny"), "Deny");
  assert.match(tZh("stopMatterPartial", { stopped: 2, failed: 1 }), /2.*1/);
  assert.match(tEn("stopMatterPartial", { stopped: 2, failed: 1 }), /2.*1/);
  assert.equal(tZh("evidenceVerifiedPassed"), "通过");
  assert.equal(tZh("evidenceVerifiedFailed"), "失败");
  assert.equal(tZh("evidenceVerifiedUnverified"), "未验证");
  assert.equal(tZh("returnForEvidence"), "退回补证");
});

test("Delivery 1: board handleStopMatter collects expectedTurns and differentiates partial/failed/skipped/full stop toasts", async () => {
  const harness = createHookHarness();
  const stopCalls = [];
  const shown = [];
  const errors = [];
  let stopResponse = { ok: true, stoppedCount: 2, failedCount: 0, skippedCount: 0, stoppedAgentIds: ["lead-1", "w-run"] };

  const card = {
    workspaceId: "ws",
    agentId: "lead-1",
    matterId: "m-1",
    title: "Stop Guard Task",
    status: "working",
    agentStatus: "running",
    turnId: "turn-lead",
    hasRunningDescendant: true,
    archived: false,
    hidden: false,
    subagents: [],
    batchMembers: [
      { agentId: "w-run", title: "Running Worker", status: "running", turnId: "turn-w1", pendingPermissionCount: 0, archived: false, provider: "codex", model: null },
      { agentId: "w-init", title: "Init Worker", status: "initializing", turnId: "turn-w2", pendingPermissionCount: 0, archived: false, provider: "codex", model: null },
      { agentId: "w-idle", title: "Idle Worker", status: "idle", turnId: "turn-w3", pendingPermissionCount: 0, archived: false, provider: "codex", model: null },
      { agentId: "w-noturn", title: "No Turn Worker", status: "running", turnId: null, pendingPermissionCount: 0, archived: false, provider: "codex", model: null },
    ],
    attentions: [],
    createdAt: "2026-12-26T00:00:00.000Z",
    lastActivityAt: "2026-12-26T00:00:00.000Z",
  };

  const mod = loadClientModule("client/matter/board-panel.tsx", "collectExpectedTurns", {
    react: harness.react,
    "../../shared/matter-contracts": {
      boardGetRpc: async () => ({ matters: [card] }),
      boardStopMatterRpc: async (input) => {
        stopCalls.push(input);
        return stopResponse;
      },
    },
    "../icons": { companionIcons: {} },
    "@getpaseo/plugin/client": {
      useRpc: (rpc) => rpc,
      useTranslation: () => ({ t: tZh }),
      useWorkspaceLayout: () => null,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      useToast: () => ({
        show: (msg, opts) => shown.push({ msg, opts }),
        error: (msg) => errors.push(msg),
      }),
    },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({}) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "./board-store": {
      useSharedWorkspaceBoard: () => ({
        snapshot: { summary: { visibleCount: 1, workingCount: 1 }, matters: [card] },
        connectionStatus: "live",
        status: "ready",
        driver: null,
      }),
    },
  });

  assert.deepEqual(mod.collectExpectedTurns(card), {
    "lead-1": "turn-lead",
    "w-run": "turn-w1",
    "w-init": "turn-w2",
  });

  const Panel = mod.createMatterBoardPanel({ i18n: { t: (_m, key, values) => tZh(key, values) } });
  const renderCardProps = () => {
    harness.resetRender();
    const outer = Panel({
      workspaceId: "ws",
      host: { id: "h1" },
      theme: { colors: {} },
      layout: { platform: "web", compact: false },
    });
    const inner = outer.type(outer.props);
    return collectNodes(inner).find((node) => node.props?.card?.agentId === "lead-1").props;
  };

  // Trigger 2-step stop: full success
  renderCardProps().onStopMatter();
  renderCardProps().onStopMatter();
  await flush();
  assert.deepEqual(stopCalls[0], {
    workspaceId: "ws",
    agentId: "lead-1",
    matterId: "m-1",
    expectedTurns: { "lead-1": "turn-lead", "w-run": "turn-w1", "w-init": "turn-w2" },
  });
  assert.deepEqual(shown, [{ msg: tZh("stoppedMatter", { count: 2 }), opts: { variant: "info" } }]);
  assert.deepEqual(errors, []);

  // Partial failure (stoppedCount > 0 && failedCount > 0) -> toast.error(stopMatterPartial)
  shown.length = 0;
  errors.length = 0;
  stopResponse = { ok: false, stoppedCount: 1, failedCount: 2, skippedCount: 0, stoppedAgentIds: ["w-run"] };
  renderCardProps().onStopMatter();
  renderCardProps().onStopMatter();
  await flush();
  assert.deepEqual(errors, [tZh("stopMatterPartial", { stopped: 1, failed: 2 })]);
  assert.deepEqual(shown, []);

  // Complete failure (stoppedCount === 0 && !ok) -> toast.error(stopMatterError)
  errors.length = 0;
  stopResponse = { ok: false, stoppedCount: 0, failedCount: 2, skippedCount: 0, stoppedAgentIds: [] };
  renderCardProps().onStopMatter();
  renderCardProps().onStopMatter();
  await flush();
  assert.deepEqual(errors, [tZh("stopMatterError")]);

  // All skipped (stoppedCount === 0 && skippedCount > 0) -> toast.show(stopMatterSkipped, info), NOT stoppedMatter
  shown.length = 0;
  errors.length = 0;
  stopResponse = { ok: true, stoppedCount: 0, failedCount: 0, skippedCount: 3, stoppedAgentIds: [] };
  renderCardProps().onStopMatter();
  renderCardProps().onStopMatter();
  await flush();
  assert.deepEqual(errors, []);
  assert.deepEqual(shown, [{ msg: tZh("stopMatterSkipped"), opts: { variant: "info" } }]);

  harness.cleanup();
});

test("Delivery 2: openMatterAgentFromClient notifies onError on sync failure, async reject, and timeout without duplicates; subagent-tree & completion-card wire toast safely", async () => {
  // 2a. Sync failure (!layoutOpened && !fallbackUsed)
  let syncErrors = 0;
  const syncRes = openMatterAgentFromClient(
    {
      workspaceLayout: () => {
        throw new Error("unhydrated");
      },
      composers: () => [],
    },
    {
      targetAgentId: "a1",
      targetWorkspaceId: "ws-remote",
      currentWorkspaceId: "ws-local",
      onError: () => {
        syncErrors += 1;
      },
    },
  );
  assert.deepEqual(syncRes, { ok: false, fallbackUsed: false });
  assert.equal(syncErrors, 1);

  // 2b. Async rejection from composer.focus()
  let rejectErrors = 0;
  const rejectRes = openMatterAgentFromClient(
    {
      workspaceLayout: () => {
        throw new Error("unhydrated");
      },
      composers: () => [{ focus: () => Promise.reject(new Error("focus rejected")) }],
    },
    {
      targetAgentId: "a2",
      targetWorkspaceId: "ws-remote",
      currentWorkspaceId: "ws-local",
      timeoutMs: 200,
      onError: () => {
        rejectErrors += 1;
      },
    },
  );
  assert.deepEqual(rejectRes, { ok: true, fallbackUsed: true });
  await flush();
  assert.equal(rejectErrors, 1);

  // 2c. Timeout when composer.focus() hangs, followed by late reject -> onError fires exactly once
  let timeoutErrors = 0;
  let rejectLate;
  const hangingPromise = new Promise((_resolve, reject) => {
    rejectLate = reject;
  });
  const timeoutRes = openMatterAgentFromClient(
    {
      workspaceLayout: () => {
        throw new Error("unhydrated");
      },
      composers: () => [{ focus: () => hangingPromise }],
    },
    {
      targetAgentId: "a3",
      targetWorkspaceId: "ws-remote",
      currentWorkspaceId: "ws-local",
      timeoutMs: 25,
      onError: () => {
        timeoutErrors += 1;
      },
    },
  );
  assert.deepEqual(timeoutRes, { ok: true, fallbackUsed: true });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(timeoutErrors, 1);
  rejectLate(new Error("too late"));
  await flush();
  assert.equal(timeoutErrors, 1);

  // 2d. Resolve before timeout does not fire onError
  let resolveErrors = 0;
  openMatterAgentFromClient(
    {
      workspaceLayout: () => {
        throw new Error("unhydrated");
      },
      composers: () => [{ focus: () => Promise.resolve() }],
    },
    {
      targetAgentId: "a4",
      targetWorkspaceId: "ws-remote",
      currentWorkspaceId: "ws-local",
      timeoutMs: 30,
      onError: () => {
        resolveErrors += 1;
      },
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(resolveErrors, 0);

  // 2e. subagent-tree wires toast.error(t("openAgentError")) and tolerates missing useToast
  const treeErrors = [];
  const treeUi = loadClientModule("client/matter/subagent-tree.tsx", "Panel, AgentLine", {
    react: createHookHarness().react,
    "@getpaseo/plugin/client": {
      usePaseo: () => ({ agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }) } }),
      useAgent: () => null,
      useAgents: () => [],
      useTranslation: () => ({ locale: "zh-CN", t: tZh }),
    },
    "@getpaseo/plugin/client/ui": {
      ScrollView: "ScrollView",
      useToast: () => ({ show() {}, error: (msg) => treeErrors.push(msg) }),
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
      panelColors: () => ({ marks: {} }),
    },
    "./execution-timeline": { createChildSampler: () => ({ request() {}, dispose() {} }), observeSubtasks: () => () => {} },
    "./open-agent": { openMatterAgentFromClient, openMatterAgentInMainPane },
    "./shared-clock": { useSharedSecondClock: () => Date.now() },
  });
  const treeNode = treeUi.Panel({
    client: {
      workspaceLayout: () => {
        throw new Error("unhydrated");
      },
      composers: () => [],
    },
    workspaceId: "ws-local",
    agentId: "root",
    selfTitle: "Root",
    theme: { colors: {} },
    layout: { compact: false },
    tasks: { tasks: [], doneCount: 0, hasUnfinished: false, tracker: {} },
    rows: [
      {
        id: "w-remote",
        parentId: "root",
        depth: 1,
        workspaceId: "ws-remote",
        title: "Remote Worker",
        tone: "running",
        createdAtMs: 1,
        observedAtMs: 1,
        provider: "codex",
        model: null,
        modeId: null,
        archived: false,
      },
    ],
    byId: new Map(),
    approvals: new Map(),
    refs: new Map([["w-remote", { id: "w-remote", hostId: "h1" }]]),
    foreground: new Set(),
  });
  const line = collectNodes(treeNode).find((node) => node.type === treeUi.AgentLine);
  line.props.open();
  assert.deepEqual(treeErrors, [tZh("openAgentError")]);

  // 2f. completion-card wires toast.error(t("openAgentError")) and tolerates missing useToast
  const completionErrors = [];
  const compUi = loadClientModule("client/matter/completion-card.tsx", "BatchTreeCard", {
    react: createHookHarness().react,
    "@getpaseo/plugin/client": {
      useAgent: () => "ws-local",
      useAgents: () => [],
      usePaseo: () => ({ agents: { ref: () => ({ send: async () => {} }) } }),
      useTranslation: () => ({ t: tZh }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      useToast: () => ({ show() {}, error: (msg) => completionErrors.push(msg) }),
    },
    "../icons": { companionIcons: {} },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { isDarkTheme: () => false },
    "./execution-panel-elements": { AgentMetadata: "AgentMetadata", panelColors: () => ({ marks: {} }) },
    "./open-agent": { openMatterAgentFromClient, openMatterAgentInMainPane },
  });
  const entry = {
    agentId: "child-remote",
    workspaceId: "ws-remote",
    title: "Remote Child",
    provider: "codex",
    model: null,
    outcome: "completed",
    headline: "Done",
    excerpt: "Done",
    finishedAt: "2026-12-26T00:00:00.000Z",
  };
  const compTree = compUi.BatchTreeCard({
    client: {
      workspaceLayout: () => {
        throw new Error("unhydrated");
      },
      composers: () => [],
    },
    data: entry,
    entries: [entry],
    theme: { colors: {} },
    compact: false,
    currentWorkspaceId: "ws-local",
  });
  const titleBtn = collectNodes(compTree).find((n) => n.props?.testID === "matter-result-title-child-remote");
  titleBtn.props.onPress();
  assert.deepEqual(completionErrors, [tZh("openAgentError")]);

  // Legacy completion-card load without useToast mocked at all does not throw
  const legacyCompUi = loadClientModule("client/matter/completion-card.tsx", "BatchTreeCard", {
    react: createHookHarness().react,
    "@getpaseo/plugin/client": { useTranslation: () => ({ t: tZh }) },
    "@getpaseo/plugin/client/ui": { Icon: "Icon" },
    "../icons": { companionIcons: {} },
    "../status/comet-border": { isDarkTheme: () => false },
    "./execution-panel-elements": { AgentMetadata: "AgentMetadata", panelColors: () => ({ marks: {} }) },
    "./open-agent": { openMatterAgentFromClient, openMatterAgentInMainPane },
  });
  const legacyTree = legacyCompUi.BatchTreeCard({
    client: { workspaceLayout: () => { throw new Error("unhydrated"); }, composers: () => [] },
    data: entry,
    entries: [entry],
    theme: { colors: {} },
    compact: false,
    currentWorkspaceId: "ws-local",
  });
  assert.doesNotThrow(() => {
    collectNodes(legacyTree).find((n) => n.props?.testID === "matter-result-title-child-remote").props.onPress();
  });
});

test("Delivery 3: board Approval and subagent-tree InlineApproval render allow+deny side-by-side, submit deny with refresh recheck, and keep cross-workspace rows read-only", async () => {
  const request = {
    id: "perm-1",
    name: "Bash",
    title: "Run deploy",
    description: "Run deploy script",
    kind: "tool",
    input: { command: "npm run deploy" },
    detail: { type: "shell", command: "npm run deploy" },
  };

  // 3a. board-panel submitApproval supports deny & Approval renders Allow + Deny side-by-side
  const boardHarness = createHookHarness();
  const boardToasts = [];
  const boardErrors = [];
  const boardResponses = [];
  let pendingPermissions = [request];
  const boardHandle = {
    refresh: async () => ({ agent: { id: "child-1", workspaceId: "ws", pendingPermissions } }),
    respondToPermission: async (payload) => {
      boardResponses.push(payload);
      pendingPermissions = [];
    },
  };
  const boardMod = loadClientModule("client/matter/board-panel.tsx", "Approval, submitApproval, sampleBoardApproval", {
    react: boardHarness.react,
    "@getpaseo/plugin/client": {
      usePaseo: () => ({ agents: { ref: () => boardHandle } }),
      useAgent: (_id, select) =>
        select({
          id: "child-1",
          hostId: "h1",
          workspaceId: "ws",
          ref: { id: "child-1", hostId: "h1" },
          lastActivityAt: "2026-12-26T00:00:00.000Z",
        }),
      useTranslation: () => ({ t: tZh }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      useToast: () => ({
        show: (msg, opts) => boardToasts.push({ msg, opts }),
        error: (msg) => boardErrors.push(msg),
      }),
    },
    "../icons": { companionIcons: {} },
    "../status/comet-border": { isDarkTheme: () => false },
    "./execution-panel-elements": loadClientModule("client/matter/execution-panel-elements.tsx", "", {
      react: { useState: (v) => [typeof v === "function" ? v() : v, () => {}], useEffect() {} },
      "@getpaseo/plugin/client": { useTranslation: () => ({ t: tZh }) },
      "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView" },
      "../host-compat/env": { usePrefersReducedMotion: () => true },
      "../icons": { companionIcons: {} },
      "../status/comet-border": { isDarkTheme: () => false },
    }),
  });

  // Direct submitApproval(..., "deny") verification
  const directBinding = boardMod.sampleBoardApproval([request]);
  const denyOk = await boardMod.submitApproval(boardHandle, "child-1", "ws", directBinding, () => true, "deny");
  assert.equal(denyOk, true);
  assert.deepEqual(boardResponses, [{ requestId: "perm-1", response: { behavior: "deny" } }]);

  // Mount Approval component & press Deny button
  pendingPermissions = [request];
  boardResponses.length = 0;
  const approvalCard = {
    agentId: "lead-1",
    workspaceId: "ws",
    title: "Lead",
    archived: false,
    subagents: [{ agentId: "child-1", title: "Child", pendingPermissionCount: 1 }],
    attentions: [
      {
        agentId: "child-1",
        agentTitle: "Child",
        source: "subagent_permission",
        permissionId: "perm-1",
        detail: "Run deploy script",
        summaryMessage: { key: "subagentPermissionSummary", values: { title: "Child", label: "Run deploy" } },
      },
    ],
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
  const submitted = new Set();
  const renderApproval = (connected) => {
    boardHarness.resetRender();
    return boardMod.Approval({
      card: approvalCard,
      id: "child-1",
      hostId: "h1",
      workspaceId: "ws",
      colors,
      busy: false,
      connected,
      run: (fn) => void fn(),
      open() {},
      submitted,
    });
  };
  renderApproval(true);
  await flush();
  const rendered = renderApproval(true);
  const nodes = collectNodes(rendered);
  const allowBtn = nodes.find((n) => n.props?.testID === "matter-board-approval-allow-child-1");
  const denyBtn = nodes.find((n) => n.props?.testID === "matter-board-approval-deny-child-1");
  assert.ok(allowBtn, "board Approval renders Allow button");
  assert.ok(denyBtn, "board Approval renders Deny button side-by-side");
  denyBtn.props.onPress();
  await flush();
  assert.deepEqual(boardResponses, [{ requestId: "perm-1", response: { behavior: "deny" } }]);
  assert.deepEqual(boardToasts, [{ msg: tZh("panelDenySuccess"), opts: { variant: "info" } }]);
  assert.deepEqual(boardErrors, []);

  // Disconnected / cross-workspace Approval renders neither Allow nor Deny
  const crossApprovalNodes = collectNodes(renderApproval(false));
  assert.equal(crossApprovalNodes.some((n) => n.props?.testID === "matter-board-approval-allow-child-1"), false);
  assert.equal(crossApprovalNodes.some((n) => n.props?.testID === "matter-board-approval-deny-child-1"), false);
  boardHarness.cleanup();

  // 3b. subagent-tree InlineApproval + Panel deny path + cross-workspace readOnly guard
  const treeResponses = [];
  const treeShown = [];
  let treePending = [request];
  const treeHarness = createHookHarness();
  const realElements = loadClientModule("client/matter/execution-panel-elements.tsx", "", {
    react: { useState: (v) => [typeof v === "function" ? v() : v, () => {}], useEffect() {} },
    "@getpaseo/plugin/client": { useTranslation: () => ({ t: tZh }) },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView" },
    "../host-compat/env": { usePrefersReducedMotion: () => true },
    "../icons": { companionIcons: {} },
    "../status/comet-border": { isDarkTheme: () => false },
  });
  const subTreeMod = loadClientModule("client/matter/subagent-tree.tsx", "Panel, AgentLine, InlineApproval", {
    react: treeHarness.react,
    "@getpaseo/plugin/client": {
      usePaseo: () => ({
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { id: "w-local", workspaceId: "ws", pendingPermissions: treePending } }),
            respondToPermission: async (payload) => {
              treeResponses.push(payload);
              treePending = [];
            },
            timeline: { refetch: async () => ({ entries: [], agent: { id: "w-local", workspaceId: "ws", pendingPermissions: treePending } }) },
          }),
        },
      }),
      useAgent: () => null,
      useAgents: () => [],
      useTranslation: () => ({ locale: "zh-CN", t: tZh }),
    },
    "@getpaseo/plugin/client/ui": {
      ScrollView: "ScrollView",
      useToast: () => ({ show: (msg, opts) => treeShown.push({ msg, opts }), error() {} }),
    },
    "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true, enableSubagentTree: true }) },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, driver: null }) },
    "./execution-panel-elements": realElements,
    "./execution-timeline": { createChildSampler: () => ({ request() {}, dispose() {} }), observeSubtasks: () => () => {} },
    "./open-agent": { openMatterAgentFromClient, openMatterAgentInMainPane },
    "./shared-clock": { useSharedSecondClock: () => Date.now() },
  });

  // InlineApproval renders compact Allow + Deny with hitSlop
  const inlineEvents = [];
  const inlineTree = subTreeMod.InlineApproval({
    id: "w-local",
    title: "Worker",
    binding: directBinding,
    compact: true,
    colors,
    onRespond: (behavior) => inlineEvents.push(behavior),
  });
  const inlineNodes = collectNodes(inlineTree);
  const inlineAllow = inlineNodes.find((n) => n.props?.testID === "matter-subagent-tree-allow-w-local");
  const inlineDeny = inlineNodes.find((n) => n.props?.testID === "matter-subagent-tree-deny-w-local");
  assert.ok(inlineAllow && inlineDeny, "InlineApproval renders both Allow and Deny");
  const renderedDenyPressable = realElements.Action(inlineDeny.props);
  assert.equal(renderedDenyPressable.props.hitSlop, 6, "compact inline approval buttons expose hitSlop");
  inlineAllow.props.onPress();
  inlineDeny.props.onPress();
  assert.deepEqual(inlineEvents, ["allow", "deny"]);

  // Panel wires allow(..., "deny") through refresh recheck and respondToPermission({ behavior: "deny" })
  const localRow = {
    id: "w-local",
    parentId: "root",
    depth: 1,
    workspaceId: "ws",
    title: "Local Worker",
    tone: "permission",
    createdAtMs: 1,
    observedAtMs: 1,
    provider: "codex",
    model: null,
    modeId: null,
    archived: false,
  };
  const remoteRow = {
    ...localRow,
    id: "w-remote",
    workspaceId: "ws-other",
    title: "Remote Worker",
  };
  treeHarness.resetRender();
  const panelEl = subTreeMod.Panel({
    client: { workspaceLayout: () => ({ get: () => ({ panes: [], tabs: [] }), open() {} }) },
    workspaceId: "ws",
    agentId: "root",
    selfTitle: "Root",
    theme: { colors: {} },
    layout: { compact: true },
    tasks: { tasks: [], doneCount: 0, hasUnfinished: false, tracker: {} },
    rows: [localRow, remoteRow],
    byId: new Map(),
    approvals: new Map([
      ["w-local", { agentId: "w-local", permissionId: "perm-1", source: "subagent_permission", summary: "Run deploy" }],
      ["w-remote", { agentId: "w-remote", permissionId: "perm-1", source: "subagent_permission", summary: "Run deploy" }],
    ]),
    refs: new Map([
      ["w-local", { id: "w-local", hostId: "h1" }],
      ["w-remote", { id: "w-remote", hostId: "h1" }],
    ]),
    foreground: new Set(["w-local"]),
  });
  const lineNodes = collectNodes(panelEl).filter((n) => n.type === subTreeMod.AgentLine);
  const localLine = lineNodes.find((n) => n.props.row.id === "w-local");
  const remoteLine = lineNodes.find((n) => n.props.row.id === "w-remote");
  assert.equal(localLine.props.readOnly, false);
  assert.equal(remoteLine.props.readOnly, true, "cross-workspace row stays readOnly");

  await localLine.props.allow("w-local", directBinding, () => true, () => {}, "deny");
  assert.deepEqual(treeResponses, [{ requestId: "perm-1", response: { behavior: "deny" } }]);
  assert.deepEqual(treeShown, [{ msg: tZh("panelDenySuccess"), opts: { variant: "info" } }]);

  // AgentRow compact secondLine allows wrapping so side-by-side buttons don't overflow narrow screens
  const narrowRow = realElements.AgentRow({
    row: { ...localRow, model: "gpt-5.4", modeId: "auto" },
    colors,
    compact: true,
    elapsed: "12s",
    open() {},
    action: inlineTree,
  });
  const secondLineView = narrowRow.props.children[2];
  assert.equal(flattenStyle(secondLineView.props.style).flexWrap, "wrap");
  treeHarness.cleanup();
});

test("Delivery 4: board-panel & completion-card render deliverable evidence strip, accept via boardAcceptDeliverableRpc with fallback, and support return-for-evidence except on peer aggregate cards", async () => {
  const reviewCard = {
    workspaceId: "ws",
    agentId: "lead-review",
    matterId: "m-review",
    title: "Checkout Feature",
    status: "review",
    agentStatus: "idle",
    turnId: "t-rev",
    statusChangedAt: "2026-12-26T00:00:00.000Z",
    resolutionToken: "tok-rev",
    archived: false,
    hidden: false,
    hasRunningDescendant: false,
    subagents: [],
    attentions: [],
    createdAt: "2026-12-26T00:00:00.000Z",
    lastActivityAt: "2026-12-26T00:00:00.000Z",
    results: [
      {
        resultId: "res-1",
        matterId: "m-review",
        batchId: "b-1",
        agentId: "w-1",
        workspaceId: "ws",
        title: "Worker 1",
        provider: "codex",
        model: "gpt-5.4",
        outcome: "completed",
        headline: "Implemented checkout",
        excerpt: "All tests pass",
        durationMs: 12000,
        finishedAt: "2026-12-26T00:00:00.000Z",
        evidence: {
          changedFiles: ["src/checkout.ts", "tests/checkout.test.ts"],
          commands: ["npm test"],
          testSummary: "18/18 tests passed",
          verificationStatus: "passed",
        },
        acceptanceDecision: null,
      },
    ],
    acceptance: {
      executorCount: 1,
      activeExecutorCount: 0,
      completedExecutorCount: 1,
      failedExecutorCount: 0,
      canceledExecutorCount: 0,
      batchCount: 1,
      resultCount: 1,
      wallDurationMs: 12000,
      readyForAcceptance: true,
      changedFileCount: 2,
      verificationStatus: "passed",
    },
  };

  const peerReviewCard = {
    ...reviewCard,
    agentId: "peer-group-1",
    matterId: "m-peer",
    title: "Parallel Peer Review",
    isPeerWorkerGroup: true,
    leadAgentId: null,
  };

  // 4a. Board panel with boardAcceptDeliverableRpc mocked: Accept + Return + Peer card guard + Evidence toggle
  const harness = createHookHarness();
  const acceptCalls = [];
  const completeCalls = [];
  const toasts = [];
  const errors = [];
  let boardMatters = [reviewCard, peerReviewCard];

  const boardMod = loadClientModule("client/matter/board-panel.tsx", "MatterBoardCardView, summarizeBoardCardEvidence", {
    react: harness.react,
    "../../shared/matter-contracts": {
      boardGetRpc: async () => ({ matters: boardMatters }),
      boardAcceptDeliverableRpc: async (input) => {
        acceptCalls.push(input);
        if (input.decision === "accepted") {
          boardMatters = boardMatters.map((item) =>
            item.agentId === input.agentId ? { ...item, status: "done" } : item,
          );
        }
        return { matters: boardMatters };
      },
      boardCompleteMatterRpc: async (input) => {
        completeCalls.push(input);
        return { matters: boardMatters };
      },
    },
    "../icons": { companionIcons: {} },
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
      useToast: () => ({
        show: (msg, opts) => toasts.push({ msg, opts }),
        error: (msg) => errors.push(msg),
      }),
    },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({}) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "./board-store": {
      useSharedWorkspaceBoard: () => ({
        snapshot: {
          effectiveRootAgentId: "root-0",
          summary: { visibleCount: boardMatters.length, workingCount: 0 },
          matters: boardMatters,
        },
        connectionStatus: "live",
        status: "ready",
        driver: null,
      }),
    },
    "./execution-panel-elements": loadClientModule("client/matter/execution-panel-elements.tsx", "", {
      react: { useState: (v) => [typeof v === "function" ? v() : v, () => {}], useEffect() {} },
      "@getpaseo/plugin/client": { useTranslation: () => ({ t: tZh }) },
      "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView" },
      "../host-compat/env": { usePrefersReducedMotion: () => true },
      "../icons": { companionIcons: {} },
      "../status/comet-border": { isDarkTheme: () => false },
    }),
  });

  // Pure summary check
  assert.deepEqual(boardMod.summarizeBoardCardEvidence(reviewCard), {
    verificationStatus: "passed",
    changedFiles: ["src/checkout.ts", "tests/checkout.test.ts"],
    changedFileCount: 2,
    testSummary: "18/18 tests passed",
    returnedCount: 0,
  });

  const Panel = boardMod.createMatterBoardPanel({ i18n: { t: (_m, key, values) => tZh(key, values) } });
  const renderPanel = () => {
    harness.resetRender();
    const outer = Panel({
      workspaceId: "ws",
      host: { id: "h1" },
      theme: { colors: {} },
      layout: { platform: "web", compact: false },
    });
    const inner = outer.type(outer.props);
    const cardEls = collectNodes(inner).filter((n) => n.type === boardMod.MatterBoardCardView);
    return new Map(cardEls.map((el) => [el.props.card.agentId, el.props]));
  };

  // Render MatterBoardCardView for reviewCard and toggle evidence file list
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
        marks: { done: "#08785b", error: "#bd2525", permission: "#a54a08", running: "#4338ca" },
      }),
    },
  });
  const renderCardView = (props) => {
    cardHarness.resetRender();
    return collectNodes(cardViewMod.MatterBoardCardView(props), [], { expandFunctions: true });
  };
  const propsMap = renderPanel();
  const reviewNodesCollapsed = renderCardView(propsMap.get("lead-review"));
  assert.equal(
    collectText(reviewNodesCollapsed.find((n) => n.props?.testID === "matter-evidence-status-lead-review")),
    "通过",
  );
  assert.equal(
    collectText(reviewNodesCollapsed.find((n) => n.props?.testID === "matter-evidence-summary-lead-review")),
    "18/18 tests passed",
  );
  assert.equal(reviewNodesCollapsed.some((n) => n.props?.testID === "matter-evidence-files-list-lead-review"), false);
  assert.ok(reviewNodesCollapsed.some((n) => n.props?.testID === "matter-return-toggle-lead-review"));

  // Click changed files capsule -> expands file list
  reviewNodesCollapsed.find((n) => n.props?.testID === "matter-evidence-files-toggle-lead-review").props.onPress();
  const reviewNodesExpandedFiles = renderCardView(propsMap.get("lead-review"));
  const fileListText = collectText(
    reviewNodesExpandedFiles.find((n) => n.props?.testID === "matter-evidence-files-list-lead-review"),
  );
  assert.match(fileListText, /src\/checkout\.ts/);
  assert.match(fileListText, /tests\/checkout\.test\.ts/);

  // Pure peer aggregate card NEVER shows card-level Return button
  const peerCardHarness = createHookHarness();
  const peerNodes = collectNodes(
    loadClientModule("client/matter/board-panel.tsx", "MatterBoardCardView", {
      react: peerCardHarness.react,
      "../icons": { companionIcons: {} },
      "@getpaseo/plugin/client": { useAgent: () => null, usePaseo: () => ({ agents: { ref: () => null } }), useTranslation: () => ({ t: tZh }) },
      "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => ({}) },
      "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
      "./execution-panel-elements": {
        Action: "Action", AgentRow: "AgentRow", SectionHeader: "SectionHeader", Segments: "Segments",
        TaskList: "TaskList", Timer: "Timer", agentRowHeight: 32,
        panelColors: () => ({ marks: {} }),
      },
    }).MatterBoardCardView(propsMap.get("peer-group-1")),
  );
  assert.equal(peerNodes.some((n) => n.props?.testID === "matter-return-toggle-peer-group-1"), false);

  // Return-for-evidence flow on lead-review
  propsMap.get("lead-review").onToggleReturn();
  const afterToggle = renderPanel().get("lead-review");
  assert.equal(afterToggle.returnOpen, true);
  afterToggle.onReturnDraftChange("请补充移动端回归测试记录");
  const afterDraft = renderPanel().get("lead-review");
  assert.equal(afterDraft.returnDraft, "请补充移动端回归测试记录");
  afterDraft.onSubmitReturn();
  await flush();
  assert.deepEqual(acceptCalls[0], {
    workspaceId: "ws",
    agentId: "lead-review",
    matterId: "m-review",
    decision: "returned",
    note: "请补充移动端回归测试记录",
    expectedResolutionToken: "tok-rev",
    focusedAgentId: "root-0",
  });
  const afterSubmit = renderPanel().get("lead-review");
  assert.equal(afterSubmit.returnOpen, false);
  assert.equal(afterSubmit.returnDraft, "");
  assert.deepEqual(toasts[0], { msg: tZh("returnedDeliverable"), opts: { variant: "info" } });

  // Accept deliverable flow on lead-review -> calls boardAcceptDeliverableRpc({ decision: "accepted", completeMatter: true })
  afterSubmit.onComplete();
  await flush();
  assert.deepEqual(acceptCalls[1], {
    workspaceId: "ws",
    agentId: "lead-review",
    matterId: "m-review",
    decision: "accepted",
    completeMatter: true,
    expectedResolutionToken: "tok-rev",
    focusedAgentId: "root-0",
  });
  assert.deepEqual(completeCalls, []);
  assert.deepEqual(toasts[1], { msg: tZh("acceptedDeliverable"), opts: { variant: "success" } });
  assert.deepEqual(errors, []);
  harness.cleanup();

  // 4b. Fallback when boardAcceptDeliverableRpc is NOT mocked -> falls back smoothly to boardCompleteMatterRpc
  const fallbackHarness = createHookHarness();
  const fallbackCompletes = [];
  const fallbackToasts = [];
  let fallbackCard = { ...reviewCard };
  const fallbackMod = loadClientModule("client/matter/board-panel.tsx", "", {
    react: fallbackHarness.react,
    "../../shared/matter-contracts": {
      boardGetRpc: async () => ({ matters: [fallbackCard] }),
      boardCompleteMatterRpc: async (input) => {
        fallbackCompletes.push(input);
        fallbackCard = { ...fallbackCard, status: "done" };
        return { matters: [fallbackCard] };
      },
    },
    "../icons": { companionIcons: {} },
    "@getpaseo/plugin/client": {
      useRpc: (rpc) => rpc,
      useTranslation: () => ({ t: tZh }),
      useWorkspaceLayout: () => null,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      useToast: () => ({ show: (msg) => fallbackToasts.push(msg), error() {} }),
    },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({}) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "./board-store": {
      useSharedWorkspaceBoard: () => ({
        snapshot: { effectiveRootAgentId: "root-0", summary: { visibleCount: 1, workingCount: 0 }, matters: [fallbackCard] },
        connectionStatus: "live",
        status: "ready",
        driver: null,
      }),
    },
  });
  const FallbackPanel = fallbackMod.createMatterBoardPanel({ i18n: { t: (_m, key, values) => tZh(key, values) } });
  fallbackHarness.resetRender();
  const fbOuter = FallbackPanel({
    workspaceId: "ws",
    host: { id: "h1" },
    theme: { colors: {} },
    layout: { platform: "web", compact: false },
  });
  const fbCardProps = collectNodes(fbOuter.type(fbOuter.props)).find((n) => n.props?.card?.agentId === "lead-review").props;
  fbCardProps.onComplete();
  await flush();
  assert.deepEqual(fallbackCompletes, [
    { workspaceId: "ws", agentId: "lead-review", matterId: "m-review", expectedResolutionToken: "tok-rev" },
  ]);
  assert.deepEqual(fallbackToasts, [tZh("markedDone")]);
  fallbackHarness.cleanup();

  // 4c. completion-card renders deliverable evidence strip and toggles file paths cleanly
  const compHarness = createHookHarness();
  const compMod = loadClientModule("client/matter/completion-card.tsx", "BatchTreeCard, summarizeDeliverableEvidence", {
    react: compHarness.react,
    "@getpaseo/plugin/client": { useTranslation: () => ({ t: tZh }) },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", useToast: () => ({ show() {}, error() {} }) },
    "../icons": { companionIcons: {} },
    "../status/comet-border": { isDarkTheme: () => false },
    "./execution-panel-elements": {
      AgentMetadata: "AgentMetadata",
      panelColors: () => ({
        done: "#065f46",
        error: "#991b1b",
        muted: "#535c6c",
        text: "#111",
        marks: { done: "#08785b", error: "#bd2525" },
      }),
    },
  });

  const batchEntries = [
    {
      agentId: "w-a",
      workspaceId: "ws",
      title: "Worker A",
      provider: "codex",
      model: null,
      outcome: "completed",
      headline: "Done A",
      excerpt: "Done A",
      finishedAt: "2026-12-26T00:00:00.000Z",
    },
    {
      agentId: "w-b",
      workspaceId: "ws",
      title: "Worker B",
      provider: "codex",
      model: null,
      outcome: "failed",
      headline: "Failed B",
      excerpt: "Failed B",
      finishedAt: "2026-12-26T00:00:05.000Z",
    },
  ];
  const batchData = {
    batchId: "batch-ev",
    agentId: "w-a",
    workspaceId: "ws",
    title: "Batch",
    provider: "codex",
    model: null,
    outcome: "failed",
    headline: "Batch",
    excerpt: "Batch",
    finishedAt: "2026-12-26T00:00:05.000Z",
    entries: batchEntries,
    results: [
      {
        resultId: "r-a",
        matterId: "m-1",
        batchId: "batch-ev",
        agentId: "w-a",
        workspaceId: "ws",
        title: "Worker A",
        provider: "codex",
        model: null,
        outcome: "completed",
        headline: "Done A",
        excerpt: "Done A",
        durationMs: 1000,
        finishedAt: "2026-12-26T00:00:00.000Z",
        evidence: {
          changedFiles: ["client/a.tsx"],
          commands: [],
          testSummary: "5/5 passed",
          verificationStatus: "passed",
        },
      },
      {
        resultId: "r-b",
        matterId: "m-1",
        batchId: "batch-ev",
        agentId: "w-b",
        workspaceId: "ws",
        title: "Worker B",
        provider: "codex",
        model: null,
        outcome: "failed",
        headline: "Failed B",
        excerpt: "Failed B",
        durationMs: 2000,
        finishedAt: "2026-12-26T00:00:05.000Z",
        evidence: {
          changedFiles: ["client/b.tsx", "client/a.tsx"],
          commands: ["npm test"],
          testSummary: "1 failed in b.test.ts",
          verificationStatus: "failed",
        },
      },
    ],
  };

  const renderComp = () => {
    compHarness.resetRender();
    return collectNodes(
      compMod.BatchTreeCard({
        client: {},
        data: batchData,
        entries: batchEntries,
        theme: { colors: {} },
        compact: false,
      }),
      [],
      { expandFunctions: true },
    );
  };
  const compNodes = renderComp();
  assert.equal(collectText(compNodes.find((n) => n.props?.testID === "matter-completion-evidence-status-batch-ev")), "失败");
  assert.equal(
    collectText(compNodes.find((n) => n.props?.testID === "matter-completion-evidence-summary-batch-ev")),
    "1 failed in b.test.ts",
  );
  assert.equal(compNodes.some((n) => n.props?.testID === "matter-completion-evidence-files-list-batch-ev"), false);
  compNodes.find((n) => n.props?.testID === "matter-completion-evidence-files-toggle-batch-ev").props.onPress();
  const compExpanded = renderComp();
  const compFilesText = collectText(
    compExpanded.find((n) => n.props?.testID === "matter-completion-evidence-files-list-batch-ev"),
  );
  assert.match(compFilesText, /client\/a\.tsx/);
  assert.match(compFilesText, /client\/b\.tsx/);
  compHarness.cleanup();

  // 4d. Unverified status + acceptance-only signal (changedFileCount without file paths)
  assert.deepEqual(
    compMod.summarizeDeliverableEvidence({
      acceptance: {
        executorCount: 1,
        activeExecutorCount: 0,
        completedExecutorCount: 1,
        failedExecutorCount: 0,
        canceledExecutorCount: 0,
        batchCount: 1,
        resultCount: 1,
        wallDurationMs: 5000,
        readyForAcceptance: true,
        changedFileCount: 3,
        verificationStatus: "unverified",
      },
    }),
    {
      verificationStatus: "unverified",
      changedFiles: [],
      changedFileCount: 3,
      testSummary: null,
      returnedCount: 0,
    },
  );
});
