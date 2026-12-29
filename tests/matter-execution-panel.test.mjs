import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { matterMessages } from "../client/matter/messages.ts";
import {
  agentElapsedMs, buildNestedSubagentBatchTree, canApproveInline, computeDefaultSubtasksExpanded,
  agentClock, executionTotals, rowElapsedMs, sessionBatch,
  extractSubtaskTimelineState, formatCompactElapsed, summarizeSubagentBatchPurpose,
  visibleTreeRows, boundApproval, sampleApproval, matchesApproval, createPanelLock, foregroundTurn, confirmedStopped,
} from "../client/matter/execution-panel-model.ts";
import { createChildSampler, observeSubtasks } from "../client/matter/execution-timeline.ts";

import { batchDurationMs, completedSpan } from "../shared/matter-timing.ts";
import { createRunStartTracker } from "../client/matter/model.ts";

const base = Date.parse("2026-12-24T10:00:00Z");
const iso = ms => new Date(base + ms).toISOString();
const todo = (ms, ...items) => ({ timestamp: iso(ms), item: { type: "todo", items } });
const pending = { text: "Write tests", completed: false };
const running = { ...pending, status: "in_progress", activeForm: "Writing tests" };
const finished = { ...pending, completed: true };
const read = (entries, prev, now = 3e4) => extractSubtaskTimelineState(entries, prev?.tracker, base + now);

test("adaptive expansion includes the exact 3-item and 5-row boundaries", () => {
  for (const [tasks, agents, expected] of [
    [0, 0, false], [0, 2, false], [1, 0, true], [15, 0, true], [3, 2, true],
    [1, 4, true], [4, 1, false], [2, 4, false], [3, 3, false],
  ]) assert.equal(computeDefaultSubtasksExpanded(tasks, agents), expected);
});

test("ordered todo snapshots merge renamed IDs and text keys, freeze first start and completion", () => {
  const a = { ...running, id: "a" };
  const b = { ...finished, text: "Renamed", id: "a" };
  const state = read([
    todo(26000, b, finished), todo(3000, a, running),
    { item: { type: "assistant_message", text: "ok" }, timestamp: iso(12000) },
    todo(2000, a, pending), todo(20000, b, running),
  ]);
  assert.deepEqual(state.tasks.map(t => [t.key, t.text, t.startedAtMs, t.completedAtMs, t.elapsedMs]), [
    ["id:a", "Renamed", base + 2000, base + 20000, 18000],
    ["text:" + pending.text, pending.text, base + 3000, base + 26000, 23000],
  ]);
  assert.equal(state.doneCount, 2);
  assert.equal(state.hasUnfinished, false);
  assert.equal(read([todo(45000, b, finished)], state, 50000).tasks[0].elapsedMs, 18000);
});

test("live updates retain timestamps across tail windows, ignore stale events and leave unknown times blank", () => {
  const old = { text: "Already done", completed: false, status: "completed" };
  const later = { text: "Ship", completed: false };
  const initial = read([todo(12000, old, running, later)]);
  assert.deepEqual(initial.tasks.map(t => t.elapsedMs), [null, 18000, null]);
  assert.equal(initial.tasks[1].text, "Writing tests");
  assert.equal(initial.hasUnfinished, true);
  assert.equal(read([], initial, 31000).tasks[1].elapsedMs, 19000);
  const done = read([todo(32000, old, finished, later)], initial, 33000);
  assert.equal(done.tasks[1].elapsedMs, 20000);
  assert.equal(read([todo(21000, pending)], done).tasks[1].elapsedMs, 20000);
  assert.equal(read([todo(40000, running)], done, 42000).tasks[0].elapsedMs, 2000);
  assert.equal(read([todo(60000)], done).tasks.length, 0);
  assert.equal(read([todo(40000, running)]).tasks[0].elapsedMs, null);
  assert.equal(read([{ ...todo(0, running), timestamp: "bad" }]).tasks[0].elapsedMs, null);
  assert.equal(read([todo(0, running), { ...todo(5, finished), timestamp: "" }]).tasks[0].elapsedMs, null);
});

test("equal timestamps use sequence order, duplicate IDs do not inflate the count", () => {
  const state = read([{ ...todo(1000, finished), seqEnd: 2 }, { ...todo(1000, running), seqEnd: 1 }]);
  assert.equal(state.tasks[0].elapsedMs, 0);
  assert.equal(read([todo(2000, pending, pending)]).tasks.length, 1);
  assert.equal(read([todo(0, running), todo(1000), todo(2000, finished)]).tasks[0].elapsedMs, null);
});

test("compact durations floor partial seconds and omit invalid and missing intervals", () => {
  for (const [ms, label] of [[0,"0s"], [18999,"18s"], [60000,"1m0s"], [92000,"1m32s"],
    [3599999,"59m59s"], [3900000,"1h5m"], [86400000,"24h0m"], [null,""], [NaN,""], [-1,""], [Infinity,""]]) {
    assert.equal(formatCompactElapsed(ms), label);
  }
});

const node = (id, parentId, tone, offset, archived = false) => ({
  id, title: id, parentId, tone, createdAtMs: base + offset, archived,
});
const agents = [
  node("B","root","running",3000), node("A2","A","permission",2000),
  node("A1","A","done",1000), node("A","root","done",0), node("B1","B","error",4000),
  node("hidden","root","running",2000,true), node("hidden2","hidden","permission",3000),
  node("old","root","done",-500000), node("oldNested","A","done",-500000),
  node("L3","A2","running",4000), node("unrelated","other","running",5000),
];

