import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import type { BoardInspectDiffOutput, BoardResolveFileOutput } from "../../shared/matter-contracts";

const DEFAULT_OPEN_AGENT_TIMEOUT_MS = 4000;
const DEFAULT_MATTER_PANEL_ID = "matter-board";
const UNAVAILABLE_PLUGIN_PANEL_TITLE = "Plugin unavailable";
const MAX_SMART_DIFF_CANDIDATE_FILES = 50;
const MAX_FILES_CSV_LENGTH = 2000;
const SMART_FILE_RESOLVE_CACHE_TTL_MS = 10_000;
const SMART_FILE_RESOLVE_CACHE_MAX_ENTRIES = 200;

export const SUBREPO_DIFF_PANEL_ID = "subrepo-diff";
export const SUBREPO_DIFF_PUBLIC_PANEL_ID = "paseo-prism/subrepo-diff";

const LEGACY_MATTER_BOARD_PANEL_IDS = new Set([
  "paseo-companion/matter-board",
  "paseo-conversation-companion/matter-board",
]);

const LEGACY_RETIRED_PANEL_IDS = new Set([
  "paseo-companion/companion",
  "paseo-conversation-companion/companion",
]);

const MAIN_PREFERRED_LINK_PANELS = new Set([
  "paseo/file",
  "paseo/diff",
  "paseo/commit-diff",
  "paseo/browser",
  SUBREPO_DIFF_PUBLIC_PANEL_ID,
]);

interface RedirectorEntry {
  refs: number;
  unsubscribe: () => void;
}

const redirectorRegistry = new Map<string, RedirectorEntry>();

interface LegacyHealerEntry {
  refs: number;
  isMatterBoardEnabled: () => boolean;
  matterPanelId: string;
  runHeal: () => void;
  unsubscribe: () => void;
}

const legacyHealerRegistry = new WeakMap<PluginWorkspaceLayout, LegacyHealerEntry>();

export interface HealLegacyCompanionTabsOptions {
  readonly enableMatterBoard?: boolean;
  readonly matterPanelId?: string;
  readonly skipTabIds?: ReadonlySet<string>;
}

export interface HealLegacyCompanionTabsResult {
  readonly migratedBoard: boolean;
  readonly closedTabIds: readonly string[];
}

export interface AttachLegacyCompanionTabHealerOptions {
  readonly isMatterBoardEnabled?: () => boolean;
  readonly matterPanelId?: string;
}

export interface OpenMatterAgentOptions {
  readonly hideExplorer?: boolean;
}

export interface OpenMatterAgentFromClientInput {
  readonly targetAgentId: string;
  readonly targetWorkspaceId: string;
  readonly currentWorkspaceId: string;
  readonly hideExplorer?: boolean;
  readonly onError?: () => void;
  readonly timeoutMs?: number;
}

export interface OpenMatterAgentFromClientResult {
  readonly ok: boolean;
  readonly fallbackUsed: boolean;
}

export interface ParsedEvidenceFileTarget {
  readonly path: string;
  readonly lineStart?: number;
}

export interface OpenWorkspaceNavigation {
  readonly openWorkspace?: (input: {
    readonly workspaceId: string;
    readonly serverId?: string;
  }) => void;
}

export interface OpenWorkspaceFileInMainPaneInput {
  readonly path: string;
  readonly lineStart?: number;
  readonly targetWorkspaceId: string;
  readonly currentWorkspaceId?: string;
  readonly targetAgentId?: string;
  readonly hostId?: string;
  readonly hideExplorer?: boolean;
  readonly navigation?: OpenWorkspaceNavigation;
  readonly onError?: () => void;
}

export interface OpenWorkspaceDiffInMainPaneInput {
  readonly targetWorkspaceId: string;
  readonly currentWorkspaceId?: string;
  readonly targetAgentId?: string;
  readonly hostId?: string;
  readonly hideExplorer?: boolean;
  readonly navigation?: OpenWorkspaceNavigation;
  readonly onError?: () => void;
}

export interface OpenSubrepoDiffInMainPaneInput extends OpenWorkspaceDiffInMainPaneInput {
  readonly repoPath?: string;
  readonly focusPath?: string;
  readonly filesCsv?: string;
}

export type InspectWorkspaceDiffFn = (input: {
  workspaceId: string;
  candidateFiles?: string[];
  repoPath?: string;
  scope?: "all" | "evidence";
}) => Promise<BoardInspectDiffOutput>;

export interface OpenSmartWorkspaceDiffInMainPaneInput extends OpenWorkspaceDiffInMainPaneInput {
  readonly inspectDiff?: InspectWorkspaceDiffFn | null;
  readonly candidateFiles?: readonly string[];
  readonly focusPath?: string;
}

export type ResolveWorkspaceFileFn = (input: {
  workspaceId: string;
  filePath?: string;
}) => Promise<BoardResolveFileOutput>;

export interface OpenSmartWorkspaceFileInMainPaneInput extends OpenWorkspaceFileInMainPaneInput {
  readonly resolveFile?: ResolveWorkspaceFileFn | null;
}

export interface OpenWorkspacePanelResult {
  readonly ok: boolean;
  readonly openedInOtherWorkspace?: boolean;
}

