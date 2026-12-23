import assert from "node:assert/strict";
import { test } from "node:test";
import { buildThemeVars, wrapThemedVisualHtml } from "../client/visual/theme-doc.ts";

const lightTheme = {
  mode: "light",
  colors: {
    surface0: "#FFFFFF",
    surface1: "#F7F7F8",
    surface2: "#ECECEE",
    foreground: "#18181B",
    foregroundMuted: "#71717A",
    border: "#E4E4E7",
    accent: "#166534",
    accentForeground: "#FFFFFF",
    statusSuccess: "#16A34A",
    statusWarning: "#D97706",
    statusDanger: "#DC2626",
  },
};

const darkTheme = {
  mode: "dark",
  colors: {
    ...lightTheme.colors,
    surface0: "#141416",
    surface1: "#1D1D20",
    foreground: "#F4F4F5",
  },
};

test("buildThemeVars 与 wrapThemedVisualHtml 注入 Paseo 浅/深色主题变量和实时同步脚本", () => {
  assert.equal(buildThemeVars(lightTheme)["--paseo-scheme"], "light");
  assert.equal(buildThemeVars(darkTheme)["--paseo-scheme"], "dark");

  const doc = wrapThemedVisualHtml("<div>Hello Chart</div>", darkTheme);
  assert.ok(doc.includes("color-scheme: dark;"));
  assert.ok(doc.includes("--paseo-bg: #141416;"));
  assert.ok(doc.includes("--paseo-accent: #166534;"));
  assert.ok(doc.includes('msg.type !== "paseo-theme"'));
  assert.ok(doc.includes("<div>Hello Chart</div>"));
});
