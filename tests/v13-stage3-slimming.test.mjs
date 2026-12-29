import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { z } from "zod";
import * as sdk from "@getpaseo/plugin";
import contributeServer from "../index.server.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import {
  MATTER_COMMON_PROMPT_MARKER,
  MATTER_LEAD_PROMPT_MARKER,
  MATTER_ORCHESTRATION_PROMPT_MARKER,
  MATTER_SYSTEM_GUIDANCE,
  buildRoleSystemPrompts,
  createMatterAgentTools,
} from "../server/matter/tools.ts";
import * as matterSettings from "../shared/matter-settings.ts";
import * as chatTypographySettings from "../shared/chat-typography-settings.ts";
import * as sidebarDisplaySettings from "../shared/sidebar-display-settings.ts";
import { sideChatSourceKey, visualReplyKind } from "../shared/contracts.ts";
import { asideHasMessagesKey, asideTitleKey } from "../shared/aside-title.ts";
import { prismMessages } from "../client/messages.ts";
import {
  LIGHT_THEME,
  createMiniReactHarness,
  findAll,
  findByTestId,
  transpileAndLoadModule,
} from "./_helpers/client-harness.mjs";

const { normalizeOrchestrationSettings } = matterSettings;

async function flushMicrotasks(rounds = 4) {
  for (let round = 0; round < rounds; round += 1) {
    await Promise.resolve();
  }
}

function loadSettingsTestModule({ harness, useSettingsImpl, toastErrors }) {
  return transpileAndLoadModule(
    "client/settings.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": {
        StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": {
        useSettings: useSettingsImpl,
        useTranslation: () => ({ t: (key) => key }),
      },
      "@getpaseo/plugin/client/ui": {
        ScrollView: "ScrollView",
        SettingsCard: "SettingsCard",
        SettingsSection: "SettingsSection",
        SettingsSwitch: "SettingsSwitch",
        useToast: () => ({
          show() {},
          error: (message) => toastErrors.push(message),
        }),
      },
      "../shared/matter-settings": matterSettings,
      "../shared/chat-typography-settings": chatTypographySettings,
      "../shared/sidebar-display-settings": sidebarDisplaySettings,
      "./chat-typography-bridge": { useSyncChatTypography: () => {} },
      "./matter/settings-section": {
        MatterOrchestrationSettingsSection: "MatterOrchestrationSettingsSection",
      },
      "./messages": { prismMessages },
      "./ui-kit": {
        CompactButton: "CompactButton",
        captionStyle: () => ({}),
        headingStyle: () => ({}),
      },
    },
    { useCache: false },
  );
}

const BASELINE = {
  MATTER_SYSTEM_GUIDANCE: 341,
  L0_SYSTEM_PROMPTS: 2010,
  L1_SYSTEM_PROMPTS: 1630,
  TOOL_DESCRIPTIONS: 446,
};

function makeContext(overrides = {}) {
  return {
    role: "normal",
    rawRole: null,
    labels: {},
    agentId: "agent-l0",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5.4",
    modeId: null,
    thinkingOptionId: null,
    ...overrides,
  };
}

function createMockServer(initialSettings = {}) {
  const hooks = new Map();
  const rpcs = new Map();
  const settingsListeners = new Set();
  let settingsValues = normalizeOrchestrationSettings(initialSettings);
  const server = {
    handle(contract, fn) {
      rpcs.set(contract.name, fn);
      return () => rpcs.delete(contract.name);
    },
    addHook(name, fn) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => {
        const arr = hooks.get(name) ?? [];
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
    registerSettings() {
      return {
        async read() {
          return { status: "ready", values: settingsValues };
        },
        subscribe(listener) {
          settingsListeners.add(listener);
          return () => settingsListeners.delete(listener);
        },
      };
    },
  };
  return { server, hooks, rpcs };
}

function makeAgent(overrides = {}) {
  const id = overrides.id ?? "agent-1";
  return {
    id,
    workspaceId: overrides.workspaceId ?? "ws-1",
    title: overrides.title ?? id,
    provider: overrides.provider ?? "codex",
    model: overrides.model ?? "gpt-5.4",
    currentModeId: overrides.currentModeId ?? "full-access",
    availableModes: overrides.availableModes ?? [{ id: "full-access", label: "Full Access" }],
    status: overrides.status ?? "idle",
    attentionReason: overrides.attentionReason ?? null,
    pendingPermissions: overrides.pendingPermissions ?? [],
    lastError: overrides.lastError ?? null,
    createdAt: overrides.createdAt ?? "2026-12-28T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-28T10:05:00.000Z",
    archivedAt: overrides.archivedAt ?? null,
    background: overrides.background ?? false,
    labels: overrides.labels ?? {},
    metadata: overrides.metadata ?? {},
    cwd: overrides.cwd ?? "/tmp/repo-a",
    activeTurn: overrides.activeTurn ?? null,
    ...overrides,
  };
}

function createMockPaseo(agentList, timelineByAgent = new Map()) {
  const agents = new Map(agentList.map((a) => [a.id, a]));
  const appended = [];
  const metadataPatches = [];
  const paseo = {
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } };
      },
      ref(id) {
        return {
          address: { serverId: "local" },
          async refresh() {
            const agent = agents.get(id);
            return agent ? { agent } : null;
          },
          async setMetadata(patch) {
            metadataPatches.push({ agentId: id, patch });
            const existing = agents.get(id);
            if (existing) {
              agents.set(id, { ...existing, metadata: { ...existing.metadata, ...patch } });
            }
          },
          timeline: {
            async refetch() {
              return { entries: timelineByAgent.get(id) ?? [], hasOlder: false };
            },
            async append(item) {
              appended.push({ agentId: id, item });
            },
          },
        };
      },
    },
  };
  return { paseo, agents, appended, metadataPatches };
}

