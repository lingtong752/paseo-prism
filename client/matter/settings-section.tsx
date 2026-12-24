import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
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
  readonly error: string | null;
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
  onChange(next: Partial<RoleAgentConfig>): void;
}) {
  const { t } = useTranslation(matterMessages);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [selectedProv, setSelectedProv] = useState<string | null>(null);
  const [models, setModels] = useState<readonly ProviderModelOption[]>([]);
  const [modes, setModes] = useState<readonly ProviderModeOption[]>([]);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [detailsRetrySeq, setDetailsRetrySeq] = useState(0);
  const [showAllModels, setShowAllModels] = useState(false);

  const available = providers.filter(p => p.available);
  const effectiveTargetProv = available.find(p => p.provider === selectedProv)?.provider ??
    available.find(p => p.provider === config.provider)?.provider ?? available[0]?.provider ?? null;
  const [loadedProvider, setLoadedProvider] = useState<string | null>(null);
  const ready = loadedProvider === effectiveTargetProv && !!effectiveTargetProv;
  useEffect(() => {
    if (!pickerOpen || !effectiveTargetProv) return;
    let cancelled = false;
    setLoadedProvider(null);
    setModels([]);
    setModes([]);
    setDetailsLoading(true);
    setDetailsError(null);
    void fetchProviderDetails(effectiveTargetProv)
      .then((res) => {
        if (!cancelled) {
          setLoadedProvider(effectiveTargetProv);
          setDetailsError(res.error);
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
  }, [detailsRetrySeq, effectiveTargetProv, fetchProviderDetails, pickerOpen]);

  const activeModelObj = ready && config.strategy === "custom" && config.provider === effectiveTargetProv
    ? models.find(m => m.id === config.model) : undefined;
  const hasValidModel = !!activeModelObj;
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
    if (provider === effectiveTargetProv) return;
    setLoadedProvider(null);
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
              setSelectedProv(null);
              onChange({
                features: {},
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
          {providersError !== null && providers.length > 0 && <View style={styles.inlineStateRow}>
            <Text style={[captionStyle(theme), { color: theme.colors.statusDanger, flex: 1 }]}>{providersError || t("providerError")}</Text>
            <CompactButton label={t("retry")} theme={theme} compact={compact} onPress={onRetryProviders} />
          </View>}
          {providersLoading && providers.length === 0 ? (
            <View style={styles.inlineStateRow}>
              <ActivityIndicator size="small" color={theme.colors.accent} />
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
                    active={effectiveTargetProv === prov.provider}
                    disabled={!prov.available}
                    theme={theme}
                    compact={compact}
                    onPress={() => handleSelectProvider(prov.provider)}
                  />
                ))}
              </View>

              {!effectiveTargetProv ? (
                <View style={styles.inlineStateRow}>
                  <Text style={captionStyle(theme)}>{t("noProviders")}</Text>
                  <CompactButton label={t("retry")} theme={theme} compact={compact} onPress={onRetryProviders} />
                </View>
              ) : detailsLoading ? (
                <View style={styles.inlineStateRow}>
                  <ActivityIndicator size="small" color={theme.colors.accent} />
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
              ) : null}
              {ready && !models.length ? (
                <View style={styles.inlineStateRow}>
                  <Text style={captionStyle(theme)}>{effectiveTargetProv} · {t("selectModel")} (0)</Text>
                  <CompactButton label={t("retry")} theme={theme} compact={compact}
                    onPress={() => setDetailsRetrySeq(v => v + 1)} />
                </View>
              ) : null}
              {ready && models.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <View style={styles.modelGrid}>
                    {visibleModels.map((m) => {
                      const active =
                        config.strategy === "custom" &&
                        config.provider === effectiveTargetProv &&
                        config.model === m.id;
                      return (
                        <Pressable
                          key={`${effectiveTargetProv}/${m.id}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => {
                            if (active) return;
                            onChange({
                              strategy: "custom",
                              provider: effectiveTargetProv,
                              model: m.id,
                              modeId: null,
                              thinkingOptionId: null,
                              features: {},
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

              {ready && modes.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={captionStyle(theme)}>
                    {hasValidModel ? t("executionMode") : t("selectModelFirst", { label: t("executionMode") })}
                  </Text>
                  <View style={styles.modelGrid}>
                    <CompactButton
                      label={t("defaultOption")}
                      active={hasValidModel && !config.modeId}
                      disabled={!hasValidModel}
                      theme={theme}
                      compact={compact}
                      onPress={() => hasValidModel && onChange({ modeId: null })}
                    />
                    {modes.map((mode) => (
                      <CompactButton
                        key={mode.id}
                        label={mode.label || mode.id}
                        active={hasValidModel && config.modeId === mode.id}
                        disabled={!hasValidModel}
                        theme={theme}
                        compact={compact}
                        onPress={() => {
                          if (!hasValidModel) return;
                          onChange({ modeId: mode.id });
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
                      onPress={() => hasValidModel && onChange({ thinkingOptionId: null })}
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
                          onChange({ thinkingOptionId: opt.id });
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

type SettingsPatch = Partial<Omit<MatterOrchestrationSettings, "l1" | "l2">> & {
  l1?: Partial<RoleAgentConfig>;
  l2?: Partial<RoleAgentConfig>;
};

function mergePatch(base: MatterOrchestrationSettings, patch: SettingsPatch) {
  return normalizeOrchestrationSettings({
    ...base, ...patch,
    l1: { ...base.l1, ...patch.l1 },
    l2: { ...base.l2, ...patch.l2 },
  });
}

/** Host orchestration and explicit installation or update of the bundled Skill. */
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
  const [skillTargets, setSkillTargets] = useState<readonly SkillTargetStatus[] | null>();
  const [skillRetry, setSkillRetry] = useState(0);
  const skillLock = useRef(false);
  const installed = skillTargets?.some(target => target.state === "current" || target.state === "outdated");
  const installable = skillTargets?.some(target => target.state === "missing");
  const skillMode = installed ? "update" : installable ? "install" : null;
  const [skillBusy, setSkillBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setSkillTargets(undefined);
    void fetchSkillStatus({})
      .then((res) => {
        if (!cancelled) setSkillTargets(res.targets.length ? res.targets : null);
      })
      .catch(() => { if (!cancelled) setSkillTargets(null); });
    return () => {
      cancelled = true;
    };
  }, [fetchSkillStatus, skillRetry]);

  async function handleInstallSkill() {
    if (skillLock.current || !skillMode) return;
    skillLock.current = true;
    setSkillBusy(true);
    try {
      const res = await installSkill({ mode: skillMode });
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
      skillLock.current = false;
      setSkillBusy(false);
    }
  }

  const values: MatterOrchestrationSettings =
    settings.status === "ready"
      ? normalizeOrchestrationSettings(settings.values)
      : DEFAULT_MATTER_ORCHESTRATION_SETTINGS;
  const [custom, setCustom] = useState<string | null>(null);
  const [queue, setQueue] = useState<SettingsPatch[]>([]);
  const inFlight = useRef(false);
  const savedRevision = useRef<string | null>(null);
  const disabled = settings.status !== "ready" || settings.saving || queue.length > 0;
  const orchestrationOff = !values.enableOrchestration;

  useEffect(() => {
    let cancelled = false;
    setProvidersLoading(true);
    setProvidersError(null);
    void fetchProviderOptions({})
      .then((res) => {
        if (!cancelled) {
          setProvidersError(res.error);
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
      return { models: res.models, modes: res.modes, error: res.error };
    },
    [fetchProviderOptions],
  );

  const retryProviders = useCallback(() => {
    setProvidersRetrySeq((v) => v + 1);
  }, []);

  function patch(next: SettingsPatch) {
    if (settings.status === "ready") setQueue(items => [...items, next]);
  }

  // Drain one render's edits together. A successful save may resolve before
  // useSettings publishes the new revision; leave later edits queued until then.
  useEffect(() => {
    if (settings.status !== "ready" || settings.saving || !queue.length || inFlight.current ||
        savedRevision.current === settings.revision) return;
    const merged = queue.reduce<MatterOrchestrationSettings>(mergePatch, values);
    const drain = () => setQueue(items => items.slice(queue.length));
    if (JSON.stringify(merged) === JSON.stringify(values)) { drain(); return; }
    inFlight.current = true;
    const revision = settings.revision;
    void settings.save(merged, revision).then(ok => {
      if (ok) savedRevision.current = revision;
      else toast.error(settings.saveError || t("saveError"));
    }, () => toast.error(t("saveError"))).finally(() => {
      inFlight.current = false;
      drain();
    });
  }, [queue, settings, values, toast, t]);

  if (settings.status !== "ready") {
    return <SettingsSection title={t("orchestrationSettings")}>
      <SettingsCard>
        <View style={[styles.inlineStateRow, { paddingHorizontal: 12 }]}>
          {settings.status === "loading" ? <ActivityIndicator color={theme.colors.accent} /> : <>
            <Text style={[captionStyle(theme), { color: theme.colors.statusDanger, flex: 1 }]}>
              {settings.error || t("error")}
            </Text>
            <CompactButton label={t("retry")} theme={theme} compact={compact}
              onPress={() => void settings.reload()} />
          </>}
        </View>
      </SettingsCard>
    </SettingsSection>;
  }

  const value = values.maxL2Concurrency;
  const presets = CONCURRENCY_OPTIONS.some(n => n === value) ? CONCURRENCY_OPTIONS : [...CONCURRENCY_OPTIONS, value];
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
              {presets.map((num) => (
                <CompactButton
                  key={num}
                  label={num === 0 ? t("unlimited") : new Intl.NumberFormat(locale).format(num)}
                  active={values.maxL2Concurrency === num}
                  disabled={disabled || orchestrationOff}
                  theme={theme}
                  compact={compact}
                  onPress={() => { setCustom(null); patch({ maxL2Concurrency: num }); }}
                />
              ))}
              <TextInput
                accessibilityLabel={t("concurrency") + " (0–50)"}
                keyboardType="number-pad" returnKeyType="done" placeholder="0–50" selectTextOnFocus
                editable={!disabled && !orchestrationOff}
                style={{ width: 72, minHeight: 36, borderRadius: 6, borderWidth: 1, paddingHorizontal: 8,
                  borderColor: theme.colors.border, color: theme.colors.foreground }}
                value={custom ?? String(value)}
                onChangeText={text => {
                  if (/^\d{0,2}$/.test(text) && Number(text) <= 50) setCustom(text);
                }}
                onEndEditing={() => {
                  if (custom && Number(custom) !== value) patch({ maxL2Concurrency: Number(custom) });
                  setCustom(null);
                }}
              />
            </View>
          </View>
        </View>

        <View style={styles.concurrencyRow}>
          <View style={styles.roleText}>
            <Text style={headingStyle(theme)}>{t("skillTitle")}</Text>
            <Text style={captionStyle(theme)}>
              {installed ? t("skillInstalled") : installable ? t("skillNotInstalled") :
                skillTargets === undefined ? "…" : "？ · " + t("skillSyncError")}
            </Text>
          </View>
          <View style={styles.roleBtns}>
            <CompactButton
              label={skillBusy ? t("skillSyncing") : !skillMode ? t("retry") :
                skillMode === "update" ? t("skillUpdate") : t("skillInstall")}
              disabled={skillBusy || skillTargets === undefined}
              theme={theme}
              compact={compact}
              onPress={() => skillMode ? void handleInstallSkill() : setSkillRetry(n => n + 1)}
            />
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
