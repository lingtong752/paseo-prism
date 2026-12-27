import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { z } from "zod";
import { companionMessages } from "../client/companion/messages.ts";
import {
  asideHasMessagesKey,
  canLaunchSideChat,
  extractLatestTimelineSeq,
  findReusableEmptySideChat,
  forkQuoteKey,
  forkSeqKey,
  isSideChatArchiveGuarded,
  planSideChatCloseAndReturn,
  SIDE_CHAT_ARCHIVE_CONFIRM_MS,
  sourceKey,
} from "../client/companion/model.ts";
import { classifyAgentLiveStatus } from "../client/status/model.ts";
import { sideChatLocaleKey, sideChatSourceKey } from "../shared/contracts.ts";
import { prismMessages } from "../client/messages.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function transpileAndRun(relPath, mocks = {}, globals = {}) {
  const absPath = path.join(REPO_ROOT, relPath);
  const source = readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: path.basename(absPath),
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const emptyProxy = new Proxy({}, { get: () => () => {} });
  const moduleObj = { exports: {} };
  const ctx = createContext({
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
    Date,
    RegExp,
    Error,
    JSON,
    ...globals,
  });
  const runner = runInContext(`(function(exports, require, module) {\n${outputText}\n})`, ctx, {
    filename: relPath,
  });
  runner(moduleObj.exports, (id) => (id in mocks ? mocks[id] : emptyProxy), moduleObj);
  return moduleObj.exports;
}

const makeCandidate = (overrides = {}) => ({
  id: "aside-1",
  status: "idle",
  archivedAt: null,
  parentAgent: { hostId: "local", id: "parent-1" },
  backgroundWork: { count: 0 },
  lastUserMessageAt: null,
  activeTurn: null,
  nextTurnPending: false,
  attentionReason: null,
  requiresAttention: false,
  updatedAt: "2026-12-26T00:00:10.000Z",
  metadata: {
    [sourceKey]: "parent-1",
    [forkSeqKey]: 12,
  },
  timelineEmpty: true,
  ...overrides,
});

test("findReusableEmptySideChat 命中同父会话对齐的空旁聊，并在父会话推进后拒绝旧空壳", () => {
  const aligned = makeCandidate({ id: "aside-aligned", metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 12 } });
  const stale = makeCandidate({
    id: "aside-stale",
    updatedAt: "2026-12-26T00:05:00.000Z",
    metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 10 },
  });
  const unpinned = makeCandidate({ id: "aside-unpinned", metadata: { [sourceKey]: "parent-1" } });

  assert.equal(
    findReusableEmptySideChat([stale, aligned, unpinned], {
      parentAgentId: "parent-1",
      parentLatestSeq: 12,
      requireTimelineVerified: true,
    })?.id,
    "aside-aligned",
  );

  // 父会话推进到 13 后，旧空壳（forkSeq=12）与无游标空壳都不再复用
  assert.equal(
    findReusableEmptySideChat([stale, aligned, unpinned], {
      parentAgentId: "parent-1",
      parentLatestSeq: 13,
      requireTimelineVerified: true,
    }),
    null,
  );

  // 父会话尚无消息（parentLatestSeq=0）时，无 forkSeq 的空壳允许复用
  assert.equal(
    findReusableEmptySideChat([unpinned], {
      parentAgentId: "parent-1",
      parentLatestSeq: 0,
      requireTimelineVerified: true,
    })?.id,
    "aside-unpinned",
  );

  // 无法读取父会话最新 seq（null）时，仍可复用干净空旁聊
  assert.equal(
    findReusableEmptySideChat([aligned], {
      parentAgentId: "parent-1",
      parentLatestSeq: null,
      requireTimelineVerified: true,
    })?.id,
    "aside-aligned",
  );
});

