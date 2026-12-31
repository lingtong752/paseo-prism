import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { createCollectionQuery } from "../node_modules/@getpaseo/plugin/dist/client/query.js";
import * as matterContracts from "../shared/matter-contracts.ts";
import * as matterDomain from "../shared/matter-domain.ts";
import * as matterState from "../shared/matter-state.ts";
import * as matterSummary from "../shared/matter-summary.ts";
import * as matterTiming from "../shared/matter-timing.ts";
import {
  MATTER_ID_LABEL,
  MATTER_ROLE_LABEL,
  buildMatterAcceptanceSummary,
  mergeTimedDeliverableEvidence,
} from "../shared/matter-domain.ts";
import { extractDeliverableEvidence } from "../server/matter/deliverable-evidence.ts";
import { buildGlobalInboxSnapshot } from "../server/matter/global-inbox.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import * as doneFilter from "../client/matter/done-filter.ts";
import * as executionModel from "../client/matter/execution-panel-model.ts";
import * as generatedMessage from "../client/matter/generated-message.ts";
import { matterMessages } from "../client/matter/messages.ts";
import * as matterModel from "../client/matter/model.ts";
import * as permissionRpc from "../client/matter/permission-rpc.ts";
import * as sortOrder from "../client/matter/sort-order.ts";
import { statusMessages } from "../client/status/messages.ts";
import * as statusModel from "../client/status/model.ts";
import { migrateSidebarDisplayPrefs } from "../shared/sidebar-display-settings.ts";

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

const darkTheme = {
  colors: {
    surface0: "#141416",
    surface1: "#1f2024",
    surface2: "#2a2b30",
    border: "#3f3f46",
    foreground: "#f4f4f5",
    foregroundMuted: "#a1a1aa",
    accent: "#38bdf8",
    accentForeground: "#0f172a",
    statusDanger: "#ef4444",
    statusWarning: "#f59e0b",
    statusSuccess: "#22c55e",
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
  let nextInstanceUid = 1;
  const pendingEffects = [];
  let dirty = false;

  class Component {
    constructor(props) {
      this.props = props;
      this.state = undefined;
    }
  }
  Component.prototype.isReactComponent = true;

  function getInstance(pathKey) {
    let inst = instances.get(pathKey);
    if (!inst) {
      inst = {
        uid: `inst-${nextInstanceUid++}`,
        states: [],
        effects: [],
        cursor: 0,
        component: null,
        classInstance: null,
      };
      instances.set(pathKey, inst);
    }
    return inst;
  }

  function depsChanged(prevDeps, nextDeps) {
    if (!prevDeps || !nextDeps) return true;
    if (prevDeps.length !== nextDeps.length) return true;
    for (let i = 0; i < nextDeps.length; i += 1) {
      if (!Object.is(prevDeps[i], nextDeps[i])) return true;
    }
    return false;
  }

  const REACT_MEMO_TYPE = Symbol.for("react.memo");
  const REACT_FORWARD_REF_TYPE = Symbol.for("react.forward_ref");

  const react = {
    Component,
    memo(component, compare = null) {
      return {
        $$typeof: REACT_MEMO_TYPE,
        type: component,
        compare,
      };
    },
    forwardRef(render) {
      return {
        $$typeof: REACT_FORWARD_REF_TYPE,
        render,
      };
    },
    useId() {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) inst.states[idx] = `${inst.uid}-id-${idx}`;
      return inst.states[idx];
    },
    useState(initial) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const prev = inst.states[idx];
        const value = typeof next === "function" ? next(prev) : next;
        if (!Object.is(prev, value)) {
          inst.states[idx] = value;
          dirty = true;
        }
      };
      return [inst.states[idx], setState];
    },
    useReducer(reducer, initial) {
      const [state, setState] = react.useState(initial);
      const dispatch = (action) => setState((prev) => reducer(prev, action));
      return [state, dispatch];
    },
    useRef(initial) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) inst.states[idx] = { current: initial };
      return inst.states[idx];
    },
    useMemo(factory, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        inst.states[idx] = { value, deps };
        return value;
      }
      return prev.value;
    },
    useCallback(fn, deps) {
      return react.useMemo(() => fn, deps);
    },
    useEffect(effect, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        pendingEffects.push({ inst, idx, effect, deps });
      }
    },
    useLayoutEffect(effect, deps) {
      react.useEffect(effect, deps);
    },
  };

  function jsx(type, props, key) {
    return { type, props: props ?? {}, key: key ?? null };
  }
  const Fragment = Symbol("Fragment");

  function renderNode(node, pathKey, visited) {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, i) => {
        const seg = child && typeof child === "object" && child.key != null ? `k:${child.key}` : `i:${i}`;
        return renderNode(child, `${pathKey}/${seg}`, visited);
      });
    }
    if (node.type === Fragment) {
      return renderNode(node.props?.children, `${pathKey}/F`, visited);
    }
    if (typeof node.type === "function" && node.type.prototype?.isReactComponent) {
      const keySeg = node.key != null ? `:${node.key}` : "";
      const compName = node.type.displayName || node.type.name || "ClassComponent";
      const compPath = `${pathKey}/${compName}${keySeg}`;
      visited.add(compPath);
      const prevInst = instances.get(compPath);
      if (prevInst && prevInst.component !== node.type) {
        for (const eff of prevInst.effects) {
          if (eff?.cleanup) eff.cleanup();
        }
        instances.delete(compPath);
      }
      const inst = getInstance(compPath);
      if (inst.component !== node.type || !inst.classInstance) {
        inst.component = node.type;
        inst.classInstance = new node.type(node.props);
      }
      inst.classInstance.props = node.props;
      const classInstance = inst.classInstance;
      const isBoundary =
        typeof node.type.getDerivedStateFromError === "function" ||
        typeof classInstance.componentDidCatch === "function";
      const renderChildren = () => renderNode(classInstance.render(), `${compPath}/cls`, visited);
      if (!isBoundary) {
        return { type: compName, props: { ...node.props, children: renderChildren() } };
      }
      try {
        return { type: compName, props: { ...node.props, children: renderChildren() } };
      } catch (error) {
        if (typeof node.type.getDerivedStateFromError === "function") {
          const nextState = node.type.getDerivedStateFromError(error);
          if (nextState != null) {
            classInstance.state = { ...(classInstance.state ?? {}), ...nextState };
          }
        }
        if (typeof classInstance.componentDidCatch === "function") {
          classInstance.componentDidCatch(error, { componentStack: compPath });
        }
        return { type: compName, props: { ...node.props, children: renderChildren() } };
      }
    }
    const resolvedFn =
      typeof node.type === "function"
        ? node.type
        : node.type && typeof node.type === "object" && node.type.$$typeof === REACT_MEMO_TYPE && typeof node.type.type === "function"
          ? node.type.type
          : node.type && typeof node.type === "object" && node.type.$$typeof === REACT_FORWARD_REF_TYPE && typeof node.type.render === "function"
            ? (props) => node.type.render(props, null)
            : null;
    if (typeof resolvedFn === "function") {
      const keySeg = node.key != null ? `:${node.key}` : "";
      const compName =
        (typeof node.type === "function" ? node.type.name : node.type?.type?.name || node.type?.render?.name) || "Anon";
      const compPath = `${pathKey}/${compName}${keySeg}`;
      visited.add(compPath);
      const prevInst = instances.get(compPath);
      if (prevInst && prevInst.component !== resolvedFn) {
        for (const eff of prevInst.effects) {
          if (eff?.cleanup) eff.cleanup();
        }
        instances.delete(compPath);
      }
      const inst = getInstance(compPath);
      inst.component = resolvedFn;
      inst.cursor = 0;
      const outer = activeInstance;
      activeInstance = inst;
      let out;
      try {
        out = resolvedFn(node.props);
      } finally {
        activeInstance = outer;
      }
      return {
        type: compName || "Component",
        props: { ...node.props, children: renderNode(out, compPath, visited) },
      };
    }
    const children =
      node.props && "children" in node.props
        ? renderNode(node.props.children, `${pathKey}/${String(node.type)}`, visited)
        : undefined;
    return {
      type: node.type,
      props: children !== undefined ? { ...node.props, children } : node.props,
    };
  }

  function render(element) {
    let tree = null;
    let guard = 0;
    do {
      dirty = false;
      pendingEffects.length = 0;
      const visited = new Set();
      tree = renderNode(element, "root", visited);
      for (const [key, inst] of [...instances.entries()]) {
        if (!visited.has(key)) {
          for (const eff of inst.effects) {
            if (eff?.cleanup) eff.cleanup();
          }
          instances.delete(key);
        }
      }
      const toRun = pendingEffects.splice(0, pendingEffects.length);
      for (const item of toRun) {
        const prev = item.inst.effects[item.idx];
        if (prev?.cleanup) prev.cleanup();
        const cleanup = item.effect();
        item.inst.effects[item.idx] = {
          deps: item.deps,
          cleanup: typeof cleanup === "function" ? cleanup : null,
        };
      }
      guard += 1;
    } while (dirty && guard < 10);
    return tree;
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const eff of inst.effects) {
        if (eff?.cleanup) eff.cleanup();
      }
    }
    instances.clear();
  }

  return { react, jsx, Fragment, render, unmount };
}

function collectNodes(node, out = []) {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  out.push(node);
  if (node.props && "children" in node.props) {
    collectNodes(node.props.children, out);
  }
  return out;
}

function extractText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (typeof node === "object" && node.props && "children" in node.props) {
    return extractText(node.props.children);
  }
  return "";
}

function makeSignal(workspaceId, overrides = {}) {
  return {
    workspaceId,
    attentionCount: 0,
    approvalCount: 0,
    decisionCount: 0,
    errorCount: 0,
    workingCount: 0,
    reviewCount: 0,
    unreadCount: 0,
    topReason: null,
    topMatterTitle: null,
    updatedAt: "2026-12-29T08:00:00.000Z",
    ...overrides,
  };
}

function makeInboxItem(itemId, kind, workspaceId, overrides = {}) {
  return {
    itemId,
    kind,
    workspaceId,
    targetWorkspaceId: workspaceId,
    agentId: `agent-${itemId}`,
    matterId: `matter-${itemId}`,
    matterTitle: `Matter ${itemId}`,
    agentTitle: `Worker ${itemId}`,
    summary: `Summary for ${itemId}`,
    detail: null,
    recommendation: null,
    permissionId: kind === "approval" ? `perm-${itemId}` : null,
    permissionLabel: kind === "approval" ? "Shell" : null,
    resolutionToken: kind === "review" ? `tok-${itemId}` : null,
    updatedAt: "2026-12-29T08:05:00.000Z",
    ...overrides,
  };
}

