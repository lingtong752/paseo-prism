import type { PaseoApi } from "../paseo-types.ts";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  boardListProviderOptionsRpc,
  ProviderControlOption,
  ProviderEntryOption,
  ProviderModeOption,
  ProviderModelOption,
  ProviderThinkingOption,
} from "../../shared/matter-contracts";

type ProviderOptionsInput = RpcInput<typeof boardListProviderOptionsRpc>;
type ProviderOptionsOutput = RpcOutput<typeof boardListProviderOptionsRpc>;

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  if (typeof error === "string" && error.trim()) {
    return error.trim();
  }
  return "Unknown provider discovery error";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeThinkingOptions(raw: unknown): ProviderThinkingOption[] {
  if (!Array.isArray(raw)) return [];
  const results: ProviderThinkingOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObjectRecord(item)) continue;
    const id = nonEmptyString(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = nonEmptyString(item.label) ?? id;
    const description = nonEmptyString(item.description) ?? undefined;
    const isDefault = typeof item.isDefault === "boolean" ? item.isDefault : undefined;
    results.push({
      id,
      label,
      ...(description !== undefined ? { description } : {}),
      ...(isDefault !== undefined ? { isDefault } : {}),
    });
  }
  return results;
}

function normalizeModels(raw: unknown): ProviderModelOption[] {
  if (!Array.isArray(raw)) return [];
  const results: ProviderModelOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObjectRecord(item)) continue;
    if (item.isSelectable === false) continue;
    const id = nonEmptyString(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = nonEmptyString(item.label) ?? id;
    const description = nonEmptyString(item.description) ?? undefined;
    const isDefault = typeof item.isDefault === "boolean" ? item.isDefault : undefined;
    const isSelectable = typeof item.isSelectable === "boolean" ? item.isSelectable : undefined;
    const thinkingOptions = normalizeThinkingOptions(item.thinkingOptions);
    const explicitDefaultThinking = nonEmptyString(item.defaultThinkingOptionId);
    const derivedDefaultThinking =
      explicitDefaultThinking ?? thinkingOptions.find((opt) => opt.isDefault)?.id ?? null;

    results.push({
      id,
      label,
      ...(description !== undefined ? { description } : {}),
      ...(isDefault !== undefined ? { isDefault } : {}),
      ...(isSelectable !== undefined ? { isSelectable } : {}),
      thinkingOptions,
      defaultThinkingOptionId: derivedDefaultThinking,
    });
  }
  return results;
}

function normalizeModes(raw: unknown): ProviderModeOption[] {
  if (!Array.isArray(raw)) return [];
  const results: ProviderModeOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObjectRecord(item)) continue;
    const id = nonEmptyString(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = nonEmptyString(item.label) ?? id;
    const description = nonEmptyString(item.description) ?? undefined;
    results.push({
      id,
      label,
      ...(description !== undefined ? { description } : {}),
    });
  }
  return results;
}

