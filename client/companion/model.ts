import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  asideHasMessagesKey,
  asideTitleKey,
  deriveAdaptiveAsideTitle,
  isGenericAsideTitle,
} from "../../shared/aside-title.ts";

import {
  forkQuoteKey,
  forkSeqKey,
  legacySideChatSourceKey as legacySourceKey,
  reviewSourceKey,
  sideChatSourceKey as sourceKey,
} from "../../shared/contracts.ts";

export {
  asideHasMessagesKey,
  asideTitleKey,
  deriveAdaptiveAsideTitle,
  isGenericAsideTitle,
  forkQuoteKey,
  forkSeqKey,
  legacySourceKey,
  reviewSourceKey,
  sourceKey,
};

export type WorkerLike = {
  status: "initializing" | "running" | "idle" | "error" | "closed";
  attentionReason: "permission" | "error" | "finished" | null;
  requiresAttention: boolean;
  backgroundWork: { count: number };
};

export type RelatedAgentLike = WorkerLike & {
  parentAgent: { hostId: string; id: string } | null;
  background: boolean;
  metadata: Readonly<Record<string, unknown>>;
  archivedAt?: string | null;
};

export const progressGroups = [
  { key: "attention", title: "需处理" },
  { key: "active", title: "进行中" },
  { key: "idle", title: "当前空闲" },
] as const;

export function workerState(worker: WorkerLike) {
  if (worker.attentionReason === "permission") {
    return { group: "attention", label: "待审批", color: "statusWarning" } as const;
  }
  if (worker.status === "error" || (worker.requiresAttention && worker.attentionReason === "error")) {
    return { group: "attention", label: "出错", color: "statusDanger" } as const;
  }
  if (worker.status === "initializing" || worker.status === "running") {
    return { group: "active", label: worker.status === "running" ? "运行中" : "启动中", color: "accent" } as const;
  }
  if (worker.backgroundWork.count > 0) {
    return { group: "active", label: "后台任务", color: "accent" } as const;
  }
  if (worker.requiresAttention && worker.attentionReason === "finished") {
    return { group: "attention", label: "待查看", color: "statusSuccess" } as const;
  }
  return { group: "idle", label: "空闲", color: "foregroundMuted" } as const;
}

export function sideChatSource(agent: { metadata: Readonly<Record<string, unknown>> }): string | null {
  const current = agent.metadata[sourceKey];
  if (typeof current === "string" && current.trim()) return current;
  const legacy = agent.metadata[legacySourceKey];
  if (typeof legacy === "string" && legacy.trim()) return legacy;
  return null;
}

/** Legacy filter kept solely to keep historical background reviewer sessions excluded from subagent/board lists. */
export function isReviewAgent(agent: { metadata: Readonly<Record<string, unknown>> }): boolean {
  const marker = agent.metadata[reviewSourceKey];
  return typeof marker === "string" && marker.trim().length > 0;
}

export function isNativeSubagent(agent: {
  parentAgent: { hostId: string; id: string } | null;
  metadata: Readonly<Record<string, unknown>>;
}): boolean {
  if (!agent.parentAgent) return false;
  if (sideChatSource(agent)) return false;
  if (isReviewAgent(agent)) return false;
  return true;
}

export function isMatterLeadAgent(agent: {
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>>;
} | null | undefined): boolean {
  if (!agent) return false;
  const labelRole = agent.labels?.["matter.role"];
  if (typeof labelRole === "string" && labelRole.trim().toLowerCase() === "lead") return true;
  const metaRole = agent.metadata?.["matter.role"];
  if (typeof metaRole === "string" && metaRole.trim().toLowerCase() === "lead") return true;
  return false;
}

export function isMatterWorkerAgent(agent: {
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>> | null;
} | null | undefined): boolean {
  if (!agent) return false;
  const labelRole = agent.labels?.["matter.role"];
  if (typeof labelRole === "string" && labelRole.trim().toLowerCase() === "worker") return true;
  const metaRole = agent.metadata?.["matter.role"];
  if (typeof metaRole === "string" && metaRole.trim().toLowerCase() === "worker") return true;
  return false;
}

export function isCompanionHelperAgent(agent: {
  background?: boolean;
  internal?: boolean;
  metadata?: Readonly<Record<string, unknown>> | null;
} | null | undefined): boolean {
  if (!agent) return false;
  if (agent.background || agent.internal) return true;
  const metadata = agent.metadata ?? {};
  return Boolean(sideChatSource({ metadata }) || isReviewAgent({ metadata }));
}

