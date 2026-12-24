import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, realpath, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { SkillTargetState, SkillTargetStatus } from "../../shared/matter-contracts";
import { MatterActionError } from "./action-error.ts";

const execFileAsync = promisify(execFile);

export const SKILL_NAME = "matter-board";
export const SKILL_OWNERSHIP_MARKER = ".installed-by-matter-board.json";
export const PLUGIN_ID = "paseo-prism";

export interface SkillTargetDescriptor {
  id: string;
  label: string;
  path: string;
}

export interface SkillInstallerOptions {
  /** Override user home directory (used for testing). */
  homeDir?: string;
  /** Override bundled skill source directory (used for testing). */
  sourceDir?: string;
  /** Override plugin root directory (used to locate package.json fallback version). */
  pluginRootDir?: string;
  /** Override install targets completely. */
  targets?: readonly SkillTargetDescriptor[];
  /** Override current timestamp ISO string (used for deterministic tests). */
  now?: () => string;
  /** Override Paseo CLI plugin root lookup (used for deterministic bundled-path tests). */
  findPluginDirectory?: () => Promise<string | null>;
}

export interface SkillOwnershipMarkerPayload {
  pluginId: string;
  version: string;
  digest: string;
  installedAt: string;
}

export interface SkillStatusResult {
  skillName: string;
  sourceVersion: string;
  targets: SkillTargetStatus[];
}

export interface SkillInstallResult {
  skillName: string;
  sourceVersion: string;
  installedCount: number;
  updatedCount: number;
  skippedForeignCount: number;
  targets: SkillTargetStatus[];
}

export interface SkillReadResult {
  skillName: string;
  sourceVersion: string;
  markdown: string;
}

const IGNORED_ENTRIES = new Set<string>([".DS_Store", SKILL_OWNERSHIP_MARKER]);

function resolveCurrentDir(): string {
  // Compatible with ESM (import.meta.url), CJS (__dirname), and bundled Bun/Node execution.
  try {
    if (typeof import.meta !== "undefined" && typeof import.meta.url === "string") {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // Fall through to __dirname / cwd fallback
  }
  if (typeof __dirname === "string" && __dirname.length > 0) {
    return __dirname;
  }
  return process.cwd();
}

export function resolveDefaultPluginRootDir(): string {
  const currentDir = resolveCurrentDir();
  // When running from server/matter/skill-installer.ts, plugin root is two levels up.
  return path.resolve(currentDir, "../..");
}

export function resolveDefaultSkillSourceDir(pluginRootDir?: string): string {
  const base = pluginRootDir ?? resolveDefaultPluginRootDir();
  return path.join(base, "skills", SKILL_NAME);
}

export function getDefaultSkillTargets(homeDir: string = homedir()): SkillTargetDescriptor[] {
  return [
    {
      id: "agents",
      label: "Universal Agents (~/.agents/skills)",
      path: path.join(homeDir, ".agents", "skills", SKILL_NAME),
    },
    {
      id: "claude",
      label: "Claude Code (~/.claude/skills)",
      path: path.join(homeDir, ".claude", "skills", SKILL_NAME),
    },
    {
      id: "gemini",
      label: "Gemini CLI (~/.gemini/config/skills)",
      path: path.join(homeDir, ".gemini", "config", "skills", SKILL_NAME),
    },
  ];
}

function resolveTargets(options?: SkillInstallerOptions): SkillTargetDescriptor[] {
  if (options?.targets) {
    return [...options.targets];
  }
  return getDefaultSkillTargets(options?.homeDir ?? homedir());
}

async function pathExistsAsDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

let cachedPaseoPluginDir: string | null = null;
let installMutex: Promise<void> = Promise.resolve();

function withInstallLock<T>(task: () => Promise<T>): Promise<T> {
  const previous = installMutex;
  let release!: () => void;
  installMutex = new Promise<void>((resolve) => {
    release = resolve;
  });
  return previous
    .catch(() => {})
    .then(task)
    .finally(() => {
      release();
    });
}

export function resetCachedPaseoPluginDir(): void {
  cachedPaseoPluginDir = null;
}

export function resetCachedPluginDirectoryForTests(): void {
  resetCachedPaseoPluginDir();
}

export function getPaseoCliCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const installed =
    platform === "win32"
      ? env.LOCALAPPDATA &&
        path.win32.join(env.LOCALAPPDATA, "Programs", "Paseo", "resources", "bin", "paseo.cmd")
      : "/Applications/Paseo.app/Contents/Resources/bin/paseo";
  return [env.PASEO_BIN, env.PASEO_CLI, "paseo", installed].filter(
    (cli): cli is string => typeof cli === "string" && cli.trim().length > 0,
  );
}

