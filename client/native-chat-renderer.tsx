import { useMemo, useState } from "react";
import {
  useSettings,
  useTranslation,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginTimelineItemProps["theme"];
import { Markdown, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { Linking, Platform, Pressable, StyleSheet, Text, View, type TextStyle } from "react-native";
import { z } from "zod";
import {
  chatTypographySettings,
  defaultChatTypographyPrefs,
  type ChatDensityMode,
  type ChatTypographyPrefs,
} from "../shared/chat-typography-settings";
import { prismMessages } from "./messages";
import {
  mixThemeColors,
  parseDenseMarkdownBlocks,
  shouldFallbackToNativeMarkdown,
  type DenseBlock,
  type DenseInlineSpan,
} from "./native-chat-markdown";

export const denseAssistantMessageKind = "prism-dense-assistant-message";
export const denseAssistantMessageVersion = 1;
export const denseAssistantMessageSchema = z.object({
  text: z.string(),
});

export type DenseAssistantMessageData = z.output<typeof denseAssistantMessageSchema>;

export function getRuntimePlatformOs(): string {
  return Platform?.OS ?? "web";
}

export function shouldTransformNativeAssistantMessage(input: {
  platformOs: string;
  phase: "streaming" | "complete";
  text?: string | null;
}): boolean {
  if (input.platformOs === "web") return false;
  if (input.phase !== "complete") return false;
  return Boolean(input.text && input.text.trim().length > 0);
}

interface NativeDensityMetrics {
  readonly bodySize: number;
  readonly bodyLineHeight: number;
  readonly h1Size: number;
  readonly h2Size: number;
  readonly h3Size: number;
  readonly h2MarginTop: number;
  readonly h2MarginBottom: number;
  readonly h2PaddingTop: number;
  readonly h3MarginTop: number;
  readonly h3MarginBottom: number;
  readonly paragraphGap: number;
  readonly listGap: number;
  readonly listItemGap: number;
  readonly blockGap: number;
  readonly tableFontSize: number;
  readonly tableCellPadV: number;
  readonly tableCellPadH: number;
  readonly codeFontSize: number;
  readonly codeLineHeight: number;
  readonly codePadV: number;
  readonly codePadH: number;
}

const BASE_NATIVE_METRICS: Record<ChatDensityMode, NativeDensityMetrics> = {
  tight: {
    bodySize: 13,
    bodyLineHeight: 18.5,
    h1Size: 14.5,
    h2Size: 13.5,
    h3Size: 13,
    h2MarginTop: 8,
    h2MarginBottom: 4,
    h2PaddingTop: 6,
    h3MarginTop: 6,
    h3MarginBottom: 2,
    paragraphGap: 5,
    listGap: 5,
    listItemGap: 2,
    blockGap: 5,
    tableFontSize: 11.5,
    tableCellPadV: 4,
    tableCellPadH: 7,
    codeFontSize: 11.5,
    codeLineHeight: 16,
    codePadV: 6,
    codePadH: 9,
  },
  efficient: {
    bodySize: 13.5,
    bodyLineHeight: 20,
    h1Size: 15.5,
    h2Size: 14.2,
    h3Size: 13.5,
    h2MarginTop: 10,
    h2MarginBottom: 5,
    h2PaddingTop: 7,
    h3MarginTop: 8,
    h3MarginBottom: 3,
    paragraphGap: 6,
    listGap: 6,
    listItemGap: 3,
    blockGap: 6,
    tableFontSize: 12,
    tableCellPadV: 5,
    tableCellPadH: 8,
    codeFontSize: 12,
    codeLineHeight: 17.5,
    codePadV: 7,
    codePadH: 10,
  },
  balanced: {
    bodySize: 14,
    bodyLineHeight: 21.8,
    h1Size: 16.5,
    h2Size: 15,
    h3Size: 14.2,
    h2MarginTop: 12,
    h2MarginBottom: 6,
    h2PaddingTop: 8,
    h3MarginTop: 10,
    h3MarginBottom: 4,
    paragraphGap: 7.5,
    listGap: 7,
    listItemGap: 4,
    blockGap: 8,
    tableFontSize: 12.5,
    tableCellPadV: 6,
    tableCellPadH: 9,
    codeFontSize: 12.5,
    codeLineHeight: 18.5,
    codePadV: 8,
    codePadH: 11,
  },
};

function scaleMetrics(density: ChatDensityMode, theme: PluginTheme): NativeDensityMetrics {
  const base = BASE_NATIVE_METRICS[density] ?? BASE_NATIVE_METRICS.efficient;
  const hostContentSize = theme.fontSize?.content;
  if (!hostContentSize || !Number.isFinite(hostContentSize) || Math.abs(hostContentSize - 15) < 0.5) {
    return base;
  }
  const factor = Math.max(0.88, Math.min(1.25, hostContentSize / 15));
  const scale = (value: number) => Math.round(value * factor * 10) / 10;
  return {
    ...base,
    bodySize: scale(base.bodySize),
    bodyLineHeight: scale(base.bodyLineHeight),
    h1Size: scale(base.h1Size),
    h2Size: scale(base.h2Size),
    h3Size: scale(base.h3Size),
    tableFontSize: scale(base.tableFontSize),
    codeFontSize: scale(base.codeFontSize),
    codeLineHeight: scale(base.codeLineHeight),
  };
}

const MONO_FONT =
  Platform?.select?.({
    ios: "Menlo",
    android: "monospace",
    default: "monospace",
  }) ?? "monospace";

interface Palette {
  readonly fg: string;
  readonly body: string;
  readonly muted: string;
  readonly extraMuted: string;
  readonly accent: string;
  readonly filePathFg: string;
  readonly surface0: string;
  readonly surface1: string;
  readonly surface2: string;
  readonly border: string;
  readonly h2Border: string;
  readonly quoteBg: string;
  readonly zebraBg: string;
}

function derivePalette(theme: PluginTheme): Palette {
  const c = theme.colors;
  return {
    fg: c.foreground,
    body: mixThemeColors(c.foreground, c.surface0, 0.78),
    muted: c.foregroundMuted,
    extraMuted: mixThemeColors(c.foregroundMuted, c.surface0, 0.72),
    accent: c.accent,
    filePathFg: mixThemeColors(c.accent, c.foreground, 0.24),
    surface0: c.surface0,
    surface1: c.surface1,
    surface2: c.surface2,
    border: c.border,
    h2Border: mixThemeColors(c.border, c.surface0, 0.58),
    quoteBg: mixThemeColors(c.accent, c.surface1, 0.06),
    zebraBg: mixThemeColors(c.surface2, c.surface0, 0.42),
  };
}

function CodeBlockCard({
  language,
  content,
  metrics,
  palette,
  compactCode,
}: {
  language: string;
  content: string;
  metrics: NativeDensityMetrics;
  palette: Palette;
  compactCode: boolean;
}) {
  const { t } = useTranslation(prismMessages);
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void copyText(content)
      .then(() => {
        setCopied(true);
        toast.show(t("chatTypographyCopied"), { variant: "success", durationMs: 1400 });
        setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => {
        toast.error(t("saveSettingsFailed"));
      });
  };

  return (
    <View
      style={[
        styles.codeCard,
        {
          backgroundColor: palette.surface1,
          borderColor: palette.border,
          marginVertical: compactCode ? metrics.blockGap : metrics.blockGap + 2,
        },
      ]}
    >
      <View
        style={[
          styles.codeHeader,
          {
            backgroundColor: palette.surface2,
            borderBottomColor: palette.border,
          },
        ]}
      >
        <Text style={[styles.codeLang, { color: palette.muted, fontFamily: MONO_FONT }]} numberOfLines={1}>
          {language || "text"}
        </Text>
        <Pressable
          accessibilityRole="button"
          hitSlop={6}
          onPress={handleCopy}
          testID="prism-native-code-copy"
          style={styles.codeCopyBtn}
        >
          <Text style={[styles.codeCopyLabel, { color: copied ? palette.accent : palette.muted }]}>
            {copied ? t("chatTypographyCopied") : t("chatTypographyCopyCode")}
          </Text>
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator>
        <Text
          selectable
          style={{
            fontFamily: MONO_FONT,
            fontSize: compactCode ? metrics.codeFontSize : metrics.codeFontSize + 0.5,
            lineHeight: compactCode ? metrics.codeLineHeight : metrics.codeLineHeight + 1.5,
            color: palette.fg,
            paddingVertical: compactCode ? metrics.codePadV : metrics.codePadV + 2,
            paddingHorizontal: compactCode ? metrics.codePadH : metrics.codePadH + 2,
          }}
        >
          {content}
        </Text>
      </ScrollView>
    </View>
  );
}

export function NativeDenseAssistantMessage({
  item,
  theme,
}: PluginTimelineItemProps<DenseAssistantMessageData>) {
  const settingsState = useSettings(chatTypographySettings);
  const { t } = useTranslation(prismMessages);
  const toast = useToast();
  const prefs: ChatTypographyPrefs =
    settingsState.status === "ready" ? settingsState.values : defaultChatTypographyPrefs;
  const text = item.data.text;

  const fallback = !prefs.enabled || shouldFallbackToNativeMarkdown(text);
  const blocks = useMemo(
    () => (fallback ? [] : parseDenseMarkdownBlocks(text)),
    [fallback, text],
  );

  if (fallback) {
    return <Markdown>{text}</Markdown>;
  }

  const metrics = scaleMetrics(prefs.density, theme);
  const palette = derivePalette(theme);

  const openExternal = (href: string) => {
    void Linking.openURL(href).catch(() => {
      toast.error(href);
    });
  };

  const copyFilePath = (pathValue: string) => {
    void copyText(pathValue)
      .then(() => {
        toast.show(t("chatTypographyCopiedPath", { path: pathValue }), {
          variant: "info",
          durationMs: 1600,
        });
      })
      .catch(() => {});
  };

  const renderSpans = (spans: readonly DenseInlineSpan[], keyPrefix: string, baseColor: string) =>
    spans.map((span, idx) => {
      const key = `${keyPrefix}-${idx}`;
      if (span.type === "text") {
        return <Text key={key}>{span.text}</Text>;
      }
      if (span.type === "strong") {
        return (
          <Text key={key} style={{ color: palette.fg, fontWeight: "700" }}>
            {renderSpans(span.children, key, palette.fg)}
          </Text>
        );
      }
      if (span.type === "em") {
        return (
          <Text key={key} style={{ color: palette.muted, fontStyle: "italic" }}>
            {renderSpans(span.children, key, palette.muted)}
          </Text>
        );
      }
      if (span.type === "strike") {
        return (
          <Text key={key} style={{ color: palette.extraMuted, textDecorationLine: "line-through" }}>
            {renderSpans(span.children, key, palette.extraMuted)}
          </Text>
        );
      }
      if (span.type === "code") {
        const asFileChip = prefs.distinctLinks && span.isFilePath;
        return (
          <Text
            key={key}
            onPress={asFileChip ? () => copyFilePath(span.text) : undefined}
            style={{
              fontFamily: MONO_FONT,
              fontSize: Math.round(metrics.bodySize * 0.86 * 10) / 10,
              color: asFileChip ? palette.filePathFg : palette.fg,
              backgroundColor: palette.surface2,
              ...(asFileChip ? { textDecorationLine: "underline" as const } : {}),
            }}
          >
            {` ${span.text} `}
          </Text>
        );
      }
      if (span.kind === "external") {
        return (
          <Text
            key={key}
            onPress={() => openExternal(span.href)}
            style={{
              color: palette.accent,
              textDecorationLine: "underline",
            }}
          >
            {prefs.distinctLinks ? `${span.label}\u2197\uFE0E` : span.label}
          </Text>
        );
      }
      if (span.kind === "file" && prefs.distinctLinks) {
        return (
          <Text
            key={key}
            onPress={() => copyFilePath(span.href || span.label)}
            style={{
              fontFamily: MONO_FONT,
              fontSize: Math.round(metrics.bodySize * 0.86 * 10) / 10,
              color: palette.filePathFg,
              backgroundColor: palette.surface2,
              textDecorationLine: "underline",
            }}
          >
            {` ${span.label} `}
          </Text>
        );
      }
      return (
        <Text
          key={key}
          style={{
            color: baseColor,
            textDecorationLine: "underline",
          }}
        >
          {span.label}
        </Text>
      );
    });

  const bodyTextStyle: TextStyle = {
    fontSize: metrics.bodySize,
    lineHeight: metrics.bodyLineHeight,
    color: palette.body,
    fontVariant: ["tabular-nums"],
  };

  const renderBlocks = (list: readonly DenseBlock[], prefix: string, inQuote = false) =>
    list.map((block, idx) => {
      const key = `${prefix}-${idx}`;
      const isLast = idx === list.length - 1;
      const textColor = inQuote ? palette.fg : palette.body;

      if (block.type === "heading") {
        const isFirstBlock = idx === 0;
        const size =
          block.level === 1
            ? metrics.h1Size
            : block.level === 2
              ? metrics.h2Size
              : metrics.h3Size;
        const showTopRule = block.level === 2 && !isFirstBlock && !inQuote;
        return (
          <View
            key={key}
            style={{
              marginTop:
                block.level === 1
                  ? isFirstBlock
                    ? 2
                    : metrics.h2MarginTop + 2
                  : block.level === 2
                    ? isFirstBlock
                      ? Math.max(2, metrics.h2MarginTop - 5)
                      : metrics.h2MarginTop
                    : isFirstBlock
                      ? 2
                      : metrics.h3MarginTop,
              marginBottom: block.level <= 2 ? metrics.h2MarginBottom : metrics.h3MarginBottom,
              paddingTop: showTopRule ? metrics.h2PaddingTop : 0,
              borderTopWidth: showTopRule ? StyleSheet.hairlineWidth : 0,
              borderTopColor: showTopRule ? palette.h2Border : "transparent",
            }}
          >
            <Text
              selectable
              style={{
                fontSize: size,
                lineHeight: Math.round(size * 1.32 * 10) / 10,
                fontWeight: block.level <= 2 ? "700" : "600",
                letterSpacing: block.level <= 2 ? -0.2 : 0,
                color: palette.fg,
              }}
            >
              {renderSpans(block.spans, key, palette.fg)}
            </Text>
          </View>
        );
      }

      if (block.type === "paragraph") {
        return (
          <Text
            key={key}
            selectable
            style={[
              bodyTextStyle,
              {
                color: textColor,
                marginBottom: isLast ? 0 : metrics.paragraphGap,
              },
            ]}
          >
            {renderSpans(block.spans, key, textColor)}
          </Text>
        );
      }

      if (block.type === "blockquote") {
        return (
          <View
            key={key}
            testID="prism-native-blockquote"
            style={[
              styles.blockquote,
              {
                borderLeftColor: palette.accent,
                backgroundColor: palette.quoteBg,
                marginTop: idx === 0 ? 2 : metrics.blockGap,
                marginBottom: isLast ? 0 : metrics.blockGap,
              },
            ]}
          >
            {renderBlocks(block.blocks, `${key}-q`, true)}
          </View>
        );
      }

      if (block.type === "hr") {
        return (
          <View
            key={key}
            style={{
              height: StyleSheet.hairlineWidth,
              backgroundColor: palette.border,
              marginVertical: metrics.blockGap + 2,
            }}
          />
        );
      }

      if (block.type === "code") {
        return (
          <CodeBlockCard
            key={key}
            language={block.language}
            content={block.content}
            metrics={metrics}
            palette={palette}
            compactCode={prefs.compactTablesAndCode}
          />
        );
      }

      if (block.type === "list") {
        return (
          <View key={key} style={{ marginBottom: isLast ? 0 : metrics.listGap }}>
            {block.items.map((listItem, itemIdx) => (
              <View
                key={`${key}-li-${itemIdx}`}
                style={[
                  styles.listRow,
                  {
                    paddingLeft: listItem.indent * 14,
                    marginBottom: itemIdx === block.items.length - 1 ? 0 : metrics.listItemGap,
                  },
                ]}
              >
                <Text
                  style={[
                    bodyTextStyle,
                    styles.listMarker,
                    {
                      color: listItem.checked ? palette.accent : palette.muted,
                    },
                  ]}
                >
                  {listItem.marker}
                </Text>
                <Text
                  selectable
                  style={[
                    bodyTextStyle,
                    styles.listContent,
                    {
                      color: textColor,
                    },
                  ]}
                >
                  {renderSpans(listItem.spans, `${key}-li-${itemIdx}`, textColor)}
                </Text>
              </View>
            ))}
          </View>
        );
      }

      const compactTbl = prefs.compactTablesAndCode;
      const cellPadV = compactTbl ? metrics.tableCellPadV : metrics.tableCellPadV + 2;
      const cellPadH = compactTbl ? metrics.tableCellPadH : metrics.tableCellPadH + 2;
      const tblFont = compactTbl ? metrics.tableFontSize : metrics.bodySize - 0.5;
      return (
        <ScrollView
          key={key}
          horizontal
          showsHorizontalScrollIndicator
          style={{ marginVertical: metrics.blockGap }}
          contentContainerStyle={styles.tableScrollContent}
        >
          <View style={[styles.tableWrap, { borderColor: palette.border }]}>
            <View
              style={[
                styles.tableRow,
                {
                  backgroundColor: palette.surface2,
                  borderBottomColor: palette.border,
                  borderBottomWidth: StyleSheet.hairlineWidth,
                },
              ]}
            >
              {block.headers.map((headerSpans, colIdx) => (
                <View
                  key={`${key}-th-${colIdx}`}
                  style={[
                    styles.tableCell,
                    {
                      paddingVertical: cellPadV,
                      paddingHorizontal: cellPadH,
                      borderRightWidth: colIdx === block.headers.length - 1 ? 0 : StyleSheet.hairlineWidth,
                      borderRightColor: palette.border,
                    },
                  ]}
                >
                  <Text
                    selectable
                    style={{
                      fontSize: Math.max(11, tblFont - 0.5),
                      lineHeight: Math.round(tblFont * 1.38 * 10) / 10,
                      fontWeight: "600",
                      color: palette.muted,
                      textAlign: block.alignments[colIdx] ?? "left",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {renderSpans(headerSpans, `${key}-th-${colIdx}`, palette.muted)}
                  </Text>
                </View>
              ))}
            </View>
            {block.rows.map((row, rowIdx) => (
              <View
                key={`${key}-tr-${rowIdx}`}
                style={[
                  styles.tableRow,
                  {
                    backgroundColor: rowIdx % 2 === 1 ? palette.zebraBg : "transparent",
                    borderBottomWidth: rowIdx === block.rows.length - 1 ? 0 : StyleSheet.hairlineWidth,
                    borderBottomColor: palette.border,
                  },
                ]}
              >
                {row.map((cellSpans, colIdx) => (
                  <View
                    key={`${key}-td-${rowIdx}-${colIdx}`}
                    style={[
                      styles.tableCell,
                      {
                        paddingVertical: cellPadV,
                        paddingHorizontal: cellPadH,
                        borderRightWidth: colIdx === row.length - 1 ? 0 : StyleSheet.hairlineWidth,
                        borderRightColor: palette.border,
                      },
                    ]}
                  >
                    <Text
                      selectable
                      style={{
                        fontSize: tblFont,
                        lineHeight: Math.round(tblFont * 1.42 * 10) / 10,
                        color: palette.body,
                        textAlign: block.alignments[colIdx] ?? "left",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {renderSpans(cellSpans, `${key}-td-${rowIdx}-${colIdx}`, palette.body)}
                    </Text>
                  </View>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      );
    });

  return (
    <View testID="prism-native-dense-assistant" style={styles.root}>
      {renderBlocks(blocks, "root")}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    paddingVertical: 6,
  },
  blockquote: {
    borderLeftWidth: 3,
    borderTopRightRadius: 7,
    borderBottomRightRadius: 7,
    paddingVertical: 6,
    paddingHorizontal: 10,
  },
  listRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  listMarker: {
    minWidth: 14,
    fontWeight: "500",
  },
  listContent: {
    flex: 1,
    flexShrink: 1,
  },
  codeCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    overflow: "hidden",
  },
  codeHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  codeLang: {
    fontSize: 11,
    fontWeight: "500",
  },
  codeCopyBtn: {
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  codeCopyLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  tableScrollContent: {
    minWidth: "100%",
  },
  tableWrap: {
    minWidth: "100%",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    overflow: "hidden",
  },
  tableRow: {
    flexDirection: "row",
    alignItems: "stretch",
  },
  tableCell: {
    minWidth: 64,
    maxWidth: 240,
    flexGrow: 1,
    flexShrink: 1,
  },
});
