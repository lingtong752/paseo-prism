import type { PluginWorkspaceLayout } from "@getpaseo/plugin/client";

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
): void {
  const state = layout.get();
  const explorerPaneIds = new Set(
    state.panes.filter((pane) => pane.kind === "explorer").map((pane) => pane.id),
  );
  const existingInExplorer = state.tabs.find(
    (tab) =>
      tab.panelId === "paseo/agent" &&
      tab.params.agentId === agentId &&
      tab.paneId !== null &&
      explorerPaneIds.has(tab.paneId),
  );

  if (existingInExplorer) {
    try {
      layout.move(existingInExplorer.id, { type: "focused" });
      layout.focus(existingInExplorer.id);
      return;
    } catch {
      // Fall through to standard open if the pane topology changed mid-call.
    }
  }

  layout.open(
    { panelId: "paseo/agent", params: { agentId } },
    { placement: { type: "focused" }, intent: "reveal" },
  );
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
