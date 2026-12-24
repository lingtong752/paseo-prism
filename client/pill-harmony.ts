import { companionIcons, inlineSvgMarkup } from "./icons.ts";

const STYLE_ID = "paseo-companion-pill-harmony";
const SUBAGENT_HEADER_SELECTOR = '[data-testid="subagents-track-header"]';
const SUBAGENT_SEG0_SELECTOR = '[data-testid="subagents-track-header-segment-0"]';
const SUBAGENT_SEG_ALL_SELECTOR = '[data-testid^="subagents-track-header-segment-"]';
const SUBAGENT_ICON_ATTR = "data-paseo-companion-subagent-icon";
const SUBAGENT_NATIVE_MARK_ATTR = "data-paseo-companion-hide-subagent-dot";
const HIDE_NATIVE_SUBAGENT_ROOT_ATTR = "data-paseo-hide-native-subagent";
const PARENT_PILL_SELECTOR = '[data-testid="composer-parent-agent-pill"]';
const PARENT_IDLE_DOT_ATTR = "data-paseo-companion-hide-idle-dot";
export const PILL_TONE_ATTR = "data-companion-pill-tone";
export const PILL_ACCENT_VAR = "--pc-pill-accent";
const PILL_HOVER_ACCENT_VAR = "--pc-pill-hover-accent";
const PILL_BG_VAR = "--pc-pill-bg";
const PILL_HOVER_BG_VAR = "--pc-pill-hover-bg";
const PILL_BORDER_VAR = "--pc-pill-border";
const PILL_HOVER_BORDER_VAR = "--pc-pill-hover-border";
const PILL_SHADOW_VAR = "--pc-pill-shadow";

const HARMONY_CSS = `
/* Harmonize Paseo's native Subagents & ParentAgent pills with the 1.35px linear icon & opaque soft status surface */
${SUBAGENT_HEADER_SELECTOR},
${PARENT_PILL_SELECTOR} {
  gap: 6px !important;
  column-gap: 6px !important;
  row-gap: 6px !important;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}

${SUBAGENT_SEG_ALL_SELECTOR} {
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
/* A hot swap can briefly leave two bundles attached to the same pill. */
${SUBAGENT_HEADER_SELECTOR} > [${SUBAGENT_ICON_ATTR}="true"] ~ [${SUBAGENT_ICON_ATTR}="true"],
[${SUBAGENT_NATIVE_MARK_ATTR}="true"] {
  display: none !important;
}

/* Hide ONLY the native subagents pill itself — never walk up to ancestor containers! */
html[${HIDE_NATIVE_SUBAGENT_ROOT_ATTR}] ${SUBAGENT_HEADER_SELECTOR} {
  display: none !important;
}

${SUBAGENT_HEADER_SELECTOR}[${PILL_TONE_ATTR}="active"],
${PARENT_PILL_SELECTOR}[${PILL_TONE_ATTR}="active"] {
  border-width: 1.5px !important;
  padding-left: 10px !important;
  padding-right: 11px !important;
  color: var(${PILL_ACCENT_VAR}) !important;
  background-color: var(${PILL_BG_VAR}, #edf3fe) !important;
  border-color: var(${PILL_BORDER_VAR}, #c5d9fc) !important;
  box-shadow: var(${PILL_SHADOW_VAR}, 0 1px 4px rgba(15, 23, 42, 0.08)) !important;
}

${SUBAGENT_HEADER_SELECTOR}[${PILL_TONE_ATTR}="active"] *,
${PARENT_PILL_SELECTOR}[${PILL_TONE_ATTR}="active"] * {
  color: var(${PILL_ACCENT_VAR}) !important;
}

${SUBAGENT_HEADER_SELECTOR}[${PILL_TONE_ATTR}="active"]:hover,
${PARENT_PILL_SELECTOR}[${PILL_TONE_ATTR}="active"]:hover {
  background-color: var(${PILL_HOVER_BG_VAR}, #e2ecfd) !important;
  border-color: var(${PILL_HOVER_BORDER_VAR}, #a5c3fa) !important;
}

${SUBAGENT_HEADER_SELECTOR}[${PILL_TONE_ATTR}="active"]:hover,
${PARENT_PILL_SELECTOR}[${PILL_TONE_ATTR}="active"]:hover,
${SUBAGENT_HEADER_SELECTOR}[${PILL_TONE_ATTR}="active"]:hover *,
${PARENT_PILL_SELECTOR}[${PILL_TONE_ATTR}="active"]:hover * {
  color: var(${PILL_HOVER_ACCENT_VAR}) !important;
}
`;

