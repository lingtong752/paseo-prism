import {
  getWebDocument,
  nearestWebElement,
  type WebDomDocumentLike,
  type WebDomElementLike,
} from "./env.ts";
import { acquireLease } from "./lease.ts";
import { HOST_SELECTORS, probeComposerDock, probeParentReturnPill } from "./selectors.ts";

export interface ScopedComposer {
  readonly root: WebDomElementLike;
  readonly textarea: WebDomElementLike;
}

export function findScopedComposer(
  anchorId: string,
  markerPrefix: string,
  options?: { doc?: WebDomDocumentLike | null; scope?: unknown },
): ScopedComposer | null {
  const result = probeComposerDock(anchorId, {
    markerPrefix,
    doc: options?.doc,
    scope: options?.scope,
  });
  if (!result) return null;
  return { root: result.root, textarea: result.textarea };
}

export function isSendActionButton(target: unknown, root: WebDomElementLike): boolean {
  const element = nearestWebElement(target);
  const button = element?.closest?.(HOST_SELECTORS.buttonRoleOrTag) ?? null;
  if (!button || button.closest?.(HOST_SELECTORS.messageInputRoot) !== root) return false;
  const testId = button.getAttribute?.("data-testid") ?? "";
  if (testId && /send|submit/i.test(testId)) return true;
  const label = button.getAttribute?.("aria-label") ?? "";
  if (!label) return false;
  if (/中断|停止|打断|interrupt|stop|attach|附件|voice|语音|dictat/i.test(label)) return false;
  return /发送|排队|队列|send|queue|steer/i.test(label);
}

export function validateScopedComposerEvent(
  event: any,
  anchorId: string,
  markerPrefix: string,
  options?: { doc?: WebDomDocumentLike | null; scope?: unknown },
): ScopedComposer | null {
  if (!event || event.defaultPrevented) return null;
  const scoped = findScopedComposer(anchorId, markerPrefix, options);
  if (!scoped || scoped.root !== event.currentTarget) return null;
  const { root, textarea } = scoped;
  if (event.type === "keydown") {
    if (event.target !== textarea) return null;
  } else if (!isSendActionButton(event.target, root)) {
    return null;
  }
  if (textarea.disabled || textarea.readOnly || (textarea.value ?? "").trim().startsWith("/")) {
    return null;
  }
  return scoped;
}

export function bindScopedComposerSendInterceptor(options: {
  readonly anchorId: string;
  readonly markerPrefix: string;
  readonly onIntercept: (event: any, scoped: ScopedComposer) => void;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly doc?: WebDomDocumentLike | null;
  readonly scope?: unknown;
}): () => void {
  const maxRetries = options.maxRetries ?? 5;
  const retryDelayMs = options.retryDelayMs ?? 120;
  const lookupOpts = { doc: options.doc, scope: options.scope };

  const dispatch = (event: any) => {
    const scoped = validateScopedComposerEvent(event, options.anchorId, options.markerPrefix, lookupOpts);
    if (!scoped) return;
    options.onIntercept(event, scoped);
  };

  const onKeyDown = (event: any) => {
    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.altKey ||
      event.isComposing ||
      event.keyCode === 229
    ) {
      return;
    }
    dispatch(event);
  };

  const onClick = (event: any) => {
    dispatch(event);
  };

  let boundRoot: WebDomElementLike | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;
  let disposed = false;

  function tryBind(): void {
    if (disposed) return;
    boundRoot = findScopedComposer(options.anchorId, options.markerPrefix, lookupOpts)?.root;
    if (!boundRoot) {
      if (retries < maxRetries) {
        retries += 1;
        retryTimer = setTimeout(tryBind, retryDelayMs);
      }
      return;
    }
    boundRoot.addEventListener?.("keydown", onKeyDown, true);
    boundRoot.addEventListener?.("click", onClick, true);
  }

  tryBind();

  return () => {
    disposed = true;
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    boundRoot?.removeEventListener?.("keydown", onKeyDown, true);
    boundRoot?.removeEventListener?.("click", onClick, true);
  };
}

