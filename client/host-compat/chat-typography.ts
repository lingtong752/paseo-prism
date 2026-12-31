import type {
  ChatDensityMode,
  ChatTypographyPrefs,
} from "../../shared/chat-typography-settings.ts";
import { getWebDocument, type WebDomDocumentLike } from "./env.ts";
import { createWebStyleOwner, type WebStyleOwner } from "./style-owner.ts";

export const CHAT_TYPOGRAPHY_STYLE_ID = "paseo-prism-chat-typography";

const DEFAULT_CHAT_TYPOGRAPHY_PREFS: Readonly<ChatTypographyPrefs> = {
  enabled: true,
  density: "efficient",
};

interface DensityMetrics {
  readonly bodySizePx: number;
  readonly bodyLineHeight: number;
  readonly h1SizeEm: number;
  readonly h2SizeEm: number;
  readonly h3SizeEm: number;
  readonly h2MarginTopPx: number;
  readonly h2MarginBottomPx: number;
  readonly h2PaddingTopPx: number;
  readonly h3MarginTopPx: number;
  readonly h3MarginBottomPx: number;
  readonly paragraphMarginBottomPx: number;
  readonly listMarginBottomPx: number;
  readonly listItemMarginBottomPx: number;
  readonly blockMarginVerticalPx: number;
  readonly hrMarginVerticalPx: number;
  readonly tableCellPadding: string;
  readonly tableFontSizePx: number;
  readonly codeFontSizePx: number;
  readonly codeLineHeight: number;
  readonly codePadding: string;
  readonly bubblePadding: string;
  readonly bubbleFontSizePx: number;
  readonly footerMarginTopPx: number;
}

const DENSITY_METRICS: Record<ChatDensityMode, DensityMetrics> = {
  tight: {
    bodySizePx: 13,
    bodyLineHeight: 1.42,
    h1SizeEm: 1.12,
    h2SizeEm: 1.04,
    h3SizeEm: 1.0,
    h2MarginTopPx: 8,
    h2MarginBottomPx: 4,
    h2PaddingTopPx: 6,
    h3MarginTopPx: 6,
    h3MarginBottomPx: 2,
    paragraphMarginBottomPx: 4.5,
    listMarginBottomPx: 5,
    listItemMarginBottomPx: 1.5,
    blockMarginVerticalPx: 5,
    hrMarginVerticalPx: 7,
    tableCellPadding: "3.5px 7px",
    tableFontSizePx: 11.5,
    codeFontSizePx: 11.5,
    codeLineHeight: 1.4,
    codePadding: "6px 9px",
    bubblePadding: "6px 10px",
    bubbleFontSizePx: 13,
    footerMarginTopPx: 8,
  },
  efficient: {
    bodySizePx: 13.5,
    bodyLineHeight: 1.48,
    h1SizeEm: 1.14,
    h2SizeEm: 1.05,
    h3SizeEm: 1.0,
    h2MarginTopPx: 10,
    h2MarginBottomPx: 5,
    h2PaddingTopPx: 7,
    h3MarginTopPx: 8,
    h3MarginBottomPx: 3,
    paragraphMarginBottomPx: 5.5,
    listMarginBottomPx: 6,
    listItemMarginBottomPx: 2.5,
    blockMarginVerticalPx: 6,
    hrMarginVerticalPx: 8,
    tableCellPadding: "4.5px 8px",
    tableFontSizePx: 12,
    codeFontSizePx: 12,
    codeLineHeight: 1.44,
    codePadding: "7px 10px",
    bubblePadding: "7px 11px",
    bubbleFontSizePx: 13.5,
    footerMarginTopPx: 9,
  },
  balanced: {
    bodySizePx: 14,
    bodyLineHeight: 1.56,
    h1SizeEm: 1.18,
    h2SizeEm: 1.07,
    h3SizeEm: 1.01,
    h2MarginTopPx: 12,
    h2MarginBottomPx: 6,
    h2PaddingTopPx: 8,
    h3MarginTopPx: 10,
    h3MarginBottomPx: 4,
    paragraphMarginBottomPx: 7,
    listMarginBottomPx: 7,
    listItemMarginBottomPx: 3.5,
    blockMarginVerticalPx: 8,
    hrMarginVerticalPx: 10,
    tableCellPadding: "5.5px 9px",
    tableFontSizePx: 12.5,
    codeFontSizePx: 12.5,
    codeLineHeight: 1.48,
    codePadding: "8px 11px",
    bubblePadding: "8px 12px",
    bubbleFontSizePx: 14,
    footerMarginTopPx: 11,
  },
};