interface CachedSmartFileResolveEntry {
  readonly expiresAt: number;
  readonly found: boolean;
  readonly workspacePath: string | null;
}

let smartFileResolveCache = new WeakMap<
  ResolveWorkspaceFileFn,
  Map<string, CachedSmartFileResolveEntry>
>();

export function clearSmartWorkspaceFileResolveCacheForTests(): void {
  smartFileResolveCache = new WeakMap();
}

function readSmartFileResolveCache(
  resolveFile: ResolveWorkspaceFileFn,
  cacheKey: string,
): CachedSmartFileResolveEntry | null {
  const byKey = smartFileResolveCache.get(resolveFile);
  if (!byKey) return null;
  const entry = byKey.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    byKey.delete(cacheKey);
    return null;
  }
  return entry;
}

function writeSmartFileResolveCache(
  resolveFile: ResolveWorkspaceFileFn,
  cacheKey: string,
  entry: CachedSmartFileResolveEntry,
): void {
  let byKey = smartFileResolveCache.get(resolveFile);
  if (!byKey) {
    byKey = new Map();
    smartFileResolveCache.set(resolveFile, byKey);
  }
  if (byKey.size >= SMART_FILE_RESOLVE_CACHE_MAX_ENTRIES && !byKey.has(cacheKey)) {
    const now = Date.now();
    for (const [key, value] of byKey.entries()) {
      if (value.expiresAt <= now) {
        byKey.delete(key);
      }
    }
    if (byKey.size >= SMART_FILE_RESOLVE_CACHE_MAX_ENTRIES) {
      const oldestKey = byKey.keys().next().value;
      if (oldestKey !== undefined) {
        byKey.delete(oldestKey);
      }
    }
  }
  byKey.set(cacheKey, entry);
}

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const DISALLOWED_SCHEME_PREFIX_RE = /^(?:file|https?|vscode|plugin|data|javascript|mailto|ftp|ssh):/i;
const GENERIC_NON_LINE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+-]+:(?!\d)/;
const HASH_LINE_RE = /#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;
const COLON_LINE_RE = /:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?$/;

function invokeOnErrorSafely(onError?: () => void): void {
  try {
    onError?.();
  } catch {
    // Never let error callbacks break navigation callers.
  }
}

/**
 * Safely normalizes a deliverable evidence file reference into a workspace path
 * plus optional positive `lineStart` parsed from `:line` or `#Lline`.
 *
 * Rejects empty strings, URL schemes, control characters, and `..` traversal segments.
 */
export function parseEvidenceFileTarget(rawPath: string): ParsedEvidenceFileTarget | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (
    URL_SCHEME_RE.test(trimmed) ||
    DISALLOWED_SCHEME_PREFIX_RE.test(trimmed) ||
    GENERIC_NON_LINE_SCHEME_RE.test(trimmed)
  ) {
    return null;
  }

  const isUncPath = trimmed.startsWith("\\\\");
  let candidate = trimmed.replace(/\\/g, "/");
  let lineStart: number | undefined;

  const hashMatch = candidate.match(HASH_LINE_RE);
  if (hashMatch) {
    const parsedLine = Number(hashMatch[1]);
    if (Number.isSafeInteger(parsedLine) && parsedLine >= 1) {
      lineStart = parsedLine;
    }
    candidate = candidate.slice(0, candidate.length - hashMatch[0].length);
  } else {
    const colonMatch = candidate.match(COLON_LINE_RE);
    if (colonMatch) {
      const parsedLine = Number(colonMatch[1]);
      if (Number.isSafeInteger(parsedLine) && parsedLine >= 1) {
        lineStart = parsedLine;
      }
      candidate = candidate.slice(0, candidate.length - colonMatch[0].length);
    }
  }

  candidate = candidate.trim();
  if (isUncPath) {
    const uncBody = candidate.replace(/^\/+/, "").replace(/\/{2,}/g, "/");
    candidate = uncBody ? `//${uncBody}` : "";
  } else {
    candidate = candidate.replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/");
  }
  if (!candidate || candidate === "." || candidate === "/" || candidate === "//") return null;
  if (URL_SCHEME_RE.test(candidate) || DISALLOWED_SCHEME_PREFIX_RE.test(candidate)) return null;

  const rawSegments = (isUncPath ? candidate.slice(2) : candidate).split("/");
  if (rawSegments.some((segment) => segment === "..")) return null;

  if (isUncPath) {
    const cleanedUncSegments = rawSegments.filter((segment) => segment !== "" && segment !== ".");
    if (cleanedUncSegments.length === 0) return null;
    const normalizedUncPath = `//${cleanedUncSegments.join("/")}`;
    return lineStart !== undefined
      ? { path: normalizedUncPath, lineStart }
      : { path: normalizedUncPath };
  }

  const hasLeadingSlash = candidate.startsWith("/");
  const cleanedSegments = rawSegments.filter((segment, idx) => {
    if (segment === ".") return false;
    if (segment === "" && idx > 0) return false;
    return true;
  });
  const normalizedPath = hasLeadingSlash
    ? "/" + cleanedSegments.filter(Boolean).join("/")
    : cleanedSegments.join("/");
  if (!normalizedPath || normalizedPath === "/") return null;

  return lineStart !== undefined ? { path: normalizedPath, lineStart } : { path: normalizedPath };
}

