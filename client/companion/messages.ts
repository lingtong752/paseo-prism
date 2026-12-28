import { defineAttachmentSource } from "@getpaseo/plugin";
import { defineTranslations, type useTranslation } from "@getpaseo/plugin/client";
import { citeSearchRpc, citeSourceId } from "../../shared/contracts.ts";
import { companionIcons } from "../icons.ts";

export const companionMessages = defineTranslations({
  resources: {
    en: {
      sideChat: "Side chats",
      newSideChat: "New side chat",
      create: "New",
      creating: "Creating…",
      creatingSideChat: "Creating side chat…",
      browsePill: "View or start a forked side chat",
      createPill: "Start and open a forked side chat",
      parentUnavailable: "The main conversation is unavailable. Couldn't start a side chat.",
      createFailed: "Couldn't start a side chat.",
      forkFailed: "Couldn't fork a side chat. Please try again.",
      hostOffline: "Connect to the host to start a side chat.",
      forkedLatest: "Couldn't locate the exact message. Opened a side chat with the selection and latest context.",
      forked: "Opened a side chat with context up to the selected message.",
      reusedEmptySideChat: "Reused the existing empty side chat.",
      archived: "Archived “{{title}}”",
      archivedGuarded: "Confirmed archive ({{status}}): “{{title}}”",
      archiveFailed: "Couldn't archive the side chat.",
      archiveGuardRunning: "This side chat is running. Click archive again within 3.5s to confirm.",
      archiveGuardPermission: "This side chat needs approval. Click archive again within 3.5s to confirm.",
      confirmArchiveAction: "Confirm",
      confirmArchiveSideChat: "Confirm archiving side chat: {{title}}",
      archivedEmpty_one: "Archived {{count}} empty side chat",
      archivedEmpty_other: "Archived {{count}} empty side chats",
      archiveEmptyFailed_one: "Failed to archive {{count}} side chat",
      archiveEmptyFailed_other: "Failed to archive {{count}} side chats",
      archiveEmptySkipped_one: "Skipped {{count}} side chat after rechecking",
      archiveEmptySkipped_other: "Skipped {{count}} side chats after rechecking",
      archiveEmpty_one: "Archive {{count}} empty side chat",
      archiveEmpty_other: "Archive {{count}} empty side chats",
      cleanEmpty: "Clean up ({{count}})",
      total_one: "{{count}} side chat",
      total_other: "{{count}} side chats",
      openSideChat: "Open side chat: {{title}}",
      archiveSideChat: "Archive side chat: {{title}}",
      current: "Current",
      quoteContext: "About “{{snippet}}” · {{time}}",
      noMessages: "No messages yet · {{time}}",
      justNow: "Just now",
      running: "Running",
      permission: "Needs approval",
      error: "Error",
      unread: "New reply",
      closeAndReturn: "Close this side chat, collapse the sidebar, and return to the main conversation",
      returnFailed: "Couldn't return to the main conversation.",
      readFailed: "Couldn't read the side chat.",
      noReply: "The side chat has no assistant reply to bring back yet.",
      noContent: "There's no content to bring back.",
      broughtBack: "Added the reply as a native attachment in the main conversation.",
      broughtBackPending: "Saved the reply as a pending quote in the main conversation.",
      bringBackFailed: "Couldn't bring the reply back to the main conversation.",
      bringBack: "Bring back to main",
      bringBackTitle: "Add the latest side-chat reply to the main draft without sending",
      sideChatReply: "Side-chat reply",
      quote: "Quote",
      annotate: "Annotate",
      quoteToMain: "Quote in main",
      annotateToMain: "Annotate in main",
      askSideChat: "Ask in side chat",
      notePlaceholder: "Type a note and press Enter…",
      addNote: "Add ↵",
      quotedFrom: "Quoted from:",
      hideQuoteContext: "Hide quote context",
      queuedInMain: "Quote attached in the main conversation.",
      queuedNote: "Annotated quote attached.",
      queuedQuote: "Quote attached.",
      queuedPending: "Quote saved. Open the quote and choose “{{action}}” before sending.",
      queuedPendingInMain: "Quote saved in the main conversation. Open the quote there and choose “{{action}}” before sending.",
      composerUnavailable: "Couldn't insert the quotes. They're still pending. Check the draft and try again.",
      pendingQuotes: "Pending quotes ({{count}})",
      pendingEnterHint: "Press Enter to insert the quotes. Review the draft and attachments, then send.",
      pendingInsertHint: "Insert the quotes, check the draft and attachments, then send in Paseo.",
      annotatedQuote: "Annotated quote",
      quoteExcerpt: "Quote",
      removeQuote: "Remove this quote",
      noteLine: "Note: {{note}}",
      note: "Note",
      clearQuotes: "Clear",
      insertQuotes: "Insert into composer",
      quotesPrepared: "Quotes inserted. Check the draft and attachments, then send.",
      noteSuffix: " · Note",
      viewPendingQuote: "View pending quote: {{snippet}}",
      clearAllPending: "Clear all pending quotes",
      removePending: "Remove pending quote",
      collapseQuote: "Collapse quote",
      expandQuote: "Expand full quote",
      collapse: "Collapse",
      expand: "Expand",
      attachmentTitle: "Quotes and annotations",
      attachmentPicker: "Quote a conversation reply",
      attachmentSearch: "Select text in a reply to quote (Paseo + picker awaits workspace context)",
      quickQuoteTitle: "Quote & annotate",
      quickQuoteHint: "Pick a reply section to quote, annotate, or ask in a side chat.",
      quickQuoteLoading: "Loading recent assistant replies…",
      quickQuoteEmpty: "No assistant replies to quote yet.",
      quickQuoteLoadFailed: "Couldn't load recent replies.",
      quickQuoteRetry: "Retry",
      quickQuoteReplyLabel: "Reply #{{index}}",
      quickQuoteFullReply: "Quote full reply",
      quickQuoteBlockHeading: "Heading",
      quickQuoteBlockCode: "Code",
      quickQuoteBlockList: "List",
      quickQuoteBlockParagraph: "Text",
      quickQuoteAdd: "Add",
      quickQuoteCancel: "Cancel",
      quickQuotePillA11y: "Quote or annotate an assistant reply",
    },
    "zh-CN": {
      sideChat: "旁聊",
      newSideChat: "新旁聊",
      create: "新建",
      creating: "创建中…",
      creatingSideChat: "创建旁聊…",
      browsePill: "查看或新建分叉旁聊",
      createPill: "新建并打开分叉旁聊",
      parentUnavailable: "主会话当前不可用，无法创建旁聊。",
      createFailed: "创建旁聊失败。",
      forkFailed: "创建分叉旁聊失败，请稍后重试。",
      hostOffline: "主机未连接，暂无法创建旁聊。",
      forkedLatest: "无法定位原消息，已带上选文和最新上下文打开旁聊。",
      forked: "已按当前消息分叉右侧旁聊（已自动继承上下文）",
      reusedEmptySideChat: "已复用当前空旁聊",
      archived: "已归档「{{title}}」",
      archivedGuarded: "已确认归档（{{status}}）：「{{title}}」",
      archiveFailed: "归档旁聊失败。",
      archiveGuardRunning: "该旁聊正在运行中，3.5 秒内再次点击归档以确认",
      archiveGuardPermission: "该旁聊正在等待审批，3.5 秒内再次点击归档以确认",
      confirmArchiveAction: "确认归档",
      confirmArchiveSideChat: "确认归档旁聊：{{title}}",
      archivedEmpty_one: "已归档 {{count}} 条空旁聊",
      archivedEmpty_other: "已归档 {{count}} 条空旁聊",
      archiveEmptyFailed_one: "{{count}} 条旁聊归档失败",
      archiveEmptyFailed_other: "{{count}} 条旁聊归档失败",
      archiveEmptySkipped_one: "复核后跳过 {{count}} 条旁聊",
      archiveEmptySkipped_other: "复核后跳过 {{count}} 条旁聊",
      archiveEmpty_one: "归档 {{count}} 条空旁聊",
      archiveEmpty_other: "归档 {{count}} 条空旁聊",
      cleanEmpty: "清理空旁聊（{{count}}）",
      total_one: "共 {{count}} 条旁聊",
      total_other: "共 {{count}} 条旁聊",
      openSideChat: "打开旁聊：{{title}}",
      archiveSideChat: "归档旁聊：{{title}}",
      current: "当前",
      quoteContext: "针对「{{snippet}}」 · {{time}}",
      noMessages: "尚未发消息 · {{time}}",
      justNow: "刚刚",
      running: "运行中",
      permission: "待审批",
      error: "出错",
      unread: "新回复",
      closeAndReturn: "关闭当前旁聊、收起侧边栏并回到主会话",
      returnFailed: "返回主会话失败。",
      readFailed: "无法读取旁聊记录。",
      noReply: "旁聊还没有可带回的助手回复。",
      noContent: "没有可带回的有效内容。",
      broughtBack: "旁聊最新回复已作为原生附件加入主会话",
      broughtBackPending: "旁聊最新回复已暂存为主会话待发送引用",
      bringBackFailed: "带回主会话失败。",
      bringBack: "带回主会话",
      bringBackTitle: "将旁聊最新结论作为引用添加到主会话输入框（不自动发送）",
      sideChatReply: "旁聊结论",
      quote: "引用",
      annotate: "批注",
      quoteToMain: "带回主框",
      annotateToMain: "批注带回",
      askSideChat: "问旁聊",
      notePlaceholder: "输入批注后按回车…",
      addNote: "添加 ↵",
      quotedFrom: "引用自：",
      hideQuoteContext: "隐藏引用提示",
      queuedInMain: "引用已添加到主会话附件。",
      queuedNote: "带批注的引用已添加为附件。",
      queuedQuote: "引用已添加为附件。",
      queuedPending: "引用已暂存。发送前请打开引用，选择「{{action}}」。",
      queuedPendingInMain: "引用已暂存到主会话。发送前请在主会话打开引用，选择「{{action}}」。",
      composerUnavailable: "引用未能插入，仍保留在待发送引用中。请检查草稿后重试。",
      pendingQuotes: "待发送引用（{{count}}）",
      pendingEnterHint: "按 Enter 将引用插入草稿，核对正文和附件后再发送。",
      pendingInsertHint: "插入引用后，请核对草稿和附件，再用原生发送按钮发送。",
      annotatedQuote: "批注引用",
      quoteExcerpt: "引用片段",
      removeQuote: "移除此引用",
      noteLine: "批注：{{note}}",
      note: "批注",
      clearQuotes: "清空",
      insertQuotes: "插入到输入框",
      quotesPrepared: "引用已插入草稿，请核对正文和附件后再发送。",
      noteSuffix: " · 批注",
      viewPendingQuote: "查看待发送引用：{{snippet}}",
      clearAllPending: "清空全部待发送引用",
      removePending: "移除待发送引用",
      collapseQuote: "收起引用内容",
      expandQuote: "展开完整引用",
      collapse: "收起",
      expand: "展开",
      attachmentTitle: "划词引用与批注",
      attachmentPicker: "引用会话回复片段",
      attachmentSearch: "请直接在消息中划词引用（Paseo + 选择器暂未注入工作区上下文）",
      quickQuoteTitle: "快捷引用与批注",
      quickQuoteHint: "点选助手回复片段，一键引用、批注或发往旁聊。",
      quickQuoteLoading: "正在读取近期助手回复…",
      quickQuoteEmpty: "当前还没有可引用的助手回复。",
      quickQuoteLoadFailed: "读取近期助手回复失败。",
      quickQuoteRetry: "重试",
      quickQuoteReplyLabel: "回复 #{{index}}",
      quickQuoteFullReply: "引用整条回复",
      quickQuoteBlockHeading: "标题",
      quickQuoteBlockCode: "代码",
      quickQuoteBlockList: "列表",
      quickQuoteBlockParagraph: "段落",
      quickQuoteAdd: "添加",
      quickQuoteCancel: "取消",
      quickQuotePillA11y: "快捷引用或批注助手回复",
    },
  },
});