test("findReusableEmptySideChat 对带 forkQuote、带初始提问、已有消息、非 idle 或跨父会话的候选一律不复用", () => {
  const clean = makeCandidate();

  // 调用方传入划词引用或初始问题时不复用
  assert.equal(
    findReusableEmptySideChat([clean], { parentAgentId: "parent-1", parentLatestSeq: 12, quote: "选中段落" }),
    null,
  );
  assert.equal(
    findReusableEmptySideChat([clean], { parentAgentId: "parent-1", parentLatestSeq: 12, initialQuestion: "解释一下" }),
    null,
  );

  // 候选本身不符合空旁聊条件时不复用
  const ineligible = [
    makeCandidate({ id: "quoted", metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 12, [forkQuoteKey]: "引用" } }),
    makeCandidate({ id: "has-meta", metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 12, [asideHasMessagesKey]: true } }),
    makeCandidate({ id: "has-user-ts", lastUserMessageAt: "2026-12-26T00:01:00.000Z" }),
    makeCandidate({ id: "timeline-nonempty", timelineEmpty: false }),
    makeCandidate({ id: "timeline-unverified", timelineEmpty: undefined }),
    makeCandidate({ id: "archived", archivedAt: "2026-12-26T00:02:00.000Z" }),
    makeCandidate({ id: "running", status: "running" }),
    makeCandidate({ id: "closed", status: "closed" }),
    makeCandidate({ id: "permission", attentionReason: "permission" }),
    makeCandidate({ id: "bg-work", backgroundWork: { count: 1 } }),
    makeCandidate({ id: "active-turn", activeTurn: { turnId: "t1" } }),
    makeCandidate({ id: "other-parent", parentAgent: { id: "parent-2" }, metadata: { [sourceKey]: "parent-2", [forkSeqKey]: 12 } }),
  ];

  assert.equal(
    findReusableEmptySideChat(ineligible, {
      parentAgentId: "parent-1",
      parentLatestSeq: 12,
      requireTimelineVerified: true,
    }),
    null,
  );
});

test("extractLatestTimelineSeq 准确提取最大序号并区分已证实空时间线与未知序号", () => {
  assert.equal(extractLatestTimelineSeq([{ seqStart: 2, seqEnd: 5 }, { seqEnd: 9 }]), 9);
  assert.equal(extractLatestTimelineSeq([{ seq: 4 }]), 4);
  assert.equal(extractLatestTimelineSeq([], false), 0);
  assert.equal(extractLatestTimelineSeq([], true), null);
  assert.equal(extractLatestTimelineSeq([{}], false), null);
});

test("isSideChatArchiveGuarded 仅对 running / permission（含 initializing 与后台任务）开启护栏", () => {
  assert.equal(SIDE_CHAT_ARCHIVE_CONFIRM_MS, 3500);
  assert.equal(isSideChatArchiveGuarded("running"), true);
  assert.equal(isSideChatArchiveGuarded("permission"), true);
  assert.equal(isSideChatArchiveGuarded("initializing"), true);
  assert.equal(isSideChatArchiveGuarded({ liveStatus: "running" }), true);
  assert.equal(isSideChatArchiveGuarded({ liveStatus: "permission" }), true);
  assert.equal(isSideChatArchiveGuarded({ status: "running", attentionReason: null, backgroundWork: { count: 0 } }), true);
  assert.equal(isSideChatArchiveGuarded({ status: "idle", attentionReason: "permission", backgroundWork: { count: 0 } }), true);
  assert.equal(isSideChatArchiveGuarded({ status: "idle", attentionReason: null, backgroundWork: { count: 2 } }), true);

  assert.equal(isSideChatArchiveGuarded("idle"), false);
  assert.equal(isSideChatArchiveGuarded("unread"), false);
  assert.equal(isSideChatArchiveGuarded("error"), false);
  assert.equal(isSideChatArchiveGuarded("closed"), false);
  assert.equal(isSideChatArchiveGuarded(null), false);
  assert.equal(isSideChatArchiveGuarded(undefined), false);
  assert.equal(isSideChatArchiveGuarded({ liveStatus: "idle" }), false);
  assert.equal(isSideChatArchiveGuarded({ liveStatus: "unread" }), false);
  assert.equal(isSideChatArchiveGuarded({ liveStatus: "error" }), false);
  assert.equal(isSideChatArchiveGuarded({ status: "error", attentionReason: "error", backgroundWork: { count: 0 } }), false);
  assert.equal(isSideChatArchiveGuarded({ status: "idle", attentionReason: "finished", backgroundWork: { count: 0 } }), false);
});

