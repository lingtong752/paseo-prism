import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { companionMessages } from "../client/companion/messages.ts";
import {
  asideDisplayTitle,
  canLaunchSideChat,
  extractAssistantReplies,
  formatBlockForDisplay,
  isReviewAgent,
  sideChatSource,
  sourceKey,
} from "../client/companion/model.ts";
import { matterMessages } from "../client/matter/messages.ts";
import { prismMessages } from "../client/messages.ts";
import { visualMessages } from "../client/visual/messages.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import { buildSmartDispatchGuidance, createMatterAgentTools } from "../server/matter/tools.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";

const ROOT = process.cwd();

const mockTheme = {
  mode: "light",
  colors: {
    surface0: "#FFFFFF",
    surface1: "#F7F7F8",
    surface2: "#ECECEE",
    foreground: "#18181B",
    foregroundMuted: "#71717A",
    border: "#E4E4E7",
    accent: "#2563EB",
    accentForeground: "#FFFFFF",
    statusSuccess: "#16A34A",
    statusWarning: "#D97706",
    statusDanger: "#DC2626",
  },
};

function createHookRuntime() {
  let cursor = 0;
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let pendingEffects = [];

  const ReactMock = {
    Fragment: Symbol.for("react.fragment"),
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props ?? {}),
          children: children.length <= 1 ? children[0] : children,
        },
      };
    },
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        states[idx] = typeof next === "function" ? next(states[idx]) : next;
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      const prev = memos[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        memos[idx] = { value: factory(), deps };
      }
      return memos[idx].value;
    },
    useCallback(fn, deps) {
      return ReactMock.useMemo(() => fn, deps);
    },
    useEffect(fn, deps) {
      const idx = cursor++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        pendingEffects.push({ idx, fn, deps });
      }
    },
  };

  const jsxRuntime = {
    Fragment: ReactMock.Fragment,
    jsx(type, props) {
      return { type, props: props ?? {} };
    },
    jsxs(type, props) {
      return { type, props: props ?? {} };
    },
  };

  function render(Component, props) {
    cursor = 0;
    pendingEffects = [];
    const tree = Component(props);
    const queue = pendingEffects;
    pendingEffects = [];
    for (const entry of queue) {
      effects[entry.idx]?.cleanup?.();
      const cleanup = entry.fn();
      effects[entry.idx] = { deps: entry.deps, cleanup: typeof cleanup === "function" ? cleanup : null };
    }
    return tree;
  }

  function expand(node) {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === "function") {
      return expand(node.type(node.props ?? {}));
    }
    if (node.props && "children" in node.props) {
      return { ...node, props: { ...node.props, children: expand(node.props.children) } };
    }
    return node;
  }

  function unmount() {
    for (const entry of effects) entry?.cleanup?.();
  }

  return { ReactMock, jsxRuntime, render, expand, unmount };
}

function collectNodes(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  if (typeof node === "object") {
    out.push(node);
    if (node.props?.children) collectNodes(node.props.children, out);
  }
  return out;
}

function loadTsxModule(relPath, mocks) {
  const filePath = path.join(ROOT, relPath);
  const src = fs.readFileSync(filePath, "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: filePath,
  });
  const mod = { exports: {} };
  const customRequire = (spec) => {
    if (spec in mocks) return mocks[spec];
    throw new Error(`Unexpected require(${JSON.stringify(spec)}) in ${relPath}`);
  };
  new Function("require", "module", "exports", outputText)(customRequire, mod, mod.exports);
  return mod.exports;
}

function makeReactNativeMock() {
  return {
    ActivityIndicator: "ActivityIndicator",
    Pressable: "Pressable",
    StyleSheet: { create: (s) => s, hairlineWidth: 1 },
    Text: "Text",
    TextInput: "TextInput",
    View: "View",
  };
}

function flattenMessages(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") out[key] = v;
    else if (v && typeof v === "object") flattenMessages(v, key, out);
  }
  return out;
}

