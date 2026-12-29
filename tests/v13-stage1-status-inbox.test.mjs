import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { createCollectionQuery } from "../node_modules/@getpaseo/plugin/dist/client/query.js";
import * as matterContracts from "../shared/matter-contracts.ts";
import * as matterModel from "../client/matter/model.ts";
import * as permissionRpc from "../client/matter/permission-rpc.ts";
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
      inst = { uid: nextInstanceUid++, slots: [], cursor: 0, visited: false, component: null, classInstance: null };
      instances.set(pathKey, inst);
    }
    return inst;
  }

  const react = {
    Component,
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
        const prev = inst.slots[idx];
        const value = typeof next === "function" ? next(prev) : next;
        if (!Object.is(prev, value)) {
          inst.slots[idx] = value;
          dirty = true;
        }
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
        deps.some((dep, index) => !Object.is(dep, prev.deps[index]));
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
        deps.some((dep, index) => !Object.is(dep, prev.deps[index]));
      if (changed) {
        pendingEffects.push({ inst, idx, effect, deps });
      }
    },
    useLayoutEffect(effect, deps) {
      react.useEffect(effect, deps);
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
    if (typeof node === "object" && typeof node.type === "function" && node.type.prototype?.isReactComponent) {
      const name = node.type.displayName || node.type.name || "ClassComponent";
      const pathKey = `${pathPrefix}/${name}:${node.key ?? ""}`;
      const inst = getInstance(pathKey);
      if (inst.component !== node.type || !inst.classInstance) {
        inst.component = node.type;
        inst.classInstance = new node.type(node.props);
      }
      inst.visited = true;
      inst.classInstance.props = node.props;
      const classInstance = inst.classInstance;
      const isBoundary =
        typeof node.type.getDerivedStateFromError === "function" ||
        typeof classInstance.componentDidCatch === "function";
      const renderChildren = () => expand(classInstance.render(), `${pathKey}/cls`);
      if (!isBoundary) {
        return { type: name, props: node.props, rendered: renderChildren() };
      }
      try {
        return { type: name, props: node.props, rendered: renderChildren() };
      } catch (error) {
        if (typeof node.type.getDerivedStateFromError === "function") {
          const nextState = node.type.getDerivedStateFromError(error);
          if (nextState != null) {
            classInstance.state = { ...(classInstance.state ?? {}), ...nextState };
          }
        }
        if (typeof classInstance.componentDidCatch === "function") {
          classInstance.componentDidCatch(error, { componentStack: pathKey });
        }
        return { type: name, props: node.props, rendered: renderChildren() };
      }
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
    let tree = null;
    let guard = 0;
    do {
      dirty = false;
      for (const inst of instances.values()) inst.visited = false;
      tree = expand(element, "root");
      flushEffects();
      guard += 1;
    } while (dirty && guard < 10);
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

function flattenStyle(styleProp) {
  const resolved = typeof styleProp === "function" ? styleProp({ pressed: false }) : styleProp;
  if (!resolved) return {};
  if (Array.isArray(resolved)) {
    return Object.assign({}, ...resolved.map((part) => flattenStyle(part)));
  }
  return typeof resolved === "object" ? resolved : {};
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
    updatedAt: "2026-12-28T08:05:00.000Z",
    ...overrides,
  };
}

function createGlobalInboxPanelHarness({
  locale = "zh-CN",
  theme = lightTheme,
  compact = false,
  entries = [],
  useRpcOverride = null,
} = {}) {
  const renderer = createMiniRenderer();
  const queryProjector = createCollectionQuery();
  const acceptCalls = [];
  const pendingAcceptResolvers = [];
  const openedAgents = [];
  const toasts = [];
  let currentEntries = entries;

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
    lastPromptAt: "2026-12-28T09:00:00Z",
    labels: [],
    indicator: "done",
    status: "done",
  };

  const defaultUseRpc = (contract) => {
    if (contract === matterContracts.boardAcceptDeliverableRpc) {
      return (input) => {
        acceptCalls.push(input);
        return new Promise((resolve, reject) => pendingAcceptResolvers.push({ resolve, reject }));
      };
    }
    return async () => ({ ok: true });
  };

  const storeCode = transpileClientModule("matter/global-inbox-store.tsx");
  const storeExports = {};
  new Function("exports", "require", storeCode)(storeExports, (id) => {
    if (id === "react") return renderer.react;
    if (id === "@getpaseo/plugin/client") {
      return { useRpc: () => async () => ({}), useSubscription: () => ({ status: "closed" }) };
    }
    if (id === "../../shared/matter-contracts") return matterContracts;
    return {};
  });

  const code = transpileClientModule("matter/global-inbox-panel.tsx");
  const modules = {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "react-native": {
      Pressable: "Pressable",
      StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useRpc: useRpcOverride ?? defaultUseRpc,
      useTranslation: () => ({
        t: (key, vars) => {
          const i18n = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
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
    "../icons": {
      companionIcons: {
        alert: "icon:alert",
        xCircle: "icon:xCircle",
        checkCircle: "icon:checkCircle",
        chevronDown: "icon:chevronDown",
        chevronRight: "icon:chevronRight",
        folder: "icon:folder",
        pin: "icon:pin",
      },
    },
    "../ui-kit": { headingStyle: () => ({}), captionStyle: () => ({}) },
    "../status/comet-border": {
      CometCardFrame: "CometCardFrame",
      isDarkTheme: (activeTheme) => activeTheme.colors.surface0 === "#141416",
    },
    "./global-inbox-store": storeExports,
    "./messages": { matterMessages },
    "./permission-rpc": permissionRpc,
  };
  const exports = {};
  new Function("exports", "require", code)(exports, (id) => modules[id] ?? {});
  const GlobalInboxPanel = exports.GlobalInboxPanel;

  return {
    renderer,
    render() {
      return renderer.render(
        renderer.jsx(GlobalInboxPanel, {
          entries: currentEntries,
          titleMode: "title",
          theme,
          compact,
          onOpenAgent: (agentId, workspaceId) => openedAgents.push({ id: agentId, workspaceId }),
        }),
      );
    },
    setEntries(nextEntries) {
      currentEntries = nextEntries;
    },
    acceptCalls,
    pendingAcceptResolvers,
    openedAgents,
    toasts,
    unmount: () => renderer.unmount(),
  };
}

test("statusMessages 中英文键名、{{...}} 插值 100% 对称，且复数规则回退英文时中文 count=1 正确", () => {
  function flatten(obj, prefix = "", out = {}) {
    for (const [key, value] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (typeof value === "string") out[fullKey] = value;
      else if (value && typeof value === "object") flatten(value, fullKey, out);
    }
    return out;
  }

  const en = flatten(statusMessages.resources.en);
  const zh = flatten(statusMessages.resources["zh-CN"]);
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());

  const placeholders = (text) => (text.match(/\{\{[^}]+\}\}/g) ?? []).sort();
  for (const key of Object.keys(en)) {
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), `插值不一致: ${key}`);
  }

  const OriginalPluralRules = Intl.PluralRules;
  Intl.PluralRules = function FallbackPluralRules(_locale, options) {
    return new OriginalPluralRules("en", options);
  };
  try {
    const zhRuntime = new PluginTranslationRuntime({ getLocale: () => "zh-CN", subscribe: () => () => {} });
    const enRuntime = new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} });
    try {
      assert.equal(zhRuntime.t(statusMessages, "inbox.changedFiles", { count: 1 }), "1 个文件");
      assert.equal(zhRuntime.t(statusMessages, "inbox.changedFiles", { count: 3 }), "3 个文件");
      assert.equal(enRuntime.t(statusMessages, "inbox.changedFiles", { count: 1 }), "1 file");
      assert.equal(enRuntime.t(statusMessages, "inbox.changedFiles", { count: 3 }), "3 files");
      assert.equal(zhRuntime.t(statusMessages, "inbox.kindReview"), "待验收");
      assert.equal(enRuntime.t(statusMessages, "inbox.kindReview"), "Ready to review");
    } finally {
      zhRuntime.dispose();
      enRuntime.dispose();
    }
  } finally {
    Intl.PluralRules = OriginalPluralRules;
  }
});

