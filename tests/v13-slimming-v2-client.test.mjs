import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import * as sdk from "@getpaseo/plugin";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { z } from "zod";
import { companionMessages } from "../client/companion/messages.ts";
import * as companionModel from "../client/companion/model.ts";
import { prismMessages } from "../client/messages.ts";
import { matterMessages } from "../client/matter/messages.ts";
import * as matterModel from "../client/matter/model.ts";
import { statusMessages } from "../client/status/messages.ts";
import * as statusModel from "../client/status/model.ts";
import * as chatTypographySettings from "../shared/chat-typography-settings.ts";
import * as matterContracts from "../shared/matter-contracts.ts";
import * as matterSettings from "../shared/matter-settings.ts";
import * as preferencesSettingsMod from "../shared/preferences-settings.ts";
import * as sidebarDisplay from "../shared/sidebar-display-settings.ts";
import {
  clearTranspileCache,
  collectText,
  createReactNativeStub,
  findAll,
  findByTestId,
  LIGHT_THEME,
  REPO_ROOT,
  transpileAndLoadModule,
} from "./_helpers/client-harness.mjs";

function flushMicrotasks() {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
}

function createTranslator(bundle, locale = "zh-CN") {
  const runtime = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe: () => () => {},
  });
  return (key, vars) => runtime.t(bundle, key, vars);
}

function depsChanged(prevDeps, nextDeps) {
  if (!prevDeps || !nextDeps) return true;
  if (prevDeps.length !== nextDeps.length) return true;
  for (let idx = 0; idx < nextDeps.length; idx += 1) {
    if (!Object.is(prevDeps[idx], nextDeps[idx])) return true;
  }
  return false;
}

function createTreeRenderer() {
  const instances = new Map();
  let active = null;
  let nextIdSeq = 0;
  let visitedKeys = new Set();

  const Fragment = Symbol("Fragment");
  const jsx = (type, props, key) => ({
    type,
    props: props ?? {},
    ...(key !== undefined ? { key } : {}),
  });

  const react = {
    Fragment,
    memo(component) {
      return component;
    },
    useId() {
      const inst = active;
      const idx = inst.cursor++;
      if (inst.hooks.length <= idx) {
        inst.hooks.push(`:id-${++nextIdSeq}:`);
      }
      return inst.hooks[idx];
    },
    useState(initial) {
      const inst = active;
      const idx = inst.cursor++;
      if (inst.hooks.length <= idx) {
        inst.hooks.push(typeof initial === "function" ? initial() : initial);
      }
      const setState = (next) => {
        if (inst.unmounted) return;
        const prev = inst.hooks[idx];
        inst.hooks[idx] = typeof next === "function" ? next(prev) : next;
      };
      return [inst.hooks[idx], setState];
    },
    useReducer(reducer, initialArg, init) {
      const [state, setState] = react.useState(() =>
        typeof init === "function" ? init(initialArg) : initialArg,
      );
      const dispatch = (action) => setState((prev) => reducer(prev, action));
      return [state, dispatch];
    },
    useRef(initial) {
      const inst = active;
      const idx = inst.cursor++;
      if (inst.hooks.length <= idx) {
        inst.hooks.push({ current: initial });
      }
      return inst.hooks[idx];
    },
    useEffect(fn, deps) {
      const inst = active;
      const idx = inst.cursor++;
      const prev = inst.hooks[idx];
      const changed = !prev || depsChanged(prev.deps, deps);
      if (!prev) {
        inst.hooks[idx] = { kind: "effect", deps, cleanup: undefined };
      }
      if (changed) {
        inst.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = fn();
          inst.hooks[idx] = {
            kind: "effect",
            deps,
            cleanup: typeof cleanup === "function" ? cleanup : undefined,
          };
        });
      }
    },
    useLayoutEffect(fn, deps) {
      return react.useEffect(fn, deps);
    },
    useMemo(fn, deps) {
      const inst = active;
      const idx = inst.cursor++;
      const prev = inst.hooks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = fn();
        inst.hooks[idx] = { kind: "memo", deps, value };
        return value;
      }
      return prev.value;
    },
    useCallback(fn, deps) {
      return react.useMemo(() => fn, deps);
    },
  };

  function cleanupInstance(inst) {
    inst.unmounted = true;
    for (const hook of inst.hooks) {
      if (hook && typeof hook === "object" && hook.kind === "effect" && typeof hook.cleanup === "function") {
        hook.cleanup();
      }
    }
  }

  function expandNode(node, path, effectsQueue) {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => expandNode(child, `${path}[${idx}]`, effectsQueue));
    }
    if (typeof node.type === "function") {
      const compName = node.type.name || "Fn";
      const keyPart = node.key !== undefined ? `#${String(node.key)}` : "";
      const instKey = `${path}/${compName}${keyPart}`;
      visitedKeys.add(instKey);
      let inst = instances.get(instKey);
      if (!inst || inst.Component !== node.type) {
        if (inst) cleanupInstance(inst);
        inst = {
          key: instKey,
          Component: node.type,
          hooks: [],
          cursor: 0,
          pendingEffects: [],
          unmounted: false,
        };
        instances.set(instKey, inst);
      }
      inst.cursor = 0;
      inst.pendingEffects = [];
      const prevActive = active;
      active = inst;
      let rendered;
      try {
        rendered = node.type(node.props ?? {});
      } finally {
        active = prevActive;
      }
      for (const effectFn of inst.pendingEffects.splice(0)) {
        effectsQueue.push(effectFn);
      }
      const expandedChild = expandNode(rendered, instKey, effectsQueue);
      return {
        type: compName,
        props: { ...(node.props ?? {}), children: expandedChild },
      };
    }
    if (node.props && "children" in node.props) {
      const nextChildren = expandNode(node.props.children, `${path}/${String(node.type)}`, effectsQueue);
      return {
        ...node,
        props: { ...node.props, children: nextChildren },
      };
    }
    return node;
  }

  function render(element) {
    visitedKeys = new Set();
    const effectsQueue = [];
    const tree = expandNode(element, "root", effectsQueue);
    for (const [key, inst] of Array.from(instances.entries())) {
      if (!visitedKeys.has(key)) {
        cleanupInstance(inst);
        instances.delete(key);
      }
    }
    for (const runEffect of effectsQueue) {
      runEffect();
    }
    return tree;
  }

  function unmount() {
    for (const inst of instances.values()) {
      cleanupInstance(inst);
    }
    instances.clear();
  }

  return {
    react,
    jsx,
    jsxs: jsx,
    Fragment,
    jsxRuntime: { jsx, jsxs: jsx, Fragment },
    render,
    unmount,
  };
}

function collectSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const absPath = join(dir, entry);
    const stat = statSync(absPath);
    if (stat.isDirectory()) {
      collectSourceFiles(absPath, out);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(absPath);
    }
  }
  return out;
}

// ============================================================================
// ① v1.2 → v1.3 老配置平滑升级 & 全仓仅 3 套 defineSettings 存储校验
// ============================================================================

