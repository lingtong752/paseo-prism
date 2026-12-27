import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import * as doneFilter from "../client/matter/done-filter.ts";
import * as executionModel from "../client/matter/execution-panel-model.ts";
import * as generated from "../client/matter/generated-message.ts";
import { matterMessages } from "../client/matter/messages.ts";
import * as matterModel from "../client/matter/model.ts";
import * as sortOrder from "../client/matter/sort-order.ts";
import * as matterState from "../shared/matter-state.ts";

const jsx = (type, props, key) => ({ type, props, key });

function createTranslator(locale) {
  const runtime = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe: () => () => {},
  });
  return {
    t: (key, options) => runtime.t(matterMessages, key, options),
    dispose: () => runtime.dispose(),
  };
}

function transpileAndLoad(relativePath, extraExports = "", mocks = {}) {
  const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  const footer = extraExports ? `\nexports.__extra = { ${extraExports} };` : "";
  const compiled = ts.transpileModule(source + footer, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxJSX ? ts.JsxEmit.ReactJSX : ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const mod = { exports: {} };
  const requireStub = (specifier) => {
    if (specifier in mocks) return mocks[specifier];
    return {};
  };
  new Function("exports", "require", "module", compiled)(mod.exports, requireStub, mod);
  return { ...mod.exports, ...(mod.exports.__extra ?? {}) };
}

function flattenStyle(style) {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  return typeof style === "object" ? style : {};
}

function collectNodes(root) {
  const result = [];
  function visit(node) {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!node || typeof node !== "object") return;
    result.push(node);
    if (node.props && "children" in node.props) {
      visit(node.props.children);
    }
  }
  visit(root);
  return result;
}

function collectText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (node && typeof node === "object" && node.props && "children" in node.props) {
    return collectText(node.props.children);
  }
  return "";
}

function extractPlaceholders(template) {
  return [...template.matchAll(/\{\{([^}]+)\}\}/g)].map((match) => match[1].trim()).sort();
}

test("P1-2 i18n: en and zh-CN keys and {{...}} interpolations stay 100% aligned including new P1 keys", () => {
  let capturedResources = null;
  transpileAndLoad("../client/matter/messages.ts", "", {
    "@getpaseo/plugin/client": {
      defineTranslations: ({ resources }) => {
        capturedResources = resources;
        return resources;
      },
      useTranslation: () => ({ t: (key) => key }),
    },
  });
  assert.ok(capturedResources && capturedResources.en && capturedResources["zh-CN"]);
  const enKeys = Object.keys(capturedResources.en).sort();
  const zhKeys = Object.keys(capturedResources["zh-CN"]).sort();
  assert.deepEqual(zhKeys, enKeys);

  for (const key of enKeys) {
    assert.deepEqual(
      extractPlaceholders(capturedResources["zh-CN"][key]),
      extractPlaceholders(capturedResources.en[key]),
      `Placeholder mismatch for key: ${key}`,
    );
  }

  for (const requiredKey of [
    "peerWorkerGroupHint",
    "filterRootLabel",
    "filterSortLabel",
    "filterTimeLabel",
    "cycleRoot",
    "cycleSort",
    "cycleTime",
  ]) {
    assert.equal(typeof capturedResources.en[requiredKey], "string");
    assert.ok(capturedResources.en[requiredKey].trim().length > 0);
    assert.equal(typeof capturedResources["zh-CN"][requiredKey], "string");
    assert.ok(capturedResources["zh-CN"][requiredKey].trim().length > 0);
  }
});

test("P1-2 execution-panel-elements: running row soft tint, compact heights, and motion tokens respect prefers-reduced-motion", () => {
  const timingCalls = [];
  const delayCalls = [];
  let loopStarted = 0;
  let reduceMotion = false;
  const translator = createTranslator("zh-CN");

  const elements = transpileAndLoad(
    "../client/matter/execution-panel-elements.tsx",
    "TaskLine, useMotion",
    {
      react: {
        useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
        useEffect: (effect) => {
          effect();
        },
      },
      "react/jsx-runtime": { jsx, jsxs: jsx },
      "react-native": {
        AccessibilityInfo: {},
        Animated: {
          Value: class AnimatedValue {
            constructor(val) { this.val = val; }
            setValue(val) { this.val = val; }
          },
          View: "AnimatedView",
          timing: (_value, config) => {
            timingCalls.push(config);
            return { kind: "timing", config };
          },
          delay: (ms) => {
            delayCalls.push(ms);
            return { kind: "delay", ms };
          },
          sequence: (steps) => ({ kind: "sequence", steps }),
          loop: (inner) => ({
            inner,
            start() { loopStarted += 1; },
            stop() {},
          }),
        },
        PixelRatio: { getFontScale: () => 1 },
        Platform: { OS: "web", select: (map) => map.web },
        Pressable: "Pressable",
        StyleSheet: { create: (styles) => styles, absoluteFill: { position: "absolute" } },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": { useTranslation: () => ({ t: translator.t }) },
      "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView" },
      "../host-compat/env": { usePrefersReducedMotion: () => reduceMotion },
      "../icons": { companionIcons: { chevronUp: "up", chevronDown: "down" } },
      "../status/comet-border": {
        isDarkTheme: (theme) => theme.mode === "dark",
      },
      "./messages": { matterMessages },
      "./execution-panel-model": executionModel,
      "./model": matterModel,
    },
  );

  assert.equal(elements.RUNNING_ROW_TINT_ALPHA, "0f");
  assert.equal(elements.PERMISSION_ROW_TINT_ALPHA, "10");
  assert.deepEqual(elements.EXECUTION_MOTION_TOKENS, {
    taskPulseMinOpacity: 0.45,
    taskPulseHalfCycleMs: 850,
    botBlinkDelayMs: 3200,
    botBlinkCloseMs: 90,
    botBlinkOpenMs: 130,
  });

  const lightColors = elements.panelColors({ mode: "light", colors: { foreground: "#111", border: "#ddd" } });
  const darkColors = elements.panelColors({ mode: "dark", colors: { foreground: "#eee", border: "#333" } });
  assert.equal(lightColors.runningRowBg, "#4338ca0f");
  assert.equal(darkColors.runningRowBg, "#a5b4fc0f");
  assert.equal(lightColors.permissionRowBg, "#a54a0810");
  assert.equal(darkColors.permissionRowBg, "#fbbf2410");

  const activeTaskTree = elements.TaskLine({
    task: { key: "t-run", text: "运行中步骤", status: "in_progress", startedAtMs: 1000 },
    now: 5000,
    colors: lightColors,
  });
  const activeTaskStyle = flattenStyle(activeTaskTree.props.style);
  assert.equal(activeTaskStyle.height, 24);
  assert.equal(activeTaskStyle.backgroundColor, "#4338ca0f");
  assert.equal(activeTaskStyle.borderRadius, 5);
  assert.equal(loopStarted, 1);
  assert.equal(timingCalls[0].toValue, 0.45);
  assert.equal(timingCalls[0].duration, 850);

  const doneTaskTree = elements.TaskLine({
    task: { key: "t-done", text: "已完成步骤", status: "completed", startedAtMs: 1000, completedAtMs: 3000 },
    now: 5000,
    colors: lightColors,
  });
  assert.equal(flattenStyle(doneTaskTree.props.style).backgroundColor, undefined);

  reduceMotion = true;
  const startsBeforeReduce = loopStarted;
  elements.useMotion(true, true);
  assert.equal(loopStarted, startsBeforeReduce);

  reduceMotion = false;
  elements.useMotion(true, true);
  assert.equal(loopStarted, startsBeforeReduce + 1);
  assert.equal(delayCalls.at(-1), 3200);

  const baseRow = { id: "w1", title: "子代理任务", depth: 1, model: "gpt-5", modeId: "auto" };
  const runningDesktop = elements.AgentRow({
    row: { ...baseRow, tone: "running" },
    colors: lightColors,
    compact: false,
    status: true,
    elapsed: "12s",
    open() {},
  });
  assert.deepEqual(flattenStyle(runningDesktop.props.style), {
    backgroundColor: "#4338ca0f",
    borderRadius: 5,
  });
  assert.equal(flattenStyle(runningDesktop.props.children[1].props.style).minHeight, 32);
  assert.ok(collectText(runningDesktop).includes("运行中"));

  const doneDesktop = elements.AgentRow({
    row: { ...baseRow, tone: "done" },
    colors: lightColors,
    compact: false,
    status: false,
    elapsed: "9s",
    open() {},
  });
  assert.equal(flattenStyle(doneDesktop.props.style).backgroundColor, undefined);
  assert.equal(collectText(doneDesktop).includes("已完成"), false);

  const runningCompactNoMeta = elements.AgentRow({
    row: { id: "w2", title: "精简任务", depth: 1, tone: "running" },
    colors: lightColors,
    compact: true,
    status: true,
    elapsed: "4s",
    open() {},
  });
  assert.equal(flattenStyle(runningCompactNoMeta.props.children[1].props.style).minHeight, 44);

  translator.dispose();
});

