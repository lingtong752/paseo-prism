import { memo, useMemo, useState } from "react";
import {
  useRpc,
  useWorkspaceLayout,
  type PluginClientContext,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  boardArchiveMatterRpc,
  boardClearAttentionRpc,
  boardCompleteMatterRpc,
  boardSendMessageRpc,
  boardSetSortModeRpc,
  boardSetWorkspacePrefsRpc,
  boardUnarchiveMatterRpc,
  type MatterCard,
  type MatterSortMode,
} from "../../shared/matter-contracts";
import { formatRelativeTimeZh } from "../companion/model";
import { companionIcons } from "../icons";
import { CometCardFrame, isDarkTheme, statusSurfaceColors } from "../status/comet-border";
import { useSidebarDisplayPrefs } from "../status/display-prefs";
import { captionStyle, headingStyle, type Theme } from "../ui-kit";
import { useSharedWorkspaceBoard } from "./board-store";
import {
  createDefaultMatterFilterState,
  filterDoneMatters,
  type MatterTimeRangePreset,
} from "./done-filter";
import {
  formatMatterProgress,
  mapMatterCardToLiveStatus,
  matterStatusLabelZh,
  sanitizeMatterSummary,
  shortenModelLabel,
} from "./model";
import { openMatterAgentInMainPane } from "./open-agent";
import { sortMatterCards } from "./sort-order";

