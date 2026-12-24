import { defineSettings } from "@getpaseo/plugin";
import { useEffect, useRef, useState } from "react";
import { useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { StyleSheet, Text, View } from "react-native";
import { z } from "zod";
import { MatterOrchestrationSettingsSection } from "./matter/settings-section";
import { prismMessages } from "./messages";
import { CompactButton } from "./ui-kit";

export const preferencesSchema = z.object({
  enableCompanion: z.boolean().default(true),
  enableSelectionBar: z.boolean().default(true),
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

// Schema defaults apply only to a successfully loaded document. Commands
// and restored panels can run before any settings consumer has reached ready.
let latestCompanionPreferences: CompanionPreferences = {
  enableCompanion: false,
  enableSelectionBar: false,
  enableVisualReplies: false,
  enableMatterBoard: false,
  enableSubagentTree: false,
};

let preferenceIssue: "settingsLoading" | "settingsUnavailable" | null = "settingsLoading";

function observePreferences(state: { status: string; values?: CompanionPreferences }) {
  if (state.status === "ready" && state.values) {
    latestCompanionPreferences = state.values;
    preferenceIssue = null;
  } else {
    preferenceIssue = state.status === "loading" ? "settingsLoading" : "settingsUnavailable";
  }
}

export function preferenceMessageKey(disabled: "sideDisabled" | "visualDisabled" | "boardDisabled") {
  return preferenceIssue ?? disabled;
}

export function getLatestCompanionPreferences(): CompanionPreferences {
  return latestCompanionPreferences;
}

export function useCompanionPreferences(): CompanionPreferences {
  const state = useSettings(preferencesSettings);
  observePreferences(state);
  return latestCompanionPreferences;
}

export function CompanionSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(preferencesSettings);
  observePreferences(settings);
  const toast = useToast();
  const { t } = useTranslation(prismMessages);
  const [queue, setQueue] = useState<Partial<CompanionPreferences>[]>([]);
  const inFlight = useRef(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saved, setSaved] = useState<{ revision: string; count: number } | null>(null);
  const disabled = settings.status !== "ready";
  const current = settings.status === "ready" ? settings.values : getLatestCompanionPreferences();
  const values = queue.reduce<CompanionPreferences>((base, edit) => ({ ...base, ...edit }), current);

  function patch(next: Partial<CompanionPreferences>) {
    if (!disabled) setQueue(items => [...items, next]);
  }

  useEffect(() => {
    if (saveFailed) {
      toast.error((settings.status === "ready" && settings.saveError) || t("saveSettingsFailed"));
      setSaveFailed(false);
      return;
    }
    if (settings.status !== "ready") return;
    if (settings.saving || inFlight.current) return;
    // Keep optimistic values visible until the host publishes the saved document.
    if (saved) {
      if (saved.revision === settings.revision) return;
      setQueue(items => items.slice(saved.count));
      setSaved(null);
      return;
    }
    if (!queue.length) return;
    const drain = () => setQueue(items => items.slice(queue.length));
    const keys = Object.keys(values) as (keyof CompanionPreferences)[];
    if (keys.every(key => values[key] === current[key])) {
      drain();
      return;
    }
    inFlight.current = true;
    const revision = settings.revision;
    void settings.save(values, revision).catch(() => false).then(ok => {
      inFlight.current = false;
      if (ok) setSaved({ revision, count: queue.length });
      else {
        drain();
        setSaveFailed(true);
      }
    });
  }, [settings, current, queue, saved, saveFailed, values, t, toast]);

  return (
    <ScrollView
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={styles.content}
    >
      <SettingsSection
        title={t("modules")}
        info={
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t(settings.status === "loading" ? "settingsLoading" : "modulesHint")}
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

      {(settings.status === "error" || settings.status === "invalid") && (
        <View style={styles.errorBox}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{t("readSettingsFailed", { error: settings.error })}</Text>
          <CompactButton theme={theme} label={t("retry")} onPress={() => void settings.reload()} />
        </View>
      )}
      {!values.enableMatterBoard && (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("orchestrationScope")}</Text>
      )}
      <MatterOrchestrationSettingsSection theme={theme} compact={layout.compact} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 16, gap: 16 },
  errorBox: { padding: 10 },
});
