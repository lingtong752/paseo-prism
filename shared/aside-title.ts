export const asideTitleKey = "paseo-companion.aside-title";
export const asideHasMessagesKey = "paseo-companion.aside-has-messages";

function stripMarkdownLight(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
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

export function deriveAdaptiveAsideTitle(rawText: string, maxChars = 24): string | null {
  const lines = rawText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(">") && !/^[-*_]{3,}$/.test(line));
  const candidate = lines.join(" ").trim() || rawText;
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
