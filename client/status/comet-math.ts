export interface PerimeterPoint {
  readonly x: number;
  readonly y: number;
  readonly angleDeg: number;
}

/**
 * Computes exact arc-length parameterized points & tangent angles clockwise around a
 * rounded rectangle of width `w`, height `h`, and corner radius `r`.
 * Returns `steps + 1` points where point[0] === point[steps] for seamless looping.
 */
export function sampleRoundedRectPerimeter(
  w: number,
  h: number,
  radius: number,
  steps = 64,
): readonly PerimeterPoint[] {
  if (w <= 0 || h <= 0 || steps < 8) return [];
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  const straightW = Math.max(0, w - 2 * r);
  const straightH = Math.max(0, h - 2 * r);
  const arcLen = (Math.PI * r) / 2;
  const total = 2 * straightW + 2 * straightH + 4 * arcLen;
  if (total <= 0) return [];

  const c1 = straightW;
  const c2 = c1 + arcLen;
  const c3 = c2 + straightH;
  const c4 = c3 + arcLen;
  const c5 = c4 + straightW;
  const c6 = c5 + arcLen;
  const c7 = c6 + straightH;

  function pointAt(dist: number): PerimeterPoint {
    const d = ((dist % total) + total) % total;
    if (d <= c1) {
      return { x: r + d, y: 0, angleDeg: 0 };
    }
    if (d <= c2 && arcLen > 0) {
      const f = (d - c1) / arcLen;
      const theta = -Math.PI / 2 + f * (Math.PI / 2);
      return {
        x: w - r + r * Math.cos(theta),
        y: r + r * Math.sin(theta),
        angleDeg: f * 90,
      };
    }
    if (d <= c3) {
      return { x: w, y: r + (d - c2), angleDeg: 90 };
    }
    if (d <= c4 && arcLen > 0) {
      const f = (d - c3) / arcLen;
      const theta = f * (Math.PI / 2);
      return {
        x: w - r + r * Math.cos(theta),
        y: h - r + r * Math.sin(theta),
        angleDeg: 90 + f * 90,
      };
    }
    if (d <= c5) {
      return { x: w - r - (d - c4), y: h, angleDeg: 180 };
    }
    if (d <= c6 && arcLen > 0) {
      const f = (d - c5) / arcLen;
      const theta = Math.PI / 2 + f * (Math.PI / 2);
      return {
        x: r + r * Math.cos(theta),
        y: h - r + r * Math.sin(theta),
        angleDeg: 180 + f * 90,
      };
    }
    if (d <= c7) {
      return { x: 0, y: h - r - (d - c6), angleDeg: 270 };
    }
    const f = arcLen > 0 ? Math.min(1, (d - c7) / arcLen) : 1;
    const theta = Math.PI + f * (Math.PI / 2);
    return {
      x: r + r * Math.cos(theta),
      y: r + r * Math.sin(theta),
      angleDeg: 270 + f * 90,
    };
  }

  const out: PerimeterPoint[] = [];
  for (let i = 0; i <= steps; i += 1) {
    out.push(pointAt((i / steps) * total));
  }
  return out;
}

/**
 * Builds shifted interpolation arrays (t in [0, 1]) for a trailing tangential ribbon segment
 * located `lagSteps` behind the comet head along the sampled perimeter.
 * Angles are strictly monotonic (+360° across one full loop) so segments never spin backwards.
 */
export function buildShiftedTrack(
  samples: readonly PerimeterPoint[],
  lagSteps: number,
  halfLen: number,
  halfThick: number,
): { inputRange: number[]; xs: number[]; ys: number[]; angles: string[] } {
  const n = samples.length - 1;
  const inputRange: number[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  const angles: string[] = [];
  for (let i = 0; i <= n; i += 1) {
    const raw = i - lagSteps;
    const wraps = Math.floor(raw / n);
    const idx = ((raw % n) + n) % n;
    const pt = samples[idx];
    const deg = pt.angleDeg + wraps * 360;
    inputRange.push(i / n);
    xs.push(+(pt.x - halfLen).toFixed(2));
    ys.push(+(pt.y - halfThick).toFixed(2));
    angles.push(`${deg.toFixed(1)}deg`);
  }
  return { inputRange, xs, ys, angles };
}

export function parseColorRgb(color: string): [number, number, number] | null {
  const trimmed = color.trim();
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(trimmed);
  if (rgbMatch) {
    const r = Math.round(Number(rgbMatch[1]));
    const g = Math.round(Number(rgbMatch[2]));
    const b = Math.round(Number(rgbMatch[3]));
    if ([r, g, b].every((n) => Number.isFinite(n))) return [r, g, b];
  }
  const hex = trimmed.replace(/^#/, "");
  if (hex.length !== 6 && hex.length !== 3) return null;
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) return null;
  return [r, g, b];
}

function toHexChannel(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");
}

/**
 * Composites a tinted RGBA color over an opaque surface color and returns a 100% opaque `#rrggbb`
 * hex string so floating composer pills never bleed underlying chat text through.
 */
export function blendOverSurface(
  baseColor: string,
  tintR: number,
  tintG: number,
  tintB: number,
  alpha: number,
  fallbackBaseHex = "#ffffff",
): string {
  const base = parseColorRgb(baseColor) ?? parseColorRgb(fallbackBaseHex) ?? [255, 255, 255];
  const a = Math.max(0, Math.min(1, alpha));
  const r = base[0] * (1 - a) + tintR * a;
  const g = base[1] * (1 - a) + tintG * a;
  const b = base[2] * (1 - a) + tintB * a;
  return `#${toHexChannel(r)}${toHexChannel(g)}${toHexChannel(b)}`;
}
