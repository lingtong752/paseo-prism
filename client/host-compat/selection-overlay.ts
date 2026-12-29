import { inlineSvgMarkup } from "../icons.ts";
import {
  getWebDocument,
  getWebWindow,
  nearestWebElement,
  type WebDomDocumentLike,
  type WebDomElementLike,
  type WebDomRectLike,
  type WebDomWindowLike,
} from "./env.ts";
import { acquireLease } from "./lease.ts";
import { HOST_SELECTORS } from "./selectors.ts";

export const SELECTION_OVERLAY_ID = "paseo-companion-selection-bar";
export const SELECTION_OVERLAY_SAFE_MARGIN_PX = 12;
const DEFAULT_ESTIMATED_BAR_WIDTH_PX = 290;
const SELECTION_DISPATCHER_LEASE_KEY = "selection-overlay:dispatcher";
const SELECTION_TEST_ID = "paseo-selection-cite-bar";
const EXCLUDED_SELECTOR = `#${SELECTION_OVERLAY_ID}, textarea, input, [contenteditable='true']`;

export interface SelectionOverlayLayoutInput {
  readonly rectTop: number;
  readonly rectLeft: number;
  readonly viewportWidth: number;
  readonly measuredWidth?: number;
  readonly safeMargin?: number;
}

export interface SelectionOverlayLayout {
  readonly safeMargin: number;
  readonly maxWidth: number;
  readonly effectiveWidth: number;
  readonly left: number;
  readonly top: number;
}

export function computeSelectionOverlayLayout(
  input: SelectionOverlayLayoutInput,
): SelectionOverlayLayout {
  const safeMargin = Math.max(0, input.safeMargin ?? SELECTION_OVERLAY_SAFE_MARGIN_PX);
  const viewportWidth =
    Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? input.viewportWidth : 1024;
  const maxWidth = Math.max(0, Math.floor(viewportWidth - safeMargin * 2));
  const measured =
    typeof input.measuredWidth === "number" && Number.isFinite(input.measuredWidth) && input.measuredWidth > 0
      ? input.measuredWidth
      : 0;
  const rawWidth = measured > 0 ? measured : Math.min(DEFAULT_ESTIMATED_BAR_WIDTH_PX, maxWidth);
  const effectiveWidth = Math.min(rawWidth, maxWidth);
  const maxLeft = Math.max(safeMargin, Math.floor(viewportWidth - effectiveWidth - safeMargin));
  const rawLeft = Number.isFinite(input.rectLeft) ? input.rectLeft : safeMargin;
  const left = Math.max(safeMargin, Math.min(Math.round(rawLeft), maxLeft));
  const rawTop = Number.isFinite(input.rectTop) ? input.rectTop - 44 : safeMargin;
  const top = Math.round(Math.max(safeMargin, rawTop));
  return {
    safeMargin,
    maxWidth,
    effectiveWidth: Math.round(effectiveWidth),
    left,
    top,
  };
}

export interface SelectionOverlayThemeColors {
  readonly accent: string;
  readonly accentForeground: string;
  readonly border: string;
  readonly foreground: string;
  readonly surface0: string;
  readonly surface1: string;
}

export interface SelectionOverlayLabels {
  readonly quote: string;
  readonly annotate: string;
  readonly askSideChat: string;
  readonly notePlaceholder: string;
  readonly noteAriaLabel: string;
  readonly addNote: string;
}

export interface SelectionOverlayIcons {
  readonly quote: { readonly svg: string };
  readonly note: { readonly svg: string };
  readonly sideChat: { readonly svg: string };
}

export interface SelectionOverlaySubscriberOptions {
  readonly markerId: string;
  readonly icons: SelectionOverlayIcons;
  readonly canAskSideChat: () => boolean;
  readonly getColors: () => SelectionOverlayThemeColors;
  readonly getLabels: () => SelectionOverlayLabels;
  readonly parseForkSeq: (seqAttr: string | null, messageId: string | null) => number | null;
  readonly onQuote: (quote: string, note: string) => void;
  readonly onAskSideChat: (quote: string, forkSeq: number | null) => void;
  readonly doc?: WebDomDocumentLike | null;
  readonly win?: WebDomWindowLike | null;
  readonly scope?: unknown;
}