test("resolveOrCreateSideChat 与 launchSideChat：无引用无提问复用空壳，父推进或带提问新建", async () => {
  const pillMod = transpileAndRun("client/companion/pill.tsx", {
    react: {
      useCallback: (fn) => fn,
      useEffect() {},
      useId: () => "id",
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
      useState: (v) => [v, () => {}],
    },
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: "Fragment" },
    "react-native": { Pressable: "Pressable", StyleSheet: { create: (s) => s }, Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {},
    "@getpaseo/plugin/client/ui": {},
    "../../shared/contracts": { forkQuoteKey, forkSeqKey, sideChatLocaleKey },
    "./messages": { companionMessages, formatRelativeTime: () => "刚刚" },
    "./model": {
      canLaunchSideChat,
      extractLatestTimelineSeq,
      findReusableEmptySideChat,
      isSideChatArchiveGuarded,
      SIDE_CHAT_ARCHIVE_CONFIRM_MS,
      sourceKey,
      asideTitleKey: "paseo-companion.aside-title",
      asideHasMessagesKey,
      deriveAdaptiveAsideTitle: () => null,
      normalizeProviderModel: (provider, model) => `${provider}/${model || "default"}`,
    },
    "../status/unread-tracker": { markSideChatViewed() {} },
  });

  let parentSeq = 20;
  let createdCount = 0;
  const createdPayloads = [];
  const sentMessages = [];
  const existingEmpty = makeCandidate({
    id: "aside-reusable",
    parentAgent: { hostId: "local", id: "main-1" },
    metadata: { [sourceKey]: "main-1", [forkSeqKey]: 20 },
  });
  let existingTimelineEntries = [];

  const paseo = {
    agents: {
      list: async ({ filter }) => {
        assert.equal(filter.includeBackground, true);
        assert.equal(filter.includeArchived, false);
        return { entries: [{ agent: existingEmpty }] };
      },
      ref: (target) => {
        const id = typeof target === "string" ? target : target.id;
        if (id === "main-1") {
          return {
            refresh: async () => ({
              agent: { id: "main-1", workspaceId: "ws-1", provider: "codex", model: "gpt-5.4", status: "idle", metadata: {} },
            }),
            timeline: {
              refetch: async () => ({ entries: [{ seqEnd: parentSeq }], hasOlder: false }),
            },
          };
        }
        return {
          id,
          refresh: async () => ({ agent: existingEmpty }),
          timeline: {
            refetch: async () => ({ entries: existingTimelineEntries, hasOlder: false }),
          },
          send: async (text) => sentMessages.push({ id, text }),
        };
      },
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (payload) => {
            createdCount += 1;
            createdPayloads.push(payload);
            const id = `aside-new-${createdCount}`;
            return { id, send: async (text) => sentMessages.push({ id, text }) };
          },
        },
      }),
    },
  };

  // 1. 普通无引用无提问：命中并复用
  const reused = await pillMod.resolveOrCreateSideChat({
    paseo,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.id, "aside-reusable");
  assert.equal(createdCount, 0);

  // 2. 实测时间线非空（即便 metadata 尚未标 asideHasMessagesKey）：拒绝复用并新建
  existingTimelineEntries = [{ item: { type: "user_message", text: "已有提问" } }];
  const notEmpty = await pillMod.resolveOrCreateSideChat({
    paseo,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
  });
  assert.equal(notEmpty.reused, false);
  assert.equal(createdCount, 1);
  assert.equal(createdPayloads.at(-1).metadata[forkSeqKey], 20);

  // 3. 恢复时间线为空，但父会话推进到 21：旧空壳（forkSeq=20）过期，按新 seq=21 新建
  existingTimelineEntries = [];
  parentSeq = 21;
  const afterAdvance = await pillMod.resolveOrCreateSideChat({
    paseo,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
  });
  assert.equal(afterAdvance.reused, false);
  assert.equal(createdCount, 2);
  assert.equal(createdPayloads.at(-1).metadata[forkSeqKey], 21);

  // 4. 通过 index.client.tsx 的 /side、/btw、Mod+Alt+A 验证 launchSideChat 行为
  parentSeq = 20;
  const contributions = new Map();
  const toasts = [];
  const opened = [];
  const focused = [];
  const client = new Proxy(
    {
      i18n: { t: (mod, key) => mod.resources["zh-CN"]?.[key] ?? key },
      composers: ({ agentId }) => [{ focus: async () => focused.push(agentId) }],
    },
    {
      get: (obj, key) => obj[key] ?? ((entry) => contributions.set(entry?.id ?? entry?.name, entry)),
    },
  );
  const clientPlugin = transpileAndRun("index.client.tsx", {
    zod: { z },
    "./client/companion/messages": { citeAttachmentSource: {}, companionMessages },
    "./client/companion/pill": {
      canLaunchSideChat,
      createSideChatBringBackPill: () => () => null,
      createSideChatComposerPill: () => () => null,
      focusComposer: async (_c, id) => focused.push(id),
      openSideChatInExplorer: (_layout, id, hostId) => opened.push({ id, hostId }),
      resolveOrCreateSideChat: pillMod.resolveOrCreateSideChat,
      showCompanionInfoToast: (msg) => toasts.push(msg),
    },
    "./client/settings": {
      getLatestCompanionPreferences: () => ({ enableCompanion: true, enableMatterBoard: true, enableVisualReplies: true }),
      preferenceMessageKey: (key) => key,
    },
    "./client/icons": { companionIcons: {} },
    "./client/messages": { prismMessages },
  });
  clientPlugin.default(client);

  const parentSnapshot = {
    id: "main-1",
    ref: { kind: "agent", hostId: "local", id: "main-1", key: "main-1" },
    hostId: "local",
    workspaceId: "ws-1",
    status: "idle",
    metadata: {},
  };
  const wsLayout = { open() {}, explorer: { show() {} } };

  // /side 无参：复用并弹轻提示
  await contributions.get("side").onSubmit({ agent: parentSnapshot, args: "  ", workspaceLayout: wsLayout, paseo });
  assert.equal(opened.at(-1).id, "aside-reusable");
  assert.equal(toasts.at(-1), companionMessages.resources["zh-CN"].reusedEmptySideChat);
  assert.equal(focused.at(-1), "aside-reusable");

  // Mod+Alt+A：复用并弹轻提示
  await contributions.get("companion.open-aside").run({ agent: parentSnapshot, workspaceLayout: wsLayout, paseo });
  assert.equal(opened.at(-1).id, "aside-reusable");
  assert.equal(toasts.length, 2);

  // /btw 带具体提问：不复用，新建并发送问题
  await contributions.get("btw").onSubmit({ agent: parentSnapshot, args: "帮我检查日志", workspaceLayout: wsLayout, paseo });
  assert.equal(createdCount, 3);
  assert.equal(opened.at(-1).id, "aside-new-3");
  assert.deepEqual(sentMessages.at(-1), { id: "aside-new-3", text: "帮我检查日志" });
});

