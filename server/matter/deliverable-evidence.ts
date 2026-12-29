import type { DeliverableEvidence, VerificationStatus } from "../../shared/matter-domain.ts";
export {
  mergeTimedDeliverableEvidence,
  type TimedDeliverableEvidenceInput,
} from "../../shared/matter-domain.ts";

export interface TimelineEntryLike {
  readonly turnId?: string | null;
  readonly item?: unknown;
  readonly timestamp?: string | number | null;
  readonly createdAt?: string | number | null;
  readonly updatedAt?: string | number | null;
  readonly seqStart?: number;
  readonly seqEnd?: number;
}

export interface ExtractDeliverableEvidenceInput {
  readonly summaryText?: string | null;
  readonly timelineEntries?: readonly TimelineEntryLike[];
  readonly turnId?: string | null;
  readonly multiTurn?: boolean;
  readonly sinceMs?: number;
}

const MAX_CHANGED_FILES = 20;
const MAX_COMMANDS = 6;
const MAX_COMMAND_CHARS = 120;

const EDIT_TOOL_NAME_RE =
  /^(?:edit|write|create_file|update_file|modify_file|str_replace|str_replace_editor|patch|apply_patch|multi_edit|notebook_edit|file_edit|file_write|replace_in_file|write_to_file|insert_text|delete_file)$/i;

const READ_ONLY_TOOL_NAME_RE =
  /^(?:read|read_file|view|view_file|grep|search|glob|find|list|ls|cat|open_file)$/i;

const SHELL_TOOL_NAME_RE =
  /^(?:shell|bash|exec|exec_command|run_command|run_shell|run_shell_command|terminal|cmd|sh|zsh|run_terminal_command)$/i;

const VERIFICATION_COMMAND_RE =
  /\b(?:typecheck|tsc|vitest|jest|pytest|mocha|ava|tap|unittest|eslint|biome|oxlint|prettier|ruff|mypy|flake8|pylint|cargo\s+(?:test|check|clippy|build)|go\s+(?:test|vet|build)|node\s+(?:[^|\n;&]*\s)?--test(?=$|\s)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|tests|typecheck|build|lint|check|verify)(?::[a-zA-Z0-9_-]+)?|make\s+(?:test|check|build|lint)|gradle\s+(?:test|check|build)|mvn\s+(?:test|verify|compile))\b/i;

const KNOWN_FILE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|mdx|css|scss|less|html|htm|svg|py|go|rs|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|sh|zsh|bash|sql|yml|yaml|toml|ini|env|vue|svelte|prisma|graphql|gql|proto)$/i;

const STANDALONE_ROOT_FILES = new Set([
  "package.json",
  "tsconfig.json",
  "readme.md",
  "overview.md",
  "overview.zh-cn.md",
  "readme.zh-cn.md",
  "dockerfile",
  "makefile",
  "cargo.toml",
  "go.mod",
  "pyproject.toml",
]);

