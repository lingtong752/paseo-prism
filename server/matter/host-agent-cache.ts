import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import { MatterActionError } from "./action-error.ts";
import { extractParentId, isAgentRunning, isCompanionHelperAgent } from "./board-engine.ts";

type AgentUpdateHandler = Parameters<PaseoApi["agents"]["subscribe"]>[0];
export type HostAgentUpdateEvent = Parameters<AgentUpdateHandler>[0];

interface OwnedDirectorySubscription {
  release?: () => Promise<void> | void;
  unsubscribe?: () => Promise<void> | void;
  ready?: Promise<unknown>;
  subscribe?: (observer: {
    snapshot?: (snapshot: unknown) => void;
    update?: (message: unknown) => void;
    error?: (error: unknown) => void;
  }) => () => void;
}

type AgentSubscribeCleanup = (() => void) & { readonly ready?: Promise<unknown> };

export interface ReconcileOptions {
  readonly activeOnly: boolean;
  readonly reason: "cold-start" | "periodic" | "gap" | "manual";
}

export interface HookAgentPatch {
  readonly agent: PluginHookAgent;
  readonly event:
    | "create"
    | "turn_before"
    | "turn_after"
    | "permission_before"
    | "permission_after"
    | "close"
    | "archive";
  readonly turnId?: string | null;
  readonly archivedAt?: string | null;
  readonly outcome?: PluginTurnOutcome;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface HostAgentDirectoryCacheOptions {
  readonly onDirtyWorkspaces?: (workspaceIds: ReadonlySet<string>, reason: string) => void;
  readonly onReconcileError?: (error: unknown, reason: string) => void;
  readonly disableLiveSubscribe?: boolean;
  readonly now?: () => number;
  readonly maxPages?: number;
  readonly pageLimit?: number;
  readonly reconnectBackoffBaseMs?: number;
  readonly reconnectBackoffMaxMs?: number;
}

export interface HostAgentDirectoryStats {
  readonly size: number;
  readonly workspaceCount: number;
  readonly ready: boolean;
  readonly liveSubscribed: boolean;
  readonly truncated: boolean;
  readonly reconnectCount: number;
  readonly reconnectAttempts: number;
  readonly lastGeneration: string | null;
  readonly lastSeq: number | null;
  readonly gapReconcileCount: number;
  readonly lastActiveReconcileMs: number;
  readonly lastFullReconcileMs: number;
}

const MAX_HOST_PAGES = 100;
const PAGE_LIMIT = 100;
const MAX_MISSING_ACTIVE_REFRESHES = 5;
const MAX_BUFFERED_COLD_START_EVENTS = 2000;
const SEQ_ROLLBACK_THRESHOLD = 4;
const SEQ_COUNTER_WRAP_HIGH_WATERMARK = 1_000_000;
const DEFAULT_RECONNECT_BACKOFF_BASE_MS = 5_000;
const DEFAULT_RECONNECT_BACKOFF_MAX_MS = 60_000;

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseIsoMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function isStrictlyOlderUpdatedAt(
  incomingUpdatedAt: string | null | undefined,
  existingUpdatedAt: string | null | undefined,
): boolean {
  const incomingMs = parseIsoMs(incomingUpdatedAt);
  const existingMs = parseIsoMs(existingUpdatedAt);
  return incomingMs > 0 && existingMs > 0 && incomingMs < existingMs;
}

export function supportsHostAgentSubscribe(paseo: PaseoApi | null | undefined): boolean {
  if (process.env.PRISM_DISABLE_INCREMENTAL_CACHE === "1") return false;
  return Boolean(
    paseo &&
      paseo.agents &&
      typeof paseo.agents.list === "function" &&
      typeof paseo.agents.subscribe === "function",
  );
}

function sortedRecordEntries(record: Record<string, unknown> | undefined): Array<[string, unknown]> | null {
  if (!record) return null;
  const keys = Object.keys(record);
  if (keys.length === 0) return null;
  keys.sort();
  return keys.map((key) => [key, record[key]]);
}

function computeAgentFingerprint(agent: PaseoAgent): string {
  const pending = Array.isArray(agent.pendingPermissions)
    ? agent.pendingPermissions.map((item) => [
        item.id ?? "",
        item.name ?? "",
        (item as { requestedAt?: string }).requestedAt ?? "",
      ])
    : null;
  const runtimeInfo = agent.runtimeInfo
    ? [
        agent.runtimeInfo.model ?? null,
        agent.runtimeInfo.modeId ?? null,
        agent.runtimeInfo.thinkingOptionId ?? null,
      ]
    : null;
  return JSON.stringify([
    agent.id,
    agent.workspaceId ?? null,
    extractParentId(agent),
    agent.title ?? null,
    agent.status ?? null,
    agent.provider ?? null,
    agent.model ?? null,
    agent.currentModeId ?? null,
    agent.thinkingOptionId ?? null,
    agent.effectiveThinkingOptionId ?? null,
    runtimeInfo,
    agent.createdAt ?? null,
    agent.updatedAt ?? null,
    agent.archivedAt ?? null,
    agent.lastUserMessageAt ?? null,
    agent.attentionReason ?? null,
    agent.attentionTimestamp ?? null,
    agent.lastError ?? null,
    Boolean(agent.nextTurnPending),
    agent.waitingOn ?? 0,
    agent.backgroundWork?.count ?? 0,
    agent.activeTurn ? [agent.activeTurn.turnId ?? null, agent.activeTurn.startedAt ?? null] : null,
    pending,
    sortedRecordEntries(agent.labels as Record<string, unknown> | undefined),
    sortedRecordEntries(agent.metadata as Record<string, unknown> | undefined),
    Boolean(agent.background),
    Boolean(agent.internal),
  ]);
}

export function scopeAgentsFromList(agents: readonly PaseoAgent[], workspaceId: string): PaseoAgent[] {
  const children = new Map<string, PaseoAgent[]>();
  const scoped = new Map<string, PaseoAgent>();
  for (const agent of agents) {
    if (isCompanionHelperAgent(agent) || !agent.workspaceId) continue;
    if (agent.workspaceId === workspaceId) scoped.set(agent.id, agent);
    const parent = extractParentId(agent);
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(agent);
    children.set(parent, list);
  }
  for (const id of scoped.keys()) {
    for (const child of children.get(id) ?? []) scoped.set(child.id, child);
  }
  return [...scoped.values()];
}

async function fetchDirectoryPages(
  paseo: PaseoApi,
  includeArchived: boolean,
  subscribeOnFirstPage: boolean,
  maxPages: number,
  pageLimit: number,
): Promise<{
  agents: PaseoAgent[];
  subscription: OwnedDirectorySubscription | null;
  truncated: boolean;
}> {
  const results: PaseoAgent[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let ownedSubscription: OwnedDirectorySubscription | null = null;
  let truncated = false;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const requestOptions: Record<string, unknown> = {
      filter: {
        includeArchived,
        includeBackground: false,
        includeInternal: false,
      },
      page: cursor ? { limit: pageLimit, cursor } : { limit: pageLimit },
    };
    if (subscribeOnFirstPage && pageIndex === 0) {
      requestOptions.subscribe = {};
    }
    const response = await paseo.agents.list(
      requestOptions as Parameters<PaseoApi["agents"]["list"]>[0],
    );
    if (subscribeOnFirstPage && pageIndex === 0 && response && "subscription" in response && response.subscription) {
      ownedSubscription = response.subscription as OwnedDirectorySubscription;
    }

    for (const entry of response.entries) {
      const agent = entry.agent;
      if (!agent || isCompanionHelperAgent(agent)) continue;
      if (seen.has(agent.id)) continue;
      seen.add(agent.id);
      results.push(agent);
    }

    const { hasMore, nextCursor } = response.pageInfo;
    if (!hasMore) {
      break;
    }
    if (pageIndex + 1 >= maxPages) {
      truncated = true;
      console.warn(
        `[paseo-prism/matter] host agent directory truncated at ${maxPages} pages (${results.length} agents); continuing in bounded mode`,
      );
      break;
    }
    if (!nextCursor || cursors.has(nextCursor)) {
      throw new MatterActionError({ issue: "actionFailed", details: ["Incomplete host agent list"] });
    }
    cursor = nextCursor;
    cursors.add(cursor);
  }

  return { agents: results, subscription: ownedSubscription, truncated };
}

export class HostAgentDirectoryCache {
  private readonly byId = new Map<string, PaseoAgent>();
  private readonly byWorkspace = new Map<string, Set<string>>();
  private readonly childrenByParent = new Map<string, Set<string>>();
  private readonly parentById = new Map<string, string | null>();
  private readonly fingerprintById = new Map<string, string>();
  private readonly lastNonClosedActiveAtById = new Map<string, string>();

