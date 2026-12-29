import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { z } from "zod";
import * as sdk from "@getpaseo/plugin";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { companionMessages } from "../client/companion/messages.ts";
import * as companionModel from "../client/companion/model.ts";
import { prismMessages } from "../client/messages.ts";
import { statusMessages } from "../client/status/messages.ts";
import { visualMessages } from "../client/visual/messages.ts";
import { measureVisualPayloadBytes } from "../server/visual-queue.ts";
import { maxVisualPayloadBytes, publishVisualRpc, visualReplySchema } from "../shared/contracts.ts";
import * as matterContracts from "../shared/matter-contracts.ts";
import * as matterSettings from "../shared/matter-settings.ts";
import * as preferencesSettingsMod from "../shared/preferences-settings.ts";
import * as sidebarDisplay from "../shared/sidebar-display-settings.ts";
import * as chatTypographySettings from "../shared/chat-typography-settings.ts";

const isolation = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./server/matter/register.ts") {
      const stub = `export const registerMatterBoardServer = (server, _s, _c, opts = {}) => {
        const cleanups = [];
        if (opts.onTurnBefore) cleanups.push(server.addHook("agent.turn.before", opts.onTurnBefore));
        if (opts.onTurnAfter) cleanups.push(server.addHook("agent.turn.after", opts.onTurnAfter));
        if (opts.onCloseAfter) cleanups.push(server.addHook("agent.close.after", opts.onCloseAfter));
        if (opts.onArchiveAfter) cleanups.push(server.addHook("agent.archive.after", opts.onArchiveAfter));
        return () => { for (const fn of cleanups) fn?.(); };
      };`;
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(stub)}`,
      };
    }
    return next(specifier, context);
  },
});
const { default: contribute } = await import("../index.server.ts");
isolation.deregister();

const mockTheme = {
  mode: "light",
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

function loadTsx(relPath, mocks) {
  const src = readFileSync(new URL("../" + relPath, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(src, {
    fileName: relPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (spec) => {
      if (spec in mocks) return mocks[spec];
      throw new Error(`Unexpected require(${JSON.stringify(spec)}) in ${relPath}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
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
// 1. 可视化卡片「一键修复」原卡 ID 原地覆写
// ============================================================================

test("visual-repair: appendVisualCard 与 measureVisualPayloadBytes 同步写入 data.id 且 64 KiB 字节数精确对齐", async (t) => {
  const prevPaseoHome = process.env.PASEO_HOME;
  const isolatedHome = mkdtempSync(join(tmpdir(), "paseo-prism-v11-visual-"));
  process.env.PASEO_HOME = isolatedHome;

  const hooks = new Map();
  const handlers = new Map();
  const rows = [];
  const mainAgent = { id: "agent-main", workspaceId: "ws-1", metadata: {}, title: "Main" };
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: mainAgent }),
        timeline: { append: async (row) => rows.push(row), refetch: async () => ({ entries: [] }) },
        setMetadata: async () => {},
      }),
    },
  };
  const cleanup = contribute({
    addHook(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
    handle(contract, handler) {
      handlers.set(contract.name, handler);
    },
  });
  t.after(async () => {
    await cleanup();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    rmSync(isolatedHome, { recursive: true, force: true });
  });

  const cardInput = { id: "chart-p99-v1", title: "P99 对比", subtitle: "压测结果", html: "<svg></svg>", height: 320 };
  const room = maxVisualPayloadBytes - measureVisualPayloadBytes({ ...cardInput, html: "" });
  const boundaryHtml = '"'.repeat(Math.floor(room / 2)) + "x".repeat(room % 2);

  await handlers.get(publishVisualRpc.name)(
    publishVisualRpc.input.parse({ ...cardInput, agentId: mainAgent.id, html: boundaryHtml }),
    { paseo },
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "chart-p99-v1");
  assert.equal(rows[0].data.id, "chart-p99-v1", "appendVisualCard 应将 card.id 同步写入 data.id");
  assert.equal(visualReplySchema.parse(rows[0].data).id, "chart-p99-v1");
  assert.equal(
    Buffer.byteLength(JSON.stringify(rows[0])),
    measureVisualPayloadBytes({ ...cardInput, html: boundaryHtml }),
    "appendVisualCard 与 measureVisualPayloadBytes 序列化字节数必须 100% 一致",
  );
  assert.equal(Buffer.byteLength(JSON.stringify(rows[0])), maxVisualPayloadBytes);

  // Also verify render_visual tool -> turn.after flush writes data.id
  const opened = await hooks.get("agent.open.before")(
    {
      request: {
        tools: [],
        purpose: "interactive",
        cwd: "/dev/null",
        agentId: mainAgent.id,
        workspaceId: mainAgent.workspaceId,
        metadata: {},
        labels: {},
        capabilities: { tools: true, appendSystemPrompt: true },
      },
    },
    { paseo },
  );
  const renderTool = opened.tools.find((tool) => tool.name === "render_visual");
  await hooks.get("agent.turn.before")({ agent: mainAgent, turnId: "t1" }, { paseo });
  await renderTool.execute({ id: "arch-card-2", title: "架构图", html: "<div>ok</div>" }, { agent: mainAgent, paseo });
  await hooks.get("agent.turn.after")({ agent: mainAgent, turnId: "t1", outcome: { kind: "completed" } }, { paseo });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].id, "arch-card-2");
  assert.equal(rows[1].data.id, "arch-card-2");
});

