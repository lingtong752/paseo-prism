import { getWebDocument, type WebDomDocumentLike, type WebDomElementLike } from "./env.ts";

export const HOST_SELECTORS = {
  subagentHeader: '[data-testid="subagents-track-header"]',
  subagentSeg0: '[data-testid="subagents-track-header-segment-0"]',
  subagentSegAll: '[data-testid^="subagents-track-header-segment-"]',
  parentAgentPill: '[data-testid="composer-parent-agent-pill"]',
  assistantMessage: '[data-testid="assistant-message"]',
  agentChatScroll: '[data-testid="agent-chat-scroll"]',
  recognizedMarkdownLink: 'a[data-paseo-markdown-recognized-link="true"]',
  messageRow: "[data-message-id], [data-seq]",
  composerTrackScroll: '[data-testid="composer-track-scroll"]',
  chatRailLane: '[data-chat-rail-lane="true"]',
  messageInputRoot: '[data-testid="message-input-root"]',
  composerInputTextarea: "textarea",
  composerInputAttr: "data-composer-input",
  selectionAnchorPrefix: '[id^="paseo-companion-sel-anchor-"]',
  pluginComposerPillButton: '[data-testid^="plugin-composer-pill-"], [role="button"], button',
  buttonRoleOrTag: '[role="button"], button',
  modalDialog: '[role="dialog"]',
  visualModalBody: '[data-testid="paseo-visual-modal-body"]',
  visualModalFrame: '[data-testid="paseo-visual-modal-frame"]',
} as const;

export interface ComposerDockProbeResult {
  readonly dock: WebDomElementLike;
  readonly content: WebDomElementLike;
  readonly slot: WebDomElementLike;
  readonly chatScroll: WebDomElementLike;
  readonly marker: WebDomElementLike;
  readonly root: WebDomElementLike;
  readonly textarea: WebDomElementLike;
}

function safeQueryAll(
  container: { querySelectorAll?(selector: string): Iterable<WebDomElementLike> } | null | undefined,
  selector: string,
): WebDomElementLike[] {
  if (!container || typeof container.querySelectorAll !== "function") return [];
  try {
    const list = container.querySelectorAll(selector);
    return list ? Array.from(list) : [];
  } catch {
    return [];
  }
}

const warnedComposerDriftReasons = new Set<string>();

function warnComposerDockDriftOnce(reason: string): void {
  if (warnedComposerDriftReasons.has(reason)) return;
  warnedComposerDriftReasons.add(reason);
  console.warn(`[paseo-prism/host-compat] Composer DOM structure drift detected (${reason}); quote interception degraded safely.`);
}

export function resetComposerDockDriftWarningForTests(): void {
  warnedComposerDriftReasons.clear();
}

export function probeComposerDock(
  anchorId: string,
  options?: {
    markerPrefix?: string;
    doc?: WebDomDocumentLike | null;
    scope?: unknown;
  },
): ComposerDockProbeResult | null {
  const doc = getWebDocument(options?.doc, options?.scope);
  if (!doc || typeof doc.getElementById !== "function") return null;
  const anchor = doc.getElementById(anchorId);
  if (!anchor) return null;
  const track = anchor?.closest?.(HOST_SELECTORS.composerTrackScroll) ?? null;
  const rail = track?.closest?.(HOST_SELECTORS.chatRailLane) ?? null;
  const content = rail?.parentElement?.parentElement?.parentElement ?? null;
  const dock = content?.parentElement ?? null;
  const slot = content?.nextElementSibling ?? null;
  if (!dock || !slot || !content || dock.firstElementChild !== content) {
    warnComposerDockDriftOnce("dock-ancestry");
    return null;
  }
  if (safeQueryAll(dock, HOST_SELECTORS.composerTrackScroll).length !== 1) {
    warnComposerDockDriftOnce("track-count");
    return null;
  }

  const chats = safeQueryAll(dock, HOST_SELECTORS.agentChatScroll);
  const markers = safeQueryAll(dock, HOST_SELECTORS.selectionAnchorPrefix);
  if (
    chats.length !== 1 ||
    !content.contains?.(chats[0]) ||
    markers.length !== 1 ||
    !chats[0].contains?.(markers[0])
  ) {
    warnComposerDockDriftOnce("chat-marker");
    return null;
  }
  if (options?.markerPrefix && !(markers[0].id ?? "").startsWith(options.markerPrefix)) {
    return null;
  }

  const roots = safeQueryAll(dock, HOST_SELECTORS.messageInputRoot);
  const inputs = safeQueryAll(slot, HOST_SELECTORS.composerInputTextarea);
  if (
    roots.length !== 1 ||
    !slot.contains?.(roots[0]) ||
    inputs.length !== 1 ||
    !roots[0].contains?.(inputs[0]) ||
    !inputs[0].hasAttribute?.(HOST_SELECTORS.composerInputAttr)
  ) {
    warnComposerDockDriftOnce("input-root");
    return null;
  }

  return {
    dock,
    content,
    slot,
    chatScroll: chats[0],
    marker: markers[0],
    root: roots[0],
    textarea: inputs[0],
  };
}

export function probeAssistantMessages(
  doc?: WebDomDocumentLike | null,
  scope?: unknown,
): WebDomElementLike[] {
  const resolved = getWebDocument(doc, scope);
  return safeQueryAll(resolved, HOST_SELECTORS.assistantMessage);
}

export function probeNativeSubagentHeader(
  doc?: WebDomDocumentLike | null,
  scope?: unknown,
): WebDomElementLike[] {
  const resolved = getWebDocument(doc, scope);
  return safeQueryAll(resolved, HOST_SELECTORS.subagentHeader);
}

export function probeParentReturnPill(
  anchorId?: string,
  options?: {
    doc?: WebDomDocumentLike | null;
    scope?: unknown;
  },
): WebDomElementLike | null {
  const doc = getWebDocument(options?.doc, options?.scope);
  if (!doc) return null;
  if (anchorId) {
    const anchor = doc.getElementById?.(anchorId) ?? null;
    const trackScroll = anchor?.closest?.(HOST_SELECTORS.composerTrackScroll) ?? null;
    return trackScroll?.querySelector?.(HOST_SELECTORS.parentAgentPill) ?? null;
  }
  return doc.querySelector?.(HOST_SELECTORS.parentAgentPill)
    ?? safeQueryAll(doc, HOST_SELECTORS.parentAgentPill)[0]
    ?? null;
}
