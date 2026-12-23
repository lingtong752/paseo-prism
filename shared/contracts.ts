import { defineAttachmentSource, defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { companionIcons } from "./icons.ts";

export const visualReplyKind = "visual-reply";
export const visualReplyVersion = 1;
export const maxVisualHtmlBytes = 46_000;

export const reviewResultKind = "review-result";
export const reviewResultVersion = 1;

export const quotedUserMessageKind = "quoted-user-message";
export const quotedUserMessageVersion = 1;

export const citeSourceId = "cite";

export const forkSeqKey = "paseo-companion.fork-seq";
export const forkQuoteKey = "paseo-companion.fork-quote";

export const sideChatSourceKey = "paseo-companion.source-agent";
export const legacySideChatSourceKey = "conversation-companion.source-agent";
export const reviewSourceKey = "paseo-companion.review-source-agent";

export const visualReplySchema = z.object({
  title: z.string().min(1).max(160),
  subtitle: z.string().max(240).optional(),
  html: z.string().min(1).max(maxVisualHtmlBytes),
  height: z.number().int().min(100).max(900).optional(),
});

export type VisualReplyPayload = z.output<typeof visualReplySchema>;

export const reviewDiffScopeSchema = z.enum(["uncommitted", "branch"]);
export type ReviewDiffScope = z.output<typeof reviewDiffScopeSchema>;

export const reviewFindingWireSchema = z.object({
  id: z.string().min(1),
  severity: z.enum(["high", "medium", "low"]),
  file: z.string().min(1),
  line: z.union([z.number().int().positive(), z.string()]).optional(),
  title: z.string().min(1),
  detail: z.string().default(""),
});

export const reviewResultSchema = z.object({
  status: z.enum(["running", "completed", "error"]),
  scope: reviewDiffScopeSchema,
  branch: z.string().nullable(),
  baseRef: z.string().nullable(),
  fileCount: z.number().int().nonnegative(),
  modelLabel: z.string().min(1),
  reviewerAgentId: z.string().optional(),
  summary: z.string().default(""),
  findings: z.array(reviewFindingWireSchema).default([]),
  error: z.string().optional(),
});

export type ReviewResultPayload = z.output<typeof reviewResultSchema>;

export const quotedSegmentSchema = z.object({
  quote: z.string().min(1),
  note: z.string().optional(),
  sourceLabel: z.string().optional(),
});

export const quotedUserMessageSchema = z.object({
  quotes: z.array(quotedSegmentSchema).min(1),
  body: z.string(),
  rawText: z.string(),
});

export type QuotedUserMessagePayload = z.output<typeof quotedUserMessageSchema>;

export const workspaceDiffRpc = defineRpc({
  name: "review.workspace_diff",
  input: z.object({
    workspaceId: z.string().min(1),
    scope: reviewDiffScopeSchema.default("uncommitted"),
  }),
  output: z.object({
    cwd: z.string(),
    branch: z.string().nullable(),
    baseRef: z.string().nullable(),
    scope: reviewDiffScopeSchema,
    isGitRepo: z.boolean(),
    stat: z.string(),
    diff: z.string(),
    fileCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
  }),
});

export const publishReviewCardRpc = defineRpc({
  name: "review.publish_card",
  input: z.object({
    agentId: z.string().min(1),
    id: z.string().min(1).max(80),
    data: reviewResultSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    id: z.string(),
  }),
});

export const publishVisualRpc = defineRpc({
  name: "visual.publish",
  input: z.object({
    agentId: z.string().min(1),
    id: z.string().min(1).max(80).optional(),
    title: z.string().min(1).max(160),
    subtitle: z.string().max(240).optional(),
    html: z.string().min(1).max(maxVisualHtmlBytes),
    height: z.number().int().min(100).max(900).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    id: z.string(),
  }),
});

const attachmentItemSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.string().url(),
  text: z.string(),
  resourceType: z.string(),
});

export const citeSearchRpc = defineRpc({
  name: "cite.search",
  input: z.object({ query: z.string() }),
  output: z.object({
    items: z.array(attachmentItemSchema),
  }),
});

export const citeAttachmentSource = defineAttachmentSource({
  id: citeSourceId,
  title: "划词引用与批注",
  icon: companionIcons.quote,
  pickerTitle: "引用会话回复片段",
  searchPlaceholder: "输入关键词搜索最近助手回复…",
  search: citeSearchRpc,
});
