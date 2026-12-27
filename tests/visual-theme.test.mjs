import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { createVisualDemo } from "../client/visual/demo.ts";
import { visualMessages } from "../client/visual/messages.ts";
import {
  VISUAL_RUNTIME_SCRIPT,
  buildThemeVars,
  wrapThemedVisualHtml,
} from "../client/visual/theme-doc.ts";
import { createPendingVisualQueue, measureVisualPayloadBytes } from "../server/visual-queue.ts";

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
  assert.ok(doc.includes("<div data-paseo-fit-box><div data-paseo-fit-bounds><div data-paseo-fit-stage><div>Hello Chart</div></div></div></div>"));
  assert.ok(doc.includes('name="viewport"'));
});

function runFitScenario({ availW, contentW, unscaledH, original = false, platform, rect }) {
  const box = { clientWidth: availW, style: {}, hasAttribute: () => original };
  if (rect) box.getBoundingClientRect = () => rect;
  const bounds = { style: {} };
  let resized;
  let mutated;
  let frames = 0;
  const observed = [];
  class ResizeObserver {
    constructor(cb) { resized = cb; }
    observe(el) { observed.push(el); }
  }
  class MutationObserver {
    constructor(cb) { mutated = cb; }
    observe() {}
  }
  const stage = {
    scrollWidth: contentW,
    scrollHeight: unscaledH,
    offsetHeight: unscaledH,
    style: {},
    children: [{ tagName: "DIV", scrollWidth: contentW, getBoundingClientRect: () => ({ left: 0, right: contentW, width: contentW, height: unscaledH }) }],
    getBoundingClientRect: () => ({ left: 0, right: contentW, width: contentW, height: unscaledH }),
  };
  const posted = [];
  const doc = {
    readyState: "complete",
    documentElement: { clientWidth: availW + 24, dataset: { paseoPlatform: platform }, style: { setProperty() {} } },
    body: {},
    querySelector: (sel) => (sel === "[data-paseo-fit-box]" ? box : sel === "[data-paseo-fit-stage]" ? stage : bounds),
    addEventListener() {},
  };
  const events = {};
  const win = {
    innerWidth: availW + 24,
    parent: { postMessage: (msg) => posted.push(msg) },
    addEventListener(type, fn) { events[type] = fn; },
    getComputedStyle: el => el.css ?? { paddingLeft: "12px", paddingRight: "12px", paddingBottom: "12px" },
    requestAnimationFrame: (fn) => { frames++; fn(); },
  };
  runInNewContext(
    VISUAL_RUNTIME_SCRIPT,
    { window: win, document: doc, ResizeObserver, MutationObserver, setTimeout: () => 0 },
    { timeout: 1000 },
  );
  return { box, bounds, stage, posted, resized, mutated, observed, frames: () => frames, events, win };
}

test("嵌入高度只跟随可见边界，内部滚动、计时刷新和视口反馈不挪动后文", () => {
  const rect = { width: 866, bottom: 562.375 };
  const fit = runFitScenario({ availW: 866, contentW: 866, unscaledH: 887, rect });
  const heights = () => fit.posted.filter(e => e.type === "paseo-visual-height").map(e => e.height);
  assert.deepEqual(heights(), [575]);
  fit.stage.scrollHeight = 1681;
  fit.resized();
  fit.stage.scrollHeight = 1201;
  fit.mutated([{ type: "characterData" }]);
  assert.deepEqual(heights(), [575]);
  rect.bottom = 895.6;
  fit.events.resize();
  assert.deepEqual(heights(), [575, 908]);
  rect.width = 0;
  rect.bottom = 0;
  fit.events.resize();
  assert.deepEqual(heights(), [575, 908]);

  const viewportBox = { width: 320, bottom: 432 };
  const relative = runFitScenario({ availW: 320, contentW: 320, unscaledH: 420, rect: viewportBox });
  relative.win.innerHeight = 420;
  viewportBox.bottom = 442;
  relative.events.resize();
  relative.win.innerHeight = 454;
  viewportBox.bottom += 34;
  relative.events.resize();
  assert.deepEqual(relative.posted.filter(e => e.height).map(e => e.height), [444, 454]);
});

