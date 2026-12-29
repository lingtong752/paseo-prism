import {
  Component,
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
  useAgent,
  usePaseo,
  useAgents,
  useRpc,
  useTranslation,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { completionDigest } from "../../shared/matter-summary";
import { batchDurationMs } from "../../shared/matter-timing";
import {
  mergeTimedDeliverableEvidence,
  type TimedDeliverableEvidenceInput,
} from "../../shared/matter-domain";
import type {
  AcceptanceDecision,
  DeliverableEvidence,
  DeliveryResult,
  MatterAcceptanceSummary,
  MatterCard,
  SubagentBatchEntry,
  SubagentResultPayload,
  VerificationStatus,
  WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts";
import {
  MATTER_PANEL_ID,
  boardAcceptDeliverableRpc,
  boardInspectDiffRpc,
  boardResolveFileRpc,
} from "../../shared/matter-contracts";
import { companionIcons } from "../icons";
import { useCompanionPreferences } from "../settings";
import { isDarkTheme } from "../status/comet-border";
import { useCachedWorkspaceBoardSnapshot } from "./board-store";
import { translateMatterGeneratedMessage } from "./generated-message";
import { matterMessages, type MatterTranslate } from "./messages";
import { shortenModelLabel } from "./model";
import { formatCompactElapsed } from "./execution-panel-model";
import { AgentMetadata, panelColors } from "./execution-panel-elements";
import {
  buildSubrepoDiffFilesCsv,
  normalizeSmartDiffCandidateFiles,
  openMatterAgentFromClient,
  openMatterAgentInMainPane,
  openSmartWorkspaceDiffInMainPane,
  openSmartWorkspaceFileInMainPane,
  openSubrepoDiffInMainPane,
  openWorkspaceDiffInMainPane,
  openWorkspaceFileInMainPane,
  type InspectWorkspaceDiffFn,
  type ResolveWorkspaceFileFn,
  type OpenWorkspaceNavigation,
  type OpenWorkspaceDiffInMainPaneInput,
  type OpenWorkspaceFileInMainPaneInput,
  type OpenWorkspacePanelResult,
} from "./open-agent";

type EvidenceAwareEntry = SubagentBatchEntry & {
  readonly evidence?: DeliverableEvidence;
};

type EvidenceAwarePayload = SubagentResultPayload & {
  readonly evidence?: DeliverableEvidence;
  readonly results?: readonly DeliveryResult[];
  readonly acceptance?: MatterAcceptanceSummary;
};

type AcceptDeliverableRpcInput = {
  workspaceId: string;
  agentId: string;
  matterId?: string;
  resultId?: string;
  decision: AcceptanceDecision;
  note?: string;
  completeMatter?: boolean;
  expectedResolutionToken?: string;
};

type AcceptDeliverableRpcOutput =
  | WorkspaceBoardSnapshot
  | { issue: "stale" }
  | { issue: "actionFailed"; error?: string | null };

export interface ResolveCompletionAcceptanceTargetOptions {
  readonly currentWorkspaceId?: string;
  readonly parentRole?: string | null;
  readonly parentAgentId?: string;
}

export interface CompletionAcceptanceTarget {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly matterId?: string;
  readonly resultId?: string;
  readonly completeMatter: boolean;
}

function shouldCompleteMatterOnAccept(
  matterId: string | undefined,
  options?: ResolveCompletionAcceptanceTargetOptions,
): boolean {
  if (trimNonEmpty(options?.parentRole)?.toLowerCase() === "lead") return false;
  const parentAgentId = trimNonEmpty(options?.parentAgentId);
  if (parentAgentId && matterId && matterId === parentAgentId) return false;
  return true;
}

function trimNonEmpty(value?: string | null): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

type AcceptDeliverableRpcFn = (
  input: AcceptDeliverableRpcInput,
) => Promise<AcceptDeliverableRpcOutput>;

const canBindLegacyAcceptDeliverableRpc =
  typeof useRpc === "function" && Boolean(boardAcceptDeliverableRpc);
const canBindAcceptDeliverableRpc =
  canBindLegacyAcceptDeliverableRpc && typeof useLayoutEffect === "function";
const canBindInspectDiffRpc =
  typeof useRpc === "function" &&
  typeof useLayoutEffect === "function" &&
  Boolean(boardInspectDiffRpc);
const canBindResolveFileRpc =
  typeof useRpc === "function" &&
  typeof useLayoutEffect === "function" &&
  Boolean(boardResolveFileRpc);

const DIFF_ROUTE_CACHE_TTL_MS = 10_000;
const DIFF_ROUTE_CACHE_MAX_ENTRIES = 24;

type CachedDiffRoute =
  | {
      readonly mode: "subrepo_fallback";
      readonly repoPath?: string;
      readonly filesCsv?: string;
    }
  | { readonly mode: "host_native" };

type CachedDiffRouteEntry =
  | { readonly status: "pending" }
  | { readonly status: "ready"; readonly expiresAt: number; readonly route: CachedDiffRoute };

const inspectDiffRouteCache = new WeakMap<
  InspectWorkspaceDiffFn,
  Map<string, CachedDiffRouteEntry>
>();

function buildDiffRouteCacheKey(
  workspaceId: string,
  candidateFiles?: readonly string[],
): string {
  const normalized =
    typeof normalizeSmartDiffCandidateFiles === "function"
      ? normalizeSmartDiffCandidateFiles(candidateFiles)
      : [];
  return `${workspaceId}\0${normalized.join("\0")}`;
}

function readFreshDiffRoute(
  inspectDiffRpc: InspectWorkspaceDiffFn,
  workspaceId: string,
  candidateFiles?: readonly string[],
): CachedDiffRoute | null {
  const bucket = inspectDiffRouteCache.get(inspectDiffRpc);
  if (!bucket) return null;
  const key = buildDiffRouteCacheKey(workspaceId, candidateFiles);
  const entry = bucket.get(key);
  if (!entry || entry.status !== "ready") return null;
  if (Date.now() >= entry.expiresAt) {
    bucket.delete(key);
    return null;
  }
  return entry.route;
}

function preprobeDiffRoute(
  inspectDiffRpc: InspectWorkspaceDiffFn,
  workspaceId: string,
  candidateFiles?: readonly string[],
): void {
  const cleanWorkspaceId = trimNonEmpty(workspaceId);
  if (!cleanWorkspaceId) return;
  let bucket = inspectDiffRouteCache.get(inspectDiffRpc);
  if (!bucket) {
    bucket = new Map();
    inspectDiffRouteCache.set(inspectDiffRpc, bucket);
  }
  const key = buildDiffRouteCacheKey(cleanWorkspaceId, candidateFiles);
  const existing = bucket.get(key);
  if (existing && (existing.status === "pending" || Date.now() < existing.expiresAt)) {
    return;
  }
  if (bucket.size >= DIFF_ROUTE_CACHE_MAX_ENTRIES) {
    const oldestKey = bucket.keys().next().value;
    if (oldestKey !== undefined) bucket.delete(oldestKey);
  }
  bucket.set(key, { status: "pending" });
  const cleanCandidates =
    typeof normalizeSmartDiffCandidateFiles === "function"
      ? normalizeSmartDiffCandidateFiles(candidateFiles)
      : [];
  void inspectDiffRpc({
    workspaceId: cleanWorkspaceId,
    ...(cleanCandidates.length > 0 ? { candidateFiles: cleanCandidates } : {}),
  }).then(
    (output) => {
      const route: CachedDiffRoute =
        output && output.mode === "subrepo_fallback"
          ? {
              mode: "subrepo_fallback",
              ...(output.repoPath ? { repoPath: output.repoPath } : {}),
              ...(typeof buildSubrepoDiffFilesCsv === "function"
                ? (() => {
                    const filesCsv = buildSubrepoDiffFilesCsv(
                      cleanCandidates,
                      output.resolvedFiles,
                    );
                    return filesCsv ? { filesCsv } : {};
                  })()
                : {}),
            }
          : { mode: "host_native" };
      bucket.set(key, {
        status: "ready",
        expiresAt: Date.now() + DIFF_ROUTE_CACHE_TTL_MS,
        route,
      });
    },
    () => {
      bucket.set(key, {
        status: "ready",
        expiresAt: Date.now() + DIFF_ROUTE_CACHE_TTL_MS,
        route: { mode: "host_native" },
      });
    },
  );
}

interface OptionalCompletionRpcBoundaryProps {
  readonly onError?: () => void;
  readonly children: ReactNode;
}

const OptionalCompletionRpcErrorBoundary: ComponentType<OptionalCompletionRpcBoundaryProps> | null =
  typeof Component === "function"
    ? class OptionalCompletionRpcBoundaryImpl extends Component<
        OptionalCompletionRpcBoundaryProps,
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

function AcceptDeliverableRpcConnector({
  targetRef,
  onAvailabilityChange,
}: {
  readonly targetRef: { current: AcceptDeliverableRpcFn | null };
  readonly onAvailabilityChange: (available: boolean) => void;
}) {
  const invoker = useRpc(boardAcceptDeliverableRpc);
  const fn = typeof invoker === "function" ? (invoker as AcceptDeliverableRpcFn) : null;
  useLayoutEffect(() => {
    targetRef.current = fn;
    onAvailabilityChange(Boolean(fn));
    return () => {
      if (targetRef.current === fn) {
        targetRef.current = null;
        onAvailabilityChange(false);
      }
    };
  }, [fn, onAvailabilityChange, targetRef]);
  return null;
}

function AcceptDeliverableRpcSlot({
  targetRef,
  onAvailabilityChange,
  onError,
}: {
  readonly targetRef: { current: AcceptDeliverableRpcFn | null };
  readonly onAvailabilityChange: (available: boolean) => void;
  readonly onError: () => void;
}) {
  if (!OptionalCompletionRpcErrorBoundary || !canBindAcceptDeliverableRpc) return null;
  return (
    <OptionalCompletionRpcErrorBoundary onError={onError}>
      <AcceptDeliverableRpcConnector
        targetRef={targetRef}
        onAvailabilityChange={onAvailabilityChange}
      />
    </OptionalCompletionRpcErrorBoundary>
  );
}

const useAcceptDeliverableRpcRef: () => { current: AcceptDeliverableRpcFn | null } =
  typeof useRef === "function"
    ? function useRealAcceptDeliverableRpcRef() {
        return useRef<AcceptDeliverableRpcFn | null>(null);
      }
    : function useStateAcceptDeliverableRpcRef() {
        return useState<{ current: AcceptDeliverableRpcFn | null }>({ current: null })[0];
      };

const useAcceptSlotCallback: typeof useCallback =
  typeof useCallback === "function"
    ? useCallback
    : (function usePassthroughAcceptSlotCallback<T>(callback: T): T {
        return callback;
      } as typeof useCallback);

const OptionalInspectDiffRpcErrorBoundary: ComponentType<{
  readonly onError?: () => void;
  readonly children: ReactNode;
}> | null =
  typeof Component === "function"
    ? class OptionalInspectDiffRpcBoundaryImpl extends Component<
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

function InspectDiffRpcConnector({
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

function InspectDiffRpcSlot({
  targetRef,
}: {
  readonly targetRef: { current: InspectWorkspaceDiffFn | null };
}) {
  if (!OptionalInspectDiffRpcErrorBoundary || !canBindInspectDiffRpc) return null;
  return (
    <OptionalInspectDiffRpcErrorBoundary
      onError={() => {
        targetRef.current = null;
      }}
    >
      <InspectDiffRpcConnector targetRef={targetRef} />
    </OptionalInspectDiffRpcErrorBoundary>
  );
}

const useInspectDiffRpcRef: () => { current: InspectWorkspaceDiffFn | null } =
  typeof useRef === "function"
    ? function useRealInspectDiffRpcRef() {
        return useRef<InspectWorkspaceDiffFn | null>(null);
      }
    : function useStateInspectDiffRpcRef() {
        return useState<{ current: InspectWorkspaceDiffFn | null }>({ current: null })[0];
      };

function ResolveFileRpcConnector({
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

function ResolveFileRpcSlot({
  targetRef,
}: {
  readonly targetRef: { current: ResolveWorkspaceFileFn | null };
}) {
  if (!OptionalInspectDiffRpcErrorBoundary || !canBindResolveFileRpc) return null;
  return (
    <OptionalInspectDiffRpcErrorBoundary
      onError={() => {
        targetRef.current = null;
      }}
    >
      <ResolveFileRpcConnector targetRef={targetRef} />
    </OptionalInspectDiffRpcErrorBoundary>
  );
}

const useResolveFileRpcRef: () => { current: ResolveWorkspaceFileFn | null } =
  typeof useRef === "function"
    ? function useRealResolveFileRpcRef() {
        return useRef<ResolveWorkspaceFileFn | null>(null);
      }
    : function useStateResolveFileRpcRef() {
        return useState<{ current: ResolveWorkspaceFileFn | null }>({ current: null })[0];
      };

const useOptionalCompletionEffect: (effect: () => void, deps: readonly unknown[]) => void =
  typeof useEffect === "function"
    ? function useLiveCompletionEffect(effect, deps) {
        useEffect(effect, deps);
      }
    : function useNoopCompletionEffect() {};

const useLegacyAcceptDeliverableRpc: () => AcceptDeliverableRpcFn | null =
  !OptionalCompletionRpcErrorBoundary && canBindLegacyAcceptDeliverableRpc
    ? function useDirectAcceptDeliverableRpc() {
        const invoker = useRpc(boardAcceptDeliverableRpc);
        return typeof invoker === "function" ? (invoker as AcceptDeliverableRpcFn) : null;
      }
    : function useNoopAcceptDeliverableRpc() {
        return null;
      };

const useCachedBoardSnapshotHook: (
  workspaceId: string | null | undefined,
  hostId?: string,
) => WorkspaceBoardSnapshot | null =
  typeof useCachedWorkspaceBoardSnapshot === "function"
    ? function useLiveCachedBoardSnapshot(workspaceId, hostId) {
        return hostId
          ? useCachedWorkspaceBoardSnapshot(workspaceId ?? null, hostId)
          : useCachedWorkspaceBoardSnapshot(workspaceId ?? null);
      }
    : function useNoopCachedBoardSnapshot() {
        return null;
      };

const useCompletionMountedRef: () => { current: boolean } =
  typeof useRef === "function" && typeof useEffect === "function"
    ? function useTrackedMountedRef() {
        const mountedRef = useRef(true);
        useEffect(() => {
          mountedRef.current = true;
          return () => {
            mountedRef.current = false;
          };
        }, [mountedRef]);
        return mountedRef;
      }
    : typeof useRef === "function"
      ? function useStaticMountedRef() {
          return useRef(true);
        }
      : function useStateMountedRef() {
          return useState({ current: true })[0];
        };

const useOptionalToast: () => ReturnType<typeof useToast> | undefined =
  typeof useToast === "function" ? useToast : () => undefined;

const useAgentWorkspaceId: (agentId: string) => string | undefined =
  typeof useAgent === "function"
    ? (agentId) => useAgent(agentId, (agent) => agent?.workspaceId) ?? undefined
    : () => undefined;

const useAgentParentRole: (agentId: string) => string | null =
  typeof useAgent === "function"
    ? (agentId) => useAgent(agentId, (agent) => agent?.labels?.["matter.role"] ?? null) ?? null
    : () => null;

function findMatchedBoardCard(
  snapshot: WorkspaceBoardSnapshot | null,
  target: CompletionAcceptanceTarget | null,
): MatterCard | null {
  const matters = snapshot?.matters;
  if (!target || !Array.isArray(matters) || matters.length === 0) return null;
  if (target.matterId) {
    const byMatter = matters.find((card) => card.matterId === target.matterId);
    if (byMatter) return byMatter;
  }
  const matterCompatible = (card: MatterCard) =>
    !target.matterId || !card.matterId || card.matterId === target.matterId;
  if (target.resultId) {
    const byResult = matters.find(
      (card) =>
        matterCompatible(card) &&
        Boolean(card.results?.some((result) => result.resultId === target.resultId)),
    );
    if (byResult) return byResult;
  }
  return (
    matters.find(
      (card) =>
        matterCompatible(card) &&
        (card.agentId === target.agentId ||
          card.matterId === target.agentId ||
          Boolean(card.results?.some((result) => result.agentId === target.agentId))),
    ) ?? null
  );
}

function isMatchedBoardCardAccepted(
  card: MatterCard | null,
  target: CompletionAcceptanceTarget | null,
): boolean {
  if (!card || !target) return false;
  if (card.status === "done") return true;
  const cardAcceptance = card.acceptance as
    | (MatterAcceptanceSummary & { readonly decision?: AcceptanceDecision | null })
    | undefined;
  if (cardAcceptance?.decision === "accepted") return true;
  const cardResults = card.results;
  if (!Array.isArray(cardResults) || cardResults.length === 0) return false;
  if (target.resultId) {
    const matchedResult = cardResults.find((result) => result.resultId === target.resultId);
    return matchedResult?.acceptanceDecision === "accepted";
  }
  const agentResults = cardResults.filter((result) => result.agentId === target.agentId);
  if (agentResults.length > 0) {
    return agentResults.every((result) => result.acceptanceDecision === "accepted");
  }
  if (target.completeMatter && card.agentId === target.agentId) {
    return cardResults.every((result) => result.acceptanceDecision === "accepted");
  }
  return false;
}

/**
 * Determines whether a completion card is eligible for card-level inline acceptance
 * (Accept / Return for evidence).
 *
 * Safety boundary: pure peer-worker aggregate cards (`isPeerWorkerGroup === true`, or
 * multi-member cards whose entries span multiple `matterId`s or lack a shared non-empty
 * `matterId`) NEVER receive card-level accept/return controls.
 */
export function resolveCompletionAcceptanceTarget(
  data: EvidenceAwarePayload,
  entries: readonly EvidenceAwareEntry[],
  options?: ResolveCompletionAcceptanceTargetOptions,
): CompletionAcceptanceTarget | null {
  if (!entries.length) return null;
  if (data.isPeerWorkerGroup === true) return null;
  if (entries.some((entry) => entry.outcome === "failed")) return null;
  if (entries.every((entry) => entry.turnOutcome === "canceled")) return null;

  if (entries.length === 1) {
    const single = entries[0];
    const workspaceId =
      trimNonEmpty(options?.currentWorkspaceId) ??
      trimNonEmpty(data.workspaceId) ??
      trimNonEmpty(single.workspaceId);
    const agentId = trimNonEmpty(single.agentId) ?? trimNonEmpty(data.agentId);
    if (!workspaceId || !agentId) return null;
    const matchedResult =
      data.results?.find((result) => result.agentId === agentId) ??
      (data.results?.length === 1 ? data.results[0] : undefined);
    const matterId =
      trimNonEmpty(single.matterId) ??
      trimNonEmpty(data.matterId) ??
      trimNonEmpty(matchedResult?.matterId) ??
      undefined;
    const resultId =
      trimNonEmpty(single.resultId) ??
      trimNonEmpty(data.resultId) ??
      trimNonEmpty(matchedResult?.resultId) ??
      undefined;
    return {
      workspaceId,
      agentId,
      ...(matterId ? { matterId } : {}),
      ...(resultId ? { resultId } : {}),
      completeMatter: shouldCompleteMatterOnAccept(matterId, options),
    };
  }

  const entryMatterIds = entries.map((entry) => trimNonEmpty(entry.matterId));
  const uniqueMatterIds = new Set(entryMatterIds.filter((id): id is string => id !== null));
  if (entryMatterIds.some((id) => id === null) || uniqueMatterIds.size !== 1) {
    return null;
  }
  const sharedMatterId = [...uniqueMatterIds][0];
  const workspaceId =
    trimNonEmpty(options?.currentWorkspaceId) ??
    trimNonEmpty(data.workspaceId) ??
    trimNonEmpty(entries[0]?.workspaceId);
  const agentId = trimNonEmpty(data.agentId) ?? trimNonEmpty(entries[0]?.agentId);
  if (!workspaceId || !agentId) return null;
  const resultId =
    trimNonEmpty(data.resultId) ??
    (data.results?.length === 1 ? trimNonEmpty(data.results[0].resultId) : null) ??
    undefined;
  return {
    workspaceId,
    agentId,
    matterId: sharedMatterId,
    ...(resultId ? { resultId } : {}),
    completeMatter: shouldCompleteMatterOnAccept(sharedMatterId, options),
  };
}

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
  const uniqueFiles = new Set<string>();
  const collectFiles = (evidence?: DeliverableEvidence | null) => {
    for (const filePath of evidence?.changedFiles ?? []) {
      const trimmed = filePath.trim();
      if (trimmed) uniqueFiles.add(trimmed);
    }
  };
  collectFiles(input.evidence);
  for (const result of input.results ?? []) {
    collectFiles(result.evidence);
  }
  for (const entry of input.entries ?? []) {
    collectFiles(entry.evidence);
  }

  const changedFiles = [...uniqueFiles];
  const changedFileCount = Math.max(changedFiles.length, input.acceptance?.changedFileCount ?? 0);
  const returnedCount = Math.max(
    (input.results ?? []).filter((result) => result.acceptanceDecision === "returned").length,
    input.acceptance?.returnedCount ?? 0,
  );
  const timedInputs: TimedDeliverableEvidenceInput[] = [];
  for (const entry of input.entries ?? []) {
    if (!entry.evidence) continue;
    timedInputs.push({
      agentId: entry.agentId,
      batchId: null,
      finishedAt: entry.finishedAt,
      evidence: entry.evidence,
    });
  }
  for (const result of input.results ?? []) {
    if (!result.evidence) continue;
    timedInputs.push({
      agentId: result.agentId,
      batchId: result.batchId,
      finishedAt: result.finishedAt,
      evidence: result.evidence,
    });
  }

  const hasAnySignal =
    Boolean(input.evidence) ||
    timedInputs.length > 0 ||
    Boolean(input.acceptance?.verificationStatus) ||
    changedFileCount > 0 ||
    returnedCount > 0;
  if (!hasAnySignal) return null;

  const topStatus = input.evidence?.verificationStatus;
  const topSummary = input.evidence?.testSummary?.trim() || null;
  const hasAuthoritativeTopEvidence = Boolean(
    input.evidence &&
      (topStatus === "passed" || topStatus === "failed" || Boolean(topSummary)),
  );
  if (hasAuthoritativeTopEvidence && input.evidence) {
    return {
      verificationStatus: topStatus ?? input.acceptance?.verificationStatus ?? "unverified",
      changedFiles,
      changedFileCount,
      testSummary: topSummary,
      returnedCount,
    };
  }

  const merged = timedInputs.length > 0 ? mergeTimedDeliverableEvidence(timedInputs) : null;
  const verificationStatus: VerificationStatus =
    merged && merged.verificationStatus !== "unverified"
      ? merged.verificationStatus
      : input.acceptance?.verificationStatus ?? merged?.verificationStatus ?? "unverified";

  return {
    verificationStatus,
    changedFiles,
    changedFileCount,
    testSummary: merged?.testSummary ?? topSummary,
    returnedCount,
  };
}

function CompletionEvidenceBar({
  id,
  evidence,
  expanded,
  onToggleFiles,
  onOpenFile,
  onOpenDiff,
  hoveredKey,
  onHoverKey,
  colors,
  t,
  nested,
}: {
  id: string;
  evidence: SummarizedCompletionEvidence;
  expanded: boolean;
  onToggleFiles: () => void;
  onOpenFile?: (filePath: string) => void;
  onOpenDiff?: () => void;
  hoveredKey?: string | null;
  onHoverKey?: (key: string | null) => void;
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
  const diffHoverKey = `diff:${id}`;
  const diffHovered = hoveredKey === diffHoverKey;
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
              },
              pressed && styles.pressed,
            ]}
            testID={`matter-completion-evidence-diff-${id}`}
          >
            <Text numberOfLines={1} style={[styles.evidenceFilePillText, { color: colors.running ?? "#4338ca" }]}>
              {t("evidenceViewDiff")}
            </Text>
          </Pressable>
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
          {evidence.changedFiles.map((filePath, index) => {
            const fileHoverKey = `file:${id}:${index}`;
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
                  pressed && styles.pressed,
                ]}
                testID={`matter-completion-evidence-file-${id}-${index}`}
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

function openCompletionEvidenceFile(
  client: PluginClientContext | undefined,
  input: OpenWorkspaceFileInMainPaneInput,
): OpenWorkspacePanelResult {
  if (typeof openWorkspaceFileInMainPane === "function") {
    return openWorkspaceFileInMainPane(client, input);
  }
  input.onError?.();
  return { ok: false };
}

function openCompletionEvidenceDiff(
  client: PluginClientContext | undefined,
  input: OpenWorkspaceDiffInMainPaneInput,
): OpenWorkspacePanelResult {
  if (typeof openWorkspaceDiffInMainPane === "function") {
    return openWorkspaceDiffInMainPane(client, input);
  }
  input.onError?.();
  return { ok: false };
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

interface BatchTreeCardProps {
  client: PluginClientContext;
  data: EvidenceAwarePayload;
  entries: readonly EvidenceAwareEntry[];
  theme: PluginTimelineItemProps<SubagentResultPayload>["theme"];
  compact: boolean;
  currentWorkspaceId?: string;
  parentRole?: string | null;
  parentAgentId?: string;
  hostId?: string;
  navigation?: OpenWorkspaceNavigation;
  onRetry?: (entry: SubagentBatchEntry, title: string) => void;
  onOpenBoard?: () => void;
  retryingIds?: ReadonlySet<string>;
}

function BatchTreeCardBody({
  client,
  data,
  entries,
  theme,
  compact,
  currentWorkspaceId,
  parentRole,
  parentAgentId,
  hostId,
  navigation,
  onRetry,
  onOpenBoard,
  retryingIds,
  acceptDeliverableRpcRef,
  canAcceptDeliverable,
}: BatchTreeCardProps & {
  readonly acceptDeliverableRpcRef?: { current: AcceptDeliverableRpcFn | null };
  readonly canAcceptDeliverable?: boolean;
}) {
  const { t } = useTranslation(matterMessages);
  const toast = useOptionalToast();
  const legacyAcceptDeliverableRpc = useLegacyAcceptDeliverableRpc();
  const failedCount = entries.filter((e) => e.outcome === "failed").length;
  const hasFailed = failedCount > 0;
  const multiple = entries.length > 1;
  const [treeExpanded, setTreeExpanded] = useState(hasFailed);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(
    entries.find(e => e.outcome === "failed")?.agentId ?? (!data.entries?.length ? entries[0].agentId : null),
  );
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [expandedEvidenceIds, setExpandedEvidenceIds] = useState<Record<string, boolean>>({});
  const [acceptanceState, setAcceptanceState] = useState<"accepted" | "returned" | null>(null);
  const [returnOpen, setReturnOpen] = useState(false);
  const [returnDraft, setReturnDraft] = useState("");
  const [acceptanceBusy, setAcceptanceBusy] = useState(false);
  const [acceptanceLock] = useState({ inFlight: false });
  const mountedRef = useCompletionMountedRef();
  const inspectDiffRpcRef = useInspectDiffRpcRef();
  const resolveFileRpcRef = useResolveFileRpcRef();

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
  const acceptanceTarget = resolveCompletionAcceptanceTarget(data, entries, {
    currentWorkspaceId,
    parentRole,
    parentAgentId,
  });
  const liveBoardSnapshot = useCachedBoardSnapshotHook(
    acceptanceTarget?.workspaceId ?? null,
    hostId,
  );
  const matchedBoardCard = findMatchedBoardCard(liveBoardSnapshot, acceptanceTarget);
  const expectedResolutionToken = trimNonEmpty(matchedBoardCard?.resolutionToken) ?? undefined;
  const payloadAcceptance = data.acceptance as
    | (MatterAcceptanceSummary & { readonly decision?: AcceptanceDecision | null })
    | undefined;
  const initialAccepted = Boolean(
    acceptanceTarget &&
      (payloadAcceptance?.decision === "accepted" ||
        (data.results?.length &&
          data.results.every((result) => result.acceptanceDecision === "accepted"))),
  );
  const boardAccepted = isMatchedBoardCardAccepted(matchedBoardCard, acceptanceTarget);
  const effectiveAcceptanceState: "accepted" | "returned" | null =
    acceptanceState === "accepted" || boardAccepted
      ? "accepted"
      : acceptanceState ?? (initialAccepted ? "accepted" : null);
  const hasAcceptDeliverableRpc = OptionalCompletionRpcErrorBoundary
    ? Boolean(canAcceptDeliverable)
    : Boolean(legacyAcceptDeliverableRpc);
  const showAcceptanceBar = Boolean(
    acceptanceTarget && (hasAcceptDeliverableRpc || effectiveAcceptanceState),
  );
  const batchTargetWorkspaceId =
    trimNonEmpty(data.workspaceId) ??
    trimNonEmpty(entries[0]?.workspaceId) ??
    trimNonEmpty(currentWorkspaceId) ??
    "";
  const batchTargetAgentId =
    trimNonEmpty(entries.find((entry) => trimNonEmpty(entry.workspaceId) === batchTargetWorkspaceId)?.agentId) ??
    trimNonEmpty(entries[0]?.agentId) ??
    trimNonEmpty(data.agentId) ??
    undefined;
  const batchCandidateFiles = batchEvidence?.changedFiles ?? [];
  const batchCandidateFilesKey = batchCandidateFiles.join("\0");
  const batchHasChangedFiles = Boolean(batchEvidence && batchEvidence.changedFileCount > 0);
  useOptionalCompletionEffect(() => {
    const inspectDiffRpc = inspectDiffRpcRef.current;
    if (!inspectDiffRpc || !batchHasChangedFiles || !batchTargetWorkspaceId) return;
    preprobeDiffRoute(inspectDiffRpc, batchTargetWorkspaceId, batchCandidateFiles);
  }, [batchTargetWorkspaceId, batchCandidateFilesKey, batchHasChangedFiles, inspectDiffRpcRef]);
  const openEvidenceFileForWorkspace = (
    targetWsId: string,
    filePath: string,
    targetAgentId?: string,
  ) => {
    const baseInput: OpenWorkspaceFileInMainPaneInput = {
      path: filePath,
      targetWorkspaceId: targetWsId,
      currentWorkspaceId: currentWorkspaceId || data.workspaceId || targetWsId,
      ...(targetAgentId ? { targetAgentId } : {}),
      ...(hostId ? { hostId } : {}),
      ...(navigation ? { navigation } : {}),
      hideExplorer: compact,
      onError: () => toast?.error?.(t("openEvidenceFileError")),
    };
    const notifyCrossWorkspaceIfNeeded = (result: OpenWorkspacePanelResult) => {
      if (result.ok && result.openedInOtherWorkspace) {
        toast?.show?.(t("openedInTargetWorkspace"), { variant: "info" });
      }
    };
    const resolveFileRpc = resolveFileRpcRef.current;
    if (!resolveFileRpc || typeof openSmartWorkspaceFileInMainPane !== "function") {
      notifyCrossWorkspaceIfNeeded(openCompletionEvidenceFile(client, baseInput));
      return;
    }
    void openSmartWorkspaceFileInMainPane(client, {
      ...baseInput,
      resolveFile: resolveFileRpc,
    }).then((result) => {
      if (!mountedRef.current) return;
      notifyCrossWorkspaceIfNeeded(result);
    });
  };
  const openEvidenceDiffForWorkspace = (
    targetWsId: string,
    targetAgentId?: string,
    candidateFiles?: readonly string[],
  ) => {
    const baseInput: OpenWorkspaceDiffInMainPaneInput = {
      targetWorkspaceId: targetWsId,
      currentWorkspaceId: currentWorkspaceId || data.workspaceId || targetWsId,
      ...(targetAgentId ? { targetAgentId } : {}),
      ...(hostId ? { hostId } : {}),
      ...(navigation ? { navigation } : {}),
      hideExplorer: compact,
      onError: () => toast?.error?.(t("openEvidenceDiffError")),
    };
    const notifyCrossWorkspaceIfNeeded = (result: OpenWorkspacePanelResult) => {
      if (result.ok && result.openedInOtherWorkspace) {
        toast?.show?.(t("openedInTargetWorkspace"), { variant: "info" });
      }
    };
    const inspectDiffRpc = inspectDiffRpcRef.current;
    if (!inspectDiffRpc || typeof openSmartWorkspaceDiffInMainPane !== "function") {
      notifyCrossWorkspaceIfNeeded(openCompletionEvidenceDiff(client, baseInput));
      return;
    }
    const cachedRoute = readFreshDiffRoute(inspectDiffRpc, targetWsId, candidateFiles);
    if (cachedRoute) {
      if (
        cachedRoute.mode === "subrepo_fallback" &&
        typeof openSubrepoDiffInMainPane === "function"
      ) {
        notifyCrossWorkspaceIfNeeded(
          openSubrepoDiffInMainPane(client, {
            ...baseInput,
            ...(cachedRoute.repoPath ? { repoPath: cachedRoute.repoPath } : {}),
            ...(cachedRoute.filesCsv ? { filesCsv: cachedRoute.filesCsv } : {}),
          }),
        );
        return;
      }
      notifyCrossWorkspaceIfNeeded(openCompletionEvidenceDiff(client, baseInput));
      return;
    }
    void openSmartWorkspaceDiffInMainPane(client, {
      ...baseInput,
      inspectDiff: inspectDiffRpc,
      ...(candidateFiles?.length ? { candidateFiles } : {}),
    }).then((result) => {
      if (!mountedRef.current) return;
      notifyCrossWorkspaceIfNeeded(result);
    });
  };
  const handleAcceptDeliverable = () => {
    const acceptDeliverableRpc = OptionalCompletionRpcErrorBoundary
      ? acceptDeliverableRpcRef?.current ?? null
      : legacyAcceptDeliverableRpc;
    if (
      !acceptanceTarget ||
      !acceptDeliverableRpc ||
      acceptanceLock.inFlight ||
      acceptanceBusy ||
      effectiveAcceptanceState === "accepted"
    ) {
      return;
    }
    acceptanceLock.inFlight = true;
    setAcceptanceBusy(true);
    void (async () => {
      try {
        const result = await acceptDeliverableRpc({
          workspaceId: acceptanceTarget.workspaceId,
          agentId: acceptanceTarget.agentId,
          ...(acceptanceTarget.matterId ? { matterId: acceptanceTarget.matterId } : {}),
          ...(acceptanceTarget.resultId ? { resultId: acceptanceTarget.resultId } : {}),
          decision: "accepted",
          completeMatter: acceptanceTarget.completeMatter,
          ...(expectedResolutionToken ? { expectedResolutionToken } : {}),
        });
        if (!mountedRef.current) return;
        if (result && "issue" in result) {
          if (result.issue === "stale") {
            toast?.error?.(t("boardStale"));
          } else {
            toast?.error?.(result.error || t("acceptDeliverableError"));
          }
          return;
        }
        setAcceptanceState("accepted");
        setReturnOpen(false);
        toast?.show?.(t("acceptedDeliverable"), { variant: "success" });
      } catch {
        if (!mountedRef.current) return;
        toast?.error?.(t("acceptDeliverableError"));
      } finally {
        acceptanceLock.inFlight = false;
        if (mountedRef.current) {
          setAcceptanceBusy(false);
        }
      }
    })();
  };
  const handleSubmitReturn = () => {
    const note = returnDraft.trim();
    const acceptDeliverableRpc = OptionalCompletionRpcErrorBoundary
      ? acceptDeliverableRpcRef?.current ?? null
      : legacyAcceptDeliverableRpc;
    if (
      !acceptanceTarget ||
      !acceptDeliverableRpc ||
      !note ||
      acceptanceLock.inFlight ||
      acceptanceBusy ||
      effectiveAcceptanceState === "accepted"
    ) {
      return;
    }
    acceptanceLock.inFlight = true;
    setAcceptanceBusy(true);
    void (async () => {
      try {
        const result = await acceptDeliverableRpc({
          workspaceId: acceptanceTarget.workspaceId,
          agentId: acceptanceTarget.agentId,
          ...(acceptanceTarget.matterId ? { matterId: acceptanceTarget.matterId } : {}),
          ...(acceptanceTarget.resultId ? { resultId: acceptanceTarget.resultId } : {}),
          decision: "returned",
          note,
          ...(expectedResolutionToken ? { expectedResolutionToken } : {}),
        });
        if (!mountedRef.current) return;
        if (result && "issue" in result) {
          if (result.issue === "stale") {
            toast?.error?.(t("boardStale"));
          } else {
            toast?.error?.(result.error || t("returnDeliverableError"));
          }
          return;
        }
        setAcceptanceState("returned");
        setReturnDraft("");
        setReturnOpen(false);
        toast?.show?.(t("returnedDeliverable"), { variant: "info" });
      } catch {
        if (!mountedRef.current) return;
        toast?.error?.(t("returnDeliverableError"));
      } finally {
        acceptanceLock.inFlight = false;
        if (mountedRef.current) {
          setAcceptanceBusy(false);
        }
      }
    })();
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
      <InspectDiffRpcSlot targetRef={inspectDiffRpcRef} />
      <ResolveFileRpcSlot targetRef={resolveFileRpcRef} />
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
            onOpenFile={(filePath) =>
              openEvidenceFileForWorkspace(batchTargetWorkspaceId, filePath, batchTargetAgentId)
            }
            onOpenDiff={() =>
              openEvidenceDiffForWorkspace(
                batchTargetWorkspaceId,
                batchTargetAgentId,
                batchEvidence.changedFiles,
              )
            }
            hoveredKey={hoveredKey}
            onHoverKey={setHoveredKey}
            colors={colors}
            t={t}
          />
        </View>
      )}
      {showAcceptanceBar && (
        <View
          style={[styles.acceptanceWrap, { borderTopColor: toneBorder, borderTopWidth: StyleSheet.hairlineWidth }]}
          testID="matter-completion-acceptance-bar"
        >
          <View style={styles.acceptanceRow}>
            {effectiveAcceptanceState === "accepted" ? (
              <View
                style={[styles.evidenceBadge, { backgroundColor: (colors.marks?.done ?? "#08785b") + "1a" }]}
                testID="matter-completion-accepted-badge"
              >
                <Text numberOfLines={1} style={[styles.evidenceBadgeText, { color: colors.done ?? "#065f46" }]}>
                  {t("completionAccepted")}
                </Text>
              </View>
            ) : effectiveAcceptanceState === "returned" ? (
              <View
                style={[styles.evidenceBadge, { backgroundColor: (colors.marks?.permission ?? "#a54a08") + "1a" }]}
                testID="matter-completion-returned-badge"
              >
                <Text numberOfLines={1} style={[styles.evidenceBadgeText, { color: colors.permission ?? "#854009" }]}>
                  {t("completionReturned")}
                </Text>
              </View>
            ) : (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("completionAccept")}
                  hitSlop={compact ? 5 : 3}
                  disabled={acceptanceBusy}
                  onPress={handleAcceptDeliverable}
                  onHoverIn={() => setHoveredKey("accept")}
                  onHoverOut={() => setHoveredKey((prev) => (prev === "accept" ? null : prev))}
                  style={({ pressed }) => [
                    styles.acceptanceBtn,
                    compact && styles.touchAction,
                    {
                      borderColor: colors.done ?? "#065f46",
                      backgroundColor:
                        hoveredKey === "accept"
                          ? (colors.marks?.done ?? "#08785b") + "24"
                          : (colors.marks?.done ?? "#08785b") + "14",
                    },
                    (pressed || acceptanceBusy) && styles.pressed,
                  ]}
                  testID="matter-completion-accept"
                >
                  <Text numberOfLines={1} style={[styles.summaryLabel, { color: colors.done ?? "#065f46" }]}>
                    {t("completionAccept")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("returnForEvidence")}
                  accessibilityState={{ expanded: returnOpen }}
                  hitSlop={compact ? 5 : 3}
                  disabled={acceptanceBusy}
                  onPress={() => setReturnOpen((prev) => !prev)}
                  onHoverIn={() => setHoveredKey("return")}
                  onHoverOut={() => setHoveredKey((prev) => (prev === "return" ? null : prev))}
                  style={({ pressed }) => [
                    styles.acceptanceBtn,
                    compact && styles.touchAction,
                    {
                      borderColor: colors.permission ?? "#854009",
                      backgroundColor:
                        hoveredKey === "return" || returnOpen
                          ? (colors.marks?.permission ?? "#a54a08") + "22"
                          : "transparent",
                    },
                    (pressed || acceptanceBusy) && styles.pressed,
                  ]}
                  testID="matter-completion-return-toggle"
                >
                  <Text numberOfLines={1} style={[styles.summaryLabel, { color: colors.permission ?? "#854009" }]}>
                    {t("returnForEvidence")}
                  </Text>
                </Pressable>
              </>
            )}
          </View>
          {returnOpen && effectiveAcceptanceState === null ? (
            <View style={styles.returnFormRow} testID="matter-completion-return-form">
              {TextInput ? (
                <TextInput
                  value={returnDraft}
                  onChangeText={setReturnDraft}
                  onSubmitEditing={handleSubmitReturn}
                  placeholder={t("returnNotePlaceholder")}
                  placeholderTextColor={colors.muted ?? "#535c6c"}
                  editable={!acceptanceBusy}
                  style={[
                    styles.returnInput,
                    {
                      color: colors.text ?? "#18181b",
                      borderColor: colors.sep ?? sepColor,
                      backgroundColor: dark ? "rgba(255, 255, 255, 0.05)" : "rgba(255, 255, 255, 0.85)",
                    },
                  ]}
                  testID="matter-completion-return-input"
                />
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("sendReturnForEvidence")}
                hitSlop={compact ? 5 : 3}
                disabled={acceptanceBusy || !returnDraft.trim()}
                onPress={handleSubmitReturn}
                style={({ pressed }) => [
                  styles.acceptanceBtn,
                  compact && styles.touchAction,
                  {
                    borderColor: colors.permission ?? "#854009",
                    backgroundColor: (colors.marks?.permission ?? "#a54a08") + "1a",
                  },
                  (pressed || acceptanceBusy || !returnDraft.trim()) && styles.pressed,
                ]}
                testID="matter-completion-return-submit"
              >
                <Text numberOfLines={1} style={[styles.summaryLabel, { color: colors.permission ?? "#854009" }]}>
                  {t("completionReturnSubmit")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("completionReturnCancel")}
                hitSlop={compact ? 5 : 3}
                disabled={acceptanceBusy}
                onPress={() => {
                  setReturnOpen(false);
                  setReturnDraft("");
                }}
                style={({ pressed }) => [
                  styles.acceptanceBtn,
                  compact && styles.touchAction,
                  { borderColor: colors.sep ?? sepColor },
                  (pressed || acceptanceBusy) && styles.pressed,
                ]}
                testID="matter-completion-return-cancel"
              >
                <Text numberOfLines={1} style={[styles.summaryLabel, { color: colors.muted ?? "#535c6c" }]}>
                  {t("completionReturnCancel")}
                </Text>
              </Pressable>
            </View>
          ) : null}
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
                    onOpenFile={(filePath) =>
                      openEvidenceFileForWorkspace(
                        trimNonEmpty(entry.workspaceId) ?? batchTargetWorkspaceId,
                        filePath,
                        entry.agentId,
                      )
                    }
                    onOpenDiff={() =>
                      openEvidenceDiffForWorkspace(
                        trimNonEmpty(entry.workspaceId) ?? batchTargetWorkspaceId,
                        entry.agentId,
                        entryEvidence.changedFiles,
                      )
                    }
                    hoveredKey={hoveredKey}
                    onHoverKey={setHoveredKey}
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

function BatchTreeCardWithRpcSlot(props: BatchTreeCardProps) {
  const acceptDeliverableRpcRef = useAcceptDeliverableRpcRef();
  const [slotCanAccept, setSlotCanAccept] = useState(false);
  const handleAvailabilityChange = useAcceptSlotCallback((available: boolean) => {
    setSlotCanAccept((prev) => (prev === available ? prev : available));
  }, []);
  const handleSlotError = useAcceptSlotCallback(() => {
    acceptDeliverableRpcRef.current = null;
    setSlotCanAccept(false);
  }, [acceptDeliverableRpcRef]);

  return (
    <>
      <AcceptDeliverableRpcSlot
        targetRef={acceptDeliverableRpcRef}
        onAvailabilityChange={handleAvailabilityChange}
        onError={handleSlotError}
      />
      <BatchTreeCardBody
        {...props}
        acceptDeliverableRpcRef={acceptDeliverableRpcRef}
        canAcceptDeliverable={slotCanAccept}
      />
    </>
  );
}

const BatchTreeCard: ComponentType<BatchTreeCardProps> = OptionalCompletionRpcErrorBoundary
  ? BatchTreeCardWithRpcSlot
  : BatchTreeCardBody;

type SubagentResultCardProps = PluginTimelineItemProps<SubagentResultPayload> & {
  readonly navigation?: OpenWorkspaceNavigation;
};

export function createSubagentResultCard(client: PluginClientContext) {
  return function SubagentResultCard({
    agentId,
    item,
    host,
    theme,
    layout,
    navigation,
  }: SubagentResultCardProps) {
    const preferences = useCompanionPreferences();
    const { t } = useTranslation(matterMessages);
    const paseo = usePaseo();
    const toast = useOptionalToast();
    const [retryingIds, setRetryingIds] = useState<Set<string>>(() => new Set());
    const agentWorkspaceId = useAgentWorkspaceId(agentId);
    const parentRole = useAgentParentRole(agentId);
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
        parentRole={parentRole}
        parentAgentId={agentId}
        hostId={host.id}
        navigation={navigation}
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
  evidenceFileBtn: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 4,
  },
  evidenceFilePath: { fontSize: 10.5, lineHeight: 14 },
  evidenceFilePathHovered: { textDecorationLine: "underline" },
  acceptanceWrap: { paddingHorizontal: 10, paddingVertical: 5, gap: 5 },
  acceptanceRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  acceptanceBtn: {
    height: 24,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
    alignItems: "center",
    flexShrink: 0,
  },
  returnFormRow: { flexDirection: "row", alignItems: "center", gap: 5 },
  returnInput: {
    flex: 1,
    minWidth: 0,
    minHeight: 28,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 11.5,
    includeFontPadding: false,
    textAlignVertical: "center",
  },
});
