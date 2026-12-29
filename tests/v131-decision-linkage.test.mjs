import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import * as matterContracts from "../shared/matter-contracts.ts";
import * as matterDomain from "../shared/matter-domain.ts";
import * as matterState from "../shared/matter-state.ts";
import * as matterSummary from "../shared/matter-summary.ts";
import * as matterTiming from "../shared/matter-timing.ts";
import { MATTER_ID_LABEL, MATTER_ROLE_LABEL } from "../shared/matter-domain.ts";
import { buildWorkspaceBoardSnapshot } from "../server/matter/board-engine.ts";
import { buildGlobalInboxSnapshot } from "../server/matter/global-inbox.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import * as doneFilter from "../client/matter/done-filter.ts";
import * as executionModel from "../client/matter/execution-panel-model.ts";
import * as generatedMessage from "../client/matter/generated-message.ts";
import { matterMessages } from "../client/matter/messages.ts";
import * as matterModel from "../client/matter/model.ts";
import * as permissionRpc from "../client/matter/permission-rpc.ts";
import * as sortOrder from "../client/matter/sort-order.ts";

const lightTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f5f5",
    surface2: "#e8e8e8",
    border: "#d4d4d8",
    foreground: "#111827",
    foregroundMuted: "#6b7280",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusDanger: "#dc2626",
    statusWarning: "#d97706",
    statusSuccess: "#16a34a",
  },
};

function transpileClientModule(relPath, extraExports = "") {
  const source = readFileSync(new URL("../client/" + relPath, import.meta.url), "utf8");
  const suffix = extraExports ? `\nexport { ${extraExports} };` : "";
  const { outputText } = ts.transpileModule(source + suffix, {
    fileName: relPath,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return outputText;
}

function createMiniRenderer() {
  const instances = new Map();
  let activeInstance = null;
  const Fragment = Symbol("Fragment");

  function depsEqual(prev, next) {
    if (!prev || !next || prev.length !== next.length) return false;
    for (let idx = 0; idx < prev.length; idx += 1) {
      if (!Object.is(prev[idx], next[idx])) return false;
    }
    return true;
  }

  function jsx(type, props, key) {
    return { type, props: props ?? {}, key: key ?? props?.key ?? null };
  }

  const react = {
    Fragment,
    Component: class Component {
      constructor(props) {
        this.props = props;
        this.state = {};
      }
      setState(patch) {
        this.state = {
          ...this.state,
          ...(typeof patch === "function" ? patch(this.state, this.props) : patch),
        };
      }
    },
    memo(component) {
      return Object.assign((props) => component(props), {
        __memoTarget: component,
        displayName: component.displayName || component.name,
      });
    },
    useState(initial) {
      const inst = activeInstance;
      const idx = inst.hookIndex++;
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const prev = inst.hooks[idx];
        inst.hooks[idx] = typeof next === "function" ? next(prev) : next;
      };
      return [inst.hooks[idx], setState];
    },
    useRef(initial) {
      const inst = activeInstance;
      const idx = inst.hookIndex++;
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = { current: initial };
      }
      return inst.hooks[idx];
    },
    useMemo(factory, deps) {
      const inst = activeInstance;
      const idx = inst.hookIndex++;
      const prev = inst.hooks[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        inst.hooks[idx] = { value: factory(), deps };
      }
      return inst.hooks[idx].value;
    },
    useCallback(fn, deps) {
      return react.useMemo(() => fn, deps);
    },
    useEffect(effect, deps) {
      const inst = activeInstance;
      const idx = inst.hookIndex++;
      const prev = inst.hooks[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        inst.pendingEffects.push({ idx, effect, deps, prevCleanup: prev?.cleanup });
      }
    },
    useLayoutEffect(effect, deps) {
      return react.useEffect(effect, deps);
    },
  };

  function resolveNode(node, path, seenPaths) {
    if (node == null || typeof node === "boolean") return null;
    if (typeof node === "string" || typeof node === "number") return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => resolveNode(child, `${path}[${idx}]`, seenPaths));
    }
    if (typeof node.type === "function") {
      if (node.type.prototype && typeof node.type.prototype.render === "function") {
        const keyPart = node.key != null ? `:${String(node.key)}` : "";
        const compName = node.type.displayName || node.type.name || "Class";
        const instPath = `${path}/${compName}${keyPart}`;
        seenPaths.add(instPath);
        let inst = instances.get(instPath);
        if (!inst || inst.type !== node.type) {
          inst = { type: node.type, hooks: [], pendingEffects: [], classInst: new node.type(node.props) };
          instances.set(instPath, inst);
        }
        inst.classInst.props = node.props;
        return resolveNode(inst.classInst.render(), instPath, seenPaths);
      }
      const keyPart = node.key != null ? `:${String(node.key)}` : "";
      const compName = node.type.displayName || node.type.name || "Fn";
      const instPath = `${path}/${compName}${keyPart}`;
      seenPaths.add(instPath);
      let inst = instances.get(instPath);
      if (!inst || inst.type !== node.type) {
        inst = { type: node.type, hooks: [], pendingEffects: [] };
        instances.set(instPath, inst);
      }
      inst.hookIndex = 0;
      inst.pendingEffects = [];
      const prevActive = activeInstance;
      activeInstance = inst;
      let rendered;
      try {
        rendered = node.type(node.props);
      } finally {
        activeInstance = prevActive;
      }
      return resolveNode(rendered, instPath, seenPaths);
    }
    if (node.type === Fragment) {
      return resolveNode(node.props.children, `${path}/Fragment`, seenPaths);
    }
    const nextProps = { ...node.props };
    if ("children" in nextProps) {
      nextProps.children = resolveNode(nextProps.children, `${path}/${String(node.type)}`, seenPaths);
    }
    return { ...node, props: nextProps };
  }

  function render(element) {
    const seenPaths = new Set();
    const tree = resolveNode(element, "root", seenPaths);
    for (const [instPath, inst] of [...instances.entries()]) {
      if (!seenPaths.has(instPath)) {
        for (const hook of inst.hooks) {
          if (hook && typeof hook.cleanup === "function") {
            hook.cleanup();
          }
        }
        instances.delete(instPath);
      }
    }
    for (const instPath of seenPaths) {
      const inst = instances.get(instPath);
      if (!inst || inst.pendingEffects.length === 0) continue;
      const queue = inst.pendingEffects.splice(0);
      for (const item of queue) {
        if (typeof item.prevCleanup === "function") {
          item.prevCleanup();
        }
        const cleanup = item.effect();
        inst.hooks[item.idx] = { deps: item.deps, cleanup: typeof cleanup === "function" ? cleanup : null };
      }
    }
    return tree;
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === "function") {
          hook.cleanup();
        }
      }
    }
    instances.clear();
  }

  return { react, jsx, Fragment, render, unmount };
}

function collectNodes(tree, out = []) {
  if (!tree || typeof tree !== "object") return out;
  if (Array.isArray(tree)) {
    for (const item of tree) collectNodes(item, out);
    return out;
  }
  out.push(tree);
  if (tree.props && "children" in tree.props) {
    collectNodes(tree.props.children, out);
  }
  return out;
}

function collectText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (node.props && "children" in node.props) return collectText(node.props.children);
  return "";
}

function createTranslator(messages, locale) {
  return (key, vars) => {
    const i18n = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
    try {
      return i18n.t(messages, key, vars);
    } finally {
      i18n.dispose();
    }
  };
}

function makeAgent(id, overrides = {}) {
  return {
    id,
    workspaceId: "ws-main",
    title: overrides.title ?? id,
    status: "idle",
    parentAgentId: null,
    createdAt: "2026-12-29T08:00:00.000Z",
    updatedAt: "2026-12-29T08:05:00.000Z",
    labels: {},
    ...overrides,
  };
}

