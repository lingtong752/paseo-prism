import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type AgentToolResult,
  type PluginServerContext,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import type { ProviderMode } from "@getpaseo/plugin/server/provider";
import {
  extractParentId,
  requireRelatedMatterTarget,
  isAgentRunning,
  isCompanionHelperAgent,
} from "./board-engine.ts";
import { z } from "zod";
import { matterReportStatusSchema } from "../../shared/matter-contracts.ts";
import {
  MATTER_ID_LABEL,
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROLE_LABEL,
  MATTER_ROOT_AGENT_ID_LABEL,
  MATTER_TITLE_LABEL,
} from "../../shared/matter-domain.ts";
import {
  DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
  formatRoleProviderSpec,
  normalizeOrchestrationSettings,
  type MatterOrchestrationSettings,
  type RoleAgentConfig,
} from "../../shared/matter-settings.ts";
import type { MatterBoardStore, PersistedAgentSessionMeta } from "./store";
import type { HostAgentDirectoryCache } from "./host-agent-cache.ts";

export type MatterToolsHostCache = Pick<
  HostAgentDirectoryCache,
  "isLiveSubscribed" | "getDirectChildren" | "getAgent" | "upsertAgent"
> &
  Partial<Pick<HostAgentDirectoryCache, "getAllAgents">>;

export interface MatterToolsDeps {
  store: MatterBoardStore;
  tracked?: <A extends unknown[], T>(fn: (...args: A) => Promise<T>) => (...args: A) => Promise<T>;
  notifyWorkspaceChanged(workspaceId: string | null): void;
  notifyAgentChanged?: (agentId: string, workspaceId: string | null) => void;
  getOrchestrationSettings?: () => MatterOrchestrationSettings;
  hostCache?: MatterToolsHostCache;
}

export { MATTER_ID_LABEL, MATTER_PARENT_LEAD_ID_LABEL, MATTER_ROLE_LABEL };
const MATTER_SPAWN_TOOL = "matter_spawn_agent";
const MATTER_UPDATE_TOOL = "matter_update";
const MATTER_CLEAR_ATTENTION_TOOL = "matter_clear_attention";
const MATTER_GET_CONFIG_TOOL = "matter_get_config";
const WORKER_BLOCKED_TOOLS = new Set([
  MATTER_SPAWN_TOOL,
  MATTER_UPDATE_TOOL,
  MATTER_CLEAR_ATTENTION_TOOL,
  MATTER_GET_CONFIG_TOOL,
]);
const reservedSpawnLabels = new Set([
  MATTER_ID_LABEL, MATTER_ROLE_LABEL, MATTER_ROOT_AGENT_ID_LABEL, MATTER_PARENT_LEAD_ID_LABEL,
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
  isNativeSubagent?: boolean;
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
  "如你作为事项主会话（L1）推进阶段性进展、完成里程碑，或遇到需要用户决策/审批/确认的阻塞，可调用 `matter_update` 上报简洁的业务态进展（支持可选 `matterId` / `title`，以及 stage / summary / progress / status / needsUser / needsUserReason / recommendation）；问题解决后可调用 `matter_clear_attention`（支持可选 `matterId`）清除待处理提醒。",
  "注意：汇报聚焦业务结论与阻塞决策，不需要上报内部子会话并行数（子代理异常与待审批会自动冒泡）。",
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
  matterId: spawnString.max(120).optional(),
  matterTitle: spawnString.max(160).optional(),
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
  const callerRawRole =
    nonEmptyString(caller.labels?.[MATTER_ROLE_LABEL]) ?? extractRoleFromMetadata(caller.metadata);
  const callerRole = classifyMatterSessionRole(callerRawRole);
  const callerHasParent = Boolean(extractParentId(caller));
  const parentLabel =
    role === "lead"
      ? MATTER_ROOT_AGENT_ID_LABEL
      : callerRole === "lead" || callerHasParent
        ? MATTER_PARENT_LEAD_ID_LABEL
        : MATTER_ROOT_AGENT_ID_LABEL;
  const inheritedMatterId = role === "worker" ? nonEmptyString(caller.labels?.[MATTER_ID_LABEL]) : null;
  const matterId = nonEmptyString(input.matterId) ?? inheritedMatterId;
  const matterTitle = nonEmptyString(input.matterTitle);
  const options = { ...(provider === caller.provider ? caller.options : {}), ...custom?.features };
  return {
    role, matterId, provider, model, ...mode,
    thinkingOptionId: input.thinkingOptionId ?? custom?.thinkingOptionId ?? nonEmptyString(caller.thinkingOptionId),
    labels: {
      ...Object.fromEntries(extraLabels),
      [MATTER_ROLE_LABEL]: role,
      [parentLabel]: caller.id,
      ...(matterId ? { [MATTER_ID_LABEL]: matterId } : {}),
      ...(matterTitle ? { [MATTER_TITLE_LABEL]: matterTitle } : {}),
    },
    options: Object.keys(options).length ? options : undefined,
  };
}

function spawnError(code: string, text: string, details: Record<string, unknown> = {}): AgentToolResult {
  return { isError: true, text, structuredContent: { code, error: text, ...details } };
}

interface ActiveChildSlot {
  readonly agentId: string;
  readonly title: string;
  readonly status: string;
  readonly pendingPermissions: number;
}

function matchesConcurrencyBucket(agent: PaseoAgent, targetRole: "lead" | "worker"): boolean {
  const rawRole =
    nonEmptyString(agent.labels?.[MATTER_ROLE_LABEL]) ?? extractRoleFromMetadata(agent.metadata);
  const role = classifyMatterSessionRole(rawRole);
  if (targetRole === "worker") {
    return role !== "lead";
  }
  return role === "lead";
}

async function countActiveChildren(
  paseo: PaseoApi,
  callerId: string,
  targetRole: "lead" | "worker",
  limit: number,
  reserved?: Map<string, number>,
  hostCache?: MatterToolsHostCache,
): Promise<{ readonly count: number; readonly children: ActiveChildSlot[] }> {
  // One lead can dispatch into several workspaces. Count each direct child once across the host.
  const active = new Map<string, ActiveChildSlot>();
  for (const id of reserved?.keys() ?? []) {
    active.set(id, { agentId: id, title: id.slice(0, 8), status: "initializing", pendingPermissions: 0 });
  }
  const toSlot = (agent: PaseoAgent): ActiveChildSlot => ({
    agentId: agent.id,
    title: nonEmptyString(agent.title) ?? agent.id.slice(0, 8),
    status: agent.status,
    pendingPermissions: agent.pendingPermissions?.length ?? (agent.attentionReason === "permission" ? 1 : 0),
  });
  if (hostCache?.isLiveSubscribed()) {
    for (const id of [...active.keys()]) {
      const existing = hostCache.getAgent(id);
      if (existing && (existing.archivedAt || existing.status === "closed")) {
        reserved?.delete(id);
        active.delete(id);
      }
    }
    for (const agent of hostCache.getDirectChildren(callerId)) {
      if (agent.archivedAt || agent.status === "closed") {
        reserved?.delete(agent.id);
        active.delete(agent.id);
        continue;
      }
      if (
        !isCompanionHelperAgent(agent) &&
        matchesConcurrencyBucket(agent, targetRole) &&
        (isAgentRunning(agent) || agent.attentionReason === "permission" || agent.pendingPermissions?.length)
      ) {
        active.set(agent.id, toSlot(agent));
        if (!reserved?.size && active.size >= limit) {
          return { count: active.size, children: [...active.values()] };
        }
      }
    }
    return { count: active.size, children: [...active.values()] };
  }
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
          matchesConcurrencyBucket(agent, targetRole) &&
          (isAgentRunning(agent) || agent.attentionReason === "permission" || agent.pendingPermissions?.length)) {
        active.set(agent.id, toSlot(agent));
        // Keep the reservation through transient idle/missing list snapshots.
        if (!reserved?.size && active.size >= limit) {
          return { count: active.size, children: [...active.values()] };
        }
      }
    }
    if (!pageInfo.hasMore) break;
    if (!pageInfo.nextCursor || cursors.has(pageInfo.nextCursor)) throw new Error("Incomplete agent list");
    cursor = pageInfo.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return { count: active.size, children: [...active.values()] };
}

