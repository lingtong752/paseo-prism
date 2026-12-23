import type { PluginAttachmentItem } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { citeSourceId } from "../../shared/contracts.ts";
import { companionMessages, type CompanionTranslate } from "./messages.ts";
import { addPendingQuote } from "./pending-quotes.ts";
import { formatPendingQuotesForSend, singleLineQuotePreview, type PendingQuoteInput } from "./quote-format.ts";

let attachmentSeq = 0;

export function buildQuoteAttachmentItem(
  targetAgentId: string,
  input: PendingQuoteInput,
  translate: CompanionTranslate,
): PluginAttachmentItem | null {
  const cleanQuote = input.quote.trim();
  if (!cleanQuote) return null;

  const cleanNote = input.note?.trim() || undefined;
  const cleanSourceLabel = input.sourceLabel?.trim() || undefined;
  const id = `quote-${Date.now().toString(36)}-${++attachmentSeq}`;
  const identifier = cleanNote
    ? translate("annotatedQuote")
    : input.sourceKind === "side-chat"
      ? translate("sideChatReply")
      : translate("quoteExcerpt");

  const title = singleLineQuotePreview(cleanQuote, 36);
  const formattedBody = formatPendingQuotesForSend(
    [{ quote: cleanQuote, note: cleanNote, sourceLabel: cleanSourceLabel, sourceKind: input.sourceKind }],
    "",
  );
  const text = cleanSourceLabel ? `${cleanSourceLabel}\n\n${formattedBody}` : formattedBody;

  return {
    id,
    identifier,
    title,
    ...(cleanSourceLabel ? { subtitle: cleanSourceLabel } : {}),
    url: `https://paseo.local/companion/cite/${encodeURIComponent(targetAgentId)}/${encodeURIComponent(id)}`,
    resourceType: cleanNote ? "annotation" : input.sourceKind === "side-chat" ? "side-chat-quote" : "quote",
    text,
  };
}

export type StageQuoteResult = "attached" | "fallback" | "empty";

/**
 * Stages a quote/annotation onto the target agent's composer using Paseo's native attachment API
 * so the host always sends it with the message and clears it automatically after submission.
 * Falls back to the legacy pending-quotes pill only when the target composer is unavailable/locked.
 */
export function stageQuoteToComposer(params: {
  composers: PluginClientContext["composers"];
  i18n?: PluginClientContext["i18n"];
  translate?: CompanionTranslate;
  targetAgentId: string;
  input: PendingQuoteInput;
}): StageQuoteResult {
  const { composers, i18n, targetAgentId, input } = params;
  const translate: CompanionTranslate =
    params.translate ??
    ((key, ...args) => (i18n ? i18n.t(companionMessages, key, ...args) : String(key)));

  const item = buildQuoteAttachmentItem(targetAgentId, input, translate);
  if (!item) return "empty";

  const [composer] = composers({ agentId: targetAgentId });
  if (composer) {
    try {
      composer.addAttachment({ sourceId: citeSourceId, item });
      void composer.focus().catch(() => {});
      return "attached";
    } catch {
      // Composer may be momentarily locked; fall back to pending-quotes pill so the quote is never lost.
    }
  }

  const added = addPendingQuote(targetAgentId, input);
  if (!added) return "empty";
  if (composer) {
    void composer.focus().catch(() => {});
  }
  return "fallback";
}
