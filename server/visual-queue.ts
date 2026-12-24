import { visualReplyKind, visualReplyVersion } from "../shared/contracts.ts";

export interface PendingVisualCard {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly html: string;
  readonly height?: number;
}

/** Measure the serialized timeline.append item, including the envelope and JSON escaping. */
export function measureVisualPayloadBytes(card: PendingVisualCard): number {
  const item = {
    type: "plugin",
    id: card.id,
    kind: visualReplyKind,
    version: visualReplyVersion,
    data: {
      title: card.title,
      ...(card.subtitle ? { subtitle: card.subtitle } : {}),
      html: card.html,
      ...(typeof card.height === "number" ? { height: card.height } : {}),
    },
  };
  return new TextEncoder().encode(JSON.stringify(item)).byteLength;
}

export type VisualEnqueueResult =
  | { readonly accepted: true; readonly reason?: never; readonly evicted?: false }
  | { readonly accepted: false; readonly reason: "capacity" | "disposed"; readonly evicted?: false };

export interface PendingVisualQueueOptions {
  /** Total slots across all turns, including in-flight and retained failures. */
  readonly maxCardsPerAgent?: number;
  readonly ttlMs?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly appendTimeoutMs?: number;
  readonly now?: () => number;
}

export interface VisualFlushOptions {
  /** Omit to flush every turn, including legacy cards. */
  readonly turnId?: string;
  /** Discard exhausted transient failures from this flush instead of retaining them. */
  readonly dropFailed?: boolean;
}

type Append = (card: PendingVisualCard) => Promise<void>;
export type VisualFailure = "permanent" | "retained" | "dropped";
type OnError = (card: PendingVisualCard, error: unknown, disposition?: VisualFailure) => void;

export interface PendingVisualQueue {
  enqueue(agentId: string, card: PendingVisualCard, turnId?: string): VisualEnqueueResult;
  peek(agentId: string, turnId?: string): readonly PendingVisualCard[];
  flush(agentId: string, append: Append, onError?: OnError, options?: VisualFlushOptions): Promise<number>;
  flushAll(
    append: (agentId: string, card: PendingVisualCard) => Promise<void>,
    onError?: (agentId: string, card: PendingVisualCard, error: unknown, disposition?: VisualFailure) => void,
  ): Promise<number>;
  discardRetries(agentId: string, cardId: string): void;
  discardTurn(agentId: string, turnId: string): void;
  clear(agentId: string): void;
  clearAll(): void;
  dispose(): void;
}

interface Entry {
  card: PendingVisualCard;
  readonly turnId?: string;
  expiresAt: number;
  inFlight: boolean;
  retained?: boolean;
  superseded?: boolean;
  cancelWait?: () => void;
}

interface AgentBucket {
  readonly entries: Set<Entry>;
  tail: Promise<void>;
}

function isPermanent(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { permanent, retryable, status } = error as { permanent?: boolean; retryable?: boolean; status?: number };
  if (permanent === true || retryable === false) return true;
  return retryable !== true && typeof status === "number" && status >= 400 && status < 500 &&
    ![408, 409, 425, 429].includes(status);
}

// Wake both a pending append and a retry delay on invalidation. The host has no
// cancellation API, so an already-issued append can still finish after timeout.
async function waitFor(entry: Entry, ms: number, append?: Append): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve, reject) => {
    entry.cancelWait = resolve;
    timer = setTimeout(() => {
      if (append) reject(new Error(`Visual append timed out after ${ms}ms`));
      else resolve();
    }, ms);
  });
  try {
    await (append ? Promise.race([append(entry.card), deadline]) : deadline);
  } finally {
    clearTimeout(timer);
    entry.cancelWait = undefined;
  }
}

/**
 * Serialize snapshots per agent. Entry identity is the cancellation token:
 * clearing and reusing the same agent, turn or card id never revives an old job.
 * Exhausted transient failures return to the same bounded queue for the next
 * matching flush, without refreshing their original TTL or displacing new work.
 */
