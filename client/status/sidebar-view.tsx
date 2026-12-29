import { memo, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  openExternalUrl,
  useAgents,
  useHosts,
  usePaseo,
  useProject,
  useProjects,
  useRpc,
  useSettings,
  useTranslation,
  useWorkspace,
  useWorkspaceLayout,
  useWorkspaces,
  type AgentRef,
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
  SIDEBAR_DISPLAY_PRESETS,
  defaultSidebarDisplayPrefs,
  detectSidebarDisplayPreset,
  sidebarDisplaySettings,
  type SidebarDisplayPrefs,
  type SidebarDisplayPreset,
} from "./display-prefs";
import { statusMessages } from "./messages";
import {
  classifyAgentLiveStatus,
  formatCompactAge,
  formatWorkspaceStatusBadge,
  createArchiveGuard,
  mergeStatusPriority,
  sortStatusGroupsBySeverity,
  summarizeWorkspaceStatus,
  type AsideCounts,
  type LiveStatusKey,
} from "./model";
import {
  boardAcceptDeliverableRpc,
  boardRespondPermissionRpc,
  boardSendMessageRpc,
} from "../../shared/matter-contracts";
import {
  getCachedWorkspaceBoardSnapshot,
  useCachedWorkspaceBoardSnapshot,
} from "../matter/board-store";
import {
  GlobalInboxDriver,
  getGlobalWorkspaceSignal,
  summarizeGlobalWorkspaceSignal,
  useGlobalWorkspaceSignal,
  useMultiHostGlobalInbox,
  type GlobalInboxEntry,
} from "../matter/global-inbox-store";
import { summarizeBoardSnapshotSignal } from "../matter/model";
import {
  respondPermissionViaBoardRpc,
  type BoardRespondPermissionInput,
  type BoardRespondPermissionOutput,
} from "../matter/permission-rpc";
import { useCompanionPreferences } from "../settings";
import { formatWorkspaceChecks, formatWorkspacePr, formatWorkspaceServices } from "./runtime-parser";
import { explorerAgentId, isSideChatUnread, markSideChatViewed, useSideChatObservations, useSideChatUnreadVersion } from "./unread-tracker";
import {
  useWorkspaceRuntimeMap,
  type WorkspaceRuntimeExtras,
} from "./workspace-runtime";

export { sidebarDisplaySettings };

const COMPACT_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 } as const;
const INBOX_DEFAULT_VISIBLE_COUNT = 4;
const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", default: "monospace" });
const WORKSPACE_PIN_KEY = "pin:";
const WORKSPACE_GROUP_PREFIX = "grp:";
const WORKSPACE_OPTION_PREFIX = "opt:";
const SIDEBAR_CUSTOM_FIELD_KEYS = [
  "branch",
  "project",
  "host",
  "pr",
  "service",
  "labels",
  "waiting",
  "heartbeat",
  "checks",
  "companionStatus",
  "diffStat",
  "lastActivity",
  "showBackgroundWorkspaces",
] as const satisfies readonly (keyof SidebarDisplayPrefs)[];

interface SidebarWorkspaceGroup {
  readonly key: string;
  readonly title: string | null;
  readonly color: string | null;
  readonly items: readonly WorkspaceRef[];
}

type SidebarWorkspaceSnapshot = Parameters<NonNullable<NonNullable<Parameters<typeof useWorkspaces>[0]>["where"]>>[0];

function partitionWorkspaceGroups(rawGroups: readonly SidebarWorkspaceGroup[]) {
  const pinnedRefs: WorkspaceRef[] = [];
  const projectGroups: SidebarWorkspaceGroup[] = [];
  const projectFilterOptions: SidebarWorkspaceGroup[] = [];

  const collect = (key: string, title: string | null, color: string | null, items: readonly WorkspaceRef[]) => {
    if (key === WORKSPACE_PIN_KEY) {
      for (const ref of items) pinnedRefs.push(ref);
    } else if (key.startsWith(WORKSPACE_GROUP_PREFIX)) {
      projectGroups.push({ key: key.slice(WORKSPACE_GROUP_PREFIX.length), title, color, items });
    } else if (key.startsWith(WORKSPACE_OPTION_PREFIX)) {
      projectFilterOptions.push({ key: key.slice(WORKSPACE_OPTION_PREFIX.length), title, color, items });
    }
  };

  for (const entry of rawGroups) {
    if (typeof entry.key === "string") {
      collect(entry.key, entry.title ?? null, entry.color ?? null, entry.items);
      continue;
    }
    const record = entry as unknown as Record<string, unknown>;
    for (let index = 0; ; index++) {
      const candidate = record[String(index)] as { key?: unknown; title?: string | null; color?: string | null } | undefined;
      if (!candidate || typeof candidate.key !== "string") break;
      collect(candidate.key, candidate.title ?? null, candidate.color ?? null, entry.items);
    }
  }

  return { pinnedRefs, projectGroups, projectFilterOptions };
}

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

function useStableCallback<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  return useMemo(() => (...args: Args) => fnRef.current(...args), []);
}

function areAsideCountsEqual(prev: AsideCounts | undefined, next: AsideCounts): boolean {
  return Boolean(
    prev &&
      prev.permission === next.permission &&
      prev.error === next.error &&
      prev.running === next.running &&
      prev.unread === next.unread &&
      prev.hasRunning === next.hasRunning,
  );
}

function arePrefsEqual(prev: SidebarDisplayPrefs, next: SidebarDisplayPrefs): boolean {
  const keys = Object.keys(next) as (keyof SidebarDisplayPrefs)[];
  if (Object.keys(prev).length !== keys.length) return false;
  for (const key of keys) {
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

const StatusGroupBoardSignalWatcher = memo(function StatusGroupBoardSignalWatcher({
  workspaceId,
  hostId,
  onSignalChange,
}: {
  workspaceId: string;
  hostId: string;
  onSignalChange(): void;
}) {
  const snapshot = typeof useCachedWorkspaceBoardSnapshot === "function"
    ? useCachedWorkspaceBoardSnapshot(workspaceId, hostId)
    : null;
  const signal = typeof summarizeBoardSnapshotSignal === "function"
    ? summarizeBoardSnapshotSignal(snapshot)
    : null;
  const signalStatus: LiveStatusKey = signal?.status ?? "idle";
  const prevStatusRef = useRef<LiveStatusKey>(signalStatus);
  useEffect(() => {
    if (prevStatusRef.current === signalStatus) return;
    prevStatusRef.current = signalStatus;
    onSignalChange();
  }, [onSignalChange, signalStatus]);
  return null;
});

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

function useOptionalRpc<TInput, TOutput>(
  contract: Parameters<typeof useRpc>[0] | undefined,
): ((input: TInput) => Promise<TOutput>) | null {
  if (typeof useRpc !== "function" || !contract) return null;
  try {
    const rpc = useRpc(contract as never);
    return typeof rpc === "function" ? (rpc as (input: TInput) => Promise<TOutput>) : null;
  } catch {
    return null;
  }
}

function withAlpha(color: string | undefined, alpha: number, fallback: string): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed);
  if (hexMatch) {
    const raw = hexMatch[1];
    const full = raw.length === 3 ? raw.split("").map((char) => char + char).join("") : raw;
    const red = Number.parseInt(full.slice(0, 2), 16);
    const green = Number.parseInt(full.slice(2, 4), 16);
    const blue = Number.parseInt(full.slice(4, 6), 16);
    return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(trimmed);
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
  }
  return fallback;
}