interface WebDocLike {
  head?: { appendChild(el: any): void };
  body?: any;
  documentElement?: any;
  getElementById(id: string): any;
  createElement(tag: string): any;
  querySelectorAll(selector: string): Iterable<any>;
}

function isUsableColor(value: string | undefined | null): value is string {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed === "none" || trimmed === "transparent") return false;
  if (/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(trimmed)) return false;
  return true;
}

function parseRgbTuple(color: string | null | undefined): [number, number, number, number] | null {
  if (!color) return null;
  const trimmed = color.trim().toLowerCase();
  const rgbMatch = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/,
  );
  if (rgbMatch) {
    return [
      Number(rgbMatch[1]),
      Number(rgbMatch[2]),
      Number(rgbMatch[3]),
      rgbMatch[4] === undefined ? 1 : Number(rgbMatch[4]),
    ];
  }
  const hexMatch = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hexMatch) {
    const raw = hexMatch[1];
    if (raw.length === 3) {
      return [
        Number.parseInt(raw[0] + raw[0], 16),
        Number.parseInt(raw[1] + raw[1], 16),
        Number.parseInt(raw[2] + raw[2], 16),
        1,
      ];
    }
    return [
      Number.parseInt(raw.slice(0, 2), 16),
      Number.parseInt(raw.slice(2, 4), 16),
      Number.parseInt(raw.slice(4, 6), 16),
      1,
    ];
  }
  return null;
}

/**
 * Returns true when a CSS color is transparent or an achromatic/low-saturation neutral gray
 * (such as Paseo's inactive `done` dot on ParentAgentPill), and false for vivid status hues
 * (running blue, attention green, needs_input amber, failed red).
 */
export function isNeutralGrayColor(color: string | null | undefined): boolean {
  if (!isUsableColor(color)) return true;
  const parsed = parseRgbTuple(color);
  if (!parsed) return false;
  const [r, g, b, a] = parsed;
  if (!Number.isFinite(a) || a <= 0.01) return true;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta <= 20) return true;
  const denom = 255 - Math.abs(max + min - 255);
  const saturation = denom > 0 ? delta / denom : 0;
  return delta <= 45 && saturation <= 0.25;
}

