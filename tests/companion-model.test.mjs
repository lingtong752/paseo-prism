import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asideDisplayTitle,
  asideTitleKey,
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
  normalizeCompanionView,
  normalizeProviderModel,
  planSideChatCloseAndReturn,
  quoteRecentReply,
  relatedGroup,
  reviewSourceKey,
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

test("isNativeSubagent 与 normalizeCompanionView 准确识别原生子代理并兼容旧视图参数", () => {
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

  assert.equal(normalizeCompanionView("review"), "review");
  assert.equal(normalizeCompanionView("aside"), "aside");
  assert.equal(normalizeCompanionView("progress"), "aside");
  assert.equal(normalizeCompanionView(undefined), "aside");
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
});
