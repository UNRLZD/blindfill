import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** Crash-safe atomic JSON writer (`write temp -> fsync -> rename`) with 0600 mode. */
export function atomicWriteJson(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data), "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, filePath);
}

/** Reads JSON safely; quarantines corrupt files instead of crashing Solver boot. */
export function readJsonSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    try {
      renameSync(filePath, `${filePath}.corrupt.${Date.now()}`);
    } catch {}
    return null;
  }
}

/** Simple FIFO per-key async mutex to serialize chain nonce reads and float balance deltas. */
export class AsyncKeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const chained = prev.then(() => next, () => next);
    this.tails.set(key, chained);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === chained) {
        this.tails.delete(key);
      }
    }
  }
}
