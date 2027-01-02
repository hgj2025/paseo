import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { Lane } from "../shared/pipeline";

// What a worker's branch holds right now, read from git rather than from what the worker says.

const run = promisify(execFile);
const git = async (cwd: string, args: string[]) => (await run("git", ["-C", cwd, ...args], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
const quiet = async (cwd: string, args: string[]) => git(cwd, args).then((text) => text.trim(), () => "");

export interface LaneSnapshot {
  sha: string;
  /** The commit the change is measured from. */
  from: string;
  /** Identifies the change whatever commit it sits on; "" when there is none. */
  patch: string;
  files: string[];
  /** Tracked files with changes that aren't committed. */
  uncommitted: string[];
}

/** `git diff | git patch-id`, whitespace included; null when this git can't. */
function patchId(cwd: string, from: string, sha: string): Promise<string | null> {
  return new Promise((resolve) => {
    const diff = spawn("git", ["-C", cwd, "diff", "--no-color", "--no-ext-diff", "--no-textconv", from, sha], { stdio: ["ignore", "pipe", "ignore"] });
    const id = spawn("git", ["-C", cwd, "patch-id", "--verbatim"], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    let failed = false;
    const timer = setTimeout(() => { failed = true; diff.kill(); id.kill(); }, 30_000);
    diff.on("error", () => { failed = true; });
    diff.on("close", (code) => { if (code !== 0) failed = true; });
    id.stdin.on("error", () => {});
    id.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    id.on("error", () => { clearTimeout(timer); resolve(null); });
    id.on("close", (code) => { clearTimeout(timer); resolve(!failed && code === 0 ? out.trim().split(/\s+/)[0] || null : null); });
    diff.stdout.pipe(id.stdin);
  });
}

const commitOf = (cwd: string, name: string) => quiet(cwd, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);

const branchRefs = (base: string) => [`refs/remotes/origin/${base.replace(/^origin\//, "")}`, `refs/heads/${base}`];

/**
 * The full SHA of `base` when it names a commit but no branch, as in a base given as a (short) SHA; "" otherwise.
 * A branch wins, so a branch whose name looks like hex is still read as the branch.
 */
export async function baseCommit(cwd: string, base: string): Promise<string> {
  if (!base || base.startsWith("-")) return "";
  for (const name of branchRefs(base)) if (await commitOf(cwd, name)) return "";
  return commitOf(cwd, base);
}

/** The commit a new worker's branch starts from, as far as the repository can tell now. */
export async function startCommit(repo: string, base?: string): Promise<string> {
  const names = base ? branchRefs(base) : ["refs/remotes/origin/HEAD", "HEAD"];
  for (const name of names) {
    const sha = await commitOf(repo, name);
    if (sha) return sha;
  }
  return base ? baseCommit(repo, base) : "";
}

export async function snapshotLane(cwd: string, lane: Pick<Lane, "base" | "start">): Promise<LaneSnapshot> {
  const sha = (await git(cwd, ["rev-parse", "HEAD"])).trim();
  const base = lane.base.replace(/^origin\//, "");
  const commit = await baseCommit(cwd, lane.base);
  const names = [...(base ? branchRefs(base) : ["refs/remotes/origin/HEAD"]), ...(commit ? [commit] : []), ...(lane.start ? [lane.start] : [])];
  // The base may be ahead here or on the remote: the nearest point in common leaves out the most work that isn't the worker's.
  let from = "";
  let distance = Infinity;
  for (const name of names) {
    const shared = await quiet(cwd, ["merge-base", name, sha]);
    if (!shared) continue;
    const count = Number(await quiet(cwd, ["rev-list", "--count", `${shared}..${sha}`]));
    if (count < distance) { from = shared; distance = count; }
  }
  if (!from) throw new Error("找不到这个分支是从哪里开始的，没法确定改了什么。");
  const files = (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", from, sha])).split("\0").filter(Boolean);
  const uncommitted = (await git(cwd, ["diff", "--name-only", "-z", "HEAD"])).split("\0").filter(Boolean);
  if (!files.length) return { sha, from, patch: "", files, uncommitted };
  // A patch id leaves out what's inside binary files, so their contents are added.
  const binary = (await git(cwd, ["diff", "--numstat", "-z", "--no-renames", from, sha])).split("\0").filter((line) => line.startsWith("-\t-\t")).map((line) => line.slice(4));
  const blobs = await Promise.all(binary.map(async (file) => `${file}:${await quiet(cwd, ["rev-parse", "--verify", "--quiet", `${sha}:${file}`])}`));
  const id = await patchId(cwd, from, sha);
  // Without a patch id the commit stands for the change: a rebase is then checked again.
  const patch = createHash("sha256").update(JSON.stringify([id ?? sha, blobs])).digest("hex").slice(0, 40);
  return { sha, from, patch, files, uncommitted };
}
