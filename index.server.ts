import { defineAgentTool, execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "./server/paseo-types.ts";
import { z } from "zod";
import {
  citeSearchRpc,
  forkQuoteKey,
  forkSeqKey,
  legacySideChatSourceKey,
  maxVisualHtmlBytes,
  publishReviewCardRpc,
  publishVisualRpc,
  reviewResultKind,
  reviewResultVersion,
  sideChatLocaleKey,
  sideChatSourceKey,
  visualReplyKind,
  visualReplyVersion,
  workspaceDiffRpc,
} from "./shared/contracts.ts";
import {
  buildThreePartForkContext,
  formatParentUpdatesSince,
  searchParentHistoryEntries,
  type ForkLocale,
  type TimelineEntryLike,
} from "./server/fork-context.ts";
import {
  asideHasMessagesKey,
  asideTitleKey,
  deriveAdaptiveAsideTitle,
  isGenericAsideTitle,
} from "./shared/aside-title.ts";
import { registerMatterBoardServer } from "./server/matter/register.ts";

const MAX_DIFF_CHARS = 36_000;

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}\n... [diff truncated]`, truncated: true };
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

async function detectBaseRef(cwd: string, currentBranch: string | null): Promise<string | null> {
  const originHead = await runGit(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  const candidates = [
    originHead?.trim() || null,
    "origin/main",
    "main",
    "origin/master",
    "master",
  ].filter((ref): ref is string => Boolean(ref));

  for (const ref of candidates) {
    if (currentBranch && (ref === currentBranch || ref === `origin/${currentBranch}`)) {
      continue;
    }
    const verified = await runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    if (verified?.trim()) return ref;
  }

  const prev = await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD~1"]);
  return prev?.trim() ? "HEAD~1" : null;
}

async function fetchParentTimelineEntries(
  paseo: PaseoApi,
  parentAgentId: string,
  maxPages = 5,
): Promise<TimelineEntryLike[]> {
  const handle = paseo.agents.ref(parentAgentId);
  let collected: TimelineEntryLike[] = [];
  let cursor: { epoch: string; seq: number } | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const res = await handle.timeline.refetch(
      page === 0
        ? { direction: "tail", projection: "projected", limit: 50 }
        : { direction: "before", cursor, projection: "projected", limit: 50 },
    );
    if (res.error) break;
    collected = page === 0 ? [...res.entries] : [...res.entries, ...collected];
    if (!res.hasOlder || !res.startCursor) break;
    cursor = res.startCursor;
  }

  return collected;
}

function readSideChatSourceId(metadata: Readonly<Record<string, unknown>>): string | null {
  const current = metadata[sideChatSourceKey];
  if (typeof current === "string" && current.trim()) return current.trim();
  const legacy = metadata[legacySideChatSourceKey];
  if (typeof legacy === "string" && legacy.trim()) return legacy.trim();
  return null;
}

const renderVisualTool = defineAgentTool({
  name: "render_visual",
  title: "Render Interactive Visual Card",
  description: [
    "Render an interactive HTML/SVG/CSS visual card (chart, architecture diagram, comparison table, or UI mockup) inline inside the user's Paseo chat timeline.",
    "Use self-contained HTML without external CDN links.",
    "Prefer Paseo theme CSS variables so the card automatically adapts to light and dark mode:",
    "--paseo-bg, --paseo-surface, --paseo-surface-2, --paseo-text, --paseo-muted, --paseo-border, --paseo-accent, --paseo-accent-fg, --paseo-success, --paseo-warning, --paseo-danger.",
  ].join(" "),
  input: z.object({
    title: z.string().min(1).max(160).describe("Short title shown in the visual card header"),
    subtitle: z.string().max(240).optional().describe("Optional one-line subtitle"),
    html: z
      .string()
      .min(1)
      .max(maxVisualHtmlBytes)
      .describe("Self-contained HTML/CSS/SVG/JS fragment (<= 46 KB, no external URLs)"),
    height: z.number().int().min(100).max(900).optional().describe("Optional initial height in pixels"),
    id: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe("Optional stable ID; reusing an ID updates the existing card in place"),
  }),
  async execute(input, { agent, paseo }) {
    if (byteLength(input.html) > maxVisualHtmlBytes) {
      return {
        isError: true,
        text: `HTML payload exceeds ${maxVisualHtmlBytes} bytes limit. Simplify the markup and retry.`,
      };
    }

    const rowId = input.id?.trim() || `visual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    await paseo.agents.ref(agent.id).timeline.append({
      type: "plugin",
      id: rowId,
      kind: visualReplyKind,
      version: visualReplyVersion,
      data: {
        title: input.title.trim(),
        ...(input.subtitle?.trim() ? { subtitle: input.subtitle.trim() } : {}),
        html: input.html,
        ...(typeof input.height === "number" ? { height: input.height } : {}),
      },
    });

    return {
      text: `Rendered inline visual card "${input.title.trim()}" (id: ${rowId}).`,
      structuredContent: { id: rowId, title: input.title.trim() },
    };
  },
});

