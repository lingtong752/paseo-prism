import { memo, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  openExternalUrl,
  useAgents,
  useHosts,
  usePaseo,
  useProject,
  useProjects,
  useSettings,
  useTranslation,
  useWorkspace,
  useWorkspaceLayout,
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
import { sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
import { CompactButton, captionStyle, headingStyle } from "../ui-kit";
import { CometCardFrame, isDarkTheme, statusSurfaceColors } from "./comet-border";
import {
  defaultSidebarDisplayPrefs,
  sidebarDisplaySettings,
  type SidebarDisplayPrefs,
} from "./display-prefs";
import { statusMessages } from "./messages";
import {
  classifyAgentLiveStatus,
  formatCompactAge,
  formatWorkspaceStatusBadge,
  createArchiveGuard,
  summarizeWorkspaceStatus,
  type AsideCounts,
  type LiveStatusKey,
} from "./model";
import { formatWorkspaceChecks, formatWorkspacePr, formatWorkspaceServices } from "./runtime-parser";
import { explorerAgentId, isSideChatUnread, markSideChatViewed, useSideChatObservations, useSideChatUnreadVersion } from "./unread-tracker";
import {
  useWorkspaceRuntimeMap,
  type WorkspaceRuntimeExtras,
} from "./workspace-runtime";

export { sidebarDisplaySettings };

const COMPACT_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 } as const;
const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", default: "monospace" });

function isHoverPointer(event: { nativeEvent?: { pointerType?: string } } | undefined): boolean {
  return event?.nativeEvent?.pointerType !== "touch";
}

// One clock for all mounted age labels. A tick need not re-query the whole sidebar.
let ageTimer: ReturnType<typeof setInterval> | undefined;
const ageListeners = new Set<() => void>();
function subscribeAge(refresh: () => void) {
  ageListeners.add(refresh);
  ageTimer ??= setInterval(() => {
    for (const listener of ageListeners) listener();
  }, 60_000);
  return () => {
    ageListeners.delete(refresh);
    if (!ageListeners.size) {
      clearInterval(ageTimer);
      ageTimer = undefined;
    }
  };
}

function ActivityAge({ iso, color }: { iso: string; color: string }) {
  const { t } = useTranslation(statusMessages);
  const [, refresh] = useReducer((n) => n + 1, 0);
  useEffect(() => subscribeAge(refresh), []);
  return <Text numberOfLines={1} style={[styles.wsAge, { color }]}>{formatCompactAge(iso, t, Date.now())}</Text>;
}

function ActiveExplorerReadMarker({ workspace }: { workspace: WorkspaceRef }) {
  const visible = useWorkspaceLayout(workspace.id, explorerAgentId);
  const version = useSideChatUnreadVersion();
  useEffect(() => {
    if (visible) markSideChatViewed(workspace.hostId, visible);
  }, [workspace.hostId, visible, version]);
  return null;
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
  counts,
  active,
  hostLabel,
  runtime,
  prefs,
  view,
  onAskArchive,
  onOpenMenu,
}: {
  reference: WorkspaceRef;
  counts?: AsideCounts;
  active: boolean;
  hostLabel: string | null;
  runtime: WorkspaceRuntimeExtras | null;
  prefs: SidebarDisplayPrefs;
  view: PluginSidebarViewProps;
  onAskArchive(target: WorkspaceActionTarget): void;
  onOpenMenu(target: WorkspaceActionTarget): void;
}) {
  const { theme, layout } = view;
  const { t } = useTranslation(statusMessages);
  const [hovered, setHovered] = useState(false);
  const [hoveredAction, setHoveredAction] = useState<"archive" | "more" | null>(null);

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
    status: w.status,
    background: w.background,
    pinnedAt: w.pinnedAt,
    lastPromptAt: w.lastPromptAt,
    createdAt: w.createdAt,
  }));

  if (!ws) return null;
  const { status: combinedStatus, companion, hasRunning } = summarizeWorkspaceStatus(ws, counts, prefs.companionStatus);
  const surface = statusSurfaceColors(combinedStatus, theme, active, hovered);
  const companionBadge = prefs.companionStatus && counts
    ? formatWorkspaceStatusBadge({
        asidePermission: counts.permission,
        asideError: counts.error,
        asideRunning: counts.running,
        asideUnread: counts.unread,
      }, t)
    : null;
  const badgeColor = companionBadge ? statusSurfaceColors(companion, theme).accentColor : undefined;

  const displayTitle = prefs.titleMode === "title" ? ws.title : ws.name;
  const activityAt = prefs.lastActivity ? ws.lastPromptAt ?? ws.createdAt : null;
  const prLabel = runtime?.pr ? formatWorkspacePr(runtime.pr, t) : "";

  const dark = isDarkTheme(theme);
  const btnHoverBg = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.055)";
  const btnPressBg = dark ? "rgba(255, 255, 255, 0.12)" : "rgba(15, 23, 42, 0.09)";
  const actionTarget: WorkspaceActionTarget = {
    ref: reference,
    id: ws.id,
    title: displayTitle,
    directory: ws.directory,
    branch: ws.branch,
    hostLabel,
    running: hasRunning,
    pinned: Boolean(ws.pinnedAt),
  };

  return (
    <View
      onPointerEnter={(e) => {
        if (isHoverPointer(e)) setHovered(true);
      }}
      onPointerLeave={(e) => {
        if (isHoverPointer(e)) {
          setHovered(false);
          setHoveredAction(null);
        }
      }}
    >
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
          onPress={() => view.navigation.openWorkspace(reference)}
          style={styles.wsCardInner}
          testID={`status-sidebar-ws-${ws.id}`}
        >

        {/* Zero-jitter title row: keep More mounted alongside the age/archive slot */}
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
              <View accessible accessibilityLabel={t("runtime.waiting", { count: runtime.waitingOn })} style={styles.titleCountChip}>
                <Icon icon={companionIcons.waiting} size={11} color={theme.colors.foregroundMuted} />
                <Text style={[styles.wsAge, { color: theme.colors.foregroundMuted }]}>{t("runtime.number", { value: runtime.waitingOn })}</Text>
              </View>
            ) : null}
            {prefs.heartbeat && runtime && runtime.heartbeatCount > 0 ? (
              <View accessible accessibilityLabel={t("runtime.heartbeat", { count: runtime.heartbeatCount })} style={styles.titleCountChip}>
                <Icon icon={companionIcons.heartbeat} size={11} color={theme.colors.foregroundMuted} />
                <Text style={[styles.wsAge, { color: theme.colors.foregroundMuted }]}>{t("runtime.number", { value: runtime.heartbeatCount })}</Text>
              </View>
            ) : null}

            <View style={styles.wsRightSlot}>
              {hovered && !layout.compact ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("sidebar.archiveNamed", { title: displayTitle })}
                  onHoverIn={() => setHoveredAction("archive")}
                  onHoverOut={() => setHoveredAction((curr) => (curr === "archive" ? null : curr))}
                  onPress={(e) => {
                    e.stopPropagation();
                    setHovered(false);
                    setHoveredAction(null);
                    onAskArchive(actionTarget);
                  }}
                  style={({ pressed }) => [
                    styles.miniIconBtn,
                    hoveredAction === "archive" && { backgroundColor: btnHoverBg },
                    pressed && { backgroundColor: btnPressBg },
                  ]}
                >
                  <Icon
                    icon={companionIcons.archive}
                    size={13}
                    color={hoveredAction === "archive" ? theme.colors.foreground : theme.colors.foregroundMuted}
                  />
                </Pressable>
              ) : activityAt ? (
                <ActivityAge iso={activityAt} color={theme.colors.foregroundMuted} />
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("sidebar.moreActions", { title: displayTitle })}
              hitSlop={COMPACT_HIT_SLOP}
              onHoverIn={() => setHoveredAction("more")}
              onHoverOut={() => setHoveredAction(null)}
              onPress={(e) => {
                e.stopPropagation();
                onOpenMenu(actionTarget);
              }}
              style={({ pressed }) => [
                layout.compact ? styles.miniIconBtnCompact : styles.miniIconBtn,
                hoveredAction === "more" && { backgroundColor: btnHoverBg },
                pressed && { backgroundColor: btnPressBg },
              ]}
            >
              <Icon icon={companionIcons.more} size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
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
            accessibilityLabel={t("sidebar.openPr", { reference: prLabel })}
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
              {prLabel}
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
              {formatWorkspaceServices(runtime.services, t)}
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
              {formatWorkspaceChecks(runtime.checks, t)}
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
              icon={companionBadge.icon === "AlertCircle" ? companionIcons.xCircle : companionBadge.icon === "ShieldAlert" ? companionIcons.alert : companionIcons.sideChat}
              size={11}
              color={badgeColor}
            />
            <Text
              numberOfLines={1}
              style={[styles.metaChipText, { fontSize: 11, fontWeight: "600", color: badgeColor }]}
            >
              {companionBadge.label}
            </Text>
          </View>
        ) : null}
        {prefs.diffStat && ws.diffStat && (ws.diffStat.additions > 0 || ws.diffStat.deletions > 0) ? (
          <Text style={{ fontSize: 11, fontFamily: MONO_FONT_FAMILY }}>
            <Text style={{ color: theme.colors.statusSuccess }}>{t("runtime.additions", { value: ws.diffStat.additions })} </Text>
            <Text style={{ color: theme.colors.statusDanger }}>{t("runtime.deletions", { value: ws.diffStat.deletions })}</Text>
          </Text>
        ) : null}
      </View>
        </Pressable>
      </CometCardFrame>
    </View>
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
  const { t } = useTranslation(statusMessages);
  const project = useProject(projectRef ?? ({ hostId: "", id: "", key: "" } as ProjectRef));
  const [addHovered, setAddHovered] = useState(false);
  const displayName = project?.displayName || fallbackName;
  const dark = isDarkTheme(theme);
  const btnHoverBg = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.055)";
  const btnPressBg = dark ? "rgba(255, 255, 255, 0.12)" : "rgba(15, 23, 42, 0.09)";

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: !collapsed }}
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
            <View style={styles.projectAddSlot}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("sidebar.addWorkspace", { project: displayName })}
                hitSlop={COMPACT_HIT_SLOP}
                onHoverIn={() => setAddHovered(true)}
                onHoverOut={() => setAddHovered(false)}
                onPress={(e) => {
                  e.stopPropagation();
                  setAddHovered(false);
                  view.navigation.openProject(projectRef);
                }}
                style={({ pressed }) => [
                  styles.miniIconBtn,
                  addHovered && { backgroundColor: btnHoverBg },
                  pressed && { backgroundColor: btnPressBg },
                ]}
              >
                <Icon
                  icon={companionIcons.plus}
                  size={13}
                  color={addHovered ? theme.colors.foreground : theme.colors.foregroundMuted}
                />
              </Pressable>
            </View>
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
    </View>
  );
}