export function canDispatchFromAgent(agent: {
  background?: boolean;
  internal?: boolean;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>> | null;
} | null | undefined): boolean {
  if (!agent) return false;
  return !isMatterWorkerAgent(agent) && !isCompanionHelperAgent(agent);
}

export function canLaunchSideChat(agent: {
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>>;
  parentAgent?: unknown;
  parentAgentId?: string | null;
  status?: string;
  archivedAt?: string | null;
} | null | undefined): boolean {
  if (!agent || agent.archivedAt || agent.status === "closed") {
    return false;
  }
  const snapshot = { metadata: agent.metadata ?? {} };
  if (sideChatSource(snapshot) || isReviewAgent(snapshot)) return false;
  if (agent.parentAgent || agent.parentAgentId) {
    return isMatterLeadAgent(agent);
  }
  return true;
}

export const SIDE_CHAT_ARCHIVE_CONFIRM_MS = 3500;

export type SideChatArchiveGuardInput =
  | string
  | null
  | undefined
  | {
      readonly liveStatus?: string | null;
      readonly status?: WorkerLike["status"] | string | null;
      readonly attentionReason?: WorkerLike["attentionReason"] | string | null;
      readonly backgroundWork?: { readonly count: number } | null;
    };

export function isSideChatArchiveGuarded(state: SideChatArchiveGuardInput): boolean {
  if (!state) return false;
  if (typeof state === "string") {
    return state === "running" || state === "permission" || state === "initializing";
  }
  if (typeof state.liveStatus === "string") {
    return isSideChatArchiveGuarded(state.liveStatus);
  }
  if (state.attentionReason === "permission") return true;
  if (state.status === "running" || state.status === "initializing") return true;
  if ((state.backgroundWork?.count ?? 0) > 0) return true;
  return false;
}

export interface ReusableSideChatCandidate {
  readonly id: string;
  readonly status?: WorkerLike["status"] | string;
  readonly archivedAt?: string | null;
  readonly parentAgent?: { readonly hostId?: string; readonly id: string } | null;
  readonly parentAgentId?: string | null;
  readonly backgroundWork?: { readonly count: number } | null;
  readonly lastUserMessageAt?: string | null;
  readonly activeTurn?: unknown;
  readonly nextTurnPending?: unknown;
  readonly attentionReason?: WorkerLike["attentionReason"] | null;
  readonly requiresAttention?: boolean;
  readonly updatedAt?: string | number | null;
  readonly lastActivityAt?: string | number | null;
  readonly createdAt?: string | number | null;
  readonly title?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly timelineEmpty?: boolean | null;
}

export interface FindReusableEmptySideChatOptions {
  readonly parentAgentId: string;
  readonly parentLatestSeq?: number | null;
  readonly quote?: string | null;
  readonly initialQuestion?: string | null;
  readonly requireTimelineVerified?: boolean;
}

function parseValidForkSeq(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseTimestampMs(value: string | number | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function extractLatestTimelineSeq(
  entries: readonly { readonly seqEnd?: number; readonly seq?: number; readonly seqStart?: number }[],
  hasOlder = false,
): number | null {
  let latest: number | null = null;
  for (const entry of entries) {
    const seq = entry.seqEnd ?? entry.seq ?? entry.seqStart;
    if (typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0) {
      if (latest === null || seq > latest) latest = seq;
    }
  }
  if (latest !== null) return latest;
  return entries.length === 0 && !hasOlder ? 0 : null;
}

function reusableStatusRank(status: ReusableSideChatCandidate["status"]): number {
  if (status === undefined || status === "idle") return 2;
  if (status === "initializing") return 1;
  if (status === "closed") return 0;
  return -1;
}

export function findReusableEmptySideChat<T extends ReusableSideChatCandidate>(
  candidates: readonly T[],
  options: FindReusableEmptySideChatOptions,
): T | null {
  const parentId = options.parentAgentId?.trim();
  if (!parentId) return null;
  if (typeof options.quote === "string" && options.quote.trim().length > 0) return null;

  let best: { candidate: T; statusRank: number; forkSeq: number; recency: number; index: number } | null = null;

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate?.id || candidate.archivedAt) continue;
    const metadata = candidate.metadata ?? {};
    if (sideChatSource({ metadata }) !== parentId) continue;
    if (candidate.parentAgent?.id && candidate.parentAgent.id !== parentId) continue;
    if (candidate.parentAgentId && candidate.parentAgentId !== parentId) continue;

    const statusRank = reusableStatusRank(candidate.status);
    if (statusRank < 0) continue;
    if (candidate.backgroundWork?.count) continue;
    if (candidate.activeTurn || candidate.nextTurnPending) continue;
    if (candidate.attentionReason === "permission" || candidate.attentionReason === "error") continue;

    if (candidate.lastUserMessageAt) continue;
    if (metadata[asideHasMessagesKey] === true) continue;
    if (candidate.timelineEmpty === false) continue;
    if (options.requireTimelineVerified && candidate.timelineEmpty !== true) continue;

    const rawQuote = metadata[forkQuoteKey];
    if (typeof rawQuote === "string" && rawQuote.trim().length > 0) continue;

    const forkSeq = parseValidForkSeq(metadata[forkSeqKey]);
    const forkRank = forkSeq ?? -1;
    const recency = Math.max(
      parseTimestampMs(candidate.updatedAt),
      parseTimestampMs(candidate.lastActivityAt),
      parseTimestampMs(candidate.createdAt),
    );
    if (
      !best ||
      statusRank > best.statusRank ||
      (statusRank === best.statusRank && forkRank > best.forkSeq) ||
      (statusRank === best.statusRank && forkRank === best.forkSeq && recency > best.recency)
    ) {
      best = { candidate, statusRank, forkSeq: forkRank, recency, index };
    }
  }

  return best?.candidate ?? null;
}