test("two-level tree follows sibling creation order and continues the correct trunk through multi-line rows", () => {
  const tree = buildNestedSubagentBatchTree("root", agents);
  assert.deepEqual(tree.map(r => [r.id, r.depth, r.isLastSibling, r.hasContinuingL1Trunk, r.branchTone, r.childTone]), [
    ["A", 1, false, true, "done", "permission"],
    ["A1", 2, false, true, "done", "permission"],
    ["A2", 2, true, true, "permission", undefined],
    ["B", 1, true, false, "running", "error"],
    ["B1", 2, true, false, "error", undefined],
  ]);
  assert.deepEqual(tree.slice(0, 3).map(r => r.trunkTone), ["running", "running", "running"]);
  assert.deepEqual(buildNestedSubagentBatchTree("A", agents).map(r => r.id), ["A1", "A2", "L3"]);
});

test("a live grandchild keeps its idle parent visible without resurrecting old sibling batches", () => {
  const items = [node("p","root","done",-900000), node("old","root","done",-850000),
    node("prev","p","done",-800000), node("new","p","running",0)];
  const live = buildNestedSubagentBatchTree("root", items);
  assert.deepEqual(live.map(r => r.id), ["p","new"]);
  const tracked = new Set(live.map(r => r.id));
  const done = items.map(a => ({ ...a, tone: "done" }));
  assert.deepEqual(buildNestedSubagentBatchTree("root", done, tracked), []);
  assert.deepEqual(buildNestedSubagentBatchTree("root", done, tracked, true).map(r => r.id), ["p","new"]);
  assert.deepEqual(buildNestedSubagentBatchTree("root", done, new Set(), true), []);
});

test("collapse exposes all approvals, including grandchildren, without stale branch lines", () => {
  const tree = buildNestedSubagentBatchTree("root", [...agents, node("C","root","permission",5000)]);
  assert.equal(visibleTreeRows(tree, true), tree);
  assert.deepEqual(visibleTreeRows(tree, false).map(r => [r.id, r.depth, r.hasContinuingL1Trunk, r.childTone]),
    [["A2",1,true,undefined],["C",1,false,undefined]]);
  assert.deepEqual(visibleTreeRows([agents[0]], false), []);
});

test("batch purpose summarizes all siblings stably across completion and counts approval separately", () => {
  assert.deepEqual(summarizeSubagentBatchPurpose(buildNestedSubagentBatchTree("root", agents)),
    { title: "A, A1 +3 more", running: 1, approvals: 1, errors: 1 });
  assert.equal(summarizeSubagentBatchPurpose([agents[2], agents[0]]).title, "A1 & B");
  assert.equal(summarizeSubagentBatchPurpose([agents[2]]).title, "A1");
  assert.equal(summarizeSubagentBatchPurpose([]).title, "");
});

test("only a single matching pending tool request can be approved inline", () => {
  const tool = { id: "p", kind: "tool" };
  assert.equal(canApproveInline([tool], "p"), true);
  assert.equal(canApproveInline([tool]), false);
  for (const unknown of [null, undefined, "", " ", "\t", " p ", 42, false]) {
    assert.equal(canApproveInline([tool], unknown), false);
  }
  assert.equal(canApproveInline([tool], "stale"), false);
  for (const kind of ["question", "plan", "mode", "other", undefined]) {
    assert.equal(canApproveInline([{ ...tool, kind }], "p"), false);
  }
  assert.equal(canApproveInline([], "p"), false);
  assert.equal(canApproveInline([tool, tool], "p"), false);
  assert.equal(canApproveInline([{ ...tool, id: " " }], " "), false);
});

test("timeline subscription orders live writes around fetch, restores gaps and rejects retired responses", async () => {
  const fetches = [];
  let emit, releases = 0;
  const states = [];
  const dispose = observeSubtasks({
    subscribe(handler) {
      emit = handler;
      return Object.assign(() => releases++, { ready: Promise.resolve() });
    },
    refetch(options) {
      assert.deepEqual(options, { direction: "tail", projection: "projected", limit: 1, wholeTurns: true });
      return new Promise(resolve => fetches.push((entries, epoch = "a") => resolve({ entries, epoch })));
    },
  }, state => states.push(state));
  await flush();
  const live = (ms, item) => emit({ timestamp: iso(ms), event: { type: "timeline", item: todo(ms, item).item } });
  live(5000, finished);
  fetches.shift()([todo(2000, running)]);
  await flush();
  assert.equal(states.at(-1).tasks[0].elapsedMs, 3000);
  live(9000, running);
  emit({ event: { type: "subscription_restored" } });
  fetches.shift()([todo(10000, finished)]);
  await flush();
  assert.equal(states.at(-1).tasks[0].elapsedMs, 1000);
  emit({ event: { type: "rewind", epoch: "a" } });
  assert.equal(states.at(-1).tasks.length, 0);
  emit({ event: { type: "replacement", epoch: "b" } });
  const retired = fetches.shift();
  fetches.shift()([todo(0, finished)], "b");
  await flush();
  retired([todo(11000, pending)]);
  await flush();
  assert.equal(states.at(-1).tasks[0].elapsedMs, null);
  assert.equal(states.at(-1).hasUnfinished, false);
  emit({ event: { type: "subscription_restored" } });
  const count = states.length;
  dispose();
  fetches.shift()([todo(12000, pending)]);
  live(13000, running);
  await flush();
  assert.equal(states.length, count);
  assert.equal(releases, 1);
});

