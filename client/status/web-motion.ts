// Symbols are shared across overlapping plugin bundles in the same window.
const visibilityKey = Symbol.for("paseo.prism.comet.visibility");
const positionKey = Symbol.for("paseo.prism.comet.position");
export const COMET_PAUSED_ATTR = "data-paseo-comet-paused";

interface Lease {
  owners: number;
  cleanup(): void;
}

export function acquireWebCometVisibilityPause(doc: Document): () => void {
  const shared = doc as Document & { [visibilityKey]?: Lease };
  const root = doc.documentElement;
  if (!root || !doc.addEventListener) return () => {};
  if (!shared[visibilityKey]) {
    const sync = () => {
      if (doc.hidden || doc.visibilityState === "hidden") root.setAttribute(COMET_PAUSED_ATTR, "true");
      else root.removeAttribute(COMET_PAUSED_ATTR);
    };
    sync();
    doc.addEventListener("visibilitychange", sync);
    shared[visibilityKey] = {
      owners: 0,
      cleanup() {
        doc.removeEventListener("visibilitychange", sync);
        root.removeAttribute(COMET_PAUSED_ATTR);
        delete shared[visibilityKey];
      },
    };
  }
  return retain(shared[visibilityKey]);
}

function retain(lease: Lease) {
  lease.owners++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--lease.owners === 0) lease.cleanup();
  };
}

export function attachWebOverlay(host: HTMLElement, node: Element) {
  const shared = host as HTMLElement & { [positionKey]?: Lease };
  if (!shared[positionKey]) {
    const { style } = host;
    const original = style.position;
    const priority = style.getPropertyPriority("position");
    const computed = host.ownerDocument.defaultView?.getComputedStyle(host).position;
    const change = original === "static" || (!original && (!computed || computed === "static"));
    if (change) style.position = "relative";
    shared[positionKey] = {
      owners: 0,
      cleanup() {
        if (change && style.position === "relative") style.setProperty("position", original, priority);
        delete shared[positionKey];
      },
    };
  }
  const release = retain(shared[positionKey]);
  host.appendChild(node);
  return () => {
    if (node.parentElement === host) node.remove();
    release();
  };
}