function normalizeControls(raw: unknown): ProviderControlOption[] {
  if (!Array.isArray(raw)) return [];
  const results: ProviderControlOption[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (!isObjectRecord(item)) continue;
    const type = item.type;
    const key = nonEmptyString(item.key);
    if (!key || seen.has(key)) continue;

    if (type === "toggle") {
      seen.add(key);
      const label = nonEmptyString(item.label) ?? key;
      const description = nonEmptyString(item.description) ?? undefined;
      const defaultValue =
        typeof item.defaultValue === "boolean" ? item.defaultValue : undefined;
      results.push({
        type: "toggle",
        key,
        label,
        ...(description !== undefined ? { description } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      });
    } else if (type === "select") {
      const rawChoices = Array.isArray(item.choices) ? item.choices : [];
      const choices: Array<{ value: string; label: string; description?: string }> = [];
      const seenValues = new Set<string>();
      for (const choice of rawChoices) {
        if (!isObjectRecord(choice)) continue;
        const value = nonEmptyString(choice.value);
        if (!value || seenValues.has(value)) continue;
        seenValues.add(value);
        const choiceLabel = nonEmptyString(choice.label) ?? value;
        const choiceDesc = nonEmptyString(choice.description) ?? undefined;
        choices.push({
          value,
          label: choiceLabel,
          ...(choiceDesc !== undefined ? { description: choiceDesc } : {}),
        });
      }
      seen.add(key);
      const label = nonEmptyString(item.label) ?? key;
      const description = nonEmptyString(item.description) ?? undefined;
      const defaultValue = nonEmptyString(item.defaultValue) ?? undefined;
      results.push({
        type: "select",
        key,
        label,
        ...(description !== undefined ? { description } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
        choices,
      });
    }
  }

  return results;
}

function normalizeLegacyFeatures(raw: unknown): {
  controls: ProviderControlOption[];
  effectiveOptions: Record<string, boolean | string>;
} {
  const controls: ProviderControlOption[] = [];
  const effectiveOptions: Record<string, boolean | string> = {};
  if (!Array.isArray(raw)) {
    return { controls, effectiveOptions };
  }

  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObjectRecord(item)) continue;
    const type = item.type;
    const key = nonEmptyString(item.id) ?? nonEmptyString(item.key);
    if (!key || seen.has(key)) continue;

    if (type === "toggle") {
      seen.add(key);
      const label = nonEmptyString(item.label) ?? key;
      const description = nonEmptyString(item.description) ?? undefined;
      const value = typeof item.value === "boolean" ? item.value : undefined;
      controls.push({
        type: "toggle",
        key,
        label,
        ...(description !== undefined ? { description } : {}),
        ...(value !== undefined ? { defaultValue: value } : {}),
      });
      if (value !== undefined) {
        effectiveOptions[key] = value;
      }
    } else if (type === "select") {
      const rawOptions = Array.isArray(item.options) ? item.options : [];
      const choices: Array<{ value: string; label: string; description?: string }> = [];
      const seenValues = new Set<string>();
      let defaultValue: string | undefined;
      for (const opt of rawOptions) {
        if (!isObjectRecord(opt)) continue;
        const value = nonEmptyString(opt.id) ?? nonEmptyString(opt.value);
        if (!value || seenValues.has(value)) continue;
        seenValues.add(value);
        const optLabel = nonEmptyString(opt.label) ?? value;
        const optDesc = nonEmptyString(opt.description) ?? undefined;
        if (opt.isDefault === true && defaultValue === undefined) {
          defaultValue = value;
        }
        choices.push({
          value,
          label: optLabel,
          ...(optDesc !== undefined ? { description: optDesc } : {}),
        });
      }
      seen.add(key);
      const label = nonEmptyString(item.label) ?? key;
      const description = nonEmptyString(item.description) ?? undefined;
      const currentValue = nonEmptyString(item.value);
      controls.push({
        type: "select",
        key,
        label,
        ...(description !== undefined ? { description } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
        choices,
      });
      if (currentValue !== null) {
        effectiveOptions[key] = currentValue;
      }
    }
  }

  return { controls, effectiveOptions };
}

function extractEffectiveOptions(raw: unknown): Record<string, boolean | string> {
  if (!isObjectRecord(raw)) return {};
  const result: Record<string, boolean | string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "boolean" || typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

function formatProviderSpecForControls(provider: string, modelId: string | null): string {
  if (provider.includes("/")) return provider;
  if (modelId) return `${provider}/${modelId}`;
  return provider;
}

function joinErrors(errors: string[]): string | null {
  const unique = Array.from(new Set(errors.map((e) => e.trim()).filter(Boolean)));
  return unique.length > 0 ? unique.join("；") : null;
}

/**
 * Dynamically discovers available Paseo providers, models, thinking options, modes, and controls
 * strictly from the runtime Paseo daemon API (zero hardcoded model catalogs).
 * Any sub-call failure degrades gracefully with a readable `error` string instead of throwing.
 */
export async function listProviderOptions(
  paseo: PaseoApi,
  input: ProviderOptionsInput,
): Promise<ProviderOptionsOutput> {
  const errors: string[] = [];
  const cwd = nonEmptyString(input.cwd) ?? process.cwd();
  const providerApi = paseo?.providers;

  if (!providerApi) {
    return {
      providers: [],
      selectedProvider: nonEmptyString(input.provider),
      models: [],
      modes: [],
      controls: [],
      effectiveOptions: {},
      error: "Paseo providers API 不可用",
    };
  }

  // 1. Discover providers in parallel via listAvailable() and optional snapshot({ cwd }).
  const [availableSettled, snapshotSettled] = await Promise.allSettled([
    typeof providerApi.listAvailable === "function"
      ? providerApi.listAvailable()
      : Promise.resolve(null),
    typeof providerApi.snapshot === "function"
      ? providerApi.snapshot({ cwd })
      : Promise.resolve(null),
  ]);

  const availableRes = availableSettled.status === "fulfilled" ? availableSettled.value : null;
  if (availableSettled.status === "rejected") {
    errors.push(`获取可用 Provider 列表失败：${toErrorMessage(availableSettled.reason)}`);
  } else if (availableRes && nonEmptyString(availableRes.error)) {
    errors.push(`Provider 列表异常：${availableRes.error}`);
  }

  const snapshotRes = snapshotSettled.status === "fulfilled" ? snapshotSettled.value : null;
  // Snapshot is optional enhancement (labels / fallback metadata); only surface error if listAvailable also failed.
  if (snapshotSettled.status === "rejected" && !availableRes) {
    errors.push(`获取 Provider 快照失败：${toErrorMessage(snapshotSettled.reason)}`);
  }

  const snapshotByProvider = new Map<
    string,
    {
      label?: string;
      available: boolean;
      error: string | null;
      models?: unknown;
      modes?: unknown;
    }
  >();

  if (snapshotRes && Array.isArray(snapshotRes.entries)) {
    for (const entry of snapshotRes.entries) {
      if (!entry || typeof entry.provider !== "string" || !entry.provider.trim()) continue;
      const id = entry.provider.trim();
      const label = nonEmptyString(entry.label) ?? undefined;
      const isReady = entry.enabled !== false && entry.status === "ready";
      const entryError = nonEmptyString(entry.error);
      snapshotByProvider.set(id, {
        label,
        available: isReady,
        error: entryError,
        models: entry.models,
        modes: entry.modes,
      });
    }
  }

  const providerMap = new Map<string, ProviderEntryOption>();
  if (availableRes && Array.isArray(availableRes.providers)) {
    for (const item of availableRes.providers) {
      if (!item || typeof item.provider !== "string" || !item.provider.trim()) continue;
      const id = item.provider.trim();
      const snap = snapshotByProvider.get(id);
      providerMap.set(id, {
        provider: id,
        label: snap?.label ?? id,
        available: item.available === true,
        error: nonEmptyString(item.error) ?? snap?.error ?? null,
      });
    }
  }

  // Merge any snapshot entries not returned by listAvailable (or if listAvailable failed).
  for (const [id, snap] of snapshotByProvider.entries()) {
    if (!providerMap.has(id)) {
      providerMap.set(id, {
        provider: id,
        label: snap.label ?? id,
        available: snap.available,
        error: snap.error,
      });
    }
  }

  const providers = Array.from(providerMap.values()).sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    return a.label.localeCompare(b.label) || a.provider.localeCompare(b.provider);
  });

  // 2. Determine selectedProvider without eagerly fetching every provider's models.
  const selectedProvider = nonEmptyString(input.provider);
  if (!selectedProvider) {
    return {
      providers,
      selectedProvider: null,
      models: [],
      modes: [],
      controls: [],
      effectiveOptions: {},
      error: joinErrors(errors),
    };
  }

  // 3. Query models & modes for selectedProvider in parallel.
  const [modelsSettled, modesSettled] = await Promise.allSettled([
    typeof providerApi.listModels === "function"
      ? providerApi.listModels(selectedProvider, { cwd })
      : Promise.resolve(null),
    typeof providerApi.listModes === "function"
      ? providerApi.listModes(selectedProvider, { cwd })
      : Promise.resolve(null),
  ]);

  let models: ProviderModelOption[] = [];
  if (modelsSettled.status === "fulfilled" && modelsSettled.value) {
    models = normalizeModels(modelsSettled.value.models);
    if (nonEmptyString(modelsSettled.value.error)) {
      errors.push(`获取模型列表失败：${modelsSettled.value.error}`);
    }
  } else if (modelsSettled.status === "rejected") {
    errors.push(`获取模型列表失败：${toErrorMessage(modelsSettled.reason)}`);
  }

  // Fallback to snapshot models if listModels returned empty & snapshot has cached models.
  if (models.length === 0) {
    const snapModels = snapshotByProvider.get(selectedProvider)?.models;
    if (snapModels) {
      models = normalizeModels(snapModels);
    }
  }

  let modes: ProviderModeOption[] = [];
  if (modesSettled.status === "fulfilled" && modesSettled.value) {
    modes = normalizeModes(modesSettled.value.modes);
    if (nonEmptyString(modesSettled.value.error)) {
      errors.push(`获取模式列表失败：${modesSettled.value.error}`);
    }
  } else if (modesSettled.status === "rejected") {
    errors.push(`获取模式列表失败：${toErrorMessage(modesSettled.reason)}`);
  }

  // Fallback to snapshot modes if listModes returned empty & snapshot has cached modes.
  if (modes.length === 0) {
    const snapModes = snapshotByProvider.get(selectedProvider)?.modes;
    if (snapModes) {
      modes = normalizeModes(snapModes);
    }
  }

  // 4. Resolve model ID for controls query: prefer input.model, else default model, else first model.
  const requestedModel = nonEmptyString(input.model);
  const resolvedModelId =
    requestedModel ?? models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? null;

  const requestedModeId = nonEmptyString(input.modeId);
  const requestedThinkingId = nonEmptyString(input.thinkingOptionId);
  const requestedFeatures =
    input.features && isObjectRecord(input.features) && Object.keys(input.features).length > 0
      ? input.features
      : undefined;

  const providerSpec = formatProviderSpecForControls(selectedProvider, resolvedModelId);
  const controlsDraft = {
    provider: providerSpec,
    cwd,
    ...(requestedModeId ? { modeId: requestedModeId } : {}),
    ...(requestedThinkingId ? { thinkingOptionId: requestedThinkingId } : {}),
    ...(requestedFeatures ? { providerOptions: requestedFeatures } : {}),
  };

  // 5. Query provider controls (with defensive compatibility fallback to legacy listFeatures).
  let controls: ProviderControlOption[] = [];
  let effectiveOptions: Record<string, boolean | string> = {};
  let controlsError: string | null = null;
  let controlsSucceeded = false;

  if (typeof providerApi.listControls === "function") {
    try {
      const controlsRes = await providerApi.listControls(controlsDraft);
      controls = normalizeControls(controlsRes?.controls);
      effectiveOptions = extractEffectiveOptions(controlsRes?.options);
      if (nonEmptyString(controlsRes?.error)) {
        controlsError = `获取扩展控制项失败：${controlsRes.error}`;
      } else {
        controlsSucceeded = true;
      }
    } catch (error) {
      controlsError = `获取扩展控制项失败：${toErrorMessage(error)}`;
    }
  }

  // If listControls failed or returned empty controls, try legacy listFeatures when available.
  if (
    controls.length === 0 &&
    typeof providerApi.listFeatures === "function"
  ) {
    try {
      const featuresDraft = {
        provider: providerSpec,
        cwd,
        ...(requestedModeId ? { modeId: requestedModeId } : {}),
        ...(requestedThinkingId ? { thinkingOptionId: requestedThinkingId } : {}),
        ...(requestedFeatures
          ? { featureValues: requestedFeatures, providerOptions: requestedFeatures }
          : {}),
      };
      const featuresRes = await providerApi.listFeatures(featuresDraft);
      const legacy = normalizeLegacyFeatures(featuresRes?.features);
      if (legacy.controls.length > 0) {
        controls = legacy.controls;
        effectiveOptions = {
          ...legacy.effectiveOptions,
          ...effectiveOptions,
        };
        controlsError = null;
        controlsSucceeded = true;
      } else if (!controlsSucceeded && !controlsError && nonEmptyString(featuresRes?.error)) {
        controlsError = `获取扩展控制项失败：${featuresRes.error}`;
      }
    } catch (error) {
      if (!controlsSucceeded && !controlsError) {
        controlsError = `获取扩展控制项失败：${toErrorMessage(error)}`;
      }
    }
  }

  if (controlsError) {
    errors.push(controlsError);
  }

  return {
    providers,
    selectedProvider,
    models,
    modes,
    controls,
    effectiveOptions,
    error: joinErrors(errors),
  };
}
