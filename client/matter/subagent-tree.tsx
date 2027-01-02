import {
  Component,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  useAgent, useAgents, usePaseo, useRpc, useTranslation,
  type AgentRef, type PluginChatFooterItemProps, type PluginClientContext,
} from "@getpaseo/plugin/client";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { StyleSheet, Text, View } from "react-native";
import {
  boardRespondPermissionRpc,
  type MatterAttentionItem,
  type MatterCard,
  type MatterSubagentItem,
} from "../../shared/matter-contracts";
import { isReviewAgent, sideChatSource } from "../companion/model";
import { useCompanionPreferences } from "../settings";
import { useSharedWorkspaceBoard } from "./board-store";
import {
  Action, AgentRow, ElapsedTotal, SectionHeader, Segments, TaskList, compactAgentRowHeight, panelColors, type Palette,
} from "./execution-panel-elements";
import {
  agentClock, backgroundOnlyRow, boundApproval, computeDefaultSubtasksExpanded, executionTotals, isLiveTone,
  rowElapsedMs, sessionBatch, type SessionBatch,
  confirmedStopped, createPanelLock, foregroundTurn, matchesApproval, sampleApproval, type ApprovalBinding,
  extractSubtaskTimelineState, formatCompactElapsed, summarizeSubagentBatchPurpose,
  visibleTreeRows, type AgentTone, type BatchAgent, type TreeRow,
} from "./execution-panel-model";
import { createChildSampler, observeSubtasks, type TaskState } from "./execution-timeline";
import { translateMatterGeneratedMessage } from "./generated-message";
import { matterMessages } from "./messages";
import { createRunStartTracker, formatMatterActivitySummary } from "./model";
import { openMatterAgentFromClient, openMatterAgentInMainPane } from "./open-agent";
import {
  respondPermissionViaBoardRpc,
  type BoardRespondPermissionInput,
  type BoardRespondPermissionOutput,
} from "./permission-rpc";
import { useSharedSecondClock } from "./shared-clock";

function openSubagentInMainPane(
  client: PluginClientContext,
  targetAgentId: string,
  targetWorkspaceId: string,
  currentWorkspaceId: string,
  onError?: () => void,
): void {
  if (typeof openMatterAgentFromClient === "function") {
    openMatterAgentFromClient(client, {
      targetAgentId,
      targetWorkspaceId,
      currentWorkspaceId,
      ...(onError ? { onError } : {}),
    });
    return;
  }
  try {
    openMatterAgentInMainPane(client.workspaceLayout(targetWorkspaceId), targetAgentId);
  } catch {
    onError?.();
  }
}

const usePanelSecondClock: (active: boolean) => number =
  typeof useSharedSecondClock === "function" ? useSharedSecondClock : () => Date.now();

type TreeRespondPermissionRpcFn = (
  input: BoardRespondPermissionInput,
) => Promise<BoardRespondPermissionOutput>;

const canBindTreeRespondPermissionRpc =
  typeof useRpc === "function" && Boolean(boardRespondPermissionRpc);

const OptionalTreeRpcErrorBoundary: ComponentType<{
  readonly onError?: () => void;
  readonly children: ReactNode;
}> | null =
  typeof Component === "function"
    ? class OptionalTreeRpcBoundaryImpl extends Component<
        { readonly onError?: () => void; readonly children: ReactNode },
        { hasError: boolean }
      > {
        override state = { hasError: false };

        static getDerivedStateFromError(): { hasError: boolean } {
          return { hasError: true };
        }

        override componentDidCatch(): void {
          this.props.onError?.();
        }

        override render(): ReactNode {
          return this.state.hasError ? null : this.props.children;
        }
      }
    : null;

function TreeRespondPermissionRpcConnector({
  targetRef,
}: {
  readonly targetRef: { current: TreeRespondPermissionRpcFn | null };
}) {
  const invoker = useRpc(boardRespondPermissionRpc);
  const fn =
    typeof invoker === "function" ? (invoker as TreeRespondPermissionRpcFn) : null;
  useLayoutEffect(() => {
    targetRef.current = fn;
    return () => {
      if (targetRef.current === fn) targetRef.current = null;
    };
  }, [fn, targetRef]);
  return null;
}

const useLegacyTreeRespondPermissionRpc: () => TreeRespondPermissionRpcFn | null =
  !OptionalTreeRpcErrorBoundary && canBindTreeRespondPermissionRpc
    ? function useDirectTreeRespondPermissionRpc() {
        const invoker = useRpc(boardRespondPermissionRpc);
        return typeof invoker === "function" ? (invoker as TreeRespondPermissionRpcFn) : null;
      }
    : function useNoopTreeRespondPermissionRpc() {
        return null;
      };

