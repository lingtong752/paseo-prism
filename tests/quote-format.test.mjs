import test from "node:test";
import assert from "node:assert/strict";
import {
  formatPendingQuotesForSend,
  parseQuotedUserMessage,
  singleLineQuotePreview,
} from "../client/companion/quote-format.ts";
import { deriveAdaptiveAsideTitle } from "../shared/aside-title.ts";
import { selectionSeq, uniqueQuoteSeq } from "../client/companion/selection.ts";
import { archiveEmptySideChats, canLaunchSideChat, sourceKey, reviewSourceKey } from "../client/companion/model.ts";
import {
  addPendingQuote, clearPendingQuotes, getPendingQuotes, quoteAttachmentParams,
  quoteTargetKey, removePendingQuote, preparePendingQuotes,
} from "../client/companion/pending-quotes.ts";
import { buildQuoteAttachmentItem, stageQuoteToComposer } from "../client/companion/quote-attachment.ts";

test("formatPendingQuotesForSend 与 parseQuotedUserMessage 完整往返单条引用、批注与多条引用", () => {
  const single = formatPendingQuotesForSend(
    [{ quote: "已经生效了——刚刚再次校验了最新源码" }],
    "帮我把这一段改得更简洁",
  );
  const parsedSingle = parseQuotedUserMessage(single);
  assert.ok(parsedSingle);
  assert.equal(parsedSingle.quotes.length, 1);
  assert.equal(parsedSingle.quotes[0].quote, "已经生效了——刚刚再次校验了最新源码");
  assert.equal(parsedSingle.quotes[0].note, undefined);
  assert.equal(parsedSingle.body, "帮我把这一段改得更简洁");

  const multi = formatPendingQuotesForSend(
    [
      { quote: "第一行\n第二行", note: "改成乐观锁" },
      { quote: "另一段核心结论" },
    ],
    "请按上面两点修改",
  );
  const parsedMulti = parseQuotedUserMessage(multi);
  assert.ok(parsedMulti);
  assert.equal(parsedMulti.quotes.length, 2);
  assert.equal(parsedMulti.quotes[0].quote, "第一行\n第二行");
  assert.equal(parsedMulti.quotes[0].note, "改成乐观锁");
  assert.equal(parsedMulti.quotes[1].quote, "另一段核心结论");
  assert.equal(parsedMulti.body, "请按上面两点修改");
});

test("parseQuotedUserMessage 对普通消息返回 null，不误伤非引用文本", () => {
  assert.equal(parseQuotedUserMessage("普通提问，没有开头引用"), null);
  assert.equal(parseQuotedUserMessage("正文开头\n> 中间出现的引用不强行改写"), null);
  assert.equal(parseQuotedUserMessage("   "), null);
});

test("singleLineQuotePreview 折叠换行并安全截断", () => {
  assert.equal(singleLineQuotePreview("第一行\n   第二行   第三行", 10), "第一行 第二行 第三…");
});

test("stageQuoteToComposer 优先写入原生 composer.addAttachment（不含 ❝），不可用时降级兜底", () => {
  const dict = {
    annotatedQuote: "批注引用",
    sideChatReply: "旁聊结论",
    quoteExcerpt: "引用片段",
  };
  const translate = (key) => dict[key] ?? String(key);

  const item = buildQuoteAttachmentItem(
    "agent_main",
    { quote: "两项都已落地并重载本机 Prism", note: "同步更新 PR", sourceKind: "side-chat" },
    translate,
  );
  assert.ok(item);
  assert.equal(item.identifier, "批注引用");
  assert.equal(item.title.includes("❝"), false);
  assert.equal(item.identifier.includes("❝"), false);
  assert.match(item.text, /两项都已落地并重载本机 Prism/);
  assert.match(item.text, /批注：同步更新 PR/);

  const attached = [];
  let focused = 0;
  const res1 = stageQuoteToComposer({
    composers: () => [
      {
        addAttachment(payload) {
          attached.push(payload);
        },
        focus: async () => {
          focused += 1;
        },
      },
    ],
    translate,
    targetAgentId: "agent_main",
    input: { quote: "旁聊最新结论", sourceKind: "side-chat" },
  });
  assert.equal(res1, "attached");
  assert.equal(attached.length, 1);
  assert.equal(attached[0].sourceId, "cite");
  assert.equal(attached[0].item.identifier, "旁聊结论");
  assert.equal(focused, 1);
  assert.equal(getPendingQuotes("agent_main").length, 0);

  clearPendingQuotes("agent_fallback");
  const res2 = stageQuoteToComposer({
    composers: () => [],
    translate,
    targetAgentId: "agent_fallback",
    input: { quote: "输入框未挂载时的兜底引用" },
  });
  assert.equal(res2, "fallback");
  assert.equal(getPendingQuotes("agent_fallback").length, 1);
  clearPendingQuotes("agent_fallback");
});

