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

/**
 * Pure script body injected into every themed visual card.
 * Handles:
 * 1) Live Paseo light/dark theme variable synchronization over `postMessage`.
 * 2) Automatic viewport-width fit: keeps crisp 1:1 layout when content fits, and
 *    proportionally scales down horizontally overflowing content inside `[data-paseo-fit-box]`
 *    while reporting the exact scaled height so Paseo's `HtmlFrame` never clips left/right or bottom.
 */
export const VISUAL_RUNTIME_SCRIPT = `(function () {
  var VAR_RE = /^--paseo-[a-z0-9-]+$/i;
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, LINK: 1, META: 1, TITLE: 1, TEMPLATE: 1 };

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

  function px(value) {
    var parsed = parseFloat(value);
    return isFinite(parsed) ? parsed : 0;
  }

  function measureNaturalWidth(stage) {
    var stageRect = stage.getBoundingClientRect ? stage.getBoundingClientRect() : null;
    var baseLeft = stageRect ? stageRect.left : 0;
    var width = Math.max(stage.scrollWidth || 0, stageRect ? stageRect.width : 0);
    var children = stage.children || [];
    for (var i = 0; i < children.length; i += 1) {
      var child = children[i];
      var tag = (child.tagName || "").toUpperCase();
      if (SKIP_TAGS[tag]) continue;
      var rect = child.getBoundingClientRect ? child.getBoundingClientRect() : null;
      if (rect && rect.width > 0) {
        var leftOverhang = Math.max(0, baseLeft - rect.left);
        width = Math.max(width, rect.right - baseLeft + leftOverhang, rect.width, child.scrollWidth || 0);
      }
    }
    return Math.ceil(width);
  }

  function measureNaturalHeight(stage) {
    var rect = stage.getBoundingClientRect ? stage.getBoundingClientRect() : null;
    return Math.ceil(Math.max(stage.scrollHeight || 0, stage.offsetHeight || 0, rect ? rect.height : 0));
  }

  var applying = false;
  var fitPending = false;
  var lastAvailW = 0;
  var lastHeight = 0;
  var lastOverflow = false;
  var lastInlineSize = null;
  var nextInlineSize = null;
  var raf = typeof window.requestAnimationFrame === "function"
    ? window.requestAnimationFrame.bind(window)
    : function (fn) { return setTimeout(fn, 16); };

  // A Range over body also measures descendants inside closed details and
  // scrolled lists. Only the fitted box participates in the timeline layout.
  function publishInlineHeight(box, bodyStyle, width) {
    if (!window.parent || !box.getBoundingClientRect) return;
    var rect = box.getBoundingClientRect();
    if (!(rect.width > 0)) return;
    var after = bodyStyle ? px(bodyStyle.paddingBottom) + px(bodyStyle.borderBottomWidth) + px(bodyStyle.marginBottom) : 0;
    var height = Math.ceil(rect.bottom + (window.scrollY || 0) + after);
    if (!(height > 0) || !isFinite(height)) return;
    var viewport = window.innerHeight || 0;
    var prev = lastInlineSize;
    if (nextInlineSize && nextInlineSize.height === height && nextInlineSize.width === width) return;
    nextInlineSize = null;
    if (prev && prev.width === width) {
      if (height === prev.height) return;
      // Do not feed an iframe resize back into content sized with 100vh.
      var delta = viewport - prev.viewport;
      if (delta && viewport === prev.height && Math.abs(height - prev.height - delta) <= 1) return;
    }
    // A newly mounted responsive document can switch layouts on its first
    // ResizeObserver delivery. Keep the reserved height until layout settles.
    var size = nextInlineSize = { width: width, height: height, viewport: viewport };
    raf(function () {
      raf(function () {
        if (nextInlineSize !== size) return;
        nextInlineSize = null;
        if (Math.ceil(box.getBoundingClientRect().bottom + (window.scrollY || 0) + after) !== height) {
          scheduleFit();
          return;
        }
        lastInlineSize = size;
        window.parent.postMessage({ type: "paseo-visual-height", height: height }, "*");
      });
    });
  }

  // Browser scroll chaining moves the outer chat, but an iframe's wheel and
  // touch events do not bubble across documents. Tell the host only about
  // upward gestures that are not consumed by an inner scroller.
  function watchUpwardGestures() {
    var lastY = null;
    var passive = { passive: true };
    function signal(e) {
      if (!e.isTrusted || e.defaultPrevented || window.scrollY > 0) return;
      for (var el = e.target; el && el.nodeType === 1; el = el.parentElement) {
        var css = window.getComputedStyle(el);
        if (css.overflowY !== "auto" && css.overflowY !== "scroll") continue;
        if (el.scrollTop > 0 || css.overscrollBehaviorY === "contain" || css.overscrollBehaviorY === "none") return;
      }
      window.parent.postMessage({ type: "paseo-visual-scroll-up" }, "*");
    }
    // A passive wheel listener may run after the parent scroll event. Signal
    // before the browser scrolls, without cancelling or replaying that motion.
    window.addEventListener("wheel", function (e) {
      if (!e.ctrlKey && !e.shiftKey && e.deltaY < 0 && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) signal(e);
    }, { passive: false });
    window.addEventListener("touchstart", function (e) {
      lastY = e.touches.length === 1 ? e.touches[0].clientY : null;
    }, passive);
    window.addEventListener("touchmove", function (e) {
      var y = e.touches.length === 1 ? e.touches[0].clientY : null;
      if (y !== null && lastY !== null && y > lastY + 1) signal(e);
      lastY = y;
    }, passive);
  }

  function fitViewport() {
    fitPending = false;
    var box = document.querySelector("[data-paseo-fit-box]");
    var stage = document.querySelector("[data-paseo-fit-stage]");
    if (!box || !stage) return;

    var bounds = document.querySelector("[data-paseo-fit-bounds]");
    var bodyStyle = window.getComputedStyle && document.body ? window.getComputedStyle(document.body) : null;
    var bodyPadX = bodyStyle ? px(bodyStyle.paddingLeft) + px(bodyStyle.paddingRight) : 0;
    var docWidth = (document.documentElement && document.documentElement.clientWidth) || window.innerWidth || 0;
    var availW = Math.floor(box.clientWidth || Math.max(0, docWidth - bodyPadX));
    if (availW <= 0) return;
    lastAvailW = availW;

    applying = true;
    try {
      var scrollLeft = box.scrollLeft || 0;
      stage.style.transform = "";
      stage.style.width = "";
      if (bounds) {
        bounds.style.width = "";
        bounds.style.height = "";
      }
      var contentW = measureNaturalWidth(stage);
      var original = box.hasAttribute && box.hasAttribute("data-paseo-original");
      var scale = original || contentW <= availW ? 1 : Math.max(0.35, availW / contentW);
      var overflow = contentW * scale > availW + 0.001;
      box.style.overflowX = overflow ? "auto" : "hidden";
      box.style.webkitOverflowScrolling = overflow ? "touch" : "";
      box.style.height = "";
      if (contentW > availW) {
        stage.style.width = contentW + "px";
        var scaledH = Math.ceil(measureNaturalHeight(stage) * scale);
        if (scale < 1) stage.style.transform = "scale(" + scale + ")";
        // CSS transforms shrink paint, but not the original scrollable layout.
        // Clip that unscaled footprint inside a box sized to the painted pixels.
        if (bounds) {
          bounds.style.width = (overflow ? Math.ceil(contentW * scale) : availW) + "px";
          bounds.style.height = scaledH + "px";
        }
        var gutter = overflow ? Math.max(18, (box.offsetHeight || 0) - (box.clientHeight || 0)) : 0;
        box.style.height = (scaledH + gutter) + "px";
        if (overflow) box.scrollLeft = scrollLeft;
      }
      lastHeight = Math.max(stage.scrollHeight || 0, stage.offsetHeight || 0);
      if (!original) publishInlineHeight(box, bodyStyle, availW);
      if (overflow !== lastOverflow) {
        lastOverflow = overflow;
        if (window.parent) window.parent.postMessage({ type: "paseo-visual-overflow", overflow: overflow }, "*");
      }
    } finally {
      applying = false;
    }
  }

  function scheduleFit() {
    if (applying || fitPending) return;
    fitPending = true;
    raf(fitViewport);
  }

  function startFitObservers() {
    fitViewport();
    var box = document.querySelector("[data-paseo-fit-box]");
    var stage = document.querySelector("[data-paseo-fit-stage]");
    if (box && !box.hasAttribute("data-paseo-original") &&
        document.documentElement.dataset && document.documentElement.dataset.paseoPlatform === "web") {
      watchUpwardGestures();
    }
    window.addEventListener("resize", scheduleFit);
    if (typeof ResizeObserver === "function" && box) {
      var ro = new ResizeObserver(function () {
        var nextW = Math.floor(box.clientWidth || 0);
        var nextH = stage && Math.max(stage.scrollHeight || 0, stage.offsetHeight || 0);
        // ResizeObserver runs after our own writes. Compare the settled layout,
        // ignoring changes to the transformed bounds and the scrollbar gutter.
        if ((nextW > 0 && nextW !== lastAvailW) || (stage && nextH !== lastHeight)) {
          scheduleFit();
        }
      });
      ro.observe(box);
      if (stage) ro.observe(stage);
    }
    if (typeof MutationObserver === "function" && stage) {
      var mo = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i += 1) {
          var rec = records[i];
          if (rec.target === stage && rec.type === "attributes" && rec.attributeName === "style") {
            continue;
          }
          scheduleFit();
          break;
        }
      });
      mo.observe(stage, { childList: true, subtree: true, characterData: true, attributes: true });
    }
    if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === "function") {
      document.fonts.ready.then(scheduleFit, function () {});
    }
    setTimeout(scheduleFit, 60);
  }

  function notifyReady() {
    try {
      if (window.parent) {
        window.parent.postMessage({ type: "paseo-visual-ready" }, "*");
      }
    } catch (_) {}
  }

  function boot() {
    notifyReady();
    startFitObservers();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
  window.addEventListener("load", scheduleFit, true);
})();`;

