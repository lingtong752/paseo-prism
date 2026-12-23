import { defineSettings } from "@getpaseo/plugin";
import { useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { StyleSheet, Text, View } from "react-native";
import { z } from "zod";
import { MatterOrchestrationSettingsSection } from "./matter/settings-section";
import { prismMessages } from "./messages";

export const preferencesSchema = z.object({
  enableCompanion: z.boolean().default(true),
  enableSelectionBar: z.boolean().default(true),
  enableAiReview: z.boolean().default(true),
  enableVisualReplies: z.boolean().default(true),
  enableMatterBoard: z.boolean().default(true),
  enableSubagentTree: z.boolean().default(true),
});

export type CompanionPreferences = z.output<typeof preferencesSchema>;

export const defaultPreferences: CompanionPreferences = preferencesSchema.parse({});

export const preferencesSettings = defineSettings({
  id: "preferences",
  scope: "device",
  version: 1,
  schema: preferencesSchema,
});

let latestCompanionPreferences: CompanionPreferences = defaultPreferences;

export function getLatestCompanionPreferences(): CompanionPreferences {
  return latestCompanionPreferences;
}

export function useCompanionPreferences(): CompanionPreferences {
  const state = useSettings(preferencesSettings);
  const values = state.status === "ready" ? state.values : defaultPreferences;
  latestCompanionPreferences = values;
  return values;
}

export function CompanionSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(preferencesSettings);
  const toast = useToast();
  const { t } = useTranslation(prismMessages);
  const values = settings.status === "ready" ? settings.values : defaultPreferences;
  const disabled = settings.status !== "ready" || settings.saving;

  async function patch(next: Partial<CompanionPreferences>) {
    if (settings.status !== "ready") return;
    const ok = await settings.save({ ...settings.values, ...next }, settings.revision);
    if (!ok) {
      toast.error(settings.saveError || t("saveSettingsFailed"));
    }
  }

  return (
    <ScrollView
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={styles.content}
    >
      <SettingsSection
        title={t("modules")}
        info={
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("modulesHint")}
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label={t("sideSetting")}
            hint={t("sideSettingHint")}
            value={values.enableCompanion}
            disabled={disabled}
            onValueChange={(value) => void patch({ enableCompanion: value })}
          />
          <SettingsSwitch
            label={t("selectionSetting")}
            hint={t("selectionSettingHint")}
            value={values.enableSelectionBar}
            disabled={disabled || !values.enableCompanion}
            onValueChange={(value) => void patch({ enableSelectionBar: value })}
          />
          <SettingsSwitch
            label={t("reviewSetting")}
            hint={t("reviewSettingHint")}
            value={values.enableAiReview}
            disabled={disabled}
            onValueChange={(value) => void patch({ enableAiReview: value })}
          />
          <SettingsSwitch
            label={t("visualSetting")}
            hint={t("visualSettingHint")}
            value={values.enableVisualReplies}
            disabled={disabled}
            onValueChange={(value) => void patch({ enableVisualReplies: value })}
          />
          <SettingsSwitch
            label={t("boardSetting")}
            hint={t("boardSettingHint")}
            value={values.enableMatterBoard}
            disabled={disabled}
            onValueChange={(value) => void patch({ enableMatterBoard: value })}
          />
          <SettingsSwitch
            label={t("treeSetting")}
            hint={t("treeSettingHint")}
            value={values.enableSubagentTree}
            disabled={disabled || !values.enableMatterBoard}
            onValueChange={(value) => void patch({ enableSubagentTree: value })}
          />
        </SettingsCard>
      </SettingsSection>

      {values.enableMatterBoard ? (
        <MatterOrchestrationSettingsSection theme={theme} compact={layout.compact} />
      ) : null}

      {settings.status === "error" && (
        <View style={styles.errorBox}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{t("readSettingsFailed", { error: settings.error })}</Text>
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 16, gap: 16 },
  errorBox: { padding: 10 },
});
