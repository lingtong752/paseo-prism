import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import { z } from "zod";
import * as sdk from "@getpaseo/plugin";
import { prismMessages } from "../client/messages.ts";
import { statusMessages } from "../client/status/messages.ts";
import * as chatTypographySettings from "../shared/chat-typography-settings.ts";
import * as matterSettings from "../shared/matter-settings.ts";
import * as preferencesSettingsMod from "../shared/preferences-settings.ts";
import * as sidebarDisplay from "../shared/sidebar-display-settings.ts";
import {
  acquireChatTypographyConsumer,
  buildChatTypographyCss,
  CHAT_TYPOGRAPHY_STYLE_ID,
  createChatTypographyController,
  normalizeChatTypographyPrefs,
  resetChatTypographyControllerForTests,
} from "../client/host-compat/chat-typography.ts";
import { HOST_COMPAT_REGISTRY_SYMBOL } from "../client/host-compat/lease.ts";
import * as nativeChatMarkdown from "../client/native-chat-markdown.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..");

function createFakeDocument() {
  const elementsById = new Map();
  const headChildren = [];

  const makeElement = (tagName) => {
    const attrs = new Map();
    const node = {
      tagName: String(tagName).toUpperCase(),
      _id: "",
      textContent: "",
      parentNode: null,
      get id() {
        return this._id;
      },
      set id(val) {
        if (this._id && elementsById.get(this._id) === this) {
          elementsById.delete(this._id);
        }
        this._id = String(val ?? "");
        if (this._id && this.parentNode) {
          elementsById.set(this._id, this);
        }
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      hasAttribute(name) {
        return attrs.has(name);
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      remove() {
        const idx = headChildren.indexOf(this);
        if (idx >= 0) headChildren.splice(idx, 1);
        if (this._id && elementsById.get(this._id) === this) {
          elementsById.delete(this._id);
        }
        this.parentNode = null;
      },
    };
    return node;
  };

  const head = {
    children: headChildren,
    appendChild(child) {
      child.parentNode = head;
      headChildren.push(child);
      if (child._id) elementsById.set(child._id, child);
      return child;
    },
  };

  return {
    head,
    documentElement: head,
    body: head,
    createElement(tag) {
      return makeElement(tag);
    },
    getElementById(id) {
      return elementsById.get(id) ?? null;
    },
  };
}

function loadIsolatedHostCompat(bundleTag, sharedRegistry) {
  const cache = new Map();
  const loadModule = (relPath) => {
    const absPath = resolve(REPO_ROOT, relPath);
    if (cache.has(absPath)) return cache.get(absPath).exports;
    const source = readFileSync(absPath, "utf8");
    const js = ts.transpileModule(source, {
      fileName: absPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    const mod = { exports: {} };
    cache.set(absPath, mod);
    const localRequire = (specifier) => {
      if (specifier === "react") {
        return { useState: (v) => [typeof v === "function" ? v() : v, () => {}], useEffect: () => {} };
      }
      if (!specifier.startsWith(".")) {
        throw new Error(`Unexpected external require(${JSON.stringify(specifier)}) in ${relPath}`);
      }
      const baseDir = dirname(absPath);
      const withExt = specifier.endsWith(".ts") ? specifier : `${specifier}.ts`;
      const target = resolve(baseDir, withExt);
      const nextRel = target.slice(REPO_ROOT.length + 1);
      return loadModule(nextRel);
    };
    const sandbox = {
      module: mod,
      exports: mod.exports,
      require: localRequire,
      globalThis: sharedRegistry,
      console,
      Symbol,
      Set,
      Map,
      WeakMap,
      Date,
      Math,
      Object,
      Array,
      String,
      Number,
      Boolean,
    };
    vm.runInNewContext(js, sandbox, { filename: `${relPath}#${bundleTag}` });
    return mod.exports;
  };
  return loadModule("client/host-compat/index.ts");
}

function createMiniRenderer() {
  const instances = new Map();
  let activeInstance = null;

  const react = {
    useState(initial) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (inst.hooks.length <= idx) {
        inst.hooks.push(typeof initial === "function" ? initial() : initial);
      }
      const setState = (next) => {
        const prev = inst.hooks[idx];
        inst.hooks[idx] = typeof next === "function" ? next(prev) : next;
      };
      return [inst.hooks[idx], setState];
    },
    useRef(initial) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (inst.hooks.length <= idx) {
        inst.hooks.push({ current: initial });
      }
      return inst.hooks[idx];
    },
    useEffect(fn, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.hooks[idx];
      const changed =
        !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        inst.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = fn();
          inst.hooks[idx] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
        });
      }
    },
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
  };

  const Fragment = Symbol("Fragment");
  const jsx = (type, props) => ({ type, props: props ?? {} });

  function renderComponent(Component, props, key = "root") {
    let inst = instances.get(key);
    if (!inst) {
      inst = { hooks: [], cursor: 0, pendingEffects: [] };
      instances.set(key, inst);
    }
    inst.cursor = 0;
    inst.pendingEffects = [];
    activeInstance = inst;
    let tree;
    try {
      tree = Component(props);
    } finally {
      activeInstance = null;
    }
    const effects = inst.pendingEffects.splice(0);
    for (const run of effects) run();
    return tree;
  }

  function unmount(key = "root") {
    const inst = instances.get(key);
    if (!inst) return;
    for (const hook of inst.hooks) {
      if (hook && typeof hook === "object" && typeof hook.cleanup === "function") {
        hook.cleanup();
      }
    }
    instances.delete(key);
  }

  return { react, jsx, Fragment, renderComponent, unmount };
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props && "children" in node.props) {
    findNodes(node.props.children, predicate, out);
  }
  return out;
}

