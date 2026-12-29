import {
  Component,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import {
  boardGlobalInboxRpc,
  boardGlobalInboxSubscribeContract,
  type GlobalInboxItem,
  type GlobalInboxSnapshot,
  type GlobalWorkspaceSignal,
} from "../../shared/matter-contracts";
import type { LiveStatusKey } from "../status/model";

const DEFAULT_HOST_ID = "default";
const BOOTSTRAP_FALLBACK_DELAY_MS = 500;
const SYNC_TIMEOUT_MS = 8_000;
const STABLE_CONNECTION_RESET_MS = 30_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export const EMPTY_GLOBAL_INBOX_SNAPSHOT: GlobalInboxSnapshot = Object.freeze({
  updatedAt: "",
  revision: 0,
  workspaces: Object.freeze([]) as unknown as GlobalWorkspaceSignal[],
  items: Object.freeze([]) as unknown as GlobalInboxItem[],
});

const EMPTY_WORKSPACES_MAP: ReadonlyMap<string, GlobalWorkspaceSignal> = new Map();
const EMPTY_ITEMS: readonly GlobalInboxItem[] = Object.freeze([]);

export interface GlobalInboxState {
  readonly snapshot: GlobalInboxSnapshot;
  readonly workspacesById: ReadonlyMap<string, GlobalWorkspaceSignal>;
  readonly items: readonly GlobalInboxItem[];
  readonly connected: boolean;
}

export interface GlobalInboxEntry {
  readonly hostId: string;
  readonly item: GlobalInboxItem;
}

export interface GlobalWorkspaceSignalSummary {
  readonly priority: LiveStatusKey;
  readonly status: LiveStatusKey;
  readonly hasRunning: boolean;
  readonly approvalCount: number;
  readonly decisionCount: number;
  readonly errorCount: number;
  readonly workingCount: number;
  readonly reviewCount: number;
  readonly unreadCount: number;
}

const EMPTY_INBOX_STATE: GlobalInboxState = Object.freeze({
  snapshot: EMPTY_GLOBAL_INBOX_SNAPSHOT,
  workspacesById: EMPTY_WORKSPACES_MAP,
  items: EMPTY_ITEMS,
  connected: false,
});

interface GlobalInboxBucket {
  readonly hostId: string;
  snapshot: GlobalInboxSnapshot | null;
  workspacesById: ReadonlyMap<string, GlobalWorkspaceSignal>;
  state: GlobalInboxState;
  connected: boolean;
  connectionStatus: "connecting" | "live" | "error";
  retryToken: number;
  pushGeneration: number;
  failures: number;
  signalVersion: number;
  timer?: ReturnType<typeof setTimeout>;
  bootstrapTimer?: ReturnType<typeof setTimeout>;
  driverIds: string[];
  ownerListeners: Set<() => void>;
  dataListeners: Set<() => void>;
}

const buckets = new Map<string, GlobalInboxBucket>();
let knownSurfaceHostId: string | null = null;
const surfaceHostListeners = new Set<() => void>();

function normalizeHostId(hostId: string | null | undefined): string {
  if (typeof hostId !== "string") return "";
  const trimmed = hostId.trim();
  return trimmed.length > 0 ? trimmed : "";
}

export function recordSurfaceHostId(hostId: string | null | undefined): void {
  const normalized = normalizeHostId(hostId);
  if (!normalized || knownSurfaceHostId === normalized) return;
  knownSurfaceHostId = normalized;
  for (const listener of [...surfaceHostListeners]) listener();
}

export function getKnownSurfaceHostId(): string | null {
  return knownSurfaceHostId;
}

export function useKnownSurfaceHostId(): string | null {
  const [, setVersion] = useState(0);
  const current = knownSurfaceHostId;
  const renderedRef = useRef<string | null>(current);
  renderedRef.current = current;

  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    surfaceHostListeners.add(bump);
    if (knownSurfaceHostId !== renderedRef.current) {
      bump();
    }
    return () => {
      surfaceHostListeners.delete(bump);
    };
  }, []);

  return current;
}

