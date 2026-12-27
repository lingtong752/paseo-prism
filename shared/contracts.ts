import { defineRpc, PluginAttachmentSearchPayloadSchema } from "@getpaseo/plugin";
import { z } from "zod";

export const visualReplyKind = "visual-reply";
export const visualReplyVersion = 1;
export const maxVisualHtmlBytes = 46_000;
export const maxVisualPayloadBytes = 64 * 1024;

/** Legacy timeline kind kept solely to silently hide historical review cards from earlier versions. */
export const legacyReviewResultKind = "review-result";
export const legacyReviewResultVersion = 1;

export const quotedUserMessageKind = "quoted-user-message";
export const quotedUserMessageVersion = 1;

export const citeSourceId = "cite";

export const forkSeqKey = "paseo-companion.fork-seq";
export const forkQuoteKey = "paseo-companion.fork-quote";

export const sideChatSourceKey = "paseo-companion.source-agent";
export const legacySideChatSourceKey = "conversation-companion.source-agent";
export const sideChatLocaleKey = "paseo-companion.side-chat-locale";
/** Legacy metadata key kept solely to keep historical background reviewer sessions out of board/subagent views. */
export const reviewSourceKey = "paseo-companion.review-source-agent";

export const visualReplySchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(160),
  subtitle: z.string().max(240).optional(),
  html: z.string().min(1).max(maxVisualHtmlBytes),
  height: z.number().int().min(100).max(900).optional(),
});

export type VisualReplyPayload = z.output<typeof visualReplySchema>;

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

export const publishVisualRpc = defineRpc({
  name: "visual.publish",
  input: visualReplySchema.extend({
    agentId: z.string().trim().min(1),
    id: z.string().trim().min(1).max(80).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    id: z.string(),
  }),
});

export const citeSearchRpc = defineRpc({
  name: "cite.search",
  // SDK 0.22.1's picker sends only { query }. Accept that wire shape so
  // the handler can return an empty picker without ever listing unscoped agents.
  input: z.object({ query: z.string(), workspaceId: z.string().trim().min(1).optional() }),
  // SDK 0.22.1 requires a URL even for text-only quotes.
  output: PluginAttachmentSearchPayloadSchema,
});
