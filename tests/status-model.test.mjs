import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import * as motion from "../client/status/web-motion.ts";
import * as math from "../client/status/comet-math.ts";
import * as model from "../client/status/model.ts";
import * as tracker from "../client/status/unread-tracker.ts";
import * as matterModel from "../client/matter/model.ts";
import { createWebStyleOwner } from "../client/status/web-style-owner.ts";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import {
  migrateSidebarDisplayPrefs,
  sidebarDisplaySettings,
} from "../shared/sidebar-display-settings.ts";
import {
  blendOverSurface,
  buildShiftedTrack,
  computeNativeCometSegmentLengths,
  sampleRoundedRectPerimeter,
} from "../client/status/comet-math.ts";
import { buildOpaqueActivePillTokens, isNeutralGrayColor } from "../client/pill-harmony.ts";
import {
  classifyAgentLiveStatus,
  formatCompactAge,
  formatSideChatPillPresentation,
  formatWorkspaceStatusBadge,
} from "../client/status/model.ts";
import { statusMessages } from "../client/status/messages.ts";
import { companionMessages } from "../client/companion/messages.ts";
import { matterMessages } from "../client/matter/messages.ts";
import { visualMessages } from "../client/visual/messages.ts";
import { prismMessages } from "../client/messages.ts";
import {
  extractWorkspaceRuntime,
  formatWorkspaceChecks,
  formatWorkspacePr,
  formatWorkspaceServices,
} from "../client/status/runtime-parser.ts";

function withStatusTranslations(locale, check) {
  const i18n = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
  try {
    check((key, values) => i18n.t(statusMessages, key, values));
  } finally {
    i18n.dispose();
  }
}

const idleAgent = {
  id: "a1",
  status: "idle",
  attentionReason: null,
  requiresAttention: false,
  backgroundWork: { count: 0 },
};

test("classifyAgentLiveStatus 准确反映运行中、待审批、出错与本地未读完成态", () => {
  assert.equal(classifyAgentLiveStatus(idleAgent, false), "idle");
  assert.equal(classifyAgentLiveStatus(idleAgent, true), "unread");
  assert.equal(classifyAgentLiveStatus({ ...idleAgent, status: "running" }, false), "running");
  assert.equal(classifyAgentLiveStatus({ ...idleAgent, status: "error" }, false), "error");
  assert.equal(
    classifyAgentLiveStatus({ ...idleAgent, status: "running", attentionReason: "permission" }, false),
    "permission",
  );
});

test("formatSideChatPillPresentation 按优先级输出旁聊胶囊状态", () => {
  const empty = { total: 0, permission: 0, error: 0, running: 0, unread: 0 };
  const cases = [
    [{}, "idle", null, "旁聊", "Side chat"],
    [{ total: 1 }, "idle", null, "旁聊 · 1", "Side chat · 1"],
    [{ total: 4 }, "idle", null, "旁聊 · 4", "Side chats · 4"],
    [{ total: 4, running: 1, unread: 1 }, "running", "accent", "旁聊 · 1/4 运行中", "Side chats · 1/4 running"],
    [{ total: 4, permission: 1, error: 1, running: 1 }, "permission", "statusWarning", "旁聊 4 · 1 待审批", "Side chats 4 · 1 pending"],
    [{ total: 1, error: 1, running: 1 }, "error", "statusDanger", "旁聊 · 出错", "Side chat · Failed"],
    [{ total: 2, unread: 1 }, "unread", "statusSuccess", "旁聊 2 · 1 新回复", "Side chats 2 · 1 new reply"],
    [{ total: 1234, unread: 2 }, "unread", "statusSuccess", "旁聊 1,234 · 2 新回复", "Side chats 1,234 · 2 new replies"],
  ];
  for (const locale of ["zh-CN", "en"]) {
    withStatusTranslations(locale, (t) => {
      for (const [counts, tone, dotColor, zh, en] of cases) {
        assert.deepEqual(formatSideChatPillPresentation({ ...empty, ...counts }, t), {
          label: locale === "en" ? en : zh, dotColor, tone,
        });
      }
    });
  }
});

test("formatWorkspaceStatusBadge 仅在有活跃/异常/新回复时展示，空闲返回 null", () => {
  const empty = { asidePermission: 0, asideError: 0, asideRunning: 0, asideUnread: 0 };
  const cases = [
    [{ asideRunning: 1 }, "info", "旁聊运行中", "Side chat running"],
    [{ asidePermission: 2, asideError: 1, asideRunning: 1, asideUnread: 1 }, "warning", "旁聊 2 待审批", "2 chats need approval"],
    [{ asideError: 1, asideRunning: 1 }, "danger", "旁聊出错", "Side chat failed"],
    [{ asideUnread: 1 }, "success", "旁聊新回复", "New side chat reply"],
  ];
  for (const locale of ["zh-CN", "en"]) {
    withStatusTranslations(locale, (t) => {
      assert.equal(formatWorkspaceStatusBadge(empty, t), null);
      for (const [counts, tone, zh, en] of cases) {
        const badge = formatWorkspaceStatusBadge({ ...empty, ...counts }, t);
        assert.equal(badge?.tone, tone);
        assert.equal(badge?.label, locale === "en" ? en : zh);
      }
    });
  }
});

test("extractWorkspaceRuntime 准确解析守护进程下发的 PR、CI 检查、服务、等待数与心跳", () => {
  const parsed = extractWorkspaceRuntime({
    id: "wks_1",
    waitingOn: 2,
    heartbeatCount: 1,
    scripts: [
      { scriptName: "dev", type: "service", port: 5173, lifecycle: "running" },
      { scriptName: "setup", type: "script", port: null, lifecycle: "exited" },
    ],
    githubRuntime: {
      pullRequest: {
        number: 142,
        url: "https://github.com/org/repo/pull/142",
        state: "OPEN",
        isMerged: false,
        isDraft: false,
        checksStatus: "failure",
        checks: [
          { status: "success" },
          { status: "failure" },
        ],
      },
    },
  });

  assert.equal(parsed.waitingOn, 2);
  assert.equal(parsed.heartbeatCount, 1);
  assert.equal(parsed.pr?.number, 142);
  assert.equal(parsed.pr?.state, "OPEN");
  assert.equal(parsed.checks?.status, "failure");
  assert.equal(parsed.checks?.failedCount, 1);
  assert.equal(parsed.services?.firstPort, 5173);
  assert.equal(parsed.services?.runningCount, 1);

  for (const locale of ["zh-CN", "en"]) {
    withStatusTranslations(locale, (t) => {
      assert.equal(formatWorkspacePr(parsed.pr, t), "#142");
      assert.equal(formatWorkspacePr({ ...parsed.pr, number: 1234, isDraft: true }, t), locale === "en" ? "#1234 draft" : "#1234 草稿");
      assert.equal(formatWorkspacePr({ ...parsed.pr, isMerged: true }, t), locale === "en" ? "#142 merged" : "#142 已合并");
      assert.equal(formatWorkspaceChecks(parsed.checks, t), locale === "en" ? "1 failed" : "1 失败");
      assert.equal(formatWorkspaceServices(parsed.services, t), ":5173");
      assert.equal(formatWorkspaceServices({ ...parsed.services, firstPort: null, firstName: "dev-联调" }, t), "dev-联调");
      assert.equal(formatWorkspaceServices({ ...parsed.services, runningCount: 1234 }, t), locale === "en" ? "1,234 services" : "1,234 个服务");
    });
  }
});

