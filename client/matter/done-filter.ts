import type { MatterCard } from "../../shared/matter-contracts";
import type { MatterTranslate } from "./messages";

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type MatterBoardSection = "active" | "done" | "archived";
export type MatterTimeRangePreset = "today" | "1d" | "7d" | "30d" | "custom" | "all";
export type MatterCustomRangeMode = "days" | "dates";
export type MatterTimeRangeError = "invalidDays" | "invalidStart" | "invalidEnd" | "invalidRange";

export interface MatterFilterState {
  query: string;
  preset: MatterTimeRangePreset;
  customMode: MatterCustomRangeMode;
  customDaysInput: string;
  startDateInput: string;
  endDateInput: string;
}

export interface ParsedTimeRange {
  /** Inclusive lower bound in ms since epoch, or null if unbounded below. */
  startMs: number | null;
  /** Inclusive upper bound in ms since epoch, or null if unbounded above. */
  endMs: number | null;
  error: MatterTimeRangeError | null;
}

export interface FilterMattersResult {
  items: MatterCard[];
  range: ParsedTimeRange;
  hasActiveFilter: boolean;
}

// Backward-compatible type aliases for done-filter consumers
export type DoneTimeRangePreset = MatterTimeRangePreset;
export type DoneCustomRangeMode = MatterCustomRangeMode;
export type DoneFilterState = MatterFilterState;
export type FilterDoneMattersResult = FilterMattersResult;

export function createDefaultMatterFilterState(): MatterFilterState {
  return {
    query: "",
    preset: "all",
    customMode: "days",
    customDaysInput: "7",
    startDateInput: "",
    endDateInput: "",
  };
}

export function createDefaultDoneFilterState(): DoneFilterState {
  return createDefaultMatterFilterState();
}

function firstValidTimestampMs(candidates: ReadonlyArray<string | null | undefined>): number | null {
  for (const iso of candidates) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms) && ms > 0) {
      return ms;
    }
  }
  return null;
}

/**
 * Resolve the timestamp anchor (in ms) for a matter card by board section:
 * - active:   lastActivityAt -> statusChangedAt -> createdAt
 * - done:     completedAt -> lastActivityAt -> createdAt
 * - archived: archivedAt -> completedAt -> lastActivityAt -> createdAt
 */
export function resolveMatterTimestampMs(
  matter: Pick<
    MatterCard,
    "archivedAt" | "completedAt" | "lastActivityAt" | "statusChangedAt" | "createdAt"
  >,
  section: MatterBoardSection,
): number | null {
  switch (section) {
    case "active":
      return firstValidTimestampMs([
        matter.lastActivityAt,
        matter.statusChangedAt,
        matter.createdAt,
      ]);
    case "done":
      return firstValidTimestampMs([
        matter.completedAt,
        matter.lastActivityAt,
        matter.createdAt,
      ]);
    case "archived":
      return firstValidTimestampMs([
        matter.archivedAt,
        matter.completedAt,
        matter.lastActivityAt,
        matter.createdAt,
      ]);
  }
}

/**
 * Resolve the completion timestamp (in ms) for a done matter card.
 * Priority: completedAt -> lastActivityAt -> createdAt.
 */
export function resolveDoneTimestampMs(
  matter: Pick<MatterCard, "completedAt" | "lastActivityAt" | "createdAt">,
): number | null {
  return firstValidTimestampMs([matter.completedAt, matter.lastActivityAt, matter.createdAt]);
}

/**
 * Parse a positive integer day count (>= 1, no upper limit).
 */
export function parseCustomDaysInput(raw: string): { days: number | null; error: "invalidDays" | null } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { days: null, error: "invalidDays" };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { days: null, error: "invalidDays" };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    return { days: null, error: "invalidDays" };
  }
  return { days: value, error: null };
}

/**
 * Parse a strict YYYY-MM-DD calendar date in local timezone into start-of-day or end-of-day ms.
 * Rejects impossible calendar dates such as 2026-02-30 or 2026-13-01.
 */
export function parseDateInputMs(raw: string, boundary: "start" | "end"): number | null {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const date =
    boundary === "start"
      ? new Date(year, month - 1, day, 0, 0, 0, 0)
      : new Date(year, month - 1, day, 23, 59, 59, 999);

  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }

  return date.getTime();
}

/**
 * Parse the time range section of MatterFilterState into [startMs, endMs] bounds and validation error.
 */
