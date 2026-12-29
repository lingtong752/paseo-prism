import { companionIcons, inlineSvgMarkup } from "../icons.ts";
import {
  isTransparentCssColor,
  parseCssColorTuple,
  resolveSafeSurfaceRgb,
  type SurfaceFallbackOptions,
} from "./color.ts";
import {
  isIgnorableChatStreamingMutation,
  pauseDomObserverDuring,
  subscribeDomMutations,
} from "./dom-observer.ts";
import {
  getComputedWebStyle,
  getWebDocument,
  getWebWindow,
  isWebElement,
  nearestWebElement,
  type WebDomDocumentLike,
  type WebDomElementLike,
} from "./env.ts";
import { acquireLease } from "./lease.ts";
import { HOST_SELECTORS, probeNativeSubagentHeader } from "./selectors.ts";
import { acquireStyleSheet } from "./style-owner.ts";

const STATUS_PILL_OWNER_KEY = Symbol.for("paseo.prism.statusPill.owner");

export const COMET_PAUSED_ATTR = "data-paseo-comet-paused";
export const COMET_OFFSCREEN_ATTR = "data-paseo-comet-offscreen";
export const COMET_SVG_ATTR = "data-paseo-comet-overlay";
export const PILL_HARMONY_STYLE_ID = "paseo-companion-pill-harmony";
export const VISUAL_MODAL_STYLE_ID = "paseo-prism-visual-modal";
export const PILL_TONE_ATTR = "data-companion-pill-tone";
export const PILL_ACCENT_VAR = "--pc-pill-accent";

const PILL_HOVER_ACCENT_VAR = "--pc-pill-hover-accent";
const PILL_BG_VAR = "--pc-pill-bg";
const PILL_HOVER_BG_VAR = "--pc-pill-hover-bg";
const PILL_BORDER_VAR = "--pc-pill-border";
const PILL_HOVER_BORDER_VAR = "--pc-pill-hover-border";
const PILL_SHADOW_VAR = "--pc-pill-shadow";

const SUBAGENT_ICON_ATTR = "data-paseo-companion-subagent-icon";
const SUBAGENT_NATIVE_MARK_ATTR = "data-paseo-companion-hide-subagent-dot";
const HIDE_NATIVE_SUBAGENT_ROOT_ATTR = "data-paseo-hide-native-subagent";
const PARENT_IDLE_DOT_ATTR = "data-paseo-companion-hide-idle-dot";

const PILL_STATUS_ATTR = "data-pc-pill-status";
const PILL_EFFECT_ATTR = "data-pc-pill-effect";
const PILL_THEME_ATTR = "data-pc-pill-theme";

export function acquireWebCometVisibilityPause(
  docInput: Document | WebDomDocumentLike | undefined | null,
  scope?: unknown,
): () => void {
  const doc = getWebDocument(docInput, scope);
  const root = doc?.documentElement;
  if (!doc || !root || typeof doc.addEventListener !== "function") return () => {};

  const lease = acquireLease(
    "overlay:comet-visibility",
    () => {
      const sync = () => {
        if (doc.hidden || doc.visibilityState === "hidden") {
          root.setAttribute?.(COMET_PAUSED_ATTR, "true");
        } else {
          root.removeAttribute?.(COMET_PAUSED_ATTR);
        }
      };
      sync();
      doc.addEventListener!("visibilitychange", sync);
      return sync;
    },
    (sync) => {
      doc.removeEventListener?.("visibilitychange", sync);
      root.removeAttribute?.(COMET_PAUSED_ATTR);
    },
    { target: doc },
  );
  return () => lease.release();
}

interface WebDomIntersectionObserverEntryLike {
  readonly target?: WebDomElementLike | null;
  readonly isIntersecting?: boolean;
  readonly intersectionRatio?: number;
}

interface WebDomIntersectionObserverLike {
  observe(target: WebDomElementLike): void;
  unobserve?(target: WebDomElementLike): void;
  disconnect(): void;
}

type WebDomIntersectionObserverCtor = new (
  callback: (entries: readonly WebDomIntersectionObserverEntryLike[]) => void,
  options?: { root?: WebDomElementLike | null; rootMargin?: string; threshold?: number | number[] },
) => WebDomIntersectionObserverLike;

interface ViewportPauseHub {
  readonly observer: WebDomIntersectionObserverLike;
  readonly counts: Map<WebDomElementLike, number>;
}

function resolveIntersectionObserverCtor(
  doc: WebDomDocumentLike | null,
  scope?: unknown,
): WebDomIntersectionObserverCtor | null {
  const scoped = scope && typeof scope === "object"
    ? (scope as { IntersectionObserver?: unknown }).IntersectionObserver
    : undefined;
  if (typeof scoped === "function") return scoped as WebDomIntersectionObserverCtor;
  const viewCtor = (doc?.defaultView as { IntersectionObserver?: unknown } | null | undefined)?.IntersectionObserver;
  if (typeof viewCtor === "function") return viewCtor as WebDomIntersectionObserverCtor;
  if (scope === undefined) {
    const globalCtor = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    if (typeof globalCtor === "function") return globalCtor as WebDomIntersectionObserverCtor;
  }
  return null;
}

