import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import { execCommand } from "@getpaseo/plugin/server";
import { MatterActionError } from "./action-error.ts";
import { extractParentId, fetchWorkspaceAgents } from "./board-engine";
import type { MatterBoardStore } from "./store";

const MATTER_ROLE_LABEL = "matter.role";
const MATTER_TITLE_LABEL = "matter.title";
const MATTER_PARENT_LEAD_ID_LABEL = "matter.parent_lead_id";

const CLI_TIMEOUT_MS = 60_000;

export interface ArchiveMatterWithPaseoInput {
  paseo: PaseoApi;
  workspaceId: string;
  agentId: string;
  store: MatterBoardStore;
  agents?: PaseoAgent[];
}

export interface ArchiveMatterWithPaseoResult {
  archivedAt: string;
  archivedAgentIds: string[];
}

export interface CliFallbackRunnerInput {
  agentId: string;
  paseoCli: string;
}

export type CliFallbackRunner = (input: CliFallbackRunnerInput) => Promise<void>;

export interface UnarchiveMatterWithPaseoInput {
  paseo: PaseoApi;
  workspaceId: string;
  agentId: string;
  store: MatterBoardStore;
  runCliFallback?: CliFallbackRunner;
  resolveCliBinary?: () => string;
}

export interface UnarchiveMatterWithPaseoResult {
  unarchivedInPaseo: boolean;
}

interface TreeNode {
  agent: PaseoAgent;
  id: string;
  effectiveParentId: string | null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const msg = error.message.trim();
    if (msg) return msg;
  }
  const text = String(error ?? "").trim();
  return text || "Unknown error";
}

function resolveAgentTitle(agent: PaseoAgent, store: MatterBoardStore): string | undefined {
  const persisted = store.getMatter(agent.id);
  const labels = agent.labels ?? {};
  return (
    nonEmptyString(persisted?.title) ??
    nonEmptyString(labels[MATTER_TITLE_LABEL]) ??
    nonEmptyString(agent.title) ?? undefined
  );
}

function isDescendantOf(
  candidateId: string,
  ancestorId: string,
  nodesById: Map<string, TreeNode>,
): boolean {
  let cursor: string | null = candidateId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    if (cursor === ancestorId) return true;
    visited.add(cursor);
    cursor = nodesById.get(cursor)?.effectiveParentId ?? null;
  }
  return false;
}

function buildAgentSubtree(
  agents: PaseoAgent[],
  leadId: string,
): {
  lead: PaseoAgent | null;
  descendants: Array<{ agent: PaseoAgent; depth: number }>;
} {
  const nodesById = new Map<string, TreeNode>();
  for (const agent of agents) {
    nodesById.set(agent.id, {
      agent,
      id: agent.id,
      effectiveParentId: null,
    });
  }

  for (const node of nodesById.values()) {
    const labels = node.agent.labels ?? {};
    const parentId = extractParentId(node.agent);
    const parentLeadHintId = nonEmptyString(labels[MATTER_PARENT_LEAD_ID_LABEL]);
    const role = nonEmptyString(labels[MATTER_ROLE_LABEL])?.toLowerCase();

    if (parentId && parentId !== node.id && nodesById.has(parentId)) {
      node.effectiveParentId = parentId;
    } else if (
      role === "worker" &&
      parentLeadHintId &&
      parentLeadHintId !== node.id &&
      nodesById.has(parentLeadHintId)
    ) {
      node.effectiveParentId = parentLeadHintId;
    }
  }

  // Defensively break any accidental cycles
  for (const node of nodesById.values()) {
    if (node.effectiveParentId && isDescendantOf(node.effectiveParentId, node.id, nodesById)) {
      node.effectiveParentId = null;
    }
  }

  const leadNode = nodesById.get(leadId);
  if (!leadNode) {
    return { lead: null, descendants: [] };
  }

  const childrenByParent = new Map<string, TreeNode[]>();
  for (const node of nodesById.values()) {
    if (!node.effectiveParentId) continue;
    const list = childrenByParent.get(node.effectiveParentId) ?? [];
    list.push(node);
    childrenByParent.set(node.effectiveParentId, list);
  }

  const descendants: Array<{ agent: PaseoAgent; depth: number }> = [];
  const visited = new Set<string>([leadId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: leadId, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current.id) ?? [];
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const depth = current.depth + 1;
      descendants.push({ agent: child.agent, depth });
      queue.push({ id: child.id, depth });
    }
  }

  return { lead: leadNode.agent, descendants };
}

function hasPendingPermissions(agent: PaseoAgent, store: MatterBoardStore): boolean {
  if (Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0) {
    return true;
  }
  const runtime = store.getRuntime(agent.id);
  if (
    runtime &&
    !agent.archivedAt &&
    agent.status !== "closed" &&
    Object.keys(runtime.pendingPermissions).length > 0
  ) {
    const hasFreshRuntimePerm = Object.values(runtime.pendingPermissions).some(
      (req) =>
        agent.attentionReason === "permission" ||
        Date.now() - Date.parse(req.requestedAt) < 15_000,
    );
    if (hasFreshRuntimePerm) {
      return true;
    }
  }
  return false;
}

