import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import * as pending from "../client/companion/pending-quotes.ts";
import * as attachment from "../client/companion/quote-attachment.ts";
import { companionMessages } from "../client/companion/messages.ts";
import * as format from "../client/companion/quote-format.ts";
import * as selection from "../client/companion/selection.ts";
import {
  asideDisplayTitle,
  asideTitleKey,
  canDispatchFromAgent,
  canLaunchSideChat,
  deriveAdaptiveAsideTitle,
  extractAssistantReplies,
  formatAnnotatedCitations,
  formatBlockForDisplay,
  formatRelativeTimeZh,
  isGenericAsideTitle,
  isNativeSubagent,
  isReviewAgent,
  legacySourceKey,
  nextAsideTitle,
  normalizeProviderModel,
  planSideChatCloseAndReturn,
  quoteRecentReply,
  relatedGroup,
  reviewSourceKey,
  sideChatSource,
  sourceKey,
  splitReplyIntoBlocks,
  stripMarkdownForPreview,
  workerState,
} from "../client/companion/model.ts";

const baseAgent = {
  parentAgent: { id: "parent", hostId: "local" },
  metadata: {},
  status: "idle",
  requiresAttention: false,
  attentionReason: null,
  backgroundWork: { count: 0 },
  background: false,
};

test("background 旁聊正确归入 aside，而普通 background helper 仍排除在子代理之外", () => {
  assert.equal(
    relatedGroup({ ...baseAgent, background: true, metadata: { [sourceKey]: "parent" } }, "local", "parent"),
    "aside",
  );
  assert.equal(
    relatedGroup({ ...baseAgent, background: false, metadata: { [legacySourceKey]: "parent" } }, "local", "parent"),
    "aside",
  );
  assert.equal(relatedGroup({ ...baseAgent, background: true }, "local", "parent"), null);
  assert.equal(relatedGroup(baseAgent, "local", "parent"), "idle");
  assert.equal(relatedGroup({ ...baseAgent, status: "closed" }, "local", "parent"), null);
  assert.equal(
    relatedGroup({ ...baseAgent, background: true, status: "closed", metadata: { [sourceKey]: "parent" } }, "local", "parent"),
    "aside",
  );
  assert.equal(
    relatedGroup({
      ...baseAgent,
      background: true,
      status: "closed",
      archivedAt: "2026-12-25T00:00:00.000Z",
      metadata: { [sourceKey]: "parent" },
    }, "local", "parent"),
    null,
  );
  assert.equal(relatedGroup(baseAgent, "remote", "parent"), null);
});

test("workerState 区分待审批、出错、运行中、后台任务、待查看与空闲", () => {
  assert.equal(workerState(baseAgent).label, "空闲");
  assert.equal(workerState({ ...baseAgent, status: "running", attentionReason: "permission" }).label, "待审批");
  assert.equal(workerState({ ...baseAgent, status: "error" }).group, "attention");
  assert.equal(workerState({ ...baseAgent, requiresAttention: true, attentionReason: "finished" }).label, "待查看");
  assert.equal(workerState({ ...baseAgent, backgroundWork: { count: 2 } }).group, "active");
});

test("normalizeProviderModel 处理空串、缺失与多段模型 ID", () => {
  assert.equal(normalizeProviderModel("pi", "magpie/k2/gemini-4-neon", null), "pi/magpie/k2/gemini-4-neon");
  assert.equal(normalizeProviderModel("codex", "", "gpt-6.1-sol"), "codex/gpt-6.1-sol");
  assert.equal(normalizeProviderModel("codex", "  ", ""), "codex/default");
});

test("nextAsideTitle 在归档旧旁聊后不与现有名称碰撞", () => {
  assert.equal(nextAsideTitle([]), "旁聊 1");
  assert.equal(nextAsideTitle(["旁聊 2"]), "旁聊 3");
  assert.equal(nextAsideTitle(["架构讨论", "旁聊 4"]), "旁聊 5");
  assert.equal(asideDisplayTitle({ title: "旁聊 1", metadata: { [asideTitleKey]: "校验讨论" } }), "校验讨论");
  assert.equal(asideDisplayTitle({ title: "用户手动重命名", metadata: { [asideTitleKey]: "旧推导标题" } }), "用户手动重命名");
  assert.equal(asideDisplayTitle({ title: null, metadata: {} }), "新旁聊");
});

