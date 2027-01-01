import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { PathProbe } from "../shared/effects";

// Local scripts a command runs: fed to a shell on stdin (`ssh host 'bash -s'
// < /abs/audit.sh`, `bash -s < x.sh`) or named (`bash /abs/x.sh`, `python3
// x.py`). The checks read the script and judge what's in it. The agent runs
// the command after the answer and reads the file again, so the file could
// change in between; only the agent's own files qualify (owned by this user,
// writable by no one else), and the approval log keeps the sha256 of what was
// judged.

const MAX_BYTES = 256 * 1024;
const REMEMBERED = 200;

export interface ScriptRead {
  path: string;
  sha256: string;
  bytes: number;
}

/** What was last read for each path, and when, for the approval log. */
const reads = new Map<string, ScriptRead & { at: number }>();
/** A read this long before the log line belongs to an earlier request. */
const FRESH_MS = 10_000;

/** A script's text, or null for a file that's missing, too large, binary, or that someone else could change. */
export function readLocalScript(path: string): string | null {
  if (!isAbsolute(path)) return null;
  let fd: number | null = null;
  try {
    // One open file: the checks and the bytes read are about the same file, even if the path is swapped afterwards.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
    if (stat.mode & 0o022) return null;
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    const bytes = buffer.subarray(0, offset);
    if (bytes.includes(0)) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    reads.delete(path);
    reads.set(path, { path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: offset, at: Date.now() });
    if (reads.size > REMEMBERED) reads.delete(reads.keys().next().value!);
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The sha256 of what the checks last read at a path, when that was just now; null otherwise. */
export function lastReadSha(path: string): string | null {
  const read = reads.get(path);
  return read && Date.now() - read.at < FRESH_MS ? read.sha256 : null;
}

/** The scripts read for a command's check: every word of it that, from `cwd`, names one just read. */
export function scriptsReadFor(command: string, cwd: string): ScriptRead[] {
  const now = Date.now();
  const named = new Set<string>();
  for (const word of command.split(/[\s'"`;|&()<>=]+/)) {
    if (!word || word.startsWith("-")) continue;
    named.add(word.startsWith("/") ? word : join(cwd, word));
  }
  return [...reads.values()].filter((read) => now - read.at < FRESH_MS && named.has(read.path)).map(({ path, sha256, bytes }) => ({ path, sha256, bytes }));
}

/** Recent answers of committedInGit, by path, with the file's size and change time they were for. */
const committedCache = new Map<string, { key: string; at: number; result: string | null }>();
const COMMITTED_MS = 3_000;

/**
 * The top folder of the git repository a file is in, when it's the same as where the
 * branch left the remote's default branch (`git diff --quiet $(git merge-base HEAD
 * origin/HEAD) -- file`): code that came from the mainline, not a commit the bot made.
 * Null otherwise, and when the repository has no `origin/HEAD`. Only git commands
 * that run nothing the repository's settings name: rev-parse, symbolic-ref,
 * merge-base, ls-tree, and hash-object without filters, under a clean environment
 * and with the fsmonitor off.
 */
export function committedInGit(path: string): string | null {
  if (!isAbsolute(path)) return null;
  let key: string;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return null;
    key = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
  } catch {
    return null;
  }
  const cached = committedCache.get(path);
  if (cached && cached.key === key && Date.now() - cached.at < COMMITTED_MS) return cached.result;
  const result = compareWithMainline(path);
  committedCache.delete(path);
  committedCache.set(path, { key, at: Date.now(), result });
  if (committedCache.size > REMEMBERED) committedCache.delete(committedCache.keys().next().value!);
  return result;
}

function compareWithMainline(path: string): string | null {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  const git = (cwd: string, args: string[]) => execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3_000 });
  try {
    const real = realpathSync(path);
    const top = realpathSync(git(dirname(real), ["rev-parse", "--show-toplevel"]).trim());
    const name = relative(top, real);
    if (!name || name.startsWith(`..${sep}`) || name === ".." || isAbsolute(name)) return null;
    // `git clone` sets origin/HEAD to the remote's default branch; without it there's nothing to compare with.
    const mainline = git(top, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).trim();
    if (!/^refs\/remotes\/origin\/[^\s]+$/.test(mainline)) return null;
    const base = git(top, ["merge-base", "HEAD", mainline]).trim();
    if (!/^[0-9a-f]{40,64}$/.test(base)) return null;
    // "<mode> blob <sha>\t<path>": a regular file in that commit's tree, not a link or a submodule.
    const entry = /^(100644|100755) blob ([0-9a-f]+)\t/.exec(git(top, ["ls-tree", "-z", base, "--", name]));
    if (!entry) return null;
    return git(top, ["hash-object", "--no-filters", "--", name]).trim() === entry[2] ? top : null;
  } catch {
    return null;
  }
}

/** The file system as the command checks see it: symlinks resolved, folders listed. */
export const fileProbe: PathProbe = {
  real(path) {
    try { return realpathSync(path); } catch {
      // A path that doesn't exist yet lands where its nearest existing folder really is.
      const parent = dirname(path);
      if (parent === path) return path;
      const real = fileProbe.real(parent);
      return join(real, path.slice(parent.length).replace(/^\/+/, ""));
    }
  },
  kind(path) {
    try {
      const stat = lstatSync(path);
      return stat.isDirectory() ? "dir" : "file";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
    }
  },
  list(dir) {
    try { return readdirSync(dir); } catch { return null; }
  },
  committed: committedInGit,
};
