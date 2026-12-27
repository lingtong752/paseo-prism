import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createCollectionQuery } from "../node_modules/@getpaseo/plugin/dist/client/query.js";
import * as sharedClock from "../client/matter/shared-clock.ts";
import * as model from "../client/matter/model.ts";
import * as execution from "../client/matter/execution-panel-model.ts";
import * as filters from "../client/matter/done-filter.ts";
import * as sorting from "../client/matter/sort-order.ts";
import * as generated from "../client/matter/generated-message.ts";
import * as timing from "../shared/matter-timing.ts";
import * as state from "../shared/matter-state.ts";
import * as summary from "../shared/matter-summary.ts";
import * as statusModel from "../client/status/model.ts";
import { migrateSidebarDisplayPrefs } from "../shared/sidebar-display-settings.ts";

const readClient = (relPath) =>
  readFileSync(new URL("../client/" + relPath, import.meta.url), "utf8");

function loadTsx(relPath, extraExports = "", overrides = {}) {
  const source = readClient(relPath);
  const footer = extraExports ? `\nexport { ${extraExports} };` : "";
  const { outputText } = ts.transpileModule(source + footer, {
    fileName: relPath,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const modules = {
    "./model": model,
    "./execution-panel-model": execution,
    "./done-filter": filters,
    "./generated-message": generated,
    "./sort-order": sorting,
    "./shared-clock": sharedClock,
    "../../shared/matter-timing": timing,
    "../../shared/matter-state": state,
    "../../shared/matter-summary": summary,
    react: { memo: (fn) => fn, useMemo: (fn) => fn(), useEffect() {}, useState: (v) => [typeof v === "function" ? v() : v, () => {}] },
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    "react-native": { StyleSheet: { create: (v) => v }, Platform: { OS: "web", select: (o) => o.web ?? o.default } },
    ...overrides,
  };
  const exports = {};
  new Function("exports", "require", outputText)(exports, (id) => modules[id] ?? {});
  return exports;
}

function makeHooksRuntime() {
  const slots = [];
  const effects = [];
  let cursor = 0;

  function resetRender() {
    cursor = 0;
  }

  const react = {
    memo: (fn) => fn,
    useId: () => "id-" + cursor++,
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) {
        slots[index] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        slots[index] = typeof next === "function" ? next(slots[index]) : next;
      };
      return [slots[index], setState];
    },
    useReducer(reducer, initial) {
      const [val, setVal] = react.useState(initial);
      return [val, (action) => setVal((prev) => reducer(prev, action))];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useMemo(factory, deps) {
      const index = cursor++;
      const prev = slots[index];
      const changed = !prev || !deps || !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((dep, idx) => !Object.is(dep, prev.deps[idx]));
      if (changed) {
        slots[index] = { deps, value: factory() };
      }
      return slots[index].value;
    },
    useCallback(fn, deps) {
      return react.useMemo(() => fn, deps);
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const prev = slots[index];
      const changed = !prev || !deps || !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((dep, idx) => !Object.is(dep, prev.deps[idx]));
      if (changed) {
        effects.push(() => {
          prev?.cleanup?.();
          const cleanup = effect();
          slots[index] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
        });
      }
    },
    useLayoutEffect(effect, deps) {
      return react.useEffect(effect, deps);
    },
  };

  function flushEffects() {
    for (const run of effects.splice(0)) run();
  }

  function unmount() {
    for (const slot of slots) {
      if (slot && typeof slot.cleanup === "function") slot.cleanup();
    }
    slots.length = 0;
    effects.length = 0;
  }

  return { react, resetRender, flushEffects, unmount };
}

function iso(minute) {
  return new Date(Date.UTC(2026, 11, 24, 12, minute, 0)).toISOString();
}

test("boardBucketKey converges per (hostId, workspaceId) across focusedAgentId while isolating hosts and workspaces", () => {
  const store = loadTsx("matter/board-store.tsx", "boardBucketKey");
  assert.equal(
    store.boardBucketKey("ws-1", "agent-A", "host-1"),
    store.boardBucketKey("ws-1", "agent-B", "host-1"),
  );
  assert.equal(
    store.boardBucketKey("ws-1", null, "host-1"),
    store.boardBucketKey("ws-1", "agent-C", "host-1"),
  );
  assert.notEqual(
    store.boardBucketKey("ws-1", "agent-A", "host-1"),
    store.boardBucketKey("ws-1", "agent-A", "host-2"),
  );
  assert.notEqual(
    store.boardBucketKey("ws-1", "agent-A", "host-1"),
    store.boardBucketKey("ws-2", "agent-A", "host-1"),
  );
});

test("multiple focused tabs share one subscription bucket and fast initial push cancels redundant bootstrap getBoard", async () => {
  const readerEffects = [];
  const driverEffects = [];
  let activeEffects = readerEffects;
  let nextReaderId = "reader-A";
  let getBoardCalls = 0;
  let pushEvent = null;
  let subInputs = [];

  const store = loadTsx("matter/board-store.tsx", "boardBucketKey, runtimeBuckets, sharedRegistry", {
    react: {
      useState: (v) => [v, () => {}],
      useId: () => nextReaderId,
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useEffect: (fn) => activeEffects.push(fn),
    },
    "@getpaseo/plugin/client": {
      useWorkspace: () => "host-1",
      useRpc: () => async () => {
        getBoardCalls += 1;
        return { workspaceId: "ws-1", updatedAt: iso(1) };
      },
      useSubscription: (_contract, input, onEvent) => {
        subInputs.push(input);
        pushEvent = onEvent;
        return { status: "live" };
      },
    },
  });

  nextReaderId = "reader-A";
  store.useSharedWorkspaceBoard("ws-1", "agent-A", "host-1");
  const detachA = readerEffects.splice(0).map((fn) => fn()).find((cleanup) => typeof cleanup === "function");

  nextReaderId = "reader-B";
  store.useSharedWorkspaceBoard("ws-1", "agent-B", "host-1");
  const detachB = readerEffects.splice(0).map((fn) => fn()).find((cleanup) => typeof cleanup === "function");

  assert.equal(store.runtimeBuckets.size, 1, "two tabs in same workspace share one bucket");

  nextReaderId = "reader-A";
  const viewA = store.useSharedWorkspaceBoard("ws-1", "agent-A", "host-1");
  nextReaderId = "reader-B";
  const viewB = store.useSharedWorkspaceBoard("ws-1", "agent-B", "host-1");
  assert.ok(viewA.driver, "owner reader renders driver");
  assert.equal(viewB.driver, null, "non-owner reader does not create a second subscription");

  activeEffects = driverEffects;
  viewA.driver.type(viewA.driver.props);
  const driverCleanups = driverEffects.splice(0).map((fn) => fn());

  try {
    assert.deepEqual(subInputs, [{ workspaceId: "ws-1", focusedAgentId: "agent-B" }]);
    const firstPush = { workspaceId: "ws-1", updatedAt: iso(2), revision: 1 };
    pushEvent(firstPush);
    assert.equal(store.useSharedWorkspaceBoard("ws-1", "agent-B", "host-1").snapshot, firstPush);
    assert.equal(viewA.driver.props.runtime.bootstrapTimer, undefined, "fast push clears pending bootstrap timer");
    assert.equal(getBoardCalls, 0, "no redundant getBoard RPC when push arrives first");

    // Revision monotonicity ignores stale revisions and accepts newer ones.
    pushEvent({ workspaceId: "ws-1", updatedAt: iso(9), revision: 1 });
    assert.equal(store.useSharedWorkspaceBoard("ws-1", "agent-A", "host-1").snapshot, firstPush);
    const secondPush = { workspaceId: "ws-1", updatedAt: iso(1), revision: 2 };
    pushEvent(secondPush);
    assert.equal(store.useSharedWorkspaceBoard("ws-1", "agent-A", "host-1").snapshot, secondPush);

    // Unmounting owner hands ownership cleanly to reader-B while keeping the shared bucket alive.
    detachA();
    assert.equal(store.runtimeBuckets.size, 1);
    nextReaderId = "reader-B";
    assert.ok(store.useSharedWorkspaceBoard("ws-1", "agent-B", "host-1").driver);
  } finally {
    for (const cleanup of driverCleanups) cleanup?.();
    detachB();
  }
  assert.equal(store.runtimeBuckets.size, 0);
});

test("board-store triggers fallback bootstrap getBoard if initial push does not arrive before delay", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  let timerIdSeq = 1;

  globalThis.setTimeout = (fn, delay) => {
    const entry = { id: timerIdSeq++, fn, delay, cleared: false };
    scheduled.push(entry);
    return entry;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === "object") handle.cleared = true;
  };

  try {
    const effects = [];
    let getBoardCalls = 0;
    const getBoardInputs = [];
    const pending = Promise.withResolvers();
    const store = loadTsx("matter/board-store.tsx", "runtimeBuckets", {
      react: {
        useState: (v) => [v, () => {}],
        useId: () => "reader-1",
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
        useEffect: (fn) => effects.push(fn),
      },
      "@getpaseo/plugin/client": {
        useWorkspace: () => "host-1",
        useRpc: () => (input) => {
          getBoardCalls += 1;
          getBoardInputs.push(input);
          return pending.promise;
        },
        useSubscription: () => ({ status: "connecting" }),
      },
    });

    store.useSharedWorkspaceBoard("ws-fallback", "agent-1", "host-1");
    const detach = effects.shift()();
    const driver = store.useSharedWorkspaceBoard("ws-fallback", "agent-1", "host-1").driver;
    effects.length = 0;
    driver.type(driver.props);
    const cleanups = effects.splice(0).map((fn) => fn());

    try {
      assert.equal(getBoardCalls, 0, "connecting stream waits briefly before firing bootstrap getBoard");
      const bootstrapEntry = scheduled.find((item) => item.delay === 500 && !item.cleared);
      assert.ok(bootstrapEntry, "schedules 500ms fallback bootstrap timer");
      bootstrapEntry.fn();
      assert.equal(getBoardCalls, 1, "fires exactly one fallback getBoard after delay");
      assert.deepEqual(getBoardInputs, [{ workspaceId: "ws-fallback", focusedAgentId: "agent-1" }]);
      const fallbackSnap = { workspaceId: "ws-fallback", updatedAt: iso(4) };
      pending.resolve(fallbackSnap);
      await pending.promise;
      assert.equal(store.useSharedWorkspaceBoard("ws-fallback", "agent-1", "host-1").snapshot, fallbackSnap);
    } finally {
      for (const cleanup of cleanups) cleanup?.();
      detach();
    }
    assert.equal(store.runtimeBuckets.size, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("board-store forwards live focusedAgentId across root switches in one bucket and allows lower per-root revision on root switch", async () => {
  const boardHooks = makeHooksRuntime();
  const driverHooks = makeHooksRuntime();
  let activeRuntime = boardHooks;
  const subInputs = [];
  const getBoardInputs = [];
  let pushEvent = null;

  const delegatedReact = {
    memo: (fn) => fn,
    useId: () => "panel-1",
    useState: (...args) => activeRuntime.react.useState(...args),
    useReducer: (...args) => activeRuntime.react.useReducer(...args),
    useRef: (...args) => activeRuntime.react.useRef(...args),
    useMemo: (...args) => activeRuntime.react.useMemo(...args),
    useCallback: (...args) => activeRuntime.react.useCallback(...args),
    useEffect: (...args) => activeRuntime.react.useEffect(...args),
    useLayoutEffect: (...args) => activeRuntime.react.useLayoutEffect(...args),
  };

  const store = loadTsx("matter/board-store.tsx", "runtimeBuckets, sharedRegistry", {
    react: delegatedReact,
    "@getpaseo/plugin/client": {
      useWorkspace: () => "host-1",
      useRpc: () => async (input) => {
        getBoardInputs.push(input);
        return { workspaceId: input.workspaceId, updatedAt: iso(1), effectiveRootAgentId: input.focusedAgentId, revision: 1 };
      },
      useSubscription: (_contract, input, onEvent) => {
        subInputs.push(input);
        pushEvent = onEvent;
        return { status: "live" };
      },
    },
  });

  const renderPanel = (focusedAgentId) => {
    activeRuntime = boardHooks;
    boardHooks.resetRender();
    const view = store.useSharedWorkspaceBoard("ws-multi", focusedAgentId, "host-1");
    boardHooks.flushEffects();
    return view;
  };
  const renderDriver = (driver) => {
    activeRuntime = driverHooks;
    driverHooks.resetRender();
    driver.type(driver.props);
    driverHooks.flushEffects();
  };

  // Mount board panel focused on root-A
  renderPanel("root-A");
  let view = renderPanel("root-A");
  assert.equal(store.runtimeBuckets.size, 1);
  assert.ok(view.driver);
  assert.equal(view.driver.props.focusedAgentId, "root-A");

  // Render owner driver with shared react hooks
  renderDriver(view.driver);
  assert.deepEqual(subInputs.at(-1), { workspaceId: "ws-multi", focusedAgentId: "root-A" });

  const snapA = { workspaceId: "ws-multi", updatedAt: iso(1), viewMode: "auto", effectiveRootAgentId: "root-A", revision: 1 };
  pushEvent(snapA);
  assert.equal(store.getCachedWorkspaceBoardSnapshot("ws-multi", "host-1"), snapA);

  // Switch focus to root-B: same single bucket, updated focusedAgentId passed to driver
  renderPanel("root-B");
  view = renderPanel("root-B");
  assert.equal(store.runtimeBuckets.size, 1);
  assert.equal(view.driver.props.focusedAgentId, "root-B");
  renderDriver(view.driver);
  assert.deepEqual(subInputs.at(-1), { workspaceId: "ws-multi", focusedAgentId: "root-B" });

  const snapB = { workspaceId: "ws-multi", updatedAt: iso(2), viewMode: "auto", effectiveRootAgentId: "root-B", revision: 2 };
  pushEvent(snapB);
  assert.equal(renderPanel("root-B").snapshot, snapB);

  // Switch back to root-A: server returns cached per-root revision 1 (< 2), must still publish on root switch
  renderPanel("root-A");
  view = renderPanel("root-A");
  assert.equal(view.driver.props.focusedAgentId, "root-A");
  renderDriver(view.driver);
  assert.deepEqual(subInputs.at(-1), { workspaceId: "ws-multi", focusedAgentId: "root-A" });
  pushEvent(snapA);
  assert.equal(renderPanel("root-A").snapshot, snapA);

  // Same-root stale revision is still rejected
  const staleSameRoot = { workspaceId: "ws-multi", updatedAt: iso(9), viewMode: "auto", effectiveRootAgentId: "root-A", revision: 1 };
  pushEvent(staleSameRoot);
  assert.equal(renderPanel("root-A").snapshot, snapA);

  driverHooks.unmount();
  boardHooks.unmount();
  assert.equal(store.runtimeBuckets.size, 0);
});

test("shared-clock runs a single interval across concurrent subscribers, cleans up at zero and restarts cleanly", () => {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const intervals = [];
  let intervalSeq = 1;

  globalThis.setInterval = (fn, delay) => {
    const handle = { id: intervalSeq++, fn, delay, cleared: false, unref() {} };
    intervals.push(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    if (handle && typeof handle === "object") handle.cleared = true;
  };

  try {
    const clock = sharedClock.createSharedSecondClock();
    assert.equal(clock.isRunning(), false);
    assert.equal(clock.getSubscriberCount(), 0);

    const ticksA = [];
    const ticksB = [];
    const unsubA1 = clock.subscribe((now) => ticksA.push(now));
    const unsubA2 = clock.subscribe((now) => ticksA.push(now));
    const unsubThrow = clock.subscribe(() => {
      throw new Error("boom");
    });
    const unsubB = clock.subscribe((now) => ticksB.push(now));

    assert.equal(intervals.length, 1, "multiple concurrent subscribers share a single setInterval");
    assert.equal(intervals[0].delay, 1000);
    assert.equal(clock.isRunning(), true);
    assert.equal(clock.getSubscriberCount(), 4);

    intervals[0].fn();
    assert.equal(ticksA.length, 2, "identical listener callbacks are tracked independently");
    assert.equal(ticksB.length, 1, "throwing listener does not block sibling subscribers");

    unsubA1();
    unsubA1(); // idempotent double-unsubscribe
    assert.equal(clock.getSubscriberCount(), 3);
    assert.equal(intervals[0].cleared, false);

    unsubA2();
    unsubThrow();
    assert.equal(clock.getSubscriberCount(), 1);
    assert.equal(intervals[0].cleared, false);

    unsubB();
    assert.equal(clock.getSubscriberCount(), 0);
    assert.equal(clock.isRunning(), false);
    assert.equal(intervals[0].cleared, true, "clears interval immediately when count hits zero");

    // Resubscribing starts a fresh interval cleanly and cleans up again.
    const unsubC = clock.subscribe((now) => ticksB.push(now));
    assert.equal(intervals.length, 2);
    assert.equal(intervals[1].cleared, false);
    assert.equal(clock.isRunning(), true);
    intervals[1].fn();
    assert.equal(ticksB.length, 2);
    unsubC();
    assert.equal(intervals[1].cleared, true);
    assert.equal(clock.isRunning(), false);
    assert.equal(clock.getSubscriberCount(), 0);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("useSharedSecondClock subscribes only when active and releases timer on deactivate/unmount", () => {
  const { react, resetRender, flushEffects, unmount } = makeHooksRuntime();
  const mod = loadTsx("matter/shared-clock.ts", "", { react });

  resetRender();
  mod.useSharedSecondClock(false);
  flushEffects();
  assert.deepEqual(mod.getSharedSecondClockStats(), { subscribers: 0, running: false });

  resetRender();
  mod.useSharedSecondClock(true);
  flushEffects();
  assert.deepEqual(mod.getSharedSecondClockStats(), { subscribers: 1, running: true });

  resetRender();
  mod.useSharedSecondClock(false);
  flushEffects();
  assert.deepEqual(mod.getSharedSecondClockStats(), { subscribers: 0, running: false });

  resetRender();
  mod.useSharedSecondClock(true);
  flushEffects();
  assert.deepEqual(mod.getSharedSecondClockStats(), { subscribers: 1, running: true });
  unmount();
  assert.deepEqual(mod.getSharedSecondClockStats(), { subscribers: 0, running: false });
});

test("board-panel uses shared-clock leaf timers without per-card setInterval and avoids resorting on search", () => {
  const panelSource = readClient("matter/board-panel.tsx");
  assert.match(panelSource, /from "\.\/shared-clock"/);
  assert.doesNotMatch(panelSource, /\bsetInterval\s*\(/);

  const clockSource = readClient("matter/shared-clock.ts");
  assert.doesNotMatch(clockSource, /\b(window|document|HTMLElement|MutationObserver)\b/);

  let sortCalls = 0;
  const { react, resetRender, flushEffects, unmount } = makeHooksRuntime();
  const snapshot = {
    sortMode: "default",
    manualOrder: [],
    hideDone: false,
    summary: { visibleCount: 2, workingCount: 1 },
    matters: [
      { workspaceId: "ws", agentId: "a", title: "Alpha", status: "working", subagents: [], attentions: [], createdAt: iso(1) },
      { workspaceId: "ws", agentId: "b", title: "Beta", status: "review", subagents: [], attentions: [], createdAt: iso(2) },
    ],
  };
  const { createMatterBoardPanel } = loadTsx("matter/board-panel.tsx", "", {
    react,
    "./sort-order": {
      ...sorting,
      sortMatterCards: (...args) => {
        sortCalls += 1;
        return sorting.sortMatterCards(...args);
      },
    },
    "@getpaseo/plugin/client": {
      useRpc: (rpc) => rpc,
      useTranslation: () => ({ t: (key) => key }),
      useWorkspaceLayout: () => null,
    },
    "@getpaseo/plugin/client/ui": { useToast: () => ({ show() {}, error() {} }), TextInput: "TextInput", Icon: "Icon", ScrollView: "ScrollView" },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { isDarkTheme: () => false },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ runningEffect: "subtle" }) },
    "../ui-kit": { captionStyle: () => ({}), headingStyle: () => ({}) },
    "../icons": { companionIcons: {} },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot, connectionStatus: "live", status: "ready", error: null, retry() {}, driver: null }) },
  });

  const Panel = createMatterBoardPanel({});
  const findSearchInput = (node) => {
    if (!node) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findSearchInput(item);
        if (found) return found;
      }
      return null;
    }
    if (node.type === "TextInput") return node;
    if (node.props?.children) return findSearchInput(node.props.children);
    return null;
  };

  const renderPanel = () => {
    resetRender();
    const wrapper = Panel({ workspaceId: "ws", host: { id: "h1" }, theme: { colors: {} }, layout: { platform: "web" } });
    const tree = wrapper.type(wrapper.props);
    flushEffects();
    return tree;
  };

  const firstTree = renderPanel();
  assert.equal(sortCalls, 1);
  const searchInput = findSearchInput(firstTree);
  assert.ok(searchInput);
  searchInput.props.onChangeText("Alpha");
  renderPanel();
  searchInput.props.onChangeText("Beta");
  renderPanel();
  assert.equal(sortCalls, 1, "typing in search input reuses sortedVisibleMatters without re-sorting");
  unmount();
});

