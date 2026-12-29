import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";
import { z } from "zod";
import * as sdk from "@getpaseo/plugin";
import * as realRpcContext from "../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";
import { createCollectionQuery } from "../node_modules/@getpaseo/plugin/dist/client/query.js";
import * as matterContracts from "../shared/matter-contracts.ts";
import { defaultPreferences } from "../shared/preferences-settings.ts";
import {
  LIGHT_THEME,
  createReactNativeStub,
  findAll,
  findByTestId,
  flattenStyle,
  transpileAndLoadModule,
} from "./_helpers/client-harness.mjs";

const REACT_MEMO_TYPE = Symbol.for("react.memo");
const REACT_FORWARD_REF_TYPE = Symbol.for("react.forward_ref");
const REACT_FRAGMENT_TYPE = Symbol.for("react.fragment");
const REACT_CONTEXT_TYPE = Symbol.for("react.context");
const REACT_PROVIDER_TYPE = Symbol.for("react.provider");

const REACT_INTERNALS = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

function depsChanged(prevDeps, nextDeps) {
  if (!prevDeps || !nextDeps) return true;
  if (prevDeps.length !== nextDeps.length) return true;
  for (let idx = 0; idx < nextDeps.length; idx += 1) {
    if (!Object.is(prevDeps[idx], nextDeps[idx])) return true;
  }
  return false;
}