function hideExplorersIfRequested(
  client: Pick<PluginClientContext, "workspaceLayout">,
  targetLayout: PluginWorkspaceLayout,
  targetWorkspaceId: string,
  currentWorkspaceId?: string,
  hideExplorer?: boolean,
): void {
  if (!hideExplorer) return;
  try {
    targetLayout.explorer?.hide?.();
  } catch {
    // Ignore if target Explorer is already closed or unavailable.
  }
  if (currentWorkspaceId && currentWorkspaceId !== targetWorkspaceId) {
    try {
      client.workspaceLayout(currentWorkspaceId)?.explorer?.hide?.();
    } catch {
      // Ignore if originating Explorer is unavailable.
    }
  }
}

function focusCrossWorkspaceComposerBeforeOpen(
  client: Pick<PluginClientContext, "workspaceLayout"> & {
    readonly composers?: PluginClientContext["composers"];
  },
  targetWorkspaceId: string,
  currentWorkspaceId?: string,
  navigation?: OpenWorkspaceNavigation,
  targetAgentId?: string,
): { readonly attempted: boolean; readonly promise: Promise<boolean> | null } {
  if (!currentWorkspaceId || currentWorkspaceId === targetWorkspaceId) {
    return { attempted: false, promise: null };
  }
  if (typeof navigation?.openWorkspace === "function") {
    return { attempted: false, promise: null };
  }
  const cleanAgentId = typeof targetAgentId === "string" ? targetAgentId.trim() : "";
  if (cleanAgentId && typeof client.composers === "function") {
    try {
      const resolved = client.composers({ agentId: cleanAgentId });
      const composer = Array.isArray(resolved)
        ? resolved[0]
        : (resolved as { focus?: () => unknown } | null | undefined);
      if (composer && typeof composer.focus === "function") {
        const focusResult = composer.focus();
        const promise =
          focusResult && typeof (focusResult as PromiseLike<unknown>).then === "function"
            ? Promise.resolve(focusResult).then(() => true, () => false)
            : null;
        return { attempted: true, promise };
      }
    } catch {
      // Fall through to openedInOtherWorkspace hint.
    }
  }
  return { attempted: false, promise: null };
}

function restoreOpenedPanelAfterComposerFocus(
  targetLayout: PluginWorkspaceLayout,
  panelTarget: Parameters<PluginWorkspaceLayout["open"]>[0],
  openedLocation: { readonly tabId?: string } | null | undefined,
  focusPromise: Promise<boolean> | null,
): void {
  if (!focusPromise) return;
  void focusPromise.then((focused) => {
    if (!focused) return;
    try {
      if (openedLocation?.tabId && typeof targetLayout.focus === "function") {
        targetLayout.focus(openedLocation.tabId);
      } else {
        targetLayout.open(panelTarget, { placement: { type: "focused" }, intent: "reveal" });
      }
    } catch {
      // Ignore if target workspace layout is no longer available.
    }
  });
}

function navigateCrossWorkspaceWithNavigation(
  targetWorkspaceId: string,
  currentWorkspaceId?: string,
  hostId?: string,
  navigation?: OpenWorkspaceNavigation,
): boolean {
  if (!currentWorkspaceId || currentWorkspaceId === targetWorkspaceId) return false;
  if (typeof navigation?.openWorkspace === "function") {
    try {
      navigation.openWorkspace({
        workspaceId: targetWorkspaceId,
        ...(hostId ? { serverId: hostId } : {}),
      });
      return false;
    } catch {
      // Fall through to openedInOtherWorkspace hint.
    }
  }
  return true;
}

/**
 * Opens a workspace file in the focused main pane using Paseo's native `paseo/file` panel.
 */
export function openWorkspaceFileInMainPane(
  client:
    | (Pick<PluginClientContext, "workspaceLayout"> & {
        readonly composers?: PluginClientContext["composers"];
      })
    | null
    | undefined,
  input: OpenWorkspaceFileInMainPaneInput,
): OpenWorkspacePanelResult {
  const parsed = parseEvidenceFileTarget(input.path);
  const targetWorkspaceId = typeof input.targetWorkspaceId === "string" ? input.targetWorkspaceId.trim() : "";
  if (!parsed || !targetWorkspaceId || !client || typeof client.workspaceLayout !== "function") {
    invokeOnErrorSafely(input.onError);
    return { ok: false };
  }

  const effectiveLineStart =
    typeof input.lineStart === "number" && Number.isSafeInteger(input.lineStart) && input.lineStart >= 1
      ? input.lineStart
      : parsed.lineStart;
  const params = effectiveLineStart !== undefined
    ? { path: parsed.path, lineStart: effectiveLineStart }
    : { path: parsed.path };

  try {
    const targetLayout = client.workspaceLayout(targetWorkspaceId);
    if (!targetLayout || typeof targetLayout.open !== "function") {
      invokeOnErrorSafely(input.onError);
      return { ok: false };
    }
    const panelTarget = { panelId: "paseo/file", params } as const;
    const composerFocus = focusCrossWorkspaceComposerBeforeOpen(
      client,
      targetWorkspaceId,
      input.currentWorkspaceId,
      input.navigation,
      input.targetAgentId,
    );
    const openedLocation = targetLayout.open(panelTarget, { placement: { type: "focused" } });
    restoreOpenedPanelAfterComposerFocus(
      targetLayout,
      panelTarget,
      openedLocation,
      composerFocus.promise,
    );
    hideExplorersIfRequested(client, targetLayout, targetWorkspaceId, input.currentWorkspaceId, input.hideExplorer);
    const openedInOtherWorkspace = composerFocus.attempted
      ? false
      : navigateCrossWorkspaceWithNavigation(
          targetWorkspaceId,
          input.currentWorkspaceId,
          input.hostId,
          input.navigation,
        );
    return openedInOtherWorkspace ? { ok: true, openedInOtherWorkspace: true } : { ok: true };
  } catch {
    invokeOnErrorSafely(input.onError);
    return { ok: false };
  }
}

