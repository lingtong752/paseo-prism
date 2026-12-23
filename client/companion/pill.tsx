import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useAgent,
  useAgents,
  useHosts,
  usePaseo,
  useWorkspaceLayout,
  type AgentRef,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { forkQuoteKey, forkSeqKey } from "../../shared/contracts";
import { companionIcons } from "../icons";
import { attachExplorerLinkRedirector } from "../matter/open-agent";
import { useCompanionPreferences } from "../settings";
import { CometCardFrame, isDarkTheme, statusSurfaceColors } from "../status/comet-border";
import { useSidebarDisplayPrefs, type RunningEffectMode } from "../status/display-prefs";
import { classifyAgentLiveStatus, formatSideChatPillPresentation } from "../status/model";
import { StatusComposerPill } from "../status/status-pill";
import {
  isSideChatUnread,
  markSideChatViewed,
  observeSideChatStatus,
  useSideChatUnreadVersion,
} from "../status/unread-tracker";
import { type Theme } from "../ui-kit";
import {
  asideDisplayTitle,
  asideHasMessagesKey,
  asideTitleKey,
  deriveAdaptiveAsideTitle,
  extractAssistantReplies,
  formatRelativeTimeZh,
  isGenericAsideTitle,
  isNativeSubagent,
  isReviewAgent,
  normalizeProviderModel,
  planSideChatCloseAndReturn,
  relatedGroup,
  sideChatSource,
  sourceKey,
  stripMarkdownForPreview,
  truncateCodePoints,
  workerState,
} from "./model";
import { addPendingQuote } from "./pending-quotes";

export function useRelatedAgents(hostId: string, parentId: string) {
  return useAgents({
    hosts: [hostId],
    groupBy: (candidate) => relatedGroup(candidate, hostId, parentId) ?? [],
    orderBy: ["lastActivityAt", "desc"],
  });
}

/**
 * Open a side chat directly as Paseo's native `paseo/agent` tab inside the right Explorer.
 * No list page, no empty card, no custom wrapper header.
 */
export function openSideChatInExplorer(layout: PluginWorkspaceLayout, asideId: string) {
  markSideChatViewed(asideId);
  layout.open(
    { panelId: "paseo/agent", params: { agentId: asideId } },
    { placement: { type: "explorer" }, intent: "reveal" },
  );
  layout.explorer.show();
}

export async function createForkedSideChat(input: {
  paseo: any;
  workspaceId: string;
  parentAgentId: string;
  quote?: string | null;
  forkSeq?: number | null;
  titleHint?: string | null;
}) {
  const { paseo, workspaceId, parentAgentId, quote, forkSeq, titleHint } = input;
  const parentRef = await paseo.agents.ref(parentAgentId).refresh();
  const parentAgent = parentRef?.agent;
  if (!parentAgent || parentAgent.archivedAt || parentAgent.status === "closed") {
    throw new Error("主会话当前不可用，无法创建旁聊。");
  }

  const trimmedQuote = typeof quote === "string" ? quote.trim() : "";
  const semanticTitle = deriveAdaptiveAsideTitle(titleHint ?? trimmedQuote, 22);

  return paseo.workspaces.ref(workspaceId).agents.create({
    parent: parentAgentId,
    background: true,
    config: {
      provider: normalizeProviderModel(
        parentAgent.provider,
        parentAgent.model,
        parentAgent.runtimeInfo?.model,
      ),
      modeId: parentAgent.currentModeId ?? parentAgent.runtimeInfo?.modeId ?? undefined,
      thinkingOptionId: parentAgent.thinkingOptionId ?? undefined,
      options: parentAgent.options,
    },
    ...(semanticTitle ? { title: semanticTitle } : {}),
    metadata: {
      [sourceKey]: parentAgentId,
      ...(semanticTitle ? { [asideTitleKey]: semanticTitle } : {}),
      ...(trimmedQuote ? { [forkQuoteKey]: trimmedQuote.slice(0, 1200) } : {}),
      ...(typeof forkSeq === "number" && Number.isFinite(forkSeq) ? { [forkSeqKey]: forkSeq } : {}),
    },
  });
}

function closeOpenSideChatTabs(layout: PluginWorkspaceLayout, asideId: string) {
  const snapshot = layout.get();
  for (const tab of snapshot.tabs) {
    if (tab.panelId === "paseo/agent" && tab.params.agentId === asideId) {
      layout.close(tab.id);
    }
  }
}

