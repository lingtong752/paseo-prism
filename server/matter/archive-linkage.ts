import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import { execCommand } from "@getpaseo/plugin/server";
import { MatterActionError } from "./action-error.ts";
import {
  assertMatterTarget, buildAgentTree, collectMatterPeerAndDescendantNodes,
  extractParentId, fetchWorkspaceAgents,
  isAgentRunning, isCompanionHelperAgent, requireMatterTarget,
} from "./board-engine.ts";
import type { MatterBoardStore } from "./store";
import { MATTER_TITLE_LABEL } from "../../shared/matter-domain.ts";

const CLI_TIMEOUT_MS = 60_000;

export interface ArchiveMatterWithPaseoInput {
  paseo: PaseoApi;
  workspaceId: string;
  agentId: string;
  matterId?: string;
  store: MatterBoardStore;
  agents?: PaseoAgent[];
  extraAgents?: PaseoAgent[];
  hostCache?: {
    getAgent?(id: string): PaseoAgent | undefined;
    getLastNonClosedActiveAt?(id: string): string | null;
  };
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
  matterId?: string;
  store: MatterBoardStore;
  agents?: PaseoAgent[];
  hostCache?: {
    getAgent?(id: string): PaseoAgent | undefined;
    getLastNonClosedActiveAt?(id: string): string | null;
  };
  runCliFallback?: CliFallbackRunner;
  resolveCliBinary?: () => string;
}

