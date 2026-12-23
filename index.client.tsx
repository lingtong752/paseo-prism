import type { PluginAgentCommandContext, PluginClientContext } from "@getpaseo/plugin/client";
import { citeAttachmentSource } from "./client/companion/messages";
import {
  createForkedSideChat,
  createSideChatBringBackPill,
  createSideChatComposerPill,
  openSideChatInExplorer,
} from "./client/companion/pill";
import { parseQuotedUserMessage } from "./client/companion/quote-format";
import { createPendingQuotesPill } from "./client/companion/quote-pill";
import { QuotedUserMessageCard } from "./client/companion/quoted-user-message";
import { createSelectionCiteFooter } from "./client/companion/selection-bar";
import { companionIcons } from "./client/icons";
import { createMatterBoardPanel } from "./client/matter/board-panel";
import { createSubagentResultCard } from "./client/matter/completion-card";
import { createMatterBoardComposerPill } from "./client/matter/pill";
import { createMatterSubagentTreeFooter } from "./client/matter/subagent-tree";
import { prismMessages } from "./client/messages";
import { installComposerPillHarmony } from "./client/pill-harmony";
import { createInlineReviewCard } from "./client/review/card";
import { AiReviewComposerPill } from "./client/review/pill";
import { runInlineReview } from "./client/review/store";
import {
  CompanionSettingsScreen,
  getLatestCompanionPreferences,
  useCompanionPreferences,
} from "./client/settings";
import { cleanupCometStylesOnWeb } from "./client/status/comet-border";
import { createStatusFlowSidebarView } from "./client/status/sidebar-view";
import { cleanupStatusPillStylesOnWeb } from "./client/status/status-pill";
import { CompanionWorkspaceStatusBadge } from "./client/status/workspace-badge";
import { createVisualDemo, VisualReplyCard } from "./client/visual/card";
import {
  publishReviewCardRpc,
  publishVisualRpc,
  quotedUserMessageKind,
  quotedUserMessageSchema,
  quotedUserMessageVersion,
  reviewResultKind,
  reviewResultSchema,
  reviewResultVersion,
  visualReplyKind,
  visualReplySchema,
  visualReplyVersion,
  workspaceDiffRpc,
} from "./shared/contracts";
import {
  MATTER_PANEL_ID,
  subagentResultKind,
  subagentResultSchema,
  subagentResultVersion,
} from "./shared/matter-contracts";

