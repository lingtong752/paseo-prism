import { execFile } from "node:child_process";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  BoardInspectDiffOutput,
  BoardResolveFileOutput,
  SubrepoDiffFile,
  SubrepoDiffFileStatus,
} from "../../shared/matter-contracts.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 6000;
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 40;
const MAX_FILE_PATCH_BYTES = 20 * 1024;
const MAX_TOTAL_PATCH_BYTES = 140 * 1024;
const MAX_UNTRACKED_FILE_BYTES = 128 * 1024;
const MAX_UNTRACKED_PREVIEW_LINES = 200;
const BINARY_CHECK_BYTES = 8192;
const MAX_SCAN_DEPTH = 2;
const MAX_SCANNED_DIRS = 40;
const SUBREPO_SCAN_CACHE_TTL_MS = 5_000;
const SUBREPO_SCAN_CACHE_MAX_ENTRIES = 64;
const MAX_RESOLVE_FILE_PATH_LENGTH = 1024;

const SKIPPED_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
]);

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const DISALLOWED_SCHEME_RE = /^(?:file|https?|vscode|plugin|data|javascript|mailto|ftp|ssh):/i;
const GENERIC_NON_LINE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+-]+:(?!\d)/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const HASH_LINE_RE = /#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;
const COLON_LINE_RE = /:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/;
const HASH_LINE_CAPTURE_RE = /#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i;
const COLON_LINE_CAPTURE_RE = /:(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?$/;

export interface InspectWorkspaceDiffInput {
  readonly workspaceCwd: string | null;
  readonly candidateFiles?: readonly string[];
  readonly repoPath?: string;
  readonly scope?: "all" | "evidence";
}

export interface ResolveWorkspaceFilePathInput {
  readonly workspaceCwd: string | null;
  readonly filePath?: string;
}

interface ParsedStatusEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: SubrepoDiffFileStatus;
}

interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

function isPathInside(rootReal: string, candidatePath: string): boolean {
  const rel = path.relative(rootReal, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function makeUnavailableOutput(
  workspaceCwd: string | null,
  reason: string,
  extra?: Partial<BoardInspectDiffOutput>,
): BoardInspectDiffOutput {
  return {
    mode: "unavailable",
    workspaceCwd,
    repoPath: null,
    branch: null,
    hasCommits: false,
    reason,
    totalAdditions: 0,
    totalDeletions: 0,
    truncated: false,
    files: [],
    resolvedFiles: {},
    ...extra,
  };
}

async function runGitReadOnly(cwd: string, args: readonly string[]): Promise<GitExecResult> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_LITERAL_PATHSPECS: "1",
      },
    });
    return { ok: true, stdout: typeof stdout === "string" ? stdout : "" };
  } catch {
    return { ok: false, stdout: "" };
  }
}

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath);
    return true;
  } catch {
    return false;
  }
}

async function hasGitMarker(dirAbs: string): Promise<boolean> {
  return pathExists(path.join(dirAbs, ".git"));
}

async function isExactGitRepoRoot(dirAbs: string): Promise<boolean> {
  if (!(await hasGitMarker(dirAbs))) return false;
  const check = await runGitReadOnly(dirAbs, ["rev-parse", "--is-inside-work-tree"]);
  return check.ok && check.stdout.trim() === "true";
}

