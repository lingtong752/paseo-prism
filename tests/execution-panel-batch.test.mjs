import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import * as execution from "../client/matter/execution-panel-model.ts";
import * as generated from "../client/matter/generated-message.ts";
import * as model from "../client/matter/model.ts";
import * as timing from "../shared/matter-timing.ts";

const { sessionBatch } = execution;
const baseMs = Date.parse("2026-12-24T12:00:00Z");
const emptyBatch = () => ({ rows: [], prior: new Set() });

function makeAgent(id, parentId, tone, offsetMs, extra = {}) {
  return {
    id,
    parentId,
    workspaceId: "ws-main",
    title: id,
    tone,
    createdAtMs: baseMs + offsetMs,
    turnStartedAtMs: baseMs + offsetMs,
    observedAtMs: baseMs + offsetMs,
    ...extra,
  };
}

function loadSubagentTreeSession(hooks, agentStore, timelineStore) {
  const source = readFileSync(new URL("../client/matter/subagent-tree.tsx", import.meta.url), "utf8");
  const jsx = (type, props, key) => ({ type, props, key });
  const modules = {
    "./model": model,
    "./execution-panel-model": execution,
    "./generated-message": generated,
    "../../shared/matter-timing": timing,
    react: hooks,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { StyleSheet: { create: value => value }, View: "View", Text: "Text" },
    "@getpaseo/plugin/client": {
      usePaseo: () => ({ agents: { ref: () => ({ timeline: {} }) } }),
      useTranslation: () => ({ t: key => key }),
      useAgents: ({ where, groupBy }) =>
        agentStore.agents
          .filter(where)
          .map(agent => (groupBy ? { ...groupBy(agent), items: [agent.ref] } : agent.ref)),
    },
    "@getpaseo/plugin/client/ui": {
      ScrollView: "ScrollView",
      useToast: () => ({ show() {}, error() {} }),
    },
    "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true, enableSubagentTree: true }) },
    "./board-store": {
      useSharedWorkspaceBoard: () => ({ snapshot: { matters: agentStore.cards }, driver: null }),
    },
    "./execution-panel-elements": {
      panelColors: () => ({}),
      compactAgentRowHeight: 44,
    },
    "./execution-timeline": {
      createChildSampler: () => ({ request() {}, dispose() {} }),
      observeSubtasks: (_timeline, setTasks) => {
        timelineStore.setTasks = setTasks;
        return () => {};
      },
    },
    "./messages": { matterMessages: {} },
    "./open-agent": { openMatterAgentInMainPane() {} },
  };
  const { outputText } = ts.transpileModule(source + "\nexport { Session, Panel };", {
    fileName: "subagent-tree.tsx",
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, id => modules[id] ?? {});
  return exports;
}

test("0/2 running survives main-session interjection boundary change and keeps completed sibling as 1/2", () => {
  const workerOne = makeAgent("p1b", "root", "running", 1000, { turnId: "t-p1b", turnBatchId: "batch-1" });
  const workerTwo = makeAgent("p2", "root", "running", 1200, { turnId: "t-p2", turnBatchId: "batch-1" });

  let batch = sessionBatch("root", [workerOne, workerTwo], emptyBatch(), "turn-1", baseMs);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["p1b", "running"], ["p2", "running"]]);
  const initialKey = batch.batchKey;
  assert.ok(initialKey);

  batch = sessionBatch("root", [workerOne, workerTwo], batch, "turn-2", baseMs + 5000);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["p1b", "running"], ["p2", "running"]]);
  assert.equal(batch.batchKey, initialKey);

  const workerTwoDone = { ...workerTwo, tone: "done", turnEndedAtMs: baseMs + 4200 };
  batch = sessionBatch("root", [workerOne, workerTwoDone], batch, "turn-2", baseMs + 5000);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["p1b", "running"], ["p2", "done"]]);
  assert.equal(batch.batchKey, initialKey);

  batch = sessionBatch("root", [workerOne, workerTwoDone], batch, "turn-3", baseMs + 9000);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["p1b", "running"], ["p2", "done"]]);
  assert.equal(batch.batchKey, initialKey);
});