test("visual-repair: buildVisualRepairPrompt 与 handleRepairVisual 支持原卡 ID 原地覆写并兼容历史无 ID 旧卡", async () => {
  const renderer = createMiniRenderer();
  const sent = [];
  const toasts = [];
  let locale = "zh-CN";
  const i18n = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });

  const { buildVisualRepairPrompt, VisualReplyCard } = loadTsx("client/visual/card.tsx", {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "../monospace-font": { MONOSPACE_FONT_FAMILY: "monospace" },
    "react-native": {
      Pressable: "Pressable",
      StyleSheet: { create: (v) => v, hairlineWidth: 1 },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      usePaseo: () => ({
        agents: {
          ref: (id) => ({
            send: async (prompt) => {
              sent.push({ id, prompt });
            },
          }),
        },
      }),
      useTranslation: (mod) => ({ t: (key, vars) => i18n.t(mod, key, vars) }),
    },
    "@getpaseo/plugin/client/ui": {
      HtmlFrame: "HtmlFrame",
      Icon: "Icon",
      Modal: Object.assign("Modal", { Content: "ModalContent" }),
      ScrollView: "ScrollView",
      useToast: () => ({
        show: (m) => toasts.push(m),
        error: (m) => toasts.push(`ERR:${m}`),
      }),
    },
    "./demo": { createVisualDemo: () => ({}) },
    "./messages": { visualMessages },
    "./theme-doc": { buildThemeVars: () => ({}), wrapThemedVisualHtml: (h) => h },
    "../icons": {
      companionIcons: { visual: {}, expand: {}, copy: {}, download: {}, note: {}, send: {}, chevronDown: {}, chevronUp: {} },
    },
    "../status/comet-border": { isDarkTheme: () => false },
    "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
    "../host-compat/env": { copyWebText: async () => true, downloadWebHtmlFile: () => true },
    "../host-compat/scroll-signal": { signalUserScrollUp() {} },
  });

  try {
    const t = (key, vars) => i18n.t(visualMessages, key, vars);
    const zhWithId = buildVisualRepairPrompt({
      title: "漏斗图",
      errorMessage: "ReferenceError: chart is not defined",
      cardId: "  visual-card-99  ",
      t,
    });
    assert.match(zhWithId, /id: "visual-card-99"/);
    assert.match(zhWithId, /原地更新/);

    locale = "en";
    const enWithId = buildVisualRepairPrompt({
      title: "Funnel",
      errorMessage: "ReferenceError: chart is not defined",
      cardId: "visual-card-99",
      t,
    });
    assert.match(enWithId, /id: "visual-card-99"/);
    assert.match(enWithId, /update this card in place/);

    const enLegacy = buildVisualRepairPrompt({
      title: "Legacy Card",
      errorMessage: "SyntaxError",
      cardId: "   ",
      t,
    });
    assert.doesNotMatch(enLegacy, /in place/);
    assert.match(enLegacy, /call render_visual again to output a corrected card/);

    // Test VisualReplyCard handleRepairVisual: 1) item.data.id, 2) fallback item.id, 3) legacy no id
    locale = "zh-CN";
    const cases = [
      { item: { id: "outer-id", data: { id: "data-card-1", title: "Card A", html: "<p>a</p>" } }, expectId: "data-card-1" },
      { item: { id: "outer-card-2", data: { title: "Card B", html: "<p>b</p>" } }, expectId: "outer-card-2" },
      { item: { data: { title: "Card C", html: "<p>c</p>" } }, expectId: null },
    ];
    for (const c of cases) {
      renderer.unmount();
      sent.length = 0;
      const props = {
        item: c.item,
        theme: mockTheme,
        layout: { platform: "web", compact: false },
        host: { id: "h1" },
        agentId: "agent-main",
        timestamp: new Date("2026-12-26T00:00:00.000Z"),
      };
      let tree = renderer.render(renderer.jsx(VisualReplyCard, props));
      const frame = collectNodes(tree).find((n) => n.props?.testID === "paseo-visual-html-frame");
      frame.props.onError({ type: "script", message: "BoomError" });
      tree = renderer.render(renderer.jsx(VisualReplyCard, props));
      const repairBtn = collectNodes(tree).find((n) => n.props?.testID === "paseo-visual-repair-btn");
      assert.ok(repairBtn);
      await repairBtn.props.onPress();
      assert.equal(sent.length, 1);
      if (c.expectId) {
        assert.ok(sent[0].prompt.includes(`id: "${c.expectId}"`), `应携带原卡 ID ${c.expectId}`);
        assert.match(sent[0].prompt, /原地更新/);
      } else {
        assert.doesNotMatch(sent[0].prompt, /id: "/, "历史无 ID 旧卡应降级为普通修复提示");
        assert.match(sent[0].prompt, /输出修复后的卡片/);
      }
    }
  } finally {
    renderer.unmount();
    i18n.dispose();
  }
});

