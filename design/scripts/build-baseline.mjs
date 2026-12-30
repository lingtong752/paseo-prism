import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const designDir = path.dirname(scriptsDir);
const templatePath = path.join(scriptsDir, "panorama.tmpl");
const outputPath = path.join(designDir, "current-baseline.html");

const modules = [
  { key: "m1", file: "modules/01-status-sidebar-settings.html" },
  { key: "m2", file: "modules/02-execution-panel.html" },
  { key: "m3", file: "modules/03-companion-quote.html" },
  { key: "m4", file: "modules/04-board-completion-visual.html" },
];

function markEmbedded(html) {
  return html.replace(/<html\b([^>]*)>/i, (_match, attrs) => {
    if (/\bdata-embedded\s*=/.test(attrs)) {
      return `<html${attrs.replace(/\bdata-embedded\s*=\s*"[^"]*"/, 'data-embedded="true"')}>`;
    }
    return `<html${attrs} data-embedded="true">`;
  });
}

const template = fs.readFileSync(templatePath, "utf8");
const placeholder = "<!--__PRISM_EMBEDDED_MODULES__-->";
if (!template.includes(placeholder)) {
  throw new Error(`Missing placeholder ${placeholder} in ${templatePath}`);
}

const embeddedBlocks = modules.map(({ key, file }) => {
  const fullPath = path.join(designDir, file);
  const raw = fs.readFileSync(fullPath, "utf8");
  const embedded = markEmbedded(raw);
  const gz = zlib.gzipSync(Buffer.from(embedded, "utf8"), { level: 9 });
  const b64 = gz.toString("base64");
  return `<script type="text/plain" id="prism-mod-${key}" data-encoding="gzip-base64">${b64}</script>`;
});

const output = template.replace(placeholder, embeddedBlocks.join("\n"));
fs.writeFileSync(outputPath, output, "utf8");
console.log(
  JSON.stringify({
    outputPath,
    bytes: Buffer.byteLength(output, "utf8"),
    modules: modules.map((m) => m.key),
  }),
);
