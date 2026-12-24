// Keep new timeline payloads and old, Markdown-heavy cards on the same rules.
// Extract a line from the author's reply without inventing a conclusion.
const resultLabel = /^(?:验收结论|执行结果|最终结论|完成情况|总结|结论|摘要|结果|小结|summary|conclusion|outcome|results?|tl;?dr)$/i;

function plainLine(line: string) {
  return line
    .replace(/^>+\s*/, "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+(?:\.\s+|[、．)]\s*))/, "")
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+|\*\*|~~/g, "")
    .replace(/__(.+?)__/g, "$1")
    .replace(/(^|\s)\*([^*]+)\*(?=\s|[.,，。；;!?！？]|$)/g, "$1$2")
    .replace(/[:：]\s*$/, "")
    .replace(/\s+/g, " ").trim();
}

function clip(line: string) {
  const chars = Array.from(line);
  if (chars.length <= 120) return line;
  const head = chars.slice(0, 119).join("").trimEnd();
  const sentence = Math.max(head.lastIndexOf("。"), head.lastIndexOf(". "));
  return sentence >= 40 ? head.slice(0, sentence + 1) : head + "…";
}

export function completionDigest(raw: string | null | undefined): string {
  if (!raw) return "";
  let fence = "", label = "", first = "", heading = "";
  for (const source of raw.split(/\r?\n/)) {
    const line = source.trim();
    if (!line) continue;
    if (fence) {
      if (line.startsWith(fence)) fence = "";
      continue;
    }
    const marker = line.match(/^(?:`{3,}|~{3,})/)?.[0];
    if (marker) { fence = marker; continue; }
    if (/^\||\|\s*:?-{2,}|^[-=*_]{3,}$|^<[^>]+>$/.test(line) ||
        (line.match(/\|/g)?.length ?? 0) >= 2) continue;
    const text = plainLine(line.slice(0, 2048));
    if (!text) continue;
    const prefix = text.split(/[:：]/, 1)[0].trim();
    if (resultLabel.test(prefix)) {
      if (prefix !== text) return clip(text);
      label = text;
      continue;
    }
    if (/^#{1,6}\s/.test(line) ||
        (!label && /^(?:\*\*|__)(?:\d+[.、．)]|设计立场|概述|背景|首屏|方案|步骤)/.test(line))) {
      if (!heading) heading = text;
      continue;
    }
    if (label) return clip(label + ": " + text);
    if (!first) first = text;
  }
  return clip(first || heading);
}
