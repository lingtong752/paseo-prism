import {
  cancelWebAnimationFrame,
  getMutationObserverCtor,
  getWebDocument,
  requestWebAnimationFrame,
  type WebDomDocumentLike,
  type WebDomMutationObserverLike,
} from "./env.ts";
import { acquireLease, peekLeaseValue } from "./lease.ts";

const DOM_OBSERVER_LEASE_KEY = "dom-observer:singleton";
const BODY_ATTRIBUTE_FILTER = ["class", "style", "data-theme", "data-testid", "stroke", "fill"];
const ROOT_ATTRIBUTE_FILTER = ["class", "style", "data-theme", "data-paseo-hide-native-subagent"];
const MAX_PENDING_RECORDS = 128;

export interface DomMutationSubscriber {
  readonly filter?: (record: MutationRecord) => boolean;
  readonly onMutation: (records: MutationRecord[]) => void;
}

interface SharedObserverHub {
  readonly subscribers: Set<DomMutationSubscriber>;
  observer: WebDomMutationObserverLike | null;
  pauseDepth: number;
  rafId: number | null;
  pendingRecords: MutationRecord[];
  disposed: boolean;
  reconnect(): void;
  disconnect(): void;
}

function createHub(doc: WebDomDocumentLike, scope?: unknown): SharedObserverHub {
  const subscribers = new Set<DomMutationSubscriber>();
  let observer: WebDomMutationObserverLike | null = null;

  const hub: SharedObserverHub = {
    subscribers,
    observer: null,
    pauseDepth: 0,
    rafId: null,
    pendingRecords: [],
    disposed: false,
    reconnect() {
      if (hub.disposed || hub.pauseDepth > 0 || !observer || !doc.body) return;
      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: BODY_ATTRIBUTE_FILTER,
      });
      if (doc.documentElement) {
        observer.observe(doc.documentElement, {
          attributes: true,
          attributeFilter: ROOT_ATTRIBUTE_FILTER,
        });
      }
    },
    disconnect() {
      observer?.disconnect();
    },
  };

  const flush = () => {
    hub.rafId = null;
    if (hub.disposed || hub.pauseDepth > 0 || hub.pendingRecords.length === 0) {
      hub.pendingRecords.length = 0;
      return;
    }
    const batch = hub.pendingRecords.splice(0, hub.pendingRecords.length);
    for (const subscriber of [...subscribers]) {
      if (hub.disposed) break;
      if (subscriber.filter && !batch.some(subscriber.filter)) continue;
      subscriber.onMutation(batch);
    }
  };

  const handleMutations = (records: MutationRecord[]) => {
    if (hub.disposed || hub.pauseDepth > 0 || !records.length) return;
    const activeSubscribers = [...subscribers];
    if (activeSubscribers.length === 0) return;
    const hasUnfiltered = activeSubscribers.some((subscriber) => !subscriber.filter);
    const seenAttrs = new WeakMap<object, Set<string>>();
    let accepted = 0;
    for (const record of records) {
      if (hub.pendingRecords.length >= MAX_PENDING_RECORDS) break;
      if (record.type === "attributes" && record.target && typeof record.target === "object") {
        const attrName = record.attributeName ?? "";
        let targetAttrs = seenAttrs.get(record.target as object);
        if (!targetAttrs) {
          targetAttrs = new Set<string>();
          seenAttrs.set(record.target as object, targetAttrs);
        }
        if (targetAttrs.has(attrName)) continue;
        targetAttrs.add(attrName);
      }
      if (!hasUnfiltered && !activeSubscribers.some((subscriber) => subscriber.filter?.(record))) {
        continue;
      }
      hub.pendingRecords.push(record);
      accepted += 1;
    }
    if (accepted === 0) return;
    if (hub.rafId !== null) return;
    const scheduled = requestWebAnimationFrame(flush, scope, doc);
    if (scheduled !== null) {
      hub.rafId = scheduled;
    } else {
      flush();
    }
  };

  const ObserverCtor = getMutationObserverCtor(scope, doc);
  if (ObserverCtor) {
    observer = new ObserverCtor(handleMutations);
    hub.observer = observer;
    hub.reconnect();
  }

  return hub;
}

export function subscribeDomMutations(
  docInput: Document | WebDomDocumentLike | undefined | null,
  subscriber: DomMutationSubscriber,
  options?: { scope?: unknown },
): () => void {
  const doc = getWebDocument(docInput, options?.scope);
  if (!doc?.body) return () => {};

  const lease = acquireLease<SharedObserverHub>(
    DOM_OBSERVER_LEASE_KEY,
    () => createHub(doc, options?.scope),
    (hub) => {
      hub.disposed = true;
      cancelWebAnimationFrame(hub.rafId, options?.scope, doc);
      hub.rafId = null;
      hub.pendingRecords.length = 0;
      hub.subscribers.clear();
      hub.disconnect();
    },
    { target: doc },
  );

  const hub = lease.value;
  hub.subscribers.add(subscriber);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    hub.subscribers.delete(subscriber);
    lease.release();
  };
}

export function pauseDomObserverDuring<T>(
  docInput: Document | WebDomDocumentLike | undefined | null,
  fn: () => T,
  options?: { scope?: unknown },
): T {
  const doc = getWebDocument(docInput, options?.scope);
  const hub = doc ? peekLeaseValue<SharedObserverHub>(DOM_OBSERVER_LEASE_KEY, { target: doc }) : undefined;
  if (!hub) return fn();
  hub.pauseDepth += 1;
  if (hub.pauseDepth === 1) {
    hub.disconnect();
  }
  try {
    return fn();
  } finally {
    hub.pauseDepth -= 1;
    if (hub.pauseDepth === 0 && !hub.disposed) {
      hub.reconnect();
    }
  }
}