async function hasHeadCommit(repoAbs: string): Promise<boolean> {
  const check = await runGitReadOnly(repoAbs, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return check.ok && check.stdout.trim().length > 0;
}

async function readBranchName(repoAbs: string, hasCommits: boolean): Promise<string | null> {
  const current = await runGitReadOnly(repoAbs, ["branch", "--show-current"]);
  const currentName = current.ok ? current.stdout.trim() : "";
  if (currentName) return currentName;

  const symbolic = await runGitReadOnly(repoAbs, ["symbolic-ref", "--short", "HEAD"]);
  const symbolicName = symbolic.ok ? symbolic.stdout.trim() : "";
  if (symbolicName) return symbolicName;

  if (hasCommits) {
    const shortSha = await runGitReadOnly(repoAbs, ["rev-parse", "--short", "HEAD"]);
    const sha = shortSha.ok ? shortSha.stdout.trim() : "";
    if (sha) return sha;
  }
  return null;
}

function sanitizeCandidateFile(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (URL_SCHEME_RE.test(trimmed) || DISALLOWED_SCHEME_RE.test(trimmed)) return null;
  if (trimmed.startsWith("~") || trimmed.startsWith("/") || trimmed.startsWith("\\")) return null;
  if (WINDOWS_DRIVE_RE.test(trimmed)) return null;

  let normalized = trimmed.replace(/\\/g, "/");
  normalized = normalized.replace(HASH_LINE_RE, "").replace(COLON_LINE_RE, "").trim();
  normalized = normalized.replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/");
  normalized = normalized.replace(/\/+$/, "");
  if (!normalized || normalized === ".") return null;
  if (normalized.startsWith("/") || normalized.startsWith("~")) return null;

  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return segments.join("/");
}

function sanitizeCandidateFiles(candidateFiles?: readonly string[]): string[] {
  if (!Array.isArray(candidateFiles) || candidateFiles.length === 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of candidateFiles) {
    const clean = sanitizeCandidateFile(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  return result;
}

async function resolveSafeSubdir(
  realWorkspaceCwd: string,
  rawRelativeRepoPath: string,
): Promise<{ readonly absReal: string; readonly relPosix: string } | null> {
  if (typeof rawRelativeRepoPath !== "string") return null;
  const trimmed = rawRelativeRepoPath.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (URL_SCHEME_RE.test(trimmed) || DISALLOWED_SCHEME_RE.test(trimmed)) return null;
  if (trimmed.startsWith("~") || path.isAbsolute(trimmed) || WINDOWS_DRIVE_RE.test(trimmed)) {
    return null;
  }

  const lexicalAbs = path.resolve(realWorkspaceCwd, trimmed);
  if (!isPathInside(realWorkspaceCwd, lexicalAbs)) {
    return null;
  }

  try {
    const targetReal = await realpath(lexicalAbs);
    if (!isPathInside(realWorkspaceCwd, targetReal)) {
      return null;
    }
    const targetStat = await lstat(targetReal);
    if (!targetStat.isDirectory()) {
      return null;
    }
    const rel = path.relative(realWorkspaceCwd, targetReal);
    return {
      absReal: targetReal,
      relPosix: rel === "" ? "." : toPosixPath(rel),
    };
  } catch {
    return null;
  }
}

function parsePorcelainStatusZ(rawStdout: string): ParsedStatusEntry[] {
  if (!rawStdout) return [];
  const tokens = rawStdout.split("\0");
  const entries: ParsedStatusEntry[] = [];
  let idx = 0;

  while (idx < tokens.length) {
    const token = tokens[idx];
    idx += 1;
    if (!token || token.length < 4) continue;

    const indexCode = token[0];
    const worktreeCode = token[1];
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);

    let oldPath: string | undefined;
    if (indexCode === "R" || indexCode === "C" || worktreeCode === "R" || worktreeCode === "C") {
      const nextToken = tokens[idx];
      idx += 1;
      if (nextToken) {
        oldPath = nextToken;
      }
    }

    if (xy === "!!") continue;
    if (!filePath || filePath.includes("\0")) continue;

    let status: SubrepoDiffFileStatus;
    if (xy === "??") {
      status = "untracked";
    } else if (indexCode === "R" || worktreeCode === "R") {
      status = "renamed";
    } else if (indexCode === "D" || worktreeCode === "D") {
      status = "deleted";
    } else if (indexCode === "A" || worktreeCode === "A") {
      status = "added";
    } else {
      status = "modified";
    }

    entries.push(oldPath ? { path: filePath, oldPath, status } : { path: filePath, status });
  }

  return entries;
}

async function readRepoStatusEntries(repoAbs: string): Promise<ParsedStatusEntry[]> {
  const res = await runGitReadOnly(repoAbs, ["status", "--porcelain=v1", "-z", "-uall"]);
  if (!res.ok) return [];
  return parsePorcelainStatusZ(res.stdout);
}

interface ScannedSubrepo {
  readonly relPosix: string;
  readonly absReal: string;
}

interface CachedSubrepoScanEntry {
  readonly expiresAt: number;
  readonly repos: readonly ScannedSubrepo[];
}

const shallowSubrepoScanCache = new Map<string, CachedSubrepoScanEntry>();

export function clearWorkspaceFileResolveCache(): void {
  shallowSubrepoScanCache.clear();
}

async function scanShallowSubrepos(
  realWorkspaceCwd: string,
  options?: { readonly pureFsOnly?: boolean },
): Promise<ScannedSubrepo[]> {
  const pureFsOnly = options?.pureFsOnly === true;
  const found: ScannedSubrepo[] = [];
  const seenReal = new Set<string>([realWorkspaceCwd]);
  let scannedDirs = 0;

  async function walk(currentAbs: string, currentRel: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH || scannedDirs >= MAX_SCANNED_DIRS) return;
    let dirents;
    try {
      dirents = await readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }

    const sortedNames = dirents
      .filter((entry) => {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) return false;
        const name = entry.name;
        if (name.startsWith(".") || SKIPPED_SCAN_DIRS.has(name)) return false;
        return true;
      })
      .map((entry) => entry.name)
      .sort((left, right) => {
        if (depth === 1) {
          if (left === "work" && right !== "work") return -1;
          if (right === "work" && left !== "work") return 1;
        }
        return left.localeCompare(right);
      });

    for (const dirName of sortedNames) {
      if (scannedDirs >= MAX_SCANNED_DIRS) break;
      scannedDirs += 1;

      const childRel = currentRel ? `${currentRel}/${dirName}` : dirName;
      const childAbs = path.join(currentAbs, dirName);
      let childReal: string;
      try {
        childReal = await realpath(childAbs);
        if (!isPathInside(realWorkspaceCwd, childReal)) continue;
        const childStat = await lstat(childReal);
        if (!childStat.isDirectory()) continue;
      } catch {
        continue;
      }
      if (seenReal.has(childReal)) continue;
      seenReal.add(childReal);

      const isSubrepo = pureFsOnly
        ? await hasGitMarker(childReal)
        : await isExactGitRepoRoot(childReal);
      if (isSubrepo) {
        found.push({ relPosix: childRel, absReal: childReal });
        continue;
      }

      if (depth < MAX_SCAN_DEPTH) {
        await walk(childReal, childRel, depth + 1);
      }
    }
  }

  await walk(realWorkspaceCwd, "", 1);
  return found;
}

