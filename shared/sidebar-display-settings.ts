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