export interface UnarchiveMatterWithPaseoResult {
  unarchivedInPaseo: boolean;
  unarchivedAgentIds?: string[];
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolvePreArchiveEndedAtHint(
  agent: PaseoAgent,
  hostCache?: { getLastNonClosedActiveAt?(id: string): string | null },
): string | null {
  const fromCache = nonEmptyString(hostCache?.getLastNonClosedActiveAt?.(agent.id));
  if (fromCache) return fromCache;
  if (agent.status !== "closed" && !agent.archivedAt) {
    return nonEmptyString(agent.attentionTimestamp) ?? nonEmptyString(agent.updatedAt);
  }
  return null;
}

function isAgentInWorkspaceScope(
  agent: PaseoAgent | null | undefined,
  workspaceId: string,
  agentId: string,
  context: {
    agents?: readonly PaseoAgent[];
    hostCache?: { getAgent?(id: string): PaseoAgent | undefined };
    store?: MatterBoardStore;
  },
): boolean {
  try {
    assertMatterTarget(agent, workspaceId, agentId, context);
    return true;
  } catch {
    return false;
  }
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
        (runtime?.turnStartedAt && !runtime.turnEndedAt && !runtime.endedByCloseFallback)) {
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
  const { paseo, workspaceId, agentId, matterId, store } = input;
  const initialScopeAgents = [...(input.extraAgents ?? []), ...(input.agents ?? [])];
  const lead = await requireMatterTarget(paseo, workspaceId, agentId, {
    agents: initialScopeAgents,
    hostCache: input.hostCache,
    store,
  });
  const strictWorkspaceAgents = input.agents ?? await fetchWorkspaceAgents(paseo, workspaceId, true);
  if (strictWorkspaceAgents.length >= 2000) {
    throw new MatterActionError({ issue: "actionFailed", details: ["Incomplete workspace agent list"] });
  }
  const mergedById = new Map<string, PaseoAgent>();
  for (const agent of input.extraAgents ?? []) {
    mergedById.set(agent.id, agent);
  }
  for (const agent of strictWorkspaceAgents) {
    mergedById.set(agent.id, agent);
  }
  if (!mergedById.has(lead.id)) {
    mergedById.set(lead.id, lead);
  }
  const agents = [...mergedById.values()];
  const scopeContext = { agents, hostCache: input.hostCache, store };
  const { nodesById, childrenByParent } = buildAgentTree(
    agents.filter(agent => !isCompanionHelperAgent(agent)),
    store,
    { allAgents: agents, hostCache: input.hostCache },
  );
  const listed = nodesById.get(agentId)?.agent;
  assertMatterTarget(listed, workspaceId, agentId, scopeContext);
  const { effectiveMatterId, peers, descendants: collectedDescendants } = collectMatterPeerAndDescendantNodes({
    matterId,
    agentId,
    nodesById,
    childrenByParent,
    store,
  });
  const secondaryPeers = peers
    .filter((peer) => peer.id !== agentId)
    .map((peer) => peer.agent);
  const descendants = collectedDescendants
    .map(({ node, depth }) => ({ agent: node.agent, depth }));
  assertSafeToArchive(listed, [], store);

  assertSafeToArchive(
    lead,
    [
      ...secondaryPeers.map((agent) => ({ agent, depth: 0 })),
      ...descendants,
    ],
    store,
  );

  const sortedDescendants = [...descendants].sort((a, b) => {
    if (b.depth !== a.depth) return b.depth - a.depth;
    return a.agent.id.localeCompare(b.agent.id);
  });
  const archiveQueue = [
    ...sortedDescendants.map(({ agent }) => ({ agent })),
    ...secondaryPeers.map((agent) => ({ agent })),
  ];

  const archivedAgentIds: string[] = [];
  const archivedMetaById = new Map<string, { workspaceId: string | null; endedAtHint: string | null }>();

  for (const { agent: sub } of archiveQueue) {
    if (sub.archivedAt) continue;
    const fresh = await requireMatterTarget(paseo, workspaceId, sub.id, scopeContext);
    if (fresh.archivedAt) continue;
    assertSafeToArchive(fresh, [], store);
    archivedMetaById.set(sub.id, {
      workspaceId: fresh.workspaceId ?? sub.workspaceId ?? workspaceId,
      endedAtHint: resolvePreArchiveEndedAtHint(fresh, input.hostCache),
    });
    const subRef = paseo.agents.ref(sub.id);
    try {
      await subRef.archive();
      archivedAgentIds.push(sub.id);
    } catch (archiveError) {
      let confirmedArchived = false;
      try {
        const refreshed = await subRef.refresh();
        assertMatterTarget(refreshed?.agent, workspaceId, sub.id, scopeContext);
        confirmedArchived = Boolean(refreshed?.agent?.id === sub.id && refreshed.agent.archivedAt);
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
  const freshLead = await requireMatterTarget(paseo, workspaceId, lead.id, scopeContext);
  assertSafeToArchive(freshLead, [], store);
  archivedMetaById.set(lead.id, {
    workspaceId: freshLead.workspaceId ?? lead.workspaceId ?? workspaceId,
    endedAtHint: resolvePreArchiveEndedAtHint(freshLead, input.hostCache),
  });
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
        assertMatterTarget(refreshed?.agent, workspaceId, lead.id, scopeContext);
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
  const storeKey = nonEmptyString(matterId) ?? (effectiveMatterId !== agentId ? effectiveMatterId : agentId);
  const existingMatter = store.getMatterById(storeKey) ?? store.getMatter(agentId);
  store.archiveMatter(storeKey, existingMatter?.workspaceId ?? workspaceId, resolvedArchivedAt);
  const leadMeta = archivedMetaById.get(agentId);
  store.recordAgentArchived(
    agentId,
    leadMeta?.workspaceId ?? freshLead.workspaceId ?? workspaceId,
    resolvedArchivedAt,
    { hasOtherActiveMembers: false, endedAtHint: leadMeta?.endedAtHint ?? null },
  );
  for (const subId of archivedAgentIds) {
    if (subId !== agentId) {
      const subMeta = archivedMetaById.get(subId);
      store.recordAgentArchived(
        subId,
        subMeta?.workspaceId ?? workspaceId,
        resolvedArchivedAt,
        { hasOtherActiveMembers: false, endedAtHint: subMeta?.endedAtHint ?? null },
      );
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
  const { paseo, workspaceId, agentId, matterId, store } = input;
  const initialScopeContext = { agents: input.agents, hostCache: input.hostCache, store };
  const currentAgent = await requireMatterTarget(paseo, workspaceId, agentId, initialScopeContext);
  const resolvedMatterId =
    nonEmptyString(matterId) ??
    nonEmptyString(currentAgent.labels?.["matter.id"]) ??
    store.resolveMatterIdForAgent(agentId) ??
    agentId;
  const persisted = store.getMatterById(resolvedMatterId) ?? store.getMatter(agentId);
  const storeKey = nonEmptyString(matterId) ?? (resolvedMatterId !== agentId ? resolvedMatterId : agentId);
  const preservedWorkspaceId = persisted?.workspaceId ?? workspaceId;
  const runCliFallback = input.runCliFallback ?? defaultRunCliReloadFallback;
  const resolveCliBinary = input.resolveCliBinary ?? defaultResolvePaseoCli;

  const unarchivedAgentIds: string[] = [];
  let verifiedAgent: PaseoAgent = currentAgent;

  // Never call reload() on an already-unarchived primary session so we don't interrupt a running turn,
  // but still proceed to check and restore any archived peer members belonging to the same matter.
  if (currentAgent.archivedAt) {
    const handle = paseo.agents.ref(agentId) as ReturnType<PaseoApi["agents"]["ref"]> & {
      reload?: (options?: { requestId?: string }) => Promise<unknown>;
    };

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
        const address = (handle as { address?: { serverId?: string } }).address;
        const remoteHint = address?.serverId
          ? `Remote host (${address.serverId}) requires daemon agent reload support`
          : null;
        throw new MatterActionError({
          issue: "actionFailed",
          details: [sdkError, cliError, remoteHint].filter(Boolean).map(formatErrorMessage),
        });
      }
    } else if (sdkError) {
      throw new MatterActionError({ issue: "actionFailed", details: [formatErrorMessage(sdkError)] });
    }

    // Verify via refresh() that Paseo session is genuinely unarchived before mutating store
    let refreshedAgent: PaseoAgent | null = null;
    try {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      refreshedAgent = refreshed?.agent ?? null;
    } catch (refreshError) {
      throw new MatterActionError({ issue: "restoreNotConfirmed", details: [formatErrorMessage(refreshError)] });
    }

    assertMatterTarget(refreshedAgent, workspaceId, agentId, initialScopeContext);
    if (refreshedAgent.archivedAt) {
      throw new MatterActionError({ issue: "restoreNotConfirmed" });
    }
    verifiedAgent = refreshedAgent;
    unarchivedAgentIds.push(agentId);
  }

  const currentRole = nonEmptyString(verifiedAgent.labels?.["matter.role"])?.toLowerCase();
  const currentParentId = extractParentId(verifiedAgent);
  let candidateAgents = input.agents;
  if (
    candidateAgents === undefined &&
    resolvedMatterId !== agentId &&
    typeof paseo.agents?.list === "function"
  ) {
    candidateAgents = await paseo.agents
      .list({
        filter: { includeArchived: true },
        page: { limit: 100 },
      })
      .then((res) => res.entries.map((entry) => entry.agent))
      .catch(() => undefined);
  }
  const peerScopeContext = {
    agents: candidateAgents ?? input.agents,
    hostCache: input.hostCache,
    store,
  };
  let hasRealLead = currentRole === "lead";
  if (!hasRealLead && resolvedMatterId !== agentId) {
    if (
      (candidateAgents ?? []).some(
        (candidate) =>
          candidate.labels?.["matter.id"] === resolvedMatterId &&
          nonEmptyString(candidate.labels?.["matter.role"])?.toLowerCase() === "lead",
      )
    ) {
      hasRealLead = true;
    } else if (persisted?.leadAgentId && persisted.leadAgentId !== agentId) {
      const fromInput = (candidateAgents ?? []).find(
        (candidate) => candidate.id === persisted.leadAgentId,
      );
      if (fromInput) {
        hasRealLead = nonEmptyString(fromInput.labels?.["matter.role"])?.toLowerCase() !== "worker";
      } else {
        const leadSnap = (await paseo.agents.ref(persisted.leadAgentId).refresh().catch(() => null))?.agent;
        if (leadSnap && leadSnap.id === persisted.leadAgentId) {
          hasRealLead = nonEmptyString(leadSnap.labels?.["matter.role"])?.toLowerCase() !== "worker";
        }
      }
    }
  }
  const isPurePeerWorkerMatter = currentRole === "worker" && !hasRealLead;

  const peerIds = new Set<string>();
  if (resolvedMatterId !== agentId || (persisted?.executorIds?.length ?? 0) > 1) {
    for (const candidate of candidateAgents ?? []) {
      const candidateRole = nonEmptyString(candidate.labels?.["matter.role"])?.toLowerCase();
      const roleMatches = isPurePeerWorkerMatter
        ? candidateRole === "worker" && extractParentId(candidate) === currentParentId
        : candidateRole !== "worker";
      if (
        candidate.id !== agentId &&
        candidate.archivedAt &&
        candidate.labels?.["matter.id"] === resolvedMatterId &&
        roleMatches &&
        isAgentInWorkspaceScope(candidate, workspaceId, candidate.id, peerScopeContext)
      ) {
        peerIds.add(candidate.id);
      }
    }
    for (const execId of persisted?.executorIds ?? []) {
      if (execId && execId !== agentId && !(isPurePeerWorkerMatter && execId === resolvedMatterId)) {
        peerIds.add(execId);
      }
    }
  }
  for (const peerId of peerIds) {
    const peerSnap = (await paseo.agents.ref(peerId).refresh().catch(() => null))?.agent;
    if (!peerSnap || !peerSnap.archivedAt) {
      continue;
    }
    const peerAllowed =
      isAgentInWorkspaceScope(peerSnap, workspaceId, peerId, peerScopeContext) ||
      Boolean(
        await requireMatterTarget(paseo, workspaceId, peerId, peerScopeContext).catch(() => null),
      );
    if (!peerAllowed) {
      continue;
    }
    const peerRole = nonEmptyString(peerSnap.labels?.["matter.role"])?.toLowerCase();
    if (isPurePeerWorkerMatter) {
      const peerMatterId = nonEmptyString(peerSnap.labels?.["matter.id"]);
      if (
        peerRole !== "worker" ||
        extractParentId(peerSnap) !== currentParentId ||
        (peerMatterId && peerMatterId !== resolvedMatterId)
      ) {
        continue;
      }
    } else if (peerRole === "worker") {
      continue;
    }
    const peerHandle = paseo.agents.ref(peerId) as ReturnType<PaseoApi["agents"]["ref"]> & {
      reload?: (options?: { requestId?: string }) => Promise<unknown>;
    };
    let peerReloaded = false;
    if (typeof peerHandle.reload === "function") {
      try {
        await peerHandle.reload();
        peerReloaded = true;
      } catch (error) {
        if (isUnsupportedReloadError(error)) {
          await runCliFallback({ agentId: peerId, paseoCli: resolveCliBinary() })
            .then(() => { peerReloaded = true; })
            .catch(() => undefined);
        }
      }
    } else {
      await runCliFallback({ agentId: peerId, paseoCli: resolveCliBinary() })
        .then(() => { peerReloaded = true; })
        .catch(() => undefined);
    }
    if (peerReloaded) {
      unarchivedAgentIds.push(peerId);
    }
  }

  store.unarchiveMatter(storeKey, preservedWorkspaceId);
  if (unarchivedAgentIds.length === 0) {
    return { unarchivedInPaseo: false };
  }
  return { unarchivedInPaseo: true, unarchivedAgentIds };
}