const ASSISTANT_TEXT = '[data-testid="assistant-message"] .enrm-text';
const USER_BUBBLE =
  '[data-testid="user-message"] > div > div:has(+ [data-testid="user-message-trailing-row"])';

export function normalizeChatTypographyPrefs(
  prefs?: Partial<ChatTypographyPrefs> | null,
): ChatTypographyPrefs {
  const density =
    prefs?.density === "tight" || prefs?.density === "efficient" || prefs?.density === "balanced"
      ? prefs.density
      : DEFAULT_CHAT_TYPOGRAPHY_PREFS.density;
  return {
    enabled: typeof prefs?.enabled === "boolean" ? prefs.enabled : DEFAULT_CHAT_TYPOGRAPHY_PREFS.enabled,
    density,
  };
}

export function buildChatTypographyCss(prefsInput?: Partial<ChatTypographyPrefs> | null): string {
  const prefs = normalizeChatTypographyPrefs(prefsInput);
  if (!prefs.enabled) return "";

  const m = DENSITY_METRICS[prefs.density];
  const isCompactDensity = prefs.density !== "balanced";
  const sections: string[] = [];

  sections.push(`
/* Prism Dense Hierarchy v2 — 100% derived from Paseo live :root --colors-* tokens */
${ASSISTANT_TEXT} {
  --prism-fg: var(--colors-foreground, currentColor);
  --prism-bg: var(--colors-surface0, transparent);
  --prism-raised: var(--colors-surface1, transparent);
  --prism-control: var(--colors-surface2, rgba(127, 127, 127, 0.1));
  --prism-border: var(--colors-border, rgba(127, 127, 127, 0.22));
  --prism-muted: var(--colors-foreground-muted, currentColor);
  --prism-extra-muted: var(--colors-foreground-extra-muted, var(--prism-muted));
  --prism-accent: var(--colors-accent, currentColor);
  --prism-body: color-mix(in srgb, var(--prism-fg) 78%, var(--prism-bg));
  font-size: ${m.bodySizePx}px !important;
  line-height: ${m.bodyLineHeight} !important;
  color: var(--prism-body) !important;
  font-variant-numeric: tabular-nums;
}
${ASSISTANT_TEXT} p {
  margin-top: 0 !important;
  margin-bottom: ${m.paragraphMarginBottomPx}px !important;
  line-height: ${m.bodyLineHeight} !important;
  color: var(--prism-body) !important;
}
${ASSISTANT_TEXT} p:last-child {
  margin-bottom: 0 !important;
}
${ASSISTANT_TEXT} strong,
${ASSISTANT_TEXT} b {
  color: var(--prism-fg) !important;
  font-weight: 650 !important;
}
${ASSISTANT_TEXT} em {
  color: var(--prism-muted) !important;
}
${ASSISTANT_TEXT} del,
${ASSISTANT_TEXT} s {
  color: var(--prism-extra-muted) !important;
}
/* Tier 1 headings: compact scale + hairline section rhythm (zero noisy colored left bars) */
${ASSISTANT_TEXT} h1 {
  margin: ${m.h2MarginTopPx + 2}px 0 ${m.h2MarginBottomPx}px !important;
  font-size: ${m.h1SizeEm}em !important;
  font-weight: 700 !important;
  line-height: 1.3 !important;
  letter-spacing: -0.015em;
  color: var(--prism-fg) !important;
}
${ASSISTANT_TEXT} h2 {
  margin: ${m.h2MarginTopPx}px 0 ${m.h2MarginBottomPx}px !important;
  padding-top: ${m.h2PaddingTopPx}px !important;
  border-top: 1px solid color-mix(in srgb, var(--prism-border) 58%, transparent) !important;
  font-size: ${m.h2SizeEm}em !important;
  font-weight: 700 !important;
  line-height: 1.32 !important;
  letter-spacing: -0.015em;
  color: var(--prism-fg) !important;
}
${ASSISTANT_TEXT} h2:first-child,
${ASSISTANT_TEXT} > h2:first-of-type {
  padding-top: 0 !important;
  border-top: 0 !important;
  margin-top: ${Math.max(4, m.h2MarginTopPx - 4)}px !important;
}
${ASSISTANT_TEXT} h3,
${ASSISTANT_TEXT} h4 {
  margin: ${m.h3MarginTopPx}px 0 ${m.h3MarginBottomPx}px !important;
  font-size: ${m.h3SizeEm}em !important;
  font-weight: 650 !important;
  line-height: 1.34 !important;
  color: var(--prism-fg) !important;
}
/* Tier 1 primary focal anchor: reserve 3px accent bar exclusively for conclusion blockquotes */
${ASSISTANT_TEXT} blockquote {
  margin: ${m.blockMarginVerticalPx}px 0 !important;
  padding: 5px 10px !important;
  border-left: 3px solid var(--prism-accent) !important;
  border-radius: 0 7px 7px 0 !important;
  background: color-mix(in srgb, var(--prism-accent) 5%, var(--prism-raised)) !important;
  color: var(--prism-fg) !important;
}
${ASSISTANT_TEXT} blockquote p {
  color: var(--prism-fg) !important;
}
${ASSISTANT_TEXT} blockquote > :last-child {
  margin-bottom: 0 !important;
}
${ASSISTANT_TEXT} ul,
${ASSISTANT_TEXT} ol {
  margin-top: 0 !important;
  margin-bottom: ${m.listMarginBottomPx}px !important;
  padding-left: 18px !important;
}
${ASSISTANT_TEXT} ul:last-child,
${ASSISTANT_TEXT} ol:last-child {
  margin-bottom: 0 !important;
}
${ASSISTANT_TEXT} li > ul,
${ASSISTANT_TEXT} li > ol {
  margin-top: 3px !important;
  margin-bottom: 3px !important;
  padding-left: 15px !important;
}
${ASSISTANT_TEXT} li > ul > li,
${ASSISTANT_TEXT} li > ol > li,
${ASSISTANT_TEXT} li > ul > li > p,
${ASSISTANT_TEXT} li > ol > li > p {
  color: color-mix(in srgb, var(--prism-fg) 70%, var(--prism-bg)) !important;
}
${ASSISTANT_TEXT} li > ul > li::marker,
${ASSISTANT_TEXT} li > ol > li::marker {
  color: var(--prism-extra-muted) !important;
}
${ASSISTANT_TEXT} li {
  margin-bottom: ${m.listItemMarginBottomPx}px !important;
  line-height: ${m.bodyLineHeight} !important;
  color: var(--prism-body) !important;
}
${ASSISTANT_TEXT} li:last-child {
  margin-bottom: 0 !important;
}
${ASSISTANT_TEXT} li::marker {
  color: var(--prism-muted) !important;
  font-weight: 500;
}
${ASSISTANT_TEXT} hr {
  border: 0 !important;
  height: 1px !important;
  margin: ${m.hrMarginVerticalPx}px 0 !important;
  background: linear-gradient(90deg, transparent, var(--prism-border) 12%, var(--prism-border) 88%, transparent) !important;
}
${ASSISTANT_TEXT} :not(a):not([data-paseo-markdown-tag="pre"]) > code {
  font-size: 0.84em !important;
  line-height: 1.25 !important;
  padding: 0.5px 4px !important;
  border-radius: 4px !important;
  background: color-mix(in srgb, var(--prism-control) 68%, transparent) !important;
  border: 0 !important;
  color: color-mix(in srgb, var(--prism-fg) 88%, var(--prism-bg)) !important;
}
`);

  sections.push(`
/* 3-track link distinction: external (soft accent + arrow), local file (accent-tinted mono chip), anchor (dashed) */
${ASSISTANT_TEXT} a[href^="http://"],
${ASSISTANT_TEXT} a[href^="https://"],
${ASSISTANT_TEXT} a[href^="mailto:"] {
  color: var(--prism-accent) !important;
  text-decoration: underline !important;
  text-decoration-color: color-mix(in srgb, var(--prism-accent) 36%, transparent) !important;
  text-underline-offset: 2.5px !important;
  text-decoration-thickness: 1.15px !important;
  border-radius: 3px;
  padding: 0 1.5px;
}
${ASSISTANT_TEXT} a[href^="http://"]::after,
${ASSISTANT_TEXT} a[href^="https://"]::after {
  content: "\\2197\\FE0E";
  font-size: 0.76em;
  margin-left: 1.5px;
  opacity: 0.72;
  display: inline-block;
  text-decoration: none;
}
${ASSISTANT_TEXT} a[href^="http://"]:hover,
${ASSISTANT_TEXT} a[href^="https://"]:hover,
${ASSISTANT_TEXT} a[href^="mailto:"]:hover {
  background: color-mix(in srgb, var(--prism-accent) 11%, transparent) !important;
  text-decoration-color: var(--prism-accent) !important;
}
${ASSISTANT_TEXT} a[data-paseo-markdown-recognized-link="true"],
${ASSISTANT_TEXT} a[href]:not([href^="http://"]):not([href^="https://"]):not([href^="mailto:"]):not([href^="#"]) {
  display: inline;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace !important;
  font-size: 0.84em !important;
  line-height: 1.28 !important;
  color: color-mix(in srgb, var(--prism-accent) 78%, var(--prism-fg)) !important;
  background: color-mix(in srgb, var(--prism-accent) 5.5%, var(--prism-raised)) !important;
  border: 1px solid color-mix(in srgb, var(--prism-accent) 24%, var(--prism-border)) !important;
  border-radius: 4px !important;
  padding: 0 4px !important;
  text-decoration: none !important;
  overflow-wrap: anywhere;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
${ASSISTANT_TEXT} a[data-paseo-markdown-recognized-link="true"]:hover,
${ASSISTANT_TEXT} a[href]:not([href^="http://"]):not([href^="https://"]):not([href^="mailto:"]):not([href^="#"]):hover {
  color: var(--prism-accent) !important;
  background: color-mix(in srgb, var(--prism-accent) 12%, var(--prism-raised)) !important;
  border-color: color-mix(in srgb, var(--prism-accent) 54%, var(--prism-border)) !important;
}
${ASSISTANT_TEXT} a > code {
  background: transparent !important;
  border: 0 !important;
  padding: 0 !important;
  color: inherit !important;
  font-size: inherit !important;
}
${ASSISTANT_TEXT} a[href^="#"] {
  color: var(--prism-fg) !important;
  text-decoration: underline !important;
  text-decoration-style: dashed !important;
  text-decoration-color: color-mix(in srgb, var(--prism-accent) 60%, transparent) !important;
  text-underline-offset: 2.5px !important;
}
${ASSISTANT_TEXT} a[href^="#"]:hover {
  color: var(--prism-accent) !important;
}
`);

  if (isCompactDensity) {
    sections.push(`
/* Compact tables & fenced code blocks (Paseo renders code blocks via data-paseo-markdown-tag="pre") */
${ASSISTANT_TEXT} table {
  width: 100%;
  border-collapse: collapse !important;
  margin: ${m.blockMarginVerticalPx}px 0 !important;
  font-size: ${m.tableFontSizePx}px !important;
  font-variant-numeric: tabular-nums;
  border: 1px solid color-mix(in srgb, var(--prism-border) 82%, transparent) !important;
  border-radius: 6px;
}
${ASSISTANT_TEXT} th,
${ASSISTANT_TEXT} td {
  padding: ${m.tableCellPadding} !important;
  line-height: 1.4 !important;
  vertical-align: top !important;
  border-color: var(--prism-border) !important;
  border-bottom: 1px solid color-mix(in srgb, var(--prism-border) 70%, transparent) !important;
}
${ASSISTANT_TEXT} th {
  text-align: left;
  font-size: ${Math.max(11, m.tableFontSizePx - 0.5)}px !important;
  font-weight: 600 !important;
  color: var(--prism-muted) !important;
  background: var(--prism-control) !important;
  border-bottom: 1px solid var(--prism-border) !important;
}
${ASSISTANT_TEXT} tbody tr:last-child td {
  border-bottom: 0 !important;
}
${ASSISTANT_TEXT} tbody tr:nth-child(even) td {
  background: color-mix(in srgb, var(--prism-control) 42%, transparent) !important;
}
${ASSISTANT_TEXT} tbody tr:hover td {
  background: color-mix(in srgb, var(--prism-accent) 6%, var(--prism-raised)) !important;
}
[data-testid="assistant-message"] [data-paseo-markdown-tag="pre"] {
  border-radius: 8px !important;
  margin-top: ${m.blockMarginVerticalPx}px !important;
  margin-bottom: ${m.blockMarginVerticalPx}px !important;
  border: 1px solid var(--colors-border, rgba(127, 127, 127, 0.22)) !important;
}
[data-testid="assistant-message"] [data-paseo-markdown-tag="code"] {
  font-size: ${m.codeFontSizePx}px !important;
  line-height: ${m.codeLineHeight} !important;
  padding: ${m.codePadding} !important;
}
`);
  }

  sections.push(`
/* Tier 3 process rails: flush-aligned with prose baseline; 1.5px left rail on collapsed top-level rows only (opacity 1) */
[data-testid="tool-call-group"],
[data-testid="tool-call-badge"],
[data-testid="turn-summary"] {
  margin-left: 0 !important;
  margin-right: 0 !important;
  margin-top: 2px !important;
  margin-bottom: 2px !important;
  opacity: 1 !important;
}
[data-testid="tool-call-group"]:not(:has([aria-expanded="true"])):not(:has(> div + div)),
[data-testid="tool-call-badge"]:not(:has([aria-expanded="true"])):not(:has(> div + div)),
[data-testid="turn-summary"]:not(:has([aria-expanded="true"])):not(:has(> div + div)) {
  border-left: 1.5px solid var(--colors-border, rgba(127, 127, 127, 0.25)) !important;
  padding-left: 0 !important;
  transition: border-color 0.14s ease;
}
[data-testid="tool-call-group"]:not(:has([aria-expanded="true"])):not(:has(> div + div)):hover,
[data-testid="tool-call-badge"]:not(:has([aria-expanded="true"])):not(:has(> div + div)):hover,
[data-testid="turn-summary"]:not(:has([aria-expanded="true"])):not(:has(> div + div)):hover {
  border-left-color: var(--colors-accent, currentColor) !important;
}
[data-testid="tool-call-group"] [data-testid="tool-call-badge"] {
  border-left: 0 !important;
  padding-left: 0 !important;
}
[data-testid="turn-footer"] {
  margin-top: ${m.footerMarginTopPx}px !important;
  padding-top: 6px !important;
  border-top: 1px solid color-mix(in srgb, var(--colors-border, rgba(127, 127, 127, 0.22)) 55%, transparent);
  font-variant-numeric: tabular-nums;
}
`);

  if (isCompactDensity) {
    sections.push(`
/* Slim user bubble harmonized with Prism QuotedUserMessageCard */
${USER_BUBBLE} {
  background-color: var(--colors-surface2, var(--colors-surface1)) !important;
  border: 1px solid var(--colors-border, rgba(127, 127, 127, 0.22)) !important;
  border-radius: 12px 4px 12px 12px !important;
  padding: ${m.bubblePadding} !important;
  font-size: ${m.bubbleFontSizePx}px !important;
  line-height: ${m.bodyLineHeight} !important;
}
`);
  }

  return sections.join("\n").trim();
}