function loadTsx(relPath, mocks) {
  const absPath = resolve(REPO_ROOT, relPath);
  const source = readFileSync(absPath, "utf8");
  const js = ts.transpileModule(source, {
    fileName: absPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const mod = { exports: {} };
  const fn = new Function("exports", "require", "module", js);
  fn(
    mod.exports,
    (spec) => {
      if (spec in mocks) return mocks[spec];
      throw new Error(`Unexpected require(${JSON.stringify(spec)}) in ${relPath}`);
    },
    mod,
  );
  return mod.exports;
}

const mockTheme = {
  mode: "light",
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f5f5",
    surface2: "#e8e8e8",
    border: "#d4d4d8",
    foreground: "#111827",
    foregroundMuted: "#6b7280",
    accent: "#2563eb",
    accentForeground: "#ffffff",
  },
};

test("chat-typography-settings: 并入 preferences v2、默认值与老 4 项布尔配置自动剥离兼容", () => {
  assert.equal("chatTypographySettings" in chatTypographySettings, false);
  assert.equal("CHAT_TYPOGRAPHY_DENSITY_PRESETS" in chatTypographySettings, false);
  assert.equal("resolveChatTypographyDensityPreset" in chatTypographySettings, false);
  assert.equal("summarizeChatTypographyCustomizations" in chatTypographySettings, false);

  assert.equal(preferencesSettingsMod.preferencesSettings.id, "preferences");
  assert.equal(preferencesSettingsMod.preferencesSettings.scope, "device");
  assert.equal(preferencesSettingsMod.preferencesSettings.version, 2);
  assert.equal(preferencesSettingsMod.defaultPreferences.chatTypographyEnabled, true);
  assert.equal(preferencesSettingsMod.defaultPreferences.chatTypographyDensity, "efficient");
  assert.deepEqual(chatTypographySettings.defaultChatTypographyPrefs, {
    enabled: true,
    density: "efficient",
  });

  // Legacy persisted JSON with old 4 fine-tune booleans parses cleanly and strips obsolete keys
  const legacyParsed = chatTypographySettings.chatTypographySchema.safeParse({
    enabled: true,
    density: "balanced",
    quietProcessRails: false,
    distinctLinks: false,
    compactUserBubble: true,
    compactTablesAndCode: false,
    obsoleteKey: "ignored",
  });
  assert.equal(legacyParsed.success, true);
  assert.deepEqual(legacyParsed.data, {
    enabled: true,
    density: "balanced",
  });

  assert.deepEqual(
    preferencesSettingsMod.extractChatTypographyPrefs({
      chatTypographyEnabled: false,
      chatTypographyDensity: "tight",
    }),
    { enabled: false, density: "tight" },
  );
  assert.deepEqual(chatTypographySettings.resolveEffectiveChatTypographyPrefs({ density: "unknown" }), {
    enabled: true,
    density: "efficient",
  });
  assert.deepEqual(normalizeChatTypographyPrefs({ density: "unknown" }), {
    enabled: true,
    density: "efficient",
  });
});

test("buildChatTypographyCss: 100% 跟随宿主主题变量、严守高密主次设计红线与三档密度联动", () => {
  assert.equal(buildChatTypographyCss({ enabled: false }), "");

  const efficientCss = buildChatTypographyCss({ enabled: true, density: "efficient" });
  assert.ok(efficientCss.includes("var(--colors-foreground"));
  assert.ok(efficientCss.includes("var(--colors-surface0"));
  assert.ok(efficientCss.includes("var(--colors-accent"));
  assert.ok(efficientCss.includes("color-mix(in srgb, var(--prism-fg) 78%, var(--prism-bg))"));
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(efficientCss), "不得硬编码十六进制主题色");
  const thBlock = efficientCss.match(/\.enrm-text th \{[^}]*\}/)?.[0] ?? "";
  assert.ok(thBlock.includes("text-align: left;"), "表头默认左对齐且不加 !important 以保留显式右对齐");
  assert.ok(!thBlock.includes("text-align: left !important"), "表头左对齐不得覆盖 Markdown 显式列对齐");

  // H2 不放左侧绿杠，仅 blockquote 独占 3px accent 左竖标
  const h2Block = efficientCss.match(/\.enrm-text h2 \{[^}]*\}/)?.[0] ?? "";
  assert.ok(h2Block.includes("border-top: 1px solid"), "H2 使用淡顶线分节");
  assert.ok(!h2Block.includes("border-left"), "H2 不得带彩色左竖杠");
  const blockquoteBlock = efficientCss.match(/\.enrm-text blockquote \{[^}]*\}/)?.[0] ?? "";
  assert.ok(blockquoteBlock.includes("border-left: 3px solid var(--prism-accent) !important;"));
  assert.ok(efficientCss.includes("blockquote > :last-child"), "引用块末子元素去除多余底距");
  assert.ok(efficientCss.includes("li > ul") && efficientCss.includes("li:last-child"), "嵌套列表与末尾列表项收紧底距");

  // 过程条消除宿主 -13px 负边距对齐正文基线；仅折叠态顶层行画 1.5px 中性细轨且展开态/嵌套项无双边框
  const processBaseBlock = efficientCss.match(/\[data-testid="turn-summary"\] \{[^}]*\}/)?.[0] ?? "";
  assert.ok(processBaseBlock.includes("margin-left: 0 !important;"));
  assert.ok(processBaseBlock.includes("margin-right: 0 !important;"));
  assert.ok(processBaseBlock.includes("opacity: 1 !important;"));
  assert.ok(!processBaseBlock.includes("border-left"), "展开态卡片外层不得再叠左竖线");
  const collapsedRailBlock =
    efficientCss.match(
      /\[data-testid="turn-summary"\]:not\(:has\(\[aria-expanded="true"\]\)\):not\(:has\(> div \+ div\)\) \{[^}]*\}/,
    )?.[0] ?? "";
  assert.ok(collapsedRailBlock.includes("border-left: 1.5px solid"));
  const nestedBadgeBlock =
    efficientCss.match(/\[data-testid="tool-call-group"\] \[data-testid="tool-call-badge"\] \{[^}]*\}/)?.[0] ?? "";
  assert.ok(nestedBadgeBlock.includes("border-left: 0 !important;"), "组内嵌套工具项复用宿主 IndentRail 不画双轨");
  assert.ok(!efficientCss.includes("opacity: 0.64"));

  // 链接三轨分流：外链带 text-presentation 箭头，本地文件默认中性灰且 hover 亮主色，锚点虚线
  assert.ok(efficientCss.includes('content: "\\2197\\FE0E";'));
  assert.ok(efficientCss.includes('a[data-paseo-markdown-recognized-link="true"]'));
  assert.ok(efficientCss.includes('a[href^="#"]'));

  // 普通 inline code 去硬边降躁，本地文件链接静态带宿主主色微 tint 与细边以便未悬停即可区分
  const inlineCodeBlock =
    efficientCss.match(/:not\(a\):not\(\[data-paseo-markdown-tag="pre"\]\) > code \{[^}]*\}/)?.[0] ?? "";
  assert.ok(inlineCodeBlock.includes("border: 0 !important;"), "普通 inline code 去除 1px 硬边框");
  assert.ok(
    inlineCodeBlock.includes("background: color-mix(in srgb, var(--prism-control) 68%, transparent) !important;"),
    "普通 inline code 降为柔和轻底",
  );
  assert.ok(inlineCodeBlock.includes("line-height: 1.25 !important;"), "普通 inline code 收紧行盒释放垂直呼吸缝");
  const fileLinkBlock =
    efficientCss.match(/a\[data-paseo-markdown-recognized-link="true"\],\n[^\n]+\{[^}]*\}/)?.[0] ?? "";
  assert.ok(
    fileLinkBlock.includes("color: color-mix(in srgb, var(--prism-accent) 78%, var(--prism-fg)) !important;"),
    "可点击本地文件链接静态态带主色微 tint",
  );
  assert.ok(
    fileLinkBlock.includes("background: color-mix(in srgb, var(--prism-accent) 5.5%, var(--prism-raised)) !important;"),
    "可点击本地文件链接静态态使用宿主主色派生底色",
  );
  assert.ok(
    fileLinkBlock.includes("border: 1px solid color-mix(in srgb, var(--prism-accent) 24%, var(--prism-border)) !important;"),
    "可点击本地文件链接保留柔和细边区分普通 code",
  );

  // 不使用脆弱的 p:has(> :is(strong, b):only-child) 避免误伤含单个加粗短语的普通段落；精确校验嵌套列表退层与底部 footer 呼吸缝
  assert.ok(
    !efficientCss.includes(":only-child"),
    "不应通过 :only-child 误给普通正文段落强加分节顶线",
  );
  const nestedListBlock = efficientCss.match(/li > ul > li,\n[^\n]*li > ol > li,\n[^\n]*li > ul > li > p,\n[^\n]*li > ol > li > p \{[^}]*\}/)?.[0] ?? "";
  assert.ok(
    nestedListBlock.includes("color: color-mix(in srgb, var(--prism-fg) 70%, var(--prism-bg)) !important;"),
    "嵌套列表（含宽松列表段落）正文轻度退层至 70%",
  );
  const nestedMarkerBlock = efficientCss.match(/li > ul > li::marker,\n[^\n]*li > ol > li::marker \{[^}]*\}/)?.[0] ?? "";
  assert.ok(
    nestedMarkerBlock.includes("color: var(--prism-extra-muted) !important;"),
    "嵌套列表项目符号使用次级弱化色",
  );
  const footerBlock = efficientCss.match(/\[data-testid="turn-footer"\] \{[^}]*\}/)?.[0] ?? "";
  assert.ok(footerBlock.includes("margin-top: 9px !important;"), "efficient 档 turn-footer 增加上方呼吸缝");
  assert.ok(footerBlock.includes("padding-top: 6px !important;"), "turn-footer 顶部内边距略增防贴字");

  // 三档密度参数区分
  const tightCss = buildChatTypographyCss({ density: "tight" });
  const balancedCss = buildChatTypographyCss({ density: "balanced" });
  assert.ok(tightCss.includes("font-size: 13px !important;") && tightCss.includes("line-height: 1.42 !important;"));
  assert.ok(efficientCss.includes("font-size: 13.5px !important;") && efficientCss.includes("line-height: 1.48 !important;"));
  assert.ok(balancedCss.includes("font-size: 14px !important;") && balancedCss.includes("line-height: 1.56 !important;"));

  // 三档密度自动收敛：tight / efficient 启用紧凑表格、代码块与用户气泡；balanced 自动放宽同时保留过程轨与三轨链接
  assert.ok(tightCss.includes('data-testid="user-message"'));
  assert.ok(tightCss.includes('[data-testid="assistant-message"] [data-paseo-markdown-tag="pre"]'));
  assert.ok(tightCss.includes("border-collapse: collapse"));
  assert.ok(efficientCss.includes('data-testid="user-message"'));
  assert.ok(efficientCss.includes("border-collapse: collapse"));
  assert.ok(balancedCss.includes('data-testid="tool-call-group"'));
  assert.ok(balancedCss.includes('a[href^="https://"]::after'));
  assert.ok(!balancedCss.includes('data-testid="user-message"'));
  assert.ok(!balancedCss.includes('[data-testid="assistant-message"] [data-paseo-markdown-tag="pre"]'));
  assert.ok(!balancedCss.includes("border-collapse: collapse"));
});