test("比较式与带图片的用户消息保留宿主渲染，批注及代码首行缩进往返一致", () => {
  for (const text of [">= 3", "> 0", "> -2.5", ">0", "> 0 时继续", ">text"]) {
    assert.equal(parseQuotedUserMessage(text), null);
  }
  const code = "    if (ready) {\n      run();\n    }";
  const formatted = formatPendingQuotesForSend([{ quote: code, note: "keep" }], "    fix()");
  assert.equal(parseQuotedUserMessage(formatted, [{}]), null);
  for (const text of [formatted, formatted.replace("批注：", "Note: ")]) {
    const parsed = parseQuotedUserMessage(text, []);
    assert.deepEqual(parsed.quotes, [{ quote: code, note: "keep" }]);
    assert.equal(parsed.body, "    fix()");
  }
});

test("标题忽略多组引用及中英文批注，缺少提问时不拿引用作标题", () => {
  const prefix = "/side > first\nNote: 重做\n\n> second\n批注：保留";
  assert.equal(deriveAdaptiveAsideTitle(prefix + "\n\n请问如何修复滚动？"), "如何修复滚动");
  assert.equal(deriveAdaptiveAsideTitle(prefix), null);
  assert.equal(deriveAdaptiveAsideTitle("> quoted\n\nNote: prefix\n\nActual question?"), "Actual question");
  assert.equal(deriveAdaptiveAsideTitle(">= 3"), ">= 3");
});

test("selection-bar 不截取 UUID 尾号，仅接受明确序号或长且唯一的助手原文", () => {
  const uuid = "36609547-b890-47a0-b646-89e744c80192";
  for (const id of [uuid, "0192", "message-192", "msg-1.2", "seq-9007199254740992"]) {
    assert.equal(selectionSeq(null, id), null);
  }
  for (const id of ["msg-42", "seq:42", "item_42"]) assert.equal(selectionSeq(null, id), 42);
  assert.equal(selectionSeq("0", uuid), 0);
  assert.equal(selectionSeq("1x", uuid), null);
  const quote = "足够长且只出现一次的助手原始片段";
  const entry = { seqEnd: 123, item: { type: "assistant_message", text: quote } };
  assert.equal(uniqueQuoteSeq([entry], quote), 123);
  assert.equal(uniqueQuoteSeq([entry], "足够长"), null);
  assert.equal(uniqueQuoteSeq([entry, { ...entry, seqEnd: 345 }], quote), null);
  assert.equal(uniqueQuoteSeq([{ seq: 1, item: { type: "user_message", text: quote } }], quote), null);
});

