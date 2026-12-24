import { parseQuotePrefix } from "../../shared/aside-title.ts";

function truncateCodePoints(text: string, maxChars: number): { text: string; truncated: boolean } {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return { text, truncated: false };
  return { text: chars.slice(0, maxChars).join("") + "…", truncated: true };
}

export interface PendingQuoteInput {
  readonly quote: string;
  readonly note?: string;
  readonly sourceLabel?: string;
  readonly sourceKind?: "side-chat";
}

export interface PendingQuoteItem extends PendingQuoteInput {
  readonly id: string;
  readonly createdAt: number;
}

export interface ParsedQuoteSegment {
  readonly quote: string;
  readonly note?: string;
}

export interface ParsedQuotedUserMessage {
  readonly quotes: readonly ParsedQuoteSegment[];
  readonly body: string;
  readonly rawText: string;
}

export function singleLineQuotePreview(text: string, maxChars = 34): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return truncateCodePoints(flat, maxChars).text;
}

function toBlockquote(text: string, maxChars = 1400): string {
  const { text: bounded } = truncateCodePoints(text, maxChars);
  return bounded
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

export function formatPendingQuotesForSend(
  quotes: readonly PendingQuoteInput[],
  userText: string,
): string {
  const sections: string[] = [];
  for (const item of quotes) {
    const cleanQuote = item.quote.trimEnd();
    if (!cleanQuote) continue;
    const cleanNote = item.note?.trim() ?? "";
    const block = toBlockquote(cleanQuote);
    sections.push(cleanNote ? `${block}\n批注：${cleanNote}` : block);
  }
  const cleanUser = userText.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  if (sections.length === 0) return cleanUser;
  if (!cleanUser) return sections.join("\n\n");
  return `${sections.join("\n\n")}\n\n${cleanUser}`;
}

/** Leave image messages to the host renderer, which owns their media and interactions. */
export function parseQuotedUserMessage(
  rawText: string,
  images?: readonly unknown[] | null,
): ParsedQuotedUserMessage | null {
  return images?.length ? null : parseQuotePrefix(rawText);
}
