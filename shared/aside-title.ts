export const asideTitleKey = "paseo-companion.aside-title";
export const asideHasMessagesKey = "paseo-companion.aside-has-messages";

function stripMarkdownLight(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__|~~)/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join("")}…`;
}

export function isGenericAsideTitle(title: string | null | undefined): boolean {
  const normalized = (title ?? "").trim();
  if (!normalized) return true;
  return /^(?:新旁聊|未命名旁聊|旁聊(?:\s*\d+)?|(?:new |untitled )?side chat(?:\s*\d+)?|new agent)$/i.test(normalized);
}

// The timeline renderer and title derivation must agree on where the user body starts.
export function parseQuotePrefix(rawText: string) {
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  const quotes: { quote: string; note?: string }[] = [];
  let i = 0;
  const skipBlank = () => {
    while (i < lines.length && !lines[i].trim()) i++;
  };
  skipBlank();
  while (i < lines.length && /^>[ \t]/.test(lines[i])) {
    // A comparison is ordinary user text, even with whitespace after the operator.
    if (/^>\s*(?:[=<>]|[+-]?(?:\d|\.\d))/.test(lines[i])) break;
    const block: string[] = [];
    while (i < lines.length && /^>(?:[ \t]|$)/.test(lines[i])) {
      block.push(lines[i++].replace(/^>[ \t]?/, ""));
    }
    const quote = block.join("\n").trimEnd();
    if (!quote) return null;
    skipBlank();
    const note = lines[i]?.trim().match(/^(?:批注|Note)\s*[:：]\s*(.*)$/i);
    if (note) i++;
    quotes.push(note?.[1] ? { quote, note: note[1] } : { quote });
    skipBlank();
  }
  return quotes.length ? { quotes, body: lines.slice(i).join("\n").trimEnd(), rawText } : null;
}

export function deriveAdaptiveAsideTitle(rawText: string, maxChars = 24): string | null {
  const text = rawText.replace(/^\s*\/(?:side|btw)\s+/i, "");
  const body = parseQuotePrefix(text)?.body ?? text;
  const candidate = body.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^[-*_]{3,}$/.test(line))
    .join(" ");
  if (!candidate) return null;
  let cleaned = stripMarkdownLight(candidate)
    .replace(/^\/(?:side|btw)\s+/i, "")
    .replace(
      /^(?:请问一下|请问|帮我看看|帮我看下|帮我查一下|我想问一下|想问下|问一下|麻烦看下|能否|能不能)[，,：:\s]*/u,
      "",
    )
    .replace(/[？?！!。.;；，,：:\s]+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length < 2) {
    cleaned = stripMarkdownLight(candidate).replace(/\s+/g, " ").trim();
  }
  if (cleaned.length < 2) return null;
  const firstClause = cleaned.split(/[。！？!?\n]/u)[0]?.trim() ?? cleaned;
  const base = Array.from(firstClause).length >= 6 ? firstClause : cleaned;
  return truncateChars(base, maxChars);
}
