import type { StatusTranslate } from "./messages";

export interface WorkspacePrSummary {
  readonly number: number | null;
  readonly url: string;
  readonly state: string;
  readonly isMerged: boolean;
  readonly isDraft: boolean;
}

export interface WorkspaceChecksSummary {
  readonly status: "success" | "failure" | "pending";
  readonly failedCount: number;
  readonly passedCount: number;
  readonly pendingCount: number;
  readonly totalCount: number;
}

export interface WorkspaceServiceSummary {
  readonly runningCount: number;
  readonly totalCount: number;
  readonly firstPort: number | null;
  readonly firstName: string | null;
}

export interface WorkspaceRuntimeExtras {
  readonly waitingOn: number;
  readonly heartbeatCount: number;
  readonly pr: WorkspacePrSummary | null;
  readonly checks: WorkspaceChecksSummary | null;
  readonly services: WorkspaceServiceSummary | null;
}

export interface RawWorkspaceLike {
  readonly id: string;
  readonly waitingOn?: number;
  readonly heartbeatCount?: number;
  readonly scripts?: readonly {
    readonly scriptName?: string;
    readonly type?: string;
    readonly port?: number | null;
    readonly lifecycle?: string;
  }[];
  readonly githubRuntime?: {
    readonly pullRequest?: {
      readonly number?: number;
      readonly url?: string;
      readonly state?: string;
      readonly isMerged?: boolean;
      readonly isDraft?: boolean;
      readonly checksStatus?: string;
      readonly checks?: readonly {
        readonly status?: string;
      }[];
    } | null;
  } | null;
}

/**
 * Pure extractor for Paseo's daemon workspace payload (`githubRuntime.pullRequest`,
 * `scripts`, `waitingOn`, `heartbeatCount`).
 */
export function extractWorkspaceRuntime(raw: RawWorkspaceLike): WorkspaceRuntimeExtras {
  const waitingOn = typeof raw.waitingOn === "number" && raw.waitingOn > 0 ? raw.waitingOn : 0;
  const heartbeatCount =
    typeof raw.heartbeatCount === "number" && raw.heartbeatCount > 0 ? raw.heartbeatCount : 0;

  let pr: WorkspacePrSummary | null = null;
  let checks: WorkspaceChecksSummary | null = null;
  const rawPr = raw.githubRuntime?.pullRequest;
  if (rawPr && typeof rawPr.url === "string" && rawPr.url.length > 0) {
    const num = typeof rawPr.number === "number" ? rawPr.number : null;
    const isMerged = Boolean(rawPr.isMerged);
    const isDraft = Boolean(rawPr.isDraft);
    const state = typeof rawPr.state === "string" ? rawPr.state : "OPEN";
    pr = {
      number: num,
      url: rawPr.url,
      state,
      isMerged,
      isDraft,
    };

    const rawChecks = Array.isArray(rawPr.checks) ? rawPr.checks : [];
    let failedCount = 0;
    let passedCount = 0;
    let pendingCount = 0;
    for (const c of rawChecks) {
      if (c.status === "failure" || c.status === "cancelled") failedCount += 1;
      else if (c.status === "success") passedCount += 1;
      else if (c.status === "pending") pendingCount += 1;
    }

    const status =
      rawPr.checksStatus === "failure" || failedCount > 0
        ? "failure"
        : rawPr.checksStatus === "pending" || pendingCount > 0
          ? "pending"
          : rawPr.checksStatus === "success" || (rawChecks.length > 0 && passedCount > 0)
            ? "success"
            : null;

    if (status) {
      checks = {
        status,
        failedCount,
        passedCount,
        pendingCount,
        totalCount: rawChecks.length,
      };
    }
  }

  let services: WorkspaceServiceSummary | null = null;
  const rawScripts = Array.isArray(raw.scripts) ? raw.scripts : [];
  const serviceScripts = rawScripts.filter((s) => s && s.type !== "script");
  if (serviceScripts.length > 0) {
    const running = serviceScripts.filter(
      (s) => s.lifecycle === "running" || s.lifecycle === "starting",
    );
    const active = running.length > 0 ? running : serviceScripts;
    const withPort = active.find((s) => typeof s.port === "number" && s.port > 0);
    const firstPort = withPort?.port ?? null;
    const firstName = active[0]?.scriptName ?? null;
    services = {
      runningCount: running.length,
      totalCount: serviceScripts.length,
      firstPort,
      firstName,
    };
  }

  return { waitingOn, heartbeatCount, pr, checks, services };
}

export function formatWorkspacePr(pr: WorkspacePrSummary, t: StatusTranslate): string {
  const reference = pr.number !== null ? `#${pr.number}` : t("runtime.pr");
  if (pr.isMerged) return t("runtime.prMerged", { reference });
  if (pr.isDraft) return t("runtime.prDraft", { reference });
  return reference;
}

export function formatWorkspaceChecks(checks: WorkspaceChecksSummary, t: StatusTranslate): string {
  if (checks.status === "failure") {
    return checks.failedCount > 0
      ? t("runtime.checksFailedCount", { count: checks.failedCount })
      : t("runtime.checksFailed");
  }
  if (checks.status === "pending") {
    return checks.pendingCount > 0
      ? t("runtime.checksPendingCount", { count: checks.pendingCount })
      : t("runtime.checksPending");
  }
  return t("runtime.checksPassed");
}

export function formatWorkspaceServices(services: WorkspaceServiceSummary, t: StatusTranslate): string {
  if (services.runningCount > 1) return t("runtime.services", { count: services.runningCount });
  if (services.firstPort) return `:${services.firstPort}`;
  if (services.runningCount === 1 && services.firstName) return services.firstName;
  return t("runtime.services", { count: services.totalCount });
}
