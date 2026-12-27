import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  acquireWebCometVisibilityPause,
  bindNativeParentReturnPill,
  bindScopedComposerSendInterceptor,
  COMET_PAUSED_ATTR,
  createWebStyleOwner,
  HOST_COMPAT_REGISTRY_SYMBOL,
  installHostCompat,
  isWebDomAvailable,
  pauseDomObserverDuring,
  PILL_HARMONY_STYLE_ID,
  probeAssistantMessages,
  probeComposerDock,
  probeNativeSubagentHeader,
  probeParentReturnPill,
  SELECTION_OVERLAY_ID,
  signalUserScrollUp,
  subscribeDomMutations,
  subscribeSelectionOverlay,
  VISUAL_MODAL_STYLE_ID,
} from "../client/host-compat/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadIsolatedHostCompatBundle(tag) {
  const cache = new Map();
  const loadModule = (absPath) => {
    if (cache.has(absPath)) return cache.get(absPath);
    const source = readFileSync(absPath, "utf8");
    const { outputText } = ts.transpileModule(source, {
      fileName: absPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    });
    const moduleObj = { exports: {} };
    cache.set(absPath, moduleObj.exports);
    const dir = path.dirname(absPath);
    const localRequire = (specifier) => {
      if (specifier === "react") {
        return { useEffect() {}, useState: (v) => [typeof v === "function" ? v() : v, () => {}] };
      }
      const resolved = path.resolve(dir, specifier);
      if (resolved.endsWith(".ts") || resolved.endsWith(".tsx")) {
        return loadModule(resolved);
      }
      return loadModule(`${resolved}.ts`);
    };
    runInNewContext(
      outputText,
      {
        module: moduleObj,
        exports: moduleObj.exports,
        require: localRequire,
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
        crypto: globalThis.crypto,
      },
      { filename: `${path.basename(absPath)}#${tag}` },
    );
    cache.set(absPath, moduleObj.exports);
    return moduleObj.exports;
  };
  return loadModule(path.join(REPO_ROOT, "client", "host-compat", "index.ts"));
}

function listFilesRecursive(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(fullPath));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripComments(source) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.TSX, source);
  let out = "";
  let lastEnd = 0;
  while (true) {
    const token = scanner.scan();
    if (token === ts.SyntaxKind.EndOfFileToken) break;
    const tokenStart = scanner.getTokenPos();
    const tokenEnd = scanner.getTextPos();
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      out += source.slice(lastEnd, tokenStart);
      out += source.slice(tokenStart, tokenEnd).replace(/[^\n]/g, " ");
      lastEnd = tokenEnd;
    }
  }
  out += source.slice(lastEnd);
  return out;
}

