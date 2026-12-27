import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import * as execution from "../client/matter/execution-panel-model.ts";
import * as generated from "../client/matter/generated-message.ts";
import * as model from "../client/matter/model.ts";
import * as timing from "../shared/matter-timing.ts";

const { summarizeSubagentBatchPurpose } = execution;

function item(title, tone = "running", extra = {}) {
  return { title, tone, ...extra };
}

test("shared matterTitle wins for 2 to 8 agents and stays concise", () => {
  const two = [
    item("P0-A 移除 Skill 安装器", "running", { matterId: "m1", matterTitle: "Prism 编排规则升级与执行树修复" }),
    item("P0-B 修复执行树连续性", "done", { matterId: "m1", matterTitle: "Prism 编排规则升级与执行树修复" }),
  ];
  assert.deepEqual(summarizeSubagentBatchPurpose(two, { locale: "zh-CN" }), {
    title: "Prism 编排规则升级与执行树修复",
    running: 1,
    approvals: 0,
    errors: 0,
  });

  const eight = Array.from({ length: 8 }, (_, index) =>
    item(`Worker ${index + 1}`, index < 3 ? "done" : "running", {
      matterId: "m-big",
      matterTitle: "Prism 活跃树与看板同步升级",
    }),
  );
  assert.deepEqual(summarizeSubagentBatchPurpose(eight, { locale: "zh-CN" }), {
    title: "Prism 活跃树与看板同步升级",
    running: 5,
    approvals: 0,
    errors: 0,
  });

  const singleWithDistinctMatter = [
    item("子任务细节", "running", { matterId: "m-single", matterTitle: "认证模块重构" }),
  ];
  assert.equal(summarizeSubagentBatchPurpose(singleWithDistinctMatter, { locale: "zh-CN" }).title, "认证模块重构");

  const partialSingleMatter = [
    item("Prism 投递队列持久化", "running", { matterId: "m1", matterTitle: "仅单代理事项" }),
    item("Prism 性能诊断", "running"),
  ];
  assert.equal(
    summarizeSubagentBatchPurpose(partialSingleMatter, { locale: "zh-CN" }).title,
    "Prism：投递队列持久化与性能诊断",
  );
});

test("two distinct matterTitles merge shared subject and compress filler", () => {
  const batch = [
    item("子代理 A", "running", { matterId: "m1", matterTitle: "Prism 投递持久化落地" }),
    item("子代理 B", "done", { matterId: "m2", matterTitle: "Prism 性能诊断处理" }),
  ];
  assert.equal(
    summarizeSubagentBatchPurpose(batch, { locale: "zh-CN" }).title,
    "Prism：投递持久化与性能诊断",
  );
});

test("two Chinese tasks with shared prefix extract subject, strip stage tags and compress tails", () => {
  const batch = [
    item("Prism P1-B 投递队列持久化落地", "running"),
    item("Prism P2 性能与宿主兼容源码诊断", "running"),
  ];
  const result = summarizeSubagentBatchPurpose(batch, { locale: "zh-CN" });
  assert.equal(result.title, "Prism：投递队列持久化、性能与宿主兼容诊断");
  assert.ok(!result.title.includes(" · "));
  assert.ok(!result.title.includes("P1-B"));
  assert.ok(!result.title.includes("P2"));

  const stageTagged = [
    item("P0-A 移除 Skill 安装器", "running"),
    item("P0-B 修复执行树连续性", "running"),
  ];
  assert.equal(
    summarizeSubagentBatchPurpose(stageTagged, { locale: "zh-CN" }).title,
    "移除 Skill 安装器与修复执行树连续性",
  );

  const zhModule = [
    item("支付模块退款校验", "running"),
    item("支付模块对账任务", "running"),
  ];
  assert.equal(
    summarizeSubagentBatchPurpose(zhModule, { locale: "zh-CN" }).title,
    "支付模块：退款校验与对账",
  );

  const noFalseSplit = [
    item("数据库读写分离", "running"),
    item("数据结构重构", "running"),
  ];
  assert.equal(
    summarizeSubagentBatchPurpose(noFalseSplit, { locale: "zh-CN" }).title,
    "数据库读写分离与数据结构重构",
  );
});

