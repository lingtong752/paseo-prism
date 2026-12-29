import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { listProviderOptions } from "../server/matter/provider-options.ts";
import * as matterSettings from "../shared/matter-settings.ts";
import * as matterContracts from "../shared/matter-contracts.ts";
import * as matterModel from "../client/matter/model.ts";
import * as statusModel from "../client/status/model.ts";
import {
  HOST_COMPAT_REGISTRY_SYMBOL,
  subscribeDomMutations,
} from "../client/host-compat/index.ts";
import {
  COMET_OFFSCREEN_ATTR,
  registerWebComet,
} from "../client/host-compat/overlay-host.ts";
import { migrateSidebarDisplayPrefs } from "../shared/sidebar-display-settings.ts";
import { createCollectionQuery } from "../node_modules/@getpaseo/plugin/dist/client/query.js";

const mockTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f5f5",
    surface2: "#e8e8e8",
    border: "#d4d4d8",
    foreground: "#111827",
    foregroundMuted: "#6b7280",
    accent: "#2563eb",
    statusDanger: "#dc2626",
    statusWarning: "#d97706",
    statusSuccess: "#16a34a",
  },
};

function transpileClientModule(relPath, extraExports = "") {
  const source = readFileSync(new URL("../client/" + relPath, import.meta.url), "utf8");
  const footer = extraExports ? `\nexport { ${extraExports} };` : "";
  const { outputText } = ts.transpileModule(source + footer, {
    fileName: relPath,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return outputText;
}

/**
 * Lightweight multi-instance React tree renderer for testing function components
 * with real per-instance hook slots, nested memo components, and effect cleanups.
 */
function createMiniRenderer() {
  const instances = new Map();
  let activeInstance = null;
  const pendingEffects = [];

  function getInstance(pathKey) {
    let inst = instances.get(pathKey);
    if (!inst) {
      inst = { slots: [], cursor: 0, visited: false };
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
      if (!(idx in inst.slots)) inst.slots[idx] = `id-${idx}`;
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
        pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = effect();
          inst.slots[idx] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
        });
      }
    },
    useLayoutEffect(effect, deps) {
      return react.useEffect(effect, deps);
    },
  };

  const Fragment = Symbol.for("react.fragment");
  const jsx = (type, props, key) => ({ type, props: props ?? {}, key: key ?? null });

  function expand(node, pathKey) {
    if (node === null || node === undefined || typeof node === "boolean") return null;
    if (typeof node === "string" || typeof node === "number") return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => {
        const childKey = child && typeof child === "object" && child.key != null ? `k:${child.key}` : `i:${idx}`;
        return expand(child, `${pathKey}/${childKey}`);
      });
    }
    if (node.type === Fragment) {
      return expand(node.props.children, `${pathKey}/frag`);
    }
    if (typeof node.type === "function") {
      const name = node.type.displayName || node.type.name || "Component";
      const keySeg = node.key != null ? `k:${node.key}` : name;
      const compPath = `${pathKey}/${keySeg}`;
      const inst = getInstance(compPath);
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
      const expandedChildren = expand(rendered, compPath);
      return { type: name, props: node.props, children: expandedChildren };
    }
    const expandedChildren = expand(node.props?.children, `${pathKey}/${String(node.type)}`);
    return { type: node.type, props: node.props ?? {}, children: expandedChildren };
  }

  function render(element) {
    for (const inst of instances.values()) inst.visited = false;
    const tree = expand(element, "root");
    for (const [key, inst] of instances.entries()) {
      if (!inst.visited) {
        for (const slot of inst.slots) {
          if (slot && typeof slot.cleanup === "function") slot.cleanup();
        }
        instances.delete(key);
      }
    }
    for (const run of pendingEffects.splice(0)) run();
    return tree;
  }

  function unmount() {
    pendingEffects.length = 0;
    for (const inst of instances.values()) {
      for (const slot of inst.slots) {
        if (slot && typeof slot.cleanup === "function") slot.cleanup();
      }
    }
    instances.clear();
  }

  return { react, jsx, Fragment, render, unmount };
}

function collectNodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  out.push(node);
  if (node.children !== undefined) collectNodes(node.children, out);
  else if (node.props?.children !== undefined) collectNodes(node.props.children, out);
  return out;
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object") {
    if (node.children !== undefined) return textOf(node.children);
    if (node.props?.children !== undefined) return textOf(node.props.children);
  }
  return "";
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

// ============================================================================
// Part 1: server/matter/provider-options.ts
// ============================================================================

test("provider-options: API 不可用与未选定 provider 时优雅返回并规范化排序", async () => {
  const noApi = await listProviderOptions({}, { provider: "  codex  " });
  assert.deepEqual(noApi, {
    providers: [],
    selectedProvider: "codex",
    models: [],
    modes: [],
    controls: [],
    effectiveOptions: {},
    error: "Paseo providers API 不可用",
  });

  let modelsCalled = 0;
  let modesCalled = 0;
  let controlsCalled = 0;
  const paseo = {
    providers: {
      async listAvailable() {
        return {
          providers: [
            { provider: "zeta", available: false, error: "  auth expired  " },
            { provider: "beta", available: true },
            { provider: "  ", available: true },
          ],
        };
      },
      async snapshot({ cwd }) {
        assert.equal(cwd, "/repo/work");
        return {
          entries: [
            { provider: "beta", label: "Beta CLI", enabled: true, status: "ready" },
            { provider: "alpha", label: "Alpha CLI", enabled: true, status: "ready" },
            { provider: "gamma", label: "Gamma CLI", enabled: false, status: "ready", error: "disabled" },
          ],
        };
      },
      async listModels() {
        modelsCalled += 1;
        return { models: [] };
      },
      async listModes() {
        modesCalled += 1;
        return { modes: [] };
      },
      async listControls() {
        controlsCalled += 1;
        return { controls: [] };
      },
    },
  };

  const res = await listProviderOptions(paseo, { cwd: " /repo/work ", provider: "   " });
  assert.equal(res.selectedProvider, null);
  assert.equal(res.error, null);
  assert.equal(modelsCalled, 0, "未选定 provider 时不应提前拉取所有模型");
  assert.equal(modesCalled, 0);
  assert.equal(controlsCalled, 0);
  assert.deepEqual(res.providers, [
    { provider: "alpha", label: "Alpha CLI", available: true, error: null },
    { provider: "beta", label: "Beta CLI", available: true, error: null },
    { provider: "gamma", label: "Gamma CLI", available: false, error: "disabled" },
    { provider: "zeta", label: "zeta", available: false, error: "auth expired" },
  ]);
});

