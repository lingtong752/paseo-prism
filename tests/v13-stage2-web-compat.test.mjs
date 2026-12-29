import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as chatTypographySettings from "../shared/chat-typography-settings.ts";
import * as preferencesSettingsMod from "../shared/preferences-settings.ts";
import {
  acquireChatTypographyConsumer,
  buildOpaqueActivePillTokens,
  CHAT_TYPOGRAPHY_STYLE_ID,
  computeSelectionOverlayLayout,
  installPillHarmonyOnWeb,
  isIgnorableChatStreamingBatch,
  isIgnorableChatStreamingMutation,
  isNeutralGrayColor,
  isTransparentCssColor,
  parseCssColor,
  parseCssColorTuple,
  PILL_TONE_ATTR,
  resetChatTypographyControllerForTests,
  resolveSafeSurfaceRgb,
  SELECTION_OVERLAY_ID,
  SELECTION_OVERLAY_SAFE_MARGIN_PX,
  subscribeSelectionOverlay,
} from "../client/host-compat/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createEventHub() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (!set) return;
      set.delete(fn);
      if (set.size === 0) listeners.delete(type);
    },
    emit(type, event = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event);
      }
    },
  };
}

function createStyleBag() {
  const customProps = new Map();
  const bag = {
    setProperty(name, value) {
      customProps.set(name, String(value));
      bag[name] = String(value);
    },
    getPropertyValue(name) {
      return customProps.get(name) ?? "";
    },
    removeProperty(name) {
      customProps.delete(name);
      delete bag[name];
    },
    getPropertyPriority() {
      return "";
    },
  };
  return bag;
}

