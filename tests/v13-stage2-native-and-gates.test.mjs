import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import * as sdk from "@getpaseo/plugin";
import { z } from "zod";
import * as chatTypographySettings from "../shared/chat-typography-settings.ts";
import * as preferencesSettingsMod from "../shared/preferences-settings.ts";
import { prismMessages } from "../client/messages.ts";
import * as nativeChatMarkdown from "../client/native-chat-markdown.ts";
import { visualMessages } from "../client/visual/messages.ts";
import { companionMessages } from "../client/companion/messages.ts";
import * as companionModel from "../client/companion/model.ts";
import {
  REPO_ROOT,
  clearTranspileCache,
  collectText,
  createHostContextStub,
  createMiniReactHarness,
  createReactNativeStub,
  findAll,
  findByTestId,
  flattenStyle,
  transpileAndLoadModule,
} from "./_helpers/client-harness.mjs";

function listFilesRecursive(dir, predicate, results = []) {
  for (const entry of readdirSync(dir)) {
    const absPath = join(dir, entry);
    const stats = statSync(absPath);
    if (stats.isDirectory()) {
      listFilesRecursive(absPath, predicate, results);
    } else if (predicate(absPath)) {
      results.push(absPath);
    }
  }
  return results;
}

function flattenResourceTree(obj, prefix = "", out = {}) {
  for (const [key, value] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out[nextKey] = value;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      flattenResourceTree(value, nextKey, out);
    }
  }
  return out;
}

function extractInterpolationVars(template) {
  const vars = new Set();
  for (const match of template.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)) {
    vars.add(match[1]);
  }
  return Array.from(vars).sort();
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ""))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

const BARE_MONOSPACE_PATTERN = /\bfontFamily\s*:\s*['"`]monospace['"`]/;

function findBareMonospaceStyleViolations(source) {
  const stripped = stripComments(source);
  const lines = stripped.split(/\r?\n/);
  const hits = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (BARE_MONOSPACE_PATTERN.test(line)) {
      hits.push({ line: index + 1, text: line.trim() });
    }
  }
  return hits;
}

// ============================================================================
// 1. Native Bug A.1: 关总开关彻底退场（动态注销 transformer + 幂等恢复 + 销毁释放）
// ============================================================================

