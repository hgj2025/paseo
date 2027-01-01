import { workNeedsPerson, type WorkItem } from "./work";

// How a bot's home lays out its work board, after Orca: what needs the person, what's under
// way, what's planned, what has gone quiet, and what's closed.

/** Open work untouched for this long counts as stalled. */
export const STALE_WORK_MS = 3 * 24 * 60 * 60 * 1000;
/** Closed items shown before "show n more". */
export const CLOSED_PREVIEW = 5;

export interface WorkGroups {
  needsYou: WorkItem[];
  doing: WorkItem[];
  todo: WorkItem[];
  stale: WorkItem[];
  closed: WorkItem[];
}

/** Every item lands in exactly one group, newest first within it. A question for the person never goes stale. */
export function groupWork(items: readonly WorkItem[], now: number = Date.now()): WorkGroups {
  const groups: WorkGroups = { needsYou: [], doing: [], todo: [], stale: [], closed: [] };
  const newest = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const item of newest) {
    if (workNeedsPerson(item, now)) groups.needsYou.push(item);
    else if (item.status === "done" || item.status === "dropped") groups.closed.push(item);
    else if (now - (Date.parse(item.updatedAt) || 0) > STALE_WORK_MS) groups.stale.push(item);
    else if (item.status === "doing" || item.status === "review") groups.doing.push(item);
    else groups.todo.push(item);
  }
  return groups;
}

/** Where pressing a work item goes: its latest worker, except a question for the person, which is answered in the main chat. */
export function workItemTarget(item: Pick<WorkItem, "status" | "workers">): { kind: "agent"; id: string } | { kind: "main" } {
  const worker = item.workers.at(-1);
  return item.status !== "waiting_user" && worker ? { kind: "agent", id: worker } : { kind: "main" };
}
