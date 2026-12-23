import { defineSettings } from "@getpaseo/plugin";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { StyleSheet, Text, View } from "react-native";
import { z } from "zod";
import { MatterOrchestrationSettingsSection } from "./matter/settings-section";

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
  const values = settings.status === "ready" ? settings.values : defaultPreferences;
  const disabled = settings.status !== "ready" || settings.saving;

  async function patch(next: Partial<CompanionPreferences>) {
    if (settings.status !== "ready") return;
    const ok = await settings.save({ ...settings.values, ...next }, settings.revision);
    if (!ok) {
      toast.error(settings.saveError || "保存设置失败，请稍后重试。");
    }
  }

  return (
    <ScrollView
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={styles.content}
    >
      <SettingsSection
        title="功能模块"
        info={
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            按需独立开关各协作模块；左侧栏增强视图与右侧任务看板均可随时切回 Paseo 默认布局。
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label="主线分叉旁聊"
            hint="右侧开启自带主线前情（48K 三段式 + 实时回查工具）的独立支线对话，支持 /side 与 /btw，空旁聊自动清理。"
            value={values.enableCompanion}
            disabled={disabled}
            onValueChange={(value) => void patch({ enableCompanion: value })}
          />
          <SettingsSwitch
            label="桌面 / Web 原地划词三钮浮层"
            hint="在助手回复内拖选文字浮出「引用 / 批注 / 问旁聊」（旁聊内浮出「带回主框 / 批注带回」），按 ⌘C / Esc / 滚动即消失。"
            value={values.enableSelectionBar}
            disabled={disabled || !values.enableCompanion}
            onValueChange={(value) => void patch({ enableSelectionBar: value })}
          />
          <SettingsSwitch
            label="独立新鲜上下文 AI 代码审阅"
            hint="输入框上方展示「AI 审阅」胶囊，支持未提交/全分支与跨模型交叉审阅，结果直接内联到主聊天流。"
            value={values.enableAiReview}
            disabled={disabled}
            onValueChange={(value) => void patch({ enableAiReview: value })}
          />
          <SettingsSwitch
            label="对话内可视化卡片（Visual Replies）"
            hint="渲染 Agent 通过 render_visual 工具或 /visual 生成的自适应主题交互 HTML / 图表卡片，支持弹窗放大。"
            value={values.enableVisualReplies}
            disabled={disabled}
            onValueChange={(value) => void patch({ enableVisualReplies: value })}
          />
          <SettingsSwitch
            label="任务看板与多子智能体总控（一级开关）"
            hint="输入框上方显示「任务看板」五态流光胶囊，右侧 Explorer 提供高密度任务看板、L2 权限冒泡与原生归档联动（自动隔离旁聊与审阅员）。"
            value={values.enableMatterBoard}
            disabled={disabled}
            onValueChange={(value) => void patch({ enableMatterBoard: value })}
          />
          <SettingsSwitch
            label="对话底部活跃子智能体树"
            hint="存在并行子智能体运行时，在主输入框正上方展开实时子任务进度树与耗时（空闲自动 0px 隐身，支持一键隐藏/停止）。"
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
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>读取设置失败：{settings.error}</Text>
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
