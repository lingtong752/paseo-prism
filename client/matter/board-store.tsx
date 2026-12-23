import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import {
  boardGetRpc,
  boardSubscribeContract,
  type WorkspaceBoardSnapshot,
} from "../../shared/matter-contracts";
import { createSharedBoardRegistry } from "./model";

export type SharedBoardStatus = "loading" | "ready" | "error";

type SharedBoardError = string | {
  key: "subscriptionFailed" | "subscriptionClosed" | "syncTimeout" | "syncFailed";
};

interface BucketRuntimeState {
  status: SharedBoardStatus;
  error: SharedBoardError | null;
  retryToken: number;
  listeners: Set<() => void>;
}

const INITIAL_SYNC_TIMEOUT_MS = 8_000;
const SUBSCRIPTION_FAILED = { key: "subscriptionFailed" } as const;
const SUBSCRIPTION_CLOSED = { key: "subscriptionClosed" } as const;
const SYNC_TIMEOUT = { key: "syncTimeout" } as const;
const SYNC_FAILED = { key: "syncFailed" } as const;

const sharedRegistry = createSharedBoardRegistry<WorkspaceBoardSnapshot>();
const runtimeBuckets = new Map<string, BucketRuntimeState>();
let subscriberCounter = 0;

function getOrCreateRuntime(bucketKey: string): BucketRuntimeState {
  let state = runtimeBuckets.get(bucketKey);
  if (!state) {
    state = {
      status: sharedRegistry.getSnapshot(bucketKey) ? "ready" : "loading",
      error: null,
      retryToken: 0,
      listeners: new Set(),
    };
    runtimeBuckets.set(bucketKey, state);
  }
  return state;
}

function updateRuntime(
  bucketKey: string,
  patch: Partial<Pick<BucketRuntimeState, "status" | "error" | "retryToken">>,
) {
  const state = getOrCreateRuntime(bucketKey);
  let changed = false;
  if (patch.status !== undefined && state.status !== patch.status) {
    state.status = patch.status;
    changed = true;
  }
  if (patch.error !== undefined && state.error !== patch.error) {
    state.error = patch.error;
    changed = true;
  }
  if (patch.retryToken !== undefined && state.retryToken !== patch.retryToken) {
    state.retryToken = patch.retryToken;
    changed = true;
  }
  if (changed) {
    for (const listener of state.listeners) listener();
  }
}