/**
 * When Paseo runs a compiled server plugin bundle, `import.meta.url` / `__dirname`
 * point to the managed bundle path rather than the plugin's source directory.
 * Ask the Paseo CLI where this plugin is installed, matching official Paseo plugins.
 */
export async function findPluginDirectoryViaPaseoCli(): Promise<string | null> {
  if (cachedPaseoPluginDir && (await pathExistsAsDirectory(cachedPaseoPluginDir))) {
    return cachedPaseoPluginDir;
  }

  for (const cli of getPaseoCliCandidates()) {
    try {
      const { stdout } = await execFileAsync(cli, ["plugin", "ls", PLUGIN_ID, "--json"], {
        timeout: 10_000,
        encoding: "utf8",
        windowsHide: true,
        shell: false,
      });
      const parsed: unknown = JSON.parse(stdout);
      if (!Array.isArray(parsed)) continue;
      const entry = parsed.find(
        (item): item is { id?: unknown; path?: unknown } =>
          Boolean(item) &&
          typeof item === "object" &&
          (item as { id?: unknown }).id === PLUGIN_ID,
      );
      if (typeof entry?.path === "string" && entry.path.trim().length > 0) {
        const resolved = entry.path.trim();
        if (await pathExistsAsDirectory(resolved)) {
          cachedPaseoPluginDir = resolved;
          return resolved;
        }
      }
    } catch {
      // Try next CLI candidate
    }
  }

  return null;
}

async function resolveEffectiveSourceDir(options?: SkillInstallerOptions): Promise<{
  sourceDir: string;
  pluginRootDir: string;
}> {
  if (options?.sourceDir) {
    return {
      sourceDir: options.sourceDir,
      pluginRootDir: options.pluginRootDir ?? path.resolve(options.sourceDir, "..", ".."),
    };
  }

  const primaryRoot = options?.pluginRootDir ?? resolveDefaultPluginRootDir();
  const primarySource = path.join(primaryRoot, "skills", SKILL_NAME);
  if (await pathExistsAsDirectory(primarySource)) {
    return { sourceDir: primarySource, pluginRootDir: primaryRoot };
  }

  // Fallback when bundled directly into plugin root directory or dist/server/
  if (!options?.pluginRootDir) {
    const currentDir = resolveCurrentDir();
    const candidates = [
      { root: currentDir, source: path.join(currentDir, "skills", SKILL_NAME) },
      {
        root: path.resolve(currentDir, "..", ".."),
        source: path.resolve(currentDir, "..", "..", "skills", SKILL_NAME),
      },
    ];

    for (const candidate of candidates) {
      if (await pathExistsAsDirectory(candidate.source)) {
        return { sourceDir: candidate.source, pluginRootDir: candidate.root };
      }
    }
  }

  // Final fallback for Paseo's compiled server subprocess bundle: ask Paseo CLI where plugin lives
  const lookupPluginDir = options?.findPluginDirectory ?? findPluginDirectoryViaPaseoCli;
  const discoveredRoot = await lookupPluginDir().catch(() => null);
  if (discoveredRoot) {
    const discoveredSource = path.join(discoveredRoot, "skills", SKILL_NAME);
    if (await pathExistsAsDirectory(discoveredSource)) {
      return { sourceDir: discoveredSource, pluginRootDir: discoveredRoot };
    }
  }

  return { sourceDir: primarySource, pluginRootDir: primaryRoot };
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export async function readSourceVersion(
  sourceDir: string,
  pluginRootDir?: string,
): Promise<string> {
  const manifest = await readJsonFile(path.join(sourceDir, "manifest.json"));
  if (typeof manifest?.version === "string" && manifest.version.trim().length > 0) {
    return manifest.version.trim();
  }

  const rootDir = pluginRootDir ?? path.resolve(sourceDir, "..", "..");
  const pkg = await readJsonFile(path.join(rootDir, "package.json"));
  if (typeof pkg?.version === "string" && pkg.version.trim().length > 0) {
    return pkg.version.trim();
  }

  return "0.0.0";
}

interface CollectedFileEntry {
  relPath: string;
  absPath: string;
}

async function collectFilesSorted(
  rootDir: string,
  currentDir: string = rootDir,
): Promise<CollectedFileEntry[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const collected: CollectedFileEntry[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isFile()) throw new Error("Unsafe skill file");
    if (entry.isFile() && (entry.name === ".DS_Store" ||
        (currentDir === rootDir && entry.name === SKILL_OWNERSHIP_MARKER))) {
      continue;
    }
    const absPath = path.join(currentDir, entry.name);
    const relPath = path.relative(rootDir, absPath).split(path.sep).join("/");
    if (entry.isDirectory()) {
      const nested = await collectFilesSorted(rootDir, absPath);
      collected.push(...nested);
    } else if (entry.isFile()) {
      collected.push({ relPath, absPath });
    }
  }

  collected.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return collected;
}