test("A.1 关总开关彻底退场：shouldTransform 拒绝、index.client 动态注销并可幂等恢复、插件销毁彻底清理", () => {
  const harness = createMiniReactHarness();
  const rnStub = createReactNativeStub({ os: "ios" });
  const host = createHostContextStub({
    settingsState: {
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
    },
  });

  const nativeMod = transpileAndLoadModule("client/native-chat-renderer.tsx", {
    "@getpaseo/plugin": sdk,
    zod: { z },
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "react-native": rnStub,
    "@getpaseo/plugin/client": host.clientModule,
    "@getpaseo/plugin/client/ui": host.uiModule,
    "../shared/chat-typography-settings": chatTypographySettings,
    "../shared/preferences-settings": preferencesSettingsMod,
    "./messages": { prismMessages },
    "./native-chat-markdown": nativeChatMarkdown,
  });

  try {
    nativeMod.resetNativeChatTypographyStateForTests();

    assert.equal(nativeMod.getNativeChatTypographyResolvedEnabled(), null);
    assert.equal(nativeMod.getNativeChatTypographyEnabled(), true);
    assert.equal(
      nativeMod.shouldTransformNativeAssistantMessage({
        platformOs: "web",
        phase: "complete",
        text: "hello",
        enabled: true,
      }),
      false,
    );
    assert.equal(
      nativeMod.shouldTransformNativeAssistantMessage({
        platformOs: "ios",
        phase: "complete",
        text: "hello",
        enabled: false,
      }),
      false,
    );
    assert.equal(
      nativeMod.shouldTransformNativeAssistantMessage({
        platformOs: "ios",
        phase: "streaming",
        text: "hello",
      }),
      false,
    );
    assert.equal(
      nativeMod.shouldTransformNativeAssistantMessage({
        platformOs: "ios",
        phase: "complete",
        text: "   ",
      }),
      false,
    );
    assert.equal(
      nativeMod.shouldTransformNativeAssistantMessage({
        platformOs: "ios",
        phase: "complete",
        text: "hello",
      }),
      true,
    );

    const activeTransformers = new Map();
    const settingsScreens = new Map();
    const chatFooters = new Map();
    let denseRegisterCount = 0;
    let denseCleanupCount = 0;

    const noopEntry = () => () => {};
    const client = {
      i18n: { locale: "zh-CN", t: (_mod, key) => key },
      composers: () => [],
      sidebarView: { selectDefault() {}, toggle: async () => {} },
      addSettingsScreen(entry) {
        settingsScreens.set(entry.id, entry);
        return () => settingsScreens.delete(entry.id);
      },
      addChatFooterItem(entry) {
        chatFooters.set(entry.id, entry);
        return () => chatFooters.delete(entry.id);
      },
      addTimelineTransformer(entry) {
        if (entry.id === "prism-native-dense-chat") {
          denseRegisterCount += 1;
        }
        activeTransformers.set(entry.id, entry);
        return () => {
          if (entry.id === "prism-native-dense-chat") {
            denseCleanupCount += 1;
          }
          if (activeTransformers.get(entry.id) === entry) {
            activeTransformers.delete(entry.id);
          }
        };
      },
      addAttachmentSource: noopEntry,
      addComposerPillItem: noopEntry,
      addWorkspacePanel: noopEntry,
      addCommandCenterItem: noopEntry,
      addSidebarView: noopEntry,
      addWorkspaceRowBadgeItem: noopEntry,
      addTimelineRenderer: noopEntry,
      addSlashCommand: noopEntry,
      addAction: noopEntry,
      addKeybinding: noopEntry,
    };

    const noopFactory = () => () => null;
    const indexMod = transpileAndLoadModule(
      "index.client.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        "react/jsx-runtime": harness.jsxRuntime,
        "./client/native-chat-renderer": nativeMod,
        "./client/chat-typography-bridge": { ChatTypographyBridge: "MockChatTypographyBridge" },
        "./client/settings": {
          CompanionSettingsScreen: "MockCompanionSettingsScreen",
          getLatestCompanionPreferences: () => ({
            enableCompanion: true,
            enableMatterBoard: true,
          }),
          getLatestVisualRepliesEnabled: () => true,
          preferenceMessageKey: (key) => key,
          useCompanionPreferences: () => ({
            enableCompanion: true,
            enableMatterBoard: true,
          }),
          useVisualRepliesEnabled: () => true,
          visualRepliesMessageKey: () => "visualDisabled",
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
          resolveOrCreateSideChat: async () => ({ id: "s1", reused: false }),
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
        "./client/status/workspace-badge": { CompanionWorkspaceStatusBadge: "WorkspaceBadge" },
        "./client/visual/card": { createVisualDemo: () => ({}), VisualReplyCard: "VisualReplyCard" },
      },
      { autoResolveRelative: true },
    );

    const disposePlugin = indexMod.default(client);

    // 冷启动未 ready 时（resolvedEnabled === null）：绝不提前注册 prism-native-dense-chat transformer
    assert.equal(denseRegisterCount, 0);
    assert.equal(denseCleanupCount, 0);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);

    // 设置页与聊天页 footer 均挂载了 NativeChatTypographySync
    const settingsWrapperTree = harness.render(
      settingsScreens.get("preferences").Component,
      { theme: host.theme, layout: { platform: "ios", compact: true } },
      "settings-wrapper",
    );
    assert.ok(
      findAll(settingsWrapperTree, (node) => node.type === nativeMod.NativeChatTypographySync).length === 1,
      "设置页包装组件应挂载 NativeChatTypographySync",
    );
    assert.ok(
      findAll(settingsWrapperTree, (node) => node.type === "MockCompanionSettingsScreen").length === 1,
    );

    const footerWrapperTree = harness.render(
      chatFooters.get("prism-chat-typography").Component,
      { theme: host.theme, layout: { platform: "ios", compact: true } },
      "footer-wrapper",
    );
    assert.ok(
      findAll(footerWrapperTree, (node) => node.type === nativeMod.NativeChatTypographySync).length === 1,
      "prism-chat-typography footer 包装组件应挂载 NativeChatTypographySync",
    );
    assert.ok(
      findAll(footerWrapperTree, (node) => node.type === "MockChatTypographyBridge").length === 1,
    );

    // NativeChatTypographySync 首次感知到 ready + enabled:true -> 立即注册 1 次，且可正常转换 Native 完成态消息
    harness.render(nativeMod.NativeChatTypographySync, {}, "sync");
    assert.equal(nativeMod.getNativeChatTypographyResolvedEnabled(), true);
    assert.equal(denseRegisterCount, 1);
    assert.equal(denseCleanupCount, 0);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), true);
    const initialTransformer = activeTransformers.get("prism-native-dense-chat");
    const transformed = initialTransformer.transform({
      item: { text: "## 结论\n\n已完成" },
      phase: "complete",
    });
    assert.equal(transformed?.items?.[0]?.kind, nativeMod.denseAssistantMessageKind);

    // 关闭总开关：NativeChatTypographySync 同步为 false -> 立即调用 cleanup 彻底注销 transformer
    host.setSettingsState({
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: false },
    });
    harness.rerender(nativeMod.NativeChatTypographySync, {}, "sync");

    assert.equal(nativeMod.getNativeChatTypographyResolvedEnabled(), false);
    assert.equal(nativeMod.getNativeChatTypographyEnabled(), false);
    assert.equal(
      nativeMod.shouldTransformNativeAssistantMessage({
        platformOs: "ios",
        phase: "complete",
        text: "hello",
      }),
      false,
    );
    assert.equal(denseCleanupCount, 1);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);
    assert.equal(
      initialTransformer.transform({ item: { text: "## 结论" }, phase: "complete" }),
      undefined,
      "即使残留引用触发 transform 也必须返回 undefined 退回宿主渲染",
    );

    // 重复设为 false 不重复 cleanup
    nativeMod.setNativeChatTypographyEnabled(false);
    assert.equal(denseCleanupCount, 1);

    // loading / error 状态不得覆盖当前原生开关态
    host.setSettingsState({ status: "loading" });
    harness.rerender(nativeMod.NativeChatTypographySync, {}, "sync");
    assert.equal(nativeMod.getNativeChatTypographyEnabled(), false);
    host.setSettingsState({ status: "error" });
    harness.rerender(nativeMod.NativeChatTypographySync, {}, "sync");
    assert.equal(nativeMod.getNativeChatTypographyEnabled(), false);

    // 重新打开总开关：幂等重新注册
    host.setSettingsState({
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
    });
    harness.rerender(nativeMod.NativeChatTypographySync, {}, "sync");
    assert.equal(nativeMod.getNativeChatTypographyEnabled(), true);
    assert.equal(denseRegisterCount, 2);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), true);

    // 重复触发 true 保持幂等
    nativeMod.setNativeChatTypographyEnabled(true);
    assert.equal(denseRegisterCount, 2);

    // 过渡帧兜底：NativeDenseAssistantMessage 感知到 ready + enabled:false 时回退 <Markdown> 并同步关闭
    host.setSettingsState({
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: false },
    });
    const fallbackTree = harness.render(
      nativeMod.NativeDenseAssistantMessage,
      {
        item: {
          type: "plugin",
          kind: nativeMod.denseAssistantMessageKind,
          version: 1,
          data: { text: "fallback text" },
        },
        theme: host.theme,
      },
      "fallback-msg",
    );
    assert.equal(fallbackTree.type, "HostMarkdown");
    assert.equal(nativeMod.getNativeChatTypographyEnabled(), false);
    assert.equal(denseCleanupCount, 2);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);

    // 重新开启后执行插件整体 cleanup：同时释放订阅与 transformer，后续开关变更不再幽灵注册
    nativeMod.setNativeChatTypographyEnabled(true);
    assert.equal(denseRegisterCount, 3);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), true);

    disposePlugin();
    assert.equal(denseCleanupCount, 3);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);

    nativeMod.setNativeChatTypographyEnabled(false);
    nativeMod.setNativeChatTypographyEnabled(true);
    assert.equal(denseRegisterCount, 3);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);

    // 启动时若总开关已为 false，则初始化不注册 transformer，后续打开才注册
    nativeMod.setNativeChatTypographyEnabled(false);
    const disposeSecondPlugin = indexMod.default(client);
    assert.equal(denseRegisterCount, 3);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);
    nativeMod.setNativeChatTypographyEnabled(true);
    assert.equal(denseRegisterCount, 4);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), true);
    disposeSecondPlugin();
    assert.equal(denseCleanupCount, 4);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);
  } finally {
    harness.unmount();
    nativeMod.resetNativeChatTypographyStateForTests();
    clearTranspileCache();
  }
});