function createMockElement(tagName, ownerDoc) {
  const attrs = new Map();
  const hub = createEventHub();
  const style = createStyleBag();
  const element = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id: "",
    textContent: "",
    innerHTML: "",
    value: "",
    style,
    children: [],
    parentElement: null,
    ownerDocument: ownerDoc,
    isConnected: true,
    get firstChild() {
      return element.children[0] ?? null;
    },
    get firstElementChild() {
      return element.children[0] ?? null;
    },
    get lastElementChild() {
      return element.children[element.children.length - 1] ?? null;
    },
    appendChild(child) {
      if (child.parentElement) child.remove?.();
      child.parentElement = element;
      element.children.push(child);
      return child;
    },
    insertBefore(child, before) {
      if (child.parentElement) child.remove?.();
      child.parentElement = element;
      const idx = element.children.indexOf(before);
      if (idx === -1) element.children.push(child);
      else element.children.splice(idx, 0, child);
      return child;
    },
    remove() {
      const parent = element.parentElement;
      if (!parent) return;
      const idx = parent.children.indexOf(element);
      if (idx >= 0) parent.children.splice(idx, 1);
      element.parentElement = null;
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
    matches(selector) {
      for (const part of selector.split(",").map((segment) => segment.trim())) {
        if (part.startsWith("#")) {
          if (element.id === part.slice(1)) return true;
        } else if (part.startsWith("[") && part.endsWith("]")) {
          const inner = part.slice(1, -1);
          const eqIdx = inner.indexOf("=");
          if (eqIdx === -1) {
            if (attrs.has(inner)) return true;
          } else {
            const name = inner.slice(0, eqIdx);
            const rawVal = inner.slice(eqIdx + 1).replace(/^['"]|['"]$/g, "");
            if (attrs.get(name) === rawVal) return true;
          }
        } else if (element.tagName.toLowerCase() === part.toLowerCase()) {
          return true;
        }
      }
      return false;
    },
    closest(selector) {
      let cur = element;
      while (cur) {
        if (cur.matches?.(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector) {
      return element.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      const found = [];
      const walk = (node) => {
        for (const child of node.children ?? []) {
          if (child.matches?.(selector)) found.push(child);
          walk(child);
        }
      };
      walk(element);
      return found;
    },
    getBoundingClientRect() {
      const maxWidthPx = Number.parseFloat(String(style.maxWidth ?? ""));
      const naturalWidth = element._naturalWidth ?? 290;
      const width =
        Number.isFinite(maxWidthPx) && maxWidthPx > 0
          ? Math.min(naturalWidth, maxWidthPx)
          : naturalWidth;
      return { top: 80, left: 40, right: 40 + width, bottom: 120, width, height: 36 };
    },
    focus() {},
    ...hub,
  };
  return element;
}

function createMockDocument() {
  const hub = createEventHub();
  const doc = {
    hidden: false,
    visibilityState: "visible",
    defaultView: null,
    documentElement: null,
    head: null,
    body: null,
    ...hub,
    createElement(tag) {
      return createMockElement(tag, doc);
    },
    getElementById(id) {
      const roots = [doc.head, doc.body, doc.documentElement].filter(Boolean);
      const visited = new Set();
      const walk = (node) => {
        if (!node || visited.has(node)) return null;
        visited.add(node);
        if (node.id === id) return node;
        for (const child of node.children ?? []) {
          const match = walk(child);
          if (match) return match;
        }
        return null;
      };
      for (const root of roots) {
        const match = walk(root);
        if (match) return match;
      }
      return null;
    },
    querySelector(selector) {
      return doc.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      const found = [];
      const seen = new Set();
      const walk = (node) => {
        if (!node || seen.has(node)) return;
        seen.add(node);
        if (node.matches?.(selector)) found.push(node);
        for (const child of node.children ?? []) walk(child);
      };
      walk(doc.documentElement);
      return found;
    },
  };
  doc.documentElement = createMockElement("html", doc);
  doc.head = createMockElement("head", doc);
  doc.body = createMockElement("body", doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  return doc;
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
        inst.hooks[idx] = typeof next === "function" ? next(inst.hooks[idx]) : next;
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
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((dep, index) => !Object.is(dep, prev.deps[index]));
      if (changed) {
        inst.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = fn();
          inst.hooks[idx] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
        });
      }
    },
  };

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
    for (const run of inst.pendingEffects.splice(0)) run();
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

  return { react, renderComponent, unmount };
}

function loadTsx(relPath, mocks) {
  const absPath = path.resolve(REPO_ROOT, relPath);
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

function hexLuma(hex) {
  const parsed = parseCssColor(hex);
  assert.ok(parsed, `expected valid hex color, got ${hex}`);
  return (0.299 * parsed.r + 0.587 * parsed.g + 0.114 * parsed.b) / 255;
}

test("修复 1：50 次聊天流式区文本/子节点 mutation 早期短路零重扫，流式区外与含胶囊节点变动仍正常触发刷新", () => {
  const doc = createMockDocument();

  const chatScroll = doc.createElement("div");
  chatScroll.setAttribute("data-testid", "agent-chat-scroll");
  const assistantMsg = doc.createElement("div");
  assistantMsg.setAttribute("data-testid", "assistant-message");
  const paragraph = doc.createElement("p");
  assistantMsg.appendChild(paragraph);
  chatScroll.appendChild(assistantMsg);
  doc.body.appendChild(chatScroll);

  const composerBar = doc.createElement("div");
  composerBar.setAttribute("data-testid", "composer-track-scroll");
  const outsideHeader = doc.createElement("button");
  outsideHeader.setAttribute("data-testid", "subagents-track-header");
  const outsideSeg0 = doc.createElement("div");
  outsideSeg0.setAttribute("data-testid", "subagents-track-header-segment-0");
  outsideSeg0.textContent = "运行中";
  outsideHeader.appendChild(outsideSeg0);
  composerBar.appendChild(outsideHeader);
  doc.body.appendChild(composerBar);

  let pillRescanCount = 0;
  const originalQuerySelectorAll = doc.querySelectorAll.bind(doc);
  doc.querySelectorAll = (selector) => {
    if (selector.includes("subagents-track-header")) {
      pillRescanCount += 1;
    }
    return originalQuerySelectorAll(selector);
  };

  let notifyObserver = null;
  let rafSchedules = 0;
  const rafQueue = [];
  class MockMutationObserver {
    constructor(callback) {
      notifyObserver = callback;
    }
    observe() {}
    disconnect() {}
  }

  const scope = {
    document: doc,
    window: {
      getComputedStyle: () => ({ backgroundColor: "rgb(255, 255, 255)", color: "rgb(17, 24, 39)" }),
      requestAnimationFrame: (callback) => {
        rafSchedules += 1;
        rafQueue.push(callback);
        return rafSchedules;
      },
      cancelAnimationFrame() {},
    },
    MutationObserver: MockMutationObserver,
  };
  doc.defaultView = scope.window;

  const dispose = installPillHarmonyOnWeb(doc, scope);
  assert.equal(pillRescanCount, 1, "首次挂载应执行 1 次初始化同步");

  // 清零计数器后，连续模拟 50 次聊天流式区 mutation（纯文本 + 流式子节点 + 流式样式属性）
  pillRescanCount = 0;
  rafSchedules = 0;
  for (let index = 0; index < 50; index += 1) {
    if (index % 3 === 0) {
      const textNode = { nodeType: 3, parentElement: paragraph };
      notifyObserver([{ type: "characterData", target: textNode }]);
    } else if (index % 3 === 1) {
      const tokenSpan = doc.createElement("span");
      tokenSpan.textContent = `chunk-${index}`;
      paragraph.appendChild(tokenSpan);
      notifyObserver([
        { type: "childList", target: paragraph, addedNodes: [tokenSpan], removedNodes: [] },
      ]);
    } else {
      notifyObserver([
        { type: "attributes", target: paragraph, attributeName: "style" },
      ]);
    }
  }
  assert.equal(rafSchedules, 0, "50 次纯流式输出不应调度任何 rAF");
  assert.equal(pillRescanCount, 0, "50 次纯流式输出后全量胶囊重扫次数必须为 0（修复前为 50 次）");

  // 场景 A：流式区外胶囊变动仍正常触发刷新
  const outsideAttrRecord = { type: "attributes", target: outsideHeader, attributeName: "class" };
  assert.equal(isIgnorableChatStreamingMutation(outsideAttrRecord), false);
  notifyObserver([outsideAttrRecord]);
  assert.equal(rafSchedules, 1);
  rafQueue.shift()();
  assert.equal(pillRescanCount, 1, "流式区外胶囊变化应正常触发刷新");

  // 场景 B：流式区内新增含目标胶囊的节点仍正常触发刷新
  const embeddedWrapper = doc.createElement("div");
  const embeddedPill = doc.createElement("button");
  embeddedPill.setAttribute("data-testid", "subagents-track-header");
  embeddedWrapper.appendChild(embeddedPill);
  const addPillRecord = {
    type: "childList",
    target: assistantMsg,
    addedNodes: [embeddedWrapper],
    removedNodes: [],
  };
  assert.equal(isIgnorableChatStreamingMutation(addPillRecord), false);
  notifyObserver([addPillRecord]);
  assert.equal(rafSchedules, 2);
  rafQueue.shift()();
  assert.equal(pillRescanCount, 2, "流式区内新增含目标胶囊节点应触发刷新");

  // 场景 C：流式区内移除含目标胶囊的节点仍正常触发刷新
  const removePillRecord = {
    type: "childList",
    target: assistantMsg,
    addedNodes: [],
    removedNodes: [embeddedWrapper],
  };
  assert.equal(isIgnorableChatStreamingMutation(removePillRecord), false);
  notifyObserver([removePillRecord]);
  assert.equal(rafSchedules, 3);
  rafQueue.shift()();
  assert.equal(pillRescanCount, 3, "流式区内移除含目标胶囊节点应触发刷新");

  // 场景 D：批次判断覆盖 Prism 接管标记 / agent-status / 弹层节点
  const statusNode = doc.createElement("div");
  statusNode.setAttribute("data-testid", "agent-status-pill");
  const dialogNode = doc.createElement("div");
  dialogNode.setAttribute("role", "dialog");
  const plainNode = doc.createElement("code");
  assert.equal(
    isIgnorableChatStreamingBatch([
      { type: "childList", target: paragraph, addedNodes: [plainNode], removedNodes: [] },
      { type: "characterData", target: { nodeType: 3, parentElement: paragraph } },
    ]),
    true,
  );
  assert.equal(
    isIgnorableChatStreamingBatch([
      { type: "childList", target: paragraph, addedNodes: [plainNode], removedNodes: [] },
      { type: "childList", target: paragraph, addedNodes: [statusNode], removedNodes: [] },
    ]),
    false,
  );
  assert.equal(
    isIgnorableChatStreamingMutation({
      type: "childList",
      target: paragraph,
      addedNodes: [dialogNode],
      removedNodes: [],
    }),
    false,
  );

  dispose();
});

test("修复 2：CSS Color 4 解析器与深色主题安全表面回退（严禁退化为纯白 #ffffff）", () => {
  // CSS Color 4 空格 + 斜杠语法（整数、浮点、百分比通道、小数/百分比 alpha）
  assert.deepEqual(parseCssColor("rgb(18 24 38 / 0.85)"), { r: 18, g: 24, b: 38, a: 0.85 });
  assert.deepEqual(parseCssColor("rgba(18 24 38 / 85%)"), { r: 18, g: 24, b: 38, a: 0.85 });
  assert.deepEqual(parseCssColor("rgb(18.5 24.5 38.5)"), { r: 18.5, g: 24.5, b: 38.5, a: 1 });
  const pctColor = parseCssColor("rgb(10% 20% 30% / 50%)");
  assert.ok(pctColor);
  assert.ok(Math.abs(pctColor.r - 25.5) < 1e-6);
  assert.ok(Math.abs(pctColor.g - 51) < 1e-6);
  assert.ok(Math.abs(pctColor.b - 76.5) < 1e-6);
  assert.ok(Math.abs(pctColor.a - 0.5) < 1e-6);

  // 传统逗号语法
  assert.deepEqual(parseCssColorTuple("rgb(37, 99, 235)"), [37, 99, 235, 1]);
  assert.deepEqual(parseCssColorTuple("rgba(37, 99, 235, 0.4)"), [37, 99, 235, 0.4]);

  // Hex 3 / 4 / 6 / 8 位
  assert.deepEqual(parseCssColor("#123"), { r: 17, g: 34, b: 51, a: 1 });
  assert.deepEqual(parseCssColor("#112233cc"), { r: 17, g: 34, b: 51, a: 204 / 255 });
  assert.deepEqual(parseCssColor("#1238"), { r: 17, g: 34, b: 51, a: 136 / 255 });

  // oklch / color-mix / var / transparent / 非法串必须返回 null
  for (const invalid of [
    "oklch(0.2 0.02 260)",
    "color-mix(in srgb, #18181b 85%, #ffffff)",
    "var(--colors-surface0)",
    "transparent",
    "none",
    "",
    "not-a-color",
    "rgb(18, 24, 38 / 0.5)",
    "rgb(18 24 38 0.5)",
    "#12345",
  ]) {
    assert.equal(parseCssColor(invalid), null, `应返回 null: ${invalid}`);
  }

  // 透明检测兼容 CSS Color 4
  assert.equal(isTransparentCssColor("rgb(0 0 0 / 0)"), true);
  assert.equal(isTransparentCssColor("rgb(0 0 0 / 0%)"), true);
  assert.equal(isTransparentCssColor("#00000000"), true);
  assert.equal(isTransparentCssColor("rgb(18 24 38 / 0.85)"), false);

  // isNeutralGrayColor 支持 CSS Color 4
  assert.equal(isNeutralGrayColor("rgb(0 0 0 / 0)"), true);
  assert.equal(isNeutralGrayColor("rgb(148 163 184 / 0.9)"), true);
  assert.equal(isNeutralGrayColor("rgb(37 99 235 / 0.95)"), false);

  // resolveSafeSurfaceRgb & buildOpaqueActivePillTokens 在深色主题下不退化为纯白
  assert.deepEqual(resolveSafeSurfaceRgb("oklch(0.2 0.02 260)", { dark: true }), [24, 24, 27]);
  assert.deepEqual(resolveSafeSurfaceRgb("oklch(0.2 0.02 260)", { fallbackSurface: "#141417" }), [20, 20, 23]);

  const darkFromColor4 = buildOpaqueActivePillTokens("rgb(96 165 250)", "rgb(18 24 38 / 1)");
  assert.ok(hexLuma(darkFromColor4.bg) < 0.35, `CSS Color 4 深底应生成暗色胶囊，实际 ${darkFromColor4.bg}`);
  assert.notEqual(darkFromColor4.bg, "#ffffff");

  const darkFromOklch = buildOpaqueActivePillTokens("#60a5fa", "oklch(0.18 0.02 260)", { dark: true });
  assert.ok(hexLuma(darkFromOklch.bg) < 0.35, `oklch 深色回退不应退化为浅白底，实际 ${darkFromOklch.bg}`);
  assert.notEqual(darkFromOklch.bg, "#ffffff");

  // 端到端验证 overlay-host 在深色 DOM 遇到 oklch 背景时绝不退化为白底
  const darkDoc = createMockDocument();
  darkDoc.documentElement.setAttribute("data-theme", "dark");
  const pill = darkDoc.createElement("button");
  pill.setAttribute("data-testid", "composer-parent-agent-pill");
  const dot = darkDoc.createElement("div");
  pill.appendChild(darkDoc.createElement("span"));
  pill.appendChild(dot);
  pill.appendChild(darkDoc.createElement("span"));
  darkDoc.body.appendChild(pill);

  const darkWin = {
    getComputedStyle(element) {
      if (element === dot) return { backgroundColor: "rgb(96 165 250 / 1)" };
      return { backgroundColor: "oklch(0.18 0.02 260)", color: "rgb(241 245 249)" };
    },
  };
  darkDoc.defaultView = darkWin;

  const disposeDark = installPillHarmonyOnWeb(darkDoc, { document: darkDoc, window: darkWin });
  assert.equal(pill.getAttribute(PILL_TONE_ATTR), "active");
  const appliedBg = pill.style.getPropertyValue("--pc-pill-bg");
  assert.match(appliedBg, /^#[0-9a-f]{6}$/);
  assert.ok(hexLuma(appliedBg) < 0.35, `深色主题下 oklch 表面应回退深色胶囊底，实际 ${appliedBg}`);
  assert.notEqual(appliedBg, "#ffffff");
  disposeDark();
});

test("修复 3：多消费者独立配置映射自动回退，且 ChatTypographyBridge 冷启 loading 态零 FOUC", () => {
  resetChatTypographyControllerForTests();
  const doc = createMockDocument();

  // A 挂载 tight（compact） -> B 挂载 balanced（dense 对比） -> B 卸载自动回退到 A 的 tight -> A 卸载彻底移除 <style>
  const consumerA = acquireChatTypographyConsumer({ enabled: true, density: "tight" }, doc);
  assert.ok(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID)?.textContent.includes("font-size: 13px !important;"));

  const consumerB = acquireChatTypographyConsumer({ enabled: true, density: "balanced" }, doc);
  assert.ok(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID)?.textContent.includes("font-size: 14px !important;"));

  consumerB.release();
  const afterBRelease = doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID);
  assert.ok(afterBRelease, "B 卸载后 A 仍活跃，样式节点应保留");
  assert.ok(
    afterBRelease.textContent.includes("font-size: 13px !important;"),
    "B 卸载后应自动回退到 A 的 tight 样式，不得滞留 B 的 balanced 样式",
  );

  // B2 以禁用态接管后卸载，A 的样式应重新恢复
  const consumerB2 = acquireChatTypographyConsumer({ enabled: false }, doc);
  assert.equal(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID), null);
  consumerB2.release();
  assert.ok(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID)?.textContent.includes("font-size: 13px !important;"));

  consumerA.release();
  assert.equal(doc.getElementById(CHAT_TYPOGRAPHY_STYLE_ID), null, "最后消费者 A 卸载后应彻底清理 <style>");
  resetChatTypographyControllerForTests();

  // ChatTypographyBridge 冷启动 loading -> ready -> loading -> ready -> unmount
  const renderer = createMiniRenderer();
  const events = [];
  let settingsState = { status: "loading" };

  const bridgeMod = loadTsx("client/chat-typography-bridge.tsx", {
    react: renderer.react,
    "react/jsx-runtime": { jsx: () => null, jsxs: () => null, Fragment: Symbol("Fragment") },
    "react-native": { View: "View" },
    "@getpaseo/plugin/client": {
      useSettings: () => settingsState,
    },
    "../shared/chat-typography-settings": chatTypographySettings,
    "../shared/preferences-settings": preferencesSettingsMod,
    "./host-compat": {
      acquireChatTypographyConsumer: (prefs) => {
        events.push({ type: "acquire", enabled: prefs.enabled, density: prefs.density });
        return {
          update(next) {
            events.push({ type: "update", enabled: next.enabled, density: next.density });
            return true;
          },
          release() {
            events.push({ type: "release" });
          },
        };
      },
    },
  });

  // 冷启动 loading 态：绝不提前注入默认样式（零 FOUC）
  renderer.renderComponent(bridgeMod.ChatTypographyBridge, { layout: { platform: "web" } }, "fouc-bridge");
  assert.deepEqual(events, [], "loading 态不得提前注入默认样式");

  // 变为 ready，按用户真实配置（tight）首次精准注入
  settingsState = {
    status: "ready",
    values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyDensity: "tight" },
  };
  renderer.renderComponent(bridgeMod.ChatTypographyBridge, { layout: { platform: "web" } }, "fouc-bridge");
  assert.deepEqual(events, [{ type: "acquire", enabled: true, density: "tight" }]);

  // 从 ready 退回非 ready 时安全释放消费句柄
  settingsState = { status: "loading" };
  renderer.renderComponent(bridgeMod.ChatTypographyBridge, { layout: { platform: "web" } }, "fouc-bridge");
  assert.deepEqual(events, [
    { type: "acquire", enabled: true, density: "tight" },
    { type: "release" },
  ]);

  // 再次 ready 并卸载
  settingsState = {
    status: "ready",
    values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyDensity: "balanced" },
  };
  renderer.renderComponent(bridgeMod.ChatTypographyBridge, { layout: { platform: "web" } }, "fouc-bridge");
  renderer.unmount("fouc-bridge");
  assert.deepEqual(events, [
    { type: "acquire", enabled: true, density: "tight" },
    { type: "release" },
    { type: "acquire", enabled: true, density: "balanced" },
    { type: "release" },
  ]);
});

