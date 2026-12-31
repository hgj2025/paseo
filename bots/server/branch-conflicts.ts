import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { validBranch } from "../shared/workers";

// Before the bot merges parallel work: which of a worker's sibling branches in the same repository
// would conflict with its own, found with `git merge-tree`, which merges in memory and touches no
// checkout. Any git failure means nothing is said.

const run = promisify(execFile);
const SIBLINGS = 10;
const GIT_TIMEOUT_MS = 10_000;
export const CONFLICT_CHECK_MS = 15_000;

export interface SiblingBranch { branch: string; label: string }

async function git(repo: string, args: string[]): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await run("git", ["-C", repo, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
    return { code: 0, stdout };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string };
    return { code: typeof failure.code === "number" ? failure.code : -1, stdout: failure.stdout ?? "" };
  }
}

async function resolveBase(repo: string, base?: string): Promise<string | null> {
  const names = base ? [`refs/remotes/origin/${base.replace(/^origin\//, "")}`, `refs/heads/${base}`] : [];
  if (!base) {
    const head = await git(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
    if (head.code === 0 && head.stdout.trim()) names.push(head.stdout.trim());
  }
  for (const name of names) if ((await git(repo, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`])).code === 0) return name;
  return null;
}

/** Whether a branch has changes the base doesn't (squash merges count as in). Null when git can't tell. */
async function unmerged(repo: string, base: string, ref: string): Promise<boolean | null> {
  const merged = await git(repo, ["merge-tree", "--write-tree", base, ref]);
  if (merged.code === 1) return true;
  if (merged.code !== 0) return null;
  const tree = await git(repo, ["rev-parse", `${base}^{tree}`]);
  return tree.code === 0 ? merged.stdout.trim() !== tree.stdout.trim() : null;
}

async function changedFiles(repo: string, base: string, ref: string): Promise<number | null> {
  const diff = await git(repo, ["diff", "--name-only", `${base}...${ref}`]);
  return diff.code === 0 ? diff.stdout.split("\n").filter(Boolean).length : null;
}

/** Files both branches change so that git can't merge them, or null when they merge cleanly or git fails. */
async function conflictingFiles(repo: string, ours: string, theirs: string): Promise<string[] | null> {
  const result = await git(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs]);
  if (result.code !== 1) return null;
  // The first line is the merged tree; then the conflicted paths.
  return [...new Set(result.stdout.split("\n").slice(1).map((line) => line.trim()).filter(Boolean))];
}

async function check(repo: string, branch: string, siblings: readonly SiblingBranch[], base?: string): Promise<string[]> {
  if (!validBranch(branch)) return [];
  const others = siblings.filter((sibling) => sibling.branch !== branch && validBranch(sibling.branch)).slice(0, SIBLINGS);
  if (!others.length) return [];
  const target = await resolveBase(repo, base);
  if (!target) return [];
  const ours = `refs/heads/${branch}`;
  if ((await unmerged(repo, target, ours)) !== true) return [];
  const lines: string[] = [];
  let ownCount: number | null | undefined;
  for (const sibling of others) {
    const theirs = `refs/heads/${sibling.branch}`;
    if ((await unmerged(repo, target, theirs)) !== true) continue;
    const files = await conflictingFiles(repo, ours, theirs);
    if (!files?.length) continue;
    ownCount ??= await changedFiles(repo, target, ours);
    const theirCount = await changedFiles(repo, target, theirs);
    const shown = files.slice(0, 10).join(", ") + (files.length > 10 ? ` and ${files.length - 10} more` : "");
    const order = ownCount === null || theirCount === null
      ? ""
      : ownCount <= theirCount
        ? ` Suggested order: merge this branch first (${ownCount} files changed, theirs ${theirCount}), then have that worker rebase.`
        : ` Suggested order: merge ${sibling.branch} first (${theirCount} files changed, this one ${ownCount}), then have this worker rebase.`;
    lines.push(`- ${sibling.branch} (${sibling.label}): ${shown}.${order}`);
  }
  return lines.length ? [`Conflicts with other open branches in this repository (git merge-tree against ${target.replace(/^refs\/(remotes|heads)\//, "")}, nothing was merged):`, ...lines] : [];
}

/**
 * Report lines on the sibling branches that conflict with `branch`; none when there's no conflict,
 * git fails, or the check takes longer than `timeoutMs`.
 */
export async function branchConflicts(repo: string, branch: string, siblings: readonly SiblingBranch[], options: { base?: string; timeoutMs?: number } = {}): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<string[]>((resolve) => { timer = setTimeout(() => resolve([]), options.timeoutMs ?? CONFLICT_CHECK_MS); });
  try {
    return await Promise.race([check(repo, branch, siblings, options.base).catch(() => []), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