test("P1-3 冷启动零劫持与零 FOUC：loading 态不注册 transformer、持久化 enabled:false 全程注册 0 次、loading 帧直接回退 Markdown", () => {
  const harness = createMiniReactHarness();
  const rnStub = createReactNativeStub({ os: "ios" });
  const host = createHostContextStub({
    settingsState: { status: "loading" },
  });

  const nativeMod = transpileAndLoadModule("client/native-chat-renderer.tsx", {
    "@getpaseo/plugin": sdk,
    zod: { z },
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "react-native": rnStub,
    "@getpaseo/plugin/client": host.clientModule,
    "@getpaseo/plugin/client/ui": host.uiModule,
    "../shared/chat-typography-settings": chatTypographySettings,
    "../shared/preferences-settings": preferencesSettingsMod,
    "./messages": { prismMessages },
    "./native-chat-markdown": nativeChatMarkdown,
  });

  try {
    nativeMod.resetNativeChatTypographyStateForTests();
    assert.equal(nativeMod.getNativeChatTypographyResolvedEnabled(), null);

    const activeTransformers = new Map();
    let denseRegisterCount = 0;
    let denseCleanupCount = 0;
    const noopEntry = () => () => {};
    const client = {
      i18n: { locale: "zh-CN", t: (_mod, key) => key },
      composers: () => [],
      sidebarView: { selectDefault() {}, toggle: async () => {} },
      addSettingsScreen: noopEntry,
      addChatFooterItem: noopEntry,
      addTimelineTransformer(entry) {
        if (entry.id === "prism-native-dense-chat") {
          denseRegisterCount += 1;
        }
        activeTransformers.set(entry.id, entry);
        return () => {
          if (entry.id === "prism-native-dense-chat") {
            denseCleanupCount += 1;
          }
          if (activeTransformers.get(entry.id) === entry) {
            activeTransformers.delete(entry.id);
          }
        };
      },
      addAttachmentSource: noopEntry,
      addComposerPillItem: noopEntry,
      addWorkspacePanel: noopEntry,
      addCommandCenterItem: noopEntry,
      addSidebarView: noopEntry,
      addWorkspaceRowBadgeItem: noopEntry,
      addTimelineRenderer: noopEntry,
      addSlashCommand: noopEntry,
      addAction: noopEntry,
      addKeybinding: noopEntry,
    };

    const noopFactory = () => () => null;
    const indexMod = transpileAndLoadModule(
      "index.client.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        "react/jsx-runtime": harness.jsxRuntime,
        "./client/native-chat-renderer": nativeMod,
        "./client/chat-typography-bridge": { ChatTypographyBridge: "MockChatTypographyBridge" },
        "./client/settings": {
          CompanionSettingsScreen: "MockCompanionSettingsScreen",
          getLatestCompanionPreferences: () => ({
            enableCompanion: true,
            enableMatterBoard: true,
          }),
          getLatestVisualRepliesEnabled: () => true,
          preferenceMessageKey: (key) => key,
          useCompanionPreferences: () => ({
            enableCompanion: true,
            enableMatterBoard: true,
          }),
          useVisualRepliesEnabled: () => true,
          visualRepliesMessageKey: () => "visualDisabled",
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
          resolveOrCreateSideChat: async () => ({ id: "s1", reused: false }),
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
        "./client/status/workspace-badge": { CompanionWorkspaceStatusBadge: "WorkspaceBadge" },
        "./client/visual/card": { createVisualDemo: () => ({}), VisualReplyCard: "VisualReplyCard" },
      },
      { autoResolveRelative: true },
    );

    // 场景 1：冷启动 loading -> ready(enabled: false)，全程注册次数为 0
    const disposeFirst = indexMod.default(client);
    assert.equal(denseRegisterCount, 0, "冷启动 contribute(client) 不得提前注册 transformer");
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);

    harness.render(nativeMod.NativeChatTypographySync, {}, "cold-sync");
    assert.equal(nativeMod.getNativeChatTypographyResolvedEnabled(), null);
    assert.equal(denseRegisterCount, 0);

    // NativeDenseAssistantMessage 在 loading 帧直接回退 HostMarkdown（零 FOUC）
    const loadingMsgTree = harness.render(
      nativeMod.NativeDenseAssistantMessage,
      {
        item: {
          type: "plugin",
          kind: nativeMod.denseAssistantMessageKind,
          version: 1,
          data: { text: "## 标题\n\n首屏正文内容" },
        },
        theme: host.theme,
      },
      "loading-msg",
    );
    assert.equal(loadingMsgTree.type, "HostMarkdown", "status=loading 时必须直接回退 <Markdown> 防 FOUC");

    host.setSettingsState({
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: false },
    });
    harness.rerender(nativeMod.NativeChatTypographySync, {}, "cold-sync");
    assert.equal(nativeMod.getNativeChatTypographyResolvedEnabled(), false);
    assert.equal(denseRegisterCount, 0, "持久化 enabled:false 时全程注册次数必须保持为 0");
    assert.equal(denseCleanupCount, 0);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);
    disposeFirst();

    // 场景 2：冷启动 loading -> ready(enabled: true) -> false -> true
    harness.unmount("cold-sync");
    nativeMod.resetNativeChatTypographyStateForTests();
    host.setSettingsState({ status: "loading" });
    const disposeSecond = indexMod.default(client);
    assert.equal(denseRegisterCount, 0);

    harness.render(nativeMod.NativeChatTypographySync, {}, "cold-sync-2");
    assert.equal(denseRegisterCount, 0);

    host.setSettingsState({
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
    });
    harness.rerender(nativeMod.NativeChatTypographySync, {}, "cold-sync-2");
    assert.equal(denseRegisterCount, 1);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), true);

    host.setSettingsState({
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: false },
    });
    harness.rerender(nativeMod.NativeChatTypographySync, {}, "cold-sync-2");
    assert.equal(denseCleanupCount, 1);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);

    host.setSettingsState({
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
    });
    harness.rerender(nativeMod.NativeChatTypographySync, {}, "cold-sync-2");
    assert.equal(denseRegisterCount, 2);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), true);

    disposeSecond();
    assert.equal(denseCleanupCount, 2);
    assert.equal(activeTransformers.has("prism-native-dense-chat"), false);
  } finally {
    harness.unmount();
    nativeMod.resetNativeChatTypographyStateForTests();
    clearTranspileCache();
  }
});

// ============================================================================
// 2. Native Bug A.2: Markdown 表格列宽预计算与表头/数据列纵向严格对齐
// ============================================================================

test("A.2 原生 Markdown 表格：中英文/代码长短不齐内容下每列表头与全部数据行共享严格一致的 width 且开启 nestedScrollEnabled", () => {
  const harness = createMiniReactHarness();
  const rnStub = createReactNativeStub({ os: "android" });
  const host = createHostContextStub({
    settingsState: {
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
    },
  });

  const nativeMod = transpileAndLoadModule("client/native-chat-renderer.tsx", {
    "@getpaseo/plugin": sdk,
    zod: { z },
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "react-native": rnStub,
    "@getpaseo/plugin/client": host.clientModule,
    "@getpaseo/plugin/client/ui": host.uiModule,
    "../shared/chat-typography-settings": chatTypographySettings,
    "../shared/preferences-settings": preferencesSettingsMod,
    "./messages": { prismMessages },
    "./native-chat-markdown": nativeChatMarkdown,
  });

  try {
    const markdownTable = [
      "| ID | 中文说明（核心配置） | 文件路径 | 状态 |",
      "| --- | --- | --- | :---: |",
      "| 1 | **极短** | `client/monospace-font.ts` | OK |",
      "| 1024 | 这是一段非常长的中英文混合说明用于验证 Native 表格列对齐不会发生表头与内容错位的问题 | `client/native-chat-renderer.tsx:600` | PASS |",
      "| 9 | 中等长度说明 text | `index.client.tsx` | 正常 |",
    ].join("\n");

    const blocks = nativeChatMarkdown.parseDenseMarkdownBlocks(markdownTable);
    const tableBlock = blocks.find((block) => block.type === "table");
    assert.ok(tableBlock);

    const computed = nativeMod.computeNativeTableColumnWidths({
      headers: tableBlock.headers,
      rows: tableBlock.rows,
      fontSize: 12,
      cellPadH: 8,
    });
    assert.equal(computed.length, 4);
    for (const width of computed) {
      assert.ok(width >= 64 && width <= 260, `列宽 ${width} 必须在 [64, 260] 夹紧区间内`);
    }
    assert.ok(computed[1] > computed[0], "长中文说明列应明显宽于短 ID 列");
    assert.ok(computed[2] > computed[3], "长代码路径列应明显宽于短状态列");

    const tree = harness.render(nativeMod.NativeDenseAssistantMessage, {
      item: {
        type: "plugin",
        kind: nativeMod.denseAssistantMessageKind,
        version: 1,
        data: { text: markdownTable },
      },
      theme: host.theme,
    });

    const scrollNode = findByTestId(tree, "prism-native-table-scroll");
    assert.ok(scrollNode, "应渲染外层横向 ScrollView");
    assert.equal(scrollNode.props.horizontal, true);
    assert.equal(scrollNode.props.nestedScrollEnabled, true, "Android 嵌套横滑必须开启 nestedScrollEnabled");

    const wrapNode = findByTestId(tree, "prism-native-table-wrap");
    const wrapStyle = flattenStyle(wrapNode.props.style);
    const expectedTotalWidth = computed.reduce((sum, w) => sum + w, 0);
    assert.equal(wrapStyle.width, expectedTotalWidth + rnStub.StyleSheet.hairlineWidth * 2);

    const headerWidths = computed.map((_, colIdx) => {
      const th = findByTestId(tree, `prism-native-table-th-${colIdx}`);
      assert.ok(th, `缺少表头列 ${colIdx}`);
      const style = flattenStyle(th.props.style);
      assert.equal(style.flexGrow, 0, "表头单元格禁止 flexGrow 拉伸挤压");
      assert.equal(style.flexShrink, 0, "表头单元格禁止 flexShrink 收缩挤压");
      assert.equal(typeof style.width, "number");
      return style.width;
    });
    assert.deepEqual(headerWidths, computed);

    for (let rowIdx = 0; rowIdx < tableBlock.rows.length; rowIdx += 1) {
      const rowWidths = computed.map((_, colIdx) => {
        const td = findByTestId(tree, `prism-native-table-td-${rowIdx}-${colIdx}`);
        assert.ok(td, `缺少第 ${rowIdx} 行第 ${colIdx} 列单元格`);
        const style = flattenStyle(td.props.style);
        assert.equal(style.flexGrow, 0);
        assert.equal(style.flexShrink, 0);
        return style.width;
      });
      assert.deepEqual(rowWidths, headerWidths, `第 ${rowIdx} 行列宽必须与表头完全一致`);
    }
  } finally {
    harness.unmount();
    nativeMod.resetNativeChatTypographyStateForTests();
  }
});