test("SideChatListPopover 归档护栏：idle/unread/error 一键归档，running/permission 需 3.5 秒内二次确认", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const states = new Map();
  const refs = new Map();
  let activeComponent = "";
  let slotCursor = 0;

  function useState(initial) {
    const key = `${activeComponent}:${slotCursor++}`;
    if (!states.has(key)) states.set(key, typeof initial === "function" ? initial() : initial);
    return [
      states.get(key),
      (next) => {
        const prev = states.get(key);
        states.set(key, typeof next === "function" ? next(prev) : next);
      },
    ];
  }
  function useRef(initial) {
    const key = `${activeComponent}:ref:${slotCursor++}`;
    if (!refs.has(key)) refs.set(key, { current: initial });
    return refs.get(key);
  }

  const agentsById = {
    "sc-run": {
      id: "sc-run",
      title: "运行中旁聊",
      status: "running",
      attentionReason: null,
      requiresAttention: false,
      backgroundWork: { count: 0 },
      model: "claude-sonnet-4",
      provider: "anthropic",
      updatedAt: "2026-12-26T00:00:00.000Z",
      metadata: { [sourceKey]: "parent-1", [asideHasMessagesKey]: true },
    },
    "sc-perm": {
      id: "sc-perm",
      title: "待审批旁聊",
      status: "idle",
      attentionReason: "permission",
      requiresAttention: true,
      backgroundWork: { count: 0 },
      model: "claude-sonnet-4",
      provider: "anthropic",
      updatedAt: "2026-12-26T00:00:00.000Z",
      metadata: { [sourceKey]: "parent-1", [asideHasMessagesKey]: true },
    },
    "sc-idle": {
      id: "sc-idle",
      title: "空闲旁聊",
      status: "idle",
      attentionReason: null,
      requiresAttention: false,
      backgroundWork: { count: 0 },
      model: "gpt-5.4",
      provider: "openai",
      updatedAt: "2026-12-26T00:00:00.000Z",
      metadata: { [sourceKey]: "parent-1", [asideHasMessagesKey]: true },
    },
    "sc-unread": {
      id: "sc-unread",
      title: "未读旁聊",
      status: "idle",
      attentionReason: null,
      requiresAttention: false,
      backgroundWork: { count: 0 },
      model: "gpt-5.4",
      provider: "openai",
      updatedAt: "2026-12-26T00:00:00.000Z",
      metadata: { [sourceKey]: "parent-1", [asideHasMessagesKey]: true },
    },
    "sc-error": {
      id: "sc-error",
      title: "异常旁聊",
      status: "idle",
      attentionReason: "error",
      requiresAttention: true,
      backgroundWork: { count: 0 },
      model: "gpt-5.4",
      provider: "openai",
      updatedAt: "2026-12-26T00:00:00.000Z",
      metadata: { [sourceKey]: "parent-1", [asideHasMessagesKey]: true },
    },
  };
  const asideRefs = Object.keys(agentsById).map((id) => ({ kind: "agent", hostId: "local", id, key: id }));
  const archivedIds = [];
  const toastEvents = [];
  const closedTabs = [];

  const pillMod = transpileAndRun("client/companion/pill.tsx", {
    react: {
      useState,
      useRef,
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useEffect() {},
      useId: () => "id",
    },
    "react/jsx-runtime": {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: "Fragment",
    },
    "react-native": { Pressable: "Pressable", StyleSheet: { create: (s) => s }, Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {
      useAgent: (ref, select) => {
        const id = typeof ref === "string" ? ref : ref.id;
        return id === "parent-1" ? true : select(agentsById[id]);
      },
      useAgents: () => [{ key: "aside", items: asideRefs }],
      useHosts: () => [{ serverId: "local", status: "online" }],
      usePaseo: () => ({
        agents: {
          ref: (id) => ({
            archive: async () => archivedIds.push(id),
            timeline: { refetch: async () => ({ entries: [{ item: { type: "user_message", text: "hi" } }], hasOlder: false }) },
          }),
        },
      }),
      useTranslation: () => ({
        locale: "zh-CN",
        t: (key, vars) => {
          let text = companionMessages.resources["zh-CN"][key] ?? key;
          if (vars) {
            for (const [k, v] of Object.entries(vars)) {
              text = text.replaceAll(`{{${k}}}`, String(v));
            }
          }
          return text;
        },
      }),
      useWorkspaceLayout: () => null,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      useToast: () => ({
        show: (message, options) => toastEvents.push({ message, variant: options?.variant }),
        error: (message) => toastEvents.push({ message, variant: "error" }),
      }),
    },
    "../../shared/contracts": { forkQuoteKey, forkSeqKey, sideChatLocaleKey },
    "../icons": { companionIcons: { archive: "archive", plus: "plus", sideChat: "sideChat" } },
    "../settings": { useCompanionPreferences: () => ({ enableCompanion: true }) },
    "../status/comet-border": {
      CometCardFrame: "CometCardFrame",
      isDarkTheme: () => false,
      statusSurfaceColors: () => ({
        backgroundColor: "#fff",
        solidBackgroundColor: "#fff",
        borderColor: "#ccc",
        barColor: "#2563eb",
        accentColor: "#2563eb",
      }),
    },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ runningEffect: "comet" }) },
    "../status/messages": { statusMessages: { resources: { en: {}, "zh-CN": {} } } },
    "../status/model": {
      classifyAgentLiveStatus,
      formatSideChatPillPresentation: () => ({ label: "旁聊 · 3", tone: "running", dotColor: "accent" }),
    },
    "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
    "../status/unread-tracker": {
      explorerAgentId: () => null,
      isSideChatUnread: (_hostId, id) => id === "sc-unread",
      markSideChatViewed() {},
      useSideChatObservations() {},
      useSideChatUnreadVersion() {},
    },
    "./messages": { companionMessages, formatRelativeTime: () => "刚刚" },
    "./model": {
      asideDisplayTitle: (a) => a.title,
      asideHasMessagesKey,
      asideTitleKey: "paseo-companion.aside-title",
      canLaunchSideChat,
      extractLatestTimelineSeq,
      findReusableEmptySideChat,
      isGenericAsideTitle: () => false,
      isSideChatArchiveGuarded,
      SIDE_CHAT_ARCHIVE_CONFIRM_MS,
      sourceKey,
      stripMarkdownForPreview: (s) => s,
      truncateCodePoints: (s) => ({ text: s, truncated: false }),
      workerState: (a) => ({
        group: a.status === "running" ? "active" : a.attentionReason === "permission" ? "attention" : "idle",
        color: "accent",
      }),
    },
  });

  const client = {
    i18n: {
      locale: "zh-CN",
      t: (_mod, key, vars) => {
        let text = companionMessages.resources["zh-CN"][key] ?? key;
        if (vars) {
          for (const [k, v] of Object.entries(vars)) {
            text = text.replaceAll(`{{${k}}}`, String(v));
          }
        }
        return text;
      },
    },
    workspaceLayout: () => ({
      get: () => ({ tabs: [{ id: "tab-run", panelId: "paseo/agent", params: { agentId: "sc-run" } }] }),
      close: (tabId) => closedTabs.push(tabId),
      open() {},
      explorer: { show() {} },
    }),
    composers: () => [],
  };

  const Pill = pillMod.createSideChatComposerPill(client);
  let PopoverComponent;
  activeComponent = "pill";
  slotCursor = 0;
  const pillTree = Pill({
    agentId: "parent-1",
    workspaceId: "ws-1",
    host: { id: "local" },
    theme: { colors: { foreground: "#111", foregroundMuted: "#666", border: "#ddd", surface0: "#fff", surface1: "#f8f8f8", surface2: "#eee", accent: "#2563eb", statusSuccess: "#15803d", statusWarning: "#b45309", statusDanger: "#dc2626" } },
    layout: { compact: false, platform: "web" },
    openPopover: (comp) => { PopoverComponent = comp; },
  });
  pillTree.props.onPress();
  assert.equal(typeof PopoverComponent, "function");

  function renderPopover() {
    activeComponent = "popover";
    slotCursor = 0;
    const tree = PopoverComponent({
      agentId: "parent-1",
      workspaceId: "ws-1",
      host: { id: "local" },
      theme: { colors: { foreground: "#111", foregroundMuted: "#666", border: "#ddd", surface0: "#fff", surface1: "#f8f8f8", surface2: "#eee", accent: "#2563eb", statusSuccess: "#15803d", statusWarning: "#b45309", statusDanger: "#dc2626" } },
      layout: { compact: false, platform: "web" },
      close() {},
    });
    const rows = new Map();
    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (typeof node.type === "function" && node.props?.reference?.id) {
        activeComponent = `row:${node.props.reference.id}`;
        slotCursor = 0;
        const rendered = node.type(node.props);
        rows.set(node.props.reference.id, { props: node.props, tree: rendered });
        return;
      }
      const children = node.props?.children;
      if (Array.isArray(children)) children.forEach(walk);
      else if (children) walk(children);
    }
    walk(tree);
    return rows;
  }

  function findByTestId(node, testId) {
    if (!node || typeof node !== "object") return null;
    if (node.props?.testID === testId) return node;
    const children = node.props?.children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const hit = findByTestId(child, testId);
        if (hit) return hit;
      }
    } else if (children) {
      return findByTestId(children, testId);
    }
    return null;
  }

  async function flushMicrotasks(turns = 6) {
    for (let idx = 0; idx < turns; idx += 1) {
      await Promise.resolve();
    }
  }

  // 1. idle / unread / error 行保持一键顺滑归档
  let rows = renderPopover();
  findByTestId(rows.get("sc-idle").tree, "sidechat-popover-archive-sc-idle").props.onPress({ stopPropagation() {} });
  await flushMicrotasks();
  assert.deepEqual(archivedIds, ["sc-idle"]);
  assert.match(toastEvents.at(-1).message, /已归档「空闲旁聊」/);

  rows = renderPopover();
  findByTestId(rows.get("sc-unread").tree, "sidechat-popover-archive-sc-unread").props.onPress({ stopPropagation() {} });
  await flushMicrotasks();
  assert.deepEqual(archivedIds, ["sc-idle", "sc-unread"]);
  assert.match(toastEvents.at(-1).message, /已归档「未读旁聊」/);

  rows = renderPopover();
  findByTestId(rows.get("sc-error").tree, "sidechat-popover-archive-sc-error").props.onPress({ stopPropagation() {} });
  await flushMicrotasks();
  assert.deepEqual(archivedIds, ["sc-idle", "sc-unread", "sc-error"]);
  assert.match(toastEvents.at(-1).message, /已归档「异常旁聊」/);

  // 2. running 行首次点击：不归档，进入 3.5 秒二次确认态并弹出警告提示
  rows = renderPopover();
  findByTestId(rows.get("sc-run").tree, "sidechat-popover-archive-sc-run").props.onPress({ stopPropagation() {} });
  await flushMicrotasks();
  assert.deepEqual(archivedIds, ["sc-idle", "sc-unread", "sc-error"]);
  assert.equal(toastEvents.at(-1).variant, "warning");
  assert.match(toastEvents.at(-1).message, /运行中.*3\.5 秒/);

  rows = renderPopover();
  assert.equal(rows.get("sc-run").props.confirmingArchive, true);
  const confirmBtn = findByTestId(rows.get("sc-run").tree, "sidechat-popover-archive-sc-run");
  assert.match(confirmBtn.props.accessibilityLabel, /确认归档旁聊：运行中旁聊/);

  // 3. 超过 3.5 秒未再点击：自动复位，不执行归档
  t.mock.timers.tick(SIDE_CHAT_ARCHIVE_CONFIRM_MS + 10);
  rows = renderPopover();
  assert.equal(rows.get("sc-run").props.confirmingArchive, false);

  // 4. 3.5 秒内连续两次点击 running 行：确认归档并关闭 Tab
  findByTestId(rows.get("sc-run").tree, "sidechat-popover-archive-sc-run").props.onPress({ stopPropagation() {} });
  await flushMicrotasks();
  assert.deepEqual(archivedIds, ["sc-idle", "sc-unread", "sc-error"]);
  rows = renderPopover();
  t.mock.timers.tick(1000);
  findByTestId(rows.get("sc-run").tree, "sidechat-popover-archive-sc-run").props.onPress({ stopPropagation() {} });
  await flushMicrotasks();
  assert.deepEqual(archivedIds, ["sc-idle", "sc-unread", "sc-error", "sc-run"]);
  assert.deepEqual(closedTabs, ["tab-run"]);
  assert.match(toastEvents.at(-1).message, /已确认归档（运行中）：「运行中旁聊」/);

  // 5. permission 行同样触发 3.5 秒二次确认护栏
  rows = renderPopover();
  findByTestId(rows.get("sc-perm").tree, "sidechat-popover-archive-sc-perm").props.onPress({ stopPropagation() {} });
  await flushMicrotasks();
  assert.equal(archivedIds.length, 4);
  assert.match(toastEvents.at(-1).message, /等待审批.*3\.5 秒/);
  rows = renderPopover();
  assert.equal(rows.get("sc-perm").props.confirmingArchive, true);
  findByTestId(rows.get("sc-perm").tree, "sidechat-popover-archive-sc-perm").props.onPress({ stopPropagation() {} });
  await flushMicrotasks();
  assert.deepEqual(archivedIds, ["sc-idle", "sc-unread", "sc-error", "sc-run", "sc-perm"]);
  assert.match(toastEvents.at(-1).message, /已确认归档（待审批）：「待审批旁聊」/);
});

