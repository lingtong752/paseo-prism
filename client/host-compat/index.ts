export {
  cancelWebAnimationFrame,
  copyWebText,
  downloadWebHtmlFile,
  getComputedWebStyle,
  getMutationObserverCtor,
  getWebDocument,
  getWebWindow,
  isWebDomAvailable,
  isWebElement,
  nearestWebElement,
  readWebStorageItem,
  requestWebAnimationFrame,
  sanitizeDownloadFilename,
  subscribePrefersReducedMotion,
  usePrefersReducedMotion,
  writeWebStorageItem,
  type NativeReduceMotionSource,
  type WebDomClipboardLike,
  type WebDomDocumentLike,
  type WebDomElementLike,
  type WebDomMediaQueryLike,
  type WebDomMutationObserverCtor,
  type WebDomMutationObserverLike,
  type WebDomNavigatorLike,
  type WebDomRectLike,
  type WebDomSelectionLike,
  type WebDomStorageLike,
  type WebDomStyleLike,
  type WebDomUrlApiLike,
  type WebDomWindowLike,
} from "./env.ts";

export {
  HOST_SELECTORS,
  probeAssistantMessages,
  probeComposerDock,
  probeNativeSubagentHeader,
  probeParentReturnPill,
  resetComposerDockDriftWarningForTests,
  type ComposerDockProbeResult,
} from "./selectors.ts";

export {
  acquireLease,
  getLeaseOwnerCount,
  hasActiveLease,
  HOST_COMPAT_REGISTRY_SYMBOL,
  peekLeaseValue,
  type LeaseHandle,
  type LeaseOptions,
} from "./lease.ts";

export {
  acquireStyleSheet,
  cleanupAllBundleStyleOwners,
  createWebStyleOwner,
  type WebStyleOwner,
  type WebStyleOwnerOptions,
} from "./style-owner.ts";

export {
  isTransparentCssColor,
  parseCssColor,
  parseCssColorTuple,
  resolveSafeSurfaceRgb,
  SAFE_DARK_SURFACE_HEX,
  SAFE_DARK_SURFACE_RGB,
  SAFE_LIGHT_SURFACE_HEX,
  SAFE_LIGHT_SURFACE_RGB,
  type ParsedRgbaColor,
  type RgbaTuple,
  type SurfaceFallbackOptions,
} from "./color.ts";

export {
  isIgnorableChatStreamingBatch,
  isIgnorableChatStreamingMutation,
  pauseDomObserverDuring,
  subscribeDomMutations,
  type DomMutationSubscriber,
} from "./dom-observer.ts";

export {
  acquireHideNativeSubagentPill,
  acquireWebCometVisibilityPause,
  attachWebOverlay,
  buildOpaqueActivePillTokens,
  COMET_PAUSED_ATTR,
  COMET_SVG_ATTR,
  createCometSvgNode,
  installPillHarmonyOnWeb,
  installVisualModalSizingOnWeb,
  isNeutralGrayColor,
  mountStatusComposerPillChrome,
  mountWebCometOverlay,
  PILL_ACCENT_VAR,
  PILL_HARMONY_STYLE_ID,
  PILL_TONE_ATTR,
  registerWebComet,
  VISUAL_MODAL_STYLE_ID,
  type CometLayerSpecLike,
  type CometSvgOptions,
  type OpaqueActivePillTokens,
  type StatusPillPaletteLike,
} from "./overlay-host.ts";

export {
  bindNativeParentReturnPill,
  bindScopedComposerSendInterceptor,
  findScopedComposer,
  isSendActionButton,
  validateScopedComposerEvent,
  type ScopedComposer,
} from "./composer-bridge.ts";

export {
  computeSelectionOverlayLayout,
  SELECTION_OVERLAY_ID,
  SELECTION_OVERLAY_SAFE_MARGIN_PX,
  subscribeSelectionOverlay,
  type SelectionOverlayHandle,
  type SelectionOverlayIcons,
  type SelectionOverlayLabels,
  type SelectionOverlayLayout,
  type SelectionOverlayLayoutInput,
  type SelectionOverlaySubscriberOptions,
  type SelectionOverlayThemeColors,
} from "./selection-overlay.ts";

export { signalUserScrollUp, type ScrollSignalOptions } from "./scroll-signal.ts";

export {
  acquireChatTypographyConsumer,
  buildChatTypographyCss,
  CHAT_TYPOGRAPHY_STYLE_ID,
  createChatTypographyController,
  normalizeChatTypographyPrefs,
  resetChatTypographyControllerForTests,
  type ChatTypographyController,
} from "./chat-typography.ts";

export {
  acquireSubrepoChatFileLinkBridge,
  extractChatFileLinkCandidate,
  installSubrepoChatFileLinkBridge,
  resetSubrepoChatFileLinkCacheForTests,
  type SubrepoChatFileLinkBridgeOptions,
  type SubrepoChatFileLinkHandle,
  type SubrepoOpenFileInput,
  type SubrepoOpenFileResult,
  type SubrepoResolveFileFn,
  type SubrepoResolveFileInput,
  type SubrepoResolveFileResult,
} from "./subrepo-file-link.ts";

import { resetChatTypographyControllerForTests } from "./chat-typography.ts";
import { installPillHarmonyOnWeb, installVisualModalSizingOnWeb } from "./overlay-host.ts";
import { cleanupAllBundleStyleOwners } from "./style-owner.ts";

export interface InstallHostCompatOptions {
  readonly doc?: Document | null;
  readonly scope?: unknown;
  readonly extraCleanups?: ReadonlyArray<() => void>;
}

export function installHostCompat(options?: InstallHostCompatOptions): () => void {
  const releaseHarmony = installPillHarmonyOnWeb(options?.doc, options?.scope);
  const releaseVisualModalSizing = installVisualModalSizingOnWeb(options?.doc, options?.scope);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    releaseHarmony();
    releaseVisualModalSizing();
    resetChatTypographyControllerForTests();
    cleanupAllBundleStyleOwners();
    if (options?.extraCleanups) {
      for (const cleanup of options.extraCleanups) {
        cleanup();
      }
    }
  };
}
