import { defineAgentTool, execCommand, type PluginHookAgent, type PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoAgent, PaseoApi } from "./server/paseo-types.ts";
import { z } from "zod";
import {
  citeSearchRpc,
  forkQuoteKey,
  forkSeqKey,
  legacySideChatSourceKey,
  maxVisualHtmlBytes,
  maxVisualPayloadBytes,
  publishVisualRpc,
  reviewSourceKey,
  sideChatLocaleKey,
  sideChatSourceKey,
  visualReplyKind,
  visualReplyVersion,
} from "./shared/contracts.ts";
import {
  buildThreePartForkContext,
  formatParentUpdatesSince,
  searchParentHistoryEntries,
  type ForkLocale,
  type TimelineEntryLike,
  type ParentCoverage,
} from "./server/fork-context.ts";
import {
  asideHasMessagesKey,
  asideTitleKey,
  deriveAdaptiveAsideTitle,
  isGenericAsideTitle,
} from "./shared/aside-title.ts";
import { registerMatterBoardServer } from "./server/matter/register.ts";
import { extractParentId, isCompanionHelperAgent } from "./server/matter/board-engine.ts";
import { createPendingVisualQueue, measureVisualPayloadBytes, type PendingVisualCard, type PendingVisualQueue } from "./server/visual-queue.ts";