test("index.server.ts agent.open.before 同步落定 forkSeqKey，并对异常与挂起写操作做可控超时兜底", async (t) => {
  const isolation = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./server/matter/register.ts") {
        return { shortCircuit: true, url: "data:text/javascript,export const registerMatterBoardServer = () => () => {}" };
      }
      return next(specifier, context);
    },
  });
  const { default: contribute } = await import("../index.server.ts");
  isolation.deregister();

  const prevPaseoHome = process.env.PASEO_HOME;
  const isolatedHome = mkdtempSync(joinPath(tmpdir(), "paseo-prism-companion-p1-"));
  process.env.PASEO_HOME = isolatedHome;

  const hooks = new Map();
  const cleanup = contribute({
    addHook(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
    handle() {},
  });
  t.after(async () => {
    await cleanup();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    rmSync(isolatedHome, { recursive: true, force: true });
  });

  const main = { id: "main", workspaceId: "ws", metadata: {}, title: "Main" };
  const side = {
    id: "side",
    workspaceId: "ws",
    background: true,
    metadata: { [sideChatSourceKey]: "main", [sideChatLocaleKey]: "zh-CN" },
    labels: { "paseo.parent-agent-id": "main" },
  };

  let persisted = false;
  let setMetadataImpl = async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    persisted = true;
  };

  const makeRef = (id) => ({
    address: { agentId: id, serverId: "local" },
    refresh: async () => ({ agent: id === "side" ? side : main }),
    timeline: { refetch: async () => ({ entries: [{ seqStart: 1, seqEnd: 15, item: { type: "assistant_message", text: "ok" } }], hasOlder: false }) },
    setMetadata: (patch) => setMetadataImpl(patch),
  });
  const paseo = { agents: { ref: makeRef } };
  const runOpen = () =>
    hooks.get("agent.open.before")(
      {
        request: {
          tools: [],
          purpose: "interactive",
          cwd: "/dev/null",
          agentId: side.id,
          workspaceId: side.workspaceId,
          background: true,
          metadata: side.metadata,
          labels: side.labels,
          capabilities: { tools: true, appendSystemPrompt: true },
        },
      },
      { paseo },
    );

  // 1. 正常异步写回：open 返回时必须已完成持久化，消除竞态
  const opened = await runOpen();
  assert.equal(persisted, true, "正常落盘时 agent.open.before 返回前应已完成 forkSeqKey 持久化");
  assert.equal(opened.metadata[forkSeqKey], 15);

  // 2. 写回异常：优雅降级告警，不阻塞/不抛错
  const warnings = [];
  t.mock.method(console, "warn", (msg) => warnings.push(String(msg)));
  setMetadataImpl = async () => {
    throw new Error("disk busy");
  };
  const afterError = await runOpen();
  assert.equal(afterError.metadata[forkSeqKey], 15);
  assert.ok(warnings.some((w) => w.includes("Could not persist side chat fork cursor")));

  // 3. 写回挂起：在安全超时窗口内返回，绝不永久阻塞 open
  const startedAt = Date.now();
  setMetadataImpl = () => new Promise(() => {});
  const afterTimeout = await runOpen();
  const elapsed = Date.now() - startedAt;
  assert.equal(afterTimeout.metadata[forkSeqKey], 15);
  assert.ok(elapsed < 1200, `挂起写回不应长时间阻塞 open，实际耗时 ${elapsed}ms`);
});

