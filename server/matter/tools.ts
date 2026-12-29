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
  isAgentSelfRecoveredFromError,
  isCompanionHelperAgent,
} from "./board-engine.ts";
import { z } from "zod";
import { matterReportStatusSchema, type MatterReportStatus } from "../../shared/matter-contracts.ts";
import {
  MATTER_ID_LABEL,
  MATTER_PARENT_LEAD_ID_LABEL,
  MATTER_ROLE_LABEL,
  MATTER_ROOT_AGENT_ID_LABEL,
  MATTER_TITLE_LABEL,
} from "../../shared/matter-domain.ts";
import {
  DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
  normalizeOrchestrationSettings,
  type MatterOrchestrationSettings,
} from "../../shared/matter-settings.ts";
import type { MatterBoardStore, PersistedAgentSessionMeta } from "./store";
import type { HostAgentDirectoryCache } from "./host-agent-cache.ts";
import { hashNotificationToken, type MatterNotificationDispatcher } from "./notifications.ts";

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
  onMatterStatusChanged?: (
    matterId: string,
    status: MatterReportStatus | null | undefined,
    paseo?: PaseoApi,
  ) => void | Promise<void>;
  getOrchestrationSettings?: () => MatterOrchestrationSettings;
  hostCache?: MatterToolsHostCache;
  notificationDispatcher?: MatterNotificationDispatcher;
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

export const MATTER_SYSTEM_GUIDANCE =
  `${MATTER_COMMON_PROMPT_MARKER}里程碑、交付或阻塞时调 \`matter_update\`（传 \`matterId\` 与状态/摘要，清提醒加 \`clearAttention:true\`）；聚焦业务结论与决策，不报子会话数。`;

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
  const options = provider === caller.provider && caller.options ? { ...caller.options } : {};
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
    title: "派发事项子会话",
    description:
      "派发可见子会话(title/prompt)：role=worker(同matterId/matterTitle聚合)|lead；跨仓传workspaceId；遇modeWarning核权限；派发后必立即调subscribe_agent建立完工唤醒",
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
            text: `已派发 ${role}（agentId=${child.id}，workspaceId=${workspaceId}，${provider}/${model}，modeId=${modeId ?? "未指定"}，${modeSource}，thinkingOptionId=${thinkingOptionId ?? "未指定"}）。下一步必须立即调用 \`subscribe_agent({ agentId: "${child.id}" })\` 建立完工自动唤醒，否则本批完成后不会自动汇总。${modeWarning ?? ""}`,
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
              `直属 ${role} 子会话已达并发上限（activeCount=${active.count}/${limit}，maxL1Concurrency=${settings.maxL1Concurrency}，maxL2Concurrency=${settings.maxL2Concurrency}），当前占位：${slotSummary}。请等待空位后再派发。`,
              {
                role,
                limit,
                activeCount: active.count,
                maxL1Concurrency: settings.maxL1Concurrency,
                maxL2Concurrency: settings.maxL2Concurrency,
                activeChildren: active.children,
              },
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

const DISPATCH_FALLBACK_GUIDANCE =
  '仅用 `matter_spawn_agent` 派发（禁内置子代理）；仅不可用时按报错回退 create_agent，禁绕过拒绝或并发上限（设 matter.role、detached: false、禁隐式 "auto" 提权）。派发后必立即调 `subscribe_agent({ agentId })` 建立完工唤醒。';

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
  _ctx: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string {
  const normalized = normalizeOrchestrationSettings(settings);
  const lines = [
    `${MATTER_ORCHESTRATION_PROMPT_MARKER}动态 1/2/3 层调度，严守控制态锁与降噪：`,
    "- **控制态（已有活跃子代理）**：追加执行/修改/排查**不自己下场动手**，调 `matter_spawn_agent` 并入活跃树，专注协调验收至批次结束；轻量纯问答可直回。",
    "- **执行态（无活跃子代理）**：①1层小事直做；②2层单项目并行子任务或单项目中小改动（含单轮 CR）优先直派 `role=\"worker\"`（同 `matterId`/`matterTitle` 聚合，不套空壳 L1）；③3层仅多项目/跨仓、多阶段大需求或需多轮自治降噪闭环的主线才派常驻 `role=\"lead\"` 复用并作降噪防火墙。",
    "- **降噪与看板**：仅报阶段/终态、方向/审批/发布拍板或外部风险，≤500字结论先行，禁转过程流水账；2层直派收口或跨卡更新传 `matterId` 调 `matter_update`（清提醒加 `clearAttention:true`）。",
    DISPATCH_FALLBACK_GUIDANCE,
  ];
  if (normalized.maxL1Concurrency > 0) {
    lines.push(`并发上限：\`maxL1Concurrency=${normalized.maxL1Concurrency}\`，超限等空位。`);
  }
  if (normalized.maxL2Concurrency > 0) {
    lines.push(`并发上限：\`maxL2Concurrency=${normalized.maxL2Concurrency}\`，超限分批。`);
  }
  return lines.join("\n");
}

