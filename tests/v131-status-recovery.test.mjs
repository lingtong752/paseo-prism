import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";
import {
  buildWorkspaceBoardSnapshot,
  isAgentSelfRecoveredFromError,
} from "../server/matter/board-engine.ts";
import { selectActivityProbeCandidates } from "../server/matter/activity-probe.ts";
import { HostAgentDirectoryCache } from "../server/matter/host-agent-cache.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import { createMatterAgentTools } from "../server/matter/tools.ts";
import {
  boardAcceptDeliverableRpc,
  boardClearAttentionRpc,
  boardCompleteMatterRpc,
} from "../shared/matter-contracts.ts";
import {
  buildMatterAcceptanceSummary,
  MATTER_ID_LABEL,
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROLE_LABEL,
  MATTER_ROOT_AGENT_ID_LABEL,
} from "../shared/matter-domain.ts";
import { normalizeOrchestrationSettings } from "../shared/matter-settings.ts";
import {
  partitionBoardMattersV21,
  summarizeBoardSnapshotSignal,
} from "../client/matter/model.ts";
import { classifyAgentLiveStatus } from "../client/status/model.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);

function loadWithExtraExports(repoRelPath, extraExportNames, stubs = {}) {
  const absPath = path.join(REPO_ROOT, repoRelPath);
  const raw = readFileSync(absPath, "utf8");
  const appended = `${raw}\nexport { ${extraExportNames} };\n`;
  const { outputText } = ts.transpileModule(appended, {
    fileName: absPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const cache = new Map();
  const resolveLocal = (fromDir, spec) => {
    const base = path.resolve(fromDir, spec);
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
      try {
        readFileSync(candidate, "utf8");
        return candidate;
      } catch {
        // try next
      }
    }
    return null;
  };
  const loadFile = (filePath, customSource) => {
    if (!customSource && cache.has(filePath)) return cache.get(filePath).exports;
    const src = customSource ?? readFileSync(filePath, "utf8");
    const js = customSource
      ? outputText
      : ts.transpileModule(src, {
          fileName: filePath,
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
            esModuleInterop: true,
          },
        }).outputText;
    const mod = { exports: {} };
    cache.set(filePath, mod);
    const dir = path.dirname(filePath);
    const req = (spec) => {
      if (Object.prototype.hasOwnProperty.call(stubs, spec)) return stubs[spec];
      if (spec.startsWith(".")) {
        const target = resolveLocal(dir, spec);
        if (target) return loadFile(target);
      }
      if (spec === "zod") return nodeRequire("zod");
      throw new Error(`Unexpected require(${JSON.stringify(spec)}) in ${filePath}`);
    };
    new Function("require", "module", "exports", js)(req, mod, mod.exports);
    return mod.exports;
  };
  return loadFile(absPath, appended);
}

function makeAgent(id, overrides = {}) {
  const createdAt = overrides.createdAt ?? "2026-12-29T03:00:00.000Z";
  return {
    id,
    workspaceId: overrides.workspaceId ?? "ws-main",
    parentAgentId: overrides.parentAgentId ?? null,
    provider: overrides.provider ?? "codex",
    cwd: overrides.cwd ?? "/repo",
    title: overrides.title ?? id,
    status: overrides.status ?? "idle",
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
    archivedAt: overrides.archivedAt ?? null,
    background: overrides.background ?? false,
    metadata: overrides.metadata ?? {},
    labels: overrides.labels ?? {},
    pendingPermissions: overrides.pendingPermissions ?? [],
    activeTurn: overrides.activeTurn ?? null,
    nextTurnPending: overrides.nextTurnPending ?? false,
    backgroundWork: overrides.backgroundWork ?? { count: 0 },
    attentionReason: overrides.attentionReason ?? null,
    attentionTimestamp: overrides.attentionTimestamp ?? null,
    lastError: overrides.lastError ?? undefined,
    requiresAttention: overrides.requiresAttention ?? false,
    ...overrides,
  };
}

test("v1.3.1 Status Recovery 1: HostAgentDirectoryCache clears stale lastError and error attentionReason on turn_before and completed turn_after", () => {
  const cache = new HostAgentDirectoryCache();
  const failed = makeAgent("w-1", {
    status: "error",
    attentionReason: "error",
    attentionTimestamp: "2026-12-29T03:12:00.000Z",
    lastError: "HTTP 403 Forbidden",
  });
  cache.replaceAll([failed]);

  cache.patchFromHook({ event: "turn_before", agent: failed, turnId: "t-2" });
  const resumed = cache.getAgent("w-1");
  assert.equal(resumed.status, "running");
  assert.equal(resumed.lastError, undefined);
  assert.equal(resumed.attentionReason, null);
  assert.equal(resumed.attentionTimestamp, null);

  // Also handle turn_after(completed) directly when turn_before was missed
  cache.replaceAll([
    makeAgent("w-2", {
      status: "error",
      attentionReason: "error",
      attentionTimestamp: "2026-12-29T03:12:00.000Z",
      lastError: "HTTP 403 Forbidden",
    }),
  ]);
  cache.patchFromHook({
    event: "turn_after",
    agent: cache.getAgent("w-2"),
    outcome: { kind: "completed" },
  });
  const completed = cache.getAgent("w-2");
  assert.equal(completed.status, "idle");
  assert.equal(completed.lastError, undefined);
  assert.equal(completed.attentionReason, null);
});

test("v1.3.1 Status Recovery 2: failed child resumed by parent (running or completed later turn) clears error even if daemon snapshot retains stale lastError/attentionReason", () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("l0-root", { title: "主会话" });
  const lead = makeAgent("l1-lead", {
    parentAgentId: root.id,
    title: "修复主线",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-1" },
  });
  const child = makeAgent("l2-worker", {
    parentAgentId: lead.id,
    title: "L2-Fix",
    status: "running",
    activeTurn: { turnId: "t-2", startedAt: "2026-12-29T03:15:00.000Z" },
    attentionReason: "error",
    attentionTimestamp: "2026-12-29T03:12:00.000Z",
    lastError: "stale 403 error",
    labels: {
      [MATTER_ROLE_LABEL]: "worker",
      [MATTER_ID_LABEL]: "mtr-1",
      [MATTER_PARENT_LEAD_ID_LABEL]: lead.id,
    },
  });

  const snapRunning = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, child],
    store,
    focusedAgentId: root.id,
  });
  const runningCard = snapRunning.matters[0];
  assert.equal(runningCard.status, "working");
  assert.equal(runningCard.hasLiveError, false);
  assert.equal(runningCard.attentions.length, 0);
  assert.equal(runningCard.executors[0].runtimeStatus, "running");
  assert.equal(runningCard.executors[0].lastError, null);

  // After child completes recovery turn, stale daemon lastError/attentionReason AND drifted updatedAt (> turnEndedAt) stay cleared
  store.recordTurnBefore(child.id, "ws-main", "t-2");
  store.recordTurnAfter(child.id, "ws-main", { kind: "completed" }, "t-2");
  const runtimeAfterComplete = store.getRuntime(child.id);
  const driftedUpdatedAt = new Date(Date.parse(runtimeAfterComplete.turnEndedAt) + 30_000).toISOString();
  const childIdle = makeAgent("l2-worker", {
    ...child,
    status: "idle",
    activeTurn: null,
    attentionReason: "error",
    attentionTimestamp: "2026-12-29T03:12:00.000Z",
    lastError: "stale 403 error",
    updatedAt: driftedUpdatedAt,
  });
  assert.equal(isAgentSelfRecoveredFromError(childIdle, runtimeAfterComplete), true);
  store.upsertMatter("mtr-1", {
    matterId: "mtr-1",
    workspaceId: "ws-main",
    reportedStatus: "review",
    reportedAt: new Date(Date.parse(runtimeAfterComplete.turnEndedAt) + 5_000).toISOString(),
  });
  const snapReview = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, childIdle],
    store,
    focusedAgentId: root.id,
  });
  const reviewCard = snapReview.matters[0];
  assert.equal(reviewCard.status, "review");
  assert.equal(reviewCard.hasLiveError, false);
  assert.equal(reviewCard.attentions.length, 0);
  assert.equal(reviewCard.acceptance.readyForAcceptance, true);
  assert.equal(reviewCard.executors[0].runtimeStatus, "idle");
  assert.equal(reviewCard.executors[0].lastError, null);
});

