import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useAgent, usePaseo, useRpc,
  useTranslation,
  useWorkspaceLayout,
  type PluginClientContext,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import {
  boardArchiveMatterRpc,
  boardClearAttentionRpc,
  boardCompleteMatterRpc,
  boardSendMessageRpc,
  boardGetRpc, boardSetSortOrderRpc, boardSetSortModeRpc,
  boardSetWorkspacePrefsRpc,
  boardUnarchiveMatterRpc,
  type MatterCard, type MatterAttentionItem,
  type MatterSortMode,
} from "../../shared/matter-contracts";
import { companionIcons } from "../icons";
import { useCompanionPreferences } from "../settings";
import { CometCardFrame, isDarkTheme, statusSurfaceColors } from "../status/comet-border";
import { useSidebarDisplayPrefs } from "../status/display-prefs";
import { captionStyle, headingStyle, type Theme } from "../ui-kit";
import { useSharedWorkspaceBoard } from "./board-store";
import {
  createDefaultMatterFilterState,
  filterDoneMatters, formatTimeFilterButtonLabel, matchesMatterSearchQuery,
  type MatterTimeRangePreset,
} from "./done-filter";
import { formatMatterActionFailure, translateMatterGeneratedMessage } from "./generated-message";
import { matterMessages, type MatterTranslate } from "./messages";
import {
  formatMatterActivitySummary,
  mapMatterCardToLiveStatus,
  matterStatusLabel,
  sanitizeMatterSummary,
} from "./model";
import { openMatterAgentInMainPane } from "./open-agent";
import { applySubsetOrderToFull, moveIdByDelta, sortMatterCards } from "./sort-order";

import {
  Action as PanelAction, AgentRow, SectionHeader, Segments, TaskList, Timer, agentRowHeight, panelColors, type Palette,
} from "./execution-panel-elements";
import {
  agentClock, agentElapsedMs, boundApproval, buildNestedSubagentBatchTree, formatCompactElapsed, rowElapsedMs,
  matchesApproval, sampleApproval, summarizeSubagentBatchPurpose, visibleTreeRows,
  type AgentTone, type ApprovalBinding, type BatchAgent, type TreeRow,
} from "./execution-panel-model";
import { observeSubtasks, type TaskState } from "./execution-timeline";

// Native labels may wrap, while the shared control keeps a single line.
function Action(props: Parameters<typeof PanelAction>[0]) {
  if (agentRowHeight < 44) return <PanelAction {...props} />;
  const { label, accessibilityLabel, disabled, expanded, onPress, color } = props;
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label}
    accessibilityState={{ disabled, expanded }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [styles.touchAction, { opacity: pressed || disabled ? 0.55 : 1 }]}>
    <Text style={[styles.detail, { color }]}>{label}</Text>
  </Pressable>;
}

const isPermission = (item: MatterAttentionItem) =>
  item.source === "permission" || item.source === "subagent_permission";
const running = (status: string) => status === "running" || status === "initializing";

function hasActiveWorkOrApproval(card: MatterCard) {
  return running(card.agentStatus) || card.hasRunningDescendant || card.attentions.some(isPermission) ||
    [...card.subagents, ...(card.batchMembers ?? [])].some(member =>
      member.pendingPermissionCount > 0 || running(member.status));
}

function protectedMatter(card: MatterCard) {
  return card.archived || card.hidden || card.agentStatus === "error" || !!card.hasLiveError || card.status === "working" || hasActiveWorkOrApproval(card) ||
    (card.status === "waiting_user" && !card.attentions.some(item => item.source === "reported"));
}

function attentionCleared(card: MatterCard) {
  // An explicit working report can remain after acknowledging a historical error.
  return !card.archived && !card.hidden && !card.hasLiveError && card.agentStatus !== "error" &&
    !hasActiveWorkOrApproval(card) && !card.needsUser && !card.attentions.length &&
    card.status !== "waiting_user" && card.status !== "error";
}

function cardRows(card: MatterCard, t: MatterTranslate, previous: readonly TreeRow[] = []) {
  const old = new Map(previous.map(row => [row.id, row]));
  const now = Date.now();
  const members = card.batchMembers ?? card.subagents;
  const parents = new Set(members.filter(m => !m.parentAgentId || m.parentAgentId === card.agentId)
    .map(m => m.agentId));
  const approvals = new Set(card.attentions.filter(isPermission).map(item => item.agentId));
  const agents: BatchAgent[] = members.map((m, index) => {
    const prior = old.get(m.agentId);
    const workspaceId = m.workspaceId ?? card.workspaceId;
    const tone = m.pendingPermissionCount || approvals.has(m.agentId) ? "permission" :
      running(m.status) ? "running" : m.status === "error" || m.lastError || m.turnOutcome === "failed" ? "error" :
      m.turnOutcome === "canceled" ? "stopped" : "done";
    return {
      id: m.agentId,
      workspaceId,
      parentId: m.parentAgentId && parents.has(m.parentAgentId) ? m.parentAgentId : card.agentId,
      title: translateMatterGeneratedMessage(m.titleMessage, t) ?? m.title,
      tone,
      ...agentClock(tone, m, prior?.observedAtMs != null && prior.workspaceId === workspaceId ? prior : undefined, now),
      // The wire format provides batch order but no per-member creation time.
      createdAtMs: index,
      provider: m.provider,
      model: m.model,
      modeId: m.modeId,
    };
  });
  return buildNestedSubagentBatchTree(card.agentId, agents, new Set(agents.map(a => a.id)), true);
}

