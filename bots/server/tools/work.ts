import { z } from "zod";
import { describeWork, isOpenWork, WorkStatusSchema, type WorkItem } from "../../shared/work";
import { isInPlaceWorker } from "../../shared/workers";
import { tidyWork } from "../tidy";
import type { Pipeline } from "../pipeline";
import type { WorkBoard } from "../work-board";
import { listWorkers } from "../workers";
import { defineTool, type ToolCaller } from "./mcp";

let workBoard: WorkBoard | null = null;
let pipeline: Pipeline | null = null;

export function setPipeline(next: Pipeline | null): void {
  pipeline = next;
}

export function currentPipeline(): Pipeline | null {
  return pipeline;
}

export function setWorkBoard(next: WorkBoard | null): void {
  workBoard = next;
}

export function currentWorkBoard(): WorkBoard | null {
  return workBoard;
}

function requireBoard(): WorkBoard {
  if (!workBoard) throw new Error("The work board isn't available yet. Try again shortly.");
  return workBoard;
}

const local = ({ bot }: ToolCaller) => !bot.hostId;

export const planWorkTool = defineTool({
  name: "plan_work",
  description: "Put outcomes on your work board, so they're tracked across chats until done. One item per outcome the user would recognise, not per step.",
  input: z.object({
    items: z.array(z.object({
      title: z.string().trim().min(1).max(120).describe("The outcome, in the user's language."),
      goal: z.string().max(2_000).optional().describe("What the user wants and how you'll know it's reached."),
    })).min(1).max(20),
  }),
  available: local,
  async run({ items }, { bot }) {
    return (await requireBoard().add(bot.id, items)).map((item) => describeWork(item)).join("\n");
  },
});

export const updateWorkTool = defineTool({
  name: "update_work",
  description: "Update a work item. done needs a note saying how it was verified, and puts the item's sessions away; waiting_user needs a note with the question and your recommendation. decision records what the user decided, or what you decided for them, on the item; it isn't sent to its workers by itself.",
  input: z.object({
    id: z.string().min(1).max(40),
    status: WorkStatusSchema.optional(),
    note: z.string().max(2_000).optional().describe("The latest conclusion. Replaces the previous note."),
    title: z.string().max(120).optional(),
    goal: z.string().max(2_000).optional(),
    link: z.string().max(500).optional().describe("A pull request or other result to add."),
    decision: z.string().max(500).optional().describe("A changed requirement or a product call, in a sentence or two. Added to the item's decisions; earlier ones stay."),
  }),
  available: local,
  async run({ id, ...patch }, { bot, host }) {
    const board = requireBoard();
    const item = await board.update(bot.id, id, patch);
    if (patch.decision?.trim() && isOpenWork(item) && item.workers.length) {
      const untold = await liveWorkers(host.requirePaseo(), bot.id, item.workers).catch(() => []);
      if (untold.length) return [describeWork(item), `Decision recorded. Workers on this item that haven't been sent it: ${untold.join(", ")}. Pass it on with message_worker to those whose work it changes.`].join("\n");
    }
    if (!patch.status || isOpenWork(item) || !item.workers.length) return describeWork(item);
    // The item is already closed, so a session that can't be put away is reported, not thrown.
    const tidied = await tidyWork(host.requirePaseo(), bot, board).catch((error: unknown) => {
      console.error("paseo-bots: couldn't put finished work away", error);
      return null;
    });
    const lines = [
      ...(tidied?.archived.length ? [`Archived sessions: ${tidied.archived.join(", ")}.`] : []),
      ...(tidied?.removed.length ? [`Removed merged worktrees: ${tidied.removed.join(", ")}.`] : []),
      ...(tidied?.kept.length ? [`Kept worktrees that aren't merged yet or have uncommitted files; they're checked again later: ${tidied.kept.join(", ")}.`] : []),
    ];
    return [describeWork(item), ...lines].join("\n");
  },
});

export const listWorkTool = defineTool({
  name: "list_work",
  description: "Read your work board with each worker's live state. With all_bots, read the open work of every bot on this host, for a status across projects.",
  input: z.object({ include_closed: z.boolean().optional(), all_bots: z.boolean().optional() }),
  available: local,
  async run({ include_closed, all_bots }, { bot, host }) {
    if (all_bots && bot.contactBots === "off") throw new Error("This bot isn't allowed to contact other bots, so it can only read its own board.");
    const board = requireBoard();
    const paseo = host.requirePaseo();
    const bots = all_bots ? (await host.bots()).filter((entry) => !entry.archived && !entry.hostId) : [bot];
    const sections = await Promise.all(bots.map(async (entry) => {
      const items = await board.list(entry.id, include_closed ?? false);
      const states = items.some((item) => item.workers.length) ? await workerStates(paseo, entry.id) : new Map<string, string>();
      const body = items.length ? items.map((item: WorkItem) => describeWork(item, (id) => states.get(id) ?? null)).join("\n") : "No open work.";
      return all_bots ? `## ${entry.name} (id ${entry.id})\n${body}` : body;
    }));
    return sections.join("\n\n");
  },
});

export const workStepTool = defineTool({
  name: "work_step",
  description: "Act on one branch in a work item's pipeline. submit: hand its committed work in for verification, when a stuck worker didn't. landed: say you landed it, once the user approved. drop: take a branch you gave up or replaced off the item. Approving a landing and skipping verification are the user's, on the work board.",
  input: z.object({
    work_id: z.string().min(1).max(40),
    worker_id: z.string().min(1).max(200),
    action: z.enum(["submit", "landed", "drop"]),
    note: z.string().trim().min(1).max(300).describe("For landed, where it landed and what you checked; otherwise why."),
  }),
  available: local,
  async run({ work_id, worker_id, action, note }, { bot, agentId, host }) {
    if (!pipeline) throw new Error("The pipeline isn't available yet. Try again shortly.");
    return pipeline.step(host.requirePaseo(), { botId: bot.id, chatId: agentId, workId: work_id, workerId: worker_id, action, note });
  },
});

/** Of these workers, the ones that can still take a follow-up: not archived, and not read-only. */
async function liveWorkers(paseo: Parameters<typeof listWorkers>[0], botId: string, ids: readonly string[]): Promise<string[]> {
  const workers = await listWorkers(paseo, botId, true);
  return workers.filter((worker) => ids.includes(worker.id) && !worker.archived && !isInPlaceWorker({ branch: worker.branch ?? "" })).map((worker) => worker.id);
}

async function workerStates(paseo: Parameters<typeof listWorkers>[0], botId: string): Promise<Map<string, string>> {
  const workers = await listWorkers(paseo, botId, true).catch(() => []);
  return new Map(workers.map((worker) => [worker.id, worker.archived ? "archived" : worker.waitingForPermission ? "waiting for the user's approval" : worker.status]));
}