/** The list's cached empty state is only a hint. Check each target just before archiving. */
export async function archiveEmptySideChats(
  paseo: PluginClientContext["paseo"],
  parentId: string,
  ids: readonly string[],
) {
  const archived: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      const ref = paseo.agents.ref(id);
      const snapshot = await ref.refresh();
      if (!snapshot) {
        failed.push(id);
        continue;
      }
      const { agent } = snapshot;
      const metadata = agent.metadata ?? {};
      if (
        sideChatSource({ metadata }) !== parentId ||
        agent.archivedAt || (agent.status !== "idle" && agent.status !== "closed") || agent.backgroundWork?.count ||
        agent.lastUserMessageAt || agent.activeTurn || agent.nextTurnPending || metadata[asideHasMessagesKey]
      ) {
        skipped.push(id);
        continue;
      }
      const page = await ref.timeline.refetch({ direction: "tail", projection: "projected", limit: 1 });
      if (page.error) {
        failed.push(id);
      } else if (page.entries.length || page.hasOlder) {
        skipped.push(id);
      } else {
        await ref.archive();
        archived.push(id);
      }
    } catch {
      failed.push(id);
    }
  }
  return { archived, skipped, failed };
}

export function formatRelativeTimeZh(input: string | number | Date | null | undefined, nowMs = Date.now()): string {
  if (input === null || input === undefined) return "刚刚";
  const ts = input instanceof Date ? input.getTime() : typeof input === "number" ? input : Date.parse(input);
  if (!Number.isFinite(ts)) return "刚刚";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return "昨天";
  if (diffDay < 30) return `${diffDay} 天前`;
  return `${Math.floor(diffDay / 30)} 个月前`;
}

export function asideDisplayTitle(agent: {
  title: string | null;
  metadata?: Readonly<Record<string, unknown>>;
}, fallback = "新旁聊"): string {
  const title = agent.title?.trim();
  if (title && !isGenericAsideTitle(title)) return title;
  const custom = agent.metadata?.[asideTitleKey];
  if (typeof custom === "string" && custom.trim()) return custom.trim();
  return fallback;
}

export function relatedGroup(agent: RelatedAgentLike, hostId: string, parentId: string) {
  if (agent.parentAgent?.hostId !== hostId || agent.parentAgent.id !== parentId) return null;
  if (typeof agent.metadata[reviewSourceKey] === "string" && agent.metadata[reviewSourceKey]) {
    // Keep legacy background reviewer sessions excluded from side chats and subagent progress.
    return null;
  }
  if (sideChatSource(agent) === parentId) {
    // Side chats are created with background: true so they do not pollute native subagent counts.
    if (agent.archivedAt) return null;
    return "aside" as const;
  }
  if (agent.status === "closed") return null;
  if (agent.background) return null;
  return workerState(agent).group;
}

export function normalizeProviderModel(
  provider: string,
  model?: string | null,
  runtimeModel?: string | null,
): string {
  const cleanProvider = provider.trim();
  const cleanModel = model?.trim() || runtimeModel?.trim() || "default";
  return `${cleanProvider}/${cleanModel}`;
}

