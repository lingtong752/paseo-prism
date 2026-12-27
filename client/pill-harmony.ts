import * as overlayHost from "./host-compat/overlay-host.ts";
import type { WebDomDocumentLike } from "./host-compat/env.ts";

export type { OpaqueActivePillTokens } from "./host-compat/overlay-host.ts";

export const PILL_TONE_ATTR = overlayHost.PILL_TONE_ATTR;
export const PILL_ACCENT_VAR = overlayHost.PILL_ACCENT_VAR;
export const isNeutralGrayColor = overlayHost.isNeutralGrayColor;
export const buildOpaqueActivePillTokens = overlayHost.buildOpaqueActivePillTokens;

export function acquireHideNativeSubagentPillOnWeb(
  doc?: Document | WebDomDocumentLike | null,
): () => void {
  return overlayHost.acquireHideNativeSubagentPill(doc);
}

export function installComposerPillHarmony(): () => void {
  return overlayHost.installPillHarmonyOnWeb();
}
