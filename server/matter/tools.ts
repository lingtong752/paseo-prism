import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type AgentToolResult,
  type PluginServerContext,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import type { ProviderMode } from "@getpaseo/plugin/server/provider";
import { extractParentId, requireMatterTarget, isAgentRunning, isCompanionHelperAgent } from "./board-engine.ts";
import { z } from "zod";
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
  tracked?: <A extends unknown[], T>(fn: (...args: A) => Promise<T>) => (...args: A) => Promise<T>;
  notifyWorkspaceChanged(workspaceId: string | null): void;
  getOrchestrationSettings?: () => MatterOrchestrationSettings;
}

export const MATTER_ROLE_LABEL = "matter.role";
export const MATTER_PARENT_LEAD_ID_LABEL = "matter.parent_lead_id";
const MATTER_ROOT_AGENT_ID_LABEL = "matter.root_agent_id";
const MATTER_SPAWN_TOOL = "matter_spawn_agent";
const reservedSpawnLabels = new Set([
  MATTER_ROLE_LABEL, MATTER_ROOT_AGENT_ID_LABEL, MATTER_PARENT_LEAD_ID_LABEL,
  "paseo.parent-agent-id", "paseo.parent-server-id",
]);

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
    return normalizeOrchestrationSettings({ enableOrchestration: false });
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

const spawnString = z.string().trim().min(1);
const matterSpawnInput = z.object({
  title: spawnString.max(60),
  prompt: spawnString,
  role: z.enum(["lead", "worker"]).optional(),
  workspaceId: spawnString.optional(),
  provider: spawnString.optional(),
  model: spawnString.optional(),
  modeId: spawnString.optional(),
  thinkingOptionId: spawnString.optional(),
  labels: z.record(z.string(), z.string()).optional(),
});
type SpawnInput = z.infer<typeof matterSpawnInput>;

function spawnTarget(caller: PaseoAgent, input: SpawnInput, settings: MatterOrchestrationSettings) {
  const callerRole = nonEmptyString(caller.labels?.[MATTER_ROLE_LABEL]) ?? extractRoleFromMetadata(caller.metadata);
  const role = input.role ?? (classifyMatterSessionRole(callerRole) === "lead" || extractParentId(caller) ? "worker" : "lead");
  const config = role === "lead" ? settings.l1 : settings.l2;
  const custom = config.strategy === "custom" ? config : null;
  // Role settings may already contain a provider/model spec. Model IDs can contain slashes.
  const [configuredProvider, ...configuredModel] = (custom?.provider ?? caller.provider).split("/");
  const [provider, ...explicitModel] = (input.provider ?? configuredProvider).split("/");
  const model = input.model ?? nonEmptyString(explicitModel.join("/")) ??
    (provider === configuredProvider ? custom?.model ?? nonEmptyString(configuredModel.join("/")) : null) ??
    (provider === caller.provider ? nonEmptyString(caller.model) : null);
  return { role, provider, model, custom };
}

// SDK 0.22.1 AgentMode exposes isUnattended. ProviderMode may additionally carry
// permissionTier. Never infer a permission tier from the visual colorTier.
const tierRank = { planning: 0, safe: 1, moderate: 2, dangerous: 3 };
type ModeAccess = Pick<ProviderMode, "id" | "permissionTier" | "isUnattended">;
function isHighAccess(mode: ModeAccess): boolean {
  return mode.id === "full-access" || mode.id === "dangerous" ||
    mode.permissionTier === "dangerous";
}

function wouldElevate(source: ModeAccess, target: ProviderMode): boolean {
  if (target.isUnattended && source.isUnattended !== true) return true;
  if (target.permissionTier && (!Object.hasOwn(tierRank, target.permissionTier) ||
      tierRank[target.permissionTier] > (source.permissionTier ? tierRank[source.permissionTier] : tierRank.planning))) return true;
  if (source.permissionTier && (!Object.hasOwn(tierRank, source.permissionTier) || !target.permissionTier)) return true;
  // A danger indicator can veto a match. It cannot authorize one.
  return (isHighAccess(target) || target.colorTier === "dangerous") &&
    (!isHighAccess(source) || (source.id === "auto" && target.id !== source.id));
}

