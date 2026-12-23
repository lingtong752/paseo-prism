import { memo, useMemo, useState } from "react";
import {
  openExternalUrl,
  useAgents,
  useHosts,
  usePaseo,
  useProject,
  useProjects,
  useSettings,
  useWorkspace,
  useWorkspaces,
  type PluginSidebarViewProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ProjectIcon,
  ScrollView,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { isReviewAgent, sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
import { CompactButton, captionStyle, headingStyle, type Theme } from "../ui-kit";
import { CometCardFrame, isDarkTheme, statusSurfaceColors } from "./comet-border";
import {
  defaultSidebarDisplayPrefs,
  sidebarDisplaySettings,
  type SidebarDisplayPrefs,
} from "./display-prefs";
import {
  classifyAgentLiveStatus,
  formatWorkspaceStatusBadge,
  type LiveStatusKey,
} from "./model";
import { isSideChatUnread, useSideChatUnreadVersion } from "./unread-tracker";
import {
  useWorkspaceRuntimeMap,
  type WorkspaceRuntimeExtras,
} from "./workspace-runtime";

export { sidebarDisplaySettings };

const COMPACT_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 } as const;
const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", default: "monospace" });

function formatCompactAge(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (diffMin < 1) return "now";
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  return `${Math.floor(diffHour / 24)}d`;
}

function mapIndicatorToLiveStatus(indicator: string): LiveStatusKey {
  switch (indicator) {
    case "needs_input":
      return "permission";
    case "failed":
      return "error";
    case "running":
    case "waiting":
      return "running";
    case "attention":
      return "unread";
    default:
      return "idle";
  }
}

function mergeStatusPriority(a: LiveStatusKey, b: LiveStatusKey): LiveStatusKey {
  const rank: Record<LiveStatusKey, number> = {
    permission: 0,
    error: 1,
    running: 2,
    unread: 3,
    idle: 4,
  };
  return rank[a] <= rank[b] ? a : b;
}

interface WorkspaceActionTarget {
  readonly ref: WorkspaceRef;
  readonly id: string;
  readonly title: string;
  readonly directory: string;
  readonly branch: string | null;
  readonly hostLabel: string | null;
  readonly running: boolean;
  readonly pinned: boolean;
}

interface ArchiveTargetState extends WorkspaceActionTarget {
  readonly warnings: readonly string[];
  readonly requireForce: boolean;
}

const SidebarWorkspaceCard = memo(function SidebarWorkspaceCard({
  reference,
  active,
  hostLabel,
  runtime,
  prefs,
  view,
  onAskArchive,
  onOpenMenu,
}: {
  reference: WorkspaceRef;
  active: boolean;
  hostLabel: string | null;
  runtime: WorkspaceRuntimeExtras | null;
  prefs: SidebarDisplayPrefs;
  view: PluginSidebarViewProps;
  onAskArchive(target: WorkspaceActionTarget): void;
  onOpenMenu(target: WorkspaceActionTarget): void;
}) {
  const { theme, layout } = view;
  const [hovered, setHovered] = useState(false);
  const unreadVersion = useSideChatUnreadVersion();
  void unreadVersion;

  const ws = useWorkspace(reference, (w) => ({
    id: w.id,
    title: w.title?.trim() || w.name,
    name: w.name,
    projectName: w.projectDisplayName,
    branch: w.branch,
    directory: w.directory,
    labels: w.labels,
    diffStat: w.diffStat,
    indicator: w.indicator,
    background: w.background,
    pinnedAt: w.pinnedAt,
    lastPromptAt: w.lastPromptAt,
    createdAt: w.createdAt,
  }));

  const companionGroups = useAgents({
    hosts: [reference.hostId],
    where: (a) =>
      a.workspaceId === reference.id &&
      a.status !== "closed" &&
      (Boolean(sideChatSource(a)) || isReviewAgent(a)),
    groupBy: (a) => {
      if (isReviewAgent(a)) {
        const st = classifyAgentLiveStatus(a, false);
        if (st === "running") return "review_running";
        if (st === "error") return "review_error";
        return [];
      }
      return `aside_${classifyAgentLiveStatus(a, isSideChatUnread(a.id))}`;
    },
  });

  if (!ws) return null;

  const count = (key: string) => companionGroups.find((g) => g.key === key)?.items.length ?? 0;
  const asidePermission = count("aside_permission");
  const asideError = count("aside_error");
  const asideRunning = count("aside_running");
  const asideUnread = count("aside_unread");
  const reviewRunning = count("review_running");
  const reviewError = count("review_error");

  let companionLive: LiveStatusKey = "idle";
  if (asidePermission > 0) companionLive = "permission";
  else if (asideError > 0 || reviewError > 0) companionLive = "error";
  else if (asideRunning > 0 || reviewRunning > 0) companionLive = "running";
  else if (asideUnread > 0) companionLive = "unread";

  const combinedStatus = mergeStatusPriority(mapIndicatorToLiveStatus(ws.indicator), companionLive);
  const surface = statusSurfaceColors(combinedStatus, theme, active, hovered);

  const companionBadge = prefs.companionStatus
    ? formatWorkspaceStatusBadge({
        asidePermission,
        asideError,
        asideRunning,
        asideUnread,
        reviewRunning,
        reviewError,
      })
    : null;

  const displayTitle = prefs.titleMode === "title" ? ws.title : ws.name;
  const ageText = prefs.lastActivity ? formatCompactAge(ws.lastPromptAt ?? ws.createdAt) : "";
  const showActions = hovered;
  const dark = isDarkTheme(theme);
  const btnPressBg = dark ? "rgba(255, 255, 255, 0.10)" : "rgba(15, 23, 42, 0.07)";
  const actionTarget: WorkspaceActionTarget = {
    ref: reference,
    id: ws.id,
    title: displayTitle,
    directory: ws.directory,
    branch: ws.branch,
    hostLabel,
    running: combinedStatus === "running",
    pinned: Boolean(ws.pinnedAt),
  };

  return (
    <CometCardFrame
      active={combinedStatus === "running"}
      selected={active}
      barColor={surface.barColor}
      rx={9}
      lenPct={42}
      durSec={3.4}
      effectMode={prefs.runningEffect}
      platform={layout.platform}
      theme={theme}
      backgroundColor={surface.backgroundColor}
      solidBackgroundColor={surface.solidBackgroundColor}
      borderColor={surface.borderColor}
    >
      <Pressable
        accessibilityRole="button"
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onPress={() => view.navigation.openWorkspace(reference)}
        style={styles.wsCardInner}
        testID={`status-sidebar-ws-${ws.id}`}
      >

      {/* Zero-jitter title row: right actions overlay absolutely so title never shifts width */}
      <View style={styles.wsTopRow}>
        <Text
          numberOfLines={1}
          style={[
            styles.wsTitle,
            {
              color: theme.colors.foreground,
              fontWeight: combinedStatus !== "idle" || active ? "500" : "400",
            },
          ]}
        >
          {displayTitle}
        </Text>

        <View style={styles.wsTrailingCluster}>
          {prefs.waiting && runtime && runtime.waitingOn > 0 ? (
            <View style={styles.titleCountChip}>
              <Icon icon={companionIcons.waiting} size={11} color={theme.colors.foregroundMuted} />
              <Text style={[styles.wsAge, { color: theme.colors.foregroundMuted }]}>{runtime.waitingOn}</Text>
            </View>
          ) : null}
          {prefs.heartbeat && runtime && runtime.heartbeatCount > 0 ? (
            <View style={styles.titleCountChip}>
              <Icon icon={companionIcons.heartbeat} size={11} color={theme.colors.foregroundMuted} />
              <Text style={[styles.wsAge, { color: theme.colors.foregroundMuted }]}>{runtime.heartbeatCount}</Text>
            </View>
          ) : null}

          {layout.compact ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`更多操作 ${displayTitle}`}
              hitSlop={COMPACT_HIT_SLOP}
              onPress={(e) => {
                e.stopPropagation();
                onOpenMenu(actionTarget);
              }}
              style={({ pressed }) => [
                styles.miniIconBtnCompact,
                pressed && { backgroundColor: btnPressBg },
              ]}
            >
              <Icon icon={companionIcons.more} size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : (
            <View style={styles.wsRightSlot}>
              {ageText ? (
                <Text style={[styles.wsAge, { color: theme.colors.foregroundMuted, opacity: showActions ? 0 : 1 }]}>
                  {ageText}
                </Text>
              ) : null}

              <View
                pointerEvents={showActions ? "auto" : "none"}
                style={[styles.hoverOverlay, { opacity: showActions ? 1 : 0 }]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`归档 ${displayTitle}`}
                  onPress={(e) => {
                    e.stopPropagation();
                    onAskArchive(actionTarget);
                  }}
                  style={({ pressed }) => [
                    styles.miniIconBtn,
                    pressed && { backgroundColor: btnPressBg },
                  ]}
                >
                  <Icon icon={companionIcons.archive} size={13} color={theme.colors.foregroundMuted} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`更多操作 ${displayTitle}`}
                  onPress={(e) => {
                    e.stopPropagation();
                    onOpenMenu(actionTarget);
                  }}
                  style={({ pressed }) => [
                    styles.miniIconBtn,
                    pressed && { backgroundColor: btnPressBg },
                  ]}
                >
                  <Icon icon={companionIcons.more} size={13} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
            </View>
          )}
        </View>
      </View>

      {/* Flush-left metadata row with unified 1.35px linear SVG icons */}
      <View style={styles.metaRow}>
        {prefs.branch && ws.branch ? (
          <View style={styles.metaChip}>
            <Icon icon={companionIcons.branch} size={11} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={[captionStyle(theme), styles.metaChipText]}>{ws.branch}</Text>
          </View>
        ) : null}
        {prefs.project && ws.projectName ? (
          <View style={styles.metaChip}>
            <Icon icon={companionIcons.folder} size={11} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={[captionStyle(theme), styles.metaChipText]}>{ws.projectName}</Text>
          </View>
        ) : null}
        {prefs.host && hostLabel ? (
          <View style={styles.metaChip}>
            <Icon icon={companionIcons.host} size={11} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={[captionStyle(theme), styles.metaChipText]}>{hostLabel}</Text>
          </View>
        ) : null}
        {prefs.pr && runtime?.pr ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={`打开拉取请求 ${runtime.pr.label}`}
            onPress={(e) => {
              e.stopPropagation();
              void openExternalUrl(runtime.pr!.url).catch(() => {});
            }}
            style={styles.metaChip}
          >
            <Icon
              icon={companionIcons.pr}
              size={11}
              color={runtime.pr.isMerged ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              style={[
                styles.metaChipText,
                {
                  fontSize: 11,
                  color: runtime.pr.isMerged ? theme.colors.accent : theme.colors.foregroundMuted,
                },
              ]}
            >
              {runtime.pr.label}
            </Text>
          </Pressable>
        ) : null}
        {prefs.service && runtime?.services ? (
          <View style={styles.metaChip}>
            <Icon
              icon={companionIcons.service}
              size={11}
              color={
                runtime.services.runningCount > 0
                  ? theme.colors.statusSuccess
                  : theme.colors.foregroundMuted
              }
            />
            <Text
              numberOfLines={1}
              style={[
                styles.metaChipText,
                {
                  fontSize: 11,
                  color:
                    runtime.services.runningCount > 0
                      ? theme.colors.statusSuccess
                      : theme.colors.foregroundMuted,
                },
              ]}
            >
              {runtime.services.label}
            </Text>
          </View>
        ) : null}
        {prefs.checks && runtime?.checks ? (
          <View style={styles.metaChip}>
            <Icon
              icon={
                runtime.checks.status === "failure"
                  ? companionIcons.xCircle
                  : runtime.checks.status === "pending"
                    ? companionIcons.clock
                    : companionIcons.checkCircle
              }
              size={11}
              color={
                runtime.checks.status === "failure"
                  ? theme.colors.statusDanger
                  : runtime.checks.status === "pending"
                    ? theme.colors.statusWarning
                    : theme.colors.statusSuccess
              }
            />
            <Text
              numberOfLines={1}
              style={[
                styles.metaChipText,
                {
                  fontSize: 11,
                  color:
                    runtime.checks.status === "failure"
                      ? theme.colors.statusDanger
                      : runtime.checks.status === "pending"
                        ? theme.colors.statusWarning
                        : theme.colors.statusSuccess,
                },
              ]}
            >
              {runtime.checks.label}
            </Text>
          </View>
        ) : null}
        {prefs.labels && ws.labels.length > 0
          ? ws.labels.slice(0, 3).map((lbl) => (
              <View key={lbl} style={[styles.labelPill, { backgroundColor: theme.colors.surface2 }]}>
                <Text numberOfLines={1} style={[styles.metaChipText, { fontSize: 10.5, color: theme.colors.foreground }]}>
                  {lbl}
                </Text>
              </View>
            ))
          : null}
        {companionBadge ? (
          <View style={styles.metaChip}>
            <Icon
              icon={companionBadge.icon === "ShieldCheck" ? companionIcons.aiReview : companionBadge.icon === "AlertCircle" ? companionIcons.xCircle : companionBadge.icon === "ShieldAlert" ? companionIcons.alert : companionIcons.sideChat}
              size={11}
              color={surface.accentColor}
            />
            <Text
              numberOfLines={1}
              style={[styles.metaChipText, { fontSize: 11, fontWeight: "600", color: surface.accentColor }]}
            >
              {companionBadge.label}
            </Text>
          </View>
        ) : null}
        {prefs.diffStat && ws.diffStat && (ws.diffStat.additions > 0 || ws.diffStat.deletions > 0) ? (
          <Text style={{ fontSize: 11, fontFamily: MONO_FONT_FAMILY }}>
            <Text style={{ color: theme.colors.statusSuccess }}>+{ws.diffStat.additions} </Text>
            <Text style={{ color: theme.colors.statusDanger }}>-{ws.diffStat.deletions}</Text>
          </Text>
        ) : null}
      </View>
      </Pressable>
    </CometCardFrame>
  );
});

