import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginServerContext,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  legacySideChatSourceKey,
  reviewSourceKey,
  sideChatSourceKey,
} from "../../shared/contracts.ts";
import { matterReportStatusSchema } from "../../shared/matter-contracts.ts";
import {
  DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
  formatRoleProviderSpec,
  normalizeOrchestrationSettings,
  type MatterOrchestrationSettings,
  type RoleAgentConfig,
} from "../../shared/matter-settings.ts";
import type { MatterBoardStore, PersistedAgentSessionMeta } from "./store";

export interface MatterToolsDeps {
  store: MatterBoardStore;
  notifyWorkspaceChanged(workspaceId: string | null): void;
  getOrchestrationSettings?: () => MatterOrchestrationSettings;
}

export const MATTER_ROLE_LABEL = "matter.role";
export const MATTER_PARENT_LEAD_ID_LABEL = "matter.parent_lead_id";

export const MATTER_COMMON_PROMPT_MARKER = "【事项看板协同约定】";
export const MATTER_ORCHESTRATION_PROMPT_MARKER = "【事项编排配置约束】";
export const MATTER_LEAD_PROMPT_MARKER = "【事项主会话（L1）并行加速调度约束】";
export const MATTER_WORKER_PROMPT_MARKER = "【事项执行子会话（L2）交付约束】";

export type MatterSessionRole = "lead" | "worker" | "normal";

export interface ResolvedSessionContext {
  role: MatterSessionRole;
  rawRole: string | null;
  labels: Record<string, string>;
  agentId: string;
  workspaceId: string | null;
  provider: string | null;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
}

interface PendingCreateSnapshot {
  workspaceId: string | null;
  cwd: string;
  title: string | null;
  provider: string;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  createdAtMs: number;
}

const PENDING_CREATE_TTL_MS = 30_000;
const PENDING_CREATE_MAX_ENTRIES = 64;

