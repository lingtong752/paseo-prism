import { useEffect, useMemo, useState } from "react";
import {
  useAgent,
  usePaseo,
  useAgents,
  useTranslation,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { completionDigest } from "../../shared/matter-summary";
import { batchDurationMs } from "../../shared/matter-timing";
import type {
  DeliverableEvidence,
  DeliveryResult,
  MatterAcceptanceSummary,
  SubagentBatchEntry,
  SubagentResultPayload,
  VerificationStatus,
} from "../../shared/matter-contracts";
import { MATTER_PANEL_ID } from "../../shared/matter-contracts";
import { companionIcons } from "../icons";
import { useCompanionPreferences } from "../settings";
import { isDarkTheme } from "../status/comet-border";
import { translateMatterGeneratedMessage } from "./generated-message";
import { matterMessages, type MatterTranslate } from "./messages";
import { shortenModelLabel } from "./model";
import { formatCompactElapsed } from "./execution-panel-model";
import { AgentMetadata, panelColors } from "./execution-panel-elements";
import { openMatterAgentFromClient, openMatterAgentInMainPane } from "./open-agent";

type EvidenceAwareEntry = SubagentBatchEntry & {
  readonly evidence?: DeliverableEvidence;
};

type EvidenceAwarePayload = SubagentResultPayload & {
  readonly evidence?: DeliverableEvidence;
  readonly results?: readonly DeliveryResult[];
  readonly acceptance?: MatterAcceptanceSummary;
};

export interface SummarizedCompletionEvidence {
  readonly verificationStatus: VerificationStatus;
  readonly changedFiles: readonly string[];
  readonly changedFileCount: number;
  readonly testSummary: string | null;
  readonly returnedCount: number;
}

export function summarizeDeliverableEvidence(input: {
  readonly evidence?: DeliverableEvidence;
  readonly results?: readonly DeliveryResult[];
  readonly entries?: readonly EvidenceAwareEntry[];
  readonly acceptance?: MatterAcceptanceSummary;
}): SummarizedCompletionEvidence | null {
  const evidenceList: DeliverableEvidence[] = [];
  if (input.evidence) evidenceList.push(input.evidence);
  for (const result of input.results ?? []) {
    if (result.evidence) evidenceList.push(result.evidence);
  }
  for (const entry of input.entries ?? []) {
    if (entry.evidence) evidenceList.push(entry.evidence);
  }

  const uniqueFiles = new Set<string>();
  let hasFailed = false;
  let hasPassed = false;
  let failedSummary: string | null = null;
  let firstSummary: string | null = null;

  for (const ev of evidenceList) {
    for (const filePath of ev.changedFiles ?? []) {
      const trimmed = filePath.trim();
      if (trimmed) uniqueFiles.add(trimmed);
    }
    if (ev.verificationStatus === "failed") hasFailed = true;
    else if (ev.verificationStatus === "passed") hasPassed = true;
    const summary = ev.testSummary?.trim() || null;
    if (summary) {
      if (!firstSummary) firstSummary = summary;
      if (ev.verificationStatus === "failed" && !failedSummary) failedSummary = summary;
    }
  }

  const changedFiles = [...uniqueFiles];
  const changedFileCount = Math.max(changedFiles.length, input.acceptance?.changedFileCount ?? 0);
  const returnedCount = Math.max(
    (input.results ?? []).filter((result) => result.acceptanceDecision === "returned").length,
    input.acceptance?.returnedCount ?? 0,
  );
  const hasAnySignal =
    evidenceList.length > 0 ||
    Boolean(input.acceptance?.verificationStatus) ||
    changedFileCount > 0 ||
    returnedCount > 0;
  if (!hasAnySignal) return null;

  const verificationStatus: VerificationStatus = hasFailed
    ? "failed"
    : hasPassed
      ? "passed"
      : input.acceptance?.verificationStatus ?? "unverified";

  return {
    verificationStatus,
    changedFiles,
    changedFileCount,
    testSummary: failedSummary ?? firstSummary,
    returnedCount,
  };
}

function CompletionEvidenceBar({
  id,
  evidence,
  expanded,
  onToggleFiles,
  colors,
  t,
  nested,
}: {
  id: string;
  evidence: SummarizedCompletionEvidence;
  expanded: boolean;
  onToggleFiles: () => void;
  colors: ReturnType<typeof panelColors>;
  t: MatterTranslate;
  nested?: boolean;
}) {
  const statusTone =
    evidence.verificationStatus === "passed"
      ? {
          label: t("evidenceVerifiedPassed"),
          fg: colors.done ?? "#065f46",
          bg: (colors.marks?.done ?? "#08785b") + "1a",
        }
      : evidence.verificationStatus === "failed"
        ? {
            label: t("evidenceVerifiedFailed"),
            fg: colors.error ?? "#991b1b",
            bg: (colors.marks?.error ?? "#bd2525") + "1a",
          }
        : {
            label: t("evidenceVerifiedUnverified"),
            fg: colors.muted ?? "#535c6c",
            bg: colors.hoverBg ?? "rgba(15, 23, 42, 0.06)",
          };
  const canExpandFiles = evidence.changedFiles.length > 0;
  const fileLabel = t("evidenceChangedFiles", { count: evidence.changedFileCount });
  return (
    <View
      style={[styles.evidenceBlock, nested && styles.evidenceBlockNested]}
      testID={`matter-completion-evidence-${id}`}
    >
      <View style={styles.evidenceRow}>
        <View
          style={[styles.evidenceBadge, { backgroundColor: statusTone.bg }]}
          testID={`matter-completion-evidence-status-${id}`}
        >
          <Text numberOfLines={1} style={[styles.evidenceBadgeText, { color: statusTone.fg }]}>
            {statusTone.label}
          </Text>
        </View>
        {evidence.changedFileCount > 0 ? (
          canExpandFiles ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(expanded ? "evidenceCollapseFiles" : "evidenceExpandFiles")}
              accessibilityState={{ expanded }}
              hitSlop={4}
              onPress={onToggleFiles}
              style={({ pressed }) => [
                styles.evidenceFilePill,
                {
                  borderColor: colors.sep ?? "rgba(15, 23, 42, 0.12)",
                  backgroundColor: colors.hoverBg ?? "rgba(15, 23, 42, 0.05)",
                },
                pressed && styles.pressed,
              ]}
              testID={`matter-completion-evidence-files-toggle-${id}`}
            >
              <Text numberOfLines={1} style={[styles.evidenceFilePillText, { color: colors.text ?? "#18181b" }]}>
                {fileLabel}
              </Text>
            </Pressable>
          ) : (
            <View
              style={[
                styles.evidenceFilePill,
                {
                  borderColor: colors.sep ?? "rgba(15, 23, 42, 0.12)",
                  backgroundColor: colors.hoverBg ?? "rgba(15, 23, 42, 0.05)",
                },
              ]}
            >
              <Text numberOfLines={1} style={[styles.evidenceFilePillText, { color: colors.muted ?? "#535c6c" }]}>
                {fileLabel}
              </Text>
            </View>
          )
        ) : null}
        {evidence.testSummary ? (
          <Text
            numberOfLines={1}
            style={[styles.evidenceSummary, { color: colors.muted ?? "#535c6c" }]}
            testID={`matter-completion-evidence-summary-${id}`}
          >
            {evidence.testSummary}
          </Text>
        ) : null}
      </View>
      {expanded && canExpandFiles ? (
        <View
          style={[styles.evidenceFilesList, { borderLeftColor: colors.sep ?? "rgba(15, 23, 42, 0.12)" }]}
          testID={`matter-completion-evidence-files-list-${id}`}
        >
          {evidence.changedFiles.map((filePath) => (
            <Text
              key={filePath}
              selectable
              numberOfLines={1}
              style={[styles.evidenceFilePath, { color: colors.muted ?? "#535c6c" }]}
            >
              {filePath}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function openCompletionChildAgent(
  client: PluginClientContext,
  targetAgentId: string,
  targetWorkspaceId: string,
  currentWorkspaceId: string,
  onError?: () => void,
): void {
  if (typeof openMatterAgentFromClient === "function") {
    openMatterAgentFromClient(client, {
      targetAgentId,
      targetWorkspaceId,
      currentWorkspaceId,
      ...(onError ? { onError } : {}),
    });
    return;
  }
  try {
    openMatterAgentInMainPane(client.workspaceLayout(targetWorkspaceId), targetAgentId);
  } catch {
    onError?.();
  }
}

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
  currentWorkspaceId,
  onRetry,
  onOpenBoard,
  retryingIds,
}: {
  client: PluginClientContext;
  data: EvidenceAwarePayload;
  entries: readonly EvidenceAwareEntry[];
  theme: PluginTimelineItemProps<SubagentResultPayload>["theme"];
  compact: boolean;
  currentWorkspaceId?: string;
  onRetry?: (entry: SubagentBatchEntry, title: string) => void;
  onOpenBoard?: () => void;
  retryingIds?: ReadonlySet<string>;
}) {
  const { t } = useTranslation(matterMessages);
  const toast = typeof useToast === "function" ? useToast() : undefined;
  const failedCount = entries.filter((e) => e.outcome === "failed").length;
  const hasFailed = failedCount > 0;
  const multiple = entries.length > 1;
  const [treeExpanded, setTreeExpanded] = useState(hasFailed);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(
    entries.find(e => e.outcome === "failed")?.agentId ?? (!data.entries?.length ? entries[0].agentId : null),
  );
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [expandedEvidenceIds, setExpandedEvidenceIds] = useState<Record<string, boolean>>({});

  const dark = isDarkTheme(theme);
  const neutralHoverBg = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.06)";
  const accentHoverBg = dark ? "rgba(129, 140, 248, 0.16)" : "rgba(67, 56, 202, 0.09)";
  const sepColor = theme.colors.border ?? (dark ? "rgba(255, 255, 255, 0.12)" : "rgba(15, 23, 42, 0.10)");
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
  // Older batch headers stored the longest individual duration. Rebuild the span
  // from the member timestamps when reading them too.
  const durationMs = batchDurationMs(entries);
  const durationLabel = formatCompactElapsed(durationMs);

  const headerTitle = compact
    ? hasFailed ? t("batchFailedShort", { failed: failedCount }) : t("batchDoneShort", { count: totalCount })
    : hasFailed ? t("completedBatchWithErrors", { count: totalCount, failed: failedCount })
      : t("completedBatch", { count: totalCount });

  const hasHeaderExtra = Boolean(durationLabel || onOpenBoard);
  const colors = panelColors(theme);
  const batchEvidence = summarizeDeliverableEvidence({
    evidence: data.evidence,
    results: data.results,
    entries,
    acceptance: data.acceptance,
  });
  const toggleEvidenceFiles = (evidenceKey: string) => {
    setExpandedEvidenceIds((prev) => ({ ...prev, [evidenceKey]: !prev[evidenceKey] }));
  };
  const resultsByAgentId = new Map<string, DeliveryResult[]>();
  for (const result of data.results ?? []) {
    const list = resultsByAgentId.get(result.agentId);
    if (list) list.push(result);
    else resultsByAgentId.set(result.agentId, [result]);
  }

  function handleOpenChild(entry: SubagentBatchEntry) {
    const wsId = entry.workspaceId || data.workspaceId;
    if (!wsId) return;
    openCompletionChildAgent(
      client,
      entry.agentId,
      wsId,
      currentWorkspaceId || data.workspaceId || wsId,
      () => toast?.error?.(t("openAgentError")),
    );
  }

  return (
    <View style={[styles.batchCard, { backgroundColor: toneBg, borderColor: toneBorder }]}
      testID={data.entries?.length ? `matter-subagent-batch-${data.batchId || data.agentId}` :
        `matter-subagent-result-${data.agentId}`}>
      {multiple && (
        <View style={[styles.batchHeader, compact && styles.batchHeaderCompact]}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: treeExpanded }}
            onPress={() => setTreeExpanded(v => !v)}
            hitSlop={compact ? 5 : undefined}
            style={({ pressed }) => [styles.batchHeaderMain, compact && styles.touch, pressed && styles.pressed]}
          >
            <Icon icon={hasFailed ? companionIcons.xCircle : companionIcons.checkCircle} size={14} color={accent} />
            <Text numberOfLines={1} style={[styles.title, { color: theme.colors.foreground }]}>{headerTitle}</Text>
          </Pressable>
          <View style={styles.hdrRight}>
            {durationLabel ? (
              <Text numberOfLines={1} style={[styles.headerDuration, { color: accent }]}>{durationLabel}</Text>
            ) : null}
            {onOpenBoard && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("viewBoard")}
                onPress={onOpenBoard}
                hitSlop={compact ? 5 : undefined}
                onHoverIn={() => setHoveredKey("board")}
                onHoverOut={() => setHoveredKey(prev => (prev === "board" ? null : prev))}
                style={({ pressed }) => [
                  styles.hdrActionBtn,
                  compact && styles.touchAction,
                  hoveredKey === "board" && { backgroundColor: accentHoverBg },
                  pressed && styles.pressed,
                ]}
                testID="matter-result-open-board"
              >
                <Text style={[styles.summaryLabel, { color: colors.running }]}>{t("viewBoard")}</Text>
              </Pressable>
            )}
            {hasHeaderExtra ? (
              <View pointerEvents="none" style={[styles.hdrSep, { backgroundColor: sepColor }]} />
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: treeExpanded }}
              onPress={() => setTreeExpanded(v => !v)}
              hitSlop={compact ? 5 : undefined}
              onHoverIn={() => setHoveredKey("collapse")}
              onHoverOut={() => setHoveredKey(prev => (prev === "collapse" ? null : prev))}
              style={({ pressed }) => [
                styles.hdrCollapseBtn,
                compact && styles.touchAction,
                hoveredKey === "collapse" && { backgroundColor: neutralHoverBg },
                pressed && styles.pressed,
              ]}
              testID="matter-batch-toggle"
            >
              <Text style={[styles.summaryLabel, { color: hoveredKey === "collapse" ? colors.text : colors.muted }]}>
                {t(treeExpanded ? "panelCollapse" : "panelExpand")}
              </Text>
              <Icon
                icon={treeExpanded ? companionIcons.chevronUp : companionIcons.chevronDown}
                size={12}
                color={hoveredKey === "collapse" ? colors.text : colors.muted}
              />
            </Pressable>
          </View>
        </View>
      )}
      {batchEvidence && (
        <View style={[styles.batchEvidenceWrap, multiple && { borderTopColor: toneBorder, borderTopWidth: StyleSheet.hairlineWidth }]}>
          <CompletionEvidenceBar
            id={data.batchId || data.agentId || "batch"}
            evidence={batchEvidence}
            expanded={Boolean(expandedEvidenceIds["__batch__"])}
            onToggleFiles={() => toggleEvidenceFiles("__batch__")}
            colors={colors}
            t={t}
          />
        </View>
      )}
      {(!multiple || treeExpanded) && <View style={[styles.batchRows,
        compact && styles.batchRowsCompact,
        multiple && { borderTopColor: toneBorder, borderTopWidth: StyleSheet.hairlineWidth }]}>
        {entries.map((entry, idx) => {
          const canceled = entry.turnOutcome === "canceled";
          const failure = entry.outcome === "failed" && !canceled;
          const rowAccent = failure ? colors.error : canceled ? colors.stopped : colors.done;
          const expanded = expandedRowId === entry.agentId;
          const model = shortenModelLabel(entry.provider, entry.model);
          const title = translateMatterGeneratedMessage(entry.titleMessage, t) ?? entry.title;
          const duration = formatCompactElapsed(entry.durationMs);
          const toggle = () => setExpandedRowId(prev => prev === entry.agentId ? null : entry.agentId);
          const entryEvidence = multiple
            ? summarizeDeliverableEvidence({
                evidence: entry.evidence,
                results: resultsByAgentId.get(entry.agentId),
              })
            : null;
          return (
            <View key={entry.agentId}>
              {idx < entries.length - 1 && <View pointerEvents="none" style={[styles.trunk, { backgroundColor: lineColor }]} />}
              <View style={styles.batchRow}>
                {multiple && <View style={styles.treeRail} pointerEvents="none">
                  <View style={[styles.branch, { borderColor: lineColor }]} />
                </View>}
                <Icon icon={failure ? companionIcons.xCircle : canceled ? companionIcons.stop : companionIcons.checkCircle} size={13} color={rowAccent} />
                <View style={styles.titleArea}>
                  <Pressable accessibilityRole="button" accessibilityLabel={t("viewSubagent", { title })}
                    testID={"matter-result-title-" + entry.agentId}
                    hitSlop={compact ? 5 : undefined}
                    disabled={!entry.workspaceId && !data.workspaceId} onPress={() => handleOpenChild(entry)}
                    style={[styles.titleLink, compact && styles.touch]}>
                    {({ pressed }) => <Text numberOfLines={compact ? 2 : 1} style={[styles.batchRowTitle,
                      compact && styles.compactTitle,
                      { color: pressed ? colors.running : colors.text }]}>{title}</Text>}
                  </Pressable>
                </View>
                {!compact && !!model && <AgentMetadata model={model} colors={colors} />}
                <Text style={[styles.batchRowMeta, { color: rowAccent }]}>
                  {failure ? t("failed") : canceled ? t("panelStopped") : duration || t("completed")}
                </Text>
                {(failure || canceled) && onRetry && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("retryFailed")}
                    hitSlop={compact ? 5 : undefined}
                    disabled={Boolean(retryingIds?.has(entry.agentId))}
                    onPress={() => onRetry(entry, title)}
                    onHoverIn={() => setHoveredKey("retry:" + entry.agentId)}
                    onHoverOut={() => setHoveredKey(prev => (prev === "retry:" + entry.agentId ? null : prev))}
                    style={({ pressed }) => [
                      styles.retryAction,
                      compact && styles.touch,
                      hoveredKey === "retry:" + entry.agentId && !retryingIds?.has(entry.agentId) && { backgroundColor: accentHoverBg },
                      (pressed || retryingIds?.has(entry.agentId)) && styles.pressed,
                    ]}
                    testID={"matter-result-retry-" + entry.agentId}
                  >
                    <Text style={[styles.summaryLabel, { color: colors.running }]}>
                      {t("retryFailed")}
                    </Text>
                  </Pressable>
                )}
                {!multiple && onOpenBoard && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("viewBoard")}
                    hitSlop={compact ? 5 : undefined}
                    onPress={onOpenBoard}
                    onHoverIn={() => setHoveredKey("board")}
                    onHoverOut={() => setHoveredKey(prev => (prev === "board" ? null : prev))}
                    style={({ pressed }) => [
                      styles.hdrActionBtn,
                      compact && styles.touchAction,
                      hoveredKey === "board" && { backgroundColor: accentHoverBg },
                      pressed && styles.pressed,
                    ]}
                    testID="matter-result-open-board"
                  >
                    <Text style={[styles.summaryLabel, { color: colors.running }]}>{t("viewBoard")}</Text>
                  </Pressable>
                )}
                {!multiple && (
                  <View pointerEvents="none" style={[styles.hdrSep, { backgroundColor: sepColor }]} />
                )}
                <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
                  accessibilityLabel={t(expanded ? "collapseCompletedSubagent" : "expandCompletedSubagent", { title })}
                  hitSlop={compact ? 5 : undefined}
                  testID={"matter-result-summary-" + entry.agentId} onPress={toggle}
                  onHoverIn={() => setHoveredKey("sum:" + entry.agentId)}
                  onHoverOut={() => setHoveredKey(prev => (prev === "sum:" + entry.agentId ? null : prev))}
                  style={({ pressed }) => [
                    styles.summaryAction,
                    compact && styles.touch,
                    hoveredKey === "sum:" + entry.agentId && { backgroundColor: neutralHoverBg },
                    pressed && styles.pressed,
                  ]}>
                  <Text style={[styles.summaryLabel, { color: expanded ? rowAccent : hoveredKey === "sum:" + entry.agentId ? colors.text : colors.muted }]}>
                    {t(expanded ? "collapse" : "completionSummary")}
                  </Text>
                  <Icon icon={expanded ? companionIcons.chevronUp : companionIcons.chevronDown}
                    size={11} color={expanded ? rowAccent : hoveredKey === "sum:" + entry.agentId ? colors.text : colors.muted} />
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
                {entryEvidence && (
                  <CompletionEvidenceBar
                    id={entry.agentId}
                    evidence={entryEvidence}
                    expanded={Boolean(expandedEvidenceIds[entry.agentId])}
                    onToggleFiles={() => toggleEvidenceFiles(entry.agentId)}
                    colors={colors}
                    t={t}
                    nested
                  />
                )}
              </View>}
            </View>
          );
        })}
      </View>}
    </View>
  );
}

