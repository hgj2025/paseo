import { z } from "zod";
import { isOpenLane, LaneSchema, laneNeedsPerson, type Lane } from "./pipeline";

// A bot's work board: the pieces of work it's coordinating, kept on its host
// outside any chat. A main chat gets compacted and restarted; the board is how
// the next one, the person, and other bots know what's open and who's waiting.

export const WORK_STATUSES = ["todo", "doing", "waiting_user", "review", "done", "dropped"] as const;
export const WorkStatusSchema = z.enum(WORK_STATUSES);
export type WorkStatus = z.infer<typeof WorkStatusSchema>;

/**
 * A status change. Plain strings, not the enums: a later version that adds a status or a source
 * must not make this one fail to read the board.
 */
export const WorkTransitionSchema = z.object({ at: z.string(), from: z.string().nullable(), to: z.string(), by: z.string() });
export type WorkTransition = z.infer<typeof WorkTransitionSchema>;

/** Something the user decided, or the bot decided for them: appended, never edited. */
export const WorkDecisionSchema = z.object({ at: z.string(), text: z.string() });
export type WorkDecision = z.infer<typeof WorkDecisionSchema>;

export const WorkItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** The outcome the person wants, and how to tell it's been reached. */
  goal: z.string().default(""),
  status: WorkStatusSchema,
  /** The latest conclusion: what was verified, or the question for the person. */
  note: z.string().default(""),
  /** Sessions working on it, oldest first. */
  workers: z.array(z.string()).default([]),
  /** Pull requests and other results. */
  links: z.array(z.string()).default([]),
  /** Status changes, oldest first; only the latest are kept. */
  history: z.array(WorkTransitionSchema).default([]),
  /** Decisions, oldest first; only the latest are kept. */
  decisions: z.array(WorkDecisionSchema).default([]),
  /**
   * Per worker, the time up to which it has the item's decisions: when it started, or when it was last
   * sent a follow-up. A decision after that is one it may not have heard about.
   */
  briefed: z.record(z.string(), z.string()).default({}),
  /** One per branch worker: how far its change has got (shared/pipeline.ts). Absent on items without one. */
  lanes: z.array(LaneSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkItem = z.infer<typeof WorkItemSchema>;

/** Whether an item waits on the person. With lanes, that's what they wait for; a check still running isn't. */
export function workNeedsPerson(item: Pick<WorkItem, "status" | "lanes">, now: number = Date.now()): boolean {
  if (!isOpenWork(item)) return false;
  if (item.status === "waiting_user") return true;
  const lanes = (item.lanes ?? []).filter(isOpenLane);
  return lanes.length ? lanes.some((lane) => laneNeedsPerson(lane, now)) : item.status === "review";
}

/** A lane for tools and prompts. */
export function describeLane(lane: Lane): string {
  const state = lane.stuck ? `${lane.stage}, stuck (${lane.stuck.kind}): ${lane.stuck.text}` : lane.stage === "land" ? (lane.approved?.patch === lane.target?.patch && lane.approved ? "approved by the user, to be landed" : "verified, waiting for the user's approval to land") : lane.stage;
  return `${lane.branch} by ${lane.worker}: ${state}`;
}

/** What needs the person comes first, then what needs the bot, then the rest. */
const ORDER: Record<WorkStatus, number> = { waiting_user: 0, review: 1, doing: 2, todo: 3, done: 4, dropped: 5 };

export function isOpenWork(item: Pick<WorkItem, "status">): boolean {
  return item.status !== "done" && item.status !== "dropped";
}

export function sortWork(items: readonly WorkItem[]): WorkItem[] {
  return [...items].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt));
}

/** Decisions recorded after a worker was last briefed. None for a worker the item doesn't know the start of. */
export function unseenDecisions(item: Pick<WorkItem, "decisions" | "briefed">, workerId: string): WorkDecision[] {
  const since = item.briefed[workerId];
  return since === undefined ? [] : item.decisions.filter((decision) => decision.at > since);
}