test("panel badge and plural translations resolve in both locales", () => {
  for (const locale of ["zh-CN", "en"]) {
    const runtime = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
    const t = (key, options) => runtime.t(matterMessages, key, options);
    assert.equal(t("panelTasks", { ratio: "1/3" }), locale === "en" ? "Subtasks 1/3" : "子任务 1/3");
    assert.equal(t("panelTotalElapsed"), locale === "en" ? "Total" : "总耗时");
    assert.equal(t("panelElapsed"), locale === "en" ? "Elapsed" : "耗时");
    assert.equal(t("panelAgents", { ratio: "2/3" }), locale === "en" ? "Agents 2/3" : "子代理 2/3");
    assert.equal(
      t("completedBatch", { count: 3 }),
      locale === "en" ? "All 3 subagents completed" : "本批 3 个子代理已全部完成",
    );
    assert.equal(
      t("completedBatchWithErrors", { count: 3, failed: 1 }),
      locale === "en" ? "3 subagents finished (1 failed)" : "本批 3 个子代理完成（1 个异常）",
    );
    assert.equal(
      t("batchDoneShort", { count: 3 }),
      locale === "en" ? "3 subagents done" : "本批 3 个子代理已完成",
    );
    assert.equal(
      t("batchFailedShort", { failed: 1 }),
      locale === "en" ? "1 failed in batch" : "本批 1 个异常",
    );
    for (const count of [1, 4]) {
      assert.equal(t("panelRunning", { count }), locale === "en" ? "· " + count + " running" : "· " + count + " 运行中");
      assert.equal(t("panelApproval", { count }), locale === "en" ? "· " + count + " pending" : "· 待审批 " + count);
    }
    runtime.dispose();
  }
});

test("a missed rewind invalidates tracked todo even if the restored tail contains no todo", async () => {
  let emit, latest;
  const pages = [
    { epoch: "one", entries: [{ ...todo(0, running), seqEnd: 20 }] },
    { epoch: "one", entries: [], retirements: [{ retireFromSeq: 15, seq: 23 }] },
  ];
  const stop = observeSubtasks({
    subscribe(fn) {
      emit = fn;
      return Object.assign(() => {}, { ready: Promise.resolve() });
    },
    async refetch() { return pages.shift(); },
  }, state => { latest = state; });
  await flush();
  assert.equal(latest.hasUnfinished, true);
  emit({ event: { type: "subscription_restored" } });
  await flush();
  assert.equal(latest.hasUnfinished, false);
  stop();
});

test("activity samples are throttled, approvals can refresh and disposal cancels late writes", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: base });
  let reads = 0;
  const results = [];
  const sampler = createChildSampler(async () => ({ index: ++reads }), page => results.push(page.index));
  sampler.request();
  await flush();
  for (let i = 0; i < 100; i++) sampler.request();
  t.mock.timers.tick(14999);
  assert.equal(reads, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(results, [1,2]);
  t.mock.timers.tick(60000);
  assert.equal(reads, 2);
  sampler.request();
  await flush();
  sampler.request(true);
  t.mock.timers.tick(2000);
  assert.equal(reads, 4);
  sampler.dispose();
  await flush();
  assert.deepEqual(results, [1,2,3]);
  sampler.request();
  t.mock.timers.tick(60000);
  assert.equal(reads, 4);
});

test("higher sequence wins over clock rollback on replay and live updates", () => {
  const start = { ...todo(3000, running), seqEnd: 5 };
  const middle = { ...todo(7000, running), seqEnd: 6 };
  const end = { ...todo(6000, finished), seqEnd: 7 };
  const replay = read([end, start, middle]);
  assert.equal(replay.tasks[0].elapsedMs, 3000);
  assert.equal(read([end], read([start, middle])).tasks[0].elapsedMs, 3000);
  assert.equal(read([middle], replay).tasks[0].status, "completed");
  const reversed = read([{ ...todo(1000, finished), seqEnd: 8 }], read([start]));
  assert.equal(reversed.doneCount, 1);
  assert.equal(reversed.tasks[0].elapsedMs, null);
});

test("user messages separate turns even when task IDs and labels repeat across pages", () => {
  const boundary = { item: { type: "user_message" }, timestamp: iso(4000), seqEnd: 2 };
  for (const id of [undefined, "same"]) {
    const start = { ...todo(1000, { ...running, id }), seqEnd: 1 };
    const end = { ...todo(9000, { ...finished, id }), seqEnd: 4 };
    assert.equal(read([start, boundary, end]).tasks[0].elapsedMs, null);
    assert.equal(read([end], read([boundary], read([start]))).tasks[0].elapsedMs, null);
    const restart = { ...todo(6000, { ...running, id }), seqEnd: 3 };
    assert.equal(read([end, boundary, restart], read([start])).tasks[0].elapsedMs, 3000);
  }
});