export function buildLeadParallelGuidance(
  _ctx: ResolvedSessionContext,
  settings: MatterOrchestrationSettings = DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
): string {
  const { maxL2Concurrency } = normalizeOrchestrationSettings(settings);
  const lines = [
    `${MATTER_LEAD_PROMPT_MARKER}你是 L1 主会话（\`matter.role=lead\`），作自治降噪防火墙：`,
    "- **控制态（已有活跃 L2）**：追加执行/修改/排查**不自己下场动手**，调 `matter_spawn_agent`（`role=\"worker\"`）并入活跃树至批次结束；轻量纯问答可直回。",
    "- **执行态（无活跃 L2）**：≥2 独立子任务并发拆 L2；单步或写同文件直做。",
    "- **自治闭环与降噪**：内部消化「开发 ⇄ 只读 CR（0 P0 通过，≤3 轮）⇄ 修复 → 验证」，禁上抛中间态/过程流水账；仅阶段/终态或方向/审批/发布/外部风险时 ≤500 字结论先行汇报并同步看板。",
    DISPATCH_FALLBACK_GUIDANCE,
  ];
  if (maxL2Concurrency > 0) {
    lines.push(`并发上限：\`maxL2Concurrency=${maxL2Concurrency}\`，超限等空位。`);
  }
  return lines.join("\n");
}

