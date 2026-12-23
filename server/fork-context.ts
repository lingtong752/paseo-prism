export interface TimelineEntryLike {
  readonly seq?: number;
  readonly seqStart?: number;
  readonly seqEnd?: number;
  readonly item: {
    readonly type: string;
    readonly text?: string;
    readonly name?: string;
    readonly status?: string;
    readonly detail?: {
      readonly type?: string;
      readonly command?: string;
      readonly path?: string;
      readonly filePath?: string;
      readonly input?: unknown;
      readonly output?: unknown;
    };
  };
}

export const DEFAULT_FORK_BUDGET_CHARS = 48_000;
export type ForkLocale = "en" | "zh-CN";

const forkText = {
  en: {
    intro: "You are helping in a side chat forked from the main conversation. Use its context to answer the follow-up directly. Prefer English unless the user's language or instructions indicate otherwise.",
    parentTitle: "Main conversation title",
    forkPoint: "Fork point: main conversation through seq",
    latestForkPoint: "Fork point: main conversation through its latest seq",
    branch: "Current Git branch",
    changes: "Current workspace changes",
    quote: "Text selected by the user",
    tools: "Use read_parent_history to retrieve earlier or omitted entries, and get_parent_latest_updates to see changes in the main conversation since the fork.",
    omitted: (count: number, range: string) => `[${count} entries omitted (${range}); use read_parent_history by keyword or seq range]`,
    files: "Files",
    commands: "Commands",
    noHistory: "No matching entries in the parent conversation.",
    noUpdates: (seq: number) => `No parent conversation updates after seq #${seq}.`,
    updates: (count: number, seq: number) => `New parent conversation entries: ${count} (latest seq #${seq}).`,
    colon: ": ",
  },
  "zh-CN": {
    intro: "你是主会话分叉出的右侧旁聊助手。请基于主会话上下文直接回答支线追问；默认使用简体中文，用户语言或要求另有指示时从其要求。",
    parentTitle: "主会话标题",
    forkPoint: "分叉点位：截至主会话 seq",
    latestForkPoint: "分叉点位：截至主会话最新 seq",
    branch: "当前 Git 分支",
    changes: "当前工作区实时变更",
    quote: "用户划选聚焦的片段",
    tools: "如需查阅更早或被折叠的原始记录，请调用 read_parent_history 工具；如需确认主会话在你分叉后产生的新进展，请调用 get_parent_latest_updates 工具。",
    omitted: (count: number, range: string) => `[中间省略 ${count} 条记录（${range}），可用 read_parent_history 按关键词或 seq 区间回查原文]`,
    files: "涉及文件",
    commands: "关键命令",
    noHistory: "主会话历史中未找到匹配记录。",
    noUpdates: (seq: number) => `主会话在 seq #${seq} 之后暂无新消息。`,
    updates: (count: number, seq: number) => `主会话新增 ${count} 条记录（最新至 seq #${seq}）：`,
    colon: "：",
  },
} as const;

interface CuratedRecord {
  readonly seq: number;
  readonly role: "user" | "assistant" | "tool";
  readonly text: string;
  readonly files: readonly string[];
  readonly command?: string;
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join("")}…`;
}

function extractFilePathsFromUnknown(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key of ["path", "filePath", "file", "targetPath"]) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim() && candidate.length < 240) {
      out.add(candidate.trim());
    }
  }
}

function entrySeq(entry: TimelineEntryLike, index: number): number {
  if (typeof entry.seqEnd === "number") return entry.seqEnd;
  if (typeof entry.seq === "number") return entry.seq;
  return index;
}

function curateEntry(entry: TimelineEntryLike, index: number): CuratedRecord | null {
  const seq = entrySeq(entry, index);
  const { item } = entry;

  if (item.type === "user_message") {
    const text = item.text?.trim();
    if (!text) return null;
    return { seq, role: "user", text: `[User #${seq}]\n${text}`, files: [] };
  }

  if (item.type === "assistant_message") {
    const text = item.text?.trim();
    if (!text) return null;
    return { seq, role: "assistant", text: `[Assistant #${seq}]\n${text}`, files: [] };
  }

  if (item.type === "tool_call") {
    const name = item.name?.trim() || "tool";
    const files = new Set<string>();
    if (item.detail?.path) files.add(item.detail.path);
    if (item.detail?.filePath) files.add(item.detail.filePath);
    extractFilePathsFromUnknown(item.detail?.input, files);
    const command =
      typeof item.detail?.command === "string" && item.detail.command.trim()
        ? truncateChars(item.detail.command.trim(), 160)
        : undefined;
    const parts = [`[Tool #${seq}: ${name}]`];
    if (command) parts.push(`cmd: ${command}`);
    if (files.size > 0) parts.push(`files: ${Array.from(files).join(", ")}`);
    if (!command && files.size === 0) return null;
    return {
      seq,
      role: "tool",
      text: parts.join(" | "),
      files: Array.from(files),
      command,
    };
  }

  return null;
}

