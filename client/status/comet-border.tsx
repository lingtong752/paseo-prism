import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Animated,
  AppState,
  Easing,
  Platform,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import type { Theme } from "../ui-kit";
import {
  blendOverSurface,
  buildShiftedTrack,
  parseColorRgb,
  sampleRoundedRectPerimeter,
} from "./comet-math";
import type { RunningEffectMode } from "./display-prefs";
import type { LiveStatusKey } from "./model";

const COMET_STYLE_ID = "paseo-companion-comet-keyframes";
const COMET_SVG_ATTR = "data-paseo-comet-overlay";
const COMET_PAUSED_ATTR = "data-paseo-comet-paused";

interface CometLayerSpec {
  readonly ratio: number;
  readonly opacity: number;
  readonly width: number;
  readonly lightColor: string;
  readonly darkColor: string;
  readonly head: boolean;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpHex(h1: string, h2: string, t: number): string {
  const p = (h: string) => [
    Number.parseInt(h.slice(1, 3), 16),
    Number.parseInt(h.slice(3, 5), 16),
    Number.parseInt(h.slice(5, 7), 16),
  ];
  const [r1, g1, b1] = p(h1);
  const [r2, g2, b2] = p(h2);
  const c = (x: number) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, "0");
  return `#${c(lerp(r1, r2, t))}${c(lerp(g1, g2, t))}${c(lerp(b1, b2, t))}`;
}

function sampleStops(stops: readonly string[], t: number): string {
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(scaled));
  return lerpHex(stops[i], stops[i + 1], scaled - i);
}

/**
 * Mathematically exact inverse alpha-compositing silk generator:
 * solves layer alpha `a_i` so cumulative opacity along the arc follows a rich, luminous
 * `u^1.55` curve (crisp & visible across the full tail on both light and dark themes)
 * with zero multiplicative front-saturation hump and zero step banding.
 */
function buildInverseAlphaSilkLayers(
  lightStops: readonly string[],
  darkStops: readonly string[],
  steps = 12,
): readonly CometLayerSpec[] {
  const out: CometLayerSpec[] = [];
  let prevTarget = 0;
  for (let i = 0; i < steps; i += 1) {
    const u = (i + 1) / steps;
    const target = 0.08 + Math.pow(u, 1.55) * 0.90;
    const layerAlpha = Math.max(
      0.03,
      Math.min(0.95, (target - prevTarget) / Math.max(0.03, 1 - prevTarget)),
    );
    prevTarget = target;

    const tailFrac = i / (steps - 1);
    const ratio = +Math.pow(1 - tailFrac * 0.90, 1.18).toFixed(4);
    const width = +(1.15 + tailFrac * 1.0).toFixed(2);
    out.push({
      ratio: Math.max(0.05, ratio),
      opacity: +layerAlpha.toFixed(3),
      width,
      lightColor: sampleStops(lightStops, tailFrac),
      darkColor: sampleStops(darkStops, tailFrac),
      head: i === steps - 1,
    });
  }
  return out;
}

/**
 * Primary 0° Ice-Cyan Silk Arc:
 * - Light mode uses saturated jewel stops (no washed-out near-white tip on white cards!)
 * - Dark mode rises into luminous neon-ice white tip
 */
export const COMET_LAYERS: readonly CometLayerSpec[] = buildInverseAlphaSilkLayers(
  ["#6366f1", "#3b82f6", "#2563eb", "#0284c7", "#06b6d4"],
  ["#818cf8", "#3b82f6", "#38bdf8", "#67e8f9", "#ffffff"],
  12,
);

/** Counter-orbiting 180° Aurora-Violet Echo Arc. */
const DUAL_ECHO_LAYERS: readonly CometLayerSpec[] = buildInverseAlphaSilkLayers(
  ["#9333ea", "#7c3aed", "#6366f1", "#2563eb", "#0ea5e9"],
  ["#c084fc", "#a78bfa", "#818cf8", "#7dd3fc", "#f5f3ff"],
  12,
);

