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
  const { text: bounded } = truncateCodePoints(text.trim(), maxChars);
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
    const cleanQuote = item.quote.trim();
    if (!cleanQuote) continue;
    const cleanNote = item.note?.trim() ?? "";
    const block = toBlockquote(cleanQuote);
    sections.push(cleanNote ? `${block}\n批注：${cleanNote}` : block);
  }
  const cleanUser = userText.trim();
  if (sections.length === 0) return cleanUser;
  if (!cleanUser) return sections.join("\n\n");
  return `${sections.join("\n\n")}\n\n${cleanUser}`;
}

/**
 * Parses leading Markdown quote blocks (`> ...`, with optional `批注：...` line right after each quote)
 * from a user message so the timeline can render them as native-style left-border quote cards.
 * Returns null for ordinary messages without leading quotes.
 */
export function parseQuotedUserMessage(rawText: string): ParsedQuotedUserMessage | null {
  const normalized = rawText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  let index = 0;
  while (index < lines.length && lines[index].trim() === "") {
    index += 1;
  }
  if (index >= lines.length || !/^>\s?/.test(lines[index])) {
    return null;
  }

  const quotes: ParsedQuoteSegment[] = [];

  while (index < lines.length) {
    if (!/^>\s?/.test(lines[index])) break;

    const quoteLines: string[] = [];
    while (index < lines.length && /^>\s?/.test(lines[index])) {
      quoteLines.push(lines[index].replace(/^>\s?/, ""));
      index += 1;
    }

    const quoteText = quoteLines.join("\n").trim();
    let noteText: string | undefined;

    if (index < lines.length && /^批注[：:]\s*/.test(lines[index].trim())) {
      const extracted = lines[index].trim().replace(/^批注[：:]\s*/, "").trim();
      if (extracted) noteText = extracted;
      index += 1;
    }

    if (quoteText) {
      quotes.push(noteText ? { quote: quoteText, note: noteText } : { quote: quoteText });
    }

    // Consume blank separator lines between consecutive quote blocks or before body.
    while (index < lines.length && lines[index].trim() === "") {
      index += 1;
    }
  }

  if (quotes.length === 0) return null;

  const body = lines.slice(index).join("\n").trim();
  return {
    quotes,
    body,
    rawText,
  };
}