test("provider-options: 动态发现 model/mode/thinking/controls 并执行参数与去重规范化", async () => {
  const captured = {};
  const paseo = {
    providers: {
      async listAvailable() {
        return { providers: [{ provider: "codex", available: true }] };
      },
      async snapshot() {
        return { entries: [{ provider: "codex", label: "Codex", enabled: true, status: "ready" }] };
      },
      async listModels(provider, opts) {
        captured.modelsCall = { provider, opts };
        return {
          models: [
            { id: "hidden-model", label: "Hidden", isSelectable: false },
            {
              id: "  gpt-5  ",
              label: "  GPT-5  ",
              description: " Primary ",
              isDefault: true,
              isSelectable: true,
              thinkingOptions: [
                { id: "low", label: "Low" },
                { id: "high", label: "High", isDefault: true, description: "Deep" },
                { id: "high", label: "Duplicate High" },
                { id: "   " },
              ],
            },
            {
              id: "gpt-5",
              label: "Duplicate Model",
            },
            {
              id: "gpt-5-mini",
              defaultThinkingOptionId: "  fast ",
              thinkingOptions: [{ id: "fast" }],
            },
          ],
        };
      },
      async listModes(provider, opts) {
        captured.modesCall = { provider, opts };
        return {
          modes: [
            { id: "  code  ", label: "Code", description: "Edit" },
            { id: "code", label: "Dup" },
            { id: "plan" },
          ],
        };
      },
      async listControls(draft) {
        captured.controlsDraft = draft;
        return {
          controls: [
            { type: "toggle", key: "  sandbox  ", label: "Sandbox", defaultValue: true, description: "Safe" },
            { type: "toggle", key: "sandbox", label: "Dup" },
            {
              type: "select",
              key: "tier",
              defaultValue: "  fast ",
              choices: [
                { value: "fast", label: "Fast" },
                { value: "fast", label: "Dup Fast" },
                { value: "deep", description: "Thorough" },
                { value: "" },
              ],
            },
            { type: "unsupported", key: "ignored" },
          ],
          options: {
            sandbox: true,
            tier: "fast",
            invalidNumber: 42,
            invalidObj: {},
          },
        };
      },
    },
  };

  const res = await listProviderOptions(paseo, {
    cwd: "/ws/demo",
    provider: " codex ",
    modeId: " code ",
    thinkingOptionId: " high ",
    features: { sandbox: true },
  });

  assert.equal(res.error, null);
  assert.equal(res.selectedProvider, "codex");
  assert.deepEqual(captured.modelsCall, { provider: "codex", opts: { cwd: "/ws/demo" } });
  assert.deepEqual(captured.modesCall, { provider: "codex", opts: { cwd: "/ws/demo" } });
  assert.deepEqual(captured.controlsDraft, {
    provider: "codex/gpt-5",
    cwd: "/ws/demo",
    modeId: "code",
    thinkingOptionId: "high",
    providerOptions: { sandbox: true },
  });

  assert.deepEqual(res.models, [
    {
      id: "gpt-5",
      label: "GPT-5",
      description: "Primary",
      isDefault: true,
      isSelectable: true,
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High", description: "Deep", isDefault: true },
      ],
      defaultThinkingOptionId: "high",
    },
    {
      id: "gpt-5-mini",
      label: "gpt-5-mini",
      thinkingOptions: [{ id: "fast", label: "fast" }],
      defaultThinkingOptionId: "fast",
    },
  ]);
  assert.deepEqual(res.modes, [
    { id: "code", label: "Code", description: "Edit" },
    { id: "plan", label: "plan" },
  ]);
  assert.deepEqual(res.controls, [
    { type: "toggle", key: "sandbox", label: "Sandbox", description: "Safe", defaultValue: true },
    {
      type: "select",
      key: "tier",
      label: "tier",
      defaultValue: "fast",
      choices: [
        { value: "fast", label: "Fast" },
        { value: "deep", label: "deep", description: "Thorough" },
      ],
    },
  ]);
  assert.deepEqual(res.effectiveOptions, { sandbox: true, tier: "fast" });

  // When provider already includes "/", formatProviderSpecForControls preserves it without double-slashing.
  await listProviderOptions(paseo, { cwd: "/ws/demo", provider: "codex/custom-spec", model: "ignored" });
  assert.equal(captured.controlsDraft.provider, "codex/custom-spec");
});

test("provider-options: listControls 失败或空结果时降级到 legacy listFeatures 并清除错误", async () => {
  let featuresDraft;
  const paseo = {
    providers: {
      async listAvailable() {
        return { providers: [{ provider: "claude", available: true }] };
      },
      async listModels() {
        return { models: [{ id: "sonnet-4", label: "Sonnet 4" }] };
      },
      async listModes() {
        return { modes: [] };
      },
      async listControls() {
        throw new Error("listControls unsupported on old daemon");
      },
      async listFeatures(draft) {
        featuresDraft = draft;
        return {
          features: [
            { type: "toggle", id: "web_search", label: "Web Search", value: true },
            {
              type: "select",
              key: "effort",
              label: "Effort",
              value: "medium",
              options: [
                { id: "low", label: "Low" },
                { value: "medium", label: "Medium", isDefault: true },
                { id: "medium", label: "Dup" },
              ],
            },
          ],
        };
      },
    },
  };

  const res = await listProviderOptions(paseo, {
    cwd: "/ws/legacy",
    provider: "claude",
    features: { web_search: false },
  });

  assert.equal(res.error, null, "legacy listFeatures 成功时应清掉 listControls 错误");
  assert.deepEqual(featuresDraft, {
    provider: "claude/sonnet-4",
    cwd: "/ws/legacy",
    featureValues: { web_search: false },
    providerOptions: { web_search: false },
  });
  assert.deepEqual(res.controls, [
    { type: "toggle", key: "web_search", label: "Web Search", defaultValue: true },
    {
      type: "select",
      key: "effort",
      label: "Effort",
      defaultValue: "medium",
      choices: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
      ],
    },
  ]);
  assert.deepEqual(res.effectiveOptions, { web_search: true, effort: "medium" });
});

