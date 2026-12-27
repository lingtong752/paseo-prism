import { useEffect, useState } from "react";

export type SharedSecondClockListener = (nowMs: number) => void;

export interface SharedSecondClock {
  subscribe(listener: SharedSecondClockListener): () => void;
  getSubscriberCount(): number;
  isRunning(): boolean;
}

interface SubscriptionEntry {
  readonly listener: SharedSecondClockListener;
}

export const SHARED_SECOND_CLOCK_INTERVAL_MS = 1000;

export function createSharedSecondClock(
  intervalMs = SHARED_SECOND_CLOCK_INTERVAL_MS,
): SharedSecondClock {
  const entries = new Set<SubscriptionEntry>();
  let timer: ReturnType<typeof setInterval> | undefined;

  function stopTimer() {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function startTimer() {
    if (timer !== undefined) return;
    timer = setInterval(() => {
      const now = Date.now();
      for (const entry of Array.from(entries)) {
        try {
          entry.listener(now);
        } catch {
          // Keep other subscribers ticking if a listener throws.
        }
      }
    }, intervalMs);
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
  }

  return {
    subscribe(listener) {
      const entry: SubscriptionEntry = { listener };
      entries.add(entry);
      if (entries.size === 1) {
        startTimer();
      }
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        entries.delete(entry);
        if (entries.size === 0) {
          stopTimer();
        }
      };
    },
    getSubscriberCount() {
      return entries.size;
    },
    isRunning() {
      return timer !== undefined;
    },
  };
}

const defaultSharedSecondClock = createSharedSecondClock();

export function subscribeSharedSecondClock(listener: SharedSecondClockListener): () => void {
  return defaultSharedSecondClock.subscribe(listener);
}

export function getSharedSecondClockStats(): { subscribers: number; running: boolean } {
  return {
    subscribers: defaultSharedSecondClock.getSubscriberCount(),
    running: defaultSharedSecondClock.isRunning(),
  };
}

export function useSharedSecondClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    return subscribeSharedSecondClock(setNow);
  }, [active]);

  return active ? now : Date.now();
}
