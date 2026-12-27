import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const MATTER_SETTINGS_ID = "matter-orchestration";

export const roleConfigStrategySchema = z.enum(["inherit", "custom"]);
export type RoleConfigStrategy = z.infer<typeof roleConfigStrategySchema>;

export const providerFeatureValueSchema = z.union([z.boolean(), z.string()]);
export type ProviderFeatureValue = z.infer<typeof providerFeatureValueSchema>;

export const providerFeaturesRecordSchema = z.record(z.string(), providerFeatureValueSchema);
export type ProviderFeaturesRecord = z.infer<typeof providerFeaturesRecordSchema>;

export const roleAgentConfigSchema = z.object({
  strategy: roleConfigStrategySchema.default("inherit"),
  provider: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  modeId: z.string().nullable().default(null),
  thinkingOptionId: z.string().nullable().default(null),
  features: providerFeaturesRecordSchema.default({}),
});
export type RoleAgentConfig = z.infer<typeof roleAgentConfigSchema>;

export const DEFAULT_ROLE_AGENT_CONFIG: RoleAgentConfig = {
  strategy: "inherit",
  provider: null,
  model: null,
  modeId: null,
  thinkingOptionId: null,
  features: {},
};

export const matterOrchestrationSettingsSchema = z.object({
  /** Smart-dispatch orchestration switch: on by default so complex/parallel work auto-dispatches visible subagents while small edits stay fast in main chat. */
  enableOrchestration: z.boolean().default(true),
  /** Host-visible mirror of the visual replies toggle so server hooks stop injecting render_visual when disabled. */
  enableVisualReplies: z.boolean().default(true),
  l1: roleAgentConfigSchema.default({ ...DEFAULT_ROLE_AGENT_CONFIG, features: {} }),
  l2: roleAgentConfigSchema.default({ ...DEFAULT_ROLE_AGENT_CONFIG, features: {} }),
  /** 0 means unlimited concurrent L1 leads; positive integer caps active L1 leads per L0 root. */
  maxL1Concurrency: z.number().int().min(0).max(50).default(0),
  /** 0 means unlimited concurrent L2 workers; positive integer caps active L2 workers per L1 lead. */
  maxL2Concurrency: z.number().int().min(0).max(50).default(0),
});
export type MatterOrchestrationSettings = z.infer<typeof matterOrchestrationSettingsSchema>;

export const DEFAULT_MATTER_ORCHESTRATION_SETTINGS: MatterOrchestrationSettings = {
  enableOrchestration: true,
  enableVisualReplies: true,
  l1: { ...DEFAULT_ROLE_AGENT_CONFIG, features: {} },
  l2: { ...DEFAULT_ROLE_AGENT_CONFIG, features: {} },
  maxL1Concurrency: 0,
  maxL2Concurrency: 0,
};

export const matterOrchestrationSettings = defineSettings({
  id: MATTER_SETTINGS_ID,
  scope: "host",
  version: 3,
  schema: matterOrchestrationSettingsSchema,
  migrate(raw) {
    const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    return normalizeOrchestrationSettings({
      ...obj,
      enableOrchestration:
        typeof obj.enableOrchestration === "boolean" ? obj.enableOrchestration : true,
    });
  },
});

export function formatRoleProviderSpec(config: RoleAgentConfig): string | null {
  if (config.strategy !== "custom") return null;
  const provider = config.provider?.trim();
  if (!provider) return null;
  const model = config.model?.trim();
  if (!model) return provider;
  return provider.includes("/") ? provider : `${provider}/${model}`;
}

export function normalizeRoleAgentConfig(
  input: Partial<RoleAgentConfig> | null | undefined,
): RoleAgentConfig {
  const fields = roleAgentConfigSchema.shape;
  const features = input?.features;
  return {
    strategy: fields.strategy.safeParse(input?.strategy).data ?? "inherit",
    provider: fields.provider.safeParse(input?.provider).data?.trim() || null,
    model: fields.model.safeParse(input?.model).data?.trim() || null,
    modeId: fields.modeId.safeParse(input?.modeId).data?.trim() || null,
    thinkingOptionId: fields.thinkingOptionId.safeParse(input?.thinkingOptionId).data?.trim() || null,
    features: Object.fromEntries(
      Object.entries(features && typeof features === "object" && !Array.isArray(features) ? features : {})
        .filter(([, value]) => providerFeatureValueSchema.safeParse(value).success),
    ),
  };
}

export function normalizeOrchestrationSettings(
  input: Partial<MatterOrchestrationSettings> | null | undefined,
): MatterOrchestrationSettings {
  const fields = matterOrchestrationSettingsSchema.shape;
  return {
    enableOrchestration: fields.enableOrchestration.safeParse(input?.enableOrchestration).data ?? true,
    enableVisualReplies: fields.enableVisualReplies.safeParse(input?.enableVisualReplies).data ?? true,
    l1: normalizeRoleAgentConfig(input?.l1),
    l2: normalizeRoleAgentConfig(input?.l2),
    maxL1Concurrency: fields.maxL1Concurrency.safeParse(input?.maxL1Concurrency).data ?? 0,
    maxL2Concurrency: fields.maxL2Concurrency.safeParse(input?.maxL2Concurrency).data ?? 0,
  };
}