export function createSubagentResultCard(client: PluginClientContext) {
  return function SubagentResultCard({ agentId, item, host, theme, layout }: PluginTimelineItemProps<SubagentResultPayload>) {
    const preferences = useCompanionPreferences();
    const { t } = useTranslation(matterMessages);
    const paseo = usePaseo();
    const toast = typeof useToast === "function" ? useToast() : undefined;
    const [retryingIds, setRetryingIds] = useState<Set<string>>(() => new Set());
    const agentWorkspaceId = typeof useAgent === "function"
      ? useAgent(agentId, (agent) => agent?.workspaceId)
      : undefined;
    const data = item.data;
    const entries = data.entries?.length ? data.entries : [data];
    const failed = entries.some(entry => entry.outcome === "failed");
    const liveActive = useLiveCompletionGuard(data, host.id, preferences.enableMatterBoard && !failed);
    if (!preferences.enableMatterBoard || (!failed && liveActive)) return null;
    const boardWsId = agentWorkspaceId || data.workspaceId || entries[0]?.workspaceId;
    const handleOpenBoard = boardWsId
      ? () => {
          try {
            const wsLayout = client.workspaceLayout(boardWsId);
            wsLayout.open({ panelId: MATTER_PANEL_ID }, { placement: { type: "explorer" } });
            wsLayout.explorer.show();
          } catch {
            // Ignore if workspace layout is unavailable.
          }
        }
      : undefined;
    const handleRetry = (entry: SubagentBatchEntry, title: string) => {
      if (retryingIds.has(entry.agentId)) return;
      setRetryingIds((prev) => new Set(prev).add(entry.agentId));
      void (async () => {
        try {
          const handle = paseo.agents.ref({ hostId: host.id, id: entry.agentId } as Parameters<typeof paseo.agents.ref>[0]);
          await handle.send(t("retryPrompt"));
          toast?.show?.(t("retriedSubagent", { title }), { variant: "info" });
        } catch {
          toast?.error?.(t("retrySubagentError", { title }));
        } finally {
          setRetryingIds((prev) => {
            const next = new Set(prev);
            next.delete(entry.agentId);
            return next;
          });
        }
      })();
    };
    return (
      <BatchTreeCard
        key={data.batchId ?? data.finishedAt}
        client={client}
        data={data}
        entries={entries}
        theme={theme}
        compact={layout.compact}
        currentWorkspaceId={agentWorkspaceId || data.workspaceId || ""}
        onRetry={handleRetry}
        onOpenBoard={handleOpenBoard}
        retryingIds={retryingIds}
      />
    );
  };
}

