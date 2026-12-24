import { memo, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  AccessibilityInfo,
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
  buildNativeTrailTracks,
  buildShiftedTrack,
  computeNativeCometSegmentLengths,
  nativeCometSteps,
  parseColorRgb,
  sampleRoundedRectPerimeter,
} from "./comet-math";
import type { RunningEffectMode } from "./display-prefs";
import type { LiveStatusKey } from "./model";
import { acquireWebCometVisibilityPause, attachWebOverlay, COMET_PAUSED_ATTR } from "./web-motion";
import { createWebStyleOwner } from "./web-style-owner";

const COMET_STYLE_ID = "paseo-companion-comet-keyframes";
const COMET_SVG_ATTR = "data-paseo-comet-overlay";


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
 * Mathematically exact inverse alpha-compositing silk generator (1B Aurora Hairline):
 * solves layer alpha `a_i` so cumulative opacity along the arc follows a smooth `u^1.98`
 * taper from a luminous hairline tip to a gossamer tail without banding.
 */
function buildInverseAlphaSilkLayers(
  lightStops: readonly string[],
  darkStops: readonly string[],
  steps = 12,
  headWidth = 0.95,
  tailScale = 0.45,
): readonly CometLayerSpec[] {
  const out: CometLayerSpec[] = [];
  let prevTarget = 0;
  for (let i = 0; i < steps; i += 1) {
    const u = (i + 1) / steps;
    const target = 0.03 + Math.pow(u, 1.98) * 0.93;
    const layerAlpha = Math.max(
      0.025,
      Math.min(0.95, (target - prevTarget) / Math.max(0.035, 1 - prevTarget)),
    );
    prevTarget = target;

    const tailFrac = i / (steps - 1);
    const ratio = +Math.pow(1 - tailFrac * 0.90, 1.16).toFixed(4);
    const width = +(headWidth * (tailScale + (1 - tailScale) * tailFrac)).toFixed(2);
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
 * Primary 0° Aurora Hairline Silk Arc (Scheme 1B · 0.95px head -> 0.43px tail):
 * calm cyan-cobalt-indigo gradient on light mode, luminous sky-ice on dark mode.
 */
export const COMET_LAYERS: readonly CometLayerSpec[] = buildInverseAlphaSilkLayers(
  ["#818cf8", "#3b82f6", "#2563eb", "#0ea5e9", "#06b6d4"],
  ["#818cf8", "#60a5fa", "#38bdf8", "#67e8f9", "#f0f9ff"],
  12,
  0.95,
  0.45,
);

/** Counter-orbiting 180° Aurora-Indigo Echo Arc (0.75px head -> 0.34px tail). */
const DUAL_ECHO_LAYERS: readonly CometLayerSpec[] = buildInverseAlphaSilkLayers(
  ["#c4b5fd", "#a5b4fc", "#818cf8", "#60a5fa", "#38bdf8"],
  ["#a78bfa", "#818cf8", "#93c5fd", "#bae6fd", "#eef2ff"],
  12,
  0.75,
  0.45,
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
  `[${COMET_SVG_ATTR}] .pc-comet-seg { fill: none; stroke-linecap: round; animation: paseoCompanionComet var(--pc-dur, 2.8s) linear infinite; }`,
  `html[${COMET_PAUSED_ATTR}="true"] [${COMET_SVG_ATTR}] .pc-comet-seg { animation-play-state: paused !important; }`,
  // Older hosts in the same window still render bloom rectangles.
  `[${COMET_SVG_ATTR}] .pc-comet-bloom { fill: none; stroke-linecap: round; animation: paseoCompanionComet var(--pc-dur, 2.8s) linear infinite; }`,
  `html[${COMET_PAUSED_ATTR}="true"] [${COMET_SVG_ATTR}] .pc-comet-bloom { animation-play-state: paused !important; }`,
  `[data-pc-breathe] { animation: paseoCompanionBreathe 2.1s ease-in-out infinite; }`,
  `[data-pc-breathe="dark"] { animation-name: paseoCompanionBreatheDark; }`,
  `html[${COMET_PAUSED_ATTR}="true"] [data-pc-breathe] { animation-play-state: paused !important; }`,
  `@media (prefers-reduced-motion: reduce) {
    [${COMET_SVG_ATTR}] .pc-comet-seg, [${COMET_SVG_ATTR}] .pc-comet-bloom { animation: none !important; display: none; }
    [${COMET_SVG_ATTR}] > rect:first-child { stroke: #3b82f6; stroke-opacity: 0.65; }
    [data-pc-breathe] { animation: none !important; }
  }`,
].join("\n");

const cometStyles = createWebStyleOwner(COMET_STYLE_ID, COMET_KEYFRAMES_CSS);

export function ensureCometKeyframesOnWeb(doc: Document = globalThis.document): boolean {
  return cometStyles.ensure(doc);
}

export const cleanupCometStylesOnWeb = cometStyles.cleanup;

// The host is measured on the stroke centerline. Its size and the radius
// are both relative to that line, including on the 1px composer pill.
function centerlineRadius(rx: number, insetPx: number) {
  return Math.max(0, rx - Math.abs(insetPx));
}

/**
 * Builds the Dual-Star Aurora Hairline (1B) SVG perimeter overlay:
 * - Primary 0° Aurora-Indigo arc (12 inverse-composited hairline layers, 0.95px -> 0.43px)
 * - Counter-orbiting 180° Violet-Blue echo arc (12 inverse-composited hairline layers, 0.75px -> 0.34px)
 */
export function buildCometSvgElement(
  doc: any,
  options: { rx: number; lenPct: number; durSec: number; dark: boolean; subtle?: boolean; insetPx?: number },
) {
  const NS = "http://www.w3.org/2000/svg";
  const effectiveDur = options.subtle ? +(options.durSec * 1.45).toFixed(2) : options.durSec;
  const opacityScale = options.subtle ? 0.62 : 1;
  const inset = options.insetPx ?? -0.75;
  const radius = String(centerlineRadius(options.rx, inset));
  const span = inset === 0 ? "100%" : `calc(100% ${inset < 0 ? "+" : "-"} ${2 * Math.abs(inset)}px)`;
  const primaryLen = Math.max(30, Math.min(40, Math.round(options.lenPct * 0.70)));
  const echoLen = Math.max(22, Math.round(primaryLen * 0.72));

  const svg = doc.createElementNS(NS, "svg");
  svg.setAttribute(COMET_SVG_ATTR, options.subtle ? "subtle" : "1");
  svg.setAttribute("aria-hidden", "true");
  svg.style.position = "absolute";
  svg.style.inset = `${inset}px`;
  svg.style.width = span;
  svg.style.height = span;
  svg.style.pointerEvents = "none";
  svg.style.overflow = "visible";
  svg.style.setProperty("--pc-dur", `${effectiveDur}s`);

  const track = doc.createElementNS(NS, "rect");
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
    layers: readonly CometLayerSpec[],
    arcLen: number,
    phaseOffsetPct: number,
    arcOpacityMul: number,
  ) => {
    for (const layer of layers) {
      const segLen = +(arcLen * layer.ratio).toFixed(2);
      const gap = +(100 - segLen).toFixed(2);
      const leadShift = arcLen - segLen + phaseOffsetPct;
      const delaySec = -((leadShift / 100) * effectiveDur);

      const rect = doc.createElementNS(NS, "rect");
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

  // Primary 0° Aurora Hairline arc (36%)
  appendSilkArc(COMET_LAYERS, primaryLen, 0, 1);
  // Counter-orbiting 180° Aurora-Indigo echo arc (26%)
  appendSilkArc(DUAL_ECHO_LAYERS, echoLen, 50 + primaryLen - echoLen, 0.72);

  return svg;
}

// Share a single native preference subscription. Stay still until the first read.
const motionListeners = new Set<() => void>();
let reduceMotion = true;
let stopMotion: (() => void) | undefined;
function subscribeMotion(listener: () => void) {
  motionListeners.add(listener);
  if (!stopMotion) {
    let stale = false;
    const update = (value: boolean) => {
      reduceMotion = value;
      for (const notify of motionListeners) notify();
    };
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (value) => {
      stale = true;
      update(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => {
      if (!stale) update(value);
    }).catch(() => {});
    stopMotion = () => {
      stale = true;
      subscription.remove();
      reduceMotion = true;
      stopMotion = undefined;
    };
  }
  return () => {
    motionListeners.delete(listener);
    if (!motionListeners.size) stopMotion?.();
  };
}

function NativeMotionOverlay(props: Parameters<typeof NativeTruePerimeterComet>[0]) {
  const reduced = useSyncExternalStore(subscribeMotion, () => reduceMotion, () => true);
  return reduced ? null : <NativeTruePerimeterComet {...props} />;
}

function buildNativeDualSilkTracks(w: number, h: number, radius: number) {
  const steps = nativeCometSteps(w, h, radius);
  const samples = sampleRoundedRectPerimeter(w, h, radius, steps);
  const { headLen } = computeNativeCometSegmentLengths(w, h, radius, steps);
  // Scheme 1B Aurora Hairline stops (head -> tail)
  const primaryLight = ["#06b6d4", "#0ea5e9", "#2563eb", "#3b82f6", "#818cf8"];
  const primaryDark = ["#f0f9ff", "#67e8f9", "#38bdf8", "#60a5fa", "#818cf8"];
  const echoLight = ["#38bdf8", "#60a5fa", "#818cf8", "#a5b4fc", "#c4b5fd"];
  const echoDark = ["#eef2ff", "#bae6fd", "#93c5fd", "#818cf8", "#a78bfa"];

  return [false, true].flatMap((echo) => {
    const head = buildShiftedTrack(samples, echo ? steps / 2 : 0, 0, 0, true);
    const trail = buildNativeTrailTracks(w, h, radius, echo);
    const fade = (lag: number) =>
      (Math.pow(1 - lag, 1.98) * (echo ? 0.9 : 0.94) + 0.025) * (echo ? 0.72 : 1);
    return [{ ...head, lengths: null, lags: null }, ...trail].map((track, i) => {
      const t = i / trail.length;
      // Uniformly spaced pill segments have constant opacity. Avoid a
      // native interpolation node for each of those segments.
      const { lags } = track;
      const opacity = lags && lags.some((lag) => Math.abs(lag - lags[0]) > 1e-6)
        ? lags.map(fade)
        : fade(lags?.[0] ?? 0);
      return {
        ...track,
        headLen,
        thick: echo ? 0.85 - t * 0.42 : 1.05 - t * 0.55,
        opacity,
        lightColor: sampleStops(echo ? echoLight : primaryLight, t),
        darkColor: sampleStops(echo ? echoDark : primaryDark, t),
      };
    });
  });
}

// Preserve fractional layout dimensions for the measured pivot. Scale in local
// axes, then rotate around the center and translate.
const SEGMENT_WIDTH = 4;
const SEGMENT_HEIGHT = 1;

// Hollow dual-star ribbon. Only the native driver advances the tracks.
const NativeTruePerimeterComet = memo(function NativeTruePerimeterComet({
  rx,
  durSec,
  effectMode,
  dark,
  insetPx = -0.75,
}: {
  rx: number;
  durSec: number;
  effectMode: RunningEffectMode;
  dark: boolean;
  insetPx?: number;
}) {
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const progress = useRef(new Animated.Value(0)).current;
  const subtle = effectMode === "subtle";
  const breathe = effectMode === "breathe";
  const cycleMs = breathe ? 2100 : Math.round((subtle ? durSec * 1.45 : durSec) * 1000);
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
          isInteraction: false,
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

  const radius = centerlineRadius(rx, insetPx);
  const ribbonTracks = useMemo(() => {
    if (breathe || size.w <= 0 || size.h <= 0) return [];
    return buildNativeDualSilkTracks(size.w, size.h, radius).map((seg) => {
      const interpolate = (outputRange: number[]) =>
        progress.interpolate({ inputRange: seg.inputRange, outputRange });
      const scaleX = seg.lengths
        ? interpolate(seg.lengths.map((len) => len / SEGMENT_WIDTH))
        : seg.headLen / SEGMENT_WIDTH;
      return {
        head: !seg.lengths,
        lightColor: seg.lightColor,
        darkColor: seg.darkColor,
        opacity: typeof seg.opacity === "number"
          ? seg.opacity * opacityScale
          : interpolate(seg.opacity.map((alpha) => alpha * opacityScale)),
        transform: [
          { translateX: interpolate(seg.xs.map((x) => x - SEGMENT_WIDTH / 2)) },
          { translateY: interpolate(seg.ys.map((y) => y - SEGMENT_HEIGHT / 2)) },
          { rotate: progress.interpolate({ inputRange: seg.inputRange, outputRange: seg.angles }) },
          { scaleX },
          { scaleY: seg.thick / SEGMENT_HEIGHT },
        ],
      };
    });
  }, [breathe, opacityScale, progress, radius, size.h, size.w]);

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
            top: insetPx,
            right: insetPx,
            bottom: insetPx,
            left: insetPx,
            borderWidth: Math.abs(insetPx) <= 0.6 ? 1 : 1.5,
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
        const { width: nw, height: nh } = e.nativeEvent.layout;
        if (nw !== size.w || nh !== size.h) setSize({ w: nw, h: nh });
      }}
      style={[
        styles.perimeterHost,
        { top: insetPx, right: insetPx, bottom: insetPx, left: insetPx },
      ]}
    >
      {ribbonTracks.map(({ head, darkColor, lightColor, opacity, transform }, idx) => (
        <Animated.View
          key={idx}
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: SEGMENT_WIDTH,
            height: SEGMENT_HEIGHT,
            borderRadius: head ? SEGMENT_HEIGHT / 2 : 0,
            backgroundColor: dark ? darkColor : lightColor,
            opacity,
            transform,
          }}
        />
      ))}
    </View>
  );
});

