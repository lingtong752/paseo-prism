import { useEffect, useMemo, useRef, useState } from "react";
import {
  useAgent,
  usePaseo,
  useWorkspaceLayout,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { ReviewResultPayload } from "../../shared/contracts";
import { companionIcons } from "../icons";
import { openMatterAgentInMainPane } from "../matter/open-agent";
import { CompactButton, StatusPill, captionStyle, headingStyle } from "../ui-kit";
import { formatFindingLocation, formatFixPrompt, severityMeta } from "./model";
import { cancelActiveReview } from "./store";

export function createInlineReviewCard(composers: PluginClientContext["composers"]) {
  return function InlineReviewCard({
    agentId,
    item,
    theme,
    layout,
  }: PluginTimelineItemProps<ReviewResultPayload>) {
    const paseo = usePaseo();
    const toast = useToast();
    const workspaceId = useAgent(agentId, (a) => a.workspaceId) ?? "";
    const workspaceLayout = useWorkspaceLayout(workspaceId);
    const data = item.data;
    const compact = layout.compact;

    const highCount = data.findings.filter((f) => f.severity === "high").length;
    const medCount = data.findings.filter((f) => f.severity === "medium").length;
    const hasRealRisks = highCount > 0 || medCount > 0;

    // Auto-collapse when 0 high/medium findings so clean passes stay a crisp 1-line green strip!
    const [collapsed, setCollapsed] = useState(
      () => data.status === "completed" && !hasRealRisks,
    );
    const userToggledRef = useRef(false);
    const prevStatusRef = useRef(data.status);
    const [sendingFix, setSendingFix] = useState(false);

    useEffect(() => {
      if (
        prevStatusRef.current === "running" &&
        data.status === "completed" &&
        !userToggledRef.current &&
        !hasRealRisks
      ) {
        setCollapsed(true);
      }
      prevStatusRef.current = data.status;
    }, [data.status, hasRealRisks]);

    function toggleCollapsed(next?: boolean) {
      userToggledRef.current = true;
      setCollapsed((prev) => (typeof next === "boolean" ? next : !prev));
    }

    function openReviewerChat() {
      if (!data.reviewerAgentId || !workspaceId) return;
      try {
        openMatterAgentInMainPane(workspaceLayout, data.reviewerAgentId);
      } catch {
        toast.error("暂时无法打开审阅原对话。");
      }
    }

    const defaultChecked = useMemo(() => {
      const map: Record<string, boolean> = {};
      for (const f of data.findings) {
        map[f.id] = f.severity !== "low";
      }
      return map;
    }, [data.findings]);

    const [overrides, setOverrides] = useState<Record<string, boolean>>({});
    const isChecked = (id: string) => (id in overrides ? overrides[id] : Boolean(defaultChecked[id]));
    const selectedFindings = data.findings.filter((f) => isChecked(f.id));

    const scopeLabel =
      data.scope === "branch"
        ? `全分支${data.baseRef ? `（相对 ${data.baseRef}）` : ""}`
        : "未提交改动";

    if (data.status === "running") {
      return (
        <View
          style={[
            styles.runningBar,
            { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 },
          ]}
          testID="paseo-review-card-running"
        >
          <Loading />
          <View style={styles.grow}>
            <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "600", color: theme.colors.foreground }}>
              正在用 {data.modelLabel} 独立审阅{scopeLabel}（{data.fileCount} 文件）…
            </Text>
            <Text numberOfLines={1} style={captionStyle(theme)}>
              后台干净上下文扫描中，不污染 subagent，你可随时切去处理其他任务
            </Text>
          </View>
          <CompactButton
            label="取消"
            theme={theme}
            compact={compact}
            onPress={() => cancelActiveReview(agentId)}
          />
        </View>
      );
    }

    if (data.status === "error") {
      return (
        <View
          style={[
            styles.errorBar,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
          ]}
          testID="paseo-review-card-error"
        >
          <Icon icon={companionIcons.alert} size={15} color={theme.colors.statusDanger} />
          <View style={styles.grow}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: theme.colors.statusDanger }}>
              独立审阅未完成（{data.modelLabel}）
            </Text>
            <Text style={captionStyle(theme)}>{data.error || data.summary}</Text>
          </View>
          {data.reviewerAgentId && workspaceId ? (
            <CompactButton
              label="查看原对话"
              theme={theme}
              compact={compact}
              onPress={openReviewerChat}
              testID="inline-review-open-chat-btn"
            />
          ) : null}
        </View>
      );
    }

    function attachFixChip() {
      const fixPrompt = formatFixPrompt(selectedFindings);
      if (!fixPrompt) {
        toast.show("请先勾选至少一条需要修复的问题。", { variant: "info" });
        return;
      }
      const [composer] = composers({ agentId });
      if (!composer) {
        toast.error("主会话输入框暂不可用。");
        return;
      }
      const hasExisting = composer.prompt.trim().length > 0;
      composer.insertText(`${hasExisting ? "\n\n" : ""}${fixPrompt.trim()}\n\n`);
      toast.show(`已将 ${selectedFindings.length} 项审阅问题插入主草稿（未自动发送）`, { variant: "success" });
      void composer.focus().catch(() => {});
    }

    async function sendFixNow() {
      if (sendingFix) return;
      const fixPrompt = formatFixPrompt(selectedFindings);
      if (!fixPrompt) {
        toast.show("请先勾选至少一条需要修复的问题。", { variant: "info" });
        return;
      }
      setSendingFix(true);
      try {
        await paseo.agents.ref(agentId).send(fixPrompt.trim());
        toast.show(`已派主会话修复 ${selectedFindings.length} 项审阅问题`, { variant: "success" });
      } catch {
        toast.error("发送修复指令失败。");
      } finally {
        setSendingFix(false);
      }
    }

    // 0 high/medium pass bar when collapsed
    if (!hasRealRisks && collapsed) {
      return (
        <Pressable
          accessibilityRole="button"
          onPress={() => toggleCollapsed(false)}
          style={[
            styles.passBar,
            { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface1 },
          ]}
          testID="paseo-review-card-pass"
        >
          <Icon icon={companionIcons.aiReview} size={15} color={theme.colors.statusSuccess} />
          <Text numberOfLines={1} style={[styles.grow, { fontSize: 12.5, fontWeight: "600", color: theme.colors.statusSuccess }]}>
            独立审阅通过 · {data.modelLabel}（{scopeLabel} {data.fileCount} 文件 · 0 高/中危
            {data.findings.length > 0 ? ` · ${data.findings.length} 条建议` : ""}）
          </Text>
          <Text style={captionStyle(theme)}>展开</Text>
          <Icon icon={companionIcons.chevronDown} size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      );
    }

    return (
      <View
        style={[
          styles.card,
          {
            borderColor: hasRealRisks ? theme.colors.accent : theme.colors.statusSuccess,
            backgroundColor: theme.colors.surface1,
          },
        ]}
        testID="paseo-review-card-completed"
      >
        <Pressable
          accessibilityRole="button"
          onPress={() => toggleCollapsed()}
          style={[styles.cardHead, { borderBottomColor: collapsed ? "transparent" : theme.colors.border }]}
        >
          <Icon
            icon={companionIcons.aiReview}
            size={15}
            color={hasRealRisks ? theme.colors.accent : theme.colors.statusSuccess}
          />
          <View style={styles.grow}>
            <Text numberOfLines={1} style={headingStyle(theme)}>
              独立审阅结果 · {data.modelLabel}
            </Text>
            <Text numberOfLines={1} style={captionStyle(theme)}>
              {scopeLabel} · {data.fileCount} 文件 · {data.summary}
            </Text>
          </View>
          {highCount > 0 ? <StatusPill label={`${highCount} 高危`} color="statusDanger" theme={theme} /> : null}
          {medCount > 0 ? <StatusPill label={`${medCount} 中危`} color="statusWarning" theme={theme} /> : null}
          <Icon
            icon={collapsed ? companionIcons.chevronDown : companionIcons.chevronUp}
            size={14}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>

        {!collapsed ? (
          <>
            <View style={styles.cardBody}>
              {data.findings.length === 0 ? (
                <Text style={captionStyle(theme)}>未检出明显问题，可以放心继续或提交。</Text>
              ) : (
                data.findings.map((finding) => {
                  const checked = isChecked(finding.id);
                  const sev = severityMeta(finding.severity);
                  return (
                    <Pressable
                      key={finding.id}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked }}
                      onPress={() => setOverrides((prev) => ({ ...prev, [finding.id]: !checked }))}
                      style={[
                        styles.findingRow,
                        {
                          borderColor: checked ? theme.colors.accent : theme.colors.border,
                          backgroundColor: checked ? theme.colors.surface2 : theme.colors.surface0,
                        },
                      ]}
                    >
                      <Icon
                        icon={checked ? companionIcons.checkboxChecked : companionIcons.checkbox}
                        size={15}
                        color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <View style={styles.grow}>
                        <View style={styles.findingTitleLine}>
                          <StatusPill label={sev.label} color={sev.color} theme={theme} />
                          <Text
                            numberOfLines={compact ? 2 : 1}
                            style={[styles.findingTitle, { color: theme.colors.foreground }]}
                          >
                            {finding.title}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={[styles.loc, { color: theme.colors.foregroundMuted }]}
                          >
                            {formatFindingLocation(finding)}
                          </Text>
                        </View>
                        {finding.detail ? (
                          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, lineHeight: 17 }}>
                            {finding.detail}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })
              )}
            </View>

            {data.findings.length > 0 || (data.reviewerAgentId && workspaceId) ? (
              <View style={[styles.cardFoot, { borderTopColor: theme.colors.border }]}>
                <Text style={captionStyle(theme)}>
                  {data.findings.length > 0 ? `已勾 ${selectedFindings.length} 项` : "独立审阅会话"}
                </Text>
                <View style={styles.footActions}>
                  {data.reviewerAgentId && workspaceId ? (
                    <CompactButton
                      label="查看原对话"
                      theme={theme}
                      compact={compact}
                      onPress={openReviewerChat}
                      testID="inline-review-open-chat-btn"
                    />
                  ) : null}
                  {data.findings.length > 0 ? (
                    <>
                      <CompactButton
                        label="插入主草稿"
                        icon={companionIcons.insertDraft}
                        disabled={selectedFindings.length === 0}
                        theme={theme}
                        compact={compact}
                        onPress={attachFixChip}
                        testID="inline-review-chip-btn"
                      />
                      <CompactButton
                        label={sendingFix ? "发送中…" : `一键修这 ${selectedFindings.length} 项`}
                        icon={companionIcons.fix}
                        primary
                        disabled={selectedFindings.length === 0 || sendingFix}
                        theme={theme}
                        compact={compact}
                        onPress={() => void sendFixNow()}
                        testID="inline-review-fix-btn"
                      />
                    </>
                  ) : null}
                </View>
              </View>
            ) : null}
          </>
        ) : null}
      </View>
    );
  };
}

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  runningBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 9,
    marginVertical: 4,
  },
  errorBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 9,
    marginVertical: 4,
  },
  passBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 9,
    marginVertical: 4,
  },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    overflow: "hidden",
    marginVertical: 4,
  },
  cardHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  cardBody: { padding: 10, gap: 7 },
  findingRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    padding: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
  },
  findingTitleLine: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    marginBottom: 2,
  },
  findingTitle: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 120,
    fontSize: 12.5,
    fontWeight: "600",
  },
  loc: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontSize: 11,
    flexShrink: 1,
    maxWidth: "100%",
  },
  cardFoot: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footActions: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
});
