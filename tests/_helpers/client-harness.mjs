import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HELPERS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HELPERS_DIR, "../..");

const transpileCache = new Map();

export function clearTranspileCache() {
  transpileCache.clear();
}

function isRegularFile(filePath) {
  return existsSync(filePath) && statSync(filePath).isFile();
}

function resolveLocalModulePath(fromAbsPath, specifier) {
  const baseDir = dirname(fromAbsPath);
  const rawTarget = resolve(baseDir, specifier);
  const candidates = [
    rawTarget,
    `${rawTarget}.ts`,
    `${rawTarget}.tsx`,
    `${rawTarget}.js`,
    `${rawTarget}.mjs`,
    resolve(rawTarget, "index.ts"),
    resolve(rawTarget, "index.tsx"),
    resolve(rawTarget, "index.js"),
    resolve(rawTarget, "index.mjs"),
  ];
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getTranspiledCode(absPath, useCache) {
  if (useCache && transpileCache.has(absPath)) {
    return transpileCache.get(absPath);
  }
  const source = readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: absPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  if (useCache) {
    transpileCache.set(absPath, outputText);
  }
  return outputText;
}

export function transpileAndLoadModule(repoRelativePath, stubs = {}, options = {}) {
  const {
    useCache = true,
    autoResolveRelative = true,
    fallbackStub,
    globals = {},
  } = options;
  const loadedModules = new Map();
  const globalKeys = Object.keys(globals);
  const globalValues = globalKeys.map((key) => globals[key]);

  function loadAtAbsolutePath(absPath) {
    if (loadedModules.has(absPath)) {
      return loadedModules.get(absPath).exports;
    }
    const currentRelPath = relative(REPO_ROOT, absPath).split("\\").join("/");
    const jsCode = getTranspiledCode(absPath, useCache);
    const mod = { exports: {} };
    loadedModules.set(absPath, mod);

    const customRequire = (specifier) => {
      if (Object.prototype.hasOwnProperty.call(stubs, specifier)) {
        return stubs[specifier];
      }
      if (autoResolveRelative && specifier.startsWith(".")) {
        const targetAbsPath = resolveLocalModulePath(absPath, specifier);
        if (targetAbsPath) {
          return loadAtAbsolutePath(targetAbsPath);
        }
      }
      if (fallbackStub !== undefined) {
        return fallbackStub;
      }
      throw new Error(`Unexpected require(${JSON.stringify(specifier)}) in ${currentRelPath}`);
    };

    const runner = new Function("require", "module", "exports", ...globalKeys, jsCode);
    runner(customRequire, mod, mod.exports, ...globalValues);
    return mod.exports;
  }

  const entryAbsPath = resolve(REPO_ROOT, repoRelativePath);
  return loadAtAbsolutePath(entryAbsPath);
}

export function flattenStyle(style) {
  if (!style) return {};
  if (Array.isArray(style)) {
    const merged = {};
    for (const entry of style) {
      Object.assign(merged, flattenStyle(entry));
    }
    return merged;
  }
  return typeof style === "object" ? { ...style } : {};
}

export function findAll(node, predicate, results = []) {
  if (node == null || typeof node !== "object") return results;
  if (Array.isArray(node)) {
    for (const child of node) {
      findAll(child, predicate, results);
    }
    return results;
  }
  if (predicate(node)) {
    results.push(node);
  }
  const children = node.props?.children;
  if (children !== undefined) {
    findAll(children, predicate, results);
  }
  return results;
}

export function findByTestId(node, testId) {
  return findAll(node, (item) => item?.props?.testID === testId)[0] ?? null;
}

export function collectText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (typeof node === "object" && node.props?.children !== undefined) {
    return collectText(node.props.children);
  }
  return "";
}

function depsChanged(prevDeps, nextDeps) {
  if (!prevDeps || !nextDeps) return true;
  if (prevDeps.length !== nextDeps.length) return true;
  for (let index = 0; index < nextDeps.length; index += 1) {
    if (!Object.is(prevDeps[index], nextDeps[index])) return true;
  }
  return false;
}

