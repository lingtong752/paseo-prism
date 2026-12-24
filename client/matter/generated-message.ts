import type { MatterActionFailure, MatterGeneratedMessage } from "../../shared/matter-contracts";
import type { MatterTranslate } from "./messages";

export function translateMatterGeneratedMessage(
  message: MatterGeneratedMessage | null | undefined,
  t: MatterTranslate,
): string | null {
  if (!message) return null;
  const { key, values } = message;
  const text = (name: string) => {
    const value = values?.[name];
    return typeof value === "string" ? value : "";
  };
  const id = text("id");
  const label = text("label");
  const subagentName = () => text("title") || (id ? t("sessionTitle", { id }) : t("subagent"));

  switch (key) {
    case "sessionTitle":
      return id ? t("sessionTitle", { id }) : null;
    case "subagentTitle":
      return t("subagent");
    case "batchTitle":
      return typeof values?.count === "number" && Number.isFinite(values.count)
        ? t("batchTitle", { count: values.count })
        : null;
    case "permissionSummary":
      return label ? t("permissionSummary", { label }) : t("permissionDetail");
    case "subagentPermissionSummary":
      return label
        ? t("subagentPermissionSummary", { label, title: subagentName() })
        : t("subagentPermissionNoLabel", { title: subagentName() });
    case "subagentErrorSummary":
      return t("subagentErrorSummary", { title: subagentName() });
    case "activityRun": {
      const command = text("command");
      return command ? t(key, { command }) : null;
    }
    case "activityRead":
    case "activityEdit": {
      const path = text("path");
      return path ? t(key, { path }) : null;
    }
    case "activityFile": {
      const tool = text("tool");
      const path = text("path");
      return tool && path ? t(key, { tool, path }) : null;
    }
    case "activitySearch": {
      const query = text("query");
      return query ? t(key, { query }) : null;
    }
    case "activityDelegate": {
      const prompt = text("prompt");
      return prompt ? t(key, { prompt }) : null;
    }
    case "activityTool": {
      const tool = text("tool");
      return tool ? t(key, { tool }) : null;
    }
    case "canceledWithReason":
      return text("reason") ? t(key, { reason: text("reason") }) : t("canceledSummary");
    case "summaryArchived":
    case "summaryWaiting":
    case "summaryError":
    case "summaryReview":
    case "summaryDone":
    case "summaryWorking":
    case "summaryRunning":
    case "reportedBlocked":
    case "reportedNeedsUser":
    case "errorSummary":
    case "errorDetail":
    case "permissionRecommendation":
    case "subagentPermissionRecommendation":
    case "errorRecommendation":
    case "subagentErrorRecommendation":
    case "canceledSummary":
    case "archivedSummary":
    case "closedSummary":
    case "completedSummary":
    case "failedSummary":
      return t(key);
    default:
      return null;
  }
}

export function formatMatterActionFailure(
  failure: MatterActionFailure,
  action: "archive" | "restore" | "skill",
  t: MatterTranslate,
): string {
  const title = failure.title;
  const label = (() => {
    switch (failure.issue) {
      case "sessionMissing":
        return t("archiveSessionMissing");
      case "pendingApproval":
        return title ? t("archivePendingNamed", { title }) : t("archiveAttention");
      case "stillRunning":
        return title ? t("archiveRunningNamed", { title }) : t("archiveRunning");
      case "restoreNotConfirmed":
        return t("restoreNotConfirmed");
      case "skillMissing":
        return t("skillSourceMissing");
      default:
        return t(action === "archive" ? "archiveError" : action === "restore" ? "restoreError" : "skillSyncError");
    }
  })();
  const detail = [failure.issue === "actionFailed" ? title : null, ...(failure.details ?? [])].filter(Boolean);
  return [label, ...detail].join("\n");
}