function createRealReact19Renderer({ strictMode = false } = {}) {
  const fibers = new Map();
  let activeFiber = null;
  let rootElement = null;
  let dirty = false;
  let rendering = false;
  const hookViolations = [];
  const contextStacks = new Map();
  const pendingLayoutEffects = [];
  const pendingPassiveEffects = [];
  const pendingSubscriptions = [];

  function pushContext(ctx, value) {
    let stack = contextStacks.get(ctx);
    if (!stack) {
      stack = [];
      contextStacks.set(ctx, stack);
    }
    stack.push(value);
  }

  function popContext(ctx) {
    const stack = contextStacks.get(ctx);
    if (stack && stack.length > 0) stack.pop();
  }

  function readContext(ctx) {
    const stack = contextStacks.get(ctx);
    if (stack && stack.length > 0) {
      return stack[stack.length - 1];
    }
    return ctx._currentValue;
  }

  function claimHook(kind) {
    const fiber = activeFiber;
    if (!fiber) {
      const err = new Error(`Invalid hook call (${kind}) outside function component render.`);
      hookViolations.push(err);
      throw err;
    }
    const idx = fiber.cursor++;
    if (fiber.hookKinds !== null) {
      if (idx >= fiber.hookKinds.length) {
        const err = new Error(
          `[${fiber.name}] Rendered more hooks than during the previous render (extra ${kind} at index ${idx}).`,
        );
        hookViolations.push(err);
        throw err;
      }
      if (fiber.hookKinds[idx] !== kind) {
        const err = new Error(
          `[${fiber.name}] React has detected a change in the order of Hooks: expected ${fiber.hookKinds[idx]} at index ${idx}, got ${kind}.`,
        );
        hookViolations.push(err);
        throw err;
      }
    } else {
      fiber.passHookKinds.push(kind);
    }
    return { fiber, idx };
  }

  function scheduleUpdate() {
    dirty = true;
  }

  const dispatcher = {
    readContext,
    useContext(ctx) {
      const { fiber, idx } = claimHook("useContext");
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = { kind: "context" };
      }
      return readContext(ctx);
    },
    useState(initial) {
      const { fiber, idx } = claimHook("useState");
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        if (fiber.unmounted) return;
        const prev = fiber.hooks[idx];
        const value = typeof next === "function" ? next(prev) : next;
        if (!Object.is(prev, value)) {
          fiber.hooks[idx] = value;
          scheduleUpdate();
        }
      };
      return [fiber.hooks[idx], setState];
    },
    useReducer(reducer, initialArg, init) {
      const { fiber, idx } = claimHook("useReducer");
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = init ? init(initialArg) : initialArg;
      }
      const dispatch = (action) => {
        if (fiber.unmounted) return;
        const prev = fiber.hooks[idx];
        const next = reducer(prev, action);
        if (!Object.is(prev, next)) {
          fiber.hooks[idx] = next;
          scheduleUpdate();
        }
      };
      return [fiber.hooks[idx], dispatch];
    },
    useRef(initial) {
      const { fiber, idx } = claimHook("useRef");
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = { current: initial };
      }
      return fiber.hooks[idx];
    },
    useMemo(factory, deps) {
      const { fiber, idx } = claimHook("useMemo");
      const prev = fiber.hooks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        fiber.hooks[idx] = { kind: "memo", deps, value };
        return value;
      }
      return prev.value;
    },
    useCallback(fn, deps) {
      const { fiber, idx } = claimHook("useCallback");
      const prev = fiber.hooks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        fiber.hooks[idx] = { kind: "callback", deps, value: fn };
        return fn;
      }
      return prev.value;
    },
    useEffect(create, deps) {
      const { fiber, idx } = claimHook("useEffect");
      const prev = fiber.hooks[idx];
      const changed = !prev || !prev.committed || depsChanged(prev.deps, deps);
      if (!prev) {
        fiber.hooks[idx] = {
          kind: "effect",
          phase: "passive",
          deps,
          committed: false,
          create: null,
          cleanup: undefined,
        };
      }
      if (changed) {
        fiber.stagedPassiveEffects.set(idx, { create, deps });
      }
    },
    useLayoutEffect(create, deps) {
      const { fiber, idx } = claimHook("useLayoutEffect");
      const prev = fiber.hooks[idx];
      const changed = !prev || !prev.committed || depsChanged(prev.deps, deps);
      if (!prev) {
        fiber.hooks[idx] = {
          kind: "effect",
          phase: "layout",
          deps,
          committed: false,
          create: null,
          cleanup: undefined,
        };
      }
      if (changed) {
        fiber.stagedLayoutEffects.set(idx, { create, deps });
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const { fiber, idx } = claimHook("useSyncExternalStore");
      const value = getSnapshot();
      const prev = fiber.hooks[idx];
      if (!prev || prev.subscribe !== subscribe) {
        fiber.hooks[idx] = {
          kind: "externalStore",
          subscribe,
          value,
          cleanup: prev?.cleanup,
          needsResubscribe: true,
        };
      } else {
        prev.value = value;
      }
      return value;
    },
    useId() {
      const { fiber, idx } = claimHook("useId");
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = `:r${fiber.path}:${idx}:`;
      }
      return fiber.hooks[idx];
    },
    useTransition() {
      const { fiber, idx } = claimHook("useTransition");
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = { kind: "transition" };
      }
      return [false, (fn) => fn()];
    },
    useDeferredValue(value) {
      const { fiber, idx } = claimHook("useDeferredValue");
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = { kind: "deferred" };
      }
      return value;
    },
    useDebugValue() {},
    useImperativeHandle() {},
  };

  function cleanupFiber(path) {
    const fiber = fibers.get(path);
    if (!fiber) return;
    fiber.unmounted = true;
    for (const hook of fiber.hooks) {
      if (hook && typeof hook === "object" && typeof hook.cleanup === "function") {
        try {
          hook.cleanup();
        } catch {
        }
        hook.cleanup = undefined;
      }
    }
    if (fiber.classInstance && typeof fiber.classInstance.componentWillUnmount === "function") {
      try {
        fiber.classInstance.componentWillUnmount();
      } catch {
      }
    }
    fibers.delete(path);
  }

  function cleanupSubtree(prefix) {
    for (const path of [...fibers.keys()]) {
      if (path === prefix || path.startsWith(`${prefix}/`)) {
        cleanupFiber(path);
      }
    }
  }

  function resolveFunctionComponent(type) {
    if (typeof type === "function" && !type.prototype?.isReactComponent) {
      return { kind: "function", fn: type, name: type.displayName || type.name || "Anonymous" };
    }
    if (type && typeof type === "object" && type.$$typeof === REACT_MEMO_TYPE) {
      const inner = type.type;
      return {
        kind: "function",
        fn: inner,
        name: inner?.displayName || inner?.name || "Memo",
      };
    }
    if (type && typeof type === "object" && type.$$typeof === REACT_FORWARD_REF_TYPE) {
      return {
        kind: "function",
        fn: (props) => type.render(props, null),
        name: type.displayName || type.render?.name || "ForwardRef",
      };
    }
    return null;
  }

  function isContextProviderType(type) {
    if (!type || typeof type !== "object") return null;
    if (type.$$typeof === REACT_PROVIDER_TYPE && type._context) return type._context;
    if (type.$$typeof === REACT_CONTEXT_TYPE) return type;
    return null;
  }

  function reconcile(node, path, visitedPaths) {
    if (node == null || typeof node === "boolean") return null;
    if (typeof node === "string" || typeof node === "number") return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => {
        const keyPart =
          child && typeof child === "object" && child.key != null ? `k:${String(child.key)}` : `i:${idx}`;
        return reconcile(child, `${path}/${keyPart}`, visitedPaths);
      });
    }
    if (typeof node !== "object" || node.type === undefined) {
      return node;
    }

    const { type, props = {} } = node;

    if (type === REACT_FRAGMENT_TYPE) {
      return reconcile(props.children, `${path}/frag`, visitedPaths);
    }

    const providerContext = isContextProviderType(type);
    if (providerContext) {
      pushContext(providerContext, props.value);
      try {
        return reconcile(props.children, `${path}/ctx`, visitedPaths);
      } finally {
        popContext(providerContext);
      }
    }

    if (typeof type === "string") {
      const nextProps = { ...props };
      if (props.children !== undefined) {
        nextProps.children = reconcile(props.children, `${path}/${type}`, visitedPaths);
      }
      return { type, props: nextProps, ...(node.key != null ? { key: node.key } : {}) };
    }

    if (typeof type === "function" && type.prototype?.isReactComponent) {
      visitedPaths.add(path);
      let fiber = fibers.get(path);
      if (fiber && fiber.type !== type) {
        cleanupSubtree(path);
        fiber = undefined;
      }
      if (!fiber) {
        const instance = new type(props);
        instance.props = props;
        instance.updater = {
          isMounted: () => !fiber.unmounted,
          enqueueSetState: (_inst, partial) => {
            if (fiber.unmounted) return;
            const update = typeof partial === "function" ? partial(instance.state, instance.props) : partial;
            if (update != null) {
              instance.state = { ...(instance.state ?? {}), ...update };
              scheduleUpdate();
            }
          },
          enqueueForceUpdate: () => scheduleUpdate(),
        };
        fiber = {
          path,
          type,
          name: type.displayName || type.name || "ClassComponent",
          hooks: [],
          hookKinds: null,
          passHookKinds: [],
          cursor: 0,
          stagedLayoutEffects: new Map(),
          stagedPassiveEffects: new Map(),
          classInstance: instance,
          mounted: false,
          unmounted: false,
        };
        fibers.set(path, fiber);
      } else {
        fiber.classInstance.props = props;
        if (typeof type.getDerivedStateFromProps === "function") {
          const derived = type.getDerivedStateFromProps(props, fiber.classInstance.state);
          if (derived != null) {
            fiber.classInstance.state = { ...(fiber.classInstance.state ?? {}), ...derived };
          }
        }
      }

      const instance = fiber.classInstance;
      const isBoundary =
        typeof type.getDerivedStateFromError === "function" ||
        typeof instance.componentDidCatch === "function";

      const renderClassChildren = () => {
        const output = instance.render();
        return reconcile(output, `${path}/cls`, visitedPaths);
      };

      if (!isBoundary) {
        return renderClassChildren();
      }

      try {
        return renderClassChildren();
      } catch (error) {
        cleanupSubtree(`${path}/cls`);
        if (typeof type.getDerivedStateFromError === "function") {
          const nextState = type.getDerivedStateFromError(error);
          if (nextState != null) {
            instance.state = { ...(instance.state ?? {}), ...nextState };
          }
        }
        if (typeof instance.componentDidCatch === "function") {
          instance.componentDidCatch(error, { componentStack: path });
        }
        return renderClassChildren();
      }
    }

    const resolved = resolveFunctionComponent(type);
    if (resolved) {
      visitedPaths.add(path);
      let fiber = fibers.get(path);
      if (fiber && fiber.type !== type) {
        cleanupSubtree(path);
        fiber = undefined;
      }
      if (!fiber) {
        fiber = {
          path,
          type,
          name: resolved.name,
          hooks: [],
          hookKinds: null,
          passHookKinds: [],
          cursor: 0,
          stagedLayoutEffects: new Map(),
          stagedPassiveEffects: new Map(),
          classInstance: null,
          mounted: false,
          unmounted: false,
        };
        fibers.set(path, fiber);
      }

      const runOnce = () => {
        fiber.cursor = 0;
        fiber.stagedLayoutEffects.clear();
        fiber.stagedPassiveEffects.clear();
        if (fiber.hookKinds === null) {
          fiber.passHookKinds.length = 0;
        }
        const prevFiber = activeFiber;
        activeFiber = fiber;
        let out;
        try {
          out = resolved.fn(props);
          if (fiber.hookKinds === null) {
            fiber.hookKinds = fiber.passHookKinds.slice();
          } else if (fiber.cursor !== fiber.hookKinds.length) {
            const err = new Error(
              `[${fiber.name}] Rendered fewer hooks than expected (${fiber.cursor} vs ${fiber.hookKinds.length}).`,
            );
            hookViolations.push(err);
            throw err;
          }
        } finally {
          activeFiber = prevFiber;
        }
        return out;
      };

      let childOutput = runOnce();
      if (strictMode) {
        childOutput = runOnce();
      }

      if (fiber.stagedLayoutEffects.size > 0) {
        pendingLayoutEffects.push({
          fiber,
          effects: [...fiber.stagedLayoutEffects.entries()],
        });
        fiber.stagedLayoutEffects.clear();
      }
      if (fiber.stagedPassiveEffects.size > 0) {
        pendingPassiveEffects.push({
          fiber,
          effects: [...fiber.stagedPassiveEffects.entries()],
        });
        fiber.stagedPassiveEffects.clear();
      }
      for (const hook of fiber.hooks) {
        if (hook && hook.kind === "externalStore" && hook.needsResubscribe) {
          hook.needsResubscribe = false;
          pendingSubscriptions.push({ fiber, hook });
        }
      }

      return reconcile(childOutput, `${path}/fn`, visitedPaths);
    }

    throw new Error(`Unsupported React element type at ${path}: ${String(type)}`);
  }

  function flushPass() {
    if (rendering) return null;
    rendering = true;
    let tree = null;
    const prevDispatcher = REACT_INTERNALS.H;
    REACT_INTERNALS.H = dispatcher;
    try {
      let guard = 0;
      do {
        dirty = false;
        pendingLayoutEffects.length = 0;
        pendingPassiveEffects.length = 0;
        pendingSubscriptions.length = 0;
        const visitedPaths = new Set();
        tree = reconcile(rootElement, "root", visitedPaths);

        for (const existingPath of [...fibers.keys()]) {
          if (!visitedPaths.has(existingPath)) {
            cleanupFiber(existingPath);
          }
        }

        const subsToRun = pendingSubscriptions.splice(0);
        for (const { fiber, hook } of subsToRun) {
          if (fiber.unmounted) continue;
          if (typeof hook.cleanup === "function") {
            hook.cleanup();
          }
          const unsub = hook.subscribe(() => {
            if (!fiber.unmounted) scheduleUpdate();
          });
          hook.cleanup = typeof unsub === "function" ? unsub : undefined;
        }

        const runEffectQueue = (queue, phase) => {
          for (const { fiber, effects } of queue) {
            if (fiber.unmounted) continue;
            for (const [idx, { create, deps }] of effects) {
              const prevHook = fiber.hooks[idx];
              prevHook?.cleanup?.();
              const cleanup = create();
              fiber.hooks[idx] = {
                kind: "effect",
                phase,
                deps,
                committed: true,
                create,
                cleanup: typeof cleanup === "function" ? cleanup : undefined,
              };
            }
          }
        };

        const newlyMountedFibers = [];
        for (const path of visitedPaths) {
          const fiber = fibers.get(path);
          if (fiber && !fiber.unmounted && !fiber.mounted) {
            newlyMountedFibers.push(fiber);
          }
        }

        runEffectQueue(pendingLayoutEffects.splice(0), "layout");
        runEffectQueue(pendingPassiveEffects.splice(0), "passive");

        for (const fiber of newlyMountedFibers) {
          fiber.mounted = true;
        }

        if (strictMode && newlyMountedFibers.length > 0) {
          for (const phase of ["layout", "passive"]) {
            for (const fiber of newlyMountedFibers) {
              if (fiber.unmounted) continue;
              for (const hook of fiber.hooks) {
                if (hook && hook.kind === "effect" && hook.committed && hook.phase === phase) {
                  if (typeof hook.cleanup === "function") {
                    hook.cleanup();
                    hook.cleanup = undefined;
                  }
                }
              }
            }
          }
          for (const phase of ["layout", "passive"]) {
            for (const fiber of newlyMountedFibers) {
              if (fiber.unmounted) continue;
              for (const hook of fiber.hooks) {
                if (
                  hook &&
                  hook.kind === "effect" &&
                  hook.committed &&
                  hook.phase === phase &&
                  typeof hook.create === "function"
                ) {
                  const cleanup = hook.create();
                  hook.cleanup = typeof cleanup === "function" ? cleanup : undefined;
                }
              }
            }
          }
        }

        guard += 1;
        if (guard > 20) {
          throw new Error("Real React 19 smoke renderer exceeded max update passes (infinite loop).");
        }
      } while (dirty);
    } finally {
      REACT_INTERNALS.H = prevDispatcher;
      rendering = false;
    }
    return tree;
  }

  return {
    render(element) {
      rootElement = element;
      return flushPass();
    },
    flush() {
      return flushPass();
    },
    unmount() {
      rootElement = null;
      for (const path of [...fibers.keys()].reverse()) {
        cleanupFiber(path);
      }
    },
    hookViolations,
  };
}