test("v1.3.1 Status Recovery 3: historical L2 error is superseded when L1 recovers via active turn, replacement child, or matter_update, while unrecovered/same-wave/newer errors still surface", () => {
  const store = new MatterBoardStore({ persist: false });
  const baseMs = Date.now();
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();
  const root = makeAgent("l0-root", { title: "主会话", createdAt: iso(-600) });
  const lead = makeAgent("l1-lead", {
    parentAgentId: root.id,
    title: "Prism v1.3.1 修复主线",
    createdAt: iso(-600),
    updatedAt: iso(-300),
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-v131" },
  });
  const failedL2 = makeAgent("l2-fail", {
    parentAgentId: lead.id,
    title: "L2-Fix-Server-R1",
    status: "error",
    createdAt: iso(-300),
    updatedAt: iso(-120),
    attentionTimestamp: iso(-120),
    lastError: "403 Forbidden",
    labels: {
      [MATTER_ROLE_LABEL]: "worker",
      [MATTER_ID_LABEL]: "mtr-v131",
      [MATTER_PARENT_LEAD_ID_LABEL]: lead.id,
    },
  });
  const sameWaveSibling = makeAgent("l2-same-wave", {
    parentAgentId: lead.id,
    title: "L2-Same-Wave",
    status: "running",
    createdAt: iso(-295),
    activeTurn: { turnId: "t-sw", startedAt: iso(-295) },
    labels: {
      [MATTER_ROLE_LABEL]: "worker",
      [MATTER_ID_LABEL]: "mtr-v131",
      [MATTER_PARENT_LEAD_ID_LABEL]: lead.id,
    },
  });

  // A. Same-wave sibling running (started BEFORE error) must NOT hide failedL2 error
  const snapUnrecovered = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, failedL2, sameWaveSibling],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snapUnrecovered.matters[0].status, "error");
  assert.equal(snapUnrecovered.matters[0].hasLiveError, true);
  assert.equal(snapUnrecovered.matters[0].attentions[0].source, "subagent_error");

  // A2. Same-wave sibling without batchId starting a 2nd turn AFTER error must STILL NOT hide failedL2 error
  const sameWaveSecondTurn = makeAgent("l2-same-wave", {
    ...sameWaveSibling,
    activeTurn: { turnId: "t-sw-2", startedAt: iso(-60) },
  });
  const snapSameWaveTurn2 = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, failedL2, sameWaveSecondTurn],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snapSameWaveTurn2.matters[0].status, "error");
  assert.equal(snapSameWaveTurn2.matters[0].hasLiveError, true);

  // A3. Non-status matter_update (stage/summary only without explicit status) AFTER error must NOT swallow failedL2 error
  store.upsertMatter("mtr-v131", {
    matterId: "mtr-v131",
    workspaceId: "ws-main",
    reportedStatus: "working",
    reportedAt: iso(-200),
  });
  store.upsertMatter("mtr-v131", {
    matterId: "mtr-v131",
    workspaceId: "ws-main",
    stage: "持续推进",
    summary: "补充进度但未确认恢复",
    reportedAt: iso(-60),
  });
  const snapProgressOnly = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, failedL2],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snapProgressOnly.matters[0].status, "error");
  assert.equal(snapProgressOnly.matters[0].hasLiveError, true);

  // B. Lead starts an active recovery turn AFTER error -> status turns "working", hasLiveError false
  const leadRecovering = makeAgent("l1-lead", {
    ...lead,
    status: "running",
    activeTurn: { turnId: "t-rec", startedAt: iso(-60) },
  });
  const snapRecovering = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, leadRecovering, failedL2],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snapRecovering.matters[0].status, "working");
  assert.equal(snapRecovering.matters[0].hasLiveError, false);

  // C. If Lead goes idle WITHOUT replacement child and WITHOUT matter_update -> error resurfaces
  const snapStillBroken = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, failedL2],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snapStillBroken.matters[0].status, "error");
  assert.equal(snapStillBroken.matters[0].hasLiveError, true);

  // D. Lead spawns replacement worker AFTER error and reports review -> historical error stays superseded
  const replacementL2 = makeAgent("l2-replacement", {
    parentAgentId: lead.id,
    title: "L2-Fix-Server-R1b",
    status: "idle",
    createdAt: iso(-30),
    updatedAt: iso(-10),
    labels: {
      [MATTER_ROLE_LABEL]: "worker",
      [MATTER_ID_LABEL]: "mtr-v131",
      [MATTER_PARENT_LEAD_ID_LABEL]: lead.id,
    },
  });
  store.recordTurnBefore(replacementL2.id, "ws-main", "t-r1b");
  store.recordTurnAfter(replacementL2.id, "ws-main", { kind: "completed" }, "t-r1b");
  store.upsertMatter("mtr-v131", {
    matterId: "mtr-v131",
    workspaceId: "ws-main",
    reportedStatus: "review",
    needsUser: false,
    reportedAt: iso(10),
  });
  const snapRecovered = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, failedL2, replacementL2],
    store,
    focusedAgentId: root.id,
  });
  const recoveredCard = snapRecovered.matters[0];
  assert.equal(recoveredCard.status, "review");
  assert.equal(recoveredCard.hasLiveError, false);
  assert.equal(recoveredCard.attentions.length, 0);
  assert.equal(recoveredCard.acceptance.readyForAcceptance, true);

  // E. A brand-new L2 failing AFTER reportedAt MUST surface as error again
  const newerFail = makeAgent("l2-newer-fail", {
    parentAgentId: lead.id,
    title: "L2-CR-Crash",
    status: "error",
    createdAt: iso(20),
    updatedAt: iso(30),
    attentionTimestamp: iso(30),
    lastError: "crash",
    labels: {
      [MATTER_ROLE_LABEL]: "worker",
      [MATTER_ID_LABEL]: "mtr-v131",
      [MATTER_PARENT_LEAD_ID_LABEL]: lead.id,
    },
  });
  const snapNewerFail = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, failedL2, replacementL2, newerFail],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snapNewerFail.matters[0].status, "error");
  assert.equal(snapNewerFail.matters[0].hasLiveError, true);
  assert.deepEqual(
    snapNewerFail.matters[0].attentions.map((a) => a.agentId),
    ["l2-newer-fail"],
  );
  const supersededExec = snapNewerFail.matters[0].executors.find((e) => e.agentId === "l2-fail");
  const newerFailExec = snapNewerFail.matters[0].executors.find((e) => e.agentId === "l2-newer-fail");
  assert.equal(supersededExec?.errorSuperseded, true);
  assert.equal(supersededExec?.lastError, null);
  assert.equal(supersededExec?.runtimeStatus, "idle");
  assert.equal(newerFailExec?.errorSuperseded, undefined);
  assert.equal(newerFailExec?.runtimeStatus, "error");
});

test("v1.3.1 Status Recovery 4: matter_update({ clearAttention: true }) succeeds when historical failed worker was superseded by newer healthy worker", async () => {
  const store = new MatterBoardStore({ persist: false });
  const baseMs = Date.now();
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();
  const root = makeAgent("l0-root", { title: "主会话" });
  const lead = makeAgent("l1-lead", {
    parentAgentId: root.id,
    title: "修复主线",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-clr" },
  });
  const deadWorker = makeAgent("w-dead", {
    parentAgentId: lead.id,
    status: "error",
    createdAt: iso(-300),
    updatedAt: iso(-120),
    attentionTimestamp: iso(-120),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-clr" },
  });
  const freshWorker = makeAgent("w-fresh", {
    parentAgentId: lead.id,
    status: "idle",
    createdAt: iso(-30),
    updatedAt: iso(-10),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-clr" },
  });
  const hostCache = new HostAgentDirectoryCache();
  hostCache.replaceAll([root, lead, deadWorker, freshWorker]);
  store.linkAgentToMatter(lead.id, "mtr-clr", "ws-main", { leadAgentId: lead.id });
  store.linkAgentToMatter(deadWorker.id, "mtr-clr", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(freshWorker.id, "mtr-clr", "ws-main", { leadAgentId: null });

  const agentsById = new Map([root, lead, deadWorker, freshWorker].map((a) => [a.id, a]));
  const paseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => (agentsById.has(id) ? { agent: agentsById.get(id) } : null),
      }),
    },
  };
  const tools = createMatterAgentTools({
    store,
    hostCache,
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  const updateTool = tools.find((tool) => tool.name === "matter_update");
  const res = await updateTool.execute(
    { matterId: "mtr-clr", clearAttention: true, status: "review", summary: "已恢复完成" },
    { agent: lead, paseo },
  );
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent.cleared, true);
  assert.equal(res.structuredContent.reportedStatus, "review");
});

test("v1.3.1 Status Recovery 5: done matters never compute readyForAcceptance=true and never leak into review section or reviewCount", () => {
  const store = new MatterBoardStore({ persist: false });
  const root = makeAgent("l0-root", { title: "主会话" });
  const doneLead = makeAgent("l1-done", {
    parentAgentId: root.id,
    title: "Prism P1-B 投递队列持久化",
    status: "closed",
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-done" },
  });
  store.linkAgentToMatter(doneLead.id, "mtr-done", "ws-main", { leadAgentId: doneLead.id });
  store.recordDeliveryResult({
    resultId: "res-done-1",
    matterId: "mtr-done",
    batchId: "b-done",
    agentId: doneLead.id,
    workspaceId: "ws-main",
    title: "Prism P1-B",
    provider: "codex",
    model: "gpt-5.4",
    outcome: "completed",
    headline: "已完成",
    excerpt: "已完成",
    durationMs: 5000,
    finishedAt: "2026-12-29T03:00:00.000Z",
    acceptedAt: null,
  });

  const snap = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, doneLead],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(snap.matters.length, 1);
  assert.equal(snap.matters[0].status, "done");
  assert.equal(snap.matters[0].acceptance.readyForAcceptance, false);

  // Direct domain helper guard for done & active primary
  const doneSummary = buildMatterAcceptanceSummary({
    executors: [
      {
        agentId: "w-1",
        matterId: "mtr-done",
        workspaceId: "ws-main",
        parentAgentId: "l1-done",
        role: "worker",
        title: "w-1",
        provider: "codex",
        model: null,
        modeId: null,
        executionState: "done",
        runtimeStatus: "idle",
        attentionKind: "none",
        pendingPermissionCount: 0,
        lastError: null,
        archived: false,
        currentTurn: null,
      },
    ],
    batches: [],
    results: [],
    hasBlockingAttention: false,
    archived: false,
    matterStatus: "done",
  });
  assert.equal(doneSummary.readyForAcceptance, false);

  const activePrimarySummary = buildMatterAcceptanceSummary({
    executors: [
      {
        agentId: "w-1",
        matterId: "mtr-work",
        workspaceId: "ws-main",
        parentAgentId: "l1-work",
        role: "worker",
        title: "w-1",
        provider: "codex",
        model: null,
        modeId: null,
        executionState: "done",
        runtimeStatus: "idle",
        attentionKind: "none",
        pendingPermissionCount: 0,
        lastError: null,
        archived: false,
        currentTurn: null,
      },
    ],
    batches: [],
    results: [],
    hasBlockingAttention: false,
    archived: false,
    matterStatus: "working",
    hasActivePrimary: true,
  });
  assert.equal(activePrimarySummary.readyForAcceptance, false);

  // Client partitionBoardMattersV21 & summarizeBoardSnapshotSignal MUST put done card in done even with stale readyForAcceptance: true
  const staleDoneCard = {
    agentId: "l1-done",
    matterId: "mtr-done",
    workspaceId: "ws-main",
    title: "Done Matter",
    status: "done",
    agentStatus: "closed",
    archived: false,
    attentions: [],
    subagents: [],
    acceptance: {
      executorCount: 1,
      activeExecutorCount: 0,
      completedExecutorCount: 1,
      failedExecutorCount: 0,
      canceledExecutorCount: 0,
      batchCount: 1,
      resultCount: 1,
      wallDurationMs: 5000,
      readyForAcceptance: true,
    },
  };
  const reviewCard = {
    ...staleDoneCard,
    agentId: "l1-review",
    matterId: "mtr-review",
    title: "Review Matter",
    status: "review",
    agentStatus: "idle",
  };
  const partitioned = partitionBoardMattersV21([staleDoneCard, reviewCard]);
  assert.deepEqual(partitioned.done.map((c) => c.agentId), ["l1-done"]);
  assert.deepEqual(partitioned.review.map((c) => c.agentId), ["l1-review"]);

  const signal = summarizeBoardSnapshotSignal({
    workspaceId: "ws-main",
    matters: [staleDoneCard],
  });
  assert.equal(signal.reviewCount, 0);
  assert.equal(signal.status, "idle");
});

