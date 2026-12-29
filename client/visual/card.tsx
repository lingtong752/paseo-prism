import { useEffect, useMemo, useRef, useState } from "react";
import { usePaseo, useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { HtmlFrame, Icon, Modal, ScrollView, copyText, useToast, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { visualMessages } from "./messages";
import { buildThemeVars, wrapThemedVisualHtml } from "./theme-doc";
import { companionIcons } from "../icons";
import { MONOSPACE_FONT_FAMILY } from "../monospace-font";
import { isDarkTheme } from "../status/comet-border";
import { CompactButton, captionStyle, headingStyle } from "../ui-kit";
import { copyWebText, downloadWebHtmlFile } from "../host-compat/env";
import { signalUserScrollUp } from "../host-compat/scroll-signal";
import type { VisualReplyPayload } from "../../shared/contracts";

export { createVisualDemo } from "./demo";

type VisualTranslate = ReturnType<typeof useTranslation<typeof visualMessages.resources.en>>["t"];

export function buildVisualRepairPrompt(params: {
  title: string;
  errorMessage: string;
  cardId?: string | null;
  t: VisualTranslate;
}): string {
  const cleanTitle = params.title.trim() || "Visual card";
  const cleanError = params.errorMessage.replace(/\s+/g, " ").trim().slice(0, 320) || "Unknown error";
  const cleanCardId = typeof params.cardId === "string" ? params.cardId.trim() : "";
  if (cleanCardId) {
    return params.t("card.repairPromptWithId", {
      id: cleanCardId,
      title: cleanTitle,
      error: cleanError,
    });
  }
  return params.t("card.repairPrompt", { title: cleanTitle, error: cleanError });
}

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
function VisualFrame({
  data,
  theme,
  compact,
  layoutKey,
  onExpand,
  onScrollUp,
  onViewSource,
  onRepair,
  repairing,
  onErrorStateChange,
}: {
  data: VisualReplyPayload;
  theme: VisualProps["theme"];
  compact: boolean;
  layoutKey: string;
  onExpand?: () => void;
  onScrollUp?: () => void;
  onViewSource?: () => void;
  onRepair?: (errorMessage: string) => void;
  repairing?: boolean;
  onErrorStateChange?: (message: string | null) => void;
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
            onErrorStateChange?.(event.message);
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
        <View
          style={[
            styles.errorBar,
            { borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
          testID="paseo-visual-error-bar"
        >
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.errorText, { color: theme.colors.statusWarning }]}
          >
            {t("card.frameError", { message: frameError })}
          </Text>
          <View style={styles.errorActions}>
            {onViewSource ? (
              <CompactButton
                label={t("card.viewSource")}
                icon={companionIcons.note}
                theme={theme}
                compact={compact}
                onPress={onViewSource}
                testID="paseo-visual-view-source-btn"
              />
            ) : null}
            {onRepair ? (
              <CompactButton
                label={t(repairing ? "card.repairing" : "card.repair")}
                icon={companionIcons.send}
                primary
                disabled={Boolean(repairing)}
                theme={theme}
                compact={compact}
                onPress={() => onRepair(frameError)}
                testID="paseo-visual-repair-btn"
              />
            ) : null}
          </View>
        </View>
      ) : null}
    </>
  );
}

export function VisualReplyCard({ item, theme, layout, host, agentId, timestamp }: VisualProps) {
  const { t } = useTranslation(visualMessages);
  const paseo = usePaseo();
  const toast = useToast();
  const layoutKey = JSON.stringify([host.id, agentId, timestamp, layout.compact, item.data.html.length]);
  const [collapsed, setCollapsed] = useState(() => recentLayouts.get(layoutKey)?.collapsed ?? false);
  const [expandedOpen, setExpandedOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [lastFrameError, setLastFrameError] = useState<string | null>(null);
  const [repairing, setRepairing] = useState(false);
  const [hoveredBtn, setHoveredBtn] = useState<"expand" | "copy" | "export" | "source" | "collapse" | null>(null);
  const frameProps = { data: item.data, theme, compact: layout.compact, layoutKey };
  const inlineFrame = useRef<View>(null);
  const lastUpwardHint = useRef(0);
  const canWebExport = layout.platform === "web";
  const isDark = isDarkTheme(theme);
  const hoverBg = isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.06)";

  function signalUpwardGesture() {
    signalUserScrollUp(inlineFrame.current, {
      blocked: expandedOpen,
      lastTimestampRef: lastUpwardHint,
    });
  }

  function toggleCollapsed() {
    rememberLayout(layoutKey, { collapsed: !collapsed });
    setCollapsed(!collapsed);
  }

  async function handleCopyHtml() {
    const standaloneHtml = wrapThemedVisualHtml(item.data.html, theme, true);
    let ok = false;
    if (canWebExport) {
      ok = await copyWebText(standaloneHtml);
    }
    if (!ok && typeof copyText === "function") {
      try {
        await copyText(standaloneHtml);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (ok) toast.show(t("card.copiedHtml"), { variant: "info" });
    else toast.error(t("card.copyHtmlFailed"));
  }

  function handleExportHtml() {
    const standaloneHtml = wrapThemedVisualHtml(item.data.html, theme, true);
    const ok = downloadWebHtmlFile(item.data.title || "prism-visual", standaloneHtml);
    if (ok) toast.show(t("card.exportedHtml"), { variant: "info" });
    else toast.error(t("card.exportHtmlFailed"));
  }

  async function handleRepairVisual(errorMessage: string) {
    if (repairing) return;
    setRepairing(true);
    try {
      const cardId = item.data.id?.trim() || (item as { id?: string }).id?.trim() || null;
      const prompt = buildVisualRepairPrompt({
        title: item.data.title,
        errorMessage,
        cardId,
        t,
      });
      await paseo.agents.ref(agentId).send(prompt);
      toast.show(t("card.repairSent"), { variant: "info" });
    } catch {
      toast.error(t("card.repairFailed"));
    } finally {
      setRepairing(false);
    }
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
      <View style={[styles.header, layout.compact && styles.headerCompact, { borderBottomColor: collapsed ? "transparent" : theme.colors.border }]}>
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
              <Text numberOfLines={1} style={[captionStyle(theme), layout.compact && styles.subtitleCompact]}>
                {item.data.subtitle}
              </Text>
            ) : null}
          </View>
        </Pressable>
        <View style={styles.hdrRight}>
          <View style={styles.hdrIconGroup}>
                {canRenderFrame ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("card.fullscreen")}
                    onPress={() => setExpandedOpen(true)}
                    hitSlop={layout.compact ? 5 : undefined}
                    onHoverIn={() => setHoveredBtn("expand")}
                    onHoverOut={() => setHoveredBtn((curr) => (curr === "expand" ? null : curr))}
                    style={({ pressed }) => [
                      styles.hdrIconBtn,
                      layout.compact && styles.hdrIconBtnCompact,
                      hoveredBtn === "expand" && { backgroundColor: hoverBg },
                      pressed && styles.pressed,
                    ]}
                    testID="paseo-visual-expand-btn"
                  >
                    <Icon
                      icon={companionIcons.expand}
                      size={13}
                      color={hoveredBtn === "expand" ? theme.colors.foreground : theme.colors.foregroundMuted}
                    />
                  </Pressable>
                ) : null}
                {canWebExport ? (
                  <>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("card.copyHtml")}
                      onPress={() => void handleCopyHtml()}
                      hitSlop={layout.compact ? 5 : undefined}
                      onHoverIn={() => setHoveredBtn("copy")}
                      onHoverOut={() => setHoveredBtn((curr) => (curr === "copy" ? null : curr))}
                      style={({ pressed }) => [
                        styles.hdrIconBtn,
                        layout.compact && styles.hdrIconBtnCompact,
                        hoveredBtn === "copy" && { backgroundColor: hoverBg },
                        pressed && styles.pressed,
                      ]}
                      testID="paseo-visual-copy-btn"
                    >
                      <Icon
                        icon={companionIcons.copy}
                        size={13}
                        color={hoveredBtn === "copy" ? theme.colors.foreground : theme.colors.foregroundMuted}
                      />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("card.exportHtml")}
                      onPress={handleExportHtml}
                      hitSlop={layout.compact ? 5 : undefined}
                      onHoverIn={() => setHoveredBtn("export")}
                      onHoverOut={() => setHoveredBtn((curr) => (curr === "export" ? null : curr))}
                      style={({ pressed }) => [
                        styles.hdrIconBtn,
                        layout.compact && styles.hdrIconBtnCompact,
                        hoveredBtn === "export" && { backgroundColor: hoverBg },
                        pressed && styles.pressed,
                      ]}
                      testID="paseo-visual-export-btn"
                    >
                      <Icon
                        icon={companionIcons.download}
                        size={13}
                        color={hoveredBtn === "export" ? theme.colors.foreground : theme.colors.foregroundMuted}
                      />
                    </Pressable>
                  </>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("card.viewSource")}
                    onPress={() => setSourceOpen(true)}
                    hitSlop={layout.compact ? 5 : undefined}
                    onHoverIn={() => setHoveredBtn("source")}
                    onHoverOut={() => setHoveredBtn((curr) => (curr === "source" ? null : curr))}
                    style={({ pressed }) => [
                      styles.hdrIconBtn,
                      layout.compact && styles.hdrIconBtnCompact,
                      hoveredBtn === "source" && { backgroundColor: hoverBg },
                      pressed && styles.pressed,
                    ]}
                    testID="paseo-visual-source-btn"
                  >
                    <Icon
                      icon={companionIcons.note}
                      size={13}
                      color={hoveredBtn === "source" ? theme.colors.foreground : theme.colors.foregroundMuted}
                    />
                  </Pressable>
                )}
          </View>
          <View pointerEvents="none" style={[styles.hdrSep, { backgroundColor: theme.colors.border }]} />
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: !collapsed }}
            onPress={toggleCollapsed}
            hitSlop={layout.compact ? 5 : undefined}
            onHoverIn={() => setHoveredBtn("collapse")}
            onHoverOut={() => setHoveredBtn((curr) => (curr === "collapse" ? null : curr))}
            style={({ pressed }) => [
              styles.collapseBtn,
              layout.compact && styles.collapseBtnCompact,
              hoveredBtn === "collapse" && { backgroundColor: hoverBg },
              pressed && styles.pressed,
            ]}
            testID="paseo-visual-toggle-btn"
          >
            <Text style={[styles.collapseText, { color: hoveredBtn === "collapse" ? theme.colors.foreground : theme.colors.foregroundMuted }]}>
              {t(collapsed ? "card.expand" : "card.collapse")}
            </Text>
            <Icon
              icon={collapsed ? companionIcons.chevronDown : companionIcons.chevronUp}
              size={12}
              color={hoveredBtn === "collapse" ? theme.colors.foreground : theme.colors.foregroundMuted}
            />
          </Pressable>
        </View>
      </View>

      {!collapsed ? (
        canRenderFrame ? (
          <View ref={inlineFrame} style={[styles.frameWrap, { backgroundColor: theme.colors.surface0 }]}>
            <VisualFrame
              key={item.data.html}
              {...frameProps}
              onExpand={() => setExpandedOpen(true)}
              onScrollUp={layout.platform === "web" ? signalUpwardGesture : undefined}
              onViewSource={() => setSourceOpen(true)}
              onRepair={(message) => void handleRepairVisual(message)}
              repairing={repairing}
              onErrorStateChange={setLastFrameError}
            />
          </View>
        ) : (
          <View style={styles.fallback}>
            <Text style={captionStyle(theme)}>{t("card.unavailable")}</Text>
            <View style={styles.fallbackActions}>
              <CompactButton
                label={t("card.viewSource")}
                icon={companionIcons.note}
                theme={theme}
                compact={layout.compact}
                onPress={() => setSourceOpen(true)}
                testID="paseo-visual-fallback-source-btn"
              />
            </View>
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
            {expandedOpen ? (
              <View style={styles.modalFrameWrap} testID="paseo-visual-modal-body">
                <VisualFrame
                  key={item.data.html}
                  {...frameProps}
                  onViewSource={() => {
                    setExpandedOpen(false);
                    setSourceOpen(true);
                  }}
                  onRepair={(message) => void handleRepairVisual(message)}
                  repairing={repairing}
                  onErrorStateChange={setLastFrameError}
                />
              </View>
            ) : null}
          </Modal.Content>
        </Modal>
      ) : null}

      <Modal
        title={t("card.sourceTitle", { title: item.data.title })}
        open={sourceOpen}
        onOpenChange={setSourceOpen}
      >
        <Modal.Content
          scrollable={false}
          style={styles.modalContent}
          contentContainerStyle={layout.compact ? styles.compactModalContent : styles.desktopModalContent}
        >
          {sourceOpen ? (
            <View style={styles.sourceModalBody} testID="paseo-visual-source-modal">
              <View style={styles.sourceModalHead}>
                <Text style={[captionStyle(theme), { flex: 1 }]}>{t("card.sourceHint")}</Text>
                <View style={styles.errorActions}>
                  {canWebExport || typeof copyText === "function" ? (
                    <CompactButton
                      label={t("card.copyHtml")}
                      icon={companionIcons.copy}
                      theme={theme}
                      compact={layout.compact}
                      onPress={() => void handleCopyHtml()}
                      testID="paseo-visual-source-copy-btn"
                    />
                  ) : null}
                  {lastFrameError ? (
                    <CompactButton
                      label={t(repairing ? "card.repairing" : "card.repair")}
                      icon={companionIcons.send}
                      primary
                      disabled={repairing}
                      theme={theme}
                      compact={layout.compact}
                      onPress={() => void handleRepairVisual(lastFrameError)}
                      testID="paseo-visual-source-repair-btn"
                    />
                  ) : null}
                </View>
              </View>
              {lastFrameError ? (
                <Text style={[styles.sourceErrorNotice, { color: theme.colors.statusWarning }]}>
                  {t("card.frameError", { message: lastFrameError })}
                </Text>
              ) : null}
              <ScrollView
                style={[
                  styles.sourceCodeScroll,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
                contentContainerStyle={styles.sourceCodeContent}
              >
                <Text selectable style={[styles.sourceCodeText, { color: theme.colors.foreground }]}>
                  {item.data.html}
                </Text>
              </ScrollView>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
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
  headerCompact: {
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  headerMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  subtitleCompact: {
    fontSize: 10.5,
    lineHeight: 14,
  },
  hdrRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  hdrIconGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  hdrSep: {
    width: 1,
    height: 12,
    opacity: 0.85,
    flexShrink: 0,
  },
  hdrIconBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  hdrIconBtnCompact: {
    width: 28,
    height: 28,
  },
  collapseBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    height: 24,
    paddingLeft: 6,
    paddingRight: 5,
    borderRadius: 6,
  },
  collapseBtnCompact: {
    height: 28,
    paddingLeft: 6,
    paddingRight: 4,
  },
  collapseText: {
    fontSize: 11,
    fontWeight: "500",
  },
  pressed: {
    opacity: 0.65,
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
  modalFrameWrap: { flex: 1, minHeight: 0, width: "100%" },
  fallback: { padding: 12, gap: 8 },
  fallbackActions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  errorBar: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  errorText: { fontSize: 11.5, lineHeight: 16 },
  errorActions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  sourceModalBody: { flex: 1, minHeight: 0, gap: 10 },
  sourceModalHead: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  sourceErrorNotice: { fontSize: 11.5, lineHeight: 16 },
  sourceCodeScroll: {
    flex: 1,
    minHeight: 180,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
  },
  sourceCodeContent: { padding: 10 },
  sourceCodeText: {
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 11.5,
    lineHeight: 17,
  },
});