test("原生附件保留真实 agentId，降级草稿按主机、工作区和会话隔离", () => {
  const main = { hostId: "h:1", workspaceId: "w", agentId: "same" };
  const remote = { ...main, hostId: "h:2" };
  const other = { ...main, workspaceId: "x" };
  const collision = { ...main, hostId: "h", workspaceId: "1:w" };
  const attached = [];
  const native = (selector) => {
    assert.deepEqual(selector, { agentId: main.agentId });
    return [{ addAttachment: ({ item }) => attached.push(item), focus: async () => {} }];
  };
  const stage = (target, quote, composers) =>
    stageQuoteToComposer(quoteAttachmentParams(composers, target, { quote }));
  assert.equal(stage(main, "附件", native), "attached");
  assert.match(attached[0].url, /\/cite\/same\//);
  assert.equal(getPendingQuotes(main).length, 0);
  assert.equal(stage(main, "本机", () => []), "fallback");
  assert.equal(stage(remote, "远端", () => { throw new Error("locked"); }), "fallback");
  assert.equal(stage(other, "另一工作区", () => [...native({ agentId: "same" }), {}]), "fallback");
  assert.equal(attached.length, 1);
  assert.equal(stage(collision, "冒号", () => []), "fallback");
  assert.equal(getPendingQuotes("same").length, 0);
  assert.equal(getPendingQuotes(quoteTargetKey(main)).length, 0);
  const legacy = addPendingQuote("same", { quote: "未指定主机" });
  const [local] = getPendingQuotes({ ...main });
  assert.equal(local.quote, "本机");
  removePendingQuote(remote, local.id);
  removePendingQuote(main, local.id);
  assert.deepEqual(getPendingQuotes(main), []);
  assert.deepEqual(clearPendingQuotes("same"), [legacy]);
  assert.deepEqual(clearPendingQuotes(remote).map((q) => q.quote), ["远端"]);
  assert.deepEqual(clearPendingQuotes(other).map((q) => q.quote), ["另一工作区"]);
  assert.deepEqual(clearPendingQuotes(collision).map((q) => q.quote), ["冒号"]);
});

test("原生附件、不可见附件和未确认附件都留给原生提交，只合并本会话的草稿", () => {
  const target = { hostId: "a", workspaceId: "w", agentId: "shared" };
  const remote = { ...target, hostId: "b" };
  const other = addPendingQuote(remote, { quote: "remote" });
  for (const attachments of [undefined, [], [{ item: { id: "existing" } }], [{ pending: true }]]) {
    const composer = { attachments, prompt: "body  ", setPrompt(text) { this.prompt = text; } };
    addPendingQuote(target, { quote: "local" });
    assert.equal(preparePendingQuotes(target, composer, "body  "), true);
    assert.equal(composer.prompt, "> local\n\nbody  ");
    assert.equal(composer.attachments, attachments);
    assert.deepEqual(getPendingQuotes(target), []);
    assert.equal(preparePendingQuotes(target, composer), false);
  }
  assert.deepEqual(clearPendingQuotes(remote), [other]);
});

test("输入框缺失、锁定或内容已变时保留原引用和草稿", () => {
  const target = { hostId: "h", workspaceId: "w", agentId: "draft-retry" };
  const old = addPendingQuote(target, { quote: "quote" });
  const composer = { prompt: "body", setPrompt() { throw new Error("locked"); } };
  assert.equal(preparePendingQuotes(target, undefined), false);
  assert.equal(preparePendingQuotes(target, composer, "other", assert.fail), false);
  assert.throws(() => preparePendingQuotes(target, composer), /locked/);
  assert.equal(composer.prompt, "body");
  assert.deepEqual(clearPendingQuotes(target), [old]);
});

test("更新原生草稿期间新增的引用不会被清空", () => {
  const target = { hostId: "h", workspaceId: "w", agentId: "draft-change" };
  addPendingQuote(target, { quote: "old" });
  const composer = { prompt: "", setPrompt() { addPendingQuote(target, { quote: "new" }); } };
  assert.equal(preparePendingQuotes(target, composer), true);
  assert.deepEqual(clearPendingQuotes(target).map(q => q.quote), ["new"]);
});

test("空旁聊归档前重新复核，跳过已有消息，失败不计入成功且继续处理", async () => {
  const calls = [];
  const paseo = { agents: { ref: (id) => ({
    refresh: async () => ({
      agent: { metadata: { [sourceKey]: "main" }, status: id === "closedEmpty" ? "closed" : "idle" },
    }),
    timeline: { refetch: async () => ({
      entries: id === "changed" ? [{}] : [], error: id === "unreadable" ? "offline" : null,
    }) },
    archive: async () => {
      calls.push(id);
      if (id === "rejected") throw new Error("failed");
      return { archivedAt: "now" };
    },
  }) } };
  const result = await archiveEmptySideChats(paseo, "main", ["changed", "rejected", "unreadable", "ok", "closedEmpty"]);
  assert.deepEqual(calls, ["rejected", "ok", "closedEmpty"]);
  assert.deepEqual(result, { archived: ["ok", "closedEmpty"], failed: ["rejected", "unreadable"], skipped: ["changed"] });
});

test("仅允许主会话启动旁聊", () => {
  assert.equal(canLaunchSideChat({ metadata: {}, parentAgent: null }), true);
  for (const agent of [null, { parentAgent: { id: "main" } }, { parentAgentId: "main" },
    { metadata: { [sourceKey]: "main" } }, { metadata: { [reviewSourceKey]: "main" } }, { status: "closed" }]) {
    assert.equal(canLaunchSideChat(agent), false);
  }
});

test("原生附件成功后聚焦异常不重复暂存，composer 不可用时保留缩进", () => {
  const targetAgentId = "focus-failure";
  const input = { quote: "    const ready = true;" };
  const result = stageQuoteToComposer({
    targetAgentId, input,
    composers: () => [{ addAttachment() {}, focus() { throw new Error("focus unavailable"); } }],
  });
  assert.equal(result, "attached");
  assert.equal(getPendingQuotes(targetAgentId).length, 0);
  assert.equal(stageQuoteToComposer({
    targetAgentId, input, composers: () => { throw new Error("unavailable"); },
  }), "fallback");
  assert.equal(clearPendingQuotes(targetAgentId)[0].quote, input.quote);
});