  private readonly dirtyListeners = new Set<(workspaceIds: ReadonlySet<string>, reason: string) => void>();
  private readonly onReconcileError?: (error: unknown, reason: string) => void;
  private readonly disableLiveSubscribe: boolean;
  private readonly now: () => number;
  private readonly maxPages: number;
  private readonly pageLimit: number;
  private readonly reconnectBackoffBaseMs: number;
  private readonly reconnectBackoffMaxMs: number;

  private ready = false;
  private liveSubscribed = false;
  private truncated = false;
  private disposed = false;
  private latestPaseo: PaseoApi | null = null;
  private readyPromise: Promise<void> | null = null;
  private reconcilePromise: Promise<ReadonlySet<string>> | null = null;
  private queuedFullReconcile = false;

  private unsubscribeEvents: AgentSubscribeCleanup | null = null;
  private ownedSubscription: OwnedDirectorySubscription | null = null;
  private ownedObserverUnsubscribe: (() => void) | null = null;
  private bufferedEvents: HostAgentUpdateEvent[] | null = null;
  private coldStartBufferOverflow = false;

  private reconnectAttempts = 0;
  private nextReconnectAtMs = 0;
  private reconnectCount = 0;
  private lastGeneration: string | null = null;
  private lastSeq: number | null = null;
  private gapReconcileCount = 0;
  private lastActiveReconcileMs = 0;
  private lastFullReconcileMs = 0;

  constructor(options?: HostAgentDirectoryCacheOptions) {
    if (options?.onDirtyWorkspaces) {
      this.dirtyListeners.add(options.onDirtyWorkspaces);
    }
    this.onReconcileError = options?.onReconcileError;
    this.disableLiveSubscribe = options?.disableLiveSubscribe ?? false;
    this.now = options?.now ?? (() => Date.now());
    this.maxPages = Math.max(1, Math.floor(options?.maxPages ?? MAX_HOST_PAGES));
    this.pageLimit = Math.max(1, Math.floor(options?.pageLimit ?? PAGE_LIMIT));
    this.reconnectBackoffBaseMs = Math.max(
      0,
      options?.reconnectBackoffBaseMs ?? DEFAULT_RECONNECT_BACKOFF_BASE_MS,
    );
    this.reconnectBackoffMaxMs = Math.max(
      this.reconnectBackoffBaseMs,
      options?.reconnectBackoffMaxMs ?? DEFAULT_RECONNECT_BACKOFF_MAX_MS,
    );
  }

  isReady(): boolean {
    return this.ready && !this.disposed;
  }

  isLiveSubscribed(): boolean {
    return this.liveSubscribed && !this.disposed;
  }

  isTruncated(): boolean {
    return this.truncated && !this.disposed;
  }