export function isDarkTheme(theme: Theme): boolean {
  const rgb = parseColorRgb(theme.colors.surface0);
  if (!rgb) return false;
  return (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255 < 0.5;
}

/**
 * Orthogonal 2-channel surface palette (Plan A):
 * - Channel 1 (Tint + Dual-Star Silk Comet) represents live task status
 * - Channel 2 (Pure lifted surface + 3px left bar + shadow) represents Selection (`selected`)
 * - Smooth Hover lift (`hovered`) across every status without layout jitter
 */
export function statusSurfaceColors(
  status: LiveStatusKey,
  theme: Theme,
  selected = false,
  hovered = false,
): {
  backgroundColor: string;
  solidBackgroundColor: string;
  borderColor: string;
  accentColor: string;
  barColor: string;
} {
  const dark = isDarkTheme(theme);
  const base = theme.colors.surface0;
  const fallbackBase = dark ? "#141416" : "#ffffff";

  switch (status) {
    case "running": {
      const alpha = dark
        ? selected
          ? 0.16
          : hovered
            ? 0.135
            : 0.085
        : selected
          ? 0.105
          : hovered
            ? 0.085
            : 0.048;
      const bg = dark
        ? `rgba(56, 189, 248, ${alpha})`
        : `rgba(37, 99, 235, ${alpha})`;
      const solidBg = dark
        ? blendOverSurface(base, 56, 189, 248, Math.min(0.22, alpha + 0.03), fallbackBase)
        : blendOverSurface(base, 37, 99, 235, Math.min(0.16, alpha + 0.025), fallbackBase);
      const accent = dark ? "#60a5fa" : "#1d4ed8";
      return {
        backgroundColor: bg,
        solidBackgroundColor: solidBg,
        borderColor: dark
          ? selected
            ? "rgba(96, 165, 250, 0.36)"
            : hovered
              ? "rgba(96, 165, 250, 0.28)"
              : "rgba(96, 165, 250, 0.20)"
          : selected
            ? "rgba(37, 99, 235, 0.30)"
            : hovered
              ? "rgba(37, 99, 235, 0.24)"
              : "rgba(37, 99, 235, 0.16)",
        accentColor: accent,
        barColor: accent,
      };
    }
    case "permission": {
      const alpha = dark
        ? selected
          ? 0.18
          : hovered
            ? 0.155
            : 0.12
        : selected
          ? 0.125
          : hovered
            ? 0.105
            : 0.072;
      const bg = dark
        ? `rgba(245, 158, 11, ${alpha})`
        : `rgba(217, 119, 6, ${alpha})`;
      const solidBg = dark
        ? blendOverSurface(base, 245, 158, 11, alpha + 0.02, fallbackBase)
        : blendOverSurface(base, 217, 119, 6, alpha + 0.02, fallbackBase);
      return {
        backgroundColor: bg,
        solidBackgroundColor: solidBg,
        borderColor: dark
          ? selected || hovered
            ? "rgba(245, 158, 11, 0.38)"
            : "rgba(245, 158, 11, 0.28)"
          : selected || hovered
            ? "rgba(217, 119, 6, 0.34)"
            : "rgba(217, 119, 6, 0.22)",
        accentColor: theme.colors.statusWarning,
        barColor: theme.colors.statusWarning,
      };
    }
    case "unread": {
      const alpha = dark
        ? selected
          ? 0.17
          : hovered
            ? 0.145
            : 0.11
        : selected
          ? 0.115
          : hovered
            ? 0.095
            : 0.068;
      const bg = dark
        ? `rgba(34, 197, 94, ${alpha})`
        : `rgba(22, 163, 74, ${alpha})`;
      const solidBg = dark
        ? blendOverSurface(base, 34, 197, 94, alpha + 0.02, fallbackBase)
        : blendOverSurface(base, 22, 163, 74, alpha + 0.02, fallbackBase);
      return {
        backgroundColor: bg,
        solidBackgroundColor: solidBg,
        borderColor: dark
          ? selected || hovered
            ? "rgba(34, 197, 94, 0.36)"
            : "rgba(34, 197, 94, 0.26)"
          : selected || hovered
            ? "rgba(22, 163, 74, 0.32)"
            : "rgba(22, 163, 74, 0.20)",
        accentColor: theme.colors.statusSuccess,
        barColor: theme.colors.statusSuccess,
      };
    }
    case "error": {
      const alpha = dark
        ? selected
          ? 0.18
          : hovered
            ? 0.155
            : 0.12
        : selected
          ? 0.115
          : hovered
            ? 0.095
            : 0.068;
      const bg = dark
        ? `rgba(248, 113, 113, ${alpha})`
        : `rgba(220, 38, 38, ${alpha})`;
      const solidBg = dark
        ? blendOverSurface(base, 248, 113, 113, alpha + 0.02, fallbackBase)
        : blendOverSurface(base, 220, 38, 38, alpha + 0.02, fallbackBase);
      return {
        backgroundColor: bg,
        solidBackgroundColor: solidBg,
        borderColor: dark
          ? selected || hovered
            ? "rgba(248, 113, 113, 0.38)"
            : "rgba(248, 113, 113, 0.28)"
          : selected || hovered
            ? "rgba(220, 38, 38, 0.34)"
            : "rgba(220, 38, 38, 0.22)",
        accentColor: theme.colors.statusDanger,
        barColor: theme.colors.statusDanger,
      };
    }
    default: {
      // Clean symmetric elevated focus (zero gray disabled look, zero left bar, zero padding jitter):
      // Selected idle card lifts into pure white (light) / elevated slate (dark) with a crisp soft indigo focus border.
      const bg = selected
        ? dark
          ? "#22252f"
          : "#ffffff"
        : hovered
          ? dark
            ? "rgba(255, 255, 255, 0.055)"
            : "rgba(255, 255, 255, 0.85)"
          : dark
            ? "rgba(255, 255, 255, 0.02)"
            : "rgba(255, 255, 255, 0.48)";
      const solidBg = selected
        ? dark
          ? "#22252f"
          : "#ffffff"
        : hovered
          ? theme.colors.surface2
          : theme.colors.surface1;
      return {
        backgroundColor: bg,
        solidBackgroundColor: solidBg,
        borderColor: selected
          ? dark
            ? "rgba(129, 140, 248, 0.42)"
            : "rgba(99, 102, 241, 0.34)"
          : hovered
            ? dark
              ? "rgba(255, 255, 255, 0.10)"
              : "rgba(24, 24, 27, 0.10)"
            : dark
              ? "rgba(255, 255, 255, 0.06)"
              : "rgba(24, 24, 27, 0.06)",
        accentColor: theme.colors.foregroundMuted,
        barColor: dark ? "#818cf8" : "#6366f1",
      };
    }
  }
}

const COMET_KEYFRAMES_CSS = [
  "@keyframes paseoCompanionComet { from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; } }",
  "@keyframes paseoCompanionBreathe { 0%, 100% { border-color: rgba(37, 99, 235, 0.18); } 50% { border-color: rgba(14, 165, 233, 0.65); } }",
  "@keyframes paseoCompanionBreatheDark { 0%, 100% { border-color: rgba(96, 165, 250, 0.22); } 50% { border-color: rgba(125, 211, 252, 0.78); } }",
  `[${COMET_SVG_ATTR}] .pc-comet-seg { fill: none; stroke-linecap: round; animation: paseoCompanionComet var(--pc-dur, 3.2s) linear infinite; }`,
  `[${COMET_SVG_ATTR}] .pc-comet-bloom { fill: none; stroke-linecap: round; animation: paseoCompanionComet var(--pc-dur, 3.2s) linear infinite; }`,
  `html[${COMET_PAUSED_ATTR}="true"] [${COMET_SVG_ATTR}] .pc-comet-seg, html[${COMET_PAUSED_ATTR}="true"] [${COMET_SVG_ATTR}] .pc-comet-bloom { animation-play-state: paused !important; }`,
].join("\n");

let webVisibilityOwners = 0;
let webVisibilityCleanup: (() => void) | null = null;

function acquireWebCometVisibilityPause(doc: any): () => void {
  const root = doc?.documentElement;
  if (!root || typeof doc.addEventListener !== "function") return () => {};

  webVisibilityOwners += 1;
  if (!webVisibilityCleanup) {
    const syncPaused = () => {
      const hidden = Boolean(doc.hidden || doc.visibilityState === "hidden");
      if (hidden) {
        root.setAttribute?.(COMET_PAUSED_ATTR, "true");
      } else {
        root.removeAttribute?.(COMET_PAUSED_ATTR);
      }
    };
    syncPaused();
    doc.addEventListener("visibilitychange", syncPaused);
    webVisibilityCleanup = () => {
      doc.removeEventListener?.("visibilitychange", syncPaused);
      root.removeAttribute?.(COMET_PAUSED_ATTR);
    };
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    webVisibilityOwners = Math.max(0, webVisibilityOwners - 1);
    if (webVisibilityOwners === 0 && webVisibilityCleanup) {
      webVisibilityCleanup();
      webVisibilityCleanup = null;
    }
  };
}

let ownedCometStyleEl: any = null;

export function ensureCometKeyframesOnWeb(): boolean {
  const doc = (globalThis as unknown as { document?: any }).document;
  if (!doc?.head) return false;
  let style = doc.getElementById(COMET_STYLE_ID);
  if (!style) {
    style = doc.createElement("style");
    style.id = COMET_STYLE_ID;
    doc.head.appendChild(style);
  }
  ownedCometStyleEl = style;
  if (style.textContent !== COMET_KEYFRAMES_CSS) {
    style.textContent = COMET_KEYFRAMES_CSS;
  }
  return true;
}

/** Removes the global comet keyframes `<style>` on plugin unload if still owned by this bundle instance. */
export function cleanupCometStylesOnWeb(): void {
  const doc = (globalThis as unknown as { document?: any }).document;
  if (!doc || !ownedCometStyleEl) return;
  if (doc.getElementById(COMET_STYLE_ID) === ownedCometStyleEl) {
    ownedCometStyleEl.remove?.();
  }
  ownedCometStyleEl = null;
}

/**
 * Builds the Dual-Star Inverse-Alpha Silk v2 SVG perimeter overlay:
 * - Primary 0° Ice-Cyan arc (12 inverse-composited layers + dual-pass soft bloom)
 * - Counter-orbiting 180° Aurora-Violet echo arc (12 inverse-composited layers + soft violet bloom)
 */
export function buildCometSvgElement(
  doc: any,
  options: { rx: number; lenPct: number; durSec: number; dark: boolean; subtle?: boolean; insetPx?: number },
) {
  const NS = "http://www.w3.org/2000/svg";
  const effectiveDur = options.subtle ? +(options.durSec * 1.45).toFixed(2) : options.durSec;
  const opacityScale = options.subtle ? 0.62 : 1;
  const inset = options.insetPx ?? -1.5;
  const spanOffset = -inset * 2;
  const primaryLen = Math.max(28, Math.min(42, Math.round(options.lenPct * 0.86)));
  const echoLen = Math.max(22, Math.round(primaryLen * 0.76));

  const svg = doc.createElementNS(NS, "svg");
  svg.setAttribute(COMET_SVG_ATTR, options.subtle ? "subtle" : "1");
  svg.setAttribute("aria-hidden", "true");
  svg.style.position = "absolute";
  svg.style.inset = `${inset}px`;
  svg.style.width = spanOffset === 0 ? "100%" : `calc(100% + ${spanOffset}px)`;
  svg.style.height = spanOffset === 0 ? "100%" : `calc(100% + ${spanOffset}px)`;
  svg.style.pointerEvents = "none";
  svg.style.overflow = "visible";
  svg.style.setProperty("--pc-dur", `${effectiveDur}s`);

  const track = doc.createElementNS(NS, "rect");
  track.setAttribute("x", "0");
  track.setAttribute("y", "0");
  track.setAttribute("width", "100%");
  track.setAttribute("height", "100%");
  track.setAttribute("rx", String(options.rx));
  track.setAttribute("ry", String(options.rx));
  track.setAttribute("fill", "none");
  track.setAttribute("stroke", options.dark ? "rgba(125, 211, 252, 0.11)" : "rgba(99, 102, 241, 0.09)");
  track.setAttribute("stroke-width", "1.2");
  svg.appendChild(track);

  const appendSilkArc = (
    layers: readonly CometLayerSpec[],
    arcLen: number,
    phaseOffsetPct: number,
    arcOpacityMul: number,
    bloomColor: string,
  ) => {
    // Wide ambient bloom + tight inner glow underneath the crisp silk core
    if (!options.subtle) {
      for (const pass of [
        { scale: 0.66, width: 5.0, op: 0.30, blur: 3.8 },
        { scale: 0.36, width: 2.8, op: 0.44, blur: 1.5 },
      ]) {
        const bLen = +(arcLen * pass.scale).toFixed(2);
        const bGap = +(100 - bLen).toFixed(2);
        const bDelay = -(((arcLen - bLen + phaseOffsetPct) / 100) * effectiveDur);
        const bloom = doc.createElementNS(NS, "rect");
        bloom.setAttribute("class", "pc-comet-bloom");
        bloom.setAttribute("x", "0");
        bloom.setAttribute("y", "0");
        bloom.setAttribute("width", "100%");
        bloom.setAttribute("height", "100%");
        bloom.setAttribute("rx", String(options.rx));
        bloom.setAttribute("ry", String(options.rx));
        bloom.setAttribute("pathLength", "100");
        bloom.setAttribute("stroke", bloomColor);
        bloom.setAttribute(
          "stroke-opacity",
          String(+(pass.op * (options.dark ? 1.1 : 0.95) * arcOpacityMul * opacityScale).toFixed(3)),
        );
        bloom.setAttribute("stroke-width", String(pass.width));
        bloom.setAttribute("stroke-dasharray", `${bLen} ${bGap}`);
        bloom.style.animationDelay = `${bDelay.toFixed(3)}s`;
        bloom.style.filter = `blur(${pass.blur}px)`;
        svg.appendChild(bloom);
      }
    }

    for (const layer of layers) {
      const segLen = +(arcLen * layer.ratio).toFixed(2);
      const gap = +(100 - segLen).toFixed(2);
      const leadShift = arcLen - segLen + phaseOffsetPct;
      const delaySec = -((leadShift / 100) * effectiveDur);

      const rect = doc.createElementNS(NS, "rect");
      rect.setAttribute("class", "pc-comet-seg");
      rect.setAttribute("x", "0");
      rect.setAttribute("y", "0");
      rect.setAttribute("width", "100%");
      rect.setAttribute("height", "100%");
      rect.setAttribute("rx", String(options.rx));
      rect.setAttribute("ry", String(options.rx));
      rect.setAttribute("pathLength", "100");
      rect.setAttribute("stroke", options.dark ? layer.darkColor : layer.lightColor);
      rect.setAttribute(
        "stroke-opacity",
        String(+(layer.opacity * arcOpacityMul * opacityScale).toFixed(3)),
      );
      rect.setAttribute("stroke-width", String(layer.width));
      rect.setAttribute("stroke-dasharray", `${segLen} ${gap}`);
      rect.style.animationDelay = `${delaySec.toFixed(3)}s`;
      svg.appendChild(rect);
    }
  };

  // Primary 0° Ice-Cyan arc
  appendSilkArc(COMET_LAYERS, primaryLen, 0, 1, options.dark ? "#67e8f9" : "#0ea5e9");
  // Counter-orbiting 180° Aurora-Violet echo arc
  appendSilkArc(DUAL_ECHO_LAYERS, echoLen, 50, 0.72, options.dark ? "#c084fc" : "#8b5cf6");

  return svg;
}

const PERIMETER_STEPS = 64;

interface NativeRibbonSeg {
  readonly lag: number;
  readonly len: number;
  readonly thick: number;
  readonly opacity: number;
  readonly lightColor: string;
  readonly darkColor: string;
}

function buildNativeDualSilkSegments(): readonly NativeRibbonSeg[] {
  const segs: NativeRibbonSeg[] = [];
  const primaryLight = ["#06b6d4", "#0284c7", "#2563eb", "#3b82f6", "#6366f1"];
  const primaryDark = ["#ffffff", "#67e8f9", "#38bdf8", "#3b82f6", "#818cf8"];
  const echoLight = ["#0ea5e9", "#2563eb", "#6366f1", "#7c3aed", "#9333ea"];
  const echoDark = ["#f5f3ff", "#7dd3fc", "#818cf8", "#a78bfa", "#c084fc"];

  // Primary 0° arc (10 smooth tapered micro-capsules)
  for (let i = 0; i < 10; i += 1) {
    const t = i / 9; // 0 = head, 1 = tail
    const op = +(Math.pow(1 - t, 1.6) * 0.94 + 0.06).toFixed(3);
    const thick = +(2.1 - t * 1.05).toFixed(2);
    segs.push({
      lag: i,
      len: i === 0 ? 10 : 13,
      thick,
      opacity: op,
      lightColor: sampleStops(primaryLight, t),
      darkColor: sampleStops(primaryDark, t),
    });
  }

  // Opposite 180° Aurora-Violet echo arc (6 tapered micro-capsules starting at half perimeter)
  const oppositeOffset = PERIMETER_STEPS / 2;
  for (let i = 0; i < 6; i += 1) {
    const t = i / 5;
    const op = +((Math.pow(1 - t, 1.6) * 0.9 + 0.06) * 0.72).toFixed(3);
    const thick = +(1.85 - t * 0.9).toFixed(2);
    segs.push({
      lag: oppositeOffset + i,
      len: i === 0 ? 10 : 13,
      thick,
      opacity: op,
      lightColor: sampleStops(echoLight, t),
      darkColor: sampleStops(echoDark, t),
    });
  }

  return segs;
}

const NATIVE_RIBBON_SEGMENTS: readonly NativeRibbonSeg[] = buildNativeDualSilkSegments();

/**
 * True 60-120fps GPU-driven Dual-Star 180° rounded-rectangle perimeter silk ribbon for Android & iOS:
 * - Zero center fill (physically cannot cover card text)
 * - Exact trigonometric quarter-circle arcs & tangent angles at all 4 rounded corners
 * - Primary Ice-Cyan + opposite 180° Aurora-Violet echo glide smoothly at constant pixel speed
 */
const NativeTruePerimeterComet = memo(function NativeTruePerimeterComet({
  rx,
  durSec,
  effectMode,
  dark,
}: {
  rx: number;
  durSec: number;
  effectMode: RunningEffectMode;
  dark: boolean;
}) {
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const progress = useRef(new Animated.Value(0)).current;
  const subtle = effectMode === "subtle";
  const breathe = effectMode === "breathe";
  const cycleMs = Math.round((subtle ? durSec * 1.45 : breathe ? 2100 : durSec) * 1000);
  const opacityScale = subtle ? 0.62 : 1;

  useEffect(() => {
    const useNativeDriver = Platform.OS !== "web";
    let loop: Animated.CompositeAnimation | null = null;

    const startLoop = () => {
      if (loop) return;
      progress.setValue(0);
      loop = Animated.loop(
        Animated.timing(progress, {
          toValue: 1,
          duration: cycleMs,
          easing: Easing.linear,
          useNativeDriver,
        }),
      );
      loop.start();
    };

    const stopLoop = () => {
      if (!loop) return;
      loop.stop();
      loop = null;
    };

    if (!AppState.currentState || AppState.currentState === "active") {
      startLoop();
    }

    const subscription = AppState.addEventListener?.("change", (nextState) => {
      if (nextState === "active") {
        startLoop();
      } else {
        stopLoop();
      }
    });

    return () => {
      subscription?.remove?.();
      stopLoop();
    };
  }, [cycleMs, progress]);

  const samples = useMemo(
    () => (size.w > 0 && size.h > 0 ? sampleRoundedRectPerimeter(size.w, size.h, rx, PERIMETER_STEPS) : []),
    [rx, size.h, size.w],
  );

  const ribbonTracks = useMemo(() => {
    if (samples.length === 0 || breathe) return [];
    return NATIVE_RIBBON_SEGMENTS.map((seg) => {
      const track = buildShiftedTrack(samples, seg.lag, seg.len / 2, seg.thick / 2);
      return {
        seg,
        transform: [
          {
            translateX: progress.interpolate({
              inputRange: track.inputRange,
              outputRange: track.xs,
            }),
          },
          {
            translateY: progress.interpolate({
              inputRange: track.inputRange,
              outputRange: track.ys,
            }),
          },
          {
            rotate: progress.interpolate({
              inputRange: track.inputRange,
              outputRange: track.angles,
            }),
          },
        ],
      };
    });
  }, [breathe, progress, samples]);

  const breathOpacity = useMemo(
    () =>
      progress.interpolate({
        inputRange: [0, 0.5, 1],
        outputRange: [0.16, 0.78, 0.16],
      }),
    [progress],
  );

  if (breathe) {
    return (
      <Animated.View
        pointerEvents="none"
        style={[
          styles.hollowRing,
          {
            borderRadius: rx,
            borderColor: dark ? "#60a5fa" : "#2563eb",
            opacity: breathOpacity,
          },
        ]}
      />
    );
  }

  return (
    <View
      pointerEvents="none"
      onLayout={(e) => {
        const nw = Math.round(e.nativeEvent.layout.width);
        const nh = Math.round(e.nativeEvent.layout.height);
        if (nw !== size.w || nh !== size.h) setSize({ w: nw, h: nh });
      }}
      style={styles.perimeterHost}
    >
      {ribbonTracks.map(({ seg, transform }, idx) => (
        <Animated.View
          key={idx}
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: seg.len,
            height: seg.thick,
            borderRadius: seg.thick / 2,
            backgroundColor: dark ? seg.darkColor : seg.lightColor,
            opacity: +(seg.opacity * opacityScale).toFixed(3),
            transform,
          }}
        />
      ))}
    </View>
  );
});