function TreeRespondPermissionRpcSlot({
  targetRef,
}: {
  readonly targetRef: { current: TreeRespondPermissionRpcFn | null };
}) {
  if (!OptionalTreeRpcErrorBoundary || !canBindTreeRespondPermissionRpc) return null;
  return (
    <OptionalTreeRpcErrorBoundary onError={() => { targetRef.current = null; }}>
      <TreeRespondPermissionRpcConnector targetRef={targetRef} />
    </OptionalTreeRpcErrorBoundary>
  );
}

function helper(agent: PluginAgentSnapshot) {
  return agent.background || ("internal" in agent && agent.internal === true) || !!sideChatSource(agent) || isReviewAgent(agent);
}

function parentId(agent: PluginAgentSnapshot) {
  if (agent.parentAgent && agent.parentAgent.hostId !== agent.hostId) return null;
  return agent.parentAgent?.id ?? agent.parentAgentId ?? agent.labels["paseo.parent-agent-id"] ??
    agent.labels["matter.parent_lead_id"] ??
    agent.labels["matter.root_agent_id"];
}

function agentTone(agent: PluginAgentSnapshot): AgentTone {
  if (agent.attentionReason === "permission") return "permission";
  if (agent.status === "error") return "error";
  if (agent.status === "running" || agent.status === "initializing" || agent.backgroundWork?.count > 0) return "running";
  if (agent.attentionReason === "error") return "error";
  return "done";
}

function cardStart(card?: MatterCard) {
  return card?.turnStartedAt ?? card?.lastTurnStartedAt;
}

function turnKey(card?: MatterCard) {
  return JSON.stringify([card?.turnId, cardStart(card)]);
}