/**
 * Compute deterministic SHA-256 digest of all files under `sourceDir`, sorted by POSIX relative path,
 * excluding `.DS_Store` and `.installed-by-matter-board.json`.
 */
export async function computeSkillDirectoryDigest(sourceDir: string): Promise<string> {
  const exists = await pathExistsAsDirectory(sourceDir);
  if (!exists) {
    return createHash("sha256").update("missing-source").digest("hex");
  }

  const files = await collectFilesSorted(sourceDir);
  const hash = createHash("sha256");

  for (const file of files) {
    const content = await readFile(file.absPath);
    hash.update(file.relPath, "utf8");
    hash.update("\0", "utf8");
    hash.update(String(content.byteLength), "utf8");
    hash.update("\0", "utf8");
    hash.update(content);
    hash.update("\n", "utf8");
  }

  return hash.digest("hex");
}

function parseOwnershipMarker(raw: Record<string, unknown> | null): SkillOwnershipMarkerPayload | null {
  if (!raw) return null;
  if (raw.pluginId !== PLUGIN_ID) return null;
  if (typeof raw.version !== "string") return null;
  if (typeof raw.digest !== "string" || raw.digest.length === 0) return null;
  if (typeof raw.installedAt !== "string") return null;
  return {
    pluginId: raw.pluginId,
    version: raw.version,
    digest: raw.digest,
    installedAt: raw.installedAt,
  };
}

// Walk existing ancestors before recursive mkdir. A dangling link is not a missing directory.
async function safeDirectoryPath(target: string): Promise<boolean> {
  const absolute = path.resolve(target);
  let dir = path.parse(absolute).root;
  for (const component of absolute.slice(dir.length).split(path.sep)) {
    dir = path.join(dir, component);
    try {
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink() || await realpath(dir) !== dir) return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  return true;
}

async function inspectTargetState(targetPath: string, sourceDigest: string): Promise<SkillTargetState> {
  if (!await safeDirectoryPath(targetPath)) return "foreign";
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return "missing";
    }
    return "foreign";
  }

  // Symlinks or regular files are never owned by this copy-based installer -> treat as foreign.
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return "foreign";
  }

  const markerPath = path.join(targetPath, SKILL_OWNERSHIP_MARKER);
  let markerStat;
  try {
    markerStat = await lstat(markerPath);
  } catch {
    return "foreign";
  }
  if (!markerStat.isFile()) {
    return "foreign";
  }

  const markerRaw = await readJsonFile(markerPath);
  const marker = parseOwnershipMarker(markerRaw);
  if (!marker) {
    return "foreign";
  }

  try {
    if (await computeSkillDirectoryDigest(targetPath) !== marker.digest) return "foreign";
  } catch {
    return "foreign";
  }
  return marker.digest === sourceDigest ? "current" : "outdated";
}

function isIgnoredCopySource(srcPath: string): boolean {
  const base = path.basename(srcPath);
  return IGNORED_ENTRIES.has(base);
}