// ============================================================================
// 3. Native Bug A.3: 代码块复制反馈 timer 清理与卸载防泄漏
// ============================================================================

test("A.3 复制状态 timer 清理：连续点击清理旧 timer、卸载立即 clearTimeout 且卸载后不触发 setState", async () => {
  const harness = createMiniReactHarness();
  const rnStub = createReactNativeStub({ os: "ios" });

  let nextTimerId = 1;
  const activeTimers = new Map();
  const clearedIds = [];
  const fakeSetTimeout = (callback, delay) => {
    const id = nextTimerId++;
    activeTimers.set(id, { callback, delay });
    return id;
  };
  const fakeClearTimeout = (id) => {
    clearedIds.push(id);
    activeTimers.delete(id);
  };

  let pendingCopyResolvers = [];
  const host = createHostContextStub({
    settingsState: {
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
    },
    copyText: () =>
      new Promise((resolve) => {
        pendingCopyResolvers.push(resolve);
      }),
  });

  const nativeMod = transpileAndLoadModule(
    "client/native-chat-renderer.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": host.clientModule,
      "@getpaseo/plugin/client/ui": host.uiModule,
      "../shared/chat-typography-settings": chatTypographySettings,
      "../shared/preferences-settings": preferencesSettingsMod,
      "./messages": { prismMessages },
      "./native-chat-markdown": nativeChatMarkdown,
    },
    {
      globals: {
        setTimeout: fakeSetTimeout,
        clearTimeout: fakeClearTimeout,
      },
    },
  );

  try {
    const msgTree = harness.render(
      nativeMod.NativeDenseAssistantMessage,
      {
        item: {
          type: "plugin",
          kind: nativeMod.denseAssistantMessageKind,
          version: 1,
          data: { text: "```ts\nconst answer = 42;\n```" },
        },
        theme: host.theme,
      },
      "msg",
    );

    const codeCardEl = findAll(msgTree, (node) => typeof node.type === "function" && node.props?.language === "ts")[0];
    assert.ok(codeCardEl);

    let codeTree = harness.render(codeCardEl.type, codeCardEl.props, "code-card");
    const codeScroll = findAll(codeTree, (node) => node.type === "ScrollView")[0];
    assert.equal(codeScroll?.props?.nestedScrollEnabled, true);

    const copyBtn = findByTestId(codeTree, "prism-native-code-copy");
    assert.ok(copyBtn);

    // 第 1 次点击复制 -> 调度 timer #1
    copyBtn.props.onPress();
    pendingCopyResolvers.shift()();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(activeTimers.size, 1);
    const firstTimerId = Array.from(activeTimers.keys())[0];
    assert.deepEqual(clearedIds, []);

    codeTree = harness.rerender(codeCardEl.type, codeCardEl.props, "code-card");
    assert.equal(collectText(findByTestId(codeTree, "prism-native-code-copy")), "chatTypographyCopied");

    // 第 2 次连续点击复制 -> 必须先 clearTimeout(timer #1)，再调度 timer #2
    findByTestId(codeTree, "prism-native-code-copy").props.onPress();
    pendingCopyResolvers.shift()();
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(clearedIds, [firstTimerId]);
    assert.equal(activeTimers.size, 1);
    const secondTimerId = Array.from(activeTimers.keys())[0];
    assert.notEqual(secondTimerId, firstTimerId);
    const savedSecondCallback = activeTimers.get(secondTimerId).callback;

    // 第 3 次点击仍在 pending 状态时卸载组件 -> 必须立即 clearTimeout(timer #2)
    findByTestId(codeTree, "prism-native-code-copy").props.onPress();
    harness.unmount("code-card");

    assert.deepEqual(clearedIds, [firstTimerId, secondTimerId]);
    assert.equal(activeTimers.size, 0);

    // 即使残留回调被触发，或在途 copyText Promise 晚于卸载完成，也绝不触发 setState 或新 timer
    savedSecondCallback();
    pendingCopyResolvers.shift()();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(activeTimers.size, 0);
    assert.equal(harness.unmountedStateUpdates.length, 0, "卸载后禁止任何 setState 泄漏");
  } finally {
    harness.unmount();
    nativeMod.resetNativeChatTypographyStateForTests();
  }
});

// ============================================================================
// 4. Native Bug A.4: 跨平台安全等宽字体（monospace-font + visual/card + quick-quote）
// ============================================================================