/**
 * Smart file opener: resolves nested sub-repository relative file paths via `boardResolveFileRpc`
 * (with a short in-memory TTL cache) before opening Paseo's native `paseo/file` panel, falling back
 * seamlessly to `openWorkspaceFileInMainPane` when resolution is unavailable or fails.
 */
export async function openSmartWorkspaceFileInMainPane(
  client:
    | (Pick<PluginClientContext, "workspaceLayout"> & {
        readonly composers?: PluginClientContext["composers"];
      })
    | null
    | undefined,
  input: OpenSmartWorkspaceFileInMainPaneInput,
): Promise<OpenWorkspacePanelResult> {
  if (typeof input.resolveFile !== "function") {
    return openWorkspaceFileInMainPane(client, input);
  }

  const targetWorkspaceId =
    typeof input.targetWorkspaceId === "string" ? input.targetWorkspaceId.trim() : "";
  const parsed = parseEvidenceFileTarget(input.path);
  if (!targetWorkspaceId || !parsed) {
    return openWorkspaceFileInMainPane(client, input);
  }

  const explicitOrParsedLineStart =
    typeof input.lineStart === "number" && Number.isSafeInteger(input.lineStart) && input.lineStart >= 1
      ? input.lineStart
      : parsed.lineStart;
  const cacheKey = `${targetWorkspaceId}\0${parsed.path}`;
  const cached = readSmartFileResolveCache(input.resolveFile, cacheKey);
  if (cached) {
    if (cached.found && cached.workspacePath) {
      return openWorkspaceFileInMainPane(client, {
        ...input,
        path: cached.workspacePath,
        ...(explicitOrParsedLineStart !== undefined ? { lineStart: explicitOrParsedLineStart } : {}),
      });
    }
    return openWorkspaceFileInMainPane(client, input);
  }

  try {
    const resolved = await input.resolveFile({
      workspaceId: targetWorkspaceId,
      filePath: input.path,
    });
    const resolvedWorkspacePath =
      resolved &&
      resolved.found &&
      typeof resolved.workspacePath === "string" &&
      resolved.workspacePath.trim()
        ? resolved.workspacePath.trim()
        : null;
    if (resolved && typeof resolved.found === "boolean") {
      writeSmartFileResolveCache(input.resolveFile, cacheKey, {
        expiresAt: Date.now() + SMART_FILE_RESOLVE_CACHE_TTL_MS,
        found: Boolean(resolvedWorkspacePath),
        workspacePath: resolvedWorkspacePath,
      });
    }
    if (resolvedWorkspacePath) {
      const resolvedLineStart =
        explicitOrParsedLineStart ??
        (typeof resolved.lineStart === "number" &&
        Number.isSafeInteger(resolved.lineStart) &&
        resolved.lineStart >= 1
          ? resolved.lineStart
          : undefined);
      return openWorkspaceFileInMainPane(client, {
        ...input,
        path: resolvedWorkspacePath,
        ...(resolvedLineStart !== undefined ? { lineStart: resolvedLineStart } : {}),
      });
    }
  } catch {
    // Fall back silently to native file opening when resolution fails or is unavailable.
  }

  return openWorkspaceFileInMainPane(client, input);
}

