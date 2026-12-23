import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildThreePartForkContext,
  formatParentUpdatesSince,
  searchParentHistoryEntries,
} from "../server/fork-context.ts";
import { isGenericAsideTitle } from "../shared/aside-title.ts";

test("new English side chats get English instructions without rewriting parent content", () => {
  const entries = [{ seq: 1, item: { type: "assistant_message", text: "Please keep 此部分 unchanged." } }];
  const { systemPrompt } = buildThreePartForkContext(entries, { locale: "en", quote: "用户引用" });
  assert.match(systemPrompt, /Text selected by the user/);
  assert.match(systemPrompt, /Please keep 此部分 unchanged\./);
  assert.match(systemPrompt, /> 用户引用/);
  assert.match(searchParentHistoryEntries(entries, { query: "missing", locale: "en" }), /^No matching entries/);
  assert.match(formatParentUpdatesSince(entries, 1, undefined, "en"), /^No parent conversation updates/);
  assert.equal(isGenericAsideTitle("Side chat 2"), true);
  assert.equal(isGenericAsideTitle("Side chat about checkout"), false);
});

test("短中会话 100% 全量无损注入，且严格按 forkUpToSeq 截断不混入后续轮次", () => {
  const entries = [
    { seq: 1, item: { type: "user_message", text: "原始需求：改造结账并发" } },
    { seq: 2, item: { type: "assistant_message", text: "建议采用乐观锁 WHERE version = ?" } },
    { seq: 3, item: { type: "tool_call", name: "edit", detail: { path: "src/checkout.ts" } } },
    { seq: 4, item: { type: "assistant_message", text: "后续第 4 条无关改动" } },
  ];

  const res = buildThreePartForkContext(entries, {
    parentTitle: "结账并发",
    forkUpToSeq: 3,
    quote: "采用乐观锁",
    branch: "feat/checkout",
    gitStatus: "M src/checkout.ts",
  });

  assert.equal(res.lossless, true);
  assert.equal(res.maxSeq, 3);
  assert.ok(res.systemPrompt.includes("原始需求：改造结账并发"));
  assert.ok(res.systemPrompt.includes("src/checkout.ts"));
  assert.ok(res.systemPrompt.includes("用户划选聚焦的片段"));
  assert.ok(!res.systemPrompt.includes("后续第 4 条无关改动"));
});

test("超长会话自动切换 48K 三段式（保头 + 中段索引 + 保尾）不丢原始需求与涉及文件", () => {
  const entries = [
    { seq: 1, item: { type: "user_message", text: "首条核心约束：绝不修改公开 API 签名" } },
    { seq: 2, item: { type: "assistant_message", text: "收到，保持公开 API 100% 兼容。" } },
  ];
  for (let i = 3; i <= 40; i += 1) {
    entries.push({
      seq: i,
      item: {
        type: i % 3 === 0 ? "tool_call" : "assistant_message",
        name: "edit",
        detail: { path: `src/module-${i}.ts`, command: `npm test -- file-${i}` },
        text: `第 ${i} 轮详细实现内容：${"细节".repeat(180)}`,
      },
    });
  }
  entries.push({ seq: 41, item: { type: "assistant_message", text: "最新一轮结论：已修复竞态。" } });

  const res = buildThreePartForkContext(entries, { maxChars: 6_000 });
  assert.equal(res.lossless, false);
  assert.ok(res.systemPrompt.includes("首条核心约束：绝不修改公开 API 签名"));
  assert.ok(res.systemPrompt.includes("<parent-conversation-omitted-index>"));
  assert.ok(res.systemPrompt.includes("read_parent_history"));
  assert.ok(res.systemPrompt.includes("最新一轮结论：已修复竞态"));
});

test("searchParentHistoryEntries 与 formatParentUpdatesSince 支持按关键词、区间与增量回查", () => {
  const entries = [
    { seq: 1, item: { type: "user_message", text: "orders 表有 version 字段" } },
    { seq: 2, item: { type: "assistant_message", text: "已确认表结构" } },
    { seq: 5, item: { type: "assistant_message", text: "已提交新单测并通过" } },
  ];

  const found = searchParentHistoryEntries(entries, { query: "version" });
  assert.ok(found.includes("orders 表有 version 字段"));
  assert.ok(!found.includes("已提交新单测"));

  const updates = formatParentUpdatesSince(entries, 2);
  assert.ok(updates.includes("新增 1 条记录"));
  assert.ok(updates.includes("已提交新单测并通过"));
});
