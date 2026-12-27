import { getWebDocument, type WebDomDocumentLike, type WebDomElementLike } from "./env.ts";
import { acquireLease, type LeaseHandle } from "./lease.ts";

const OWNERS_ATTR = "data-pc-owners";
const bundleStyleCleanups = new Set<() => void>();

function readOwners(style: WebDomElementLike): Set<string> {
  return new Set((style.getAttribute?.(OWNERS_ATTR) ?? "").split(",").filter(Boolean));
}

export interface WebStyleOwnerOptions {
  readonly allowFallbackContainer?: boolean;
  readonly registerBundleCleanup?: boolean;
}

export interface WebStyleOwner {
  ensure(doc: Document | WebDomDocumentLike | undefined | null): boolean;
  cleanup(): void;
}

interface OwnedStyleRecord {
  style: WebDomElementLike;
  lease: LeaseHandle<WebDomElementLike>;
}

export function createWebStyleOwner(
  id: string,
  css: string,
  options?: WebStyleOwnerOptions,
): WebStyleOwner {
  const token =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ownedByDoc = new Map<WebDomDocumentLike, OwnedStyleRecord>();
  const leaseKey = `style:${id}`;

  function ensure(docInput: Document | WebDomDocumentLike | undefined | null): boolean {
    const doc = getWebDocument(docInput);
    const container = options?.allowFallbackContainer
      ? doc?.head ?? doc?.documentElement ?? doc?.body ?? null
      : doc?.head ?? null;
    if (!doc || !container || typeof doc.createElement !== "function" || typeof doc.getElementById !== "function") {
      return false;
    }

    let existing = doc.getElementById(id);
    if (existing && !existing.hasAttribute?.(OWNERS_ATTR)) {
      existing.remove?.();
      existing = null;
    }

    let record = ownedByDoc.get(doc);
    if (record && doc.getElementById(id) !== record.style) {
      record.lease.release();
      ownedByDoc.delete(doc);
      record = undefined;
    }

    if (!record) {
      const lease = acquireLease<WebDomElementLike>(
        leaseKey,
        () => {
          let style = doc.getElementById?.(id) ?? null;
          if (style && !style.hasAttribute?.(OWNERS_ATTR)) {
            style.remove?.();
            style = null;
          }
          if (!style) {
            style = doc.createElement!("style");
            style.id = id;
            style.setAttribute?.(OWNERS_ATTR, token);
            style.textContent = css;
            container.appendChild?.(style);
          }
          return style;
        },
        (style) => {
          const current = doc.getElementById?.(id);
          if (current === style && readOwners(style).size === 0) {
            style.remove?.();
          }
        },
        { target: doc },
      );
      record = { style: lease.value, lease };
      ownedByDoc.set(doc, record);
    }

    const style = record.style;
    const owners = readOwners(style);
    if (!owners.has(token)) {
      owners.add(token);
      style.setAttribute?.(OWNERS_ATTR, [...owners].join(","));
    }
    if (style.textContent !== css) {
      style.textContent = css;
    }
    return true;
  }

  function cleanup(): void {
    for (const [doc, record] of ownedByDoc) {
      const style = record.style;
      if (doc.getElementById?.(id) === style) {
        const owners = readOwners(style);
        if (owners.delete(token)) {
          style.setAttribute?.(OWNERS_ATTR, [...owners].join(","));
          if (owners.size === 0) {
            style.remove?.();
          }
        }
      }
      record.lease.release();
    }
    ownedByDoc.clear();
  }

  if (options?.registerBundleCleanup !== false) {
    bundleStyleCleanups.add(cleanup);
  }
  return { ensure, cleanup };
}

export function acquireStyleSheet(
  doc: Document | WebDomDocumentLike | undefined | null,
  id: string,
  css: string,
  options?: WebStyleOwnerOptions,
): () => void {
  const owner = createWebStyleOwner(id, css, {
    ...options,
    registerBundleCleanup: false,
  });
  if (!owner.ensure(doc)) {
    return () => {};
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    owner.cleanup();
  };
}

export function cleanupAllBundleStyleOwners(): void {
  for (const cleanup of [...bundleStyleCleanups]) {
    cleanup();
  }
}