export type CompanionTranslate = ReturnType<typeof useTranslation<typeof companionMessages.resources.en>>["t"];

export const citeAttachmentSource = defineAttachmentSource({
  id: citeSourceId,
  title: companionMessages.message("attachmentTitle"),
  icon: companionIcons.quote,
  pickerTitle: companionMessages.message("attachmentPicker"),
  searchPlaceholder: companionMessages.message("attachmentSearch"),
  // This is a host-invoked RPC, not a callback with a composer context.
  // Keep the source registered for programmatic quote attachments.
  search: citeSearchRpc,
});

function formatRelativeTimeFallback(
  value: number,
  unit: "minute" | "hour" | "day" | "month",
  isZh: boolean,
): string {
  const count = Math.max(1, Math.floor(Math.abs(value)));
  if (isZh) {
    if (unit === "minute") return `${count} 分钟前`;
    if (unit === "hour") return `${count} 小时前`;
    if (unit === "day") return count === 1 ? "昨天" : `${count} 天前`;
    return count === 1 ? "上个月" : `${count} 个月前`;
  }
  if (unit === "minute") return count === 1 ? "1 minute ago" : `${count} minutes ago`;
  if (unit === "hour") return count === 1 ? "1 hour ago" : `${count} hours ago`;
  if (unit === "day") return count === 1 ? "yesterday" : `${count} days ago`;
  return count === 1 ? "last month" : `${count} months ago`;
}