test("board-panel mobile click-to-enter: SectionHeader title link, full-row AgentRow tap, and compact Explorer dismissal", () => {
  const translator = createTranslator("zh-CN");
  const reactMock = {
    Fragment: "Fragment",
    memo: (component) => component,
    useCallback: (fn) => fn,
    useEffect() {},
    useLayoutEffect(fn) {
      fn();
    },
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial }),
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
  };
  const rnMock = {
    AccessibilityInfo: {},
    Animated: {
      Value: class AnimatedValue { constructor(val) { this.val = val; } setValue(val) { this.val = val; } },
      View: "AnimatedView",
      timing: () => ({}),
      delay: () => ({}),
      sequence: () => ({}),
      loop: () => ({ start() {}, stop() {} }),
    },
    PixelRatio: { getFontScale: () => 1 },
    Platform: { OS: "android", select: (map) => map.default ?? map.web },
    Pressable: "Pressable",
    StyleSheet: { create: (styles) => styles, absoluteFill: { position: "absolute" }, hairlineWidth: 1 },
    Text: "Text",
    TextInput: "TextInput",
    View: "View",
  };

  const elements = transpileAndLoad("../client/matter/execution-panel-elements.tsx", "", {
    react: reactMock,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": rnMock,
    "@getpaseo/plugin/client": { useTranslation: () => ({ t: translator.t }) },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView" },
    "../host-compat/env": { usePrefersReducedMotion: () => false },
    "../icons": { companionIcons: { chevronUp: "up", chevronDown: "down" } },
    "../status/comet-border": { isDarkTheme: () => false },
    "./messages": { matterMessages },
    "./execution-panel-model": executionModel,
    "./model": matterModel,
  });
  const colors = elements.panelColors({ colors: { foreground: "#111", border: "#ddd", surface0: "#fff" } });

  // 1. SectionHeader with onOpenTitle: title opens matter while badge and toggle button fold/unfold
  let headerToggled = 0;
  let headerOpened = 0;
  const linkedHeader = elements.SectionHeader({
    colors,
    tone: "done",
    badge: "已完成",
    title: "L1 专项负责人",
    expanded: false,
    toggle: () => { headerToggled += 1; },
    onOpenTitle: () => { headerOpened += 1; },
    titleAccessibilityLabel: translator.t("openMatter", { title: "L1 专项负责人" }),
    compact: true,
    boardCompact: true,
  });
  const headerBody = linkedHeader.props.children[0];
  assert.equal(headerBody.type, "View");
  const [badgeBtn, titleBtn] = headerBody.props.children;
  assert.equal(badgeBtn.type, "Pressable");
  assert.equal(titleBtn.type, "Pressable");
  badgeBtn.props.onPress();
  assert.equal(headerToggled, 1);
  assert.equal(headerOpened, 0);
  titleBtn.props.onPress();
  assert.equal(headerOpened, 1);
  assert.equal(titleBtn.props.children({ pressed: true }).props.children, "L1 专项负责人");

  // 2. AgentRow with rowTap wraps whole row (title + status + timer + metadata) and keeps children approval outside
  let rowOpened = 0;
  const approvalChild = jsx("ApprovalStub", { label: "允许" });
  const rowTree = elements.AgentRow({
    row: { id: "w4", title: "P1-4 侧栏优化", tone: "done", depth: 1, model: "openai/gemini-4-neon", modeId: "full-access" },
    colors,
    compact: true,
    status: true,
    rowTap: true,
    elapsed: "21m24s",
    open: () => { rowOpened += 1; },
    children: approvalChild,
  });
  const tapPressable = rowTree.props.children[1];
  assert.equal(tapPressable.type, "Pressable");
  assert.equal(tapPressable.props.testID, "matter-subagent-tree-title-w4");
  const renderedInner = tapPressable.props.children({ pressed: false });
  const innerNodes = collectNodes(renderedInner);
  assert.ok(innerNodes.some((n) => n.type === elements.AgentMetadata), "stacked metadata is inside full-row Pressable");
  assert.ok(innerNodes.some((n) => n.type === elements.Timer && n.props.text === "21m24s"), "timer is inside full-row Pressable");
  assert.equal(innerNodes.some((n) => n.type === "ApprovalStub"), false, "inline approval children stay outside row Pressable");
  tapPressable.props.onPress();
  assert.equal(rowOpened, 1);

  // 3. ActiveMatterBoardPanel passes hideExplorer: true on compact, keeps Explorer on desktop, and switches workspace cross-workspace
  const openCalls = [];
  const hiddenWorkspaces = [];
  const navWorkspaces = [];
  const samplePeerCard = {
    matterId: "prism-p1",
    agentId: "w-1",
    leadAgentId: null,
    parentAgentId: "root-0",
    workspaceId: "ws-1",
    title: "Prism P1",
    status: "review",
    agentStatus: "closed",
    attentions: [],
    subagents: [],
    batchMembers: [
      { agentId: "w-1", parentAgentId: "root-0", workspaceId: "ws-1", depth: 1, title: "P1-1", status: "closed", pendingPermissionCount: 0, archived: false },
      { agentId: "w-2", parentAgentId: "root-0", workspaceId: "ws-2", depth: 1, title: "P1-2", status: "closed", pendingPermissionCount: 0, archived: false },
    ],
    executors: [{ agentId: "w-1", role: "worker" }, { agentId: "w-2", role: "worker" }],
    batches: [{ batchId: "b-1" }],
    results: [],
    acceptance: { executorCount: 2, batchCount: 1, resultCount: 0, readyForAcceptance: true },
    archived: false,
  };
  const sampleLeadCard = {
    matterId: "lead-1",
    agentId: "lead-1",
    leadAgentId: "lead-1",
    parentAgentId: "root-0",
    workspaceId: "ws-1",
    title: "L1 事项",
    status: "working",
    agentStatus: "running",
    attentions: [],
    subagents: [],
    archived: false,
  };
  const panelExports = transpileAndLoad("../client/matter/board-panel.tsx", "createMatterBoardPanel, MatterBoardCardView, LiveBoardAgentRow", {
    react: reactMock,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": rnMock,
    "@getpaseo/plugin/client": {
      useAgent: () => null,
      usePaseo: () => ({ agents: { ref: () => ({}) } }),
      useRpc: () => async () => ({}),
      useTranslation: () => ({ t: translator.t }),
      useWorkspaceLayout: () => null,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../../shared/matter-contracts": {
      boardArchiveMatterRpc: {},
      boardClearAttentionRpc: {},
      boardCompleteMatterRpc: {},
      boardGetRpc: {},
      boardSendMessageRpc: {},
      boardSetSortModeRpc: {},
      boardSetSortOrderRpc: {},
      boardSetWorkspacePrefsRpc: {},
      boardStopMatterRpc: {},
      boardUnarchiveMatterRpc: {},
    },
    "../../shared/matter-domain": { formatMatterDomainMeta: () => "2 代理 · 1 批" },
    "../../shared/matter-state": matterState,
    "../../shared/matter-summary": { sanitizeMatterSummary: (value) => value ?? "" },
    "../icons": { companionIcons: { search: "s", archive: "a", send: "send", close: "x" } },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "../status/comet-border": {
      CometCardFrame: "CometCardFrame",
      isDarkTheme: () => false,
      statusSurfaceColors: () => ({ backgroundColor: "#fff", borderColor: "#ddd" }),
    },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ cometEffect: "comet" }) },
    "./board-store": {
      useSharedWorkspaceBoard: () => ({
        snapshot: {
          matters: [samplePeerCard, sampleLeadCard],
          summary: { visibleCount: 2 },
          viewMode: "auto",
          sortMode: "default",
          rootCandidates: [],
        },
        connectionStatus: "connected",
        status: "ready",
        error: null,
        retry() {},
        driver: null,
      }),
    },
    "./done-filter": {
      createDefaultMatterFilterState: () => ({ preset: "all" }),
      filterDoneMatters: (items) => ({ items }),
      formatTimeFilterButtonLabel: () => "全部",
      msUntilNextLocalMidnight: () => 60000,
    },
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: "AgentRow",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      Timer: "Timer",
      agentRowHeight: 32,
      panelColors: () => colors,
    },
    "./execution-panel-model": executionModel,
    "./execution-timeline": { observeSubtasks: () => () => {} },
    "./generated-message": { translateMatterGeneratedMessage: () => null },
    "./messages": { matterMessages },
    "./model": matterModel,
    "./open-agent": {
      openMatterAgentInMainPane: (wsLayout, agentId, options) => {
        openCalls.push([wsLayout.workspaceId, agentId, options]);
      },
    },
    "./shared-clock": { useSharedSecondClock: () => Date.now() },
    "./sort-order": {
      applySubsetOrderToFull: (items) => items,
      moveIdByDelta: (items) => items,
      sortMatterCards: (items) => items,
    },
  });

  // LiveBoardAgentRow always passes rowTap=true to AgentRow
  const liveRowTree = panelExports.LiveBoardAgentRow({
    row: { id: "w-1", title: "P1-1", tone: "done", depth: 1 },
    colors,
    compact: true,
    ticking: false,
    open() {},
  });
  assert.equal(liveRowTree.props.rowTap, true);

  // MatterBoardCardView passes onOpenTitle for L1 lead card, but omits it for pure peer-worker aggregate card
  const cardBaseProps = {
    expanded: true,
    selected: false,
    hostId: "srv_1",
    theme: { colors: { foreground: "#111", border: "#ddd", surface0: "#fff", surface1: "#f5f5f5", surface2: "#eee", accent: "#2563eb", foregroundMuted: "#666" } },
    platform: "android",
    effectMode: "comet",
    compactActions: false,
    promptOpen: false,
    promptDraft: "",
    busy: false,
    connected: true,
    run() {},
    submitted: new Set(),
    onToggle() {},
    onTogglePrompt() {},
    onPromptChange() {},
    onSendPrompt() {},
    onOpenAgent() {},
    onClearAttention() {},
    onComplete() {},
    onArchive() {},
    onUnarchive() {},
  };
  const leadHeader = collectNodes(panelExports.MatterBoardCardView({ ...cardBaseProps, card: sampleLeadCard }))
    .find((n) => n.type === "SectionHeader");
  const peerHeader = collectNodes(panelExports.MatterBoardCardView({ ...cardBaseProps, card: samplePeerCard }))
    .find((n) => n.type === "SectionHeader");
  assert.equal(typeof leadHeader.props.onOpenTitle, "function");
  assert.equal(peerHeader.props.onOpenTitle, undefined);

  const BoardPanel = panelExports.createMatterBoardPanel({
    i18n: { t: (_m, key, opts) => translator.t(key, opts) },
    workspaceLayout: (wsId) => ({
      workspaceId: wsId,
      explorer: {
        hide: () => hiddenWorkspaces.push(wsId),
      },
    }),
  });
  const theme = { colors: { foreground: "#111", border: "#ddd", surface0: "#fff", surface1: "#f5f5f5", surface2: "#eee", accent: "#2563eb", foregroundMuted: "#666" } };

  // Mobile compact=true: same-workspace hides Explorer; cross-workspace hides originating Explorer + switches workspace
  const mobileWrapper = BoardPanel({
    workspaceId: "ws-1",
    host: { id: "srv_1", label: "Mac" },
    theme,
    layout: { compact: true, platform: "android" },
    navigation: {
      openAgent() {},
      openWorkspace: (input) => navWorkspaces.push(input),
    },
  });
  const mobileBoard = mobileWrapper.type(mobileWrapper.props);
  const mobileCardViews = collectNodes(mobileBoard).filter((n) => n.type === panelExports.MatterBoardCardView);
  assert.ok(mobileCardViews.length >= 1);
  mobileCardViews[0].props.onOpenAgent("w-1", "ws-1");
  mobileCardViews[0].props.onOpenAgent("w-2", "ws-2");
  assert.deepEqual(openCalls, [
    ["ws-1", "w-1", { hideExplorer: true }],
    ["ws-2", "w-2", { hideExplorer: true }],
  ]);
  assert.deepEqual(hiddenWorkspaces, ["ws-1"]);
  assert.deepEqual(navWorkspaces, [{ workspaceId: "ws-2", serverId: "srv_1" }]);

  // Desktop compact=false: Explorer stays open (options omitted)
  openCalls.length = 0;
  hiddenWorkspaces.length = 0;
  navWorkspaces.length = 0;
  const desktopWrapper = BoardPanel({
    workspaceId: "ws-1",
    host: { id: "srv_1", label: "Mac" },
    theme,
    layout: { compact: false, platform: "web" },
    navigation: {
      openAgent() {},
      openWorkspace: (input) => navWorkspaces.push(input),
    },
  });
  const desktopBoard = desktopWrapper.type(desktopWrapper.props);
  const desktopCardViews = collectNodes(desktopBoard).filter((n) => n.type === panelExports.MatterBoardCardView);
  desktopCardViews[0].props.onOpenAgent("w-1", "ws-1");
  assert.deepEqual(openCalls, [["ws-1", "w-1", undefined]]);
  assert.deepEqual(hiddenWorkspaces, []);

  // Cross-workspace unavailable layout: compact hides originating Explorer first and degrades to navigation.openAgent without throwing
  openCalls.length = 0;
  hiddenWorkspaces.length = 0;
  navWorkspaces.length = 0;
  const fallbackAgents = [];
  const ResilientBoardPanel = panelExports.createMatterBoardPanel({
    i18n: { t: (_m, key, opts) => translator.t(key, opts) },
    workspaceLayout: (wsId) => {
      if (wsId === "ws-2") {
        throw new Error("PluginWorkspaceUnavailableError");
      }
      return {
        workspaceId: wsId,
        explorer: {
          hide: () => hiddenWorkspaces.push(wsId),
        },
      };
    },
  });
  const fallbackWrapper = ResilientBoardPanel({
    workspaceId: "ws-1",
    host: { id: "srv_1", label: "Mac" },
    theme,
    layout: { compact: true, platform: "android" },
    navigation: {
      openAgent: (input) => fallbackAgents.push(input),
      openWorkspace: (input) => navWorkspaces.push(input),
    },
  });
  const fallbackBoard = fallbackWrapper.type(fallbackWrapper.props);
  const fallbackCardViews = collectNodes(fallbackBoard).filter((n) => n.type === panelExports.MatterBoardCardView);
  fallbackCardViews[0].props.onOpenAgent("w-2", "ws-2");
  assert.deepEqual(hiddenWorkspaces, ["ws-1"], "originating compact Explorer still hides before fallback");
  assert.deepEqual(openCalls, [], "failed workspaceLayout does not open in main pane");
  assert.deepEqual(navWorkspaces, [], "failed workspaceLayout does not call openWorkspace");
  assert.deepEqual(fallbackAgents, [{ agentId: "w-2", serverId: "srv_1" }], "degrades cleanly to navigation.openAgent");

  translator.dispose();
});

