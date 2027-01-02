import { selectCurrentBatchChildIds } from "./model.ts";
import {
  completedSpan,
  computeClockElapsedMs,
  computeTurnElapsedMs,
  formatCompactElapsed,
  resolveTurnClock,
  type TurnClockState,
} from "../../shared/matter-timing.ts";
import type { MatterCard } from "../../shared/matter-contracts";

export { formatCompactElapsed };

type TaskStatus = "pending" | "in_progress" | "completed";
interface TaskItem {
  text: string;
  completed: boolean;
  id?: string;
  status?: TaskStatus;
  activeForm?: string;
}

export interface TimelineEntry {
  timestamp: string;
  item: { type: string; items?: readonly TaskItem[] };
  seqEnd?: number;
  turnId?: string;
  epoch?: string;
}

export interface Subtask {
  key: string;
  text: string;
  status: TaskStatus;
  startedAtMs: number | null;
  completedAtMs: number | null;
}

export interface SubtaskTracker {
  tasks: readonly Subtask[];
  timestamp: number;
  // Last reliable sequence survives unsequenced events.
  seq?: number;
  turnId?: string;
  boundary?: string;
  boundaryAtMs?: number;
}

export function taskElapsedMs(task: Subtask, nowMs: number): number | null {
  const end = task.status === "in_progress" ? nowMs : task.completedAtMs;
  if (task.status === "pending" || task.startedAtMs == null || end == null || end < task.startedAtMs) return null;
  return end - task.startedAtMs;
}

// A todo is a full snapshot. Keep only the current list so removed tasks and reused
// IDs in a new plan cannot inherit a duration from the previous plan.
export function extractSubtaskTimelineState(
  entries: readonly TimelineEntry[],
  prevTracker: SubtaskTracker | null | undefined,
  nowMs: number,
) {
  let tracker: SubtaskTracker = prevTracker ?? { tasks: [], timestamp: -Infinity };
  const snapshots = entries
    .filter(e => e.turnId || e.item.type === "user_message" || e.item.type === "todo")
    .map(e => ({ item: e.item, timestamp: Date.parse(e.timestamp), seq: e.seqEnd, turnId: e.turnId }))
    .sort((a, b) => a.timestamp - b.timestamp);
  // Sort numbered slots independently. Comparing mixed pairs by time and other
  // pairs by sequence in a single comparator would violate transitivity.
  const numbered = snapshots.filter(e => e.seq != null).sort((a, b) => a.seq! - b.seq!);
  let index = 0;
  for (const slot of snapshots) {
    const { item: snapshot, timestamp, seq, turnId } = slot.seq == null ? slot : numbered[index++];
    if (seq != null && tracker.seq != null ? seq <= tracker.seq : timestamp < tracker.timestamp) continue;
    const at = Number.isFinite(timestamp) ? timestamp : null;
    const user = snapshot.type === "user_message";
    const changed = !!turnId && turnId !== tracker.turnId;
    const todo = snapshot.type === "todo" && Array.isArray(snapshot.items);
    if (!user && !changed && !todo) continue;
    if (user || changed) {
      tracker = {
        tasks: [], timestamp: at ?? tracker.timestamp, seq: seq ?? tracker.seq,
        turnId, boundary: turnId || JSON.stringify([seq, at]), boundaryAtMs: at ?? undefined,
      };
    }
    if (!todo) continue;
    const items = snapshot.items!;
    const previous = new Map(tracker.tasks.map(task => [task.key, task]));
    const next = new Map<string, Subtask>();
    for (const item of items) {
      const key = item.id ? "id:" + item.id : "text:" + item.text;
      const status = item.completed ? "completed" : item.status ?? "pending";
      const old = previous.get(key);
      const restarted = old?.status === "completed" && status !== "completed";
      const entered = status === "in_progress" && old?.status !== "in_progress";
      const firstStart = restarted ? null : old?.startedAtMs;
      next.set(key, {
        key, status,
        text: status === "in_progress" ? item.activeForm?.trim() || item.text : item.text,
        startedAtMs: firstStart ?? (entered ? at : null),
        completedAtMs: status === "completed" ? (old?.status === "completed" ? old.completedAtMs : at) : null,
      });
    }
    tracker = { ...tracker, tasks: [...next.values()], timestamp: at ?? tracker.timestamp, seq: seq ?? tracker.seq };
  }
  const tasks = tracker.tasks.map(task => ({ ...task, elapsedMs: taskElapsedMs(task, nowMs) }));
  const doneCount = tasks.filter(task => task.status === "completed").length;
  return { tasks, tracker, doneCount, hasUnfinished: doneCount < tasks.length };
}

export function computeDefaultSubtasksExpanded(todoCount: number, subCount: number) {
  return todoCount > 0 && (!subCount || (todoCount <= 3 && todoCount + subCount <= 5));
}

export type AgentTone = "running" | "permission" | "error" | "stopped" | "done";
type TurnDetails = Pick<MatterCard, "turnId" | "turnBatchId" | "turnStartedAt" | "turnEndedAt" | "turnOutcome">;

export type AgentClock = TurnClockState;

export function isLiveTone(tone: AgentTone) {
  return tone === "running" || tone === "permission";
}

// Owned by the session, outside collapsible rows and permission-specific UI.
// A live snapshot can precede the board push. Never start it on a previous end.
export function agentClock(
  tone: AgentTone, details: TurnDetails | undefined, previous: AgentClock | undefined, now: number,
): AgentClock {
  return resolveTurnClock(isLiveTone(tone), details, previous, now);
}

export function rowElapsedMs(row: AgentClock & { tone: AgentTone }, now: number) {
  return computeClockElapsedMs(row, isLiveTone(row.tone), now);
}

export function executionTotals(tasks: readonly Subtask[], rows: readonly BatchAgent[], now: number) {
  const taskRanges = tasks.map(task => ({
    start: task.startedAtMs, end: task.status === "completed" ? task.completedAtMs : null,
  }));
  const agentRanges = rows.map(row => ({
    start: row.turnStartedAtMs ?? null, end: row.tone === "done" ? row.turnEndedAtMs ?? null : null,
  }));
  return {
    tasks: completedSpan(taskRanges, now),
    agents: completedSpan(agentRanges, now),
    combined: tasks.length && rows.length ? completedSpan([...taskRanges, ...agentRanges], now) : null,
  };
}