function useBatch(
  rootId: string, hostId: string, workspaceId: string, boundary: string | undefined,
  cards: readonly MatterCard[], boundaryAtMs: number | undefined,
) {
  const { t } = useTranslation(matterMessages);
  const eligible = (a: PluginAgentSnapshot) => a.hostId === hostId && a.ref.hostId === hostId &&
    !!a.workspaceId && a.ref.id === a.id && a.id !== rootId && a.status !== "closed" && !helper(a);
  const direct = useAgents({
    hosts: [hostId],
    where: a => eligible(a) && parentId(a) === rootId,
  });
  const parents = useMemo(() => new Set([rootId, ...direct.map(ref => ref.id)]), [rootId, direct]);
  // useAgents returns stable references, not snapshots. Include only changes
  // affecting membership/status in the group key and the live title in its descriptor.
  const groups = useAgents({
    hosts: [hostId],
    where: a => eligible(a) && parents.has(parentId(a) ?? ""),
    groupBy: a => ({
      key: JSON.stringify([
        a.id,
        parentId(a),
        agentTone(a),
        Date.parse(a.createdAt) || 0,
        a.status === "running" || a.status === "initializing",
        a.provider,
        a.model,
        a.currentModeId,
        a.workspaceId,
        a.labels?.["matter.id"]?.trim() || null,
        a.labels?.["matter.title"]?.trim() || null,
        a.status !== "error" && a.attentionReason === "error",
      ]),
      title: a.title?.trim(),
    }),
  });
  const tracked = useRef<SessionBatch>({ rows: [], prior: new Set() });
  const batch = useMemo(() => {
    const now = Date.now();
    const previous = new Map(tracked.current.rows.map(row => [row.id, row]));
    const members = new Map<string, MatterSubagentItem>();
    const localCards = cards.filter(card => card.workspaceId === workspaceId || card.parentAgentId === rootId);
    const byId = new Map(localCards.map(card => [card.agentId, card]));
    const byMatterId = new Map<string, MatterCard>();
    for (const card of cards) {
      const cardMatterId = card.matterId?.trim();
      if (cardMatterId && !byMatterId.has(cardMatterId)) byMatterId.set(cardMatterId, card);
    }
    for (const card of localCards) {
      const cardMatterId = card.matterId?.trim();
      if (cardMatterId) byMatterId.set(cardMatterId, card);
    }
    const approvals = new Map<string, MatterAttentionItem>();
    const archived = new Set<string>();
    const errors = new Map<string, MatterAttentionItem>();
    const cardByExecutorId = new Map<string, MatterCard>();
    const batchMemberIds = new Set<string>();
    const supersededExecutorIds = new Set<string>();
    const selfRecoveredExecutorIds = new Set<string>();
    for (const card of localCards) {
      if (card.archived || card.hidden || card.paseoArchived) archived.add(card.agentId);
      if (
        card.agentStatus !== "error" &&
        (card.turnOutcome === "completed" || card.turnOutcome === "canceled")
      ) {
        selfRecoveredExecutorIds.add(card.agentId);
      }
      for (const child of [...(card.batchMembers ?? []), ...card.subagents]) {
        members.set(child.agentId, child);
        cardByExecutorId.set(child.agentId, card);
        if (child.archived) archived.add(child.agentId);
        if (child.errorSuperseded) {
          supersededExecutorIds.add(child.agentId);
        } else if (
          child.status !== "error" &&
          !child.lastError &&
          (child.turnOutcome === "completed" || child.turnOutcome === "canceled")
        ) {
          selfRecoveredExecutorIds.add(child.agentId);
        }
      }
      for (const child of card.batchMembers ?? []) {
        batchMemberIds.add(child.agentId);
      }
      for (const exec of card.executors ?? []) {
        cardByExecutorId.set(exec.agentId, card);
        if (exec.archived) archived.add(exec.agentId);
        if (exec.errorSuperseded) {
          supersededExecutorIds.add(exec.agentId);
        } else if (
          exec.runtimeStatus !== "error" &&
          exec.executionState !== "error" &&
          !exec.lastError &&
          (exec.currentTurn?.outcome === "completed" || exec.currentTurn?.outcome === "canceled")
        ) {
          selfRecoveredExecutorIds.add(exec.agentId);
        }
      }
      for (const execId of card.executorIds ?? []) {
        if (!cardByExecutorId.has(execId)) cardByExecutorId.set(execId, card);
      }
      for (const item of card.attentions) {
        if (item.source === "error" || item.source === "subagent_error") errors.set(item.agentId, item);
        if (item.source === "permission" || item.source === "subagent_permission") approvals.set(item.agentId, item);
      }
    }
    const refs = new Map<string, AgentRef>();
    const foreground = new Set<string>();
    const agents: BatchAgent[] = groups.map(group => {
      const [
        id,
        parent,
        tone,
        createdAtMs,
        active,
        provider,
        model,
        modeId,
        childWorkspace,
        labelMatterId,
        labelMatterTitle,
        staleErrorReasonOnly,
      ] = JSON.parse(group.key) as [
        string,
        string,
        AgentTone,
        number,
        boolean,
        string,
        string | null,
        string | null,
        string,
        string | null,
        string | null,
        boolean,
      ];
      refs.set(id, group.items[0]);
      if (active && childWorkspace === workspaceId) foreground.add(id);
      const card = byId.get(id);
      const member = members.get(id);
      const info = card ?? member;
      const turn = info?.workspaceId && info.workspaceId !== childWorkspace ? undefined : info;
      const error = errors.get(id);
      const permission = approvals.has(id) || !!member?.pendingPermissionCount || tone === "permission";
      const boardStatus = card?.agentStatus ?? member?.status;
      const stillRunning = turn && !turn.turnEndedAt && (boardStatus === "running" || boardStatus === "initializing");
      const cardMatterId = card?.matterId?.trim() || null;
      const matterId = labelMatterId || (cardMatterId && cardMatterId !== id ? cardMatterId : null);
      const matterCard =
        (matterId ? byMatterId.get(matterId) : undefined) ??
        cardByExecutorId.get(id) ??
        byId.get(parent) ??
        card;
      const matchedMatterCard = matterId
        ? byMatterId.get(matterId) ??
          [cardByExecutorId.get(id), byId.get(parent), card].find(
            candidate =>
              candidate &&
              (!candidate.matterId?.trim() || candidate.matterId.trim() === matterId),
          )
        : undefined;
      const matterOpen = matterId
        ? matchedMatterCard
          ? matchedMatterCard.status !== "done" &&
            !matchedMatterCard.archived &&
            !matchedMatterCard.hidden &&
            !matchedMatterCard.paseoArchived
          : true
        : false;
      const supersededHistoricalError =
        !permission &&
        (tone === "error" || turn?.turnOutcome === "failed") &&
        !error &&
        supersededExecutorIds.has(id);
      const selfRecoveredStaleErrorReason =
        !permission &&
        tone === "error" &&
        staleErrorReasonOnly &&
        !error &&
        selfRecoveredExecutorIds.has(id);
      const effectiveTone = permission
        ? "permission"
        : tone === "running" || (tone === "done" && stillRunning)
          ? "running"
          : supersededHistoricalError
            ? "stopped"
            : selfRecoveredStaleErrorReason
              ? turn?.turnOutcome === "canceled"
                ? "stopped"
                : "done"
              : error || turn?.turnOutcome === "failed"
                ? "error"
                : turn?.turnOutcome === "canceled"
                  ? "stopped"
                  : tone;
      const old = previous.get(id);
      const clock = agentClock(effectiveTone, turn,
        old?.observedAtMs != null && old.workspaceId === childWorkspace ? old : undefined, now);
      const fallbackMatterTitle = matterCard
        ? translateMatterGeneratedMessage(matterCard.titleMessage, t) || matterCard.title?.trim() || null
        : null;
      return {
        id, parentId: parent, createdAtMs, workspaceId: childWorkspace, ...clock,
        error: supersededHistoricalError || selfRecoveredStaleErrorReason
          ? undefined
          : error?.detail || member?.lastError || translateMatterGeneratedMessage(error?.summaryMessage, t) ||
            error?.summary || formatMatterActivitySummary(card?.summary, card?.summaryMessage, t),
        archived: archived.has(id) || (supersededHistoricalError && !batchMemberIds.has(id)),
        tone: effectiveTone,
        backgroundOnly: backgroundOnlyRow(tone, active, effectiveTone),
        title: group.title || translateMatterGeneratedMessage(card?.titleMessage, t) || card?.title || t("subagent"),
        matterId,
        matterTitle: labelMatterTitle || fallbackMatterTitle,
        matterOpen,
        provider, model, modeId,
      };
    });
    const selected = sessionBatch(rootId, agents, tracked.current, boundary, boundaryAtMs);
    return { byId, approvals, refs, foreground, ...selected };
  }, [groups, cards, rootId, workspaceId, t, boundaryAtMs, boundary]);
  useLayoutEffect(() => { tracked.current = batch; }, [batch]);
  return batch;
}

