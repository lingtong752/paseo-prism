import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { z } from "zod";
import * as sdk from "@getpaseo/plugin";
import { canLaunchSideChat } from "../client/companion/model.ts";
import { parseQuotedUserMessage } from "../client/companion/quote-format.ts";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import {
  citeSearchRpc, forkSeqKey, legacySideChatSourceKey, maxVisualPayloadBytes, publishVisualRpc, reviewSourceKey,
  sideChatLocaleKey, sideChatSourceKey, visualReplySchema,
} from "../shared/contracts.ts";
import { asideTitleKey } from "../shared/aside-title.ts";
import { measureVisualPayloadBytes } from "../server/visual-queue.ts";
import { prismMessages } from "../client/messages.ts";
import * as matterSettingsMod from "../shared/matter-settings.ts";
import * as preferencesSettingsMod from "../shared/preferences-settings.ts";

// Load the actual entry point without starting matter subscriptions or touching host data.
const isolation = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./server/matter/register.ts") {
      const stub = `export const registerMatterBoardServer = (server, _s, _c, opts = {}) => {
        const cleanups = [];
        if (opts.onTurnBefore) cleanups.push(server.addHook("agent.turn.before", opts.onTurnBefore));
        if (opts.onTurnAfter) cleanups.push(server.addHook("agent.turn.after", opts.onTurnAfter));
        if (opts.onCloseAfter) cleanups.push(server.addHook("agent.close.after", opts.onCloseAfter));
        if (opts.onArchiveAfter) cleanups.push(server.addHook("agent.archive.after", opts.onArchiveAfter));
        return () => { for (const fn of cleanups) fn?.(); };
      };`;
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(stub)}` };
    }
    return next(specifier, context);
  },
});
const { default: contribute } = await import("../index.server.ts");
isolation.deregister();

const main = { id: "main", workspaceId: "w", metadata: {}, title: "Main" };
const child = {
  id: "side", parentAgentId: main.id, workspaceId: "w", background: true,
  metadata: { [sideChatSourceKey]: main.id, [sideChatLocaleKey]: "en" },
};
const entry = (seqEnd, text = "reply-" + seqEnd) => ({
  seqEnd, seqStart: seqEnd, item: { type: "assistant_message", text },
});

function fixture(t) {
  const hooks = new Map(), handlers = new Map();
  const rows = [], writes = [];
  const ref = {
    refresh: async () => ({ agent: main }),
    timeline: {
      append: async row => rows.push(row),
      refetch: async () => ({ entries: [entry(8)] }),
    },
    setMetadata: async patch => writes.push(patch),
  };
  // SDK 0.22.1 exposes the native relationship on snapshots via labels,
  // and on tool invocations via PluginHookAgent.parentAgentId.
  const snapshot = {
    id: child.id, workspaceId: child.workspaceId, metadata: child.metadata,
    labels: { "paseo.parent-agent-id": main.id },
  };
  const sideRef = Object.create(ref);
  sideRef.address = { agentId: child.id, serverId: "local" };
  sideRef.refresh = async () => ({ agent: snapshot });
  const paseo = { agents: { ref: id => id === child.id ? sideRef : ref } };
  const prevPaseoHome = process.env.PASEO_HOME;
  const isolatedHome = mkdtempSync(join(tmpdir(), "paseo-prism-index-wiring-"));
  process.env.PASEO_HOME = isolatedHome;
  const cleanup = contribute({
    addHook(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
    handle(contract, handler) { handlers.set(contract.name, handler); },
  });
  t.after(async () => {
    await cleanup();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    rmSync(isolatedHome, { recursive: true, force: true });
  });
  const hook = (name, payload) => hooks.get("agent." + name)(payload, { paseo });
  const open = (agent = main, extra = {}) => hook("open.before", {
    request: {
      tools: [], purpose: "interactive", cwd: "/dev/null", agentId: agent.id,
      workspaceId: agent.workspaceId, background: agent.background, metadata: agent.metadata,
      labels: agent.labels ?? (agent.id === child.id ? snapshot.labels : {}),
      capabilities: { tools: true, appendSystemPrompt: true }, ...extra,
    },
  });
  return {
    rows, writes, ref, sideRef, snapshot, paseo, hook, open, cleanup,
    invoke: (contract, input) => handlers.get(contract.name)(input, { paseo }),
    before: turnId => hook("turn.before", { agent: main, turnId }),
    after: (turnId, kind = "completed") => hook("turn.after", { agent: main, turnId, outcome: { kind } }),
    rpc: async (contract, input) => contract.output.parse(
      await handlers.get(contract.name)(contract.input.parse(input), { paseo }),
    ),
  };
}

const card = { title: "example", html: "<p>ok</p>", id: "a" };

test("trim before validation on RPC, renderer and tool, including length boundaries", async t => {
  const { open } = fixture(t);
  const tool = (await open()).tools[0];
  for (const field of ["title", "agentId", "id"]) {
    const input = { ...card, agentId: "main", [field]: " \t " };
    assert.equal(publishVisualRpc.input.safeParse(input).success, false);
    if (field !== "agentId") assert.equal(tool.input.safeParse(input).success, false);
  }
  assert.equal(visualReplySchema.safeParse({ ...card, title: " " }).success, false);
  assert.equal(visualReplySchema.parse({ ...card, title: " " + "x".repeat(160) }).title.length, 160);
  assert.deepEqual(publishVisualRpc.input.parse({ ...card, id: " a ", agentId: " main " }), { ...card, agentId: "main" });
  assert.equal(citeSearchRpc.input.safeParse({ query: "", workspaceId: "" }).success, false);
});

test("tool and RPC enforce both UTF-8 and serialized envelope limits, accepting exactly 64 KiB", async t => {
  const { open, rpc, rows } = fixture(t);
  const tool = (await open()).tools[0];
  const room = maxVisualPayloadBytes - measureVisualPayloadBytes({ ...card, html: "" });
  const html = '"'.repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
  assert.equal(maxVisualPayloadBytes, 65536);
  for (const oversized of [html + "x", "字".repeat(16000)]) {
    assert.equal((await tool.execute({ ...card, html: oversized }, { agent: main })).isError, true);
    await assert.rejects(rpc(publishVisualRpc, { ...card, agentId: "main", html: oversized }), /bytes/);
  }
  assert.equal(rows.length, 0);
  await rpc(publishVisualRpc, { ...card, agentId: "main", html });
  assert.equal(Buffer.byteLength(JSON.stringify(rows[0])), 65536);
});

test("visual tool and hint share eligibility, queue rejection is explicit and disposal invalidates tools", async t => {
  const { open, before } = fixture(t);
  for (const agent of [{ ...main, background: true }, { ...main, metadata: { [reviewSourceKey]: "old" } }]) {
    const result = await open(agent);
    assert.equal(result.tools.length, 0);
    assert.equal(result.appendSystemPrompt, undefined);
  }
  const result = await open();
  assert.match(result.appendSystemPrompt.join(""), /render_visual/);
  await before("active");
  const render = id => result.tools[0].execute({ ...card, id }, { agent: { ...main, activeTurn: { turnId: "active" } } });
  for (let i = 0; i < 16; i++) assert.ok((await render(String(i))).structuredContent);
  const rejected = await render("overflow");
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /capacity/);
  t.after(async () => assert.match((await render("late")).text, /disposed/));
});

test("mid-turn reload recovers the live turn for both cards without leaking into another turn", async t => {
  const { open, after, rows, ref, paseo, hook } = fixture(t);
  const render = (await open()).tools[0];
  ref.refresh = async () => ({ agent: { ...main, activeTurn: { turnId: "already-running" } } });
  for (const id of ["designs", "checks"]) {
    const result = await render.execute({ ...card, id }, { agent: main, paseo });
    assert.equal(result.structuredContent.id, id);
  }
  await after("some-other-turn");
  assert.equal(rows.length, 0);
  await after("already-running");
  await hook("close.after", { agent: main });
  assert.deepEqual(rows.map(row => row.id), ["designs", "checks"]);
});

test("a missing, mismatched or interrupted turn never gets a visual queue acknowledgement", async t => {
  const { open, before, after, rows, ref, paseo, hook } = fixture(t);
  const render = (await open()).tools[0];
  const live = { ...main, activeTurn: { turnId: "started" } };
  for (const agent of [main, null, { ...live, workspaceId: "other" }, { ...live, id: "other" }]) {
    ref.refresh = async () => ({ agent });
    assert.equal((await render.execute(card, { agent: main, paseo })).isError, true);
  }
  ref.refresh = async () => ({ agent: live });
  assert.equal((await render.execute(card, { agent: main, paseo, signal: AbortSignal.abort() })).isError, true);
  assert.ok((await render.execute(card, { agent: main, paseo })).structuredContent);
  await after("started", "canceled");
  ref.refresh = async () => { await before("next"); return { agent: live }; };
  assert.equal((await render.execute(card, { agent: main, paseo })).isError, true);
  await after("next");
  await hook("close.after", { agent: main });
  assert.equal(rows.length, 0);
});

test("turn completion isolates concurrent cards, honors activeTurn, discards failed and canceled turns, closes all", async t => {
  const { before, after, hook, open, rows } = fixture(t);
  const tool = (await open()).tools[0];
  const render = (title, activeTurn) => tool.execute({ ...card, title }, { agent: { ...main, activeTurn } });
  await before("a");
  await render("discard");
  await before("b");
  await render("explicit", { turnId: "c" });
  await after("a", "failed");
  await render("current");
  await after("b");
  assert.deepEqual(rows.map(r => r.data.title), ["current"]);
  await before(null);
  await render("discard-null");
  await after(null, "canceled");
  await hook("close.after", { agent: main });
  assert.deepEqual(rows.map(r => r.data.title), ["current", "explicit"]);
});

test("closing a conversation never replays an old failed visual over a newer turn", async t => {
  const { before, after, hook, open, ref, rows, rpc } = fixture(t);
  const tool = (await open()).tools[0];
  const append = ref.timeline.append;
  t.mock.method(console, "error", () => {});
  ref.timeline.append = async row => {
    if (row.data.title === "old") throw Error("offline");
    return append(row);
  };
  await before("one");
  await tool.execute({ ...card, title: "old" }, { agent: main });
  await tool.execute({ ...card, id: "direct", title: "old" }, { agent: main });
  await after("one");
  assert.equal(rows.length, 0);
  ref.timeline.append = append;
  await before("two");
  await tool.execute({ ...card, title: "new" }, { agent: main });
  await after("two");
  await rpc(publishVisualRpc, { ...card, id: "direct", title: "published", agentId: main.id });
  await hook("close.after", { agent: main });
  assert.deepEqual(rows.map(row => row.data.title), ["new", "published"]);
});

test("invalid parent never reaches timeline or tools, both tools recheck ownership at execution", async t => {
  const { ref, open, paseo } = fixture(t);
  let reads = 0;
  ref.timeline.refetch = async () => { reads++; return { entries: [entry(2, "private")] }; };
  for (const agent of [null, { ...main, id: "wrong" }, { ...main, workspaceId: "other" },
    { ...main, background: true }, { ...main, metadata: { [reviewSourceKey]: "old" } },
    { ...main, metadata: { [sideChatSourceKey]: "nested" } }]) {
    ref.refresh = async () => agent ? { agent } : null;
    const result = await open(child);
    assert.deepEqual(result.tools.map(tool => tool.name), ["render_visual"]);
    assert.doesNotMatch(result.appendSystemPrompt.join(""), /private/);
  }
  ref.refresh = async () => { throw Error("unavailable"); };
  assert.equal((await open(child)).tools.length, 1);
  ref.refresh = async () => ({ agent: main });
  await open({ ...child, id: main.id });
  await open({ ...child, workspaceId: null });
  assert.equal(reads, 0);
  const result = await open(child);
  assert.equal(reads, 1);
  const tools = result.tools.filter(tool => tool.name.includes("parent"));
  assert.equal(tools.length, 2);
  ref.refresh = async () => ({ agent: { ...main, workspaceId: "moved" } });
  for (const tool of tools) assert.equal((await tool.execute({}, { paseo, agent: child })).isError, true);
  assert.equal(reads, 1);
});

test("a side chat needs its own native parent relationship at open and on every history call", async t => {
  const { open, ref, sideRef, snapshot, paseo, writes } = fixture(t);
  let reads = 0;
  ref.timeline.refetch = async () => { reads++; return { entries: [entry(7, "private")] }; };
  const opened = await open(child);
  const tools = opened.tools.filter(tool => tool.name.includes("parent"));
  assert.equal(tools.length, 2);
  assert.match(opened.appendSystemPrompt.join(""), /private/);
  const denyOpen = async extra => {
    const result = await open(child, extra);
    assert.ok(!result.tools.some(tool => tool.name.includes("parent")));
    assert.doesNotMatch(result.appendSystemPrompt?.join("") ?? "", /private|parent-reference/);
  };
  const denyTools = async agent => {
    for (const tool of tools) {
      const result = await tool.execute({}, { agent, paseo });
      assert.equal(result.isError, true, tool.name);
      assert.doesNotMatch(result.text, /private/);
    }
  };
  for (const parentAgentId of [null, undefined, "other"]) {
    await denyOpen({ parentAgentId });
    await denyTools({ ...child, parentAgentId });
  }
  for (const metadata of [{}, { [sideChatSourceKey]: "other" },
    { ...child.metadata, [legacySideChatSourceKey]: "other" }]) {
    await denyOpen({ metadata });
    await denyTools({ ...child, metadata });
  }
  await denyOpen({ labels: { "paseo.parent-agent-id": "other" } });
  await denyTools({ ...child, id: "impersonator" });
  await denyTools({ ...child, workspaceId: "elsewhere" });
  for (const override of [
    { id: "other" }, { workspaceId: "elsewhere" }, { metadata: {} },
    { metadata: { [sideChatSourceKey]: "other" } },
    { parentAgentId: null }, { parentAgentId: "other" },
    { labels: {} }, { labels: { "matter.role": "worker", "matter.parent_lead_id": main.id } },
    { labels: { "paseo.parent-agent-id": "other" } },
    { labels: { ...snapshot.labels, "paseo.parent-server-id": "foreign" } },
  ]) {
    sideRef.refresh = async () => ({ agent: { ...snapshot, ...override } });
    await denyOpen({});
    await denyTools(child);
  }
  sideRef.refresh = async () => null;
  await denyOpen({});
  await denyTools(child);
  assert.equal(reads, 1);
  assert.equal(writes.length, 1);
});

test("read_parent_history distinguishes partial pagination from a complete miss", async t => {
  const { ref, open, paseo } = fixture(t);
  const history = (await open(child)).tools.find(tool => tool.name === "read_parent_history");
  const read = query => history.execute({ query }, { agent: child, paseo });
  ref.timeline.refetch = async ({ cursor }) => {
    if (cursor) throw Error("offline");
    return { entries: [entry(9)], hasOlder: true, startCursor: { epoch: "e", seq: 9 } };
  };
  const miss = await read("absent");
  assert.match(miss.text, /Could not read|incomplete/);
  assert.doesNotMatch(miss.text, /No matching entries/);
  assert.match((await read("reply")).text, /(?:Could not read|incomplete).*reply-9/s);
  ref.timeline.refetch = async () => ({ entries: [entry(8)], hasOlder: true, startCursor: null });
  assert.match((await read("absent")).text, /coverage is incomplete/);
  ref.timeline.refetch = async () => ({ entries: [entry(8)], hasOlder: false });
  assert.match((await read("absent")).text, /No matching entries/);
  ref.timeline.refetch = async () => { throw Error("offline"); };
  assert.equal((await read("missing")).isError, true);
});

test("fork fetch reaches beyond page five, excludes later history, reports exhaustion and read failures", async t => {
  const { ref, writes, open, paseo } = fixture(t);
  let calls = 0;
  ref.timeline.refetch = async ({ cursor }) => {
    calls++;
    const seq = (cursor?.seq ?? 11) - 1;
    return { entries: [entry(seq)], hasOlder: seq > 3, startCursor: { epoch: "e", seq } };
  };
  const fork = seq => open({ ...child, metadata: { ...child.metadata, [forkSeqKey]: seq } });
  const result = await fork(3);
  const prompt = result.appendSystemPrompt.join("");
  assert.equal(calls, 8);
  assert.match(prompt, /reply-3/);
  assert.doesNotMatch(prompt, /reply-4|coverage is incomplete/);
  const updates = result.tools.find(tool => tool.name === "get_parent_latest_updates");
  const read = () => updates.execute({}, { agent: child, paseo });
  assert.match((await read()).text, /reply-4/);
  calls = 0;
  ref.timeline.refetch = async () => {
    const seq = 50 - calls++;
    return { entries: [entry(seq)], hasOlder: true, startCursor: { epoch: "e", seq } };
  };
  assert.match((await fork(3)).appendSystemPrompt.join(""), /coverage is incomplete/);
  assert.equal(calls, 12);
  assert.match((await read()).text, /coverage is incomplete/);
  ref.timeline.refetch = async () => { throw Error("offline"); };
  assert.match((await read()).text, /Could not read/);
  assert.match((await fork(3)).appendSystemPrompt.join(""), /Could not read/);
  assert.deepEqual(writes, []);
});

test("missing fork cursor is patched without blocking open, title skips quote and note", { timeout: 2000 }, async t => {
  const { ref, hook, open, writes } = fixture(t);
  ref.setMetadata = patch => { writes.push(patch); return new Promise(() => {}); };
  await open(child);
  assert.deepEqual(writes, [{ [forkSeqKey]: 8 }]);
  ref.setMetadata = async patch => writes.push(patch);
  ref.timeline.refetch = async () => ({ entries: [{ item: { type: "user_message", text: "> quote\nNote: hidden\n\nActual question" } }] });
  await hook("turn.before", { agent: child, turnId: "a" });
  assert.equal(writes.at(-1)[asideTitleKey], "Actual question");
});

test("an unscoped picker cannot start a search, including a nonempty keyword", async t => {
  const { rpc, invoke, paseo } = fixture(t);
  let lists = 0, reads = 0;
  paseo.agents.list = async () => {
    lists++;
    return { entries: [{ agent: main }, { agent: { ...main, workspaceId: "foreign" } }] };
  };
  paseo.agents.ref = () => ({ timeline: { refetch: async () => {
    reads++;
    return { entries: [entry(1, "private")] };
  } } });
  // The native attachment picker sends exactly { query } on SDK 0.22.1.
  assert.deepEqual(await rpc(citeSearchRpc, { query: "private" }), { items: [] });
  assert.equal(citeSearchRpc.input.safeParse({ query: "private", workspaceId: "  " }).success, false);
  for (const workspaceId of [undefined, null, "", "  "]) {
    assert.deepEqual(await invoke(citeSearchRpc, { workspaceId, query: "private" }), { items: [] });
  }
  assert.equal(lists, 0);
  assert.equal(reads, 0);
});

test("citation search scopes twice, caps concurrent reads, preserves order, isolates errors and caches", async t => {
  const { rpc, paseo } = fixture(t);
  const allowed = Array.from({ length: 8 }, (_, i) => ({ id: String(i), workspaceId: "w" }));
  const agents = [...allowed, { ...main, workspaceId: undefined }, { ...main, workspaceId: "elsewhere" }, { ...main, background: true }, { ...main, archivedAt: "then" }];
  let lists = 0, active = 0, peak = 0;
  const reads = [];
  paseo.agents.list = async ({ filter }) => {
    lists++;
    assert.equal(filter.workspaceId, "w");
    return { entries: agents.map(agent => ({ agent })) };
  };
  paseo.agents.ref = id => ({ timeline: { refetch: async () => {
    reads.push(id);
    peak = Math.max(++active, peak);
    await nextTick();
    active--;
    if (id === "3") throw Error("unavailable");
    return { entries: [entry(1, "answer " + id)] };
  } } });
  assert.deepEqual(await rpc(citeSearchRpc, { query: "  " }), { items: [] });
  assert.equal(lists, 0);
  const search = query => rpc(citeSearchRpc, { workspaceId: "w", query });
  const { items } = await search("");
  assert.deepEqual(reads, allowed.map(a => a.id));
  assert.equal(peak, 4);
  assert.deepEqual(items.map(item => item.title), ["0","1","2","4","5","6","7"].map(id => "answer " + id));
  assert.equal((await search("ANSWER 7")).items.length, 1);
  assert.deepEqual(reads.slice(8), ["3"]);
});

test("citation search drops replies if the timeline identifies another agent or workspace", async t => {
  const { rpc, paseo } = fixture(t);
  paseo.agents.list = async () => ({ entries: [{ agent: main }] });
  for (const response of [
    { agentId: "different" }, { agent: { ...main, workspaceId: "other" } },
    { agent: { ...main, workspaceId: undefined } }, { agent: { ...main, background: true } },
  ]) {
    paseo.agents.ref = () => ({ timeline: { refetch: async () => ({ ...response, entries: [entry(1)] }) } });
    assert.deepEqual(await rpc(citeSearchRpc, { query: "reply", workspaceId: "w" }), { items: [] });
  }
});

test("Prism message keys and interpolation parameters match in English and Chinese", () => {
  const { en, "zh-CN": zh } = prismMessages.resources;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const args = value => (value.match(/{{\w+}}/g) ?? []).sort();
  for (const key of Object.keys(en)) assert.deepEqual(args(en[key]), args(zh[key]), key);
  assert.match(zh.sideSettingHint, /手动清理/);
});

test("/dispatch preserves core orchestration guidance and concise fallback without verbose mode-check manual", () => {
  const { en, "zh-CN": zh } = prismMessages.resources;
  assert.match(en.dispatchDelegate, /role lock/i);
  assert.match(en.dispatchDelegate, /1\/2\/3-layer/i);
  assert.match(zh.dispatchDelegate, /角色一致性锁/);
  assert.match(zh.dispatchDelegate, /1\/2\/3\s*层分流/);
  for (const { dispatchDelegate } of Object.values(prismMessages.resources)) {
    assert.match(dispatchDelegate, /matter_spawn_agent[\s\S]*create_agent/);
    assert.ok(dispatchDelegate.includes("maxL2Concurrency"), "maxL2Concurrency");
    assert.equal(dispatchDelegate.includes("get_agent_status"), false, "get_agent_status");
    assert.equal(dispatchDelegate.includes("inspect_provider"), false, "inspect_provider");
    assert.equal(dispatchDelegate.includes("{{agentId}}"), false, "{{agentId}}");
  }
});

test("concurrent pickers share four slots without starving the second workspace", async t => {
  const { rpc, paseo } = fixture(t);
  let active = 0, peak = 0;
  paseo.agents.list = async ({ filter: { workspaceId } }) => ({
    entries: Array.from({ length: 5 }, (_, i) => ({ agent: { id: workspaceId + i, workspaceId } })),
  });
  paseo.agents.ref = id => ({ timeline: { refetch: async () => {
    peak = Math.max(peak, ++active);
    await nextTick();
    active--;
    return { entries: [entry(1, id)] };
  } } });
  const results = await Promise.all(["a", "b"].map(workspaceId => rpc(citeSearchRpc, { workspaceId, query: "" })));
  assert.equal(peak, 4);
  assert.deepEqual(results.map(r => r.items.map(item => item.title)), [["a0","a1","a2","a3","a4"], ["b0","b1","b2","b3","b4"]]);
});

test("citation timeout isolates the stalled timeline and cached text expires after five seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { rpc, paseo } = fixture(t);
  let reads = 0;
  paseo.agents.list = async () => ({ entries: [{ agent: main }, { agent: { ...main, id: "slow" } }] });
  paseo.agents.ref = id => ({ timeline: { refetch: async () => {
    if (id === "slow") return new Promise(() => {});
    return { entries: [entry(++reads)] };
  } } });
  const search = async () => {
    const pending = rpc(citeSearchRpc, { query: "", workspaceId: "w" });
    await nextTick();
    t.mock.timers.tick(1501);
    return (await pending).items.map(item => item.title);
  };
  assert.deepEqual(await search(), ["reply-1"]);
  assert.deepEqual(await search(), ["reply-1"]);
  t.mock.timers.tick(2000);
  assert.deepEqual(await search(), ["reply-2"]);
});

test("four stalled SDK reads lose their leases, late completions cannot release new slots", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { rpc, paseo } = fixture(t);
  const calls = [];
  paseo.agents.list = async ({ filter: { workspaceId } }) => ({
    entries: Array.from({ length: 4 }, (_, i) => ({ agent: { id: workspaceId + i, workspaceId } })),
  });
  paseo.agents.ref = id => ({ timeline: { refetch: () => new Promise(resolve => {
    calls.push(() => resolve({ entries: [entry(1, id)] }));
  }) } });
  const search = workspaceId => rpc(citeSearchRpc, { workspaceId, query: "" });
  const stalled = search("stalled");
  await nextTick();
  assert.equal(calls.length, 4);
  t.mock.timers.tick(1501);
  assert.deepEqual((await stalled).items, []);
  const next = search("next");
  const queued = search("queued");
  await nextTick();
  assert.equal(calls.length, 8);
  for (const finish of calls.slice(0, 4)) finish();
  await nextTick();
  assert.equal(calls.length, 8);
  for (const finish of calls.slice(4)) finish();
  assert.equal((await next).items.length, 4);
  await nextTick();
  assert.equal(calls.length, 12);
  for (const finish of calls.slice(8)) finish();
  assert.equal((await queued).items.length, 4);
});

test("a burst of expired pickers cannot consume the next set of leases", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { rpc, paseo } = fixture(t);
  const started = [];
  paseo.agents.list = async ({ filter: { workspaceId } }) => ({
    entries: Array.from({ length: 4 }, (_, i) => ({ agent: { id: workspaceId + i, workspaceId } })),
  });
  paseo.agents.ref = id => ({ timeline: { refetch: async () => {
    started.push(id);
    if (!id.startsWith("fresh")) return new Promise(() => {});
    return { entries: [entry(1, id)] };
  } } });
  const search = workspaceId => rpc(citeSearchRpc, { query: "", workspaceId });
  const burst = Promise.all(Array.from({ length: 24 }, (_, i) => search("stalled-" + i + "-")));
  await nextTick();
  assert.equal(started.length, 4);
  t.mock.timers.tick(1501);
  await burst;
  assert.equal(started.length, 4);
  const result = await Promise.race([search("fresh"), nextTick(null)]);
  assert.equal(result?.items.length, 4);
});

test("citation cleanup settles waiting and active pickers without another timer tick", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { rpc, paseo, cleanup } = fixture(t);
  let reads = 0;
  paseo.agents.list = async ({ filter: { workspaceId } }) => workspaceId === "listing" ? new Promise(() => {}) : ({
    entries: Array.from({ length: 4 }, (_, i) => ({ agent: { id: workspaceId + i, workspaceId } })),
  });
  paseo.agents.ref = () => ({ timeline: { refetch: () => {
    reads++;
    return new Promise(() => {});
  } } });
  const queries = ["running", "waiting", "listing"].map(workspaceId => rpc(citeSearchRpc, { workspaceId, query: "" }));
  await nextTick();
  assert.equal(reads, 4);
  await cleanup();
  assert.deepEqual(await Promise.race([Promise.all(queries), nextTick("still pending")]),
    [{ items: [] }, { items: [] }, { items: [] }]);
  assert.equal(reads, 4);
});

// Exercise actual TSX callbacks without initializing React Native or a live host.
function loadClient(fileName, modules) {
  const { outputText } = ts.transpileModule(readFileSync(new URL("../" + fileName, import.meta.url), "utf8"), {
    fileName, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  const emptyUi = new Proxy({}, { get: () => () => {} });
  runInNewContext(outputText, { exports, require: id => modules[id] ?? emptyUi }, { filename: fileName });
  return exports;
}

test("cold settings keep commands off, reloads retain the last ready snapshot", () => {
  let state = { status: "loading" };
  let orchState = { status: "loading" };
  const preferences = loadClient("client/settings.tsx", {
    "@getpaseo/plugin": sdk, zod: { z },
    "react-native": { StyleSheet: { create: x => x } },
    "../shared/matter-settings": matterSettingsMod,
    "../shared/preferences-settings": preferencesSettingsMod,
    "@getpaseo/plugin/client": {
      useSettings: def => (def?.id === "matter-orchestration" ? orchState : state),
    },
  });
  const contributions = new Map();
  const client = new Proxy({ i18n: { t: (_, key) => key } }, {
    get: (obj, key) => obj[key] ?? (entry => contributions.set(entry?.id ?? entry?.name, entry)),
  });
  const plugin = loadClient("index.client.tsx", {
    zod: { z }, "./client/settings": preferences,
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }) },
    "./shared/matter-contracts": { MATTER_PANEL_ID: "matter-board" },
    "./client/matter/board-panel": { createMatterBoardPanel: () => "panel" },
    "./client/icons": { companionIcons: {} }, "./client/messages": { prismMessages },
  });
  plugin.default(client);
  const board = contributions.get("open-matter-board");
  const restore = () => contributions.get("matter-board").Component({});
  const open = () => board.onSelect({ workspaceLayout: { open() {}, explorer: { show() {} } } });
  assert.throws(open, /settingsLoading/);
  assert.equal(restore(), null);
  const coldPrefs = preferences.useCompanionPreferences();
  assert.equal(coldPrefs.enableCompanion, false);
  assert.equal(coldPrefs.enableSelectionBar, false);
  assert.equal(coldPrefs.enableMatterBoard, false);
  assert.equal(coldPrefs.chatTypographyEnabled, false);
  assert.equal(coldPrefs.chatTypographyDensity, "efficient");
  assert.equal(preferences.useVisualRepliesEnabled(), false);
  const values = { ...preferences.defaultPreferences, enableCompanion: false, enableMatterBoard: false };
  state = { status: "ready", values };
  assert.deepEqual(preferences.useCompanionPreferences(), values);
  assert.throws(open, /boardDisabled/);
  for (const status of ["loading", "invalid", "error"]) {
    state = { status };
    assert.deepEqual(preferences.useCompanionPreferences(), values);
    assert.deepEqual(preferences.getLatestCompanionPreferences(), values);
    assert.throws(open, status === "loading" ? /settingsLoading/ : /settingsUnavailable/);
    assert.equal(restore(), null);
  }
  state = { status: "ready", values: preferences.defaultPreferences };
  assert.equal(restore().type, "panel");
  assert.doesNotThrow(open);
  state = { status: "loading" };
  assert.equal(restore().type, "panel");
  orchState = {
    status: "ready",
    values: { ...matterSettingsMod.DEFAULT_MATTER_ORCHESTRATION_SETTINGS, enableVisualReplies: true },
  };
  assert.equal(preferences.useVisualRepliesEnabled(), true);
  orchState = { status: "error" };
  assert.equal(preferences.useVisualRepliesEnabled(), false);
  assert.equal(preferences.visualRepliesMessageKey(), "settingsUnavailable");
});

test("settings merge rapid edits, preserve newer host changes and allow retry with the board off", () => {
  const slots = [], saves = [], orchSaves = [], errors = [];
  let cursor = 0, effects = [], retries = 0;
  const settings = {
    status: "ready", revision: "r1",
    save: (values, revision) => new Promise(resolve => saves.push({ values, revision, resolve })),
    reload: () => retries++,
  };
  const orchSettings = {
    status: "ready", revision: "o1",
    values: { ...matterSettingsMod.DEFAULT_MATTER_ORCHESTRATION_SETTINGS },
    save: (values, revision) => new Promise(resolve => orchSaves.push({ values, revision, resolve })),
    reload: () => {},
  };
  function useState(value) {
    const i = cursor++;
    if (!(i in slots)) slots.push(value);
    return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
  }
  const controls = new Map();
  const jsx = (type, props) => controls.set(props.label ?? type, props);
  const ui = loadClient("client/settings.tsx", {
    "@getpaseo/plugin": sdk, zod: { z },
    react: { useState, useRef: current => useState({ current })[0], useEffect: fn => { effects.push(fn); } },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": { StyleSheet: { create: x => x } },
    "../shared/matter-settings": matterSettingsMod,
    "../shared/preferences-settings": preferencesSettingsMod,
    "@getpaseo/plugin/client": {
      useSettings: def => (def?.id === "matter-orchestration" ? { ...orchSettings } : { ...settings }),
      useTranslation: () => ({ t: key => key }),
    },
    "@getpaseo/plugin/client/ui": { useToast: () => ({ error: message => errors.push(message) }) },
    "./matter/settings-section": { MatterOrchestrationSettingsSection: "host" },
  });
  settings.values = ui.defaultPreferences;
  function render() {
    cursor = 0;
    effects = [];
    controls.clear();
    ui.CompanionSettingsScreen({ theme: { colors: {} }, layout: {} });
    for (const runEffect of effects) runEffect();
  }
  render();
  controls.get("boardSetting").onValueChange(false);
  render();
  assert.ok(controls.has("host"));
  controls.get("visualSetting").onValueChange(false);
  controls.get("sideSetting").onValueChange(false);
  render();
  assert.equal(orchSaves.length, 1);
  assert.equal(orchSaves[0].revision, "o1");
  assert.equal(orchSaves[0].values.enableVisualReplies, false);
  orchSaves[0].resolve(true);
  saves[0].resolve(true);
  return nextTick().then(() => {
    render();
    assert.equal(saves.length, 1);
    assert.equal(controls.get("boardSetting").value, false);
    settings.values = { ...saves[0].values, enableSelectionBar: false };
    settings.revision = "r2";
    render();
    render();
    assert.deepEqual(saves.map(save => save.revision), ["r1", "r2"]);
    for (const key of ["enableCompanion", "enableSelectionBar", "enableMatterBoard"]) {
      assert.equal(saves[1].values[key], false, key);
    }
    assert.equal("enableVisualReplies" in saves[1].values, false);
    settings.status = "loading";
    render();
    assert.equal(controls.get("boardSetting").value, false);
    assert.equal(controls.get("boardSetting").disabled, true);
    assert.equal(controls.get("selectionSetting").value, false);
    settings.status = "error";
    render();
    controls.get("retry").onPress();
    assert.equal(retries, 1);
    settings.status = "ready";
    settings.saveError = "latest revision conflict";
    saves[1].resolve(false);
    return nextTick().then(() => {
      render();
      assert.deepEqual(errors, ["latest revision conflict"]);
    });
  });
});

test("all side-chat entry points, board and visual commands honor guards, image messages stay native", async () => {
  const preferences = { enableCompanion: true, enableMatterBoard: false };
  let visualRepliesEnabled = false;
  const contributions = new Map();
  const client = new Proxy({ i18n: { t: (_, key) => key } }, {
    get: (obj, key) => obj[key] ?? (entry => contributions.set(entry?.id ?? entry?.name, entry)),
  });
  const plugin = loadClient("index.client.tsx", {
    zod: { z }, "./client/companion/quote-format": { parseQuotedUserMessage },
    "./client/companion/pill": { canLaunchSideChat, createSideChatComposerPill() {}, createSideChatBringBackPill() {} },
    "./client/settings": {
      getLatestCompanionPreferences: () => preferences,
      getLatestVisualRepliesEnabled: () => visualRepliesEnabled,
      useVisualRepliesEnabled: () => visualRepliesEnabled,
      preferenceMessageKey: key => key,
      visualRepliesMessageKey: () => "visualDisabled",
    },
    "./client/icons": { companionIcons: {} }, "./client/messages": { prismMessages },
  });
  plugin.default(client);
  assert.equal(contributions.has("btw"), false);
  assert.equal(contributions.has("visual-demo"), true);
  const context = { agent: child, args: "question" };
  for (const name of ["side", "cmd-open-aside", "companion.open-aside"]) {
    const { onSelect, onSubmit, run } = contributions.get(name);
    await assert.rejects((onSelect ?? onSubmit ?? run)(context), /sideUnsupported/);
  }
  assert.throws(() => contributions.get("open-matter-board").onSelect({}), /boardDisabled/);
  await assert.rejects(contributions.get("visual").onSubmit(context), /visualDisabled/);
  visualRepliesEnabled = true;
  await assert.rejects(contributions.get("visual-demo").onSubmit({ args: "x".repeat(161) }), /demoTitleTooLong/);
  const { transform } = contributions.get("quoted-user-message");
  const item = { text: "> quoted\n\nmy question" };
  assert.ok(transform({ item }).items.length);
  assert.equal(transform({ item: { ...item, images: [{}] } }), undefined);
});