function badgeToneToLiveStatus(tone: "warning" | "danger" | "info" | "success"): LiveStatusKey {
  switch (tone) {
    case "warning":
      return "permission";
    case "danger":
      return "error";
    case "info":
      return "running";
    case "success":
      return "unread";
  }
}

const GlobalInboxRow = memo(function GlobalInboxRow({
  entry,
  titleMode,
  theme,
  compact,
  pending,
  canAccept,
  onOpenAgent,
  onRespondPermission,
  onAdoptRecommendation,
  onAcceptDeliverable,
}: {
  entry: GlobalInboxEntry;
  titleMode: SidebarDisplayPrefs["titleMode"];
  theme: PluginSidebarViewProps["theme"];
  compact: boolean;
  pending: boolean;
  canAccept: boolean;
  onOpenAgent(entry: GlobalInboxEntry): void;
  onRespondPermission(entry: GlobalInboxEntry, behavior: "allow" | "deny"): void;
  onAdoptRecommendation(entry: GlobalInboxEntry, recommendation: string): void;
  onAcceptDeliverable(entry: GlobalInboxEntry): void;
}) {
  const { t } = useTranslation(statusMessages);
  const { item, hostId } = entry;
  const wsRef = useMemo<WorkspaceRef>(
    () => ({
      kind: "workspace",
      hostId,
      id: item.workspaceId,
      key: `${hostId}:${item.workspaceId}`,
    }),
    [hostId, item.workspaceId],
  );
  const resolvedWorkspaceName =
    typeof useWorkspace === "function"
      ? useWorkspace(wsRef, (w) => (titleMode === "title" ? w.title?.trim() || w.name : w.name))
      : null;
  const workspaceName = resolvedWorkspaceName || item.workspaceId;
  const subjectName =
    item.matterTitle && item.agentTitle && item.matterTitle !== item.agentTitle
      ? `${item.matterTitle} · ${item.agentTitle}`
      : item.matterTitle || item.agentTitle;
  const recommendation = item.recommendation?.trim() || "";
  const summaryText =
    item.kind === "approval"
      ? item.permissionLabel && item.summary && !item.summary.includes(item.permissionLabel)
        ? `${item.permissionLabel}: ${item.summary}`
        : item.summary || item.permissionLabel || t("inbox.approvalFallback")
      : item.kind === "error"
        ? item.summary || item.detail || t("inbox.errorFallback")
        : item.kind === "review"
          ? item.summary || item.detail || t("inbox.reviewFallback")
          : item.summary || item.detail || "";

  const dark = isDarkTheme(theme);
  const kindColor =
    item.kind === "error"
      ? theme.colors.statusDanger
      : item.kind === "review"
        ? theme.colors.statusSuccess
        : item.kind === "decision"
          ? theme.colors.accent
          : theme.colors.statusWarning;
  const kindIcon =
    item.kind === "error"
      ? companionIcons.xCircle
      : item.kind === "review"
        ? companionIcons.checkCircle
        : companionIcons.alert;
  const kindLabel =
    item.kind === "error"
      ? t("inbox.kindError")
      : item.kind === "review"
        ? t("inbox.kindReview")
        : item.kind === "decision"
          ? t("inbox.kindDecision")
          : t("inbox.kindApproval");
  const kindBadgeBg = withAlpha(kindColor, dark ? 0.16 : 0.1, theme.colors.surface1);
  const kindBadgeBorder = withAlpha(kindColor, dark ? 0.34 : 0.24, theme.colors.border);
  const rowBorderColor =
    item.kind === "review"
      ? withAlpha(theme.colors.statusSuccess, dark ? 0.34 : 0.26, theme.colors.border)
      : theme.colors.border;
  const allowBg = withAlpha(
    theme.colors.statusSuccess,
    dark ? 0.14 : 0.08,
    dark ? "rgba(34, 197, 94, 0.14)" : "rgba(22, 163, 74, 0.08)",
  );
  const denyBg = withAlpha(
    theme.colors.statusDanger,
    dark ? 0.14 : 0.08,
    dark ? "rgba(239, 68, 68, 0.14)" : "rgba(220, 38, 38, 0.08)",
  );
  const adoptBg = withAlpha(
    theme.colors.accent,
    dark ? 0.14 : 0.08,
    dark ? "rgba(56, 189, 248, 0.14)" : "rgba(37, 99, 235, 0.08)",
  );

  const evidenceParts: string[] = [];
  if (item.kind === "review") {
    if (item.verificationStatus === "passed") {
      evidenceParts.push(t("inbox.verifiedPassed"));
    } else if (item.verificationStatus === "failed") {
      evidenceParts.push(t("inbox.verifiedFailed"));
    } else if (item.verificationStatus === "unverified") {
      evidenceParts.push(t("inbox.verifiedUnverified"));
    }
    if (
      typeof item.changedFileCount === "number" &&
      Number.isFinite(item.changedFileCount) &&
      item.changedFileCount > 0
    ) {
      evidenceParts.push(t("inbox.changedFiles", { count: item.changedFileCount }));
    }
    const cleanTestSummary = item.testSummary?.trim() || "";
    if (cleanTestSummary) {
      evidenceParts.push(cleanTestSummary);
    }
  }
  const evidenceLine = evidenceParts.join(" · ");
  const evidenceColor =
    item.verificationStatus === "passed"
      ? theme.colors.statusSuccess
      : item.verificationStatus === "failed"
        ? theme.colors.statusDanger
        : theme.colors.foregroundMuted;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onOpenAgent(entry)}
      style={({ pressed }) => [
        styles.inboxRow,
        {
          borderColor: rowBorderColor,
          backgroundColor: theme.colors.surface0,
          opacity: pressed ? 0.85 : 1,
        },
      ]}
      testID={`global-inbox-item-${item.itemId}`}
    >
      <View style={styles.inboxRowHeader}>
        <Icon icon={kindIcon} size={11} color={kindColor} />
        <Text numberOfLines={1} style={[styles.inboxRowTitle, { color: theme.colors.foreground }]}>
          {workspaceName}
          {subjectName ? ` · ${subjectName}` : ""}
        </Text>
        <View
          style={[
            styles.inboxKindBadge,
            {
              backgroundColor: kindBadgeBg,
              borderColor: kindBadgeBorder,
            },
          ]}
          testID={`global-inbox-kind-${item.itemId}`}
        >
          <Text numberOfLines={1} style={[styles.inboxKindBadgeText, { color: kindColor }]}>
            {kindLabel}
          </Text>
        </View>
      </View>

      {summaryText ? (
        <Text numberOfLines={2} style={[styles.inboxRowSummary, { color: theme.colors.foregroundMuted }]}>
          {summaryText}
        </Text>
      ) : null}

      {item.kind === "review" && evidenceLine ? (
        <Text
          numberOfLines={1}
          style={[styles.inboxRowEvidence, { color: evidenceColor }]}
          testID={`global-inbox-evidence-${item.itemId}`}
        >
          {evidenceLine}
        </Text>
      ) : null}

      {item.kind === "decision" && recommendation ? (
        <Text numberOfLines={2} style={[styles.inboxRowRecommendation, { color: theme.colors.accent }]}>
          {t("inbox.recommendationPrefix", { recommendation })}
        </Text>
      ) : null}

      <View style={styles.inboxActionsRow}>
        {item.kind === "approval" ? (
          item.permissionId ? (
            <>
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={COMPACT_HIT_SLOP}
                onPress={(e) => {
                  e?.stopPropagation?.();
                  onRespondPermission(entry, "allow");
                }}
                style={({ pressed }) => [
                  compact ? styles.inboxBtnCompact : styles.inboxBtn,
                  {
                    borderColor: theme.colors.statusSuccess,
                    backgroundColor: allowBg,
                    opacity: pending || pressed ? 0.65 : 1,
                  },
                ]}
                testID={`global-inbox-allow-${item.itemId}`}
              >
                <Text numberOfLines={1} style={[styles.inboxBtnText, { color: theme.colors.statusSuccess }]}>
                  {t("inbox.allow")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={COMPACT_HIT_SLOP}
                onPress={(e) => {
                  e?.stopPropagation?.();
                  onRespondPermission(entry, "deny");
                }}
                style={({ pressed }) => [
                  compact ? styles.inboxBtnCompact : styles.inboxBtn,
                  {
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: denyBg,
                    opacity: pending || pressed ? 0.65 : 1,
                  },
                ]}
                testID={`global-inbox-deny-${item.itemId}`}
              >
                <Text numberOfLines={1} style={[styles.inboxBtnText, { color: theme.colors.statusDanger }]}>
                  {t("inbox.deny")}
                </Text>
              </Pressable>
            </>
          ) : (
            <Pressable
              accessibilityRole="button"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={(e) => {
                e?.stopPropagation?.();
                onOpenAgent(entry);
              }}
              style={({ pressed }) => [
                compact ? styles.inboxBtnCompact : styles.inboxBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
              testID={`global-inbox-open-${item.itemId}`}
            >
              <Text numberOfLines={1} style={[styles.inboxBtnText, { color: theme.colors.foreground }]}>
                {t("inbox.open")}
              </Text>
            </Pressable>
          )
        ) : item.kind === "decision" ? (
          <>
            {recommendation ? (
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={COMPACT_HIT_SLOP}
                onPress={(e) => {
                  e?.stopPropagation?.();
                  onAdoptRecommendation(entry, recommendation);
                }}
                style={({ pressed }) => [
                  compact ? styles.inboxBtnCompact : styles.inboxBtn,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: adoptBg,
                    opacity: pending || pressed ? 0.65 : 1,
                  },
                ]}
                testID={`global-inbox-adopt-${item.itemId}`}
              >
                <Text numberOfLines={1} style={[styles.inboxBtnText, { color: theme.colors.accent }]}>
                  {t("inbox.adopt")}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={(e) => {
                e?.stopPropagation?.();
                onOpenAgent(entry);
              }}
              style={({ pressed }) => [
                compact ? styles.inboxBtnCompact : styles.inboxBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
              testID={`global-inbox-open-${item.itemId}`}
            >
              <Text numberOfLines={1} style={[styles.inboxBtnText, { color: theme.colors.foreground }]}>
                {t("inbox.open")}
              </Text>
            </Pressable>
          </>
        ) : item.kind === "review" ? (
          <>
            {!item.isPeerWorkerGroup && canAccept ? (
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={COMPACT_HIT_SLOP}
                onPress={(event) => {
                  event?.stopPropagation?.();
                  onAcceptDeliverable(entry);
                }}
                style={({ pressed }) => [
                  compact ? styles.inboxBtnCompact : styles.inboxBtn,
                  {
                    borderColor: theme.colors.statusSuccess,
                    backgroundColor: allowBg,
                    opacity: pending || pressed ? 0.65 : 1,
                  },
                ]}
                testID={`global-inbox-accept-${item.itemId}`}
              >
                <Text numberOfLines={1} style={[styles.inboxBtnText, { color: theme.colors.statusSuccess }]}>
                  {t("inbox.accept")}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={(event) => {
                event?.stopPropagation?.();
                onOpenAgent(entry);
              }}
              style={({ pressed }) => [
                compact ? styles.inboxBtnCompact : styles.inboxBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
              testID={`global-inbox-inspect-${item.itemId}`}
            >
              <Text numberOfLines={1} style={[styles.inboxBtnText, { color: theme.colors.foreground }]}>
                {t("inbox.inspect")}
              </Text>
            </Pressable>
          </>
        ) : (
          <Pressable
            accessibilityRole="button"
            hitSlop={COMPACT_HIT_SLOP}
            onPress={(e) => {
              e?.stopPropagation?.();
              onOpenAgent(entry);
            }}
            style={({ pressed }) => [
              compact ? styles.inboxBtnCompact : styles.inboxBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                opacity: pressed ? 0.72 : 1,
              },
            ]}
            testID={`global-inbox-inspect-${item.itemId}`}
          >
            <Text numberOfLines={1} style={[styles.inboxBtnText, { color: theme.colors.foreground }]}>
              {t("inbox.inspect")}
            </Text>
          </Pressable>
        )}
      </View>
    </Pressable>
  );
});

const GlobalActionInbox = memo(function GlobalActionInbox({
  entries,
  titleMode,
  theme,
  compact,
  onOpenAgent,
}: {
  entries: readonly GlobalInboxEntry[];
  titleMode: SidebarDisplayPrefs["titleMode"];
  theme: PluginSidebarViewProps["theme"];
  compact: boolean;
  onOpenAgent(entry: GlobalInboxEntry): void;
}) {
  const { t } = useTranslation(statusMessages);
  const toast = useToast();
  const respondPermissionRpc = useOptionalRpc<
    BoardRespondPermissionInput,
    BoardRespondPermissionOutput
  >(boardRespondPermissionRpc);
  const sendMessageRpc = useOptionalRpc<
    { workspaceId: string; agentId: string; message: string },
    { ok: boolean; deliveryMode: "queue" | "default"; error: string | null }
  >(boardSendMessageRpc);
  const acceptDeliverableRpc = useOptionalRpc<
    {
      workspaceId: string;
      agentId: string;
      matterId?: string;
      decision: "accepted" | "returned";
      completeMatter?: boolean;
      expectedResolutionToken?: string;
    },
    { issue?: "stale" | "actionFailed"; error?: string | null } & Record<string, unknown>
  >(boardAcceptDeliverableRpc);

  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [pendingKeys, setPendingKeys] = useState<Record<string, boolean>>({});
  const inFlightRef = useRef<Set<string>>(new Set());

  const setLock = useStableCallback((lockKey: string, locked: boolean) => {
    if (locked) {
      inFlightRef.current.add(lockKey);
    } else {
      inFlightRef.current.delete(lockKey);
    }
    setPendingKeys((prev) => {
      if (locked) {
        if (prev[lockKey]) return prev;
        return { ...prev, [lockKey]: true };
      }
      if (!prev[lockKey]) return prev;
      const next = { ...prev };
      delete next[lockKey];
      return next;
    });
  });

  const handleRespondPermission = useStableCallback(
    async (entry: GlobalInboxEntry, behavior: "allow" | "deny") => {
      const requestId = entry.item.permissionId;
      if (!requestId) return;
      const lockKey = `${entry.hostId}:${entry.item.itemId}`;
      if (inFlightRef.current.has(lockKey)) return;
      if (!respondPermissionRpc) {
        toast.error(t("inbox.permissionFailed"));
        return;
      }
      setLock(lockKey, true);
      try {
        const input: BoardRespondPermissionInput = {
          workspaceId: entry.item.targetWorkspaceId || entry.item.workspaceId,
          agentId: entry.item.agentId,
          requestId,
          behavior,
          ...(entry.item.permissionLabel ? { expectedLabel: entry.item.permissionLabel } : {}),
        };
        const outcome =
          typeof respondPermissionViaBoardRpc === "function"
            ? await respondPermissionViaBoardRpc({ rpc: respondPermissionRpc, input })
            : await respondPermissionRpc(input).then(
                (res) =>
                  res?.ok
                    ? { ok: true as const, usedFallback: false }
                    : {
                        ok: false as const,
                        issue:
                          res?.issue === "stale" || res?.issue === "sessionMissing"
                            ? res.issue
                            : ("actionFailed" as const),
                        error: res?.error ?? null,
                        usedFallback: false,
                      },
                () => ({ ok: false as const, issue: "actionFailed" as const, error: null, usedFallback: false }),
              );
        if (outcome.ok) {
          toast.show(
            t(behavior === "allow" ? "inbox.permissionAllowed" : "inbox.permissionDenied"),
            { variant: "success" },
          );
        } else if (outcome.issue === "stale") {
          toast.show(t("inbox.permissionStale"), { variant: "info" });
        } else {
          toast.error(outcome.error || t("inbox.permissionFailed"));
        }
      } catch {
        toast.error(t("inbox.permissionFailed"));
      } finally {
        setLock(lockKey, false);
      }
    },
  );

  const handleAdoptRecommendation = useStableCallback(
    async (entry: GlobalInboxEntry, recommendation: string) => {
      const clean = recommendation.trim();
      if (!clean) return;
      const lockKey = `${entry.hostId}:${entry.item.itemId}`;
      if (inFlightRef.current.has(lockKey)) return;
      if (!sendMessageRpc) {
        toast.error(t("inbox.adoptFailed"));
        return;
      }
      setLock(lockKey, true);
      try {
        const res = await sendMessageRpc({
          workspaceId: entry.item.targetWorkspaceId || entry.item.workspaceId,
          agentId: entry.item.agentId,
          message: t("inbox.adoptMessage", { recommendation: clean }),
        });
        if (res?.ok) {
          toast.show(t("inbox.adopted"), { variant: "success" });
        } else {
          toast.error(res?.error || t("inbox.adoptFailed"));
        }
      } catch {
        toast.error(t("inbox.adoptFailed"));
      } finally {
        setLock(lockKey, false);
      }
    },
  );

  const handleAcceptDeliverable = useStableCallback(async (entry: GlobalInboxEntry) => {
    if (entry.item.isPeerWorkerGroup) return;
    const lockKey = `${entry.hostId}:${entry.item.itemId}`;
    if (inFlightRef.current.has(lockKey)) return;
    if (!acceptDeliverableRpc) {
      toast.error(t("inbox.acceptFailed"));
      return;
    }
    setLock(lockKey, true);
    try {
      const res = await acceptDeliverableRpc({
        workspaceId: entry.item.workspaceId,
        agentId: entry.item.agentId,
        ...(entry.item.matterId ? { matterId: entry.item.matterId } : {}),
        decision: "accepted",
        completeMatter: true,
        ...(entry.item.resolutionToken ? { expectedResolutionToken: entry.item.resolutionToken } : {}),
      });
      if (res && typeof res === "object" && "issue" in res && res.issue === "stale") {
        toast.show(t("inbox.acceptStale"), { variant: "info" });
      } else if (res && typeof res === "object" && "issue" in res && res.issue) {
        toast.error((typeof res.error === "string" && res.error) || t("inbox.acceptFailed"));
      } else if (res && typeof res === "object") {
        toast.show(t("inbox.accepted"), { variant: "success" });
      } else {
        toast.error(t("inbox.acceptFailed"));
      }
    } catch {
      toast.error(t("inbox.acceptFailed"));
    } finally {
      setLock(lockKey, false);
    }
  });

  if (entries.length === 0) return null;

  const dark = isDarkTheme(theme);
  const hasWarning = entries.some(
    (entry) => entry.item.kind === "approval" || entry.item.kind === "decision",
  );
  const hasError = entries.some((entry) => entry.item.kind === "error");
  const accentColor = hasWarning
    ? theme.colors.statusWarning
    : hasError
      ? theme.colors.statusDanger
      : theme.colors.statusSuccess;
  const headerIcon = hasWarning
    ? companionIcons.alert
    : hasError
      ? companionIcons.xCircle
      : companionIcons.checkCircle;
  const cardBg = withAlpha(
    accentColor,
    dark ? 0.1 : hasWarning || !hasError ? 0.06 : 0.05,
    hasWarning
      ? dark
        ? "rgba(245, 158, 11, 0.10)"
        : "rgba(245, 158, 11, 0.06)"
      : hasError
        ? dark
          ? "rgba(239, 68, 68, 0.10)"
          : "rgba(220, 38, 38, 0.05)"
        : dark
          ? "rgba(34, 197, 94, 0.10)"
          : "rgba(22, 163, 74, 0.06)",
  );
  const cardBorder = withAlpha(
    accentColor,
    dark ? 0.3 : hasWarning ? 0.25 : hasError ? 0.22 : 0.24,
    hasWarning
      ? dark
        ? "rgba(245, 158, 11, 0.30)"
        : "rgba(217, 119, 6, 0.25)"
      : hasError
        ? dark
          ? "rgba(239, 68, 68, 0.30)"
          : "rgba(220, 38, 38, 0.22)"
        : dark
          ? "rgba(34, 197, 94, 0.30)"
          : "rgba(22, 163, 74, 0.24)",
  );
  const visibleEntries = showAll ? entries : entries.slice(0, INBOX_DEFAULT_VISIBLE_COUNT);
  const hasOverflow = entries.length > INBOX_DEFAULT_VISIBLE_COUNT;
  const canAccept = Boolean(acceptDeliverableRpc);

  return (
    <View
      style={[
        styles.inboxCard,
        {
          backgroundColor: cardBg,
          borderColor: cardBorder,
        },
      ]}
      testID="status-sidebar-global-inbox"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: !collapsed }}
        hitSlop={COMPACT_HIT_SLOP}
        onPress={() => setCollapsed((prev) => !prev)}
        style={styles.inboxHeader}
        testID="global-inbox-toggle"
      >
        <View style={styles.inboxHeaderLeft}>
          <Icon icon={headerIcon} size={12} color={accentColor} />
          <Text numberOfLines={1} style={[styles.inboxHeaderTitle, { color: accentColor }]}>
            {t("inbox.title", { count: entries.length })}
          </Text>
        </View>
        <Icon
          icon={collapsed ? companionIcons.chevronRight : companionIcons.chevronDown}
          size={13}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>

      {!collapsed ? (
        <View style={styles.inboxList}>
          {visibleEntries.map((entry) => {
            const lockKey = `${entry.hostId}:${entry.item.itemId}`;
            return (
              <GlobalInboxRow
                key={lockKey}
                entry={entry}
                titleMode={titleMode}
                theme={theme}
                compact={compact}
                pending={Boolean(pendingKeys[lockKey])}
                canAccept={canAccept}
                onOpenAgent={onOpenAgent}
                onRespondPermission={handleRespondPermission}
                onAdoptRecommendation={handleAdoptRecommendation}
                onAcceptDeliverable={handleAcceptDeliverable}
              />
            );
          })}
          {hasOverflow ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={() => setShowAll((prev) => !prev)}
              style={styles.inboxShowAllBtn}
              testID="global-inbox-expand-all"
            >
              <Text style={[styles.inboxShowAllText, { color: accentColor }]}>
                {showAll ? t("inbox.showLess") : t("inbox.showAll", { count: entries.length })}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const SidebarWorkspaceCard = memo(function SidebarWorkspaceCard({
  reference,
  counts,
  active,
  hostLabel,
  runtime,
  prefs,
  matterBoardEnabled = false,
  theme,
  platform,
  compact,
  onOpenWorkspace,
  onAskArchive,
  onOpenMenu,
}: {
  reference: WorkspaceRef;
  counts?: AsideCounts;
  active: boolean;
  hostLabel: string | null;
  runtime: WorkspaceRuntimeExtras | null;
  prefs: SidebarDisplayPrefs;
  matterBoardEnabled?: boolean;
  theme: PluginSidebarViewProps["theme"];
  platform: PluginSidebarViewProps["layout"]["platform"];
  compact: boolean;
  onOpenWorkspace(ref: WorkspaceRef): void;
  onAskArchive(target: WorkspaceActionTarget): void;
  onOpenMenu(target: WorkspaceActionTarget): void;
}) {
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
  const cachedBoardSnapshot =
    typeof useCachedWorkspaceBoardSnapshot === "function"
      ? useCachedWorkspaceBoardSnapshot(ws?.id ?? null, reference.hostId)
      : null;
  const globalWorkspaceSignal =
    typeof useGlobalWorkspaceSignal === "function"
      ? useGlobalWorkspaceSignal(reference.hostId, matterBoardEnabled ? (ws?.id ?? null) : null)
      : null;

  if (!ws) return null;
  const { status: baseStatus, companion, hasRunning: baseHasRunning } = summarizeWorkspaceStatus(ws, counts, prefs.companionStatus);
  const cachedMatterSignal =
    typeof summarizeBoardSnapshotSignal === "function"
      ? summarizeBoardSnapshotSignal(cachedBoardSnapshot)
      : null;
  const globalMatterSignal =
    matterBoardEnabled && typeof summarizeGlobalWorkspaceSignal === "function"
      ? summarizeGlobalWorkspaceSignal(globalWorkspaceSignal)
      : null;
  let combinedStatus = baseStatus;
  if (cachedMatterSignal && cachedMatterSignal.status !== "idle") {
    combinedStatus = mergeStatusPriority(combinedStatus, cachedMatterSignal.status);
  }
  if (globalMatterSignal && globalMatterSignal.priority !== "idle") {
    combinedStatus = mergeStatusPriority(combinedStatus, globalMatterSignal.priority);
  }
  const hasRunning =
    baseHasRunning ||
    Boolean(cachedMatterSignal?.hasRunning) ||
    Boolean(globalMatterSignal && globalMatterSignal.workingCount > 0);
  const surface = statusSurfaceColors(combinedStatus, theme, active, hovered);
  const hasSideChatCounts = Boolean(prefs.companionStatus && counts);
  const hasMatterCounts = Boolean(matterBoardEnabled && (cachedMatterSignal || globalMatterSignal));
  const companionBadge =
    hasSideChatCounts || hasMatterCounts
      ? formatWorkspaceStatusBadge(
          {
            asidePermission: hasSideChatCounts ? (counts?.permission ?? 0) : 0,
            asideError: hasSideChatCounts ? (counts?.error ?? 0) : 0,
            asideRunning: hasSideChatCounts ? (counts?.running ?? 0) : 0,
            asideUnread: hasSideChatCounts ? (counts?.unread ?? 0) : 0,
            ...(hasMatterCounts
              ? {
                  matterApproval: Math.max(
                    cachedMatterSignal?.approvalCount ?? 0,
                    globalMatterSignal?.approvalCount ?? 0,
                  ),
                  matterDecision: Math.max(
                    cachedMatterSignal?.decisionCount ?? 0,
                    globalMatterSignal?.decisionCount ?? 0,
                  ),
                  matterError: Math.max(
                    cachedMatterSignal?.errorCount ?? 0,
                    globalMatterSignal?.errorCount ?? 0,
                  ),
                  matterWorking: Math.max(
                    cachedMatterSignal?.runningCount ?? 0,
                    globalMatterSignal?.workingCount ?? 0,
                  ),
                  matterReview: Math.max(
                    cachedMatterSignal?.reviewCount ?? 0,
                    globalMatterSignal?.reviewCount ?? 0,
                  ),
                  matterUnread: globalMatterSignal?.unreadCount ?? 0,
                }
              : {}),
          },
          t,
        )
      : null;
  const badgeStatusKey = companionBadge
    ? hasMatterCounts
      ? badgeToneToLiveStatus(companionBadge.tone)
      : companion
    : "idle";
  const badgeColor = companionBadge ? statusSurfaceColors(badgeStatusKey, theme).accentColor : undefined;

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
        platform={platform}
        theme={theme}
        backgroundColor={surface.backgroundColor}
        solidBackgroundColor={surface.solidBackgroundColor}
        borderColor={surface.borderColor}
      >
        <Pressable
          accessibilityRole="button"
          onPress={() => onOpenWorkspace(reference)}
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
              {activityAt ? (
                <View pointerEvents="none" style={{ opacity: hovered && !compact ? 0 : 1 }}>
                  <ActivityAge iso={activityAt} color={theme.colors.foregroundMuted} />
                </View>
              ) : null}
              {hovered && !compact ? (
                <View style={styles.wsArchiveOverlay}>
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
                </View>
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
                compact ? styles.miniIconBtnCompact : styles.miniIconBtn,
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
              icon={
                companionBadge.icon === "AlertCircle"
                  ? companionIcons.xCircle
                  : companionBadge.icon === "ShieldAlert"
                    ? companionIcons.alert
                    : companionBadge.icon === "Subagent"
                      ? companionIcons.subagent
                      : companionBadge.icon === "CheckCircle"
                        ? companionIcons.checkCircle
                        : companionIcons.sideChat
              }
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

const ProjectSectionHeader = memo(function ProjectSectionHeader({
  groupKey,
  projectRef,
  fallbackName,
  collapsed,
  onToggleGroup,
  onOpenProject,
  theme,
}: {
  groupKey: string;
  projectRef: ProjectRef | null;
  fallbackName: string;
  collapsed: boolean;
  onToggleGroup(groupKey: string): void;
  onOpenProject(projectRef: ProjectRef): void;
  theme: PluginSidebarViewProps["theme"];
}) {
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
        onPress={() => onToggleGroup(groupKey)}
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
                  onOpenProject(projectRef);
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
});

export function createStatusFlowSidebarView(onSwitchDefault: () => void | Promise<void>) {
  return function StatusFlowSidebarView(view: PluginSidebarViewProps) {
    const { theme, layout } = view;
    const { t } = useTranslation(statusMessages);
    const paseo = usePaseo();
    const toast = useToast();
    const displaySettings = useSettings(sidebarDisplaySettings);
    const companionPreferences =
      typeof useCompanionPreferences === "function" ? useCompanionPreferences() : null;
    const matterBoardEnabled = Boolean(companionPreferences?.enableMatterBoard);
    const [pending, setPending] = useState<Partial<SidebarDisplayPrefs>>({});
    const saving = useRef(false);
    const savedRevision = useRef<string | null>(null);
    const [, wakeQueue] = useReducer((n) => n + 1, 0);
    const base = displaySettings.status === "ready" ? displaySettings.values : defaultSidebarDisplayPrefs;
    const prevPrefsRef = useRef<SidebarDisplayPrefs | null>(null);
    const prefs = useMemo(() => {
      const candidate = Object.keys(pending).length > 0 ? { ...base, ...pending } : base;
      if (prevPrefsRef.current && arePrefsEqual(prevPrefsRef.current, candidate)) {
        return prevPrefsRef.current;
      }
      prevPrefsRef.current = candidate;
      return candidate;
    }, [base, pending]);

    const [displayOpen, setDisplayOpen] = useState(false);
    const [fieldsExpanded, setFieldsExpanded] = useState(false);
    const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
    const [expandedMore, setExpandedMore] = useState<Record<string, boolean>>({});
    const [archiveTarget, setArchiveTarget] = useState<ArchiveTargetState | null>(null);
    const [menuTarget, setMenuTarget] = useState<WorkspaceActionTarget | null>(null);
    const [renameTarget, setRenameTarget] = useState<{ ref: WorkspaceRef; draft: string } | null>(null);
    const [busy, setBusy] = useState(false);
    const [boardSignalVersion, bumpBoardSignalVersion] = useReducer((n: number) => n + 1, 0);

    const [archiveGuard] = useState(createArchiveGuard);
    useEffect(() => () => archiveGuard.invalidate(), [archiveGuard]);

    function closeArchiveDialog() {
      if (archiveGuard.select(null)) setArchiveTarget(null);
    }

    const openArchiveDialog = useStableCallback((target: WorkspaceActionTarget) => {
      if (busy || !archiveGuard.select(target.ref.key)) return;
      setArchiveTarget({
        ...target,
        warnings: [],
        requireForce: false,
      });
    });
    const openWorkspaceMenu = useStableCallback((target: WorkspaceActionTarget) => {
      setMenuTarget(target);
    });
    const openWorkspace = useStableCallback((ref: WorkspaceRef) => {
      view.navigation?.openWorkspace(ref);
    });
    const openInboxAgent = useStableCallback((entry: GlobalInboxEntry) => {
      const agentRef: AgentRef = {
        kind: "agent",
        hostId: entry.hostId,
        id: entry.item.agentId,
        key: `${entry.hostId}:${entry.item.agentId}`,
      };
      if (typeof view.navigation?.openAgent === "function") {
        view.navigation.openAgent(agentRef);
      } else {
        const targetWorkspaceId = entry.item.targetWorkspaceId || entry.item.workspaceId;
        view.navigation?.openWorkspace({
          kind: "workspace",
          hostId: entry.hostId,
          id: targetWorkspaceId,
          key: `${entry.hostId}:${targetWorkspaceId}`,
        });
      }
    });
    const openProject = useStableCallback((projectRef: ProjectRef) => {
      view.navigation?.openProject(projectRef);
    });
    const toggleProjectGroup = useStableCallback((groupKey: string) => {
      setCollapsedProjects((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
    });
    const handleBoardSignalChange = useStableCallback(() => {
      bumpBoardSignalVersion();
    });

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
    const onlineHostIds = useMemo(
      () =>
        hosts
          .filter((h) => h.status === "online")
          .map((h) => h.serverId)
          .filter(Boolean),
      [hosts],
    );
    const activeInboxHostIds = useMemo(
      () => (matterBoardEnabled ? onlineHostIds : []),
      [matterBoardEnabled, onlineHostIds],
    );
    const multiHostInbox =
      typeof useMultiHostGlobalInbox === "function"
        ? useMultiHostGlobalInbox(activeInboxHostIds)
        : { entries: [] as readonly GlobalInboxEntry[], signalVersion: 0 };
    const globalInboxEntries = matterBoardEnabled ? multiHostInbox.entries : [];

    const allProjects = useProjects();
    const projectRefLookup = useMemo(
      () => new Map<string, ProjectRef>(allProjects.map((p) => [p.key, p])),
      [allProjects],
    );

    useSideChatUnreadVersion();
    const companionGroups = useAgents({
      where: (agent) => prefs.companionStatus && agent.status !== "closed" && Boolean(sideChatSource(agent)),
      groupBy: (agent) => {
        const status = classifyAgentLiveStatus(agent, isSideChatUnread(agent.hostId, agent.id));
        const running = agent.status === "running" || agent.status === "initializing" || agent.backgroundWork.count > 0;
        return JSON.stringify([agent.workspace.key, status, running]);
      },
    });
    const prevCountsByWorkspaceRef = useRef<Map<string, AsideCounts>>(new Map());
    const { countsByWorkspace, observations } = useMemo(() => {
      const prevMap = prevCountsByWorkspaceRef.current;
      const rawCounts = new Map<string, AsideCounts>();
      const observations = companionGroups.map((group) => {
        const [key, status, running]: [string, LiveStatusKey, boolean] = JSON.parse(group.key);
        const counts = rawCounts.get(key) ?? { permission: 0, error: 0, running: 0, unread: 0, hasRunning: false };
        if (status !== "idle") counts[status] += group.items.length;
        counts.hasRunning ||= running;
        rawCounts.set(key, counts);
        return { status, items: group.items };
      });
      const nextMap = new Map<string, AsideCounts>();
      let changed = prevMap.size !== rawCounts.size;
      for (const [key, counts] of rawCounts) {
        const prev = prevMap.get(key);
        if (prev && areAsideCountsEqual(prev, counts)) {
          nextMap.set(key, prev);
        } else {
          changed = true;
          nextMap.set(key, counts);
        }
      }
      const stableCounts = changed ? nextMap : prevMap;
      prevCountsByWorkspaceRef.current = stableCounts;
      return { countsByWorkspace: stableCounts, observations };
    }, [companionGroups]);
    useSideChatObservations(observations, view.active.agent?.hostId, view.active.agent?.id, prefs.companionStatus);

    const statusSignalToken =
      prefs.groupMode === "status"
        ? `${boardSignalVersion}:${matterBoardEnabled ? multiHostInbox.signalVersion : 0}`
        : "0";
    const workspaceWhere = useMemo(
      () => (ws: SidebarWorkspaceSnapshot) =>
        !ws.archivingAt && (prefs.showBackgroundWorkspaces || !ws.background),
      [prefs.showBackgroundWorkspaces],
    );
    const workspaceOrderBy = useMemo(
      () => (prefs.sortMode === "activity" ? (["lastPromptAt", "desc"] as const) : (["createdAt", "desc"] as const)),
      [prefs.sortMode],
    );
    const workspaceGroupBy = useMemo(
      () => (ws: SidebarWorkspaceSnapshot) => {
        const projectOption = ws.project
          ? { key: ws.project.key, title: ws.projectDisplayName || t("sidebar.project") }
          : { key: "__no_project__", title: t("sidebar.noProject") };
        const keys: { key: string; title?: string }[] = [
          { key: WORKSPACE_OPTION_PREFIX + projectOption.key, title: projectOption.title },
        ];
        const hostOk = prefs.hostFilter === "all" || ws.hostId === prefs.hostFilter;
        const projOk = prefs.projFilter === "all" || projectOption.key === prefs.projFilter;
        if (!hostOk || !projOk) return keys;
        if (ws.pinnedAt) {
          keys.push({ key: WORKSPACE_PIN_KEY, title: "" });
        } else if (prefs.groupMode === "none") {
          keys.push({ key: `${WORKSPACE_GROUP_PREFIX}__all__`, title: t("sidebar.allWorkspaces") });
        } else if (prefs.groupMode === "host") {
          const label = hostLabels.get(ws.hostId) || ws.hostId || t("sidebar.local");
          keys.push({ key: `${WORKSPACE_GROUP_PREFIX}host:${ws.hostId}`, title: label });
        } else if (prefs.groupMode === "status") {
          const { status: baseSt } = summarizeWorkspaceStatus(ws, countsByWorkspace.get(ws.ref.key), prefs.companionStatus);
          const cachedSnapshot = typeof getCachedWorkspaceBoardSnapshot === "function"
            ? getCachedWorkspaceBoardSnapshot(ws.id, ws.hostId)
            : null;
          const cachedSignal = typeof summarizeBoardSnapshotSignal === "function"
            ? summarizeBoardSnapshotSignal(cachedSnapshot)
            : null;
          const globalSignal = matterBoardEnabled && typeof getGlobalWorkspaceSignal === "function"
            ? getGlobalWorkspaceSignal(ws.hostId, ws.id)
            : null;
          const globalSummary = globalSignal && typeof summarizeGlobalWorkspaceSignal === "function"
            ? summarizeGlobalWorkspaceSignal(globalSignal)
            : null;
          let st = baseSt;
          if (cachedSignal && cachedSignal.status !== "idle" && typeof mergeStatusPriority === "function") {
            st = mergeStatusPriority(st, cachedSignal.status);
          }
          if (globalSummary && globalSummary.priority !== "idle" && typeof mergeStatusPriority === "function") {
            st = mergeStatusPriority(st, globalSummary.priority);
          }
          keys.push({ key: WORKSPACE_GROUP_PREFIX + st, title: t(`sidebar.${st}`) });
        } else {
          keys.push({ key: WORKSPACE_GROUP_PREFIX + projectOption.key, title: projectOption.title });
        }
        return keys;
      },
      [prefs.hostFilter, prefs.projFilter, prefs.groupMode, prefs.companionStatus, matterBoardEnabled, hostLabels, countsByWorkspace, statusSignalToken, t],
    );
    const workspaceBuckets = useWorkspaces({
      where: workspaceWhere,
      orderBy: workspaceOrderBy,
      groupBy: workspaceGroupBy,
    });
    const { pinnedRefs, projectGroups: rawProjectGroups, projectFilterOptions } = useMemo(
      () => partitionWorkspaceGroups(workspaceBuckets),
      [workspaceBuckets],
    );
    const projectGroups = useMemo(() => {
      if (
        prefs.groupMode === "status" &&
        typeof summarizeGlobalWorkspaceSignal === "function" &&
        typeof sortStatusGroupsBySeverity === "function"
      ) {
        return sortStatusGroupsBySeverity(rawProjectGroups);
      }
      return rawProjectGroups;
    }, [prefs.groupMode, rawProjectGroups]);
    const statusWatchedRefs = useMemo(() => {
      if (prefs.groupMode !== "status") return [];
      const seen = new Set<string>();
      const refs: WorkspaceRef[] = [];
      for (const group of projectGroups) {
        for (const ref of group.items) {
          if (seen.has(ref.key)) continue;
          seen.add(ref.key);
          refs.push(ref);
        }
      }
      return refs;
    }, [prefs.groupMode, projectGroups]);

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
    const activePreset =
      typeof detectSidebarDisplayPreset === "function"
        ? detectSidebarDisplayPreset(prefs)
        : "standard";
    const enabledFieldCount = SIDEBAR_CUSTOM_FIELD_KEYS.reduce(
      (count, key) => count + (prefs[key] ? 1 : 0),
      0,
    );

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
        {matterBoardEnabled && typeof GlobalInboxDriver === "function"
          ? onlineHostIds.map((hostId) => (
              <GlobalInboxDriver key={`global-inbox:${hostId}`} hostId={hostId} />
            ))
          : null}
        {statusWatchedRefs.map((ref) => (
          <StatusGroupBoardSignalWatcher
            key={`sig:${ref.key}`}
            workspaceId={ref.id}
            hostId={ref.hostId}
            onSignalChange={handleBoardSignalChange}
          />
        ))}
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
          {matterBoardEnabled && globalInboxEntries.length > 0 ? (
            <GlobalActionInbox
              entries={globalInboxEntries}
              titleMode={prefs.titleMode}
              theme={theme}
              compact={layout.compact}
              onOpenAgent={openInboxAgent}
            />
          ) : null}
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
                  matterBoardEnabled={matterBoardEnabled}
                  theme={theme}
                  platform={layout.platform}
                  compact={layout.compact}
                  onOpenWorkspace={openWorkspace}
                  onAskArchive={openArchiveDialog}
                  onOpenMenu={openWorkspaceMenu}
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
                    groupKey={group.key}
                    projectRef={projectRefLookup.get(group.key) ?? null}
                    fallbackName={group.title || t("sidebar.workspaces")}
                    collapsed={collapsed}
                    onToggleGroup={toggleProjectGroup}
                    onOpenProject={openProject}
                    theme={theme}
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
                        matterBoardEnabled={matterBoardEnabled}
                        theme={theme}
                        platform={layout.platform}
                        compact={layout.compact}
                        onOpenWorkspace={openWorkspace}
                        onAskArchive={openArchiveDialog}
                        onOpenMenu={openWorkspaceMenu}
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
              <View style={styles.presetHeader}>
                <View style={styles.presetHeaderMain}>
                  <Text style={headingStyle(theme)}>{t("sidebar.densityPreset")}</Text>
                  {activePreset === "custom" ? (
                    <View
                      style={[
                        styles.presetBadge,
                        {
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface2,
                        },
                      ]}
                    >
                      <Text
                        testID="sidebar-display-preset-custom"
                        style={[styles.presetBadgeText, { color: theme.colors.accent }]}
                      >
                        {t("sidebar.presetCustom")}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <CompactButton
                  label={t("sidebar.presetReset")}
                  disabled={activePreset === "standard"}
                  theme={theme}
                  compact={layout.compact}
                  testID="sidebar-display-preset-reset"
                  onPress={() => {
                    const target = SIDEBAR_DISPLAY_PRESETS?.standard;
                    if (target) void patchDisplay(target);
                  }}
                />
              </View>
              <View style={styles.optionBtns}>
                {(
                  [
                    ["compact", t("sidebar.presetCompact")],
                    ["standard", t("sidebar.presetStandard")],
                    ["full", t("sidebar.presetFull")],
                  ] as const satisfies readonly (readonly [SidebarDisplayPreset, string])[]
                ).map(([preset, label]) => (
                  <CompactButton
                    key={preset}
                    label={label}
                    active={activePreset === preset}
                    theme={theme}
                    compact={layout.compact}
                    testID={`sidebar-display-preset-${preset}`}
                    onPress={() => {
                      const target = SIDEBAR_DISPLAY_PRESETS?.[preset];
                      if (target) void patchDisplay(target);
                    }}
                  />
                ))}
              </View>
            </View>

            <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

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

              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: fieldsExpanded }}
                onPress={() => setFieldsExpanded((expanded) => !expanded)}
                style={[
                  styles.fieldsDrawerHeader,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
                testID="sidebar-display-fields-toggle"
              >
                <Text numberOfLines={1} style={[styles.fieldsDrawerTitle, { color: theme.colors.foreground }]}>
                  {t("sidebar.customFieldsTitle", {
                    enabled: enabledFieldCount,
                    total: SIDEBAR_CUSTOM_FIELD_KEYS.length,
                  })}
                </Text>
                <Text style={[styles.fieldsDrawerAction, { color: theme.colors.accent }]}>
                  {t(fieldsExpanded ? "sidebar.collapse" : "sidebar.expand")}
                </Text>
              </Pressable>

              {fieldsExpanded ? (
                <View testID="sidebar-display-fields-body">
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
                </View>
              ) : null}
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
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  topBarActions: { flexDirection: "row", alignItems: "center", gap: 4 },
  list: { paddingHorizontal: 6, paddingVertical: 5, gap: 5 },
  listCompact: { paddingHorizontal: 8, paddingVertical: 4, gap: 4 },
  inboxCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 9,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 5,
  },
  inboxHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    minHeight: 20,
  },
  inboxHeaderLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  inboxHeaderTitle: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "600",
  },
  inboxList: {
    gap: 5,
  },
  inboxRow: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 3,
  },
  inboxRowHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  inboxRowTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    fontWeight: "500",
    lineHeight: 16,
  },
  inboxKindBadge: {
    flexShrink: 0,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  inboxKindBadgeText: {
    fontSize: 10,
    fontWeight: "600",
    lineHeight: 13,
  },
  inboxRowSummary: {
    fontSize: 11.5,
    lineHeight: 15.5,
  },
  inboxRowEvidence: {
    fontSize: 11,
    lineHeight: 14.5,
    fontWeight: "500",
  },
  inboxRowRecommendation: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: "500",
  },
  inboxActionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingTop: 2,
  },
  inboxBtn: {
    minHeight: 24,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  inboxBtnCompact: {
    minHeight: 28,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  inboxBtnText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  inboxShowAllBtn: {
    alignSelf: "flex-start",
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  inboxShowAllText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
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
  wsRightSlot: { position: "relative", minWidth: 24, height: 24, alignItems: "flex-end", justifyContent: "center" },
  wsArchiveOverlay: { position: "absolute", right: 0, top: 0, bottom: 0, justifyContent: "center" },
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
  presetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  presetHeaderMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  presetBadge: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 1,
  },
  presetBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  fieldsDrawerHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  fieldsDrawerTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    fontWeight: "600",
  },
  fieldsDrawerAction: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 0,
  },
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
