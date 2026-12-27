import { useEffect, useState } from "react";

export interface WebDomRectLike {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom?: number;
  readonly width: number;
  readonly height: number;
}

export interface WebDomStyleLike {
  [key: string]: any;
  position?: string;
  display?: string;
  color?: string;
  inset?: string;
  width?: string;
  height?: string;
  pointerEvents?: string;
  overflow?: string;
  animationDelay?: string;
  setProperty?(name: string, value: string, priority?: string): void;
  getPropertyValue?(name: string): string;
  removeProperty?(name: string): void;
  getPropertyPriority?(name: string): string;
}

export interface WebDomElementLike {
  id?: string;
  nodeType?: number;
  parentElement?: WebDomElementLike | null;
  firstChild?: WebDomElementLike | null;
  firstElementChild?: WebDomElementLike | null;
  lastElementChild?: WebDomElementLike | null;
  nextElementSibling?: WebDomElementLike | null;
  children?: Iterable<WebDomElementLike> & { length?: number; [index: number]: WebDomElementLike };
  ownerDocument?: WebDomDocumentLike | null;
  isConnected?: boolean;
  textContent?: string | null;
  innerHTML?: string;
  value?: string;
  href?: string;
  download?: string;
  type?: string;
  disabled?: boolean;
  readOnly?: boolean;
  style?: WebDomStyleLike;
  dataset?: Record<string, string | undefined>;
  closest?(selector: string): WebDomElementLike | null;
  matches?(selector: string): boolean;
  querySelector?(selector: string): WebDomElementLike | null;
  querySelectorAll?(selector: string): Iterable<WebDomElementLike> & { length?: number; [index: number]: WebDomElementLike };
  contains?(other: unknown): boolean;
  appendChild?(child: WebDomElementLike): void;
  insertBefore?(node: WebDomElementLike, ref: WebDomElementLike | null): void;
  remove?(): void;
  focus?(): void;
  select?(): void;
  click?(): void;
  addEventListener?(type: string, handler: (event: any) => void, capture?: boolean): void;
  removeEventListener?(type: string, handler: (event: any) => void, capture?: boolean): void;
  dispatchEvent?(event: any): boolean;
  getAttribute?(name: string): string | null;
  setAttribute?(name: string, value: string): void;
  hasAttribute?(name: string): boolean;
  removeAttribute?(name: string): void;
  getBoundingClientRect?(): WebDomRectLike;
}

export interface WebDomDocumentLike {
  head?: WebDomElementLike | null;
  body?: WebDomElementLike | null;
  documentElement?: WebDomElementLike | null;
  hidden?: boolean;
  visibilityState?: string;
  defaultView?: WebDomWindowLike | null;
  getElementById?(id: string): WebDomElementLike | null;
  createElement?(tag: string): WebDomElementLike;
  createElementNS?(ns: string, tag: string): WebDomElementLike;
  execCommand?(commandId: string): boolean;
  querySelector?(selector: string): WebDomElementLike | null;
  querySelectorAll?(selector: string): Iterable<WebDomElementLike> & { length?: number; [index: number]: WebDomElementLike };
  addEventListener?(type: string, handler: (event: any) => void, capture?: boolean): void;
  removeEventListener?(type: string, handler: (event: any) => void, capture?: boolean): void;
}

export interface WebDomSelectionLike {
  isCollapsed?: boolean;
  rangeCount: number;
  anchorNode: unknown;
  focusNode: unknown;
  toString(): string;
  removeAllRanges(): void;
  getRangeAt(index: number): { getBoundingClientRect(): WebDomRectLike };
}

export interface WebDomMediaQueryLike {
  readonly matches: boolean;
  addEventListener?(type: "change", listener: () => void): void;
  removeEventListener?(type: "change", listener: () => void): void;
}