function loadGlobalInboxStore(renderer, pluginClientOverrides = {}) {
  const code = transpileClientModule("matter/global-inbox-store.tsx");
  const modules = {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "@getpaseo/plugin/client": pluginClientOverrides,
    "../../shared/matter-contracts": matterContracts,
  };
  const exports = {};
  new Function("exports", "require", code)(exports, (id) => modules[id] ?? {});
  return exports;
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

function makeWorkspace(id, hostId, name, title, lastPromptAt = "2026-12-29T08:00:00.000Z") {
  return {
    ref: { kind: "workspace", hostId, id, key: JSON.stringify([hostId, id]) },
    id,
    hostId,
    name,
    title,
    project: { hostId, id: "p1", key: JSON.stringify([hostId, "p1"]) },
    projectDisplayName: "Proj",
    archivingAt: null,
    background: false,
    pinnedAt: null,
    createdAt: "2026-12-25T00:00:00.000Z",
    lastPromptAt,
    labels: [],
    indicator: "done",
    status: "done",
  };
}

// ============================================================================
// 1. 左侧栏彻底净化：不渲染 GlobalActionInbox，保留行级状态微徽章与 status 分组排序
// ============================================================================
test("Scenario 1: 左侧栏不再渲染 GlobalActionInbox，但完整保留行级微徽章、流光与 status 分组严重度排序", () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const subscribers = [];
  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({ updatedAt: "2026-12-29T08:00:00.000Z", revision: 0, workspaces: [], items: [] }),
    useSubscription: (_contract, _input, onEvent) => {
      renderer.react.useEffect(() => {
        subscribers.push(onEvent);
        return () => {
          const idx = subscribers.indexOf(onEvent);
          if (idx >= 0) subscribers.splice(idx, 1);
        };
      }, []);
      return { status: "live" };
    },
  });

  const prefs = migrateSidebarDisplayPrefs({ groupMode: "status", sortMode: "activity" });
  const workspaces = [
    makeWorkspace("ws-idle", "h-local", "idle-repo", "Idle Repo", "2026-12-29T08:05:00.000Z"),
    makeWorkspace("ws-review", "h-local", "review-repo", "Review Repo", "2026-12-29T08:04:00.000Z"),
    makeWorkspace("ws-working", "h-local", "work-repo", "Work Repo", "2026-12-29T08:03:00.000Z"),
    makeWorkspace("ws-error", "h-local", "err-repo", "Err Repo", "2026-12-29T08:02:00.000Z"),
    makeWorkspace("ws-approval", "h-local", "app-repo", "App Repo", "2026-12-29T08:01:00.000Z"),
  ];
  const wsById = new Map(workspaces.map((w) => [w.id, w]));

  const sidebarCode = transpileClientModule("status/sidebar-view.tsx");
  const sidebarExports = {};
  new Function("exports", "require", sidebarCode)(sidebarExports, (id) => {
    const map = {
      react: renderer.react,
      "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
      "react-native": {
        Platform: { OS: "web", select: () => "mono" },
        Pressable: "Pressable",
        StyleSheet: { create: (v) => v, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": {
        openExternalUrl() {},
        useSettings: () => ({ status: "ready", values: prefs, revision: "r1", save: async () => true, reload: async () => {} }),
        useHosts: () => [{ serverId: "h-local", label: "Local", status: "online" }],
        usePaseo: () => ({}),
        useTranslation: () => ({ t: createTranslator(statusMessages, "zh-CN") }),
        useAgents: () => [],
        useWorkspace: (ref, select) => {
          const found = wsById.get(ref.id);
          return found ? select(found) : null;
        },
        useProject: () => workspaces[0].project,
        useProjects: () => [workspaces[0].project],
        useWorkspaceLayout: () => null,
        useWorkspaces: (query) => queryProjector(workspaces, query),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        Modal: Object.assign("Modal", { Content: "Modal.Content" }),
        ProjectIcon: "ProjectIcon",
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      },
      "../companion/model": { sideChatSource: () => null },
      "../icons": { companionIcons: {} },
      "../ui-kit": { CompactButton: "CompactButton", headingStyle: () => ({}), captionStyle: () => ({}) },
      "../matter/board-store": {
        getCachedWorkspaceBoardSnapshot: () => null,
        useCachedWorkspaceBoardSnapshot: () => null,
      },
      "../matter/global-inbox-store": store,
      "../matter/model": matterModel,
      "../settings": { useCompanionPreferences: () => ({ enableCompanion: true, enableMatterBoard: true }) },
      "./comet-border": {
        CometCardFrame: "CometCardFrame",
        isDarkTheme: () => false,
        statusSurfaceColors: (st) => ({
          backgroundColor: `bg:${st}`,
          solidBackgroundColor: `solid:${st}`,
          borderColor: `border:${st}`,
          accentColor: `accent:${st}`,
          barColor: `bar:${st}`,
        }),
      },
      "./display-prefs": { defaultSidebarDisplayPrefs: prefs, sidebarDisplaySettings: {} },
      "./messages": { statusMessages },
      "./model": statusModel,
      "./runtime-parser": { formatWorkspaceChecks: () => "", formatWorkspacePr: () => "", formatWorkspaceServices: () => "" },
      "./unread-tracker": {
        explorerAgentId: () => null,
        isSideChatUnread: () => false,
        markSideChatViewed() {},
        useSideChatObservations() {},
        useSideChatUnreadVersion: () => 0,
      },
      "./workspace-runtime": { useWorkspaceRuntimeMap: () => ({}) },
    };
    return map[id] ?? {};
  });
  const Sidebar = sidebarExports.createStatusFlowSidebarView(async () => {});

  const view = {
    theme: lightTheme,
    layout: { platform: "web", compact: false },
    active: { workspace: null, agent: null },
    navigation: { openWorkspace() {}, openAgent() {}, openProject() {} },
  };

  try {
    renderer.render(renderer.jsx(Sidebar, view));
    renderer.render(renderer.jsx(Sidebar, view));
    assert.equal(subscribers.length, 1);

    subscribers[0]({
      updatedAt: "2026-12-29T08:10:00.000Z",
      revision: 1,
      workspaces: [
        makeSignal("ws-approval", { approvalCount: 1, attentionCount: 1 }),
        makeSignal("ws-error", { errorCount: 1, attentionCount: 1 }),
        makeSignal("ws-working", { workingCount: 2 }),
        makeSignal("ws-review", { reviewCount: 1 }),
      ],
      items: [
        makeInboxItem("app-1", "approval", "ws-approval"),
        makeInboxItem("err-1", "error", "ws-error"),
        makeInboxItem("rev-1", "review", "ws-review"),
      ],
    });

    const tree = renderer.render(renderer.jsx(Sidebar, view));
    const nodes = collectNodes(tree);

    assert.equal(
      nodes.find((n) => n.props?.testID === "status-sidebar-global-inbox"),
      undefined,
      "左侧栏绝不再渲染 GlobalActionInbox 卡片区",
    );
    assert.equal(
      nodes.filter((n) => String(n.props?.testID ?? "").startsWith("global-inbox-item-")).length,
      0,
      "左侧栏不渲染任何 global-inbox-item 行",
    );

    const groupOrder = nodes
      .filter((n) => n.type === "ProjectSectionHeader")
      .map((n) => n.props.groupKey);
    assert.deepEqual(
      groupOrder,
      ["permission", "error", "running", "unread", "idle"],
      "status 分组仍严格按 permission > error > running > unread > idle 排序",
    );

    const cards = nodes.filter((n) => n.type === "SidebarWorkspaceCard");
    const approvalCard = cards.find((c) => c.props.reference.id === "ws-approval");
    assert.match(extractText(approvalCard), /待审批/, "行级微徽章仍实时展示审批信号");
    const workingCard = cards.find((c) => c.props.reference.id === "ws-working");
    assert.equal(collectNodes(workingCard).find((n) => n.type === "CometCardFrame")?.props.barColor, "bar:running");
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

// ============================================================================
// 2. 右侧任务看板顶部 2 档范围切换、计数徽章、空态、审批/验收单写源 RPC 与实时消散
// ============================================================================
test("Scenario 2: 右侧任务看板支持当前工作区/全局待处理 2 档切换、实时计数徽章、空态及单写源审批/验收同步无残影", async () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const inboxSubscribers = [];
  const respondCalls = [];
  const acceptCalls = [];
  const openedWorkspaces = [];
  const openedAgentsInPane = [];
  const toasts = [];

  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({ updatedAt: "2026-12-29T08:00:00.000Z", revision: 0, workspaces: [], items: [] }),
    useSubscription: (_contract, _input, onEvent) => {
      renderer.react.useEffect(() => {
        inboxSubscribers.push(onEvent);
        return () => {
          const idx = inboxSubscribers.indexOf(onEvent);
          if (idx >= 0) inboxSubscribers.splice(idx, 1);
        };
      }, []);
      return { status: "live" };
    },
  });

  const wsCurrent = makeWorkspace("ws-current", "h-local", "paseo-prism", "Paseo Prism");
  const wsOther = makeWorkspace("ws-other", "h-local", "paseo-companion", "Paseo Companion");
  const allWorkspaces = [wsCurrent, wsOther];
  const wsByKey = new Map(allWorkspaces.map((w) => [w.ref.key, w]));

  const tZh = createTranslator(matterMessages, "zh-CN");
  const sharedPluginClient = {
    useAgent: () => null,
    usePaseo: () => ({ agents: { ref: () => null } }),
    useRpc: (contract) => {
      if (contract === matterContracts.boardRespondPermissionRpc) {
        return async (input) => {
          respondCalls.push(input);
          return { ok: true };
        };
      }
      if (contract === matterContracts.boardAcceptDeliverableRpc) {
        return async (input) => {
          acceptCalls.push(input);
          return { workspaceId: input.workspaceId, matters: [] };
        };
      }
      return async () => ({ ok: true, matters: [] });
    },
    useTranslation: () => ({ t: tZh }),
    useWorkspace: (ref, select) => {
      const found = wsByKey.get(ref.key);
      return found ? select(found) : null;
    },
    useWorkspaceLayout: () => null,
    useWorkspaces: (query) => queryProjector(allWorkspaces, query),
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

  const inboxPanelCode = transpileClientModule("matter/global-inbox-panel.tsx");
  const inboxPanelExports = {};
  new Function("exports", "require", inboxPanelCode)(inboxPanelExports, (id) => {
    const map = {
      react: renderer.react,
      "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
      "react-native": {
        Pressable: "Pressable",
        StyleSheet: { create: (v) => v, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": sharedPluginClient,
      "@getpaseo/plugin/client/ui": sharedUi,
      "../../shared/matter-contracts": matterContracts,
      "../icons": { companionIcons: { alert: "alert", xCircle: "xCircle", checkCircle: "checkCircle" } },
      "../status/comet-border": { isDarkTheme: () => false },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./global-inbox-store": store,
      "./messages": { matterMessages },
      "./permission-rpc": permissionRpc,
    };
    return map[id] ?? {};
  });

  let mockBoardMatters = [];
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
      "../icons": { companionIcons: { kanban: "kanban", search: "search", close: "close", alert: "alert" } },
      "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
      "../status/comet-border": {
        CometCardFrame: "CometCardFrame",
        isDarkTheme: (themeInput) => themeInput?.colors?.surface0 === darkTheme.colors.surface0,
        statusSurfaceColors: () => ({}),
      },
      "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ titleMode: "title", runningEffect: "comet" }) },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./board-store": {
        useSharedWorkspaceBoard: () => ({
          snapshot: {
            workspaceId: "ws-current",
            effectiveRootAgentId: "root-1",
            viewMode: "auto",
            sortMode: "default",
            manualOrder: [],
            hideDone: false,
            rootCandidates: [],
            summary: { visibleCount: mockBoardMatters.length, workingCount: 0 },
            matters: mockBoardMatters,
          },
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
          marks: {
            running: "#4338ca",
            done: "#08785b",
            permission: "#a54a08",
            error: "#bd2525",
            stopped: "#666e7d",
          },
        }),
      },
      "./execution-panel-model": executionModel,
      "./execution-timeline": { observeSubtasks: () => ({}) },
      "./generated-message": generatedMessage,
      "./global-inbox-panel": inboxPanelExports,
      "./global-inbox-store": store,
      "./messages": { matterMessages },
      "./model": matterModel,
      "./open-agent": {
        openMatterAgentInMainPane: (targetLayout, targetAgentId) => {
          openedAgentsInPane.push({ workspaceId: targetLayout.workspaceId, targetAgentId });
        },
        openWorkspaceDiffInMainPane() {},
        openWorkspaceFileInMainPane() {},
      },
      "./permission-rpc": permissionRpc,
      "./shared-clock": { useSharedSecondClock: () => Date.now() },
      "./sort-order": sortOrder,
    };
    return map[id] ?? {};
  });

  const client = {
    i18n: { t: (_m, key, vars) => tZh(key, vars) },
    workspaceLayout: (wsId) => ({ workspaceId: wsId, explorer: { hide() {} } }),
  };
  const BoardPanel = boardExports.createMatterBoardPanel(client);
  const props = {
    workspaceId: "ws-current",
    host: { id: "h-local", label: "Local" },
    theme: lightTheme,
    layout: { platform: "web", compact: false },
    navigation: {
      openWorkspace: (target) => openedWorkspaces.push(target),
      openAgent() {},
    },
  };

  try {
    let tree = renderer.render(renderer.jsx(BoardPanel, props));
    tree = renderer.render(renderer.jsx(BoardPanel, props));
    let nodes = collectNodes(tree);

    // Records surface host id and mounts exactly 1 GlobalInboxDriver
    assert.equal(store.getKnownSurfaceHostId(), "h-local");
    assert.equal(inboxSubscribers.length, 1);

    // Default workspace scope renders scope bar + workspace filter chips, no count badge at 0
    const scopeBarIdx = nodes.findIndex((n) => n.props?.testID === "matter-board-scope-bar");
    const workspaceHeaderIdx = nodes.findIndex((n) => n.props?.testID === "matter-board-workspace-header");
    assert.ok(scopeBarIdx >= 0, "顶部应渲染 scope 切换条");
    assert.ok(workspaceHeaderIdx > scopeBarIdx, "当前工作区工具栏应位于顶部 scope 切换条下方");
    assert.ok(nodes.find((n) => n.props?.testID === "matter-filter-chip-root"));
    assert.ok(nodes.find((n) => n.props?.testID === "matter-filter-chip-sort"));
    assert.ok(nodes.find((n) => n.props?.testID === "matter-filter-chip-time"));
    assert.equal(nodes.find((n) => n.props?.testID === "matter-board-scope-inbox-count"), undefined);

    // Selected scope tab follows neutral elevated surface rather than hardcoded blue
    const wsTabStyles = [nodes.find((n) => n.props?.testID === "matter-board-scope-workspace").props.style({ pressed: false })]
      .flat(Infinity)
      .filter(Boolean);
    const resolvedWsTabBg = wsTabStyles.reduce((acc, s) => (s.backgroundColor ? s.backgroundColor : acc), null);
    assert.equal(resolvedWsTabBg, lightTheme.colors.surface0, "激活的分段 tab 应使用中性抬升 surface0 避免与绿色等宿主主题冲突");

    // Dark mode elevated active scope tab uses surface2 (brighter than surface1 track) instead of sunken surface0
    mockBoardMatters = [
      {
        matterId: "m-count-check",
        agentId: "a-count-check",
        workspaceId: "ws-current",
        title: "计数对比度校验",
        status: "working",
        agentStatus: "running",
        archived: false,
        needsUser: false,
        attentions: [],
        subagents: [],
        batchMembers: [],
        executors: [],
        pendingPermissions: [],
        results: [],
        updatedAt: "2026-12-31T00:00:00.000Z",
        createdAt: "2026-12-31T00:00:00.000Z",
      },
    ];
    const darkTree = renderer.render(renderer.jsx(BoardPanel, { ...props, theme: darkTheme }));
    const darkNodes = collectNodes(darkTree);
    const darkWsTabStyles = [
      darkNodes.find((n) => n.props?.testID === "matter-board-scope-workspace").props.style({ pressed: false }),
    ]
      .flat(Infinity)
      .filter(Boolean);
    const resolvedDarkWsTabBg = darkWsTabStyles.reduce((acc, s) => (s.backgroundColor ? s.backgroundColor : acc), null);
    assert.equal(
      resolvedDarkWsTabBg,
      darkTheme.colors.surface2,
      "深色模式下激活的分段 tab 应使用抬升 surface2 而非比轨道更暗的 surface0",
    );
    const activeCountBadge = darkNodes.find((n) => n.props?.testID === "matter-board-scope-workspace-count");
    const activeCountText = collectNodes(activeCountBadge).find((n) => n.type === "Text");
    const activeCountStyles = [activeCountText.props.style].flat(Infinity).filter(Boolean);
    assert.equal(
      activeCountStyles.reduce((acc, s) => (s.color ? s.color : acc), null),
      darkTheme.colors.foreground,
      "深色模式下当前工作区 tab 激活时计数徽标应使用 foreground 保证 >= 4.5:1 对比度",
    );
    darkNodes.find((n) => n.props?.testID === "matter-board-scope-inbox").props.onPress();
    const darkInboxNodes = collectNodes(renderer.render(renderer.jsx(BoardPanel, { ...props, theme: darkTheme })));
    const inactiveCountBadge = darkInboxNodes.find((n) => n.props?.testID === "matter-board-scope-workspace-count");
    const inactiveCountText = collectNodes(inactiveCountBadge).find((n) => n.type === "Text");
    const inactiveCountStyles = [inactiveCountText.props.style].flat(Infinity).filter(Boolean);
    assert.equal(
      inactiveCountStyles.reduce((acc, s) => (s.color ? s.color : acc), null),
      darkTheme.colors.foregroundMuted,
      "深色模式下当前工作区 tab 未激活时计数徽标回落为 foregroundMuted",
    );
    darkInboxNodes.find((n) => n.props?.testID === "matter-board-scope-workspace").props.onPress();
    mockBoardMatters = [];
    // Restore light theme before continuing scenario
    tree = renderer.render(renderer.jsx(BoardPanel, props));
    nodes = collectNodes(tree);

    // Switch to global inbox -> hides redundant workspace header & filter chips and shows empty state
    nodes.find((n) => n.props?.testID === "matter-board-scope-inbox").props.onPress();
    tree = renderer.render(renderer.jsx(BoardPanel, props));
    nodes = collectNodes(tree);
    assert.equal(
      nodes.find((n) => n.props?.testID === "matter-board-workspace-header"),
      undefined,
      "全局待处理视图下应隐藏当前工作区标题/筛选栏以消除计数冲突并节省顶部空间",
    );
    assert.equal(nodes.find((n) => n.props?.testID === "matter-filter-chip-root"), undefined);
    assert.ok(nodes.find((n) => n.props?.testID === "matter-board-global-inbox-empty"));
    assert.match(extractText(nodes.find((n) => n.props?.testID === "matter-board-global-inbox-empty")), /暂无全局待处理事项/);

    // Push 2 pending items -> count badge updates to 2 and items render sorted approval > review
    inboxSubscribers[0]({
      updatedAt: "2026-12-29T08:12:00.000Z",
      revision: 1,
      workspaces: [
        makeSignal("ws-other", { approvalCount: 1, reviewCount: 1, attentionCount: 1 }),
      ],
      items: [
        makeInboxItem("rev-cross", "review", "ws-other", {
          matterTitle: "跨仓验收",
          agentTitle: "L2-A",
          summary: "所有测试已通过",
          verificationStatus: "passed",
          changedFileCount: 2,
          testSummary: "525/525 passed",
          updatedAt: "2026-12-29T08:12:00.000Z",
        }),
        makeInboxItem("app-cross", "approval", "ws-other", {
          matterTitle: "跨仓审批",
          agentTitle: "L2-B",
          permissionId: "perm-cross",
          permissionLabel: "Bash",
          summary: "npm run typecheck",
          updatedAt: "2026-12-29T08:11:00.000Z",
        }),
      ],
    });

    tree = renderer.render(renderer.jsx(BoardPanel, props));
    nodes = collectNodes(tree);
    const badge = nodes.find((n) => n.props?.testID === "matter-board-scope-inbox-count");
    assert.equal(extractText(badge), "2");
    const itemRows = nodes.filter((n) => String(n.props?.testID ?? "").startsWith("global-inbox-item-"));
    assert.deepEqual(
      itemRows.map((n) => n.props.testID),
      ["global-inbox-item-app-cross", "global-inbox-item-rev-cross"],
    );
    assert.equal(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-workspace-app-cross")),
      "Paseo Companion",
      "全局待处理卡片首行 eyebrow 展示工作区名",
    );
    const appCrossTitleNode = nodes.find((n) => n.props?.testID === "global-inbox-title-app-cross");
    assert.match(extractText(appCrossTitleNode), /跨仓审批/);
    assert.equal(appCrossTitleNode.props.numberOfLines, 2, "全局待处理标题支持 2 行完整展示");

    // Execute approval & acceptance via unified single-write-source RPCs
    const stopProp = { stopPropagation() {} };
    nodes.find((n) => n.props?.testID === "global-inbox-allow-app-cross").props.onPress(stopProp);
    nodes.find((n) => n.props?.testID === "global-inbox-accept-rev-cross").props.onPress(stopProp);
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(respondCalls.length, 1);
    assert.deepEqual(respondCalls[0], {
      workspaceId: "ws-other",
      agentId: "agent-app-cross",
      requestId: "perm-cross",
      behavior: "allow",
      expectedLabel: "Bash",
    });
    assert.equal(acceptCalls.length, 1);
    assert.deepEqual(acceptCalls[0], {
      workspaceId: "ws-other",
      agentId: "agent-rev-cross",
      matterId: "matter-rev-cross",
      decision: "accepted",
      completeMatter: true,
      expectedResolutionToken: "tok-rev-cross",
    });

    // Cross-workspace navigation routes through board handleOpenAgent
    nodes.find((n) => n.props?.testID === "global-inbox-inspect-rev-cross").props.onPress(stopProp);
    assert.deepEqual(openedAgentsInPane, [{ workspaceId: "ws-other", targetAgentId: "agent-rev-cross" }]);
    assert.deepEqual(openedWorkspaces, [{ workspaceId: "ws-other", serverId: "h-local" }]);

    // Snapshot refresh clears resolved items with zero ghost entries and removes count badge
    inboxSubscribers[0]({
      updatedAt: "2026-12-29T08:13:00.000Z",
      revision: 2,
      workspaces: [],
      items: [],
    });
    tree = renderer.render(renderer.jsx(BoardPanel, props));
    nodes = collectNodes(tree);
    assert.equal(nodes.find((n) => n.props?.testID === "matter-board-scope-inbox-count"), undefined);
    assert.ok(nodes.find((n) => n.props?.testID === "matter-board-global-inbox-empty"));
    assert.equal(
      nodes.filter((n) => String(n.props?.testID ?? "").startsWith("global-inbox-item-")).length,
      0,
      "快照清空后无残影条目",
    );

    // Switch back to current workspace restores filter chips
    nodes.find((n) => n.props?.testID === "matter-board-scope-workspace").props.onPress();
    tree = renderer.render(renderer.jsx(BoardPanel, props));
    nodes = collectNodes(tree);
    assert.ok(nodes.find((n) => n.props?.testID === "matter-board-workspace-header"));
    assert.ok(nodes.find((n) => n.props?.testID === "matter-filter-chip-root"));
    assert.equal(nodes.find((n) => n.props?.testID === "matter-board-global-inbox"), undefined);
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

// ============================================================================
// 3. Bug 1 多在线 Host 单订阅 + itemId 兜底去重 + Bug 2 彻底根治裸 wks_... ID 泄露
// ============================================================================
test("Scenario 3a: 多在线 Host (4 台) 下 sidebar-view 仅挂载单个当前 Host 驱动，优先使用 surface hostId", () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const activeSubscriptions = [];
  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({ updatedAt: "2026-12-29T08:00:00.000Z", revision: 0, workspaces: [], items: [] }),
    useSubscription: (_contract, _input, onEvent) => {
      renderer.react.useEffect(() => {
        activeSubscriptions.push(onEvent);
        return () => {
          const idx = activeSubscriptions.indexOf(onEvent);
          if (idx >= 0) activeSubscriptions.splice(idx, 1);
        };
      }, []);
      return { status: "live" };
    },
  });

  const prefs = migrateSidebarDisplayPrefs({ groupMode: "project" });
  const hosts = [
    { serverId: "h-remote-1", label: "Remote 1", status: "online" },
    { serverId: "h-local", label: "Local", status: "online" },
    { serverId: "h-remote-2", label: "Remote 2", status: "online" },
    { serverId: "h-remote-3", label: "Remote 3", status: "online" },
  ];
  const wsLocal = makeWorkspace("ws-1", "h-local", "paseo-prism", "Paseo Prism");

  const sidebarCode = transpileClientModule("status/sidebar-view.tsx");
  const sidebarExports = {};
  new Function("exports", "require", sidebarCode)(sidebarExports, (id) => {
    const map = {
      react: renderer.react,
      "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
      "react-native": {
        Platform: { OS: "web", select: () => "mono" },
        Pressable: "Pressable",
        StyleSheet: { create: (v) => v, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": {
        openExternalUrl() {},
        useSettings: () => ({ status: "ready", values: prefs, revision: "r1", save: async () => true, reload: async () => {} }),
        useHosts: () => hosts,
        usePaseo: () => ({}),
        useTranslation: () => ({ t: createTranslator(statusMessages, "zh-CN") }),
        useAgents: () => [],
        useWorkspace: (ref, select) => (ref.id === "ws-1" ? select(wsLocal) : null),
        useProject: () => wsLocal.project,
        useProjects: () => [wsLocal.project],
        useWorkspaceLayout: () => null,
        useWorkspaces: (query) => queryProjector([wsLocal], query),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        Modal: Object.assign("Modal", { Content: "Modal.Content" }),
        ProjectIcon: "ProjectIcon",
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      },
      "../companion/model": { sideChatSource: () => null },
      "../icons": { companionIcons: {} },
      "../ui-kit": { CompactButton: "CompactButton", headingStyle: () => ({}), captionStyle: () => ({}) },
      "../matter/board-store": {
        getCachedWorkspaceBoardSnapshot: () => null,
        useCachedWorkspaceBoardSnapshot: () => null,
      },
      "../matter/global-inbox-store": store,
      "../matter/model": matterModel,
      "../settings": { useCompanionPreferences: () => ({ enableCompanion: true, enableMatterBoard: true }) },
      "./comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
      "./display-prefs": { defaultSidebarDisplayPrefs: prefs, sidebarDisplaySettings: {} },
      "./messages": { statusMessages },
      "./model": statusModel,
      "./runtime-parser": { formatWorkspaceChecks: () => "", formatWorkspacePr: () => "", formatWorkspaceServices: () => "" },
      "./unread-tracker": {
        explorerAgentId: () => null,
        isSideChatUnread: () => false,
        markSideChatViewed() {},
        useSideChatObservations() {},
        useSideChatUnreadVersion: () => 0,
      },
      "./workspace-runtime": { useWorkspaceRuntimeMap: () => ({}) },
    };
    return map[id] ?? {};
  });
  const Sidebar = sidebarExports.createStatusFlowSidebarView(async () => {});

  try {
    // 1) No surface host yet, active workspace on h-remote-2 -> subscribes ONLY to h-remote-2
    const viewWithActive = {
      theme: lightTheme,
      layout: { platform: "web", compact: false },
      active: { workspace: { hostId: "h-remote-2", id: "ws-x", key: JSON.stringify(["h-remote-2", "ws-x"]) }, agent: null },
      navigation: { openWorkspace() {}, openAgent() {}, openProject() {} },
    };
    let tree = renderer.render(renderer.jsx(Sidebar, viewWithActive));
    tree = renderer.render(renderer.jsx(Sidebar, viewWithActive));
    let drivers = collectNodes(tree).filter((n) => n.type === "GlobalInboxDriver");
    assert.equal(drivers.length, 1, "4 台在线 Host 时最多只挂 1 个 GlobalInboxDriver");
    assert.equal(drivers[0].props.hostId, "h-remote-2");
    assert.equal(activeSubscriptions.length, 1);

    // 2) Surface host recorded as h-local -> immediately switches single subscription to h-local
    store.recordSurfaceHostId("h-local");
    tree = renderer.render(renderer.jsx(Sidebar, viewWithActive));
    tree = renderer.render(renderer.jsx(Sidebar, viewWithActive));
    drivers = collectNodes(tree).filter((n) => n.type === "GlobalInboxDriver");
    assert.equal(drivers.length, 1);
    assert.equal(drivers[0].props.hostId, "h-local");
    assert.equal(activeSubscriptions.length, 1);
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

test("Scenario 3b: useMultiHostGlobalInbox 按 itemId 跨 bucket 兜底去重，严格遵循 5 级优先级裁决", () => {
  const renderer = createMiniRenderer();
  const emitters = [];
  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({ updatedAt: "2026-12-29T08:00:00.000Z", revision: 0, workspaces: [], items: [] }),
    useSubscription: (_contract, _input, onEvent) => {
      renderer.react.useEffect(() => {
        emitters.push(onEvent);
      }, []);
      return { status: "live" };
    },
  });

  let latestEntries = [];
  let opts = {
    preferredHostId: "h2",
    isWorkspaceKnown: (hostId, wsId) => hostId === "h3" && wsId === "ws-known",
  };

  function Reader() {
    const inbox = store.useMultiHostGlobalInbox(["h1", "h2", "h3", "h4"], opts);
    latestEntries = inbox.entries;
    return renderer.jsx(renderer.Fragment, {
      children: [
        renderer.jsx(store.GlobalInboxDriver, { hostId: "h1" }, "d1"),
        renderer.jsx(store.GlobalInboxDriver, { hostId: "h2" }, "d2"),
        renderer.jsx(store.GlobalInboxDriver, { hostId: "h3" }, "d3"),
        renderer.jsx(store.GlobalInboxDriver, { hostId: "h4" }, "d4"),
      ],
    });
  }

  try {
    renderer.render(renderer.jsx(Reader, {}));
    renderer.render(renderer.jsx(Reader, {}));
    assert.equal(emitters.length, 4);

    const [emitH1, emitH2, emitH3, emitH4] = emitters;
    // Duplicate item "dup-pref": h1 vs h2 (preferredHostId=h2) -> h2 wins
    // Duplicate item "dup-known": h1 (unknown) vs h3 (isWorkspaceKnown=true) -> h3 wins
    // Duplicate item "dup-native": h1 (cross-ws) vs h4 (native wsId===targetWsId) -> h4 wins
    // Duplicate item "dup-time": h1 (older) vs h4 (newer) -> h4 wins
    // Duplicate item "dup-lex": h3 vs h4 (identical) -> h3 wins lexicographically
    emitH1({
      updatedAt: "2026-12-29T08:10:00.000Z",
      revision: 1,
      workspaces: [],
      items: [
        makeInboxItem("dup-pref", "approval", "ws-1", { updatedAt: "2026-12-29T08:10:00.000Z" }),
        makeInboxItem("dup-known", "error", "ws-unknown", { updatedAt: "2026-12-29T08:10:00.000Z" }),
        makeInboxItem("dup-native", "decision", "ws-a", { targetWorkspaceId: "ws-b", updatedAt: "2026-12-29T08:10:00.000Z" }),
        makeInboxItem("dup-time", "review", "ws-t", { updatedAt: "2026-12-29T08:05:00.000Z" }),
      ],
    });
    emitH2({
      updatedAt: "2026-12-29T08:10:00.000Z",
      revision: 1,
      workspaces: [],
      items: [
        makeInboxItem("dup-pref", "approval", "ws-1", { updatedAt: "2026-12-29T08:01:00.000Z" }),
      ],
    });
    emitH3({
      updatedAt: "2026-12-29T08:10:00.000Z",
      revision: 1,
      workspaces: [],
      items: [
        makeInboxItem("dup-known", "error", "ws-known", { updatedAt: "2026-12-29T08:02:00.000Z" }),
        makeInboxItem("dup-lex", "review", "ws-l", { updatedAt: "2026-12-29T08:08:00.000Z" }),
      ],
    });
    emitH4({
      updatedAt: "2026-12-29T08:10:00.000Z",
      revision: 1,
      workspaces: [],
      items: [
        makeInboxItem("dup-native", "decision", "ws-a", { targetWorkspaceId: "ws-a", updatedAt: "2026-12-29T08:03:00.000Z" }),
        makeInboxItem("dup-time", "review", "ws-t", { updatedAt: "2026-12-29T08:09:00.000Z" }),
        makeInboxItem("dup-lex", "review", "ws-l", { updatedAt: "2026-12-29T08:08:00.000Z" }),
      ],
    });

    renderer.render(renderer.jsx(Reader, {}));
    assert.equal(latestEntries.length, 5, "所有跨 Host 同 itemId 必须去重为 5 条唯一条目");
    const byId = new Map(latestEntries.map((e) => [e.item.itemId, e.hostId]));
    assert.equal(byId.get("dup-pref"), "h2", "规则 1: preferredHostId 优先");
    assert.equal(byId.get("dup-known"), "h3", "规则 2: isWorkspaceKnown 优先");
    assert.equal(byId.get("dup-native"), "h4", "规则 3: 原生工作区优先");
    assert.equal(byId.get("dup-time"), "h4", "规则 4: updatedAt 更新者优先");
    assert.equal(byId.get("dup-lex"), "h3", "规则 5: hostId 字典序稳定兜底");
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

test("Scenario 3c: Bug 2 根治裸 wks_... ID 泄露（resolveGlobalInboxTitle + useWorkspaces + JSON.stringify ref key）", () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const seenWorkspaceRefKeys = [];

  const wsFromCollection = makeWorkspace("wks_01kn3j7f9k2m", "h-local", "paseo-prism", "Paseo Prism");
  const wsFromHookOnly = makeWorkspace("wks_01kn99hookonly", "h-local", "companion-app", "Companion App");

  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({}),
    useSubscription: () => ({ status: "closed" }),
  });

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
        useRpc: () => async () => ({ ok: true }),
        useTranslation: () => ({ t: createTranslator(matterMessages, "zh-CN") }),
        useWorkspace: (ref, select) => {
          seenWorkspaceRefKeys.push(ref.key);
          if (ref.key === JSON.stringify(["h-local", "wks_01kn99hookonly"])) {
            return select(wsFromHookOnly);
          }
          return null;
        },
        useWorkspaces: (query) => queryProjector([wsFromCollection], query),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        ScrollView: "ScrollView",
        useToast: () => ({ show() {}, error() {} }),
      },
      "../../shared/matter-contracts": matterContracts,
      "../icons": { companionIcons: { alert: "alert", xCircle: "xCircle", checkCircle: "checkCircle" } },
      "../status/comet-border": { isDarkTheme: () => false },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./global-inbox-store": store,
      "./messages": { matterMessages },
      "./permission-rpc": permissionRpc,
    };
    return map[id] ?? {};
  });

  // Pure function assertions
  assert.equal(
    panelExports.resolveGlobalInboxTitle({
      workspaceName: "Paseo Prism",
      matterTitle: "修复主线",
      agentTitle: "L2-B",
    }),
    "Paseo Prism · 修复主线 · L2-B",
  );
  assert.equal(
    panelExports.resolveGlobalInboxTitle({
      workspaceName: "wks_01kn3j7f9k2m",
      matterTitle: "修复主线",
      agentTitle: "修复主线",
    }),
    "修复主线",
    "裸 wks_... ID 不得拼接到标题中",
  );
  assert.equal(
    panelExports.resolveGlobalInboxTitle({
      workspaceName: null,
      matterTitle: "",
      agentTitle: "",
      untitledFallback: "未命名事项",
    }),
    "未命名事项",
  );

  const entries = [
    {
      hostId: "h-local",
      item: makeInboxItem("from-collection", "review", "wks_01kn3j7f9k2m", {
        matterTitle: "工作区查表命中",
        agentTitle: "L2-1",
      }),
    },
    {
      hostId: "h-local",
      item: makeInboxItem("from-hook-fallback", "review", "wks_01kn99missingparent", {
        targetWorkspaceId: "wks_01kn99hookonly",
        matterTitle: "回退 targetWorkspaceId 命中",
        agentTitle: "L2-2",
      }),
    },
    {
      hostId: "h-local",
      item: makeInboxItem("archived-unresolvable", "error", "wks_01kn99archived", {
        targetWorkspaceId: "wks_01kn99archived",
        matterTitle: "已归档仓错误",
        agentTitle: "L2-3",
      }),
    },
    {
      hostId: "h-local",
      item: makeInboxItem("totally-empty", "decision", "wks_01kn99ghost", {
        targetWorkspaceId: "wks_01kn99ghost",
        matterTitle: "",
        agentTitle: "",
      }),
    },
  ];

  try {
    const tree = renderer.render(
      renderer.jsx(panelExports.GlobalInboxPanel, {
        entries,
        titleMode: "title",
        theme: darkTheme,
        compact: false,
        onOpenAgent() {},
      }),
    );
    const fullText = extractText(tree);
    assert.doesNotMatch(fullText, /\bwks_[a-zA-Z0-9_-]+\b/, "渲染文本中绝不允许出现任何裸 wks_... ID");

    const nodes = collectNodes(tree);
    assert.equal(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-workspace-from-collection")),
      "Paseo Prism",
    );
    assert.equal(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-title-from-collection")),
      "工作区查表命中 · L2-1",
    );
    assert.equal(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-workspace-from-hook-fallback")),
      "Companion App",
    );
    assert.equal(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-title-from-hook-fallback")),
      "回退 targetWorkspaceId 命中 · L2-2",
    );
    assert.match(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-item-archived-unresolvable")),
      /已归档仓错误 · L2-3/,
    );
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-workspace-archived-unresolvable"),
      undefined,
      "工作区名缺失时不渲染空 eyebrow 行",
    );
    assert.match(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-item-totally-empty")),
      /未命名事项/,
    );
    assert.ok(
      seenWorkspaceRefKeys.includes(JSON.stringify(["h-local", "wks_01kn99hookonly"])),
      "useWorkspace 的 WorkspaceRef.key 必须采用 Paseo 原生 JSON.stringify([hostId, workspaceId]) 规范",
    );
  } finally {
    renderer.unmount();
  }
});

