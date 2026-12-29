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

test("2-layer open matter dynamically appends across 3 serial waves, new boundaries and 10-minute gaps without resetting batchKey", () => {
  const matter = { matterId: "m-multi", matterTitle: "Prism 多波次事项", matterOpen: true };
  const w1 = makeAgent("w1", "root", "running", 1000, { turnId: "t-w1", turnBatchId: "wave-1", ...matter });
  const w2 = makeAgent("w2", "root", "running", 1200, { turnId: "t-w2", turnBatchId: "wave-1", ...matter });

  // Wave 1: 0/2 -> 2/2
  let batch = sessionBatch("root", [w1, w2], emptyBatch(), "turn-1", baseMs);
  const stableKey = batch.batchKey;
  assert.ok(stableKey);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["w1", "running"], ["w2", "running"]]);

  const w1Done = { ...w1, tone: "done", turnEndedAtMs: baseMs + 5000 };
  const w2Done = { ...w2, tone: "done", turnEndedAtMs: baseMs + 6000 };
  batch = sessionBatch("root", [w1Done, w2Done], batch, "turn-1", baseMs);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["w1", "done"], ["w2", "done"]]);
  assert.equal(batch.batchKey, stableKey);

  // Wave 2: 10 minutes later on a new turn boundary -> 2/3 -> 3/3
  const w3 = makeAgent("w3", "root", "running", 600_000, { turnId: "t-w3", turnBatchId: "wave-2", ...matter });
  batch = sessionBatch("root", [w1Done, w2Done, w3], batch, "turn-2", baseMs + 595_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["w1", "done"], ["w2", "done"], ["w3", "running"]],
  );
  assert.equal(batch.batchKey, stableKey);

  const w3Done = { ...w3, tone: "done", turnEndedAtMs: baseMs + 610_000 };
  batch = sessionBatch("root", [w1Done, w2Done, w3Done], batch, "turn-2", baseMs + 595_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["w1", "done"], ["w2", "done"], ["w3", "done"]],
  );
  assert.equal(batch.batchKey, stableKey);

  // Wave 3: another 12 minutes later on turn-3 -> 3/4 -> 4/4
  const w4 = makeAgent("w4", "root", "running", 1_320_000, { turnId: "t-w4", turnBatchId: "wave-3", ...matter });
  batch = sessionBatch("root", [w1Done, w2Done, w3Done, w4], batch, "turn-3", baseMs + 1_315_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["w1", "done"], ["w2", "done"], ["w3", "done"], ["w4", "running"]],
  );
  assert.equal(batch.batchKey, stableKey);

  const w4Done = { ...w4, tone: "done", turnEndedAtMs: baseMs + 1_330_000 };
  batch = sessionBatch("root", [w1Done, w2Done, w3Done, w4Done], batch, "turn-3", baseMs + 1_315_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["w1", "done"], ["w2", "done"], ["w3", "done"], ["w4", "done"]],
  );
  assert.equal(batch.batchKey, stableKey);
});

test("cold mount / refresh recovers earlier finished waves of the same open matter without pulling unrelated agents", () => {
  const openMatter = { matterId: "m-cold", matterOpen: true };
  const w1Done = makeAgent("w1", "root", "done", 1000, {
    turnId: "t-1", turnBatchId: "wave-1", turnEndedAtMs: baseMs + 4000, ...openMatter,
  });
  const w2Done = makeAgent("w2", "root", "done", 1500, {
    turnId: "t-2", turnBatchId: "wave-1", turnEndedAtMs: baseMs + 5000, ...openMatter,
  });
  const archivedSameMatter = makeAgent("w-arch", "root", "done", 1800, {
    turnId: "t-arch", turnBatchId: "wave-0", turnEndedAtMs: baseMs + 3000, archived: true, ...openMatter,
  });
  const otherMatter = makeAgent("other-m", "root", "done", 598_000, {
    turnId: "t-other", turnBatchId: "wave-x", turnEndedAtMs: baseMs + 599_000, matterId: "m-other", matterOpen: true,
  });
  const standaloneOld = makeAgent("solo-old", "root", "done", 598_500, {
    turnId: "t-solo", turnBatchId: "wave-s", turnEndedAtMs: baseMs + 599_500,
  });
  const w3Running = makeAgent("w3", "root", "running", 600_000, {
    turnId: "t-3", turnBatchId: "wave-2", ...openMatter,
  });

  // Cold mount while wave 2 is running -> 2/3
  const liveCold = sessionBatch(
    "root",
    [w1Done, w2Done, archivedSameMatter, otherMatter, standaloneOld, w3Running],
    emptyBatch(),
    "turn-2",
    baseMs + 595_000,
  );
  assert.deepEqual(
    liveCold.rows.map(row => [row.id, row.tone]),
    [["w1", "done"], ["w2", "done"], ["w3", "running"]],
  );

  // Cold mount after wave 2 already finished inside current turn window -> 3/3
  const w3Done = { ...w3Running, tone: "done", turnEndedAtMs: baseMs + 605_000 };
  const finishedCold = sessionBatch(
    "root",
    [w1Done, w2Done, archivedSameMatter, otherMatter, standaloneOld, w3Done],
    emptyBatch(),
    "turn-2",
    baseMs + 595_000,
  );
  assert.deepEqual(
    finishedCold.rows.map(row => [row.id, row.tone]),
    [["w1", "done"], ["w2", "done"], ["w3", "done"]],
  );
});

