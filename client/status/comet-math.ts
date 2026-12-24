// Keep tangent segments short even where the perimeter dwarfs the corner radius.
// An even count puts the second head exactly half a turn away.
export function nativeCometSteps(w: number, h: number, radius: number): number {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  const perimeter = 2 * (w + h) + (2 * Math.PI - 8) * r;
  const spacing = Math.max(0.375, Math.min(3.5, r * 0.25));
  return Math.max(64, 2 * Math.ceil(perimeter / (2 * spacing)));
}

export interface PerimeterPoint {
  readonly x: number;
  readonly y: number;
  readonly angleDeg: number;
}

// A half turn repeats the same two straights and quarter circles, reflected
// through the center. Extra corner distance changes the parameter only; points
// always lie on the original radius. Keep angles unwrapped even behind the head.
function roundedRect(w: number, h: number, r: number, extra = 0) {
  const top = w - 2 * r;
  const side = h - 2 * r;
  const bend = (r + extra) * Math.PI / 2;
  const half = top + side + 2 * bend;
  const joins = [0, top, top + bend, top + bend + side];

  function pointAt(distance: number) {
    const turns = Math.floor(distance / half);
    const d = distance - turns * half;
    let x: number, y: number, angle: number;
    if (d <= top) {
      x = r + d;
      y = angle = 0;
    } else if (d < top + bend) {
      angle = (d - top) / (r + extra);
      x = w - r + r * Math.sin(angle);
      y = r - r * Math.cos(angle);
    } else if (d <= top + bend + side) {
      angle = Math.PI / 2;
      x = w;
      y = r + d - top - bend;
    } else {
      angle = Math.PI - (half - d) / (r + extra);
      x = w - r + r * Math.sin(angle);
      y = h - r - r * Math.cos(angle);
    }
    return { x: turns % 2 ? w - x : x, y: turns % 2 ? h - y : y, angle: angle + turns * Math.PI };
  }
  return { half, joins, pointAt };
}

/** Equal arc-length samples with a duplicate start point to close the loop. */
export function sampleRoundedRectPerimeter(
  w: number,
  h: number,
  radius: number,
  steps = 64,
): readonly PerimeterPoint[] {
  if (w <= 0 || h <= 0 || steps < 8) return [];
  const rect = roundedRect(w, h, Math.max(0, Math.min(radius, w / 2, h / 2)));
  return Array.from({ length: steps + 1 }, (_, i) => {
    const { x, y, angle } = rect.pointAt((i % steps) / steps * 2 * rect.half);
    return { x, y, angleDeg: angle * 180 / Math.PI };
  });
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
  compressStraights = false,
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
    // Linear interpolation already traces a straight exactly. Keep arc endpoints.
    if (compressStraights && i > 0 && i < n &&
        samples[(idx + n - 1) % n].angleDeg === pt.angleDeg &&
        samples[(idx + 1) % n].angleDeg === pt.angleDeg) continue;
    const deg = pt.angleDeg + wraps * 360;
    inputRange.push(i / n);
    xs.push(pt.x - halfLen);
    ys.push(pt.y - halfThick);
    angles.push(`${deg.toFixed(3)}deg`);
  }
  return { inputRange, xs, ys, angles };
}

// A tangent of half-length sqrt(2*r*e) overshoots by at most e. Shrink
// the old pill minimum for tight turns, keeping the overlap guarantee for
// callers that explicitly request coarser, fixed-step tracks.
export function computeNativeCometSegmentLengths(
  w: number,
  h: number,
  radius: number,
  steps: number,
): { stepPx: number; bodyLen: number; headLen: number } {
  if (w <= 0 || h <= 0 || steps <= 0) {
    return { stepPx: 0, bodyLen: 4.4, headLen: 3.8 };
  }
  const rEff = Math.max(0, Math.min(radius, w / 2, h / 2));
  const approxPerimeter =
    2 * Math.max(0, w - 2 * rEff) +
    2 * Math.max(0, h - 2 * rEff) +
    2 * Math.PI * rEff;
  const stepPx = approxPerimeter / steps;
  const floor = Math.min(4.4, 2 * Math.sqrt(0.4 * rEff));
  const bodyLen = Math.max(floor, +(stepPx * 1.48).toFixed(1));
  const headLen = Math.max(Math.min(3.8, floor * 0.9), +(bodyLen * 0.85).toFixed(1), +(stepPx * 1.12).toFixed(1));
  return { stepPx, bodyLen, headLen };
}

/**
 * Cover a fixed fraction of the perimeter with a bounded number of chords.
 * Uniform lags would either leave gaps on long sides or cut across the corners.
 * Instead distribute shared endpoints in s + extra * angle(s), giving turns
 * more segments while keeping both ends of the whole trail at constant speed.
 */