test("A.4 跨平台等宽字体：monospace-font、visual/card、quick-quote 在 iOS=Menlo / Android=monospace / Web=ui-monospace", async () => {
  const expectedByOs = {
    ios: "Menlo",
    android: "monospace",
    web: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  };

  for (const [os, expectedFont] of Object.entries(expectedByOs)) {
    const rnStub = createReactNativeStub({ os });

    // 4.1 直接验证 client/monospace-font.ts
    const monoMod = transpileAndLoadModule("client/monospace-font.ts", {
      "react-native": rnStub,
    });
    assert.equal(monoMod.MONOSPACE_FONT_FAMILY, expectedFont, `monospace-font.ts (${os})`);
    assert.equal(monoMod.getMonospaceFontFamily(rnStub.Platform), expectedFont);

    // 4.2 验证 client/visual/card.tsx（自动解析真实 ../monospace-font）
    const cardHarness = createMiniReactHarness();
    const cardHost = createHostContextStub();
    const { VisualReplyCard } = transpileAndLoadModule("client/visual/card.tsx", {
      react: cardHarness.react,
      "react/jsx-runtime": cardHarness.jsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": cardHost.clientModule,
      "@getpaseo/plugin/client/ui": {
        ...cardHost.uiModule,
        HtmlFrame: os === "web" ? undefined : "HtmlFrame",
      },
      "./demo": { createVisualDemo: () => ({}) },
      "./messages": { visualMessages },
      "./theme-doc": {
        buildThemeVars: () => ({}),
        wrapThemedVisualHtml: (html) => `<html>${html}</html>`,
      },
      "../icons": {
        companionIcons: {
          visual: {},
          expand: {},
          copy: {},
          download: {},
          note: {},
          send: {},
          chevronDown: {},
          chevronUp: {},
        },
      },
      "../status/comet-border": { isDarkTheme: () => false },
      "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
      "../host-compat/env": { copyWebText: async () => true, downloadWebHtmlFile: () => true },
      "../host-compat/scroll-signal": { signalUserScrollUp() {} },
    });

    const cardProps = {
      item: { data: { title: "Chart", html: "<div>hi</div>" } },
      theme: cardHost.theme,
      layout: { platform: os, compact: os !== "web" },
      host: { id: "h1" },
      agentId: "agent-main",
      timestamp: new Date("2026-12-28T00:00:00.000Z"),
    };
    let cardTree = cardHarness.render(VisualReplyCard, cardProps, "card");
    const openSourceBtn =
      findByTestId(cardTree, "paseo-visual-source-btn") ??
      findByTestId(cardTree, "paseo-visual-fallback-source-btn");
    assert.ok(openSourceBtn, `visual/card.tsx (${os}) 应提供查看源码入口`);
    openSourceBtn.props.onPress();
    cardTree = cardHarness.rerender(VisualReplyCard, cardProps, "card");
    const sourceModal = findByTestId(cardTree, "paseo-visual-source-modal");
    assert.ok(sourceModal);
    const sourceCodeNode = findAll(
      sourceModal,
      (node) => node.type === "Text" && node.props?.selectable === true,
    )[0];
    assert.ok(sourceCodeNode, `visual/card.tsx (${os}) 源码 Text 节点应存在`);
    assert.equal(
      flattenStyle(sourceCodeNode.props.style).fontFamily,
      expectedFont,
      `visual/card.tsx (${os}) sourceCodeText fontFamily`,
    );
    cardHarness.unmount();

    // 4.3 验证 client/companion/quick-quote.tsx（自动解析真实 ../monospace-font）
    const quoteHarness = createMiniReactHarness();
    const stableAgent = {
      id: "agent-1",
      hostId: "h1",
      title: "Main",
      workspaceId: "ws-1",
      labels: {},
      metadata: {},
      ref: { hostId: "h1", id: "agent-1" },
    };
    const stablePaseo = {
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  seq: 10,
                  item: { type: "assistant_message", text: "```ts\nconst ok = true;\n```" },
                },
              ],
            }),
          },
        }),
      },
    };
    const quoteHost = createHostContextStub({
      useAgent: (_id, selector) => selector(stableAgent),
      usePaseo: () => stablePaseo,
    });
    const { createQuickQuotePill } = transpileAndLoadModule("client/companion/quick-quote.tsx", {
      react: quoteHarness.react,
      "react/jsx-runtime": quoteHarness.jsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": quoteHost.clientModule,
      "@getpaseo/plugin/client/ui": quoteHost.uiModule,
      "../icons": { companionIcons: { quote: {}, note: {}, sideChat: {} } },
      "../settings": {
        useCompanionPreferences: () => ({ enableCompanion: true, enableSelectionBar: true }),
      },
      "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
      "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
      "./messages": { companionMessages },
      "./model": companionModel,
      "./pending-quotes": { quoteAttachmentParams: () => ({}) },
      "./pill": {
        createForkedSideChat: async () => ({ id: "aside-1" }),
        openSideChatInExplorer() {},
        focusComposer: async () => {},
      },
      "./quote-attachment": { stageQuoteToComposer: () => "attached" },
    });

    const Pill = createQuickQuotePill({ composers: () => [], i18n: { t: (_m, k) => k } });
    let PopoverComponent = null;
    const pillTree = quoteHarness.render(
      Pill,
      {
        agentId: "agent-1",
        workspaceId: "ws-1",
        host: { id: "h1" },
        theme: quoteHost.theme,
        layout: { platform: os, compact: true },
        openPopover: (Comp) => {
          PopoverComponent = Comp;
        },
      },
      "pill",
    );
    assert.equal(pillTree?.props?.testID, "companion-quick-quote-pill");
    pillTree.props.onPress();
    assert.equal(typeof PopoverComponent, "function");

    const popProps = {
      agentId: "agent-1",
      workspaceId: "ws-1",
      host: { id: "h1" },
      theme: quoteHost.theme,
      layout: { platform: os, compact: true },
      close() {},
    };
    quoteHarness.render(PopoverComponent, popProps, "popover");
    await new Promise((resolve) => setImmediate(resolve));
    const popTree = quoteHarness.rerender(PopoverComponent, popProps, "popover");
    const codeBlockCard = findByTestId(popTree, "companion-quick-quote-block-b-0");
    assert.ok(codeBlockCard, `quick-quote.tsx (${os}) 应渲染代码块卡片`);
    const codeTextNode = findAll(
      codeBlockCard,
      (node) => node.type === "Text" && collectText(node).includes("const ok = true;"),
    )[0];
    assert.ok(codeTextNode);
    assert.equal(
      flattenStyle(codeTextNode.props.style).fontFamily,
      expectedFont,
      `quick-quote.tsx (${os}) codeText fontFamily`,
    );
    quoteHarness.unmount();
  }
});

// ============================================================================
// 5. 统一门禁 1: 全仓 i18n 双语对齐门禁（自动扫描 client/**/messages.ts）
// ============================================================================

