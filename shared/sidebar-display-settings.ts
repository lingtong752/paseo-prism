import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const runningEffectSchema = z.enum(["comet", "subtle", "breathe"]);
export type RunningEffectMode = z.output<typeof runningEffectSchema>;

export const sidebarDisplaySchema = z.object({
  groupMode: z.enum(["project", "host", "status", "none"]).default("project"),
  sortMode: z.enum(["created", "activity"]).default("created"),
  titleMode: z.enum(["title", "name"]).default("title"),
  hostFilter: z.string().default("all"),
  projFilter: z.string().default("all"),
  runningEffect: runningEffectSchema.default("comet"),
  showBackgroundWorkspaces: z.boolean().default(false),
  branch: z.boolean().default(false),
  project: z.boolean().default(false),
  host: z.boolean().default(true),
  pr: z.boolean().default(true),
  service: z.boolean().default(true),
  labels: z.boolean().default(true),
  waiting: z.boolean().default(true),
  heartbeat: z.boolean().default(true),
  checks: z.boolean().default(true),
  companionStatus: z.boolean().default(true),
  diffStat: z.boolean().default(false),
  lastActivity: z.boolean().default(true),
});

export type SidebarDisplayPrefs = z.output<typeof sidebarDisplaySchema>;
export const defaultSidebarDisplayPrefs: SidebarDisplayPrefs = sidebarDisplaySchema.parse({});

export type SidebarDisplayPreset = "compact" | "standard" | "full";
export type SidebarDisplayPresetFields = Omit<SidebarDisplayPrefs, "hostFilter" | "projFilter">;

const SIDEBAR_DISPLAY_PRESET_KEYS = [
  "groupMode",
  "sortMode",
  "titleMode",
  "runningEffect",
  "showBackgroundWorkspaces",
  "branch",
  "project",
  "host",
  "pr",
  "service",
  "labels",
  "waiting",
  "heartbeat",
  "checks",
  "companionStatus",
  "diffStat",
  "lastActivity",
] as const satisfies readonly (keyof SidebarDisplayPresetFields)[];

export const SIDEBAR_DISPLAY_PRESETS: Record<
  SidebarDisplayPreset,
  Readonly<SidebarDisplayPresetFields>
> = {
  compact: {
    groupMode: "project",
    sortMode: "activity",
    titleMode: "title",
    runningEffect: "subtle",
    showBackgroundWorkspaces: false,
    branch: false,
    project: false,
    host: false,
    pr: false,
    service: false,
    labels: false,
    waiting: true,
    heartbeat: false,
    checks: false,
    companionStatus: true,
    diffStat: false,
    lastActivity: true,
  },
  standard: {
    groupMode: defaultSidebarDisplayPrefs.groupMode,
    sortMode: defaultSidebarDisplayPrefs.sortMode,
    titleMode: defaultSidebarDisplayPrefs.titleMode,
    runningEffect: defaultSidebarDisplayPrefs.runningEffect,
    showBackgroundWorkspaces: defaultSidebarDisplayPrefs.showBackgroundWorkspaces,
    branch: defaultSidebarDisplayPrefs.branch,
    project: defaultSidebarDisplayPrefs.project,
    host: defaultSidebarDisplayPrefs.host,
    pr: defaultSidebarDisplayPrefs.pr,
    service: defaultSidebarDisplayPrefs.service,
    labels: defaultSidebarDisplayPrefs.labels,
    waiting: defaultSidebarDisplayPrefs.waiting,
    heartbeat: defaultSidebarDisplayPrefs.heartbeat,
    checks: defaultSidebarDisplayPrefs.checks,
    companionStatus: defaultSidebarDisplayPrefs.companionStatus,
    diffStat: defaultSidebarDisplayPrefs.diffStat,
    lastActivity: defaultSidebarDisplayPrefs.lastActivity,
  },
  full: {
    groupMode: "project",
    sortMode: "activity",
    titleMode: "title",
    runningEffect: "comet",
    showBackgroundWorkspaces: true,
    branch: true,
    project: true,
    host: true,
    pr: true,
    service: true,
    labels: true,
    waiting: true,
    heartbeat: true,
    checks: true,
    companionStatus: true,
    diffStat: true,
    lastActivity: true,
  },
};

const SIDEBAR_DISPLAY_PRESET_ORDER: readonly SidebarDisplayPreset[] = [
  "standard",
  "compact",
  "full",
];

export function detectSidebarDisplayPreset(
  prefs: Partial<SidebarDisplayPrefs> | null | undefined,
): SidebarDisplayPreset | "custom" {
  const normalized = migrateSidebarDisplayPrefs(prefs);
  for (const preset of SIDEBAR_DISPLAY_PRESET_ORDER) {
    const target = SIDEBAR_DISPLAY_PRESETS[preset];
    if (SIDEBAR_DISPLAY_PRESET_KEYS.every((key) => normalized[key] === target[key])) {
      return preset;
    }
  }
  return "custom";
}

export function applySidebarDisplayPreset(
  current: Partial<SidebarDisplayPrefs> | null | undefined,
  preset: SidebarDisplayPreset,
): SidebarDisplayPrefs {
  const normalized = migrateSidebarDisplayPrefs(current);
  const target = SIDEBAR_DISPLAY_PRESETS[preset] ?? SIDEBAR_DISPLAY_PRESETS.standard;
  return {
    ...normalized,
    ...target,
  };
}

/**
 * Migrates older persisted `sidebar_display` payloads (e.g. v1) to the current v2 schema
 * by keeping valid fields and safely falling back to defaults for any missing or invalid ones.
 */
export function migrateSidebarDisplayPrefs(raw: unknown): SidebarDisplayPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...defaultSidebarDisplayPrefs };
  }
  const src = raw as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...defaultSidebarDisplayPrefs };
  const shape = sidebarDisplaySchema.shape;
  for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
    if (src[key] === undefined) continue;
    const parsed = shape[key].safeParse(src[key]);
    if (parsed.success) {
      merged[key] = parsed.data;
    }
  }
  return sidebarDisplaySchema.parse(merged);
}

export const sidebarDisplaySettings = defineSettings({
  id: "sidebar_display",
  scope: "device",
  version: 2,
  schema: sidebarDisplaySchema,
  migrate: (values) => migrateSidebarDisplayPrefs(values),
});