test("shared leading action verbs merge cleanly in Chinese and English", () => {
  assert.equal(
    summarizeSubagentBatchPurpose([item("修复 A"), item("修复 B")], { locale: "zh-CN" }).title,
    "修复 A 与 B",
  );
  assert.equal(
    summarizeSubagentBatchPurpose([item("修复登录超时"), item("修复会话丢失")], { locale: "zh-CN" }).title,
    "修复登录超时与会话丢失",
  );
  assert.equal(
    summarizeSubagentBatchPurpose([item("Fix A"), item("Fix B")], { locale: "en" }).title,
    "Fix A & B",
  );
  assert.equal(
    summarizeSubagentBatchPurpose(
      [item("Optimize query cache"), item("Improve sidebar rendering")],
      { locale: "en" },
    ).title,
    "Optimize query cache & sidebar rendering",
  );
  assert.equal(
    summarizeSubagentBatchPurpose(
      [item("Prism：修复登录超时"), item("Prism：修复会话丢失")],
      { locale: "zh-CN" },
    ).title,
    "Prism：修复登录超时与会话丢失",
  );
  assert.equal(
    summarizeSubagentBatchPurpose(
      [item("[Task] Auth login retry"), item("[Task] Auth token refresh")],
      { locale: "en" },
    ).title,
    "Auth: login retry & token refresh",
  );
});

test("3 to 8 parallel subagents summarize with subject, top two highlights and count suffix", () => {
  const zhFour = [
    item("Prism P1-B 投递持久化落地", "done"),
    item("Prism P2 性能止血处理", "running"),
    item("Prism P3 活跃树标题总结", "running"),
    item("Prism P4 看板样式优化", "permission"),
  ];
  assert.deepEqual(summarizeSubagentBatchPurpose(zhFour, { locale: "zh-CN" }), {
    title: "Prism：投递持久化、性能止血等 4 项",
    running: 2,
    approvals: 1,
    errors: 0,
  });

  const enFour = [
    item("Prism P1 Delivery persistence", "done"),
    item("Prism P2 Perf fixes", "running"),
    item("Prism P3 Title summary", "error"),
    item("Prism P4 Board polish", "running"),
  ];
  assert.deepEqual(summarizeSubagentBatchPurpose(enFour, { locale: "en" }), {
    title: "Prism: Delivery persistence, Perf fixes +2 more",
    running: 2,
    approvals: 0,
    errors: 1,
  });

  const zhEight = Array.from({ length: 8 }, (_, index) =>
    item(`#` + (index + 1) + ` 修复模块${index + 1}异常`, index < 4 ? "done" : "running"),
  );
  assert.equal(
    summarizeSubagentBatchPurpose(zhEight, { locale: "zh-CN" }).title,
    "修复模块1异常、模块2异常等 8 项",
  );

  const enEight = Array.from({ length: 8 }, (_, index) =>
    item(`#${index + 1} Audit service ${index + 1}`, "running"),
  );
  assert.equal(
    summarizeSubagentBatchPurpose(enEight, { locale: "en" }).title,
    "Audit service 1, service 2 +6 more",
  );
});

test("title remains completely stable across 0/2 -> 1/2 -> 2/2 progression", () => {
  const stage0 = [
    item("Prism P1-B 投递队列持久化落地", "running"),
    item("Prism P2 性能与宿主兼容源码诊断", "running"),
  ];
  const stage1 = [
    item("Prism P1-B 投递队列持久化落地", "done"),
    item("Prism P2 性能与宿主兼容源码诊断", "running"),
  ];
  const stage2 = [
    item("Prism P1-B 投递队列持久化落地", "done"),
    item("Prism P2 性能与宿主兼容源码诊断", "done"),
  ];

  const p0 = summarizeSubagentBatchPurpose(stage0, { locale: "zh-CN" });
  const p1 = summarizeSubagentBatchPurpose(stage1, { locale: "zh-CN" });
  const p2 = summarizeSubagentBatchPurpose(stage2, { locale: "zh-CN" });

  assert.equal(p0.title, p1.title);
  assert.equal(p1.title, p2.title);
  assert.deepEqual([p0.running, p1.running, p2.running], [2, 1, 0]);
});