export function acquireWebCometViewportPause(
  host: HTMLElement | WebDomElementLike,
  docInput?: Document | WebDomDocumentLike | null,
  scope?: unknown,
): () => void {
  const hostEl = host as WebDomElementLike;
  const doc = getWebDocument(docInput ?? hostEl.ownerDocument, scope);
  const ObserverCtor = resolveIntersectionObserverCtor(doc, scope);
  if (!doc || !ObserverCtor) return () => {};

  const lease = acquireLease<ViewportPauseHub>(
    "overlay:comet-viewport",
    () => {
      const counts = new Map<WebDomElementLike, number>();
      const observer = new ObserverCtor(
        (entries) => {
          for (const entry of entries) {
            const target = entry?.target;
            if (!target || !counts.has(target)) continue;
            const visible =
              entry.isIntersecting === true ||
              (typeof entry.intersectionRatio === "number" && entry.intersectionRatio > 0);
            if (visible) {
              target.removeAttribute?.(COMET_OFFSCREEN_ATTR);
            } else {
              target.setAttribute?.(COMET_OFFSCREEN_ATTR, "true");
            }
          }
        },
        { threshold: 0 },
      );
      return { observer, counts };
    },
    ({ observer, counts }) => {
      observer.disconnect();
      for (const target of counts.keys()) {
        target.removeAttribute?.(COMET_OFFSCREEN_ATTR);
      }
      counts.clear();
    },
    { target: doc },
  );

  const { observer, counts } = lease.value;
  const nextCount = (counts.get(hostEl) ?? 0) + 1;
  counts.set(hostEl, nextCount);
  if (nextCount === 1) {
    try {
      observer.observe(hostEl);
    } catch {
      counts.delete(hostEl);
      lease.release();
      return () => {};
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (counts.get(hostEl) ?? 1) - 1;
    if (remaining <= 0) {
      counts.delete(hostEl);
      try {
        observer.unobserve?.(hostEl);
      } catch {
        // Ignore unobserve errors on detached/mock nodes.
      }
      hostEl.removeAttribute?.(COMET_OFFSCREEN_ATTR);
    } else {
      counts.set(hostEl, remaining);
    }
    lease.release();
  };
}

export function attachWebOverlay(host: HTMLElement | WebDomElementLike, node: Element | WebDomElementLike): () => void {
  const hostEl = host as WebDomElementLike;
  const nodeEl = node as WebDomElementLike;
  const lease = acquireLease(
    "overlay:host-position",
    () => {
      const style = hostEl.style;
      const original = style?.position ?? "";
      const priority = style?.getPropertyPriority?.("position") ?? "";
      const computed = getComputedWebStyle(hostEl)?.position;
      const shouldChange = original === "static" || (!original && (!computed || computed === "static"));
      if (shouldChange && style) {
        style.position = "relative";
      }
      return { style, original, priority, shouldChange };
    },
    ({ style, original, priority, shouldChange }) => {
      if (shouldChange && style && style.position === "relative") {
        style.setProperty?.("position", original, priority);
      }
    },
    { target: hostEl },
  );
  hostEl.appendChild?.(nodeEl);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (nodeEl.parentElement === hostEl) {
      nodeEl.remove?.();
    }
    lease.release();
  };
}

export function registerWebComet(
  host: HTMLElement | WebDomElementLike,
  node: Element | WebDomElementLike,
  docInput?: Document | WebDomDocumentLike | null,
  scope?: unknown,
): () => void {
  const detach = attachWebOverlay(host, node);
  const targetDoc = docInput ?? (host as WebDomElementLike).ownerDocument ?? null;
  const releasePause = acquireWebCometVisibilityPause(targetDoc, scope);
  const releaseViewport = acquireWebCometViewportPause(host, targetDoc, scope);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseViewport();
    detach();
    releasePause();
  };
}

export interface CometLayerSpecLike {
  readonly ratio: number;
  readonly opacity: number;
  readonly width: number;
  readonly lightColor: string;
  readonly darkColor: string;
  readonly head: boolean;
}

export interface CometSvgOptions {
  readonly rx: number;
  readonly lenPct: number;
  readonly durSec: number;
  readonly dark: boolean;
  readonly subtle?: boolean;
  readonly insetPx?: number;
}

function centerlineRadius(rx: number, insetPx: number): number {
  return Math.max(0, rx - Math.abs(insetPx));
}