/**
 * Unified card frame (Plan A Orthogonal Selection + Dual-Star Inverse-Alpha Silk v2):
 * - Running state renders Dual-Star Silk perimeter comet (SVG on Web, adaptive hollow ribbon on RN)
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
  lenPct = 52,
  durSec = 2.8,
  effectMode = "comet",
  platform,
  theme,
  insetPx = -0.75,
}: {
  active: boolean;
  rx?: number;
  lenPct?: number;
  durSec?: number;
  effectMode?: RunningEffectMode;
  platform: "ios" | "android" | "web";
  theme: Theme;
  insetPx?: number;
}) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const anchorId = `pc-comet-${reactId}`;
  const dark = isDarkTheme(theme);
  const useWebComet = platform === "web";

  useEffect(() => {
    if (!active || !useWebComet) return;
    const doc = globalThis.document;
    const host = doc?.getElementById(anchorId)?.parentElement;
    if (!host || !ensureCometKeyframesOnWeb(doc)) return;
    let overlay: Element;
    if (effectMode === "breathe") {
      const ring = doc.createElement("div");
      ring.setAttribute("aria-hidden", "true");
      ring.setAttribute("data-pc-breathe", dark ? "dark" : "light");
      Object.assign(ring.style, {
        position: "absolute", inset: `${insetPx}px`, pointerEvents: "none",
        borderRadius: `${rx}px`, border: `1.5px solid ${dark ? "#60a5fa" : "#2563eb"}`,
      });
      overlay = ring;
    } else {
      overlay = buildCometSvgElement(doc, { rx, lenPct, durSec, dark, subtle: effectMode === "subtle", insetPx });
    }
    const detach = attachWebOverlay(host, overlay);
    const release = acquireWebCometVisibilityPause(doc);
    return () => {
      detach();
      release();
    };
  }, [active, anchorId, dark, durSec, effectMode, insetPx, lenPct, rx, useWebComet]);

  if (!active) return null;

  if (useWebComet) {
    return <View nativeID={anchorId} pointerEvents="none" style={styles.anchor} />;
  }

  return (
    <NativeMotionOverlay
      rx={rx}
      durSec={durSec}
      effectMode={effectMode}
      dark={dark}
      insetPx={insetPx}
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
