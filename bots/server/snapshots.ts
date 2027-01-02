import { randomUUID } from "node:crypto";
import { constants, existsSync, readFileSync } from "node:fs";
import { cp, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Copies of what a bot session is about to delete outside its workspace, taken
// before the approval gate (shared/danger.ts) lets the request through. They sit
// in ~/Backups/paseo-bots/before-delete/<time>-<id>/, with the path they came from
// kept under it (`…/Users/me/code/x`) and a manifest.json saying which request
// made them, and are removed after 48 hours. On APFS each file is a clone, so a
// copy costs metadata, not space, until either side changes.
//
// The hourly snapshot (tools/backup/hourly-snapshot.sh) is a separate job; this
// only reads the status file it writes, to know whether a delete it can't place
// is covered.

export const SNAPSHOT_KEEP_MS = 48 * 3_600_000;
/** How long a request waits for its copy; past this the copy counts as failed and the request asks. */
export const SNAPSHOT_TIMEOUT_MS = 20_000;
/** Files and folders one copy may hold; a bigger one counts as failed. */
export const SNAPSHOT_MAX_ENTRIES = 200_000;
/** An hourly snapshot older than this doesn't cover a delete. */
export const HOURLY_FRESH_MS = 90 * 60_000;
/** Folders the copy leaves out: rebuilt by installing. */
const REBUILT = /\/node_modules(\/|$)/;

export interface SnapshotItem {
  path: string;
  /** What was there: nothing to keep when it's missing, or inside node_modules (installing makes it again). */
  kind: "file" | "dir" | "link" | "missing" | "rebuilt" | "git";
  /** Where the copy is. */
  copy?: string;
}

export type SnapshotResult =
  | { ok: true; dir: string | null; items: SnapshotItem[]; ms: number }
  | { ok: false; error: string; dir: string | null; ms: number };

export interface HourlyStatus {
  fresh: boolean;
  /** When the last snapshot that finished was taken, and where it is. */
  at: string | null;
  snapshot: string | null;
}

export interface SnapshotOptions {
  root?: () => string;
  hourlyRoot?: () => string;
  now?: () => Date;
  timeoutMs?: number;
  maxEntries?: number;
}

export function backupsHome(): string {
  return join(homedir(), "Backups");
}

/** The shared git folder of the repository a folder is in (a worktree's `.git` file points at its own, whose `commondir` leads back), or null. */
export function gitFolder(folder: string): string | null {
  for (let dir = folder; ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    try {
      if (existsSync(join(dotGit, "HEAD"))) return dotGit;
      const pointer = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
      if (pointer) {
        const own = pointer.startsWith("/") ? pointer : join(dir, pointer);
        const common = existsSync(join(own, "commondir")) ? readFileSync(join(own, "commondir"), "utf8").trim() : ".";
        return common.startsWith("/") ? common : join(own, common);
      }
    } catch {
      // No .git here: look further up.
    }
    if (dirname(dir) === dir) return null;
  }
}

function stamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export class Snapshots {
  private pruning: Promise<void> | null = null;

  constructor(private readonly options: SnapshotOptions = {}) {}

  /** Where the copies before a delete go. */
  root(): string {
    return this.options.root?.() ?? join(backupsHome(), "paseo-bots", "before-delete");
  }

  /** Where the hourly snapshots are. */
  hourlyRoot(): string {
    return this.options.hourlyRoot?.() ?? join(backupsHome(), "paseo-snapshots");
  }

  /** Every folder the gate relies on: deleting in one asks. */
  folders(): string[] {
    return [this.root(), this.hourlyRoot()];
  }

  /** Whether the hourly snapshot ran recently enough to hold what a delete it can't place removes. */
  hourly(): HourlyStatus {
    try {
      const status = JSON.parse(readFileSync(join(this.hourlyRoot(), "status.json"), "utf8")) as { last_ok?: string; snapshot?: string };
      const at = typeof status.last_ok === "string" ? status.last_ok : null;
      const age = at ? (this.options.now?.() ?? new Date()).getTime() - Date.parse(at) : Number.NaN;
      return { fresh: Number.isFinite(age) && age >= 0 && age <= HOURLY_FRESH_MS, at, snapshot: typeof status.snapshot === "string" ? status.snapshot : null };
    } catch {
      return { fresh: false, at: null, snapshot: null };
    }
  }

  /**
   * Copies paths (and the git folders of repositories) before they're deleted. A path that isn't there
   * has nothing to keep. Fails, leaving the request to ask, when a copy errors, runs past the time limit or
   * holds too many files.
   */
  async take(request: { paths: readonly string[]; repos: readonly string[]; label: Record<string, unknown> }): Promise<SnapshotResult> {
    const started = Date.now();
    const now = this.options.now?.() ?? new Date();
    const items: SnapshotItem[] = [];
    const copies: { from: string; to: string; item: SnapshotItem }[] = [];
    const dir = join(this.root(), `${stamp(now)}-${randomUUID().slice(0, 8)}`);
    for (const path of request.paths) {
      const item: SnapshotItem = { path, kind: "missing" };
      items.push(item);
      const stat = await lstat(path).catch(() => null);
      if (!stat) continue;
      if (REBUILT.test(path)) { item.kind = "rebuilt"; continue; }
      item.kind = stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : "file";
      item.copy = join(dir, path);
      copies.push({ from: path, to: item.copy, item });
    }
    for (const repo of request.repos) {
      const git = gitFolder(repo);
      if (!git) return { ok: false, error: `${repo} isn't in a git repository`, dir: null, ms: Date.now() - started };
      if (items.some((item) => item.path === git)) continue;
      const item: SnapshotItem = { path: git, kind: "git", copy: join(dir, git) };
      items.push(item);
      copies.push({ from: git, to: item.copy!, item });
    }
    if (!copies.length) return { ok: true, dir: null, items, ms: Date.now() - started };
    let entries = 0;
    const limit = this.options.maxEntries ?? SNAPSHOT_MAX_ENTRIES;
    const copyAll = (async () => {
      await mkdir(dir, { recursive: true });
      for (const { from, to } of copies) {
        await mkdir(dirname(to), { recursive: true });
        await cp(from, to, {
          recursive: true,
          verbatimSymlinks: true,
          preserveTimestamps: true,
          errorOnExist: false,
          force: true,
          // A clone on APFS; a plain copy elsewhere.
          mode: constants.COPYFILE_FICLONE,
          filter: (source) => {
            if (REBUILT.test(source.slice(from.length))) return false;
            entries += 1;
            if (entries > limit) throw new Error(`more than ${limit} files to copy`);
            return true;
          },
        });
      }
      await writeFile(join(dir, "manifest.json"), `${JSON.stringify({ time: now.toISOString(), ...request.label, items }, null, 2)}\n`);
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`copying took longer than ${Math.round((this.options.timeoutMs ?? SNAPSHOT_TIMEOUT_MS) / 1000)} s`)), this.options.timeoutMs ?? SNAPSHOT_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([copyAll, timeout]);
      return { ok: true, dir, items, ms: Date.now() - started };
    } catch (error) {
      // A copy that ran out of time may still be writing; the prune removes it with the rest.
      copyAll.catch(() => {});
      return { ok: false, error: error instanceof Error ? error.message : String(error), dir, ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
      this.prune();
    }
  }

  /** Removes copies older than 48 hours, in the background. Only folders named as take() names them are touched. */
  prune(): Promise<void> {
    this.pruning ??= (async () => {
      const root = this.root();
      const cutoff = (this.options.now?.() ?? new Date()).getTime() - SNAPSHOT_KEEP_MS;
      for (const name of (await readdir(root).catch(() => [] as string[]))) {
        const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-f]{8}$/.exec(name);
        if (!match) continue;
        const [, y, mo, d, h, mi, s] = match.map(Number) as number[];
        if (new Date(y!, mo! - 1, d!, h!, mi!, s!).getTime() < cutoff) await rm(join(root, name), { recursive: true, force: true }).catch(() => {});
      }
    })()
      .catch((error: unknown) => console.error("paseo-bots: couldn't prune old snapshots", error))
      .finally(() => { this.pruning = null; });
    return this.pruning;
  }
}
