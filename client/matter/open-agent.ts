import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";

const DEFAULT_OPEN_AGENT_TIMEOUT_MS = 4000;

const MAIN_PREFERRED_LINK_PANELS = new Set([
  "paseo/file",
  "paseo/diff",
  "paseo/commit-diff",
  "paseo/browser",
]);

interface RedirectorEntry {
  refs: number;
  unsubscribe: () => void;
}

const redirectorRegistry = new Map<string, RedirectorEntry>();

export interface OpenMatterAgentOptions {
  readonly hideExplorer?: boolean;
}

export interface OpenMatterAgentFromClientInput {
  readonly targetAgentId: string;
  readonly targetWorkspaceId: string;
  readonly currentWorkspaceId: string;
  readonly hideExplorer?: boolean;
  readonly onError?: () => void;
  readonly timeoutMs?: number;
}

export interface OpenMatterAgentFromClientResult {
  readonly ok: boolean;
  readonly fallbackUsed: boolean;
}

/**
 * Opens a matter / subagent conversation in the workspace's focused main pane
 * (Plan A: Main Pane Tab) so the right-side Matter Board stays visible.
 *
 * If the target agent tab was previously opened inside the right Explorer
 * (e.g. from an older plugin version), it is moved into the main pane and
 * focused instead of covering the board.
 */
export function openMatterAgentInMainPane(
  layout: PluginWorkspaceLayout,
  agentId: string,
  options?: OpenMatterAgentOptions,
): void {
  const hideExplorerIfRequested = () => {
    if (!options?.hideExplorer) return;
    try {
      layout.explorer?.hide?.();
    } catch {
      // Ignore if Explorer is already closed or unavailable.
    }
  };
  const state = layout.get();
  const explorerPaneIds = new Set(
    state.panes.filter((pane) => pane.kind === "explorer").map((pane) => pane.id),
  );
  const mainPaneIds = new Set(
    state.panes.filter((pane) => pane.kind === "main").map((pane) => pane.id),
  );
  const existingInExplorer = state.tabs.find(
    (tab) =>
      tab.panelId === "paseo/agent" &&
      tab.params.agentId === agentId &&
      tab.paneId !== null &&
      (explorerPaneIds.has(tab.paneId) || (mainPaneIds.size > 0 && !mainPaneIds.has(tab.paneId))),
  );

  if (existingInExplorer) {
    try {
      layout.move(existingInExplorer.id, { type: "focused" });
      layout.focus(existingInExplorer.id);
      hideExplorerIfRequested();
      return;
    } catch {
      // Fall through to standard open if the pane topology changed mid-call.
    }
  }

  layout.open(
    { panelId: "paseo/agent", params: { agentId } },
    { placement: { type: "focused" }, intent: "reveal" },
  );
  hideExplorerIfRequested();
}

/**
 * Safely opens a matter / subagent conversation via `client`, supporting both same-workspace
 * and cross-workspace navigation without throwing when the target workspace is unhydrated
 * or archived.
 */