test("board-panel leaf timers share one global 1s interval across multiple active cards and rows", () => {
  const hooksA = makeHooksRuntime();
  const hooksB = makeHooksRuntime();
  const hooksRow = makeHooksRuntime();
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const intervals = [];

  globalThis.setInterval = (fn, delay) => {
    const handle = { fn, delay, cleared: false, unref() {} };
    intervals.push(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    if (handle && typeof handle === "object") handle.cleared = true;
  };

  try {
    const clockFor = (runtime) => loadTsx("matter/shared-clock.ts", "", { react: runtime.react });
    const shared = sharedClock.createSharedSecondClock();
    const makeBoundClock = (runtime) => ({
      useSharedSecondClock(active) {
        const [now, setNow] = runtime.react.useState(() => Date.now());
        runtime.react.useEffect(() => {
          if (!active) return;
          setNow(Date.now());
          return shared.subscribe(setNow);
        }, [active]);
        return active ? now : Date.now();
      },
    });

    const loadLeaf = (runtime) => loadTsx("matter/board-panel.tsx", "CardElapsedTimer, LiveBoardAgentRow", {
      react: runtime.react,
      "./shared-clock": makeBoundClock(runtime),
      "./execution-panel-elements": { Timer: "Timer", AgentRow: "AgentRow" },
    });

    const modA = loadLeaf(hooksA);
    const modB = loadLeaf(hooksB);
    const modRow = loadLeaf(hooksRow);

    hooksA.resetRender();
    const timerA = modA.CardElapsedTimer({ mode: "running", start: iso(1), end: null, ticking: true, color: "blue" });
    hooksA.flushEffects();

    hooksB.resetRender();
    modB.CardElapsedTimer({ mode: "permission", start: iso(2), end: null, ticking: true, color: "orange" });
    hooksB.flushEffects();

    hooksRow.resetRender();
    const rowTree = modRow.LiveBoardAgentRow({
      row: { id: "w1", title: "Worker", tone: "running", depth: 1, turnStartedAtMs: Date.parse(iso(1)), observedAtMs: Date.parse(iso(1)) },
      colors: {},
      compact: false,
      ticking: true,
      open() {},
    });
    hooksRow.flushEffects();

    assert.equal(timerA.type, "Timer");
    assert.equal(rowTree.type, "AgentRow");
    assert.equal(shared.getSubscriberCount(), 3);
    assert.equal(intervals.length, 1, "three active leaf timers start only one 1s interval");
    assert.equal(intervals[0].cleared, false);

    hooksA.unmount();
    hooksB.unmount();
    assert.equal(shared.getSubscriberCount(), 1);
    assert.equal(intervals[0].cleared, false);

    hooksRow.unmount();
    assert.equal(shared.getSubscriberCount(), 0);
    assert.equal(intervals[0].cleared, true);

    // Also verify default exported hook from shared-clock compiles cleanly with independent runtime.
    const standalone = clockFor(hooksA);
    assert.equal(typeof standalone.useSharedSecondClock, "function");
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("pill memoizes board counts and presentation across unrelated re-renders", () => {
  const { react, resetRender, flushEffects, unmount } = makeHooksRuntime();
  let formatCalls = 0;
  const snapshot = {
    effectiveRootAgentId: "root",
    hideDone: false,
    matters: [{ agentId: "child-1", status: "working", attentions: [] }],
  };
  const liveGroups = [{ key: "running", items: [{ id: "child-1" }] }];
  const t = (key) => key;

  const { createMatterBoardComposerPill } = loadTsx("matter/pill.tsx", "", {
    react,
    "./model": {
      ...model,
      formatMatterPillPresentation: (...args) => {
        formatCalls += 1;
        return model.formatMatterPillPresentation(...args);
      },
    },
    "@getpaseo/plugin/client": {
      useAgent: () => ({ hidden: false }),
      useAgents: () => liveGroups,
      useTranslation: () => ({ t }),
    },
    "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false, isNativeSubagent: () => false },
    "../icons": { companionIcons: { kanban: "kanban" } },
    "../pill-harmony": { acquireHideNativeSubagentPillOnWeb: () => () => {} },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({ runningEffect: "subtle" }) },
    "../status/model": { classifyAgentLiveStatus: () => "running" },
    "../status/status-pill": { StatusComposerPill: "StatusComposerPill" },
    "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot, driver: null }) },
    "./messages": { matterMessages: {} },
  });

  const Pill = createMatterBoardComposerPill({ workspaceLayout: () => ({ open() {}, explorer: { show() {} } }) });
  const props = {
    agentId: "root",
    workspaceId: "ws-1",
    host: { id: "host-1" },
    theme: { colors: {} },
    layout: { platform: "web" },
  };

  const renderPill = () => {
    resetRender();
    const outer = Pill(props);
    const inner = outer.type(outer.props);
    flushEffects();
    return inner;
  };

  renderPill();
  renderPill();
  renderPill();
  assert.equal(formatCalls, 1, "memoized counts & presentation avoid recomputing on unrelated re-renders");
  unmount();
});

test("sidebar-view merges useWorkspaces into a single query and preserves pinned, grouped and project filter slices", () => {
  const projectA = { hostId: "h1", id: "proj-a", key: "h1:proj-a" };
  const projectB = { hostId: "h2", id: "proj-b", key: "h2:proj-b" };
  const makeWs = (id, hostId, project, extra = {}) => ({
    ref: { hostId, id, key: `${hostId}:${id}` },
    id,
    hostId,
    name: id,
    project,
    projectDisplayName: project ? project.id.toUpperCase() : null,
    archivingAt: null,
    background: false,
    pinnedAt: null,
    createdAt: iso(1),
    lastPromptAt: iso(1),
    labels: [],
    indicator: "done",
    status: "done",
    ...extra,
  });

  const workspaces = [
    makeWs("w-pin-old", "h1", projectA, { pinnedAt: iso(1), lastPromptAt: iso(10) }),
    makeWs("w-pin-new", "h2", projectB, { pinnedAt: iso(2), lastPromptAt: iso(20) }),
    makeWs("w-a1", "h1", projectA, { lastPromptAt: iso(15), status: "running", indicator: "running" }),
    makeWs("w-b1", "h2", projectB, { lastPromptAt: iso(12), status: "done", indicator: "done" }),
    makeWs("w-none", "h1", null, { lastPromptAt: iso(5), status: "done", indicator: "done" }),
    makeWs("w-bg", "h1", projectA, { background: true, lastPromptAt: iso(30) }),
    makeWs("w-arch", "h1", projectA, { archivingAt: iso(30), lastPromptAt: iso(40) }),
  ];

  for (const [groupMode, hostFilter, projFilter] of [
    ["project", "all", "all"],
    ["host", "all", "all"],
    ["status", "all", "all"],
    ["none", "h1", "all"],
    ["project", "all", projectB.key],
  ]) {
    const { react, resetRender, flushEffects, unmount } = makeHooksRuntime();
    const queryProjector = createCollectionQuery();
    let useWorkspacesCalls = 0;
    const prefs = migrateSidebarDisplayPrefs({
      groupMode,
      hostFilter,
      projFilter,
      sortMode: "activity",
      showBackgroundWorkspaces: false,
    });

    const { createStatusFlowSidebarView } = loadTsx("status/sidebar-view.tsx", "", {
      react,
      "react-native": {
        StyleSheet: { create: (v) => v },
        Platform: { OS: "web", select: () => "mono" },
        Pressable: "Pressable",
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": {
        openExternalUrl() {},
        useSettings: () => ({ status: "ready", values: prefs, revision: "r1", save: async () => true, reload: async () => {} }),
        useHosts: () => [{ serverId: "h1", label: "Host One" }, { serverId: "h2", label: "Host Two" }],
        usePaseo: () => ({}),
        useTranslation: () => ({ t: (key) => key }),
        useAgents: () => [],
        useWorkspace: () => null,
        useProject: () => null,
        useProjects: () => [projectA, projectB],
        useWorkspaceLayout: () => null,
        useWorkspaces: (query) => {
          useWorkspacesCalls += 1;
          return queryProjector(workspaces, query);
        },
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        Modal: "Modal",
        ProjectIcon: "ProjectIcon",
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText() {},
        useToast: () => ({ show() {}, error() {} }),
      },
      "../companion/model": { sideChatSource: () => null },
      "../icons": { companionIcons: {} },
      "../ui-kit": { CompactButton: "CompactButton", headingStyle: () => ({}), captionStyle: () => ({}) },
      "./comet-border": { CometCardFrame: "CometCardFrame", isDarkTheme: () => false, statusSurfaceColors: () => ({}) },
      "./display-prefs": { defaultSidebarDisplayPrefs: prefs, sidebarDisplaySettings: {} },
      "./messages": { statusMessages: {} },
      "./model": statusModel,
      "./runtime-parser": { formatWorkspaceChecks: () => null, formatWorkspacePr: () => null, formatWorkspaceServices: () => [] },
      "./unread-tracker": {
        explorerAgentId: () => null,
        isSideChatUnread: () => false,
        markSideChatViewed() {},
        useSideChatObservations() {},
        useSideChatUnreadVersion: () => 0,
      },
      "./workspace-runtime": { useWorkspaceRuntimeMap: () => ({}) },
    });

    const Sidebar = createStatusFlowSidebarView(async () => {});
    resetRender();
    const tree = Sidebar({
      theme: { colors: { surface0: "#fff", surface1: "#f5f5f5", border: "#ddd", foreground: "#111", foregroundMuted: "#666" } },
      layout: { platform: "web", compact: false },
      active: {},
    });
    flushEffects();

    assert.equal(useWorkspacesCalls, 1, `groupMode=${groupMode} should invoke useWorkspaces exactly once`);

    const collect = (node) => {
      if (!node) return [];
      if (Array.isArray(node)) return node.flatMap(collect);
      if (!node.props) return [];
      return [node, ...collect(node.props.children)];
    };
    const allNodes = collect(tree);
    const renderedWorkspaceKeys = allNodes
      .filter((node) => node.props?.reference?.key)
      .map((node) => node.props.reference.key);

    if (groupMode === "project" && hostFilter === "all" && projFilter === "all") {
      // Pinned items appear first in desc lastPromptAt order, followed by unpinned groups excluding background/archiving.
      assert.deepEqual(renderedWorkspaceKeys, ["h2:w-pin-new", "h1:w-pin-old", "h1:w-a1", "h2:w-b1", "h1:w-none"]);
    } else if (groupMode === "none" && hostFilter === "h1") {
      assert.deepEqual(renderedWorkspaceKeys, ["h1:w-pin-old", "h1:w-a1", "h1:w-none"]);
    } else if (projFilter === projectB.key) {
      assert.deepEqual(renderedWorkspaceKeys, ["h2:w-pin-new", "h2:w-b1"]);
    }

    unmount();
  }
});