function openMainPanePanelTarget(
  client:
    | (Pick<PluginClientContext, "workspaceLayout"> & {
        readonly composers?: PluginClientContext["composers"];
      })
    | null
    | undefined,
  input: OpenWorkspaceDiffInMainPaneInput,
  panelTarget: Parameters<PluginWorkspaceLayout["open"]>[0],
): OpenWorkspacePanelResult {
  const targetWorkspaceId = typeof input.targetWorkspaceId === "string" ? input.targetWorkspaceId.trim() : "";
  if (!targetWorkspaceId || !client || typeof client.workspaceLayout !== "function") {
    invokeOnErrorSafely(input.onError);
    return { ok: false };
  }

  try {
    const targetLayout = client.workspaceLayout(targetWorkspaceId);
    if (!targetLayout || typeof targetLayout.open !== "function") {
      invokeOnErrorSafely(input.onError);
      return { ok: false };
    }
    const composerFocus = focusCrossWorkspaceComposerBeforeOpen(
      client,
      targetWorkspaceId,
      input.currentWorkspaceId,
      input.navigation,
      input.targetAgentId,
    );
    const openedLocation = targetLayout.open(panelTarget, { placement: { type: "focused" } });
    restoreOpenedPanelAfterComposerFocus(
      targetLayout,
      panelTarget,
      openedLocation,
      composerFocus.promise,
    );
    hideExplorersIfRequested(client, targetLayout, targetWorkspaceId, input.currentWorkspaceId, input.hideExplorer);
    const openedInOtherWorkspace = composerFocus.attempted
      ? false
      : navigateCrossWorkspaceWithNavigation(
          targetWorkspaceId,
          input.currentWorkspaceId,
          input.hostId,
          input.navigation,
        );
    return openedInOtherWorkspace ? { ok: true, openedInOtherWorkspace: true } : { ok: true };
  } catch {
    invokeOnErrorSafely(input.onError);
    return { ok: false };
  }
}

/**
 * Opens the workspace diff in the focused main pane using Paseo's native `paseo/diff` panel.
 *
 * Note: Paseo's `paseo/diff` panel schema is a strict empty object `{}` — never pass `path`
 * or extra params or the host Zod validator will reject the call.
 */
export function openWorkspaceDiffInMainPane(
  client:
    | (Pick<PluginClientContext, "workspaceLayout"> & {
        readonly composers?: PluginClientContext["composers"];
      })
    | null
    | undefined,
  input: OpenWorkspaceDiffInMainPaneInput,
): OpenWorkspacePanelResult {
  return openMainPanePanelTarget(client, input, { panelId: "paseo/diff" } as const);
}

/**
 * Opens Prism's read-only sub-repository / unborn-HEAD diff panel in the focused main pane.
 */
export function openSubrepoDiffInMainPane(
  client:
    | (Pick<PluginClientContext, "workspaceLayout"> & {
        readonly composers?: PluginClientContext["composers"];
      })
    | null
    | undefined,
  input: OpenSubrepoDiffInMainPaneInput,
): OpenWorkspacePanelResult {
  const repoPath = typeof input.repoPath === "string" && input.repoPath.trim() ? input.repoPath.trim() : undefined;
  const focusPath = typeof input.focusPath === "string" && input.focusPath.trim() ? input.focusPath.trim() : undefined;
  const filesCsv = typeof input.filesCsv === "string" && input.filesCsv.trim() ? input.filesCsv.trim() : undefined;
  const params: Record<string, string> = {};
  if (repoPath) params.repoPath = repoPath;
  if (focusPath) params.focusPath = focusPath;
  if (filesCsv) params.filesCsv = filesCsv;
  return openMainPanePanelTarget(client, input, {
    panelId: SUBREPO_DIFF_PUBLIC_PANEL_ID,
    params,
  });
}

export function normalizeSmartDiffCandidateFiles(
  candidateFiles?: readonly string[],
): string[] {
  if (!Array.isArray(candidateFiles) || candidateFiles.length === 0) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidateFiles) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
    if (unique.length >= MAX_SMART_DIFF_CANDIDATE_FILES) break;
  }
  return unique;
}

export function buildSubrepoDiffFilesCsv(
  candidateFiles?: readonly string[],
  resolvedFiles?: Readonly<Record<string, string>> | null,
): string | undefined {
  const normalized = normalizeSmartDiffCandidateFiles(candidateFiles);
  if (normalized.length === 0) return undefined;
  const parts: string[] = [];
  const seen = new Set<string>();
  let totalLen = 0;
  for (const filePath of normalized) {
    const mapped = resolvedFiles?.[filePath]?.trim() || filePath;
    if (!mapped || seen.has(mapped)) continue;
    const extraLen = (parts.length > 0 ? 1 : 0) + mapped.length;
    if (totalLen + extraLen > MAX_FILES_CSV_LENGTH) break;
    seen.add(mapped);
    parts.push(mapped);
    totalLen += extraLen;
  }
  return parts.length > 0 ? parts.join(",") : undefined;
}

/**
 * Smart diff router: inspects whether the workspace requires the read-only sub-repo / unborn-HEAD
 * fallback panel and otherwise opens Paseo's native `paseo/diff` panel.
 */
