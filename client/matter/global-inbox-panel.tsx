import {
  Component,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  useRpc,
  useTranslation,
  useWorkspace,
  useWorkspaces,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  boardAcceptDeliverableRpc,
  boardArchiveMatterRpc,
  boardRespondPermissionRpc,
  boardSendMessageRpc,
  type MatterActionFailure,
} from "../../shared/matter-contracts";
import { companionIcons } from "../icons";
import { isDarkTheme } from "../status/comet-border";
import type { SidebarDisplayPrefs } from "../status/display-prefs";
import { captionStyle, headingStyle, type Theme } from "../ui-kit";
import { formatMatterActionFailure } from "./generated-message";
import { compareGlobalInboxEntries, type GlobalInboxEntry } from "./global-inbox-store";
import { matterMessages } from "./messages";
import {
  respondPermissionViaBoardRpc,
  type BoardRespondPermissionInput,
  type BoardRespondPermissionOutput,
} from "./permission-rpc";

const COMPACT_HIT_SLOP = { top: 4, bottom: 4, left: 2, right: 2 } as const;
const RAW_WORKSPACE_ID_RE = /^wks_[a-zA-Z0-9_-]{4,}$/;

const inFlightActionLocks = new Set<string>();
const inFlightLockListeners = new Set<() => void>();
let inFlightLockRevision = 0;

function notifyInFlightLockListeners(): void {
  inFlightLockRevision += 1;
  for (const listener of [...inFlightLockListeners]) {
    listener();
  }
}

function setInFlightActionLock(lockKey: string, locked: boolean): void {
  const changed = locked
    ? !inFlightActionLocks.has(lockKey) && (inFlightActionLocks.add(lockKey), true)
    : inFlightActionLocks.delete(lockKey);
  if (changed) {
    notifyInFlightLockListeners();
  }
}

function resolveGlobalInboxDecisionTarget(item: GlobalInboxEntry["item"]): {
  readonly agentId: string;
  readonly routedToMain: boolean;
} | null {
  if (item.isPeerWorkerGroup) {
    const parentId = item.parentAgentId?.trim();
    if (!parentId) return null;
    return { agentId: parentId, routedToMain: true };
  }
  return { agentId: item.agentId, routedToMain: false };
}

export function resetGlobalInboxPanelLocksForTests(): void {
  inFlightActionLocks.clear();
  inFlightLockListeners.clear();
  inFlightLockRevision = 0;
}

export interface GlobalInboxTitleInput {
  readonly workspaceName?: string | null;
  readonly matterTitle?: string | null;
  readonly agentTitle?: string | null;
  readonly untitledFallback?: string;
}

export interface WorkspaceNameLookup {
  readonly byHostAndId: ReadonlyMap<string, string>;
  readonly byId: ReadonlyMap<string, string>;
}

export interface GlobalInboxPanelProps {
  readonly entries: readonly GlobalInboxEntry[];
  readonly titleMode: SidebarDisplayPrefs["titleMode"];
  readonly theme: Theme;
  readonly compact: boolean;
  readonly onOpenAgent: (targetAgentId: string, targetWorkspaceId?: string) => void;
}

export function sanitizeWorkspaceDisplayName(name: string | null | undefined): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) return "";
  if (RAW_WORKSPACE_ID_RE.test(trimmed)) return "";
  return trimmed;
}

export interface GlobalInboxTitleParts {
  readonly workspaceLabel: string;
  readonly subjectTitle: string;
}

export function resolveGlobalInboxTitleParts(input: GlobalInboxTitleInput): GlobalInboxTitleParts {
  const workspaceName = sanitizeWorkspaceDisplayName(input.workspaceName);
  const matterTitle = sanitizeWorkspaceDisplayName(input.matterTitle);
  const agentTitle = sanitizeWorkspaceDisplayName(input.agentTitle);
  const subjectTitle =
    matterTitle && agentTitle && matterTitle !== agentTitle
      ? `${matterTitle} · ${agentTitle}`
      : matterTitle || agentTitle;
  return {
    workspaceLabel: workspaceName,
    subjectTitle,
  };
}

export function resolveGlobalInboxTitle(input: GlobalInboxTitleInput): string {
  const { workspaceLabel: workspaceName, subjectTitle } = resolveGlobalInboxTitleParts(input);

  if (workspaceName && subjectTitle) {
    return `${workspaceName} · ${subjectTitle}`;
  }
  if (workspaceName) {
    return workspaceName;
  }
  if (subjectTitle) {
    return subjectTitle;
  }
  return input.untitledFallback?.trim() || "";
}

type InboxRespondPermissionRpc = (
  input: BoardRespondPermissionInput,
) => Promise<BoardRespondPermissionOutput>;
type InboxSendMessageRpc = (input: {
  workspaceId: string;
  agentId: string;
  message: string;
  matterId?: string;
  adoptRecommendation?: boolean;
}) => Promise<{ ok: boolean; deliveryMode: "queue" | "default"; error: string | null }>;
type InboxAcceptDeliverableRpc = (input: {
  workspaceId: string;
  agentId: string;
  matterId?: string;
  decision: "accepted" | "returned";
  completeMatter?: boolean;
  expectedResolutionToken?: string;
}) => Promise<{ issue?: "stale" | "actionFailed"; error?: string | null } & Record<string, unknown>>;
type InboxArchiveMatterRpc = (input: {
  workspaceId: string;
  agentId: string;
  matterId?: string;
}) => Promise<
  {
    issue?: MatterActionFailure["issue"] | string;
    title?: string;
    details?: string[] | string;
    error?: string | null;
  } & Record<string, unknown>