function createEventHub() {
  const listeners = new Map();
  return {
    listeners,
    listenerCount(type) {
      if (type) return listeners.get(type)?.size ?? 0;
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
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

function createMockElement(tagName, ownerDoc) {
  const attrs = new Map();
  const hub = createEventHub();
  const element = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id: "",
    textContent: "",
    innerHTML: "",
    value: "",
    style: {},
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
      if (child.parentElement) child.remove();
      child.parentElement = element;
      element.children.push(child);
      return child;
    },
    insertBefore(child, before) {
      if (child.parentElement) child.remove();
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
      for (const part of selector.split(",").map((s) => s.trim())) {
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
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === element) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    getBoundingClientRect() {
      return { top: 80, left: 40, right: 240, bottom: 120, width: 200, height: 40 };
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

function createMockWindow(doc, selectionRef) {
  const hub = createEventHub();
  const win = {
    innerWidth: 1024,
    innerHeight: 768,
    getSelection: () => selectionRef.current,
    ...hub,
  };
  doc.defaultView = win;
  return win;
}

test("静态边界门禁：非 host-compat 客户端文件不含裸 Web DOM / 宿主选择器耦合", () => {
  const excludedRelativePaths = new Set([
    "client/visual/theme-doc.ts",
    "client/visual/demo.ts",
  ]);
  const forbiddenPatterns = [
    { name: "bare document.*", regex: /(?<![.\w$])document\.[A-Za-z_$]/ },
    { name: "bare window.*", regex: /(?<![.\w$])window\.[A-Za-z_$]/ },
    { name: "new MutationObserver", regex: /\bnew\s+MutationObserver\b/ },
    { name: "getComputedStyle", regex: /\bgetComputedStyle\b/ },
    { name: "matchMedia(", regex: /\bmatchMedia\s*\(/ },
    { name: "WheelEvent", regex: /\bWheelEvent\b/ },
    { name: 'data-testid="', regex: /data-testid="/ },
  ];

  const candidateFiles = [
    path.join(REPO_ROOT, "index.client.tsx"),
    ...listFilesRecursive(path.join(REPO_ROOT, "client")).filter((filePath) => {
      const rel = path.relative(REPO_ROOT, filePath).split(path.sep).join("/");
      if (rel.startsWith("client/host-compat/")) return false;
      if (excludedRelativePaths.has(rel)) return false;
      return true;
    }),
  ];

  const violations = [];
  for (const filePath of candidateFiles) {
    const rel = path.relative(REPO_ROOT, filePath).split(path.sep).join("/");
    const stripped = stripComments(readFileSync(filePath, "utf8"));
    const lines = stripped.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      for (const rule of forbiddenPatterns) {
        if (rule.regex.test(line)) {
          violations.push(`${rel}:${index + 1} matched ${rule.name}: ${line.trim()}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], `发现未收口到 client/host-compat/ 的宿主耦合：\n${violations.join("\n")}`);

  const hostCompatFiles = listFilesRecursive(path.join(REPO_ROOT, "client", "host-compat"));
  assert.ok(hostCompatFiles.length >= 10, "client/host-compat/ 应包含全部模块化文件");
  for (const filePath of hostCompatFiles) {
    const rel = path.relative(REPO_ROOT, filePath).split(path.sep).join("/");
    const source = readFileSync(filePath, "utf8");
    assert.doesNotMatch(
      source,
      /from\s+["']react-native["']/,
      `${rel} 不应直接 import react-native，以保持纯 Node-ESM 可测性`,
    );
  }
});

test("跨 bundle 热重载租约：双实例交叠挂载并按正/逆序卸载，仅最后持有者销毁共享资源", async () => {
  const bundleA = loadIsolatedHostCompatBundle("reload-a");
  const bundleB = loadIsolatedHostCompatBundle("reload-b");
  assert.notEqual(bundleA.createWebStyleOwner, bundleB.createWebStyleOwner);
  assert.notEqual(bundleA.subscribeDomMutations, bundleB.subscribeDomMutations);
  assert.notEqual(bundleA.subscribeSelectionOverlay, bundleB.subscribeSelectionOverlay);
  assert.notEqual(bundleA.installHostCompat, bundleB.installHostCompat);

  for (const reverse of [false, true]) {
    const doc = createMockDocument();
    const selectionRef = { current: null };
    const win = createMockWindow(doc, selectionRef);

    let observerConstructions = 0;
    let observerDisconnects = 0;
    let lastBodyObserveOptions = null;
    let notifyObserver = null;

    class MockMutationObserver {
      constructor(callback) {
        observerConstructions += 1;
        notifyObserver = callback;
      }
      observe(target, options) {
        if (target === doc.body) lastBodyObserveOptions = options;
      }
      disconnect() {
        observerDisconnects += 1;
      }
    }

    const scope = { document: doc, window: win, MutationObserver: MockMutationObserver };

    const styleA = bundleA.createWebStyleOwner("paseo-test-shared-style", ".a{color:red}");
    const styleB = bundleB.createWebStyleOwner("paseo-test-shared-style", ".a{color:red}");
    assert.equal(styleA.ensure(doc), true);
    assert.equal(styleB.ensure(doc), true);
    assert.equal(doc.head.children.filter((el) => el.id === "paseo-test-shared-style").length, 1);

    let hitsA = 0;
    let hitsB = 0;
    const unsubObsA = bundleA.subscribeDomMutations(doc, { onMutation: () => { hitsA += 1; } }, { scope });
    const unsubObsB = bundleB.subscribeDomMutations(doc, { onMutation: () => { hitsB += 1; } }, { scope });
    assert.equal(observerConstructions, 1, "跨 bundle 仅应创建 1 个单例 MutationObserver");
    assert.equal(Boolean(lastBodyObserveOptions?.characterData), false, "dom-observer 不应启用全 body characterData 监听");

    const disconnectsBeforePause = observerDisconnects;
    bundleB.pauseDomObserverDuring(doc, () => {
      assert.equal(observerDisconnects, disconnectsBeforePause + 1, "新 bundle 应能暂停跨 bundle 共享 observer");
    }, { scope });
    notifyObserver?.([{ type: "childList", target: doc.body, addedNodes: [] }]);
    assert.equal(hitsA, 1);
    assert.equal(hitsB, 1);

    const subOptions = (markerId) => ({
      markerId,
      icons: { quote: { svg: "<svg/>" }, note: { svg: "<svg/>" }, sideChat: { svg: "<svg/>" } },
      canAskSideChat: () => false,
      getColors: () => ({
        accent: "#2563eb",
        accentForeground: "#fff",
        border: "#ccc",
        foreground: "#111",
        surface0: "#fff",
        surface1: "#f5f5f5",
      }),
      getLabels: () => ({
        quote: "Quote",
        annotate: "Note",
        askSideChat: "Aside",
        notePlaceholder: "Note",
        noteAriaLabel: "Note",
        addNote: "Add",
      }),
      parseForkSeq: () => null,
      onQuote() {},
      onAskSideChat() {},
      doc,
      win,
      scope,
    });

    const selA = bundleA.subscribeSelectionOverlay(subOptions("marker-a"));
    const selB = bundleB.subscribeSelectionOverlay(subOptions("marker-b"));
    assert.equal(doc.listenerCount(), 5, "跨 bundle 选区监听仅注册 1 份 document 监听组");
    assert.equal(win.listenerCount("scroll"), 1, "跨 bundle 选区监听仅注册 1 份 window scroll 监听");

    const visA = bundleA.acquireWebCometVisibilityPause(doc);
    const visB = bundleB.acquireWebCometVisibilityPause(doc);
    const compatA = bundleA.installHostCompat({ doc, scope });
    const compatB = bundleB.installHostCompat({ doc, scope });
    assert.ok(doc.getElementById(PILL_HARMONY_STYLE_ID));
    const visualModalStyle = doc.getElementById(VISUAL_MODAL_STYLE_ID);
    assert.ok(visualModalStyle, "installHostCompat 应注入视觉全屏弹窗宽屏样式");
    assert.match(
      visualModalStyle.textContent,
      /\[role="dialog"\]:has\(\[data-testid="paseo-visual-modal-body"\],\s*\[data-testid="paseo-visual-modal-frame"\]\)/,
    );
    assert.match(visualModalStyle.textContent, /max-width:\s*min\(1600px,\s*100%\)\s*!important/);

    const releaseA = () => {
      styleA.cleanup();
      unsubObsA();
      selA.dispose();
      visA();
      compatA();
    };
    const releaseB = () => {
      styleB.cleanup();
      unsubObsB();
      selB.dispose();
      visB();
      compatB();
    };

    const [firstRelease, secondRelease] = reverse ? [releaseB, releaseA] : [releaseA, releaseB];
    firstRelease();
    firstRelease();

    assert.ok(doc.getElementById("paseo-test-shared-style"), "首个 bundle 释放后共享 style 必须保留");
    assert.ok(doc.getElementById(PILL_HARMONY_STYLE_ID), "首个 bundle 释放后 pill-harmony style 必须保留");
    assert.ok(doc.getElementById(VISUAL_MODAL_STYLE_ID), "首个 bundle 释放后视觉弹窗 style 必须保留");
    assert.equal(doc.listenerCount(), 6, "首个 bundle 释放后 selection(5) + visibility(1) 监听必须保留");
    assert.equal(win.listenerCount("scroll"), 1);

    secondRelease();

    assert.equal(doc.getElementById("paseo-test-shared-style"), null, "最后持有者退出后共享 style 应清理");
    assert.equal(doc.getElementById(PILL_HARMONY_STYLE_ID), null, "最后持有者退出后 pill-harmony style 应清理");
    assert.equal(doc.getElementById(VISUAL_MODAL_STYLE_ID), null, "最后持有者退出后视觉弹窗 style 应清理");
    assert.equal(doc.listenerCount(), 0, "最后持有者退出后 document 监听应清零");
    assert.equal(win.listenerCount(), 0, "最后持有者退出后 window 监听应清零");
    assert.equal(doc.documentElement.hasAttribute(COMET_PAUSED_ATTR), false);
    assert.equal(doc[HOST_COMPAT_REGISTRY_SYMBOL], undefined, "全部租约归零后注册表引用应清理无残留");
  }
});

test("单例监听数量与路由：3 个 selection-overlay 与 2 个 parent-return 仅各挂 1 份全局监听且精准路由", async () => {
  const doc = createMockDocument();
  const selectionRef = { current: null };
  const win = createMockWindow(doc, selectionRef);

  const quoted = [];
  const chats = [0, 1, 2].map((index) => {
    const scroll = doc.createElement("div");
    scroll.setAttribute("data-testid", "agent-chat-scroll");
    const bubble = doc.createElement("div");
    bubble.setAttribute("data-testid", "assistant-message");
    const marker = doc.createElement("div");
    marker.id = `paseo-companion-sel-anchor-chat-${index}`;
    scroll.appendChild(bubble);
    scroll.appendChild(marker);
    doc.body.appendChild(scroll);
    return { scroll, bubble, marker };
  });

  const handles = chats.map((chat, index) =>
    subscribeSelectionOverlay({
      markerId: chat.marker.id,
      icons: { quote: { svg: "<svg/>" }, note: { svg: "<svg/>" }, sideChat: { svg: "<svg/>" } },
      canAskSideChat: () => false,
      getColors: () => ({
        accent: "#2563eb",
        accentForeground: "#fff",
        border: "#ccc",
        foreground: "#111",
        surface0: "#fff",
        surface1: "#f5f5f5",
      }),
      getLabels: () => ({
        quote: `Quote-${index}`,
        annotate: "Note",
        askSideChat: "Aside",
        notePlaceholder: "Note",
        noteAriaLabel: "Note",
        addNote: "Add",
      }),
      parseForkSeq: () => null,
      onQuote: (quote) => quoted.push({ index, quote }),
      onAskSideChat() {},
      doc,
      win,
    }),
  );

  assert.equal(doc.listenerCount("mouseup"), 1);
  assert.equal(doc.listenerCount("selectionchange"), 1);
  assert.equal(doc.listenerCount("keyup"), 1);
  assert.equal(doc.listenerCount("mousedown"), 1);
  assert.equal(doc.listenerCount("keydown"), 1);
  assert.equal(win.listenerCount("scroll"), 1);

  selectionRef.current = {
    isCollapsed: false,
    rangeCount: 1,
    anchorNode: chats[1].bubble,
    focusNode: chats[1].bubble,
    toString: () => "路由到第二个会话",
    removeAllRanges() {
      selectionRef.current = null;
    },
    getRangeAt: () => ({
      getBoundingClientRect: () => ({ top: 100, left: 40, right: 160, bottom: 120, width: 120, height: 20 }),
    }),
  };

  doc.emit("mouseup", { target: chats[1].bubble });
  await new Promise((resolve) => setTimeout(resolve, 25));

  const overlay = doc.getElementById(SELECTION_OVERLAY_ID);
  assert.ok(overlay, "应渲染浮动引用条");
  const citeButton = overlay.querySelectorAll("button")[0];
  assert.ok(citeButton);
  citeButton.emit("click", {});
  assert.deepEqual(quoted, [{ index: 1, quote: "路由到第二个会话" }]);
  assert.equal(doc.getElementById(SELECTION_OVERLAY_ID), null);

  handles[0].dispose();
  handles[1].dispose();
  assert.equal(doc.listenerCount("mouseup"), 1);
  handles[2].dispose();
  assert.equal(doc.listenerCount(), 0);
  assert.equal(win.listenerCount(), 0);

  const activated = [];
  const tracks = [0, 1].map((index) => {
    const track = doc.createElement("div");
    track.setAttribute("data-testid", "composer-track-scroll");
    const anchor = doc.createElement("div");
    anchor.id = `side-anchor-${index}`;
    const parentPill = doc.createElement("button");
    parentPill.setAttribute("data-testid", "composer-parent-agent-pill");
    parentPill.setAttribute("title", `orig-${index}`);
    track.appendChild(anchor);
    track.appendChild(parentPill);
    doc.body.appendChild(track);
    return { anchor, parentPill };
  });

  const unbind0 = bindNativeParentReturnPill({
    anchorId: tracks[0].anchor.id,
    tooltip: "custom-0",
    isActive: () => true,
    onActivate: () => activated.push(0),
    doc,
  });
  const unbind1 = bindNativeParentReturnPill({
    anchorId: tracks[1].anchor.id,
    tooltip: "custom-1",
    isActive: () => true,
    onActivate: () => activated.push(1),
    doc,
  });

  assert.equal(doc.listenerCount("click"), 1);
  assert.equal(doc.listenerCount("keydown"), 1);
  assert.equal(tracks[1].parentPill.getAttribute("title"), "custom-1");

  doc.emit("click", { button: 0, target: tracks[1].parentPill });
  assert.deepEqual(activated, [1]);

  unbind0();
  unbind1();
  assert.equal(doc.listenerCount(), 0);
  assert.equal(tracks[0].parentPill.getAttribute("title"), "orig-0");
  assert.equal(tracks[1].parentPill.getAttribute("title"), "orig-1");
});

test("能力探针与适配接口在非 Web 或缺失宿主 data-testid 时优雅降级且不死循环", async () => {
  const emptyScope = {};
  assert.equal(isWebDomAvailable(emptyScope), false);
  assert.equal(probeComposerDock("missing", { scope: emptyScope }), null);
  assert.deepEqual(probeAssistantMessages(null, emptyScope), []);
  assert.deepEqual(probeNativeSubagentHeader(null, emptyScope), []);
  assert.equal(probeParentReturnPill("missing", { scope: emptyScope }), null);
  assert.equal(signalUserScrollUp(null), false);
  assert.equal(signalUserScrollUp({}), false);

  const noopCompat = installHostCompat({ doc: null, scope: emptyScope });
  noopCompat();

  const noopSelection = subscribeSelectionOverlay({
    markerId: "missing",
    icons: { quote: { svg: "" }, note: { svg: "" }, sideChat: { svg: "" } },
    canAskSideChat: () => false,
    getColors: () => ({
      accent: "#000",
      accentForeground: "#fff",
      border: "#ccc",
      foreground: "#000",
      surface0: "#fff",
      surface1: "#eee",
    }),
    getLabels: () => ({
      quote: "",
      annotate: "",
      askSideChat: "",
      notePlaceholder: "",
      noteAriaLabel: "",
      addNote: "",
    }),
    parseForkSeq: () => null,
    onQuote() {},
    onAskSideChat() {},
    doc: null,
    win: null,
    scope: emptyScope,
  });
  noopSelection.updateAppearance();
  noopSelection.dismiss();
  noopSelection.dispose();

  const bareDoc = createMockDocument();
  let lookups = 0;
  const originalGetById = bareDoc.getElementById;
  bareDoc.getElementById = (id) => {
    lookups += 1;
    return originalGetById(id);
  };
  const stopInterceptor = bindScopedComposerSendInterceptor({
    anchorId: "never-exists",
    markerPrefix: "prefix-",
    onIntercept() {
      assert.fail("缺失宿主结构时不应触发发送拦截");
    },
    maxRetries: 3,
    retryDelayMs: 5,
    doc: bareDoc,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(lookups, 4, "应仅执行 1 次初始探测 + maxRetries(3) 次重试后优雅停止");
  stopInterceptor();

  const owner = createWebStyleOwner("no-web", ".x{}");
  assert.equal(owner.ensure(null), false);
  owner.cleanup();
});