test("1/2 dynamically adds a 3rd subagent across boundaries and turnBatchIds through 1/3 -> 2/3 -> 3/3 and clears on next turn", () => {
  const first = makeAgent("p1", "root", "running", 1000, { turnId: "t-1", turnBatchId: "batch-a" });
  const second = makeAgent("p2", "root", "running", 1100, { turnId: "t-2", turnBatchId: "batch-a" });
  const secondDone = { ...second, tone: "done", turnEndedAtMs: baseMs + 3000 };

  let batch = sessionBatch("root", [first, second], emptyBatch(), "turn-1", baseMs);
  const cycleKey = batch.batchKey;
  batch = sessionBatch("root", [first, secondDone], batch, "turn-1", baseMs);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["p1", "running"], ["p2", "done"]]);

  const third = makeAgent("p3", "root", "running", 600_000, { turnId: "t-3", turnBatchId: "batch-b" });
  batch = sessionBatch("root", [first, secondDone, third], batch, "turn-2", baseMs + 590_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["p1", "running"], ["p2", "done"], ["p3", "running"]],
  );
  assert.equal(batch.batchKey, cycleKey);

  const firstDone = { ...first, tone: "done", turnEndedAtMs: baseMs + 610_000 };
  batch = sessionBatch("root", [firstDone, secondDone, third], batch, "turn-3", baseMs + 620_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["p1", "done"], ["p2", "done"], ["p3", "running"]],
  );
  assert.equal(batch.batchKey, cycleKey);

  const thirdDone = { ...third, tone: "done", turnEndedAtMs: baseMs + 640_000 };
  batch = sessionBatch("root", [firstDone, secondDone, thirdDone], batch, "turn-3", baseMs + 620_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["p1", "done"], ["p2", "done"], ["p3", "done"]],
  );
  assert.equal(batch.batchKey, cycleKey);

  batch = sessionBatch("root", [firstDone, secondDone, thirdDone], batch, "turn-3", baseMs + 620_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["p1", "done"], ["p2", "done"], ["p3", "done"]],
  );
  assert.equal(batch.batchKey, cycleKey);

  const nextTurn = sessionBatch("root", [firstDone, secondDone, thirdDone], batch, "turn-4", baseMs + 650_000);
  assert.deepEqual(nextTurn.rows, []);
  assert.notEqual(nextTurn.batchKey, cycleKey);

  const freshWorker = makeAgent("p4", "root", "running", 660_000, { turnId: "t-4", turnBatchId: "batch-c" });
  const freshBatch = sessionBatch("root", [firstDone, secondDone, thirdDone, freshWorker], batch, "turn-4", baseMs + 650_000);
  assert.deepEqual(freshBatch.rows.map(row => [row.id, row.tone]), [["p4", "running"]]);
  assert.notEqual(freshBatch.batchKey, cycleKey);
});

test("simultaneous final settlement on a boundary advance keeps the completed batch until the next turn", () => {
  const first = makeAgent("p1", "root", "done", 1000, { turnId: "t-1", turnEndedAtMs: baseMs + 2000 });
  const second = makeAgent("p2", "root", "running", 1200, { turnId: "t-2" });

  let batch = sessionBatch("root", [{ ...first, tone: "running", turnEndedAtMs: undefined }, second], emptyBatch(), "turn-1", baseMs);
  const cycleKey = batch.batchKey;
  batch = sessionBatch("root", [first, second], batch, "turn-1", baseMs);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["p1", "done"], ["p2", "running"]]);

  const secondDone = { ...second, tone: "done", turnEndedAtMs: baseMs + 3900 };
  batch = sessionBatch("root", [first, secondDone], batch, "turn-2", baseMs + 4000);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["p1", "done"], ["p2", "done"]]);
  assert.equal(batch.batchKey, cycleKey);

  const cleared = sessionBatch("root", [first, secondDone], batch, "turn-3", baseMs + 8000);
  assert.deepEqual(cleared.rows, []);
  assert.notEqual(cleared.batchKey, cycleKey);
});