export function nextAsideTitle(existingTitles: readonly string[]): string {
  let maxNumber = 0;
  for (const title of existingTitles) {
    const match = /^旁聊\s*(\d+)$/.exec(title.trim());
    if (match) {
      const value = Number.parseInt(match[1], 10);
      if (Number.isFinite(value) && value > maxNumber) maxNumber = value;
    }
  }
  return `旁聊 ${Math.max(maxNumber + 1, existingTitles.length + 1)}`;
}

export interface ReplyBlock {
  readonly id: string;
  readonly kind: "code" | "heading" | "list" | "paragraph";
  readonly text: string;
  readonly preview: string;
}

export interface AssistantReplyItem {
  readonly id: string;
  readonly seq: number;
  readonly text: string;
  readonly preview: string;
  readonly blocks: readonly ReplyBlock[];
}

export function truncateCodePoints(text: string, maxChars: number): { text: string; truncated: boolean } {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return { text, truncated: false };
  return { text: chars.slice(0, maxChars).join("") + "…", truncated: true };
}

export function stripMarkdownForPreview(text: string): string {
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

export function formatBlockForDisplay(block: Pick<ReplyBlock, "kind" | "text">): string {
  if (block.kind === "code") {
    const lines = block.text.replace(/\r\n/g, "\n").split("\n");
    if (lines.length >= 2 && /^(`{3,}|~{3,})/.test(lines[0].trim())) {
      lines.shift();
      if (lines.length > 0 && /^(`{3,}|~{3,})\s*$/.test(lines[lines.length - 1].trim())) {
        lines.pop();
      }
    }
    return lines.join("\n").trim() || block.text;
  }

  const normalized = block.text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~)/g, "")
    .replace(/`([^`]+)`/g, "$1");

  if (block.kind === "heading") {
    return normalized.replace(/^#{1,6}\s+/, "").trim();
  }
  return normalized.trim();
}

export function splitReplyIntoBlocks(rawText: string): ReplyBlock[] {
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  const blocks: { kind: ReplyBlock["kind"]; text: string }[] = [];
  let buffer: string[] = [];
  let inFence = false;
  let fenceMarker = "";

  const flushParagraph = () => {
    const joined = buffer.join("\n").trim();
    if (joined) {
      blocks.push({ kind: "paragraph", text: joined });
    }
    buffer = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);

    if (inFence) {
      buffer.push(line);
      if (fenceMatch && fenceMatch[1][0] === fenceMarker[0] && fenceMatch[1].length >= fenceMarker.length) {
        const joined = buffer.join("\n").trim();
        if (joined) blocks.push({ kind: "code", text: joined });
        buffer = [];
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }

    if (fenceMatch) {
      flushParagraph();
      inFence = true;
      fenceMarker = fenceMatch[1];
      buffer.push(line);
      continue;
    }

    if (!trimmed) {
      flushParagraph();
      continue;
    }

    if (/^#{1,6}\s+/.test(trimmed)) {
      flushParagraph();
      blocks.push({ kind: "heading", text: trimmed });
      continue;
    }

    if (/^([-*+]\s+|\d+\.\s+)/.test(trimmed)) {
      flushParagraph();
      blocks.push({ kind: "list", text: trimmed });
      continue;
    }

    buffer.push(line);
  }

  if (buffer.length > 0) {
    const joined = buffer.join("\n").trim();
    if (joined) {
      blocks.push({ kind: inFence ? "code" : "paragraph", text: joined });
    }
  }

  return blocks.map((block, index) => {
    const firstLine = block.text.split("\n").find((line) => line.trim())?.trim() ?? block.text;
    const { text: preview } = truncateCodePoints(stripMarkdownForPreview(firstLine) || firstLine, 72);
    return {
      id: `b-${index}`,
      kind: block.kind,
      text: block.text,
      preview,
    };
  });
}

export function extractAssistantReplies(
  entries: readonly { seq?: number; item: { type: string; text?: string } }[],
): AssistantReplyItem[] {
  const seen = new Set<string>();
  const replies: AssistantReplyItem[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.item.type !== "assistant_message") continue;
    const text = entry.item.text?.trimEnd();
    if (!text) continue;
    const seq = typeof entry.seq === "number" ? entry.seq : index;
    const key = `${seq}:${text.length}:${text.slice(0, 32)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const firstLine = text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? text;
    const cleanFirstLine = stripMarkdownForPreview(firstLine) || firstLine;
    replies.push({
      id: `reply-${seq}-${replies.length}`,
      seq,
      text,
      preview: truncateCodePoints(cleanFirstLine, 64).text,
      blocks: splitReplyIntoBlocks(text),
    });
  }
  return replies;
}

