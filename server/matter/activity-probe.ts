import { completionDigest } from "../../shared/matter-summary.ts";
import { isAgentRunning } from "./board-engine.ts";
import type { PaseoAgent, PaseoApi } from "../paseo-types.ts";
import type { MatterGeneratedMessage } from "../../shared/matter-contracts";

export interface LiveActivity {
  readonly text: string;
  readonly message?: MatterGeneratedMessage;
}

export interface ProbedActivity {
  readonly turnId: string | null;
  readonly activity: LiveActivity | null;
  readonly fetchedAt: number;
}

const PROBE_TTL_MS = 5_000;
const MAX_CONCURRENT_PROBES = 4;

function collapseLine(raw: string, maxChars = 96): string {
  const oneLine = raw
    .replace(/```[\s\S]*?```/g, "…")
    .replace(/\s+/g, " ")
    .trim();
  if (!oneLine) return "";
  const chars = Array.from(oneLine);
  return chars.length <= maxChars ? oneLine : `${chars.slice(0, maxChars - 1).join("")}…`;
}

function summarizeToolCall(item: Record<string, unknown>): LiveActivity {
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
      const command = collapseLine(input.command, 78);
      return { text: `运行 ${command}`, message: { key: "activityRun", values: { command } } };
    }
    if (typeof input.path === "string" && input.path.trim()) {
      const shortPath = input.path.split("/").slice(-2).join("/");
      if (/edit|write/i.test(name)) {
        return { text: `编辑 ${shortPath}`, message: { key: "activityEdit", values: { path: shortPath } } };
      }
      if (/read/i.test(name)) {
        return { text: `读取 ${shortPath}`, message: { key: "activityRead", values: { path: shortPath } } };
      }
      return { text: `${name} ${shortPath}`, message: { key: "activityFile", values: { tool: name, path: shortPath } } };
    }
    if (typeof input.query === "string" && input.query.trim()) {
      const query = collapseLine(input.query, 68);
      return { text: `搜索 ${query}`, message: { key: "activitySearch", values: { query } } };
    }
    if (typeof input.prompt === "string" && input.prompt.trim()) {
      const prompt = collapseLine(input.prompt, 68);
      return { text: `派发 ${prompt}`, message: { key: "activityDelegate", values: { prompt } } };
    }
  }

  return { text: `执行 ${name}`, message: { key: "activityTool", values: { tool: name } } };
}

/**
 * Pure extractor: turns the latest projected timeline entries of a running subagent
 * into a concise T3-style 1-line live activity string (tool command or latest reply line).
 */
export function extractLiveActivityFromEntries(
  entries: readonly { turnId?: string | null; item?: object }[],
  turnId?: string | null,
): LiveActivity | null {
  if (turnId === null) return null;
  const expected = turnId ?? entries.at(-1)?.turnId;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item as Record<string, unknown> | undefined;
    if (item?.type === "user_message" || entries[i]?.turnId !== expected) break;
    if (!item || typeof item !== "object") continue;
    const type = item.type;
    if (type === "tool_call") {
      return summarizeToolCall(item);
    }
    if (type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      const line = collapseLine(item.text, 92);
      if (line) return { text: line };
    }
  }
  return null;
}

// Read only the final reply in this turn. The legacy excerpt field carries
// the same concise text so older clients also avoid rendering raw Markdown.
export function extractCompletionConclusion(
  entries: readonly { turnId?: string | null; item?: object }[],
  turnId?: string | null,
): { headline: string; excerpt: string } | null {
  if (turnId === null) return null;
  const expected = turnId ?? entries.at(-1)?.turnId;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item as Record<string, unknown> | undefined;
    if (item?.type === "user_message" || entries[i]?.turnId !== expected) break;
    if (!item || typeof item !== "object") continue;
    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      const headline = completionDigest(item.text);
      return headline ? { headline, excerpt: headline } : null;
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
  private readonly inFlight = new Map<string, Promise<ProbedActivity>>();

  dropWorkspace(workspaceId: string): void {
    this.cacheByWorkspace.delete(workspaceId);
  }

  async collectForRunningAgents(
    paseo: PaseoApi,
    workspaceId: string,
    agents: readonly PaseoAgent[],
    nowMs?: number,
  ): Promise<ReadonlyMap<string, LiveActivity>> {
    const running = agents.filter(isAgentRunning);
    const keyOf = (a: PaseoAgent) => JSON.stringify([workspaceId, a.id, a.activeTurn?.turnId ?? null]);
    const active = new Set(running.map(keyOf));
    const cache = this.cacheByWorkspace.get(workspaceId) ?? new Map<string, ProbedActivity>();
    for (const key of cache.keys()) if (!active.has(key)) cache.delete(key);
    if (!running.length) {
      this.dropWorkspace(workspaceId);
      return new Map();
    }
    this.cacheByWorkspace.set(workspaceId, cache);

    const out = new Map<string, LiveActivity>();
    const probe = async (agent: PaseoAgent) => {
      const turnId = agent.activeTurn?.turnId ?? null;
      const key = keyOf(agent);
      const prior = cache.get(key);
      if (prior && (nowMs ?? Date.now()) - prior.fetchedAt < PROBE_TTL_MS) {
        if (prior.activity) out.set(agent.id, prior.activity);
        return;
      }
      // An older turn may still be settling while callers switch between snapshots.
      let pending = this.inFlight.get(key);
      if (!pending) {
        pending = Promise.resolve().then(async () => {
          let activity: LiveActivity | null = null;
          try {
            const res = await paseo.agents.ref(agent.id).timeline.refetch({
              direction: "tail", projection: "projected", limit: 4,
            });
            if (!res.error) activity = extractLiveActivityFromEntries(res.entries, turnId);
          } catch {
            // Cache a short negative result on failure too.
          }
          const result = { turnId, activity, fetchedAt: nowMs ?? Date.now() };
          cache.set(key, result);
          return result;
        }).finally(() => this.inFlight.delete(key));
        this.inFlight.set(key, pending);
      }
      const result = await pending;
      if (result.activity) out.set(agent.id, result.activity);
    };
    for (let i = 0; i < running.length; i += MAX_CONCURRENT_PROBES) {
      await Promise.all(running.slice(i, i + MAX_CONCURRENT_PROBES).map(probe));
    }
    return out;
  }
}