function makePeerDecisionCard(overrides = {}) {
  return {
    matterId: "m-peer-2l",
    agentId: "w-1",
    leadAgentId: null,
    isPeerWorkerGroup: true,
    parentAgentId: "l0-main",
    rootAgentId: "l0-main",
    workspaceId: "ws-current",
    title: "并列代码检查",
    status: "waiting_user",
    attentionKind: "decision",
    executionState: "waiting_decision",
    reportedStatus: "waiting_user",
    stage: "待拍板",
    summary: "请确认是否直接合入方案 A",
    progress: 80,
    needsUser: true,
    needsUserReason: "请确认是否直接合入方案 A",
    recommendation: "采用方案 A 并补充边界单测",
    attentions: [
      {
        source: "reported",
        agentId: "w-1",
        agentTitle: "并列代码检查",
        isSubagent: false,
        summary: "请确认是否直接合入方案 A",
        detail: "两路 worker 已完成对比分析",
        recommendation: "采用方案 A 并补充边界单测",
        permissionId: null,
        timestamp: "2026-12-29T08:10:00.000Z",
      },
    ],
    lastActivityAt: "2026-12-29T08:10:00.000Z",
    lastTurnStartedAt: "2026-12-29T08:00:00.000Z",
    turnId: "turn-1",
    turnStartedAt: "2026-12-29T08:00:00.000Z",
    turnEndedAt: "2026-12-29T08:09:00.000Z",
    agentStatus: "idle",
    hasRunningDescendant: false,
    hasLiveError: false,
    archived: false,
    hidden: false,
    completedAt: null,
    statusChangedAt: "2026-12-29T08:10:00.000Z",
    createdAt: "2026-12-29T08:00:00.000Z",
    resolutionToken: "tok-peer-1",
    executors: [
      { agentId: "w-1", role: "worker", status: "idle" },
      { agentId: "w-2", role: "worker", status: "idle" },
    ],
    batchMembers: [
      { agentId: "w-1", title: "静态分析", status: "idle", pendingPermissionCount: 0, parentAgentId: "l0-main" },
      { agentId: "w-2", title: "单测回归", status: "idle", pendingPermissionCount: 0, parentAgentId: "l0-main" },
    ],
    subagents: [],
    batches: [],
    results: [],
    ...overrides,
  };
}

test("1. store.markMatterAdopted: 清除待决策状态并切回 working，保护 done/已归档/隐藏/不存在且不破坏 persist:false", () => {
  const store = new MatterBoardStore({ persist: false });
  assert.equal(store.isPersistenceEnabled(), false);

  store.upsertMatter("m-adopt-1", {
    matterId: "m-adopt-1",
    agentId: "w-1",
    executorIds: ["w-1", "w-2"],
    workspaceId: "ws-main",
    title: "2 层直派任务",
    reportedStatus: "waiting_user",
    reportedAt: "2026-12-29T08:10:00.000Z",
    needsUser: true,
    needsUserReason: "等待用户确认方案",
    recommendation: "执行方案 A",
    completedAt: "2026-12-29T08:09:00.000Z",
  });

  // 按 matterId 命中
  const adoptedAt = "2026-12-29T08:11:00.000Z";
  assert.equal(store.markMatterAdopted("m-adopt-1", adoptedAt), true);
  const rec1 = store.getMatterById("m-adopt-1");
  assert.equal(rec1?.needsUser, false);
  assert.equal(rec1?.needsUserReason, null);
  assert.equal(rec1?.recommendation, null);
  assert.equal(rec1?.attentionAckAt, adoptedAt);
  assert.equal(rec1?.reportedStatus, "working");
  assert.equal(rec1?.statusReportedAt, adoptedAt);
  assert.equal(rec1?.completedAt, null);
  assert.equal(rec1?.updatedAt, adoptedAt);

  // 再次写入待决策后，按关联子 worker agentId 命中
  store.upsertMatter("m-adopt-1", {
    matterId: "m-adopt-1",
    reportedStatus: "blocked",
    reportedAt: "2026-12-29T08:12:00.000Z",
    needsUser: true,
    needsUserReason: "阻塞待决策",
    recommendation: "回滚后重跑",
  });
  const adoptedAt2 = "2026-12-29T08:13:00.000Z";
  assert.equal(store.markMatterAdopted("w-2", adoptedAt2), true);
  const rec2 = store.getMatterById("m-adopt-1");
  assert.equal(rec2?.needsUser, false);
  assert.equal(rec2?.recommendation, null);
  assert.equal(rec2?.reportedStatus, "working");
  assert.equal(rec2?.attentionAckAt, adoptedAt2);
  assert.equal(rec2?.statusReportedAt, adoptedAt2);

  // 原为 done 态：保留 reportedStatus = "done" 与原 completedAt
  store.upsertMatter("m-done-1", {
    matterId: "m-done-1",
    agentId: "lead-done",
    workspaceId: "ws-main",
    reportedStatus: "done",
    completedAt: "2026-12-29T07:00:00.000Z",
    needsUser: true,
    needsUserReason: "残余提示",
    recommendation: "无需操作",
  });
  assert.equal(store.markMatterAdopted("m-done-1", "2026-12-29T08:14:00.000Z"), true);
  const recDone = store.getMatterById("m-done-1");
  assert.equal(recDone?.reportedStatus, "done");
  assert.equal(recDone?.completedAt, "2026-12-29T07:00:00.000Z");
  assert.equal(recDone?.needsUser, false);
  assert.equal(recDone?.recommendation, null);
  assert.equal(recDone?.attentionAckAt, "2026-12-29T08:14:00.000Z");

  // 已归档、已隐藏、不存在、空白入参均返回 false
  store.archiveMatter("m-archived", "ws-main");
  assert.equal(store.markMatterAdopted("m-archived", adoptedAt), false);

  store.upsertMatter("m-hidden", {
    matterId: "m-hidden",
    agentId: "w-hidden",
    workspaceId: "ws-main",
    hidden: true,
    needsUser: true,
    recommendation: "不应改写",
  });
  assert.equal(store.markMatterAdopted("m-hidden", adoptedAt), false);
  assert.equal(store.getMatterById("m-hidden")?.needsUser, true);

  assert.equal(store.markMatterAdopted("non-existent-matter", adoptedAt), false);
  assert.equal(store.markMatterAdopted("   ", adoptedAt), false);
});

