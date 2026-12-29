import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "@getpaseo/plugin";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { z } from "zod";
import {
  buildOpaqueActivePillTokens,
  installPillHarmonyOnWeb,
  PILL_TONE_ATTR,
} from "../client/host-compat/index.ts";
import { prismMessages } from "../client/messages.ts";
import { matterMessages } from "../client/matter/messages.ts";
import * as openAgent from "../client/matter/open-agent.ts";
import {
  isUnregisteredPermissionRpcError,
  respondPermissionViaBoardRpc,
} from "../client/matter/permission-rpc.ts";
import { statusMessages } from "../client/status/messages.ts";
import * as chatTypographySettings from "../shared/chat-typography-settings.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";
import * as matterContracts from "../shared/matter-contracts.ts";
import * as preferencesSettingsMod from "../shared/preferences-settings.ts";
import {
  clearTranspileCache,
  collectText,
  createHostContextStub,
  createMiniReactHarness,
  createReactNativeStub,
  findAll,
  findByTestId,
  LIGHT_THEME,
  transpileAndLoadModule,
} from "./_helpers/client-harness.mjs";

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTranslator(messages, locale) {
  const runtime = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe: () => () => {},
  });
  return (key, values) => runtime.t(messages, key, values);
}

function createMockElement(tagName, ownerDocument) {
  const attrs = new Map();
  const styleProps = new Map();
  const children = [];
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    ownerDocument,
    parentElement: null,
    parentNode: null,
    children,
    childNodes: children,
    textContent: "",
    style: {
      setProperty(name, value) {
        styleProps.set(name, String(value));
      },
      removeProperty(name) {
        styleProps.delete(name);
      },
      getPropertyValue(name) {
        return styleProps.get(name) ?? "";
      },
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
    appendChild(child) {
      child.parentElement = el;
      child.parentNode = el;
      children.push(child);
      return child;
    },
    remove() {
      if (!el.parentElement) return;
      const idx = el.parentElement.children.indexOf(el);
      if (idx >= 0) el.parentElement.children.splice(idx, 1);
      el.parentElement = null;
      el.parentNode = null;
    },
    matches(selector) {
      const parts = selector.split(",").map((part) => part.trim());
      return parts.some((part) => {
        const attrMatch = part.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
        if (attrMatch) return el.getAttribute(attrMatch[1]) === attrMatch[2];
        return el.tagName.toLowerCase() === part.toLowerCase();
      });
    },
    querySelectorAll(selector) {
      const out = [];
      const visit = (node) => {
        for (const child of node.children ?? []) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      };
      visit(el);
      return out;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
  };
  return el;
}

function createMockDocument() {
  const doc = {
    nodeType: 9,
    defaultView: null,
    createElement(tag) {
      return createMockElement(tag, doc);
    },
    getElementById(id) {
      const visit = (node) => {
        if (node.getAttribute?.("id") === id) return node;
        for (const child of node.children ?? []) {
          const found = visit(child);
          if (found) return found;
        }
        return null;
      };
      return visit(doc.documentElement);
    },
    querySelectorAll(selector) {
      return doc.documentElement.querySelectorAll(selector);
    },
    querySelector(selector) {
      return doc.documentElement.querySelector(selector);
    },
  };
  doc.documentElement = createMockElement("html", doc);
  doc.head = createMockElement("head", doc);
  doc.body = createMockElement("body", doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

function collectFlatTree(node, out = []) {
  if (node == null || typeof node === "boolean") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectFlatTree(item, out);
    return out;
  }
  if (typeof node !== "object") return out;
  out.push(node);
  if (typeof node.type === "function") {
    collectFlatTree(node.type(node.props ?? {}), out);
  } else if (node.props?.children !== undefined) {
    collectFlatTree(node.props.children, out);
  }
  return out;
}

// ============================================================================
// 1. [P0-2 客户端] 完成卡实时联动 board-store 验收态 + expectedResolutionToken + mountedRef
// ============================================================================

test("P0-2 客户端: 完成卡实时读取 board-store 验收态、透传 expectedResolutionToken 且卸载后零 setState", async () => {
  const harness = createMiniReactHarness();
  const rnStub = createReactNativeStub({ os: "web" });
  const tZh = createTranslator(matterMessages, "zh-CN");
  const rpcCalls = [];
  const toasts = [];
  let currentSnapshot = {
    workspaceId: "ws-1",
    matters: [
      {
        matterId: "m-1",
        agentId: "worker-1",
        workspaceId: "ws-1",
        status: "review",
        resolutionToken: "tok-live-42",
        results: [
          {
            resultId: "res-1",
            agentId: "worker-1",
            acceptanceDecision: null,
          },
        ],
      },
    ],
  };
  let rpcImpl = async (input) => {
    rpcCalls.push(input);
    return { workspaceId: input.workspaceId, matters: [] };
  };

  const completionMod = transpileAndLoadModule(
    "client/matter/completion-card.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": {
        defineTranslations: (d) => d,
        useAgent: (_id, select) => select({ id: "root-1", workspaceId: "ws-1", labels: {} }),
        useAgents: () => [],
        usePaseo: () => ({ agents: { ref: () => ({ send: async () => {} }) } }),
        useRpc: () => (input) => rpcImpl(input),
        useTranslation: () => ({ t: tZh }),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        TextInput: "TextInput",
        useToast: () => ({
          show: (msg, opts) => toasts.push({ level: opts?.variant ?? "info", msg }),
          error: (msg) => toasts.push({ level: "error", msg }),
        }),
      },
      "../../shared/matter-contracts": matterContracts,
      "../icons": { companionIcons: {} },
      "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
      "../status/comet-border": { isDarkTheme: () => false },
      "./board-store": {
        useCachedWorkspaceBoardSnapshot: () => currentSnapshot,
      },
      "./execution-panel-elements": {
        AgentMetadata: "AgentMetadata",
        panelColors: () => ({
          done: "#065f46",
          error: "#991b1b",
          running: "#3730a3",
          permission: "#854009",
          muted: "#535c6c",
          text: "#111111",
          marks: { done: "#08785b", error: "#bd2525", running: "#4338ca", permission: "#a54a08" },
        }),
      },
    },
    { useCache: false },
  );

  const cardData = {
    agentId: "worker-1",
    workspaceId: "ws-1",
    matterId: "m-1",
    resultId: "res-1",
    title: "Worker 1",
    provider: "codex",
    model: null,
    outcome: "completed",
    headline: "已完成改动",
    excerpt: "已完成改动",
    finishedAt: "2026-12-28T00:00:00.000Z",
  };
  const Card = completionMod.createSubagentResultCard({
    workspaceLayout: () => ({ open() {}, explorer: { show() {}, hide() {} } }),
  });
  const renderCard = (key = "card-live") => {
    const tree = harness.render(
      Card,
      {
        agentId: "root-1",
        item: { type: "plugin", kind: matterContracts.subagentResultKind, version: 1, data: cardData },
        host: { id: "host-1" },
        theme: LIGHT_THEME,
        layout: { compact: false, platform: "web" },
      },
      key,
    );
    return harness.render(tree.type, tree.props, `${key}-inner`);
  };

  // 1) 未验收时暴露「确认验收」与「退回补证」，点击验收透传 expectedResolutionToken
  let tree = renderCard("card-accept");
  const acceptBtn = findByTestId(tree, "matter-completion-accept");
  assert.ok(acceptBtn, "待验收状态应渲染验收按钮");
  assert.equal(collectText(acceptBtn), "确认验收");
  acceptBtn.props.onPress();
  await flushMicrotasks();
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].expectedResolutionToken, "tok-live-42");
  assert.equal(rpcCalls[0].decision, "accepted");

  // 2) 退回补证也透传 expectedResolutionToken
  tree = renderCard("card-return");
  findByTestId(tree, "matter-completion-return-toggle").props.onPress();
  tree = renderCard("card-return");
  findByTestId(tree, "matter-completion-return-input").props.onChangeText("补充测试结果");
  tree = renderCard("card-return");
  findByTestId(tree, "matter-completion-return-submit").props.onPress();
  await flushMicrotasks();
  assert.equal(rpcCalls.length, 2);
  assert.equal(rpcCalls[1].expectedResolutionToken, "tok-live-42");
  assert.equal(rpcCalls[1].decision, "returned");
  assert.equal(rpcCalls[1].note, "补充测试结果");

  // 3) 看板快照已变为 status="done" -> 完成卡实时展示「已验收」且隐藏按钮
  currentSnapshot = {
    workspaceId: "ws-1",
    matters: [{ ...currentSnapshot.matters[0], status: "done" }],
  };
  tree = renderCard("card-board-done");
  assert.ok(findByTestId(tree, "matter-completion-accepted-badge"));
  assert.equal(findByTestId(tree, "matter-completion-accept"), null);
  assert.equal(findByTestId(tree, "matter-completion-return-toggle"), null);

  // 4) 看板快照卡片 acceptance.decision === "accepted" -> 同样实时进入已验收态
  currentSnapshot = {
    workspaceId: "ws-1",
    matters: [
      {
        ...currentSnapshot.matters[0],
        status: "review",
        acceptance: { readyForAcceptance: false, decision: "accepted" },
      },
    ],
  };
  tree = renderCard("card-board-decision");
  assert.ok(findByTestId(tree, "matter-completion-accepted-badge"));
  assert.equal(findByTestId(tree, "matter-completion-accept"), null);

  // 5) 异步验收未完成即卸载 -> 回调 resolve 后不触发任何卸载后 setState 与多余 toast
  currentSnapshot = {
    workspaceId: "ws-1",
    matters: [
      {
        matterId: "m-1",
        agentId: "worker-1",
        workspaceId: "ws-1",
        status: "review",
        resolutionToken: "tok-unmount",
      },
    ],
  };
  const deferred = createDeferred();
  rpcImpl = () => deferred.promise;
  const toastCountBeforeUnmount = toasts.length;
  tree = renderCard("card-unmount");
  findByTestId(tree, "matter-completion-accept").props.onPress();
  harness.unmount("card-unmount-inner");
  harness.unmount("card-unmount");
  deferred.resolve({ workspaceId: "ws-1", matters: [] });
  await flushMicrotasks();
  assert.equal(
    harness.unmountedStateUpdates.length,
    0,
    "卸载后异步验收回调不得触发任何 setState",
  );
  assert.equal(toasts.length, toastCountBeforeUnmount, "卸载后不得弹出迟到 toast");

  // 6) CR-P1 回归：多轮/多 Worker/跨事项防误匹配
  // 6a) 第 1 轮 res-1 已验收，新交付 res-2 尚未进入 board-store -> 不得误判已验收
  currentSnapshot = {
    workspaceId: "ws-1",
    matters: [
      {
        matterId: "m-1",
        agentId: "lead-1",
        workspaceId: "ws-1",
        status: "review",
        resolutionToken: "tok-round-2",
        results: [{ resultId: "res-1", agentId: "worker-1", acceptanceDecision: "accepted" }],
      },
    ],
  };
  const renderCustomCard = (overrideData, key) => {
    const outer = harness.render(
      Card,
      {
        agentId: "root-1",
        item: {
          type: "plugin",
          kind: matterContracts.subagentResultKind,
          version: 1,
          data: { ...cardData, ...overrideData },
        },
        host: { id: "host-1" },
        theme: LIGHT_THEME,
        layout: { compact: false, platform: "web" },
      },
      key,
    );
    return harness.render(outer.type, outer.props, `${key}-inner`);
  };
  tree = renderCustomCard({ resultId: "res-2", agentId: "worker-1", matterId: "m-1" }, "card-round-2");
  assert.equal(findByTestId(tree, "matter-completion-accepted-badge"), null, "未入快照的 res-2 不得误用 res-1 的已验收态");
  assert.ok(findByTestId(tree, "matter-completion-accept"), "未入快照的 res-2 应继续展示确认验收按钮");

  // 6b) 无 resultId 的同事项新 worker-2 不得借用 worker-1 已验收结果
  tree = renderCustomCard({ resultId: undefined, agentId: "worker-2", matterId: "m-1" }, "card-worker-2");
  assert.equal(findByTestId(tree, "matter-completion-accepted-badge"), null, "worker-2 不得被 worker-1 的已验收结果覆盖");
  assert.ok(findByTestId(tree, "matter-completion-accept"));

  // 6c) 目标 matterId="m-1" 暂不在快照中时，不得按 agentId 误绑其他事项 m-2 的 done 状态或 token
  currentSnapshot = {
    workspaceId: "ws-1",
    matters: [
      {
        matterId: "m-2",
        agentId: "worker-1",
        workspaceId: "ws-1",
        status: "done",
        resolutionToken: "tok-wrong-matter",
      },
    ],
  };
  rpcImpl = async (input) => {
    rpcCalls.push(input);
    return { workspaceId: "ws-1", matters: [] };
  };
  tree = renderCustomCard({ resultId: "res-m1", agentId: "worker-1", matterId: "m-1" }, "card-cross-matter");
  assert.equal(findByTestId(tree, "matter-completion-accepted-badge"), null, "不得跨事项误绑 m-2 的 done 状态");
  const crossAcceptBtn = findByTestId(tree, "matter-completion-accept");
  assert.ok(crossAcceptBtn);
  const prevRpcCount = rpcCalls.length;
  crossAcceptBtn.props.onPress();
  await flushMicrotasks();
  assert.equal(rpcCalls.length, prevRpcCount + 1);
  assert.equal(rpcCalls.at(-1).expectedResolutionToken, undefined, "不得透传其他事项 m-2 的 resolutionToken");
  harness.unmount();
  clearTranspileCache();
});

