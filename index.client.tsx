import type {
  PluginAgentCommandContext,
  PluginChatFooterItemProps,
  PluginClientContext,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { citeAttachmentSource, companionMessages } from "./client/companion/messages";
import { canDispatchFromAgent } from "./client/companion/model";
import {
  canLaunchSideChat,
  createSideChatBringBackPill,
  createSideChatComposerPill,
  focusComposer,
  openSideChatInExplorer,
  resolveOrCreateSideChat,
  showCompanionInfoToast,
} from "./client/companion/pill";
import { parseQuotedUserMessage } from "./client/companion/quote-format";
import { createPendingQuotesPill } from "./client/companion/quote-pill";
import { createQuickQuotePill } from "./client/companion/quick-quote";
import { QuotedUserMessageCard } from "./client/companion/quoted-user-message";
import { createSelectionCiteFooter } from "./client/companion/selection-bar";
import { companionIcons } from "./client/icons";
import {
  ChatTypographyBridge,
  createNativeDenseAssistantMessageWithFileOpener,
} from "./client/chat-typography-bridge";
import { installHostCompat } from "./client/host-compat";
import {
  denseAssistantMessageKind,
  denseAssistantMessageSchema,
  denseAssistantMessageVersion,
  getNativeChatTypographyResolvedEnabled,
  getRuntimePlatformOs,
  NativeChatTypographySync,
  NativeDenseAssistantMessage,
  shouldTransformNativeAssistantMessage,
  subscribeNativeChatTypographyEnabled,
} from "./client/native-chat-renderer";
import { createMatterBoardPanel } from "./client/matter/board-panel";
import { createSubagentResultCard } from "./client/matter/completion-card";
import {
  healLegacyCompanionTabs,
  openWorkspaceFileInMainPane,
} from "./client/matter/open-agent";
import { createMatterBoardComposerPill } from "./client/matter/pill";
import { createMatterSubagentTreeFooter } from "./client/matter/subagent-tree";
import {
  SUBREPO_DIFF_PANEL_ID,
  createSubrepoDiffPanel,
  subrepoDiffPanelParamsSchema,
} from "./client/matter/subrepo-diff-panel";
import { prismMessages } from "./client/messages";
import {
  CompanionSettingsScreen,
  getLatestCompanionPreferences,
  getLatestVisualRepliesEnabled,
  preferenceMessageKey,
  useCompanionPreferences,
  useVisualRepliesEnabled,
  visualRepliesMessageKey,
} from "./client/settings";
import { createStatusFlowSidebarView } from "./client/status/sidebar-view";
import { CompanionWorkspaceStatusBadge } from "./client/status/workspace-badge";
import { createVisualDemo, VisualReplyCard } from "./client/visual/card";
import {
  legacySideChatSourceKey,
  publishVisualRpc,
  quotedUserMessageKind,
  quotedUserMessageSchema,
  quotedUserMessageVersion,
  reviewSourceKey,
  sideChatSourceKey,
  visualReplyKind,
  visualReplySchema,
  visualReplyVersion,
} from "./shared/contracts";
import {
  boardResolveFileRpc,
  MATTER_PANEL_ID,
  subagentResultKind,
  subagentResultSchema,
  subagentResultVersion,
} from "./shared/matter-contracts";

const DISPATCH_UNSUPPORTED_MESSAGES = {
  en: "Use /dispatch in a main thread or matter lead session, not in a worker, side chat, or helper session.",
  "zh-CN": "请在主会话或事项负责人（Lead）会话中使用 /dispatch，不支持在执行子代理（Worker）、旁聊或后台辅助会话中发起派发。",
} as const;

function formatDispatchUnsupportedMessage(i18n: PluginClientContext["i18n"]): string {
  const locale = typeof i18n?.locale === "string" ? i18n.locale : "";
  return /^zh(?:-|$)/i.test(locale)
    ? DISPATCH_UNSUPPORTED_MESSAGES["zh-CN"]
    : DISPATCH_UNSUPPORTED_MESSAGES.en;
}

function isDispatchBlockedAgent(agent: PluginAgentCommandContext["agent"] | null | undefined): boolean {
  if (!agent) return false;
  const allowed = canDispatchFromAgent(agent);
  if (typeof allowed === "boolean") return !allowed;
  const labelRole = agent.labels?.["matter.role"];
  const metaRole = agent.metadata?.["matter.role"];
  const role =
    typeof labelRole === "string" && labelRole.trim()
      ? labelRole.trim().toLowerCase()
      : typeof metaRole === "string" && metaRole.trim()
        ? metaRole.trim().toLowerCase()
        : "";
  if (role === "worker") return true;
  if (agent.background || ("internal" in agent && (agent as { internal?: unknown }).internal === true)) {
    return true;
  }
  const metadata = agent.metadata ?? {};
  return Boolean(
    (typeof metadata[sideChatSourceKey] === "string" && metadata[sideChatSourceKey].trim()) ||
      (typeof metadata[legacySideChatSourceKey] === "string" && metadata[legacySideChatSourceKey].trim()) ||
      (typeof metadata[reviewSourceKey] === "string" && metadata[reviewSourceKey].trim()),
  );
}

function shouldMountNativeTypographySync(layoutPlatform?: string): boolean {
  const runtimeOs = typeof getRuntimePlatformOs === "function" ? getRuntimePlatformOs() : "web";
  if (runtimeOs === "web") return false;
  if (layoutPlatform === "web") return false;
  return true;
}

function PrismSettingsScreen(props: PluginSurfaceProps) {
  return (
    <>
      {shouldMountNativeTypographySync(props.layout?.platform) ? <NativeChatTypographySync /> : null}
      <CompanionSettingsScreen {...props} />
    </>
  );
}

function createPrismChatTypographyFooter(client: PluginClientContext) {
  return function PrismChatTypographyFooter(props: PluginChatFooterItemProps) {
    useVisualRepliesEnabled();
    return (
      <>
        <ChatTypographyBridge
          {...props}
          client={client}
          resolveFileContract={boardResolveFileRpc}
          openWorkspaceFile={openWorkspaceFileInMainPane}
        />
        {shouldMountNativeTypographySync(props.layout?.platform) ? <NativeChatTypographySync /> : null}
      </>
    );
  };
}

export default function contribute(client: PluginClientContext) {
  const cleanups: (() => void)[] = [];
  const { i18n } = client;

  cleanups.push(installHostCompat());

  cleanups.push(
    client.addSettingsScreen({
      id: "preferences",
      title: prismMessages.message("brand"),
      icon: companionIcons.settings,
      Component: PrismSettingsScreen,
    }),
  );

  // The source is also required for native attachments staged by text selection.
  cleanups.push(client.addAttachmentSource(citeAttachmentSource));

  // Composer Pill 1: Unified 5-State Task Board Pill (opens Right Explorer High-Density Matter Board)
  cleanups.push(
    client.addComposerPillItem({
      id: "matter-board",
      title: prismMessages.message("board"),
      Component: createMatterBoardComposerPill(client),
    }),
  );

  // Composer Pill 2: Forked Side Chat (native Explorer agent tabs + popover list)
  cleanups.push(
    client.addComposerPillItem({
      id: "open-companion",
      title: prismMessages.message("sideChat"),
      Component: createSideChatComposerPill(client),
    }),
  );

  // Conditional Pill 3: Bring Side Chat conclusion back to Main Chat (only inside side chats with reply)
  cleanups.push(
    client.addComposerPillItem({
      id: "side-chat-bring-back",
      title: prismMessages.message("bringBack"),
      Component: createSideChatBringBackPill(client),
    }),
  );

  // Conditional Pill 4: Pending Quotes Pill (only when quotes/annotations are staged)
  cleanups.push(
    client.addComposerPillItem({
      id: "pending-quotes",
      title: prismMessages.message("pendingQuotes"),
      Component: createPendingQuotesPill(client.composers, i18n),
    }),
  );

  // Conditional Pill 5: Non-Web / Mobile Quick Quote & Annotate Pill (hidden on Web where selection toolbar is active)
  cleanups.push(
    client.addComposerPillItem({
      id: "quick-quote",
      title: prismMessages.message("quickQuote"),
      Component: createQuickQuotePill(client),
    }),
  );

  // Restoring an Explorer tab bypasses the command's preference check.
  const MatterBoardPanel = createMatterBoardPanel(client);
  cleanups.push(
    client.addWorkspacePanel({
      id: MATTER_PANEL_ID,
      title: prismMessages.message("board"),
      icon: companionIcons.kanban,
      locations: ["explorer"],
      minWidth: 320,
      Component: (props) => {
        const preferences = useCompanionPreferences();
        if (!preferences.enableMatterBoard) return null;
        return <MatterBoardPanel {...props} />;
      },
    }),
  );

  cleanups.push(
    client.addWorkspacePanel({
      id: SUBREPO_DIFF_PANEL_ID,
      title: prismMessages.message("subrepoDiff"),
      icon: companionIcons.diff,
      locations: ["workspace"],
      params: subrepoDiffPanelParamsSchema,
      Component: createSubrepoDiffPanel(client),
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-matter-board",
      title: prismMessages.message("openBoard"),
      icon: companionIcons.kanban,
      keywords: ["matter", "board", "kanban", "subagent", "任务", "看板", "事项", "子智能体"],
      context: "workspace",
      onSelect({ workspaceLayout }) {
        if (!getLatestCompanionPreferences().enableMatterBoard) {
          throw new Error(i18n.t(prismMessages, preferenceMessageKey("boardDisabled")));
        }
        workspaceLayout.open({ panelId: MATTER_PANEL_ID }, { placement: { type: "explorer" } });
        workspaceLayout.explorer.show();
        if (typeof healLegacyCompanionTabs === "function") {
          healLegacyCompanionTabs(workspaceLayout, {
            enableMatterBoard: true,
            matterPanelId: MATTER_PANEL_ID,
          });
        }
      },
    }),
  );

  // Optional Switchable Soft-Tint + Gradient Border-Loading Sidebar View (one-click switch back to Paseo default)
  cleanups.push(
    client.addSidebarView({
      id: "status-sidebar",
      title: prismMessages.message("statusSidebar"),
      Component: createStatusFlowSidebarView(() => client.sidebarView.selectDefault()),
    }),
  );

  // Native Left Sidebar Workspace Row Live Status Badge (shows ONLY when a side chat is running/attention/error)
  cleanups.push(
    client.addWorkspaceRowBadgeItem({
      id: "companion-live-status",
      title: prismMessages.message("workspaceStatus"),
      icon: companionIcons.sideChat,
      Component: CompanionWorkspaceStatusBadge,
    }),
  );

  // Desktop / Web inline selection bar (main chat + side chat, silent no-op on iOS / Android / GPUI)
  cleanups.push(
    client.addChatFooterItem({
      id: "selection-cite-bar",
      Component: createSelectionCiteFooter(client),
    }),
  );

  // Desktop / Web dense main chat typography style lease (silent no-op on native mobile)
  cleanups.push(
    client.addChatFooterItem({
      id: "prism-chat-typography",
      Component: createPrismChatTypographyFooter(client),
    }),
  );

  // Keep this turn's plan and subagent results above the composer.
  cleanups.push(
    client.addChatFooterItem({
      id: "matter-subagent-tree",
      Component: createMatterSubagentTreeFooter(client),
    }),
  );

  // Timeline Renderer: Inline Subagent Completion Summary Card in parent main chat
  cleanups.push(
    client.addTimelineRenderer({
      kind: subagentResultKind,
      version: subagentResultVersion,
      schema: subagentResultSchema,
      Component: createSubagentResultCard(client),
    }),
  );

  // Timeline Transformer + Renderer: Render leading `> ...` + `批注：...` user messages as native quote cards
  cleanups.push(
    client.addTimelineTransformer({
      id: "quoted-user-message",
      query: { itemType: "user_message" },
      transform({ item }) {
        const parsed = parseQuotedUserMessage(item.text, item.images);
        if (!parsed) return undefined;
        return {
          items: [
            {
              type: "plugin",
              kind: quotedUserMessageKind,
              version: quotedUserMessageVersion,
              data: {
                quotes: parsed.quotes.map((q) => ({
                  quote: q.quote,
                  ...(q.note ? { note: q.note } : {}),
                })),
                body: parsed.body,
                rawText: parsed.rawText,
              },
            },
          ],
        };
      },
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: quotedUserMessageKind,
      version: quotedUserMessageVersion,
      schema: quotedUserMessageSchema,
      Component: QuotedUserMessageCard,
    }),
  );

  // Native iOS / Android dense hierarchy renderer for completed assistant messages
  // (Desktop & Web stay on pure CSS via ChatTypographyBridge so host DOM & selection-overlay stay 100% intact).
  let disposeNativeDenseTransformer: (() => void) | null = null;
  let isPluginDisposed = false;

  const syncNativeDenseChatTransformer = (enabled: boolean) => {
    if (
      isPluginDisposed ||
      !enabled ||
      (typeof getRuntimePlatformOs === "function" && getRuntimePlatformOs() === "web")
    ) {
      const cleanup = disposeNativeDenseTransformer;
      disposeNativeDenseTransformer = null;
      if (typeof cleanup === "function") {
        cleanup();
      }
      return;
    }
    if (disposeNativeDenseTransformer) return;
    const maybeCleanup = client.addTimelineTransformer({
      id: "prism-native-dense-chat",
      query: { itemType: "assistant_message" },
      transform({ item, phase }) {
        if (
          !shouldTransformNativeAssistantMessage({
            platformOs: getRuntimePlatformOs(),
            phase,
            text: item.text,
          })
        ) {
          return undefined;
        }
        return {
          items: [
            {
              type: "plugin",
              kind: denseAssistantMessageKind,
              version: denseAssistantMessageVersion,
              data: { text: item.text },
            },
          ],
        };
      },
    });
    disposeNativeDenseTransformer = typeof maybeCleanup === "function" ? maybeCleanup : () => {};
  };

  syncNativeDenseChatTransformer(getNativeChatTypographyResolvedEnabled() === true);
  const unsubscribeNativeTypography = subscribeNativeChatTypographyEnabled(
    syncNativeDenseChatTransformer,
  );
  cleanups.push(() => {
    isPluginDisposed = true;
    if (typeof unsubscribeNativeTypography === "function") {
      unsubscribeNativeTypography();
    }
    syncNativeDenseChatTransformer(false);
  });

  cleanups.push(
    client.addTimelineRenderer({
      kind: denseAssistantMessageKind,
      version: denseAssistantMessageVersion,
      schema: denseAssistantMessageSchema,
      Component:
        typeof createNativeDenseAssistantMessageWithFileOpener === "function"
          ? createNativeDenseAssistantMessageWithFileOpener(NativeDenseAssistantMessage, {
              client,
              resolveFileContract: boardResolveFileRpc,
              openWorkspaceFile: openWorkspaceFileInMainPane,
            })
          : NativeDenseAssistantMessage,
    }),
  );

  // Inline Timeline Renderer: Theme-Aware HTML/Chart Visual Replies
  cleanups.push(
    client.addTimelineRenderer({
      kind: visualReplyKind,
      version: visualReplyVersion,
      schema: visualReplySchema,
      Component: (props) => {
        const visualRepliesEnabled = useVisualRepliesEnabled();
        if (!visualRepliesEnabled) return null;
        return <VisualReplyCard {...props} />;
      },
    }),
  );

  // Slash command: /side (instant forked side chat in native Explorer tab)
  async function launchSideChat({ agent, workspaceLayout, paseo }: PluginAgentCommandContext, question = "") {
    if (!getLatestCompanionPreferences().enableCompanion) {
      throw new Error(i18n.t(prismMessages, preferenceMessageKey("sideDisabled")));
    }
    if (!canLaunchSideChat(agent)) {
      throw new Error(i18n.t(prismMessages, "sideUnsupported"));
    }
    const trimmedQuestion = question.trim();
    const result = await resolveOrCreateSideChat({
      paseo,
      parentAgentId: agent.id,
      parentRef: agent.ref,
      workspaceId: agent.workspaceId,
      initialQuestion: trimmedQuestion,
      i18n,
    });
    openSideChatInExplorer(workspaceLayout, result.id, agent.hostId);
    if (trimmedQuestion) {
      await result.handle.send(trimmedQuestion);
    } else {
      void focusComposer(client, result.id);
      if (result.reused) {
        showCompanionInfoToast(i18n.t(companionMessages, "reusedEmptySideChat"));
      }
    }
  }

  cleanups.push(
    client.addSlashCommand({
      name: "side",
      description: prismMessages.message("sideDescription"),
      argumentHint: prismMessages.message("sideHint"),
      context: "agent",
      onSubmit: (context) => launchSideChat(context, context.args.trim()),
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "visual",
      description: prismMessages.message("visualDescription"),
      argumentHint: prismMessages.message("visualHint"),
      context: "agent",
      onSubmit: async ({ agent, args, paseo }) => {
        if (!getLatestVisualRepliesEnabled()) {
          throw new Error(i18n.t(prismMessages, visualRepliesMessageKey()));
        }
        const topic = args.trim() || i18n.t(prismMessages, "visualTopic");
        await paseo.agents.ref(agent.id).send(
          i18n.t(prismMessages, "visualPrompt", { topic }),
        );
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "visual-demo",
      description: prismMessages.message("demoDescription"),
      argumentHint: prismMessages.message("demoHint"),
      context: "agent",
      onSubmit: async ({ agent, rpc, args }) => {
        if (!getLatestVisualRepliesEnabled()) {
          throw new Error(i18n.t(prismMessages, visualRepliesMessageKey()));
        }
        const title = args.trim();
        if (title.length > 160) throw new Error(i18n.t(prismMessages, "demoTitleTooLong"));
        const demo = createVisualDemo(i18n);
        await rpc(publishVisualRpc, {
          ...demo,
          agentId: agent.id,
          title: title || demo.title,
          height: 230,
        });
      },
    }),
  );

  // Command Center entries (⌘K)
  cleanups.push(
    client.addCommandCenterItem({
      id: "cmd-open-aside",
      title: prismMessages.message("newSideChat"),
      icon: companionIcons.sideChat,
      context: "agent",
      onSelect: (context) => launchSideChat(context),
    }),
  );
  cleanups.push(
    client.addCommandCenterItem({
      id: "cmd-toggle-status-sidebar",
      title: prismMessages.message("switchSidebar"),
      icon: companionIcons.switchView,
      context: "global",
      onSelect: async () => {
        await client.sidebarView.toggle("status-sidebar");
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "dispatch",
      description: prismMessages.message("dispatchDescription"),
      argumentHint: prismMessages.message("dispatchHint"),
      context: "agent",
      onSubmit: async ({ agent, args, paseo }) => {
        if (!getLatestCompanionPreferences().enableMatterBoard) {
          throw new Error(i18n.t(prismMessages, preferenceMessageKey("boardDisabled")));
        }
        if (isDispatchBlockedAgent(agent)) {
          showCompanionInfoToast(formatDispatchUnsupportedMessage(i18n));
          return;
        }
        const task = args.trim() || i18n.t(prismMessages, "dispatchDefaultTask");
        await paseo.agents.ref(agent.id).send(
          [
            i18n.t(prismMessages, "dispatchIntro"),
            i18n.t(prismMessages, "dispatchDelegate"),
            task,
          ].join("\n"),
        );
      },
    }),
  );

  // Actions + Keybindings (Settings -> Shortcuts)
  cleanups.push(
    client.addAction({
      id: "companion.open-aside",
      title: prismMessages.message("newSideChat"),
      icon: companionIcons.sideChat,
      context: "agent",
      run: (context) => launchSideChat(context),
    }),
  );
  cleanups.push(
    client.addKeybinding({
      action: "companion.open-aside",
      combo: "Mod+Alt+A",
    }),
  );

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]?.();
    }
  };
}