// ============================================================================
// 2. 手机/窄屏 Web 放开 QuickQuotePill
// ============================================================================

test("quick-quote: shouldShowQuickQuotePill 在宽屏 Web 隐藏、窄屏 compact Web 与原生移动端显示", () => {
  const renderer = createMiniRenderer();
  const { shouldShowQuickQuotePill } = loadTsx("client/companion/quick-quote.tsx", {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "../monospace-font": { MONOSPACE_FONT_FAMILY: "monospace" },
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      Pressable: "Pressable",
      StyleSheet: { create: (v) => v, hairlineWidth: 1 },
      Text: "Text",
      TextInput: "TextInput",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useAgent: () => null,
      usePaseo: () => ({}),
      useTranslation: () => ({ t: (k) => k }),
    },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView", useToast: () => ({ show() {}, error() {} }) },
    "../icons": { companionIcons: {} },
    "../settings": { useCompanionPreferences: () => ({ enableCompanion: true, enableSelectionBar: true }) },
    "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
    "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
    "./messages": { companionMessages },
    "./model": companionModel,
    "./pending-quotes": { quoteAttachmentParams: () => ({}) },
    "./pill": { createForkedSideChat: async () => ({}), openSideChatInExplorer() {}, focusComposer: async () => {} },
    "./quote-attachment": { stageQuoteToComposer: () => "attached" },
  });

  const base = {
    enableCompanion: true,
    enableSelectionBar: true,
    isReviewer: false,
    hasAgentMeta: true,
  };
  assert.equal(shouldShowQuickQuotePill({ ...base, platform: "web", compact: false }), false);
  assert.equal(shouldShowQuickQuotePill({ ...base, platform: "web" }), false);
  assert.equal(shouldShowQuickQuotePill({ ...base, platform: "web", compact: true }), true);
  assert.equal(shouldShowQuickQuotePill({ ...base, platform: "ios", compact: true }), true);
  assert.equal(shouldShowQuickQuotePill({ ...base, platform: "android", compact: true }), true);
  assert.equal(shouldShowQuickQuotePill({ ...base, platform: "ios", compact: false }), true);
  assert.equal(shouldShowQuickQuotePill({ ...base, platform: "web", compact: true, enableSelectionBar: false }), false);
  assert.equal(
    shouldShowQuickQuotePill({ ...base, platform: "web", compact: true, enableCompanion: false }),
    true,
    "enableSelectionBar 已解耦 enableCompanion，关闭旁聊仍应展示快捷引用胶囊",
  );
  assert.equal(shouldShowQuickQuotePill({ ...base, platform: "web", compact: true, isReviewer: true }), false);
  assert.equal(shouldShowQuickQuotePill({ ...base, platform: "web", compact: true, hasAgentMeta: false }), false);
});