test("只有内嵌网页向上翻阅时才通知主会话，内层列表、缩放和触屏多指操作独立", () => {
  const layout = { availW: 356, contentW: 356, unscaledH: 756 };
  const { events, posted, win } = runFitScenario({ ...layout, platform: "web" });
  const signals = () => posted.filter(e => e.type === "paseo-visual-scroll-up").length;
  const target = { nodeType: 1, scrollTop: 0, css: { overflowY: "auto" } };
  const wheel = extra => events.wheel({ target, deltaY: -40, deltaX: 0, isTrusted: true, ...extra });
  for (const blocked of [{ isTrusted: false }, { defaultPrevented: true }, { ctrlKey: true },
    { shiftKey: true }, { deltaY: 40 }, { deltaX: 60 }]) wheel(blocked);
  target.scrollTop = 27;
  wheel();
  target.scrollTop = 0;
  target.css.overscrollBehaviorY = "contain";
  wheel();
  target.css.overscrollBehaviorY = "auto";
  win.scrollY = 72;
  wheel();
  assert.equal(signals(), 0);
  win.scrollY = 0;
  wheel();
  assert.equal(signals(), 1);
  events.touchstart({ touches: [{ clientY: 110 }] });
  events.touchmove({ isTrusted: true, touches: [{ clientY: 99 }], target });
  events.touchmove({ isTrusted: true, touches: [{ clientY: 140 }], target });
  events.touchmove({ isTrusted: true, touches: [{ clientY: 200 }, { clientY: 250 }], target });
  assert.equal(signals(), 2);
  assert.equal(runFitScenario({ ...layout, platform: "android" }).events.wheel, undefined);
  assert.equal(runFitScenario({ ...layout, platform: "web", original: true }).events.wheel, undefined);
});

test("VISUAL_RUNTIME_SCRIPT 在横向溢出时按比例缩放并回写精确高度，不溢出时保持 1:1 排版", () => {
  // Case 1: 640px wide design inside 320px mobile viewport -> scales to 0.5 and halves box height cleanly
  const overflow = runFitScenario({ availW: 320, contentW: 640, unscaledH: 800 });
  assert.equal(overflow.stage.style.width, "640px");
  assert.equal(overflow.stage.style.transform, "scale(0.5)");
  assert.equal(overflow.box.style.height, "400px");
  assert.equal(overflow.box.style.overflowX, "hidden");
  assert.equal(overflow.bounds.style.width, "320px");
  assert.equal(overflow.posted.length, 1);
  assert.equal(overflow.posted[0].type, "paseo-visual-ready");

  // Case 2: 310px responsive card inside 320px mobile viewport -> stays crisp 1:1 with no transform
  const nativeFit = runFitScenario({ availW: 320, contentW: 310, unscaledH: 520 });
  assert.equal(nativeFit.stage.style.transform, "");
  assert.equal(nativeFit.stage.style.width, "");
  assert.equal(nativeFit.box.style.height, "");
});

test("320px 宽度下达到最低缩放后仍可滚到最右侧，放大后可查看原尺寸", () => {
  for (const contentW of [960, 1200, 1440]) {
    const fit = runFitScenario({ availW: 320, contentW, unscaledH: 800 });
    assert.equal(fit.stage.style.transform, "scale(0.35)");
    assert.equal(fit.box.style.overflowX, "auto");
    assert.equal(fit.box.style.webkitOverflowScrolling, "touch");
    assert.equal(fit.bounds.style.width, Math.ceil(contentW * 0.35) + "px");
    assert.ok(parseInt(fit.box.style.height) >= 280 + 16);
    assert.equal(fit.posted.at(-1).type, "paseo-visual-overflow");
    assert.equal(fit.posted.at(-1).overflow, true);
    fit.box.clientWidth = 720;
    fit.resized();
    assert.equal(fit.box.style.overflowX, "hidden");
    assert.equal(fit.posted.at(-1).overflow, false);
    const modal = runFitScenario({ availW: 320, contentW, unscaledH: 800, original: true });
    assert.equal(modal.stage.style.transform, "");
    assert.equal(modal.bounds.style.width, contentW + "px");
    assert.equal(modal.box.style.overflowX, "auto");
  }
});

