import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { sortMatterCards as serverSort } from "../server/matter/board-engine.ts";
import * as sorting from "../client/matter/sort-order.ts";
import * as filters from "../client/matter/done-filter.ts";
import * as model from "../client/matter/model.ts";
import * as execution from "../client/matter/execution-panel-model.ts";
import * as timing from "../shared/matter-timing.ts";
import * as state from "../shared/matter-state.ts";
import * as summary from "../shared/matter-summary.ts";
import * as generated from "../client/matter/generated-message.ts";
import { matterMessages } from "../client/matter/messages.ts";

const source = name => readFileSync(new URL("../client/matter/" + name + ".tsx", import.meta.url), "utf8");
const translator = locale => {
  const runtime = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
  return (key, values) => runtime.t(matterMessages, key, values);
};
const t = translator("en");
const iso = day => new Date(2026, 3, day, 12).toISOString();

// Execute the actual TSX helpers in memory. Only the host and rendering dependencies
// are stubs. No mounted Paseo client, real permissions or network required.
function load(name, helpers, overrides = {}) {
  const modules = {
    "./model": model, "./execution-panel-model": execution, "./done-filter": filters,
    "./generated-message": generated, "./sort-order": sorting,
    "../../shared/matter-timing": timing, "../../shared/matter-state": state, "../../shared/matter-summary": summary,
    "react": { memo: fn => fn },
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }) },
    "react-native": { StyleSheet: { create: value => value } },
    ...overrides,
  };
  const { outputText } = ts.transpileModule(source(name) + "\nexport { " + helpers + " };", {
    fileName: name + ".tsx",
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, id => modules[id] ?? {});
  return exports;
}

test("client matches the server for creation ties, archived cards and partial manual orders", () => {
  const cards = ["working", "done", "error", "review", "waiting_user", "done", "working", "working"]
    .map((status, i) => ({
      status, agentId: "task-" + i, createdAt: iso(i === 7 ? 7 : i + 1),
      statusChangedAt: iso(10 - i), completedAt: iso(11 - i), archivedAt: iso(i + 1), archived: i === 3 || i === 7,
    }));
  const manual = [" task-3 ", "", "task-6", "task-3", "missing"];
  for (const mode of ["default", "created", "manual"]) {
    assert.deepEqual(sorting.sortMatterCards(cards, mode, manual), serverSort(cards, mode, manual));
  }
  assert.deepEqual(sorting.sortMatterCards(cards, "created").slice(0, 2).map(c => c.agentId), ["task-6", "task-7"]);
  assert.deepEqual(sorting.applySubsetOrderToFull(["a","b","c"], sorting.moveIdByDelta(["a","c"], "a", 1)),
    ["c","b","a"]);
});

test("today starts at local midnight, rolling ranges end now and include their lower bound", () => {
  const now = +new Date(2026, 2, 8, 11, 30);
  const midnight = +new Date(2026, 2, 8);
  const state = preset => ({ ...filters.createDefaultMatterFilterState(), preset });
  const list = [midnight - 1, midnight, now, now + 1, now - 86400000, now - 86400001]
    .map(ms => ({ completedAt: new Date(ms).toISOString() }));
  const result = preset => filters.filterDoneMatters(list, state(preset), now).items;
  assert.deepEqual(result("today"), [list[1], list[2]]);
  assert.deepEqual(result("1d"), [list[0], list[1], list[2], list[4]]);
  for (const days of [1, 7, 30]) {
    assert.equal(filters.parseMatterTimeRange(state(days + "d"), now).startMs, now - days * 86400000);
  }
  assert.equal(filters.formatTimeFilterButtonLabel(state("today"), t), "Today");
  assert.equal(filters.formatTimeFilterButtonLabel(state("1d"), t), "Last 24h");
});

test("host buckets are isolated, close retains cache, late bootstrap cannot overwrite push or heal stream", async () => {
  const effects = [];
  const pending = Promise.withResolvers();
  let push;
  const store = load("board-store", "boardBucketKey, runtimeBuckets", {
    react: {
      useState: v => [v, () => {}], useId: () => "reader", useCallback: fn => fn, useMemo: fn => fn(),
      useEffect: fn => effects.push(fn),
    },
    "@getpaseo/plugin/client": {
      useWorkspace: () => "host-A", useRpc: () => () => pending.promise,
      useSubscription: (_, input, onEvent) => { push = onEvent; return { status: "closed" }; },
    },
  });
  const read = host => store.useSharedWorkspaceBoard("ws", "focus", host);
  assert.notEqual(store.boardBucketKey("ws","focus","host-A"), store.boardBucketKey("ws","focus","host-B"));
  read();
  assert.equal(store.runtimeBuckets.size, 0, "render is read-only");
  const detach = effects.shift()();
  const driver = read("host-A").driver;
  effects.length = 0;
  driver.type(driver.props);
  const cleanup = effects.splice(0).map(effect => effect());
  try {
    const cached = { workspaceId: "ws", updatedAt: iso(3) };
    push(cached);
    // A stale server may timestamp the old GET at completion, after the newer push.
    pending.resolve({ workspaceId: "ws", updatedAt: iso(5) });
    await pending.promise;
    assert.equal(read("host-A").snapshot, cached);
    push({ workspaceId: "ws", updatedAt: iso(1) });
    assert.equal(read("host-A").snapshot, cached);
    assert.equal(read("host-B").snapshot, null);
    assert.equal(read().connectionStatus, "error");
    assert.equal(read().status, "error");
    assert.equal(read().error.key, "subscriptionClosed");
    const runtime = driver.props.runtime;
    assert.ok(runtime.timer);
    read().retry();
    assert.equal(runtime.timer, undefined);
    assert.equal(runtime.retryToken, 1);
    assert.equal(read().snapshot, cached);
  } finally {
    cleanup.forEach(fn => fn?.());
    detach();
  }
  assert.equal(store.runtimeBuckets.size, 0);
});