>;

interface GlobalInboxRpcBundle {
  readonly respondPermission: InboxRespondPermissionRpc | null;
  readonly sendMessage: InboxSendMessageRpc | null;
  readonly acceptDeliverable: InboxAcceptDeliverableRpc | null;
  readonly archiveMatter: InboxArchiveMatterRpc | null;
}

interface GlobalInboxRpcAvailability {
  readonly canAccept: boolean;
  readonly canArchive: boolean;
}

const EMPTY_INBOX_RPCS: GlobalInboxRpcBundle = {
  respondPermission: null,
  sendMessage: null,
  acceptDeliverable: null,
  archiveMatter: null,
};

const EMPTY_INBOX_RPC_AVAILABILITY: GlobalInboxRpcAvailability = {
  canAccept: false,
  canArchive: false,
};

const canBindInboxRpcs =
  typeof useRpc === "function" &&
  Boolean(boardRespondPermissionRpc) &&
  Boolean(boardSendMessageRpc) &&
  Boolean(boardAcceptDeliverableRpc) &&
  Boolean(boardArchiveMatterRpc);

interface OptionalInboxRpcBoundaryProps {
  readonly onError?: () => void;
  readonly children: ReactNode;
}

const OptionalInboxRpcErrorBoundary: ComponentType<OptionalInboxRpcBoundaryProps> | null =
  typeof Component === "function"
    ? class OptionalInboxRpcBoundaryImpl extends Component<
        OptionalInboxRpcBoundaryProps,
        { hasError: boolean }
      > {
        override state = { hasError: false };

        static getDerivedStateFromError(): { hasError: boolean } {
          return { hasError: true };
        }

        override componentDidCatch(): void {
          this.props.onError?.();
        }

        override render(): ReactNode {
          return this.state.hasError ? null : this.props.children;
        }
      }
    : null;

function GlobalInboxRpcConnector({
  targetRef,
  onAvailabilityChange,
}: {
  readonly targetRef: { current: GlobalInboxRpcBundle };
  readonly onAvailabilityChange: (next: GlobalInboxRpcAvailability) => void;
}) {
  const rawRespondPermission = useRpc(boardRespondPermissionRpc);
  const rawSendMessage = useRpc(boardSendMessageRpc);
  const rawAcceptDeliverable = useRpc(boardAcceptDeliverableRpc);
  const rawArchiveMatter = useRpc(boardArchiveMatterRpc);
  const bundle = useMemo<GlobalInboxRpcBundle>(
    () => ({
      respondPermission:
        typeof rawRespondPermission === "function"
          ? (rawRespondPermission as InboxRespondPermissionRpc)
          : null,
      sendMessage:
        typeof rawSendMessage === "function" ? (rawSendMessage as InboxSendMessageRpc) : null,
      acceptDeliverable:
        typeof rawAcceptDeliverable === "function"
          ? (rawAcceptDeliverable as InboxAcceptDeliverableRpc)
          : null,
      archiveMatter:
        typeof rawArchiveMatter === "function" ? (rawArchiveMatter as InboxArchiveMatterRpc) : null,
    }),
    [rawRespondPermission, rawSendMessage, rawAcceptDeliverable, rawArchiveMatter],
  );
  useLayoutEffect(() => {
    targetRef.current = bundle;
    onAvailabilityChange({
      canAccept: Boolean(bundle.acceptDeliverable),
      canArchive: Boolean(bundle.archiveMatter),
    });
    return () => {
      if (targetRef.current === bundle) {
        targetRef.current = EMPTY_INBOX_RPCS;
        onAvailabilityChange(EMPTY_INBOX_RPC_AVAILABILITY);
      }
    };
  }, [bundle, onAvailabilityChange, targetRef]);
  return null;
}

const useLegacyInboxRpcBundle: () => GlobalInboxRpcBundle =
  !OptionalInboxRpcErrorBoundary && canBindInboxRpcs
    ? function useDirectInboxRpcBundle() {
        const rawRespondPermission = useRpc(boardRespondPermissionRpc);
        const rawSendMessage = useRpc(boardSendMessageRpc);
        const rawAcceptDeliverable = useRpc(boardAcceptDeliverableRpc);
        const rawArchiveMatter = useRpc(boardArchiveMatterRpc);
        return useMemo<GlobalInboxRpcBundle>(
          () => ({
            respondPermission:
              typeof rawRespondPermission === "function"
                ? (rawRespondPermission as InboxRespondPermissionRpc)
                : null,
            sendMessage:
              typeof rawSendMessage === "function" ? (rawSendMessage as InboxSendMessageRpc) : null,
            acceptDeliverable:
              typeof rawAcceptDeliverable === "function"
                ? (rawAcceptDeliverable as InboxAcceptDeliverableRpc)
                : null,
            archiveMatter:
              typeof rawArchiveMatter === "function"
                ? (rawArchiveMatter as InboxArchiveMatterRpc)
                : null,
          }),
          [rawRespondPermission, rawSendMessage, rawAcceptDeliverable, rawArchiveMatter],
        );
      }
    : function useNoopInboxRpcBundle() {
        return EMPTY_INBOX_RPCS;
      };