// Background work can outlive the foreground turn. Keep the row live for
// session tracking without presenting a foreground timer or stop action.
export function backgroundOnlyRow(tone: AgentTone, foreground: boolean, effectiveTone: AgentTone) {
  return tone === "running" && !foreground && effectiveTone === "running";
}

export interface BatchAgent extends AgentClock {
  backgroundOnly?: boolean;
  workspaceId?: string;
  id: string;
  parentId: string;
  title: string;
  tone: AgentTone;
  createdAtMs: number;
  archived?: boolean;
  provider?: string | null;
  model?: string | null;
  modeId?: string | null;
  error?: string | null;
  matterId?: string | null;
  matterTitle?: string | null;
  matterOpen?: boolean;
}

export interface SummarizeBatchPurposeOptions {
  locale?: string | null;
}

type SummaryLang = "zh" | "en";

const CJK_PATTERN = /[\u3400-\u9fff]/;
const ASCII_WORD_EDGE_END = /[A-Za-z0-9]$/;
const ASCII_WORD_EDGE_START = /^[A-Za-z0-9]/;
const LEADING_BRACKET_TAG = /^(?:\[[^\]]{1,20}\]|【[^】]{1,20}】)\s*[:：\-—·|]?\s*/;
const LEADING_NUMBER_TAG = /^(?:#\d+|\(\d+\)|\d+[.)、])\s*/;
const LEADING_STAGE_TAG =
  /^(?:(?:P|M|W|T|L)\d+(?:[-_.]?[A-Za-z0-9]+)?|(?:phase|step|task|wave)\s*\d+)(?:\s*[:：\-—/|]\s*|\s+)/i;
const ZH_TAIL_FILLER =
  /(?:落地实现|落地完成|落地改造|方案落地|代码落地|支持工作|相关工作|相关任务|相关处理|落地|处理|工作|任务|事宜|事项)$/;
const EN_TAIL_FILLER = /\s+(?:tasks?|work|handling|impl|implementation)$/i;
const ZH_MODULE_SUFFIX = /(?:模块|系统|服务|引擎|面板|看板|插件|组件|接口|页面|工作台|队列|中心|平台|工具|脚本|文档|测试|配置)$/;
const STOP_PREFIX_WORDS = new Set([
  "the", "a", "an", "for", "in", "on", "of", "to", "with", "about", "and", "or",
  "关于", "针对", "对于", "进行", "开展", "执行", "完成", "开始",
]);

interface VerbGroup {
  canonical: string;
  words: readonly string[];
}

const ZH_VERB_GROUPS: readonly VerbGroup[] = [
  { canonical: "修复", words: ["排查并修复", "修复", "修补", "修正", "解决", "止血"] },
  { canonical: "优化", words: ["优化", "改进", "提升", "精简", "重构", "升级", "收紧", "加速"] },
  { canonical: "实现", words: ["实现", "新增", "添加", "增加", "支持", "开发", "搭建", "构建", "接入", "补充", "完善"] },
  { canonical: "移除", words: ["移除", "删除", "清理", "下线", "去掉"] },
  { canonical: "测试", words: ["测试", "验证", "核验", "回归", "自测", "单测"] },
  { canonical: "调研", words: ["调研", "诊断", "排查", "审计", "审查", "分析", "检查", "评估", "梳理", "核对"] },
  { canonical: "更新", words: ["更新", "同步", "迁移", "调整", "改造", "适配"] },
  { canonical: "编写", words: ["编写", "撰写", "整理", "输出", "生成"] },
];

const EN_VERB_GROUPS: readonly VerbGroup[] = [
  { canonical: "Fix", words: ["fix", "fixes", "fixing", "resolve", "patch", "repair"] },
  { canonical: "Optimize", words: ["optimize", "improve", "refactor", "refine", "streamline", "polish", "upgrade", "tune"] },
  { canonical: "Add", words: ["add", "implement", "build", "create", "introduce", "support", "enable", "wire"] },
  { canonical: "Remove", words: ["remove", "delete", "clean", "cleanup", "drop", "prune"] },
  { canonical: "Test", words: ["test", "verify", "validate", "check"] },
  { canonical: "Audit", words: ["audit", "investigate", "diagnose", "analyze", "analyse", "inspect", "review", "research", "explore"] },
  { canonical: "Update", words: ["update", "sync", "migrate", "adjust", "adapt"] },
  { canonical: "Write", words: ["write", "document", "draft", "generate"] },
];

const ZH_VERB_WORDS_DESC = ZH_VERB_GROUPS.flatMap(group => group.words).sort((left, right) => right.length - left.length);
const ALL_VERB_LOWER = new Set<string>([
  ...ZH_VERB_WORDS_DESC,
  ...EN_VERB_GROUPS.flatMap(group => group.words),
]);

function normalizeSpace(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function resolveSummaryLang(locale: string | null | undefined, samples: readonly string[]): SummaryLang {
  const normalized = locale?.trim();
  if (normalized) return /^zh\b/i.test(normalized) ? "zh" : "en";
  return samples.some(sample => CJK_PATTERN.test(sample)) ? "zh" : "en";
}

function charUnits(char: string): number {
  return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(char)
    ? 2
    : 1;
}

function visualUnits(text: string): number {
  let units = 0;
  for (const char of text) units += charUnits(char);
  return units;
}

function hasSubstantiveContent(text: string): boolean {
  const cleaned = normalizeSpace(text).replace(/^[\s:：\-—·/|]+|[\s:：\-—·/|]+$/g, "");
  if (!cleaned) return false;
  return CJK_PATTERN.test(cleaned) ? cleaned.length >= 1 : cleaned.length >= 2;
}

function stripLeadingTags(text: string): string {
  let current = normalizeSpace(text);
  for (let pass = 0; pass < 3; pass++) {
    let next = current;
    for (const pattern of [LEADING_BRACKET_TAG, LEADING_NUMBER_TAG, LEADING_STAGE_TAG]) {
      const candidate = next.replace(pattern, "").trim();
      if (candidate !== next && hasSubstantiveContent(candidate)) {
        next = candidate;
        break;
      }
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

function compressClause(text: string): string {
  let current = normalizeSpace(text);
  if (!current || (current.length <= 4 && !CJK_PATTERN.test(current))) return current;
  if (CJK_PATTERN.test(current)) {
    if (current.length >= 6) {
      current = current.replace(/源码(诊断|排查|分析|审计|检查)$/, "$1");
    }
    if (current.length >= 7) {
      current = current.replace(/问题(排查|诊断|修复)$/, "$1");
    }
    const stripped = current.replace(ZH_TAIL_FILLER, "").trim();
    if (stripped !== current && visualUnits(stripped) >= 4) {
      current = stripped;
    }
    return current;
  }
  const stripped = current.replace(EN_TAIL_FILLER, "").trim();
  if (stripped !== current && (stripped.includes(" ") || stripped.length >= 8)) {
    current = stripped;
  }
  return current;
}

function dedupePreserveOrder(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of items) {
    const normalized = normalizeSpace(item);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(normalized);
  }
  return unique;
}

interface TokenSpan {
  value: string;
  end: number;
}

function tokenizeWithSpans(text: string): TokenSpan[] {
  const spans: TokenSpan[] = [];
  const regex = /[^\s:：\-—/|]+/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    spans.push({ value: match[0], end: match.index + match[0].length });
  }
  return spans;
}

function longestCommonCharPrefix(items: readonly string[]): string {
  if (items.length < 2) return "";
  let prefix = items[0];
  for (let index = 1; index < items.length; index++) {
    const current = items[index];
    let cursor = 0;
    const limit = Math.min(prefix.length, current.length);
    while (cursor < limit && prefix[cursor] === current[cursor]) cursor++;
    prefix = prefix.slice(0, cursor);
    if (!prefix) return "";
  }
  return prefix;
}

function isActionVerbText(text: string): boolean {
  const normalized = normalizeSpace(text).toLowerCase();
  if (!normalized) return false;
  if (ALL_VERB_LOWER.has(normalized)) return true;
  return ZH_VERB_WORDS_DESC.some(word => normalized.startsWith(word));
}

function trimTrailingZhVerb(prefix: string): string {
  for (const word of ZH_VERB_WORDS_DESC) {
    if (prefix.endsWith(word) && prefix.length - word.length >= 2) {
      return prefix.slice(0, prefix.length - word.length).trim();
    }
  }
  return prefix;
}

function stripRemainderSeparator(text: string): string {
  return normalizeSpace(text.replace(/^[\s:：\-—/|]+/, ""));
}

function extractSharedSubject(items: readonly string[]): { subject: string | null; rest: string[] } {
  if (items.length < 2) return { subject: null, rest: [...items] };
  const tokenized = items.map(tokenizeWithSpans);
  const minTokens = Math.min(...tokenized.map(tokens => tokens.length));
  let sharedCount = 0;
  while (sharedCount < minTokens) {
    const candidate = tokenized[0][sharedCount].value.toLowerCase();
    if (tokenized.every(tokens => tokens[sharedCount].value.toLowerCase() === candidate)) {
      sharedCount++;
    } else {
      break;
    }
  }
  while (sharedCount > 0) {
    const lastToken = tokenized[0][sharedCount - 1].value.toLowerCase();
    if (ALL_VERB_LOWER.has(lastToken) || STOP_PREFIX_WORDS.has(lastToken)) {
      sharedCount--;
    } else {
      break;
    }
  }
  if (sharedCount > 0) {
    const subject = tokenized[0].slice(0, sharedCount).map(token => token.value).join(" ");
    const remainders = items.map((item, index) => stripRemainderSeparator(item.slice(tokenized[index][sharedCount - 1].end)));
    const validSubject = subject.length >= 2 && !STOP_PREFIX_WORDS.has(subject.toLowerCase()) && !isActionVerbText(subject);
    if (validSubject && remainders.every(hasSubstantiveContent)) {
      return { subject, rest: remainders };
    }
  }

  const rawCommon = longestCommonCharPrefix(items).replace(/[\s:：\-—/|]+$/, "");
  const commonChars = trimTrailingZhVerb(rawCommon);
  if (commonChars.length >= 2 && !STOP_PREFIX_WORDS.has(commonChars.toLowerCase()) && !isActionVerbText(commonChars)) {
    const asciiBeforeCjk =
      /^[A-Za-z][A-Za-z0-9_-]{1,}$/.test(commonChars) &&
      items.every(item => CJK_PATTERN.test(item.slice(commonChars.length, commonChars.length + 1)));
    const zhModulePrefix =
      CJK_PATTERN.test(commonChars) &&
      (commonChars.length >= 3 || ZH_MODULE_SUFFIX.test(commonChars));
    if (asciiBeforeCjk || zhModulePrefix) {
      const remainders = items.map(item => stripRemainderSeparator(item.slice(commonChars.length)));
      if (remainders.every(remainder => remainder.length >= 2)) {
        return { subject: commonChars, rest: remainders };
      }
    }
  }

  return { subject: null, rest: [...items] };
}

interface MatchedVerb {
  canonical: string;
  raw: string;
  remainder: string;
  lang: SummaryLang;
}

function matchLeadingVerb(text: string): MatchedVerb | null {
  const normalized = normalizeSpace(text);
  if (!normalized) return null;
  for (const group of ZH_VERB_GROUPS) {
    for (const word of group.words) {
      if (!normalized.startsWith(word)) continue;
      const remainder = normalized.slice(word.length).replace(/^[\s:：]+/, "").trim();
      if (remainder && (CJK_PATTERN.test(remainder) || remainder.length >= 1)) {
        return { canonical: group.canonical, raw: word, remainder, lang: "zh" };
      }
    }
  }
  const englishMatch = normalized.match(/^([A-Za-z]+)\s+(.+)$/);
  if (englishMatch) {
    const [, rawWord, remainderText] = englishMatch;
    const lowerWord = rawWord.toLowerCase();
    const remainder = remainderText.trim();
    if (remainder) {
      for (const group of EN_VERB_GROUPS) {
        if (group.words.includes(lowerWord)) {
          return { canonical: group.canonical, raw: rawWord, remainder, lang: "en" };
        }
      }
    }
  }
  return null;
}

function extractSharedVerb(items: readonly string[]): { verb: string | null; verbLang: SummaryLang | null; rest: string[] } {
  if (items.length < 2) return { verb: null, verbLang: null, rest: [...items] };
  const matches = items.map(matchLeadingVerb);
  if (matches.some(match => match == null)) return { verb: null, verbLang: null, rest: [...items] };
  const resolved = matches as MatchedVerb[];
  const first = resolved[0];
  if (!resolved.every(match => match.lang === first.lang && match.canonical === first.canonical)) {
    return { verb: null, verbLang: null, rest: [...items] };
  }
  const sameRaw = resolved.every(match => match.raw.toLowerCase() === first.raw.toLowerCase());
  return {
    verb: sameRaw ? first.raw : first.canonical,
    verbLang: first.lang,
    rest: resolved.map(match => match.remainder),
  };
}

function joinTwoItems(first: string, second: string, preferZh: boolean): string {
  if (preferZh) {
    if (/[与和及、]/.test(first) || /[与和及、]/.test(second)) return `${first}、${second}`;
    if (ASCII_WORD_EDGE_END.test(first) || ASCII_WORD_EDGE_START.test(second)) return `${first} 与 ${second}`;
    return `${first}与${second}`;
  }
  return `${first} & ${second}`;
}

function attachVerb(verb: string, verbLang: SummaryLang, body: string): string {
  if (verbLang === "en") return `${verb} ${body}`;
  return ASCII_WORD_EDGE_START.test(body) ? `${verb} ${body}` : `${verb}${body}`;
}

function attachSubject(subject: string, body: string, uiLang: SummaryLang): string {
  const useChineseColon = uiLang === "zh" && (CJK_PATTERN.test(subject) || CJK_PATTERN.test(body));
  return useChineseColon ? `${subject}：${body}` : `${subject}: ${body}`;
}

function formatSummaryFromPhrases(rawPhrases: readonly string[], uiLang: SummaryLang): string {
  const initial = dedupePreserveOrder(rawPhrases);
  if (initial.length === 0) return "";
  if (initial.length === 1) {
    return stripLeadingTags(initial[0]);
  }

  const afterLeadingTags = dedupePreserveOrder(initial.map(stripLeadingTags));
  if (afterLeadingTags.length === 1) return afterLeadingTags[0];

  const { subject, rest: afterSubject } = extractSharedSubject(afterLeadingTags);
  const afterInnerTags = dedupePreserveOrder(afterSubject.map(stripLeadingTags));
  const { verb, verbLang, rest: afterVerb } = extractSharedVerb(afterInnerTags);
  const compressed = dedupePreserveOrder(afterVerb.map(compressClause));
  if (compressed.length === 0) return initial[0];

  if (compressed.length === 1) {
    const singleBody = verb && verbLang ? attachVerb(verb, verbLang, compressed[0]) : compressed[0];
    return subject ? attachSubject(subject, singleBody, uiLang) : singleBody;
  }

  if (compressed.length === 2) {
    const [first, second] = compressed;
    const preferZh = uiLang === "zh" && (verbLang === "zh" || CJK_PATTERN.test(first) || CJK_PATTERN.test(second));
    const pair = joinTwoItems(first, second, preferZh);
    const withVerb = verb && verbLang ? attachVerb(verb, verbLang, pair) : pair;
    return subject ? attachSubject(subject, withVerb, uiLang) : withVerb;
  }

  const [first, second] = compressed;
  const preferZh = uiLang === "zh" && (verbLang === "zh" || CJK_PATTERN.test(first) || CJK_PATTERN.test(second));
  const listBody = preferZh ? `${first}、${second}` : `${first}, ${second}`;
  const withVerb = verb && verbLang ? attachVerb(verb, verbLang, listBody) : listBody;
  const prefix = subject ? attachSubject(subject, withVerb, uiLang) : withVerb;
  const suffix = uiLang === "zh"
    ? (ASCII_WORD_EDGE_END.test(prefix) ? ` 等 ${compressed.length} 项` : `等 ${compressed.length} 项`)
    : ` +${compressed.length - 2} more`;
  return `${prefix}${suffix}`;
}

function summarizeBatchTitle(
  agents: readonly Pick<BatchAgent, "title" | "matterId" | "matterTitle">[],
  locale?: string | null,
): string {
  if (agents.length === 0) return "";
  const normalizedTitles = agents.map(agent => normalizeSpace(agent.title));
  const normalizedMatterTitles = agents.map(agent => normalizeSpace(agent.matterTitle));
  const nonEmptyMatterTitles = normalizedMatterTitles.filter(Boolean);
  const uniqueMatterTitles = dedupePreserveOrder(nonEmptyMatterTitles);
  const uiLang = resolveSummaryLang(locale, [...uniqueMatterTitles, ...normalizedTitles]);

  if (
    uniqueMatterTitles.length === 1 &&
    (nonEmptyMatterTitles.length >= 2 ||
      (agents.length === 1 && uniqueMatterTitles[0] !== normalizedTitles[0]))
  ) {
    return uniqueMatterTitles[0];
  }

  if (uniqueMatterTitles.length >= 2) {
    if (nonEmptyMatterTitles.length === agents.length) {
      return formatSummaryFromPhrases(uniqueMatterTitles, uiLang);
    }
    const mergedInputs = agents.map((_, index) => normalizedMatterTitles[index] || normalizedTitles[index]);
    return formatSummaryFromPhrases(mergedInputs, uiLang);
  }

  if (agents.length === 1) {
    const single = normalizedTitles[0];
    if (!single) return "";
    return stripLeadingTags(single);
  }

  return formatSummaryFromPhrases(normalizedTitles, uiLang);
}

export function summarizeSubagentBatchPurpose(
  agents: readonly Pick<BatchAgent, "tone" | "title" | "matterId" | "matterTitle">[],
  options?: SummarizeBatchPurposeOptions,
) {
  const active = agents.filter(agent => agent.tone !== "done" && agent.tone !== "stopped");
  return {
    title: summarizeBatchTitle(agents, options?.locale),
    running: active.filter(agent => agent.tone === "running").length,
    approvals: active.filter(agent => agent.tone === "permission").length,
    errors: active.filter(agent => agent.tone === "error").length,
  };
}

export interface TreeRow extends BatchAgent {
  depth: 1 | 2;
  isLastSibling: boolean;
  hasContinuingL1Trunk: boolean;
  branchTone: AgentTone;
  trunkTone: AgentTone;
  childTone?: AgentTone;
}

// Compute the strongest remaining signal once per sibling list, from the end.
function remainingTones(siblings: readonly BatchAgent[]) {
  const rank = { done: 0, stopped: 0, running: 1, error: 2, permission: 3 };
  const tones: AgentTone[] = [];
  let strongest: AgentTone = "done";
  for (let i = siblings.length - 1; i >= 0; i--) {
    const tone = siblings[i].tone;
    if (rank[tone] > rank[strongest]) strongest = tone;
    tones[i] = strongest;
  }
  return tones;
}

export function agentElapsedMs(
  tone: AgentTone, now: number, sampledStart: string | null, observedAt: number | null,
  completedAt?: string | null, cardStart?: string | null,
): number | null {
  return computeTurnElapsedMs({
    live: isLiveTone(tone),
    done: tone === "done",
    now,
    sampledStart,
    observedAt,
    completedAt,
    cardStart,
  });
}

function normalizedMatterId(agent: Pick<BatchAgent, "matterId">): string | null {
  const value = agent.matterId?.trim();
  return value ? value : null;
}

function isOpenMatterAgent(agent: Pick<BatchAgent, "matterId" | "matterOpen">): boolean {
  return Boolean(normalizedMatterId(agent)) && agent.matterOpen === true;
}

function collectOpenMatterMemberIds(
  roots: readonly BatchAgent[],
  nestedChildren: (parentId: string) => readonly BatchAgent[],
  openMatterIds: ReadonlySet<string>,
  trackedIds: ReadonlySet<string>,
  excludedIds: ReadonlySet<string>,
  isActive: (agent: BatchAgent) => boolean,
): Set<string> {
  const preserved = new Set<string>();
  if (openMatterIds.size === 0) return preserved;
  for (const parent of roots) {
    if (excludedIds.has(parent.id)) continue;
    const parentMatterId = normalizedMatterId(parent);
    const nested = nestedChildren(parent.id);
    const parentMatchesMatter =
      Boolean(parentMatterId) &&
      parent.matterOpen === true &&
      openMatterIds.has(parentMatterId!);
    if (!parentMatchesMatter) continue;
    const parentHasActiveChild = nested.some(isActive);
    const parentIsFinishedWave = !isActive(parent) && !parentHasActiveChild;
    if (parentIsFinishedWave && parent.tone === "stopped" && !trackedIds.has(parent.id)) {
      continue;
    }
    preserved.add(parent.id);
    for (const child of nested) {
      if (excludedIds.has(child.id)) continue;
      const childMatterId = normalizedMatterId(child);
      const childConflicting =
        childMatterId != null &&
        (childMatterId !== parentMatterId || child.matterOpen === false);
      if (childConflicting) continue;
      if (trackedIds.has(child.id) || (parentIsFinishedWave && child.tone === "done")) {
        preserved.add(child.id);
      }
    }
  }
  return preserved;
}

export function buildNestedSubagentBatchTree(
  rootId: string,
  agents: readonly BatchAgent[],
  trackedIds: ReadonlySet<string> = new Set(),
  keepFinished = false,
  previousBatch: ReadonlySet<string> = new Set(),
): TreeRow[] {
  const visible = agents.filter(a => !a.archived);
  const byParent = new Map<string, BatchAgent[]>();
  for (const a of visible) {
    const siblings = byParent.get(a.parentId) ?? [];
    siblings.push(a);
    byParent.set(a.parentId, siblings);
  }
  const children = (id: string) => byParent.get(id) ?? [];
  const nestedChildren = (parentId: string) =>
    parentId === rootId
      ? []
      : children(parentId).filter(child => child.id !== parentId && child.id !== rootId);
  const roots = children(rootId);
  const active = (a: BatchAgent) => isLiveTone(a.tone) || a.tone === "error";
  const dispatch = (a: BatchAgent) => Math.max(a.createdAtMs, a.turnStartedAtMs ?? a.observedAtMs ?? 0);
  // Anchor old, idle parents at their live child's dispatch time. Never let
  // the age of a reused session pull years of unrelated siblings into view.
  const candidates = roots.flatMap(parent => {
    const nested = nestedChildren(parent.id);
    const live = nested.filter(active);
    const anchor = !active(parent) && live.length
      ? Math.min(...live.map(dispatch)) : dispatch(parent);
    return [
      { id: parent.id, isActive: active(parent) || live.length > 0, archived: false,
        createdAtMs: anchor, updatedAtMs: anchor },
      ...nested.map(child => ({
        id: child.id, isActive: active(child), archived: false,
        createdAtMs: dispatch(child), updatedAtMs: dispatch(child),
      })),
    ];
  });
  const treeActiveNodes: BatchAgent[] = [];
  const activeOpenMatterIds = new Set<string>();
  const rootById = new Map<string, BatchAgent>();
  const agentById = new Map<string, BatchAgent>();
  for (const parent of roots) {
    rootById.set(parent.id, parent);
    agentById.set(parent.id, parent);
    const nested = nestedChildren(parent.id);
    const activeChildren = nested.filter(active);
    if (active(parent)) treeActiveNodes.push(parent);
    for (const child of nested) {
      agentById.set(child.id, child);
      if (active(child)) treeActiveNodes.push(child);
    }
    const parentMatterId = normalizedMatterId(parent);
    if ((active(parent) || activeChildren.length > 0) && parentMatterId && parent.matterOpen === true) {
      activeOpenMatterIds.add(parentMatterId);
    }
    for (const child of activeChildren) {
      const childMatterId = normalizedMatterId(child);
      if (childMatterId && child.matterOpen === true) {
        activeOpenMatterIds.add(childMatterId);
      }
    }
  }
  const matterPreservedIds = collectOpenMatterMemberIds(
    roots,
    nestedChildren,
    activeOpenMatterIds,
    trackedIds,
    previousBatch,
    active,
  );
  // Carry finished siblings only while a previously tracked agent is still active.
  const continuous = visible.some(a => active(a) && trackedIds.has(a.id));
  const allActiveInOpenMatter =
    treeActiveNodes.length > 0 &&
    activeOpenMatterIds.size > 0 &&
    treeActiveNodes.every(node => {
      const matterId = normalizedMatterId(node);
      if (matterId && node.matterOpen === true && activeOpenMatterIds.has(matterId)) return true;
      if (node.parentId !== rootId) {
        const parent = rootById.get(node.parentId);
        const parentMatterId = parent ? normalizedMatterId(parent) : null;
        return Boolean(parentMatterId && parent?.matterOpen === true && activeOpenMatterIds.has(parentMatterId));
      }
      return false;
    });
  const effectiveTrackedIds = new Set<string>();
  if (continuous) {
    for (const id of trackedIds) effectiveTrackedIds.add(id);
  }
  for (const id of matterPreservedIds) effectiveTrackedIds.add(id);
  const selected = selectCurrentBatchChildIds({
    candidates: candidates.filter(c => {
      if (c.isActive) return true;
      if (previousBatch.has(c.id)) return false;
      if (matterPreservedIds.has(c.id)) return true;
      const agent = agentById.get(c.id);
      if (agent) {
        const matterId = normalizedMatterId(agent);
        const excludedMatter =
          matterId != null &&
          (agent.matterOpen === false ||
            ((agent.matterOpen === true || activeOpenMatterIds.size > 0) &&
              !activeOpenMatterIds.has(matterId)));
        if (excludedMatter && !(continuous && trackedIds.has(c.id))) return false;
        if (!matterId && allActiveInOpenMatter && !(continuous && trackedIds.has(c.id))) return false;
      }
      return continuous || !trackedIds.has(c.id);
    }),
    trackedIds: effectiveTrackedIds,
  });
  const ids = selected.totalCount ? new Set(selected.orderedIds) : keepFinished ? trackedIds : new Set<string>();
  const byTime = (a: BatchAgent, b: BatchAgent) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id);
  const batch = roots.filter(a => ids.has(a.id)).sort(byTime);
  const trunks = remainingTones(batch);
  const rows: TreeRow[] = [];
  batch.forEach((parent, i) => {
    const next = batch[i + 1];
    const nested = nestedChildren(parent.id).filter(a => ids.has(a.id)).sort(byTime);
    const trunkTone = trunks[i + 1] ?? "done";
    const branches = remainingTones(nested);
    rows.push({ ...parent, depth: 1, isLastSibling: !next, hasContinuingL1Trunk: !!next,
      branchTone: parent.tone, trunkTone, childTone: branches[0] });
    nested.forEach((child, j) => rows.push({ ...child, depth: 2,
      isLastSibling: j === nested.length - 1, hasContinuingL1Trunk: !!next,
      branchTone: child.tone, trunkTone, childTone: branches[j + 1] }));
  });
  return rows;
}

// A collapsed tree still exposes every approval as a self-contained row.
export function visibleTreeRows(rows: readonly TreeRow[], expanded: boolean): readonly TreeRow[] {
  if (expanded) return rows;
  const approvals = rows.filter(r => r.tone === "permission");
  return approvals.map((row, i) => ({ ...row, depth: 1, isLastSibling: i === approvals.length - 1,
    hasContinuingL1Trunk: i < approvals.length - 1, trunkTone: "permission", childTone: undefined }));
}

export interface SessionBatch {
  boundary?: string;
  batchKey?: string;
  rows: TreeRow[];
  prior: Set<string>;
}

function isActiveTone(tone: AgentTone) {
  return isLiveTone(tone) || tone === "error";
}

function advanceBatchKey(previousKey: string | undefined, boundary: string | undefined) {
  const match = previousKey?.match(/#(\d+)$/);
  const nextIndex = match ? Number(match[1]) + 1 : 1;
  const base = boundary != null ? `turn:${boundary}` : "batch";
  const candidate = `${base}#${nextIndex}`;
  return candidate === previousKey ? `${base}#${nextIndex + 1}` : candidate;
}

export function sessionBatch(
  rootId: string, agents: readonly BatchAgent[], previous: SessionBatch,
  boundary?: string, boundaryAtMs?: number,
): SessionBatch {
  const old = new Map(previous.rows.map(row => [row.id, row]));
  const visible = agents.filter(agent => !agent.archived);
  const visibleById = new Map(visible.map(agent => [agent.id, agent]));
  const byParent = new Map<string, BatchAgent[]>();
  for (const agent of visible) {
    const list = byParent.get(agent.parentId) ?? [];
    list.push(agent);
    byParent.set(agent.parentId, list);
  }
  const rootChildren = byParent.get(rootId) ?? [];
  const directRootIds = new Set(rootChildren.map(agent => agent.id));
  const inRootTree = (agent: BatchAgent) =>
    agent.parentId === rootId || directRootIds.has(agent.parentId);
  const nestedChildren = (parentId: string) =>
    parentId === rootId ? [] : (byParent.get(parentId) ?? []).filter(child => child.id !== parentId && child.id !== rootId);
  const sameTurn = (agent: BatchAgent, earlier: TreeRow | undefined) =>
    !!earlier && earlier.workspaceId === agent.workspaceId &&
    (!earlier.turnId || !agent.turnId || earlier.turnId === agent.turnId);
  const inWindow = (agent: BatchAgent) =>
    isLiveTone(agent.tone) || boundaryAtMs == null || agent.turnEndedAtMs == null || agent.turnEndedAtMs >= boundaryAtMs;

  const liveContinuous = visible.some(agent => {
    if (!isLiveTone(agent.tone)) return false;
    const earlier = old.get(agent.id);
    const parentRow = old.get(agent.parentId);
    return (sameTurn(agent, earlier) && isLiveTone(earlier!.tone)) ||
      (!!parentRow && isLiveTone(parentRow.tone)) ||
      ((!earlier || sameTurn(agent, earlier)) && !!agent.turnBatchId &&
        previous.rows.some(row => row.parentId === agent.parentId && row.turnBatchId === agent.turnBatchId));
  });
  const activeInWindow = visible.filter(agent => isActiveTone(agent.tone) && inWindow(agent));
  const activeContinuous = activeInWindow.some(agent => {
    const earlier = old.get(agent.id);
    return sameTurn(agent, earlier) && isActiveTone(earlier!.tone);
  });
  const settledFromLive = visible.some(agent => {
    const earlier = old.get(agent.id);
    return sameTurn(agent, earlier) && isLiveTone(earlier!.tone) && !isLiveTone(agent.tone);
  });
  const hasNewActive = activeInWindow.some(agent => !sameTurn(agent, old.get(agent.id)));
  const sameBoundary = previous.boundary === boundary || previous.boundary == null;
  const baseRetain = old.size > 0 && (
    liveContinuous ||
    (sameBoundary
      ? (!activeInWindow.length || activeContinuous)
      : (settledFromLive && !hasNewActive))
  );

  const previousOpenMatterIds = new Set<string>();
  const closedInPreviousMatterIds = new Set<string>();
  for (const row of previous.rows) {
    const matterId = normalizedMatterId(row);
    if (!matterId) continue;
    if (row.matterOpen === false) closedInPreviousMatterIds.add(matterId);
    else previousOpenMatterIds.add(matterId);
  }

  const activeOpenMatterIds = new Set<string>();
  for (const agent of activeInWindow) {
    if (!inRootTree(agent)) continue;
    const matterId = normalizedMatterId(agent);
    if (matterId && agent.matterOpen === true) {
      activeOpenMatterIds.add(matterId);
    } else if (agent.parentId !== rootId) {
      const parent = visibleById.get(agent.parentId);
      const parentMatterId = parent ? normalizedMatterId(parent) : null;
      if (parentMatterId && parent?.matterOpen === true) {
        activeOpenMatterIds.add(parentMatterId);
      }
    }
  }

  let shortBatchLatest: BatchAgent | undefined;
  if (!activeInWindow.length && boundaryAtMs != null) {
    const finishedInWindow = visible.filter(agent =>
      inRootTree(agent) &&
      (Boolean(agent.turnBatchId) || isOpenMatterAgent(agent)) &&
      agent.turnStartedAtMs != null &&
      agent.turnStartedAtMs >= boundaryAtMs &&
      agent.turnEndedAtMs != null &&
      !previous.prior.has(agent.id),
    );
    const candidate = finishedInWindow
      .filter(agent => agent.parentId === rootId)
      .sort((left, right) => right.turnEndedAtMs! - left.turnEndedAtMs!)[0];
    if (
      candidate &&
      !sameTurn(candidate, old.get(candidate.id)) &&
      (!baseRetain || previous.rows.every(row =>
        !isLiveTone(row.tone) && (row.turnEndedAtMs ?? Infinity) < candidate.turnEndedAtMs!))
    ) {
      shortBatchLatest = candidate;
    }
  }
  const shortBatchOpenMatterId =
    shortBatchLatest && shortBatchLatest.matterOpen === true
      ? normalizedMatterId(shortBatchLatest)
      : null;

  const continuingMatterIds = new Set<string>();
  if (old.size > 0) {
    for (const matterId of activeOpenMatterIds) {
      if (previousOpenMatterIds.has(matterId) && !closedInPreviousMatterIds.has(matterId)) {
        continuingMatterIds.add(matterId);
      }
    }
    if (
      shortBatchOpenMatterId &&
      previousOpenMatterIds.has(shortBatchOpenMatterId) &&
      !closedInPreviousMatterIds.has(shortBatchOpenMatterId)
    ) {
      continuingMatterIds.add(shortBatchOpenMatterId);
    }
  }
  const matterContinuous = continuingMatterIds.size > 0;
  const retain = baseRetain || matterContinuous;

  const expandOpenMatterIds = new Set<string>();
  for (const matterId of activeOpenMatterIds) {
    if (!closedInPreviousMatterIds.has(matterId)) expandOpenMatterIds.add(matterId);
  }
  if (!activeInWindow.length && shortBatchOpenMatterId && !closedInPreviousMatterIds.has(shortBatchOpenMatterId)) {
    expandOpenMatterIds.add(shortBatchOpenMatterId);
  }
  const openMatterMemberIds = collectOpenMatterMemberIds(
    rootChildren,
    nestedChildren,
    expandOpenMatterIds,
    new Set(old.keys()),
    new Set(),
    agent => isActiveTone(agent.tone),
  );

  const retainedOldIds = new Set<string>();
  if (baseRetain) {
    for (const id of old.keys()) retainedOldIds.add(id);
  } else if (matterContinuous) {
    for (const row of previous.rows) {
      const rowMatterId = normalizedMatterId(row);
      const parentRow = old.get(row.parentId);
      const parentMatterId = parentRow ? normalizedMatterId(parentRow) : null;
      const rowMatches =
        openMatterMemberIds.has(row.id) ||
        (rowMatterId != null && row.matterOpen !== false && continuingMatterIds.has(rowMatterId)) ||
        (rowMatterId == null && parentMatterId != null && parentRow?.matterOpen !== false && continuingMatterIds.has(parentMatterId));
      if (rowMatches) retainedOldIds.add(row.id);
    }
  }

  const baseCurrent = visible.filter(agent =>
    retainedOldIds.has(agent.id) || openMatterMemberIds.has(agent.id) || inWindow(agent),
  );
  const baseCurrentIds = new Set(baseCurrent.map(agent => agent.id));
  const activeParents = new Set<string>();
  const activeBatches = new Map<string, Set<string>>();
  for (const agent of baseCurrent) {
    if (!isActiveTone(agent.tone)) continue;
    activeParents.add(agent.parentId);
    if (!agent.turnBatchId) continue;
    const ids = activeBatches.get(agent.parentId) ?? new Set<string>();
    ids.add(agent.turnBatchId);
    activeBatches.set(agent.parentId, ids);
  }
  const current = visible.filter(agent =>
    baseCurrentIds.has(agent.id) ||
    activeParents.has(agent.id) ||
    (!!agent.turnBatchId && activeBatches.get(agent.parentId)?.has(agent.turnBatchId)),
  );
  const active = current.filter(agent => isActiveTone(agent.tone));
  const tracked = new Set(retainedOldIds);
  const prior = new Set(previous.prior);
  for (const id of old.keys()) {
    if (!retainedOldIds.has(id)) prior.add(id);
  }
  for (const agent of active) prior.delete(agent.id);
  for (const id of openMatterMemberIds) {
    prior.delete(id);
    tracked.add(id);
  }

  let replacedByShortBatch = false;
  if (!active.length && boundaryAtMs != null) {
    const finished = current.filter(agent =>
      (Boolean(agent.turnBatchId) || isOpenMatterAgent(agent)) &&
      agent.turnStartedAtMs != null &&
      agent.turnStartedAtMs >= boundaryAtMs && agent.turnEndedAtMs != null && !prior.has(agent.id));
    const latest = finished.filter(agent => agent.parentId === rootId)
      .sort((left, right) => right.turnEndedAtMs! - left.turnEndedAtMs!)[0];
    if (latest && !sameTurn(latest, old.get(latest.id)) && (!baseRetain || previous.rows.every(row =>
        !isLiveTone(row.tone) && (row.turnEndedAtMs ?? Infinity) < latest.turnEndedAtMs!))) {
      const latestOpenMatterId = latest.matterOpen === true ? normalizedMatterId(latest) : null;
      const shortBatchContinuesPrevious = Boolean(
        latestOpenMatterId && continuingMatterIds.has(latestOpenMatterId),
      );
      if (!shortBatchContinuesPrevious) {
        replacedByShortBatch = previous.rows.length > 0;
        if (replacedByShortBatch) {
          for (const id of old.keys()) prior.add(id);
        }
        tracked.clear();
        for (const id of openMatterMemberIds) tracked.add(id);
      }
      for (const agent of finished) {
        if (latest.turnBatchId ? agent.turnBatchId === latest.turnBatchId : agent.id === latest.id) {
          tracked.add(agent.id);
        }
      }
      for (const agent of finished) if (tracked.has(agent.parentId)) tracked.add(agent.id);
      for (const id of tracked) prior.delete(id);
    }
  }
  const batches = new Map<string, Set<string>>();
  for (const agent of active) {
    if (!agent.turnBatchId) continue;
    const ids = batches.get(agent.parentId) ?? new Set<string>();
    ids.add(agent.turnBatchId);
    batches.set(agent.parentId, ids);
  }
  for (const agent of current) {
    const ids = batches.get(agent.parentId);
    if (!ids || !agent.turnBatchId) continue;
    if (ids.has(agent.turnBatchId)) {
      prior.delete(agent.id);
      tracked.add(agent.id);
    } else if (!tracked.has(agent.id)) prior.add(agent.id);
  }
  const rows = buildNestedSubagentBatchTree(rootId, current, tracked, true, prior);
  const preserved = retain && !replacedByShortBatch;
  const batchKey = !rows.length
    ? (boundary != null ? `turn:${boundary}` : previous.batchKey ?? "turn:")
    : preserved
      ? (previous.batchKey ?? (boundary != null ? `turn:${boundary}` : "batch:0"))
      : previous.rows.length > 0
        ? advanceBatchKey(previous.batchKey, boundary)
        : sameBoundary
          ? (previous.batchKey ?? (boundary != null ? `turn:${boundary}` : "batch:0"))
          : (boundary != null ? `turn:${boundary}` : advanceBatchKey(previous.batchKey, boundary));
  return { boundary, batchKey, prior, rows };
}

export function canApproveInline(
  requests: readonly { id: string; kind: string }[],
  expectedId?: string | null,
): boolean {
  const request = requests[0];
  return typeof expectedId === "string" && expectedId.trim().length > 0 &&
    requests.length === 1 && request?.kind === "tool" && request.id === expectedId;
}

type PermissionSample = {
  id: string; kind: string; description?: string | null; title?: string | null; name?: string | null;
  input?: unknown; detail?: unknown; mcp?: unknown; provider?: string; actions?: readonly unknown[];
};
export interface ApprovalBinding {
  requestId: string;
  kind: string;
  detail: string;
  fingerprint: string;
}

// Canonical JSON stays in memory. Keep array order and every argument, never compare a truncated preview.
function canonical(value: unknown, depth = 0): string {
  if (depth > 24) throw new Error("Nested operation");
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(v => canonical(v, depth + 1)).join(",") + "]";
  if (typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error("Invalid operation");
  }
  return "{" + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key], depth + 1)).join(",") + "}";
}