function createMatterSpawnTool(deps: MatterToolsDeps): AgentToolDefinition {
  // Only serialize the capped caller's count + create. Never wait for a worker to finish.
  const creating = new Map<string, Promise<AgentToolResult>>();
  const recent = new Map<string, Map<string, number>>();
  const reservationMs = 30_000;
  return defineAgentTool({
    name: MATTER_SPAWN_TOOL,
    title: "派发可见事项子会话",
    description: "在已有工作区派发可见子会话，自动打标。必填 title 和 prompt。单项目明确任务的并发直派可显式传 role=\"worker\"（同批传相同 matterId/matterTitle 聚合看板）；多项目或需多轮闭环的复杂主线传 role=\"lead\" 作为常驻事项 LD。省略 role 时：L1 或有父会话的调用方默认派 worker，其他会话默认派 lead。省略的参数按角色配置与调用方实时状态解析，收到 modeWarning 时请核对权限。",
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
      if (typeof deps.store?.ensureLoaded === "function") await deps.store.ensureLoaded();
      const localGuardError = checkLocalCallerGuard(agent, deps, "spawn");
      if (localGuardError) return localGuardError;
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
      deps.hostCache?.upsertAgent(caller, { notify: false });
      const callerHierarchy = resolveCallerHierarchy(caller, deps);
      if (callerHierarchy.role === "worker" || callerHierarchy.isNativeSubagent) {
        return workerSpawnForbiddenError();
      }
      if (callerHierarchy.role === "lead" && input.role === "lead") {
        return spawnError(
          "lead_spawn_lead_forbidden",
          '事项主会话（L1 Lead）严禁派发 L1（role="lead"），请派发 L2 Worker（role="worker"）。',
        );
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
      await deps.store.ensureLoaded();
      const { role, modeId, thinkingOptionId, options, modeSource, modeWarning } = resolved;
      const storeMatterId = role === "worker" ? deps.store.resolveMatterIdForAgent(caller.id) : null;
      const resolvedMatterId = resolved.matterId ?? storeMatterId;
      const matterTitle = nonEmptyString(input.matterTitle);
      const labels = resolvedMatterId
        ? { ...resolved.labels, [MATTER_ID_LABEL]: resolvedMatterId }
        : resolved.labels;
      const finalLabels = matterTitle ? { ...labels, [MATTER_TITLE_LABEL]: matterTitle } : labels;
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
            parent: agent.id, title: input.title, prompt: input.prompt, labels: finalLabels, background: false,
            config: {
              provider: `${provider}/${model}`,
              ...(modeId ? { modeId } : {}),
              ...(thinkingOptionId ? { thinkingOptionId } : {}),
              ...(options ? { options } : {}),
            },
          });
          const linkedMatterId = resolvedMatterId ?? (role === "lead" || matterTitle ? child.id : null);
          if (linkedMatterId && deps.store.isLoaded()) {
            deps.store.linkAgentToMatter(child.id, linkedMatterId, workspaceId, {
              leadAgentId: role === "lead" ? child.id : null,
              ...(matterTitle ? { title: matterTitle } : {}),
            });
          }
          if (limit > 0) {
            const reserved = recent.get(bucketKey) ?? new Map<string, number>();
            reserved.set(child.id, Date.now() + reservationMs);
            recent.set(bucketKey, reserved);
          }
          return {
            text: `已派发 ${role}（agentId=${child.id}，workspaceId=${workspaceId}，${provider}/${model}，modeId=${modeId ?? "未指定"}，${modeSource}，thinkingOptionId=${thinkingOptionId ?? "未指定"}）。如需子会话完成后自动唤醒当前会话，请顺手调用 \`subscribe_agent({ agentId: "${child.id}" })\`。${modeWarning ?? ""}`,
            structuredContent: {
              agentId: child.id, workspaceId, role, provider, model, modeId, thinkingOptionId, modeSource,
              ...(resolvedMatterId ? { matterId: resolvedMatterId } : {}),
              ...(modeWarning ? { modeWarning } : {}),
            },
          };
        } catch (error) {
          return spawnError("create_failed", `派发失败，请核对创建结果后再试。 ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      const limit =
        role === "worker"
          ? settings.maxL2Concurrency
          : role === "lead"
            ? settings.maxL1Concurrency
            : 0;
      const bucketKey = `${agent.id}:${role}`;
      if (!limit) return create();
      const previous = creating.get(bucketKey);
      const checked = async () => {
        await previous;
        try {
          const now = Date.now();
          for (const [callerId, reserved] of recent) {
            for (const [id, expires] of reserved) if (expires <= now) reserved.delete(id);
            if (!reserved.size) recent.delete(callerId);
          }
          const active = await countActiveChildren(
            paseo,
            agent.id,
            role,
            limit,
            recent.get(bucketKey),
            deps.hostCache,
          );
          if (active.count >= limit) {
            const slotSummary = active.children
              .map((child) => `${child.title}(${child.agentId.slice(0, 8)}:${child.pendingPermissions > 0 ? "pending_approval" : child.status})`)
              .join("、");
            return spawnError(
              "concurrency_limit",
              `直属子会话已达并发上限 ${limit}，当前占位：${slotSummary}。请等待空位后再派发。`,
              { limit, activeCount: active.count, activeChildren: active.children },
            );
          }
        } catch {
          return spawnError("concurrency_check_failed", "无法核实直属子会话的并发数，已拒绝派发。");
        }
        return create();
      };
      const current = checked();
      creating.set(bucketKey, current);
      try {
        return await current;
      } finally {
        if (creating.get(bucketKey) === current) creating.delete(bucketKey);
      }
    },
  });
}

function dispatchToolsGuidance(agentId: string, defaultRole: "lead" | "worker"): string {
  const roleHint =
    defaultRole === "lead"
      ? `传 title、prompt，并按层数传 role="worker"（单项目直派执行，走 L2 配置与并发上限）或 role="lead"（多项目/复杂主线常驻 LD，走 L1 配置）`
      : `传 title、prompt 和 role="worker"`;
  const fallbackLabelsHint =
    defaultRole === "lead"
      ? `按角色设 \`labels\`：\`"matter.role": "lead" | "worker"\`（\`lead\` 配 \`"${MATTER_ROOT_AGENT_ID_LABEL}": "${agentId}"\`，\`worker\` 配 \`"${MATTER_PARENT_LEAD_ID_LABEL}": "${agentId}"\` / \`"${MATTER_ROOT_AGENT_ID_LABEL}": "${agentId}"\`）`
      : `设 \`labels: { "matter.role": "worker", "${MATTER_PARENT_LEAD_ID_LABEL}": "${agentId}" }\``;
  return [
    `优先调用 \`matter_spawn_agent\`，${roleHint}（跨仓库优先传目标 \`workspaceId\`；同事项多代理传相同 \`matterId\` 与 \`matterTitle\` 实现看板聚合，L1 派发的 worker 自动继承 \`matter.id\`）。工具自动打标并按显式参数 > 看板配置 > 调用方快照取值，可用 \`matter_get_config\` 核对并发上限；如需完工自动唤醒可顺手 \`subscribe_agent({ agentId })\`。`,
    `仅在该工具不可用时回退 \`create_agent\`（严禁绕过拒绝或并发上限）：先调 \`get_agent_status({ agentId: "${agentId}" })\` 取实时 currentModeId 再传 \`settings.modeId\`（跨 provider 先 \`inspect_provider\` 确认安全同档，禁用默认 "auto" 或隐式提权）；同步传入 provider/model、workspaceId、initialPrompt，保持 \`detached: false\`、\`subscribe: true\`，${fallbackLabelsHint}，禁止隐藏代理。`,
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
  const normalized = normalizeOrchestrationSettings(settings);
  const lines = [
    `${MATTER_ORCHESTRATION_PROMPT_MARKER}当前工作区已开启「智能分流 + 任务看板」动态 1/2/3 层子代理调度，请严格遵守**总管控制态 vs 直接执行态**角色一致性锁与降噪汇报规范：`,
    "- **总管控制态（当前已有至少 1 个活跃子代理在运行时）**：当主会话已有活跃子代理在跑，若用户在主会话追加提出其他执行类任务、代码修改或排查工作，主会话**不要自己下场直接动手执行任务**，而是继续按需动态调用 `matter_spawn_agent` 起新的可见子代理去执行（新子代理会实时并入当前子代理树）；主会话在此期间**始终保持总管控制态**，只负责拆解、派发、决策协调与最终验收汇总，直到当前这一批活跃子代理全部结束。",
    "- **直接执行态（当前没有多任务/活跃子代理在跑时，动态 1/2/3 层分流）**：① **1 层（小事直做）**——单轮问答、查 1~2 个文件或小范围单文件修改，直接在当前主会话快速完成，不过度拆代理；② **2 层（单项目明确任务直派 `role=\"worker\"`）**——已在目标项目内、拆出 2 个及以上边界清晰且干完即交差的并发子任务时，直接派发 `role=\"worker\"`（同批传相同 `matterId` 与 `matterTitle` 实现看板聚合），不套空壳 LD；③ **3 层（多项目总控 / 多轮闭环复杂事项派常驻 `role=\"lead\"`）**——多项目/跨仓库并行、单项目内多条独立大需求并行，或需「开发 ⇄ 只读 CR ⇄ 修复 → 验证」多轮闭环时，按项目/事项主线只派 **1 个常驻 L1 事项 LD** 作为自治降噪防火墙（后续追问优先复用唤醒，不重复开新卡）。",
    "- **对人降噪汇报规范**：主会话是唯一对人窗口，只向用户上抛三类信息：① 阶段性/终态战果汇总；② 方向调整、权限审批、生产发布等高影响拍板；③ 需外部感知的风险周知。每条汇报尽量控制在 **500 字以内**，结论先行、大白话；**严禁转发子代理过程流水账**（除非用户主动追问细节）。",
    "- **轻量纯问答例外**：轻量纯问答、状态说明或澄清确认仍可直接回复，不强行起代理。",
    dispatchToolsGuidance(ctx.agentId, "lead"),
  ];
  if (normalized.maxL1Concurrency > 0) {
    lines.push(`严格遵守 \`maxL1Concurrency\`：同一时间最多并发运行 ${normalized.maxL1Concurrency} 个常驻 L1 事项 LD，超出部分请等待空位后再派发，不得突破并发上限。`);
  }
  if (normalized.maxL2Concurrency > 0) {
    lines.push(`严格遵守 \`maxL2Concurrency\`：每个 L1 最多同时运行 ${normalized.maxL2Concurrency} 个 L2，超出部分请分批调度，不得突破并发上限。`);
  }
  return lines.join("\n");
}

export function buildLeadParallelGuidance(
  ctx: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string {
  const { maxL2Concurrency } = normalizeOrchestrationSettings(settings);
  return [
    `${MATTER_LEAD_PROMPT_MARKER}你当前是事项主会话（L1，\`matter.role=lead\`），作为该事项/项目主线的**自治降噪防火墙**，负责并行编排、闭环收口、决策协调与最终验收。`,
    "- **总管控制态（已有活跃子代理在运行时）**：当已有至少 1 个活跃 L2 子代理在跑，收到追加的执行类任务、修改或排查时，**不要自己下场直接动手执行任务**，应继续按需动态调用 `matter_spawn_agent`（`role=\"worker\"`）派发新的可见子代理实时并入当前子代理树；始终保持总管控制态，只负责拆解、派发、决策协调与最终验收汇总，直到当前这一批活跃子代理全部结束（轻量纯问答或澄清确认仍可直接回复）。",
    "- **直接执行态（当前无活跃子代理时）**：存在 2 个及以上独立可并行子工作流时，默认并发拆出可见 L2 执行子会话；仅在单步原子操作或强串行写同一文件时直接动手，不过度拆代理。",
    "- **自治闭环与降噪防火墙**：内部自主消化完整闭环（研发类默认「开发 ⇄ 只读 CR（0 P0 即通过，最多 3 轮防死循环）⇄ 修复 → 测试/验证」），所有重试、排障与低风险可回退技术决策当场拍板；**严禁把中间态（一审完、二审完、修完某条 comment 等）上抛给 L0/总管**，仅在拿到阶段/终态战果或卡在方向分歧、权限审批、生产发布、外部风险等高影响节点时汇报一次（尽量 **500 字以内**、结论先行）并同步事项看板。",
    maxL2Concurrency > 0
      ? `严格遵守 \`maxL2Concurrency\`：同一时间最多并发运行 ${maxL2Concurrency} 个 L2，等待已有 L2 完成后再补发下一批，不得突破并发上限。`
      : "当前不设 `maxL2Concurrency` 并发上限。",
    dispatchToolsGuidance(ctx.agentId, "worker"),
    "跟踪子会话，验收汇总并同步事项看板状态。",
  ].join("\n");
}

export function buildWorkerDeliveryGuidance(): string {
  return [
    `${MATTER_WORKER_PROMPT_MARKER}你当前是事项执行子会话（L2，\`matter.role=worker\`）：`,
    "- 专注单一明确子任务，高效端到端交付并做好自测验证；**只向所属父会话（L1 或主会话）汇报精确结果**。",
    "- **边界红线**：**严禁直接唤醒总管（L0）或越级打扰用户**；**严禁操作任务看板**（不得调用 `matter_update` / `matter_clear_attention` / `matter_get_config`）；**严禁调用 `matter_spawn_agent` 或擅自执行生产发布、高风险不可逆写操作**；若承担只读 CR 角色，只提审查意见不改代码。",
    "- **严禁继续分裂 L3 子会话**：不要继续分裂 L3 子会话（防套娃，服务端已硬禁用派发工具）。",
  ].join("\n");
}

export function buildRoleSystemPrompts(
  ctx: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string[] {
  if (ctx.role === "worker") {
    return [buildWorkerDeliveryGuidance()];
  }
  if (ctx.isNativeSubagent) {
    return [];
  }
  const prompts: string[] = [MATTER_SYSTEM_GUIDANCE];
  if (ctx.role === "lead") {
    const leadGuidance = buildOrchestrationGuidance("lead", ctx, settings);
    if (leadGuidance) prompts.push(leadGuidance);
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

interface CallerHierarchyResolution {
  readonly role: MatterSessionRole | null;
  readonly rawRole: string | null;
  readonly isNativeSubagent: boolean;
  readonly parentId: string | null;
}

type CallerAgentLike = {
  readonly id: string;
  readonly parentAgentId?: string | null;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
};

function extractParentIdFromLabels(labels: Readonly<Record<string, string>> | undefined): string | null {
  if (!labels) return null;
  return (
    nonEmptyString(labels["paseo.parent-agent-id"]) ??
    nonEmptyString(labels[MATTER_PARENT_LEAD_ID_LABEL]) ??
    nonEmptyString(labels[MATTER_ROOT_AGENT_ID_LABEL])
  );
}

function resolveCallerHierarchy(
  agent: CallerAgentLike,
  deps?: Pick<MatterToolsDeps, "store" | "hostCache">,
): CallerHierarchyResolution {
  const fromAgent =
    nonEmptyString(agent.labels?.[MATTER_ROLE_LABEL]) ??
    extractRoleFromMetadata(agent.metadata ?? undefined);
  const cachedAgent = deps?.hostCache?.getAgent(agent.id);
  const fromCache = cachedAgent
    ? nonEmptyString(cachedAgent.labels?.[MATTER_ROLE_LABEL]) ??
      extractRoleFromMetadata(cachedAgent.metadata)
    : null;
  const sessionMeta =
    typeof deps?.store?.getAgentSessionMeta === "function"
      ? deps.store.getAgentSessionMeta(agent.id)
      : undefined;
  const fromMeta =
    nonEmptyString(sessionMeta?.role) ?? nonEmptyString(sessionMeta?.labels?.[MATTER_ROLE_LABEL]);
  const explicitRawRole = fromAgent ?? fromCache ?? fromMeta;

  const directParent =
    nonEmptyString(agent.parentAgentId) ??
    extractParentIdFromLabels(agent.labels) ??
    (cachedAgent ? extractParentId(cachedAgent) : null) ??
    extractParentIdFromLabels(sessionMeta?.labels);

  if (explicitRawRole) {
    return {
      role: classifyMatterSessionRole(explicitRawRole),
      rawRole: explicitRawRole,
      isNativeSubagent: false,
      parentId: directParent,
    };
  }

  if (directParent) {
    const hasParentLeadLabel = Boolean(
      nonEmptyString(agent.labels?.[MATTER_PARENT_LEAD_ID_LABEL]) ??
        nonEmptyString(cachedAgent?.labels?.[MATTER_PARENT_LEAD_ID_LABEL]) ??
        nonEmptyString(sessionMeta?.labels?.[MATTER_PARENT_LEAD_ID_LABEL]),
    );
    const parentAgent = deps?.hostCache?.getAgent(directParent);
    const parentMeta =
      typeof deps?.store?.getAgentSessionMeta === "function"
        ? deps.store.getAgentSessionMeta(directParent)
        : undefined;
    const parentRawRole =
      (parentAgent
        ? nonEmptyString(parentAgent.labels?.[MATTER_ROLE_LABEL]) ??
          extractRoleFromMetadata(parentAgent.metadata)
        : null) ??
      nonEmptyString(parentMeta?.role) ??
      nonEmptyString(parentMeta?.labels?.[MATTER_ROLE_LABEL]);
    const parentRole = classifyMatterSessionRole(parentRawRole);
    const grandParentId =
      (parentAgent ? extractParentId(parentAgent) : null) ??
      extractParentIdFromLabels(parentMeta?.labels);
    if (
      hasParentLeadLabel ||
      parentRole === "lead" ||
      parentRole === "worker" ||
      Boolean(grandParentId)
    ) {
      return {
        role: "worker",
        rawRole: "worker",
        isNativeSubagent: true,
        parentId: directParent,
      };
    }
    return {
      role: "normal",
      rawRole: null,
      isNativeSubagent: true,
      parentId: directParent,
    };
  }

  return {
    role: null,
    rawRole: null,
    isNativeSubagent: false,
    parentId: null,
  };
}

function resolveLocalCallerRole(agent: CallerAgentLike, deps: MatterToolsDeps): MatterSessionRole | null {
  return resolveCallerHierarchy(agent, deps).role;
}

function checkLocalCallerGuard(
  agent: CallerAgentLike,
  deps: MatterToolsDeps,
  toolKind: "spawn" | "board",
): AgentToolResult | null {
  if (isCompanionHelperAgent(agent)) {
    return spawnError("caller_unavailable", "调用方为辅助会话，已拒绝操作事项看板。");
  }
  const cached = deps.hostCache?.getAgent(agent.id);
  if (cached && isCompanionHelperAgent(cached)) {
    return spawnError("caller_unavailable", "调用方为辅助会话，已拒绝操作事项看板。");
  }
  const hierarchy = resolveCallerHierarchy(agent, deps);
  if (hierarchy.role === "worker" || hierarchy.isNativeSubagent) {
    return toolKind === "spawn" ? workerSpawnForbiddenError() : workerBoardForbiddenError();
  }
  return null;
}

async function checkLiveCallerGuard(
  callerId: string,
  target: PaseoAgent | null,
  paseo: PaseoApi | undefined,
  deps: MatterToolsDeps,
  toolKind: "spawn" | "board",
): Promise<AgentToolResult | null> {
  const inspectLive = (liveAgent: PaseoAgent): AgentToolResult | null => {
    if (isCompanionHelperAgent(liveAgent)) {
      return spawnError("caller_unavailable", "调用方为辅助会话，已拒绝操作事项看板。");
    }
    const hierarchy = resolveCallerHierarchy(liveAgent, deps);
    if (hierarchy.role === "worker" || hierarchy.isNativeSubagent) {
      return toolKind === "spawn" ? workerSpawnForbiddenError() : workerBoardForbiddenError();
    }
    return null;
  };
  if (target && target.id === callerId) {
    return inspectLive(target);
  }
  if (!paseo || typeof paseo.agents?.ref !== "function") {
    return null;
  }
  const refreshed = await paseo.agents.ref(callerId).refresh().catch(() => null);
  const liveAgent = refreshed?.agent;
  if (liveAgent && liveAgent.id === callerId) {
    deps.hostCache?.upsertAgent(liveAgent, { notify: false });
    return inspectLive(liveAgent);
  }
  return null;
}

function hasLiveAttentionIssue(agent: PaseoAgent): boolean {
  return (
    agent.status === "error" ||
    agent.attentionReason === "error" ||
    agent.attentionReason === "permission" ||
    Boolean(agent.pendingPermissions?.length)
  );
}

function workerBoardForbiddenError(): AgentToolResult {
  return spawnError(
    "worker_forbidden",
    "执行子会话（L2 Worker）严禁操作任务看板，请直接向所属 L1（或主会话）汇报执行结果。",
  );
}

function workerSpawnForbiddenError(): AgentToolResult {
  return spawnError(
    "worker_forbidden",
    "执行子会话（L2 Worker）严禁继续派发子会话，请独立完成当前任务并向所属 L1（或主会话）汇报。",
  );
}

async function resolveMatterTargetForTool(
  paseo: PaseoApi,
  caller: { readonly id: string; readonly workspaceId: string | null },
  explicitAgentId: string | undefined,
  explicitMatterId: string | null,
  existingByMatter: ReturnType<MatterBoardStore["getMatterById"]>,
  deps: MatterToolsDeps,
): Promise<PaseoAgent> {
  const directId = explicitAgentId?.trim();
  if (directId || !existingByMatter) {
    return requireRelatedMatterTarget(
      paseo,
      caller,
      directId ?? caller.id,
      { store: deps.store, explicitMatterId, hostCache: deps.hostCache },
    );
  }

  const recordMatterId = existingByMatter.matterId ?? explicitMatterId;
  const hasLiveCache = Boolean(deps.hostCache?.isLiveSubscribed());
  const isMissingFakeMatterId = (id: string): boolean =>
    Boolean(recordMatterId && id === recordMatterId && hasLiveCache && !deps.hostCache?.getAgent(id));

  const candidates: string[] = [];
  const pushUnique = (id: string | null | undefined) => {
    const trimmed = id?.trim();
    if (trimmed && !candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  };

  if (existingByMatter.leadAgentId && !isMissingFakeMatterId(existingByMatter.leadAgentId)) {
    pushUnique(existingByMatter.leadAgentId);
  }
  if (existingByMatter.agentId && !isMissingFakeMatterId(existingByMatter.agentId)) {
    pushUnique(existingByMatter.agentId);
  }

  const realExecutors = (existingByMatter.executorIds ?? []).filter(
    (id) => Boolean(id) && id !== recordMatterId,
  );
  if (hasLiveCache) {
    const liveFirst = [...realExecutors].sort((left, right) => {
      const leftAgent = deps.hostCache?.getAgent(left);
      const rightAgent = deps.hostCache?.getAgent(right);
      const leftAlive = leftAgent && !leftAgent.archivedAt && leftAgent.status !== "closed" ? 0 : 1;
      const rightAlive = rightAgent && !rightAgent.archivedAt && rightAgent.status !== "closed" ? 0 : 1;
      return leftAlive - rightAlive;
    });
    for (const execId of liveFirst) pushUnique(execId);
  } else {
    for (const execId of realExecutors) pushUnique(execId);
  }

  if (candidates.length === 0) {
    pushUnique(caller.id);
  }

  let archivedFallback: PaseoAgent | null = null;
  let lastError: unknown = null;
  for (const candidateId of candidates) {
    try {
      const target = await requireRelatedMatterTarget(
        paseo,
        caller,
        candidateId,
        { store: deps.store, explicitMatterId, hostCache: deps.hostCache },
      );
      if (!target.archivedAt && target.status !== "closed") {
        return target;
      }
      if (!archivedFallback) {
        archivedFallback = target;
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (archivedFallback) {
    return archivedFallback;
  }
  throw lastError;
}

export function createMatterAgentTools(deps: MatterToolsDeps): AgentToolDefinition[] {
  const matterUpdateTool = defineAgentTool({
    name: MATTER_UPDATE_TOOL,
    title: "更新事项看板进展",
    description:
      "主动向 Paseo 右侧事项看板上报某个事项（默认为当前会话，L0/主会话也可传 agentId 指定目标 L1 事项会话）的业务态进展、阶段、百分比或待用户决策提醒。",
    input: z.object({
      agentId: z
        .string()
        .min(1)
        .optional()
        .describe("目标事项主会话 ID；不填则默认更新当前调用工具的会话。"),
      matterId: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe("目标独立事项 ID（可选，优先于 agentId 定位聚合事项）。"),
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
      const localGuardError = checkLocalCallerGuard(context.agent, deps, "board");
      if (localGuardError) return localGuardError;
      const explicitMatterId = input.matterId?.trim() || null;
      const existingByMatter = explicitMatterId ? deps.store.getMatterById(explicitMatterId) : undefined;
      const target = await resolveMatterTargetForTool(
        context.paseo,
        { id: context.agent.id, workspaceId: context.agent.workspaceId },
        input.agentId,
        explicitMatterId,
        existingByMatter,
        deps,
      );
      const targetAgentId = target.id;
      deps.hostCache?.upsertAgent(target, { notify: false });
      const liveGuardError = await checkLiveCallerGuard(
        context.agent.id,
        target,
        context.paseo,
        deps,
        "board",
      );
      if (liveGuardError) return liveGuardError;

      const effectiveNeedsUser =
        input.needsUser !== undefined
          ? input.needsUser
          : input.status === "waiting_user" || input.status === "blocked"
            ? true
            : input.status === "done" || input.status === "working" || input.status === "review"
              ? false
              : undefined;

      const existingRecord = existingByMatter ?? deps.store.getMatter(targetAgentId);
      const isExistingSharedMatter = Boolean(
        existingRecord &&
          (explicitMatterId ||
            (existingRecord.matterId && existingRecord.matterId !== targetAgentId) ||
            (existingRecord.executorIds?.length ?? 0) > 1),
      );
      const preservedWorkspaceId =
        isExistingSharedMatter && existingRecord?.workspaceId
          ? existingRecord.workspaceId
          : target.workspaceId;

      const shouldUpdatePrimaryAgentId =
        !existingByMatter ||
        existingByMatter.agentId === explicitMatterId ||
        (!existingByMatter.leadAgentId && existingByMatter.agentId !== targetAgentId);
      const patch: Parameters<MatterBoardStore["upsertMatter"]>[1] = {
        workspaceId: preservedWorkspaceId,
        reportedAt: new Date().toISOString(),
        ...(explicitMatterId
          ? {
              matterId: explicitMatterId,
              ...(shouldUpdatePrimaryAgentId ? { agentId: targetAgentId } : {}),
            }
          : {}),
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

      const saved = deps.store.upsertMatter(explicitMatterId ?? targetAgentId, patch);
      if (deps.notifyAgentChanged) {
        deps.notifyAgentChanged(targetAgentId, saved.workspaceId);
      } else {
        deps.notifyWorkspaceChanged(saved.workspaceId);
      }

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
    name: MATTER_CLEAR_ATTENTION_TOOL,
    title: "清除事项待处理提醒",
    description:
      "清除指定事项（默认当前会话）在事项看板上的“待你处理”高亮提醒。",
    input: z.object({
      agentId: z
        .string()
        .min(1)
        .optional()
        .describe("目标事项主会话 ID；不填则默认当前会话。"),
      matterId: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe("目标独立事项 ID（可选）。"),
    }),
    async execute(input, context) {
      if (!deps.store.isLoaded()) await deps.store.ensureLoaded();
      const localGuardError = checkLocalCallerGuard(context.agent, deps, "board");
      if (localGuardError) return localGuardError;
      const explicitMatterId = input.matterId?.trim() || null;
      const existingByMatter = explicitMatterId ? deps.store.getMatterById(explicitMatterId) : undefined;
      const attentionKey =
        explicitMatterId ??
        input.agentId?.trim() ??
        existingByMatter?.leadAgentId ??
        existingByMatter?.agentId ??
        context.agent.id;
      const version = deps.store.attentionVersion(attentionKey);
      const target = await resolveMatterTargetForTool(
        context.paseo,
        { id: context.agent.id, workspaceId: context.agent.workspaceId },
        input.agentId,
        explicitMatterId,
        existingByMatter,
        deps,
      );
      const targetAgentId = target.id;
      deps.hostCache?.upsertAgent(target, { notify: false });
      const liveGuardError = await checkLiveCallerGuard(
        context.agent.id,
        target,
        context.paseo,
        deps,
        "board",
      );
      if (liveGuardError) return liveGuardError;
      if (version !== deps.store.attentionVersion(attentionKey)) {
        return spawnError("stale_attention", "等待刷新时事项或提醒已更新，未清除。请核对最新状态后重试。");
      }
      if (hasLiveAttentionIssue(target)) {
        return spawnError("active_attention", "会话仍有实时错误或待审批操作，请先打开原会话处理。");
      }
      const matterRecord = existingByMatter ?? deps.store.getMatter(targetAgentId);
      const effectiveMatterId =
        explicitMatterId ??
        nonEmptyString(target.labels?.[MATTER_ID_LABEL]) ??
        matterRecord?.matterId ??
        null;
      const memberIds = new Set<string>();
      const pushMember = (candidateId: string | null | undefined) => {
        const trimmed = nonEmptyString(candidateId);
        if (!trimmed || trimmed === targetAgentId) return;
        if (effectiveMatterId && trimmed === effectiveMatterId && !deps.hostCache?.getAgent(trimmed)) {
          return;
        }
        memberIds.add(trimmed);
      };
      pushMember(matterRecord?.leadAgentId);
      pushMember(matterRecord?.agentId);
      for (const execId of matterRecord?.executorIds ?? []) {
        pushMember(execId);
      }
      if (effectiveMatterId && typeof deps.hostCache?.getAllAgents === "function") {
        for (const cached of deps.hostCache.getAllAgents()) {
          if (cached.labels?.[MATTER_ID_LABEL] === effectiveMatterId) {
            pushMember(cached.id);
          }
        }
      }
      for (const memberId of memberIds) {
        const refreshedMember =
          (await context.paseo.agents.ref(memberId).refresh().catch(() => null))?.agent ??
          deps.hostCache?.getAgent(memberId);
        if (
          !refreshedMember ||
          refreshedMember.archivedAt ||
          refreshedMember.status === "closed" ||
          isCompanionHelperAgent(refreshedMember)
        ) {
          continue;
        }
        if (refreshedMember.id === memberId) {
          deps.hostCache?.upsertAgent(refreshedMember, { notify: false });
        }
        if (hasLiveAttentionIssue(refreshedMember)) {
          return spawnError(
            "active_attention",
            "该事项仍有活跃成员存在实时错误或待审批操作，请先处理后再清除提醒。",
          );
        }
      }
      const preservedWorkspaceId = matterRecord?.workspaceId ?? target.workspaceId ?? null;
      const saved = deps.store.clearAttention(explicitMatterId ?? targetAgentId, preservedWorkspaceId);
      const affectedWorkspace = saved.workspaceId ?? context.agent.workspaceId;
      if (deps.notifyAgentChanged) {
        deps.notifyAgentChanged(targetAgentId, affectedWorkspace);
      } else {
        deps.notifyWorkspaceChanged(affectedWorkspace);
      }
      return {
        text: `已清除事项（agentId=${targetAgentId}）的待处理高亮提醒。`,
        structuredContent: {
          agentId: targetAgentId,
          ...(explicitMatterId || (saved.matterId && saved.matterId !== targetAgentId)
            ? { matterId: saved.matterId ?? explicitMatterId }
            : {}),
          cleared: true,
        },
      };
    },
  });

  const matterGetConfigTool = defineAgentTool({
    name: MATTER_GET_CONFIG_TOOL,
    title: "读取事项编排配置",
    description:
      "只读查询当前事项看板生效的 L1/L2 编排配置（模型/Provider、modeId、thinkingOptionId、features 及 L1/L2 并发上限），支持运行时热更新读取，无需重启会话。",
    input: z.object({}),
    async execute(_input, context) {
      if (typeof deps.store?.ensureLoaded === "function") {
        await deps.store.ensureLoaded();
      }
      const localGuardError = checkLocalCallerGuard(context.agent, deps, "board");
      if (localGuardError) return localGuardError;
      const liveGuardError = await checkLiveCallerGuard(
        context.agent.id,
        null,
        context.paseo,
        deps,
        "board",
      );
      if (liveGuardError) return liveGuardError;
      const settings = resolveOrchestrationSettings(deps);
      const concurrencyParts: string[] = [];
      if (settings.maxL1Concurrency > 0) {
        concurrencyParts.push(`最多同时运行 ${settings.maxL1Concurrency} 个 L1`);
      }
      if (settings.maxL2Concurrency > 0) {
        concurrencyParts.push(`最多同时运行 ${settings.maxL2Concurrency} 个 L2`);
      }
      const concurrencyLabel = concurrencyParts.length ? concurrencyParts.join("，") : "不限并发";
      const payload = {
        l1: formatRoleConfigPayload(settings.l1),
        l2: formatRoleConfigPayload(settings.l2),
        maxL1Concurrency: settings.maxL1Concurrency,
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
  deps?: Pick<MatterToolsDeps, "store" | "hostCache">;
}): ResolvedSessionContext {
  const { request, cached, createSnapshot, deps } = input;
  const requestLabels = normalizeLabels(request.labels);
  const mergedLabels: Record<string, string> = {
    ...(cached?.labels ?? {}),
    ...requestLabels,
  };
  const requestParentId = nonEmptyString(
    (request as { parentAgentId?: string | null }).parentAgentId,
  );
  const hierarchy = resolveCallerHierarchy(
    {
      id: request.agentId,
      parentAgentId: requestParentId,
      labels: mergedLabels,
      metadata: request.metadata,
    },
    deps,
  );

  const rawRole =
    nonEmptyString(requestLabels[MATTER_ROLE_LABEL]) ??
    extractRoleFromMetadata(request.metadata) ??
    nonEmptyString(cached?.role) ??
    nonEmptyString(cached?.labels[MATTER_ROLE_LABEL]) ??
    hierarchy.rawRole;

  const role = hierarchy.role ?? classifyMatterSessionRole(rawRole);

  return {
    role,
    rawRole,
    isNativeSubagent: hierarchy.isNativeSubagent,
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
  const MAX_MEMORY_SESSION_META = 512;
  const memorySessionMeta = new Map<string, PersistedAgentSessionMeta>();

  const readMemorySessionMeta = (agentId: string): PersistedAgentSessionMeta | undefined => {
    const existing = memorySessionMeta.get(agentId);
    if (!existing) return undefined;
    memorySessionMeta.delete(agentId);
    memorySessionMeta.set(agentId, existing);
    return existing;
  };

  const writeMemorySessionMeta = (agentId: string, meta: PersistedAgentSessionMeta): void => {
    if (memorySessionMeta.has(agentId)) {
      memorySessionMeta.delete(agentId);
    }
    memorySessionMeta.set(agentId, meta);
    while (memorySessionMeta.size > MAX_MEMORY_SESSION_META) {
      const oldestKey = memorySessionMeta.keys().next().value;
      if (oldestKey === undefined) break;
      memorySessionMeta.delete(oldestKey);
    }
  };

  const rememberSessionMeta = (
    agentId: string,
    patch: Partial<Omit<PersistedAgentSessionMeta, "agentId" | "updatedAt">> & {
      labels?: Record<string, string>;
    },
  ): PersistedAgentSessionMeta => {
    if (!deps.store.isLoaded()) {
      const prev = readMemorySessionMeta(agentId);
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
      writeMemorySessionMeta(agentId, next);
      return next;
    }
    const saved = deps.store.upsertAgentSessionMeta(agentId, patch);
    writeMemorySessionMeta(agentId, saved);
    return saved;
  };

  // Capture model/modeId/thinkingOptionId at creation time without blocking or calling back into daemon.
  const removeCreateBefore = server.addHook("agent.create.before", async ({ request }) => {
    try {
      const config = request.config;
      if (
        !config ||
        isCompanionHelperAgent({
          background: Boolean(
            (request as { background?: boolean }).background ??
              (config as { background?: boolean }).background,
          ),
          internal: Boolean(config.internal),
          metadata:
            (config as { metadata?: Record<string, unknown> | null }).metadata ??
            (request as { metadata?: Record<string, unknown> | null }).metadata ??
            null,
        })
      ) return;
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
      const hookLabels = normalizeLabels((agent as { labels?: unknown }).labels);
      const roleFromMetadata =
        nonEmptyString(hookLabels[MATTER_ROLE_LABEL]) ?? extractRoleFromMetadata(agent.metadata);
      rememberSessionMeta(agent.id, {
        workspaceId: agent.workspaceId ?? null,
        provider: nonEmptyString(agent.provider),
        ...(Object.keys(hookLabels).length > 0 ? { labels: hookLabels } : {}),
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

      const orchestrationSettings = resolveOrchestrationSettings(deps);

      const canTools = request.capabilities?.tools === true;
      const disabled = new Set(request.capabilities?.disabledTools ?? []);
      const shouldAppendPrompt = request.capabilities?.appendSystemPrompt === true;

      const cached =
        readMemorySessionMeta(request.agentId) ?? deps.store.getAgentSessionMeta(request.agentId);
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
        deps,
      });

      const isExplicitMatterRole = resolved.role === "lead" || resolved.role === "worker";
      const shouldStripMatterTools = resolved.role === "worker" || Boolean(resolved.isNativeSubagent);

      // Level-2 switch: when orchestration is disabled, still enforce worker tool stripping & red-line guidance,
      // and strip leaked matter_* tools from native subagents; skip normal/L0 injection.
      if (!orchestrationSettings.enableOrchestration && !isExplicitMatterRole) {
        if (resolved.isNativeSubagent && Array.isArray(request.tools)) {
          const existingTools = request.tools.filter((tool) => !toolNames.has(tool.name));
          if (existingTools.length !== request.tools.length) {
            return { ...request, tools: existingTools };
          }
        }
        return;
      }

      // Workers and downgraded native subagents never receive board-mutation or spawn tools.
      // Tagged L1 leads can keep reporting while orchestration is off, but cannot spawn.
      const enabledTools = canTools
        ? tools.filter(
            (tool) =>
              !disabled.has(tool.name) &&
              (!shouldStripMatterTools || !WORKER_BLOCKED_TOOLS.has(tool.name)) &&
              (tool.name !== MATTER_SPAWN_TOOL || orchestrationSettings.enableOrchestration),
          )
        : [];

      if (enabledTools.length === 0 && !shouldAppendPrompt && !shouldStripMatterTools) {
        return;
      }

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

      if (enabledTools.length > 0 || (shouldStripMatterTools && Array.isArray(request.tools))) {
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
    pendingCreates.length = 0;
    memorySessionMeta.clear();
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
