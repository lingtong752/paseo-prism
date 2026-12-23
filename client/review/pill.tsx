import { useCallback, useEffect, useRef, useState } from "react";
import {
  useAgent,
  useAgents,
  useHosts,
  usePaseo,
  useRpc,
  useSettings,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  publishReviewCardRpc,
  workspaceDiffRpc,
  type ReviewDiffScope,
} from "../../shared/contracts";
import { isNativeSubagent, isReviewAgent, sideChatSource } from "../companion/model";
import { companionIcons } from "../icons";
import { useCompanionPreferences } from "../settings";
import { useSidebarDisplayPrefs } from "../status/display-prefs";
import { classifyAgentLiveStatus, formatReviewPillPresentation } from "../status/model";
import { StatusComposerPill } from "../status/status-pill";
import { SegmentedTabs, captionStyle, headingStyle } from "../ui-kit";
import {
  defaultReviewPreferences,
  reviewPreferencesSettings,
  runInlineReview,
  useIsReviewRunning,
} from "./store";

interface ModelOption {
  readonly providerModel: string;
  readonly label: string;
}

interface DiffPreviewState {
  readonly loading: boolean;
  readonly isGitRepo: boolean;
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly baseRef: string | null;
  readonly failed: boolean;
}

function parseDiffLineTotals(stat: string, diff: string): { additions: number; deletions: number } {
  const insMatch = /(\d+)\s+insertion/.exec(stat);
  const delMatch = /(\d+)\s+deletion/.exec(stat);
  if (insMatch || delMatch) {
    return {
      additions: insMatch ? Number(insMatch[1]) : 0,
      deletions: delMatch ? Number(delMatch[1]) : 0,
    };
  }
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

function ReviewLaunchPopover({
  agentId,
  workspaceId,
  host,
  theme,
  layout,
  close,
}: PluginComposerPillPopoverProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const fetchDiff = useRpc(workspaceDiffRpc);
  const publishCard = useRpc(publishReviewCardRpc);
  const prefs = useSettings(reviewPreferencesSettings);
  const online = useHosts().some((entry) => entry.serverId === host.id && entry.status === "online");
  const running = useIsReviewRunning(agentId);

  const mainModelName = useAgent(agentId, (agent) => {
    const raw = agent.model || agent.provider || "";
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parts = trimmed.split("/");
    return parts[parts.length - 1] || trimmed;
  });

  const saved = prefs.status === "ready" ? prefs.values : defaultReviewPreferences;
  const [scope, setScope] = useState<ReviewDiffScope>(saved.lastScope);
  const syncedScopeRef = useRef(prefs.status === "ready");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);
  const [starting, setStarting] = useState(false);
  const [diffPreview, setDiffPreview] = useState<DiffPreviewState>({
    loading: online,
    isGitRepo: true,
    fileCount: 0,
    additions: 0,
    deletions: 0,
    baseRef: null,
    failed: false,
  });

  const compact = layout.compact;

  useEffect(() => {
    if (prefs.status === "ready" && !syncedScopeRef.current) {
      syncedScopeRef.current = true;
      setScope(prefs.values.lastScope);
    }
  }, [prefs]);

  useEffect(() => {
    if (!online) {
      setDiffPreview((prev) => ({ ...prev, loading: false, failed: false }));
      return;
    }
    let cancelled = false;
    setDiffPreview((prev) => ({ ...prev, loading: true, failed: false }));
    void fetchDiff({ workspaceId, scope })
      .then((res) => {
        if (cancelled) return;
        const totals = parseDiffLineTotals(res.stat, res.diff);
        setDiffPreview({
          loading: false,
          isGitRepo: res.isGitRepo,
          fileCount: res.fileCount,
          additions: totals.additions,
          deletions: totals.deletions,
          baseRef: res.baseRef,
          failed: false,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setDiffPreview((prev) => ({ ...prev, loading: false, failed: true }));
      });
    return () => {
      cancelled = true;
    };
  }, [fetchDiff, online, scope, workspaceId]);

  const loadModels = useCallback(async () => {
    setLoadingModels(true);
    try {
      const availability = await paseo.providers.listAvailable();
      const ready = availability.providers.filter((p) => p.available).map((p) => p.provider);
      const list: ModelOption[] = [];
      for (const provider of ready) {
        try {
          const res = await paseo.providers.listModels(provider);
          const models = res.models ?? [];
          if (models.length === 0) {
            list.push({ providerModel: `${provider}/default`, label: `${provider} · 默认` });
          } else {
            for (const m of models.slice(0, 6)) {
              list.push({ providerModel: `${provider}/${m.id}`, label: `${provider} · ${m.label || m.id}` });
            }
          }
        } catch {
          list.push({ providerModel: `${provider}/default`, label: `${provider} · 默认` });
        }
      }
      setModelOptions(list);
    } catch {
      toast.error("读取可用模型列表失败。");
    } finally {
      setLoadingModels(false);
    }
  }, [paseo, toast]);

  async function savePrefs(patch: Partial<typeof saved>) {
    if (prefs.status !== "ready") return;
    await prefs.save({ ...prefs.values, ...patch }, prefs.revision);
  }

  function handleSelectModel(option: ModelOption | null) {
    setPickerOpen(false);
    void savePrefs({
      providerModel: option ? option.providerModel : null,
      modelLabel: option ? option.label : "跟随主会话",
    });
  }

  const followMainLabel = mainModelName ? `跟随主会话（${mainModelName}）` : "跟随主会话";
  const currentModelDisplay = saved.providerModel ? saved.modelLabel : followMainLabel;
  const noDiffAvailable = !diffPreview.loading && !diffPreview.failed && (!diffPreview.isGitRepo || diffPreview.fileCount === 0);
  const startDisabled = starting || running || !online || noDiffAvailable;

  async function startNow() {
    if (startDisabled) return;
    setStarting(true);
    void savePrefs({ lastScope: scope });
    close();
    try {
      await runInlineReview({
        agentId,
        workspaceId,
        scope,
        providerModel: saved.providerModel,
        modelLabel: saved.modelLabel,
        paseo,
        fetchDiff,
        publishCard,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "启动 AI 审阅失败。");
    } finally {
      setStarting(false);
    }
  }

  const ctaLabel = !online
    ? "主机离线"
    : running
      ? "审阅运行中…"
      : !diffPreview.loading && !diffPreview.failed && !diffPreview.isGitRepo
        ? "当前目录不是 Git 仓库"
        : noDiffAvailable
          ? scope === "uncommitted"
            ? "当前无未提交改动"
            : "当前分支无改动"
          : "开始独立审阅";

  return (
    <ScrollView
      style={compact ? styles.popoverScrollCompact : styles.popoverScrollDesktop}
      contentContainerStyle={[
        compact ? styles.popoverCompact : styles.popover,
        { backgroundColor: theme.colors.surface0 },
      ]}
      testID="paseo-review-popover"
    >
      {compact ? null : (
        <View style={styles.popHeader}>
          <Text style={headingStyle(theme)}>AI 代码审阅</Text>
          <View style={[styles.contextBadge, { backgroundColor: theme.colors.surface2 }]}>
            <Text style={[styles.contextBadgeText, { color: theme.colors.accent }]}>独立新鲜上下文</Text>
          </View>
        </View>
      )}

      <SegmentedTabs<ReviewDiffScope>
        compact={compact}
        theme={theme}
        activeKey={scope}
        onChange={(nextScope) => {
          syncedScopeRef.current = true;
          setScope(nextScope);
        }}
        items={[
          { key: "uncommitted", label: "未提交改动" },
          { key: "branch", label: "全分支" },
        ]}
      />

      {!online ? (
        <View style={[styles.diffEmptyBanner, { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border }]}>
          <Text style={[styles.diffEmptyText, { color: theme.colors.statusDanger }]}>
            当前主机已离线，恢复连接后可发起独立代码审阅
          </Text>
        </View>
      ) : diffPreview.loading ? (
        <View style={styles.diffStrip}>
          <Text style={[styles.diffText, { color: theme.colors.foregroundMuted }]}>正在检测工作区改动…</Text>
        </View>
      ) : diffPreview.failed ? (
        <View style={[styles.diffEmptyBanner, { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border }]}>
          <Text style={[styles.diffEmptyText, { color: theme.colors.statusWarning }]}>
            工作区 Diff 预览加载失败，可稍后切换范围重试或直接发起审阅
          </Text>
        </View>
      ) : !diffPreview.isGitRepo ? (
        <View style={[styles.diffEmptyBanner, { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border }]}>
          <Text style={[styles.diffEmptyText, { color: theme.colors.statusWarning }]}>
            当前目录不是 Git 仓库，暂不支持代码审阅
          </Text>
        </View>
      ) : diffPreview.fileCount === 0 ? (
        <View style={[styles.diffEmptyBanner, { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border }]}>
          <Text style={[styles.diffEmptyText, { color: theme.colors.statusWarning }]}>
            {scope === "uncommitted"
              ? "当前工作区无未提交改动，可切换「全分支」"
              : `当前分支相对 ${diffPreview.baseRef ?? "主分支"} 暂无改动`}
          </Text>
        </View>
      ) : (
        <View style={styles.diffStrip}>
          <Text numberOfLines={1} style={[styles.diffText, { color: theme.colors.foregroundMuted }]}>
            {scope === "uncommitted"
              ? `将扫描 ${diffPreview.fileCount} 个改动文件`
              : `对比 ${diffPreview.baseRef ?? "主分支"} 共 ${diffPreview.fileCount} 个文件`}
          </Text>
          {diffPreview.additions > 0 || diffPreview.deletions > 0 ? (
            <View style={styles.diffNums}>
              <Text style={[styles.diffAdd, { color: theme.colors.statusSuccess }]}>+{diffPreview.additions}</Text>
              <Text style={[styles.diffDel, { color: theme.colors.statusDanger }]}>-{diffPreview.deletions}</Text>
            </View>
          ) : null}
        </View>
      )}

      <View style={[styles.modelCard, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="切换审阅模型"
          onPress={() => {
            const next = !pickerOpen;
            setPickerOpen(next);
            if (next && modelOptions.length === 0) void loadModels();
          }}
          style={({ pressed }) => [
            styles.modelRowPressable,
            pressed && { backgroundColor: theme.colors.surface2 },
          ]}
          testID="review-popover-model-toggle"
        >
          <View style={styles.grow}>
            <Text style={[styles.modelCap, { color: theme.colors.foregroundMuted }]}>审阅模型</Text>
            <Text numberOfLines={1} style={[styles.modelVal, { color: theme.colors.foreground }]}>
              {currentModelDisplay}
            </Text>
          </View>
          <View style={styles.modelChevronRow}>
            <Text style={[styles.modelSwitchText, { color: theme.colors.foregroundMuted }]}>
              {pickerOpen ? "收起" : "切换"}
            </Text>
            <Icon
              icon={pickerOpen ? companionIcons.chevronUp : companionIcons.chevronDown}
              size={14}
              color={theme.colors.foregroundMuted}
            />
          </View>
        </Pressable>

        {pickerOpen ? (
          <ScrollView
            nestedScrollEnabled
            style={[styles.modelList, { borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
          >
            <Pressable
              accessibilityRole="button"
              onPress={() => handleSelectModel(null)}
              style={({ pressed }) => [
                styles.modelOption,
                { borderBottomColor: theme.colors.border },
                pressed && { backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.modelOptionText,
                  {
                    color: !saved.providerModel ? theme.colors.accent : theme.colors.foreground,
                    fontWeight: !saved.providerModel ? "600" : "500",
                  },
                ]}
              >
                {followMainLabel}
              </Text>
              {!saved.providerModel ? (
                <Icon icon={companionIcons.checkCircle} size={14} color={theme.colors.accent} />
              ) : null}
            </Pressable>
            {loadingModels ? (
              <View style={styles.loadingRow}>
                <Loading />
                <Text style={captionStyle(theme)}>加载可用模型…</Text>
              </View>
            ) : (
              modelOptions.map((opt, idx) => {
                const active = saved.providerModel === opt.providerModel;
                const isLast = idx === modelOptions.length - 1;
                return (
                  <Pressable
                    key={opt.providerModel}
                    accessibilityRole="button"
                    onPress={() => handleSelectModel(opt)}
                    style={({ pressed }) => [
                      styles.modelOption,
                      !isLast && { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
                      isLast && { borderBottomWidth: 0 },
                      pressed && { backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.modelOptionText,
                        {
                          color: active ? theme.colors.accent : theme.colors.foreground,
                          fontWeight: active ? "600" : "500",
                        },
                      ]}
                    >
                      {opt.label}
                    </Text>
                    {active ? <Icon icon={companionIcons.checkCircle} size={14} color={theme.colors.accent} /> : null}
                  </Pressable>
                );
              })
            )}
          </ScrollView>
        ) : null}
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={ctaLabel}
        accessibilityState={{ disabled: startDisabled }}
        disabled={startDisabled}
        onPress={() => void startNow()}
        style={({ pressed }) => [
          styles.primaryCta,
          compact ? styles.primaryCtaCompact : styles.primaryCtaDesktop,
          {
            backgroundColor: theme.colors.accent,
            opacity: startDisabled ? 0.45 : pressed ? 0.86 : 1,
          },
        ]}
        testID="review-popover-start-btn"
      >
        <Icon icon={companionIcons.aiReview} size={15} color={theme.colors.accentForeground} />
        <Text style={[styles.primaryCtaText, { color: theme.colors.accentForeground }]}>{ctaLabel}</Text>
      </Pressable>
    </ScrollView>
  );
}

export function AiReviewComposerPill({ agentId, host, theme, layout, openPopover }: PluginComposerPillItemProps) {
  const preferences = useCompanionPreferences();
  const displayPrefs = useSidebarDisplayPrefs();
  const localRunning = useIsReviewRunning(agentId);
  const role = useAgent(agentId, (agent) => ({
    hidden: Boolean(sideChatSource(agent)) || isReviewAgent(agent) || isNativeSubagent(agent),
  }));
  const reviewGroups = useAgents({
    hosts: [host.id],
    where: (candidate) =>
      candidate.status !== "closed" &&
      candidate.parentAgent?.hostId === host.id &&
      candidate.parentAgent.id === agentId &&
      isReviewAgent(candidate),
    groupBy: (candidate) => classifyAgentLiveStatus(candidate, false),
  });

  const runningCount =
    (reviewGroups.find((g) => g.key === "running")?.items.length ?? 0) + (localRunning ? 1 : 0);
  const errorCount = reviewGroups.find((g) => g.key === "error")?.items.length ?? 0;
  const presentation = formatReviewPillPresentation({
    running: runningCount,
    error: errorCount,
  });
  const liveStatus = runningCount > 0 ? "running" : errorCount > 0 ? "error" : "idle";

  if (!preferences.enableAiReview || !role || role.hidden) return null;

  return (
    <StatusComposerPill
      icon={companionIcons.aiReview}
      label={presentation.label}
      title="用独立新鲜上下文模型扫描当前 Diff，结果直接呈现在主聊天流"
      status={liveStatus}
      platform={layout.platform}
      theme={theme}
      lenPct={54}
      durSec={2.3}
      effectMode={displayPrefs.runningEffect}
      testID="plugin-composer-pill-paseo-companion-ai-review"
      onPress={() => openPopover(ReviewLaunchPopover)}
    />
  );
}

const styles = StyleSheet.create({
  popoverScrollDesktop: { width: 320, maxWidth: "100%", maxHeight: 420 },
  popoverScrollCompact: { width: "100%", maxHeight: 460 },
  popover: { width: "100%", padding: 12, gap: 10 },
  popoverCompact: { width: "100%", paddingHorizontal: 16, paddingTop: 2, paddingBottom: 16, gap: 10 },
  popHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  contextBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  contextBadgeText: { fontSize: 10.5, fontWeight: "600" },
  diffStrip: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 2,
    marginTop: -2,
  },
  diffText: { flex: 1, fontSize: 11.5 },
  diffNums: { flexDirection: "row", alignItems: "center", gap: 5 },
  diffAdd: { fontSize: 11.5, fontWeight: "600" },
  diffDel: { fontSize: 11.5, fontWeight: "600" },
  diffEmptyBanner: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  diffEmptyText: { fontSize: 11.5, fontWeight: "500" },
  modelCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    overflow: "hidden",
  },
  modelRowPressable: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  grow: { flex: 1, minWidth: 0 },
  modelCap: { fontSize: 11 },
  modelVal: { fontSize: 13, fontWeight: "600", marginTop: 1 },
  modelChevronRow: { flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 },
  modelSwitchText: { fontSize: 12, fontWeight: "500" },
  modelList: {
    maxHeight: 176,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  modelOption: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modelOptionText: { flex: 1, fontSize: 12.5 },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 10 },
  primaryCta: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
    borderRadius: 10,
  },
  primaryCtaDesktop: { height: 36 },
  primaryCtaCompact: { height: 44 },
  primaryCtaText: { fontSize: 13.5, fontWeight: "600" },
});