export function buildWorkerDeliveryGuidance(): string {
  return [
    `${MATTER_WORKER_PROMPT_MARKER}你是 L2 执行子会话（\`matter.role=worker\`）：专注单一子任务端到端交付并自测，**只向父会话汇报精确结果**。`,
    "- **边界红线**：禁唤醒 L0 或越级打扰用户；禁操作任务看板；禁继续分裂 L3 子会话；禁擅自生产发布或不可逆高风险写操作；只读 CR 只提意见不改代码。",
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
  const prompts: string[] = [];
  if (ctx.role === "lead") {
    prompts.push(MATTER_SYSTEM_GUIDANCE);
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

function hasLivePermissionIssue(agent: PaseoAgent): boolean {
  return (
    agent.attentionReason === "permission" ||
    Boolean(agent.pendingPermissions?.length)
  );
}

function hasLiveErrorIssue(
  agent: PaseoAgent,
  runtime?: ReturnType<MatterBoardStore["getRuntime"]>,
): boolean {
  if (agent.status === "error") return true;
  if (isAgentSelfRecoveredFromError(agent, runtime)) return false;
  return agent.attentionReason === "error";
}

function isUnreplaceablePrimaryMember(
  agent: PaseoAgent,
  activeMembers: readonly PaseoAgent[],
  existingRecord: ReturnType<MatterBoardStore["getMatter"]>,
): boolean {
  const roleLabel = nonEmptyString(agent.labels?.[MATTER_ROLE_LABEL])?.toLowerCase();
  if (roleLabel === "lead") return true;
  if (existingRecord?.leadAgentId === agent.id) return true;
  if (activeMembers.some((other) => other.id !== agent.id && extractParentId(other) === agent.id)) {
    return true;
  }
  if (roleLabel === "worker") return false;
  return existingRecord?.agentId === agent.id || activeMembers.length <= 1;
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
  explicitAgentId: string | null | undefined,
  explicitMatterId: string | null,
  existingByMatter: ReturnType<MatterBoardStore["getMatterById"]>,
  deps: MatterToolsDeps,
): Promise<PaseoAgent> {
  const directId = nonEmptyString(explicitAgentId);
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
  const isPlaceholderRecord = Boolean(
    recordMatterId &&
      existingByMatter.agentId === recordMatterId &&
      !existingByMatter.leadAgentId &&
      (existingByMatter.executorIds?.length ?? 0) === 0,
  );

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

  if (candidates.length === 0 || isPlaceholderRecord) {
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
    title: "更新事项看板",
    description: "更新事项进展/状态/提醒或清提醒（默认当前会话）。",
    input: z.object({
      agentId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("目标主会话ID，默认当前"),
      matterId: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .optional()
        .describe("聚合事项ID，优先于agentId"),
      title: z.string().min(1).max(160).optional().describe("事项名称，覆盖会话标题"),
      stage: z.string().max(80).optional().describe("阶段短标签；空串清除"),
      summary: z.string().max(500).optional().describe("一句话业务摘要"),
      progress: z
        .number()
        .min(0)
        .max(100)
        .nullable()
        .optional()
        .describe("0-100进度；null清除"),
      status: matterReportStatusSchema
        .optional()
        .describe("working|waiting_user|review|done|blocked"),
      needsUser: z
        .boolean()
        .optional()
        .describe("需用户介入（待用户/阻塞自动true）"),
      needsUserReason: z
        .string()
        .max(400)
        .nullable()
        .optional()
        .describe("需介入原因；null清除"),
      recommendation: z
        .string()
        .max(400)
        .nullable()
        .optional()
        .describe("建议动作；null清除"),
      clearAttention: z.boolean().optional().describe("true清除待处理提醒"),
    }),
    async execute(input, context) {
      if (typeof deps.store.isLoaded !== "function" || !deps.store.isLoaded()) {
        await deps.store.ensureLoaded();
      }
      const localGuardError = checkLocalCallerGuard(context.agent, deps, "board");
      if (localGuardError) return localGuardError;
      const wantsClearAttention = input.clearAttention === true;
      const hasNonEmptyNeedsUserReason = Boolean(nonEmptyString(input.needsUserReason));
      if (
        wantsClearAttention &&
        (input.needsUser === true ||
          input.status === "waiting_user" ||
          input.status === "blocked" ||
          hasNonEmptyNeedsUserReason)
      ) {
        return spawnError(
          "invalid_input",
          "clearAttention=true 不可与 needsUser=true、非空 needsUserReason 或 waiting_user/blocked 同时使用。",
        );
      }
      const explicitAgentId = nonEmptyString(input.agentId);
      const explicitMatterId = nonEmptyString(input.matterId);
      const existingByMatter = explicitMatterId ? deps.store.getMatterById(explicitMatterId) : undefined;
      const matterAttentionKey = explicitMatterId ?? explicitAgentId ?? context.agent.id;
      const beforeAttentionVersions = new Map<string, string>();
      let beforeRuntimeSeq = 0;
      if (wantsClearAttention) {
        beforeRuntimeSeq =
          typeof deps.store.currentRuntimeSeq === "function" ? deps.store.currentRuntimeSeq() : 0;
        const recordAttentionKey = (candidateId: string | null | undefined) => {
          const trimmed = nonEmptyString(candidateId);
          if (!trimmed || beforeAttentionVersions.has(trimmed)) return;
          beforeAttentionVersions.set(trimmed, deps.store.attentionVersion(trimmed));
        };
        const recordMatterMembers = (record: ReturnType<MatterBoardStore["getMatter"]>) => {
          if (!record) return;
          recordAttentionKey(record.matterId);
          recordAttentionKey(record.leadAgentId);
          recordAttentionKey(record.agentId);
          for (const execId of record.executorIds ?? []) {
            recordAttentionKey(execId);
          }
        };
        recordAttentionKey(matterAttentionKey);
        recordAttentionKey(explicitAgentId);
        if (!existingByMatter && !explicitAgentId) {
          recordAttentionKey(context.agent.id);
        }
        recordMatterMembers(existingByMatter);
        const fallbackAgentKey = explicitAgentId ?? context.agent.id;
        const fallbackRecord =
          !explicitMatterId || !existingByMatter || explicitAgentId
            ? deps.store.getMatter(fallbackAgentKey)
            : undefined;
        recordMatterMembers(fallbackRecord);
        const inferredMatterId =
          explicitMatterId ??
          nonEmptyString(fallbackRecord?.matterId) ??
          nonEmptyString(deps.hostCache?.getAgent(fallbackAgentKey)?.labels?.[MATTER_ID_LABEL]);
        recordAttentionKey(inferredMatterId);
        if (inferredMatterId && typeof deps.hostCache?.getAllAgents === "function") {
          for (const cached of deps.hostCache.getAllAgents()) {
            if (cached.labels?.[MATTER_ID_LABEL] === inferredMatterId) {
              recordAttentionKey(cached.id);
            }
          }
        }
      }
      const hasStaleAttention = (discoveredIds?: Iterable<string>): boolean => {
        for (const [key, prevVersion] of beforeAttentionVersions) {
          if (deps.store.attentionVersion(key) !== prevVersion) {
            return true;
          }
        }
        if (discoveredIds && typeof deps.store.getRuntimeUpdatedSeq === "function") {
          for (const candidateId of discoveredIds) {
            const trimmed = nonEmptyString(candidateId);
            if (!trimmed) continue;
            if (deps.store.getRuntimeUpdatedSeq(trimmed) > beforeRuntimeSeq) {
              return true;
            }
          }
        }
        return false;
      };
      const target = await resolveMatterTargetForTool(
        context.paseo,
        { id: context.agent.id, workspaceId: context.agent.workspaceId },
        explicitAgentId,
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
          : (target.workspaceId ?? existingRecord?.workspaceId ?? null);

      const shouldUpdatePrimaryAgentId =
        !existingByMatter ||
        existingByMatter.agentId === explicitMatterId ||
        (!existingByMatter.leadAgentId && existingByMatter.agentId !== targetAgentId);

      let saved: ReturnType<MatterBoardStore["upsertMatter"]>;
      let hasExtraUpdateFields = false;

      if (wantsClearAttention) {
        if (hasStaleAttention([targetAgentId])) {
          return spawnError("stale_attention", "等待刷新时事项或提醒已更新，未清除。请核对最新状态后重试。");
        }
        if (hasLivePermissionIssue(target)) {
          return spawnError("active_attention", "会话仍有实时错误或待审批操作，请先打开原会话处理。");
        }
        const effectiveMatterId =
          explicitMatterId ??
          nonEmptyString(target.labels?.[MATTER_ID_LABEL]) ??
          existingRecord?.matterId ??
          null;
        const hasLiveCache = Boolean(deps.hostCache?.isLiveSubscribed());
        const memberIds = new Set<string>();
        const pushMember = (candidateId: string | null | undefined) => {
          const trimmed = nonEmptyString(candidateId);
          if (!trimmed || trimmed === targetAgentId) return;
          if (
            effectiveMatterId &&
            trimmed === effectiveMatterId &&
            hasLiveCache &&
            !deps.hostCache?.getAgent(trimmed)
          ) {
            return;
          }
          memberIds.add(trimmed);
        };
        pushMember(existingRecord?.leadAgentId);
        pushMember(existingRecord?.agentId);
        for (const execId of existingRecord?.executorIds ?? []) {
          pushMember(execId);
        }
        if (effectiveMatterId && typeof deps.hostCache?.getAllAgents === "function") {
          for (const cached of deps.hostCache.getAllAgents()) {
            if (cached.labels?.[MATTER_ID_LABEL] === effectiveMatterId) {
              pushMember(cached.id);
            }
          }
        }
        const activeMembers: PaseoAgent[] = [target];
        for (const memberId of memberIds) {
          const refreshedMember =
            (await context.paseo.agents.ref(memberId).refresh().catch(() => null))?.agent ??
            deps.hostCache?.getAgent(memberId);
          if (
            !refreshedMember ||
            refreshedMember.archivedAt ||
            isCompanionHelperAgent(refreshedMember)
          ) {
            continue;
          }
          if (refreshedMember.id === memberId) {
            deps.hostCache?.upsertAgent(refreshedMember, { notify: false });
          }
          if (hasLivePermissionIssue(refreshedMember)) {
            return spawnError(
              "active_attention",
              "该事项仍有活跃成员存在实时错误或待审批操作，请先处理后再清除提醒。",
            );
          }
          activeMembers.push(refreshedMember);
        }
        for (const refreshedMember of activeMembers) {
          const memberRuntime = deps.store.getRuntime(refreshedMember.id);
          if (!hasLiveErrorIssue(refreshedMember, memberRuntime)) continue;
          if (isUnreplaceablePrimaryMember(refreshedMember, activeMembers, existingRecord)) {
            return spawnError(
              "active_attention",
              refreshedMember.id === targetAgentId
                ? "会话仍有实时错误或待审批操作，请先打开原会话处理。"
                : "该事项仍有活跃成员存在实时错误或待审批操作，请先处理后再清除提醒。",
            );
          }
          const memberErrorMs = Date.parse(
            memberRuntime?.lastErrorAt ??
              refreshedMember.attentionTimestamp ??
              refreshedMember.updatedAt ??
              refreshedMember.createdAt ??
              "",
          );
          const memberCreatedMs = Date.parse(refreshedMember.createdAt ?? "") || 0;
          const hasNewerHealthyReplacement =
            Number.isFinite(memberErrorMs) &&
            memberErrorMs > 0 &&
            activeMembers.some((other) => {
              const otherRuntime = deps.store.getRuntime(other.id);
              const otherFailedTurn =
                !isAgentSelfRecoveredFromError(other, otherRuntime) &&
                otherRuntime?.lastTurnOutcome === "failed";
              if (
                other.id === refreshedMember.id ||
                hasLiveErrorIssue(other, otherRuntime) ||
                otherFailedTurn
              ) {
                return false;
              }
              if (
                other.status === "closed" &&
                otherRuntime?.lastTurnOutcome !== "completed"
              ) {
                return false;
              }
              if (
                memberRuntime?.batchId &&
                otherRuntime?.batchId &&
                otherRuntime.batchId === memberRuntime.batchId
              ) {
                const sharedBatch = deps.store.getExecutionBatch?.(memberRuntime.batchId);
                if (!sharedBatch || sharedBatch.waveIndex <= 1) {
                  return false;
                }
                const matterResults =
                  effectiveMatterId && typeof deps.store.getResultsForMatter === "function"
                    ? deps.store.getResultsForMatter(
                        effectiveMatterId,
                        new Set([refreshedMember.id, other.id]),
                      )
                    : [];
                const latestWaveKey = (agentId: string): string | null => {
                  let latestKey: string | null = null;
                  let latestMs = -Infinity;
                  for (const result of matterResults) {
                    if (result.agentId !== agentId || !result.batchId) continue;
                    const ts = Date.parse(result.finishedAt);
                    const score = Number.isFinite(ts) ? ts : -Infinity;
                    if (latestKey === null || score >= latestMs) {
                      latestKey = result.batchId;
                      latestMs = score;
                    }
                  }
                  return latestKey;
                };
                const memberWaveKey = latestWaveKey(refreshedMember.id);
                const otherWaveKey = latestWaveKey(other.id);
                if (memberWaveKey && otherWaveKey && memberWaveKey === otherWaveKey) {
                  return false;
                }
              }
              const otherCreatedMs = Date.parse(other.createdAt ?? "") || 0;
              return otherCreatedMs > memberErrorMs && (memberCreatedMs <= 0 || otherCreatedMs > memberCreatedMs);
            });
          if (!hasNewerHealthyReplacement) {
            return spawnError(
              "active_attention",
              refreshedMember.id === targetAgentId
                ? "会话仍有实时错误或待审批操作，请先打开原会话处理。"
                : "该事项仍有活跃成员存在实时错误或待审批操作，请先处理后再清除提醒。",
            );
          }
        }
        if (hasStaleAttention([targetAgentId, ...memberIds])) {
          return spawnError("stale_attention", "等待刷新时事项或提醒已更新，未清除。请核对最新状态后重试。");
        }
        const cleared = deps.store.clearAttention(
          explicitMatterId ?? targetAgentId,
          preservedWorkspaceId,
          explicitMatterId
            ? {
                matterId: explicitMatterId,
                ...(shouldUpdatePrimaryAgentId ? { agentId: targetAgentId } : {}),
              }
            : undefined,
        );
        saved = cleared;
        hasExtraUpdateFields =
          input.title !== undefined ||
          input.stage !== undefined ||
          input.summary !== undefined ||
          input.progress !== undefined ||
          input.status !== undefined ||
          input.recommendation !== undefined;
        if (hasExtraUpdateFields) {
          const patch: Parameters<MatterBoardStore["upsertMatter"]>[1] = {
            workspaceId: cleared.workspaceId ?? preservedWorkspaceId,
            reportedAt: new Date().toISOString(),
            needsUser: false,
            needsUserReason: null,
            attentionAckAt: cleared.attentionAckAt,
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
          if (input.recommendation !== undefined) {
            patch.recommendation = input.recommendation ? input.recommendation.trim() || null : null;
          }
          saved = deps.store.upsertMatter(explicitMatterId ?? targetAgentId, patch);
        }
      } else {
        const effectiveNeedsUser =
          input.needsUser !== undefined
            ? input.needsUser
            : input.status === "waiting_user" || input.status === "blocked"
              ? true
              : input.status === "done" || input.status === "working" || input.status === "review"
                ? false
                : undefined;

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

        saved = deps.store.upsertMatter(explicitMatterId ?? targetAgentId, patch);
      }

      const affectedWorkspace = saved.workspaceId ?? context.agent.workspaceId;
      if (deps.notifyAgentChanged) {
        deps.notifyAgentChanged(targetAgentId, affectedWorkspace);
      } else {
        deps.notifyWorkspaceChanged(affectedWorkspace);
      }

      // Send a native Paseo notification when explicitly escalating to user
      if (saved.needsUser && saved.needsUserReason) {
        const displayTitle = saved.title ?? context.agent.title ?? targetAgentId.slice(0, 8);
        const title = `Action Needed · 待处理：${displayTitle}`;
        const token = hashNotificationToken(saved.needsUserReason);
        const key = `matter-needs-user:${targetAgentId}:${token}`;
        if (deps.notificationDispatcher) {
          await deps.notificationDispatcher.dispatch({
            targetId: targetAgentId,
            kind: "decision",
            token,
            title,
            body: saved.needsUserReason,
            key,
            open: { type: "agent", agentId: targetAgentId },
            data: {
              kind: "decision",
              agentId: targetAgentId,
              ...(saved.matterId ? { matterId: saved.matterId } : {}),
              ...(saved.workspaceId ? { workspaceId: saved.workspaceId } : {}),
            },
            notifications: context.notifications,
          });
        } else {
          try {
            await context.notifications?.send({
              title,
              body: saved.needsUserReason,
              key,
              open: { type: "agent", agentId: targetAgentId },
            });
          } catch {
            // Best-effort notification
          }
        }
      } else if (input.status === "review" && saved.reportedStatus === "review") {
        const displayTitle = saved.title ?? context.agent.title ?? targetAgentId.slice(0, 8);
        const title = `Review · 待验收：${displayTitle}`;
        const body = saved.summary ?? "事项已交付，等待你的验收。";
        const canonicalTargetId = saved.matterId?.trim() || targetAgentId;
        const token = hashNotificationToken(body);
        if (deps.notificationDispatcher) {
          const alreadyRecentlyNotified =
            deps.notificationDispatcher.hasRecent("review", canonicalTargetId) ||
            (canonicalTargetId !== targetAgentId &&
              deps.notificationDispatcher.hasRecent("review", targetAgentId));
          if (!alreadyRecentlyNotified) {
            await deps.notificationDispatcher.dispatch({
              targetId: canonicalTargetId,
              kind: "review",
              token,
              title,
              body,
              open: { type: "agent", agentId: targetAgentId },
              data: {
                kind: "review",
                agentId: targetAgentId,
                ...(saved.matterId ? { matterId: saved.matterId } : {}),
                ...(saved.workspaceId ? { workspaceId: saved.workspaceId } : {}),
              },
              notifications: context.notifications,
            });
          }
        } else {
          try {
            await context.notifications?.send({
              title,
              body,
              key: `matter-review:${canonicalTargetId}:${token}`,
              open: { type: "agent", agentId: targetAgentId },
            });
          } catch {
            // Best-effort notification
          }
        }
      }

      if (input.status !== undefined && deps.onMatterStatusChanged) {
        const statusMatterId = saved.matterId?.trim() || explicitMatterId || targetAgentId;
        try {
          await deps.onMatterStatusChanged(statusMatterId, saved.reportedStatus, context.paseo);
        } catch (error) {
          console.error("[paseo-prism/matter] onMatterStatusChanged error:", error);
        }
      }

      if (wantsClearAttention) {
        return {
          text: hasExtraUpdateFields
            ? `已清除事项提醒并更新看板（agentId=${targetAgentId}，status=${saved.reportedStatus ?? "auto"}${saved.stage ? `，stage=${saved.stage}` : ""}${saved.progress !== null ? `，progress=${saved.progress}%` : ""}）。`
            : `已清除事项（agentId=${targetAgentId}）的待处理高亮提醒。`,
          structuredContent: {
            ...saved,
            agentId: targetAgentId,
            ...(explicitMatterId || (saved.matterId && saved.matterId !== targetAgentId)
              ? { matterId: saved.matterId ?? explicitMatterId }
              : {}),
            cleared: true,
          },
        };
      }

      return {
        text: `已更新事项看板（agentId=${targetAgentId}，status=${saved.reportedStatus ?? "auto"}${saved.stage ? `，stage=${saved.stage}` : ""}${saved.progress !== null ? `，progress=${saved.progress}%` : ""}）。`,
        structuredContent: saved,
      };
    },
  });

  return [matterUpdateTool, createMatterSpawnTool(deps)];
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
  const toolNames = new Set([...tools.map((t) => t.name), ...WORKER_BLOCKED_TOOLS]);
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