function createRpcSubscribeMock(subscribeListeners) {
  return (name, _input, handlers) => {
    subscribeListeners.set(name, handlers);
    const unsubscribe = () => {
      subscribeListeners.delete(name);
    };
    unsubscribe.ready = Promise.resolve();
    return unsubscribe;
  };
}

function makeValidBoardSnapshot(workspaceId) {
  return {
    workspaceId,
    generatedAt: "2026-12-28T10:00:00.000Z",
    sortMode: "attention",
    rootCandidates: [],
    selectedRootAgentId: null,
    matters: [],
  };
}

function createAnimatedStub() {
  class AnimatedValue {
    constructor(value) {
      this._value = value;
    }
    setValue(next) {
      this._value = next;
    }
    interpolate() {
      return this;
    }
  }
  const noopAnim = () => ({ start() {}, stop() {}, reset() {} });
  return {
    Animated: {
      View: "Animated.View",
      Text: "Animated.Text",
      Value: AnimatedValue,
      timing: noopAnim,
      spring: noopAnim,
      delay: noopAnim,
      loop: noopAnim,
      sequence: noopAnim,
      parallel: noopAnim,
    },
    Easing: {
      linear: (x) => x,
      ease: (x) => x,
      quad: (x) => x,
      inOut: () => (x) => x,
      out: () => (x) => x,
    },
  };
}

function makeInboxItem(itemId, kind, workspaceId, extra = {}) {
  return {
    itemId,
    kind,
    workspaceId,
    targetWorkspaceId: extra.targetWorkspaceId ?? workspaceId,
    agentId: extra.agentId ?? `agent-${itemId}`,
    matterId: extra.matterId ?? `matter-${itemId}`,
    matterTitle: extra.matterTitle ?? `Matter ${itemId}`,
    agentTitle: extra.agentTitle ?? `Agent ${itemId}`,
    summary: extra.summary ?? `Summary for ${itemId}`,
    updatedAt: extra.updatedAt ?? "2026-12-28T10:00:00.000Z",
    permissionId: extra.permissionId,
    permissionLabel: extra.permissionLabel,
    recommendation: extra.recommendation,
    resolutionToken: extra.resolutionToken ?? `tok-${itemId}`,
    isPeerWorkerGroup: extra.isPeerWorkerGroup ?? false,
    changedFileCount: extra.changedFileCount ?? 0,
    verificationStatus: extra.verificationStatus,
    testSummary: extra.testSummary,
  };
}