const styles = StyleSheet.create({
  batchCard: { borderRadius: 11, borderWidth: 1, overflow: "hidden", marginVertical: 3 },
  batchHeader: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 11, minHeight: 34 },
  batchHeaderCompact: { paddingHorizontal: 9, minHeight: 34 },
  batchHeaderMain: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, minHeight: 34 },
  hdrRight: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 },
  hdrSep: { width: 1, height: 12, opacity: 0.85, flexShrink: 0 },
  hdrActionBtn: { height: 24, paddingHorizontal: 7, borderRadius: 6, justifyContent: "center", alignItems: "center", flexShrink: 0 },
  hdrCollapseBtn: { height: 24, paddingLeft: 6, paddingRight: 5, borderRadius: 6, flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 },
  title: { flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: "600" },
  headerDuration: { fontSize: 11, fontWeight: "500", fontVariant: ["tabular-nums"], flexShrink: 0 },
  batchRows: { paddingHorizontal: 9, paddingVertical: 2 },
  batchRowsCompact: { paddingHorizontal: 7, paddingVertical: 1 },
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
    height: 24, paddingLeft: 6, paddingRight: 5, borderRadius: 6, flexShrink: 0 },
  retryAction: { justifyContent: "center", alignItems: "center", paddingHorizontal: 7, height: 24, borderRadius: 6, flexShrink: 0 },
  summaryLabel: { fontSize: 11, fontWeight: "500" },
  touch: { minHeight: 34 },
  touchAction: { height: 30, minHeight: 30, paddingHorizontal: 6 },
  pressed: { opacity: 0.68 },
  digest: { borderLeftWidth: 2, paddingLeft: 9, paddingRight: 5, marginBottom: 5, marginTop: 1, gap: 3 },
  digestText: { fontSize: 12, lineHeight: 18 },
  detailMeta: { flexDirection: "row" },
  batchEvidenceWrap: { paddingHorizontal: 10, paddingVertical: 4 },
  evidenceBlock: { gap: 3 },
  evidenceBlockNested: { marginTop: 2 },
  evidenceRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 },
  evidenceBadge: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, flexShrink: 0 },
  evidenceBadgeText: { fontSize: 10, lineHeight: 14, fontWeight: "600" },
  evidenceFilePill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  evidenceFilePillText: { fontSize: 10, lineHeight: 14, fontWeight: "500", fontVariant: ["tabular-nums"] },
  evidenceSummary: { flex: 1, minWidth: 80, fontSize: 11, lineHeight: 15 },
  evidenceFilesList: { borderLeftWidth: 2, paddingLeft: 7, gap: 1.5, marginTop: 1 },
  evidenceFilePath: { fontSize: 10.5, lineHeight: 14 },
});