function isSameGlobalWorkspaceSignal(
  prev: GlobalWorkspaceSignal | undefined,
  next: GlobalWorkspaceSignal,
): boolean {
  if (!prev) return false;
  return (
    prev.workspaceId === next.workspaceId &&
    prev.attentionCount === next.attentionCount &&
    prev.approvalCount === next.approvalCount &&
    prev.decisionCount === next.decisionCount &&
    prev.errorCount === next.errorCount &&
    prev.workingCount === next.workingCount &&
    prev.reviewCount === next.reviewCount &&
    prev.unreadCount === next.unreadCount &&
    prev.topReason === next.topReason &&
    prev.topMatterTitle === next.topMatterTitle &&
    prev.updatedAt === next.updatedAt
  );
}

function buildWorkspacesMap(
  prevMap: ReadonlyMap<string, GlobalWorkspaceSignal>,
  workspaces: readonly GlobalWorkspaceSignal[],
): { map: ReadonlyMap<string, GlobalWorkspaceSignal>; changed: boolean } {
  const nextMap = new Map<string, GlobalWorkspaceSignal>();
  let changed = prevMap.size !== workspaces.length;
  for (const signal of workspaces) {
    if (!signal || typeof signal.workspaceId !== "string" || !signal.workspaceId) continue;
    const prev = prevMap.get(signal.workspaceId);
    if (prev && isSameGlobalWorkspaceSignal(prev, signal)) {
      nextMap.set(signal.workspaceId, prev);
    } else {
      changed = true;
      nextMap.set(signal.workspaceId, signal);
    }
  }
  if (!changed && nextMap.size !== prevMap.size) changed = true;
  return { map: changed ? nextMap : prevMap, changed };
}

function getOrCreateBucket(hostId: string): GlobalInboxBucket {
  let bucket = buckets.get(hostId);
  if (!bucket) {
    bucket = {
      hostId,
      snapshot: null,
      workspacesById: EMPTY_WORKSPACES_MAP,
      state: EMPTY_INBOX_STATE,
      connected: false,
      connectionStatus: "connecting",
      retryToken: 0,
      pushGeneration: 0,
      failures: 0,
      signalVersion: 0,
      driverIds: [],
      ownerListeners: new Set(),
      dataListeners: new Set(),
    };
    buckets.set(hostId, bucket);
  }
  return bucket;
}

function rebuildBucketState(bucket: GlobalInboxBucket) {
  const snapshot = bucket.snapshot ?? EMPTY_GLOBAL_INBOX_SNAPSHOT;
  bucket.state = {
    snapshot,
    workspacesById: bucket.workspacesById,
    items: snapshot.items,
    connected: bucket.connected,
  };
}

function clearBootstrapTimer(bucket: GlobalInboxBucket) {
  if (bucket.bootstrapTimer !== undefined) {
    clearTimeout(bucket.bootstrapTimer);
    bucket.bootstrapTimer = undefined;
  }
}

function clearReconnectTimer(bucket: GlobalInboxBucket) {
  if (bucket.timer !== undefined) {
    clearTimeout(bucket.timer);
    bucket.timer = undefined;
  }
}

function notifyOwnerListeners(bucket: GlobalInboxBucket) {
  for (const listener of [...bucket.ownerListeners]) listener();
}

function notifyDataListeners(bucket: GlobalInboxBucket) {
  for (const listener of [...bucket.dataListeners]) listener();
}

function shouldAcceptSnapshot(
  current: GlobalInboxSnapshot | null,
  incoming: GlobalInboxSnapshot,
): boolean {
  if (!incoming || !Array.isArray(incoming.workspaces) || !Array.isArray(incoming.items)) {
    return false;
  }
  if (!current) return true;
  if (
    typeof incoming.revision === "number" &&
    Number.isFinite(incoming.revision) &&
    typeof current.revision === "number" &&
    Number.isFinite(current.revision)
  ) {
    if (incoming.revision < current.revision) return false;
    if (incoming.revision > current.revision) return true;
    const nextTs = Date.parse(incoming.updatedAt);
    const prevTs = Date.parse(current.updatedAt);
    if (Number.isFinite(nextTs) && Number.isFinite(prevTs)) {
      return nextTs > prevTs;
    }
    return false;
  }
  const nextTs = Date.parse(incoming.updatedAt);
  const prevTs = Date.parse(current.updatedAt);
  if (!Number.isFinite(nextTs)) return false;
  if (Number.isFinite(prevTs) && nextTs <= prevTs) return false;
  return true;
}