test("v1.3.1 Status Recovery 6: classifyAgentLiveStatus, subagent-tree, and pill suppress superseded historical errors while honoring live resumed running and new errors", () => {
  // Resumed agent with status=running + stale attentionReason=error -> "running"
  assert.equal(
    classifyAgentLiveStatus({
      id: "w-1",
      status: "running",
      attentionReason: "error",
      requiresAttention: true,
      backgroundWork: { count: 0 },
    }),
    "running",
  );

  // pill.tsx countBoardAgents: superseded historical failed executor does not turn recovered review card back to error
  const pillMod = loadWithExtraExports(
    "client/matter/pill.tsx",
    "countBoardAgents",
    {
        react: { useEffect() {}, useMemo: (fn) => fn() },
        "react/jsx-runtime": { jsx: (t, p) => ({ type: t, props: p }), jsxs: (t, p) => ({ type: t, props: p }) },
        "@getpaseo/plugin/client": {
          useAgent: () => null,
          useAgents: () => [],
          useTranslation: () => ({ t: (k) => k }),
        },
        "../../shared/matter-contracts": { MATTER_PANEL_ID: "paseo-prism/matter-board" },
        "../../shared/matter-state": {
          deriveMatterAttentionKind: (card) => (card.status === "review" ? "review" : "none"),
        },
        "../companion/model": { isNativeSubagent: () => false, isReviewAgent: () => false, sideChatSource: () => null },
        "../icons": { companionIcons: {} },
        "../pill-harmony": { acquireHideNativeSubagentPillOnWeb: () => () => {} },
        "../settings": { areCompanionPreferencesReady: () => true, useCompanionPreferences: () => ({}) },
        "../status/display-prefs": { useSidebarDisplayPrefs: () => ({}) },
        "../status/model": { classifyAgentLiveStatus },
        "../status/status-pill": { StatusComposerPill: () => null },
        "./board-store": { useSharedWorkspaceBoard: () => ({ snapshot: null, driver: null }) },
        "./global-inbox-store": { recordSurfaceHostId() {} },
        "./messages": { matterMessages: {} },
        "./model": { formatMatterPillPresentation: () => ({}) },
        "./open-agent": { attachLegacyCompanionTabHealer: () => () => {}, healLegacyCompanionTabs() {} },
    },
  );
  const recoveredSnapshot = {
    hideDone: false,
    matters: [
      {
        agentId: "l1-lead",
        matterId: "mtr-v131",
        status: "review",
        agentStatus: "idle",
        hasLiveError: false,
        executorIds: ["w-old-fail", "w-new-ok"],
        executors: [
          { agentId: "w-old-fail", runtimeStatus: "idle", executionState: "canceled", lastError: null, errorSuperseded: true },
          { agentId: "w-new-ok", runtimeStatus: "idle", executionState: "done", lastError: null, currentTurn: { outcome: "completed" } },
        ],
        attentions: [],
      },
    ],
  };
  const pillCounts = pillMod.countBoardAgents(recoveredSnapshot, [
    { key: "error", items: [{ id: "w-old-fail" }] },
    { key: "error_stale_reason", items: [{ id: "w-new-ok" }] },
  ]);
  assert.equal(pillCounts.error, 0);
  assert.equal(pillCounts.review, 1);

  // A previously self-recovered node that suddenly transitions to a real live status="error" (key="error") MUST NOT be swallowed by stale snapshot
  const freshRealErrorCounts = pillMod.countBoardAgents(recoveredSnapshot, [
    { key: "error", items: [{ id: "w-new-ok" }] },
  ]);
  assert.equal(freshRealErrorCounts.error, 1);

  // If a brand-new error hits another executor on the same matter, ONLY the new error surfaces (superseded old fail stays suppressed)
  const newerErrorSnapshot = {
    hideDone: false,
    matters: [
      {
        agentId: "l1-lead",
        matterId: "mtr-v131",
        status: "error",
        agentStatus: "idle",
        hasLiveError: true,
        executorIds: ["w-old-fail", "w-new-fail"],
        executors: [
          { agentId: "w-old-fail", runtimeStatus: "idle", executionState: "canceled", lastError: null, errorSuperseded: true },
          { agentId: "w-new-fail", runtimeStatus: "error", executionState: "error", lastError: "new crash" },
        ],
        attentions: [{ source: "subagent_error", agentId: "w-new-fail", detail: "new crash" }],
      },
    ],
  };
  const newerPillCounts = pillMod.countBoardAgents(newerErrorSnapshot, [
    { key: "error", items: [{ id: "w-old-fail" }, { id: "w-new-fail" }] },
  ]);
  assert.equal(newerPillCounts.error, 1);

  // subagent-tree.tsx: agentTone treats running+stale error as running; Session excludes superseded dead error child
  const jsx = (type, props) => ({ type, props });
  const liveAgents = [
    {
      id: "l1-lead",
      hostId: "host",
      ref: { id: "l1-lead", hostId: "host" },
      workspaceId: "ws-main",
      parentAgentId: "root",
      status: "idle",
      createdAt: "2026-12-29T03:00:00.000Z",
      title: "修复主线",
      provider: "codex",
      model: "gpt-5.4",
      currentModeId: "full-access",
      labels: { [MATTER_ID_LABEL]: "mtr-v131", [MATTER_ROOT_AGENT_ID_LABEL]: "root" },
      backgroundWork: { count: 0 },
    },
    {
      id: "w-old-fail",
      hostId: "host",
      ref: { id: "w-old-fail", hostId: "host" },
      workspaceId: "ws-main",
      parentAgentId: "l1-lead",
      status: "error",
      createdAt: "2026-12-29T03:10:00.000Z",
      title: "L2-Fix-R1",
      provider: "codex",
      model: "gpt-5.4",
      currentModeId: "full-access",
      labels: { [MATTER_ID_LABEL]: "mtr-v131", [MATTER_PARENT_LEAD_ID_LABEL]: "l1-lead" },
      backgroundWork: { count: 0 },
    },
    {
      id: "w-new-ok",
      hostId: "host",
      ref: { id: "w-new-ok", hostId: "host" },
      workspaceId: "ws-main",
      parentAgentId: "l1-lead",
      status: "running",
      attentionReason: "error",
      createdAt: "2026-12-29T03:20:00.000Z",
      title: "L2-CR-R2",
      provider: "codex",
      model: "gpt-5.4",
      currentModeId: "full-access",
      labels: { [MATTER_ID_LABEL]: "mtr-v131", [MATTER_PARENT_LEAD_ID_LABEL]: "l1-lead" },
      backgroundWork: { count: 0 },
    },
    {
      id: "w-self-recovered-idle",
      hostId: "host",
      ref: { id: "w-self-recovered-idle", hostId: "host" },
      workspaceId: "ws-main",
      parentAgentId: "l1-lead",
      status: "idle",
      attentionReason: "error",
      createdAt: "2026-12-29T03:22:00.000Z",
      title: "L2-Recovered-Idle",
      provider: "codex",
      model: "gpt-5.4",
      currentModeId: "full-access",
      labels: { [MATTER_ID_LABEL]: "mtr-v131", [MATTER_PARENT_LEAD_ID_LABEL]: "l1-lead" },
      backgroundWork: { count: 0 },
    },
    {
      id: "w-superseded-idle",
      hostId: "host",
      ref: { id: "w-superseded-idle", hostId: "host" },
      workspaceId: "ws-main",
      parentAgentId: "l1-lead",
      status: "idle",
      createdAt: "2026-12-29T03:11:00.000Z",
      title: "L2-Superseded-Idle",
      provider: "codex",
      model: "gpt-5.4",
      currentModeId: "full-access",
      labels: { [MATTER_ID_LABEL]: "mtr-v131", [MATTER_PARENT_LEAD_ID_LABEL]: "l1-lead" },
      backgroundWork: { count: 0 },
    },
    {
      id: "w-brand-new-fail",
      hostId: "host",
      ref: { id: "w-brand-new-fail", hostId: "host" },
      workspaceId: "ws-main",
      parentAgentId: "l1-lead",
      status: "error",
      createdAt: "2026-12-29T03:25:00.000Z",
      title: "L2-New-Fail",
      provider: "codex",
      model: "gpt-5.4",
      currentModeId: "full-access",
      labels: { [MATTER_ID_LABEL]: "mtr-v131", [MATTER_PARENT_LEAD_ID_LABEL]: "l1-lead" },
      backgroundWork: { count: 0 },
    },
  ];
  const treeMod = loadWithExtraExports(
    "client/matter/subagent-tree.tsx",
    "Session, agentTone",
    {
        react: {
          useRef: (current) => ({ current }),
          useEffect() {},
          useLayoutEffect() {},
          useMemo: (fn) => fn(),
          useState: (v) => [typeof v === "function" ? v() : v, () => {}],
        },
        "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
        "react-native": { StyleSheet: { create: (v) => v }, Text: "Text", View: "View" },
        "../../shared/matter-contracts": { boardRespondPermissionRpc: {} },
        "@getpaseo/plugin/client": {
          defineTranslations: (v) => v,
          useAgent: () => null,
          useAgents: ({ where, groupBy }) =>
            liveAgents.filter(where).map((a) => (groupBy ? { ...groupBy(a), items: [a.ref] } : a.ref)),
          usePaseo: () => ({ agents: { ref: () => ({ timeline: {} }) } }),
          useRpc: () => () => Promise.resolve({}),
          useTranslation: () => ({ locale: "zh-CN", t: (k) => k }),
        },
        "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView", useToast: () => ({}) },
        "../companion/model": { sideChatSource: () => null, isReviewAgent: () => false },
        "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
        "./board-store": {
          useSharedWorkspaceBoard: () => ({
            driver: null,
            snapshot: {
              workspaceId: "ws-main",
              matters: [
                {
                  agentId: "l1-lead",
                  matterId: "mtr-v131",
                  parentAgentId: "root",
                  workspaceId: "ws-main",
                  title: "修复主线",
                  status: "error",
                  agentStatus: "idle",
                  hasLiveError: true,
                  attentions: [{ source: "subagent_error", agentId: "w-brand-new-fail", detail: "brand new crash" }],
                  subagents: [
                    { agentId: "w-new-ok", workspaceId: "ws-main", status: "running", pendingPermissionCount: 0, archived: false },
                  ],
                  batchMembers: [
                    { agentId: "w-new-ok", workspaceId: "ws-main", status: "running", pendingPermissionCount: 0, archived: false },
                    { agentId: "w-self-recovered-idle", workspaceId: "ws-main", status: "idle", pendingPermissionCount: 0, archived: false, lastError: null, turnOutcome: "completed" },
                    { agentId: "w-superseded-idle", workspaceId: "ws-main", status: "idle", pendingPermissionCount: 0, archived: false, lastError: null, errorSuperseded: true, turnOutcome: "failed" },
                    { agentId: "w-brand-new-fail", workspaceId: "ws-main", status: "error", pendingPermissionCount: 0, archived: false, lastError: "brand new crash", turnOutcome: "failed" },
                  ],
                  executors: [
                    { agentId: "w-old-fail", runtimeStatus: "idle", executionState: "canceled", lastError: null, errorSuperseded: true, archived: false },
                    { agentId: "w-new-ok", runtimeStatus: "running", executionState: "running", lastError: null, archived: false },
                    { agentId: "w-self-recovered-idle", runtimeStatus: "idle", executionState: "done", lastError: null, currentTurn: { outcome: "completed" }, archived: false },
                    { agentId: "w-superseded-idle", runtimeStatus: "idle", executionState: "canceled", lastError: null, errorSuperseded: true, archived: false },
                    { agentId: "w-brand-new-fail", runtimeStatus: "error", executionState: "error", lastError: "brand new crash", archived: false },
                  ],
                },
              ],
            },
          }),
        },
        "./execution-panel-elements": { panelColors: () => ({}) },
        "./execution-timeline": { createChildSampler: () => ({}), observeSubtasks: () => () => {} },
        "./open-agent": { openMatterAgentFromClient() {}, openMatterAgentInMainPane() {} },
        "./permission-rpc": { respondPermissionViaBoardRpc: async () => ({ ok: true }) },
        "./shared-clock": { useSharedSecondClock: () => Date.now() },
    },
  );
  assert.equal(treeMod.agentTone(liveAgents[2]), "running");
  const sessionEl = treeMod.Session({
    agentId: "root",
    host: { id: "host" },
    workspaceId: "ws-main",
    selfRef: { id: "root", hostId: "host" },
    selfTitle: "主会话",
    client: { workspaceLayout: () => ({}) },
    layout: { compact: false },
    theme: { colors: {} },
  });
  const panelProps = sessionEl.props.children[1].props;
  assert.deepEqual(
    panelProps.rows.map((r) => [r.id, r.tone]),
    [
      ["l1-lead", "done"],
      ["w-new-ok", "running"],
      ["w-self-recovered-idle", "done"],
      ["w-brand-new-fail", "error"],
    ],
  );
});