export function buildNativeTrailTracks(w: number, h: number, radius: number, echo: boolean) {
  if (w <= 0 || h <= 0) return [];
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  // When an inset consumes the radius, give the 90-degree turn a small
  // interval in the parameter so the trail never teleports across a join.
  const dwell = Math.max(0, 0.05 - r);
  const rect = roundedRect(w, h, r, dwell);
  const count = echo ? 15 : 21; // plus a separate rounded head for each star
  const span = 2 * rect.half * (echo ? 0.19 : 0.26);

  // A sub-half-turn trail bends by at most pi. Solve
  // (span + pi * extra) / count <= (r + extra) * maxAngle
  // for a circular chord sagitta of 0.13px, subject to the fixed node budget.
  const maxAngle = Math.max(1.25 * Math.PI / count, 2 * Math.acos(1 - 0.13 / Math.max(0.13, r)));
  const extra = Math.max(0, (span - count * r * maxAngle) / (count * maxAngle - Math.PI));
  const weighted = roundedRect(w, h, r, extra + dwell);
  const stretch = (s: number) => extra === 0 ? s : s + extra * rect.pointAt(s).angle;
  const distribution = (s: number) => {
    const head = stretch(s);
    return { head, step: (head - stretch(s - span)) / count };
  };

  // Each endpoint moves linearly in weighted distance between the head
  // and tail crossing a join. Invert each crossing once, including loop wrap.
  const breaks = extra === 0
    ? [0, rect.half]
    : [...rect.joins, ...rect.joins.map((s) => (s + span) % rect.half), rect.half].sort((a, b) => a - b);
  const bounds = breaks.map(distribution);
  const crossings = Array.from({ length: count + 1 }, (_, i) => {
    const distances = bounds.map(({ head, step }) => head - i * step);
    return weighted.joins.map((join) => {
      const target = join > distances[distances.length - 1] ? join - weighted.half : join;
      const j = distances.findIndex((d) => d >= target);
      if (j <= 0) return 0;
      const fraction = (target - distances[j - 1]) / (distances[j] - distances[j - 1]);
      return breaks[j - 1] + fraction * (breaks[j] - breaks[j - 1]);
    });
  });

  return Array.from({ length: count }, (_, i) => {
    function frame(s: number) {
      const { head, step } = distribution(s);
      const start = head - i * step;
      const end = start - step;
      const a = weighted.pointAt(start);
      const b = weighted.pointAt(end);
      const dx = a.x - b.x, dy = a.y - b.y;
      const raw = Math.atan2(dy, dx);
      const angle = raw + Math.round((a.angle - raw) / (2 * Math.PI)) * 2 * Math.PI;
      // Center the chord between the arc and its tangent. Use physical lag
      // for the fade so crowding more segments into a corner never shortens it.
      const offset = r * (1 - Math.cos((a.angle - b.angle) / 2)) / 2;
      const mid = (start + end - extra * (a.angle + b.angle)) / 2;
      return {
        s, angle, dx, dy, len: Math.hypot(dx, dy),
        x: (a.x + b.x) / 2 + offset * Math.sin(angle),
        y: (a.y + b.y) / 2 - offset * Math.cos(angle),
        lag: Math.max(0, Math.min(1, (s - mid) / span)),
      };
    }

    // Native Animated interpolates the center, length and angle independently.
    // Compare both reconstructed endpoints with the real joint at mid-time.
    const frames = [frame(0)];
    function append(next: ReturnType<typeof frame>) {
      const prev = frames[frames.length - 1];
      if (next.s - prev.s < 1e-7) return;
      if (next.s - prev.s > 1e-4 && next.angle - prev.angle > 1e-6) {
        const mid = frame((prev.s + next.s) / 2);
        const angle = (prev.angle + next.angle) / 2;
        const length = (prev.len + next.len) / 2;
        const x = (prev.x + next.x) / 2 - mid.x;
        const y = (prev.y + next.y) / 2 - mid.y;
        const dx = (length * Math.cos(angle) - mid.dx) / 2;
        const dy = (length * Math.sin(angle) - mid.dy) / 2;
        const error = Math.max(Math.hypot(x + dx, y + dy), Math.hypot(x - dx, y - dy));
        // On long trails, a constant-length turn needs fewer frames than
        // a join where scaling and rotation both change. Both tolerances
        // fit inside the 0.2px overlap at each end.
        const tolerance = extra > 0 && Math.abs(prev.len - next.len) < 1e-6 ? 0.16 : 0.12;
        if (error > tolerance) {
          // Chord error is quadratic in arc length. Recheck the shorter
          // intervals as their lengths can change near a straight.
          const parts = Math.ceil(Math.sqrt(error / tolerance));
          for (let part = 1; part < parts; part++) {
            append(part * 2 === parts ? mid : frame(prev.s + (next.s - prev.s) * part / parts));
          }
          append(next);
          return;
        }
      }
      frames.push(next);
    }
    const stops = [...breaks, ...crossings[i], ...crossings[i + 1]].sort((a, b) => a - b);
    for (const s of stops) append(frame(s));

    // Mirror the first half for exact closure, also rotating the echo by pi.
    const n = frames.length - 1;
    const inputRange: number[] = [], xs: number[] = [], ys: number[] = [];
    const angles: string[] = [], lengths: number[] = [], lags: number[] = [];
    for (let j = 0; j <= 2 * n; j++) {
      const f = frames[j % n];
      const half = Math.floor(j / n);
      const turn = half - (echo ? 1 : 0);
      inputRange.push((half + f.s / rect.half) / 2);
      xs.push(turn % 2 ? w - f.x : f.x);
      ys.push(turn % 2 ? h - f.y : f.y);
      angles.push(`${(f.angle * 180 / Math.PI + turn * 180).toFixed(3)}deg`);
      lengths.push(f.len + 0.4); // 0.2px past each shared endpoint, including tail
      lags.push(f.lag);
    }
    return { inputRange, xs, ys, angles, lengths, lags };
  });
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
