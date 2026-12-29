import { z } from "zod";

export const chatDensityModeSchema = z.enum(["tight", "efficient", "balanced"]);
export type ChatDensityMode = z.output<typeof chatDensityModeSchema>;

export const chatTypographySchema = z.object({
  enabled: z.boolean().default(true),
  density: chatDensityModeSchema.default("efficient"),
});

export type ChatTypographyPrefs = z.output<typeof chatTypographySchema>;

export const defaultChatTypographyPrefs: ChatTypographyPrefs = chatTypographySchema.parse({});

export function resolveEffectiveChatTypographyPrefs(
  prefs: Partial<ChatTypographyPrefs> | null | undefined,
): ChatTypographyPrefs {
  const density: ChatDensityMode =
    prefs?.density === "tight" || prefs?.density === "efficient" || prefs?.density === "balanced"
      ? prefs.density
      : defaultChatTypographyPrefs.density;
  return {
    enabled: typeof prefs?.enabled === "boolean" ? prefs.enabled : defaultChatTypographyPrefs.enabled,
    density,
  };
}