export interface ForkContextResult {
  readonly systemPrompt: string;
  readonly includedCount: number;
  readonly totalCount: number;
  readonly maxSeq: number;
  readonly lossless: boolean;
}

export function buildThreePartForkContext(
  entries: readonly TimelineEntryLike[],
  options: {
    parentTitle?: string | null;
    forkUpToSeq?: number | null;
    quote?: string | null;
    branch?: string | null;
    gitStatus?: string | null;
    maxChars?: number;
    locale?: ForkLocale;
  } = {},
): ForkContextResult {
  const text = forkText[options.locale ?? "zh-CN"];
  const budget = Math.max(4_000, options.maxChars ?? DEFAULT_FORK_BUDGET_CHARS);
  const upToSeq = typeof options.forkUpToSeq === "number" && Number.isFinite(options.forkUpToSeq)
    ? options.forkUpToSeq
    : null;

  const boundedEntries =
    upToSeq !== null
      ? entries.filter((entry, idx) => entrySeq(entry, idx) <= upToSeq)
      : entries;

  const curated: CuratedRecord[] = [];
  for (let i = 0; i < boundedEntries.length; i += 1) {
    const rec = curateEntry(boundedEntries[i], i);
    if (rec) curated.push(rec);
  }

  const maxSeq = curated.length > 0 ? curated[curated.length - 1].seq : 0;

  const headerLines = [
    text.intro,
    options.parentTitle ? `${text.parentTitle}${text.colon}${options.parentTitle}` : "",
    `${upToSeq !== null ? text.forkPoint : text.latestForkPoint} #${upToSeq ?? maxSeq}`,
    options.branch ? `${text.branch}${text.colon}${options.branch}` : "",
    options.gitStatus?.trim()
      ? `${text.changes}${text.colon}\n${truncateChars(options.gitStatus.trim(), 900)}`
      : "",
    options.quote?.trim()
      ? `${text.quote}${text.colon}\n> ${options.quote.trim().replace(/\r?\n/g, "\n> ")}`
      : "",
    text.tools,
  ].filter(Boolean);

  const header = headerLines.join("\n");
  const fullBody = curated.map((r) => r.text).join("\n\n");

  if (header.length + fullBody.length + 64 <= budget) {
    const prompt =
      curated.length > 0
        ? `${header}\n\n<parent-conversation-full>\n${fullBody}\n</parent-conversation-full>`
        : header;
    return {
      systemPrompt: prompt,
      includedCount: curated.length,
      totalCount: curated.length,
      maxSeq,
      lossless: true,
    };
  }

  // Three-part adaptive budget: 15% Head + 10% Middle Directory + 75% Tail.
  const bodyBudget = Math.max(2_000, budget - header.length - 300);
  const headBudget = Math.floor(bodyBudget * 0.15);
  const midBudget = Math.floor(bodyBudget * 0.10);
  const tailBudget = bodyBudget - headBudget - midBudget;

  const headRecords: CuratedRecord[] = [];
  let headChars = 0;
  let headEndIdx = 0;
  for (let i = 0; i < curated.length; i += 1) {
    const rec = curated[i];
    if (rec.role === "tool") continue;
    const text = truncateChars(rec.text, Math.min(headBudget, 3_000));
    if (headRecords.length > 0 && headChars + text.length > headBudget) break;
    headRecords.push({ ...rec, text });
    headChars += text.length + 2;
    headEndIdx = i + 1;
    if (headRecords.length >= 4) break;
  }

  const tailRecords: CuratedRecord[] = [];
  let tailChars = 0;
  let tailStartIdx = curated.length;
  for (let i = curated.length - 1; i >= headEndIdx; i -= 1) {
    const rec = curated[i];
    if (tailRecords.length > 0 && tailChars + rec.text.length > tailBudget) break;
    const text = tailRecords.length === 0 ? truncateChars(rec.text, tailBudget) : rec.text;
    tailRecords.push({ ...rec, text });
    tailChars += text.length + 2;
    tailStartIdx = i;
  }
  tailRecords.reverse();

  // Summarize omitted middle section as an indexed directory of files, commands, and seq range.
  const middle = curated.slice(headEndIdx, tailStartIdx);
  const midFiles = new Set<string>();
  const midCommands: string[] = [];
  for (const rec of middle) {
    for (const f of rec.files) midFiles.add(f);
    if (rec.command && midCommands.length < 8) midCommands.push(rec.command);
  }
  const midSeqRange =
    middle.length > 0 ? `seq #${middle[0].seq}..#${middle[middle.length - 1].seq}` : "";
  const midLines = [
    middle.length > 0 ? text.omitted(middle.length, midSeqRange) : "",
    midFiles.size > 0 ? `${text.files}${text.colon}${Array.from(midFiles).slice(0, 20).join(", ")}` : "",
    midCommands.length > 0 ? `${text.commands}${text.colon}${midCommands.join(" ; ")}` : "",
  ].filter(Boolean);
  const midSummary = truncateChars(midLines.join("\n"), midBudget);

  const sections = [
    "<parent-conversation-head>",
    headRecords.map((r) => r.text).join("\n\n"),
    "</parent-conversation-head>",
    midSummary ? `<parent-conversation-omitted-index>\n${midSummary}\n</parent-conversation-omitted-index>` : "",
    "<parent-conversation-tail>",
    tailRecords.map((r) => r.text).join("\n\n"),
    "</parent-conversation-tail>",
  ].filter(Boolean);

  return {
    systemPrompt: `${header}\n\n${sections.join("\n\n")}`,
    includedCount: headRecords.length + tailRecords.length,
    totalCount: curated.length,
    maxSeq,
    lossless: false,
  };
}