function publishSnapshotIfCurrent(hostId: string, bucket: GlobalInboxBucket, incoming: GlobalInboxSnapshot): boolean {
  if (buckets.get(hostId) !== bucket) return false;
  if (!shouldAcceptSnapshot(bucket.snapshot, incoming)) return false;
  const { map, changed } = buildWorkspacesMap(bucket.workspacesById, incoming.workspaces);
  bucket.snapshot = incoming;
  bucket.workspacesById = map;
  if (changed) bucket.signalVersion += 1;
  rebuildBucketState(bucket);
  notifyDataListeners(bucket);
  return true;
}

function setConnected(bucket: GlobalInboxBucket, nextConnected: boolean, nextStatus: GlobalInboxBucket["connectionStatus"]) {
  const changed = bucket.connected !== nextConnected || bucket.connectionStatus !== nextStatus;
  bucket.connected = nextConnected;
  bucket.connectionStatus = nextStatus;
  if (changed) {
    rebuildBucketState(bucket);
    notifyDataListeners(bucket);
  }
}

function reconnectBucket(bucket: GlobalInboxBucket) {
  clearReconnectTimer(bucket);
  clearBootstrapTimer(bucket);
  bucket.retryToken += 1;
  setConnected(bucket, false, "connecting");
  notifyOwnerListeners(bucket);
}

function disconnectBucket(bucket: GlobalInboxBucket) {
  if (bucket.timer !== undefined) return;
  setConnected(bucket, false, "error");
  const delay = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** Math.min(bucket.failures++, 5));
  bucket.timer = setTimeout(() => {
    if (buckets.get(bucket.hostId) === bucket && bucket.driverIds.length > 0) {
      reconnectBucket(bucket);
    }
  }, delay);
}

function maybeCleanupBucket(hostId: string, bucket: GlobalInboxBucket) {
  if (buckets.get(hostId) !== bucket) return;
  if (bucket.driverIds.length === 0) {
    clearReconnectTimer(bucket);
    clearBootstrapTimer(bucket);
    const hadSnapshot = bucket.snapshot !== null;
    const hadWorkspaces = bucket.workspacesById.size > 0;
    const hadConnectionState = bucket.connected || bucket.connectionStatus !== "connecting";
    bucket.snapshot = null;
    bucket.workspacesById = EMPTY_WORKSPACES_MAP;
    bucket.connected = false;
    bucket.connectionStatus = "connecting";
    bucket.failures = 0;
    bucket.state = EMPTY_INBOX_STATE;
    if (hadWorkspaces) bucket.signalVersion += 1;
    if (hadSnapshot || hadWorkspaces || hadConnectionState) {
      notifyDataListeners(bucket);
    }
    if (bucket.dataListeners.size === 0 && bucket.ownerListeners.size === 0) {
      buckets.delete(hostId);
    }
  }
}

function canUseGlobalInboxContracts(): boolean {
  return (
    typeof useSubscription === "function" &&
    typeof useRpc === "function" &&
    Boolean(boardGlobalInboxSubscribeContract) &&
    Boolean(boardGlobalInboxRpc)
  );
}

const GlobalInboxRpcErrorBoundary: ComponentType<{ children: ReactNode }> | null =
  typeof Component === "function"
    ? class GlobalInboxRpcBoundary extends Component<
        { children: ReactNode },
        { hasError: boolean }
      > {
        override state = { hasError: false };

        static getDerivedStateFromError(): { hasError: boolean } {
          return { hasError: true };
        }

        override componentDidCatch(): void {
        }

        override render(): ReactNode {
          return this.state.hasError ? null : this.props.children;
        }
      }
    : null;