export function createCometSvgNode(
  doc: any,
  options: CometSvgOptions,
  primaryLayers: readonly CometLayerSpecLike[],
  echoLayers: readonly CometLayerSpecLike[],
) {
  const svgNs = "http://www.w3.org/2000/svg";
  const effectiveDur = options.subtle ? +(options.durSec * 1.45).toFixed(2) : options.durSec;
  const opacityScale = options.subtle ? 0.62 : 1;
  const inset = options.insetPx ?? -0.75;
  const radius = String(centerlineRadius(options.rx, inset));
  const span = inset === 0 ? "100%" : `calc(100% ${inset < 0 ? "+" : "-"} ${2 * Math.abs(inset)}px)`;
  const primaryLen = Math.max(30, Math.min(40, Math.round(options.lenPct * 0.7)));
  const echoLen = Math.max(22, Math.round(primaryLen * 0.72));

  const svg = doc.createElementNS(svgNs, "svg");
  svg.setAttribute(COMET_SVG_ATTR, options.subtle ? "subtle" : "1");
  svg.setAttribute("aria-hidden", "true");
  svg.style.position = "absolute";
  svg.style.inset = `${inset}px`;
  svg.style.width = span;
  svg.style.height = span;
  svg.style.pointerEvents = "none";
  svg.style.overflow = "visible";
  svg.style.setProperty("--pc-dur", `${effectiveDur}s`);

  const track = doc.createElementNS(svgNs, "rect");
  track.setAttribute("x", "0");
  track.setAttribute("y", "0");
  track.setAttribute("width", "100%");
  track.setAttribute("height", "100%");
  track.setAttribute("rx", radius);
  track.setAttribute("ry", radius);
  track.setAttribute("fill", "none");
  track.setAttribute("stroke", options.dark ? "rgba(125, 211, 252, 0.11)" : "rgba(99, 102, 241, 0.10)");
  track.setAttribute("stroke-width", "0.85");
  svg.appendChild(track);

  const appendSilkArc = (
    layers: readonly CometLayerSpecLike[],
    arcLen: number,
    phaseOffsetPct: number,
    arcOpacityMul: number,
  ) => {
    for (const layer of layers) {
      const segLen = +(arcLen * layer.ratio).toFixed(2);
      const gap = +(100 - segLen).toFixed(2);
      const leadShift = arcLen - segLen + phaseOffsetPct;
      const delaySec = -((leadShift / 100) * effectiveDur);

      const rect = doc.createElementNS(svgNs, "rect");
      rect.setAttribute("class", "pc-comet-seg");
      rect.setAttribute("fill", "none");
      rect.setAttribute("stroke-linecap", "round");
      rect.setAttribute("x", "0");
      rect.setAttribute("y", "0");
      rect.setAttribute("width", "100%");
      rect.setAttribute("height", "100%");
      rect.setAttribute("rx", radius);
      rect.setAttribute("ry", radius);
      rect.setAttribute("pathLength", "100");
      rect.setAttribute("stroke", options.dark ? layer.darkColor : layer.lightColor);
      rect.setAttribute(
        "stroke-opacity",
        String(+(layer.opacity * arcOpacityMul * opacityScale).toFixed(3)),
      );
      rect.setAttribute("stroke-width", String(layer.width));
      rect.setAttribute("stroke-dasharray", `${segLen} ${gap}`);
      rect.style.animationDelay = `${delaySec.toFixed(5)}s`;
      svg.appendChild(rect);
    }
  };

  appendSilkArc(primaryLayers, primaryLen, 0, 1);
  appendSilkArc(echoLayers, echoLen, 50 + primaryLen - echoLen, 0.72);
  return svg;
}

export function mountWebCometOverlay(options: {
  readonly anchorId: string;
  readonly effectMode: string;
  readonly dark: boolean;
  readonly rx: number;
  readonly lenPct: number;
  readonly durSec: number;
  readonly insetPx: number;
  readonly ensureStyles: (doc: Document) => boolean;
  readonly buildSvg: (doc: any, opts: CometSvgOptions) => any;
  readonly scope?: unknown;
}): () => void {
  const doc = getWebDocument(undefined, options.scope);
  const host = doc?.getElementById?.(options.anchorId)?.parentElement;
  if (!doc || !host || !options.ensureStyles(doc as unknown as Document)) return () => {};
  let overlay: WebDomElementLike;
  if (options.effectMode === "breathe") {
    const ring = doc.createElement!("div");
    ring.setAttribute?.("aria-hidden", "true");
    ring.setAttribute?.("data-pc-breathe", options.dark ? "dark" : "light");
    Object.assign(ring.style ?? {}, {
      position: "absolute",
      inset: `${options.insetPx}px`,
      pointerEvents: "none",
      borderRadius: `${options.rx}px`,
      border: `1.5px solid ${options.dark ? "#60a5fa" : "#2563eb"}`,
    });
    overlay = ring;
  } else {
    overlay = options.buildSvg(doc, {
      rx: options.rx,
      lenPct: options.lenPct,
      durSec: options.durSec,
      dark: options.dark,
      subtle: options.effectMode === "subtle",
      insetPx: options.insetPx,
    });
  }
  return registerWebComet(host, overlay, doc, options.scope);
}

export interface StatusPillPaletteLike {
  readonly bg: string;
  readonly hoverBg: string;
  readonly border: string;
  readonly hoverBorder: string;
  readonly fg: string;
  readonly hoverFg: string;
}