type FooterProps = PluginChatFooterItemProps & { client: PluginClientContext };
type SessionProps = FooterProps & { workspaceId: string; selfRef: AgentRef; selfTitle: string | null };
type PanelProps = SessionProps & ReturnType<typeof useBatch> & { tasks: TaskState };

export function createMatterSubagentTreeFooter(client: PluginClientContext) {
  return function MatterSubagentTreeFooter(props: PluginChatFooterItemProps) {
    const preferences = useCompanionPreferences();
    const self = useAgent(props.agentId, a => ({ ref: a.ref, hostId: a.hostId, workspaceId: a.workspaceId, title: a.title, helper: helper(a) }));
    if (!preferences.enableMatterBoard || !self || self.hostId !== props.host.id || self.ref.hostId !== props.host.id || self.helper) return null;
    return <Session key={JSON.stringify([props.host.id, self.workspaceId, props.agentId])} {...props} client={client}
      selfRef={self.ref} workspaceId={self.workspaceId} selfTitle={self.title} />;
  };
}

const emptyCards: MatterCard[] = [];
function Session(props: SessionProps) {
  const { agentId, host, workspaceId, selfRef } = props;
  const paseo = usePaseo();
  const [tasks, setTasks] = useState(() => extractSubtaskTimelineState([], null, 0));
  useEffect(() => observeSubtasks(paseo.agents.ref(selfRef).timeline, setTasks), [paseo, selfRef]);
  const { snapshot, driver } = useSharedWorkspaceBoard(workspaceId, agentId, host.id);
  const { boundary, boundaryAtMs } = tasks.tracker;
  const batch = useBatch(agentId, host.id, workspaceId, boundary, snapshot?.matters ?? emptyCards, boundaryAtMs);
  // Keep the latest result visible until the next turn, even with no live rows.
  if (!tasks.tasks.length && !batch.rows.length) return driver;
  return <>{driver}<Panel key={batch.batchKey ?? boundary} {...props} {...batch} tasks={tasks} /></>;
}

function useMountedRef() {
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  return mountedRef;
}

type StopConfirmation = { key: string; turns: Map<string, string>; expires: number };
const clockKey = (row: TreeRow) => JSON.stringify([row.workspaceId, row.id, row.observedAtMs]);
const requestKey = (id: string, requestId: string) => JSON.stringify([id, requestId]);

// A successful group folds once. Reopening it is local to that result, not a
// preference to expand the next completed group in the same conversation.
function useGroupExpansion(resultKey: string | null, defaultOpen: boolean) {
  const [choice, setChoice] = useState<{ resultKey: string | null; open: boolean }>();
  const open = choice?.resultKey === resultKey ? choice.open : resultKey == null && defaultOpen;
  return [open, () => setChoice({ resultKey, open: !open })] as const;
}