test("相对时间、分页数量及可访问性包装随宿主语言变化，保留用户标题", () => {
  const timestamp = "2026-12-20T00:00:00Z";
  const now = Date.parse(timestamp);
  for (const locale of ["zh-CN", "en"]) {
    withStatusTranslations(locale, (t) => {
      assert.equal(formatCompactAge(null, t, now), "");
      assert.equal(formatCompactAge("invalid", t, now), "");
      assert.equal(formatCompactAge(timestamp, t, now - 1000), locale === "en" ? "now" : "刚刚");
      assert.equal(formatCompactAge(timestamp, t, now + 9 * 60_000), locale === "en" ? "9m" : "9 分钟");
      assert.equal(formatCompactAge(timestamp, t, now + 60 * 60_000), locale === "en" ? "1h" : "1 小时");
      assert.equal(formatCompactAge(timestamp, t, now + 2 * 86400_000), locale === "en" ? "2d" : "2 天");
      assert.equal(t("sidebar.showMore", { count: 1234 }), locale === "en" ? "Show 1,234 more" : "再显示 1,234 个");
      assert.equal(t("sidebar.moreActions", { title: "修复 <alpha> 🚀" }), locale === "en" ? "More actions for 修复 <alpha> 🚀" : "更多操作：修复 <alpha> 🚀");
    });
  }
});

const STATUS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client/status");
const HOST_COMPAT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client/host-compat");

// Node strips .ts types but cannot load TSX or React Native. Evaluate each bundle's
// real DOM exports in isolation, with only the UI initialization stubbed out.
function compileStatusModule(name, extension = ".tsx") {
  const fileName = name + extension;
  const entryPath = path.resolve(STATUS_DIR, fileName);
  const entryDir = path.dirname(entryPath);
  const source = readFileSync(entryPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  return (document, overrides = {}, globals = {}) => {
    const modules = {
      react: { memo: (component) => component },
      "react-native": { StyleSheet: { create: (styles) => styles } },
      "./web-style-owner": { createWebStyleOwner },
      "./web-motion": motion,
      "./comet-math": math,
      "./model": model,
      "./runtime-parser": { extractWorkspaceRuntime },
      ...overrides,
    };
    const context = createContext({
      document,
      setTimeout,
      clearTimeout,
      console,
      Symbol,
      Map,
      Set,
      WeakSet,
      WeakMap,
      Array,
      Object,
      Date,
      Math,
      Number,
      String,
      Boolean,
      RegExp,
      Error,
      ...globals,
    });
    const hostCompatCache = new Map();
    function resolveHostCompatFile(fromDir, specifier) {
      if (!specifier.startsWith(".")) return null;
      const candidate = path.resolve(fromDir, specifier);
      const withExt = candidate.endsWith(".ts") || candidate.endsWith(".tsx") ? candidate : `${candidate}.ts`;
      const rel = path.relative(HOST_COMPAT_DIR, withExt);
      if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
      return withExt;
    }
    function loadHostCompat(absPath) {
      if (hostCompatCache.has(absPath)) return hostCompatCache.get(absPath);
      const modSource = readFileSync(absPath, "utf8");
      const { outputText: modCode } = ts.transpileModule(modSource, {
        fileName: absPath,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      });
      const moduleObj = { exports: {} };
      hostCompatCache.set(absPath, moduleObj.exports);
      const modDir = path.dirname(absPath);
      const modRequire = (specifier) => {
        if (specifier in modules) return modules[specifier];
        if (specifier === "../icons.ts" || specifier === "../icons") {
          return modules["./icons.ts"] ?? modules["../icons"] ?? { companionIcons: {}, inlineSvgMarkup: () => "" };
        }
        const resolvedCompat = resolveHostCompatFile(modDir, specifier);
        if (resolvedCompat) return loadHostCompat(resolvedCompat);
        return {};
      };
      const fn = runInContext(`(function(exports, require, module) {\n${modCode}\n})`, context, {
        filename: path.basename(absPath),
      });
      fn(moduleObj.exports, modRequire, moduleObj);
      hostCompatCache.set(absPath, moduleObj.exports);
      return moduleObj.exports;
    }
    const moduleObj = { exports: {} };
    const entryRequire = (specifier) => {
      if (specifier in modules) return modules[specifier];
      const resolvedCompat = resolveHostCompatFile(entryDir, specifier);
      if (resolvedCompat) return loadHostCompat(resolvedCompat);
      return {};
    };
    const entryFn = runInContext(`(function(exports, require, module) {\n${outputText}\n})`, context, {
      filename: fileName,
    });
    entryFn(moduleObj.exports, entryRequire, moduleObj);
    return moduleObj.exports;
  };
}

const loadComet = compileStatusModule("comet-border");
const loadPill = compileStatusModule("status-pill");

function makeStatusDocument() {
  const nodes = new Set();
  return {
    head: { appendChild: (node) => nodes.add(node) },
    getElementById: (id) => [...nodes].find((node) => node.id === id) ?? null,
    createElementNS(_ns, tag) { return this.createElement(tag); },
    createElement(tag) {
      const attrs = new Map();
      return {
        tag, ownerDocument: this, children: [],
        style: {
          position: "", getPropertyPriority() { return ""; },
          setProperty(key, value) { this[key] = value; },
          getPropertyValue(key) { return this[key]; },
          removeProperty(key) { delete this[key]; },
        },
        appendChild(child) { child.parentElement = this; this.children.push(child); },
        setAttribute: (key, value) => attrs.set(key, value),
        getAttribute: (key) => attrs.get(key) ?? null,
        hasAttribute: (key) => attrs.has(key),
        removeAttribute: (key) => attrs.delete(key),
        remove() {
          nodes.delete(this);
          if (this.parentElement) {
            this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
            this.parentElement = null;
          }
        },
        textWrites: 0,
        get textContent() { return this.text; },
        set textContent(value) { this.text = value; this.textWrites++; },
      };
    },
  };
}

const cometStyleId = "paseo-companion-comet-keyframes";

test("共享流光样式同时保护新版 seg 和旧版 bloom，并在页面隐藏时暂停", () => {
  const doc = makeStatusDocument();
  loadComet(doc).ensureCometKeyframesOnWeb();
  const css = doc.getElementById(cometStyleId).textContent;
  for (const name of ["seg", "bloom"]) {
    const selector = `[data-paseo-comet-overlay] .pc-comet-${name}`;
    assert.ok(css.includes(`${selector} { fill: none; stroke-linecap: round; animation: paseoCompanionComet var(--pc-dur, 2.8s) linear infinite; }`));
    assert.ok(css.includes(`html[data-paseo-comet-paused="true"] ${selector} { animation-play-state: paused !important; }`));
  }
});

test("无样式表时流光 SVG 的轨道与双弧矩形均无填充，线段自带圆头", () => {
  const doc = makeStatusDocument();
  const { buildCometSvgElement } = loadComet(doc);
  for (const dark of [false, true]) {
    const svg = buildCometSvgElement(doc, { rx: 16, lenPct: 52, durSec: 2.8, dark, subtle: dark });
    const rects = svg.children.filter((child) => child.tag === "rect");
    const segments = rects.filter((rect) => rect.getAttribute("class") === "pc-comet-seg");
    assert.equal(rects.length, 25);
    assert.equal(segments.length, 24);
    for (const rect of rects) assert.equal(rect.getAttribute("fill"), "none");
    for (const seg of segments) assert.equal(seg.getAttribute("stroke-linecap"), "round");
  }
});

for (const [id, load, ensure, cleanup] of [
  [cometStyleId, loadComet, "ensureCometKeyframesOnWeb", "cleanupCometStylesOnWeb"],
  ["paseo-companion-status-pill-styles", loadPill, "ensurePillStylesOnWeb", "cleanupStatusPillStylesOnWeb"],
]) {
  test(`${id} 替换旧节点，热重载时只由最后一个实例移除共享样式`, () => {
    const doc = makeStatusDocument();
    const legacy = doc.createElement("style");
    legacy.id = id;
    doc.head.appendChild(legacy);
    const first = load(doc);
    const second = load(doc);
    first[ensure](doc);
    const shared = doc.getElementById(id);
    assert.notEqual(shared, legacy);
    if (doc.getElementById(id) === legacy) legacy.remove();
    assert.equal(doc.getElementById(id), shared);

    const owners = () => shared.getAttribute("data-pc-owners").split(",");
    const firstToken = owners()[0];
    assert.ok(firstToken);
    const css = shared.textContent;
    shared.textContent = "stale";
    second[ensure](doc);
    const writes = shared.textWrites;
    second[ensure](doc);
    assert.equal(shared.textWrites, writes);
    assert.equal(doc.getElementById(id), shared);
    assert.equal(shared.textContent, css);
    assert.equal(owners().length, 2);
    const secondToken = owners().find((token) => token !== firstToken);
    assert.ok(secondToken);

    first[cleanup]();
    first[cleanup]();
    assert.deepEqual(owners(), [secondToken]);
    assert.equal(doc.getElementById(id), shared);
    second[cleanup]();
    assert.equal(doc.getElementById(id), null);

    first[ensure](doc);
    assert.ok(doc.getElementById(id));
    first[cleanup]();
    assert.equal(doc.getElementById(id), null);
  });
}

test("sampleRoundedRectPerimeter 与 buildShiftedTrack 保持等速闭合轨迹与单调切线角", () => {
  const pts = sampleRoundedRectPerimeter(360, 72, 10, 120);
  assert.equal(pts.length, 121);
  // Seamless loop closure
  assert.ok(Math.hypot(pts[0].x - pts[120].x, pts[0].y - pts[120].y) < 0.01);
  // Constant linear pixel speed across straights and corners
  const dists = [];
  for (let i = 0; i < 120; i += 1) {
    dists.push(Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y));
  }
  const minD = Math.min(...dists);
  const maxD = Math.max(...dists);
  assert.ok(maxD - minD < 0.4, `expected uniform step spacing, got ${minD}..${maxD}`);
  // Strictly non-decreasing unwrapped tangent angles (never spins backwards across wrap)
  const track = buildShiftedTrack(pts, 18, 5.5, 1.0);
  assert.equal(track.angles.length, 121);
  for (let i = 1; i < track.angles.length; i += 1) {
    const prev = Number.parseFloat(track.angles[i - 1]);
    const curr = Number.parseFloat(track.angles[i]);
    assert.ok(curr >= prev - 0.01, `angle jumped backwards at ${i}: ${prev} -> ${curr}`);
  }

  // RN segment lengths stay tight on small pills and never dip below stepPx on wide mobile cards
  const smallPill = computeNativeCometSegmentLengths(72, 32, 16, 64);
  assert.equal(smallPill.bodyLen, 4.4);
  assert.equal(smallPill.headLen, 3.8);
  assert.ok(smallPill.headLen > smallPill.stepPx);

  for (const [w, h, r] of [
    [340, 72, 10],
    [350, 140, 10],
    [600, 160, 12],
  ]) {
    const card = computeNativeCometSegmentLengths(w, h, r, 64);
    assert.ok(card.bodyLen >= card.stepPx * 1.4, `bodyLen should cover stepPx for ${w}x${h}`);
    assert.ok(card.headLen >= card.stepPx * 1.1, `headLen should cover stepPx for ${w}x${h}`);
  }
});