export function createPendingVisualQueue(options: PendingVisualQueueOptions = {}): PendingVisualQueue {
  const capacity = Math.max(1, options.maxCardsPerAgent ?? 16);
  const ttlMs = Math.max(1, options.ttlMs ?? 30 * 60_000);
  const maxRetries = Math.max(0, options.maxRetries ?? 1);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 120);
  const appendTimeoutMs = Math.max(1, options.appendTimeoutMs ?? 10_000);
  const now = options.now ?? Date.now;
  const byAgent = new Map<string, AgentBucket>();
  let disposed = false;

  function remove(agentId: string, bucket: AgentBucket, entry: Entry) {
    bucket.entries.delete(entry);
    entry.cancelWait?.();
    if (!bucket.entries.size && byAgent.get(agentId) === bucket) byAgent.delete(agentId);
  }

  function pruneStale() {
    const time = now();
    for (const [agentId, bucket] of byAgent) {
      for (const entry of bucket.entries) {
        if (entry.expiresAt <= time) remove(agentId, bucket, entry);
      }
    }
  }

  // Distinct turns may still publish their original cards. Only the latest
  // revision of a stable timeline id may survive a failure for a later flush.
  function discardRetries(agentId: string, cardId: string, keep?: Entry) {
    const bucket = byAgent.get(agentId);
    if (!bucket) return;
    for (const entry of bucket.entries) {
      if (entry === keep || entry.card.id !== cardId) continue;
      if (entry.retained && !entry.inFlight) remove(agentId, bucket, entry);
      else entry.superseded = true;
    }
  }

  function enqueue(agentId: string, card: PendingVisualCard, turnId?: string): VisualEnqueueResult {
    if (disposed) return { accepted: false, reason: "disposed" };
    pruneStale();
    let bucket = byAgent.get(agentId);
    if (!bucket) {
      bucket = { entries: new Set(), tail: Promise.resolve() };
      byAgent.set(agentId, bucket);
    }
    const sameId = [...bucket.entries].filter(entry => !entry.inFlight && entry.card.id === card.id);
    const existing = sameId.find(entry => entry.turnId === turnId);
    if (!existing && bucket.entries.size >= capacity && !sameId.some(entry => entry.retained)) {
      return { accepted: false, reason: "capacity" };
    }
    const expiresAt = now() + ttlMs;
    const current = existing ?? { card, turnId, expiresAt, inFlight: false };
    if (existing) {
      existing.card = card;
      existing.expiresAt = expiresAt;
      existing.retained = false;
      existing.superseded = false;
    } else {
      bucket.entries.add(current);
    }
    discardRetries(agentId, card.id, current);
    return { accepted: true };
  }

  function pending(bucket: AgentBucket, turnId?: string) {
    return [...bucket.entries].filter((e) => !e.inFlight && (turnId === undefined || e.turnId === turnId));
  }

  function peek(agentId: string, turnId?: string): readonly PendingVisualCard[] {
    pruneStale();
    const bucket = byAgent.get(agentId);
    return bucket ? pending(bucket, turnId).map((e) => e.card) : [];
  }

  function flush(agentId: string, append: Append, onError?: OnError, opts: VisualFlushOptions = {}): Promise<number> {
    pruneStale();
    return flushSnapshot(agentId, append, onError, opts);
  }

  function flushSnapshot(agentId: string, append: Append, onError?: OnError, opts: VisualFlushOptions = {}): Promise<number> {
    const bucket = byAgent.get(agentId);
    if (!bucket) return Promise.resolve(0);
    // Reserve synchronously so enqueues from the next turn cannot enter this snapshot.
    const snapshot = pending(bucket, opts.turnId);
    if (!snapshot.length) return bucket.tail.then(() => 0);
    for (const entry of snapshot) entry.inFlight = true;

    const run = bucket.tail.then(async () => {
      let emitted = 0;
      for (const entry of snapshot) {
        for (let attempt = 0; bucket.entries.has(entry); attempt++) {
          if (entry.expiresAt <= now() || (entry.superseded && (entry.retained || attempt > 0))) {
            remove(agentId, bucket, entry);
            break;
          }
          try {
            await waitFor(entry, appendTimeoutMs, append);
            if (bucket.entries.has(entry)) emitted++;
            remove(agentId, bucket, entry);
            break;
          } catch (error) {
            if (!bucket.entries.has(entry)) break;
            const permanent = isPermanent(error);
            if (!permanent && !entry.superseded && attempt < maxRetries && now() + retryDelayMs < entry.expiresAt) {
              if (retryDelayMs) await waitFor(entry, retryDelayMs);
              continue;
            }
            const retain = !permanent && !opts.dropFailed && !entry.superseded && entry.expiresAt > now();
            if (retain) {
              entry.inFlight = false;
              entry.retained = true;
            } else remove(agentId, bucket, entry);
            try {
              onError?.(entry.card, error, permanent ? "permanent" : retain ? "retained" : "dropped");
            } catch {
              // A failing reporter must not strand the rest of this snapshot.
            }
            break;
          }
        }
      }
      return emitted;
    });
    bucket.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  const flushAll: PendingVisualQueue["flushAll"] = async (append, onError) => {
    pruneStale();
    const counts = await Promise.all([...byAgent.keys()].map((id) =>
      flushSnapshot(
        id,
        (card) => append(id, card),
        (card, error, disposition) => onError?.(id, card, error, disposition),
      ),
    ));
    return counts.reduce((sum, count) => sum + count, 0);
  };

  function invalidate(agentId: string, turnId?: string) {
    const bucket = byAgent.get(agentId);
    if (!bucket) return;
    for (const entry of bucket.entries) {
      if (turnId === undefined || entry.turnId === turnId) remove(agentId, bucket, entry);
    }
  }

  function clear(agentId: string) {
    invalidate(agentId);
  }

  function discardTurn(agentId: string, turnId: string) {
    invalidate(agentId, turnId);
  }

  function clearAll() {
    for (const id of byAgent.keys()) clear(id);
  }

  function dispose() {
    disposed = true;
    clearAll();
  }

  return { enqueue, peek, flush, flushAll, discardRetries, discardTurn, clear, clearAll, dispose };
}
