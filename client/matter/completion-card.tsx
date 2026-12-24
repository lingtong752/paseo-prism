import { useEffect, useMemo, useState } from "react";
import {
  usePaseo,
  useAgents,
  useTranslation,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { completionDigest } from "../../shared/matter-summary";
import { batchDurationMs } from "../../shared/matter-timing";
import type {
  SubagentBatchEntry,
  SubagentResultPayload,
} from "../../shared/matter-contracts";
import { companionIcons } from "../icons";
import { useCompanionPreferences } from "../settings";
import { isDarkTheme } from "../status/comet-border";
import { translateMatterGeneratedMessage } from "./generated-message";
import { matterMessages, type MatterTranslate } from "./messages";
import { shortenModelLabel } from "./model";
import { formatCompactElapsed } from "./execution-panel-model";
import { AgentMetadata, panelColors } from "./execution-panel-elements";
import { openMatterAgentInMainPane } from "./open-agent";

function completionSummary(entry: SubagentBatchEntry, t: MatterTranslate): string {
  const generated = translateMatterGeneratedMessage(entry.headlineMessage ?? entry.excerptMessage, t);
  // Older cards contain a raw excerpt. A heading alone often hides the actual
  // conclusion. Never replace a failure with an earlier successful reply.
  const content = entry.outcome === "failed"
    ? completionDigest(entry.headline)
    : completionDigest(entry.excerpt) || completionDigest(entry.headline);
  return completionDigest(generated) || content ||
    t(entry.outcome === "failed" ? "failedSummary" : "completedSummary");
}

type LiveMember = {
  status: string;
  attentionReason?: string | null;
  backgroundWork?: { count: number };
  pendingPermissions?: readonly unknown[];
  pendingPermission?: unknown;
  activeTurn?: { startedAt?: string | null } | null;
};

function overlapsCompletion(agent: LiveMember, finishedAt: string) {
  const started = Date.parse(agent.activeTurn?.startedAt ?? "");
  if (started > Date.parse(finishedAt)) return false;
  return agent.status === "running" || agent.status === "initializing" ||
    !!agent.backgroundWork?.count || agent.attentionReason === "permission" ||
    !!agent.pendingPermissions?.length || !!agent.pendingPermission;
}

// List snapshots on older clients expose attention, but omit activeTurn.
// Only refresh active candidates, sharing the read across historical cards.
type AgentHandle = ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>;
const pendingReads = new Map<string, ReturnType<AgentHandle["refresh"]>>();
function readMember(key: string, handle: AgentHandle) {
  let read = pendingReads.get(key);
  if (!read) {
    read = handle.refresh().finally(() => pendingReads.delete(key));
    pendingReads.set(key, read);
  }
  return read;
}

function useLiveCompletionGuard(data: SubagentResultPayload, hostId: string, enabled: boolean) {
  const paseo = usePaseo();
  const entries = useMemo(() => new Map((data.entries?.length ? data.entries : [data])
    .map(entry => [entry.agentId, entry])), [data]);
  const active = useAgents({
    hosts: [hostId],
    where: agent => {
      const entry = entries.get(agent.id);
      return enabled && !!entry && agent.hostId === hostId &&
        agent.workspaceId === (entry.workspaceId || data.workspaceId) && overlapsCompletion(agent, entry.finishedAt);
    },
  });
  const [guard, setGuard] = useState<{ key: string; hidden: boolean } | null>(null);
  const key = JSON.stringify([hostId, data.batchId, data.finishedAt,
    active.map(ref => [ref.id, entries.get(ref.id)?.finishedAt])]);
  useEffect(() => {
    if (!active.length) { setGuard(null); return; }
    let cancelled = false;
    void Promise.all(active.map(async ref => {
      const entry = entries.get(ref.id)!;
      try {
        const agent = (await readMember(ref.key, paseo.agents.ref(ref)))?.agent;
        if (agent?.id !== ref.id || agent.workspaceId !== (entry.workspaceId || data.workspaceId)) return true;
        return overlapsCompletion(agent, entry.finishedAt);
      } catch { return true; }
    })).then(results => {
      if (!cancelled) setGuard({ key, hidden: results.some(Boolean) });
    });
    return () => { cancelled = true; };
  }, [active, entries, data.workspaceId, key, paseo]);
  return active.length > 0 && (guard?.key !== key || guard.hidden);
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
  const multiple = entries.length > 1;
  const [treeExpanded, setTreeExpanded] = useState(hasFailed);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(
    entries.find(e => e.outcome === "failed")?.agentId ?? (!data.entries?.length ? entries[0].agentId : null),
  );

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
  // Older batch headers stored the longest individual duration. Rebuild the span
  // from the member timestamps when reading them too.
  const durationMs = batchDurationMs(entries);
  const durationLabel = formatCompactElapsed(durationMs);
  const ratio = t("ratio", { current: okCount, total: totalCount });

  const headerTitle = compact
    ? hasFailed ? t("batchFailedShort", { failed: failedCount }) : t("batchDoneShort")
    : hasFailed ? t("completedBatchWithErrors", { count: totalCount, failed: failedCount })
      : t("completedBatch", { count: totalCount });

  const chipText = durationLabel ? t("withDuration", { label: ratio, duration: durationLabel }) : ratio;
  const colors = panelColors(theme);

  function handleOpenChild(entry: SubagentBatchEntry) {
    const wsId = entry.workspaceId || data.workspaceId;
    if (!wsId) return;
    openMatterAgentInMainPane(client.workspaceLayout(wsId), entry.agentId);
  }

  return (
    <View style={[styles.batchCard, { backgroundColor: toneBg, borderColor: toneBorder }]}
      testID={data.entries?.length ? `matter-subagent-batch-${data.batchId || data.agentId}` :
        `matter-subagent-result-${data.agentId}`}>
      {multiple && <Pressable
        accessibilityRole="button" accessibilityState={{ expanded: treeExpanded }}
        onPress={() => setTreeExpanded(v => !v)}
        style={({ pressed }) => [styles.batchHeader, compact && styles.touch, pressed && styles.pressed]}>
        <Icon icon={hasFailed ? companionIcons.xCircle : companionIcons.checkCircle} size={14} color={accent} />
        <Text numberOfLines={1} style={[styles.title, { color: theme.colors.foreground }]}>{headerTitle}</Text>
        <View style={[styles.chipBadge, { backgroundColor: toneBg }]}>
          <Text style={[styles.chipBadgeText, { color: accent }]}>{chipText}</Text>
        </View>
        <Icon icon={treeExpanded ? companionIcons.chevronUp : companionIcons.chevronDown}
          size={13} color={theme.colors.foregroundMuted} />
      </Pressable>}
      {(!multiple || treeExpanded) && <View style={[styles.batchRows,
        multiple && { borderTopColor: toneBorder, borderTopWidth: StyleSheet.hairlineWidth }]}>
        {entries.map((entry, idx) => {
          const failure = entry.outcome === "failed";
          const rowAccent = failure ? colors.error : colors.done;
          const expanded = expandedRowId === entry.agentId;
          const model = shortenModelLabel(entry.provider, entry.model);
          const title = translateMatterGeneratedMessage(entry.titleMessage, t) ?? entry.title;
          const duration = formatCompactElapsed(entry.durationMs);
          const toggle = () => setExpandedRowId(prev => prev === entry.agentId ? null : entry.agentId);
          return (
            <View key={entry.agentId}>
              {idx < entries.length - 1 && <View pointerEvents="none" style={[styles.trunk, { backgroundColor: lineColor }]} />}
              <View style={styles.batchRow}>
                {multiple && <View style={styles.treeRail} pointerEvents="none">
                  <View style={[styles.branch, { borderColor: lineColor }]} />
                </View>}
                <Icon icon={failure ? companionIcons.xCircle : companionIcons.checkCircle} size={13} color={rowAccent} />
                <View style={styles.titleArea}>
                  <Pressable accessibilityRole="button" accessibilityLabel={t("viewSubagent", { title })}
                    testID={"matter-result-title-" + entry.agentId}
                    disabled={!entry.workspaceId && !data.workspaceId} onPress={() => handleOpenChild(entry)}
                    style={[styles.titleLink, compact && styles.touch]}>
                    {({ pressed }) => <Text numberOfLines={compact ? 2 : 1} style={[styles.batchRowTitle,
                      compact && styles.compactTitle,
                      { color: pressed ? colors.running : colors.text }]}>{title}</Text>}
                  </Pressable>
                </View>
                {!compact && !!model && <AgentMetadata model={model} colors={colors} />}
                <Text style={[styles.batchRowMeta, { color: rowAccent }]}>
                  {failure ? t("failed") : duration || t("completed")}
                </Text>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
                  accessibilityLabel={t(expanded ? "collapseCompletedSubagent" : "expandCompletedSubagent", { title })}
                  testID={"matter-result-summary-" + entry.agentId} onPress={toggle}
                  style={({ pressed }) => [styles.summaryAction, compact && styles.touch, pressed && styles.pressed]}>
                  <Text style={[styles.summaryLabel, { color: expanded ? rowAccent : colors.muted }]}>
                    {t(expanded ? "collapse" : "completionSummary")}
                  </Text>
                  <Icon icon={expanded ? companionIcons.chevronUp : companionIcons.chevronDown}
                    size={11} color={expanded ? rowAccent : colors.muted} />
                </Pressable>
              </View>
              {expanded && <View style={[styles.digest, { marginLeft: multiple ? 24 : 6, borderLeftColor: rowAccent }]}>
                <Text selectable numberOfLines={compact ? 3 : 2}
                  style={[styles.digestText, { color: failure ? colors.error : colors.text }]}>
                  {completionSummary(entry, t)}
                </Text>
                {compact && !!model && <View style={styles.detailMeta}>
                  <AgentMetadata model={model} colors={colors} wrap />
                </View>}
              </View>}
            </View>
          );
        })}
      </View>}
    </View>
  );
}

export function createSubagentResultCard(client: PluginClientContext) {
  return function SubagentResultCard({ item, host, theme, layout }: PluginTimelineItemProps<SubagentResultPayload>) {
    const preferences = useCompanionPreferences();
    const data = item.data;
    const entries = data.entries?.length ? data.entries : [data];
    const failed = entries.some(entry => entry.outcome === "failed");
    const liveActive = useLiveCompletionGuard(data, host.id, preferences.enableMatterBoard && !failed);
    if (!preferences.enableMatterBoard || (!failed && liveActive)) return null;
    return <BatchTreeCard key={data.batchId ?? data.finishedAt} client={client} data={data}
      entries={entries} theme={theme} compact={layout.compact} />;
  };
}

const styles = StyleSheet.create({
  batchCard: { borderRadius: 11, borderWidth: 1, overflow: "hidden", marginVertical: 3 },
  batchHeader: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 11, minHeight: 34 },
  title: { flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: "600" },
  chipBadge: { paddingHorizontal: 7, paddingVertical: 1.5, borderRadius: 999, flexShrink: 0 },
  chipBadgeText: { fontSize: 10.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  batchRows: { paddingHorizontal: 9, paddingVertical: 2 },
  batchRow: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 30 },
  treeRail: { width: 13, alignSelf: "stretch", flexShrink: 0 },
  branch: { position: "absolute", left: 4, top: 0, bottom: "50%", width: 9, borderLeftWidth: 1,
    borderBottomWidth: 1, borderBottomLeftRadius: 4 },
  trunk: { position: "absolute", left: 4, top: 0, bottom: 0, width: 1 },
  titleArea: { flex: 1, minWidth: 0, flexDirection: "row" },
  titleLink: { minWidth: 0, flexShrink: 1, justifyContent: "center", minHeight: 30 },
  batchRowTitle: { fontSize: 12.5, fontWeight: "500", minWidth: 0 },
  compactTitle: { fontSize: 11.5, lineHeight: 16 },
  batchRowMeta: { fontSize: 11, fontWeight: "500", fontVariant: ["tabular-nums"], flexShrink: 0 },
  summaryAction: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 3,
    minHeight: 30, minWidth: 44 },
  summaryLabel: { fontSize: 11, fontWeight: "500" },
  touch: { minHeight: 44 },
  pressed: { opacity: 0.68 },
  digest: { borderLeftWidth: 2, paddingLeft: 9, paddingRight: 5, marginBottom: 7, marginTop: 1, gap: 3 },
  digestText: { fontSize: 12, lineHeight: 18 },
  detailMeta: { flexDirection: "row" },
});
