import { useEffect, useState } from "react";
import { getPaseoClient, type PluginHostSummary } from "@getpaseo/plugin/client";
import {
  extractWorkspaceRuntime,
  type RawWorkspaceLike,
  type WorkspaceRuntimeExtras,
} from "./runtime-parser";

export {
  extractWorkspaceRuntime,
  type WorkspaceChecksSummary,
  type WorkspacePrSummary,
  type WorkspaceRuntimeExtras,
  type WorkspaceServiceSummary,
} from "./runtime-parser";

function isSameWorkspaceRuntime(
  a: WorkspaceRuntimeExtras | undefined,
  b: WorkspaceRuntimeExtras,
): boolean {
  if (!a) return false;
  return (
    a.waitingOn === b.waitingOn &&
    a.heartbeatCount === b.heartbeatCount &&
    a.pr?.number === b.pr?.number &&
    a.pr?.url === b.pr?.url &&
    a.pr?.state === b.pr?.state &&
    a.pr?.isMerged === b.pr?.isMerged &&
    a.pr?.isDraft === b.pr?.isDraft &&
    a.checks?.status === b.checks?.status &&
    a.checks?.failedCount === b.checks?.failedCount &&
    a.checks?.pendingCount === b.checks?.pendingCount &&
    a.checks?.passedCount === b.checks?.passedCount &&
    a.checks?.totalCount === b.checks?.totalCount &&
    a.services?.firstPort === b.services?.firstPort &&
    a.services?.firstName === b.services?.firstName &&
    a.services?.totalCount === b.services?.totalCount &&
    a.services?.runningCount === b.services?.runningCount
  );
}

/**
 * Live multi-host subscription to Paseo daemon `workspaces.list()` so the plugin sidebar
 * renders native PR, CI checks, services, waitingOn, and heartbeatCount in real time.
 */
export function useWorkspaceRuntimeMap(
  hosts: readonly PluginHostSummary[],
): Readonly<Record<string, WorkspaceRuntimeExtras>> {
  const [map, setMap] = useState<Record<string, WorkspaceRuntimeExtras>>({});
  const onlineHostKey = hosts
    .filter((h) => h.status === "online")
    .map((h) => h.serverId)
    .sort()
    .join(",");

  useEffect(() => {
    const serverIds = onlineHostKey ? onlineHostKey.split(",") : [];
    if (serverIds.length === 0) {
      setMap((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }

    let cancelled = false;
    const unsubs: (() => void)[] = [];

    for (const hostId of serverIds) {
      let api: ReturnType<typeof getPaseoClient>;
      try {
        api = getPaseoClient(hostId);
      } catch {
        continue;
      }

      const upsert = (raw: RawWorkspaceLike) => {
        if (cancelled || !raw?.id) return;
        const extras = extractWorkspaceRuntime(raw);
        const key = `${hostId}:${raw.id}`;
        setMap((prev) => (isSameWorkspaceRuntime(prev[key], extras) ? prev : { ...prev, [key]: extras }));
      };

      const unsub = api.workspaces.subscribe((update: any) => {
        if (cancelled) return;
        if (update?.kind === "upsert" && update.workspace) {
          upsert(update.workspace);
        } else if (update?.kind === "remove" && typeof update.workspaceId === "string") {
          const key = `${hostId}:${update.workspaceId}`;
          setMap((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }
      });
      unsubs.push(unsub);

      void api.workspaces
        .list({ includeBackground: true })
        .then((res) => {
          if (cancelled || !res?.entries) return;
          setMap((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const entry of res.entries) {
              const key = `${hostId}:${entry.id}`;
              const extras = extractWorkspaceRuntime(entry as unknown as RawWorkspaceLike);
              if (!isSameWorkspaceRuntime(prev[key], extras)) {
                next[key] = extras;
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      for (const fn of unsubs) {
        try {
          fn();
        } catch {
          // ignore teardown errors
        }
      }
    };
  }, [onlineHostKey]);

  return map;
}
