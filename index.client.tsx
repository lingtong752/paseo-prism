import type { PluginClientContext } from "@getpaseo/plugin/client";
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
import { sampleVisualHtml, VisualReplyCard } from "./client/visual/card";
import {
  citeAttachmentSource,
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

  cleanups.push(installComposerPillHarmony());
  cleanups.push(() => {
    cleanupCometStylesOnWeb();
    cleanupStatusPillStylesOnWeb();
  });

  cleanups.push(
    client.addSettingsScreen({
      id: "preferences",
      title: "棱镜工作台",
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
      title: "任务看板",
      Component: createMatterBoardComposerPill(client),
    }),
  );

  // Composer Pill 2: Forked Side Chat (native Explorer agent tabs + popover list)
  cleanups.push(
    client.addComposerPillItem({
      id: "open-companion",
      title: "旁聊",
      Component: createSideChatComposerPill(client),
    }),
  );

  // Composer Pill 3: Independent AI Code Review (Popover / Bottom Sheet -> Inline Timeline Card)
  cleanups.push(
    client.addComposerPillItem({
      id: "ai-review",
      title: "AI 代码审阅",
      Component: AiReviewComposerPill,
    }),
  );

  // Conditional Pill 4: Bring Side Chat conclusion back to Main Chat (only inside side chats with reply)
  cleanups.push(
    client.addComposerPillItem({
      id: "side-chat-bring-back",
      title: "将旁聊结论带回主会话",
      Component: createSideChatBringBackPill(client),
    }),
  );

  // Conditional Pill 5: Pending Quotes Pill (only when quotes/annotations are staged)
  cleanups.push(
    client.addComposerPillItem({
      id: "pending-quotes",
      title: "待发送的划词引用与批注",
      Component: createPendingQuotesPill(client.composers),
    }),
  );

  // Right Explorer Panel: High-Density Task Board (fused paseo-matter-board engine + T3 visual grammar)
  cleanups.push(
    client.addWorkspacePanel({
      id: MATTER_PANEL_ID,
      title: "任务看板",
      icon: companionIcons.kanban,
      locations: ["explorer"],
      minWidth: 320,
      Component: createMatterBoardPanel(client),
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-matter-board",
      title: "打开任务看板",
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
      title: "状态流光侧栏",
      Component: createStatusFlowSidebarView(() => client.sidebarView.selectDefault()),
    }),
  );

  // Native Left Sidebar Workspace Row Live Status Badge (shows ONLY when a side chat or reviewer is running/attention/error)
  cleanups.push(
    client.addWorkspaceRowBadgeItem({
      id: "companion-live-status",
      title: "旁聊与 AI 审阅运行状态",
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
  const InlineReviewCard = createInlineReviewCard(client.composers);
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
  async function launchSlashSideChat(
    context: {
      agent: { id: string; workspaceId: string };
      workspaceLayout: ReturnType<PluginClientContext["workspaceLayout"]>;
      paseo: any;
      args: string;
    },
  ) {
    if (!getLatestCompanionPreferences().enableCompanion) {
      throw new Error("已在「设置 → 插件 → 棱镜工作台」中关闭主线分叉旁聊。");
    }
    const { agent, workspaceLayout, paseo, args } = context;
    const aside = await createForkedSideChat({
      paseo,
      parentAgentId: agent.id,
      workspaceId: agent.workspaceId,
    });
    openSideChatInExplorer(workspaceLayout, aside.id);
    const question = args.trim();
    if (question) {
      await aside.send(question);
    }
  }

  cleanups.push(
    client.addSlashCommand({
      name: "side",
      description: "在右侧开启一条继承主线上下文的分叉旁聊（不污染主对话）",
      argumentHint: "[追问内容]",
      context: "agent",
      onSubmit: launchSlashSideChat,
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "btw",
      description: "快速发起一条带主线前情的右侧旁聊（同 /side）",
      argumentHint: "[追问内容]",
      context: "agent",
      onSubmit: launchSlashSideChat,
    }),
  );

  // Slash command: /review [branch]
  cleanups.push(
    client.addSlashCommand({
      name: "review",
      description: "用独立干净上下文审阅当前代码改动，结果直接内联到主聊天流",
      argumentHint: "[branch]",
      context: "agent",
      onSubmit: async ({ agent, workspace, args, paseo, rpc }) => {
        if (!getLatestCompanionPreferences().enableAiReview) {
          throw new Error("已在「设置 → 插件 → 棱镜工作台」中关闭 AI 代码审阅。");
        }
        const arg = args.trim().toLowerCase();
        const scope = arg === "branch" || arg === "all" ? "branch" : "uncommitted";
        await runInlineReview({
          agentId: agent.id,
          workspaceId: workspace.id,
          scope,
          providerModel: null,
          modelLabel: `${agent.provider}（同主模型）`,
          paseo,
          fetchDiff: (input) => rpc(workspaceDiffRpc, input),
          publishCard: (input) => rpc(publishReviewCardRpc, input),
        });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "visual",
      description: "让当前 Agent 用 render_visual 生成自适应主题的交互图表/架构卡/UI 原型",
      argumentHint: "<想可视化的内容>",
      context: "agent",
      onSubmit: async ({ agent, args, paseo }) => {
        if (!getLatestCompanionPreferences().enableVisualReplies) {
          throw new Error("已在「设置 → 插件 → 棱镜工作台」中关闭对话内可视化卡片。");
        }
        const topic = args.trim() || "当前任务的核心结论与对比数据";
        await paseo.agents.ref(agent.id).send(
          `请调用 render_visual 工具，生成一张自包含 HTML/CSS/SVG 的主题自适应交互可视化卡片（使用 --paseo-* CSS 变量，不依赖外部 CDN），直观展示：${topic}`,
        );
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "visual-demo",
      description: "在当前会话插入一张主题自适应交互图表卡片示例",
      argumentHint: "[标题]",
      context: "agent",
      onSubmit: async ({ agent, rpc, args }) => {
        if (!getLatestCompanionPreferences().enableVisualReplies) {
          throw new Error("已在「设置 → 插件 → 棱镜工作台」中关闭对话内可视化卡片。");
        }
        const title = args.trim() || "结账链路 P99 延迟对比";
        await rpc(publishVisualRpc, {
          agentId: agent.id,
          title,
          subtitle: "沙箱交互卡片 · 自动跟随 Paseo 浅/深色主题",
          html: sampleVisualHtml,
          height: 230,
        });
      },
    }),
  );

  // Command Center entries (⌘K)
  cleanups.push(
    client.addCommandCenterItem({
      id: "cmd-open-aside",
      title: "新建主线分叉旁聊",
      icon: companionIcons.sideChat,
      context: "agent",
      onSelect: async ({ workspaceLayout, agent, paseo }) => {
        const aside = await createForkedSideChat({
          paseo,
          parentAgentId: agent.id,
          workspaceId: agent.workspaceId,
        });
        openSideChatInExplorer(workspaceLayout, aside.id);
      },
    }),
  );
  cleanups.push(
    client.addCommandCenterItem({
      id: "cmd-toggle-status-sidebar",
      title: "切换状态流光侧栏 / 原生侧栏",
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
      title: "独立 AI 审阅当前改动",
      icon: companionIcons.aiReview,
      context: "agent",
      onSelect: async ({ agent, workspace, paseo, rpc }) => {
        await runInlineReview({
          agentId: agent.id,
          workspaceId: workspace.id,
          scope: "uncommitted",
          providerModel: null,
          modelLabel: `${agent.provider}（同主模型）`,
          paseo,
          fetchDiff: (input) => rpc(workspaceDiffRpc, input),
          publishCard: (input) => rpc(publishReviewCardRpc, input),
        });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "dispatch",
      description: "将复杂任务或多条并行子任务直接拆解并派发给可见子智能体执行（自动上任务看板）",
      argumentHint: "<任务描述或并行子任务列表>",
      context: "agent",
      onSubmit: async ({ agent, args, paseo }) => {
        if (!getLatestCompanionPreferences().enableMatterBoard) {
          throw new Error("已在「设置 → 插件 → 棱镜工作台」中关闭任务看板与子智能体派发。");
        }
        const task = args.trim() || "请将当前待推进的独立子任务拆解并派发给可见子智能体并行执行";
        await paseo.agents.ref(agent.id).send(
          [
            `请按「智能分流 + 任务看板」规范执行派发：`,
            `1. 如可用，先调用 \`matter_get_config\` 获取当前主机 L1/L2 模型与并发上限配置；`,
            `2. 将以下任务拆解为独立的可见子智能体，调用 Paseo \`create_agent\`（保持默认 attached + subscribe，打标 \`labels: { "matter.role": "lead", "matter.root_agent_id": "${agent.id}" }\`）立即启动并行执行，你在主会话负责跟踪与最终汇总验收：`,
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
      title: "新建主线分叉旁聊",
      icon: companionIcons.sideChat,
      context: "agent",
      run: async ({ workspaceLayout, agent, paseo }) => {
        const aside = await createForkedSideChat({
          paseo,
          parentAgentId: agent.id,
          workspaceId: agent.workspaceId,
        });
        openSideChatInExplorer(workspaceLayout, aside.id);
      },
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
      title: "独立 AI 审阅当前改动",
      icon: companionIcons.aiReview,
      context: "agent",
      run: async ({ agent, workspace, paseo, rpc }) => {
        await runInlineReview({
          agentId: agent.id,
          workspaceId: workspace.id,
          scope: "uncommitted",
          providerModel: null,
          modelLabel: `${agent.provider}（同主模型）`,
          paseo,
          fetchDiff: (input) => rpc(workspaceDiffRpc, input),
          publishCard: (input) => rpc(publishReviewCardRpc, input),
        });
      },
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