test("chat-typography controller & consumer: 挂载、热更新、多消费方引用计数、禁用卸载与非 Web 静默降级", () => {
  resetChatTypographyControllerForTests();
  const doc = createFakeDocument();

  // 非 Web / null document 静默 no-op
  const ctrl = createChatTypographyController();
  assert.equal(ctrl.sync({ enabled: true }, null), false);
  assert.equal(ctrl.getActiveCss(), "");

  // 多消费方引用计数
  const c1 = acquireChatTypographyConsumer({ enabled: true, density: "efficient" }, doc);
  const c2 = acquireChatTypographyConsumer({ enabled: true, density: "efficient" }, doc);
  const styleNode = doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID);
  assert.ok(styleNode, "挂载后应生成共享 <style>");
  assert.ok(styleNode.textContent.includes("line-height: 1.48 !important;"));

  // 原地切换密度不丢失节点
  assert.equal(c1.update({ enabled: true, density: "tight" }), true);
  assert.equal(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID), styleNode);
  assert.ok(styleNode.textContent.includes("line-height: 1.42 !important;"));

  // 释放第一个消费方时保留样式
  c1.release();
  assert.equal(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID), styleNode);

  // 关闭总开关立即清理样式，再次开启重新注入
  assert.equal(c2.update({ enabled: false }), false);
  assert.equal(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID), null);
  assert.equal(c2.update({ enabled: true, density: "balanced" }), true);
  assert.ok(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID)?.textContent.includes("line-height: 1.56 !important;"));

  // 最后一个消费方释放后彻底清理
  c2.release();
  assert.equal(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID), null);
  resetChatTypographyControllerForTests();
});