function cardMatches(card: MatterCard, query: string, t: MatterTranslate) {
  if (!query.trim()) return true;
  return matchesMatterSearchQuery({
    title: [card.title, translateMatterGeneratedMessage(card.titleMessage, t),
      ...(card.batchMembers ?? card.subagents).flatMap(m => [m.title, translateMatterGeneratedMessage(m.titleMessage, t)])].join("\n"),
    summary: [card.summary, translateMatterGeneratedMessage(card.summaryMessage, t)].join("\n"),
    stage: card.stage,
    needsUserReason: [card.needsUserReason, translateMatterGeneratedMessage(card.needsUserReasonMessage, t)].join("\n"),
  }, query);
}

type RunAction = (action: () => Promise<void>) => void;
type AgentHandle = ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>;

function useBoardAgent(id: string, hostId: string, workspaceId: string) {
  const paseo = usePaseo();
  const ref = useAgent(id, agent =>
    agent.hostId === hostId && agent.ref.hostId === hostId && agent.ref.id === id &&
    agent.workspaceId === workspaceId ? agent.ref : null);
  return useMemo(() => ref ? paseo.agents.ref(ref) : null, [paseo, ref]);
}

// The engine labels an approval with the request title, falling back to its
// tool name. An unchanged description alone cannot establish that identity.
type BoardApproval = ApprovalBinding & { label?: string; description?: string };
function sampleBoardApproval(requests: Parameters<typeof sampleApproval>[0]): BoardApproval | null {
  const binding = sampleApproval(requests);
  if (!binding) return null;
  const label = requests[0].title?.trim() || requests[0].name?.trim();
  return { ...binding, label, description: requests[0].description?.trim() };
}

async function submitApproval(handle: AgentHandle, agentId: string, workspaceId: string,
  binding: BoardApproval, stillShown: () => boolean) {
  const before = (await handle.refresh())?.agent;
  if (!stillShown() || before?.id !== agentId || before.workspaceId !== workspaceId ||
      !matchesApproval(binding, before.pendingPermissions) ||
      sampleBoardApproval(before.pendingPermissions)?.label !== binding.label) return false;
  await handle.respondToPermission({ requestId: binding.requestId, response: { behavior: "allow" } });
  const after = (await handle.refresh())?.agent;
  return after?.id === agentId && after.workspaceId === workspaceId &&
    !after.pendingPermissions.some(request => request.id === binding.requestId);
}

function Approval({ card, id, hostId, workspaceId, colors, busy, connected, run, open, submitted }: {
  card: MatterCard; id: string; hostId: string; workspaceId: string; colors: Palette; busy: boolean; connected: boolean;
  run: RunAction; open(): void; submitted: Set<string>;
}) {
  const { t } = useTranslation(matterMessages);
  const toast = useToast();
  const handle = useBoardAgent(id, hostId, workspaceId);
  const requests = card.attentions.filter(item => isPermission(item) && item.agentId === id);
  const item = requests.length === 1 ? requests[0] : null;
  const member = (card.batchMembers ?? card.subagents).find(m => m.agentId === id);
  const expected = connected && !card.archived && (!member || member.pendingPermissionCount === 1)
    ? item?.permissionId : null;
  const boardLabel = item?.summaryMessage?.values?.label;
  const [sample, setSample] = useState<BoardApproval | null>(null);
  const activity = useAgent(id, agent => agent.lastActivityAt);
  useEffect(() => {
    let current = true;
    setSample(null);
    if (handle && expected) {
      void handle.refresh().then(result => {
        const agent = result?.agent;
        if (current && agent?.id === id && agent.workspaceId === workspaceId) {
          setSample(sampleBoardApproval(agent.pendingPermissions));
        }
      }).catch(() => {});
    }
    return () => { current = false; };
  }, [expected, id, workspaceId, handle, activity]);
  const binding = expected && sample &&
    (!boardLabel || boardLabel === sample.label) &&
    (!item?.detail?.trim() || item.detail.trim() === sample.description) &&
    boundApproval(sample, expected) ? sample : null;
  const shown = useRef<ApprovalBinding | null>(null);
  useLayoutEffect(() => {
    shown.current = binding;
    return () => { shown.current = null; };
  }, [binding]);
  const key = JSON.stringify([hostId, workspaceId, id, expected]);
  const title = translateMatterGeneratedMessage(item?.agentTitleMessage, t) ?? item?.agentTitle ?? member?.title ?? card.title;
  function allow() {
    if (!handle || !binding || submitted.has(key)) return;
    run(async () => {
      if (submitted.has(key) || shown.current !== binding) return;
      submitted.add(key);
      try {
        const confirmed = await submitApproval(handle, id, workspaceId, binding, () => shown.current === binding);
        if (!confirmed) throw new Error();
        toast.show(t("panelApprovalSuccess"), { variant: "success" });
      } catch {
        toast.error(t("panelApprovalFailed"));
        if (shown.current) open();
      }
    });
  }
  return <View style={[styles.approval, { borderLeftColor: colors.marks.permission }]}>
    <Text selectable style={[styles.detail, { color: colors.permission }]}>
      {binding?.detail ?? t("permissionDetail")}
    </Text>
    <View style={styles.actions}>
      {binding && !submitted.has(key) && <Action label={t("panelAllow")} color={colors.permission}
        accessibilityLabel={[t("panelAllowTool"), title, binding.detail].join(" · ")} disabled={busy} onPress={allow} />}
      <Action label={t("panelOpen")} accessibilityLabel={t("openMatter", { title })} color={colors.running} onPress={open} />
    </View>
  </View>;
}