test("provider-options: 部分子接口失败相互隔离，且 listModels/listModes 失败时回退 snapshot 缓存", async () => {
  // Case A: listAvailable fails + listModels rejects, snapshot provides fallback provider & cached models.
  const resA = await listProviderOptions(
    {
      providers: {
        async listAvailable() {
          throw new Error("daemon listAvailable timeout");
        },
        async snapshot() {
          return {
            entries: [
              {
                provider: "codex",
                label: "Codex Cached",
                enabled: true,
                status: "ready",
                models: [{ id: "cached-m1", label: "Cached M1", isDefault: true }],
                modes: [{ id: "cached-mode", label: "Cached Mode" }],
              },
            ],
          };
        },
        async listModels() {
          throw new Error("models RPC 503");
        },
        async listModes() {
          return { modes: [], error: "modes unavailable" };
        },
        async listControls() {
          return { controls: [], error: "controls offline" };
        },
        async listFeatures() {
          return { features: [], error: "legacy also failed" };
        },
      },
    },
    { provider: "codex", cwd: "/ws/cache" },
  );

  assert.equal(resA.providers.length, 1);
  assert.equal(resA.providers[0].label, "Codex Cached");
  assert.deepEqual(
    resA.models.map((m) => m.id),
    ["cached-m1"],
    "listModels 失败时应回退到 snapshot 缓存模型",
  );
  assert.deepEqual(
    resA.modes.map((m) => m.id),
    ["cached-mode"],
    "listModes 返回空数组时应回退到 snapshot 缓存模式",
  );
  assert.match(resA.error ?? "", /获取可用 Provider 列表失败：daemon listAvailable timeout/);
  assert.match(resA.error ?? "", /获取模型列表失败：models RPC 503/);
  assert.match(resA.error ?? "", /获取模式列表失败：modes unavailable/);
  assert.match(resA.error ?? "", /获取扩展控制项失败：controls offline/);

  // Case B: listAvailable succeeds while optional snapshot rejects -> no spurious snapshot error.
  const resB = await listProviderOptions(
    {
      providers: {
        async listAvailable() {
          return { providers: [{ provider: "codex", available: true }] };
        },
        async snapshot() {
          throw new Error("optional snapshot failed");
        },
        async listModels() {
          return { models: [{ id: "m1", label: "M1" }] };
        },
        async listModes() {
          return { modes: [{ id: "default", label: "Default" }] };
        },
        async listControls() {
          return { controls: [], options: {} };
        },
      },
    },
    { provider: "codex" },
  );
  assert.equal(resB.error, null, "listAvailable 成功时可选 snapshot 失败不应污染 error");
  assert.equal(resB.models.length, 1);
  assert.equal(resB.modes.length, 1);
});

// ============================================================================
// Part 2: client/matter/settings-section.tsx
// ============================================================================

function mountSettingsSection(options = {}) {
  const renderer = createMiniRenderer();
  const toastErrors = [];
  const saves = [];
  const reloads = [];
  const rpcCalls = [];

  let settingsState = options.initialSettings ?? {
    status: "ready",
    values: structuredClone(matterSettings.DEFAULT_MATTER_ORCHESTRATION_SETTINGS),
    revision: "rev-1",
    saving: false,
    saveError: null,
    error: null,
    reload: async () => {
      reloads.push(true);
    },
    save: async (values, revision) => {
      saves.push({ values, revision });
      if (options.onSave) {
        return options.onSave(values, revision);
      }
      settingsState = {
        ...settingsState,
        values,
        revision: `rev-${saves.length + 1}`,
      };
      return true;
    },
  };

  const rpcHandler =
    options.onRpc ??
    (async (input) => {
      if (!input?.provider) {
        return {
          providers: [
            { provider: "codex", label: "Codex", available: true, error: null },
            { provider: "claude", label: "Claude", available: true, error: null },
            { provider: "offline", label: "Offline", available: false, error: "offline" },
          ],
          selectedProvider: null,
          models: [],
          modes: [],
          controls: [],
          effectiveOptions: {},
          error: null,
        };
      }
      if (input.provider === "codex") {
        return {
          providers: [],
          selectedProvider: "codex",
          models: [
            {
              id: "gpt-5",
              label: "GPT-5",
              thinkingOptions: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
              defaultThinkingOptionId: "low",
            },
            {
              id: "gpt-5-mini",
              label: "GPT-5 Mini",
              thinkingOptions: [{ id: "fast", label: "Fast" }],
              defaultThinkingOptionId: "fast",
            },
          ],
          modes: [
            { id: "code", label: "Code" },
            { id: "plan", label: "Plan" },
          ],
          controls: [],
          effectiveOptions: {},
          error: null,
        };
      }
      return {
        providers: [],
        selectedProvider: input.provider,
        models: Array.from({ length: 10 }, (_, idx) => ({
          id: `claude-m${idx + 1}`,
          label: `Claude M${idx + 1}`,
          thinkingOptions: [{ id: "deep", label: "Deep" }],
          defaultThinkingOptionId: null,
        })),
        modes: [{ id: "agent", label: "Agent" }],
        controls: [],
        effectiveOptions: {},
        error: null,
      };
    });

  const stableFetchRpc = async (input) => {
    rpcCalls.push(input);
    return rpcHandler(input);
  };
  const stableT = (key, params) => {
    if (!params) return key;
    const pairs = Object.entries(params).map(([k, v]) => `${k}=${v}`).join(",");
    return `${key}(${pairs})`;
  };
  const stableToast = { error: (msg) => toastErrors.push(msg), show() {} };

  const code = transpileClientModule("matter/settings-section.tsx");
  const modules = {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      Pressable: "Pressable",
      StyleSheet: { create: (v) => v },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useRpc: () => stableFetchRpc,
      useSettings: () => settingsState,
      useTranslation: () => ({ locale: "en", t: stableT }),
    },
    "@getpaseo/plugin/client/ui": {
      SettingsCard: "SettingsCard",
      SettingsSection: "SettingsSection",
      SettingsSwitch: "SettingsSwitch",
      TextInput: "TextInput",
      useToast: () => stableToast,
    },
    "../../shared/matter-contracts": matterContracts,
    "../../shared/matter-settings": matterSettings,
    "../ui-kit": {
      CompactButton: "CompactButton",
      captionStyle: () => ({}),
      headingStyle: () => ({}),
    },
    "./messages": { matterMessages: {} },
  };
  const exports = {};
  new Function("exports", "require", code)(exports, (id) => modules[id] ?? {});
  const { MatterOrchestrationSettingsSection } = exports;

  let lastTree = null;
  function renderNow() {
    lastTree = renderer.render(
      renderer.jsx(MatterOrchestrationSettingsSection, { theme: mockTheme, compact: false }),
    );
    return lastTree;
  }

  async function settle(times = 3) {
    for (let i = 0; i < times; i += 1) {
      renderNow();
      await flushMicrotasks();
    }
    return renderNow();
  }

  return {
    get tree() {
      return lastTree;
    },
    get settings() {
      return settingsState;
    },
    setSettings(next) {
      settingsState = next;
    },
    saves,
    reloads,
    rpcCalls,
    toastErrors,
    renderNow,
    settle,
    unmount: renderer.unmount,
  };
}