test("a later turn, including its approvals, does not hide a prior batch member's conclusion", () => {
  const { overlapsCompletion } = load("completion-card", "overlapsCompletion");
  for (const signal of [{ status: "running" }, { status: "initializing" }, { backgroundWork: { count: 1 } },
    { attentionReason: "permission" }, { pendingPermissions: [{ id: "tool" }] }]) {
    assert.equal(overlapsCompletion(signal, iso(2)), true);
    const active = { ...signal, activeTurn: { startedAt: iso(3) } };
    assert.equal(overlapsCompletion(active, iso(2)), false);
    assert.equal(overlapsCompletion(active, iso(3)), true);
  }
});

test("pill overlays each direct child once, excludes hidden/done cards and preserves native fallback", () => {
  const { countBoardAgents } = load("pill", "countBoardAgents");
  const counts = countBoardAgents({ hideDone: true, matters: [
    { agentId: "a", status: "working" },
    { agentId: "b", status: "waiting_user", attentions: [{ source: "permission" }] },
    { agentId: "b2", status: "waiting_user", attentions: [{ source: "reported" }] },
    { agentId: "r", status: "review" },
    { agentId: "c", status: "done" }, { agentId: "d", hidden: true }, { agentId: "e", archived: true },
  ] }, [{ key: "error", items: [{ id: "a" }, { id: "b" }] },
    { key: "running", items: ["c","d","e","f"].map(id => ({ id })) }]);
  assert.deepEqual(counts, { permission: 1, decision: 1, error: 1, running: 1, review: 1, unread: 0, total: 5 });
  assert.match(source("pill"), /parent === rootId/);
  assert.doesNotMatch(source("pill"), /matter\.root_agent_id|Math\.max/);
  assert.match(source("pill"), /!showBoardPill\) return;\s+return acquireHideNativeSubagentPillOnWeb/);
});

const panel = load("board-panel", "cardRows, cardMatches, protectedMatter, attentionCleared, sampleBoardApproval, submitApproval");
const panelFocus = load("board-panel", "resolveActiveFocusedAgentId");

test("resolveActiveFocusedAgentId prioritizes mobile sheet focusedTabId and ignores Explorer side-chat tabs", () => {
  assert.equal(
    panelFocus.resolveActiveFocusedAgentId({
      panes: [
        { id: "main-1", kind: "main", activeTabId: "tab-root" },
        { id: "exp-1", kind: "explorer", activeTabId: "tab-side" },
      ],
      tabs: [
        { id: "tab-root", paneId: "main-1", panelId: "paseo/agent", params: { agentId: "root-0" } },
        { id: "tab-side", paneId: "exp-1", panelId: "paseo/agent", params: { agentId: "side-1" } },
        { id: "tab-sheet", paneId: null, panelId: "paseo/agent", params: { agentId: "worker-2" } },
      ],
      focusedPaneId: "main-1",
      focusedTabId: "tab-sheet",
    }),
    "worker-2",
    "phone sheet agent tab (paneId=null) wins over underlying main pane tab",
  );

  assert.equal(
    panelFocus.resolveActiveFocusedAgentId({
      panes: [
        { id: "main-1", kind: "main", activeTabId: "tab-root" },
        { id: "exp-1", kind: "explorer", activeTabId: "tab-side" },
      ],
      tabs: [
        { id: "tab-root", paneId: "main-1", panelId: "paseo/agent", params: { agentId: "root-0" } },
        { id: "tab-side", paneId: "exp-1", panelId: "paseo/agent", params: { agentId: "side-1" } },
      ],
      focusedPaneId: "main-1",
      focusedTabId: "tab-side",
    }),
    "root-0",
    "Explorer agent tab is ignored and falls back to main pane activeTabId",
  );

  assert.equal(
    panelFocus.resolveActiveFocusedAgentId({
      panes: [{ id: "main-1", kind: "main", activeTabId: "tab-root" }],
      tabs: [
        { id: "tab-root", paneId: "main-1", panelId: "paseo/agent", params: { agentId: "root-0" } },
        { id: "tab-file", paneId: null, panelId: "paseo/file", params: { path: "README.md" } },
      ],
      focusedPaneId: "main-1",
      focusedTabId: "tab-file",
    }),
    "root-0",
    "non-agent focused tab falls back to main pane agent tab",
  );
});

test("W4 members retain finished siblings and nested errors, search combines translated fields", () => {
  const members = [
    { agentId: "one", title: "First", status: "idle", parentAgentId: "root" },
    { agentId: "two", title: "Second", status: "error", parentAgentId: "one" },
    { agentId: "three", title: "Last", status: "running", parentAgentId: "root" },
  ];
  const card = { agentId: "root", title: "Plan", summaryMessage: { key: "summaryWorking" },
    attentions: [], subagents: [members[2]], batchMembers: members };
  assert.deepEqual(panel.cardRows(card, t).map(r => [r.id,r.tone,r.depth]),
    [["one","done",1],["two","error",2],["three","running",1]]);
  assert.equal(panel.cardRows({ ...card, batchMembers: undefined }, t).length, 1);
  assert.equal(panel.cardMatches(card, "PLAN working first", t), true);
  assert.equal(panel.cardMatches(card, "Plan unknown", t), false);
});