test("v1.3.1 Status Recovery 7: 2-layer peer group recovery, self-recovered lead, and resolveMatter RPCs (accept/complete/clear) succeed without stale lock", async () => {
  const store = new MatterBoardStore({ persist: false });
  const baseMs = Date.now();
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();

  // Part A: 2-layer peer worker group where earliest primary worker w-1 failed and w-2 superseded it
  const root = makeAgent("l0-root", { title: "主会话", createdAt: iso(-600) });
  const peerFail = makeAgent("w-peer-1", {
    parentAgentId: root.id,
    title: "Worker 1 (failed)",
    status: "error",
    createdAt: iso(-300),
    updatedAt: iso(-120),
    attentionTimestamp: iso(-120),
    lastError: "403 expired",
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-peer" },
  });
  store.recordTurnBefore(peerFail.id, "ws-main", "t-p1");
  store.recordTurnAfter(peerFail.id, "ws-main", { kind: "failed", error: { message: "403 expired" } }, "t-p1");
  const peerRuntime = store.getRuntime(peerFail.id);
  peerRuntime.lastErrorAt = iso(-120);

  const peerOk = makeAgent("w-peer-2", {
    parentAgentId: root.id,
    title: "Worker 2 (replacement)",
    status: "idle",
    createdAt: iso(-30),
    updatedAt: iso(-10),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-peer" },
  });
  store.recordTurnBefore(peerOk.id, "ws-main", "t-p2");
  store.recordTurnAfter(peerOk.id, "ws-main", { kind: "completed" }, "t-p2");
  store.linkAgentToMatter(peerFail.id, "mtr-peer", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(peerOk.id, "mtr-peer", "ws-main", { leadAgentId: null });
  store.upsertMatter("mtr-peer", {
    matterId: "mtr-peer",
    workspaceId: "ws-main",
    reportedStatus: "review",
    summary: "新波次 w-2 已修复完成",
    reportedAt: iso(10),
  });

  const peerSnap = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, peerFail, peerOk],
    store,
    focusedAgentId: root.id,
  });
  assert.equal(peerSnap.matters.length, 1);
  const peerCard = peerSnap.matters[0];
  assert.equal(peerCard.isPeerWorkerGroup, true);
  assert.equal(peerCard.agentId, "w-peer-1");
  assert.equal(peerCard.status, "review");
  assert.equal(peerCard.agentStatus, "idle");
  assert.equal(peerCard.executionState, "review");
  assert.equal(peerCard.hasLiveError, false);
  assert.equal(peerCard.summary, "新波次 w-2 已修复完成");
  const failMember = peerCard.batchMembers.find((m) => m.agentId === "w-peer-1");
  assert.equal(failMember?.errorSuperseded, true);
  assert.equal(failMember?.lastError, null);
  assert.equal(failMember?.status, "idle");

  // matter_update({ clearAttention: true }) on 2-layer peer group where target is w-peer-1 must succeed
  const hostCache = new HostAgentDirectoryCache();
  hostCache.replaceAll([root, peerFail, peerOk]);
  const peerMap = new Map([root, peerFail, peerOk].map((a) => [a.id, a]));
  const tools = createMatterAgentTools({
    store,
    hostCache,
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => normalizeOrchestrationSettings({ enableOrchestration: true }),
  });
  const updateTool = tools.find((tool) => tool.name === "matter_update");
  const peerClearRes = await updateTool.execute(
    { matterId: "mtr-peer", clearAttention: true, status: "review" },
    {
      agent: root,
      paseo: {
        agents: {
          ref: (id) => ({ refresh: async () => (peerMap.has(id) ? { agent: peerMap.get(id) } : null) }),
        },
      },
    },
  );
  assert.equal(peerClearRes.isError, undefined);
  assert.equal(peerClearRes.structuredContent.cleared, true);

  // Part B: Unrecovered lead error MUST still block clearAttention even if a newer healthy worker exists
  const brokenLead = makeAgent("l1-broken", {
    parentAgentId: root.id,
    status: "error",
    createdAt: iso(-300),
    updatedAt: iso(-120),
    attentionTimestamp: iso(-120),
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-broken-lead" },
  });
  const healthySub = makeAgent("w-sub-ok", {
    parentAgentId: brokenLead.id,
    status: "idle",
    createdAt: iso(-30),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-broken-lead", [MATTER_PARENT_LEAD_ID_LABEL]: brokenLead.id },
  });
  hostCache.upsertAgent(brokenLead, { notify: false });
  hostCache.upsertAgent(healthySub, { notify: false });
  store.linkAgentToMatter(brokenLead.id, "mtr-broken-lead", "ws-main", { leadAgentId: brokenLead.id });
  store.linkAgentToMatter(healthySub.id, "mtr-broken-lead", "ws-main", { leadAgentId: null });
  const brokenMap = new Map([root, brokenLead, healthySub].map((a) => [a.id, a]));
  const brokenRes = await updateTool.execute(
    { matterId: "mtr-broken-lead", clearAttention: true },
    {
      agent: root,
      paseo: {
        agents: {
          ref: (id) => ({ refresh: async () => (brokenMap.has(id) ? { agent: brokenMap.get(id) } : null) }),
        },
      },
    },
  );
  assert.equal(brokenRes.isError, true);
  assert.equal(brokenRes.structuredContent.code, "active_attention");

  // Part B2: Unlabeled implicit L1 primary error & pseudo-healthy replacement (daemon idle + lastTurnOutcome="failed") MUST both be rejected by clearAttention
  const implicitLead = makeAgent("l1-implicit", {
    parentAgentId: root.id,
    status: "error",
    createdAt: iso(-300),
    updatedAt: iso(-120),
    attentionTimestamp: iso(-120),
    labels: { [MATTER_ID_LABEL]: "mtr-implicit" },
  });
  const implicitChild = makeAgent("w-implicit-child", {
    parentAgentId: implicitLead.id,
    status: "idle",
    createdAt: iso(-20),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-implicit" },
  });
  hostCache.upsertAgent(implicitLead, { notify: false });
  hostCache.upsertAgent(implicitChild, { notify: false });
  store.linkAgentToMatter(implicitLead.id, "mtr-implicit", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(implicitChild.id, "mtr-implicit", "ws-main", { leadAgentId: null });
  const implicitMap = new Map([root, implicitLead, implicitChild].map((a) => [a.id, a]));
  const implicitRes = await updateTool.execute(
    { matterId: "mtr-implicit", clearAttention: true },
    {
      agent: root,
      paseo: {
        agents: {
          ref: (id) => ({ refresh: async () => (implicitMap.has(id) ? { agent: implicitMap.get(id) } : null) }),
        },
      },
    },
  );
  assert.equal(implicitRes.isError, true);
  assert.equal(implicitRes.structuredContent.code, "active_attention");

  const wFailA = makeAgent("w-pseudo-a", {
    parentAgentId: root.id,
    status: "error",
    createdAt: iso(-300),
    attentionTimestamp: iso(-120),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-pseudo" },
  });
  const wFailB = makeAgent("w-pseudo-b", {
    parentAgentId: root.id,
    status: "idle",
    createdAt: iso(-20),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-pseudo" },
  });
  store.recordTurnBefore(wFailB.id, "ws-main", "t-pb");
  store.recordTurnAfter(wFailB.id, "ws-main", { kind: "failed", error: { message: "failed turn" } }, "t-pb");
  hostCache.upsertAgent(wFailA, { notify: false });
  hostCache.upsertAgent(wFailB, { notify: false });
  store.linkAgentToMatter(wFailA.id, "mtr-pseudo", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(wFailB.id, "mtr-pseudo", "ws-main", { leadAgentId: null });
  const pseudoMap = new Map([root, wFailA, wFailB].map((a) => [a.id, a]));
  const pseudoRes = await updateTool.execute(
    { matterId: "mtr-pseudo", clearAttention: true },
    {
      agent: root,
      paseo: {
        agents: {
          ref: (id) => ({ refresh: async () => (pseudoMap.has(id) ? { agent: pseudoMap.get(id) } : null) }),
        },
      },
    },
  );
  assert.equal(pseudoRes.isError, true);
  assert.equal(pseudoRes.structuredContent.code, "active_attention");

  // Part C: resolveMatter RPCs (boardCompleteMatterRpc / boardAcceptDeliverableRpc / boardClearAttentionRpc)
  const rpcHandlers = new Map();
  const rpcAgents = new Map([root, peerFail, peerOk, brokenLead, healthySub].map((a) => [a.id, a]));
  const mockPaseo = {
    agents: {
      list: async () => ({
        entries: [...rpcAgents.values()].map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id) => ({
        refresh: async () => (rpcAgents.has(id) ? { agent: rpcAgents.get(id) } : null),
      }),
    },
    events: { subscribe: () => () => {} },
  };
  const mockServer = {
    notifications: {
      async send() {
        return { status: "sent", notificationId: "notif-1" };
      },
    },
    handle(contract, fn) {
      rpcHandlers.set(contract.name, fn);
      return () => {};
    },
    addHook() {
      return () => {};
    },
    registerSettings() {
      return {
        async read() {
          return { status: "ready", revision: "1", values: normalizeOrchestrationSettings({}) };
        },
        subscribe() {
          return () => {};
        },
      };
    },
  };
  const dispose = registerMatterBoardServer(mockServer, store, { debounceMs: 10 });
  try {
    // 1. Recovered 2-layer peer matter completes cleanly via boardCompleteMatterRpc (NOT stale!)
    const tokenBefore = store.resolutionToken(peerCard);
    const completeHandler = rpcHandlers.get(boardCompleteMatterRpc.name);
    const completeRes = await completeHandler(
      {
        workspaceId: "ws-main",
        agentId: "w-peer-1",
        matterId: "mtr-peer",
        expectedResolutionToken: tokenBefore,
        focusedAgentId: root.id,
      },
      { paseo: mockPaseo },
    );
    assert.notEqual(completeRes?.issue, "stale");
    const completedPeerCard = completeRes.matters.find((m) => m.matterId === "mtr-peer");
    assert.equal(completedPeerCard?.status, "done");

    // 2. 3-layer matter with superseded historical L2 error accepts cleanly via boardAcceptDeliverableRpc
    const lead3 = makeAgent("l1-3", {
      parentAgentId: root.id,
      status: "idle",
      createdAt: iso(-300),
      labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-3" },
    });
    const deadL2 = makeAgent("l2-dead-3", {
      parentAgentId: lead3.id,
      status: "error",
      createdAt: iso(-250),
      updatedAt: iso(-120),
      attentionTimestamp: iso(-120),
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-3", [MATTER_PARENT_LEAD_ID_LABEL]: lead3.id },
    });
    const okL2 = makeAgent("l2-ok-3", {
      parentAgentId: lead3.id,
      status: "idle",
      createdAt: iso(-30),
      labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-3", [MATTER_PARENT_LEAD_ID_LABEL]: lead3.id },
    });
    rpcAgents.set(lead3.id, lead3);
    rpcAgents.set(deadL2.id, deadL2);
    rpcAgents.set(okL2.id, okL2);
    store.linkAgentToMatter(lead3.id, "mtr-3", "ws-main", { leadAgentId: lead3.id });
    store.linkAgentToMatter(deadL2.id, "mtr-3", "ws-main", { leadAgentId: null });
    store.linkAgentToMatter(okL2.id, "mtr-3", "ws-main", { leadAgentId: null });
    store.upsertMatter("mtr-3", {
      matterId: "mtr-3",
      workspaceId: "ws-main",
      reportedStatus: "review",
      reportedAt: iso(15),
    });
    const snap3 = buildWorkspaceBoardSnapshot({
      workspaceId: "ws-main",
      agents: [...rpcAgents.values()],
      store,
      focusedAgentId: root.id,
      readOnly: true,
    });
    const card3 = snap3.matters.find((m) => m.matterId === "mtr-3");
    assert.equal(card3?.status, "review");
    const acceptHandler = rpcHandlers.get(boardAcceptDeliverableRpc.name);
    const acceptRes = await acceptHandler(
      {
        workspaceId: "ws-main",
        agentId: lead3.id,
        matterId: "mtr-3",
        decision: "accepted",
        completeMatter: true,
        expectedResolutionToken: store.resolutionToken(card3),
        focusedAgentId: root.id,
      },
      { paseo: mockPaseo },
    );
    assert.notEqual(acceptRes?.issue, "stale");
    assert.equal(acceptRes.matters.find((m) => m.matterId === "mtr-3")?.status, "done");

    // 3. Unrecovered broken lead MUST still return stale on boardClearAttentionRpc
    const brokenSnap = buildWorkspaceBoardSnapshot({
      workspaceId: "ws-main",
      agents: [...rpcAgents.values()],
      store,
      focusedAgentId: root.id,
      readOnly: true,
    });
    const brokenCard = brokenSnap.matters.find((m) => m.matterId === "mtr-broken-lead");
    const clearHandler = rpcHandlers.get(boardClearAttentionRpc.name);
    const staleRes = await clearHandler(
      {
        workspaceId: "ws-main",
        agentId: brokenLead.id,
        matterId: "mtr-broken-lead",
        expectedResolutionToken: store.resolutionToken(brokenCard),
        focusedAgentId: root.id,
      },
      { paseo: mockPaseo },
    );
    assert.deepEqual(staleRes, { issue: "stale" });

    // 4. Self-recovered lead (daemon idle + stale attentionReason="error") completes via resolveMatter RPC,
    //    while a fresh live error appearing on ref().refresh() (vs listed idle) is rejected as stale.
    const selfRecLead = makeAgent("l1-self-rec", {
      parentAgentId: root.id,
      status: "idle",
      attentionReason: "error",
      attentionTimestamp: iso(-120),
      lastError: "stale 403",
      createdAt: iso(-300),
      labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-self-rec" },
    });
    store.recordTurnBefore(selfRecLead.id, "ws-main", "t-sr");
    store.recordTurnAfter(selfRecLead.id, "ws-main", { kind: "completed" }, "t-sr");
    rpcAgents.set(selfRecLead.id, selfRecLead);
    store.linkAgentToMatter(selfRecLead.id, "mtr-self-rec", "ws-main", { leadAgentId: selfRecLead.id });
    store.upsertMatter("mtr-self-rec", {
      matterId: "mtr-self-rec",
      workspaceId: "ws-main",
      reportedStatus: "review",
      reportedAt: iso(20),
    });
    const selfRecSnap = buildWorkspaceBoardSnapshot({
      workspaceId: "ws-main",
      agents: [...rpcAgents.values()],
      store,
      focusedAgentId: root.id,
      readOnly: true,
    });
    const selfRecCard = selfRecSnap.matters.find((m) => m.matterId === "mtr-self-rec");
    assert.equal(selfRecCard?.status, "review");
    assert.equal(selfRecCard?.agentStatus, "idle");
    const selfRecComplete = await completeHandler(
      {
        workspaceId: "ws-main",
        agentId: selfRecLead.id,
        matterId: "mtr-self-rec",
        expectedResolutionToken: store.resolutionToken(selfRecCard),
        focusedAgentId: root.id,
      },
      { paseo: mockPaseo },
    );
    assert.notEqual(selfRecComplete?.issue, "stale");
    assert.equal(selfRecComplete.matters.find((m) => m.matterId === "mtr-self-rec")?.status, "done");

    const raceLead = makeAgent("l1-race", {
      parentAgentId: root.id,
      status: "idle",
      createdAt: iso(-300),
      labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-race" },
    });
    rpcAgents.set(raceLead.id, raceLead);
    store.linkAgentToMatter(raceLead.id, "mtr-race", "ws-main", { leadAgentId: raceLead.id });
    store.upsertMatter("mtr-race", {
      matterId: "mtr-race",
      workspaceId: "ws-main",
      reportedStatus: "review",
      reportedAt: iso(20),
    });
    const raceSnap = buildWorkspaceBoardSnapshot({
      workspaceId: "ws-main",
      agents: [...rpcAgents.values()],
      store,
      focusedAgentId: root.id,
      readOnly: true,
    });
    const raceCard = raceSnap.matters.find((m) => m.matterId === "mtr-race");
    const racePaseo = {
      ...mockPaseo,
      agents: {
        ...mockPaseo.agents,
        ref: (id) => ({
          refresh: async () =>
            id === raceLead.id
              ? { agent: { ...raceLead, status: "error", attentionReason: "error", attentionTimestamp: iso(30), lastError: "fresh crash" } }
              : rpcAgents.has(id)
                ? { agent: rpcAgents.get(id) }
                : null,
        }),
      },
    };
    const raceRes = await completeHandler(
      {
        workspaceId: "ws-main",
        agentId: raceLead.id,
        matterId: "mtr-race",
        expectedResolutionToken: store.resolutionToken(raceCard),
        focusedAgentId: root.id,
      },
      { paseo: racePaseo },
    );
    assert.deepEqual(raceRes, { issue: "stale" });
  } finally {
    dispose();
  }
});

test("v1.3.1 Status Recovery 8 (P1-1): closed failed worker (recordAgentClosed clears lastError but keeps lastTurnOutcome=failed) does not lock review matter or block resolveMatter/resolveFromBoard", async () => {
  const store = new MatterBoardStore({ persist: false });
  const baseMs = Date.now();
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();
  const root = makeAgent("l0-root", { title: "主会话", createdAt: iso(-600) });

  // Case A: 3-layer review matter whose failed L2 worker was closed via recordAgentClosed
  const lead = makeAgent("l1-closed-review", {
    parentAgentId: root.id,
    title: "验收事项 A",
    status: "idle",
    createdAt: iso(-500),
    updatedAt: iso(-20),
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-closed-3l" },
  });
  const closedFailedL2 = makeAgent("l2-closed-fail", {
    parentAgentId: lead.id,
    title: "L2-Closed-Failed",
    status: "closed",
    createdAt: iso(-400),
    updatedAt: iso(-120),
    labels: {
      [MATTER_ROLE_LABEL]: "worker",
      [MATTER_ID_LABEL]: "mtr-closed-3l",
      [MATTER_PARENT_LEAD_ID_LABEL]: lead.id,
    },
  });
  store.recordTurnBefore(closedFailedL2.id, "ws-main", "t-cf-1");
  store.recordTurnAfter(closedFailedL2.id, "ws-main", { kind: "failed", error: { message: "transient 502" } }, "t-cf-1");
  store.recordAgentClosed(closedFailedL2.id, "ws-main", iso(-120));
  assert.equal(store.getRuntime(closedFailedL2.id)?.lastTurnOutcome, "failed");
  assert.equal(store.getRuntime(closedFailedL2.id)?.lastError, null);
  store.linkAgentToMatter(lead.id, "mtr-closed-3l", "ws-main", { leadAgentId: lead.id });
  store.linkAgentToMatter(closedFailedL2.id, "mtr-closed-3l", "ws-main", { leadAgentId: null });
  store.upsertMatter("mtr-closed-3l", {
    matterId: "mtr-closed-3l",
    workspaceId: "ws-main",
    reportedStatus: "review",
    summary: "已完成修复并验证通过",
    needsUser: false,
    reportedAt: iso(-10),
  });

  // Case B: 2-layer peer matter whose primary worker itself failed then closed via recordAgentClosed
  const closedPrimaryPeer = makeAgent("w-closed-primary", {
    parentAgentId: root.id,
    title: "Peer-Closed-Fail",
    status: "closed",
    createdAt: iso(-300),
    updatedAt: iso(-90),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-closed-2l" },
  });
  store.recordTurnBefore(closedPrimaryPeer.id, "ws-main", "t-cf-2");
  store.recordTurnAfter(closedPrimaryPeer.id, "ws-main", { kind: "failed", error: { message: "socket closed" } }, "t-cf-2");
  store.recordAgentClosed(closedPrimaryPeer.id, "ws-main", iso(-90));
  store.linkAgentToMatter(closedPrimaryPeer.id, "mtr-closed-2l", "ws-main", { leadAgentId: null });
  store.upsertMatter("mtr-closed-2l", {
    matterId: "mtr-closed-2l",
    workspaceId: "ws-main",
    reportedStatus: "review",
    summary: "单节点收口待验收",
    needsUser: false,
    reportedAt: iso(-5),
  });

  const allAgents = [root, lead, closedFailedL2, closedPrimaryPeer];
  const snap = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: allAgents,
    store,
    focusedAgentId: root.id,
    readOnly: true,
  });
  const card3l = snap.matters.find((m) => m.matterId === "mtr-closed-3l");
  const card2l = snap.matters.find((m) => m.matterId === "mtr-closed-2l");
  assert.ok(card3l && card2l);

  assert.equal(card3l.status, "review");
  assert.equal(card3l.hasLiveError, false);
  assert.equal(card3l.agentStatus, "idle");
  assert.equal(card3l.executionState, "review");
  assert.equal(card3l.attentions.length, 0);
  assert.equal(card3l.executors[0]?.runtimeStatus, "closed");
  assert.equal(card3l.executors[0]?.executionState, "done");

  assert.equal(card2l.status, "review");
  assert.equal(card2l.hasLiveError, false);
  assert.equal(card2l.agentStatus, "closed");
  assert.equal(card2l.executionState, "review");
  assert.equal(card2l.summary, "单节点收口待验收");

  const partitioned = partitionBoardMattersV21([card3l, card2l]);
  assert.equal(partitioned.actionRequired.length, 0);
  assert.deepEqual(
    partitioned.review.map((c) => c.matterId).sort(),
    ["mtr-closed-2l", "mtr-closed-3l"],
  );

  // Direct store.resolveFromBoard succeeds for Case B
  assert.equal(store.resolveFromBoard(card2l, "complete", store.resolutionToken(card2l)), true);
  assert.equal(store.getMatter("mtr-closed-2l")?.reportedStatus, "done");

  // Full resolveMatter RPC (boardCompleteMatterRpc) succeeds for Case A without returning stale
  const rpcHandlers = new Map();
  const rpcAgents = new Map(allAgents.map((a) => [a.id, a]));
  const mockPaseo = {
    agents: {
      list: async () => ({
        entries: [...rpcAgents.values()].map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id) => ({
        refresh: async () => (rpcAgents.has(id) ? { agent: rpcAgents.get(id) } : null),
      }),
    },
    events: { subscribe: () => () => {} },
  };
  const mockServer = {
    notifications: { async send() { return { status: "sent", notificationId: "notif-cf" }; } },
    handle(contract, fn) {
      rpcHandlers.set(contract.name, fn);
      return () => {};
    },
    addHook() { return () => {}; },
    registerSettings() {
      return {
        async read() { return { status: "ready", revision: "1", values: normalizeOrchestrationSettings({}) }; },
        subscribe() { return () => {}; },
      };
    },
  };
  const dispose = registerMatterBoardServer(mockServer, store, { debounceMs: 10 });
  try {
    const completeHandler = rpcHandlers.get(boardCompleteMatterRpc.name);
    const res = await completeHandler(
      {
        workspaceId: "ws-main",
        agentId: lead.id,
        matterId: "mtr-closed-3l",
        expectedResolutionToken: store.resolutionToken(card3l),
        focusedAgentId: root.id,
      },
      { paseo: mockPaseo },
    );
    assert.notEqual(res?.issue, "stale");
    assert.equal(res.matters.find((m) => m.matterId === "mtr-closed-3l")?.status, "done");
  } finally {
    dispose();
  }
});