test("L1 and L2 continuation colors aggregate all remaining siblings in priority order", () => {
  const tones = ["done", "done", "permission", "running", "error", "running", "done"];
  const tree = buildNestedSubagentBatchTree("root", [
    ...tones.map((tone, i) => node("p" + i, "root", tone, i)),
    ...tones.map((tone, i) => node("c" + i, "p0", tone, i)),
  ]);
  const parents = tree.filter(r => r.depth === 1);
  const kids = tree.filter(r => r.depth === 2);
  assert.deepEqual(parents.map(r => r.trunkTone),
    ["permission", "permission", "error", "error", "running", "done", "done"]);
  assert.equal(parents[0].childTone, "permission");
  assert.deepEqual(kids.map(r => r.childTone),
    ["permission", "permission", "error", "error", "running", "done", undefined]);
  assert.ok(kids.every(r => r.trunkTone === "permission"));
});

test("live durations fall back to observation only and completed durations require a matching turn", () => {
  const now = base + 30000;
  assert.equal(agentElapsedMs("running", now, null, now - 1000, iso(2000), iso(0)), 1000);
  assert.equal(agentElapsedMs("running", now, iso(18000), now - 1000), 12000);
  assert.equal(agentElapsedMs("running", now, null, null, iso(8000), iso(1000)), null);
  assert.equal(agentElapsedMs("done", now, null, now - 1000, iso(30000), iso(1000)), null);
  assert.equal(agentElapsedMs("done", now, iso(10000), null, iso(8000)), null);
  assert.equal(agentElapsedMs("done", now, iso(10000), null, iso(15000), iso(1000)), null);
  assert.equal(agentElapsedMs("done", now, iso(10000), null, iso(15000), iso(10000)), 5000);
  assert.equal(agentElapsedMs("error", now, iso(10000), null, iso(15000)), null);
});

async function timelineHarness() {
  const pendingReads = [];
  let emit, state;
  const stop = observeSubtasks({
    subscribe(handler) {
      emit = handler;
      return Object.assign(() => {}, { ready: Promise.resolve() });
    },
    refetch(options) {
      return new Promise(resolve => pendingReads.push({ options, resolve }));
    },
  }, next => { state = next; });
  await flush();
  return {
    stop, emit, pendingReads,
    latest: () => state,
    async respond(entries, fields = {}) {
      const read = pendingReads.shift();
      assert.ok(read);
      read.resolve({ entries, epoch: "a", ...fields });
      await flush();
      return read.options;
    },
    live(epoch, seq, item) {
      emit({ epoch, seq, timestamp: iso(seq * 1000), event: { type: "timeline", item } });
    },
  };
}

test("foreign epochs, retired buffered events and stale trackers cannot overwrite restored tasks", async t => {
  const h = await timelineHarness();
  t.after(h.stop);
  h.live("old", 99, todo(0, finished).item);
  await h.respond([{ ...todo(0, running), seqEnd: 1 }]);
  assert.equal(h.latest().hasUnfinished, true);
  h.emit({ event: { type: "subscription_restored" } });
  h.live("a", 90, todo(0, pending).item);
  h.live("b", 3, todo(0, finished).item);
  await h.respond([{ ...todo(1000, pending), seqEnd: 2 }], { epoch: "b" });
  assert.equal(h.latest().doneCount, 1);
  assert.equal(h.latest().tasks[0].elapsedMs, null);
  h.live("a", 100, todo(0, running).item);
  assert.equal(h.latest().doneCount, 1);
  h.emit({ event: { type: "subscription_restored" } });
  h.live("b", 4, todo(0, pending).item);
  await h.respond([], { epoch: "b", retirements: [{ retireFromSeq: 3, seq: 5 }] });
  assert.deepEqual(h.latest().tasks, []);
  h.live("b", 6, todo(0, running).item);
  h.live("b", 7, { type: "user_message" });
  h.live("b", 8, todo(0, finished).item);
  assert.equal(h.latest().tasks[0].elapsedMs, null);
});

test("tail recovery uses hasOlder and startCursor until the user message, including beyond 180 entries", async t => {
  const h = await timelineHarness();
  t.after(h.stop);
  const older = seq => ({ hasOlder: true, startCursor: { epoch: "a", seq } });
  const tools = Array.from({ length: 60 }, () => ({ item: { type: "tool_call" }, timestamp: iso(10) }));
  const before = seq => ({ direction: "before", limit: 60, projection: "projected", cursor: older(seq).startCursor });
  await h.respond(tools, older(121));
  assert.deepEqual(await h.respond(tools, older(61)), before(121));
  h.live("a", 181, todo(0, finished).item);
  assert.deepEqual(await h.respond([{ ...todo(0, running), seqEnd: 60 }]), before(61));
  assert.equal(h.latest().tasks[0].elapsedMs, 181000);
  h.emit({ event: { type: "subscription_restored" } });
  for (const seq of [400, 340, 280]) await h.respond(tools, older(seq));
  assert.deepEqual(await h.respond([{ timestamp: iso(190000), seqEnd: 250, item: { type: "user_message" } }]), before(280));
  assert.deepEqual(h.latest().tasks, []);
  h.emit({ event: { type: "subscription_restored" } });
  await h.respond(tools, older(400));
  await h.respond([{ ...todo(200000, pending), seqEnd: 340 }], older(340));
  assert.deepEqual(await h.respond([{ timestamp: iso(100000), seqEnd: 320, item: { type: "user_message" } }]), before(340));
  assert.equal(h.latest().tasks[0].status, "pending");
  h.emit({ event: { type: "subscription_restored" } });
  await h.respond(tools, { hasOlder: true, startCursor: null });
  assert.equal(h.pendingReads.length, 0);
});

