import type { PluginClientContext, useTranslation } from "@getpaseo/plugin/client";
import { visualMessages } from "./messages.ts";

type VisualTranslate = ReturnType<typeof useTranslation<typeof visualMessages.resources.en>>["t"];

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function createVisualDemo(i18n: PluginClientContext["i18n"]) {
  const t: VisualTranslate = (key, ...args) => i18n.t(visualMessages, key, ...args);
  const title = t("demo.title");
  const subtitle = t("demo.subtitle");
  const formatPercent = (value: number): string => {
    const NumberFormatCtor = typeof Intl !== "undefined" ? Intl.NumberFormat : undefined;
    if (typeof NumberFormatCtor === "function") {
      try {
        return new NumberFormatCtor(i18n.locale, { style: "percent", maximumFractionDigits: 2 }).format(value);
      } catch {
        // Fall back below on minimal-ICU runtimes.
      }
    }
    return `${Number((value * 100).toFixed(2))}%`;
  };
  const labels = [t("demo.oldCheckout"), t("demo.newCheckout"), t("demo.paymentCallback")];
  const colors = ["danger", "success", "accent"];
  const bars = (values: number[], format: (value: number) => string) => {
    const max = Math.max(0, ...values);
    return values.map((value, index) => ({
      label: labels[index],
      value: format(value),
      width: max ? (value / max) * 100 : 0,
      color: colors[index],
    }));
  };
  const datasets = {
    p99: bars([240, 95, 68], (value) => t("demo.milliseconds", { value })),
    err: bars([0.0142, 0.0001, 0.0002], formatPercent),
  };
  const stats = [
    { label: t("demo.latencyDrop"), value: formatPercent(-0.604), color: "success" },
    { label: t("demo.conflictRate"), value: formatPercent(0.0001), color: "accent" },
    { label: t("demo.throughputGain"), value: t("demo.multiplier", { value: 3.2 }), color: "text" },
  ];

  const html = `<!doctype html>
<html lang="${escapeHtml(t("demo.language"))}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    .demo { display:flex;flex-direction:column;gap:12px;font-size:12px; }
    .toolbar { display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px; }
    .metrics { display:flex;flex-wrap:wrap;gap:6px; }
    .metrics button { padding:4px 10px;border-radius:6px;border:1px solid var(--paseo-border);background:var(--paseo-surface);color:var(--paseo-text);font:inherit;cursor:pointer; }
    .metrics button[aria-pressed="true"] { border-color:var(--paseo-accent);background:var(--paseo-accent);color:var(--paseo-accent-fg); }
    #bars { display:flex;flex-direction:column;gap:8px; }
    .row { display:grid;grid-template-columns:minmax(0,94px) minmax(16px,1fr) minmax(58px,auto);align-items:center;gap:10px; }
    .track { height:18px;border-radius:5px;background:var(--paseo-surface-2);overflow:hidden; }
    .fill { height:100%;border-radius:5px; }
    .value { text-align:right;font-weight:600; }
    .stats { display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px; }
    .stat { padding:8px 10px;border:1px solid var(--paseo-border);border-radius:8px;background:var(--paseo-surface);overflow-wrap:anywhere; }
    .stat-value { font-size:16px;font-weight:700; }
    .stat-label { font-size:11px;color:var(--paseo-muted); }
    @media (max-width:320px) {
      .row { grid-template-columns:minmax(0,80px) minmax(16px,1fr) minmax(50px,auto);gap:6px; }
      .stat { padding:6px; }
    }
  </style>
</head>
<body>
  <div class="demo">
    <div class="toolbar">
      <span style="color:var(--paseo-muted)">${escapeHtml(t("demo.description"))}</span>
      <div class="metrics" role="group" aria-label="${escapeHtml(t("demo.metrics"))}">
        <button id="btn-p99" type="button" aria-pressed="true" aria-controls="bars">${escapeHtml(t("demo.p99"))}</button>
        <button id="btn-err" type="button" aria-pressed="false" aria-controls="bars">${escapeHtml(t("demo.errorRate"))}</button>
      </div>
    </div>
    <div id="bars" aria-live="polite"></div>
    <div class="stats">
      ${stats.map(({ label, value, color }) => `<div class="stat">
        <div class="stat-value" style="color:var(--paseo-${color})">${escapeHtml(value)}</div>
        <div class="stat-label">${escapeHtml(label)}</div>
      </div>`).join("\n")}
    </div>
  </div>
  <template id="row-template">
    <div class="row">
      <span class="label"></span>
      <div class="track" aria-hidden="true"><div class="fill"></div></div>
      <span class="value"></span>
    </div>
  </template>
  <script>
    (function () {
      var datasets = ${JSON.stringify(datasets).replaceAll("<", "\\u003c")};
      var host = document.getElementById("bars");
      var template = document.getElementById("row-template");
      var buttons = { p99: document.getElementById("btn-p99"), err: document.getElementById("btn-err") };
      function render(mode) {
        host.replaceChildren.apply(host, datasets[mode].map(function (row) {
          var fragment = template.content.cloneNode(true);
          fragment.querySelector(".label").textContent = row.label;
          fragment.querySelector(".value").textContent = row.value;
          var fill = fragment.querySelector(".fill");
          fill.style.width = row.width + "%";
          fill.style.background = "var(--paseo-" + row.color + ")";
          return fragment;
        }));
        Object.keys(buttons).forEach(function (key) {
          buttons[key].setAttribute("aria-pressed", String(key === mode));
        });
      }
      Object.keys(buttons).forEach(function (mode) {
        buttons[mode].onclick = function () { render(mode); };
      });
      render("p99");
    })();
  </script>
</body>
</html>`;
  return { title, subtitle, html };
}