test("splitReplyIntoBlocks 正确拆分标题、列表项、段落与围栏代码块", () => {
  const md = [
    "## 方案建议",
    "",
    "第一段普通说明。",
    "紧跟的一行。",
    "",
    "- 列表第一条",
    "- 列表第二条",
    "",
    "```ts",
    "const x = 1;",
    "",
    "const y = 2;",
    "```",
  ].join("\n");

  const blocks = splitReplyIntoBlocks(md);
  assert.equal(blocks.length, 5);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["heading", "paragraph", "list", "list", "code"],
  );
  assert.ok(blocks[4].text.includes("const x = 1;") && blocks[4].text.includes("const y = 2;"));
});

test("extractAssistantReplies 跳过工具调用与空消息并按最新优先返回", () => {
  const entries = [
    { seq: 1, item: { type: "user_message", text: "你好" } },
    { seq: 2, item: { type: "assistant_message", text: "第一条回复" } },
    { seq: 3, item: { type: "tool_call", text: "ls" } },
    { seq: 4, item: { type: "assistant_message", text: "   \n" } },
    { seq: 5, item: { type: "assistant_message", text: "第二条回复\n- 细节" } },
  ];
  const replies = extractAssistantReplies(entries);
  assert.equal(replies.length, 2);
  assert.equal(replies[0].seq, 5);
  assert.equal(replies[1].seq, 2);
});

test("formatAnnotatedCitations 输出带逐段批注的 Markdown 且不截坏代理对字符", () => {
  const multi = formatAnnotatedCitations(
    [
      { text: "使用悲观锁", note: "改为乐观锁" },
      { text: "保留旧接口", note: "" },
    ],
    "历史回复批注",
  );
  assert.ok(multi.includes("[#1]\n> 使用悲观锁\n批注：改为乐观锁"));
  assert.ok(multi.includes("[#2]\n> 保留旧接口"));

  const emojiQuote = quoteRecentReply([{ seq: 1, item: { type: "assistant_message", text: "🧪".repeat(1605) } }], "引用");
  assert.ok(emojiQuote.includes("部分内容已截断"));
  assert.ok(emojiQuote.includes("🧪".repeat(1600) + "…"));
});

test("stripMarkdownForPreview 与 formatBlockForDisplay 清理展示噪音且保留原始引用文本", () => {
  const raw =
    "核验基线为 **本机 `v0.22.3` 源码** 和 [Changelog](https://github.com/getpaseo/paseo/blob/v0.22.3/CHANGELOG.md)。";
  assert.equal(stripMarkdownForPreview(raw), "核验基线为 本机 v0.22.3 源码 和 Changelog。");

  const blocks = splitReplyIntoBlocks("## **标题** `A`\n\n" + raw + "\n\n```ts\nconst a = 1;\n```");
  assert.equal(formatBlockForDisplay(blocks[0]), "标题 A");
  assert.equal(formatBlockForDisplay(blocks[1]), "核验基线为 本机 v0.22.3 源码 和 Changelog。");
  assert.equal(formatBlockForDisplay(blocks[2]), "const a = 1;");
  // 原始 block.text 仍保留完整 Markdown 供插入草稿
  assert.ok(blocks[1].text.includes("[Changelog](https://github.com/getpaseo/paseo/blob/v0.22.3/CHANGELOG.md)"));
  assert.ok(blocks[2].text.startsWith("```ts"));
});

test("isNativeSubagent 准确识别原生子代理并排除旁聊与历史后台审阅会话", () => {
  assert.equal(isNativeSubagent({ parentAgent: { hostId: "local", id: "parent" }, metadata: {} }), true);
  assert.equal(isNativeSubagent({ parentAgent: null, metadata: {} }), false);
  assert.equal(
    isNativeSubagent({ parentAgent: { hostId: "local", id: "parent" }, metadata: { [sourceKey]: "parent" } }),
    false,
  );
  assert.equal(
    isNativeSubagent({ parentAgent: { hostId: "local", id: "parent" }, metadata: { [reviewSourceKey]: "parent" } }),
    false,
  );
  assert.equal(isReviewAgent({ metadata: { [reviewSourceKey]: "parent" } }), true);
  assert.equal(isReviewAgent({ metadata: {} }), false);
});