function GlobalInboxSubscriptionRunner({
  hostId,
  bucket,
}: {
  hostId: string;
  bucket: GlobalInboxBucket;
}) {
  const input = useMemo(() => ({}), []);
  const retryToken = bucket.retryToken;
  const getGlobalInbox = useRpc(boardGlobalInboxRpc) as (
    input?: Record<string, never>,
  ) => Promise<GlobalInboxSnapshot>;
  const subState = useSubscription(boardGlobalInboxSubscribeContract, input, (data) => {
    if (buckets.get(hostId) === bucket && bucket.retryToken === retryToken) {
      bucket.pushGeneration += 1;
      clearBootstrapTimer(bucket);
      publishSnapshotIfCurrent(hostId, bucket, data);
    }
  });

  useEffect(() => {
    if (subState.status === "closed" || subState.status === "error") {
      disconnectBucket(bucket);
      return;
    }
    if (subState.status === "live") {
      clearReconnectTimer(bucket);
      setConnected(bucket, true, "live");
      const stableTimer = setTimeout(() => {
        if (buckets.get(hostId) === bucket) bucket.failures = 0;
      }, STABLE_CONNECTION_RESET_MS);
      return () => clearTimeout(stableTimer);
    }
    setConnected(bucket, false, "connecting");
    const timeout = setTimeout(() => {
      if (buckets.get(hostId) === bucket && bucket.retryToken === retryToken) {
        disconnectBucket(bucket);
      }
    }, SYNC_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [bucket, hostId, retryToken, subState.status]);

  useEffect(() => {
    if (!getGlobalInbox) return;
    if (bucket.snapshot) return;
    let cancelled = false;
    const generation = bucket.pushGeneration;
    const isCurrent = () =>
      !cancelled &&
      buckets.get(hostId) === bucket &&
      bucket.retryToken === retryToken &&
      bucket.pushGeneration === generation;

    const timeout = setTimeout(() => {
      if (isCurrent() && !bucket.snapshot) {
        disconnectBucket(bucket);
      }
    }, SYNC_TIMEOUT_MS);

    const runBootstrap = () => {
      bucket.bootstrapTimer = undefined;
      if (!isCurrent() || bucket.snapshot || !getGlobalInbox) return;
      void getGlobalInbox(input)
        .then((data) => {
          if (!isCurrent()) return;
          clearTimeout(timeout);
          publishSnapshotIfCurrent(hostId, bucket, data);
        })
        .catch(() => {
          if (isCurrent() && !bucket.snapshot) {
            disconnectBucket(bucket);
          }
        });
    };

    if (subState.status === "closed" || subState.status === "error") {
      runBootstrap();
    } else {
      clearBootstrapTimer(bucket);
      bucket.bootstrapTimer = setTimeout(runBootstrap, BOOTSTRAP_FALLBACK_DELAY_MS);
    }

    return () => {
      cancelled = true;
      clearTimeout(timeout);
      clearBootstrapTimer(bucket);
    };
  }, [bucket, getGlobalInbox, hostId, input, retryToken, subState.status]);

  return null;
}

/**
 * Single-subscriber ownership driver per hostId. Multiple mounted drivers for the same
 * hostId share a single `boardGlobalInboxSubscribeContract` subscription and seamlessly
 * transfer ownership when the active owner unmounts.
 */
export function GlobalInboxDriver({ hostId }: { hostId: string }) {
  const normalizedHostId = normalizeHostId(hostId) || DEFAULT_HOST_ID;
  const instanceId = useId();
  const [, setVersion] = useState(0);
  const contractsReady = canUseGlobalInboxContracts();

  useEffect(() => {
    if (!contractsReady || !normalizedHostId) return;
    const bucket = getOrCreateBucket(normalizedHostId);
    const bump = () => setVersion((v) => v + 1);
    bucket.ownerListeners.add(bump);
    const prevOwner = bucket.driverIds[0] ?? null;
    if (!bucket.driverIds.includes(instanceId)) {
      bucket.driverIds.push(instanceId);
    }
    if (prevOwner !== bucket.driverIds[0]) {
      notifyOwnerListeners(bucket);
    }
    return () => {
      bucket.ownerListeners.delete(bump);
      const prev = bucket.driverIds[0] ?? null;
      const idx = bucket.driverIds.indexOf(instanceId);
      if (idx >= 0) bucket.driverIds.splice(idx, 1);
      const next = bucket.driverIds[0] ?? null;
      if (next !== null && prev !== next) {
        clearBootstrapTimer(bucket);
        notifyOwnerListeners(bucket);
      }
      maybeCleanupBucket(normalizedHostId, bucket);
    };
  }, [contractsReady, instanceId, normalizedHostId]);

  if (!contractsReady || !normalizedHostId) return null;
  const bucket = buckets.get(normalizedHostId);
  if (!bucket || bucket.driverIds[0] !== instanceId) return null;

  const runnerKey = `${normalizedHostId}:${bucket.retryToken}`;
  const runner = (
    <GlobalInboxSubscriptionRunner
      key={runnerKey}
      hostId={normalizedHostId}
      bucket={bucket}
    />
  );
  return GlobalInboxRpcErrorBoundary ? (
    <GlobalInboxRpcErrorBoundary key={runnerKey}>{runner}</GlobalInboxRpcErrorBoundary>
  ) : (
    runner
  );
}

export function getGlobalInboxSnapshot(hostId: string | null | undefined): GlobalInboxSnapshot | null {
  const normalizedHostId = normalizeHostId(hostId);
  if (!normalizedHostId) return null;
  return buckets.get(normalizedHostId)?.snapshot ?? null;
}

export function getGlobalWorkspaceSignal(
  hostId: string | null | undefined,
  workspaceId: string | null | undefined,
): GlobalWorkspaceSignal | null {
  const normalizedHostId = normalizeHostId(hostId);
  if (!normalizedHostId || !workspaceId) return null;
  return buckets.get(normalizedHostId)?.workspacesById.get(workspaceId) ?? null;
}

export function useGlobalInbox(hostId: string | null | undefined): GlobalInboxState {
  const normalizedHostId = normalizeHostId(hostId);
  const [, setVersion] = useState(0);
  const currentState = normalizedHostId
    ? (buckets.get(normalizedHostId)?.state ?? EMPTY_INBOX_STATE)
    : EMPTY_INBOX_STATE;
  const renderedStateRef = useRef<GlobalInboxState>(currentState);
  renderedStateRef.current = currentState;

  useEffect(() => {
    if (!normalizedHostId) return;
    const bucket = getOrCreateBucket(normalizedHostId);
    const bump = () => setVersion((v) => v + 1);
    bucket.dataListeners.add(bump);
    if (bucket.state !== renderedStateRef.current) bump();
    return () => {
      bucket.dataListeners.delete(bump);
      maybeCleanupBucket(normalizedHostId, bucket);
    };
  }, [normalizedHostId]);

  return currentState;
}

export function useGlobalWorkspaceSignal(
  hostId: string | null | undefined,
  workspaceId: string | null | undefined,
): GlobalWorkspaceSignal | null {
  const normalizedHostId = normalizeHostId(hostId);
  const normalizedWorkspaceId =
    typeof workspaceId === "string" && workspaceId.trim().length > 0 ? workspaceId.trim() : "";
  const [, setVersion] = useState(0);
  const currentSignal =
    normalizedHostId && normalizedWorkspaceId
      ? (buckets.get(normalizedHostId)?.workspacesById.get(normalizedWorkspaceId) ?? null)
      : null;
  const lastSignalRef = useRef<GlobalWorkspaceSignal | null>(currentSignal);
  lastSignalRef.current = currentSignal;

  useEffect(() => {
    if (!normalizedHostId || !normalizedWorkspaceId) return;
    const bucket = getOrCreateBucket(normalizedHostId);
    const onUpdate = () => {
      const nextSignal = bucket.workspacesById.get(normalizedWorkspaceId) ?? null;
      if (Object.is(lastSignalRef.current, nextSignal)) return;
      if (
        lastSignalRef.current &&
        nextSignal &&
        isSameGlobalWorkspaceSignal(lastSignalRef.current, nextSignal)
      ) {
        return;
      }
      lastSignalRef.current = nextSignal;
      setVersion((v) => v + 1);
    };
    bucket.dataListeners.add(onUpdate);
    onUpdate();
    return () => {
      bucket.dataListeners.delete(onUpdate);
      maybeCleanupBucket(normalizedHostId, bucket);
    };
  }, [normalizedHostId, normalizedWorkspaceId]);

  return currentSignal;
}

const INBOX_KIND_RANK: Readonly<Record<GlobalInboxItem["kind"], number>> = {
  approval: 0,
  error: 1,
  decision: 2,
  review: 3,
};

export function compareGlobalInboxEntries(a: GlobalInboxEntry, b: GlobalInboxEntry): number {
  const kindDiff = INBOX_KIND_RANK[a.item.kind] - INBOX_KIND_RANK[b.item.kind];
  if (kindDiff !== 0) return kindDiff;
  const tsA = Date.parse(a.item.updatedAt);
  const tsB = Date.parse(b.item.updatedAt);
  if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA !== tsB) {
    return tsB - tsA;
  }
  const hostDiff = a.hostId.localeCompare(b.hostId);
  if (hostDiff !== 0) return hostDiff;
  return a.item.itemId.localeCompare(b.item.itemId);
}

export interface MultiHostGlobalInboxOptions {
  readonly preferredHostId?: string | null;
  readonly isWorkspaceKnown?: (hostId: string, workspaceId: string) => boolean;
}

function compareDuplicateGlobalInboxEntries(
  candidate: GlobalInboxEntry,
  existing: GlobalInboxEntry,
  preferredHostId: string,
  isWorkspaceKnown?: (hostId: string, workspaceId: string) => boolean,
): number {
  if (preferredHostId) {
    const candidatePreferred = candidate.hostId === preferredHostId ? 1 : 0;
    const existingPreferred = existing.hostId === preferredHostId ? 1 : 0;
    if (candidatePreferred !== existingPreferred) {
      return existingPreferred - candidatePreferred;
    }
  }
  if (typeof isWorkspaceKnown === "function") {
    const candidateKnown =
      isWorkspaceKnown(candidate.hostId, candidate.item.workspaceId) ||
      (Boolean(candidate.item.targetWorkspaceId) &&
        isWorkspaceKnown(candidate.hostId, candidate.item.targetWorkspaceId))
        ? 1
        : 0;
    const existingKnown =
      isWorkspaceKnown(existing.hostId, existing.item.workspaceId) ||
      (Boolean(existing.item.targetWorkspaceId) &&
        isWorkspaceKnown(existing.hostId, existing.item.targetWorkspaceId))
        ? 1
        : 0;
    if (candidateKnown !== existingKnown) {
      return existingKnown - candidateKnown;
    }
  }
  const candidateNative = candidate.item.workspaceId === candidate.item.targetWorkspaceId ? 1 : 0;
  const existingNative = existing.item.workspaceId === existing.item.targetWorkspaceId ? 1 : 0;
  if (candidateNative !== existingNative) {
    return existingNative - candidateNative;
  }
  const candidateTs = Date.parse(candidate.item.updatedAt);
  const existingTs = Date.parse(existing.item.updatedAt);
  const candidateValid = Number.isFinite(candidateTs);
  const existingValid = Number.isFinite(existingTs);
  if (candidateValid && existingValid && candidateTs !== existingTs) {
    return existingTs - candidateTs;
  }
  if (candidateValid !== existingValid) {
    return candidateValid ? -1 : 1;
  }
  return candidate.hostId.localeCompare(existing.hostId);
}

/**
 * Reactive reader for Global Inbox & status-grouping invalidation with itemId-level dedup.
 */
export function useMultiHostGlobalInbox(
  hostIds: readonly string[],
  options?: MultiHostGlobalInboxOptions,
): {
  readonly entries: readonly GlobalInboxEntry[];
  readonly signalVersion: number;
} {
  const preferredHostId = normalizeHostId(options?.preferredHostId);
  const isWorkspaceKnown = options?.isWorkspaceKnown;
  const normalizedKey = useMemo(() => {
    const unique = Array.from(new Set(hostIds.map(normalizeHostId).filter(Boolean))).sort();
    return JSON.stringify(unique);
  }, [hostIds]);

  const [version, setVersion] = useState(0);
  const snapshotStampRef = useRef("");

  useEffect(() => {
    const ids: string[] = JSON.parse(normalizedKey);
    if (!ids.length) return;
    const bump = () => setVersion((v) => v + 1);
    const attached: { hostId: string; bucket: GlobalInboxBucket }[] = [];
    const stampParts: string[] = [];
    for (const id of ids) {
      const bucket = getOrCreateBucket(id);
      bucket.dataListeners.add(bump);
      attached.push({ hostId: id, bucket });
      stampParts.push(`${id}:${bucket.signalVersion}:${bucket.snapshot?.revision ?? -1}:${bucket.connected ? 1 : 0}`);
    }
    if (stampParts.join("|") !== snapshotStampRef.current) {
      bump();
    }
    return () => {
      for (const { hostId: id, bucket } of attached) {
        bucket.dataListeners.delete(bump);
        maybeCleanupBucket(id, bucket);
      }
    };
  }, [normalizedKey]);

  return useMemo(() => {
    const ids: string[] = JSON.parse(normalizedKey);
    if (!ids.length) {
      snapshotStampRef.current = "";
      return { entries: [], signalVersion: 0 };
    }
    const dedupedByItemId = new Map<string, GlobalInboxEntry>();
    let signalVersion = 0;
    const stampParts: string[] = [];
    for (const id of ids) {
      const bucket = buckets.get(id);
      if (!bucket) {
        stampParts.push(`${id}:0:-1:0`);
        continue;
      }
      stampParts.push(`${id}:${bucket.signalVersion}:${bucket.snapshot?.revision ?? -1}:${bucket.connected ? 1 : 0}`);
      signalVersion += bucket.signalVersion;
      for (const item of bucket.state.items) {
        const candidate: GlobalInboxEntry = { hostId: id, item };
        const existing = dedupedByItemId.get(item.itemId);
        if (
          !existing ||
          compareDuplicateGlobalInboxEntries(candidate, existing, preferredHostId, isWorkspaceKnown) < 0
        ) {
          dedupedByItemId.set(item.itemId, candidate);
        }
      }
    }
    snapshotStampRef.current = stampParts.join("|");
    const entries = Array.from(dedupedByItemId.values());
    entries.sort(compareGlobalInboxEntries);
    return { entries, signalVersion };
  }, [isWorkspaceKnown, normalizedKey, preferredHostId, version]);
}

export function summarizeGlobalWorkspaceSignal(
  signal: GlobalWorkspaceSignal | null | undefined,
): GlobalWorkspaceSignalSummary | null {
  if (!signal) return null;
  const approvalCount = Math.max(0, signal.approvalCount ?? 0);
  const decisionCount = Math.max(0, signal.decisionCount ?? 0);
  const errorCount = Math.max(0, signal.errorCount ?? 0);
  const workingCount = Math.max(0, signal.workingCount ?? 0);
  const reviewCount = Math.max(0, signal.reviewCount ?? 0);
  const unreadCount = Math.max(0, signal.unreadCount ?? 0);

  const priority: LiveStatusKey =
    approvalCount > 0 || decisionCount > 0
      ? "permission"
      : errorCount > 0
        ? "error"
        : workingCount > 0
          ? "running"
          : reviewCount > 0 || unreadCount > 0
            ? "unread"
            : "idle";

  return {
    priority,
    status: priority,
    hasRunning: workingCount > 0,
    approvalCount,
    decisionCount,
    errorCount,
    workingCount,
    reviewCount,
    unreadCount,
  };
}

/** Test-only helper to clear all host buckets and pending timers between test cases. */
export function resetGlobalInboxStoreForTests(): void {
  for (const bucket of buckets.values()) {
    clearReconnectTimer(bucket);
    clearBootstrapTimer(bucket);
  }
  buckets.clear();
  knownSurfaceHostId = null;
  surfaceHostListeners.clear();
}