test("v1.3.1 Status Recovery 9 (P1-1): non-live historical lastTurnOutcome=failed cleared by attentionAckAt clears hasLiveError and allows completion, while newer or live errors still block", async () => {
  const store = new MatterBoardStore({ persist: false });
  const baseMs = Date.now();
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();
  const root = makeAgent("l0-root", { title: "主会话", createdAt: iso(-600) });
  const lead = makeAgent("l1-ack", {
    parentAgentId: root.id,
    title: "已清错待验收",
    status: "idle",
    createdAt: iso(-500),
    updatedAt: iso(-60),
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-ack-ok" },
  });
  const ackedWorker = makeAgent("l2-acked", {
    parentAgentId: lead.id,
    title: "L2-Acked-Fail",
    status: "idle",
    createdAt: iso(-400),
    updatedAt: iso(-120),
    labels: {
      [MATTER_ROLE_LABEL]: "worker",
      [MATTER_ID_LABEL]: "mtr-ack-ok",
      [MATTER_PARENT_LEAD_ID_LABEL]: lead.id,
    },
  });
  store.recordTurnBefore(ackedWorker.id, "ws-main", "t-ack-1");
  store.recordTurnAfter(ackedWorker.id, "ws-main", { kind: "failed", error: { message: "old rate limit" } }, "t-ack-1");
  const workerRuntime = store.getRuntime(ackedWorker.id);
  workerRuntime.lastErrorAt = iso(-120);
  workerRuntime.turnEndedAt = iso(-120);
  store.recordTurnBefore(lead.id, "ws-main", "t-lead-ack-1");
  store.recordTurnAfter(lead.id, "ws-main", { kind: "failed", error: { message: "old lead timeout" } }, "t-lead-ack-1");
  const leadRuntime = store.getRuntime(lead.id);
  leadRuntime.lastErrorAt = iso(-120);
  leadRuntime.turnEndedAt = iso(-120);

  store.linkAgentToMatter(lead.id, "mtr-ack-ok", "ws-main", { leadAgentId: lead.id });
  store.linkAgentToMatter(ackedWorker.id, "mtr-ack-ok", "ws-main", { leadAgentId: null });
  store.upsertMatter("mtr-ack-ok", {
    matterId: "mtr-ack-ok",
    workspaceId: "ws-main",
    reportedStatus: "review",
    summary: "已人工确认并推进至验收",
    needsUser: false,
    attentionAckAt: iso(-30),
    reportedAt: iso(-20),
  });

  const snapCleared = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, ackedWorker],
    store,
    focusedAgentId: root.id,
    readOnly: true,
  });
  const clearedCard = snapCleared.matters.find((m) => m.matterId === "mtr-ack-ok");
  assert.ok(clearedCard);
  assert.equal(clearedCard.status, "review");
  assert.equal(clearedCard.hasLiveError, false);
  assert.equal(clearedCard.agentStatus, "idle");
  assert.equal(clearedCard.executionState, "review");
  assert.equal(clearedCard.summary, "已人工确认并推进至验收");
  assert.equal(clearedCard.turnOutcome, null);
  assert.equal(clearedCard.attentions.length, 0);
  assert.equal(clearedCard.executors[0]?.runtimeStatus, "idle");
  assert.equal(clearedCard.executors[0]?.lastError, null);
  assert.notEqual(clearedCard.executors[0]?.executionState, "error");
  const partitioned = partitionBoardMattersV21([clearedCard]);
  assert.equal(partitioned.actionRequired.length, 0);
  assert.deepEqual(partitioned.review.map((c) => c.matterId), ["mtr-ack-ok"]);

  // Guard 1: A NEW non-live runtime failure AFTER attentionAckAt MUST still surface and block completion
  workerRuntime.lastErrorAt = iso(10);
  workerRuntime.lastError = "brand new failure";
  const snapNewerFail = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, ackedWorker],
    store,
    focusedAgentId: root.id,
    readOnly: true,
  });
  const newerFailCard = snapNewerFail.matters.find((m) => m.matterId === "mtr-ack-ok");
  assert.equal(newerFailCard?.status, "error");
  assert.equal(newerFailCard?.hasLiveError, true);
  assert.equal(newerFailCard?.executionState, "error");
  assert.equal(store.resolveFromBoard(newerFailCard, "complete", store.resolutionToken(newerFailCard)), false);

  // Restore acked timestamp, then check Guard 2: live host status="error" on lead STILL blocks even when ackAt is newer
  workerRuntime.lastErrorAt = iso(-120);
  const liveErrLead = makeAgent("l1-ack", {
    ...lead,
    status: "error",
    attentionReason: "error",
    attentionTimestamp: iso(-120),
  });
  const snapLiveHostErr = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, liveErrLead, ackedWorker],
    store,
    focusedAgentId: root.id,
    readOnly: true,
  });
  const liveHostErrCard = snapLiveHostErr.matters.find((m) => m.matterId === "mtr-ack-ok");
  assert.equal(liveHostErrCard?.status, "error");
  assert.equal(liveHostErrCard?.hasLiveError, true);
  assert.equal(liveHostErrCard?.agentStatus, "error");
  assert.equal(store.resolveFromBoard(liveHostErrCard, "complete", store.resolutionToken(liveHostErrCard)), false);

  // Complete cleanly via boardCompleteMatterRpc when worker is back to idle + acked
  const rpcHandlers = new Map();
  const rpcAgents = new Map([root, lead, ackedWorker].map((a) => [a.id, a]));
  const mockPaseo = {
    agents: {
      list: async () => ({
        entries: [...rpcAgents.values()].map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id) => ({
        refresh: async () => (rpcAgents.has(id) ? { agent: rpcAgents.get(id) } : null),
      }),
    },
    events: { subscribe: () => () => {} },
  };
  const mockServer = {
    notifications: { async send() { return { status: "sent", notificationId: "notif-ack" }; } },
    handle(contract, fn) {
      rpcHandlers.set(contract.name, fn);
      return () => {};
    },
    addHook() { return () => {}; },
    registerSettings() {
      return {
        async read() { return { status: "ready", revision: "1", values: normalizeOrchestrationSettings({}) }; },
        subscribe() { return () => {}; },
      };
    },
  };
  const dispose = registerMatterBoardServer(mockServer, store, { debounceMs: 10 });
  try {
    const completeHandler = rpcHandlers.get(boardCompleteMatterRpc.name);
    const res = await completeHandler(
      {
        workspaceId: "ws-main",
        agentId: lead.id,
        matterId: "mtr-ack-ok",
        expectedResolutionToken: store.resolutionToken(clearedCard),
        focusedAgentId: root.id,
      },
      { paseo: mockPaseo },
    );
    assert.notEqual(res?.issue, "stale");
    assert.equal(res.matters.find((m) => m.matterId === "mtr-ack-ok")?.status, "done");
  } finally {
    dispose();
  }
});