test("isGenericAsideTitle、deriveAdaptiveAsideTitle 与 formatRelativeTimeZh 正确提取自适应旁聊标题与时间", () => {
  assert.equal(isGenericAsideTitle("旁聊 4"), true);
  assert.equal(isGenericAsideTitle("新旁聊"), true);
  assert.equal(isGenericAsideTitle("New agent"), true);
  assert.equal(isGenericAsideTitle("参考 subagent 重构旁聊"), false);

  assert.equal(
    deriveAdaptiveAsideTitle("> 引用内容\n请问一下，旁聊现在的交互能不能参考 subagent？"),
    "旁聊现在的交互能不能参考 subagent",
  );
  assert.equal(
    deriveAdaptiveAsideTitle("帮我看下为什么这里会内存泄漏。另外再查一下日志", 16),
    "为什么这里会内存泄漏",
  );

  const now = Date.parse("2026-12-22T16:00:00Z");
  assert.equal(formatRelativeTimeZh("2026-12-22T15:59:40Z", now), "刚刚");
  assert.equal(formatRelativeTimeZh("2026-12-22T15:55:00Z", now), "5 分钟前");
  assert.equal(formatRelativeTimeZh("2026-12-22T13:00:00Z", now), "3 小时前");
  assert.equal(formatRelativeTimeZh("2026-12-21T12:00:00Z", now), "昨天");
});

test("planSideChatCloseAndReturn closes Explorer side-chat tab, hides Explorer, and focuses parent", () => {
  const plan = planSideChatCloseAndReturn(
    {
      explorer: { visible: true },
      panes: [
        { id: "pane-main", kind: "main" },
        { id: "pane-exp", kind: "explorer" },
      ],
      tabs: [
        { id: "tab-main", paneId: "pane-main", panelId: "paseo/agent", params: { agentId: "main-1" } },
        { id: "tab-files", paneId: "pane-exp", panelId: "paseo/files", params: {} },
        { id: "tab-side", paneId: "pane-exp", panelId: "paseo/agent", params: { agentId: "side-1" } },
      ],
    },
    "side-1",
    "main-1",
  );

  assert.deepEqual(plan.tabIdsToClose, ["tab-side"]);
  assert.equal(plan.hideExplorer, true);
  assert.equal(plan.parentTabId, "tab-main");
});

test("planSideChatCloseAndReturn keeps Explorer open when side chat lives in a main split pane", () => {
  const plan = planSideChatCloseAndReturn(
    {
      explorer: { visible: true },
      panes: [
        { id: "pane-left", kind: "main" },
        { id: "pane-right", kind: "main" },
        { id: "pane-exp", kind: "explorer" },
      ],
      tabs: [
        { id: "tab-main", paneId: "pane-left", panelId: "paseo/agent", params: { agentId: "main-1" } },
        { id: "tab-side", paneId: "pane-right", panelId: "paseo/agent", params: { agentId: "side-1" } },
      ],
    },
    "side-1",
    "main-1",
  );

  assert.deepEqual(plan.tabIdsToClose, ["tab-side"]);
  assert.equal(plan.hideExplorer, false);
  assert.equal(plan.parentTabId, "tab-main");
});

test("planSideChatCloseAndReturn handles missing parent tab and compact overlay (paneId: null)", () => {
  const plan = planSideChatCloseAndReturn(
    {
      explorer: { visible: true },
      panes: [{ id: "pane-main", kind: "main" }],
      tabs: [{ id: "tab-side", paneId: null, panelId: "paseo/agent", params: { agentId: "side-1" } }],
    },
    "side-1",
    "main-1",
  );

  assert.deepEqual(plan.tabIdsToClose, ["tab-side"]);
  assert.equal(plan.hideExplorer, true);
  assert.equal(plan.parentTabId, null);
  assert.equal(plan.parentTabInExplorerId, null);
  assert.equal(plan.parentTabIsSheet, false);
});

test("planSideChatCloseAndReturn identifies hidden Explorer tabs and separates parent tabs stuck in Explorer", () => {
  const planHidden = planSideChatCloseAndReturn(
    {
      explorer: { visible: true },
      panes: [{ id: "pane-main", kind: "main" }],
      tabs: [
        { id: "tab-side", paneId: "pane-exp-hidden", panelId: "paseo/agent", params: { agentId: "side-1" } },
        { id: "tab-parent-exp", paneId: "pane-exp-hidden", panelId: "paseo/agent", params: { agentId: "main-1" } },
      ],
    },
    "side-1",
    "main-1",
  );
  assert.deepEqual(planHidden.tabIdsToClose, ["tab-side"]);
  assert.equal(planHidden.hideExplorer, true);
  assert.equal(planHidden.parentTabId, null);
  assert.equal(planHidden.parentTabInExplorerId, "tab-parent-exp");
  assert.equal(planHidden.parentTabIsSheet, false);

  const planSheet = planSideChatCloseAndReturn(
    {
      explorer: { visible: true },
      panes: [{ id: "pane-main", kind: "main" }],
      tabs: [
        { id: "tab-side", paneId: "pane-exp", panelId: "paseo/agent", params: { agentId: "side-1" } },
        { id: "tab-parent-sheet", paneId: null, panelId: "paseo/agent", params: { agentId: "main-1" } },
      ],
    },
    "side-1",
    "main-1",
  );
  assert.equal(planSheet.parentTabId, "tab-parent-sheet");
  assert.equal(planSheet.parentTabInExplorerId, null);
  assert.equal(planSheet.parentTabIsSheet, true);

  assert.equal(canDispatchFromAgent({ labels: {}, metadata: {} }), true);
  assert.equal(canDispatchFromAgent({ labels: { "matter.role": "lead" }, metadata: {} }), true);
  assert.equal(canDispatchFromAgent({ labels: { "matter.role": "worker" }, metadata: {} }), false);
  assert.equal(canDispatchFromAgent({ metadata: { [sourceKey]: "main-1" } }), false);
  assert.equal(canDispatchFromAgent({ background: true, metadata: {} }), false);
});