export interface WebDomStorageLike {
  getItem?(key: string): string | null;
  setItem?(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface WebDomClipboardLike {
  writeText?(text: string): Promise<void>;
}

export interface WebDomNavigatorLike {
  clipboard?: WebDomClipboardLike;
}

export interface WebDomUrlApiLike {
  createObjectURL?(blob: unknown): string;
  revokeObjectURL?(url: string): void;
}

export interface WebDomWindowLike {
  innerWidth?: number;
  innerHeight?: number;
  localStorage?: WebDomStorageLike;
  navigator?: WebDomNavigatorLike;
  URL?: WebDomUrlApiLike;
  Blob?: new (parts: unknown[], options?: { type?: string }) => unknown;
  getSelection?(): WebDomSelectionLike | null;
  getComputedStyle?(element: WebDomElementLike): Record<string, string> | null;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(id: number): void;
  matchMedia?(query: string): WebDomMediaQueryLike;
  WheelEvent?: new (type: string, init?: { bubbles?: boolean; deltaY?: number }) => any;
  addEventListener?(type: string, handler: (event: any) => void, capture?: boolean): void;
  removeEventListener?(type: string, handler: (event: any) => void, capture?: boolean): void;
}

export interface WebDomMutationObserverLike {
  observe(target: WebDomElementLike, options: Record<string, boolean | string[]>): void;
  disconnect(): void;
}

export type WebDomMutationObserverCtor = new (
  callback: (records: MutationRecord[]) => void,
) => WebDomMutationObserverLike;

export interface NativeReduceMotionSource {
  isReduceMotionEnabled(): Promise<boolean>;
  addEventListener(
    eventName: "reduceMotionChanged",
    handler: (enabled: boolean) => void,
  ): { remove(): void };
}

interface WebScopeLike {
  document?: WebDomDocumentLike;
  window?: WebDomWindowLike;
  localStorage?: WebDomStorageLike;
  navigator?: WebDomNavigatorLike;
  URL?: WebDomUrlApiLike;
  Blob?: new (parts: unknown[], options?: { type?: string }) => unknown;
  matchMedia?: (query: string) => WebDomMediaQueryLike;
  MutationObserver?: WebDomMutationObserverCtor;
  requestAnimationFrame?: (callback: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
}

function asScope(scope?: unknown): WebScopeLike {
  if (scope && typeof scope === "object") {
    return scope as WebScopeLike;
  }
  return globalThis as unknown as WebScopeLike;
}

export function getWebDocument(doc?: unknown, scope?: unknown): WebDomDocumentLike | null {
  if (doc && typeof doc === "object") {
    return doc as WebDomDocumentLike;
  }
  const resolved = asScope(scope).document;
  if (!resolved || typeof resolved !== "object") return null;
  return resolved;
}

export function getWebWindow(scope?: unknown, doc?: WebDomDocumentLike | null): WebDomWindowLike | null {
  const fromScope = asScope(scope).window;
  if (fromScope && typeof fromScope === "object") return fromScope;
  const fromDoc = doc?.defaultView;
  if (fromDoc && typeof fromDoc === "object") return fromDoc;
  return null;
}

export function getMutationObserverCtor(scope?: unknown, doc?: WebDomDocumentLike | null): WebDomMutationObserverCtor | null {
  const scoped = asScope(scope).MutationObserver;
  if (typeof scoped === "function") return scoped;
  const win = getWebWindow(scope, doc) as (WebDomWindowLike & { MutationObserver?: WebDomMutationObserverCtor }) | null;
  if (typeof win?.MutationObserver === "function") return win.MutationObserver;
  return null;
}

export function isWebDomAvailable(doc?: unknown, scope?: unknown): boolean {
  const resolved = getWebDocument(doc, scope);
  if (!resolved) return false;
  return typeof resolved.getElementById === "function" || typeof resolved.createElement === "function";
}

export function isWebElement(node: unknown): node is WebDomElementLike {
  if (!node || typeof node !== "object") return false;
  const candidate = node as { nodeType?: number; closest?: unknown };
  return candidate.nodeType === 1 && typeof candidate.closest === "function";
}

export function nearestWebElement(node: unknown): WebDomElementLike | null {
  if (!node || typeof node !== "object") return null;
  if (isWebElement(node)) return node;
  const parent = (node as { parentElement?: WebDomElementLike | null }).parentElement;
  return parent && typeof parent === "object" ? parent : null;
}

export function getComputedWebStyle(
  element: WebDomElementLike | null | undefined,
  scope?: unknown,
): Record<string, string> | null {
  if (!element) return null;
  const docView = element.ownerDocument?.defaultView;
  const win = docView ?? getWebWindow(scope, element.ownerDocument ?? null);
  if (typeof win?.getComputedStyle !== "function") return null;
  try {
    return win.getComputedStyle(element) ?? null;
  } catch {
    return null;
  }
}

export function requestWebAnimationFrame(callback: () => void, scope?: unknown, doc?: WebDomDocumentLike | null): number | null {
  const win = getWebWindow(scope, doc);
  const raf = win?.requestAnimationFrame ?? asScope(scope).requestAnimationFrame;
  if (typeof raf === "function") {
    return raf.call(win ?? asScope(scope), callback);
  }
  return null;
}

export function cancelWebAnimationFrame(id: number | null, scope?: unknown, doc?: WebDomDocumentLike | null): void {
  if (id === null) return;
  const win = getWebWindow(scope, doc);
  const caf = win?.cancelAnimationFrame ?? asScope(scope).cancelAnimationFrame;
  if (typeof caf === "function") {
    caf.call(win ?? asScope(scope), id);
  }
}

function resolveMatchMedia(scope?: unknown): ((query: string) => WebDomMediaQueryLike) | null {
  const scoped = asScope(scope);
  if (typeof scoped.matchMedia === "function") {
    return scoped.matchMedia.bind(scoped);
  }
  const win = getWebWindow(scope);
  if (typeof win?.matchMedia === "function") {
    return win.matchMedia.bind(win);
  }
  return null;
}

export function subscribePrefersReducedMotion(
  onChange: (reduced: boolean) => void,
  options?: {
    platform?: string;
    accessibilityInfo?: NativeReduceMotionSource;
    scope?: unknown;
  },
): () => void {
  const platform = options?.platform;
  const useWeb = platform === "web" || (!platform && resolveMatchMedia(options?.scope) !== null);
  if (useWeb) {
    const matchMediaFn = resolveMatchMedia(options?.scope);
    if (!matchMediaFn) return () => {};
    const query = matchMediaFn("(prefers-reduced-motion: reduce)");
    if (!query) return () => {};
    const sync = () => onChange(Boolean(query.matches));
    sync();
    query.addEventListener?.("change", sync);
    return () => {
      query.removeEventListener?.("change", sync);
    };
  }
  const accessibilityInfo = options?.accessibilityInfo;
  if (!accessibilityInfo) return () => {};
  let waiting = true;
  const subscription = accessibilityInfo.addEventListener("reduceMotionChanged", (enabled) => {
    waiting = false;
    onChange(enabled);
  });
  void accessibilityInfo.isReduceMotionEnabled().then(
    (enabled) => {
      if (waiting) onChange(enabled);
    },
    () => {},
  );
  return () => {
    waiting = false;
    subscription.remove();
  };
}

export function usePrefersReducedMotion(
  active = true,
  options?: {
    platform?: string;
    accessibilityInfo?: NativeReduceMotionSource;
    scope?: unknown;
  },
): boolean {
  const [reduced, setReduced] = useState(true);
  const platform = options?.platform;
  const accessibilityInfo = options?.accessibilityInfo;
  const scope = options?.scope;

  useEffect(() => {
    if (!active) return;
    return subscribePrefersReducedMotion(setReduced, { platform, accessibilityInfo, scope });
  }, [active, platform, accessibilityInfo, scope]);

  return reduced;
}

function resolveWebStorage(scope?: unknown): WebDomStorageLike | null {
  const scoped = asScope(scope);
  try {
    if (scoped.localStorage && typeof scoped.localStorage.getItem === "function") {
      return scoped.localStorage;
    }
    const win = getWebWindow(scope);
    if (win?.localStorage && typeof win.localStorage.getItem === "function") {
      return win.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function readWebStorageItem(key: string, scope?: unknown): string | null {
  const storage = resolveWebStorage(scope);
  if (!storage?.getItem) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function writeWebStorageItem(key: string, value: string | null, scope?: unknown): boolean {
  const storage = resolveWebStorage(scope);
  if (!storage) return false;
  try {
    if (value === null) {
      storage.removeItem?.(key);
    } else {
      storage.setItem?.(key, value);
    }
    return true;
  } catch {
    return false;
  }
}

export async function copyWebText(
  text: string,
  scope?: unknown,
  doc?: WebDomDocumentLike | null,
): Promise<boolean> {
  const scoped = asScope(scope);
  const win = getWebWindow(scope, doc);
  const clipboard = scoped.navigator?.clipboard ?? win?.navigator?.clipboard;
  if (typeof clipboard?.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea selection copy.
    }
  }
  const resolvedDoc = getWebDocument(doc, scope);
  if (!resolvedDoc?.createElement || !resolvedDoc.body?.appendChild || typeof resolvedDoc.execCommand !== "function") {
    return false;
  }
  const textarea = resolvedDoc.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  if (textarea.style) {
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
  }
  try {
    resolvedDoc.body.appendChild(textarea);
    textarea.focus?.();
    textarea.select?.();
    return Boolean(resolvedDoc.execCommand("copy"));
  } catch {
    return false;
  } finally {
    textarea.remove?.();
  }
}

export function sanitizeDownloadFilename(rawName: string, fallback = "prism-visual", ext = ".html"): string {
  const normalized = rawName
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 72);
  const base = normalized || fallback;
  return base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
}

export function downloadWebHtmlFile(
  filename: string,
  html: string,
  scope?: unknown,
  doc?: WebDomDocumentLike | null,
): boolean {
  const resolvedDoc = getWebDocument(doc, scope);
  if (!resolvedDoc?.createElement) return false;
  const scoped = asScope(scope);
  const win = getWebWindow(scope, doc);
  const BlobCtor = scoped.Blob ?? win?.Blob;
  const urlApi = scoped.URL ?? win?.URL;
  if (typeof BlobCtor !== "function" || typeof urlApi?.createObjectURL !== "function") {
    return false;
  }
  let objectUrl: string | null = null;
  const link = resolvedDoc.createElement("a");
  try {
    const blob = new BlobCtor([html], { type: "text/html;charset=utf-8" });
    objectUrl = urlApi.createObjectURL(blob);
    link.href = objectUrl;
    link.download = sanitizeDownloadFilename(filename);
    if (link.style) {
      link.style.display = "none";
    }
    resolvedDoc.body?.appendChild?.(link);
    link.click?.();
    return true;
  } catch {
    return false;
  } finally {
    link.remove?.();
    if (objectUrl && typeof urlApi.revokeObjectURL === "function") {
      setTimeout(() => {
        try {
          urlApi.revokeObjectURL?.(objectUrl!);
        } catch {
          // Ignore revoke errors after download trigger.
        }
      }, 1000);
    }
  }
}