test("error, stopped, archived and nested L1->L2 siblings preserve hierarchy across boundaries and exit cleanly", () => {
  const leadOne = makeAgent("l1-a", "root", "running", 1000, { turnId: "t-l1a", turnBatchId: "b-root" });
  const leadTwo = makeAgent("l1-b", "root", "running", 1100, { turnId: "t-l1b", turnBatchId: "b-root" });
  const leadThree = makeAgent("l1-c", "root", "running", 1200, { turnId: "t-l1c", turnBatchId: "b-root" });
  const childDone = makeAgent("l2-1", "l1-a", "running", 1300, { turnId: "t-l21", turnBatchId: "b-nested" });
  const childLive = makeAgent("l2-2", "l1-a", "permission", 1400, { turnId: "t-l22", turnBatchId: "b-nested" });

  let batch = sessionBatch("root", [leadOne, leadTwo, leadThree, childDone, childLive], emptyBatch(), "turn-1", baseMs);
  const cycleKey = batch.batchKey;

  const leadOneDone = { ...leadOne, tone: "done", turnEndedAtMs: baseMs + 2000 };
  const leadTwoErrored = { ...leadTwo, tone: "error", turnEndedAtMs: baseMs + 2200 };
  const leadThreeStopped = { ...leadThree, tone: "stopped", turnEndedAtMs: baseMs + 2300 };
  const childOneDone = { ...childDone, tone: "done", turnEndedAtMs: baseMs + 2400 };

  batch = sessionBatch(
    "root",
    [leadOneDone, leadTwoErrored, leadThreeStopped, childOneDone, childLive],
    batch,
    "turn-2",
    baseMs + 5000,
  );
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.depth, row.tone]),
    [
      ["l1-a", 1, "done"],
      ["l2-1", 2, "done"],
      ["l2-2", 2, "permission"],
      ["l1-b", 1, "error"],
      ["l1-c", 1, "stopped"],
    ],
  );
  assert.equal(batch.batchKey, cycleKey);

  const leadThreeArchived = { ...leadThreeStopped, archived: true };
  const childLiveDone = { ...childLive, tone: "done", turnEndedAtMs: baseMs + 6000 };
  batch = sessionBatch(
    "root",
    [leadOneDone, leadTwoErrored, leadThreeArchived, childOneDone, childLiveDone],
    batch,
    "turn-2",
    baseMs + 5000,
  );
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.depth, row.tone]),
    [
      ["l1-a", 1, "done"],
      ["l2-1", 2, "done"],
      ["l2-2", 2, "done"],
      ["l1-b", 1, "error"],
    ],
  );
  assert.equal(batch.batchKey, cycleKey);

  const nextTurn = sessionBatch(
    "root",
    [leadOneDone, leadTwoErrored, leadThreeArchived, childOneDone, childLiveDone],
    batch,
    "turn-3",
    baseMs + 9000,
  );
  assert.deepEqual(nextTurn.rows, []);
  assert.notEqual(nextTurn.batchKey, cycleKey);
});

