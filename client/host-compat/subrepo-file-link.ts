import {
  getWebDocument,
  nearestWebElement,
  type WebDomDocumentLike,
  type WebDomElementLike,
} from "./env.ts";
import { acquireLease, type LeaseHandle } from "./lease.ts";
import { HOST_SELECTORS } from "./selectors.ts";

export interface SubrepoResolveFileInput {
  readonly workspaceId: string;
  readonly filePath?: string;
}

export interface SubrepoResolveFileResult {
  readonly hasNestedSubrepos: boolean;
  readonly found: boolean;
  readonly directHit: boolean;
  readonly workspacePath: string | null;
  readonly subrepoPrefix: string | null;
  readonly lineStart: number | null;
  readonly column: number | null;
}

export type SubrepoResolveFileFn = (
  input: SubrepoResolveFileInput,
) => Promise<SubrepoResolveFileResult>;

export interface SubrepoOpenFileInput {
  readonly workspaceId: string;
  readonly path: string;
  readonly lineStart?: number;
}

export type SubrepoOpenFileResult =
  | boolean
  | { readonly ok: boolean }
  | void
  | Promise<boolean | { readonly ok: boolean } | void>;

export interface SubrepoChatFileLinkBridgeOptions {
  readonly workspaceId: string;
  readonly markerId: string;
  readonly resolveFile: SubrepoResolveFileFn;
  readonly openFile: (input: SubrepoOpenFileInput) => SubrepoOpenFileResult;
  readonly doc?: WebDomDocumentLike | null;
  readonly scope?: unknown;
  readonly probeTtlMs?: number;
}

export interface SubrepoChatFileLinkHandle {
  readonly ready: Promise<boolean>;
  isActive(): boolean;
  release(): void;
}

const LEASE_KEY = "subrepo-chat-file-link";
const DEFAULT_PROBE_TTL_MS = 30_000;
const PROBE_CACHE_MAX_ENTRIES = 64;
const MAX_CANDIDATE_LENGTH = 1024;
const RECOGNIZED_LINK_ATTR = "data-paseo-markdown-recognized-link";

const SKIPPED_SCHEME_RE =
  /^(?:https?:\/\/|mailto:|javascript:|data:|tel:|ftp:|ssh:|blob:|about:|file:|vscode:|plugin:|\/\/)/i;
const ANY_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const GENERIC_NON_LINE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+-]+:(?!\d)/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const LOCATION_SUFFIX_RE =
  /(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?)$/i;
const FILE_EXTENSION_RE = /\.[A-Za-z0-9_-]{1,16}$/;

interface CachedProbeEntry {
  readonly hasNestedSubrepos: boolean;
  readonly expiresAt: number;
}

interface SubrepoBridgeConsumer {
  readonly workspaceId: string;
  readonly markerId: string;
  readonly resolveFile: SubrepoResolveFileFn;
  readonly openFile: (input: SubrepoOpenFileInput) => SubrepoOpenFileResult;
  hasNestedSubrepos: boolean | null;
  disposed: boolean;
}

interface SubrepoBridgeSharedState {
  readonly consumers: Map<symbol, SubrepoBridgeConsumer>;
  readonly bypassTargets: WeakSet<object>;
  readonly inFlightAnchors: WeakSet<object>;
  readonly handleClick: (event: any) => void;
}

let probeCacheByDoc = new WeakMap<WebDomDocumentLike, Map<string, CachedProbeEntry>>();
let inFlightProbeByDoc = new WeakMap<WebDomDocumentLike, Map<string, Promise<boolean>>>();