export async function openSmartWorkspaceDiffInMainPane(
  client:
    | (Pick<PluginClientContext, "workspaceLayout"> & {
        readonly composers?: PluginClientContext["composers"];
      })
    | null
    | undefined,
  input: OpenSmartWorkspaceDiffInMainPaneInput,
): Promise<OpenWorkspacePanelResult> {
  if (typeof input.inspectDiff !== "function") {
    return openWorkspaceDiffInMainPane(client, input);
  }

  const targetWorkspaceId = typeof input.targetWorkspaceId === "string" ? input.targetWorkspaceId.trim() : "";
  if (!targetWorkspaceId) {
    return openWorkspaceDiffInMainPane(client, input);
  }

  const cleanCandidates = normalizeSmartDiffCandidateFiles(input.candidateFiles);
  try {
    const inspected = await input.inspectDiff({
      workspaceId: targetWorkspaceId,
      ...(cleanCandidates.length > 0 ? { candidateFiles: cleanCandidates } : {}),
    });
    if (inspected && inspected.mode === "subrepo_fallback") {
      const filesCsv = buildSubrepoDiffFilesCsv(cleanCandidates, inspected.resolvedFiles);
      return openSubrepoDiffInMainPane(client, {
        ...input,
        ...(inspected.repoPath ? { repoPath: inspected.repoPath } : {}),
        ...(input.focusPath ? { focusPath: input.focusPath } : {}),
        ...(filesCsv ? { filesCsv } : {}),
      });
    }
  } catch {
    // Fall back to Paseo's native diff panel when inspection fails or is unavailable.
  }

  return openWorkspaceDiffInMainPane(client, input);
}

/**
 * Opens a matter / subagent conversation in the workspace's focused main pane
 * (Plan A: Main Pane Tab) so the right-side Matter Board stays visible.
 *
 * If the target agent tab was previously opened inside the right Explorer
 * (e.g. from an older plugin version), it is moved into the main pane and
 * focused instead of covering the board.
 */
export function openMatterAgentInMainPane(
  layout: PluginWorkspaceLayout,
  agentId: string,
  options?: OpenMatterAgentOptions,
): void {
  const hideExplorerIfRequested = () => {
    if (!options?.hideExplorer) return;
    try {
      layout.explorer?.hide?.();
    } catch {
      // Ignore if Explorer is already closed or unavailable.
    }
  };
  const state = layout.get();
  const explorerPaneIds = new Set(
    state.panes.filter((pane) => pane.kind === "explorer").map((pane) => pane.id),
  );
  const mainPaneIds = new Set(
    state.panes.filter((pane) => pane.kind === "main").map((pane) => pane.id),
  );
  const existingInExplorer = state.tabs.find(
    (tab) =>
      tab.panelId === "paseo/agent" &&
      tab.params.agentId === agentId &&
      tab.paneId !== null &&
      (explorerPaneIds.has(tab.paneId) || (mainPaneIds.size > 0 && !mainPaneIds.has(tab.paneId))),
  );

  if (existingInExplorer) {
    try {
      layout.move(existingInExplorer.id, { type: "focused" });
      layout.focus(existingInExplorer.id);
      hideExplorerIfRequested();
      return;
    } catch {
      // Fall through to standard open if the pane topology changed mid-call.
    }
  }

  layout.open(
    { panelId: "paseo/agent", params: { agentId } },
    { placement: { type: "focused" }, intent: "reveal" },
  );
  hideExplorerIfRequested();
}

/**
 * Safely opens a matter / subagent conversation via `client`, supporting both same-workspace
 * and cross-workspace navigation without throwing when the target workspace is unhydrated
 * or archived.
 */
export function openMatterAgentFromClient(
  client: Pick<PluginClientContext, "workspaceLayout"> & {
    readonly composers?: PluginClientContext["composers"];
  },
  input: OpenMatterAgentFromClientInput,
): OpenMatterAgentFromClientResult {
  const { targetAgentId, targetWorkspaceId, currentWorkspaceId, hideExplorer, onError, timeoutMs } = input;
  const openOptions = hideExplorer === undefined ? undefined : { hideExplorer };
  const isCrossWorkspace = targetWorkspaceId !== currentWorkspaceId;
  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_OPEN_AGENT_TIMEOUT_MS;
  let errorNotified = false;
  const notifyError = () => {
    if (errorNotified) return;
    errorNotified = true;
    try {
      onError?.();
    } catch {
      // Never let error callbacks break navigation callers.
    }
  };

  let layoutOpened = false;
  if (targetWorkspaceId) {
    try {
      const targetLayout = client.workspaceLayout(targetWorkspaceId);
      if (openOptions) {
        openMatterAgentInMainPane(targetLayout, targetAgentId, openOptions);
      } else {
        openMatterAgentInMainPane(targetLayout, targetAgentId);
      }
      layoutOpened = true;
    } catch {
      // Swallow unhydrated or archived workspace layout errors.
    }
  }

  if (!isCrossWorkspace) {
    if (!layoutOpened) {
      notifyError();
    }
    return { ok: layoutOpened, fallbackUsed: false };
  }

  if (hideExplorer && currentWorkspaceId) {
    try {
      client.workspaceLayout(currentWorkspaceId)?.explorer?.hide?.();
    } catch {
      // Ignore if the originating workspace layout is unavailable.
    }
  }

  let fallbackUsed = false;
  try {
    const composer = client.composers?.({ agentId: targetAgentId })?.[0];
    if (composer && typeof composer.focus === "function") {
      const result = composer.focus();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const clearTimer = () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
        };
        if (onError) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            clearTimer();
            notifyError();
          }, effectiveTimeoutMs);
          (timer as { unref?: () => void }).unref?.();
        }
        void Promise.resolve(result).then(
          () => {
            settled = true;
            clearTimer();
          },
          () => {
            if (settled) return;
            settled = true;
            clearTimer();
            notifyError();
          },
        );
      }
      fallbackUsed = true;
    }
  } catch {
    // Swallow missing/archived composer errors so cross-workspace clicks never crash.
  }

  if (!layoutOpened && !fallbackUsed) {
    notifyError();
  }
  return { ok: layoutOpened || fallbackUsed, fallbackUsed };
}