function assertSafeToArchive(
  lead: PaseoAgent,
  descendants: Array<{ agent: PaseoAgent; depth: number }>,
  store: MatterBoardStore,
): void {
  const candidates = [lead, ...descendants.map((item) => item.agent)];

  // Check pending permissions first so user sees actionable permission blocker before running status
  for (const agent of candidates) {
    if (agent.archivedAt) continue;
    if (hasPendingPermissions(agent, store)) {
      throw new MatterActionError({ issue: "pendingApproval", title: resolveAgentTitle(agent, store) });
    }
  }

  for (const agent of candidates) {
    if (agent.archivedAt) continue;
    if (agent.status === "running" || agent.status === "initializing") {
      throw new MatterActionError({ issue: "stillRunning", title: resolveAgentTitle(agent, store) });
    }
  }
}

async function resolveAgentForUnarchive(
  paseo: PaseoApi,
  workspaceId: string,
  agentId: string,
): Promise<PaseoAgent | null> {
  try {
    const refreshed = await paseo.agents.ref(agentId).refresh();
    if (refreshed?.agent) {
      return refreshed.agent;
    }
  } catch {
    // Fall through to workspace list fallback
  }

  const agents = await fetchWorkspaceAgents(paseo, workspaceId);
  return agents.find((item) => item.id === agentId) ?? null;
}

function defaultResolvePaseoCli(): string {
  const fromEnv = nonEmptyString(process.env.PASEO_CLI);
  return fromEnv ?? "paseo";
}

function isAgentArchivedInCliJson(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (obj.Archived === true || obj.archived === true) return true;
  if (nonEmptyString(obj.archivedAt) !== null || nonEmptyString(obj.ArchivedAt) !== null) {
    return true;
  }
  const nestedAgent = obj.agent;
  if (nestedAgent && typeof nestedAgent === "object") {
    return isAgentArchivedInCliJson(nestedAgent);
  }
  return false;
}

function isUnsupportedReloadError(error: unknown): boolean {
  const msg = formatErrorMessage(error);
  return /unsupported|not implemented|unknown (method|rpc|request)|reload.*not.*function|does not support/i.test(
    msg,
  );
}

export async function defaultRunCliReloadFallback(
  input: CliFallbackRunnerInput & {
    exec?: typeof execCommand;
  },
): Promise<void> {
  const { agentId, paseoCli } = input;
  const runExec = input.exec ?? execCommand;
  const inspectResult = await runExec(
    paseoCli,
    ["agent", "inspect", agentId, "--json"],
    { timeout: CLI_TIMEOUT_MS },
  );

  let inspectData: unknown;
  try {
    inspectData = JSON.parse(inspectResult.stdout);
  } catch (parseError) {
    throw new Error("Invalid paseo agent inspect output", { cause: parseError });
  }

  if (!isAgentArchivedInCliJson(inspectData)) {
    return;
  }

  await runExec(paseoCli, ["agent", "reload", agentId, "--json"], {
    timeout: CLI_TIMEOUT_MS,
  });
}