test("settings-section: loading/error 态渲染与 enableOrchestration 开关联动禁用", async () => {
  // Loading state
  const loadingHarness = mountSettingsSection({
    initialSettings: { status: "loading", saving: false, reload: async () => {}, save: async () => true },
  });
  const loadingNodes = collectNodes(loadingHarness.renderNow());
  assert.ok(loadingNodes.some((n) => n.type === "ActivityIndicator"));
  loadingHarness.unmount();

  // Error state + retry calls reload()
  const errorHarness = mountSettingsSection({
    initialSettings: {
      status: "error",
      error: "Host settings read failed",
      saving: false,
      reload: async () => errorHarness.reloads.push("reloaded"),
      save: async () => true,
    },
  });
  const errorNodes = collectNodes(errorHarness.renderNow());
  const retryBtn = errorNodes.find((n) => n.type === "CompactButton" && n.props.label === "retry");
  assert.ok(retryBtn);
  retryBtn.props.onPress();
  assert.deepEqual(errorHarness.reloads, ["reloaded"]);
  errorHarness.unmount();

  // Ready state: toggle enableOrchestration off -> saves & disables downstream controls
  const harness = mountSettingsSection();
  let tree = await harness.settle();
  let nodes = collectNodes(tree);
  assert.equal(nodes.some((n) => n.props?.testID === "matter-advanced-body"), false, "高级编排抽屉默认折叠");
  nodes.find((n) => n.props?.testID === "matter-advanced-toggle").props.onPress();
  tree = await harness.settle();
  nodes = collectNodes(tree);
  const toggle = nodes.find((n) => n.type === "SettingsSwitch");
  assert.equal(toggle.props.value, true);

  toggle.props.onValueChange(false);
  tree = await harness.settle();
  assert.equal(harness.saves.length, 1);
  assert.equal(harness.saves[0].values.enableOrchestration, false);

  nodes = collectNodes(tree);
  const disabledBtns = nodes.filter((n) => n.type === "CompactButton");
  assert.ok(disabledBtns.length >= 9);
  assert.ok(disabledBtns.every((n) => n.props.disabled === true), "关闭编排开关后所有角色与并发按钮应禁用");
  const inputs = nodes.filter((n) => n.type === "TextInput");
  assert.equal(inputs.length, 2);
  assert.ok(inputs.every((n) => n.props.editable === false), "关闭编排开关后并发输入框应不可编辑");

  // Re-enable orchestration
  nodes.find((n) => n.type === "SettingsSwitch").props.onValueChange(true);
  tree = await harness.settle();
  assert.equal(harness.saves.length, 2);
  assert.equal(harness.saves[1].values.enableOrchestration, true);
  assert.equal(collectNodes(tree).find((n) => n.type === "TextInput").props.editable, true);
  harness.unmount();
});

test("settings-section: L1/L2 继承与自定义模型切换、modeId/thinkingOptionId 联动重置与全量模型直出", async () => {
  const harness = mountSettingsSection();
  let tree = await harness.settle();

  const roleRows = (rootTree) => collectNodes(rootTree).filter((n) => n.type === "RoleConfigRow");
  const rowButtons = (row) => collectNodes(row).filter((n) => n.type === "CompactButton");
  const rowModelChips = (row) =>
    collectNodes(row).filter((n) => n.type === "Pressable" && n.props.accessibilityRole === "button");

  // Unified advanced orchestration drawer starts collapsed by default with lazy provider loading
  assert.equal(roleRows(tree).length, 0, "高级编排配置默认应处于折叠态");
  assert.equal(harness.rpcCalls.length, 0, "默认折叠态不得预拉取 provider 列表");
  const advancedToggle = collectNodes(tree).find((n) => n.props?.testID === "matter-advanced-toggle");
  assert.ok(advancedToggle);
  advancedToggle.props.onPress();
  tree = await harness.settle();
  assert.equal(roleRows(tree).length, 2, "展开高级编排后应直接渲染 L1/L2 两个角色行");
  assert.equal(harness.rpcCalls.length, 1, "首次展开应懒加载一次 provider 列表");

  // Open L1 custom picker
  let [l1Row] = roleRows(tree);
  const l1CustomBtn = rowButtons(l1Row).find((b) => b.props.label === "customModel");
  l1CustomBtn.props.onPress();
  tree = await harness.settle();
  [l1Row] = roleRows(tree);

  // Offline provider is disabled; before selecting a model, modeId buttons are disabled
  const offlineProvBtn = rowButtons(l1Row).find((b) => b.props.label === "Offline");
  assert.equal(offlineProvBtn.props.disabled, true);
  const codeModeBeforeModel = rowButtons(l1Row).find((b) => b.props.label === "Code");
  assert.equal(codeModeBeforeModel.props.disabled, true, "未选定模型前 modeId 按钮应禁用");

  // Select GPT-5 on L1
  const gpt5Chip = rowModelChips(l1Row).find((chip) => textOf(chip) === "GPT-5");
  assert.ok(gpt5Chip);
  gpt5Chip.props.onPress();
  tree = await harness.settle();
  assert.deepEqual(harness.settings.values.l1, {
    strategy: "custom",
    provider: "codex",
    model: "gpt-5",
    modeId: null,
    thinkingOptionId: null,
  });

  // Select modeId="code" and thinkingOptionId="high" on L1
  [l1Row] = roleRows(tree);
  rowButtons(l1Row).find((b) => b.props.label === "Code").props.onPress();
  tree = await harness.settle();
  [l1Row] = roleRows(tree);
  rowButtons(l1Row).find((b) => b.props.label === "High").props.onPress();
  tree = await harness.settle();
  assert.equal(harness.settings.values.l1.modeId, "code");
  assert.equal(harness.settings.values.l1.thinkingOptionId, "high");

  // Summary label shows provider/model · modeId · thinkingOptionId
  [l1Row] = roleRows(tree);
  assert.ok(
    rowButtons(l1Row).some((b) => b.props.label === "codex/gpt-5 · code · high" && b.props.active === true),
  );

  // Switching to GPT-5 Mini resets modeId & thinkingOptionId to null
  rowModelChips(l1Row).find((chip) => textOf(chip) === "GPT-5 Mini").props.onPress();
  tree = await harness.settle();
  assert.deepEqual(harness.settings.values.l1, {
    strategy: "custom",
    provider: "codex",
    model: "gpt-5-mini",
    modeId: null,
    thinkingOptionId: null,
  });

  // Configure L2 independently using Claude (10 models -> all 10 rendered directly without showAllModels folding)
  let [, l2Row] = roleRows(tree);
  rowButtons(l2Row).find((b) => b.props.label === "customModel").props.onPress();
  tree = await harness.settle();
  [, l2Row] = roleRows(tree);
  rowButtons(l2Row).find((b) => b.props.label === "Claude").props.onPress();
  tree = await harness.settle();
  [, l2Row] = roleRows(tree);
  assert.equal(rowModelChips(l2Row).length, 10, "取消模型二次折叠后应直接平铺全部 10 个模型");
  assert.equal(
    rowButtons(l2Row).some((b) => String(b.props.label ?? "").startsWith("expandModels")),
    false,
    "不再渲染 expandModels 折叠按钮",
  );
  rowModelChips(l2Row).find((chip) => textOf(chip) === "Claude M10").props.onPress();
  tree = await harness.settle();
  assert.equal(harness.settings.values.l2.provider, "claude");
  assert.equal(harness.settings.values.l2.model, "claude-m10");

  // Switching L1 back to Inherit resets L1 fields without disturbing L2
  [l1Row] = roleRows(tree);
  rowButtons(l1Row).find((b) => b.props.label === "inherit").props.onPress();
  tree = await harness.settle();
  assert.deepEqual(harness.settings.values.l1, {
    strategy: "inherit",
    provider: null,
    model: null,
    modeId: null,
    thinkingOptionId: null,
  });
  assert.equal(harness.settings.values.l2.strategy, "custom");
  assert.equal(harness.settings.values.l2.model, "claude-m10");

  harness.unmount();
});

