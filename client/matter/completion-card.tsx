import { useMemo, useState } from "react";
import {
  useAgent,
  useAgents,
  useTranslation,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type {
  SubagentBatchEntry,
  SubagentResultPayload,
} from "../../shared/matter-contracts";
import { companionIcons } from "../icons";
import { useCompanionPreferences } from "../settings";
import { isDarkTheme } from "../status/comet-border";
import { translateMatterGeneratedMessage } from "./generated-message";
import { matterMessages, type MatterTranslate } from "./messages";
import { formatElapsed, shortenModelLabel } from "./model";
import { openMatterAgentInMainPane } from "./open-agent";

function completionSummary(
  result: SubagentResultPayload | SubagentBatchEntry,
  expanded: boolean,
  t: MatterTranslate,
): string {
  const headline = translateMatterGeneratedMessage(result.headlineMessage, t) ?? result.headline;
  return expanded
    ? (translateMatterGeneratedMessage(result.excerptMessage, t) ?? result.excerpt) || headline
    : headline;
}

function BatchTreeCard({
  client,
  data,
  entries,
  theme,
  compact,
}: {
  client: PluginClientContext;
  data: SubagentResultPayload;
  entries: readonly SubagentBatchEntry[];
  theme: PluginTimelineItemProps<SubagentResultPayload>["theme"];
  compact: boolean;
}) {
  const { t } = useTranslation(matterMessages);
  const failedCount = entries.filter((e) => e.outcome === "failed").length;
  const hasFailed = failedCount > 0;
  // Scheme A: default collapsed to 1 clean row when all succeeded; auto-expanded if any failed.
  const [treeExpanded, setTreeExpanded] = useState(hasFailed);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(
    hasFailed ? entries.find((e) => e.outcome === "failed")?.agentId ?? null : null,
  );

  const entryIds = useMemo(() => new Set(entries.map((e) => e.agentId)), [entries]);

  // Live guard: if any member of this batch resumes running, yield to the live bottom tree.
  const runningMembers = useAgents({
    where: (candidate) => {
      if (!entryIds.has(candidate.id)) return false;
      return (
        candidate.status === "running" ||
        candidate.status === "initializing" ||
        (candidate.backgroundWork?.count ?? 0) > 0
      );
    },
  });

  if (!hasFailed && runningMembers.length > 0) return null;

  const dark = isDarkTheme(theme);
  const toneBg = hasFailed
    ? dark
      ? "rgba(248, 113, 113, 0.11)"
      : "rgba(220, 38, 38, 0.055)"
    : dark
      ? "rgba(34, 197, 94, 0.09)"
      : "rgba(22, 163, 74, 0.055)";
  const toneBorder = hasFailed
    ? dark
      ? "rgba(248, 113, 113, 0.28)"
      : "rgba(220, 38, 38, 0.20)"
    : dark
      ? "rgba(34, 197, 94, 0.24)"
      : "rgba(22, 163, 74, 0.18)";
  const accent = hasFailed ? theme.colors.statusDanger : theme.colors.statusSuccess;
  const lineColor = dark ? "rgba(255, 255, 255, 0.14)" : "rgba(24, 24, 27, 0.13)";

  const totalCount = entries.length;
  const okCount = totalCount - failedCount;
  const maxDurationMs =
    data.durationMs ??
    entries.reduce((max, e) => Math.max(max, e.durationMs ?? 0), 0);
  const durationLabel = maxDurationMs > 0 ? formatElapsed(maxDurationMs, t) : "";
  const ratio = t("ratio", { current: okCount, total: totalCount });

  const headerTitle =
    totalCount === 1
      ? translateMatterGeneratedMessage(entries[0].titleMessage, t) ?? entries[0].title
      : hasFailed
        ? t("completedBatchWithErrors", { count: totalCount, failed: failedCount })
        : t("completedBatch", { count: totalCount });

  const chipText =
    totalCount > 1
      ? durationLabel
        ? t("withDuration", { label: ratio, duration: durationLabel })
        : ratio
      : durationLabel || t(hasFailed ? "failed" : "completed");

  function handleOpenChild(entry: SubagentBatchEntry) {
    const wsId = entry.workspaceId || data.workspaceId;
    if (!wsId) return;
    openMatterAgentInMainPane(client.workspaceLayout(wsId), entry.agentId);
  }

  return (
    <View
      style={[
        styles.batchCard,
        {
          backgroundColor: toneBg,
          borderColor: toneBorder,
        },
      ]}
      testID={`matter-subagent-batch-${data.batchId || data.agentId}`}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: treeExpanded }}
        onPress={() => setTreeExpanded((v) => !v)}
        style={styles.batchHeader}
      >
        <View style={styles.batchHeaderLeft}>
          <Icon
            icon={hasFailed ? companionIcons.xCircle : companionIcons.checkCircle}
            size={14}
            color={accent}
          />
          <Text numberOfLines={1} style={[styles.title, { color: theme.colors.foreground }]}>
            {headerTitle}
          </Text>
          <View
            style={[
              styles.chipBadge,
              {
                backgroundColor: hasFailed
                  ? dark
                    ? "rgba(248, 113, 113, 0.16)"
                    : "rgba(220, 38, 38, 0.10)"
                  : dark
                    ? "rgba(34, 197, 94, 0.16)"
                    : "rgba(22, 163, 74, 0.10)",
              },
            ]}
          >
            <Text style={[styles.chipBadgeText, { color: accent }]}>{chipText}</Text>
          </View>
        </View>
        <Icon
          icon={treeExpanded ? companionIcons.chevronUp : companionIcons.chevronDown}
          size={13}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>

      {treeExpanded ? (
        <>
          <View
            style={[
              styles.batchBar,
              {
                backgroundColor: hasFailed
                  ? dark
                    ? "rgba(248, 113, 113, 0.35)"
                    : "rgba(220, 38, 38, 0.28)"
                  : dark
                    ? "rgba(34, 197, 94, 0.35)"
                    : "rgba(22, 163, 74, 0.28)",
              },
            ]}
          />
          <View style={styles.batchRows}>
            {entries.map((entry, idx) => {
              const isLast = idx === entries.length - 1;
              const isEntryFailed = entry.outcome === "failed";
              const rowAccent = isEntryFailed
                ? theme.colors.statusDanger
                : theme.colors.statusSuccess;
              const isRowExpanded =
                entries.length === 1 ? true : expandedRowId === entry.agentId;
              const entryDur =
                entry.durationMs && entry.durationMs > 0
                  ? formatElapsed(entry.durationMs, t)
                  : "";
              const modelTag = shortenModelLabel(entry.provider, entry.model);

              return (
                <View key={entry.agentId}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={entries.length > 1 ? { expanded: isRowExpanded } : undefined}
                    onPress={() => {
                      if (entries.length === 1) {
                        handleOpenChild(entry);
                      } else {
                        setExpandedRowId((prev) =>
                          prev === entry.agentId ? null : entry.agentId,
                        );
                      }
                    }}
                    style={({ pressed }) => [
                      styles.batchRow,
                      { opacity: pressed ? 0.72 : 1 },
                    ]}
                  >
                    <View style={styles.treeRail} pointerEvents="none">
                      <View style={[styles.railVertTop, { backgroundColor: lineColor }]} />
                      {!isLast || isRowExpanded ? (
                        <View style={[styles.railVertBottom, { backgroundColor: lineColor }]} />
                      ) : null}
                      <View
                        style={[
                          styles.railCurve,
                          { borderLeftColor: lineColor, borderBottomColor: lineColor },
                        ]}
                      />
                    </View>
                    <Icon
                      icon={isEntryFailed ? companionIcons.xCircle : companionIcons.checkCircle}
                      size={12.5}
                      color={rowAccent}
                    />
                    <Text
                      numberOfLines={1}
                      style={[styles.batchRowTitle, { color: theme.colors.foreground }]}
                    >
                      {translateMatterGeneratedMessage(entry.titleMessage, t) ?? entry.title}
                    </Text>
                    {!compact && modelTag ? (
                      <View
                        style={[
                          styles.modelBadge,
                          {
                            backgroundColor: dark
                              ? "rgba(255,255,255,0.06)"
                              : "rgba(15,23,42,0.05)",
                          },
                        ]}
                      >
                        <Text style={[styles.modelText, { color: theme.colors.foregroundMuted }]}>
                          {modelTag}
                        </Text>
                      </View>
                    ) : null}
                    <Text style={[styles.batchRowMeta, { color: rowAccent }]}>
                      {isEntryFailed ? t("failed") : entryDur || t("completed")}
                    </Text>
                    {entries.length > 1 ? (
                      <Icon
                        icon={isRowExpanded ? companionIcons.chevronUp : companionIcons.chevronDown}
                        size={11}
                        color={theme.colors.foregroundMuted}
                      />
                    ) : null}
                  </Pressable>

                  {isRowExpanded ? (
                    <View
                      style={[
                        styles.rowDetailBox,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.rowDetailText,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {completionSummary(entry, true, t)}
                      </Text>
                      <View style={styles.rowDetailFooter}>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => handleOpenChild(entry)}
                          style={[
                            styles.openBtn,
                            {
                              borderColor: theme.colors.border,
                              backgroundColor: dark
                                ? "rgba(255,255,255,0.05)"
                                : "rgba(15,23,42,0.03)",
                            },
                          ]}
                        >
                          <Icon
                            icon={companionIcons.subagent}
                            size={11.5}
                            color={theme.colors.foreground}
                          />
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: "500",
                              color: theme.colors.foreground,
                            }}
                          >
                            {t("openFullSession")}
                          </Text>
                        </Pressable>
                        {compact && modelTag ? (
                          <View
                            style={[
                              styles.modelBadge,
                              {
                                backgroundColor: dark
                                  ? "rgba(255,255,255,0.06)"
                                  : "rgba(15,23,42,0.05)",
                              },
                            ]}
                          >
                            <Text style={[styles.modelText, { color: theme.colors.foregroundMuted }]}>
                              {modelTag}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        </>
      ) : null}
    </View>
  );
}

/**
 * Scheme A inline completion tree card:
 * - New batches render as ONE compact collapsed green row ("3 个子智能体已全部完成 · 3/3 ▾")
 *   that expands into the full tree with per-row conclusion summaries and session links.
 * - Legacy single-item cards (without `entries`) remain 100% backward compatible.
 */
export function createSubagentResultCard(client: PluginClientContext) {
  return function SubagentResultCard({
    item,
    theme,
    layout,
  }: PluginTimelineItemProps<SubagentResultPayload>) {
    const { t } = useTranslation(matterMessages);
    const preferences = useCompanionPreferences();
    const [expanded, setExpanded] = useState(false);
    const data = item.data;

    // Live guard for legacy single cards
    const liveActive = useAgent(data.agentId, (agent) => {
      return (
        agent.status === "running" ||
        agent.status === "initializing" ||
        (agent.backgroundWork?.count ?? 0) > 0
      );
    });

    if (!preferences.enableMatterBoard) return null;

    if (data.entries && data.entries.length > 0) {
      return (
        <BatchTreeCard
          client={client}
          data={data}
          entries={data.entries}
          theme={theme}
          compact={layout.compact}
        />
      );
    }

    const isFailed = data.outcome === "failed";
    if (!isFailed && liveActive) return null;

    const dark = isDarkTheme(theme);
    const compact = layout.compact;
    const modelTag = shortenModelLabel(data.provider, data.model);

    const toneBg = isFailed
      ? dark
        ? "rgba(248, 113, 113, 0.11)"
        : "rgba(220, 38, 38, 0.055)"
      : dark
        ? "rgba(34, 197, 94, 0.10)"
        : "rgba(22, 163, 74, 0.055)";
    const toneBorder = isFailed
      ? dark
        ? "rgba(248, 113, 113, 0.28)"
        : "rgba(220, 38, 38, 0.20)"
      : dark
        ? "rgba(34, 197, 94, 0.24)"
        : "rgba(22, 163, 74, 0.18)";
    const accent = isFailed ? theme.colors.statusDanger : theme.colors.statusSuccess;

    function handleOpenChild() {
      if (!data.workspaceId) return;
      openMatterAgentInMainPane(client.workspaceLayout(data.workspaceId), data.agentId);
    }

    return (
      <View
        style={[
          styles.card,
          {
            backgroundColor: toneBg,
            borderColor: toneBorder,
          },
        ]}
        testID={`matter-subagent-result-${data.agentId}`}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((v) => !v)}
          style={styles.topRow}
        >
          <Icon
            icon={isFailed ? companionIcons.xCircle : companionIcons.checkCircle}
            size={14}
            color={accent}
          />
          <Text numberOfLines={1} style={[styles.title, { color: theme.colors.foreground }]}>
            {translateMatterGeneratedMessage(data.titleMessage, t) ?? data.title}
          </Text>
          {!compact && modelTag ? (
            <View
              style={[
                styles.modelBadge,
                { backgroundColor: dark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.05)" },
              ]}
            >
              <Text style={[styles.modelText, { color: theme.colors.foregroundMuted }]}>{modelTag}</Text>
            </View>
          ) : null}
          {isFailed || !compact ? (
            <Text style={[styles.statusTag, { color: accent }]}>
              {t(isFailed ? "failed" : "completed")}
            </Text>
          ) : null}
          <Icon
            icon={expanded ? companionIcons.chevronUp : companionIcons.chevronDown}
            size={12}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>

        <Text
          numberOfLines={expanded ? undefined : 2}
          style={[styles.headline, { color: theme.colors.foregroundMuted }]}
        >
          {completionSummary(data, expanded, t)}
        </Text>

        {expanded ? (
          <View style={styles.footerRow}>
            <Pressable
              accessibilityRole="button"
              onPress={handleOpenChild}
              style={[
                styles.openBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Icon icon={companionIcons.subagent} size={12} color={theme.colors.foreground} />
              <Text style={{ fontSize: 11.5, fontWeight: "500", color: theme.colors.foreground }}>
                {t("openFullSessionInMain")}
              </Text>
            </Pressable>
            {compact && modelTag ? (
              <View
                style={[
                  styles.modelBadge,
                  { backgroundColor: dark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.05)" },
                ]}
              >
                <Text style={[styles.modelText, { color: theme.colors.foregroundMuted }]}>
                  {modelTag}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };
}

const styles = StyleSheet.create({
  batchCard: {
    borderRadius: 11,
    borderWidth: 1,
    overflow: "hidden",
    marginVertical: 3,
  },
  batchHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  batchHeaderLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  chipBadge: {
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    borderRadius: 999,
    flexShrink: 0,
  },
  chipBadgeText: {
    fontSize: 10.5,
    fontWeight: "600",
  },
  batchBar: {
    height: 2,
    width: "100%",
  },
  batchRows: {
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 7,
    gap: 1,
  },
  batchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingRight: 7,
    paddingLeft: 3,
    minHeight: 28,
    borderRadius: 7,
  },
  treeRail: {
    width: 13,
    height: 28,
    position: "relative",
    flexShrink: 0,
  },
  railVertTop: {
    position: "absolute",
    left: 4,
    top: 0,
    width: 1,
    height: 11,
  },
  railVertBottom: {
    position: "absolute",
    left: 4,
    top: 14,
    bottom: 0,
    width: 1,
  },
  railCurve: {
    position: "absolute",
    left: 4,
    top: 9,
    width: 9,
    height: 6,
    borderLeftWidth: 1,
    borderBottomWidth: 1,
    borderBottomLeftRadius: 4,
  },
  batchRowTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    fontWeight: "500",
  },
  batchRowMeta: {
    fontSize: 11,
    fontWeight: "500",
    flexShrink: 0,
  },
  rowDetailBox: {
    marginLeft: 24,
    marginRight: 6,
    marginTop: 2,
    marginBottom: 5,
    paddingHorizontal: 9,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  rowDetailText: {
    fontSize: 11.5,
    lineHeight: 16.5,
  },
  rowDetailFooter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  card: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    gap: 4,
    marginVertical: 2.5,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    fontWeight: "600",
  },
  modelBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 5,
    flexShrink: 0,
  },
  modelText: {
    fontSize: 10.5,
    fontWeight: "500",
  },
  statusTag: {
    fontSize: 11,
    fontWeight: "600",
    flexShrink: 0,
  },
  headline: {
    fontSize: 12,
    lineHeight: 16.5,
    paddingLeft: 20,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingLeft: 20,
    paddingTop: 3,
  },
  openBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
