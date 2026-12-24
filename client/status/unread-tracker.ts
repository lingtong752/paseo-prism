import { useEffect, useRef, useSyncExternalStore } from "react";
import type { AgentRef, PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";

// Tracks unread completion for background side chats (which Paseo excludes from native attention).
const prevStatusMap = new Map<string, string>();
const unreadSet = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version += 1;
  for (const listener of listeners) listener();
}

function keyOf(hostId: string, agentId: string) {
  return JSON.stringify([hostId, agentId]);
}

export function observeSideChatStatus(hostId: string, agentId: string, status: string, visible: boolean) {
  if (status === "closed" || status === "removed") {
    forgetSideChat(hostId, agentId);
    return;
  }
  const key = keyOf(hostId, agentId);
  const prev = prevStatusMap.get(key);
  prevStatusMap.set(key, status);
  if (visible || status === "running" || status === "initializing") {
    if (unreadSet.delete(key)) emit();
  } else if ((prev === "running" || prev === "initializing") && status === "idle" && !unreadSet.has(key)) {
    unreadSet.add(key);
    emit();
  }
}

export function markSideChatViewed(hostId: string, agentId: string) {
  if (unreadSet.delete(keyOf(hostId, agentId))) emit();
}

export function forgetSideChat(hostId: string, agentId: string) {
  const key = keyOf(hostId, agentId);
  prevStatusMap.delete(key);
  if (unreadSet.delete(key)) emit();
}

export function isSideChatUnread(hostId: string, agentId: string): boolean {
  return unreadSet.has(keyOf(hostId, agentId));
}

export function useSideChatUnreadVersion(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => version,
  );
}

export function explorerAgentId(state: PluginWorkspaceLayoutState): string | null {
  if (!state.explorer.visible) return null;
  const pane = state.panes.find((p) => p.kind === "explorer");
  if (!pane?.activeTabId) return null;
  const tab = state.tabs.find((item) => item.id === pane.activeTabId);
  return tab?.panelId === "paseo/agent" && typeof tab.params.agentId === "string" ? tab.params.agentId : null;
}

// The native badge and the custom sidebar may mount independently. Compare only
// complete collections within one scope, never just the currently visible rows.
export function useSideChatObservations(
  groups: readonly { status: string; items: readonly AgentRef[] }[],
  visibleHost?: string,
  visibleAgent?: string | null,
  enabled = true,
  collectionKey?: string,
) {
  const seen = useRef({ collectionKey, items: new Map<string, AgentRef>() });
  useEffect(() => {
    if (!enabled) return;
    const current = new Map<string, AgentRef>();
    for (const { status, items } of groups) {
      for (const ref of items) {
        current.set(keyOf(ref.hostId, ref.id), ref);
        const visible = ref.hostId === visibleHost && ref.id === visibleAgent;
        observeSideChatStatus(ref.hostId, ref.id, status === "unread" ? "idle" : status, visible);
      }
    }
    // Reusing the pill for a different parent does not close the old parent's chats.
    if (seen.current.collectionKey === collectionKey) {
      for (const [key, ref] of seen.current.items) {
        if (!current.has(key)) forgetSideChat(ref.hostId, ref.id);
      }
    }
    seen.current = { collectionKey, items: current };
  }, [groups, visibleHost, visibleAgent, enabled, collectionKey]);
}