// ============================================================================
// 2. [P1-3] parseEvidenceFileTarget 根文件、区间、UNC 保护与协议拦截
// ============================================================================

test("P1-3: parseEvidenceFileTarget 放行含点/区间根文件、剥离起止区间、保留 UNC 前导 // 并拦截非路径协议", () => {
  assert.deepEqual(openAgent.parseEvidenceFileTarget("README.md:10-20"), {
    path: "README.md",
    lineStart: 10,
  });
  assert.deepEqual(openAgent.parseEvidenceFileTarget("package.json:5:2-10"), {
    path: "package.json",
    lineStart: 5,
  });
  assert.deepEqual(openAgent.parseEvidenceFileTarget("Makefile:12"), {
    path: "Makefile",
    lineStart: 12,
  });
  assert.deepEqual(openAgent.parseEvidenceFileTarget("Makefile:12-30"), {
    path: "Makefile",
    lineStart: 12,
  });
  assert.deepEqual(openAgent.parseEvidenceFileTarget("src/app.ts:10:2-20:8"), {
    path: "src/app.ts",
    lineStart: 10,
  });
  assert.deepEqual(openAgent.parseEvidenceFileTarget("src/app.ts#L10C1-L20C5"), {
    path: "src/app.ts",
    lineStart: 10,
  });
  assert.deepEqual(openAgent.parseEvidenceFileTarget("\\\\host\\share\\src\\app.ts:12"), {
    path: "//host/share/src/app.ts",
    lineStart: 12,
  });
  assert.deepEqual(openAgent.parseEvidenceFileTarget("\\\\host\\share\\\\src\\.\\app.ts#L8C2-L16C4"), {
    path: "//host/share/src/app.ts",
    lineStart: 8,
  });

  for (const rejected of [
    "custom-scheme:foo",
    "http://example.com/README.md:10",
    "https://example.com/a.ts",
    "file:README.md:10",
    "file:///etc/passwd",
    "vscode://file/tmp/a.ts",
    "mailto:user@example.com",
    "\\\\host\\share\\..\\secret.ts",
    "\\\\",
  ]) {
    assert.equal(
      openAgent.parseEvidenceFileTarget(rejected),
      null,
      `expected null for ${JSON.stringify(rejected)}`,
    );
  }
});

