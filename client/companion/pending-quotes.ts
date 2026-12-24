import { useSyncExternalStore } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { formatPendingQuotesForSend, type PendingQuoteInput, type PendingQuoteItem } from "./quote-format.ts";

export interface QuoteTarget {
  readonly hostId: string;
  readonly workspaceId: string;
  readonly agentId: string;
}

// A bare agent id belongs to a separate legacy namespace, never to a mounted session.
export function quoteTargetKey(target: QuoteTarget | string): string {
  return JSON.stringify(typeof target === "string" ? [target] : [target.hostId, target.workspaceId, target.agentId]);
}

export function quoteMarkerPrefix(target: QuoteTarget) {
  return `paseo-companion-sel-anchor-${encodeURIComponent(quoteTargetKey(target))}-`;
}

export function uniqueQuoteComposer(composers: PluginClientContext["composers"], agentId: string) {
  const matches = composers({ agentId });
  return matches.length === 1 ? matches[0] : undefined;
}

// The native attachment API needs the real id. stageQuoteToComposer forwards the
// same input to addPendingQuote on fallback, but only formats quote fields for Paseo.
export function quoteAttachmentParams(
  composers: PluginClientContext["composers"],
  target: QuoteTarget,
  input: PendingQuoteInput,
) {
  return {
    targetAgentId: target.agentId,
    input: { ...input, quoteTarget: target },
    composers: () => {
      const composer = uniqueQuoteComposer(composers, target.agentId);
      return composer ? [composer] : [];
    },
  };
}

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

export function getPendingQuotes(target: QuoteTarget | string): readonly PendingQuoteItem[] {
  return store.get(quoteTargetKey(target)) ?? EMPTY_QUOTES;
}

export function addPendingQuote(
  target: QuoteTarget | string,
  input: PendingQuoteInput & { readonly quoteTarget?: QuoteTarget },
): PendingQuoteItem | null {
  if (typeof target === "string" && input.quoteTarget) {
    if (target !== input.quoteTarget.agentId) return null;
    target = input.quoteTarget;
  }
  const quote = input.quote.trimEnd();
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
  store.set(quoteTargetKey(target), [...getPendingQuotes(target), item]);
  emit();
  return item;
}

export function removePendingQuote(target: QuoteTarget | string, id: string): void {
  const key = quoteTargetKey(target);
  const current = store.get(key);
  if (!current || current.length === 0) return;
  const next = current.filter((item) => item.id !== id);
  if (next.length === 0) {
    store.delete(key);
  } else {
    store.set(key, next);
  }
  emit();
}

export function clearPendingQuotes(target: QuoteTarget | string): readonly PendingQuoteItem[] {
  const current = getPendingQuotes(target);
  if (current.length === 0) return EMPTY_QUOTES;
  store.delete(quoteTargetKey(target));
  emit();
  return current;
}

export function usePendingQuotes(target: QuoteTarget): readonly PendingQuoteItem[] {
  return useSyncExternalStore(
    subscribePendingQuotes,
    () => getPendingQuotes(target),
    () => EMPTY_QUOTES,
  );
}

// PluginComposer.attachments exposes only this plugin's items. Even [] cannot
// rule out images, files, other plugins or an attachment still being staged.
// Prepare the draft synchronously. Only Paseo can submit it with all attachments.
export function preparePendingQuotes(
  target: QuoteTarget,
  composer: { readonly prompt: string; setPrompt(text: string): void } | undefined,
  expectedText?: string,
  onReady?: () => void,
): boolean {
  const quotes = getPendingQuotes(target);
  if (!composer || !quotes.length) return false;
  const draft = composer.prompt;
  if (typeof draft !== "string" || (expectedText !== undefined && draft !== expectedText)) return false;
  const formatted = formatPendingQuotesForSend(quotes, "");
  if (!formatted) return false;
  onReady?.();
  composer.setPrompt(formatted + "\n\n" + draft);
  // A host callback may have staged another quote while updating the prompt.
  for (const quote of quotes) removePendingQuote(target, quote.id);
  return true;
}