function sampleMarkAccentColor(
  markRoot: any,
  getComputedStyleFn?: (el: any) => Record<string, string> | null,
): string | null {
  if (!markRoot || !getComputedStyleFn) return null;
  const candidates: any[] = [markRoot];
  if (typeof markRoot.querySelectorAll === "function") {
    for (const child of markRoot.querySelectorAll("circle, path, svg, div, span")) {
      candidates.push(child);
    }
  }
  for (const node of candidates) {
    const style = getComputedStyleFn(node);
    if (!style) continue;
    // Inherited text and zero-width border colors may be our own previous tone.
    const props = ["backgroundColor", "stroke", "fill"];
    if (Number.parseFloat(style.borderTopWidth) > 0) props.push("borderTopColor");
    for (const prop of props) {
      const value = style[prop];
      if (isUsableColor(value) && !isNeutralGrayColor(value)) {
        return value;
      }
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

function toHexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");
}

function mixOpaqueHex(
  surface: [number, number, number],
  accent: [number, number, number],
  ratio: number,
): string {
  const inv = 1 - ratio;
  const r = surface[0] * inv + accent[0] * ratio;
  const g = surface[1] * inv + accent[1] * ratio;
  const b = surface[2] * inv + accent[2] * ratio;
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

function luminance(hex: string) {
  const [r, g, b] = parseRgbTuple(hex)!.slice(0, 3).map((n) => {
    const v = n / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function readableAccent(accent: [number, number, number], bg: string) {
  const base = luminance(bg) + 0.05;
  const target: [number, number, number] = base >= 0.225 ? [0, 0, 0] : [255, 255, 255];
  for (let step = 0; step < 20; step++) {
    const color = mixOpaqueHex(accent, target, step / 20);
    const ratio = (luminance(color) + 0.05) / base;
    if (Math.max(ratio, 1 / ratio) >= 4.5) return color;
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

/**
 * Computes 100% opaque pre-blended hex surfaces for floating native composer pills so
 * scrolling chat text underneath never bleeds through the pill background.
 */
export function buildOpaqueActivePillTokens(
  accentColor: string,
  surfaceColor?: string | null,
): OpaqueActivePillTokens & { readonly fg: string; readonly hoverFg: string } {
  const parsedSurface = parseRgbTuple(surfaceColor);
  const surface: [number, number, number] =
    parsedSurface && parsedSurface[3] >= 0.9
      ? [parsedSurface[0], parsedSurface[1], parsedSurface[2]]
      : [255, 255, 255];
  const parsedAccent = parseRgbTuple(accentColor) ?? [37, 99, 235, 1];
  const accent: [number, number, number] = [parsedAccent[0], parsedAccent[1], parsedAccent[2]];
  const luma = (0.299 * surface[0] + 0.587 * surface[1] + 0.114 * surface[2]) / 255;
  const dark = luma < 0.45;
  const bg = mixOpaqueHex(surface, accent, dark ? 0.16 : 0.09);
  const hoverBg = mixOpaqueHex(surface, accent, dark ? 0.23 : 0.14);
  return {
    bg, hoverBg,
    fg: readableAccent(accent, bg),
    hoverFg: readableAccent(accent, hoverBg),
    border: mixOpaqueHex(surface, accent, dark ? 0.34 : 0.28),
    hoverBorder: mixOpaqueHex(surface, accent, dark ? 0.46 : 0.4),
    shadow: dark ? "0 2px 8px rgba(0, 0, 0, 0.36)" : "0 1px 4px rgba(15, 23, 42, 0.08)",
  };
}

function resolveOpaqueSurfaceColor(
  el: any,
  doc: WebDocLike,
  getComputedStyleFn?: (target: any) => Record<string, string> | null,
): string | null {
  if (!getComputedStyleFn) return null;
  let cur = el?.parentElement ?? null;
  let hops = 0;
  while (cur && hops < 16) {
    const bg = getComputedStyleFn(cur)?.backgroundColor;
    const parsed = parseRgbTuple(bg);
    if (typeof bg === "string" && parsed && parsed[3] >= 0.95) {
      return bg;
    }
    cur = cur.parentElement ?? null;
    hops += 1;
  }
  for (const fallback of [doc.body, doc.documentElement]) {
    if (!fallback) continue;
    const bg = getComputedStyleFn(fallback)?.backgroundColor;
    const parsed = parseRgbTuple(bg);
    if (typeof bg === "string" && parsed && parsed[3] >= 0.95) {
      return bg;
    }
  }
  return null;
}

function setStylePropIfChanged(el: any, prop: string, value: string): void {
  if (el?.style?.getPropertyValue?.(prop) !== value) {
    el?.style?.setProperty?.(prop, value);
  }
}

function applyActivePillTone(
  el: any,
  accent: string,
  doc: WebDocLike,
  getComputedStyleFn?: (target: any) => Record<string, string> | null,
): void {
  if (el.getAttribute(PILL_TONE_ATTR) !== "active") {
    el.setAttribute(PILL_TONE_ATTR, "active");
  }
  const surface = resolveOpaqueSurfaceColor(el, doc, getComputedStyleFn);
  const tokens = buildOpaqueActivePillTokens(accent, surface);
  setStylePropIfChanged(el, PILL_ACCENT_VAR, tokens.fg);
  setStylePropIfChanged(el, PILL_HOVER_ACCENT_VAR, tokens.hoverFg);
  setStylePropIfChanged(el, PILL_BG_VAR, tokens.bg);
  setStylePropIfChanged(el, PILL_HOVER_BG_VAR, tokens.hoverBg);
  setStylePropIfChanged(el, PILL_BORDER_VAR, tokens.border);
  setStylePropIfChanged(el, PILL_HOVER_BORDER_VAR, tokens.hoverBorder);
  setStylePropIfChanged(el, PILL_SHADOW_VAR, tokens.shadow);
}

function clearActivePillTone(el: any): void {
  if (!el.hasAttribute?.(PILL_TONE_ATTR)) return;
  el.removeAttribute(PILL_TONE_ATTR);
  el.style?.removeProperty?.(PILL_HOVER_ACCENT_VAR);
  el.style?.removeProperty?.(PILL_ACCENT_VAR);
  el.style?.removeProperty?.(PILL_BG_VAR);
  el.style?.removeProperty?.(PILL_HOVER_BG_VAR);
  el.style?.removeProperty?.(PILL_BORDER_VAR);
  el.style?.removeProperty?.(PILL_HOVER_BORDER_VAR);
  el.style?.removeProperty?.(PILL_SHADOW_VAR);
}

const hideKey = Symbol.for("paseo.prism.hideNativeSubagent");
const harmonyKey = Symbol.for("paseo.prism.pillHarmony");
interface SharedOwner {
  count: number;
  dispose(): void;
}

// Keep leases on the document itself so either bundle can be released first.
function acquire(doc: WebDocLike, key: typeof hideKey | typeof harmonyKey, install: () => () => void) {
  const shared = doc as WebDocLike & Partial<Record<typeof key, SharedOwner>>;
  const owner = shared[key] ??= { count: 0, dispose: install() };
  owner.count++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--owner.count === 0 && shared[key] === owner) {
      delete shared[key];
      owner.dispose();
    }
  };
}

export function acquireHideNativeSubagentPillOnWeb(doc: WebDocLike = globalThis.document): () => void {
  const root = doc?.documentElement;
  if (!root?.setAttribute) return () => {};
  return acquire(doc, hideKey, () => {
    const token = `h_${Date.now()}_${Math.random()}`;
    root.setAttribute(HIDE_NATIVE_SUBAGENT_ROOT_ATTR, token);
    return () => {
      if (root.getAttribute?.(HIDE_NATIVE_SUBAGENT_ROOT_ATTR) === token) {
        root.removeAttribute?.(HIDE_NATIVE_SUBAGENT_ROOT_ATTR);
      }
    };
  });
}

export function installComposerPillHarmony(): () => void {
  const doc = globalThis.document;
  if (!doc?.body || !doc.querySelectorAll) return () => {};
  return acquire(doc, harmonyKey, () => installHarmonyObserver(doc));
}

function installHarmonyObserver(doc: WebDocLike) {
  const g = globalThis as unknown as {
    document?: WebDocLike;
    window?: {
      getComputedStyle?: (el: any) => Record<string, string> | null;
      requestAnimationFrame?: (cb: () => void) => number;
      cancelAnimationFrame?: (id: number) => void;
    };
    MutationObserver?: new (cb: (records: MutationRecord[]) => void) => {
      observe(target: any, opts: Record<string, boolean | string[]>): void;
      disconnect(): void;
    };
  };

  const computed = g.window?.getComputedStyle?.bind(g.window);
  const icons = new WeakSet<object>();
  const marks = new WeakSet<object>();
  const toned = new WeakSet<object>();

  function setTone(el: any, accent: string | null) {
    if (accent) {
      if (!toned.has(el) && el.hasAttribute?.(PILL_TONE_ATTR)) return;
      toned.add(el);
      applyActivePillTone(el, accent, doc, computed);
    } else if (toned.delete(el)) {
      clearActivePillTone(el);
    }
  }
  let disposed = false;

  const prevStyle = doc.getElementById(STYLE_ID);
  prevStyle?.remove?.();
  const styleEl = doc.createElement("style");
  styleEl.id = STYLE_ID;
  styleEl.textContent = HARMONY_CSS;
  (doc.head ?? doc.documentElement ?? doc.body).appendChild(styleEl);

  const subagentSvgHtml = inlineSvgMarkup(companionIcons.subagent, 14);
  let rafId: number | null = null;
  let syncing = false;

  function syncSubagentHeaders() {
    if (disposed || syncing || doc.getElementById(STYLE_ID) !== styleEl) return;
    syncing = true;
    observer?.disconnect();
    try {
      const nativeSubagentHidden = Boolean(
        doc.documentElement?.hasAttribute?.(HIDE_NATIVE_SUBAGENT_ROOT_ATTR),
      );
      for (const header of doc.querySelectorAll(SUBAGENT_HEADER_SELECTOR)) {
        if (!header || typeof header.querySelector !== "function") continue;
        // A remounted bundle has a fresh WeakSet. Adopt only our direct child
        // marker, never the host's segments, nested rings or another pill.
        const existing = Array.from(header.children as Iterable<any>).filter(node =>
          node.getAttribute?.(SUBAGENT_ICON_ATTR) === "true");
        let iconEl = existing.find(node => icons.has(node)) ?? existing[0];
        for (const node of existing) if (node !== iconEl) node.remove();
        if (iconEl) icons.add(iconEl);
        if (nativeSubagentHidden) continue;
        const seg0 = header.querySelector(SUBAGENT_SEG0_SELECTOR);
        const hasNativeMark = Boolean(seg0 && seg0.children && seg0.children.length > 1);
        const nativeDot = hasNativeMark && seg0 ? seg0.firstElementChild : null;

        if (!iconEl) {
          iconEl = doc.createElement("span");
          icons.add(iconEl);
          iconEl.setAttribute(SUBAGENT_ICON_ATTR, "true");
          iconEl.setAttribute("aria-hidden", "true");
          iconEl.innerHTML = subagentSvgHtml;
          if (header.firstChild) {
            header.insertBefore(iconEl, header.firstChild);
          } else {
            header.appendChild(iconEl);
          }
        }

        // Always show our unified 1.35px linear subagent icon & hide the chunky native dot ring.
        if (iconEl.style.display !== "inline-flex") {
          iconEl.style.display = "inline-flex";
        }
        if (nativeDot && nativeDot.getAttribute?.(SUBAGENT_NATIVE_MARK_ATTR) !== "true") {
          marks.add(nativeDot);
          nativeDot.setAttribute?.(SUBAGENT_NATIVE_MARK_ATTR, "true");
        }

        const headerText = typeof header.textContent === "string" ? header.textContent : "";
        const markAccent =
          (hasNativeMark && nativeDot
            ? sampleMarkAccentColor(nativeDot, computed)
            : null) ?? inferStatusAccentFromText(headerText);

        setTone(header, markAccent);
        if (!markAccent && seg0) {
          const computedColor = computed?.(seg0.lastElementChild ?? seg0)?.color;
          if (computedColor && iconEl.style.color !== computedColor) iconEl.style.color = computedColor;
        }
      }
      const parentPills = doc.querySelectorAll(PARENT_PILL_SELECTOR);
      for (const pill of parentPills) {
        if (!pill || !pill.children) continue;
        const children = Array.from(pill.children as Iterable<any>);
        // ParentAgentPill renders: [<ChevronLeft svg>, <ComposerTrackMark>?, <Text dir="auto">]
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

        const hasNestedRing = Boolean(markNode.children && markNode.children.length > 0);
        if (hasNestedRing) {
          if (marks.delete(markNode) && markNode.hasAttribute?.(PARENT_IDLE_DOT_ATTR)) {
            markNode.removeAttribute(PARENT_IDLE_DOT_ATTR);
          }
          const ringAccent = sampleMarkAccentColor(markNode, computed);
          if (ringAccent && !isNeutralGrayColor(ringAccent)) {
            setTone(pill, ringAccent);
          } else {
            setTone(pill, null);
          }
          continue;
        }

        const computedBg = computed?.(markNode)?.backgroundColor;
        if (isNeutralGrayColor(computedBg)) {
          if (markNode.getAttribute?.(PARENT_IDLE_DOT_ATTR) !== "true") {
            marks.add(markNode);
            markNode.setAttribute?.(PARENT_IDLE_DOT_ATTR, "true");
          }
          setTone(pill, null);
        } else if (computedBg) {
          if (marks.delete(markNode) && markNode.hasAttribute?.(PARENT_IDLE_DOT_ATTR)) {
            markNode.removeAttribute(PARENT_IDLE_DOT_ATTR);
          }
          setTone(pill, computedBg);
        }
      }
    } finally {
      syncing = false;
      if (!disposed && observer) {
        // Reconnect after our own style writes so they cannot trigger another frame.
        observer.observe(doc.body, {
          childList: true, subtree: true, characterData: true, attributes: true,
          attributeFilter: ["class", "style", "data-theme", "data-testid", "stroke", "fill", "dir"],
        });
        if (doc.documentElement) {
          observer.observe(doc.documentElement, {
            attributes: true,
            attributeFilter: ["class", "style", "data-theme", HIDE_NATIVE_SUBAGENT_ROOT_ATTR],
          });
        }
      }
    }
  }

  const selector = `${SUBAGENT_HEADER_SELECTOR}, ${PARENT_PILL_SELECTOR}`;
  function affectsPills(record: MutationRecord) {
    const target = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
    if (!target) return false;
    if (target.closest?.(selector)) return true;
    if (record.type === "attributes") {
      return target === doc.documentElement || target === doc.body || Boolean(target.querySelector?.(selector));
    }
    return record.type === "childList" && Array.from(record.addedNodes).some((node) =>
      node.nodeType === 1 && ((node as Element).matches(selector) || (node as Element).querySelector(selector)),
    );
  }

  function scheduleSync(records: MutationRecord[]) {
    if (disposed || syncing || rafId !== null || !records.some(affectsPills)) return;
    if (g.window?.requestAnimationFrame) {
      rafId = g.window.requestAnimationFrame(() => {
        rafId = null;
        syncSubagentHeaders();
      });
    } else {
      syncSubagentHeaders();
    }
  }

  const observer = g.MutationObserver ? new g.MutationObserver(scheduleSync) : null;
  syncSubagentHeaders();
  return () => {
    disposed = true;
    if (rafId !== null && g.window?.cancelAnimationFrame) {
      g.window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    observer?.disconnect();
    // Only clean up DOM & stylesheet if this instance is still the current owner,
    // so a hot-reload teardown (new mount -> old unmount) never deletes the new instance's DOM.
    const isCurrentOwner = doc.getElementById(STYLE_ID) === styleEl;
    if (isCurrentOwner) {
      styleEl.remove?.();
      for (const node of doc.querySelectorAll(`[${SUBAGENT_ICON_ATTR}="true"]`)) {
        if (icons.has(node) && node.parentElement?.matches?.(SUBAGENT_HEADER_SELECTOR)) node.remove();
      }
      for (const node of doc.querySelectorAll(`[${SUBAGENT_NATIVE_MARK_ATTR}="true"]`)) {
        if (marks.has(node)) node.removeAttribute(SUBAGENT_NATIVE_MARK_ATTR);
      }
      for (const node of doc.querySelectorAll(`[${PARENT_IDLE_DOT_ATTR}="true"]`)) {
        if (marks.has(node)) node.removeAttribute(PARENT_IDLE_DOT_ATTR);
      }
      for (const header of doc.querySelectorAll(`[${PILL_TONE_ATTR}]`)) {
        setTone(header, null);
      }
    }
  };
}
