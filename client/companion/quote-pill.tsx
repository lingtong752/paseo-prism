import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  usePaseo,
  useTranslation,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { companionIcons } from "../icons";
import { statusPillPalette } from "../status/status-pill";
import { CompactButton, captionStyle, headingStyle } from "../ui-kit";
import { companionMessages } from "./messages";
import {
  clearPendingQuotes,
  getPendingQuotes,
  removePendingQuote,
  restorePendingQuotes,
  usePendingQuotes,
} from "./pending-quotes";
import { formatPendingQuotesForSend, singleLineQuotePreview } from "./quote-format";

interface DomNodeLike {
  parentElement: DomNodeLike | null;
  tagName?: string;
  value?: string;
  querySelector(selector: string): DomNodeLike | null;
  closest(selector: string): DomNodeLike | null;
  getAttribute(name: string): string | null;
  addEventListener(type: string, handler: (event: any) => void, capture?: boolean): void;
  removeEventListener(type: string, handler: (event: any) => void, capture?: boolean): void;
}

interface DomDocLike {
  getElementById(id: string): DomNodeLike | null;
}

function getDoc(): DomDocLike | null {
  const g = globalThis as unknown as { document?: DomDocLike };
  return g.document ?? null;
}

function findScopedComposerRoot(anchorId: string): DomNodeLike | null {
  const doc = getDoc();
  if (!doc) return null;
  const anchor = doc.getElementById(anchorId);
  if (!anchor) return null;
  let current: DomNodeLike | null = anchor.parentElement;
  for (let depth = 0; depth < 20 && current; depth += 1) {
    const found = current.querySelector('[data-testid="message-input-root"]');
    if (found) return found;
    current = current.parentElement;
  }
  return null;
}

function isSendActionButton(target: unknown, root: DomNodeLike): boolean {
  if (!target || typeof target !== "object") return false;
  const maybe = target as { nodeType?: number; parentElement?: DomNodeLike | null; closest?: unknown };
  const el = maybe.nodeType === 1 && typeof maybe.closest === "function"
    ? (target as DomNodeLike)
    : maybe.parentElement ?? null;
  if (!el) return false;
  const btn = el.closest('[role="button"], button');
  if (!btn || !root.querySelector('[role="button"], button')) return false;
  const testId = btn.getAttribute("data-testid") ?? "";
  if (testId && /send|submit/i.test(testId)) return true;
  const label = btn.getAttribute("aria-label") ?? "";
  if (!label) return false;
  // Match Paseo's localized Send / Queue / Steer labels while excluding Interrupt / Stop / Attach / Voice.
  if (/中断|停止|打断|interrupt|stop|attach|附件|voice|语音|dictat/i.test(label)) return false;
  return /发送|排队|队列|send|queue|steer/i.test(label);
}