function createParentHistoryTools(parentAgentId: string, defaultSinceSeq: number, locale: ForkLocale) {
  const readParentHistoryTool = defineAgentTool({
    name: "read_parent_history",
    title: "Read Parent Conversation History",
    description:
      "Retrieve verbatim messages or tool summaries from the parent main conversation by keyword query or seq range (useful when earlier turns were omitted from the initial fork summary).",
    input: z.object({
      query: z.string().max(200).optional().describe("Optional keyword to filter parent messages"),
      fromSeq: z.number().int().nonnegative().optional().describe("Optional minimum seq number"),
      toSeq: z.number().int().nonnegative().optional().describe("Optional maximum seq number"),
      limit: z.number().int().min(1).max(30).optional().describe("Max entries to return (default 12)"),
    }),
    async execute(input, { paseo }) {
      const entries = await fetchParentTimelineEntries(paseo, parentAgentId, 6);
      const text = searchParentHistoryEntries(entries, { ...input, locale });
      return { text };
    },
  });

  const getParentLatestUpdatesTool = defineAgentTool({
    name: "get_parent_latest_updates",
    title: "Get Latest Parent Conversation Updates",
    description:
      "Fetch new messages or tool activity added to the parent main conversation after this side chat forked.",
    input: z.object({
      sinceSeq: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Fetch entries strictly after this seq (defaults to fork point)"),
    }),
    async execute(input, { paseo }) {
      const entries = await fetchParentTimelineEntries(paseo, parentAgentId, 3);
      const since = typeof input.sinceSeq === "number" ? input.sinceSeq : defaultSinceSeq;
      const text = formatParentUpdatesSince(entries, since, undefined, locale);
      return { text };
    },
  });

  return [readParentHistoryTool, getParentLatestUpdatesTool];
}