async function getCachedShallowSubrepos(realWorkspaceCwd: string): Promise<readonly ScannedSubrepo[]> {
  const now = Date.now();
  const cached = shallowSubrepoScanCache.get(realWorkspaceCwd);
  if (cached && cached.expiresAt > now) {
    return cached.repos;
  }
  const repos = await scanShallowSubrepos(realWorkspaceCwd, { pureFsOnly: true });
  if (shallowSubrepoScanCache.size >= SUBREPO_SCAN_CACHE_MAX_ENTRIES) {
    for (const [key, entry] of shallowSubrepoScanCache.entries()) {
      if (entry.expiresAt <= now) {
        shallowSubrepoScanCache.delete(key);
      }
    }
    if (shallowSubrepoScanCache.size >= SUBREPO_SCAN_CACHE_MAX_ENTRIES) {
      const oldestKey = shallowSubrepoScanCache.keys().next().value;
      if (oldestKey !== undefined) {
        shallowSubrepoScanCache.delete(oldestKey);
      }
    }
  }
  shallowSubrepoScanCache.set(realWorkspaceCwd, {
    expiresAt: now + SUBREPO_SCAN_CACHE_TTL_MS,
    repos,
  });
  return repos;
}

function makeResolveFileOutput(
  overrides?: Partial<BoardResolveFileOutput>,
): BoardResolveFileOutput {
  return {
    hasNestedSubrepos: false,
    found: false,
    directHit: false,
    workspacePath: null,
    subrepoPrefix: null,
    lineStart: null,
    column: null,
    ...overrides,
  };
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

type ParsedWorkspaceFileQuery =
  | {
      readonly kind: "absolute";
      readonly absCandidate: string;
      readonly lineStart: number | null;
      readonly column: number | null;
    }
  | {
      readonly kind: "relative";
      readonly candidates: readonly string[];
      readonly lineStart: number | null;
      readonly column: number | null;
    };

function normalizeRelativeFileCandidate(raw: string): string | null {
  const cleaned = raw.replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  if (!cleaned || cleaned === "." || cleaned.startsWith("/") || cleaned.startsWith("~")) {
    return null;
  }
  const segments = cleaned.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return segments.join("/");
}

function parseWorkspaceFileQuery(rawPath: string): ParsedWorkspaceFileQuery | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > MAX_RESOLVE_FILE_PATH_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("\\\\") ||
    URL_SCHEME_RE.test(trimmed) ||
    DISALLOWED_SCHEME_RE.test(trimmed) ||
    GENERIC_NON_LINE_SCHEME_RE.test(trimmed) ||
    WINDOWS_DRIVE_RE.test(trimmed)
  ) {
    return null;
  }

  let candidate = trimmed.replace(/\\/g, "/");
  let lineStart: number | null = null;
  let column: number | null = null;

  const hashMatch = HASH_LINE_CAPTURE_RE.exec(candidate);
  if (hashMatch) {
    lineStart = parsePositiveInt(hashMatch[1]);
    column = parsePositiveInt(hashMatch[2]);
    candidate = candidate.slice(0, candidate.length - hashMatch[0].length);
  } else {
    const colonMatch = COLON_LINE_CAPTURE_RE.exec(candidate);
    if (colonMatch) {
      lineStart = parsePositiveInt(colonMatch[1]);
      column = parsePositiveInt(colonMatch[2]);
      candidate = candidate.slice(0, candidate.length - colonMatch[0].length);
    }
  }

  candidate = candidate.trim();
  if (!candidate) return null;
  if (URL_SCHEME_RE.test(candidate) || DISALLOWED_SCHEME_RE.test(candidate)) return null;

  if (candidate.startsWith("/")) {
    const rawSegments = candidate.split("/");
    if (rawSegments.some((segment) => segment === "..")) {
      return null;
    }
    return {
      kind: "absolute",
      absCandidate: candidate,
      lineStart,
      column,
    };
  }

  const cleanPath = normalizeRelativeFileCandidate(candidate);
  if (!cleanPath) return null;

  const candidates: string[] = [cleanPath];
  const diffPrefixMatch = /^(?:a|b)\/(.+)$/.exec(cleanPath);
  if (diffPrefixMatch) {
    const stripped = normalizeRelativeFileCandidate(diffPrefixMatch[1]);
    if (stripped && stripped !== cleanPath) {
      candidates.push(stripped);
    }
  }

  return {
    kind: "relative",
    candidates,
    lineStart,
    column,
  };
}