function hasOperationArguments(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOperationArguments);
  if (value && typeof value === "object") return Object.entries(value).some(([key, v]) =>
    !["type", "name", "label", "title", "description", "icon", "output"].includes(key) && hasOperationArguments(v));
  return typeof value === "string" ? !!value.trim() : value != null;
}

export function sampleApproval(requests: readonly PermissionSample[]): ApprovalBinding | null {
  if (requests.length !== 1) return null;
  const { id, kind, description, title, name, input, detail, mcp, provider, actions } = requests[0];
  if (!id.trim() || kind !== "tool" || !name?.trim() || actions?.length) return null;
  try {
    const operation = { input: input ?? null, detail: detail ?? null };
    const fingerprint = canonical([name, title ?? null, description ?? null, operation, mcp ?? null, provider ?? null]);
    // A tool label or generic description alone cannot show what will run.
    if (!hasOperationArguments(operation) || fingerprint.length > 2000) return null;
    const display = [name.trim(), title?.trim(), description?.trim(),
      mcp && canonical(mcp), input && canonical(input), detail && canonical(detail)].filter(Boolean).join(" · ");
    return { requestId: id, kind, fingerprint, detail: display };
  } catch {
    return null;
  }
}

export function boundApproval(sample: ApprovalBinding | null, permissionId?: string | null) {
  if (!sample || sample.kind !== "tool" || !sample.requestId.trim() || !sample.detail.trim() || !sample.fingerprint) return null;
  return permissionId == null || permissionId === sample.requestId ? sample : null;
}