export interface ChatTypographyController {
  sync(prefs: Partial<ChatTypographyPrefs> | null | undefined, doc?: Document | WebDomDocumentLike | null): boolean;
  dispose(): void;
  getActiveCss(): string;
}

export function createChatTypographyController(): ChatTypographyController {
  let activeOwner: WebStyleOwner | null = null;
  let activeCss = "";
  let activeDoc: WebDomDocumentLike | null = null;

  function dispose(): void {
    if (activeOwner) {
      activeOwner.cleanup();
      activeOwner = null;
    }
    activeCss = "";
    activeDoc = null;
  }

  function sync(
    prefs: Partial<ChatTypographyPrefs> | null | undefined,
    docInput?: Document | WebDomDocumentLike | null,
  ): boolean {
    const doc = getWebDocument(docInput);
    const css = buildChatTypographyCss(prefs);
    if (!doc || !css) {
      dispose();
      return false;
    }
    if (activeOwner && activeCss === css && activeDoc === doc) {
      return activeOwner.ensure(doc);
    }
    const nextOwner = createWebStyleOwner(CHAT_TYPOGRAPHY_STYLE_ID, css, {
      allowFallbackContainer: true,
      registerBundleCleanup: false,
    });
    const mounted = nextOwner.ensure(doc);
    if (activeOwner) {
      activeOwner.cleanup();
    }
    if (!mounted) {
      nextOwner.cleanup();
      activeOwner = null;
      activeCss = "";
      activeDoc = null;
      return false;
    }
    activeOwner = nextOwner;
    activeCss = css;
    activeDoc = doc;
    return true;
  }

  return {
    sync,
    dispose,
    getActiveCss: () => activeCss,
  };
}