async function verifyFileInsideWorkspace(
  realWorkspaceCwd: string,
  relPosixPath: string,
): Promise<boolean> {
  const lexicalAbs = path.resolve(realWorkspaceCwd, ...relPosixPath.split("/"));
  if (!isPathInside(realWorkspaceCwd, lexicalAbs)) return false;
  try {
    const targetReal = await realpath(lexicalAbs);
    if (!isPathInside(realWorkspaceCwd, targetReal) || targetReal === realWorkspaceCwd) {
      return false;
    }
    const targetStat = await lstat(targetReal);
    return targetStat.isFile();
  } catch {
    return false;
  }
}

export async function resolveWorkspaceFilePath(
  input: ResolveWorkspaceFilePathInput,
): Promise<BoardResolveFileOutput> {
  const rawCwd = typeof input.workspaceCwd === "string" ? input.workspaceCwd.trim() : "";
  if (!rawCwd || /[\u0000-\u001f\u007f]/.test(rawCwd)) {
    return makeResolveFileOutput();
  }

  let realWorkspaceCwd: string;
  try {
    realWorkspaceCwd = await realpath(rawCwd);
    const rootStat = await lstat(realWorkspaceCwd);
    if (!rootStat.isDirectory()) {
      return makeResolveFileOutput();
    }
  } catch {
    return makeResolveFileOutput();
  }

  const subrepos = await getCachedShallowSubrepos(realWorkspaceCwd);
  const hasNestedSubrepos = subrepos.length > 0;

  if (input.filePath === undefined || input.filePath.trim() === "") {
    return makeResolveFileOutput({ hasNestedSubrepos });
  }

  const parsed = parseWorkspaceFileQuery(input.filePath);
  if (!parsed) {
    return makeResolveFileOutput({ hasNestedSubrepos });
  }

  if (parsed.kind === "absolute") {
    try {
      const targetReal = await realpath(parsed.absCandidate);
      if (!isPathInside(realWorkspaceCwd, targetReal) || targetReal === realWorkspaceCwd) {
        return makeResolveFileOutput({ hasNestedSubrepos });
      }
      const targetStat = await lstat(targetReal);
      if (!targetStat.isFile()) {
        return makeResolveFileOutput({ hasNestedSubrepos });
      }
      const relPosix = toPosixPath(path.relative(realWorkspaceCwd, targetReal));
      if (!relPosix || relPosix === "." || relPosix.startsWith("..")) {
        return makeResolveFileOutput({ hasNestedSubrepos });
      }
      return makeResolveFileOutput({
        hasNestedSubrepos,
        found: true,
        directHit: true,
        workspacePath: relPosix,
        subrepoPrefix: null,
        lineStart: parsed.lineStart,
        column: parsed.column,
      });
    } catch {
      return makeResolveFileOutput({ hasNestedSubrepos });
    }
  }

  for (const candidate of parsed.candidates) {
    if (await verifyFileInsideWorkspace(realWorkspaceCwd, candidate)) {
      return makeResolveFileOutput({
        hasNestedSubrepos,
        found: true,
        directHit: true,
        workspacePath: candidate,
        subrepoPrefix: null,
        lineStart: parsed.lineStart,
        column: parsed.column,
      });
    }
  }

  for (const subrepo of subrepos) {
    for (const candidate of parsed.candidates) {
      const prefixedPath = `${subrepo.relPosix}/${candidate}`;
      if (await verifyFileInsideWorkspace(realWorkspaceCwd, prefixedPath)) {
        return makeResolveFileOutput({
          hasNestedSubrepos,
          found: true,
          directHit: false,
          workspacePath: prefixedPath,
          subrepoPrefix: subrepo.relPosix,
          lineStart: parsed.lineStart,
          column: parsed.column,
        });
      }
    }
  }

  return makeResolveFileOutput({ hasNestedSubrepos });
}