// ============================================================================
// 3. 设置页「常用 + 高级折叠」认知收敛
// ============================================================================

test("settings: 侧栏 3 档预设、保留筛选态、老 v1/v2 配置平滑兼容与双语 /dispatch 降税校验", async () => {
  const renderer = createMiniRenderer();
  const toastErrors = [];
  const prefState = {
    status: "ready",
    values: { ...preferencesSettingsMod.defaultPreferences },
    revision: "rev-1",
    saving: false,
    saveError: null,
    error: null,
    reload: async () => {},
    save: async () => true,
  };
  const orchState = {
    status: "ready",
    values: { ...matterSettings.DEFAULT_MATTER_ORCHESTRATION_SETTINGS },
    revision: "o1",
    saving: false,
    saveError: null,
    error: null,
    reload: async () => {},
    save: async () => true,
  };

  const settingsMod = loadTsx("client/settings.tsx", {
    "@getpaseo/plugin": sdk,
    zod: { z },
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "react-native": {
      StyleSheet: { create: (v) => v, hairlineWidth: 1 },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useSettings: (def) =>
        def?.id === "matter-orchestration" ? orchState : prefState,
      useTranslation: () => ({
        t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
      }),
    },
    "@getpaseo/plugin/client/ui": {
      ScrollView: "ScrollView",
      SettingsCard: "SettingsCard",
      SettingsSection: "SettingsSection",
      SettingsSwitch: "SettingsSwitch",
      useToast: () => ({ show() {}, error: (m) => toastErrors.push(m) }),
    },
    "../shared/matter-settings": matterSettings,
    "../shared/chat-typography-settings": chatTypographySettings,
    "../shared/preferences-settings": preferencesSettingsMod,
    "../shared/sidebar-display-settings": sidebarDisplay,
    "./chat-typography-bridge": { useSyncChatTypography: () => {} },
    "./matter/settings-section": { MatterOrchestrationSettingsSection: "MatterOrchestrationSettingsSection" },
    "./messages": { prismMessages },
    "./ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
  });

  // Sidebar display preset UI moved out of settings.tsx into sidebar-view.tsx top-bar modal
  assert.equal("SidebarDisplayPresetSection" in settingsMod, false);
  assert.equal("SidebarDisplayAdvancedSection" in settingsMod, false);

  // Pure preset detection & application keep hostFilter/projFilter untouched
  assert.equal(
    sidebarDisplay.detectSidebarDisplayPreset({
      ...sidebarDisplay.defaultSidebarDisplayPrefs,
      hostFilter: "remote-1",
      projFilter: "proj-a",
    }),
    "standard",
  );
  const compactPrefs = sidebarDisplay.applySidebarDisplayPreset(
    { ...sidebarDisplay.defaultSidebarDisplayPrefs, hostFilter: "remote-1", projFilter: "proj-a" },
    "compact",
  );
  assert.equal(sidebarDisplay.detectSidebarDisplayPreset(compactPrefs), "compact");
  assert.equal(compactPrefs.hostFilter, "remote-1");
  assert.equal(compactPrefs.projFilter, "proj-a");
  assert.equal(compactPrefs.runningEffect, "subtle");
  assert.equal(compactPrefs.waiting, true);
  assert.equal(compactPrefs.branch, false);

  const fullPrefs = sidebarDisplay.applySidebarDisplayPreset(compactPrefs, "full");
  assert.equal(sidebarDisplay.detectSidebarDisplayPreset(fullPrefs), "full");
  assert.equal(fullPrefs.showBackgroundWorkspaces, true);
  assert.equal(fullPrefs.diffStat, true);
  assert.equal(fullPrefs.hostFilter, "remote-1");

  assert.equal(
    sidebarDisplay.detectSidebarDisplayPreset({
      ...sidebarDisplay.defaultSidebarDisplayPrefs,
      groupMode: "status",
      diffStat: true,
    }),
    "custom",
  );

  // Legacy v1/v2 sidebar_display JSON migrates smoothly without throwing
  const legacyMigrated = sidebarDisplay.sidebarDisplaySettings.migrate(
    {
      groupMode: "host",
      sortMode: "invalid-sort",
      runningEffect: "breathe",
      branch: true,
      unknownLegacyFlag: "keep-calm",
    },
    1,
  );
  assert.equal(legacyMigrated.groupMode, "host");
  assert.equal(legacyMigrated.sortMode, "created");
  assert.equal(legacyMigrated.runningEffect, "breathe");
  assert.equal(legacyMigrated.branch, true);
  assert.equal("unknownLegacyFlag" in legacyMigrated, false);
  assert.equal(sidebarDisplay.detectSidebarDisplayPreset(legacyMigrated), "custom");

  // Bilingual message hygiene & /dispatch token reduction (>=45%)
  const enMsg = prismMessages.resources.en;
  const zhMsg = prismMessages.resources["zh-CN"];
  assert.deepEqual(Object.keys(enMsg).sort(), Object.keys(zhMsg).sort());
  assert.equal("btwDescription" in enMsg, false);
  assert.equal("btwDescription" in zhMsg, false);
  assert.equal(enMsg.sideSettingHint.includes("/btw"), false);
  assert.equal(zhMsg.sideSettingHint.includes("/btw"), false);
  assert.match(zhMsg.sideSettingHint, /手动清理/);
  assert.equal(enMsg.dispatchDelegate.includes("{{agentId}}"), false);
  assert.equal(zhMsg.dispatchDelegate.includes("{{agentId}}"), false);
  assert.ok(enMsg.dispatchDelegate.length <= 1218, `en dispatchDelegate length=${enMsg.dispatchDelegate.length}`);
  assert.ok(zhMsg.dispatchDelegate.length <= 577, `zh dispatchDelegate length=${zhMsg.dispatchDelegate.length}`);

  try {
    // Full CompanionSettingsScreen renders Core modules (4 switches) + ChatTypography + Orchestration (no sidebar preset block)
    const screenTree = renderer.render(
      renderer.jsx(settingsMod.CompanionSettingsScreen, {
        theme: mockTheme,
        layout: { platform: "web", compact: false },
      }),
    );
    const screenNodes = collectNodes(screenTree);
    assert.ok(screenNodes.some((n) => n.type === "SettingsSection" && n.props?.title === "modules"));
    assert.equal(screenNodes.filter((n) => n.type === "SettingsSwitch").length, 5);
    assert.equal(screenNodes.some((n) => n.props?.testID === "settings-sidebar-preset-standard"), false);
    assert.equal(screenNodes.some((n) => n.props?.testID === "settings-sidebar-advanced-toggle"), false);
    assert.ok(screenNodes.some((n) => n.type === "MatterOrchestrationSettingsSection"));
    assert.deepEqual(toastErrors, []);
  } finally {
    renderer.unmount();
  }
});