test("GlobalInboxPanel 渲染 review 条目：类型徽标、证据副行、与 approval/error/decision 混合展示及正向色系", () => {
  const mixedEntries = [
    {
      hostId: "h1",
      item: makeInboxItem("app-1", "approval", "ws1", {
        matterTitle: "发布审批",
        summary: "执行脚本",
      }),
    },
    {
      hostId: "h1",
      item: makeInboxItem("dec-1", "decision", "ws1", {
        matterTitle: "接口设计",
        summary: "选择分页方案",
        recommendation: "游标分页",
      }),
    },
    {
      hostId: "h1",
      item: makeInboxItem("err-1", "error", "ws1", {
        matterTitle: "单测报错",
        summary: "AssertionError",
      }),
    },
    {
      hostId: "h1",
      item: makeInboxItem("rev-1", "review", "ws1", {
        matterTitle: "侧栏收件箱验收",
        agentTitle: "L2-3",
        summary: "已完成 review 条目展示与一键验收",
        verificationStatus: "passed",
        changedFileCount: 3,
        testSummary: "12/12 passed",
      }),
    },
    {
      hostId: "h1",
      item: makeInboxItem("rev-2", "review", "ws1", {
        matterTitle: "失败证据样例",
        summary: "部分回归失败",
        verificationStatus: "failed",
        changedFileCount: 2,
      }),
    },
    {
      hostId: "h1",
      item: makeInboxItem("rev-3", "review", "ws1", {
        matterTitle: "无证据样例",
        summary: "文档已更新",
      }),
    },
  ];

  const harness = createGlobalInboxPanelHarness({ locale: "zh-CN", theme: darkTheme, entries: mixedEntries });
  try {
    let tree = harness.render();
    let nodes = collectNodes(tree);
    assert.equal(
      nodes.filter((node) => String(node.props?.testID ?? "").startsWith("global-inbox-item-")).length,
      6,
      "右侧面板直接完整展示全部 6 条跨仓待处理项",
    );

    assert.equal(extractText(nodes.find((node) => node.props?.testID === "global-inbox-kind-app-1")), "待审批");
    assert.equal(extractText(nodes.find((node) => node.props?.testID === "global-inbox-kind-dec-1")), "待拍板");
    assert.equal(extractText(nodes.find((node) => node.props?.testID === "global-inbox-kind-err-1")), "异常");
    assert.equal(extractText(nodes.find((node) => node.props?.testID === "global-inbox-kind-rev-1")), "待验收");

    const badgeColor = (itemId) => {
      const badge = nodes.find((node) => node.props?.testID === `global-inbox-kind-${itemId}`);
      const label = collectNodes(badge).find((node) => node.type === "Text");
      return flattenStyle(label?.props?.style).color;
    };
    assert.equal(badgeColor("app-1"), darkTheme.colors.statusWarning);
    assert.equal(badgeColor("dec-1"), darkTheme.colors.accent);
    assert.equal(badgeColor("err-1"), darkTheme.colors.statusDanger);
    assert.equal(badgeColor("rev-1"), darkTheme.colors.statusSuccess);

    const rev1Evidence = nodes.find((node) => node.props?.testID === "global-inbox-evidence-rev-1");
    assert.equal(extractText(rev1Evidence), "已验证 · 3 个文件 · 12/12 passed");
    assert.equal(flattenStyle(rev1Evidence.props.style).color, darkTheme.colors.statusSuccess);

    const rev2Evidence = nodes.find((node) => node.props?.testID === "global-inbox-evidence-rev-2");
    assert.equal(extractText(rev2Evidence), "验证失败 · 2 个文件");
    assert.equal(flattenStyle(rev2Evidence.props.style).color, darkTheme.colors.statusDanger);

    assert.equal(
      nodes.find((node) => node.props?.testID === "global-inbox-evidence-rev-3"),
      undefined,
      "无证据字段时应干净省略证据副行",
    );

    harness.setEntries([]);
    tree = harness.render();
    nodes = collectNodes(tree);
    const emptyCard = nodes.find((node) => node.props?.testID === "matter-board-global-inbox-empty");
    assert.ok(emptyCard, "无待处理项时展示空态卡片");
    const emptyIcon = collectNodes(emptyCard).find((node) => node.type === "Icon");
    assert.equal(emptyIcon?.props?.icon, "icon:checkCircle");
    assert.equal(emptyIcon?.props?.color, darkTheme.colors.statusSuccess);
  } finally {
    harness.unmount();
  }

  const enHarness = createGlobalInboxPanelHarness({
    locale: "en",
    theme: lightTheme,
    entries: [
      {
        hostId: "h1",
        item: makeInboxItem("rev-en", "review", "ws1", {
          summary: "Ready",
          verificationStatus: "unverified",
          changedFileCount: 1,
          testSummary: "lint ok",
        }),
      },
    ],
  });
  try {
    const nodes = collectNodes(enHarness.render());
    assert.equal(extractText(nodes.find((node) => node.props?.testID === "global-inbox-kind-rev-en")), "Ready to review");
    assert.equal(
      extractText(nodes.find((node) => node.props?.testID === "global-inbox-evidence-rev-en")),
      "Unverified · 1 file · lint ok",
    );
    assert.equal(extractText(nodes.find((node) => node.props?.testID === "global-inbox-accept-rev-en")), "Accept");
    assert.equal(extractText(nodes.find((node) => node.props?.testID === "global-inbox-inspect-rev-en")), "Inspect");
  } finally {
    enHarness.unmount();
  }
});

