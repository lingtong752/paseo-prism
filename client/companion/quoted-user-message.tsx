import { useState } from "react";
import { useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { QuotedUserMessagePayload } from "../../shared/contracts";
import { companionIcons } from "../icons";
import { companionMessages } from "./messages";

function QuoteBlock({
  quote,
  note,
  theme,
}: {
  quote: string;
  note?: string;
  theme: PluginTimelineItemProps<QuotedUserMessagePayload>["theme"];
}) {
  const { t } = useTranslation(companionMessages);
  const [expanded, setExpanded] = useState(false);
  const isLong = quote.length > 90 || quote.includes("\n");

  return (
    <Pressable
      disabled={!isLong}
      onPress={() => setExpanded((prev) => !prev)}
      accessibilityRole={isLong ? "button" : undefined}
      accessibilityLabel={isLong ? t(expanded ? "collapseQuote" : "expandQuote") : undefined}
      style={({ pressed }) => [
        styles.quoteCard,
        {
          backgroundColor: theme.colors.surface0,
          borderLeftColor: theme.colors.accent,
          borderColor: theme.colors.border,
          opacity: pressed && isLong ? 0.85 : 1,
        },
      ]}
      testID="companion-quoted-block"
    >
      <View style={styles.quoteHeader}>
        <View style={styles.quoteTitleRow}>
          <Icon icon={companionIcons.quote} size={12} color={theme.colors.accent} />
          <Text style={[styles.quoteTag, { color: theme.colors.accent }]}>
            {t(note ? "annotatedQuote" : "quoteExcerpt")}
          </Text>
        </View>
        {isLong ? (
          <Text style={[styles.expandHint, { color: theme.colors.foregroundMuted }]}>
            {t(expanded ? "collapse" : "expand")}
          </Text>
        ) : null}
      </View>

      <Text
        selectable
        numberOfLines={expanded ? undefined : 2}
        style={[styles.quoteText, { color: theme.colors.foregroundMuted }]}
      >
        {quote}
      </Text>

      {note ? (
        <View style={[styles.noteRow, { borderTopColor: theme.colors.border }]}>
          <Text style={[styles.noteLabel, { color: theme.colors.accent }]}>{t("note")}</Text>
          <Text selectable style={[styles.noteText, { color: theme.colors.foreground }]}>
            {note}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}

export function QuotedUserMessageCard({
  item,
  theme,
}: PluginTimelineItemProps<QuotedUserMessagePayload>) {
  const { quotes, body } = item.data;

  return (
    <View style={styles.outer} testID="companion-quoted-user-message">
      <View
        style={[
          styles.bubble,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.quotesStack}>
          {quotes.map((entry, idx) => (
            <QuoteBlock key={`${idx}-${entry.quote.slice(0, 16)}`} quote={entry.quote} note={entry.note} theme={theme} />
          ))}
        </View>
        {body ? (
          <Text selectable style={[styles.bodyText, { color: theme.colors.foreground }]}>
            {body}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  outer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    marginTop: 10,
    marginBottom: 8,
  },
  bubble: {
    maxWidth: "90%",
    minWidth: 0,
    flexShrink: 1,
    borderRadius: 16,
    borderTopRightRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 13,
    paddingVertical: 10,
    gap: 8,
  },
  quotesStack: {
    gap: 6,
  },
  quoteCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 3,
    borderRadius: 8,
    borderTopLeftRadius: 3,
    borderBottomLeftRadius: 3,
    paddingHorizontal: 9,
    paddingVertical: 6,
    gap: 4,
  },
  quoteHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  quoteTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  quoteTag: {
    fontSize: 11,
    fontWeight: "600",
  },
  expandHint: {
    fontSize: 11,
  },
  quoteText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  noteRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    paddingTop: 5,
    marginTop: 2,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  noteLabel: {
    fontSize: 11,
    fontWeight: "600",
    marginTop: 1,
  },
  noteText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 18,
  },
  bodyText: {
    fontSize: 14,
    lineHeight: 21,
  },
});