export function formatRelativeTime(
  input: string | number | Date | null | undefined,
  locale: string,
  t: CompanionTranslate,
  nowMs = Date.now(),
): string {
  const timestamp = input == null ? NaN : new Date(input).getTime();
  const seconds = Math.floor(Math.max(0, nowMs - timestamp) / 1000);
  if (!Number.isFinite(seconds) || seconds < 45) return t("justNow");
  const isZh = /^zh(?:-|$)/i.test(locale);
  let formatter: Intl.RelativeTimeFormat | null = null;
  const RelativeTimeFormatCtor =
    typeof Intl !== "undefined" ? Intl.RelativeTimeFormat : undefined;
  if (typeof RelativeTimeFormatCtor === "function") {
    try {
      formatter = new RelativeTimeFormatCtor(isZh ? "zh-CN" : "en", { numeric: "auto" });
    } catch {
      formatter = null;
    }
  }
  const formatUnit = (count: number, unit: "minute" | "hour" | "day" | "month") => {
    if (formatter) {
      try {
        return formatter.format(-count, unit);
      } catch {
        // Fall through to deterministic bilingual fallback.
      }
    }
    return formatRelativeTimeFallback(count, unit, isZh);
  };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return formatUnit(Math.max(1, minutes), "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return formatUnit(hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 30) return formatUnit(days, "day");
  return formatUnit(Math.max(1, Math.floor(days / 30)), "month");
}