export function createMiniReactHarness() {
  const instances = new Map();
  const unmountedStateUpdates = [];
  let activeInstance = null;

  const Fragment = Symbol("Fragment");
  const REACT_MEMO_TYPE = Symbol.for("react.memo");
  const REACT_FORWARD_REF_TYPE = Symbol.for("react.forward_ref");
  const jsx = (type, props, key) => ({
    type,
    props: props ?? {},
    ...(key !== undefined ? { key } : {}),
  });
  const jsxs = jsx;

  const react = {
    Fragment,
    memo(component, compare = null) {
      return {
        $$typeof: REACT_MEMO_TYPE,
        type: component,
        compare,
      };
    },
    forwardRef(renderFn) {
      return {
        $$typeof: REACT_FORWARD_REF_TYPE,
        render: renderFn,
      };
    },
    useState(initial) {
      const { inst, idx } = claimHookSlot("useState");
      if (inst.hooks.length <= idx) {
        inst.hooks.push(typeof initial === "function" ? initial() : initial);
      }
      const setState = (next) => {
        if (inst.unmounted) {
          unmountedStateUpdates.push({ key: inst.key, hookIndex: idx, value: next });
          return;
        }
        const prev = inst.hooks[idx];
        inst.hooks[idx] = typeof next === "function" ? next(prev) : next;
      };
      return [inst.hooks[idx], setState];
    },
    useRef(initial) {
      const { inst, idx } = claimHookSlot("useRef");
      if (inst.hooks.length <= idx) {
        inst.hooks.push({ current: initial });
      }
      return inst.hooks[idx];
    },
    useEffect(fn, deps) {
      const { inst, idx } = claimHookSlot("useEffect");
      const prev = inst.hooks[idx];
      const changed = !prev || depsChanged(prev.deps, deps);
      if (!prev) {
        inst.hooks[idx] = { kind: "effect", deps, cleanup: undefined };
      }
      if (changed) {
        inst.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = fn();
          inst.hooks[idx] = {
            kind: "effect",
            deps,
            cleanup: typeof cleanup === "function" ? cleanup : undefined,
          };
        });
      }
    },
    useLayoutEffect(fn, deps) {
      const { inst, idx } = claimHookSlot("useLayoutEffect");
      const prev = inst.hooks[idx];
      const changed = !prev || depsChanged(prev.deps, deps);
      if (!prev) {
        inst.hooks[idx] = { kind: "effect", deps, cleanup: undefined };
      }
      if (changed) {
        inst.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = fn();
          inst.hooks[idx] = {
            kind: "effect",
            deps,
            cleanup: typeof cleanup === "function" ? cleanup : undefined,
          };
        });
      }
    },
    useMemo(fn, deps) {
      const { inst, idx } = claimHookSlot("useMemo");
      const prev = inst.hooks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = fn();
        inst.hooks[idx] = { kind: "memo", deps, value };
        return value;
      }
      return prev.value;
    },
    useCallback(fn, deps) {
      const { inst, idx } = claimHookSlot("useCallback");
      const prev = inst.hooks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.hooks[idx] = { kind: "callback", deps, value: fn };
        return fn;
      }
      return prev.value;
    },
  };

  function claimHookSlot(kind) {
    const inst = activeInstance;
    if (!inst) {
      throw new Error(
        "Invalid hook call. Hooks can only be called inside of the body of a function component.",
      );
    }
    const idx = inst.cursor++;
    if (inst.hookKinds !== null) {
      if (idx >= inst.hookKinds.length) {
        throw new Error("Rendered more hooks than during the previous render.");
      }
      const expectedKind = inst.hookKinds[idx];
      if (expectedKind !== kind) {
        throw new Error(
          `React has detected a change in the order of Hooks called by ${inst.componentName}: expected ${expectedKind} at index ${idx}, got ${kind}.`,
        );
      }
    } else {
      inst.initialHookKinds.push(kind);
    }
    return { inst, idx };
  }

  function render(Component, props = {}, key = "root") {
    const resolvedComponent =
      typeof Component === "function"
        ? Component
        : Component && typeof Component === "object" && Component.$$typeof === REACT_MEMO_TYPE && typeof Component.type === "function"
          ? Component.type
          : Component && typeof Component === "object" && Component.$$typeof === REACT_FORWARD_REF_TYPE && typeof Component.render === "function"
            ? (nextProps) => Component.render(nextProps, null)
            : Component;
    const componentName = resolvedComponent?.displayName || resolvedComponent?.name || "Anonymous";
    let inst = instances.get(key);
    if (inst && inst.component !== resolvedComponent) {
      unmount(key);
      inst = undefined;
    }
    if (!inst) {
      inst = {
        key,
        component: resolvedComponent,
        componentName,
        hooks: [],
        hookKinds: null,
        initialHookKinds: [],
        cursor: 0,
        pendingEffects: [],
        unmounted: false,
      };
      instances.set(key, inst);
    }
    inst.cursor = 0;
    inst.pendingEffects = [];
    if (inst.hookKinds === null) {
      inst.initialHookKinds.length = 0;
    }
    const previousActive = activeInstance;
    activeInstance = inst;
    let tree;
    try {
      tree = resolvedComponent(props);
      if (inst.hookKinds === null) {
        inst.hookKinds = inst.initialHookKinds.slice();
      } else if (inst.cursor !== inst.hookKinds.length) {
        throw new Error(
          "Rendered fewer hooks than expected. This may be caused by an accidental early return statement.",
        );
      }
    } finally {
      activeInstance = previousActive;
    }
    const effects = inst.pendingEffects.splice(0);
    for (const runEffect of effects) {
      runEffect();
    }
    return tree;
  }

  function unmount(key) {
    const keys = key === undefined ? Array.from(instances.keys()) : [key];
    for (const targetKey of keys) {
      const inst = instances.get(targetKey);
      if (!inst) continue;
      inst.unmounted = true;
      for (const hook of inst.hooks) {
        if (hook && typeof hook === "object" && hook.kind === "effect" && typeof hook.cleanup === "function") {
          hook.cleanup();
        }
      }
      instances.delete(targetKey);
    }
  }

  return {
    react,
    jsx,
    jsxs,
    Fragment,
    jsxRuntime: { jsx, jsxs, Fragment },
    render,
    rerender: render,
    unmount,
    unmountedStateUpdates,
    findAll,
    findByTestId,
    collectText,
    flattenStyle,
  };
}