test("approval checks unique tool, bound detail, workspace and submission result", async () => {
  const request = { id: "id", name: "Read", description: "Read report", kind: "tool", input: { path: "report" }, detail: { type: "read", filePath: "report" } };
  const sample = panel.sampleBoardApproval([request]);
  assert.equal(execution.boundApproval(sample, "other"), null);
  const binding = execution.boundApproval(sample, "id");
  async function attempt(requests, after = [], shown = true, workspaceId = "ws") {
    const calls = [];
    const handle = {
      refresh: async () => {
        calls.push("refresh");
        return { agent: { id: "child", workspaceId, pendingPermissions: calls.length === 1 ? requests : after } };
      },
      respondToPermission: async input => {
        assert.deepEqual(input, { requestId: "id", response: { behavior: "allow" } });
        calls.push("allow");
      },
    };
    const ok = await panel.submitApproval(handle, "child", "ws", binding, () => shown);
    return [ok, calls];
  }
  for (const requests of [[], [request, request], [{...request, id: "changed"}],
    [{...request, input: { path: "changed" }}], [{...request, detail: { type: "read", filePath: "changed" }}],
    [{...request, name: "Edit"}], [{...request, kind: "question"}], [{...request, description: "Different"}]]) {
    assert.deepEqual(await attempt(requests), [false, ["refresh"]]);
  }
  assert.deepEqual(await attempt([request], [], false), [false, ["refresh"]]);
  assert.deepEqual(await attempt([request], [], true, "other"), [false, ["refresh"]]);
  assert.deepEqual(await attempt([request], [request]), [false, ["refresh","allow","refresh"]]);
  assert.deepEqual(await attempt([request]), [true, ["refresh","allow","refresh"]]);
  assert.match(source("board-panel"), /submitted\.add\(key\)/);
});

test("clear/complete are guarded before mutation and after re-read", () => {
  const base = { status: "review", agentStatus: "idle", subagents: [], attentions: [] };
  assert.equal(panel.protectedMatter(base), false);
  for (const change of [{status:"working"}, {agentStatus:"error"}, {hasLiveError:true}, {agentStatus:"initializing"}, {hasRunningDescendant:true},
    {attentions:[{source:"permission"}]}, {attentions:[{source:"subagent_permission"}]},
    {batchMembers:[{pendingPermissionCount:1}]}, {subagents:[{status:"running"}]}]) {
    assert.equal(panel.protectedMatter({...base, ...change}), true);
  }
  const cleared = { ...base, status: "review", reportedStatus: null, needsUser: false };
  assert.equal(panel.protectedMatter(cleared), false);
  assert.equal(panel.attentionCleared(cleared), true);
  for (const change of [{ needsUser: true }, { status: "waiting_user" }, { agentStatus: "running" },
    { archived: true }, { attentions: [{ source: "reported" }] }, { hasRunningDescendant: true },
    { batchMembers: [{ pendingPermissionCount: 1 }] }]) {
    assert.equal(panel.attentionCleared({ ...cleared, ...change }), false);
  }
});

test("matter translations have identical keys and interpolation, including subagent plurals", () => {
  const { en, "zh-CN": zh } = matterMessages.resources;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const fields = text => (text.match(/{{.*?}}/g) ?? []).sort();
  for (const key in en) assert.deepEqual(fields(en[key]), fields(zh[key]), key);
  assert.match(t("batchTitle", { count: 1 }), /^1 subagent$/);
  assert.match(t("batchTitle", { count: 2 }), /^2 subagents$/);
});

function mountPanel() {
  const preferences = { enableMatterBoard: true };
  let unmount;
  let boardReads = 0;
  let cursor = 0;
  const hooks = [];
  const state = initial => {
    const index = cursor++;
    if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
    return [hooks[index], value => { hooks[index] = typeof value === "function" ? value(hooks[index]) : value; }];
  };
  const react = {
    useState: state, useRef: value => state({ current: value })[0], useMemo: fn => fn(),
    useEffect() {}, useLayoutEffect(fn) { unmount ??= fn(); }, memo: fn => fn,
  };
  const sent = [];
  const mutations = [];
  const successes = [];
  const errors = [];
  const cards = ["a", "b"].map(agentId => ({
    workspaceId: "ws", agentId, status: "review", subagents: [], attentions: [], createdAt: iso(1),
  }));
  const snapshot = { summary: { visibleCount: 2 }, matters: cards };
  const contracts = {
    boardGetRpc: async () => ({ matters: [{ ...cards[0], attentions: [{ source: "permission" }] }] }),
    boardCompleteMatterRpc: async () => mutations.push("complete"),
    boardClearAttentionRpc: async () => mutations.push("clear"),
    boardSendMessageRpc: args => {
      const job = Promise.withResolvers();
      sent.push({ ...job, args });
      return job.promise;
    },
  };
  const jsx = (type, props) => ({ type, props });
  const { createMatterBoardPanel } = load("board-panel", "cardRows", {
    react, "react/jsx-runtime": { jsx, jsxs: jsx },
    "../../shared/matter-contracts": contracts, "../icons": { companionIcons: {} },
    "@getpaseo/plugin/client": {
      useRpc: rpc => rpc, useTranslation: () => ({ t }), useWorkspaceLayout: (_, select) => select({
        panes: ["a","b"].map(id => ({ id, kind: "main", activeTabId: id })),
        tabs: ["a","b"].map(id => ({ id, panelId: "paseo/agent", params: { agentId: id } })),
        focusedPaneId: "b",
      }),
    },
    "@getpaseo/plugin/client/ui": { useToast: () => ({ show: text => successes.push(text), error: text => errors.push(text) }) },
    "../settings": { useCompanionPreferences: () => preferences },
    "../status/comet-border": { isDarkTheme: () => false }, "../status/display-prefs": { useSidebarDisplayPrefs: () => ({}) },
    "../ui-kit": { captionStyle() {}, headingStyle() {} },
    "./board-store": { useSharedWorkspaceBoard: () => {
      boardReads++;
      return { snapshot, connectionStatus: "live" };
    } },
  });
  const Panel = createMatterBoardPanel({});
  const render = () => {
    cursor = 0;
    const result = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (node?.props?.card) result.push(node.props);
      else if (node?.props) visit(node.props.children);
    }
    const content = Panel({ workspaceId: "ws", host: { id: "host" }, theme: { colors: {} }, layout: { platform: "web" } });
    if (content === null) {
      unmount?.();
      unmount = undefined;
      hooks.length = 0;
    } else {
      visit(content.type(content.props));
    }
    return result;
  };
  return { preferences, cards, contracts, render, sent, mutations, successes, errors, reads: () => boardReads };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("independent card locks, draft revisions and safe resolution during a permission race", async () => {
  const { render, sent, mutations, successes, errors } = mountPanel();
  const [a, b] = render();
  assert.equal(b.selected, true);
  a.onComplete();
  await flush();
  a.onClearAttention();
  await flush();
  assert.deepEqual(mutations, []);
  assert.deepEqual(successes, []);
  assert.deepEqual(errors, [t("boardStale"), t("boardStale")]);
  a.onPromptChange("one");
  b.onPromptChange("two");
  const [first, second] = render();
  first.onSendPrompt();
  first.onSendPrompt();
  second.onSendPrompt();
  assert.deepEqual(sent.map(job => job.args.message), ["one", "two"]);
  assert.deepEqual(render().map(card => card.busy), [true, true]);
  first.onPromptChange("new");
  first.onPromptChange("one");
  sent[0].resolve({ ok: true });
  await flush();
  assert.deepEqual(render().map(card => card.busy), [false, true]);
  sent[1].resolve({ ok: true });
  await flush();
  assert.deepEqual(render().map(card => card.promptDraft), ["one", ""]);
});

