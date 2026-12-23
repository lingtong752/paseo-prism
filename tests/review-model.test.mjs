import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildReviewPrompt,
  formatFindingLocation,
  formatFixPrompt,
  parseReviewFindings,
  reviewSourceKey,
} from "../client/review/model.ts";
import { relatedGroup } from "../client/companion/model.ts";

test("parseReviewFindings 正确解析 ```json 审阅结果与严重度归一化", () => {
  const reply = [
    "整体存在 2 处并发与异常处理问题。",
    "```json",
    JSON.stringify({
      summary: "发现 2 处问题",
      findings: [
        { severity: "critical", file: "src/checkout.ts", line: 84, title: "缺少版本校验", detail: "增加 WHERE version = ?" },
        { severity: "warn", file: "src/retry.ts", line: "41-45", title: "吞掉超时异常", detail: "记录错误日志" },
      ],
    }),
    "```",
  ].join("\n");

  const parsed = parseReviewFindings(reply);
  assert.equal(parsed.parsedAsStructured, true);
  assert.equal(parsed.summary, "发现 2 处问题");
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.findings[0].severity, "high");
  assert.equal(formatFindingLocation(parsed.findings[0]), "src/checkout.ts:84");
  assert.equal(parsed.findings[1].severity, "medium");

  const fix = formatFixPrompt(parsed.findings);
  assert.ok(fix.includes("[高危] src/checkout.ts:84 — 缺少版本校验"));
  assert.ok(fix.includes("[中危] src/retry.ts:41-45 — 吞掉超时异常"));
});

test("parseReviewFindings 对非 JSON 回复优雅降级且不崩溃", () => {
  const fallback = parseReviewFindings("echo: 建议补充单测覆盖空数组输入。");
  assert.equal(fallback.parsedAsStructured, false);
  assert.equal(fallback.findings.length, 1);
  assert.ok(fallback.findings[0].title.includes("建议补充单测"));
});

test("buildReviewPrompt 支持未提交与全分支范围，且后台审阅员不混入子代理或旁聊列表", () => {
  const prompt = buildReviewPrompt({ branch: "feat/pay", stat: "1 file changed", diff: "+const a = 1;", truncated: false });
  assert.ok(prompt.includes("feat/pay"));
  assert.ok(prompt.includes("未提交改动"));
  assert.ok(prompt.includes("+const a = 1;"));

  const branchPrompt = buildReviewPrompt({
    branch: "feat/pay",
    baseRef: "origin/main",
    scope: "branch",
    stat: "2 files changed",
    diff: "+const b = 2;",
    truncated: false,
  });
  assert.ok(branchPrompt.includes("全分支改动（相对 origin/main）"));

  const reviewerAgent = {
    parentAgent: { hostId: "local", id: "parent" },
    background: true,
    status: "idle",
    attentionReason: null,
    requiresAttention: false,
    backgroundWork: { count: 0 },
    metadata: { [reviewSourceKey]: "parent" },
  };
  assert.equal(relatedGroup(reviewerAgent, "local", "parent"), null);
});
