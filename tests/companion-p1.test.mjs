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

test("findReusableEmptySideChat 始终优先命中同父会话已有空旁聊（含父会话推进、无游标及 initializing/closed 空壳）", () => {
  const aligned = makeCandidate({ id: "aside-aligned", metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 12 } });
  const stale = makeCandidate({
    id: "aside-stale",
    updatedAt: "2026-12-26T00:05:00.000Z",
    metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 10 },
  });
  const unpinned = makeCandidate({ id: "aside-unpinned", metadata: { [sourceKey]: "parent-1" } });
  const closedEmpty = makeCandidate({
    id: "aside-closed",
    status: "closed",
    metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 15 },
  });
  const initializingEmpty = makeCandidate({
    id: "aside-init",
    status: "initializing",
    metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 14 },
  });

  assert.equal(
    findReusableEmptySideChat([stale, aligned, unpinned], {
      parentAgentId: "parent-1",
      parentLatestSeq: 12,
      requireTimelineVerified: true,
    })?.id,
    "aside-aligned",
  );

  // 父会话推进到 13 后，仍应复用已有空旁聊（优先最高 forkSeq 的 idle 空壳），不重复新建
  assert.equal(
    findReusableEmptySideChat([stale, aligned, unpinned], {
      parentAgentId: "parent-1",
      parentLatestSeq: 13,
      requireTimelineVerified: true,
    })?.id,
    "aside-aligned",
  );

  // 历史无 forkSeq 的空壳在父会话已有消息时同样允许复用
  assert.equal(
    findReusableEmptySideChat([unpinned], {
      parentAgentId: "parent-1",
      parentLatestSeq: 13,
      requireTimelineVerified: true,
    })?.id,
    "aside-unpinned",
  );

  // 排序优先级：idle > initializing > closed，同状态优先更高 forkSeq
  assert.equal(
    findReusableEmptySideChat([closedEmpty, initializingEmpty, stale], {
      parentAgentId: "parent-1",
      parentLatestSeq: 20,
      requireTimelineVerified: true,
    })?.id,
    "aside-stale",
  );
  assert.equal(
    findReusableEmptySideChat([closedEmpty, initializingEmpty], {
      parentAgentId: "parent-1",
      parentLatestSeq: 20,
      requireTimelineVerified: true,
    })?.id,
    "aside-init",
  );
  assert.equal(
    findReusableEmptySideChat([closedEmpty], {
      parentAgentId: "parent-1",
      parentLatestSeq: 20,
      requireTimelineVerified: true,
    })?.id,
    "aside-closed",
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

test("findReusableEmptySideChat 允许带初始提问复用干净空壳，但对带 forkQuote、已有消息、运行/报错态或跨父会话一律不复用", () => {
  const clean = makeCandidate();

  // 调用方传入划词引用时不复用；传入初始提问时允许复用干净空壳
  assert.equal(
    findReusableEmptySideChat([clean], { parentAgentId: "parent-1", parentLatestSeq: 12, quote: "选中段落" }),
    null,
  );
  assert.equal(
    findReusableEmptySideChat([clean], { parentAgentId: "parent-1", parentLatestSeq: 12, initialQuestion: "解释一下" })?.id,
    "aside-1",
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
    makeCandidate({ id: "error", status: "error" }),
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

test("resolveOrCreateSideChat 与 launchSideChat：已有空壳始终定位复用并在父推进时同步上下文，支持分页与并发去重", async () => {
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
  const metadataPatches = [];
  const reloadedIds = [];
  const existingEmpty = makeCandidate({
    id: "aside-reusable",
    parentAgent: { hostId: "local", id: "main-1" },
    metadata: { [sourceKey]: "main-1", [forkSeqKey]: 20 },
  });
  let existingTimelineEntries = [];
  let existingStatus = "idle";
  let listPages = null;
  let setMetadataImpl = async (id, patch) => {
    metadataPatches.push({ id, patch });
    existingEmpty.metadata = { ...existingEmpty.metadata, ...patch };
  };
  let reloadImpl = async (id) => {
    reloadedIds.push(id);
    return { agent: existingEmpty };
  };

  const paseo = {
    agents: {
      list: async ({ filter, page }) => {
        assert.equal(filter.includeBackground, true);
        assert.equal(filter.includeArchived, false);
        if (listPages) {
          return listPages(page?.cursor);
        }
        return { entries: [{ agent: { ...existingEmpty, status: existingStatus } }], pageInfo: { hasMore: false, nextCursor: null } };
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
          refresh: async () => ({ agent: { ...existingEmpty, status: existingStatus } }),
          timeline: {
            refetch: async () => ({ entries: existingTimelineEntries, hasOlder: false }),
          },
          setMetadata: (patch) => setMetadataImpl(id, patch),
          reload: () => reloadImpl(id),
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

  // 1. 普通无引用无提问且游标对齐：直接命中复用，不触发多余的 setMetadata / reload
  const reused = await pillMod.resolveOrCreateSideChat({
    paseo,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.id, "aside-reusable");
  assert.equal(createdCount, 0);
  assert.equal(metadataPatches.length, 0);
  assert.equal(reloadedIds.length, 0);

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

  // 3. 恢复时间线为空，且父会话推进到 21：仍复用旧空壳（不新建），同步更新 forkSeq=21 并 reload 刷新上下文
  existingTimelineEntries = [];
  parentSeq = 21;
  const afterAdvance = await pillMod.resolveOrCreateSideChat({
    paseo,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
  });
  assert.equal(afterAdvance.reused, true);
  assert.equal(afterAdvance.id, "aside-reusable");
  assert.equal(createdCount, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(metadataPatches.at(-1))), { id: "aside-reusable", patch: { [forkSeqKey]: 21 } });
  assert.deepEqual(reloadedIds, ["aside-reusable"]);

  // 3b. closed 空壳遇到父会话推进到 25：复用并仅同步 forkSeq，不调用 reload（打开时由宿主 resume 重新注入）
  existingStatus = "closed";
  parentSeq = 25;
  const reusedClosed = await pillMod.resolveOrCreateSideChat({
    paseo,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
  });
  assert.equal(reusedClosed.reused, true);
  assert.equal(reusedClosed.id, "aside-reusable");
  assert.equal(createdCount, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(metadataPatches.at(-1))), { id: "aside-reusable", patch: { [forkSeqKey]: 25 } });
  assert.deepEqual(reloadedIds, ["aside-reusable"]);
  existingStatus = "idle";

  // 3c. 分页查找：空旁聊位于第 2 页时仍能定位复用
  listPages = (cursor) =>
    !cursor
      ? { entries: [], pageInfo: { hasMore: true, nextCursor: "page-2" } }
      : { entries: [{ agent: { ...existingEmpty, status: "idle" } }], pageInfo: { hasMore: false, nextCursor: null } };
  const reusedPage2 = await pillMod.resolveOrCreateSideChat({
    paseo,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
  });
  assert.equal(reusedPage2.reused, true);
  assert.equal(reusedPage2.id, "aside-reusable");
  listPages = null;

  // 3d. setMetadata / reload 异常时降级容错，依然定位复用已有空壳且不新建
  parentSeq = 26;
  const origSetMetadata = setMetadataImpl;
  const origReload = reloadImpl;
  setMetadataImpl = async () => { throw new Error("metadata readonly"); };
  reloadImpl = async () => { throw new Error("reload unsupported"); };
  const reusedFallback = await pillMod.resolveOrCreateSideChat({
    paseo,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
  });
  assert.equal(reusedFallback.reused, true);
  assert.equal(reusedFallback.id, "aside-reusable");
  assert.equal(createdCount, 1);
  setMetadataImpl = origSetMetadata;
  reloadImpl = origReload;

  // 3e. 并发双击新建（无空壳时）：去重为单次创建，第二个调用直接复用同一个新会话
  existingTimelineEntries = [{ item: { type: "user_message", text: "非空" } }];
  const [firstConcurrent, secondConcurrent] = await Promise.all([
    pillMod.resolveOrCreateSideChat({ paseo, workspaceId: "ws-1", parentAgentId: "main-1" }),
    pillMod.resolveOrCreateSideChat({ paseo, workspaceId: "ws-1", parentAgentId: "main-1" }),
  ]);
  assert.equal(createdCount, 2);
  assert.equal(firstConcurrent.id, secondConcurrent.id);
  assert.equal(firstConcurrent.reused, false);
  assert.equal(secondConcurrent.reused, true);
  existingTimelineEntries = [];

  // 4. 通过 index.client.tsx 的 /side、Mod+Alt+A 验证 launchSideChat 行为（确认 /btw 已下线且 /visual-demo 保留）
  parentSeq = 25;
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
  assert.equal(contributions.has("btw"), false);
  assert.equal(contributions.has("side"), true);
  assert.equal(contributions.has("visual-demo"), true);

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

  // /side 带具体提问：同样复用已有空旁聊并把问题发入其中（不留孤儿空壳）
  parentSeq = 28;
  await contributions.get("side").onSubmit({ agent: parentSnapshot, args: "帮我检查日志", workspaceLayout: wsLayout, paseo });
  assert.equal(createdCount, 2);
  assert.equal(opened.at(-1).id, "aside-reusable");
  assert.deepEqual(JSON.parse(JSON.stringify(metadataPatches.at(-1))), { id: "aside-reusable", patch: { [forkSeqKey]: 28 } });
  assert.deepEqual(sentMessages.at(-1), { id: "aside-reusable", text: "帮我检查日志" });
});

test("SideChatListPopover 点击「+ 新建」：行探测瞬态失败不误标非空，父会话推进时仍定位复用已有空旁聊", async () => {
  const states = new Map();
  const refs = new Map();
  const ranEffects = new Set();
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
  function useEffect(effect) {
    const key = `${activeComponent}:eff:${slotCursor++}`;
    if (ranEffects.has(key)) return;
    ranEffects.add(key);
    effect();
  }

  const emptySideChat = makeCandidate({
    id: "sc-empty",
    title: null,
    metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 9644 },
  });
  const nonEmptySideChat = makeCandidate({
    id: "sc-used",
    title: "已对话旁聊",
    lastUserMessageAt: "2026-12-28T03:45:00.000Z",
    metadata: { [sourceKey]: "parent-1", [forkSeqKey]: 9626, [asideHasMessagesKey]: true },
  });
  const agentsById = { "sc-empty": emptySideChat, "sc-used": nonEmptySideChat };
  const asideRefs = [
    { kind: "agent", hostId: "local", id: "sc-empty", key: "sc-empty" },
    { kind: "agent", hostId: "local", id: "sc-used", key: "sc-used" },
  ];

  let emptyTimelineCalls = 0;
  let createdCount = 0;
  let popoverClosed = false;
  const openedTabs = [];
  const focusedComposers = [];
  const toastEvents = [];
  const metadataPatches = [];
  const reloadedIds = [];

  const pillMod = transpileAndRun("client/companion/pill.tsx", {
    react: {
      useState,
      useRef,
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useEffect,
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
          ref: (target) => {
            const id = typeof target === "string" ? target : target.id;
            if (id === "parent-1") {
              return {
                refresh: async () => ({ agent: { id: "parent-1", provider: "codex", model: "gpt-5.4", status: "running", metadata: {} } }),
                timeline: { refetch: async () => ({ entries: [{ seqEnd: 9645 }], hasOlder: true }) },
              };
            }
            return {
              id,
              refresh: async () => ({ agent: agentsById[id] }),
              timeline: {
                refetch: async () => {
                  if (id === "sc-empty") {
                    emptyTimelineCalls += 1;
                    // 首次在行渲染内瞬态报错，第二次在点击「+ 新建」核验时恢复返回空时间线
                    if (emptyTimelineCalls === 1) return { error: "transient timeout", entries: [], hasOlder: false };
                    return { entries: [], hasOlder: false };
                  }
                  return { entries: [{ item: { type: "user_message", text: "hi" } }], hasOlder: false };
                },
              },
              setMetadata: async (patch) => {
                metadataPatches.push({ id, patch });
              },
              reload: async () => {
                reloadedIds.push(id);
                return { agent: agentsById[id] };
              },
            };
          },
        },
        workspaces: {
          ref: () => ({
            agents: {
              create: async () => {
                createdCount += 1;
                return { id: `unexpected-new-${createdCount}` };
              },
            },
          }),
        },
      }),
      useTranslation: () => ({
        locale: "zh-CN",
        t: (key) => companionMessages.resources["zh-CN"][key] ?? key,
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
      formatSideChatPillPresentation: () => ({ label: "旁聊 · 2", tone: "idle", dotColor: "foregroundMuted" }),
    },
    "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
    "../status/unread-tracker": {
      explorerAgentId: () => null,
      isSideChatUnread: () => false,
      markSideChatViewed() {},
      useSideChatObservations() {},
      useSideChatUnreadVersion() {},
    },
    "./messages": { companionMessages, formatRelativeTime: () => "刚刚" },
    "./model": {
      asideDisplayTitle: (a) => a.title || "",
      asideHasMessagesKey,
      asideTitleKey: "paseo-companion.aside-title",
      canLaunchSideChat,
      extractLatestTimelineSeq,
      findReusableEmptySideChat,
      isGenericAsideTitle: () => true,
      isSideChatArchiveGuarded,
      SIDE_CHAT_ARCHIVE_CONFIRM_MS,
      sourceKey,
      stripMarkdownForPreview: (s) => s,
      truncateCodePoints: (s) => ({ text: s, truncated: false }),
      workerState: () => ({ group: "idle", color: "foregroundMuted" }),
    },
  });

  const client = {
    i18n: {
      locale: "zh-CN",
      t: (_mod, key) => companionMessages.resources["zh-CN"][key] ?? key,
    },
    workspaceLayout: () => ({
      get: () => ({ explorer: { visible: false }, panes: [{ id: "main", kind: "main" }], tabs: [] }),
      open: (target, options) => openedTabs.push({ target, options }),
      explorer: { show() {} },
    }),
    composers: ({ agentId }) => [{ focus: async () => focusedComposers.push(agentId) }],
  };

  const theme = {
    colors: {
      foreground: "#111",
      foregroundMuted: "#666",
      border: "#ddd",
      surface0: "#fff",
      surface1: "#f8f8f8",
      surface2: "#eee",
      accent: "#2563eb",
      statusSuccess: "#15803d",
      statusWarning: "#b45309",
      statusDanger: "#dc2626",
    },
  };

  const Pill = pillMod.createSideChatComposerPill(client);
  let PopoverComponent;
  activeComponent = "pill";
  slotCursor = 0;
  const pillTree = Pill({
    agentId: "parent-1",
    workspaceId: "ws-1",
    host: { id: "local" },
    theme,
    layout: { compact: false, platform: "web" },
    openPopover: (comp) => { PopoverComponent = comp; },
  });
  pillTree.props.onPress();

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

  function renderPopover() {
    activeComponent = "popover";
    slotCursor = 0;
    const tree = PopoverComponent({
      agentId: "parent-1",
      workspaceId: "ws-1",
      host: { id: "local" },
      theme,
      layout: { compact: false, platform: "web" },
      close: () => { popoverClosed = true; },
    });
    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (typeof node.type === "function" && node.props?.reference?.id) {
        activeComponent = `row:${node.props.reference.id}`;
        slotCursor = 0;
        node.type(node.props);
        return;
      }
      const children = node.props?.children;
      if (Array.isArray(children)) children.forEach(walk);
      else if (children) walk(children);
    }
    walk(tree);
    return tree;
  }

  // 首帧渲染：sc-empty 的行探测触发瞬态失败（应上报 null 而非 false），随后重新渲染点击「+ 新建」
  renderPopover();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const popoverTree = renderPopover();
  const newBtn = findByTestId(popoverTree, "sidechat-popover-new");
  assert.ok(newBtn, "应渲染 + 新建按钮");
  newBtn.props.onPress();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(createdCount, 0, "已有空旁聊时不得新建第二个会话");
  assert.equal(popoverClosed, true);
  assert.equal(openedTabs.at(-1)?.target?.params?.agentId, "sc-empty");
  assert.deepEqual(focusedComposers, ["sc-empty"]);
  assert.deepEqual(JSON.parse(JSON.stringify(metadataPatches)), [{ id: "sc-empty", patch: { [forkSeqKey]: 9645 } }]);
  assert.deepEqual(reloadedIds, ["sc-empty"]);
  assert.equal(toastEvents.at(-1)?.message, companionMessages.resources["zh-CN"].reusedEmptySideChat);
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