// ============================================================================
// 4. 多轮 L2 验证证据收敛：先失败后全绿 -> passed；同批 1 败 1 胜 -> failed；unverified 不抹除
// ============================================================================
test("Scenario 4: 多轮 L2 验证证据在 mergeTimedDeliverableEvidence / buildGlobalInboxSnapshot / buildMatterAcceptanceSummary / summarizeBoardCardEvidence / extractDeliverableEvidence 全链路一致收敛", () => {
  const failedResult = {
    resultId: "res-r1-fail",
    matterId: "mtr-evidence",
    batchId: "batch-round-1",
    agentId: "w-r1",
    workspaceId: "ws-live",
    title: "第一轮测试",
    provider: "codex",
    model: null,
    outcome: "completed",
    headline: "第一轮测试暴露 4 个失败",
    excerpt: "71/75 passed (4 failed), typecheck failed",
    durationMs: 12000,
    finishedAt: "2026-12-29T08:00:00.000Z",
    acceptedAt: null,
    evidence: {
      changedFiles: ["client/matter/board-panel.tsx"],
      commands: ["npm run typecheck", "node --test"],
      testSummary: "71/75 passed (4 failed)",
      verificationStatus: "failed",
    },
  };
  const passedResult = {
    resultId: "res-r2-pass",
    matterId: "mtr-evidence",
    batchId: "batch-round-2",
    agentId: "w-r2",
    workspaceId: "ws-live",
    title: "第二轮修复回归",
    provider: "codex",
    model: null,
    outcome: "completed",
    headline: "修复完成且全部测试通过",
    excerpt: "525/525 passed",
    durationMs: 15000,
    finishedAt: "2026-12-29T08:05:00.000Z",
    acceptedAt: null,
    evidence: {
      changedFiles: ["client/matter/global-inbox-panel.tsx"],
      commands: ["npm run typecheck", "npm test"],
      testSummary: "525/525 passed",
      verificationStatus: "passed",
    },
  };
  const laterUnverifiedResult = {
    resultId: "res-r3-doc",
    matterId: "mtr-evidence",
    batchId: "batch-round-3",
    agentId: "w-r3",
    workspaceId: "ws-live",
    title: "补充文档",
    provider: "codex",
    model: null,
    outcome: "completed",
    headline: "仅补充说明文档",
    excerpt: "已更新文档说明",
    durationMs: 4000,
    finishedAt: "2026-12-29T08:06:00.000Z",
    acceptedAt: null,
    evidence: {
      changedFiles: ["docs/notes.md"],
      commands: [],
      testSummary: null,
      verificationStatus: "unverified",
    },
  };

  // 4.1 mergeTimedDeliverableEvidence: fail -> pass -> unverified converges to passed
  const mergedMultiRound = mergeTimedDeliverableEvidence([
    failedResult,
    passedResult,
    laterUnverifiedResult,
  ]);
  assert.equal(mergedMultiRound.verificationStatus, "passed");
  assert.equal(mergedMultiRound.testSummary, "525/525 passed");
  assert.deepEqual(mergedMultiRound.changedFiles, [
    "client/matter/board-panel.tsx",
    "client/matter/global-inbox-panel.tsx",
    "docs/notes.md",
  ]);

  // 4.2 Concurrent batch (same batchId) with 1 fail + 1 pass MUST stay failed
  const mergedConcurrentSameBatch = mergeTimedDeliverableEvidence([
    {
      ...failedResult,
      batchId: "batch-same",
      agentId: "w-a",
      finishedAt: "2026-12-29T08:10:00.000Z",
    },
    {
      ...passedResult,
      batchId: "batch-same",
      agentId: "w-b",
      finishedAt: "2026-12-29T08:10:15.000Z",
    },
  ]);
  assert.equal(mergedConcurrentSameBatch.verificationStatus, "failed");

  // 4.3 Same timestamp without batchId with 1 fail + 1 pass MUST stay failed
  const mergedSameTimestamp = mergeTimedDeliverableEvidence([
    {
      ...failedResult,
      batchId: null,
      agentId: "w-x",
      finishedAt: "2026-12-29T08:12:00.000Z",
    },
    {
      ...passedResult,
      batchId: null,
      agentId: "w-y",
      finishedAt: "2026-12-29T08:12:00.000Z",
    },
  ]);
  assert.equal(mergedSameTimestamp.verificationStatus, "failed");

  // 4.4 buildMatterAcceptanceSummary converges to passed
  const acceptanceSummary = buildMatterAcceptanceSummary({
    executors: [],
    batches: [],
    results: [failedResult, passedResult, laterUnverifiedResult],
    hasBlockingAttention: false,
    archived: false,
    nowMs: Date.parse("2026-12-29T08:07:00.000Z"),
  });
  assert.equal(acceptanceSummary.verificationStatus, "passed");
  assert.equal(acceptanceSummary.changedFileCount, 3);

  // 4.5 buildGlobalInboxSnapshot (persist: false) converges review item to passed + 525/525 passed
  const store = new MatterBoardStore({ persist: false });
  store.upsertMatter("mtr-evidence", {
    workspaceId: "ws-live",
    matterId: "mtr-evidence",
    agentId: "lead-ev",
    title: "多轮验证收敛",
    summary: "第二轮修复后全部测试通过",
    reportedStatus: "review",
    reportedAt: "2026-12-29T08:06:00.000Z",
  });
  store.recordDeliveryResult(failedResult);
  store.recordDeliveryResult(passedResult);
  store.recordDeliveryResult(laterUnverifiedResult);

  const rootAgent = {
    id: "root-0",
    workspaceId: "ws-live",
    title: "主控",
    status: "idle",
    provider: "codex",
    createdAt: "2026-12-29T07:50:00.000Z",
    updatedAt: "2026-12-29T08:06:00.000Z",
    labels: {},
    pendingPermissions: [],
  };
  const leadAgent = {
    id: "lead-ev",
    parentAgentId: "root-0",
    workspaceId: "ws-live",
    title: "多轮验证收敛",
    status: "idle",
    provider: "codex",
    createdAt: "2026-12-29T07:55:00.000Z",
    updatedAt: "2026-12-29T08:06:00.000Z",
    labels: { [MATTER_ID_LABEL]: "mtr-evidence", [MATTER_ROLE_LABEL]: "lead" },
    pendingPermissions: [],
  };
  const globalSnap = buildGlobalInboxSnapshot({
    allAgents: [rootAgent, leadAgent],
    store,
    revision: 1,
    nowIso: "2026-12-29T08:07:00.000Z",
  });
  const reviewItem = globalSnap.items.find((item) => item.kind === "review" && item.agentId === "lead-ev");
  assert.ok(reviewItem, "全局收件箱应包含该待验收事项");
  assert.equal(reviewItem.verificationStatus, "passed");
  assert.equal(reviewItem.testSummary, "525/525 passed");
  assert.equal(reviewItem.changedFileCount, 3);

  // 4.6 summarizeBoardCardEvidence (client/matter/board-panel.tsx) converges identically
  const renderer = createMiniRenderer();
  const boardCode = transpileClientModule("matter/board-panel.tsx", "summarizeBoardCardEvidence");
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
      "@getpaseo/plugin/client": {},
      "@getpaseo/plugin/client/ui": {},
      "../../shared/matter-contracts": matterContracts,
      "../../shared/matter-domain": matterDomain,
      "../../shared/matter-state": matterState,
      "../icons": { companionIcons: {} },
      "../settings": {},
      "../status/comet-border": {},
      "../status/display-prefs": {},
      "../ui-kit": {},
      "./board-store": {},
      "./done-filter": doneFilter,
      "./execution-panel-elements": { agentRowHeight: 30 },
      "./execution-panel-model": executionModel,
      "./execution-timeline": {},
      "./generated-message": generatedMessage,
      "./global-inbox-panel": {},
      "./global-inbox-store": {},
      "./messages": { matterMessages },
      "./model": matterModel,
      "./open-agent": {},
      "./permission-rpc": permissionRpc,
      "./shared-clock": {},
      "./sort-order": sortOrder,
    };
    return map[id] ?? {};
  });

  const cardSummary = boardExports.summarizeBoardCardEvidence({
    results: [failedResult, passedResult, laterUnverifiedResult],
    acceptance: acceptanceSummary,
  });
  assert.deepEqual(cardSummary, {
    verificationStatus: "passed",
    changedFiles: [
      "client/matter/board-panel.tsx",
      "client/matter/global-inbox-panel.tsx",
      "docs/notes.md",
    ],
    changedFileCount: 3,
    testSummary: "525/525 passed",
    returnedCount: 0,
  });

  const concurrentCardSummary = boardExports.summarizeBoardCardEvidence({
    results: [
      { ...failedResult, batchId: "batch-same", agentId: "w-a", finishedAt: "2026-12-29T08:10:00.000Z" },
      { ...passedResult, batchId: "batch-same", agentId: "w-b", finishedAt: "2026-12-29T08:10:15.000Z" },
    ],
  });
  assert.equal(concurrentCardSummary.verificationStatus, "failed");

  // 4.7 extractDeliverableEvidence: earlier failed test command -> later passing test command converges to passed
  const extracted = extractDeliverableEvidence({
    multiTurn: true,
    timelineEntries: [
      {
        turnId: "turn-1",
        timestamp: "2026-12-29T08:00:00.000Z",
        item: {
          type: "tool_call",
          name: "exec_command",
          status: "failed",
          input: { cmd: "npm test" },
          output: "71/75 passed (4 failed)\ntypecheck failed",
        },
      },
      {
        turnId: "turn-2",
        timestamp: "2026-12-29T08:05:00.000Z",
        item: {
          type: "tool_call",
          name: "exec_command",
          status: "completed",
          input: { cmd: "npm test" },
          output: "525/525 passed",
        },
      },
    ],
    summaryText: "已完成修复并验证通过：525/525 passed。",
  });
  assert.equal(extracted.verificationStatus, "passed");
});