interface ParentReturnSubscriber {
  readonly anchorId: string;
  readonly doc: WebDomDocumentLike;
  readonly isActive: () => boolean;
  readonly onActivate: () => void;
}

interface ParentReturnDispatcher {
  readonly subscribers: Set<ParentReturnSubscriber>;
}

const PARENT_RETURN_LEASE_KEY = "composer-bridge:parent-return-pill";

export function bindNativeParentReturnPill(options: {
  readonly anchorId: string;
  readonly tooltip: string;
  readonly isActive: () => boolean;
  readonly onActivate: () => void;
  readonly doc?: WebDomDocumentLike | null;
  readonly scope?: unknown;
}): () => void {
  const doc = getWebDocument(options.doc, options.scope);
  if (!doc || typeof doc.getElementById !== "function" || typeof doc.addEventListener !== "function") {
    return () => {};
  }

  const originalTitles = new Map<WebDomElementLike, string | null>();
  const syncTooltip = () => {
    const pill = probeParentReturnPill(options.anchorId, { doc, scope: options.scope });
    if (pill && pill.getAttribute?.("title") !== options.tooltip) {
      if (!originalTitles.has(pill)) {
        originalTitles.set(pill, pill.getAttribute?.("title") ?? null);
      }
      pill.setAttribute?.("title", options.tooltip);
    }
  };

  syncTooltip();
  const tooltipTimer = setTimeout(syncTooltip, 150);

  const lease = acquireLease<ParentReturnDispatcher>(
    PARENT_RETURN_LEASE_KEY,
    () => {
      const subscribers = new Set<ParentReturnSubscriber>();
      const handleActivate = (event: any) => {
        const targetEl = nearestWebElement(event?.target);
        const clickedPill = targetEl?.closest?.(HOST_SELECTORS.parentAgentPill) ?? null;
        if (!clickedPill) return;
        for (const subscriber of [...subscribers]) {
          if (!subscriber.isActive()) continue;
          const ownPill = probeParentReturnPill(subscriber.anchorId, { doc: subscriber.doc });
          if (!ownPill || clickedPill !== ownPill) continue;
          event.preventDefault?.();
          event.stopImmediatePropagation?.();
          event.stopPropagation?.();
          subscriber.onActivate();
          return;
        }
      };
      const onClick = (event: any) => {
        if (typeof event?.button === "number" && event.button !== 0) return;
        handleActivate(event);
      };
      const onKeyDown = (event: any) => {
        const key = event?.key;
        if (key !== "Enter" && key !== " " && key !== "Spacebar") return;
        handleActivate(event);
      };
      doc.addEventListener?.("click", onClick, true);
      doc.addEventListener?.("keydown", onKeyDown, true);
      return {
        subscribers,
        // Store listeners via closure on unmount
        ...({ _onClick: onClick, _onKeyDown: onKeyDown } as Record<string, unknown>),
      } as ParentReturnDispatcher;
    },
    (dispatcher) => {
      const internal = dispatcher as ParentReturnDispatcher & {
        _onClick?: (event: any) => void;
        _onKeyDown?: (event: any) => void;
      };
      if (internal._onClick) doc.removeEventListener?.("click", internal._onClick, true);
      if (internal._onKeyDown) doc.removeEventListener?.("keydown", internal._onKeyDown, true);
      dispatcher.subscribers.clear();
    },
    { target: doc },
  );

  const subscriber: ParentReturnSubscriber = {
    anchorId: options.anchorId,
    doc,
    isActive: options.isActive,
    onActivate: options.onActivate,
  };
  lease.value.subscribers.add(subscriber);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearTimeout(tooltipTimer);
    for (const [pill, originalTitle] of originalTitles) {
      if (pill.getAttribute?.("title") !== options.tooltip) continue;
      if (originalTitle === null) pill.removeAttribute?.("title");
      else pill.setAttribute?.("title", originalTitle);
    }
    originalTitles.clear();
    lease.value.subscribers.delete(subscriber);
    lease.release();
  };
}
