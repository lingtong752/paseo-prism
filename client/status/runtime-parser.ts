export interface WorkspacePrSummary {
  readonly number: number | null;
  readonly url: string;
  readonly state: string;
  readonly isMerged: boolean;
  readonly isDraft: boolean;
  readonly label: string;
}

export interface WorkspaceChecksSummary {
  readonly status: "success" | "failure" | "pending";
  readonly failedCount: number;
  readonly passedCount: number;
  readonly pendingCount: number;
  readonly totalCount: number;
  readonly label: string;
}

export interface WorkspaceServiceSummary {
  readonly runningCount: number;
  readonly totalCount: number;
  readonly firstPort: number | null;
  readonly firstName: string | null;
  readonly label: string;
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
    const numText = num !== null ? `#${num}` : "PR";
    const suffix = isMerged ? " 已合并" : isDraft ? " 草稿" : "";
    pr = {
      number: num,
      url: rawPr.url,
      state,
      isMerged,
      isDraft,
      label: `${numText}${suffix}`,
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
      const label =
        status === "failure"
          ? failedCount > 0
            ? `${failedCount} 失败`
            : "CI 失败"
          : status === "pending"
            ? pendingCount > 0
              ? `${pendingCount} 检查中`
              : "CI 检查中"
            : "CI 通过";
      checks = {
        status,
        failedCount,
        passedCount,
        pendingCount,
        totalCount: rawChecks.length,
        label,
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
    const label =
      running.length > 1
        ? `${running.length} 服务`
        : running.length === 1 && firstPort
          ? `:${firstPort}`
          : running.length === 1 && firstName
            ? firstName
            : firstPort
              ? `:${firstPort}`
              : `${serviceScripts.length} 服务`;
    services = {
      runningCount: running.length,
      totalCount: serviceScripts.length,
      firstPort,
      firstName,
      label,
    };
  }

  return { waitingOn, heartbeatCount, pr, checks, services };
}