test("settings-section: 高级编排统一抽屉默认折叠并展示并发+模型摘要，首次展开才懒加载并支持收起恢复", async () => {
  const renderer = createMiniRenderer();
  const settingsState = {
    status: "ready",
    values: matterSettings.normalizeOrchestrationSettings({
      enableOrchestration: true,
      maxL1Concurrency: 2,
      maxL2Concurrency: 6,
      l1: { strategy: "custom", provider: "codex", model: "gpt-5" },
      l2: { strategy: "inherit" },
    }),
    revision: "rev-1",
    saving: false,
    saveError: null,
    error: null,
    reload: async () => {},
    save: async () => true,
  };
  let rpcCallCount = 0;
  const stableRpc = async () => {
    rpcCallCount += 1;
    return {
      providers: [],
      selectedProvider: null,
      models: [],
      modes: [],
      controls: [],
      effectiveOptions: {},
      error: null,
    };
  };

  const mod = loadTsx("client/matter/settings-section.tsx", {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      Pressable: "Pressable",
      StyleSheet: { create: (v) => v, hairlineWidth: 1 },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useRpc: () => stableRpc,
      useSettings: () => settingsState,
      useTranslation: () => ({
        locale: "en",
        t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
      }),
    },
    "@getpaseo/plugin/client/ui": {
      SettingsCard: "SettingsCard",
      SettingsSection: "SettingsSection",
      SettingsSwitch: "SettingsSwitch",
      TextInput: "TextInput",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../../shared/matter-contracts": matterContracts,
    "../../shared/matter-settings": matterSettings,
    "../messages": { prismMessages },
    "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
    "./messages": { matterMessages: {} },
  });

  assert.deepEqual(
    mod.summarizeConcurrencyLimits(settingsState.values, "Unlimited", "en"),
    { l1: "2", l2: "6" },
  );
  assert.deepEqual(
    mod.summarizeOrchestrationModels(settingsState.values, "Inherit"),
    { l1: "codex/gpt-5", l2: "Inherit", customizedCount: 1 },
  );

  const renderNow = () =>
    renderer.render(
      renderer.jsx(mod.MatterOrchestrationSettingsSection, { theme: mockTheme, compact: false }),
    );

  try {
    let tree = renderNow();
    await flushMicrotasks();
    tree = renderNow();
    let nodes = collectNodes(tree);

    // Unified advanced drawer starts collapsed with live summary pill and zero provider RPC calls
    assert.ok(nodes.find((n) => n.props?.testID === "matter-advanced-group"));
    assert.equal(nodes.some((n) => n.props?.testID === "matter-advanced-body"), false);
    assert.equal(rpcCallCount, 0);
    assert.equal(
      textOf(nodes.find((n) => n.props?.testID === "matter-advanced-summary")),
      'orchestrationAdvancedSummary:{"l1":"2","l2":"6","models":"L1 codex/gpt-5"}',
    );

    // First expand -> body becomes visible with both concurrency & role models, triggers 1 lazy RPC
    nodes.find((n) => n.props?.testID === "matter-advanced-toggle").props.onPress();
    tree = renderNow();
    await flushMicrotasks();
    tree = renderNow();
    nodes = collectNodes(tree);
    assert.ok(nodes.find((n) => n.props?.testID === "matter-advanced-body"));
    assert.ok(nodes.find((n) => n.props?.testID === "matter-l1-concurrency-input"));
    assert.ok(nodes.find((n) => n.props?.testID === "matter-l2-concurrency-input"));
    assert.equal(rpcCallCount, 1);

    // Collapse -> body hides; expand back -> body reappears without duplicate RPC
    nodes.find((n) => n.props?.testID === "matter-advanced-toggle").props.onPress();
    tree = renderNow();
    assert.equal(collectNodes(tree).some((n) => n.props?.testID === "matter-advanced-body"), false);

    collectNodes(tree).find((n) => n.props?.testID === "matter-advanced-toggle").props.onPress();
    tree = renderNow();
    await flushMicrotasks();
    nodes = collectNodes(tree);
    assert.ok(nodes.find((n) => n.props?.testID === "matter-advanced-body"));
    assert.equal(rpcCallCount, 1);
  } finally {
    renderer.unmount();
  }
});