test("switching to a new matterId or closing the prior matter resets cleanly without task bleeding", () => {
  const m1Open = { matterId: "m-1", matterOpen: true };
  const w1 = makeAgent("w1", "root", "running", 1000, { turnId: "t-1", turnBatchId: "b-1", ...m1Open });
  const w2 = makeAgent("w2", "root", "running", 1200, { turnId: "t-2", turnBatchId: "b-1", ...m1Open });
  let batch = sessionBatch("root", [w1, w2], emptyBatch(), "turn-1", baseMs);
  const key1 = batch.batchKey;
  const w1Done = { ...w1, tone: "done", turnEndedAtMs: baseMs + 4000 };
  const w2Done = { ...w2, tone: "done", turnEndedAtMs: baseMs + 5000 };
  batch = sessionBatch("root", [w1Done, w2Done], batch, "turn-1", baseMs);

  // Case A: switch to new matterId m-2 (even within 10s, well inside 180s window)
  const wNewMatter = makeAgent("m2-w1", "root", "running", 10_000, {
    turnId: "t-m2", turnBatchId: "b-m2", matterId: "m-2", matterOpen: true,
  });
  const switched = sessionBatch("root", [w1Done, w2Done, wNewMatter], batch, "turn-2", baseMs + 9000);
  assert.deepEqual(switched.rows.map(row => [row.id, row.tone]), [["m2-w1", "running"]]);
  assert.notEqual(switched.batchKey, key1);

  // Case B: prior matter becomes done (matterOpen: false) and a new worker reuses m-1
  const w1Closed = { ...w1Done, matterOpen: false };
  const w2Closed = { ...w2Done, matterOpen: false };
  const wReusedClosed = makeAgent("w3", "root", "running", 12_000, {
    turnId: "t-3", turnBatchId: "b-3", matterId: "m-1", matterOpen: false,
  });
  const closedNext = sessionBatch("root", [w1Closed, w2Closed, wReusedClosed], batch, "turn-2", baseMs + 11_000);
  assert.deepEqual(closedNext.rows.map(row => [row.id, row.tone]), [["w3", "running"]]);
  assert.notEqual(closedNext.batchKey, key1);

  // Case C: previous rows already observed matterOpen: false -> does not continue even if new worker has matterOpen: true
  const settledClosed = sessionBatch("root", [w1Closed, w2Closed], batch, "turn-1", baseMs);
  const wReopened = makeAgent("w4", "root", "running", 14_000, {
    turnId: "t-4", turnBatchId: "b-4", matterId: "m-1", matterOpen: true,
  });
  const reopenedNext = sessionBatch("root", [w1Done, w2Done, wReopened], settledClosed, "turn-2", baseMs + 13_000);
  assert.deepEqual(reopenedNext.rows.map(row => [row.id, row.tone]), [["w4", "running"]]);
  assert.notEqual(reopenedNext.batchKey, settledClosed.batchKey);
});