test("P1-2 subagent-tree: migrates 1s timer to useSharedSecondClock with zero setInterval and unifies active status labels", () => {
  const subagentTreeSource = readFileSync(new URL("../client/matter/subagent-tree.tsx", import.meta.url), "utf8");
  assert.match(subagentTreeSource, /import\s+\{\s*useSharedSecondClock\s*\}\s+from\s+"\.\/shared-clock"/);
  assert.equal(/\bsetInterval\s*\(/.test(subagentTreeSource), false);

  const clockCalls = [];
  const capturedAgentRows = [];
  const translator = createTranslator("zh-CN");
  const stateSlots = [];
  let hookCursor = 0;
  const reactHooks = {
    useState(initial) {
      const slot = hookCursor++;
      if (!(slot in stateSlots)) stateSlots[slot] = typeof initial === "function" ? initial() : initial;
      return [
        stateSlots[slot],
        (next) => {
          stateSlots[slot] = typeof next === "function" ? next(stateSlots[slot]) : next;
        },
      ];
    },
    useRef(initial) {
      return reactHooks.useState({ current: initial })[0];
    },
    useMemo: (factory) => factory(),
    useEffect() {},
    useLayoutEffect(fn) { fn(); },
  };

  const loaded = transpileAndLoad("../client/matter/subagent-tree.tsx", "Panel, AgentLine", {
    react: reactHooks,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { StyleSheet: { create: (styles) => styles }, Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {
      useAgent: () => null,
      useAgents: () => [],
      usePaseo: () => ({ agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }) } }),
      useTranslation: () => ({ locale: "zh-CN", t: translator.t }),
    },
    "@getpaseo/plugin/client/ui": {
      ScrollView: "ScrollView",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../companion/model": { isReviewAgent: () => false, sideChatSource: () => null },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true, enableSubagentTree: true }) },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, driver: null }) },
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: (props) => {
        capturedAgentRows.push(props);
        return { type: "AgentRow", props };
      },
      ElapsedTotal: "ElapsedTotal",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      compactAgentRowHeight: 44,
      panelColors: () => ({
        running: "#3730a3",
        done: "#065f46",
        permission: "#854009",
        permissionInk: "#fff",
        error: "#991b1b",
        stopped: "#535c6c",
        muted: "#535c6c",
        text: "#111",
        marks: { running: "#4338ca", done: "#08785b", permission: "#a54a08", error: "#bd2525", stopped: "#666e7d" },
      }),
    },
    "./execution-panel-model": executionModel,
    "./execution-timeline": {
      createChildSampler: () => ({ request() {}, dispose() {} }),
      observeSubtasks: () => () => {},
    },
    "./generated-message": generated,
    "./messages": { matterMessages },
    "./model": matterModel,
    "./open-agent": { openMatterAgentInMainPane() {} },
    "./shared-clock": {
      useSharedSecondClock: (active) => {
        clockCalls.push(active);
        return 1_700_000_050_000;
      },
    },
  });

  const baseRows = [
    { id: "r1", workspaceId: "ws", parentId: "root", depth: 1, title: "实现功能", tone: "running", observedAtMs: 1_700_000_000_000, branchTone: "running", trunkTone: "running", hasContinuingL1Trunk: true },
    { id: "r2", workspaceId: "ws", parentId: "root", depth: 1, title: "历史步骤", tone: "done", observedAtMs: 1_700_000_000_000, branchTone: "done", trunkTone: "done", hasContinuingL1Trunk: false },
    { id: "r3", workspaceId: "ws", parentId: "root", depth: 1, title: "异常任务", tone: "error", observedAtMs: 1_700_000_000_000, branchTone: "error", trunkTone: "done", hasContinuingL1Trunk: false },
    { id: "r4", workspaceId: "ws", parentId: "root", depth: 1, title: "中断任务", tone: "stopped", observedAtMs: 1_700_000_000_000, branchTone: "stopped", trunkTone: "done", hasContinuingL1Trunk: false },
    { id: "r5", workspaceId: "ws", parentId: "root", depth: 1, title: "审批任务", tone: "permission", observedAtMs: 1_700_000_000_000, branchTone: "permission", trunkTone: "done", hasContinuingL1Trunk: false },
  ];
  const refs = new Map(baseRows.map((row) => [row.id, { id: row.id, hostId: "h1" }]));
  const panelTree = loaded.Panel({
    client: { workspaceLayout: () => ({}) },
    workspaceId: "ws",
    agentId: "root",
    selfTitle: "主线任务",
    theme: { colors: { border: "#ddd", surface1: "#f8f9fb", foreground: "#111" } },
    layout: { compact: false },
    tasks: { tasks: [], doneCount: 0, hasUnfinished: false, tracker: {} },
    rows: baseRows,
    byId: new Map(),
    approvals: new Map(),
    refs,
    foreground: new Set(["r1"]),
  });
  assert.equal(clockCalls.at(-1), true);

  const renderedLines = collectNodes(panelTree).filter((node) => node.type === loaded.AgentLine);
  assert.equal(renderedLines.length, 5);
  for (const lineNode of renderedLines) {
    hookCursor = 100;
    stateSlots.length = 100;
    const agentRowElement = loaded.AgentLine(lineNode.props);
    agentRowElement.type(agentRowElement.props);
  }

  const statusById = new Map(capturedAgentRows.map((props) => [props.row.id, props.status]));
  assert.equal(statusById.get("r1"), true);
  assert.equal(statusById.get("r2"), false);
  assert.equal(statusById.get("r3"), true);
  assert.equal(statusById.get("r4"), true);
  assert.equal(statusById.get("r5"), true);

  hookCursor = 0;
  stateSlots.length = 0;
  loaded.Panel({
    client: { workspaceLayout: () => ({}) },
    workspaceId: "ws",
    agentId: "root",
    selfTitle: "主线任务",
    theme: { colors: { border: "#ddd", surface1: "#f8f9fb", foreground: "#111" } },
    layout: { compact: false },
    tasks: { tasks: [], doneCount: 0, hasUnfinished: false, tracker: {} },
    rows: [{ ...baseRows[1] }],
    byId: new Map(),
    approvals: new Map(),
    refs,
    foreground: new Set(),
  });
  assert.equal(clockCalls.at(-1), false);

  translator.dispose();
});

