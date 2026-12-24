import { useEffect, useId } from "react";
import type { PluginIcon } from "@getpaseo/plugin/client";
import { ComposerPill, Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Theme } from "../ui-kit";
import { blendOverSurface } from "./comet-math";
import {
  buildCometSvgElement,
  ensureCometKeyframesOnWeb,
  isDarkTheme,
  RunningCometOverlay,
  statusSurfaceColors,
} from "./comet-border";
import type { RunningEffectMode } from "./display-prefs";
import type { LiveStatusKey } from "./model";
import { acquireWebCometVisibilityPause, COMET_PAUSED_ATTR } from "./web-motion";
import { createWebStyleOwner } from "./web-style-owner";

const PILL_STYLE_ID = "paseo-companion-status-pill-styles";
const PILL_STATUS_ATTR = "data-pc-pill-status";
const PILL_EFFECT_ATTR = "data-pc-pill-effect";
const PILL_THEME_ATTR = "data-pc-pill-theme";
const PILL_COMET_ATTR = "data-paseo-comet-overlay";
const pillOwner = Symbol.for("paseo.prism.statusPill.owner");

export interface StatusPillPalette {
  readonly bg: string;
  readonly hoverBg: string;
  readonly border: string;
  readonly hoverBorder: string;
  readonly fg: string;
  readonly hoverFg: string;
}

export function statusPillPalette(status: LiveStatusKey, theme: Theme): StatusPillPalette {
  const dark = isDarkTheme(theme);
  const surface = statusSurfaceColors(status, theme);
  const base = theme.colors.surface0;
  const fallbackBase = dark ? "#141417" : "#ffffff";

  // Floating composer pills sit directly over scrolling chat messages, so their backgrounds
  // MUST be 100% opaque pre-blended hex colors to prevent message text bleeding through.
  switch (status) {
    case "running":
      return {
        bg: surface.solidBackgroundColor,
        hoverBg: dark
          ? blendOverSurface(base, 96, 165, 250, 0.21, fallbackBase)
          : blendOverSurface(base, 37, 99, 235, 0.14, fallbackBase),
        border: surface.borderColor,
        hoverBorder: dark ? "rgba(96, 165, 250, 0.36)" : "rgba(37, 99, 235, 0.32)",
        fg: surface.accentColor,
        hoverFg: dark ? "#93c5fd" : "#1e40af",
      };
    case "permission":
      return {
        bg: surface.solidBackgroundColor,
        hoverBg: dark
          ? blendOverSurface(base, 245, 158, 11, 0.22, fallbackBase)
          : blendOverSurface(base, 217, 119, 6, 0.16, fallbackBase),
        border: surface.borderColor,
        hoverBorder: dark ? "rgba(245, 158, 11, 0.38)" : "rgba(217, 119, 6, 0.36)",
        fg: surface.accentColor,
        hoverFg: surface.accentColor,
      };
    case "unread":
      return {
        bg: surface.solidBackgroundColor,
        hoverBg: dark
          ? blendOverSurface(base, 34, 197, 94, 0.20, fallbackBase)
          : blendOverSurface(base, 22, 163, 74, 0.15, fallbackBase),
        border: surface.borderColor,
        hoverBorder: dark ? "rgba(34, 197, 94, 0.36)" : "rgba(22, 163, 74, 0.34)",
        fg: surface.accentColor,
        hoverFg: surface.accentColor,
      };
    case "error":
      return {
        bg: surface.solidBackgroundColor,
        hoverBg: dark
          ? blendOverSurface(base, 248, 113, 113, 0.22, fallbackBase)
          : blendOverSurface(base, 220, 38, 38, 0.15, fallbackBase),
        border: surface.borderColor,
        hoverBorder: dark ? "rgba(248, 113, 113, 0.38)" : "rgba(220, 38, 38, 0.36)",
        fg: surface.accentColor,
        hoverFg: surface.accentColor,
      };
    default:
      return {
        bg: theme.colors.surface1,
        hoverBg: theme.colors.surface2,
        border: theme.colors.border,
        hoverBorder: theme.colors.border,
        fg: theme.colors.foregroundMuted,
        hoverFg: theme.colors.foreground,
      };
  }
}