test("统一门禁：全仓 client/**/messages.ts 中 en 与 zh-CN 键名、非空值及 {{...}} 插值变量 100% 双向对称", async () => {
  const messageFiles = listFilesRecursive(
    join(REPO_ROOT, "client"),
    (absPath) => absPath.endsWith("/messages.ts") || absPath.endsWith("\\messages.ts"),
  ).sort();

  assert.ok(messageFiles.length >= 5, `预期至少扫描到 5 份 messages.ts，实际为 ${messageFiles.length}`);

  let auditedModules = 0;
  let auditedKeys = 0;
  const issues = [];

  for (const absPath of messageFiles) {
    const relPath = relative(REPO_ROOT, absPath).split("\\").join("/");
    const mod = await import(pathToFileURL(absPath).href);
    const translationExports = Object.entries(mod).filter(
      ([, exported]) =>
        exported &&
        typeof exported === "object" &&
        exported.resources &&
        typeof exported.resources === "object" &&
        "en" in exported.resources &&
        "zh-CN" in exported.resources,
    );

    assert.ok(
      translationExports.length >= 1,
      `${relPath} 必须至少导出一个含 resources.en 与 resources["zh-CN"] 的翻译模块`,
    );

    for (const [exportName, bundle] of translationExports) {
      auditedModules += 1;
      const enFlat = flattenResourceTree(bundle.resources.en);
      const zhFlat = flattenResourceTree(bundle.resources["zh-CN"]);
      const enKeys = Object.keys(enFlat).sort();
      const zhKeys = Object.keys(zhFlat).sort();

      for (const key of enKeys) {
        if (!(key in zhFlat)) {
          issues.push(`${relPath} (${exportName}): zh-CN 缺少键 "${key}"`);
        }
      }
      for (const key of zhKeys) {
        if (!(key in enFlat)) {
          issues.push(`${relPath} (${exportName}): en 缺少键 "${key}"`);
        }
      }

      for (const key of enKeys) {
        if (!(key in zhFlat)) continue;
        auditedKeys += 1;
        const enVal = enFlat[key];
        const zhVal = zhFlat[key];
        if (typeof enVal !== "string" || enVal.trim().length === 0) {
          issues.push(`${relPath} (${exportName}): en["${key}"] 为空`);
        }
        if (typeof zhVal !== "string" || zhVal.trim().length === 0) {
          issues.push(`${relPath} (${exportName}): zh-CN["${key}"] 为空`);
        }
        const enVars = extractInterpolationVars(enVal);
        const zhVars = extractInterpolationVars(zhVal);
        if (JSON.stringify(enVars) !== JSON.stringify(zhVars)) {
          issues.push(
            `${relPath} (${exportName})["${key}"]: 插值变量不一致 en=${JSON.stringify(enVars)} zh-CN=${JSON.stringify(zhVars)}`,
          );
        }
      }
    }
  }

  assert.ok(auditedModules >= 5, `至少应校验 5 个翻译模块，实际 ${auditedModules}`);
  assert.ok(auditedKeys > 100, `全仓翻译键数量异常偏少：${auditedKeys}`);
  assert.deepEqual(issues, [], `全仓 i18n 双语对齐门禁失败：\n${issues.join("\n")}`);
});

// ============================================================================
// 6. 统一门禁 2: RN/Web 静态边界门禁（严禁裸写 fontFamily: "monospace" / 'monospace'）
// ============================================================================

test("统一门禁：client/**/*.{ts,tsx} 严禁 StyleSheet 或内联样式裸写 fontFamily: \"monospace\" / 'monospace'", () => {
  // 自检检测器本身有效，避免静态门禁失效
  assert.equal(findBareMonospaceStyleViolations('const s = { fontFamily: "monospace" };').length, 1);
  assert.equal(findBareMonospaceStyleViolations("const s = { fontFamily: 'monospace' };").length, 1);
  assert.equal(findBareMonospaceStyleViolations("const s = { fontFamily: `monospace` };").length, 1);
  const linePreservedHits = findBareMonospaceStyleViolations(
    ["/*", " * multi-line comment", " */", "const ok = 1;", "const bad = { fontFamily: `monospace` };"].join("\n"),
  );
  assert.equal(linePreservedHits.length, 1);
  assert.equal(linePreservedHits[0].line, 5, "stripComments 必须保留多行注释后的真实原始行号");
  assert.equal(
    findBareMonospaceStyleViolations(
      'const f = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });',
    ).length,
    0,
  );
  assert.equal(
    findBareMonospaceStyleViolations("const css = `code { font-family: ui-monospace, monospace; }`;").length,
    0,
  );

  const clientSourceFiles = [
    join(REPO_ROOT, "index.client.tsx"),
    ...listFilesRecursive(
      join(REPO_ROOT, "client"),
      (absPath) => absPath.endsWith(".ts") || absPath.endsWith(".tsx"),
    ).sort(),
  ];

  assert.ok(clientSourceFiles.length >= 20, `预期扫描 client/ 下至少 20 份 TS/TSX 源码，实际为 ${clientSourceFiles.length}`);

  const violations = [];
  for (const absPath of clientSourceFiles) {
    const relPath = relative(REPO_ROOT, absPath).split("\\").join("/");
    const source = readFileSync(absPath, "utf8");
    for (const hit of findBareMonospaceStyleViolations(source)) {
      violations.push(`${relPath}:${hit.line} -> ${hit.text}`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `发现裸写 fontFamily: "monospace"（iOS 失效风险），请改用 client/monospace-font.ts：\n${violations.join("\n")}`,
  );
});

// ============================================================================
// 7. P2-5 client-harness 目录模块解析回归（跳过目录本身命中 index.ts，不触发 EISDIR）
// ============================================================================

test("P2-5 client-harness resolveLocalModulePath：自动解析目录模块 ./host-compat 不会触发 EISDIR", () => {
  const harness = createMiniReactHarness();
  const host = createHostContextStub({
    settingsState: {
      status: "ready",
      values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: false },
    },
  });

  try {
    const bridgeMod = transpileAndLoadModule(
      "client/chat-typography-bridge.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: harness.react,
        "react-native": { View: "View" },
        "@getpaseo/plugin/client": host.clientModule,
        "../shared/chat-typography-settings": chatTypographySettings,
      },
      { autoResolveRelative: true },
    );
    assert.equal(typeof bridgeMod.ChatTypographyBridge, "function");
    assert.equal(typeof bridgeMod.useSyncChatTypography, "function");
    const result = harness.render(
      bridgeMod.ChatTypographyBridge,
      { layout: { platform: "ios", compact: true } },
      "bridge-dir-module",
    );
    assert.equal(result, null);
  } finally {
    harness.unmount();
    clearTranspileCache();
  }
});

// ============================================================================
// 8. 统一门禁 3: React / React Native 真实运行时边界 AST 门禁
//    防止假测试桩掩盖 React.memo/forwardRef 对象误判、RN 裸文本崩溃、Web 专属属性与非法样式单位
// ============================================================================