export function resetSubrepoChatFileLinkCacheForTests(doc?: WebDomDocumentLike | null): void {
  if (doc) {
    probeCacheByDoc.delete(doc);
    inFlightProbeByDoc.delete(doc);
    return;
  }
  probeCacheByDoc = new WeakMap();
  inFlightProbeByDoc = new WeakMap();
}

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isLocalRelativeFileLike(pathWithoutSuffix: string): boolean {
  if (!pathWithoutSuffix) return false;
  if (pathWithoutSuffix.startsWith("/") || pathWithoutSuffix.startsWith("~")) return false;
  if (pathWithoutSuffix.includes("/")) return true;
  return FILE_EXTENSION_RE.test(pathWithoutSuffix);
}

/**
 * Pure helper that extracts a safe local file path candidate from a clicked `<a>` element
 * inside the chat stream, skipping external URLs, anchors, dangerous schemes, and traversal paths.
 */
export function extractChatFileLinkCandidate(
  anchor: WebDomElementLike | null | undefined,
): string | null {
  if (!anchor || typeof anchor !== "object") return null;

  const isRecognized = anchor.getAttribute?.(RECOGNIZED_LINK_ATTR) === "true";
  const rawHrefAttr =
    typeof anchor.getAttribute === "function" ? anchor.getAttribute("href") : undefined;
  const rawHref =
    typeof rawHrefAttr === "string"
      ? rawHrefAttr.trim()
      : rawHrefAttr === null
        ? ""
        : typeof anchor.href === "string"
          ? anchor.href.trim()
          : "";

  let candidateRaw = "";
  if (rawHref) {
    if (
      rawHref.startsWith("#") ||
      SKIPPED_SCHEME_RE.test(rawHref) ||
      ANY_URL_SCHEME_RE.test(rawHref) ||
      GENERIC_NON_LINE_SCHEME_RE.test(rawHref) ||
      WINDOWS_DRIVE_RE.test(rawHref)
    ) {
      return null;
    }
    candidateRaw = rawHref;
  } else if (isRecognized) {
    const text = typeof anchor.textContent === "string" ? anchor.textContent.trim() : "";
    if (
      !text ||
      text.startsWith("#") ||
      SKIPPED_SCHEME_RE.test(text) ||
      ANY_URL_SCHEME_RE.test(text) ||
      GENERIC_NON_LINE_SCHEME_RE.test(text) ||
      WINDOWS_DRIVE_RE.test(text)
    ) {
      return null;
    }
    candidateRaw = text;
  } else {
    return null;
  }

  const decoded = safeDecodeUri(candidateRaw).trim();
  if (!decoded || decoded.length > MAX_CANDIDATE_LENGTH) return null;
  if (/[\u0000-\u001f\u007f\r\n]/.test(decoded)) return null;
  if (
    decoded.startsWith("#") ||
    decoded.startsWith("~") ||
    SKIPPED_SCHEME_RE.test(decoded) ||
    ANY_URL_SCHEME_RE.test(decoded) ||
    GENERIC_NON_LINE_SCHEME_RE.test(decoded) ||
    WINDOWS_DRIVE_RE.test(decoded)
  ) {
    return null;
  }

  const normalizedSlashes = decoded.replace(/\\/g, "/");
  const basePath = normalizedSlashes.replace(LOCATION_SUFFIX_RE, "").trim();
  if (!basePath || basePath === "." || basePath === "/") return null;
  if (basePath.includes("?")) return null;

  const segments = basePath.split("/");
  if (segments.some((segment) => segment === "..")) return null;

  if (!isRecognized && !isLocalRelativeFileLike(basePath)) {
    return null;
  }

  return decoded;
}