function sameSafeTier(source: ProviderMode, target: ProviderMode): boolean {
  if (wouldElevate(source, target) || !!source.isUnattended !== !!target.isUnattended) return false;
  return !!source.permissionTier && Object.hasOwn(tierRank, source.permissionTier) &&
    source.permissionTier === target.permissionTier;
}

type SpawnMode = {
  modeId: string | null;
  modeSource: "explicit" | "config" | "inherited" | "mapped" | "unmapped";
  modeWarning?: string;
};

function inheritSpawnMode(caller: PaseoAgent, provider: string, modes: readonly ProviderMode[]): SpawnMode {
  const modeId = nonEmptyString(caller.currentModeId);
  if (modeId && provider === caller.provider) return { modeId, modeSource: "inherited" };
  if (modeId) {
    const source = caller.availableModes?.find(mode => mode.id === modeId);
    const named = modes.filter(mode => mode.id === modeId);
    // The live ID alone can establish a same-name match, never a different-name mapping.
    if (named.length === 1 && !wouldElevate(source ?? { id: modeId }, named[0])) return { modeId, modeSource: "inherited" };
    if (!named.length && source) {
      const matches = modes.filter(mode => mode.id.trim() && sameSafeTier(source, mode));
      if (matches.length === 1) return { modeId: matches[0].id, modeSource: "mapped" };
    }
  }
  return {
    modeId: null,
    modeSource: "unmapped",
    modeWarning: modeId
      ? `${provider} 无法确认同名模式安全或双方 permissionTier 唯一同档（原模式 ${modeId}），已省略 modeId。请核对目标默认权限。`
      : "调用方实时 currentModeId 为空，已省略 modeId。请核对目标默认权限。",
  };
}

export function resolveMatterSpawnConfig({ caller, input, settings, targetModes }: {
  caller: PaseoAgent;
  input: SpawnInput;
  settings: MatterOrchestrationSettings;
  targetModes?: readonly ProviderMode[];
}) {
  const { role, provider, model, custom } = spawnTarget(caller, input, settings);
  const modes = targetModes ?? (provider === caller.provider ? caller.availableModes ?? [] : []);
  const requested = input.modeId ?? custom?.modeId;
  if (requested && modes.length && !modes.some(mode => mode.id === requested)) {
    const availableModes = modes.map(mode => mode.id);
    return { error: `${provider} 不支持 modeId=${requested}，可用模式为 ${availableModes.join(", ")}。`, availableModes };
  }
  const mode: SpawnMode = requested
    ? { modeId: requested, modeSource: input.modeId ? "explicit" : "config" }
    : inheritSpawnMode(caller, provider, modes);
  const extraLabels = Object.entries(input.labels ?? {}).filter(([key]) => !reservedSpawnLabels.has(key));
  const parentLabel = role === "lead" ? MATTER_ROOT_AGENT_ID_LABEL : MATTER_PARENT_LEAD_ID_LABEL;
  const options = { ...(provider === caller.provider ? caller.options : {}), ...custom?.features };
  return {
    role, provider, model, ...mode,
    thinkingOptionId: input.thinkingOptionId ?? custom?.thinkingOptionId ?? nonEmptyString(caller.thinkingOptionId),
    labels: { ...Object.fromEntries(extraLabels), [MATTER_ROLE_LABEL]: role, [parentLabel]: caller.id },
    options: Object.keys(options).length ? options : undefined,
  };
}

function spawnError(code: string, text: string, details: Record<string, unknown> = {}): AgentToolResult {
  return { isError: true, text, structuredContent: { code, error: text, ...details } };
}