  getStats(): HostAgentDirectoryStats {
    return {
      size: this.byId.size,
      workspaceCount: this.byWorkspace.size,
      ready: this.ready,
      liveSubscribed: this.liveSubscribed,
      truncated: this.truncated,
      reconnectCount: this.reconnectCount,
      reconnectAttempts: this.reconnectAttempts,
      lastGeneration: this.lastGeneration,
      lastSeq: this.lastSeq,
      gapReconcileCount: this.gapReconcileCount,
      lastActiveReconcileMs: this.lastActiveReconcileMs,
      lastFullReconcileMs: this.lastFullReconcileMs,
    };
  }

  onDirtyWorkspaces(listener: (workspaceIds: ReadonlySet<string>, reason: string) => void): () => void {
    if (this.disposed) return () => {};
    this.dirtyListeners.add(listener);
    return () => {
      this.dirtyListeners.delete(listener);
    };
  }

  private emitDirty(workspaceIds: ReadonlySet<string>, reason: string): void {
    if (this.disposed || workspaceIds.size === 0 || this.dirtyListeners.size === 0) return;
    for (const listener of this.dirtyListeners) {
      try {
        listener(workspaceIds, reason);
      } catch (error) {
        this.onReconcileError?.(error, reason);
      }
    }
  }

  private releaseSubscriptions(): void {
    const ownedObserverUnsub = this.ownedObserverUnsubscribe;
    this.ownedObserverUnsubscribe = null;
    if (ownedObserverUnsub) {
      try {
        ownedObserverUnsub();
      } catch {
        // ignore teardown errors
      }
    }
    const unsub = this.unsubscribeEvents;
    this.unsubscribeEvents = null;
    if (unsub) {
      try {
        unsub();
      } catch {
        // ignore teardown errors
      }
    }
    const owned = this.ownedSubscription;
    this.ownedSubscription = null;
    if (owned) {
      try {
        const releaseResult = owned.release?.() ?? owned.unsubscribe?.();
        if (releaseResult && typeof (releaseResult as Promise<void>).catch === "function") {
          void (releaseResult as Promise<void>).catch(() => {});
        }
      } catch {
        // ignore teardown errors
      }
    }
  }

  private scheduleReconnectBackoff(baseAttempts = this.reconnectAttempts): void {
    this.reconnectAttempts = baseAttempts + 1;
    const delayMs = Math.min(
      this.reconnectBackoffMaxMs,
      this.reconnectBackoffBaseMs * 2 ** (this.reconnectAttempts - 1),
    );
    this.nextReconnectAtMs = this.now() + delayMs;
  }

  private handleSubscriptionDisconnected(error?: unknown, restoreAttempts?: number): void {
    if (this.disposed) return;
    const wasLive = this.liveSubscribed;
    this.liveSubscribed = false;
    this.bufferedEvents = null;
    this.coldStartBufferOverflow = false;
    this.releaseSubscriptions();
    this.scheduleReconnectBackoff(restoreAttempts ?? this.reconnectAttempts);
    if (error !== undefined) {
      this.onReconcileError?.(error, wasLive ? "subscribe:disconnect" : "subscribe:error");
    }
  }

  private attachLiveSubscription(paseo: PaseoApi, priorAttempts: number): boolean {
    try {
      const sub = paseo.agents.subscribe((event) => {
        this.handleAgentUpdate(event);
      }) as AgentSubscribeCleanup;
      this.unsubscribeEvents = sub;
      const readyPromise = sub?.ready;
      if (readyPromise && typeof readyPromise.then === "function") {
        void readyPromise.then(
          () => {
            if (this.unsubscribeEvents === sub && !this.disposed && this.liveSubscribed) {
              this.reconnectAttempts = 0;
              this.nextReconnectAtMs = 0;
            }
          },
          (error) => {
            if (this.unsubscribeEvents === sub && !this.disposed) {
              this.handleSubscriptionDisconnected(error, priorAttempts);
            }
          },
        );
      }
      return true;
    } catch (error) {
      this.releaseSubscriptions();
      this.onReconcileError?.(error, "subscribe");
      return false;
    }
  }

  private attachOwnedSubscription(
    subscription: OwnedDirectorySubscription | null,
    priorAttempts: number,
  ): void {
    this.ownedSubscription = subscription;
    if (!subscription) return;
    if (subscription.ready && typeof subscription.ready.then === "function") {
      void subscription.ready.then(
        () => {
          if (this.ownedSubscription === subscription && !this.disposed && this.liveSubscribed) {
            this.reconnectAttempts = 0;
            this.nextReconnectAtMs = 0;
          }
        },
        (error) => {
          if (this.ownedSubscription === subscription && !this.disposed) {
            this.handleSubscriptionDisconnected(error, priorAttempts);
          }
        },
      );
    }
    if (typeof subscription.subscribe === "function") {
      try {
        this.ownedObserverUnsubscribe = subscription.subscribe({
          snapshot: () => {},
          update: () => {},
          error: (error) => {
            if (this.ownedSubscription === subscription && !this.disposed) {
              this.handleSubscriptionDisconnected(error);
            }
          },
        });
      } catch {
        // ignore observer registration failures on partial mock subscriptions
      }
    }
  }

  private hasPendingReadyCheck(subscription: OwnedDirectorySubscription | null): boolean {
    const eventReady = this.unsubscribeEvents?.ready;
    const ownedReady = subscription?.ready;
    return Boolean(
      (eventReady && typeof eventReady.then === "function") ||
        (ownedReady && typeof ownedReady.then === "function"),
    );
  }

  private replayBufferedEvents(): void {
    if (!this.bufferedEvents) return;
    const queued = this.bufferedEvents;
    const overflowed = this.coldStartBufferOverflow;
    this.bufferedEvents = null;
    this.coldStartBufferOverflow = false;
    for (const event of queued) {
      this.handleAgentUpdate(event, true);
    }
    if (overflowed && !this.disposed) {
      this.gapReconcileCount += 1;
      this.triggerGapReconcile();
    }
  }