export function mountStatusComposerPillChrome(options: {
  readonly wrapperId: string;
  readonly status: string;
  readonly effectMode: string;
  readonly dark: boolean;
  readonly palette: StatusPillPaletteLike;
  readonly lenPct: number;
  readonly durSec: number;
  readonly ensurePillStyles: (doc: Document) => boolean;
  readonly ensureCometStyles: (doc: Document) => boolean;
  readonly buildCometSvg: (doc: any, opts: CometSvgOptions) => any;
  readonly scope?: unknown;
}): () => void {
  const doc = getWebDocument(undefined, options.scope);
  if (!doc) return () => {};
  options.ensurePillStyles(doc as unknown as Document);

  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const token = Symbol();
  let cleanup: (() => void) | undefined;

  function sync(): boolean {
    const wrapper = doc?.getElementById?.(options.wrapperId);
    if (!wrapper) return false;
    const pillEl = wrapper.querySelector?.(HOST_SELECTORS.pluginComposerPillButton) as
      | (WebDomElementLike & { [STATUS_PILL_OWNER_KEY]?: symbol })
      | null;
    if (!pillEl) return false;

    pillEl[STATUS_PILL_OWNER_KEY] = token;
    pillEl.setAttribute?.(PILL_STATUS_ATTR, options.status);
    pillEl.setAttribute?.(PILL_EFFECT_ATTR, options.effectMode);
    pillEl.setAttribute?.(PILL_THEME_ATTR, options.dark ? "dark" : "light");
    pillEl.style?.setProperty?.("--pc-pill-bg", options.palette.bg);
    pillEl.style?.setProperty?.("--pc-pill-hover-bg", options.palette.hoverBg);
    pillEl.style?.setProperty?.("--pc-pill-border", options.palette.border);
    pillEl.style?.setProperty?.("--pc-pill-hover-border", options.palette.hoverBorder);
    pillEl.style?.setProperty?.("--pc-pill-fg", options.palette.fg);
    pillEl.style?.setProperty?.("--pc-pill-hover-fg", options.palette.hoverFg);

    const running = options.status === "running" && options.ensureCometStyles(doc as unknown as Document);
    const releasePause = running ? acquireWebCometVisibilityPause(doc, options.scope) : undefined;
    const releaseViewport = running ? acquireWebCometViewportPause(pillEl, doc, options.scope) : undefined;
    const overlay: WebDomElementLike | null =
      running && options.effectMode !== "breathe"
        ? options.buildCometSvg(doc, {
            rx: 16,
            lenPct: options.lenPct,
            durSec: options.durSec,
            dark: options.dark,
            subtle: options.effectMode === "subtle",
            insetPx: 0,
          })
        : null;
    if (overlay) pillEl.appendChild?.(overlay);

    cleanup = () => {
      releaseViewport?.();
      releasePause?.();
      if (overlay?.parentElement === pillEl) overlay.remove?.();
      if (pillEl[STATUS_PILL_OWNER_KEY] !== token) return;
      delete pillEl[STATUS_PILL_OWNER_KEY];
      for (const attr of [PILL_STATUS_ATTR, PILL_EFFECT_ATTR, PILL_THEME_ATTR]) {
        pillEl.removeAttribute?.(attr);
      }
      for (const name of ["bg", "hover-bg", "border", "hover-border", "fg", "hover-fg"]) {
        pillEl.style?.removeProperty?.(`--pc-pill-${name}`);
      }
    };
    return true;
  }

  if (!sync()) {
    retryTimer = setTimeout(() => {
      sync();
    }, 16);
  }

  return () => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    cleanup?.();
  };
}

const HARMONY_CSS = `
${HOST_SELECTORS.subagentHeader},
${HOST_SELECTORS.parentAgentPill} {
  gap: 6px !important;
  column-gap: 6px !important;
  row-gap: 6px !important;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}

${HOST_SELECTORS.subagentSegAll} {
  gap: 4px !important;
  column-gap: 4px !important;
}

[${SUBAGENT_ICON_ATTR}="true"] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  pointer-events: none;
}

[${PARENT_IDLE_DOT_ATTR}="true"],
${HOST_SELECTORS.subagentHeader} > [${SUBAGENT_ICON_ATTR}="true"] ~ [${SUBAGENT_ICON_ATTR}="true"],
[${SUBAGENT_NATIVE_MARK_ATTR}="true"] {
  display: none !important;
}

html[${HIDE_NATIVE_SUBAGENT_ROOT_ATTR}] ${HOST_SELECTORS.subagentHeader} {
  display: none !important;
}

${HOST_SELECTORS.subagentHeader}[${PILL_TONE_ATTR}="active"],
${HOST_SELECTORS.parentAgentPill}[${PILL_TONE_ATTR}="active"] {
  border-width: 1.5px !important;
  padding-left: 10px !important;
  padding-right: 11px !important;
  color: var(${PILL_ACCENT_VAR}) !important;
  background-color: var(${PILL_BG_VAR}, #edf3fe) !important;
  border-color: var(${PILL_BORDER_VAR}, #c5d9fc) !important;
  box-shadow: var(${PILL_SHADOW_VAR}, 0 1px 4px rgba(15, 23, 42, 0.08)) !important;
}

${HOST_SELECTORS.subagentHeader}[${PILL_TONE_ATTR}="active"] *,
${HOST_SELECTORS.parentAgentPill}[${PILL_TONE_ATTR}="active"] * {
  color: var(${PILL_ACCENT_VAR}) !important;
}

${HOST_SELECTORS.subagentHeader}[${PILL_TONE_ATTR}="active"]:hover,
${HOST_SELECTORS.parentAgentPill}[${PILL_TONE_ATTR}="active"]:hover {
  background-color: var(${PILL_HOVER_BG_VAR}, #e2ecfd) !important;
  border-color: var(${PILL_HOVER_BORDER_VAR}, #a5c3fa) !important;
}

${HOST_SELECTORS.subagentHeader}[${PILL_TONE_ATTR}="active"]:hover,
${HOST_SELECTORS.parentAgentPill}[${PILL_TONE_ATTR}="active"]:hover,
${HOST_SELECTORS.subagentHeader}[${PILL_TONE_ATTR}="active"]:hover *,
${HOST_SELECTORS.parentAgentPill}[${PILL_TONE_ATTR}="active"]:hover * {
  color: var(${PILL_HOVER_ACCENT_VAR}) !important;
}
`;