function Panel({ client, workspaceId, agentId, selfTitle, theme, layout, tasks, rows, byId, approvals, refs, foreground }: PanelProps) {
  const { locale, t } = useTranslation(matterMessages);
  const paseo = usePaseo();
  const toast = typeof useToast === "function" ? useToast() : undefined;
  const respondPermissionRpcRef = useRef<TreeRespondPermissionRpcFn | null>(null);
  const legacyRespondPermissionRpc = useLegacyTreeRespondPermissionRpc();
  if (!OptionalTreeRpcErrorBoundary) {
    respondPermissionRpcRef.current = legacyRespondPermissionRpc;
  }
  const mountedRef = useMountedRef();
  const colors = panelColors(theme);
  const [confirm, setConfirm] = useState<StopConfirmation>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(createPanelLock());
  const [starts] = useState(createRunStartTracker);
  useLayoutEffect(() => {
    starts.prune(new Set(rows.filter(row => isLiveTone(row.tone)).map(clockKey)));
  }, [rows, starts]);
  const submitted = useRef(new Map<string, "sending" | "blocked">());
  const [approvalStates, setApprovalStates] = useState(() => new Map<string, "sending" | "blocked">());
  const purpose = summarizeSubagentBatchPurpose(rows, { locale });
  const runningIds = rows.filter(row => row.tone === "running" && foreground.has(row.id)).map(row => row.id);
  const batchKey = JSON.stringify(runningIds.map(id => [id, turnKey(byId.get(id))]));
  const confirming = confirm?.key === batchKey;
  const current = useRef({ rows, byId, approvals, foreground });
  useLayoutEffect(() => { current.current = { rows, byId, approvals, foreground }; }, [rows, byId, approvals, foreground]);
  const done = rows.filter(row => row.tone === "done").length;
  const tone = purpose.approvals ? "permission" : purpose.errors ? "error" : purpose.running ? "running" :
    done < rows.length ? "stopped" : "done";
  const [tasksOpen, toggleTasks] = useGroupExpansion(
    tasks.tasks.length && !tasks.hasUnfinished ? JSON.stringify(tasks.tasks.map(task => task.key)) : null,
    computeDefaultSubtasksExpanded(tasks.tasks.length, rows.length));
  const [expanded, toggleAgents] = useGroupExpansion(
    rows.length && done === rows.length ? JSON.stringify(rows.map(row => [row.id, row.turnId, row.observedAtMs])) : null, true);
  const self = byId.get(agentId);
  const title = self?.stage?.trim() || translateMatterGeneratedMessage(self?.titleMessage, t) ||
    self?.title.trim() || selfTitle?.trim() || t("panelPurpose");
  const ticking = purpose.approvals > 0 || (expanded && purpose.running > 0) ||
    (tasksOpen && tasks.tasks.some(task => task.status === "in_progress"));
  const now = usePanelSecondClock(ticking);
  const totals = executionTotals(tasks.tasks, rows, now);
  useEffect(() => {
    if (!confirm) return;
    const timeout = setTimeout(() => setConfirm(undefined), Math.max(0, confirm.expires - Date.now()));
    return () => clearTimeout(timeout);
  }, [confirm]);

  const workspaceFor = (id: string) => rows.find(row => row.id === id)?.workspaceId ?? workspaceId;

  function stop(ids: string[], key: string) {
    void lock.current.run(async () => {
      const armed = confirm?.key === key && confirm.expires > Date.now() ? confirm.turns : null;
      setBusy(true);
      setConfirm(undefined);
      const turns = new Map<string, string>();
      try {
        const results = await Promise.allSettled(ids.map(async id => {
          if (!foreground.has(id) || workspaceFor(id) !== workspaceId) return false;
          const ref = refs.get(id)!;
          const handle = paseo.agents.ref(ref);
          const snapshot = (await handle.refresh())?.agent;
          const turn = foregroundTurn(snapshot, id, workspaceId);
          const latest = current.current;
          if (!mountedRef.current || !turn || !latest.foreground.has(id) ||
              !latest.rows.some(r => r.id === id && r.tone === "running") ||
              turnKey(latest.byId.get(id)) !== turnKey(byId.get(id)) ||
              (byId.get(id)?.turnId && byId.get(id)?.turnId !== turn)) return false;
          if (!armed) {
            turns.set(id, turn);
            return true;
          }
          if (armed.get(id) !== turn) return false;
          const result = await handle.reload();
          return confirmedStopped(result?.agent, id, workspaceId);
        }));
        if (!mountedRef.current) return;
        if (!armed && turns.size) {
          setConfirm({ key, turns, expires: Date.now() + 3500 });
          return;
        }
        const count = results.filter(r => r.status === "fulfilled" && r.value).length;
        toast?.show?.(count === ids.length ? t("stopped", { count }) :
          t("stopPartial", { count, failed: ids.length - count }), { variant: "info" });
      } finally { if (mountedRef.current) setBusy(false); }
    });
  }

  async function allow(
    id: string,
    binding: ApprovalBinding,
    stillShown: () => boolean,
    open: () => void,
    behavior: "allow" | "deny" = "allow",
  ) {
    const targetWorkspaceId = workspaceFor(id);
    if (targetWorkspaceId !== workspaceId) { open(); return; }
    const key = requestKey(id, binding.requestId);
    if (!mountedRef.current || submitted.current.has(key) || !stillShown()) return;
    submitted.current.set(key, "sending");
    setApprovalStates(new Map(submitted.current));
    try {
      const agent = paseo.agents.ref(refs.get(id)!);
      const before = (await agent.refresh())?.agent;
      if (!mountedRef.current) return;
      if (!stillShown() || !boundApproval(binding, current.current.approvals.get(id)?.permissionId) ||
          before?.id !== id || before.workspaceId !== workspaceId ||
          !matchesApproval(binding, before.pendingPermissions)) {
        open();
        return;
      }
      const matched = before.pendingPermissions.find((req) => req.id === binding.requestId);
      const expectedLabel =
        (typeof matched?.title === "string" && matched.title.trim()) ||
        (typeof matched?.name === "string" && matched.name.trim()) ||
        undefined;
      const expectedDescription =
        typeof matched?.description === "string" && matched.description.trim()
          ? matched.description.trim()
          : undefined;
      const fallbackDirect = async (): Promise<boolean> => {
        await agent.respondToPermission({ requestId: binding.requestId, response: { behavior } });
        const after = (await agent.refresh())?.agent;
        return Boolean(
          after?.id === id &&
            after.workspaceId === workspaceId &&
            !after.pendingPermissions.some((request) => request.id === binding.requestId),
        );
      };
      const outcome =
        typeof respondPermissionViaBoardRpc === "function"
          ? await respondPermissionViaBoardRpc({
              rpc: respondPermissionRpcRef.current,
              input: {
                workspaceId: targetWorkspaceId,
                agentId: id,
                requestId: binding.requestId,
                behavior,
                ...(expectedLabel ? { expectedLabel } : {}),
                ...(expectedDescription ? { expectedDescription } : {}),
              },
              fallbackDirect,
            })
          : (await fallbackDirect())
            ? { ok: true as const, usedFallback: true }
            : { ok: false as const, issue: "actionFailed" as const, error: null, usedFallback: true };
      if (!outcome.ok) {
        if (mountedRef.current) {
          if (outcome.issue === "stale") {
            toast?.show?.(t("boardStale"), { variant: "info" });
          } else {
            toast?.error?.(t(behavior === "allow" ? "panelApprovalFailed" : "panelDenyFailed"));
            open();
          }
        }
        return;
      }
      if (mountedRef.current) {
        toast?.show?.(
          behavior === "allow" ? "✓ " + t("panelAllowTool") : t("panelDenySuccess"),
          { variant: behavior === "allow" ? "success" : "info" },
        );
      }
    } catch {
      if (mountedRef.current) {
        toast?.error?.(t(behavior === "allow" ? "panelApprovalFailed" : "panelDenyFailed"));
        open();
      }
    } finally {
      // A timeout may conceal a successful response. Never submit the same ID twice.
      submitted.current.set(key, "blocked");
      if (mountedRef.current) setApprovalStates(new Map(submitted.current));
    }
  }

  const visible = visibleTreeRows(rows, expanded);
  const notifyOpenError = () => toast?.error?.(t("openAgentError"));
  const lines = visible.map(row => {
    const id = row.id;
    const approval = approvals.get(id);
    return <AgentLine key={JSON.stringify([id, row.workspaceId, row.turnId, row.observedAtMs,
        approval?.permissionId, row.tone === "permission"])}
      row={row} agentRef={refs.get(id)!} now={now} colors={colors} workspaceId={workspaceFor(id)} compact={layout.compact} strip={!expanded}
      readOnly={workspaceFor(id) !== workspaceId} starts={starts} approval={approval} states={approvalStates} allow={allow}
      open={() => openSubagentInMainPane(client, id, workspaceFor(id), workspaceId, notifyOpenError)} />;
  });
  return (
    <View style={[styles.outer, layout.compact && styles.compactOuter]}>
      <View style={[styles.panel, layout.compact && styles.compactPanel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
        testID="paseo-matter-subagent-tree">
        {OptionalTreeRpcErrorBoundary ? <TreeRespondPermissionRpcSlot targetRef={respondPermissionRpcRef} /> : null}
        {tasks.tasks.length > 0 && <>
          <SectionHeader colors={colors} title={title} tone={tasks.hasUnfinished ? "running" : "done"} compact={layout.compact}
            badge={t("panelTasks", { ratio: t("ratio", { current: tasks.doneCount, total: tasks.tasks.length }) })}
            expanded={tasksOpen} toggle={toggleTasks} testID="matter-tasks-toggle">
            {(totals.combined ?? totals.tasks) != null && (
              <ElapsedTotal colors={colors} ms={totals.combined ?? totals.tasks} whole={totals.combined != null || !rows.length} />
            )}
          </SectionHeader>
          <TaskList colors={colors} tasks={tasks.tasks} now={now} expanded={tasksOpen} />
          {tasksOpen && rows.length > 0 && <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />}
        </>}
        {rows.length > 0 && <>
          <SectionHeader colors={colors} tone={tone} title={tone === "done" && !expanded ? t("completed") : purpose.title} compact={layout.compact}
            badge={t("panelAgents", { ratio: t("ratio", { current: done, total: rows.length }) })}
            suffix={purpose.approvals > 0 ? t("panelApproval", { count: purpose.approvals }) :
              tone === "stopped" ? t("panelStopped") : undefined}
            expanded={expanded} toggle={toggleAgents} testID="matter-subagent-tree-toggle">
            {totals.agents != null && <ElapsedTotal colors={colors} ms={totals.agents} whole={!tasks.tasks.length} />}
            {runningIds.length > 0 && <Action label={t(busy ? "stopping" : confirming ? "confirmStop" : "stop")}
              color={colors.error} colors={colors} variant={confirming ? "confirm" : "danger"}
              disabled={busy} testID="matter-subagent-tree-stop" dense={layout.compact === false}
              onPress={() => stop(runningIds, batchKey)} />}
          </SectionHeader>
          {visible.length > 0 && <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={!expanded}
            style={{ maxHeight: expanded ? (layout.compact ? (purpose.approvals ? 5 : 4) * compactAgentRowHeight : 270) : (layout.compact ? 156 : 180) }}>
            {lines}
          </ScrollView>}
          {!expanded && <Segments colors={colors} tones={rows.map(row => row.tone)} />}
        </>}
      </View>
    </View>
  );
}

type AgentLineProps = {
  row: TreeRow; colors: Palette; now: number; approval?: MatterAttentionItem;
  workspaceId: string; readOnly: boolean; agentRef: AgentRef; compact: boolean; strip: boolean; open(): void;
  starts: ReturnType<typeof createRunStartTracker>;
  states: ReadonlyMap<string, "sending" | "blocked">;
  allow(
    id: string,
    binding: ApprovalBinding,
    shown: () => boolean,
    open: () => void,
    behavior?: "allow" | "deny",
  ): Promise<void>;
};

function InlineApproval({
  id,
  title,
  binding,
  state,
  compact,
  colors,
  onRespond,
}: {
  id: string;
  title: string;
  binding: ApprovalBinding;
  state?: "sending" | "blocked";
  compact: boolean;
  colors: Palette;
  onRespond: (behavior: "allow" | "deny") => void;
}) {
  const { t } = useTranslation(matterMessages);
  return (
    <View style={styles.inlineApprovalActions} testID={`matter-subagent-tree-approval-${id}`}>
      <Action
        label={state ? "…" : t("panelAllow")}
        dense={!compact}
        touchCompact={compact}
        color={colors.permissionInk}
        fill={colors.marks.permission}
        colors={colors}
        variant="permission"
        disabled={!!state}
        testID={`matter-subagent-tree-allow-${id}`}
        accessibilityLabel={[t("panelAllowTool"), title, binding.detail].join(" · ")}
        onPress={() => onRespond("allow")}
      />
      <Action
        label={state ? "…" : t("panelDeny")}
        dense={!compact}
        touchCompact={compact}
        color={colors.error}
        colors={colors}
        variant="danger"
        disabled={!!state}
        testID={`matter-subagent-tree-deny-${id}`}
        accessibilityLabel={[t("panelDenyTool"), title, binding.detail].join(" · ")}
        onPress={() => onRespond("deny")}
      />
    </View>
  );
}

function AgentLine({ row, readOnly, colors, now, approval, workspaceId, agentRef, compact, strip, open, starts,
  states, allow }: AgentLineProps) {
  const { t } = useTranslation(matterMessages);
  const mounted = useMountedRef();
  const paseo = usePaseo();
  const { id, tone, turnId, turnStartedAtMs } = row;
  const key = clockKey(row);
  const running = tone === "running" && !row.backgroundOnly;
  const pending = tone === "permission";
  const [sample, setSample] = useState<ApprovalBinding | null>(null);
  const [progress, setProgress] = useState("");
  const [sampledAt, setSampledAt] = useState(() => starts.peek(key));
  const binding = pending && !readOnly ? boundApproval(sample, approval?.permissionId) : null;
  const shown = useRef(binding);
  useLayoutEffect(() => { shown.current = binding; }, [binding]);
  const state = binding && states.get(requestKey(id, binding.requestId));
  const activity = useAgent(agentRef, a => running || pending ? a.lastActivityAt : null);
  const sampler = useRef<ReturnType<typeof createChildSampler> | null>(null);

  // Bind approval details to this exact request. Only the clock survives a change
  // of permission, a folded tree or an unmounted row within the same live turn.
  useLayoutEffect(() => {
    setSample(null);
    if (!running && !pending) return;
    const child = createChildSampler(
      () => paseo.agents.ref(agentRef).timeline.refetch({ direction: "tail", projection: "projected", limit: 60 }),
      page => {
        const agent = page.agent;
        const turn = agent?.activeTurn;
        if (agent?.id !== id || agent.workspaceId !== workspaceId ||
            (turnId && turn?.turnId && turnId !== turn.turnId)) {
          setSample(null);
          return;
        }
        if (turn?.startedAt && turnStartedAtMs == null) {
          setSampledAt(starts.resolve(key, true, turn.startedAt, Date.now(), turn.turnId ?? turnId ?? key));
        }
        if (pending) {
          setSample(sampleApproval(agent.pendingPermissions));
          return;
        }
        const activeId = turn?.turnId ?? turnId ?? page.entries.at(-1)?.turnId;
        const start = turnStartedAtMs ?? Date.parse(turn?.startedAt ?? "");
        const boundary = page.entries.findLastIndex(e => e.item.type === "user_message");
        const entries = page.entries.slice(Math.max(0, boundary)).filter(e => {
          if (e.turnId && activeId) return e.turnId === activeId;
          if (Number.isFinite(start)) return Date.parse(e.timestamp) >= start;
          return !turn && boundary >= 0;
        });
        const tasks = extractSubtaskTimelineState(entries, null, Date.now());
        if (tasks.tasks.length) setProgress(tasks.doneCount + "/" + tasks.tasks.length);
        else if (entries.some(e => e.item.type === "user_message" || e.item.type === "todo")) setProgress("");
      },
    );
    sampler.current = child;
    return () => { child.dispose(); sampler.current = null; };
  }, [paseo, id, agentRef, workspaceId, running, pending, starts, key, turnId, turnStartedAtMs]);
  useEffect(() => {
    sampler.current?.request(pending);
  }, [activity, running, pending, id, paseo, agentRef, workspaceId, key, turnId, turnStartedAtMs]);

  function respond(behavior: "allow" | "deny") {
    if (!binding || state) { open(); return; }
    void allow(id, binding, () => mounted.current && shown.current === binding, open, behavior);
  }
  const elapsed = rowElapsedMs({ ...row, turnStartedAtMs: turnStartedAtMs ?? sampledAt ?? undefined }, now);
  const conflict = sample && approval?.permissionId && sample.requestId !== approval.permissionId;
  const permissionDetail = conflict ? null : binding?.detail || approval?.detail ||
    translateMatterGeneratedMessage(approval?.summaryMessage, t) || approval?.summary;
  const canAllow = binding && state !== "blocked";
  const action = canAllow ? (
    <InlineApproval
      id={id}
      title={row.title}
      binding={binding}
      state={state ?? undefined}
      compact={compact}
      colors={colors}
      onRespond={respond}
    />
  ) : null;
  return (
    <AgentRow row={row} colors={colors} compact={compact} strip={strip} rowTap open={open} progress={progress}
      status={tone !== "done"} elapsed={formatCompactElapsed(elapsed)} action={action}>
      {pending ? <Text selectable numberOfLines={canAllow ? undefined : 3}
        style={[styles.detail, { color: colors.permission }]}>
        {permissionDetail || t("permissionDetail")}
        {!canAllow && " · " + t("subagentPermissionRecommendation")}
      </Text> : tone === "error" ? <Text selectable numberOfLines={2} style={[styles.detail, { color: colors.error }]}>
        {row.error || t("treeErrorDetail")}
      </Text> : null}
    </AgentRow>
  );
}

const styles = StyleSheet.create({
  outer: { width: "100%", paddingTop: 10, paddingBottom: 6 },
  compactOuter: { paddingTop: 4, paddingBottom: 2 },
  panel: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 4, overflow: "hidden" },
  compactPanel: { paddingHorizontal: 8, paddingVertical: 2 },
  divider: { height: 1, marginVertical: 5 },
  detail: { fontSize: 11.5, lineHeight: 16 },
  inlineApprovalActions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, flexShrink: 0 },
});