async function detectNestedSubrepoFromCandidates(
  realWorkspaceCwd: string,
  candidates: readonly string[],
): Promise<ScannedSubrepo | null> {
  if (candidates.length === 0) return null;

  const prefixRepoMap = new Map<string, { repo: ScannedSubrepo; hits: number }>();

  for (const candidate of candidates) {
    const parts = candidate.split("/");
    for (let prefixLen = parts.length - 1; prefixLen >= 1; prefixLen -= 1) {
      const prefixRel = parts.slice(0, prefixLen).join("/");
      const existing = prefixRepoMap.get(prefixRel);
      if (existing) {
        existing.hits += 1;
        break;
      }
      const safeDir = await resolveSafeSubdir(realWorkspaceCwd, prefixRel);
      if (!safeDir || safeDir.relPosix === ".") continue;
      if (await isExactGitRepoRoot(safeDir.absReal)) {
        prefixRepoMap.set(safeDir.relPosix, {
          repo: { relPosix: safeDir.relPosix, absReal: safeDir.absReal },
          hits: 1,
        });
        break;
      }
    }
  }

  if (prefixRepoMap.size > 0) {
    const ranked = [...prefixRepoMap.values()].sort(
      (left, right) =>
        right.hits - left.hits || left.repo.relPosix.localeCompare(right.repo.relPosix),
    );
    return ranked[0].repo;
  }

  const missingInRoot: string[] = [];
  for (const candidate of candidates) {
    const absInRoot = path.join(realWorkspaceCwd, ...candidate.split("/"));
    if (!(await pathExists(absInRoot))) {
      missingInRoot.push(candidate);
    }
  }

  if (missingInRoot.length === 0) return null;

  const scanned = await scanShallowSubrepos(realWorkspaceCwd);
  if (scanned.length === 0) return null;

  let bestRepo: ScannedSubrepo | null = null;
  let bestHits = 0;

  for (const repo of scanned) {
    let hits = 0;
    const unmatched: string[] = [];
    for (const candidate of missingInRoot) {
      const targetAbs = path.join(repo.absReal, ...candidate.split("/"));
      if (await pathExists(targetAbs)) {
        hits += 1;
      } else {
        unmatched.push(candidate);
      }
    }

    if (hits === 0 && unmatched.length > 0) {
      const statusEntries = await readRepoStatusEntries(repo.absReal);
      if (statusEntries.length > 0) {
        const statusSet = new Set(statusEntries.map((entry) => entry.path));
        for (const candidate of unmatched) {
          if (statusSet.has(candidate)) {
            hits += 1;
          }
        }
      }
    }

    if (
      hits > bestHits ||
      (hits > 0 && hits === bestHits && bestRepo && repo.relPosix.localeCompare(bestRepo.relPosix) < 0)
    ) {
      bestHits = hits;
      bestRepo = repo;
    }
  }

  return bestHits >= 1 ? bestRepo : null;
}

async function detectDirtyFallbackSubrepo(realWorkspaceCwd: string): Promise<ScannedSubrepo | null> {
  const scanned = await scanShallowSubrepos(realWorkspaceCwd);
  for (const repo of scanned) {
    const entries = await readRepoStatusEntries(repo.absReal);
    if (entries.length > 0) {
      return repo;
    }
  }
  return null;
}

function countPatchStats(patch: string): { additions: number; deletions: number } {
  if (!patch) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  const lines = patch.split("\n");
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function truncateUtf8ToBytes(text: string, maxBytes: number): { value: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { value: "", truncated: text.length > 0 };
  }
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) {
    return { value: text, truncated: false };
  }

  const lines = text.split("\n");
  const kept: string[] = [];
  let usedBytes = 0;

  for (const line of lines) {
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (usedBytes + separatorBytes + lineBytes > maxBytes) {
      if (kept.length === 0) {
        const sliced = Buffer.from(line, "utf8").subarray(0, maxBytes).toString("utf8");
        kept.push(sliced.replace(/\uFFFD$/, ""));
      }
      break;
    }
    usedBytes += separatorBytes + lineBytes;
    kept.push(line);
  }

  return { value: kept.join("\n"), truncated: true };
}