test("an in-flight sample retains approval priority through subsequent regular requests", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: base });
  const reads = [];
  const sampler = createChildSampler(() => new Promise(resolve => reads.push(resolve)), () => {});
  t.after(() => sampler.dispose());
  sampler.request();
  sampler.request(true);
  sampler.request();
  reads[0]({});
  await flush();
  t.mock.timers.tick(1999);
  assert.equal(reads.length, 1);
  t.mock.timers.tick(1);
  assert.equal(reads.length, 2);
  reads[1]({});
  await flush();
});

test("the footer has no inline message transport, tool preview or row drawer", () => {
  const source = readFileSync(new URL("../client/matter/subagent-tree.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /boardSendMessageRpc|sendMessage|\.send\s*\(|TextInput|panelFollowUp|tool_call|assistant_message|drawer/i);
});

test("rewind during an older-page request cannot restore a superseded plan", async t => {
  const h = await timelineHarness();
  t.after(h.stop);
  await h.respond([], { hasOlder: true, startCursor: { epoch: "a", seq: 60 } });
  const stale = h.pendingReads.shift();
  h.emit({ event: { type: "rewind", epoch: "a" } });
  await h.respond([{ ...todo(0, pending), seqEnd: 1 }]);
  stale.resolve({ epoch: "a", entries: [{ ...todo(2000, finished), seqEnd: 59 }] });
  await flush();
  assert.equal(h.latest().tasks[0].status, "pending");
});

test("request B never authorizes the tool shown for A, including changed detail and ambiguous refresh", () => {
  const a = { id: "A", kind: "tool", name: "Shell", title: "Run", description: "tool A",
    input: { command: "pwd", options: { b: 1, a: 2 } }, detail: { type: "shell", command: "pwd" } };
  const b = { ...a, id: "B", description: "tool B" };
  const shown = sampleApproval([a]);
  assert.equal(shown.requestId, "A");
  assert.match(shown.detail, /pwd/);
  assert.equal(matchesApproval(shown, [{ ...a, input: { options: { a: 2, b: 1 }, command: "pwd" } }]), true);
  for (const change of [{ name: "Other" }, { title: "Changed" }, { input: { command: "ls" } },
    { detail: { ...a.detail, cwd: "/other" } }, { input: { ...a.input, options: { a: 3, b: 1 } } }]) {
    assert.equal(matchesApproval(shown, [{ ...a, ...change }]), false);
  }
  assert.equal(boundApproval(shown, "B"), null);
  assert.equal(boundApproval(shown, "A"), shown);
  assert.equal(boundApproval(sampleApproval([{ ...b, kind: "question" }]), "B"), null);
  assert.equal(sampleApproval([a, b]), null);
  for (const change of [{ name: "" }, { input: {}, detail: { type: "shell" } },
    { input: undefined, detail: undefined }, { input: {}, detail: { type: "plain_text", label: "Shell" } },
    { input: { command: "x".repeat(3000) } }])
    assert.equal(sampleApproval([{ ...a, ...change }]), null);
  for (const requests of [[a,b], [b], [{ ...a, description: "changed" }], []])
    assert.equal(matchesApproval(shown, requests), false);
  assert.equal(matchesApproval(shown, [a]), true);
});

test("the panel blocks repeated stop clicks synchronously and releases even on failure", async () => {
  const lock = createPanelLock();
  let finish;
  const first = lock.run(() => new Promise(resolve => { finish = resolve; }));
  assert.equal(await lock.run(() => assert.fail("double click")), false);
  finish();
  assert.equal(await first, true);
  await assert.rejects(lock.run(() => { throw Error("offline"); }));
  assert.equal(await lock.run(async () => {}), true);
  const live = { id: "a", workspaceId: "w", status: "running", activeTurn: { turnId: "1" } };
  const idle = { ...live, status: "idle", activeTurn: null };
  assert.equal(foregroundTurn(live, "a", "w"), "1");
  assert.equal(foregroundTurn(live, "a", "foreign"), null);
  assert.notEqual(foregroundTurn({ ...live, activeTurn: { turnId: "2" } }, "a", "w"), "1");
  const background = { ...idle, backgroundWork: { count: 2 } };
  assert.equal(foregroundTurn(background, "a", "w"), null);
  for (const agent of [background, live, undefined, { ...idle, nextTurnPending: true }])
    assert.equal(confirmedStopped(agent, "a", "w"), false);
  assert.equal(confirmedStopped(idle, "a", "w"), true);
});

test("older pages retire tracker, tail, other pages and buffered events together", async t => {
  const h = await timelineHarness();
  t.after(h.stop);
  await h.respond([{ ...todo(0, running), seqEnd: 3 }]);
  h.emit({ event: { type: "subscription_restored" } });
  h.live("a", 12, todo(0, finished).item);
  const cursor = seq => ({ hasOlder: true, startCursor: { seq, epoch: "a" } });
  await h.respond([{ ...todo(8000, running), seqEnd: 8 }], cursor(8));
  await h.respond([{ ...todo(5000, running), seqEnd: 5 }], {
    ...cursor(5), retirements: [{ retireFromSeq: 8, seq: 13 }],
  });
  await h.respond([], { retirements: [{ retireFromSeq: 3, seq: 6 }] });
  assert.deepEqual(h.latest().tasks, []);
});

test("turnId separates live and projected tasks even without user_message", async t => {
  const h = await timelineHarness();
  t.after(h.stop);
  await h.respond([{ ...todo(0, running), seqEnd: 1, turnId: "A" }]);
  h.emit({ epoch: "a", seq: 2, timestamp: iso(10), event: { type: "timeline", turnId: "B", item: todo(10, finished).item } });
  assert.equal(h.latest().tasks[0].elapsedMs, null);
  assert.equal(h.latest().tracker.turnId, "B");
  h.emit({ epoch: "a", seq: 3, timestamp: iso(20), event: { type: "turn_started", turnId: "C" } });
  assert.deepEqual(h.latest().tasks, []);
});

test("failed first tail and fallback retain ordered live events for validated replay", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await timelineHarness();
  t.after(h.stop);
  h.live("a", 6, todo(0, finished).item);
  await h.respond([], { error: "unsupported" });
  assert.equal((await h.respond([], { error: "offline" })).limit, 60);
  h.live("a", 4, todo(0, running).item);
  h.live("other", 10, todo(0, pending).item);
  h.live("a", 8, todo(0, pending).item);
  t.mock.timers.tick(1000);
  await h.respond([], { retirements: [{ retireFromSeq: 8, seq: 9 }] });
  assert.equal(h.latest().tasks[0].elapsedMs, 2000);
});

test("partial older-page errors keep growing backoff until complete sync", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await timelineHarness();
  t.after(h.stop);
  for (const wait of [1000, 2000, 4000]) {
    await h.respond([], { hasOlder: true, startCursor: { epoch: "a", seq: 50 } });
    await h.respond([], { error: "offline" });
    t.mock.timers.tick(wait - 1);
    assert.equal(h.pendingReads.length, 0);
    t.mock.timers.tick(1);
  }
  await h.respond([todo(0, running)]);
  assert.ok(h.latest().hasUnfinished);
});