test("edge cases: empty, single, short identifiers, deduplication, single-arg compatibility and full natural phrasing", () => {
  assert.deepEqual(summarizeSubagentBatchPurpose([]), {
    title: "",
    running: 0,
    approvals: 0,
    errors: 0,
  });
  assert.equal(summarizeSubagentBatchPurpose([item("   ")]).title, "");
  assert.equal(summarizeSubagentBatchPurpose([item("A1")]).title, "A1");
  assert.equal(summarizeSubagentBatchPurpose([item("B")]).title, "B");
  assert.equal(summarizeSubagentBatchPurpose([item("A1"), item("A2")]).title, "A1 & A2");
  assert.equal(
    summarizeSubagentBatchPurpose([item("#1 回归测试"), item("#2 回归测试"), item("#3 回归测试")]).title,
    "回归测试",
  );
  assert.equal(
    summarizeSubagentBatchPurpose([item("Fix build"), item("Fix build"), item("Fix lint")], { locale: "en" }).title,
    "Fix build & lint",
  );
  assert.equal(
    summarizeSubagentBatchPurpose([item("Prism 投递持久化落地"), item("Prism 性能诊断处理")]).title,
    "Prism：投递持久化与性能诊断",
  );

  const longBatch = [
    item("Workspace synchronization and cross-host event replay pipeline hardening", "running"),
    item("Deterministic persistence recovery verification across crash restarts", "running"),
    item("Telemetry latency diagnostics and memory allocation profiling", "running"),
    item("Compact mobile layout rendering verification", "running"),
  ];
  const longResult = summarizeSubagentBatchPurpose(longBatch, { locale: "en" }).title;
  assert.ok(longResult.endsWith(" +2 more"), `expected count suffix to be preserved, got: ${longResult}`);
  assert.ok(!longResult.includes("…"), `expected no artificial truncation ellipsis, got: ${longResult}`);
  assert.equal(
    longResult,
    "Workspace synchronization and cross-host event replay pipeline hardening, Deterministic persistence recovery verification across crash restarts +2 more",
  );
});