async function buildUntrackedFileDiff(
  repoAbs: string,
  filePath: string,
): Promise<{ patch: string; additions: number; deletions: number; truncated: boolean }> {
  const absTarget = path.join(repoAbs, ...filePath.split("/"));
  try {
    const targetStat = await lstat(absTarget);
    if (!targetStat.isFile()) {
      return { patch: "", additions: 0, deletions: 0, truncated: false };
    }
    const targetReal = await realpath(absTarget);
    if (!isPathInside(repoAbs, targetReal)) {
      return { patch: "", additions: 0, deletions: 0, truncated: false };
    }
    if (targetStat.size > MAX_UNTRACKED_FILE_BYTES) {
      return {
        patch: `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +0,0 @@\n(File exceeds 128KB preview limit)`,
        additions: 0,
        deletions: 0,
        truncated: true,
      };
    }

    const buf = await readFile(targetReal);
    const probeLen = Math.min(buf.length, BINARY_CHECK_BYTES);
    for (let idx = 0; idx < probeLen; idx += 1) {
      if (buf[idx] === 0) {
        return {
          patch: `Binary file ${filePath} not shown`,
          additions: 0,
          deletions: 0,
          truncated: false,
        };
      }
    }

    const text = buf.toString("utf8");
    if (!text) {
      return {
        patch: `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +0,0 @@`,
        additions: 0,
        deletions: 0,
        truncated: false,
      };
    }

    const normalizedText = text.replace(/\r\n/g, "\n");
    const rawLines = normalizedText.endsWith("\n")
      ? normalizedText.slice(0, -1).split("\n")
      : normalizedText.split("\n");
    const lineTruncated = rawLines.length > MAX_UNTRACKED_PREVIEW_LINES;
    const previewLines = lineTruncated
      ? rawLines.slice(0, MAX_UNTRACKED_PREVIEW_LINES)
      : rawLines;
    const body = previewLines.map((line) => `+${line}`).join("\n");
    const patch = `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${previewLines.length} @@\n${body}`;
    return {
      patch,
      additions: rawLines.length,
      deletions: 0,
      truncated: lineTruncated,
    };
  } catch {
    return { patch: "", additions: 0, deletions: 0, truncated: false };
  }
}

async function readTrackedFileDiff(
  repoAbs: string,
  entry: ParsedStatusEntry,
  hasCommits: boolean,
): Promise<string> {
  const pathSpecs = entry.oldPath ? [entry.oldPath, entry.path] : [entry.path];

  if (hasCommits) {
    const headDiff = await runGitReadOnly(repoAbs, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "-M",
      "HEAD",
      "--",
      ...pathSpecs,
    ]);
    if (headDiff.ok && headDiff.stdout.trim()) {
      return headDiff.stdout;
    }
    const cachedDiff = await runGitReadOnly(repoAbs, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "-M",
      "--cached",
      "--",
      ...pathSpecs,
    ]);
    return cachedDiff.ok ? cachedDiff.stdout : "";
  }

  const cachedDiff = await runGitReadOnly(repoAbs, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "-M",
    "--cached",
    "--",
    ...pathSpecs,
  ]);
  const worktreeDiff = await runGitReadOnly(repoAbs, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "-M",
    "--",
    ...pathSpecs,
  ]);

  const chunks: string[] = [];
  if (cachedDiff.ok && cachedDiff.stdout.trim()) {
    chunks.push(cachedDiff.stdout.trimEnd());
  }
  if (worktreeDiff.ok && worktreeDiff.stdout.trim()) {
    chunks.push(worktreeDiff.stdout.trimEnd());
  }
  return chunks.join("\n");
}

function toWorkspacePath(repoPath: string, filePath: string): string {
  return repoPath === "." ? filePath : `${repoPath}/${filePath}`;
}