export function matchesApproval(binding: ApprovalBinding, requests: readonly PermissionSample[]) {
  const current = sampleApproval(requests);
  return binding.kind === "tool" && canApproveInline(requests, binding.requestId) &&
    !!current && current.fingerprint === binding.fingerprint && current.detail === binding.detail;
}

export function createPanelLock() {
  let held = false;
  return {
    async run(action: () => Promise<void>) {
      if (held) return false;
      held = true;
      try { await action(); return true; }
      finally { held = false; }
    },
  };
}

interface StopSnapshot {
  id: string;
  workspaceId?: string | null;
  status: string;
  activeTurn?: { turnId: string } | null;
  backgroundWork?: { count: number };
  pendingPermissions?: readonly unknown[];
  nextTurnPending?: boolean;
}
export function foregroundTurn(agent: StopSnapshot | undefined, id: string, workspaceId: string) {
  if (agent?.id !== id || agent.workspaceId !== workspaceId || agent.status !== "running" ||
    agent.pendingPermissions?.length) return null;
  return agent.activeTurn?.turnId?.trim() ? agent.activeTurn.turnId : null;
}

export function confirmedStopped(agent: StopSnapshot | undefined, id: string, workspaceId: string) {
  return agent?.id === id && agent.workspaceId === workspaceId &&
    (agent.status === "idle" || agent.status === "closed") &&
    !agent.activeTurn && !agent.nextTurnPending && !agent.backgroundWork?.count && !agent.pendingPermissions?.length;
}