export interface SelectionOverlayHandle {
  updateAppearance(): void;
  dismiss(): void;
  dispose(): void;
}

interface ActiveBarState {
  owner: SelectionOverlaySubscriberOptions;
  bar: WebDomElementLike;
  noteMode: boolean;
  refresh: () => void;
}

interface SelectionDispatcher {
  readonly subscribers: Set<SelectionOverlaySubscriberOptions>;
  active: ActiveBarState | null;
  evalTimer: ReturnType<typeof setTimeout> | null;
  clearActiveBar(onlyOwner?: SelectionOverlaySubscriberOptions): void;
  refreshOwner(owner: SelectionOverlaySubscriberOptions): void;
}

function styleButton(
  button: WebDomElementLike,
  primary: boolean,
  colors: SelectionOverlayThemeColors,
): void {
  if (!button.style) return;
  button.style.display = "inline-flex";
  button.style.alignItems = "center";
  button.style.gap = "5px";
  button.style.border = primary ? `1px solid ${colors.accent}` : `1px solid ${colors.border}`;
  button.style.background = primary ? colors.accent : colors.surface1;
  button.style.color = primary ? colors.accentForeground : colors.foreground;
  button.style.borderRadius = "6px";
  button.style.padding = "4px 9px";
  button.style.fontSize = "12px";
  button.style.fontWeight = "500";
  button.style.cursor = "pointer";
  button.style.whiteSpace = "nowrap";
  button.style.lineHeight = "1.2";
  button.style.maxWidth = "100%";
  button.style.minWidth = "0";
  button.style.boxSizing = "border-box";
}

