import { join } from "node:path";
import { maxVisualPayloadBytes, visualReplyKind, visualReplyVersion } from "../shared/contracts.ts";
import {
  createSerializedJsonWriter,
  prismPluginDataDir,
  readTextFileIfPresent,
  readTextFileIfPresentSync,
} from "./atomic-json-store.ts";

export interface PendingVisualCard {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly html: string;
  readonly height?: number;
}

export function pendingVisualQueueFilePath(): string {
  return join(prismPluginDataDir(), "pending-visual-queue.json");
}

/** Measure the serialized timeline.append item, including the envelope and JSON escaping. */
export function measureVisualPayloadBytes(card: PendingVisualCard): number {
  const item = {
    type: "plugin",
    id: card.id,
    kind: visualReplyKind,
    version: visualReplyVersion,
    data: {
      id: card.id,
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
  /** Persist pending/retained cards to disk. Defaults to true when filePath is set, otherwise false. */
  readonly persist?: boolean;
  /** Custom persistence file path; defaults to $PASEO_HOME/plugin-data/paseo-prism/pending-visual-queue.json. */
  readonly filePath?: string;
}

export interface VisualFlushOptions {
  /** Omit to flush every turn, including legacy cards. */
  readonly turnId?: string;
  /** Discard exhausted transient failures from this flush instead of retaining them. */
  readonly dropFailed?: boolean;
}

export interface PendingVisualQueueEntrySnapshot {
  readonly card: PendingVisualCard;
  readonly turnId?: string;
  readonly retained?: boolean;
}

export interface PersistedVisualQueueEntry {
  readonly agentId: string;
  readonly card: PendingVisualCard;
  readonly turnId?: string;
  readonly expiresAt: number;
  readonly retained?: boolean;
}

export interface PersistedVisualQueueFile {
  readonly version: 1;
  readonly savedAt: string;
  readonly entries: readonly PersistedVisualQueueEntry[];
}

type Append = (card: PendingVisualCard) => Promise<void>;
export type VisualFailure = "permanent" | "retained" | "dropped";
type OnError = (card: PendingVisualCard, error: unknown, disposition?: VisualFailure) => void;

export interface PendingVisualQueue {
  enqueue(agentId: string, card: PendingVisualCard, turnId?: string): VisualEnqueueResult;
  peek(agentId: string, turnId?: string): readonly PendingVisualCard[];
  peekEntries(agentId: string, turnId?: string): readonly PendingVisualQueueEntrySnapshot[];
  pendingAgentIds(): readonly string[];
  flush(agentId: string, append: Append, onError?: OnError, options?: VisualFlushOptions): Promise<number>;
  flushAll(
    append: (agentId: string, card: PendingVisualCard) => Promise<void>,
    onError?: (agentId: string, card: PendingVisualCard, error: unknown, disposition?: VisualFailure) => void,
  ): Promise<number>;
  discardRetries(agentId: string, cardId: string): void;
  discardTurn(agentId: string, turnId: string): void;
  clear(agentId: string): void;
  clearAll(): void;
  hydrate(): Promise<number>;
  flushSave(): Promise<void>;
  dispose(): Promise<void>;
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

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePersistedEntry(raw: unknown): PersistedVisualQueueEntry | null {
  if (!isObjectRecord(raw)) return null;
  if (typeof raw.agentId !== "string" || !raw.agentId.trim()) return null;
  if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return null;
  if (raw.turnId !== undefined && typeof raw.turnId !== "string") return null;
  if (!isObjectRecord(raw.card)) return null;
  const { id, title, subtitle, html, height } = raw.card;
  if (typeof id !== "string" || !id.trim()) return null;
  if (typeof title !== "string" || !title.trim()) return null;
  if (typeof html !== "string" || !html) return null;
  if (subtitle !== undefined && typeof subtitle !== "string") return null;
  if (height !== undefined && (typeof height !== "number" || !Number.isFinite(height))) return null;
  const card: PendingVisualCard = {
    id: id.trim(),
    title: title.trim(),
    ...(subtitle ? { subtitle } : {}),
    html,
    ...(typeof height === "number" ? { height } : {}),
  };
  if (measureVisualPayloadBytes(card) > maxVisualPayloadBytes) return null;
  return {
    agentId: raw.agentId.trim(),
    card,
    ...(raw.turnId !== undefined ? { turnId: raw.turnId } : {}),
    expiresAt: raw.expiresAt,
    ...(raw.retained === true ? { retained: true } : {}),
  };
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
  const persistToDisk = options.persist ?? Boolean(options.filePath);
  const resolvedFilePath = options.filePath ?? pendingVisualQueueFilePath();
  const writer = persistToDisk ? createSerializedJsonWriter(resolvedFilePath, "[paseo-prism/visual-queue]") : null;
  const byAgent = new Map<string, AgentBucket>();
  let disposed = false;
  let dirty = false;
  let hasPersistedFile = false;

  function collectPersistedEntries(time = now()): PersistedVisualQueueEntry[] {
    const entries: PersistedVisualQueueEntry[] = [];
    for (const [agentId, bucket] of byAgent) {
      for (const entry of bucket.entries) {
        if (entry.expiresAt <= time || entry.superseded) continue;
        entries.push({
          agentId,
          card: entry.card,
          ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
          expiresAt: entry.expiresAt,
          ...(entry.retained ? { retained: true } : {}),
        });
      }
    }
    return entries;
  }

  function serializeEntries(entries: readonly PersistedVisualQueueEntry[]): string {
    const payload: PersistedVisualQueueFile = {
      version: 1,
      savedAt: new Date(now()).toISOString(),
      entries,
    };
    return JSON.stringify(payload);
  }

  function schedulePersist(): void {
    if (!persistToDisk || !writer || disposed) return;
    dirty = true;
    hasPersistedFile = true;
    void writer.schedule(() => {
      dirty = false;
      return serializeEntries(collectPersistedEntries());
    });
  }

  function applyPersistedContent(content: string | null): number {
    if (content === null) return 0;
    hasPersistedFile = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      console.error("[paseo-prism/visual-queue] pending queue unreadable, starting empty:", resolvedFilePath, error);
      return 0;
    }
    if (!isObjectRecord(parsed) || (parsed.version !== undefined && parsed.version !== 1) || !Array.isArray(parsed.entries)) {
      console.error("[paseo-prism/visual-queue] invalid pending queue format, starting empty:", resolvedFilePath);
      return 0;
    }
    const time = now();
    let restored = 0;
    let prunedOrSkipped = false;
    for (const rawEntry of parsed.entries) {
      const entry = parsePersistedEntry(rawEntry);
      if (!entry) {
        prunedOrSkipped = true;
        continue;
      }
      if (entry.expiresAt <= time) {
        prunedOrSkipped = true;
        continue;
      }
      let bucket = byAgent.get(entry.agentId);
      if (!bucket) {
        bucket = { entries: new Set(), tail: Promise.resolve() };
        byAgent.set(entry.agentId, bucket);
      }
      const duplicate = [...bucket.entries].some(
        (existing) => existing.card.id === entry.card.id && existing.turnId === entry.turnId,
      );
      if (duplicate) continue;
      if (bucket.entries.size >= capacity) {
        prunedOrSkipped = true;
        continue;
      }
      bucket.entries.add({
        card: entry.card,
        turnId: entry.turnId,
        expiresAt: entry.expiresAt,
        inFlight: false,
        ...(entry.retained ? { retained: true } : {}),
      });
      restored += 1;
    }
    if (prunedOrSkipped) {
      schedulePersist();
    }
    return restored;
  }

  if (persistToDisk) {
    try {
      applyPersistedContent(readTextFileIfPresentSync(resolvedFilePath));
    } catch (error) {
      console.error("[paseo-prism/visual-queue] failed to load pending queue:", resolvedFilePath, error);
    }
  }

  function remove(agentId: string, bucket: AgentBucket, entry: Entry): boolean {
    const deleted = bucket.entries.delete(entry);
    entry.cancelWait?.();
    if (!bucket.entries.size && byAgent.get(agentId) === bucket) byAgent.delete(agentId);
    return deleted;
  }

  function pruneStale() {
    const time = now();
    let changed = false;
    for (const [agentId, bucket] of byAgent) {
      for (const entry of bucket.entries) {
        if (entry.expiresAt <= time && remove(agentId, bucket, entry)) changed = true;
      }
    }
    if (changed) schedulePersist();
  }

  // Distinct turns may still publish their original cards. Only the latest
  // revision of a stable timeline id may survive a failure for a later flush.
  function discardRetries(agentId: string, cardId: string, keep?: Entry, persist = true) {
    const bucket = byAgent.get(agentId);
    if (!bucket) return;
    let changed = false;
    for (const entry of bucket.entries) {
      if (entry === keep || entry.card.id !== cardId) continue;
      if (entry.retained && !entry.inFlight) {
        if (remove(agentId, bucket, entry)) changed = true;
      } else if (!entry.superseded) {
        entry.superseded = true;
        changed = true;
      }
    }
    if (changed && persist) schedulePersist();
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
    discardRetries(agentId, card.id, current, false);
    schedulePersist();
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

  function peekEntries(agentId: string, turnId?: string): readonly PendingVisualQueueEntrySnapshot[] {
    pruneStale();
    const bucket = byAgent.get(agentId);
    return bucket
      ? pending(bucket, turnId).map((e) => ({
          card: e.card,
          ...(e.turnId !== undefined ? { turnId: e.turnId } : {}),
          ...(e.retained ? { retained: true } : {}),
        }))
      : [];
  }

  function pendingAgentIds(): readonly string[] {
    pruneStale();
    return [...byAgent.entries()]
      .filter(([, bucket]) => [...bucket.entries].some((entry) => !entry.superseded))
      .map(([agentId]) => agentId);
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
      let mutated = false;
      for (const entry of snapshot) {
        for (let attempt = 0; bucket.entries.has(entry); attempt++) {
          if (entry.expiresAt <= now() || (entry.superseded && (entry.retained || attempt > 0))) {
            if (remove(agentId, bucket, entry)) {
              mutated = true;
              schedulePersist();
            }
            break;
          }
          try {
            await waitFor(entry, appendTimeoutMs, append);
            if (bucket.entries.has(entry)) emitted++;
            if (remove(agentId, bucket, entry)) {
              mutated = true;
              schedulePersist();
            }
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
              mutated = true;
              schedulePersist();
            } else if (remove(agentId, bucket, entry)) {
              mutated = true;
              schedulePersist();
            }
            try {
              onError?.(entry.card, error, permanent ? "permanent" : retain ? "retained" : "dropped");
            } catch {
              // A failing reporter must not strand the rest of this snapshot.
            }
            break;
          }
        }
      }
      if (mutated && persistToDisk && !disposed) {
        await flushSave();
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
    let changed = false;
    for (const entry of bucket.entries) {
      if ((turnId === undefined || entry.turnId === turnId) && remove(agentId, bucket, entry)) changed = true;
    }
    if (changed) schedulePersist();
  }

  function clear(agentId: string) {
    invalidate(agentId);
  }

  function discardTurn(agentId: string, turnId: string) {
    invalidate(agentId, turnId);
  }

  function clearAll() {
    let changed = false;
    for (const [agentId, bucket] of [...byAgent.entries()]) {
      for (const entry of [...bucket.entries]) {
        if (remove(agentId, bucket, entry)) changed = true;
      }
    }
    if (changed) schedulePersist();
  }

  async function hydrate(): Promise<number> {
    if (!persistToDisk || disposed) return 0;
    await writer?.whenIdle();
    if (disposed) return 0;
    try {
      const content = await readTextFileIfPresent(resolvedFilePath);
      return applyPersistedContent(content);
    } catch (error) {
      console.error("[paseo-prism/visual-queue] failed to hydrate pending queue:", resolvedFilePath, error);
      return 0;
    }
  }

  function flushSave(): Promise<void> {
    if (!persistToDisk || !writer) return Promise.resolve();
    if (disposed) return writer.whenIdle();
    return writer.flush(() => {
      dirty = false;
      return serializeEntries(collectPersistedEntries());
    }, dirty);
  }

  function dispose(): Promise<void> {
    if (disposed) return writer?.whenIdle() ?? Promise.resolve();
    const surviving = collectPersistedEntries(now());
    const needsSave = persistToDisk && (dirty || surviving.length > 0 || hasPersistedFile);
    disposed = true;
    for (const [agentId, bucket] of [...byAgent.entries()]) {
      for (const entry of [...bucket.entries]) {
        remove(agentId, bucket, entry);
      }
    }
    if (!needsSave || !writer) return writer?.whenIdle() ?? Promise.resolve();
    const serialized = serializeEntries(surviving);
    dirty = false;
    return writer.flush(() => serialized, true);
  }

  return {
    enqueue, peek, peekEntries, pendingAgentIds, flush, flushAll,
    discardRetries: (agentId, cardId) => discardRetries(agentId, cardId, undefined, true),
    discardTurn, clear, clearAll, hydrate, flushSave, dispose,
  };
}