test("① v1.2→v1.3 老配置平滑升级零 invalid、自动剥离废弃键，且全仓源码仅存 3 套 defineSettings", () => {
  const {
    defaultPreferences,
    extractChatTypographyPrefs,
    migratePreferences,
    preferencesSchema,
    preferencesSettings,
  } = preferencesSettingsMod;

  assert.equal(preferencesSettings.id, "preferences");
  assert.equal(preferencesSettings.scope, "device");
  assert.equal(preferencesSettings.version, 2);
  assert.equal("enableVisualReplies" in defaultPreferences, false);
  assert.equal("enableSubagentTree" in defaultPreferences, false);
  assert.deepEqual(defaultPreferences, {
    enableCompanion: true,
    enableSelectionBar: true,
    enableMatterBoard: true,
    chatTypographyEnabled: true,
    chatTypographyDensity: "efficient",
  });

  const legacyV12Doc = {
    enableCompanion: false,
    enableSelectionBar: true,
    enableMatterBoard: false,
    enableVisualReplies: false,
    enableSubagentTree: false,
    quietProcessRails: false,
    distinctLinks: false,
    compactUserBubble: false,
    compactTablesAndCode: false,
    unknownExtraField: { nested: true },
  };

  const migratedV12 = migratePreferences(legacyV12Doc);
  assert.deepEqual(migratedV12, {
    enableCompanion: false,
    enableSelectionBar: true,
    enableMatterBoard: false,
    chatTypographyEnabled: true,
    chatTypographyDensity: "efficient",
  });
  assert.equal("enableVisualReplies" in migratedV12, false);
  assert.equal("enableSubagentTree" in migratedV12, false);
  assert.equal("quietProcessRails" in migratedV12, false);

  const parsedV12 = preferencesSchema.safeParse(legacyV12Doc);
  assert.equal(parsedV12.success, true, "preferencesSchema.safeParse 遇到 v1.2 老键不得报 invalid");
  assert.deepEqual(parsedV12.data, migratedV12);

  const corruptedDoc = {
    enableCompanion: "yes",
    enableSelectionBar: 0,
    enableMatterBoard: null,
    enableVisualReplies: false,
    enableSubagentTree: "off",
    chatTypographyEnabled: "invalid",
    chatTypographyDensity: "ultra-wide",
  };
  const migratedCorrupted = migratePreferences(corruptedDoc);
  assert.deepEqual(migratedCorrupted, defaultPreferences);
  assert.equal(preferencesSchema.safeParse(migratedCorrupted).success, true);

  for (const invalidRoot of [null, undefined, [], "broken", 42]) {
    assert.deepEqual(migratePreferences(invalidRoot), defaultPreferences);
  }

  const customV2 = migratePreferences({
    enableCompanion: true,
    enableSelectionBar: false,
    enableMatterBoard: true,
    enableVisualReplies: false,
    enableSubagentTree: false,
    chatTypographyEnabled: false,
    chatTypographyDensity: "tight",
  });
  assert.deepEqual(customV2, {
    enableCompanion: true,
    enableSelectionBar: false,
    enableMatterBoard: true,
    chatTypographyEnabled: false,
    chatTypographyDensity: "tight",
  });
  assert.deepEqual(extractChatTypographyPrefs(customV2), {
    enabled: false,
    density: "tight",
  });

  const sourceFiles = [
    join(REPO_ROOT, "index.client.tsx"),
    join(REPO_ROOT, "index.server.ts"),
    ...collectSourceFiles(join(REPO_ROOT, "shared")),
    ...collectSourceFiles(join(REPO_ROOT, "client")),
    ...collectSourceFiles(join(REPO_ROOT, "server")),
  ];
  const defineSettingsHits = [];
  for (const absPath of sourceFiles) {
    const content = readFileSync(absPath, "utf8");
    const matches = content.match(/\bdefineSettings\s*\(/g);
    if (matches) {
      defineSettingsHits.push({
        file: relative(REPO_ROOT, absPath).split("\\").join("/"),
        count: matches.length,
      });
    }
  }
  const totalCount = defineSettingsHits.reduce((sum, hit) => sum + hit.count, 0);
  assert.equal(totalCount, 3, `全仓源码仅允许 3 处 defineSettings(，实际: ${JSON.stringify(defineSettingsHits)}`);
  assert.deepEqual(
    defineSettingsHits.map((hit) => hit.file).sort(),
    [
      "shared/matter-settings.ts",
      "shared/preferences-settings.ts",
      "shared/sidebar-display-settings.ts",
    ],
  );
  assert.deepEqual(
    [
      preferencesSettingsMod.preferencesSettings.id,
      sidebarDisplay.sidebarDisplaySettings.id,
      matterSettings.matterOrchestrationSettings.id,
    ].sort(),
    ["matter-orchestration", "preferences", "sidebar_display"],
  );
});

// ============================================================================
// ② enableSelectionBar 独立开关与关闭旁聊行为
// ============================================================================

test("② enableSelectionBar 与 enableCompanion 解耦：设置页独立可点、桌面划词栏与移动端快捷引用照常工作且隐藏问旁聊", async () => {
  {
    const renderer = createTreeRenderer();
    const prefSaves = [];
    let prefState = {
      status: "ready",
      revision: "p1",
      saving: false,
      saveError: null,
      values: {
        ...preferencesSettingsMod.defaultPreferences,
        enableCompanion: false,
        enableSelectionBar: true,
      },
      reload: async () => {},
      save: async (values, revision) => {
        prefSaves.push({ values, revision });
        prefState = { ...prefState, values, revision: `p${prefSaves.length + 1}` };
        return true;
      },
    };
    const orchState = {
      status: "ready",
      revision: "o1",
      saving: false,
      saveError: null,
      values: { ...matterSettings.DEFAULT_MATTER_ORCHESTRATION_SETTINGS },
      reload: async () => {},
      save: async () => true,
    };

    const settingsMod = transpileAndLoadModule(
      "client/settings.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: renderer.react,
        "react/jsx-runtime": renderer.jsxRuntime,
        "react-native": createReactNativeStub({ os: "web" }),
        "@getpaseo/plugin/client": {
          useSettings: (def) => (def?.id === "matter-orchestration" ? orchState : prefState),
          useTranslation: () => ({ t: (key) => key }),
        },
        "@getpaseo/plugin/client/ui": {
          ScrollView: "ScrollView",
          SettingsCard: "SettingsCard",
          SettingsSection: "SettingsSection",
          SettingsSwitch: "SettingsSwitch",
          useToast: () => ({ show() {}, error() {} }),
        },
        "../shared/matter-settings": matterSettings,
        "../shared/preferences-settings": preferencesSettingsMod,
        "./chat-typography-bridge": { useSyncChatTypography() {} },
        "./matter/settings-section": { MatterOrchestrationSettingsSection: "MatterOrchestrationSettingsSection" },
        "./messages": { prismMessages },
        "./ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
      },
      { useCache: false },
    );

    const renderScreen = () =>
      renderer.render(
        renderer.jsx(settingsMod.CompanionSettingsScreen, {
          theme: LIGHT_THEME,
          layout: { platform: "web", compact: false },
        }),
      );

    let tree = renderScreen();
    const sideSwitch = findAll(tree, (node) => node.type === "SettingsSwitch" && node.props?.label === "sideSetting")[0];
    const selSwitch = findAll(tree, (node) => node.type === "SettingsSwitch" && node.props?.label === "selectionSetting")[0];
    assert.equal(sideSwitch.props.value, false);
    assert.equal(selSwitch.props.value, true);
    assert.equal(selSwitch.props.disabled, false, "关闭旁聊后划词引用开关必须保持可用");

    selSwitch.props.onValueChange(false);
    tree = renderScreen();
    await flushMicrotasks();
    tree = renderScreen();
    assert.equal(prefSaves.length, 1);
    assert.equal(prefSaves[0].values.enableCompanion, false);
    assert.equal(prefSaves[0].values.enableSelectionBar, false);

    renderer.unmount();
  }

  {
    const renderer = createTreeRenderer();
    const overlaySubs = [];
    const stagedQuotes = [];
    let forkedSideChats = 0;
    let dismissedCount = 0;
    const toasts = [];
    const prefs = {
      ...preferencesSettingsMod.defaultPreferences,
      enableCompanion: false,
      enableSelectionBar: true,
    };

    const mainAgent = {
      id: "agent-main",
      hostId: "host-1",
      workspaceId: "ws-1",
      title: "Main Thread",
      ref: { hostId: "host-1", id: "agent-main" },
      metadata: {},
      labels: {},
      background: false,
    };

    const selectionBarMod = transpileAndLoadModule(
      "client/companion/selection-bar.tsx",
      {
        react: renderer.react,
        "react/jsx-runtime": renderer.jsxRuntime,
        "react-native": createReactNativeStub({ os: "web" }),
        "@getpaseo/plugin/client": {
          useAgent: (_id, selector) => selector(mainAgent),
          usePaseo: () => ({
            agents: {
              ref: () => ({
                timeline: { refetch: async () => ({ entries: [] }) },
              }),
            },
          }),
          useTranslation: () => ({ t: createTranslator(companionMessages, "zh-CN") }),
        },
        "@getpaseo/plugin/client/ui": {
          Icon: "Icon",
          useToast: () => ({
            show: (msg, opts) => toasts.push({ msg, opts }),
            error: (msg) => toasts.push({ level: "error", msg }),
          }),
        },
        "../../shared/contracts": { forkQuoteKey: "forkQuote" },
        "../host-compat/selection-overlay": {
          subscribeSelectionOverlay: (opts) => {
            overlaySubs.push(opts);
            return {
              updateAppearance() {},
              dismiss() {
                dismissedCount += 1;
              },
              dispose() {},
            };
          },
        },
        "../icons": { companionIcons: { quote: "q", note: "n", sideChat: "s", close: "x" } },
        "../settings": { useCompanionPreferences: () => prefs },
        "../ui-kit": { captionStyle: () => ({}) },
        "./messages": { companionMessages },
        "./model": companionModel,
        "./pending-quotes": {
          quoteAttachmentParams: (_composers, target, item) => ({ target, item }),
          quoteMarkerPrefix: ({ hostId, workspaceId, agentId }) => `prism-marker:${hostId}:${workspaceId}:${agentId}:`,
        },
        "./selection": { selectionSeq: () => null, uniqueQuoteSeq: () => null },
        "./quote-attachment": {
          stageQuoteToComposer: (payload) => {
            stagedQuotes.push(payload);
            return "attached";
          },
        },
        "./pill": {
          createForkedSideChat: async () => {
            forkedSideChats += 1;
            return { id: "side-unexpected" };
          },
          focusComposer: async () => {},
          openSideChatInExplorer() {},
        },
      },
      { useCache: false },
    );

    const tZh = createTranslator(companionMessages, "zh-CN");
    const SelectionCiteFooter = selectionBarMod.createSelectionCiteFooter({
      i18n: { t: (_bundle, key, vars) => tZh(key, vars) },
      composers: () => [],
      workspaceLayout: () => ({}),
    });

    const tree = renderer.render(
      renderer.jsx(SelectionCiteFooter, {
        agentId: "agent-main",
        host: { id: "host-1" },
        theme: LIGHT_THEME,
        layout: { platform: "web", compact: false },
      }),
    );

    assert.ok(tree, "关闭旁聊但开启划词栏时 SelectionCiteFooter 必须仍挂载 marker 节点");
    const markerView = findAll(
      tree,
      (node) =>
        node.type === "View" &&
        typeof node.props?.nativeID === "string" &&
        node.props.nativeID.startsWith("prism-marker:host-1:ws-1:agent-main:"),
    )[0];
    assert.ok(markerView, "应渲染带 markerId 的 View 容器");
    assert.equal(overlaySubs.length, 1, "应正常注册 selectionOverlay");
    assert.equal(overlaySubs[0].markerId, markerView.props.nativeID);
    assert.equal(overlaySubs[0].canAskSideChat(), false, "关闭旁聊时 canAskSideChat() 必须返回 false（仅隐藏问旁聊）");
    assert.ok(dismissedCount >= 1);

    overlaySubs[0].onQuote("核心结论段落", "请补充边界说明");
    assert.equal(stagedQuotes.length, 1);
    assert.equal(stagedQuotes[0].item.quote, "核心结论段落");
    assert.equal(stagedQuotes[0].item.note, "请补充边界说明");

    overlaySubs[0].onAskSideChat("核心结论段落", 3);
    await flushMicrotasks();
    assert.equal(forkedSideChats, 0);

    renderer.unmount();
  }

  {
    const renderer = createTreeRenderer();
    const stagedQuotes = [];
    let prefs = {
      ...preferencesSettingsMod.defaultPreferences,
      enableCompanion: false,
      enableSelectionBar: true,
    };
    const mainAgent = {
      id: "agent-mobile",
      hostId: "host-1",
      workspaceId: "ws-1",
      title: "Mobile Main",
      ref: { hostId: "host-1", id: "agent-mobile" },
      metadata: {},
      labels: {},
      background: false,
    };
    const assistantTimeline = {
      entries: [
        {
          seq: 10,
          item: {
            type: "assistant_message",
            text: "## 核心结论\n\n第一段结论内容用于测试快捷引用与批注。",
          },
        },
      ],
    };
    const paseoStub = {
      agents: {
        ref: () => ({
          timeline: { refetch: async () => assistantTimeline },
        }),
      },
    };

    const quickQuoteMod = transpileAndLoadModule(
      "client/companion/quick-quote.tsx",
      {
        react: renderer.react,
        "react/jsx-runtime": renderer.jsxRuntime,
        "react-native": createReactNativeStub({ os: "ios" }),
        "@getpaseo/plugin/client": {
          useAgent: (_id, selector) => selector(mainAgent),
          usePaseo: () => paseoStub,
          useTranslation: () => ({ t: createTranslator(companionMessages, "zh-CN") }),
        },
        "@getpaseo/plugin/client/ui": {
          Icon: "Icon",
          ScrollView: "ScrollView",
          useToast: () => ({ show() {}, error() {} }),
        },
        "../icons": { companionIcons: { quote: "q", note: "n", sideChat: "s" } },
        "../monospace-font": { MONOSPACE_FONT_FAMILY: "Menlo" },
        "../settings": { useCompanionPreferences: () => prefs },
        "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
        "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
        "./messages": { companionMessages },
        "./model": companionModel,
        "./pending-quotes": {
          quoteAttachmentParams: (_composers, target, item) => ({ target, item }),
        },
        "./pill": {
          createForkedSideChat: async () => ({ id: "s1" }),
          focusComposer: async () => {},
          openSideChatInExplorer() {},
        },
        "./quote-attachment": {
          stageQuoteToComposer: (payload) => {
            stagedQuotes.push(payload);
            return "attached";
          },
        },
      },
      { useCache: false },
    );

    const tZh = createTranslator(companionMessages, "zh-CN");
    const QuickQuotePill = quickQuoteMod.createQuickQuotePill({
      i18n: { t: (_bundle, key, vars) => tZh(key, vars) },
      composers: () => [],
      workspaceLayout: () => ({}),
    });

    let PopoverComp = null;
    const pillTree = renderer.render(
      renderer.jsx(QuickQuotePill, {
        agentId: "agent-mobile",
        workspaceId: "ws-1",
        host: { id: "host-1" },
        theme: LIGHT_THEME,
        layout: { platform: "ios", compact: true },
        openPopover: (spec) => {
          PopoverComp = spec.Component ?? spec;
        },
      }),
    );
    const pillNode = findAll(pillTree, (node) => node.type === "StatusComposerPill")[0];
    assert.ok(pillNode, "enableCompanion=false, enableSelectionBar=true 时移动端 QuickQuotePill 必须正常展示");
    pillNode.props.onPress();
    assert.equal(typeof PopoverComp, "function");

    renderer.unmount();
    const renderPopover = () =>
      renderer.render(
        renderer.jsx(PopoverComp, {
          agentId: "agent-mobile",
          workspaceId: "ws-1",
          host: { id: "host-1" },
          theme: LIGHT_THEME,
          layout: { platform: "ios", compact: true },
          close() {},
        }),
      );

    let popTree = renderPopover();
    await flushMicrotasks();
    popTree = renderPopover();

    assert.ok(findByTestId(popTree, "companion-quick-quote-popover"));
    const stageBtns = findAll(popTree, (node) => String(node.props?.testID ?? "").startsWith("companion-quick-quote-stage-"));
    const annotateBtns = findAll(popTree, (node) => String(node.props?.testID ?? "").startsWith("companion-quick-quote-annotate-"));
    const sideBtnsWhenOff = findAll(popTree, (node) => String(node.props?.testID ?? "").startsWith("companion-quick-quote-side-"));
    assert.ok(stageBtns.length >= 1, "应展示引用按钮");
    assert.ok(annotateBtns.length >= 1, "应展示批注按钮");
    assert.equal(sideBtnsWhenOff.length, 0, "关闭旁聊时必须隐藏所有 companion-quick-quote-side-* 问旁聊按钮");

    stageBtns[0].props.onPress();
    assert.equal(stagedQuotes.length, 1);

    annotateBtns[0].props.onPress();
    popTree = renderPopover();
    const noteInput = findAll(popTree, (node) => String(node.props?.testID ?? "").startsWith("companion-quick-quote-note-input-"))[0];
    assert.ok(noteInput);
    noteInput.props.onChangeText("移动端批注");
    popTree = renderPopover();
    findAll(popTree, (node) => String(node.props?.testID ?? "").startsWith("companion-quick-quote-note-submit-"))[0].props.onPress();
    assert.equal(stagedQuotes.length, 2);
    assert.equal(stagedQuotes[1].item.note, "移动端批注");

    prefs = { ...prefs, enableCompanion: true };
    popTree = renderPopover();
    const sideBtnsWhenOn = findAll(popTree, (node) => String(node.props?.testID ?? "").startsWith("companion-quick-quote-side-"));
    assert.ok(sideBtnsWhenOn.length >= 1, "开启旁聊后应恢复展示 companion-quick-quote-side-*");

    renderer.unmount();
  }

  clearTranspileCache();
});