/**
 * Watches a workspace's layout and automatically moves newly opened code/diff/browser
 * tabs out of the right Explorer sidebar into the focused main pane.
 *
 * Why: Paseo's `open-beside.ts` routes links clicked inside a tab to that tab's own
 * `parentPane` when `openInSidePane` is off. Because side chats live in the Explorer
 * sidebar, clicking a file link inside a side chat opens `paseo/file` inside Explorer
 * and covers the side chat. Only newly created tabs are relocated so manual drag-to-Explorer
 * is never fought.
 */
export function installExplorerLinkRedirector(layout: PluginWorkspaceLayout): () => void {
  const knownTabIds = new Set<string>(layout.get().tabs.map((tab) => tab.id));
  let relocating = false;

  return layout.subscribe(() => {
    if (relocating) return;
    const state = layout.get();
    const explorerPaneIds = new Set(
      state.panes.filter((pane) => pane.kind === "explorer").map((pane) => pane.id),
    );
    const toMove = state.tabs.filter(
      (tab) =>
        !knownTabIds.has(tab.id) &&
        tab.paneId !== null &&
        explorerPaneIds.has(tab.paneId) &&
        MAIN_PREFERRED_LINK_PANELS.has(tab.panelId),
    );

    // Sync known ids before calling move/focus to prevent re-entrancy loops and keep
    // already-known tabs eligible for manual dragging into Explorer later.
    knownTabIds.clear();
    for (const tab of state.tabs) {
      knownTabIds.add(tab.id);
    }

    if (toMove.length === 0) return;

    relocating = true;
    try {
      for (const tab of toMove) {
        try {
          layout.move(tab.id, { type: "focused" });
          layout.focus(tab.id);
        } catch {
          // Ignore if the tab was closed or cannot live in the focused pane.
        }
      }
    } finally {
      relocating = false;
    }
  });
}

/**
 * Ref-counted per-workspace wrapper so multiple mounted pills/panels share a single
 * layout subscription.
 */
export function attachExplorerLinkRedirector(layout: PluginWorkspaceLayout): () => void {
  const key = layout.workspaceId;
  const existing = redirectorRegistry.get(key);
  if (existing) {
    existing.refs += 1;
  } else {
    redirectorRegistry.set(key, {
      refs: 1,
      unsubscribe: installExplorerLinkRedirector(layout),
    });
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = redirectorRegistry.get(key);
    if (!current) return;
    current.refs -= 1;
    if (current.refs <= 0) {
      redirectorRegistry.delete(key);
      current.unsubscribe();
    }
  };
}

/**
 * Detects stale, unavailable Explorer tabs persisted from retired plugin IDs
 * (`paseo-companion` / `paseo-conversation-companion`) after migrating to `paseo-prism`.
 *
 * If a stale legacy Task Board tab is currently active and Task Board is enabled,
 * opens/focuses Prism's live `matter-board` panel first so the Explorer drawer
 * stays open on the live board, then closes the dead placeholder tab(s).
 * Inactive or retired tabs are closed quietly without stealing focus or opening Explorer.
 */
export function healLegacyCompanionTabs(
  layout: PluginWorkspaceLayout,
  options?: HealLegacyCompanionTabsOptions,
): HealLegacyCompanionTabsResult {
  if (!layout || typeof layout.get !== "function" || typeof layout.close !== "function") {
    return { migratedBoard: false, closedTabIds: [] };
  }

  let state;
  try {
    state = layout.get();
  } catch {
    return { migratedBoard: false, closedTabIds: [] };
  }
  if (!state || !Array.isArray(state.tabs) || state.tabs.length === 0) {
    return { migratedBoard: false, closedTabIds: [] };
  }

  const skipTabIds = options?.skipTabIds;
  const staleBoardTabs = state.tabs.filter(
    (tab) =>
      LEGACY_MATTER_BOARD_PANEL_IDS.has(tab.panelId) &&
      tab.title === UNAVAILABLE_PLUGIN_PANEL_TITLE &&
      !skipTabIds?.has(tab.id),
  );
  const staleRetiredTabs = state.tabs.filter(
    (tab) =>
      LEGACY_RETIRED_PANEL_IDS.has(tab.panelId) &&
      tab.title === UNAVAILABLE_PLUGIN_PANEL_TITLE &&
      !skipTabIds?.has(tab.id),
  );

  if (staleBoardTabs.length === 0 && staleRetiredTabs.length === 0) {
    return { migratedBoard: false, closedTabIds: [] };
  }

  const staleBoardIds = new Set(staleBoardTabs.map((tab) => tab.id));
  const explorerPanes = Array.isArray(state.panes)
    ? state.panes.filter((pane) => pane.kind === "explorer")
    : [];
  const hasActiveStaleBoard =
    (Boolean(state.explorer?.visible) &&
      explorerPanes.some(
        (pane) => pane.activeTabId !== null && staleBoardIds.has(pane.activeTabId),
      )) ||
    (state.focusedTabId !== null && staleBoardIds.has(state.focusedTabId));

  const matterPanelId = options?.matterPanelId || DEFAULT_MATTER_PANEL_ID;
  let migratedBoard = false;

  if (hasActiveStaleBoard && options?.enableMatterBoard !== false) {
    const existingPrismBoard = state.tabs.find(
      (tab) =>
        (tab.panelId === `paseo-prism/${matterPanelId}` || tab.panelId === matterPanelId) &&
        tab.title !== UNAVAILABLE_PLUGIN_PANEL_TITLE,
    );
    try {
      if (existingPrismBoard && typeof layout.focus === "function") {
        layout.focus(existingPrismBoard.id);
        migratedBoard = true;
      } else if (typeof layout.open === "function") {
        layout.open(
          { panelId: matterPanelId },
          { placement: { type: "explorer" }, intent: "reveal" },
        );
        migratedBoard = true;
      }
    } catch {
      // Ignore if the workspace layout is not ready to open/focus panels yet.
    }
  }

  const closedTabIds: string[] = [];
  for (const staleTab of [...staleBoardTabs, ...staleRetiredTabs]) {
    try {
      layout.close(staleTab.id);
      closedTabIds.push(staleTab.id);
    } catch {
      // Ignore if the tab was already closed or the workspace is unavailable.
    }
  }

  return { migratedBoard, closedTabIds };
}

