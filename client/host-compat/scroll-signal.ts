import { type WebDomElementLike } from "./env.ts";

export interface ScrollSignalOptions {
  readonly blocked?: boolean;
  readonly throttleMs?: number;
  readonly lastTimestampRef?: { current: number };
}

export function signalUserScrollUp(hostNode: unknown, options?: ScrollSignalOptions): boolean {
  if (options?.blocked || !hostNode || typeof hostNode !== "object") return false;
  const node = hostNode as WebDomElementLike;
  const win = node.ownerDocument?.defaultView;
  if (!node.isConnected || !win?.WheelEvent || typeof node.dispatchEvent !== "function") {
    return false;
  }
  const throttleMs = options?.throttleMs ?? 30;
  const now = Date.now();
  if (options?.lastTimestampRef && now - options.lastTimestampRef.current < throttleMs) {
    return false;
  }
  const rect = node.getBoundingClientRect?.();
  const viewportHeight = win.innerHeight ?? 0;
  if (!rect || !rect.width || !rect.height || (rect.bottom ?? rect.top + rect.height) <= 0 || rect.top >= viewportHeight) {
    return false;
  }
  if (options?.lastTimestampRef) {
    options.lastTimestampRef.current = now;
  }
  node.dispatchEvent(new win.WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
  return true;
}
