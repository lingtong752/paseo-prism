import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { createCollectionQuery } from "../node_modules/@getpaseo/plugin/dist/client/query.js";
import * as matterContracts from "../shared/matter-contracts.ts";
import * as matterModel from "../client/matter/model.ts";
import * as statusModel from "../client/status/model.ts";
import { statusMessages } from "../client/status/messages.ts";
import { matterMessages } from "../client/matter/messages.ts";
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

function transpileClientModule(relPath) {
  const source = readFileSync(new URL("../client/" + relPath, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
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

  function getInstance(pathKey) {
    let inst = instances.get(pathKey);
    if (!inst) {
      inst = { uid: nextInstanceUid++, slots: [], cursor: 0, visited: false };
      instances.set(pathKey, inst);
    }
    return inst;
  }

  const react = {
    memo(component) {
      return Object.assign((props) => component(props), {
        $$memo: true,
        displayName: component.name || "Memo",
      });
    },
    useId() {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.slots)) inst.slots[idx] = `r${inst.uid}-id-${idx}`;
      return inst.slots[idx];
    },
    useState(initial) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.slots)) {
        inst.slots[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        inst.slots[idx] = typeof next === "function" ? next(inst.slots[idx]) : next;
      };
      return [inst.slots[idx], setState];
    },
    useReducer(reducer, initial) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.slots)) inst.slots[idx] = initial;
      const dispatch = (action) => {
        inst.slots[idx] = reducer(inst.slots[idx], action);
      };
      return [inst.slots[idx], dispatch];
    },
    useRef(initial) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.slots)) inst.slots[idx] = { current: initial };
      return inst.slots[idx];
    },
    useMemo(factory, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.slots[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        inst.slots[idx] = { deps, value: factory() };
      }
      return inst.slots[idx].value;
    },
    useCallback(fn, deps) {
      return react.useMemo(() => fn, deps);
    },
    useEffect(effect, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.slots[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        pendingEffects.push({ inst, idx, effect, deps });
      }
    },
  };

  const Fragment = Symbol("Fragment");
  function jsx(type, props, key) {
    return { type, props: props ?? {}, key: key ?? null };
  }

  function expand(node, pathPrefix) {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => expand(child, `${pathPrefix}[${idx}]`));
    }
    if (typeof node === "object" && node.type === Fragment) {
      return expand(node.props.children, `${pathPrefix}:frag`);
    }
    if (typeof node === "object" && typeof node.type === "function") {
      const name = node.type.displayName || node.type.name || "Anon";
      const pathKey = `${pathPrefix}/${name}:${node.key ?? ""}`;
      const inst = getInstance(pathKey);
      inst.visited = true;
      inst.cursor = 0;
      const prevActive = activeInstance;
      activeInstance = inst;
      let rendered;
      try {
        rendered = node.type(node.props);
      } finally {
        activeInstance = prevActive;
      }
      const expandedChildren = expand(rendered, pathKey);
      return { type: name, props: node.props, rendered: expandedChildren };
    }
    if (typeof node === "object" && node.props) {
      const nextProps = { ...node.props };
      if ("children" in nextProps) {
        nextProps.children = expand(nextProps.children, `${pathPrefix}/${String(node.type)}:${node.key ?? ""}`);
      }
      return { type: node.type, props: nextProps };
    }
    return node;
  }

  function flushEffects() {
    for (const [key, inst] of [...instances.entries()]) {
      if (!inst.visited) {
        for (const slot of inst.slots) {
          if (slot && typeof slot.cleanup === "function") slot.cleanup();
        }
        instances.delete(key);
      }
    }
    for (const item of pendingEffects.splice(0)) {
      const prev = item.inst.slots[item.idx];
      if (prev && typeof prev.cleanup === "function") prev.cleanup();
      const cleanup = item.effect();
      item.inst.slots[item.idx] = {
        deps: item.deps,
        cleanup: typeof cleanup === "function" ? cleanup : undefined,
      };
    }
  }

  function render(element) {
    for (const inst of instances.values()) inst.visited = false;
    const tree = expand(element, "root");
    flushEffects();
    return tree;
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const slot of inst.slots) {
        if (slot && typeof slot.cleanup === "function") slot.cleanup();
      }
    }
    instances.clear();
    pendingEffects.length = 0;
  }

  return { react, jsx, Fragment, render, unmount };
}

function collectNodes(node) {
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap(collectNodes);
  if (typeof node !== "object") return [];
  const out = [node];
  if ("rendered" in node) out.push(...collectNodes(node.rendered));
  if (node.props && "children" in node.props) out.push(...collectNodes(node.props.children));
  return out;
}

function extractText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (typeof node === "object") {
    if ("rendered" in node) return extractText(node.rendered);
    if (node.props && "children" in node.props) return extractText(node.props.children);
  }
  return "";
}

