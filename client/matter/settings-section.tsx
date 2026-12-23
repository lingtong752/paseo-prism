import { useCallback, useEffect, useState } from "react";
import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Loading, SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  boardListProviderOptionsRpc,
  boardSkillInstallRpc,
  boardSkillStatusRpc,
  type ProviderEntryOption,
  type ProviderModeOption,
  type ProviderModelOption,
  type SkillTargetStatus,
} from "../../shared/matter-contracts";
import {
  DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
  matterOrchestrationSettings,
  normalizeOrchestrationSettings,
  type MatterOrchestrationSettings,
  type RoleAgentConfig,
} from "../../shared/matter-settings";
import { CompactButton, captionStyle, headingStyle, type Theme } from "../ui-kit";
import { formatMatterActionFailure } from "./generated-message";
import { matterMessages } from "./messages";

const CONCURRENCY_OPTIONS = [0, 2, 4, 6, 8] as const;
const INITIAL_VISIBLE_MODELS = 8;

interface ProviderDetailsResult {
  readonly models: readonly ProviderModelOption[];
  readonly modes: readonly ProviderModeOption[];
}

function RoleConfigRow({
  title,
  hint,
  config,
  providers,
  providersLoading,
  providersError,
  onRetryProviders,
  fetchProviderDetails,
  disabled,
  compact,
  theme,
  onChange,
}: {
  title: string;
  hint: string;
  config: RoleAgentConfig;
  providers: readonly ProviderEntryOption[];
  providersLoading: boolean;
  providersError: string | null;
  onRetryProviders(): void;
  fetchProviderDetails(provider: string): Promise<ProviderDetailsResult>;
  disabled: boolean;
  compact: boolean;
  theme: Theme;
  onChange(next: RoleAgentConfig): void;
}) {
  const { t } = useTranslation(matterMessages);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [selectedProv, setSelectedProv] = useState<string | null>(config.provider);
  const [models, setModels] = useState<readonly ProviderModelOption[]>([]);
  const [modes, setModes] = useState<readonly ProviderModeOption[]>([]);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [detailsRetrySeq, setDetailsRetrySeq] = useState(0);
  const [showAllModels, setShowAllModels] = useState(false);

  const effectiveTargetProv =
    selectedProv || config.provider || providers.find((p) => p.available)?.provider || providers[0]?.provider || null;

  useEffect(() => {
    if (!pickerOpen && config.strategy !== "custom") return;
    if (!effectiveTargetProv) return;
    if (selectedProv !== effectiveTargetProv) {
      setSelectedProv(effectiveTargetProv);
    }
    let cancelled = false;
    setModels([]);
    setModes([]);
    setDetailsLoading(true);
    setDetailsError(null);
    void fetchProviderDetails(effectiveTargetProv)
      .then((res) => {
        if (!cancelled) {
          setModels(res.models);
          setModes(res.modes);
          setDetailsLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setDetailsLoading(false);
          setDetailsError(err instanceof Error ? err.message : "");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [config.strategy, detailsRetrySeq, effectiveTargetProv, fetchProviderDetails, pickerOpen, selectedProv]);

  const hasValidModel =
    config.strategy === "custom" && Boolean(config.provider && config.model);
  const activeModelObj = models.find((m) => m.id === config.model) ?? null;
  const thinkingOptions = activeModelObj?.thinkingOptions ?? [];
  const visibleModels = showAllModels ? models : models.slice(0, INITIAL_VISIBLE_MODELS);

  const summaryParts =
    config.strategy !== "custom"
      ? [t("inherit")]
      : [
          config.provider && config.model ? `${config.provider}/${config.model}` : config.provider || t("selectModel"),
          config.modeId || null,
          config.thinkingOptionId || null,
        ].filter(Boolean);
  const selectedLabel = summaryParts.join(" · ");

  function handleSelectProvider(provider: string) {
    if (provider === selectedProv) return;
    setSelectedProv(provider);
    setModels([]);
    setModes([]);
    setDetailsError(null);
    setShowAllModels(false);
  }

  return (
    <View style={[styles.roleRow, { borderBottomColor: theme.colors.border }]}>
      <View style={styles.roleHead}>
        <View style={styles.roleText}>
          <Text style={headingStyle(theme)}>{title}</Text>
          <Text style={captionStyle(theme)}>{hint}</Text>
        </View>
        <View style={styles.roleBtns}>
          <CompactButton
            label={t("inherit")}
            active={config.strategy === "inherit"}
            disabled={disabled}
            theme={theme}
            compact={compact}
            onPress={() => {
              setPickerOpen(false);
              onChange({
                ...config,
                strategy: "inherit",
                provider: null,
                model: null,
                modeId: null,
                thinkingOptionId: null,
              });
            }}
          />
          <CompactButton
            label={config.strategy === "custom" ? selectedLabel : t("customModel")}
            active={config.strategy === "custom"}
            disabled={disabled}
            theme={theme}
            compact={compact}
            onPress={() => setPickerOpen((v) => !v)}
          />
        </View>
      </View>

      {pickerOpen && !disabled ? (
        <View style={{ gap: 6, paddingTop: 4 }}>
          {providersLoading && providers.length === 0 ? (
            <View style={styles.inlineStateRow}>
              <Loading />
              <Text style={captionStyle(theme)}>{t("loadingProviders")}</Text>
            </View>
          ) : providersError !== null && providers.length === 0 ? (
            <View style={styles.inlineStateRow}>
              <Text style={[captionStyle(theme), { color: theme.colors.statusDanger, flex: 1 }]}>
                {providersError || t("providerError")}
              </Text>
              <CompactButton
                label={t("retry")}
                theme={theme}
                compact={compact}
                onPress={onRetryProviders}
              />
            </View>
          ) : providers.length === 0 ? (
            <View style={styles.inlineStateRow}>
              <Text style={[captionStyle(theme), { flex: 1 }]}>
                {t("noProviders")}
              </Text>
              <CompactButton
                label={t("retry")}
                theme={theme}
                compact={compact}
                onPress={onRetryProviders}
              />
            </View>
          ) : (
            <>
              <View style={styles.modelGrid}>
                {providers.map((prov) => (
                  <CompactButton
                    key={prov.provider}
                    label={prov.label || prov.provider}
                    active={selectedProv === prov.provider}
                    theme={theme}
                    compact={compact}
                    onPress={() => handleSelectProvider(prov.provider)}
                  />
                ))}
              </View>

              {detailsLoading ? (
                <View style={styles.inlineStateRow}>
                  <Loading />
                  <Text style={captionStyle(theme)}>{t("loadingModels", { provider: effectiveTargetProv ?? "" })}</Text>
                </View>
              ) : detailsError !== null ? (
                <View style={styles.inlineStateRow}>
                  <Text style={[captionStyle(theme), { color: theme.colors.statusDanger, flex: 1 }]}>
                    {detailsError || t("modelError")}
                  </Text>
                  <CompactButton
                    label={t("retry")}
                    theme={theme}
                    compact={compact}
                    onPress={() => setDetailsRetrySeq((v) => v + 1)}
                  />
                </View>
              ) : selectedProv && models.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <View style={styles.modelGrid}>
                    {visibleModels.map((m) => {
                      const active =
                        config.strategy === "custom" &&
                        config.provider === selectedProv &&
                        config.model === m.id;
                      return (
                        <Pressable
                          key={`${selectedProv}/${m.id}`}
                          accessibilityRole="button"
                          onPress={() => {
                            onChange({
                              ...config,
                              strategy: "custom",
                              provider: selectedProv,
                              model: m.id,
                              thinkingOptionId: null,
                            });
                          }}
                          style={[
                            styles.modelChip,
                            {
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                              backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 11.5,
                              fontWeight: active ? "600" : "400",
                              color: theme.colors.foreground,
                            }}
                          >
                            {m.label || m.id}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  {models.length > INITIAL_VISIBLE_MODELS ? (
                    <View style={styles.expandRow}>
                      <CompactButton
                        label={
                          showAllModels
                            ? t("collapseModels")
                            : t("expandModels", { count: models.length })
                        }
                        theme={theme}
                        compact={compact}
                        onPress={() => setShowAllModels((v) => !v)}
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}

              {modes.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={captionStyle(theme)}>
                    {hasValidModel ? t("executionMode") : t("selectModelFirst", { label: t("executionMode") })}
                  </Text>
                  <View style={styles.modelGrid}>
                    <CompactButton
                      label={t("defaultOption")}
                      active={!config.modeId}
                      disabled={!hasValidModel}
                      theme={theme}
                      compact={compact}
                      onPress={() => onChange({ ...config, modeId: null })}
                    />
                    {modes.map((mode) => (
                      <CompactButton
                        key={mode.id}
                        label={mode.label || mode.id}
                        active={config.modeId === mode.id}
                        disabled={!hasValidModel}
                        theme={theme}
                        compact={compact}
                        onPress={() => {
                          if (!hasValidModel) return;
                          onChange({ ...config, modeId: mode.id });
                        }}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              {thinkingOptions.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={captionStyle(theme)}>
                    {hasValidModel ? t("reasoningDepth") : t("selectModelFirst", { label: t("reasoningDepth") })}
                  </Text>
                  <View style={styles.modelGrid}>
                    <CompactButton
                      label={t("defaultOption")}
                      active={!config.thinkingOptionId}
                      disabled={!hasValidModel}
                      theme={theme}
                      compact={compact}
                      onPress={() => onChange({ ...config, thinkingOptionId: null })}
                    />
                    {thinkingOptions.map((opt) => (
                      <CompactButton
                        key={opt.id}
                        label={opt.label || opt.id}
                        active={config.thinkingOptionId === opt.id}
                        disabled={!hasValidModel}
                        theme={theme}
                        compact={compact}
                        onPress={() => {
                          if (!hasValidModel) return;
                          onChange({ ...config, thinkingOptionId: opt.id });
                        }}
                      />
                    ))}
                  </View>
                </View>
              ) : null}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Host-level L1/L2 model & concurrency orchestration section embedded cleanly
 * inside CompanionSettingsScreen (no manual skill-install card needed since
 * bundled skills/matter-board auto-syncs on daemon load).
 */
export function MatterOrchestrationSettingsSection({
  theme,
  compact,
}: {
  theme: Theme;
  compact: boolean;
}) {
  const { locale, t } = useTranslation(matterMessages);
  const settings = useSettings(matterOrchestrationSettings);
  const fetchProviderOptions = useRpc(boardListProviderOptionsRpc);
  const fetchSkillStatus = useRpc(boardSkillStatusRpc);
  const installSkill = useRpc(boardSkillInstallRpc);
  const toast = useToast();
  const [providers, setProviders] = useState<readonly ProviderEntryOption[]>([]);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [providersRetrySeq, setProvidersRetrySeq] = useState(0);
  const [skillTargets, setSkillTargets] = useState<readonly SkillTargetStatus[]>([]);
  const [skillBusy, setSkillBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchSkillStatus({})
      .then((res) => {
        if (!cancelled && Array.isArray(res?.targets)) {
          setSkillTargets(res.targets);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [fetchSkillStatus]);

  async function handleInstallSkill() {
    if (skillBusy) return;
    setSkillBusy(true);
    try {
      const res = await installSkill({ mode: "install" });
      if ("issue" in res) {
        toast.error(formatMatterActionFailure(res, "skill", t));
        return;
      }
      if (Array.isArray(res?.targets)) setSkillTargets(res.targets);
      const changed = (res?.installedCount ?? 0) + (res?.updatedCount ?? 0);
      toast.show(
        changed > 0
          ? t("skillChanged", { count: changed })
          : t("skillCurrent"),
        { variant: "success" },
      );
    } catch (err) {
      toast.error((err instanceof Error && err.message) || t("skillSyncError"));
    } finally {
      setSkillBusy(false);
    }
  }

  const values: MatterOrchestrationSettings =
    settings.status === "ready"
      ? normalizeOrchestrationSettings(settings.values)
      : DEFAULT_MATTER_ORCHESTRATION_SETTINGS;
  const disabled = settings.status !== "ready" || settings.saving;
  const orchestrationOff = !values.enableOrchestration;

  useEffect(() => {
    let cancelled = false;
    setProvidersLoading(true);
    setProvidersError(null);
    void fetchProviderOptions({})
      .then((res) => {
        if (!cancelled) {
          setProviders(Array.isArray(res?.providers) ? res.providers : []);
          setProvidersLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setProvidersLoading(false);
          setProvidersError(err instanceof Error ? err.message : "");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fetchProviderOptions, providersRetrySeq]);

  const fetchProviderDetails = useCallback(
    async (provider: string): Promise<ProviderDetailsResult> => {
      const res = await fetchProviderOptions({ provider });
      return { models: res?.models ?? [], modes: res?.modes ?? [] };
    },
    [fetchProviderOptions],
  );

  const retryProviders = useCallback(() => {
    setProvidersRetrySeq((v) => v + 1);
  }, []);

  async function patch(next: Partial<MatterOrchestrationSettings>) {
    if (settings.status !== "ready") return;
    const merged = normalizeOrchestrationSettings({ ...values, ...next });
    const ok = await settings.save(merged, settings.revision);
    if (!ok) {
      toast.error(settings.saveError || t("saveError"));
    }
  }

  return (
    <SettingsSection
      title={t("orchestrationSettings")}
      info={
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {t("orchestrationIntro")}
        </Text>
      }
    >
      <SettingsCard>
        <SettingsSwitch
          label={t("orchestrationToggle")}
          hint={t("orchestrationHint")}
          value={values.enableOrchestration}
          disabled={disabled}
          onValueChange={(value) => void patch({ enableOrchestration: value })}
        />

        <View style={orchestrationOff ? styles.dimmedSection : undefined}>
          <RoleConfigRow
            title={t("leadModel")}
            hint={t("leadModelHint")}
            config={values.l1}
            providers={providers}
            providersLoading={providersLoading}
            providersError={providersError}
            onRetryProviders={retryProviders}
            fetchProviderDetails={fetchProviderDetails}
            disabled={disabled || orchestrationOff}
            compact={compact}
            theme={theme}
            onChange={(l1) => void patch({ l1 })}
          />

          <RoleConfigRow
            title={t("workerModel")}
            hint={t("workerModelHint")}
            config={values.l2}
            providers={providers}
            providersLoading={providersLoading}
            providersError={providersError}
            onRetryProviders={retryProviders}
            fetchProviderDetails={fetchProviderDetails}
            disabled={disabled || orchestrationOff}
            compact={compact}
            theme={theme}
            onChange={(l2) => void patch({ l2 })}
          />

          <View style={[styles.concurrencyRow, { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.border }]}>
            <View style={styles.roleText}>
              <Text style={headingStyle(theme)}>{t("concurrency")}</Text>
              <Text style={captionStyle(theme)}>{t("concurrencyHint")}</Text>
            </View>
            <View style={styles.roleBtns}>
              {CONCURRENCY_OPTIONS.map((num) => (
                <CompactButton
                  key={num}
                  label={num === 0 ? t("unlimited") : new Intl.NumberFormat(locale).format(num)}
                  active={values.maxL2Concurrency === num}
                  disabled={disabled || orchestrationOff}
                  theme={theme}
                  compact={compact}
                  onPress={() => void patch({ maxL2Concurrency: num })}
                />
              ))}
            </View>
          </View>

          <View style={styles.concurrencyRow}>
            <View style={styles.roleText}>
              <Text style={headingStyle(theme)}>{t("skillTitle")}</Text>
              <Text style={captionStyle(theme)}>
                {skillTargets.some((t) => t.state === "current")
                  ? t("skillInstalled")
                  : t("skillNotInstalled")}
              </Text>
            </View>
            <View style={styles.roleBtns}>
              <CompactButton
                label={
                  skillBusy
                    ? t("skillSyncing")
                    : skillTargets.some((t) => t.state === "current" || t.state === "outdated")
                      ? t("skillUpdate")
                      : t("skillInstall")
                }
                disabled={skillBusy}
                theme={theme}
                compact={compact}
                onPress={() => void handleInstallSkill()}
              />
            </View>
          </View>
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  dimmedSection: {
    opacity: 0.45,
  },
  roleRow: {
    padding: 12,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  roleHead: {
    gap: 8,
  },
  roleText: {
    gap: 2,
  },
  roleBtns: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  inlineStateRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  modelGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingTop: 4,
  },
  expandRow: {
    flexDirection: "row",
    justifyContent: "flex-start",
  },
  modelChip: {
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "100%",
  },
  concurrencyRow: {
    padding: 12,
    gap: 8,
  },
});