const COMPANION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client/companion");
const HOST_COMPAT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client/host-compat");

// Run the real TSX handlers without loading React Native or contacting a host.
function mountCompanion(name, target, globals = {}, modules = {}) {
  const fileName = name + ".tsx";
  const entryPath = path.join(COMPANION_DIR, fileName);
  const source = readFileSync(entryPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const effects = [];
  const ref = { kind: "agent", hostId: target.hostId, id: target.agentId, key: "ref" };
  const agentSnapshot = { ...target, id: ref.id, ref, metadata: {}, ...modules.agent };
  const imports = {
    react: {
      useRef: (current) => ({ current }), useId: () => "instance", useState: (v) => [v],
      useMemo: (fn) => fn(), useCallback: (fn) => fn, useLayoutEffect: (fn) => fn(),
      useEffect: (fn) => effects.push(fn),
    },
    "react/jsx-runtime": { jsx: (_, props) => props, jsxs: (_, props) => props },
    "react-native": { StyleSheet: { create: (styles) => styles } },
    "@getpaseo/plugin/client": {
      useTranslation: () => ({ t: (key) => key }),
      useAgent: (_, select) => select(agentSnapshot),
      usePaseo: () => ({}), ...modules.client,
    },
    "@getpaseo/plugin/client/ui": { useToast: () => modules.toast ?? { show() {}, error: assert.fail } },
    "../icons": { companionIcons: {}, inlineSvgMarkup: () => "" },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "../status/status-pill": { statusPillPalette: () => ({}) },
    "../settings": { useCompanionPreferences: () => ({ enableCompanion: true, enableSelectionBar: true }) },
    "./pending-quotes": { ...pending, usePendingQuotes: pending.getPendingQuotes },
    "./quote-attachment": attachment, "./selection": selection, "./quote-format": format,
    "./model": { asideDisplayTitle, canLaunchSideChat, sideChatSource, isReviewAgent, isNativeSubagent },
    "./pill": modules.pill,
  };
  const context = createContext({
    setTimeout: () => 1,
    clearTimeout() {},
    console: { ...console, warn() {} },
    Symbol,
    Map,
    Set,
    WeakSet,
    WeakMap,
    Array,
    Object,
    Date,
    Math,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    ...globals,
  });
  const hostCompatCache = new Map();
  function resolveHostCompatFile(fromDir, specifier) {
    if (!specifier.startsWith(".")) return null;
    const candidate = path.resolve(fromDir, specifier);
    const withExt = candidate.endsWith(".ts") || candidate.endsWith(".tsx") ? candidate : `${candidate}.ts`;
    const rel = path.relative(HOST_COMPAT_DIR, withExt);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return withExt;
  }
  function loadHostCompat(absPath) {
    if (hostCompatCache.has(absPath)) return hostCompatCache.get(absPath);
    const modSource = readFileSync(absPath, "utf8");
    const { outputText: modCode } = ts.transpileModule(modSource, {
      fileName: absPath,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const moduleObj = { exports: {} };
    hostCompatCache.set(absPath, moduleObj.exports);
    const modDir = path.dirname(absPath);
    const modRequire = (specifier) => {
      if (specifier in imports) return imports[specifier];
      if (specifier === "../icons.ts" || specifier === "../icons") return imports["../icons"];
      const resolvedCompat = resolveHostCompatFile(modDir, specifier);
      if (resolvedCompat) return loadHostCompat(resolvedCompat);
      return {};
    };
    const fn = runInContext(`(function(exports, require, module) {\n${modCode}\n})`, context, {
      filename: path.basename(absPath),
    });
    fn(moduleObj.exports, modRequire, moduleObj);
    hostCompatCache.set(absPath, moduleObj.exports);
    return moduleObj.exports;
  }
  const moduleObj = { exports: {} };
  const entryRequire = (specifier) => {
    if (specifier in imports) return imports[specifier];
    const resolvedCompat = resolveHostCompatFile(COMPANION_DIR, specifier);
    if (resolvedCompat) return loadHostCompat(resolvedCompat);
    return {};
  };
  const entryFn = runInContext(`(function(exports, require, module) {\n${outputText}\n})`, context, {
    filename: fileName,
  });
  entryFn(moduleObj.exports, entryRequire, moduleObj);
  const props = {
    agentId: target.agentId, workspaceId: target.workspaceId, host: { id: target.hostId },
    layout: { platform: "web" }, theme: { colors: {} },
  };
  return { ...moduleObj.exports, props, ref, mount: () => effects.map((fn) => fn()) };
}

function eventNode() {
  const handlers = {};
  return {
    handlers,
    addEventListener(type, fn) { handlers[type] = fn; },
    removeEventListener(type, fn) { if (handlers[type] === fn) delete handlers[type]; },
  };
}

test("quote-pill 分屏绑定及触发时均要求会话归属和唯一输入框，Enter 与发送按钮共用校验", async () => {
  const target = { hostId: "a", workspaceId: "w", agentId: "shared" };
  const remote = { ...target, hostId: "b" };
  const draft = pending.addPendingQuote(target, { quote: "本地" });
  const other = pending.addPendingQuote(remote, { quote: "远端" });
  const textarea = { ...eventNode(), value: "提问", hasAttribute: (name) => name === "data-composer-input" };
  const root = { ...eventNode(), contains: (el) => el === textarea };
  const button = { nodeType: 1, closest: (s) => s.includes("button") ? button : root,
    getAttribute: (key) => key === "aria-label" ? "发送" : null };
  const inputs = [textarea];
  const roots = [root, {}];
  const marker = { id: pending.quoteMarkerPrefix(target) + "footer" };
  const chat = { contains: (el) => el === marker };
  const chats = [chat];
  const slot = { querySelectorAll: () => inputs, contains: (el) => el === root };
  const content = { nextElementSibling: slot, contains: (el) => el === chat };
  const rail = { parentElement: { parentElement: { parentElement: content } } };
  const track = { closest: () => rail };
  const anchor = { closest: () => track };
  content.parentElement = {
    firstElementChild: content,
    querySelectorAll: (s) => ({
      '[data-testid="composer-track-scroll"]': [track],
      '[data-testid="agent-chat-scroll"]': chats,
      '[id^="paseo-companion-sel-anchor-"]': [marker],
      '[data-testid="message-input-root"]': roots,
    })[s],
  };
  const composer = { attachments: [{ sourceId: "native", item: { id: "existing" } }], prompt: textarea.value, setPrompt(text) { this.prompt = text; } };
  const composers = [composer];
  const sent = [];
  let resolutions = 0;
  let anchorId;
  const document = { getElementById: (id) => id === anchorId ? anchor : null };
  const ui = mountCompanion("quote-pill", target, { document }, { client: {
    useComposers: () => composers,
    usePaseo: () => ({ agents: { ref: (ref) => ({ send: async (text) => sent.push({ ref, text }) }) } }),
  } });
  const Pill = ui.createPendingQuotesPill(() => {
    resolutions++;
    return composers;
  });
  assert.equal(Pill({ ...ui.props, host: { id: "b" } }), null);
  anchorId = Pill(ui.props).nativeID;
  assert.ok(anchorId.includes(encodeURIComponent(pending.quoteTargetKey(target))));
  ui.mount();
  assert.deepEqual(root.handlers, {}, "两个输入区域无法唯一绑定");
  roots.pop();
  const cleanup = ui.mount();
  function fire(type, el, extra = {}) {
    const calls = [];
    root.handlers[type]({
      type, key: "Enter", target: el, currentTarget: root, ...extra,
      preventDefault: () => calls.push("prevent"), stopPropagation: () => calls.push("stop"),
      stopImmediatePropagation: () => calls.push("immediate"),
    });
    return calls;
  }
  function passthrough() {
    assert.deepEqual(fire("keydown", textarea), []);
    assert.deepEqual(fire("click", button), []);
    assert.equal(composer.prompt, "提问");
    assert.deepEqual(sent, []);
    assert.deepEqual(pending.getPendingQuotes(target), [draft]);
  }
  roots.push({});
  passthrough();
  roots.pop();
  inputs.push({});
  passthrough();
  inputs.pop();
  chats.push({});
  passthrough();
  chats.pop();
  marker.id = pending.quoteMarkerPrefix(remote) + "footer";
  passthrough();
  marker.id = "";
  passthrough();
  marker.id = pending.quoteMarkerPrefix(target) + "footer";
  composers.push({});
  passthrough();
  composers.pop();
  composers.pop();
  passthrough();
  composers.push(composer);
  textarea.value = "另一个会话";
  passthrough();
  textarea.value = "提问";
  assert.deepEqual(fire("keydown", { ...textarea }), []);
  assert.deepEqual(fire("keydown", textarea, { isComposing: true }), []);
  resolutions = 0;
  assert.deepEqual(fire("keydown", textarea), ["prevent", "stop", "immediate"]);
  await new Promise(setImmediate);
  assert.equal(resolutions, 1, "校验通过后只准备同一个输入框");
  assert.deepEqual(sent, []);
  assert.equal(composer.prompt, "> 本地\n\n提问");
  assert.equal(composer.attachments[0].item.id, "existing");
  assert.deepEqual(fire("keydown", textarea), [], "second submit stays native");
  pending.addPendingQuote(target, { quote: "第二条" });
  textarea.value = composer.prompt = "继续";
  assert.deepEqual(fire("click", button), ["prevent", "stop", "immediate"]);
  await new Promise(setImmediate);
  assert.deepEqual(sent, []);
  assert.equal(composer.prompt, "> 第二条\n\n继续");
  assert.deepEqual(pending.getPendingQuotes(target), []);
  assert.deepEqual(pending.clearPendingQuotes(remote), [other]);
  assert.deepEqual(textarea.handlers, {});
  for (const dispose of cleanup) dispose?.();
  assert.deepEqual(root.handlers, {});
});

test("引用提示在中英文下均指向现有的插入操作，不承诺回车直发", () => {
  for (const locale of ["en", "zh-CN"]) {
    const messages = companionMessages.resources[locale];
    assert.doesNotMatch(messages.composerUnavailable, /Send with quotes|带引用发送/i);
    for (const key of ["queuedQuote", "queuedNote", "queuedInMain"]) {
      assert.doesNotMatch(messages[key], /Enter.*send|回车.*发送/i);
    }
    for (const key of ["queuedPending", "queuedPendingInMain"]) {
      assert.match(messages[key], /\{\{action\}\}/);
    }
  }
});

test("手动插入失败后保留引用和弹层，输入框恢复后可用原按钮重试", () => {
  const target = { hostId: "h", workspaceId: "w", agentId: "retry-insert" };
  const saved = pending.addPendingQuote(target, { quote: "本地" });
  const composers = [], errors = [], notices = [];
  const ui = mountCompanion("quote-pill", target, {}, {
    toast: { show: message => notices.push(message), error: message => errors.push(message) },
  });
  let Popover, closed = 0;
  const Pill = ui.createPendingQuotesPill(() => composers);
  const pill = Pill({ ...ui.props, openPopover: component => { Popover = component; } });
  pill.children[0].onPress();
  const drawer = Popover({ ...ui.props, close: () => closed++ });
  function findInsert(node) {
    if (node?.testID === "companion-quote-insert-btn") return node;
    if (node?.children) return [node.children].flat().map(findInsert).find(Boolean);
  }
  const insert = findInsert(drawer);
  assert.equal(insert.label, "insertQuotes");
  insert.onPress();
  assert.deepEqual(errors, ["composerUnavailable"]);
  assert.deepEqual(pending.getPendingQuotes(target), [saved]);
  assert.equal(closed, 0);
  composers.push({ prompt: "正文", setPrompt(text) { this.prompt = text; } });
  insert.onPress();
  assert.equal(composers[0].prompt, "> 本地\n\n正文");
  assert.deepEqual(pending.getPendingQuotes(target), []);
  assert.deepEqual(notices, ["quotesPrepared"]);
  assert.equal(closed, 1);
});

test("selection-bar 区分暂存和原生附件，划词与旁聊使用当前主机和工作区", async () => {
  const target = { hostId: "remote", workspaceId: "ws", agentId: "agent" };
  const scroll = {};
  const bubble = { nodeType: 1, closest: (s) => s.includes("agent-chat-scroll") ? scroll
    : s.includes("assistant-message") ? bubble : null };
  const selected = {
    rangeCount: 1, anchorNode: bubble, focusNode: bubble, toString: () => "划词内容",
    getRangeAt: () => ({ getBoundingClientRect: () => ({ width: 25, height: 10, top: 60 }) }),
    removeAllRanges() {},
  };
  const buttons = [];
  let markerId;
  const document = {
    ...eventNode(), body: { appendChild() {} },
    getElementById: (id) => id === markerId ? { closest: () => scroll } : null,
    createElement(tag) {
      const el = { ...eventNode(), style: {}, appendChild() {}, remove() {}, setAttribute() {},
        getBoundingClientRect: () => ({ width: 100 }) };
      if (tag === "button") buttons.push(el);
      return el;
    },
  };
  const window = { ...eventNode(), getSelection: () => selected, innerWidth: 800 };
  const opened = [];
  const notices = [], composers = [], attachments = [];
  const ui = mountCompanion("selection-bar", target, { document, window, setTimeout: (fn) => fn() }, {
    toast: { show: message => notices.push(message), error: assert.fail },
    client: { usePaseo: () => ({ agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }) } }) },
    pill: {
      createForkedSideChat: async () => ({ id: "aside" }), focusComposer() {},
      openSideChatInExplorer: (...args) => opened.push(args),
    },
  });
  const Footer = ui.createSelectionCiteFooter({
    i18n: { t: (_, key, options) => options?.action ? [key, options.action].join("/") : key },
    composers: () => composers, workspaceLayout: (id) => id,
  });
  markerId = Footer(ui.props).nativeID;
  assert.ok(markerId.startsWith(pending.quoteMarkerPrefix(target)));
  ui.mount();
  function clickQuote() {
    buttons.length = 0;
    document.handlers.mouseup({});
    buttons[0].handlers.click();
  }
  clickQuote();
  assert.equal(notices.pop(), "queuedPending/insertQuotes");
  assert.deepEqual(pending.clearPendingQuotes(target).map((q) => q.quote), ["划词内容"]);
  assert.equal(pending.getPendingQuotes(target.agentId).length, 0);
  composers.push({ addAttachment: item => attachments.push(item), focus: async () => {} });
  clickQuote();
  assert.equal(notices.pop(), "queuedQuote");
  assert.equal(attachments.length, 1);
  assert.equal(pending.getPendingQuotes(target).length, 0);
  document.handlers.mouseup({});
  buttons.at(-1).handlers.click();
  await new Promise(setImmediate);
  assert.deepEqual(opened, [["ws", "aside", "remote"]]);
});

