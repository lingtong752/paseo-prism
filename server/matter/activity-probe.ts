import type { PaseoAgent, PaseoApi } from "@getpaseo/client";

export interface ProbedActivity {
  readonly text: string;
  readonly fetchedAt: number;
}

const PROBE_TTL_MS = 5_000;
const MAX_CONCURRENT_PROBES = 4;

function collapseLine(raw: string, maxChars = 96): string {
  const oneLine = raw
    .replace(/```[\s\S]*?```/g, "[代码块]")
    .replace(/\s+/g, " ")
    .trim();
  if (!oneLine) return "";
  const chars = Array.from(oneLine);
  return chars.length <= maxChars ? oneLine : `${chars.slice(0, maxChars - 1).join("")}…`;
}

function summarizeToolCall(item: Record<string, unknown>): string | null {
  const name =
    (typeof item.name === "string" && item.name.trim()) ||
    (typeof item.toolName === "string" && item.toolName.trim()) ||
    "tool";
  const input =
    (item.input && typeof item.input === "object" ? (item.input as Record<string, unknown>) : null) ??
    (item.arguments && typeof item.arguments === "object"
      ? (item.arguments as Record<string, unknown>)
      : null);

  if (input) {
    if (typeof input.command === "string" && input.command.trim()) {
      return `运行 ${collapseLine(input.command, 78)}`;
    }
    if (typeof input.path === "string" && input.path.trim()) {
      const shortPath = input.path.split("/").slice(-2).join("/");
      const verb = /edit|write/i.test(name) ? "编辑" : /read/i.test(name) ? "读取" : name;
      return `${verb} ${shortPath}`;
    }
    if (typeof input.query === "string" && input.query.trim()) {
      return `搜索 ${collapseLine(input.query, 68)}`;
    }
    if (typeof input.prompt === "string" && input.prompt.trim()) {
      return `派发 ${collapseLine(input.prompt, 68)}`;
    }
  }

  return `执行 ${name}`;
}

/**
 * Pure extractor: turns the latest projected timeline entries of a running subagent
 * into a concise T3-style 1-line live activity string (tool command or latest reply line).
 */
export function extractLiveActivityFromEntries(
  entries: readonly { item?: Record<string, unknown> }[],
): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item;
    if (!item || typeof item !== "object") continue;
    const type = item.type;
    if (type === "tool_call") {
      const summary = summarizeToolCall(item);
      if (summary) return summary;
    }
    if (type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      const line = collapseLine(item.text, 92);
      if (line) return line;
    }
  }
  return null;
}

function cleanMarkdownInline(raw: string): string {
  return raw
    .replace(/^#+\s*/, "")
    .replace(/^>\s*/, "")
    .replace(/^(?:[-*+]|\d+\.)\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,，。；;!?！？]|$)/g, "$1$2")
    .replace(/[:：]\s*$/, "")
    .trim();
}

/**
 * Pure extractor: pulls a concise conclusion summary & expandable excerpt from a subagent's
 * final assistant message for the parent chat's inline completion card.
 */
export function extractCompletionConclusion(
  entries: readonly { item?: Record<string, unknown> }[],
): { headline: string; excerpt: string } | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item;
    if (!item || typeof item !== "object") continue;
    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      const raw = item.text.trim();
      const meaningfulLines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("```"))
        .map(cleanMarkdownInline)
        .filter((l) => l.length > 0);
      const joinedHeadline =
        meaningfulLines.length >= 2 && meaningfulLines[0].length <= 12
          ? `${meaningfulLines[0]}：${meaningfulLines[1]}`
          : meaningfulLines[0] ?? cleanMarkdownInline(raw);
      const headline = collapseLine(joinedHeadline, 120).replace(/[:：]\s*$/, "").trim();
      const chars = Array.from(raw);
      const excerpt = chars.length <= 520 ? raw : `${chars.slice(0, 519).join("")}…`;
      if (headline) return { headline, excerpt };
    }
  }
  return null;
}

/**
 * Throttled per-agent cache that only probes currently `running` subagents (5s TTL).
 * Idle/finished/archived agents incur zero daemon calls.
 */
export class RunningActivityProbe {
  private readonly cacheByWorkspace = new Map<string, Map<string, ProbedActivity>>();

  dropWorkspace(workspaceId: string): void {
    this.cacheByWorkspace.delete(workspaceId);
  }

  async collectForRunningAgents(
    paseo: PaseoApi,
    workspaceId: string,
    agents: readonly PaseoAgent[],
    nowMs = Date.now(),
  ): Promise<ReadonlyMap<string, string>> {
    const running = agents.filter((a) => a.status === "running" || a.status === "initializing");
    const activeIds = new Set(running.map((a) => a.id));

    let cache = this.cacheByWorkspace.get(workspaceId);
    if (!cache) {
      if (running.length === 0) {
        return new Map();
      }
      cache = new Map<string, ProbedActivity>();
      this.cacheByWorkspace.set(workspaceId, cache);
    }

    // Prune cache entries for agents no longer running in this workspace only.
    for (const key of cache.keys()) {
      if (!activeIds.has(key)) cache.delete(key);
    }
    if (running.length === 0) {
      this.cacheByWorkspace.delete(workspaceId);
      return new Map();
    }

    const toFetch = running.filter((a) => {
      const cached = cache.get(a.id);
      return !cached || nowMs - cached.fetchedAt >= PROBE_TTL_MS;
    });

    // Bounded concurrency so large workspaces never flood the daemon.
    for (let i = 0; i < toFetch.length; i += MAX_CONCURRENT_PROBES) {
      const batch = toFetch.slice(i, i + MAX_CONCURRENT_PROBES);
      await Promise.all(
        batch.map(async (agent) => {
          try {
            const res = await paseo.agents.ref(agent.id).timeline.refetch({
              direction: "tail",
              projection: "projected",
              limit: 4,
            });
            const text = res.error ? null : extractLiveActivityFromEntries(res.entries as any);
            if (text) {
              cache.set(agent.id, { text, fetchedAt: nowMs });
            } else {
              cache.set(agent.id, { text: "", fetchedAt: nowMs });
            }
          } catch {
            cache.set(agent.id, { text: "", fetchedAt: nowMs });
          }
        }),
      );
    }

    const out = new Map<string, string>();
    for (const agent of running) {
      const text = cache.get(agent.id)?.text;
      if (text) out.set(agent.id, text);
    }
    return out;
  }
}