export function openMatterAgentFromClient(
  client: Pick<PluginClientContext, "workspaceLayout"> & {
    readonly composers?: PluginClientContext["composers"];
  },
  input: OpenMatterAgentFromClientInput,
): OpenMatterAgentFromClientResult {
  const { targetAgentId, targetWorkspaceId, currentWorkspaceId, hideExplorer, onError, timeoutMs } = input;
  const openOptions = hideExplorer === undefined ? undefined : { hideExplorer };
  const isCrossWorkspace = targetWorkspaceId !== currentWorkspaceId;
  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_OPEN_AGENT_TIMEOUT_MS;
  let errorNotified = false;
  const notifyError = () => {
    if (errorNotified) return;
    errorNotified = true;
    try {
      onError?.();
    } catch {
      // Never let error callbacks break navigation callers.
    }
  };

  let layoutOpened = false;
  if (targetWorkspaceId) {
    try {
      const targetLayout = client.workspaceLayout(targetWorkspaceId);
      if (openOptions) {
        openMatterAgentInMainPane(targetLayout, targetAgentId, openOptions);
      } else {
        openMatterAgentInMainPane(targetLayout, targetAgentId);
      }
      layoutOpened = true;
    } catch {
      // Swallow unhydrated or archived workspace layout errors.
    }
  }

  if (!isCrossWorkspace) {
    if (!layoutOpened) {
      notifyError();
    }
    return { ok: layoutOpened, fallbackUsed: false };
  }

  if (hideExplorer && currentWorkspaceId) {
    try {
      client.workspaceLayout(currentWorkspaceId)?.explorer?.hide?.();
    } catch {
      // Ignore if the originating workspace layout is unavailable.
    }
  }

  let fallbackUsed = false;
  try {
    const composer = client.composers?.({ agentId: targetAgentId })?.[0];
    if (composer && typeof composer.focus === "function") {
      const result = composer.focus();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const clearTimer = () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
        };
        if (onError) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            clearTimer();
            notifyError();
          }, effectiveTimeoutMs);
          (timer as { unref?: () => void }).unref?.();
        }
        void Promise.resolve(result).then(
          () => {
            settled = true;
            clearTimer();
          },
          () => {
            if (settled) return;
            settled = true;
            clearTimer();
            notifyError();
          },
        );
      }
      fallbackUsed = true;
    }
  } catch {
    // Swallow missing/archived composer errors so cross-workspace clicks never crash.
  }

  if (!layoutOpened && !fallbackUsed) {
    notifyError();
  }
  return { ok: layoutOpened || fallbackUsed, fallbackUsed };
}

/**
 * Watches a workspace's layout and automatically moves newly opened code/diff/browser
 * tabs out of the right Explorer sidebar into the focused main pane.
 *
 * Why: Paseo's `open-beside.ts` routes links clicked inside a tab to that tab's own
 * `parentPane` when `openInSidePane` is off. Because side chats live in the Explorer
 * sidebar, clicking a file link inside a side chat opens `paseo/file` inside Explorer
 * and covers the side chat. Only newly created tabs are relocated so manual drag-to-Explorer
 * is never fought.
 */
export function installExplorerLinkRedirector(layout: PluginWorkspaceLayout): () => void {
  const knownTabIds = new Set<string>(layout.get().tabs.map((tab) => tab.id));
  let relocating = false;

  return layout.subscribe(() => {
    if (relocating) return;
    const state = layout.get();
    const explorerPaneIds = new Set(
      state.panes.filter((pane) => pane.kind === "explorer").map((pane) => pane.id),
    );
    const toMove = state.tabs.filter(
      (tab) =>
        !knownTabIds.has(tab.id) &&
        tab.paneId !== null &&
        explorerPaneIds.has(tab.paneId) &&
        MAIN_PREFERRED_LINK_PANELS.has(tab.panelId),
    );

    // Sync known ids before calling move/focus to prevent re-entrancy loops and keep
    // already-known tabs eligible for manual dragging into Explorer later.
    knownTabIds.clear();
    for (const tab of state.tabs) {
      knownTabIds.add(tab.id);
    }

    if (toMove.length === 0) return;

    relocating = true;
    try {
      for (const tab of toMove) {
        try {
          layout.move(tab.id, { type: "focused" });
          layout.focus(tab.id);
        } catch {
          // Ignore if the tab was closed or cannot live in the focused pane.
        }
      }
    } finally {
      relocating = false;
    }
  });
}

/**
 * Ref-counted per-workspace wrapper so multiple mounted pills/panels share a single
 * layout subscription.
 */
export function attachExplorerLinkRedirector(layout: PluginWorkspaceLayout): () => void {
  const key = layout.workspaceId;
  const existing = redirectorRegistry.get(key);
  if (existing) {
    existing.refs += 1;
  } else {
    redirectorRegistry.set(key, {
      refs: 1,
      unsubscribe: installExplorerLinkRedirector(layout),
    });
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = redirectorRegistry.get(key);
    if (!current) return;
    current.refs -= 1;
    if (current.refs <= 0) {
      redirectorRegistry.delete(key);
      current.unsubscribe();
    }
  };
}