test("P1-2 board-panel: peer worker hint renders only on pure peer aggregate cards and filter option builders stay structured", () => {
  const translator = createTranslator("zh-CN");
  let observeSubtasksCalls = 0;
  const boardModule = transpileAndLoad("../client/matter/board-panel.tsx", "MatterBoardCardView", {
    react: {
      memo: (comp) => comp,
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
      useRef: (initial) => ({ current: initial }),
      useMemo: (factory) => factory(),
      useEffect(fn) {
        fn();
      },
      useLayoutEffect(fn) { fn(); },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      Pressable: "Pressable",
      StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useAgent: (_id, select) =>
        select({
          hostId: "h1",
          workspaceId: "ws",
          status: "running",
          backgroundWork: { count: 0 },
          ref: { hostId: "h1", id: _id },
        }),
      usePaseo: () => ({ agents: { ref: (ref) => ({ ref, timeline: { kind: "mock-timeline" } }) } }),
      useRpc: (rpc) => rpc,
      useTranslation: () => ({ t: translator.t }),
      useWorkspaceLayout: () => null,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../../shared/matter-state": matterState,
    "../../shared/matter-contracts": {},
    "../icons": { companionIcons: { archive: "archive", send: "send" } },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": {
      CometCardFrame: ({ children }) => ({ type: "CometCardFrame", props: { children } }),
      isDarkTheme: () => false,
      statusSurfaceColors: () => ({ backgroundColor: "#fff", borderColor: "#ddd" }),
    },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ runningEffect: "comet" }) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, connectionStatus: "live" }) },
    "./done-filter": doneFilter,
    "./generated-message": generated,
    "./messages": { matterMessages },
    "./model": matterModel,
    "./open-agent": { openMatterAgentInMainPane() {} },
    "./shared-clock": { useSharedSecondClock: () => Date.now() },
    "./sort-order": sortOrder,
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: "AgentRow",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      Timer: "Timer",
      agentRowHeight: 32,
      panelColors: () => ({
        dark: false,
        running: "#3730a3",
        done: "#065f46",
        permission: "#854009",
        error: "#991b1b",
        stopped: "#535c6c",
        muted: "#535c6c",
        text: "#111",
        sep: "#ddd",
        marks: { running: "#4338ca", done: "#08785b", permission: "#a54a08", error: "#bd2525", stopped: "#666e7d" },
      }),
    },
    "./execution-panel-model": executionModel,
    "./execution-timeline": {
      observeSubtasks: () => {
        observeSubtasksCalls += 1;
        return () => {};
      },
    },
  });

  const peerCard = {
    agentId: "w-peer-1",
    matterId: "m-peer",
    workspaceId: "ws",
    leadAgentId: null,
    title: "并列构建与体检",
    summary: "两条并行任务执行中",
    status: "working",
    agentStatus: "running",
    hasRunningDescendant: true,
    archived: false,
    hidden: false,
    needsUser: false,
    attentions: [],
    subagents: [],
    executors: [
      { agentId: "w-peer-1", role: "worker", status: "running" },
      { agentId: "w-peer-2", role: "worker", status: "running" },
    ],
    batchMembers: [
      { agentId: "w-peer-1", title: "构建日志监听", status: "running", pendingPermissionCount: 0, parentAgentId: "root-l0" },
      { agentId: "w-peer-2", title: "体积体检", status: "running", pendingPermissionCount: 0, parentAgentId: "root-l0" },
    ],
    createdAt: "2026-12-26T00:00:00.000Z",
  };
  const normalCard = {
    ...peerCard,
    agentId: "lead-1",
    matterId: "m-lead",
    leadAgentId: "lead-1",
    executors: [
      { agentId: "lead-1", role: "lead", status: "running" },
      { agentId: "child-1", role: "worker", status: "running" },
    ],
    batchMembers: undefined,
    subagents: [
      { agentId: "child-1", title: "子任务", status: "running", pendingPermissionCount: 0, parentAgentId: "lead-1" },
    ],
  };

  const cardBaseProps = {
    hostId: "h1",
    platform: "web",
    selected: false,
    compactActions: true,
    effectMode: "comet",
    theme: { colors: { surface0: "#fff", surface1: "#f5f5f5", border: "#ddd", accent: "#2563eb", foreground: "#111", foregroundMuted: "#666" } },
    expanded: false,
    promptOpen: false,
    promptDraft: "",
    busy: false,
    connected: true,
    run() {},
    submitted: new Set(),
    onToggle() {},
    onTogglePrompt() {},
    onPromptChange() {},
    onSendPrompt() {},
    onOpenAgent() {},
    onClearAttention() {},
    onComplete() {},
    onArchive() {},
    onUnarchive() {},
  };

  const collapsedPeerNodes = collectNodes(boardModule.MatterBoardCardView({ ...cardBaseProps, card: peerCard, expanded: false }));
  assert.equal(
    collapsedPeerNodes.some((node) => node.props?.testID === "matter-peer-worker-hint-w-peer-1"),
    false,
  );
  let peerToggleCount = 0;
  let peerOpenCount = 0;
  let peerAdoptCount = 0;
  observeSubtasksCalls = 0;
  const peerDecisionCard = {
    ...peerCard,
    status: "waiting_user",
    attentionKind: "decision",
    needsUser: true,
    recommendation: "采纳方案 A",
  };
  const peerNodes = collectNodes(
    boardModule.MatterBoardCardView({
      ...cardBaseProps,
      card: peerDecisionCard,
      expanded: true,
      onToggle: () => { peerToggleCount += 1; },
      onOpenAgent: () => { peerOpenCount += 1; },
      onAdoptRecommendation: () => { peerAdoptCount += 1; },
    }),
  );
  const peerHintNode = peerNodes.find((node) => node.props?.testID === "matter-peer-worker-hint-w-peer-1");
  assert.ok(peerHintNode);
  assert.equal(collectText(peerHintNode), translator.t("peerWorkerGroupHint"));
  const isActionNode = (node) =>
    node.type === "Action" || (typeof node.type === "function" && node.type.name === "Action");
  const peerActions = peerNodes.filter(isActionNode).map((node) => node.props.label);
  assert.equal(peerActions.includes(translator.t("panelOpen")), false, "pure peer aggregate card hides footer Open session");
  assert.equal(peerActions.includes(translator.t("followUp")), false);
  assert.equal(observeSubtasksCalls, 0, "pure peer aggregate card never observes single-agent subtasks");
  assert.equal(
    peerNodes.some((node) => node.props?.testID === "matter-adopt-w-peer-1" || node.props?.testID === "matter-decision-box-w-peer-1"),
    false,
    "pure peer aggregate card disables card-level adoptRecommendation",
  );
  const peerSummaryPressable = peerNodes.find(
    (node) => node.type === "Pressable" && node.props?.accessibilityState?.expanded === true,
  );
  assert.ok(peerSummaryPressable, "pure peer summary row exposes expanded accessibilityState");
  assert.match(peerSummaryPressable.props.accessibilityLabel, new RegExp(translator.t("panelCollapse")));
  peerSummaryPressable.props.onPress();
  assert.equal(peerToggleCount, 1, "pure peer summary row toggles expansion");
  assert.equal(peerOpenCount, 0, "pure peer summary row does not open arbitrary card.agentId");
  assert.equal(peerAdoptCount, 0);

  // Explicit isPeerWorkerGroup boolean takes precedence over heuristics
  assert.equal(
    matterModel.isPeerWorkerAggregateCard({
      leadAgentId: "lead-1",
      executors: [{ agentId: "lead-1", role: "lead" }],
      isPeerWorkerGroup: true,
    }),
    true,
  );
  assert.equal(
    matterModel.isPeerWorkerAggregateCard({
      leadAgentId: null,
      executors: [{ agentId: "w-1", role: "worker" }, { agentId: "w-2", role: "worker" }],
      isPeerWorkerGroup: false,
    }),
    false,
  );
  const singleDirectWorkerCard = {
    ...peerCard,
    agentId: "w-single",
    matterId: "m-single",
    executors: [{ agentId: "w-single", role: "worker", status: "running" }],
    batchMembers: undefined,
  };
  assert.equal(matterModel.isPeerWorkerAggregateCard(singleDirectWorkerCard), false);
  const singleWorkerActions = collectNodes(
    boardModule.MatterBoardCardView({ ...cardBaseProps, card: singleDirectWorkerCard, expanded: true }),
  )
    .filter(isActionNode)
    .map((node) => node.props.label);
  assert.equal(singleWorkerActions.includes(translator.t("panelOpen")), true, "single direct worker keeps Open session");

  observeSubtasksCalls = 0;
  const normalNodes = collectNodes(boardModule.MatterBoardCardView({ ...cardBaseProps, card: normalCard, expanded: true }));
  assert.equal(normalNodes.some((node) => node.props?.testID === "matter-peer-worker-hint-lead-1"), false);
  const normalActions = normalNodes.filter(isActionNode).map((node) => node.props.label);
  assert.equal(normalActions.includes(translator.t("panelOpen")), true);
  assert.equal(normalActions.includes(translator.t("followUp")), true);
  assert.equal(observeSubtasksCalls, 1, "normal L1 card observes subtasks when expanded");

  // Disconnected non-decision follow-up action is disabled and TextInput Enter does not submit
  let disconnectedSends = 0;
  const disconnectedNodes = collectNodes(
    boardModule.MatterBoardCardView({
      ...cardBaseProps,
      card: normalCard,
      connected: false,
      promptOpen: true,
      promptDraft: "请继续执行",
      onSendPrompt: () => { disconnectedSends += 1; },
    }),
  );
  const followUpAction = disconnectedNodes.find(
    (node) => isActionNode(node) && node.props.label === translator.t("collapse"),
  );
  assert.equal(followUpAction.props.disabled, true, "non-decision follow-up button disables when disconnected");
  const quickInput = disconnectedNodes.find((node) => node.type === "TextInput");
  assert.equal(quickInput.props.editable, false);
  quickInput.props.onSubmitEditing();
  assert.equal(disconnectedSends, 0, "onSubmitEditing blocks Enter send when disconnected");

  const rootOpts = boardModule.buildRootFilterOptions(
    {
      viewMode: "root",
      selectedRootAgentId: "root-2",
      rootCandidates: [
        { agentId: "root-1", title: "主线一" },
        { agentId: "root-2", title: "主线二" },
      ],
    },
    translator.t,
  );
  assert.deepEqual(
    rootOpts.map((opt) => [opt.key, opt.label, opt.selected]),
    [
      ["auto", "自动主线", false],
      ["root:root-1", "主线一", false],
      ["root:root-2", "主线二", true],
      ["all_top_level", "全部主线", false],
    ],
  );

  const sortOpts = boardModule.buildSortFilterOptions("manual", translator.t);
  assert.deepEqual(
    sortOpts.map((opt) => [opt.value, opt.label, opt.selected]),
    [
      ["default", "优先级", false],
      ["created", "按时间", false],
      ["manual", "手动", true],
    ],
  );

  const timeOpts = boardModule.buildTimeFilterOptions("7d", translator.t);
  assert.deepEqual(boardModule.BOARD_TIME_PRESET_ORDER, ["all", "today", "1d", "7d", "30d"]);
  assert.deepEqual(
    timeOpts.map((opt) => [opt.value, opt.selected]),
    [
      ["all", false],
      ["today", false],
      ["1d", false],
      ["7d", true],
      ["30d", false],
    ],
  );

  translator.dispose();
});