async function countActiveChildren(paseo: PaseoApi, callerId: string, limit: number, reserved?: Map<string, number>): Promise<number> {
  // One lead can dispatch into several workspaces. Count each direct child once across the host.
  const active = new Set(reserved?.keys());
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({
      filter: { includeArchived: false },
      page: { limit: 100, cursor },
    });
    for (const { agent } of entries) {
      if (agent.archivedAt || agent.status === "closed") {
        reserved?.delete(agent.id);
        active.delete(agent.id);
        continue;
      }
      if (!isCompanionHelperAgent(agent) && extractParentId(agent) === callerId &&
          (isAgentRunning(agent) || agent.attentionReason === "permission" || agent.pendingPermissions?.length)) {
        active.add(agent.id);
        // Keep the reservation through transient idle/missing list snapshots.
        if (!reserved?.size && active.size >= limit) return active.size;
      }
    }
    if (!pageInfo.hasMore) break;
    if (!pageInfo.nextCursor || cursors.has(pageInfo.nextCursor)) throw new Error("Incomplete agent list");
    cursor = pageInfo.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return active.size;
}

function createMatterSpawnTool(deps: MatterToolsDeps): AgentToolDefinition {
  // Only serialize the capped caller's count + create. Never wait for a worker to finish.
  const creating = new Map<string, Promise<AgentToolResult>>();
  const recent = new Map<string, Map<string, number>>();
  const reservationMs = 30_000;
  return defineAgentTool({
    name: MATTER_SPAWN_TOOL,
    title: "派发可见事项子会话",
    description: "在已有工作区派发可见子会话，自动打标。必填 title 和 prompt。L1 或有父会话的调用方默认派 worker，其他会话默认派 lead。省略的参数按角色配置与调用方实时状态解析，收到 modeWarning 时请核对权限。",
    input: matterSpawnInput,
    async execute(raw, { agent, paseo, signal }) {
      const parsed = matterSpawnInput.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues.map(i => `${i.path.join(".")} ${i.message}`);
        return spawnError("invalid_input", issues.join("，"));
      }
      const input = parsed.data;
      const settings = resolveOrchestrationSettings(deps);
      const disabled = () => spawnError("orchestration_disabled", "主机未启用事项编排，已拒绝派发。");
      if (!settings.enableOrchestration) return disabled();
      let caller: PaseoAgent | undefined;
      try {
        caller = (await paseo.agents.ref(agent.id).refresh())?.agent;
      } catch {
        return spawnError("caller_unavailable", "无法刷新调用方实时快照，已拒绝派发。");
      }
      if (!caller || caller.id !== agent.id || caller.archivedAt || caller.status === "closed" ||
          isCompanionHelperAgent(caller) || isCompanionHelperAgent(agent)) {
        return spawnError("caller_unavailable", "调用方不存在、已归档、已关闭或为辅助会话，已拒绝派发。");
      }
      const workspaceId = input.workspaceId ?? nonEmptyString(caller.workspaceId);
      if (!workspaceId) return spawnError("workspace_required", "调用方没有工作区，请显式指定 workspaceId。");
      let workspace: ReturnType<PaseoApi["workspaces"]["ref"]>;
      let cwd = caller.cwd;
      try {
        workspace = paseo.workspaces.ref(workspaceId);
        if (input.workspaceId) {
          const snapshot = await workspace.refresh();
          if (!snapshot || snapshot.id !== workspaceId || snapshot.archivingAt || !snapshot.workspaceDirectory) {
            return spawnError("workspace_unavailable", `工作区 ${workspaceId} 不存在或目录不可用，已拒绝派发。`);
          }
          cwd = snapshot.workspaceDirectory;
        }
      } catch {
        return spawnError("workspace_unavailable", `无法访问工作区 ${workspaceId}，已拒绝派发。`);
      }

      const { provider } = spawnTarget(caller, input, settings);
      if (!provider) return spawnError("provider_required", "缺少有效的 provider。");
      const sameContext = provider === caller.provider && workspaceId === caller.workspaceId;
      let targetModes = sameContext ? caller.availableModes : [];
      if (!targetModes?.length) {
        try {
          const result = await paseo.providers.listModes(provider, { cwd });
          if (!result.error && result.provider === provider) targetModes = result.modes ?? [];
        } catch {
          // Missing mode data can never justify a cross-provider mapping.
        }
      }
      const resolved = resolveMatterSpawnConfig({ caller, input, settings, targetModes });
      if (resolved.error !== undefined) {
        return spawnError("invalid_mode", resolved.error, { availableModes: resolved.availableModes });
      }
      const { role, modeId, thinkingOptionId, labels, options, modeSource, modeWarning } = resolved;
      // SDK 0.22.1 rejects a bare provider and overwrites config.model when parsing provider/model.
      let model = resolved.model;
      if (!model) {
        try {
          const result = await paseo.providers.listModels(provider, { cwd });
          const defaults = result.models?.filter(m => m.provider === provider && m.isDefault && m.isSelectable !== false);
          if (!result.error && result.provider === provider && defaults?.length === 1) model = nonEmptyString(defaults[0].id);
        } catch {
          // Require an explicit model if the target's default cannot be verified.
        }
        if (!model) return spawnError("model_required", `无法确定 ${provider} 的唯一默认模型，请指定 model。`);
      }

      const create = async (): Promise<AgentToolResult> => {
        if (!resolveOrchestrationSettings(deps).enableOrchestration) return disabled();
        if (signal?.aborted) return spawnError("cancelled", "派发请求已取消。");
        try {
          const child = await workspace.agents.create({
            parent: agent.id, title: input.title, prompt: input.prompt, labels, background: false,
            config: {
              provider: `${provider}/${model}`,
              ...(modeId ? { modeId } : {}),
              ...(thinkingOptionId ? { thinkingOptionId } : {}),
              ...(options ? { options } : {}),
            },
          });
          if (role === "worker" && limit) {
            const reserved = recent.get(agent.id) ?? new Map<string, number>();
            reserved.set(child.id, Date.now() + reservationMs);
            recent.set(agent.id, reserved);
          }
          return {
            text: `已派发 ${role}（agentId=${child.id}，workspaceId=${workspaceId}，${provider}/${model}，modeId=${modeId ?? "未指定"}，${modeSource}，thinkingOptionId=${thinkingOptionId ?? "未指定"}）。如需子会话完成后自动唤醒当前会话，请顺手调用 \`subscribe_agent({ agentId: "${child.id}" })\`。${modeWarning ?? ""}`,
            structuredContent: {
              agentId: child.id, workspaceId, role, provider, model, modeId, thinkingOptionId, modeSource,
              ...(modeWarning ? { modeWarning } : {}),
            },
          };
        } catch (error) {
          return spawnError("create_failed", `派发失败，请核对创建结果后再试。 ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      const limit = settings.maxL2Concurrency;
      if (role !== "worker" || !limit) return create();
      const previous = creating.get(agent.id);
      const checked = async () => {
        await previous;
        try {
          const now = Date.now();
          for (const [callerId, reserved] of recent) {
            for (const [id, expires] of reserved) if (expires <= now) reserved.delete(id);
            if (!reserved.size) recent.delete(callerId);
          }
          const active = await countActiveChildren(paseo, agent.id, limit, recent.get(agent.id));
          if (active >= limit) {
            return spawnError("concurrency_limit", `直属子会话已达并发上限 ${limit}，请等待空位后再派发。`, { limit });
          }
        } catch {
          return spawnError("concurrency_check_failed", "无法核实直属子会话的并发数，已拒绝派发。");
        }
        return create();
      };
      const current = checked();
      creating.set(agent.id, current);
      try {
        return await current;
      } finally {
        if (creating.get(agent.id) === current) creating.delete(agent.id);
      }
    },
  });
}

function dispatchToolsGuidance(agentId: string, role: "lead" | "worker"): string {
  const parentLabel = role === "lead" ? MATTER_ROOT_AGENT_ID_LABEL : MATTER_PARENT_LEAD_ID_LABEL;
  return [
    `优先调用 \`matter_spawn_agent\`，传 title、prompt 和 role="${role}"（跨仓库任务优先传入目标仓库的 workspaceId，减少跨目录审批）。工具自动打标，按用户显式指定、看板 custom 配置、调用方实时快照的顺序取值。可用 \`matter_get_config\` 核对配置。遇到 modeWarning 请核对权限。如需子会话完成后自动唤醒当前会话，派发后顺手调用 \`subscribe_agent({ agentId })\`。`,
    `仅在该工具不可用时才回退 Paseo MCP \`create_agent\`，不得绕过拒绝或并发上限。回退前 L0 和 L1 都必须先调用 \`get_agent_status({ agentId: "${agentId}" })\` 读取实时 currentModeId。继承时显式传入 \`settings.modeId\`，跨 provider 先用 \`inspect_provider\` 确认同名或唯一安全同档模式，无法确认则省略并说明。禁止默认填 "auto" 或隐式提权。`,
    `原生回退按相同优先级传入 provider/model、workspaceId、settings.thinkingOptionId 和 settings.features，任务写入 initialPrompt。保持 \`detached: false\`、\`subscribe: true\`，设置 \`labels: { "matter.role": "${role}", "${parentLabel}": "${agentId}" }\`。禁止使用对 Paseo 不可见的内部隐藏代理。`,
  ].join("\n");
}

export function buildOrchestrationGuidance(
  role: MatterSessionRole | "master",
  resolved: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string | null {
  const normalized = normalizeOrchestrationSettings(settings);
  if (!normalized.enableOrchestration || role === "worker") return null;
  return role === "lead"
    ? buildLeadParallelGuidance(resolved, normalized)
    : buildSmartDispatchGuidance(resolved, normalized);
}

export function buildSmartDispatchGuidance(
  ctx: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string {
  const lines = [
    `${MATTER_ORCHESTRATION_PROMPT_MARKER}当前工作区已开启「智能分流 + 任务看板」子代理调度。`,
    "- **小事直做**。单轮问答、查 1~2 个文件或小范围单文件修改，直接在当前主会话快速完成，不要过度拆子代理。",
    "- 遇到独立复杂事项，或有至少 2 个可并行推进的子任务时，默认派发可见事项主会话，主会话负责统筹与验收汇总。",
    dispatchToolsGuidance(ctx.agentId, "lead"),
  ];
  if (settings.maxL2Concurrency > 0) {
    lines.push(`每个 L1 最多同时运行 ${settings.maxL2Concurrency} 个 L2，超出部分请分批调度。`);
  }
  return lines.join("\n");
}

export function buildLeadParallelGuidance(
  ctx: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string {
  const { maxL2Concurrency } = normalizeOrchestrationSettings(settings);
  return [
    `${MATTER_LEAD_PROMPT_MARKER}你当前是事项主会话（L1，\`matter.role=lead\`），负责并行编排与最终验收。`,
    "存在 2 个及以上独立可并行子工作流时，默认并发拆出可见 L2 执行子会话。仅在单步原子操作或强串行写同一文件时直接动手。",
    maxL2Concurrency > 0
      ? `同一时间最多并发运行 ${maxL2Concurrency} 个 L2，等待已有 L2 完成后再补发下一批，不得突破并发上限。`
      : "当前不设 L2 并发上限。",
    dispatchToolsGuidance(ctx.agentId, "worker"),
    "跟踪子会话，验收汇总并同步事项看板状态。",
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
    if (isCompanionHelperAgent(agent)) continue;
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
      const targetAgentId = input.agentId?.trim() ?? context.agent.id;
      const target = await requireMatterTarget(context.paseo, context.agent.workspaceId, targetAgentId);

      const effectiveNeedsUser =
        input.needsUser !== undefined
          ? input.needsUser
          : input.status === "waiting_user" || input.status === "blocked"
            ? true
            : input.status === "done" || input.status === "working" || input.status === "review"
              ? false
              : undefined;

      const patch: Parameters<MatterBoardStore["upsertMatter"]>[1] = {
        workspaceId: target.workspaceId,
        reportedAt: new Date().toISOString(),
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
      if (!deps.store.isLoaded()) await deps.store.ensureLoaded();
      const targetAgentId = input.agentId?.trim() ?? context.agent.id;
      const version = deps.store.attentionVersion(targetAgentId);
      const target = await requireMatterTarget(context.paseo, context.agent.workspaceId, targetAgentId);
      if (version !== deps.store.attentionVersion(targetAgentId)) {
        return spawnError("stale_attention", "等待刷新时事项或提醒已更新，未清除。请核对最新状态后重试。");
      }
      if (target.status === "error" || target.attentionReason === "error" ||
          target.attentionReason === "permission" || target.pendingPermissions?.length) {
        return spawnError("active_attention", "会话仍有实时错误或待审批操作，请先打开原会话处理。");
      }
      const saved = deps.store.clearAttention(targetAgentId, target.workspaceId ?? null);
      deps.notifyWorkspaceChanged(saved.workspaceId ?? context.agent.workspaceId);
      return {
        text: `已清除事项（agentId=${targetAgentId}）的待处理高亮提醒。`,
        structuredContent: { agentId: targetAgentId, cleared: true },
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

  return [matterUpdateTool, matterClearAttentionTool, matterGetConfigTool, createMatterSpawnTool(deps)];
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
  const tracked = deps.tracked ?? ((fn) => fn);
  const tools = createMatterAgentTools(deps).map((tool): AgentToolDefinition => ({
    ...tool,
    execute: tracked(async (input, context) => tool.execute(input, context)),
  }));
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
  const removeCreateAfter = server.addHook("agent.create.after", tracked(async ({ agent }) => {
    try {
      if (isCompanionHelperAgent(agent)) return;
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
  }));

  // Non-blocking session-open hook: never await writes or daemon RPCs on the opening agent.
  const removeOpenBefore = server.addHook("agent.open.before", async ({ request }) => {
    try {
      // Never inject tools or prompt guidance into background helper agents, side chats, reviewers, or history opens.
      if (request.purpose === "history" || isCompanionHelperAgent(request)) return;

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
      // Tagged sessions can keep reporting while orchestration is off, but cannot spawn.
      const enabledTools = canTools ? tools.filter((tool) => !disabled.has(tool.name) &&
        (tool.name !== MATTER_SPAWN_TOOL || orchestrationSettings.enableOrchestration)) : [];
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
  workspaceId?: string,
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
    // Only an explicit parameter rejection proves that the queued request was never accepted.
    const unsupported =
      /^(?:(?:unknown|unrecognized|unsupported|unexpected) (?:option|parameter|argument|field|key)[: ]+["'`]?activeTurnBehavior["'`]?|["'`]?activeTurnBehavior["'`]? (?:is )?(?:unsupported|not supported))[.!]?$/i;
    const rejected = { ok: false, deliveryMode: "queue" as const, error: queueMsg };
    if (!unsupported.test(queueMsg.trim())) return rejected;
    try {
      // The legacy default can interrupt an active turn. Never downgrade without fresh idle proof.
      const agent = (await ref.refresh().catch(() => null))?.agent;
      if (!agent || agent.id !== agentId || isCompanionHelperAgent(agent) ||
          (workspaceId && agent.workspaceId !== workspaceId) || agent.status !== "idle" || agent.activeTurn ||
          agent.archivedAt || agent.nextTurnPending || isAgentRunning(agent) || agent.pendingPermissions?.length) return rejected;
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