type VerificationCategory = "test" | "typecheck" | "build" | "lint" | "other";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeFilePath(raw: string): string | null {
  let cleaned = raw
    .trim()
    .replace(/^[`"'(<\[]+/, "")
    .replace(/[`"'>\],;。，；）)]+$/, "")
    .trim();
  if (!cleaned || cleaned.length > 200) return null;
  if (/^[a-zA-Z]+:\/\//.test(cleaned) || cleaned.startsWith("-")) return null;
  if (/\s/.test(cleaned)) return null;

  cleaned = cleaned.replace(/\\/g, "/");
  cleaned = cleaned.replace(/#L\d+(?:C\d+)?(?:-L?\d+)?$/i, "");
  cleaned = cleaned.replace(/:\d+(?::\d+)?$/, "");
  cleaned = cleaned.replace(/^\.\//, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  if (cleaned.startsWith("node_modules/") || cleaned.includes("/node_modules/")) return null;

  const lower = cleaned.toLowerCase();
  const hasSlash = cleaned.includes("/");
  if (!hasSlash && !STANDALONE_ROOT_FILES.has(lower) && !KNOWN_FILE_EXT_RE.test(cleaned)) {
    return null;
  }
  if (
    hasSlash &&
    !KNOWN_FILE_EXT_RE.test(cleaned) &&
    !STANDALONE_ROOT_FILES.has(lower.split("/").pop() ?? "")
  ) {
    return null;
  }
  return cleaned;
}

function addUniqueCapped(target: string[], seen: Set<string>, value: string | null, limit: number): void {
  if (!value || target.length >= limit || seen.has(value)) return;
  seen.add(value);
  target.push(value);
}

function extractPatchPaths(text: string): string[] {
  const results: string[] = [];
  const patchLineRe =
    /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$|^\*\*\*\s+Move\s+to:\s+(.+)$|^\+\+\+\s+b\/(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = patchLineRe.exec(text)) !== null) {
    const candidate = match[1] ?? match[2] ?? match[3];
    if (candidate) {
      const normalized = normalizeFilePath(candidate);
      if (normalized) results.push(normalized);
    }
  }
  return results;
}

function extractPathsFromText(text: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const normalized = normalizeFilePath(raw);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      results.push(normalized);
    }
  };

  for (const patchPath of extractPatchPaths(text)) {
    push(patchPath);
  }

  const backtickRe = /`([^`\n]{2,180})`/g;
  let match: RegExpExecArray | null;
  while ((match = backtickRe.exec(text)) !== null) {
    const token = match[1].trim();
    if (!/\s/.test(token)) {
      push(token);
    }
  }

  const pathRe =
    /(?:^|[\s`"'(\[：:，,（])((?:\/?(?:[a-zA-Z0-9_.@-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8}))(?:[:#]L?\d+(?::\d+)?)?(?=$|[\s`"'),\]。，；：;）])/gm;
  while ((match = pathRe.exec(text)) !== null) {
    if (match[1]) push(match[1]);
  }

  return results;
}