function waitingPanel() {
  const view = mountPanel();
  const card = Object.assign(view.cards[0], {
    agentStatus: "idle", turnId: "same-turn", status: "waiting_user", statusChangedAt: iso(1),
    needsUser: true, resolutionToken: "original", attentions: [{ source: "reported", timestamp: iso(2) }],
  });
  view.contracts.boardGetRpc = async () => ({ matters: [card] });
  return { ...view, card };
}

test("clearing a reported alert returns to idle review, while completion still requires done", async () => {
  for (const [complete, status, success] of [[false, "review", true], [true, "working", false], [true, "done", true]]) {
    const { card, contracts, render, mutations, successes, errors } = waitingPanel();
    let after;
    contracts.boardGetRpc = async () => ({ matters: [after ?? card] });
    contracts[complete ? "boardCompleteMatterRpc" : "boardClearAttentionRpc"] = async input => {
      mutations.push(input);
      after = { ...card, resolutionToken: "next", status, reportedStatus: status, needsUser: false, attentions: [] };
      return { matters: [after] };
    };
    const [row] = render();
    if (complete) row.onComplete();
    else row.onClearAttention();
    await flush();
    assert.deepEqual(mutations, [{ workspaceId: "ws", agentId: "a", expectedResolutionToken: "original" }]);
    assert.deepEqual(successes, success ? [t(complete ? "markedDone" : "clearedAttention")] : []);
    assert.deepEqual(errors, success ? [] : [t("boardStale")]);
  }
});

test("a changed report blocks the click before writing, and a server conflict never shows success", async () => {
  for (const changedBefore of [true, false]) {
    const { card, contracts, render, mutations, successes, errors } = waitingPanel();
    if (changedBefore) contracts.boardGetRpc = async () => ({ matters: [{ ...card, resolutionToken: "new" }] });
    contracts.boardClearAttentionRpc = async input => {
      mutations.push(input.expectedResolutionToken);
      return { issue: "stale" };
    };
    render()[0].onClearAttention();
    await flush();
    assert.deepEqual(mutations, changedBefore ? [] : ["original"]);
    assert.deepEqual(successes, []);
    assert.deepEqual(errors, [t("boardStale")]);
  }
});

test("switching off an open board unmounts its reader and cancels pending action checks", async () => {
  const { card, contracts, render, preferences, mutations, successes, errors, reads } = waitingPanel();
  const pending = Promise.withResolvers();
  contracts.boardGetRpc = () => pending.promise;
  const [row] = render();
  row.onComplete();
  preferences.enableMatterBoard = false;
  assert.deepEqual(render(), []);
  assert.equal(reads(), 1);
  preferences.enableMatterBoard = true;
  assert.equal(render().length, 2);
  pending.resolve({ matters: [card] });
  await flush();
  row.onClearAttention();
  await flush();
  assert.deepEqual(mutations, []);
  assert.deepEqual(successes, []);
  assert.deepEqual(errors, []);
});

