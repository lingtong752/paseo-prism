import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import { execCommand } from "@getpaseo/plugin/server";
import { MatterActionError } from "./action-error.ts";
import {
  assertMatterTarget, buildAgentTree, collectDescendants, fetchWorkspaceAgents,
  isAgentRunning, isCompanionHelperAgent, requireMatterTarget,
} from "./board-engine.ts";
import type { MatterBoardStore } from "./store";

const MATTER_TITLE_LABEL = "matter.title";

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

function hasPendingPermissions(agent: PaseoAgent, store: MatterBoardStore): boolean {
  if (agent.attentionReason === "permission") return true;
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
    const runtime = store.getRuntime(agent.id);
    if (isAgentRunning(agent) || agent.activeTurn || agent.nextTurnPending ||
        (runtime?.turnStartedAt && !runtime.turnEndedAt)) {
      throw new MatterActionError({ issue: "stillRunning", title: resolveAgentTitle(agent, store) });
    }
  }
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
  const lead = await requireMatterTarget(paseo, workspaceId, agentId);
  const agents = input.agents ?? await fetchWorkspaceAgents(paseo, workspaceId, true);
  if (agents.length >= 2000) {
    throw new MatterActionError({ issue: "actionFailed", details: ["Incomplete workspace agent list"] });
  }
  const { nodesById, childrenByParent } = buildAgentTree(agents.filter(agent => !isCompanionHelperAgent(agent)), store);
  const listed = nodesById.get(agentId)?.agent;
  assertMatterTarget(listed, workspaceId, agentId);
  const descendants = collectDescendants(agentId, childrenByParent)
    .map(({ node, depth }) => ({ agent: node.agent, depth }));
  for (const { agent } of descendants) assertMatterTarget(agent, workspaceId, agent.id);
  assertSafeToArchive(listed, [], store);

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
    const fresh = await requireMatterTarget(paseo, workspaceId, sub.id);
    if (fresh.archivedAt) continue;
    assertSafeToArchive(fresh, [], store);
    const subRef = paseo.agents.ref(sub.id);
    try {
      await subRef.archive();
      archivedAgentIds.push(sub.id);
    } catch (archiveError) {
      // Double-check via refresh in case the child was archived concurrently before throwing
      let confirmedArchived = false;
      try {
        const refreshed = await subRef.refresh();
        assertMatterTarget(refreshed?.agent, workspaceId, sub.id);
        confirmedArchived = Boolean(refreshed.agent.archivedAt);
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
  const freshLead = await requireMatterTarget(paseo, workspaceId, lead.id);
  assertSafeToArchive(freshLead, [], store);
  if (freshLead.archivedAt) {
    resolvedArchivedAt = freshLead.archivedAt;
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
        assertMatterTarget(refreshed?.agent, workspaceId, lead.id);
        refreshedArchivedAt = nonEmptyString(refreshed.agent.archivedAt);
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
  const currentAgent = await requireMatterTarget(paseo, workspaceId, agentId);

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

  assertMatterTarget(verifiedAgent, workspaceId, agentId);
  if (verifiedAgent.archivedAt) {
    throw new MatterActionError({ issue: "restoreNotConfirmed" });
  }

  // Only unarchive L1 in store (keep historical L2+ subagents archived as designed)
  store.unarchiveMatter(agentId, workspaceId);
  return { unarchivedInPaseo: true };
}