const STATUS_PILL_WEB_CSS = `
[${PILL_STATUS_ATTR}] {
  position: relative !important;
  max-width: 260px !important;
  min-height: 32px !important;
  border-radius: 16px !important;
  background-color: var(--pc-pill-bg) !important;
  color: var(--pc-pill-fg) !important;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease !important;
}

/* Idle pills match Paseo's native Pill / ParentAgentPill chrome (1px border, surface1, 12px horizontal padding) */
[${PILL_STATUS_ATTR}="idle"] {
  border-width: 1px !important;
  gap: 6px !important;
  column-gap: 6px !important;
  padding-left: 12px !important;
  padding-right: 12px !important;
}

/* Active status pills: keep running at crisp 1px hairline to match Scheme 1B silk; warning/error/unread at 1.25px */
[${PILL_STATUS_ATTR}="running"] {
  border-width: 1px !important;
  gap: 5px !important;
  column-gap: 5px !important;
  padding-left: 10px !important;
  padding-right: 11px !important;
}

[${PILL_STATUS_ATTR}="permission"],
[${PILL_STATUS_ATTR}="unread"],
[${PILL_STATUS_ATTR}="error"] {
  border-width: 1.25px !important;
  gap: 5px !important;
  column-gap: 5px !important;
  padding-left: 10px !important;
  padding-right: 11px !important;
}

/* Keep !important off breathing running pills so CSS @keyframes can animate border-color freely */
[${PILL_STATUS_ATTR}="idle"],
[${PILL_STATUS_ATTR}="permission"],
[${PILL_STATUS_ATTR}="unread"],
[${PILL_STATUS_ATTR}="error"] {
  border-color: var(--pc-pill-border) !important;
}

[${PILL_STATUS_ATTR}] > div:first-child {
  width: 14px !important;
  height: 14px !important;
  overflow: visible !important;
}

[${PILL_STATUS_ATTR}] *,
[${PILL_STATUS_ATTR}] svg:not([${PILL_COMET_ATTR}]) {
  color: var(--pc-pill-fg) !important;
}

[${PILL_STATUS_ATTR}] svg:not([${PILL_COMET_ATTR}]) path,
[${PILL_STATUS_ATTR}] svg:not([${PILL_COMET_ATTR}]) circle,
[${PILL_STATUS_ATTR}] svg:not([${PILL_COMET_ATTR}]) rect,
[${PILL_STATUS_ATTR}] svg:not([${PILL_COMET_ATTR}]) line,
[${PILL_STATUS_ATTR}] svg:not([${PILL_COMET_ATTR}]) polyline,
[${PILL_STATUS_ATTR}] svg:not([${PILL_COMET_ATTR}]) polygon {
  stroke: var(--pc-pill-fg) !important;
}

[${PILL_STATUS_ATTR}]:hover,
[${PILL_STATUS_ATTR}][aria-expanded="true"] {
  background-color: var(--pc-pill-hover-bg) !important;
  color: var(--pc-pill-hover-fg) !important;
}

[${PILL_STATUS_ATTR}="idle"]:hover,
[${PILL_STATUS_ATTR}="idle"][aria-expanded="true"],
[${PILL_STATUS_ATTR}="permission"]:hover,
[${PILL_STATUS_ATTR}="permission"][aria-expanded="true"],
[${PILL_STATUS_ATTR}="unread"]:hover,
[${PILL_STATUS_ATTR}="unread"][aria-expanded="true"],
[${PILL_STATUS_ATTR}="error"]:hover,
[${PILL_STATUS_ATTR}="error"][aria-expanded="true"] {
  border-color: var(--pc-pill-hover-border) !important;
}

[${PILL_STATUS_ATTR}]:hover *,
[${PILL_STATUS_ATTR}][aria-expanded="true"] *,
[${PILL_STATUS_ATTR}]:hover svg:not([${PILL_COMET_ATTR}]),
[${PILL_STATUS_ATTR}][aria-expanded="true"] svg:not([${PILL_COMET_ATTR}]) {
  color: var(--pc-pill-hover-fg) !important;
}

[${PILL_STATUS_ATTR}]:hover svg:not([${PILL_COMET_ATTR}]) path,
[${PILL_STATUS_ATTR}]:hover svg:not([${PILL_COMET_ATTR}]) circle,
[${PILL_STATUS_ATTR}]:hover svg:not([${PILL_COMET_ATTR}]) rect,
[${PILL_STATUS_ATTR}]:hover svg:not([${PILL_COMET_ATTR}]) line,
[${PILL_STATUS_ATTR}]:hover svg:not([${PILL_COMET_ATTR}]) polyline,
[${PILL_STATUS_ATTR}]:hover svg:not([${PILL_COMET_ATTR}]) polygon,
[${PILL_STATUS_ATTR}][aria-expanded="true"] svg:not([${PILL_COMET_ATTR}]) path,
[${PILL_STATUS_ATTR}][aria-expanded="true"] svg:not([${PILL_COMET_ATTR}]) circle,
[${PILL_STATUS_ATTR}][aria-expanded="true"] svg:not([${PILL_COMET_ATTR}]) rect,
[${PILL_STATUS_ATTR}][aria-expanded="true"] svg:not([${PILL_COMET_ATTR}]) line,
[${PILL_STATUS_ATTR}][aria-expanded="true"] svg:not([${PILL_COMET_ATTR}]) polyline,
[${PILL_STATUS_ATTR}][aria-expanded="true"] svg:not([${PILL_COMET_ATTR}]) polygon {
  stroke: var(--pc-pill-hover-fg) !important;
}

[${PILL_STATUS_ATTR}="running"]:not([${PILL_EFFECT_ATTR}="breathe"]) {
  border-color: transparent !important;
  overflow: visible !important;
}

[${PILL_STATUS_ATTR}="running"]:not([${PILL_EFFECT_ATTR}="breathe"]):hover,
[${PILL_STATUS_ATTR}="running"]:not([${PILL_EFFECT_ATTR}="breathe"])[aria-expanded="true"] {
  border-color: transparent !important;
}

[${PILL_STATUS_ATTR}="running"][${PILL_EFFECT_ATTR}="breathe"][${PILL_THEME_ATTR}="light"] {
  animation: paseoCompanionBreathe 2.1s ease-in-out infinite !important;
}

[${PILL_STATUS_ATTR}="running"][${PILL_EFFECT_ATTR}="breathe"][${PILL_THEME_ATTR}="dark"] {
  animation: paseoCompanionBreatheDark 2.1s ease-in-out infinite !important;
}

html[${COMET_PAUSED_ATTR}="true"] [${PILL_STATUS_ATTR}="running"][${PILL_EFFECT_ATTR}="breathe"] {
  animation-play-state: paused !important;
}

@media (prefers-reduced-motion: reduce) {
  [${PILL_STATUS_ATTR}] { transition: none !important; }
  [${PILL_STATUS_ATTR}="running"][${PILL_EFFECT_ATTR}="breathe"][${PILL_THEME_ATTR}] {
    animation: none !important;
    border-color: var(--pc-pill-border) !important;
  }
}

[${PILL_STATUS_ATTR}="running"] div[dir="auto"],
[${PILL_STATUS_ATTR}="permission"] div[dir="auto"],
[${PILL_STATUS_ATTR}="unread"] div[dir="auto"],
[${PILL_STATUS_ATTR}="error"] div[dir="auto"] {
  font-weight: 500 !important;
}
`;