test("内容高度改变时重新计算高度，不响应自身的样式写入", () => {
  const fit = runFitScenario({ availW: 320, contentW: 640, unscaledH: 800 });
  assert.deepEqual(fit.observed, [fit.box, fit.stage]);
  fit.resized();
  fit.mutated([{ type: "attributes", target: fit.stage, attributeName: "style" }]);
  assert.equal(fit.frames(), 0);
  fit.stage.scrollHeight = 1061;
  fit.resized();
  assert.equal(fit.box.style.height, "531px");
  fit.resized();
  assert.equal(fit.frames(), 1);
  fit.mutated([{ type: "attributes", target: fit.stage.children[0], attributeName: "style" }]);
  assert.equal(fit.frames(), 2);
});

test("完整文档可省略 body 的起止标签，保留 head、脚本和显式属性", () => {
  const content = "<main>完整内容</main>";
  const head = '<script>const html = "<body>假标签</body>"</script><title>T</title>';
  for (const [prefix, suffix] of [
    ["<!doctype html><html><head>" + head + "</head>", "</html>"],
    ["<html>" + head, ""],
    ["<!doctype html><head>" + head + "</head>", "</body></html>"],
    ['<html><head>' + head + '</head><body data-note="a>b">', "</html>"],
  ]) {
    const doc = wrapThemedVisualHtml(prefix + content + suffix, lightTheme);
    assert.ok(doc.includes(head + "</head>"));
    assert.ok(doc.includes("<div data-paseo-fit-stage>" + content + "</div></div></div></body></html>"));
    assert.equal(doc.match(/<div data-paseo-fit-box>/g)?.length, 1);
    if (prefix.includes("data-note")) assert.ok(doc.includes('<body data-note="a>b">'));
  }
  assert.ok(wrapThemedVisualHtml(content, darkTheme, true).includes("<div data-paseo-fit-box data-paseo-original>"));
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
      function checkWidths(values) {
        elements.bars.rows.forEach((row, i) => {
          const width = parseFloat(row.parts[".fill"].style.width);
          assert.ok(Math.abs(width - values[i] / Math.max(...values) * 100) < 1e-8);
        });
      }
      assert.equal(elements.bars.rows.length, 3);
      checkWidths([240, 95, 68]);
      assert.equal(elements.bars.rows[0].parts[".label"].textContent, expected.row);
      assert.equal(elements.bars.rows[0].parts[".value"].textContent, expected.latency);
      assert.equal(elements["btn-p99"].attributes["aria-pressed"], "true");
      elements["btn-err"].onclick();
      checkWidths([0.0142, 0.0001, 0.0002]);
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

test("createPendingVisualQueue 暂存回合内可视化卡片并在回合结束一次性顺序刷出，支持重试、串行隔离与过期清理", async () => {
  let fakeNow = 1_760_000_000_000;
  const queue = createPendingVisualQueue({
    maxCardsPerAgent: 2,
    ttlMs: 10_000,
    maxRetries: 1,
    retryDelayMs: 0,
    now: () => fakeNow,
  });
  queue.enqueue("agent-1", { id: "card-a", title: "初版", html: "<div>v1</div>", height: 420 });
  queue.enqueue("agent-1", { id: "card-b", title: "第二张", html: "<div>b</div>" });
  queue.enqueue("agent-1", { id: "card-a", title: "更新版", subtitle: "含对比", html: "<div>v2</div>", height: 600 });
  queue.enqueue("agent-2", { id: "card-c", title: "其他会话", html: "<div>c</div>" });

  assert.equal(queue.peek("agent-1").length, 2);
  assert.equal(queue.peek("agent-1")[0].title, "更新版");

  // Transient error on first attempt recovers via automatic retry
  let cardAAttempts = 0;
  const appended = [];
  const emitted = await queue.flush("agent-1", async (card) => {
    if (card.id === "card-a" && cardAAttempts === 0) {
      cardAAttempts += 1;
      throw new Error("transient");
    }
    appended.push(card.id);
  });
  assert.equal(emitted, 2);
  assert.deepEqual(appended, ["card-a", "card-b"]);
  assert.equal(queue.peek("agent-1").length, 0);

  // Repeated flush is a safe no-op
  const emittedAgain = await queue.flush("agent-1", async (card) => {
    appended.push(card.id);
  });
  assert.equal(emittedAgain, 0);
  assert.deepEqual(appended, ["card-a", "card-b"]);

  // Persistent failure reports onError without blocking remaining queued cards
  queue.enqueue("agent-2", { id: "card-d", title: "续传卡片", html: "<div>d</div>" });
  const errors = [];
  const okIds = [];
  const partialCount = await queue.flush(
    "agent-2",
    async (card) => {
      if (card.id === "card-c") throw new Error("boom");
      okIds.push(card.id);
    },
    (card, err) => errors.push(`${card.id}:${err.message}`),
  );
  assert.equal(partialCount, 1);
  assert.deepEqual(okIds, ["card-d"]);
  assert.deepEqual(errors, ["card-c:boom"]);

  // Concurrent flushes for the same agent serialize cleanly without interleaving
  const order = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  queue.enqueue("agent-3", { id: "turn-1", title: "T1", html: "<div>1</div>" });
  const p1 = queue.flush("agent-3", async (card) => {
    order.push(`start:${card.id}`);
    await firstGate;
    order.push(`end:${card.id}`);
  });
  queue.enqueue("agent-3", { id: "turn-2", title: "T2", html: "<div>2</div>" });
  const p2 = queue.flush("agent-3", async (card) => {
    order.push(`start:${card.id}`);
    order.push(`end:${card.id}`);
  });
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.deepEqual(order, ["start:turn-1", "end:turn-1", "start:turn-2", "end:turn-2"]);

  // Bounded cap rejects new ids; TTL prunes stale sessions; clearAll resets all
  queue.enqueue("agent-cap", { id: "c1", title: "1", html: "<div/>" });
  queue.enqueue("agent-cap", { id: "c2", title: "2", html: "<div/>" });
  assert.deepEqual(queue.enqueue("agent-cap", { id: "c3", title: "3", html: "<div/>" }),
    { accepted: false, reason: "capacity" });
  assert.deepEqual(queue.peek("agent-cap").map((c) => c.id), ["c1", "c2"]);

  fakeNow += 20_000;
  queue.enqueue("agent-fresh", { id: "f1", title: "f", html: "<div/>" });
  assert.equal(queue.peek("agent-cap").length, 0);
  assert.equal(queue.peek("agent-fresh").length, 1);
  queue.clearAll();
  assert.equal(queue.peek("agent-fresh").length, 0);
});

const card = (id, title = id) => ({ id, title, html: "<div/>" });

test("turnId 隔离同名卡片并共享容量，未指定 turnId 仍能刷出所有回合", async () => {
  const queue = createPendingVisualQueue({ maxCardsPerAgent: 3 });
  queue.enqueue("a", card("id", "一"), "t1");
  queue.enqueue("a", card("id", "二"), "t2");
  queue.enqueue("a", card("id", "旧接口"));
  assert.equal(queue.enqueue("a", card("id", "更新"), "t1").accepted, true);
  assert.equal(queue.enqueue("a", card("id"), "t3").reason, "capacity");
  assert.deepEqual(queue.peek("a", "t2"), [card("id", "二")]);
  const seen = [];
  const append = async (c) => { seen.push(c.title); };
  assert.equal(await queue.flush("a", append, undefined, { turnId: "t1" }), 1);
  assert.deepEqual(seen, ["更新"]);
  queue.discardTurn("a", "t2");
  queue.enqueue("a", card("id", "三"), "t3");
  assert.equal(await queue.flush("a", append), 2);
  assert.deepEqual(seen, ["更新", "旧接口", "三"]);
});

test("每张卡片独立过期，peek、flush、flushAll 和失败重放都遵守原 TTL", async () => {
  let time = 0;
  const queue = createPendingVisualQueue({ ttlMs: 50, now: () => time, maxRetries: 0 });
  const seen = [];
  const append = async (c) => { seen.push(c.id); };
  queue.enqueue("a", card("old"));
  time = 20;
  queue.enqueue("a", card("fresh"));
  time = 50;
  assert.deepEqual(queue.peek("a"), [card("fresh")]);
  time = 70;
  assert.equal(await queue.flush("a", append), 0);
  queue.enqueue("b", card("failed"));
  time = 90;
  await queue.flush("b", async () => { throw new Error("transient"); });
  assert.equal(queue.peek("b").length, 1);
  queue.enqueue("c", card("live"));
  time = 120;
  assert.equal(await queue.flushAll(async (_, c) => append(c)), 1);
  assert.deepEqual(seen, ["live"]);
  queue.enqueue("d", card("first"));
  queue.enqueue("d", card("late"));
  await queue.flush("d", async (c) => { time += 51; await append(c); });
  assert.deepEqual(seen, ["live", "first"]);
});

test("耗尽重试后有界保留，永久错误不重试，支持下一次 flush 补发与显式丢弃", async () => {
  const queue = createPendingVisualQueue({ maxCardsPerAgent: 2, maxRetries: 1, retryDelayMs: 0 });
  queue.enqueue("a", card("later"), "t");
  queue.enqueue("a", card("invalid"), "t");
  const attempts = [];
  const errors = [];
  const fail = async (c) => {
    attempts.push(c.id);
    throw Object.assign(new Error(c.id), { status: c.id === "invalid" ? 400 : 503 });
  };
  const report = (c, e, disposition) => errors.push([c.id, e.message, disposition]);
  assert.equal(await queue.flush("a", fail, report), 0);
  assert.deepEqual(attempts, ["later", "later", "invalid"]);
  assert.deepEqual(errors, [["later", "later", "retained"], ["invalid", "invalid", "permanent"]]);
  assert.deepEqual(queue.peek("a", "t"), [card("later")]);
  queue.enqueue("a", card("also"));
  assert.equal(queue.enqueue("a", card("too-many")).reason, "capacity");
  assert.equal(await queue.flush("a", async (c) => assert.equal(c.id, "later"), report, { turnId: "t" }), 1);
  await queue.flush("a", fail, report, { dropFailed: true });
  assert.equal(errors.at(-1)[2], "dropped");
  assert.deepEqual(queue.peek("a"), []);
});

test("clearAll、clear 和 discardTurn 取消在途快照的后续卡片、重试和旧代次", async () => {
  for (const action of ["clearAll", "clear", "discardTurn"]) {
    const queue = createPendingVisualQueue({ maxRetries: 2, retryDelayMs: 0 });
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const calls = [];
    const append = async (c) => {
      calls.push(c.title);
      if (c.title === "old") {
        started.resolve();
        await gate.promise;
        throw new Error("late rejection");
      }
    };
    queue.enqueue("a", card("one", "old"), "t");
    queue.enqueue("a", card("two"), "t");
    const running = queue.flush("a", append);
    queue.enqueue("a", card("queued"), "t");
    const queued = queue.flush("a", append);
    queue.enqueue("a", card("other"), "other");
    queue.enqueue("b", card("untouched"));
    await started.promise;
    if (action === "discardTurn") queue.discardTurn("a", "t");
    else if (action === "clear") queue.clear("a");
    else queue.clearAll();
    queue.enqueue("a", card("one", "new"), "t");
    gate.resolve();
    await Promise.all([running, queued, queue.flush("a", append, undefined, { turnId: "t" })]);
    assert.deepEqual(calls, ["old", "new"]);
    assert.equal(queue.peek("a").length, action === "discardTurn" ? 1 : 0);
    assert.equal(queue.peek("b").length, action === "clearAll" ? 0 : 1);
    queue.dispose();
    assert.deepEqual(queue.enqueue("a", card("blocked")), { accepted: false, reason: "disposed" });
  }
});

test("同回合新版本在追加期间入队，旧版本失败后不会覆盖新版本", async () => {
  const queue = createPendingVisualQueue({ maxRetries: 0 });
  const dispositions = [];
  queue.enqueue("a", card("same", "v1"), "turn");
  const first = queue.flush("a", async () => { throw new Error("retry"); },
    (_, __, disposition) => dispositions.push(disposition));
  queue.enqueue("a", card("same", "v2"), "turn");
  assert.equal(await first, 0);
  assert.deepEqual(dispositions, ["dropped"]);
  assert.deepEqual(queue.peek("a", "turn"), [card("same", "v2")]);
});

test("跨轮复用同一 ID 时释放旧失败占位，关闭补发保留其他卡片和会话", async () => {
  const queue = createPendingVisualQueue({ maxCardsPerAgent: 2, maxRetries: 0 });
  const fail = async () => { throw Error("offline"); };
  queue.enqueue("a", card("same", "old"), "first");
  queue.enqueue("a", card("other"), "first");
  queue.enqueue("b", card("same", "independent"), "first");
  await queue.flushAll(fail);
  assert.equal(queue.enqueue("a", card("same", "new"), "second").accepted, true);
  assert.deepEqual(queue.peek("a", "first"), [card("other")]);
  const seen = [];
  const append = async c => { seen.push(c.title); };
  await queue.flush("a", append, undefined, { turnId: "second" });
  await queue.flush("a", append);
  assert.deepEqual(seen, ["new", "other"]);
  assert.deepEqual(queue.peek("b"), [card("same", "independent")]);
});

test("旧轮追加失败晚于新轮入队时，不保留旧内容或丢弃新轮的重试", async () => {
  const queue = createPendingVisualQueue({ maxRetries: 0 });
  const fail = async () => { throw Error("offline"); };
  queue.enqueue("a", card("same", "old"), "one");
  const first = queue.flush("a", fail, undefined, { turnId: "one" });
  queue.enqueue("a", card("same", "new"), "two");
  const second = queue.flush("a", fail, undefined, { turnId: "two" });
  await Promise.all([first, second]);
  assert.deepEqual(queue.peek("a"), [card("same", "new")]);
  const seen = [];
  await queue.flush("a", async c => { seen.push(c.title); });
  assert.deepEqual(seen, ["new"]);
});

test("清理会唤醒正在等待的重试，不阻塞后续回合", { timeout: 1000 }, async () => {
  const queue = createPendingVisualQueue({ retryDelayMs: 5000 });
  let attempts = 0;
  queue.enqueue("a", card("first"));
  const run = queue.flush("a", async () => { attempts++; throw new Error("retry"); });
  await new Promise((resolve) => setImmediate(resolve));
  queue.clear("a");
  assert.equal(await run, 0);
  assert.equal(attempts, 1);
});

test("悬挂 append 超时后不阻塞同批和下一批，超时卡片可补发", { timeout: 1500 }, async () => {
  const queue = createPendingVisualQueue({ appendTimeoutMs: 15, maxRetries: 0 });
  queue.enqueue("a", card("hung"));
  queue.enqueue("a", card("next"));
  const seen = [];
  const errors = [];
  const append = async (c) => {
    if (c.id === "hung") return new Promise(() => {});
    seen.push(c.id);
  };
  const first = queue.flush("a", append, (_, error) => errors.push(error.message));
  queue.enqueue("a", card("after"));
  const second = queue.flush("a", append);
  assert.deepEqual(await Promise.all([first, second]), [1, 1]);
  assert.match(errors[0], /timed out/i);
  assert.deepEqual(seen, ["next", "after"]);
  assert.deepEqual(queue.peek("a"), [card("hung")]);
  assert.equal(await queue.flush("a", async () => {}), 1);
});

test("按 timeline.append 最终 JSON 的 UTF-8 字节计量，识别转义膨胀", () => {
  const payload = { ...card("row", "标题✨"), subtitle: "说明", height: 320, html: '"'.repeat(34 * 1024) };
  const { id, ...data } = payload;
  const actual = JSON.stringify({ type: "plugin", id, kind: "visual-reply", version: 1, data: { id, ...data } });
  assert.equal(measureVisualPayloadBytes(payload), Buffer.byteLength(actual));
  assert.ok(Buffer.byteLength(payload.html) < 46_000);
  assert.ok(measureVisualPayloadBytes(payload) > 64 * 1024);
  assert.ok(measureVisualPayloadBytes({ ...payload, html: "a".repeat(34 * 1024) }) < 64 * 1024);
});