export interface AnnotatedCitation {
  readonly text: string;
  readonly note?: string;
}

export function formatAnnotatedCitations(
  items: readonly AnnotatedCitation[],
  headerLabel: string,
  maxCharsPerBlock = 1200,
): string | null {
  const valid = items
    .map((item) => ({ text: item.text.trimEnd(), note: item.note?.trim() ?? "" }))
    .filter((item) => item.text.length > 0);
  if (valid.length === 0) return null;

  let anyTruncated = false;
  const sections = valid.map((item, index) => {
    const { text, truncated } = truncateCodePoints(item.text, maxCharsPerBlock);
    if (truncated) anyTruncated = true;
    const quoted = text
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n");
    const prefix = valid.length > 1 ? `[#${index + 1}]\n` : "";
    const noteLine = item.note ? `\n批注：${item.note}` : "";
    return `${prefix}${quoted}${noteLine}`;
  });

  const suffix = anyTruncated ? "（部分内容已截断）" : "";
  return `\n\n${headerLabel}${suffix}：\n${sections.join("\n\n")}\n\n`;
}

export function quoteRecentReply(
  entries: readonly { seq?: number; item: { type: string; text?: string } }[],
  label: string,
): string | null {
  const [latest] = extractAssistantReplies(entries);
  if (!latest) return null;
  return formatAnnotatedCitations([{ text: latest.text }], `${label}（最近可见回复）`, 1600);
}

export interface SideChatCloseLayoutSnapshot {
  readonly explorer: { readonly visible: boolean };
  readonly panes: readonly { readonly id: string; readonly kind: "main" | "explorer" }[];
  readonly tabs: readonly {
    readonly id: string;
    readonly paneId: string | null;
    readonly panelId: string;
    readonly params: Readonly<Record<string, string | number | undefined>>;
  }[];
}

export interface SideChatClosePlan {
  readonly tabIdsToClose: readonly string[];
  readonly hideExplorer: boolean;
  readonly parentTabId: string | null;
  readonly parentTabInExplorerId: string | null;
  readonly parentTabIsSheet: boolean;
}

export function planSideChatCloseAndReturn(
  snapshot: SideChatCloseLayoutSnapshot,
  sideChatAgentId: string,
  parentAgentId: string,
): SideChatClosePlan {
  const explorerPaneIds = new Set(
    snapshot.panes.filter((pane) => pane.kind === "explorer").map((pane) => pane.id),
  );
  const mainPaneIds = new Set(
    snapshot.panes.filter((pane) => pane.kind === "main").map((pane) => pane.id),
  );
  const isInExplorerPane = (paneId: string | null): boolean =>
    paneId !== null && (explorerPaneIds.has(paneId) || (mainPaneIds.size > 0 && !mainPaneIds.has(paneId)));
  const sideChatTabs = snapshot.tabs.filter(
    (tab) => tab.panelId === "paseo/agent" && tab.params.agentId === sideChatAgentId,
  );
  const tabIdsToClose = sideChatTabs.map((tab) => tab.id);
  const hideExplorer =
    snapshot.explorer.visible &&
    (sideChatTabs.length === 0 ||
      sideChatTabs.some((tab) => tab.paneId === null || isInExplorerPane(tab.paneId)));
  const parentTabs = snapshot.tabs.filter(
    (tab) => tab.panelId === "paseo/agent" && tab.params.agentId === parentAgentId,
  );
  const parentInMain = parentTabs.find(
    (tab) => tab.paneId !== null && !isInExplorerPane(tab.paneId),
  );
  const parentInSheet = parentInMain
    ? undefined
    : parentTabs.find((tab) => tab.paneId === null);
  const parentInExplorer =
    parentInMain || parentInSheet
      ? undefined
      : parentTabs.find((tab) => isInExplorerPane(tab.paneId));

  if (parentInMain) {
    return {
      tabIdsToClose,
      hideExplorer,
      parentTabId: parentInMain.id,
      parentTabInExplorerId: null,
      parentTabIsSheet: false,
    };
  }
  if (parentInSheet) {
    return {
      tabIdsToClose,
      hideExplorer,
      parentTabId: parentInSheet.id,
      parentTabInExplorerId: null,
      parentTabIsSheet: true,
    };
  }

  return {
    tabIdsToClose,
    hideExplorer,
    parentTabId: null,
    parentTabInExplorerId: parentInExplorer?.id ?? null,
    parentTabIsSheet: false,
  };
}
