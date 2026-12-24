import type { usePaseo } from "@getpaseo/plugin/client";
import { extractSubtaskTimelineState, type TimelineEntry } from "./execution-panel-model.ts";

type AgentHandle = ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>;
export type TaskState = ReturnType<typeof extractSubtaskTimelineState>;

// Subscribe before reading the tail. Replay events received during the request
// with that page, and invalidate in-flight reads on history changes/unmount.
export function observeSubtasks(timeline: AgentHandle["timeline"], publish: (state: TaskState) => void) {
  let disposed = false;
  let revision = 0;
  let epoch: string | undefined;
  let state = extractSubtaskTimelineState([], null, 0);
  let buffer: TimelineEntry[] | null = [];
  let unsubscribe: ReturnType<typeof timeline.subscribe> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1000;
  let isRetired: (seq?: number) => boolean = () => false;

  function receive(entry: TimelineEntry) {
    if (buffer) buffer.push(entry);
    else if ((entry.epoch == null || entry.epoch === epoch) && !isRetired(entry.seqEnd)) apply([entry]);
  }

  function apply(entries: TimelineEntry[], reset = false) {
    state = extractSubtaskTimelineState(entries, reset ? null : state.tracker, Date.now());
    publish(state);
  }

  async function latestTurn(token: number) {
    try {
      const page = await timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true, projection: "projected" });
      if (!page.error && !page.staleCursor) return page;
    } catch {
      // Older hosts reject wholeTurns. Use their ordinary projected cursor API.
    }
    if (disposed || token !== revision) throw new Error("obsolete timeline");
    return timeline.refetch({ direction: "tail", projection: "projected", limit: 60 });
  }

  async function sync(reset = false) {
    if (disposed) return;
    const token = ++revision;
    if (reset) apply([], true);
    buffer = reset ? [] : buffer ?? [];
    try {
      const page = await latestTurn(token);
      if (disposed || token !== revision) return;
      if (page.error || page.staleCursor) throw new Error("tail unavailable");
      const pages = [page];
      const ranges = [...(page.retirements ?? [])];
      const retired = (seq?: number) => seq != null &&
        ranges.some(r => seq >= r.retireFromSeq && seq < r.seq);
      let oldest = page;
      // Some hosts silently ignore wholeTurns. A todo alone is not a boundary.
      while (oldest.hasOlder && !oldest.entries.some(e =>
        e.item.type === "user_message" && !retired(e.seqEnd))) {
        const cursor = oldest.startCursor;
        if (!cursor || cursor.epoch !== page.epoch) throw new Error("invalid timeline cursor");
        const older = await timeline.refetch({ direction: "before", cursor, projection: "projected", limit: 60 });
        if (disposed || token !== revision) return;
        if (older.error || older.epoch !== page.epoch || older.staleCursor ||
            (older.hasOlder && (!older.startCursor || older.startCursor.seq >= cursor.seq))) {
          throw new Error("incomplete timeline");
        }
        pages.push(older);
        ranges.push(...(older.retirements ?? []));
        oldest = older;
      }
      const replaced = epoch !== undefined && epoch !== page.epoch;
      // A retired start can invalidate the elapsed time even if the last
      // completion survived. Rebuild from the full turn when ranges overlap.
      const invalid = ranges.some(r => state.tracker.seq == null || r.retireFromSeq <= state.tracker.seq);
      const belongs = (entry: TimelineEntry) =>
        (entry.epoch == null || entry.epoch === page.epoch) && !retired(entry.seqEnd);
      const entries = pages.reverse().flatMap(p => p.entries).filter(belongs);
      const live = buffer.filter(entry => belongs(entry) && (!replaced || entry.epoch === page.epoch) &&
        (!ranges.length || entry.seqEnd != null));
      epoch = page.epoch;
      isRetired = retired;
      buffer = null;
      apply([...entries, ...live], replaced || invalid);
      if (unsubscribe) {
        clearTimeout(retry);
        retry = undefined;
        backoff = 1000;
      }
    } catch {
      if (disposed || token !== revision) return;
      // Keep the entire buffer until a complete history can validate epoch and retirements.
      scheduleRetry();
    }
  }

  function scheduleRetry() {
    if (disposed || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      if (unsubscribe) void sync();
      else connect();
    }, backoff);
    backoff = Math.min(30000, backoff * 2);
  }

  function connect() {
    function failed() {
      if (disposed) return;
      buffer ??= [];
      unsubscribe?.();
      unsubscribe = undefined;
      // History is still useful if only live observation failed.
      if (revision === 0) void sync();
      scheduleRetry();
    }
    try {
      const subscription = timeline.subscribe(message => {
        if (disposed) return;
        const { event } = message;
        switch (event.type) {
          case "timeline":
          case "turn_started":
            if ("timestamp" in message) {
              const item = event.type === "timeline" ? event.item : null;
              const relevant = item?.type === "todo" || item?.type === "user_message";
              if (!relevant && (!event.turnId || (!buffer && event.turnId === state.tracker.turnId))) break;
              // Keep turn markers, never retain streamed assistant or tool payloads.
              receive({
                timestamp: message.timestamp, item: relevant ? item : { type: "turn_started" },
                seqEnd: message.seq, epoch: message.epoch, turnId: event.turnId,
              });
            }
            break;
          case "replacement":
          case "rewind":
            epoch = event.epoch;
            void sync(true);
            break;
          case "subscription_restored":
            void sync();
            break;
          case "error":
            failed();
        }
      });
      unsubscribe = subscription;
      void subscription.ready.then(() => {
        if (unsubscribe === subscription) void sync();
      }, () => {
        if (unsubscribe === subscription) failed();
      });
    } catch {
      failed();
    }
  }

  connect();
  return () => {
    disposed = true;
    clearTimeout(retry);
    unsubscribe?.();
  };
}

type TailPage = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;

// Sample on activity notifications, never on a timer alone. Overlapping requests
// coalesce and a pending approval can request a fresher view than a progress label.
export function createChildSampler(read: () => Promise<TailPage>, publish: (page: TailPage) => void) {
  let lastRead = -Infinity;
  let disposed = false;
  let reading = false;
  let queued = false;
  let queuedApproval = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function request(approval = false) {
    if (disposed) return;
    if (reading) {
      queued = true;
      queuedApproval ||= approval;
      return;
    }
    const delay = lastRead + (approval ? 2000 : 15000) - Date.now();
    if (timer && !approval) return;
    clearTimeout(timer);
    if (delay > 0) {
      timer = setTimeout(() => { timer = undefined; request(approval); }, delay);
      return;
    }
    timer = undefined;
    reading = true;
    lastRead = Date.now();
    void sample();
  }

  async function sample() {
    try {
      const page = await read();
      if (!disposed && !page.error) publish(page);
    } catch {
      // Board and agent state are independent of this optional sample.
    } finally {
      reading = false;
      if (queued) {
        const refreshApproval = queuedApproval;
        queued = queuedApproval = false;
        request(refreshApproval);
      }
    }
  }

  return {
    request,
    dispose() { disposed = true; clearTimeout(timer); },
  };
}