// ============================================================================
// 5. 全局待处理 review 项轻量「归档 / Archive」清理按钮 + 防重锁 + 失败降级 + 实时消隐
// ============================================================================
test("Scenario 5a: review 条目（含普通事项与 isPeerWorkerGroup）渲染轻量归档按钮，透传跨仓参数、不发会话消息、防重锁互斥与失败解锁", async () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const archiveCalls = [];
  const acceptCalls = [];
  const sendMessageCalls = [];
  const pendingArchiveResolvers = [];
  const toasts = [];

  const wsCurrent = makeWorkspace("ws-current", "h-local", "paseo-prism", "Paseo Prism");
  const wsCross = makeWorkspace("ws-cross", "h-local", "paseo-companion", "Paseo Companion");
  const allWorkspaces = [wsCurrent, wsCross];
  const wsByKey = new Map(allWorkspaces.map((w) => [w.ref.key, w]));

  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({}),
    useSubscription: () => ({ status: "closed" }),
  });

  const panelCode = transpileClientModule("matter/global-inbox-panel.tsx");
  const createPanelForLocale = (locale, useRpcImpl) => {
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
          useRpc: useRpcImpl,
          useTranslation: () => ({ t: createTranslator(matterMessages, locale) }),
          useWorkspace: (ref, select) => {
            const found = wsByKey.get(ref.key);
            return found ? select(found) : null;
          },
          useWorkspaces: (query) => queryProjector(allWorkspaces, query),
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
        "../icons": { companionIcons: { alert: "alert", xCircle: "xCircle", checkCircle: "checkCircle" } },
        "../status/comet-border": { isDarkTheme: () => false },
        "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
        "./global-inbox-store": store,
        "./messages": { matterMessages },
        "./permission-rpc": permissionRpc,
      };
      return map[id] ?? {};
    });
    return panelExports.GlobalInboxPanel;
  };

  const mockUseRpc = (contract) => {
    if (contract === matterContracts.boardArchiveMatterRpc) {
      return (input) => {
        archiveCalls.push(input);
        return new Promise((resolve, reject) => pendingArchiveResolvers.push({ resolve, reject }));
      };
    }
    if (contract === matterContracts.boardAcceptDeliverableRpc) {
      return async (input) => {
        acceptCalls.push(input);
        return { workspaceId: input.workspaceId, matters: [] };
      };
    }
    if (contract === matterContracts.boardSendMessageRpc) {
      return async (input) => {
        sendMessageCalls.push(input);
        return { ok: true, deliveryMode: "default", error: null };
      };
    }
    return async () => ({ ok: true });
  };

  const PanelZh = createPanelForLocale("zh-CN", mockUseRpc);
  const entries = [
    {
      hostId: "h-local",
      item: makeInboxItem("rev-normal", "review", "ws-cross", {
        targetWorkspaceId: "ws-cross",
        agentId: "lead-normal",
        matterId: "mtr-normal",
        matterTitle: "普通待验收事项",
        isPeerWorkerGroup: false,
      }),
    },
    {
      hostId: "h-local",
      item: makeInboxItem("rev-peer", "review", "ws-cross", {
        targetWorkspaceId: "ws-cross",
        agentId: "worker-peer-1",
        matterId: "mtr-peer-group",
        matterTitle: "并发僵尸验收组",
        isPeerWorkerGroup: true,
      }),
    },
    {
      hostId: "h-local",
      item: makeInboxItem("rev-no-matter", "review", "", {
        targetWorkspaceId: "ws-cross",
        agentId: "agent-fallback-ws",
        matterId: null,
        matterTitle: "无 matterId 回退工作区",
      }),
    },
    {
      hostId: "h-local",
      item: makeInboxItem("app-only", "approval", "ws-cross", {
        matterTitle: "待审批事项",
      }),
    },
  ];

  const stopProp = { stopPropagation() {} };
  const renderZh = () =>
    renderer.render(
      renderer.jsx(PanelZh, {
        entries,
        titleMode: "title",
        theme: lightTheme,
        compact: false,
        onOpenAgent() {},
      }),
    );

  try {
    let nodes = collectNodes(renderZh());

    // 1. 普通 review 与 isPeerWorkerGroup review 均渲染归档按钮；isPeerWorkerGroup 仍禁止一键验收；非 review 不渲染归档
    const normalArchiveBtn = nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-normal");
    const peerArchiveBtn = nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-peer");
    assert.ok(normalArchiveBtn, "普通 review 条目应渲染归档按钮");
    assert.ok(peerArchiveBtn, "isPeerWorkerGroup 待验收僵尸卡也应渲染归档按钮");
    assert.equal(extractText(normalArchiveBtn), "归档");
    assert.equal(extractText(peerArchiveBtn), "归档");
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-accept-rev-peer"),
      undefined,
      "isPeerWorkerGroup 仍须严格保持无确认验收按钮",
    );
    const peerInspectBtn = nodes.find((n) => n.props?.testID === "global-inbox-inspect-rev-peer");
    const peerInspectStyles = [peerInspectBtn.props.style({ pressed: false })].flat(Infinity).filter(Boolean);
    const peerArchiveStyles = [peerArchiveBtn.props.style({ pressed: false })].flat(Infinity).filter(Boolean);
    assert.ok(
      peerInspectStyles.some((s) => typeof s.backgroundColor === "string" && s.backgroundColor.startsWith("rgba(")),
      "无确认验收按钮的 review 卡「前往查看」应使用宿主主色微底突出为主操作",
    );
    assert.ok(
      peerArchiveStyles.some((s) => s.marginLeft === "auto") &&
        peerArchiveStyles.some((s) => s.borderColor === "transparent"),
      "归档按钮应作为右侧安静 ghost 按钮与主操作拉开层级",
    );
    const compactZhNodes = collectNodes(
      renderer.render(
        renderer.jsx(PanelZh, {
          entries,
          titleMode: "title",
          theme: lightTheme,
          compact: true,
          onOpenAgent() {},
        }),
      ),
    );
    const compactPeerArchiveBtn = compactZhNodes.find((n) => n.props?.testID === "global-inbox-archive-rev-peer");
    const compactPeerArchiveStyles = [compactPeerArchiveBtn.props.style({ pressed: false })].flat(Infinity).filter(Boolean);
    assert.equal(
      compactPeerArchiveStyles.some((s) => s.marginLeft === "auto"),
      false,
      "移动端 compact 模式下归档按钮不附加 marginLeft: auto，避免极窄屏换行时孤立右贴",
    );
    nodes = collectNodes(renderZh());
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-archive-app-only"),
      undefined,
      "approval 条目不应渲染归档按钮",
    );

    // 2. 点击归档：触发防重锁（执行中禁用归档与确认验收按钮、连点/竞态互斥），透传跨仓参数且不发会话消息
    normalArchiveBtn.props.onPress(stopProp);
    nodes = collectNodes(renderZh());
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-normal")?.props?.disabled,
      true,
      "归档进行中应禁用归档按钮",
    );
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-accept-rev-normal")?.props?.disabled,
      true,
      "归档进行中应与确认验收共用防重锁并禁用确认验收按钮",
    );
    // 连点归档与并发点击确认验收均被防重锁拦截
    nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-normal").props.onPress(stopProp);
    nodes.find((n) => n.props?.testID === "global-inbox-accept-rev-normal").props.onPress(stopProp);
    assert.equal(archiveCalls.length, 1);
    assert.equal(acceptCalls.length, 0);
    assert.equal(sendMessageCalls.length, 0, "归档绝不发送任何会话消息");
    assert.deepEqual(archiveCalls[0], {
      workspaceId: "ws-cross",
      agentId: "lead-normal",
      matterId: "mtr-normal",
    });

    // 成功返回 WorkspaceBoardSnapshot -> 弹出 info toast 并解锁
    pendingArchiveResolvers.shift().resolve({ workspaceId: "ws-cross", matters: [] });
    await Promise.resolve();
    await Promise.resolve();
    nodes = collectNodes(renderZh());
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-normal")?.props?.disabled,
      false,
      "归档完成后应释放防重锁",
    );
    assert.deepEqual(toasts[toasts.length - 1], {
      level: "info",
      msg: matterMessages.resources["zh-CN"].globalInboxArchived,
    });

    // 3. 归档 isPeerWorkerGroup：透传 workspaceId / agentId / matterId，且返回 issue+error 时弹错误 toast 并解锁
    nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-peer").props.onPress(stopProp);
    assert.equal(archiveCalls.length, 2);
    assert.deepEqual(archiveCalls[1], {
      workspaceId: "ws-cross",
      agentId: "worker-peer-1",
      matterId: "mtr-peer-group",
    });
    nodes = collectNodes(renderZh());
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-peer")?.props?.disabled,
      true,
    );
    pendingArchiveResolvers.shift().resolve({ issue: "actionFailed", error: "仍有运行中的子任务" });
    await Promise.resolve();
    await Promise.resolve();
    nodes = collectNodes(renderZh());
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-peer")?.props?.disabled,
      false,
      "返回 actionFailed 后应解锁按钮",
    );
    assert.deepEqual(toasts[toasts.length - 1], {
      level: "error",
      msg: "仍有运行中的子任务",
    });

    // 4. 无 matterId 且 workspaceId 为空时回退 targetWorkspaceId，异常 reject 时弹兜底错误 toast 并解锁
    nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-no-matter").props.onPress(stopProp);
    assert.equal(archiveCalls.length, 3);
    assert.deepEqual(archiveCalls[2], {
      workspaceId: "ws-cross",
      agentId: "agent-fallback-ws",
    });
    assert.equal("matterId" in archiveCalls[2], false);
    pendingArchiveResolvers.shift().reject(new Error("network down"));
    await Promise.resolve();
    await Promise.resolve();
    nodes = collectNodes(renderZh());
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-no-matter")?.props?.disabled,
      false,
    );
    assert.deepEqual(toasts[toasts.length - 1], {
      level: "error",
      msg: matterMessages.resources["zh-CN"].globalInboxArchiveFailed,
    });
    assert.equal(sendMessageCalls.length, 0);
  } finally {
    renderer.unmount();
  }

  // 5. EN 文案核对 + 未注入 boardArchiveMatterRpc 时按钮优雅隐藏且不报错
  const enRenderer = createMiniRenderer();
  const degradedStore = loadGlobalInboxStore(enRenderer, {
    useRpc: () => async () => ({}),
    useSubscription: () => ({ status: "closed" }),
  });
  const buildEnPanel = (useRpcImpl) => {
    const panelExports = {};
    new Function("exports", "require", panelCode)(panelExports, (id) => {
      const map = {
        react: enRenderer.react,
        "react/jsx-runtime": { jsx: enRenderer.jsx, jsxs: enRenderer.jsx, Fragment: enRenderer.Fragment },
        "react-native": {
          Pressable: "Pressable",
          StyleSheet: { create: (v) => v, hairlineWidth: 1 },
          Text: "Text",
          View: "View",
        },
        "@getpaseo/plugin/client": {
          useRpc: useRpcImpl,
          useTranslation: () => ({ t: createTranslator(matterMessages, "en") }),
          useWorkspace: () => null,
          useWorkspaces: () => [],
        },
        "@getpaseo/plugin/client/ui": {
          Icon: "Icon",
          ScrollView: "ScrollView",
          useToast: () => ({ show() {}, error() {} }),
        },
        "../../shared/matter-contracts": matterContracts,
        "../icons": { companionIcons: { alert: "alert", xCircle: "xCircle", checkCircle: "checkCircle" } },
        "../status/comet-border": { isDarkTheme: () => true },
        "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
        "./global-inbox-store": degradedStore,
        "./messages": { matterMessages },
        "./permission-rpc": permissionRpc,
      };
      return map[id] ?? {};
    });
    return panelExports.GlobalInboxPanel;
  };

  try {
    const EnPanelWithArchive = buildEnPanel((contract) => {
      if (contract === matterContracts.boardArchiveMatterRpc) {
        return async () => ({ workspaceId: "ws-cross", matters: [] });
      }
      return async () => ({ ok: true });
    });
    const enNodes = collectNodes(
      enRenderer.render(
        enRenderer.jsx(EnPanelWithArchive, {
          entries: [entries[0]],
          titleMode: "title",
          theme: darkTheme,
          compact: true,
          onOpenAgent() {},
        }),
      ),
    );
    const enArchiveBtn = enNodes.find((n) => n.props?.testID === "global-inbox-archive-rev-normal");
    assert.ok(enArchiveBtn);
    assert.equal(extractText(enArchiveBtn), "Archive");

    const EnPanelWithoutArchive = buildEnPanel((contract) => {
      if (contract === matterContracts.boardArchiveMatterRpc) {
        throw new Error("RPC not registered");
      }
      return async () => ({ ok: true });
    });
    let degradedNodes = [];
    assert.doesNotThrow(() => {
      degradedNodes = collectNodes(
        enRenderer.render(
          enRenderer.jsx(EnPanelWithoutArchive, {
            entries: [entries[0], entries[1]],
            titleMode: "title",
            theme: darkTheme,
            compact: false,
            onOpenAgent() {},
          }),
        ),
      );
    });
    assert.equal(
      degradedNodes.find((n) => n.props?.testID === "global-inbox-archive-rev-normal"),
      undefined,
      "未注册 boardArchiveMatterRpc 时应隐藏普通 review 的归档按钮",
    );
    assert.equal(
      degradedNodes.find((n) => n.props?.testID === "global-inbox-archive-rev-peer"),
      undefined,
      "未注册 boardArchiveMatterRpc 时应隐藏 isPeerWorkerGroup 的归档按钮",
    );
    assert.ok(degradedNodes.find((n) => n.props?.testID === "global-inbox-inspect-rev-peer"));
  } finally {
    enRenderer.unmount();
  }
});