  async ensureReady(paseo: PaseoApi): Promise<void> {
    if (this.disposed) return;
    this.latestPaseo = paseo;
    const canLiveSubscribe = !this.disableLiveSubscribe && supportsHostAgentSubscribe(paseo);
    if (this.ready) {
      if (!canLiveSubscribe || this.liveSubscribed) {
        return;
      }
      if (this.now() < this.nextReconnectAtMs) {
        return;
      }
    }
    if (this.readyPromise) {
      return this.readyPromise;
    }
    const task = this.coldStart(paseo, canLiveSubscribe).finally(() => {
      if (this.readyPromise === task) {
        this.readyPromise = null;
      }
    });
    this.readyPromise = task;
    return task;
  }

  private async coldStart(paseo: PaseoApi, canLiveSubscribe: boolean): Promise<void> {
    const wasAlreadyReady = this.ready;
    const priorAttempts = this.reconnectAttempts;
    let subscribed = false;
    if (canLiveSubscribe) {
      this.releaseSubscriptions();
      this.bufferedEvents = [];
      this.coldStartBufferOverflow = false;
      subscribed = this.attachLiveSubscription(paseo, priorAttempts);
      if (!subscribed) {
        this.bufferedEvents = null;
        this.coldStartBufferOverflow = false;
        this.scheduleReconnectBackoff(priorAttempts);
      }
    }

    try {
      const { agents, subscription, truncated } = await fetchDirectoryPages(
        paseo,
        true,
        subscribed,
        this.maxPages,
        this.pageLimit,
      );
      if (this.disposed) {
        this.releaseSubscriptions();
        return;
      }
      const stillSubscribed = subscribed && this.unsubscribeEvents !== null;
      this.truncated = truncated;
      if (stillSubscribed) {
        this.attachOwnedSubscription(subscription, priorAttempts);
      } else if (subscription) {
        try {
          void (subscription.release?.() ?? subscription.unsubscribe?.());
        } catch {
          // ignore
        }
      }
      const dirty =
        truncated && wasAlreadyReady
          ? this.mergeTruncatedFullInternal(agents)
          : this.replaceAllInternal(agents);
      if (stillSubscribed && wasAlreadyReady) {
        this.lastGeneration = null;
        this.lastSeq = null;
      }
      const timestamp = this.now();
      this.lastFullReconcileMs = timestamp;
      this.lastActiveReconcileMs = timestamp;
      this.liveSubscribed = stillSubscribed;
      this.ready = true;
      if (stillSubscribed) {
        if (wasAlreadyReady) {
          this.reconnectCount += 1;
        }
        if (!this.hasPendingReadyCheck(subscription)) {
          this.reconnectAttempts = 0;
          this.nextReconnectAtMs = 0;
        }
      }
      if (wasAlreadyReady && dirty.size > 0) {
        this.emitDirty(dirty, "reconcile:reconnect");
      }

      this.replayBufferedEvents();
    } catch (error) {
      this.bufferedEvents = null;
      this.coldStartBufferOverflow = false;
      this.releaseSubscriptions();
      this.liveSubscribed = false;
      if (canLiveSubscribe) {
        this.scheduleReconnectBackoff(priorAttempts);
      }
      throw error;
    }
  }

  private handleAgentUpdate(event: HostAgentUpdateEvent, isReplay = false): void {
    if (this.disposed || !event) return;
    const rawKind = (event as { kind?: string }).kind;
    if (rawKind === "error" || rawKind === "disconnected" || rawKind === "closed") {
      this.handleSubscriptionDisconnected(event);
      return;
    }
    if (this.bufferedEvents !== null) {
      if (this.bufferedEvents.length >= MAX_BUFFERED_COLD_START_EVENTS) {
        this.bufferedEvents.shift();
        this.coldStartBufferOverflow = true;
      }
      this.bufferedEvents.push(event);
      return;
    }

    const incomingGeneration =
      typeof event.generation === "string" && event.generation.trim().length > 0
        ? event.generation.trim()
        : null;
    const incomingSeq =
      typeof event.seq === "number" && Number.isFinite(event.seq) ? event.seq : null;

    let generationChanged = false;
    let gapDetected = false;
    let guardStaleUpsert = isReplay;

    if (incomingGeneration !== null) {
      if (this.lastGeneration !== null && incomingGeneration !== this.lastGeneration) {
        generationChanged = true;
        gapDetected = true;
      }
      this.lastGeneration = incomingGeneration;
    }

    if (generationChanged) {
      this.lastSeq = incomingSeq;
    } else if (incomingSeq !== null) {
      if (this.lastSeq !== null) {
        if (incomingSeq === this.lastSeq) {
          return;
        }
        if (incomingSeq < this.lastSeq) {
          const rollbackDelta = this.lastSeq - incomingSeq;
          const isUnversionedRollback =
            incomingGeneration === null &&
            (rollbackDelta >= SEQ_ROLLBACK_THRESHOLD ||
              (incomingSeq <= 1 && this.lastSeq >= 3));
          const isExtremeCounterWrap =
            this.lastSeq >= SEQ_COUNTER_WRAP_HIGH_WATERMARK && incomingSeq <= 10;
          if (isUnversionedRollback || isExtremeCounterWrap) {
            this.lastSeq = incomingSeq;
            gapDetected = true;
            guardStaleUpsert = true;
          } else {
            return;
          }
        } else if (incomingSeq > this.lastSeq + 1) {
          gapDetected = true;
          this.lastSeq = incomingSeq;
        } else {
          this.lastSeq = incomingSeq;
        }
      } else {
        this.lastSeq = incomingSeq;
      }
    }

    if (event.kind === "upsert") {
      const agent = event.agent;
      if (agent && typeof agent.id === "string" && agent.id.length > 0) {
        if (isCompanionHelperAgent(agent)) {
          if (this.byId.has(agent.id)) {
            this.markRemoved(agent.id, "agent_update:helper", true);
          }
        } else {
          const existing = this.byId.get(agent.id);
          const isStale =
            guardStaleUpsert &&
            existing !== undefined &&
            isStrictlyOlderUpdatedAt(agent.updatedAt, existing.updatedAt);
          if (!isStale) {
            this.upsertAgent(agent, { notify: true, reason: "agent_update:upsert" });
          }
        }
      }
    } else if (event.kind === "remove") {
      if (typeof event.agentId === "string" && event.agentId.length > 0) {
        this.markRemoved(event.agentId, "agent_update:remove", true);
      }
    }

    if (gapDetected) {
      this.gapReconcileCount += 1;
      this.triggerGapReconcile();
    }
  }