const MatterBoardCardView = memo(function MatterBoardCardView({
  card, hostId, platform, selected, compactActions, effectMode, theme, expanded, promptOpen,
  promptDraft, busy, connected, run, submitted, onToggle, onTogglePrompt, onPromptChange,
  onSendPrompt, onOpenAgent, onClearAttention, onComplete, onArchive, onUnarchive,
  moveUp, moveDown,
}: {
  card: MatterCard;
  hostId: string;
  platform: "ios" | "android" | "web";
  selected: boolean;
  compactActions: boolean;
  effectMode: "comet" | "subtle" | "breathe";
  theme: Theme;
  expanded: boolean;
  promptOpen: boolean;
  promptDraft: string;
  busy: boolean;
  connected: boolean;
  run: RunAction;
  submitted: Set<string>;
  onToggle(): void;
  onTogglePrompt(): void;
  onPromptChange(text: string): void;
  onSendPrompt(): void;
  onOpenAgent(agentId: string, workspaceId: string): void;
  onClearAttention(): void;
  onComplete(): void;
  onArchive(): void;
  onUnarchive(): void;
  moveUp?: () => void;
  moveDown?: () => void;
}) {
  const { t } = useTranslation(matterMessages);
  const colors = panelColors(theme);
  const liveStatus = mapMatterCardToLiveStatus(card);
  const surface = statusSurfaceColors(liveStatus, theme, selected, false);
  const tone: AgentTone = liveStatus === "permission" || liveStatus === "error" || liveStatus === "running"
    ? liveStatus : "done";
  const title = translateMatterGeneratedMessage(card.titleMessage, t) ?? card.title;
  const summary = translateMatterGeneratedMessage(card.needsUserReasonMessage, t) ||
    card.needsUserReason?.trim() || formatMatterActivitySummary(card.summary, card.summaryMessage, t) ||
    sanitizeMatterSummary(card.stage);
  const previous = useRef<TreeRow[]>([]);
  const rows = useMemo(() => cardRows(card, t, previous.current), [card, t]);
  useLayoutEffect(() => { previous.current = rows; }, [rows]);
  const purpose = summarizeSubagentBatchPurpose(rows);
  const handle = useBoardAgent(card.agentId, hostId, card.workspaceId);
  const [tasks, setTasks] = useState<TaskState | null>(null);
  useEffect(() => {
    setTasks(null);
    if (expanded && handle && connected && !card.archived) return observeSubtasks(handle.timeline, setTasks);
  }, [expanded, handle, connected, card.turnId, card.archived]);
  const [, setNow] = useState(Date.now);
  const now = Date.now();
  const background = useAgent(card.agentId, agent =>
    agent.hostId === hostId && agent.workspaceId === card.workspaceId &&
    !running(agent.status) && agent.backgroundWork.count > 0);
  const ownPending = card.attentions.some(item => item.agentId === card.agentId && isPermission(item));
  const ticking = connected && !card.archived && (ownPending || purpose.approvals > 0 ||
    (expanded && (running(card.agentStatus) || purpose.running > 0 || tasks?.tasks.some(task => task.status === "in_progress"))));
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking, card.turnStartedAt, card.turnEndedAt, expanded]);
  const start = card.turnStartedAt ?? card.lastTurnStartedAt;
  const elapsed = formatCompactElapsed(agentElapsedMs(ownPending ? "permission" : running(card.agentStatus) ? "running" : "done",
    now, start, null, card.turnEndedAt ?? card.completedAt, start));
  const protectedCard = protectedMatter(card) || !!background;
  const canEdit = !busy && connected;
  const hasDraft = Boolean(promptDraft.trim());
  const approvals = new Set(card.attentions.filter(isPermission).map(i => i.agentId));
  const otherAttention = card.attentions.find(item => !isPermission(item));
  const workspaceFor = (id: string) => rows.find(row => row.id === id)?.workspaceId ??
    card.attentions.find(item => item.agentId === id)?.workspaceId ?? card.workspaceId;
  const approval = (id: string) => <Approval key={id} card={card} id={id} hostId={hostId} workspaceId={workspaceFor(id)}
    colors={colors} busy={busy} run={run} connected={connected && workspaceFor(id) === card.workspaceId}
    submitted={submitted} open={() => onOpenAgent(id, workspaceFor(id))} />;
  const purposeLine = purpose.title && purpose.title !== title ? purpose.title : "";
  return (
    <CometCardFrame active={liveStatus === "running" && connected} selected={selected}
      barColor={colors.marks[tone]} rx={10} lenPct={44} durSec={3.3} effectMode={effectMode}
      platform={platform} theme={theme} backgroundColor={surface.backgroundColor} borderColor={surface.borderColor}>
      <View style={styles.cardInner} testID={`matter-board-card-${card.agentId}`}>
        <SectionHeader colors={colors} tone={tone} badge={matterStatusLabel(card, t)}
          title={title} expanded={expanded} toggle={onToggle}>
          <Timer text={elapsed} color={colors[tone]} />
        </SectionHeader>
        <Pressable accessibilityRole="button" accessibilityLabel={t("openMatter", { title })}
          accessibilityValue={{ text: summary ?? title }} style={styles.summary} onPress={() => onOpenAgent(card.agentId, card.workspaceId)}>
          <Text numberOfLines={expanded ? 4 : 1} style={[styles.detail, { color: colors.muted }]}>
            {summary || purposeLine || (background ? t("panelBackgroundWork") : t("panelOpen"))}
          </Text>
          {expanded && summary && purposeLine ? <Text numberOfLines={2} style={[styles.detail, { color: colors.text }]}>
            {purposeLine}
          </Text> : null}
        </Pressable>
        {background && (summary || purposeLine) && <Text style={[styles.detail, { color: colors.running }]}>
          {t("panelBackgroundWork")}
        </Text>}
        {!expanded && <Segments colors={colors} tones={rows.length ? rows.map(row => row.tone) : [tone]} />}
        {expanded && !!tasks?.tasks.length && <TaskList colors={colors} tasks={tasks.tasks} now={now} expanded />}
        {expanded && rows.length > 0 && <Text style={[styles.detail, { color: colors.muted }]}>
          {t("panelAgents", { ratio: t("ratio", { current: rows.filter(r => r.tone === "done").length, total: rows.length }) })}
          {purpose.approvals ? t("panelApproval", { count: purpose.approvals }) :
            purpose.running ? t("panelRunning", { count: purpose.running }) : ""}
        </Text>}
        {[...approvals].filter(id => !rows.some(row => row.id === id)).map(approval)}
        <View>
          {visibleTreeRows(rows, expanded).map(row => (
            <View key={row.id}>
              <AgentRow row={row} colors={colors} compact={compactActions} status
                elapsed={formatCompactElapsed(rowElapsedMs(row, now))} open={() => onOpenAgent(row.id, workspaceFor(row.id))} />
              {row.tone === "permission" && approval(row.id)}
            </View>
          ))}
        </View>
        {otherAttention && <Pressable accessibilityRole="button" style={styles.summary}
          accessibilityLabel={t("openMatter", { title: otherAttention.agentTitle })}
          onPress={() => onOpenAgent(otherAttention.agentId, workspaceFor(otherAttention.agentId))}>
          <Text numberOfLines={2} style={[styles.detail, { color: colors[tone] }]}>
            {translateMatterGeneratedMessage(otherAttention.recommendationMessage, t) ??
              otherAttention.recommendation ?? t("handleAttention")}
          </Text>
        </Pressable>}
        <View style={styles.actions}>
          <Action label={t("panelOpen")} accessibilityLabel={t("openMatter", { title })} color={colors.running}
            onPress={() => onOpenAgent(card.agentId, card.workspaceId)} />
          {!card.archived && <Action label={t(promptOpen ? "collapse" : "followUp")} color={colors.running}
            accessibilityLabel={promptOpen ? t("collapsePrompt") : t("followUpMatter", { title })}
            expanded={promptOpen} onPress={onTogglePrompt} />}
          {moveUp && <Action label={t("moveUp")} color={colors.muted} disabled={!canEdit} onPress={moveUp} />}
          {moveDown && <Action label={t("moveDown")} color={colors.muted} disabled={!canEdit} onPress={moveDown} />}
          {!protectedCard && (card.attentions.length > 0 || card.needsUser) &&
            <Action label={t("clearAttention")} color={colors.permission} disabled={!canEdit} onPress={onClearAttention} />}
          {!protectedCard && card.status !== "done" &&
            <Action label={t("markDone")} color={colors.done} disabled={!canEdit} onPress={onComplete} />}
          {card.archived ? <Action label={t("restore")} color={colors.running} disabled={!canEdit} onPress={onUnarchive} /> :
            !protectedCard && card.status !== "waiting_user" &&
            <Pressable accessibilityRole="button" accessibilityLabel={t("archiveMatter", { title })}
              style={styles.archive} disabled={!canEdit} onPress={onArchive}>
              <Icon icon={companionIcons.archive} size={14} color={colors.muted} />
            </Pressable>}
        </View>
        {/* Inline Quick Route Prompt Input */}
        {promptOpen ? (
          <View style={styles.quickPromptRow}>
            <TextInput
              autoFocus
              value={promptDraft}
              onChangeText={onPromptChange}
              accessibilityLabel={t("followUpPlaceholder")}
              placeholder={t("followUpPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              returnKeyType="send"
              onSubmitEditing={onSendPrompt}
              onKeyPress={(e) => {
                if (e.nativeEvent.key === "Escape") onTogglePrompt();
              }}
              style={[
                styles.quickInput,
                compactActions && styles.quickInputCompact,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                },
              ]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("sendFollowUp")}
              disabled={!canEdit || !hasDraft}
              onPress={onSendPrompt}
              style={[
                styles.quickSendBtn,
                compactActions && styles.quickSendBtnCompact,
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
  const translateAction: MatterTranslate = (key, ...args) => client.i18n.t(matterMessages, key, ...args);
  function ActiveMatterBoardPanel({ workspaceId, theme, layout, host }: PluginWorkspacePanelProps) {
    const mounted = useRef(false);
    useLayoutEffect(() => {
      mounted.current = true;
      return () => { mounted.current = false; };
    }, []);
    const { t } = useTranslation(matterMessages);
    const toast = useToast();
    const displayPrefs = useSidebarDisplayPrefs();
    const getBoard = useRpc(boardGetRpc);
    const setSortOrderRpc = useRpc(boardSetSortOrderRpc);
    const setSortModeRpc = useRpc(boardSetSortModeRpc);
    const setWorkspacePrefsRpc = useRpc(boardSetWorkspacePrefsRpc);
    const sendMessageRpc = useRpc(boardSendMessageRpc);
    const clearAttentionRpc = useRpc(boardClearAttentionRpc);
    const completeMatterRpc = useRpc(boardCompleteMatterRpc);
    const archiveMatterRpc = useRpc(boardArchiveMatterRpc);
    const unarchiveMatterRpc = useRpc(boardUnarchiveMatterRpc);

    const activeFocusedAgentId = useWorkspaceLayout(workspaceId, (state) => {
      const mainPane =
        state.panes.find(p => p.id === state.focusedPaneId && p.kind !== "explorer" && p.activeTabId) ??
        state.panes.find(p => p.kind !== "explorer" && p.activeTabId);
      if (!mainPane?.activeTabId) return null;
      const activeTab = state.tabs.find((t) => t.id === mainPane.activeTabId);
      if (activeTab?.panelId === "paseo/agent" && typeof activeTab.params.agentId === "string") {
        return activeTab.params.agentId;
      }
      return null;
    });

    const { snapshot, connectionStatus, status: boardStatus, error: boardError, retry: retryBoard, driver } =
      useSharedWorkspaceBoard(workspaceId, activeFocusedAgentId, host.id);
    const [searchQuery, setSearchQuery] = useState("");
    const [timePreset, setTimePreset] = useState<MatterTimeRangePreset>("all");
    const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({ archived: true });
    const [promptOpenId, setPromptOpenId] = useState<string | null>(null);
    const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({});
    const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
    const locks = useRef(new Set<string>());
    const draftVersions = useRef(new Map<string, number>());
    const [submitted] = useState(() => new Set<string>());
    const connected = connectionStatus === "live";
    const sortMode: MatterSortMode = snapshot?.sortMode ?? "default";
    const [filterClock, setFilterClock] = useState(Date.now);
    useEffect(() => {
      if (timePreset === "all") return;
      const delay = timePreset === "today" ? new Date().setHours(24, 0, 0, 0) - Date.now() : 60_000;
      const timer = setTimeout(() => setFilterClock(Date.now()), delay);
      return () => clearTimeout(timer);
    }, [timePreset, filterClock]);
    const groups = useMemo(() => {
      const all = sortMatterCards(snapshot?.matters ?? [], sortMode, snapshot?.manualOrder).filter(m =>
        !m.hidden && (m.archived || !snapshot?.hideDone || m.status !== "done") && cardMatches(m, searchQuery, t));
      const active = all.filter(m => !m.archived && m.status !== "done");
      const done = filterDoneMatters(all.filter(m => !m.archived && m.status === "done"),
        { ...createDefaultMatterFilterState(), preset: timePreset }, filterClock).items;
      const archived = all.filter(m => m.archived);
      return { active, done, archived };
    }, [searchQuery, snapshot, sortMode, t, timePreset, filterClock]);

    function handleOpenAgent(targetAgentId: string, targetWorkspace = workspaceId) {
      openMatterAgentInMainPane(client.workspaceLayout(targetWorkspace), targetAgentId);
    }

    async function handleCycleRootView() {
      const candidates = snapshot?.rootCandidates ?? [];
      const index = snapshot?.viewMode === "auto" ? 0 :
        candidates.findIndex(c => c.agentId === snapshot?.selectedRootAgentId) + 1;
      const next = snapshot?.viewMode === "all_top_level" ? "auto" : candidates[index] ? "root" : "all_top_level";
      try {
        await setWorkspacePrefsRpc({
          workspaceId, viewMode: next, selectedRootAgentId: next === "root" ? candidates[index].agentId : null,
        });
      } catch { toast.error(t("switchRootError")); }
    }

    async function handleCycleSort() {
      const next: MatterSortMode = sortMode === "default" ? "created" : sortMode === "created" ? "manual" : "default";
      try { await setSortModeRpc({ workspaceId, sortMode: next }); }
      catch { toast.error(t("switchSortError")); }
    }

    function handleCycleTimePreset() {
      const order: MatterTimeRangePreset[] = ["all", "today", "1d", "7d", "30d"];
      setFilterClock(Date.now());
      setTimePreset(order[(order.indexOf(timePreset) + 1) % order.length]);
    }

    async function run(agentId: string, action: () => Promise<void>) {
      if (!mounted.current || !connected || locks.current.has(agentId)) return;
      locks.current.add(agentId);
      setBusyIds(new Set(locks.current));
      try { await action(); }
      finally {
        locks.current.delete(agentId);
        setBusyIds(new Set(locks.current));
      }
    }

    const sorting = useRef(false);
    function move(card: MatterCard, section: readonly MatterCard[], delta: -1 | 1) {
      if (!snapshot || sorting.current || card.workspaceId !== workspaceId) return;
      const ordered = moveIdByDelta(section.filter(item => item.workspaceId === workspaceId).map(item => item.agentId), card.agentId, delta);
      const orderedAgentIds = applySubsetOrderToFull(snapshot.matters.filter(item => item.workspaceId === workspaceId).map(item => item.agentId), ordered);
      void run(card.agentId, async () => {
        sorting.current = true;
        try { await setSortOrderRpc({ workspaceId, orderedAgentIds }); }
        catch { toast.error(t("switchSortError")); }
        finally { sorting.current = false; }
      });
    }

    function handleSendPrompt(agentId: string) {
      const message = promptDrafts[agentId]?.trim();
      if (!message) return;
      const version = draftVersions.current.get(agentId);
      void run(agentId, async () => {
        try {
          const res = await sendMessageRpc({ workspaceId, agentId, message });
          if (!res.ok) { toast.error(res.error || t("sendError")); return; }
          if (draftVersions.current.get(agentId) === version) {
            setPromptDrafts(prev => ({ ...prev, [agentId]: "" }));
            setPromptOpenId(prev => prev === agentId ? null : prev);
          }
          toast.show(t("sent"), { variant: "success" });
        } catch { toast.error(t("sendError")); }
      });
    }

    function resolveMatter(card: MatterCard, complete: boolean) {
      const agentId = card.agentId;
      if (card.workspaceId !== workspaceId || protectedMatter(card)) return;
      const read = async () => {
        const board = await getBoard({ workspaceId, focusedAgentId: activeFocusedAgentId });
        return board.matters.find(m => m.workspaceId === workspaceId && m.agentId === agentId);
      };
      void run(agentId, async () => {
        try {
          const before = await read();
          if (!mounted.current) return;
          if (!before || protectedMatter(before) || before.turnId !== card.turnId ||
              before.statusChangedAt !== card.statusChangedAt || before.resolutionToken !== card.resolutionToken) {
            toast.error(t("boardStale"));
            return;
          }
          const input = { workspaceId, agentId, expectedResolutionToken: card.resolutionToken };
          const result = complete ? await completeMatterRpc(input) : await clearAttentionRpc(input);
          if (!mounted.current) return;
          if ("issue" in result) {
            toast.error(t("boardStale"));
            return;
          }
          // Mutation responses may be computed for a different automatic root.
          const after = await read();
          if (!mounted.current) return;
          if (!after || after.turnId !== card.turnId || after.turnStartedAt !== card.turnStartedAt ||
              (complete ? protectedMatter(after) || after.status !== "done" : !attentionCleared(after))) {
            toast.error(t("boardStale"));
            return;
          }
          toast.show(t(complete ? "markedDone" : "clearedAttention"), { variant: "success" });
        } catch {
          if (mounted.current) toast.error(t(complete ? "markDoneError" : "clearAttentionError"));
        }
      });
    }

    async function handleArchive(card: MatterCard) {
      if (card.status === "working" || card.hasRunningDescendant) {
        toast.show(client.i18n.t(matterMessages, "archiveRunning"), { variant: "info" });
        return;
      }
      if (card.status === "waiting_user") {
        toast.show(client.i18n.t(matterMessages, "archiveAttention"), { variant: "info" });
        return;
      }
      try {
        const result = await archiveMatterRpc({ workspaceId, agentId: card.agentId });
        if ("issue" in result) {
          toast.error(formatMatterActionFailure(result, "archive", translateAction));
          return;
        }
        const title = translateMatterGeneratedMessage(card.titleMessage, translateAction) ?? card.title;
        toast.show(translateAction("archivedMatter", { title }), { variant: "info" });
      } catch (err) {
        toast.error((err instanceof Error && err.message) || client.i18n.t(matterMessages, "archiveError"));
      }
    }

    async function handleUnarchive(card: MatterCard) {
      try {
        const result = await unarchiveMatterRpc({ workspaceId, agentId: card.agentId });
        if ("issue" in result) {
          toast.error(formatMatterActionFailure(result, "restore", translateAction));
          return;
        }
        const title = translateMatterGeneratedMessage(card.titleMessage, translateAction) ?? card.title;
        toast.show(translateAction("restoredMatter", { title }), { variant: "success" });
      } catch (err) {
        toast.error((err instanceof Error && err.message) || client.i18n.t(matterMessages, "restoreError"));
      }
    }

    const timeLabel = formatTimeFilterButtonLabel({ ...createDefaultMatterFilterState(), preset: timePreset }, t);
    const sortLabel = t(sortMode === "created" ? "sortTime" : sortMode === "manual" ? "sortManual" : "sortPriority");

    const runningCount = snapshot?.summary.workingCount ?? 0;
    const visibleCount = snapshot?.summary.visibleCount ?? 0;
    const hasAnyMatters = visibleCount > 0 || !!snapshot?.matters.some(m => m.archived && !m.hidden);
    const hasActiveFilter = Boolean(searchQuery.trim()) || timePreset !== "all";
    const hasVisibleCards =
      groups.active.length > 0 || groups.done.length > 0 || groups.archived.length > 0;

    const dark = isDarkTheme(theme);
    const desktopCompact = layout.platform === "web" && !layout.compact;
    const activeChipBg = dark ? "rgba(59, 130, 246, 0.16)" : "rgba(37, 99, 235, 0.09)";
    const activeChipBorder = dark ? "rgba(96, 165, 250, 0.36)" : "rgba(37, 99, 235, 0.28)";
    const activeChipText = dark ? "#60a5fa" : "#2563eb";

    const rootCandidates = snapshot?.rootCandidates ?? [];
    const activeRoot = rootCandidates.find((candidate) => candidate.agentId === snapshot?.selectedRootAgentId);
    const activeRootLabel =
      snapshot?.viewMode === "auto" ? t("autoRoot") : snapshot?.viewMode === "all_top_level"
        ? t("allRoots")
        : (
          translateMatterGeneratedMessage(activeRoot?.titleMessage, t) ||
          translateMatterGeneratedMessage(snapshot?.effectiveRootTitleMessage, t) ||
          activeRoot?.title ||
          snapshot?.effectiveRootTitle ||
          t("currentRoot")
        );

    return (
      <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]} testID="paseo-matter-board-panel">
        {driver}
        {snapshot && (connectionStatus === "error" || boardStatus === "error") && (
          <View style={styles.banner} testID="matter-board-disconnected">
            <Text style={[styles.memberTitle, { color: theme.colors.statusWarning }]}>{t("boardDisconnected")}</Text>
            <Action label={t("resync")} accessibilityLabel={t("resyncBoard")} color={theme.colors.accent} onPress={retryBoard} />
          </View>
        )}
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <View style={styles.headerLeft}>
            <Icon icon={companionIcons.kanban} size={13} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={[headingStyle(theme), { flexShrink: 1 }]}>
              {visibleCount > 0 ? t("counted", { label: t("tasks"), count: visibleCount }) : t("tasks")}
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
                  {t("runningCount", { count: runningCount })}
                </Text>
              </View>
            ) : null}
          </View>
          <View style={styles.headerRight}>
            {snapshot ? (
              <Pressable
                accessibilityRole="button"
                disabled={!connected}
                accessibilityLabel={t("cycleRoot")}
                accessibilityValue={{ text: activeRootLabel }}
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
              disabled={!connected}
              accessibilityLabel={t("cycleSort")}
              accessibilityValue={{ text: sortLabel }}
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
                {sortLabel}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("cycleTime")}
              accessibilityValue={{ text: timeLabel }}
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
        <View style={[styles.searchRow, desktopCompact && styles.searchRowCompact]}>
          <View
            style={[
              styles.searchShell,
              desktopCompact && styles.searchShellCompact,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Icon icon={companionIcons.search} size={desktopCompact ? 12 : 13} color={theme.colors.foregroundMuted} />
            <TextInput
              value={searchQuery}
              onChangeText={setSearchQuery}
              accessibilityLabel={t("search")}
              placeholder={t("search")}
              placeholderTextColor={theme.colors.foregroundMuted}
              returnKeyType="search"
              onKeyPress={(e) => {
                if (e.nativeEvent.key === "Escape" && searchQuery.length > 0) {
                  setSearchQuery("");
                }
              }}
              style={[
                styles.searchInput,
                desktopCompact && styles.searchInputCompact,
                { color: theme.colors.foreground },
              ]}
            />
            {searchQuery.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("clearSearch")}
                onPress={() => setSearchQuery("")}
                style={[styles.searchClearBtn, desktopCompact && styles.searchClearBtnCompact]}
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
              <Text style={[headingStyle(theme), { fontSize: 13 }]}>{t("boardUnavailable")}</Text>
              <Text style={[captionStyle(theme), { textAlign: "center", lineHeight: 18 }]}>
                {typeof boardError === "string" ? boardError : t(boardError?.key ?? "boardOffline")}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("resyncBoard")}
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
                  {t("resync")}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : !snapshot ? (
          <View style={styles.centerBox}>
            <ActivityIndicator size="small" color={theme.colors.accent} />
            <Text style={captionStyle(theme)}>{t("syncingBoard")}</Text>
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
              <Text style={[headingStyle(theme), { fontSize: 13 }]}>{t("boardEmpty")}</Text>
              <Text style={[captionStyle(theme), { textAlign: "center", lineHeight: 18 }]}>
                {t("boardEmptyHint")}
              </Text>
            </View>
          </View>
        ) : !hasVisibleCards ? (
          <View style={styles.centerBox}>
            <Text style={captionStyle(theme)}>{t("noMatches")}</Text>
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
                  {t("clearFilters")}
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
                { key: "active", label: t("sectionActive", { count: groups.active.length }), items: groups.active },
                { key: "done", label: t("sectionDone", { count: groups.done.length }), items: groups.done },
                { key: "archived", label: t("sectionArchived", { count: groups.archived.length }), items: groups.archived },
              ] as const
            ).map((section) => {
              if (section.items.length === 0) return null;
              const autoExpanded = section.key === "archived" && !!searchQuery.trim();
              const isCollapsed = !autoExpanded && Boolean(collapsedGroups[section.key]);
              return (
                <View key={section.key} style={styles.sectionBlock}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={autoExpanded} accessibilityLabel={section.label}
                    accessibilityState={{ expanded: !isCollapsed, disabled: autoExpanded }}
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
                    ? section.items.map((card, index) => (
                        <MatterBoardCardView
                          key={JSON.stringify([host.id, workspaceId, card.agentId])}
                          hostId={host.id}
                          submitted={submitted}
                          connected={connected && card.workspaceId === workspaceId}
                          run={action => void run(card.agentId, action)}
                          moveUp={sortMode === "manual" && index > 0 ? () => move(card, section.items, -1) : undefined}
                          moveDown={sortMode === "manual" && index + 1 < section.items.length ? () => move(card, section.items, 1) : undefined}
                          card={card}
                          platform={layout.platform}
                          selected={Boolean(
                            activeFocusedAgentId &&
                              (card.agentId === activeFocusedAgentId ||
                                (card.batchMembers ?? card.subagents).some((s) => s.agentId === activeFocusedAgentId)),
                          )}
                          compactActions={desktopCompact}
                          effectMode={displayPrefs.runningEffect}
                          theme={theme}
                          expanded={Boolean(expandedMap[card.agentId])}
                          promptOpen={promptOpenId === card.agentId}
                          promptDraft={promptDrafts[card.agentId] ?? ""}
                          busy={busyIds.has(card.agentId)}
                          onToggle={() =>
                            setExpandedMap((prev) => ({
                              ...prev,
                              [card.agentId]: !prev[card.agentId],
                            }))
                          }
                          onTogglePrompt={() =>
                            setPromptOpenId((prev) => (prev === card.agentId ? null : card.agentId))
                          }
                          onPromptChange={txt => {
                            draftVersions.current.set(card.agentId, (draftVersions.current.get(card.agentId) ?? 0) + 1);
                            setPromptDrafts(prev => ({ ...prev, [card.agentId]: txt }));
                          }}
                          onSendPrompt={() => void handleSendPrompt(card.agentId)}
                          onOpenAgent={handleOpenAgent}
                          onClearAttention={() => resolveMatter(card, false)}
                          onComplete={() => resolveMatter(card, true)}
                          onArchive={() => void run(card.agentId, () => handleArchive(card))}
                          onUnarchive={() => void run(card.agentId, () => handleUnarchive(card))}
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
  }

  return function MatterBoardPanel(props: PluginWorkspacePanelProps) {
    const { enableMatterBoard } = useCompanionPreferences();
    if (!enableMatterBoard) return null;
    return <ActiveMatterBoardPanel key={JSON.stringify([props.host.id, props.workspaceId])} {...props} />;
  };
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  grow: { flex: 1, minHeight: 0 },
  header: {
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerLeft: { flexDirection: "row", alignItems: "center", gap: 6, flexGrow: 1, minWidth: 0 },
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
  headerRight: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1, flexWrap: "wrap" },
  chipBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    minHeight: agentRowHeight,
    minWidth: agentRowHeight,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchRow: { paddingHorizontal: 10, paddingTop: 8, paddingBottom: 4 },
  searchRowCompact: { paddingTop: 6, paddingBottom: 3 },
  searchShell: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    minHeight: 44,
    paddingLeft: 10,
    paddingRight: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchShellCompact: {
    minHeight: 30,
    paddingLeft: 9,
    paddingRight: 4,
    borderRadius: 8,
  },
  searchInput: {
    flex: 1,
    minHeight: 44,
    paddingVertical: 6,
    paddingHorizontal: 0,
    fontSize: 13,
    textAlignVertical: "center",
    includeFontPadding: false,
  },
  searchInputCompact: {
    minHeight: 28,
    paddingVertical: 4,
    fontSize: 12,
  },
  searchClearBtn: {
    width: 44,
    height: 44,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  searchClearBtnCompact: {
    width: 24,
    height: 24,
    borderRadius: 12,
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
    minHeight: agentRowHeight, justifyContent: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scrollContent: { paddingHorizontal: 10, paddingTop: 6, paddingBottom: 16, gap: 10 },
  sectionBlock: { gap: 7 },
  sectionHeader: {
    minHeight: agentRowHeight,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 2,
    paddingVertical: 3,
  },
  cardInner: { width: "100%", paddingHorizontal: 11, paddingVertical: 6, gap: 4 },
  summary: { minHeight: agentRowHeight, justifyContent: "center", gap: 4 },
  banner: { flexDirection: "row", paddingHorizontal: 10, gap: 8, alignItems: "center" },
  memberTitle: { flex: 1, minWidth: 0, fontSize: 12, lineHeight: 17 },
  approval: { paddingHorizontal: 8, paddingTop: 5, borderLeftWidth: 2, marginLeft: 6 },
  detail: { fontSize: 11.5, lineHeight: 17 },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 12 },
  touchAction: { minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center", flexShrink: 1 },
  archive: { minWidth: agentRowHeight, minHeight: agentRowHeight, justifyContent: "center", alignItems: "center" },
  quickPromptRow: { flexDirection: "row", alignItems: "center", gap: 7, marginTop: 2 },
  quickInput: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
    textAlignVertical: "center",
    includeFontPadding: false,
  },
  quickInputCompact: {
    minHeight: 30,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
    fontSize: 12,
  },
  quickSendBtn: {
    width: 44,
    height: 44,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  quickSendBtnCompact: {
    width: 30,
    height: 30,
    borderRadius: 8,
  },
});
