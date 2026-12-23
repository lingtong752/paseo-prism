export interface PaseoThemeColorsLike {
  readonly surface0: string;
  readonly surface1: string;
  readonly surface2: string;
  readonly foreground: string;
  readonly foregroundMuted: string;
  readonly border: string;
  readonly accent: string;
  readonly accentForeground: string;
  readonly statusSuccess: string;
  readonly statusWarning: string;
  readonly statusDanger: string;
}

export interface PaseoThemeLike {
  readonly mode?: "light" | "dark" | string;
  readonly colors: PaseoThemeColorsLike;
}

function isDarkHex(color: string): boolean {
  const trimmed = color.trim();
  let r: number;
  let g: number;
  let b: number;

  const rgbMatch = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)/i.exec(trimmed);
  if (rgbMatch) {
    r = Number(rgbMatch[1]);
    g = Number(rgbMatch[2]);
    b = Number(rgbMatch[3]);
  } else {
    const clean = trimmed.replace(/^#/, "");
    if (clean.length !== 6 && clean.length !== 3) return false;
    const full =
      clean.length === 3
        ? clean
            .split("")
            .map((c) => c + c)
            .join("")
        : clean;
    r = Number.parseInt(full.slice(0, 2), 16);
    g = Number.parseInt(full.slice(2, 4), 16);
    b = Number.parseInt(full.slice(4, 6), 16);
  }

  if ([r, g, b].some(Number.isNaN)) return false;
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance < 0.5;
}

export function buildThemeVars(theme: PaseoThemeLike): Record<string, string> {
  const dark = theme.mode === "dark" || (theme.mode !== "light" && isDarkHex(theme.colors.surface0));
  return {
    "--paseo-scheme": dark ? "dark" : "light",
    "--paseo-bg": theme.colors.surface0,
    "--paseo-surface": theme.colors.surface1,
    "--paseo-surface-2": theme.colors.surface2,
    "--paseo-text": theme.colors.foreground,
    "--paseo-muted": theme.colors.foregroundMuted,
    "--paseo-border": theme.colors.border,
    "--paseo-accent": theme.colors.accent,
    "--paseo-accent-fg": theme.colors.accentForeground,
    "--paseo-success": theme.colors.statusSuccess,
    "--paseo-warning": theme.colors.statusWarning,
    "--paseo-danger": theme.colors.statusDanger,
  };
}

export function wrapThemedVisualHtml(rawHtml: string, theme: PaseoThemeLike): string {
  const vars = buildThemeVars(theme);
  const scheme = vars["--paseo-scheme"];
  const cssVars = Object.entries(vars)
    .filter(([key]) => key !== "--paseo-scheme")
    .map(([key, value]) => `  ${key}: ${value};`)
    .join("\n");

  const baseStyles = `<style data-paseo-visual-theme>
:root {
  color-scheme: ${scheme};
${cssVars}
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--paseo-bg);
  color: var(--paseo-text);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", Roboto, sans-serif;
  font-size: 13px;
  line-height: 1.5;
}
body { padding: 12px; }
svg, img, canvas { max-width: 100%; height: auto; }
table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
th, td { padding: 7px 9px; border-bottom: 1px solid var(--paseo-border); text-align: left; }
th { color: var(--paseo-muted); font-weight: 600; background: var(--paseo-surface); }
code, pre {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
  background: var(--paseo-surface);
  border-radius: 5px;
}
code { padding: 1px 5px; font-size: 12px; }
pre { padding: 9px 11px; overflow-x: auto; border: 1px solid var(--paseo-border); }
</style>
<script>
(function () {
  var VAR_RE = /^--paseo-[a-z0-9-]+$/i;
  window.addEventListener("message", function (event) {
    if (event.source && event.source !== window.parent) return;
    var msg = event && event.data;
    if (!msg || msg.type !== "paseo-theme" || !msg.vars || typeof msg.vars !== "object") return;
    var root = document.documentElement;
    if (msg.vars["--paseo-scheme"] === "dark" || msg.vars["--paseo-scheme"] === "light") {
      root.style.colorScheme = msg.vars["--paseo-scheme"];
    }
    Object.keys(msg.vars).forEach(function (key) {
      if (key !== "--paseo-scheme" && VAR_RE.test(key) && typeof msg.vars[key] === "string") {
        root.style.setProperty(key, msg.vars[key]);
      }
    });
  });
  function notifyReady() {
    try {
      if (window.parent) {
        window.parent.postMessage({ type: "paseo-visual-ready" }, "*");
      }
    } catch (_) {}
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", notifyReady, { once: true });
  } else {
    notifyReady();
  }
})();
</script>`;

  const trimmed = rawHtml.trim();
  const isFullDoc = /^(?:<!doctype\b|<html[\s>])/i.test(trimmed);
  if (isFullDoc && /<head[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<head([^>]*)>/i, (match) => `${match}\n${baseStyles}`);
  }
  if (isFullDoc && /<html[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<html([^>]*)>/i, (match) => `${match}<head>${baseStyles}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8" />${baseStyles}</head><body>${trimmed}</body></html>`;
}