function extractPlaceholders(str) {
  return [...str.matchAll(/\{\{\s*([^},\s]+)/g)].map((m) => m[1]).sort();
}

test("P2-1 QuickQuotePill: 宽屏桌面 Web 隐藏、窄屏 compact Web 与原生移动展示，支持选回复分块引用/批注/问旁聊与角色权限边界", async () => {
  const runtime = createHookRuntime();
  let currentAgent = {
    id: "agent-l1",
    hostId: "h1",
    workspaceId: "ws1",
    title: "Checkout L1",
    status: "idle",
    archivedAt: null,
    labels: { "matter.role": "lead" },
    metadata: {},
    ref: { hostId: "h1", id: "agent-l1" },
  };
  let prefs = { enableCompanion: true, enableSelectionBar: true };
  const staged = [];
  const toasts = [];
  const forkedCalls = [];
  const openedExplorer = [];
  const focused = [];
  let refetchResult = {
    entries: [
      {
        seq: 12,
        item: {
          type: "assistant_message",
          text: "## Summary\n\nFirst paragraph detail.\n\n```ts\nconst x = 1;\n```",
        },
      },
      {
        seq: 18,
        item: {
          type: "assistant_message",
          text: "- Action item A\n- Action item B",
        },
      },
    ],
  };
  let refetchCount = 0;

  const { createQuickQuotePill } = loadTsxModule("client/companion/quick-quote.tsx", {
    react: runtime.ReactMock,
    "react/jsx-runtime": runtime.jsxRuntime,
    "react-native": makeReactNativeMock(),
    "../monospace-font": { MONOSPACE_FONT_FAMILY: "monospace" },
    "@getpaseo/plugin/client": {
      useAgent: (_id, selector) => selector(currentAgent),
      usePaseo: (() => {
        const stablePaseo = {
          agents: {
            ref: () => ({
              timeline: {
                refetch: async () => {
                  refetchCount++;
                  return refetchResult;
                },
              },
            }),
          },
        };
        return () => stablePaseo;
      })(),
      useTranslation: () => ({ t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key) }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      useToast: () => ({
        show: (m, o) => toasts.push({ level: o?.variant ?? "info", m }),
        error: (m) => toasts.push({ level: "error", m }),
      }),
    },
    "../icons": { companionIcons: { quote: {}, note: {}, sideChat: {} } },
    "../settings": { useCompanionPreferences: () => prefs },
    "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
    "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
    "./messages": { companionMessages },
    "./model": {
      asideDisplayTitle,
      canLaunchSideChat,
      extractAssistantReplies,
      formatBlockForDisplay,
      isReviewAgent,
      sideChatSource,
    },
    "./pending-quotes": {
      quoteAttachmentParams: (composers, target, input) => ({
        composers,
        targetAgentId: target.agentId,
        input,
      }),
    },
    "./pill": {
      createForkedSideChat: async (args) => {
        forkedCalls.push(args);
        return { id: "aside-new" };
      },
      openSideChatInExplorer: (_layout, id, hostId) => openedExplorer.push({ id, hostId }),
      focusComposer: async (_client, id) => focused.push(id),
    },
    "./quote-attachment": {
      stageQuoteToComposer: (args) => {
        staged.push(args);
        return "attached";
      },
    },
  });

  const client = {
    i18n: { t: (_mod, key) => key },
    composers: () => [],
    workspaceLayout: () => ({}),
  };
  const Pill = createQuickQuotePill(client);

  // 1. Hidden on wide desktop Web
  const webTree = runtime.render(Pill, {
    agentId: "agent-l1",
    workspaceId: "ws1",
    host: { id: "h1" },
    theme: mockTheme,
    layout: { platform: "web", compact: false },
    openPopover: () => {},
  });
  assert.equal(webTree, null, "桌面宽屏 Web 保持划词浮条，不渲染快捷引用胶囊");

  // 1b. Rendered on narrow / mobile compact Web and opens QuickQuotePopover
  let compactWebPopover = null;
  const compactWebTree = runtime.render(Pill, {
    agentId: "agent-l1",
    workspaceId: "ws1",
    host: { id: "h1" },
    theme: mockTheme,
    layout: { platform: "web", compact: true },
    openPopover: (Comp) => {
      compactWebPopover = Comp;
    },
  });
  assert.equal(compactWebTree?.props?.testID, "companion-quick-quote-pill", "窄屏 / 手机 Web 应展示快捷引用胶囊");
  compactWebTree.props.onPress();
  assert.equal(typeof compactWebPopover, "function");

  // 2. Rendered on iOS and opens QuickQuotePopover
  let PopoverComponent = null;
  const iosTree = runtime.render(Pill, {
    agentId: "agent-l1",
    workspaceId: "ws1",
    host: { id: "h1" },
    theme: mockTheme,
    layout: { platform: "ios", compact: true },
    openPopover: (Comp) => {
      PopoverComponent = Comp;
    },
  });
  assert.equal(iosTree?.props?.testID, "companion-quick-quote-pill");
  iosTree.props.onPress();
  assert.equal(typeof PopoverComponent, "function");

  // 3. Mount Popover on L1 session: fetches replies, allows Quote / Annotate / Ask Side Chat
  // Reset hook slots cleanly by using a fresh runtime bound to a fresh module load for the popover
  runtime.unmount();
  const popRuntime = createHookRuntime();
  const stablePopPaseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => {
            refetchCount++;
            return refetchResult;
          },
        },
      }),
    },
  };
  const { createQuickQuotePill: createQuickQuotePillForPop } = loadTsxModule("client/companion/quick-quote.tsx", {
    react: popRuntime.ReactMock,
    "react/jsx-runtime": popRuntime.jsxRuntime,
    "react-native": makeReactNativeMock(),
    "../monospace-font": { MONOSPACE_FONT_FAMILY: "monospace" },
    "@getpaseo/plugin/client": {
      useAgent: (_id, selector) => selector(currentAgent),
      usePaseo: () => stablePopPaseo,
      useTranslation: () => ({ t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key) }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      useToast: () => ({
        show: (m, o) => toasts.push({ level: o?.variant ?? "info", m }),
        error: (m) => toasts.push({ level: "error", m }),
      }),
    },
    "../icons": { companionIcons: { quote: {}, note: {}, sideChat: {} } },
    "../settings": { useCompanionPreferences: () => prefs },
    "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
    "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
    "./messages": { companionMessages },
    "./model": {
      asideDisplayTitle,
      canLaunchSideChat,
      extractAssistantReplies,
      formatBlockForDisplay,
      isReviewAgent,
      sideChatSource,
    },
    "./pending-quotes": {
      quoteAttachmentParams: (composers, target, input) => ({
        composers,
        targetAgentId: target.agentId,
        input,
      }),
    },
    "./pill": {
      createForkedSideChat: async (args) => {
        forkedCalls.push(args);
        return { id: "aside-new" };
      },
      openSideChatInExplorer: (_layout, id, hostId) => openedExplorer.push({ id, hostId }),
      focusComposer: async (_client, id) => focused.push(id),
    },
    "./quote-attachment": {
      stageQuoteToComposer: (args) => {
        staged.push(args);
        return "attached";
      },
    },
  });
  let PopoverForMount = null;
  const iosTree2 = popRuntime.render(createQuickQuotePillForPop(client), {
    agentId: "agent-l1",
    workspaceId: "ws1",
    host: { id: "h1" },
    theme: mockTheme,
    layout: { platform: "ios", compact: true },
    openPopover: (Comp) => {
      PopoverForMount = Comp;
    },
  });
  iosTree2.props.onPress();
  PopoverComponent = PopoverForMount;
  let closedCount = 0;
  const popProps = {
    agentId: "agent-l1",
    workspaceId: "ws1",
    host: { id: "h1" },
    theme: mockTheme,
    layout: { platform: "ios", compact: true },
    close: () => {
      closedCount++;
    },
  };

  popRuntime.render(PopoverComponent, popProps);
  await new Promise((r) => setImmediate(r));
  let popTree = popRuntime.render(PopoverComponent, popProps);
  let nodes = collectNodes(popTree);
  assert.equal(refetchCount, 1);
  // Latest reply (#1, seq 18) is selected first; reply tab #2 switches to seq 12 (3 blocks: heading, paragraph, code)
  const replyTab1 = nodes.find((n) => n.props?.testID === "companion-quick-quote-reply-1");
  assert.ok(replyTab1, "支持在多条历史回复间切换");
  replyTab1.props.onPress();
  popTree = popRuntime.render(PopoverComponent, popProps);
  nodes = collectNodes(popTree);
  assert.ok(nodes.find((n) => n.props?.testID === "companion-quick-quote-block-b-0"));
  assert.ok(nodes.find((n) => n.props?.testID === "companion-quick-quote-block-b-2"));

  // Annotate block b-1
  nodes.find((n) => n.props?.testID === "companion-quick-quote-annotate-b-1").props.onPress();
  popTree = popRuntime.render(PopoverComponent, popProps);
  nodes = collectNodes(popTree);
  nodes.find((n) => n.props?.testID === "companion-quick-quote-note-input-b-1").props.onChangeText("重点核查这里");
  popTree = popRuntime.render(PopoverComponent, popProps);
  nodes = collectNodes(popTree);
  nodes.find((n) => n.props?.testID === "companion-quick-quote-note-submit-b-1").props.onPress();
  assert.equal(staged.length, 1);
  assert.equal(staged[0].targetAgentId, "agent-l1");
  assert.equal(staged[0].input.quote, "First paragraph detail.");
  assert.equal(staged[0].input.note, "重点核查这里");
  assert.equal(closedCount, 1);

  // Ask side chat allowed on L1 (passes exact reply seq 12)
  const sideBtn = nodes.find((n) => n.props?.testID === "companion-quick-quote-side-b-0");
  assert.ok(sideBtn, "L1 事项主会话允许从移动端快捷引用发起旁聊");
  await sideBtn.props.onPress();
  assert.equal(forkedCalls.length, 1);
  assert.equal(forkedCalls[0].forkSeq, 12);
  assert.deepEqual(openedExplorer, [{ id: "aside-new", hostId: "h1" }]);
  assert.deepEqual(focused, ["aside-new"]);

  // 4. L2 worker hides "Ask in side chat"
  currentAgent = {
    ...currentAgent,
    id: "agent-worker",
    labels: { "matter.role": "worker" },
    parentAgent: { hostId: "h1", id: "agent-l1" },
    ref: { hostId: "h1", id: "agent-worker" },
  };
  popRuntime.render(PopoverComponent, { ...popProps, agentId: "agent-worker" });
  await new Promise((r) => setImmediate(r));
  popTree = popRuntime.render(PopoverComponent, { ...popProps, agentId: "agent-worker" });
  nodes = collectNodes(popTree);
  assert.equal(
    nodes.some((n) => typeof n.props?.testID === "string" && n.props.testID.startsWith("companion-quick-quote-side-")),
    false,
    "L2 worker 禁止展示「问旁聊」按钮",
  );

  // 5. Side chat targets parentAgentId ("带回主框") and hides "问旁聊"
  currentAgent = {
    ...currentAgent,
    id: "aside-1",
    title: "Side chat 1",
    labels: {},
    metadata: { [sourceKey]: "agent-main" },
    parentAgent: { hostId: "h1", id: "agent-main" },
    ref: { hostId: "h1", id: "aside-1" },
  };
  popRuntime.render(PopoverComponent, { ...popProps, agentId: "aside-1" });
  await new Promise((r) => setImmediate(r));
  popTree = popRuntime.render(PopoverComponent, { ...popProps, agentId: "aside-1" });
  nodes = collectNodes(popTree);
  assert.equal(
    nodes.some((n) => typeof n.props?.testID === "string" && n.props.testID.startsWith("companion-quick-quote-side-")),
    false,
  );
  nodes.find((n) => n.props?.testID === "companion-quick-quote-full-btn").props.onPress();
  assert.equal(staged[1].targetAgentId, "agent-main", "旁聊内快捷引用应自动路由到主会话");
  assert.equal(staged[1].input.sourceKind, "side-chat");

  // 6. Error state & retry
  refetchResult = { error: "timeout", entries: [] };
  // Trigger reload by changing agent ref
  currentAgent = { ...currentAgent, ref: { hostId: "h1", id: "aside-1-err" } };
  popRuntime.render(PopoverComponent, { ...popProps, agentId: "aside-1-err" });
  await new Promise((r) => setImmediate(r));
  let errTree = popRuntime.render(PopoverComponent, { ...popProps, agentId: "aside-1-err" });
  let errNodes = collectNodes(errTree);
  const retryBtn = errNodes.find((n) => n.props?.testID === "companion-quick-quote-retry");
  assert.ok(retryBtn, "读取失败时展示重试按钮");
  refetchResult = { entries: [] };
  retryBtn.props.onPress();
  popRuntime.render(PopoverComponent, { ...popProps, agentId: "aside-1-err" });
  await new Promise((r) => setImmediate(r));
  errTree = popRuntime.render(PopoverComponent, { ...popProps, agentId: "aside-1-err" });
  assert.ok(
    collectNodes(errTree).find((n) => n.props?.testID === "companion-quick-quote-empty"),
    "无助手回复时展示空态提示",
  );
});

