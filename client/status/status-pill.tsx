import { useEffect, useId, useRef } from "react";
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

const PILL_STYLE_ID = "paseo-companion-status-pill-styles";
const PILL_STATUS_ATTR = "data-pc-pill-status";
const PILL_EFFECT_ATTR = "data-pc-pill-effect";
const PILL_THEME_ATTR = "data-pc-pill-theme";
const PILL_COMET_ATTR = "data-paseo-comet-overlay";
const PILL_COMET_SIG_ATTR = "data-pc-comet-sig";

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

/* Active status pills step up to 1.5px tinted border / running comet */
[${PILL_STATUS_ATTR}="running"],
[${PILL_STATUS_ATTR}="permission"],
[${PILL_STATUS_ATTR}="unread"],
[${PILL_STATUS_ATTR}="error"] {
  border-width: 1.5px !important;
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
  animation: paseoCompanionBreathe 2.0s ease-in-out infinite !important;
}

[${PILL_STATUS_ATTR}="running"][${PILL_EFFECT_ATTR}="breathe"][${PILL_THEME_ATTR}="dark"] {
  animation: paseoCompanionBreatheDark 2.0s ease-in-out infinite !important;
}

[${PILL_STATUS_ATTR}="running"] div[dir="auto"],
[${PILL_STATUS_ATTR}="permission"] div[dir="auto"],
[${PILL_STATUS_ATTR}="unread"] div[dir="auto"],
[${PILL_STATUS_ATTR}="error"] div[dir="auto"] {
  font-weight: 500 !important;
}
`;

let ownedPillStyleEl: any = null;

function ensurePillStylesOnWeb(doc: any): boolean {
  if (!doc?.head) return false;
  let styleEl = doc.getElementById(PILL_STYLE_ID);
  if (!styleEl) {
    styleEl = doc.createElement("style");
    styleEl.id = PILL_STYLE_ID;
    styleEl.textContent = STATUS_PILL_WEB_CSS;
    doc.head.appendChild(styleEl);
  } else if (styleEl.textContent !== STATUS_PILL_WEB_CSS) {
    styleEl.textContent = STATUS_PILL_WEB_CSS;
  }
  ownedPillStyleEl = styleEl;
  return true;
}

/** Removes the global status-pill `<style>` on plugin unload if still owned by this bundle instance. */
export function cleanupStatusPillStylesOnWeb(): void {
  const doc = (globalThis as unknown as { document?: any }).document;
  if (!doc || !ownedPillStyleEl) return;
  if (doc.getElementById(PILL_STYLE_ID) === ownedPillStyleEl) {
    ownedPillStyleEl.remove?.();
  }
  ownedPillStyleEl = null;
}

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
 * Unified composer pill implementing the soft-tinted status surface + gradient comet design:
 * - On Desktop/Web: wraps Paseo's native `ComposerPill` inside a `nativeID`-scoped wrapper so Paseo's
 *   exact per-pill Popover anchor & native Tooltip remain 100% intact, while applying hover-safe
 *   CSS-variable status styling + 9-layer SVG border comet (reused across re-renders without flicker)
 *   or light/dark breathing animation directly to that exact pill node.
 * - On Mobile (iOS/Android): renders a native React Native pill with full soft-tinted status colors,
 *   colored icon & label, and the 100% hollow 4-phase clockwise rounded-border wave (`RunningCometOverlay`)
 *   aligned pixel-for-pixel over the 1.5px pill border.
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
  durSec = 2.4,
  effectMode = "comet",
  testID,
  onPress,
}: StatusComposerPillProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const wrapperId = `pc-status-pill-${reactId}`;
  const dark = isDarkTheme(theme);
  const palette = statusPillPalette(status, theme);
  const appliedElRef = useRef<any>(null);

  useEffect(() => {
    if (platform !== "web") return;
    const doc = (globalThis as unknown as { document?: any }).document;
    if (!doc) return;
    ensurePillStylesOnWeb(doc);

    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const cometSig = `${lenPct}|${durSec}|${dark ? "d" : "l"}|${effectMode}`;

    function sync() {
      const wrapper = doc.getElementById(wrapperId);
      if (!wrapper) return false;
      const pillEl = wrapper.querySelector(
        '[data-testid^="plugin-composer-pill-"], [role="button"], button',
      );
      if (!pillEl) return false;

      appliedElRef.current = pillEl;
      pillEl.setAttribute(PILL_STATUS_ATTR, status);
      pillEl.setAttribute(PILL_EFFECT_ATTR, effectMode);
      pillEl.setAttribute(PILL_THEME_ATTR, dark ? "dark" : "light");
      pillEl.style.setProperty("--pc-pill-bg", palette.bg);
      pillEl.style.setProperty("--pc-pill-hover-bg", palette.hoverBg);
      pillEl.style.setProperty("--pc-pill-border", palette.border);
      pillEl.style.setProperty("--pc-pill-hover-border", palette.hoverBorder);
      pillEl.style.setProperty("--pc-pill-fg", palette.fg);
      pillEl.style.setProperty("--pc-pill-hover-fg", palette.hoverFg);

      const existingSvg = pillEl.querySelector(`[${PILL_COMET_ATTR}]`);
      const wantsComet = status === "running" && effectMode !== "breathe";

      if (wantsComet && ensureCometKeyframesOnWeb()) {
        if (!existingSvg || existingSvg.getAttribute(PILL_COMET_SIG_ATTR) !== cometSig) {
          existingSvg?.remove();
          const cometEl = buildCometSvgElement(doc, {
            rx: 16,
            lenPct,
            durSec,
            dark,
            subtle: effectMode === "subtle",
            insetPx: 0,
          });
          cometEl.setAttribute(PILL_COMET_SIG_ATTR, cometSig);
          pillEl.appendChild(cometEl);
        }
      } else {
        existingSvg?.remove();
      }
      return true;
    }

    if (!sync()) {
      retryTimer = setTimeout(() => {
        sync();
      }, 16);
    }

    return () => {
      if (retryTimer) clearTimeout(retryTimer);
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

  // Only tear down DOM attributes & comet SVG on actual unmount.
  useEffect(() => {
    return () => {
      const appliedEl = appliedElRef.current;
      if (!appliedEl) return;
      appliedEl.querySelector?.(`[${PILL_COMET_ATTR}]`)?.remove?.();
      appliedEl.removeAttribute?.(PILL_STATUS_ATTR);
      appliedEl.removeAttribute?.(PILL_EFFECT_ATTR);
      appliedEl.removeAttribute?.(PILL_THEME_ATTR);
      appliedEl.style?.removeProperty?.("--pc-pill-bg");
      appliedEl.style?.removeProperty?.("--pc-pill-hover-bg");
      appliedEl.style?.removeProperty?.("--pc-pill-border");
      appliedEl.style?.removeProperty?.("--pc-pill-hover-border");
      appliedEl.style?.removeProperty?.("--pc-pill-fg");
      appliedEl.style?.removeProperty?.("--pc-pill-hover-fg");
      appliedElRef.current = null;
    };
  }, []);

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
            borderWidth: isIdle ? 1 : 1.5,
            paddingHorizontal: isIdle ? 12 : 11,
            gap: isIdle ? 6 : 5,
            opacity: disabled ? 0.55 : pressed ? 0.88 : 1,
          },
        ]}
      >
        <RunningCometOverlay
          active={status === "running"}
          rx={16}
          lenPct={lenPct}
          durSec={durSec}
          effectMode={effectMode}
          platform={platform}
          theme={theme}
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