// ============================================================================
// 3. [P1-4] 真实宿主契约（不传 navigation）跨仓点击文件/Diff 尝试切焦或显式双语提示
// ============================================================================

test("P1-4: 无 navigation 真实契约下，跨仓点文件/Diff 优先 composers 切焦，否则返回 openedInOtherWorkspace 并弹出双语提示", () => {
  const openCalls = [];
  const focusCalls = [];
  const plainClient = {
    workspaceLayout: (wsId) => ({
      open: (target, options) => openCalls.push({ wsId, target, options }),
    }),
  };

  // 无 navigation 且无 composers -> 返回 openedInOtherWorkspace: true
  const fileRes = openAgent.openWorkspaceFileInMainPane(plainClient, {
    path: "src/index.ts:24",
    targetWorkspaceId: "ws-child",
    currentWorkspaceId: "ws-parent",
    targetAgentId: "child-1",
  });
  assert.deepEqual(fileRes, { ok: true, openedInOtherWorkspace: true });
  const diffRes = openAgent.openWorkspaceDiffInMainPane(plainClient, {
    targetWorkspaceId: "ws-child",
    currentWorkspaceId: "ws-parent",
    targetAgentId: "child-1",
  });
  assert.deepEqual(diffRes, { ok: true, openedInOtherWorkspace: true });

  // 无 navigation 但有 composers({ agentId }) -> 尝试切焦并返回 { ok: true }
  const composerClient = {
    ...plainClient,
    composers: (selector) => [
      {
        focus: () => {
          focusCalls.push(selector);
        },
      },
    ],
  };
  const focusedFileRes = openAgent.openWorkspaceFileInMainPane(composerClient, {
    path: "src/index.ts:24",
    targetWorkspaceId: "ws-child",
    currentWorkspaceId: "ws-parent",
    targetAgentId: "child-1",
  });
  assert.deepEqual(focusedFileRes, { ok: true });
  assert.deepEqual(focusCalls, [{ agentId: "child-1" }]);

  // 真实 PluginTimelineItemProps 契约（完全不传 navigation）渲染完成卡验证双语提示
  for (const [locale, expectedMsg] of [
    ["en", "Opened in the target workspace tab."],
    ["zh-CN", "已在目标工作区标签页中打开。"],
  ]) {
    const harness = createMiniReactHarness();
    const rnStub = createReactNativeStub({ os: "web" });
    const t = createTranslator(matterMessages, locale);
    const shownToasts = [];
    const mod = transpileAndLoadModule(
      "client/matter/completion-card.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: harness.react,
        "react/jsx-runtime": harness.jsxRuntime,
        "react-native": rnStub,
        "@getpaseo/plugin/client": {
          defineTranslations: (d) => d,
          useAgent: (_id, select) => select({ id: "root-1", workspaceId: "ws-parent", labels: {} }),
          useAgents: () => [],
          usePaseo: () => ({ agents: { ref: () => ({ send: async () => {} }) } }),
          useRpc: () => async () => ({ workspaceId: "ws-parent", matters: [] }),
          useTranslation: () => ({ t }),
        },
        "@getpaseo/plugin/client/ui": {
          Icon: "Icon",
          TextInput: "TextInput",
          useToast: () => ({
            show: (msg, opts) => shownToasts.push({ msg, opts }),
            error: (msg) => shownToasts.push({ msg, error: true }),
          }),
        },
        "../../shared/matter-contracts": matterContracts,
        "../icons": { companionIcons: {} },
        "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
        "../status/comet-border": { isDarkTheme: () => false },
        "./board-store": { useCachedWorkspaceBoardSnapshot: () => null },
        "./execution-panel-elements": {
          AgentMetadata: "AgentMetadata",
          panelColors: () => ({
            done: "#065f46",
            error: "#991b1b",
            running: "#3730a3",
            muted: "#535c6c",
            text: "#111111",
            marks: { done: "#08785b", error: "#bd2525", running: "#4338ca" },
          }),
        },
      },
      { useCache: false },
    );
    const SubagentCard = mod.createSubagentResultCard(plainClient);
    const data = {
      agentId: "child-1",
      workspaceId: "ws-child",
      matterId: "m-cross",
      title: "Cross Worker",
      provider: "codex",
      model: null,
      outcome: "completed",
      headline: "Done",
      excerpt: "Done",
      finishedAt: "2026-12-28T00:00:00.000Z",
      evidence: {
        changedFiles: ["README.md:10-20"],
        commands: [],
        verificationStatus: "passed",
      },
    };
    const renderOuter = () => {
      const outer = harness.render(
        SubagentCard,
        {
          agentId: "root-1",
          item: { type: "plugin", kind: matterContracts.subagentResultKind, version: 1, data },
          host: { id: "host-1" },
          theme: LIGHT_THEME,
          layout: { compact: false, platform: "web" },
        },
        `outer-${locale}`,
      );
      return harness.render(outer.type, outer.props, `inner-${locale}`);
    };

    let innerTree = renderOuter();
    const diffBtn = findByTestId(collectFlatTree(innerTree), "matter-completion-evidence-diff-child-1");
    assert.ok(diffBtn);
    diffBtn.props.onPress();
    assert.deepEqual(shownToasts.at(-1), { msg: expectedMsg, opts: { variant: "info" } });

    const toggleBtn = findByTestId(collectFlatTree(innerTree), "matter-completion-evidence-files-toggle-child-1");
    toggleBtn.props.onPress();
    innerTree = renderOuter();
    const fileBtn = findByTestId(collectFlatTree(innerTree), "matter-completion-evidence-file-child-1-0");
    assert.ok(fileBtn);
    fileBtn.props.onPress();
    assert.equal(shownToasts.length, 2);
    assert.deepEqual(shownToasts.at(-1), { msg: expectedMsg, opts: { variant: "info" } });
    harness.unmount();
  }
  clearTranspileCache();
});