/**
 * Unified card frame (Plan A Orthogonal Selection + Dual-Star Inverse-Alpha Silk v2):
 * - Running state renders Dual-Star Silk perimeter comet (SVG on Web, 64-step hollow ribbon on RN)
 * - Selected state renders a crisp 3px left accent bar + subtle elevation shadow without fighting status tints
 */
export const CometCardFrame = memo(function CometCardFrame({
  active,
  selected = false,
  barColor,
  rx = 10,
  lenPct = 42,
  durSec = 3.2,
  effectMode = "comet",
  platform,
  theme,
  backgroundColor,
  borderColor,
  style,
  innerStyle,
  children,
}: {
  active: boolean;
  selected?: boolean;
  barColor?: string;
  rx?: number;
  lenPct?: number;
  durSec?: number;
  effectMode?: RunningEffectMode;
  platform: "ios" | "android" | "web";
  theme: Theme;
  backgroundColor: string;
  solidBackgroundColor?: string;
  borderColor: string;
  style?: StyleProp<ViewStyle>;
  innerStyle?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const dark = isDarkTheme(theme);
  const selectedShadow = selected
    ? {
        shadowColor: active ? "#2563eb" : "#4f46e5",
        shadowOpacity: dark ? 0.34 : 0.09,
        shadowRadius: dark ? 9 : 6,
        shadowOffset: { width: 0, height: 1.5 },
      }
    : null;

  return (
    <View
      style={[
        {
          position: "relative",
          borderRadius: rx,
          borderWidth: 1.5,
          backgroundColor,
          borderColor:
            active && platform === "web" && effectMode !== "breathe"
              ? "transparent"
              : borderColor,
        },
        selectedShadow,
        style,
        innerStyle,
      ]}
    >
      <RunningCometOverlay
        active={active}
        rx={rx}
        lenPct={lenPct}
        durSec={durSec}
        effectMode={effectMode}
        platform={platform}
        theme={theme}
      />
      {selected ? (
        <View
          pointerEvents="none"
          style={[
            styles.selectedBar,
            { backgroundColor: barColor || (dark ? "#818cf8" : "#6366f1") },
          ]}
        />
      ) : null}
      {children}
    </View>
  );
});

/**
 * Renders the Dual-Star Inverse-Alpha Silk v2 SVG border comet on Web/Electron,
 * and the 100% hollow dual-ribbon perimeter comet on React Native (iOS/Android).
 */
export function RunningCometOverlay({
  active,
  rx = 10,
  lenPct = 42,
  durSec = 3.2,
  effectMode = "comet",
  platform,
  theme,
}: {
  active: boolean;
  rx?: number;
  lenPct?: number;
  durSec?: number;
  effectMode?: RunningEffectMode;
  platform: "ios" | "android" | "web";
  theme: Theme;
}) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const anchorId = `pc-comet-${reactId}`;
  const dark = isDarkTheme(theme);
  const useWebComet = platform === "web" && effectMode !== "breathe";

  useEffect(() => {
    if (!active || !useWebComet) return;
    const doc = (globalThis as unknown as { document?: any }).document;
    if (!doc || !ensureCometKeyframesOnWeb()) return;

    const host = doc.getElementById(anchorId)?.parentElement;
    if (!host) return;
    const prevPos = host.style.position;
    if (!prevPos || prevPos === "static") host.style.position = "relative";

    const existing = host.querySelector(`[${COMET_SVG_ATTR}]`);
    if (existing) existing.remove();

    const releaseVisibility = acquireWebCometVisibilityPause(doc);
    const svgEl = buildCometSvgElement(doc, {
      rx,
      lenPct,
      durSec,
      dark,
      subtle: effectMode === "subtle",
    });
    host.appendChild(svgEl);

    return () => {
      svgEl.remove();
      releaseVisibility();
    };
  }, [active, anchorId, dark, durSec, effectMode, lenPct, rx, useWebComet]);

  if (!active) return null;

  if (useWebComet) {
    return <View nativeID={anchorId} pointerEvents="none" style={styles.anchor} />;
  }

  return (
    <NativeTruePerimeterComet
      rx={rx}
      durSec={durSec}
      effectMode={effectMode}
      dark={dark}
    />
  );
}

const styles = StyleSheet.create({
  anchor: { position: "absolute", width: 0, height: 0, top: 0, left: 0 },
  selectedBar: {
    position: "absolute",
    left: 2.5,
    top: 7,
    bottom: 7,
    width: 2.5,
    borderRadius: 999,
    zIndex: 3,
  },
  perimeterHost: {
    position: "absolute",
    top: -0.75,
    right: -0.75,
    bottom: -0.75,
    left: -0.75,
    overflow: "visible",
  },
  hollowRing: {
    position: "absolute",
    top: -1.5,
    right: -1.5,
    bottom: -1.5,
    left: -1.5,
    borderWidth: 1.5,
    backgroundColor: "transparent",
  },
});
