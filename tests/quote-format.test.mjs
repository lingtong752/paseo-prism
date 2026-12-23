import test from "node:test";
import assert from "node:assert/strict";
import {
  formatPendingQuotesForSend,
  parseQuotedUserMessage,
  singleLineQuotePreview,
} from "../client/companion/quote-format.ts";
import { clearPendingQuotes, getPendingQuotes } from "../client/companion/pending-quotes.ts";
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