test("chat-typography 跨 bundle 热重载租约：正序与逆序卸载均仅在最后持有者退出时移除 <style>", () => {
  for (const reverseOrder of [false, true]) {
    const sharedGlobal = { [HOST_COMPAT_REGISTRY_SYMBOL]: undefined };
    const doc = createFakeDocument();
    const bundleA = loadIsolatedHostCompat("a", sharedGlobal);
    const bundleB = loadIsolatedHostCompat("b", sharedGlobal);

    const cleanupA = bundleA.installHostCompat({ doc });
    const consumerA = bundleA.acquireChatTypographyConsumer({ enabled: true, density: "efficient" }, doc);
    const cleanupB = bundleB.installHostCompat({ doc });
    const consumerB = bundleB.acquireChatTypographyConsumer({ enabled: true, density: "tight" }, doc);

    const mountedStyle = doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID);
    assert.ok(mountedStyle, "交叠挂载时应存在单一共享 <style>");

    if (!reverseOrder) {
      consumerA.release();
      cleanupA();
      assert.equal(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID), mountedStyle, "卸载旧 bundle 后新 bundle 仍保留样式");
      consumerB.release();
      cleanupB();
    } else {
      consumerB.release();
      cleanupB();
      assert.equal(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID), mountedStyle, "逆序卸载后剩余 bundle 仍保留样式");
      consumerA.release();
      cleanupA();
    }

    assert.equal(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID), null, "最后持有者卸载后彻底归零");
  }
});