function visualCard(input: Omit<PendingVisualCard, "id"> & { id?: string }): PendingVisualCard {
  const subtitle = input.subtitle?.trim();
  return {
    id: input.id?.trim() || `visual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    title: input.title.trim(),
    ...(subtitle ? { subtitle } : {}),
    html: input.html,
    ...(typeof input.height === "number" ? { height: input.height } : {}),
  };
}

function visualPayloadError(card: PendingVisualCard): string | null {
  if (new TextEncoder().encode(card.html).byteLength > maxVisualHtmlBytes) {
    return `HTML exceeds ${maxVisualHtmlBytes} bytes. Simplify the markup and retry.`;
  }
  return measureVisualPayloadBytes(card) <= maxVisualPayloadBytes
    ? null
    : `Serialized visual card exceeds ${maxVisualPayloadBytes} bytes. Simplify the markup and retry.`;
}

async function runGit(cwd: string, args: string[], timeout = 15_000): Promise<string | null> {
  try {
    const result = await execCommand("git", args, {
      cwd,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
    return result.stdout;
  } catch {
    return null;
  }
}

// SDK 0.22.1 uses native labels on open requests and refreshed snapshots,
// and parentAgentId on tool calls. Never infer a parent from board roles.
interface NativeParentLink {
  readonly labels?: Readonly<Record<string, string>>;
  readonly parentAgentId?: string | null;
}

async function verifiedParent(
  paseo: PaseoApi, parentId: string, childId: string, workspaceId: string | null, origin: NativeParentLink,
) {
  if (!workspaceId?.trim() || !childId || parentId === childId) return null;
  try {
    const handle = paseo.agents.ref(childId);
    const matches = (link: NativeParentLink) => {
      const label = link.labels?.["paseo.parent-agent-id"];
      const serverId = link.labels?.["paseo.parent-server-id"];
      const id = "parentAgentId" in link ? link.parentAgentId : label;
      return id === parentId && (label === undefined || label === parentId) &&
        (serverId === undefined || serverId === handle.address.serverId);
    };
    if (!matches(origin)) return null;
    const child = (await withDeadline(() => handle.refresh(), 2000))?.agent;
    if (!child || child.id !== childId || child.workspaceId !== workspaceId || child.archivedAt ||
        !matches(child) || readSideChatSourceId(child.metadata) !== parentId) return null;

    const parent = (await withDeadline(() => paseo.agents.ref(parentId).refresh(), 2000))?.agent;
    const isLeadParent =
      parent?.labels?.["matter.role"]?.trim().toLowerCase() === "lead" ||
      (typeof parent?.metadata?.["matter.role"] === "string" &&
        parent.metadata["matter.role"].trim().toLowerCase() === "lead");
    if (!parent || parent.id !== parentId || parent.workspaceId !== workspaceId ||
        parent.archivedAt || parent.status === "closed" || isCompanionHelperAgent(parent) ||
        (extractParentId(parent) && !isLeadParent)) return null;
    return parent;
  } catch {
    return null;
  }
}

async function fetchParentTimelineEntries(
  paseo: PaseoApi,
  parentAgentId: string,
  targetSeq: number | null,
  purpose: "fork" | "history" | "updates" = "fork",
): Promise<{ entries: TimelineEntryLike[] } & Required<ParentCoverage>> {
  const minPages = { fork: 5, history: 6, updates: 1 }[purpose];
  const entries: TimelineEntryLike[] = [];
  let cursor: { epoch: string; seq: number } | undefined;
  let covered = targetSeq === null;
  let windowExhausted = false;
  let readError = false;
  try {
    const handle = paseo.agents.ref(parentAgentId);
    for (let page = 1; page <= 12; page++) {
      const res = await withDeadline(() => handle.timeline.refetch({
        ...(cursor ? { direction: "before", cursor } as const : { direction: "tail" } as const),
        projection: "projected", limit: 50,
      }), 2000);
      if (!res || res.error) {
        readError = true;
        break;
      }
      entries.unshift(...res.entries);
      if (targetSeq !== null && res.entries.some(entry => entry.seqEnd <= targetSeq)) covered = true;
      if (!res.hasOlder) {
        if (purpose === "updates") covered = true;
        break;
      }
      if (page >= minPages && covered) {
        // A fork summary can omit older context. Updates only need to reach their lower bound.
        windowExhausted = purpose !== "updates";
        break;
      }
      if (page === 12 || !res.startCursor || (cursor &&
          (res.startCursor.epoch !== cursor.epoch || res.startCursor.seq >= cursor.seq))) {
        windowExhausted = true;
        break;
      }
      cursor = res.startCursor;
    }
  } catch {
    readError = true;
  }
  return { entries, coverageIncomplete: !covered || readError || windowExhausted, windowExhausted, readError };
}

function readSideChatSourceId(metadata?: Readonly<Record<string, unknown>>): string | null {
  const current = metadata?.[sideChatSourceKey];
  const legacy = metadata?.[legacySideChatSourceKey];
  if (current !== undefined && legacy !== undefined && current !== legacy) return null;
  const source = current ?? legacy;
  return typeof source === "string" && source.trim() ? source.trim() : null;
}

const VISUAL_DESIGN_PROMPT_HINT =
  "[Visual] For UI mockups, prototypes, comparisons, charts, or diagrams, call `render_visual` (no ASCII wireframes or file markers).";

// The SDK allows null turn IDs. Never let an absent ID turn a scoped flush into flush-all.
const anonymousTurn = "";
const FORK_CURSOR_PERSIST_TIMEOUT_MS = 350;

async function persistForkCursorBounded(
  paseo: PaseoApi,
  agentId: string,
  forkSeq: number,
  timeoutMs = FORK_CURSOR_PERSIST_TIMEOUT_MS,
): Promise<"persisted" | "timeout" | "failed"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let writePromise: Promise<unknown>;
  try {
    writePromise = Promise.resolve(
      paseo.agents.ref(agentId).setMetadata({ [forkSeqKey]: forkSeq }),
    );
  } catch {
    console.warn("[paseo-prism] Could not persist side chat fork cursor");
    return "failed";
  }

  const persistResult = writePromise.then(
    () => {
      settled = true;
      return "persisted" as const;
    },
    () => {
      settled = true;
      console.warn("[paseo-prism] Could not persist side chat fork cursor");
      return "failed" as const;
    },
  );

  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      if (!settled) {
        console.warn("[paseo-prism] Timed out waiting to persist side chat fork cursor");
      }
      resolve("timeout");
    }, timeoutMs);
  });

  try {
    return await Promise.race([persistResult, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function createRenderVisualTool(visualQueue: PendingVisualQueue, activeTurns: ReadonlyMap<string, string>) {
  return defineAgentTool({
    name: "render_visual",
    title: "Render Visual Card",
    description:
      "Render an interactive HTML/SVG/CSS/JS card inline below your final reply on turn end. Self-contained, mobile-responsive (`minmax(0, 1fr)` grids, wrapped controls, <= 46 KB, no external URLs/CDNs). Theme vars: --paseo-bg, --paseo-surface, --paseo-surface-2, --paseo-text, --paseo-muted, --paseo-border, --paseo-accent, --paseo-accent-fg, --paseo-success, --paseo-warning, --paseo-danger.",
    input: z.object({
      title: z.string().trim().min(1).max(160).describe("Card header title"),
      subtitle: z.string().max(240).optional().describe("Optional subtitle"),
      html: z
        .string()
        .min(1)
        .max(maxVisualHtmlBytes)
        .describe("HTML/CSS/SVG/JS (<=46KB, no external URLs)"),
      height: z.number().int().min(100).max(900).optional().describe("Initial height in px"),
      id: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .optional()
        .describe("Stable ID; reuse updates card in place"),
    }),
    async execute(input, { agent, paseo, signal }) {
      const card = visualCard(input);
      const error = visualPayloadError(card);
      if (error) return { isError: true, text: error };
      // PluginHookAgent in SDK 0.22.1 omits activeTurn, but prefer it when supplied.
      const { activeTurn } = agent as PluginHookAgent & { activeTurn?: { turnId?: string } | null };
      let turnId = activeTurn?.turnId ?? activeTurns.get(agent.id);
      if (turnId === undefined) {
        // A server reloaded during a turn never saw its before hook. Enqueuing
        // under the anonymous key would miss the matching named after hook.
        const live = (await withDeadline(() => paseo.agents.ref(agent.id).refresh()))?.agent;
        const current = live?.activeTurn?.turnId;
        if (!current || live.id !== agent.id || live.workspaceId !== agent.workspaceId ||
            activeTurns.has(agent.id) || signal?.aborted) {
          return { isError: true, text: "Could not verify the active turn. The visual was not queued." };
        }
        turnId = current;
      }
      const result = visualQueue.enqueue(agent.id, card, turnId);
      if (!result.accepted) {
        return { isError: true, text: `Visual queue rejected this card (${result.reason}).` };
      }
      const { id: rowId, title } = card;
      return {
        text: `Queued interactive visual card "${title}" (id: ${rowId}) for publication after this turn completes. No inline file marker is needed.`,
        structuredContent: { id: rowId, title },
      };
    },
  });
}

async function appendVisualCard(paseo: PaseoApi, agentId: string, card: PendingVisualCard): Promise<void> {
  await paseo.agents.ref(agentId).timeline.append({
    type: "plugin",
    id: card.id,
    kind: visualReplyKind,
    version: visualReplyVersion,
    data: {
      id: card.id,
      title: card.title,
      ...(card.subtitle ? { subtitle: card.subtitle } : {}),
      html: card.html,
      ...(typeof card.height === "number" ? { height: card.height } : {}),
    },
  });
}

function createParentHistoryTools(
  parentAgentId: string, childId: string, workspaceId: string, defaultSinceSeq: number, locale: ForkLocale,
) {
  const denied = { isError: true, text: "Parent conversation unavailable in this workspace." };
  const allowed = (paseo: PaseoApi, agent: PluginHookAgent) =>
    agent.id === childId && agent.workspaceId === workspaceId && agent.parentAgentId === parentAgentId &&
    readSideChatSourceId(agent.metadata) === parentAgentId &&
    verifiedParent(paseo, parentAgentId, childId, workspaceId, agent);

  const readParentHistoryTool = defineAgentTool({
    name: "read_parent_history",
    title: "Read Parent History",
    description:
      "Read verbatim messages/tool summaries from the parent chat by keyword or seq range.",
    input: z.object({
      query: z.string().max(200).optional().describe("Keyword filter"),
      fromSeq: z.number().int().nonnegative().optional().describe("Min seq"),
      toSeq: z.number().int().nonnegative().optional().describe("Max seq"),
      limit: z.number().int().min(1).max(30).optional().describe("Max entries (default 12)"),
    }),
    async execute(input, { paseo, agent }) {
      if (!await allowed(paseo, agent)) return denied;
      const { entries, ...coverage } = await fetchParentTimelineEntries(
        paseo, parentAgentId, input.fromSeq ?? input.toSeq ?? defaultSinceSeq, "history",
      );
      const text = searchParentHistoryEntries(entries, { ...input, ...coverage, locale });
      return coverage.readError && !entries.length ? { isError: true, text } : { text };
    },
  });

  const getParentLatestUpdatesTool = defineAgentTool({
    name: "get_parent_latest_updates",
    title: "Get Parent Updates",
    description:
      "Fetch new parent chat messages/tool activity added after forking.",
    input: z.object({
      sinceSeq: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Strictly after seq (default: fork point)"),
    }),
    async execute(input, { paseo, agent }) {
      if (!await allowed(paseo, agent)) return denied;
      const since = input.sinceSeq ?? defaultSinceSeq;
      const { entries, ...coverage } = await fetchParentTimelineEntries(paseo, parentAgentId, since, "updates");
      const text = formatParentUpdatesSince(entries, since, 16, locale, coverage);
      return { text };
    },
  });

  return [readParentHistoryTool, getParentLatestUpdatesTool];
}

async function withDeadline<T>(
  read: () => Promise<T>, timeoutMs = 1500, cancellations?: Set<() => void>,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    const deadline = new Promise<null>(resolve => {
      cancel = () => resolve(null);
      cancellations?.add(cancel);
      timer = setTimeout(cancel, timeoutMs);
    });
    return await Promise.race([read(), deadline]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (cancel) cancellations?.delete(cancel);
  }
}

type CiteReply = { text: string; seqId: number };

function createCiteSearch() {
  const cache = new Map<string, {
    timer: ReturnType<typeof setTimeout>;
    replies: Promise<CiteReply[] | null>;
  }>();
  const waiting = new Set<{ expiresAt: number; start(): void; cancel(): void }>();
  const cancellations = new Set<() => void>();
  const leaseMs = 1500;
  const read = <T>(operation: () => Promise<T>) => withDeadline(operation, leaseMs, cancellations);
  const slots = 4;
  const capacity = 60;
  let active = 0;
  let disposed = false;

  async function fetchReplies(paseo: PaseoApi, agent: PaseoAgent) {
    active++;
    try {
      // Each issued SDK read gets a full lease, even if its caller spent most
      // of its deadline waiting. A late SDK settlement cannot release it twice.
      const timeline = await read(() => paseo.agents.ref(agent.id).timeline.refetch({
        direction: "tail", projection: "projected", limit: 12,
      }));
      if (!timeline || timeline.error || disposed ||
          (timeline.agentId && timeline.agentId !== agent.id) ||
          (timeline.agent && (timeline.agent.id !== agent.id || timeline.agent.workspaceId !== agent.workspaceId ||
            timeline.agent.archivedAt || isCompanionHelperAgent(timeline.agent)))) {
        return null;
      }
      return timeline.entries.flatMap(({ item, seqEnd }, i) => {
        const text = item.type === "assistant_message" && typeof item.text === "string" ? item.text.trim() : "";
        return text ? [{ text, seqId: seqEnd ?? i }] : [];
      }).reverse();
    } finally {
      active--;
      // The slot timer and queued deadlines can fire in the same tick.
      // Skip expired callers even if their timer callbacks have not run yet.
      for (const next of waiting) {
        waiting.delete(next);
        if (disposed || next.expiresAt <= Date.now()) {
          next.cancel();
          continue;
        }
        next.start();
        break;
      }
    }
  }

  // Bound the backlog as well as the active leases. Waiting time counts
  // against the picker's deadline, never against the SDK slot's own lease.
  async function readTimeline(paseo: PaseoApi, agent: PaseoAgent) {
    if (active < slots) return fetchReplies(paseo, agent);
    if (waiting.size >= capacity) return null;
    return new Promise<CiteReply[] | null>(resolve => {
      const finish = (rows: CiteReply[] | null) => {
        clearTimeout(timer);
        waiting.delete(waiter);
        resolve(rows);
      };
      const cancel = () => finish(null);
      const waiter = {
        expiresAt: Date.now() + leaseMs,
        start: () => { void fetchReplies(paseo, agent).then(finish, cancel); },
        cancel,
      };
      const timer = setTimeout(cancel, leaseMs);
      waiting.add(waiter);
    });
  }

  function evict(key: string) {
    clearTimeout(cache.get(key)?.timer);
    cache.delete(key);
  }

  function recentReplies(paseo: PaseoApi, agent: PaseoAgent) {
    if (disposed) return null;
    const key = JSON.stringify([agent.workspaceId, agent.id, agent.updatedAt]);
    const cached = cache.get(key);
    if (cached) return cached.replies;
    const replies = readTimeline(paseo, agent);
    if (cache.size >= capacity) evict(cache.keys().next().value!);
    cache.set(key, { timer: setTimeout(() => evict(key), 5000), replies });
    void replies.then(rows => {
      if (!rows && cache.get(key)?.replies === replies) evict(key);
    });
    return replies;
  }

  return {
    clear() {
      disposed = true;
      for (const waiter of waiting) waiter.cancel();
      for (const cancel of cancellations) cancel();
      cancellations.clear();
      for (const key of cache.keys()) evict(key);
    },
    async search({ query, workspaceId }: z.output<typeof citeSearchRpc.input>, { paseo }: { paseo: PaseoApi }) {
      if (disposed || typeof workspaceId !== "string" || !workspaceId.trim()) return { items: [] };
      const needle = query.trim().toLowerCase();
      const list = await read(() => paseo.agents.list({
        filter: { workspaceId, includeArchived: false, includeBackground: false, includeInternal: false },
        page: { limit: 15 },
      }));
      const agents = (list?.entries ?? []).map(entry => entry.agent).filter(agent =>
        agent.workspaceId === workspaceId && !agent.archivedAt && !isCompanionHelperAgent(agent),
      );
      const items: z.output<typeof citeSearchRpc.output>["items"] = [];
      let next = 0;
      async function worker() {
        while (!disposed && next < agents.length) {
          const index = next++;
          const agent = agents[index];
          const replies = await recentReplies(paseo, agent);
          const title = agent.title?.trim();
          const match = replies?.find(row => !needle || row.text.toLowerCase().includes(needle) ||
            title?.toLowerCase().includes(needle));
          if (!match) continue;
          const { text, seqId } = match;
          const firstLine = Array.from(text.split(/\r?\n/, 1)[0].trim());
          const quoted = Array.from(text).slice(0, 1400).join("").split(/\r?\n/).map(line => `> ${line}`).join("\n");
          items[index] = {
            id: `cite-${agent.id}-${seqId}`,
            identifier: "Quote",
            title: firstLine.slice(0, 56).join("") + (firstLine.length > 56 ? "…" : ""),
            ...(title ? { subtitle: title } : {}),
            // SDK attachment items require a URL even for a text-only quote.
            url: `https://paseo.local/companion/cite/${encodeURIComponent(agent.id)}/${seqId}`,
            resourceType: "quote",
            text: title ? `${title}\n\n${quoted}` : quoted,
          };
        }
      }
      await Promise.all(Array.from({ length: Math.min(slots, agents.length) }, worker));
      return { items: disposed ? [] : items.filter(Boolean).slice(0, 10) };
    },
  };
}