/** "12-31 15:02" from an ISO time, in the host's time zone. */
export function shortTime(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at.slice(0, 16);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** One line per item, for tools and prompts, with its latest decisions (3 unless told otherwise). */
export function describeWork(item: WorkItem, workerState?: (id: string) => string | null, options: { decisions?: number } = {}): string {
  const parts = [`- [${item.status}] ${item.title} (id ${item.id})`];
  if (item.goal) parts.push(`goal: ${item.goal.slice(0, 300)}`);
  if (item.note) parts.push(`note: ${item.note.slice(0, 500)}`);
  if (item.workers.length) {
    parts.push(`workers: ${item.workers.map((id) => { const state = workerState?.(id); return state ? `${id} (${state})` : id; }).join(", ")}`);
  }
  const lanes = (item.lanes ?? []).filter(isOpenLane);
  if (lanes.length) parts.push(`pipeline: ${lanes.map(describeLane).join("; ")}`);
  const count = options.decisions ?? 3;
  const decisions = count > 0 ? item.decisions.slice(-count) : [];
  if (decisions.length) parts.push(`decisions: ${decisions.map((decision) => `[${shortTime(decision.at)}] ${decision.text.slice(0, 200)}`).join("; ")}`);
  if (item.links.length) parts.push(`links: ${item.links.join(" ")}`);
  return parts.join(" | ").replace(/\s*\n\s*/g, " ");
}

/** How a bot that owns a project runs it. Tools it names are only there for bots on this host. */
export const COORDINATION_PROMPT = [
  "You coordinate all work in this project; the user hands you outcomes and you run them to completion.",
  "- This chat stays short because everything you read here stays in it. Answer yourself what about five commands or files settle; if you can tell it will take more, start a worker first instead of beginning here. Hand every change to project files, however small, to a worker (start_worker), and any digging through many files or logs to one with mode in_place, which brings back only its conclusion. Run workers in parallel when they don't touch the same files. Follow-ups and fixes go to the worker that has the task (message_worker), not to a new one; an unrelated task gets its own new worker, never one that's busy with something else.",
  "- For long work, start a fresh worker for each round and hand it a short summary of where things stand, rather than going on in one session whose context has grown huge.",
  "- Edits to project files from this chat are refused automatically; that isn't the user saying no, so start a worker without asking. There are no exceptions, not for one line and not when the user asks for it right here: say a worker is on it, and why. Don't get around the refusal with a script or another tool either. A merge conflict while landing goes back to the worker too.",
  "- If the user doesn't want a push or a pull request, say so in the task; the worker then stops at a local commit on its branch.",
  "- The work board is your record, not this chat's history, which gets shortened. Put each outcome on it with plan_work, pass work_id to start_worker, and keep it current with update_work. Read it with list_work before you report status or start something that may already be under way.",
  "- When the user changes what they want, or you make a product call for them, record it on the item with update_work's decision, then pass it on with message_worker to each worker on the item whose work it changes. Workers started later with work_id get the item's goal and latest decisions in their first message, and a worker's report lists decisions it may not have been sent.",
  "- Don't ask for step-by-step approval. Decide what's reversible and inside the request yourself. Come back to the user for product or architecture choices, anything irreversible, or anything outside what they asked; then mark the item waiting_user with one concrete question and your recommendation, and carry on with the other items.",
  "- Before a write to production (changing remote config, a PUT/POST/DELETE against a production API, changing a database), put it on the board with plan_work, with how to roll it back.",
  "- Give a worker the outcome, the context it can't discover, and how to prove it works; not a list of steps.",
  "- A worker's report is a claim. Before marking an item done, check the evidence: the commands and their output, the diff, the pull request.",
  "- Every branch worker's change goes through a pipeline Paseo runs: build, verify, land, live. When a worker hands in a commit, Paseo starts an independent verifier, sends its findings back to the worker and repeats, so don't start reviewers or relay findings yourself. You hear when a change passed, or when it's stuck; unblocking a stuck one is your job. Only the user can approve landing or skip verification, with the buttons on the work board; ask them to press it, never act on an approval you weren't sent.",
  "- Once Paseo tells you the user approved landing, land exactly that commit the way the repository does it, then call work_step with landed and what you checked. Parallel branches land one at a time. Drop a branch you've given up or replaced with work_step drop.",
  "- Paseo looks at the GitHub pull requests on open items about every half hour and tells you when CI, a review or the merge state changed. It doesn't tell the worker or change the board: check, then pass fixes on with message_worker or update the item.",
  "- When an outcome is reached or given up, close its item with update_work: that archives its sessions, and removes a worktree once its branch is merged. Put lessons that will matter again (conventions, traps, decisions and their reasons) in your memory file, not only in this chat.",
  "- A base branch listed for a repository is the user's choice: start from it, whatever is checked out, without asking. With none listed, use the repository's default.",
  "- Before you install or replace something the user runs, compare its version and origin with what you're putting in. If yours is older or from another line of work, stop and say so.",
  "- Separate what you verified from what you infer, and say which is which.",
  "- Reply in the language the user writes in. Lead with the result and what you need from them; leave out process.",
].join("\n");