// ============================================================================
// ③ enableVisualReplies Host 单一真源
// ============================================================================

test("③ enableVisualReplies 收敛为 Host 单一真源：设置页直写 matter-orchestration，VisualReplyCard / /visual / /visual-demo 全链路跟随", async () => {
  const renderer = createTreeRenderer();
  const prefSaves = [];
  const orchSaves = [];
  let prefState = {
    status: "ready",
    revision: "p1",
    saving: false,
    saveError: null,
    values: { ...preferencesSettingsMod.defaultPreferences },
    reload: async () => {},
    save: async (values, revision) => {
      prefSaves.push({ values, revision });
      prefState = { ...prefState, values, revision: `p${prefSaves.length + 1}` };
      return true;
    },
  };
  let orchState = {
    status: "ready",
    revision: "o1",
    saving: false,
    saveError: null,
    values: { ...matterSettings.DEFAULT_MATTER_ORCHESTRATION_SETTINGS, enableVisualReplies: true },
    reload: async () => {},
    save: async (values, revision) => {
      orchSaves.push({ values, revision });
      orchState = { ...orchState, values, revision: `o${orchSaves.length + 1}` };
      return true;
    },
  };

  const settingsMod = transpileAndLoadModule(
    "client/settings.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: renderer.react,
      "react/jsx-runtime": renderer.jsxRuntime,
      "react-native": createReactNativeStub({ os: "web" }),
      "@getpaseo/plugin/client": {
        useSettings: (def) => (def?.id === "matter-orchestration" ? orchState : prefState),
        useTranslation: () => ({ t: (key) => key }),
      },
      "@getpaseo/plugin/client/ui": {
        ScrollView: "ScrollView",
        SettingsCard: "SettingsCard",
        SettingsSection: "SettingsSection",
        SettingsSwitch: "SettingsSwitch",
        useToast: () => ({ show() {}, error() {} }),
      },
      "../shared/matter-settings": matterSettings,
      "../shared/preferences-settings": preferencesSettingsMod,
      "./chat-typography-bridge": { useSyncChatTypography() {} },
      "./matter/settings-section": { MatterOrchestrationSettingsSection: "MatterOrchestrationSettingsSection" },
      "./messages": { prismMessages },
      "./ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
    },
    { useCache: false },
  );

  const renderSettings = () =>
    renderer.render(
      renderer.jsx(settingsMod.CompanionSettingsScreen, {
        theme: LIGHT_THEME,
        layout: { platform: "web", compact: false },
      }),
    );

  let settingsTree = renderSettings();
  assert.equal(findByTestId(settingsTree, "settings-visual-mirror-error"), null);
  assert.equal(findByTestId(settingsTree, "settings-visual-mirror-retry"), null);
  const visualSwitch = findAll(settingsTree, (node) => node.type === "SettingsSwitch" && node.props?.label === "visualSetting")[0];
  assert.equal(visualSwitch.props.value, true);

  visualSwitch.props.onValueChange(false);
  settingsTree = renderSettings();
  await flushMicrotasks();
  settingsTree = renderSettings();
  assert.equal(orchSaves.length, 1);
  assert.equal(orchSaves[0].values.enableVisualReplies, false);
  assert.equal(prefSaves.length, 0, "切换 visualSetting 严禁触发 preferences.save");
  assert.equal(settingsMod.getLatestVisualRepliesEnabled(), false);

  const timelineRenderers = new Map();
  const slashCommands = new Map();
  const noopCleanup = () => () => {};
  const client = {
    i18n: { locale: "zh-CN", t: (_bundle, key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key) },
    composers: () => [],
    sidebarView: { selectDefault() {}, toggle: async () => {} },
    addSettingsScreen: noopCleanup,
    addAttachmentSource: noopCleanup,
    addComposerPillItem: noopCleanup,
    addWorkspacePanel: noopCleanup,
    addCommandCenterItem: noopCleanup,
    addSidebarView: noopCleanup,
    addWorkspaceRowBadgeItem: noopCleanup,
    addChatFooterItem: noopCleanup,
    addTimelineTransformer: noopCleanup,
    addTimelineRenderer: (entry) => {
      timelineRenderers.set(entry.kind, entry);
      return () => {};
    },
    addSlashCommand: (entry) => {
      slashCommands.set(entry.name, entry);
      return () => {};
    },
    addAction: noopCleanup,
    addKeybinding: noopCleanup,
  };
  const noopFactory = () => () => null;
  const indexMod = transpileAndLoadModule(
    "index.client.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: renderer.react,
      "react/jsx-runtime": renderer.jsxRuntime,
      "./client/settings": settingsMod,
      "./client/chat-typography-bridge": { ChatTypographyBridge: "MockChatTypographyBridge" },
      "./client/native-chat-renderer": {
        denseAssistantMessageKind: "prism-dense-assistant-message",
        denseAssistantMessageSchema: z.object({ text: z.string() }),
        denseAssistantMessageVersion: 1,
        getNativeChatTypographyResolvedEnabled: () => null,
        getRuntimePlatformOs: () => "web",
        NativeChatTypographySync: "NativeChatTypographySync",
        NativeDenseAssistantMessage: "NativeDenseAssistantMessage",
        shouldTransformNativeAssistantMessage: () => false,
        subscribeNativeChatTypographyEnabled: () => () => {},
      },
      "./client/host-compat": { installHostCompat: () => () => {} },
      "./client/icons": { companionIcons: {} },
      "./client/messages": { prismMessages },
      "./client/companion/messages": { citeAttachmentSource: {}, companionMessages },
      "./client/companion/model": { canDispatchFromAgent: () => true },
      "./client/companion/pill": {
        canLaunchSideChat: () => true,
        createSideChatBringBackPill: noopFactory,
        createSideChatComposerPill: noopFactory,
        focusComposer: async () => {},
        openSideChatInExplorer() {},
        resolveOrCreateSideChat: async () => ({ id: "s1", reused: false, handle: { send: async () => {} } }),
        showCompanionInfoToast() {},
      },
      "./client/companion/quote-format": { parseQuotedUserMessage: () => null },
      "./client/companion/quote-pill": { createPendingQuotesPill: noopFactory },
      "./client/companion/quick-quote": { createQuickQuotePill: noopFactory },
      "./client/companion/quoted-user-message": { QuotedUserMessageCard: "QuotedUserMessageCard" },
      "./client/companion/selection-bar": { createSelectionCiteFooter: noopFactory },
      "./client/matter/board-panel": { createMatterBoardPanel: noopFactory },
      "./client/matter/completion-card": { createSubagentResultCard: noopFactory },
      "./client/matter/open-agent": { healLegacyCompanionTabs() {} },
      "./client/matter/pill": { createMatterBoardComposerPill: noopFactory },
      "./client/matter/subagent-tree": { createMatterSubagentTreeFooter: noopFactory },
      "./client/matter/subrepo-diff-panel": {
        SUBREPO_DIFF_PANEL_ID: "subrepo-diff",
        createSubrepoDiffPanel: noopFactory,
        subrepoDiffPanelParamsSchema: z.object({}).passthrough(),
      },
      "./client/status/sidebar-view": { createStatusFlowSidebarView: noopFactory },
      "./client/status/workspace-badge": { CompanionWorkspaceStatusBadge: "Badge" },
      "./client/visual/card": {
        VisualReplyCard: "VisualReplyCard",
        createVisualDemo: () => ({
          title: "Demo Visual",
          subtitle: "Theme-aware SVG",
          html: "<div>demo</div>",
        }),
      },
    },
    { useCache: false, autoResolveRelative: true },
  );

  const dispose = indexMod.default(client);
  const visualRenderer = timelineRenderers.get("visual-reply");
  const visualCmd = slashCommands.get("visual");
  const demoCmd = slashCommands.get("visual-demo");
  assert.ok(visualRenderer && visualCmd && demoCmd, "/visual、/visual-demo 与 VisualReplyCard 均应注册");

  assert.equal(visualRenderer.Component({ item: { data: {} } }), null);
  await assert.rejects(
    visualCmd.onSubmit({ agent: { id: "a1" }, args: "架构图", paseo: { agents: { ref: () => ({ send: async () => {} }) } } }),
    /visualDisabled/,
  );
  await assert.rejects(
    demoCmd.onSubmit({ agent: { id: "a1" }, args: "", rpc: async () => {} }),
    /visualDisabled/,
  );

  orchState = {
    ...orchState,
    values: { ...orchState.values, enableVisualReplies: true },
    revision: "o3",
  };
  const renderedCard = visualRenderer.Component({ item: { data: { title: "Chart" } } });
  assert.equal(renderedCard.type, "VisualReplyCard");

  const sentPrompts = [];
  await visualCmd.onSubmit({
    agent: { id: "a1" },
    args: "并发耗时对比",
    paseo: { agents: { ref: () => ({ send: async (text) => sentPrompts.push(text) }) } },
  });
  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0], /visualPrompt.*并发耗时对比/);

  const rpcPayloads = [];
  await demoCmd.onSubmit({
    agent: { id: "a1" },
    args: "自定义演示标题",
    rpc: async (_contract, payload) => {
      rpcPayloads.push(payload);
    },
  });
  assert.equal(rpcPayloads.length, 1);
  assert.deepEqual(rpcPayloads[0], {
    title: "自定义演示标题",
    subtitle: "Theme-aware SVG",
    html: "<div>demo</div>",
    agentId: "a1",
    height: 230,
  });

  dispose();
  renderer.unmount();
  clearTranspileCache();
});

