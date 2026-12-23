import { z } from "zod";
import type { ReviewSummaryMessage, ReviewTranslation } from "./messages.ts";
import { reviewSourceKey } from "../../shared/contracts.ts";

export { reviewSourceKey };

export const reviewSeveritySchema = z.enum(["high", "medium", "low"]);
export type ReviewSeverity = z.output<typeof reviewSeveritySchema>;

export const reviewFindingSchema = z.object({
  id: z.string().min(1),
  severity: reviewSeveritySchema,
  file: z.string().min(1),
  line: z.union([z.number().int().positive(), z.string()]).optional(),
  title: z.string().min(1),
  detail: z.string().default(""),
});

export type ReviewFinding = z.output<typeof reviewFindingSchema>;

const rawFindingInputSchema = z.object({
  severity: z.string().optional(),
  file: z.string().optional(),
  line: z.union([z.number(), z.string(), z.null()]).optional(),
  title: z.string().optional(),
  detail: z.string().optional(),
  description: z.string().optional(),
});

const rawReviewObjectSchema = z.object({
  summary: z.string().optional(),
  findings: z.array(rawFindingInputSchema).optional(),
});

export interface ParsedReviewResult {
  readonly summaryMessage?: ReviewSummaryMessage;
  readonly summary: string;
  readonly findings: readonly ReviewFinding[];
  readonly parsedAsStructured: boolean;
}

export function normalizeSeverity(raw?: string): ReviewSeverity {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "high" || value === "critical" || value === "error" || value === "高危" || value === "严重") {
    return "high";
  }
  if (value === "medium" || value === "warning" || value === "warn" || value === "中危" || value === "警告") {
    return "medium";
  }
  return "low";
}

export function severityMeta(severity: ReviewSeverity) {
  switch (severity) {
    case "high":
      return { label: "高危", color: "statusDanger" as const };
    case "medium":
      return { label: "中危", color: "statusWarning" as const };
    default:
      return { label: "建议", color: "foregroundMuted" as const };
  }
}

export function buildReviewPrompt(input: {
  branch: string | null;
  baseRef?: string | null;
  scope?: "uncommitted" | "branch";
  stat: string;
  diff: string;
  truncated: boolean;
  locale?: string;
}): string {
  const scopeLabel =
    input.scope === "branch"
      ? `全分支改动（相对 ${input.baseRef ?? "基线"}）`
      : "未提交改动（相对 HEAD）";
  const header = [
    "你是一名独立、客观的代码审阅专家（拥有全新上下文，不带任何既有偏见）。",
    `请仔细审查以下当前工作区的 Git Diff（范围：${scopeLabel}），重点找出真实缺陷：逻辑 Bug、并发/竞态、边界条件、空值/异常吞咽、安全风险或破坏兼容性问题；忽略纯粹的格式偏好。`,
    "",
    "请先用一句话总结整体风险，然后严格输出一个 ```json 代码块，格式如下（没有问题时 findings 为空数组 []）：",
    input.locale
      ? `Write the risk summary and all human-readable finding titles and details in ${/^zh(?:-|$)/i.test(input.locale) ? "Simplified Chinese (zh-CN)" : "English (en)"}. Preserve JSON keys, severity values and file paths exactly as specified.`
      : "",
    "```json",
    '{',
    '  "summary": "一句话总结",',
    '  "findings": [',
    '    {',
    '      "severity": "high | medium | low",',
    '      "file": "相对文件路径",',
    '      "line": 42,',
    '      "title": "简短问题标题",',
    '      "detail": "具体成因与修复建议"',
    '    }',
    '  ]',
    '}',
    "```",
    "",
    `分支：${input.branch ?? "unknown"}`,
    input.stat ? `变更摘要：\n${input.stat}` : "",
    input.truncated ? "注意：Diff 较长，已截断至核心片段。" : "",
    "",
    "```diff",
    input.diff,
    "```",
  ]
    .filter((line) => line !== undefined)
    .join("\n");

  return header;
}