function joinPath(...segments) {
  return path.join(...segments);
}

test("companionMessages 中英文翻译键名与 {{...}} 插值参数 100% 双向对齐", () => {
  const { en, "zh-CN": zh } = companionMessages.resources;
  const enKeys = Object.keys(en).sort();
  const zhKeys = Object.keys(zh).sort();
  assert.deepEqual(enKeys, zhKeys, "en 与 zh-CN 键集合必须完全一致");

  const extractVars = (text) => (text.match(/\{\{\w+\}\}/g) ?? []).sort();
  for (const key of enKeys) {
    assert.deepEqual(
      extractVars(en[key]),
      extractVars(zh[key]),
      `翻译键 ${key} 的插值参数在中英文下必须一致`,
    );
  }

  // 确认本轮新增键均存在且非空
  for (const key of [
    "reusedEmptySideChat",
    "archivedGuarded",
    "archiveGuardRunning",
    "archiveGuardPermission",
    "confirmArchiveAction",
    "confirmArchiveSideChat",
  ]) {
    assert.ok(en[key]?.trim().length > 0, `en.${key} 缺失`);
    assert.ok(zh[key]?.trim().length > 0, `zh-CN.${key} 缺失`);
  }
});

test("openSideChatInExplorer 与 closeSideChatAndReturnToMain 防止旁聊遮挡且兼容隐藏 Explorer 与手机 Sheet", () => {
  const pillMod = transpileAndRun("client/companion/pill.tsx", {
    react: {
      useCallback: (fn) => fn,
      useEffect() {},
      useId: () => "id",
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
      useState: (v) => [v, () => {}],
    },
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    "react-native": { Pressable: "Pressable", StyleSheet: { create: (s) => s }, Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {},
    "@getpaseo/plugin/client/ui": {},
    "../status/unread-tracker": { markSideChatViewed() {} },
    "./model": { planSideChatCloseAndReturn },
  });

  const openOps = [];
  pillMod.openSideChatInExplorer(
    {
      get: () => ({
        explorer: { visible: false },
        panes: [{ id: "pane_main", kind: "main" }],
        tabs: [{ id: "tab_side_main", paneId: "pane_main", panelId: "paseo/agent", params: { agentId: "side-main" } }],
      }),
      move: (id, placement) => openOps.push(["move", id, placement]),
      focus: (id) => openOps.push(["focus", id]),
      open: (...args) => openOps.push(["open", ...args]),
      explorer: { show: () => openOps.push(["explorer.show"]) },
    },
    "side-main",
    "local",
  );
  assert.deepEqual(JSON.parse(JSON.stringify(openOps)), [
    ["move", "tab_side_main", { type: "explorer" }],
    ["focus", "tab_side_main"],
    ["explorer.show"],
  ]);

  const closeOps = [];
  pillMod.closeSideChatAndReturnToMain({
    client: {
      workspaceLayout: () => ({
        get: () => ({
          explorer: { visible: true },
          panes: [{ id: "pane_main", kind: "main" }],
          tabs: [
            { id: "tab_side", paneId: "pane_exp", panelId: "paseo/agent", params: { agentId: "side-1" } },
            { id: "tab_parent_sheet", paneId: null, panelId: "paseo/agent", params: { agentId: "parent-1" } },
          ],
        }),
        close: (id) => closeOps.push(["close", id]),
        move: (id, placement) => closeOps.push(["move", id, placement]),
        focus: (id) => closeOps.push(["focus", id]),
        open: (...args) => closeOps.push(["open", ...args]),
        explorer: { hide: () => closeOps.push(["explorer.hide"]) },
      }),
      composers: ({ agentId }) => [{ focus: async () => closeOps.push(["composer.focus", agentId]) }],
    },
    workspaceId: "ws-1",
    sideChatAgentId: "side-1",
    parentAgentId: "parent-1",
    compact: true,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(closeOps)), [
    ["close", "tab_side"],
    ["explorer.hide"],
    ["focus", "tab_parent_sheet"],
  ]);
});