async function buildResolvedFilesMap(
  realWorkspaceCwd: string,
  repoPath: string,
  candidates: readonly string[],
  statusEntries: readonly ParsedStatusEntry[],
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  if (candidates.length === 0) return resolved;

  const deletedStatusPaths = new Set(
    statusEntries.filter((entry) => entry.status === "deleted").map((entry) => entry.path),
  );
  const prefix = repoPath === "." ? "" : `${repoPath}/`;

  for (const candidate of candidates) {
    if (prefix && candidate.startsWith(prefix)) {
      const subRel = candidate.slice(prefix.length);
      if (subRel) {
        const existsInSubrepo =
          (await verifyFileInsideWorkspace(realWorkspaceCwd, candidate)) ||
          deletedStatusPaths.has(subRel);
        if (existsInSubrepo) {
          resolved[candidate] = candidate;
        }
      }
      continue;
    }

    const workspaceRelPath = toWorkspacePath(repoPath, candidate);
    const existsInSubrepo =
      (await verifyFileInsideWorkspace(realWorkspaceCwd, workspaceRelPath)) ||
      deletedStatusPaths.has(candidate);
    if (existsInSubrepo) {
      resolved[candidate] = workspaceRelPath;
    }
  }

  return resolved;
}

function filterStatusEntriesByEvidence(
  statusEntries: readonly ParsedStatusEntry[],
  repoPath: string,
  candidates: readonly string[],
): ParsedStatusEntry[] {
  if (candidates.length === 0) return [...statusEntries];

  const prefix = repoPath === "." ? "" : `${repoPath}/`;
  const wanted = new Set<string>();
  for (const candidate of candidates) {
    if (prefix && candidate.startsWith(prefix)) {
      wanted.add(candidate.slice(prefix.length));
    } else {
      wanted.add(candidate);
    }
  }

  const matched = statusEntries.filter(
    (entry) => wanted.has(entry.path) || (entry.oldPath ? wanted.has(entry.oldPath) : false),
  );
  return matched.length > 0 ? matched : [...statusEntries];
}

async function collectSubrepoDiffOutput(params: {
  readonly realWorkspaceCwd: string;
  readonly repoAbs: string;
  readonly repoPath: string;
  readonly reason: string;
  readonly candidates: readonly string[];
  readonly scope: "all" | "evidence";
}): Promise<BoardInspectDiffOutput> {
  const { realWorkspaceCwd, repoAbs, repoPath, reason, candidates, scope } = params;
  const hasCommits = await hasHeadCommit(repoAbs);
  const branch = await readBranchName(repoAbs, hasCommits);
  const allStatusEntries = await readRepoStatusEntries(repoAbs);
  const resolvedFiles = await buildResolvedFilesMap(
    realWorkspaceCwd,
    repoPath,
    candidates,
    allStatusEntries,
  );

  const selectedEntries =
    scope === "evidence" && candidates.length > 0
      ? filterStatusEntriesByEvidence(allStatusEntries, repoPath, candidates)
      : allStatusEntries;

  let truncated = selectedEntries.length > MAX_FILES;
  const boundedEntries = truncated ? selectedEntries.slice(0, MAX_FILES) : selectedEntries;

  const files: SubrepoDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalPatchBytes = 0;

  for (const entry of boundedEntries) {
    let rawPatch = "";
    let additions = 0;
    let deletions = 0;
    let fileTruncated = false;

    if (entry.status === "untracked") {
      const untrackedDiff = await buildUntrackedFileDiff(repoAbs, entry.path);
      rawPatch = untrackedDiff.patch;
      additions = untrackedDiff.additions;
      deletions = untrackedDiff.deletions;
      fileTruncated = untrackedDiff.truncated;
    } else {
      rawPatch = await readTrackedFileDiff(repoAbs, entry, hasCommits);
      const stats = countPatchStats(rawPatch);
      additions = stats.additions;
      deletions = stats.deletions;
    }

    const perFileLimited = truncateUtf8ToBytes(rawPatch, MAX_FILE_PATCH_BYTES);
    if (perFileLimited.truncated) {
      fileTruncated = true;
    }

    const remainingBytes = Math.max(0, MAX_TOTAL_PATCH_BYTES - totalPatchBytes);
    const totalLimited = truncateUtf8ToBytes(perFileLimited.value, remainingBytes);
    if (totalLimited.truncated) {
      fileTruncated = true;
    }

    totalPatchBytes += Buffer.byteLength(totalLimited.value, "utf8");
    totalAdditions += additions;
    totalDeletions += deletions;
    if (fileTruncated) {
      truncated = true;
    }

    files.push({
      path: entry.path,
      workspacePath: toWorkspacePath(repoPath, entry.path),
      status: entry.status,
      additions,
      deletions,
      patch: totalLimited.value,
      ...(fileTruncated ? { truncated: true } : {}),
    });
  }

  return {
    mode: "subrepo_fallback",
    workspaceCwd: realWorkspaceCwd,
    repoPath,
    branch,
    hasCommits,
    reason,
    totalAdditions,
    totalDeletions,
    truncated,
    files,
    resolvedFiles,
  };
}