test("subagent-tree wires matter.id / matter.title labels, card fallback and locale into batch purpose", () => {
  const source = readFileSync(new URL("../client/matter/subagent-tree.tsx", import.meta.url), "utf8");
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
  const baseMs = Date.parse("2026-12-24T12:00:00Z");
  let currentLocale = "zh-CN";
  const agentStore = {
    agents: [
      {
        id: "w1",
        workspaceId: "ws-main",
        hostId: "host-1",
        ref: { id: "w1", hostId: "host-1" },
        status: "running",
        labels: { "matter.parent_lead_id": "root", "matter.id": "matter-shared" },
        metadata: {},
        createdAt: new Date(baseMs + 1000).toISOString(),
        provider: "codex",
        model: "gpt",
        currentModeId: "auto",
        title: "Prism P1-B 投递队列持久化落地",
      },
      {
        id: "w2",
        workspaceId: "ws-main",
        hostId: "host-1",
        ref: { id: "w2", hostId: "host-1" },
        status: "running",
        labels: { "matter.parent_lead_id": "root", "matter.id": "matter-shared" },
        metadata: {},
        createdAt: new Date(baseMs + 1200).toISOString(),
        provider: "codex",
        model: "gpt",
        currentModeId: "auto",
        title: "Prism P2 性能与宿主兼容源码诊断",
      },
    ],
    cards: [
      {
        matterId: "matter-shared",
        agentId: "root",
        workspaceId: "ws-main",
        parentAgentId: null,
        title: "Prism 执行面板稳定性升级",
        attentions: [],
        subagents: [],
      },
    ],
  };
  const capturedHeaders = [];
  const modules = {
    "./model": model,
    "./execution-panel-model": execution,
    "./generated-message": generated,
    "../../shared/matter-timing": timing,
    react: hooks,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { StyleSheet: { create: value => value }, View: "View", Text: "Text" },
    "@getpaseo/plugin/client": {
      usePaseo: () => ({ agents: { ref: () => ({ timeline: {} }) } }),
      useAgent: () => null,
      useTranslation: () => ({ locale: currentLocale, t: key => key }),
      useAgents: ({ where, groupBy }) =>
        agentStore.agents
          .filter(where)
          .map(agent => (groupBy ? { ...groupBy(agent), items: [agent.ref] } : agent.ref)),
    },
    "@getpaseo/plugin/client/ui": {
      ScrollView: "ScrollView",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true, enableSubagentTree: true }) },
    "./board-store": {
      useSharedWorkspaceBoard: () => ({ snapshot: { matters: agentStore.cards }, driver: null }),
    },
    "./execution-panel-elements": {
      Action: "Action",
      AgentRow: "AgentRow",
      ElapsedTotal: "ElapsedTotal",
      SectionHeader(props) {
        capturedHeaders.push(props);
        return null;
      },
      Segments: "Segments",
      TaskList: "TaskList",
      panelColors: () => ({ marks: {} }),
      compactAgentRowHeight: 44,
    },
    "./execution-timeline": {
      createChildSampler: () => ({ request() {}, dispose() {} }),
      observeSubtasks: () => () => {},
    },
    "./messages": { matterMessages: {} },
    "./open-agent": { openMatterAgentInMainPane() {} },
  };
  const { outputText } = ts.transpileModule(source + "\nexport { Session, Panel };", {
    fileName: "subagent-tree.tsx",
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, id => modules[id] ?? {});

  cursor = 0;
  const sessionTree = exports.Session({
    agentId: "root",
    host: { id: "host-1" },
    workspaceId: "ws-main",
    selfRef: { id: "root", hostId: "host-1" },
    selfTitle: "Main",
    client: { workspaceLayout: id => id },
    layout: { compact: false },
    theme: { colors: {} },
  });
  const panelElement = sessionTree.props.children.find(child => child?.type === exports.Panel);
  assert.ok(panelElement);
  assert.deepEqual(
    panelElement.props.rows.map(row => [row.id, row.matterId, row.matterTitle]),
    [
      ["w1", "matter-shared", "Prism 执行面板稳定性升级"],
      ["w2", "matter-shared", "Prism 执行面板稳定性升级"],
    ],
  );

  const walk = node => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node.type === "function") {
      walk(node.type(node.props));
      return;
    }
    walk(node.props?.children);
  };
  stateSlots.length = 0;
  cursor = 0;
  walk(panelElement);
  assert.equal(capturedHeaders.at(-1)?.title, "Prism 执行面板稳定性升级");

  capturedHeaders.length = 0;
  agentStore.agents = [
    {
      ...agentStore.agents[0],
      labels: {
        "matter.parent_lead_id": "root",
        "matter.id": "matter-explicit",
        "matter.title": "Prism 显式事项标签标题",
      },
    },
    {
      ...agentStore.agents[1],
      labels: {
        "matter.parent_lead_id": "root",
        "matter.id": "matter-explicit",
        "matter.title": "Prism 显式事项标签标题",
      },
    },
  ];
  stateSlots.length = 0;
  cursor = 0;
  const explicitSession = exports.Session({
    agentId: "root",
    host: { id: "host-1" },
    workspaceId: "ws-main",
    selfRef: { id: "root", hostId: "host-1" },
    selfTitle: "Main",
    client: { workspaceLayout: id => id },
    layout: { compact: false },
    theme: { colors: {} },
  });
  const explicitPanel = explicitSession.props.children.find(child => child?.type === exports.Panel);
  stateSlots.length = 0;
  cursor = 0;
  walk(explicitPanel);
  assert.equal(capturedHeaders.at(-1)?.title, "Prism 显式事项标签标题");

  capturedHeaders.length = 0;
  currentLocale = "en";
  agentStore.agents = [
    { ...agentStore.agents[0], labels: { "matter.parent_lead_id": "root" }, title: "Prism P1 Delivery persistence" },
    { ...agentStore.agents[1], labels: { "matter.parent_lead_id": "root" }, title: "Prism P2 Perf fixes" },
    {
      ...agentStore.agents[0],
      id: "w3",
      ref: { id: "w3", hostId: "host-1" },
      labels: { "matter.parent_lead_id": "root" },
      createdAt: new Date(baseMs + 1400).toISOString(),
      title: "Prism P3 Title summary",
    },
  ];
  agentStore.cards = [];
  stateSlots.length = 0;
  cursor = 0;
  const enSession = exports.Session({
    agentId: "root",
    host: { id: "host-1" },
    workspaceId: "ws-main",
    selfRef: { id: "root", hostId: "host-1" },
    selfTitle: "Main",
    client: { workspaceLayout: id => id },
    layout: { compact: false },
    theme: { colors: {} },
  });
  const enPanel = enSession.props.children.find(child => child?.type === exports.Panel);
  stateSlots.length = 0;
  cursor = 0;
  walk(enPanel);
  assert.equal(capturedHeaders.at(-1)?.title, "Prism: Delivery persistence, Perf fixes +1 more");
});