function createQuotePopover(
  agentId: string,
  composers: PluginClientContext["composers"],
  sendWithQuotes: (explicitText?: string) => Promise<boolean>,
) {
  return function PendingQuotePopover({ theme, layout, close }: PluginComposerPillPopoverProps) {
    const { t } = useTranslation(companionMessages);
    const quotes = usePendingQuotes(agentId);
    const toast = useToast();
    const compact = layout.compact;
    const isWeb = layout.platform === "web";

    useEffect(() => {
      if (quotes.length === 0) close();
    }, [quotes.length, close]);

    function handleInsertToComposer() {
      const currentQuotes = getPendingQuotes(agentId);
      if (currentQuotes.length === 0) return;
      const [composer] = composers({ agentId });
      if (!composer) {
        toast.error(t("composerUnavailable"));
        return;
      }
      const formatted = formatPendingQuotesForSend(currentQuotes, "");
      if (!formatted) return;
      const hasExisting = composer.prompt.trim().length > 0;
      composer.insertText(`${hasExisting ? "\n\n" : ""}${formatted}\n\n`);
      clearPendingQuotes(agentId);
      close();
      void composer.focus().catch(() => {});
    }

    return (
      <View
        style={[
          compact ? styles.popoverRootCompact : styles.popoverRoot,
          { backgroundColor: theme.colors.surface0 },
        ]}
        testID="companion-quote-popover"
      >
        <View style={[styles.popoverHead, { borderBottomColor: theme.colors.border }]}>
          <View style={styles.popoverTitleRow}>
            <Icon icon={companionIcons.quote} size={14} color={theme.colors.accent} />
            <Text style={headingStyle(theme)}>{t("pendingQuotes", { count: quotes.length })}</Text>
          </View>
          <Text style={captionStyle(theme)}>
            {isWeb
              ? t("pendingEnterHint")
              : t("pendingInsertHint")}
          </Text>
        </View>

        <ScrollView style={styles.popoverList} contentContainerStyle={styles.popoverListContent}>
          {quotes.map((entry) => (
            <View
              key={entry.id}
              style={[
                styles.popoverCard,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  borderLeftColor: theme.colors.accent,
                },
              ]}
            >
              <View style={styles.popoverCardTop}>
                <Text numberOfLines={1} style={[styles.popoverSource, { color: theme.colors.accent }]}>
                  {entry.note
                    ? t("annotatedQuote")
                    : entry.sourceLabel || t(entry.sourceKind === "side-chat" ? "sideChatReply" : "quoteExcerpt")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("removeQuote")}
                  onPress={() => removePendingQuote(agentId, entry.id)}
                  style={styles.removeIconBtn}
                >
                  <Icon icon={companionIcons.close} size={13} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
              <Text
                selectable
                numberOfLines={4}
                style={[styles.popoverQuoteText, { color: theme.colors.foreground }]}
              >
                {entry.quote}
              </Text>
              {entry.note ? (
                <Text style={[styles.popoverNote, { color: theme.colors.foregroundMuted }]}>
                  {t("noteLine", { note: entry.note })}
                </Text>
              ) : null}
            </View>
          ))}
        </ScrollView>

        <View style={[styles.popoverFooter, { borderTopColor: theme.colors.border }]}>
          <CompactButton
            label={t("clearQuotes")}
            icon={companionIcons.trash}
            danger
            theme={theme}
            compact={compact}
            onPress={() => {
              clearPendingQuotes(agentId);
              close();
            }}
          />
          <View style={styles.popoverFooterRight}>
            {!isWeb ? (
              <CompactButton
                label={t("insertQuotes")}
                icon={companionIcons.insertDraft}
                theme={theme}
                compact={compact}
                onPress={handleInsertToComposer}
                testID="companion-quote-insert-btn"
              />
            ) : null}
            <CompactButton
              label={t("sendQuotes")}
              icon={companionIcons.send}
              primary
              theme={theme}
              compact={compact}
              onPress={() => {
                const [composer] = composers({ agentId });
                void sendWithQuotes(composer?.prompt ?? "").then((ok) => {
                  if (ok) close();
                });
              }}
            />
          </View>
        </View>
      </View>
    );
  };
}