function normalizeCommand(raw: string): string | null {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length <= MAX_COMMAND_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_COMMAND_CHARS - 1)}…`;
}

function splitVerificationSegments(command: string): string[] {
  const rawSegments = command
    .split(/\s*(?:&&|\|\||;|\n)\s*/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const matched: string[] = [];
  for (const segment of rawSegments) {
    if (VERIFICATION_COMMAND_RE.test(segment)) {
      const normalized = normalizeCommand(segment);
      if (normalized) matched.push(normalized);
    }
  }
  return matched;
}

function classifyCommandCategory(command: string): VerificationCategory {
  const lower = command.toLowerCase();
  if (
    /\b(?:vitest|jest|pytest|mocha|ava|tap|unittest|node\s+(?:[^|\n;&]*\s)?--test(?=$|\s)|cargo\s+test|go\s+test)\b/.test(
      lower,
    )
  ) {
    return "test";
  }
  if (/\b(?:typecheck|tsc|mypy)\b/.test(lower)) return "typecheck";
  if (/\b(?:test|tests)\b/.test(lower)) {
    return "test";
  }
  if (/\b(?:lint|eslint|biome|oxlint|prettier|clippy|ruff|flake8|pylint|vet)\b/.test(lower)) {
    return "lint";
  }
  if (/\b(?:build|compile)\b/.test(lower)) return "build";
  return "other";
}

interface ParsedTestMetrics {
  readonly summary: string;
  readonly failed: boolean;
}

interface NodeMetricsBlockState {
  total: number;
  passed: number | null;
  failed: number | null;
}

interface CompletedNodeMetricsBlock {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function matchLast(text: string, pattern: RegExp): RegExpExecArray | null {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const globalRe = new RegExp(pattern.source, flags);
  let last: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = globalRe.exec(text)) !== null) {
    last = match;
    if (match[0].length === 0) {
      globalRe.lastIndex += 1;
    }
  }
  return last;
}

function finalizeNodeMetricsBlock(
  block: NodeMetricsBlockState | null,
): CompletedNodeMetricsBlock | null {
  if (!block || block.total <= 0 || block.passed === null) return null;
  return {
    total: block.total,
    passed: block.passed,
    failed: block.failed ?? Math.max(0, block.total - block.passed),
  };
}

function parseLastNodeTestMetrics(cleanText: string): ParsedTestMetrics | null {
  const lines = cleanText.split(/\r?\n/);
  let current: NodeMetricsBlockState | null = null;
  let lastComplete: CompletedNodeMetricsBlock | null = null;

  for (const line of lines) {
    const testsMatch = line.match(/^\s*[#ℹ]\s*tests\s+(\d+)\b/i);
    if (testsMatch) {
      lastComplete = finalizeNodeMetricsBlock(current) ?? lastComplete;
      current = { total: Number(testsMatch[1]), passed: null, failed: null };
      continue;
    }
    if (!current) continue;
    const passMatch = line.match(/^\s*[#ℹ]\s*pass\s+(\d+)\b/i);
    if (passMatch) {
      current.passed = Number(passMatch[1]);
      continue;
    }
    const failMatch = line.match(/^\s*[#ℹ]\s*fail\s+(\d+)\b/i);
    if (failMatch) {
      current.failed = Number(failMatch[1]);
      continue;
    }
    if (
      /^\s*[#ℹ]\s*(?:suites|cancelled|skipped|todo|duration_ms)\b/i.test(line) ||
      !line.trim()
    ) {
      continue;
    }
    lastComplete = finalizeNodeMetricsBlock(current) ?? lastComplete;
    current = null;
  }
  lastComplete = finalizeNodeMetricsBlock(current) ?? lastComplete;

  if (!lastComplete) return null;
  return {
    summary:
      lastComplete.failed > 0
        ? `${lastComplete.passed}/${lastComplete.total} passed (${lastComplete.failed} failed)`
        : `${lastComplete.passed}/${lastComplete.total} passed`,
    failed: lastComplete.failed > 0,
  };
}

function parseTestMetricsFromText(text: string): ParsedTestMetrics | null {
  const clean = stripAnsi(text);
  if (!clean.trim()) return null;

  const nodeMetrics = parseLastNodeTestMetrics(clean);
  if (nodeMetrics) return nodeMetrics;

  const vitestMatch = matchLast(
    clean,
    /Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/gi,
  );
  if (vitestMatch) {
    const failed = vitestMatch[1] ? Number(vitestMatch[1]) : 0;
    const passed = Number(vitestMatch[2]);
    const total = Number(vitestMatch[3]);
    return {
      summary: failed > 0 ? `${passed}/${total} passed (${failed} failed)` : `${passed}/${total} passed`,
      failed: failed > 0,
    };
  }

  const jestMatch = matchLast(
    clean,
    /Tests:\s+(?:(\d+)\s+failed,\s*)?(\d+)\s+passed,\s*(\d+)\s+total/gi,
  );
  if (jestMatch) {
    const failed = jestMatch[1] ? Number(jestMatch[1]) : 0;
    const passed = Number(jestMatch[2]);
    const total = Number(jestMatch[3]);
    return {
      summary: failed > 0 ? `${passed}/${total} passed (${failed} failed)` : `${passed}/${total} passed`,
      failed: failed > 0,
    };
  }

  const cargoMatch = matchLast(
    clean,
    /test result:\s*(ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed/gi,
  );
  if (cargoMatch) {
    const passed = Number(cargoMatch[2]);
    const failed = Number(cargoMatch[3]);
    const total = passed + failed;
    const isFailed = cargoMatch[1].toLowerCase() === "failed" || failed > 0;
    return {
      summary:
        total > 0
          ? isFailed
            ? `${passed}/${total} passed (${failed} failed)`
            : `${passed}/${total} passed`
          : isFailed
            ? "tests failed"
            : "tests passed",
      failed: isFailed,
    };
  }

  const ratioMatch = matchLast(clean, /(\d+)\s*\/\s*(\d+)\s*(?:tests?\s*)?(?:passed|passing|通过)/gi);
  if (ratioMatch) {
    const passed = Number(ratioMatch[1]);
    const total = Number(ratioMatch[2]);
    if (total > 0) {
      const failed = Math.max(0, total - passed);
      return {
        summary: failed > 0 ? `${passed}/${total} passed (${failed} failed)` : `${passed}/${total} passed`,
        failed: failed > 0,
      };
    }
  }

  const passedFirst = matchLast(clean, /(\d+)\s+passed\s*[,;·]\s*(\d+)\s+failed/gi);
  if (passedFirst) {
    const passed = Number(passedFirst[1]);
    const failed = Number(passedFirst[2]);
    const total = passed + failed;
    return {
      summary: failed > 0 ? `${passed}/${total} passed (${failed} failed)` : `${passed}/${total} passed`,
      failed: failed > 0,
    };
  }

  const failedFirst = matchLast(clean, /(\d+)\s+failed\s*[,;·]\s*(\d+)\s+passed/gi);
  if (failedFirst) {
    const failed = Number(failedFirst[1]);
    const passed = Number(failedFirst[2]);
    const total = passed + failed;
    return {
      summary: failed > 0 ? `${passed}/${total} passed (${failed} failed)` : `${passed}/${total} passed`,
      failed: failed > 0,
    };
  }

  const failedOnly = matchLast(clean, /\b([1-9]\d*)\s+(?:tests?\s+)?failed\b/gi);
  if (failedOnly) {
    return {
      summary: `${failedOnly[1]} failed`,
      failed: true,
    };
  }

  const passedOnly =
    matchLast(clean, /\b(\d+)\s+(?:tests?\s+)?passed\b/gi) ??
    matchLast(clean, /(\d+)\s*(?:个|条|项)?(?:单测|测试|用例)(?:全部)?通过/g);
  if (passedOnly && Number(passedOnly[1]) > 0) {
    return {
      summary: `${passedOnly[1]} passed`,
      failed: false,
    };
  }

  return null;
}

function outputIndicatesHardFailure(
  output: string,
  options?: { readonly includeTypeScriptErrors?: boolean },
): boolean {
  const clean = stripAnsi(output);
  if (!clean.trim()) return false;
  const includeTypeScriptErrors = options?.includeTypeScriptErrors !== false;
  return (
    (includeTypeScriptErrors && /\berror TS\d+:/i.test(clean)) ||
    /^\s*[#ℹ]\s*fail\s+[1-9]\d*\b/m.test(clean) ||
    /test result:\s*FAILED/i.test(clean)
  );
}

function outputIndicatesFailure(output: string): boolean {
  const clean = stripAnsi(output);
  if (!clean.trim()) return false;
  return (
    outputIndicatesHardFailure(clean) ||
    /\b[1-9]\d*\s+(?:tests?\s+)?failed\b/i.test(clean) ||
    /^FAIL\s+\S+/m.test(clean) ||
    /\bCommand failed\b/i.test(clean)
  );
}

function selectRelevantEntries(
  entries: readonly TimelineEntryLike[] | undefined,
  turnId?: string | null,
  multiTurn = false,
  sinceMs?: number,
): readonly TimelineEntryLike[] {
  if (!entries || entries.length === 0) return [];
  const trimmedTurnId = asNonEmptyString(turnId);
  if (!multiTurn) {
    if (trimmedTurnId) {
      const hasAnyTurnId = entries.some((entry) => Boolean(asNonEmptyString(entry.turnId)));
      if (hasAnyTurnId) {
        return entries.filter((entry) => entry.turnId === trimmedTurnId);
      }
    }
    return entries;
  }

  let lastTargetTurnIdx = -1;
  if (trimmedTurnId) {
    for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
      if (asNonEmptyString(entries[idx]?.turnId) === trimmedTurnId) {
        lastTargetTurnIdx = idx;
        break;
      }
    }
  }

  const boundedEntries =
    lastTargetTurnIdx >= 0
      ? entries.filter((entry, idx) => {
          if (idx <= lastTargetTurnIdx) return true;
          const entryTurnId = asNonEmptyString(entry?.turnId);
          return !entryTurnId || entryTurnId === trimmedTurnId;
        })
      : entries;

  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs) || sinceMs <= 0) {
    return boundedEntries;
  }

  const turnMaxTimestamp = new Map<string, number>();
  for (const entry of boundedEntries) {
    const entryTurnId = asNonEmptyString(entry?.turnId);
    const ts = readEntryTimestampMs(entry);
    if (entryTurnId && ts !== null) {
      const prev = turnMaxTimestamp.get(entryTurnId);
      if (prev === undefined || ts > prev) {
        turnMaxTimestamp.set(entryTurnId, ts);
      }
    }
  }

  return boundedEntries.filter((entry) => {
    const entryTurnId = asNonEmptyString(entry?.turnId);
    if (trimmedTurnId && entryTurnId === trimmedTurnId) {
      return true;
    }
    if (entryTurnId) {
      const maxTurnTs = turnMaxTimestamp.get(entryTurnId);
      if (maxTurnTs !== undefined) {
        return maxTurnTs >= sinceMs;
      }
      return true;
    }
    const entryTs = readEntryTimestampMs(entry);
    if (entryTs !== null) {
      return entryTs >= sinceMs;
    }
    return true;
  });
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function readEntryTimestampMs(entry: TimelineEntryLike | null | undefined): number | null {
  if (!entry) return null;
  const direct =
    parseTimestampMs(entry.timestamp) ??
    parseTimestampMs(entry.updatedAt) ??
    parseTimestampMs(entry.createdAt);
  if (direct !== null) return direct;
  const item = entry.item;
  if (!isRecord(item)) return null;
  return (
    parseTimestampMs(item.timestamp) ??
    parseTimestampMs(item.completedAt) ??
    parseTimestampMs(item.updatedAt) ??
    parseTimestampMs(item.startedAt) ??
    parseTimestampMs(item.createdAt)
  );
}

function readToolInput(item: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(item.input)) return item.input;
  if (isRecord(item.arguments)) return item.arguments;
  if (isRecord(item.detail) && isRecord(item.detail.input)) return item.detail.input;
  return null;
}

function readToolOutputText(item: Record<string, unknown>): string {
  const parts: string[] = [];
  if (isRecord(item.detail)) {
    for (const key of ["output", "result", "log", "text"]) {
      const value = asNonEmptyString(item.detail[key]);
      if (value) parts.push(value);
    }
  }
  for (const key of ["output", "stdout", "stderr", "result"]) {
    const value = asNonEmptyString(item[key]);
    if (value) parts.push(value);
  }
  if (typeof item.error === "string" && item.error.trim()) {
    parts.push(item.error.trim());
  } else if (
    isRecord(item.error) &&
    typeof item.error.message === "string" &&
    item.error.message.trim()
  ) {
    parts.push(item.error.message.trim());
  }
  return parts.join("\n");
}

function extractFilesFromToolInput(
  input: Record<string, unknown> | null,
  rawInput: unknown,
): string[] {
  const files: string[] = [];
  if (typeof rawInput === "string") {
    files.push(...extractPatchPaths(rawInput));
  }
  if (!input) return files;
  for (const key of ["filePath", "file_path", "path", "target_file", "targetPath", "filename", "file"]) {
    const candidate = asNonEmptyString(input[key]);
    if (candidate) {
      const normalized = normalizeFilePath(candidate);
      if (normalized) files.push(normalized);
    }
  }
  for (const key of ["paths", "files"]) {
    const list = input[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const candidate =
        asNonEmptyString(entry) ??
        (isRecord(entry)
          ? asNonEmptyString(entry.filePath) ?? asNonEmptyString(entry.file_path) ?? asNonEmptyString(entry.path)
          : null);
      if (candidate) {
        const normalized = normalizeFilePath(candidate);
        if (normalized) files.push(normalized);
      }
    }
  }
  for (const key of ["patch", "input", "diff", "unifiedDiff"]) {
    const text = asNonEmptyString(input[key]);
    if (text) {
      files.push(...extractPatchPaths(text));
    }
  }
  return files;
}

function defaultSummaryForCategory(category: VerificationCategory, failed: boolean): string {
  const outcome = failed ? "failed" : "passed";
  switch (category) {
    case "typecheck":
      return `typecheck ${outcome}`;
    case "test":
      return `tests ${outcome}`;
    case "build":
      return `build ${outcome}`;
    case "lint":
      return `lint ${outcome}`;
    default:
      return `verification ${outcome}`;
  }
}

export function extractDeliverableEvidence(
  input: ExtractDeliverableEvidenceInput,
): DeliverableEvidence {
  const changedFiles: string[] = [];
  const changedFilesSeen = new Set<string>();
  const commands: string[] = [];
  const commandsSeen = new Set<string>();

  const categoryStatus = new Map<VerificationCategory, "passed" | "failed">();
  let latestTestMetrics: ParsedTestMetrics | null = null;
  let latestTestMetricsCategory: VerificationCategory | null = null;
  let assistantFallbackText = "";

  const entries = selectRelevantEntries(
    input.timelineEntries,
    input.turnId,
    input.multiTurn === true,
    input.sinceMs,
  );

  for (const entry of entries) {
    const item = entry?.item;
    if (!isRecord(item)) continue;

    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      assistantFallbackText = item.text.trim();
      continue;
    }

    if (item.type !== "tool_call") continue;

    const toolName = asNonEmptyString(item.name) ?? asNonEmptyString(item.toolName) ?? "";
    const detail = isRecord(item.detail) ? item.detail : null;
    const toolInput = readToolInput(item);

    if (detail && (detail.type === "edit" || detail.type === "write")) {
      const filePath = asNonEmptyString(detail.filePath);
      if (filePath) {
        addUniqueCapped(changedFiles, changedFilesSeen, normalizeFilePath(filePath), MAX_CHANGED_FILES);
      }
      const unifiedDiff = asNonEmptyString(detail.unifiedDiff);
      if (unifiedDiff) {
        for (const diffPath of extractPatchPaths(unifiedDiff)) {
          addUniqueCapped(changedFiles, changedFilesSeen, diffPath, MAX_CHANGED_FILES);
        }
      }
    } else if (toolName && !READ_ONLY_TOOL_NAME_RE.test(toolName) && EDIT_TOOL_NAME_RE.test(toolName)) {
      const extracted = extractFilesFromToolInput(toolInput, item.input ?? item.arguments);
      for (const filePath of extracted) {
        addUniqueCapped(changedFiles, changedFilesSeen, filePath, MAX_CHANGED_FILES);
      }
    }

    const shellRuns: Array<{
      command: string;
      output: string;
      exitCode: number | null | undefined;
      failedStatus: boolean;
      canceledStatus: boolean;
    }> = [];

    if (detail && detail.type === "shell") {
      const cmd = asNonEmptyString(detail.command);
      if (cmd) {
        shellRuns.push({
          command: cmd,
          output: readToolOutputText(item),
          exitCode: typeof detail.exitCode === "number" ? detail.exitCode : null,
          failedStatus: item.status === "failed" || Boolean(item.error),
          canceledStatus: item.status === "canceled",
        });
      }
    } else if (detail && detail.type === "worktree_setup" && Array.isArray(detail.commands)) {
      for (const step of detail.commands) {
        if (!isRecord(step)) continue;
        const cmd = asNonEmptyString(step.command);
        if (!cmd) continue;
        shellRuns.push({
          command: cmd,
          output: asNonEmptyString(step.log) ?? "",
          exitCode: typeof step.exitCode === "number" ? step.exitCode : null,
          failedStatus: step.status === "failed",
          canceledStatus: false,
        });
      }
    } else if (SHELL_TOOL_NAME_RE.test(toolName)) {
      const cmd = asNonEmptyString(toolInput?.command) ?? asNonEmptyString(toolInput?.cmd);
      if (cmd) {
        const rawExitCode =
          typeof item.exitCode === "number"
            ? item.exitCode
            : typeof item.exit_code === "number"
              ? item.exit_code
              : detail && typeof detail.exitCode === "number"
                ? detail.exitCode
                : null;
        shellRuns.push({
          command: cmd,
          output: readToolOutputText(item),
          exitCode: rawExitCode,
          failedStatus: item.status === "failed" || Boolean(item.error),
          canceledStatus: item.status === "canceled",
        });
      }
    }

    for (const run of shellRuns) {
      if (run.canceledStatus) continue;
      const segments = splitVerificationSegments(run.command);
      if (segments.length === 0) continue;

      for (const segment of segments) {
        addUniqueCapped(commands, commandsSeen, segment, MAX_COMMANDS);
      }

      const segmentCategories = segments.map((segment) => classifyCommandCategory(segment));
      const hasTypecheckCategory = segmentCategories.includes("typecheck");
      const hasTestCategory = segmentCategories.includes("test");
      const metricsCategory: VerificationCategory | null = hasTestCategory
        ? "test"
        : segmentCategories.includes("other")
          ? "other"
          : null;
      const cleanOutput = stripAnsi(run.output);
      const parsedMetrics = metricsCategory ? parseTestMetricsFromText(cleanOutput) : null;
      if (parsedMetrics) {
        latestTestMetrics = parsedMetrics;
        latestTestMetricsCategory = metricsCategory;
      }

      const trustedPassedMetrics =
        !run.failedStatus &&
        typeof run.exitCode === "number" &&
        run.exitCode === 0 &&
        Boolean(parsedMetrics && !parsedMetrics.failed);

      const runFailed =
        run.failedStatus ||
        (typeof run.exitCode === "number" && run.exitCode !== 0) ||
        Boolean(parsedMetrics?.failed) ||
        (trustedPassedMetrics
          ? outputIndicatesHardFailure(cleanOutput, {
              includeTypeScriptErrors: hasTypecheckCategory,
            })
          : outputIndicatesFailure(cleanOutput));

      if (!runFailed) {
        for (const category of segmentCategories) {
          categoryStatus.set(category, "passed");
        }
        if (
          !parsedMetrics &&
          latestTestMetrics?.failed &&
          (hasTestCategory ||
            (latestTestMetricsCategory !== null &&
              segmentCategories.includes(latestTestMetricsCategory)))
        ) {
          latestTestMetrics = null;
          latestTestMetricsCategory = null;
        }
      } else if (hasTypecheckCategory && /\berror TS\d+:/i.test(cleanOutput)) {
        categoryStatus.set("typecheck", "failed");
      } else if (hasTestCategory && parsedMetrics?.failed) {
        categoryStatus.set("test", "failed");
      } else {
        const failedCategory = segmentCategories[segmentCategories.length - 1];
        categoryStatus.set(failedCategory, "failed");
        if (
          (failedCategory === "test" || failedCategory === latestTestMetricsCategory) &&
          latestTestMetrics &&
          !latestTestMetrics.failed
        ) {
          latestTestMetrics = null;
          latestTestMetricsCategory = null;
        }
      }
    }
  }

  const effectiveSummaryText = asNonEmptyString(input.summaryText) ?? assistantFallbackText;
  if (effectiveSummaryText) {
    for (const filePath of extractPathsFromText(effectiveSummaryText)) {
      addUniqueCapped(changedFiles, changedFilesSeen, filePath, MAX_CHANGED_FILES);
    }

    const backtickRe = /`([^`\n]{3,140})`/g;
    let match: RegExpExecArray | null;
    while ((match = backtickRe.exec(effectiveSummaryText)) !== null) {
      const candidate = match[1].trim();
      if (!VERIFICATION_COMMAND_RE.test(candidate)) continue;
      if (!/\s/.test(candidate) && KNOWN_FILE_EXT_RE.test(candidate)) continue;
      for (const segment of splitVerificationSegments(candidate)) {
        addUniqueCapped(commands, commandsSeen, segment, MAX_COMMANDS);
      }
    }

    const hasStructuredVerification =
      categoryStatus.size > 0 || Boolean(latestTestMetrics && !latestTestMetrics.failed);
    const textMetrics = parseTestMetricsFromText(effectiveSummaryText);
    if (textMetrics && !hasStructuredVerification && !latestTestMetrics) {
      latestTestMetrics = textMetrics;
    }

    if (categoryStatus.size === 0) {
      if (textMetrics) {
        categoryStatus.set("test", textMetrics.failed ? "failed" : "passed");
      }
      if (/\btypecheck\s+failed\b|\btsc\b.*(?:failed|失败)|类型检查失败/i.test(effectiveSummaryText)) {
        categoryStatus.set("typecheck", "failed");
      } else if (
        /\btypecheck\s+(?:passed|ok)\b|\btypecheck\b.*(?:通过|全绿|0\s*errors?)|\btsc\s+--noemit\b.*(?:通过|passed)/i.test(
          effectiveSummaryText,
        )
      ) {
        categoryStatus.set("typecheck", "passed");
      }
      if (/\b(?:tests?\s+failed|测试失败|单测失败|验证失败)\b/i.test(effectiveSummaryText)) {
        categoryStatus.set("test", "failed");
      } else if (
        (/\b(?:all\s+tests?\s+passed|tests?\s+passed)\b/i.test(effectiveSummaryText) ||
          /测试全绿|单测全绿|全部通过|测试通过/.test(effectiveSummaryText)) &&
        !categoryStatus.has("test")
      ) {
        categoryStatus.set("test", "passed");
      }
      if (/\bbuild\s+failed\b|构建失败/i.test(effectiveSummaryText)) {
        categoryStatus.set("build", "failed");
      } else if (/\bbuild\s+(?:passed|succeeded)\b|构建通过|构建成功/i.test(effectiveSummaryText)) {
        categoryStatus.set("build", "passed");
      }
      if (/\blint\s+failed\b|lint\s*失败/i.test(effectiveSummaryText)) {
        categoryStatus.set("lint", "failed");
      } else if (/\blint\s+passed\b|lint\s*通过/i.test(effectiveSummaryText)) {
        categoryStatus.set("lint", "passed");
      }
    }
  }

  let verificationStatus: VerificationStatus = "unverified";
  const failedCategories: VerificationCategory[] = [];
  const passedCategories: VerificationCategory[] = [];
  for (const [category, status] of categoryStatus.entries()) {
    if (status === "failed") failedCategories.push(category);
    else passedCategories.push(category);
  }

  if (failedCategories.length > 0 || latestTestMetrics?.failed) {
    verificationStatus = "failed";
  } else if (passedCategories.length > 0 || (latestTestMetrics && !latestTestMetrics.failed)) {
    verificationStatus = "passed";
  }

  let testSummary: string | null = latestTestMetrics?.summary ?? null;
  if (
    verificationStatus === "failed" &&
    latestTestMetrics &&
    !latestTestMetrics.failed &&
    failedCategories.length > 0
  ) {
    testSummary = defaultSummaryForCategory(failedCategories[0], true);
  }
  if (!testSummary) {
    if (failedCategories.length > 0) {
      testSummary = defaultSummaryForCategory(failedCategories[0], true);
    } else if (passedCategories.length > 0) {
      const priority: VerificationCategory[] = ["test", "typecheck", "build", "lint", "other"];
      const primary =
        priority.find((category) => passedCategories.includes(category)) ?? passedCategories[0];
      testSummary = defaultSummaryForCategory(primary, false);
    }
  }

  return {
    changedFiles,
    commands,
    testSummary,
    verificationStatus,
  };
}