function GlobalInboxRpcSlot({
  targetRef,
  onAvailabilityChange,
  onError,
}: {
  readonly targetRef: { current: GlobalInboxRpcBundle };
  readonly onAvailabilityChange: (next: GlobalInboxRpcAvailability) => void;
  readonly onError: () => void;
}) {
  if (!OptionalInboxRpcErrorBoundary || !canBindInboxRpcs) return null;
  return (
    <OptionalInboxRpcErrorBoundary onError={onError}>
      <GlobalInboxRpcConnector
        targetRef={targetRef}
        onAvailabilityChange={onAvailabilityChange}
      />
    </OptionalInboxRpcErrorBoundary>
  );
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

function selectWorkspaceLabel(
  workspace: { readonly title?: string | null; readonly name?: string | null } | null | undefined,
  titleMode: SidebarDisplayPrefs["titleMode"],
): string {
  if (!workspace) return "";
  const cleanTitle = sanitizeWorkspaceDisplayName(workspace.title);
  const cleanName = sanitizeWorkspaceDisplayName(workspace.name);
  return titleMode === "title" ? cleanTitle || cleanName : cleanName || cleanTitle;
}

function buildWorkspaceNameLookup(
  rawGroups: readonly unknown[],
  titleMode: SidebarDisplayPrefs["titleMode"],
): WorkspaceNameLookup {
  const byHostAndId = new Map<string, string>();
  const byId = new Map<string, string>();

  for (const entry of rawGroups) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.key === "string" && record.key.startsWith("[")) {
      try {
        const parsed = JSON.parse(record.key) as unknown;
        if (Array.isArray(parsed) && parsed.length >= 3) {
          const [hostId, workspaceId, rawLabel] = parsed;
          const clean = sanitizeWorkspaceDisplayName(typeof rawLabel === "string" ? rawLabel : "");
          if (typeof workspaceId === "string" && workspaceId && clean) {
            if (typeof hostId === "string" && hostId) {
              byHostAndId.set(JSON.stringify([hostId, workspaceId]), clean);
            }
            if (!byId.has(workspaceId)) {
              byId.set(workspaceId, clean);
            }
          }
          continue;
        }
      } catch {
        // Ignore non-JSON group keys.
      }
    }
    if (typeof record.id === "string" && record.id) {
      const clean = selectWorkspaceLabel(
        {
          title: typeof record.title === "string" ? record.title : null,
          name: typeof record.name === "string" ? record.name : null,
        },
        titleMode,
      );
      if (clean) {
        if (typeof record.hostId === "string" && record.hostId) {
          byHostAndId.set(JSON.stringify([record.hostId, record.id]), clean);
        }
        if (!byId.has(record.id)) {
          byId.set(record.id, clean);
        }
      }
    }
  }

  return { byHostAndId, byId };
}