test("Stage 3 slimming v2: 工具 5->3、L0/L1 系统提示词与 matter_* 工具描述实测降幅均 >= 60%，且无 dead features 字段", async () => {
  const settings = normalizeOrchestrationSettings({ enableOrchestration: true });

  // 1. MATTER_SYSTEM_GUIDANCE (<= 130 chars, >= 60% reduction vs 341)
  assert.ok(
    MATTER_SYSTEM_GUIDANCE.length >= 60 && MATTER_SYSTEM_GUIDANCE.length <= 130,
    `Expected MATTER_SYSTEM_GUIDANCE length in [60, 130], got ${MATTER_SYSTEM_GUIDANCE.length}`,
  );
  assert.ok((BASELINE.MATTER_SYSTEM_GUIDANCE - MATTER_SYSTEM_GUIDANCE.length) / BASELINE.MATTER_SYSTEM_GUIDANCE >= 0.6);

  // 2. L0 (normal) omits MATTER_SYSTEM_GUIDANCE and achieves >= 65% reduction vs 2010
  const l0Prompts = buildRoleSystemPrompts(makeContext({ role: "normal", agentId: "root-l0" }), settings);
  assert.equal(l0Prompts.length, 1);
  assert.equal(l0Prompts[0].includes(MATTER_COMMON_PROMPT_MARKER), false);
  assert.equal(l0Prompts[0].includes(MATTER_ORCHESTRATION_PROMPT_MARKER), true);
  const l0Chars = l0Prompts.reduce((sum, text) => sum + text.length, 0);
  assert.ok(l0Chars <= 700, `Expected L0 prompts <= 700 chars, got ${l0Chars}`);
  assert.ok((BASELINE.L0_SYSTEM_PROMPTS - l0Chars) / BASELINE.L0_SYSTEM_PROMPTS >= 0.65);

  // 3. L1 (lead) keeps MATTER_SYSTEM_GUIDANCE + lead guidance and achieves >= 60% reduction vs 1630
  const l1Prompts = buildRoleSystemPrompts(
    makeContext({ role: "lead", rawRole: "lead", agentId: "lead-1", labels: { "matter.role": "lead" } }),
    settings,
  );
  assert.equal(l1Prompts.length, 2);
  assert.equal(l1Prompts[0].includes(MATTER_COMMON_PROMPT_MARKER), true);
  assert.equal(l1Prompts[1].includes(MATTER_LEAD_PROMPT_MARKER), true);
  const l1Chars = l1Prompts.reduce((sum, text) => sum + text.length, 0);
  assert.ok(l1Chars <= 720, `Expected L1 prompts <= 720 chars, got ${l1Chars}`);
  assert.ok((BASELINE.L1_SYSTEM_PROMPTS - l1Chars) / BASELINE.L1_SYSTEM_PROMPTS >= 0.6);

  // 4. matter_* 2 tool descriptions (total 3 with render_visual) achieve >= 65% reduction vs 446 and drop dead `features`
  const tools = createMatterAgentTools({
    store: new MatterBoardStore({ persist: false }),
    notifyWorkspaceChanged() {},
    getOrchestrationSettings: () => settings,
  });
  assert.deepEqual(tools.map((tool) => tool.name), ["matter_update", "matter_spawn_agent"]);
  assert.equal(tools.find((tool) => tool.name === "matter_clear_attention"), undefined);
  assert.equal(tools.find((tool) => tool.name === "matter_get_config"), undefined);
  const descChars = tools.reduce((sum, tool) => sum + tool.description.length, 0);
  assert.ok(descChars <= 160, `Expected tool descriptions <= 160 chars, got ${descChars}`);
  assert.ok((BASELINE.TOOL_DESCRIPTIONS - descChars) / BASELINE.TOOL_DESCRIPTIONS >= 0.65);
  assert.equal("features" in settings.l1, false);
  assert.equal("features" in settings.l2, false);
});