test("standalone subagents without matterId keep original single-wave reset behavior", () => {
  const a = makeAgent("solo-1", "root", "running", 1000, { turnId: "t-1", turnBatchId: "b-1" });
  const b = makeAgent("solo-2", "root", "running", 1200, { turnId: "t-2", turnBatchId: "b-1" });
  let batch = sessionBatch("root", [a, b], emptyBatch(), "turn-1", baseMs);
  const key1 = batch.batchKey;

  const aDone = { ...a, tone: "done", turnEndedAtMs: baseMs + 4000 };
  const bDone = { ...b, tone: "done", turnEndedAtMs: baseMs + 5000 };
  batch = sessionBatch("root", [aDone, bDone], batch, "turn-1", baseMs);
  assert.deepEqual(batch.rows.map(row => [row.id, row.tone]), [["solo-1", "done"], ["solo-2", "done"]]);

  // Even in the same turn or next turn, a brand-new standalone worker resets the card
  const c = makeAgent("solo-3", "root", "running", 8000, { turnId: "t-3", turnBatchId: "b-2" });
  const sameTurnReset = sessionBatch("root", [aDone, bDone, c], batch, "turn-1", baseMs);
  assert.deepEqual(sameTurnReset.rows.map(row => [row.id, row.tone]), [["solo-3", "running"]]);
  assert.notEqual(sameTurnReset.batchKey, key1);

  const nextTurnReset = sessionBatch("root", [aDone, bDone, c], batch, "turn-2", baseMs + 7000);
  assert.deepEqual(nextTurnReset.rows.map(row => [row.id, row.tone]), [["solo-3", "running"]]);
  assert.notEqual(nextTurnReset.batchKey, key1);
});

test("fast-completing short batch appends when sharing an open matterId and replaces when different or closed", () => {
  const m1Open = { matterId: "m-fast", matterOpen: true };
  const w1 = makeAgent("w1", "root", "running", 1000, { turnId: "t-1", turnBatchId: "b-1", ...m1Open });
  const w2 = makeAgent("w2", "root", "running", 1200, { turnId: "t-2", turnBatchId: "b-1", ...m1Open });
  let batch = sessionBatch("root", [w1, w2], emptyBatch(), "turn-1", baseMs);
  const stableKey = batch.batchKey;
  const w1Done = { ...w1, tone: "done", turnEndedAtMs: baseMs + 4000 };
  const w2Done = { ...w2, tone: "done", turnEndedAtMs: baseMs + 5000 };
  batch = sessionBatch("root", [w1Done, w2Done], batch, "turn-1", baseMs);

  // Same-boundary fast wave 2 completes before being observed live -> appends 2/2 -> 3/3
  const w3Fast = makeAgent("w3", "root", "done", 9000, {
    turnId: "t-3", turnBatchId: "b-2", turnStartedAtMs: baseMs + 9000, turnEndedAtMs: baseMs + 10_000, ...m1Open,
  });
  batch = sessionBatch("root", [w1Done, w2Done, w3Fast], batch, "turn-1", baseMs);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["w1", "done"], ["w2", "done"], ["w3", "done"]],
  );
  assert.equal(batch.batchKey, stableKey);

  // Next-boundary fast wave 3 completes before being observed live -> appends 3/3 -> 4/4
  const w4Fast = makeAgent("w4", "root", "done", 605_000, {
    turnId: "t-4", turnBatchId: "b-3", turnStartedAtMs: baseMs + 605_000, turnEndedAtMs: baseMs + 606_000, ...m1Open,
  });
  batch = sessionBatch("root", [w1Done, w2Done, w3Fast, w4Fast], batch, "turn-2", baseMs + 600_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["w1", "done"], ["w2", "done"], ["w3", "done"], ["w4", "done"]],
  );
  assert.equal(batch.batchKey, stableKey);

  // Fast short batch belonging to a different matter replaces and advances batchKey
  const otherFast = makeAgent("other-1", "root", "done", 615_000, {
    turnId: "t-o1", turnBatchId: "b-other", turnStartedAtMs: baseMs + 615_000, turnEndedAtMs: baseMs + 616_000,
    matterId: "m-other", matterOpen: true,
  });
  const replaced = sessionBatch("root", [w1Done, w2Done, w3Fast, w4Fast, otherFast], batch, "turn-2", baseMs + 600_000);
  assert.deepEqual(replaced.rows.map(row => [row.id, row.tone]), [["other-1", "done"]]);
  assert.notEqual(replaced.batchKey, stableKey);
});

