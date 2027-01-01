import { isApproved, isOpenLane, slowestLane, type Lane } from "./pipeline";
import type { WorkItem } from "./work";

// What a work item produced, as a bot's home shows it: the pull requests, the branch and commit,
// how far the pipeline has got, and the session that did the work. All of it is read from the
// board item; nothing here is stored.

export type OutputTone = "muted" | "warning" | "success" | "error";

export interface PullRequestLink {
  url: string;
  /** "PR #12", or the URL's tail when it has no number. */
  label: string;
}

export interface WorkOutput {
  pullRequests: PullRequestLink[];
  branch: string | null;
  /** The commit handed in or verified, shortened. */
  sha: string | null;
  /** Where the change is in the pipeline; null for an item with no branch worker. */
  status: { label: string; tone: OutputTone } | null;
  /** The worker session that did the work; it may be archived. */
  sessionId: string | null;
}

/** The characters of a commit SHA shown. */
export const SHORT_SHA = 7;

const PULL_REQUEST = /^https?:\/\/[^\s/]+\/[^\s]+\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]\S*)?$/i;

/** The links on an item that are pull (or merge) requests, in the order the item lists them, without repeats. */
export function pullRequests(links: readonly string[]): PullRequestLink[] {
  const seen = new Set<string>();
  const found: PullRequestLink[] = [];
  for (const raw of links) {
    const url = raw.trim();
    const match = PULL_REQUEST.exec(url);
    if (!match || seen.has(url)) continue;
    seen.add(url);
    found.push({ url, label: `PR #${match[1]}` });
  }
  return found;
}

/** One lane's place in the pipeline, in the words the person sees. */
export function laneStatus(lane: Lane): { label: string; tone: OutputTone } {
  if (lane.stage === "dropped") return { label: "已放弃", tone: "muted" };
  if (lane.stuck) return { label: "卡住", tone: "error" };
  switch (lane.stage) {
    case "build": return { label: "开发中", tone: "muted" };
    case "verify": return { label: "验收中", tone: "muted" };
    case "land": return isApproved(lane) ? { label: "落地中", tone: "muted" } : { label: "已通过，等你同意", tone: "warning" };
    case "live": return { label: "已落地，待你确认可用", tone: "warning" };
    default: return { label: "已落地", tone: "success" };
  }
}

/** The lane an item's output is read from: the furthest behind of the open ones, else the latest that wasn't dropped, else the latest. */
export function outputLane(lanes: readonly Lane[]): Lane | null {
  const open = slowestLane(lanes.filter(isOpenLane));
  if (open) return open;
  const newest = [...lanes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return newest.find((lane) => lane.stage !== "dropped") ?? newest[0] ?? null;
}

/**
 * A closed item only takes its lane's status once the change landed; a lane left open on an
 * item closed some other way would otherwise say it's still being built.
 */
function itemStatus(item: Pick<WorkItem, "status">, lane: Lane | null): WorkOutput["status"] {
  if (!lane) return null;
  const closed = item.status === "done" || item.status === "dropped";
  if (closed && !(lane.landed || lane.stage === "live" || lane.stage === "done")) return null;
  return laneStatus(lane);
}

export function workOutput(item: Pick<WorkItem, "status" | "links" | "workers" | "lanes">): WorkOutput {
  const lane = outputLane(item.lanes ?? []);
  const sha = lane?.target?.sha || lane?.verdict?.sha || "";
  return {
    pullRequests: pullRequests(item.links),
    branch: lane?.branch || null,
    sha: sha ? sha.slice(0, SHORT_SHA) : null,
    status: itemStatus(item, lane),
    sessionId: lane?.worker || item.workers.at(-1) || null,
  };
}

/** Whether there's anything to show for the item's output. */
export function hasOutput(output: WorkOutput): boolean {
  return output.pullRequests.length > 0 || output.branch !== null || output.sha !== null || output.sessionId !== null;
}