test("点击验收通过调用 boardAcceptDeliverableRpc、防连点锁及成功/stale/actionFailed/异常提示", async () => {
  const stopProp = { stopPropagation() {} };
  const harness = createGlobalInboxPanelHarness({
    locale: "zh-CN",
    theme: lightTheme,
    compact: true,
    entries: [
      {
        hostId: "h1",
        item: makeInboxItem("rev-ok", "review", "ws1", {
          matterId: "matter-100",
          agentId: "agent-100",
          resolutionToken: "token-abc",
          summary: "交付完成",
        }),
      },
      {
        hostId: "h1",
        item: makeInboxItem("rev-min", "review", "ws1", {
          matterId: null,
          agentId: "agent-200",
          resolutionToken: null,
          summary: "最小字段交付",
        }),
      },
    ],
  });

  try {
    let tree = harness.render();
    let nodes = collectNodes(tree);
    const acceptBtn = nodes.find((node) => node.props?.testID === "global-inbox-accept-rev-ok");
    assert.ok(acceptBtn);
    assert.equal(extractText(acceptBtn), "确认验收");
    assert.ok(acceptBtn.props.hitSlop);

    acceptBtn.props.onPress(stopProp);
    acceptBtn.props.onPress(stopProp);
    assert.equal(harness.acceptCalls.length, 1, "防连点锁必须拦截并发二次点击");
    assert.deepEqual(harness.acceptCalls[0], {
      workspaceId: "ws1",
      agentId: "agent-100",
      matterId: "matter-100",
      decision: "accepted",
      completeMatter: true,
      expectedResolutionToken: "token-abc",
    });

    tree = harness.render();
    nodes = collectNodes(tree);
    assert.equal(
      nodes.find((node) => node.props?.testID === "global-inbox-accept-rev-ok")?.props?.disabled,
      true,
      "请求进行中按钮应置灰禁用",
    );

    harness.pendingAcceptResolvers.shift().resolve({ workspaceId: "ws1", matters: [] });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(harness.toasts.at(-1), {
      level: "success",
      msg: "已验收通过并标记事项完结。",
    });

    tree = harness.render();
    nodes = collectNodes(tree);
    const unlockedBtn = nodes.find((node) => node.props?.testID === "global-inbox-accept-rev-ok");
    assert.equal(unlockedBtn?.props?.disabled, false);

    unlockedBtn.props.onPress(stopProp);
    assert.equal(harness.acceptCalls.length, 2);
    harness.pendingAcceptResolvers.shift().resolve({ issue: "stale" });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(harness.toasts.at(-1), {
      level: "info",
      msg: "事项状态已变更，请刷新后重试。",
    });

    tree = harness.render();
    nodes = collectNodes(tree);
    nodes.find((node) => node.props?.testID === "global-inbox-accept-rev-ok").props.onPress(stopProp);
    harness.pendingAcceptResolvers.shift().resolve({ issue: "actionFailed", error: "RPC rejected" });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(harness.toasts.at(-1), {
      level: "error",
      msg: "RPC rejected",
    });

    tree = harness.render();
    nodes = collectNodes(tree);
    nodes.find((node) => node.props?.testID === "global-inbox-accept-rev-min").props.onPress(stopProp);
    assert.deepEqual(harness.acceptCalls.at(-1), {
      workspaceId: "ws1",
      agentId: "agent-200",
      decision: "accepted",
      completeMatter: true,
    });
    harness.pendingAcceptResolvers.shift().reject(new Error("network down"));
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(harness.toasts.at(-1), {
      level: "error",
      msg: "验收处理失败，请重试。",
    });
  } finally {
    harness.unmount();
  }
});

