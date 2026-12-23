import { useEffect, useMemo, useRef, useState } from "react";
import {
  useAgent,
  useTranslation,
  useAgents,
  usePaseo,
  type AgentRef,
  type PluginChatFooterItemProps,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { MatterCard } from "../../shared/matter-contracts";
import { isReviewAgent, sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
import { useCompanionPreferences } from "../settings";
import { isDarkTheme } from "../status/comet-border";
import { useSharedWorkspaceBoard } from "./board-store";
import { translateMatterGeneratedMessage } from "./generated-message";
import { matterMessages, type MatterTranslate } from "./messages";
import {
  createRunStartTracker,
  formatElapsed,
  formatMatterActivitySummary,
  selectCurrentBatchChildIds,
  shortenModelLabel,
  type BatchChildCandidate,
} from "./model";
import { openMatterAgentInMainPane } from "./open-agent";

type RunStartTracker = ReturnType<typeof createRunStartTracker>;

function pickRealActivityText(cardHint: MatterCard | null, t: MatterTranslate): string | null {
  const candidates = [
    [cardHint?.needsUserReason, cardHint?.needsUserReasonMessage],
    [cardHint?.summary, cardHint?.summaryMessage],
    [cardHint?.stage, undefined],
  ] as const;
  for (const [raw, message] of candidates) {
    const summary = formatMatterActivitySummary(raw, message, t);
    if (summary) return summary;
  }
  return null;
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function SubagentTreeRow({
  reference,
  isLast,
  compact,
  nowMs,
  cardHint,
  tracker,
  expanded,
  theme,
  onToggleExpand,
  onSelect,
}: {
  reference: AgentRef;
  isLast: boolean;
  compact: boolean;
  nowMs: number;
  cardHint: MatterCard | null;
  tracker: RunStartTracker;
  expanded: boolean;
  theme: PluginChatFooterItemProps["theme"];
  onToggleExpand(agentId: string): void;
  onSelect(agentId: string): void;
}) {
  const { t } = useTranslation(matterMessages);
  const [hovered, setHovered] = useState(false);
  const [startMs, setStartMs] = useState<number | null>(null);
  const agent = useAgent(reference, (a) => ({
    id: a.id,
    title: a.title?.trim(),
    status: a.status,
    provider: a.provider,
    model: a.model,
    attentionReason: a.attentionReason,
    requiresAttention: a.requiresAttention,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    backgroundWorkCount: a.backgroundWork?.count ?? 0,
  }));

  const agentIdVal = agent?.id ?? null;
  const isRunning = agent
    ? agent.status === "running" ||
      agent.status === "initializing" ||
      agent.backgroundWorkCount > 0
    : false;
  const lastTurnStartedAt = cardHint?.lastTurnStartedAt ?? null;

  useEffect(() => {
    if (!agentIdVal) {
      setStartMs(null);
      return;
    }
    const resolved = tracker.resolve(agentIdVal, isRunning, lastTurnStartedAt, Date.now());
    setStartMs(resolved);
  }, [agentIdVal, isRunning, lastTurnStartedAt, tracker]);

  if (!agent) return null;

  const dark = isDarkTheme(theme);
  const isPermission = agent.attentionReason === "permission" || cardHint?.status === "waiting_user";
  const isError =
    agent.status === "error" ||
    agent.attentionReason === "error" ||
    cardHint?.status === "error";
  const isDone = !isRunning && !isPermission && !isError;
  const modelShort = shortenModelLabel(agent.provider, agent.model);

  const elapsed =
    isRunning && startMs !== null
      ? formatElapsed(Math.max(1000, nowMs - startMs), t)
      : "";
  const doneDuration = (() => {
    if (!isDone) return "";
    const startAnchor = parseMs(cardHint?.lastTurnStartedAt) || parseMs(agent.createdAt);
    const endAnchor = parseMs(cardHint?.completedAt) || parseMs(agent.updatedAt);
    if (startAnchor > 0 && endAnchor > startAnchor) {
      return formatElapsed(Math.max(1000, endAnchor - startAnchor), t);
    }
    return "";
  })();

  const activityText = pickRealActivityText(cardHint, t) || (
    isPermission ? t("permissionDetail") : isError ? t("treeErrorDetail") : null
  );
  const title = agent?.title || translateMatterGeneratedMessage(cardHint?.titleMessage, t) || t("subagent");
  const statusText = isPermission
    ? t("awaitingApproval")
    : isError
      ? t("error")
      : isDone
        ? doneDuration
          ? t("withDuration", { label: t("completed"), duration: doneDuration })
          : t("completed")
        : elapsed
          ? t("withDuration", { label: t("running"), duration: elapsed })
          : t("running");

  const statusColor = isPermission
    ? theme.colors.statusWarning
    : isError
      ? theme.colors.statusDanger
      : isDone
        ? theme.colors.statusSuccess
        : dark
          ? "#60a5fa"
          : "#2563eb";

  const rowBg = isPermission
    ? dark
      ? "rgba(245, 158, 11, 0.12)"
      : "rgba(217, 119, 6, 0.07)"
    : isError
      ? dark
        ? "rgba(248, 113, 113, 0.12)"
        : "rgba(220, 38, 38, 0.06)"
      : hovered
        ? dark
          ? "rgba(255, 255, 255, 0.04)"
          : "rgba(15, 23, 42, 0.035)"
        : "transparent";

  const lineColor = dark ? "rgba(255, 255, 255, 0.14)" : "rgba(24, 24, 27, 0.13)";
  const showCompactReason = compact && (isPermission || isError) && Boolean(activityText);

  function handleRowPress() {
    if (isDone) {
      onToggleExpand(agent!.id);
    } else {
      onSelect(agent!.id);
    }
  }

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t(
          isDone ? (expanded ? "collapseCompletedSubagent" : "expandCompletedSubagent") : "viewSubagent",
          { title },
        )}
        accessibilityState={isDone ? { expanded } : undefined}
        accessibilityValue={{ text: statusText }}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onPress={handleRowPress}
        style={({ pressed }) => [
          styles.row,
          showCompactReason && styles.rowTall,
          { backgroundColor: rowBg, opacity: pressed ? 0.72 : 1 },
        ]}
        testID={`matter-subagent-tree-row-${agent.id}`}
      >
        {/* Crisp geometric L-shaped tree connector */}
        <View style={styles.treeRail} pointerEvents="none">
          <View style={[styles.railVertTop, { backgroundColor: lineColor }]} />
          {!isLast || expanded ? (
            <View style={[styles.railVertBottom, { backgroundColor: lineColor }]} />
          ) : null}
          <View
            style={[
              styles.railCurve,
              { borderLeftColor: lineColor, borderBottomColor: lineColor },
            ]}
          />
        </View>

        {/* Per-row live status glyph: green check / red cross / amber alert / blue active dot */}
        <View style={styles.statusIconWrap} pointerEvents="none">
          {isDone ? (
            <Icon icon={companionIcons.checkCircle} size={13} color={theme.colors.statusSuccess} />
          ) : isError ? (
            <Icon icon={companionIcons.xCircle} size={13} color={theme.colors.statusDanger} />
          ) : isPermission ? (
            <Icon icon={companionIcons.alert} size={13} color={theme.colors.statusWarning} />
          ) : (
            <View
              style={[
                styles.liveDot,
                {
                  backgroundColor: dark ? "#60a5fa" : "#2563eb",
                  borderColor: dark ? "rgba(96, 165, 250, 0.28)" : "rgba(37, 99, 235, 0.22)",
                },
              ]}
            />
          )}
        </View>

        <View style={styles.rowBody}>
          <View style={styles.rowMain}>
            <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.colors.foreground }]}>
              {title}
            </Text>
            {modelShort && !compact ? (
              <View
                style={[
                  styles.modelTag,
                  {
                    backgroundColor: dark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.045)",
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.modelTagText, { color: theme.colors.foregroundMuted }]}
                >
                  {modelShort}
                </Text>
              </View>
            ) : null}
            {activityText && !compact && !isDone ? (
              <Text
                numberOfLines={1}
                style={[styles.rowActivity, { color: theme.colors.foregroundMuted }]}
              >
                {activityText}
              </Text>
            ) : null}
          </View>
          {showCompactReason ? (
            <Text
              numberOfLines={1}
              style={[
                styles.compactReason,
                { color: isPermission ? theme.colors.statusWarning : theme.colors.statusDanger },
              ]}
            >
              {activityText}
            </Text>
          ) : null}
        </View>

        <View style={[styles.rowStatusWrap, compact && styles.rowStatusCompact]}>
          <Text
            numberOfLines={1}
            style={[
              styles.rowStatus,
              { color: statusColor, fontWeight: isPermission || isError ? "600" : "500" },
            ]}
          >
            {statusText}
          </Text>
          {isDone ? (
            <Icon
              icon={expanded ? companionIcons.chevronUp : companionIcons.chevronDown}
              size={11}
              color={theme.colors.foregroundMuted}
            />
          ) : null}
        </View>
      </Pressable>

      {isDone && expanded ? (
        <View
          style={[
            styles.inlineDetailBox,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text style={[styles.inlineDetailText, { color: theme.colors.foregroundMuted }]}>
            {activityText || t("completedDetail")}
          </Text>
          <View style={styles.inlineDetailFooter}>
            <Pressable
              accessibilityRole="button"
              onPress={() => onSelect(agent.id)}
              style={({ pressed }) => [
                styles.inlineOpenBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: dark ? "rgba(255,255,255,0.05)" : "rgba(15,23,42,0.03)",
                  opacity: pressed ? 0.7 : 1,
                },
              ]}
            >
              <Icon icon={companionIcons.subagent} size={11.5} color={theme.colors.foreground} />
              <Text style={[styles.inlineOpenBtnText, { color: theme.colors.foreground }]}>
                {t("openFullSession")}
              </Text>
            </Pressable>
            {compact && modelShort ? (
              <View
                style={[
                  styles.modelTag,
                  { backgroundColor: dark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.05)" },
                ]}
              >
                <Text style={[styles.modelTagText, { color: theme.colors.foregroundMuted }]}>
                  {modelShort}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Scheme A unified live batch subagent tree mounted in ChatFooter:
 * - Keeps all siblings of the current dispatch batch inside ONE tree so finished subagents
 *   flip green in place (e.g. "已完成 2/3") with a 2px progress rail instead of vanishing.
 * - Tapping a finished node expands its real conclusion summary inline without leaving chat.
 * - Two-step anti-misclick "停止 → 确认停止" + full-header collapse toggle.
 * - Yields cleanly (renders null) once all siblings finish so the single collapsed batch
 *   completion tree card in the parent timeline takes over seamlessly.
 */
export function createMatterSubagentTreeFooter(client: PluginClientContext) {
  return function MatterSubagentTreeFooter({
    agentId,
    host,
    theme,
    layout,
  }: PluginChatFooterItemProps) {
    const { t } = useTranslation(matterMessages);
    const preferences = useCompanionPreferences();
    const paseo = usePaseo();
    const toast = useToast();
    const [collapsed, setCollapsed] = useState(false);
    const [stopping, setStopping] = useState(false);
    const [confirmStop, setConfirmStop] = useState(false);
    const [expandedRowId, setExpandedRowId] = useState<string | null>(null);
    const [nowMs, setNowMs] = useState(() => Date.now());

    const trackerRef = useRef<RunStartTracker | null>(null);
    if (!trackerRef.current) {
      trackerRef.current = createRunStartTracker();
    }
    const tracker = trackerRef.current;

    const trackedBatchIdsRef = useRef<Set<string>>(new Set());

    const selfInfo = useAgent(agentId, (a) => ({
      workspaceId: a.workspaceId,
      isHelper: Boolean(sideChatSource(a)) || isReviewAgent(a) || a.background,
    }));
    const workspaceId = selfInfo?.workspaceId ?? null;

    const enabled =
      preferences.enableMatterBoard &&
      preferences.enableSubagentTree &&
      Boolean(selfInfo && !selfInfo.isHelper && workspaceId);

    // Fetch all non-closed direct visible child subagents under this parent, grouped by live status.
    const allDirectChildRefs = useAgents({
      hosts: [host.id],
      where: (candidate) => {
        if (!enabled) return false;
        if (candidate.background) return false;
        if (sideChatSource(candidate) || isReviewAgent(candidate)) return false;
        if (candidate.status === "closed") return false;
        return candidate.parentAgent?.hostId === host.id && candidate.parentAgent.id === agentId;
      },
      orderBy: ["createdAt", "asc"],
    });

    const childStatusGroups = useAgents({
      hosts: [host.id],
      where: (candidate) => {
        if (!enabled) return false;
        if (candidate.background) return false;
        if (sideChatSource(candidate) || isReviewAgent(candidate)) return false;
        if (candidate.status === "closed") return false;
        return candidate.parentAgent?.hostId === host.id && candidate.parentAgent.id === agentId;
      },
      groupBy: (candidate) => {
        if (candidate.attentionReason === "permission") return "permission";
        if (candidate.status === "error" || candidate.attentionReason === "error") return "error";
        if (
          candidate.status === "running" ||
          candidate.status === "initializing" ||
          (candidate.backgroundWork?.count ?? 0) > 0
        ) {
          return "running";
        }
        return "idle";
      },
    });

    const activeIdSet = useMemo(() => {
      const set = new Set<string>();
      for (const group of childStatusGroups) {
        if (group.key === "permission" || group.key === "error" || group.key === "running") {
          for (const item of group.items) {
            set.add(item.id);
          }
        }
      }
      return set;
    }, [childStatusGroups]);

    const hasAnyActive = activeIdSet.size > 0;

    const { snapshot: boardSnapshot, driver } = useSharedWorkspaceBoard(
      enabled && workspaceId && hasAnyActive ? workspaceId : null,
      agentId,
    );

    const cardByAgentId = useMemo(() => {
      const map = new Map<string, MatterCard>();
      for (const m of boardSnapshot?.matters ?? []) {
        map.set(m.agentId, m);
      }
      return map;
    }, [boardSnapshot]);

    const refById = useMemo(() => {
      const map = new Map<string, AgentRef>();
      for (const ref of allDirectChildRefs) {
        map.set(ref.id, ref);
      }
      return map;
    }, [allDirectChildRefs]);

    // Compute the current dispatch batch (all active siblings + recently completed siblings in this batch).
    const batchSelection = useMemo(() => {
      if (!hasAnyActive) {
        return { activeIds: [] as string[], orderedIds: [] as string[], doneCount: 0, totalCount: 0 };
      }
      const candidates: BatchChildCandidate[] = allDirectChildRefs.map((ref) => {
        const card = cardByAgentId.get(ref.id);
        return {
          id: ref.id,
          isActive: activeIdSet.has(ref.id),
          archived: Boolean(card?.archived),
          createdAtMs: parseMs(card?.createdAt),
          updatedAtMs: parseMs(card?.lastActivityAt),
        };
      });
      return selectCurrentBatchChildIds({
        candidates,
        trackedIds: trackedBatchIdsRef.current,
      });
    }, [hasAnyActive, allDirectChildRefs, cardByAgentId, activeIdSet]);

    // Maintain the in-memory batch membership set while active, and reset when batch completes.
    useEffect(() => {
      if (!hasAnyActive) {
        trackedBatchIdsRef.current.clear();
        setExpandedRowId(null);
        setConfirmStop(false);
        return;
      }
      for (const id of batchSelection.orderedIds) {
        trackedBatchIdsRef.current.add(id);
      }
    }, [hasAnyActive, batchSelection.orderedIds]);

    // Prune completed/idle subagents from this instance's run-start cache so Turn 2 always starts from 1s.
    useEffect(() => {
      tracker.prune(activeIdSet);
    }, [activeIdSet, tracker]);

    useEffect(() => {
      if (!confirmStop) return;
      const timer = setTimeout(() => setConfirmStop(false), 3500);
      return () => clearTimeout(timer);
    }, [confirmStop]);

    useEffect(() => {
      if (!hasAnyActive || collapsed) return;
      setNowMs(Date.now());
      const timer = setInterval(() => setNowMs(Date.now()), 1000);
      return () => clearInterval(timer);
    }, [hasAnyActive, collapsed]);

    if (!enabled || !workspaceId || !hasAnyActive || batchSelection.orderedIds.length === 0) {
      return null;
    }

    const batchRefs = batchSelection.orderedIds
      .map((id) => refById.get(id))
      .filter((r): r is AgentRef => Boolean(r));
    if (batchRefs.length === 0) return null;

    const dark = isDarkTheme(theme);
    const livePermCount = childStatusGroups.find((g) => g.key === "permission")?.items.length ?? 0;
    const liveErrCount = childStatusGroups.find((g) => g.key === "error")?.items.length ?? 0;
    const snapPermCount = batchRefs.filter((ref) => cardByAgentId.get(ref.id)?.status === "waiting_user").length;
    const snapErrCount = batchRefs.filter((ref) => cardByAgentId.get(ref.id)?.status === "error").length;

    const permCount = Math.max(livePermCount, snapPermCount);
    const errCount = Math.max(liveErrCount, snapErrCount);
    const aggregateTone: "permission" | "error" | "running" =
      permCount > 0 ? "permission" : errCount > 0 ? "error" : "running";

    const accentColor =
      aggregateTone === "permission"
        ? theme.colors.statusWarning
        : aggregateTone === "error"
          ? theme.colors.statusDanger
          : dark
            ? "#60a5fa"
            : "#2563eb";
    const cardBorder =
      aggregateTone === "permission"
        ? dark
          ? "rgba(245, 158, 11, 0.32)"
          : "rgba(217, 119, 6, 0.24)"
        : aggregateTone === "error"
          ? dark
            ? "rgba(248, 113, 113, 0.34)"
            : "rgba(220, 38, 38, 0.26)"
          : dark
            ? "rgba(96, 165, 250, 0.22)"
            : "rgba(37, 99, 235, 0.16)";
    const cardBg =
      aggregateTone === "permission"
        ? dark
          ? "rgba(245, 158, 11, 0.08)"
          : "rgba(217, 119, 6, 0.04)"
        : aggregateTone === "error"
          ? dark
            ? "rgba(248, 113, 113, 0.09)"
            : "rgba(220, 38, 38, 0.045)"
          : dark
            ? "rgba(56, 189, 248, 0.06)"
            : "rgba(37, 99, 235, 0.035)";

    const totalCount = batchRefs.length;
    const doneCount = batchSelection.doneCount;
    const activeCount = batchSelection.activeIds.length;
    const progressPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

    const headerTitle =
      aggregateTone === "permission"
        ? t("treeApprovals", { count: permCount })
        : aggregateTone === "error"
          ? t("treeErrors", { count: errCount })
          : doneCount > 0
            ? t("treeProgress")
            : t("treeWaiting", { count: activeCount });

    const ratio = t("ratio", { current: doneCount > 0 ? doneCount : activeCount, total: totalCount });
    const progressChipText = doneCount > 0 ? t("treeCompleted", { ratio }) : ratio;

    async function handleStopAll() {
      if (stopping) return;
      if (!confirmStop) {
        setConfirmStop(true);
        return;
      }
      setConfirmStop(false);
      setStopping(true);
      try {
        let stopped = 0;
        let failed = 0;
        await Promise.all(
          batchSelection.activeIds.map(async (id) => {
            try {
              await paseo.agents.ref(id).reload();
              stopped += 1;
            } catch {
              failed += 1;
            }
          }),
        );
        if (failed === 0) {
          toast.show(client.i18n.t(matterMessages, "stopped", { count: stopped }), { variant: "info" });
        } else {
          toast.show(client.i18n.t(matterMessages, "stopPartial", { count: stopped, failed }), { variant: "info" });
        }
      } finally {
        setStopping(false);
      }
    }

    function handleSelectSubagent(targetAgentId: string) {
      if (!workspaceId) return;
      openMatterAgentInMainPane(client.workspaceLayout(workspaceId), targetAgentId);
    }

    function handleToggleExpand(targetAgentId: string) {
      setExpandedRowId((prev) => (prev === targetAgentId ? null : targetAgentId));
    }

    return (
      <View style={styles.outerWrap}>
        <View
          style={[
            styles.container,
            {
              backgroundColor: cardBg,
              borderColor: cardBorder,
            },
          ]}
          testID="paseo-matter-subagent-tree"
        >
          {driver}
          <View style={styles.header}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(collapsed ? "expandTree" : "collapseTree")}
              accessibilityValue={{ text: headerTitle }}
              accessibilityState={{ expanded: !collapsed }}
              onPress={() => setCollapsed((v) => !v)}
              style={styles.headerLeft}
            >
              <Icon
                icon={aggregateTone !== "running" ? companionIcons.alert : companionIcons.subagent}
                size={13}
                color={accentColor}
              />
              <Text numberOfLines={1} style={[styles.headerTitle, { color: theme.colors.foreground }]}>
                {headerTitle}
              </Text>
              {totalCount > 1 || doneCount > 0 ? (
                <View
                  style={[
                    styles.progressChip,
                    {
                      backgroundColor: dark
                        ? "rgba(96, 165, 250, 0.16)"
                        : "rgba(37, 99, 235, 0.10)",
                    },
                  ]}
                >
                  <Text style={[styles.progressChipText, { color: accentColor }]}>
                    {progressChipText}
                  </Text>
                </View>
              ) : null}
            </Pressable>

            <View style={styles.headerActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: stopping }}
                hitSlop={6}
                disabled={stopping}
                onPress={() => void handleStopAll()}
                style={({ pressed }) => [
                  styles.headBtn,
                  {
                    backgroundColor: confirmStop
                      ? theme.colors.statusDanger
                      : dark
                        ? "rgba(248,113,113,0.12)"
                        : "rgba(220,38,38,0.07)",
                    opacity: pressed || stopping ? 0.65 : 1,
                  },
                ]}
                testID="matter-subagent-tree-stop"
              >
                <Text
                  style={[
                    styles.headBtnText,
                    { color: confirmStop ? "#ffffff" : theme.colors.statusDanger },
                  ]}
                >
                  {t(stopping ? "stopping" : confirmStop ? "confirmStop" : "stop")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t(collapsed ? "expandTree" : "collapseTree")}
                accessibilityState={{ expanded: !collapsed }}
                hitSlop={6}
                onPress={() => setCollapsed((v) => !v)}
                style={({ pressed }) => [
                  styles.collapseIconBtn,
                  {
                    backgroundColor: dark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.045)",
                    opacity: pressed ? 0.65 : 1,
                  },
                ]}
                testID="matter-subagent-tree-toggle"
              >
                <Icon
                  icon={collapsed ? companionIcons.chevronDown : companionIcons.chevronUp}
                  size={13}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>
            </View>
          </View>

          {totalCount > 1 ? (
            <View
              style={[
                styles.progressTrack,
                {
                  backgroundColor: dark
                    ? "rgba(96, 165, 250, 0.12)"
                    : "rgba(37, 99, 235, 0.09)",
                },
              ]}
            >
              <View
                style={[
                  styles.progressFill,
                  {
                    width: `${Math.max(progressPct, 6)}%`,
                    backgroundColor: accentColor,
                  },
                ]}
              />
            </View>
          ) : null}

          {!collapsed ? (
            <ScrollView
              style={[styles.rowsScroll, { maxHeight: layout.compact ? 190 : 260 }]}
              contentContainerStyle={styles.rowsWrap}
              nestedScrollEnabled
            >
              {batchRefs.map((ref, idx) => (
                <SubagentTreeRow
                  key={ref.key}
                  reference={ref}
                  isLast={idx === batchRefs.length - 1}
                  compact={layout.compact}
                  nowMs={nowMs}
                  cardHint={cardByAgentId.get(ref.id) ?? null}
                  tracker={tracker}
                  expanded={expandedRowId === ref.id}
                  theme={theme}
                  onToggleExpand={handleToggleExpand}
                  onSelect={handleSelectSubagent}
                />
              ))}
            </ScrollView>
          ) : null}
        </View>
      </View>
    );
  };
}

const styles = StyleSheet.create({
  outerWrap: {
    width: "100%",
    paddingTop: 10,
    paddingBottom: 6,
  },
  container: {
    width: "100%",
    borderRadius: 11,
    borderWidth: 1,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  headerLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  headerTitle: {
    flexShrink: 1,
    fontSize: 12.5,
    fontWeight: "600",
  },
  progressChip: {
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    borderRadius: 999,
    flexShrink: 0,
  },
  progressChipText: {
    fontSize: 10.5,
    fontWeight: "600",
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flexShrink: 0,
  },
  headBtn: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
  },
  headBtnText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  collapseIconBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  progressTrack: {
    height: 2,
    width: "100%",
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
  },
  rowsScroll: {
    width: "100%",
  },
  rowsWrap: {
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 7,
    gap: 1,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingRight: 7,
    paddingLeft: 3,
    minHeight: 28,
    borderRadius: 7,
  },
  rowTall: {
    paddingVertical: 4,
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
  statusIconWrap: {
    width: 14,
    height: 14,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 999,
    borderWidth: 2,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  rowMain: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  rowTitle: {
    fontSize: 12.5,
    fontWeight: "500",
    flexShrink: 1,
  },
  modelTag: {
    paddingHorizontal: 5,
    paddingVertical: 1.5,
    borderRadius: 5,
    flexShrink: 0,
  },
  modelTagText: {
    fontSize: 10.5,
    fontWeight: "500",
  },
  rowActivity: {
    flex: 1,
    minWidth: 0,
    fontSize: 11.5,
  },
  compactReason: {
    fontSize: 11,
    lineHeight: 15,
  },
  rowStatusWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    flexShrink: 0,
  },
  rowStatusCompact: {
    maxWidth: "45%",
  },
  rowStatus: {
    fontSize: 11.5,
    flexShrink: 1,
  },
  inlineDetailBox: {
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
  inlineDetailText: {
    fontSize: 11.5,
    lineHeight: 16.5,
  },
  inlineDetailFooter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  inlineOpenBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3.5,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inlineOpenBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
});