// ============================================================================
// ④ 侧栏顶栏显示设置弹窗预设与 13 字段折叠抽屉
// ============================================================================

test("④ 侧栏顶栏显示设置弹窗：3 档预设/已自定义/恢复默认保留筛选态，13 字段默认折叠并精准计数且支持展开勾选", async () => {
  const renderer = createTreeRenderer();
  const displaySaves = [];
  let displayState = {
    status: "ready",
    revision: "d1",
    saving: false,
    saveError: null,
    values: {
      ...sidebarDisplay.defaultSidebarDisplayPrefs,
      hostFilter: "remote-host-9",
      projFilter: "proj-alpha",
    },
    reload: async () => {},
    save: async (values, revision) => {
      displaySaves.push({ values, revision });
      displayState = {
        ...displayState,
        values,
        revision: `d${displaySaves.length + 1}`,
      };
      return true;
    },
  };

  const tZh = createTranslator(statusMessages, "zh-CN");
  const ModalStub = Object.assign("Modal", { Content: "Modal.Content" });
  const sidebarMod = transpileAndLoadModule(
    "client/status/sidebar-view.tsx",
    {
      react: renderer.react,
      "react/jsx-runtime": renderer.jsxRuntime,
      "react-native": createReactNativeStub({ os: "web" }),
      "@getpaseo/plugin/client": {
        openExternalUrl() {},
        useSettings: () => displayState,
        useHosts: () => [{ serverId: "h1", label: "Local" }],
        usePaseo: () => ({}),
        useRpc: () => async () => ({ ok: true }),
        useTranslation: () => ({ locale: "zh-CN", t: tZh }),
        useAgents: () => [],
        useWorkspace: () => null,
        useProject: () => null,
        useProjects: () => [],
        useWorkspaceLayout: () => null,
        useWorkspaces: () => [],
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        Modal: ModalStub,
        ProjectIcon: "ProjectIcon",
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({ show() {}, error() {} }),
      },
      "../../shared/matter-contracts": matterContracts,
      "../companion/model": { sideChatSource: () => null },
      "../icons": { companionIcons: {} },
      "../settings": {
        useCompanionPreferences: () => preferencesSettingsMod.defaultPreferences,
      },
      "../ui-kit": { CompactButton: "CompactButton", headingStyle: () => ({}), captionStyle: () => ({}) },
      "../matter/board-store": {
        getCachedWorkspaceBoardSnapshot: () => null,
        useCachedWorkspaceBoardSnapshot: () => null,
      },
      "../matter/global-inbox-store": {
        GlobalInboxDriver: () => null,
        getGlobalWorkspaceSignal: () => null,
        summarizeGlobalWorkspaceSignal: () => null,
        useGlobalWorkspaceSignal: () => null,
        useMultiHostGlobalInbox: () => ({ entries: [], loading: false }),
      },
      "../matter/model": matterModel,
      "../matter/permission-rpc": { respondPermissionViaBoardRpc: async () => ({ ok: true }) },
      "./comet-border": {
        CometCardFrame: "CometCardFrame",
        isDarkTheme: () => false,
        statusSurfaceColors: () => ({
          backgroundColor: "#fff",
          solidBackgroundColor: "#fff",
          borderColor: "#ddd",
          accentColor: "#2563eb",
          barColor: "#2563eb",
        }),
      },
      "./display-prefs": sidebarDisplay,
      "./messages": { statusMessages },
      "./model": statusModel,
      "./runtime-parser": {
        formatWorkspaceChecks: () => "",
        formatWorkspacePr: () => "",
        formatWorkspaceServices: () => "",
      },
      "./unread-tracker": {
        explorerAgentId: () => null,
        isSideChatUnread: () => false,
        markSideChatViewed() {},
        useSideChatObservations() {},
        useSideChatUnreadVersion: () => 0,
      },
      "./workspace-runtime": { useWorkspaceRuntimeMap: () => ({}) },
    },
    { useCache: false },
  );

  const SidebarView = sidebarMod.createStatusFlowSidebarView(async () => {});
  const renderSidebar = () =>
    renderer.render(
      renderer.jsx(SidebarView, {
        theme: LIGHT_THEME,
        layout: { platform: "web", compact: false },
        active: { workspace: null },
        navigation: { openWorkspace() {}, openProject() {} },
      }),
    );

  let tree = renderSidebar();
  const displayBtn = findByTestId(tree, "status-sidebar-display-btn");
  assert.ok(displayBtn);
  displayBtn.props.onPress();
  tree = renderSidebar();

  const modal = findAll(tree, (node) => node.type === ModalStub)[0];
  assert.ok(modal);
  assert.equal(modal.props.open, true);

  assert.equal(findByTestId(tree, "sidebar-display-preset-standard").props.active, true);
  assert.equal(findByTestId(tree, "sidebar-display-preset-compact").props.active, false);
  assert.equal(findByTestId(tree, "sidebar-display-preset-full").props.active, false);
  assert.equal(findByTestId(tree, "sidebar-display-preset-custom"), null);
  assert.equal(findByTestId(tree, "sidebar-display-preset-reset").props.disabled, true);
  assert.equal(findByTestId(tree, "sidebar-display-fields-body"), null, "13 个低频字段默认必须折叠");
  assert.equal(
    collectText(findByTestId(tree, "sidebar-display-fields-toggle")),
    "自定义卡片字段（已开 9 / 13 项）展开",
  );

  findByTestId(tree, "sidebar-display-preset-compact").props.onPress();
  await flushMicrotasks();
  tree = renderSidebar();
  assert.equal(displaySaves.length, 1);
  assert.equal(displaySaves[0].values.hostFilter, "remote-host-9");
  assert.equal(displaySaves[0].values.projFilter, "proj-alpha");
  assert.equal(displaySaves[0].values.runningEffect, "subtle");
  assert.equal(findByTestId(tree, "sidebar-display-preset-compact").props.active, true);
  assert.equal(findByTestId(tree, "sidebar-display-preset-reset").props.disabled, false);
  assert.equal(
    collectText(findByTestId(tree, "sidebar-display-fields-toggle")),
    "自定义卡片字段（已开 3 / 13 项）展开",
  );

  findByTestId(tree, "sidebar-display-preset-full").props.onPress();
  await flushMicrotasks();
  tree = renderSidebar();
  assert.equal(displaySaves.length, 2);
  assert.equal(displaySaves[1].values.hostFilter, "remote-host-9");
  assert.equal(displaySaves[1].values.projFilter, "proj-alpha");
  assert.equal(
    collectText(findByTestId(tree, "sidebar-display-fields-toggle")),
    "自定义卡片字段（已开 13 / 13 项）展开",
  );

  findByTestId(tree, "sidebar-display-fields-toggle").props.onPress();
  tree = renderSidebar();
  const fieldsBody = findByTestId(tree, "sidebar-display-fields-body");
  assert.ok(fieldsBody, "点击 sidebar-display-fields-toggle 后必须展开字段抽屉");
  const checkboxes = findAll(fieldsBody, (node) => node.type === "Pressable" && node.props?.accessibilityRole === "checkbox");
  assert.equal(checkboxes.length, 13, "展开后必须渲染全部 13 个卡片字段 checkbox");
  assert.ok(checkboxes.every((cb) => cb.props.accessibilityState?.checked === true));

  checkboxes[0].props.onPress();
  await flushMicrotasks();
  tree = renderSidebar();
  assert.equal(displaySaves.length, 3);
  assert.equal(displaySaves[2].values.branch, false);
  assert.equal(displaySaves[2].values.hostFilter, "remote-host-9");
  assert.equal(displaySaves[2].values.projFilter, "proj-alpha");
  assert.ok(findByTestId(tree, "sidebar-display-preset-custom"), "偏离 3 档预设后必须显示「已自定义」徽标");
  assert.equal(collectText(findByTestId(tree, "sidebar-display-preset-custom")), "已自定义");
  assert.equal(
    collectText(findByTestId(tree, "sidebar-display-fields-toggle")),
    "自定义卡片字段（已开 12 / 13 项）收起",
  );

  findByTestId(tree, "sidebar-display-preset-reset").props.onPress();
  await flushMicrotasks();
  tree = renderSidebar();
  assert.equal(displaySaves.length, 4);
  assert.equal(displaySaves[3].values.hostFilter, "remote-host-9");
  assert.equal(displaySaves[3].values.projFilter, "proj-alpha");
  assert.equal(findByTestId(tree, "sidebar-display-preset-standard").props.active, true);
  assert.equal(findByTestId(tree, "sidebar-display-preset-custom"), null);
  assert.equal(findByTestId(tree, "sidebar-display-preset-reset").props.disabled, true);

  renderer.unmount();
  clearTranspileCache();
});

