function validSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function selectionSeq(dataSeq: string | null, messageId: string | null): number | null {
  const digits = dataSeq !== null
    ? /^\d+$/.exec(dataSeq)?.[0]
    : /^(?:msg|seq|item)[-_:](\d+)$/.exec(messageId ?? "")?.[1];
  const seq = Number(digits);
  return validSeq(seq) ? seq : null;
}

export function uniqueQuoteSeq(
  entries: readonly { seqEnd?: number; seq?: number; item: { type: string; text?: string } }[],
  quote: string,
): number | null {
  const fragment = quote.trim();
  if (Array.from(fragment.replace(/\s/g, "")).length < 12) return null;
  let found: number | null = null;
  for (const { item, seqEnd, seq } of entries) {
    if (item.type !== "assistant_message" || !item.text?.includes(fragment)) continue;
    const candidate = seqEnd ?? seq;
    if (found !== null || !validSeq(candidate)) return null;
    found = candidate;
  }
  return found;
}
