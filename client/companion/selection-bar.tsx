import { useEffect, useRef, useState } from "react";
import {
  useAgent,
  usePaseo,
  useTranslation,
  type PluginChatFooterItemProps,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { forkQuoteKey } from "../../shared/contracts";
import { companionIcons, inlineSvgMarkup } from "../icons";
import { useCompanionPreferences } from "../settings";
import { captionStyle } from "../ui-kit";
import { companionMessages, type CompanionTranslate } from "./messages";
import { asideDisplayTitle, asideHasMessagesKey, isNativeSubagent, isReviewAgent, sideChatSource } from "./model";
import { stageQuoteToComposer } from "./quote-attachment";
import { createForkedSideChat, openSideChatInExplorer } from "./pill";

const OVERLAY_ID = "paseo-companion-selection-bar";
const ASSISTANT_MSG_SELECTOR = '[data-testid="assistant-message"]';
const CHAT_SCROLL_SELECTOR = '[data-testid="agent-chat-scroll"]';
const MESSAGE_ROW_SELECTOR = "[data-message-id]";

interface DomRectLike {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

interface DomElementLike {
  id: string;
  textContent: string | null;
  innerHTML?: string;
  value?: string;
  style: Record<string, string>;
  dataset?: Record<string, string | undefined>;
  closest(selector: string): DomElementLike | null;
  contains(node: unknown): boolean;
  appendChild(child: DomElementLike): void;
  remove(): void;
  focus(): void;
  addEventListener(type: string, handler: (event: any) => void): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  getBoundingClientRect(): DomRectLike;
}

interface DomDocumentLike {
  body: DomElementLike;
  getElementById(id: string): DomElementLike | null;
  createElement(tag: string): DomElementLike;
  addEventListener(type: string, handler: (event: any) => void, capture?: boolean): void;
  removeEventListener(type: string, handler: (event: any) => void, capture?: boolean): void;
}

interface DomWindowLike {
  innerWidth: number;
  innerHeight: number;
  getSelection(): {
    isCollapsed: boolean;
    rangeCount: number;
    anchorNode: unknown;
    focusNode: unknown;
    toString(): string;
    removeAllRanges(): void;
    getRangeAt(index: number): { getBoundingClientRect(): DomRectLike };
  } | null;
  addEventListener(type: string, handler: (event: any) => void, capture?: boolean): void;
  removeEventListener(type: string, handler: (event: any) => void, capture?: boolean): void;
}

function getWebGlobals(): { doc: DomDocumentLike; win: DomWindowLike } | null {
  const g = globalThis as unknown as { document?: DomDocumentLike; window?: DomWindowLike };
  if (!g.document || !g.window || typeof g.window.getSelection !== "function") return null;
  return { doc: g.document, win: g.window };
}

function nearestElement(node: unknown): DomElementLike | null {
  if (!node || typeof node !== "object") return null;
  const maybe = node as { nodeType?: number; parentElement?: DomElementLike | null; closest?: unknown };
  if (maybe.nodeType === 1 && typeof maybe.closest === "function") {
    return node as DomElementLike;
  }
  return maybe.parentElement ?? null;
}

function parseSeqFromMessageId(messageId: string | null): number | null {
  if (!messageId) return null;
  const match = /(\d+)$/.exec(messageId.trim());
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function createSelectionCiteFooter(client: PluginClientContext) {
  return function SelectionCiteFooter({ agentId, theme, layout }: PluginChatFooterItemProps) {
    const { t } = useTranslation(companionMessages);
    const updateBarLabels = useRef<((translate: CompanionTranslate) => void) | null>(null);
    const { i18n } = client;
    const preferences = useCompanionPreferences();
    const paseo = usePaseo();
    const toast = useToast();
    const latestToastRef = useRef(toast);
    latestToastRef.current = toast;
    const [dismissedQuote, setDismissedQuote] = useState(false);
    const [hasMessages, setHasMessages] = useState(false);

    const meta = useAgent(agentId, (agent) => {
      const origin = sideChatSource(agent);
      const quoteRaw = agent.metadata[forkQuoteKey];
      return {
        title: origin ? asideDisplayTitle(agent, "") : agent.title?.trim(),
        workspaceId: agent.workspaceId,
        sideChatOrigin: origin,
        isSideChat: Boolean(origin),
        isReviewer: isReviewAgent(agent),
        isSubagent: isNativeSubagent(agent),
        hasMessagesMeta: agent.metadata[asideHasMessagesKey] === true,
        updatedAt: agent.updatedAt,
        forkQuote: typeof quoteRaw === "string" && quoteRaw.trim() ? quoteRaw.trim() : null,
      };
    });

    useEffect(() => {
      if (!meta?.isSideChat || !meta.forkQuote) return;
      if (meta.hasMessagesMeta) {
        setHasMessages(true);
        return;
      }
      let cancelled = false;
      void paseo.agents
        .ref(agentId)
        .timeline.refetch({ direction: "tail", projection: "projected", limit: 2 })
        .then((res) => {
          if (!cancelled && !res.error) {
            setHasMessages(res.entries.length > 0);
          }
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }, [agentId, meta?.isSideChat, meta?.forkQuote, meta?.hasMessagesMeta, meta?.updatedAt, paseo]);

    const latestMetaRef = useRef(meta);
    latestMetaRef.current = meta;
    const latestThemeRef = useRef(theme);
    latestThemeRef.current = theme;

    const markerId = `paseo-companion-sel-anchor-${agentId}`;

    const hasMeta = Boolean(meta);
    const metaIsReviewer = meta?.isReviewer ?? false;
    const metaIsSideChat = meta?.isSideChat ?? false;
    const metaSideChatOrigin = meta?.sideChatOrigin ?? null;

    useEffect(() => {
      // Strictly Desktop Electron & Web only; completely silent on iOS / Android / GPUI.
      if (layout.platform !== "web" || !preferences.enableCompanion || !preferences.enableSelectionBar) {
        return;
      }
      if (!hasMeta || metaIsReviewer) return;
      const isSide = metaIsSideChat;
      const sideOriginId = metaSideChatOrigin;

      const globals = getWebGlobals();
      if (!globals) return;
      const { doc, win } = globals;
      const translate: CompanionTranslate = (key, ...args) => i18n.t(companionMessages, key, ...args);

      let activeBar: DomElementLike | null = null;
      const localize: Array<(translate: CompanionTranslate) => void> = [];
      let noteMode = false;
      let currentQuote = "";
      let currentMessageId: string | null = null;
      let evalTimer: ReturnType<typeof setTimeout> | null = null;

      // Only remove THIS instance's own bar so other mounted chat instances (e.g. side chat / retained tabs)
      // never destroy an active overlay on mousedown before its button click event fires.
      function removeOwnBar() {
        noteMode = false;
        if (activeBar) {
          activeBar.remove();
          activeBar = null;
          localize.length = 0;
          updateBarLabels.current = null;
        }
      }

      function removeAnyBarBeforeRender() {
        removeOwnBar();
        const stale = doc.getElementById(OVERLAY_ID);
        if (stale) stale.remove();
      }

      function addChipToMain(quote: string, note: string) {
        const currentMeta = latestMetaRef.current;
        const targetId = isSide && sideOriginId ? sideOriginId : agentId;
        const result = stageQuoteToComposer({
          composers: client.composers,
          i18n,
          translate,
          targetAgentId: targetId,
          input: {
            quote,
            note: note || undefined,
            sourceLabel: isSide ? currentMeta?.title || undefined : undefined,
            sourceKind: isSide ? "side-chat" : undefined,
          },
        });
        if (result === "empty") return;
        win.getSelection()?.removeAllRanges();
        removeOwnBar();
        latestToastRef.current.show(
          translate(isSide ? "queuedInMain" : note ? "queuedNote" : "queuedQuote"),
          { variant: "success" },
        );
      }

      async function askInForkedSideChat(quote: string, messageId: string | null) {
        const currentMeta = latestMetaRef.current;
        if (!currentMeta) return;
        win.getSelection()?.removeAllRanges();
        removeOwnBar();

        try {
          // Resolve exact fork seq if available so side chat forks strictly up to the selected message.
          let forkSeq = parseSeqFromMessageId(messageId);
          if (forkSeq === null) {
            const tail = await paseo.agents
              .ref(agentId)
              .timeline.refetch({ direction: "tail", projection: "projected", limit: 20 })
              .catch(() => null);
            const matched = tail?.entries.findLast(
              (entry) =>
                entry.item.type === "assistant_message" &&
                typeof entry.item.text === "string" &&
                entry.item.text.includes(quote.slice(0, 28)),
            );
            if (matched && typeof matched.seqEnd === "number") {
              forkSeq = matched.seqEnd;
            }
          }

          const aside = await createForkedSideChat({
            paseo,
            i18n,
            workspaceId: currentMeta.workspaceId,
            parentAgentId: agentId,
            quote,
            forkSeq,
          });

          openSideChatInExplorer(client.workspaceLayout(currentMeta.workspaceId), aside.id);

          // Plan A: Keep side chat composer completely clean!
          // The selected quote is displayed in the sleek context strip and injected silently via appendSystemPrompt.
          setTimeout(() => {
            const [asideComposer] = client.composers({ agentId: aside.id });
            if (asideComposer) void asideComposer.focus().catch(() => {});
          }, 120);

          latestToastRef.current.show(translate("forked"), { variant: "success" });
        } catch {
          latestToastRef.current.error(translate("forkFailed"));
        }
      }

      function styleButton(btn: DomElementLike, primary: boolean, colors: typeof theme.colors) {
        btn.style.display = "inline-flex";
        btn.style.alignItems = "center";
        btn.style.gap = "5px";
        btn.style.border = primary ? `1px solid ${colors.accent}` : `1px solid ${colors.border}`;
        btn.style.background = primary ? colors.accent : colors.surface1;
        btn.style.color = primary ? colors.accentForeground : colors.foreground;
        btn.style.borderRadius = "6px";
        btn.style.padding = "4px 9px";
        btn.style.fontSize = "12px";
        btn.style.fontWeight = "500";
        btn.style.cursor = "pointer";
        btn.style.whiteSpace = "nowrap";
        btn.style.lineHeight = "1.2";
      }

      function bindLabel(update: (translate: CompanionTranslate) => void) {
        localize.push(update);
        update(translate);
      }

      function setButtonIconLabel(
        btn: DomElementLike,
        svgIcon: { svg: string },
        label: "quote" | "quoteToMain" | "annotate" | "annotateToMain" | "askSideChat",
      ) {
        const iconWrap = doc.createElement("span");
        iconWrap.style.display = "inline-flex";
        iconWrap.style.alignItems = "center";
        iconWrap.style.justifyContent = "center";
        iconWrap.style.flexShrink = "0";
        iconWrap.innerHTML = inlineSvgMarkup(svgIcon, 13);
        const textNode = doc.createElement("span");
        bindLabel((currentT) => { textNode.textContent = currentT(label); });
        btn.appendChild(iconWrap);
        btn.appendChild(textNode);
      }

      function renderBar(rect: DomRectLike, quote: string, messageId: string | null) {
        removeAnyBarBeforeRender();
        currentQuote = quote;
        currentMessageId = messageId;
        const colors = latestThemeRef.current.colors;

        const bar = doc.createElement("div");
        bar.id = OVERLAY_ID;
        bar.setAttribute("data-testid", "paseo-selection-cite-bar");
        bar.style.position = "fixed";
        bar.style.zIndex = "99999";
        bar.style.display = "flex";
        bar.style.flexDirection = "column";
        bar.style.gap = "6px";
        bar.style.padding = "5px";
        bar.style.borderRadius = "9px";
        bar.style.border = `1px solid ${colors.border}`;
        bar.style.background = colors.surface0;
        bar.style.boxShadow = "0 8px 24px rgba(0,0,0,0.18)";

        // Position 8px above-right of selection so it never covers the highlighted line.
        const barTop = Math.max(12, rect.top - 44);
        bar.style.top = `${Math.round(barTop)}px`;

        const positionBar = () => {
          const width = Math.max(290, bar.getBoundingClientRect().width);
          const barLeft = Math.min(Math.max(12, rect.left), Math.max(12, win.innerWidth - width - 12));
          bar.style.left = `${Math.round(barLeft)}px`;
        };

        const row = doc.createElement("div");
        row.style.display = "flex";
        row.style.alignItems = "center";
        row.style.gap = "5px";

        const citeBtn = doc.createElement("button");
        citeBtn.setAttribute("type", "button");
        setButtonIconLabel(citeBtn, companionIcons.quote, isSide ? "quoteToMain" : "quote");
        styleButton(citeBtn, true, colors);
        citeBtn.addEventListener("mousedown", (e) => e.preventDefault());
        citeBtn.addEventListener("click", () => addChipToMain(currentQuote, ""));

        const noteBtn = doc.createElement("button");
        noteBtn.setAttribute("type", "button");
        setButtonIconLabel(noteBtn, companionIcons.note, isSide ? "annotateToMain" : "annotate");
        styleButton(noteBtn, false, colors);
        noteBtn.addEventListener("mousedown", (e) => e.preventDefault());
        noteBtn.addEventListener("click", () => {
          if (noteMode) return;
          noteMode = true;
          const noteRow = doc.createElement("div");
          noteRow.style.display = "flex";
          noteRow.style.alignItems = "center";
          noteRow.style.gap = "5px";

          const input = doc.createElement("input");
          input.setAttribute("type", "text");
          bindLabel((currentT) => {
            input.setAttribute("placeholder", currentT("notePlaceholder"));
            input.setAttribute("aria-label", currentT("note"));
          });
          input.style.width = "210px";
          input.style.border = `1px solid ${colors.border}`;
          input.style.background = colors.surface1;
          input.style.color = colors.foreground;
          input.style.borderRadius = "6px";
          input.style.padding = "5px 8px";
          input.style.fontSize = "12px";
          input.style.outline = "none";

          const confirmBtn = doc.createElement("button");
          confirmBtn.setAttribute("type", "button");
          bindLabel((currentT) => { confirmBtn.textContent = currentT("addNote"); });
          styleButton(confirmBtn, true, colors);

          const submitNote = () => addChipToMain(currentQuote, (input.value ?? "").trim());
          confirmBtn.addEventListener("click", submitNote);
          input.addEventListener("keydown", (event: any) => {
            if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              submitNote();
            } else if (event.key === "Escape") {
              event.preventDefault();
              removeOwnBar();
            }
          });

          noteRow.appendChild(input);
          noteRow.appendChild(confirmBtn);
          bar.appendChild(noteRow);
          positionBar();
          input.focus();
        });

        row.appendChild(citeBtn);
        row.appendChild(noteBtn);

        if (!isSide) {
          const asideBtn = doc.createElement("button");
          asideBtn.setAttribute("type", "button");
          setButtonIconLabel(asideBtn, companionIcons.sideChat, "askSideChat");
          styleButton(asideBtn, false, colors);
          asideBtn.addEventListener("mousedown", (e) => e.preventDefault());
          asideBtn.addEventListener("click", () => void askInForkedSideChat(currentQuote, currentMessageId));
          row.appendChild(asideBtn);
        }

        bar.appendChild(row);
        doc.body.appendChild(bar);
        activeBar = bar;
        positionBar();
        updateBarLabels.current = (currentT) => {
          for (const update of localize) update(currentT);
          positionBar();
        };
      }

      function evaluateSelection() {
        if (noteMode) return;
        const selection = win.getSelection();
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
          removeOwnBar();
          return;
        }
        const text = selection.toString().trim();
        if (text.length < 2) {
          removeOwnBar();
          return;
        }

        const anchorEl = nearestElement(selection.anchorNode);
        const focusEl = nearestElement(selection.focusNode);
        if (!anchorEl || !focusEl) {
          removeOwnBar();
          return;
        }

        // Never pop up inside inputs, terminals, diffs, or our own overlay.
        if (
          anchorEl.closest(`#${OVERLAY_ID}`) ||
          anchorEl.closest("textarea, input, [contenteditable='true']")
        ) {
          return;
        }

        const assistantBubble = anchorEl.closest(ASSISTANT_MSG_SELECTOR);
        const focusBubble = focusEl.closest(ASSISTANT_MSG_SELECTOR);
        if (!assistantBubble || !focusBubble) {
          removeOwnBar();
          return;
        }

        // Scope strictly to THIS exact agent's chat scroll container so main chat, side chat,
        // split panes, and retained background tabs never collide.
        const markerEl = doc.getElementById(markerId);
        const chatScroll = assistantBubble.closest(CHAT_SCROLL_SELECTOR);
        if (!markerEl || !chatScroll || !chatScroll.contains(markerEl)) {
          return;
        }

        const rect = selection.getRangeAt(0).getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0)) {
          removeOwnBar();
          return;
        }

        const rowEl = assistantBubble.closest(MESSAGE_ROW_SELECTOR);
        const messageId = rowEl?.getAttribute("data-message-id") ?? null;
        renderBar(rect, text, messageId);
      }

      const onMouseUp = (event: any) => {
        const targetEl = nearestElement(event?.target);
        if (targetEl?.closest(`#${OVERLAY_ID}`)) return;
        if (evalTimer) clearTimeout(evalTimer);
        evalTimer = setTimeout(() => {
          evalTimer = null;
          evaluateSelection();
        }, 10);
      };

      const onMouseDown = (event: any) => {
        const targetEl = nearestElement(event?.target);
        if (targetEl?.closest(`#${OVERLAY_ID}`)) return;
        removeOwnBar();
      };

      const onKeyDown = (event: any) => {
        if (!activeBar) return;
        // Dismiss immediately on Esc or Cmd/Ctrl+C (unless typing inside note input) so copying code is never obstructed.
        if (event.key === "Escape") {
          removeOwnBar();
        } else if (!noteMode && (event.metaKey || event.ctrlKey) && String(event.key).toLowerCase() === "c") {
          removeOwnBar();
        }
      };

      const onScroll = () => {
        if (activeBar && !noteMode) removeOwnBar();
      };

      doc.addEventListener("mouseup", onMouseUp);
      doc.addEventListener("mousedown", onMouseDown);
      doc.addEventListener("keydown", onKeyDown);
      win.addEventListener("scroll", onScroll, true);

      return () => {
        if (evalTimer) {
          clearTimeout(evalTimer);
          evalTimer = null;
        }
        removeOwnBar();
        doc.removeEventListener("mouseup", onMouseUp);
        doc.removeEventListener("mousedown", onMouseDown);
        doc.removeEventListener("keydown", onKeyDown);
        win.removeEventListener("scroll", onScroll, true);
      };
    }, [
      agentId,
      i18n,
      hasMeta,
      layout.platform,
      markerId,
      metaIsReviewer,
      metaIsSideChat,
      metaSideChatOrigin,
      paseo,
      preferences.enableCompanion,
      preferences.enableSelectionBar,
    ]);

    useEffect(() => {
      updateBarLabels.current?.(t);
    }, [t]);

    const showQuoteStrip =
      preferences.enableCompanion &&
      meta?.isSideChat &&
      Boolean(meta.forkQuote) &&
      !dismissedQuote &&
      !hasMessages &&
      !meta.hasMessagesMeta;
    const showMarker = layout.platform === "web" && preferences.enableCompanion && preferences.enableSelectionBar;

    if (!showQuoteStrip && !showMarker) {
      return null;
    }

    return (
      <View nativeID={markerId} style={showQuoteStrip ? styles.quoteWrap : styles.markerOnly}>
        {showQuoteStrip && meta?.forkQuote ? (
          <View
            style={[
              styles.quoteStrip,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
            testID="companion-fork-quote-strip"
          >
            <View style={[styles.quoteBar, { backgroundColor: theme.colors.foregroundMuted }]} />
            <Text numberOfLines={2} style={[styles.quoteText, captionStyle(theme)]}>
              <Text style={{ color: theme.colors.foreground, fontWeight: "500" }}>{t("quotedFrom")}</Text>
              {meta.forkQuote.replace(/\s+/g, " ")}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("hideQuoteContext")}
              onPress={() => setDismissedQuote(true)}
              style={styles.quoteDismiss}
            >
              <Icon icon={companionIcons.close} size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  };
}

const styles = StyleSheet.create({
  markerOnly: {
    height: 0,
    width: 0,
  },
  quoteWrap: {
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  quoteStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  quoteBar: {
    width: 2.5,
    alignSelf: "stretch",
    borderRadius: 2,
  },
  quoteText: {
    flex: 1,
    minWidth: 0,
  },
  quoteDismiss: {
    padding: 4,
  },
});