test("resolveMatter uses snapshot effectiveRootAgentId, cross-workspace writes use board workspaceId, and disconnected writes are blocked", async () => {
  const getBoardCalls = [];
  const writeCalls = [];
  const errors = [];
  const successes = [];
  let connectionStatus = "live";
  const localCard = {
    workspaceId: "ws",
    agentId: "lead-local",
    matterId: "m-local",
    title: "Local Lead",
    status: "review",
    agentStatus: "idle",
    turnId: "t-1",
    statusChangedAt: iso(1),
    resolutionToken: "tok-1",
    subagents: [],
    attentions: [],
    createdAt: iso(1),
  };
  const crossWsCard = {
    ...localCard,
    workspaceId: "ws-other",
    agentId: "lead-cross",
    matterId: "m-cross",
    title: "Cross Workspace Lead",
    status: "working",
    agentStatus: "running",
    hasRunningDescendant: true,
  };
  const snapshot = {
    effectiveRootAgentId: "root-1",
    summary: { visibleCount: 2 },
    matters: [localCard, crossWsCard],
  };
  let completedCard = null;
  let cursor = 0;
  const hooks = [];
  const state = initial => {
    const index = cursor++;
    if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
    return [hooks[index], value => { hooks[index] = typeof value === "function" ? value(hooks[index]) : value; }];
  };
  const react = {
    useState: state, useRef: value => state({ current: value })[0], useMemo: fn => fn(),
    useEffect() {}, useLayoutEffect(fn) { fn(); }, memo: fn => fn,
  };
  const boardStoreCalls = [];
  const jsx = (type, props) => ({ type, props });
  const { createMatterBoardPanel } = load("board-panel", "cardRows", {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "../../shared/matter-contracts": {
      boardGetRpc: async input => {
        getBoardCalls.push(input);
        return {
          matters: input.focusedAgentId === "root-1" ? [completedCard ?? localCard] : [],
        };
      },
      boardCompleteMatterRpc: async input => {
        writeCalls.push(["complete", input]);
        completedCard = { ...localCard, status: "done" };
        return { matters: [completedCard] };
      },
      boardSendMessageRpc: async input => {
        writeCalls.push(["send", input]);
        return { ok: true };
      },
      boardStopMatterRpc: async input => {
        writeCalls.push(["stop", input]);
        return { ok: true, stoppedCount: 1 };
      },
      boardArchiveMatterRpc: async input => {
        writeCalls.push(["archive", input]);
        return { matters: [] };
      },
      boardUnarchiveMatterRpc: async input => {
        writeCalls.push(["unarchive", input]);
        return { matters: [] };
      },
    },
    "../icons": { companionIcons: {} },
    "@getpaseo/plugin/client": {
      useRpc: rpc => rpc,
      useTranslation: () => ({ t }),
      // Mobile sheet currently views a different agent (root-2) than snapshot.effectiveRootAgentId (root-1)
      useWorkspaceLayout: (_, select) => select({
        panes: [{ id: "m1", kind: "main", activeTabId: "t-main" }],
        tabs: [
          { id: "t-main", paneId: "m1", panelId: "paseo/agent", params: { agentId: "root-1" } },
          { id: "t-sheet", paneId: null, panelId: "paseo/agent", params: { agentId: "lead-local" } },
        ],
        focusedPaneId: "m1",
        focusedTabId: "t-sheet",
      }),
    },
    "@getpaseo/plugin/client/ui": {
      useToast: () => ({ show: text => successes.push(text), error: text => errors.push(text) }),
    },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "../status/comet-border": { isDarkTheme: () => false },
    "../status/display-prefs": { useSidebarDisplayPrefs: () => ({}) },
    "../ui-kit": { captionStyle() {}, headingStyle() {} },
    "./board-store": {
      useSharedWorkspaceBoard: (...args) => {
        boardStoreCalls.push(args);
        return { snapshot, connectionStatus };
      },
    },
  });

  const Panel = createMatterBoardPanel({ i18n: { t: (_m, key, opts) => t(key, opts) } });
  const renderCards = () => {
    cursor = 0;
    const found = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (node?.props?.card) found.push(node.props);
      else if (node?.props) visit(node.props.children);
    }
    const content = Panel({ workspaceId: "ws", host: { id: "host" }, theme: { colors: {} }, layout: { platform: "android", compact: true } });
    visit(content.type(content.props));
    return new Map(found.map(item => [item.card.agentId, item]));
  };

  const initialCards = renderCards();
  assert.equal(initialCards.get("lead-local").selected, true, "mobile sheet agent highlights matching card");
  assert.deepEqual(boardStoreCalls.at(-1), ["ws", "lead-local", "host"]);
  assert.equal(initialCards.get("lead-cross").connected, true, "cross-workspace descendant card is actionable on parent board");

  // Complete local card: before/after getBoard both use snapshot.effectiveRootAgentId ('root-1'), preventing false boardStale
  initialCards.get("lead-local").onComplete();
  await flush();
  assert.deepEqual(getBoardCalls, [
    { workspaceId: "ws", focusedAgentId: "root-1" },
    { workspaceId: "ws", focusedAgentId: "root-1" },
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(successes, [t("markedDone")]);

  // Cross-workspace card writes route through the board's workspaceId ("ws"), never the foreign card.workspaceId
  writeCalls.length = 0;
  initialCards.get("lead-cross").onPromptChange("cross prompt");
  const crossProps = renderCards().get("lead-cross");
  crossProps.onSendPrompt();
  await flush();
  crossProps.onAdoptRecommendation("Option A");
  await flush();
  crossProps.onStopMatter();
  renderCards().get("lead-cross").onStopMatter();
  await flush();
  crossProps.onUnarchive();
  await flush();
  assert.deepEqual(writeCalls, [
    ["send", { workspaceId: "ws", agentId: "lead-cross", message: "cross prompt" }],
    ["send", { workspaceId: "ws", agentId: "lead-cross", message: t("adoptRecommendationMessage", { recommendation: "Option A" }), matterId: "m-cross", adoptRecommendation: true }],
    ["stop", { workspaceId: "ws", agentId: "lead-cross", matterId: "m-cross", expectedTurns: { "lead-cross": "t-1" } }],
    ["unarchive", { workspaceId: "ws", agentId: "lead-cross", matterId: "m-cross" }],
  ]);

  // Disconnected writes (local and cross-workspace) are blocked at handler layer
  writeCalls.length = 0;
  connectionStatus = "error";
  initialCards.get("lead-local").onPromptChange("offline prompt");
  const offlineCards = renderCards();
  const offlineLocal = offlineCards.get("lead-local");
  assert.equal(offlineCards.get("lead-cross").connected, false);
  offlineLocal.onSendPrompt();
  offlineLocal.onAdoptRecommendation("Option B");
  offlineCards.get("lead-cross").onUnarchive();
  await flush();
  assert.deepEqual(writeCalls, []);
});

test("footer keeps only this host's linked children and opens the actual workspace at both levels", () => {
  const agent = (id, workspaceId, labels, extra = {}) => ({
    id, workspaceId, hostId: "host", ref: { id, hostId: "host" }, status: "running",
    labels, metadata: {}, createdAt: iso(1), provider: "test", title: id, ...extra,
  });
  const agents = [
    agent("lead","other",{"matter.root_agent_id":"root"}),
    agent("worker","third",{"matter.parent_lead_id":"lead"}),
    agent("wrong-host","other",{"matter.root_agent_id":"root"},{hostId:"another"}),
    agent("unrelated","other",{"matter.parent_lead_id":"elsewhere"}),
    agent("helper","other",{"matter.root_agent_id":"root"},{background:true}),
    agent("mismatch","third",{}, {parentAgent:{id:"root",hostId:"another"}}),
  ];
  const calls = [], opened = [];
  const jsx = (type, props) => ({ type, props });
  const ui = load("subagent-tree", "Session, Panel", {
    react: {
      useRef: current => ({ current }), useEffect() {}, useLayoutEffect() {}, useMemo: fn => fn(),
      useState: value => [typeof value === "function" ? value() : value, () => {}],
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@getpaseo/plugin/client": {
      usePaseo: () => ({}), useRpc: () => ({}), useTranslation: () => ({t}),
      useAgents: ({ where, groupBy }) => agents.filter(where).map(a => groupBy
        ? { ...groupBy(a), items: [a.ref] } : a.ref),
    },
    "@getpaseo/plugin/client/ui": { useToast: () => ({}) },
    "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false },
    "./execution-panel-elements": { panelColors: () => ({}) },
    "./board-store": { useSharedWorkspaceBoard: (...args) => { calls.push(args); return {}; } },
    "./open-agent": { openMatterAgentInMainPane: (ws, id) => opened.push([ws, id]) },
  });
  const session = ui.Session({ agentId: "root", host: { id: "host" }, workspaceId: "here",
    client: { workspaceLayout: id => id }, layout: {}, theme: { colors: {} } });
  assert.deepEqual(calls, [["here","root","host"]]);
  const props = session.props.children[1].props;
  assert.deepEqual(props.rows.map(row => [row.id,row.depth,row.workspaceId]), [["lead",1,"other"],["worker",2,"third"]]);
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (node?.props?.row) {
      assert.equal(node.props.readOnly, true);
      assert.equal(props.foreground.has(node.props.row.id), false);
      assert.equal(node.props.send, undefined);
      assert.equal(node.props.stop, undefined);
      node.props.open();
    }
    else if (node?.props) visit(node.props.children);
  }
  visit(ui.Panel(props));
  assert.deepEqual(opened, [["other","lead"],["third","worker"]]);
});