test("unnumbered snapshots keep the high watermark and text cannot collide with explicit IDs", () => {
  const first = read([{ ...todo(0, running), seqEnd: 8 }]);
  const mixed = read([todo(10, finished, { ...pending, id: pending.text })], first);
  assert.deepEqual(mixed.tasks.map(x => x.key), ["text:" + pending.text, "id:" + pending.text]);
  assert.equal(mixed.tracker.seq, 8);
  assert.equal(read([{ ...todo(30, pending), seqEnd: 7 }], mixed).doneCount, 1);
});

test("a synchronous sampler failure releases reading", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: base });
  let calls = 0, published = 0;
  const sampler = createChildSampler(() => {
    if (++calls === 1) throw Error("no handle");
    return Promise.resolve({});
  }, () => published++);
  t.after(() => sampler.dispose());
  sampler.request();
  sampler.request(true);
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(published, 1);
});

test("first trustworthy start corrects observation once and completion requires a matching card", () => {
  const tracker = createRunStartTracker();
  assert.equal(tracker.resolve("a", true, null, base + 100), base + 100);
  assert.equal(tracker.resolve("a", true, iso(10), base + 110), base + 10);
  assert.equal(tracker.resolve("a", true, iso(5), base + 120), base + 10);
  assert.equal(agentElapsedMs("done", base + 100, iso(10), null, iso(50)), null);
});

test("reused early sessions and disjoint dispatches cannot revive historical siblings", () => {
  const reused = { ...node("old", "root", "running", -9e6), turnStartedAtMs: base };
  const unrelated = node("sibling", "root", "done", -8e6);
  const tree = buildNestedSubagentBatchTree("root", [reused, unrelated], new Set(["sibling"]), true);
  assert.deepEqual(tree.map(row => row.id), ["old"]);
});

test("recent finished rows from a disjoint batch cannot reappear within the time window", () => {
  const old = node("A", "root", "done", 0);
  const fresh = node("B", "root", "running", 100);
  const tracked = new Set(["A"]);
  const rows = buildNestedSubagentBatchTree("root", [old, fresh], tracked, true);
  assert.deepEqual(rows.map(r => r.id), ["B"]);
  const continued = buildNestedSubagentBatchTree("root", [old, fresh], new Set(["B"]), true, tracked);
  assert.deepEqual(continued.map(r => r.id), ["B"]);
});

test("late live messages from retired ranges stay retired after recovery", async t => {
  const h = await timelineHarness();
  t.after(h.stop);
  await h.respond([{ ...todo(0, running), seqEnd: 1 }], { retirements: [{ retireFromSeq: 2, seq: 6 }] });
  h.live("a", 5, todo(0, finished).item);
  assert.equal(h.latest().hasUnfinished, true);
  h.live("a", 7, todo(0, finished).item);
  assert.equal(h.latest().doneCount, 1);
});

