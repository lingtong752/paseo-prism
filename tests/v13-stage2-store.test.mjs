import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MatterBoardStore } from "../server/matter/store.ts";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTempDir(prefix, runner) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await runner(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("v1.3 Stage 2-1: 默认 600ms 防抖合批显著低于 150ms 基线，且 flushSave() 立即落盘与 dispose() 安全停表", async () => {
  await withTempDir("prism-v13-s2-debounce-", async (dir) => {
    const clampedDefaults = new MatterBoardStore({
      persist: false,
      flushDelayMs: Number.NaN,
      pruneThrottleMs: Number.POSITIVE_INFINITY,
    });
    assert.equal(clampedDefaults.getPersistenceStats().flushDelayMs, 600);
    assert.equal(clampedDefaults.getPersistenceStats().pruneThrottleMs, 60_000);
    clampedDefaults.dispose();

    const clampedBounds = new MatterBoardStore({
      persist: false,
      flushDelayMs: -42,
      pruneThrottleMs: 1234.9,
    });
    assert.equal(clampedBounds.getPersistenceStats().flushDelayMs, 0);
    assert.equal(clampedBounds.getPersistenceStats().pruneThrottleMs, 1234);
    clampedBounds.dispose();

    const baselinePath = join(dir, "baseline-150.json");
    const defaultPath = join(dir, "default-600.json");
    const baselineStore = new MatterBoardStore({
      persist: true,
      filePath: baselinePath,
      flushDelayMs: 150,
    });
    const defaultStore = new MatterBoardStore({
      persist: true,
      filePath: defaultPath,
    });

    try {
      await baselineStore.ensureLoaded();
      await defaultStore.ensureLoaded();
      assert.equal(defaultStore.getPersistenceStats().flushDelayMs, 600);

      for (let index = 0; index < 20; index += 1) {
        const patch = { workspaceId: "ws-bench", title: `Burst #${index}`, progress: index * 5 };
        baselineStore.upsertMatter("mtr-burst", patch);
        defaultStore.upsertMatter("mtr-burst", patch);
        await delay(50);
      }

      await delay(800);

      const baselineFlushes = baselineStore.getPersistenceStats().flushCount;
      const defaultFlushes = defaultStore.getPersistenceStats().flushCount;
      assert.ok(
        baselineFlushes >= 4,
        `expected 150ms baseline to flush >= 4 times over ~1s burst, got ${baselineFlushes}`,
      );
      assert.ok(
        defaultFlushes >= 1 && defaultFlushes * 2 <= baselineFlushes,
        `expected 600ms default flushes (${defaultFlushes}) <= half of 150ms baseline (${baselineFlushes})`,
      );

      const baselineDisk = JSON.parse(await readFile(baselinePath, "utf8"));
      const defaultDisk = JSON.parse(await readFile(defaultPath, "utf8"));
      assert.equal(baselineDisk.matters["mtr-burst"]?.title, "Burst #19");
      assert.equal(defaultDisk.matters["mtr-burst"]?.title, "Burst #19");

      const immediatePath = join(dir, "immediate-flush.json");
      const immediateStore = new MatterBoardStore({
        persist: true,
        filePath: immediatePath,
      });
      try {
        await immediateStore.ensureLoaded();
        immediateStore.upsertMatter("mtr-urgent", {
          workspaceId: "ws-bench",
          title: "Immediate flush before dispose",
          stage: "ready",
        });
        const startMs = Date.now();
        await immediateStore.flushSave();
        const elapsedMs = Date.now() - startMs;
        assert.ok(elapsedMs < 500, `flushSave should flush immediately (<500ms, well under 600ms debounce), took ${elapsedMs}ms`);
        assert.equal(immediateStore.getPersistenceStats().flushCount, 1);

        immediateStore.dispose();
        immediateStore.upsertMatter("mtr-after-dispose", {
          workspaceId: "ws-bench",
          title: "Must not schedule timer after dispose",
        });
        await delay(100);
        assert.equal(immediateStore.getPersistenceStats().flushCount, 1);

        const reloaded = new MatterBoardStore({ persist: true, filePath: immediatePath });
        try {
          await reloaded.ensureLoaded();
          assert.equal(reloaded.getMatter("mtr-urgent")?.title, "Immediate flush before dispose");
          assert.equal(reloaded.getMatter("mtr-after-dispose"), undefined);
        } finally {
          reloaded.dispose();
        }
      } finally {
        immediateStore.dispose();
      }
    } finally {
      baselineStore.dispose();
      defaultStore.dispose();
    }
  });
});

test("v1.3 Stage 2-2: 常规 flush 60s 节流 pruneData，显式 pruneHistory / 外部合并 / 首次加载 / 超 60s 即时触发", async () => {
  await withTempDir("prism-v13-s2-prune-", async (dir) => {
    const dayMs = 24 * 60 * 60 * 1000;
    let nowMs = Date.parse("2026-12-28T10:00:00.000Z");

    const unthrottledPath = join(dir, "unthrottled.json");
    const throttledPath = join(dir, "throttled.json");

    const unthrottledStore = new MatterBoardStore({
      persist: true,
      filePath: unthrottledPath,
      now: () => nowMs,
      pruneThrottleMs: 0,
    });
    const throttledStore = new MatterBoardStore({
      persist: true,
      filePath: throttledPath,
      now: () => nowMs,
      archivedMatterTtlMs: 30 * dayMs,
    });

    try {
      await unthrottledStore.ensureLoaded();
      await throttledStore.ensureLoaded();

      for (let index = 0; index < 10; index += 1) {
        nowMs += 5_000;
        unthrottledStore.upsertMatter("mtr-hot", { workspaceId: "ws-a", summary: `rev-${index}` });
        throttledStore.upsertMatter("mtr-hot", { workspaceId: "ws-a", summary: `rev-${index}` });
        await unthrottledStore.flushSave();
        await throttledStore.flushSave();
      }

      assert.equal(unthrottledStore.getPersistenceStats().flushCount, 10);
      assert.equal(unthrottledStore.getPersistenceStats().pruneCount, 10);
      assert.equal(throttledStore.getPersistenceStats().flushCount, 10);
      assert.equal(throttledStore.getPersistenceStats().pruneCount, 1);

      nowMs += 5_000;
      throttledStore.pruneHistory();
      assert.equal(throttledStore.getPersistenceStats().pruneCount, 2);
      assert.equal(throttledStore.getPersistenceStats().lastPruneAtMs, nowMs);

      nowMs += 2_000;
      throttledStore.upsertMatter("mtr-hot", { workspaceId: "ws-a", summary: "after-explicit-gc" });
      await throttledStore.flushSave();
      assert.equal(throttledStore.getPersistenceStats().pruneCount, 2);

      nowMs += 3_000;
      const onDisk = JSON.parse(await readFile(throttledPath, "utf8"));
      const expiredIso = new Date(nowMs - 45 * dayMs).toISOString();
      const recentIso = new Date(nowMs - 1_000).toISOString();
      onDisk.matters["mtr-external-expired"] = {
        matterId: "mtr-external-expired",
        agentId: "mtr-external-expired",
        leadAgentId: null,
        executorIds: ["mtr-external-expired"],
        workspaceId: "ws-a",
        title: "Expired external",
        stage: null,
        summary: null,
        progress: null,
        reportedStatus: "done",
        needsUser: false,
        needsUserReason: null,
        recommendation: null,
        attentionAckAt: null,
        hidden: false,
        archived: true,
        archivedAt: expiredIso,
        completedAt: expiredIso,
        lastCardStatus: "done",
        statusChangedAt: expiredIso,
        updatedAt: expiredIso,
      };
      onDisk.matters["mtr-external-active"] = {
        matterId: "mtr-external-active",
        agentId: "mtr-external-active",
        leadAgentId: null,
        executorIds: ["mtr-external-active"],
        workspaceId: "ws-a",
        title: "External active",
        stage: null,
        summary: null,
        progress: null,
        reportedStatus: null,
        needsUser: false,
        needsUserReason: null,
        recommendation: null,
        attentionAckAt: null,
        hidden: false,
        archived: false,
        archivedAt: null,
        completedAt: null,
        lastCardStatus: "working",
        statusChangedAt: recentIso,
        updatedAt: recentIso,
      };
      await writeFile(throttledPath, JSON.stringify(onDisk), "utf8");

      throttledStore.upsertMatter("mtr-hot", { workspaceId: "ws-a", summary: "triggers-merge" });
      await throttledStore.flushSave();
      assert.equal(throttledStore.getPersistenceStats().pruneCount, 3);
      assert.equal(throttledStore.getPersistenceStats().lastPruneAtMs, nowMs);
      assert.equal(throttledStore.getMatter("mtr-external-expired"), undefined);
      assert.equal(throttledStore.getMatter("mtr-external-active")?.title, "External active");

      nowMs += 59_000;
      throttledStore.upsertMatter("mtr-hot", { workspaceId: "ws-a", summary: "still-inside-60s" });
      await throttledStore.flushSave();
      assert.equal(throttledStore.getPersistenceStats().pruneCount, 3);

      nowMs += 1_000;
      throttledStore.upsertMatter("mtr-hot", { workspaceId: "ws-a", summary: "past-60s" });
      await throttledStore.flushSave();
      assert.equal(throttledStore.getPersistenceStats().pruneCount, 4);
      assert.equal(throttledStore.getPersistenceStats().lastPruneAtMs, nowMs);

      nowMs += 10_000;
      const reloaded = new MatterBoardStore({
        persist: true,
        filePath: throttledPath,
        now: () => nowMs,
      });
      try {
        await reloaded.ensureLoaded();
        assert.equal(reloaded.getPersistenceStats().pruneCount, 1);
        assert.equal(reloaded.getPersistenceStats().lastPruneAtMs, nowMs);

        nowMs += 500;
        reloaded.upsertMatter("mtr-hot", { workspaceId: "ws-a", summary: "after-reload" });
        await reloaded.flushSave();
        assert.equal(reloaded.getPersistenceStats().flushCount, 1);
        assert.equal(reloaded.getPersistenceStats().pruneCount, 1);
      } finally {
        reloaded.dispose();
      }
    } finally {
      unthrottledStore.dispose();
      throttledStore.dispose();
    }
  });
});

test("v1.3 Stage 2-3: 观测 100 个普通会话零落盘且不生成 archived:false 占位垃圾，同时兼容已有事项跃迁与归档恢复", async () => {
  await withTempDir("prism-v13-s2-observed-", async (dir) => {
    let nowMs = Date.parse("2026-12-28T11:00:00.000Z");
    const filePath = join(dir, "observed-state.json");
    const store = new MatterBoardStore({
      persist: true,
      filePath,
      now: () => nowMs,
    });

    try {
      await store.ensureLoaded();
      const baseIso = new Date(nowMs).toISOString();

      for (let index = 0; index < 100; index += 1) {
        const agentId = `ordinary-session-${index}`;
        const first = store.syncObservedCardStatus(agentId, "ws-a", "working", baseIso, null, agentId);
        assert.equal(first.statusChangedAt, baseIso);
        assert.equal(first.completedAt, null);

        const unchanged = store.syncObservedCardStatus(
          agentId,
          "ws-a",
          "working",
          "2026-12-28T11:59:00.000Z",
          null,
          agentId,
        );
        assert.equal(unchanged.statusChangedAt, baseIso);
      }

      nowMs += 5_000;
      const transitionIso = new Date(nowMs).toISOString();
      for (let index = 0; index < 100; index += 1) {
        const agentId = `ordinary-session-${index}`;
        const moved = store.syncObservedCardStatus(agentId, "ws-a", "review", baseIso, null, agentId);
        assert.equal(moved.statusChangedAt, transitionIso);
        assert.equal(moved.completedAt, null);
        assert.equal(store.getMatter(agentId), undefined);
        assert.equal(store.resolveMatterIdForAgent(agentId), null);
      }

      await store.flushSave();
      assert.equal(store.getPersistenceStats().flushCount, 0);
      assert.equal(store.getPersistenceStats().observedCardStatusCacheSize, 100);

      store.recordTurnBefore("unrelated-runtime-only", "ws-a", "turn-1");
      await store.flushSave();
      assert.equal(store.getPersistenceStats().flushCount, 1);

      const savedAfterRuntime = JSON.parse(await readFile(filePath, "utf8"));
      assert.equal(Object.keys(savedAfterRuntime.matters).length, 0);
      assert.equal(Object.keys(savedAfterRuntime.agentMatterLinks).length, 0);

      const promoted = store.upsertMatter("ordinary-session-0", {
        workspaceId: "ws-a",
        summary: "Promoted to real matter",
      });
      assert.equal(promoted.lastCardStatus, "review");
      assert.equal(promoted.statusChangedAt, transitionIso);
      assert.equal(store.getPersistenceStats().observedCardStatusCacheSize, 99);

      nowMs += 10_000;
      const doneIso = new Date(nowMs).toISOString();
      const transitioned = store.syncObservedCardStatus(
        "ordinary-session-0",
        "ws-a",
        "done",
        baseIso,
        null,
        "ordinary-session-0",
      );
      assert.equal(transitioned.statusChangedAt, doneIso);
      assert.equal(transitioned.completedAt, doneIso);
      await store.flushSave();
      assert.equal(store.getPersistenceStats().flushCount, 2);

      const archived = store.archiveMatter("archived-real", "ws-a");
      assert.equal(archived.archived, true);
      assert.equal(archived.lastCardStatus, "done");
      const unarchived = store.unarchiveMatter("archived-real", "ws-a");
      assert.equal(unarchived.archived, false);
      assert.equal(unarchived.reportedStatus, "done");

      nowMs += 5_000;
      const resumedIso = new Date(nowMs).toISOString();
      const resumed = store.syncObservedCardStatus(
        "archived-real",
        "ws-a",
        "working",
        baseIso,
        null,
        "archived-real",
      );
      assert.equal(resumed.statusChangedAt, resumedIso);
      assert.equal(resumed.completedAt, null);
      assert.equal(store.getMatter("archived-real")?.reportedStatus, null);
      assert.equal(store.getMatter("archived-real")?.completedAt, null);
      await store.flushSave();

      const savedFinal = JSON.parse(await readFile(filePath, "utf8"));
      assert.deepEqual(Object.keys(savedFinal.matters).sort(), [
        "archived-real",
        "ordinary-session-0",
      ]);

      for (let index = 0; index < 1200; index += 1) {
        store.syncObservedCardStatus(`overflow-${index}`, "ws-a", "working", baseIso, null);
      }
      assert.ok(store.getPersistenceStats().observedCardStatusCacheSize <= 1024);

      nowMs += 25 * 60 * 60 * 1000;
      store.pruneHistory();
      assert.equal(store.getPersistenceStats().observedCardStatusCacheSize, 0);
    } finally {
      store.dispose();
    }
  });
});

test("v1.3 Stage 2-4: 软水位 GC 仅统计已归档事项（550 活跃 + 10 归档零误触发，已归档超阈值才正常清理）", () => {
  let nowMs = Date.parse("2026-12-28T12:00:00.000Z");
  const store = new MatterBoardStore({
    persist: false,
    now: () => nowMs,
    maxArchivedMatters: 500,
  });

  try {
    for (let index = 0; index < 550; index += 1) {
      store.upsertMatter(`active-${index}`, {
        workspaceId: "ws-scale",
        title: `Active #${index}`,
        archived: false,
      });
    }

    for (let index = 0; index < 10; index += 1) {
      nowMs += 1_000;
      store.upsertMatter(`archived-${index}`, {
        workspaceId: "ws-scale",
        title: `Archived #${index}`,
        archived: true,
        archivedAt: new Date(nowMs).toISOString(),
      });
    }

    for (let index = 0; index < 10; index += 1) {
      nowMs += 1_000;
      store.upsertMatter(`archived-${index}`, {
        workspaceId: "ws-scale",
        summary: `Updated archived #${index}`,
        archived: true,
      });
    }

    assert.equal(store.getPersistenceStats().softWatermarkGcCount, 0);
    assert.equal(store.getPersistenceStats().pruneCount, 0);
    assert.ok(store.getMatter("active-0"));
    assert.ok(store.getMatter("active-549"));
    assert.ok(store.getMatter("archived-0"));
    assert.ok(store.getMatter("archived-9"));
  } finally {
    store.dispose();
  }

  const cappedStore = new MatterBoardStore({
    persist: false,
    now: () => nowMs,
    maxArchivedMatters: 20,
  });
  try {
    for (let index = 0; index < 80; index += 1) {
      cappedStore.upsertMatter(`active-cap-${index}`, {
        workspaceId: "ws-cap",
        archived: false,
      });
    }
    for (let index = 0; index < 22; index += 1) {
      nowMs += 1_000;
      cappedStore.upsertMatter(`arch-cap-${index}`, {
        workspaceId: "ws-cap",
        archived: true,
        archivedAt: new Date(nowMs).toISOString(),
      });
    }
    assert.equal(cappedStore.getPersistenceStats().softWatermarkGcCount, 0);

    nowMs += 1_000;
    cappedStore.upsertMatter("arch-cap-22", {
      workspaceId: "ws-cap",
      archived: true,
      archivedAt: new Date(nowMs).toISOString(),
    });
    assert.equal(cappedStore.getPersistenceStats().softWatermarkGcCount, 1);
    assert.equal(cappedStore.getPersistenceStats().pruneCount, 1);

    assert.equal(cappedStore.getMatter("arch-cap-0"), undefined);
    assert.equal(cappedStore.getMatter("arch-cap-1"), undefined);
    assert.equal(cappedStore.getMatter("arch-cap-2"), undefined);
    assert.ok(cappedStore.getMatter("arch-cap-3"));
    assert.ok(cappedStore.getMatter("arch-cap-22"));
    assert.ok(cappedStore.getMatter("active-cap-0"));
    assert.ok(cappedStore.getMatter("active-cap-79"));
  } finally {
    cappedStore.dispose();
  }
});

test("v1.3 Stage 2 CR [P2-1]: 已有 matter 链接新执行者时不继承子执行者观测基线，且 prune 同步清理 agentMatterLinks", async () => {
  let nowMs = Date.parse("2026-12-28T14:00:00.000Z");
  const childDoneIso = "2026-12-28T13:30:00.000Z";
  const parentBaseIso = "2026-12-28T13:00:00.000Z";

  const store = new MatterBoardStore({
    persist: false,
    now: () => nowMs,
  });
  try {
    // 1. 已有 matter（尚未有 lastCardStatus / statusChangedAt / completedAt）
    const parent = store.upsertMatter("matter-existing", {
      workspaceId: "ws-a",
      title: "Existing Parent Matter",
    });
    assert.equal(parent.lastCardStatus, null);
    assert.equal(parent.statusChangedAt, null);
    assert.equal(parent.completedAt, null);

    // 2. 子执行者先在内存中被观测为 done
    store.syncObservedCardStatus("worker-child-1", "ws-a", "done", childDoneIso, childDoneIso);
    assert.equal(store.getPersistenceStats().observedCardStatusCacheSize, 1);

    // 3. 已有 matter 链接该子执行者：必须清理缓存键，但绝不把子执行者基线误赋给父 matter
    const updatedParent = store.upsertMatter("matter-existing", {
      executorIds: ["worker-child-1"],
      summary: "Linked worker child",
    });
    assert.ok(updatedParent.executorIds.includes("worker-child-1"));
    assert.equal(updatedParent.lastCardStatus, null);
    assert.equal(updatedParent.statusChangedAt, null);
    assert.equal(updatedParent.completedAt, null);
    assert.equal(store.getPersistenceStats().observedCardStatusCacheSize, 0);

    // 4. 对照：新晋升 matter（!prev）仍正常继承其观测基线
    store.syncObservedCardStatus("fresh-lead-1", "ws-a", "done", parentBaseIso, parentBaseIso);
    assert.equal(store.getPersistenceStats().observedCardStatusCacheSize, 1);
    const promoted = store.upsertMatter("fresh-lead-1", {
      workspaceId: "ws-a",
      title: "Newly Promoted Matter",
    });
    assert.equal(promoted.lastCardStatus, "done");
    assert.equal(promoted.statusChangedAt, parentBaseIso);
    assert.equal(promoted.completedAt, parentBaseIso);
    assert.equal(store.getPersistenceStats().observedCardStatusCacheSize, 0);
  } finally {
    store.dispose();
  }

  // 5. pruneObservedCardStatusesForPersistedMatters 在外部合并后同步清理已出现在 agentMatterLinks 中的 key
  await withTempDir("prism-v13-s2-prune-links-", async (dir) => {
    const filePath = join(dir, "matter-board-state.json");
    const linkedStore = new MatterBoardStore({
      filePath,
      persist: true,
      flushDelayMs: 600,
      now: () => nowMs,
    });
    try {
      await linkedStore.ensureLoaded();
      linkedStore.upsertMatter("local-matter", {
        workspaceId: "ws-a",
        title: "Local Matter",
      });
      await linkedStore.flushSave();

      // 内存中观测到一个尚未归属本地 matter 的子执行者
      linkedStore.syncObservedCardStatus(
        "external-linked-worker",
        "ws-a",
        "working",
        parentBaseIso,
        null,
      );
      assert.equal(linkedStore.getPersistenceStats().observedCardStatusCacheSize, 1);

      // 模拟外部进程写入磁盘：external-linked-worker 仅出现在 agentMatterLinks 与 executorIds 中
      const remoteData = JSON.parse(await readFile(filePath, "utf8"));
      remoteData.matters["remote-parent"] = {
        matterId: "remote-parent",
        agentId: "remote-lead",
        leadAgentId: "remote-lead",
        executorIds: ["remote-lead", "external-linked-worker"],
        workspaceId: "ws-a",
        title: "Remote Parent",
        stage: null,
        reportedAt: null,
        reportRevision: 0,
        summary: null,
        progress: null,
        reportedStatus: null,
        needsUser: false,
        needsUserReason: null,
        recommendation: null,
        attentionAckAt: null,
        hidden: false,
        archived: false,
        archivedAt: null,
        completedAt: null,
        lastCardStatus: "working",
        statusChangedAt: parentBaseIso,
        updatedAt: new Date(nowMs + 1000).toISOString(),
      };
      remoteData.agentMatterLinks["remote-lead"] = "remote-parent";
      remoteData.agentMatterLinks["external-linked-worker"] = "remote-parent";
      await writeFile(filePath, JSON.stringify(remoteData), "utf8");

      // 触发本地写入 + flushSave，走外部合并并调用 pruneObservedCardStatusesForPersistedMatters
      nowMs += 2000;
      linkedStore.upsertMatter("local-matter", { summary: "Trigger external merge" });
      await linkedStore.flushSave();

      assert.equal(linkedStore.getPersistenceStats().observedCardStatusCacheSize, 0);
    } finally {
      linkedStore.dispose();
    }
  });
});