export function createStatusFlowSidebarView(onSwitchDefault: () => void | Promise<void>) {
  return function StatusFlowSidebarView(view: PluginSidebarViewProps) {
    const { theme, layout } = view;
    const { t } = useTranslation(statusMessages);
    const paseo = usePaseo();
    const toast = useToast();
    const displaySettings = useSettings(sidebarDisplaySettings);
    const [pending, setPending] = useState<Partial<SidebarDisplayPrefs>>({});
    const saving = useRef(false);
    const savedRevision = useRef<string | null>(null);
    const [, wakeQueue] = useReducer((n) => n + 1, 0);
    const base = displaySettings.status === "ready" ? displaySettings.values : defaultSidebarDisplayPrefs;
    const prefs = useMemo(() => ({ ...base, ...pending }), [base, pending]);

    const [displayOpen, setDisplayOpen] = useState(false);
    const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
    const [expandedMore, setExpandedMore] = useState<Record<string, boolean>>({});
    const [archiveTarget, setArchiveTarget] = useState<ArchiveTargetState | null>(null);
    const [menuTarget, setMenuTarget] = useState<WorkspaceActionTarget | null>(null);
    const [renameTarget, setRenameTarget] = useState<{ ref: WorkspaceRef; draft: string } | null>(null);
    const [busy, setBusy] = useState(false);

    const [archiveGuard] = useState(createArchiveGuard);
    useEffect(() => () => archiveGuard.invalidate(), [archiveGuard]);

    function closeArchiveDialog() {
      if (archiveGuard.select(null)) setArchiveTarget(null);
    }

    function openArchiveDialog(target: WorkspaceActionTarget) {
      if (busy || !archiveGuard.select(target.ref.key)) return;
      setArchiveTarget({
        ...target,
        warnings: [],
        requireForce: false,
      });
    }

    function patchDisplay(patch: Partial<SidebarDisplayPrefs>) {
      setPending((prev) => ({ ...prev, ...patch }));
    }

    // save() returns only a boolean. Wait for useSettings to publish a new revision
    // before sending another full document, even if the first promise already resolved.
    useEffect(() => {
      const keys = Object.keys(pending) as (keyof SidebarDisplayPrefs)[];
      if (!keys.length || saving.current || displaySettings.saving || displaySettings.status === "loading") return;
      if (displaySettings.status === "error") {
        setPending({});
        void displaySettings.reload().catch(() => {});
        toast.error(t("sidebar.settingsReloaded"));
        return;
      }
      const { revision, status } = displaySettings;
      if (savedRevision.current === revision) return;
      if (status === "ready" && keys.every((key) => pending[key] === base[key])) {
        setPending({});
        return;
      }
      saving.current = true;
      async function flush() {
        if (await displaySettings.save(prefs, revision)) {
          savedRevision.current = revision;
          return;
        }
        if (status === "invalid") {
          await displaySettings.reset();
          toast.error(t("sidebar.settingsReset"));
        } else {
          await displaySettings.reload();
          toast.error(t("sidebar.saveError"));
        }
        discardFailedPatch();
      }
      function discardFailedPatch() {
        setPending((latest) => {
          const next = { ...latest };
          for (const key of keys) if (next[key] === pending[key]) delete next[key];
          return next;
        });
      }
      void flush().catch(() => {
        discardFailedPatch();
        toast.error(t("sidebar.saveError"));
      }).finally(() => {
        saving.current = false;
        wakeQueue();
      });
    });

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

    useSideChatUnreadVersion();
    const companionGroups = useAgents({
      where: (agent) => prefs.companionStatus && agent.status !== "closed" && Boolean(sideChatSource(agent)),
      groupBy: (agent) => {
        const status = classifyAgentLiveStatus(agent, isSideChatUnread(agent.hostId, agent.id));
        const running = agent.status === "running" || agent.status === "initializing" || agent.backgroundWork.count > 0;
        return JSON.stringify([agent.workspace.key, status, running]);
      },
    });
    const { countsByWorkspace, observations } = useMemo(() => {
      const countsByWorkspace = new Map<string, AsideCounts>();
      const observations = companionGroups.map((group) => {
        const [key, status, running]: [string, LiveStatusKey, boolean] = JSON.parse(group.key);
        const counts = countsByWorkspace.get(key) ?? { permission: 0, error: 0, running: 0, unread: 0, hasRunning: false };
        if (status !== "idle") counts[status] += group.items.length;
        counts.hasRunning ||= running;
        countsByWorkspace.set(key, counts);
        return { status, items: group.items };
      });
      return { countsByWorkspace, observations };
    }, [companionGroups]);
    useSideChatObservations(observations, view.active.agent?.hostId, view.active.agent?.id, prefs.companionStatus);

    const pinnedRefs = useWorkspaces({
      where: (ws) => matchesFilters(ws) && Boolean(ws.pinnedAt),
      orderBy: prefs.sortMode === "activity" ? ["lastPromptAt", "desc"] : ["createdAt", "desc"],
    });

    const projectGroups = useWorkspaces({
      where: (ws) => matchesFilters(ws) && !ws.pinnedAt,
      orderBy: prefs.sortMode === "activity" ? ["lastPromptAt", "desc"] : ["createdAt", "desc"],
      groupBy: (ws) => {
        if (prefs.groupMode === "none") return { key: "__all__", title: t("sidebar.allWorkspaces") };
        if (prefs.groupMode === "host") {
          const label = hostLabels.get(ws.hostId) || ws.hostId || t("sidebar.local");
          return { key: `host:${ws.hostId}`, title: label };
        }
        if (prefs.groupMode === "status") {
          const { status: st } = summarizeWorkspaceStatus(ws, countsByWorkspace.get(ws.ref.key), prefs.companionStatus);
          return { key: st, title: t(`sidebar.${st}`) };
        }
        return ws.project
          ? { key: ws.project.key, title: ws.projectDisplayName || t("sidebar.project") }
          : { key: "__no_project__", title: t("sidebar.noProject") };
      },
    });

    // Build project filter options from live project groups & allProjects.
    const projectFilterOptions = useWorkspaces({
      where: (ws) => !ws.archivingAt && (prefs.showBackgroundWorkspaces || !ws.background),
      groupBy: (ws) =>
        ws.project
          ? { key: ws.project.key, title: ws.projectDisplayName || t("sidebar.project") }
          : { key: "__no_project__", title: t("sidebar.noProject") },
    });

    async function togglePin(target: WorkspaceActionTarget) {
      if (busy) return;
      setBusy(true);
      try {
        await paseo.workspaces.ref(target.ref).setPinned(!target.pinned);
        toast.show(t(target.pinned ? "actions.unpinned" : "actions.pinned", { title: target.title }), { variant: "info" });
        setMenuTarget(null);
      } catch {
        toast.error(t("actions.pinError"));
      } finally {
        setBusy(false);
      }
    }

    async function confirmArchive() {
      if (!archiveTarget || busy) return;
      const key = archiveTarget.ref.key;
      const request = archiveGuard.begin(key);
      if (request === null) return;
      setBusy(true);
      try {
        const res = await paseo.workspaces
          .ref(archiveTarget.ref)
          .archive(archiveTarget.requireForce ? { force: true } : {});
        if (!archiveGuard.current(key, request)) return;
        if (!res?.archivedAt && Array.isArray(res?.warnings) && res.warnings.length > 0) {
          const msgs = res.warnings
            .map((w: any) => (typeof w?.message === "string" ? w.message.trim() : ""))
            .filter(Boolean);
          setArchiveTarget((prev) =>
            prev?.ref.key === key ? { ...prev, warnings: msgs, requireForce: true } : prev,
          );
          return;
        }
        if (res?.error) {
          toast.error(t("actions.archiveErrorDetail", { message: res.error }));
          return;
        }
        toast.show(t("actions.archived", { title: archiveTarget.title }), { variant: "info" });
        setArchiveTarget(null);
        archiveGuard.invalidate();
        setBusy(false);
      } catch {
        if (archiveGuard.current(key, request)) toast.error(t("actions.archiveError"));
      } finally {
        if (archiveGuard.finish(key, request)) setBusy(false);
      }
    }

    async function submitRename() {
      if (!renameTarget || busy) return;
      const clean = renameTarget.draft.trim();
      if (!clean) return;
      setBusy(true);
      try {
        await paseo.workspaces.ref(renameTarget.ref).setTitle(clean);
        toast.show(t("actions.renamed"), { variant: "success" });
        setRenameTarget(null);
      } catch {
        toast.error(t("actions.renameError"));
      } finally {
        setBusy(false);
      }
    }

    const archiveWarnings = !archiveTarget
      ? []
      : archiveTarget.requireForce
        ? (archiveTarget.warnings.length > 0 ? archiveTarget.warnings : [t("actions.archiveForceWarning")])
        : (archiveTarget.running ? [t("actions.archiveRunningWarning")] : []);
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
        {prefs.companionStatus && view.active.workspace ? (
          <ActiveExplorerReadMarker workspace={view.active.workspace} />
        ) : null}
        {/* Clean Header with Paseo-native SlidersHorizontal Display Options icon + Switch Default */}
        <View
          style={[
            layout.compact ? styles.topBarCompact : styles.topBar,
            { borderBottomColor: theme.colors.border },
          ]}
        >
          <Text style={[headingStyle(theme), styles.grow]}>{t("sidebar.workspaces")}</Text>
          <View style={styles.topBarActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("sidebar.displaySettings")}
              hitSlop={COMPACT_HIT_SLOP}
              onPress={() => setDisplayOpen(true)}
              style={styles.miniIconBtn}
              testID="status-sidebar-display-btn"
            >
              <Icon icon={companionIcons.settings} size={15} color={theme.colors.foregroundMuted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("sidebar.useNativeSidebar")}
              hitSlop={COMPACT_HIT_SLOP}
              onPress={async () => {
                try {
                  await onSwitchDefault();
                } catch {
                  toast.error(t("sidebar.switchError"));
                }
              }}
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
                {t(hasActiveFilter ? "sidebar.emptyFiltered" : "sidebar.empty")}
              </Text>
              {hasActiveFilter ? (
                <CompactButton
                  label={t("sidebar.clearFilters")}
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
                <Text style={captionStyle(theme)}>{t("sidebar.pinnedCount", { count: pinnedRefs.length })}</Text>
              </View>
              {pinnedRefs.map((ref) => (
                <SidebarWorkspaceCard
                  key={ref.key}
                  reference={ref}
                  counts={countsByWorkspace.get(ref.key)}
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
                    fallbackName={group.title || t("sidebar.workspaces")}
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
                        counts={countsByWorkspace.get(ref.key)}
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
                        <Text style={captionStyle(theme)}>{t("sidebar.showMore", { count: hiddenCount })}</Text>
                      </Pressable>
                    ) : null}
                  </>
                ) : null}
              </View>
            );
          })}
        </ScrollView>

        {/* Display Settings Modal (matching Paseo's SlidersHorizontal menu + Running Effect + Filters) */}
        <Modal title={t("sidebar.workspaceDisplay")} open={displayOpen} onOpenChange={setDisplayOpen}>
          <Modal.Content contentContainerStyle={styles.modalList}>
            <View style={styles.optionBlock}>
                <Text style={headingStyle(theme)}>{t("sidebar.groupBy")}</Text>
                <View style={styles.optionBtns}>
                  {(
                    [
                      ["project", t("sidebar.project")],
                      ["host", t("sidebar.host")],
                      ["status", t("sidebar.status")],
                      ["none", t("sidebar.none")],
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
                <Text style={headingStyle(theme)}>{t("sidebar.sortBy")}</Text>
                <View style={styles.optionBtns}>
                  <CompactButton
                    label={t("sidebar.created")}
                    active={prefs.sortMode === "created"}
                    theme={theme}
                    compact={layout.compact}
                    onPress={() => void patchDisplay({ sortMode: "created" })}
                  />
                  <CompactButton
                    label={t("sidebar.lastActivity")}
                    active={prefs.sortMode === "activity"}
                    theme={theme}
                    compact={layout.compact}
                    onPress={() => void patchDisplay({ sortMode: "activity" })}
                  />
                </View>
              </View>

              <View style={styles.optionBlock}>
                <Text style={headingStyle(theme)}>{t("sidebar.title")}</Text>
                <View style={styles.optionBtns}>
                  <CompactButton
                    label={t("sidebar.title")}
                    active={prefs.titleMode === "title"}
                    theme={theme}
                    compact={layout.compact}
                    onPress={() => void patchDisplay({ titleMode: "title" })}
                  />
                  <CompactButton
                    label={t("sidebar.name")}
                    active={prefs.titleMode === "name"}
                    theme={theme}
                    compact={layout.compact}
                    onPress={() => void patchDisplay({ titleMode: "name" })}
                  />
                </View>
              </View>

              <View style={styles.optionBlock}>
                <Text style={headingStyle(theme)}>{t("sidebar.runningEffect")}</Text>
                <View style={styles.optionBtns}>
                  {(
                    [
                      ["comet", t("sidebar.comet")],
                      ["subtle", t("sidebar.subtle")],
                      ["breathe", t("sidebar.breathe")],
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
                  <Text style={headingStyle(theme)}>{t("sidebar.filterHost")}</Text>
                  <View style={styles.optionBtns}>
                    <CompactButton
                      label={t("sidebar.all")}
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
                  <Text style={headingStyle(theme)}>{t("sidebar.filterProject")}</Text>
                  <View style={styles.optionBtns}>
                    <CompactButton
                      label={t("sidebar.all")}
                      active={prefs.projFilter === "all"}
                      theme={theme}
                      compact={layout.compact}
                      onPress={() => void patchDisplay({ projFilter: "all" })}
                    />
                    {projectFilterOptions.map((g) => (
                      <CompactButton
                        key={g.key}
                        label={g.title || t("sidebar.project")}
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
                  ["branch", t("sidebar.branch"), companionIcons.branch],
                  ["project", t("sidebar.project"), companionIcons.folder],
                  ["host", t("sidebar.host"), companionIcons.host],
                  ["pr", t("sidebar.pr"), companionIcons.pr],
                  ["service", t("sidebar.service"), companionIcons.service],
                  ["labels", t("sidebar.labels"), companionIcons.tag],
                  ["waiting", t("sidebar.waiting"), companionIcons.waiting],
                  ["heartbeat", t("sidebar.heartbeat"), companionIcons.heartbeat],
                  ["checks", t("sidebar.checks"), companionIcons.checkCircle],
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
                  ["companionStatus", t("sidebar.companionStatus"), companionIcons.sideChat],
                  ["diffStat", t("sidebar.diffStat"), companionIcons.diff],
                  ["lastActivity", t("sidebar.lastActivity"), companionIcons.clock],
                  ["showBackgroundWorkspaces", t("sidebar.showBackground"), companionIcons.host],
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
          title={menuTarget?.title || t("actions.title")}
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
                    {t(menuTarget.pinned ? "actions.unpin" : "actions.pin")}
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
                  <Text style={[styles.actionSheetText, { color: theme.colors.foreground }]}>{t("actions.rename")}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    const dir = menuTarget.directory;
                    setMenuTarget(null);
                    void copyText(dir).then(() => toast.show(t("actions.copiedPath"), { variant: "success" })).catch(() => {});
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
                  <Text style={[styles.actionSheetText, { color: theme.colors.foreground }]}>{t("actions.copyPath")}</Text>
                </Pressable>
                {menuTarget.branch ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      const br = menuTarget.branch!;
                      setMenuTarget(null);
                      void copyText(br).then(() => toast.show(t("actions.copiedBranch"), { variant: "success" })).catch(() => {});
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
                      {t("actions.copyBranch", { branch: menuTarget.branch })}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => {
                    openArchiveDialog(menuTarget);
                    if (!busy) setMenuTarget(null);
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
                  <Text style={[styles.actionSheetText, { color: theme.colors.statusDanger }]}>{t("actions.archive")}</Text>
                </Pressable>
              </View>
            ) : null}
          </Modal.Content>
        </Modal>

        {/* Rename Modal */}
        <Modal title={t("actions.rename")} open={Boolean(renameTarget)} onOpenChange={(open) => !open && setRenameTarget(null)}>
          <Modal.Content>
            <View style={styles.modalList}>
              <TextInput
                autoFocus
                returnKeyType="done"
                onSubmitEditing={() => void submitRename()}
                value={renameTarget?.draft ?? ""}
                onChangeText={(v) => setRenameTarget((prev) => (prev ? { ...prev, draft: v } : null))}
                placeholder={t("actions.renamePlaceholder")}
                accessibilityLabel={t("sidebar.title")}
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
                  <Text style={[styles.sheetBtnText, { color: theme.colors.foreground }]}>{t("actions.cancel")}</Text>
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
                  <Text style={[styles.sheetBtnText, { color: "#ffffff" }]}>{t(busy ? "actions.saving" : "actions.save")}</Text>
                </Pressable>
              </View>
            </View>
          </Modal.Content>
        </Modal>

        {/* Archive Confirmation Modal (Summary Card + Live Risk Warnings + Equal-Width 44px CTA) */}
        <Modal
          title={t(archiveWarnings.length > 0 ? "actions.archiveRisk" : "actions.confirmArchive")}
          open={Boolean(archiveTarget)}
          onOpenChange={(open) => !open && closeArchiveDialog()}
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
                        <Text numberOfLines={1} style={[styles.metaChipText, { fontSize: 11, fontWeight: "600", color: theme.colors.accent }]}>{t("sidebar.running")}</Text>
                      </View>
                    ) : null}
                  </View>
                </View>

                {archiveWarnings.length > 0 ? (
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
                        {t("actions.archiveWarning")}
                      </Text>
                    </View>
                    {archiveWarnings.map((msg, idx) => (
                      <Text key={idx} style={[styles.archiveWarnLine, { color: theme.colors.foreground }]}>
                        • {msg}
                      </Text>
                    ))}
                  </View>
                ) : null}

                <Text style={[styles.archiveHint, { color: theme.colors.foregroundMuted }]}>
                  {t("actions.archiveHint")}
                </Text>

                <View style={styles.sheetActionRow}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={closeArchiveDialog}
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
                    <Text style={[styles.sheetBtnText, { color: theme.colors.foreground }]}>{t("actions.cancel")}</Text>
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
                      {t(busy ? "actions.archiving" : archiveWarnings.length > 0 ? "actions.forceArchive" : "actions.confirmArchive")}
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
  projectHeaderRight: { flexDirection: "row", alignItems: "center", gap: 2, height: 24, flexShrink: 0 },
  projectAddSlot: { width: 24, height: 24, alignItems: "center", justifyContent: "center" },
  projectChevronSlot: { width: 18, height: 24, alignItems: "center", justifyContent: "center" },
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
  wsRightSlot: { minWidth: 24, alignItems: "flex-end", justifyContent: "center" },
  wsAge: { fontSize: 11 },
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
    flexShrink: 1,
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
    minHeight: 38,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  sheetBtnCompact: {
    minHeight: 44,
  },
  sheetBtnText: {
    fontSize: 13.5,
    fontWeight: "600",
    flexShrink: 1,
    textAlign: "center",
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