const GlobalInboxRow = memo(function GlobalInboxRow({
  entry,
  titleMode,
  workspaceLookup,
  theme,
  compact,
  pending,
  canAccept,
  canArchive,
  onOpenAgent,
  onRespondPermission,
  onAdoptRecommendation,
  onAcceptDeliverable,
  onArchiveMatter,
}: {
  entry: GlobalInboxEntry;
  titleMode: SidebarDisplayPrefs["titleMode"];
  workspaceLookup: WorkspaceNameLookup;
  theme: Theme;
  compact: boolean;
  pending: boolean;
  canAccept: boolean;
  canArchive: boolean;
  onOpenAgent: (entry: GlobalInboxEntry) => void;
  onRespondPermission: (entry: GlobalInboxEntry, behavior: "allow" | "deny") => void;
  onAdoptRecommendation: (entry: GlobalInboxEntry, recommendation: string) => void;
  onAcceptDeliverable: (entry: GlobalInboxEntry) => void;
  onArchiveMatter: (entry: GlobalInboxEntry) => void;
}) {
  const { t } = useTranslation(matterMessages);
  const { item, hostId } = entry;
  const targetWorkspaceId = item.targetWorkspaceId || item.workspaceId;

  const primaryWsRef = useMemo<WorkspaceRef>(
    () => ({
      kind: "workspace",
      hostId,
      id: item.workspaceId,
      key: JSON.stringify([hostId, item.workspaceId]),
    }),
    [hostId, item.workspaceId],
  );
  const targetWsRef = useMemo<WorkspaceRef>(
    () => ({
      kind: "workspace",
      hostId,
      id: targetWorkspaceId,
      key: JSON.stringify([hostId, targetWorkspaceId]),
    }),
    [hostId, targetWorkspaceId],
  );

  const fallbackPrimaryName =
    typeof useWorkspace === "function"
      ? useWorkspace(primaryWsRef, (workspace) => selectWorkspaceLabel(workspace, titleMode))
      : null;
  const fallbackTargetName =
    typeof useWorkspace === "function"
      ? useWorkspace(targetWsRef, (workspace) => selectWorkspaceLabel(workspace, titleMode))
      : null;

  const resolvedWorkspaceName =
    workspaceLookup.byHostAndId.get(JSON.stringify([hostId, item.workspaceId])) ||
    (targetWorkspaceId
      ? workspaceLookup.byHostAndId.get(JSON.stringify([hostId, targetWorkspaceId]))
      : undefined) ||
    workspaceLookup.byId.get(item.workspaceId) ||
    (targetWorkspaceId ? workspaceLookup.byId.get(targetWorkspaceId) : undefined) ||
    sanitizeWorkspaceDisplayName(fallbackPrimaryName) ||
    sanitizeWorkspaceDisplayName(fallbackTargetName) ||
    "";

  const { workspaceLabel, subjectTitle } = resolveGlobalInboxTitleParts({
    workspaceName: resolvedWorkspaceName,
    matterTitle: item.matterTitle,
    agentTitle: item.agentTitle,
    untitledFallback: t("globalInboxUntitled"),
  });
  const hasSeparateEyebrow = Boolean(workspaceLabel && subjectTitle);
  const primaryHeadline = subjectTitle || workspaceLabel || t("globalInboxUntitled");

  const recommendation = item.recommendation?.trim() || "";
  const decisionTarget =
    item.kind === "decision" ? resolveGlobalInboxDecisionTarget(item) : null;
  const canAdoptDecision = Boolean(recommendation && decisionTarget !== null);
  const summaryText =
    item.kind === "approval"
      ? item.permissionLabel && item.summary && !item.summary.includes(item.permissionLabel)
        ? `${item.permissionLabel}: ${item.summary}`
        : item.summary || item.permissionLabel || t("globalInboxApprovalFallback")
      : item.kind === "error"
        ? item.summary || item.detail || t("globalInboxErrorFallback")
        : item.kind === "review"
          ? item.summary || item.detail || t("globalInboxReviewFallback")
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
      ? t("globalInboxKindError")
      : item.kind === "review"
        ? t("globalInboxKindReview")
        : item.kind === "decision"
          ? t("globalInboxKindDecision")
          : t("globalInboxKindApproval");
  const kindBadgeBg = withAlpha(kindColor, dark ? 0.16 : 0.1, theme.colors.surface1);
  const kindBadgeBorder = withAlpha(kindColor, dark ? 0.34 : 0.24, theme.colors.border);
  const rowBorderColor =
    item.kind === "review"
      ? withAlpha(theme.colors.statusSuccess, dark ? 0.34 : 0.26, theme.colors.border)
      : item.kind === "error"
        ? withAlpha(theme.colors.statusDanger, dark ? 0.32 : 0.24, theme.colors.border)
        : item.kind === "approval"
          ? withAlpha(theme.colors.statusWarning, dark ? 0.34 : 0.26, theme.colors.border)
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
  const adoptBorder = withAlpha(
    theme.colors.accent,
    dark ? 0.44 : 0.32,
    theme.colors.accent,
  );
  const actionsDividerColor = withAlpha(
    theme.colors.border,
    dark ? 0.72 : 0.65,
    theme.colors.border,
  );

  const evidenceParts: string[] = [];
  if (item.kind === "review") {
    if (item.verificationStatus === "passed") {
      evidenceParts.push(t("globalInboxVerifiedPassed"));
    } else if (item.verificationStatus === "failed") {
      evidenceParts.push(t("globalInboxVerifiedFailed"));
    } else if (item.verificationStatus === "unverified") {
      evidenceParts.push(t("globalInboxVerifiedUnverified"));
    }
    if (
      typeof item.changedFileCount === "number" &&
      Number.isFinite(item.changedFileCount) &&
      item.changedFileCount > 0
    ) {
      evidenceParts.push(t("globalInboxChangedFiles", { count: item.changedFileCount }));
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
    <View
      style={[
        styles.row,
        {
          borderColor: rowBorderColor,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        onPress={() => onOpenAgent(entry)}
        style={({ pressed }) => [
          styles.rowBody,
          { opacity: pressed ? 0.85 : 1 },
        ]}
        testID={`global-inbox-item-${item.itemId}`}
      >
        <View style={styles.rowHeader}>
          <View style={styles.rowHeaderLead}>
            <Icon icon={kindIcon} size={11} color={kindColor} />
            {hasSeparateEyebrow ? (
              <Text
                numberOfLines={1}
                style={[styles.rowWorkspace, { color: theme.colors.foregroundMuted }]}
                testID={`global-inbox-workspace-${item.itemId}`}
              >
                {workspaceLabel}
              </Text>
            ) : (
              <Text
                numberOfLines={2}
                style={[styles.rowTitleInline, { color: theme.colors.foreground }]}
                testID={`global-inbox-title-${item.itemId}`}
              >
                {primaryHeadline}
              </Text>
            )}
          </View>
          <View
            style={[
              styles.kindBadge,
              {
                backgroundColor: kindBadgeBg,
                borderColor: kindBadgeBorder,
              },
            ]}
            testID={`global-inbox-kind-${item.itemId}`}
          >
            <Text numberOfLines={1} style={[styles.kindBadgeText, { color: kindColor }]}>
              {kindLabel}
            </Text>
          </View>
        </View>

        {hasSeparateEyebrow ? (
          <Text
            numberOfLines={2}
            style={[styles.rowTitle, { color: theme.colors.foreground }]}
            testID={`global-inbox-title-${item.itemId}`}
          >
            {subjectTitle}
          </Text>
        ) : null}

        {summaryText ? (
          <Text numberOfLines={2} style={[styles.rowSummary, { color: theme.colors.foregroundMuted }]}>
            {summaryText}
          </Text>
        ) : null}

        {item.kind === "review" && evidenceLine ? (
          <Text
            numberOfLines={1}
            style={[styles.rowEvidence, { color: evidenceColor }]}
            testID={`global-inbox-evidence-${item.itemId}`}
          >
            {evidenceLine}
          </Text>
        ) : null}

        {item.kind === "decision" && recommendation ? (
          <Text numberOfLines={2} style={[styles.rowRecommendation, { color: theme.colors.accent }]}>
            {t("globalInboxRecommendationPrefix", { recommendation })}
          </Text>
        ) : null}
      </Pressable>

      <View style={[styles.actionsRow, { borderTopColor: actionsDividerColor }]}>
        {item.kind === "approval" ? (
          item.permissionId ? (
            <>
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={COMPACT_HIT_SLOP}
                onPress={(event) => {
                  event?.stopPropagation?.();
                  onRespondPermission(entry, "allow");
                }}
                style={({ pressed }) => [
                  compact ? styles.btnCompact : styles.btn,
                  {
                    borderColor: theme.colors.statusSuccess,
                    backgroundColor: allowBg,
                    opacity: pending || pressed ? 0.65 : 1,
                  },
                ]}
                testID={`global-inbox-allow-${item.itemId}`}
              >
                <Text numberOfLines={1} style={[styles.btnText, { color: theme.colors.statusSuccess }]}>
                  {t("globalInboxAllow")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={COMPACT_HIT_SLOP}
                onPress={(event) => {
                  event?.stopPropagation?.();
                  onRespondPermission(entry, "deny");
                }}
                style={({ pressed }) => [
                  compact ? styles.btnCompact : styles.btn,
                  {
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: denyBg,
                    opacity: pending || pressed ? 0.65 : 1,
                  },
                ]}
                testID={`global-inbox-deny-${item.itemId}`}
              >
                <Text numberOfLines={1} style={[styles.btnText, { color: theme.colors.statusDanger }]}>
                  {t("globalInboxDeny")}
                </Text>
              </Pressable>
            </>
          ) : (
            <Pressable
              accessibilityRole="button"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={(event) => {
                event?.stopPropagation?.();
                onOpenAgent(entry);
              }}
              style={({ pressed }) => [
                compact ? styles.btnCompact : styles.btn,
                {
                  borderColor: adoptBorder,
                  backgroundColor: adoptBg,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
              testID={`global-inbox-open-${item.itemId}`}
            >
              <Text numberOfLines={1} style={[styles.btnText, { color: theme.colors.accent }]}>
                {t("globalInboxOpen")}
              </Text>
            </Pressable>
          )
        ) : item.kind === "decision" ? (
          <>
            {canAdoptDecision ? (
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={COMPACT_HIT_SLOP}
                onPress={(event) => {
                  event?.stopPropagation?.();
                  onAdoptRecommendation(entry, recommendation);
                }}
                style={({ pressed }) => [
                  compact ? styles.btnCompact : styles.btn,
                  {
                    borderColor: adoptBorder,
                    backgroundColor: adoptBg,
                    opacity: pending || pressed ? 0.65 : 1,
                  },
                ]}
                testID={`global-inbox-adopt-${item.itemId}`}
              >
                <Text numberOfLines={1} style={[styles.btnText, { color: theme.colors.accent }]}>
                  {t(decisionTarget?.routedToMain ? "adoptRecommendationToMain" : "globalInboxAdopt")}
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
                compact ? styles.btnCompact : styles.btn,
                {
                  borderColor: canAdoptDecision ? "transparent" : adoptBorder,
                  backgroundColor: canAdoptDecision ? "transparent" : adoptBg,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
              testID={`global-inbox-open-${item.itemId}`}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.btnText,
                  canAdoptDecision
                    ? { color: theme.colors.foregroundMuted, fontWeight: "500" }
                    : { color: theme.colors.accent },
                ]}
              >
                {t("globalInboxOpen")}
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
                  compact ? styles.btnCompact : styles.btn,
                  {
                    borderColor: theme.colors.statusSuccess,
                    backgroundColor: allowBg,
                    opacity: pending || pressed ? 0.65 : 1,
                  },
                ]}
                testID={`global-inbox-accept-${item.itemId}`}
              >
                <Text numberOfLines={1} style={[styles.btnText, { color: theme.colors.statusSuccess }]}>
                  {t("globalInboxAccept")}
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
                compact ? styles.btnCompact : styles.btn,
                {
                  borderColor: !item.isPeerWorkerGroup && canAccept ? theme.colors.border : adoptBorder,
                  backgroundColor: !item.isPeerWorkerGroup && canAccept ? theme.colors.surface0 : adoptBg,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
              testID={`global-inbox-inspect-${item.itemId}`}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.btnText,
                  { color: !item.isPeerWorkerGroup && canAccept ? theme.colors.foreground : theme.colors.accent },
                ]}
              >
                {t("globalInboxInspect")}
              </Text>
            </Pressable>
            {canArchive ? (
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={COMPACT_HIT_SLOP}
                onPress={(event) => {
                  event?.stopPropagation?.();
                  onArchiveMatter(entry);
                }}
                style={({ pressed }) => [
                  compact ? styles.btnCompact : styles.btn,
                  !compact && styles.btnTrailingGhost,
                  {
                    borderColor: "transparent",
                    backgroundColor: "transparent",
                    opacity: pending || pressed ? 0.65 : 1,
                  },
                ]}
                testID={`global-inbox-archive-${item.itemId}`}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.btnText, { color: theme.colors.foregroundMuted, fontWeight: "500" }]}
                >
                  {t("globalInboxArchive")}
                </Text>
              </Pressable>
            ) : null}
          </>
        ) : (
          <Pressable
            accessibilityRole="button"
            hitSlop={COMPACT_HIT_SLOP}
            onPress={(event) => {
              event?.stopPropagation?.();
              onOpenAgent(entry);
            }}
            style={({ pressed }) => [
              compact ? styles.btnCompact : styles.btn,
              {
                borderColor: adoptBorder,
                backgroundColor: adoptBg,
                opacity: pressed ? 0.72 : 1,
              },
            ]}
            testID={`global-inbox-inspect-${item.itemId}`}
          >
            <Text numberOfLines={1} style={[styles.btnText, { color: theme.colors.accent }]}>
              {t("globalInboxInspect")}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
});

interface GlobalInboxPanelBodyProps extends GlobalInboxPanelProps {
  readonly rpcRef: { readonly current: GlobalInboxRpcBundle };
  readonly canAccept: boolean;
  readonly canArchive: boolean;
}

const GlobalInboxPanelBody = memo(function GlobalInboxPanelBody({
  entries,
  titleMode,
  theme,
  compact,
  onOpenAgent,
  rpcRef,
  canAccept,
  canArchive,
}: GlobalInboxPanelBodyProps) {
  const { t } = useTranslation(matterMessages);
  const toast = useToast();

  const workspaceGroups =
    typeof useWorkspaces === "function"
      ? useWorkspaces({
          groupBy: (workspace) =>
            JSON.stringify([
              workspace.hostId,
              workspace.id,
              selectWorkspaceLabel(workspace, titleMode),
            ]),
        })
      : [];
  const workspaceLookup = useMemo(
    () => buildWorkspaceNameLookup(Array.isArray(workspaceGroups) ? workspaceGroups : [], titleMode),
    [titleMode, workspaceGroups],
  );

  const sortedEntries = useMemo(() => {
    if (entries.length <= 1) return entries;
    return [...entries].sort(compareGlobalInboxEntries);
  }, [entries]);

  const [, setLockVersion] = useState(0);
  const mountedRef = useRef(true);
  const renderedLockRevisionRef = useRef(inFlightLockRevision);
  renderedLockRevisionRef.current = inFlightLockRevision;

  useEffect(() => {
    mountedRef.current = true;
    const notify = () => {
      if (mountedRef.current) {
        setLockVersion((version) => version + 1);
      }
    };
    inFlightLockListeners.add(notify);
    if (inFlightLockRevision !== renderedLockRevisionRef.current) {
      notify();
    }
    return () => {
      mountedRef.current = false;
      inFlightLockListeners.delete(notify);
    };
  }, []);

  const handleOpenEntry = useCallback(
    (entry: GlobalInboxEntry) => {
      const targetAgentId =
        entry.item.kind === "decision" &&
        entry.item.isPeerWorkerGroup &&
        entry.item.parentAgentId?.trim()
          ? entry.item.parentAgentId.trim()
          : entry.item.agentId;
      onOpenAgent(targetAgentId, entry.item.targetWorkspaceId || entry.item.workspaceId);
    },
    [onOpenAgent],
  );

  const handleRespondPermission = useCallback(
    async (entry: GlobalInboxEntry, behavior: "allow" | "deny") => {
      const requestId = entry.item.permissionId;
      if (!requestId) return;
      const lockKey = `${entry.hostId}:${entry.item.itemId}`;
      if (inFlightActionLocks.has(lockKey)) return;
      const respondPermissionRpc = rpcRef.current.respondPermission;
      if (!respondPermissionRpc) {
        if (mountedRef.current) {
          toast.error(t("globalInboxPermissionFailed"));
        }
        return;
      }
      setInFlightActionLock(lockKey, true);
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
                () => ({
                  ok: false as const,
                  issue: "actionFailed" as const,
                  error: null,
                  usedFallback: false,
                }),
              );
        if (!mountedRef.current) return;
        if (outcome.ok) {
          toast.show(
            t(behavior === "allow" ? "globalInboxPermissionAllowed" : "globalInboxPermissionDenied"),
            { variant: "success" },
          );
        } else if (outcome.issue === "stale") {
          toast.show(t("globalInboxPermissionStale"), { variant: "info" });
        } else {
          toast.error(outcome.error || t("globalInboxPermissionFailed"));
        }
      } catch {
        if (mountedRef.current) {
          toast.error(t("globalInboxPermissionFailed"));
        }
      } finally {
        setInFlightActionLock(lockKey, false);
      }
    },
    [rpcRef, t, toast],
  );

  const handleAdoptRecommendation = useCallback(
    async (entry: GlobalInboxEntry, recommendation: string) => {
      const clean = recommendation.trim();
      if (!clean) return;
      const target = resolveGlobalInboxDecisionTarget(entry.item);
      if (!target) return;
      const lockKey = `${entry.hostId}:${entry.item.itemId}`;
      if (inFlightActionLocks.has(lockKey)) return;
      const sendMessageRpc = rpcRef.current.sendMessage;
      if (!sendMessageRpc) {
        if (mountedRef.current) {
          toast.error(t("globalInboxAdoptFailed"));
        }
        return;
      }
      const message = target.routedToMain
        ? t("adoptRecommendationWithMatterMessage", {
            matterRef: entry.item.matterId || entry.item.matterTitle,
            recommendation: clean,
          })
        : t("globalInboxAdoptMessage", { recommendation: clean });
      setInFlightActionLock(lockKey, true);
      try {
        const res = await sendMessageRpc({
          workspaceId: entry.item.targetWorkspaceId || entry.item.workspaceId,
          agentId: target.agentId,
          message,
          ...(entry.item.matterId ? { matterId: entry.item.matterId } : {}),
          adoptRecommendation: true,
        });
        if (!mountedRef.current) return;
        if (res?.ok) {
          toast.show(
            t(target.routedToMain ? "adoptedRecommendationToMain" : "globalInboxAdopted"),
            { variant: "success" },
          );
        } else {
          toast.error(res?.error || t("globalInboxAdoptFailed"));
        }
      } catch {
        if (mountedRef.current) {
          toast.error(t("globalInboxAdoptFailed"));
        }
      } finally {
        setInFlightActionLock(lockKey, false);
      }
    },
    [rpcRef, t, toast],
  );

  const handleAcceptDeliverable = useCallback(
    async (entry: GlobalInboxEntry) => {
      if (entry.item.isPeerWorkerGroup) return;
      const lockKey = `${entry.hostId}:${entry.item.itemId}`;
      if (inFlightActionLocks.has(lockKey)) return;
      const acceptDeliverableRpc = rpcRef.current.acceptDeliverable;
      if (!acceptDeliverableRpc) {
        if (mountedRef.current) {
          toast.error(t("globalInboxAcceptFailed"));
        }
        return;
      }
      setInFlightActionLock(lockKey, true);
      try {
        const res = await acceptDeliverableRpc({
          workspaceId: entry.item.workspaceId,
          agentId: entry.item.agentId,
          ...(entry.item.matterId ? { matterId: entry.item.matterId } : {}),
          decision: "accepted",
          completeMatter: true,
          ...(entry.item.resolutionToken
            ? { expectedResolutionToken: entry.item.resolutionToken }
            : {}),
        });
        if (!mountedRef.current) return;
        if (res && typeof res === "object" && "issue" in res && res.issue === "stale") {
          toast.show(t("globalInboxAcceptStale"), { variant: "info" });
        } else if (res && typeof res === "object" && "issue" in res && res.issue) {
          toast.error(
            (typeof res.error === "string" && res.error) || t("globalInboxAcceptFailed"),
          );
        } else if (res && typeof res === "object") {
          toast.show(t("globalInboxAccepted"), { variant: "success" });
        } else {
          toast.error(t("globalInboxAcceptFailed"));
        }
      } catch {
        if (mountedRef.current) {
          toast.error(t("globalInboxAcceptFailed"));
        }
      } finally {
        setInFlightActionLock(lockKey, false);
      }
    },
    [rpcRef, t, toast],
  );

  const handleArchiveMatter = useCallback(
    async (entry: GlobalInboxEntry) => {
      const lockKey = `${entry.hostId}:${entry.item.itemId}`;
      if (inFlightActionLocks.has(lockKey)) return;
      const archiveMatterRpc = rpcRef.current.archiveMatter;
      if (!archiveMatterRpc) {
        if (mountedRef.current) {
          toast.error(t("globalInboxArchiveFailed"));
        }
        return;
      }
      setInFlightActionLock(lockKey, true);
      try {
        const res = await archiveMatterRpc({
          workspaceId: entry.item.workspaceId || entry.item.targetWorkspaceId,
          agentId: entry.item.agentId,
          ...(entry.item.matterId ? { matterId: entry.item.matterId } : {}),
        });
        if (!mountedRef.current) return;
        if (res && typeof res === "object" && "issue" in res && res.issue) {
          const rawError = typeof res.error === "string" ? res.error.trim() : "";
          const normalizedDetails = Array.isArray(res.details)
            ? res.details.filter(
                (detail): detail is string => typeof detail === "string" && detail.trim().length > 0,
              )
            : typeof res.details === "string" && res.details.trim().length > 0
              ? [res.details.trim()]
              : undefined;
          const hasStructuredFailure =
            res.issue === "sessionMissing" ||
            res.issue === "pendingApproval" ||
            res.issue === "stillRunning" ||
            res.issue === "restoreNotConfirmed" ||
            Boolean(typeof res.title === "string" && res.title.trim()) ||
            Boolean(normalizedDetails && normalizedDetails.length > 0);
          const normalizedFailure: MatterActionFailure = {
            issue: res.issue as MatterActionFailure["issue"],
            ...(typeof res.title === "string" && res.title.trim() ? { title: res.title } : {}),
            ...(normalizedDetails && normalizedDetails.length > 0
              ? { details: normalizedDetails }
              : {}),
          };
          const formatted =
            hasStructuredFailure && typeof formatMatterActionFailure === "function"
              ? formatMatterActionFailure(normalizedFailure, "archive", t)
              : rawError ||
                (typeof formatMatterActionFailure === "function"
                  ? formatMatterActionFailure(normalizedFailure, "archive", t)
                  : "");
          toast.error(formatted || t("globalInboxArchiveFailed"));
        } else if (res && typeof res === "object") {
          toast.show(t("globalInboxArchived"), { variant: "info" });
        } else {
          toast.error(t("globalInboxArchiveFailed"));
        }
      } catch {
        if (mountedRef.current) {
          toast.error(t("globalInboxArchiveFailed"));
        }
      } finally {
        setInFlightActionLock(lockKey, false);
      }
    },
    [rpcRef, t, toast],
  );

  if (sortedEntries.length === 0) {
    return (
      <View style={styles.emptyWrap} testID="matter-board-global-inbox">
        <View
          style={[
            styles.emptyCard,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
          testID="matter-board-global-inbox-empty"
        >
          <Icon icon={companionIcons.checkCircle} size={20} color={theme.colors.statusSuccess} />
          <Text style={[headingStyle(theme), { fontSize: 13 }]}>{t("globalInboxEmptyTitle")}</Text>
          <Text style={[captionStyle(theme), { textAlign: "center", lineHeight: 18 }]}>
            {t("globalInboxEmptyHint")}
          </Text>
        </View>
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.grow}
      contentContainerStyle={styles.listContent}
      keyboardShouldPersistTaps="handled"
      testID="matter-board-global-inbox"
    >
      {sortedEntries.map((entry) => {
        const lockKey = `${entry.hostId}:${entry.item.itemId}`;
        return (
          <GlobalInboxRow
            key={lockKey}
            entry={entry}
            titleMode={titleMode}
            workspaceLookup={workspaceLookup}
            theme={theme}
            compact={compact}
            pending={inFlightActionLocks.has(lockKey)}
            canAccept={canAccept}
            canArchive={canArchive}
            onOpenAgent={handleOpenEntry}
            onRespondPermission={handleRespondPermission}
            onAdoptRecommendation={handleAdoptRecommendation}
            onAcceptDeliverable={handleAcceptDeliverable}
            onArchiveMatter={handleArchiveMatter}
          />
        );
      })}
    </ScrollView>
  );
});

export const GlobalInboxPanel = memo(function GlobalInboxPanel(props: GlobalInboxPanelProps) {
  const rpcRef = useRef<GlobalInboxRpcBundle>(EMPTY_INBOX_RPCS);
  const legacyRpcs = useLegacyInboxRpcBundle();
  const [slotAvailability, setSlotAvailability] = useState<GlobalInboxRpcAvailability>(
    EMPTY_INBOX_RPC_AVAILABILITY,
  );
  const handleAvailabilityChange = useCallback((next: GlobalInboxRpcAvailability) => {
    setSlotAvailability((prev) =>
      prev.canAccept === next.canAccept && prev.canArchive === next.canArchive ? prev : next,
    );
  }, []);
  const handleSlotError = useCallback(() => {
    rpcRef.current = EMPTY_INBOX_RPCS;
    handleAvailabilityChange(EMPTY_INBOX_RPC_AVAILABILITY);
  }, [handleAvailabilityChange]);

  if (!OptionalInboxRpcErrorBoundary) {
    rpcRef.current = legacyRpcs;
  }

  const canAccept = OptionalInboxRpcErrorBoundary
    ? slotAvailability.canAccept
    : Boolean(legacyRpcs.acceptDeliverable);
  const canArchive = OptionalInboxRpcErrorBoundary
    ? slotAvailability.canArchive
    : Boolean(legacyRpcs.archiveMatter);

  return (
    <>
      {OptionalInboxRpcErrorBoundary ? (
        <GlobalInboxRpcSlot
          targetRef={rpcRef}
          onAvailabilityChange={handleAvailabilityChange}
          onError={handleSlotError}
        />
      ) : null}
      <GlobalInboxPanelBody
        {...props}
        rpcRef={rpcRef}
        canAccept={canAccept}
        canArchive={canArchive}
      />
    </>
  );
});

const styles = StyleSheet.create({
  grow: { flex: 1, minHeight: 0 },
  listContent: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 6,
  },
  emptyWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
    paddingVertical: 20,
  },
  emptyCard: {
    width: "100%",
    maxWidth: 280,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 16,
    alignItems: "center",
    gap: 6,
  },
  row: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 7,
    gap: 4,
  },
  rowBody: {
    gap: 4,
  },
  rowHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  rowHeaderLead: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  rowWorkspace: {
    flex: 1,
    minWidth: 0,
    fontSize: 10.5,
    fontWeight: "500",
    lineHeight: 14,
  },
  rowTitle: {
    fontSize: 12.5,
    fontWeight: "600",
    lineHeight: 17,
  },
  rowTitleInline: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    fontWeight: "600",
    lineHeight: 17,
  },
  kindBadge: {
    flexShrink: 0,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  kindBadgeText: {
    fontSize: 10,
    fontWeight: "600",
    lineHeight: 13,
  },
  rowSummary: {
    fontSize: 11.5,
    lineHeight: 15.5,
  },
  rowEvidence: {
    fontSize: 11,
    lineHeight: 14.5,
    fontWeight: "500",
  },
  rowRecommendation: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: "500",
  },
  actionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    marginTop: 2,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  btn: {
    minHeight: 24,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  btnCompact: {
    minHeight: 28,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  btnTrailingGhost: {
    marginLeft: "auto",
  },
  btnText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
});
