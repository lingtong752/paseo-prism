import {
  Component,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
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
  deriveMatterExecutionState,
  deriveMatterAttentionKind,
  executionStateToAgentTone,
} from "../../shared/matter-state";
import {
  mergeTimedDeliverableEvidence,
  type TimedDeliverableEvidenceInput,
} from "../../shared/matter-domain";
import {
  boardAcceptDeliverableRpc,
  boardArchiveMatterRpc,
  boardClearAttentionRpc,
  boardCompleteMatterRpc,
  boardInspectDiffRpc,
  boardResolveFileRpc,
  boardRespondPermissionRpc,
  boardSendMessageRpc,
  boardGetRpc, boardSetSortOrderRpc, boardSetSortModeRpc,
  boardSetWorkspacePrefsRpc,
  boardStopMatterRpc,
  boardUnarchiveMatterRpc,
  type DeliverableEvidence,
  type MatterCard, type MatterAttentionItem,
  type MatterSortMode,
  type VerificationStatus,
} from "../../shared/matter-contracts";
import type { MatterGeneratedMessage } from "../../shared/matter-contracts";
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
import { GlobalInboxPanel } from "./global-inbox-panel";
import {
  GlobalInboxDriver,
  recordSurfaceHostId,
  useMultiHostGlobalInbox,
  type GlobalInboxEntry,
} from "./global-inbox-store";
import { matterMessages, type MatterTranslate } from "./messages";
import {
  cardNeedsCometOrTint,
  formatMatterActivitySummary,
  formatMatterDomainMeta,
  isPeerWorkerAggregateCard,
  mapMatterCardToLiveStatus,
  matterStatusLabel,
  partitionBoardMattersV21,
  sanitizeMatterSummary,
} from "./model";
import {
  openMatterAgentInMainPane,
  openSmartWorkspaceDiffInMainPane,
  openSmartWorkspaceFileInMainPane,
  openWorkspaceDiffInMainPane,
  openWorkspaceFileInMainPane,
  type InspectWorkspaceDiffFn,
  type ResolveWorkspaceFileFn,
} from "./open-agent";
import {
  respondPermissionViaBoardRpc,
  type BoardRespondPermissionInput,
  type BoardRespondPermissionOutput,
  type BoardRespondPermissionRpcFn,
  type PermissionRespondOutcome,
} from "./permission-rpc";
import { useSharedSecondClock } from "./shared-clock";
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
  const { label, accessibilityLabel, disabled, expanded, onPress, color, touchCompact, testID } = props;
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label}
    hitSlop={touchCompact ? 7 : 4} testID={testID}
    accessibilityState={{ disabled, expanded }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [touchCompact ? styles.touchActionCompact : styles.touchAction, { opacity: pressed || disabled ? 0.55 : 1 }]}>
    <Text style={[styles.detail, { color }]}>{label}</Text>
  </Pressable>;
}

const isPermission = (item: MatterAttentionItem) =>
  item.source === "permission" || item.source === "subagent_permission";
const running = (status: string) => status === "running" || status === "initializing";

const canBindBoardRespondPermissionRpc =
  typeof useRpc === "function" && Boolean(boardRespondPermissionRpc);
const canBindBoardInspectDiffRpc =
  typeof useRpc === "function" &&
  typeof useLayoutEffect === "function" &&
  Boolean(boardInspectDiffRpc);
const canBindBoardResolveFileRpc =
  typeof useRpc === "function" &&
  typeof useLayoutEffect === "function" &&
  Boolean(boardResolveFileRpc);

const OptionalBoardRpcErrorBoundary: ComponentType<{
  readonly onError?: () => void;
  readonly children: ReactNode;
}> | null =
  typeof Component === "function"
    ? class OptionalBoardRpcBoundaryImpl extends Component<
        { readonly onError?: () => void; readonly children: ReactNode },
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

function BoardRespondPermissionRpcConnector({
  targetRef,
}: {
  readonly targetRef: { current: BoardRespondPermissionRpcFn | null };
}) {
  const invoker = useRpc(boardRespondPermissionRpc);
  const fn =
    typeof invoker === "function" ? (invoker as BoardRespondPermissionRpcFn) : null;
  useLayoutEffect(() => {
    targetRef.current = fn;
    return () => {
      if (targetRef.current === fn) targetRef.current = null;
    };
  }, [fn, targetRef]);
  return null;
}

const useLegacyBoardRespondPermissionRpc: () => BoardRespondPermissionRpcFn | null =
  !OptionalBoardRpcErrorBoundary && canBindBoardRespondPermissionRpc
    ? function useDirectBoardRespondPermissionRpc() {
        const invoker = useRpc(boardRespondPermissionRpc);
        return typeof invoker === "function" ? (invoker as BoardRespondPermissionRpcFn) : null;
      }
    : function useNoopBoardRespondPermissionRpc() {
        return null;
      };

function BoardRespondPermissionRpcSlot({
  targetRef,
}: {
  readonly targetRef: { current: BoardRespondPermissionRpcFn | null };
}) {
  if (!OptionalBoardRpcErrorBoundary || !canBindBoardRespondPermissionRpc) return null;
  return (
    <OptionalBoardRpcErrorBoundary onError={() => { targetRef.current = null; }}>
      <BoardRespondPermissionRpcConnector targetRef={targetRef} />
    </OptionalBoardRpcErrorBoundary>
  );
}

function BoardInspectDiffRpcConnector({
  targetRef,
}: {
  readonly targetRef: { current: InspectWorkspaceDiffFn | null };
}) {
  const invoker = useRpc(boardInspectDiffRpc);
  const fn = typeof invoker === "function" ? (invoker as InspectWorkspaceDiffFn) : null;
  useLayoutEffect(() => {
    targetRef.current = fn;
    return () => {
      if (targetRef.current === fn) targetRef.current = null;
    };
  }, [fn, targetRef]);
  return null;
}

const useLegacyBoardInspectDiffRpc: () => InspectWorkspaceDiffFn | null =
  !OptionalBoardRpcErrorBoundary && canBindBoardInspectDiffRpc
    ? function useDirectBoardInspectDiffRpc() {
        const invoker = useRpc(boardInspectDiffRpc);
        return typeof invoker === "function" ? (invoker as InspectWorkspaceDiffFn) : null;
      }
    : function useNoopBoardInspectDiffRpc() {
        return null;
      };

function BoardInspectDiffRpcSlot({
  targetRef,
}: {
  readonly targetRef: { current: InspectWorkspaceDiffFn | null };
}) {
  if (!OptionalBoardRpcErrorBoundary || !canBindBoardInspectDiffRpc) return null;
  return (
    <OptionalBoardRpcErrorBoundary onError={() => { targetRef.current = null; }}>
      <BoardInspectDiffRpcConnector targetRef={targetRef} />
    </OptionalBoardRpcErrorBoundary>
  );
}

function BoardResolveFileRpcConnector({
  targetRef,
}: {
  readonly targetRef: { current: ResolveWorkspaceFileFn | null };
}) {
  const invoker = useRpc(boardResolveFileRpc);
  const fn = typeof invoker === "function" ? (invoker as ResolveWorkspaceFileFn) : null;
  useLayoutEffect(() => {
    targetRef.current = fn;
    return () => {
      if (targetRef.current === fn) targetRef.current = null;
    };
  }, [fn, targetRef]);
  return null;
}

const useLegacyBoardResolveFileRpc: () => ResolveWorkspaceFileFn | null =
  !OptionalBoardRpcErrorBoundary && canBindBoardResolveFileRpc
    ? function useDirectBoardResolveFileRpc() {
        const invoker = useRpc(boardResolveFileRpc);
        return typeof invoker === "function" ? (invoker as ResolveWorkspaceFileFn) : null;
      }
    : function useNoopBoardResolveFileRpc() {
        return null;
      };

function BoardResolveFileRpcSlot({
  targetRef,
}: {
  readonly targetRef: { current: ResolveWorkspaceFileFn | null };
}) {
  if (!OptionalBoardRpcErrorBoundary || !canBindBoardResolveFileRpc) return null;
  return (
    <OptionalBoardRpcErrorBoundary onError={() => { targetRef.current = null; }}>
      <BoardResolveFileRpcConnector targetRef={targetRef} />
    </OptionalBoardRpcErrorBoundary>
  );
}

