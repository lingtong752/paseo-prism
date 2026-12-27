import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useRpc, useSubscription, useWorkspace } from "@getpaseo/plugin/client";
import {
  boardGetRpc,
  boardSubscribeContract,
  type WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts";
import { createSharedBoardRegistry } from "./model";

export type SharedBoardStatus = "loading" | "ready" | "error";
type ConnectionStatus = "connecting" | "live" | "error";
type SharedBoardError = string | {
  key: "subscriptionFailed" | "subscriptionClosed" | "syncTimeout" | "syncFailed";
};

interface Runtime {
  connectionStatus: ConnectionStatus;
  error: SharedBoardError | null;
  retryToken: number;
  pushGeneration: number;
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
  bootstrapTimer?: ReturnType<typeof setTimeout>;
  listeners: Set<() => void>;
}

const BOOTSTRAP_FALLBACK_DELAY_MS = 500;

const sharedRegistry = createSharedBoardRegistry<WorkspaceBoardSnapshot>();
const runtimeBuckets = new Map<string, Runtime>();

function boardBucketKey(workspaceId: string, _focusedAgentId: string | null = null, hostId = "default") {
  return JSON.stringify([hostId, workspaceId]);
}

function clearBootstrapTimer(runtime: Runtime) {
  if (runtime.bootstrapTimer !== undefined) {
    clearTimeout(runtime.bootstrapTimer);
    runtime.bootstrapTimer = undefined;
  }
}

function publishIfCurrent(bucketKey: string, data: WorkspaceBoardSnapshot) {
  const latest = sharedRegistry.getSnapshot(bucketKey);
  const rootSwitched = Boolean(
    latest &&
    (latest.effectiveRootAgentId !== data.effectiveRootAgentId ||
      latest.viewMode !== data.viewMode ||
      latest.selectedRootAgentId !== data.selectedRootAgentId),
  );
  if (rootSwitched) {
    sharedRegistry.publish(bucketKey, data);
    return;
  }
  const nextRevision = (data as WorkspaceBoardSnapshot & { revision?: number }).revision;
  const latestRevision = (latest as (WorkspaceBoardSnapshot & { revision?: number }) | null)?.revision;
  if (typeof nextRevision === "number" && Number.isFinite(nextRevision) &&
      typeof latestRevision === "number" && Number.isFinite(latestRevision)) {
    if (nextRevision <= latestRevision) return;
    sharedRegistry.publish(bucketKey, data);
    return;
  }
  const timestamp = Date.parse(data.updatedAt);
  if (!Number.isFinite(timestamp) || (latest && timestamp <= Date.parse(latest.updatedAt))) return;
  sharedRegistry.publish(bucketKey, data);
}

function notify(runtime: Runtime) {
  for (const listener of runtime.listeners) listener();
}

function reconnect(runtime: Runtime) {
  clearTimeout(runtime.timer);
  runtime.timer = undefined;
  clearBootstrapTimer(runtime);
  runtime.retryToken++;
  runtime.connectionStatus = "connecting";
  runtime.error = null;
  notify(runtime);
}

function disconnected(runtime: Runtime, error: SharedBoardError) {
  if (runtime.timer !== undefined) return;
  runtime.connectionStatus = "error";
  runtime.error = error;
  const delay = Math.min(30_000, 1000 * 2 ** Math.min(runtime.failures++, 5));
  runtime.timer = setTimeout(() => reconnect(runtime), delay);
  notify(runtime);
}

function SharedSubscriptionDriver({ bucketKey, workspaceId, focusedAgentId, runtime }: {
  bucketKey: string;
  workspaceId: string;
  focusedAgentId: string | null;
  runtime: Runtime;
}) {
  const getBoard = useRpc(boardGetRpc);
  const input = useMemo(
    () => ({ workspaceId, focusedAgentId }),
    [workspaceId, focusedAgentId],
  );
  const retryToken = runtime.retryToken;
  const subState = useSubscription(boardSubscribeContract, input, data => {
    if (data.workspaceId === workspaceId && runtimeBuckets.get(bucketKey) === runtime &&
        runtime.retryToken === retryToken) {
      runtime.pushGeneration++;
      clearBootstrapTimer(runtime);
      publishIfCurrent(bucketKey, data);
    }
  });

  useEffect(() => {
    if (subState.status === "closed" || subState.status === "error") {
      disconnected(runtime, subState.status === "closed" ? { key: "subscriptionClosed" } :
        subState.error.message || { key: "subscriptionFailed" });
      return;
    }
    if (subState.status === "live") {
      clearTimeout(runtime.timer);
      runtime.timer = undefined;
      runtime.error = null;
      runtime.connectionStatus = "live";
      notify(runtime);
      // A socket that immediately closes should not reset the backoff.
      const stable = setTimeout(() => { runtime.failures = 0; }, 30_000);
      return () => clearTimeout(stable);
    }
    runtime.connectionStatus = "connecting";
    notify(runtime);
    const timer = setTimeout(() => disconnected(runtime, { key: "syncTimeout" }), 8000);
    return () => clearTimeout(timer);
  }, [runtime, subState.status]);

  // Bootstrap fills the cache only. A successful RPC cannot repair a closed stream.
  useEffect(() => {
    if (sharedRegistry.getSnapshot(bucketKey)) return;
    let cancelled = false;
    const generation = runtime.pushGeneration;
    // Older servers can stamp a stale GET later than the push it raced with.
    const current = () => !cancelled && runtimeBuckets.get(bucketKey) === runtime &&
      runtime.retryToken === retryToken && runtime.pushGeneration === generation;
    const timeout = setTimeout(() => {
      if (current() && !sharedRegistry.getSnapshot(bucketKey)) disconnected(runtime, { key: "syncTimeout" });
    }, 8000);
    const runBootstrap = () => {
      runtime.bootstrapTimer = undefined;
      if (!current() || sharedRegistry.getSnapshot(bucketKey)) return;
      void getBoard(input).then(data => {
        if (!current() || data.workspaceId !== workspaceId) return;
        clearTimeout(timeout);
        publishIfCurrent(bucketKey, data);
      }).catch((error: unknown) => {
        if (current() && !sharedRegistry.getSnapshot(bucketKey)) {
          disconnected(runtime, error instanceof Error && error.message || { key: "syncFailed" });
        }
      });
    };
    if (subState.status === "closed" || subState.status === "error") {
      runBootstrap();
    } else {
      // Give the live subscription initial push a short head start to avoid 2x host scans on connect.
      clearBootstrapTimer(runtime);
      runtime.bootstrapTimer = setTimeout(runBootstrap, BOOTSTRAP_FALLBACK_DELAY_MS);
    }
    return () => {
      cancelled = true;
      clearTimeout(timeout);
      clearBootstrapTimer(runtime);
    };
  }, [bucketKey, getBoard, input, retryToken, runtime, workspaceId]);

  return null;
}

/** One subscription per host/workspace, with ownership handed to the next mounted reader. */
export function useSharedWorkspaceBoard(
  workspaceId: string | null,
  focusedAgentId: string | null = null,
  hostId = "default",
): {
  snapshot: WorkspaceBoardSnapshot | null;
  status: SharedBoardStatus;
  connectionStatus: ConnectionStatus;
  error: SharedBoardError | null;
  retry: () => void;
  driver: ReactNode;
} {
  const normalizedFocusedAgentId =
    typeof focusedAgentId === "string" && focusedAgentId.trim().length > 0
      ? focusedAgentId.trim()
      : null;
  const workspaceHost = useWorkspace(workspaceId ?? "", workspace => workspace.hostId);
  const bucketKey = workspaceId ? boardBucketKey(workspaceId, normalizedFocusedAgentId,
    hostId === "default" ? workspaceHost ?? hostId : hostId) : null;
  const instanceId = useId();
  const [, setVersion] = useState(0);

  useEffect(() => {
    if (!bucketKey) return;
    const runtime: Runtime = runtimeBuckets.get(bucketKey) ?? {
      connectionStatus: "connecting", error: null, retryToken: 0, pushGeneration: 0, failures: 0, listeners: new Set(),
    };
    runtimeBuckets.set(bucketKey, runtime);
    const bump = () => setVersion(v => v + 1);
    runtime.listeners.add(bump);
    const detach = sharedRegistry.attach(bucketKey, instanceId, {
      onSnapshot: bump,
      onOwnerChange: bump,
      onFocusChange: bump,
      focusedAgentId: normalizedFocusedAgentId,
    });
    return () => {
      detach();
      runtime.listeners.delete(bump);
      if (!runtime.listeners.size) {
        clearTimeout(runtime.timer);
        clearBootstrapTimer(runtime);
        runtimeBuckets.delete(bucketKey);
      }
    };
  }, [bucketKey, instanceId]);

  useEffect(() => {
    if (!bucketKey) return;
    sharedRegistry.setFocusedAgentId(bucketKey, instanceId, normalizedFocusedAgentId);
  }, [bucketKey, instanceId, normalizedFocusedAgentId]);

  const retry = useCallback(() => {
    const runtime = bucketKey && runtimeBuckets.get(bucketKey);
    if (runtime) reconnect(runtime);
  }, [bucketKey]);

  const runtime = bucketKey ? runtimeBuckets.get(bucketKey) : null;
  const snapshot = bucketKey ? sharedRegistry.getSnapshot(bucketKey) : null;
  const connectionStatus = runtime?.connectionStatus ?? "connecting";
  const status = connectionStatus === "error" ? "error" : !bucketKey || snapshot ? "ready" : "loading";
  const activeFocusedAgentId = bucketKey ? sharedRegistry.getFocusedAgentId(bucketKey) : null;
  const driver = runtime && bucketKey && workspaceId && sharedRegistry.getOwnerId(bucketKey) === instanceId ? (
    <SharedSubscriptionDriver key={bucketKey + ":" + runtime.retryToken} bucketKey={bucketKey}
      workspaceId={workspaceId} focusedAgentId={activeFocusedAgentId} runtime={runtime} />
  ) : null;

  return { snapshot, status, connectionStatus, error: runtime?.error ?? null, retry, driver };
}

export function getCachedWorkspaceBoardSnapshot(
  workspaceId: string | null,
  hostId = "default",
): WorkspaceBoardSnapshot | null {
  if (!workspaceId) return null;
  return sharedRegistry.getCachedSnapshot(boardBucketKey(workspaceId, null, hostId));
}

/** Passive, zero-IPC reader for cached Matter board snapshots (e.g. sidebar workspace signals). */
export function useCachedWorkspaceBoardSnapshot(
  workspaceId: string | null,
  hostId = "default",
): WorkspaceBoardSnapshot | null {
  const bucketKey = workspaceId ? boardBucketKey(workspaceId, null, hostId) : null;
  const [, setVersion] = useState(0);

  useEffect(() => {
    if (!bucketKey) return;
    return sharedRegistry.observe(bucketKey, () => setVersion((v) => v + 1));
  }, [bucketKey]);

  return bucketKey ? sharedRegistry.getCachedSnapshot(bucketKey) : null;
}