function ProjectSectionHeader({
  projectRef,
  fallbackName,
  collapsed,
  onToggle,
  view,
}: {
  projectRef: ProjectRef | null;
  fallbackName: string;
  collapsed: boolean;
  onToggle(): void;
  view: PluginSidebarViewProps;
}) {
  const { theme } = view;
  const project = useProject(projectRef ?? ({ hostId: "", id: "", key: "" } as ProjectRef));
  const [hovered, setHovered] = useState(false);
  const displayName = project?.displayName || fallbackName;
  const showAddButton = Boolean(projectRef) && (hovered || view.layout.compact);
  const btnPressBg = isDarkTheme(theme) ? "rgba(255, 255, 255, 0.10)" : "rgba(15, 23, 42, 0.07)";

  return (
    <Pressable
      accessibilityRole="button"
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onToggle}
      style={styles.projectHeader}
    >
      <View style={styles.projectHeaderLeft}>
        {projectRef ? <ProjectIcon project={projectRef} size={16} displayName={displayName} /> : null}
        <Text numberOfLines={1} style={[styles.grow, { fontSize: 12.5, fontWeight: "600", color: theme.colors.foreground }]}>
          {displayName}
        </Text>
      </View>
      <View style={styles.projectHeaderRight}>
        {projectRef ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`在 ${displayName} 新建工作区`}
            accessibilityElementsHidden={!showAddButton}
            disabled={!showAddButton}
            hitSlop={COMPACT_HIT_SLOP}
            pointerEvents={showAddButton ? "auto" : "none"}
            onPress={(e) => {
              e.stopPropagation();
              view.navigation.openProject(projectRef);
            }}
            style={({ pressed }) => [
              styles.miniIconBtn,
              !showAddButton && styles.hiddenAction,
              pressed && showAddButton && { backgroundColor: btnPressBg },
            ]}
          >
            <Icon icon={companionIcons.plus} size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
        <View style={styles.projectChevronSlot}>
          <Icon
            icon={collapsed ? companionIcons.chevronRight : companionIcons.chevronDown}
            size={13}
            color={theme.colors.foregroundMuted}
          />
        </View>
      </View>
    </Pressable>
  );
}