const VISUAL_MODAL_CSS = `
${HOST_SELECTORS.modalDialog}:has(${HOST_SELECTORS.visualModalBody}, ${HOST_SELECTORS.visualModalFrame}) {
  width: 100% !important;
  max-width: min(1600px, 100%) !important;
  height: 100% !important;
  max-height: 100% !important;
  min-height: 0 !important;
}
`;

function isUsableColor(value: string | undefined | null): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return !isTransparentCssColor(trimmed);
}

export function isNeutralGrayColor(color: string | null | undefined): boolean {
  if (!isUsableColor(color)) return true;
  const parsed = parseCssColorTuple(color);
  if (!parsed) return false;
  const [red, green, blue, alpha] = parsed;
  if (!Number.isFinite(alpha) || alpha <= 0.01) return true;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const delta = max - min;
  if (delta <= 20) return true;
  const denom = 255 - Math.abs(max + min - 255);
  const saturation = denom > 0 ? delta / denom : 0;
  return delta <= 45 && saturation <= 0.25;
}

function toHexByte(num: number): string {
  return Math.max(0, Math.min(255, Math.round(num)))
    .toString(16)
    .padStart(2, "0");
}

function mixOpaqueHex(
  surface: readonly [number, number, number],
  accent: readonly [number, number, number],
  ratio: number,
): string {
  const inv = 1 - ratio;
  const red = surface[0] * inv + accent[0] * ratio;
  const green = surface[1] * inv + accent[1] * ratio;
  const blue = surface[2] * inv + accent[2] * ratio;
  return `#${toHexByte(red)}${toHexByte(green)}${toHexByte(blue)}`;
}