  private triggerGapReconcile(): void {
    if (this.disposed || !this.latestPaseo) return;
    const paseo = this.latestPaseo;
    void this.reconcileNow(paseo, { activeOnly: false, reason: "gap" }).catch((error) => {
      this.onReconcileError?.(error, "gap");
    });
  }

  private addToSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = new Set<string>();
      map.set(key, bucket);
    }
    bucket.add(value);
  }

  private removeFromSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
    const bucket = map.get(key);
    if (!bucket) return;
    bucket.delete(value);
    if (bucket.size === 0) {
      map.delete(key);
    }
  }

  private indexAgent(agent: PaseoAgent): { changed: boolean } {
    const nextFingerprint = computeAgentFingerprint(agent);
    const prevFingerprint = this.fingerprintById.get(agent.id);
    const prevAgent = this.byId.get(agent.id);

    const prevWorkspace = nonEmptyString(prevAgent?.workspaceId);
    const nextWorkspace = nonEmptyString(agent.workspaceId);
    if (prevWorkspace !== nextWorkspace) {
      if (prevWorkspace) this.removeFromSetMap(this.byWorkspace, prevWorkspace, agent.id);
      if (nextWorkspace) this.addToSetMap(this.byWorkspace, nextWorkspace, agent.id);
    } else if (!prevAgent && nextWorkspace) {
      this.addToSetMap(this.byWorkspace, nextWorkspace, agent.id);
    }

    const prevParent = this.parentById.get(agent.id) ?? null;
    const nextParent = extractParentId(agent);
    if (prevParent !== nextParent) {
      if (prevParent) this.removeFromSetMap(this.childrenByParent, prevParent, agent.id);
      if (nextParent) this.addToSetMap(this.childrenByParent, nextParent, agent.id);
    } else if (!prevAgent && nextParent) {
      this.addToSetMap(this.childrenByParent, nextParent, agent.id);
    }

    this.parentById.set(agent.id, nextParent);
    this.byId.set(agent.id, agent);
    this.fingerprintById.set(agent.id, nextFingerprint);
    if (agent.status !== "closed" && !agent.archivedAt) {
      const prevActiveAt = this.lastNonClosedActiveAtById.get(agent.id) ?? null;
      let bestIso = prevActiveAt;
      let bestMs = parseIsoMs(prevActiveAt);
      for (const candidate of [nonEmptyString(agent.updatedAt), nonEmptyString(agent.attentionTimestamp)]) {
        const ms = parseIsoMs(candidate);
        if (candidate && ms >= bestMs && ms > 0) {
          bestIso = candidate;
          bestMs = ms;
        }
      }
      if (bestIso) this.lastNonClosedActiveAtById.set(agent.id, bestIso);
    }
    return { changed: prevFingerprint !== nextFingerprint };
  }

  private unindexAgent(agentId: string): boolean {
    const prevAgent = this.byId.get(agentId);
    if (!prevAgent) return false;

    const prevWorkspace = nonEmptyString(prevAgent.workspaceId);
    if (prevWorkspace) {
      this.removeFromSetMap(this.byWorkspace, prevWorkspace, agentId);
    }
    const prevParent = this.parentById.get(agentId) ?? null;
    if (prevParent) {
      this.removeFromSetMap(this.childrenByParent, prevParent, agentId);
    }

    this.parentById.delete(agentId);
    this.byId.delete(agentId);
    this.fingerprintById.delete(agentId);
    this.lastNonClosedActiveAtById.delete(agentId);
    return true;
  }

  private replaceAllInternal(agents: readonly PaseoAgent[]): ReadonlySet<string> {
    const dirtyWorkspaces = new Set<string>();
    const nextIds = new Set<string>();

    for (const agent of agents) {
      if (!agent || isCompanionHelperAgent(agent)) continue;
      nextIds.add(agent.id);
      const beforeAffected = this.getAffectedWorkspaces(agent.id, agent.workspaceId);
      const { changed } = this.indexAgent(agent);
      if (changed) {
        for (const wsId of beforeAffected) dirtyWorkspaces.add(wsId);
        for (const wsId of this.getAffectedWorkspaces(agent.id, agent.workspaceId)) {
          dirtyWorkspaces.add(wsId);
        }
      }
    }

    for (const existingId of [...this.byId.keys()]) {
      if (nextIds.has(existingId)) continue;
      for (const wsId of this.collectRemovalAffectedWorkspaces(existingId)) {
        dirtyWorkspaces.add(wsId);
      }
      this.unindexAgent(existingId);
    }

    return dirtyWorkspaces;
  }

  private mergeTruncatedFullInternal(agents: readonly PaseoAgent[]): ReadonlySet<string> {
    const dirtyWorkspaces = new Set<string>();
    for (const agent of agents) {
      if (!agent || isCompanionHelperAgent(agent)) continue;
      const beforeAffected = this.getAffectedWorkspaces(agent.id, agent.workspaceId);
      const { changed } = this.indexAgent(agent);
      if (changed) {
        for (const wsId of beforeAffected) dirtyWorkspaces.add(wsId);
        for (const wsId of this.getAffectedWorkspaces(agent.id, agent.workspaceId)) {
          dirtyWorkspaces.add(wsId);
        }
      }
    }
    return dirtyWorkspaces;
  }

  private collectAncestorWorkspaces(
    startAgentId: string,
    target: Set<string>,
    visited: Set<string>,
  ): void {
    let currentId: string | null = startAgentId;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const currentAgent = this.byId.get(currentId);
      const wsId = nonEmptyString(currentAgent?.workspaceId);
      if (wsId) target.add(wsId);
      currentId = this.parentById.get(currentId) ?? (currentAgent ? extractParentId(currentAgent) : null);
    }
  }

  private collectRemovalAffectedWorkspaces(agentId: string): Set<string> {
    const affected = new Set<string>(this.getAffectedWorkspaces(agentId));
    const directChildren = this.childrenByParent.get(agentId);
    if (directChildren) {
      for (const childId of directChildren) {
        const childWs = nonEmptyString(this.byId.get(childId)?.workspaceId);
        if (childWs) affected.add(childWs);
      }
    }
    return affected;
  }

  getAffectedWorkspaces(
    agentId: string,
    fallbackWorkspaceId?: string | null,
    extraParentHints?: Iterable<string | null | undefined>,
  ): ReadonlySet<string> {
    const affected = new Set<string>();
    const visited = new Set<string>();
    const fallbackWs = nonEmptyString(fallbackWorkspaceId);
    if (fallbackWs) affected.add(fallbackWs);
    this.collectAncestorWorkspaces(agentId, affected, visited);
    if (extraParentHints) {
      for (const hint of extraParentHints) {
        const parentId = nonEmptyString(hint);
        if (parentId) {
          this.collectAncestorWorkspaces(parentId, affected, visited);
        }
      }
    }
    return affected;
  }

  upsertAgent(
    agent: PaseoAgent,
    options?: { readonly notify?: boolean; readonly reason?: string },
  ): ReadonlySet<string> {
    if (this.disposed || !agent || isCompanionHelperAgent(agent)) {
      return new Set();
    }
    const affected = new Set<string>(this.getAffectedWorkspaces(agent.id, agent.workspaceId));
    const { changed } = this.indexAgent(agent);
    for (const wsId of this.getAffectedWorkspaces(agent.id, agent.workspaceId)) {
      affected.add(wsId);
    }
    if (changed && options?.notify) {
      this.emitDirty(affected, options.reason ?? "upsert");
    }
    return affected;
  }

  markRemoved(agentId: string, reason = "remove", notify = true): ReadonlySet<string> {
    if (this.disposed) return new Set();
    const affected = this.collectRemovalAffectedWorkspaces(agentId);
    const removed = this.unindexAgent(agentId);
    if (removed && notify && affected.size > 0) {
      this.emitDirty(affected, reason);
    }
    return affected;
  }

  replaceAll(agents: readonly PaseoAgent[]): ReadonlySet<string> {
    if (this.disposed) return new Set();
    const dirty = this.replaceAllInternal(agents);
    this.ready = true;
    const timestamp = this.now();
    this.lastFullReconcileMs = timestamp;
    this.lastActiveReconcileMs = timestamp;
    return dirty;
  }

  patchFromHook(patch: HookAgentPatch): ReadonlySet<string> {
    if (this.disposed || !patch.agent || isCompanionHelperAgent(patch.agent)) {
      return new Set();
    }
    const { agent: hookAgent, event } = patch;
    const existing = this.byId.get(hookAgent.id);
    const affected = new Set<string>(
      this.getAffectedWorkspaces(hookAgent.id, hookAgent.workspaceId, [hookAgent.parentAgentId]),
    );
    const nowIso = new Date(this.now()).toISOString();

    if (existing) {
      const hookLabels = (hookAgent as { labels?: Readonly<Record<string, string>> }).labels;
      const nextLabels: Record<string, string> = {
        ...(existing.labels ?? {}),
        ...(hookLabels ?? {}),
        ...(patch.labels ?? {}),
      };
      if (hookAgent.parentAgentId && !nextLabels["paseo.parent-agent-id"]) {
        nextLabels["paseo.parent-agent-id"] = hookAgent.parentAgentId;
      }
      const updated: PaseoAgent = {
        ...existing,
        workspaceId: hookAgent.workspaceId ?? existing.workspaceId,
        title: hookAgent.title ?? existing.title,
        labels: nextLabels,
        updatedAt: nowIso,
      };
      switch (event) {
        case "turn_before":
          updated.status = "running";
          updated.lastError = undefined;
          if (updated.attentionReason === "error") {
            updated.attentionReason = null;
            updated.attentionTimestamp = null;
          }
          updated.activeTurn = patch.turnId
            ? { turnId: patch.turnId, startedAt: nowIso }
            : existing.activeTurn ?? { turnId: "", startedAt: nowIso };
          break;
        case "turn_after":
          updated.activeTurn = null;
          if (patch.outcome?.kind === "failed") {
            updated.status = "error";
            updated.lastError = patch.outcome.error?.message ?? existing.lastError;
          } else {
            updated.lastError = undefined;
            if (updated.attentionReason === "error") {
              updated.attentionReason = null;
              updated.attentionTimestamp = null;
            }
            if (updated.status === "running" || updated.status === "initializing" || updated.status === "error") {
              updated.status = "idle";
            }
          }
          break;
        case "close":
          updated.status = "closed";
          updated.activeTurn = null;
          break;
        case "archive":
          updated.status = "closed";
          updated.activeTurn = null;
          updated.archivedAt = nonEmptyString(patch.archivedAt) ?? nowIso;
          break;
        default:
          break;
      }
      this.indexAgent(updated);
      for (const wsId of this.getAffectedWorkspaces(updated.id, updated.workspaceId, [
        hookAgent.parentAgentId,
      ])) {
        affected.add(wsId);
      }
      return affected;
    }

    if (event === "create" && (this.liveSubscribed || this.ready) && hookAgent.workspaceId) {
      const hookLabels = (hookAgent as { labels?: Readonly<Record<string, string>> }).labels;
      const syntheticLabels: Record<string, string> = {
        ...(hookLabels ?? {}),
        ...(patch.labels ?? {}),
      };
      if (hookAgent.parentAgentId && !syntheticLabels["paseo.parent-agent-id"]) {
        syntheticLabels["paseo.parent-agent-id"] = hookAgent.parentAgentId;
      }
      const synthetic = {
        id: hookAgent.id,
        workspaceId: hookAgent.workspaceId,
        parentAgentId: hookAgent.parentAgentId,
        provider: hookAgent.provider,
        cwd: hookAgent.cwd,
        title: hookAgent.title,
        status: "initializing",
        createdAt: nowIso,
        updatedAt: nowIso,
        archivedAt: null,
        background: hookAgent.background,
        metadata: hookAgent.metadata ?? {},
        labels: syntheticLabels,
        pendingPermissions: [],
        activeTurn: null,
        nextTurnPending: false,
        backgroundWork: null,
        attentionReason: null,
        attentionTimestamp: null,
        lastError: null,
      } as unknown as PaseoAgent;
      this.indexAgent(synthetic);
      for (const wsId of this.getAffectedWorkspaces(synthetic.id, synthetic.workspaceId, [
        hookAgent.parentAgentId,
      ])) {
        affected.add(wsId);
      }
    }

    return affected;
  }

  getScopedBoardAgents(workspaceId: string): PaseoAgent[] {
    const localIds = this.byWorkspace.get(workspaceId);
    if (!localIds || localIds.size === 0) return [];
    const scoped = new Map<string, PaseoAgent>();
    for (const id of localIds) {
      const agent = this.byId.get(id);
      if (agent) scoped.set(id, agent);
    }
    for (const id of scoped.keys()) {
      const children = this.childrenByParent.get(id);
      if (!children) continue;
      for (const childId of children) {
        if (scoped.has(childId)) continue;
        const child = this.byId.get(childId);
        if (child) scoped.set(childId, child);
      }
    }
    return [...scoped.values()];
  }

  getAgent(agentId: string): PaseoAgent | undefined {
    return this.byId.get(agentId);
  }

  getLastNonClosedActiveAt(agentId: string): string | null {
    return this.lastNonClosedActiveAtById.get(agentId) ?? null;
  }

  getAllAgents(): PaseoAgent[] {
    return [...this.byId.values()];
  }

  getActiveAgents(): PaseoAgent[] {
    const active: PaseoAgent[] = [];
    for (const agent of this.byId.values()) {
      if (!agent.archivedAt && agent.status !== "closed") {
        active.push(agent);
      }
    }
    return active;
  }

  getDirectChildren(parentAgentId: string): PaseoAgent[] {
    const childIds = this.childrenByParent.get(parentAgentId);
    if (!childIds || childIds.size === 0) return [];
    const result: PaseoAgent[] = [];
    for (const childId of childIds) {
      const child = this.byId.get(childId);
      if (child) result.push(child);
    }
    return result;
  }

  hasAnyRunningAgent(): boolean {
    for (const agent of this.byId.values()) {
      if (!agent.archivedAt && isAgentRunning(agent)) {
        return true;
      }
    }
    return false;
  }

  async reconcileNow(paseo: PaseoApi, options: ReconcileOptions): Promise<ReadonlySet<string>> {
    if (this.disposed) return new Set();
    this.latestPaseo = paseo;

    if (this.reconcilePromise) {
      if (!options.activeOnly) {
        this.queuedFullReconcile = true;
      }
      return this.reconcilePromise;
    }

    const run = async (): Promise<ReadonlySet<string>> => {
      const combinedDirty = new Set<string>();
      let currentOptions = options;
      do {
        this.queuedFullReconcile = false;
        if (this.disposed) break;
        const dirty = await this.performReconcile(paseo, currentOptions);
        for (const wsId of dirty) combinedDirty.add(wsId);
        if (this.queuedFullReconcile) {
          currentOptions = { activeOnly: false, reason: "gap" };
        }
      } while (!this.disposed && this.queuedFullReconcile);
      return combinedDirty;
    };

    const task = run().finally(() => {
      if (this.reconcilePromise === task) {
        this.reconcilePromise = null;
      }
    });
    this.reconcilePromise = task;
    return task;
  }

  private async performReconcile(
    paseo: PaseoApi,
    options: ReconcileOptions,
  ): Promise<ReadonlySet<string>> {
    if (
      !this.liveSubscribed &&
      !this.disableLiveSubscribe &&
      supportsHostAgentSubscribe(paseo) &&
      this.now() >= this.nextReconnectAtMs
    ) {
      const reconnectedDirty = await this.attemptReconnect(paseo, options.reason);
      if (reconnectedDirty !== null) {
        return reconnectedDirty;
      }
    }

    if (!options.activeOnly) {
      const { agents, truncated } = await fetchDirectoryPages(
        paseo,
        true,
        false,
        this.maxPages,
        this.pageLimit,
      );
      if (this.disposed) return new Set();
      this.truncated = truncated;
      const dirty = truncated
        ? this.mergeTruncatedFullInternal(agents)
        : this.replaceAllInternal(agents);
      const timestamp = this.now();
      this.lastFullReconcileMs = timestamp;
      this.lastActiveReconcileMs = timestamp;
      this.ready = true;
      if (dirty.size > 0) {
        this.emitDirty(dirty, `reconcile:${options.reason}`);
      }
      return dirty;
    }

    const { agents, truncated } = await fetchDirectoryPages(
      paseo,
      false,
      false,
      this.maxPages,
      this.pageLimit,
    );
    if (this.disposed) return new Set();
    if (truncated) {
      this.truncated = true;
    }
    const dirty = new Set<string>();
    const seenActiveIds = new Set<string>();

    for (const agent of agents) {
      if (!agent || isCompanionHelperAgent(agent)) continue;
      seenActiveIds.add(agent.id);
      const beforeAffected = this.getAffectedWorkspaces(agent.id, agent.workspaceId);
      const { changed } = this.indexAgent(agent);
      if (changed) {
        for (const wsId of beforeAffected) dirty.add(wsId);
        for (const wsId of this.getAffectedWorkspaces(agent.id, agent.workspaceId)) {
          dirty.add(wsId);
        }
      }
    }

    const missingUnarchivedIds: string[] = [];
    for (const [id, existing] of this.byId) {
      if (!existing.archivedAt && !seenActiveIds.has(id)) {
        missingUnarchivedIds.push(id);
      }
    }

    if (missingUnarchivedIds.length > MAX_MISSING_ACTIVE_REFRESHES) {
      const fullDirty = await this.performReconcile(paseo, {
        activeOnly: false,
        reason: options.reason,
      });
      const unemittedDirty = new Set<string>();
      for (const wsId of dirty) {
        if (!fullDirty.has(wsId)) {
          unemittedDirty.add(wsId);
        }
      }
      if (unemittedDirty.size > 0) {
        this.emitDirty(unemittedDirty, `reconcile:${options.reason}`);
      }
      for (const wsId of fullDirty) dirty.add(wsId);
      return dirty;
    }

    for (const missingId of missingUnarchivedIds) {
      if (this.disposed) break;
      let refreshedAgent: PaseoAgent | null = null;
      try {
        const refreshed = await paseo.agents.ref(missingId).refresh();
        refreshedAgent = refreshed?.agent ?? null;
      } catch {
        refreshedAgent = null;
      }
      if (refreshedAgent && !isCompanionHelperAgent(refreshedAgent)) {
        const beforeAffected = this.getAffectedWorkspaces(refreshedAgent.id, refreshedAgent.workspaceId);
        const { changed } = this.indexAgent(refreshedAgent);
        if (changed) {
          for (const wsId of beforeAffected) dirty.add(wsId);
          for (const wsId of this.getAffectedWorkspaces(refreshedAgent.id, refreshedAgent.workspaceId)) {
            dirty.add(wsId);
          }
        }
      } else {
        for (const wsId of this.collectRemovalAffectedWorkspaces(missingId)) {
          dirty.add(wsId);
        }
        this.unindexAgent(missingId);
      }
    }

    this.lastActiveReconcileMs = this.now();
    this.ready = true;
    if (dirty.size > 0) {
      this.emitDirty(dirty, `reconcile:${options.reason}`);
    }
    return dirty;
  }

  private async attemptReconnect(
    paseo: PaseoApi,
    reason: ReconcileOptions["reason"],
  ): Promise<ReadonlySet<string> | null> {
    const priorAttempts = this.reconnectAttempts;
    this.releaseSubscriptions();
    this.bufferedEvents = [];
    this.coldStartBufferOverflow = false;
    const subscribed = this.attachLiveSubscription(paseo, priorAttempts);
    if (!subscribed) {
      this.bufferedEvents = null;
      this.coldStartBufferOverflow = false;
      this.scheduleReconnectBackoff(priorAttempts);
      return null;
    }

    try {
      const { agents, subscription, truncated } = await fetchDirectoryPages(
        paseo,
        true,
        true,
        this.maxPages,
        this.pageLimit,
      );
      if (this.disposed) {
        this.releaseSubscriptions();
        return new Set();
      }
      const stillSubscribed = this.unsubscribeEvents !== null;
      this.truncated = truncated;
      if (stillSubscribed) {
        this.attachOwnedSubscription(subscription, priorAttempts);
      } else if (subscription) {
        try {
          void (subscription.release?.() ?? subscription.unsubscribe?.());
        } catch {
          // ignore
        }
      }
      const dirty = truncated
        ? this.mergeTruncatedFullInternal(agents)
        : this.replaceAllInternal(agents);
      this.lastGeneration = null;
      this.lastSeq = null;
      const timestamp = this.now();
      this.lastFullReconcileMs = timestamp;
      this.lastActiveReconcileMs = timestamp;
      this.liveSubscribed = stillSubscribed;
      this.ready = true;
      if (stillSubscribed) {
        this.reconnectCount += 1;
        if (!this.hasPendingReadyCheck(subscription)) {
          this.reconnectAttempts = 0;
          this.nextReconnectAtMs = 0;
        }
      }
      if (dirty.size > 0) {
        this.emitDirty(dirty, `reconcile:${reason}`);
      }
      this.replayBufferedEvents();
      return dirty;
    } catch (error) {
      this.bufferedEvents = null;
      this.coldStartBufferOverflow = false;
      this.releaseSubscriptions();
      this.liveSubscribed = false;
      this.scheduleReconnectBackoff(priorAttempts);
      this.onReconcileError?.(error, "reconnect");
      return null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.liveSubscribed = false;
    this.truncated = false;
    this.ready = false;
    this.bufferedEvents = null;
    this.coldStartBufferOverflow = false;
    this.releaseSubscriptions();
    this.byId.clear();
    this.byWorkspace.clear();
    this.childrenByParent.clear();
    this.parentById.clear();
    this.fingerprintById.clear();
    this.lastNonClosedActiveAtById.clear();
    this.dirtyListeners.clear();
  }
}