test("Session derives matterOpen from MatterCard lifecycle, appends multi-wave workers, and resets once matter is done", () => {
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
  const makeSnapshot = (id, status, createdOffsetMs, matterId) => ({
    id,
    workspaceId: "ws-main",
    hostId: "host-1",
    ref: { id, hostId: "host-1" },
    status,
    labels: {
      "matter.parent_lead_id": "root",
      ...(matterId ? { "matter.id": matterId } : {}),
    },
    metadata: {},
    createdAt: new Date(baseMs + createdOffsetMs).toISOString(),
    provider: "codex",
    model: "gpt",
    currentModeId: "auto",
    title: id,
  });
  const agentStore = {
    agents: [
      makeSnapshot("w1", "running", 1000, "m-live"),
      makeSnapshot("w2", "running", 1200, "m-live"),
    ],
    // Start with empty cards to verify snapshot-loading grace period (matterOpen: true)
    cards: [],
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
  const wave1Panel = panelNode(renderSession());
  assert.ok(wave1Panel);
  assert.deepEqual(wave1Panel.props.rows.map(row => [row.id, row.tone, row.matterOpen]), [
    ["w1", "running", true],
    ["w2", "running", true],
  ]);
  const stableKey = wave1Panel.key;

  // Wave 1 settles, board card arrives in review (still open)
  agentStore.agents = [
    makeSnapshot("w1", "idle", 1000, "m-live"),
    makeSnapshot("w2", "idle", 1200, "m-live"),
  ];
  agentStore.cards = [
    {
      matterId: "m-live",
      agentId: "w1",
      workspaceId: "ws-main",
      parentAgentId: "root",
      title: "多波次事项",
      status: "review",
      archived: false,
      hidden: false,
      paseoArchived: false,
      attentions: [],
      subagents: [
        { agentId: "w1", status: "idle", turnId: "t-1", turnBatchId: "b-1", turnStartedAt: new Date(baseMs + 1000).toISOString(), turnEndedAt: new Date(baseMs + 4000).toISOString(), turnOutcome: "completed" },
        { agentId: "w2", status: "idle", turnId: "t-2", turnBatchId: "b-1", turnStartedAt: new Date(baseMs + 1200).toISOString(), turnEndedAt: new Date(baseMs + 5000).toISOString(), turnOutcome: "completed" },
      ],
    },
  ];
  const settledWave1 = panelNode(renderSession());
  assert.equal(settledWave1.key, stableKey);
  assert.deepEqual(settledWave1.props.rows.map(row => [row.id, row.tone, row.matterOpen]), [
    ["w1", "done", true],
    ["w2", "done", true],
  ]);

  // 10 minutes later on turn-2, wave 2 spawns under the same open matter -> 2/3, same Panel key
  timelineStore.setTasks({
    tasks: [],
    doneCount: 0,
    hasUnfinished: false,
    tracker: { tasks: [], timestamp: baseMs + 600_000, boundary: "turn-2", boundaryAtMs: baseMs + 600_000 },
  });
  agentStore.agents = [
    makeSnapshot("w1", "idle", 1000, "m-live"),
    makeSnapshot("w2", "idle", 1200, "m-live"),
    makeSnapshot("w3", "running", 601_000, "m-live"),
  ];
  agentStore.cards[0] = {
    ...agentStore.cards[0],
    status: "working",
    subagents: [
      ...agentStore.cards[0].subagents,
      { agentId: "w3", status: "running", turnId: "t-3", turnBatchId: "b-2", turnStartedAt: new Date(baseMs + 601_000).toISOString() },
    ],
  };
  const wave2Panel = panelNode(renderSession());
  assert.equal(wave2Panel.key, stableKey);
  assert.deepEqual(wave2Panel.props.rows.map(row => [row.id, row.tone, row.matterOpen]), [
    ["w1", "done", true],
    ["w2", "done", true],
    ["w3", "running", true],
  ]);

  // Matter is marked done -> next turn with a new worker resets to a fresh card
  timelineStore.setTasks({
    tasks: [],
    doneCount: 0,
    hasUnfinished: false,
    tracker: { tasks: [], timestamp: baseMs + 620_000, boundary: "turn-3", boundaryAtMs: baseMs + 620_000 },
  });
  agentStore.cards[0] = {
    ...agentStore.cards[0],
    status: "done",
    subagents: [
      agentStore.cards[0].subagents[0],
      agentStore.cards[0].subagents[1],
      {
        agentId: "w3",
        status: "idle",
        turnId: "t-3",
        turnBatchId: "b-2",
        turnStartedAt: new Date(baseMs + 601_000).toISOString(),
        turnEndedAt: new Date(baseMs + 615_000).toISOString(),
        turnOutcome: "completed",
      },
    ],
  };
  agentStore.agents = [
    makeSnapshot("w1", "idle", 1000, "m-live"),
    makeSnapshot("w2", "idle", 1200, "m-live"),
    makeSnapshot("w3", "idle", 601_000, "m-live"),
    makeSnapshot("w4", "running", 621_000, "m-live"),
  ];
  const afterDonePanel = panelNode(renderSession());
  assert.notEqual(afterDonePanel.key, stableKey);
  assert.deepEqual(afterDonePanel.props.rows.map(row => [row.id, row.tone, row.matterOpen]), [
    ["w4", "running", false],
  ]);
});

test("idle intermediate turn between waves still recovers open-matter siblings when wave 2 spawns, and 3-layer lead tree remains intact", () => {
  const openMatter = { matterId: "m-idle-gap", matterOpen: true };
  const w1 = makeAgent("w1", "root", "running", 1000, { turnId: "t-1", turnBatchId: "b-1", ...openMatter });
  const w2 = makeAgent("w2", "root", "running", 1200, { turnId: "t-2", turnBatchId: "b-1", ...openMatter });
  let batch = sessionBatch("root", [w1, w2], emptyBatch(), "turn-1", baseMs);
  const w1Done = { ...w1, tone: "done", turnEndedAtMs: baseMs + 4000 };
  const w2Done = { ...w2, tone: "done", turnEndedAtMs: baseMs + 5000 };
  batch = sessionBatch("root", [w1Done, w2Done], batch, "turn-1", baseMs);

  // Turn 2 starts idle before wave 2 spawns -> rows clears temporarily and w1/w2 enter prior
  batch = sessionBatch("root", [w1Done, w2Done], batch, "turn-2", baseMs + 600_000);
  assert.deepEqual(batch.rows, []);

  // Wave 2 spawns in Turn 2 -> recovers w1/w2 from prior and shows 2/3
  const w3 = makeAgent("w3", "root", "running", 602_000, { turnId: "t-3", turnBatchId: "b-2", ...openMatter });
  batch = sessionBatch("root", [w1Done, w2Done, w3], batch, "turn-2", baseMs + 600_000);
  assert.deepEqual(
    batch.rows.map(row => [row.id, row.tone]),
    [["w1", "done"], ["w2", "done"], ["w3", "running"]],
  );

  // 3-layer persistent L1 lead with multi-wave L2 workers keeps nested hierarchy
  const lead = makeAgent("lead-1", "root", "running", 1000, { turnId: "t-lead", matterId: "m-3layer", matterOpen: true });
  const l2a = makeAgent("l2-a", "lead-1", "running", 2000, { turnId: "t-l2a", turnBatchId: "l2-w1" });
  let nested = sessionBatch("root", [lead, l2a], emptyBatch(), "turn-1", baseMs);
  const nestedKey = nested.batchKey;
  const l2aDone = { ...l2a, tone: "done", turnEndedAtMs: baseMs + 5000 };
  const l2b = makeAgent("l2-b", "lead-1", "running", 605_000, { turnId: "t-l2b", turnBatchId: "l2-w2" });
  nested = sessionBatch("root", [lead, l2aDone, l2b], nested, "turn-2", baseMs + 600_000);
  assert.equal(nested.batchKey, nestedKey);
  assert.deepEqual(
    nested.rows.map(row => [row.id, row.depth, row.tone]),
    [["lead-1", 1, "running"], ["l2-a", 2, "done"], ["l2-b", 2, "running"]],
  );
});