test("board member, approval and error navigation use child workspace even when the member is absent", () => {
  const jsx = (type, props) => ({type, props});
  const { MatterBoardCardView } = load("board-panel", "MatterBoardCardView", {
    react: { memo: fn => fn, useMemo: fn => fn(), useEffect() {}, useLayoutEffect() {}, useRef: current => ({current}), useState: v => [v, () => {}] },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": { StyleSheet: { create: v => v }, Pressable: "Pressable" },
    "@getpaseo/plugin/client": { usePaseo: () => ({}), useAgent: () => null, useTranslation: () => ({ t }) },
    "../status/comet-border": { statusSurfaceColors: () => ({}) },
    "../icons": { companionIcons: {} },
    "./execution-panel-elements": { panelColors: () => ({ marks: {} }) },
  });
  const member = { agentId: "worker", workspaceId: "other", parentAgentId: "lead", title: "worker",
    status: "idle", pendingPermissionCount: 1 };
  const card = { agentId: "lead", workspaceId: "here", title: "Lead", subagents: [member], status: "waiting_user",
    attentions: [{ agentId: "worker", source: "subagent_permission", workspaceId: "other" },
      { agentId: "err", agentTitle: "err", source: "subagent_error", workspaceId: "third" }] };
  const opened = [];
  const view = MatterBoardCardView({ card, expanded: true, connected: true, hostId: "host", theme: { colors: {} },
    promptDraft: "", onOpenAgent: (...args) => opened.push(args) });
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node?.props) return;
    if (node.props.open) {
      assert.equal(node.props.row?.workspaceId ?? node.props.workspaceId, "other");
      if (node.props.id) assert.equal(node.props.connected, false);
      node.props.open();
    } else if (node.type === "Pressable" && node.props.accessibilityLabel === t("openMatter", { title: "err" })) {
      node.props.onPress();
    }
    visit(node.props.children);
  }
  visit(view);
  assert.deepEqual(opened, [["worker","other"],["worker","other"],["err","third"]]);
});

const jsx = (type, props) => ({type, props});
const elements = load("execution-panel-elements", "AgentRow, AgentMetadata, TaskList, Segments, ElapsedTotal", {
  react: { useState: v => [v, () => {}] },
  "react/jsx-runtime": { jsx, jsxs: jsx },
  "react-native": { Platform: { OS: "web", select: o => o.web }, StyleSheet: {create: v => v},
    View: "View", Text: "Text", Pressable: "Pressable" },
  "@getpaseo/plugin/client": { useTranslation: () => ({ t }) },
  "@getpaseo/plugin/client/ui": { Icon: "Icon" },
});
const descendants = node => Array.isArray(node) ? node.flatMap(descendants) :
  node?.props ? [node, ...descendants(node.props.children)] : [];
const colors = { running: "blue", text: "black", muted: "grey", marks: {running:"indigo", permission:"brown"} };