test("修复 4：窄屏 Web (<314px) 划词浮条动态限宽、折行收缩与左右安全夹紧零右溢", async () => {
  const margin = SELECTION_OVERLAY_SAFE_MARGIN_PX;
  for (const viewportWidth of [260, 280, 300, 313, 314, 1024]) {
    for (const rectLeft of [0, 40, viewportWidth - 20, viewportWidth + 50]) {
      for (const measuredWidth of [0, 220, 290, 360]) {
        const layout = computeSelectionOverlayLayout({
          rectTop: 120,
          rectLeft,
          viewportWidth,
          measuredWidth,
          safeMargin: margin,
        });
        assert.equal(layout.maxWidth, viewportWidth - margin * 2);
        assert.ok(layout.left >= margin, `viewport=${viewportWidth} left=${layout.left} < ${margin}`);
        assert.ok(
          layout.left + layout.effectiveWidth <= viewportWidth - margin,
          `viewport=${viewportWidth} right edge ${layout.left + layout.effectiveWidth} > ${viewportWidth - margin}`,
        );
      }
    }
  }

  // 端到端 DOM 划词验证（280px / 300px / 313px / 1024px，含点击批注展开输入行）
  for (const viewportWidth of [280, 300, 313, 1024]) {
    const doc = createMockDocument();
    const chatScroll = doc.createElement("div");
    chatScroll.setAttribute("data-testid", "agent-chat-scroll");
    const bubble = doc.createElement("div");
    bubble.setAttribute("data-testid", "assistant-message");
    const marker = doc.createElement("div");
    marker.id = `paseo-companion-sel-anchor-vp-${viewportWidth}`;
    chatScroll.appendChild(bubble);
    chatScroll.appendChild(marker);
    doc.body.appendChild(chatScroll);

    const selection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: bubble,
      focusNode: bubble,
      toString: () => "极窄视口选区文本",
      removeAllRanges() {},
      getRangeAt: () => ({
        getBoundingClientRect: () => ({
          top: 100,
          left: viewportWidth - 20,
          right: viewportWidth - 5,
          bottom: 120,
          width: 15,
          height: 20,
        }),
      }),
    };
    const win = {
      innerWidth: viewportWidth,
      innerHeight: 640,
      getSelection: () => selection,
      ...createEventHub(),
    };
    doc.defaultView = win;

    const handle = subscribeSelectionOverlay({
      markerId: marker.id,
      icons: { quote: { svg: "<svg/>" }, note: { svg: "<svg/>" }, sideChat: { svg: "<svg/>" } },
      canAskSideChat: () => true,
      getColors: () => ({
        accent: "#2563eb",
        accentForeground: "#ffffff",
        border: "#3f3f46",
        foreground: "#f4f4f5",
        surface0: "#18181b",
        surface1: "#27272a",
      }),
      getLabels: () => ({
        quote: "引用",
        annotate: "批注",
        askSideChat: "问旁聊",
        notePlaceholder: "添加批注",
        noteAriaLabel: "添加批注",
        addNote: "确认",
      }),
      parseForkSeq: () => null,
      onQuote() {},
      onAskSideChat() {},
      doc,
      win,
    });

    doc.emit("mouseup", { target: bubble });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const bar = doc.getElementById(SELECTION_OVERLAY_ID);
    assert.ok(bar, `viewport=${viewportWidth} 应渲染划词浮条`);
    assert.equal(bar.style.boxSizing, "border-box");
    assert.equal(bar.style.maxWidth, `${viewportWidth - margin * 2}px`);

    const leftPx = Number.parseInt(bar.style.left, 10);
    const actualWidth = bar.getBoundingClientRect().width;
    assert.ok(leftPx >= margin, `viewport=${viewportWidth} left=${leftPx} 应 >= ${margin}`);
    assert.ok(
      leftPx + actualWidth <= viewportWidth - margin,
      `viewport=${viewportWidth} 右边界 ${leftPx + actualWidth} 不得超过 ${viewportWidth - margin}`,
    );

    const actionRow = bar.children[0];
    assert.equal(actionRow.style.flexWrap, "wrap");

    // 展开批注输入框，验证输入行不会在 280px 视口撑破浮条
    const noteBtn = bar.querySelectorAll("button")[1];
    noteBtn.emit("click", {});
    const noteRow = bar.children[1];
    assert.ok(noteRow);
    assert.equal(noteRow.style.flexWrap, "wrap");
    const input = noteRow.querySelector("input");
    assert.ok(input);
    assert.equal(input.style.minWidth, "0");
    assert.equal(input.style.maxWidth, "100%");
    assert.equal(input.style.boxSizing, "border-box");
    assert.equal(input.style.flex, "1 1 auto");
    assert.equal(input.style.width, "min(210px, 100%)");
    assert.notEqual(input.style.width, "210px", "窄屏下输入框不得硬编码 210px 导致撑破浮条");

    const leftAfterNote = Number.parseInt(bar.style.left, 10);
    const widthAfterNote = bar.getBoundingClientRect().width;
    assert.ok(leftAfterNote >= margin);
    assert.ok(leftAfterNote + widthAfterNote <= viewportWidth - margin);

    handle.dispose();
  }
});