test("Session keeps Panel mount key stable across interjection boundaries and resets on a new unrelated turn", () => {
  const stateSlots = [];
  let cursor = 0;
  const layoutEffects = [];
  const effects = [];
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in stateSlots)) stateSlots[index] = typeof initial === "function" ? initial() : initial;
      return [
        stateSlots[index],
        value => {
          stateSlots[index] = typeof value === "function" ? value(stateSlots[index]) : value;
        },
      ];
    },
    useRef(initial) {
      return hooks.useState({ current: initial })[0];
    },
    useMemo(factory) {
      return factory();
    },
    useEffect(fn) {
      effects.push(fn);
    },
    useLayoutEffect(fn) {
      layoutEffects.push(fn);
    },
  };
  const makeSnapshot = (id, status, createdOffsetMs) => ({
    id,
    workspaceId: "ws-main",
    hostId: "host-1",
    ref: { id, hostId: "host-1" },
    status,
    labels: { "matter.parent_lead_id": "root" },
    metadata: {},
    createdAt: new Date(baseMs + createdOffsetMs).toISOString(),
    provider: "codex",
    model: "gpt",
    currentModeId: "auto",
    title: id,
  });
  const agentStore = {
    agents: [makeSnapshot("p1", "running", 1000), makeSnapshot("p2", "running", 1200)],
    cards: [
      {
        agentId: "p1",
        workspaceId: "ws-main",
        parentAgentId: "root",
        title: "p1",
        turnId: "t-1",
        turnBatchId: "b-1",
        turnStartedAt: new Date(baseMs + 1000).toISOString(),
        attentions: [],
        subagents: [],
      },
      {
        agentId: "p2",
        workspaceId: "ws-main",
        parentAgentId: "root",
        title: "p2",
        turnId: "t-2",
        turnBatchId: "b-1",
        turnStartedAt: new Date(baseMs + 1200).toISOString(),
        attentions: [],
        subagents: [],
      },
    ],
  };
  const timelineStore = { setTasks: null };
  const { Session, Panel } = loadSubagentTreeSession(hooks, agentStore, timelineStore);
  const renderSession = () => {
    cursor = 0;
    layoutEffects.length = 0;
    effects.length = 0;
    const tree = Session({
      agentId: "root",
      host: { id: "host-1" },
      workspaceId: "ws-main",
      selfRef: { id: "root", hostId: "host-1" },
      selfTitle: "Main",
      client: { workspaceLayout: id => id },
      layout: { compact: false },
      theme: { colors: {} },
    });
    for (const run of layoutEffects) run();
    for (const run of effects) run();
    return tree;
  };
  const panelNode = tree => tree?.props?.children?.find(child => child?.type === Panel) ?? null;

  renderSession();
  timelineStore.setTasks({
    tasks: [],
    doneCount: 0,
    hasUnfinished: false,
    tracker: { tasks: [], timestamp: baseMs, boundary: "turn-1", boundaryAtMs: baseMs },
  });
  const firstPanel = panelNode(renderSession());
  assert.ok(firstPanel);
  assert.deepEqual(firstPanel.props.rows.map(row => [row.id, row.tone]), [["p1", "running"], ["p2", "running"]]);
  const stableKey = firstPanel.key;

  timelineStore.setTasks({
    tasks: [],
    doneCount: 0,
    hasUnfinished: false,
    tracker: { tasks: [], timestamp: baseMs + 5000, boundary: "turn-2", boundaryAtMs: baseMs + 5000 },
  });
  agentStore.agents = [makeSnapshot("p1", "running", 1000), makeSnapshot("p2", "idle", 1200)];
  agentStore.cards[1] = { ...agentStore.cards[1], turnEndedAt: new Date(baseMs + 4000).toISOString(), turnOutcome: "completed" };
  const midPanel = panelNode(renderSession());
  assert.equal(midPanel.key, stableKey);
  assert.deepEqual(midPanel.props.rows.map(row => [row.id, row.tone]), [["p1", "running"], ["p2", "done"]]);

  agentStore.agents = [makeSnapshot("p1", "idle", 1000), makeSnapshot("p2", "idle", 1200)];
  agentStore.cards[0] = { ...agentStore.cards[0], turnEndedAt: new Date(baseMs + 6000).toISOString(), turnOutcome: "completed" };
  const settledPanel = panelNode(renderSession());
  assert.equal(settledPanel.key, stableKey);
  assert.deepEqual(settledPanel.props.rows.map(row => [row.id, row.tone]), [["p1", "done"], ["p2", "done"]]);

  timelineStore.setTasks({
    tasks: [{ key: "id:new-task", text: "New turn task", status: "in_progress", startedAtMs: baseMs + 9000, completedAtMs: null, elapsedMs: 0 }],
    doneCount: 0,
    hasUnfinished: true,
    tracker: { tasks: [], timestamp: baseMs + 9000, boundary: "turn-3", boundaryAtMs: baseMs + 9000 },
  });
  const nextTurnPanel = panelNode(renderSession());
  assert.ok(nextTurnPanel);
  assert.deepEqual(nextTurnPanel.props.rows, []);
  assert.notEqual(nextTurnPanel.key, stableKey);
});