const pillStyles = createWebStyleOwner(PILL_STYLE_ID, STATUS_PILL_WEB_CSS);
export const ensurePillStylesOnWeb = pillStyles.ensure;
export const cleanupStatusPillStylesOnWeb = pillStyles.cleanup;

export interface StatusComposerPillProps {
  readonly icon: PluginIcon;
  readonly label: string;
  readonly title?: string;
  readonly status: LiveStatusKey;
  readonly platform: "ios" | "android" | "web";
  readonly theme: Theme;
  readonly disabled?: boolean;
  readonly lenPct?: number;
  readonly durSec?: number;
  readonly effectMode?: RunningEffectMode;
  readonly testID?: string;
  readonly onPress: () => void | Promise<void>;
}

/**
 * Unified composer pill implementing the soft-tinted status surface + 1B aurora hairline comet design:
 * - On Desktop/Web: wraps Paseo's native `ComposerPill` inside a `nativeID`-scoped wrapper so Paseo's
 *   exact per-pill Popover anchor & native Tooltip remain 100% intact, while applying hover-safe
 *   CSS-variable status styling + dual-star hairline SVG border comet (reused across re-renders without flicker)
 *   or light/dark breathing animation directly to that exact pill node.
 * - On Mobile (iOS/Android): renders a native React Native pill with full soft-tinted status colors,
 *   colored icon & label, and the 100% hollow dual-star perimeter comet (`RunningCometOverlay`)
 *   aligned over the 1px pill border.
 */