test("P1-2 board-panel: filter chips open inline menu with direct selection/auto-close AND MatterBoardCardView callbacks stay referentially stable across search and draft edits", async () => {
  const translator = createTranslator("zh-CN");
  const stateSlots = [];
  let hookCursor = 0;
  const reactHooks = {
    memo: (comp) => comp,
    useState(initial) {
      const slot = hookCursor++;
      if (!(slot in stateSlots)) stateSlots[slot] = typeof initial === "function" ? initial() : initial;
      return [
        stateSlots[slot],
        (next) => {
          stateSlots[slot] = typeof next === "function" ? next(stateSlots[slot]) : next;
        },
      ];
    },
    useRef(initial) {
      return reactHooks.useState({ current: initial })[0];
    },
    useMemo: (factory) => factory(),
    useEffect() {},
    useLayoutEffect(fn) { fn(); },
  };

  const rpcCalls = [];
  const cards = [
    {
      workspaceId: "ws",
      agentId: "card-a",
      matterId: "m-a",
      title: "支付重构",
      status: "review",
      agentStatus: "idle",
      subagents: [],
      attentions: [],
      createdAt: "2026-12-26T00:00:00.000Z",
    },
    {
      workspaceId: "ws",
      agentId: "card-b",
      matterId: "m-b",
      title: "支付监控大盘",
      status: "review",
      agentStatus: "idle",
      subagents: [],
      attentions: [],
      createdAt: "2026-12-26T00:01:00.000Z",
    },
  ];
  const snapshot = {
    viewMode: "auto",
    selectedRootAgentId: null,
    rootCandidates: [
      { agentId: "root-1", title: "主线一" },
      { agentId: "root-2", title: "主线二" },
    ],
    sortMode: "manual",
    manualOrder: ["card-a", "card-b"],
    summary: { visibleCount: 2, workingCount: 0 },
    matters: cards,
  };

  const boardModule = transpileAndLoad("../client/matter/board-panel.tsx", "", {
    react: reactHooks,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      Pressable: "Pressable",
      StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useRpc: (rpc) => rpc,
      useTranslation: () => ({ t: translator.t }),
      useWorkspaceLayout: () => null,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../../shared/matter-state": matterState,
    "../../shared/matter-contracts": {
      boardSetSortModeRpc: async (payload) => { rpcCalls.push(["sort", payload]); },
      boardSetWorkspacePrefsRpc: async (payload) => { rpcCalls.push(["root", payload]); },
      boardSendMessageRpc: async (payload) => ({ ok: true, payload }),
      boardGetRpc: async () => snapshot,
    },
    "../icons": {
      companionIcons: {
        kanban: "kanban",
        search: "search",
        close: "close",
        chevronUp: "chevronUp",
        chevronDown: "chevronDown",
        chevronRight: "chevronRight",
      },
    },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { isDarkTheme: () => false },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ runningEffect: "comet" }) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot, connectionStatus: "live", status: "ready" }) },
    "./done-filter": doneFilter,
    "./generated-message": generated,
    "./messages": { matterMessages },
    "./model": matterModel,
    "./open-agent": { openMatterAgentInMainPane() {} },
    "./shared-clock": { useSharedSecondClock: () => Date.now() },
    "./sort-order": sortOrder,
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: "AgentRow",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      Timer: "Timer",
      agentRowHeight: 32,
      panelColors: () => ({ marks: {} }),
    },
    "./execution-panel-model": executionModel,
    "./execution-timeline": { observeSubtasks: () => () => {} },
  });

  const Panel = boardModule.createMatterBoardPanel({ i18n: { t: (_m, key, opts) => translator.t(key, opts) } });
  const renderPanel = () => {
    hookCursor = 0;
    const wrapper = Panel({
      workspaceId: "ws",
      host: { id: "h1" },
      theme: { colors: { surface0: "#fff", surface1: "#f5f5f5", border: "#ddd", foreground: "#111", foregroundMuted: "#666", accent: "#2563eb" } },
      layout: { platform: "web", compact: false },
    });
    const tree = wrapper.type(wrapper.props);
    const nodes = collectNodes(tree);
    const byTestId = (id) => nodes.find((node) => node.props?.testID === id);
    const cardPropsById = new Map(
      nodes.filter((node) => node.props?.card).map((node) => [node.props.card.agentId, node.props]),
    );
    const searchInput = nodes.find((node) => node.type === "TextInput");
    return { nodes, byTestId, cardPropsById, searchInput };
  };

  const initial = renderPanel();
  assert.equal(initial.byTestId("matter-filter-menu-root"), undefined);
  assert.equal(initial.byTestId("matter-filter-menu-sort"), undefined);
  assert.equal(initial.byTestId("matter-filter-menu-time"), undefined);

  const cardBInitial = initial.cardPropsById.get("card-b");
  const callbackKeys = [
    "run",
    "moveUp",
    "moveDown",
    "onToggle",
    "onTogglePrompt",
    "onPromptChange",
    "onSendPrompt",
    "onOpenAgent",
    "onClearAttention",
    "onComplete",
    "onArchive",
    "onAdoptRecommendation",
    "onStopMatter",
    "onUnarchive",
  ];
  assert.equal(typeof cardBInitial.moveUp, "function");
  assert.equal(cardBInitial.moveDown, undefined);

  initial.byTestId("matter-filter-chip-sort").props.onPress();
  const sortOpen = renderPanel();
  assert.ok(sortOpen.byTestId("matter-filter-menu-sort"));
  sortOpen.byTestId("matter-filter-option-sort-created").props.onPress();
  await Promise.resolve();
  assert.deepEqual(rpcCalls.at(-1), ["sort", { workspaceId: "ws", sortMode: "created" }]);
  const afterSortSelect = renderPanel();
  assert.equal(afterSortSelect.byTestId("matter-filter-menu-sort"), undefined);

  afterSortSelect.byTestId("matter-filter-chip-time").props.onPress();
  const timeOpen = renderPanel();
  assert.ok(timeOpen.byTestId("matter-filter-menu-time"));
  timeOpen.byTestId("matter-filter-option-time-7d").props.onPress();
  const afterTimeSelect = renderPanel();
  assert.equal(afterTimeSelect.byTestId("matter-filter-menu-time"), undefined);
  assert.equal(afterTimeSelect.byTestId("matter-filter-chip-time").props.accessibilityValue.text, "近7天");

  afterTimeSelect.byTestId("matter-filter-chip-root").props.onPress();
  const rootOpen = renderPanel();
  assert.ok(rootOpen.byTestId("matter-filter-menu-root"));
  rootOpen.byTestId("matter-filter-chip-root").props.onPress();
  assert.equal(renderPanel().byTestId("matter-filter-menu-root"), undefined);

  renderPanel().byTestId("matter-filter-chip-root").props.onPress();
  renderPanel().byTestId("matter-filter-option-root-root:root-2").props.onPress();
  await Promise.resolve();
  assert.deepEqual(rpcCalls.at(-1), [
    "root",
    { workspaceId: "ws", viewMode: "root", selectedRootAgentId: "root-2" },
  ]);
  assert.equal(renderPanel().byTestId("matter-filter-menu-root"), undefined);

  const beforeEdit = renderPanel();
  beforeEdit.searchInput.props.onChangeText("支付");
  beforeEdit.cardPropsById.get("card-a").onPromptChange("请补充回归测试");
  const afterEdit = renderPanel();
  const cardBAfter = afterEdit.cardPropsById.get("card-b");
  assert.ok(cardBAfter);
  assert.equal(afterEdit.cardPropsById.get("card-a").promptDraft, "请补充回归测试");
  assert.equal(cardBAfter.promptDraft, "");
  for (const key of callbackKeys) {
    assert.equal(
      cardBAfter[key],
      cardBInitial[key],
      `Callback prop "${key}" changed reference on unrelated card re-render`,
    );
  }

  translator.dispose();
});

