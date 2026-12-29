import { useCallback, useEffect, useState } from "react";
import {
  useAgent,
  usePaseo,
  useTranslation,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { companionIcons } from "../icons";
import { MONOSPACE_FONT_FAMILY } from "../monospace-font";
import { useCompanionPreferences } from "../settings";
import { StatusComposerPill } from "../status/status-pill";
import { CompactButton, captionStyle, headingStyle } from "../ui-kit";
import { companionMessages, type CompanionTranslate } from "./messages";
import {
  asideDisplayTitle,
  canLaunchSideChat,
  extractAssistantReplies,
  formatBlockForDisplay,
  isReviewAgent,
  sideChatSource,
  type AssistantReplyItem,
  type ReplyBlock,
} from "./model";
import { quoteAttachmentParams } from "./pending-quotes";
import { createForkedSideChat, focusComposer, openSideChatInExplorer } from "./pill";
import { stageQuoteToComposer } from "./quote-attachment";

const MAX_PICKER_REPLIES = 6;
const TIMELINE_FETCH_LIMIT = 30;

export function shouldShowQuickQuotePill(params: {
  platform: string;
  compact?: boolean;
  enableCompanion?: boolean;
  enableSelectionBar: boolean;
  isReviewer: boolean;
  hasAgentMeta: boolean;
}): boolean {
  const isDesktopWeb = params.platform === "web" && !params.compact;
  return (
    !isDesktopWeb &&
    params.enableSelectionBar &&
    params.hasAgentMeta &&
    !params.isReviewer
  );
}

export function resolveQuickQuoteTarget(params: {
  hostId: string;
  workspaceId: string;
  agentId: string;
  sideChatOrigin: string | null;
}): { hostId: string; workspaceId: string; agentId: string; isSideChat: boolean } {
  const isSideChat = Boolean(params.sideChatOrigin);
  return {
    hostId: params.hostId,
    workspaceId: params.workspaceId,
    agentId: isSideChat && params.sideChatOrigin ? params.sideChatOrigin : params.agentId,
    isSideChat,
  };
}

function blockKindLabel(kind: ReplyBlock["kind"], t: CompanionTranslate): string {
  if (kind === "heading") return t("quickQuoteBlockHeading");
  if (kind === "code") return t("quickQuoteBlockCode");
  if (kind === "list") return t("quickQuoteBlockList");
  return t("quickQuoteBlockParagraph");
}

export function createQuickQuotePill(client: PluginClientContext) {
  const { i18n } = client;

  function QuickQuotePopover({
    agentId,
    workspaceId,
    host,
    theme,
    layout,
    close,
  }: PluginComposerPillPopoverProps) {
    const { t } = useTranslation(companionMessages);
    const preferences = useCompanionPreferences();
    const paseo = usePaseo();
    const toast = useToast();
    const compact = layout.compact;
    const meta = useAgent(agentId, (agent) => {
      if (agent.hostId !== host.id || agent.ref.hostId !== host.id || agent.ref.id !== agentId) return null;
      const origin = sideChatSource(agent);
      return {
        ref: agent.ref,
        title: origin ? asideDisplayTitle(agent, "") : agent.title?.trim(),
        hostId: agent.hostId,
        workspaceId: agent.workspaceId,
        sideChatOrigin: origin,
        isSideChat: Boolean(origin),
        canAskSideChat: canLaunchSideChat(agent),
      };
    });

    const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
    const [replies, setReplies] = useState<AssistantReplyItem[]>([]);
    const [selectedReplyId, setSelectedReplyId] = useState<string | null>(null);
    const [annotatingId, setAnnotatingId] = useState<string | null>(null);
    const [noteDraft, setNoteDraft] = useState("");
    const [forkingId, setForkingId] = useState<string | null>(null);
    const [reloadTick, setReloadTick] = useState(0);

    const loadReplies = useCallback(async (ref: NonNullable<typeof meta>["ref"]) => {
      setStatus("loading");
      try {
        const response = await paseo.agents.ref(ref).timeline.refetch({
          direction: "tail",
          projection: "projected",
          limit: TIMELINE_FETCH_LIMIT,
        });
        if (response.error) {
          setStatus("error");
          return;
        }
        const extracted = extractAssistantReplies(response.entries).slice(0, MAX_PICKER_REPLIES);
        setReplies(extracted);
        setSelectedReplyId((previous) =>
          previous && extracted.some((entry) => entry.id === previous) ? previous : (extracted[0]?.id ?? null),
        );
        setStatus("ready");
      } catch {
        setStatus("error");
      }
    }, [paseo]);

    useEffect(() => {
      if (!meta?.ref) return;
      void loadReplies(meta.ref);
    }, [meta?.ref, loadReplies, reloadTick]);

    const selectedReply = replies.find((entry) => entry.id === selectedReplyId) ?? replies[0] ?? null;
    const isSideChat = Boolean(meta?.isSideChat);
    const canAsk = preferences.enableCompanion && !isSideChat && Boolean(meta?.canAskSideChat);

    function stageSelection(quote: string, note = "") {
      if (!meta) return;
      const translate: CompanionTranslate = (key, ...args) => i18n.t(companionMessages, key, ...args);
      const target = resolveQuickQuoteTarget({
        hostId: meta.hostId,
        workspaceId: meta.workspaceId || workspaceId,
        agentId,
        sideChatOrigin: meta.sideChatOrigin,
      });
      const result = stageQuoteToComposer({
        i18n,
        translate,
        ...quoteAttachmentParams(client.composers, target, {
          quote,
          note: note.trim() || undefined,
          sourceLabel: target.isSideChat ? meta.title || undefined : undefined,
          sourceKind: target.isSideChat ? "side-chat" : undefined,
        }),
      });
      if (result === "empty") return;
      const message =
        result === "fallback"
          ? translate(target.isSideChat ? "queuedPendingInMain" : "queuedPending", {
              action: translate("insertQuotes"),
            })
          : translate(target.isSideChat ? "queuedInMain" : note.trim() ? "queuedNote" : "queuedQuote");
      toast.show(message, { variant: result === "fallback" ? "info" : "success" });
      close();
    }

    async function handleAskSideChat(blockId: string, quote: string, forkSeq: number) {
      if (!meta || !canAsk || forkingId) return;
      const translate: CompanionTranslate = (key, ...args) => i18n.t(companionMessages, key, ...args);
      setForkingId(blockId);
      try {
        const aside = await createForkedSideChat({
          paseo,
          i18n,
          workspaceId: meta.workspaceId || workspaceId,
          parentAgentId: agentId,
          quote,
          forkSeq,
        });
        close();
        openSideChatInExplorer(client.workspaceLayout(meta.workspaceId || workspaceId), aside.id, meta.hostId);
        void focusComposer(client, aside.id);
        toast.show(translate("forked"), { variant: "success" });
      } catch {
        toast.error(translate("forkFailed"));
      } finally {
        setForkingId(null);
      }
    }

    return (
      <View
        style={[
          compact ? styles.popoverRootCompact : styles.popoverRoot,
          { backgroundColor: theme.colors.surface0 },
        ]}
        testID="companion-quick-quote-popover"
      >
        <View style={[styles.popoverHead, { borderBottomColor: theme.colors.border }]}>
          <View style={styles.popoverTitleRow}>
            <Icon icon={companionIcons.quote} size={14} color={theme.colors.accent} />
            <Text style={headingStyle(theme)}>{t("quickQuoteTitle")}</Text>
          </View>
          <Text style={captionStyle(theme)}>{t("quickQuoteHint")}</Text>
        </View>

        {status === "loading" ? (
          <View style={styles.stateBox} testID="companion-quick-quote-loading">
            <ActivityIndicator color={theme.colors.accent} />
            <Text style={captionStyle(theme)}>{t("quickQuoteLoading")}</Text>
          </View>
        ) : status === "error" ? (
          <View style={styles.stateBox} testID="companion-quick-quote-error">
            <Text style={[captionStyle(theme), { color: theme.colors.statusDanger }]}>
              {t("quickQuoteLoadFailed")}
            </Text>
            <CompactButton
              label={t("quickQuoteRetry")}
              theme={theme}
              compact={compact}
              onPress={() => setReloadTick((tick) => tick + 1)}
              testID="companion-quick-quote-retry"
            />
          </View>
        ) : !selectedReply ? (
          <View style={styles.stateBox} testID="companion-quick-quote-empty">
            <Text style={captionStyle(theme)}>{t("quickQuoteEmpty")}</Text>
          </View>
        ) : (
          <>
            {replies.length > 1 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={[styles.replyTabsWrap, { borderBottomColor: theme.colors.border }]}
                contentContainerStyle={styles.replyTabsContent}
              >
                {replies.map((reply, index) => {
                  const active = reply.id === selectedReply.id;
                  return (
                    <Pressable
                      key={reply.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => {
                        setSelectedReplyId(reply.id);
                        setAnnotatingId(null);
                        setNoteDraft("");
                      }}
                      style={[
                        styles.replyTab,
                        compact && styles.touchBtn,
                        {
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                        },
                      ]}
                      testID={`companion-quick-quote-reply-${index}`}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.replyTabText,
                          { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("quickQuoteReplyLabel", { index: index + 1 })}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}

            <View style={[styles.fullReplyBar, { borderBottomColor: theme.colors.border }]}>
              <Text numberOfLines={1} style={[captionStyle(theme), { flex: 1 }]}>
                {selectedReply.preview}
              </Text>
              <CompactButton
                label={t("quickQuoteFullReply")}
                icon={companionIcons.quote}
                theme={theme}
                compact={compact}
                onPress={() => stageSelection(selectedReply.text)}
                testID="companion-quick-quote-full-btn"
              />
            </View>

            <ScrollView style={styles.blockList} contentContainerStyle={styles.blockListContent}>
              {selectedReply.blocks.map((block) => {
                const display = formatBlockForDisplay(block);
                const isAnnotating = annotatingId === block.id;
                return (
                  <View
                    key={block.id}
                    style={[
                      styles.blockCard,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        borderLeftColor: theme.colors.accent,
                      },
                    ]}
                    testID={`companion-quick-quote-block-${block.id}`}
                  >
                    <View style={styles.blockHead}>
                      <Text style={[styles.blockKind, { color: theme.colors.accent }]}>
                        {blockKindLabel(block.kind, t)}
                      </Text>
                    </View>
                    <Text
                      numberOfLines={4}
                      style={[
                        styles.blockText,
                        block.kind === "code" && styles.codeText,
                        { color: theme.colors.foreground },
                      ]}
                    >
                      {display}
                    </Text>
                    <View style={styles.blockActions}>
                      <CompactButton
                        label={t(isSideChat ? "quoteToMain" : "quote")}
                        icon={companionIcons.quote}
                        primary
                        theme={theme}
                        compact={compact}
                        onPress={() => stageSelection(block.text)}
                        testID={`companion-quick-quote-stage-${block.id}`}
                      />
                      <CompactButton
                        label={t(isSideChat ? "annotateToMain" : "annotate")}
                        icon={companionIcons.note}
                        theme={theme}
                        compact={compact}
                        onPress={() => {
                          if (isAnnotating) {
                            setAnnotatingId(null);
                            setNoteDraft("");
                          } else {
                            setAnnotatingId(block.id);
                            setNoteDraft("");
                          }
                        }}
                        testID={`companion-quick-quote-annotate-${block.id}`}
                      />
                      {canAsk ? (
                        <CompactButton
                          label={t("askSideChat")}
                          icon={companionIcons.sideChat}
                          theme={theme}
                          compact={compact}
                          disabled={Boolean(forkingId)}
                          onPress={() => void handleAskSideChat(block.id, block.text, selectedReply.seq)}
                          testID={`companion-quick-quote-side-${block.id}`}
                        />
                      ) : null}
                    </View>
                    {isAnnotating ? (
                      <View style={styles.noteRow}>
                        <TextInput
                          accessibilityLabel={t("note")}
                          placeholder={t("notePlaceholder")}
                          placeholderTextColor={theme.colors.foregroundMuted}
                          value={noteDraft}
                          onChangeText={setNoteDraft}
                          returnKeyType="done"
                          onSubmitEditing={() => stageSelection(block.text, noteDraft)}
                          style={[
                            styles.noteInput,
                            {
                              borderColor: theme.colors.accent,
                              backgroundColor: theme.colors.surface0,
                              color: theme.colors.foreground,
                            },
                          ]}
                          testID={`companion-quick-quote-note-input-${block.id}`}
                        />
                        <CompactButton
                          label={t("quickQuoteAdd")}
                          primary
                          theme={theme}
                          compact={compact}
                          onPress={() => stageSelection(block.text, noteDraft)}
                          testID={`companion-quick-quote-note-submit-${block.id}`}
                        />
                        <CompactButton
                          label={t("quickQuoteCancel")}
                          theme={theme}
                          compact={compact}
                          onPress={() => {
                            setAnnotatingId(null);
                            setNoteDraft("");
                          }}
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </ScrollView>
          </>
        )}
      </View>
    );
  }

  return function QuickQuotePill({
    agentId,
    host,
    theme,
    layout,
    openPopover,
  }: PluginComposerPillItemProps) {
    const { t } = useTranslation(companionMessages);
    const preferences = useCompanionPreferences();
    const meta = useAgent(agentId, (agent) => {
      if (agent.hostId !== host.id || agent.ref.hostId !== host.id || agent.ref.id !== agentId) return null;
      return {
        isReviewer: isReviewAgent(agent),
      };
    });

    if (
      !shouldShowQuickQuotePill({
        platform: layout.platform,
        compact: layout.compact,
        enableCompanion: preferences.enableCompanion,
        enableSelectionBar: preferences.enableSelectionBar,
        isReviewer: meta?.isReviewer ?? false,
        hasAgentMeta: Boolean(meta),
      })
    ) {
      return null;
    }

    return (
      <StatusComposerPill
        icon={companionIcons.quote}
        label={t("quote")}
        title={t("quickQuotePillA11y")}
        status="idle"
        theme={theme}
        platform={layout.platform}
        onPress={() => openPopover(QuickQuotePopover)}
        testID="companion-quick-quote-pill"
      />
    );
  };
}

const styles = StyleSheet.create({
  popoverRoot: {
    width: 360,
    maxHeight: 440,
  },
  popoverRootCompact: {
    width: "100%",
    maxHeight: 460,
  },
  popoverHead: {
    paddingHorizontal: 11,
    paddingVertical: 8,
    gap: 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  popoverTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  stateBox: {
    padding: 20,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },
  replyTabsWrap: {
    flexGrow: 0,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  replyTabsContent: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 5,
    flexDirection: "row",
    alignItems: "center",
  },
  replyTab: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  touchBtn: {
    minHeight: 30,
    justifyContent: "center",
  },
  replyTabText: {
    fontSize: 12,
    fontWeight: "600",
  },
  fullReplyBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  blockList: {
    maxHeight: 310,
  },
  blockListContent: {
    padding: 9,
    gap: 7,
  },
  blockCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 3,
    borderRadius: 8,
    padding: 8,
    gap: 5,
  },
  blockHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  blockKind: {
    fontSize: 11,
    fontWeight: "600",
  },
  blockText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  codeText: {
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 11.5,
  },
  blockActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingTop: 2,
  },
  noteRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingTop: 4,
  },
  noteInput: {
    flex: 1,
    minWidth: 160,
    minHeight: 32,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    fontSize: 12.5,
  },
});