export function createReactNativeStub(overrides = {}) {
  const { os = "ios", ...extraOverrides } = overrides;
  let currentOs = os;
  const openedUrls = [];

  const Platform = {
    get OS() {
      return currentOs;
    },
    select(specifics) {
      if (!specifics || typeof specifics !== "object") return undefined;
      if (Object.prototype.hasOwnProperty.call(specifics, currentOs)) {
        return specifics[currentOs];
      }
      if (
        (currentOs === "ios" || currentOs === "android") &&
        Object.prototype.hasOwnProperty.call(specifics, "native")
      ) {
        return specifics.native;
      }
      return specifics.default;
    },
  };

  return {
    ActivityIndicator: "ActivityIndicator",
    Pressable: "Pressable",
    ScrollView: "ScrollView",
    Text: "Text",
    TextInput: "TextInput",
    View: "View",
    Platform,
    StyleSheet: {
      create: (styles) => styles,
      hairlineWidth: 1,
      flatten: flattenStyle,
    },
    Linking: {
      openURL: async (url) => {
        openedUrls.push(url);
      },
    },
    openedUrls,
    setPlatformOs(nextOs) {
      currentOs = nextOs;
    },
    ...extraOverrides,
  };
}

export const LIGHT_THEME = {
  mode: "light",
  fontSize: { content: 15 },
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f5f7",
    surface2: "#e8e8ed",
    border: "#d4d4d8",
    foreground: "#111827",
    foregroundMuted: "#6b7280",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusDanger: "#dc2626",
    statusWarning: "#d97706",
    statusSuccess: "#16a34a",
  },
};

export const DARK_THEME = {
  mode: "dark",
  fontSize: { content: 15 },
  colors: {
    surface0: "#0f1117",
    surface1: "#161922",
    surface2: "#1f2430",
    border: "#2d3343",
    foreground: "#f3f4f6",
    foregroundMuted: "#9ca3af",
    accent: "#60a5fa",
    accentForeground: "#0b1120",
    statusDanger: "#f87171",
    statusWarning: "#fbbf24",
    statusSuccess: "#4ade80",
  },
};

export function createHostContextStub(overrides = {}) {
  const mode = overrides.mode ?? "light";
  const baseTheme = mode === "dark" ? DARK_THEME : LIGHT_THEME;
  const theme = {
    ...baseTheme,
    ...overrides.theme,
    colors: {
      ...baseTheme.colors,
      ...(overrides.theme?.colors ?? {}),
    },
  };

  let settingsState = overrides.settingsState ?? { status: "ready", values: {} };
  const copiedTexts = [];
  const toasts = [];

  const copyText =
    overrides.copyText ??
    (async (text) => {
      copiedTexts.push(text);
    });

  const toast = overrides.toast ?? {
    show(message, options) {
      toasts.push({ level: options?.variant ?? "info", message, options });
    },
    error(message) {
      toasts.push({ level: "error", message });
    },
  };

  const useSettings =
    overrides.useSettings ??
    ((definition) => {
      if (typeof settingsState === "function") {
        return settingsState(definition);
      }
      return settingsState;
    });

  const useTranslation =
    overrides.useTranslation ??
    (() => ({
      t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
    }));

  const useAgent =
    overrides.useAgent ??
    ((agentRef, _selector) => {
      if (!agentRef) return null;
      return null;
    });
  const usePaseo =
    overrides.usePaseo ??
    (() => ({
      agents: {
        ref: () => ({
          send: async () => {},
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
    }));

  return {
    theme,
    copiedTexts,
    toasts,
    getSettingsState() {
      return settingsState;
    },
    setSettingsState(nextState) {
      settingsState = nextState;
    },
    clientModule: {
      useSettings,
      useTranslation,
      useAgent,
      usePaseo,
      ...(overrides.openExternalUrl ? { openExternalUrl: overrides.openExternalUrl } : {}),
    },
    uiModule: {
      Markdown: "HostMarkdown",
      ScrollView: "ScrollView",
      HtmlFrame: "HtmlFrame",
      Icon: "Icon",
      Modal: Object.assign("Modal", { Content: "ModalContent" }),
      copyText,
      useToast: () => toast,
    },
  };
}