test("matter-settings: 移除死字段 features 且平滑兼容老配置 JSON 迁移不报错", () => {
  assert.equal("features" in matterSettings.DEFAULT_ROLE_AGENT_CONFIG, false);
  assert.equal("providerFeatureValueSchema" in matterSettings, false);
  assert.equal("providerFeaturesRecordSchema" in matterSettings, false);

  const legacyRaw = {
    enableOrchestration: true,
    enableVisualReplies: false,
    l1: {
      strategy: "custom",
      provider: " codex ",
      model: " gpt-5 ",
      modeId: "code",
      thinkingOptionId: "high",
      features: { fast: false, sandbox: "read-only", broken: 123 },
    },
    l2: {
      strategy: "inherit",
      features: { legacyFlag: true },
    },
    maxL1Concurrency: 2,
    maxL2Concurrency: 4,
  };

  const parsed = matterSettings.matterOrchestrationSettingsSchema.safeParse(legacyRaw);
  assert.equal(parsed.success, true, "Zod schema 解析带历史 features 字段的老 JSON 不得报错");
  assert.equal("features" in parsed.data.l1, false);
  assert.equal("features" in parsed.data.l2, false);

  const migrated = matterSettings.matterOrchestrationSettings.migrate(legacyRaw, 2);
  assert.deepEqual(migrated, {
    enableOrchestration: true,
    enableVisualReplies: false,
    l1: {
      strategy: "custom",
      provider: "codex",
      model: "gpt-5",
      modeId: "code",
      thinkingOptionId: "high",
    },
    l2: {
      strategy: "inherit",
      provider: null,
      model: null,
      modeId: null,
      thinkingOptionId: null,
    },
    maxL1Concurrency: 2,
    maxL2Concurrency: 4,
  });
});

test("settings-section: maxL2Concurrency 快捷档位、0-50 边界校验及保存失败回退", async () => {
  let saveMode = "ok";
  const harness = mountSettingsSection({
    onSave: async (values, revision) => {
      if (saveMode === "reject") throw new Error("network down");
      if (saveMode === "false") return false;
      harness.setSettings({
        ...harness.settings,
        values,
        revision: `rev-${harness.saves.length + 1}`,
      });
      return true;
    },
  });

  let tree = await harness.settle();
  collectNodes(tree).find((n) => n.props?.testID === "matter-advanced-toggle").props.onPress();
  tree = await harness.settle();
  const getInput = () =>
    collectNodes(tree).find((n) => n.type === "TextInput" && n.props.testID === "matter-l2-concurrency-input");
  const getPresetBtn = (label) =>
    collectNodes(tree).find(
      (n) =>
        n.type === "CompactButton" &&
        typeof n.props.testID === "string" &&
        n.props.testID.startsWith("matter-l2-concurrency-preset-") &&
        n.props.label === label,
    );

  // Click preset "4"
  getPresetBtn("4").props.onPress();
  tree = await harness.settle();
  assert.equal(harness.settings.values.maxL2Concurrency, 4);
  assert.equal(getPresetBtn("4").props.active, true);

  // Out-of-bounds / invalid inputs are ignored (no draft update, no save)
  const savesBeforeInvalid = harness.saves.length;
  for (const invalid of ["51", "99", "100", "-1", "abc", "12.5"]) {
    getInput().props.onChangeText(invalid);
    tree = harness.renderNow();
    assert.equal(getInput().props.value, "4", `非法输入 ${invalid} 不应修改输入框值`);
  }
  getInput().props.onEndEditing();
  tree = await harness.settle();
  assert.equal(harness.saves.length, savesBeforeInvalid, "非法或未变更输入不得触发保存");

  // Valid boundary "50" commits and appears as an active non-preset chip
  getInput().props.onChangeText("50");
  tree = harness.renderNow();
  assert.equal(getInput().props.value, "50");
  getInput().props.onEndEditing();
  tree = await harness.settle();
  assert.equal(harness.settings.values.maxL2Concurrency, 50);
  assert.equal(getPresetBtn("50").props.active, true, "非默认预设值 50 应展示为激活档位");

  // Valid boundary "0" commits back to unlimited
  getInput().props.onChangeText("0");
  tree = harness.renderNow();
  getInput().props.onEndEditing();
  tree = await harness.settle();
  assert.equal(harness.settings.values.maxL2Concurrency, 0);
  assert.equal(getPresetBtn("unlimited").props.active, true);

  // Save returning false triggers toast.error, keeps old value, and permits retry
  saveMode = "false";
  harness.setSettings({ ...harness.settings, saveError: "conflict" });
  getPresetBtn("6").props.onPress();
  tree = await harness.settle();
  assert.equal(harness.settings.values.maxL2Concurrency, 0, "保存返回 false 时状态保持旧值");
  assert.deepEqual(harness.toastErrors, ["conflict"]);

  // Save rejecting triggers fallback toast.error("saveError") and keeps component recoverable
  saveMode = "reject";
  getPresetBtn("8").props.onPress();
  tree = await harness.settle();
  assert.equal(harness.settings.values.maxL2Concurrency, 0);
  assert.deepEqual(harness.toastErrors, ["conflict", "saveError"]);

  // Subsequent edit succeeds cleanly after previous failures
  saveMode = "ok";
  harness.setSettings({ ...harness.settings, saveError: null });
  getPresetBtn("2").props.onPress();
  tree = await harness.settle();
  assert.equal(harness.settings.values.maxL2Concurrency, 2);
  harness.unmount();
});