export function searchParentHistoryEntries(
  entries: readonly TimelineEntryLike[],
  options: { query?: string; fromSeq?: number; toSeq?: number; limit?: number; locale?: ForkLocale },
): string {
  const limit = Math.min(Math.max(options.limit ?? 12, 1), 30);
  const needle = options.query?.trim().toLowerCase() || "";
  const curated: CuratedRecord[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const rec = curateEntry(entries[i], i);
    if (!rec) continue;
    if (typeof options.fromSeq === "number" && rec.seq < options.fromSeq) continue;
    if (typeof options.toSeq === "number" && rec.seq > options.toSeq) continue;
    if (needle && !rec.text.toLowerCase().includes(needle)) continue;
    curated.push(rec);
  }
  if (curated.length === 0) {
    return forkText[options.locale ?? "zh-CN"].noHistory;
  }
  const picked = curated.slice(-limit);
  return picked.map((r) => truncateChars(r.text, 2_400)).join("\n\n---\n\n");
}

export function formatParentUpdatesSince(
  entries: readonly TimelineEntryLike[],
  sinceSeq: number,
  limit = 16,
  locale: ForkLocale = "zh-CN",
): string {
  const text = forkText[locale];
  const newer: CuratedRecord[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const rec = curateEntry(entries[i], i);
    if (rec && rec.seq > sinceSeq) newer.push(rec);
  }
  if (newer.length === 0) {
    return text.noUpdates(sinceSeq);
  }
  const latestSeq = newer[newer.length - 1].seq;
  const body = newer
    .slice(-limit)
    .map((r) => truncateChars(r.text, 2_000))
    .join("\n\n---\n\n");
  return `${text.updates(newer.length, latestSeq)}\n\n${body}`;
}