// ============================================================================
// 4. [P1-5] 共用审批 RPC Helper 收紧降级正则并对齐三端行为
// ============================================================================

test("P1-5: isUnregisteredPermissionRpcError 严格拒绝业务 not_found，respondPermissionViaBoardRpc 仅在未注册/缺失时降级", async () => {
  // 严禁泛匹配业务 not_found / permission not found
  for (const businessErr of [
    new Error("not_found"),
    new Error("permission not found"),
    new Error("Agent session not found"),
    new Error("Request perm-1 not found"),
    Object.assign(new Error("missing permission"), { code: "NOT_FOUND" }),
    Object.assign(new Error("not found"), { code: "not_found" }),
    Object.assign(new Error("stale"), { code: "PERMISSION_NOT_FOUND" }),
    new Error("network timeout"),
  ]) {
    assert.equal(
      isUnregisteredPermissionRpcError(businessErr),
      false,
      `business error must NOT trigger fallback: ${businessErr.message}`,
    );
  }

  // 仅精确命中未注册/缺失 RPC 处理器
  for (const missingRpcErr of [
    new Error("RPC matter.board.respond-permission is not registered"),
    new Error("Method not found"),
    new Error("Unknown RPC handler"),
    new Error("Unregistered method matter.board.respond-permission"),
    new Error("No handler for matter.board.respond-permission"),
    Object.assign(new Error("boom"), { code: "METHOD_NOT_FOUND" }),
    Object.assign(new Error("boom"), { code: "UNKNOWN_RPC" }),
    Object.assign(new Error("boom"), { code: "RPC_NOT_FOUND" }),
  ]) {
    assert.equal(
      isUnregisteredPermissionRpcError(missingRpcErr),
      true,
      `missing RPC error should trigger fallback: ${missingRpcErr.message}`,
    );
  }

  const input = {
    workspaceId: "ws-1",
    agentId: "agent-1",
    requestId: "perm-1",
    behavior: "allow",
  };

  // 业务 not_found 抛错不得触发 fallbackDirect
  let fallbackCalls = 0;
  const notFoundOutcome = await respondPermissionViaBoardRpc({
    rpc: async () => {
      const err = new Error("permission not found");
      err.code = "NOT_FOUND";
      throw err;
    },
    input,
    fallbackDirect: async () => {
      fallbackCalls += 1;
      return true;
    },
  });
  assert.deepEqual(notFoundOutcome, {
    ok: false,
    issue: "actionFailed",
    error: null,
    usedFallback: false,
  });
  assert.equal(fallbackCalls, 0);

  // 服务端 stale 返回分流且不触发 fallbackDirect
  const staleOutcome = await respondPermissionViaBoardRpc({
    rpc: async () => ({ ok: false, issue: "stale", error: null }),
    input,
    fallbackDirect: async () => {
      fallbackCalls += 1;
      return true;
    },
  });
  assert.deepEqual(staleOutcome, {
    ok: false,
    issue: "stale",
    error: null,
    usedFallback: false,
  });
  assert.equal(fallbackCalls, 0);

  // 未注册 RPC 抛错才触发 fallbackDirect
  const fallbackOutcome = await respondPermissionViaBoardRpc({
    rpc: async () => {
      throw new Error("Method not found");
    },
    input,
    fallbackDirect: async () => {
      fallbackCalls += 1;
      return true;
    },
  });
  assert.deepEqual(fallbackOutcome, { ok: true, usedFallback: true });
  assert.equal(fallbackCalls, 1);
});

