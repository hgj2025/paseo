import { z } from "zod";
import { listWorkers, startWorker, workerSummary, type WorkerSummary } from "../workers";
import { defineTool, type ToolCaller } from "./mcp";

// Coding work goes to workers: sessions in fresh git worktrees that push a
// branch and open a pull request. Their results come back to the asking chat.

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
    "Hand a coding task to a worker: a new coding session in a fresh git worktree of the repository, on its own branch. It makes the change, runs checks, pushes its branch and opens a pull request, and its result comes back to this chat. Use it for any change to code instead of editing the repository yourself. Describe the task fully: what to change, why, and how to verify it.",
  input: z.object({
    repo: z.string().min(1).max(4_096).describe("Absolute path of the repository on this host, or any folder inside it."),
    task: z.string().min(1).max(20_000).describe("The full task for the worker."),
    branch: z.string().max(200).optional().describe("New branch name. Leave out to have one made from the task."),
    base: z.string().max(200).optional().describe("Branch to start from. Defaults to the repository's base branch."),
    provider: z.string().max(100).optional().describe("Agent provider for the worker, such as claude or codex. Defaults to yours."),
    mode: z.enum(["branch", "in_place"]).optional().describe("branch (default): a fresh worktree on a new branch, for code changes. in_place: the project's own folder, to investigate and report without changing anything."),
  }),
  available: local,
  async run(args, { bot, agentId, host }) {
    const started = await startWorker(host.requirePaseo(), bot, agentId, args);
    if (args.mode === "in_place") return `Started worker ${started.workerId} in ${started.repo}. Its findings will come to this chat when it finishes a turn.`;
    return `Started worker ${started.workerId} on branch ${started.branch} of ${started.repo}. Its result will come to this chat when it finishes a turn; you don't need to wait for it. The user can open it in Paseo to follow along.`;
  },
});

export const listWorkersTool = defineTool({
  name: "list_workers",
  description: "List your recent workers: title, status, branch, folder and id.",
  input: z.object({ include_archived: z.boolean().optional() }),
  available: local,
  async run({ include_archived }, { bot, host }) {
    const workers = await listWorkers(host.requirePaseo(), bot.id, include_archived ?? false);
    return workers.length ? workers.map((worker) => describe(worker, false)).join("\n") : "You have no workers.";
  },
});

export const checkWorkerTool = defineTool({
  name: "check_worker",
  description: "Read one of your workers' current state, its pull request link and its last reply.",
  input: z.object({ worker_id: z.string().min(1).max(200) }),
  available: local,
  async run({ worker_id }, { bot, host }) {
    const worker = await workerSummary(host.requirePaseo(), bot.id, worker_id);
    if (!worker) throw new Error("That isn't one of your workers.");
    return describe(worker, true);
  },
});

export const messageWorkerTool = defineTool({
  name: "message_worker",
  description: "Send one of your idle workers a follow-up, such as review feedback or an answer to its question. The result comes back to this chat.",
  input: z.object({ worker_id: z.string().min(1).max(200), message: z.string().min(1).max(20_000) }),
  available: local,
  async run({ worker_id, message }, { bot, host }) {
    const paseo = host.requirePaseo();
    const worker = await workerSummary(paseo, bot.id, worker_id);
    if (!worker) throw new Error("That isn't one of your workers.");
    if (worker.archived) throw new Error("That worker is archived. Start a new one.");
    // Sending to a busy session would steer or replace its turn; wait for its report instead.
    if (worker.status === "running" || worker.status === "initializing") throw new Error("That worker is still working. Its result will come to this chat; send the follow-up after that.");
    await paseo.agents.ref(worker_id).send(message);
    return `Sent to worker ${worker_id}. Its result will come to this chat.`;
  },
});