function extractServerPaseo(server: PluginServerContext): PaseoApi | null {
  const candidate = (server as { readonly paseo?: unknown }).paseo;
  if (
    candidate &&
    typeof candidate === "object" &&
    "agents" in candidate &&
    candidate.agents &&
    typeof (candidate.agents as { readonly ref?: unknown }).ref === "function"
  ) {
    return candidate as PaseoApi;
  }
  return null;
}

export default function contribute(server: PluginServerContext) {
  const serverPaseo = extractServerPaseo(server);
  const pendingVisuals = createPendingVisualQueue({ persist: true });
  const activeTurns = new Map<string, string>();
  const renderVisualTool = createRenderVisualTool(pendingVisuals, activeTurns);
  const recoveredVisualAgents = new Set<string>(pendingVisuals.pendingAgentIds());
  const recoveringVisualAgents = new Set<string>();
  let visualRepliesEnabled = true;
  let disposed = false;

  const flushAgentVisuals = async (agentId: string, paseo: PaseoApi, turnId?: string) => {
    await pendingVisuals.flush(
      agentId,
      (card) => appendVisualCard(paseo, agentId, card),
      (card, error, disposition) => {
        console.error(`[paseo-prism] ${disposition}: Failed to append visual card ${card.id} for ${agentId}:`, error);
      },
      { turnId },
    );
    if (!pendingVisuals.peek(agentId).length) {
      recoveredVisualAgents.delete(agentId);
    }
  };

  const readRecentVisualCards = async (
    paseo: PaseoApi,
    agentId: string,
  ): Promise<Map<string, { title?: string; html?: string }>> => {
    const existing = new Map<string, { title?: string; html?: string }>();
    const timeline = paseo.agents.ref(agentId)?.timeline;
    if (!timeline || typeof timeline.refetch !== "function") return existing;
    const page = await withDeadline(
      () => timeline.refetch({ direction: "tail", projection: "projected", limit: 20 }),
      2000,
    );
    if (!page || page.error || !Array.isArray(page.entries)) return existing;
    for (const entry of page.entries) {
      const item = entry?.item as {
        type?: string;
        kind?: string;
        id?: string;
        data?: { title?: string; html?: string };
      } | undefined;
      if (item?.type === "plugin" && item.kind === visualReplyKind && typeof item.id === "string") {
        existing.set(item.id, { title: item.data?.title, html: item.data?.html });
      }
    }
    return existing;
  };

  const flushRecoveredVisuals = async (agentId: string, paseo: PaseoApi, turnId?: string) => {
    const existing = await readRecentVisualCards(paseo, agentId);
    if (disposed) return;
    await pendingVisuals.flush(
      agentId,
      async (card) => {
        const prev = existing.get(card.id);
        if (prev && prev.title === card.title && prev.html === card.html) return;
        await appendVisualCard(paseo, agentId, card);
      },
      (card, error, disposition) => {
        console.error(`[paseo-prism] ${disposition}: Failed to recover visual card ${card.id} for ${agentId}:`, error);
      },
      { turnId },
    );
    if (!pendingVisuals.peek(agentId).length) {
      recoveredVisualAgents.delete(agentId);
    }
  };

  const recoverVisualsForAgent = async (agentId: string, paseo: PaseoApi) => {
    if (disposed || !recoveredVisualAgents.has(agentId) || recoveringVisualAgents.has(agentId)) return;
    if (!pendingVisuals.peek(agentId).length) {
      recoveredVisualAgents.delete(agentId);
      return;
    }
    recoveringVisualAgents.add(agentId);
    try {
      const live = (await withDeadline(() => paseo.agents.ref(agentId).refresh(), 2000))?.agent;
      if (disposed || !live) return;
      if (live.archivedAt) {
        pendingVisuals.clear(agentId);
        recoveredVisualAgents.delete(agentId);
        return;
      }
      const liveTurnId = live.activeTurn?.turnId ?? activeTurns.get(agentId);
      const isRunning = live.status === "running" || live.status === "initializing" || Boolean(liveTurnId);
      if (isRunning) {
        const staleTurns = new Set<string>();
        for (const item of pendingVisuals.peekEntries(agentId)) {
          if (item.turnId !== undefined && item.turnId !== liveTurnId) {
            staleTurns.add(item.turnId);
          }
        }
        for (const staleTurnId of staleTurns) {
          if (disposed) return;
          await flushRecoveredVisuals(agentId, paseo, staleTurnId);
        }
        if (!pendingVisuals.peek(agentId).length) {
          recoveredVisualAgents.delete(agentId);
        }
        return;
      }
      await flushRecoveredVisuals(agentId, paseo);
    } finally {
      recoveringVisualAgents.delete(agentId);
    }
  };

  const scheduleVisualRecovery = (paseo: PaseoApi) => {
    if (disposed || recoveredVisualAgents.size === 0) return;
    const effectivePaseo = serverPaseo ?? paseo;
    for (const agentId of [...recoveredVisualAgents]) {
      void recoverVisualsForAgent(agentId, effectivePaseo).catch((error) => {
        console.error(`[paseo-prism] visual recovery failed for ${agentId}:`, error);
      });
    }
  };

  if (serverPaseo && recoveredVisualAgents.size > 0) {
    scheduleVisualRecovery(serverPaseo);
  }

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    scheduleVisualRecovery(paseo);
    if (request.purpose === "history") return;

    const tools = [...request.tools];
    const canTools = request.capabilities?.tools !== false;
    const disabledTools = new Set(request.capabilities?.disabledTools ?? []);
    const parentAgentId = readSideChatSourceId(request.metadata);
    const isLegacyReviewer =
      typeof request.metadata[reviewSourceKey] === "string" &&
      request.metadata[reviewSourceKey].trim().length > 0;
    const isNonInteractiveBackground = Boolean(request.background) && !parentAgentId;
    const requestLabels = (request as { labels?: Readonly<Record<string, string>> }).labels;
    const nestedMatterMetadata = request.metadata.matter;
    const nestedMatterRole =
      nestedMatterMetadata &&
      typeof nestedMatterMetadata === "object" &&
      !Array.isArray(nestedMatterMetadata)
        ? (nestedMatterMetadata as Record<string, unknown>).role
        : undefined;
    const isWorkerSubagent =
      requestLabels?.["matter.role"]?.trim().toLowerCase() === "worker" ||
      (typeof request.metadata["matter.role"] === "string" &&
        request.metadata["matter.role"].trim().toLowerCase() === "worker") ||
      (typeof nestedMatterRole === "string" && nestedMatterRole.trim().toLowerCase() === "worker");
    const visualAllowed =
      visualRepliesEnabled &&
      !isLegacyReviewer &&
      !isNonInteractiveBackground &&
      !isWorkerSubagent &&
      canTools &&
      !disabledTools.has(renderVisualTool.name);
    if (visualAllowed && !tools.some(tool => tool.name === renderVisualTool.name)) {
      tools.push(renderVisualTool);
    }

    let appendSystemPrompt = request.appendSystemPrompt ? [...request.appendSystemPrompt] : [];
    let patchedMetadata: Readonly<Record<string, unknown>> | undefined;
    if (
      visualAllowed &&
      request.capabilities?.appendSystemPrompt &&
      !appendSystemPrompt.some((part) => part.includes("render_visual"))
    ) {
      appendSystemPrompt = [...appendSystemPrompt, VISUAL_DESIGN_PROMPT_HINT];
    }

    const parent = parentAgentId && !isLegacyReviewer
      ? await verifiedParent(paseo, parentAgentId, request.agentId, request.workspaceId, request)
      : null;
    if (parentAgentId && parent && request.workspaceId) {
      try {
        const locale = request.metadata[sideChatLocaleKey] === "en" ? "en" : "zh-CN";
        const rawForkSeq = request.metadata[forkSeqKey];
        const forkUpToSeq =
          typeof rawForkSeq === "number" && Number.isSafeInteger(rawForkSeq) && rawForkSeq >= 0 ? rawForkSeq : null;
        if (rawForkSeq != null && forkUpToSeq === null) throw new Error("Invalid fork cursor");
        const rawQuote = request.metadata[forkQuoteKey];
        const quote = typeof rawQuote === "string" && rawQuote.trim() ? rawQuote.trim() : null;

        const [{ entries, ...coverage }, branchOut, statusOut] = await Promise.all([
          fetchParentTimelineEntries(paseo, parentAgentId, forkUpToSeq),
          runGit(request.cwd, ["rev-parse", "--abbrev-ref", "HEAD"], 4_000),
          runGit(request.cwd, ["status", "--short"], 4_000),
        ]);

        const forkResult = buildThreePartForkContext(entries, {
          ...coverage,
          parentTitle: parent.title ?? null,
          forkUpToSeq,
          quote,
          branch: branchOut?.trim() || null,
          gitStatus: statusOut?.trim() || null,
          locale,
        });

        if (rawForkSeq == null && forkResult.maxSeq > 0) {
          // Await fork cursor persistence with a bounded deadline so normal opens commit synchronously
          // while hosts that serialize writes behind agent.open.before never deadlock.
          await persistForkCursorBounded(paseo, request.agentId, forkResult.maxSeq);
          patchedMetadata = { ...request.metadata, [forkSeqKey]: forkResult.maxSeq };
        }

        if (request.capabilities.appendSystemPrompt && forkResult.systemPrompt) {
          appendSystemPrompt = [...appendSystemPrompt, forkResult.systemPrompt];
        }

        if (canTools) {
          const parentTools = createParentHistoryTools(
            parentAgentId, request.agentId, request.workspaceId, forkUpToSeq ?? forkResult.maxSeq, locale,
          );
          for (const t of parentTools) {
            if (!disabledTools.has(t.name) && !tools.some((existing) => existing.name === t.name)) {
              tools.push(t);
            }
          }
        }
      } catch {
        // Never block side chat opening if parent fetch fails.
      }
    }

    return {
      ...request,
      ...(patchedMetadata ? { metadata: patchedMetadata as typeof request.metadata } : {}),
      tools,
      ...(appendSystemPrompt.length > 0 ? { appendSystemPrompt } : {}),
    };
  });

  // RPC: Publish inline visual card into timeline (#5).
  server.handle(publishVisualRpc, async (input, { paseo }) => {
    scheduleVisualRecovery(paseo);
    const card = visualCard(input);
    const error = visualPayloadError(card);
    if (error) throw new Error(error);
    await appendVisualCard(paseo, input.agentId, card);
    pendingVisuals.discardRetries(input.agentId, card.id);
    return { ok: true, id: card.id };
  });

  const cite = createCiteSearch();
  server.handle(citeSearchRpc, async (input, context) => {
    scheduleVisualRecovery(context.paseo);
    return cite.search(input, context);
  });

  const cleanupMatterBoard = registerMatterBoardServer(server, undefined, undefined, {
    onPaseoAvailable: scheduleVisualRecovery,
    onOrchestrationSettingsChange: (nextSettings) => {
      visualRepliesEnabled = nextSettings.enableVisualReplies !== false;
    },
    onTurnBefore: async ({ agent, turnId }, { paseo }) => {
      if (disposed) return;
      activeTurns.set(agent.id, turnId ?? anonymousTurn);
      scheduleVisualRecovery(paseo);
      if (!readSideChatSourceId(agent.metadata)) return;
      const hasCustomTitle =
        typeof agent.metadata[asideTitleKey] === "string" && agent.metadata[asideTitleKey].trim().length > 0;
      const alreadyMarked = agent.metadata[asideHasMessagesKey] === true;
      if (hasCustomTitle && alreadyMarked) return;

      try {
        const patch: Record<string, string | boolean> = {};
        if (!alreadyMarked) {
          patch[asideHasMessagesKey] = true;
        }
        if (!hasCustomTitle && isGenericAsideTitle(agent.title)) {
          const tl = await paseo.agents
            .ref(agent.id)
            .timeline.refetch({ direction: "tail", projection: "projected", limit: 20 })
            .catch(() => null);
          const firstUser = tl?.entries.find(
            (entry) => entry.item.type === "user_message" && typeof entry.item.text === "string" && entry.item.text.trim(),
          );
          const rawText = firstUser && firstUser.item.type === "user_message" ? firstUser.item.text : "";
          const derived = rawText ? deriveAdaptiveAsideTitle(rawText, 24) : null;
          if (derived) {
            patch[asideTitleKey] = derived;
          }
        }
        if (!disposed && Object.keys(patch).length > 0) {
          await paseo.agents.ref(agent.id).setMetadata(patch);
        }
      } catch {
        // Never block a user's turn if auto-titling fails.
      }
    },
    onTurnAfter: async ({ agent, turnId, outcome }, { paseo }) => {
      if (disposed) return;
      const id = turnId ?? anonymousTurn;
      if (activeTurns.get(agent.id) === id) activeTurns.delete(agent.id);
      if (outcome?.kind === "canceled" || outcome?.kind === "failed") {
        pendingVisuals.discardTurn(agent.id, id);
        if (!pendingVisuals.peek(agent.id).length) recoveredVisualAgents.delete(agent.id);
        return;
      }
      await flushAgentVisuals(agent.id, paseo, id);
      scheduleVisualRecovery(paseo);
    },
    // SDK 0.22.1 only exposes agent.archive.after. Close is the last flush opportunity.
    onCloseAfter: async ({ agent }, { paseo }) => {
      if (disposed) return;
      activeTurns.delete(agent.id);
      await flushAgentVisuals(agent.id, paseo);
      scheduleVisualRecovery(paseo);
    },
    onArchiveAfter: ({ agent }) => {
      if (disposed) return;
      activeTurns.delete(agent.id);
      pendingVisuals.clear(agent.id);
      recoveredVisualAgents.delete(agent.id);
    },
  });

  return async () => {
    disposed = true;
    removeOpenHook();
    cite.clear();
    await cleanupMatterBoard();
    activeTurns.clear();
    recoveredVisualAgents.clear();
    await pendingVisuals.dispose();
  };
}
