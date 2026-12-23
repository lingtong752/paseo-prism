import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { createVisualDemo } from "../client/visual/demo.ts";
import { visualMessages } from "../client/visual/messages.ts";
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

test("/visual-demo 依照提交时的宿主语言生成标题、说明和可切换的图表", () => {
  let locale = "zh-CN";
  const i18n = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
  try {
    for (const expected of [
      { locale: "zh-CN", title: "结账链路 P99 延迟对比", subtitle: "沙箱交互卡片", metric: "报错率", group: "图表指标", stat: "吞吐量提升", row: "旧版结账", latency: "240 毫秒" },
      { locale: "en", title: "Checkout P99 latency comparison", subtitle: "Interactive sandbox card", metric: "Error rate", group: "Chart metrics", stat: "Throughput gain", row: "Old checkout", latency: "240 ms" },
    ]) {
      locale = expected.locale;
      const demo = createVisualDemo(i18n);
      assert.equal(demo.title, expected.title);
      assert.ok(demo.subtitle.startsWith(expected.subtitle));
      assert.ok(demo.html.includes(`<html lang="${locale}">`));
      assert.ok(demo.html.includes(`>${expected.metric}</button>`));
      assert.ok(demo.html.includes(`aria-label="${expected.group}"`));
      assert.ok(demo.html.includes(`>${expected.stat}</div>`));
      const wrapped = wrapThemedVisualHtml(demo.html, darkTheme);
      assert.equal(wrapped.match(/<!doctype html>/gi)?.length, 1);
      assert.ok(wrapped.includes(`<html lang="${locale}">`));
      assert.ok(wrapped.includes("color-scheme: dark;"));

      const makeButton = () => ({
        attributes: {},
        setAttribute(name, value) { this.attributes[name] = value; },
      });
      const elements = {
        "btn-p99": makeButton(),
        "btn-err": makeButton(),
        bars: { replaceChildren(...rows) { this.rows = rows; } },
        "row-template": {
          content: {
            cloneNode() {
              const parts = { ".label": {}, ".value": {}, ".fill": { style: {} } };
              return { parts, querySelector: (selector) => parts[selector] };
            },
          },
        },
      };
      const script = demo.html.match(/<script>([\s\S]*?)<\/script>/)[1];
      runInNewContext(script, { document: { getElementById: (id) => elements[id] } }, { timeout: 1000 });
      assert.equal(elements.bars.rows.length, 3);
      assert.equal(elements.bars.rows[0].parts[".label"].textContent, expected.row);
      assert.equal(elements.bars.rows[0].parts[".value"].textContent, expected.latency);
      assert.equal(elements["btn-p99"].attributes["aria-pressed"], "true");
      elements["btn-err"].onclick();
      assert.equal(elements.bars.rows[0].parts[".value"].textContent, "1.42%");
      assert.equal(elements["btn-p99"].attributes["aria-pressed"], "false");
      assert.equal(elements["btn-err"].attributes["aria-pressed"], "true");
    }
  } finally {
    i18n.dispose();
  }
});

test("可视化卡片只翻译提示和可访问性包装，保留原始标题和错误详情", () => {
  let locale = "en";
  const i18n = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
  try {
    const title = "结算看板 <Beta>";
    const message = 'SyntaxError: unexpected "<"';
    assert.equal(i18n.t(visualMessages, "card.expandNamed", { title }), `Expand ${title}`);
    assert.equal(i18n.t(visualMessages, "card.frameError", { message }), `Visualization script notice: ${message}`);
    locale = "zh-CN";
    assert.equal(i18n.t(visualMessages, "card.expandNamed", { title }), `展开「${title}」`);
    assert.equal(i18n.t(visualMessages, "card.frameError", { message }), `可视化脚本提示：${message}`);
  } finally {
    i18n.dispose();
  }
});