export function parseMatterTimeRange(state: MatterFilterState, nowMs: number): ParsedTimeRange {
  switch (state.preset) {
    case "all":
      return { startMs: null, endMs: null, error: null };
    case "today":
      return { startMs: new Date(nowMs).setHours(0, 0, 0, 0), endMs: nowMs, error: null };
    case "1d":
      return { startMs: nowMs - 1 * MS_PER_DAY, endMs: nowMs, error: null };
    case "7d":
      return { startMs: nowMs - 7 * MS_PER_DAY, endMs: nowMs, error: null };
    case "30d":
      return { startMs: nowMs - 30 * MS_PER_DAY, endMs: nowMs, error: null };
    case "custom": {
      if (state.customMode === "days") {
        const parsed = parseCustomDaysInput(state.customDaysInput);
        if (parsed.error !== null || parsed.days === null) {
          return { startMs: null, endMs: null, error: parsed.error };
        }
        return {
          startMs: nowMs - parsed.days * MS_PER_DAY,
          endMs: nowMs,
          error: null,
        };
      }

      const startRaw = state.startDateInput.trim();
      const endRaw = state.endDateInput.trim();

      if (startRaw.length === 0 && endRaw.length === 0) {
        return { startMs: null, endMs: null, error: null };
      }

      let startMs: number | null = null;
      let endMs: number | null = null;

      if (startRaw.length > 0) {
        startMs = parseDateInputMs(startRaw, "start");
        if (startMs === null) {
          return {
            startMs: null,
            endMs: null,
            error: "invalidStart",
          };
        }
      }

      if (endRaw.length > 0) {
        endMs = parseDateInputMs(endRaw, "end");
        if (endMs === null) {
          return {
            startMs: null,
            endMs: null,
            error: "invalidEnd",
          };
        }
      }

      if (startMs !== null && endMs !== null && endMs < startMs) {
        return {
          startMs: null,
          endMs: null,
          error: "invalidRange",
        };
      }

      return { startMs, endMs, error: null };
    }
  }
}

export function parseDoneTimeRange(state: DoneFilterState, nowMs: number): ParsedTimeRange {
  return parseMatterTimeRange(state, nowMs);
}

/**
 * Case-insensitive multi-token search across title, stage, summary, and optional needsUserReason.
 * Every whitespace-separated token must appear in the combined haystack.
 */
export function matchesMatterSearchQuery(
  matter: Pick<MatterCard, "title" | "stage" | "summary"> & {
    needsUserReason?: string | null;
  },
  rawQuery: string,
): boolean {
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) return true;

  const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;

  const haystack = `${matter.title}\n${matter.stage ?? ""}\n${matter.summary ?? ""}\n${
    matter.needsUserReason ?? ""
  }`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function matchesDoneSearchQuery(
  matter: Pick<MatterCard, "title" | "stage" | "summary"> & {
    needsUserReason?: string | null;
  },
  rawQuery: string,
): boolean {
  return matchesMatterSearchQuery(matter, rawQuery);
}

export function hasActiveMatterFilter(state: MatterFilterState): boolean {
  if (state.query.trim().length > 0) return true;
  if (state.preset !== "all") return true;
  return false;
}

export function hasActiveDoneFilter(state: DoneFilterState): boolean {
  return hasActiveMatterFilter(state);
}

/**
 * Compact label for the collapsible time filter trigger button.
 */
export function formatTimeFilterButtonLabel(state: MatterFilterState, t: MatterTranslate): string {
  switch (state.preset) {
    case "all":
      return t("all");
    case "today":
      return t("today");
    case "1d":
      return t("last24Hours");
    case "7d":
      return t("lastDays", { count: 7 });
    case "30d":
      return t("lastDays", { count: 30 });
    case "custom": {
      if (state.customMode === "days") {
        const parsed = parseCustomDaysInput(state.customDaysInput);
        return parsed.days !== null ? t("lastDays", { count: parsed.days }) : t("custom");
      }
      const hasStart = state.startDateInput.trim().length > 0;
      const hasEnd = state.endDateInput.trim().length > 0;
      return t(hasStart || hasEnd ? "dates" : "custom");
    }
  }
}

/**
 * Filter matters in a given board section ("active" | "done" | "archived") by search query and time range.
 * When custom range input is invalid, falls back safely (keeps query filtering, does not crash).
 */
export function filterMattersBySection(
  matters: readonly MatterCard[],
  section: MatterBoardSection,
  state: MatterFilterState,
  nowMs: number,
): FilterMattersResult {
  const range = parseMatterTimeRange(state, nowMs);
  const applyTimeRange = range.error === null && (range.startMs !== null || range.endMs !== null);

  const items = matters.filter((matter) => {
    if (!matchesMatterSearchQuery(matter, state.query)) {
      return false;
    }
    if (!applyTimeRange) {
      return true;
    }
    const ts = resolveMatterTimestampMs(matter, section);
    if (ts === null) return false;
    if (range.startMs !== null && ts < range.startMs) return false;
    if (range.endMs !== null && ts > range.endMs) return false;
    return true;
  });

  return {
    items,
    range,
    hasActiveFilter: hasActiveMatterFilter(state),
  };
}

/**
 * Filter done matters by search query and time range.
 * Kept as a backward-compatible wrapper around filterMattersBySection(..., "done", ...).
 */
export function filterDoneMatters(
  matters: readonly MatterCard[],
  state: DoneFilterState,
  nowMs: number,
): FilterDoneMattersResult {
  return filterMattersBySection(matters, "done", state, nowMs);
}