async function copySkillIntoTarget(
  sourceDir: string,
  targetPath: string,
  markerPayload: SkillOwnershipMarkerPayload,
  expected: "missing" | "outdated",
): Promise<void> {
  const sourceExists = await pathExistsAsDirectory(sourceDir);
  if (!sourceExists) {
    throw new MatterActionError({ issue: "skillMissing" });
  }

  const parentDir = path.dirname(targetPath);
  if (!await safeDirectoryPath(parentDir)) throw new Error("Unsafe skill parent");
  await mkdir(parentDir, { recursive: true });
  if (!await safeDirectoryPath(parentDir)) throw new Error("Unsafe skill parent");

  const stagingName = `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const stagingPath = path.join(parentDir, stagingName);
  const backupName = `.${path.basename(targetPath)}.bak-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const backupPath = path.join(parentDir, backupName);

  let movedTargetToBackup = false;
  let swappedTarget = false;
  try {
    await mkdir(stagingPath);
    await cp(sourceDir, stagingPath, {
      recursive: true,
      force: true,
      filter: (src) => !isIgnoredCopySource(src),
    });

    // Re-assert marker with final metadata after copy to guarantee integrity.
    await writeFile(
      path.join(stagingPath, SKILL_OWNERSHIP_MARKER),
      `${JSON.stringify(markerPayload, null, 2)}\n`,
      "utf8",
    );

    if (await inspectTargetState(stagingPath, markerPayload.digest) !== "current" ||
        await inspectTargetState(targetPath, markerPayload.digest) !== expected) {
      throw new Error("Skill changed during staging");
    }
    if (expected === "outdated") {
      await rename(targetPath, backupPath);
      movedTargetToBackup = true;
    }

    await rename(stagingPath, targetPath);
    swappedTarget = true;
    if (await inspectTargetState(targetPath, markerPayload.digest) !== "current" ||
        (movedTargetToBackup && await inspectTargetState(backupPath, markerPayload.digest) !== "outdated")) {
      throw new Error("Skill verification failed, preserving any backup");
    }

    if (movedTargetToBackup) {
      await rm(backupPath, { recursive: true, force: true });
      movedTargetToBackup = false;
    }
  } catch (error) {
    // Restore previous owned directory if swap failed partway.
    if (movedTargetToBackup && !swappedTarget) {
      try {
        await rename(backupPath, targetPath);
        movedTargetToBackup = false;
      } catch {
        // Keep backupPath intact on disk if restore fails so existing files are not lost.
      }
    }
    throw error;
  } finally {
    if (!swappedTarget && await safeDirectoryPath(parentDir)) {
      await rm(stagingPath, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function getSkillStatus(options?: SkillInstallerOptions): Promise<SkillStatusResult> {
  const { sourceDir, pluginRootDir } = await resolveEffectiveSourceDir(options);
  const [sourceVersion, sourceDigest] = await Promise.all([
    readSourceVersion(sourceDir, pluginRootDir),
    computeSkillDirectoryDigest(sourceDir),
  ]);
  const descriptors = resolveTargets(options);

  const targets: SkillTargetStatus[] = await Promise.all(
    descriptors.map(async (descriptor) => ({
      id: descriptor.id,
      label: descriptor.label,
      path: descriptor.path,
      state: await inspectTargetState(descriptor.path, sourceDigest),
    })),
  );

  return {
    skillName: SKILL_NAME,
    sourceVersion,
    targets,
  };
}

export async function installOrUpdateSkill(
  mode: "install" | "update",
  options?: SkillInstallerOptions,
): Promise<SkillInstallResult> {
  return withInstallLock(async () => {
    const { sourceDir, pluginRootDir } = await resolveEffectiveSourceDir(options);
    const [sourceVersion, sourceDigest] = await Promise.all([
      readSourceVersion(sourceDir, pluginRootDir),
      computeSkillDirectoryDigest(sourceDir),
    ]);
    const descriptors = resolveTargets(options);
    const installedAt = options?.now ? options.now() : new Date().toISOString();

    let installedCount = 0;
    let updatedCount = 0;
    let skippedForeignCount = 0;

    const markerPayload: SkillOwnershipMarkerPayload = {
      pluginId: PLUGIN_ID,
      version: sourceVersion,
      digest: sourceDigest,
      installedAt,
    };

    for (const descriptor of descriptors) {
      const state = await inspectTargetState(descriptor.path, sourceDigest);
      if (state === "foreign") {
        skippedForeignCount += 1;
        continue;
      }
      if (state === "current") {
        continue;
      }
      if (state === "missing") {
        if (mode === "update") {
          continue;
        }
        await copySkillIntoTarget(sourceDir, descriptor.path, markerPayload, state);
        installedCount += 1;
        continue;
      }
      // state === "outdated"
      await copySkillIntoTarget(sourceDir, descriptor.path, markerPayload, state);
      updatedCount += 1;
    }

    const targets: SkillTargetStatus[] = await Promise.all(
      descriptors.map(async (descriptor) => ({
        id: descriptor.id,
        label: descriptor.label,
        path: descriptor.path,
        state: await inspectTargetState(descriptor.path, sourceDigest),
      })),
    );

    return {
      skillName: SKILL_NAME,
      sourceVersion,
      installedCount,
      updatedCount,
      skippedForeignCount,
      targets,
    };
  });
}

export async function readBundledSkillMarkdown(
  options?: SkillInstallerOptions,
): Promise<SkillReadResult> {
  const { sourceDir, pluginRootDir } = await resolveEffectiveSourceDir(options);
  const sourceVersion = await readSourceVersion(sourceDir, pluginRootDir);
  const skillMdPath = path.join(sourceDir, "SKILL.md");

  try {
    const markdown = await readFile(skillMdPath, "utf8");
    return {
      skillName: SKILL_NAME,
      sourceVersion,
      markdown,
    };
  } catch {
    return {
      skillName: SKILL_NAME,
      sourceVersion,
      markdown: [
        `# ${SKILL_NAME} Skill（暂未就绪）`,
        "",
        `未在插件包内找到 \`SKILL.md\`（查找路径：\`${skillMdPath}\`）。`,
        "",
        "请确认插件包中的 `skills/matter-board/SKILL.md` 已就绪后重试。",
      ].join("\n"),
    };
  }
}