test("selection-bar 划词「问旁聊」允许 L1 事项主会话，禁止 L2 worker、普通子代理与旁聊会话", async () => {
  async function probeSelectionBar(agentOverrides) {
    const target = { hostId: "remote", workspaceId: "ws", agentId: "agent-sel" };
    const scroll = {};
    const bubble = {
      nodeType: 1,
      closest: (s) => (s.includes("agent-chat-scroll") ? scroll : s.includes("assistant-message") ? bubble : null),
    };
    const selected = {
      rangeCount: 1,
      anchorNode: bubble,
      focusNode: bubble,
      toString: () => "划词测试片段",
      getRangeAt: () => ({ getBoundingClientRect: () => ({ width: 32, height: 12, top: 60, left: 40 }) }),
      removeAllRanges() {},
    };
    const buttons = [];
    let markerId;
    const document = {
      ...eventNode(),
      body: { appendChild() {} },
      getElementById: (id) => (id === markerId ? { closest: () => scroll } : null),
      createElement(tag) {
        const el = {
          ...eventNode(),
          children: [],
          style: {},
          appendChild(child) { this.children.push(child); },
          remove() {},
          setAttribute() {},
          getBoundingClientRect: () => ({ width: 100 }),
        };
        if (tag === "button") buttons.push(el);
        return el;
      },
    };
    const window = { ...eventNode(), getSelection: () => selected, innerWidth: 800 };
    const opened = [];
    const forked = [];
    const ui = mountCompanion(
      "selection-bar",
      target,
      { document, window, setTimeout: (fn) => fn() },
      {
        agent: agentOverrides,
        toast: { show() {}, error: assert.fail },
        client: { usePaseo: () => ({ agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }) } }) },
        pill: {
          createForkedSideChat: async (args) => {
            forked.push(args);
            return { id: "aside-l1" };
          },
          focusComposer() {},
          openSideChatInExplorer: (...args) => opened.push(args),
        },
      },
    );
    const Footer = ui.createSelectionCiteFooter({
      i18n: { t: (_, key) => key },
      composers: () => [],
      workspaceLayout: (id) => id,
    });
    markerId = Footer(ui.props).nativeID;
    const cleanups = ui.mount();
    document.handlers.mouseup?.({});
    const labels = buttons.map((button) => button.children.map((child) => child.textContent ?? "").join(""));
    return {
      buttons,
      labels,
      forked,
      opened,
      dispose: () => {
        for (const cleanup of cleanups) cleanup?.();
      },
    };
  }

  // L1 事项主会话（有 parentAgent 且 matter.role=lead）：允许划词「问旁聊」
  const lead = await probeSelectionBar({
    parentAgent: { id: "l0-root", hostId: "remote" },
    labels: { "matter.role": "lead" },
    metadata: {},
  });
  assert.deepEqual(lead.labels, ["quote", "annotate", "askSideChat"]);
  lead.buttons[2].handlers.click();
  await new Promise(setImmediate);
  assert.equal(lead.forked.length, 1);
  assert.deepEqual(lead.opened, [["ws", "aside-l1", "remote"]]);
  lead.dispose();

  // L2 worker 子会话：禁止划词「问旁聊」
  const worker = await probeSelectionBar({
    parentAgent: { id: "l1-lead", hostId: "remote" },
    labels: { "matter.role": "worker" },
    metadata: {},
  });
  assert.deepEqual(worker.labels, ["quote", "annotate"]);
  worker.dispose();

  // 无 lead 标记的普通子代理：禁止划词「问旁聊」
  const subagent = await probeSelectionBar({
    parentAgent: { id: "l0-root", hostId: "remote" },
    metadata: {},
  });
  assert.deepEqual(subagent.labels, ["quote", "annotate"]);
  subagent.dispose();

  // 旁聊会话本身：禁止继续套娃「问旁聊」
  const aside = await probeSelectionBar({
    parentAgent: { id: "l0-root", hostId: "remote" },
    metadata: { [sourceKey]: "l0-root" },
  });
  assert.deepEqual(aside.labels, ["quoteToMain", "annotateToMain"]);
  aside.dispose();
});