// ============================================================================
// 5. [P1-6] 老用户升级两处静默配置漂移（精排 4 项预设收敛 + visual 镜像就绪对账与显式重试）
// ============================================================================

test("P1-6a: 老用户持久化旧 4 项精排布尔键被 schema 自动剥离，消费端按 preferences v2 生效", () => {
  const legacyStored = chatTypographySettings.chatTypographySchema.parse({
    enabled: true,
    density: "efficient",
    quietProcessRails: false,
    distinctLinks: false,
    compactUserBubble: false,
    compactTablesAndCode: false,
  });
  assert.deepEqual(legacyStored, { enabled: true, density: "efficient" }, "schema 自动剥离老 4 项布尔键不报 invalid");
  assert.equal("quietProcessRails" in legacyStored, false);

  const effectiveEfficient = chatTypographySettings.resolveEffectiveChatTypographyPrefs(legacyStored);
  assert.deepEqual(effectiveEfficient, {
    enabled: true,
    density: "efficient",
  });

  const effectiveBalanced = chatTypographySettings.resolveEffectiveChatTypographyPrefs({
    ...legacyStored,
    density: "balanced",
  });
  assert.deepEqual(effectiveBalanced, {
    enabled: true,
    density: "balanced",
  });

  const migratedPrefs = preferencesSettingsMod.migratePreferences({
    enableCompanion: true,
    chatTypographyEnabled: true,
    chatTypographyDensity: "efficient",
    quietProcessRails: false,
    distinctLinks: false,
  });

  // ChatTypographyBridge 消费端应从 preferencesSettings 提取收敛后的精排配置
  const harness = createMiniReactHarness();
  const acquired = [];
  const bridgeMod = transpileAndLoadModule(
    "client/chat-typography-bridge.tsx",
    {
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": { View: "View" },
      "@getpaseo/plugin/client": {
        useSettings: () => ({ status: "ready", values: migratedPrefs }),
      },
      "../shared/chat-typography-settings": chatTypographySettings,
      "../shared/preferences-settings": preferencesSettingsMod,
      "./host-compat": {
        acquireChatTypographyConsumer: (prefs) => {
          acquired.push(prefs);
          return { update: () => true, release: () => {} };
        },
      },
    },
    { useCache: false },
  );
  harness.render(bridgeMod.ChatTypographyBridge, { layout: { platform: "web" } }, "bridge");
  assert.equal(acquired.length, 1);
  assert.deepEqual(acquired[0], { enabled: true, density: "efficient" });
  harness.unmount();

  // NativeDenseAssistantMessage 消费端从 preferencesSettings 读取精排配置并高亮路径芯片
  const nativeHarness = createMiniReactHarness();
  const rnStub = createReactNativeStub({ os: "ios" });
  const host = createHostContextStub({
    settingsState: { status: "ready", values: migratedPrefs },
  });
  const nativeMod = transpileAndLoadModule(
    "client/native-chat-renderer.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: nativeHarness.react,
      "react/jsx-runtime": nativeHarness.jsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": { ...host.clientModule, defineTranslations: (d) => d },
      "@getpaseo/plugin/client/ui": host.uiModule,
      "../shared/chat-typography-settings": chatTypographySettings,
      "../shared/preferences-settings": preferencesSettingsMod,
    },
    { useCache: false, autoResolveRelative: true },
  );
  const nativeTree = nativeHarness.render(
    nativeMod.NativeDenseAssistantMessage,
    {
      item: {
        type: "plugin",
        kind: nativeMod.denseAssistantMessageKind,
        version: 1,
        data: { text: "查看 `client/settings.tsx:42`。" },
      },
      theme: host.theme,
    },
    "native-legacy",
  );
  const fileNode = findAll(
    nativeTree,
    (node) =>
      node?.type === "Text" &&
      String(node.props?.children ?? "").trim() === "client/settings.tsx:42",
  )[0];
  assert.ok(fileNode?.props?.onPress, "老 distinctLinks:false 应自动跟随 efficient 预设恢复文件路径芯片");
  assert.equal(fileNode.props.style.textDecorationLine, "underline");
  nativeHarness.unmount();
  clearTranspileCache();
});

