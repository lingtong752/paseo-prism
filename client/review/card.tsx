import { useEffect, useMemo, useRef, useState } from "react";
import {
  useAgent,
  usePaseo,
  useTranslation,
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
import { resolveReviewError, resolveReviewSummary, reviewMessages, type ReviewTranslation } from "./messages";
import { cancelActiveReview } from "./store";

export function createInlineReviewCard(composers: PluginClientContext["composers"], i18n?: PluginClientContext["i18n"]) {
  return function InlineReviewCard({
    agentId,
    item,
    theme,
    layout,
  }: PluginTimelineItemProps<ReviewResultPayload>) {
    const paseo = usePaseo();
    const { t } = useTranslation(reviewMessages);
    const translate: ReviewTranslation["t"] = (key, ...args) =>
      i18n ? i18n.t(reviewMessages, key, ...args) : t(key, ...args);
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
        toast.error(translate("openReviewerFailed"));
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
        ? data.baseRef ? t("branchVs", { base: data.baseRef }) : t("branch")
        : t("uncommitted");
    const fileCountLabel = t("fileCount", { count: data.fileCount });
    const modelLabel = data.mainProvider ? t("sameMainModel", { provider: data.mainProvider }) : data.modelLabel;
    const localizedSummary = resolveReviewSummary(t, data.summaryMessage, data.findings.length);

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
              {t("runningCard", { model: modelLabel, scope: scopeLabel, files: fileCountLabel })}
            </Text>
            <Text numberOfLines={1} style={captionStyle(theme)}>
              {localizedSummary ?? t("runningCardHint")}
            </Text>
          </View>
          <CompactButton
            label={t("cancel")}
            theme={theme}
            compact={compact}
            onPress={() => cancelActiveReview(agentId)}
          />
        </View>
      );
    }

    if (data.status === "error") {
      const detail = resolveReviewError(t, data.errorMessage) ?? (data.error || (localizedSummary ? "" : data.summary));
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
              {localizedSummary
                ? t("errorStateWithModel", { state: localizedSummary, model: modelLabel })
                : t("unfinished", { model: modelLabel })}
            </Text>
            {detail ? <Text style={captionStyle(theme)}>{detail}</Text> : null}
          </View>
          {data.reviewerAgentId && workspaceId ? (
            <CompactButton
              label={t("openReviewer")}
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
      const fixPrompt = formatFixPrompt(selectedFindings, translate);
      if (!fixPrompt) {
        toast.show(translate("selectFinding"), { variant: "info" });
        return;
      }
      const [composer] = composers({ agentId });
      if (!composer) {
        toast.error(translate("composerUnavailable"));
        return;
      }
      const hasExisting = composer.prompt.trim().length > 0;
      composer.insertText(`${hasExisting ? "\n\n" : ""}${fixPrompt.trim()}\n\n`);
      toast.show(translate("fixInserted", { count: selectedFindings.length }), { variant: "success" });
      void composer.focus().catch(() => {});
    }

    async function sendFixNow() {
      if (sendingFix) return;
      const fixPrompt = formatFixPrompt(selectedFindings, translate);
      if (!fixPrompt) {
        toast.show(translate("selectFinding"), { variant: "info" });
        return;
      }
      setSendingFix(true);
      try {
        await paseo.agents.ref(agentId).send(fixPrompt.trim());
        toast.show(translate("fixSent", { count: selectedFindings.length }), { variant: "success" });
      } catch {
        toast.error(translate("sendFixFailed"));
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
            {t("passed", {
              model: modelLabel,
              scope: scopeLabel,
              files: fileCountLabel,
              suggestions: data.findings.length ? t("suggestionCount", { count: data.findings.length }) : "",
            })}
          </Text>
          <Text style={captionStyle(theme)}>{t("expand")}</Text>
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
              {t("resultTitle", { model: modelLabel })}
            </Text>
            <Text numberOfLines={1} style={captionStyle(theme)}>
              {t("resultSubtitle", { scope: scopeLabel, files: fileCountLabel, summary: localizedSummary ?? data.summary })}
            </Text>
          </View>
          {highCount > 0 ? <StatusPill label={t("highCount", { count: highCount })} color="statusDanger" theme={theme} /> : null}
          {medCount > 0 ? <StatusPill label={t("mediumCount", { count: medCount })} color="statusWarning" theme={theme} /> : null}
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
                <Text style={captionStyle(theme)}>{t("clean")}</Text>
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
                          <StatusPill label={t(finding.severity)} color={sev.color} theme={theme} />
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
                  {data.findings.length > 0 ? t("selected", { count: selectedFindings.length }) : t("independentSession")}
                </Text>
                <View style={styles.footActions}>
                  {data.reviewerAgentId && workspaceId ? (
                    <CompactButton
                      label={t("openReviewer")}
                      theme={theme}
                      compact={compact}
                      onPress={openReviewerChat}
                      testID="inline-review-open-chat-btn"
                    />
                  ) : null}
                  {data.findings.length > 0 ? (
                    <>
                      <CompactButton
                        label={t("insertFix")}
                        icon={companionIcons.insertDraft}
                        disabled={selectedFindings.length === 0}
                        theme={theme}
                        compact={compact}
                        onPress={attachFixChip}
                        testID="inline-review-chip-btn"
                      />
                      <CompactButton
                        label={sendingFix ? t("sendingFix") : t("fixSelected", { count: selectedFindings.length })}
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