test("settings-section: maxL1Concurrency 快捷档位、0-50 边界校验与禁用态联动", async () => {
  const harness = mountSettingsSection({
    onSave: async (values) => {
      harness.setSettings({
        ...harness.settings,
        values,
        revision: `rev-${harness.saves.length + 1}`,
      });
      return true;
    },
  });

  let tree = await harness.settle();
  collectNodes(tree).find((n) => n.props?.testID === "matter-advanced-toggle").props.onPress();
  tree = await harness.settle();
  const getL1Input = () =>
    collectNodes(tree).find((n) => n.type === "TextInput" && n.props.testID === "matter-l1-concurrency-input");
  const getL1Preset = (num) =>
    collectNodes(tree).find(
      (n) => n.type === "CompactButton" && n.props.testID === `matter-l1-concurrency-preset-${num}`,
    );

  assert.equal(getL1Preset(0).props.active, true);
  getL1Preset(2).props.onPress();
  tree = await harness.settle();
  assert.equal(harness.settings.values.maxL1Concurrency, 2);
  assert.equal(getL1Preset(2).props.active, true);
  assert.equal(harness.settings.values.maxL2Concurrency, 0, "调整 L1 上限不得影响 L2 上限");

  // Reject out-of-range "60", accept boundary "12"
  getL1Input().props.onChangeText("60");
  tree = harness.renderNow();
  assert.equal(getL1Input().props.value, "2");
  getL1Input().props.onChangeText("12");
  tree = harness.renderNow();
  getL1Input().props.onEndEditing();
  tree = await harness.settle();
  assert.equal(harness.settings.values.maxL1Concurrency, 12);
  assert.equal(getL1Preset(12).props.active, true);

  // Disabling orchestration disables L1 concurrency input and presets
  harness.setSettings({
    ...harness.settings,
    values: { ...harness.settings.values, enableOrchestration: false },
  });
  tree = harness.renderNow();
  assert.equal(getL1Input().props.editable, false);
  assert.equal(getL1Preset(0).props.disabled, true);
  harness.unmount();
});

test("settings-section: Provider 与模型详情加载失败时展示错误并支持点击重试恢复", async () => {
  let failProviders = true;
  let failModels = true;
  const harness = mountSettingsSection({
    onRpc: async (input) => {
      if (!input?.provider) {
        if (failProviders) throw new Error("provider rpc failed");
        return {
          providers: [{ provider: "codex", label: "Codex", available: true, error: null }],
          selectedProvider: null,
          models: [],
          modes: [],
          controls: [],
          effectiveOptions: {},
          error: null,
        };
      }
      if (failModels) {
        return {
          providers: [],
          selectedProvider: input.provider,
          models: [],
          modes: [],
          controls: [],
          effectiveOptions: {},
          error: "models rpc down",
        };
      }
      return {
        providers: [],
        selectedProvider: input.provider,
        models: [{ id: "gpt-5", label: "GPT-5", thinkingOptions: [], defaultThinkingOptionId: null }],
        modes: [],
        controls: [],
        effectiveOptions: {},
        error: null,
      };
    },
  });

  let tree = await harness.settle();
  const getL1Row = (root) => collectNodes(root).filter((n) => n.type === "RoleConfigRow")[0];
  const buttonsOf = (row) => collectNodes(row).filter((n) => n.type === "CompactButton");

  // Expand collapsed advanced orchestration drawer first
  collectNodes(tree).find((n) => n.props?.testID === "matter-advanced-toggle").props.onPress();
  tree = await harness.settle();

  // Open L1 picker while initial provider list failed -> shows error and Retry button
  buttonsOf(getL1Row(tree)).find((b) => b.props.label === "customModel").props.onPress();
  tree = await harness.settle();
  assert.match(textOf(getL1Row(tree)), /provider rpc failed/);

  // Retry providers -> succeeds, triggers model details which fails first
  failProviders = false;
  buttonsOf(getL1Row(tree)).find((b) => b.props.label === "retry").props.onPress();
  tree = await harness.settle();
  assert.match(textOf(getL1Row(tree)), /models rpc down/);

  // Retry model details -> recovers and renders GPT-5 chip
  failModels = false;
  buttonsOf(getL1Row(tree)).find((b) => b.props.label === "retry").props.onPress();
  tree = await harness.settle();
  const chips = collectNodes(getL1Row(tree)).filter((n) => n.type === "Pressable" && n.props.accessibilityRole === "button");
  assert.ok(chips.some((chip) => textOf(chip) === "GPT-5"));
  harness.unmount();
});

// ============================================================================
// Part 3: P1-4 Sidebar Memo / Status Grouping Reactivity + Comet Viewport Pause + DOM Observer
// ============================================================================