test("CR 回归 [P1-1]：自定义深色主题（无 dark class/attr）不误采胶囊彩色前景，稳定回退 #18181b", () => {
  const accent = "rgb(96 165 250 / 1)";
  const expectedDarkBg = buildOpaqueActivePillTokens(accent, "#18181b").bg;

  for (const surfaceBg of ["oklch(0.18 0.02 260)", "transparent"]) {
    const doc = createMockDocument();
    doc.documentElement.setAttribute("data-theme", "dracula");
    const pill = doc.createElement("button");
    pill.setAttribute("data-testid", "composer-parent-agent-pill");
    const dot = doc.createElement("div");
    pill.appendChild(doc.createElement("span"));
    pill.appendChild(dot);
    pill.appendChild(doc.createElement("span"));
    doc.body.appendChild(pill);

    const win = {
      getComputedStyle(element) {
        if (element === dot) return { backgroundColor: accent };
        if (element === pill) {
          return { backgroundColor: surfaceBg, color: "#2563eb" };
        }
        if (element === doc.body) {
          return { backgroundColor: surfaceBg, color: "#e5e7eb" };
        }
        return { backgroundColor: surfaceBg, color: "#e5e7eb" };
      },
    };
    doc.defaultView = win;

    const dispose = installPillHarmonyOnWeb(doc, { document: doc, window: win });
    assert.equal(pill.getAttribute(PILL_TONE_ATTR), "active");
    const appliedBg = pill.style.getPropertyValue("--pc-pill-bg");
    assert.equal(
      appliedBg,
      expectedDarkBg,
      `surface=${surfaceBg} 时应按 doc.body 亮前景识别深色并回退 #18181b，实际 ${appliedBg}`,
    );
    assert.ok(hexLuma(appliedBg) < 0.35);
    assert.notEqual(appliedBg, "#ffffff");
    dispose();
  }

  // 验证 colorScheme 按 [documentElement, body, element] 顺序优先判定
  const schemeDoc = createMockDocument();
  schemeDoc.documentElement.setAttribute("data-theme", "custom-night");
  const schemePill = schemeDoc.createElement("button");
  schemePill.setAttribute("data-testid", "composer-parent-agent-pill");
  const schemeDot = schemeDoc.createElement("div");
  schemePill.appendChild(schemeDoc.createElement("span"));
  schemePill.appendChild(schemeDot);
  schemePill.appendChild(schemeDoc.createElement("span"));
  schemeDoc.body.appendChild(schemePill);

  const schemeWin = {
    getComputedStyle(element) {
      if (element === schemeDot) return { backgroundColor: accent };
      if (element === schemeDoc.documentElement) {
        return { colorScheme: "only dark", backgroundColor: "transparent", color: "#111827" };
      }
      if (element === schemePill) {
        return { colorScheme: "light", backgroundColor: "transparent", color: "#dc2626" };
      }
      return { backgroundColor: "transparent", color: "#111827" };
    },
  };
  schemeDoc.defaultView = schemeWin;

  const disposeScheme = installPillHarmonyOnWeb(schemeDoc, { document: schemeDoc, window: schemeWin });
  assert.equal(schemePill.style.getPropertyValue("--pc-pill-bg"), expectedDarkBg);
  disposeScheme();
});