function probeWorkspaceNestedSubrepos(
  doc: WebDomDocumentLike,
  workspaceId: string,
  resolveFile: SubrepoResolveFileFn,
  ttlMs: number,
): Promise<boolean> {
  let cache = probeCacheByDoc.get(doc);
  if (!cache) {
    cache = new Map();
    probeCacheByDoc.set(doc, cache);
  }
  const now = Date.now();
  const cached = cache.get(workspaceId);
  if (cached) {
    if (cached.expiresAt > now) {
      return Promise.resolve(cached.hasNestedSubrepos);
    }
    cache.delete(workspaceId);
  }

  let inFlightMap = inFlightProbeByDoc.get(doc);
  if (!inFlightMap) {
    inFlightMap = new Map();
    inFlightProbeByDoc.set(doc, inFlightMap);
  }
  const existing = inFlightMap.get(workspaceId);
  if (existing) {
    return existing;
  }

  const request = Promise.resolve()
    .then(() => resolveFile({ workspaceId }))
    .then(
      (result) => {
        const hasNestedSubrepos = Boolean(result?.hasNestedSubrepos);
        if (!cache!.has(workspaceId) && cache!.size >= PROBE_CACHE_MAX_ENTRIES) {
          const oldestKey = cache!.keys().next().value;
          if (oldestKey !== undefined) {
            cache!.delete(oldestKey);
          }
        }
        cache!.set(workspaceId, {
          hasNestedSubrepos,
          expiresAt: Date.now() + ttlMs,
        });
        return hasNestedSubrepos;
      },
      () => false,
    )
    .finally(() => {
      if (inFlightMap!.get(workspaceId) === request) {
        inFlightMap!.delete(workspaceId);
      }
    });

  inFlightMap.set(workspaceId, request);
  return request;
}

function replayNativeAnchorClick(
  anchor: WebDomElementLike,
  bypassTargets: WeakSet<object>,
): void {
  if (anchor.isConnected === false || typeof anchor.click !== "function") return;
  bypassTargets.add(anchor);
  try {
    anchor.click();
  } catch {
    // Never let synthetic replay errors escape into unhandled rejections.
  } finally {
    bypassTargets.delete(anchor);
  }
}

function isOpenFileSuccess(result: unknown): boolean {
  if (result === false || result === null) return false;
  if (typeof result === "object" && "ok" in (result as Record<string, unknown>)) {
    return (result as { ok?: unknown }).ok === true;
  }
  return true;
}

function findConsumerForChatScroll(
  doc: WebDomDocumentLike,
  consumers: Map<symbol, SubrepoBridgeConsumer>,
  chatScroll: WebDomElementLike,
): SubrepoBridgeConsumer | null {
  if (typeof doc.getElementById !== "function") return null;
  const entries = Array.from(consumers.values());
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const consumer = entries[index];
    if (consumer.disposed) continue;
    const marker = doc.getElementById(consumer.markerId);
    if (marker && marker.closest?.(HOST_SELECTORS.agentChatScroll) === chatScroll) {
      return consumer;
    }
  }
  return null;
}