test("P1-6b: enableVisualReplies 收敛为 Host 单一真源，零自动镜像与重试横幅，直接读写 matter-orchestration", async () => {
  const harness = createMiniReactHarness();
  const rnStub = createReactNativeStub({ os: "web" });
  const toastErrors = [];
  const orchSaves = [];
  const prefSaves = [];
  let failOrchSave = true;
  let prefState;
  let orchState = {
    status: "ready",
    revision: "o1",
    saving: false,
    saveError: "host unreachable",
    values: normalizeOrchestrationSettings({ enableVisualReplies: true }),
    save: async (values, revision) => {
      orchSaves.push({ values, revision });
      if (failOrchSave) return false;
      orchState = {
        ...orchState,
        saveError: null,
        revision: `o${orchSaves.length + 1}`,
        values,
      };
      return true;
    },
  };

  const settingsMod = transpileAndLoadModule(
    "client/settings.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": {
        defineTranslations: (d) => d,
        useSettings: (def) => (def?.id === "preferences" ? prefState : orchState),
        useTranslation: () => ({ t: createTranslator(prismMessages, "zh-CN") }),
      },
      "@getpaseo/plugin/client/ui": {
        ScrollView: "ScrollView",
        SettingsCard: "SettingsCard",
        SettingsSection: "SettingsSection",
        SettingsSwitch: "SettingsSwitch",
        useToast: () => ({ show() {}, error: (msg) => toastErrors.push(msg) }),
      },
      "./chat-typography-bridge": { useSyncChatTypography() {} },
      "./matter/settings-section": { MatterOrchestrationSettingsSection: "MatterOrchestrationSettingsSection" },
      "./ui-kit": {
        CompactButton: "CompactButton",
        captionStyle: () => ({}),
        headingStyle: () => ({}),
      },
    },
    { useCache: false, autoResolveRelative: true },
  );

  prefState = {
    status: "ready",
    revision: "p1",
    saving: false,
    saveError: null,
    values: { ...settingsMod.defaultPreferences },
    reload: async () => {},
    save: async (values) => {
      prefSaves.push(values);
      prefState = { ...prefState, values, revision: "p2" };
      return true;
    },
  };

  const renderScreen = () =>
    harness.render(settingsMod.CompanionSettingsScreen, {
      theme: LIGHT_THEME,
      layout: { compact: false, platform: "web" },
    });

  // 1) 首次 ready 不再存在跨端自动镜像同步与镜像重试横幅
  let tree = renderScreen();
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  assert.equal(orchSaves.length, 0, "Host 单一真源模式下不应存在自动镜像写操作");
  assert.equal(prefSaves.length, 0);
  assert.equal(findByTestId(tree, "settings-visual-mirror-error"), null);
  assert.equal(findByTestId(tree, "settings-visual-mirror-retry"), null);

  // 2) 切换对话内可视化卡片开关 -> 直接写 matter-orchestration，不触发 preferences.save；失败弹出 toast 且不死循环
  const visualSwitch = findAll(
    tree,
    (node) => node?.type === "SettingsSwitch" && node.props?.label === "对话内可视化卡片",
  )[0];
  assert.ok(visualSwitch);
  assert.equal(visualSwitch.props.value, true);
  visualSwitch.props.onValueChange(false);
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  assert.equal(orchSaves.length, 1);
  assert.equal(orchSaves[0].values.enableVisualReplies, false);
  assert.equal(prefSaves.length, 0, "切换可视化开关不得写入设备端 preferences");
  assert.deepEqual(toastErrors, ["host unreachable"]);

  for (let i = 0; i < 3; i += 1) {
    tree = renderScreen();
    await flushMicrotasks();
  }
  assert.equal(orchSaves.length, 1, "失败后不得自动死循环重试");
  assert.equal(findByTestId(tree, "settings-visual-mirror-error"), null);
  assert.equal(findByTestId(tree, "settings-visual-mirror-retry"), null);

  // 3) Host 恢复后再次关闭开关 -> 直接写入成功
  failOrchSave = false;
  const retryVisualSwitch = findAll(
    tree,
    (node) => node?.type === "SettingsSwitch" && node.props?.label === "对话内可视化卡片",
  )[0];
  retryVisualSwitch.props.onValueChange(false);
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  tree = renderScreen();
  assert.equal(orchSaves.length, 2);
  assert.equal(orchState.values.enableVisualReplies, false);
  assert.equal(prefSaves.length, 0);
  harness.unmount();
  clearTranspileCache();
});

// ============================================================================
// 6. [P2-11] overlay-host.ts 单词边界匹配主题名（twilight 等暗色主题不被误判浅色）
// ============================================================================

test("P2-11: data-theme=twilight / moonlight 不被 includes('light') 误判为浅色主题，dark/light 词边界仍准确识别", () => {
  const accent = "rgb(96 165 250 / 1)";
  const expectedDarkBg = buildOpaqueActivePillTokens(accent, "#141418").bg;
  const expectedLightBg = buildOpaqueActivePillTokens(accent, "#ffffff").bg;

  for (const themeName of ["twilight", "moonlight"]) {
    const doc = createMockDocument();
    doc.documentElement.setAttribute("data-theme", themeName);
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
        return { backgroundColor: "#141418", color: "#f3f4f6" };
      },
    };
    doc.defaultView = win;

    const dispose = installPillHarmonyOnWeb(doc, { document: doc, window: win });
    assert.equal(pill.getAttribute(PILL_TONE_ATTR), "active");
    assert.equal(
      pill.style.getPropertyValue("--pc-pill-bg"),
      expectedDarkBg,
      `data-theme="${themeName}" 应通过深色表面亮度判定为暗色主题`,
    );
    dispose();
  }

  // 显式词边界 light 主题仍识别为浅色（即使用 transparent 背景）
  const lightDoc = createMockDocument();
  lightDoc.documentElement.setAttribute("data-theme", "solarized-light");
  const lightPill = lightDoc.createElement("button");
  lightPill.setAttribute("data-testid", "composer-parent-agent-pill");
  const lightDot = lightDoc.createElement("div");
  lightPill.appendChild(lightDoc.createElement("span"));
  lightPill.appendChild(lightDot);
  lightPill.appendChild(lightDoc.createElement("span"));
  lightDoc.body.appendChild(lightPill);
  const lightWin = {
    getComputedStyle(element) {
      if (element === lightDot) return { backgroundColor: accent };
      return { backgroundColor: "transparent", color: "#111827" };
    },
  };
  lightDoc.defaultView = lightWin;
  const disposeLight = installPillHarmonyOnWeb(lightDoc, { document: lightDoc, window: lightWin });
  assert.equal(lightPill.style.getPropertyValue("--pc-pill-bg"), expectedLightBg);
  disposeLight();
});

