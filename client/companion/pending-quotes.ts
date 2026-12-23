import { useSyncExternalStore } from "react";
import type { PendingQuoteInput, PendingQuoteItem } from "./quote-format";

const EMPTY_QUOTES: readonly PendingQuoteItem[] = [];
const store = new Map<string, readonly PendingQuoteItem[]>();
const listeners = new Set<() => void>();
let seq = 0;

function emit() {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribePendingQuotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPendingQuotes(agentId: string): readonly PendingQuoteItem[] {
  return store.get(agentId) ?? EMPTY_QUOTES;
}

export function addPendingQuote(agentId: string, input: PendingQuoteInput): PendingQuoteItem | null {
  const quote = input.quote.trim();
  if (!quote) return null;
  const note = input.note?.trim() || undefined;
  const sourceLabel = input.sourceLabel?.trim() || undefined;
  seq += 1;
  const item: PendingQuoteItem = {
    id: `pq-${Date.now().toString(36)}-${seq}`,
    quote,
    note,
    sourceLabel,
    sourceKind: input.sourceKind,
    createdAt: Date.now(),
  };
  const current = store.get(agentId) ?? EMPTY_QUOTES;
  store.set(agentId, [...current, item]);
  emit();
  return item;
}

export function restorePendingQuotes(agentId: string, items: readonly PendingQuoteItem[]): void {
  if (items.length === 0) return;
  const current = store.get(agentId) ?? EMPTY_QUOTES;
  store.set(agentId, [...items, ...current]);
  emit();
}

export function removePendingQuote(agentId: string, id: string): void {
  const current = store.get(agentId);
  if (!current || current.length === 0) return;
  const next = current.filter((item) => item.id !== id);
  if (next.length === 0) {
    store.delete(agentId);
  } else {
    store.set(agentId, next);
  }
  emit();
}

export function clearPendingQuotes(agentId: string): readonly PendingQuoteItem[] {
  const current = store.get(agentId) ?? EMPTY_QUOTES;
  if (current.length === 0) return EMPTY_QUOTES;
  store.delete(agentId);
  emit();
  return current;
}

export function usePendingQuotes(agentId: string): readonly PendingQuoteItem[] {
  return useSyncExternalStore(
    subscribePendingQuotes,
    () => getPendingQuotes(agentId),
    () => EMPTY_QUOTES,
  );
}