export async function archiveMatterWithPaseo(
  input: ArchiveMatterWithPaseoInput,
): Promise<ArchiveMatterWithPaseoResult> {
  const { paseo, workspaceId, agentId, store } = input;
  let agents = input.agents ?? (await fetchWorkspaceAgents(paseo, workspaceId));

  let { lead, descendants } = buildAgentSubtree(agents, agentId);

  if (!lead) {
    let refreshedLead: PaseoAgent | null = null;
    try {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      refreshedLead = refreshed?.agent ?? null;
    } catch {
      refreshedLead = null;
    }

    if (!refreshedLead) {
      throw new MatterActionError({ issue: "sessionMissing" });
    }

    agents = [...agents, refreshedLead];
    ({ lead, descendants } = buildAgentSubtree(agents, agentId));
    if (!lead) {
      throw new MatterActionError({ issue: "sessionMissing" });
    }
  }

  // Safety guard: reject if lead or any unarchived L2+ descendant is running/initializing or has pending permissions
  assertSafeToArchive(lead, descendants, store);

  // Sort descendants by depth DESC so deepest L3/L2+ sessions are archived before their parents.
  // This prevents Paseo's cascadeArchiveChildren from detaching open-tab children when archiving L1.
  const sortedDescendants = [...descendants].sort((a, b) => {
    if (b.depth !== a.depth) return b.depth - a.depth;
    return a.agent.id.localeCompare(b.agent.id);
  });

  const archivedAgentIds: string[] = [];

  for (const { agent: sub } of sortedDescendants) {
    if (sub.archivedAt) continue;
    const subRef = paseo.agents.ref(sub.id);
    try {
      await subRef.archive();
      archivedAgentIds.push(sub.id);
    } catch (archiveError) {
      // Double-check via refresh in case the child was archived concurrently before throwing
      let confirmedArchived = false;
      try {
        const refreshed = await subRef.refresh();
        confirmedArchived = Boolean(refreshed?.agent?.archivedAt);
      } catch {
        confirmedArchived = false;
      }

      if (confirmedArchived) {
        archivedAgentIds.push(sub.id);
        continue;
      }

      throw new MatterActionError({
        issue: "actionFailed",
        title: resolveAgentTitle(sub, store),
        details: [formatErrorMessage(archiveError)],
      });
    }
  }

  let resolvedArchivedAt: string;
  if (lead.archivedAt) {
    resolvedArchivedAt = lead.archivedAt;
  } else {
    const leadRef = paseo.agents.ref(lead.id);
    try {
      const result = await leadRef.archive();
      resolvedArchivedAt = nonEmptyString(result?.archivedAt) ?? new Date().toISOString();
      archivedAgentIds.push(lead.id);
    } catch (archiveError) {
      let refreshedArchivedAt: string | null = null;
      try {
        const refreshed = await leadRef.refresh();
        refreshedArchivedAt = nonEmptyString(refreshed?.agent?.archivedAt);
      } catch {
        refreshedArchivedAt = null;
      }

      if (!refreshedArchivedAt) {
        throw new MatterActionError({
          issue: "actionFailed",
          title: resolveAgentTitle(lead, store),
          details: [formatErrorMessage(archiveError)],
        });
      }
      resolvedArchivedAt = refreshedArchivedAt;
      archivedAgentIds.push(lead.id);
    }
  }

  // Persist board archive state only after Paseo native archiving succeeds
  store.archiveMatter(agentId, workspaceId, resolvedArchivedAt);
  store.recordAgentClosedOrArchived(agentId, workspaceId);
  for (const subId of archivedAgentIds) {
    if (subId !== agentId) {
      store.recordAgentClosedOrArchived(subId, workspaceId);
    }
  }

  return {
    archivedAt: resolvedArchivedAt,
    archivedAgentIds,
  };
}

export async function unarchiveMatterWithPaseo(
  input: UnarchiveMatterWithPaseoInput,
): Promise<UnarchiveMatterWithPaseoResult> {
  const { paseo, workspaceId, agentId, store } = input;
  const currentAgent = await resolveAgentForUnarchive(paseo, workspaceId, agentId);

  if (!currentAgent) {
    throw new MatterActionError({ issue: "sessionMissing" });
  }

  // Legacy board-only archive: Paseo session is already active/unarchived.
  // Never call reload() on an unarchived session so we don't interrupt a running turn.
  if (!currentAgent.archivedAt) {
    store.unarchiveMatter(agentId, workspaceId);
    return { unarchivedInPaseo: false };
  }

  const handle = paseo.agents.ref(agentId) as ReturnType<PaseoApi["agents"]["ref"]> & {
    reload?: (options?: { requestId?: string }) => Promise<unknown>;
  };
  const runCliFallback = input.runCliFallback ?? defaultRunCliReloadFallback;
  const resolveCliBinary = input.resolveCliBinary ?? defaultResolvePaseoCli;

  let sdkError: unknown = null;
  let shouldTryCliFallback = false;

  if (typeof handle.reload === "function") {
    try {
      await handle.reload();
    } catch (error) {
      sdkError = error;
      if (isUnsupportedReloadError(error)) {
        shouldTryCliFallback = true;
      }
    }
  } else {
    shouldTryCliFallback = true;
  }

  if (shouldTryCliFallback) {
    try {
      await runCliFallback({
        agentId,
        paseoCli: resolveCliBinary(),
      });
    } catch (cliError) {
      throw new MatterActionError({
        issue: "actionFailed",
        details: [sdkError, cliError].filter(Boolean).map(formatErrorMessage),
      });
    }
  } else if (sdkError) {
    throw new MatterActionError({ issue: "actionFailed", details: [formatErrorMessage(sdkError)] });
  }

  // Verify via refresh() that Paseo session is genuinely unarchived before mutating store
  let verifiedAgent: PaseoAgent | null = null;
  try {
    const refreshed = await paseo.agents.ref(agentId).refresh();
    verifiedAgent = refreshed?.agent ?? null;
  } catch (refreshError) {
    throw new MatterActionError({ issue: "restoreNotConfirmed", details: [formatErrorMessage(refreshError)] });
  }

  if (!verifiedAgent || verifiedAgent.archivedAt) {
    throw new MatterActionError({ issue: "restoreNotConfirmed" });
  }

  // Only unarchive L1 in store (keep historical L2+ subagents archived as designed)
  store.unarchiveMatter(agentId, workspaceId);
  return { unarchivedInPaseo: true };
}