export const MATTER_SYSTEM_GUIDANCE = [
  `${MATTER_COMMON_PROMPT_MARKER}当前工作区已启用 Paseo 事项看板（matter-board）。`,
  "如你作为事项主会话（L1）推进阶段性进展、完成里程碑，或遇到需要用户决策/审批/确认的阻塞，可调用 `matter_update` 上报简洁的业务态进展（stage / summary / progress / status / needsUser / needsUserReason / recommendation）；问题解决后可调用 `matter_clear_attention` 清除待处理提醒。",
  "注意：汇报聚焦业务结论与阻塞决策，不需要上报内部子会话并行数。",
].join("\n");

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeLabels(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

function formatProviderModel(provider: string | null, model: string | null): string | null {
  if (!provider) return null;
  if (provider.includes("/")) return provider;
  if (model) return `${provider}/${model}`;
  return provider;
}

export function classifyMatterSessionRole(rawRole: string | null | undefined): MatterSessionRole {
  const normalized = nonEmptyString(rawRole)?.toLowerCase();
  if (normalized === "lead") return "lead";
  if (normalized === "worker") return "worker";
  return "normal";
}

function resolveOrchestrationSettings(
  deps?: Pick<MatterToolsDeps, "getOrchestrationSettings">,
): MatterOrchestrationSettings {
  try {
    const raw = deps?.getOrchestrationSettings?.();
    return normalizeOrchestrationSettings(raw ?? DEFAULT_MATTER_ORCHESTRATION_SETTINGS);
  } catch {
    return normalizeOrchestrationSettings(DEFAULT_MATTER_ORCHESTRATION_SETTINGS);
  }
}

function formatRoleConfigPayload(config: RoleAgentConfig) {
  return {
    strategy: config.strategy,
    provider: config.provider,
    model: config.model,
    providerSpec: formatRoleProviderSpec(config),
    modeId: config.modeId,
    thinkingOptionId: config.thinkingOptionId,
    features: { ...config.features },
  };
}

function collectCustomRoleParamSnippets(config: RoleAgentConfig): string[] {
  if (config.strategy !== "custom") return [];
  const snippets: string[] = [];
  const providerSpec = formatRoleProviderSpec(config);
  if (providerSpec) {
    snippets.push(`provider: "${providerSpec}"`);
  }
  if (config.modeId) {
    snippets.push(`settings.modeId: "${config.modeId}"`);
  }
  if (config.thinkingOptionId) {
    snippets.push(`settings.thinkingOptionId: "${config.thinkingOptionId}"`);
  }
  const featureEntries = Object.entries(config.features ?? {});
  if (featureEntries.length > 0) {
    snippets.push(`settings.features: ${JSON.stringify(config.features)}`);
  }
  return snippets;
}

export function buildOrchestrationGuidance(
  role: MatterSessionRole | "master",
  resolved: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string | null {
  const normalized = normalizeOrchestrationSettings(settings);

  if (role === "worker") {
    return null;
  }

  if (role === "lead") {
    return buildLeadParallelGuidance(resolved, normalized);
  }

  // Normal top-level session: concise Smart Dispatch guidance.
  // Small questions/edits stay fast in the main chat; complex or >=2 parallel tasks auto-dispatch visible subagents.
  const l1Snippets = collectCustomRoleParamSnippets(normalized.l1);
  const l2Snippets = collectCustomRoleParamSnippets(normalized.l2);
  const hasConcurrencyCap = normalized.maxL2Concurrency > 0;

  const lines: string[] = [
    `${MATTER_ORCHESTRATION_PROMPT_MARKER}当前工作区已开启「智能分流 + 任务看板」子代理调度：`,
    "- **小事直做**：单轮问答、查 1~2 个文件或小范围单文件修改，直接在当前主会话快速完成，不要过度拆子代理。",
    "- **大事 / 多任务自动派子代理**：遇到独立复杂事项，或存在 **≥2 个可并行推进的子任务**（如多源调研、多模块开发、实现与独立 E2E/Code Review 并行）时，**默认调用 Paseo `create_agent` 派发可见子智能体**（保持默认 `detached: false` 与 `subscribe: true`，**禁止**使用对 Paseo 不可见的内部隐藏代理），主会话专注统筹与验收汇总。",
    `- **看板打标与并发**：派发事项主子代理时打标 \`labels: { "matter.role": "lead", "matter.root_agent_id": "${resolved.agentId}" }\`（或执行子代理打标 \`matter.role: "worker"\`）；派发前可调 \`matter_get_config\` 核对主机配置。`,
  ];
  if (l1Snippets.length > 0) {
    lines.push(`- 主机已配置 L1 优先参数：${l1Snippets.join("，")}（未填字段继承当前会话）。`);
  }
  if (l2Snippets.length > 0) {
    lines.push(`- 主机已配置 L2 优先参数：${l2Snippets.join("，")}（未填字段继承调用方）。`);
  }
  if (hasConcurrencyCap) {
    lines.push(
      `- 并发上限：同一时间最多并发运行 ${normalized.maxL2Concurrency} 个并行子智能体，超出部分请分批调度。`,
    );
  }
  return lines.join("\n");
}

export function buildLeadParallelGuidance(
  ctx: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string {
  const normalized = normalizeOrchestrationSettings(settings);
  const providerModel = formatProviderModel(ctx.provider, ctx.model);
  const runtimeHints: string[] = [`agentId=\`${ctx.agentId}\``];
  if (ctx.workspaceId) runtimeHints.push(`workspaceId=\`${ctx.workspaceId}\``);
  if (providerModel) runtimeHints.push(`provider=\`${providerModel}\``);
  if (ctx.modeId) runtimeHints.push(`modeId=\`${ctx.modeId}\``);
  if (ctx.thinkingOptionId) runtimeHints.push(`thinkingOptionId=\`${ctx.thinkingOptionId}\``);

  const l2CustomSnippets = collectCustomRoleParamSnippets(normalized.l2);
  const maxL2Concurrency = normalized.maxL2Concurrency;

  const parallelRuleLine =
    maxL2Concurrency > 0
      ? `1. 接到任务先拆解与分批并发：凡存在 **2 个及以上独立可并行子工作流**（如多源调研、前后端/多模块实现、多仓排查、并行验证/Review），**必须默认并发拆出 L2 执行子会话**，不得自己串行闷头做完；**并发上限红线：同一时间最多并发运行 ${maxL2Concurrency} 个 L2 执行子会话**，若拆解出的独立子任务超过 ${maxL2Concurrency} 个，必须分批调度（等待已有 L2 完成后再补发下一批），不得突破并发上限。`
      : "1. 接到任务先拆解：凡存在 **2 个及以上独立可并行子工作流**（如多源调研、前后端/多模块实现、多仓排查、并行验证/Review），**必须默认并发拆出多个 L2 执行子会话**（当前不设并发上限，效率优先），不得自己串行闷头做完。";

  const l2ConfigRuleLine =
    l2CustomSnippets.length > 0
      ? `3. L2 看板配置与打标规范：拉起 L2 时**优先使用用户在看板配置的 L2 参数**（${l2CustomSnippets.join("，")}），未填字段再继承当前 L1（\`provider/model\`、\`modeId\`、\`thinkingOptionId\`、\`workspaceId\`），并保持 \`notifyOnFinish: true\`；调用 \`mcp__paseo__create_agent\` 前可先调用 \`matter_get_config\` 复核最新热更新配置；同时必须打上 \`labels: { "matter.role": "worker", "${MATTER_PARENT_LEAD_ID_LABEL}": "${ctx.agentId}" }\`。`
      : `3. L2 继承与打标规范：每个 L2 必须默认继承当前 L1 的 \`provider/model\`、\`modeId\`、\`thinkingOptionId\`、\`workspaceId\`，并保持 \`notifyOnFinish: true\`（仅当用户明确指定其他模型/参数或看板已改配时才覆盖，可随时调用 \`matter_get_config\` 复核最新热更新配置）；同时必须打上 \`labels: { "matter.role": "worker", "${MATTER_PARENT_LEAD_ID_LABEL}": "${ctx.agentId}" }\`。`;

  const inheritanceNote =
    ctx.model || ctx.modeId || ctx.thinkingOptionId
      ? `当前已识别到的 L1 运行上下文：${runtimeHints.join("，")}（如部分字段未列出，可通过 \`mcp__paseo__get_agent_status\` 查询自身最新配置后完整继承）。`
      : `当前 L1 会话标识：${runtimeHints.join("，")}（创建 L2 前如未掌握自身完整 \`provider/model\`、\`modeId\`、\`thinkingOptionId\`，先调用 \`mcp__paseo__get_agent_status({ agentId: "${ctx.agentId}" })\` 自查并完整继承）。`;

  return [
    `${MATTER_LEAD_PROMPT_MARKER}你当前是事项主会话（L1，\`matter.role=lead\`），核心职责是把控全局、并行编排与最终验收：`,
    parallelRuleLine,
    "2. 调度工具红线：拉起 L2 **必须使用 Paseo MCP `mcp__paseo__create_agent`**，**禁止**使用对 Paseo 不可见的 Claude 内部 `Agent` 工具。",
    l2ConfigRuleLine,
    `4. ${inheritanceNote}`,
    "5. 仅在单步原子操作或强串行写同一文件时，才由你（L1）直接动手执行；其余独立子任务优先并发派发 L2 并由你负责验收汇总与事项看板状态同步。",
  ].join("\n");
}

export function buildWorkerDeliveryGuidance(): string {
  return [
    `${MATTER_WORKER_PROMPT_MARKER}你当前是事项执行子会话（L2，\`matter.role=worker\`）：`,
    "请专注高效、端到端交付当前分配的子任务并做好自测验证；**默认不要继续分裂 L3 子会话**（防套娃，除非任务极复杂且确有强并行必要）。",
  ].join("\n");
}

export function buildRoleSystemPrompts(
  ctx: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string[] {
  const prompts: string[] = [MATTER_SYSTEM_GUIDANCE];
  if (ctx.role === "lead") {
    const leadGuidance = buildOrchestrationGuidance("lead", ctx, settings);
    if (leadGuidance) prompts.push(leadGuidance);
  } else if (ctx.role === "worker") {
    prompts.push(buildWorkerDeliveryGuidance());
  } else {
    const orchestrationGuidance = buildOrchestrationGuidance(ctx.role, ctx, settings);
    if (orchestrationGuidance) prompts.push(orchestrationGuidance);
  }
  return prompts;
}

export function mergeMatterSystemPrompts(
  existingPrompt: readonly string[] | undefined,
  ctx: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string[] {
  const base = Array.isArray(existingPrompt) ? [...existingPrompt] : [];
  const filtered = base.filter(
    (entry) =>
      !entry.includes(MATTER_COMMON_PROMPT_MARKER) &&
      !entry.includes(MATTER_ORCHESTRATION_PROMPT_MARKER) &&
      !entry.includes(MATTER_LEAD_PROMPT_MARKER) &&
      !entry.includes(MATTER_WORKER_PROMPT_MARKER),
  );
  return [...filtered, ...buildRoleSystemPrompts(ctx, settings)];
}

export function cacheAgentSnapshotsMeta(store: MatterBoardStore, agents: readonly PaseoAgent[]): void {
  for (const agent of agents) {
    if (agent.background || agent.internal) continue;
    const labels = normalizeLabels(agent.labels);
    const role = nonEmptyString(labels[MATTER_ROLE_LABEL]);
    const model = nonEmptyString(agent.model) ?? nonEmptyString(agent.runtimeInfo?.model);
    const modeId = nonEmptyString(agent.currentModeId) ?? nonEmptyString(agent.runtimeInfo?.modeId);
    const thinkingOptionId =
      nonEmptyString(agent.thinkingOptionId) ??
      nonEmptyString(agent.effectiveThinkingOptionId) ??
      nonEmptyString(agent.runtimeInfo?.thinkingOptionId);
    const provider = nonEmptyString(agent.provider);

    if (!role && !model && !modeId && !thinkingOptionId && Object.keys(labels).length === 0) {
      continue;
    }

    store.upsertAgentSessionMeta(agent.id, {
      workspaceId: nonEmptyString(agent.workspaceId),
      role,
      labels,
      provider,
      model,
      modeId,
      thinkingOptionId,
    });
  }
}

export function createMatterAgentTools(deps: MatterToolsDeps): AgentToolDefinition[] {
  const matterUpdateTool = defineAgentTool({
    name: "matter_update",
    title: "更新事项看板进展",
    description:
      "主动向 Paseo 右侧事项看板上报某个事项（默认为当前会话，L0/主会话也可传 agentId 指定目标 L1 事项会话）的业务态进展、阶段、百分比或待用户决策提醒。",
    input: z.object({
      agentId: z
        .string()
        .min(1)
        .optional()
        .describe("目标事项主会话 ID；不填则默认更新当前调用工具的会话。"),
      title: z.string().min(1).max(160).optional().describe("事项名称（覆盖默认会话标题）"),
      stage: z.string().max(80).optional().describe("当前阶段短标签，如：方案设计、联调验证、发布验收；传空字符串清除"),
      summary: z.string().max(500).optional().describe("一句话业务进度摘要，面向决策者"),
      progress: z
        .number()
        .min(0)
        .max(100)
        .nullable()
        .optional()
        .describe("0-100 的明确百分比进度；不适用或要清除可传 null"),
      status: matterReportStatusSchema
        .optional()
        .describe("事项状态：working(进行中) | waiting_user(待用户处理) | review(待验收) | done(已完成) | blocked(阻塞待处理)"),
      needsUser: z
        .boolean()
        .optional()
        .describe("是否需要用户介入处理；当 status 为 waiting_user 或 blocked 时会自动置为 true"),
      needsUserReason: z
        .string()
        .max(400)
        .nullable()
        .optional()
        .describe("为什么需要用户介入（例如待决策问题、关键风险或审批原因）"),
      recommendation: z
        .string()
        .max(400)
        .nullable()
        .optional()
        .describe("给用户的推荐选项或建议处理动作"),
    }),
    async execute(input, context) {
      await deps.store.ensureLoaded();
      const targetAgentId = input.agentId?.trim() || context.agent.id;
      let targetWorkspaceId =
        targetAgentId === context.agent.id ? context.agent.workspaceId : null;

      if (!targetWorkspaceId) {
        try {
          const refreshed = await context.paseo.agents.ref(targetAgentId).refresh();
          targetWorkspaceId = refreshed?.agent.workspaceId ?? context.agent.workspaceId;
        } catch {
          targetWorkspaceId = context.agent.workspaceId;
        }
      }

      const effectiveNeedsUser =
        input.needsUser !== undefined
          ? input.needsUser
          : input.status === "waiting_user" || input.status === "blocked"
            ? true
            : input.status === "done" || input.status === "working" || input.status === "review"
              ? false
              : undefined;

      const patch: Parameters<MatterBoardStore["upsertMatter"]>[1] = {
        workspaceId: targetWorkspaceId,
      };
      if (input.title !== undefined) patch.title = input.title.trim() || null;
      if (input.stage !== undefined) patch.stage = input.stage.trim() || null;
      if (input.summary !== undefined) patch.summary = input.summary.trim() || null;
      if (input.progress !== undefined) patch.progress = input.progress;
      if (input.status !== undefined) patch.reportedStatus = input.status;
      if (effectiveNeedsUser !== undefined) {
        patch.needsUser = effectiveNeedsUser;
        if (!effectiveNeedsUser && input.needsUserReason === undefined) {
          patch.needsUserReason = null;
        }
      }
      if (input.needsUserReason !== undefined) {
        patch.needsUserReason = input.needsUserReason ? input.needsUserReason.trim() || null : null;
      }
      if (input.recommendation !== undefined) {
        patch.recommendation = input.recommendation ? input.recommendation.trim() || null : null;
      }
      // Re-raising attention overrides prior ack
      if (effectiveNeedsUser === true) {
        patch.attentionAckAt = null;
      }

      const saved = deps.store.upsertMatter(targetAgentId, patch);
      deps.notifyWorkspaceChanged(saved.workspaceId);

      // Send a native Paseo notification when explicitly escalating to user
      if (saved.needsUser && saved.needsUserReason) {
        try {
          await context.notifications.send({
            title: `事项待处理：${saved.title ?? context.agent.title ?? targetAgentId.slice(0, 8)}`,
            body: saved.needsUserReason,
            key: `matter-needs-user:${targetAgentId}:${saved.needsUserReason.slice(0, 40)}`,
            open: { type: "agent", agentId: targetAgentId },
          });
        } catch {
          // Best-effort notification
        }
      }

      return {
        text: `已更新事项看板（agentId=${targetAgentId}，status=${saved.reportedStatus ?? "auto"}${saved.stage ? `，stage=${saved.stage}` : ""}${saved.progress !== null ? `，progress=${saved.progress}%` : ""}）。`,
        structuredContent: saved,
      };
    },
  });

  const matterClearAttentionTool = defineAgentTool({
    name: "matter_clear_attention",
    title: "清除事项待处理提醒",
    description:
      "清除指定事项（默认当前会话）在事项看板上的“待你处理”高亮提醒。",
    input: z.object({
      agentId: z
        .string()
        .min(1)
        .optional()
        .describe("目标事项主会话 ID；不填则默认当前会话。"),
    }),
    async execute(input, context) {
      await deps.store.ensureLoaded();
      const targetAgentId = input.agentId?.trim() || context.agent.id;
      const saved = deps.store.clearAttention(targetAgentId, context.agent.workspaceId);
      deps.notifyWorkspaceChanged(saved.workspaceId ?? context.agent.workspaceId);
      return {
        text: `已清除事项（agentId=${targetAgentId}）的待处理高亮提醒。`,
        structuredContent: saved,
      };
    },
  });

  const matterGetConfigTool = defineAgentTool({
    name: "matter_get_config",
    title: "读取事项编排配置",
    description:
      "只读查询当前事项看板生效的 L1/L2 编排配置（模型/Provider、modeId、thinkingOptionId、features 及 L2 并发上限），支持运行时热更新读取，无需重启会话。",
    input: z.object({}),
    async execute(_input, context) {
      const settings = resolveOrchestrationSettings(deps);
      const concurrencyLabel =
        settings.maxL2Concurrency > 0
          ? `最多同时运行 ${settings.maxL2Concurrency} 个 L2`
          : "不限并发";
      const payload = {
        l1: formatRoleConfigPayload(settings.l1),
        l2: formatRoleConfigPayload(settings.l2),
        maxL2Concurrency: settings.maxL2Concurrency,
        concurrencyLabel,
        currentAgent: {
          agentId: context.agent.id,
          workspaceId: context.agent.workspaceId ?? null,
        },
      };
      return {
        text: JSON.stringify(payload, null, 2),
        structuredContent: payload,
      };
    },
  });

  return [matterUpdateTool, matterClearAttentionTool, matterGetConfigTool];
}

function extractRoleFromMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const direct = nonEmptyString(metadata[MATTER_ROLE_LABEL]);
  if (direct) return direct;
  const nested = metadata.matter;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return nonEmptyString((nested as Record<string, unknown>).role);
  }
  return null;
}

function consumeMatchingCreateSnapshot(
  pendingCreates: PendingCreateSnapshot[],
  candidate: {
    workspaceId: string | null;
    cwd: string;
    provider: string;
    title: string | null;
  },
  nowMs: number,
): PendingCreateSnapshot | null {
  // Prune stale entries first.
  for (let i = pendingCreates.length - 1; i >= 0; i -= 1) {
    if (nowMs - pendingCreates[i].createdAtMs > PENDING_CREATE_TTL_MS) {
      pendingCreates.splice(i, 1);
    }
  }

  // Prefer matching workspaceId + cwd + provider + title; fallback to workspaceId + cwd + provider.
  let matchIndex = pendingCreates.findIndex(
    (entry) =>
      entry.workspaceId === candidate.workspaceId &&
      entry.cwd === candidate.cwd &&
      entry.provider === candidate.provider &&
      entry.title !== null &&
      candidate.title !== null &&
      entry.title === candidate.title,
  );

  if (matchIndex === -1) {
    matchIndex = pendingCreates.findIndex(
      (entry) =>
        entry.workspaceId === candidate.workspaceId &&
        entry.cwd === candidate.cwd &&
        entry.provider === candidate.provider,
    );
  }

  if (matchIndex === -1) return null;
  const [matched] = pendingCreates.splice(matchIndex, 1);
  return matched;
}

function resolveSessionContext(input: {
  request: PluginSessionOpenRequest;
  cached?: PersistedAgentSessionMeta;
  createSnapshot?: PendingCreateSnapshot | null;
}): ResolvedSessionContext {
  const { request, cached, createSnapshot } = input;
  const requestLabels = normalizeLabels(request.labels);
  const mergedLabels: Record<string, string> = {
    ...(cached?.labels ?? {}),
    ...requestLabels,
  };

  const rawRole =
    nonEmptyString(requestLabels[MATTER_ROLE_LABEL]) ??
    extractRoleFromMetadata(request.metadata) ??
    nonEmptyString(cached?.role) ??
    nonEmptyString(cached?.labels[MATTER_ROLE_LABEL]);

  const role = classifyMatterSessionRole(rawRole);

  return {
    role,
    rawRole,
    labels: mergedLabels,
    agentId: request.agentId,
    workspaceId: request.workspaceId ?? cached?.workspaceId ?? createSnapshot?.workspaceId ?? null,
    provider: nonEmptyString(request.provider) ?? createSnapshot?.provider ?? cached?.provider ?? null,
    model: createSnapshot?.model ?? cached?.model ?? null,
    modeId: createSnapshot?.modeId ?? cached?.modeId ?? null,
    thinkingOptionId: createSnapshot?.thinkingOptionId ?? cached?.thinkingOptionId ?? null,
  };
}

export function attachMatterToolsHook(server: PluginServerContext, deps: MatterToolsDeps): () => void {
  const tools = createMatterAgentTools(deps);
  const toolNames = new Set(tools.map((t) => t.name));
  const pendingCreates: PendingCreateSnapshot[] = [];
  const memorySessionMeta = new Map<string, PersistedAgentSessionMeta>();

  const rememberSessionMeta = (
    agentId: string,
    patch: Partial<Omit<PersistedAgentSessionMeta, "agentId" | "updatedAt">> & {
      labels?: Record<string, string>;
    },
  ): PersistedAgentSessionMeta => {
    if (!deps.store.isLoaded()) {
      const prev = memorySessionMeta.get(agentId);
      const mergedLabels: Record<string, string> = {
        ...(prev?.labels ?? {}),
        ...(patch.labels ?? {}),
      };
      const roleFromPatch =
        patch.role !== undefined
          ? patch.role && patch.role.trim()
            ? patch.role.trim()
            : null
          : undefined;
      const roleFromLabels =
        typeof mergedLabels[MATTER_ROLE_LABEL] === "string" &&
        mergedLabels[MATTER_ROLE_LABEL].trim()
          ? mergedLabels[MATTER_ROLE_LABEL].trim()
          : null;
      const next: PersistedAgentSessionMeta = {
        agentId,
        workspaceId: patch.workspaceId !== undefined ? patch.workspaceId : prev?.workspaceId ?? null,
        role: roleFromPatch !== undefined ? roleFromPatch : roleFromLabels ?? prev?.role ?? null,
        labels: mergedLabels,
        provider: patch.provider !== undefined ? patch.provider : prev?.provider ?? null,
        model: patch.model !== undefined ? patch.model : prev?.model ?? null,
        modeId: patch.modeId !== undefined ? patch.modeId : prev?.modeId ?? null,
        thinkingOptionId:
          patch.thinkingOptionId !== undefined
            ? patch.thinkingOptionId
            : prev?.thinkingOptionId ?? null,
        updatedAt: new Date().toISOString(),
      };
      memorySessionMeta.set(agentId, next);
      return next;
    }
    const saved = deps.store.upsertAgentSessionMeta(agentId, patch);
    memorySessionMeta.set(agentId, saved);
    return saved;
  };

  // Capture model/modeId/thinkingOptionId at creation time without blocking or calling back into daemon.
  const removeCreateBefore = server.addHook("agent.create.before", async ({ request }) => {
    try {
      const config = request.config;
      if (!config || config.internal) return;
      const nowMs = Date.now();
      pendingCreates.push({
        workspaceId: request.workspaceId ?? null,
        cwd: config.cwd,
        title: nonEmptyString(config.title),
        provider: config.provider,
        model: nonEmptyString(config.model),
        modeId: nonEmptyString(config.modeId),
        thinkingOptionId: nonEmptyString(config.thinkingOptionId),
        createdAtMs: nowMs,
      });
      if (pendingCreates.length > PENDING_CREATE_MAX_ENTRIES) {
        pendingCreates.splice(0, pendingCreates.length - PENDING_CREATE_MAX_ENTRIES);
      }
    } catch (error) {
      console.error("[matter-board] agent.create.before cache failed:", error);
    }
    return;
  });

  // Mirror newly created agent identity/role metadata non-blockingly into memory & store cache.
  const removeCreateAfter = server.addHook("agent.create.after", async ({ agent }) => {
    try {
      if (agent.background) return;
      await deps.store.ensureLoaded();
      const matchedCreate = consumeMatchingCreateSnapshot(
        pendingCreates,
        {
          workspaceId: agent.workspaceId ?? null,
          cwd: agent.cwd,
          provider: agent.provider,
          title: nonEmptyString(agent.title),
        },
        Date.now(),
      );
      const roleFromMetadata = extractRoleFromMetadata(agent.metadata);
      rememberSessionMeta(agent.id, {
        workspaceId: agent.workspaceId ?? null,
        provider: nonEmptyString(agent.provider),
        ...(roleFromMetadata ? { role: roleFromMetadata } : {}),
        ...(matchedCreate?.model ? { model: matchedCreate.model } : {}),
        ...(matchedCreate?.modeId ? { modeId: matchedCreate.modeId } : {}),
        ...(matchedCreate?.thinkingOptionId
          ? { thinkingOptionId: matchedCreate.thinkingOptionId }
          : {}),
      });
    } catch (error) {
      console.error("[matter-board] agent.create.after cache failed:", error);
    }
  });

  // Non-blocking session-open hook: never await writes or daemon RPCs on the opening agent.
  const removeOpenBefore = server.addHook("agent.open.before", async ({ request }) => {
    try {
      // Never inject tools or prompt guidance into background helper agents, side chats, reviewers, or history opens.
      if (request.background || request.purpose === "history") {
        return;
      }
      const meta = request.metadata ?? {};
      if (
        (typeof meta[sideChatSourceKey] === "string" && meta[sideChatSourceKey].trim()) ||
        (typeof meta[legacySideChatSourceKey] === "string" && meta[legacySideChatSourceKey].trim()) ||
        (typeof meta[reviewSourceKey] === "string" && meta[reviewSourceKey].trim())
      ) {
        return;
      }

      // Level-2 switch: only inject matter_* tools & orchestration prompts when enabled (or when explicitly tagged lead/worker).
      const orchestrationSettings = resolveOrchestrationSettings(deps);
      const reqRole =
        typeof request.labels?.[MATTER_ROLE_LABEL] === "string"
          ? request.labels[MATTER_ROLE_LABEL].trim().toLowerCase()
          : "";
      const isExplicitMatterRole = reqRole === "lead" || reqRole === "worker";
      if (!orchestrationSettings.enableOrchestration && !isExplicitMatterRole) {
        return;
      }

      const canTools = request.capabilities?.tools === true;
      const disabled = new Set(request.capabilities?.disabledTools ?? []);
      const enabledTools = canTools ? tools.filter((tool) => !disabled.has(tool.name)) : [];
      const shouldAppendPrompt = request.capabilities?.appendSystemPrompt === true;

      if (enabledTools.length === 0 && !shouldAppendPrompt) {
        return;
      }

      const cached =
        memorySessionMeta.get(request.agentId) ?? deps.store.getAgentSessionMeta(request.agentId);
      const matchedCreate =
        request.reason === "create"
          ? consumeMatchingCreateSnapshot(
              pendingCreates,
              {
                workspaceId: request.workspaceId ?? null,
                cwd: request.cwd,
                provider: request.provider,
                title: nonEmptyString(request.title),
              },
              Date.now(),
            )
          : null;

      const resolved = resolveSessionContext({
        request,
        cached,
        createSnapshot: matchedCreate,
      });

      // Keep local cache warm with latest request labels/role/runtime hints (pure in-memory + debounced disk write).
      rememberSessionMeta(request.agentId, {
        workspaceId: resolved.workspaceId,
        role: resolved.rawRole,
        labels: resolved.labels,
        provider: resolved.provider,
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.modeId ? { modeId: resolved.modeId } : {}),
        ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
      });

      const nextRequest: PluginSessionOpenRequest = { ...request };

      if (enabledTools.length > 0) {
        const existingTools = Array.isArray(request.tools)
          ? request.tools.filter((tool) => !toolNames.has(tool.name))
          : [];
        nextRequest.tools = [...existingTools, ...enabledTools];
      }

      if (shouldAppendPrompt) {
        nextRequest.appendSystemPrompt = mergeMatterSystemPrompts(
          request.appendSystemPrompt,
          resolved,
          orchestrationSettings,
        );
      }

      return nextRequest;
    } catch (error) {
      console.error("[matter-board] agent.open.before failed:", error);
      return;
    }
  });

  return () => {
    removeCreateBefore();
    removeCreateAfter();
    removeOpenBefore();
  };
}

export async function sendMessageWithQueueFallback(
  paseo: PaseoApi,
  agentId: string,
  message: string,
): Promise<{ ok: boolean; deliveryMode: "queue" | "default"; error: string | null }> {
  const trimmed = message.trim();
  if (!trimmed) {
    return { ok: false, deliveryMode: "queue", error: "消息内容不能为空" };
  }
  const ref = paseo.agents.ref(agentId);
  try {
    await ref.send(trimmed, { activeTurnBehavior: "queue" });
    return { ok: true, deliveryMode: "queue", error: null };
  } catch (queueError) {
    const queueMsg = queueError instanceof Error ? queueError.message : String(queueError);
    // Compatibility fallback only for older hosts or providers rejecting activeTurnBehavior: "queue"
    const looksLikeUnsupportedOption =
      /activeTurnBehavior|queue|unsupported|unknown option|invalid/i.test(queueMsg);
    if (!looksLikeUnsupportedOption) {
      return {
        ok: false,
        deliveryMode: "queue",
        error: queueMsg,
      };
    }
    try {
      await ref.send(trimmed);
      return { ok: true, deliveryMode: "default", error: null };
    } catch (fallbackError) {
      return {
        ok: false,
        deliveryMode: "default",
        error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
      };
    }
  }
}