test("folded subtasks render only their segmented rail, even with a live or finished item", () => {
  const tasks = ["completed", "in_progress", "pending"].map((status,i) => ({status,key:i,text:"task-"+i}));
  for (const list of [tasks, tasks.slice(0,1), tasks.slice(1)]) {
    const tree = elements.TaskList({tasks:list,now:0,colors,expanded:false});
    assert.equal(tree.type, elements.Segments);
    assert.equal(tree.props.tones.length, list.length);
    assert.equal(descendants(tree).length, 1);
    assert.equal(JSON.stringify(tree).includes("task-"), false);
    assert.equal(elements.TaskList({tasks:list,now:0,colors,expanded:true}).props.children.length, list.length);
  }
});

test("only the intrinsic title opens an agent, with separate passive metadata and time on either layout", () => {
  const row = {id:"a",title:"Short",tone:"running",depth:2,model:"provider/mini",modeId:"auto"};
  for (const compact of [false,true]) {
    let opened = 0;
    const tree = elements.AgentRow({row,colors,compact,progress:"1/3",elapsed:"23s",open:()=>opened++});
    const nodes = descendants(tree);
    const links = nodes.filter(n => n.props.onPress);
    assert.equal(links.length,1);
    const link = links[0];
    assert.equal(link.type,"Pressable");
    assert.equal(link.props.accessibilityRole,"button");
    assert.equal(link.props.hitSlop,undefined);
    assert.equal(link.props.children({pressed:false}).props.children,row.title);
    assert.equal(Object.assign({},...link.props.style).flex,undefined);
    assert.equal(Object.assign({},...link.props.style).minHeight,compact?24:undefined);
    assert.equal(nodes.filter(n => n.props.text === "23s").length,1);
    const tags = nodes.find(n => n.type === elements.AgentMetadata);
    assert.deepEqual([tags.props.model,tags.props.mode,!!tags.props.wrap],["mini","auto",compact]);
    const metadata = elements.AgentMetadata(tags.props);
    assert.equal(metadata.props.pointerEvents,"none");
    assert.deepEqual(descendants(metadata).filter(n=>n.type==="Icon").map(n=>n.props.name),["Box","Shield"]);
    assert.equal(opened,0);
    link.props.onPress();
    assert.equal(opened,1);
  }
  const action = jsx("allow", {});
  const strip = descendants(elements.AgentRow({ row: {...row,tone:"permission"}, colors, compact:true,
    strip:true, elapsed:"50s", action, open() {}, children:jsx("detail",{}) }));
  assert.equal(strip.filter(n => n.type === elements.AgentMetadata).length,0);
  assert.equal(strip.filter(n => n.type === "allow").length,1);
  assert.equal(strip.filter(n => n.type === "detail").length,1);
  assert.equal(strip.filter(n => n.props.text === "50s").length,1);
  assert.equal(elements.ElapsedTotal({ms:null,whole:true,colors}),null);
  assert.equal(elements.ElapsedTotal({ms:123000,whole:false,colors}).props.children[1].props.text,"2m3s");
});

test("agent timers reserve a stable trailing column across digits, minutes and hours", () => {
  const native = load("execution-panel-elements", "Timer", {
    "react-native": { Platform:{OS:"android", select:o=>o.default}, PixelRatio:{getFontScale:()=>1.5},
      Text:"Text", StyleSheet:{create:v=>v} },
  });
  for (const [ui, scale] of [[elements,1],[native,1.5]]) {
    assert.equal(ui.Timer({text:"",color:"gray"}),null);
    for (const seconds of [0,9,10,59,60,69,70,599,600,3599,3600,36000,360000]) {
      const text=execution.formatCompactElapsed(seconds*1000);
      const timer=ui.Timer({text,color:"blue"});
      const style=Object.assign({},...timer.props.style);
      assert.equal(style.textAlign,"right");
      assert.equal(style.flexShrink,0);
      assert.equal(style.minWidth,48*scale);
      assert.equal(timer.props.children,text);
    }
    const total=ui.Timer({text:"3s",color:"gray",inline:true});
    assert.equal(Object.assign({},...total.props.style).minWidth,undefined);
  }
});

test("compact title and metadata fit four 44pt rows, approvals keep their own touch area", () => {
  const row={id:"a",title:"A",tone:"running",depth:1,model:"mini",modeId:"auto"};
  const tree=elements.AgentRow({row,colors,compact:true,elapsed:"9s",open(){}});
  const [branch, main, extra]=tree.props.children;
  const titleHeight=Object.assign({},...main.props.style).minHeight;
  const meta=descendants(elements.AgentMetadata(extra.props.children[0].props));
  const textStyle=Object.assign({},...meta.find(n=>n.type==="Text").props.style);
  assert.equal(branch.props.height,titleHeight);
  assert.equal(titleHeight + textStyle.lineHeight + Object.assign({},...extra.props.style).paddingBottom,44);
  assert.equal(elements.compactAgentRowHeight,44);
  const action=elements.Action({label:"Allow",color:"orange",onPress(){}});
  assert.equal(Object.assign({},...action.props.style({pressed:false})).minHeight,44);
  const strip=elements.AgentRow({row,colors,compact:true,strip:true,action,elapsed:"9s",open(){}});
  assert.equal(Object.assign({},...strip.props.children[1].props.style).minHeight,44);
});

test("a successful group folds once, can reopen, and does not force another completed group open", () => {
  let value;
  const {useGroupExpansion}=load("subagent-tree","useGroupExpansion",{
    react:{useState:()=>[value,v=>{value=v}]},
  });
  assert.equal(useGroupExpansion(null,true)[0],true);
  useGroupExpansion(null,true)[1]();
  assert.equal(useGroupExpansion(null,true)[0],false);
  useGroupExpansion(null,true)[1]();
  assert.equal(useGroupExpansion("batch1",true)[0],false);
  useGroupExpansion("batch1",true)[1]();
  assert.equal(useGroupExpansion("batch1",true)[0],true);
  assert.equal(useGroupExpansion("batch2",true)[0],false);
  assert.equal(useGroupExpansion(null,true)[0],true);
});