function findReactAndRnRuntimeViolations(source, fileName) {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const jsxComponentNames = new Set();
  const violations = [];
  const skipStyleChecks =
    fileName.startsWith("client/host-compat/") ||
    fileName.endsWith("theme-doc.ts") ||
    fileName.endsWith("demo.ts");

  function lineOf(node) {
    return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  }

  function collectJsxNames(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      if (/^[A-Z][A-Za-z0-9_]*$/.test(tag)) {
        jsxComponentNames.add(tag);
      }
    }
    ts.forEachChild(node, collectJsxNames);
  }
  collectJsxNames(sf);

  const rnCoreComponents = new Set(["View", "Text", "Pressable", "ScrollView", "TextInput", "FlatList"]);
  const rnContainerComponents = new Set(["View", "Pressable", "ScrollView"]);
  const webOnlyProps = new Set(["onClick", "className", "htmlFor", "aria-label"]);
  const forbiddenTryHooks = new Set(["useRpc", "useSubscription"]);

  function visit(node, insideTryBlock = false) {
    if (ts.isTryStatement(node)) {
      visit(node.tryBlock, true);
      if (node.catchClause) visit(node.catchClause, insideTryBlock);
      if (node.finallyBlock) visit(node.finallyBlock, insideTryBlock);
      return;
    }

    if (
      insideTryBlock &&
      ts.isCallExpression(node)
    ) {
      const calleeName = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : null;
      if (calleeName && forbiddenTryHooks.has(calleeName)) {
        violations.push(
          `${fileName}:${lineOf(node)} 禁止在 try 块内直接调用 ${calleeName}（违反 React Rules of Hooks，请改用 ErrorBoundary 或独立子组件）`,
        );
      }
    }

    const nextInsideTryBlock =
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
        ? false
        : insideTryBlock;

    if (
      ts.isBinaryExpression(node) &&
      [
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ].includes(node.operatorToken.kind)
    ) {
      const pair = [
        [node.left, node.right],
        [node.right, node.left],
      ];
      for (const [lhs, rhs] of pair) {
        if (
          ts.isTypeOfExpression(lhs) &&
          ts.isIdentifier(lhs.expression) &&
          ts.isStringLiteral(rhs) &&
          rhs.text === "function" &&
          jsxComponentNames.has(lhs.expression.text)
        ) {
          violations.push(
            `${fileName}:${lineOf(node)} 禁止用 typeof ${lhs.expression.text} === "function" 判断 JSX 组件（React.memo/forwardRef 真实运行时为 object）`,
          );
        }
      }
    }

    if (ts.isJsxElement(node)) {
      const tag = node.openingElement.tagName.getText(sf);
      if (rnContainerComponents.has(tag)) {
        for (const ch of node.children) {
          if (ts.isJsxText(ch) && ch.getText(sf).replace(/\s+/g, "").length > 0) {
            violations.push(`${fileName}:${lineOf(ch)} <${tag}> 内禁止直接放置裸文本，必须包裹在 <Text> 中`);
          }
          if (ts.isJsxExpression(ch) && ch.expression) {
            if (ts.isStringLiteral(ch.expression) || ts.isNoSubstitutionTemplateLiteral(ch.expression)) {
              violations.push(`${fileName}:${lineOf(ch)} <${tag}> 内禁止直接渲染字符串字面量，必须包裹在 <Text> 中`);
            }
          }
        }
      }
      if (rnCoreComponents.has(tag)) {
        for (const attr of node.openingElement.attributes.properties) {
          if (ts.isJsxAttribute(attr) && webOnlyProps.has(attr.name.getText(sf))) {
            violations.push(`${fileName}:${lineOf(attr)} React Native 组件 <${tag}> 禁止使用 Web 专属属性 ${attr.name.getText(sf)}`);
          }
        }
      }
    }

    if (ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      if (rnCoreComponents.has(tag)) {
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr) && webOnlyProps.has(attr.name.getText(sf))) {
            violations.push(`${fileName}:${lineOf(attr)} React Native 组件 <${tag}> 禁止使用 Web 专属属性 ${attr.name.getText(sf)}`);
          }
        }
      }
    }

    if (!skipStyleChecks && ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      const propName = node.name.text;
      if (
        propName === "fontWeight" &&
        ts.isNumericLiteral(node.initializer)
      ) {
        violations.push(`${fileName}:${lineOf(node)} React Native fontWeight 应使用字符串（如 "600"），禁止裸数字`);
      }
      if (
        /^(fontSize|lineHeight|padding|paddingHorizontal|paddingVertical|paddingTop|paddingBottom|paddingLeft|paddingRight|margin|marginTop|marginBottom|marginLeft|marginRight|borderRadius|borderWidth|gap|rowGap|columnGap|minHeight|maxHeight|minWidth|maxWidth)$/.test(
          propName,
        ) &&
        ts.isStringLiteral(node.initializer) &&
        /px$/i.test(node.initializer.text.trim())
      ) {
        violations.push(`${fileName}:${lineOf(node)} React Native 样式 ${propName} 禁止使用 px 字符串`);
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextInsideTryBlock));
  }

  visit(sf);
  return violations;
}

test("统一门禁：全仓客户端源码通过 React.memo/forwardRef 与 React Native 运行时边界 AST 校验", () => {
  // 自检：确保门禁能精确拦截已知线上缺陷模式
  assert.equal(
    findReactAndRnRuntimeViolations(
      'const x = typeof GlobalInboxPanel === "function" ? <GlobalInboxPanel /> : null;',
      "sample.tsx",
    ).length,
    1,
  );
  assert.equal(
    findReactAndRnRuntimeViolations("const x = <View>bare text</View>;", "sample.tsx").length,
    1,
  );
  assert.equal(
    findReactAndRnRuntimeViolations('const x = <Pressable onClick={() => {}} />;', "sample.tsx").length,
    1,
  );
  assert.equal(
    findReactAndRnRuntimeViolations('const s = { fontSize: "12px", fontWeight: 600 };', "sample.tsx").length,
    2,
  );
  assert.equal(
    findReactAndRnRuntimeViolations(
      'const x = GlobalInboxPanel ? <GlobalInboxPanel /> : null; const ok = <View><Text>hi</Text></View>;',
      "sample.tsx",
    ).length,
    0,
  );
  assert.equal(
    findReactAndRnRuntimeViolations(
      "function Bad() { try { return useRpc(contract); } catch { return null; } }",
      "sample.tsx",
    ).length,
    1,
    "必须拦截 try 块内直接调用 useRpc",
  );
  assert.equal(
    findReactAndRnRuntimeViolations(
      "function BadSub() { try { return useSubscription(contract, {}, () => {}); } catch { return null; } }",
      "sample.tsx",
    ).length,
    1,
    "必须拦截 try 块内直接调用 useSubscription",
  );
  assert.equal(
    findReactAndRnRuntimeViolations(
      "function Good() { const rpc = useRpc(contract); try { return rpc(); } catch { return null; } }",
      "sample.tsx",
    ).length,
    0,
    "允许在 try 块外调用 useRpc、仅在 try 块内调用返回的 invoker",
  );

  const clientSourceFiles = [
    join(REPO_ROOT, "index.client.tsx"),
    ...listFilesRecursive(
      join(REPO_ROOT, "client"),
      (absPath) => absPath.endsWith(".ts") || absPath.endsWith(".tsx"),
    ).sort(),
  ];
  const violations = [];
  for (const absPath of clientSourceFiles) {
    const relPath = relative(REPO_ROOT, absPath).split("\\").join("/");
    const source = readFileSync(absPath, "utf8");
    violations.push(...findReactAndRnRuntimeViolations(source, relPath));
  }
  assert.deepEqual(
    violations,
    [],
    `发现 React / React Native 运行时边界违规：\n${violations.join("\n")}`,
  );
});