export function installLegacyCompanionTabHealer(
  layout: PluginWorkspaceLayout,
  options?: AttachLegacyCompanionTabHealerOptions,
): () => void {
  if (!layout || typeof layout.get !== "function" || typeof layout.subscribe !== "function") {
    return () => {};
  }

  const attemptedCloseIds = new Set<string>();
  let healing = false;
  const matterPanelId = options?.matterPanelId || DEFAULT_MATTER_PANEL_ID;
  const isMatterBoardEnabled = options?.isMatterBoardEnabled ?? (() => true);

  const runHeal = () => {
    if (healing) return;
    let currentTabs;
    try {
      currentTabs = layout.get()?.tabs ?? [];
    } catch {
      return;
    }
    const liveTabIds = new Set(currentTabs.map((tab) => tab.id));
    for (const attemptedId of attemptedCloseIds) {
      if (!liveTabIds.has(attemptedId)) {
        attemptedCloseIds.delete(attemptedId);
      }
    }
    healing = true;
    try {
      const result = healLegacyCompanionTabs(layout, {
        enableMatterBoard: isMatterBoardEnabled(),
        matterPanelId,
        skipTabIds: attemptedCloseIds,
      });
      for (const closedId of result.closedTabIds) {
        attemptedCloseIds.add(closedId);
      }
    } finally {
      healing = false;
    }
  };

  runHeal();
  return layout.subscribe(runHeal);
}

export function attachLegacyCompanionTabHealer(
  layout: PluginWorkspaceLayout,
  options?: AttachLegacyCompanionTabHealerOptions,
): () => void {
  if (!layout || typeof layout.get !== "function" || typeof layout.subscribe !== "function") {
    return () => {};
  }

  const matterPanelId = options?.matterPanelId || DEFAULT_MATTER_PANEL_ID;
  const isMatterBoardEnabled = options?.isMatterBoardEnabled ?? (() => true);
  const existing = legacyHealerRegistry.get(layout);
  if (existing) {
    existing.refs += 1;
    existing.isMatterBoardEnabled = isMatterBoardEnabled;
    existing.matterPanelId = matterPanelId;
    existing.runHeal();
  } else {
    const entry: LegacyHealerEntry = {
      refs: 1,
      isMatterBoardEnabled,
      matterPanelId,
      runHeal: () => {},
      unsubscribe: () => {},
    };
    const attemptedCloseIds = new Set<string>();
    let healing = false;
    entry.runHeal = () => {
      if (healing) return;
      let currentTabs;
      try {
        currentTabs = layout.get()?.tabs ?? [];
      } catch {
        return;
      }
      const liveTabIds = new Set(currentTabs.map((tab) => tab.id));
      for (const attemptedId of attemptedCloseIds) {
        if (!liveTabIds.has(attemptedId)) {
          attemptedCloseIds.delete(attemptedId);
        }
      }
      healing = true;
      try {
        const result = healLegacyCompanionTabs(layout, {
          enableMatterBoard: entry.isMatterBoardEnabled(),
          matterPanelId: entry.matterPanelId,
          skipTabIds: attemptedCloseIds,
        });
        for (const closedId of result.closedTabIds) {
          attemptedCloseIds.add(closedId);
        }
      } finally {
        healing = false;
      }
    };
    legacyHealerRegistry.set(layout, entry);
    entry.runHeal();
    entry.unsubscribe = layout.subscribe(entry.runHeal);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = legacyHealerRegistry.get(layout);
    if (!current) return;
    current.refs -= 1;
    if (current.refs <= 0) {
      legacyHealerRegistry.delete(layout);
      current.unsubscribe();
    }
  };
}
