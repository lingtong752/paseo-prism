import {
  cancelWebAnimationFrame,
  getMutationObserverCtor,
  getWebDocument,
  isWebElement,
  nearestWebElement,
  requestWebAnimationFrame,
  type WebDomDocumentLike,
  type WebDomElementLike,
  type WebDomMutationObserverLike,
} from "./env.ts";
import { acquireLease, peekLeaseValue } from "./lease.ts";
import { HOST_SELECTORS } from "./selectors.ts";

const DOM_OBSERVER_LEASE_KEY = "dom-observer:singleton";
const BODY_ATTRIBUTE_FILTER = ["class", "style", "data-theme", "data-testid", "stroke", "fill"];
const ROOT_ATTRIBUTE_FILTER = ["class", "style", "data-theme", "data-paseo-hide-native-subagent"];
const MAX_PENDING_RECORDS = 128;

const STREAMING_RELEVANT_EXACT_TESTIDS = new Set([
  "subagents-track-header",
  "composer-parent-agent-pill",
  "paseo-visual-modal-body",
  "paseo-visual-modal-frame",
  "paseo-selection-cite-bar",
]);

const STREAMING_RELEVANT_MARKER_ATTRS = [
  "data-companion-pill-tone",
  "data-pc-pill-status",
  "data-paseo-companion-subagent-icon",
  "data-paseo-companion-hide-subagent-dot",
  "data-paseo-companion-hide-idle-dot",
  "data-paseo-comet-overlay",
  "data-prism-managed",
] as const;

const STREAMING_RELEVANT_SELECTOR = [
  HOST_SELECTORS.subagentHeader,
  HOST_SELECTORS.parentAgentPill,
  HOST_SELECTORS.modalDialog,
  HOST_SELECTORS.visualModalBody,
  HOST_SELECTORS.visualModalFrame,
  "[data-companion-pill-tone]",
  "[data-pc-pill-status]",
  "[data-paseo-companion-subagent-icon]",
  "[data-paseo-comet-overlay]",
  "[data-prism-managed]",
].join(", ");

function resolveMutationTargetElement(target: unknown): WebDomElementLike | null {
  const direct = nearestWebElement(target);
  if (direct) return direct;
  if (target && typeof target === "object") {
    const parentNode = (target as { parentNode?: unknown }).parentNode;
    return nearestWebElement(parentNode);
  }
  return null;
}

function isRelevantMarkerElement(element: WebDomElementLike): boolean {
  const testId = element.getAttribute?.("data-testid") ?? "";
  if (
    testId &&
    (STREAMING_RELEVANT_EXACT_TESTIDS.has(testId) ||
      testId.startsWith("plugin-composer-pill-") ||
      testId.includes("subagent") ||
      testId.includes("agent-status"))
  ) {
    return true;
  }
  if (element.getAttribute?.("role") === "dialog") return true;
  for (const attr of STREAMING_RELEVANT_MARKER_ATTRS) {
    if (element.hasAttribute?.(attr)) return true;
  }
  if (typeof element.getAttribute !== "function" && element.matches?.(STREAMING_RELEVANT_SELECTOR)) {
    return true;
  }
  return false;
}

function hasRelevantAncestorWithin(
  element: WebDomElementLike,
  stopAt: WebDomElementLike,
): boolean {
  let current: WebDomElementLike | null | undefined = element;
  while (current) {
    if (isRelevantMarkerElement(current)) return true;
    if (current === stopAt) break;
    current = current.parentElement;
  }
  return false;
}

function containsRelevantMarkerNode(rootNode: unknown): boolean {
  if (!isWebElement(rootNode)) return false;
  const stack: WebDomElementLike[] = [rootNode];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isRelevantMarkerElement(current)) return true;
    const children = current.children;
    if (children) {
      if (typeof children.length === "number" && children.length === 0) continue;
      for (const child of children) {
        if (isWebElement(child)) stack.push(child);
      }
    } else if (typeof current.querySelector === "function") {
      if (current.querySelector(STREAMING_RELEVANT_SELECTOR)) return true;
    }
  }
  return false;
}

function nodeListHasRelevantMarker(
  nodes: Iterable<Node> | ArrayLike<Node> | null | undefined,
): boolean {
  if (!nodes) return false;
  const list = Array.from(nodes);
  for (const node of list) {
    if (containsRelevantMarkerNode(node)) return true;
  }
  return false;
}

function isAgentChatScrollElement(element: WebDomElementLike | null | undefined): boolean {
  if (!element) return false;
  if (typeof element.getAttribute === "function") {
    return element.getAttribute("data-testid") === "agent-chat-scroll";
  }
  return Boolean(element.matches?.(HOST_SELECTORS.agentChatScroll));
}

function findChatScrollAncestor(target: WebDomElementLike): WebDomElementLike | null {
  const candidate = target.closest?.(HOST_SELECTORS.agentChatScroll) ?? null;
  if (!candidate) return null;
  return isAgentChatScrollElement(candidate) ? candidate : null;
}

export function isIgnorableChatStreamingMutation(record: MutationRecord): boolean {
  const target = resolveMutationTargetElement(record.target);
  if (!target) return false;
  const chatScroll = findChatScrollAncestor(target);
  if (!chatScroll) return false;

  if (hasRelevantAncestorWithin(target, chatScroll)) return false;

  if (record.type === "characterData") {
    return true;
  }

  if (record.type === "attributes") {
    const attrName = record.attributeName ?? "";
    if (attrName === "data-theme") return false;
    if (
      attrName === "data-testid" ||
      attrName === "role" ||
      STREAMING_RELEVANT_MARKER_ATTRS.includes(
        attrName as (typeof STREAMING_RELEVANT_MARKER_ATTRS)[number],
      )
    ) {
      return false;
    }
    return true;
  }

  if (record.type === "childList") {
    if (nodeListHasRelevantMarker(record.addedNodes)) return false;
    if (nodeListHasRelevantMarker(record.removedNodes)) return false;
    return true;
  }

  return false;
}

export function isIgnorableChatStreamingBatch(records: readonly MutationRecord[]): boolean {
  if (!records.length) return true;
  for (const record of records) {
    if (!isIgnorableChatStreamingMutation(record)) return false;
  }
  return true;
}

export interface DomMutationSubscriber {
  readonly filter?: (record: MutationRecord) => boolean;
  readonly onMutation: (records: MutationRecord[]) => void;
  readonly includeChatStreaming?: boolean;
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
    const needsChatStreaming = activeSubscribers.some(
      (subscriber) => subscriber.includeChatStreaming === true,
    );
    if (!needsChatStreaming && isIgnorableChatStreamingBatch(records)) {
      return;
    }
    const hasUnfiltered = activeSubscribers.some((subscriber) => !subscriber.filter);
    const seenAttrs = new WeakMap<object, Set<string>>();
    let accepted = 0;
    for (const record of records) {
      if (hub.pendingRecords.length >= MAX_PENDING_RECORDS) break;
      if (!needsChatStreaming && isIgnorableChatStreamingMutation(record)) continue;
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