test("v1.3.1 Status Recovery 10 (P2-1): matter_update({ clearAttention: true }) succeeds when newer healthy replacement worker is already closed, but rejects closed failed replacement", async () => {
  const store = new MatterBoardStore({ persist: false });
  const baseMs = Date.now();
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();
  const root = makeAgent("l0-root", { title: "主会话", createdAt: iso(-600) });
  const lead = makeAgent("l1-lead-p21", {
    parentAgentId: root.id,
    title: "替换关闭测试",
    createdAt: iso(-500),
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-p21" },
  });
  const deadWorker = makeAgent("w-dead-p21", {
    parentAgentId: lead.id,
    status: "error",
    createdAt: iso(-300),
    updatedAt: iso(-120),
    attentionTimestamp: iso(-120),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-p21" },
  });
  const closedHealthyReplacement = makeAgent("w-closed-ok-p21", {
    parentAgentId: lead.id,
    status: "closed",
    createdAt: iso(-40),
    updatedAt: iso(-10),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-p21" },
  });
  store.recordTurnBefore(closedHealthyReplacement.id, "ws-main", "t-p21-ok");
  store.recordTurnAfter(closedHealthyReplacement.id, "ws-main", { kind: "completed" }, "t-p21-ok");
  store.recordAgentClosed(closedHealthyReplacement.id, "ws-main", iso(-10));

  const hostCache = new HostAgentDirectoryCache();
  hostCache.replaceAll([root, lead, deadWorker, closedHealthyReplacement]);
  store.linkAgentToMatter(lead.id, "mtr-p21", "ws-main", { leadAgentId: lead.id });
  store.linkAgentToMatter(deadWorker.id, "mtr-p21", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(closedHealthyReplacement.id, "mtr-p21", "ws-main", { leadAgentId: null });

  const tools = createMatterAgentTools({ store, hostCache, notifyWorkspaceChanged: () => {} });
  const updateTool = tools.find((tool) => tool.name === "matter_update");
  assert.ok(updateTool);

  const agentMap = new Map([root, lead, deadWorker, closedHealthyReplacement].map((a) => [a.id, a]));
  const okRes = await updateTool.execute(
    { matterId: "mtr-p21", clearAttention: true, status: "review", summary: "已由新 worker 收口关闭" },
    {
      agent: lead,
      paseo: {
        agents: {
          ref: (id) => ({ refresh: async () => (agentMap.has(id) ? { agent: agentMap.get(id) } : null) }),
        },
      },
    },
  );
  assert.equal(okRes.isError, undefined);
  assert.equal(okRes.structuredContent.cleared, true);
  assert.equal(okRes.structuredContent.reportedStatus, "review");

  // Guard: A newer closed worker whose last turn FAILED must NOT count as a healthy replacement
  const leadBad = makeAgent("l1-lead-p21-bad", {
    parentAgentId: root.id,
    createdAt: iso(-500),
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-p21-bad" },
  });
  const deadBad = makeAgent("w-dead-p21-bad", {
    parentAgentId: leadBad.id,
    status: "error",
    createdAt: iso(-300),
    updatedAt: iso(-120),
    attentionTimestamp: iso(-120),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-p21-bad" },
  });
  const closedFailedReplacement = makeAgent("w-closed-fail-p21", {
    parentAgentId: leadBad.id,
    status: "closed",
    createdAt: iso(-40),
    updatedAt: iso(-10),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-p21-bad" },
  });
  store.recordTurnBefore(closedFailedReplacement.id, "ws-main", "t-p21-fail");
  store.recordTurnAfter(closedFailedReplacement.id, "ws-main", { kind: "failed", error: { message: "still broken" } }, "t-p21-fail");
  store.recordAgentClosed(closedFailedReplacement.id, "ws-main", iso(-10));
  hostCache.upsertAgent(leadBad, { notify: false });
  hostCache.upsertAgent(deadBad, { notify: false });
  hostCache.upsertAgent(closedFailedReplacement, { notify: false });
  store.linkAgentToMatter(leadBad.id, "mtr-p21-bad", "ws-main", { leadAgentId: leadBad.id });
  store.linkAgentToMatter(deadBad.id, "mtr-p21-bad", "ws-main", { leadAgentId: null });
  store.linkAgentToMatter(closedFailedReplacement.id, "mtr-p21-bad", "ws-main", { leadAgentId: null });
  const badMap = new Map([root, leadBad, deadBad, closedFailedReplacement].map((a) => [a.id, a]));
  const badRes = await updateTool.execute(
    { matterId: "mtr-p21-bad", clearAttention: true },
    {
      agent: leadBad,
      paseo: {
        agents: {
          ref: (id) => ({ refresh: async () => (badMap.has(id) ? { agent: badMap.get(id) } : null) }),
        },
      },
    },
  );
  assert.equal(badRes.isError, true);
  assert.equal(badRes.structuredContent.code, "active_attention");
});

test("v1.3.1 Status Recovery 11 (P2-2): liveBatchMembers failedCount ignores self-recovered/closed/ack-cleared nodes while counting active failures, and activity-probe does not skip self-recovered running leads", () => {
  const store = new MatterBoardStore({ persist: false });
  const baseMs = Date.now();
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();
  const root = makeAgent("l0-root", { title: "主会话", createdAt: iso(-600) });
  const lead = makeAgent("l1-batch-p22", {
    parentAgentId: root.id,
    title: "批次统计校验",
    status: "idle",
    createdAt: iso(-500),
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-p22" },
  });
  const selfRecoveredWorker = makeAgent("w-p22-self-rec", {
    parentAgentId: lead.id,
    status: "running",
    activeTurn: { turnId: "t-sr-2", startedAt: iso(-5) },
    createdAt: iso(-300),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-p22", [MATTER_PARENT_LEAD_ID_LABEL]: lead.id },
  });
  const closedClearedWorker = makeAgent("w-p22-closed", {
    parentAgentId: lead.id,
    status: "closed",
    createdAt: iso(-300),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-p22", [MATTER_PARENT_LEAD_ID_LABEL]: lead.id },
  });
  const ackClearedWorker = makeAgent("w-p22-acked", {
    parentAgentId: lead.id,
    status: "idle",
    createdAt: iso(-300),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-p22", [MATTER_PARENT_LEAD_ID_LABEL]: lead.id },
  });

  // Populate runtime records with a shared batchId (NO persisted ExecutionBatch -> exercises liveBatchMembers)
  for (const workerId of [selfRecoveredWorker.id, closedClearedWorker.id, ackClearedWorker.id]) {
    store.recordTurnBefore(workerId, "ws-main", `t-${workerId}`);
    store.recordTurnAfter(workerId, "ws-main", { kind: "failed", error: { message: "transient err" } }, `t-${workerId}`);
    const rt = store.getRuntime(workerId);
    rt.lastErrorAt = iso(-120);
    rt.turnEndedAt = iso(-120);
    rt.batchId = "batch-live-p22";
  }
  store.recordAgentClosed(closedClearedWorker.id, "ws-main", iso(-110));
  store.upsertMatter("mtr-p22", {
    matterId: "mtr-p22",
    workspaceId: "ws-main",
    reportedStatus: "working",
    attentionAckAt: iso(-30),
    reportedAt: iso(-20),
  });

  const snapZeroFail = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, selfRecoveredWorker, closedClearedWorker, ackClearedWorker],
    store,
    focusedAgentId: root.id,
    readOnly: true,
  });
  const batchZero = snapZeroFail.matters[0]?.batches.find((b) => b.batchId === "batch-live-p22");
  assert.ok(batchZero);
  assert.equal(batchZero.failedCount, 0);

  // Adding an unacked active failed worker in the same live batch increments failedCount to 1
  const activeFailedWorker = makeAgent("w-p22-active-fail", {
    parentAgentId: lead.id,
    status: "idle",
    createdAt: iso(-300),
    labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: "mtr-p22", [MATTER_PARENT_LEAD_ID_LABEL]: lead.id },
  });
  store.recordTurnBefore(activeFailedWorker.id, "ws-main", "t-active-fail");
  store.recordTurnAfter(activeFailedWorker.id, "ws-main", { kind: "failed", error: { message: "active boom" } }, "t-active-fail");
  const activeFailRt = store.getRuntime(activeFailedWorker.id);
  activeFailRt.lastErrorAt = iso(10);
  activeFailRt.batchId = "batch-live-p22";

  const snapOneFail = buildWorkspaceBoardSnapshot({
    workspaceId: "ws-main",
    agents: [root, lead, selfRecoveredWorker, closedClearedWorker, ackClearedWorker, activeFailedWorker],
    store,
    focusedAgentId: root.id,
    readOnly: true,
  });
  const batchOne = snapOneFail.matters[0]?.batches.find((b) => b.batchId === "batch-live-p22");
  assert.equal(batchOne?.failedCount, 1);

  // activity-probe: resumed running L1 with prior failed runtime (lastError non-empty) must still be probed
  const probeStore = new MatterBoardStore({ persist: false });
  const probeRoot = makeAgent("l0-probe", { title: "主会话", createdAt: iso(-500) });
  const resumedLead = makeAgent("l1-resumed-probe", {
    parentAgentId: probeRoot.id,
    title: "自愈重跑主线",
    status: "running",
    activeTurn: { turnId: "t-probe-2", startedAt: iso(-5) },
    createdAt: iso(-400),
    labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-probe" },
  });
  probeStore.recordTurnBefore(resumedLead.id, "ws-main", "t-probe-1");
  probeStore.recordTurnAfter(resumedLead.id, "ws-main", { kind: "failed", error: { message: "stale failed turn" } }, "t-probe-1");
  const candidates = selectActivityProbeCandidates([probeRoot, resumedLead], probeStore, {
    workspaceId: "ws-main",
    focusedAgentIds: [probeRoot.id],
  });
  assert.equal(candidates.has(resumedLead.id), true);
});