test("ChatTypographyBridge: Web 端同步注入，iOS/Android 原生端静默跳过", () => {
  const renderer = createMiniRenderer();
  const events = [];
  const bridgeMod = loadTsx("client/chat-typography-bridge.tsx", {
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "react-native": { View: "View" },
    "@getpaseo/plugin/client": {
      useSettings: () => ({ status: "ready", values: { ...preferencesSettingsMod.defaultPreferences } }),
    },
    "../shared/chat-typography-settings": chatTypographySettings,
    "../shared/preferences-settings": preferencesSettingsMod,
    "./host-compat": {
      acquireChatTypographyConsumer: (prefs) => {
        events.push({ type: "acquire", density: prefs.density });
        return {
          update: (next) => {
            events.push({ type: "update", density: next.density });
            return true;
          },
          release: () => {
            events.push({ type: "release" });
          },
        };
      },
    },
  });

  renderer.renderComponent(bridgeMod.ChatTypographyBridge, { layout: { platform: "ios" } }, "ios-bridge");
  assert.equal(events.length, 0, "iOS 端不得触发 Web 样式注入");

  renderer.renderComponent(bridgeMod.ChatTypographyBridge, { layout: { platform: "web" } }, "web-bridge");
  assert.deepEqual(events, [{ type: "acquire", density: "efficient" }]);

  renderer.unmount("web-bridge");
  assert.deepEqual(events, [
    { type: "acquire", density: "efficient" },
    { type: "release" },
  ]);
});