test("2. buildGlobalInboxSnapshot: 2 层聚合卡 decision 项透出 isPeerWorkerGroup + parentAgentId 并路由至 L0，markMatterAdopted 后即时切回 working 并移除待处理项", () => {
  const store = new MatterBoardStore({ persist: false });
  const l0Main = makeAgent("l0-main", {
    workspaceId: "ws-main",
    title: "L0 主会话",
    status: "idle",
  });
  const worker1 = makeAgent("w-1", {
    workspaceId: "ws-worker",
    parentAgentId: "l0-main",
    title: "子任务 1",
    status: "idle",
    labels: { [MATTER_ID_LABEL]: "m-peer-2l", [MATTER_ROLE_LABEL]: "worker" },
  });
  const worker2 = makeAgent("w-2", {
    workspaceId: "ws-worker",
    parentAgentId: "l0-main",
    title: "子任务 2",
    status: "idle",
    labels: { [MATTER_ID_LABEL]: "m-peer-2l", [MATTER_ROLE_LABEL]: "worker" },
  });
  const lead3L = makeAgent("lead-3l", {
    workspaceId: "ws-main",
    parentAgentId: "l0-main",
    title: "3 层 Lead",
    status: "idle",
    labels: { [MATTER_ID_LABEL]: "m-lead-3l", [MATTER_ROLE_LABEL]: "lead" },
  });

  store.upsertMatter("m-peer-2l", {
    matterId: "m-peer-2l",
    agentId: "w-1",
    leadAgentId: null,
    executorIds: ["w-1", "w-2"],
    workspaceId: "ws-worker",
    title: "2 层直派并行调研",
    reportedStatus: "waiting_user",
    reportedAt: "2026-12-29T08:10:00.000Z",
    needsUser: true,
    needsUserReason: "请拍板采用哪套缓存策略",
    recommendation: "采用方案 B（双层 LRU）",
  });
  store.upsertMatter("m-lead-3l", {
    matterId: "m-lead-3l",
    agentId: "lead-3l",
    leadAgentId: "lead-3l",
    executorIds: ["lead-3l"],
    workspaceId: "ws-main",
    title: "3 层 Lead 研发任务",
    reportedStatus: "waiting_user",
    reportedAt: "2026-12-29T08:10:00.000Z",
    needsUser: true,
    needsUserReason: "确认接口契约字段",
    recommendation: "保留可选字段",
  });

  const allAgents = [l0Main, worker1, worker2, lead3L];
  const inboxSnap = buildGlobalInboxSnapshot({
    allAgents,
    store,
    revision: 1,
    nowIso: "2026-12-29T08:10:30.000Z",
  });
  matterContracts.globalInboxSnapshotSchema.parse(inboxSnap);

  const peerDecision = inboxSnap.items.find((item) => item.matterId === "m-peer-2l");
  assert.ok(peerDecision, "2 层聚合卡应产出 decision 待处理项");
  assert.equal(peerDecision.kind, "decision");
  assert.equal(peerDecision.isPeerWorkerGroup, true);
  assert.equal(peerDecision.parentAgentId, "l0-main");
  assert.equal(peerDecision.agentId, "l0-main", "2 层聚合卡 decision 必须直达 L0 主会话而非 w-1");
  assert.equal(peerDecision.targetWorkspaceId, "ws-main", "targetWorkspaceId 应优先指向父代理所在工作区");

  const leadDecision = inboxSnap.items.find((item) => item.matterId === "m-lead-3l");
  assert.ok(leadDecision, "3 层 Lead 应产出 decision 待处理项");
  assert.equal(leadDecision.isPeerWorkerGroup, false);
  assert.equal(leadDecision.agentId, "lead-3l");

  // 父代理不在目录中时，card.parentAgentId 为 null，保留 isPeerWorkerGroup=true 并回退至 card.workspaceId（由客户端安全屏蔽）
  const inboxWithoutParent = buildGlobalInboxSnapshot({
    allAgents: [worker1, worker2],
    store,
    revision: 2,
    nowIso: "2026-12-29T08:10:31.000Z",
  });
  matterContracts.globalInboxSnapshotSchema.parse(inboxWithoutParent);
  const fallbackPeerDecision = inboxWithoutParent.items.find((item) => item.matterId === "m-peer-2l");
  assert.ok(fallbackPeerDecision);
  assert.equal(fallbackPeerDecision.isPeerWorkerGroup, true);
  assert.equal(fallbackPeerDecision.parentAgentId, null);
  assert.equal(fallbackPeerDecision.targetWorkspaceId, "ws-worker");

  // 调用 markMatterAdopted 后，看板卡片立即切回 working 且全局待处理 decision 项立即消失
  assert.equal(store.markMatterAdopted("m-peer-2l", "2026-12-29T08:11:00.000Z"), true);
  const boardAfter = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [l0Main, worker1, worker2],
    allAgents,
    store,
    focusedAgentId: "l0-main",
  });
  const peerCardAfter = boardAfter.matters.find((card) => card.matterId === "m-peer-2l");
  assert.ok(peerCardAfter);
  assert.equal(peerCardAfter.status, "working");
  assert.equal(peerCardAfter.needsUser, false);
  assert.equal(peerCardAfter.recommendation, null);
  assert.deepEqual(peerCardAfter.attentions, []);

  const inboxAfter = buildGlobalInboxSnapshot({
    allAgents,
    store,
    revision: 3,
    nowIso: "2026-12-29T08:11:05.000Z",
  });
  assert.equal(
    inboxAfter.items.find((item) => item.matterId === "m-peer-2l"),
    undefined,
    "markMatterAdopted 后 2 层 decision 项应立即从全局待处理移除",
  );
});

