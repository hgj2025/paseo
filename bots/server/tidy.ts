import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Bot } from "../shared/bot";
import { isOpenWork } from "../shared/work";
import { isInPlaceWorker, WORKER_LABEL, workerOrigin } from "../shared/workers";
import type { BotsHost } from "./host";
import { baseCommit } from "./lane-git";
import type { PaseoApi } from "./paseo";
import type { PullRequestWatch } from "./pr-watch";
import type { WorkBoard } from "./work-board";

// Puts finished work away: the sessions of closed work items are archived, and
// a worktree is removed once its changes are in the base branch. Anything that
// could lose work is left alone and looked at again later.

const run = promisify(execFile);
const LOOK_BACK_MS = 30 * 86_400_000;
const git = async (cwd: string, args: string[]) => (await run("git", ["-C", cwd, ...args], { timeout: 60_000 })).stdout.trim();

// A base given as a commit isn't a branch anything lands in: the change goes to the repository's own base branch.
const baseName = async (cwd: string, base?: string) => (base && !(await baseCommit(cwd, base)) ? base : await git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).replace(/^origin\//, "");

/** Whether merging `cwd`'s commits into `target` would change nothing, which also covers squash merges. */
async function holds(cwd: string, target: string): Promise<boolean> {
  const [merged, current] = await Promise.all([git(cwd, ["merge-tree", "--write-tree", target, "HEAD"]), git(cwd, ["rev-parse", `${target}^{tree}`])]);
  return merged === current;
}

/** Whether the remote's base branch has `cwd`'s commits. A worktree is only removed on this: a local merge can still be undone. */
export async function isMerged(cwd: string, base?: string, fetch = true): Promise<boolean> {
  try {
    if (fetch) await git(cwd, ["fetch", "--quiet", "origin"]).catch(() => "");
    return await holds(cwd, `refs/remotes/origin/${await baseName(cwd, base)}`);
  } catch {
    // A conflict, no remote, or an old git: not known to be merged.
    return false;
  }
}

/** Which copy of the base branch has `cwd`'s commits. Some work lands in a local branch and is never pushed. */
export async function landedIn(cwd: string, base?: string, fetch = true): Promise<"remote" | "local" | null> {
  if (await isMerged(cwd, base, fetch)) return "remote";
  return (await baseName(cwd, base).then((name) => holds(cwd, `refs/heads/${name}`)).catch(() => false)) ? "local" : null;
}

export interface Tidied { archived: string[]; removed: string[]; kept: string[] }

interface WorkspaceArchive { archive(): Promise<{ archivedAt: string | null }> }

export async function tidyWork(paseo: PaseoApi, bot: Bot, board: WorkBoard, merged: typeof isMerged = isMerged): Promise<Tidied> {
  const result: Tidied = { archived: [], removed: [], kept: [] };
  const items = await board.list(bot.id, true);
  const busy = new Set(items.filter(isOpenWork).flatMap((item) => item.workers));
  const since = Date.now() - LOOK_BACK_MS;
  const closed = items.filter((item) => !isOpenWork(item) && Date.parse(item.updatedAt) >= since).flatMap((item) => [...item.workers, ...(item.lanes ?? []).flatMap((lane) => lane.verifier ?? [])]);
  for (const id of new Set(closed)) {
    if (busy.has(id)) continue;
    const agent = (await paseo.agents.ref(id).refresh().catch(() => null))?.agent;
    if (!agent || agent.labels?.[WORKER_LABEL] !== bot.id) continue;
    if (agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions?.length) continue;
    const title = agent.title?.trim() || id;
    if (!agent.archivedAt) {
      // One session that won't archive doesn't keep the others on the sidebar; it's tried again next time.
      const archived = await paseo.agents.ref(id).archive().then(() => true, (error: unknown) => {
        console.error(`paseo-bots: couldn't archive worker ${id}`, error);
        return false;
      });
      if (!archived) continue;
      result.archived.push(title);
    }
    const origin = workerOrigin(agent.metadata);
    // A worker in the project's own folder has no worktree to remove, and a verifier's is its author's.
    if (!origin || !agent.workspaceId || agent.cwd === origin.repo || isInPlaceWorker(origin)) continue;
    const workspaces = await paseo.workspaces.list({ filter: { includeBackground: true } }).catch(() => null);
    if (!workspaces?.entries.some((workspace) => workspace.id === agent.workspaceId)) continue;
    const base = bot.repos.find((repo) => repo.path.trim() === origin.repo)?.baseBranch?.trim() || undefined;
    // Not forced: Paseo refuses when files aren't committed.
    const gone = (await merged(agent.cwd, base)) && (await (paseo.workspaces.ref(agent.workspaceId) as unknown as WorkspaceArchive).archive().catch(() => null))?.archivedAt;
    (gone ? result.removed : result.kept).push(origin.branch);
  }
  return result;
}

/** Worktrees whose pull request was merged after the work was closed; and, with `prs`, what changed on open items' pull requests. */
export async function tidyAll(host: BotsHost, board: WorkBoard, prs?: Pick<PullRequestWatch, "check">): Promise<void> {
  const paseo = host.paseo;
  if (!paseo) return;
  for (const bot of await host.bots()) {
    if (bot.hostId || bot.archived) continue;
    const { archived, removed } = await tidyWork(paseo, bot, board).catch((error: unknown) => {
      console.error("paseo-bots: couldn't put finished work away", error);
      return { archived: [], removed: [] };
    });
    if (archived.length || removed.length) console.log(`paseo-bots: put away ${archived.length} finished session(s) and ${removed.length} merged worktree(s) of ${bot.name}`);
    if (!prs) continue;
    const looked = await prs.check(paseo, bot, board).catch((error: unknown) => {
      console.error(`paseo-bots: couldn't look at the pull requests of ${bot.name}`, error);
      return null;
    });
    if (looked?.checked) console.log(`paseo-bots: looked at ${looked.checked} pull request(s) of ${bot.name}; ${looked.changed} changed`);
  }
}
