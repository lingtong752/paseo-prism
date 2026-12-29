import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  chatDensityModeSchema,
  resolveEffectiveChatTypographyPrefs,
  type ChatTypographyPrefs,
} from "./chat-typography-settings.ts";

export const preferencesSchema = z.object({
  enableCompanion: z.boolean().default(true),
  enableSelectionBar: z.boolean().default(true),
  enableMatterBoard: z.boolean().default(true),
  chatTypographyEnabled: z.boolean().default(true),
  chatTypographyDensity: chatDensityModeSchema.default("efficient"),
});

export type CompanionPreferences = z.output<typeof preferencesSchema>;

export const defaultPreferences: CompanionPreferences = preferencesSchema.parse({});

export function migratePreferences(raw: unknown): CompanionPreferences {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const parsedDensity = chatDensityModeSchema.safeParse(obj.chatTypographyDensity);
  return {
    enableCompanion:
      typeof obj.enableCompanion === "boolean"
        ? obj.enableCompanion
        : defaultPreferences.enableCompanion,
    enableSelectionBar:
      typeof obj.enableSelectionBar === "boolean"
        ? obj.enableSelectionBar
        : defaultPreferences.enableSelectionBar,
    enableMatterBoard:
      typeof obj.enableMatterBoard === "boolean"
        ? obj.enableMatterBoard
        : defaultPreferences.enableMatterBoard,
    chatTypographyEnabled:
      typeof obj.chatTypographyEnabled === "boolean"
        ? obj.chatTypographyEnabled
        : defaultPreferences.chatTypographyEnabled,
    chatTypographyDensity: parsedDensity.success
      ? parsedDensity.data
      : defaultPreferences.chatTypographyDensity,
  };
}

export const preferencesSettings = defineSettings({
  id: "preferences",
  scope: "device",
  version: 2,
  schema: preferencesSchema,
  migrate: migratePreferences,
});

export function extractChatTypographyPrefs(
  prefs: Partial<CompanionPreferences> | null | undefined,
): ChatTypographyPrefs {
  return resolveEffectiveChatTypographyPrefs({
    enabled: prefs?.chatTypographyEnabled,
    density: prefs?.chatTypographyDensity,
  });
}