test("board members keep the same clock while waiting and after resuming, then freeze on completion", () => {
  const start=Date.parse(iso(1));
  const member={agentId:"w",title:"Worker",parentAgentId:"p",workspaceId:"ws",turnId:"first",
    turnStartedAt:iso(1),model:"test",modeId:"full-access",status:"running"};
  const rows=(changes,previous)=>panel.cardRows({agentId:"p",workspaceId:"ws",attentions:[],
    subagents:[{...member,...changes}]},t,previous);
  const running=rows({});
  const pending=rows({pendingPermissionCount:1,turnStartedAt:null},running);
  const resumed=rows({turnStartedAt:iso(2)},pending);
  const done=rows({status:"idle",turnEndedAt:iso(3),turnOutcome:"completed"},resumed);
  assert.equal(pending[0].tone,"permission");
  assert.equal(resumed[0].turnStartedAtMs,start);
  assert.equal(resumed[0].modeId,"full-access");
  assert.equal(execution.rowElapsedMs(done[0],Date.parse(iso(10))),Date.parse(iso(3))-start);
  assert.equal(rows({status:"idle",turnOutcome:"canceled"},resumed)[0].tone,"stopped");
});

test("batch cards correct an old longest-member header using the actual member intervals", () => {
  const {BatchTreeCard} = load("completion-card","BatchTreeCard", {
    react: { useState: v => [v, () => {}] },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": { StyleSheet: {create: v => v}, View:"View",Text:"Text",Pressable:"Pressable" },
    "../../shared/matter-timing": timing,
    "@getpaseo/plugin/client": {useTranslation:()=>({t})},
    "../status/comet-border": { isDarkTheme:()=>false },
    "./execution-panel-elements": { panelColors:()=>colors },
    "../icons": { companionIcons:{} },
  });
  const entries = [
    {agentId:"b",outcome:"completed",finishedAt:"2026-01-04T12:02:41Z",durationMs:107000},
    {agentId:"a",outcome:"completed",finishedAt:"2026-01-04T12:01:50Z",durationMs:110000},
  ];
  const tree = BatchTreeCard({ entries, data:{batchId:"batch",durationMs:110000},theme:{colors:{}} });
  const labels = descendants(tree).filter(n=>n.type==="Text").map(n=>n.props.children);
  assert.ok(labels.includes("2m41s"));
  assert.equal(labels.some(text => typeof text === "string" && text.includes("2/2")), false);
});

test("completion cards show one short result at a time and only a title navigates", () => {
  const state=[],opened=[];
  let cursor=0;
  const { BatchTreeCard }=load("completion-card","BatchTreeCard",{
    react:{useState:initial=>{
      const i=cursor++;
      if(!(i in state))state[i]=initial;
      return [state[i],v=>{state[i]=typeof v==="function"?v(state[i]):v}];
    }},
    "react/jsx-runtime":{jsx,jsxs:jsx},
    "react-native":{StyleSheet:{create:v=>v},View:"View",Text:"Text",Pressable:"Pressable"},
    "@getpaseo/plugin/client":{useTranslation:()=>({t:translator("zh-CN")})},
    "../status/comet-border":{isDarkTheme:()=>false},
    "./execution-panel-elements":{panelColors:()=>colors,AgentMetadata:"Meta"},
    "./open-agent":{openMatterAgentInMainPane:(ws,id)=>opened.push([ws,id])},
    "../icons":{companionIcons:{}},
  });
  const entries=["A","B"].map(agentId=>({agentId,workspaceId:"other",title:"设计 "+agentId,
    provider:"codex",model:"gpt",outcome:"completed",headline:"旧标题",finishedAt:iso(1),
    excerpt:"## 标题\n**1. 设计立场**\n\n只显示结论 "+agentId+"。\n| 表头 | 表格 |\n| --- | --- |"}));
  const render=(compact=false,legacy=false)=>{
    cursor=0;
    return descendants(BatchTreeCard({entries,compact,theme:{colors:{}},
      client:{workspaceLayout:ws=>ws},data:legacy?entries[0]:{entries,batchId:"id"}}));
  };
  const press=(id)=>render().find(n=>n.props.testID===id).props.onPress();
  const digest=(compact)=>render(compact).filter(n=>n.props.selectable);
  assert.equal(render().filter(n=>n.props.onPress).length,2);
  assert.equal(render().some(n=>typeof n.props.testID==="string" && n.props.testID.startsWith("matter-result-")),false);
  press("matter-batch-toggle");
  assert.equal(digest().length,0);
  press("matter-result-summary-A");
  assert.equal(digest()[0].props.children,"只显示结论 A。");
  assert.equal(digest()[0].props.numberOfLines,2);
  press("matter-result-summary-B");
  assert.deepEqual(digest(true).map(n=>n.props.children),["只显示结论 B。"]);
  assert.equal(digest(true)[0].props.numberOfLines,3);
  assert.deepEqual(opened,[]);
  press("matter-result-title-B");
  assert.deepEqual(opened,[["other","B"]]);
  press("matter-result-summary-B");
  assert.equal(digest().length,0);
  state.length=0;
  entries[0].outcome="failed";
  entries[0].headline="**无法读取清单**";
  assert.equal(digest()[0].props.children,"无法读取清单");
  entries.length=1;
  entries[0].outcome="completed";
  state.length=0;
  assert.equal(render(true,true).find(n=>n.props.selectable).props.children,"只显示结论 A。");
});
