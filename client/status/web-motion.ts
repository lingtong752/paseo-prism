import { getWebDocument, type WebDomDocumentLike, type WebDomElementLike } from "../host-compat/env.ts";
import * as overlayHost from "../host-compat/overlay-host.ts";

export const COMET_PAUSED_ATTR = overlayHost.COMET_PAUSED_ATTR;

export function acquireWebCometVisibilityPause(doc: Document | WebDomDocumentLike): () => void {
  return overlayHost.acquireWebCometVisibilityPause(doc);
}

export function attachWebOverlay(host: HTMLElement | WebDomElementLike, node: Element | WebDomElementLike): () => void {
  return overlayHost.attachWebOverlay(host, node);
}

export function resolveWebDocument(doc?: Document, scope?: unknown): WebDomDocumentLike | null {
  return getWebDocument(doc, scope);
}

export const registerWebComet = overlayHost.registerWebComet;
export const createCometSvgNode = overlayHost.createCometSvgNode;
export const mountWebCometOverlay = overlayHost.mountWebCometOverlay;
export const mountStatusComposerPillChrome = overlayHost.mountStatusComposerPillChrome;
export type { CometLayerSpecLike, CometSvgOptions, StatusPillPaletteLike } from "../host-compat/overlay-host.ts";
