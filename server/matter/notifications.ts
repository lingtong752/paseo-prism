import { createHash } from "node:crypto";
import type { PluginNotifications, PluginNotificationSendInput } from "@getpaseo/plugin/server";

export type MatterNotificationKind = "approval" | "error" | "review" | "decision";

export interface MatterNotificationDispatchInput {
  readonly targetId: string;
  readonly kind: MatterNotificationKind;
  readonly token: string;
  readonly title: string;
  readonly body: string;
  readonly key?: string;
  readonly open?: PluginNotificationSendInput["open"];
  readonly data?: PluginNotificationSendInput["data"];
  readonly notifications?: PluginNotifications | null;
}

export interface MatterNotificationDispatcherOptions {
  readonly notifications?: PluginNotifications | null;
  readonly ttlMs?: number;
  readonly crossChannelTtlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

export interface MatterNotificationDispatchResult {
  readonly dispatched: boolean;
  readonly reason: "sent" | "deduplicated" | "unavailable" | "error";
}

const DEFAULT_NOTIFICATION_TTL_MS = 120_000;
const DEFAULT_CROSS_CHANNEL_TTL_MS = 15_000;
const DEFAULT_MAX_ENTRIES = 512;

export function hashNotificationToken(raw: string): string {
  return createHash("sha256").update(raw.trim().replace(/\s+/g, " ")).digest("base64url").slice(0, 16);
}

function normalizeTokenSegment(value: string): string {
  return value.trim().slice(0, 80);
}

function buildDefaultKey(input: MatterNotificationDispatchInput): string {
  const target = normalizeTokenSegment(input.targetId);
  const token = normalizeTokenSegment(input.token);
  if (input.kind === "decision") {
    return `matter-needs-user:${target}:${token.slice(0, 40)}`;
  }
  return `matter-${input.kind}:${target}:${token}`;
}

export class MatterNotificationDispatcher {
  private readonly defaultNotifications: PluginNotifications | null;
  private readonly ttlMs: number;
  private readonly crossChannelTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly seen = new Map<string, number>();
  private readonly recentByTarget = new Map<string, number>();

  constructor(options: MatterNotificationDispatcherOptions = {}) {
    this.defaultNotifications = options.notifications ?? null;
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_NOTIFICATION_TTL_MS);
    this.crossChannelTtlMs =
      options.crossChannelTtlMs !== undefined
        ? Math.max(1, options.crossChannelTtlMs)
        : Math.min(this.ttlMs, DEFAULT_CROSS_CHANNEL_TTL_MS);
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.now = options.now ?? (() => Date.now());
  }

  private prune(currentMs: number): void {
    for (const [key, sentAt] of this.seen) {
      if (currentMs - sentAt >= this.ttlMs) {
        this.seen.delete(key);
      } else {
        break;
      }
    }
    while (this.seen.size > this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.seen.delete(oldestKey);
    }
    const recentRetainMs = Math.max(this.ttlMs, this.crossChannelTtlMs);
    for (const [key, sentAt] of this.recentByTarget) {
      if (currentMs - sentAt >= recentRetainMs) {
        this.recentByTarget.delete(key);
      } else {
        break;
      }
    }
    while (this.recentByTarget.size > this.maxEntries) {
      const oldestKey = this.recentByTarget.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentByTarget.delete(oldestKey);
    }
  }

  getTrackedCount(): number {
    return this.seen.size;
  }

  hasRecent(kind: MatterNotificationKind, targetId: string, windowMs?: number): boolean {
    const normalizedTarget = targetId.trim();
    if (!normalizedTarget) return false;
    const effectiveWindowMs =
      typeof windowMs === "number" && Number.isFinite(windowMs) && windowMs > 0
        ? windowMs
        : this.crossChannelTtlMs;
    const currentMs = this.now();
    this.prune(currentMs);
    const targetKey = `${kind}\0${normalizedTarget}`;
    const previousMs = this.recentByTarget.get(targetKey);
    return previousMs !== undefined && currentMs - previousMs < effectiveWindowMs;
  }

  clear(): void {
    this.seen.clear();
    this.recentByTarget.clear();
  }

  async dispatch(input: MatterNotificationDispatchInput): Promise<MatterNotificationDispatchResult> {
    const sender = input.notifications ?? this.defaultNotifications;
    if (!sender || typeof sender.send !== "function") {
      return { dispatched: false, reason: "unavailable" };
    }

    const targetId = input.targetId.trim();
    const token = input.token.trim();
    if (!targetId || !token) {
      return { dispatched: false, reason: "unavailable" };
    }

    const currentMs = this.now();
    this.prune(currentMs);

    const dedupKey = `${input.kind}\0${targetId}\0${token}`;
    const previousMs = this.seen.get(dedupKey);
    if (previousMs !== undefined && currentMs - previousMs < this.ttlMs) {
      return { dispatched: false, reason: "deduplicated" };
    }

    this.seen.delete(dedupKey);
    this.seen.set(dedupKey, currentMs);
    while (this.seen.size > this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.seen.delete(oldestKey);
    }

    const targetKey = `${input.kind}\0${targetId}`;
    this.recentByTarget.delete(targetKey);
    this.recentByTarget.set(targetKey, currentMs);
    while (this.recentByTarget.size > this.maxEntries) {
      const oldestKey = this.recentByTarget.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentByTarget.delete(oldestKey);
    }

    const payload: PluginNotificationSendInput = {
      title: input.title,
      body: input.body,
      key: input.key ?? buildDefaultKey(input),
      open: input.open ?? { type: "agent", agentId: targetId },
      ...(input.data ? { data: input.data } : {}),
    };

    try {
      await sender.send(payload);
      return { dispatched: true, reason: "sent" };
    } catch {
      return { dispatched: false, reason: "error" };
    }
  }
}