interface ActiveTypographyConsumer {
  readonly prefs: ChatTypographyPrefs;
  readonly docInput?: Document | WebDomDocumentLike | null;
}

let sharedController: ChatTypographyController | null = null;
const activeBridgeConsumers = new Map<symbol, ActiveTypographyConsumer>();

function getLatestActiveConsumer(): ActiveTypographyConsumer | null {
  let latest: ActiveTypographyConsumer | null = null;
  for (const entry of activeBridgeConsumers.values()) {
    latest = entry;
  }
  return latest;
}

function syncActiveBridgeConsumers(): boolean {
  const latest = getLatestActiveConsumer();
  if (!latest) {
    if (sharedController) {
      sharedController.dispose();
      sharedController = null;
    }
    return false;
  }
  if (!sharedController) {
    sharedController = createChatTypographyController();
  }
  return sharedController.sync(latest.prefs, latest.docInput);
}

export function acquireChatTypographyConsumer(
  prefs: Partial<ChatTypographyPrefs> | null | undefined,
  docInput?: Document | WebDomDocumentLike | null,
): {
  update(nextPrefs: Partial<ChatTypographyPrefs> | null | undefined): boolean;
  release(): void;
} {
  const token = Symbol("prism-chat-typography-consumer");
  activeBridgeConsumers.set(token, {
    prefs: normalizeChatTypographyPrefs(prefs),
    docInput,
  });
  syncActiveBridgeConsumers();

  let released = false;
  return {
    update(nextPrefs) {
      if (released) return false;
      activeBridgeConsumers.delete(token);
      activeBridgeConsumers.set(token, {
        prefs: normalizeChatTypographyPrefs(nextPrefs),
        docInput,
      });
      return syncActiveBridgeConsumers();
    },
    release() {
      if (released) return;
      released = true;
      activeBridgeConsumers.delete(token);
      syncActiveBridgeConsumers();
    },
  };
}

export function resetChatTypographyControllerForTests(): void {
  activeBridgeConsumers.clear();
  if (sharedController) {
    sharedController.dispose();
    sharedController = null;
  }
}