test("3. board-panel.tsx: 2 层聚合卡有 parentAgentId 时展示 adoptRecommendationToMain 并路由至 L0（含追问与 matterId/adoptRecommendation），无 parentAgentId 时安全屏蔽", async () => {
  const renderer = createMiniRenderer();
  const t = createTranslator(matterMessages, "zh-CN");
  const sendCalls = [];
  const toasts = [];

  const peerWithParent = makePeerDecisionCard({
    matterId: "m-peer-2l",
    agentId: "w-1",
    parentAgentId: "l0-main",
  });
  const peerWithoutParent = makePeerDecisionCard({
    matterId: "m-peer-orphan",
    agentId: "w-orphan-1",
    parentAgentId: null,
    executors: [
      { agentId: "w-orphan-1", role: "worker", status: "idle" },
      { agentId: "w-orphan-2", role: "worker", status: "idle" },
    ],
    batchMembers: [
      { agentId: "w-orphan-1", title: "孤儿任务 1", status: "idle", pendingPermissionCount: 0, parentAgentId: null },
      { agentId: "w-orphan-2", title: "孤儿任务 2", status: "idle", pendingPermissionCount: 0, parentAgentId: null },
    ],
  });
  const lead3LCard = makePeerDecisionCard({
    matterId: "m-lead-3l",
    agentId: "lead-3l",
    leadAgentId: "lead-3l",
    isPeerWorkerGroup: false,
    parentAgentId: "l0-main",
    title: "3 层 Lead 事项",
    recommendation: "保留向后兼容字段",
    executors: [{ agentId: "lead-3l", role: "lead", status: "idle" }],
    batchMembers: [],
    attentions: [
      {
        source: "reported",
        agentId: "lead-3l",
        agentTitle: "3 层 Lead 事项",
        isSubagent: false,
        summary: "请确认字段策略",
        detail: null,
        recommendation: "保留向后兼容字段",
        permissionId: null,
        timestamp: "2026-12-29T08:10:00.000Z",
      },
    ],
  });

  const snapshot = {
    workspaceId: "ws-current",
    effectiveRootAgentId: "l0-main",
    viewMode: "auto",
    sortMode: "default",
    manualOrder: [],
    hideDone: false,
    rootCandidates: [],
    summary: {
      visibleCount: 3,
      workingCount: 0,
      attentionCount: 3,
      approvalCount: 0,
      decisionCount: 3,
      errorCount: 0,
      reviewCount: 0,
      doneCount: 0,
      unreadCount: 0,
    },
    matters: [peerWithParent, peerWithoutParent, lead3LCard],
  };

  const sharedPluginClient = {
    useAgent: () => null,
    usePaseo: () => ({
      platform: "web",
      agents: { get: () => null },
    }),
    useRpc: (contract) => {
      if (contract === matterContracts.boardSendMessageRpc) {
        return async (input) => {
          sendCalls.push(input);
          return { ok: true, deliveryMode: "default", error: null };
        };
      }
      return async () => ({ ok: true });
    },
    useTranslation: () => ({ t, locale: "zh-CN" }),
    useWorkspaceLayout: () => ({
      activeTabId: "l0-main",
      focusedTabId: "l0-main",
      tabs: [],
    }),
  };
  const sharedUi = {
    Icon: "Icon",
    ScrollView: "ScrollView",
    TextInput: "TextInput",
    useToast: () => ({
      show: (msg, opts) => toasts.push({ level: opts?.variant ?? "info", msg }),
      error: (msg) => toasts.push({ level: "error", msg }),
    }),
  };

  const boardCode = transpileClientModule("matter/board-panel.tsx");
  const boardExports = {};
  new Function("exports", "require", boardCode)(boardExports, (id) => {
    const map = {
      react: renderer.react,
      "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
      "react-native": {
        ActivityIndicator: "ActivityIndicator",
        Pressable: "Pressable",
        StyleSheet: { create: (v) => v, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": sharedPluginClient,
      "@getpaseo/plugin/client/ui": sharedUi,
      "../../shared/matter-contracts": matterContracts,
      "../../shared/matter-domain": matterDomain,
      "../../shared/matter-state": matterState,
      "../../shared/matter-summary": matterSummary,
      "../../shared/matter-timing": matterTiming,
      "../icons": { companionIcons: { kanban: "kanban", search: "search", close: "close", alert: "alert", archive: "archive" } },
      "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
      "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({ backgroundColor: "#fff", borderColor: "#ddd" }) },
      "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ titleMode: "title", runningEffect: "comet" }) },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./board-store": {
        useSharedWorkspaceBoard: () => ({
          snapshot,
          connectionStatus: "live",
          status: "ready",
          error: null,
          retry() {},
          driver: null,
        }),
      },
      "./done-filter": doneFilter,
      "./execution-panel-elements": {
        Action: "Action",
        AgentRow: "AgentRow",
        SectionHeader: "SectionHeader",
        Segments: "Segments",
        TaskList: "TaskList",
        Timer: "Timer",
        agentRowHeight: 30,
        panelColors: () => ({
          text: "#111",
          muted: "#666",
          running: "#2563eb",
          permission: "#d97706",
          error: "#dc2626",
          done: "#16a34a",
          hoverBg: "#eee",
          marks: { running: "#2563eb", permission: "#d97706", error: "#dc2626", done: "#16a34a", idle: "#999" },
        }),
      },
      "./execution-panel-model": executionModel,
      "./execution-timeline": { observeSubtasks: () => () => {} },
      "./generated-message": generatedMessage,
      "./global-inbox-panel": { GlobalInboxPanel: "GlobalInboxPanel" },
      "./global-inbox-store": {
        useMultiHostGlobalInbox: () => ({ entries: [], totalCount: 0, workspaces: [] }),
        recordActiveSurfaceHostId() {},
      },
      "./messages": { matterMessages },
      "./model": matterModel,
      "./open-agent": {
        openMatterAgentInMainPane() {},
        openWorkspaceDiffInMainPane() {},
        openWorkspaceFileInMainPane() {},
      },
      "./permission-rpc": permissionRpc,
      "./shared-clock": { useSharedSecondClock: () => Date.now() },
      "./sort-order": sortOrder,
    };
    return map[id] ?? {};
  });

  // 纯函数 resolveCardFollowUpTarget 校验
  assert.deepEqual(boardExports.resolveCardFollowUpTarget(lead3LCard), {
    agentId: "lead-3l",
    routedToMain: false,
  });
  assert.deepEqual(boardExports.resolveCardFollowUpTarget(peerWithParent), {
    agentId: "l0-main",
    routedToMain: true,
  });
  assert.equal(boardExports.resolveCardFollowUpTarget(peerWithoutParent), null);
  assert.equal(
    boardExports.resolveCardFollowUpTarget({ ...peerWithParent, parentAgentId: "   " }),
    null,
  );

  const Panel = boardExports.createMatterBoardPanel({
    i18n: { t: (_messages, key, values) => t(key, values) },
  });
  const renderPanel = () =>
    renderer.render(
      renderer.jsx(Panel, {
        workspaceId: "ws-current",
        theme: lightTheme,
        host: { id: "host-1" },
        navigation: { openAgent() {}, closeDrawer() {} },
        layout: { workspaceId: "ws-current", hostId: "host-1", focusedTabId: "l0-main", openAgent() {} },
      }),
    );

  try {
    let tree = renderPanel();
    let nodes = collectNodes(tree);

    // 1. 2 层有 parentAgentId：展示 adoptRecommendationToMain，点击后发给 l0-main 并带 matterId + adoptRecommendation:true
    const peerAdoptBtn = nodes.find((n) => n.props?.testID === "matter-adopt-w-1");
    assert.ok(peerAdoptBtn, "2 层聚合卡有 parentAgentId 时应展示采纳按钮");
    assert.equal(collectText(peerAdoptBtn), t("adoptRecommendationToMain"));
    peerAdoptBtn.props.onPress();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(sendCalls.length, 1);
    assert.deepEqual(sendCalls[0], {
      workspaceId: "ws-current",
      agentId: "l0-main",
      message: t("adoptRecommendationWithMatterMessage", {
        matterRef: "m-peer-2l",
        recommendation: "采用方案 A 并补充边界单测",
      }),
      matterId: "m-peer-2l",
      adoptRecommendation: true,
    });
    assert.equal(toasts.at(-1)?.msg, t("adoptedRecommendationToMain"));

    // 2. 2 层无 parentAgentId：安全屏蔽采纳与追问
    assert.equal(
      nodes.find((n) => n.props?.testID === "matter-adopt-w-orphan-1"),
      undefined,
      "无 parentAgentId 的 2 层聚合卡必须屏蔽采纳按钮",
    );
    assert.equal(
      nodes.find((n) => n.props?.testID === "matter-decision-box-w-orphan-1"),
      undefined,
      "无 parentAgentId 的 2 层聚合卡必须屏蔽决策动作区",
    );

    // 3. 2 层聚合卡追问：占位符用 promptMainPlaceholder，发送带事项前缀并路由至 l0-main
    const peerDecisionBox = nodes.find((n) => n.props?.testID === "matter-decision-box-w-1");
    const peerFollowUpBtn = collectNodes(peerDecisionBox).find(
      (n) => n.type === "Pressable" && collectText(n) === t("followUp"),
    );
    assert.ok(peerFollowUpBtn, "2 层有 parentAgentId 时决策区应展示追问按钮");
    peerFollowUpBtn.props.onPress();

    tree = renderPanel();
    nodes = collectNodes(tree);
    const peerCardNode = nodes.find((n) => n.props?.testID === "matter-board-card-w-1");
    const promptInput = collectNodes(peerCardNode).find((n) => n.type === "TextInput");
    assert.ok(promptInput, "点击追问后应渲染快捷追问输入框");
    assert.equal(promptInput.props.placeholder, t("promptMainPlaceholder"));
    promptInput.props.onChangeText("先跑完回归再合并");

    tree = renderPanel();
    nodes = collectNodes(tree);
    const updatedInput = collectNodes(
      nodes.find((n) => n.props?.testID === "matter-board-card-w-1"),
    ).find((n) => n.type === "TextInput");
    updatedInput.props.onSubmitEditing();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(sendCalls.length, 2);
    assert.deepEqual(sendCalls[1], {
      workspaceId: "ws-current",
      agentId: "l0-main",
      message: t("followUpMainWithMatterMessage", {
        matterRef: "m-peer-2l",
        message: "先跑完回归再合并",
      }),
    });

    // 4. 3 层 Lead 卡保持原有文案，并透传 matterId 与 adoptRecommendation:true
    const leadAdoptBtn = nodes.find((n) => n.props?.testID === "matter-adopt-lead-3l");
    assert.ok(leadAdoptBtn);
    assert.equal(collectText(leadAdoptBtn), t("adoptRecommendation"));
    leadAdoptBtn.props.onPress();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(sendCalls.length, 3);
    assert.deepEqual(sendCalls[2], {
      workspaceId: "ws-current",
      agentId: "lead-3l",
      message: t("adoptRecommendationMessage", { recommendation: "保留向后兼容字段" }),
      matterId: "m-lead-3l",
      adoptRecommendation: true,
    });
    assert.equal(toasts.at(-1)?.msg, t("adoptedRecommendation"));
  } finally {
    renderer.unmount();
  }
});

test("4. global-inbox-panel.tsx: 2 层 decision 采纳路由至 parentAgentId 并携带 matterId + adoptRecommendation:true，无 parentAgentId 时屏蔽按钮", async () => {
  const renderer = createMiniRenderer();
  const t = createTranslator(matterMessages, "zh-CN");
  const sendCalls = [];
  const toasts = [];
  const openedAgents = [];

  const entries = [
    {
      hostId: "host-1",
      item: {
        itemId: "decision:m-peer-2l",
        kind: "decision",
        workspaceId: "ws-worker",
        targetWorkspaceId: "ws-main",
        agentId: "w-1",
        matterId: "m-peer-2l",
        matterTitle: "2 层直派调研",
        agentTitle: "L0 主会话",
        summary: "请拍板缓存方案",
        detail: "对比结果已出",
        recommendation: "启用双层 LRU",
        isPeerWorkerGroup: true,
        parentAgentId: "l0-main",
        updatedAt: "2026-12-29T08:10:00.000Z",
      },
    },
    {
      hostId: "host-1",
      item: {
        itemId: "decision:m-peer-orphan",
        kind: "decision",
        workspaceId: "ws-worker",
        targetWorkspaceId: "ws-worker",
        agentId: "w-orphan-1",
        matterId: "m-peer-orphan",
        matterTitle: "无父代理聚合卡",
        agentTitle: "孤儿节点",
        summary: "缺少 parentAgentId",
        detail: null,
        recommendation: "不应可点",
        isPeerWorkerGroup: true,
        parentAgentId: null,
        updatedAt: "2026-12-29T08:09:00.000Z",
      },
    },
    {
      hostId: "host-1",
      item: {
        itemId: "decision:m-lead-3l",
        kind: "decision",
        workspaceId: "ws-main",
        targetWorkspaceId: "ws-main",
        agentId: "lead-3l",
        matterId: "m-lead-3l",
        matterTitle: "3 层 Lead 任务",
        agentTitle: "Lead 3L",
        summary: "确认发布节奏",
        detail: null,
        recommendation: "灰度 10% 观察",
        isPeerWorkerGroup: false,
        parentAgentId: "l0-main",
        updatedAt: "2026-12-29T08:08:00.000Z",
      },
    },
  ];

  const panelCode = transpileClientModule("matter/global-inbox-panel.tsx");
  const panelExports = {};
  new Function("exports", "require", panelCode)(panelExports, (id) => {
    const map = {
      react: renderer.react,
      "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
      "react-native": {
        Pressable: "Pressable",
        StyleSheet: { create: (v) => v, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": {
        useRpc: (contract) => {
          if (contract === matterContracts.boardSendMessageRpc) {
            return async (input) => {
              sendCalls.push(input);
              return { ok: true, deliveryMode: "default", error: null };
            };
          }
          return async () => ({ ok: true });
        },
        useTranslation: () => ({ t, locale: "zh-CN" }),
        useWorkspace: () => null,
        useWorkspaces: () => [],
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        ScrollView: "ScrollView",
        useToast: () => ({
          show: (msg, opts) => toasts.push({ level: opts?.variant ?? "info", msg }),
          error: (msg) => toasts.push({ level: "error", msg }),
        }),
      },
      "../../shared/matter-contracts": matterContracts,
      "../icons": { companionIcons: { alert: "alert", xCircle: "xCircle", checkCircle: "checkCircle", archive: "archive" } },
      "../status/comet-border": { isDarkTheme: () => false },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./generated-message": generatedMessage,
      "./global-inbox-store": {
        compareGlobalInboxEntries: () => 0,
      },
      "./messages": { matterMessages },
      "./permission-rpc": permissionRpc,
    };
    return map[id] ?? {};
  });

  const { GlobalInboxPanel, resetGlobalInboxPanelLocksForTests } = panelExports;
  resetGlobalInboxPanelLocksForTests();
  const stopProp = { stopPropagation() {} };

  try {
    const tree = renderer.render(
      renderer.jsx(GlobalInboxPanel, {
        entries,
        theme: lightTheme,
        titleMode: "title",
        onOpenAgent: (agentId, workspaceId) => openedAgents.push({ agentId, workspaceId }),
      }),
    );
    const nodes = collectNodes(tree);

    // 1. 2 层有 parentAgentId：展示 adoptRecommendationToMain，点击路由至 l0-main 且携带 matterId + adoptRecommendation:true
    const peerAdoptBtn = nodes.find((n) => n.props?.testID === "global-inbox-adopt-decision:m-peer-2l");
    assert.ok(peerAdoptBtn, "2 层聚合卡 decision 存在 parentAgentId 时应展示采纳按钮");
    assert.equal(collectText(peerAdoptBtn), t("adoptRecommendationToMain"));
    peerAdoptBtn.props.onPress(stopProp);
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(sendCalls.length, 1);
    assert.deepEqual(sendCalls[0], {
      workspaceId: "ws-main",
      agentId: "l0-main",
      message: t("adoptRecommendationWithMatterMessage", {
        matterRef: "m-peer-2l",
        recommendation: "启用双层 LRU",
      }),
      matterId: "m-peer-2l",
      adoptRecommendation: true,
    });
    assert.equal(toasts.at(-1)?.msg, t("adoptedRecommendationToMain"));

    // 点击跳转也直达 l0-main
    const peerOpenBtn = nodes.find((n) => n.props?.testID === "global-inbox-open-decision:m-peer-2l");
    assert.ok(peerOpenBtn);
    peerOpenBtn.props.onPress(stopProp);
    assert.deepEqual(openedAgents, [{ agentId: "l0-main", workspaceId: "ws-main" }]);

    // 2. 2 层无 parentAgentId：隐藏采纳按钮
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-adopt-decision:m-peer-orphan"),
      undefined,
      "无 parentAgentId 的 2 层聚合卡 decision 不应展示采纳按钮",
    );

    // 3. 3 层 Lead：展示 globalInboxAdopt，路由至 lead-3l 且携带 matterId + adoptRecommendation:true
    const leadAdoptBtn = nodes.find((n) => n.props?.testID === "global-inbox-adopt-decision:m-lead-3l");
    assert.ok(leadAdoptBtn);
    assert.equal(collectText(leadAdoptBtn), t("globalInboxAdopt"));
    leadAdoptBtn.props.onPress(stopProp);
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(sendCalls.length, 2);
    assert.deepEqual(sendCalls[1], {
      workspaceId: "ws-main",
      agentId: "lead-3l",
      message: t("globalInboxAdoptMessage", { recommendation: "灰度 10% 观察" }),
      matterId: "m-lead-3l",
      adoptRecommendation: true,
    });
    assert.equal(toasts.at(-1)?.msg, t("globalInboxAdopted"));
  } finally {
    resetGlobalInboxPanelLocksForTests();
    renderer.unmount();
  }
});

test("服务端 register.ts boardSendMessageRpc({ adoptRecommendation: true }) 采纳联动即时切换工作区看板与全局待处理", async () => {
  const store = new MatterBoardStore({ persist: false });
  const rpcs = new Map();
  const server = {
    registerSettings() {
      return {
        read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
        subscribe: () => () => {},
      };
    },
    handle(contract, handler) {
      rpcs.set(contract.name, handler);
    },
    addHook() {
      return () => {};
    },
    notifications: {
      async send() {
        return { status: "sent", notificationId: "n-1" };
      },
    },
  };
  const dispose = registerMatterBoardServer(server, store);
  let unsubBoard = null;
  let unsubInbox = null;
  try {
    const now = "2026-12-29T09:00:00.000Z";
    const root = {
      id: "l0-main",
      workspaceId: "ws-main",
      title: "L0 主控",
      status: "idle",
      createdAt: now,
      updatedAt: now,
      labels: {},
    };
    const workerA = {
      id: "worker-a",
      workspaceId: "ws-main",
      parentAgentId: "l0-main",
      title: "缓存调研 A",
      status: "idle",
      createdAt: "2026-12-29T09:01:00.000Z",
      updatedAt: "2026-12-29T09:02:00.000Z",
      labels: {
        [MATTER_ROLE_LABEL]: "worker",
        [MATTER_ID_LABEL]: "m-srv-2l",
        "matter.title": "缓存架构选型",
      },
    };
    const workerB = {
      id: "worker-b",
      workspaceId: "ws-main",
      parentAgentId: "l0-main",
      title: "缓存调研 B",
      status: "idle",
      createdAt: "2026-12-29T09:01:10.000Z",
      updatedAt: "2026-12-29T09:02:10.000Z",
      labels: {
        [MATTER_ROLE_LABEL]: "worker",
        [MATTER_ID_LABEL]: "m-srv-2l",
        "matter.title": "缓存架构选型",
      },
    };
    const agents = new Map([
      [root.id, root],
      [workerA.id, workerA],
      [workerB.id, workerB],
    ]);
    store.linkAgentToMatter(workerA.id, "m-srv-2l", "ws-main", { leadAgentId: null });
    store.linkAgentToMatter(workerB.id, "m-srv-2l", "ws-main", { leadAgentId: null });
    store.upsertMatter("m-srv-2l", {
      workspaceId: "ws-main",
      matterId: "m-srv-2l",
      title: "缓存架构选型",
      reportedStatus: "waiting_user",
      needsUserReason: "请拍板采用单层还是双层缓存",
      recommendation: "启用双层 LRU",
    });

    const sentMessages = [];
    let failSend = false;
    const paseo = {
      workspaces: {
        list: async () => ({
          entries: [{ id: "ws-main", name: "Main Workspace" }],
        }),
      },
      agents: {
        async list(opts = {}) {
          const filter = opts.filter ?? {};
          const list = [...agents.values()].filter((item) => {
            if (filter.workspaceId && item.workspaceId !== filter.workspaceId) return false;
            if (!filter.includeArchived && item.archivedAt) return false;
            return true;
          });
          return {
            entries: list.map((agent) => ({ agent })),
            pageInfo: { hasMore: false },
          };
        },
        async get(agentId) {
          const found = agents.get(agentId);
          if (!found) throw new Error(`Agent not found: ${agentId}`);
          return found;
        },
        ref(agentId) {
          return {
            async refresh() {
              return { agent: agents.get(agentId) ?? null };
            },
            async send(message, options) {
              if (failSend) {
                throw new Error("transport disconnected");
              }
              sentMessages.push({ agentId, message, options });
              return { ok: true };
            },
            timeline: {
              async refetch() {
                return { entries: [], hasOlder: false, startCursor: null };
              },
            },
          };
        },
      },
    };

    const boardPushes = [];
    const inboxPushes = [];
    const boardAbort = new AbortController();
    const inboxAbort = new AbortController();
    const subBoardHandler = rpcs.get(matterContracts.boardSubscribeContract.name);
    const subInboxHandler = rpcs.get(matterContracts.boardGlobalInboxSubscribeContract.name);
    const sendHandler = rpcs.get(matterContracts.boardSendMessageRpc.name);
    assert.ok(subBoardHandler && subInboxHandler && sendHandler);

    unsubBoard = await subBoardHandler(
      { workspaceId: "ws-main", focusedAgentId: "l0-main" },
      {
        paseo,
        signal: boardAbort.signal,
        push: async (snapshot) => {
          boardPushes.push(snapshot);
        },
      },
    );
    unsubInbox = await subInboxHandler(
      {},
      {
        paseo,
        signal: inboxAbort.signal,
        push: async (snapshot) => {
          inboxPushes.push(snapshot);
        },
      },
    );

    // 初始状态：看板为 waiting_user（decisionTargetAgentId=l0-main），全局待处理有 1 条 decision
    assert.ok(boardPushes.length >= 1);
    const initialCard = boardPushes.at(-1).matters.find((m) => m.matterId === "m-srv-2l");
    assert.ok(initialCard);
    assert.equal(initialCard.status, "waiting_user");
    assert.equal(initialCard.isPeerWorkerGroup, true);
    assert.equal(initialCard.parentAgentId, "l0-main");
    assert.ok(inboxPushes.length >= 1);
    const initialDecisionItems = inboxPushes
      .at(-1)
      .items.filter((i) => i.kind === "decision" && i.matterId === "m-srv-2l");
    assert.equal(initialDecisionItems.length, 1);
    assert.equal(initialDecisionItems[0].isPeerWorkerGroup, true);
    assert.equal(initialDecisionItems[0].parentAgentId, "l0-main");

    // 负例 1：普通追问（未传 adoptRecommendation: true）不得标记采纳
    const plainRes = await sendHandler(
      {
        workspaceId: "ws-main",
        agentId: "l0-main",
        message: "顺便补充一下内存预算",
        matterId: "m-srv-2l",
      },
      { paseo },
    );
    assert.equal(plainRes.ok, true);
    assert.equal(store.getMatterById("m-srv-2l")?.reportedStatus, "waiting_user");
    assert.equal(store.getMatterById("m-srv-2l")?.needsUserReason, "请拍板采用单层还是双层缓存");

    // 负例 2：发送失败时即使 adoptRecommendation: true 也不得标记采纳
    failSend = true;
    const failedRes = await sendHandler(
      {
        workspaceId: "ws-main",
        agentId: "l0-main",
        message: "采纳建议：启用双层 LRU",
        matterId: "m-srv-2l",
        adoptRecommendation: true,
      },
      { paseo },
    );
    assert.equal(failedRes.ok, false);
    assert.equal(store.getMatterById("m-srv-2l")?.reportedStatus, "waiting_user");

    // 正例：发送成功 + adoptRecommendation: true -> 立即 markMatterAdopted 并实时推送刷新看板与全局待处理
    failSend = false;
    const boardCountBeforeAdopt = boardPushes.length;
    const inboxCountBeforeAdopt = inboxPushes.length;
    const adoptRes = await sendHandler(
      {
        workspaceId: "ws-main",
        agentId: "l0-main",
        message: "采纳建议：启用双层 LRU",
        matterId: "m-srv-2l",
        adoptRecommendation: true,
      },
      { paseo },
    );
    assert.equal(adoptRes.ok, true);
    assert.equal(sentMessages.at(-1)?.agentId, "l0-main");

    const adoptedRecord = store.getMatterById("m-srv-2l");
    assert.equal(adoptedRecord?.reportedStatus, "working");
    assert.equal(adoptedRecord?.needsUserReason, null);
    assert.equal(adoptedRecord?.recommendation, null);

    assert.ok(boardPushes.length > boardCountBeforeAdopt, "采纳后应立即推送工作区看板快照");
    const updatedCard = boardPushes.at(-1).matters.find((m) => m.matterId === "m-srv-2l");
    assert.ok(updatedCard);
    assert.equal(updatedCard.status, "working");
    assert.equal(updatedCard.needsUser, false);
    assert.equal(updatedCard.needsUserReason, null);
    assert.equal(updatedCard.recommendation, null);

    assert.ok(inboxPushes.length > inboxCountBeforeAdopt, "采纳后应立即推送全局待处理快照");
    assert.equal(
      inboxPushes.at(-1).items.filter((i) => i.kind === "decision" && i.matterId === "m-srv-2l").length,
      0,
      "全局待处理应即时移除已采纳的待决策项",
    );
  } finally {
    unsubBoard?.();
    unsubInbox?.();
    await dispose();
    store.dispose();
  }
});

test("P1-2: 跨工作区 2 层待决策卡透传 parentWorkspaceId，子工作区 B 看板采纳/追问直达工作区 A 并双向刷新 A/B", async () => {
  const store = new MatterBoardStore({ persist: false });
  const rpcs = new Map();
  const server = {
    registerSettings() {
      return {
        read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
        subscribe: () => () => {},
      };
    },
    handle(contract, handler) {
      rpcs.set(contract.name, handler);
    },
    addHook() {
      return () => {};
    },
    notifications: {
      async send() {
        return { status: "sent", notificationId: "n-xws" };
      },
    },
  };
  const builtWorkspaces = [];
  const dispose = registerMatterBoardServer(server, store, {
    onSnapshotBuilt(workspaceId) {
      builtWorkspaces.push(workspaceId);
    },
  });
  let unsubBoardA = null;
  let unsubBoardB = null;
  const renderer = createMiniRenderer();
  try {
    const now = "2026-12-29T10:00:00.000Z";
    const l0InA = {
      id: "l0-ws-a",
      workspaceId: "ws-a",
      title: "工作区 A 主控",
      provider: "codex",
      status: "idle",
      createdAt: now,
      updatedAt: now,
      labels: {},
    };
    const workerB1 = {
      id: "w-ws-b-1",
      workspaceId: "ws-b",
      parentAgentId: "l0-ws-a",
      title: "子仓 B 调研 1",
      provider: "codex",
      status: "idle",
      createdAt: "2026-12-29T10:01:00.000Z",
      updatedAt: "2026-12-29T10:02:00.000Z",
      labels: {
        [MATTER_ROLE_LABEL]: "worker",
        [MATTER_ID_LABEL]: "m-xws-2l",
        "matter.title": "跨仓 2 层方案决策",
      },
    };
    const workerB2 = {
      id: "w-ws-b-2",
      workspaceId: "ws-b",
      parentAgentId: "l0-ws-a",
      title: "子仓 B 调研 2",
      provider: "codex",
      status: "idle",
      createdAt: "2026-12-29T10:01:10.000Z",
      updatedAt: "2026-12-29T10:02:10.000Z",
      labels: {
        [MATTER_ROLE_LABEL]: "worker",
        [MATTER_ID_LABEL]: "m-xws-2l",
        "matter.title": "跨仓 2 层方案决策",
      },
    };
    const localMatterAgentB = {
      id: "w-ws-b-local",
      workspaceId: "ws-b",
      title: "子仓 B 协同执行",
      provider: "codex",
      status: "idle",
      createdAt: "2026-12-29T10:01:20.000Z",
      updatedAt: "2026-12-29T10:02:20.000Z",
      labels: {
        [MATTER_ID_LABEL]: "m-xws-2l",
        "matter.title": "跨仓 2 层方案决策",
      },
    };
    const agents = new Map([
      [l0InA.id, l0InA],
      [workerB1.id, workerB1],
      [workerB2.id, workerB2],
      [localMatterAgentB.id, localMatterAgentB],
    ]);
    const allAgents = [...agents.values()];
    store.linkAgentToMatter(workerB1.id, "m-xws-2l", "ws-b", { leadAgentId: null });
    store.linkAgentToMatter(workerB2.id, "m-xws-2l", "ws-b", { leadAgentId: null });
    store.linkAgentToMatter(localMatterAgentB.id, "m-xws-2l", "ws-b", { leadAgentId: null });
    store.upsertMatter("m-xws-2l", {
      workspaceId: "ws-b",
      matterId: "m-xws-2l",
      title: "跨仓 2 层方案决策",
      reportedStatus: "waiting_user",
      needsUserReason: "确认是否跨仓同步升级契约",
      recommendation: "按方案 B 同步升级",
    });

    // 1. 构造 MatterCard 校验 parentWorkspaceId === "ws-a" 与旧快照向后兼容
    const builtSnapA = buildWorkspaceBoardSnapshot({
      workspaceId: "ws-a",
      agents: allAgents,
      allAgents,
      store,
      focusedAgentId: "l0-ws-a",
    });
    const crossCard = builtSnapA.matters.find((m) => m.matterId === "m-xws-2l");
    assert.ok(crossCard, "应构造出跨仓 2 层 MatterCard");
    assert.equal(crossCard.workspaceId, "ws-b");
    assert.equal(crossCard.isPeerWorkerGroup, true);
    assert.equal(crossCard.parentAgentId, "l0-ws-a");
    assert.equal(crossCard.parentWorkspaceId, "ws-a");
    assert.equal(matterContracts.matterCardSchema.parse(crossCard).parentWorkspaceId, "ws-a");
    const legacyCardWithoutParentWs = { ...crossCard };
    delete legacyCardWithoutParentWs.parentWorkspaceId;
    assert.equal(
      matterContracts.matterCardSchema.parse(legacyCardWithoutParentWs).parentWorkspaceId,
      undefined,
      "缺少 parentWorkspaceId 的旧快照必须保持向后兼容",
    );

    const sentMessages = [];
    const paseo = {
      workspaces: {
        list: async () => ({
          entries: [
            { id: "ws-a", name: "Workspace A" },
            { id: "ws-b", name: "Workspace B" },
          ],
        }),
      },
      agents: {
        async list(opts = {}) {
          const filter = opts.filter ?? {};
          const list = [...agents.values()].filter((item) => {
            if (filter.workspaceId && item.workspaceId !== filter.workspaceId) return false;
            if (!filter.includeArchived && item.archivedAt) return false;
            return true;
          });
          return {
            entries: list.map((agent) => ({ agent })),
            pageInfo: { hasMore: false },
          };
        },
        async get(agentId) {
          const found = agents.get(agentId);
          if (!found) throw new Error(`Agent not found: ${agentId}`);
          return found;
        },
        ref(agentId) {
          return {
            async refresh() {
              return { agent: agents.get(agentId) ?? null };
            },
            async send(message, options) {
              sentMessages.push({ agentId, message, options });
              return { ok: true };
            },
            timeline: {
              async refetch() {
                return { entries: [], hasOlder: false, startCursor: null };
              },
            },
          };
        },
      },
    };

    const pushesA = [];
    const pushesB = [];
    const subBoardHandler = rpcs.get(matterContracts.boardSubscribeContract.name);
    const sendHandler = rpcs.get(matterContracts.boardSendMessageRpc.name);
    unsubBoardA = await subBoardHandler(
      { workspaceId: "ws-a", focusedAgentId: "l0-ws-a" },
      { paseo, signal: new AbortController().signal, push: async (snap) => pushesA.push(snap) },
    );
    unsubBoardB = await subBoardHandler(
      { workspaceId: "ws-b", focusedAgentId: null },
      { paseo, signal: new AbortController().signal, push: async (snap) => pushesB.push(snap) },
    );

    // 负例校验：如果错误传入子工作区 ws-b 去发给工作区 A 的 l0-ws-a，requireMatterTarget 必须拒绝
    await assert.rejects(
      () =>
        sendHandler(
          { workspaceId: "ws-b", agentId: "l0-ws-a", message: "wrong workspace" },
          { paseo },
        ),
      /sessionMissing|找不到/,
    );

    // 2. 在子工作区 B 看板（workspaceId: "ws-b"）挂载携带 parentWorkspaceId: "ws-a" 的 2 层待决策卡
    const rpcCalls = [];
    const t = createTranslator(matterMessages, "zh-CN");
    const boardSnapshotB = {
      ...builtSnapA,
      workspaceId: "ws-b",
      viewMode: "auto",
      effectiveRootAgentId: null,
      selectedRootAgentId: null,
      rootCandidates: [],
      matters: [crossCard],
    };

    const boardCode = transpileClientModule("matter/board-panel.tsx");
    const boardExports = {};
    new Function("exports", "require", boardCode)(boardExports, (id) => {
      const map = {
        react: renderer.react,
        "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
        "react-native": {
          ActivityIndicator: "ActivityIndicator",
          Pressable: "Pressable",
          StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
          Text: "Text",
          TextInput: "TextInput",
          View: "View",
        },
        "@getpaseo/plugin/client": {
          useAgent: () => null,
          useAgentHandle: () => null,
          usePaseo: () => ({
            platform: "web",
            agents: { get: () => null },
          }),
          useRpc: (contract) => {
            if (contract?.name === matterContracts.boardSendMessageRpc.name) {
              return async (input) => {
                rpcCalls.push(input);
                return sendHandler(input, { paseo });
              };
            }
            return async () => ({ ok: true });
          },
          useTranslation: () => ({ t, locale: "zh-CN" }),
          useWorkspaceLayout: () => ({
            activeTabId: "w-ws-b-1",
            focusedTabId: "w-ws-b-1",
            tabs: [],
          }),
        },
        "@getpaseo/plugin/client/ui": {
          Icon: "Icon",
          PanelScrollView: "PanelScrollView",
          ScrollView: "ScrollView",
          TextInput: "TextInput",
          useToast: () => ({ show() {}, error() {} }),
        },
        "../../shared/matter-contracts": matterContracts,
        "../../shared/matter-domain": matterDomain,
        "../../shared/matter-state": matterState,
        "../../shared/matter-summary": matterSummary,
        "../../shared/matter-timing": matterTiming,
        "../icons": {
          companionIcons: { kanban: "kanban", search: "search", close: "close", alert: "alert", archive: "archive" },
        },
        "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
        "../status/comet-border": {
          CometCardFrame: "CometCardFrame",
          isDarkTheme: () => false,
          statusSurfaceColors: () => ({ backgroundColor: "#fff", borderColor: "#ddd" }),
        },
        "../status/display-prefs": {
          useSidebarDisplayPrefs: () => ({ titleMode: "title", runningEffect: "comet" }),
        },
        "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
        "./board-store": {
          useSharedWorkspaceBoard: () => ({
            snapshot: boardSnapshotB,
            connectionStatus: "live",
            status: "ready",
            error: null,
            retry() {},
            driver: null,
          }),
        },
        "./done-filter": doneFilter,
        "./execution-panel-elements": {
          Action: "Action",
          AgentRow: "AgentRow",
          SectionHeader: "SectionHeader",
          Segments: "Segments",
          TaskList: "TaskList",
          Timer: "Timer",
          agentRowHeight: 30,
          panelColors: () => ({
            text: "#111",
            muted: "#666",
            running: "#2563eb",
            permission: "#d97706",
            error: "#dc2626",
            done: "#16a34a",
            hoverBg: "#eee",
            marks: { running: "#2563eb", permission: "#d97706", error: "#dc2626", done: "#16a34a", idle: "#999" },
          }),
        },
        "./execution-panel-model": executionModel,
        "./execution-timeline": { observeSubtasks: () => () => {} },
        "./generated-message": generatedMessage,
        "./global-inbox-panel": { GlobalInboxPanel: "GlobalInboxPanel" },
        "./global-inbox-store": {
          useMultiHostGlobalInbox: () => ({ entries: [], totalCount: 0, workspaces: [] }),
          recordActiveSurfaceHostId() {},
        },
        "./messages": { matterMessages },
        "./model": matterModel,
        "./open-agent": {
          openMatterAgentInMainPane() {},
          openWorkspaceDiffInMainPane() {},
          openWorkspaceFileInMainPane() {},
        },
        "./permission-rpc": permissionRpc,
        "./shared-clock": { useSharedSecondClock: () => Date.now() },
        "./sort-order": sortOrder,
      };
      return map[id] ?? {};
    });

    const Panel = boardExports.createMatterBoardPanel({
      i18n: { t: (_messages, key, values) => t(key, values) },
    });
    const renderBoardB = () =>
      renderer.render(
        renderer.jsx(Panel, {
          workspaceId: "ws-b",
          theme: lightTheme,
          host: { id: "host-1" },
          navigation: { openAgent() {}, closeDrawer() {} },
          layout: { workspaceId: "ws-b", hostId: "host-1", focusedTabId: "w-ws-b-1", openAgent() {} },
        }),
      );

    let tree = renderBoardB();
    let nodes = collectNodes(tree);

    // 3. 在子工作区 B 点击「追问」并提交 -> 向 boardSendMessageRpc 传 workspaceId: "ws-a" 且校验通过
    const cardAgentId = crossCard.agentId;
    const decisionBox = nodes.find((n) => n.props?.testID === `matter-decision-box-${cardAgentId}`);
    assert.ok(decisionBox);
    const followUpBtn = collectNodes(decisionBox).find(
      (n) => n.type === "Pressable" && collectText(n) === t("followUp"),
    );
    assert.ok(followUpBtn);
    followUpBtn.props.onPress();

    tree = renderBoardB();
    nodes = collectNodes(tree);
    const input1 = collectNodes(
      nodes.find((n) => n.props?.testID === `matter-board-card-${cardAgentId}`),
    ).find((n) => n.type === "TextInput");
    assert.ok(input1);
    input1.props.onChangeText("确认兼容旧客户端");

    tree = renderBoardB();
    nodes = collectNodes(tree);
    const input2 = collectNodes(
      nodes.find((n) => n.props?.testID === `matter-board-card-${cardAgentId}`),
    ).find((n) => n.type === "TextInput");
    input2.props.onSubmitEditing();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].workspaceId, "ws-a", "子工作区 B 追问 2 层待决策卡必须透传 parentWorkspaceId: ws-a");
    assert.equal(rpcCalls[0].agentId, "l0-ws-a");
    assert.equal(sentMessages.at(-1)?.agentId, "l0-ws-a");

    // 4. 在子工作区 B 点击「采纳建议 → 主会话」-> 透传 workspaceId: "ws-a"，requireMatterTarget 通过且双向刷新 A/B
    const countABefore = pushesA.length;
    const countBBefore = pushesB.length;
    builtWorkspaces.length = 0;
    const adoptBtn = nodes.find((n) => n.props?.testID === `matter-adopt-${cardAgentId}`);
    assert.ok(adoptBtn);
    adoptBtn.props.onPress();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(rpcCalls.length, 2);
    assert.equal(rpcCalls[1].workspaceId, "ws-a", "子工作区 B 采纳建议必须透传 parentWorkspaceId: ws-a");
    assert.equal(rpcCalls[1].agentId, "l0-ws-a");
    assert.equal(rpcCalls[1].matterId, "m-xws-2l");
    assert.equal(rpcCalls[1].adoptRecommendation, true);

    assert.equal(store.getMatterById("m-xws-2l")?.reportedStatus, "working");
    assert.equal(store.getMatterById("m-xws-2l")?.needsUserReason, null);
    assert.equal(store.getMatterById("m-xws-2l")?.recommendation, null);
    assert.ok(builtWorkspaces.includes("ws-a"), "跨工作区采纳后必须触发工作区 A 重算");
    assert.ok(builtWorkspaces.includes("ws-b"), "跨工作区采纳后必须触发子工作区 B 重算");
    assert.ok(pushesA.length > countABefore, "跨工作区采纳后必须刷新工作区 A 看板");
    assert.ok(pushesB.length > countBBefore, "跨工作区采纳后必须同步刷新子工作区 B 看板");
    assert.equal(
      pushesA.at(-1).matters.find((m) => m.matterId === "m-xws-2l")?.status,
      "working",
    );
    assert.equal(
      pushesB.at(-1).matters.find((m) => m.matterId === "m-xws-2l")?.status,
      "working",
    );
  } finally {
    renderer.unmount();
    unsubBoardA?.();
    unsubBoardB?.();
    await dispose();
    store.dispose();
  }
});