test("P1-2 紧凑布局回归：看板卡片 SectionHeader/Segments/Action 与 LiveBoardAgentRow 桌面与移动端均紧凑且无 compact 反转", () => {
  const translator = createTranslator("zh-CN");
  const reactMock = {
    Fragment: "Fragment",
    memo: (component) => component,
    useCallback: (fn) => fn,
    useEffect() {},
    useLayoutEffect() {},
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial }),
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
  };
  const rnMock = {
    AccessibilityInfo: {},
    Animated: {
      Value: class AnimatedValue { constructor(val) { this.val = val; } setValue(val) { this.val = val; } },
      View: "AnimatedView",
      timing: () => ({}),
      delay: () => ({}),
      sequence: () => ({}),
      loop: () => ({ start() {}, stop() {} }),
    },
    PixelRatio: { getFontScale: () => 1 },
    Platform: { OS: "web", select: (map) => map.web },
    Pressable: "Pressable",
    StyleSheet: { create: (styles) => styles, absoluteFill: { position: "absolute" }, hairlineWidth: 1 },
    Text: "Text",
    TextInput: "TextInput",
    View: "View",
  };
  const elements = transpileAndLoad("../client/matter/execution-panel-elements.tsx", "", {
    react: reactMock,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": rnMock,
    "@getpaseo/plugin/client": { useTranslation: () => ({ t: translator.t }) },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView" },
    "../host-compat/env": { usePrefersReducedMotion: () => false },
    "../icons": { companionIcons: { chevronUp: "up", chevronDown: "down" } },
    "../status/comet-border": { isDarkTheme: () => false },
    "./messages": { matterMessages },
    "./execution-panel-model": executionModel,
    "./model": matterModel,
  });
  const colors = elements.panelColors({ colors: { foreground: "#111", border: "#ddd", surface0: "#fff" } });

  const boardHeaderDesktop = elements.SectionHeader({
    colors,
    tone: "running",
    badge: "进行中",
    title: "检查移动端布局",
    expanded: false,
    toggle() {},
    compact: false,
    boardCompact: true,
  });
  const desktopBody = boardHeaderDesktop.props.children[0];
  const desktopBadge = desktopBody.props.children[0];
  assert.equal(flattenStyle(desktopBody.props.style).minHeight, 22);
  assert.equal(flattenStyle(desktopBadge.props.style).minWidth, 0);

  const boardHeaderMobile = elements.SectionHeader({
    colors,
    tone: "running",
    badge: "进行中",
    title: "检查移动端布局",
    expanded: false,
    toggle() {},
    compact: true,
    boardCompact: true,
  });
  const mobileBody = boardHeaderMobile.props.children[0];
  const mobileRight = boardHeaderMobile.props.children[1];
  const mobileToggleAction = mobileRight.props.children[2];
  assert.equal(flattenStyle(mobileBody.props.style).minHeight, 24);
  assert.equal(mobileToggleAction.props.touchCompact, true);

  const compactTouchAction = elements.Action({
    label: "进入会话",
    color: colors.running,
    onPress() {},
    dense: false,
    touchCompact: true,
  });
  assert.equal(compactTouchAction.props.hitSlop, 6);
  assert.equal(flattenStyle(compactTouchAction.props.style({ pressed: false })).minHeight, 26);

  const defaultApprovalAction = elements.Action({
    label: "允许",
    color: colors.permissionInk,
    fill: colors.marks.permission,
    onPress() {},
  });
  assert.equal(flattenStyle(defaultApprovalAction.props.style({ pressed: false })).minHeight, 44);

  const compactSegments = elements.Segments({ colors, tones: ["running", "done"], compact: true });
  assert.equal(flattenStyle(compactSegments.props.style).marginVertical, 1.5);

  const panelExports = transpileAndLoad("../client/matter/board-panel.tsx", "Action, MatterBoardCardView, LiveBoardAgentRow", {
    react: reactMock,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": rnMock,
    "@getpaseo/plugin/client": {
      useAgent: () => null,
      usePaseo: () => ({ agents: { ref: () => ({}) } }),
      useTranslation: () => ({ t: translator.t }),
      useWorkspaceLayout: () => null,
      useToast: () => ({ show() {}, error() {} }),
    },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView" },
    "../../shared/matter-contracts": {},
    "../../shared/matter-domain": { formatMatterDomainMeta: () => "2 代理" },
    "../../shared/matter-state": matterState,
    "../../shared/matter-summary": { sanitizeMatterSummary: (value) => value ?? "" },
    "../companion/preferences": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../icons": { companionIcons: { archive: "archive", send: "send", search: "search", close: "close", kanban: "kanban" } },
    "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({ backgroundColor: "#fff", borderColor: "#ddd" }) },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ runningEffect: "comet" }) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, status: "ready", retry() {}, refresh: async () => {} }) },
    "./done-filter": doneFilter,
    "./generated-message": generated,
    "./messages": { matterMessages },
    "./model": matterModel,
    "./open-agent": { openMatterAgentInMainPane() {} },
    "./shared-clock": { useSharedSecondClock: () => Date.now() },
    "./sort-order": sortOrder,
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: "AgentRow",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      Timer: "Timer",
      agentRowHeight: 32,
      panelColors: () => colors,
    },
    "./execution-panel-model": executionModel,
    "./execution-timeline": { observeSubtasks: () => () => {} },
  });

  const card = {
    agentId: "lead-1",
    matterId: "m-lead",
    workspaceId: "ws",
    leadAgentId: "lead-1",
    title: "任务看板紧凑布局",
    summary: "收紧卡片纵向间距",
    status: "working",
    agentStatus: "running",
    hasRunningDescendant: true,
    archived: false,
    hidden: false,
    needsUser: false,
    attentions: [],
    subagents: [
      { agentId: "child-1", title: "子任务", status: "running", pendingPermissionCount: 0, parentAgentId: "lead-1" },
    ],
    createdAt: "2026-12-26T00:00:00.000Z",
  };
  const baseProps = {
    card,
    hostId: "h1",
    platform: "web",
    selected: false,
    effectMode: "comet",
    theme: { colors: { surface0: "#fff", surface1: "#f5f5f5", border: "#ddd", accent: "#2563eb", foreground: "#111", foregroundMuted: "#666" } },
    expanded: true,
    promptOpen: false,
    promptDraft: "",
    busy: false,
    connected: true,
    run() {},
    submitted: new Set(),
    onToggle() {},
    onTogglePrompt() {},
    onPromptChange() {},
    onSendPrompt() {},
    onOpenAgent() {},
    onClearAttention() {},
    onComplete() {},
    onArchive() {},
    onUnarchive() {},
  };

  const desktopTree = panelExports.MatterBoardCardView({ ...baseProps, compactActions: true });
  const desktopNodes = collectNodes(desktopTree);
  const desktopHeader = desktopNodes.find((n) => n.type === "SectionHeader");
  assert.equal(desktopHeader.props.boardCompact, true);
  assert.equal(desktopHeader.props.compact, false);
  const desktopAgentRow = desktopNodes.find((n) => n.type === panelExports.LiveBoardAgentRow);
  assert.equal(desktopAgentRow.props.compact, false);

  const mobileTree = panelExports.MatterBoardCardView({ ...baseProps, compactActions: false, expanded: false });
  const mobileNodes = collectNodes(mobileTree);
  const mobileHeader = mobileNodes.find((n) => n.type === "SectionHeader");
  assert.equal(mobileHeader.props.boardCompact, true);
  assert.equal(mobileHeader.props.compact, true);
  const mobileSegments = mobileNodes.find((n) => n.type === "Segments");
  assert.equal(mobileSegments.props.compact, true);
  const mobileOpenAction = mobileNodes.find((n) => n.type === panelExports.Action && n.props.label === translator.t("panelOpen"));
  assert.equal(mobileOpenAction.props.dense, false);
  assert.equal(mobileOpenAction.props.touchCompact, true);
  const mobileExpandedTree = panelExports.MatterBoardCardView({ ...baseProps, compactActions: false, expanded: true });
  const mobileAgentRow = collectNodes(mobileExpandedTree).find((n) => n.type === panelExports.LiveBoardAgentRow);
  assert.equal(mobileAgentRow.props.compact, true);

  const emptySummaryCard = { ...card, summary: "", subagents: [] };
  const emptySummaryTree = panelExports.MatterBoardCardView({ ...baseProps, card: emptySummaryCard, compactActions: true, expanded: false });
  const summaryPressables = collectNodes(emptySummaryTree).filter(
    (n) => n.type === "Pressable" && n.props?.accessibilityLabel === translator.t("openMatter", { title: card.title }),
  );
  assert.equal(summaryPressables.length, 0);

  translator.dispose();
});