function mountDispatcher(doc: WebDomDocumentLike, win: WebDomWindowLike): SelectionDispatcher & {
  destroy: () => void;
} {
  const subscribers = new Set<SelectionOverlaySubscriberOptions>();
  let active: ActiveBarState | null = null;
  let evalTimer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer(): void {
    if (evalTimer !== null) {
      clearTimeout(evalTimer);
      evalTimer = null;
    }
  }

  function clearActiveBar(onlyOwner?: SelectionOverlaySubscriberOptions): void {
    if (onlyOwner && active && active.owner !== onlyOwner) return;
    clearTimer();
    if (active) {
      active.bar.remove?.();
      active = null;
    }
  }

  function removeStaleBar(): void {
    clearActiveBar();
    const stale = doc.getElementById?.(SELECTION_OVERLAY_ID);
    if (stale) stale.remove?.();
  }

  function renderBar(
    owner: SelectionOverlaySubscriberOptions,
    rect: WebDomRectLike,
    quote: string,
    forkSeq: number | null,
  ): void {
    if (!doc.body || typeof doc.createElement !== "function") return;
    removeStaleBar();

    const bar = doc.createElement("div");
    bar.id = SELECTION_OVERLAY_ID;
    bar.setAttribute?.("data-testid", SELECTION_TEST_ID);
    const updates: Array<() => void> = [];
    const bindUpdate = (fn: () => void) => {
      updates.push(fn);
      fn();
    };

    if (bar.style) {
      bar.style.position = "fixed";
      bar.style.zIndex = "99999";
      bar.style.display = "flex";
      bar.style.flexDirection = "column";
      bar.style.gap = "6px";
      bar.style.padding = "5px";
      bar.style.borderRadius = "9px";
      bar.style.boxShadow = "0 8px 24px rgba(0,0,0,0.18)";
      bar.style.boxSizing = "border-box";
      bar.style.top = `${Math.round(Math.max(SELECTION_OVERLAY_SAFE_MARGIN_PX, rect.top - 44))}px`;
    }
    bindUpdate(() => {
      const colors = owner.getColors();
      if (bar.style) {
        bar.style.border = `1px solid ${colors.border}`;
        bar.style.background = colors.surface0;
      }
    });

    const positionBar = () => {
      const viewportWidth = win.innerWidth ?? 1024;
      const preMaxWidth = Math.max(
        0,
        Math.floor(viewportWidth - SELECTION_OVERLAY_SAFE_MARGIN_PX * 2),
      );
      if (bar.style) {
        bar.style.maxWidth = `${preMaxWidth}px`;
        bar.style.left = `${SELECTION_OVERLAY_SAFE_MARGIN_PX}px`;
      }
      const measured = bar.getBoundingClientRect?.().width ?? 0;
      const layout = computeSelectionOverlayLayout({
        rectTop: rect.top,
        rectLeft: rect.left,
        viewportWidth,
        measuredWidth: measured,
        safeMargin: SELECTION_OVERLAY_SAFE_MARGIN_PX,
      });
      if (bar.style) {
        bar.style.maxWidth = `${layout.maxWidth}px`;
        bar.style.left = `${layout.left}px`;
        bar.style.top = `${layout.top}px`;
      }
    };

    const setButtonIconLabel = (
      button: WebDomElementLike,
      svgIcon: { readonly svg: string },
      pickLabel: (labels: SelectionOverlayLabels) => string,
    ) => {
      const iconWrap = doc.createElement!("span");
      if (iconWrap.style) {
        iconWrap.style.display = "inline-flex";
        iconWrap.style.alignItems = "center";
        iconWrap.style.justifyContent = "center";
        iconWrap.style.flexShrink = "0";
      }
      iconWrap.innerHTML = inlineSvgMarkup(svgIcon, 13);
      const textNode = doc.createElement!("span");
      bindUpdate(() => {
        textNode.textContent = pickLabel(owner.getLabels());
      });
      button.appendChild?.(iconWrap);
      button.appendChild?.(textNode);
    };

    const row = doc.createElement("div");
    if (row.style) {
      row.style.display = "flex";
      row.style.alignItems = "center";
      row.style.gap = "5px";
      row.style.flexWrap = "wrap";
      row.style.maxWidth = "100%";
      row.style.boxSizing = "border-box";
    }

    const citeBtn = doc.createElement("button");
    citeBtn.setAttribute?.("type", "button");
    setButtonIconLabel(citeBtn, owner.icons.quote, (labels) => labels.quote);
    bindUpdate(() => styleButton(citeBtn, true, owner.getColors()));
    citeBtn.addEventListener?.("mousedown", (event) => event.preventDefault?.());
    citeBtn.addEventListener?.("click", () => {
      win.getSelection?.()?.removeAllRanges?.();
      clearActiveBar();
      owner.onQuote(quote, "");
    });

    const noteBtn = doc.createElement("button");
    noteBtn.setAttribute?.("type", "button");
    setButtonIconLabel(noteBtn, owner.icons.note, (labels) => labels.annotate);
    bindUpdate(() => styleButton(noteBtn, false, owner.getColors()));
    noteBtn.addEventListener?.("mousedown", (event) => event.preventDefault?.());
    noteBtn.addEventListener?.("click", () => {
      if (!active || active.bar !== bar || active.noteMode) return;
      active.noteMode = true;

      const noteRow = doc.createElement!("div");
      if (noteRow.style) {
        noteRow.style.display = "flex";
        noteRow.style.alignItems = "center";
        noteRow.style.gap = "5px";
        noteRow.style.flexWrap = "wrap";
        noteRow.style.maxWidth = "100%";
        noteRow.style.boxSizing = "border-box";
      }

      const input = doc.createElement!("input");
      input.setAttribute?.("type", "text");
      bindUpdate(() => {
        const labels = owner.getLabels();
        input.setAttribute?.("placeholder", labels.notePlaceholder);
        input.setAttribute?.("aria-label", labels.noteAriaLabel);
      });
      if (input.style) {
        input.style.flex = "1 1 auto";
        input.style.width = "min(210px, 100%)";
        input.style.minWidth = "0";
        input.style.maxWidth = "100%";
        input.style.boxSizing = "border-box";
        input.style.borderRadius = "6px";
        input.style.padding = "5px 8px";
        input.style.fontSize = "12px";
        input.style.outline = "none";
      }
      bindUpdate(() => {
        const colors = owner.getColors();
        if (input.style) {
          input.style.border = `1px solid ${colors.border}`;
          input.style.background = colors.surface1;
          input.style.color = colors.foreground;
        }
      });

      const confirmBtn = doc.createElement!("button");
      confirmBtn.setAttribute?.("type", "button");
      bindUpdate(() => {
        confirmBtn.textContent = owner.getLabels().addNote;
      });
      bindUpdate(() => styleButton(confirmBtn, true, owner.getColors()));

      const submitNote = () => {
        const note = (input.value ?? "").trim();
        win.getSelection?.()?.removeAllRanges?.();
        clearActiveBar();
        owner.onQuote(quote, note);
      };
      confirmBtn.addEventListener?.("click", submitNote);
      input.addEventListener?.("keydown", (event: any) => {
        if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault?.();
          submitNote();
        } else if (event.key === "Escape") {
          event.preventDefault?.();
          clearActiveBar();
        }
      });

      noteRow.appendChild?.(input);
      noteRow.appendChild?.(confirmBtn);
      bar.appendChild?.(noteRow);
      positionBar();
      input.focus?.();
    });

    row.appendChild?.(citeBtn);
    row.appendChild?.(noteBtn);

    if (owner.canAskSideChat()) {
      const asideBtn = doc.createElement("button");
      asideBtn.setAttribute?.("type", "button");
      setButtonIconLabel(asideBtn, owner.icons.sideChat, (labels) => labels.askSideChat);
      bindUpdate(() => styleButton(asideBtn, false, owner.getColors()));
      asideBtn.addEventListener?.("mousedown", (event) => event.preventDefault?.());
      asideBtn.addEventListener?.("click", () => {
        win.getSelection?.()?.removeAllRanges?.();
        clearActiveBar();
        owner.onAskSideChat(quote, forkSeq);
      });
      row.appendChild?.(asideBtn);
    }

    bar.appendChild?.(row);
    doc.body.appendChild?.(bar);
    positionBar();

    active = {
      owner,
      bar,
      noteMode: false,
      refresh() {
        for (const update of updates) update();
        positionBar();
      },
    };
  }

  function evaluateSelection(): void {
    if (active?.noteMode) return;
    const selection = win.getSelection?.();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
      clearActiveBar();
      return;
    }
    const text = selection.toString().trimEnd();
    if (Array.from(text.trim()).length < 2) {
      clearActiveBar();
      return;
    }

    const anchorEl = nearestWebElement(selection.anchorNode);
    const focusEl = nearestWebElement(selection.focusNode);
    if (!anchorEl || !focusEl) {
      clearActiveBar();
      return;
    }

    const assistantBubble = anchorEl.closest?.(HOST_SELECTORS.assistantMessage) ?? null;
    const chatScroll = anchorEl.closest?.(HOST_SELECTORS.agentChatScroll) ?? null;
    if (
      anchorEl.closest?.(EXCLUDED_SELECTOR) ||
      focusEl.closest?.(EXCLUDED_SELECTOR) ||
      !assistantBubble ||
      assistantBubble !== focusEl.closest?.(HOST_SELECTORS.assistantMessage) ||
      !chatScroll ||
      chatScroll !== focusEl.closest?.(HOST_SELECTORS.agentChatScroll)
    ) {
      clearActiveBar();
      return;
    }

    let matchedOwner: SelectionOverlaySubscriberOptions | null = null;
    for (const subscriber of subscribers) {
      const marker = doc.getElementById?.(subscriber.markerId);
      if (marker && marker.closest?.(HOST_SELECTORS.agentChatScroll) === chatScroll) {
        matchedOwner = subscriber;
        break;
      }
    }
    if (!matchedOwner) {
      clearActiveBar();
      return;
    }

    const rect = selection.getRangeAt(0)?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      clearActiveBar();
      return;
    }

    const rowEl = assistantBubble.closest?.(HOST_SELECTORS.messageRow) ?? null;
    const messageId = rowEl?.getAttribute?.("data-message-id") ?? null;
    const seqAttr = rowEl?.getAttribute?.("data-seq") ?? null;
    renderBar(matchedOwner, rect, text, matchedOwner.parseForkSeq(seqAttr, messageId));
  }

  const scheduleEvaluation = (event: any) => {
    const targetEl = nearestWebElement(event?.target);
    if (targetEl?.closest?.(`#${SELECTION_OVERLAY_ID}`)) return;
    clearTimer();
    evalTimer = setTimeout(() => {
      evalTimer = null;
      evaluateSelection();
    }, 10);
  };

  const onKeyUp = (event: any) => {
    if (event?.shiftKey && /^Arrow/.test(String(event.key ?? ""))) {
      scheduleEvaluation(event);
    }
  };

  const onMouseDown = (event: any) => {
    const targetEl = nearestWebElement(event?.target);
    if (targetEl?.closest?.(`#${SELECTION_OVERLAY_ID}`)) return;
    clearActiveBar();
  };

  const onKeyDown = (event: any) => {
    if (!active) return;
    if (event?.key === "Escape") {
      clearActiveBar();
    } else if (!active.noteMode && (event?.metaKey || event?.ctrlKey) && String(event.key ?? "").toLowerCase() === "c") {
      clearActiveBar();
    }
  };

  const onScroll = () => {
    if (active && !active.noteMode) {
      clearActiveBar();
    }
  };

  doc.addEventListener?.("mouseup", scheduleEvaluation);
  doc.addEventListener?.("selectionchange", scheduleEvaluation);
  doc.addEventListener?.("keyup", onKeyUp);
  doc.addEventListener?.("mousedown", onMouseDown);
  doc.addEventListener?.("keydown", onKeyDown);
  win.addEventListener?.("scroll", onScroll, true);

  return {
    subscribers,
    get active() {
      return active;
    },
    set active(next) {
      active = next;
    },
    get evalTimer() {
      return evalTimer;
    },
    set evalTimer(next) {
      evalTimer = next;
    },
    clearActiveBar,
    refreshOwner(owner) {
      if (active?.owner === owner) active.refresh();
    },
    destroy() {
      removeStaleBar();
      subscribers.clear();
      doc.removeEventListener?.("mouseup", scheduleEvaluation);
      doc.removeEventListener?.("selectionchange", scheduleEvaluation);
      doc.removeEventListener?.("keyup", onKeyUp);
      doc.removeEventListener?.("mousedown", onMouseDown);
      doc.removeEventListener?.("keydown", onKeyDown);
      win.removeEventListener?.("scroll", onScroll, true);
    },
  };
}

export function subscribeSelectionOverlay(
  options: SelectionOverlaySubscriberOptions,
): SelectionOverlayHandle {
  const doc = getWebDocument(options.doc, options.scope);
  const win = options.win ?? getWebWindow(options.scope, doc);
  if (!doc || !win || typeof win.getSelection !== "function") {
    return {
      updateAppearance() {},
      dismiss() {},
      dispose() {},
    };
  }

  const lease = acquireLease(
    SELECTION_DISPATCHER_LEASE_KEY,
    () => mountDispatcher(doc, win),
    (dispatcher) => dispatcher.destroy(),
    { target: doc },
  );

  lease.value.subscribers.add(options);

  let disposed = false;
  return {
    updateAppearance() {
      if (!disposed) lease.value.refreshOwner(options);
    },
    dismiss() {
      if (!disposed) lease.value.clearActiveBar(options);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      lease.value.clearActiveBar(options);
      lease.value.subscribers.delete(options);
      lease.release();
    },
  };
}