test("sidebar-view: 卡片 props 稳定防 memo 击穿，且按状态分组在 board-store 缓存更新时即时重新分桶", async () => {
  const renderer = createMiniRenderer();
  const registry = matterModel.createSharedBoardRegistry();
  const queryProjector = createCollectionQuery();
  const prefs = migrateSidebarDisplayPrefs({ groupMode: "status", sortMode: "activity" });
  const project = { hostId: "h1", id: "p1", key: "h1:p1" };
  const ws1 = {
    ref: { hostId: "h1", id: "w1", key: "h1:w1" },
    id: "w1",
    hostId: "h1",
    name: "Workspace 1",
    project,
    projectDisplayName: "Proj",
    archivingAt: null,
    background: false,
    pinnedAt: null,
    createdAt: "2026-12-24T10:00:00Z",
    lastPromptAt: "2026-12-24T10:05:00Z",
    labels: [],
    indicator: "done",
    status: "done",
  };
  const ws2 = {
    ...ws1,
    ref: { hostId: "h1", id: "w2", key: "h1:w2" },
    id: "w2",
    name: "Workspace 2",
    lastPromptAt: "2026-12-24T10:04:00Z",
  };

  let agentGroups = [{ key: JSON.stringify(["h1:w2", "running", true]), items: [{ hostId: "h1", id: "a2" }] }];
  const cardPropsLog = new Map();
  const code = transpileClientModule("status/sidebar-view.tsx");
  const bucketKey = (wsId, hostId = "default") => JSON.stringify([hostId, wsId]);

  const modules = {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "react-native": {
      Platform: { OS: "web", select: () => "mono" },
      Pressable: "Pressable",
      StyleSheet: { create: (v) => v },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      openExternalUrl() {},
      useSettings: () => ({ status: "ready", values: prefs, revision: "r1", save: async () => true, reload: async () => {} }),
      useHosts: () => [{ serverId: "h1", label: "Local" }],
      usePaseo: () => ({}),
      useTranslation: () => ({ t: (key) => key }),
      useAgents: () => agentGroups,
      useWorkspace: (ref, select) => select(ref.id === "w1" ? ws1 : ws2),
      useProject: () => project,
      useProjects: () => [project],
      useWorkspaceLayout: () => null,
      useWorkspaces: (query) => queryProjector([ws1, ws2], query),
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
      getCachedWorkspaceBoardSnapshot: (wsId, hostId = "default") =>
        wsId ? registry.getCachedSnapshot(bucketKey(wsId, hostId)) : null,
      useCachedWorkspaceBoardSnapshot: (wsId, hostId = "default") => {
        const key = wsId ? bucketKey(wsId, hostId) : null;
        const [, setVer] = renderer.react.useState(0);
        renderer.react.useEffect(() => {
          if (!key) return;
          return registry.observe(key, () => setVer((v) => v + 1));
        }, [key]);
        return key ? registry.getCachedSnapshot(key) : null;
      },
    },
    "../matter/model": matterModel,
    "./comet-border": {
      CometCardFrame: "CometCardFrame",
      isDarkTheme: () => false,
      statusSurfaceColors: (st) => ({
        backgroundColor: st,
        solidBackgroundColor: st,
        borderColor: st,
        accentColor: st,
        barColor: st,
      }),
    },
    "./display-prefs": { defaultSidebarDisplayPrefs: prefs, sidebarDisplaySettings: {} },
    "./messages": { statusMessages: {} },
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

  function renderSidebar(activeWorkspace = null) {
    const view = {
      theme: mockTheme,
      layout: { platform: "web", compact: false },
      active: { workspace: activeWorkspace },
      navigation: { openWorkspace() {}, openProject() {} },
    };
    const tree = renderer.render(renderer.jsx(Sidebar, view));
    for (const node of collectNodes(tree)) {
      if (node.type === "SidebarWorkspaceCard") {
        const key = node.props.reference.key;
        if (!cardPropsLog.has(key)) cardPropsLog.set(key, []);
        cardPropsLog.get(key).push(node.props);
      }
    }
    return tree;
  }

  const groupTitlesOf = (tree) =>
    collectNodes(tree)
      .filter((n) => n.type === "ProjectSectionHeader")
      .map((n) => n.props.groupKey);

  try {
    // First render: w1 is idle, w2 is running (from side chat)
    let tree = renderSidebar(null);
    assert.deepEqual(groupTitlesOf(tree), ["idle", "running"]);

    // Second render with brand-new view object & new companionGroups array where w2's counts did NOT change
    agentGroups = [
      { key: JSON.stringify(["h1:w2", "running", true]), items: [{ hostId: "h1", id: "a2" }] },
      { key: JSON.stringify(["h1:w1", "unread", false]), items: [{ hostId: "h1", id: "a1" }] },
    ];
    tree = renderSidebar(ws1.ref);

    const [w2First, w2Second] = cardPropsLog.get("h1:w2");
    assert.equal("view" in w2Second, false, "SidebarWorkspaceCard 不应透传整包易变 view 对象");
    assert.strictEqual(w2First.counts, w2Second.counts, "未变化工作区的 counts 引用必须保持稳定");
    assert.strictEqual(w2First.prefs, w2Second.prefs, "prefs 引用必须保持稳定");
    assert.strictEqual(w2First.onAskArchive, w2Second.onAskArchive, "onAskArchive 回调引用必须保持稳定");
    assert.strictEqual(w2First.onOpenMenu, w2Second.onOpenMenu, "onOpenMenu 回调引用必须保持稳定");
    assert.strictEqual(w2First.onOpenWorkspace, w2Second.onOpenWorkspace, "onOpenWorkspace 回调引用必须保持稳定");

    // Publish cached Matter board snapshot turning w1 into permission -> StatusGroupBoardSignalWatcher triggers re-bucketing
    registry.publish(bucketKey("w1", "h1"), {
      workspaceId: "w1",
      updatedAt: "2026-12-24T10:10:00Z",
      matters: [{ id: "m1", status: "waiting_user", attentionKind: "approval", archived: false, hidden: false }],
    });
    // First render applies watcher update -> effect calls onSignalChange -> next render re-buckets w1 into permission
    renderSidebar(ws1.ref);
    tree = renderSidebar(ws1.ref);
    assert.ok(groupTitlesOf(tree).includes("permission"), "缓存看板态更新后按状态分组应即时重新分桶到 permission");

    // Transition w1 back to working -> immediately re-buckets from permission into running
    registry.publish(bucketKey("w1", "h1"), {
      workspaceId: "w1",
      updatedAt: "2026-12-24T10:11:00Z",
      matters: [{ id: "m1", status: "working", archived: false, hidden: false }],
    });
    renderSidebar(ws1.ref);
    tree = renderSidebar(ws1.ref);
    assert.deepEqual(groupTitlesOf(tree), ["running"], "缓存看板态转为 working 后应即时并入 running 分桶");
  } finally {
    renderer.unmount();
  }
});

test("host-compat: Web 流光视口暂停 (IntersectionObserver) 与 dom-observer 流式冗余过滤", () => {
  const makeEl = (tag, doc) => {
    const attrs = new Map();
    const children = [];
    const el = {
      tag,
      nodeType: 1,
      ownerDocument: doc,
      parentElement: null,
      children,
      style: {
        position: "",
        getPropertyPriority: () => "",
        setProperty(k, v) {
          this[k] = v;
        },
      },
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      appendChild(child) {
        child.parentElement = el;
        children.push(child);
      },
      remove() {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
        el.parentElement = null;
      },
      closest: () => null,
      matches: () => false,
      querySelector: () => null,
    };
    return el;
  };

  const doc = {
    hidden: false,
    visibilityState: "visible",
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = makeEl("html", doc);
  doc.body = makeEl("body", doc);

  const observed = new Set();
  let observerCallback = null;
  let disconnectCalls = 0;
  let unobserveCalls = 0;
  class MockIntersectionObserver {
    constructor(cb) {
      observerCallback = cb;
    }
    observe(target) {
      observed.add(target);
    }
    unobserve(target) {
      unobserveCalls += 1;
      observed.delete(target);
    }
    disconnect() {
      disconnectCalls += 1;
      observed.clear();
    }
  }

  const scopeWithIO = { document: doc, IntersectionObserver: MockIntersectionObserver };
  const hostA = makeEl("div", doc);
  const hostB = makeEl("div", doc);
  const svgA = makeEl("svg", doc);
  const svgB = makeEl("svg", doc);

  const releaseA = registerWebComet(hostA, svgA, doc, scopeWithIO);
  const releaseB = registerWebComet(hostB, svgB, doc, scopeWithIO);
  assert.equal(observed.size, 2);

  // Scroll hostA out of viewport -> sets offscreen attr; hostB stays active
  observerCallback([{ target: hostA, isIntersecting: false, intersectionRatio: 0 }]);
  assert.equal(hostA.getAttribute(COMET_OFFSCREEN_ATTR), "true");
  assert.equal(hostB.hasAttribute(COMET_OFFSCREEN_ATTR), false);

  // Scroll hostA back into viewport -> clears offscreen attr
  observerCallback([{ target: hostA, isIntersecting: true, intersectionRatio: 0.25 }]);
  assert.equal(hostA.hasAttribute(COMET_OFFSCREEN_ATTR), false);

  // Offscreen again then unmount -> unobserve & attribute cleaned up, disconnect only on last unmount
  observerCallback([{ target: hostA, isIntersecting: false, intersectionRatio: 0 }]);
  releaseA();
  assert.equal(hostA.hasAttribute(COMET_OFFSCREEN_ATTR), false);
  assert.equal(unobserveCalls, 1);
  assert.equal(disconnectCalls, 0);

  releaseB();
  assert.equal(unobserveCalls, 2);
  assert.equal(disconnectCalls, 1);
  assert.equal(doc[HOST_COMPAT_REGISTRY_SYMBOL], undefined);

  // Graceful degradation when IntersectionObserver is absent
  const hostNoIO = makeEl("div", doc);
  const releaseNoIO = registerWebComet(hostNoIO, makeEl("svg", doc), doc, { document: doc });
  assert.equal(hostNoIO.hasAttribute(COMET_OFFSCREEN_ATTR), false);
  releaseNoIO();

  // Verify comet-border CSS includes offscreen animation pause rule
  const cometSource = readFileSync(new URL("../client/status/comet-border.tsx", import.meta.url), "utf8");
  assert.match(cometSource, /COMET_OFFSCREEN_ATTR\s*=\s*"data-paseo-comet-offscreen"/);
  assert.match(cometSource, /\[data-paseo-comet-offscreen|\[\$\{COMET_OFFSCREEN_ATTR\}="true"\]/);

  // Verify dom-observer drops "dir" from BODY_ATTRIBUTE_FILTER & skips rAF when filtered subscriber ignores streaming mutations
  let observedBodyOpts = null;
  let moNotify = null;
  let rafSchedules = 0;
  const rafCallbacks = [];
  class MockMO {
    constructor(cb) {
      moNotify = cb;
    }
    observe(target, opts) {
      if (target === doc.body) observedBodyOpts = opts;
    }
    disconnect() {}
  }
  const obsScope = {
    document: doc,
    MutationObserver: MockMO,
    requestAnimationFrame(cb) {
      rafSchedules += 1;
      rafCallbacks.push(cb);
      return rafSchedules;
    },
    cancelAnimationFrame() {},
  };
  let receivedBatches = [];
  const unsub = subscribeDomMutations(
    doc,
    {
      filter: (rec) => rec.target === hostA,
      onMutation: (batch) => receivedBatches.push(batch),
    },
    { scope: obsScope },
  );
  assert.ok(observedBodyOpts.attributeFilter.includes("style"));
  assert.equal(observedBodyOpts.attributeFilter.includes("dir"), false, "不应监听流式文本高频 dir 属性");

  // Streaming unrelated mutations must not schedule rAF
  moNotify([
    { type: "attributes", target: hostB, attributeName: "style" },
    { type: "childList", target: hostB, addedNodes: [] },
  ]);
  assert.equal(rafSchedules, 0, "与订阅者无关的流式 DOM 变化不应唤醒 requestAnimationFrame");

  // Repeated attribute mutations on same (target, attributeName) collapse within a batch
  moNotify([
    { type: "attributes", target: hostA, attributeName: "style" },
    { type: "attributes", target: hostA, attributeName: "style" },
    { type: "attributes", target: hostA, attributeName: "class" },
  ]);
  assert.equal(rafSchedules, 1);
  rafCallbacks.shift()();
  assert.equal(receivedBatches.length, 1);
  assert.equal(receivedBatches[0].length, 2, "同目标同属性的高频重复 mutation 应在单批内去重");
  unsub();
});