test("wall time spans the first start to last finish, regardless of order or overlaps", () => {
  const now = base + 600000;
  const tasks = read([
    todo(0, running, { ...pending, id: "second" }),
    todo(90000, running, { ...running, id: "second" }),
    todo(140000, finished, { ...running, id: "second" }),
    todo(204000, finished, { ...finished, id: "second" }),
  ], null, 600000).tasks;
  const rows = [[66000, 176000], [120000, 227000]].map(([start, end], i) => ({
    ...node("worker-" + i, "root", "done", start), turnStartedAtMs: base + start, turnEndedAtMs: base + end,
  }));
  const entries = rows.map(row => ({ finishedAt: new Date(row.turnEndedAtMs).toISOString(),
    durationMs: row.turnEndedAtMs - row.turnStartedAtMs }));
  const totals = executionTotals(tasks, rows, now);
  assert.deepEqual(totals, { tasks: 204000, agents: 161000, combined: 227000 });
  assert.deepEqual(Object.values(totals).map(formatCompactElapsed), ["3m24s", "2m41s", "3m47s"]);
  assert.deepEqual(executionTotals(tasks, rows.toReversed(), now + 600000), totals);
  assert.equal(batchDurationMs(entries.toReversed(), now), totals.agents);
  assert.deepEqual(executionTotals([], rows, now), { tasks: null, agents: 161000, combined: null });
  assert.deepEqual(executionTotals(tasks, [], now), { tasks: 204000, agents: null, combined: null });
  for (const tone of ["permission", "error", "stopped", "running"]) {
    assert.deepEqual(executionTotals(tasks, [...rows, { ...rows[0], tone }], now),
      { tasks: 204000, agents: null, combined: null });
  }
  assert.deepEqual(executionTotals([{...tasks[0], status: "pending"}], rows, now),
    { tasks: null, agents: 161000, combined: null });
});

test("unknown and reversed time ranges stay blank, a valid zero duration is preserved", () => {
  assert.equal(completedSpan([]), null);
  assert.equal(completedSpan([{start: null, end: 100}]), null);
  assert.equal(completedSpan([{start: 0, end: 40}, {start: null, end: 80}]), 80);
  for (const [start, end] of [[0, null], [501, 500], [NaN, 100], [0, NaN], [1, 900]]) {
    assert.equal(completedSpan([{ start, end }], 800), null);
  }
  assert.equal(batchDurationMs([{ finishedAt: iso(5), durationMs: 0 }], base + 5), 0);
  assert.equal(batchDurationMs([{ finishedAt: "bad", durationMs: 42 }], base + 5), null);
  assert.equal(batchDurationMs([{ finishedAt: iso(5), durationMs: -1 }], base + 5), null);
  assert.equal(batchDurationMs([{ finishedAt: iso(5), durationMs: null }], base + 5), null);
});

test("approval, missing snapshots and a folded tree share a clock until the actual turn changes", () => {
  const turn = { turnId: "A", turnStartedAt: iso(1000), turnBatchId: "batch" };
  const active = agentClock("running", turn, undefined, base + 4000);
  const waiting = agentClock("permission", undefined, active, base + 9000);
  const resumed = agentClock("running", { ...turn, turnStartedAt: iso(13000) }, waiting, base + 15000);
  assert.equal(rowElapsedMs({ ...waiting, tone: "permission" }, base + 9000), 8000);
  assert.equal(rowElapsedMs({ ...resumed, tone: "running" }, base + 15000), 14000);
  assert.equal(agentElapsedMs("permission", base + 9000, iso(1000), null), 8000);
  const done = agentClock("done", { ...turn, turnEndedAt: iso(23000) }, resumed, base + 30000);
  assert.equal(rowElapsedMs({ ...done, tone: "done" }, base + 95000), 22000);
  const second = agentClock("running", { turnId: "B", turnStartedAt: iso(21000) }, resumed, base + 22000);
  assert.equal(rowElapsedMs({ ...second, tone: "running" }, base + 22000), 1000);
  const old = agentClock("done", { ...turn, turnEndedAt: iso(23000) }, second, base + 30000);
  assert.equal(rowElapsedMs({ ...old, tone: "done" }, base + 40000), null);
  const seen = agentClock("running", { ...turn, turnEndedAt: iso(8000) }, undefined, base + 20000);
  assert.equal(seen.turnStartedAtMs, undefined);
  const permission = agentClock("permission", undefined, seen, base + 40000);
  assert.equal(rowElapsedMs({ ...permission, tone: "permission" }, base + 41000), 21000);
  const stale = agentClock("done", { ...turn, turnEndedAt: iso(8000) }, permission, base + 48000);
  assert.equal(stale.turnEndedAtMs, undefined);
  const starts = createRunStartTracker();
  starts.resolve("current", true, iso(8000), base + 21000);
  assert.equal(starts.peek("current"), base + 8000);
  starts.prune(new Set(["next"]));
  assert.equal(starts.peek("current"), null);
  assert.equal(starts.resolve("next", true, iso(8000), base + 21000, "a"), base + 8000);
  assert.equal(starts.resolve("next", true, iso(21000), base + 31000, "a"), base + 8000);
  assert.equal(starts.resolve("next", true, iso(32000), base + 37000, "b"), base + 32000);
});

