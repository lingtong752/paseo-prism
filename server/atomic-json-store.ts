import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function prismPluginDataDir(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "paseo-prism");
}

export async function atomicWriteTextFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export async function readTextFileIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export interface FileStatFingerprint {
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export async function statFileFingerprintIfPresent(
  filePath: string,
): Promise<FileStatFingerprint | null> {
  try {
    const info = await stat(filePath, { bigint: true });
    return {
      ino: info.ino,
      size: info.size,
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function sameFileStatFingerprint(
  left: FileStatFingerprint | null,
  right: FileStatFingerprint | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

export function readTextFileIfPresentSync(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export interface SerializedJsonWriter {
  schedule(serialize: () => string): Promise<void>;
  flush(serialize: () => string, force?: boolean): Promise<void>;
  whenIdle(): Promise<void>;
}

/**
 * Serialize disk writes through a single promise chain with revision coalescing
 * and atomic temp-file + rename replacement.
 */
export function createSerializedJsonWriter(filePath: string, logPrefix: string): SerializedJsonWriter {
  let pendingRevision = 0;
  let attemptedRevision = 0;
  let latestSerialize: (() => string) | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let active = false;

  function drain(): Promise<void> {
    if (active) return writeChain;
    active = true;
    writeChain = writeChain.then(async () => {
      try {
        while (attemptedRevision < pendingRevision && latestSerialize) {
          const targetRevision = pendingRevision;
          attemptedRevision = targetRevision;
          try {
            const content = latestSerialize();
            await atomicWriteTextFile(filePath, content);
          } catch (error) {
            console.error(`${logPrefix} failed to persist ${filePath}:`, error);
          }
        }
      } finally {
        active = false;
        if (attemptedRevision < pendingRevision && latestSerialize) {
          void drain();
        }
      }
    });
    return writeChain;
  }

  return {
    schedule(serialize: () => string): Promise<void> {
      pendingRevision += 1;
      latestSerialize = serialize;
      return drain();
    },
    flush(serialize: () => string, force = false): Promise<void> {
      if (force || attemptedRevision < pendingRevision) {
        pendingRevision += 1;
        latestSerialize = serialize;
        return drain();
      }
      return writeChain;
    },
    whenIdle(): Promise<void> {
      return writeChain;
    },
  };
}
