import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc, useSettings, useTranslation, type SettingsState } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import {
  boardListProviderOptionsRpc,
  type ProviderEntryOption,
  type ProviderModeOption,
  type ProviderModelOption,
} from "../../shared/matter-contracts";
import {
  DEFAULT_MATTER_ORCHESTRATION_SETTINGS,
  matterOrchestrationSettings,
  matterOrchestrationSettingsSchema,
  normalizeOrchestrationSettings,
  type MatterOrchestrationSettings,
  type RoleAgentConfig,
} from "../../shared/matter-settings";
import { prismMessages } from "../messages";
import { CompactButton, captionStyle, headingStyle, type Theme } from "../ui-kit";
import { matterMessages } from "./messages";

const CONCURRENCY_OPTIONS = [0, 2, 4, 6, 8] as const;

function formatLocalizedInteger(num: number, locale: string): string {
  const NumberFormatCtor = typeof Intl !== "undefined" ? Intl.NumberFormat : undefined;
  if (typeof NumberFormatCtor === "function") {
    try {
      return new NumberFormatCtor(locale).format(num);
    } catch {
      // Fall back below on minimal-ICU runtimes.
    }
  }
  return String(num);
}

export function summarizeConcurrencyLimits(
  values: Pick<MatterOrchestrationSettings, "maxL1Concurrency" | "maxL2Concurrency">,
  unlimitedLabel: string,
  locale = "en",
): { l1: string; l2: string } {
  const format = (num: number) =>
    num === 0 ? unlimitedLabel : formatLocalizedInteger(num, locale);
  return {
    l1: format(values.maxL1Concurrency),
    l2: format(values.maxL2Concurrency),
  };
}