function coerceFindings(rawList: readonly z.output<typeof rawFindingInputSchema>[]): ReviewFinding[] {
  const results: ReviewFinding[] = [];
  for (let index = 0; index < rawList.length; index += 1) {
    const item = rawList[index];
    const title = item.title?.trim();
    if (!title) continue;
    const file = item.file?.trim() || "workspace";
    const lineValue =
      typeof item.line === "number" && Number.isFinite(item.line) && item.line > 0
        ? Math.floor(item.line)
        : typeof item.line === "string" && item.line.trim()
          ? item.line.trim()
          : undefined;
    results.push({
      id: `f-${index + 1}`,
      severity: normalizeSeverity(item.severity),
      file,
      ...(lineValue !== undefined ? { line: lineValue } : {}),
      title,
      detail: (item.detail ?? item.description ?? "").trim(),
    });
  }
  return results;
}

function extractJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of text.matchAll(fenceRegex)) {
    const body = match[1]?.trim();
    if (body && (body.startsWith("{") || body.startsWith("["))) {
      candidates.push(body);
    }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    candidates.push(trimmed);
  }
  return candidates;
}

export function parseReviewFindings(assistantText: string, t?: ReviewTranslation["t"]): ParsedReviewResult {
  const text = assistantText.trim();
  const summarize = (count: number): Pick<ParsedReviewResult, "summary" | "summaryMessage"> =>
    count > 0
      ? { summary: t?.("summaryCount", { count }) ?? `共发现 ${count} 项待确认问题。`, summaryMessage: "summaryCount" }
      : { summary: t?.("noRisk") ?? "未发现明显风险。", summaryMessage: "noRisk" };
  if (!text) {
    return {
      summary: t?.("notReturned") ?? "审阅会话尚未返回内容。",
      summaryMessage: "notReturned",
      findings: [],
      parsedAsStructured: false,
    };
  }

  for (const candidate of extractJsonCandidates(text)) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (Array.isArray(parsed)) {
        const list = z.array(rawFindingInputSchema).safeParse(parsed);
        if (list.success) {
          const findings = coerceFindings(list.data);
          return {
            ...summarize(findings.length),
            findings,
            parsedAsStructured: true,
          };
        }
      } else {
        const obj = rawReviewObjectSchema.safeParse(parsed);
        if (obj.success && Array.isArray(obj.data.findings)) {
          const findings = coerceFindings(obj.data.findings);
          const summary = obj.data.summary?.trim();
          return {
            ...(summary ? { summary } : summarize(findings.length)),
            findings,
            parsedAsStructured: true,
          };
        }
      }
    } catch {
      // Try next candidate or fallback.
    }
  }

  // Fallback: extract bullet lines or treat the full reply as a single review note.
  const firstLine = text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? text;
  const fallbackFinding: ReviewFinding = {
    id: "f-fallback-1",
    severity: "medium",
    file: "review",
    title: firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine,
    detail: text.length > 600 ? `${text.slice(0, 600)}…` : text,
  };
  return {
    summary: t?.("unstructured") ?? "审阅回复未按 JSON 格式化，已作为单条审阅意见提取（可展开原审阅对话查看）。",
    summaryMessage: "unstructured",
    findings: [fallbackFinding],
    parsedAsStructured: false,
  };
}

export function formatFindingLocation(finding: Pick<ReviewFinding, "file" | "line">): string {
  return finding.line !== undefined ? `${finding.file}:${finding.line}` : finding.file;
}

export function formatFixPrompt(findings: readonly ReviewFinding[], t?: ReviewTranslation["t"]): string | null {
  if (findings.length === 0) return null;
  const lines = findings.map((item, idx) => {
    const sev = t?.(item.severity) ?? severityMeta(item.severity).label;
    const loc = formatFindingLocation(item);
    const detail = item.detail ? `\n   ${t?.("fixDetail", { detail: item.detail }) ?? `说明：${item.detail}`}` : "";
    return `${idx + 1}. [${sev}] ${loc} — ${item.title}${detail}`;
  });
  return [
    "",
    t?.("fixPrompt") ?? "请修复以下独立 Code Review 检出的问题，修复后复核相关测试：",
    ...lines,
    "",
  ].join("\n");
}
