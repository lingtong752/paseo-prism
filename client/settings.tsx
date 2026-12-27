import { defineSettings } from "@getpaseo/plugin";
import { useEffect, useRef, useState } from "react";
import { useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { z } from "zod";
import { matterOrchestrationSettings } from "../shared/matter-settings";
import { companionIcons } from "./icons";
import { MatterOrchestrationSettingsSection } from "./matter/settings-section";
import { prismMessages } from "./messages";
import {
  defaultSidebarDisplayPrefs,
  sidebarDisplaySettings,
  type SidebarDisplayPrefs,
} from "./status/display-prefs";
import { statusMessages } from "./status/messages";
import { CompactButton, captionStyle, headingStyle, type Theme } from "./ui-kit";

export const SIDEBAR_ADVANCED_DETAIL_KEYS = [
  "groupMode",
  "sortMode",
  "titleMode",
  "runningEffect",
  "companionStatus",
  "lastActivity",
  "pr",
  "checks",
  "service",
  "labels",
  "waiting",
  "heartbeat",
  "host",
  "project",
  "branch",
  "diffStat",
  "showBackgroundWorkspaces",
] as const satisfies readonly (keyof SidebarDisplayPrefs)[];

export type SidebarAdvancedDetailKey = (typeof SIDEBAR_ADVANCED_DETAIL_KEYS)[number];

const SIDEBAR_FIELD_SWITCHES = [
  ["companionStatus", "sidebar.companionStatus"],
  ["lastActivity", "sidebar.lastActivity"],
  ["pr", "sidebar.pr"],
  ["checks", "sidebar.checks"],
  ["service", "sidebar.service"],
  ["labels", "sidebar.labels"],
  ["waiting", "sidebar.waiting"],
  ["heartbeat", "sidebar.heartbeat"],
  ["host", "sidebar.host"],
  ["project", "sidebar.project"],
  ["branch", "sidebar.branch"],
  ["diffStat", "sidebar.diffStat"],
  ["showBackgroundWorkspaces", "sidebar.showBackground"],
] as const;

export function summarizeSidebarDisplayCustomizations(
  prefs: Partial<SidebarDisplayPrefs> | null | undefined,
): { customizedCount: number; customizedKeys: SidebarAdvancedDetailKey[] } {
  const customizedKeys: SidebarAdvancedDetailKey[] = [];
  if (!prefs || typeof prefs !== "object") {
    return { customizedCount: 0, customizedKeys };
  }
  for (const key of SIDEBAR_ADVANCED_DETAIL_KEYS) {
    if (prefs[key] !== undefined && prefs[key] !== defaultSidebarDisplayPrefs[key]) {
      customizedKeys.push(key);
    }
  }
  return { customizedCount: customizedKeys.length, customizedKeys };
}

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

export function SidebarDisplayAdvancedSection({
  theme,
  compact,
  defaultExpanded = false,
}: {
  theme: Theme;
  compact: boolean;
  defaultExpanded?: boolean;
}) {
  const displaySettings = useSettings(sidebarDisplaySettings);
  const toast = useToast();
  const { t } = useTranslation(prismMessages);
  const { t: tStatus } = useTranslation(statusMessages);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [queue, setQueue] = useState<Partial<SidebarDisplayPrefs>[]>([]);
  const inFlight = useRef(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saved, setSaved] = useState<{ revision: string; count: number } | null>(null);

  const disabled = displaySettings.status !== "ready";
  const current =
    displaySettings.status === "ready" ? displaySettings.values : defaultSidebarDisplayPrefs;
  const values = queue.reduce<SidebarDisplayPrefs>(
    (base, edit) => ({ ...base, ...edit }),
    current,
  );
  const summary = summarizeSidebarDisplayCustomizations(values);
  const summaryText =
    summary.customizedCount > 0
      ? t("sidebarAdvancedSummaryCustom", { count: summary.customizedCount })
      : t("sidebarAdvancedSummaryDefault");

  function patchDisplay(next: Partial<SidebarDisplayPrefs>) {
    if (!disabled) setQueue((items) => [...items, next]);
  }

  function handleResetDefaults() {
    if (disabled) return;
    const resetPatch: Partial<SidebarDisplayPrefs> = {};
    for (const key of SIDEBAR_ADVANCED_DETAIL_KEYS) {
      (resetPatch as Record<string, unknown>)[key] = defaultSidebarDisplayPrefs[key];
    }
    patchDisplay(resetPatch);
  }

  useEffect(() => {
    if (saveFailed) {
      toast.error(
        (displaySettings.status === "ready" && displaySettings.saveError) ||
          tStatus("sidebar.saveError"),
      );
      setSaveFailed(false);
      return;
    }
    if (displaySettings.status !== "ready") return;
    if (displaySettings.saving || inFlight.current) return;
    if (saved) {
      if (saved.revision === displaySettings.revision) return;
      setQueue((items) => items.slice(saved.count));
      setSaved(null);
      return;
    }
    if (!queue.length) return;
    const drain = () => setQueue((items) => items.slice(queue.length));
    const keys = Object.keys(values) as (keyof SidebarDisplayPrefs)[];
    if (keys.every((key) => values[key] === current[key])) {
      drain();
      return;
    }
    inFlight.current = true;
    const revision = displaySettings.revision;
    void displaySettings
      .save(values, revision)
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
  }, [displaySettings, current, queue, saved, saveFailed, values, tStatus, toast]);

  return (
    <SettingsSection
      title={t("sidebarAdvancedTitle")}
      info={
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {t("sidebarAdvancedHint")}
        </Text>
      }
    >
      <SettingsCard>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((open) => !open)}
          testID="settings-sidebar-advanced-toggle"
          style={[
            styles.collapseHeader,
            compact && styles.collapseHeaderCompact,
            expanded && {
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.collapseHeaderMain}>
            <Text style={headingStyle(theme)}>{t("sidebarAdvancedTitle")}</Text>
            <View
              style={[
                styles.summaryBadge,
                {
                  borderColor:
                    summary.customizedCount > 0 ? theme.colors.accent : theme.colors.border,
                  backgroundColor:
                    summary.customizedCount > 0 ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Text
                testID="settings-sidebar-advanced-summary"
                style={[
                  styles.summaryBadgeText,
                  {
                    color:
                      summary.customizedCount > 0
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {summaryText}
              </Text>
            </View>
          </View>
          <View style={styles.collapseHeaderAction}>
            <Text style={[styles.collapseActionText, { color: theme.colors.foregroundMuted }]}>
              {t(expanded ? "collapseSection" : "expandSection")}
            </Text>
            {Icon ? (
              <Icon
                icon={expanded ? companionIcons.chevronUp : companionIcons.chevronDown}
                size={13}
                color={theme.colors.foregroundMuted}
              />
            ) : null}
          </View>
        </Pressable>

        {expanded ? (
          <View style={styles.advancedBody} testID="settings-sidebar-advanced-body">
            {displaySettings.status === "loading" ? (
              <View style={styles.advancedStateRow}>
                <Text style={captionStyle(theme)}>{t("settingsLoading")}</Text>
              </View>
            ) : displaySettings.status === "error" || displaySettings.status === "invalid" ? (
              <View style={styles.advancedStateRow}>
                <Text style={[captionStyle(theme), { color: theme.colors.statusDanger, flex: 1 }]}>
                  {t("readSettingsFailed", { error: displaySettings.error })}
                </Text>
                <CompactButton
                  theme={theme}
                  compact={compact}
                  label={t("retry")}
                  onPress={() => void displaySettings.reload()}
                  testID="settings-sidebar-advanced-retry"
                />
              </View>
            ) : (
              <>
                <View
                  style={[
                    styles.subGroupBlock,
                    compact && styles.subGroupBlockCompact,
                    { borderBottomColor: theme.colors.border },
                  ]}
                >
                  <Text style={[styles.subGroupLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("sidebarAdvancedLayoutGroup")}
                  </Text>

                  <View style={styles.optionBlock}>
                    <Text style={captionStyle(theme)}>{tStatus("sidebar.groupBy")}</Text>
                    <View style={styles.optionBtns}>
                      {(
                        [
                          ["project", tStatus("sidebar.project")],
                          ["host", tStatus("sidebar.host")],
                          ["status", tStatus("sidebar.status")],
                          ["none", tStatus("sidebar.none")],
                        ] as const
                      ).map(([mode, label]) => (
                        <CompactButton
                          key={mode}
                          label={label}
                          active={values.groupMode === mode}
                          disabled={disabled}
                          theme={theme}
                          compact={compact}
                          testID={`settings-sidebar-group-${mode}`}
                          onPress={() => patchDisplay({ groupMode: mode })}
                        />
                      ))}
                    </View>
                  </View>

                  <View style={styles.optionBlock}>
                    <Text style={captionStyle(theme)}>{tStatus("sidebar.sortBy")}</Text>
                    <View style={styles.optionBtns}>
                      {(
                        [
                          ["created", tStatus("sidebar.created")],
                          ["activity", tStatus("sidebar.lastActivity")],
                        ] as const
                      ).map(([mode, label]) => (
                        <CompactButton
                          key={mode}
                          label={label}
                          active={values.sortMode === mode}
                          disabled={disabled}
                          theme={theme}
                          compact={compact}
                          testID={`settings-sidebar-sort-${mode}`}
                          onPress={() => patchDisplay({ sortMode: mode })}
                        />
                      ))}
                    </View>
                  </View>

                  <View style={styles.optionBlock}>
                    <Text style={captionStyle(theme)}>{tStatus("sidebar.title")}</Text>
                    <View style={styles.optionBtns}>
                      {(
                        [
                          ["title", tStatus("sidebar.title")],
                          ["name", tStatus("sidebar.name")],
                        ] as const
                      ).map(([mode, label]) => (
                        <CompactButton
                          key={mode}
                          label={label}
                          active={values.titleMode === mode}
                          disabled={disabled}
                          theme={theme}
                          compact={compact}
                          testID={`settings-sidebar-title-${mode}`}
                          onPress={() => patchDisplay({ titleMode: mode })}
                        />
                      ))}
                    </View>
                  </View>

                  <View style={styles.optionBlock}>
                    <Text style={captionStyle(theme)}>{tStatus("sidebar.runningEffect")}</Text>
                    <View style={styles.optionBtns}>
                      {(
                        [
                          ["comet", tStatus("sidebar.comet")],
                          ["subtle", tStatus("sidebar.subtle")],
                          ["breathe", tStatus("sidebar.breathe")],
                        ] as const
                      ).map(([mode, label]) => (
                        <CompactButton
                          key={mode}
                          label={label}
                          active={values.runningEffect === mode}
                          disabled={disabled}
                          theme={theme}
                          compact={compact}
                          testID={`settings-sidebar-effect-${mode}`}
                          onPress={() => patchDisplay({ runningEffect: mode })}
                        />
                      ))}
                    </View>
                  </View>
                </View>

                <View style={[styles.fieldsGroupHeader, compact && styles.fieldsGroupHeaderCompact]}>
                  <Text style={[styles.subGroupLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("sidebarAdvancedFieldsGroup")}
                  </Text>
                  {summary.customizedCount > 0 ? (
                    <CompactButton
                      label={t("sidebarAdvancedReset")}
                      disabled={disabled}
                      theme={theme}
                      compact={compact}
                      testID="settings-sidebar-advanced-reset"
                      onPress={handleResetDefaults}
                    />
                  ) : null}
                </View>

                {SIDEBAR_FIELD_SWITCHES.map(([key, labelKey]) => (
                  <SettingsSwitch
                    key={key}
                    label={tStatus(labelKey)}
                    value={Boolean(values[key])}
                    disabled={disabled}
                    onValueChange={(nextValue) => patchDisplay({ [key]: nextValue })}
                  />
                ))}
              </>
            )}
          </View>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

export function CompanionSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(preferencesSettings);
  const orchestration = useSettings(matterOrchestrationSettings);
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
    const visualChanged = values.enableVisualReplies !== current.enableVisualReplies;
    const nextVisualEnabled = values.enableVisualReplies;
    void settings.save(values, revision).catch(() => false).then(ok => {
      inFlight.current = false;
      if (ok) {
        setSaved({ revision, count: queue.length });
        if (
          visualChanged &&
          orchestration.status === "ready" &&
          orchestration.values.enableVisualReplies !== nextVisualEnabled
        ) {
          void orchestration
            .save({ ...orchestration.values, enableVisualReplies: nextVisualEnabled }, orchestration.revision)
            .catch(() => false);
        }
      } else {
        drain();
        setSaveFailed(true);
      }
    });
  }, [settings, orchestration, current, queue, saved, saveFailed, values, t, toast]);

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
      <SidebarDisplayAdvancedSection theme={theme} compact={layout.compact} />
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
  contentCompact: { padding: 10, gap: 10 },
  errorBox: { padding: 10 },
  collapseHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  collapseHeaderCompact: {
    paddingHorizontal: 9,
    paddingVertical: 8,
  },
  collapseHeaderMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  summaryBadge: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  summaryBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  collapseHeaderAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  collapseActionText: {
    fontSize: 12,
    fontWeight: "500",
  },
  advancedBody: {
    gap: 2,
  },
  advancedStateRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 12,
  },
  subGroupBlock: {
    padding: 12,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  subGroupBlockCompact: {
    padding: 9,
    gap: 8,
  },
  subGroupLabel: {
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.3,
  },
  optionBlock: {
    gap: 6,
  },
  optionBtns: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  fieldsGroupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 2,
  },
  fieldsGroupHeaderCompact: {
    paddingHorizontal: 9,
    paddingTop: 8,
  },
});