export function summarizeOrchestrationModels(
  values: Pick<MatterOrchestrationSettings, "l1" | "l2">,
  inheritLabel: string,
): { l1: string; l2: string; customizedCount: number } {
  const formatRole = (cfg: RoleAgentConfig) => {
    if (cfg.strategy !== "custom") return inheritLabel;
    return cfg.provider && cfg.model ? `${cfg.provider}/${cfg.model}` : cfg.provider || inheritLabel;
  };
  const customizedCount =
    (values.l1.strategy === "custom" ? 1 : 0) + (values.l2.strategy === "custom" ? 1 : 0);
  return {
    l1: formatRole(values.l1),
    l2: formatRole(values.l2),
    customizedCount,
  };
}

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
  orchestrationOff,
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
  orchestrationOff: boolean;
  disabled: boolean;
  compact: boolean;
  theme: Theme;
  onChange(next: Partial<RoleAgentConfig>): void;
}) {
  const { t } = useTranslation(matterMessages);
  const [customActive, setCustomActive] = useState(false);
  const [selectedProv, setSelectedProv] = useState<string | null>(null);
  const [models, setModels] = useState<readonly ProviderModelOption[]>([]);
  const [modes, setModes] = useState<readonly ProviderModeOption[]>([]);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [detailsRetrySeq, setDetailsRetrySeq] = useState(0);
  const prevStrategyRef = useRef(config.strategy);
  const [loadedProvider, setLoadedProvider] = useState<string | null>(null);

  useEffect(() => {
    if (prevStrategyRef.current === "custom" && config.strategy !== "custom") {
      setCustomActive(false);
      setSelectedProv(null);
      setLoadedProvider(null);
      setModels((prev) => (prev.length === 0 ? prev : []));
      setModes((prev) => (prev.length === 0 ? prev : []));
      setDetailsError(null);
      setDetailsLoading(false);
    }
    prevStrategyRef.current = config.strategy;
  }, [config.strategy]);

  useEffect(() => {
    if (config.strategy !== "inherit" || customActive) return;
    setSelectedProv(null);
    setLoadedProvider(null);
    setModels((prev) => (prev.length === 0 ? prev : []));
    setModes((prev) => (prev.length === 0 ? prev : []));
    setDetailsError(null);
    setDetailsLoading(false);
  }, [config.strategy, customActive]);

  const isCustomMode = config.strategy === "custom" || customActive;

  const available = providers.filter(p => p.available);
  const effectiveTargetProv = available.find(p => p.provider === selectedProv)?.provider ??
    available.find(p => p.provider === config.provider)?.provider ?? available[0]?.provider ?? null;
  const ready = loadedProvider === effectiveTargetProv && !!effectiveTargetProv;
  useEffect(() => {
    if (!isCustomMode || orchestrationOff || !effectiveTargetProv) return;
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
  }, [detailsRetrySeq, effectiveTargetProv, fetchProviderDetails, isCustomMode, orchestrationOff]);

  const activeModelObj = ready && config.strategy === "custom" && config.provider === effectiveTargetProv
    ? models.find(m => m.id === config.model) : undefined;
  const hasValidModel = !!activeModelObj;
  const thinkingOptions = activeModelObj?.thinkingOptions ?? [];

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
    if (disabled || provider === effectiveTargetProv) return;
    setLoadedProvider(null);
    setSelectedProv(provider);
    setModels([]);
    setModes([]);
    setDetailsError(null);
  }

  return (
    <View style={[styles.roleRow, compact && styles.compactRow, { borderBottomColor: theme.colors.border }]}>
      <View style={styles.roleHead}>
        <View style={styles.roleText}>
          <Text style={headingStyle(theme)}>{title}</Text>
          <Text style={captionStyle(theme)}>{hint}</Text>
        </View>
        <View style={styles.roleBtns}>
          <CompactButton
            label={t("inherit")}
            active={!isCustomMode}
            disabled={disabled}
            theme={theme}
            compact={compact}
            onPress={() => {
              if (disabled) return;
              setCustomActive(false);
              setSelectedProv(null);
              onChange({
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
            active={isCustomMode}
            disabled={disabled}
            theme={theme}
            compact={compact}
            onPress={() => {
              if (disabled) return;
              setCustomActive(true);
            }}
          />
        </View>
      </View>

      {isCustomMode && !orchestrationOff ? (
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
                    disabled={disabled || !prov.available}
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
                    {models.map((m) => {
                      const active =
                        config.strategy === "custom" &&
                        config.provider === effectiveTargetProv &&
                        config.model === m.id;
                      return (
                        <Pressable
                          key={`${effectiveTargetProv}/${m.id}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active, disabled }}
                          disabled={disabled}
                          onPress={() => {
                            if (disabled || active) return;
                            onChange({
                              strategy: "custom",
                              provider: effectiveTargetProv,
                              model: m.id,
                              modeId: null,
                              thinkingOptionId: null,
                            });
                          }}
                          style={[
                            styles.modelChip,
                            compact && styles.modelChipCompact,
                            {
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                              backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                            },
                            disabled && styles.disabledChip,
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
                      disabled={disabled || !hasValidModel}
                      theme={theme}
                      compact={compact}
                      onPress={() => !disabled && hasValidModel && onChange({ modeId: null })}
                    />
                    {modes.map((mode) => (
                      <CompactButton
                        key={mode.id}
                        label={mode.label || mode.id}
                        active={hasValidModel && config.modeId === mode.id}
                        disabled={disabled || !hasValidModel}
                        theme={theme}
                        compact={compact}
                        onPress={() => {
                          if (disabled || !hasValidModel) return;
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
                      disabled={disabled || !hasValidModel}
                      theme={theme}
                      compact={compact}
                      onPress={() => !disabled && hasValidModel && onChange({ thinkingOptionId: null })}
                    />
                    {thinkingOptions.map((opt) => (
                      <CompactButton
                        key={opt.id}
                        label={opt.label || opt.id}
                        active={config.thinkingOptionId === opt.id}
                        disabled={disabled || !hasValidModel}
                        theme={theme}
                        compact={compact}
                        onPress={() => {
                          if (disabled || !hasValidModel) return;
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

export type OrchestrationSettingsPatch = Partial<Omit<MatterOrchestrationSettings, "l1" | "l2">> & {
  l1?: Partial<RoleAgentConfig>;
  l2?: Partial<RoleAgentConfig>;
};

export interface OrchestrationSettingsController {
  readonly settings: SettingsState<typeof matterOrchestrationSettingsSchema>;
  readonly values: MatterOrchestrationSettings;
  readonly disabled: boolean;
  readonly saving: boolean;
  patch(next: OrchestrationSettingsPatch): void;
}

function mergePatch(base: MatterOrchestrationSettings, patch: OrchestrationSettingsPatch) {
  return normalizeOrchestrationSettings({
    ...base, ...patch,
    l1: { ...base.l1, ...patch.l1 },
    l2: { ...base.l2, ...patch.l2 },
  });
}

export function useOrchestrationSettingsController(options?: {
  fallbackValues?: MatterOrchestrationSettings;
  fallbackErrorMessage?: string;
}): OrchestrationSettingsController {
  const settings = useSettings(matterOrchestrationSettings);
  const toast = useToast();
  const { t } = useTranslation(matterMessages);
  const fallbackValues = options?.fallbackValues ?? DEFAULT_MATTER_ORCHESTRATION_SETTINGS;
  const fallbackErrorMessage = options?.fallbackErrorMessage ?? t("saveError");

  const [queue, setQueue] = useState<OrchestrationSettingsPatch[]>([]);
  const inFlight = useRef(false);
  const [saveFailed, setSaveFailed] = useState<null | "returned-false" | "rejected">(null);
  const [saved, setSaved] = useState<{ revision: string; count: number } | null>(null);

  const disabled = settings.status !== "ready";
  const current =
    settings.status === "ready"
      ? normalizeOrchestrationSettings(settings.values)
      : normalizeOrchestrationSettings(fallbackValues);
  const pendingQueue =
    saved && settings.status === "ready" && saved.revision !== settings.revision
      ? queue.slice(saved.count)
      : queue;
  const values = pendingQueue.reduce<MatterOrchestrationSettings>(mergePatch, current);
  const saving = Boolean(settings.saving) || pendingQueue.length > 0;

  const patch = useCallback(
    (next: OrchestrationSettingsPatch) => {
      if (settings.status === "ready") {
        setQueue((items) => [...items, next]);
      }
    },
    [settings.status],
  );

  useEffect(() => {
    if (saveFailed) {
      toast.error(
        saveFailed === "returned-false" && settings.status === "ready" && settings.saveError
          ? settings.saveError
          : fallbackErrorMessage,
      );
      setSaveFailed(null);
      return;
    }
    if (settings.status !== "ready") return;
    if (settings.saving || inFlight.current) return;
    if (saved) {
      if (saved.revision === settings.revision) return;
      setQueue((items) => items.slice(saved.count));
      setSaved(null);
      return;
    }
    if (!queue.length) return;
    const batchCount = queue.length;
    const drain = () => setQueue((items) => items.slice(batchCount));
    if (JSON.stringify(values) === JSON.stringify(current)) {
      drain();
      return;
    }
    inFlight.current = true;
    const revision = settings.revision;
    const nextSnapshot = values;
    void settings.save(nextSnapshot, revision).then(
      (ok) => {
        inFlight.current = false;
        if (ok) {
          setSaved({ revision, count: batchCount });
        } else {
          drain();
          setSaveFailed("returned-false");
        }
      },
      () => {
        inFlight.current = false;
        drain();
        setSaveFailed("rejected");
      },
    );
  }, [settings, current, queue, saved, saveFailed, values, fallbackErrorMessage, toast]);

  return { settings, values, disabled, saving, patch };
}

function MatterOrchestrationSettingsSectionInner({
  theme,
  compact,
  defaultAdvancedExpanded = false,
  orchestration,
}: {
  theme: Theme;
  compact: boolean;
  defaultAdvancedExpanded?: boolean;
  orchestration: OrchestrationSettingsController;
}) {
  const { locale, t } = useTranslation(matterMessages);
  const { t: tPrism } = useTranslation(prismMessages);
  const { settings, values, disabled, saving, patch } = orchestration;
  const fetchProviderOptions = useRpc(boardListProviderOptionsRpc);
  const [providers, setProviders] = useState<readonly ProviderEntryOption[]>([]);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [providersRetrySeq, setProvidersRetrySeq] = useState(0);
  const [advancedExpanded, setAdvancedExpanded] = useState(defaultAdvancedExpanded);
  const [hasOpenedAdvanced, setHasOpenedAdvanced] = useState(defaultAdvancedExpanded);

  const orchestrationOff = !values.enableOrchestration;
  const controlsDisabled = disabled || saving || orchestrationOff;
  const shouldLoadProviders = hasOpenedAdvanced || advancedExpanded;
  const concurrencySummary = summarizeConcurrencyLimits(values, t("unlimited"), locale);
  const modelsSummary = summarizeOrchestrationModels(values, t("inherit"));
  const modelsBrief =
    modelsSummary.customizedCount === 0
      ? t("inherit")
      : values.l1.strategy === "custom" && values.l2.strategy === "custom"
        ? `${modelsSummary.l1} / ${modelsSummary.l2}`
        : values.l1.strategy === "custom"
          ? `L1 ${modelsSummary.l1}`
          : `L2 ${modelsSummary.l2}`;

  useEffect(() => {
    if (advancedExpanded) setHasOpenedAdvanced(true);
  }, [advancedExpanded]);

  useEffect(() => {
    if (!shouldLoadProviders) return;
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
  }, [fetchProviderOptions, providersRetrySeq, shouldLoadProviders]);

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

  const toggleAdvanced = useCallback(() => {
    setAdvancedExpanded((open) => !open);
  }, []);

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
          <View
            style={[styles.groupSection, { borderTopColor: theme.colors.border }]}
            testID="matter-advanced-group"
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: advancedExpanded }}
              onPress={toggleAdvanced}
              testID="matter-advanced-toggle"
              style={[
                styles.groupHeader,
                compact && styles.groupHeaderCompact,
                {
                  backgroundColor: theme.colors.surface2,
                  borderBottomColor: advancedExpanded ? theme.colors.border : "transparent",
                },
              ]}
            >
              <View style={styles.groupHeaderText}>
                <Text style={headingStyle(theme)}>{tPrism("orchestrationAdvancedGroup")}</Text>
                <Text style={captionStyle(theme)}>
                  {tPrism("orchestrationAdvancedGroupHint")}
                </Text>
              </View>
              <View style={styles.groupHeaderMeta}>
                <View
                  style={[
                    styles.groupSummaryPill,
                    {
                      borderColor:
                        modelsSummary.customizedCount > 0
                          ? theme.colors.accent
                          : theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  <Text
                    testID="matter-advanced-summary"
                    style={[
                      styles.groupSummaryText,
                      {
                        color:
                          modelsSummary.customizedCount > 0
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {tPrism("orchestrationAdvancedSummary", {
                      l1: concurrencySummary.l1,
                      l2: concurrencySummary.l2,
                      models: modelsBrief,
                    })}
                  </Text>
                </View>
                <Text style={[styles.groupToggleText, { color: theme.colors.accent }]}>
                  {tPrism(advancedExpanded ? "collapseSection" : "expandSection")}
                </Text>
              </View>
            </Pressable>

            {advancedExpanded ? (
              <View testID="matter-advanced-body">
                <ConcurrencyLimitRow
                  title={t("l1Concurrency")}
                  hint={t("l1ConcurrencyHint")}
                  unlimitedLabel={t("unlimited")}
                  value={values.maxL1Concurrency}
                  locale={locale}
                  disabled={controlsDisabled}
                  compact={compact}
                  theme={theme}
                  withBottomBorder
                  testIDPrefix="matter-l1-concurrency"
                  onCommit={(nextValue) => void patch({ maxL1Concurrency: nextValue })}
                />

                <ConcurrencyLimitRow
                  title={t("concurrency")}
                  hint={t("concurrencyHint")}
                  unlimitedLabel={t("unlimited")}
                  value={values.maxL2Concurrency}
                  locale={locale}
                  disabled={controlsDisabled}
                  compact={compact}
                  theme={theme}
                  withBottomBorder
                  testIDPrefix="matter-l2-concurrency"
                  onCommit={(nextValue) => void patch({ maxL2Concurrency: nextValue })}
                />

                <RoleConfigRow
                  title={t("leadModel")}
                  hint={t("leadModelHint")}
                  config={values.l1}
                  providers={providers}
                  providersLoading={providersLoading}
                  providersError={providersError}
                  onRetryProviders={retryProviders}
                  fetchProviderDetails={fetchProviderDetails}
                  orchestrationOff={orchestrationOff}
                  disabled={controlsDisabled}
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
                  orchestrationOff={orchestrationOff}
                  disabled={controlsDisabled}
                  compact={compact}
                  theme={theme}
                  onChange={(l2) => void patch({ l2 })}
                />
              </View>
            ) : null}
          </View>
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}

function StandaloneMatterOrchestrationSettingsSection({
  theme,
  compact,
  defaultAdvancedExpanded = false,
}: {
  theme: Theme;
  compact: boolean;
  defaultAdvancedExpanded?: boolean;
}) {
  const orchestration = useOrchestrationSettingsController();
  return (
    <MatterOrchestrationSettingsSectionInner
      theme={theme}
      compact={compact}
      defaultAdvancedExpanded={defaultAdvancedExpanded}
      orchestration={orchestration}
    />
  );
}

/** Host orchestration settings for L1 / L2 delegation and concurrency. */
export function MatterOrchestrationSettingsSection({
  theme,
  compact,
  defaultAdvancedExpanded = false,
  sharedOrchestration,
}: {
  theme: Theme;
  compact: boolean;
  defaultAdvancedExpanded?: boolean;
  sharedOrchestration?: OrchestrationSettingsController;
}) {
  if (sharedOrchestration) {
    return (
      <MatterOrchestrationSettingsSectionInner
        theme={theme}
        compact={compact}
        defaultAdvancedExpanded={defaultAdvancedExpanded}
        orchestration={sharedOrchestration}
      />
    );
  }
  return (
    <StandaloneMatterOrchestrationSettingsSection
      theme={theme}
      compact={compact}
      defaultAdvancedExpanded={defaultAdvancedExpanded}
    />
  );
}

function ConcurrencyLimitRow({
  title,
  hint,
  unlimitedLabel,
  value,
  locale,
  disabled,
  compact,
  theme,
  withBottomBorder,
  testIDPrefix,
  onCommit,
}: {
  title: string;
  hint: string;
  unlimitedLabel: string;
  value: number;
  locale: string;
  disabled: boolean;
  compact: boolean;
  theme: Theme;
  withBottomBorder?: boolean;
  testIDPrefix: string;
  onCommit: (nextValue: number) => void;
}) {
  const [custom, setCustom] = useState<string | null>(null);
  const presets = CONCURRENCY_OPTIONS.some((num) => num === value)
    ? CONCURRENCY_OPTIONS
    : [...CONCURRENCY_OPTIONS, value];

  return (
    <View
      style={[
        styles.concurrencyRow,
        compact && styles.compactRow,
        withBottomBorder && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.border },
      ]}
    >
      <View style={styles.roleText}>
        <Text style={headingStyle(theme)}>{title}</Text>
        <Text style={captionStyle(theme)}>{hint}</Text>
      </View>
      <View style={styles.roleBtns}>
        {presets.map((num) => (
          <CompactButton
            key={num}
            label={num === 0 ? unlimitedLabel : formatLocalizedInteger(num, locale)}
            active={value === num}
            disabled={disabled}
            theme={theme}
            compact={compact}
            testID={`${testIDPrefix}-preset-${num}`}
            onPress={() => {
              setCustom(null);
              onCommit(num);
            }}
          />
        ))}
        <TextInput
          accessibilityLabel={title + " (0–50)"}
          keyboardType="number-pad"
          returnKeyType="done"
          placeholder="0–50"
          selectTextOnFocus
          editable={!disabled}
          testID={`${testIDPrefix}-input`}
          style={{
            width: 64,
            minHeight: compact ? 32 : 30,
            borderRadius: 6,
            borderWidth: 1,
            paddingHorizontal: 8,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            color: theme.colors.foreground,
          }}
          value={custom ?? String(value)}
          onChangeText={(text) => {
            if (/^\d{0,2}$/.test(text) && Number(text) <= 50) setCustom(text);
          }}
          onEndEditing={() => {
            if (custom && Number(custom) !== value) onCommit(Number(custom));
            setCustom(null);
          }}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  dimmedSection: {
    opacity: 0.45,
  },
  groupSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  groupHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  groupHeaderCompact: {
    paddingHorizontal: 9,
    paddingVertical: 7,
  },
  groupHeaderText: {
    flex: 1,
    minWidth: 180,
    gap: 2,
  },
  groupHeaderMeta: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    flexShrink: 0,
  },
  groupSummaryPill: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  groupSummaryText: {
    fontSize: 11,
    fontWeight: "600",
  },
  groupToggleText: {
    fontSize: 12,
    fontWeight: "500",
  },
  roleRow: {
    padding: 12,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  compactRow: {
    padding: 9,
    gap: 6,
  },
  roleHead: {
    gap: 6,
  },
  roleText: {
    gap: 2,
  },
  roleBtns: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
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
  modelChip: {
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "100%",
  },
  modelChipCompact: {
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  disabledChip: {
    opacity: 0.55,
  },
  concurrencyRow: {
    padding: 12,
    gap: 8,
  },
});