export function StatusComposerPill({
  icon,
  label,
  title,
  status,
  platform,
  theme,
  disabled = false,
  lenPct = 52,
  durSec = 2.8,
  effectMode = "comet",
  testID,
  onPress,
}: StatusComposerPillProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const wrapperId = `pc-status-pill-${reactId}`;
  const dark = isDarkTheme(theme);
  const palette = statusPillPalette(status, theme);

  useEffect(() => {
    if (platform !== "web") return;
    const doc = globalThis.document;
    if (!doc) return;
    ensurePillStylesOnWeb(doc);

    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const token = Symbol();
    let cleanup: (() => void) | undefined;

    function sync() {
      const wrapper = doc.getElementById(wrapperId);
      if (!wrapper) return false;
      const pillEl = wrapper.querySelector<HTMLElement & { [pillOwner]?: symbol }>(
        '[data-testid^="plugin-composer-pill-"], [role="button"], button',
      );
      if (!pillEl) return false;

      pillEl[pillOwner] = token;
      pillEl.setAttribute(PILL_STATUS_ATTR, status);
      pillEl.setAttribute(PILL_EFFECT_ATTR, effectMode);
      pillEl.setAttribute(PILL_THEME_ATTR, dark ? "dark" : "light");
      pillEl.style.setProperty("--pc-pill-bg", palette.bg);
      pillEl.style.setProperty("--pc-pill-hover-bg", palette.hoverBg);
      pillEl.style.setProperty("--pc-pill-border", palette.border);
      pillEl.style.setProperty("--pc-pill-hover-border", palette.hoverBorder);
      pillEl.style.setProperty("--pc-pill-fg", palette.fg);
      pillEl.style.setProperty("--pc-pill-hover-fg", palette.hoverFg);

      const running = status === "running" && ensureCometKeyframesOnWeb(doc);
      const release = running ? acquireWebCometVisibilityPause(doc) : undefined;
      const overlay: Element | null = running && effectMode !== "breathe"
        ? buildCometSvgElement(doc, { rx: 16, lenPct, durSec, dark, subtle: effectMode === "subtle", insetPx: 0 })
        : null;
      if (overlay) pillEl.appendChild(overlay);
      cleanup = () => {
        release?.();
        if (overlay?.parentElement === pillEl) overlay.remove();
        if (pillEl[pillOwner] !== token) return;
        delete pillEl[pillOwner];
        for (const attr of [PILL_STATUS_ATTR, PILL_EFFECT_ATTR, PILL_THEME_ATTR]) pillEl.removeAttribute(attr);
        for (const name of ["bg", "hover-bg", "border", "hover-border", "fg", "hover-fg"]) {
          pillEl.style.removeProperty(`--pc-pill-${name}`);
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
  }, [
    dark,
    durSec,
    effectMode,
    lenPct,
    palette.bg,
    palette.border,
    palette.fg,
    palette.hoverBg,
    palette.hoverBorder,
    palette.hoverFg,
    platform,
    status,
    wrapperId,
  ]);

  if (platform === "web") {
    return (
      <View nativeID={wrapperId} style={styles.webWrapper}>
        <ComposerPill
          icon={icon}
          label={label}
          title={title}
          disabled={disabled}
          onPress={onPress}
        />
      </View>
    );
  }

  const isIdle = status === "idle";
  const isRunning = status === "running";
  const nativeBorderWidth = isIdle || isRunning ? 1 : 1.25;
  const labelFontSize = theme.fontSize?.sm ?? 13;

  return (
    <View style={styles.nativeShell}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title || label}
        disabled={disabled}
        onPress={() => {
          void onPress();
        }}
        testID={testID}
        style={({ pressed }) => [
          styles.nativePill,
          {
            backgroundColor: pressed ? palette.hoverBg : palette.bg,
            borderColor: palette.border,
            borderWidth: nativeBorderWidth,
            paddingHorizontal: 10,
            gap: isIdle ? 5 : 4.5,
            opacity: disabled ? 0.55 : pressed ? 0.88 : 1,
          },
        ]}
      >
        <RunningCometOverlay
          active={isRunning}
          rx={16}
          lenPct={lenPct}
          durSec={durSec}
          effectMode={effectMode}
          platform={platform}
          theme={theme}
          insetPx={-0.5}
        />
        <Icon icon={icon} size={14} color={palette.fg} />
        <Text
          numberOfLines={1}
          style={[
            styles.nativeLabel,
            {
              color: palette.fg,
              fontSize: labelFontSize,
              fontWeight: isIdle ? "400" : "500",
            },
          ]}
        >
          {label}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  webWrapper: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  nativeShell: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  nativePill: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    minHeight: 32,
    maxWidth: 260,
    paddingVertical: 4,
    borderRadius: 16,
  },
  nativeLabel: {
    flexShrink: 1,
  },
});