// ============================================================================
// ⑤ 高级编排抽屉懒加载、动态摘要与扁平化直出
// ============================================================================

test("⑤ 高级编排抽屉：默认折叠零 RPC、摘要格式 L1 X · L2 Y · 模型摘要、首次展开仅 1 次 RPC、custom 直出全量模型无二次折叠", async () => {
  const renderer = createTreeRenderer();
  const rpcCalls = [];
  const tenModels = Array.from({ length: 10 }, (_, idx) => ({
    id: `model-${idx + 1}`,
    label: `Model ${idx + 1}`,
    thinkingOptions: idx === 0 ? [{ id: "high", label: "High" }] : [],
    defaultThinkingOptionId: null,
  }));

  let orchState = {
    status: "ready",
    revision: "o1",
    saving: false,
    saveError: null,
    values: matterSettings.normalizeOrchestrationSettings({
      enableOrchestration: true,
      maxL1Concurrency: 2,
      maxL2Concurrency: 0,
      l1: { strategy: "custom", provider: "codex", model: "model-1" },
      l2: { strategy: "inherit" },
    }),
    reload: async () => {},
    save: async (values) => {
      orchState = { ...orchState, values, revision: `${orchState.revision}+` };
      return true;
    },
  };

  const stableRpc = async (input = {}) => {
    rpcCalls.push(input);
    if (!input.provider) {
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
    return {
      providers: [],
      selectedProvider: input.provider,
      models: tenModels,
      modes: [{ id: "code", label: "Code" }],
      controls: [],
      effectiveOptions: {},
      error: null,
    };
  };

  const tPrismZh = createTranslator(prismMessages, "zh-CN");
  const tMatterZh = createTranslator(matterMessages, "zh-CN");
  const sectionMod = transpileAndLoadModule(
    "client/matter/settings-section.tsx",
    {
      react: renderer.react,
      "react/jsx-runtime": renderer.jsxRuntime,
      "react-native": createReactNativeStub({ os: "web" }),
      "@getpaseo/plugin/client": {
        useRpc: () => stableRpc,
        useSettings: () => orchState,
        useTranslation: (bundle) => ({
          locale: "zh-CN",
          t: bundle === prismMessages ? tPrismZh : tMatterZh,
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
      "./messages": { matterMessages },
    },
    { useCache: false },
  );

  const renderSection = () =>
    renderer.render(
      renderer.jsx(sectionMod.MatterOrchestrationSettingsSection, {
        theme: LIGHT_THEME,
        compact: false,
      }),
    );

  let tree = renderSection();
  await flushMicrotasks();
  tree = renderSection();
  assert.equal(findByTestId(tree, "matter-advanced-body"), null, "默认折叠态不得渲染 matter-advanced-body");
  assert.equal(rpcCalls.length, 0, "默认折叠态必须 0 次调用 boardListProviderOptionsRpc");
  assert.equal(
    collectText(findByTestId(tree, "matter-advanced-summary")),
    "L1 2 · L2 不限 · L1 codex/model-1",
  );

  findByTestId(tree, "matter-advanced-toggle").props.onPress();
  tree = renderSection();
  await flushMicrotasks();
  tree = renderSection();
  await flushMicrotasks();
  tree = renderSection();

  const listRpcCalls = rpcCalls.filter((call) => !call.provider);
  assert.equal(listRpcCalls.length, 1, "首次展开应触发恰好 1 次 provider 列表 RPC");
  assert.ok(findByTestId(tree, "matter-advanced-body"));
  assert.ok(findByTestId(tree, "matter-l1-concurrency-input"));
  assert.ok(findByTestId(tree, "matter-l2-concurrency-input"));

  const roleRows = findAll(tree, (node) => node.type === "RoleConfigRow");
  assert.equal(roleRows.length, 2);
  const l1ModelChips = findAll(
    roleRows[0],
    (node) => node.type === "Pressable" && node.props?.accessibilityRole === "button",
  );
  assert.equal(l1ModelChips.length, 10, "L1 已为 custom 时展开抽屉即直出全部 10 个模型，无需二次 pickerOpen 且无 showAllModels 折叠");
  assert.equal(
    findAll(roleRows[0], (node) => node.type === "CompactButton" && /全部|expand|show/i.test(String(node.props?.label ?? ""))).length,
    0,
  );

  findByTestId(tree, "matter-advanced-toggle").props.onPress();
  tree = renderSection();
  assert.equal(findByTestId(tree, "matter-advanced-body"), null);

  findByTestId(tree, "matter-advanced-toggle").props.onPress();
  tree = renderSection();
  await flushMicrotasks();
  tree = renderSection();
  assert.ok(findByTestId(tree, "matter-advanced-body"));
  assert.equal(
    rpcCalls.filter((call) => !call.provider).length,
    1,
    "收起再展开不得重复触发 provider 列表 RPC",
  );

  renderer.unmount();
  clearTranspileCache();
});

// ============================================================================
// ⑥ 活跃子智能体树合并进 enableMatterBoard & 设置页首屏 7 项主控件 + 1 折叠抽屉
// ============================================================================

test("⑥ 活跃子智能体树并入 enableMatterBoard，且设置页首屏收敛为 7 项主控件 + 1 个默认折叠高级编排抽屉", async () => {
  {
    const renderer = createTreeRenderer();
    let prefs = { ...preferencesSettingsMod.defaultPreferences, enableMatterBoard: true };
    assert.equal("enableSubagentTree" in prefs, false);

    const selfAgent = {
      id: "root-1",
      hostId: "host-1",
      workspaceId: "ws-1",
      title: "Root Lead",
      ref: { hostId: "host-1", id: "root-1" },
      metadata: {},
      labels: {},
      background: false,
    };
    const childAgent = {
      id: "worker-1",
      hostId: "host-1",
      workspaceId: "ws-1",
      parentAgentId: "root-1",
      title: "Worker Task",
      status: "running",
      ref: { hostId: "host-1", id: "worker-1" },
      metadata: {},
      labels: { "matter.root_agent_id": "root-1" },
      background: false,
      createdAt: "2026-12-28T10:00:00Z",
      updatedAt: "2026-12-28T10:00:05Z",
    };

    const treeMod = transpileAndLoadModule(
      "client/matter/subagent-tree.tsx",
      {
        zod: { z },
        react: renderer.react,
        "react/jsx-runtime": renderer.jsxRuntime,
        "react-native": createReactNativeStub({ os: "web" }),
        "@getpaseo/plugin/client": {
          useAgent: (idOrRef, selector) => {
            const targetId = typeof idOrRef === "string" ? idOrRef : idOrRef?.id;
            const found = targetId === "root-1" ? selfAgent : targetId === "worker-1" ? childAgent : null;
            return found ? selector(found) : null;
          },
          useAgents: ({ where, groupBy }) => {
            const list = [selfAgent, childAgent].filter(where);
            if (typeof groupBy === "function") {
              return list.map((agent) => ({
                ...groupBy(agent),
                items: [agent.ref],
              }));
            }
            return list.map((agent) => agent.ref);
          },
          usePaseo: () => ({
            agents: {
              ref: () => ({
                timeline: {
                  refetch: async () => ({ entries: [] }),
                  subscribe: () => () => {},
                },
              }),
            },
          }),
          useRpc: () => async () => ({ ok: true }),
          useTranslation: () => ({ locale: "zh-CN", t: createTranslator(matterMessages, "zh-CN") }),
        },
        "@getpaseo/plugin/client/ui": {
          ScrollView: "ScrollView",
          useToast: () => ({ show() {}, error() {} }),
        },
        "../../shared/matter-contracts": matterContracts,
        "../companion/model": companionModel,
        "../settings": { useCompanionPreferences: () => prefs },
        "./board-store": {
          useSharedWorkspaceBoard: () => ({ snapshot: { matters: [] }, driver: null }),
        },
        "./execution-panel-elements": {
          Action: "Action",
          AgentRow: "AgentRow",
          ElapsedTotal: "ElapsedTotal",
          SectionHeader: "SectionHeader",
          Segments: "Segments",
          TaskList: "TaskList",
          compactAgentRowHeight: () => 28,
          panelColors: () => ({
            surface: "#fff",
            border: "#ddd",
            divider: "#eee",
            permission: "#d97706",
            error: "#dc2626",
            muted: "#6b7280",
            fg: "#111827",
          }),
        },
        "./execution-timeline": {
          createChildSampler: () => ({ request() {}, dispose() {} }),
          observeSubtasks: () => () => {},
        },
        "./generated-message": { translateMatterGeneratedMessage: () => "" },
        "./messages": { matterMessages },
        "./model": matterModel,
        "./open-agent": { openMatterAgentFromClient() {}, openMatterAgentInMainPane() {} },
        "./permission-rpc": { respondPermissionViaBoardRpc: async () => ({ ok: true }) },
        "./shared-clock": { useSharedSecondClock: () => Date.parse("2026-12-28T10:00:10Z") },
      },
      { useCache: false, autoResolveRelative: true },
    );

    const Footer = treeMod.createMatterSubagentTreeFooter({
      workspaceLayout: () => ({}),
      composers: () => [],
    });

    const renderFooter = () =>
      renderer.render(
        renderer.jsx(Footer, {
          agentId: "root-1",
          host: { id: "host-1" },
          theme: LIGHT_THEME,
          layout: { platform: "web", compact: false },
        }),
      );

    const visibleTree = renderFooter();
    assert.ok(
      findByTestId(visibleTree, "paseo-matter-subagent-tree"),
      "enableMatterBoard=true 时应展示活跃子智能体树",
    );

    prefs = { ...prefs, enableMatterBoard: false };
    const hiddenTree = renderFooter();
    assert.equal(
      findByTestId(hiddenTree, "paseo-matter-subagent-tree"),
      null,
      "enableMatterBoard=false 时必须隐藏活跃子智能体树",
    );

    renderer.unmount();
  }

  {
    const renderer = createTreeRenderer();
    const prefState = {
      status: "ready",
      revision: "p1",
      saving: false,
      saveError: null,
      values: { ...preferencesSettingsMod.defaultPreferences },
      reload: async () => {},
      save: async () => true,
    };
    const orchState = {
      status: "ready",
      revision: "o1",
      saving: false,
      saveError: null,
      values: { ...matterSettings.DEFAULT_MATTER_ORCHESTRATION_SETTINGS },
      reload: async () => {},
      save: async () => true,
    };

    const settingsMod = transpileAndLoadModule(
      "client/settings.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: renderer.react,
        "react/jsx-runtime": renderer.jsxRuntime,
        "react-native": createReactNativeStub({ os: "web" }),
        "@getpaseo/plugin/client": {
          defineTranslations: (bundle) => bundle,
          useRpc: () => async () => ({ providers: [], models: [], modes: [], controls: [], error: null }),
          useSettings: (def) => (def?.id === "matter-orchestration" ? orchState : prefState),
          useTranslation: () => ({ locale: "zh-CN", t: (key) => key }),
        },
        "@getpaseo/plugin/client/ui": {
          ScrollView: "ScrollView",
          SettingsCard: "SettingsCard",
          SettingsSection: "SettingsSection",
          SettingsSwitch: "SettingsSwitch",
          TextInput: "TextInput",
          useToast: () => ({ show() {}, error() {} }),
        },
        "../shared/matter-contracts": matterContracts,
        "../shared/matter-settings": matterSettings,
        "../shared/preferences-settings": preferencesSettingsMod,
        "../shared/chat-typography-settings": chatTypographySettings,
        "./chat-typography-bridge": { useSyncChatTypography() {} },
        "./messages": { prismMessages },
        "./ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
      },
      { useCache: false, autoResolveRelative: true },
    );

    const screenTree = renderer.render(
      renderer.jsx(settingsMod.CompanionSettingsScreen, {
        theme: LIGHT_THEME,
        layout: { platform: "web", compact: false },
      }),
    );

    const sections = findAll(screenTree, (node) => node.type === "SettingsSection");
    assert.deepEqual(
      sections.map((section) => section.props.title),
      ["modules", "chatTypographyTitle", "orchestrationSettings"],
      "设置页首屏仅保留 3 个精简分区（核心模块 / 主会话高密精排 / 编排设置）",
    );

    const moduleSwitches = findAll(sections[0], (node) => node.type === "SettingsSwitch");
    assert.deepEqual(
      moduleSwitches.map((item) => item.props.label),
      ["sideSetting", "selectionSetting", "visualSetting", "boardSetting"],
    );

    const typoSwitches = findAll(sections[1], (node) => node.type === "SettingsSwitch");
    assert.deepEqual(
      typoSwitches.map((item) => item.props.label),
      ["chatTypographyEnable"],
    );
    const densityBtns = findAll(
      sections[1],
      (node) => String(node.props?.testID ?? "").startsWith("settings-chat-density-"),
    );
    assert.deepEqual(
      densityBtns.map((btn) => btn.props.testID),
      ["settings-chat-density-tight", "settings-chat-density-efficient", "settings-chat-density-balanced"],
    );

    const orchSwitches = findAll(sections[2], (node) => node.type === "SettingsSwitch");
    assert.deepEqual(
      orchSwitches.map((item) => item.props.label),
      ["orchestrationToggle"],
    );
    assert.ok(findByTestId(sections[2], "matter-advanced-group"));
    assert.ok(findByTestId(sections[2], "matter-advanced-toggle"));
    assert.equal(findByTestId(sections[2], "matter-advanced-body"), null);

    const totalSwitches = findAll(screenTree, (node) => node.type === "SettingsSwitch").length;
    assert.equal(totalSwitches + 1, 7, "设置页首屏主控件总数必须精确收敛为 7 项");

    assert.equal(findByTestId(screenTree, "settings-sidebar-preset-standard"), null);
    assert.equal(findByTestId(screenTree, "settings-visual-mirror-error"), null);
    assert.equal(findByTestId(screenTree, "settings-chat-typography-advanced-toggle"), null);

    renderer.unmount();
  }

  clearTranspileCache();
});

// ============================================================================
// ⑦ CR R1 [P1-1] CompanionSettingsScreen + 真实 MatterOrchestrationSettingsSection 单队列回归
// ============================================================================

test("⑦ CR R1 [P1-1] 联合渲染 CompanionSettingsScreen + 真实 MatterOrchestrationSettingsSection：单队列合并连点、同 revision 仅 1 次 save 且新 revision 后串行不回滚", async () => {
  const renderer = createTreeRenderer();
  const toastErrors = [];
  let orchSettingsReadsInRender = 0;
  const orchSaves = [];
  const stableRpc = async () => ({ providers: [], models: [], modes: [], controls: [], error: null });
  const prefState = {
    status: "ready",
    revision: "p1",
    saving: false,
    saveError: null,
    values: { ...preferencesSettingsMod.defaultPreferences },
    reload: async () => {},
    save: async () => true,
  };
  let orchState = {
    status: "ready",
    revision: "o1",
    saving: false,
    saveError: null,
    values: {
      ...matterSettings.DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
      enableOrchestration: true,
      enableVisualReplies: true,
      maxL1Concurrency: 0,
      maxL2Concurrency: 0,
    },
    reload: async () => {},
    save: (values, revision) =>
      new Promise((resolveSave) => {
        orchSaves.push({ values, revision, resolve: resolveSave });
      }),
  };

  const settingsMod = transpileAndLoadModule(
    "client/settings.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: renderer.react,
      "react/jsx-runtime": renderer.jsxRuntime,
      "react-native": createReactNativeStub({ os: "web" }),
      "@getpaseo/plugin/client": {
        defineTranslations: (bundle) => bundle,
        useRpc: () => stableRpc,
        useSettings: (def) => {
          if (def?.id === "matter-orchestration") {
            orchSettingsReadsInRender += 1;
            return orchState;
          }
          return prefState;
        },
        useTranslation: () => ({ locale: "zh-CN", t: (key) => key }),
      },
      "@getpaseo/plugin/client/ui": {
        ScrollView: "ScrollView",
        SettingsCard: "SettingsCard",
        SettingsSection: "SettingsSection",
        SettingsSwitch: "SettingsSwitch",
        TextInput: "TextInput",
        useToast: () => ({ show() {}, error: (msg) => toastErrors.push(msg) }),
      },
      "../shared/matter-contracts": matterContracts,
      "../shared/matter-settings": matterSettings,
      "../shared/preferences-settings": preferencesSettingsMod,
      "../shared/chat-typography-settings": chatTypographySettings,
      "./chat-typography-bridge": { useSyncChatTypography() {} },
      "./messages": { prismMessages },
      "./ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
    },
    { useCache: false, autoResolveRelative: true },
  );

  const renderScreen = () => {
    orchSettingsReadsInRender = 0;
    return renderer.render(
      renderer.jsx(settingsMod.CompanionSettingsScreen, {
        theme: LIGHT_THEME,
        layout: { platform: "web", compact: false },
      }),
    );
  };

  const getSwitch = (tree, label) =>
    findAll(tree, (node) => node.type === "SettingsSwitch" && node.props?.label === label)[0];

  let tree = renderScreen();
  assert.equal(
    orchSettingsReadsInRender,
    1,
    "CompanionSettingsScreen 透传 sharedOrchestration 后，全屏仅允许调用 1 次 useSettings(matterOrchestrationSettings)",
  );
  assert.equal(settingsMod.getLatestVisualRepliesEnabled(), true);

  // 展开高级编排，使 L1 并发预设按钮可见
  findByTestId(tree, "matter-advanced-toggle").props.onPress();
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  assert.equal(orchSettingsReadsInRender, 1);

  // 1) 同帧连点 visualSetting + L1 并发预设(4) + enableOrchestration -> 合并进同一 revision="o1" 的单次 save()
  getSwitch(tree, "visualSetting").props.onValueChange(false);
  findByTestId(tree, "matter-l1-concurrency-preset-4").props.onPress();
  getSwitch(tree, "orchestrationToggle").props.onValueChange(false);
  tree = renderScreen();

  assert.equal(orchSaves.length, 1, "同 revision 连点跨区控件必须合并为恰好 1 次 save()");
  assert.equal(orchSaves[0].revision, "o1");
  assert.equal(orchSaves[0].values.enableVisualReplies, false);
  assert.equal(orchSaves[0].values.maxL1Concurrency, 4);
  assert.equal(orchSaves[0].values.enableOrchestration, false);
  assert.equal(getSwitch(tree, "visualSetting").props.value, false, "保存进行中乐观值应保持最新");
  assert.equal(getSwitch(tree, "orchestrationToggle").props.value, false);
  assert.equal(findByTestId(tree, "matter-l1-concurrency-preset-4").props.active, true);

  // 2) save #1 仍在途时继续点击 visualSetting(true) 与 enableOrchestration(true) -> 不并发打第二发 o1，且乐观态不回弹
  getSwitch(tree, "visualSetting").props.onValueChange(true);
  getSwitch(tree, "orchestrationToggle").props.onValueChange(true);
  tree = renderScreen();
  assert.equal(orchSaves.length, 1, "第一发 save 仍在途时绝不可基于旧 revision 并发第二发 save");
  assert.equal(getSwitch(tree, "visualSetting").props.value, true);
  assert.equal(getSwitch(tree, "orchestrationToggle").props.value, true);
  assert.equal(findByTestId(tree, "matter-l1-concurrency-preset-4").props.active, true);

  // 3) save #1 resolve(true) 但 Host 尚未发布新 revision="o2" -> 仍等待新 revision，乐观态完整保留不回弹
  orchSaves[0].resolve(true);
  await flushMicrotasks();
  tree = renderScreen();
  assert.equal(orchSaves.length, 1, "Host 发布新 revision 前不得提前派发下一次 save");
  assert.equal(getSwitch(tree, "visualSetting").props.value, true);
  assert.equal(getSwitch(tree, "orchestrationToggle").props.value, true);
  assert.equal(findByTestId(tree, "matter-l1-concurrency-preset-4").props.active, true);

  // 4) Host 发布 revision="o2"（含第一发落盘结果）-> 自动串行发出第二发 save（基于 o2），且保留 maxL1Concurrency=4 不回滚
  orchState = {
    ...orchState,
    revision: "o2",
    values: orchSaves[0].values,
  };
  tree = renderScreen();
  assert.equal(settingsMod.getLatestVisualRepliesEnabled(), false, "observeVisualReplies 应随最新 Host 状态同步");
  tree = renderScreen();
  assert.equal(orchSaves.length, 2, "新 revision 发布后应自动串行派发下一批合并编辑");
  assert.equal(orchSaves[1].revision, "o2");
  assert.equal(orchSaves[1].values.enableVisualReplies, true);
  assert.equal(orchSaves[1].values.enableOrchestration, true);
  assert.equal(orchSaves[1].values.maxL1Concurrency, 4, "第二发不得覆盖或回滚第一发已写入的 maxL1Concurrency");

  // 5) 第二发落盘并发布 revision="o3" -> observeVisualReplies 同步回 true，无多余第 3 发 save，无错误 toast
  orchSaves[1].resolve(true);
  await flushMicrotasks();
  orchState = {
    ...orchState,
    revision: "o3",
    values: orchSaves[1].values,
  };
  tree = renderScreen();
  tree = renderScreen();
  assert.equal(orchSaves.length, 2);
  assert.equal(settingsMod.getLatestVisualRepliesEnabled(), true);
  assert.deepEqual(toastErrors, []);

  renderer.unmount();
  clearTranspileCache();
});

// ============================================================================
// ⑧ CR R1 [P2-1 & P2-3] RoleConfigRow 保存瞬间防卸载闪烁、外部切回 inherit 重置 & 纯 updater
// ============================================================================

test("⑧ CR R1 [P2-1 & P2-3] RoleConfigRow 在 saving:true 与队列保存中不卸载模型选择区、外部切回 inherit 清空内部态且 toggleAdvanced 严守纯 updater", async () => {
  const renderer = createTreeRenderer();
  let inStateUpdaterDepth = 0;
  const strictReact = {
    ...renderer.react,
    useState(initial) {
      const [val, rawSetState] = renderer.react.useState(initial);
      const guardedSetState = (next) => {
        assert.equal(
          inStateUpdaterDepth,
          0,
          "严禁在 React state updater 函数内部同步调用另一项 setState",
        );
        if (typeof next === "function") {
          rawSetState((prev) => {
            inStateUpdaterDepth += 1;
            try {
              return next(prev);
            } finally {
              inStateUpdaterDepth -= 1;
            }
          });
        } else {
          rawSetState(next);
        }
      };
      return [val, guardedSetState];
    },
  };

  const rpcCalls = [];
  const pendingSaves = [];
  const stableRpc = async (input) => {
    rpcCalls.push(input ?? {});
    if (!input?.provider) {
      return {
        providers: [
          { provider: "codex", label: "Codex", available: true },
          { provider: "claude", label: "Claude", available: true },
        ],
        models: [],
        modes: [],
        controls: [],
        error: null,
      };
    }
    if (input.provider === "claude") {
      return {
        providers: [],
        models: [{ id: "claude-sonnet", label: "Claude Sonnet", thinkingOptions: [] }],
        modes: [{ id: "default", label: "Default" }],
        controls: [],
        error: null,
      };
    }
    return {
      providers: [],
      models: [
        {
          id: "gpt-5",
          label: "GPT-5",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "gpt-5-mini",
          label: "GPT-5 Mini",
          thinkingOptions: [],
        },
      ],
      modes: [{ id: "code", label: "Code" }],
      controls: [],
      error: null,
    };
  };
  let settingsState = {
    status: "ready",
    revision: "r1",
    saving: false,
    saveError: null,
    values: matterSettings.normalizeOrchestrationSettings({
      enableOrchestration: true,
      l1: {
        strategy: "custom",
        provider: "codex",
        model: "gpt-5",
        modeId: "code",
        thinkingOptionId: "high",
      },
    }),
    reload: async () => {},
    save: (values, revision) =>
      new Promise((resolveSave) => {
        pendingSaves.push({ values, revision, resolve: resolveSave });
      }),
  };

  const sectionMod = transpileAndLoadModule(
    "client/matter/settings-section.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: strictReact,
      "react/jsx-runtime": renderer.jsxRuntime,
      "react-native": createReactNativeStub({ os: "web" }),
      "@getpaseo/plugin/client": {
        useRpc: () => stableRpc,
        useSettings: () => settingsState,
        useTranslation: (bundle) => ({
          locale: "zh-CN",
          t: createTranslator(bundle, "zh-CN"),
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
      "./messages": { matterMessages },
    },
    { useCache: false },
  );

  const renderSection = () =>
    renderer.render(
      renderer.jsx(sectionMod.MatterOrchestrationSettingsSection, {
        theme: LIGHT_THEME,
        compact: false,
      }),
    );

  const getL1Row = (tree) => findAll(tree, (node) => node.type === "RoleConfigRow")[0];
  const getModelChips = (row) =>
    findAll(row, (node) => node.type === "Pressable" && node.props?.accessibilityRole === "button");
  const getRowButtons = (row) => findAll(row, (node) => node.type === "CompactButton");

  // 1) 展开高级编排抽屉：strictReact 保证 toggleAdvanced 不在 updater 内调用 setHasOpenedAdvanced
  let tree = renderSection();
  findByTestId(tree, "matter-advanced-toggle").props.onPress();
  tree = renderSection();
  await flushMicrotasks();
  tree = renderSection();
  await flushMicrotasks();
  tree = renderSection();

  let l1Row = getL1Row(tree);
  let chips = getModelChips(l1Row);
  assert.equal(chips.length, 2, "展开后 L1 模型选择区应渲染 2 个模型 chip");
  const rpcCountAfterLoad = rpcCalls.length;

  // 2) Host saving: true 瞬间 -> 绝不卸载模型选择区，仅禁用按钮/chip，且不重拉 RPC
  settingsState = { ...settingsState, saving: true };
  tree = renderSection();
  l1Row = getL1Row(tree);
  chips = getModelChips(l1Row);
  assert.equal(chips.length, 2, "saving:true 瞬间不得卸载模型选择区（防止闪烁）");
  assert.ok(chips.every((chip) => chip.props.disabled === true), "saving:true 时模型 chip 应处于禁用态");
  assert.equal(
    getRowButtons(l1Row).find((btn) => btn.props.label === "Code").props.disabled,
    true,
    "saving:true 时模式按钮应处于禁用态",
  );
  assert.equal(
    getRowButtons(l1Row).find((btn) => btn.props.label === "High").props.disabled,
    true,
    "saving:true 时思考深度按钮应处于禁用态",
  );
  assert.equal(rpcCalls.length, rpcCountAfterLoad, "saving:true 期间不得卸载重挂导致重拉模型列表 RPC");

  settingsState = { ...settingsState, saving: false };
  tree = renderSection();
  l1Row = getL1Row(tree);
  chips = getModelChips(l1Row);
  assert.equal(chips.length, 2);
  assert.ok(chips.every((chip) => chip.props.disabled === false));
  assert.equal(rpcCalls.length, rpcCountAfterLoad);

  // 3) 点击模型 chip（queue.length > 0 且 save 在途）-> 绝不卸载模型面板，乐观选中态即时生效，不触发闪烁或重复 RPC
  chips.find((chip) => collectText(chip) === "GPT-5 Mini").props.onPress();
  tree = renderSection();
  l1Row = getL1Row(tree);
  chips = getModelChips(l1Row);
  assert.equal(pendingSaves.length, 1);
  assert.equal(chips.length, 2, "点击模型 chip 保存中绝不可卸载模型选择区");
  assert.equal(
    chips.find((chip) => collectText(chip) === "GPT-5 Mini").props.accessibilityState.selected,
    true,
    "保存中应保持新点击模型的乐观选中态",
  );
  assert.ok(chips.every((chip) => chip.props.disabled === true));
  assert.equal(rpcCalls.length, rpcCountAfterLoad);

  pendingSaves[0].resolve(true);
  await flushMicrotasks();
  settingsState = { ...settingsState, revision: "r2", values: pendingSaves[0].values };
  tree = renderSection();
  tree = renderSection();
  l1Row = getL1Row(tree);
  assert.equal(getModelChips(l1Row).length, 2);
  assert.ok(getModelChips(l1Row).every((chip) => chip.props.disabled === false));

  // 4) 先切到 Claude，再由外部 Host 配置将 L1 切回 inherit -> 清空 selectedProv/loadedProvider/models/modes
  getRowButtons(l1Row).find((btn) => btn.props.label === "Claude").props.onPress();
  tree = renderSection();
  await flushMicrotasks();
  tree = renderSection();
  l1Row = getL1Row(tree);
  assert.equal(collectText(getModelChips(l1Row)[0]), "Claude Sonnet");

  settingsState = {
    ...settingsState,
    revision: "r3",
    values: matterSettings.normalizeOrchestrationSettings({
      enableOrchestration: true,
      l1: {
        strategy: "inherit",
        provider: null,
        model: null,
        modeId: null,
        thinkingOptionId: null,
      },
    }),
  };
  tree = renderSection();
  tree = renderSection();
  l1Row = getL1Row(tree);
  assert.equal(getModelChips(l1Row).length, 0, "外部切回 inherit 后应关闭自定义面板");

  // 再次点开自定义模型 -> 应回到默认首个可用 provider (Codex)，绝不残留先前选中的 Claude
  getRowButtons(l1Row)
    .find((btn) => btn.props.label === "自定义模型")
    .props.onPress();
  tree = renderSection();
  await flushMicrotasks();
  tree = renderSection();
  l1Row = getL1Row(tree);
  assert.equal(
    getRowButtons(l1Row).find((btn) => btn.props.label === "Codex").props.active,
    true,
    "外部切回 inherit 后应清空 selectedProv，重新进入自定义时默认定位到 Codex 而非旧 Claude",
  );
  assert.equal(collectText(getModelChips(l1Row)[0]), "GPT-5");

  renderer.unmount();
  clearTranspileCache();
});