test("Android Hermes 缺失 Intl.RelativeTimeFormat / Intl.NumberFormat 时旁聊相对时间与格式化平滑降级不崩溃", async () => {
  const { formatRelativeTime } = await import("../client/companion/messages.ts");
  const { formatMatterProgress } = await import("../client/matter/model.ts");
  const { createVisualDemo } = await import("../client/visual/demo.ts");

  const origRtf = Intl.RelativeTimeFormat;
  const origNf = Intl.NumberFormat;
  const now = Date.parse("2026-12-28T04:00:00Z");
  const zhT = (key) => (key === "justNow" ? "刚刚" : String(key));
  const enT = (key) => (key === "justNow" ? "just now" : String(key));

  try {
    Object.defineProperty(Intl, "RelativeTimeFormat", { value: undefined, configurable: true, writable: true });
    Object.defineProperty(Intl, "NumberFormat", { value: undefined, configurable: true, writable: true });

    assert.equal(formatRelativeTime("2026-12-28T03:59:30Z", "zh-CN", zhT, now), "刚刚");
    assert.equal(formatRelativeTime("2026-12-28T03:55:00Z", "zh-CN", zhT, now), "5 分钟前");
    assert.equal(formatRelativeTime("2026-12-28T01:00:00Z", "zh-CN", zhT, now), "3 小时前");
    assert.equal(formatRelativeTime("2026-12-27T01:00:00Z", "zh-CN", zhT, now), "昨天");
    assert.equal(formatRelativeTime("2026-12-25T01:00:00Z", "zh-CN", zhT, now), "3 天前");
    assert.equal(formatRelativeTime("2026-11-20T01:00:00Z", "zh-CN", zhT, now), "上个月");

    assert.equal(formatRelativeTime("2026-12-28T03:59:30Z", "en", enT, now), "just now");
    assert.equal(formatRelativeTime("2026-12-28T03:59:00Z", "en", enT, now), "1 minute ago");
    assert.equal(formatRelativeTime("2026-12-28T03:55:00Z", "en", enT, now), "5 minutes ago");
    assert.equal(formatRelativeTime("2026-12-27T01:00:00Z", "en", enT, now), "yesterday");
    assert.equal(formatRelativeTime("2026-11-20T01:00:00Z", "en", enT, now), "last month");

    const progress = formatMatterProgress({ progress: 72, subagents: [] }, undefined, "zh-CN");
    assert.deepEqual(progress, { pct: 72, label: "72%" });

    const demo = createVisualDemo({
      locale: "zh-CN",
      t: (_bundle, key, params) => (params?.value != null ? `${params.value}ms` : String(key)),
    });
    assert.equal(typeof demo.html, "string");
    assert.match(demo.html, /1\.42%/);
  } finally {
    Object.defineProperty(Intl, "RelativeTimeFormat", { value: origRtf, configurable: true, writable: true });
    Object.defineProperty(Intl, "NumberFormat", { value: origNf, configurable: true, writable: true });
  }
});
