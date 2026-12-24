import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { HtmlFrame, Icon, Modal, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { visualMessages } from "./messages";
import { buildThemeVars, wrapThemedVisualHtml } from "./theme-doc";
import { companionIcons } from "../icons";
import { CompactButton, captionStyle, headingStyle } from "../ui-kit";
import type { VisualReplyPayload } from "../../shared/contracts";

export { createVisualDemo } from "./demo";

type VisualProps = PluginTimelineItemProps<VisualReplyPayload>;

// Scrolling a virtualized message out of view can unmount its frame. Reserve
// its previous size on return without keeping documents, inputs or DOM alive.
type InlineLayout = { height?: number; collapsed?: boolean };
const recentLayouts = new Map<string, InlineLayout>();
function rememberLayout(key: string, patch: InlineLayout) {
  const next = { ...recentLayouts.get(key), ...patch };
  recentLayouts.delete(key);
  recentLayouts.set(key, next);
  if (recentLayouts.size > 64) recentLayouts.delete(recentLayouts.keys().next().value!);
}

// Keyed by the payload HTML at both call sites. Each independent document gets
// fresh diagnostics on replacement, never on load (scripts may fail before it).
function VisualFrame({ data, theme, compact, layoutKey, onExpand, onScrollUp }: {
  data: VisualReplyPayload;
  theme: VisualProps["theme"];
  compact: boolean;
  layoutKey: string;
  onExpand?: () => void;
  onScrollUp?: () => void;
}) {
  const { t } = useTranslation(visualMessages);
  const frameRef = useRef<HtmlFrameHandle>(null);
  const [frameError, setFrameError] = useState<string | null>(null);
  const deferredResize = useRef(false);
  const [tooWide, setTooWide] = useState(false);
  const [measuredHeight, setMeasuredHeight] = useState(() => recentLayouts.get(layoutKey)?.height ?? 0);
  const inlineMaxHeight = compact ? 2400 : 2800;
  const originalSize = !onExpand;
  const initialHeight = Math.min(data.height ?? 260, compact ? 420 : 680);
  const themeVars = useMemo(() => buildThemeVars(theme), [theme]);
  // Subsequent theme changes use postMessage, preserving the card's interactions.
  const [html] = useState(() => wrapThemedVisualHtml(data.html, theme, originalSize));
  function syncTheme() {
    frameRef.current?.postMessage({ type: "paseo-theme", vars: themeVars });
  }
  useEffect(syncTheme, [themeVars]);

  function handleFrameMessage(message: unknown) {
    if (!message || typeof message !== "object" || !("type" in message)) return;
    if (message.type === "paseo-visual-ready") syncTheme();
    if (message.type === "paseo-visual-scroll-up") onScrollUp?.();
    if (!originalSize && message.type === "paseo-visual-height" && "height" in message &&
        typeof message.height === "number" && Number.isFinite(message.height) && message.height > 0) {
      const height = Math.min(100_000, Math.ceil(message.height));
      rememberLayout(layoutKey, { height });
      setMeasuredHeight(height);
    }
    if (message.type === "paseo-visual-overflow" && "overflow" in message && typeof message.overflow === "boolean") {
      setTooWide(message.overflow);
    }
  }

  return (
    <>
      <HtmlFrame
        ref={frameRef}
        html={html}
        {...(originalSize
          ? { fill: true, scrollEnabled: true }
          : {
              // Ignore the host's document range. It includes clipped content
              // and changes when a list inside the card scrolls.
              autoHeight: false,
              height: measuredHeight ? Math.max(110, Math.min(measuredHeight, inlineMaxHeight)) : initialHeight,
              scrollEnabled: measuredHeight > inlineMaxHeight,
            })}
        onLoad={syncTheme}
        onMessage={handleFrameMessage}
        onError={(event) => {
          // Chromium can defer one notification while a responsive card
          // switches layouts on mount. Keep reporting recurring loops.
          if (event.type === "script" && !deferredResize.current &&
              /^ResizeObserver loop completed with undelivered notifications\.(?: \(0:0\))?$/.test(event.message)) {
            deferredResize.current = true;
            return;
          }
          if (event.type === "load" || event.type === "script" || event.type === "csp") {
            setFrameError(event.message);
          }
        }}
        testID={originalSize ? "paseo-visual-modal-frame" : "paseo-visual-html-frame"}
      />
      {onExpand && (tooWide || measuredHeight > inlineMaxHeight) ? (
        <Pressable
          accessibilityRole="button"
          onPress={onExpand}
          style={[styles.overflowBar, { borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
        >
          <Icon icon={companionIcons.expand} size={13} color={theme.colors.accent} />
          <Text style={[styles.overflowBarText, { color: theme.colors.accent }]}>
            {t(tooWide ? "card.wideView" : "card.openFullView")}
          </Text>
        </Pressable>
      ) : null}
      {frameError ? (
        <Text accessibilityLiveRegion="polite" style={[styles.errorText, { color: theme.colors.statusWarning }]}>
          {t("card.frameError", { message: frameError })}
        </Text>
      ) : null}
    </>
  );
}

export function VisualReplyCard({ item, theme, layout, host, agentId, timestamp }: VisualProps) {
  const { t } = useTranslation(visualMessages);
  const layoutKey = JSON.stringify([host.id, agentId, timestamp, layout.compact, item.data.html.length]);
  const [collapsed, setCollapsed] = useState(() => recentLayouts.get(layoutKey)?.collapsed ?? false);
  const [expandedOpen, setExpandedOpen] = useState(false);
  const frameProps = { data: item.data, theme, compact: layout.compact, layoutKey };
  const inlineFrame = useRef<View>(null);
  const lastUpwardHint = useRef(0);

  function signalUpwardGesture() {
    // An inert direction hint for Paseo's follow-bottom listener. The user
    // actually scrolls via native scroll chaining. Do not scroll or focus here.
    const node = inlineFrame.current as unknown as HTMLElement | null;
    const win = node?.ownerDocument?.defaultView;
    if (expandedOpen || !node?.isConnected || !win?.WheelEvent) return;
    const now = Date.now();
    if (now - lastUpwardHint.current < 30) return;
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= win.innerHeight) return;
    lastUpwardHint.current = now;
    node.dispatchEvent(new win.WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
  }

  function toggleCollapsed() {
    rememberLayout(layoutKey, { collapsed: !collapsed });
    setCollapsed(!collapsed);
  }

  // HtmlFrame is exported via React.forwardRef (typeof === "object"), so check truthiness.
  const canRenderFrame = Boolean(HtmlFrame);

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
      testID="paseo-visual-reply-card"
    >
      <View style={[styles.header, { borderBottomColor: collapsed ? "transparent" : theme.colors.border }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(collapsed ? "card.expandNamed" : "card.collapseNamed", { title: item.data.title })}
          accessibilityState={{ expanded: !collapsed }}
          onPress={toggleCollapsed}
          style={styles.headerMain}
        >
          <Icon icon={companionIcons.visual} size={15} color={theme.colors.accent} />
          <View style={styles.titleBox}>
            <Text numberOfLines={1} style={headingStyle(theme)}>
              {item.data.title}
            </Text>
            {item.data.subtitle ? (
              <Text numberOfLines={1} style={captionStyle(theme)}>
                {item.data.subtitle}
              </Text>
            ) : null}
          </View>
        </Pressable>
        {canRenderFrame ? (
          <CompactButton
            icon={companionIcons.expand}
            accessibilityLabel={t("card.fullscreen")}
            theme={theme}
            compact={layout.compact}
            onPress={() => setExpandedOpen(true)}
            testID="paseo-visual-expand-btn"
          />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: !collapsed }}
          onPress={toggleCollapsed}
          style={styles.collapseBtn}
        >
          <Text style={captionStyle(theme)}>{t(collapsed ? "card.expand" : "card.collapse")}</Text>
          <Icon
            icon={collapsed ? companionIcons.chevronDown : companionIcons.chevronUp}
            size={14}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>
      </View>

      {!collapsed ? (
        canRenderFrame ? (
          <View ref={inlineFrame} style={[styles.frameWrap, { backgroundColor: theme.colors.surface0 }]}>
            <VisualFrame key={item.data.html} {...frameProps} onExpand={() => setExpandedOpen(true)}
              onScrollUp={layout.platform === "web" ? signalUpwardGesture : undefined} />
          </View>
        ) : (
          <View style={styles.fallback}>
            <Text style={captionStyle(theme)}>{t("card.unavailable")}</Text>
          </View>
        )
      ) : null}

      {canRenderFrame ? (
        <Modal title={item.data.title} open={expandedOpen} onOpenChange={setExpandedOpen}>
          <Modal.Content
            scrollable={false}
            style={styles.modalContent}
            contentContainerStyle={layout.compact ? styles.compactModalContent : styles.desktopModalContent}
          >
            {expandedOpen ? <VisualFrame key={item.data.html} {...frameProps} /> : null}
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    width: "100%",
    alignSelf: "stretch",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    overflow: "hidden",
    marginVertical: 4,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  collapseBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 4,
  },
  titleBox: { flex: 1, minWidth: 0, gap: 1 },
  frameWrap: { width: "100%", overflow: "hidden" },
  overflowBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  overflowBarText: { flexShrink: 1, fontSize: 12, fontWeight: "600" },
  compactModalContent: { padding: 8 },
  desktopModalContent: { padding: 12 },
  modalContent: { flex: 1, minHeight: 0 },
  fallback: { padding: 12 },
  errorText: { fontSize: 11, paddingHorizontal: 10, paddingVertical: 6 },
});