function withStatusTranslations(locale, check) {
  const i18n = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
  try {
    check((key, values) => i18n.t(statusMessages, key, values));
  } finally {
    i18n.dispose();
  }
}

function loadGlobalInboxStore(renderer, clientOverrides = {}, contractOverrides = matterContracts) {
  const code = transpileClientModule("matter/global-inbox-store.tsx");
  const modules = {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "@getpaseo/plugin/client": clientOverrides,
    "../../shared/matter-contracts": contractOverrides,
  };
  const exports = {};
  new Function("exports", "require", code)(exports, (id) => modules[id] ?? {});
  return exports;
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
    updatedAt: "2026-12-26T08:00:00.000Z",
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
    permissionLabel: kind === "approval" ? "Bash" : null,
    updatedAt: "2026-12-26T08:05:00.000Z",
    ...overrides,
  };
}

test("statusMessages en 与 zh-CN 键名及 {{...}} 插值 100% 双向一致", () => {
  function flatten(obj, prefix = "", out = {}) {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string") out[key] = v;
      else if (v && typeof v === "object") flatten(v, key, out);
    }
    return out;
  }
  const en = flatten(statusMessages.resources.en);
  const zh = flatten(statusMessages.resources["zh-CN"]);
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), "en 与 zh-CN 键名必须完全双向一致");
  const placeholders = (text) => (text.match(/\{\{[^}]+\}\}/g) ?? []).sort();
  for (const key of Object.keys(en)) {
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), `插值参数不匹配: ${key}`);
  }
});

test("summarizeGlobalWorkspaceSignal、sortStatusGroupsBySeverity 与 formatWorkspaceStatusBadge 优先级及双语兼容", () => {
  const renderer = createMiniRenderer();
  const store = loadGlobalInboxStore(renderer);
  assert.equal(store.summarizeGlobalWorkspaceSignal(null), null);
  assert.equal(store.summarizeGlobalWorkspaceSignal(undefined), null);

  assert.equal(store.summarizeGlobalWorkspaceSignal(makeSignal("w0")).priority, "idle");
  assert.equal(store.summarizeGlobalWorkspaceSignal(makeSignal("w1", { unreadCount: 1 })).priority, "unread");
  assert.equal(store.summarizeGlobalWorkspaceSignal(makeSignal("w2", { reviewCount: 2 })).priority, "unread");
  assert.equal(store.summarizeGlobalWorkspaceSignal(makeSignal("w3", { workingCount: 1, reviewCount: 2 })).priority, "running");
  assert.equal(store.summarizeGlobalWorkspaceSignal(makeSignal("w4", { errorCount: 1, workingCount: 2 })).priority, "error");
  assert.equal(store.summarizeGlobalWorkspaceSignal(makeSignal("w5", { decisionCount: 1, errorCount: 2 })).priority, "permission");
  assert.equal(store.summarizeGlobalWorkspaceSignal(makeSignal("w6", { approvalCount: 1, decisionCount: 1, errorCount: 1 })).priority, "permission");

  const sorted = statusModel.sortStatusGroupsBySeverity([
    { key: "idle", label: "Idle" },
    { key: "unread", label: "Unread" },
    { key: "running", label: "Running" },
    { key: "error", label: "Error" },
    { key: "permission", label: "Permission" },
  ]);
  assert.deepEqual(
    sorted.map((g) => g.key),
    ["permission", "error", "running", "unread", "idle"],
  );

  for (const locale of ["zh-CN", "en"]) {
    withStatusTranslations(locale, (t) => {
      const base = { asidePermission: 0, asideError: 0, asideRunning: 0, asideUnread: 0 };
      assert.equal(statusModel.formatWorkspaceStatusBadge(base, t), null);

      assert.equal(
        statusModel.formatWorkspaceStatusBadge({ ...base, asideRunning: 1 }, t)?.label,
        locale === "en" ? "Side chat running" : "旁聊运行中",
      );
      const approval = statusModel.formatWorkspaceStatusBadge({ ...base, matterApproval: 1, matterError: 2 }, t);
      assert.equal(approval?.tone, "warning");
      assert.equal(approval?.label, locale === "en" ? "Approval needed" : "待审批");

      const combinedApproval = statusModel.formatWorkspaceStatusBadge({ ...base, asidePermission: 1, matterApproval: 2 }, t);
      assert.equal(combinedApproval?.tone, "warning");
      assert.equal(combinedApproval?.label, locale === "en" ? "3 approvals" : "3 待审批");

      const decision = statusModel.formatWorkspaceStatusBadge({ ...base, matterDecision: 2, matterError: 1 }, t);
      assert.equal(decision?.tone, "warning");
      assert.equal(decision?.label, locale === "en" ? "2 decisions" : "2 待拍板");

      const err = statusModel.formatWorkspaceStatusBadge({ ...base, matterError: 1, matterWorking: 3 }, t);
      assert.equal(err?.tone, "danger");
      assert.equal(err?.label, locale === "en" ? "Task failed" : "运行异常");

      const running = statusModel.formatWorkspaceStatusBadge({ ...base, matterWorking: 2 }, t);
      assert.equal(running?.tone, "info");
      assert.equal(running?.icon, "Subagent");
      assert.equal(running?.label, locale === "en" ? "2 running" : "2 运行中");

      const review = statusModel.formatWorkspaceStatusBadge({ ...base, matterReview: 1 }, t);
      assert.equal(review?.tone, "success");
      assert.equal(review?.icon, "CheckCircle");
      assert.equal(review?.label, locale === "en" ? "Ready for review" : "待验收");
    });
  }
  renderer.unmount();
});