test("P2-2 VisualReplyCard: 渲染报错条、跨端查看源码弹窗、一键回传修复与防重点击、降级态可看源码", async () => {
  const runtime = createHookRuntime();
  const sentPrompts = [];
  const toasts = [];
  let resolveSend = null;

  function mountVisualCard({ withHtmlFrame = true } = {}) {
    return loadTsxModule("client/visual/card.tsx", {
      react: runtime.ReactMock,
      "react/jsx-runtime": runtime.jsxRuntime,
      "react-native": makeReactNativeMock(),
      "../monospace-font": { MONOSPACE_FONT_FAMILY: "monospace" },
      "@getpaseo/plugin/client": {
        usePaseo: () => ({
          agents: {
            ref: (id) => ({
              send: (prompt) =>
                new Promise((resolve) => {
                  sentPrompts.push({ id, prompt });
                  resolveSend = resolve;
                }),
            }),
          },
        }),
        useTranslation: () => ({
          t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
        }),
      },
      "@getpaseo/plugin/client/ui": {
        HtmlFrame: withHtmlFrame ? "HtmlFrame" : undefined,
        Icon: "Icon",
        Modal: Object.assign("Modal", { Content: "ModalContent" }),
        ScrollView: "ScrollView",
        useToast: () => ({
          show: (m) => toasts.push(`INFO:${m}`),
          error: (m) => toasts.push(`ERR:${m}`),
        }),
      },
      "./demo": { createVisualDemo: () => ({}) },
      "./messages": { visualMessages },
      "./theme-doc": {
        buildThemeVars: () => ({}),
        wrapThemedVisualHtml: (html) => `<html>${html}</html>`,
      },
      "../icons": {
        companionIcons: { visual: {}, expand: {}, copy: {}, download: {}, note: {}, send: {}, chevronDown: {}, chevronUp: {} },
      },
      "../status/comet-border": { isDarkTheme: (theme) => theme.mode === "dark" },
      "../ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
      "../host-compat/env": { copyWebText: async () => true, downloadWebHtmlFile: () => true },
      "../host-compat/scroll-signal": { signalUserScrollUp() {} },
    });
  }

  const { VisualReplyCard } = mountVisualCard({ withHtmlFrame: true });
  const props = {
    item: { data: { title: "Latency Chart", subtitle: "P99", html: "<svg><script>broken(</script></svg>" } },
    theme: mockTheme,
    layout: { platform: "web", compact: false },
    host: { id: "h1" },
    agentId: "agent-main",
    timestamp: new Date("2026-12-26T00:00:00.000Z"),
  };

  function renderExpandedCard() {
    return runtime.expand(runtime.render(VisualReplyCard, props));
  }
  let cardTree = renderExpandedCard();
  let htmlFrame = collectNodes(cardTree).find((n) => n.props?.testID === "paseo-visual-html-frame");
  assert.ok(htmlFrame);

  // Deferred ResizeObserver single loop is ignored
  htmlFrame.props.onError({
    type: "script",
    message: "ResizeObserver loop completed with undelivered notifications.",
  });
  cardTree = renderExpandedCard();
  assert.equal(collectNodes(cardTree).some((n) => n.props?.testID === "paseo-visual-error-bar"), false);

  // Real script error displays error bar with View Source + Fix in Chat
  htmlFrame = collectNodes(cardTree).find((n) => n.props?.testID === "paseo-visual-html-frame");
  htmlFrame.props.onError({ type: "script", message: "SyntaxError: Unexpected end of input" });
  cardTree = renderExpandedCard();
  const errNodes = collectNodes(cardTree);
  const viewSourceBtn = errNodes.find((n) => n.props?.testID === "paseo-visual-view-source-btn");
  const repairBtn = errNodes.find((n) => n.props?.testID === "paseo-visual-repair-btn");
  assert.ok(viewSourceBtn, "报错条应提供查看源码按钮");
  assert.ok(repairBtn, "报错条应提供一键修复按钮");

  // Open source modal
  viewSourceBtn.props.onPress();
  cardTree = renderExpandedCard();
  const modalNodes = collectNodes(cardTree);
  const sourceModal = modalNodes.find((n) => n.props?.testID === "paseo-visual-source-modal");
  assert.ok(sourceModal, "点击查看源码应展开源码 Modal");
  assert.ok(
    modalNodes.some((n) => n.props?.children === "<svg><script>broken(</script></svg>"),
    "源码 Modal 应展示原始 HTML",
  );

  // Trigger one-click repair (with in-flight duplicate guard)
  const repairPromise = repairBtn.props.onPress();
  cardTree = renderExpandedCard();
  assert.equal(sentPrompts.length, 1);
  assert.equal(sentPrompts[0].id, "agent-main");
  assert.match(sentPrompts[0].prompt, /Latency Chart/);
  assert.match(sentPrompts[0].prompt, /SyntaxError: Unexpected end of input/);
  // While repairing, modal repair button is disabled
  const modalRepairBtn = collectNodes(cardTree).find((n) => n.props?.testID === "paseo-visual-source-repair-btn");
  assert.equal(modalRepairBtn?.props?.disabled, true);
  resolveSend();
  await repairPromise;
  assert.deepEqual(toasts, ["INFO:card.repairSent"]);

  // Fallback when HtmlFrame is unavailable still exposes View Source
  const fallbackRuntime = createHookRuntime();
  const { VisualReplyCard: FallbackCard } = loadTsxModule("client/visual/card.tsx", {
    react: fallbackRuntime.ReactMock,
    "react/jsx-runtime": fallbackRuntime.jsxRuntime,
    "react-native": makeReactNativeMock(),
    "../monospace-font": { MONOSPACE_FONT_FAMILY: "monospace" },
    "@getpaseo/plugin/client": {
      usePaseo: () => ({ agents: { ref: () => ({ send: async () => {} }) } }),
      useTranslation: () => ({ t: (k) => k }),
    },
    "@getpaseo/plugin/client/ui": {
      HtmlFrame: undefined,
      Icon: "Icon",
      Modal: Object.assign("Modal", { Content: "ModalContent" }),
      ScrollView: "ScrollView",
      useToast: () => ({ show() {}, error() {} }),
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
  const fallbackTree = fallbackRuntime.render(FallbackCard, props);
  assert.ok(
    collectNodes(fallbackTree).find((n) => n.props?.testID === "paseo-visual-fallback-source-btn"),
    "降级态应仍允许查看 HTML 源码",
  );
});

test("P2-3 maxL1Concurrency: 服务端提示词与 matter_spawn_agent 并发上限错误同步 L1/L2 并发配置（matter_get_config 已下线）", async () => {
  const capped = normalizeOrchestrationSettings({
    enableOrchestration: true,
    maxL1Concurrency: 2,
    maxL2Concurrency: 4,
  });
  const guidance = buildSmartDispatchGuidance(
    { agentId: "l0-root", workspaceId: "ws1", role: "master" },
    capped,
  );
  assert.match(guidance, /maxL1Concurrency.*2/);
  assert.match(guidance, /maxL2Concurrency.*4/);

  const tools = createMatterAgentTools({
    store: new MatterBoardStore({ persist: false }),
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => capped,
  });
  assert.equal(tools.find((tool) => tool.name === "matter_get_config"), undefined);
  assert.equal(tools.find((tool) => tool.name === "matter_clear_attention"), undefined);

  const spawnTool = tools.find((tool) => tool.name === "matter_spawn_agent");
  assert.ok(spawnTool);
  const root = {
    id: "l0-root",
    workspaceId: "ws1",
    cwd: "/repo/ws1",
    provider: "codex",
    model: "gpt-5.4",
    currentModeId: "full-access",
    availableModes: [{ id: "full-access", permissionTier: "dangerous", isUnattended: true }],
    status: "idle",
    labels: {},
    metadata: {},
  };
  const activeLeads = [
    {
      id: "lead-busy-1",
      workspaceId: "ws1",
      parentAgentId: "l0-root",
      title: "Lead Slot 1",
      status: "running",
      labels: { "paseo.parent-agent-id": "l0-root", "matter.role": "lead" },
      metadata: {},
    },
    {
      id: "lead-busy-2",
      workspaceId: "ws1",
      parentAgentId: "l0-root",
      title: "Lead Slot 2",
      status: "running",
      labels: { "paseo.parent-agent-id": "l0-root", "matter.role": "lead" },
      metadata: {},
    },
  ];
  const agentsById = new Map([[root.id, root], ...activeLeads.map((item) => [item.id, item])]);
  const paseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => (agentsById.has(id) ? { agent: agentsById.get(id) } : null),
      }),
      list: async () => ({
        entries: [...agentsById.values()].map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
    workspaces: {
      ref: () => ({
        refresh: async () => ({ id: "ws1", workspaceDirectory: "/repo/ws1" }),
        agents: {
          create: async () => {
            throw new Error("should not create when L1 concurrency cap is reached");
          },
        },
      }),
    },
    providers: {
      listModes: async () => ({ provider: "codex", modes: root.availableModes }),
      listModels: async () => ({ provider: "codex", models: [{ id: "gpt-5.4", provider: "codex", isDefault: true }] }),
    },
  };
  const result = await spawnTool.execute(
    { title: "Third Lead", prompt: "Do work", role: "lead" },
    { agent: root, paseo },
  );
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, "concurrency_limit");
  assert.equal(result.structuredContent.role, "lead");
  assert.equal(result.structuredContent.limit, 2);
  assert.equal(result.structuredContent.activeCount, 2);
  assert.equal(result.structuredContent.maxL1Concurrency, 2);
  assert.equal(result.structuredContent.maxL2Concurrency, 4);
  assert.deepEqual(
    result.structuredContent.activeChildren.map((child) => child.agentId),
    ["lead-busy-1", "lead-busy-2"],
  );
  assert.match(result.text, /maxL1Concurrency=2/);
  assert.match(result.text, /maxL2Concurrency=4/);
});

test("P2 双语对齐：companionMessages / visualMessages / matterMessages / prismMessages 键名与 {{...}} 插值 100% 双向一致", () => {
  for (const [name, mod] of [
    ["companionMessages", companionMessages],
    ["visualMessages", visualMessages],
    ["matterMessages", matterMessages],
    ["prismMessages", prismMessages],
  ]) {
    const en = flattenMessages(mod.resources.en);
    const zh = flattenMessages(mod.resources["zh-CN"]);
    assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), `${name} 中英文键名必须 100% 一致`);
    for (const key of Object.keys(en)) {
      assert.deepEqual(
        extractPlaceholders(en[key]),
        extractPlaceholders(zh[key]),
        `${name}.${key} 插值变量必须一致`,
      );
    }
  }
});
