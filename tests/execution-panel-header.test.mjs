import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import * as execution from "../client/matter/execution-panel-model.ts";
import * as generated from "../client/matter/generated-message.ts";
import { matterMessages } from "../client/matter/messages.ts";
import * as model from "../client/matter/model.ts";
import * as timing from "../shared/matter-timing.ts";

const { summarizeSubagentBatchPurpose } = execution;
const TRIANGLE_OR_ARROW = /[▴▾▲▼▸◂▶◀△▽↑↓←→]/;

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

function loadSubagentTreeHarness() {
  const source = readFileSync(new URL("../client/matter/subagent-tree.tsx", import.meta.url), "utf8");
  const elementsSource = readFileSync(new URL("../client/matter/execution-panel-elements.tsx", import.meta.url), "utf8");
  const jsx = (type, props, key) => ({ type, props, key });
  const stateSlots = [];
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in stateSlots)) stateSlots[index] = typeof initial === "function" ? initial() : initial;
      return [
        stateSlots[index],
        value => {
          stateSlots[index] = typeof value === "function" ? value(stateSlots[index]) : value;
        },
      ];
    },
    useRef(initial) {
      return hooks.useState({ current: initial })[0];
    },
    useMemo(factory) {
      return factory();
    },
    useEffect() {},
    useLayoutEffect(fn) {
      fn();
    },
  };

  let currentLocale = "zh-CN";
  let currentTranslator = createTranslator(currentLocale);
  const capturedHeaders = [];
  const capturedActions = [];

  const ActionStub = props => {
    capturedActions.push(props);
    return { type: "Action", props };
  };

  const sharedModules = {
    "./model": model,
    "./execution-panel-model": execution,
    "./generated-message": generated,
    "../../shared/matter-timing": timing,
    "./messages": { matterMessages },
    "../status/comet-border": { isDarkTheme: () => false },
    react: hooks,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": {
      AccessibilityInfo: { addEventListener: () => ({ remove() {} }), isReduceMotionEnabled: async () => true },
      Animated: { Value: class { constructor(v) { this.v = v; } setValue(v) { this.v = v; } }, View: "AnimatedView" },
      PixelRatio: { getFontScale: () => 1 },
      Platform: { OS: "web", select: options => options.web ?? options.default },
      Pressable: "Pressable",
      StyleSheet: { create: value => value },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      usePaseo: () => ({ agents: { ref: () => ({ timeline: {} }) } }),
      useAgent: () => null,
      useTranslation: () => ({ locale: currentLocale, t: currentTranslator.t }),
      useAgents: () => [],
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true, enableSubagentTree: true }) },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: { matters: [] }, driver: null }) },
    "./execution-timeline": {
      createChildSampler: () => ({ request() {}, dispose() {} }),
      observeSubtasks: () => () => {},
    },
    "./open-agent": { openMatterAgentInMainPane() {} },
  };

  const { outputText: elementsJs } = ts.transpileModule(elementsSource, {
    fileName: "execution-panel-elements.tsx",
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const elementsExports = {};
  new Function("exports", "require", elementsJs)(elementsExports, id => sharedModules[id] ?? {});

  const treeModules = {
    ...sharedModules,
    "./execution-panel-elements": {
      ...elementsExports,
      Action: ActionStub,
      SectionHeader(props) {
        capturedHeaders.push(props);
        const rendered = elementsExports.SectionHeader(props);
        return rendered;
      },
      AgentRow: "AgentRow",
      ElapsedTotal: "ElapsedTotal",
      Segments: "Segments",
      TaskList: "TaskList",
      compactAgentRowHeight: 44,
    },
  };

  const { outputText: treeJs } = ts.transpileModule(source + "\nexport { Panel };", {
    fileName: "subagent-tree.tsx",
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const treeExports = {};
  new Function("exports", "require", treeJs)(treeExports, id => treeModules[id] ?? {});

  const walk = node => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (node.type === elementsExports.Action) {
      capturedActions.push(node.props);
      return;
    }
    if (typeof node.type === "function") {
      walk(node.type(node.props));
      return;
    }
    walk(node.props?.children);
  };

  function renderPanel({ rows, locale = "zh-CN", compact = false, foregroundIds, tasks }) {
    currentTranslator.dispose();
    currentLocale = locale;
    currentTranslator = createTranslator(locale);
    capturedHeaders.length = 0;
    capturedActions.length = 0;
    stateSlots.length = 0;
    cursor = 0;
    const refs = new Map(rows.map(row => [row.id, { id: row.id, hostId: "host-1" }]));
    const foreground = new Set(foregroundIds ?? rows.filter(row => row.tone === "running").map(row => row.id));
    const root = treeExports.Panel({
      agentId: "root",
      host: { id: "host-1" },
      workspaceId: "ws-main",
      selfRef: { id: "root", hostId: "host-1" },
      selfTitle: "Main",
      client: { workspaceLayout: id => id },
      layout: { compact },
      theme: { colors: { border: "#ddd", surface1: "#fff", foreground: "#111" } },
      tasks: tasks ?? { tasks: [], doneCount: 0, hasUnfinished: false, tracker: { tasks: [], timestamp: 0 } },
      rows,
      byId: new Map(),
      approvals: new Map(),
      refs,
      foreground,
    });
    walk(root);
    return {
      root,
      headers: [...capturedHeaders],
      header: capturedHeaders.at(-1),
      actions: [...capturedActions],
    };
  }

  return {
    renderPanel,
    dispose() {
      currentTranslator.dispose();
    },
  };
}

function makeRow(id, title, tone, extra = {}) {
  return {
    id,
    parentId: "root",
    workspaceId: "ws-main",
    title,
    tone,
    createdAtMs: 1000,
    depth: 1,
    isLastSibling: false,
    hasContinuingL1Trunk: false,
    branchTone: tone,
    trunkTone: tone,
    ...extra,
  };
}

test("panelExpand and panelCollapse are plain text without triangles and locale keys stay aligned", () => {
  const resources = matterMessages.resources;
  assert.deepEqual(Object.keys(resources["zh-CN"]).sort(), Object.keys(resources.en).sort());

  const expected = {
    en: {
      panelExpand: "Expand",
      panelCollapse: "Collapse",
      stop: "Stop",
      confirmStop: "Confirm stop",
      stopping: "Stopping",
      panelRunning: "· 2 running",
    },
    "zh-CN": {
      panelExpand: "展开",
      panelCollapse: "收起",
      stop: "停止",
      confirmStop: "确认停止",
      stopping: "停止中",
      panelRunning: "· 2 运行中",
    },
  };

  for (const locale of ["en", "zh-CN"]) {
    const { t, dispose } = createTranslator(locale);
    try {
      assert.equal(t("panelExpand"), expected[locale].panelExpand);
      assert.equal(t("panelCollapse"), expected[locale].panelCollapse);
      assert.equal(t("stop"), expected[locale].stop);
      assert.equal(t("confirmStop"), expected[locale].confirmStop);
      assert.equal(t("stopping"), expected[locale].stopping);
      assert.equal(t("panelRunning", { count: 2 }), expected[locale].panelRunning);

      for (const key of ["panelExpand", "panelCollapse", "stop", "confirmStop", "stopping"]) {
        const value = t(key);
        assert.equal(TRIANGLE_OR_ARROW.test(value), false, `unexpected symbol in ${locale}.${key}: ${value}`);
      }
    } finally {
      dispose();
    }
  }
});

test("subagent-tree header omits redundant running suffix, keeps approval/stopped suffixes, and aligns right-side actions", t => {
  const harness = loadSubagentTreeHarness();
  t.after(() => harness.dispose());

  const runningRows = [
    makeRow("w1", "Prism 投递持久化", "running", { matterId: "m1", matterTitle: "Prism 头栏体验优化" }),
    makeRow("w2", "Prism 性能诊断", "running", { matterId: "m1", matterTitle: "Prism 头栏体验优化" }),
  ];

  for (const [locale, compact, expectedBadge, expectedStop, expectedToggle] of [
    ["zh-CN", false, "子代理 0/2", "停止", "收起"],
    ["zh-CN", true, "子代理 0/2", "停止", "收起"],
    ["en", false, "Agents 0/2", "Stop", "Collapse"],
    ["en", true, "Agents 0/2", "Stop", "Collapse"],
  ]) {
    const { header, actions } = harness.renderPanel({ rows: runningRows, locale, compact });
    assert.equal(header.badge, expectedBadge);
    assert.equal(header.suffix, undefined);

    const stopAction = actions.find(action => action.testID === "matter-subagent-tree-stop");
    const toggleAction = actions.find(action => action.testID === "matter-subagent-tree-toggle");
    assert.ok(stopAction, "expected stop action in running header");
    assert.ok(toggleAction, "expected toggle action in running header");
    assert.equal(stopAction.label, expectedStop);
    assert.equal(toggleAction.label, expectedToggle);
    assert.equal(TRIANGLE_OR_ARROW.test(stopAction.label), false);
    assert.equal(TRIANGLE_OR_ARROW.test(toggleAction.label), false);
    assert.equal(stopAction.fill, undefined);
    assert.equal(toggleAction.fill, undefined);
    assert.equal(stopAction.dense, !compact);
    assert.equal(toggleAction.dense, !compact);
    assert.equal(toggleAction.chevron, "up");
  }

  const approvalRows = [
    makeRow("w1", "Prism 投递持久化", "permission"),
    makeRow("w2", "Prism 性能诊断", "running"),
  ];
  assert.equal(
    harness.renderPanel({ rows: approvalRows, locale: "zh-CN" }).header.suffix,
    "· 待审批 1",
  );
  assert.equal(
    harness.renderPanel({ rows: approvalRows, locale: "en" }).header.suffix,
    "· 1 pending",
  );

  const stoppedRows = [
    makeRow("w1", "Prism 投递持久化", "done"),
    makeRow("w2", "Prism 性能诊断", "stopped"),
  ];
  assert.equal(
    harness.renderPanel({ rows: stoppedRows, locale: "zh-CN" }).header.suffix,
    "已停止",
  );
  assert.equal(
    harness.renderPanel({ rows: stoppedRows, locale: "en" }).header.suffix,
    "Stopped",
  );

  const doneRows = [
    makeRow("w1", "Prism 投递持久化", "done"),
    makeRow("w2", "Prism 性能诊断", "done"),
  ];
  assert.equal(
    harness.renderPanel({ rows: doneRows, locale: "zh-CN" }).header.suffix,
    undefined,
  );
});

test("subagent-tree inlines combined elapsed total into the first section header instead of a standalone top row", t => {
  const harness = loadSubagentTreeHarness();
  t.after(() => harness.dispose());

  const rows = [
    makeRow("w1", "子代理 A", "done", { turnStartedAtMs: 2000, turnEndedAtMs: 8000 }),
  ];
  const tasks = {
    tasks: [
      { key: "t1", text: "步骤 1", status: "completed", startedAtMs: 1000, completedAtMs: 5000 },
    ],
    doneCount: 1,
    hasUnfinished: false,
    tracker: { tasks: [], timestamp: 1000 },
  };
  const { root, headers } = harness.renderPanel({ rows, tasks, locale: "zh-CN" });
  const panelChildren = root.props.children.props.children;
  const topLevelElapsed = (Array.isArray(panelChildren) ? panelChildren : [panelChildren])
    .filter(Boolean)
    .some(child => child.type === "View" && child.props?.children?.type === "ElapsedTotal");
  assert.equal(topLevelElapsed, false, "must not render a standalone top ElapsedTotal row");
  assert.equal(headers.length, 2, "renders both tasks and agents section headers");
  assert.equal(headers[0].children?.type, "ElapsedTotal");
  assert.equal(headers[0].children?.props?.whole, true);
  assert.equal(headers[0].children?.props?.ms, 7000);
  const agentChildren = Array.isArray(headers[1].children) ? headers[1].children : [headers[1].children];
  const agentElapsed = agentChildren.find(child => child?.type === "ElapsedTotal");
  assert.equal(agentElapsed?.props?.whole, false);
  assert.equal(agentElapsed?.props?.ms, 6000);
});

test("summarizeSubagentBatchPurpose preserves complete natural short sentences without hard length truncation", () => {
  const longSharedMatterTitle = "Prism 主会话执行树头栏展示、子代理标题总结与手机端紧凑体验优化";
  const sharedResult = summarizeSubagentBatchPurpose(
    [
      { title: "P1-A 优化头栏后缀", tone: "running", matterId: "m-long", matterTitle: longSharedMatterTitle },
      { title: "P1-B 统一右侧操作按钮", tone: "running", matterId: "m-long", matterTitle: longSharedMatterTitle },
    ],
    { locale: "zh-CN" },
  );
  assert.equal(sharedResult.title, longSharedMatterTitle);
  assert.equal(sharedResult.title.includes("…"), false);

  const singleLong = summarizeSubagentBatchPurpose(
    [{ title: "P2-A 完善主会话执行树头栏在桌面端与移动端自适应单行省略体验", tone: "running" }],
    { locale: "zh-CN" },
  );
  assert.equal(singleLong.title, "完善主会话执行树头栏在桌面端与移动端自适应单行省略体验");
  assert.equal(singleLong.title.includes("…"), false);

  const twoLongZh = summarizeSubagentBatchPurpose(
    [
      { title: "Prism P1-B 投递队列持久化与断线重连恢复机制落地", tone: "running" },
      { title: "Prism P2 性能瓶颈排查与宿主兼容边界源码诊断", tone: "running" },
    ],
    { locale: "zh-CN" },
  );
  assert.equal(twoLongZh.title, "Prism：投递队列持久化与断线重连恢复机制、性能瓶颈排查与宿主兼容边界诊断");
  assert.equal(twoLongZh.title.includes("…"), false);

  const threeLongZh = summarizeSubagentBatchPurpose(
    [
      { title: "Prism P1 去掉执行树头栏重复运行中后缀", tone: "running" },
      { title: "Prism P2 统一右侧停止与收起按钮视觉格式", tone: "running" },
      { title: "Prism P3 解除标题总结硬字数截断限制", tone: "done" },
    ],
    { locale: "zh-CN" },
  );
  assert.equal(
    threeLongZh.title,
    "Prism：去掉执行树头栏重复运行中后缀、统一右侧停止与收起按钮视觉格式等 3 项",
  );
  assert.equal(threeLongZh.title.includes("…"), false);
});