test("board-panel cardRows: pure peer-worker aggregate card does not duplicate peers as fake L2 rows and domainMeta omits 0 results", () => {
  const translator = createTranslator("zh-CN");
  const reactMock = {
    Fragment: "Fragment",
    memo: (component) => component,
    useCallback: (fn) => fn,
    useEffect() {},
    useLayoutEffect() {},
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial }),
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
  };
  const rnMock = {
    ActivityIndicator: "ActivityIndicator",
    Platform: { OS: "web", select: (map) => map.web },
    Pressable: "Pressable",
    StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
    Text: "Text",
    View: "View",
  };
  const panelExports = transpileAndLoad("../client/matter/board-panel.tsx", "cardRows", {
    react: reactMock,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": rnMock,
    "@getpaseo/plugin/client": {
      useAgent: () => null,
      usePaseo: () => ({ agents: { ref: () => ({}) } }),
      useTranslation: () => ({ t: translator.t }),
      useWorkspaceLayout: () => null,
      useToast: () => ({ show() {}, error() {} }),
    },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => ({ show() {}, error() {} }) },
    "../../shared/matter-contracts": {},
    "../../shared/matter-state": matterState,
    "../icons": { companionIcons: {} },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ runningEffect: "comet" }) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, status: "ready", retry() {}, refresh: async () => {} }) },
    "./done-filter": doneFilter,
    "./generated-message": generated,
    "./messages": { matterMessages },
    "./model": matterModel,
    "./open-agent": { openMatterAgentInMainPane() {} },
    "./shared-clock": { useSharedSecondClock: () => Date.now() },
    "./sort-order": sortOrder,
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: "AgentRow",
      SectionHeader: "SectionHeader",
      Segments: "Segments",
      TaskList: "TaskList",
      Timer: "Timer",
      agentRowHeight: 32,
      panelColors: () => ({}),
    },
    "./execution-panel-model": executionModel,
    "./execution-timeline": { observeSubtasks: () => () => {} },
  });

  const peerCard = {
    matterId: "prism-p1",
    agentId: "w-1",
    leadAgentId: null,
    parentAgentId: "root-0",
    workspaceId: "ws-1",
    title: "Prism P1 体验补齐与架构加固",
    status: "review",
    agentStatus: "closed",
    attentions: [],
    subagents: [],
    batchMembers: [
      { agentId: "w-4", parentAgentId: "root-0", depth: 1, title: "P1-4 侧栏性能优化", status: "closed", pendingPermissionCount: 0, archived: false },
      { agentId: "w-3", parentAgentId: "root-0", depth: 1, title: "P1-3 服务端 Store GC", status: "closed", pendingPermissionCount: 0, archived: false },
      { agentId: "w-2", parentAgentId: "root-0", depth: 1, title: "P1-2 执行面板升级", status: "closed", pendingPermissionCount: 0, archived: false },
      { agentId: "w-1", parentAgentId: "root-0", depth: 1, title: "P1-1 旁聊防重护栏", status: "closed", pendingPermissionCount: 0, archived: false },
    ],
    executors: [{ agentId: "w-1" }, { agentId: "w-2" }, { agentId: "w-3" }, { agentId: "w-4" }],
    batches: [{ batchId: "b-1" }],
    results: [],
    acceptance: { executorCount: 4, batchCount: 1, resultCount: 0, readyForAcceptance: true },
    archived: false,
  };

  const rows = panelExports.cardRows(peerCard, translator.t);
  assert.equal(rows.length, 4, "4 peer workers must render exactly 4 rows, never 8");
  assert.ok(rows.every((row) => row.depth === 1), "all 4 peers stay at depth 1");
  assert.deepEqual(
    rows.map((row) => row.title),
    ["P1-4 侧栏性能优化", "P1-3 服务端 Store GC", "P1-2 执行面板升级", "P1-1 旁聊防重护栏"],
  );

  // Genuine nested child under the primary peer (w-1) still attaches at depth 2 without duplicating siblings
  const nestedCard = {
    ...peerCard,
    batchMembers: [
      ...peerCard.batchMembers,
      { agentId: "w-1-sub", parentAgentId: "w-1", depth: 2, title: "子任务检查", status: "closed", pendingPermissionCount: 0, archived: false },
    ],
  };
  const nestedRows = panelExports.cardRows(nestedCard, translator.t);
  assert.equal(nestedRows.length, 5);
  assert.equal(nestedRows.filter((row) => row.depth === 2).length, 1);
  assert.equal(nestedRows.find((row) => row.id === "w-1-sub").depth, 2);

  // domainMeta omits misleading "0 结果" when batchCount > 0 and resultCount === 0
  assert.equal(matterModel.formatMatterDomainMeta(peerCard, translator.t), "4 代理 · 1 批");
  assert.equal(
    matterModel.formatMatterDomainMeta(
      { ...peerCard, acceptance: { executorCount: 4, batchCount: 1, resultCount: 4 } },
      translator.t,
    ),
    "4 代理 · 1 批 · 4 结果",
  );

  translator.dispose();
});