// ============================================================================
// 7. [P2-12] Web 端不挂载 NativeChatTypographySync + 最后实例卸载重置 resolvedEnabled
// ============================================================================

test("P2-12: Web 端设置页与聊天页均不挂载 NativeChatTypographySync 且零注册；原生端最后实例卸载重置 resolvedEnabled=null", () => {
  // 7a: Web 端不挂载 NativeChatTypographySync，也不注册 prism-native-dense-chat
  {
    const harness = createMiniReactHarness();
    const rnStub = createReactNativeStub({ os: "web" });
    const host = createHostContextStub({
      settingsState: {
        status: "ready",
        values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
      },
    });
    const nativeMod = transpileAndLoadModule(
      "client/native-chat-renderer.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: harness.react,
        "react/jsx-runtime": harness.jsxRuntime,
        "react-native": rnStub,
        "@getpaseo/plugin/client": { ...host.clientModule, defineTranslations: (d) => d },
        "@getpaseo/plugin/client/ui": host.uiModule,
        "../shared/chat-typography-settings": chatTypographySettings,
        "../shared/preferences-settings": preferencesSettingsMod,
      },
      { useCache: false, autoResolveRelative: true },
    );
    nativeMod.resetNativeChatTypographyStateForTests();

    const settingsScreens = new Map();
    const chatFooters = new Map();
    let denseRegisterCount = 0;
    const client = {
      i18n: { locale: "zh-CN", t: (_bundle, key) => key },
      addSettingsScreen: (entry) => {
        settingsScreens.set(entry.id, entry);
        return () => {};
      },
      addChatFooterItem: (entry) => {
        chatFooters.set(entry.id, entry);
        return () => {};
      },
      addTimelineTransformer: (entry) => {
        if (entry.id === "prism-native-dense-chat") denseRegisterCount += 1;
        return () => {};
      },
      addAttachmentSource: () => () => {},
      addComposerPillItem: () => () => {},
      addWorkspacePanel: () => () => {},
      addCommandCenterItem: () => () => {},
      addSidebarView: () => () => {},
      addWorkspaceRowBadgeItem: () => () => {},
      addTimelineRenderer: () => () => {},
      addSlashCommand: () => () => {},
      addAction: () => () => {},
      addKeybinding: () => () => {},
      sidebarView: { selectDefault: () => {}, toggle: async () => {} },
      composers: () => [],
    };
    const noopFactory = () => () => null;
    const indexMod = transpileAndLoadModule(
      "index.client.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: harness.react,
        "react/jsx-runtime": harness.jsxRuntime,
        "./client/native-chat-renderer": nativeMod,
        "./client/chat-typography-bridge": { ChatTypographyBridge: "MockChatTypographyBridge" },
        "./client/settings": {
          CompanionSettingsScreen: "MockCompanionSettingsScreen",
          getLatestCompanionPreferences: () => ({}),
          getLatestVisualRepliesEnabled: () => true,
          preferenceMessageKey: (k) => k,
          useCompanionPreferences: () => ({}),
          useVisualRepliesEnabled: () => true,
          visualRepliesMessageKey: () => "visualDisabled",
        },
        "./client/host-compat": { installHostCompat: () => () => {} },
        "./client/icons": { companionIcons: {} },
        "./client/messages": { prismMessages },
        "./client/companion/messages": { citeAttachmentSource: {}, companionMessages: {} },
        "./client/companion/model": { canDispatchFromAgent: () => true },
        "./client/companion/pill": {
          canLaunchSideChat: () => true,
          createSideChatBringBackPill: noopFactory,
          createSideChatComposerPill: noopFactory,
          focusComposer: async () => {},
          openSideChatInExplorer: () => {},
          resolveOrCreateSideChat: async () => ({ id: "s1", reused: false, handle: { send: async () => {} } }),
          showCompanionInfoToast: () => {},
        },
        "./client/companion/quote-format": { parseQuotedUserMessage: () => null },
        "./client/companion/quote-pill": { createPendingQuotesPill: noopFactory },
        "./client/companion/quick-quote": { createQuickQuotePill: noopFactory },
        "./client/companion/quoted-user-message": { QuotedUserMessageCard: "QuotedUserMessageCard" },
        "./client/companion/selection-bar": { createSelectionCiteFooter: noopFactory },
        "./client/matter/board-panel": { createMatterBoardPanel: noopFactory },
        "./client/matter/completion-card": { createSubagentResultCard: noopFactory },
        "./client/matter/open-agent": { healLegacyCompanionTabs: () => {} },
        "./client/matter/pill": { createMatterBoardComposerPill: noopFactory },
        "./client/matter/subagent-tree": { createMatterSubagentTreeFooter: noopFactory },
        "./client/matter/subrepo-diff-panel": {
          SUBREPO_DIFF_PANEL_ID: "subrepo-diff",
          createSubrepoDiffPanel: noopFactory,
          subrepoDiffPanelParamsSchema: z.object({}).passthrough(),
        },
        "./client/status/sidebar-view": { createStatusFlowSidebarView: noopFactory },
        "./client/status/workspace-badge": { CompanionWorkspaceStatusBadge: "Badge" },
        "./client/visual/card": { createVisualDemo: () => ({}), VisualReplyCard: "VisualReplyCard" },
      },
      { useCache: false, autoResolveRelative: true },
    );
    const dispose = indexMod.default(client);
    const settingsTree = harness.render(
      settingsScreens.get("preferences").Component,
      { theme: host.theme, layout: { platform: "web", compact: false } },
      "web-settings",
    );
    const footerTree = harness.render(
      chatFooters.get("prism-chat-typography").Component,
      { theme: host.theme, layout: { platform: "web", compact: false } },
      "web-footer",
    );
    assert.equal(
      findAll(settingsTree, (node) => node.type === nativeMod.NativeChatTypographySync).length,
      0,
      "Web 端设置页不得挂载 NativeChatTypographySync",
    );
    assert.equal(
      findAll(footerTree, (node) => node.type === nativeMod.NativeChatTypographySync).length,
      0,
      "Web 端聊天页 footer 不得挂载 NativeChatTypographySync",
    );
    assert.equal(denseRegisterCount, 0);
    dispose();
    harness.unmount();
  }

  // 7b: 原生端双实例引用计数，最后一个实例卸载时重置 resolvedEnabled = null
  {
    const harness = createMiniReactHarness();
    const rnStub = createReactNativeStub({ os: "ios" });
    const host = createHostContextStub({
      settingsState: {
        status: "ready",
        values: { ...preferencesSettingsMod.defaultPreferences, chatTypographyEnabled: true },
      },
    });
    const nativeMod = transpileAndLoadModule(
      "client/native-chat-renderer.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: harness.react,
        "react/jsx-runtime": harness.jsxRuntime,
        "react-native": rnStub,
        "@getpaseo/plugin/client": { ...host.clientModule, defineTranslations: (d) => d },
        "@getpaseo/plugin/client/ui": host.uiModule,
        "../shared/chat-typography-settings": chatTypographySettings,
        "../shared/preferences-settings": preferencesSettingsMod,
      },
      { useCache: false, autoResolveRelative: true },
    );
    nativeMod.resetNativeChatTypographyStateForTests();
    harness.render(nativeMod.NativeChatTypographySync, {}, "sync-1");
    harness.render(nativeMod.NativeChatTypographySync, {}, "sync-2");
    assert.equal(nativeMod.getNativeChatTypographyResolvedEnabled(), true);

    harness.unmount("sync-1");
    assert.equal(
      nativeMod.getNativeChatTypographyResolvedEnabled(),
      true,
      "仍有活跃实例时不得提前清空 resolvedEnabled",
    );

    harness.unmount("sync-2");
    assert.equal(
      nativeMod.getNativeChatTypographyResolvedEnabled(),
      null,
      "最后一个 NativeChatTypographySync 实例卸载后必须重置 resolvedEnabled = null",
    );
  }
  clearTranspileCache();
});