test("v1.3.1 F-Client 加固：client-harness 严检 Hook 顺序/数量与真实 SDK 主题/useAgent，且 3 项 P2 修复生效", async () => {
  // 1. client-harness Hook 序列校验（错序 / 少调 / 多调）
  {
    const h = createMiniReactHarness();
    function OrderBroken({ flip }) {
      if (flip) {
        h.react.useRef(1);
        h.react.useState(0);
      } else {
        h.react.useState(0);
        h.react.useRef(1);
      }
      return null;
    }
    h.render(OrderBroken, { flip: false }, "order");
    assert.throws(
      () => h.rerender(OrderBroken, { flip: true }, "order"),
      /change in the order of Hooks/i,
    );

    function FewerBroken({ early }) {
      h.react.useState(0);
      if (early) return null;
      h.react.useRef(1);
      return null;
    }
    h.render(FewerBroken, { early: false }, "fewer");
    assert.throws(
      () => h.rerender(FewerBroken, { early: true }, "fewer"),
      /fewer hooks/i,
    );

    function MoreBroken({ extra }) {
      h.react.useState(0);
      if (extra) h.react.useRef(1);
      return null;
    }
    h.render(MoreBroken, { extra: false }, "more");
    assert.throws(
      () => h.rerender(MoreBroken, { extra: true }, "more"),
      /more hooks/i,
    );
    h.unmount();
  }

  // 2. LIGHT_THEME / DARK_THEME 对齐真实 SDK status* 键名，默认 useAgent(null) 短路不调 selector(null)
  {
    const lightHost = createHostContextStub({ mode: "light" });
    const darkHost = createHostContextStub({ mode: "dark" });
    for (const hostStub of [lightHost, darkHost]) {
      assert.equal(typeof hostStub.theme.colors.statusDanger, "string");
      assert.equal(typeof hostStub.theme.colors.statusWarning, "string");
      assert.equal(typeof hostStub.theme.colors.statusSuccess, "string");
    }
    let selectorCalled = false;
    const result = lightHost.clientModule.useAgent(null, (agent) => {
      selectorCalled = true;
      return agent.workspaceId;
    });
    assert.equal(result, null);
    assert.equal(selectorCalled, false, "useAgent(null) 应与真实 SDK 一致短路返回 null");
  }

  // 3. P2: native-chat-renderer 外链优先走 openExternalUrl，不可用时回退 Linking.openURL
  {
    const externalOpened = [];
    const h1 = createMiniReactHarness();
    const rn1 = createReactNativeStub({ os: "ios" });
    const host1 = createHostContextStub({
      settingsState: {
        status: "ready",
        values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
      },
      openExternalUrl: async (href) => {
        externalOpened.push(href);
      },
    });
    const mod1 = transpileAndLoadModule("client/native-chat-renderer.tsx", {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: h1.react,
      "react/jsx-runtime": h1.jsxRuntime,
      "react-native": rn1,
      "@getpaseo/plugin/client": host1.clientModule,
      "@getpaseo/plugin/client/ui": host1.uiModule,
      "../shared/chat-typography-settings": chatTypographySettings,
      "../shared/preferences-settings": preferencesSettingsMod,
      "./messages": { prismMessages },
      "./native-chat-markdown": nativeChatMarkdown,
    });
    const tree1 = h1.render(mod1.NativeDenseAssistantMessage, {
      item: {
        type: "plugin",
        kind: mod1.denseAssistantMessageKind,
        version: 1,
        data: { text: "See [Docs](https://example.com/docs)" },
      },
      theme: host1.theme,
      layout: { compact: true, platform: "ios" },
    });
    const linkNode1 = findAll(
      tree1,
      (node) => node?.type === "Text" && typeof node?.props?.onPress === "function",
    )[0];
    assert.ok(linkNode1);
    linkNode1.props.onPress();
    await Promise.resolve();
    assert.deepEqual(externalOpened, ["https://example.com/docs"]);
    assert.deepEqual(rn1.openedUrls, []);
    h1.unmount();

    // 回退到 Linking.openURL
    const h2 = createMiniReactHarness();
    const rn2 = createReactNativeStub({ os: "android" });
    const host2 = createHostContextStub({
      settingsState: {
        status: "ready",
        values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
      },
    });
    const mod2 = transpileAndLoadModule("client/native-chat-renderer.tsx", {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: h2.react,
      "react/jsx-runtime": h2.jsxRuntime,
      "react-native": rn2,
      "@getpaseo/plugin/client": host2.clientModule,
      "@getpaseo/plugin/client/ui": host2.uiModule,
      "../shared/chat-typography-settings": chatTypographySettings,
      "../shared/preferences-settings": preferencesSettingsMod,
      "./messages": { prismMessages },
      "./native-chat-markdown": nativeChatMarkdown,
    });
    const tree2 = h2.render(mod2.NativeDenseAssistantMessage, {
      item: {
        type: "plugin",
        kind: mod2.denseAssistantMessageKind,
        version: 1,
        data: { text: "See [Fallback](https://example.com/fallback)" },
      },
      theme: host2.theme,
      layout: { compact: true, platform: "android" },
    });
    const linkNode2 = findAll(
      tree2,
      (node) => node?.type === "Text" && typeof node?.props?.onPress === "function",
    )[0];
    assert.ok(linkNode2);
    linkNode2.props.onPress();
    await Promise.resolve();
    assert.deepEqual(rn2.openedUrls, ["https://example.com/fallback"]);
    h2.unmount();
  }

  // 4. P2: unread-tracker useSideChatUnreadVersion 传入模块级稳定 subscribe 函数
  {
    const subscribeFns = [];
    const snapshotFns = [];
    const mod = transpileAndLoadModule("client/status/unread-tracker.ts", {
      react: {
        useSyncExternalStore(subscribe, getSnapshot) {
          subscribeFns.push(subscribe);
          snapshotFns.push(getSnapshot);
          return getSnapshot();
        },
      },
      "@getpaseo/plugin/client": {},
      "../companion/model": { isSideChatAgent: () => false },
    });
    mod.useSideChatUnreadVersion();
    mod.useSideChatUnreadVersion();
    assert.equal(subscribeFns.length, 2);
    assert.equal(subscribeFns[0], subscribeFns[1], "subscribe 必须为模块级稳定函数引用");
    assert.equal(snapshotFns[0], snapshotFns[1], "getSnapshot 必须为模块级稳定函数引用");
  }

  // 5. P2: completion-card returnInput 补齐 Android 防裁字样式
  {
    let capturedStyles = null;
    const h = createMiniReactHarness();
    const rn = createReactNativeStub({
      os: "android",
      StyleSheet: {
        create: (styles) => {
          capturedStyles = styles;
          return styles;
        },
        hairlineWidth: 1,
        flatten: flattenStyle,
      },
    });
    const host = createHostContextStub();
    transpileAndLoadModule("client/matter/completion-card.tsx", {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: h.react,
      "react/jsx-runtime": h.jsxRuntime,
      "react-native": rn,
      "@getpaseo/plugin/client": { ...host.clientModule, defineTranslations: (x) => x, useAgents: () => [], useRpc: () => async () => ({}) },
      "@getpaseo/plugin/client/ui": { ...host.uiModule, TextInput: "TextInput" },
      "../icons": { companionIcons: {} },
      "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
      "../status/comet-border": { isDarkTheme: () => false },
      "./board-store": { useCachedWorkspaceBoardSnapshot: () => null },
    });
    assert.ok(capturedStyles?.returnInput, "应定义 returnInput 样式");
    assert.equal(capturedStyles.returnInput.includeFontPadding, false);
    assert.equal(capturedStyles.returnInput.textAlignVertical, "center");
    assert.ok(
      capturedStyles.returnInput.minHeight >= 28,
      `returnInput.minHeight 应 >= 28，实际为 ${capturedStyles.returnInput.minHeight}`,
    );
    assert.equal(capturedStyles.returnInput.height, undefined, "不应硬编码过矮的 height: 26 裁切 Android 文字");
  }
});
