import { useEffect, useRef, useState } from "react";
import { useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { StyleSheet, Text, View } from "react-native";
import type { ChatDensityMode } from "../shared/chat-typography-settings";
import {
  DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
  matterOrchestrationSettings,
  type MatterOrchestrationSettings,
} from "../shared/matter-settings";
import {
  defaultPreferences,
  extractChatTypographyPrefs,
  migratePreferences,
  preferencesSchema,
  preferencesSettings,
  type CompanionPreferences,
} from "../shared/preferences-settings";
import { useSyncChatTypography } from "./chat-typography-bridge";
import {
  MatterOrchestrationSettingsSection,
  useOrchestrationSettingsController,
  type OrchestrationSettingsController,
} from "./matter/settings-section";
import { prismMessages } from "./messages";
import { CompactButton, captionStyle, type Theme } from "./ui-kit";

export {
  defaultPreferences,
  migratePreferences,
  preferencesSchema,
  preferencesSettings,
  type CompanionPreferences,
};

// Schema defaults apply only to a successfully loaded document. Commands
// and restored panels can run before any settings consumer has reached ready.
let latestCompanionPreferences: CompanionPreferences = {
  enableCompanion: false,
  enableSelectionBar: false,
  enableMatterBoard: false,
  chatTypographyEnabled: false,
  chatTypographyDensity: "efficient",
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

export function areCompanionPreferencesReady(): boolean {
  return preferenceIssue === null;
}

export function getLatestCompanionPreferences(): CompanionPreferences {
  return latestCompanionPreferences;
}

export function useCompanionPreferences(): CompanionPreferences {
  const state = useSettings(preferencesSettings);
  observePreferences(state);
  return latestCompanionPreferences;
}

let latestVisualRepliesEnabled = false;
let visualRepliesIssue: "settingsLoading" | "settingsUnavailable" | null = "settingsLoading";

function observeVisualReplies(state: { status: string; values?: MatterOrchestrationSettings }) {
  if (state.status === "ready" && state.values) {
    latestVisualRepliesEnabled = state.values.enableVisualReplies;
    visualRepliesIssue = null;
  } else {
    latestVisualRepliesEnabled = false;
    visualRepliesIssue = state.status === "loading" ? "settingsLoading" : "settingsUnavailable";
  }
}

export function visualRepliesMessageKey(): "settingsLoading" | "settingsUnavailable" | "visualDisabled" {
  return visualRepliesIssue ?? "visualDisabled";
}

export function areVisualRepliesReady(): boolean {
  return visualRepliesIssue === null;
}

export function getLatestVisualRepliesEnabled(): boolean {
  return latestVisualRepliesEnabled;
}

export function useVisualRepliesEnabled(): boolean {
  const state = useSettings(matterOrchestrationSettings);
  observeVisualReplies(state);
  return latestVisualRepliesEnabled;
}

type ReadySettingsState<T> = {
  status: "ready";
  values: T;
  revision: string;
  saving?: boolean;
  saveError?: string | null;
  save: (values: T, revision: string) => Promise<boolean>;
};

type QueuedSettingsState<T> = ReadySettingsState<T> | { status: string };

function useQueuedSettingsSave<T extends Record<string, unknown>>({
  settings,
  fallbackValues,
  fallbackErrorMessage,
}: {
  settings: QueuedSettingsState<T>;
  fallbackValues: T;
  fallbackErrorMessage: string;
}) {
  const toast = useToast();
  const [queue, setQueue] = useState<Partial<T>[]>([]);
  const inFlight = useRef(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saved, setSaved] = useState<{ revision: string; count: number } | null>(null);

  const disabled = settings.status !== "ready";
  const current =
    settings.status === "ready" ? (settings as ReadySettingsState<T>).values : fallbackValues;
  const values = queue.reduce<T>((base, edit) => ({ ...base, ...edit }), current);

  function patch(next: Partial<T>) {
    if (!disabled) setQueue((items) => [...items, next]);
  }

  useEffect(() => {
    if (saveFailed) {
      toast.error(
        (settings.status === "ready" && (settings as ReadySettingsState<T>).saveError) ||
          fallbackErrorMessage,
      );
      setSaveFailed(false);
      return;
    }
    if (settings.status !== "ready") return;
    const readySettings = settings as ReadySettingsState<T>;
    if (readySettings.saving || inFlight.current) return;
    // Keep optimistic values visible until the host publishes the saved document.
    if (saved) {
      if (saved.revision === readySettings.revision) return;
      setQueue((items) => items.slice(saved.count));
      setSaved(null);
      return;
    }
    if (!queue.length) return;
    const drain = () => setQueue((items) => items.slice(queue.length));
    const keys = Object.keys(values) as (keyof T)[];
    if (keys.every((key) => values[key] === current[key])) {
      drain();
      return;
    }
    inFlight.current = true;
    const revision = readySettings.revision;
    const nextSnapshot = values;
    void readySettings
      .save(nextSnapshot, revision)
      .catch(() => false)
      .then((ok) => {
        inFlight.current = false;
        if (ok) {
          setSaved({ revision, count: queue.length });
        } else {
          drain();
          setSaveFailed(true);
        }
      });
  }, [settings, current, queue, saved, saveFailed, values, fallbackErrorMessage, toast]);

  return { disabled, values, patch };
}

function useFallbackOrchestrationSettingsController(options?: {
  fallbackValues?: MatterOrchestrationSettings;
  fallbackErrorMessage?: string;
}): OrchestrationSettingsController {
  const settings = useSettings(matterOrchestrationSettings);
  const { disabled, values, patch } = useQueuedSettingsSave<MatterOrchestrationSettings>({
    settings,
    fallbackValues: options?.fallbackValues ?? DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
    fallbackErrorMessage: options?.fallbackErrorMessage ?? "",
  });
  return {
    settings,
    values,
    disabled,
    saving: Boolean(settings.saving),
    patch(next) {
      const { l1, l2, ...rest } = next;
      patch({
        ...rest,
        ...(l1 ? { l1: { ...values.l1, ...l1 } } : {}),
        ...(l2 ? { l2: { ...values.l2, ...l2 } } : {}),
      });
    },
  };
}

const useActiveOrchestrationSettingsController =
  typeof useOrchestrationSettingsController === "function"
    ? useOrchestrationSettingsController
    : useFallbackOrchestrationSettingsController;

type SharedPreferencesControl = {
  values: CompanionPreferences;
  disabled: boolean;
  patch: (next: Partial<CompanionPreferences>) => void;
};

function ChatTypographySettingsCard({
  theme,
  compact,
  platform,
  values,
  disabled,
  patch,
}: {
  theme: Theme;
  compact: boolean;
  platform?: string;
} & SharedPreferencesControl) {
  const { t } = useTranslation(prismMessages);
  const typographyPrefs = extractChatTypographyPrefs(values);
  useSyncChatTypography(typographyPrefs, platform, !disabled);

  return (
    <SettingsSection
      title={t("chatTypographyTitle")}
      info={
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {t("chatTypographyHint")}
        </Text>
      }
    >
      <SettingsCard>
        <SettingsSwitch
          label={t("chatTypographyEnable")}
          hint={t("chatTypographyEnableHint")}
          value={typographyPrefs.enabled}
          disabled={disabled}
          onValueChange={(value) => patch({ chatTypographyEnabled: value })}
        />

        <View style={[styles.subGroupBlock, compact && styles.subGroupBlockCompact]}>
          <Text style={captionStyle(theme)}>{t("chatTypographyDensity")}</Text>
          <View style={styles.optionBtns}>
            {(
              [
                ["tight", t("chatTypographyDensityTight")],
                ["efficient", t("chatTypographyDensityEfficient")],
                ["balanced", t("chatTypographyDensityBalanced")],
              ] as const satisfies readonly (readonly [ChatDensityMode, string])[]
            ).map(([mode, label]) => (
              <CompactButton
                key={mode}
                label={label}
                active={typographyPrefs.density === mode}
                disabled={disabled || !typographyPrefs.enabled}
                theme={theme}
                compact={compact}
                testID={`settings-chat-density-${mode}`}
                onPress={() => patch({ chatTypographyDensity: mode })}
              />
            ))}
          </View>
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}

function StandaloneChatTypographySettingsSection({
  theme,
  compact,
  platform,
}: {
  theme: Theme;
  compact: boolean;
  platform?: string;
}) {
  const settings = useSettings(preferencesSettings);
  observePreferences(settings);
  const { t } = useTranslation(prismMessages);
  const { disabled, values, patch } = useQueuedSettingsSave<CompanionPreferences>({
    settings,
    fallbackValues: defaultPreferences,
    fallbackErrorMessage: t("saveSettingsFailed"),
  });
  return (
    <ChatTypographySettingsCard
      theme={theme}
      compact={compact}
      platform={platform}
      values={values}
      disabled={disabled}
      patch={patch}
    />
  );
}

export function ChatTypographySettingsSection({
  theme,
  compact,
  platform,
  values,
  disabled,
  patch,
}: {
  theme: Theme;
  compact: boolean;
  platform?: string;
  values?: CompanionPreferences;
  disabled?: boolean;
  patch?: (next: Partial<CompanionPreferences>) => void;
}) {
  if (values !== undefined && disabled !== undefined && patch !== undefined) {
    return (
      <ChatTypographySettingsCard
        theme={theme}
        compact={compact}
        platform={platform}
        values={values}
        disabled={disabled}
        patch={patch}
      />
    );
  }
  return (
    <StandaloneChatTypographySettingsSection
      theme={theme}
      compact={compact}
      platform={platform}
    />
  );
}

export function CompanionSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(preferencesSettings);
  observePreferences(settings);
  const { t } = useTranslation(prismMessages);
  const saveSettingsFailedMessage = t("saveSettingsFailed");

  const { disabled, values, patch } = useQueuedSettingsSave<CompanionPreferences>({
    settings,
    fallbackValues: getLatestCompanionPreferences(),
    fallbackErrorMessage: saveSettingsFailedMessage,
  });

  const orchestration = useActiveOrchestrationSettingsController({
    fallbackValues: {
      ...DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
      enableVisualReplies: getLatestVisualRepliesEnabled(),
    },
    fallbackErrorMessage: saveSettingsFailedMessage,
  });
  observeVisualReplies(orchestration.settings);

  return (
    <ScrollView
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={[styles.content, layout.compact && styles.contentCompact]}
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
            disabled={disabled}
            onValueChange={(value) => void patch({ enableSelectionBar: value })}
          />
          <SettingsSwitch
            label={t("visualSetting")}
            hint={t("visualSettingHint")}
            value={orchestration.values.enableVisualReplies}
            disabled={orchestration.disabled}
            onValueChange={(value) => void orchestration.patch({ enableVisualReplies: value })}
          />
          <SettingsSwitch
            label={t("boardSetting")}
            hint={t("boardSettingHint")}
            value={values.enableMatterBoard}
            disabled={disabled}
            onValueChange={(value) => void patch({ enableMatterBoard: value })}
          />
        </SettingsCard>
      </SettingsSection>

      {(settings.status === "error" || settings.status === "invalid") && (
        <View style={styles.errorBox}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{t("readSettingsFailed", { error: settings.error })}</Text>
          <CompactButton theme={theme} label={t("retry")} onPress={() => void settings.reload()} />
        </View>
      )}
      <ChatTypographySettingsSection
        theme={theme}
        compact={layout.compact}
        platform={layout.platform}
        values={values}
        disabled={disabled}
        patch={patch}
      />
      {!values.enableMatterBoard && (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("orchestrationScope")}</Text>
      )}
      <MatterOrchestrationSettingsSection
        theme={theme}
        compact={layout.compact}
        sharedOrchestration={orchestration}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 16, gap: 16 },
  contentCompact: { padding: 10, gap: 10 },
  errorBox: { padding: 10 },
  subGroupBlock: {
    padding: 12,
    gap: 10,
  },
  subGroupBlockCompact: {
    padding: 9,
    gap: 8,
  },
  optionBtns: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
});