test("isNeutralGrayColor 准确区分空闲灰点与彩色状态点", () => {
  // Neutral / cool / warm grays & transparent should be treated as idle dots
  assert.equal(isNeutralGrayColor("rgb(156, 163, 175)"), true);
  assert.equal(isNeutralGrayColor("rgb(148, 163, 184)"), true);
  assert.equal(isNeutralGrayColor("rgba(0, 0, 0, 0.25)"), true);
  assert.equal(isNeutralGrayColor("#71717a"), true);
  assert.equal(isNeutralGrayColor("transparent"), true);
  assert.equal(isNeutralGrayColor("rgba(0, 0, 0, 0)"), true);

  // Semantic status hues (blue / green / amber / red) must remain active
  assert.equal(isNeutralGrayColor("rgb(37, 99, 235)"), false);
  assert.equal(isNeutralGrayColor("rgb(34, 197, 94)"), false);
  assert.equal(isNeutralGrayColor("rgb(245, 158, 11)"), false);
  assert.equal(isNeutralGrayColor("rgb(239, 68, 68)"), false);
  assert.equal(isNeutralGrayColor("#22c55e"), false);
});

test("blendOverSurface 生成 100% 不透明预混实色，避免悬浮胶囊透出底层文字", () => {
  const lightRunning = blendOverSurface("#ffffff", 37, 99, 235, 0.08);
  assert.match(lightRunning, /^#[0-9a-f]{6}$/);
  assert.equal(lightRunning, "#eef3fd");

  const darkRunning = blendOverSurface("rgb(20, 20, 23)", 56, 189, 248, 0.13);
  assert.match(darkRunning, /^#[0-9a-f]{6}$/);
  assert.equal(darkRunning, "#192a34");
});

test("buildOpaqueActivePillTokens 为原生悬浮胶囊输出 100% 不透明实底（浅/深色自适应）", () => {
  const light = buildOpaqueActivePillTokens("rgb(37, 99, 235)", "rgb(255, 255, 255)");
  assert.match(light.bg, /^#[0-9a-f]{6}$/);
  assert.match(light.hoverBg, /^#[0-9a-f]{6}$/);
  assert.match(light.border, /^#[0-9a-f]{6}$/);
  assert.match(light.hoverBorder, /^#[0-9a-f]{6}$/);
  assert.notEqual(light.bg, "#ffffff");

  const dark = buildOpaqueActivePillTokens("#60a5fa", "rgb(20, 20, 23)");
  assert.match(dark.bg, /^#[0-9a-f]{6}$/);
  assert.match(dark.border, /^#[0-9a-f]{6}$/);
  assert.notEqual(dark.bg, light.bg);
});

test("sidebarDisplaySettings 提供 v1→v2 迁移，老设备不会卡在 invalid 导致无法点击", () => {
  assert.equal(typeof sidebarDisplaySettings.migrate, "function");
  const migrated = migrateSidebarDisplayPrefs({
    groupMode: "status",
    sortMode: "activity",
    runningEffect: "invalid_legacy_mode",
    branch: true,
    unknownOldKey: 123,
  });
  assert.equal(migrated.groupMode, "status");
  assert.equal(migrated.sortMode, "activity");
  assert.equal(migrated.runningEffect, "comet");
  assert.equal(migrated.branch, true);
  assert.equal(migrated.lastActivity, true);
});

test("所有翻译模块的 zh-CN 与 en 键名对齐，且在移动端回退英文复数规则时 count=1 仍保持中文", () => {
  function flatten(obj, prefix = "", out = {}) {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string") out[key] = v;
      else if (v && typeof v === "object") flatten(v, key, out);
    }
    return out;
  }

  for (const [name, mod] of [
    ["statusMessages", statusMessages],
    ["companionMessages", companionMessages],
    ["matterMessages", matterMessages],
    ["visualMessages", visualMessages],
    ["prismMessages", prismMessages],
  ]) {
    const en = flatten(mod.resources.en);
    const zh = flatten(mod.resources["zh-CN"]);
    const missingInZh = Object.keys(en).filter((k) => !(k in zh));
    assert.deepEqual(missingInZh, [], `${name} zh-CN 缺少与 en 对应的键`);
  }

  // Simulate React Native / Hermes where Intl.PluralRules falls back to English rules (1 -> "one").
  const OriginalPluralRules = Intl.PluralRules;
  Intl.PluralRules = function MockEnglishPluralRules(_locale, options) {
    return new OriginalPluralRules("en", options);
  };
  try {
    const i18n = new PluginTranslationRuntime({ getLocale: () => "zh-CN", subscribe: () => () => {} });
    try {
      assert.equal(i18n.t(statusMessages, "pill.sideChatCount", { count: 1 }), "旁聊 · 1");
      assert.equal(i18n.t(statusMessages, "pill.unreadCount", { total: 2, count: 1 }), "旁聊 2 · 1 新回复");
      assert.equal(i18n.t(statusMessages, "runtime.services", { count: 1 }), "1 个服务");
      assert.equal(i18n.t(statusMessages, "runtime.waiting", { count: 1 }), "1 项等待处理");
      assert.equal(i18n.t(statusMessages, "runtime.heartbeat", { count: 1 }), "1 次心跳");
      assert.equal(i18n.t(statusMessages, "sidebar.showMore", { count: 1 }), "再显示 1 个");
      assert.equal(i18n.t(companionMessages, "archivedEmpty", { count: 1 }), "已归档 1 条空旁聊");
      assert.equal(i18n.t(companionMessages, "archiveEmpty", { count: 1 }), "归档 1 条空旁聊");
      assert.equal(i18n.t(companionMessages, "total", { count: 1 }), "共 1 条旁聊");
    } finally {
      i18n.dispose();
    }
  } finally {
    Intl.PluralRules = OriginalPluralRules;
  }
});

const jsx = (type, props) => ({ type, props });
const uiMocks = {
  "react/jsx-runtime": { jsx, jsxs: jsx },
  react: {
    memo: (component) => component, useId: () => "test", useMemo: (fn) => fn(),
    useRef: (current) => ({ current }), useState: (value) => [value, () => {}],
  },
  "react-native": { StyleSheet: { create: (styles) => styles } },
};

test("原生呼吸周期为 2100ms，减少动态效果时不启动循环", async () => {
  let duration, change, init, removed = 0;
  const releases = [];
  const { RunningCometOverlay } = loadComet(undefined, {
    ...uiMocks,
    react: {
      ...uiMocks.react, useEffect: (fn) => releases.push(fn()),
      useSyncExternalStore(subscribe, read) {
        releases.push(subscribe(() => {}));
        return read();
      },
    },
    "react-native": {
      ...uiMocks["react-native"],
      Platform: { OS: "ios" }, AppState: {}, Easing: {},
      AccessibilityInfo: {
        addEventListener(_, handler) { change = handler; return { remove() { removed++; } }; },
        isReduceMotionEnabled() { return new Promise((resolve) => { init = resolve; }); },
      },
      Animated: {
        Value: class { interpolate() {} setValue() {} },
        loop: () => ({ start() {}, stop() {} }),
        timing(_, options) { duration = options.duration; },
      },
    },
  });
  const layer = RunningCometOverlay({ active: true, effectMode: "breathe", platform: "ios", theme: { colors: { surface0: "#fff" } } });
  assert.equal(layer.type(layer.props), null);
  change(true);
  init(false);
  await Promise.resolve();
  assert.equal(layer.type(layer.props), null, "旧读取结果不得覆盖偏好变更");
  change(false);
  const native = layer.type(layer.props);
  native.type(native.props);
  assert.equal(duration, 2100);
  for (const release of releases.reverse()) release?.();
  assert.equal(removed, 1);
});

test("双星按真实弧头补偿相位，所有 SVG 图层相距约 180°", () => {
  const doc = makeStatusDocument();
  const { buildCometSvgElement } = loadComet(doc);
  for (const lenPct of [42, 52, 80]) {
    const svg = buildCometSvgElement(doc, { rx: 10, lenPct, durSec: 2.8, dark: false });
    const heads = svg.children.slice(1).map((rect) =>
      parseFloat(rect.getAttribute("stroke-dasharray")) - 100 * parseFloat(rect.style.animationDelay) / 2.8);
    for (let i = 0; i < 12; i++) {
      assert.ok(Math.abs((heads[i + 12] - heads[i]) * 3.6 - 180) < 0.01);
      assert.ok(Math.abs(heads[i] - heads[0]) < 0.01);
    }
  }
});

test("600×160 圆角插值内缩与切线外溢均低于 0.8px，压缩直线后仍闭合", () => {
  const w = 600, h = 160, r = 12;
  const steps = math.nativeCometSteps(w, h, r);
  const samples = sampleRoundedRectPerimeter(w, h, r, steps);
  const { bodyLen } = computeNativeCometSegmentLengths(w, h, r, steps);
  const distance = (x, y) => Math.hypot(Math.max(0, r - x, x - w + r), Math.max(0, r - y, y - h + r)) - r;
  for (const lag of [0, 9, steps / 2]) {
    const { inputRange, xs, ys, angles } = buildShiftedTrack(samples, lag, 0, 0, true);
    assert.ok(inputRange.length < 40);
    assert.equal(xs[0], xs.at(-1));
    assert.equal(ys[0], ys.at(-1));
    for (let i = 1; i < xs.length; i++) {
      for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
        const lerp = (a) => parseFloat(a[i - 1]) * (1 - fraction) + parseFloat(a[i]) * fraction;
        const theta = lerp(angles) * Math.PI / 180;
        for (const d of [-bodyLen / 2, 0, bodyLen / 2]) {
          const error = distance(lerp(xs) + d * Math.cos(theta), lerp(ys) + d * Math.sin(theta));
          assert.ok(Math.abs(error) < 0.8, `deviation ${error}px`);
        }
      }
    }
  }
  assert.equal(samples[steps / 2].x + samples[0].x, w);
  assert.equal(samples[steps / 2].y + samples[0].y, h);
});

function animationDocument() {
  const doc = makeStatusDocument();
  const listeners = new Set();
  doc.documentElement = doc.createElement("html");
  doc.addEventListener = (_, listener) => listeners.add(listener);
  doc.removeEventListener = (_, listener) => listeners.delete(listener);
  doc.listeners = listeners;
  doc.hidden = true;
  return doc;
}

test("Web 呼吸冷启动，卡片和胶囊共用可见性监听，卸载保留嵌套流光和原 position", () => {
  for (const first of ["card", "pill"]) {
    const doc = animationDocument();
    const host = doc.createElement("div");
    host.style.position = "static";
    const pill = doc.createElement("button");
    const nested = doc.createElement("svg");
    nested.setAttribute("data-paseo-comet-overlay", "1");
    pill.appendChild(nested);
    host.appendChild(pill);
    const anchor = doc.createElement("span");
    host.appendChild(anchor);
    anchor.id = "pc-comet-test";
    doc.head.appendChild(anchor);
    const wrapper = doc.createElement("div");
    wrapper.id = "pc-status-pill-test";
    wrapper.querySelector = () => pill;
    doc.head.appendChild(wrapper);
    const cleanups = [];
    const mocks = { ...uiMocks, react: { ...uiMocks.react, useEffect: (fn) => cleanups.push(fn()) } };
    const comet = loadComet(doc, mocks);
    const composer = loadPill(doc, { ...mocks, "./comet-border": comet });
    const props = { platform: "web", theme: { colors: { surface0: "#fff" } }, effectMode: "breathe", status: "running", active: true };
    const mount = { card: comet.RunningCometOverlay, pill: composer.StatusComposerPill };
    mount[first](props);
    assert.match(doc.getElementById(cometStyleId).textContent, /@keyframes paseoCompanionBreatheDark/);
    assert.match(doc.getElementById(cometStyleId).textContent, /prefers-reduced-motion/);
    mount[first === "card" ? "pill" : "card"](props);
    assert.equal(doc.listeners.size, 1);
    assert.equal(host.style.position, "relative");
    cleanups[0]();
    assert.equal(doc.documentElement.getAttribute(motion.COMET_PAUSED_ATTR), "true");
    cleanups[1]();
    assert.equal(doc.listeners.size, 0);
    assert.equal(doc.documentElement.hasAttribute(motion.COMET_PAUSED_ATTR), false);
    assert.equal(host.style.position, "static");
    assert.deepEqual(pill.children, [nested]);
    assert.deepEqual(host.children, [pill, anchor]);
  }
});

test("不同文档独立暂停，同文档热重载交叠只由最后释放者清理", () => {
  const a = animationDocument(), b = animationDocument();
  const second = compileStatusModule("web-motion", ".ts")(a);
  const releaseA = motion.acquireWebCometVisibilityPause(a);
  const releaseB = motion.acquireWebCometVisibilityPause(b);
  const releaseNew = second.acquireWebCometVisibilityPause(a);
  assert.equal(a.listeners.size, 1);
  releaseNew();
  releaseNew();
  assert.equal(a.listeners.size, 1);
  a.hidden = false;
  for (const notify of a.listeners) notify();
  assert.equal(a.documentElement.hasAttribute(motion.COMET_PAUSED_ATTR), false);
  assert.equal(b.documentElement.hasAttribute(motion.COMET_PAUSED_ATTR), true);
  releaseA();
  releaseB();
  assert.equal(b.listeners.size, 0);
});

test("工作区运行缓存忽略晚到 list 中已变更或已删除记录，清除部分离线主机", async () => {
  const host = (serverId) => ({ serverId, status: "online" });
  const clients = {};
  let map = {}, cleanup;
  const { useWorkspaceRuntimeMap } = compileStatusModule("workspace-runtime", ".ts")(undefined, {
    react: {
      useState: () => [map, (fn) => { map = fn(map); }],
      useEffect: (fn) => { cleanup = fn(); },
    },
    "@getpaseo/plugin/client": {
      getPaseoClient(id) {
        const api = clients[id] = {};
        return { workspaces: {
          subscribe(fn) { api.emit = fn; return () => {}; },
          list() { return new Promise((resolve) => { api.resolve = resolve; }); },
        } };
      },
    },
  });
  useWorkspaceRuntimeMap([host("a"), host("b")]);
  clients.a.emit({ kind: "upsert", workspace: { id: "one", waitingOn: 5 } });
  clients.a.emit({ kind: "remove", workspaceId: "deleted" });
  clients.a.resolve({ entries: [{ id: "one", waitingOn: 1 }, { id: "deleted" }, { id: "other" }] });
  const old = clients.b;
  old.emit({ kind: "upsert", workspace: { id: "one" } });
  await new Promise(setImmediate);
  assert.equal(map["a:one"].waitingOn, 5);
  assert.ok(map["a:other"]);
  assert.ok(map["b:one"]);
  assert.equal(map["a:deleted"], undefined);
  cleanup();
  useWorkspaceRuntimeMap([host("a")]);
  old.resolve({ entries: [{ id: "stale" }] });
  await new Promise(setImmediate);
  assert.deepEqual(Object.keys(map).sort(), ["a:one", "a:other"]);
  cleanup();
});

test("归档锁绑定工作区 key 和请求序号，旧回包不能解除新锁或进入强制确认", () => {
  const gate = model.createArchiveGuard();
  gate.select("a");
  const first = gate.begin("a");
  assert.ok(first);
  assert.equal(gate.select("b"), false);
  assert.equal(gate.select(null), false);
  assert.equal(gate.begin("a"), null);
  assert.equal(gate.current("b", first), false);
  gate.invalidate();
  gate.select("a");
  const next = gate.begin("a");
  assert.ok(next > first);
  assert.equal(gate.current("a", first), false);
  assert.equal(gate.finish("a", first), false);
  assert.ok(gate.finish("a", next));
  assert.ok(gate.select("b"));
  assert.equal(gate.begin("a"), null);
});

test("分组与卡片使用同一状态，旁聊独立着色，运行风险独立于审批和错误", () => {
  const counts = { permission: 0, error: 0, running: 1, unread: 0, hasRunning: true };
  const ws = { indicator: "needs_input", status: "done" };
  assert.deepEqual(model.summarizeWorkspaceStatus(ws, counts, true),
    { status: "permission", companion: "running", hasRunning: true });
  assert.deepEqual(model.summarizeWorkspaceStatus(ws, counts, false),
    { status: "permission", companion: "idle", hasRunning: false });
  assert.deepEqual(model.summarizeWorkspaceStatus({ indicator: "done", status: "done" },
    { ...counts, running: 0, error: 1 }, true), { status: "error", companion: "error", hasRunning: true });
  assert.ok(model.summarizeWorkspaceStatus({ ...ws, status: "running" }, counts, false).hasRunning);
});

test("旁聊未读按主机隔离，查看、关闭及删除只清除本主机记录", () => {
  const observe = tracker.observeSideChatStatus;
  observe("h1", "id", "running", false);
  observe("h1", "id", "idle", false);
  assert.ok(tracker.isSideChatUnread("h1", "id"));
  assert.equal(tracker.isSideChatUnread("h2", "id"), false);
  observe("h2", "id", "initializing", false);
  observe("h2", "id", "idle", false);
  assert.ok(tracker.isSideChatUnread("h2", "id"));
  tracker.markSideChatViewed("h2", "id");
  assert.equal(tracker.isSideChatUnread("h2", "id"), false);
  assert.ok(tracker.isSideChatUnread("h1", "id"));
  observe("h1", "id", "closed", false);
  assert.equal(tracker.isSideChatUnread("h1", "id"), false);
  observe("h2", "id", "running", false);
  tracker.forgetSideChat("h2", "id");
  observe("h2", "id", "idle", false);
  assert.equal(tracker.isSideChatUnread("h2", "id"), false);
  observe("h:1", "id", "running", false);
  observe("h:1", "id", "idle", false);
  assert.equal(tracker.isSideChatUnread("h", "1:id"), false);
  observe("h:1", "id", "removed", false);
  assert.equal(tracker.isSideChatUnread("h:1", "id"), false);
  tracker.forgetSideChat("h2", "id");
});

test("原生胶囊前景与普通及悬停背景对比度均达到 4.5", () => {
  function luminance(hex) {
    const [r, g, b] = math.parseColorRgb(hex).map((value) => {
      const v = value / 255;
      return v < 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  for (const base of ["#ffffff", "#141417", "#818181"]) {
    for (const accent of ["#d97706", "#dc2626", "#2563eb", "#16a34a", "unknown"]) {
      const tokens = buildOpaqueActivePillTokens(accent, base);
      for (const [fg, bg] of [[tokens.fg, tokens.bg], [tokens.hoverFg, tokens.hoverBg]]) {
        const ratio = (luminance(fg) + 0.05) / (luminance(bg) + 0.05);
        assert.ok(Math.max(ratio, 1 / ratio) >= 4.5, `${fg} / ${bg}`);
      }
    }
  }
});

test("子代理入口接管残留图标，重复刷新仅保留一个，卸载不修改原生计数", () => {
  const load = compileStatusModule("../pill-harmony", ".ts");
  const doc = animationDocument();
  doc.body = doc.createElement("body");
  const attr = "data-paseo-companion-subagent-icon";
  const header = doc.createElement("button");
  const marker = () => {
    const icon = doc.createElement("span");
    icon.setAttribute(attr, "true");
    header.appendChild(icon);
    return icon;
  };
  const kept = marker();
  marker();
  const segment = doc.createElement("div");
  segment.textContent = "44 个子智能体";
  header.appendChild(segment);
  header.querySelector = () => segment;
  header.matches = selector => selector.includes("subagents-track-header");
  doc.querySelectorAll = selector => header.matches(selector) ? [header] :
    selector.includes(attr) ? header.children.filter(n => n.hasAttribute(attr)) : [];
  const modules = {"./icons.ts": { inlineSvgMarkup: () => "<svg/>", companionIcons: {} }};
  let notify;
  const globals = { MutationObserver: class {
    constructor(cb) { notify = cb; }
    observe() {}
    disconnect() {}
  }};
  const first = load(doc, modules, globals);
  const dispose = first.installComposerPillHarmony();
  const second = load(doc, modules, globals).installComposerPillHarmony();
  assert.deepEqual(header.children,[kept,segment]);
  const refresh = () => notify([{type:"childList",target:{nodeType:1,closest:()=>header}}]);
  marker();
  refresh();
  refresh();
  assert.deepEqual(header.children,[kept,segment]);
  const release = first.acquireHideNativeSubagentPillOnWeb(doc);
  marker();
  refresh();
  release();
  dispose();
  assert.deepEqual(header.children,[kept,segment]);
  second();
  assert.deepEqual(header.children,[segment]);
  assert.equal(segment.textContent,"44 个子智能体");
});

test("原生胶囊隐藏与观察器跨实例按任意顺序释放，属性变化可触发刷新", () => {
  const load = compileStatusModule("../pill-harmony", ".ts");
  for (const reverse of [true, false]) {
    const doc = animationDocument();
    doc.body = doc.createElement("body");
    const pill = doc.createElement("button");
    const dot = doc.createElement("div");
    pill.children = [{}, dot, {}];
    const foreign = doc.createElement("div");
    foreign.setAttribute("data-companion-pill-tone", "active");
    doc.querySelectorAll = (selector) => {
      if (selector.includes("composer-parent-agent-pill")) return [pill];
      if (selector.includes("data-companion-pill-tone")) return [pill, foreign];
      return [];
    };
    let observeOptions, notify, color = "rgb(37, 99, 235)";
    const globals = {
      window: { getComputedStyle: () => ({ backgroundColor: color }) },
      MutationObserver: class {
        constructor(callback) { notify = callback; }
        observe(node, options) { if (node === doc.body) observeOptions = options; }
        disconnect() {}
      },
    };
    const modules = { "./icons.ts": { inlineSvgMarkup: () => "", companionIcons: {} } };
    const bundles = [load(doc, modules, globals), load(doc, modules, globals)];
    const releases = bundles.map((bundle) => [bundle.installComposerPillHarmony(), bundle.acquireHideNativeSubagentPillOnWeb()]);
    assert.ok(observeOptions.attributeFilter.includes("style"));
    assert.equal(observeOptions.attributes, true);
    assert.equal(Boolean(observeOptions.characterData), false);
    assert.equal(pill.getAttribute("data-companion-pill-tone"), "active");
    color = "rgb(128, 128, 128)";
    notify([{ type: "attributes", target: { nodeType: 1, closest: () => pill } }]);
    assert.equal(pill.hasAttribute("data-companion-pill-tone"), false);
    if (reverse) releases.reverse();
    for (const release of releases[0]) { release(); release(); }
    assert.ok(doc.documentElement.hasAttribute("data-paseo-hide-native-subagent"));
    assert.ok(doc.getElementById("paseo-companion-pill-harmony"));
    for (const release of releases[1]) release();
    assert.equal(doc.documentElement.hasAttribute("data-paseo-hide-native-subagent"), false);
    assert.equal(doc.getElementById("paseo-companion-pill-harmony"), null);
    assert.ok(foreign.hasAttribute("data-companion-pill-tone"));
  }
});

test("宽布局操作常驻，compact 显示时间，切回失败提示，连点设置串行合并并等待新 revision", async () => {
  const ref = { hostId: "h", id: "w", key: "h:w" };
  const project = { ...ref, id: "p", key: "h:p" };
  const workspace = {
    ref, id: ref.id, name: "work", project, labels: [], createdAt: "2026-12-01T00:00:00Z",
    indicator: "done", status: "done",
  };
  const view = { theme: { colors: { surface0: "#fff" } }, layout: { platform: "web", compact: false }, active: {} };
  const saves = [], errors = [];
  let settings = {
    status: "ready", values: migrateSidebarDisplayPrefs({}), revision: "r1",
    save: (values, revision) => new Promise((resolve) => saves.push({ values, revision, resolve })),
  };
  // Replay React's state slots across renders, controlling when the SDK snapshot changes.
  const slots = [];
  let cursor = 0;
  const effects = [];
  function useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [slots[i], (value) => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
  }
  const mocks = {
    ...uiMocks,
    react: {
      ...uiMocks.react, useState, useReducer: () => [0, () => {}],
      useRef: (current) => useState({ current })[0], useEffect: (fn) => effects.push(fn),
    },
    "react-native": { ...uiMocks["react-native"], Platform: { select: () => "mono" } },
    "@getpaseo/plugin/client": {
      useSettings: () => settings, useHosts: () => [], usePaseo: () => ({}),
      useTranslation: () => ({ t: (key) => key }), useAgents: () => [],
      useWorkspace: (_, select) => select(workspace), useProject: () => project, useProjects: () => [project],
      useWorkspaces: (query) => query.groupBy ? [{ ...query.groupBy(workspace), items: [ref] }] : [],
    },
    "@getpaseo/plugin/client/ui": { Modal: {}, useToast: () => ({ error: (message) => errors.push(message) }) },
    "../icons": { companionIcons: {} },
    "../ui-kit": { headingStyle: () => ({}), captionStyle: () => ({}) },
    "../matter/board-store": {
      getCachedWorkspaceBoardSnapshot: () => null,
      useCachedWorkspaceBoardSnapshot: () => null,
    },
    "../matter/model": matterModel,
    "./comet-border": loadComet(undefined),
    "./workspace-runtime": { useWorkspaceRuntimeMap: () => ({}) },
    "./unread-tracker": { useSideChatUnreadVersion: () => 0, useSideChatObservations() {} },
  };
  const { createStatusFlowSidebarView } = compileStatusModule("sidebar-view")(undefined, mocks);
  const Sidebar = createStatusFlowSidebarView(async () => { throw Error("rejected"); });
  function nodes(node) {
    if (Array.isArray(node)) return node.flatMap(nodes);
    if (!node?.props) return [];
    return [node, ...nodes(node.props.children)];
  }
  function render() {
    cursor = 0;
    const tree = nodes(Sidebar(view));
    for (const effect of effects.splice(0)) effect();
    return tree;
  }
  const tree = render();
  const card = tree.find((n) => n.props.reference === ref);
  const header = tree.find((n) => n.props.projectRef === project);
  const hasButton = (node, label) => nodes(node.type(node.props)).some((n) => n.props.accessibilityLabel === label);
  assert.ok(hasButton(card, "sidebar.moreActions"));
  assert.ok(hasButton(header, "sidebar.addWorkspace"));
  view.layout.compact = true;
  assert.ok(nodes(card.type(card.props)).some((n) => n.props.iso === workspace.createdAt));
  await tree.find((n) => n.props.testID === "status-sidebar-switch-default").props.onPress();
  assert.deepEqual(errors, ["sidebar.switchError"]);

  const press = (tree, label) => tree.find((n) => n.props.label === label).props.onPress();
  press(tree, "sidebar.status");
  const second = render();
  assert.equal(saves.length, 1);
  press(second, "sidebar.breathe");
  press(second, "sidebar.name");
  render();
  saves[0].resolve(true);
  await new Promise(setImmediate);
  render();
  assert.equal(saves.length, 1, "save 已成功但宿主尚未发布 r2");
  settings = { ...settings, values: { ...saves[0].values, branch: true }, revision: "r2" };
  render();
  assert.deepEqual(saves.map((save) => save.revision), ["r1", "r2"]);
  assert.equal(saves[1].values.groupMode, "status");
  assert.equal(saves[1].values.runningEffect, "breathe");
  assert.equal(saves[1].values.titleMode, "name");
  assert.equal(saves[1].values.branch, true);
  saves[1].resolve(true);
  await new Promise(setImmediate);
  settings = { ...settings, values: saves[1].values, revision: "r3" };
  render();
  assert.equal(saves.length, 2);
});

test("侧栏可独立跟踪旁聊完成，移除时仅清除对应主机记录", () => {
  let seen;
  const store = compileStatusModule("unread-tracker", ".ts")(undefined, {
    react: { useEffect: (fn) => fn(), useRef: (initial) => seen ??= { current: initial } },
  });
  const a = { hostId: "a", id: "x", key: "a:x" };
  const b = { hostId: "b", id: "x", key: "b:x" };
  store.useSideChatObservations([{ status: "running", items: [a, b] }]);
  store.useSideChatObservations([{ status: "idle", items: [a, b] }], "a", "x");
  assert.equal(store.isSideChatUnread("a", "x"), false);
  assert.equal(store.isSideChatUnread("b", "x"), true);
  store.useSideChatObservations([{ status: "idle", items: [a] }]);
  assert.equal(store.isSideChatUnread("b", "x"), false);
});

test("同一旁聊胶囊切换主机时保留旧主机未读，当前可见旁聊仅在本主机已读", () => {
  let seen;
  const store = compileStatusModule("unread-tracker", ".ts")(undefined, {
    react: { useEffect: (fn) => fn(), useRef: (initial) => seen ??= { current: initial } },
  });
  let status = "running";
  let visible = null;
  const { createSideChatComposerPill } = compileStatusModule("../companion/pill")(undefined, {
    react: { useMemo: (fn) => fn(), useState: (v) => [v] },
    "react/jsx-runtime": { jsx: (_, props) => props },
    "@getpaseo/plugin/client": {
      useTranslation: () => ({ t: (key) => key }), useAgent: () => true, usePaseo() {}, useHosts: () => [],
      useWorkspaceLayout: () => visible,
      useAgents: ({ hosts: [hostId], where, groupBy }) => {
        const item = { hostId, id: "x", key: hostId + ":x" };
        if (!where) return [{ key: "aside", items: [item] }];
        const agent = { ...idleAgent, ...item, status, parentAgent: { hostId, id: "main" } };
        return where(agent) ? [{ key: groupBy(agent), items: [item] }] : [];
      },
    },
    "@getpaseo/plugin/client/ui": { useToast() {} },
    "../settings": { useCompanionPreferences: () => ({ enableCompanion: true }) },
    "../icons": { companionIcons: {} },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({}) },
    "../status/model": model,
    "../status/unread-tracker": { ...store, useSideChatUnreadVersion() {} },
    "./model": { sideChatSource: () => "main" },
  });
  const Pill = createSideChatComposerPill({});
  const render = (id) => Pill({ host: { id }, workspaceId: "w", agentId: "main", layout: {} });
  render("a");
  status = "idle";
  render("a");
  assert.equal(render("a").status, "unread");
  status = "running";
  render("b");
  status = "idle";
  render("b");
  assert.ok(store.isSideChatUnread("b", "x"));
  visible = "x";
  render("b");
  assert.equal(store.isSideChatUnread("b", "x"), false);
  assert.ok(store.isSideChatUnread("a", "x"));
});

test("sidebar-view: 移动端更紧凑档行高/热区对称、桌面端保原值且空 metaRow 不占位", () => {
  const flattenStyle = (styleValue) => {
    if (!styleValue) return {};
    if (Array.isArray(styleValue)) {
      return styleValue.reduce((acc, item) => ({ ...acc, ...flattenStyle(item) }), {});
    }
    return typeof styleValue === "object" ? styleValue : {};
  };
  const collectNodes = (node) => {
    if (Array.isArray(node)) return node.flatMap(collectNodes);
    if (!node || typeof node !== "object" || !node.props) return [];
    return [node, ...collectNodes(node.props.children)];
  };

  const workspaceRef = { hostId: "h1", id: "ws1", key: "h1:ws1" };
  const projectRef = { hostId: "h1", id: "p1", key: "h1:p1", displayName: "home-repo" };
  let workspaceData = {
    ...workspaceRef,
    name: "home-repo",
    title: "工作总台",
    branch: "main",
    directory: "/repo/home-repo",
    createdAt: "2026-12-31T00:00:00.000Z",
    lastPromptAt: "2026-12-31T03:00:00.000Z",
    pinnedAt: null,
    background: false,
    labels: [],
    project: projectRef,
    projectName: "home-repo",
    diffStat: null,
  };
  let settingsValues = {
    branch: false,
    project: false,
    host: true,
    pr: false,
    service: false,
    labels: false,
    waiting: false,
    heartbeat: false,
    checks: false,
    companionStatus: false,
    diffStat: false,
    lastActivity: true,
    titleMode: "title",
  };

  const { createStatusFlowSidebarView } = compileStatusModule("sidebar-view")(undefined, {
    react: {
      memo: (component) => component,
      useMemo: (factory) => factory(),
      useEffect: () => {},
      useRef: (initial) => ({ current: initial }),
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
      useReducer: (_reducer, initial) => [initial, () => {}],
    },
    "react/jsx-runtime": {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: "Fragment",
    },
    "react-native": {
      Platform: { OS: "android", select: (options) => options.android ?? options.default },
      StyleSheet: { create: (sheet) => sheet, hairlineWidth: 1 },
      Pressable: "Pressable",
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useSettings: () => ({
        status: "ready",
        values: migrateSidebarDisplayPrefs(settingsValues),
        revision: "r1",
        save: async () => true,
      }),
      useHosts: () => [{ serverId: "h1", label: "佟领" }],
      usePaseo: () => ({}),
      useTranslation: () => ({ t: (key) => key }),
      useAgents: () => [],
      useWorkspace: (_ref, select) => select(workspaceData),
      useProject: () => projectRef,
      useProjects: () => [projectRef],
      useWorkspaces: (query) => (query.groupBy ? [{ ...query.groupBy(workspaceData), items: [workspaceRef] }] : []),
      openExternalUrl: async () => {},
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      Modal: "Modal",
      ProjectIcon: "ProjectIcon",
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      copyText: async () => {},
      useToast: () => ({ error: () => {}, success: () => {} }),
    },
    "../icons": { companionIcons: { more: "more", host: "host", branch: "branch", folder: "folder" } },
    "../ui-kit": {
      CompactButton: "CompactButton",
      headingStyle: () => ({ fontSize: 14 }),
      captionStyle: () => ({ fontSize: 12, color: "#666666" }),
    },
    "../matter/board-store": {
      getCachedWorkspaceBoardSnapshot: () => null,
      useCachedWorkspaceBoardSnapshot: () => null,
    },
    "../matter/global-inbox-store": {
      GlobalInboxDriver: "GlobalInboxDriver",
      getGlobalWorkspaceSignal: () => null,
      summarizeGlobalWorkspaceSignal: () => null,
      useGlobalWorkspaceSignal: () => null,
      useKnownSurfaceHostId: () => "h1",
      useMultiHostGlobalInbox: () => ({ items: [] }),
    },
    "../matter/model": matterModel,
    "../settings": { useCompanionPreferences: () => ({ enableCompanion: false }) },
    "./comet-border": loadComet(undefined),
    "./workspace-runtime": { useWorkspaceRuntimeMap: () => ({}) },
    "./unread-tracker": {
      explorerAgentId: () => null,
      isSideChatUnread: () => false,
      markSideChatViewed: () => {},
      useSideChatObservations: () => {},
      useSideChatUnreadVersion: () => 0,
    },
  });

  const Sidebar = createStatusFlowSidebarView(async () => {});
  const theme = {
    colors: {
      surface0: "#ffffff",
      surface1: "#f5f5f5",
      surface2: "#e8e8e8",
      border: "#dddddd",
      foreground: "#111111",
      foregroundMuted: "#666666",
      accent: "#16a34a",
      accentForeground: "#ffffff",
      statusSuccess: "#16a34a",
      statusWarning: "#d97706",
      statusDanger: "#dc2626",
    },
  };
  const renderCardNodes = (compactMode) => {
    const sidebarNodes = collectNodes(
      Sidebar({
        active: { workspace: workspaceRef },
        layout: { platform: compactMode ? "android" : "web", compact: compactMode },
        theme,
        onOpenWorkspace: () => {},
        onOpenProject: () => {},
      }),
    );
    const cardElement = sidebarNodes.find((item) => item.props?.reference === workspaceRef);
    assert.ok(cardElement, "应渲染 WorkspaceCard");
    return collectNodes(cardElement.type(cardElement.props));
  };

  const compactNodes = renderCardNodes(true);
  const compactCardPressable = compactNodes.find((item) => item.props?.testID === "status-sidebar-ws-ws1");
  const compactInnerStyle = flattenStyle(compactCardPressable.props.style);
  assert.equal(compactInnerStyle.paddingVertical, 5.5);
  assert.equal(compactInnerStyle.gap, 2);
  assert.equal(compactInnerStyle.position, "relative");

  const compactTitleNode = compactNodes.find((item) => item.type === "Text" && item.props.children === "工作总台");
  const compactTitleStyle = flattenStyle(compactTitleNode.props.style);
  assert.equal(compactTitleStyle.fontSize, 12.5);
  assert.equal(compactTitleStyle.lineHeight, 17);
  assert.equal(compactTitleStyle.includeFontPadding, false);
  assert.equal(compactTitleStyle.textAlignVertical, "center");

  const compactCardDirectChildren = (Array.isArray(compactCardPressable.props.children)
    ? compactCardPressable.props.children
    : [compactCardPressable.props.children]
  ).filter(Boolean);
  const compactMoreBtn = compactCardDirectChildren.find((item) => item.props?.accessibilityLabel === "sidebar.moreActions");
  assert.ok(compactMoreBtn, "移动端 More 按钮应直挂 wsCardInner，避免被 18dp 顶行父容器在 iOS 截断");
  const compactMoreStyle = flattenStyle(compactMoreBtn.props.style({ pressed: false }));
  assert.equal(compactMoreStyle.position, "absolute");
  assert.equal(compactMoreStyle.top, 0);
  assert.equal(compactMoreStyle.right, 0);
  assert.equal(compactMoreStyle.width, 38);
  assert.equal(compactMoreStyle.height, 36);
  assert.deepEqual({ ...compactMoreBtn.props.hitSlop }, { top: 0, bottom: 4, left: 4, right: 0 });
  assert.ok(
    compactMoreStyle.width + compactMoreBtn.props.hitSlop.left + compactMoreBtn.props.hitSlop.right >= 40,
    "移动端 More 水平触控热区需 >= 40dp",
  );
  assert.ok(
    compactMoreStyle.height + compactMoreBtn.props.hitSlop.top + compactMoreBtn.props.hitSlop.bottom >= 40,
    "移动端双行卡 More 垂直触控热区需 >= 40dp 且完全落于 46dp 卡片内",
  );
  assert.ok(
    compactMoreStyle.height + compactMoreBtn.props.hitSlop.bottom <= 46,
    "双行卡 More 热区底边不超出卡片高度，零邻卡串扰",
  );

  const compactRightSlot = compactNodes.find(
    (item) => item.type === "View" && flattenStyle(item.props.style).position === "relative" && flattenStyle(item.props.style).minWidth === 24,
  );
  assert.equal(flattenStyle(compactRightSlot.props.style).height, 18);

  const compactAgeComponent = compactNodes.find((item) => item.props?.iso === workspaceData.lastPromptAt);
  const compactAgeElement = compactAgeComponent.type(compactAgeComponent.props);
  const compactAgeStyle = flattenStyle(compactAgeElement.props.style);
  assert.equal(compactAgeStyle.lineHeight, 15);
  assert.equal(compactAgeStyle.includeFontPadding, false);
  assert.equal(compactAgeStyle.opacity, 0.82);

  const compactMetaNode = compactNodes.find((item) => item.type === "Text" && item.props.children === "佟领");
  const compactMetaStyle = flattenStyle(compactMetaNode.props.style);
  assert.equal(compactMetaStyle.fontSize, 11);
  assert.equal(compactMetaStyle.lineHeight, 15);
  assert.equal(compactMetaStyle.includeFontPadding, false);
  const compactMetaRow = compactCardDirectChildren.find((item) => flattenStyle(item.props?.style).flexWrap === "wrap");
  assert.ok(compactMetaRow, "双行卡应渲染 metaRow");
  const compactMetaRowStyle = flattenStyle(compactMetaRow.props.style);
  assert.equal(compactMetaRowStyle.paddingRight, 34, "移动端 metaRow 右侧需预留 34dp 防 More 热区遮挡 PR 等交互芯片");
  assert.ok(
    compactInnerStyle.paddingRight + compactMetaRowStyle.paddingRight >
      compactMoreStyle.width + compactMoreBtn.props.hitSlop.left,
    "metaRow 右侧留白总宽（43dp）必须严格大于 More 有效左探宽（42dp）",
  );
  let moreStoppedPropagation = false;
  compactMoreBtn.props.onPress({
    stopPropagation() {
      moreStoppedPropagation = true;
    },
  });
  assert.equal(moreStoppedPropagation, true, "点击移动端 More 按钮应阻止事件冒泡至外层卡片");

  const desktopNodes = renderCardNodes(false);
  const desktopCardPressable = desktopNodes.find((item) => item.props?.testID === "status-sidebar-ws-ws1");
  assert.equal(flattenStyle(desktopCardPressable.props.style).paddingVertical, 6);
  const desktopCardDirectChildren = (Array.isArray(desktopCardPressable.props.children)
    ? desktopCardPressable.props.children
    : [desktopCardPressable.props.children]
  ).filter(Boolean);
  const desktopMetaRow = desktopCardDirectChildren.find((item) => flattenStyle(item.props?.style).flexWrap === "wrap");
  assert.equal(flattenStyle(desktopMetaRow.props.style).paddingRight, undefined, "桌面端 metaRow 不额外追加右侧留白");
  const desktopMoreBtn = desktopNodes.find((item) => item.props?.accessibilityLabel === "sidebar.moreActions");
  const desktopMoreStyle = flattenStyle(desktopMoreBtn.props.style({ pressed: false }));
  assert.equal(desktopMoreStyle.width, 24);
  assert.equal(desktopMoreStyle.height, 24);
  assert.deepEqual({ ...desktopMoreBtn.props.hitSlop }, { top: 6, bottom: 6, left: 6, right: 6 });
  const desktopRightSlot = desktopNodes.find(
    (item) => item.type === "View" && flattenStyle(item.props.style).position === "relative" && flattenStyle(item.props.style).minWidth === 24,
  );
  assert.equal(flattenStyle(desktopRightSlot.props.style).height, 24);
  const desktopAgeComponent = desktopNodes.find((item) => item.props?.iso === workspaceData.lastPromptAt);
  const desktopAgeStyle = flattenStyle(desktopAgeComponent.type(desktopAgeComponent.props).props.style);
  assert.equal(desktopAgeStyle.opacity, undefined, "桌面端时间不降不透明度");
  const desktopMetaNode = desktopNodes.find((item) => item.type === "Text" && item.props.children === "佟领");
  assert.equal(flattenStyle(desktopMetaNode.props.style).lineHeight, undefined, "桌面端 caption 元数据保持默认行高");

  settingsValues = { ...settingsValues, host: false };
  const noMetaNodes = renderCardNodes(true);
  const noMetaPressable = noMetaNodes.find((item) => item.props?.testID === "status-sidebar-ws-ws1");
  const noMetaDirectChildren = (Array.isArray(noMetaPressable.props.children)
    ? noMetaPressable.props.children
    : [noMetaPressable.props.children]
  ).filter(Boolean);
  const renderedCardRows = noMetaDirectChildren.filter((item) => item.props?.accessibilityLabel !== "sidebar.moreActions");
  assert.equal(renderedCardRows.length, 1, "无任何元数据字段时不应渲染空 metaRow");
  const singleLineMoreBtn = noMetaDirectChildren.find((item) => item.props?.accessibilityLabel === "sidebar.moreActions");
  const singleLineMoreStyle = flattenStyle(singleLineMoreBtn.props.style({ pressed: false }));
  assert.equal(singleLineMoreStyle.height, 29, "单行卡 More 布局高度收拢至卡片内 29dp");
  assert.deepEqual({ ...singleLineMoreBtn.props.hitSlop }, { top: 2, bottom: 2, left: 4, right: 0 });
});