export async function inspectWorkspaceDiff(
  input: InspectWorkspaceDiffInput,
): Promise<BoardInspectDiffOutput> {
  const rawCwd = typeof input.workspaceCwd === "string" ? input.workspaceCwd.trim() : "";
  if (!rawCwd) {
    return makeUnavailableOutput(null, "missing_workspace_cwd");
  }
  if (/[\u0000-\u001f\u007f]/.test(rawCwd)) {
    return makeUnavailableOutput(null, "invalid_workspace_cwd");
  }

  let realWorkspaceCwd: string;
  try {
    realWorkspaceCwd = await realpath(rawCwd);
    const rootStat = await lstat(realWorkspaceCwd);
    if (!rootStat.isDirectory()) {
      return makeUnavailableOutput(null, "workspace_not_found");
    }
  } catch {
    return makeUnavailableOutput(null, "workspace_not_found");
  }

  const scope = input.scope === "evidence" ? "evidence" : "all";
  const candidates = sanitizeCandidateFiles(input.candidateFiles);

  if (input.repoPath !== undefined) {
    const safeTarget = await resolveSafeSubdir(realWorkspaceCwd, input.repoPath);
    if (!safeTarget) {
      return makeUnavailableOutput(realWorkspaceCwd, "invalid_repo_path");
    }
    if (!(await isExactGitRepoRoot(safeTarget.absReal))) {
      return makeUnavailableOutput(realWorkspaceCwd, "not_a_git_repo");
    }
    const hasCommits = await hasHeadCommit(safeTarget.absReal);
    const reason =
      safeTarget.relPosix !== "."
        ? "subrepo_changes"
        : hasCommits
          ? "explicit_repo"
          : "unborn_head";
    return collectSubrepoDiffOutput({
      realWorkspaceCwd,
      repoAbs: safeTarget.absReal,
      repoPath: safeTarget.relPosix,
      reason,
      candidates,
      scope,
    });
  }

  const rootIsGit = await isExactGitRepoRoot(realWorkspaceCwd);
  const rootHasCommits = rootIsGit ? await hasHeadCommit(realWorkspaceCwd) : false;

  const matchedSubrepo = await detectNestedSubrepoFromCandidates(realWorkspaceCwd, candidates);
  if (matchedSubrepo && matchedSubrepo.relPosix !== ".") {
    return collectSubrepoDiffOutput({
      realWorkspaceCwd,
      repoAbs: matchedSubrepo.absReal,
      repoPath: matchedSubrepo.relPosix,
      reason: "subrepo_changes",
      candidates,
      scope,
    });
  }

  if (rootIsGit && rootHasCommits) {
    const branch = await readBranchName(realWorkspaceCwd, true);
    return {
      mode: "host_native",
      workspaceCwd: realWorkspaceCwd,
      repoPath: ".",
      branch,
      hasCommits: true,
      reason: null,
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      files: [],
      resolvedFiles: {},
    };
  }

  if (rootIsGit && !rootHasCommits) {
    const rootStatus = await readRepoStatusEntries(realWorkspaceCwd);
    const hasMeaningfulRootChanges = rootStatus.some((entry) => !entry.path.endsWith("/"));
    if (!hasMeaningfulRootChanges) {
      const dirtySubrepo = await detectDirtyFallbackSubrepo(realWorkspaceCwd);
      if (dirtySubrepo) {
        return collectSubrepoDiffOutput({
          realWorkspaceCwd,
          repoAbs: dirtySubrepo.absReal,
          repoPath: dirtySubrepo.relPosix,
          reason: "subrepo_changes",
          candidates,
          scope,
        });
      }
    }
    return collectSubrepoDiffOutput({
      realWorkspaceCwd,
      repoAbs: realWorkspaceCwd,
      repoPath: ".",
      reason: "unborn_head",
      candidates,
      scope,
    });
  }

  const dirtySubrepo = await detectDirtyFallbackSubrepo(realWorkspaceCwd);
  if (dirtySubrepo) {
    return collectSubrepoDiffOutput({
      realWorkspaceCwd,
      repoAbs: dirtySubrepo.absReal,
      repoPath: dirtySubrepo.relPosix,
      reason: "subrepo_changes",
      candidates,
      scope,
    });
  }

  return makeUnavailableOutput(realWorkspaceCwd, "not_a_git_repo");
}