function createCommonClientStubs({
  rn,
  toasts,
  rpcMode = "real",
  workspaces = [],
  agents = [],
  agentById = new Map(),
  paseoOverride = null,
} = {}) {
  const queryProjector = createCollectionQuery();
  const useRpcImpl = rpcMode === "real" ? realRpcContext.useRpc : () => async () => ({ ok: true });
  const useSubscriptionImpl =
    rpcMode === "real" ? realRpcContext.useSubscription : () => ({ status: "live" });
  const paseoInstance = paseoOverride ?? {
    agents: {
      ref: (arg) => ({
        id: arg?.id ?? "agent",
        hostId: arg?.hostId ?? "host-1",
        send: async () => {},
        refresh: async () => ({ agent: null }),
        respondToPermission: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  };

  const clientModule = {
    defineTranslations: (x) => x,
    useRpc: useRpcImpl,
    useSubscription: useSubscriptionImpl,
    useTranslation: () => ({
      locale: "zh-CN",
      t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
    }),
    useWorkspaces: (query = {}) => queryProjector(workspaces, query),
    useWorkspace: (ref, selector) => {
      const id = typeof ref === "string" ? ref : ref?.id;
      const found = workspaces.find((w) => w.id === id) ?? null;
      return found !== null && selector ? selector(found) : found;
    },
    useAgents: (query = {}) => queryProjector(agents, query),
    useAgent: (ref, selector) => {
      const id = typeof ref === "string" ? ref : ref?.id;
      const found = (id && agentById.get(id)) || null;
      return found !== null && selector ? selector(found) : found;
    },
    usePaseo: () => paseoInstance,
    useWorkspaceLayout: (_wsId, selector) =>
      selector({
        panes: [],
        focusedPaneId: null,
        explorer: { visible: false, activeTabId: null, tabs: [] },
      }),
    useSettings: () => ({ status: "ready", values: { ...defaultPreferences } }),
  };

  const uiModule = {
    Icon: "Icon",
    ScrollView: "ScrollView",
    TextInput: "TextInput",
    Modal: Object.assign("Modal", { Content: "ModalContent" }),
    useToast: () => ({
      show: (message, options) => toasts.push({ level: options?.variant ?? "info", message }),
      error: (message) => toasts.push({ level: "error", message }),
    }),
  };

  return {
    react: React,
    "react/jsx-runtime": ReactJsxRuntime,
    "react-native": {
      PixelRatio: { getFontScale: () => 1, get: () => 2 },
      ...createAnimatedStub(),
      ...rn,
    },
    zod: { z },
    "@getpaseo/plugin": sdk,
    "@getpaseo/plugin/client": clientModule,
    "@getpaseo/plugin/client/ui": uiModule,
  };
}

test("Real React 19 Smoke ① & ②: GlobalInboxPanel 为真实 React.memo 对象，MatterBoardPanel 切 inbox 真实渲染行卡片且 GlobalInboxRow 外层为 View 与 actionsRow 平级无命中区重叠", async () => {
  assert.equal(React.version.startsWith("19."), true, `expected React 19, got ${React.version}`);

  for (const strictMode of [false, true]) {
    const rn = createReactNativeStub({ os: "ios" });
    const toasts = [];
    const openedAgents = [];
    const rpcInvocations = [];
    const subscribeListeners = new Map();

    const ws1 = {
      ref: { kind: "workspace", hostId: "host-1", id: "ws-alpha", key: JSON.stringify(["host-1", "ws-alpha"]) },
      id: "ws-alpha",
      hostId: "host-1",
      name: "alpha-repo",
      title: "Alpha Repo",
      labels: [],
      indicator: "done",
      status: "done",
    };

    const stubs = createCommonClientStubs({ rn, toasts, rpcMode: "real", workspaces: [ws1] });

    let capturedInboxStyles = null;
    const rnWithStyleCapture = {
      ...rn,
      StyleSheet: {
        ...rn.StyleSheet,
        create: (styles) => {
          if (styles && styles.actionsRow && styles.rowBody) {
            capturedInboxStyles = styles;
          }
          return styles;
        },
      },
    };
    stubs["react-native"] = rnWithStyleCapture;

    const boardPanelMod = transpileAndLoadModule(
      "client/matter/board-panel.tsx",
      {
        ...stubs,
        "../../shared/matter-contracts": matterContracts,
      },
      { useCache: false },
    );
    const inboxPanelMod = transpileAndLoadModule(
      "client/matter/global-inbox-panel.tsx",
      {
        ...stubs,
        "../../shared/matter-contracts": matterContracts,
      },
      { useCache: false },
    );

    assert.equal(typeof inboxPanelMod.GlobalInboxPanel, "object");
    assert.equal(inboxPanelMod.GlobalInboxPanel.$$typeof, REACT_MEMO_TYPE);

    const sampleSnapshot = {
      updatedAt: "2026-12-28T10:00:00.000Z",
      revision: 1,
      workspaces: [],
      items: [
        makeInboxItem("perm-1", "approval", "ws-alpha", {
          agentId: "agent-perm-1",
          permissionId: "req-1",
          permissionLabel: "Run tests",
          summary: "Needs shell approval",
        }),
        makeInboxItem("rev-1", "review", "ws-alpha", {
          agentId: "agent-rev-1",
          summary: "Ready for acceptance",
          changedFileCount: 2,
          verificationStatus: "passed",
          testSummary: "12/12 passed",
        }),
      ],
    };

    const client = {
      workspaceLayout: () => ({
        open: () => ({ paneId: "p1", tabId: "t1" }),
        focus: () => {},
        explorer: { hide() {}, show() {} },
      }),
      composers: () => [],
    };
    const BoardPanel = boardPanelMod.createMatterBoardPanel(client);

    const rpcInvoke = async (method, input) => {
      rpcInvocations.push({ method, input });
      if (method === matterContracts.boardGetRpc.name) {
        return makeValidBoardSnapshot("ws-alpha");
      }
      if (method === matterContracts.boardGlobalInboxRpc.name) {
        return sampleSnapshot;
      }
      return { ok: true };
    };
    const rpcSubscribe = createRpcSubscribeMock(subscribeListeners);

    const renderer = createRealReact19Renderer({ strictMode });
    const renderBoard = () =>
      renderer.render(
        React.createElement(
          realRpcContext.PluginRpcProvider,
          { invoke: rpcInvoke, subscribe: rpcSubscribe },
          React.createElement(BoardPanel, {
            workspaceId: "ws-alpha",
            host: { id: "host-1", label: "Local" },
            theme: LIGHT_THEME,
            layout: { compact: false, platform: "ios" },
          }),
        ),
      );

    try {
      let tree = renderBoard();
      await Promise.resolve();
      await Promise.resolve();
      const inboxHandlers = subscribeListeners.get(
        matterContracts.boardGlobalInboxSubscribeContract.name,
      );
      assert.equal(
        typeof inboxHandlers?.event,
        "function",
        "GlobalInboxDriver 应在真实 PluginRpcProvider 下建立真实订阅",
      );
      inboxHandlers.event(sampleSnapshot);
      tree = renderer.flush();

      const inboxTab = findByTestId(tree, "matter-board-scope-inbox");
      assert.ok(inboxTab, "应渲染全局待处理切换标签");
      const countBadge = findByTestId(tree, "matter-board-scope-inbox-count");
      assert.ok(countBadge, "应渲染实时待处理计数徽章");

      inboxTab.props.onPress();
      tree = renderer.flush();

      const inboxRoot = findByTestId(tree, "matter-board-global-inbox");
      assert.ok(inboxRoot, "切到 inbox 后必须真实渲染出 GlobalInboxPanel");

      const permBodyPressable = findByTestId(tree, "global-inbox-item-perm-1");
      const revBodyPressable = findByTestId(tree, "global-inbox-item-rev-1");
      assert.ok(permBodyPressable && revBodyPressable, "应真实渲染出 approval 与 review 卡片主体");
      assert.equal(permBodyPressable.type, "Pressable");

      const rowViews = findAll(
        inboxRoot,
        (node) =>
          node?.type === "View" &&
          Array.isArray(node.props?.children) &&
          node.props.children.some((child) => child?.props?.testID === "global-inbox-item-perm-1"),
      );
      assert.equal(rowViews.length, 1, "GlobalInboxRow 外层必须为 View 容器");
      const outerRow = rowViews[0];
      assert.notEqual(outerRow.type, "Pressable", "GlobalInboxRow 外层禁止为 Pressable");

      const directChildren = outerRow.props.children.filter(Boolean);
      assert.equal(directChildren.length, 2, "GlobalInboxRow 直接子元素应为主体 Pressable + 底部平级 actionsRow View");
      assert.equal(directChildren[0].type, "Pressable");
      assert.equal(directChildren[0].props.testID, "global-inbox-item-perm-1");
      assert.equal(directChildren[1].type, "View");

      assert.equal(findByTestId(directChildren[0], "global-inbox-allow-perm-1"), null);
      assert.equal(findByTestId(directChildren[0], "global-inbox-deny-perm-1"), null);

      const allowBtn = findByTestId(directChildren[1], "global-inbox-allow-perm-1");
      const denyBtn = findByTestId(directChildren[1], "global-inbox-deny-perm-1");
      assert.ok(allowBtn && denyBtn, "Allow / Deny 按钮应位于平级 actionsRow 中");
      assert.deepEqual(allowBtn.props.hitSlop, { top: 4, bottom: 4, left: 2, right: 2 });
      assert.deepEqual(denyBtn.props.hitSlop, { top: 4, bottom: 4, left: 2, right: 2 });

      const actionsRowStyle = flattenStyle(directChildren[1].props.style);
      assert.equal(actionsRowStyle.gap, 8, "actionsRow.gap 必须为 8 以消除相邻按钮 hitSlop 重叠");
      assert.ok(
        actionsRowStyle.gap > allowBtn.props.hitSlop.right + denyBtn.props.hitSlop.left,
        "相邻按钮水平 hitSlop 之和必须严格小于 actionsRow.gap",
      );
      if (capturedInboxStyles?.actionsRow) {
        assert.equal(capturedInboxStyles.actionsRow.gap, 8);
      }

      assert.deepEqual(renderer.hookViolations, [], `strictMode=${strictMode} 下不得有任何 React 19 Hook 违规`);
      assert.equal(openedAgents.length, 0);
    } finally {
      renderer.unmount();
    }
  }
});

test("Real React 19 Smoke 自检: 真实 dispatcher 精确拦截条件 Hook 与动态 Provider 切换下 try/catch 包裹 useRpc 的违规", () => {
  const renderer = createRealReact19Renderer({ strictMode: false });
  const ToggleCtx = React.createContext(false);
  let shouldThrow = true;
  function SimulatedBrokenTryComponent() {
    try {
      React.useContext(ToggleCtx);
      if (shouldThrow) throw new Error("no provider");
      React.useCallback(() => {}, []);
    } catch {
    }
    React.useState(0);
    return null;
  }
  renderer.render(React.createElement(SimulatedBrokenTryComponent));
  shouldThrow = false;
  assert.throws(
    () => renderer.render(React.createElement(SimulatedBrokenTryComponent)),
    /Rendered more hooks/i,
  );
  assert.ok(
    renderer.hookViolations.some((err) => /change in the order of Hooks/i.test(err.message)),
    "try 块内错序调用 Hook 必须被真实 dispatcher 记录为 change in the order of Hooks",
  );
  renderer.unmount();
});

test("Real React 19 Smoke ③: GlobalInboxSubscriptionRunner、GlobalInboxPanel、SubagentResultCard（无 navigation）与 subagent-tree 在真实 PluginRpcProvider 存在/缺失/动态切换与 StrictMode 下 0 崩溃 0 Hook 违规", async () => {
  for (const strictMode of [false, true]) {
    const rn = createReactNativeStub({ os: "android" });
    const toasts = [];
    const rootAgent = {
      ref: { kind: "agent", hostId: "host-real", id: "root-l0", key: JSON.stringify(["host-real", "root-l0"]) },
      id: "root-l0",
      hostId: "host-real",
      workspaceId: "ws-parent",
      title: "Root L0",
      labels: {},
      metadata: {},
      status: "idle",
      background: false,
      createdAt: "2026-12-28T09:00:00.000Z",
    };
    const childAgent = {
      ref: { kind: "agent", hostId: "host-real", id: "child-real-1", key: JSON.stringify(["host-real", "child-real-1"]) },
      id: "child-real-1",
      hostId: "host-real",
      workspaceId: "ws-child",
      parentAgentId: "root-l0",
      title: "Real React Worker",
      labels: { "matter.id": "m-real-1", "matter.role": "worker" },
      metadata: {},
      status: "running",
      attentionReason: "permission",
      background: false,
      createdAt: "2026-12-28T09:30:00.000Z",
      pendingPermissions: [{ id: "req-real-1", title: "Run tests" }],
    };
    const agentById = new Map([
      ["root-l0", rootAgent],
      ["child-real-1", childAgent],
    ]);
    const stubs = createCommonClientStubs({
      rn,
      toasts,
      rpcMode: "real",
      agents: [rootAgent, childAgent],
      agentById,
    });

    const inboxStoreMod = transpileAndLoadModule(
      "client/matter/global-inbox-store.tsx",
      { ...stubs, "../../shared/matter-contracts": matterContracts },
      { useCache: false },
    );
    const inboxPanelMod = transpileAndLoadModule(
      "client/matter/global-inbox-panel.tsx",
      { ...stubs, "../../shared/matter-contracts": matterContracts },
      { useCache: false },
    );
    const completionCardMod = transpileAndLoadModule(
      "client/matter/completion-card.tsx",
      { ...stubs, "../../shared/matter-contracts": matterContracts },
      { useCache: false },
    );
    const subagentTreeMod = transpileAndLoadModule(
      "client/matter/subagent-tree.tsx",
      {
        ...stubs,
        "../../shared/matter-contracts": matterContracts,
        "./board-store": {
          useSharedWorkspaceBoard: () => ({
            snapshot: makeValidBoardSnapshot("ws-parent"),
            connectionStatus: "live",
            status: "ready",
            error: null,
            retry: () => {},
            driver: null,
          }),
        },
      },
      { useCache: false },
    );

    const invokedMethods = [];
    const activeSubscriptions = new Map();
    const rpcInvoke = async (method, input) => {
      invokedMethods.push({ method, input });
      if (method === matterContracts.boardGlobalInboxRpc.name) {
        return {
          updatedAt: "2026-12-28T10:00:00.000Z",
          revision: 1,
          workspaces: [],
          items: [],
        };
      }
      if (method === matterContracts.boardGetRpc.name) {
        return makeValidBoardSnapshot(input?.workspaceId ?? "ws-parent");
      }
      if (method === matterContracts.boardAcceptDeliverableRpc.name) {
        return makeValidBoardSnapshot(input?.workspaceId ?? "ws-parent");
      }
      return { ok: true };
    };
    const rpcSubscribe = createRpcSubscribeMock(activeSubscriptions);

    const openedPanels = [];
    const client = {
      workspaceLayout: (wsId) => ({
        open: (target, options) => {
          openedPanels.push({ wsId, target, options });
          return { paneId: "main", tabId: `tab-${target.panelId}` };
        },
        focus: () => {},
        explorer: { hide() {}, show() {} },
      }),
    };

    const SubagentResultCard = completionCardMod.createSubagentResultCard(client);
    const SubagentTreeFooter = subagentTreeMod.createMatterSubagentTreeFooter(client);

    const crossWorkspaceItem = {
      type: "plugin",
      kind: "subagent-result",
      version: 1,
      data: {
        agentId: "child-done-1",
        workspaceId: "ws-child",
        matterId: "m-real-1",
        resultId: "res-real-1",
        title: "Real React Worker",
        provider: "codex",
        model: "gpt-5",
        outcome: "completed",
        headline: "Completed cleanly",
        excerpt: "Completed cleanly",
        finishedAt: "2026-12-28T10:00:00.000Z",
        evidence: {
          changedFiles: ["src/real.ts:12"],
          commands: ["npm test"],
          testSummary: "10/10 passed",
          verificationStatus: "passed",
        },
      },
    };

    const inboxEntries = [
      {
        hostId: "host-real",
        item: makeInboxItem("rev-real", "review", "ws-child", {
          agentId: "child-real-1",
          summary: "Real React review",
        }),
      },
    ];

    const renderHarnessTree = (withProvider) => {
      const content = React.createElement(
        React.Fragment,
        null,
        React.createElement(inboxStoreMod.GlobalInboxDriver, { hostId: "host-real" }),
        React.createElement(inboxPanelMod.GlobalInboxPanel, {
          entries: inboxEntries,
          titleMode: "title",
          theme: LIGHT_THEME,
          compact: false,
          onOpenAgent: () => {},
        }),
        React.createElement(SubagentResultCard, {
          agentId: "root-l0",
          host: { id: "host-real", label: "Local" },
          theme: LIGHT_THEME,
          layout: { compact: false, platform: "android" },
          timestamp: new Date("2026-12-28T10:00:00.000Z"),
          item: crossWorkspaceItem,
        }),
        React.createElement(SubagentTreeFooter, {
          agentId: "root-l0",
          host: { id: "host-real", label: "Local" },
          theme: LIGHT_THEME,
          layout: { compact: false, platform: "android" },
        }),
      );
      return withProvider
        ? React.createElement(
            realRpcContext.PluginRpcProvider,
            { key: "with-rpc", invoke: rpcInvoke, subscribe: rpcSubscribe },
            content,
          )
        : React.createElement(React.Fragment, { key: "without-rpc" }, content);
    };

    const renderer = createRealReact19Renderer({ strictMode });
    try {
      const treeWithoutRpc = renderer.render(renderHarnessTree(false));
      assert.ok(findByTestId(treeWithoutRpc, "global-inbox-item-rev-real"));
      assert.equal(
        findByTestId(treeWithoutRpc, "global-inbox-accept-rev-real"),
        null,
        "无 PluginRpcProvider 时 GlobalInboxPanel 应降级隐藏一键验收按钮",
      );
      assert.equal(
        findByTestId(treeWithoutRpc, "matter-completion-accept"),
        null,
        "无 PluginRpcProvider 时 SubagentResultCard 应降级隐藏验收按钮",
      );
      assert.ok(
        findByTestId(treeWithoutRpc, "matter-completion-evidence-diff-child-done-1"),
        "无 PluginRpcProvider 时 SubagentResultCard 仍正常渲染证据条",
      );
      assert.ok(
        findByTestId(treeWithoutRpc, "paseo-matter-subagent-tree"),
        "无 PluginRpcProvider 时 SubagentTreeFooter 仍正常渲染 Panel 且 ErrorBoundary 静默兜底",
      );

      const treeWithRpc = renderer.render(renderHarnessTree(true));
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(
        activeSubscriptions.has(matterContracts.boardGlobalInboxSubscribeContract.name),
        true,
        "切入真实 PluginRpcProvider 后 GlobalInboxSubscriptionRunner 应建立订阅",
      );
      assert.ok(
        findByTestId(treeWithRpc, "global-inbox-accept-rev-real"),
        "有 PluginRpcProvider 时 GlobalInboxPanel 应显示一键验收按钮",
      );
      assert.ok(
        findByTestId(treeWithRpc, "matter-completion-accept"),
        "有 PluginRpcProvider 时 SubagentResultCard 应显示确认验收按钮",
      );
      assert.ok(
        findByTestId(treeWithRpc, "paseo-matter-subagent-tree"),
        "有 PluginRpcProvider 时 SubagentTreeFooter 正常渲染 Panel",
      );

      // 在真实 PluginRpcProvider 下点击 SubagentResultCard 确认验收，验证真实 callPluginRpc 链路跑通
      const prevAcceptCount = invokedMethods.filter(
        (call) => call.method === matterContracts.boardAcceptDeliverableRpc.name,
      ).length;
      findByTestId(treeWithRpc, "matter-completion-accept").props.onPress();
      await Promise.resolve();
      await Promise.resolve();
      const nextAcceptCount = invokedMethods.filter(
        (call) => call.method === matterContracts.boardAcceptDeliverableRpc.name,
      ).length;
      assert.equal(
        nextAcceptCount,
        prevAcceptCount + 1,
        "真实 PluginRpcProvider 下点击 SubagentResultCard 确认验收应触发真实 boardAcceptDeliverableRpc",
      );

      const diffBtn = findByTestId(treeWithRpc, "matter-completion-evidence-diff-child-done-1");
      diffBtn.props.onPress();
      assert.deepEqual(openedPanels.at(-1), {
        wsId: "ws-child",
        target: { panelId: "paseo/diff" },
        options: { placement: { type: "focused" } },
      });
      assert.equal(toasts.at(-1)?.message, "openedInTargetWorkspace");

      const treeWithoutRpcAgain = renderer.render(renderHarnessTree(false));
      assert.equal(
        activeSubscriptions.size,
        0,
        "卸载 PluginRpcProvider 后订阅必须完整清理",
      );
      assert.ok(findByTestId(treeWithoutRpcAgain, "global-inbox-item-rev-real"));

      assert.deepEqual(
        renderer.hookViolations,
        [],
        `strictMode=${strictMode} 下真实 React 19 Hook 校验必须 0 违规`,
      );
    } finally {
      renderer.unmount();
      inboxStoreMod.resetGlobalInboxStoreForTests();
      inboxPanelMod.resetGlobalInboxPanelLocksForTests();
    }
  }
});

test("Real React 19 Smoke ④: StrictMode 首次挂载真实执行 layout/passive setup -> cleanup -> re-setup，且 MatterBoardPanel / MatterSubagentTreeFooter / GlobalInboxPanel 点击 Allow / Accept 真实调用 RPC 不静默降级", async () => {
  // 1. 自检：确认 strictMode 渲染器对 useLayoutEffect 与 useEffect 真实执行 setup -> cleanup -> re-setup
  {
    const lifecycleEvents = [];
    function StrictProbe() {
      React.useLayoutEffect(() => {
        lifecycleEvents.push("layout:setup");
        return () => lifecycleEvents.push("layout:cleanup");
      }, []);
      React.useEffect(() => {
        lifecycleEvents.push("passive:setup");
        return () => lifecycleEvents.push("passive:cleanup");
      }, []);
      return null;
    }
    const probeRenderer = createRealReact19Renderer({ strictMode: true });
    try {
      probeRenderer.render(React.createElement(StrictProbe));
      assert.deepEqual(lifecycleEvents, [
        "layout:setup",
        "passive:setup",
        "layout:cleanup",
        "passive:cleanup",
        "layout:setup",
        "passive:setup",
      ]);
    } finally {
      probeRenderer.unmount();
    }
  }

  // 2. 在 strictMode=true 下端到端实测三大入口点击 Allow / Accept 真实命中 boardRespondPermissionRpc / inbox RPC
  const rn = createReactNativeStub({ os: "ios" });
  const toasts = [];
  const rpcInvocations = [];
  const directFallbackCalls = [];
  const activeSubscriptions = new Map();

  const boardChildAgent = {
    ref: {
      kind: "agent",
      hostId: "host-strict",
      id: "board-child-1",
      key: JSON.stringify(["host-strict", "board-child-1"]),
    },
    id: "board-child-1",
    hostId: "host-strict",
    workspaceId: "ws-strict",
    title: "Board Worker",
    labels: {},
    metadata: {},
    status: "running",
    attentionReason: "permission",
    background: false,
    createdAt: "2026-12-28T09:10:00.000Z",
    lastActivityAt: "2026-12-28T10:00:00.000Z",
    pendingPermissions: [
      {
        id: "req-board-strict-1",
        kind: "tool",
        name: "shell",
        title: "Run tests",
        description: "Execute vitest",
        input: { command: "npm test" },
      },
    ],
  };
  const rootAgent = {
    ref: {
      kind: "agent",
      hostId: "host-strict",
      id: "root-strict-l0",
      key: JSON.stringify(["host-strict", "root-strict-l0"]),
    },
    id: "root-strict-l0",
    hostId: "host-strict",
    workspaceId: "ws-strict",
    title: "Strict Root",
    labels: {},
    metadata: {},
    status: "idle",
    background: false,
    createdAt: "2026-12-28T09:00:00.000Z",
  };
  const treeChildAgent = {
    ref: {
      kind: "agent",
      hostId: "host-strict",
      id: "tree-child-1",
      key: JSON.stringify(["host-strict", "tree-child-1"]),
    },
    id: "tree-child-1",
    hostId: "host-strict",
    workspaceId: "ws-strict",
    parentAgentId: "root-strict-l0",
    title: "Tree Worker",
    labels: { "matter.id": "m-strict-tree", "matter.role": "worker" },
    metadata: {},
    status: "running",
    attentionReason: "permission",
    background: false,
    createdAt: "2026-12-28T09:20:00.000Z",
    lastActivityAt: "2026-12-28T10:00:00.000Z",
    pendingPermissions: [
      {
        id: "req-tree-strict-1",
        kind: "tool",
        name: "shell",
        title: "Run build",
        description: "Compile bundle",
        input: { command: "npm run build" },
      },
    ],
  };

  const agentById = new Map([
    [boardChildAgent.id, boardChildAgent],
    [rootAgent.id, rootAgent],
    [treeChildAgent.id, treeChildAgent],
  ]);

  const boardSnapshotWithApproval = {
    workspaceId: "ws-strict",
    updatedAt: "2026-12-28T10:00:00.000Z",
    viewMode: "board",
    rootCandidates: [],
    selectedRootAgentId: null,
    effectiveRootAgentId: null,
    effectiveRootTitle: null,
    hideDone: false,
    summary: {
      totalCount: 1,
      visibleCount: 1,
      waitingUserCount: 1,
      approvalCount: 1,
      decisionCount: 0,
      errorCount: 0,
      workingCount: 0,
      reviewCount: 0,
      doneCount: 0,
      archivedCount: 0,
      hiddenDoneCount: 0,
      attentionCount: 1,
    },
    matters: [
      {
        matterId: "m-board-strict",
        agentId: "lead-strict-1",
        workspaceId: "ws-strict",
        title: "Strict Board Approval Matter",
        summary: "Waiting for permission",
        status: "waiting_user",
        agentStatus: "idle",
        needsUser: true,
        archived: false,
        lastActivityAt: "2026-12-28T10:00:00.000Z",
        createdAt: "2026-12-28T09:00:00.000Z",
        updatedAt: "2026-12-28T10:00:00.000Z",
        provider: "codex",
        model: "gpt-5",
        modeId: null,
        subagents: [
          {
            agentId: boardChildAgent.id,
            workspaceId: "ws-strict",
            parentAgentId: "lead-strict-1",
            depth: 1,
            title: "Board Worker",
            status: "running",
            pendingPermissionCount: 1,
            lastError: null,
            lastActivityAt: "2026-12-28T10:00:00.000Z",
            archived: false,
            provider: "codex",
            model: "gpt-5",
            modeId: null,
          },
        ],
        attentions: [
          {
            agentId: boardChildAgent.id,
            agentTitle: "Board Worker",
            source: "subagent_permission",
            permissionId: "req-board-strict-1",
            detail: "Execute vitest",
            summary: "Board Worker · Run tests",
            summaryMessage: {
              key: "subagentPermissionSummary",
              values: { title: "Board Worker", label: "Run tests" },
            },
          },
        ],
      },
    ],
  };

  const handleById = new Map();
  const getAgentHandle = (targetId) => {
    if (!handleById.has(targetId)) {
      handleById.set(targetId, {
        id: targetId,
        hostId: "host-strict",
        send: async () => {},
        refresh: async () => ({ agent: agentById.get(targetId) ?? null }),
        respondToPermission: async (payload) => {
          directFallbackCalls.push({ targetId, payload });
        },
        timeline: {
          refetch: async () => ({
            entries: [],
            agent: agentById.get(targetId) ?? null,
          }),
        },
      });
    }
    return handleById.get(targetId);
  };

  const stubs = createCommonClientStubs({
    rn,
    toasts,
    rpcMode: "real",
    agents: [rootAgent, treeChildAgent],
    agentById,
    paseoOverride: {
      agents: {
        ref: (arg) => getAgentHandle(typeof arg === "string" ? arg : arg?.id),
      },
    },
  });

  const sharedBoardStoreStub = {
    useSharedWorkspaceBoard: () => ({
      snapshot: boardSnapshotWithApproval,
      connectionStatus: "live",
      status: "ready",
      error: null,
      retry: () => {},
      driver: null,
    }),
  };

  const boardPanelMod = transpileAndLoadModule(
    "client/matter/board-panel.tsx",
    {
      ...stubs,
      "../../shared/matter-contracts": matterContracts,
      "./board-store": sharedBoardStoreStub,
    },
    { useCache: false },
  );
  const subagentTreeMod = transpileAndLoadModule(
    "client/matter/subagent-tree.tsx",
    {
      ...stubs,
      "../../shared/matter-contracts": matterContracts,
      "./board-store": sharedBoardStoreStub,
    },
    { useCache: false },
  );
  const inboxPanelMod = transpileAndLoadModule(
    "client/matter/global-inbox-panel.tsx",
    {
      ...stubs,
      "../../shared/matter-contracts": matterContracts,
    },
    { useCache: false },
  );

  const client = {
    workspaceLayout: () => ({
      open: () => ({ paneId: "p1", tabId: "t1" }),
      focus: () => {},
      explorer: { hide() {}, show() {} },
    }),
    composers: () => [],
  };
  const BoardPanel = boardPanelMod.createMatterBoardPanel(client);
  const SubagentTreeFooter = subagentTreeMod.createMatterSubagentTreeFooter(client);

  const rpcInvoke = async (method, input) => {
    rpcInvocations.push({ method, input });
    if (method === matterContracts.boardRespondPermissionRpc.name) {
      return { ok: true, issue: null, error: null };
    }
    if (method === matterContracts.boardAcceptDeliverableRpc.name) {
      return makeValidBoardSnapshot(input?.workspaceId ?? "ws-strict");
    }
    if (method === matterContracts.boardGetRpc.name) {
      return boardSnapshotWithApproval;
    }
    if (method === matterContracts.boardGlobalInboxRpc.name) {
      return {
        updatedAt: "2026-12-28T10:00:00.000Z",
        revision: 1,
        workspaces: [],
        items: [],
      };
    }
    return { ok: true };
  };
  const rpcSubscribe = createRpcSubscribeMock(activeSubscriptions);

  const inboxEntries = [
    {
      hostId: "host-strict",
      item: makeInboxItem("perm-strict-1", "approval", "ws-strict", {
        agentId: "inbox-agent-perm-1",
        permissionId: "req-inbox-strict-1",
        permissionLabel: "Run lint",
      }),
    },
    {
      hostId: "host-strict",
      item: makeInboxItem("rev-strict-1", "review", "ws-strict", {
        agentId: "inbox-agent-rev-1",
        matterId: "m-inbox-rev-1",
      }),
    },
  ];

  const renderer = createRealReact19Renderer({ strictMode: true });
  try {
    let tree = renderer.render(
      React.createElement(
        realRpcContext.PluginRpcProvider,
        { invoke: rpcInvoke, subscribe: rpcSubscribe },
        React.createElement(
          React.Fragment,
          null,
          React.createElement(BoardPanel, {
            workspaceId: "ws-strict",
            host: { id: "host-strict", label: "Local" },
            theme: LIGHT_THEME,
            layout: { compact: false, platform: "ios" },
          }),
          React.createElement(SubagentTreeFooter, {
            agentId: rootAgent.id,
            host: { id: "host-strict", label: "Local" },
            theme: LIGHT_THEME,
            layout: { compact: false, platform: "ios" },
          }),
          React.createElement(inboxPanelMod.GlobalInboxPanel, {
            entries: inboxEntries,
            titleMode: "title",
            theme: LIGHT_THEME,
            compact: false,
            onOpenAgent: () => {},
          }),
        ),
      ),
    );
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    };
    await flushMicrotasks();
    tree = renderer.flush();

    // (a) MatterBoardPanel Allow -> 必须真实命中 boardRespondPermissionRpc，不得静默降级
    const boardAllowBtn = findByTestId(tree, `matter-board-approval-allow-${boardChildAgent.id}`);
    assert.ok(boardAllowBtn, "StrictMode 下 MatterBoardPanel 应渲染审批允许按钮");
    boardAllowBtn.props.onPress();
    await flushMicrotasks();

    // (b) MatterSubagentTreeFooter Allow -> 必须真实命中 boardRespondPermissionRpc，不得静默降级
    const treeAllowBtn = findByTestId(tree, `matter-subagent-tree-allow-${treeChildAgent.id}`);
    assert.ok(treeAllowBtn, "StrictMode 下 MatterSubagentTreeFooter 应渲染审批允许按钮");
    treeAllowBtn.props.onPress();
    await flushMicrotasks();

    // (c) GlobalInboxPanel Allow & Accept -> 必须真实命中 boardRespondPermissionRpc 与 boardAcceptDeliverableRpc
    const inboxAllowBtn = findByTestId(tree, "global-inbox-allow-perm-strict-1");
    const inboxAcceptBtn = findByTestId(tree, "global-inbox-accept-rev-strict-1");
    assert.ok(inboxAllowBtn && inboxAcceptBtn, "StrictMode 下 GlobalInboxPanel 应渲染 Allow 与 Accept 按钮");
    inboxAllowBtn.props.onPress({ stopPropagation() {} });
    inboxAcceptBtn.props.onPress({ stopPropagation() {} });
    await flushMicrotasks();

    const permissionRpcCalls = rpcInvocations.filter(
      (call) => call.method === matterContracts.boardRespondPermissionRpc.name,
    );
    assert.deepEqual(
      permissionRpcCalls.map((call) => ({
        agentId: call.input.agentId,
        requestId: call.input.requestId,
        behavior: call.input.behavior,
      })),
      [
        { agentId: boardChildAgent.id, requestId: "req-board-strict-1", behavior: "allow" },
        { agentId: treeChildAgent.id, requestId: "req-tree-strict-1", behavior: "allow" },
        { agentId: "inbox-agent-perm-1", requestId: "req-inbox-strict-1", behavior: "allow" },
      ],
      "StrictMode 下三大入口点击 Allow 均必须真实命中 boardRespondPermissionRpc",
    );
    assert.deepEqual(
      directFallbackCalls,
      [],
      "StrictMode 下 board-panel 与 subagent-tree 不得因 ref 被清零而静默降级到直接 respondToPermission",
    );

    const acceptRpcCalls = rpcInvocations.filter(
      (call) => call.method === matterContracts.boardAcceptDeliverableRpc.name,
    );
    assert.equal(acceptRpcCalls.length, 1);
    assert.equal(acceptRpcCalls[0].input.agentId, "inbox-agent-rev-1");
    assert.equal(acceptRpcCalls[0].input.decision, "accepted");
    assert.equal(acceptRpcCalls[0].input.completeMatter, true);

    assert.deepEqual(renderer.hookViolations, [], "StrictMode 全链路点击不得产生 React 19 Hook 违规");
  } finally {
    renderer.unmount();
    inboxPanelMod.resetGlobalInboxPanelLocksForTests();
  }
});

test("Real React 19 Smoke ⑤: BatchTreeCard 的 AcceptDeliverableRpcSlot 零 UI 位于 BatchTreeCardBody 外部，StrictMode 双挂载后点击验收仍命中 boardAcceptDeliverableRpc，无 PluginRpcProvider 时 0 崩溃降级", async () => {
  const rn = createReactNativeStub({ os: "ios" });
  const toasts = [];
  const rpcInvocations = [];

  const stubs = createCommonClientStubs({
    rn,
    toasts,
    rpcMode: "real",
    agents: [],
  });
  const completionCardMod = transpileAndLoadModule(
    "client/matter/completion-card.tsx",
    {
      ...stubs,
      "../../shared/matter-contracts": matterContracts,
    },
    { useCache: false },
  );

  const client = {
    workspaceLayout: () => ({
      open: () => ({ paneId: "main", tabId: "tab-1" }),
      focus: () => {},
      explorer: { hide() {}, show() {} },
    }),
    composers: () => [],
  };
  const SubagentResultCard = completionCardMod.createSubagentResultCard(client);

  const cardItem = {
    type: "plugin",
    kind: "subagent-result",
    version: 1,
    data: {
      batchId: "batch-strict-slot",
      agentId: "worker-strict-1",
      workspaceId: "ws-strict-slot",
      matterId: "m-strict-slot",
      resultId: "res-strict-slot",
      title: "Strict Slot Worker",
      provider: "codex",
      model: "gpt-5",
      outcome: "completed",
      headline: "Delivered cleanly",
      excerpt: "Delivered cleanly",
      finishedAt: "2026-12-29T10:00:00.000Z",
      evidence: {
        changedFiles: ["client/matter/completion-card.tsx"],
        commands: ["npm test"],
        testSummary: "all passed",
        verificationStatus: "passed",
      },
    },
  };

  const cardProps = {
    agentId: "root-strict-l0",
    host: { id: "host-strict-slot", label: "Local" },
    theme: LIGHT_THEME,
    layout: { compact: false, platform: "ios" },
    timestamp: new Date("2026-12-29T10:00:00.000Z"),
    item: cardItem,
  };

  const rpcInvoke = async (method, input) => {
    rpcInvocations.push({ method, input });
    if (method === matterContracts.boardAcceptDeliverableRpc.name) {
      return makeValidBoardSnapshot(input?.workspaceId ?? "ws-strict-slot");
    }
    return { ok: true };
  };
  const rpcSubscribe = () => () => {};

  // 1) 结构性验证：在真实 React 下，BatchTreeCard 将 AcceptDeliverableRpcSlot 与 BatchTreeCardBody 作为平级子节点渲染，BatchTreeCardBody 位于 ErrorBoundary 外部
  {
    const inspectRenderer = createRealReact19Renderer({ strictMode: false });
    try {
      const prevDispatcher = REACT_INTERNALS.H;
      const tempHooks = [];
      let cursor = 0;
      REACT_INTERNALS.H = {
        useState: (init) => {
          const idx = cursor++;
          if (!(idx in tempHooks)) tempHooks[idx] = typeof init === "function" ? init() : init;
          return [tempHooks[idx], () => {}];
        },
        useRef: (init) => {
          const idx = cursor++;
          if (!(idx in tempHooks)) tempHooks[idx] = { current: init };
          return tempHooks[idx];
        },
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
        useEffect: () => {},
        useLayoutEffect: () => {},
        useContext: (ctx) => ctx._currentValue,
        useSyncExternalStore: (_sub, snap) => snap(),
        useId: () => ":r-inspect:",
      };
      let batchElement;
      try {
        const outerEl = SubagentResultCard(cardProps);
        assert.equal(typeof outerEl.type, "function");
        cursor = 0;
        tempHooks.length = 0;
        batchElement = outerEl.type(outerEl.props);
      } finally {
        REACT_INTERNALS.H = prevDispatcher;
      }
      assert.equal(batchElement.type, REACT_FRAGMENT_TYPE, "BatchTreeCard 应以 Fragment 平级输出零 UI Slot 与 BatchTreeCardBody");
      const siblings = Array.isArray(batchElement.props.children) ? batchElement.props.children : [];
      assert.equal(siblings.length, 2, "应包含 AcceptDeliverableRpcSlot 与 BatchTreeCardBody 两个平级节点");
      assert.equal(siblings[0].type.name, "AcceptDeliverableRpcSlot");
      assert.equal(siblings[1].type.name, "BatchTreeCardBody");
    } finally {
      inspectRenderer.unmount();
    }
  }

  // 2) StrictMode 双挂载（setup -> cleanup -> re-setup）后点击确认验收仍命中真实 boardAcceptDeliverableRpc
  {
    const strictRenderer = createRealReact19Renderer({ strictMode: true });
    try {
      const tree = strictRenderer.render(
        React.createElement(
          realRpcContext.PluginRpcProvider,
          { invoke: rpcInvoke, subscribe: rpcSubscribe },
          React.createElement(SubagentResultCard, cardProps),
        ),
      );
      const acceptBtn = findByTestId(tree, "matter-completion-accept");
      assert.ok(acceptBtn, "StrictMode 双挂载后 SubagentResultCard 必须渲染确认验收按钮");
      acceptBtn.props.onPress();
      for (let idx = 0; idx < 6; idx += 1) {
        await Promise.resolve();
      }
      const acceptCalls = rpcInvocations.filter(
        (call) => call.method === matterContracts.boardAcceptDeliverableRpc.name,
      );
      assert.equal(acceptCalls.length, 1, "StrictMode 下点击确认验收必须命中真实 boardAcceptDeliverableRpc");
      assert.equal(acceptCalls[0].input.agentId, "worker-strict-1");
      assert.equal(acceptCalls[0].input.decision, "accepted");
      assert.equal(acceptCalls[0].input.completeMatter, true);
      assert.deepEqual(strictRenderer.hookViolations, [], "StrictMode 有 Provider 零 Hook 违规");
    } finally {
      strictRenderer.unmount();
    }
  }

  // 3) StrictMode 无 PluginRpcProvider：AcceptDeliverableRpcSlot 内部 ErrorBoundary 静默兜底，BatchTreeCardBody 零崩溃且保留本地展开状态
  {
    const noRpcRenderer = createRealReact19Renderer({ strictMode: true });
    try {
      let tree = noRpcRenderer.render(React.createElement(SubagentResultCard, cardProps));
      assert.equal(
        findByTestId(tree, "matter-completion-accept"),
        null,
        "无 PluginRpcProvider 时应降级隐藏验收按钮",
      );
      assert.ok(
        findByTestId(tree, "matter-completion-evidence-diff-batch-strict-slot"),
        "无 PluginRpcProvider 时 BatchTreeCardBody 仍正常渲染证据条",
      );
      const filesToggle = findByTestId(tree, "matter-completion-evidence-files-toggle-batch-strict-slot");
      assert.ok(filesToggle, "无 PluginRpcProvider 时仍可交互展开证据文件列表");
      filesToggle.props.onPress();
      tree = noRpcRenderer.flush();
      assert.ok(
        findByTestId(tree, "matter-completion-evidence-files-list-batch-strict-slot"),
        "BatchTreeCardBody 位于 ErrorBoundary 外部，本地展开状态应正常保留",
      );
      assert.deepEqual(noRpcRenderer.hookViolations, [], "StrictMode 无 Provider 零 Hook 违规");
    } finally {
      noRpcRenderer.unmount();
    }
  }
});