test("CR 回归 [P1-2 & P2-3]：窄屏 shrink-to-fit 下展开批注与二次 refresh 先重置 left=12px 再测量，零右溢", async () => {
  const margin = SELECTION_OVERLAY_SAFE_MARGIN_PX;
  const viewportWidth = 300;
  const doc = createMockDocument();
  const chatScroll = doc.createElement("div");
  chatScroll.setAttribute("data-testid", "agent-chat-scroll");
  const bubble = doc.createElement("div");
  bubble.setAttribute("data-testid", "assistant-message");
  const marker = doc.createElement("div");
  marker.id = "paseo-companion-sel-shrink-to-fit";
  chatScroll.appendChild(bubble);
  chatScroll.appendChild(marker);
  doc.body.appendChild(chatScroll);

  let barNaturalWidth = 170;
  const measuredLeftHistory = [];
  const rawCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tagName) => {
    const el = rawCreateElement(tagName);
    if (tagName.toLowerCase() === "div") {
      const origAppendChild = el.appendChild.bind(el);
      el.appendChild = (child) => {
        const res = origAppendChild(child);
        if (el.id === SELECTION_OVERLAY_ID && el.children.length >= 2) {
          barNaturalWidth = 260;
        }
        return res;
      };
      el.getBoundingClientRect = () => {
        if (el.id === SELECTION_OVERLAY_ID) {
          measuredLeftHistory.push(el.style.left);
          const currentLeft = Number.parseFloat(String(el.style.left ?? "0")) || 0;
          const maxWidthPx = Number.parseFloat(String(el.style.maxWidth ?? ""));
          const shrinkBound = Math.max(0, viewportWidth - currentLeft);
          const constrained =
            Number.isFinite(maxWidthPx) && maxWidthPx > 0
              ? Math.min(barNaturalWidth, maxWidthPx, shrinkBound)
              : Math.min(barNaturalWidth, shrinkBound);
          return { left: currentLeft, top: 0, right: currentLeft + constrained, bottom: 32, width: constrained, height: 32 };
        }
        return { left: 0, top: 0, right: 120, bottom: 32, width: 120, height: 32 };
      };
    }
    return el;
  };

  const selection = {
    isCollapsed: false,
    rangeCount: 1,
    anchorNode: bubble,
    focusNode: bubble,
    toString: () => "右贴边选区测试文本",
    removeAllRanges() {},
    getRangeAt: () => ({
      getBoundingClientRect: () => ({
        top: 100,
        left: 260,
        right: 285,
        bottom: 120,
        width: 25,
        height: 20,
      }),
    }),
  };
  const win = {
    innerWidth: viewportWidth,
    innerHeight: 640,
    getSelection: () => selection,
    ...createEventHub(),
  };
  doc.defaultView = win;

  const handle = subscribeSelectionOverlay({
    markerId: marker.id,
    icons: { quote: { svg: "<svg/>" }, note: { svg: "<svg/>" }, sideChat: { svg: "<svg/>" } },
    canAskSideChat: () => true,
    getColors: () => ({
      accent: "#2563eb",
      accentForeground: "#ffffff",
      border: "#3f3f46",
      foreground: "#f4f4f5",
      surface0: "#18181b",
      surface1: "#27272a",
    }),
    getLabels: () => ({
      quote: "引用",
      annotate: "批注",
      askSideChat: "问旁聊",
      notePlaceholder: "添加批注",
      noteAriaLabel: "添加批注",
      addNote: "确认",
    }),
    parseForkSeq: () => null,
    onQuote() {},
    onAskSideChat() {},
    doc,
    win,
  });

  doc.emit("mouseup", { target: bubble });
  await new Promise((resolve) => setTimeout(resolve, 25));

  const bar = doc.getElementById(SELECTION_OVERLAY_ID);
  assert.ok(bar);
  assert.equal(measuredLeftHistory[0], `${margin}px`, "首次定位测量前应先重置 left 为安全边距");
  const initialLeft = Number.parseInt(bar.style.left, 10);
  assert.equal(initialLeft, viewportWidth - margin - 170);
  assert.ok(initialLeft + 170 <= viewportWidth - margin);

  // 场景 A：点击批注展开输入行（barNaturalWidth 变为 260）
  const noteBtn = bar.querySelectorAll("button")[1];
  noteBtn.emit("click", {});
  assert.equal(measuredLeftHistory[1], `${margin}px`, "展开批注二次定位前应重置 left=12px 再测量");
  const noteLeft = Number.parseInt(bar.style.left, 10);
  assert.equal(noteLeft, viewportWidth - margin - 260);
  assert.ok(noteLeft + 260 <= viewportWidth - margin, "展开批注后不得右溢");

  const noteInput = bar.querySelector("input");
  assert.ok(noteInput);
  assert.equal(noteInput.style.flex, "1 1 auto");
  assert.equal(noteInput.style.width, "min(210px, 100%)");
  assert.equal(noteInput.style.minWidth, "0");

  // 场景 B：模拟外部标签变宽后的二次 refresh()（updateAppearance）
  barNaturalWidth = 268;
  handle.updateAppearance();
  assert.equal(measuredLeftHistory[2], `${margin}px`, "二次 refresh() 测量前应重置 left=12px");
  const refreshedLeft = Number.parseInt(bar.style.left, 10);
  assert.equal(refreshedLeft, viewportWidth - margin - 268);
  assert.ok(refreshedLeft + 268 <= viewportWidth - margin, "二次 refresh() 后不得右溢");

  handle.dispose();
});