const MatterBoardCardView = memo(function MatterBoardCardView({
  card,
  platform,
  effectMode,
  theme,
  expandedL2,
  promptOpen,
  promptDraft,
  busy,
  onToggleL2,
  onTogglePrompt,
  onPromptChange,
  onSendPrompt,
  onOpenAgent,
  onClearAttention,
  onComplete,
  onArchive,
  onUnarchive,
}: {
  card: MatterCard;
  platform: "ios" | "android" | "web";
  effectMode: "comet" | "subtle" | "breathe";
  theme: Theme;
  expandedL2: boolean;
  promptOpen: boolean;
  promptDraft: string;
  busy: boolean;
  onToggleL2(): void;
  onTogglePrompt(): void;
  onPromptChange(text: string): void;
  onSendPrompt(): void;
  onOpenAgent(agentId: string): void;
  onClearAttention(): void;
  onComplete(): void;
  onArchive(): void;
  onUnarchive(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const liveStatus = mapMatterCardToLiveStatus(card);
  const surface = statusSurfaceColors(liveStatus, theme, false, hovered);
  const progress = formatMatterProgress(card);
  const statusLabel = matterStatusLabelZh(card);
  const relTime = formatRelativeTimeZh(card.lastActivityAt);

  const cleanSummary = sanitizeMatterSummary(card.summary);
  const cleanStage = sanitizeMatterSummary(card.stage);
  const summaryLine =
    card.needsUserReason?.trim() ||
    cleanSummary ||
    cleanStage ||
    (card.attentions[0]?.summary ?? null) ||
    (card.hasRunningDescendant
      ? `下属 ${card.subagents.filter((s) => s.status === "running").length} 个子智能体运行中…`
      : null);

  const dark = isDarkTheme(theme);
  const pressedTint = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.06)";
  const accentSoftBg = dark ? "rgba(59, 130, 246, 0.16)" : "rgba(37, 99, 235, 0.09)";
  const hasDraft = Boolean(promptDraft.trim());

  const accentBarColor =
    liveStatus === "running"
      ? surface.accentColor
      : liveStatus === "permission"
        ? theme.colors.statusWarning
        : liveStatus === "error"
          ? theme.colors.statusDanger
          : liveStatus === "unread"
            ? theme.colors.statusSuccess
            : theme.colors.border;

  const canArchiveDirectly =
    !card.archived &&
    card.status !== "working" &&
    card.status !== "waiting_user" &&
    !card.hasRunningDescendant;

  return (
    <CometCardFrame
      active={liveStatus === "running"}
      rx={10}
      lenPct={44}
      durSec={3.3}
      effectMode={effectMode}
      platform={platform}
      theme={theme}
      backgroundColor={surface.backgroundColor}
      borderColor={surface.borderColor}
    >
      <View style={styles.cardInner} testID={`matter-board-card-${card.agentId}`}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`打开事项：${card.title}`}
          onHoverIn={() => setHovered(true)}
          onHoverOut={() => setHovered(false)}
          onPress={() => onOpenAgent(card.agentId)}
          style={styles.cardMainPress}
        >
          {/* Row 1: 3px Status Bar + Title + Right Status */}
          <View style={styles.cardTop}>
            <View style={[styles.accentBar, { backgroundColor: accentBarColor }]} />
            <Text
              numberOfLines={1}
              style={[
                styles.cardTitle,
                {
                  color: theme.colors.foreground,
                  fontWeight: liveStatus !== "idle" ? "600" : "500",
                },
              ]}
            >
              {card.title}
            </Text>
            <Text
              style={[
                styles.cardStatus,
                {
                  color: liveStatus === "idle" ? theme.colors.foregroundMuted : surface.accentColor,
                  fontWeight: liveStatus !== "idle" ? "600" : "400",
                },
              ]}
            >
              {statusLabel} · {relTime}
            </Text>
          </View>

          {/* Row 2: 1-line live summary / attention reason */}
          {summaryLine ? (
            <Text numberOfLines={2} style={[styles.cardSummary, { color: theme.colors.foregroundMuted }]}>
              {summaryLine}
            </Text>
          ) : null}

          {/* Row 3: Ultra-thin progress bar + step fraction */}
          {progress ? (
            <View style={styles.progressRow}>
              <View style={[styles.progressTrack, { backgroundColor: theme.colors.border }]}>
                <View
                  style={[
                    styles.progressFill,
                    {
                      width: `${progress.pct}%`,
                      backgroundColor: liveStatus === "idle" ? theme.colors.foregroundMuted : accentBarColor,
                    },
                  ]}
                />
              </View>
              <Text style={[styles.progressLabel, { color: theme.colors.foregroundMuted }]}>
                {progress.label}
              </Text>
            </View>
          ) : null}
        </Pressable>

        {/* Direct L2 / Permission Attention Callout with 1-click jump */}
        {!card.archived && card.attentions.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenAgent(card.attentions[0].agentId)}
            style={[
              styles.attentionBanner,
              {
                borderColor: dark
                  ? "rgba(245, 158, 11, 0.32)"
                  : "rgba(217, 119, 6, 0.24)",
                backgroundColor: dark
                  ? "rgba(245, 158, 11, 0.14)"
                  : "rgba(217, 119, 6, 0.08)",
              },
            ]}
          >
            <Icon icon={companionIcons.alert} size={12} color={theme.colors.statusWarning} />
            <Text numberOfLines={1} style={[styles.attentionText, { color: theme.colors.foreground }]}>
              {card.attentions[0].summary}
            </Text>
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusWarning, flexShrink: 0 }}>
              直达处理 →
            </Text>
          </Pressable>
        ) : null}

        {/* Row 4: Compact Actions (outside main card Pressable to prevent nested mis-taps) */}
        <View style={styles.cardFoot}>
          <View style={styles.footLeft}>
            {card.subagents.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={onToggleL2}
                style={styles.microBtn}
              >
                <Icon
                  icon={expandedL2 ? companionIcons.chevronDown : companionIcons.chevronRight}
                  size={11}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={captionStyle(theme)}>L2 · {card.subagents.length}</Text>
              </Pressable>
            ) : null}
            {!card.archived ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={promptOpen ? "收起追问输入框" : `追问事项：${card.title}`}
                onPress={onTogglePrompt}
                style={({ pressed }) => [
                  styles.microBtn,
                  promptOpen && { backgroundColor: accentSoftBg },
                  pressed && !promptOpen && { backgroundColor: pressedTint },
                ]}
              >
                <Icon
                  icon={promptOpen ? companionIcons.chevronUp : companionIcons.send}
                  size={11}
                  color={promptOpen ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <Text
                  style={[
                    captionStyle(theme),
                    promptOpen && { color: theme.colors.accent, fontWeight: "600" },
                  ]}
                >
                  {promptOpen ? "收起" : "追问"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <View style={styles.footRight}>
            {card.attentions.length > 0 || card.needsUser ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={onClearAttention}
                style={({ pressed }) => [styles.microBtn, pressed && { backgroundColor: pressedTint }]}
              >
                <Icon icon={companionIcons.checkCircle} size={12} color={theme.colors.statusWarning} />
                <Text style={{ fontSize: 11, color: theme.colors.statusWarning, fontWeight: "600" }}>
                  清提醒
                </Text>
              </Pressable>
            ) : null}

            {!card.archived && card.status !== "done" && card.status !== "working" ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={onComplete}
                style={({ pressed }) => [styles.microBtn, pressed && { backgroundColor: pressedTint }]}
              >
                <Icon icon={companionIcons.checkCircle} size={12} color={theme.colors.foregroundMuted} />
                <Text style={captionStyle(theme)}>完结</Text>
              </Pressable>
            ) : null}

            {card.archived ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={onUnarchive}
                style={({ pressed }) => [styles.microBtn, pressed && { backgroundColor: pressedTint }]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.accent, fontWeight: "500" }}>恢复</Text>
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`归档事项：${card.title}`}
                disabled={busy}
                onPress={onArchive}
                style={({ pressed }) => [
                  styles.microIconBtn,
                  !canArchiveDirectly && { opacity: 0.4 },
                  pressed && { backgroundColor: pressedTint },
                ]}
              >
                <Icon icon={companionIcons.archive} size={13} color={theme.colors.foregroundMuted} />
              </Pressable>
            )}
          </View>
        </View>

        {/* Expandable L2 Subtree */}
        {expandedL2 && card.subagents.length > 0 ? (
          <View
            style={[
              styles.l2Box,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            {card.subagents.map((sub, idx) => {
              const subWarn = sub.pendingPermissionCount > 0;
              const subErr = sub.status === "error" || Boolean(sub.lastError);
              const subRun = sub.status === "running" || sub.status === "initializing";
              const subStatusText = subWarn
                ? "待审批"
                : subErr
                  ? "出错"
                  : subRun
                    ? "运行中"
                    : sub.archived
                      ? "已归档"
                      : "空闲";
              const subStatusColor = subWarn
                ? theme.colors.statusWarning
                : subErr
                  ? theme.colors.statusDanger
                  : subRun
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted;
              const modelTag = shortenModelLabel(sub.provider, sub.model);

              return (
                <Pressable
                  key={sub.agentId}
                  accessibilityRole="button"
                  onPress={() => onOpenAgent(sub.agentId)}
                  style={styles.l2Row}
                >
                  <Text style={[styles.l2Glyph, { color: theme.colors.border }]}>
                    {idx === card.subagents.length - 1 ? "└" : "├"}
                  </Text>
                  <Text numberOfLines={1} style={[styles.l2Title, { color: theme.colors.foreground }]}>
                    {sub.title}
                    {modelTag ? ` (${modelTag})` : ""}
                  </Text>
                  <Text style={{ fontSize: 10.5, color: subStatusColor, fontWeight: subWarn || subErr || subRun ? "600" : "400" }}>
                    {subStatusText}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {/* Inline Quick Route Prompt Input */}
        {promptOpen ? (
          <View style={styles.quickPromptRow}>
            <TextInput
              value={promptDraft}
              onChangeText={onPromptChange}
              placeholder="输入追问指令…"
              placeholderTextColor={theme.colors.foregroundMuted}
              returnKeyType="send"
              onSubmitEditing={onSendPrompt}
              style={[
                styles.quickInput,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                },
              ]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送追问指令"
              disabled={busy || !hasDraft}
              onPress={onSendPrompt}
              style={[
                styles.quickSendBtn,
                {
                  backgroundColor: hasDraft ? theme.colors.accent : theme.colors.surface2,
                  borderColor: hasDraft ? "transparent" : theme.colors.border,
                  borderWidth: hasDraft ? 0 : StyleSheet.hairlineWidth,
                  opacity: busy ? 0.55 : 1,
                },
              ]}
            >
              <Icon
                icon={companionIcons.send}
                size={13}
                color={hasDraft ? "#ffffff" : theme.colors.foregroundMuted}
              />
            </Pressable>
          </View>
        ) : null}
      </View>
    </CometCardFrame>
  );
});

/**
 * T3 high-density Matter Board panel mounted in Paseo's right Explorer (`matter-board`).
 */
export function createMatterBoardPanel(client: PluginClientContext) {
  return function MatterBoardPanel({ workspaceId, theme, layout }: PluginWorkspacePanelProps) {
    const toast = useToast();
    const displayPrefs = useSidebarDisplayPrefs();
    const setSortModeRpc = useRpc(boardSetSortModeRpc);
    const setWorkspacePrefsRpc = useRpc(boardSetWorkspacePrefsRpc);
    const sendMessageRpc = useRpc(boardSendMessageRpc);
    const clearAttentionRpc = useRpc(boardClearAttentionRpc);
    const completeMatterRpc = useRpc(boardCompleteMatterRpc);
    const archiveMatterRpc = useRpc(boardArchiveMatterRpc);
    const unarchiveMatterRpc = useRpc(boardUnarchiveMatterRpc);

    const activeFocusedAgentId = useWorkspaceLayout(workspaceId, (state) => {
      const mainPane =
        state.panes.find((p) => p.kind !== "explorer" && p.activeTabId) ??
        state.panes.find((p) => p.activeTabId);
      if (!mainPane?.activeTabId) return null;
      const activeTab = state.tabs.find((t) => t.id === mainPane.activeTabId);
      if (activeTab?.panelId === "paseo/agent" && typeof activeTab.params.agentId === "string") {
        return activeTab.params.agentId;
      }
      return null;
    });

    const { snapshot, status: boardStatus, error: boardError, retry: retryBoard, driver } =
      useSharedWorkspaceBoard(workspaceId, activeFocusedAgentId);
    const [searchQuery, setSearchQuery] = useState("");
    const [timePreset, setTimePreset] = useState<MatterTimeRangePreset>("all");
    const [expandedL2Map, setExpandedL2Map] = useState<Record<string, boolean>>({});
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({ archived: true });
    const [promptOpenId, setPromptOpenId] = useState<string | null>(null);
    const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({});
    const [busyId, setBusyId] = useState<string | null>(null);

    const sortMode: MatterSortMode = snapshot?.sortMode ?? "default";

    const groups = useMemo(() => {
      const all = (snapshot?.matters ?? []).filter((m: MatterCard) => !m.hidden);
      const q = searchQuery.trim().toLowerCase();
      const matchesQuery = (m: MatterCard) => {
        if (!q) return true;
        return (
          m.title.toLowerCase().includes(q) ||
          (m.summary ?? "").toLowerCase().includes(q) ||
          (m.stage ?? "").toLowerCase().includes(q) ||
          (m.needsUserReason ?? "").toLowerCase().includes(q) ||
          m.subagents.some((s) => s.title.toLowerCase().includes(q))
        );
      };

      const activeRaw = all.filter((m: MatterCard) => !m.archived && m.status !== "done").filter(matchesQuery);
      const active = sortMatterCards(activeRaw, sortMode, snapshot?.manualOrder ?? []);

      const doneRaw = all.filter((m: MatterCard) => !m.archived && m.status === "done");
      const doneFilter = {
        ...createDefaultMatterFilterState(),
        query: searchQuery,
        preset: timePreset,
      };
      const done = filterDoneMatters(doneRaw, doneFilter, Date.now()).items;

      const archived = all.filter((m: MatterCard) => m.archived).filter(matchesQuery);
      return { active, done, archived };
    }, [searchQuery, snapshot, sortMode, timePreset]);

    function handleOpenAgent(targetAgentId: string) {
      openMatterAgentInMainPane(client.workspaceLayout(workspaceId), targetAgentId);
    }

    async function handleCycleRootView() {
      const candidates = snapshot?.rootCandidates ?? [];
      if (candidates.length <= 1) return;
      try {
        if (snapshot?.viewMode === "all_top_level") {
          await setWorkspacePrefsRpc({
            workspaceId,
            viewMode: "root",
            selectedRootAgentId: candidates[0].agentId,
          });
          return;
        }
        const curIdx = candidates.findIndex((c) => c.agentId === snapshot?.selectedRootAgentId);
        if (curIdx >= 0 && curIdx + 1 < candidates.length) {
          await setWorkspacePrefsRpc({
            workspaceId,
            viewMode: "root",
            selectedRootAgentId: candidates[curIdx + 1].agentId,
          });
        } else {
          await setWorkspacePrefsRpc({
            workspaceId,
            viewMode: "all_top_level",
            selectedRootAgentId: null,
          });
        }
      } catch {
        toast.error("切换主线视角失败。");
      }
    }

    async function handleCycleSort() {
      const next: MatterSortMode = sortMode === "default" ? "created" : "default";
      try {
        await setSortModeRpc({ workspaceId, sortMode: next });
      } catch {
        toast.error("切换排序失败。");
      }
    }

    function handleCycleTimePreset() {
      const order: MatterTimeRangePreset[] = ["all", "1d", "7d", "30d"];
      const idx = order.indexOf(timePreset);
      setTimePreset(order[(idx + 1) % order.length]);
    }

    async function handleSendPrompt(agentId: string) {
      const message = (promptDrafts[agentId] ?? "").trim();
      if (!message || busyId) return;
      setBusyId(agentId);
      try {
        const res = await sendMessageRpc({ workspaceId, agentId, message });
        if (!res.ok) {
          toast.error(res.error || "发送消息失败。");
          return;
        }
        setPromptDrafts((prev) => ({ ...prev, [agentId]: "" }));
        setPromptOpenId(null);
        toast.show("已路由追问至该事项会话", { variant: "success" });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "发送消息失败。");
      } finally {
        setBusyId(null);
      }
    }

    async function handleClearAttention(agentId: string) {
      if (busyId) return;
      setBusyId(agentId);
      try {
        await clearAttentionRpc({ workspaceId, agentId });
        toast.show("已清除待处理提醒", { variant: "info" });
      } catch {
        toast.error("清除提醒失败。");
      } finally {
        setBusyId(null);
      }
    }

    async function handleComplete(agentId: string) {
      if (busyId) return;
      setBusyId(agentId);
      try {
        await completeMatterRpc({ workspaceId, agentId });
        toast.show("已标记事项完结", { variant: "success" });
      } catch {
        toast.error("标记完结失败。");
      } finally {
        setBusyId(null);
      }
    }

    async function handleArchive(card: MatterCard) {
      if (busyId) return;
      if (card.status === "working" || card.hasRunningDescendant) {
        toast.show("该事项或其子智能体仍在运行中，请等待结束后再归档。", { variant: "info" });
        return;
      }
      if (card.status === "waiting_user") {
        toast.show("该事项有待审批或待处理提醒，请先处理后再归档。", { variant: "info" });
        return;
      }
      setBusyId(card.agentId);
      try {
        await archiveMatterRpc({ workspaceId, agentId: card.agentId });
        toast.show(`已按深度联动归档「${card.title}」`, { variant: "info" });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "归档受阻：请先等待运行中或待审批的子任务结束。");
      } finally {
        setBusyId(null);
      }
    }

    async function handleUnarchive(card: MatterCard) {
      if (busyId) return;
      setBusyId(card.agentId);
      try {
        await unarchiveMatterRpc({ workspaceId, agentId: card.agentId });
        toast.show(`已恢复「${card.title}」`, { variant: "success" });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "恢复归档失败。");
      } finally {
        setBusyId(null);
      }
    }

    const timeLabel =
      timePreset === "1d"
        ? "今日"
        : timePreset === "7d"
          ? "7天"
          : timePreset === "30d"
            ? "30天"
            : "全部";

    const runningCount = snapshot?.summary.workingCount ?? 0;
    const totalNonArchived = (snapshot?.summary.totalCount ?? 0) - (snapshot?.summary.archivedCount ?? 0);
    const hasAnyMatters = (snapshot?.matters ?? []).some((m: MatterCard) => !m.hidden);
    const hasActiveFilter = Boolean(searchQuery.trim()) || timePreset !== "all";
    const hasVisibleCards =
      groups.active.length > 0 || groups.done.length > 0 || groups.archived.length > 0;

    const dark = isDarkTheme(theme);
    const activeChipBg = dark ? "rgba(59, 130, 246, 0.16)" : "rgba(37, 99, 235, 0.09)";
    const activeChipBorder = dark ? "rgba(96, 165, 250, 0.36)" : "rgba(37, 99, 235, 0.28)";
    const activeChipText = dark ? "#60a5fa" : "#2563eb";

    const rootCandidates = snapshot?.rootCandidates ?? [];
    const activeRootLabel =
      snapshot?.viewMode === "all_top_level"
        ? "全部主线"
        : rootCandidates.find((c) => c.agentId === snapshot?.selectedRootAgentId)?.title || "当前主线";

    return (
      <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]} testID="paseo-matter-board-panel">
        {driver}
        {/* Compact T3 Header */}
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <View style={styles.headerLeft}>
            <Icon icon={companionIcons.kanban} size={13} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={[headingStyle(theme), { flexShrink: 1 }]}>
              任务{totalNonArchived > 0 ? ` · ${totalNonArchived}` : ""}
            </Text>
            {runningCount > 0 ? (
              <View
                style={[
                  styles.runningBadge,
                  {
                    backgroundColor: activeChipBg,
                    borderColor: activeChipBorder,
                  },
                ]}
              >
                <Text numberOfLines={1} style={[styles.runningBadgeText, { color: activeChipText }]}>
                  {runningCount} 运行中
                </Text>
              </View>
            ) : null}
          </View>
          <View style={styles.headerRight}>
            {rootCandidates.length > 1 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="切换主线视角"
                onPress={() => void handleCycleRootView()}
                style={({ pressed }) => [
                  styles.chipBtn,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    maxWidth: 88,
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Text numberOfLines={1} style={captionStyle(theme)}>{activeRootLabel}</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="切换事项排序方式（点击轮换）"
              onPress={() => void handleCycleSort()}
              style={({ pressed }) => [
                styles.chipBtn,
                {
                  borderColor: sortMode !== "default" ? activeChipBorder : theme.colors.border,
                  backgroundColor: sortMode !== "default" ? activeChipBg : theme.colors.surface1,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  captionStyle(theme),
                  sortMode !== "default" && { color: activeChipText, fontWeight: "600" },
                ]}
              >
                {sortMode === "created" ? "按时间" : sortMode === "manual" ? "手动" : "优先级"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="切换时间筛选范围（点击轮换）"
              onPress={handleCycleTimePreset}
              style={({ pressed }) => [
                styles.chipBtn,
                {
                  borderColor: timePreset !== "all" ? activeChipBorder : theme.colors.border,
                  backgroundColor: timePreset !== "all" ? activeChipBg : theme.colors.surface1,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              <Text
                style={[
                  captionStyle(theme),
                  timePreset !== "all" && { color: activeChipText, fontWeight: "600" },
                ]}
              >
                {timeLabel}
              </Text>
            </Pressable>
          </View>
        </View>

        {/* Search bar with leading icon, full-height Android-safe input & clear button */}
        <View style={styles.searchRow}>
          <View
            style={[
              styles.searchShell,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Icon icon={companionIcons.search} size={13} color={theme.colors.foregroundMuted} />
            <TextInput
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="搜索事项、阶段或子智能体…"
              placeholderTextColor={theme.colors.foregroundMuted}
              returnKeyType="search"
              style={[
                styles.searchInput,
                { color: theme.colors.foreground },
              ]}
            />
            {searchQuery.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="清空搜索"
                onPress={() => setSearchQuery("")}
                style={styles.searchClearBtn}
              >
                <Icon icon={companionIcons.close} size={12} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>
        </View>

        {boardStatus === "error" && !snapshot ? (
          <View style={styles.centerBox} testID="matter-board-error-state">
            <View
              style={[
                styles.emptyCard,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Icon icon={companionIcons.alert} size={20} color={theme.colors.statusDanger} />
              <Text style={[headingStyle(theme), { fontSize: 13 }]}>事项看板暂不可用</Text>
              <Text style={[captionStyle(theme), { textAlign: "center", lineHeight: 18 }]}>
                {boardError || "主机离线或同步连接中断，请确认主机在线后重试。"}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重新同步事项看板"
                onPress={retryBoard}
                style={({ pressed }) => [
                  styles.resetFilterBtn,
                  {
                    borderColor: activeChipBorder,
                    backgroundColor: activeChipBg,
                    opacity: pressed ? 0.72 : 1,
                    marginTop: 4,
                  },
                ]}
                testID="matter-board-retry-btn"
              >
                <Text style={{ fontSize: 12, fontWeight: "600", color: activeChipText }}>
                  重新同步
                </Text>
              </Pressable>
            </View>
          </View>
        ) : !snapshot ? (
          <View style={styles.centerBox}>
            <Loading />
            <Text style={captionStyle(theme)}>正在同步工作区事项树…</Text>
          </View>
        ) : !hasAnyMatters ? (
          <View style={styles.centerBox}>
            <View
              style={[
                styles.emptyCard,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Icon icon={companionIcons.kanban} size={20} color={theme.colors.foregroundMuted} />
              <Text style={[headingStyle(theme), { fontSize: 13 }]}>暂无子智能体事项</Text>
              <Text style={[captionStyle(theme), { textAlign: "center", lineHeight: 18 }]}>
                主会话派发子智能体后会自动归集到这里（旁聊与 AI 审阅已自动隔离）。
              </Text>
            </View>
          </View>
        ) : !hasVisibleCards ? (
          <View style={styles.centerBox}>
            <Text style={captionStyle(theme)}>当前筛选条件下没有匹配的事项</Text>
            {hasActiveFilter ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setSearchQuery("");
                  setTimePreset("all");
                }}
                style={[
                  styles.resetFilterBtn,
                  {
                    borderColor: activeChipBorder,
                    backgroundColor: activeChipBg,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: "600", color: activeChipText }}>
                  清空筛选条件
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <ScrollView
            style={styles.grow}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            {(
              [
                { key: "active", label: `进行中 ${groups.active.length}`, items: groups.active },
                { key: "done", label: `已完结 ${groups.done.length}`, items: groups.done },
                { key: "archived", label: `已归档 ${groups.archived.length}`, items: groups.archived },
              ] as const
            ).map((section) => {
              if (section.items.length === 0) return null;
              const isCollapsed = Boolean(collapsedGroups[section.key]);
              return (
                <View key={section.key} style={styles.sectionBlock}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      setCollapsedGroups((prev) => ({ ...prev, [section.key]: !prev[section.key] }))
                    }
                    style={styles.sectionHeader}
                  >
                    <Icon
                      icon={isCollapsed ? companionIcons.chevronRight : companionIcons.chevronDown}
                      size={12}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text style={[captionStyle(theme), { fontWeight: "600" }]}>{section.label}</Text>
                  </Pressable>

                  {!isCollapsed
                    ? section.items.map((card) => (
                        <MatterBoardCardView
                          key={card.agentId}
                          card={card}
                          platform={layout.platform}
                          effectMode={displayPrefs.runningEffect}
                          theme={theme}
                          expandedL2={Boolean(expandedL2Map[card.agentId])}
                          promptOpen={promptOpenId === card.agentId}
                          promptDraft={promptDrafts[card.agentId] ?? ""}
                          busy={busyId === card.agentId}
                          onToggleL2={() =>
                            setExpandedL2Map((prev) => ({
                              ...prev,
                              [card.agentId]: !prev[card.agentId],
                            }))
                          }
                          onTogglePrompt={() =>
                            setPromptOpenId((prev) => (prev === card.agentId ? null : card.agentId))
                          }
                          onPromptChange={(txt) =>
                            setPromptDrafts((prev) => ({ ...prev, [card.agentId]: txt }))
                          }
                          onSendPrompt={() => void handleSendPrompt(card.agentId)}
                          onOpenAgent={handleOpenAgent}
                          onClearAttention={() => void handleClearAttention(card.agentId)}
                          onComplete={() => void handleComplete(card.agentId)}
                          onArchive={() => void handleArchive(card)}
                          onUnarchive={() => void handleUnarchive(card)}
                        />
                      ))
                    : null}
                </View>
              );
            })}
          </ScrollView>
        )}
      </View>
    );
  };
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  grow: { flex: 1, minHeight: 0 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerLeft: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 },
  runningBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 1,
  },
  runningBadgeText: {
    fontSize: 10.5,
    fontWeight: "600",
    lineHeight: 14,
  },
  headerRight: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
  chipBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    minHeight: 24,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchRow: { paddingHorizontal: 10, paddingTop: 8, paddingBottom: 4 },
  searchShell: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    minHeight: 38,
    paddingLeft: 10,
    paddingRight: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: {
    flex: 1,
    minHeight: 36,
    paddingVertical: 6,
    paddingHorizontal: 0,
    fontSize: 13,
    textAlignVertical: "center",
    includeFontPadding: false,
  },
  searchClearBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  centerBox: { flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 20 },
  emptyCard: {
    width: "100%",
    maxWidth: 320,
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 18,
    paddingVertical: 18,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  resetFilterBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scrollContent: { paddingHorizontal: 10, paddingTop: 6, paddingBottom: 16, gap: 10 },
  sectionBlock: { gap: 7 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 2,
    paddingVertical: 3,
  },
  cardInner: { width: "100%", paddingHorizontal: 11, paddingVertical: 9, gap: 6 },
  cardMainPress: { width: "100%", gap: 6 },
  cardTop: { flexDirection: "row", alignItems: "center", gap: 7, minHeight: 20 },
  accentBar: { width: 3, height: 14, borderRadius: 999, flexShrink: 0 },
  cardTitle: { flex: 1, minWidth: 0, fontSize: 13 },
  cardStatus: { fontSize: 11, flexShrink: 0 },
  cardSummary: { fontSize: 12, lineHeight: 17, paddingLeft: 10 },
  attentionBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginLeft: 10,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
  attentionText: {
    flex: 1,
    minWidth: 0,
    fontSize: 11.5,
    fontWeight: "500",
  },
  progressRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 10 },
  progressTrack: { flex: 1, height: 3, borderRadius: 999, overflow: "hidden" },
  progressFill: { height: "100%", borderRadius: 999 },
  progressLabel: { fontSize: 10.5, flexShrink: 0 },
  cardFoot: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: 8,
    gap: 6,
  },
  footLeft: { flexDirection: "row", alignItems: "center", gap: 6 },
  footRight: { flexDirection: "row", alignItems: "center", gap: 4 },
  microBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 26,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 6,
  },
  microIconBtn: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  l2Box: {
    marginTop: 2,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  l2Row: { flexDirection: "row", alignItems: "center", gap: 5, paddingVertical: 3 },
  l2Glyph: {
    fontSize: 11,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    width: 10,
  },
  l2Title: { flex: 1, minWidth: 0, fontSize: 11.5 },
  quickPromptRow: { flexDirection: "row", alignItems: "center", gap: 7, marginTop: 2 },
  quickInput: {
    flex: 1,
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
    textAlignVertical: "center",
    includeFontPadding: false,
  },
  quickSendBtn: {
    width: 36,
    height: 36,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
});