function mountSharedSubrepoClickBridge(doc: WebDomDocumentLike): SubrepoBridgeSharedState {
  const consumers = new Map<symbol, SubrepoBridgeConsumer>();
  const bypassTargets = new WeakSet<object>();
  const inFlightAnchors = new WeakSet<object>();

  const handleClick = (event: any) => {
    // Single-repo zero-intrusion red line: synchronously return without touching event or DOM
    // when no active workspace consumer has nested sub-repositories.
    let hasAnyNested = false;
    for (const consumer of consumers.values()) {
      if (!consumer.disposed && consumer.hasNestedSubrepos === true) {
        hasAnyNested = true;
        break;
      }
    }
    if (!hasAnyNested) return;

    if (!event || event.defaultPrevented) return;
    if (typeof event.button === "number" && event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    const targetEl = nearestWebElement(event.target);
    if (!targetEl || typeof targetEl.closest !== "function") return;
    const anchor = targetEl.closest("a");
    if (!anchor) return;
    const chatScroll = anchor.closest?.(HOST_SELECTORS.agentChatScroll) ?? null;
    if (!chatScroll) return;

    if (bypassTargets.has(anchor)) {
      bypassTargets.delete(anchor);
      return;
    }

    const owner = findConsumerForChatScroll(doc, consumers, chatScroll);
    if (!owner || owner.hasNestedSubrepos !== true) {
      return;
    }

    const candidate = extractChatFileLinkCandidate(anchor);
    if (!candidate) return;

    event.preventDefault?.();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();

    if (inFlightAnchors.has(anchor)) return;
    inFlightAnchors.add(anchor);

    void (async () => {
      try {
        if (owner.disposed) {
          replayNativeAnchorClick(anchor, bypassTargets);
          return;
        }
        const resolved = await owner.resolveFile({
          workspaceId: owner.workspaceId,
          filePath: candidate,
        });
        if (
          !owner.disposed &&
          resolved?.found &&
          typeof resolved.workspacePath === "string" &&
          resolved.workspacePath.trim()
        ) {
          const lineStart =
            typeof resolved.lineStart === "number" &&
            Number.isSafeInteger(resolved.lineStart) &&
            resolved.lineStart >= 1
              ? resolved.lineStart
              : undefined;
          const openResult = await owner.openFile({
            workspaceId: owner.workspaceId,
            path: resolved.workspacePath.trim(),
            ...(lineStart !== undefined ? { lineStart } : {}),
          });
          if (isOpenFileSuccess(openResult)) {
            return;
          }
        }
        replayNativeAnchorClick(anchor, bypassTargets);
      } catch {
        replayNativeAnchorClick(anchor, bypassTargets);
      } finally {
        inFlightAnchors.delete(anchor);
      }
    })();
  };

  doc.addEventListener?.("click", handleClick, true);

  return {
    consumers,
    bypassTargets,
    inFlightAnchors,
    handleClick,
  };
}

export function acquireSubrepoChatFileLinkBridge(
  options: SubrepoChatFileLinkBridgeOptions,
): SubrepoChatFileLinkHandle {
  const workspaceId =
    typeof options?.workspaceId === "string" ? options.workspaceId.trim() : "";
  const markerId =
    typeof options?.markerId === "string" ? options.markerId.trim() : "";
  const doc = getWebDocument(options?.doc, options?.scope);
  if (!doc || !workspaceId || !markerId || typeof options?.resolveFile !== "function") {
    return {
      ready: Promise.resolve(false),
      isActive: () => false,
      release() {},
    };
  }

  const ttlMs =
    typeof options.probeTtlMs === "number" &&
    Number.isFinite(options.probeTtlMs) &&
    options.probeTtlMs > 0
      ? options.probeTtlMs
      : DEFAULT_PROBE_TTL_MS;

  const lease: LeaseHandle<SubrepoBridgeSharedState> = acquireLease(
    LEASE_KEY,
    () => mountSharedSubrepoClickBridge(doc),
    (state) => {
      doc.removeEventListener?.("click", state.handleClick, true);
      state.consumers.clear();
    },
    { target: doc, scope: options.scope },
  );

  const consumerToken = Symbol("subrepo-file-link-consumer");
  const consumer: SubrepoBridgeConsumer = {
    workspaceId,
    markerId,
    resolveFile: options.resolveFile,
    openFile: options.openFile,
    hasNestedSubrepos: null,
    disposed: false,
  };
  lease.value.consumers.set(consumerToken, consumer);

  const ready = probeWorkspaceNestedSubrepos(doc, workspaceId, options.resolveFile, ttlMs).then(
    (hasNested) => {
      if (!consumer.disposed) {
        consumer.hasNestedSubrepos = hasNested;
      }
      return hasNested;
    },
  );

  let released = false;
  return {
    ready,
    isActive() {
      return !released && !consumer.disposed && lease.isActive();
    },
    release() {
      if (released) return;
      released = true;
      consumer.disposed = true;
      lease.value.consumers.delete(consumerToken);
      lease.release();
    },
  };
}

export function installSubrepoChatFileLinkBridge(
  options: SubrepoChatFileLinkBridgeOptions,
): () => void {
  const handle = acquireSubrepoChatFileLinkBridge(options);
  return () => {
    handle.release();
  };
}