test("GlobalInboxDriver 单订阅者所有权、所有权交接、首刷 RPC 兜底、revision 防回退与卸载释放", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const renderer = createMiniRenderer();
  let subscribeCalls = 0;
  let rpcCalls = 0;
  let lastOnEvent = null;
  let subStatus = "live";
  let rpcResponse = {
    updatedAt: "2026-12-26T08:10:00.000Z",
    revision: 2,
    workspaces: [makeSignal("ws-a", { workingCount: 1 })],
    items: [],
  };

  const store = loadGlobalInboxStore(renderer, {
    useRpc(contract) {
      assert.equal(contract, matterContracts.boardGlobalInboxRpc);
      return async () => {
        rpcCalls += 1;
        return rpcResponse;
      };
    },
    useSubscription(contract, _input, onEvent) {
      assert.equal(contract, matterContracts.boardGlobalInboxSubscribeContract);
      renderer.react.useEffect(() => {
        subscribeCalls += 1;
        lastOnEvent = onEvent;
        return () => {
          if (lastOnEvent === onEvent) lastOnEvent = null;
        };
      }, []);
      return { status: subStatus };
    },
  });

  let inboxSnapshot = null;
  let wsASignal = null;

  function Reader() {
    inboxSnapshot = store.useGlobalInbox("h1");
    wsASignal = store.useGlobalWorkspaceSignal("h1", "ws-a");
    return null;
  }

  function Harness({ showFirst = true, showSecond = true }) {
    return renderer.jsx(renderer.Fragment, {
      children: [
        showFirst ? renderer.jsx(store.GlobalInboxDriver, { hostId: "h1" }, "d1") : null,
        showSecond ? renderer.jsx(store.GlobalInboxDriver, { hostId: "h1" }, "d2") : null,
        renderer.jsx(Reader, {}, "reader"),
      ],
    });
  }

  try {
    renderer.render(renderer.jsx(Harness, { showFirst: true, showSecond: true }));
    renderer.render(renderer.jsx(Harness, { showFirst: true, showSecond: true }));
    renderer.render(renderer.jsx(Harness, { showFirst: true, showSecond: true }));
    assert.equal(subscribeCalls, 1, "同主机双 Driver 必须共享单条订阅");
    assert.equal(inboxSnapshot.connected, true);

    t.mock.timers.tick(501);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(rpcCalls, 1, "首刷超时应触发 1 次 boardGlobalInboxRpc 兜底");
    renderer.render(renderer.jsx(Harness, { showFirst: true, showSecond: true }));
    assert.equal(inboxSnapshot.snapshot.revision, 2);
    assert.equal(wsASignal?.workingCount, 1);

    lastOnEvent({
      updatedAt: "2026-12-26T08:11:00.000Z",
      revision: 1,
      workspaces: [makeSignal("ws-a", { errorCount: 9 })],
      items: [makeInboxItem("stale", "error", "ws-a")],
    });
    renderer.render(renderer.jsx(Harness, { showFirst: true, showSecond: true }));
    assert.equal(inboxSnapshot.snapshot.revision, 2, "更低 revision 不得回退快照");
    assert.equal(inboxSnapshot.items.length, 0);

    lastOnEvent({
      updatedAt: "2026-12-26T08:12:00.000Z",
      revision: 3,
      workspaces: [makeSignal("ws-a", { approvalCount: 1, attentionCount: 1 })],
      items: [makeInboxItem("app-1", "approval", "ws-a")],
    });
    renderer.render(renderer.jsx(Harness, { showFirst: true, showSecond: true }));
    assert.equal(inboxSnapshot.snapshot.revision, 3);
    assert.equal(wsASignal?.approvalCount, 1);
    assert.equal(inboxSnapshot.items.length, 1);

    renderer.render(renderer.jsx(Harness, { showFirst: false, showSecond: true }));
    renderer.render(renderer.jsx(Harness, { showFirst: false, showSecond: true }));
    assert.equal(subscribeCalls, 2, "原 owner 卸载后应由下一个挂载 Driver 接管订阅");
    assert.equal(inboxSnapshot.snapshot.revision, 3, "交接期间快照应保持不丢失");

    renderer.render(renderer.jsx(Harness, { showFirst: false, showSecond: false }));
    renderer.render(renderer.jsx(Harness, { showFirst: false, showSecond: false }));
    assert.equal(inboxSnapshot.connected, false);
    assert.equal(inboxSnapshot.items.length, 0);
    assert.equal(wsASignal, null);
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

test("GlobalInboxDriver 优雅降级：未 mock useSubscription / useRpc / contract 时返回零项空快照且不抛错", () => {
  const renderer = createMiniRenderer();
  const store = loadGlobalInboxStore(renderer, {}, {});
  let result = null;
  let wsSignal = "unset";
  function Probe() {
    result = store.useGlobalInbox("h1");
    wsSignal = store.useGlobalWorkspaceSignal("h1", "ws1");
    return renderer.jsx(store.GlobalInboxDriver, { hostId: "h1" });
  }
  try {
    assert.doesNotThrow(() => {
      renderer.render(renderer.jsx(Probe, {}));
      renderer.render(renderer.jsx(Probe, {}));
    });
    assert.equal(result.connected, false);
    assert.deepEqual(result.items, []);
    assert.equal(result.workspacesById.size, 0);
    assert.equal(result.snapshot.revision, 0);
    assert.equal(wsSignal, null);
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

test("sidebar-view 挂载在线主机 GlobalInboxDriver、消除未打开工作区盲区并按严重度稳定排序", () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const listenersByHost = new Map();
  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({ updatedAt: "2026-12-26T08:00:00Z", revision: 0, workspaces: [], items: [] }),
    useSubscription: (_contract, _input, onEvent) => {
      renderer.react.useEffect(() => {
        const hostKey = `sub-${listenersByHost.size}`;
        listenersByHost.set(hostKey, onEvent);
        return () => listenersByHost.delete(hostKey);
      }, []);
      return { status: "live" };
    },
  });

  const prefs = migrateSidebarDisplayPrefs({ groupMode: "status", sortMode: "activity" });
  const project = { hostId: "h1", id: "p1", key: "h1:p1" };
  const makeWs = (id, hostId, lastPromptAt) => ({
    ref: { kind: "workspace", hostId, id, key: `${hostId}:${id}` },
    id,
    hostId,
    name: `Repo ${id}`,
    title: `Repo ${id}`,
    project,
    projectDisplayName: "Proj",
    archivingAt: null,
    background: false,
    pinnedAt: null,
    createdAt: "2026-12-25T00:00:00Z",
    lastPromptAt,
    labels: [],
    indicator: "done",
    status: "done",
  });
  const workspaces = [
    makeWs("ws-idle", "h1", "2026-12-26T09:05:00Z"),
    makeWs("ws-review", "h1", "2026-12-26T09:04:00Z"),
    makeWs("ws-working", "h1", "2026-12-26T09:03:00Z"),
    makeWs("ws-error", "h1", "2026-12-26T09:02:00Z"),
    makeWs("ws-approval", "h1", "2026-12-26T09:01:00Z"),
  ];
  const wsById = new Map(workspaces.map((w) => [w.id, w]));

  let enableMatterBoard = true;
  const hosts = [
    { serverId: "h1", label: "Online Host", status: "online" },
    { serverId: "h-off", label: "Offline Host", status: "offline" },
  ];

  const code = transpileClientModule("status/sidebar-view.tsx");
  const modules = {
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
      useRpc: () => async () => ({ ok: true }),
      useTranslation: () => ({ t: (k, vars) => (vars?.count !== undefined ? `${k}:${vars.count}` : k) }),
      useAgents: () => [],
      useWorkspace: (ref, select) => {
        const w = wsById.get(ref.id);
        return w ? select(w) : null;
      },
      useProject: () => project,
      useProjects: () => [project],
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
    "../../shared/matter-contracts": matterContracts,
    "../companion/model": { sideChatSource: () => null },
    "../icons": { companionIcons: {} },
    "../ui-kit": { CompactButton: "CompactButton", headingStyle: () => ({}), captionStyle: () => ({}) },
    "../matter/board-store": {
      getCachedWorkspaceBoardSnapshot: () => null,
      useCachedWorkspaceBoardSnapshot: () => null,
    },
    "../matter/global-inbox-store": store,
    "../matter/model": matterModel,
    "../settings": { useCompanionPreferences: () => ({ enableCompanion: true, enableMatterBoard }) },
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
  const exports = {};
  new Function("exports", "require", code)(exports, (id) => modules[id] ?? {});
  const Sidebar = exports.createStatusFlowSidebarView(async () => {});

  const view = {
    theme: lightTheme,
    layout: { platform: "web", compact: false },
    active: { workspace: null, agent: null },
    navigation: { openWorkspace() {}, openAgent() {}, openProject() {} },
  };

  try {
    let tree = renderer.render(renderer.jsx(Sidebar, view));
    tree = renderer.render(renderer.jsx(Sidebar, view));
    assert.equal(listenersByHost.size, 1, "仅在线主机应挂载 GlobalInboxDriver");
    assert.equal(
      collectNodes(tree).some((n) => n.props?.testID === "status-sidebar-global-inbox"),
      false,
      "无待处理项时收件箱完全不渲染",
    );

    const emit = [...listenersByHost.values()][0];
    emit({
      updatedAt: "2026-12-26T09:10:00Z",
      revision: 1,
      workspaces: [
        makeSignal("ws-approval", { approvalCount: 1, attentionCount: 1 }),
        makeSignal("ws-error", { errorCount: 1, attentionCount: 1 }),
        makeSignal("ws-working", { workingCount: 2 }),
        makeSignal("ws-review", { reviewCount: 1 }),
      ],
      items: [],
    });

    tree = renderer.render(renderer.jsx(Sidebar, view));
    const allNodes = collectNodes(tree);
    const groupOrder = allNodes
      .filter((n) => n.type === "ProjectSectionHeader")
      .map((n) => n.props.groupKey);
    assert.deepEqual(
      groupOrder,
      ["permission", "error", "running", "unread", "idle"],
      "groupMode=status 必须按 permission > error > running > unread > idle 稳定排序",
    );

    const cards = allNodes.filter((n) => n.type === "SidebarWorkspaceCard");
    const workingCard = cards.find((c) => c.props.reference.id === "ws-working");
    const workingComet = collectNodes(workingCard).find((n) => n.type === "CometCardFrame");
    assert.equal(workingComet?.props.active, true);
    assert.equal(workingComet?.props.barColor, "bar:running");

    const approvalCard = cards.find((c) => c.props.reference.id === "ws-approval");
    const approvalComet = collectNodes(approvalCard).find((n) => n.type === "CometCardFrame");
    assert.equal(approvalComet?.props.barColor, "bar:permission");

    enableMatterBoard = false;
    tree = renderer.render(renderer.jsx(Sidebar, view));
    assert.equal(listenersByHost.size, 0, "关闭 enableMatterBoard 时必须卸载 GlobalInboxDriver");
    const afterDisableOrder = collectNodes(tree)
      .filter((n) => n.type === "ProjectSectionHeader")
      .map((n) => n.props.groupKey);
    assert.deepEqual(afterDisableOrder, ["idle"]);
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

test("左侧栏不再渲染 GlobalActionInbox；GlobalInboxPanel 承担全量跨仓待处理、审批允许/拒绝防重锁与 toast、拍板采纳、异常前往与导航", async () => {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const hostSubscribers = [];
  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({ updatedAt: "2026-12-26T08:00:00Z", revision: 0, workspaces: [], items: [] }),
    useSubscription: (_contract, _input, onEvent) => {
      renderer.react.useEffect(() => {
        hostSubscribers.push(onEvent);
        return () => {
          const idx = hostSubscribers.indexOf(onEvent);
          if (idx >= 0) hostSubscribers.splice(idx, 1);
        };
      }, []);
      return { status: "live" };
    },
  });

  const respondCalls = [];
  const sendCalls = [];
  const pendingRespondResolvers = [];
  const pendingSendResolvers = [];
  const openedAgents = [];
  const toasts = [];

  const prefs = migrateSidebarDisplayPrefs({ groupMode: "project" });
  const ws1 = {
    ref: { kind: "workspace", hostId: "h1", id: "ws1", key: JSON.stringify(["h1", "ws1"]) },
    id: "ws1",
    hostId: "h1",
    name: "paseo-prism",
    title: "Paseo Prism",
    project: null,
    projectDisplayName: null,
    archivingAt: null,
    background: false,
    pinnedAt: null,
    createdAt: "2026-12-25T00:00:00Z",
    lastPromptAt: "2026-12-26T09:00:00Z",
    labels: [],
    indicator: "done",
    status: "done",
  };

  const code = transpileClientModule("status/sidebar-view.tsx");
  const modules = {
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
      useHosts: () => [{ serverId: "h1", label: "Local", status: "online" }],
      usePaseo: () => ({}),
      useRpc: (contract) => {
        if (contract === matterContracts.boardRespondPermissionRpc) {
          return (input) => {
            respondCalls.push(input);
            return new Promise((resolve) => pendingRespondResolvers.push(resolve));
          };
        }
        if (contract === matterContracts.boardSendMessageRpc) {
          return (input) => {
            sendCalls.push(input);
            return new Promise((resolve) => pendingSendResolvers.push(resolve));
          };
        }
        return async () => ({});
      },
      useTranslation: () => ({
        t: (key, vars) => {
          const i18n = new PluginTranslationRuntime({ getLocale: () => "zh-CN", subscribe: () => () => {} });
          try {
            return i18n.t(statusMessages, key, vars);
          } finally {
            i18n.dispose();
          }
        },
      }),
      useAgents: () => [],
      useWorkspace: (ref, select) => (ref.id === "ws1" ? select(ws1) : null),
      useProject: () => null,
      useProjects: () => [],
      useWorkspaceLayout: () => null,
      useWorkspaces: (query) => queryProjector([ws1], query),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      Modal: Object.assign("Modal", { Content: "Modal.Content" }),
      ProjectIcon: "ProjectIcon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      copyText: async () => {},
      useToast: () => ({
        show: (msg, opts) => toasts.push({ level: opts?.variant ?? "info", msg }),
        error: (msg) => toasts.push({ level: "error", msg }),
      }),
    },
    "../../shared/matter-contracts": matterContracts,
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
      isDarkTheme: (th) => th.colors.surface0 === "#141416",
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
  const exports = {};
  new Function("exports", "require", code)(exports, (id) => modules[id] ?? {});
  const Sidebar = exports.createStatusFlowSidebarView(async () => {});

  const panelCode = transpileClientModule("matter/global-inbox-panel.tsx");
  const panelModules = {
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
        if (contract === matterContracts.boardRespondPermissionRpc) {
          return (input) => {
            respondCalls.push(input);
            return new Promise((resolve) => pendingRespondResolvers.push(resolve));
          };
        }
        if (contract === matterContracts.boardSendMessageRpc) {
          return (input) => {
            sendCalls.push(input);
            return new Promise((resolve) => pendingSendResolvers.push(resolve));
          };
        }
        return async () => ({});
      },
      useTranslation: () => ({
        t: (key, vars) => {
          const i18n = new PluginTranslationRuntime({ getLocale: () => "zh-CN", subscribe: () => () => {} });
          try {
            return i18n.t(matterMessages, key, vars);
          } finally {
            i18n.dispose();
          }
        },
      }),
      useWorkspace: (ref, select) => (ref.id === "ws1" ? select(ws1) : null),
      useWorkspaces: (query) => queryProjector([ws1], query),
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
    "../icons": { companionIcons: {} },
    "../status/comet-border": { isDarkTheme: (th) => th.colors.surface0 === "#141416" },
    "../ui-kit": { headingStyle: () => ({}), captionStyle: () => ({}) },
    "./global-inbox-store": store,
    "./messages": { matterMessages },
  };
  const panelExports = {};
  new Function("exports", "require", panelCode)(panelExports, (id) => panelModules[id] ?? {});
  const GlobalInboxPanel = panelExports.GlobalInboxPanel;

  const view = {
    theme: darkTheme,
    layout: { platform: "ios", compact: true },
    active: { workspace: null, agent: null },
    navigation: {
      openWorkspace() {},
      openAgent() {},
      openProject() {},
    },
  };

  function CombinedHostView() {
    const inbox = store.useMultiHostGlobalInbox(["h1"], { preferredHostId: "h1" });
    return renderer.jsx(renderer.Fragment, {
      children: [
        renderer.jsx(Sidebar, view, "sidebar"),
        renderer.jsx(
          GlobalInboxPanel,
          {
            entries: inbox.entries,
            titleMode: "title",
            theme: darkTheme,
            compact: true,
            onOpenAgent: (agentId, workspaceId) => openedAgents.push({ agentId, workspaceId }),
          },
          "panel",
        ),
      ],
    });
  }

  try {
    renderer.render(renderer.jsx(CombinedHostView, {}));
    renderer.render(renderer.jsx(CombinedHostView, {}));
    assert.equal(hostSubscribers.length, 1);

    hostSubscribers[0]({
      updatedAt: "2026-12-26T09:15:00Z",
      revision: 1,
      workspaces: [makeSignal("ws1", { approvalCount: 1, decisionCount: 2, errorCount: 2, attentionCount: 5 })],
      items: [
        makeInboxItem("app-1", "approval", "ws1", {
          matterTitle: "发布门禁",
          agentTitle: "L2 测试",
          summary: "运行 npm test",
          permissionId: "perm-1",
          permissionLabel: "Shell",
          updatedAt: "2026-12-26T09:15:00Z",
        }),
        makeInboxItem("dec-1", "decision", "ws1", {
          matterTitle: "缓存策略",
          agentTitle: "架构师",
          summary: "需确认缓存淘汰方式",
          recommendation: "采用 LRU 64 桶",
          updatedAt: "2026-12-26T09:14:00Z",
        }),
        makeInboxItem("dec-2", "decision", "ws1", {
          matterTitle: "文案确认",
          agentTitle: "文案",
          summary: "请选择标题",
          recommendation: null,
          updatedAt: "2026-12-26T09:13:00Z",
        }),
        makeInboxItem("err-1", "error", "ws1", {
          matterTitle: "构建失败",
          agentTitle: "构建器",
          summary: "TS2322 类型错误",
          updatedAt: "2026-12-26T09:12:00Z",
        }),
        makeInboxItem("err-2", "error", "ws1", {
          matterTitle: "第五条异常",
          agentTitle: "监控",
          summary: "超时 30s",
          updatedAt: "2026-12-26T09:11:00Z",
        }),
      ],
    });

    let tree = renderer.render(renderer.jsx(CombinedHostView, {}));
    let nodes = collectNodes(tree);
    assert.equal(
      nodes.find((n) => n.props?.testID === "status-sidebar-global-inbox"),
      undefined,
      "左侧栏不再渲染 GlobalActionInbox 卡片",
    );
    const inboxPanel = nodes.find((n) => n.props?.testID === "matter-board-global-inbox");
    assert.ok(inboxPanel, "GlobalInboxPanel 应渲染全量跨仓待处理视图");

    const rowNodes = nodes.filter((n) => String(n.props?.testID ?? "").startsWith("global-inbox-item-"));
    assert.equal(rowNodes.length, 5, "右侧全局待处理面板直接展示全部 5 条");
    assert.deepEqual(
      rowNodes.map((n) => n.props.testID),
      [
        "global-inbox-item-app-1",
        "global-inbox-item-err-1",
        "global-inbox-item-err-2",
        "global-inbox-item-dec-1",
        "global-inbox-item-dec-2",
      ],
      "严格按 approval > error > decision > review 排序",
    );

    const appRow = nodes.find((n) => n.props?.testID === "global-inbox-item-app-1");
    const appText = extractText(appRow);
    assert.match(appText, /Paseo Prism/);
    assert.match(appText, /发布门禁/);
    assert.match(appText, /Shell: 运行 npm test/);

    const allowBtn = nodes.find((n) => n.props?.testID === "global-inbox-allow-app-1");
    const denyBtn = nodes.find((n) => n.props?.testID === "global-inbox-deny-app-1");
    assert.ok(allowBtn && denyBtn);
    assert.ok(allowBtn.props.hitSlop && denyBtn.props.hitSlop);

    const stopProp = { stopPropagation() {} };
    allowBtn.props.onPress(stopProp);
    allowBtn.props.onPress(stopProp);
    assert.equal(respondCalls.length, 1, "防重点击锁必须拦截并发二次点击");
    assert.deepEqual(respondCalls[0], {
      workspaceId: "ws1",
      agentId: "agent-app-1",
      requestId: "perm-1",
      behavior: "allow",
      expectedLabel: "Shell",
    });
    pendingRespondResolvers.shift()({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(toasts.at(-1)?.level, "success");

    tree = renderer.render(renderer.jsx(CombinedHostView, {}));
    nodes = collectNodes(tree);
    nodes.find((n) => n.props?.testID === "global-inbox-deny-app-1").props.onPress(stopProp);
    assert.equal(respondCalls.length, 2);
    assert.equal(respondCalls[1].behavior, "deny");
    pendingRespondResolvers.shift()({ ok: false, issue: "stale" });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(toasts.at(-1)?.level, "info");

    const adoptBtn = nodes.find((n) => n.props?.testID === "global-inbox-adopt-dec-1");
    assert.ok(adoptBtn, "带 recommendation 的待拍板项应展示采纳按钮");
    assert.equal(
      nodes.find((n) => n.props?.testID === "global-inbox-adopt-dec-2"),
      undefined,
      "无 recommendation 的待拍板项不应展示采纳按钮",
    );
    adoptBtn.props.onPress(stopProp);
    adoptBtn.props.onPress(stopProp);
    assert.equal(sendCalls.length, 1, "采纳按钮同样具备防重点击锁");
    assert.equal(sendCalls[0].agentId, "agent-dec-1");
    assert.match(sendCalls[0].message, /采用 LRU 64 桶/);
    pendingSendResolvers.shift()({ ok: true, deliveryMode: "default", error: null });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(toasts.at(-1)?.level, "success");

    appRow.props.onPress();
    nodes.find((n) => n.props?.testID === "global-inbox-inspect-err-1").props.onPress(stopProp);
    assert.deepEqual(
      openedAgents,
      [
        { agentId: "agent-app-1", workspaceId: "ws1" },
        { agentId: "agent-err-1", workspaceId: "ws1" },
      ],
    );
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});

test("CompanionWorkspaceStatusBadge 融入全局事项信号且不破坏旁聊统计", () => {
  const renderer = createMiniRenderer();
  let pushEvent = null;
  let subscribeMounts = 0;
  const store = loadGlobalInboxStore(renderer, {
    useRpc: () => async () => ({ updatedAt: "2026-12-26T08:00:00Z", revision: 0, workspaces: [], items: [] }),
    useSubscription: (_contract, _input, onEvent) => {
      renderer.react.useEffect(() => {
        subscribeMounts += 1;
        pushEvent = onEvent;
        return () => { pushEvent = null; };
      }, []);
      return { status: "live" };
    },
  });

  let preferences = { enableCompanion: true, enableMatterBoard: true };
  let sideChatGroups = [];

  const code = transpileClientModule("status/workspace-badge.tsx");
  const modules = {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "@getpaseo/plugin/client": {
      useAgents: () => sideChatGroups,
      useTranslation: () => ({
        t: (key, vars) => {
          const i18n = new PluginTranslationRuntime({ getLocale: () => "zh-CN", subscribe: () => () => {} });
          try {
            return i18n.t(statusMessages, key, vars);
          } finally {
            i18n.dispose();
          }
        },
      }),
      useWorkspaceLayout: () => null,
    },
    "@getpaseo/plugin/client/ui": { WorkspaceRowBadge: "WorkspaceRowBadge" },
    "../companion/model": { sideChatSource: () => null },
    "../icons": {
      companionIcons: {
        sideChat: "icon:sideChat",
        subagent: "icon:subagent",
        checkCircle: "icon:checkCircle",
        xCircle: "icon:xCircle",
        alert: "icon:alert",
      },
    },
    "../matter/global-inbox-store": store,
    "../settings": { useCompanionPreferences: () => preferences },
    "./messages": { statusMessages },
    "./model": statusModel,
    "./unread-tracker": {
      explorerAgentId: () => null,
      isSideChatUnread: () => false,
      useSideChatObservations() {},
      useSideChatUnreadVersion: () => 0,
    },
  };
  const exports = {};
  new Function("exports", "require", code)(exports, (id) => modules[id] ?? {});
  const Badge = exports.CompanionWorkspaceStatusBadge;
  const props = { workspaceId: "ws-unopened", host: { id: "h1", label: "Local" }, theme: lightTheme, layout: { compact: false, platform: "web" } };

  try {
    let tree = renderer.render(renderer.jsx(Badge, props));
    tree = renderer.render(renderer.jsx(Badge, props));
    assert.equal(collectNodes(tree).find((n) => n.type === "WorkspaceRowBadge"), undefined);
    assert.ok(pushEvent, "原生侧栏徽章挂载 GlobalInboxDriver 启动每主机单例订阅");

    pushEvent({
      updatedAt: "2026-12-26T09:20:00Z",
      revision: 1,
      workspaces: [makeSignal("ws-unopened", { workingCount: 2 })],
      items: [],
    });
    tree = renderer.render(renderer.jsx(Badge, props));
    let badgeNode = collectNodes(tree).find((n) => n.type === "WorkspaceRowBadge");
    assert.equal(badgeNode?.props.tone, "info");
    assert.equal(badgeNode?.props.label, "2 运行中");
    assert.equal(badgeNode?.props.icon, "icon:subagent");
    assert.equal(subscribeMounts, 1, "徽章从空变为显示时不得卸载重建 GlobalInboxDriver");

    pushEvent({
      updatedAt: "2026-12-26T09:21:00Z",
      revision: 2,
      workspaces: [makeSignal("ws-unopened", { approvalCount: 1, workingCount: 2 })],
      items: [],
    });
    tree = renderer.render(renderer.jsx(Badge, props));
    badgeNode = collectNodes(tree).find((n) => n.type === "WorkspaceRowBadge");
    assert.equal(badgeNode?.props.tone, "warning");
    assert.equal(badgeNode?.props.label, "待审批");
    assert.equal(badgeNode?.props.icon, "icon:alert");

    preferences = { enableCompanion: false, enableMatterBoard: true };
    tree = renderer.render(renderer.jsx(Badge, props));
    badgeNode = collectNodes(tree).find((n) => n.type === "WorkspaceRowBadge");
    assert.equal(badgeNode?.props.label, "待审批");

    preferences = { enableCompanion: true, enableMatterBoard: false };
    sideChatGroups = [{ key: "aside_running", items: [{ hostId: "h1", id: "sc-1" }] }];
    tree = renderer.render(renderer.jsx(Badge, props));
    badgeNode = collectNodes(tree).find((n) => n.type === "WorkspaceRowBadge");
    assert.equal(badgeNode?.props.tone, "info");
    assert.equal(badgeNode?.props.label, "旁聊运行中");
    assert.equal(badgeNode?.props.icon, "icon:sideChat");
  } finally {
    store.resetGlobalInboxStoreForTests();
    renderer.unmount();
  }
});