// ============================================================================
// 8. [P2-13] 复制代码失败使用专用双语提示 chatTypographyCopyFailed
// ============================================================================

test("P2-13: NativeCodeBlock 复制代码失败弹出 chatTypographyCopyFailed 而非 saveSettingsFailed", async () => {
  assert.equal(prismMessages.resources.en.chatTypographyCopyFailed, "Could not copy code.");
  assert.equal(prismMessages.resources["zh-CN"].chatTypographyCopyFailed, "复制代码失败。");

  const harness = createMiniReactHarness();
  const rnStub = createReactNativeStub({ os: "ios" });
  const tZh = createTranslator(prismMessages, "zh-CN");
  const host = createHostContextStub({
    settingsState: { status: "ready", values: { ...preferencesSettingsMod.defaultPreferences } },
    copyText: async () => {
      throw new Error("clipboard denied");
    },
    useTranslation: () => ({ t: tZh }),
  });
  const nativeMod = transpileAndLoadModule(
    "client/native-chat-renderer.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": { ...host.clientModule, defineTranslations: (d) => d },
      "@getpaseo/plugin/client/ui": host.uiModule,
      "../shared/chat-typography-settings": chatTypographySettings,
      "../shared/preferences-settings": preferencesSettingsMod,
    },
    { useCache: false, autoResolveRelative: true },
  );

  const tree = harness.render(
    nativeMod.NativeDenseAssistantMessage,
    {
      item: {
        type: "plugin",
        kind: nativeMod.denseAssistantMessageKind,
        version: 1,
        data: { text: "```ts\nconst answer = 42;\n```" },
      },
      theme: host.theme,
    },
    "msg",
  );
  const codeBlockNode = findAll(tree, (node) => typeof node.type === "function" && node.props?.language === "ts")[0];
  assert.ok(codeBlockNode);
  const codeTree = harness.render(codeBlockNode.type, codeBlockNode.props, "code");
  const copyBtn = findByTestId(codeTree, "prism-native-code-copy");
  assert.ok(copyBtn);
  copyBtn.props.onPress();
  await flushMicrotasks();

  assert.deepEqual(host.toasts, [{ level: "error", message: "复制代码失败。" }]);
  harness.unmount();
  clearTranspileCache();
});

// ============================================================================
// 9. [P2-15] 三处中文验收按钮统一为「确认验收」，英文保持 "Accept"
// ============================================================================

test("P2-15: 看板、完成卡、全局收件箱三处中文验收按钮统一为「确认验收」，英文保持 Accept", () => {
  assert.equal(matterMessages.resources["zh-CN"].confirmAccept, "确认验收");
  assert.equal(matterMessages.resources["zh-CN"].completionAccept, "确认验收");
  assert.equal(statusMessages.resources["zh-CN"].inbox.accept, "确认验收");

  assert.equal(matterMessages.resources.en.confirmAccept, "Accept");
  assert.equal(matterMessages.resources.en.completionAccept, "Accept");
  assert.equal(statusMessages.resources.en.inbox.accept, "Accept");
});