test("CR 回归 [P2-2]：流式区移除 data-testid / role 属性不误吞，且 CSS Color 4 支持科学计数法", () => {
  const doc = createMockDocument();
  const chatScroll = doc.createElement("div");
  chatScroll.setAttribute("data-testid", "agent-chat-scroll");
  const target = doc.createElement("div");
  chatScroll.appendChild(target);
  doc.body.appendChild(chatScroll);

  // 属性已被移除后 target 不再命中 isRelevantMarkerElement，但 mutation 绝不能被当作流式噪音忽略
  assert.equal(
    isIgnorableChatStreamingMutation({
      type: "attributes",
      target,
      attributeName: "data-testid",
    }),
    false,
    "流式区内 data-testid 属性变动/移除不得被误吞",
  );
  assert.equal(
    isIgnorableChatStreamingMutation({
      type: "attributes",
      target,
      attributeName: "role",
    }),
    false,
    "流式区内 role 属性变动/移除不得被误吞",
  );
  assert.equal(
    isIgnorableChatStreamingMutation({
      type: "attributes",
      target,
      attributeName: "style",
    }),
    true,
    "普通样式属性变动仍保持流式短路",
  );

  // CSS Color 4 科学计数法解析
  assert.deepEqual(parseCssColor("rgb(18 24 38 / 1e-2)"), { r: 18, g: 24, b: 38, a: 0.01 });
  assert.deepEqual(parseCssColor("rgb(1e2 2e1 3e1 / 5e-1)"), { r: 100, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(parseCssColor("rgb(1E+2 2.5e1 3e0 / 2.5E-1)"), { r: 100, g: 25, b: 3, a: 0.25 });
  assert.deepEqual(parseCssColor("rgba(1e2, 2e1, 3e1, 5e-1)"), { r: 100, g: 20, b: 30, a: 0.5 });
  const sciPct = parseCssColor("rgb(1e2% 2e1% 3e1% / 5e1%)");
  assert.ok(sciPct);
  assert.ok(Math.abs(sciPct.r - 255) < 1e-6);
  assert.ok(Math.abs(sciPct.g - 51) < 1e-6);
  assert.ok(Math.abs(sciPct.b - 76.5) < 1e-6);
  assert.ok(Math.abs(sciPct.a - 0.5) < 1e-6);

  for (const invalidSci of ["rgb(1e 20 30)", "rgb(1e+ 20 30)", "rgb(1e1.5 20 30)"]) {
    assert.equal(parseCssColor(invalidSci), null, `非法科学计数法应返回 null: ${invalidSci}`);
  }
});

test("CR 回归 [P2-3]：ChatTypographySettingsSection 在 loading 态传递 ready=false 给 useSyncChatTypography（零 FOUC）", () => {
  const renderer = createMiniRenderer();
  const syncCalls = [];
  let settingsState = { status: "loading" };

  const settingsMod = loadTsx("client/settings.tsx", {
    react: renderer.react,
    "react/jsx-runtime": {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: Symbol("Fragment"),
    },
    "@getpaseo/plugin": {
      defineSettings: (spec) => spec,
    },
    "react-native": {
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
      StyleSheet: { create: (styles) => styles },
    },
    zod: {
      z: {
        object: () => ({ parse: (value) => value }),
        boolean: () => ({ default: () => ({}) }),
      },
    },
    "@getpaseo/plugin/client": {
      useSettings: () => settingsState,
      useTranslation: () => ({ t: (key) => key }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      SettingsCard: "SettingsCard",
      SettingsSection: "SettingsSection",
      SettingsSwitch: "SettingsSwitch",
      useToast: () => ({ error() {}, success() {}, info() {} }),
    },
    "../shared/chat-typography-settings": chatTypographySettings,
    "../shared/preferences-settings": preferencesSettingsMod,
    "../shared/matter-settings": {
      matterOrchestrationSettings: {},
    },
    "../shared/sidebar-display-settings": {
      defaultSidebarDisplayPrefs: {},
      detectSidebarDisplayPreset: () => "standard",
      SIDEBAR_DISPLAY_PRESETS: {
        compact: {},
        standard: {},
        full: {},
      },
      sidebarDisplaySettings: {},
    },
    "./chat-typography-bridge": {
      useSyncChatTypography: (prefs, platform, ready) => {
        syncCalls.push({ density: prefs.density, platform, ready });
      },
    },
    "./icons": {
      companionIcons: { chevronDown: {}, chevronRight: {} },
    },
    "./matter/settings-section": {
      MatterOrchestrationSettingsSection: "MatterOrchestrationSettingsSection",
    },
    "./messages": { prismMessages: {} },
    "./status/display-prefs": {
      defaultSidebarDisplayPrefs: {},
      sidebarDisplaySettings: {},
    },
    "./status/messages": { statusMessages: {} },
    "./ui-kit": {
      CompactButton: "CompactButton",
      captionStyle: () => ({}),
      headingStyle: () => ({}),
    },
  });

  const theme = {
    colors: {
      foreground: "#111",
      mutedForeground: "#666",
      surface0: "#fff",
      surface1: "#f5f5f5",
      surface2: "#eee",
      border: "#ddd",
      accent: "#2563eb",
      accentForeground: "#fff",
      destructive: "#dc2626",
    },
  };

  const renderTypographySection = () => {
    let node = renderer.renderComponent(
      settingsMod.ChatTypographySettingsSection,
      { theme, compact: false, platform: "web" },
      "settings-typography-loading",
    );
    let depth = 0;
    while (node && typeof node === "object" && typeof node.type === "function") {
      node = renderer.renderComponent(node.type, node.props, `settings-typography-loading-${depth++}`);
    }
    return node;
  };

  renderTypographySection();
  assert.deepEqual(syncCalls, [
    { density: chatTypographySettings.defaultChatTypographyPrefs.density, platform: "web", ready: false },
  ]);

  settingsState = {
    status: "ready",
    revision: "rev-1",
    saving: false,
    saveError: null,
    values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyDensity: "tight" },
    save: async () => {},
  };
  renderTypographySection();
  assert.deepEqual(syncCalls, [
    { density: chatTypographySettings.defaultChatTypographyPrefs.density, platform: "web", ready: false },
    { density: "tight", platform: "web", ready: true },
  ]);
});