export default function contribute(server: PluginServerContext) {
  // Inject render_visual globally, plus 48K three-part fork context + parent history tools for side chats.
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.purpose === "history") return;

    const tools = [...request.tools];
    const canTools = request.capabilities?.tools !== false;
    const disabledTools = new Set(request.capabilities?.disabledTools ?? []);
    if (
      canTools &&
      !disabledTools.has(renderVisualTool.name) &&
      !tools.some((tool) => tool.name === renderVisualTool.name)
    ) {
      tools.push(renderVisualTool);
    }

    const parentAgentId = readSideChatSourceId(request.metadata);
    let appendSystemPrompt = request.appendSystemPrompt ? [...request.appendSystemPrompt] : [];

    if (parentAgentId) {
      try {
        const locale = request.metadata[sideChatLocaleKey] === "en" ? "en" : "zh-CN";
        const rawForkSeq = request.metadata[forkSeqKey];
        const forkUpToSeq =
          typeof rawForkSeq === "number" && Number.isFinite(rawForkSeq) ? rawForkSeq : null;
        const rawQuote = request.metadata[forkQuoteKey];
        const quote = typeof rawQuote === "string" && rawQuote.trim() ? rawQuote.trim() : null;

        const [parentRefresh, entries, branchOut, statusOut] = await Promise.all([
          paseo.agents.ref(parentAgentId).refresh().catch(() => null),
          fetchParentTimelineEntries(paseo, parentAgentId, 5).catch(() => [] as TimelineEntryLike[]),
          runGit(request.cwd, ["rev-parse", "--abbrev-ref", "HEAD"], 4_000),
          runGit(request.cwd, ["status", "--short"], 4_000),
        ]);

        const forkResult = buildThreePartForkContext(entries, {
          parentTitle: parentRefresh?.agent?.title ?? null,
          forkUpToSeq,
          quote,
          branch: branchOut?.trim() || null,
          gitStatus: statusOut?.trim() || null,
          locale,
        });

        if (request.capabilities.appendSystemPrompt && forkResult.systemPrompt) {
          appendSystemPrompt = [...appendSystemPrompt, forkResult.systemPrompt];
        }

        if (canTools) {
          const parentTools = createParentHistoryTools(parentAgentId, forkResult.maxSeq, locale);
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
      tools,
      ...(appendSystemPrompt.length > 0 ? { appendSystemPrompt } : {}),
    };
  });

  // Auto-derive a concise semantic title from the user's first side-chat message.
  const removeTurnBeforeHook = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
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
      if (Object.keys(patch).length > 0) {
        await paseo.agents.ref(agent.id).setMetadata(patch);
      }
    } catch {
      // Never block a user's turn if auto-titling fails.
    }
  });

  // RPC: Fetch uncommitted or full-branch Git diff for independent AI Code Review (#3).
  server.handle(workspaceDiffRpc, async ({ workspaceId, scope }, { paseo }) => {
    const workspace = await paseo.workspaces.ref(workspaceId).refresh();
    const cwd = workspace?.workspaceDirectory ?? "";
    const insideRepo = cwd ? await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]) : null;
    if (insideRepo?.trim() !== "true") {
      return {
        cwd,
        branch: null,
        baseRef: null,
        scope,
        isGitRepo: false,
        ...(!cwd && { workspaceMissing: true }),
        stat: "",
        diff: "",
        fileCount: 0,
        truncated: false,
      };
    }

    const branchOut = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = branchOut?.trim() || null;
    const statusOut = (await runGit(cwd, ["status", "--short"])) ?? "";
    const statusLines = statusOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    let baseRef: string | null = null;
    let rawDiff: string | null = null;
    let rawStat: string | null = null;
    let fileCount = statusLines.length;

    if (scope === "branch") {
      baseRef = await detectBaseRef(cwd, branch);
      if (baseRef) {
        const mergeBase = (await runGit(cwd, ["merge-base", baseRef, "HEAD"]))?.trim() || baseRef;
        rawDiff = await runGit(cwd, ["diff", mergeBase, "--no-color", "--unified=3"]);
        rawStat = await runGit(cwd, ["diff", mergeBase, "--stat", "--no-color"]);
        const nameOnly = (await runGit(cwd, ["diff", mergeBase, "--name-only"])) ?? "";
        const changedNames = nameOnly
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        fileCount = Math.max(changedNames.length, statusLines.length);
      }
    }

    if (rawDiff === null) {
      rawDiff = await runGit(cwd, ["diff", "HEAD", "--no-color", "--unified=3"]);
      rawStat = await runGit(cwd, ["diff", "HEAD", "--stat", "--no-color"]);
      if (rawDiff === null) {
        rawDiff = (await runGit(cwd, ["diff", "--no-color", "--unified=3"])) ?? "";
        rawStat = (await runGit(cwd, ["diff", "--stat", "--no-color"])) ?? "";
      }
    }

    const untracked = statusLines.filter((line) => line.startsWith("?? ")).map((line) => line.slice(3).trim());
    let combinedDiff = rawDiff;
    if (untracked.length > 0) {
      const untrackedBlock = `\n# Untracked files (${untracked.length}):\n${untracked.map((f) => `- ${f}`).join("\n")}\n`;
      combinedDiff = combinedDiff ? `${combinedDiff}\n${untrackedBlock}` : untrackedBlock;
    }

    const { text: boundedDiff, truncated } = truncateText(combinedDiff.trim(), MAX_DIFF_CHARS);
    const stat = (rawStat?.trim() || statusLines.join("\n")).trim();

    return {
      cwd,
      branch,
      baseRef,
      scope,
      isGitRepo: true,
      stat,
      diff: boundedDiff,
      fileCount,
      truncated,
    };
  });

  // RPC: Publish or in-place update an inline AI Review card inside the main agent timeline.
  server.handle(publishReviewCardRpc, async (input, { paseo }) => {
    await paseo.agents.ref(input.agentId).timeline.append({
      type: "plugin",
      id: input.id,
      kind: reviewResultKind,
      version: reviewResultVersion,
      data: input.data,
    });
    return { ok: true, id: input.id };
  });

  // RPC: Publish inline visual card into timeline (#5).
  server.handle(publishVisualRpc, async (input, { paseo }) => {
    if (byteLength(input.html) > maxVisualHtmlBytes) {
      throw new Error(`HTML payload exceeds ${maxVisualHtmlBytes} bytes.`);
    }
    const rowId = input.id?.trim() || `visual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    await paseo.agents.ref(input.agentId).timeline.append({
      type: "plugin",
      id: rowId,
      kind: visualReplyKind,
      version: visualReplyVersion,
      data: {
        title: input.title.trim(),
        ...(input.subtitle?.trim() ? { subtitle: input.subtitle.trim() } : {}),
        html: input.html,
        ...(typeof input.height === "number" ? { height: input.height } : {}),
      },
    });
    return { ok: true, id: rowId };
  });

  // RPC: Backing search for `cite` attachment source (allows picking recent assistant replies from `+` menu too).
  server.handle(citeSearchRpc, async ({ query }, { paseo }) => {
    const needle = query.trim().toLowerCase();
    const listRes = await paseo.agents.list({ page: { limit: 15 } }).catch(() => null);
    const agents = (listRes?.entries ?? []).map((entry) => entry.agent);
    const items: z.output<typeof citeSearchRpc.output>["items"] = [];

    for (const agent of agents) {
      if (agent.archivedAt || agent.background) continue;
      if (items.length >= 10) break;
      const timeline = await paseo.agents
        .ref(agent.id)
        .timeline.refetch({ direction: "tail", projection: "projected", limit: 12 })
        .catch(() => null);
      if (!timeline || timeline.error) continue;
      for (let i = timeline.entries.length - 1; i >= 0; i -= 1) {
        const entry = timeline.entries[i];
        if (entry.item.type !== "assistant_message") continue;
        const text = entry.item.text?.trim();
        if (!text) continue;
        const agentTitle = agent.title?.trim();
        if (needle && !text.toLowerCase().includes(needle) && !agentTitle?.toLowerCase().includes(needle)) {
          continue;
        }
        const firstLine = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? text;
        const preview = Array.from(firstLine).slice(0, 56).join("");
        const quoted = Array.from(text).slice(0, 1400).join("");
        const seqId = entry.seqEnd ?? i;
        items.push({
          id: `cite-${agent.id}-${seqId}`,
          identifier: "Quote",
          title: preview + (firstLine.length > 56 ? "…" : ""),
          ...(agentTitle ? { subtitle: agentTitle } : {}),
          url: `https://paseo.local/companion/cite/${encodeURIComponent(agent.id)}/${seqId}`,
          resourceType: "quote",
          text: `${agentTitle ? `${agentTitle}\n\n` : ""}${quoted
            .split(/\r?\n/)
            .map((line) => `> ${line}`)
            .join("\n")}`,
        });
        break;
      }
    }

    return { items };
  });

  const cleanupMatterBoard = registerMatterBoardServer(server);

  return async () => {
    removeOpenHook();
    removeTurnBeforeHook();
    await cleanupMatterBoard();
  };
}
