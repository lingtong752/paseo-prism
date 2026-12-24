const OWNERS_ATTR = "data-pc-owners";

function readOwners(style: HTMLElement): Set<string> {
  return new Set((style.getAttribute(OWNERS_ATTR) ?? "").split(",").filter(Boolean));
}

/** One owner per plugin bundle and stylesheet, shared by all its mounted pills and cards. */
export function createWebStyleOwner(id: string, css: string) {
  const token = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const owned = new Set<HTMLElement>();

  function ensure(doc: Document | undefined): boolean {
    if (!doc?.head) return false;
    let style = doc.getElementById(id);
    if (style && !style.hasAttribute(OWNERS_ATTR)) {
      // Legacy cleanup removes the node by identity. Never give it our shared node.
      style.remove();
      style = null;
    }
    if (!style) {
      style = doc.createElement("style");
      style.id = id;
      style.setAttribute(OWNERS_ATTR, token);
      style.textContent = css;
      doc.head.appendChild(style);
    } else {
      const owners = readOwners(style);
      if (!owners.has(token)) {
        owners.add(token);
        style.setAttribute(OWNERS_ATTR, [...owners].join(","));
      }
      if (style.textContent !== css) style.textContent = css;
    }
    owned.add(style);
    return true;
  }

  function cleanup(): void {
    for (const style of owned) {
      if (style.ownerDocument.getElementById(id) !== style) continue;
      const owners = readOwners(style);
      if (!owners.delete(token)) continue;
      style.setAttribute(OWNERS_ATTR, [...owners].join(","));
      if (owners.size === 0) style.remove();
    }
    owned.clear();
  }

  return { ensure, cleanup };
}
