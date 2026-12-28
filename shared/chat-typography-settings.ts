import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const chatDensityModeSchema = z.enum(["tight", "efficient", "balanced"]);
export type ChatDensityMode = z.output<typeof chatDensityModeSchema>;

export const chatTypographySchema = z.object({
  enabled: z.boolean().default(true),
  density: chatDensityModeSchema.default("efficient"),
  quietProcessRails: z.boolean().default(true),
  distinctLinks: z.boolean().default(true),
  compactUserBubble: z.boolean().default(true),
  compactTablesAndCode: z.boolean().default(true),
});

export type ChatTypographyPrefs = z.output<typeof chatTypographySchema>;

export const defaultChatTypographyPrefs: ChatTypographyPrefs = chatTypographySchema.parse({});

export const CHAT_TYPOGRAPHY_FINE_TUNE_KEYS = [
  "quietProcessRails",
  "distinctLinks",
  "compactUserBubble",
  "compactTablesAndCode",
] as const satisfies readonly (keyof ChatTypographyPrefs)[];

export type ChatTypographyFineTuneKey = (typeof CHAT_TYPOGRAPHY_FINE_TUNE_KEYS)[number];

export function summarizeChatTypographyCustomizations(
  prefs: Partial<ChatTypographyPrefs> | null | undefined,
): { customizedCount: number; customizedKeys: ChatTypographyFineTuneKey[] } {
  const customizedKeys: ChatTypographyFineTuneKey[] = [];
  if (!prefs || typeof prefs !== "object") {
    return { customizedCount: 0, customizedKeys };
  }
  for (const key of CHAT_TYPOGRAPHY_FINE_TUNE_KEYS) {
    if (prefs[key] !== undefined && prefs[key] !== defaultChatTypographyPrefs[key]) {
      customizedKeys.push(key);
    }
  }
  return { customizedCount: customizedKeys.length, customizedKeys };
}

export const chatTypographySettings = defineSettings({
  id: "chat-typography",
  scope: "device",
  version: 1,
  schema: chatTypographySchema,
});