export default function contribute(client: PluginClientContext) {
  const cleanups: (() => void)[] = [];
  const { i18n } = client;

  cleanups.push(installComposerPillHarmony());
  cleanups.push(() => {
    cleanupCometStylesOnWeb();
    cleanupStatusPillStylesOnWeb();
  });

  cleanups.push(
    client.addSettingsScreen({
      id: "preferences",
      title: prismMessages.message("brand"),
      icon: companionIcons.settings,
      Component: CompanionSettingsScreen,
    }),
  );

  // Attachment source for searching historical replies from `+`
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

  // Composer Pill 3: Independent AI Code Review (Popover / Bottom Sheet -> Inline Timeline Card)
  cleanups.push(
    client.addComposerPillItem({
      id: "ai-review",
      title: prismMessages.message("aiReview"),
      Component: (props) => <AiReviewComposerPill {...props} i18n={i18n} />,
    }),
  );

  // Conditional Pill 4: Bring Side Chat conclusion back to Main Chat (only inside side chats with reply)
  cleanups.push(
    client.addComposerPillItem({
      id: "side-chat-bring-back",
      title: prismMessages.message("bringBack"),
      Component: createSideChatBringBackPill(client),
    }),
  );

  // Conditional Pill 5: Pending Quotes Pill (only when quotes/annotations are staged)
  cleanups.push(
    client.addComposerPillItem({
      id: "pending-quotes",
      title: prismMessages.message("pendingQuotes"),
      Component: createPendingQuotesPill(client.composers, i18n),
    }),
  );

  // Right Explorer Panel: High-Density Task Board (fused paseo-matter-board engine + T3 visual grammar)
  cleanups.push(
    client.addWorkspacePanel({
      id: MATTER_PANEL_ID,
      title: prismMessages.message("board"),
      icon: companionIcons.kanban,
      locations: ["explorer"],
      minWidth: 320,
      Component: createMatterBoardPanel(client),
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
        workspaceLayout.open({ panelId: MATTER_PANEL_ID }, { placement: { type: "explorer" } });
        workspaceLayout.explorer.show();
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

  // Native Left Sidebar Workspace Row Live Status Badge (shows ONLY when a side chat or reviewer is running/attention/error)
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

  // T3-style inline active subagent tree right above the composer (0px when idle)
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
        const parsed = parseQuotedUserMessage(item.text);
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

  // Inline Timeline Renderer: AI Code Review Interactive Card
  const InlineReviewCard = createInlineReviewCard(client.composers, i18n);
  cleanups.push(
    client.addTimelineRenderer({
      kind: reviewResultKind,
      version: reviewResultVersion,
      schema: reviewResultSchema,
      Component: (props) => {
        const preferences = useCompanionPreferences();
        if (!preferences.enableAiReview) return null;
        return <InlineReviewCard {...props} />;
      },
    }),
  );

  // Inline Timeline Renderer: Theme-Aware HTML/Chart Visual Replies
  cleanups.push(
    client.addTimelineRenderer({
      kind: visualReplyKind,
      version: visualReplyVersion,
      schema: visualReplySchema,
      Component: (props) => {
        const preferences = useCompanionPreferences();
        if (!preferences.enableVisualReplies) return null;
        return <VisualReplyCard {...props} />;
      },
    }),
  );

  // Slash commands: /side & /btw (instant forked side chat in native Explorer tab)
  async function launchSideChat({ agent, workspaceLayout, paseo }: PluginAgentCommandContext, question = "") {
    if (!getLatestCompanionPreferences().enableCompanion) {
      throw new Error(i18n.t(prismMessages, "sideDisabled"));
    }
    const aside = await createForkedSideChat({
      paseo,
      parentAgentId: agent.id,
      workspaceId: agent.workspaceId,
      i18n,
    });
    openSideChatInExplorer(workspaceLayout, aside.id);
    if (question) {
      await aside.send(question);
    }
  }

  async function launchReview(
    { agent, workspace, paseo, rpc }: PluginAgentCommandContext,
    scope: "uncommitted" | "branch" = "uncommitted",
  ) {
    if (!getLatestCompanionPreferences().enableAiReview) {
      throw new Error(i18n.t(prismMessages, "reviewDisabled"));
    }
    await runInlineReview({
      agentId: agent.id,
      workspaceId: workspace.id,
      scope,
      providerModel: null,
      modelLabel: i18n.t(prismMessages, "mainModel", { provider: agent.provider }),
      paseo,
      i18n,
      fetchDiff: (input) => rpc(workspaceDiffRpc, input),
      publishCard: (input) => rpc(publishReviewCardRpc, input),
    });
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
      name: "btw",
      description: prismMessages.message("btwDescription"),
      argumentHint: prismMessages.message("sideHint"),
      context: "agent",
      onSubmit: (context) => launchSideChat(context, context.args.trim()),
    }),
  );

  // Slash command: /review [branch]
  cleanups.push(
    client.addSlashCommand({
      name: "review",
      description: prismMessages.message("reviewDescription"),
      argumentHint: prismMessages.message("reviewHint"),
      context: "agent",
      onSubmit: (context) => {
        const arg = context.args.trim().toLowerCase();
        return launchReview(context, arg === "branch" || arg === "all" ? "branch" : "uncommitted");
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "visual",
      description: prismMessages.message("visualDescription"),
      argumentHint: prismMessages.message("visualHint"),
      context: "agent",
      onSubmit: async ({ agent, args, paseo }) => {
        if (!getLatestCompanionPreferences().enableVisualReplies) {
          throw new Error(i18n.t(prismMessages, "visualDisabled"));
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
        if (!getLatestCompanionPreferences().enableVisualReplies) {
          throw new Error(i18n.t(prismMessages, "visualDisabled"));
        }
        const demo = createVisualDemo(i18n);
        await rpc(publishVisualRpc, {
          ...demo,
          agentId: agent.id,
          title: args.trim() || demo.title,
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
    client.addCommandCenterItem({
      id: "cmd-run-review",
      title: prismMessages.message("reviewChanges"),
      icon: companionIcons.aiReview,
      context: "agent",
      onSelect: (context) => launchReview(context),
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
          throw new Error(i18n.t(prismMessages, "boardDisabled"));
        }
        const task = args.trim() || i18n.t(prismMessages, "dispatchDefaultTask");
        await paseo.agents.ref(agent.id).send(
          [
            i18n.t(prismMessages, "dispatchIntro"),
            i18n.t(prismMessages, "dispatchReadConfig"),
            i18n.t(prismMessages, "dispatchDelegate", { agentId: agent.id }),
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

  cleanups.push(
    client.addAction({
      id: "companion.run-review",
      title: prismMessages.message("reviewChanges"),
      icon: companionIcons.aiReview,
      context: "agent",
      run: (context) => launchReview(context),
    }),
  );
  cleanups.push(
    client.addKeybinding({
      action: "companion.run-review",
      combo: "Mod+Alt+R",
    }),
  );

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]?.();
    }
  };
}