test("P2-2: boardSendMessageRpc 当 matterId 未命中 store 记录时自动回退 agentId 完成 markMatterAdopted", async () => {
  const store = new MatterBoardStore({ persist: false });
  const rpcs = new Map();
  const server = {
    registerSettings() {
      return {
        read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
        subscribe: () => () => {},
      };
    },
    handle(contract, handler) {
      rpcs.set(contract.name, handler);
    },
    addHook() {
      return () => {};
    },
    notifications: {
      async send() {
        return { status: "sent", notificationId: "n-fb" };
      },
    },
  };
  const dispose = registerMatterBoardServer(server, store);
  let unsubBoard = null;
  try {
    const now = "2026-12-29T10:10:00.000Z";
    const root = {
      id: "l0-fb",
      workspaceId: "ws-fb",
      title: "Root FB",
      status: "idle",
      createdAt: now,
      updatedAt: now,
      labels: {},
    };
    const lead = {
      id: "lead-fb-1",
      workspaceId: "ws-fb",
      parentAgentId: "l0-fb",
      title: "Lead Fallback",
      status: "idle",
      createdAt: "2026-12-29T10:11:00.000Z",
      updatedAt: "2026-12-29T10:12:00.000Z",
      labels: { [MATTER_ROLE_LABEL]: "lead" },
    };
    const agents = new Map([
      [root.id, root],
      [lead.id, lead],
    ]);
    // 仅按 agentId 落库（不含 m-stale-unmatched）
    store.upsertMatter(lead.id, {
      workspaceId: "ws-fb",
      title: "Lead Fallback",
      reportedStatus: "waiting_user",
      needsUserReason: "确认发布窗口",
      recommendation: "今日灰度 10%",
    });

    const paseo = {
      workspaces: {
        list: async () => ({ entries: [{ id: "ws-fb", name: "Fallback WS" }] }),
      },
      agents: {
        async list(opts = {}) {
          const filter = opts.filter ?? {};
          const list = [...agents.values()].filter(
            (item) => (!filter.workspaceId || item.workspaceId === filter.workspaceId) && !item.archivedAt,
          );
          return { entries: list.map((agent) => ({ agent })), pageInfo: { hasMore: false } };
        },
        async get(agentId) {
          const found = agents.get(agentId);
          if (!found) throw new Error(`Agent not found: ${agentId}`);
          return found;
        },
        ref(agentId) {
          return {
            async refresh() {
              return { agent: agents.get(agentId) ?? null };
            },
            async send() {
              return { ok: true };
            },
            timeline: {
              async refetch() {
                return { entries: [], hasOlder: false, startCursor: null };
              },
            },
          };
        },
      },
    };

    const boardPushes = [];
    const subBoardHandler = rpcs.get(matterContracts.boardSubscribeContract.name);
    const sendHandler = rpcs.get(matterContracts.boardSendMessageRpc.name);
    unsubBoard = await subBoardHandler(
      { workspaceId: "ws-fb", focusedAgentId: "l0-fb" },
      { paseo, signal: new AbortController().signal, push: async (snap) => boardPushes.push(snap) },
    );
    const beforeCount = boardPushes.length;

    // 传入未命中 store 的 matterId，服务端应自动回退至 agentId ("lead-fb-1") 完成采纳联动
    const res = await sendHandler(
      {
        workspaceId: "ws-fb",
        agentId: "lead-fb-1",
        message: "采纳建议：今日灰度 10%",
        matterId: "m-stale-unmatched",
        adoptRecommendation: true,
      },
      { paseo },
    );
    assert.equal(res.ok, true);
    const record = store.getMatter("lead-fb-1");
    assert.equal(record?.reportedStatus, "working");
    assert.equal(record?.needsUserReason, null);
    assert.equal(record?.recommendation, null);
    assert.ok(boardPushes.length > beforeCount, "回退 agentId 采纳后应立即推送看板快照");
    assert.equal(
      boardPushes.at(-1).matters.find((m) => m.agentId === "lead-fb-1")?.status,
      "working",
    );
  } finally {
    unsubBoard?.();
    await dispose();
    store.dispose();
  }
});
