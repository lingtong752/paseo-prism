export interface ParsedRgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export type RgbaTuple = readonly [number, number, number, number];

export interface SurfaceFallbackOptions {
  readonly fallbackSurface?: string | null;
  readonly dark?: boolean;
}

export const SAFE_LIGHT_SURFACE_HEX = "#ffffff";
export const SAFE_DARK_SURFACE_HEX = "#18181b";
export const SAFE_LIGHT_SURFACE_RGB: readonly [number, number, number] = [255, 255, 255];
export const SAFE_DARK_SURFACE_RGB: readonly [number, number, number] = [24, 24, 27];

const CSS_NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function parseRgbChannel(token: string): { value: number; isPercent: boolean } | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("%")) {
    const rawNum = trimmed.slice(0, -1);
    if (!CSS_NUMBER_PATTERN.test(rawNum)) return null;
    const pct = Number.parseFloat(rawNum);
    if (!Number.isFinite(pct)) return null;
    return { value: clamp((pct / 100) * 255, 0, 255), isPercent: true };
  }
  if (!CSS_NUMBER_PATTERN.test(trimmed)) return null;
  const num = Number.parseFloat(trimmed);
  if (!Number.isFinite(num)) return null;
  return { value: clamp(num, 0, 255), isPercent: false };
}

function parseAlphaChannel(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("%")) {
    const rawNum = trimmed.slice(0, -1);
    if (!CSS_NUMBER_PATTERN.test(rawNum)) return null;
    const pct = Number.parseFloat(rawNum);
    if (!Number.isFinite(pct)) return null;
    return clamp(pct / 100, 0, 1);
  }
  if (!CSS_NUMBER_PATTERN.test(trimmed)) return null;
  const num = Number.parseFloat(trimmed);
  if (!Number.isFinite(num)) return null;
  return clamp(num, 0, 1);
}

function parseHexColor(trimmed: string): ParsedRgbaColor | null {
  const hexMatch = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (!hexMatch) return null;
  const raw = hexMatch[1];
  if (raw.length === 3 || raw.length === 4) {
    const red = Number.parseInt(raw[0] + raw[0], 16);
    const green = Number.parseInt(raw[1] + raw[1], 16);
    const blue = Number.parseInt(raw[2] + raw[2], 16);
    const alpha = raw.length === 4 ? Number.parseInt(raw[3] + raw[3], 16) / 255 : 1;
    return { r: red, g: green, b: blue, a: alpha };
  }
  const red = Number.parseInt(raw.slice(0, 2), 16);
  const green = Number.parseInt(raw.slice(2, 4), 16);
  const blue = Number.parseInt(raw.slice(4, 6), 16);
  const alpha = raw.length === 8 ? Number.parseInt(raw.slice(6, 8), 16) / 255 : 1;
  return { r: red, g: green, b: blue, a: alpha };
}

function parseRgbFunction(trimmed: string): ParsedRgbaColor | null {
  const fnMatch = trimmed.match(/^rgba?\(\s*([^()]+?)\s*\)$/);
  if (!fnMatch) return null;
  const inner = fnMatch[1];
  const hasComma = inner.includes(",");
  const hasSlash = inner.includes("/");
  if (hasComma && hasSlash) return null;

  if (hasComma) {
    const parts = inner.split(",").map((part) => part.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    if (parts.some((part) => part.length === 0)) return null;
    const red = parseRgbChannel(parts[0]);
    const green = parseRgbChannel(parts[1]);
    const blue = parseRgbChannel(parts[2]);
    if (!red || !green || !blue) return null;
    if (red.isPercent !== green.isPercent || green.isPercent !== blue.isPercent) return null;
    const alpha = parts.length === 4 ? parseAlphaChannel(parts[3]) : 1;
    if (alpha === null) return null;
    return { r: red.value, g: green.value, b: blue.value, a: alpha };
  }

  const slashParts = inner.split("/");
  if (slashParts.length > 2) return null;
  const rgbTokens = slashParts[0].trim().split(/\s+/).filter(Boolean);
  if (rgbTokens.length !== 3) return null;
  const red = parseRgbChannel(rgbTokens[0]);
  const green = parseRgbChannel(rgbTokens[1]);
  const blue = parseRgbChannel(rgbTokens[2]);
  if (!red || !green || !blue) return null;
  let alpha = 1;
  if (slashParts.length === 2) {
    const alphaToken = slashParts[1].trim();
    if (!alphaToken || /\s/.test(alphaToken)) return null;
    const parsedAlpha = parseAlphaChannel(alphaToken);
    if (parsedAlpha === null) return null;
    alpha = parsedAlpha;
  }
  return { r: red.value, g: green.value, b: blue.value, a: alpha };
}

export function parseCssColor(input: string | null | undefined): ParsedRgbaColor | null {
  if (!input || typeof input !== "string") return null;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed || trimmed === "transparent" || trimmed === "none") return null;
  if (trimmed.startsWith("#")) return parseHexColor(trimmed);
  if (trimmed.startsWith("rgb(") || trimmed.startsWith("rgba(")) {
    return parseRgbFunction(trimmed);
  }
  return null;
}

export function parseCssColorTuple(input: string | null | undefined): RgbaTuple | null {
  const parsed = parseCssColor(input);
  if (!parsed) return null;
  return [parsed.r, parsed.g, parsed.b, parsed.a];
}

export function isTransparentCssColor(input: string | null | undefined): boolean {
  if (!input || typeof input !== "string") return true;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed || trimmed === "transparent" || trimmed === "none") return true;
  const parsed = parseCssColor(trimmed);
  return parsed !== null && parsed.a <= 0.001;
}

export function resolveSafeSurfaceRgb(
  surfaceColor: string | null | undefined,
  fallback?: string | null | SurfaceFallbackOptions,
): readonly [number, number, number] {
  const parsedSurface = parseCssColor(surfaceColor);
  if (parsedSurface && parsedSurface.a >= 0.9) {
    return [parsedSurface.r, parsedSurface.g, parsedSurface.b];
  }
  const fallbackColor = typeof fallback === "string" ? fallback : fallback?.fallbackSurface;
  const parsedFallback = parseCssColor(fallbackColor);
  if (parsedFallback && parsedFallback.a >= 0.9) {
    return [parsedFallback.r, parsedFallback.g, parsedFallback.b];
  }
  const isDark = typeof fallback === "object" && fallback !== null ? Boolean(fallback.dark) : false;
  return isDark ? SAFE_DARK_SURFACE_RGB : SAFE_LIGHT_SURFACE_RGB;
}