export function createStatusFlowSidebarView(onSwitchDefault: () => void | Promise<void>) {
  return function StatusFlowSidebarView(view: PluginSidebarViewProps) {
    const { theme, layout } = view;
    const paseo = usePaseo();
    const toast = useToast();
    const displaySettings = useSettings(sidebarDisplaySettings);
    const prefs = displaySettings.status === "ready" ? displaySettings.values : defaultSidebarDisplayPrefs;

    const [displayOpen, setDisplayOpen] = useState(false);
    const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
    const [expandedMore, setExpandedMore] = useState<Record<string, boolean>>({});
    const [archiveTarget, setArchiveTarget] = useState<ArchiveTargetState | null>(null);
    const [menuTarget, setMenuTarget] = useState<WorkspaceActionTarget | null>(null);
    const [renameTarget, setRenameTarget] = useState<{ ref: WorkspaceRef; draft: string } | null>(null);
    const [busy, setBusy] = useState(false);

    function openArchiveDialog(target: WorkspaceActionTarget) {
      const initialWarnings = target.running
        ? ["工作区存在运行中的任务（归档将中断当前会话）"]
        : [];
      setArchiveTarget({
        ...target,
        warnings: initialWarnings,
        requireForce: false,
      });
    }

    async function patchDisplay(patch: Partial<SidebarDisplayPrefs>) {
      if (displaySettings.status === "ready") {
        const ok = await displaySettings.save(
          { ...displaySettings.values, ...patch },
          displaySettings.revision,
        );
        if (!ok) {
          await displaySettings.reload();
        }
        return;
      }
      // Self-heal if device settings were previously stuck in an invalid state.
      if (displaySettings.status === "invalid") {
        const ok = await displaySettings.save(
          { ...defaultSidebarDisplayPrefs, ...patch },
          displaySettings.revision,
        );
        if (!ok) {
          await displaySettings.reset();
          toast.error("设置状态异常，已尝试重置，请再点一次。");
        }
        return;
      }
      if (displaySettings.status === "error") {
        await displaySettings.reload();
        toast.error("设置加载失败，已尝试重新加载。");
      }
    }

    const hosts = useHosts();
    const hostLabels = useMemo(() => new Map(hosts.map((h) => [h.serverId, h.label])), [hosts]);
    const runtimeMap = useWorkspaceRuntimeMap(hosts);

    const allProjects = useProjects();
    const projectRefLookup = useMemo(
      () => new Map<string, ProjectRef>(allProjects.map((p) => [p.key, p])),
      [allProjects],
    );

    const matchesFilters = (ws: {
      archivingAt: string | null;
      background: boolean;
      hostId: string;
      project: ProjectRef | null;
    }) => {
      if (ws.archivingAt) return false;
      if (!prefs.showBackgroundWorkspaces && ws.background) return false;
      if (prefs.hostFilter !== "all" && ws.hostId !== prefs.hostFilter) return false;
      if (prefs.projFilter !== "all") {
        const key = ws.project?.key ?? "__no_project__";
        if (key !== prefs.projFilter) return false;
      }
      return true;
    };

    const pinnedRefs = useWorkspaces({
      where: (ws) => matchesFilters(ws) && Boolean(ws.pinnedAt),
      orderBy: prefs.sortMode === "activity" ? ["lastPromptAt", "desc"] : ["createdAt", "desc"],
    });

    const projectGroups = useWorkspaces({
      where: (ws) => matchesFilters(ws) && !ws.pinnedAt,
      orderBy: prefs.sortMode === "activity" ? ["lastPromptAt", "desc"] : ["createdAt", "desc"],
      groupBy: (ws) => {
        if (prefs.groupMode === "none") return { key: "__all__", title: "全部工作区" };
        if (prefs.groupMode === "host") {
          const label = hostLabels.get(ws.hostId) || ws.hostId || "本机";
          return { key: `host:${ws.hostId}`, title: label };
        }
        if (prefs.groupMode === "status") {
          const st = mapIndicatorToLiveStatus(ws.indicator);
          const labels: Record<LiveStatusKey, string> = {
            permission: "待审批",
            error: "出错",
            running: "进行中",
            unread: "待查看",
            idle: "空闲",
          };
          return { key: st, title: labels[st] };
        }
        return ws.project
          ? { key: ws.project.key, title: ws.projectDisplayName || "项目" }
          : { key: "__no_project__", title: "无项目" };
      },
    });

    // Build project filter options from live project groups & allProjects.
    const projectFilterOptions = useWorkspaces({
      where: (ws) => !ws.archivingAt && (prefs.showBackgroundWorkspaces || !ws.background),
      groupBy: (ws) =>
        ws.project
          ? { key: ws.project.key, title: ws.projectDisplayName || "项目" }
          : { key: "__no_project__", title: "无项目" },
    });

    async function togglePin(target: WorkspaceActionTarget) {
      if (busy) return;
      setBusy(true);
      try {
        await paseo.workspaces.ref(target.ref).setPinned(!target.pinned);
        toast.show(target.pinned ? `已取消置顶「${target.title}」` : `已置顶「${target.title}」`, { variant: "info" });
        setMenuTarget(null);
      } catch {
        toast.error("更新置顶状态失败。");
      } finally {
        setBusy(false);
      }
    }

    async function confirmArchive() {
      if (!archiveTarget || busy) return;
      setBusy(true);
      try {
        const res = await paseo.workspaces
          .ref(archiveTarget.ref)
          .archive(archiveTarget.requireForce ? { force: true } : {});
        if (!res?.archivedAt && Array.isArray(res?.warnings) && res.warnings.length > 0) {
          const msgs = res.warnings
            .map((w: any) => (typeof w?.message === "string" ? w.message.trim() : ""))
            .filter(Boolean);
          setArchiveTarget((prev) =>
            prev
              ? {
                  ...prev,
                  warnings: msgs.length > 0 ? msgs : ["守护进程检测到未完成或未提交的风险，需二次确认强制归档。"],
                  requireForce: true,
                }
              : null,
          );
          return;
        }
        if (res?.error) {
          toast.error(res.error);
          return;
        }
        toast.show(`已归档「${archiveTarget.title}」`, { variant: "info" });
        setArchiveTarget(null);
      } catch {
        toast.error("归档失败，请确认工作区无阻碍后重试。");
      } finally {
        setBusy(false);
      }
    }

    async function submitRename() {
      if (!renameTarget || busy) return;
      const clean = renameTarget.draft.trim();
      if (!clean) return;
      setBusy(true);
      try {
        await paseo.workspaces.ref(renameTarget.ref).setTitle(clean);
        toast.show("已重命名工作区", { variant: "success" });
        setRenameTarget(null);
      } catch {
        toast.error("重命名失败。");
      } finally {
        setBusy(false);
      }
    }

    const activeKey = view.active.workspace?.key ?? null;
    const hasActiveFilter = prefs.hostFilter !== "all" || prefs.projFilter !== "all";
    const isEmpty = pinnedRefs.length === 0 && projectGroups.length === 0;

    return (
      <View
        style={[
          styles.root,
          layout.compact
            ? [styles.rootCompact, { borderBottomColor: theme.colors.border }]
            : null,
        ]}
        testID="paseo-status-flow-sidebar"
      >
        {/* Clean Header with Paseo-native SlidersHorizontal Display Options icon + Switch Default */}
        <View
          style={[
            layout.compact ? styles.topBarCompact : styles.topBar,
            { borderBottomColor: theme.colors.border },
          ]}
        >
          <Text style={headingStyle(theme)}>工作区</Text>
          <View style={styles.topBarActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="显示设置"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={() => setDisplayOpen(true)}
              style={styles.miniIconBtn}
              testID="status-sidebar-display-btn"
            >
              <Icon icon={companionIcons.settings} size={15} color={theme.colors.foregroundMuted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="切回 Paseo 原生侧栏"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={() => void onSwitchDefault()}
              style={styles.miniIconBtn}
              testID="status-sidebar-switch-default"
            >
              <Icon icon={companionIcons.switchView} size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>

        <ScrollView
          style={styles.grow}
          contentContainerStyle={layout.compact ? styles.listCompact : styles.list}
        >
          {isEmpty ? (
            <View style={styles.emptyState}>
              <Icon icon={companionIcons.folder} size={20} color={theme.colors.foregroundMuted} />
              <Text style={[styles.emptyStateText, { color: theme.colors.foregroundMuted }]}>
                {hasActiveFilter ? "当前筛选条件下暂无工作区" : "暂无工作区"}
              </Text>
              {hasActiveFilter ? (
                <CompactButton
                  label="清除筛选"
                  theme={theme}
                  compact={layout.compact}
                  onPress={() => void patchDisplay({ hostFilter: "all", projFilter: "all" })}
                />
              ) : null}
            </View>
          ) : null}
          {pinnedRefs.length > 0 ? (
            <View style={styles.groupBlock}>
              <View style={styles.sectionTitleRow}>
                <Icon icon={companionIcons.pin} size={12} color={theme.colors.foregroundMuted} />
                <Text style={captionStyle(theme)}>已置顶 · {pinnedRefs.length}</Text>
              </View>
              {pinnedRefs.map((ref) => (
                <SidebarWorkspaceCard
                  key={ref.key}
                  reference={ref}
                  active={ref.key === activeKey}
                  hostLabel={hostLabels.get(ref.hostId) ?? null}
                  runtime={runtimeMap[`${ref.hostId}:${ref.id}`] ?? null}
                  prefs={prefs}
                  view={view}
                  onAskArchive={openArchiveDialog}
                  onOpenMenu={setMenuTarget}
                />
              ))}
            </View>
          ) : null}

          {projectGroups.map((group) => {
            const collapsed = Boolean(collapsedProjects[group.key]);
            const expanded = Boolean(expandedMore[group.key]);
            const visibleItems = expanded ? group.items : group.items.slice(0, 7);
            const hiddenCount = group.items.length - visibleItems.length;

            return (
              <View key={group.key} style={styles.groupBlock}>
                {prefs.groupMode !== "none" ? (
                  <ProjectSectionHeader
                    projectRef={projectRefLookup.get(group.key) ?? null}
                    fallbackName={group.title || "工作区"}
                    collapsed={collapsed}
                    onToggle={() => setCollapsedProjects((prev) => ({ ...prev, [group.key]: !prev[group.key] }))}
                    view={view}
                  />
                ) : null}

                {!collapsed ? (
                  <>
                    {visibleItems.map((ref) => (
                      <SidebarWorkspaceCard
                        key={ref.key}
                        reference={ref}
                        active={ref.key === activeKey}
                        hostLabel={hostLabels.get(ref.hostId) ?? null}
                        runtime={runtimeMap[`${ref.hostId}:${ref.id}`] ?? null}
                        prefs={prefs}
                        view={view}
                        onAskArchive={openArchiveDialog}
                        onOpenMenu={setMenuTarget}
                      />
                    ))}
                    {hiddenCount > 0 ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setExpandedMore((prev) => ({ ...prev, [group.key]: true }))}
                        style={styles.showMoreBtn}
                      >
                        <Text style={captionStyle(theme)}>再显示 {hiddenCount} 个</Text>
                      </Pressable>
                    ) : null}
                  </>
                ) : null}
              </View>
            );
          })}
        </ScrollView>

        {/* Display Settings Modal (matching Paseo's SlidersHorizontal menu + Running Effect + Filters) */}
        <Modal title="工作区显示设置" open={displayOpen} onOpenChange={setDisplayOpen}>
          <Modal.Content contentContainerStyle={styles.modalList}>
            <View style={styles.optionBlock}>
                <Text style={headingStyle(theme)}>分组</Text>
                <View style={styles.optionBtns}>
                  {(
                    [
                      ["project", "项目"],
                      ["host", "主机"],
                      ["status", "状态"],
                      ["none", "无"],
                    ] as const
                  ).map(([val, lbl]) => (
                    <CompactButton
                      key={val}
                      label={lbl}
                      active={prefs.groupMode === val}
                      theme={theme}
                      compact={layout.compact}
                      onPress={() => void patchDisplay({ groupMode: val })}
                    />
                  ))}
                </View>
              </View>

              <View style={styles.optionBlock}>
                <Text style={headingStyle(theme)}>排序</Text>
                <View style={styles.optionBtns}>
                  <CompactButton
                    label="创建时间"
                    active={prefs.sortMode === "created"}
                    theme={theme}
                    compact={layout.compact}
                    onPress={() => void patchDisplay({ sortMode: "created" })}
                  />
                  <CompactButton
                    label="最近活动"
                    active={prefs.sortMode === "activity"}
                    theme={theme}
                    compact={layout.compact}
                    onPress={() => void patchDisplay({ sortMode: "activity" })}
                  />
                </View>
              </View>

              <View style={styles.optionBlock}>
                <Text style={headingStyle(theme)}>标题</Text>
                <View style={styles.optionBtns}>
                  <CompactButton
                    label="标题"
                    active={prefs.titleMode === "title"}
                    theme={theme}
                    compact={layout.compact}
                    onPress={() => void patchDisplay({ titleMode: "title" })}
                  />
                  <CompactButton
                    label="名称"
                    active={prefs.titleMode === "name"}
                    theme={theme}
                    compact={layout.compact}
                    onPress={() => void patchDisplay({ titleMode: "name" })}
                  />
                </View>
              </View>

              <View style={styles.optionBlock}>
                <Text style={headingStyle(theme)}>运行态流光偏好</Text>
                <View style={styles.optionBtns}>
                  {(
                    [
                      ["comet", "边框流光"],
                      ["subtle", "柔和流光"],
                      ["breathe", "柔和呼吸"],
                    ] as const
                  ).map(([val, lbl]) => (
                    <CompactButton
                      key={val}
                      label={lbl}
                      active={prefs.runningEffect === val}
                      theme={theme}
                      compact={layout.compact}
                      onPress={() => void patchDisplay({ runningEffect: val })}
                    />
                  ))}
                </View>
              </View>

              {hosts.length > 1 ? (
                <View style={styles.optionBlock}>
                  <Text style={headingStyle(theme)}>按主机筛选</Text>
                  <View style={styles.optionBtns}>
                    <CompactButton
                      label="全部"
                      active={prefs.hostFilter === "all"}
                      theme={theme}
                      compact={layout.compact}
                      onPress={() => void patchDisplay({ hostFilter: "all" })}
                    />
                    {hosts.map((h) => (
                      <CompactButton
                        key={h.serverId}
                        label={h.label}
                        active={prefs.hostFilter === h.serverId}
                        theme={theme}
                        compact={layout.compact}
                        onPress={() => void patchDisplay({ hostFilter: h.serverId })}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              {projectFilterOptions.length > 1 ? (
                <View style={styles.optionBlock}>
                  <Text style={headingStyle(theme)}>按项目筛选</Text>
                  <View style={styles.optionBtns}>
                    <CompactButton
                      label="全部"
                      active={prefs.projFilter === "all"}
                      theme={theme}
                      compact={layout.compact}
                      onPress={() => void patchDisplay({ projFilter: "all" })}
                    />
                    {projectFilterOptions.map((g) => (
                      <CompactButton
                        key={g.key}
                        label={g.title || "项目"}
                        active={prefs.projFilter === g.key}
                        theme={theme}
                        compact={layout.compact}
                        onPress={() => void patchDisplay({ projFilter: g.key })}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

              {(
                [
                  ["branch", "分支", companionIcons.branch],
                  ["project", "项目", companionIcons.folder],
                  ["host", "主机", companionIcons.host],
                  ["pr", "拉取请求", companionIcons.pr],
                  ["service", "服务", companionIcons.service],
                  ["labels", "标签", companionIcons.tag],
                  ["waiting", "等待数量", companionIcons.waiting],
                  ["heartbeat", "心跳", companionIcons.heartbeat],
                  ["checks", "检查（CI）", companionIcons.checkCircle],
                ] as const
              ).map(([key, label, icon]) => {
                const checked = Boolean(prefs[key]);
                return (
                  <Pressable
                    key={key}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked }}
                    onPress={() => void patchDisplay({ [key]: !checked })}
                    style={styles.toggleRow}
                  >
                    <Icon icon={icon} size={14} color={theme.colors.foregroundMuted} />
                    <Text style={[styles.grow, { fontSize: 13, color: theme.colors.foreground }]}>{label}</Text>
                    <Icon
                      icon={checked ? companionIcons.checkboxChecked : companionIcons.checkbox}
                      size={15}
                      color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                  </Pressable>
                );
              })}

              <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

              {(
                [
                  ["companionStatus", "旁聊与 AI 审阅运行状态", companionIcons.sideChat],
                  ["diffStat", "差异统计", companionIcons.diff],
                  ["lastActivity", "最近活动", companionIcons.clock],
                  ["showBackgroundWorkspaces", "显示后台工作区", companionIcons.host],
                ] as const
              ).map(([key, label, icon]) => {
                const checked = Boolean(prefs[key]);
                return (
                  <Pressable
                    key={key}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked }}
                    onPress={() => void patchDisplay({ [key]: !checked })}
                    style={styles.toggleRow}
                  >
                    <Icon icon={icon} size={14} color={theme.colors.foregroundMuted} />
                    <Text style={[styles.grow, { fontSize: 13, color: theme.colors.foreground }]}>{label}</Text>
                    <Icon
                      icon={checked ? companionIcons.checkboxChecked : companionIcons.checkbox}
                      size={15}
                      color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                  </Pressable>
                );
              })}
          </Modal.Content>
        </Modal>

        {/* Row Actions Modal (Pin, Rename, Copy Path, Copy Branch, Archive) */}
        <Modal
          title={menuTarget?.title || "工作区操作"}
          open={Boolean(menuTarget)}
          onOpenChange={(open) => !open && setMenuTarget(null)}
        >
          <Modal.Content>
            {menuTarget ? (
              <View style={styles.actionSheetList}>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void togglePin(menuTarget)}
                  style={({ pressed }) => [
                    styles.actionSheetRow,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      opacity: pressed ? 0.72 : 1,
                    },
                  ]}
                >
                  <Icon icon={companionIcons.pin} size={15} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.actionSheetText, { color: theme.colors.foreground }]}>
                    {menuTarget.pinned ? "取消置顶" : "置顶工作区"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    const target = menuTarget;
                    setMenuTarget(null);
                    setRenameTarget({ ref: target.ref, draft: target.title });
                  }}
                  style={({ pressed }) => [
                    styles.actionSheetRow,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      opacity: pressed ? 0.72 : 1,
                    },
                  ]}
                >
                  <Icon icon={companionIcons.note} size={15} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.actionSheetText, { color: theme.colors.foreground }]}>重命名工作区</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    const dir = menuTarget.directory;
                    setMenuTarget(null);
                    void copyText(dir).then(() => toast.show("已复制工作区路径", { variant: "success" })).catch(() => {});
                  }}
                  style={({ pressed }) => [
                    styles.actionSheetRow,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      opacity: pressed ? 0.72 : 1,
                    },
                  ]}
                >
                  <Icon icon={companionIcons.copy} size={15} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.actionSheetText, { color: theme.colors.foreground }]}>复制工作区路径</Text>
                </Pressable>
                {menuTarget.branch ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      const br = menuTarget.branch!;
                      setMenuTarget(null);
                      void copyText(br).then(() => toast.show("已复制分支名", { variant: "success" })).catch(() => {});
                    }}
                    style={({ pressed }) => [
                      styles.actionSheetRow,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                        opacity: pressed ? 0.72 : 1,
                      },
                    ]}
                  >
                    <Icon icon={companionIcons.branch} size={15} color={theme.colors.foregroundMuted} />
                    <Text numberOfLines={1} style={[styles.actionSheetText, { color: theme.colors.foreground }]}>
                      复制分支名（{menuTarget.branch}）
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    const target = menuTarget;
                    setMenuTarget(null);
                    openArchiveDialog(target);
                  }}
                  style={({ pressed }) => [
                    styles.actionSheetRow,
                    {
                      borderColor: isDarkTheme(theme)
                        ? "rgba(239, 68, 68, 0.34)"
                        : "rgba(220, 38, 38, 0.24)",
                      backgroundColor: isDarkTheme(theme)
                        ? "rgba(239, 68, 68, 0.14)"
                        : "rgba(220, 38, 38, 0.07)",
                      opacity: pressed ? 0.72 : 1,
                    },
                  ]}
                >
                  <Icon icon={companionIcons.archive} size={15} color={theme.colors.statusDanger} />
                  <Text style={[styles.actionSheetText, { color: theme.colors.statusDanger }]}>归档工作区</Text>
                </Pressable>
              </View>
            ) : null}
          </Modal.Content>
        </Modal>

        {/* Rename Modal */}
        <Modal title="重命名工作区" open={Boolean(renameTarget)} onOpenChange={(open) => !open && setRenameTarget(null)}>
          <Modal.Content>
            <View style={styles.modalList}>
              <TextInput
                autoFocus
                returnKeyType="done"
                onSubmitEditing={() => void submitRename()}
                value={renameTarget?.draft ?? ""}
                onChangeText={(v) => setRenameTarget((prev) => (prev ? { ...prev, draft: v } : null))}
                placeholder="输入新的工作区标题"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    color: theme.colors.foreground,
                  },
                ]}
              />
              <View style={styles.sheetActionRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setRenameTarget(null)}
                  style={({ pressed }) => [
                    styles.sheetBtn,
                    layout.compact && styles.sheetBtnCompact,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.sheetBtnText, { color: theme.colors.foreground }]}>取消</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void submitRename()}
                  style={({ pressed }) => [
                    styles.sheetBtn,
                    layout.compact && styles.sheetBtnCompact,
                    {
                      borderColor: theme.colors.accent,
                      backgroundColor: theme.colors.accent,
                      opacity: busy || pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.sheetBtnText, { color: "#ffffff" }]}>{busy ? "保存中…" : "保存"}</Text>
                </Pressable>
              </View>
            </View>
          </Modal.Content>
        </Modal>

        {/* Archive Confirmation Modal (Summary Card + Live Risk Warnings + Equal-Width 44px CTA) */}
        <Modal
          title={archiveTarget && archiveTarget.warnings.length > 0 ? "存在风险 · 确认归档工作区" : "确认归档工作区"}
          open={Boolean(archiveTarget)}
          onOpenChange={(open) => !open && setArchiveTarget(null)}
        >
          <Modal.Content>
            {archiveTarget ? (
              <View style={styles.archiveDialogBody}>
                <View
                  style={[
                    styles.archiveSummaryCard,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  <Text style={[styles.archiveSummaryTitle, { color: theme.colors.foreground }]}>
                    {archiveTarget.title}
                  </Text>
                  <View style={styles.metaRow}>
                    {archiveTarget.hostLabel ? (
                      <View style={styles.metaChip}>
                        <Icon icon={companionIcons.host} size={11} color={theme.colors.foregroundMuted} />
                        <Text numberOfLines={1} style={[captionStyle(theme), styles.metaChipText]}>{archiveTarget.hostLabel}</Text>
                      </View>
                    ) : null}
                    {archiveTarget.branch ? (
                      <View style={styles.metaChip}>
                        <Icon icon={companionIcons.branch} size={11} color={theme.colors.foregroundMuted} />
                        <Text numberOfLines={1} style={[captionStyle(theme), styles.metaChipText]}>{archiveTarget.branch}</Text>
                      </View>
                    ) : null}
                    {archiveTarget.running ? (
                      <View style={styles.metaChip}>
                        <Icon icon={companionIcons.sideChat} size={11} color={theme.colors.accent} />
                        <Text numberOfLines={1} style={[styles.metaChipText, { fontSize: 11, fontWeight: "600", color: theme.colors.accent }]}>运行中</Text>
                      </View>
                    ) : null}
                  </View>
                </View>

                {archiveTarget.warnings.length > 0 ? (
                  <View
                    style={[
                      styles.archiveWarnBox,
                      {
                        borderColor: isDarkTheme(theme)
                          ? "rgba(245, 158, 11, 0.34)"
                          : "rgba(217, 119, 6, 0.28)",
                        backgroundColor: isDarkTheme(theme)
                          ? "rgba(245, 158, 11, 0.13)"
                          : "rgba(217, 119, 6, 0.08)",
                      },
                    ]}
                  >
                    <View style={styles.archiveWarnHead}>
                      <Icon icon={companionIcons.alert} size={14} color={theme.colors.statusWarning} />
                      <Text style={[styles.archiveWarnTitle, { color: theme.colors.statusWarning }]}>
                        归档前请确认以下影响
                      </Text>
                    </View>
                    {archiveTarget.warnings.map((msg, idx) => (
                      <Text key={idx} style={[styles.archiveWarnLine, { color: theme.colors.foreground }]}>
                        • {msg}
                      </Text>
                    ))}
                  </View>
                ) : null}

                <Text style={[styles.archiveHint, { color: theme.colors.foregroundMuted }]}>
                  归档后会移出默认工作区列表，随时可在原生「已归档」中查看或恢复。
                </Text>

                <View style={styles.sheetActionRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setArchiveTarget(null)}
                    style={({ pressed }) => [
                      styles.sheetBtn,
                      layout.compact && styles.sheetBtnCompact,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                        opacity: pressed ? 0.75 : 1,
                      },
                    ]}
                  >
                    <Text style={[styles.sheetBtnText, { color: theme.colors.foreground }]}>取消</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void confirmArchive()}
                    style={({ pressed }) => [
                      styles.sheetBtn,
                      layout.compact && styles.sheetBtnCompact,
                      {
                        borderColor: theme.colors.statusDanger,
                        backgroundColor: theme.colors.statusDanger,
                        opacity: busy || pressed ? 0.75 : 1,
                      },
                    ]}
                  >
                    <Icon icon={companionIcons.archive} size={14} color="#ffffff" />
                    <Text style={[styles.sheetBtnText, { color: "#ffffff" }]}>
                      {busy
                        ? "归档中…"
                        : archiveTarget.requireForce || archiveTarget.warnings.length > 0
                          ? "忽略风险并归档"
                          : "确认归档"}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
          </Modal.Content>
        </Modal>
      </View>
    );
  };
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  rootCompact: {
    marginBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  grow: { flex: 1, minWidth: 0 },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  topBarCompact: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  topBarActions: { flexDirection: "row", alignItems: "center", gap: 4 },
  list: { paddingHorizontal: 6, paddingVertical: 5, gap: 5 },
  listCompact: { paddingHorizontal: 10, paddingVertical: 6, gap: 5 },
  groupBlock: { gap: 3 },
  sectionTitleRow: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 4, paddingTop: 2 },
  projectHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 26,
    paddingHorizontal: 4,
    paddingVertical: 2,
    borderRadius: 6,
  },
  projectHeaderLeft: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 },
  projectHeaderRight: { flexDirection: "row", alignItems: "center", gap: 2, height: 22, flexShrink: 0 },
  projectChevronSlot: { width: 18, height: 22, alignItems: "center", justifyContent: "center" },
  hiddenAction: { opacity: 0 },
  wsCardInner: {
    width: "100%",
    paddingLeft: 10.5,
    paddingRight: 9,
    paddingVertical: 6,
    gap: 2,
  },
  wsTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 18,
  },
  wsTitle: { flex: 1, fontSize: 12.5, lineHeight: 17 },
  wsTrailingCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  titleCountChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  wsRightSlot: {
    position: "relative",
    minWidth: 46,
    height: 20,
    alignItems: "flex-end",
    justifyContent: "center",
  },
  wsAge: { fontSize: 11 },
  hoverOverlay: {
    position: "absolute",
    right: 0,
    top: -2,
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    backgroundColor: "transparent",
  },
  miniIconBtn: {
    width: 24,
    height: 24,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  miniIconBtnCompact: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  metaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    maxWidth: "100%",
    minWidth: 0,
  },
  metaChipText: { flexShrink: 1 },
  labelPill: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, maxWidth: "100%" },
  emptyState: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
    paddingVertical: 28,
    gap: 8,
  },
  emptyStateText: {
    fontSize: 12.5,
    textAlign: "center",
  },
  showMoreBtn: { paddingHorizontal: 6, paddingVertical: 4 },
  modalList: { gap: 12, paddingBottom: 24 },
  actionSheetList: { gap: 8, paddingBottom: 8 },
  actionSheetRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 13,
    paddingVertical: 11,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  actionSheetText: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: "500",
  },
  archiveDialogBody: { gap: 12, paddingBottom: 8 },
  archiveSummaryCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 6,
  },
  archiveSummaryTitle: {
    fontSize: 13.5,
    fontWeight: "600",
    lineHeight: 19,
  },
  archiveWarnBox: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 5,
  },
  archiveWarnHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  archiveWarnTitle: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  archiveWarnLine: {
    fontSize: 12,
    lineHeight: 17,
    paddingLeft: 4,
  },
  archiveHint: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  sheetActionRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 2,
  },
  sheetBtn: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  sheetBtnCompact: {
    height: 44,
  },
  sheetBtnText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  optionBlock: { gap: 6 },
  optionBtns: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 36,
    paddingVertical: 6,
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 9,
    minHeight: 38,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
    textAlignVertical: "center",
    includeFontPadding: false,
  },
});