test("finished rows persist through settlement, clear at a new parent turn and never borrow a nearby batch", () => {
  const empty = { rows: [], prior: new Set() };
  const a = { ...node("a","root","running",1000), turnId: "a1", turnBatchId: "two", turnStartedAtMs: base + 1000 };
  const b = { ...node("b","root","permission",2000), turnId: "b1", turnBatchId: "two", turnStartedAtMs: base + 2000 };
  const old = { ...node("old","root","done",900), turnBatchId: "one", turnStartedAtMs: base + 900, turnEndedAtMs: base + 990 };
  const finished = [a,b].map((row, i) => ({ ...row, tone: "done", turnEndedAtMs: base + 4000 + i * 1000 }));
  let batch = sessionBatch("root", [a,b,old], empty, "parent", base);
  assert.deepEqual(batch.rows.map(r => r.id), ["a","b"]);
  batch = sessionBatch("root", [finished[0],b,old], batch, "parent", base);
  assert.deepEqual(batch.rows.map(r => r.tone), ["done","permission"]);
  assert.deepEqual(visibleTreeRows(batch.rows, false).map(r => r.id), ["b"]);
  batch = sessionBatch("root", [...finished,old], batch, "parent", base);
  assert.deepEqual(batch.rows.map(r => r.tone), ["done","done"]);
  assert.equal(executionTotals([], batch.rows, base + 6000).agents, 4000);
  assert.deepEqual(sessionBatch("root", [...finished,old], batch, "next", base + 7000).rows, []);
  assert.deepEqual(sessionBatch("root", [...finished,old], empty, "parent", base).rows.map(r => r.id), ["a","b"]);
  assert.deepEqual(sessionBatch("root", [...finished,old], empty).rows, []);
  assert.deepEqual(sessionBatch("root", [{...a,turnId:"a2",turnBatchId:"three"},finished[1]], batch, "parent", base)
    .rows.map(r => r.id), ["a"]);
});

test("repeated stale or missing board pushes cannot settle a later observed run", () => {
  const stale = { turnId: "past", turnStartedAt: iso(100), turnEndedAt: iso(200) };
  const live = { turnId: "new", turnStartedAt: iso(500) };
  let clock = agentClock("running", live, undefined, base+550);
  for(const snapshot of [undefined,stale,stale]) {
    clock = agentClock("done", snapshot, clock, base+900);
    assert.equal(clock.turnId,"new");
    assert.equal(rowElapsedMs({...clock,tone:"done"},base+900),null);
  }
  clock = agentClock("done", {...live,turnEndedAt:iso(850)}, clock, base+1200);
  assert.equal(rowElapsedMs({...clock,tone:"done"},base+1200),350);
});

test("known batch siblings survive a long dispatch gap and a late parent timeline, live workers retain their path", () => {
  const early = { ...node("old","root","done",1000), turnStartedAtMs:base+1000,
    turnEndedAtMs:base+2000,turnBatchId:"same" };
  const late = { ...node("later","root","running",600000),turnStartedAtMs:base+600000,turnBatchId:"same" };
  const empty = {rows:[],prior:new Set()};
  let batch = sessionBatch("root",[early,late],empty);
  assert.deepEqual(batch.rows.map(row=>row.id),["old","later"]);
  batch = sessionBatch("root",[early,late],batch,"parent",base);
  assert.deepEqual(batch.rows.map(row=>row.id),["old","later"]);
  const sub = { ...node("child","old","permission",610000),turnBatchId:"nested" };
  assert.deepEqual(sessionBatch("root",[early,sub],empty,"next",base+609000).rows.map(row=>row.id),["old","child"]);
});

test("buildNestedSubagentBatchTree retains earlier open-matter waves and nested children across long gaps while isolating other or closed matters", () => {
  const openMatter = { matterId: "m-open", matterOpen: true };
  const w1 = { ...node("w1", "root", "done", 0), ...openMatter };
  const w1Child = node("w1-sub", "w1", "done", 500);
  const w2 = { ...node("w2", "root", "done", 1000), ...openMatter };
  const w3 = { ...node("w3", "root", "running", 600_000), ...openMatter };
  const otherMatterRecent = { ...node("other-m", "root", "done", 599_000), matterId: "m-other", matterOpen: true };
  const closedMatterRecent = { ...node("closed-m", "root", "done", 599_200), matterId: "m-open", matterOpen: false };
  const unrelatedStandaloneRecent = node("solo-recent", "root", "done", 599_500);

  // Live wave 2 with wave 1 in trackedIds (continuous is false by ID, preserved by open matterId)
  const trackedTree = buildNestedSubagentBatchTree(
    "root",
    [w1, w1Child, w2, w3, otherMatterRecent, closedMatterRecent, unrelatedStandaloneRecent],
    new Set(["w1", "w1-sub", "w2"]),
    true,
  );
  assert.deepEqual(
    trackedTree.map(row => [row.id, row.depth, row.tone]),
    [["w1", 1, "done"], ["w1-sub", 2, "done"], ["w2", 1, "done"], ["w3", 1, "running"]],
  );

  // Cold mount (empty trackedIds) recovers earlier wave 1 + nested child and excludes unrelated/closed agents
  const coldTree = buildNestedSubagentBatchTree(
    "root",
    [w1, w1Child, w2, w3, otherMatterRecent, closedMatterRecent, unrelatedStandaloneRecent],
    new Set(),
    true,
  );
  assert.deepEqual(
    coldTree.map(row => [row.id, row.depth, row.tone]),
    [["w1", 1, "done"], ["w1-sub", 2, "done"], ["w2", 1, "done"], ["w3", 1, "running"]],
  );

  // Closed matter does not carry earlier wave even within the 180s window
  const closedWave2 = { ...node("w4", "root", "running", 2000), matterId: "m-open", matterOpen: false };
  const closedTree = buildNestedSubagentBatchTree(
    "root",
    [{ ...w1, matterOpen: false }, { ...w2, matterOpen: false }, closedWave2],
    new Set(["w1", "w2"]),
    true,
  );
  assert.deepEqual(closedTree.map(row => row.id), ["w4"]);
});