test("v1.3.1 Status Recovery 12 (CR-Final P2-2 & P2-3): historical failed worker rehydrated as idle after recordAgentClosed normalizes to non-error with failedExecutorCount=0; clearAttention rejects early/canceled closed replacements and accepts completed closed replacement", async () => {
  const baseMs = Date.now();
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();

  // Part A (P2-2): recordAgentClosed clears lastError but keeps lastTurnOutcome="failed",
  // then host rehydrates the worker as status="idle" (no ackAt, no live host error)
  {
    const store = new MatterBoardStore({ persist: false });
    const root = makeAgent("l0-p22-rehydrate", { title: "主会话", createdAt: iso(-600) });
    const lead = makeAgent("l1-p22-rehydrate", {
      parentAgentId: root.id,
      title: "关闭后重水合事项",
      status: "idle",
      createdAt: iso(-500),
      updatedAt: iso(-20),
      labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: "mtr-p22-rehydrate" },
    });
    const rehydratedIdleWorker = makeAgent("w-p22-rehydrated-idle", {
      parentAgentId: lead.id,
      title: "历史关闭后重水合的 Worker",
      status: "idle",
      createdAt: iso(-400),
      updatedAt: iso(-100),
      labels: {
        [MATTER_ROLE_LABEL]: "worker",
        [MATTER_ID_LABEL]: "mtr-p22-rehydrate",
        [MATTER_PARENT_LEAD_ID_LABEL]: lead.id,
      },
    });
    store.recordTurnBefore(rehydratedIdleWorker.id, "ws-main", "t-rehydrate-1");
    store.recordTurnAfter(
      rehydratedIdleWorker.id,
      "ws-main",
      { kind: "failed", error: { message: "transient 503" } },
      "t-rehydrate-1",
    );
    store.recordAgentClosed(rehydratedIdleWorker.id, "ws-main", iso(-100));
    assert.equal(store.getRuntime(rehydratedIdleWorker.id)?.lastTurnOutcome, "failed");
    assert.equal(store.getRuntime(rehydratedIdleWorker.id)?.lastError, null);

    store.linkAgentToMatter(lead.id, "mtr-p22-rehydrate", "ws-main", { leadAgentId: lead.id });
    store.linkAgentToMatter(rehydratedIdleWorker.id, "mtr-p22-rehydrate", "ws-main", {
      leadAgentId: null,
    });
    store.upsertMatter("mtr-p22-rehydrate", {
      matterId: "mtr-p22-rehydrate",
      workspaceId: "ws-main",
      reportedStatus: "review",
      summary: "已收口待验收",
      needsUser: false,
      reportedAt: iso(-10),
    });

    const snap = buildWorkspaceBoardSnapshot({
      workspaceId: "ws-main",
      agents: [root, lead, rehydratedIdleWorker],
      store,
      focusedAgentId: root.id,
      readOnly: true,
    });
    const card = snap.matters.find((m) => m.matterId === "mtr-p22-rehydrate");
    assert.ok(card);
    assert.equal(card.hasLiveError, false);
    assert.equal(card.acceptance.failedExecutorCount, 0);
    assert.ok(card.executors.length >= 1);
    for (const exec of card.executors) {
      assert.notEqual(exec.executionState, "error");
    }
    const workerExec = card.executors.find((e) => e.agentId === rehydratedIdleWorker.id);
    assert.equal(workerExec?.executionState, "canceled");
  }

  // Part B (P2-3): clearAttention: true rejects closed replacements with endedByCloseFallback / null / canceled outcome,
  // and accepts closed replacement only when lastTurnOutcome === "completed"
  {
    const runClearAttentionScenario = async ({
      matterId,
      replacementOutcome,
      useCloseFallback = false,
    }) => {
      const store = new MatterBoardStore({ persist: false });
      const root = makeAgent(`l0-${matterId}`, { title: "主会话", createdAt: iso(-600) });
      const lead = makeAgent(`l1-${matterId}`, {
        parentAgentId: root.id,
        title: `Lead ${matterId}`,
        createdAt: iso(-500),
        labels: { [MATTER_ROLE_LABEL]: "lead", [MATTER_ID_LABEL]: matterId },
      });
      const deadWorker = makeAgent(`w-dead-${matterId}`, {
        parentAgentId: lead.id,
        status: "error",
        createdAt: iso(-300),
        updatedAt: iso(-120),
        attentionTimestamp: iso(-120),
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: matterId },
      });
      const closedReplacement = makeAgent(`w-repl-${matterId}`, {
        parentAgentId: lead.id,
        status: "closed",
        createdAt: iso(-40),
        updatedAt: iso(-10),
        labels: { [MATTER_ROLE_LABEL]: "worker", [MATTER_ID_LABEL]: matterId },
      });
      store.recordTurnBefore(closedReplacement.id, "ws-main", `t-${matterId}`);
      if (!useCloseFallback && replacementOutcome) {
        store.recordTurnAfter(
          closedReplacement.id,
          "ws-main",
          { kind: replacementOutcome },
          `t-${matterId}`,
        );
      }
      store.recordAgentClosed(closedReplacement.id, "ws-main", iso(-10));

      const hostCache = new HostAgentDirectoryCache();
      hostCache.replaceAll([root, lead, deadWorker, closedReplacement]);
      store.linkAgentToMatter(lead.id, matterId, "ws-main", { leadAgentId: lead.id });
      store.linkAgentToMatter(deadWorker.id, matterId, "ws-main", { leadAgentId: null });
      store.linkAgentToMatter(closedReplacement.id, matterId, "ws-main", { leadAgentId: null });

      const tools = createMatterAgentTools({ store, hostCache, notifyWorkspaceChanged: () => {} });
      const updateTool = tools.find((tool) => tool.name === "matter_update");
      assert.ok(updateTool);
      const agentMap = new Map(
        [root, lead, deadWorker, closedReplacement].map((a) => [a.id, a]),
      );
      const res = await updateTool.execute(
        { matterId, clearAttention: true, status: "review", summary: "尝试清错" },
        {
          agent: lead,
          paseo: {
            agents: {
              ref: (id) => ({
                refresh: async () => (agentMap.has(id) ? { agent: agentMap.get(id) } : null),
              }),
            },
          },
        },
      );
      return { res, runtime: store.getRuntime(closedReplacement.id) };
    };

    // 1. Early close fallback (endedByCloseFallback: true, lastTurnOutcome: null) -> MUST reject
    const earlyClosed = await runClearAttentionScenario({
      matterId: "mtr-p23-early-close",
      replacementOutcome: null,
      useCloseFallback: true,
    });
    assert.equal(earlyClosed.runtime?.endedByCloseFallback, true);
    assert.equal(earlyClosed.runtime?.lastTurnOutcome, null);
    assert.equal(earlyClosed.res.isError, true);
    assert.equal(earlyClosed.res.structuredContent.code, "active_attention");

    // 2. Closed worker with lastTurnOutcome === "canceled" -> MUST reject
    const canceledClosed = await runClearAttentionScenario({
      matterId: "mtr-p23-canceled-close",
      replacementOutcome: "canceled",
    });
    assert.equal(canceledClosed.runtime?.lastTurnOutcome, "canceled");
    assert.equal(canceledClosed.res.isError, true);
    assert.equal(canceledClosed.res.structuredContent.code, "active_attention");

    // 3. Closed worker with lastTurnOutcome === "completed" -> MUST succeed
    const completedClosed = await runClearAttentionScenario({
      matterId: "mtr-p23-completed-close",
      replacementOutcome: "completed",
    });
    assert.equal(completedClosed.runtime?.lastTurnOutcome, "completed");
    assert.equal(completedClosed.res.isError, undefined);
    assert.equal(completedClosed.res.structuredContent.cleared, true);
  }
});
