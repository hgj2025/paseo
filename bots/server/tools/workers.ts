import { existsSync } from "node:fs";
import { z } from "zod";
import { cleanSessionTitle, workerContext } from "../../shared/workers";
import { isOpenLane, LANE_LIMITS } from "../../shared/pipeline";
import { MAIN_MEMORY, memoryFilePath } from "../memory";
import { formatBotPermissions, listBotPermissions } from "../bot-permissions";
import { listWorkers, startWorker, workerSummary, type WorkerReports, type WorkerSummary } from "../workers";
import type { PaseoApi } from "../paseo";
import { defineTool, type ToolCaller } from "./mcp";
import { startCommit } from "../lane-git";
import { currentPipeline, currentWorkBoard } from "./work";

// Coding work goes to workers: sessions in fresh git worktrees that push a
// branch and open a pull request. Their results come back to the asking chat.

let workerReports: WorkerReports | null = null;

export function setWorkerReports(next: WorkerReports | null): void {
  workerReports = next;
}

const local = ({ bot }: ToolCaller) => !bot.hostId;

function describe(worker: WorkerSummary, full: boolean): string {
  const state = worker.archived ? "archived" : worker.waitingForPermission ? `${worker.status}, waiting for the user's approval in Paseo` : worker.status;
  const lines = [`- ${worker.title} | ${state} | branch ${worker.branch ?? "unknown"} | ${worker.cwd} | id ${worker.id}`];
  if (full) {
    lines.push(worker.pullRequest ? `Pull request: ${worker.pullRequest}` : "No pull request link yet.");
    if (worker.reply) lines.push("Last reply:", "~~~worker-reply", worker.reply.replaceAll("~~~", "~ ~ ~"), "~~~");
  }
  return lines.join("\n");
}

export const startWorkerTool = defineTool({
  name: "start_worker",
  description:
    "Hand a coding task to a worker: a new coding session in a fresh git worktree of the repository, on its own branch. It makes the change, runs verification checks, pushes its branch and opens a pull request, and its result comes back to this chat. Start multiple independent workers in parallel when subtasks don't touch the same files. Describe the task fully: scope, what to change, why, and how to verify it.",
  input: z.object({
    repo: z.string().min(1).max(4_096).optional().describe("Repository path on this host, or a configured repo alias from this bot's repository list (e.g. 'api', 'web'). Omit to use this bot's default working folder or primary repo."),
    task: z.string().min(1).max(20_000).describe("The full task for the worker."),
    title: z.string().max(80).optional().describe("Concise task title shown under 主对话 (e.g. '新流程 合入 release/test')."),
    branch: z.string().max(200).optional().describe("New branch name. Leave out to have one made from the task."),
    base: z.string().max(200).optional().describe("Branch to start from. Defaults to the base branch configured for this repository, else the repository's own."),
    work_id: z.string().max(40).optional().describe("The work item this is for. Leave out and a code change gets its own item."),
    replaces: z.string().max(200).optional().describe("A worker on the same item whose branch this one takes over from; that branch is dropped."),
    provider: z.string().max(100).optional().describe("Agent provider for the worker, such as claude or codex. Defaults to yours."),
    mode: z.enum(["branch", "in_place"]).optional().describe("branch (default): a fresh worktree on a new branch, for code changes. in_place: the project's own folder, to investigate and report without changing anything."),
  }),
  available: local,
  async run(args, { bot, agentId, host }) {
    const board = currentWorkBoard();
    const item = args.work_id && board ? await board.require(bot.id, args.work_id) : null;
    // Before anything starts: a worker the item has no room for would run untracked.
    if (item && args.mode !== "in_place" && (item.lanes ?? []).filter((lane) => isOpenLane(lane) && lane.worker !== args.replaces).length >= LANE_LIMITS.open) throw new Error(`That item already has ${LANE_LIMITS.open} branches under way. Finish or drop one first, or use another item.`);
    const memory = memoryFilePath(bot.id, MAIN_MEMORY);
    const context = item ? workerContext({ item, memoryPath: existsSync(memory) ? memory : null }) : undefined;
    const started = await startWorker(host.requirePaseo(), bot, agentId, { ...args, context });
    // The worker is already running, so a board that can't be written is reported, not thrown.
    if (board && (args.work_id || args.mode !== "in_place")) {
      const target = args.work_id ? { workId: args.work_id } : { title: args.title?.trim() || cleanSessionTitle(args.task, bot.name).slice(0, 120), goal: args.task.slice(0, 500) };
      const branch = args.mode === "in_place" ? undefined : { repo: started.repo, branch: started.branch, start: await startCommit(started.repo, started.base), ...(started.base ? { base: started.base } : {}), ...(args.replaces ? { replaces: args.replaces } : {}) };
      if (branch) await remember(started.workerId, args.task);
      await board.assign(bot.id, started.workerId, target, branch).catch((error: unknown) => console.error("paseo-bots: couldn't put a worker on the work board", error));
    }
    if (args.mode === "in_place") return `Started worker ${started.workerId} in ${started.repo}. Its findings will come to this chat when it finishes a turn.`;
    return `Started worker ${started.workerId} on branch ${started.branch} of ${started.repo}. Its result will come to this chat when it finishes a turn; you don't need to wait for it. The user can open it in Paseo to follow along.`;
  },
});

