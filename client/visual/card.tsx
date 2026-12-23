import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { HtmlFrame, Icon, Modal, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { visualMessages } from "./messages";
import { buildThemeVars, wrapThemedVisualHtml } from "./theme-doc";
import { companionIcons } from "../icons";
import { CompactButton, captionStyle, headingStyle } from "../ui-kit";
import type { VisualReplyPayload } from "../../shared/contracts";

export { createVisualDemo } from "./demo";

export function VisualReplyCard({ item, theme, layout }: PluginTimelineItemProps<VisualReplyPayload>) {
  const { t } = useTranslation(visualMessages);
  const frameRef = useRef<HtmlFrameHandle>(null);
  const modalFrameRef = useRef<HtmlFrameHandle>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [expandedOpen, setExpandedOpen] = useState(false);
  const [frameError, setFrameError] = useState<string | null>(null);

  const themeVars = useMemo(() => buildThemeVars(theme), [theme]);
  // Wrap initial HTML once per payload; live theme switches sync via postMessage without reloading the iframe.
  const initialHtml = useMemo(
    () => wrapThemedVisualHtml(item.data.html, theme),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [item.data.html],
  );

  useEffect(() => {
    setFrameError(null);
  }, [item.data.html]);

  useEffect(() => {
    frameRef.current?.postMessage({ type: "paseo-theme", vars: themeVars });
    modalFrameRef.current?.postMessage({ type: "paseo-theme", vars: themeVars });
  }, [themeVars]);

  function handleFrameMessage(targetRef: RefObject<HtmlFrameHandle | null>, message: unknown) {
    if (
      message &&
      typeof message === "object" &&
      (message as { type?: unknown }).type === "paseo-visual-ready"
    ) {
      targetRef.current?.postMessage({ type: "paseo-theme", vars: themeVars });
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
      <View style={[styles.header, { borderBottomColor: collapsed ? "transparent" : theme.colors.border }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(collapsed ? "card.expandNamed" : "card.collapseNamed", { title: item.data.title })}
          accessibilityState={{ expanded: !collapsed }}
          onPress={() => setCollapsed((prev) => !prev)}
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
          onPress={() => setCollapsed((prev) => !prev)}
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
          <View style={[styles.frameWrap, { backgroundColor: theme.colors.surface0 }]}>
            <HtmlFrame
              ref={frameRef}
              html={initialHtml}
              height={item.data.height ?? 240}
              autoHeight={{ min: 110, max: layout.compact ? 420 : 760 }}
              onLoad={() => {
                setFrameError(null);
                frameRef.current?.postMessage({ type: "paseo-theme", vars: themeVars });
              }}
              onMessage={(msg) => handleFrameMessage(frameRef, msg)}
              onError={(event) => {
                if (event.type === "load" || event.type === "script" || event.type === "csp") {
                  setFrameError(event.message);
                }
              }}
              testID="paseo-visual-html-frame"
            />
            {frameError ? (
              <Text accessibilityLiveRegion="polite" style={[styles.errorText, { color: theme.colors.statusWarning }]}>
                {t("card.frameError", { message: frameError })}
              </Text>
            ) : null}
          </View>
        ) : (
          <View style={styles.fallback}>
            <Text style={captionStyle(theme)}>{t("card.unavailable")}</Text>
          </View>
        )
      ) : null}

      {canRenderFrame ? (
        <Modal title={item.data.title} open={expandedOpen} onOpenChange={setExpandedOpen}>
          <Modal.Content scrollable={false} style={styles.modalContent}>
            {expandedOpen ? (
              <HtmlFrame
                ref={modalFrameRef}
                html={initialHtml}
                fill
                scrollEnabled
                onLoad={() => modalFrameRef.current?.postMessage({ type: "paseo-theme", vars: themeVars })}
                onMessage={(msg) => handleFrameMessage(modalFrameRef, msg)}
                testID="paseo-visual-modal-frame"
              />
            ) : null}
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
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
  modalContent: { flex: 1, minHeight: 360, padding: 12 },
  fallback: { padding: 12 },
  errorText: { fontSize: 11, paddingHorizontal: 10, paddingVertical: 6 },
});