test("isPeerWorkerGroup: true 与未注册 boardAcceptDeliverableRpc 均不渲染一键验收，前往查看与整行点击正常跳转", () => {
  const stopProp = { stopPropagation() {} };
  const peerHarness = createGlobalInboxPanelHarness({
    entries: [
      {
        hostId: "h1",
        item: makeInboxItem("rev-peer", "review", "ws1", {
          agentId: "agent-peer",
          isPeerWorkerGroup: true,
          verificationStatus: "passed",
          changedFileCount: 4,
        }),
      },
      {
        hostId: "h1",
        item: makeInboxItem("rev-single", "review", "ws1", {
          agentId: "agent-single",
          isPeerWorkerGroup: false,
        }),
      },
    ],
  });

  try {
    const nodes = collectNodes(peerHarness.render());
    assert.equal(
      nodes.find((node) => node.props?.testID === "global-inbox-accept-rev-peer"),
      undefined,
      "isPeerWorkerGroup: true 不得展示卡片级一键验收按钮",
    );
    assert.ok(
      nodes.find((node) => node.props?.testID === "global-inbox-accept-rev-single"),
      "普通 review 条目应展示一键验收按钮",
    );

    const peerInspectBtn = nodes.find((node) => node.props?.testID === "global-inbox-inspect-rev-peer");
    const singleRow = nodes.find((node) => node.props?.testID === "global-inbox-item-rev-single");
    assert.ok(peerInspectBtn && singleRow);

    peerInspectBtn.props.onPress(stopProp);
    singleRow.props.onPress();
    assert.deepEqual(
      peerHarness.openedAgents,
      [
        { id: "agent-peer", workspaceId: "ws1" },
        { id: "agent-single", workspaceId: "ws1" },
      ],
    );
  } finally {
    peerHarness.unmount();
  }

  const degradedHarness = createGlobalInboxPanelHarness({
    entries: [
      {
        hostId: "h1",
        item: makeInboxItem("rev-no-rpc", "review", "ws1", {
          agentId: "agent-no-rpc",
        }),
      },
    ],
    useRpcOverride: (contract) => {
      if (contract === matterContracts.boardAcceptDeliverableRpc) {
        throw new Error("RPC not registered");
      }
      return async () => ({ ok: true });
    },
  });

  try {
    let nodes = [];
    assert.doesNotThrow(() => {
      nodes = collectNodes(degradedHarness.render());
    });
    assert.equal(
      nodes.find((node) => node.props?.testID === "global-inbox-accept-rev-no-rpc"),
      undefined,
      "boardAcceptDeliverableRpc 未注册时应静默降级并隐藏一键验收按钮",
    );
    const inspectBtn = nodes.find((node) => node.props?.testID === "global-inbox-inspect-rev-no-rpc");
    assert.ok(inspectBtn);
    inspectBtn.props.onPress(stopProp);
    assert.deepEqual(
      degradedHarness.openedAgents,
      [{ id: "agent-no-rpc", workspaceId: "ws1" }],
    );
  } finally {
    degradedHarness.unmount();
  }
});