test("Stage 3 L2 render_visual stripping: L2 worker 挂载 0 个 Prism 工具，L0/L1/旁聊保留 render_visual", async () => {
  const prevHome = process.env.PASEO_HOME;
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "prism-stage3-vis-"));
  process.env.PASEO_HOME = tmpHome;
  try {
    const { server, hooks } = createMockServer({ enableOrchestration: true, enableVisualReplies: true });
    const l1Lead = makeAgent({ id: "l1-lead", labels: { "matter.role": "lead" } });
    const sideChat = makeAgent({
      id: "side-1",
      background: true,
      parentAgentId: "l1-lead",
      labels: { "paseo.parent-agent-id": "l1-lead", "paseo.parent-server-id": "local" },
      metadata: { [sideChatSourceKey]: "l1-lead" },
    });
    const { paseo } = createMockPaseo([l1Lead, sideChat]);
    const cleanup = contributeServer(server);
    try {
      const openHooks = hooks.get("agent.open.before") ?? [];
      assert.ok(openHooks.length >= 2);

      const runOpenPipeline = async (request) => {
        let current = request;
        for (const hook of openHooks) {
          const next = await hook({ request: current }, { paseo });
          if (next) current = next;
        }
        return current;
      };

      // L2 worker: 0 render_visual, 0 matter_* tools, no visual prompt hint
      const workerOut = await runOpenPipeline({
        agentId: "l2-worker",
        workspaceId: "ws-1",
        cwd: "/tmp/repo-a",
        purpose: "turn",
        tools: [],
        labels: { "matter.role": "worker", "matter.parent_lead_id": "l1-lead" },
        metadata: {},
        capabilities: { tools: true, appendSystemPrompt: true },
      });
      assert.equal(workerOut.tools.length, 0);
      assert.equal(workerOut.tools.some((t) => t.name === "render_visual"), false);
      assert.equal((workerOut.appendSystemPrompt ?? []).some((s) => s.includes("render_visual")), false);

      // Nested metadata.matter.role === "worker" (with whitespace/case variants) also strips render_visual
      for (const nestedRole of ["worker", " WORKER "]) {
        const nestedWorkerOut = await runOpenPipeline({
          agentId: `l2-nested-${nestedRole.trim().toLowerCase()}`,
          workspaceId: "ws-1",
          cwd: "/tmp/repo-a",
          purpose: "turn",
          tools: [],
          labels: {},
          metadata: { matter: { role: nestedRole } },
          capabilities: { tools: true, appendSystemPrompt: true },
        });
        assert.equal(nestedWorkerOut.tools.length, 0);
        assert.equal(nestedWorkerOut.tools.some((tool) => tool.name === "render_visual"), false);
        assert.equal(
          (nestedWorkerOut.appendSystemPrompt ?? []).some((prompt) => prompt.includes("render_visual")),
          false,
        );
      }

      // L0 normal & L1 lead & side chat keep render_visual
      for (const req of [
        { agentId: "l0-root", labels: {}, metadata: {}, background: false },
        { agentId: "l1-lead", labels: { "matter.role": "lead" }, metadata: {}, background: false },
        { agentId: "l1-nested-lead", labels: {}, metadata: { matter: { role: "lead" } }, background: false },
        { agentId: "l0-non-object-matter", labels: {}, metadata: { matter: ["worker"] }, background: false },
        {
          agentId: "side-1",
          labels: sideChat.labels,
          metadata: sideChat.metadata,
          background: true,
        },
      ]) {
        const out = await runOpenPipeline({
          ...req,
          workspaceId: "ws-1",
          cwd: "/tmp/repo-a",
          purpose: "turn",
          tools: [],
          capabilities: { tools: true, appendSystemPrompt: true },
        });
        assert.equal(
          out.tools.some((t) => t.name === "render_visual"),
          true,
          `${req.agentId} should mount render_visual`,
        );
        assert.equal(
          (out.appendSystemPrompt ?? []).some((s) => s.includes("render_visual")),
          true,
          `${req.agentId} should receive visual prompt hint`,
        );
      }
    } finally {
      await cleanup();
    }
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("Stage 3 lifecycle hook consolidation: 4 个生命周期 Hook 仅注册 1 次，覆盖普通会话视觉刷写、旁聊自动命名与 dispose 卸载", async () => {
  const prevHome = process.env.PASEO_HOME;
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "prism-stage3-hooks-"));
  process.env.PASEO_HOME = tmpHome;
  try {
    const { server, hooks } = createMockServer({ enableOrchestration: true, enableVisualReplies: true });
    const mainAgent = makeAgent({ id: "main-1", title: "Main Session" });
    const closeAgent = makeAgent({ id: "close-1", title: "Closing Session" });
    const archiveAgent = makeAgent({ id: "archive-1", title: "Archive Session" });
    const sideAgent = makeAgent({
      id: "side-1",
      title: "Side chat",
      background: true,
      parentAgentId: "main-1",
      labels: { "paseo.parent-agent-id": "main-1", "paseo.parent-server-id": "local" },
      metadata: { [sideChatSourceKey]: "main-1" },
    });
    const timelines = new Map([
      ["side-1", [{ item: { type: "user_message", text: "如何优化服务端 Hook 注册重复问题？" } }]],
    ]);
    const { paseo, appended, metadataPatches } = createMockPaseo(
      [mainAgent, closeAgent, archiveAgent, sideAgent],
      timelines,
    );

    const cleanup = contributeServer(server);
    try {
      // Each of the 4 consolidated hooks must be registered exactly ONCE
      for (const hookName of [
        "agent.turn.before",
        "agent.turn.after",
        "agent.close.after",
        "agent.archive.after",
      ]) {
        assert.equal(
          (hooks.get(hookName) ?? []).length,
          1,
          `Expected exactly 1 listener for ${hookName}`,
        );
      }

      const openHook = hooks.get("agent.open.before")[0];
      const turnBefore = hooks.get("agent.turn.before")[0];
      const turnAfter = hooks.get("agent.turn.after")[0];
      const closeAfter = hooks.get("agent.close.after")[0];
      const archiveAfter = hooks.get("agent.archive.after")[0];

      const openMain = await openHook(
        {
          request: {
            agentId: mainAgent.id,
            workspaceId: "ws-1",
            cwd: "/tmp/repo-a",
            purpose: "turn",
            tools: [],
            labels: {},
            metadata: {},
            capabilities: { tools: true, appendSystemPrompt: true },
          },
        },
        { paseo },
      );
      const renderVisualTool = openMain.tools.find((t) => t.name === "render_visual");
      assert.ok(renderVisualTool);

      // 1. Normal session: turn.before -> render_visual -> turn.after flushes visual card
      await turnBefore({ agent: mainAgent, turnId: "t-1" }, { paseo });
      await renderVisualTool.execute(
        { title: "Chart 1", html: "<div>ok</div>" },
        { agent: mainAgent, paseo },
      );
      assert.equal(appended.length, 0);
      await turnAfter({ agent: mainAgent, turnId: "t-1", outcome: { kind: "completed" } }, { paseo });
      assert.equal(appended.length, 1);
      assert.equal(appended[0].agentId, mainAgent.id);
      assert.equal(appended[0].item.kind, visualReplyKind);
      assert.equal(appended[0].item.data.title, "Chart 1");

      // 2. Canceled turn discards pending visual card
      await turnBefore({ agent: mainAgent, turnId: "t-2" }, { paseo });
      await renderVisualTool.execute(
        { title: "Canceled Chart", html: "<div>drop</div>" },
        { agent: mainAgent, paseo },
      );
      await turnAfter({ agent: mainAgent, turnId: "t-2", outcome: { kind: "canceled" } }, { paseo });
      assert.equal(appended.length, 1);

      // 3. Close fallback flushes queued visual card
      await turnBefore({ agent: closeAgent, turnId: "t-close" }, { paseo });
      await renderVisualTool.execute(
        { title: "Close Fallback", html: "<div>flush-on-close</div>" },
        { agent: closeAgent, paseo },
      );
      await closeAfter({ agent: closeAgent }, { paseo });
      assert.equal(appended.length, 2);
      assert.equal(appended[1].agentId, closeAgent.id);
      assert.equal(appended[1].item.data.title, "Close Fallback");

      // 4. Archive clears pending visuals without flushing
      await turnBefore({ agent: archiveAgent, turnId: "t-arch" }, { paseo });
      await renderVisualTool.execute(
        { title: "Archived Chart", html: "<div>discard</div>" },
        { agent: archiveAgent, paseo },
      );
      await archiveAfter(
        { agent: archiveAgent, archivedAt: "2026-12-28T11:00:00.000Z" },
        { paseo },
      );
      await closeAfter({ agent: archiveAgent }, { paseo });
      assert.equal(appended.length, 2);

      // 5. Companion side chat: onTurnBefore auto-titles AND onTurnAfter flushes visual card
      await turnBefore({ agent: sideAgent, turnId: "t-side" }, { paseo });
      const sidePatch = metadataPatches.find((entry) => entry.agentId === sideAgent.id)?.patch;
      assert.ok(sidePatch, "Side chat turn.before callback must run before isCompanionHelperAgent guard");
      assert.equal(sidePatch[asideHasMessagesKey], true);
      assert.equal(typeof sidePatch[asideTitleKey], "string");
      assert.ok(sidePatch[asideTitleKey].length > 0);

      await renderVisualTool.execute(
        { title: "Side Visual", html: "<div>side</div>" },
        { agent: sideAgent, paseo },
      );
      await turnAfter({ agent: sideAgent, turnId: "t-side", outcome: { kind: "completed" } }, { paseo });
      assert.equal(appended.length, 3);
      assert.equal(appended[2].agentId, sideAgent.id);
      assert.equal(appended[2].item.data.title, "Side Visual");
    } finally {
      await cleanup();
    }

    // After dispose(), all 4 consolidated lifecycle hooks + agent.open.before are removed cleanly
    for (const hookName of [
      "agent.open.before",
      "agent.turn.before",
      "agent.turn.after",
      "agent.close.after",
      "agent.archive.after",
    ]) {
      assert.equal(
        (hooks.get(hookName) ?? []).length,
        0,
        `Expected 0 listeners for ${hookName} after dispose`,
      );
    }
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("registerMatterBoardServer 独立调用向后兼容，且自定义生命周期回调抛错不阻断看板记录", async () => {
  // Backward-compatible call with no lifecycle callbacks
  {
    const { server: plainServer, hooks: plainHooks } = createMockServer({ enableOrchestration: true });
    const plainStore = new MatterBoardStore({ persist: false });
    const plainAgent = makeAgent({ id: "plain-1" });
    const { paseo: plainPaseo } = createMockPaseo([plainAgent]);
    const disposePlain = registerMatterBoardServer(plainServer, plainStore);
    try {
      await plainHooks.get("agent.turn.before")[0]({ agent: plainAgent, turnId: "tp" }, { paseo: plainPaseo });
      assert.equal(plainStore.getRuntime(plainAgent.id)?.turnId, "tp");
    } finally {
      await disposePlain();
    }
  }

  const { server, hooks } = createMockServer({ enableOrchestration: true });
  const store = new MatterBoardStore({ persist: false });
  const normalAgent = makeAgent({ id: "normal-1" });
  store.upsertMatter(normalAgent.id, { workspaceId: "ws-1", title: "Normal Matter" });
  const sideAgent = makeAgent({
    id: "side-helper",
    background: true,
    metadata: { [sideChatSourceKey]: "normal-1" },
  });
  const { paseo } = createMockPaseo([normalAgent, sideAgent]);
  const seen = [];

  const dispose = registerMatterBoardServer(server, store, {
    onTurnBefore: ({ agent }) => {
      seen.push(`turn.before:${agent.id}`);
      if (agent.id === normalAgent.id) throw new Error("boom-turn-before");
    },
    onTurnAfter: ({ agent }) => {
      seen.push(`turn.after:${agent.id}`);
      if (agent.id === normalAgent.id) throw new Error("boom-turn-after");
    },
    onCloseAfter: ({ agent }) => {
      seen.push(`close.after:${agent.id}`);
      throw new Error("boom-close-after");
    },
    onArchiveAfter: ({ agent }) => {
      seen.push(`archive.after:${agent.id}`);
      throw new Error("boom-archive-after");
    },
  });
  try {
    await hooks.get("agent.turn.before")[0]({ agent: normalAgent, turnId: "t1" }, { paseo });
    assert.equal(store.getRuntime(normalAgent.id)?.turnId, "t1");

    await hooks.get("agent.turn.after")[0](
      { agent: normalAgent, turnId: "t1", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(store.getRuntime(normalAgent.id)?.lastTurnOutcome, "completed");

    await hooks.get("agent.turn.before")[0]({ agent: normalAgent, turnId: "t2" }, { paseo });
    await hooks.get("agent.close.after")[0]({ agent: normalAgent }, { paseo });
    assert.equal(store.getRuntime(normalAgent.id)?.endedByCloseFallback, true);
    assert.ok(store.getRuntime(normalAgent.id)?.turnEndedAt);

    await hooks.get("agent.archive.after")[0](
      { agent: normalAgent, archivedAt: "2026-12-28T11:30:00.000Z" },
      { paseo },
    );
    assert.equal(store.getMatter(normalAgent.id)?.archived, true);

    // Companion helper triggers callbacks but does not create store runtime/matter records
    await hooks.get("agent.turn.before")[0]({ agent: sideAgent, turnId: "ts" }, { paseo });
    await hooks.get("agent.turn.after")[0](
      { agent: sideAgent, turnId: "ts", outcome: { kind: "completed" } },
      { paseo },
    );
    assert.equal(store.getRuntime(sideAgent.id), undefined);
    assert.deepEqual(seen, [
      "turn.before:normal-1",
      "turn.after:normal-1",
      "turn.before:normal-1",
      "close.after:normal-1",
      "archive.after:normal-1",
      "turn.before:side-helper",
      "turn.after:side-helper",
    ]);
  } finally {
    await dispose();
  }
});

test("Stage 3 v2 regression: enableVisualReplies 改为 Host 单源直读直写，快速连切 true -> false -> true 不写 preferences 且最终收敛到 true", async () => {
  const harness = createMiniReactHarness();
  const toastErrors = [];
  const prefSaves = [];
  const orchSaves = [];
  let prefState;
  let orchState = {
    status: "ready",
    revision: "o1",
    saving: false,
    saveError: null,
    values: normalizeOrchestrationSettings({ enableVisualReplies: true }),
    save: (values, revision) =>
      new Promise((resolve) => {
        orchSaves.push({ values, revision, resolve });
      }),
  };

  const settingsMod = loadSettingsTestModule({
    harness,
    toastErrors,
    useSettingsImpl: (def) => (def?.id === "preferences" ? prefState : orchState),
  });
  prefState = {
    status: "ready",
    revision: "p1",
    saving: false,
    saveError: null,
    values: { ...settingsMod.defaultPreferences },
    reload: async () => {},
    save: async (values, revision) => {
      prefSaves.push({ values, revision });
      prefState = { ...prefState, values, revision: `p${prefSaves.length + 1}` };
      return true;
    },
  };
  assert.equal("enableVisualReplies" in settingsMod.defaultPreferences, false);

  const renderScreen = () =>
    harness.render(settingsMod.CompanionSettingsScreen, {
      theme: LIGHT_THEME,
      layout: { compact: false, platform: "web" },
    });
  const findVisualSwitch = (tree) =>
    findAll(tree, (node) => node?.type === "SettingsSwitch" && node.props?.label === "visualSetting")[0];

  let tree = renderScreen();
  findVisualSwitch(tree).props.onValueChange(false);
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  assert.equal(prefSaves.length, 0);
  assert.equal(orchSaves.length, 1);
  assert.equal(orchSaves[0].revision, "o1");
  assert.equal(orchSaves[0].values.enableVisualReplies, false);

  // First host save (false, o1) is still in flight; user rapidly toggles back to true.
  findVisualSwitch(tree).props.onValueChange(true);
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  assert.equal(prefSaves.length, 0);
  assert.equal(orchSaves.length, 1);
  assert.equal(findVisualSwitch(tree).props.value, true);

  // First host save resolves true, but host has not published o2 yet: must wait for o2.
  orchSaves[0].resolve(true);
  await flushMicrotasks();
  tree = renderScreen();
  assert.equal(orchSaves.length, 1);

  // Host publishes o2 (false): queued save machine must immediately save(true, "o2").
  orchState = {
    ...orchState,
    revision: "o2",
    values: orchSaves[0].values,
  };
  tree = renderScreen();
  tree = renderScreen();
  assert.equal(orchSaves.length, 2);
  assert.equal(orchSaves[1].revision, "o2");
  assert.equal(orchSaves[1].values.enableVisualReplies, true);

  // Second host save resolves and host publishes o3 (true): converges cleanly.
  orchSaves[1].resolve(true);
  await flushMicrotasks();
  orchState = {
    ...orchState,
    revision: "o3",
    values: orchSaves[1].values,
  };
  tree = renderScreen();
  tree = renderScreen();
  assert.equal(prefSaves.length, 0);
  assert.equal(orchSaves.length, 2);
  assert.equal(settingsMod.getLatestVisualRepliesEnabled(), true);
  assert.deepEqual(toastErrors, []);
});

test("Stage 3 v2 regression: orchestration loading 时 visualSetting 置灰不写入，就绪后单源同步 Host 状态", async () => {
  const harness = createMiniReactHarness();
  const toastErrors = [];
  const prefSaves = [];
  const orchSaves = [];
  let prefState;
  let orchState = { status: "loading" };

  const settingsMod = loadSettingsTestModule({
    harness,
    toastErrors,
    useSettingsImpl: (def) => (def?.id === "preferences" ? prefState : orchState),
  });
  prefState = {
    status: "ready",
    revision: "p1",
    saving: false,
    saveError: null,
    values: { ...settingsMod.defaultPreferences },
    reload: async () => {},
    save: async (values, revision) => {
      prefSaves.push({ values, revision });
      prefState = { ...prefState, values, revision: `p${prefSaves.length + 1}` };
      return true;
    },
  };

  const renderScreen = () =>
    harness.render(settingsMod.CompanionSettingsScreen, {
      theme: LIGHT_THEME,
      layout: { compact: false, platform: "web" },
    });
  const findVisualSwitch = (tree) =>
    findAll(tree, (node) => node?.type === "SettingsSwitch" && node.props?.label === "visualSetting")[0];

  let tree = renderScreen();
  assert.equal(findVisualSwitch(tree).props.disabled, true);
  assert.equal(settingsMod.areVisualRepliesReady(), false);
  assert.equal(settingsMod.visualRepliesMessageKey(), "settingsLoading");

  // Clicking while disabled / loading does not write either preferences or orchestration.
  findVisualSwitch(tree).props.onValueChange(false);
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  assert.equal(prefSaves.length, 0);
  assert.equal(orchSaves.length, 0);

  // Orchestration becomes ready with enableVisualReplies: false -> UI reflects host single source.
  orchState = {
    status: "ready",
    revision: "o1",
    saving: false,
    saveError: null,
    values: normalizeOrchestrationSettings({ enableVisualReplies: false }),
    save: async (values, revision) => {
      orchSaves.push({ values, revision });
      orchState = { ...orchState, values, revision: `o${orchSaves.length + 1}` };
      return true;
    },
  };
  tree = renderScreen();
  await flushMicrotasks();
  assert.equal(findVisualSwitch(tree).props.disabled, false);
  assert.equal(findVisualSwitch(tree).props.value, false);
  assert.equal(settingsMod.areVisualRepliesReady(), true);
  assert.equal(settingsMod.getLatestVisualRepliesEnabled(), false);
  assert.equal(settingsMod.visualRepliesMessageKey(), "visualDisabled");

  // Toggling to true writes directly to host orchestration settings without touching preferences.
  findVisualSwitch(tree).props.onValueChange(true);
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  assert.equal(prefSaves.length, 0);
  assert.equal(orchSaves.length, 1);
  assert.equal(orchSaves[0].revision, "o1");
  assert.equal(orchSaves[0].values.enableVisualReplies, true);
  assert.equal(orchState.values.enableVisualReplies, true);
  assert.deepEqual(toastErrors, []);
});

test("Stage 3 CR regression: orchestration.save 返回 false 或 reject 时不死循环并弹出错误提示", async () => {
  const harness = createMiniReactHarness();
  const toastErrors = [];
  const prefSaves = [];
  const orchSaves = [];
  let mode = "return_false";
  let prefState;
  let orchState = {
    status: "ready",
    revision: "o1",
    saving: false,
    saveError: "host mirror failed",
    values: normalizeOrchestrationSettings({ enableVisualReplies: true }),
    save: async (values, revision) => {
      orchSaves.push({ values, revision });
      if (mode === "reject") {
        throw new Error("mirror network down");
      }
      return false;
    },
  };

  const settingsMod = loadSettingsTestModule({
    harness,
    toastErrors,
    useSettingsImpl: (def) => (def?.id === "preferences" ? prefState : orchState),
  });
  prefState = {
    status: "ready",
    revision: "p1",
    saving: false,
    saveError: null,
    values: { ...settingsMod.defaultPreferences, enableVisualReplies: true },
    reload: async () => {},
    save: async (values, revision) => {
      prefSaves.push({ values, revision });
      prefState = { ...prefState, values, revision: `p${prefSaves.length + 1}` };
      return true;
    },
  };

  const renderScreen = () =>
    harness.render(settingsMod.CompanionSettingsScreen, {
      theme: LIGHT_THEME,
      layout: { compact: false, platform: "web" },
    });
  const findVisualSwitch = (tree) =>
    findAll(tree, (node) => node?.type === "SettingsSwitch" && node.props?.label === "visualSetting")[0];

  // Case 1: save returns false on o1 -> single attempt + single toast, no retry loop on same revision
  let tree = renderScreen();
  findVisualSwitch(tree).props.onValueChange(false);
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    tree = renderScreen();
    await flushMicrotasks();
  }
  assert.equal(orchSaves.length, 1);
  assert.deepEqual(toastErrors, ["host mirror failed"]);

  // Case 2: save rejects on a fresh toggle -> single attempt + fallback toast, no retry loop
  mode = "reject";
  orchState = {
    ...orchState,
    saveError: null,
    values: normalizeOrchestrationSettings({ enableVisualReplies: false }),
  };
  findVisualSwitch(tree).props.onValueChange(true);
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  await flushMicrotasks();
  tree = renderScreen();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    tree = renderScreen();
    await flushMicrotasks();
  }
  assert.equal(orchSaves.length, 2);
  assert.deepEqual(toastErrors, ["host mirror failed", "saveSettingsFailed"]);
});

test("Stage 3 v2 regression: 设置页移除 SidebarDisplayPresetSection，侧栏弹窗预设切换与重置不固化旧 hostFilter/projFilter", async () => {
  const harness = createMiniReactHarness();
  const toastErrors = [];
  const settingsMod = loadSettingsTestModule({
    harness,
    toastErrors,
    useSettingsImpl: () => ({ status: "loading" }),
  });
  assert.equal("SidebarDisplayPresetSection" in settingsMod, false);

  // Verify preset fields & applySidebarDisplayPreset never carry hostFilter/projFilter
  for (const preset of ["compact", "standard", "full"]) {
    assert.equal("hostFilter" in sidebarDisplaySettings.SIDEBAR_DISPLAY_PRESETS[preset], false);
    assert.equal("projFilter" in sidebarDisplaySettings.SIDEBAR_DISPLAY_PRESETS[preset], false);
  }
  const applied = sidebarDisplaySettings.applySidebarDisplayPreset(
    {
      ...sidebarDisplaySettings.defaultSidebarDisplayPrefs,
      hostFilter: "remote-1",
      projFilter: "repo-z",
    },
    "compact",
  );
  assert.equal(applied.hostFilter, "remote-1");
  assert.equal(applied.projFilter, "repo-z");

  // Render the real sidebar view modal and verify queued preset/reset saves preserve concurrent filter updates
  const sidebarHarness = createMiniReactHarness();
  const displaySaves = [];
  let displayState = {
    status: "ready",
    revision: "d1",
    saving: false,
    saveError: null,
    values: {
      ...sidebarDisplaySettings.defaultSidebarDisplayPrefs,
      hostFilter: "local",
      projFilter: "repo-a",
    },
    reload: async () => {},
    save: (values, revision) =>
      new Promise((resolve) => {
        displaySaves.push({ values, revision, resolve });
      }),
  };

  const sidebarMod = transpileAndLoadModule(
    "client/status/sidebar-view.tsx",
    {
      react: {
        ...sidebarHarness.react,
        memo: (comp) => comp,
        useReducer: (reducer, initial) => {
          const [state, setState] = sidebarHarness.react.useState(initial);
          return [state, (action) => setState((prev) => reducer(prev, action))];
        },
      },
      "react/jsx-runtime": sidebarHarness.jsxRuntime,
      "react-native": {
        Platform: { OS: "web", select: () => "mono" },
        Pressable: "Pressable",
        StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
        Text: "Text",
        View: "View",
      },
      "@getpaseo/plugin/client": {
        openExternalUrl() {},
        useAgents: () => [],
        useHosts: () => [{ serverId: "local", label: "Local", status: "online" }],
        usePaseo: () => ({}),
        useProject: () => null,
        useProjects: () => [],
        useRpc: () => async () => ({ ok: true }),
        useSettings: () => displayState,
        useTranslation: () => ({ t: (key) => key }),
        useWorkspace: () => null,
        useWorkspaceLayout: () => null,
        useWorkspaces: () => [],
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        Modal: Object.assign("Modal", { Content: "Modal.Content" }),
        ProjectIcon: "ProjectIcon",
        ScrollView: "ScrollView",
        TextInput: "TextInput",
        copyText: async () => {},
        useToast: () => ({
          show() {},
          error: (message) => toastErrors.push(message),
        }),
      },
      "../companion/model": { sideChatSource: () => null },
      "../icons": {
        companionIcons: new Proxy({}, { get: (_target, prop) => `icon:${String(prop)}` }),
      },
      "../ui-kit": {
        CompactButton: "CompactButton",
        captionStyle: () => ({}),
        headingStyle: () => ({}),
      },
      "./comet-border": {
        CometCardFrame: "CometCardFrame",
        isDarkTheme: () => false,
        statusSurfaceColors: () => ({
          backgroundColor: "#fff",
          solidBackgroundColor: "#fff",
          borderColor: "#ddd",
          accentColor: "#00f",
          barColor: "#00f",
        }),
      },
      "./display-prefs": sidebarDisplaySettings,
      "./messages": { statusMessages: {} },
      "./model": {
        classifyAgentLiveStatus: () => "idle",
        formatCompactAge: () => "1m",
        formatWorkspaceStatusBadge: () => "",
        createArchiveGuard: () => ({
          isPending: () => false,
          run: async (_id, fn) => fn(),
        }),
        mergeStatusPriority: (a) => a,
        sortStatusGroupsBySeverity: (groups) => groups,
        summarizeWorkspaceStatus: () => ({ key: "idle", label: "idle", count: 0 }),
      },
      "../../shared/matter-contracts": {
        boardAcceptDeliverableRpc: { name: "boardAcceptDeliverable" },
        boardRespondPermissionRpc: { name: "boardRespondPermission" },
        boardSendMessageRpc: { name: "boardSendMessage" },
      },
      "../matter/board-store": {
        getCachedWorkspaceBoardSnapshot: () => null,
        useCachedWorkspaceBoardSnapshot: () => null,
      },
      "../matter/global-inbox-store": {
        GlobalInboxDriver: () => null,
        getGlobalWorkspaceSignal: () => null,
        summarizeGlobalWorkspaceSignal: () => null,
        useGlobalWorkspaceSignal: () => null,
        useMultiHostGlobalInbox: () => ({ entries: [], signalVersion: 0 }),
      },
      "../matter/model": { summarizeBoardSnapshotSignal: () => null },
      "../matter/permission-rpc": { respondPermissionViaBoardRpc: async () => ({ ok: true }) },
      "../settings": {
        useCompanionPreferences: () => ({ enableCompanion: true, enableMatterBoard: true }),
      },
      "./runtime-parser": {
        formatWorkspaceChecks: () => null,
        formatWorkspacePr: () => null,
        formatWorkspaceServices: () => null,
      },
      "./unread-tracker": {
        explorerAgentId: () => null,
        isSideChatUnread: () => false,
        markSideChatViewed() {},
        useSideChatObservations() {},
        useSideChatUnreadVersion: () => 0,
      },
      "./workspace-runtime": {
        useWorkspaceRuntimeMap: () => ({}),
      },
    },
    { useCache: false },
  );
  const SidebarView = sidebarMod.createStatusFlowSidebarView(() => {});
  const renderSidebar = () =>
    sidebarHarness.render(SidebarView, {
      theme: LIGHT_THEME,
      layout: { compact: false, platform: "web" },
      active: { workspace: null, agent: null },
      navigate: { openWorkspace() {}, openAgent() {} },
      openCreateWorkspace() {},
    });

  let tree = renderSidebar();
  findByTestId(tree, "sidebar-display-preset-compact").props.onPress();
  tree = renderSidebar();
  assert.equal(displaySaves.length, 1);
  assert.equal(displaySaves[0].revision, "d1");

  // While first save is in flight (showing stale hostFilter="local", projFilter="repo-a"), queue full preset.
  findByTestId(tree, "sidebar-display-preset-full").props.onPress();

  // First save finishes and host publishes d2 with concurrently updated filters from sidebar.
  displaySaves[0].resolve(true);
  await flushMicrotasks();
  displayState = {
    ...displayState,
    revision: "d2",
    values: {
      ...displaySaves[0].values,
      hostFilter: "remote-2",
      projFilter: "repo-b",
    },
  };
  tree = renderSidebar();
  tree = renderSidebar();
  assert.equal(displaySaves.length, 2);
  assert.equal(displaySaves[1].revision, "d2");
  assert.equal(displaySaves[1].values.diffStat, true);
  assert.equal(displaySaves[1].values.hostFilter, "remote-2");
  assert.equal(displaySaves[1].values.projFilter, "repo-b");

  // While full preset save is in flight, queue reset to defaults and update filters concurrently again.
  findByTestId(tree, "sidebar-display-preset-reset").props.onPress();
  displaySaves[1].resolve(true);
  await flushMicrotasks();
  displayState = {
    ...displayState,
    revision: "d3",
    values: {
      ...displaySaves[1].values,
      hostFilter: "remote-3",
      projFilter: "repo-c",
    },
  };
  tree = renderSidebar();
  tree = renderSidebar();
  assert.equal(displaySaves.length, 3);
  assert.equal(displaySaves[2].revision, "d3");
  assert.equal(
    displaySaves[2].values.diffStat,
    sidebarDisplaySettings.defaultSidebarDisplayPrefs.diffStat,
  );
  assert.equal(displaySaves[2].values.hostFilter, "remote-3");
  assert.equal(displaySaves[2].values.projFilter, "repo-c");
  assert.deepEqual(toastErrors, []);
});