export const listWorkersTool = defineTool({
  name: "list_workers",
  description: "List your recent workers and continued child sessions: title, status, branch/folder and id.",
  input: z.object({ include_archived: z.boolean().optional() }),
  available: local,
  async run({ include_archived }, { bot, host }) {
    const paseo = host.requirePaseo();
    const workers = await listWorkers(paseo, bot.id, include_archived ?? false);
    const lines = workers.map((worker) => describe(worker, false));
    const seen = new Set(workers.map((worker) => worker.id));
    if (workerReports) {
      const watches = await workerReports.listWatches(bot.id).catch(() => []);
      for (const { agentId, origin } of watches) {
        if (seen.has(agentId)) continue;
        const agent = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent;
        if (!agent || (!include_archived && agent.archivedAt)) continue;
        const state = agent.archivedAt ? "archived" : agent.pendingPermissions?.length ? `${agent.status}, waiting for the user's approval in Paseo` : agent.status;
        lines.push(`- ${agent.title?.trim() || agentId} | ${state} | session (${origin.repo}) | id ${agent.id}`);
      }
    }
    return lines.length ? lines.join("\n") : "You have no workers or tracked child sessions.";
  },
});

export const listBotPermissionsTool = defineTool({
  name: "list_bot_permissions",
  description:
    "List the approval requests waiting for the user in your own sessions: your main chat, channel, routine and background chats, your workers (worktree and in-place), chats you asked of other bots, and sessions you continued. Each gives the session id and title, the tool, what it would do, and the request id. Use this, not Paseo's list_pending_permissions, which only lists sessions created as children of the calling session. Read-only: the user answers the requests in Paseo.",
  input: z.object({}),
  available: local,
  async run(_args, { bot, host }) {
    return formatBotPermissions(await listBotPermissions(host.requirePaseo(), bot.id, workerReports));
  },
});

export const checkWorkerTool = defineTool({
  name: "check_worker",
  description: "Read one of your workers' current state, its pull request link and its last reply. A long reply comes in parts: pass the offset named at the end of a part to read on.",
  input: z.object({ worker_id: z.string().min(1).max(200), offset: z.number().int().min(0).optional() }),
  available: local,
  async run({ worker_id, offset }, { bot, host }) {
    const worker = await workerSummary(host.requirePaseo(), bot.id, worker_id, offset);
    if (!worker) throw new Error("That isn't one of your workers.");
    return describe(worker, true);
  },
});

/** Keeps what a worker was told for whoever checks its work. */
async function remember(workerId: string, text: string): Promise<void> {
  await currentPipeline()?.instructions.add(workerId, text).catch((error: unknown) => console.error("paseo-bots: couldn't keep a worker's instructions", error));
}

/**
 * A follow-up for a busy worker waits in line behind its turn; one sent now would steer or replace it.
 * Behind other queued follow-ups it waits too, so they arrive in order.
 */
async function sendOrQueue(paseo: PaseoApi, workerId: string, busy: boolean, entry: { botId: string; chatId: string; message: string }): Promise<string | null> {
  const ahead = workerReports ? (await workerReports.queued(workerId)).length : 0;
  if (!busy && !ahead) return null;
  if (!workerReports) throw new Error("That worker is still working. Its result will come to this chat; send the follow-up after that.");
  const place = await workerReports.enqueue(workerId, entry);
  if (!busy) await workerReports.flushQueue(paseo, workerId);
  const why = busy ? "it's still working, so this goes to it as soon as its current turn ends" : "earlier follow-ups go first, one turn each";
  return `Queued for worker ${workerId}${place > 1 ? ` (${place} in line)` : ""}: ${why}. Don't send it again. Its result will come to this chat.`;
}

export const messageWorkerTool = defineTool({
  name: "message_worker",
  description: "Send one of your workers or tracked child sessions a follow-up on the task it has, such as review feedback or an answer to its question; an unrelated task goes to a new worker. If it's still working, the follow-up is queued and sent when its current turn ends, in order. The result comes back to this chat.",
  input: z.object({ worker_id: z.string().min(1).max(200), message: z.string().min(1).max(20_000) }),
  available: local,
  async run({ worker_id, message }, { bot, agentId, host }) {
    const paseo = host.requirePaseo();
    const entry = { botId: bot.id, chatId: agentId, message };
    const worker = await workerSummary(paseo, bot.id, worker_id);
    if (worker) {
      // Closing its work item archived it; it can go on while its folder is still there.
      if (worker.archived) {
        if (!existsSync(worker.cwd)) throw new Error("That worker's worktree is gone. Start a new one.");
        await (paseo.agents.ref(worker_id) as unknown as { unarchive(): Promise<void> }).unarchive();
      }
      await remember(worker_id, message);
      const queued = await sendOrQueue(paseo, worker_id, worker.status === "running" || worker.status === "initializing", entry);
      if (queued) return queued;
      await paseo.agents.ref(worker_id).send(message);
      await currentWorkBoard()?.resumed(bot.id, worker_id, "message_worker").catch((error: unknown) => console.error("paseo-bots: couldn't update the work board", error));
      return `Sent to worker ${worker_id}. Its result will come to this chat.`;
    }
    const watch = workerReports ? await workerReports.watchOf(worker_id) : null;
    if (!watch || watch.botId !== bot.id) throw new Error("That isn't one of your workers.");
    const agent = (await paseo.agents.ref(worker_id).refresh().catch(() => null))?.agent;
    if (!agent || agent.archivedAt) throw new Error("That session is archived.");
    const queued = await sendOrQueue(paseo, worker_id, agent.status === "running" || agent.status === "initializing", entry);
    if (queued) return queued;
    await paseo.agents.ref(worker_id).send(message);
    return `Sent to session ${worker_id}. Its result will come to this chat.`;
  },
});