export function createPendingQuotesPill(composers: PluginClientContext["composers"], i18n?: PluginClientContext["i18n"]) {
  return function PendingQuotesPill({
    agentId,
    theme,
    layout,
    openPopover,
  }: PluginComposerPillItemProps) {
    const { t } = useTranslation(companionMessages);
    const translateRef = useRef(t);
    translateRef.current = t;
    const quotes = usePendingQuotes(agentId);
    const paseo = usePaseo();
    const toast = useToast();
    const sendingRef = useRef(false);
    const [hovered, setHovered] = useState(false);
    const anchorId = `paseo-companion-quote-pill-anchor-${agentId}`;

    const sendWithQuotes = useCallback(
      async (explicitText?: string): Promise<boolean> => {
        if (sendingRef.current) return false;
        const currentQuotes = getPendingQuotes(agentId);
        if (currentQuotes.length === 0) return false;

        const [composer] = composers({ agentId });
        const userText = explicitText !== undefined ? explicitText : composer?.prompt ?? "";
        const combined = formatPendingQuotesForSend(currentQuotes, userText);
        if (!combined) return false;

        sendingRef.current = true;
        clearPendingQuotes(agentId);
        if (composer) {
          composer.setPrompt("");
        }

        try {
          await paseo.agents.ref(agentId).send(combined);
          return true;
        } catch {
          restorePendingQuotes(agentId, currentQuotes);
          if (composer && userText) {
            composer.setPrompt(userText);
          }
          toast.error(i18n?.t(companionMessages, "sendQuotesFailed") ?? translateRef.current("sendQuotesFailed"));
          return false;
        } finally {
          sendingRef.current = false;
        }
      },
      [agentId, composers, paseo, toast],
    );
    const PopoverContent = useMemo(
      () => createQuotePopover(agentId, composers, sendWithQuotes),
      [agentId, composers, sendWithQuotes],
    );

    // On Desktop / Web, transparently merge pending quotes when pressing Enter or clicking Send
    // inside THIS exact agent's composer container.
    useEffect(() => {
      if (layout.platform !== "web" || quotes.length === 0) return;

      let attachedRoot: DomNodeLike | null = null;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let retryCount = 0;
      const MAX_BIND_RETRIES = 25;

      const onKeyDown = (event: any) => {
        if (event.key !== "Enter" || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) {
          return;
        }
        if (getPendingQuotes(agentId).length === 0) return;

        const target = event.target as DomNodeLike | null;
        if (!target || target.tagName !== "TEXTAREA") return;
        const liveText = typeof target.value === "string" ? target.value : "";
        // Never intercept slash commands.
        if (liveText.trim().startsWith("/")) return;

        event.preventDefault();
        event.stopPropagation();
        if (typeof event.stopImmediatePropagation === "function") {
          event.stopImmediatePropagation();
        }
        void sendWithQuotes(liveText);
      };

      const onClick = (event: any) => {
        if (!attachedRoot || getPendingQuotes(agentId).length === 0) return;
        if (!isSendActionButton(event.target, attachedRoot)) return;
        const textarea = attachedRoot.querySelector("textarea");
        const liveText = typeof textarea?.value === "string" ? textarea.value : "";
        if (liveText.trim().startsWith("/")) return;

        event.preventDefault();
        event.stopPropagation();
        if (typeof event.stopImmediatePropagation === "function") {
          event.stopImmediatePropagation();
        }
        void sendWithQuotes(liveText);
      };

      function bind() {
        const root = findScopedComposerRoot(anchorId);
        if (!root) {
          if (retryCount >= MAX_BIND_RETRIES) return;
          retryCount += 1;
          retryTimer = setTimeout(bind, 120);
          return;
        }
        attachedRoot = root;
        root.addEventListener("keydown", onKeyDown, true);
        root.addEventListener("click", onClick, true);
      }

      bind();

      return () => {
        if (retryTimer) clearTimeout(retryTimer);
        if (attachedRoot) {
          attachedRoot.removeEventListener("keydown", onKeyDown, true);
          attachedRoot.removeEventListener("click", onClick, true);
          attachedRoot = null;
        }
      };
    }, [agentId, anchorId, layout.platform, quotes.length, sendWithQuotes]);

    if (quotes.length === 0) return null;

    const latest = quotes[quotes.length - 1];
    const snippet = singleLineQuotePreview(latest.quote, 22);
    const suffix = quotes.length > 1 ? ` (+${quotes.length - 1})` : latest.note ? t("noteSuffix") : "";
    const quotePalette = statusPillPalette("running", theme);

    const webHoverProps =
      layout.platform === "web"
        ? ({
            onMouseEnter: () => setHovered(true),
            onMouseLeave: () => setHovered(false),
          } as Record<string, unknown>)
        : {};

    return (
      <View
        nativeID={anchorId}
        {...webHoverProps}
        style={[
          styles.pillShell,
          {
            borderColor: hovered ? quotePalette.hoverBorder : quotePalette.border,
            backgroundColor: hovered ? quotePalette.hoverBg : quotePalette.bg,
          },
        ]}
        testID="companion-pending-quote-pill"
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("viewPendingQuote", { snippet })}
          onPress={() => openPopover(PopoverContent)}
          style={({ pressed }) => [styles.pillMain, pressed && { opacity: 0.78 }]}
        >
          <Icon icon={companionIcons.quote} size={14} color={quotePalette.fg} />
          <Text
            numberOfLines={1}
            style={[styles.pillText, { color: quotePalette.fg, fontSize: theme.fontSize?.sm ?? 13 }]}
          >
            {snippet}
            {suffix}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(quotes.length > 1 ? "clearAllPending" : "removePending")}
          onPress={() => {
            if (quotes.length === 1) {
              removePendingQuote(agentId, latest.id);
            } else {
              clearPendingQuotes(agentId);
            }
          }}
          style={({ pressed }) => [styles.pillClose, pressed && { opacity: 0.65 }]}
          testID="companion-pending-quote-clear"
        >
          <Icon icon={companionIcons.close} size={12} color={quotePalette.fg} />
        </Pressable>
      </View>
    );
  };
}

const styles = StyleSheet.create({
  pillShell: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 32,
    maxWidth: 260,
    borderRadius: 16,
    borderWidth: 1.5,
    paddingLeft: 10,
    paddingRight: 6,
    gap: 4,
    shadowColor: "#000000",
    shadowOpacity: 0.05,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  pillMain: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 1,
    minWidth: 0,
    paddingVertical: 4,
  },
  pillText: {
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  pillClose: {
    padding: 4,
    borderRadius: 999,
  },
  popoverRoot: {
    width: 340,
    maxWidth: "100%",
    borderRadius: 12,
    overflow: "hidden",
  },
  popoverRootCompact: {
    width: "100%",
    paddingBottom: 16,
  },
  popoverHead: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 3,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  popoverTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  popoverList: {
    maxHeight: 280,
  },
  popoverListContent: {
    padding: 10,
    gap: 8,
  },
  popoverCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 3,
    borderRadius: 8,
    borderTopLeftRadius: 3,
    borderBottomLeftRadius: 3,
    paddingHorizontal: 9,
    paddingVertical: 7,
    gap: 4,
  },
  popoverCardTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  popoverSource: {
    fontSize: 11,
    fontWeight: "600",
    flex: 1,
  },
  removeIconBtn: {
    padding: 2,
  },
  popoverQuoteText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  popoverNote: {
    fontSize: 12,
    lineHeight: 17,
  },
  popoverFooter: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  popoverFooterRight: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
});