function colorLuminance(hex: string): number {
  const parsed = parseCssColorTuple(hex) ?? [0, 0, 0, 1];
  const [red, green, blue] = parsed.slice(0, 3).map((channel) => {
    const norm = channel / 255;
    return norm <= 0.04045 ? norm / 12.92 : ((norm + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function readableAccent(accent: readonly [number, number, number], bg: string): string {
  const base = colorLuminance(bg) + 0.05;
  const target: readonly [number, number, number] = base >= 0.225 ? [0, 0, 0] : [255, 255, 255];
  for (let step = 0; step < 20; step += 1) {
    const candidate = mixOpaqueHex(accent, target, step / 20);
    const ratio = (colorLuminance(candidate) + 0.05) / base;
    if (Math.max(ratio, 1 / ratio) >= 4.5) return candidate;
  }
  return mixOpaqueHex(target, target, 0);
}

export interface OpaqueActivePillTokens {
  readonly bg: string;
  readonly hoverBg: string;
  readonly border: string;
  readonly hoverBorder: string;
  readonly shadow: string;
}

export function buildOpaqueActivePillTokens(
  accentColor: string,
  surfaceColor?: string | null,
  fallback?: string | null | SurfaceFallbackOptions,
): OpaqueActivePillTokens & { readonly fg: string; readonly hoverFg: string } {
  const surface = resolveSafeSurfaceRgb(surfaceColor, fallback);
  const parsedAccent = parseCssColorTuple(accentColor) ?? [37, 99, 235, 1];
  const accent: readonly [number, number, number] = [
    parsedAccent[0],
    parsedAccent[1],
    parsedAccent[2],
  ];
  const luma = (0.299 * surface[0] + 0.587 * surface[1] + 0.114 * surface[2]) / 255;
  const dark = luma < 0.45;
  const bg = mixOpaqueHex(surface, accent, dark ? 0.16 : 0.09);
  const hoverBg = mixOpaqueHex(surface, accent, dark ? 0.23 : 0.14);
  return {
    bg,
    hoverBg,
    fg: readableAccent(accent, bg),
    hoverFg: readableAccent(accent, hoverBg),
    border: mixOpaqueHex(surface, accent, dark ? 0.34 : 0.28),
    hoverBorder: mixOpaqueHex(surface, accent, dark ? 0.46 : 0.4),
    shadow: dark ? "0 2px 8px rgba(0, 0, 0, 0.36)" : "0 1px 4px rgba(15, 23, 42, 0.08)",
  };
}

function sampleMarkAccentColor(markRoot: WebDomElementLike | null | undefined, scope?: unknown): string | null {
  if (!markRoot) return null;
  const candidates: WebDomElementLike[] = [markRoot];
  if (typeof markRoot.querySelectorAll === "function") {
    for (const child of markRoot.querySelectorAll("circle, path, svg, div, span")) {
      candidates.push(child);
    }
  }
  for (const node of candidates) {
    const style = getComputedWebStyle(node, scope);
    if (!style) continue;
    const props = ["backgroundColor", "stroke", "fill"];
    if (Number.parseFloat(style.borderTopWidth) > 0) props.push("borderTopColor");
    for (const prop of props) {
      const value = style[prop];
      if (isUsableColor(value) && !isNeutralGrayColor(value)) return value;
    }
  }
  return null;
}

function inferStatusAccentFromText(text: string): string | null {
  if (/审批|等待输入|permission|approval|needs input/i.test(text)) return "#d97706";
  if (/出错|失败|error|failed/i.test(text)) return "#dc2626";
  if (/运行中|running|working/i.test(text)) return "#2563eb";
  if (/新回复|完成|attention|ready|new repl(?:y|ies)/i.test(text)) return "#16a34a";
  return null;
}

const DARK_THEME_TOKEN_RE = /(?:^|[\s_-])dark(?:$|[\s_-])/;
const LIGHT_THEME_TOKEN_RE = /(?:^|[\s_-])light(?:$|[\s_-])/;

function detectDarkThemeFromAttrOrClass(element: WebDomElementLike | null | undefined): boolean | null {
  if (!element) return null;
  const dataTheme = (element.getAttribute?.("data-theme") ?? "").trim().toLowerCase();
  if (dataTheme) {
    if (DARK_THEME_TOKEN_RE.test(dataTheme)) return true;
    if (LIGHT_THEME_TOKEN_RE.test(dataTheme)) return false;
  }
  const className = (element.getAttribute?.("class") ?? "").trim().toLowerCase();
  if (className) {
    const tokens = className.split(/\s+/);
    if (tokens.includes("dark") || tokens.includes("theme-dark")) return true;
    if (tokens.includes("light") || tokens.includes("theme-light")) return false;
  }
  return null;
}

function isDarkDocumentTheme(
  element: WebDomElementLike,
  doc: WebDomDocumentLike,
  scope?: unknown,
): boolean {
  let current: WebDomElementLike | null | undefined = element;
  let hops = 0;
  while (current && hops < 16) {
    const detected = detectDarkThemeFromAttrOrClass(current);
    if (detected !== null) return detected;
    current = current.parentElement;
    hops += 1;
  }
  for (const root of [doc.body, doc.documentElement]) {
    const detected = detectDarkThemeFromAttrOrClass(root);
    if (detected !== null) return detected;
  }
  for (const node of [doc.documentElement, doc.body, element]) {
    if (!node) continue;
    const style = getComputedWebStyle(node, scope);
    if (!style) continue;
    const scheme = (style.colorScheme ?? style["color-scheme"] ?? "").trim().toLowerCase();
    if (!scheme) continue;
    const hasDark = /\bdark\b/.test(scheme);
    const hasLight = /\blight\b/.test(scheme);
    if (hasDark && !hasLight) return true;
    if (hasLight && !hasDark) return false;
  }
  for (const node of [doc.body, doc.documentElement]) {
    if (!node) continue;
    const style = getComputedWebStyle(node, scope);
    if (!style) continue;
    const fg = parseCssColorTuple(style.color);
    if (fg && fg[3] >= 0.5) {
      const fgLuma = (0.299 * fg[0] + 0.587 * fg[1] + 0.114 * fg[2]) / 255;
      if (fgLuma >= 0.55) return true;
      if (fgLuma <= 0.45) return false;
    }
  }
  const win = doc.defaultView ?? getWebWindow(scope, doc);
  if (typeof win?.matchMedia === "function") {
    try {
      if (win.matchMedia("(prefers-color-scheme: dark)")?.matches) return true;
    } catch {
      // Ignore matchMedia errors in partial mock environments.
    }
  }
  return false;
}

function readComputedCssVar(
  style: Record<string, string> | null,
  name: string,
): string | undefined {
  if (!style) return undefined;
  const withGetter = style as unknown as { getPropertyValue?: (prop: string) => string };
  if (typeof withGetter.getPropertyValue === "function") {
    const val = withGetter.getPropertyValue(name);
    if (val) return val;
  }
  return style[name];
}

function resolveOpaqueSurfaceColor(
  element: WebDomElementLike,
  doc: WebDomDocumentLike,
  scope?: unknown,
): string | null {
  let current = element.parentElement ?? null;
  let hops = 0;
  while (current && hops < 16) {
    const bg = getComputedWebStyle(current, scope)?.backgroundColor;
    const parsed = parseCssColorTuple(bg);
    if (typeof bg === "string" && parsed && parsed[3] >= 0.95) return bg;
    current = current.parentElement ?? null;
    hops += 1;
  }
  for (const fallback of [doc.body, doc.documentElement]) {
    if (!fallback) continue;
    const style = getComputedWebStyle(fallback, scope);
    const bg = style?.backgroundColor;
    const parsed = parseCssColorTuple(bg);
    if (typeof bg === "string" && parsed && parsed[3] >= 0.95) return bg;
    for (const cssVar of ["--colors-surface0", "--colors-surface1", "--colors-background"]) {
      const rawVar = readComputedCssVar(style, cssVar);
      const parsedVar = parseCssColorTuple(rawVar);
      if (typeof rawVar === "string" && parsedVar && parsedVar[3] >= 0.95) return rawVar;
    }
  }
  return null;
}

function setStylePropIfChanged(element: WebDomElementLike, prop: string, value: string): void {
  if (element.style?.getPropertyValue?.(prop) !== value) {
    element.style?.setProperty?.(prop, value);
  }
}

function applyActivePillTone(
  element: WebDomElementLike,
  accent: string,
  doc: WebDomDocumentLike,
  scope?: unknown,
): void {
  if (element.getAttribute?.(PILL_TONE_ATTR) !== "active") {
    element.setAttribute?.(PILL_TONE_ATTR, "active");
  }
  const surface = resolveOpaqueSurfaceColor(element, doc, scope);
  const dark = isDarkDocumentTheme(element, doc, scope);
  const tokens = buildOpaqueActivePillTokens(accent, surface, { dark });
  setStylePropIfChanged(element, PILL_ACCENT_VAR, tokens.fg);
  setStylePropIfChanged(element, PILL_HOVER_ACCENT_VAR, tokens.hoverFg);
  setStylePropIfChanged(element, PILL_BG_VAR, tokens.bg);
  setStylePropIfChanged(element, PILL_HOVER_BG_VAR, tokens.hoverBg);
  setStylePropIfChanged(element, PILL_BORDER_VAR, tokens.border);
  setStylePropIfChanged(element, PILL_HOVER_BORDER_VAR, tokens.hoverBorder);
  setStylePropIfChanged(element, PILL_SHADOW_VAR, tokens.shadow);
}

function clearActivePillTone(element: WebDomElementLike): void {
  if (!element.hasAttribute?.(PILL_TONE_ATTR)) return;
  element.removeAttribute?.(PILL_TONE_ATTR);
  element.style?.removeProperty?.(PILL_HOVER_ACCENT_VAR);
  element.style?.removeProperty?.(PILL_ACCENT_VAR);
  element.style?.removeProperty?.(PILL_BG_VAR);
  element.style?.removeProperty?.(PILL_HOVER_BG_VAR);
  element.style?.removeProperty?.(PILL_BORDER_VAR);
  element.style?.removeProperty?.(PILL_HOVER_BORDER_VAR);
  element.style?.removeProperty?.(PILL_SHADOW_VAR);
}

export function acquireHideNativeSubagentPill(
  docInput?: Document | WebDomDocumentLike | null,
  scope?: unknown,
): () => void {
  const doc = getWebDocument(docInput, scope);
  const root = doc?.documentElement;
  if (!doc || !root || typeof root.setAttribute !== "function") return () => {};
  const lease = acquireLease(
    "pill-harmony:hide-native-subagent",
    () => {
      const token = `h_${Date.now()}_${Math.random()}`;
      root.setAttribute!(HIDE_NATIVE_SUBAGENT_ROOT_ATTR, token);
      return token;
    },
    (token) => {
      if (root.getAttribute?.(HIDE_NATIVE_SUBAGENT_ROOT_ATTR) === token) {
        root.removeAttribute?.(HIDE_NATIVE_SUBAGENT_ROOT_ATTR);
      }
    },
    { target: doc },
  );
  return () => lease.release();
}

export function installPillHarmonyOnWeb(
  docInput?: Document | WebDomDocumentLike | null,
  scope?: unknown,
): () => void {
  const doc = getWebDocument(docInput, scope);
  if (!doc?.body || typeof doc.querySelectorAll !== "function") return () => {};

  const lease = acquireLease(
    "pill-harmony:observer",
    () => mountPillHarmonyInstance(doc, scope),
    (dispose) => dispose(),
    { target: doc },
  );
  return () => lease.release();
}

export function installVisualModalSizingOnWeb(
  docInput?: Document | WebDomDocumentLike | null,
  scope?: unknown,
): () => void {
  const doc = getWebDocument(docInput, scope);
  if (!doc) return () => {};
  return acquireStyleSheet(doc, VISUAL_MODAL_STYLE_ID, VISUAL_MODAL_CSS, {
    allowFallbackContainer: true,
  });
}

function mountPillHarmonyInstance(doc: WebDomDocumentLike, scope?: unknown): () => void {
  const icons = new WeakSet<object>();
  const marks = new WeakSet<object>();
  const toned = new WeakSet<object>();
  let disposed = false;
  let syncing = false;

  const releaseStyle = acquireStyleSheet(doc, PILL_HARMONY_STYLE_ID, HARMONY_CSS, {
    allowFallbackContainer: true,
  });
  const subagentSvgHtml = inlineSvgMarkup(companionIcons.subagent, 14);

  function setTone(element: WebDomElementLike, accent: string | null): void {
    if (accent) {
      if (!toned.has(element) && element.hasAttribute?.(PILL_TONE_ATTR)) return;
      toned.add(element);
      applyActivePillTone(element, accent, doc, scope);
    } else if (toned.delete(element)) {
      clearActivePillTone(element);
    }
  }

  function syncHeaders(): void {
    if (disposed || syncing) return;
    syncing = true;
    try {
      pauseDomObserverDuring(doc, () => {
        const nativeSubagentHidden = Boolean(
          doc.documentElement?.hasAttribute?.(HIDE_NATIVE_SUBAGENT_ROOT_ATTR),
        );
        for (const header of probeNativeSubagentHeader(doc, scope)) {
          if (!header || typeof header.querySelector !== "function") continue;
          const existing = header.children
            ? Array.from(header.children).filter((node) => node.getAttribute?.(SUBAGENT_ICON_ATTR) === "true")
            : [];
          let iconEl = existing.find((node) => icons.has(node)) ?? existing[0];
          for (const node of existing) {
            if (node !== iconEl) node.remove?.();
          }
          if (iconEl) icons.add(iconEl);
          if (nativeSubagentHidden) continue;

          const seg0 = header.querySelector(HOST_SELECTORS.subagentSeg0);
          const hasNativeMark = Boolean(seg0?.children && (seg0.children.length ?? 0) > 1);
          const nativeDot = hasNativeMark && seg0 ? seg0.firstElementChild ?? null : null;

          if (!iconEl && typeof doc.createElement === "function") {
            iconEl = doc.createElement("span");
            icons.add(iconEl);
            iconEl.setAttribute?.(SUBAGENT_ICON_ATTR, "true");
            iconEl.setAttribute?.("aria-hidden", "true");
            iconEl.innerHTML = subagentSvgHtml;
            if (header.firstChild && typeof header.insertBefore === "function") {
              header.insertBefore(iconEl, header.firstChild);
            } else {
              header.appendChild?.(iconEl);
            }
          }

          if (iconEl?.style && iconEl.style.display !== "inline-flex") {
            iconEl.style.display = "inline-flex";
          }
          if (nativeDot && nativeDot.getAttribute?.(SUBAGENT_NATIVE_MARK_ATTR) !== "true") {
            marks.add(nativeDot);
            nativeDot.setAttribute?.(SUBAGENT_NATIVE_MARK_ATTR, "true");
          }

          const headerText = typeof header.textContent === "string" ? header.textContent : "";
          const markAccent =
            (hasNativeMark && nativeDot ? sampleMarkAccentColor(nativeDot, scope) : null) ??
            inferStatusAccentFromText(headerText);
          setTone(header, markAccent);
          if (!markAccent && seg0 && iconEl?.style) {
            const computedColor = getComputedWebStyle(seg0.lastElementChild ?? seg0, scope)?.color;
            if (computedColor && iconEl.style.color !== computedColor) {
              iconEl.style.color = computedColor;
            }
          }
        }

        const parentPills = doc.querySelectorAll?.(HOST_SELECTORS.parentAgentPill) ?? [];
        for (const pill of parentPills) {
          if (!pill?.children) continue;
          const children = Array.from(pill.children);
          const markNode =
            children.length >= 3 &&
            children[1] &&
            children[1].getAttribute?.("dir") !== "auto" &&
            !(typeof children[1].textContent === "string" && children[1].textContent.trim().length > 0)
              ? children[1]
              : null;

          if (!markNode) {
            setTone(pill, null);
            continue;
          }

          const hasNestedRing = Boolean(markNode.children && (markNode.children.length ?? 0) > 0);
          if (hasNestedRing) {
            if (marks.delete(markNode) && markNode.hasAttribute?.(PARENT_IDLE_DOT_ATTR)) {
              markNode.removeAttribute?.(PARENT_IDLE_DOT_ATTR);
            }
            const ringAccent = sampleMarkAccentColor(markNode, scope);
            setTone(pill, ringAccent && !isNeutralGrayColor(ringAccent) ? ringAccent : null);
            continue;
          }

          const computedBg = getComputedWebStyle(markNode, scope)?.backgroundColor;
          if (isNeutralGrayColor(computedBg)) {
            if (markNode.getAttribute?.(PARENT_IDLE_DOT_ATTR) !== "true") {
              marks.add(markNode);
              markNode.setAttribute?.(PARENT_IDLE_DOT_ATTR, "true");
            }
            setTone(pill, null);
          } else if (computedBg) {
            if (marks.delete(markNode) && markNode.hasAttribute?.(PARENT_IDLE_DOT_ATTR)) {
              markNode.removeAttribute?.(PARENT_IDLE_DOT_ATTR);
            }
            setTone(pill, computedBg);
          }
        }
      }, { scope });
    } finally {
      syncing = false;
    }
  }

  const combinedSelector = `${HOST_SELECTORS.subagentHeader}, ${HOST_SELECTORS.parentAgentPill}`;
  const affectsPills = (record: MutationRecord): boolean => {
    if (isIgnorableChatStreamingMutation(record)) return false;
    const target = nearestWebElement(record.target);
    if (!target) return false;
    if (target.closest?.(combinedSelector)) return true;
    if (record.type === "attributes") {
      if (target === doc.documentElement || target === doc.body) return true;
      if (record.attributeName === "data-theme" || record.attributeName === "data-testid") {
        return Boolean(target.querySelector?.(combinedSelector));
      }
      return false;
    }
    if (record.type === "childList") {
      const matchesPillList = (nodes: Iterable<Node> | ArrayLike<Node> | null | undefined) =>
        Array.from(nodes ?? []).some((node) => {
          return (
            isWebElement(node) &&
            Boolean(node.matches?.(combinedSelector) || node.querySelector?.(combinedSelector))
          );
        });
      return matchesPillList(record.addedNodes) || matchesPillList(record.removedNodes);
    }
    return false;
  };

  const unsubscribeObserver = subscribeDomMutations(
    doc,
    {
      filter: affectsPills,
      onMutation: () => syncHeaders(),
    },
    { scope },
  );

  syncHeaders();

  return () => {
    disposed = true;
    unsubscribeObserver();
    releaseStyle();
    for (const node of doc.querySelectorAll?.(`[${SUBAGENT_ICON_ATTR}="true"]`) ?? []) {
      if (icons.has(node) && node.parentElement?.matches?.(HOST_SELECTORS.subagentHeader)) {
        node.remove?.();
      }
    }
    for (const node of doc.querySelectorAll?.(`[${SUBAGENT_NATIVE_MARK_ATTR}="true"]`) ?? []) {
      if (marks.has(node)) node.removeAttribute?.(SUBAGENT_NATIVE_MARK_ATTR);
    }
    for (const node of doc.querySelectorAll?.(`[${PARENT_IDLE_DOT_ATTR}="true"]`) ?? []) {
      if (marks.has(node)) node.removeAttribute?.(PARENT_IDLE_DOT_ATTR);
    }
    for (const header of doc.querySelectorAll?.(`[${PILL_TONE_ATTR}]`) ?? []) {
      setTone(header, null);
    }
  };
}