export function mergeDeliverableEvidence(
  evidences: readonly DeliverableEvidence[],
): DeliverableEvidence {
  if (evidences.length === 0) {
    return {
      changedFiles: [],
      commands: [],
      testSummary: null,
      verificationStatus: "unverified",
    };
  }

  const changedFiles: string[] = [];
  const changedFilesSeen = new Set<string>();
  const commands: string[] = [];
  const commandsSeen = new Set<string>();

  let hasFailed = false;
  let hasPassed = false;
  const failedSummaries: string[] = [];
  const passedSummaries: string[] = [];
  const otherSummaries: string[] = [];

  const pushUniqueSummary = (target: string[], raw: string | null | undefined) => {
    const summary = asNonEmptyString(raw);
    if (summary && !target.includes(summary)) {
      target.push(summary);
    }
  };

  for (const item of evidences) {
    if (!item) continue;
    for (const file of item.changedFiles ?? []) {
      addUniqueCapped(changedFiles, changedFilesSeen, asNonEmptyString(file), MAX_CHANGED_FILES);
    }
    for (const cmd of item.commands ?? []) {
      addUniqueCapped(commands, commandsSeen, asNonEmptyString(cmd), MAX_COMMANDS);
    }
    if (item.verificationStatus === "failed") {
      hasFailed = true;
      pushUniqueSummary(failedSummaries, item.testSummary);
    } else if (item.verificationStatus === "passed") {
      hasPassed = true;
      pushUniqueSummary(passedSummaries, item.testSummary);
    } else {
      pushUniqueSummary(otherSummaries, item.testSummary);
    }
  }

  const verificationStatus: VerificationStatus = hasFailed
    ? "failed"
    : hasPassed
      ? "passed"
      : "unverified";

  let testSummary: string | null = null;
  if (verificationStatus === "failed") {
    testSummary =
      failedSummaries.length > 0
        ? failedSummaries.slice(0, 2).join(" · ")
        : "verification failed";
  } else if (verificationStatus === "passed") {
    testSummary =
      passedSummaries.length > 0 ? passedSummaries.slice(0, 2).join(" · ") : null;
  } else {
    testSummary = otherSummaries[0] ?? null;
  }

  return {
    changedFiles,
    commands,
    testSummary,
    verificationStatus,
  };
}
