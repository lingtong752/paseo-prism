import { useEffect, useId, useRef, useState } from "react";
import {
  useAgent,
  usePaseo,
  useTranslation,
  type PluginChatFooterItemProps,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { forkQuoteKey } from "../../shared/contracts";
import * as selectionOverlay from "../host-compat/selection-overlay";
import { companionIcons } from "../icons";
import { useCompanionPreferences } from "../settings";
import { captionStyle } from "../ui-kit";
import { companionMessages, type CompanionTranslate } from "./messages";
import { asideDisplayTitle, asideHasMessagesKey, canLaunchSideChat, isReviewAgent, sideChatSource } from "./model";
import { quoteAttachmentParams, quoteMarkerPrefix } from "./pending-quotes";
import { selectionSeq, uniqueQuoteSeq } from "./selection";
import { stageQuoteToComposer } from "./quote-attachment";
import { createForkedSideChat, focusComposer, openSideChatInExplorer } from "./pill";

export function createSelectionCiteFooter(client: PluginClientContext) {
  return function SelectionCiteFooter({ agentId, host, theme, layout }: PluginChatFooterItemProps) {
    const { t } = useTranslation(companionMessages);
    const translateRef = useRef<CompanionTranslate>(t);
    translateRef.current = t;
    const overlayHandleRef = useRef<selectionOverlay.SelectionOverlayHandle | null>(null);
    const { i18n } = client;
    const preferences = useCompanionPreferences();
    const paseo = usePaseo();
    const toast = useToast();
    const latestToastRef = useRef(toast);
    latestToastRef.current = toast;
    const [dismissedQuote, setDismissedQuote] = useState(false);
    const [hasMessages, setHasMessages] = useState(false);

    const meta = useAgent(agentId, (agent) => {
      if (agent.hostId !== host.id || agent.ref.hostId !== host.id || agent.ref.id !== agentId) return null;
      const origin = sideChatSource(agent);
      const quoteRaw = agent.metadata[forkQuoteKey];
      return {
        title: origin ? asideDisplayTitle(agent, "") : agent.title?.trim(),
        ref: agent.ref,
        hostId: agent.hostId,
        workspaceId: agent.workspaceId,
        sideChatOrigin: origin,
        isSideChat: Boolean(origin),
        isReviewer: isReviewAgent(agent),
        canAskSideChat: canLaunchSideChat(agent),
        hasMessagesMeta: agent.metadata[asideHasMessagesKey] === true,
        updatedAt: agent.updatedAt,
        forkQuote: typeof quoteRaw === "string" && quoteRaw.trim() ? quoteRaw.trim() : null,
      };
    });

    useEffect(() => {
      if (!meta?.isSideChat || !meta.forkQuote) return;
      if (meta.hasMessagesMeta) {
        setHasMessages(true);
        return;
      }
      let cancelled = false;
      void paseo.agents
        .ref(meta.ref)
        .timeline.refetch({ direction: "tail", projection: "projected", limit: 2 })
        .then((res) => {
          if (!cancelled && !res.error) {
            setHasMessages(res.entries.length > 0);
          }
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }, [meta?.ref, meta?.isSideChat, meta?.forkQuote, meta?.hasMessagesMeta, meta?.updatedAt, paseo]);

    const latestMetaRef = useRef(meta);
    latestMetaRef.current = meta;
    const latestThemeRef = useRef(theme);
    latestThemeRef.current = theme;
    const latestEnableCompanionRef = useRef(preferences.enableCompanion);
    latestEnableCompanionRef.current = preferences.enableCompanion;

    const instanceId = useId();
    const markerId = meta
      ? quoteMarkerPrefix({ hostId: meta.hostId, workspaceId: meta.workspaceId, agentId }) + instanceId
      : undefined;

    const workspaceId = meta?.workspaceId;
    const metaIsReviewer = meta?.isReviewer ?? false;
    const metaIsSideChat = meta?.isSideChat ?? false;
    const metaSideChatOrigin = meta?.sideChatOrigin ?? null;

    useEffect(() => {
      if (layout.platform !== "web" || !preferences.enableSelectionBar) {
        return;
      }
      if (!workspaceId || !markerId || metaIsReviewer) return;
      const ownMarkerId = markerId;
      const isSide = metaIsSideChat;
      const sideOriginId = metaSideChatOrigin;
      const translate: CompanionTranslate = (key, ...args) => i18n.t(companionMessages, key, ...args);
      let disposed = false;

      function selectionOwner() {
        const current = latestMetaRef.current;
        if (disposed || !current || current.ref.id !== agentId || current.hostId !== host.id ||
            current.workspaceId !== workspaceId || current.sideChatOrigin !== sideOriginId) return null;
        return current;
      }

      function addChipToMain(quote: string, note: string) {
        const currentMeta = selectionOwner();
        if (!currentMeta) return;
        const target = {
          hostId: currentMeta.hostId,
          workspaceId: currentMeta.workspaceId,
          agentId: isSide && sideOriginId ? sideOriginId : agentId,
        };
        const result = stageQuoteToComposer({
          i18n,
          translate,
          ...quoteAttachmentParams(client.composers, target, {
            quote,
            note: note || undefined,
            sourceLabel: isSide ? currentMeta.title || undefined : undefined,
            sourceKind: isSide ? "side-chat" : undefined,
          }),
        });
        if (result === "empty") return;
        const message = result === "fallback"
          ? translate(isSide ? "queuedPendingInMain" : "queuedPending", { action: translate("insertQuotes") })
          : translate(isSide ? "queuedInMain" : note ? "queuedNote" : "queuedQuote");
        latestToastRef.current.show(message, { variant: result === "fallback" ? "info" : "success" });
      }

      async function askInForkedSideChat(quote: string, forkSeq: number | null) {
        if (!latestEnableCompanionRef.current) return;
        const currentMeta = selectionOwner();
        if (!currentMeta || !currentMeta.canAskSideChat) return;

        try {
          if (forkSeq === null) {
            try {
              const tail = await paseo.agents.ref(currentMeta.ref).timeline.refetch({
                direction: "tail", projection: "projected", limit: 60,
              });
              if (!tail.error) forkSeq = uniqueQuoteSeq(tail.entries, quote);
            } catch {
            }
          }
          if (disposed) return;

          const aside = await createForkedSideChat({
            paseo,
            i18n,
            workspaceId: currentMeta.workspaceId,
            parentAgentId: agentId,
            quote,
            forkSeq,
          });

          if (disposed) return;
          openSideChatInExplorer(client.workspaceLayout(currentMeta.workspaceId), aside.id, currentMeta.hostId);
          void focusComposer(client, aside.id);

          latestToastRef.current.show(translate(forkSeq === null ? "forkedLatest" : "forked"), { variant: "success" });
        } catch {
          if (!disposed) latestToastRef.current.error(translate("forkFailed"));
        }
      }

      const handle = selectionOverlay.subscribeSelectionOverlay({
        markerId: ownMarkerId,
        icons: {
          quote: companionIcons.quote,
          note: companionIcons.note,
          sideChat: companionIcons.sideChat,
        },
        canAskSideChat: () =>
          Boolean(latestEnableCompanionRef.current) && !isSide && Boolean(latestMetaRef.current?.canAskSideChat),
        getColors: () => latestThemeRef.current.colors,
        getLabels: () => {
          const currentT = translateRef.current;
          return {
            quote: currentT(isSide ? "quoteToMain" : "quote"),
            annotate: currentT(isSide ? "annotateToMain" : "annotate"),
            askSideChat: currentT("askSideChat"),
            notePlaceholder: currentT("notePlaceholder"),
            noteAriaLabel: currentT("note"),
            addNote: currentT("addNote"),
          };
        },
        parseForkSeq: selectionSeq,
        onQuote: (quote, note) => addChipToMain(quote, note),
        onAskSideChat: (quote, forkSeq) => {
          void askInForkedSideChat(quote, forkSeq);
        },
      });
      overlayHandleRef.current = handle;

      return () => {
        disposed = true;
        if (overlayHandleRef.current === handle) overlayHandleRef.current = null;
        handle.dispose();
      };
    }, [
      agentId,
      i18n,
      host.id,
      workspaceId,
      layout.platform,
      markerId,
      metaIsReviewer,
      metaIsSideChat,
      metaSideChatOrigin,
      paseo,
      preferences.enableSelectionBar,
    ]);

    useEffect(() => {
      overlayHandleRef.current?.updateAppearance();
    }, [t, theme.colors]);

    useEffect(() => {
      if (!preferences.enableCompanion) {
        overlayHandleRef.current?.dismiss();
      }
    }, [preferences.enableCompanion]);

    const showQuoteStrip =
      preferences.enableCompanion &&
      meta?.isSideChat &&
      Boolean(meta.forkQuote) &&
      !dismissedQuote &&
      !hasMessages &&
      !meta.hasMessagesMeta;
    // The quote pill also checks this session marker when the selection toolbar is disabled.
    const showMarker =
      layout.platform === "web" && (preferences.enableCompanion || preferences.enableSelectionBar) && markerId;

    if (!showQuoteStrip && !showMarker) {
      return null;
    }

    return (
      <View nativeID={markerId} style={showQuoteStrip ? styles.quoteWrap : styles.markerOnly}>
        {showQuoteStrip && meta?.forkQuote ? (
          <View
            style={[
              styles.quoteStrip,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
            testID="companion-fork-quote-strip"
          >
            <View style={[styles.quoteBar, { backgroundColor: theme.colors.foregroundMuted }]} />
            <Text numberOfLines={2} style={[styles.quoteText, captionStyle(theme)]}>
              <Text style={{ color: theme.colors.foreground, fontWeight: "500" }}>{t("quotedFrom")}</Text>
              {meta.forkQuote.replace(/\s+/g, " ")}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("hideQuoteContext")}
              onPress={() => setDismissedQuote(true)}
              style={styles.quoteDismiss}
            >
              <Icon icon={companionIcons.close} size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  };
}

const styles = StyleSheet.create({
  markerOnly: {
    height: 0,
    width: 0,
  },
  quoteWrap: {
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  quoteStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  quoteBar: {
    width: 2.5,
    alignSelf: "stretch",
    borderRadius: 2,
  },
  quoteText: {
    flex: 1,
    minWidth: 0,
  },
  quoteDismiss: {
    padding: 4,
  },
});