function statusDotColor(colorKey: ReturnType<typeof workerState>["color"], theme: Theme): string {
  switch (colorKey) {
    case "accent":
      return theme.colors.accent;
    case "statusSuccess":
      return theme.colors.statusSuccess;
    case "statusWarning":
      return theme.colors.statusWarning;
    case "statusDanger":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

function SideChatPopoverRow({
  reference,
  isActiveInExplorer,
  compact,
  platform,
  effectMode,
  theme,
  busy,
  onReportEmpty,
  onSelect,
  onArchive,
}: {
  reference: AgentRef;
  isActiveInExplorer: boolean;
  compact: boolean;
  platform: "ios" | "android" | "web";
  effectMode: RunningEffectMode;
  theme: Theme;
  busy: boolean;
  onReportEmpty(id: string, isEmpty: boolean): void;
  onSelect(): void;
  onArchive(title: string): void;
}) {
  const paseo = usePaseo();
  const [hovered, setHovered] = useState(false);
  const [archiveHovered, setArchiveHovered] = useState(false);
  const [adaptiveTitle, setAdaptiveTitle] = useState<string | null>(null);
  const [detectedEmpty, setDetectedEmpty] = useState<boolean | null>(null);

  const row = useAgent(reference, (agent) => {
    const state = workerState(agent);
    const liveStatus = classifyAgentLiveStatus(agent, isSideChatUnread(agent.id));
    const quoteRaw = agent.metadata[forkQuoteKey];
    const hasMessagesFlag = agent.metadata[asideHasMessagesKey] === true;
    const customTitleRaw = agent.metadata[asideTitleKey];
    const customTitle = typeof customTitleRaw === "string" && customTitleRaw.trim() ? customTitleRaw.trim() : null;
    return {
      displayTitle: asideDisplayTitle(agent),
      hasCustomTitle: Boolean(customTitle),
      rawTitle: agent.title,
      hasMessagesFlag,
      liveStatus,
      stateLabel: state.label,
      stateGroup: state.group,
      dotColor: statusDotColor(state.color, theme),
      model: agent.model || agent.provider,
      updatedAt: agent.updatedAt,
      forkQuote: typeof quoteRaw === "string" && quoteRaw.trim() ? quoteRaw.trim() : null,
    };
  });

  // Backfill adaptive title and empty-state detection for new or legacy generic side chats.
  useEffect(() => {
    if (!row) return;
    const needsTitle = !row.hasCustomTitle && isGenericAsideTitle(row.displayTitle);
    const needsEmptyCheck = !row.hasMessagesFlag;
    if (!needsTitle && !needsEmptyCheck) {
      onReportEmpty(reference.id, false);
      return;
    }

    let cancelled = false;
    void paseo.agents
      .ref(reference.id)
      .timeline.refetch({ direction: "tail", projection: "projected", limit: 20 })
      .then((res) => {
        if (cancelled || res.error) return;
        const isEmpty = res.entries.length === 0;
        setDetectedEmpty(isEmpty);
        onReportEmpty(reference.id, isEmpty);
        if (isEmpty) return;

        const patch: Record<string, string | boolean> = {};
        if (!row.hasMessagesFlag) {
          patch[asideHasMessagesKey] = true;
        }
        if (needsTitle) {
          const firstUser = res.entries.find(
            (entry) =>
              entry.item.type === "user_message" &&
              typeof entry.item.text === "string" &&
              entry.item.text.trim().length > 0,
          );
          const rawText = firstUser && firstUser.item.type === "user_message" ? firstUser.item.text : "";
          const derived = rawText ? deriveAdaptiveAsideTitle(rawText, 24) : null;
          if (derived) {
            setAdaptiveTitle(derived);
            patch[asideTitleKey] = derived;
          }
        }
        if (Object.keys(patch).length > 0) {
          void paseo.agents.ref(reference.id).setMetadata(patch).catch(() => {});
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [
    reference.id,
    row?.hasCustomTitle,
    row?.displayTitle,
    row?.hasMessagesFlag,
    row?.updatedAt,
    paseo,
    onReportEmpty,
  ]);

  if (!row) return null;

  const title = adaptiveTitle ?? row.displayTitle;
  const relTime = formatRelativeTimeZh(row.updatedAt);

  let facts: string;
  if (row.stateGroup === "active" || row.stateGroup === "attention") {
    facts = [row.model, relTime].filter(Boolean).join(" · ");
  } else if (detectedEmpty === true) {
    if (row.forkQuote) {
      const snippet = truncateCodePoints(stripMarkdownForPreview(row.forkQuote), 14).text;
      facts = `针对「${snippet}」 · ${relTime}`;
    } else {
      facts = `尚未发消息 · ${relTime}`;
    }
  } else if (row.forkQuote && isGenericAsideTitle(title)) {
    const snippet = truncateCodePoints(stripMarkdownForPreview(row.forkQuote), 14).text;
    facts = `针对「${snippet}」 · ${relTime}`;
  } else {
    facts = [row.model, relTime].filter(Boolean).join(" · ");
  }

  const showArchiveBtn = compact || hovered;
  const showCurrentBadge = isActiveInExplorer && !showArchiveBtn;
  const surface = statusSurfaceColors(row.liveStatus, theme, isActiveInExplorer, hovered);
  const statusTag =
    row.liveStatus === "running"
      ? "运行中"
      : row.liveStatus === "permission"
        ? "待审批"
        : row.liveStatus === "error"
          ? "出错"
          : row.liveStatus === "unread"
            ? "新回复"
            : null;

  return (
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={styles.asideCardWrap}
    >
      <CometCardFrame
        active={row.liveStatus === "running"}
        selected={isActiveInExplorer}
        barColor={surface.barColor}
        rx={9}
        lenPct={46}
        durSec={3.0}
        effectMode={effectMode}
        platform={platform}
        theme={theme}
        backgroundColor={surface.backgroundColor}
        solidBackgroundColor={surface.solidBackgroundColor}
        borderColor={surface.borderColor}
      >

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`打开旁聊：${title}`}
        onPress={onSelect}
        style={({ pressed }) => [styles.asideRowPressable, pressed && { opacity: 0.78 }]}
        testID={`sidechat-popover-row-${reference.id}`}
      >
        <View style={styles.asideTopLine}>
          <Text
            numberOfLines={1}
            style={[
              styles.rowTitle,
              {
                flex: 1,
                color: theme.colors.foreground,
                fontWeight: row.liveStatus !== "idle" || isActiveInExplorer ? "500" : "400",
              },
            ]}
          >
            {title}
          </Text>
          {compact ? (
            <View style={styles.asideCompactRight}>
              {isActiveInExplorer ? (
                <View style={[styles.currentBadge, { backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[styles.currentBadgeText, { color: theme.colors.statusSuccess }]}>当前</Text>
                </View>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`归档旁聊：${title}`}
                disabled={busy}
                onPress={(e) => {
                  e.stopPropagation();
                  onArchive(title);
                }}
                style={({ pressed }) => [styles.archiveBtnCompact, pressed && { opacity: 0.65 }]}
                testID={`sidechat-popover-archive-${reference.id}`}
              >
                <Icon icon={companionIcons.archive} size={15} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
          ) : (
            <View style={styles.asideRightSlot}>
              {showCurrentBadge ? (
                <View style={[styles.currentBadge, { backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[styles.currentBadgeText, { color: theme.colors.statusSuccess }]}>当前</Text>
                </View>
              ) : null}
              <View
                pointerEvents={showArchiveBtn ? "auto" : "none"}
                style={[styles.asideHoverOverlay, { opacity: showArchiveBtn ? 1 : 0 }]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`归档旁聊：${title}`}
                  disabled={busy}
                  onPress={(e) => {
                    e.stopPropagation();
                    onArchive(title);
                  }}
                  onHoverIn={() => setArchiveHovered(true)}
                  onHoverOut={() => setArchiveHovered(false)}
                  style={({ pressed }) => [
                    styles.archiveBtn,
                    archiveHovered && {
                      backgroundColor: isDarkTheme(theme)
                        ? "rgba(255, 255, 255, 0.10)"
                        : "rgba(15, 23, 42, 0.06)",
                    },
                    pressed && { opacity: 0.65 },
                  ]}
                  testID={`sidechat-popover-archive-${reference.id}`}
                >
                  <Icon
                    icon={companionIcons.archive}
                    size={13}
                    color={archiveHovered ? theme.colors.foreground : theme.colors.foregroundMuted}
                  />
                </Pressable>
              </View>
            </View>
          )}
        </View>
        <View style={styles.asideSubLine}>
          {statusTag ? (
            <Text style={[styles.asideStatusTag, { color: surface.accentColor }]}>{statusTag}</Text>
          ) : null}
          <Text numberOfLines={1} style={[styles.rowFacts, { flex: 1, color: theme.colors.foregroundMuted }]}>
            {facts}
          </Text>
        </View>
      </Pressable>
      </CometCardFrame>
    </View>
  );
}

export function createSideChatComposerPill(client: PluginClientContext) {
  function SideChatListPopover({
    agentId,
    workspaceId,
    host,
    theme,
    layout,
    close,
  }: PluginComposerPillPopoverProps) {
    const paseo = usePaseo();
    const toast = useToast();
    const displayPrefs = useSidebarDisplayPrefs();
    const groups = useRelatedAgents(host.id, agentId);
    const asideItems = groups.find((g) => g.key === "aside")?.items ?? [];
    const online = useHosts().some((entry) => entry.serverId === host.id && entry.status === "online");

    // Identify strictly the ONE side chat currently active & visible in the right Explorer.
    const activeExplorerAgentId = useWorkspaceLayout(workspaceId, (state) => {
      if (!state.explorer.visible) return null;
      const explorerPane = state.panes.find((p) => p.kind === "explorer");
      if (!explorerPane?.activeTabId) return null;
      const activeTab = state.tabs.find((t) => t.id === explorerPane.activeTabId);
      if (activeTab?.panelId === "paseo/agent" && typeof activeTab.params.agentId === "string") {
        return activeTab.params.agentId;
      }
      return null;
    });

    const [busy, setBusy] = useState(false);
    const [emptyMap, setEmptyMap] = useState<Record<string, boolean>>({});

    const handleReportEmpty = useCallback((id: string, isEmpty: boolean) => {
      setEmptyMap((prev) => {
        if (prev[id] === isEmpty) return prev;
        return { ...prev, [id]: isEmpty };
      });
    }, []);

    const emptyIds = asideItems.map((item) => item.id).filter((id) => emptyMap[id] === true);

    async function handleCreate() {
      if (busy || !online) return;
      setBusy(true);
      try {
        const aside = await createForkedSideChat({
          paseo,
          workspaceId,
          parentAgentId: agentId,
        });
        close();
        openSideChatInExplorer(client.workspaceLayout(workspaceId), aside.id);
        setTimeout(() => {
          const [composer] = client.composers({ agentId: aside.id });
          if (composer) void composer.focus().catch(() => {});
        }, 120);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "创建旁聊失败。");
      } finally {
        setBusy(false);
      }
    }

    async function handleArchive(asideId: string, title: string) {
      if (busy) return;
      setBusy(true);
      try {
        const wsLayout = client.workspaceLayout(workspaceId);
        closeOpenSideChatTabs(wsLayout, asideId);
        await paseo.agents.ref(asideId).archive();
        if (asideItems.length <= 1) close();
        toast.show(`已归档「${title}」`, { variant: "info" });
      } catch {
        toast.error("归档旁聊失败。");
      } finally {
        setBusy(false);
      }
    }

    async function handleCleanEmpty() {
      if (busy || emptyIds.length === 0) return;
      setBusy(true);
      try {
        const wsLayout = client.workspaceLayout(workspaceId);
        let removed = 0;
        for (const id of emptyIds) {
          closeOpenSideChatTabs(wsLayout, id);
          await paseo.agents.ref(id).archive().catch(() => {});
          removed += 1;
        }
        if (removed > 0) {
          toast.show(`已归档 ${removed} 条空旁聊`, { variant: "info" });
          if (removed >= asideItems.length) close();
        }
      } finally {
        setBusy(false);
      }
    }

    const cleanButton =
      emptyIds.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`归档 ${emptyIds.length} 条空旁聊`}
          disabled={busy}
          onPress={() => void handleCleanEmpty()}
          style={({ pressed }) => [
            styles.headerGhostBtn,
            layout.compact && styles.footerBtnCompact,
            {
              borderColor: theme.colors.border,
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              opacity: busy ? 0.5 : 1,
            },
          ]}
          testID="sidechat-popover-clean"
        >
          <Icon icon={companionIcons.archive} size={13} color={theme.colors.foregroundMuted} />
          <Text style={[styles.headerGhostText, { color: theme.colors.foregroundMuted }]}>
            清理空({emptyIds.length})
          </Text>
        </Pressable>
      ) : null;

    const newButton = (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="新建旁聊"
        disabled={busy || !online}
        onPress={() => void handleCreate()}
        style={({ pressed }) => [
          styles.headerActionBtn,
          layout.compact && styles.footerBtnCompact,
          {
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
            opacity: busy || !online ? 0.5 : 1,
          },
        ]}
        testID="sidechat-popover-new"
      >
        <Icon icon={companionIcons.plus} size={13.5} color={theme.colors.accent} />
        <Text style={[styles.headerActionText, { color: theme.colors.foreground }]}>
          {busy ? "创建中…" : layout.compact ? "新建旁聊" : "新建"}
        </Text>
      </Pressable>
    );

    return (
      <View
        style={[
          layout.compact ? styles.popoverCompact : styles.popover,
          { backgroundColor: theme.colors.surface0 },
        ]}
        testID="paseo-sidechat-popover"
      >
        {layout.compact ? null : (
          <View style={styles.popHeaderBar}>
            <View style={styles.popHeaderLeft}>
              <Text style={[styles.popTitleText, { color: theme.colors.foreground }]}>旁聊</Text>
              <Text style={[styles.popCountText, { color: theme.colors.foregroundMuted }]}>
                · {asideItems.length}
              </Text>
            </View>
            <View style={styles.popHeaderActions}>
              {cleanButton}
              {newButton}
            </View>
          </View>
        )}

        <ScrollView
          style={layout.compact ? styles.listCompact : styles.list}
          contentContainerStyle={layout.compact ? styles.listContentCompact : styles.listContent}
        >
          {asideItems.map((reference) => (
            <SideChatPopoverRow
              key={reference.key}
              reference={reference}
              isActiveInExplorer={activeExplorerAgentId === reference.id}
              compact={layout.compact}
              platform={layout.platform}
              effectMode={displayPrefs.runningEffect}
              theme={theme}
              busy={busy}
              onReportEmpty={handleReportEmpty}
              onSelect={() => {
                close();
                openSideChatInExplorer(client.workspaceLayout(workspaceId), reference.id);
              }}
              onArchive={(title) => void handleArchive(reference.id, title)}
            />
          ))}
        </ScrollView>

        {layout.compact ? (
          <View style={[styles.popFooterBarCompact, { borderTopColor: theme.colors.border }]}>
            <View style={styles.popHeaderLeft}>
              {cleanButton ?? (
                <Text style={[styles.popCountText, { color: theme.colors.foregroundMuted }]}>
                  共 {asideItems.length} 条旁聊
                </Text>
              )}
            </View>
            {newButton}
          </View>
        ) : null}
      </View>
    );
  }

  return function SideChatComposerPill({
    agentId,
    workspaceId,
    host,
    theme,
    layout,
    openPopover,
  }: PluginComposerPillItemProps) {
    const preferences = useCompanionPreferences();
    const displayPrefs = useSidebarDisplayPrefs();
    const paseo = usePaseo();
    const toast = useToast();
    const online = useHosts().some((entry) => entry.serverId === host.id && entry.status === "online");
    const role = useAgent(agentId, (agent) => ({
      isSideChat: Boolean(sideChatSource(agent)),
      isReviewer: isReviewAgent(agent),
      isSubagent: isNativeSubagent(agent),
    }));
    const groups = useRelatedAgents(host.id, agentId);
    const unreadVersion = useSideChatUnreadVersion();
    const activeExplorerAgentId = useWorkspaceLayout(workspaceId, (state) => {
      if (!state.explorer.visible) return null;
      const explorerPane = state.panes.find((p) => p.kind === "explorer");
      if (!explorerPane?.activeTabId) return null;
      const activeTab = state.tabs.find((t) => t.id === explorerPane.activeTabId);
      if (activeTab?.panelId === "paseo/agent" && typeof activeTab.params.agentId === "string") {
        return activeTab.params.agentId;
      }
      return null;
    });
    const statusGroups = useAgents({
      hosts: [host.id],
      where: (candidate) =>
        candidate.status !== "closed" &&
        candidate.parentAgent?.hostId === host.id &&
        candidate.parentAgent.id === agentId &&
        sideChatSource(candidate) === agentId,
      groupBy: (candidate) => classifyAgentLiveStatus(candidate, isSideChatUnread(candidate.id)),
    });
    const runningRefs = statusGroups.find((g) => g.key === "running")?.items ?? [];
    const idleRefs = statusGroups.find((g) => g.key === "idle")?.items ?? [];
    const unreadRefs = statusGroups.find((g) => g.key === "unread")?.items ?? [];

    useEffect(() => {
      for (const ref of runningRefs) {
        observeSideChatStatus(ref.id, "running", ref.id === activeExplorerAgentId);
      }
      for (const ref of idleRefs) {
        observeSideChatStatus(ref.id, "idle", ref.id === activeExplorerAgentId);
      }
      for (const ref of unreadRefs) {
        observeSideChatStatus(ref.id, "idle", ref.id === activeExplorerAgentId);
      }
    }, [runningRefs, idleRefs, unreadRefs, activeExplorerAgentId]);

    void unreadVersion;
    const [creating, setCreating] = useState(false);

    const asideItems = groups.find((group) => group.key === "aside")?.items ?? [];
    const asideCount = asideItems.length;
    const countKey = (key: string) => statusGroups.find((g) => g.key === key)?.items.length ?? 0;
    const presentation = formatSideChatPillPresentation({
      total: asideCount,
      permission: countKey("permission"),
      error: countKey("error"),
      running: countKey("running"),
      unread: countKey("unread"),
    });
    const pillLabel = creating ? "创建旁聊…" : presentation.label;
    const pillStatus = creating ? "running" : presentation.tone;

    if (!preferences.enableCompanion || !role || role.isSideChat || role.isReviewer || role.isSubagent) {
      return null;
    }

    async function handlePress() {
      if (asideCount > 0) {
        openPopover(SideChatListPopover);
        return;
      }
      if (creating) return;
      if (!online) {
        toast.error("主机未连接，暂无法创建旁聊。");
        return;
      }
      setCreating(true);
      try {
        const aside = await createForkedSideChat({
          paseo,
          workspaceId,
          parentAgentId: agentId,
        });
        openSideChatInExplorer(client.workspaceLayout(workspaceId), aside.id);
        setTimeout(() => {
          const [composer] = client.composers({ agentId: aside.id });
          if (composer) void composer.focus().catch(() => {});
        }, 120);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "创建旁聊失败。");
      } finally {
        setCreating(false);
      }
    }

    return (
      <StatusComposerPill
        icon={companionIcons.sideChat}
        label={pillLabel}
        title={asideCount > 0 ? "查看或新建分叉旁聊（⌘⌥A）" : "新建并打开分叉旁聊（⌘⌥A）"}
        status={pillStatus}
        platform={layout.platform}
        theme={theme}
        lenPct={52}
        durSec={2.5}
        effectMode={displayPrefs.runningEffect}
        testID="plugin-composer-pill-paseo-companion-open-companion"
        onPress={() => void handlePress()}
      />
    );
  };
}

const COMPOSER_TRACK_SCROLL_SELECTOR = '[data-testid="composer-track-scroll"]';
const PARENT_AGENT_PILL_SELECTOR = '[data-testid="composer-parent-agent-pill"]';

interface WebDomElementLike {
  closest(selector: string): WebDomElementLike | null;
  querySelector(selector: string): WebDomElementLike | null;
  setAttribute(name: string, value: string): void;
}

interface WebDomDocumentLike {
  getElementById(id: string): WebDomElementLike | null;
  addEventListener(type: string, handler: (event: any) => void, capture?: boolean): void;
  removeEventListener(type: string, handler: (event: any) => void, capture?: boolean): void;
}

function getWebDocument(): WebDomDocumentLike | null {
  const g = globalThis as unknown as { document?: WebDomDocumentLike };
  if (!g.document || typeof g.document.getElementById !== "function") return null;
  return g.document;
}

function nearestWebElement(node: unknown): WebDomElementLike | null {
  if (!node || typeof node !== "object") return null;
  const maybe = node as { nodeType?: number; parentElement?: WebDomElementLike | null; closest?: unknown };
  if (maybe.nodeType === 1 && typeof maybe.closest === "function") {
    return node as WebDomElementLike;
  }
  return maybe.parentElement ?? null;
}

/**
 * Close the current side-chat tab, collapse the right Explorer sidebar (when hosted there),
 * and focus the parent main session + its composer.
 */
export function closeSideChatAndReturnToMain(input: {
  client: PluginClientContext;
  workspaceId: string;
  sideChatAgentId: string;
  parentAgentId: string;
}) {
  const { client, workspaceId, sideChatAgentId, parentAgentId } = input;
  const wsLayout = client.workspaceLayout(workspaceId);
  const plan = planSideChatCloseAndReturn(wsLayout.get(), sideChatAgentId, parentAgentId);

  for (const tabId of plan.tabIdsToClose) {
    wsLayout.close(tabId);
  }
  if (plan.hideExplorer) {
    wsLayout.explorer.hide();
  }
  if (plan.parentTabId) {
    wsLayout.focus(plan.parentTabId);
  } else {
    wsLayout.open(
      { panelId: "paseo/agent", params: { agentId: parentAgentId } },
      { placement: { type: "focused" }, intent: "reveal" },
    );
  }

  setTimeout(() => {
    const [mainComposer] = client.composers({ agentId: parentAgentId });
    if (mainComposer) {
      void mainComposer.focus().catch(() => {});
    }
  }, 60);
}

export function createSideChatBringBackPill(client: PluginClientContext) {
  return function SideChatBringBackPill({ agentId, workspaceId, theme, layout }: PluginComposerPillItemProps) {
    const preferences = useCompanionPreferences();
    const paseo = usePaseo();
    const toast = useToast();
    const info = useAgent(agentId, (agent) => ({
      originId: sideChatSource(agent),
      title: asideDisplayTitle(agent),
      updatedAt: agent.updatedAt,
      status: agent.status,
    }));
    const [hasReply, setHasReply] = useState(false);
    const busyRef = useRef(false);
    const latestOriginRef = useRef<string | null>(info?.originId ?? null);
    latestOriginRef.current = info?.originId ?? null;

    useEffect(() => {
      if (!workspaceId) return;
      return attachExplorerLinkRedirector(client.workspaceLayout(workspaceId));
    }, [workspaceId]);

    const parentPillAnchorId = `paseo-companion-parent-pill-anchor-${agentId}`;

    // Upgrade Paseo's native "back to parent" composer pill inside side chats:
    // clicking it closes the current side-chat tab, collapses the Explorer sidebar,
    // and returns focus to the main session.
    useEffect(() => {
      if (layout.platform !== "web" || !preferences.enableCompanion || !info?.originId) {
        return;
      }
      const doc = getWebDocument();
      if (!doc) return;

      const findOwnParentPill = (): WebDomElementLike | null => {
        const anchor = doc.getElementById(parentPillAnchorId);
        const trackScroll = anchor?.closest(COMPOSER_TRACK_SCROLL_SELECTOR) ?? null;
        return trackScroll?.querySelector(PARENT_AGENT_PILL_SELECTOR) ?? null;
      };

      const syncTooltip = () => {
        const pill = findOwnParentPill();
        if (pill) {
          pill.setAttribute("title", "关闭当前旁聊、收起侧边栏并回到主会话");
        }
      };

      syncTooltip();
      const tooltipTimer = setTimeout(syncTooltip, 150);

      const handleActivate = (event: any) => {
        const originId = latestOriginRef.current;
        if (!originId) return;
        const targetEl = nearestWebElement(event?.target);
        const clickedPill = targetEl?.closest(PARENT_AGENT_PILL_SELECTOR) ?? null;
        if (!clickedPill) return;
        const ownPill = findOwnParentPill();
        if (!ownPill || clickedPill !== ownPill) return;

        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        event.stopPropagation?.();

        try {
          closeSideChatAndReturnToMain({
            client,
            workspaceId,
            sideChatAgentId: agentId,
            parentAgentId: originId,
          });
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "返回主会话失败。");
        }
      };

      const onClick = (event: any) => {
        if (typeof event?.button === "number" && event.button !== 0) return;
        handleActivate(event);
      };

      const onKeyDown = (event: any) => {
        const key = event?.key;
        if (key !== "Enter" && key !== " " && key !== "Spacebar") return;
        handleActivate(event);
      };

      doc.addEventListener("click", onClick, true);
      doc.addEventListener("keydown", onKeyDown, true);
      return () => {
        clearTimeout(tooltipTimer);
        doc.removeEventListener("click", onClick, true);
        doc.removeEventListener("keydown", onKeyDown, true);
      };
    }, [agentId, info?.originId, layout.platform, parentPillAnchorId, preferences.enableCompanion, toast, workspaceId]);

    useEffect(() => {
      if (!info?.originId) {
        setHasReply(false);
        return;
      }
      let cancelled = false;
      void paseo.agents
        .ref(agentId)
        .timeline.refetch({ direction: "tail", projection: "projected", limit: 12 })
        .then((res) => {
          if (cancelled || res.error) return;
          setHasReply(extractAssistantReplies(res.entries).length > 0);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }, [agentId, info?.originId, info?.updatedAt, info?.status, paseo]);

    if (!preferences.enableCompanion || !info?.originId) {
      return null;
    }

    async function bringLatestToMain() {
      if (busyRef.current || !info?.originId) return;
      busyRef.current = true;
      try {
        const timeline = await paseo.agents
          .ref(agentId)
          .timeline.refetch({ direction: "tail", projection: "projected", limit: 20 });
        if (timeline.error) throw new Error("无法读取旁聊记录。");
        const [latest] = extractAssistantReplies(timeline.entries);
        if (!latest) throw new Error("旁聊还没有可带回的助手回复。");
        const added = addPendingQuote(info.originId, {
          quote: latest.text,
          sourceLabel: info.title || "旁聊结论",
        });
        if (!added) throw new Error("没有可带回的有效内容。");
        toast.show("已将旁聊最新结论添加到主会话引用胶囊（按 Enter 发送）", { variant: "success" });
        const [mainComposer] = client.composers({ agentId: info.originId });
        if (mainComposer) {
          void mainComposer.focus().catch(() => {});
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "带回主会话失败。");
      } finally {
        busyRef.current = false;
      }
    }

    if (!hasReply && layout.platform !== "web") {
      return null;
    }

    return (
      <>
        {layout.platform === "web" ? (
          <View nativeID={parentPillAnchorId} style={styles.hiddenAnchor} pointerEvents="none" />
        ) : null}
        {hasReply ? (
          <StatusComposerPill
            icon={companionIcons.bringBack}
            label="带回主会话"
            title="将旁聊最新结论插入主会话草稿（不自动发送）"
            status="idle"
            platform={layout.platform}
            theme={theme}
            testID="plugin-composer-pill-paseo-companion-side-chat-bring-back"
            onPress={() => void bringLatestToMain()}
          />
        ) : null}
      </>
    );
  };
}

const styles = StyleSheet.create({
  popover: {
    width: 312,
    maxWidth: "100%",
    maxHeight: 380,
    paddingTop: 7,
    paddingBottom: 6,
    paddingHorizontal: 7,
  },
  popoverCompact: {
    width: "100%",
    paddingTop: 0,
    paddingHorizontal: 14,
    paddingBottom: 10,
  },
  popHeaderBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 2,
    paddingBottom: 5,
  },
  popFooterBarCompact: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    marginTop: 10,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  popHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  popTitleText: {
    fontSize: 12.5,
    fontWeight: "700",
  },
  popCountText: {
    fontSize: 12,
    fontWeight: "500",
  },
  popHeaderActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  headerGhostBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  headerActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  footerBtnCompact: {
    minHeight: 34,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 9,
  },
  headerGhostText: {
    fontSize: 12,
    fontWeight: "500",
  },
  headerActionText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  list: {
    maxHeight: 288,
  },
  listCompact: {
    maxHeight: 340,
  },
  listContent: {
    gap: 4,
    paddingVertical: 1,
  },
  listContentCompact: {
    gap: 5,
    paddingTop: 0,
    paddingBottom: 2,
  },
  rowTitle: {
    fontSize: 12.5,
    fontWeight: "400",
    lineHeight: 17,
  },
  rowFacts: {
    fontSize: 11,
    lineHeight: 14,
  },
  currentBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 999,
    marginRight: 2,
  },
  currentBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  archiveBtn: {
    width: 22,
    height: 22,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  archiveBtnCompact: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  asideCardWrap: {
    width: "100%",
  },
  asideRowPressable: {
    width: "100%",
    paddingLeft: 11,
    paddingRight: 10,
    paddingVertical: 6.5,
    gap: 2,
  },
  asideTopLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 18,
  },
  asideCompactRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  asideRightSlot: {
    position: "relative",
    minWidth: 26,
    height: 19,
    alignItems: "flex-end",
    justifyContent: "center",
  },
  asideHoverOverlay: {
    position: "absolute",
    right: 0,
    top: -1.5,
    borderRadius: 6,
    padding: 0,
  },
  asideSubLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 2,
  },
  asideStatusTag: {
    fontSize: 11,
    fontWeight: "600",
  },
  hiddenAnchor: {
    position: "absolute",
    width: 0,
    height: 0,
    opacity: 0,
    overflow: "hidden",
  },
});
