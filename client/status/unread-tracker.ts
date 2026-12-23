import { useSyncExternalStore } from "react";

// Tracks unread completion for background side chats (which Paseo excludes from native attention).
const prevStatusMap = new Map<string, string>();
const unreadSet = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version += 1;
  for (const listener of listeners) listener();
}

export function observeSideChatStatus(agentId: string, status: string, isCurrentlyVisible: boolean) {
  const prev = prevStatusMap.get(agentId);
  prevStatusMap.set(agentId, status);

  if (isCurrentlyVisible) {
    if (unreadSet.delete(agentId)) emit();
    return;
  }

  if ((prev === "running" || prev === "initializing") && status === "idle") {
    if (!unreadSet.has(agentId)) {
      unreadSet.add(agentId);
      emit();
    }
  } else if (status === "running" || status === "initializing" || status === "closed") {
    if (unreadSet.delete(agentId)) emit();
  }
}

export function markSideChatViewed(agentId: string) {
  if (unreadSet.delete(agentId)) emit();
}

export function isSideChatUnread(agentId: string): boolean {
  return unreadSet.has(agentId);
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