// Consume only the document prologue. Treat script/style/title text as opaque
// so a string containing "<body>" cannot move our wrapper into a script.
function wrapDocument(html: string, head: string, originalSize: boolean): string {
  const preamble = /^(?:\s|<!--[\s\S]*?-->|<!doctype\b[^>]*>|<html\b(?:[^>"']|"[^"]*"|'[^']*')*>)+/i.exec(html)?.[0] ?? "";
  let rest = html.slice(preamble.length);
  const headTag = /^<head\b(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(rest)?.[0];
  rest = rest.slice(headTag?.length ?? 0);
  const metadata = /(?:\s+|<!--[\s\S]*?-->|<(?:meta|base|link)\b(?:[^>"']|"[^"]*"|'[^']*')*>|<(title|style|script|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>)/iy;
  let headEnd = 0;
  while ((headTag || preamble) && metadata.exec(rest)) headEnd = metadata.lastIndex;
  const extraHead = rest.slice(0, headEnd);
  rest = rest.slice(headEnd).replace(/^\s*<\/head\s*>\s*/i, "");
  const bodyTag = /^<body\b(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(rest)?.[0];
  const content = rest.slice(bodyTag?.length ?? 0).replace(/(?:<\/body\s*>\s*)?(?:<\/html\s*>\s*)?$/i, "");
  const start = preamble || "<!doctype html><html>";
  const box = originalSize ? "<div data-paseo-fit-box data-paseo-original>" : "<div data-paseo-fit-box>";
  return `${start}${headTag ?? "<head>"}${head}${extraHead}</head>${bodyTag ?? "<body>"}${box}<div data-paseo-fit-bounds><div data-paseo-fit-stage>${content}</div></div></div></body></html>`;
}

export function wrapThemedVisualHtml(rawHtml: string, theme: PaseoThemeLike, originalSize = false): string {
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
*, *::before, *::after { box-sizing: border-box; }
html, body {
  width: 100%;
  max-width: 100%;
  margin: 0;
  padding: 0;
  overflow-x: hidden;
  background: var(--paseo-bg);
  color: var(--paseo-text);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", Roboto, sans-serif;
  font-size: 13px;
  line-height: 1.5;
}
body { padding: 12px; }
[data-paseo-fit-box] {
  width: 100%;
  max-width: 100%;
  overflow-x: hidden;
  overflow-y: hidden;
  -webkit-overflow-scrolling: touch;
}
[data-paseo-fit-bounds] {
  overflow: clip;
}
[data-paseo-fit-stage] {
  display: flow-root;
  width: 100%;
  min-width: 0;
  transform-origin: top left;
}
svg, img, canvas, video { max-width: 100%; height: auto; }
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
${VISUAL_RUNTIME_SCRIPT}
</script>`;

  const trimmed = rawHtml.trim();
  const defaults = '<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />';
  const fullDoc = /^(?:<!doctype\b|<html[\s>]|<head[\s>])/i.test(trimmed);
  return wrapDocument(trimmed, fullDoc ? baseStyles : defaults + baseStyles, originalSize);
}