test("Scenario 5b: 全局待处理归档后快照推送移除对应条目时，卡片与计数徽标实时同步消失无残影", async () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const inboxSubscribers = [];
  const archiveCalls = [];
  const toasts = [];

  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({ updatedAt: "2026-12-29T08:00:00.000Z", revision: 0, workspaces: [], items: [] }),
    useSubscription: (_contract, _input, onEvent) => {
      renderer.react.useEffect(() => {
        inboxSubscribers.push(onEvent);
        return () => {
          const idx = inboxSubscribers.indexOf(onEvent);
          if (idx >= 0) inboxSubscribers.splice(idx, 1);
        };
      }, []);
      return { status: "live" };
    },
  });

  const wsCurrent = makeWorkspace("ws-current", "h-local", "paseo-prism", "Paseo Prism");
  const wsOther = makeWorkspace("ws-other", "h-local", "paseo-companion", "Paseo Companion");
  const allWorkspaces = [wsCurrent, wsOther];
  const wsByKey = new Map(allWorkspaces.map((w) => [w.ref.key, w]));

  const tZh = createTranslator(matterMessages, "zh-CN");
  const sharedPluginClient = {
    useAgent: () => null,
    usePaseo: () => ({ agents: { ref: () => null } }),
    useRpc: (contract) => {
      if (contract === matterContracts.boardArchiveMatterRpc) {
        return async (input) => {
          archiveCalls.push(input);
          return { workspaceId: input.workspaceId, matters: [] };
        };
      }
      return async () => ({ ok: true, matters: [] });
    },
    useTranslation: () => ({ t: tZh }),
    useWorkspace: (ref, select) => {
      const found = wsByKey.get(ref.key);
      return found ? select(found) : null;
    },
    useWorkspaceLayout: () => null,
    useWorkspaces: (query) => queryProjector(allWorkspaces, query),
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

  const inboxPanelCode = transpileClientModule("matter/global-inbox-panel.tsx");
  const inboxPanelExports = {};
  new Function("exports", "require", inboxPanelCode)(inboxPanelExports, (id) => {
    const map = {
      react: renderer.react,
      "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
      "react-native": {
        Pressable: "Pressable",
        StyleSheet: { create: (v) => v, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": sharedPluginClient,
      "@getpaseo/plugin/client/ui": sharedUi,
      "../../shared/matter-contracts": matterContracts,
      "../icons": { companionIcons: { alert: "alert", xCircle: "xCircle", checkCircle: "checkCircle" } },
      "../status/comet-border": { isDarkTheme: () => false },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./global-inbox-store": store,
      "./messages": { matterMessages },
      "./permission-rpc": permissionRpc,
    };
    return map[id] ?? {};
  });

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
      "../icons": { companionIcons: { kanban: "kanban", search: "search", close: "close", alert: "alert" } },
      "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
      "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
      "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ titleMode: "title", runningEffect: "comet" }) },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./board-store": {
        useSharedWorkspaceBoard: () => ({
          snapshot: {
            workspaceId: "ws-current",
            effectiveRootAgentId: "root-1",
            viewMode: "auto",
            sortMode: "default",
            manualOrder: [],
            hideDone: false,
            rootCandidates: [],
            summary: { visibleCount: 0, workingCount: 0 },
            matters: [],
          },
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
        panelColors: () => ({}),
      },
      "./execution-panel-model": executionModel,
      "./execution-timeline": { observeSubtasks: () => ({}) },
      "./generated-message": generatedMessage,
      "./global-inbox-panel": inboxPanelExports,
      "./global-inbox-store": store,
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

  const client = {
    i18n: { t: (_m, key, vars) => tZh(key, vars) },
    workspaceLayout: (wsId) => ({ workspaceId: wsId, explorer: { hide() {} } }),
  };
  const BoardPanel = boardExports.createMatterBoardPanel(client);
  const props = {
    workspaceId: "ws-current",
    host: { id: "h-local", label: "Local" },
    theme: lightTheme,
    layout: { platform: "web", compact: false },
    navigation: { openWorkspace() {}, openAgent() {} },
  };

  try {
    let tree = renderer.render(renderer.jsx(BoardPanel, props));
    tree = renderer.render(renderer.jsx(BoardPanel, props));
    let nodes = collectNodes(tree);

    // 切换到全局待处理视图
    nodes.find((n) => n.props?.testID === "matter-board-scope-inbox").props.onPress();
    inboxSubscribers[0]({
      updatedAt: "2026-12-29T08:20:00.000Z",
      revision: 1,
      workspaces: [makeSignal("ws-other", { reviewCount: 2 })],
      items: [
        makeInboxItem("rev-keep", "review", "ws-other", {
          agentId: "lead-keep",
          matterId: "mtr-keep",
          matterTitle: "保留验收项",
          updatedAt: "2026-12-29T08:20:00.000Z",
        }),
        makeInboxItem("rev-zombie", "review", "ws-other", {
          agentId: "worker-zombie",
          matterId: "mtr-zombie",
          matterTitle: "待清理僵尸组",
          isPeerWorkerGroup: true,
          updatedAt: "2026-12-29T08:19:00.000Z",
        }),
      ],
    });

    tree = renderer.render(renderer.jsx(BoardPanel, props));
    nodes = collectNodes(tree);
    assert.equal(extractText(nodes.find((n) => n.props?.testID === "matter-board-scope-inbox-count")), "2");
    assert.ok(nodes.find((n) => n.props?.testID === "global-inbox-item-rev-zombie"));

    // 点击僵尸卡的归档按钮
    nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-zombie").props.onPress({ stopPropagation() {} });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(archiveCalls, [
      { workspaceId: "ws-other", agentId: "worker-zombie", matterId: "mtr-zombie" },
    ]);
    assert.deepEqual(toasts[toasts.length - 1], {
      level: "info",
      msg: matterMessages.resources["zh-CN"].globalInboxArchived,
    });

    // 服务端归档后推送最新全局快照：仅剩 1 条 -> 僵尸卡消失且计数降为 1
    inboxSubscribers[0]({
      updatedAt: "2026-12-29T08:21:00.000Z",
      revision: 2,
      workspaces: [makeSignal("ws-other", { reviewCount: 1 })],
      items: [
        makeInboxItem("rev-keep", "review", "ws-other", {
          agentId: "lead-keep",
          matterId: "mtr-keep",
          matterTitle: "保留验收项",
          updatedAt: "2026-12-29T08:20:00.000Z",
        }),
      ],
    });
    tree = renderer.render(renderer.jsx(BoardPanel, props));
    nodes = collectNodes(tree);
    assert.equal(extractText(nodes.find((n) => n.props?.testID === "matter-board-scope-inbox-count")), "1");
    assert.equal(nodes.find((n) => n.props?.testID === "global-inbox-item-rev-zombie"), undefined);
    assert.ok(nodes.find((n) => n.props?.testID === "global-inbox-item-rev-keep"));

    // 再归档最后一条并推送空快照 -> 计数徽标消失、切回空态且无任何残影卡片
    nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-keep").props.onPress({ stopPropagation() {} });
    await Promise.resolve();
    await Promise.resolve();
    inboxSubscribers[0]({
      updatedAt: "2026-12-29T08:22:00.000Z",
      revision: 3,
      workspaces: [],
      items: [],
    });
    tree = renderer.render(renderer.jsx(BoardPanel, props));
    nodes = collectNodes(tree);
    assert.equal(nodes.find((n) => n.props?.testID === "matter-board-scope-inbox-count"), undefined);
    assert.ok(nodes.find((n) => n.props?.testID === "matter-board-global-inbox-empty"));
    assert.equal(
      nodes.filter((n) => String(n.props?.testID ?? "").startsWith("global-inbox-item-")).length,
      0,
      "全部归档并同步快照后不得有任何残影卡片",
    );
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

// ============================================================================
// 6. R1 CR P2 打磨回归：MatterActionFailure 完整格式化 / wks_ 回退与过滤 / 跨 Tab 锁持久与卸载保护 / Pill Host 捕获 / 降级证据去重
// ============================================================================
test("Scenario 6a: boardArchiveMatterRpc 返回真实 MatterActionFailure 时弹出具体原因而非吞掉，且对空 issue 正常放行", async () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const pendingResolvers = [];
  const toasts = [];

  const wsCross = makeWorkspace("ws-cross", "h-local", "paseo-companion", "Paseo Companion");
  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({}),
    useSubscription: () => ({ status: "closed" }),
  });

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
          if (contract === matterContracts.boardArchiveMatterRpc) {
            return () => new Promise((resolve) => pendingResolvers.push(resolve));
          }
          return async () => ({ ok: true });
        },
        useTranslation: () => ({ t: createTranslator(matterMessages, "zh-CN") }),
        useWorkspace: (ref, select) => (ref.id === "ws-cross" ? select(wsCross) : null),
        useWorkspaces: (query) => queryProjector([wsCross], query),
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
      "../icons": { companionIcons: { alert: "alert", xCircle: "xCircle", checkCircle: "checkCircle" } },
      "../status/comet-border": { isDarkTheme: () => false },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./generated-message": generatedMessage,
      "./global-inbox-store": store,
      "./messages": { matterMessages },
      "./permission-rpc": permissionRpc,
    };
    return map[id] ?? {};
  });

  const entry = {
    hostId: "h-local",
    item: makeInboxItem("rev-fail-fmt", "review", "ws-cross", {
      agentId: "lead-fail-fmt",
      matterId: "mtr-fail-fmt",
      matterTitle: "支付改造",
    }),
  };
  const stopProp = { stopPropagation() {} };
  const renderPanel = () =>
    renderer.render(
      renderer.jsx(panelExports.GlobalInboxPanel, {
        entries: [entry],
        titleMode: "title",
        theme: lightTheme,
        compact: false,
        onOpenAgent() {},
      }),
    );

  try {
    let nodes = collectNodes(renderPanel());
    const clickArchive = () =>
      nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-fail-fmt").props.onPress(stopProp);

    // 1. 真实 MatterActionFailure: stillRunning + title + details[]
    clickArchive();
    pendingResolvers.shift()({
      issue: "stillRunning",
      title: "支付改造",
      details: ["L2-A 仍在执行"],
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(toasts[toasts.length - 1].level, "error");
    assert.match(toasts[toasts.length - 1].msg, /支付改造/);
    assert.match(toasts[toasts.length - 1].msg, /L2-A 仍在执行/);

    // 2. 真实 MatterActionFailure: actionFailed + details (兼容字符串或数组)
    nodes = collectNodes(renderPanel());
    clickArchive();
    pendingResolvers.shift()({
      issue: "actionFailed",
      details: ["daemon timeout"],
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(toasts[toasts.length - 1].level, "error");
    assert.match(toasts[toasts.length - 1].msg, /daemon timeout/);

    // 3. 兼容非标准 issue + 字符串 details（如 { issue: "running", details: "worker still active" }）
    nodes = collectNodes(renderPanel());
    clickArchive();
    pendingResolvers.shift()({
      issue: "running",
      details: "worker still active",
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(toasts[toasts.length - 1].level, "error");
    assert.match(toasts[toasts.length - 1].msg, /worker still active/);

    // 4. 兼容历史测试 mock { issue: "actionFailed", error: "..." }
    nodes = collectNodes(renderPanel());
    clickArchive();
    pendingResolvers.shift()({
      issue: "actionFailed",
      error: "历史模拟错误原因",
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(toasts[toasts.length - 1], {
      level: "error",
      msg: "历史模拟错误原因",
    });

    // 5. 返回带空 issue 的成功快照不应误判为失败
    nodes = collectNodes(renderPanel());
    clickArchive();
    pendingResolvers.shift()({
      workspaceId: "ws-cross",
      matters: [],
      issue: undefined,
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(toasts[toasts.length - 1], {
      level: "info",
      msg: matterMessages.resources["zh-CN"].globalInboxArchived,
    });
  } finally {
    panelExports.resetGlobalInboxPanelLocksForTests();
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

test("Scenario 6b: workspace.title 为 wks_123456 时自动回退到正常 name，且 matterTitle/agentTitle 含 wks_ 时被过滤", () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();

  const wsBadTitleInCollection = makeWorkspace(
    "wks_123456",
    "h-local",
    "paseo-prism",
    "wks_123456",
  );
  const wsBadTitleInHook = makeWorkspace(
    "wks_654321",
    "h-local",
    "companion-core",
    "wks_654321",
  );

  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({}),
    useSubscription: () => ({ status: "closed" }),
  });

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
        useRpc: () => async () => ({ ok: true }),
        useTranslation: () => ({ t: createTranslator(matterMessages, "zh-CN") }),
        useWorkspace: (ref, select) =>
          ref.key === JSON.stringify(["h-local", "wks_654321"]) ? select(wsBadTitleInHook) : null,
        useWorkspaces: (query) => queryProjector([wsBadTitleInCollection], query),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        ScrollView: "ScrollView",
        useToast: () => ({ show() {}, error() {} }),
      },
      "../../shared/matter-contracts": matterContracts,
      "../icons": { companionIcons: { alert: "alert", xCircle: "xCircle", checkCircle: "checkCircle" } },
      "../status/comet-border": { isDarkTheme: () => false },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./generated-message": generatedMessage,
      "./global-inbox-store": store,
      "./messages": { matterMessages },
      "./permission-rpc": permissionRpc,
    };
    return map[id] ?? {};
  });

  // Pure function: matterTitle / agentTitle with wks_... must be filtered out
  assert.equal(
    panelExports.resolveGlobalInboxTitle({
      workspaceName: "paseo-prism",
      matterTitle: "wks_123456",
      agentTitle: "L2-Worker",
    }),
    "paseo-prism · L2-Worker",
  );
  assert.equal(
    panelExports.resolveGlobalInboxTitle({
      workspaceName: "wks_123456",
      matterTitle: "wks_123456",
      agentTitle: "wks_999999",
      untitledFallback: "未命名事项",
    }),
    "未命名事项",
  );

  const entries = [
    {
      hostId: "h-local",
      item: makeInboxItem("bad-title-collection", "review", "wks_123456", {
        matterTitle: "wks_123456",
        agentTitle: "修复回归",
      }),
    },
    {
      hostId: "h-local",
      item: makeInboxItem("bad-title-hook", "approval", "wks_654321", {
        matterTitle: "wks_654321",
        agentTitle: "wks_777777",
      }),
    },
  ];

  try {
    const tree = renderer.render(
      renderer.jsx(panelExports.GlobalInboxPanel, {
        entries,
        titleMode: "title",
        theme: lightTheme,
        compact: false,
        onOpenAgent() {},
      }),
    );
    const fullText = extractText(tree);
    assert.doesNotMatch(fullText, /\bwks_[a-zA-Z0-9_-]+\b/, "渲染标题中绝不可泄露 wks_...");

    const nodes = collectNodes(tree);
    assert.equal(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-workspace-bad-title-collection")),
      "paseo-prism",
      "title 为 wks_123456 时应自动回退到正常 name 且过滤 matterTitle 中的 wks_123456",
    );
    assert.equal(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-title-bad-title-collection")),
      "修复回归",
      "过滤 wks_123456 后标题独立展示真实任务名",
    );
    assert.match(
      extractText(nodes.find((n) => n.props?.testID === "global-inbox-item-bad-title-hook")),
      /companion-core/,
      "useWorkspace 回退路径在 title 为 wks_ 时也应回退到正常 name",
    );
  } finally {
    panelExports.resetGlobalInboxPanelLocksForTests();
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

test("Scenario 6c: RPC 在途切换当前工作区 ↔ 全局待处理再切回后仍保持防重锁禁用、不二次触发 RPC 且卸载后不弹过期 toast", async () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const inboxSubscribers = [];
  const archiveCalls = [];
  const pendingArchiveResolvers = [];
  const toasts = [];

  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({ updatedAt: "2026-12-29T08:00:00.000Z", revision: 0, workspaces: [], items: [] }),
    useSubscription: (_contract, _input, onEvent) => {
      renderer.react.useEffect(() => {
        inboxSubscribers.push(onEvent);
        return () => {
          const idx = inboxSubscribers.indexOf(onEvent);
          if (idx >= 0) inboxSubscribers.splice(idx, 1);
        };
      }, []);
      return { status: "live" };
    },
  });

  const wsCurrent = makeWorkspace("ws-current", "h-local", "paseo-prism", "Paseo Prism");
  const wsOther = makeWorkspace("ws-other", "h-local", "paseo-companion", "Paseo Companion");
  const allWorkspaces = [wsCurrent, wsOther];
  const wsByKey = new Map(allWorkspaces.map((w) => [w.ref.key, w]));
  const tZh = createTranslator(matterMessages, "zh-CN");

  const sharedPluginClient = {
    useAgent: () => null,
    usePaseo: () => ({ agents: { ref: () => null } }),
    useRpc: (contract) => {
      if (contract === matterContracts.boardArchiveMatterRpc) {
        return (input) => {
          archiveCalls.push(input);
          return new Promise((resolve) => pendingArchiveResolvers.push(resolve));
        };
      }
      return async () => ({ ok: true, matters: [] });
    },
    useTranslation: () => ({ t: tZh }),
    useWorkspace: (ref, select) => {
      const found = wsByKey.get(ref.key);
      return found ? select(found) : null;
    },
    useWorkspaceLayout: () => null,
    useWorkspaces: (query) => queryProjector(allWorkspaces, query),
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

  const inboxPanelCode = transpileClientModule("matter/global-inbox-panel.tsx");
  const inboxPanelExports = {};
  new Function("exports", "require", inboxPanelCode)(inboxPanelExports, (id) => {
    const map = {
      react: renderer.react,
      "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
      "react-native": {
        Pressable: "Pressable",
        StyleSheet: { create: (v) => v, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": sharedPluginClient,
      "@getpaseo/plugin/client/ui": sharedUi,
      "../../shared/matter-contracts": matterContracts,
      "../icons": { companionIcons: { alert: "alert", xCircle: "xCircle", checkCircle: "checkCircle" } },
      "../status/comet-border": { isDarkTheme: () => false },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./generated-message": generatedMessage,
      "./global-inbox-store": store,
      "./messages": { matterMessages },
      "./permission-rpc": permissionRpc,
    };
    return map[id] ?? {};
  });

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
      "../icons": { companionIcons: { kanban: "kanban", search: "search", close: "close", alert: "alert" } },
      "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
      "../status/comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
      "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ titleMode: "title", runningEffect: "comet" }) },
      "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
      "./board-store": {
        useSharedWorkspaceBoard: () => ({
          snapshot: {
            workspaceId: "ws-current",
            effectiveRootAgentId: "root-1",
            viewMode: "auto",
            sortMode: "default",
            manualOrder: [],
            hideDone: false,
            rootCandidates: [],
            summary: { visibleCount: 0, workingCount: 0 },
            matters: [],
          },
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
        panelColors: () => ({}),
      },
      "./execution-panel-model": executionModel,
      "./execution-timeline": { observeSubtasks: () => ({}) },
      "./generated-message": generatedMessage,
      "./global-inbox-panel": inboxPanelExports,
      "./global-inbox-store": store,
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

  const client = {
    i18n: { t: (_m, key, vars) => tZh(key, vars) },
    workspaceLayout: (wsId) => ({ workspaceId: wsId, explorer: { hide() {} } }),
  };
  const BoardPanel = boardExports.createMatterBoardPanel(client);
  const props = {
    workspaceId: "ws-current",
    host: { id: "h-local", label: "Local" },
    theme: lightTheme,
    layout: { platform: "web", compact: false },
    navigation: { openWorkspace() {}, openAgent() {} },
  };
  const stopProp = { stopPropagation() {} };

  try {
    renderer.render(renderer.jsx(BoardPanel, props));
    let nodes = collectNodes(renderer.render(renderer.jsx(BoardPanel, props)));

    inboxSubscribers[0]({
      updatedAt: "2026-12-29T08:30:00.000Z",
      revision: 1,
      workspaces: [makeSignal("ws-other", { reviewCount: 1 })],
      items: [
        makeInboxItem("rev-inflight", "review", "ws-other", {
          agentId: "lead-inflight",
          matterId: "mtr-inflight",
          matterTitle: "跨 Tab 防重验证",
        }),
      ],
    });

    // 切到全局待处理并触发归档（保持 RPC 在途）
    assert.equal(
      typeof inboxPanelExports.GlobalInboxPanel,
      "object",
      "React.memo(GlobalInboxPanel) 必须与真实 React 一致为 object，board-panel 不得用 typeof === 'function' 判空",
    );
    nodes.find((n) => n.props?.testID === "matter-board-scope-inbox").props.onPress();
    nodes = collectNodes(renderer.render(renderer.jsx(BoardPanel, props)));
    assert.ok(
      nodes.find((n) => n.props?.testID === "matter-board-global-inbox"),
      "切换到全局待处理后必须渲染 GlobalInboxPanel，不能返回空白 null",
    );
    nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-inflight").props.onPress(stopProp);
    nodes = collectNodes(renderer.render(renderer.jsx(BoardPanel, props)));
    assert.equal(archiveCalls.length, 1);
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-inflight")?.props?.disabled,
      true,
    );

    // 切回当前工作区（GlobalInboxPanel 卸载）
    nodes.find((n) => n.props?.testID === "matter-board-scope-workspace").props.onPress();
    nodes = collectNodes(renderer.render(renderer.jsx(BoardPanel, props)));
    assert.equal(nodes.find((n) => n.props?.testID === "matter-board-global-inbox"), undefined);

    // RPC 仍在途时切回全局待处理（新实例挂载）-> 按钮保持禁用且再次点击不触发二次 RPC
    nodes.find((n) => n.props?.testID === "matter-board-scope-inbox").props.onPress();
    nodes = collectNodes(renderer.render(renderer.jsx(BoardPanel, props)));
    const remountedArchiveBtn = nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-inflight");
    assert.equal(remountedArchiveBtn?.props?.disabled, true, "跨 Tab 切回后防重锁仍应保持按钮禁用");
    remountedArchiveBtn.props.onPress(stopProp);
    assert.equal(archiveCalls.length, 1, "跨 Tab 切回后再次点击绝不可二次触发 RPC");

    // 在途 RPC 完成 -> 旧卸载实例不弹过期 toast，finally 必然释放模块级锁并解锁存活实例
    pendingArchiveResolvers.shift()({ workspaceId: "ws-other", matters: [] });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(toasts.length, 0, "已卸载发起实例不得在卸载后触发过期 toast");
    nodes = collectNodes(renderer.render(renderer.jsx(BoardPanel, props)));
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-archive-rev-inflight")?.props?.disabled,
      false,
      "在途 RPC 完成后应释放模块级锁并恢复新实例按钮可用",
    );
  } finally {
    inboxPanelExports.resetGlobalInboxPanelLocksForTests();
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

test("Scenario 6d: pill.tsx 冷启动挂载即记录 surface hostId，且 fallbackMergeTimedEvidence 按 agentId 去重与域层一致", () => {
  const renderer = createMiniRenderer();
  const recordedHosts = [];
  const pillCode = transpileClientModule("matter/pill.tsx");
  const pillExports = {};
  new Function("exports", "require", pillCode)(pillExports, (id) => {
    const map = {
      react: renderer.react,
      "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
      "@getpaseo/plugin/client": {
        useAgent: () => ({ hidden: false }),
        useAgents: () => [],
        useTranslation: () => ({ t: (k) => k }),
      },
      "../../shared/matter-contracts": matterContracts,
      "../../shared/matter-state": matterState,
      "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false, isNativeSubagent: () => false },
      "../icons": { companionIcons: { kanban: "kanban" } },
      "../pill-harmony": { acquireHideNativeSubagentPillOnWeb: () => () => {} },
      "../settings": {
        useCompanionPreferences: () => ({ enableMatterBoard: true }),
        areCompanionPreferencesReady: () => true,
      },
      "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ runningEffect: "subtle" }) },
      "../status/model": { classifyAgentLiveStatus: () => "idle" },
      "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
      "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, driver: null }) },
      "./global-inbox-store": { recordSurfaceHostId: (hostId) => recordedHosts.push(hostId) },
      "./messages": { matterMessages },
      "./model": matterModel,
      "./open-agent": { attachLegacyCompanionTabHealer: () => () => {}, healLegacyCompanionTabs: () => {} },
    };
    return map[id] ?? {};
  });

  const Pill = pillExports.createMatterBoardComposerPill({
    workspaceLayout: () => ({ open() {}, explorer: { show() {} } }),
  });
  try {
    renderer.render(
      renderer.jsx(Pill, {
        agentId: "root-1",
        workspaceId: "ws-1",
        host: { id: "h-cold-pill" },
        theme: lightTheme,
        layout: { platform: "web", compact: false },
      }),
    );
    assert.deepEqual(recordedHosts, ["h-cold-pill"], "pill.tsx 挂载时应尽早调用 recordSurfaceHostId");
  } finally {
    renderer.unmount();
  }

  // fallbackMergeTimedEvidence: same non-empty agentId in same batch failing then passing -> passed
  const boardCode = transpileClientModule("matter/board-panel.tsx", "summarizeBoardCardEvidence");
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
      "@getpaseo/plugin/client": {},
      "@getpaseo/plugin/client/ui": {},
      "../../shared/matter-contracts": matterContracts,
      "../../shared/matter-domain": matterDomain,
      "../../shared/matter-state": matterState,
      "../icons": { companionIcons: {} },
      "../settings": {},
      "../status/comet-border": {},
      "../status/display-prefs": {},
      "../ui-kit": {},
      "./board-store": {},
      "./done-filter": doneFilter,
      "./execution-panel-elements": { agentRowHeight: 30 },
      "./execution-panel-model": executionModel,
      "./execution-timeline": {},
      "./generated-message": generatedMessage,
      "./global-inbox-panel": {},
      "./global-inbox-store": {},
      "./messages": { matterMessages },
      "./model": matterModel,
      "./open-agent": {},
      "./permission-rpc": permissionRpc,
      "./shared-clock": {},
      "./sort-order": sortOrder,
    };
    return map[id] ?? {};
  });

  const sameAgentRetry = boardExports.summarizeBoardCardEvidence({
    results: [
      {
        agentId: "worker-1",
        batchId: "batch-retry",
        finishedAt: "2026-12-29T08:00:00.000Z",
        evidence: {
          changedFiles: ["a.ts"],
          commands: ["npm test"],
          testSummary: "1 failed",
          verificationStatus: "failed",
        },
      },
      {
        agentId: "worker-1",
        batchId: "batch-retry",
        finishedAt: "2026-12-29T08:02:00.000Z",
        evidence: {
          changedFiles: ["a.ts"],
          commands: ["npm test"],
          testSummary: "all passed",
          verificationStatus: "passed",
        },
      },
    ],
  });
  assert.equal(sameAgentRetry.verificationStatus, "passed");
  assert.equal(sameAgentRetry.testSummary, "all passed");

  const diffAgentsSameBatch = boardExports.summarizeBoardCardEvidence({
    results: [
      {
        agentId: "worker-a",
        batchId: "batch-concurrent",
        finishedAt: "2026-12-29T08:00:00.000Z",
        evidence: {
          changedFiles: ["a.ts"],
          commands: ["npm test"],
          testSummary: "a failed",
          verificationStatus: "failed",
        },
      },
      {
        agentId: "worker-b",
        batchId: "batch-concurrent",
        finishedAt: "2026-12-29T08:02:00.000Z",
        evidence: {
          changedFiles: ["b.ts"],
          commands: ["npm test"],
          testSummary: "b passed",
          verificationStatus: "passed",
        },
      },
    ],
  });
  assert.equal(diffAgentsSameBatch.verificationStatus, "failed");
  assert.equal(diffAgentsSameBatch.testSummary, "a failed");
});

test("Scenario 7 (P1): completion-card summarizeDeliverableEvidence 尊重服务端收敛后的 data.evidence，无顶层 evidence 时按 finishedAt 时序收敛", () => {
  const renderer = createMiniRenderer();
  const compCode = transpileClientModule("matter/completion-card.tsx", "summarizeDeliverableEvidence");
  const compExports = {};
  new Function("exports", "require", compCode)(compExports, (id) => {
    const map = {
      react: renderer.react,
      "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
      "react-native": {
        Pressable: "Pressable",
        StyleSheet: { create: (v) => v, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": {},
      "@getpaseo/plugin/client/ui": {},
      "../../shared/matter-contracts": matterContracts,
      "../../shared/matter-domain": matterDomain,
      "../../shared/matter-summary": matterSummary,
      "../../shared/matter-timing": matterTiming,
      "../icons": { companionIcons: {} },
      "../settings": {},
      "../status/comet-border": { isDarkTheme: () => false },
      "./board-store": {},
      "./execution-panel-elements": {},
      "./execution-panel-model": executionModel,
      "./generated-message": generatedMessage,
      "./messages": { matterMessages },
      "./model": matterModel,
      "./open-agent": {},
    };
    return map[id] ?? {};
  });

  const wave1Entry = {
    agentId: "worker-w1",
    workspaceId: "ws-main",
    title: "Wave 1",
    provider: "codex",
    model: null,
    outcome: "failed",
    headline: "Wave 1 failed",
    excerpt: "Wave 1 failed",
    finishedAt: "2026-12-29T08:00:00.000Z",
    evidence: {
      changedFiles: ["server/a.ts", "server/shared.ts"],
      commands: ["npm test"],
      testSummary: "Wave 1: 1 failed",
      verificationStatus: "failed",
    },
  };
  const wave2Entry = {
    agentId: "worker-w2",
    workspaceId: "ws-main",
    title: "Wave 2",
    provider: "codex",
    model: null,
    outcome: "completed",
    headline: "Wave 2 passed",
    excerpt: "Wave 2 passed",
    finishedAt: "2026-12-29T08:02:00.000Z",
    evidence: {
      changedFiles: ["server/shared.ts", "client/b.tsx"],
      commands: ["npm test"],
      testSummary: "Wave 2: 12/12 passed",
      verificationStatus: "passed",
    },
  };

  // Case 1: Authoritative top-level data.evidence ("passed") must NOT be overwritten by entries[0] ("failed"),
  // while changedFiles are merged & deduplicated across data.evidence and entries.
  const withTopEvidence = compExports.summarizeDeliverableEvidence({
    evidence: {
      changedFiles: ["server/top.ts", "server/shared.ts"],
      commands: ["npm test"],
      testSummary: "Wave 2: 12/12 passed",
      verificationStatus: "passed",
    },
    entries: [wave1Entry, wave2Entry],
  });
  assert.deepEqual(withTopEvidence, {
    verificationStatus: "passed",
    changedFiles: ["server/top.ts", "server/shared.ts", "server/a.ts", "client/b.tsx"],
    changedFileCount: 4,
    testSummary: "Wave 2: 12/12 passed",
    returnedCount: 0,
  });

  // Case 2: Without top-level data.evidence, falls back to mergeTimedDeliverableEvidence by finishedAt
  const withoutTopEvidence = compExports.summarizeDeliverableEvidence({
    entries: [wave1Entry, wave2Entry],
  });
  assert.deepEqual(withoutTopEvidence, {
    verificationStatus: "passed",
    changedFiles: ["server/a.ts", "server/shared.ts", "client/b.tsx"],
    changedFileCount: 3,
    testSummary: "Wave 2: 12/12 passed",
    returnedCount: 0,
  });

  // Case 3: Concurrent entries with identical finishedAt keep single-veto "failed"
  const concurrentEntries = compExports.summarizeDeliverableEvidence({
    entries: [
      wave1Entry,
      { ...wave2Entry, finishedAt: wave1Entry.finishedAt },
    ],
  });
  assert.equal(concurrentEntries.verificationStatus, "failed");
  assert.equal(concurrentEntries.testSummary, "Wave 1: 1 failed");
});