function normalizeEvidenceFilePath(
  filePath: string,
  resolvedFiles?: Readonly<Record<string, string>>,
): string {
  if (!resolvedFiles) return filePath;
  const direct = resolvedFiles[filePath]?.trim();
  if (direct) return direct;
  const suffixMatch = /^(.+?)((?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?))$/i.exec(
    filePath,
  );
  if (!suffixMatch) return filePath;
  const mappedBase = resolvedFiles[suffixMatch[1]]?.trim();
  return mappedBase ? `${mappedBase}${suffixMatch[2]}` : filePath;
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

export function collectExpectedTurns(card: MatterCard): Record<string, string> {
  const expectedTurns: Record<string, string> = {};
  if (running(card.agentStatus) && card.turnId?.trim()) {
    expectedTurns[card.agentId] = card.turnId.trim();
  }
  for (const member of card.batchMembers ?? card.subagents) {
    if (running(member.status) && member.turnId?.trim()) {
      expectedTurns[member.agentId] = member.turnId.trim();
    }
  }
  return expectedTurns;
}

export interface BoardEvidenceSummary {
  readonly verificationStatus: VerificationStatus;
  readonly changedFiles: readonly string[];
  readonly changedFileCount: number;
  readonly testSummary: string | null;
  readonly returnedCount: number;
}

function fallbackMergeTimedEvidence(
  entries: readonly TimedDeliverableEvidenceInput[],
): DeliverableEvidence {
  const uniqueFiles = new Set<string>();
  const uniqueCommands = new Set<string>();
  for (const entry of entries) {
    for (const filePath of entry.evidence?.changedFiles ?? []) {
      const trimmed = filePath.trim();
      if (trimmed) uniqueFiles.add(trimmed);
    }
    for (const command of entry.evidence?.commands ?? []) {
      const trimmed = command.trim();
      if (trimmed) uniqueCommands.add(trimmed);
    }
  }
  const last = entries[entries.length - 1]?.evidence;
  return {
    changedFiles: [...uniqueFiles],
    commands: [...uniqueCommands],
    testSummary: last?.testSummary?.trim() || null,
    verificationStatus: last?.verificationStatus ?? "unverified",
  };
}

export function summarizeBoardCardEvidence(card: MatterCard): BoardEvidenceSummary | null {
  const results = card.results ?? [];
  const timedEntries: TimedDeliverableEvidenceInput[] = [];
  for (const result of results) {
    if (!result.evidence) continue;
    timedEntries.push({
      agentId: result.agentId,
      batchId: result.batchId,
      finishedAt: result.finishedAt,
      evidence: result.evidence,
    });
  }

  const merged: DeliverableEvidence | null =
    timedEntries.length > 0
      ? typeof mergeTimedDeliverableEvidence === "function"
        ? mergeTimedDeliverableEvidence(timedEntries)
        : fallbackMergeTimedEvidence(timedEntries)
      : null;

  const changedFiles = merged ? [...merged.changedFiles] : [];
  const changedFileCount = Math.max(changedFiles.length, card.acceptance?.changedFileCount ?? 0);
  const returnedCount = Math.max(
    results.filter((result) => result.acceptanceDecision === "returned").length,
    card.acceptance?.returnedCount ?? 0,
  );
  const hasAnySignal =
    timedEntries.length > 0 ||
    Boolean(card.acceptance?.verificationStatus) ||
    changedFileCount > 0 ||
    returnedCount > 0;
  if (!hasAnySignal) return null;

  const verificationStatus: VerificationStatus =
    merged && merged.verificationStatus !== "unverified"
      ? merged.verificationStatus
      : card.acceptance?.verificationStatus ?? merged?.verificationStatus ?? "unverified";

  return {
    verificationStatus,
    changedFiles,
    changedFileCount,
    testSummary: merged?.testSummary ?? null,
    returnedCount,
  };
}

function BoardDeliverableEvidenceBar({
  cardId,
  evidence,
  expanded,
  onToggleFiles,
  onOpenFile,
  onOpenDiff,
  hoveredKey,
  onHoverKey,
  colors,
  t,
}: {
  cardId: string;
  evidence: BoardEvidenceSummary;
  expanded: boolean;
  onToggleFiles: () => void;
  onOpenFile?: (filePath: string) => void;
  onOpenDiff?: () => void;
  hoveredKey?: string | null;
  onHoverKey?: (key: string | null) => void;
  colors: Palette;
  t: MatterTranslate;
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
  const diffHoverKey = `diff:${cardId}`;
  const diffHovered = hoveredKey === diffHoverKey;
  return (
    <View style={styles.evidenceBlock} testID={`matter-evidence-bar-${cardId}`}>
      <View style={styles.evidenceRow}>
        <View
          style={[styles.evidenceBadge, { backgroundColor: statusTone.bg }]}
          testID={`matter-evidence-status-${cardId}`}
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
                  opacity: pressed ? 0.68 : 1,
                },
              ]}
              testID={`matter-evidence-files-toggle-${cardId}`}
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
        {evidence.changedFileCount > 0 && onOpenDiff ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("evidenceViewDiff")}
            hitSlop={4}
            onPress={onOpenDiff}
            onHoverIn={() => onHoverKey?.(diffHoverKey)}
            onHoverOut={() => onHoverKey?.(null)}
            style={({ pressed }) => [
              styles.evidenceFilePill,
              {
                borderColor: diffHovered
                  ? colors.running ?? "#4338ca"
                  : colors.sep ?? "rgba(15, 23, 42, 0.12)",
                backgroundColor: diffHovered
                  ? (colors.marks?.running ?? "#4338ca") + "18"
                  : colors.hoverBg ?? "rgba(15, 23, 42, 0.05)",
                opacity: pressed ? 0.68 : 1,
              },
            ]}
            testID={`matter-evidence-diff-${cardId}`}
          >
            <Text numberOfLines={1} style={[styles.evidenceFilePillText, { color: colors.running ?? "#4338ca" }]}>
              {t("evidenceViewDiff")}
            </Text>
          </Pressable>
        ) : null}
        {evidence.returnedCount > 0 ? (
          <View
            style={[styles.evidenceBadge, { backgroundColor: (colors.marks?.permission ?? "#a54a08") + "1a" }]}
            testID={`matter-evidence-returned-${cardId}`}
          >
            <Text numberOfLines={1} style={[styles.evidenceBadgeText, { color: colors.permission ?? "#854009" }]}>
              {t("evidenceReturned", { count: evidence.returnedCount })}
            </Text>
          </View>
        ) : null}
        {evidence.testSummary ? (
          <Text
            numberOfLines={1}
            style={[styles.evidenceSummary, { color: colors.muted ?? "#535c6c" }]}
            testID={`matter-evidence-summary-${cardId}`}
          >
            {evidence.testSummary}
          </Text>
        ) : null}
      </View>
      {expanded && canExpandFiles ? (
        <View
          style={[styles.evidenceFilesList, { borderLeftColor: colors.sep ?? "rgba(15, 23, 42, 0.12)" }]}
          testID={`matter-evidence-files-list-${cardId}`}
        >
          {evidence.changedFiles.map((filePath, index) => {
            const fileHoverKey = `file:${cardId}:${index}`;
            const isHovered = hoveredKey === fileHoverKey;
            return (
              <Pressable
                key={filePath}
                accessibilityRole="button"
                accessibilityLabel={t("evidenceOpenFile", { path: filePath })}
                hitSlop={4}
                disabled={!onOpenFile}
                onPress={() => onOpenFile?.(filePath)}
                onHoverIn={() => onHoverKey?.(fileHoverKey)}
                onHoverOut={() => onHoverKey?.(null)}
                style={({ pressed }) => [
                  styles.evidenceFileBtn,
                  isHovered && { backgroundColor: colors.hoverBg ?? "rgba(15, 23, 42, 0.06)" },
                  pressed && { opacity: 0.68 },
                ]}
                testID={`matter-evidence-file-${cardId}-${index}`}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.evidenceFilePath,
                    {
                      color: onOpenFile
                        ? isHovered
                          ? colors.running ?? "#4338ca"
                          : colors.text ?? "#18181b"
                        : colors.muted ?? "#535c6c",
                    },
                    isHovered && styles.evidenceFilePathHovered,
                  ]}
                >
                  {filePath}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

function resolveActiveFocusedAgentId(state: {
  readonly panes: readonly { readonly id: string; readonly kind: string; readonly activeTabId: string | null }[];
  readonly tabs: readonly {
    readonly id: string;
    readonly paneId?: string | null;
    readonly panelId: string;
    readonly params: Record<string, unknown>;
  }[];
  readonly focusedPaneId: string | null;
  readonly focusedTabId?: string | null;
}): string | null {
  const mainPaneIds = new Set(
    state.panes.filter((pane) => pane.kind !== "explorer").map((pane) => pane.id),
  );
  if (state.focusedTabId) {
    const focusedTab = state.tabs.find((tab) => tab.id === state.focusedTabId);
    if (
      focusedTab &&
      focusedTab.panelId === "paseo/agent" &&
      typeof focusedTab.params.agentId === "string" &&
      (focusedTab.paneId == null || mainPaneIds.has(focusedTab.paneId))
    ) {
      return focusedTab.params.agentId;
    }
  }
  const mainPane =
    state.panes.find((pane) => pane.id === state.focusedPaneId && pane.kind !== "explorer" && pane.activeTabId) ??
    state.panes.find((pane) => pane.kind !== "explorer" && pane.activeTabId);
  if (!mainPane?.activeTabId) return null;
  const activeTab = state.tabs.find((tab) => tab.id === mainPane.activeTabId);
  if (activeTab?.panelId === "paseo/agent" && typeof activeTab.params.agentId === "string") {
    return activeTab.params.agentId;
  }
  return null;
}

export type BoardFilterMenuKind = "root" | "sort" | "time";

export interface BoardFilterOption<TValue = string> {
  readonly key: string;
  readonly value: TValue;
  readonly label: string;
  readonly selected: boolean;
}

export type BoardRootFilterValue =
  | { readonly viewMode: "auto"; readonly selectedRootAgentId: null }
  | { readonly viewMode: "all_top_level"; readonly selectedRootAgentId: null }
  | { readonly viewMode: "root"; readonly selectedRootAgentId: string };

export interface BoardRootFilterSnapshot {
  readonly viewMode?: "auto" | "root" | "all_top_level";
  readonly selectedRootAgentId?: string | null;
  readonly rootCandidates?: readonly {
    readonly agentId: string;
    readonly title: string;
    readonly titleMessage?: MatterGeneratedMessage;
  }[];
}

export const BOARD_TIME_PRESET_ORDER: readonly MatterTimeRangePreset[] = [
  "all",
  "today",
  "1d",
  "7d",
  "30d",
];

export function buildRootFilterOptions(
  snapshot: BoardRootFilterSnapshot | null | undefined,
  t: MatterTranslate,
): readonly BoardFilterOption<BoardRootFilterValue>[] {
  const viewMode = snapshot?.viewMode ?? "auto";
  const selectedRootAgentId = snapshot?.selectedRootAgentId ?? null;
  const candidates = snapshot?.rootCandidates ?? [];
  const options: BoardFilterOption<BoardRootFilterValue>[] = [
    {
      key: "auto",
      value: { viewMode: "auto", selectedRootAgentId: null },
      label: t("autoRoot"),
      selected: viewMode === "auto",
    },
  ];
  for (const candidate of candidates) {
    const label =
      translateMatterGeneratedMessage(candidate.titleMessage, t) ||
      candidate.title ||
      t("currentRoot");
    options.push({
      key: `root:${candidate.agentId}`,
      value: { viewMode: "root", selectedRootAgentId: candidate.agentId },
      label,
      selected: viewMode === "root" && selectedRootAgentId === candidate.agentId,
    });
  }
  options.push({
    key: "all_top_level",
    value: { viewMode: "all_top_level", selectedRootAgentId: null },
    label: t("allRoots"),
    selected: viewMode === "all_top_level",
  });
  return options;
}

export function buildSortFilterOptions(
  sortMode: MatterSortMode,
  t: MatterTranslate,
): readonly BoardFilterOption<MatterSortMode>[] {
  return [
    { key: "default", value: "default", label: t("sortPriority"), selected: sortMode === "default" },
    { key: "created", value: "created", label: t("sortTime"), selected: sortMode === "created" },
    { key: "manual", value: "manual", label: t("sortManual"), selected: sortMode === "manual" },
  ];
}

export function buildTimeFilterOptions(
  timePreset: MatterTimeRangePreset,
  t: MatterTranslate,
): readonly BoardFilterOption<MatterTimeRangePreset>[] {
  return BOARD_TIME_PRESET_ORDER.map((preset) => ({
    key: preset,
    value: preset,
    label: formatTimeFilterButtonLabel({ ...createDefaultMatterFilterState(), preset }, t),
    selected: timePreset === preset,
  }));
}

interface CardCallbackBag {
  readonly run: RunAction;
  readonly onToggle: () => void;
  readonly onTogglePrompt: () => void;
  readonly onPromptChange: (text: string) => void;
  readonly onSendPrompt: () => void;
  readonly onToggleReturn: () => void;
  readonly onReturnDraftChange: (text: string) => void;
  readonly onSubmitReturn: () => void;
  readonly onClearAttention: () => void;
  readonly onComplete: () => void;
  readonly onArchive: () => void;
  readonly onUnarchive: () => void;
  readonly onAdoptRecommendation: (recommendation: string) => void;
  readonly onStopMatter: () => void;
  readonly moveUp: () => void;
  readonly moveDown: () => void;
}

interface LatestPanelActions {
  cardsByAgentId: Map<string, { card: MatterCard; section: readonly MatterCard[] }>;
  run: (agentId: string, action: () => Promise<void>) => Promise<void>;
  handleOpenAgent: (targetAgentId: string, targetWorkspace?: string) => void;
  handleOpenEvidenceFile: (filePath: string, targetWorkspace?: string) => void;
  handleOpenEvidenceDiff: (targetWorkspace?: string, candidateFiles?: readonly string[]) => void;
  handleSendPrompt: (agentId: string) => void;
  handleReturnDeliverable: (card: MatterCard) => void;
  resolveMatter: (card: MatterCard, complete: boolean) => void;
  handleArchive: (card: MatterCard) => Promise<void>;
  handleUnarchive: (card: MatterCard) => Promise<void>;
  handleAdoptRecommendation: (card: MatterCard, recommendation: string) => void;
  handleStopMatter: (card: MatterCard) => void;
  move: (card: MatterCard, section: readonly MatterCard[], delta: -1 | 1) => void;
  setExpandedMap: (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => void;
  setPromptOpenId: (updater: (prev: string | null) => string | null) => void;
  setPromptDrafts: (updater: (prev: Record<string, string>) => Record<string, string>) => void;
  setReturnOpenId: (updater: (prev: string | null) => string | null) => void;
  setReturnDrafts: (updater: (prev: Record<string, string>) => Record<string, string>) => void;
}

const CardElapsedTimer = memo(function CardElapsedTimer({
  mode,
  start,
  end,
  ticking,
  color,
}: {
  mode: "permission" | "running" | "done";
  start: string | null | undefined;
  end: string | null | undefined;
  ticking: boolean;
  color: string;
}) {
  const now = useSharedSecondClock(ticking);
  const startIso = start ?? null;
  const endIso = end ?? null;
  const elapsed = formatCompactElapsed(agentElapsedMs(mode, now, startIso, null, endIso, startIso));
  return <Timer text={elapsed} color={color} inline />;
});

const LiveTaskList = memo(function LiveTaskList({
  colors,
  tasks,
  ticking,
}: {
  colors: Palette;
  tasks: TaskState["tasks"];
  ticking: boolean;
}) {
  const now = useSharedSecondClock(ticking);
  return <TaskList colors={colors} tasks={tasks} now={now} expanded />;
});

const LiveBoardAgentRow = memo(function LiveBoardAgentRow({
  row,
  colors,
  compact,
  ticking,
  open,
  children,
}: {
  row: TreeRow;
  colors: Palette;
  compact: boolean;
  ticking: boolean;
  open(): void;
  children?: ReactNode;
}) {
  const now = useSharedSecondClock(ticking);
  return (
    <AgentRow
      row={row}
      colors={colors}
      compact={compact}
      status
      rowTap
      elapsed={formatCompactElapsed(rowElapsedMs(row, now))}
      open={open}
    >
      {children}
    </AgentRow>
  );
});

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
  const rawMembers = card.batchMembers ?? card.subagents;
  const seenMemberIds = new Set<string>();
  const members = rawMembers.filter(m => {
    if (seenMemberIds.has(m.agentId)) return false;
    seenMemberIds.add(m.agentId);
    return true;
  });
  const memberIds = new Set(members.map(m => m.agentId));
  const virtualRootId = "__matter_board_card_root__";
  const topLevelParents = new Set(
    members
      .filter(m =>
        !m.parentAgentId ||
        m.parentAgentId === m.agentId ||
        !memberIds.has(m.parentAgentId))
      .map(m => m.agentId),
  );
  const approvals = new Set(card.attentions.filter(isPermission).map(item => item.agentId));
  const agents: BatchAgent[] = members.map((m, index) => {
    const prior = old.get(m.agentId);
    const workspaceId = m.workspaceId ?? card.workspaceId;
    const tone = m.pendingPermissionCount || approvals.has(m.agentId) ? "permission" :
      running(m.status) ? "running" : m.errorSuperseded ? "stopped" :
      m.status === "error" || m.lastError || m.turnOutcome === "failed" ? "error" :
      m.turnOutcome === "canceled" ? "stopped" : "done";
    const parentId =
      m.parentAgentId &&
      m.parentAgentId !== m.agentId &&
      topLevelParents.has(m.parentAgentId)
        ? m.parentAgentId
        : virtualRootId;
    return {
      id: m.agentId,
      workspaceId,
      parentId,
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
  return buildNestedSubagentBatchTree(virtualRootId, agents, new Set(agents.map(a => a.id)), true);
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

async function submitApprovalWithOutcome(
  handle: AgentHandle,
  agentId: string,
  workspaceId: string,
  binding: BoardApproval,
  stillShown: () => boolean,
  behavior: "allow" | "deny" = "allow",
  respondPermissionRpc?: BoardRespondPermissionRpcFn | null,
): Promise<PermissionRespondOutcome> {
  const before = (await handle.refresh())?.agent;
  if (!stillShown() || before?.id !== agentId || before.workspaceId !== workspaceId ||
      !matchesApproval(binding, before.pendingPermissions) ||
      sampleBoardApproval(before.pendingPermissions)?.label !== binding.label) {
    return { ok: false, issue: "stale", error: null, usedFallback: false };
  }
  const expectedLabel = binding.label?.trim() || undefined;
  const expectedDescription = binding.description?.trim() || undefined;
  const fallbackDirect = async (): Promise<boolean> => {
    await handle.respondToPermission({ requestId: binding.requestId, response: { behavior } });
    const after = (await handle.refresh())?.agent;
    return Boolean(
      after?.id === agentId &&
        after.workspaceId === workspaceId &&
        !after.pendingPermissions.some((request) => request.id === binding.requestId),
    );
  };
  if (typeof respondPermissionViaBoardRpc === "function") {
    return respondPermissionViaBoardRpc({
      rpc: respondPermissionRpc,
      input: {
        workspaceId,
        agentId,
        requestId: binding.requestId,
        behavior,
        ...(expectedLabel ? { expectedLabel } : {}),
        ...(expectedDescription ? { expectedDescription } : {}),
      },
      fallbackDirect,
    });
  }
  const ok = await fallbackDirect();
  return ok
    ? { ok: true, usedFallback: true }
    : { ok: false, issue: "actionFailed", error: null, usedFallback: true };
}

async function submitApproval(
  handle: AgentHandle,
  agentId: string,
  workspaceId: string,
  binding: BoardApproval,
  stillShown: () => boolean,
  behavior: "allow" | "deny" = "allow",
  respondPermissionRpc?: BoardRespondPermissionRpcFn | null,
): Promise<boolean> {
  const outcome = await submitApprovalWithOutcome(
    handle,
    agentId,
    workspaceId,
    binding,
    stillShown,
    behavior,
    respondPermissionRpc,
  );
  return outcome.ok;
}

function Approval({ card, id, hostId, workspaceId, colors, busy, connected, run, open, submitted, nested }: {
  card: MatterCard; id: string; hostId: string; workspaceId: string; colors: Palette; busy: boolean; connected: boolean;
  run: RunAction; open(): void; submitted: Set<string>; nested?: boolean;
}) {
  const { t } = useTranslation(matterMessages);
  const toast = typeof useToast === "function" ? useToast() : undefined;
  const respondPermissionRpcRef = useRef<BoardRespondPermissionRpcFn | null>(null);
  const legacyRespondPermissionRpc = useLegacyBoardRespondPermissionRpc();
  if (!OptionalBoardRpcErrorBoundary) {
    respondPermissionRpcRef.current = legacyRespondPermissionRpc;
  }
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
  function respond(behavior: "allow" | "deny") {
    if (!handle || !binding || submitted.has(key)) return;
    run(async () => {
      if (submitted.has(key) || shown.current !== binding) return;
      submitted.add(key);
      try {
        const outcome = await submitApprovalWithOutcome(
          handle,
          id,
          workspaceId,
          binding,
          () => shown.current === binding,
          behavior,
          respondPermissionRpcRef.current,
        );
        if (outcome.ok) {
          toast?.show?.(
            t(behavior === "allow" ? "panelApprovalSuccess" : "panelDenySuccess"),
            { variant: behavior === "allow" ? "success" : "info" },
          );
        } else if (outcome.issue === "stale") {
          toast?.show?.(t("boardStale"), { variant: "info" });
        } else {
          toast?.error?.(t(behavior === "allow" ? "panelApprovalFailed" : "panelDenyFailed"));
          if (shown.current) open();
        }
      } catch {
        toast?.error?.(t(behavior === "allow" ? "panelApprovalFailed" : "panelDenyFailed"));
        if (shown.current) open();
      }
    });
  }
  return <View style={[styles.approval, nested && { marginLeft: 0 }, { borderLeftColor: colors.marks.permission }]}>
    {OptionalBoardRpcErrorBoundary ? <BoardRespondPermissionRpcSlot targetRef={respondPermissionRpcRef} /> : null}
    <Text selectable style={[styles.detail, { color: colors.permission }]}>
      {binding?.detail ?? t("permissionDetail")}
    </Text>
    <View style={styles.actions}>
      {binding && !submitted.has(key) && (
        <>
          <Action
            label={t("panelAllow")}
            color={colors.permission}
            colors={colors}
            variant="permission"
            touchCompact
            testID={`matter-board-approval-allow-${id}`}
            accessibilityLabel={[t("panelAllowTool"), title, binding.detail].join(" · ")}
            disabled={busy}
            onPress={() => respond("allow")}
          />
          <Action
            label={t("panelDeny")}
            color={colors.error}
            colors={colors}
            variant="danger"
            touchCompact
            testID={`matter-board-approval-deny-${id}`}
            accessibilityLabel={[t("panelDenyTool"), title, binding.detail].join(" · ")}
            disabled={busy}
            onPress={() => respond("deny")}
          />
        </>
      )}
      <Action
        label={t("panelOpen")}
        accessibilityLabel={t("openMatter", { title })}
        color={colors.running}
        colors={colors}
        variant="accent"
        touchCompact
        onPress={open}
      />
    </View>
  </View>;
}

export interface CardFollowUpTarget {
  readonly agentId: string;
  readonly routedToMain: boolean;
}

export function resolveCardFollowUpTarget(card: MatterCard): CardFollowUpTarget | null {
  if (!isPeerWorkerAggregateCard(card)) {
    return { agentId: card.agentId, routedToMain: false };
  }
  const parentId = card.parentAgentId?.trim();
  if (parentId) {
    return { agentId: parentId, routedToMain: true };
  }
  return null;
}

const MatterBoardCardView = memo(function MatterBoardCardView({
  card, hostId, platform, selected, compactActions, effectMode, theme, expanded, promptOpen,
  promptDraft, returnOpen, returnDraft, busy, connected, run, submitted, onToggle, onTogglePrompt, onPromptChange,
  onSendPrompt, onToggleReturn, onReturnDraftChange, onSubmitReturn, onOpenAgent, onOpenEvidenceFile,
  onOpenEvidenceDiff, onClearAttention, onComplete, onArchive, onUnarchive, onAdoptRecommendation, onStopMatter,
  confirmingStop, moveUp, moveDown,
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
  returnOpen?: boolean;
  returnDraft?: string;
  busy: boolean;
  connected: boolean;
  run: RunAction;
  submitted: Set<string>;
  onToggle(): void;
  onTogglePrompt(): void;
  onPromptChange(text: string): void;
  onSendPrompt(): void;
  onToggleReturn?: () => void;
  onReturnDraftChange?: (text: string) => void;
  onSubmitReturn?: () => void;
  onOpenAgent(agentId: string, workspaceId: string): void;
  onOpenEvidenceFile?: (filePath: string, workspaceId?: string) => void;
  onOpenEvidenceDiff?: (workspaceId?: string, candidateFiles?: readonly string[]) => void;
  onClearAttention(): void;
  onComplete(): void;
  onArchive(): void;
  onUnarchive(): void;
  onAdoptRecommendation?: (recommendation: string) => void;
  onStopMatter?: () => void;
  confirmingStop?: boolean;
  moveUp?: () => void;
  moveDown?: () => void;
}) {
  const { t } = useTranslation(matterMessages);
  const colors = panelColors(theme);
  const liveStatus = mapMatterCardToLiveStatus(card);
  const usesTint = cardNeedsCometOrTint(card);
  const surface = usesTint
    ? statusSurfaceColors(liveStatus, theme, selected, false)
    : {
        backgroundColor: card.archived ? theme.colors.surface1 : theme.colors.surface0,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
      };
  const executionState = card.executionState ?? deriveMatterExecutionState(card);
  const attentionKind = card.attentionKind ?? deriveMatterAttentionKind(card);
  const isDecisionCard = attentionKind === "decision";
  const isPeerWorkerGroup = isPeerWorkerAggregateCard(card);
  const followUpTarget = resolveCardFollowUpTarget(card);
  const routedToMain = Boolean(followUpTarget?.routedToMain);
  const canCardFollowUp = !card.archived && followUpTarget !== null;
  const isReviewReady =
    !card.archived &&
    card.status !== "done" &&
    (card.status === "review" || Boolean(card.acceptance?.readyForAcceptance));
  const domainMeta = formatMatterDomainMeta(card, t);
  const tone: AgentTone = executionStateToAgentTone(executionState);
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
  const [archiveHovered, setArchiveHovered] = useState(false);
  const [evidenceFilesOpen, setEvidenceFilesOpen] = useState(false);
  const [evidenceHoverKey, setEvidenceHoverKey] = useState<string | null>(null);
  useEffect(() => {
    setTasks(null);
    if (expanded && handle && connected && !card.archived && !isPeerWorkerGroup) {
      return observeSubtasks(handle.timeline, setTasks);
    }
  }, [expanded, handle, connected, card.turnId, card.archived, isPeerWorkerGroup]);
  const background = useAgent(card.agentId, agent =>
    agent.hostId === hostId && agent.workspaceId === card.workspaceId &&
    !running(agent.status) && agent.backgroundWork.count > 0);
  const ownPending = card.attentions.some(item => item.agentId === card.agentId && isPermission(item));
  const liveClockAllowed = connected && !card.archived;
  const cardTicking = liveClockAllowed && (ownPending || (expanded && running(card.agentStatus)));
  const taskTicking = liveClockAllowed && !isPeerWorkerGroup && Boolean(tasks?.tasks.some(task => task.status === "in_progress"));
  const start = card.turnStartedAt ?? card.lastTurnStartedAt;
  const timerMode = ownPending ? "permission" : running(card.agentStatus) ? "running" : "done";
  const timerEnd = card.turnEndedAt ?? card.completedAt;
  const settledWallDuration =
    !running(card.agentStatus) && !card.hasRunningDescendant && card.acceptance?.wallDurationMs
      ? formatCompactElapsed(card.acceptance.wallDurationMs)
      : null;
  const protectedCard = protectedMatter(card) || !!background;
  const canEdit = !busy && connected;
  const hasDraft = Boolean(promptDraft.trim());
  const hasReturnDraft = Boolean(returnDraft?.trim());
  const canReturnForEvidence = Boolean(!protectedCard && card.status === "review" && !isPeerWorkerGroup && onToggleReturn);
  const evidenceSummary = summarizeBoardCardEvidence(card);
  const approvals = new Set(card.attentions.filter(isPermission).map(i => i.agentId));
  const otherAttention = card.attentions.find(item => !isPermission(item));
  const recommendationText =
    translateMatterGeneratedMessage(otherAttention?.recommendationMessage, t) ??
    otherAttention?.recommendation ??
    card.recommendation ??
    null;
  const canAdoptRecommendation = Boolean(
    !card.archived && followUpTarget !== null && recommendationText && onAdoptRecommendation,
  );
  const workspaceFor = (id: string) =>
    rows.find(row => row.id === id)?.workspaceId ??
    card.attentions.find(item => item.agentId === id)?.workspaceId ??
    (card.parentAgentId && id === card.parentAgentId && card.parentWorkspaceId?.trim()
      ? card.parentWorkspaceId.trim()
      : card.workspaceId);
  const approval = (id: string, nested = false) => <Approval key={id} nested={nested} card={card} id={id} hostId={hostId} workspaceId={workspaceFor(id)}
    colors={colors} busy={busy} run={run} connected={connected && workspaceFor(id) === card.workspaceId}
    submitted={submitted} open={() => onOpenAgent(id, workspaceFor(id))} />;
  const purposeLine = purpose.title && purpose.title !== title ? purpose.title : "";
  const visibleRows = visibleTreeRows(rows, expanded);
  const standaloneApprovals = [...approvals].filter(id => !rows.some(row => row.id === id));
  const canArchive = !card.archived && !protectedCard && card.status !== "waiting_user";
  return (
    <CometCardFrame active={liveStatus === "running" && connected} selected={selected}
      barColor={colors.marks[tone]} rx={10} lenPct={44} durSec={3.3} effectMode={effectMode}
      platform={platform} theme={theme} backgroundColor={surface.backgroundColor} borderColor={surface.borderColor}>
      <View style={styles.cardInner} testID={`matter-board-card-${card.agentId}`}>
        <SectionHeader
          colors={colors}
          tone={tone}
          badge={matterStatusLabel(card, t)}
          title={title}
          expanded={expanded}
          toggle={onToggle}
          onOpenTitle={!isPeerWorkerGroup ? () => onOpenAgent(card.agentId, card.workspaceId) : undefined}
          titleAccessibilityLabel={!isPeerWorkerGroup ? t("openMatter", { title }) : undefined}
          compact={!compactActions}
          boardCompact>
          {settledWallDuration ? (
            <Text style={[styles.detail, { color: colors.muted, fontVariant: ["tabular-nums"] }]}>
              {settledWallDuration}
            </Text>
          ) : (start || timerEnd) ? (
            <CardElapsedTimer mode={timerMode} start={start} end={timerEnd} ticking={cardTicking} color={colors[tone]} />
          ) : null}
        </SectionHeader>
        {summary || purposeLine || background ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              isPeerWorkerGroup
                ? `${t(expanded ? "panelCollapse" : "panelExpand")} · ${title}`
                : t("openMatter", { title })
            }
            accessibilityState={isPeerWorkerGroup ? { expanded } : undefined}
            hitSlop={3}
            accessibilityValue={{ text: summary ?? title }}
            style={styles.summary}
            onPress={isPeerWorkerGroup ? onToggle : () => onOpenAgent(card.agentId, card.workspaceId)}
          >
            <Text numberOfLines={expanded ? 4 : 1} style={[styles.detail, { color: colors.muted }]}>
              {summary || purposeLine || t("panelBackgroundWork")}
            </Text>
            {expanded && summary && purposeLine ? <Text numberOfLines={2} style={[styles.detail, { color: colors.text }]}>
              {purposeLine}
            </Text> : null}
          </Pressable>
        ) : null}
        {background && (summary || purposeLine) && <Text style={[styles.detail, { color: colors.running }]}>
          {t("panelBackgroundWork")}
        </Text>}
        {evidenceSummary && (isReviewReady || expanded) ? (
          <BoardDeliverableEvidenceBar
            cardId={card.agentId}
            evidence={evidenceSummary}
            expanded={evidenceFilesOpen}
            onToggleFiles={() => setEvidenceFilesOpen((prev) => !prev)}
            onOpenFile={onOpenEvidenceFile ? (filePath) => onOpenEvidenceFile(filePath, card.workspaceId) : undefined}
            onOpenDiff={
              onOpenEvidenceDiff
                ? () => onOpenEvidenceDiff(card.workspaceId, evidenceSummary.changedFiles)
                : undefined
            }
            hoveredKey={evidenceHoverKey}
            onHoverKey={setEvidenceHoverKey}
            colors={colors}
            t={t}
          />
        ) : null}
        {!expanded && <Segments colors={colors} tones={rows.length ? rows.map(row => row.tone) : [tone]} compact />}
        {expanded && !isPeerWorkerGroup && !!tasks?.tasks.length && <LiveTaskList colors={colors} tasks={tasks.tasks} ticking={taskTicking} />}
        {expanded && rows.length > 0 && <Text style={[styles.detail, { color: colors.muted }]}>
          {t("panelAgents", { ratio: t("ratio", { current: rows.filter(r => r.tone === "done").length, total: rows.length }) })}
          {purpose.approvals ? t("panelApproval", { count: purpose.approvals }) :
            purpose.running ? t("panelRunning", { count: purpose.running }) : ""}
        </Text>}
        {expanded && isPeerWorkerGroup ? (
          <View
            style={[
              styles.peerWorkerHint,
              {
                borderColor: colors.sep ?? theme.colors.border,
                backgroundColor: colors.dark ? "rgba(255, 255, 255, 0.04)" : "rgba(15, 23, 42, 0.03)",
              },
            ]}
            testID={`matter-peer-worker-hint-${card.agentId}`}
          >
            <Text numberOfLines={2} style={[styles.peerWorkerHintText, { color: colors.muted ?? theme.colors.foregroundMuted }]}>
              {t("peerWorkerGroupHint")}
            </Text>
          </View>
        ) : null}
        {standaloneApprovals.map(id => approval(id, false))}
        {visibleRows.length > 0 ? (
          <View>
            {visibleRows.map(row => (
              <LiveBoardAgentRow
                key={row.id}
                row={row}
                colors={colors}
                compact={!compactActions}
                ticking={liveClockAllowed && (row.tone === "permission" || (expanded && row.tone === "running"))}
                open={() => onOpenAgent(row.id, workspaceFor(row.id))}
              >
                {row.tone === "permission" && approval(row.id, true)}
              </LiveBoardAgentRow>
            ))}
          </View>
        ) : null}
        {otherAttention && <Pressable accessibilityRole="button" style={styles.summary}
          accessibilityLabel={t("openMatter", { title: otherAttention.agentTitle })}
          onPress={() => onOpenAgent(otherAttention.agentId, workspaceFor(otherAttention.agentId))}>
          <Text numberOfLines={2} style={[styles.detail, { color: colors[tone] }]}>
            {recommendationText ?? t("handleAttention")}
          </Text>
        </Pressable>}
        {isDecisionCard && (canAdoptRecommendation || canCardFollowUp) ? (
          <View style={[styles.decisionBox, { borderColor: colors.marks.permission }]} testID={`matter-decision-box-${card.agentId}`}>
            {canAdoptRecommendation ? (
              <Pressable
                accessibilityRole="button"
                disabled={!canEdit}
                onPress={() => onAdoptRecommendation?.(recommendationText!)}
                style={({ pressed }) => [
                  styles.decisionOutlineBtn,
                  { borderColor: colors.permission, opacity: pressed || !canEdit ? 0.55 : 1 },
                ]}
                testID={`matter-adopt-${card.agentId}`}
              >
                <Text style={[styles.decisionBtnText, { color: colors.permission }]}>
                  {t(routedToMain ? "adoptRecommendationToMain" : "adoptRecommendation")}
                </Text>
              </Pressable>
            ) : null}
            {canCardFollowUp ? (
              <Pressable
                accessibilityRole="button"
                disabled={!canEdit}
                onPress={onTogglePrompt}
                style={({ pressed }) => [
                  styles.decisionOutlineBtn,
                  { borderColor: theme.colors.border, opacity: pressed || !canEdit ? 0.55 : 1 },
                ]}
              >
                <Text style={[styles.decisionBtnText, { color: colors.text }]}>
                  {t(promptOpen ? "collapse" : "followUp")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        <View style={styles.footerRow}>
          <View style={styles.actions}>
            {!isPeerWorkerGroup && (
              <Action label={t("panelOpen")} accessibilityLabel={t("openMatter", { title })} color={colors.running} colors={colors}
                variant="accent" dense={compactActions} touchCompact={!compactActions} onPress={() => onOpenAgent(card.agentId, card.workspaceId)} />
            )}
            {canCardFollowUp && !isDecisionCard && <Action label={t(promptOpen ? "collapse" : "followUp")} color={colors.running}
              colors={colors} variant="accent" dense={compactActions} touchCompact={!compactActions}
              accessibilityLabel={promptOpen ? t("collapsePrompt") : t("followUpMatter", { title })}
              disabled={!canEdit} expanded={promptOpen} onPress={onTogglePrompt} />}
            {!card.archived && (card.status === "working" || card.hasRunningDescendant) && onStopMatter && (
              <Action
                label={t(confirmingStop ? "confirmStop" : "stopAllMatter")}
                color={colors.error}
                colors={colors}
                variant={confirmingStop ? "confirm" : "danger"}
                dense={compactActions}
                touchCompact={!compactActions}
                disabled={!canEdit}
                onPress={onStopMatter}
              />
            )}
            {moveUp && <Action label={t("moveUp")} color={colors.muted} colors={colors} variant="neutral" dense={compactActions} touchCompact={!compactActions} disabled={!canEdit} onPress={moveUp} />}
            {moveDown && <Action label={t("moveDown")} color={colors.muted} colors={colors} variant="neutral" dense={compactActions} touchCompact={!compactActions} disabled={!canEdit} onPress={moveDown} />}
            {!protectedCard && (card.attentions.length > 0 || card.needsUser) &&
              <Action label={t("clearAttention")} color={colors.permission} colors={colors} variant="permission" dense={compactActions} touchCompact={!compactActions} disabled={!canEdit} onPress={onClearAttention} />}
            {!protectedCard && card.status !== "done" &&
              <Action label={t(isReviewReady ? "confirmAccept" : "markDone")} color={colors.done} colors={colors} variant="done" dense={compactActions} touchCompact={!compactActions} disabled={!canEdit} onPress={onComplete} />}
            {canReturnForEvidence && (
              <Action
                label={t(returnOpen ? "collapse" : "returnForEvidence")}
                color={colors.permission}
                colors={colors}
                variant="permission"
                dense={compactActions}
                touchCompact={!compactActions}
                disabled={!canEdit}
                expanded={returnOpen}
                testID={`matter-return-toggle-${card.agentId}`}
                onPress={onToggleReturn!}
              />
            )}
            {card.archived ? <Action label={t("restore")} color={colors.running} colors={colors} variant="accent" dense={compactActions} touchCompact={!compactActions} disabled={!canEdit} onPress={onUnarchive} /> : null}
          </View>
          {domainMeta || canArchive ? (
            <View style={styles.footerRight}>
              {domainMeta ? (
                <Text numberOfLines={1} style={[styles.domainMeta, { color: colors.muted }]} testID={`matter-domain-meta-${card.agentId}`}>
                  {domainMeta}
                </Text>
              ) : null}
              {canArchive ? (
                <Pressable accessibilityRole="button" accessibilityLabel={t("archiveMatter", { title })}
                  hitSlop={6}
                  onHoverIn={() => setArchiveHovered(true)} onHoverOut={() => setArchiveHovered(false)}
                  style={({ pressed }) => [
                    styles.archive,
                    compactActions && styles.archiveDense,
                    archiveHovered && canEdit && { backgroundColor: colors.hoverBg },
                    { opacity: !canEdit ? 0.55 : pressed ? 0.65 : 1 },
                  ]} disabled={!canEdit} onPress={onArchive}>
                  <Icon icon={companionIcons.archive} size={13} color={archiveHovered && canEdit ? colors.text : colors.muted} />
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
        {/* Inline Quick Route Prompt Input */}
        {promptOpen && canCardFollowUp ? (
          <View style={styles.quickPromptRow}>
            <TextInput
              autoFocus
              editable={canEdit}
              value={promptDraft}
              onChangeText={onPromptChange}
              accessibilityLabel={t(routedToMain ? "promptMainPlaceholder" : "followUpPlaceholder")}
              placeholder={t(routedToMain ? "promptMainPlaceholder" : "followUpPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              returnKeyType="send"
              onSubmitEditing={() => {
                if (!canEdit || !hasDraft) return;
                onSendPrompt();
              }}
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
                  opacity: !canEdit || !hasDraft ? 0.55 : 1,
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
        {returnOpen && canReturnForEvidence ? (
          <View style={styles.quickPromptRow} testID={`matter-return-row-${card.agentId}`}>
            <TextInput
              autoFocus
              editable={canEdit}
              value={returnDraft ?? ""}
              onChangeText={(text) => onReturnDraftChange?.(text)}
              accessibilityLabel={t("returnNotePlaceholder")}
              placeholder={t("returnNotePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              returnKeyType="send"
              testID={`matter-return-input-${card.agentId}`}
              onSubmitEditing={() => {
                if (!canEdit || !hasReturnDraft) return;
                onSubmitReturn?.();
              }}
              onKeyPress={(e) => {
                if (e.nativeEvent.key === "Escape") onToggleReturn?.();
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
              accessibilityLabel={t("sendReturnForEvidence")}
              disabled={!canEdit || !hasReturnDraft}
              onPress={() => onSubmitReturn?.()}
              testID={`matter-return-submit-${card.agentId}`}
              style={[
                styles.quickSendBtn,
                compactActions && styles.quickSendBtnCompact,
                {
                  backgroundColor: hasReturnDraft ? colors.marks.permission : theme.colors.surface2,
                  borderColor: hasReturnDraft ? "transparent" : theme.colors.border,
                  borderWidth: hasReturnDraft ? 0 : StyleSheet.hairlineWidth,
                  opacity: !canEdit || !hasReturnDraft ? 0.55 : 1,
                },
              ]}
            >
              <Icon
                icon={companionIcons.send}
                size={13}
                color={hasReturnDraft ? "#ffffff" : theme.colors.foregroundMuted}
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
  function ActiveMatterBoardPanel({ workspaceId, theme, layout, host, navigation }: PluginWorkspacePanelProps) {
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
    const acceptDeliverableRpc = useRpc(boardAcceptDeliverableRpc);
    const archiveMatterRpc = useRpc(boardArchiveMatterRpc);
    const unarchiveMatterRpc = useRpc(boardUnarchiveMatterRpc);
    const stopMatterRpc = useRpc(boardStopMatterRpc);
    const legacyInspectDiffRpc = useLegacyBoardInspectDiffRpc();
    const inspectDiffRpcRef = useRef<InspectWorkspaceDiffFn | null>(legacyInspectDiffRpc);
    const legacyResolveFileRpc = useLegacyBoardResolveFileRpc();
    const resolveFileRpcRef = useRef<ResolveWorkspaceFileFn | null>(legacyResolveFileRpc);
    const resolvedFilesByWorkspaceRef = useRef<Map<string, Record<string, string>>>(new Map());
    useLayoutEffect(() => {
      if (!OptionalBoardRpcErrorBoundary) {
        inspectDiffRpcRef.current = legacyInspectDiffRpc;
        resolveFileRpcRef.current = legacyResolveFileRpc;
      }
    }, [legacyInspectDiffRpc, legacyResolveFileRpc]);

    const activeFocusedAgentId = useWorkspaceLayout(workspaceId, resolveActiveFocusedAgentId);

    const { snapshot, connectionStatus, status: boardStatus, error: boardError, retry: retryBoard, driver } =
      useSharedWorkspaceBoard(workspaceId, activeFocusedAgentId, host.id);
    useEffect(() => {
      if (typeof recordSurfaceHostId === "function") {
        recordSurfaceHostId(host.id);
      }
    }, [host.id]);
    const inboxHostIds = useMemo(() => (host.id ? [host.id] : []), [host.id]);
    const multiHostInbox =
      typeof useMultiHostGlobalInbox === "function"
        ? useMultiHostGlobalInbox(inboxHostIds, { preferredHostId: host.id })
        : { entries: [] as readonly GlobalInboxEntry[], signalVersion: 0 };
    const globalInboxEntries = multiHostInbox.entries;
    const globalInboxCount = globalInboxEntries.length;
    const [boardScope, setBoardScope] = useState<"workspace" | "inbox">("workspace");
    const [searchQuery, setSearchQuery] = useState("");
    const [timePreset, setTimePreset] = useState<MatterTimeRangePreset>("all");
    const [openFilterMenu, setOpenFilterMenu] = useState<BoardFilterMenuKind | null>(null);
    const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({ archived: true });
    const [promptOpenId, setPromptOpenId] = useState<string | null>(null);
    const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({});
    const [returnOpenId, setReturnOpenId] = useState<string | null>(null);
    const [returnDrafts, setReturnDrafts] = useState<Record<string, string>>({});
    const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
    const [confirmStopId, setConfirmStopId] = useState<string | null>(null);
    const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => () => {
      if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
    }, []);
    const locks = useRef(new Set<string>());
    const draftVersions = useRef(new Map<string, number>());
    const returnDraftVersions = useRef(new Map<string, number>());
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
    const sortedVisibleMatters = useMemo(() => {
      const visible = (snapshot?.matters ?? []).filter(
        m => !m.hidden && (m.archived || !snapshot?.hideDone || m.status !== "done"),
      );
      return sortMatterCards(visible, sortMode, snapshot?.manualOrder);
    }, [snapshot?.matters, snapshot?.hideDone, snapshot?.manualOrder, sortMode]);

    const groups = useMemo(() => {
      const hasQuery = Boolean(searchQuery.trim());
      const filtered = hasQuery
        ? sortedVisibleMatters.filter((matter) => cardMatches(matter, searchQuery, t))
        : sortedVisibleMatters;
      const partitioned = partitionBoardMattersV21(filtered);
      const done = timePreset === "all"
        ? partitioned.done
        : filterDoneMatters(partitioned.done, { ...createDefaultMatterFilterState(), preset: timePreset }, filterClock).items;
      return {
        actionRequired: partitioned.actionRequired,
        active: partitioned.active,
        review: partitioned.review,
        done,
        archived: partitioned.archived,
      };
    }, [sortedVisibleMatters, searchQuery, t, timePreset, filterClock]);

    function handleOpenAgent(targetAgentId: string, targetWorkspace = workspaceId) {
      const openOptions = layout.compact ? { hideExplorer: true } : undefined;
      if (targetWorkspace !== workspaceId) {
        if (layout.compact) {
          try {
            client.workspaceLayout(workspaceId).explorer?.hide?.();
          } catch {
            // Ignore if the originating workspace layout is unavailable.
          }
        }
        try {
          const targetLayout = client.workspaceLayout(targetWorkspace);
          openMatterAgentInMainPane(targetLayout, targetAgentId, openOptions);
          navigation?.openWorkspace?.({ workspaceId: targetWorkspace, serverId: host.id });
        } catch {
          navigation?.openAgent?.({ agentId: targetAgentId, serverId: host.id });
        }
        return;
      }
      try {
        const targetLayout = client.workspaceLayout(targetWorkspace);
        openMatterAgentInMainPane(targetLayout, targetAgentId, openOptions);
      } catch {
        navigation?.openAgent?.({ agentId: targetAgentId, serverId: host.id });
      }
    }

    function handleOpenEvidenceFile(filePath: string, targetWorkspace = workspaceId) {
      const openError = () => toast.error(t("openEvidenceFileError"));
      const resolvedTargetWorkspace = targetWorkspace || workspaceId;
      const resolvedMap = resolvedFilesByWorkspaceRef.current.get(resolvedTargetWorkspace);
      const normalizedPath = normalizeEvidenceFilePath(filePath, resolvedMap);
      const baseInput = {
        path: normalizedPath,
        targetWorkspaceId: resolvedTargetWorkspace,
        currentWorkspaceId: workspaceId,
        hostId: host.id,
        hideExplorer: layout.compact,
        navigation,
        onError: openError,
      };
      const resolveFileRpc = resolveFileRpcRef.current;
      if (
        normalizedPath === filePath &&
        resolveFileRpc &&
        typeof openSmartWorkspaceFileInMainPane === "function"
      ) {
        void openSmartWorkspaceFileInMainPane(client, {
          ...baseInput,
          resolveFile: resolveFileRpc,
        }).then((result) => {
          if (!mounted.current) return;
          if (result.ok && result.openedInOtherWorkspace) {
            toast.show(t("openedInTargetWorkspace"), { variant: "info" });
          }
        });
        return;
      }
      if (typeof openWorkspaceFileInMainPane !== "function") {
        openError();
        return;
      }
      openWorkspaceFileInMainPane(client, baseInput);
    }

    function handleOpenEvidenceDiff(
      targetWorkspace = workspaceId,
      candidateFiles?: readonly string[],
    ) {
      const openError = () => toast.error(t("openEvidenceDiffError"));
      const resolvedTargetWorkspace = targetWorkspace || workspaceId;
      const baseInput = {
        targetWorkspaceId: resolvedTargetWorkspace,
        currentWorkspaceId: workspaceId,
        hostId: host.id,
        hideExplorer: layout.compact,
        navigation,
        onError: openError,
      };
      const inspectDiffRpc = inspectDiffRpcRef.current;
      if (inspectDiffRpc && typeof openSmartWorkspaceDiffInMainPane === "function") {
        const wrappedInspectDiff: InspectWorkspaceDiffFn = async (inspectInput) => {
          const output = await inspectDiffRpc(inspectInput);
          if (output?.resolvedFiles && Object.keys(output.resolvedFiles).length > 0) {
            const existing = resolvedFilesByWorkspaceRef.current.get(resolvedTargetWorkspace) ?? {};
            resolvedFilesByWorkspaceRef.current.set(resolvedTargetWorkspace, {
              ...existing,
              ...output.resolvedFiles,
            });
          }
          return output;
        };
        void openSmartWorkspaceDiffInMainPane(client, {
          ...baseInput,
          inspectDiff: wrappedInspectDiff,
          ...(candidateFiles?.length ? { candidateFiles } : {}),
        }).then((result) => {
          if (!mounted.current) return;
          if (result.ok && result.openedInOtherWorkspace) {
            toast.show(t("openedInTargetWorkspace"), { variant: "info" });
          }
        });
        return;
      }
      if (typeof openWorkspaceDiffInMainPane !== "function") {
        openError();
        return;
      }
      openWorkspaceDiffInMainPane(client, baseInput);
    }

    function toggleFilterMenu(kind: BoardFilterMenuKind) {
      setOpenFilterMenu((prev) => (prev === kind ? null : kind));
    }

    async function handleSelectRootView(next: BoardRootFilterValue) {
      setOpenFilterMenu(null);
      const currentMode = snapshot?.viewMode ?? "auto";
      const currentRoot = snapshot?.selectedRootAgentId ?? null;
      if (currentMode === next.viewMode && (next.viewMode !== "root" || currentRoot === next.selectedRootAgentId)) {
        return;
      }
      try {
        await setWorkspacePrefsRpc({
          workspaceId,
          viewMode: next.viewMode,
          selectedRootAgentId: next.selectedRootAgentId,
        });
      } catch { toast.error(t("switchRootError")); }
    }

    async function handleSelectSortMode(next: MatterSortMode) {
      setOpenFilterMenu(null);
      if (next === sortMode) return;
      try { await setSortModeRpc({ workspaceId, sortMode: next }); }
      catch { toast.error(t("switchSortError")); }
    }

    function handleSelectTimePreset(next: MatterTimeRangePreset) {
      setOpenFilterMenu(null);
      setFilterClock(Date.now());
      setTimePreset(next);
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
      if (!snapshot || sorting.current) return;
      const ordered = moveIdByDelta(section.map(item => item.agentId), card.agentId, delta);
      const orderedAgentIds = applySubsetOrderToFull(snapshot.matters.map(item => item.agentId), ordered);
      const idToMatterId = new Map(
        snapshot.matters.map((item) => [item.agentId, item.matterId || item.agentId]),
      );
      const orderedMatterIds = orderedAgentIds.map((id) => idToMatterId.get(id) ?? id);
      void run(card.agentId, async () => {
        sorting.current = true;
        try { await setSortOrderRpc({ workspaceId, orderedAgentIds, orderedMatterIds }); }
        catch { toast.error(t("switchSortError")); }
        finally { sorting.current = false; }
      });
    }

    function handleAdoptRecommendation(card: MatterCard, recommendation: string) {
      if (!connected || card.archived) return;
      const target = resolveCardFollowUpTarget(card);
      if (!target) return;
      const targetWorkspaceId = target.routedToMain
        ? card.parentWorkspaceId?.trim() || workspaceId
        : workspaceId;
      const message = target.routedToMain
        ? t("adoptRecommendationWithMatterMessage", {
            matterRef: card.matterId || card.title,
            recommendation,
          })
        : t("adoptRecommendationMessage", { recommendation });
      void run(card.agentId, async () => {
        try {
          const res = await sendMessageRpc({
            workspaceId: targetWorkspaceId,
            agentId: target.agentId,
            message,
            ...(card.matterId ? { matterId: card.matterId } : {}),
            adoptRecommendation: true,
          });
          if (!res.ok) { toast.error(res.error || t("sendError")); return; }
          toast.show(
            t(target.routedToMain ? "adoptedRecommendationToMain" : "adoptedRecommendation"),
            { variant: "success" },
          );
        } catch { toast.error(t("sendError")); }
      });
    }

    function handleStopMatter(card: MatterCard) {
      if (!connected || card.archived) return;
      const key = card.matterId || card.agentId;
      if (confirmStopId !== key) {
        setConfirmStopId(key);
        if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
        stopTimerRef.current = setTimeout(() => {
          setConfirmStopId((prev) => (prev === key ? null : prev));
        }, 3500);
        return;
      }
      setConfirmStopId(null);
      if (stopTimerRef.current) {
        clearTimeout(stopTimerRef.current);
        stopTimerRef.current = null;
      }
      void run(card.agentId, async () => {
        try {
          const expectedTurns = collectExpectedTurns(card);
          const res = await stopMatterRpc({
            workspaceId,
            agentId: card.agentId,
            ...(card.matterId ? { matterId: card.matterId } : {}),
            ...(Object.keys(expectedTurns).length > 0 ? { expectedTurns } : {}),
          });
          const failedCount = res.failedCount ?? 0;
          const skippedCount = res.skippedCount ?? 0;
          if (!res.ok || failedCount > 0) {
            if (res.stoppedCount > 0) {
              toast.error(t("stopMatterPartial", { stopped: res.stoppedCount, failed: failedCount }));
            } else {
              toast.error(t("stopMatterError"));
            }
            return;
          }
          if (res.stoppedCount === 0 && skippedCount > 0) {
            toast.show(t("stopMatterSkipped"), { variant: "info" });
            return;
          }
          toast.show(t("stoppedMatter", { count: res.stoppedCount }), { variant: "info" });
        } catch {
          toast.error(t("stopMatterError"));
        }
      });
    }

    function handleSendPrompt(agentId: string) {
      if (!connected || locks.current.has(agentId)) return;
      const card = cardsByAgentId.get(agentId)?.card;
      if (!card || card.archived) return;
      const target = resolveCardFollowUpTarget(card);
      if (!target) return;
      const targetWorkspaceId = target.routedToMain
        ? card.parentWorkspaceId?.trim() || workspaceId
        : workspaceId;
      const rawMessage = promptDrafts[agentId]?.trim();
      if (!rawMessage) return;
      const message = target.routedToMain
        ? t("followUpMainWithMatterMessage", {
            matterRef: card.matterId || card.title,
            message: rawMessage,
          })
        : rawMessage;
      const version = draftVersions.current.get(agentId);
      void run(agentId, async () => {
        try {
          const res = await sendMessageRpc({
            workspaceId: targetWorkspaceId,
            agentId: target.agentId,
            message,
          });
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
      if (!connected || protectedMatter(card)) return;
      const resolutionFocusedAgentId = snapshot?.effectiveRootAgentId ?? activeFocusedAgentId ?? null;
      const useAcceptDeliverable = complete && card.status === "review" && typeof acceptDeliverableRpc === "function";
      const read = async () => {
        const board = await getBoard({ workspaceId, focusedAgentId: resolutionFocusedAgentId });
        return board.matters.find(m => m.agentId === agentId);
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
          const input = {
            workspaceId,
            agentId,
            ...(card.matterId ? { matterId: card.matterId } : {}),
            expectedResolutionToken: card.resolutionToken,
          };
          const result = useAcceptDeliverable
            ? await acceptDeliverableRpc({
                workspaceId,
                agentId,
                ...(card.matterId ? { matterId: card.matterId } : {}),
                decision: "accepted",
                completeMatter: true,
                ...(card.resolutionToken ? { expectedResolutionToken: card.resolutionToken } : {}),
                focusedAgentId: resolutionFocusedAgentId,
              })
            : complete
              ? await completeMatterRpc(input)
              : await clearAttentionRpc(input);
          if (!mounted.current) return;
          if ("issue" in result) {
            if (result.issue === "stale") {
              toast.error(t("boardStale"));
            } else {
              toast.error(result.error || t("markDoneError"));
            }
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
          toast.show(
            t(useAcceptDeliverable ? "acceptedDeliverable" : complete ? "markedDone" : "clearedAttention"),
            { variant: "success" },
          );
        } catch {
          if (mounted.current) toast.error(t(complete ? "markDoneError" : "clearAttentionError"));
        }
      });
    }

    function handleReturnDeliverable(card: MatterCard) {
      const agentId = card.agentId;
      if (!connected || protectedMatter(card) || isPeerWorkerAggregateCard(card) || card.status !== "review") return;
      const note = returnDrafts[agentId]?.trim();
      if (!note) return;
      const version = returnDraftVersions.current.get(agentId);
      const resolutionFocusedAgentId = snapshot?.effectiveRootAgentId ?? activeFocusedAgentId ?? null;
      void run(agentId, async () => {
        if (typeof acceptDeliverableRpc !== "function") {
          if (mounted.current) toast.error(t("returnDeliverableError"));
          return;
        }
        try {
          const result = await acceptDeliverableRpc({
            workspaceId,
            agentId,
            ...(card.matterId ? { matterId: card.matterId } : {}),
            decision: "returned",
            note,
            ...(card.resolutionToken ? { expectedResolutionToken: card.resolutionToken } : {}),
            focusedAgentId: resolutionFocusedAgentId,
          });
          if (!mounted.current) return;
          if ("issue" in result) {
            if (result.issue === "stale") {
              toast.error(t("boardStale"));
            } else {
              toast.error(result.error || t("returnDeliverableError"));
            }
            return;
          }
          if (returnDraftVersions.current.get(agentId) === version) {
            setReturnDrafts((prev) => ({ ...prev, [agentId]: "" }));
            setReturnOpenId((prev) => (prev === agentId ? null : prev));
          }
          toast.show(t("returnedDeliverable"), { variant: "info" });
        } catch {
          if (mounted.current) toast.error(t("returnDeliverableError"));
        }
      });
    }

    async function handleArchive(card: MatterCard) {
      if (!connected) return;
      if (card.status === "working" || card.hasRunningDescendant) {
        toast.show(client.i18n.t(matterMessages, "archiveRunning"), { variant: "info" });
        return;
      }
      if (card.status === "waiting_user") {
        toast.show(client.i18n.t(matterMessages, "archiveAttention"), { variant: "info" });
        return;
      }
      try {
        const result = await archiveMatterRpc({
          workspaceId,
          agentId: card.agentId,
          ...(card.matterId ? { matterId: card.matterId } : {}),
        });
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
      if (!connected) return;
      try {
        const result = await unarchiveMatterRpc({
          workspaceId,
          agentId: card.agentId,
          ...(card.matterId ? { matterId: card.matterId } : {}),
        });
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
      groups.actionRequired.length > 0 ||
      groups.active.length > 0 ||
      groups.review.length > 0 ||
      groups.done.length > 0 ||
      groups.archived.length > 0;

    const dark = isDarkTheme(theme);
    const desktopCompact = layout.platform === "web" && !layout.compact;
    const activeChipBg = withAlpha(
      theme.colors.accent,
      dark ? 0.16 : 0.09,
      dark ? "rgba(59, 130, 246, 0.16)" : "rgba(37, 99, 235, 0.09)",
    );
    const activeChipBorder = withAlpha(
      theme.colors.accent,
      dark ? 0.36 : 0.28,
      dark ? "rgba(96, 165, 250, 0.36)" : "rgba(37, 99, 235, 0.28)",
    );
    const activeChipText = theme.colors.accent || (dark ? "#60a5fa" : "#2563eb");
    const activeScopeTabStyle = {
      borderColor: theme.colors.border,
      backgroundColor: dark ? theme.colors.surface2 : theme.colors.surface0,
    };
    const inactiveScopeTabStyle = {
      borderColor: "transparent",
      backgroundColor: "transparent",
    };
    const workspaceCountBg = withAlpha(
      theme.colors.foreground,
      dark ? 0.12 : 0.08,
      dark ? theme.colors.surface1 : theme.colors.surface2,
    );
    const inboxHasBlocking = globalInboxEntries.some(
      (entry) => entry.item.kind === "approval" || entry.item.kind === "decision",
    );
    const inboxHasError = globalInboxEntries.some((entry) => entry.item.kind === "error");
    const inboxNeutralTone = theme.colors.accent || theme.colors.statusSuccess;
    const inboxBadgeBg = inboxHasBlocking
      ? withAlpha(
          theme.colors.statusWarning,
          dark ? 0.2 : 0.12,
          dark ? "rgba(245, 158, 11, 0.20)" : "rgba(217, 119, 6, 0.12)",
        )
      : inboxHasError
        ? withAlpha(
            theme.colors.statusDanger,
            dark ? 0.2 : 0.12,
            dark ? "rgba(239, 68, 68, 0.20)" : "rgba(220, 38, 38, 0.12)",
          )
        : withAlpha(
            inboxNeutralTone,
            dark ? 0.18 : 0.12,
            dark ? "rgba(34, 197, 94, 0.18)" : "rgba(22, 163, 74, 0.12)",
          );
    const inboxBadgeBorder = inboxHasBlocking
      ? withAlpha(
          theme.colors.statusWarning,
          dark ? 0.42 : 0.32,
          dark ? "rgba(245, 158, 11, 0.42)" : "rgba(217, 119, 6, 0.32)",
        )
      : inboxHasError
        ? withAlpha(
            theme.colors.statusDanger,
            dark ? 0.42 : 0.32,
            dark ? "rgba(239, 68, 68, 0.42)" : "rgba(220, 38, 38, 0.32)",
          )
        : withAlpha(
            inboxNeutralTone,
            dark ? 0.4 : 0.3,
            dark ? "rgba(34, 197, 94, 0.40)" : "rgba(22, 163, 74, 0.30)",
          );
    const inboxBadgeText = inboxHasBlocking
      ? theme.colors.statusWarning || (dark ? "#fbbf24" : "#b45309")
      : inboxHasError
        ? theme.colors.statusDanger || (dark ? "#f87171" : "#dc2626")
        : inboxNeutralTone || (dark ? "#4ade80" : "#15803d");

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

    const activeFilterMenu: BoardFilterMenuKind | null =
      openFilterMenu === "time"
        ? "time"
        : openFilterMenu === "sort"
          ? (connected ? "sort" : null)
          : openFilterMenu === "root"
            ? (connected && snapshot ? "root" : null)
            : null;
    const rootFilterOptions = useMemo(
      () => (activeFilterMenu === "root" ? buildRootFilterOptions(snapshot, t) : []),
      [activeFilterMenu, snapshot, t],
    );
    const sortFilterOptions = useMemo(
      () => (activeFilterMenu === "sort" ? buildSortFilterOptions(sortMode, t) : []),
      [activeFilterMenu, sortMode, t],
    );
    const timeFilterOptions = useMemo(
      () => (activeFilterMenu === "time" ? buildTimeFilterOptions(timePreset, t) : []),
      [activeFilterMenu, timePreset, t],
    );
    const rootChipActive = activeFilterMenu === "root" || (snapshot?.viewMode !== undefined && snapshot.viewMode !== "auto");
    const sortChipActive = activeFilterMenu === "sort" || sortMode !== "default";
    const timeChipActive = activeFilterMenu === "time" || timePreset !== "all";
    const chipChevronUp = companionIcons?.chevronUp;
    const chipChevronDown = companionIcons?.chevronDown;
    const menuCloseIcon = companionIcons?.close;

    const sections = [
      { key: "actionRequired", label: t("sectionActionRequired", { count: groups.actionRequired.length }), items: groups.actionRequired },
      { key: "active", label: t("sectionActive", { count: groups.active.length }), items: groups.active },
      { key: "review", label: t("sectionReview", { count: groups.review.length }), items: groups.review },
      { key: "done", label: t("sectionDone", { count: groups.done.length }), items: groups.done },
      { key: "archived", label: t("sectionArchived", { count: groups.archived.length }), items: groups.archived },
    ] as const;

    const cardsByAgentId = new Map<string, { card: MatterCard; section: readonly MatterCard[] }>();
    for (const section of sections) {
      for (const card of section.items) {
        cardsByAgentId.set(card.agentId, { card, section: section.items });
      }
    }

    const latestPanelRef = useRef<LatestPanelActions | null>(null);
    latestPanelRef.current = {
      cardsByAgentId,
      run,
      handleOpenAgent,
      handleOpenEvidenceFile,
      handleOpenEvidenceDiff,
      handleSendPrompt,
      handleReturnDeliverable,
      resolveMatter,
      handleArchive,
      handleUnarchive,
      handleAdoptRecommendation,
      handleStopMatter,
      move,
      setExpandedMap,
      setPromptOpenId,
      setPromptDrafts,
      setReturnOpenId,
      setReturnDrafts,
    };

    const stableOpenAgentRef = useRef<((targetAgentId: string, targetWorkspace?: string) => void) | null>(null);
    if (!stableOpenAgentRef.current) {
      stableOpenAgentRef.current = (targetAgentId, targetWorkspace) => {
        latestPanelRef.current?.handleOpenAgent(targetAgentId, targetWorkspace);
      };
    }
    const stableOpenAgent = stableOpenAgentRef.current;

    const stableOpenEvidenceFileRef = useRef<((filePath: string, targetWorkspace?: string) => void) | null>(null);
    if (!stableOpenEvidenceFileRef.current) {
      stableOpenEvidenceFileRef.current = (filePath, targetWorkspace) => {
        latestPanelRef.current?.handleOpenEvidenceFile(filePath, targetWorkspace);
      };
    }
    const stableOpenEvidenceFile = stableOpenEvidenceFileRef.current;

    const stableOpenEvidenceDiffRef = useRef<
      ((targetWorkspace?: string, candidateFiles?: readonly string[]) => void) | null
    >(null);
    if (!stableOpenEvidenceDiffRef.current) {
      stableOpenEvidenceDiffRef.current = (targetWorkspace, candidateFiles) => {
        latestPanelRef.current?.handleOpenEvidenceDiff(targetWorkspace, candidateFiles);
      };
    }
    const stableOpenEvidenceDiff = stableOpenEvidenceDiffRef.current;

    const cardHandlersRef = useRef<Map<string, CardCallbackBag> | null>(null);
    if (!cardHandlersRef.current) {
      cardHandlersRef.current = new Map();
    }
    useEffect(() => {
      const cache = cardHandlersRef.current;
      if (!cache) return;
      const liveIds = new Set((snapshot?.matters ?? []).map((item) => item.agentId));
      for (const key of cache.keys()) {
        if (!liveIds.has(key)) cache.delete(key);
      }
    }, [snapshot?.matters]);

    function getCardCallbacks(agentId: string): CardCallbackBag {
      const cache = cardHandlersRef.current!;
      let bag = cache.get(agentId);
      if (!bag) {
        bag = {
          run: (action) => void latestPanelRef.current?.run(agentId, action),
          onToggle: () => {
            latestPanelRef.current?.setExpandedMap((prev) => ({
              ...prev,
              [agentId]: !prev[agentId],
            }));
          },
          onTogglePrompt: () => {
            latestPanelRef.current?.setReturnOpenId((prev) => (prev === agentId ? null : prev));
            latestPanelRef.current?.setPromptOpenId((prev) => (prev === agentId ? null : agentId));
          },
          onPromptChange: (txt) => {
            draftVersions.current.set(agentId, (draftVersions.current.get(agentId) ?? 0) + 1);
            latestPanelRef.current?.setPromptDrafts((prev) => ({ ...prev, [agentId]: txt }));
          },
          onSendPrompt: () => {
            void latestPanelRef.current?.handleSendPrompt(agentId);
          },
          onToggleReturn: () => {
            latestPanelRef.current?.setPromptOpenId((prev) => (prev === agentId ? null : prev));
            latestPanelRef.current?.setReturnOpenId((prev) => (prev === agentId ? null : agentId));
          },
          onReturnDraftChange: (txt) => {
            returnDraftVersions.current.set(agentId, (returnDraftVersions.current.get(agentId) ?? 0) + 1);
            latestPanelRef.current?.setReturnDrafts((prev) => ({ ...prev, [agentId]: txt }));
          },
          onSubmitReturn: () => {
            const entry = latestPanelRef.current?.cardsByAgentId.get(agentId);
            if (entry) latestPanelRef.current?.handleReturnDeliverable(entry.card);
          },
          onClearAttention: () => {
            const entry = latestPanelRef.current?.cardsByAgentId.get(agentId);
            if (entry) latestPanelRef.current?.resolveMatter(entry.card, false);
          },
          onComplete: () => {
            const entry = latestPanelRef.current?.cardsByAgentId.get(agentId);
            if (entry) latestPanelRef.current?.resolveMatter(entry.card, true);
          },
          onArchive: () => {
            const entry = latestPanelRef.current?.cardsByAgentId.get(agentId);
            if (entry) {
              void latestPanelRef.current?.run(agentId, () => latestPanelRef.current!.handleArchive(entry.card));
            }
          },
          onUnarchive: () => {
            const entry = latestPanelRef.current?.cardsByAgentId.get(agentId);
            if (entry) {
              void latestPanelRef.current?.run(agentId, () => latestPanelRef.current!.handleUnarchive(entry.card));
            }
          },
          onAdoptRecommendation: (rec) => {
            const entry = latestPanelRef.current?.cardsByAgentId.get(agentId);
            if (entry) latestPanelRef.current?.handleAdoptRecommendation(entry.card, rec);
          },
          onStopMatter: () => {
            const entry = latestPanelRef.current?.cardsByAgentId.get(agentId);
            if (entry) latestPanelRef.current?.handleStopMatter(entry.card);
          },
          moveUp: () => {
            const entry = latestPanelRef.current?.cardsByAgentId.get(agentId);
            if (entry) latestPanelRef.current?.move(entry.card, entry.section, -1);
          },
          moveDown: () => {
            const entry = latestPanelRef.current?.cardsByAgentId.get(agentId);
            if (entry) latestPanelRef.current?.move(entry.card, entry.section, 1);
          },
        };
        cache.set(agentId, bag);
      }
      return bag;
    }

    return (
      <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]} testID="paseo-matter-board-panel">
        {driver}
        {OptionalBoardRpcErrorBoundary ? <BoardInspectDiffRpcSlot targetRef={inspectDiffRpcRef} /> : null}
        {OptionalBoardRpcErrorBoundary ? <BoardResolveFileRpcSlot targetRef={resolveFileRpcRef} /> : null}
        {host.id && GlobalInboxDriver ? (
          <GlobalInboxDriver key={`board-global-inbox:${host.id}`} hostId={host.id} />
        ) : null}
        {snapshot && (connectionStatus === "error" || boardStatus === "error") && (
          <View style={styles.banner} testID="matter-board-disconnected">
            <Text style={[styles.memberTitle, { color: theme.colors.statusWarning }]}>{t("boardDisconnected")}</Text>
            <Action label={t("resync")} accessibilityLabel={t("resyncBoard")} color={theme.colors.accent} onPress={retryBoard} />
          </View>
        )}
        <View
          style={[
            styles.scopeBar,
            {
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            },
          ]}
          testID="matter-board-scope-bar"
        >
          <View
            style={[
              styles.scopeSegmented,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: boardScope === "workspace" }}
              testID="matter-board-scope-workspace"
              onPress={() => setBoardScope("workspace")}
              style={({ pressed }) => [
                styles.scopeTab,
                desktopCompact && styles.scopeTabCompact,
                boardScope === "workspace"
                  ? activeScopeTabStyle
                  : inactiveScopeTabStyle,
                { opacity: pressed ? 0.78 : 1 },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.scopeTabText,
                  {
                    color: boardScope === "workspace" ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontWeight: boardScope === "workspace" ? "600" : "500",
                  },
                ]}
              >
                {t("boardScopeCurrentWorkspace")}
              </Text>
              {visibleCount > 0 ? (
                <View
                  style={[
                    styles.scopeCountBadge,
                    {
                      borderColor: "transparent",
                      backgroundColor: workspaceCountBg,
                    },
                  ]}
                  testID="matter-board-scope-workspace-count"
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.scopeCountBadgeText,
                      { color: boardScope === "workspace" ? theme.colors.foreground : theme.colors.foregroundMuted },
                    ]}
                  >
                    {visibleCount}
                  </Text>
                </View>
              ) : null}
            </Pressable>
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: boardScope === "inbox" }}
              testID="matter-board-scope-inbox"
              onPress={() => {
                setOpenFilterMenu(null);
                setBoardScope("inbox");
              }}
              style={({ pressed }) => [
                styles.scopeTab,
                desktopCompact && styles.scopeTabCompact,
                boardScope === "inbox"
                  ? activeScopeTabStyle
                  : inactiveScopeTabStyle,
                { opacity: pressed ? 0.78 : 1 },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.scopeTabText,
                  {
                    color: boardScope === "inbox" ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontWeight: boardScope === "inbox" ? "600" : "500",
                  },
                ]}
              >
                {t("boardScopeGlobalInbox")}
              </Text>
              {globalInboxCount > 0 ? (
                <View
                  style={[
                    styles.scopeCountBadge,
                    {
                      borderColor: inboxBadgeBorder,
                      backgroundColor: inboxBadgeBg,
                    },
                  ]}
                  testID="matter-board-scope-inbox-count"
                >
                  <Text numberOfLines={1} style={[styles.scopeCountBadgeText, { color: inboxBadgeText }]}>
                    {globalInboxCount}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          </View>
        </View>

        {boardScope === "workspace" ? (
          <View
            style={[styles.header, { borderBottomColor: theme.colors.border }]}
            testID="matter-board-workspace-header"
          >
            <View style={styles.headerLeft}>
              <Icon icon={companionIcons.kanban} size={13} color={theme.colors.foregroundMuted} />
              <Text numberOfLines={1} style={[headingStyle(theme), { flexShrink: 1 }]}>
                {t("tasks")}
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
                  hitSlop={5}
                  disabled={!connected}
                  accessibilityLabel={t("cycleRoot")}
                  accessibilityValue={{ text: activeRootLabel }}
                  accessibilityState={{ expanded: activeFilterMenu === "root", disabled: !connected }}
                  testID="matter-filter-chip-root"
                  onPress={() => toggleFilterMenu("root")}
                  style={({ pressed }) => [
                    styles.chipBtn,
                    desktopCompact && styles.chipBtnCompact,
                    {
                      borderColor: rootChipActive ? activeChipBorder : theme.colors.border,
                      backgroundColor: rootChipActive ? activeChipBg : theme.colors.surface1,
                      maxWidth: 100,
                      opacity: pressed ? 0.72 : 1,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      captionStyle(theme),
                      styles.chipLabel,
                      rootChipActive && { color: activeChipText, fontWeight: "600" },
                    ]}
                  >
                    {activeRootLabel}
                  </Text>
                  {(activeFilterMenu === "root" ? chipChevronUp : chipChevronDown) ? (
                    <Icon
                      icon={(activeFilterMenu === "root" ? chipChevronUp : chipChevronDown)!}
                      size={10}
                      color={rootChipActive ? activeChipText : theme.colors.foregroundMuted}
                    />
                  ) : null}
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                hitSlop={5}
                disabled={!connected}
                accessibilityLabel={t("cycleSort")}
                accessibilityValue={{ text: sortLabel }}
                accessibilityState={{ expanded: activeFilterMenu === "sort", disabled: !connected }}
                testID="matter-filter-chip-sort"
                onPress={() => toggleFilterMenu("sort")}
                style={({ pressed }) => [
                  styles.chipBtn,
                  desktopCompact && styles.chipBtnCompact,
                  {
                    borderColor: sortChipActive ? activeChipBorder : theme.colors.border,
                    backgroundColor: sortChipActive ? activeChipBg : theme.colors.surface1,
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    captionStyle(theme),
                    styles.chipLabel,
                    sortChipActive && { color: activeChipText, fontWeight: "600" },
                  ]}
                >
                  {sortLabel}
                </Text>
                {(activeFilterMenu === "sort" ? chipChevronUp : chipChevronDown) ? (
                  <Icon
                    icon={(activeFilterMenu === "sort" ? chipChevronUp : chipChevronDown)!}
                    size={10}
                    color={sortChipActive ? activeChipText : theme.colors.foregroundMuted}
                  />
                ) : null}
              </Pressable>
              <Pressable
                accessibilityRole="button"
                hitSlop={5}
                accessibilityLabel={t("cycleTime")}
                accessibilityValue={{ text: timeLabel }}
                accessibilityState={{ expanded: activeFilterMenu === "time" }}
                testID="matter-filter-chip-time"
                onPress={() => toggleFilterMenu("time")}
                style={({ pressed }) => [
                  styles.chipBtn,
                  desktopCompact && styles.chipBtnCompact,
                  {
                    borderColor: timeChipActive ? activeChipBorder : theme.colors.border,
                    backgroundColor: timeChipActive ? activeChipBg : theme.colors.surface1,
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    captionStyle(theme),
                    styles.chipLabel,
                    timeChipActive && { color: activeChipText, fontWeight: "600" },
                  ]}
                >
                  {timeLabel}
                </Text>
                {(activeFilterMenu === "time" ? chipChevronUp : chipChevronDown) ? (
                  <Icon
                    icon={(activeFilterMenu === "time" ? chipChevronUp : chipChevronDown)!}
                    size={10}
                    color={timeChipActive ? activeChipText : theme.colors.foregroundMuted}
                  />
                ) : null}
              </Pressable>
            </View>
          </View>
        ) : null}

        {boardScope === "inbox" ? (
          GlobalInboxPanel ? (
            <GlobalInboxPanel
              entries={globalInboxEntries}
              titleMode={displayPrefs?.titleMode === "name" ? "name" : "title"}
              theme={theme}
              compact={layout.compact}
              onOpenAgent={stableOpenAgent}
            />
          ) : null
        ) : (
          <>
        {activeFilterMenu ? (
          <View
            style={[
              styles.filterMenuPanel,
              {
                borderBottomColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
            testID={`matter-filter-menu-${activeFilterMenu}`}
          >
            <View style={styles.filterMenuHeader}>
              <Text style={[styles.filterMenuTitle, { color: theme.colors.foregroundMuted }]}>
                {t(
                  activeFilterMenu === "root"
                    ? "filterRootLabel"
                    : activeFilterMenu === "sort"
                      ? "filterSortLabel"
                      : "filterTimeLabel",
                )}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("collapse")}
                testID="matter-filter-menu-close"
                onPress={() => setOpenFilterMenu(null)}
                style={({ pressed }) => [
                  styles.filterMenuClose,
                  { opacity: pressed ? 0.65 : 1 },
                ]}
              >
                {menuCloseIcon ? (
                  <Icon icon={menuCloseIcon} size={11} color={theme.colors.foregroundMuted} />
                ) : (
                  <Text style={[styles.filterMenuTitle, { color: theme.colors.foregroundMuted }]}>×</Text>
                )}
              </Pressable>
            </View>
            <View style={styles.filterMenuOptions}>
              {activeFilterMenu === "root"
                ? rootFilterOptions.map((option) => (
                    <Pressable
                      key={option.key}
                      accessibilityRole="button"
                      accessibilityState={{ selected: option.selected }}
                      testID={`matter-filter-option-root-${option.key}`}
                      onPress={() => void handleSelectRootView(option.value)}
                      style={({ pressed }) => [
                        styles.filterOptionPill,
                        desktopCompact && styles.filterOptionPillCompact,
                        {
                          borderColor: option.selected ? activeChipBorder : theme.colors.border,
                          backgroundColor: option.selected ? activeChipBg : theme.colors.surface0,
                          opacity: pressed ? 0.72 : 1,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.filterOptionText,
                          { color: option.selected ? activeChipText : theme.colors.foreground },
                          option.selected && styles.filterOptionTextSelected,
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  ))
                : activeFilterMenu === "sort"
                  ? sortFilterOptions.map((option) => (
                      <Pressable
                        key={option.key}
                        accessibilityRole="button"
                        accessibilityState={{ selected: option.selected }}
                        testID={`matter-filter-option-sort-${option.key}`}
                        onPress={() => void handleSelectSortMode(option.value)}
                        style={({ pressed }) => [
                          styles.filterOptionPill,
                          desktopCompact && styles.filterOptionPillCompact,
                          {
                            borderColor: option.selected ? activeChipBorder : theme.colors.border,
                            backgroundColor: option.selected ? activeChipBg : theme.colors.surface0,
                            opacity: pressed ? 0.72 : 1,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.filterOptionText,
                            { color: option.selected ? activeChipText : theme.colors.foreground },
                            option.selected && styles.filterOptionTextSelected,
                          ]}
                        >
                          {option.label}
                        </Text>
                      </Pressable>
                    ))
                  : timeFilterOptions.map((option) => (
                      <Pressable
                        key={option.key}
                        accessibilityRole="button"
                        accessibilityState={{ selected: option.selected }}
                        testID={`matter-filter-option-time-${option.key}`}
                        onPress={() => handleSelectTimePreset(option.value)}
                        style={({ pressed }) => [
                          styles.filterOptionPill,
                          desktopCompact && styles.filterOptionPillCompact,
                          {
                            borderColor: option.selected ? activeChipBorder : theme.colors.border,
                            backgroundColor: option.selected ? activeChipBg : theme.colors.surface0,
                            opacity: pressed ? 0.72 : 1,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.filterOptionText,
                            { color: option.selected ? activeChipText : theme.colors.foreground },
                            option.selected && styles.filterOptionTextSelected,
                          ]}
                        >
                          {option.label}
                        </Text>
                      </Pressable>
                    ))}
            </View>
          </View>
        ) : null}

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
            {sections.map((section) => {
              if (section.items.length === 0) return null;
              const autoExpanded = section.key === "archived" && !!searchQuery.trim();
              const isCollapsed = !autoExpanded && Boolean(collapsedGroups[section.key]);
              return (
                <View key={section.key} style={styles.sectionBlock}>
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={4}
                    disabled={autoExpanded} accessibilityLabel={section.label}
                    accessibilityState={{ expanded: !isCollapsed, disabled: autoExpanded }}
                    onPress={() =>
                      setCollapsedGroups((prev) => ({ ...prev, [section.key]: !prev[section.key] }))
                    }
                    style={[styles.sectionHeader, desktopCompact && styles.sectionHeaderCompact]}
                  >
                    <Icon
                      icon={isCollapsed ? companionIcons.chevronRight : companionIcons.chevronDown}
                      size={12}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text style={[captionStyle(theme), { fontWeight: "600" }]}>{section.label}</Text>
                  </Pressable>

                  {!isCollapsed
                    ? section.items.map((card, index) => {
                        const callbacks = getCardCallbacks(card.agentId);
                        return (
                          <MatterBoardCardView
                            key={JSON.stringify([host.id, workspaceId, card.agentId])}
                            hostId={host.id}
                            submitted={submitted}
                            connected={connected}
                            run={callbacks.run}
                            moveUp={sortMode === "manual" && index > 0 ? callbacks.moveUp : undefined}
                            moveDown={sortMode === "manual" && index + 1 < section.items.length ? callbacks.moveDown : undefined}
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
                            returnOpen={returnOpenId === card.agentId}
                            returnDraft={returnDrafts[card.agentId] ?? ""}
                            busy={busyIds.has(card.agentId)}
                            onToggle={callbacks.onToggle}
                            onTogglePrompt={callbacks.onTogglePrompt}
                            onPromptChange={callbacks.onPromptChange}
                            onSendPrompt={callbacks.onSendPrompt}
                            onToggleReturn={callbacks.onToggleReturn}
                            onReturnDraftChange={callbacks.onReturnDraftChange}
                            onSubmitReturn={callbacks.onSubmitReturn}
                            onOpenAgent={stableOpenAgent}
                            onOpenEvidenceFile={stableOpenEvidenceFile}
                            onOpenEvidenceDiff={stableOpenEvidenceDiff}
                            onClearAttention={callbacks.onClearAttention}
                            onComplete={callbacks.onComplete}
                            onArchive={callbacks.onArchive}
                            onAdoptRecommendation={resolveCardFollowUpTarget(card) ? callbacks.onAdoptRecommendation : undefined}
                            onStopMatter={callbacks.onStopMatter}
                            confirmingStop={confirmStopId === (card.matterId || card.agentId)}
                            onUnarchive={callbacks.onUnarchive}
                          />
                        );
                      })
                    : null}
                </View>
              );
            })}
          </ScrollView>
        )}
          </>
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
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerLeft: { flexDirection: "row", alignItems: "center", gap: 5, flexGrow: 1, minWidth: 0 },
  runningBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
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
  scopeBar: {
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  scopeSegmented: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    padding: 2,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scopeTab: {
    flex: 1,
    minWidth: 0,
    minHeight: 26,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scopeTabCompact: {
    minHeight: 23,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  scopeTabText: {
    flexShrink: 1,
    fontSize: 11.5,
    lineHeight: 15,
  },
  scopeCountBadge: {
    flexShrink: 0,
    minWidth: 16,
    paddingHorizontal: 5,
    paddingVertical: 0.5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  scopeCountBadgeText: {
    fontSize: 10,
    fontWeight: "700",
    lineHeight: 13,
  },
  chipBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    minHeight: 26,
    minWidth: 0,
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipBtnCompact: {
    minHeight: 22,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  chipLabel: { flexShrink: 1, minWidth: 0 },
  filterMenuPanel: {
    paddingHorizontal: 8,
    paddingVertical: 5,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  filterMenuHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  filterMenuTitle: { fontSize: 10.5, fontWeight: "600", lineHeight: 14 },
  filterMenuClose: {
    minWidth: 22,
    minHeight: 22,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  filterMenuOptions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
  },
  filterOptionPill: {
    minHeight: 30,
    maxWidth: "100%",
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  filterOptionPillCompact: {
    minHeight: 24,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  filterOptionText: { fontSize: 11.5, lineHeight: 15 },
  filterOptionTextSelected: { fontWeight: "600" },
  searchRow: { paddingHorizontal: 8, paddingTop: 4, paddingBottom: 2 },
  searchRowCompact: { paddingTop: 3, paddingBottom: 2 },
  searchShell: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 30,
    paddingLeft: 8,
    paddingRight: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchShellCompact: {
    minHeight: 26,
    paddingLeft: 8,
    paddingRight: 4,
    borderRadius: 7,
  },
  searchInput: {
    flex: 1,
    minHeight: 30,
    paddingVertical: 3,
    paddingHorizontal: 0,
    fontSize: 12.5,
    textAlignVertical: "center",
    includeFontPadding: false,
  },
  searchInputCompact: {
    minHeight: 24,
    paddingVertical: 1,
    fontSize: 12,
  },
  searchClearBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  searchClearBtnCompact: {
    width: 22,
    height: 22,
    borderRadius: 11,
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
    minHeight: 30, justifyContent: "center",
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scrollContent: { paddingHorizontal: 8, paddingTop: 3, paddingBottom: 10, gap: 5 },
  sectionBlock: { gap: 4 },
  sectionHeader: {
    minHeight: 22,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 2,
    paddingVertical: 0,
  },
  sectionHeaderCompact: {
    minHeight: 20,
  },
  cardInner: { width: "100%", paddingHorizontal: 8, paddingVertical: 4, gap: 2 },
  summary: { justifyContent: "center", gap: 1, paddingVertical: 0 },
  banner: { flexDirection: "row", paddingHorizontal: 10, gap: 8, alignItems: "center" },
  memberTitle: { flex: 1, minWidth: 0, fontSize: 12, lineHeight: 17 },
  approval: { paddingHorizontal: 8, paddingTop: 5, borderLeftWidth: 2, marginLeft: 6 },
  detail: { fontSize: 11.5, lineHeight: 15.5 },
  domainMeta: { fontSize: 10, lineHeight: 13, fontVariant: ["tabular-nums"], flexShrink: 1 },
  peerWorkerHint: {
    paddingHorizontal: 6,
    paddingVertical: 2.5,
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth,
  },
  peerWorkerHintText: { fontSize: 10.5, lineHeight: 14 },
  decisionBox: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
    paddingLeft: 7,
    borderLeftWidth: 2,
    marginTop: 1,
  },
  decisionOutlineBtn: {
    minHeight: 26,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 7,
    borderWidth: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  decisionBtnText: { fontSize: 11.5, fontWeight: "600" },
  footerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    columnGap: 6,
    rowGap: 1,
  },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 2, rowGap: 1, marginLeft: -5, flexShrink: 1 },
  footerRight: { flexDirection: "row", alignItems: "center", gap: 4, marginLeft: "auto", flexShrink: 1 },
  touchAction: { minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center", flexShrink: 1 },
  touchActionCompact: { minHeight: 26, minWidth: 0, paddingHorizontal: 5, justifyContent: "center", alignItems: "center", flexShrink: 1 },
  archive: { minWidth: 24, minHeight: 24, borderRadius: 6, justifyContent: "center", alignItems: "center" },
  archiveDense: { minWidth: 22, minHeight: 22, width: 22, height: 22 },
  quickPromptRow: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: 1 },
  quickInput: {
    flex: 1,
    minHeight: 34,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 12.5,
    textAlignVertical: "center",
    includeFontPadding: false,
  },
  quickInputCompact: {
    minHeight: 28,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 7,
    fontSize: 12,
  },
  quickSendBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  quickSendBtnCompact: {
    width: 28,
    height: 28,
    borderRadius: 7,
  },
  evidenceBlock: { gap: 3, marginTop: 1 },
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
  evidenceSummary: { flex: 1, minWidth: 80, fontSize: 10.5, lineHeight: 14 },
  evidenceFilesList: { borderLeftWidth: 2, paddingLeft: 7, gap: 1.5, marginTop: 1 },
  evidenceFileBtn: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 4,
  },
  evidenceFilePath: { fontSize: 10.5, lineHeight: 14 },
  evidenceFilePathHovered: { textDecorationLine: "underline" },
});
