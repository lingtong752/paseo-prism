import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useAgent,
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
  quoteMarkerPrefix,
  quoteTargetKey,
  removePendingQuote,
  preparePendingQuotes,
  uniqueQuoteComposer,
  usePendingQuotes,
  type QuoteTarget,
} from "./pending-quotes";
import { singleLineQuotePreview } from "./quote-format";

const TRACK = '[data-testid="composer-track-scroll"]';
const INPUT_ROOT = '[data-testid="message-input-root"]';

function findScopedComposer(anchorId: string, target: QuoteTarget) {
  const anchor = globalThis.document?.getElementById(anchorId);
  const track = anchor?.closest(TRACK);
  // Paseo's ComposerDock puts the chat and pill track in its first slot,
  // followed by the composer. Never widen the search to a split-pane ancestor.
  const rail = track?.closest('[data-chat-rail-lane="true"]');
  const content = rail?.parentElement?.parentElement?.parentElement;
  const dock = content?.parentElement;
  const slot = content?.nextElementSibling;
  if (!dock || !slot || dock.firstElementChild !== content || dock.querySelectorAll(TRACK).length !== 1) return null;

  const chats = dock.querySelectorAll('[data-testid="agent-chat-scroll"]');
  const markers = dock.querySelectorAll('[id^="paseo-companion-sel-anchor-"]');
  if (chats.length !== 1 || !content.contains(chats[0]) || markers.length !== 1 ||
      !chats[0].contains(markers[0]) || !markers[0].id.startsWith(quoteMarkerPrefix(target))) return null;

  const roots = dock.querySelectorAll<HTMLElement>(INPUT_ROOT);
  const inputs = slot.querySelectorAll("textarea");
  if (roots.length !== 1 || !slot.contains(roots[0]) || inputs.length !== 1 ||
      !roots[0].contains(inputs[0]) || !inputs[0].hasAttribute("data-composer-input")) return null;
  return { root: roots[0], textarea: inputs[0] };
}

function isSendActionButton(target: EventTarget | null, root: HTMLElement): boolean {
  const node = target as Node | null;
  const el = node?.nodeType === 1 ? node as Element : node?.parentElement;
  const btn = el?.closest('[role="button"], button');
  if (!btn || btn.closest(INPUT_ROOT) !== root) return false;
  const testId = btn.getAttribute("data-testid") ?? "";
  if (testId && /send|submit/i.test(testId)) return true;
  const label = btn.getAttribute("aria-label") ?? "";
  if (!label) return false;
  // Match Paseo's localized Send / Queue / Steer labels while excluding Interrupt / Stop / Attach / Voice.
  if (/中断|停止|打断|interrupt|stop|attach|附件|voice|语音|dictat/i.test(label)) return false;
  return /发送|排队|队列|send|queue|steer/i.test(label);
}

function createQuotePopover(
  target: QuoteTarget,
  prepare: () => boolean,
) {
  return function PendingQuotePopover({ host, workspaceId, agentId, theme, layout, close }: PluginComposerPillPopoverProps) {
    const { t } = useTranslation(companionMessages);
    const quotes = usePendingQuotes(target);
    const matches = host.id === target.hostId && workspaceId === target.workspaceId && agentId === target.agentId;
    const compact = layout.compact;
    const isWeb = layout.platform === "web";

    useEffect(() => {
      if (!matches || quotes.length === 0) close();
    }, [matches, quotes.length, close]);
    if (!matches) return null;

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
                  onPress={() => removePendingQuote(target, entry.id)}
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
              clearPendingQuotes(target);
              close();
            }}
          />
          <View style={styles.popoverFooterRight}>
            <CompactButton
              label={t("insertQuotes")}
              icon={companionIcons.insertDraft}
              primary
              theme={theme}
              compact={compact}
              onPress={() => { if (prepare()) close(); }}
              testID="companion-quote-insert-btn"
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
    host,
    workspaceId,
    theme,
    layout,
    openPopover,
  }: PluginComposerPillItemProps) {
    const { t } = useTranslation(companionMessages);
    const translateRef = useRef(t);
    translateRef.current = t;
    const target = useMemo(() => ({ hostId: host.id, workspaceId, agentId }), [host.id, workspaceId, agentId]);
    const quotes = usePendingQuotes(target);
    const agentRef = useAgent(agentId, (agent) =>
      agent.hostId === host.id && agent.workspaceId === workspaceId &&
      agent.ref.hostId === host.id && agent.ref.id === agentId ? agent.ref : null);
    const toast = useToast();
    const [hovered, setHovered] = useState(false);
    const anchorId = `paseo-companion-quote-pill-anchor-${encodeURIComponent(quoteTargetKey(target))}-${useId()}`;

    const active = useMemo(() => ({ current: false }), [target]);
    useLayoutEffect(() => {
      active.current = Boolean(agentRef);
      return () => { active.current = false; };
    }, [agentRef, active]);

    const prepare = useCallback(
      (event?: Event): boolean => {
        if (!active.current || !agentRef || !getPendingQuotes(target).length) return false;
        const scoped = layout.platform === "web" ? findScopedComposer(anchorId, target) : null;
        if (event) {
          // Revalidate at dispatch too. A retained pane may have swapped its input since binding.
          if (event.defaultPrevented || !scoped || scoped.root !== event.currentTarget) return false;
          const { root, textarea } = scoped;
          if (event.type === "keydown" ? event.target !== textarea : !isSendActionButton(event.target, root)) return false;
          if (textarea.disabled || textarea.readOnly || textarea.value.trim().startsWith("/")) return false;
        }

        try {
          const composer = uniqueQuoteComposer(composers, agentId);
          if (!preparePendingQuotes(target, composer, event ? scoped?.textarea.value : undefined, () => {
            event?.preventDefault();
            event?.stopPropagation();
            event?.stopImmediatePropagation();
          })) {
            if (!event) toast.error(translateRef.current("composerUnavailable"));
            return false;
          }
          toast.show(i18n?.t(companionMessages, "quotesPrepared") ?? translateRef.current("quotesPrepared"),
            { variant: "info" });
          return true;
        } catch {
          toast.error(translateRef.current("composerUnavailable"));
          return false;
        }
      },
      [target, anchorId, agentRef, active, layout.platform, composers, agentId, toast],
    );

    const PopoverContent = useMemo(() => createQuotePopover(target, prepare), [target, prepare]);

    useEffect(() => {
      if (layout.platform !== "web" || !agentRef || quotes.length === 0) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Enter" || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return;
        void prepare(event);
      };
      const onClick = (event: MouseEvent) => { void prepare(event); };
      let bound: HTMLElement | undefined;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let retries = 0;
      function bind() {
        bound = findScopedComposer(anchorId, target)?.root;
        if (!bound) {
          if (retries++ < 25) retryTimer = setTimeout(bind, 120);
          return;
        }
        bound.addEventListener("keydown", onKeyDown, true);
        bound.addEventListener("click", onClick, true);
      }
      bind();
      return () => {
        clearTimeout(retryTimer);
        bound?.removeEventListener("keydown", onKeyDown, true);
        bound?.removeEventListener("click", onClick, true);
      };
    }, [target, anchorId, agentRef, layout.platform, quotes.length, prepare]);

    if (!agentRef || quotes.length === 0) return null;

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
              removePendingQuote(target, latest.id);
            } else {
              clearPendingQuotes(target);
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