function SharedSubscriptionDriver({
  bucketKey,
  workspaceId,
  focusedAgentId,
  retryToken,
}: {
  bucketKey: string;
  workspaceId: string;
  focusedAgentId: string | null;
  retryToken: number;
}) {
  const getBoard = useRpc(boardGetRpc);
  const subInput = useMemo(
    () => ({ workspaceId, focusedAgentId }),
    [focusedAgentId, workspaceId],
  );

  const subState = useSubscription(boardSubscribeContract, subInput, (data) => {
    sharedRegistry.publish(bucketKey, data);
    updateRuntime(bucketKey, { status: "ready", error: null });
  });

  // React to subscription error / unexpected close.
  useEffect(() => {
    if (subState.status === "error") {
      updateRuntime(bucketKey, {
        status: "error",
        error: subState.error?.message || SUBSCRIPTION_FAILED,
      });
    } else if (subState.status === "closed" && !sharedRegistry.getSnapshot(bucketKey)) {
      updateRuntime(bucketKey, {
        status: "error",
        error: SUBSCRIPTION_CLOSED,
      });
    }
  }, [bucketKey, subState]);

  // First-frame bootstrap via RPC + 8s timeout fallback so UI never spins forever.
  useEffect(() => {
    let cancelled = false;
    const hasSnapshot = Boolean(sharedRegistry.getSnapshot(bucketKey));
    if (!hasSnapshot) {
      updateRuntime(bucketKey, { status: "loading", error: null });
    }

    const timeout = setTimeout(() => {
      if (cancelled) return;
      if (!sharedRegistry.getSnapshot(bucketKey)) {
        updateRuntime(bucketKey, {
          status: "error",
          error: SYNC_TIMEOUT,
        });
      }
    }, INITIAL_SYNC_TIMEOUT_MS);

    void getBoard({ workspaceId, focusedAgentId })
      .then((data) => {
        if (cancelled) return;
        clearTimeout(timeout);
        sharedRegistry.publish(bucketKey, data);
        updateRuntime(bucketKey, { status: "ready", error: null });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (!sharedRegistry.getSnapshot(bucketKey)) {
          clearTimeout(timeout);
          updateRuntime(bucketKey, {
            status: "error",
            error: err instanceof Error && err.message ? err.message : SYNC_FAILED,
          });
        }
      });

    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [bucketKey, focusedAgentId, getBoard, retryToken, workspaceId]);

  return null;
}

/**
 * Deduplicates `boardSubscribeContract` so `MatterBoardComposerPill`, `MatterSubagentTreeFooter`,
 * and `MatterBoardPanel` share ONE single server subscription per workspace/focus key with
 * deterministic owner handoff whenever the owning component unmounts.
 */
export function useSharedWorkspaceBoard(
  workspaceId: string | null,
  focusedAgentId: string | null = null,
): {
  snapshot: WorkspaceBoardSnapshot | null;
  status: SharedBoardStatus;
  error: SharedBoardError | null;
  retry: () => void;
  driver: ReactNode;
} {
  const bucketKey = workspaceId ? `${workspaceId}::${focusedAgentId ?? "*"}` : null;
  const [instanceId] = useState(() => `sub_client_${++subscriberCounter}`);
  const [snapshot, setSnapshot] = useState<WorkspaceBoardSnapshot | null>(() =>
    bucketKey ? sharedRegistry.getSnapshot(bucketKey) : null,
  );
  const [isOwner, setIsOwner] = useState(false);
  const [, setVersion] = useState(0);

  useEffect(() => {
    if (!bucketKey) {
      setSnapshot(null);
      setIsOwner(false);
      return;
    }

    const runtime = getOrCreateRuntime(bucketKey);
    const bump = () => setVersion((v) => v + 1);
    runtime.listeners.add(bump);
    bump();

    const detach = sharedRegistry.attach(bucketKey, instanceId, {
      onSnapshot: (next) => {
        setSnapshot(next);
        if (next) {
          updateRuntime(bucketKey, { status: "ready", error: null });
        }
      },
      onOwnerChange: (owned) => setIsOwner(owned),
    });

    return () => {
      detach();
      runtime.listeners.delete(bump);
      if (runtime.listeners.size === 0 && !sharedRegistry.getOwnerId(bucketKey)) {
        runtimeBuckets.delete(bucketKey);
      }
    };
  }, [bucketKey, instanceId]);

  const retry = useCallback(() => {
    if (!bucketKey) return;
    const runtime = getOrCreateRuntime(bucketKey);
    updateRuntime(bucketKey, {
      status: "loading",
      error: null,
      retryToken: runtime.retryToken + 1,
    });
  }, [bucketKey]);

  const runtime = bucketKey ? getOrCreateRuntime(bucketKey) : null;
  const status: SharedBoardStatus = !bucketKey
    ? "ready"
    : snapshot
      ? "ready"
      : (runtime?.status ?? "loading");
  const error = !bucketKey ? null : (runtime?.error ?? null);
  const retryToken = runtime?.retryToken ?? 0;

  const driver =
    bucketKey && workspaceId && isOwner ? (
      <SharedSubscriptionDriver
        key={`${bucketKey}:${retryToken}`}
        bucketKey={bucketKey}
        workspaceId={workspaceId}
        focusedAgentId={focusedAgentId}
        retryToken={retryToken}
      />
    ) : null;

  return { snapshot, status, error, retry, driver };
}