test("ChatTypographySettingsSection: 总开关、三档密度联动预设写入、移除微调抽屉与双语对齐", async () => {
  const enKeys = Object.keys(prismMessages.resources.en).filter((k) => k.startsWith("chatTypography")).sort();
  const zhKeys = Object.keys(prismMessages.resources["zh-CN"]).filter((k) => k.startsWith("chatTypography")).sort();
  assert.deepEqual(zhKeys, enKeys, "en 与 zh-CN 的 chatTypography 键名必须 100% 对齐");
  assert.equal(enKeys.length, 12);
  assert.equal(enKeys.includes("chatTypographyFineTune"), false);

  const renderer = createMiniRenderer();
  const saves = [];
  const synced = [];
  let prefState = {
    status: "ready",
    values: { ...preferencesSettingsMod.defaultPreferences },
    revision: "rev-1",
    saving: false,
    saveError: null,
    error: null,
    reload: async () => {},
    save: async (values, revision) => {
      saves.push({ values, revision });
      prefState = { ...prefState, values, revision: `rev-${saves.length + 1}` };
      return true;
    },
  };

  const settingsMod = loadTsx("client/settings.tsx", {
    "@getpaseo/plugin": sdk,
    zod: { z },
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "react-native": {
      StyleSheet: { create: (v) => v, hairlineWidth: 1 },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useSettings: (def) =>
        def?.id === "preferences"
          ? prefState
          : { status: "ready", values: {}, revision: "p1", save: async () => true, reload: async () => {} },
      useTranslation: () => ({
        t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
      }),
    },
    "@getpaseo/plugin/client/ui": {
      ScrollView: "ScrollView",
      SettingsCard: "SettingsCard",
      SettingsSection: "SettingsSection",
      SettingsSwitch: "SettingsSwitch",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../shared/matter-settings": matterSettings,
    "../shared/chat-typography-settings": chatTypographySettings,
    "../shared/preferences-settings": preferencesSettingsMod,
    "../shared/sidebar-display-settings": sidebarDisplay,
    "./chat-typography-bridge": {
      useSyncChatTypography: (prefs, platform) => synced.push({ prefs: { ...prefs }, platform }),
    },
    "./matter/settings-section": { MatterOrchestrationSettingsSection: "MatterOrchestrationSettingsSection" },
    "./messages": { prismMessages },
    "./ui-kit": { CompactButton: "CompactButton", captionStyle: () => ({}), headingStyle: () => ({}) },
  });

  const { ChatTypographySettingsSection } = settingsMod;
  const render = () => {
    let node = renderer.renderComponent(ChatTypographySettingsSection, {
      theme: mockTheme,
      compact: false,
      platform: "web",
    });
    let depth = 0;
    while (node && typeof node === "object" && typeof node.type === "function") {
      node = renderer.renderComponent(node.type, node.props, `chat-typo-${depth++}`);
    }
    return node;
  };

  const flush = async () => {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
    tree = render();
    tree = render();
  };

  // 初始态：仅保留 1 个总开关 + 3 档紧凑度按钮，无折叠微调抽屉
  let tree = render();
  assert.equal(findNodes(tree, (n) => n.type === "SettingsSwitch").length, 1);
  assert.equal(findNodes(tree, (n) => n.props?.testID === "settings-chat-typography-advanced-toggle").length, 0);
  assert.equal(findNodes(tree, (n) => n.props?.testID === "settings-chat-typography-advanced-body").length, 0);
  assert.equal(synced.at(-1)?.platform, "web");

  // 切换密度为 balanced：写入 preferences.chatTypographyDensity
  const balancedBtn = findNodes(tree, (n) => n.props?.testID === "settings-chat-density-balanced")[0];
  balancedBtn.props.onPress();
  tree = render();
  await flush();
  assert.deepEqual(saves.at(-1)?.values, {
    ...preferencesSettingsMod.defaultPreferences,
    chatTypographyEnabled: true,
    chatTypographyDensity: "balanced",
  });
  assert.equal(synced.at(-1)?.prefs.density, "balanced");

  // 切换密度为 tight：更新 preferences.chatTypographyDensity
  const tightBtn = findNodes(tree, (n) => n.props?.testID === "settings-chat-density-tight")[0];
  tightBtn.props.onPress();
  tree = render();
  await flush();
  assert.deepEqual(saves.at(-1)?.values, {
    ...preferencesSettingsMod.defaultPreferences,
    chatTypographyEnabled: true,
    chatTypographyDensity: "tight",
  });
  assert.equal(synced.at(-1)?.prefs.density, "tight");

  // 关闭总开关后，3 档密度按钮全部联动禁用
  const mainSwitch = findNodes(tree, (n) => n.type === "SettingsSwitch")[0];
  mainSwitch.props.onValueChange(false);
  tree = render();
  await flush();
  assert.equal(saves.at(-1)?.values.chatTypographyEnabled, false);
  const tightAfterOff = findNodes(tree, (n) => n.props?.testID === "settings-chat-density-tight")[0];
  assert.equal(tightAfterOff.props.disabled, true);
});

test("native-chat-markdown: 块/行内解析、三轨链接识别、主题色混算与安全回退边界", () => {
  const {
    mixThemeColors,
    parseDenseMarkdownBlocks,
    shouldFallbackToNativeMarkdown,
    isLikelyFilePath,
  } = nativeChatMarkdown;

  // 色混与 CSS color-mix(in srgb, fg 84%, bg) 等价
  assert.equal(mixThemeColors("#000000", "#ffffff", 0.84), "#292929");
  assert.equal(mixThemeColors("#ffffff", "#000000", 0.5), "#808080");
  assert.equal(mixThemeColors("rgb(100, 100, 100)", "#ffffff", 0.5), "#b2b2b2");
  assert.equal(mixThemeColors("currentColor", "#ffffff", 0.84), "currentColor");

  // 文件路径识别
  assert.equal(isLikelyFilePath("client/settings.tsx:145"), true);
  assert.equal(isLikelyFilePath("package.json"), true);
  assert.equal(isLikelyFilePath("https://example.com/a.ts"), false);
  assert.equal(isLikelyFilePath("npm test"), false);

  // 回退保护：正文含公式/图片/提示块/HTML 时回退原生 Markdown，代码块内提及不误触
  assert.equal(shouldFallbackToNativeMarkdown("结果见 $$E=mc^2$$"), true);
  assert.equal(shouldFallbackToNativeMarkdown(":::note\n提示\n:::"), true);
  assert.equal(shouldFallbackToNativeMarkdown("![alt](https://a.com/x.png)"), true);
  assert.equal(shouldFallbackToNativeMarkdown("<details><summary>s</summary></details>"), true);
  assert.equal(
    shouldFallbackToNativeMarkdown("```md\n$$x^2$$\n:::note\n<img src='a'>\n```\n正文正常"),
    false,
  );

  // 综合块与行内解析
  const sample = [
    "## 核心结论",
    "> **主线结论**：优先看 `client/native-chat-renderer.tsx:12` 与 https://github.com/lingtong752/paseo-prism",
    "",
    "## 数据对比",
    "| 维度 | 指标 |",
    "| --- | ---: |",
    "| 耗时 | **12ms** |",
    "",
    "- [x] 已验证 [跳转](#section)",
    "  - 嵌套子项 ~~旧方案~~ *斜体*",
    "",
    "```ts",
    "export const ok = true;",
    "```",
  ].join("\n");

  const blocks = parseDenseMarkdownBlocks(sample);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ["heading", "blockquote", "heading", "table", "list", "code"],
  );
  assert.equal(blocks[3].alignments[1], "right");
  assert.equal(blocks[4].items[0].checked, true);
  assert.equal(blocks[4].items[1].indent, 1);
  assert.equal(blocks[5].language, "ts");
  assert.equal(blocks[5].content, "export const ok = true;");
});

test("NativeDenseAssistantMessage: 仅原生端完成态生效、实时响应开关与三档密度、支持外链与路径/代码复制", async () => {
  const renderer = createMiniRenderer();
  const openedUrls = [];
  const copiedTexts = [];
  const toasts = [];
  let prefs = { ...preferencesSettingsMod.defaultPreferences };

  const nativeMod = loadTsx("client/native-chat-renderer.tsx", {
    zod: { z },
    react: renderer.react,
    "react/jsx-runtime": { jsx: renderer.jsx, jsxs: renderer.jsx, Fragment: renderer.Fragment },
    "react-native": {
      Linking: { openURL: async (url) => openedUrls.push(url) },
      Platform: { OS: "ios", select: (m) => m.ios ?? m.default },
      Pressable: "Pressable",
      StyleSheet: { create: (v) => v, hairlineWidth: 1 },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": {
      useSettings: () => ({ status: "ready", values: prefs }),
      useTranslation: () => ({
        t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
      }),
    },
    "@getpaseo/plugin/client/ui": {
      Markdown: "NativeHostMarkdown",
      ScrollView: "ScrollView",
      copyText: async (text) => copiedTexts.push(text),
      useToast: () => ({ show: (msg) => toasts.push(msg), error: (msg) => toasts.push(`err:${msg}`) }),
    },
    "../shared/chat-typography-settings": chatTypographySettings,
    "../shared/preferences-settings": preferencesSettingsMod,
    "./messages": { prismMessages },
    "./native-chat-markdown": nativeChatMarkdown,
  });

  // 平台与流式门禁：Web 端永不拦截，原生端流式态不拦截，原生端完成态放行
  assert.match(
    nativeMod.denseAssistantMessageKind,
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "timeline renderer kind 必须为 Paseo 合法 kebab-case（不得含下划线）",
  );
  assert.equal(nativeMod.shouldTransformNativeAssistantMessage({ platformOs: "web", phase: "complete", text: "hi" }), false);
  assert.equal(nativeMod.shouldTransformNativeAssistantMessage({ platformOs: "ios", phase: "streaming", text: "hi" }), false);
  assert.equal(nativeMod.shouldTransformNativeAssistantMessage({ platformOs: "ios", phase: "complete", text: "  " }), false);
  assert.equal(nativeMod.shouldTransformNativeAssistantMessage({ platformOs: "ios", phase: "complete", text: "hi" }), true);
  assert.equal(nativeMod.shouldTransformNativeAssistantMessage({ platformOs: "android", phase: "complete", text: "hi" }), true);

  const markdownText = [
    "## 结论",
    "> **核心方案**：查看 `client/settings.tsx:145` 与 [项目主页](https://github.com/lingtong752/paseo-prism)",
    "",
    "## 代码",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");

  const render = (text = markdownText) =>
    renderer.renderComponent(nativeMod.NativeDenseAssistantMessage, {
      item: { type: "plugin", kind: nativeMod.denseAssistantMessageKind, version: 1, data: { text } },
      theme: mockTheme,
    });

  // 默认开启：渲染原生高密结构（含 blockquote 3px 主题色竖标）
  let tree = render();
  assert.equal(tree.props.testID, "prism-native-dense-assistant");
  const quote = findNodes(tree, (n) => n.props?.testID === "prism-native-blockquote")[0];
  assert.ok(quote);
  const quoteStyles = Array.isArray(quote.props.style) ? Object.assign({}, ...quote.props.style) : quote.props.style;
  assert.equal(quoteStyles.borderLeftWidth, 3);
  assert.equal(quoteStyles.borderLeftColor, mockTheme.colors.accent);

  // 点按外链与文件路径芯片、复制代码块
  const linkNode = findNodes(tree, (n) => n.type === "Text" && typeof n.props?.children === "string" && n.props.children.includes("项目主页"))[0];
  assert.ok(linkNode?.props.onPress);
  linkNode.props.onPress();
  assert.deepEqual(openedUrls, ["https://github.com/lingtong752/paseo-prism"]);

  const fileNode = findNodes(tree, (n) => n.type === "Text" && typeof n.props?.children === "string" && n.props.children.includes("client/settings.tsx:145"))[0];
  assert.ok(fileNode?.props.onPress);
  assert.equal(fileNode.props.style.textDecorationLine, "underline");
  assert.notEqual(fileNode.props.style.color, mockTheme.colors.foreground);
  fileNode.props.onPress();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(copiedTexts[0], "client/settings.tsx:145");

  const codeCardEl = findNodes(tree, (n) => typeof n.type === "function" && n.props?.language === "ts")[0];
  assert.ok(codeCardEl);
  const codeTree = renderer.renderComponent(codeCardEl.type, codeCardEl.props, "code-card");
  const copyBtn = findNodes(codeTree, (n) => n.props?.testID === "prism-native-code-copy")[0];
  assert.ok(copyBtn);
  copyBtn.props.onPress();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(copiedTexts[1], "const x = 1;");

  // 含公式自动回退宿主 Markdown
  const mathTree = render("公式 $$a+b=c$$");
  assert.equal(mathTree.type, "NativeHostMarkdown");

  // 关闭总开关立即回退宿主 Markdown
  prefs = { ...prefs, chatTypographyEnabled: false };
  const disabledTree = render();
  assert.equal(disabledTree.type, "NativeHostMarkdown");
});
