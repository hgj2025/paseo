import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { isOpenLane, LANE_LIMITS, newLane, resumeLane, setStuck, type Lane, type StuckKind } from "../shared/pipeline";
import { describeLane, isOpenWork, sortWork, WorkItemSchema, type WorkItem, type WorkStatus } from "../shared/work";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, readRegularText } from "./files";

const FileSchema = z.object({ version: z.literal(1), items: z.array(WorkItemSchema) });

/**
 * What the board holds at most. With every field full of three-byte characters, a board at these
 * limits still fits in `bytes`, the read limit (tests/work.test.ts checks it). change() refuses a
 * write past it anyway, since a file read() rejects would lock the bot out of its board.
 * Versions before 2026-12-31 read at most 2 MB; real boards are a few tens of KB.
 */
export const WORK_LIMITS = {
  bytes: 16 * 1024 * 1024,
  open: 100,
  closed: 50,
  titleChars: 120,
  goalChars: 2_000,
  noteChars: 2_000,
  links: 10,
  linkChars: 500,
  workers: 30,
  decisions: { open: 10, closed: 3 },
  decisionChars: 500,
  history: { open: 30, closed: 10 },
} as const;
const L = WORK_LIMITS;

/** Who changed a status, as recorded in an item's history. */
export type WorkChangeSource = "plan_work" | "update_work" | "start_worker" | "worker_report" | "message_worker" | "queued_follow_up" | "pipeline" | "user";

export interface WorkUpdate {
  title?: string;
  goal?: string;
  status?: WorkStatus;
  note?: string;
  link?: string;
  /** Appended to the item's decisions. */
  decision?: string;
}

/** Each bot's work items, one file per bot, on the host the bot runs on. */
export class WorkBoard {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly directory: () => string = () => join(pluginDataPath(), "work")) {}

  private path(botId: string): string {
    if (!/^[\w-]{1,200}$/.test(botId)) throw new Error("Invalid bot id.");
    return join(this.directory(), `${botId}.json`);
  }

  private async read(botId: string): Promise<WorkItem[]> {
    const text = await readRegularText(this.path(botId), L.bytes);
    if (text === null) return [];
    try {
      return FileSchema.parse(JSON.parse(text)).items;
    } catch (error) {
      throw new Error("Couldn't read the work board. The existing file was kept intact.", { cause: error });
    }
  }

  private change<T>(botId: string, edit: (items: WorkItem[]) => T): Promise<T> {
    const run = async () => {
      const items = await this.read(botId);
      const before = JSON.stringify(items);
      const result = edit(items);
      if (JSON.stringify(items) !== before) {
        const text = serializeBoard(items);
        // A file past the read limit can't be opened again, and every later change would fail with it.
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes > L.bytes) {
          throw new Error(`Not saved: this change would make the work board ${Math.ceil(bytes / 1024)} KB, over the ${L.bytes / 1024} KB it can be read back at. Close or drop finished items, or shorten long notes and goals, then try again.`);
        }
        await atomicWrite(this.path(botId), text);
      }
      return result;
    };
    const next = (this.queues.get(botId) ?? Promise.resolve()).then(run);
    this.queues.set(botId, next.catch(() => {}));
    return next;
  }

  async list(botId: string, includeClosed = false): Promise<WorkItem[]> {
    const items = await this.read(botId);
    return sortWork(includeClosed ? items : items.filter(isOpenWork));
  }

  add(botId: string, entries: readonly { title: string; goal?: string }[]): Promise<WorkItem[]> {
    return this.change(botId, (items) => entries.map((entry) => insert(items, entry.title, entry.goal ?? "", "plan_work")));
  }

  update(botId: string, id: string, patch: WorkUpdate): Promise<WorkItem> {
    return this.change(botId, (items) => {
      const item = find(items, id);
      // A closed or waiting item without a reason is no use to whoever reads the board next.
      const note = patch.note?.trim();
      if (patch.status === "done" && !note) throw new Error("Say in note how you verified it before marking it done.");
      if (patch.status === "waiting_user" && !note) throw new Error("Put the question for the user, and your recommendation, in note.");
      const now = new Date().toISOString();
      if (patch.status === "done") {
        const held = (item.lanes ?? []).filter(isOpenLane);
        if (held.length) throw new Error(`Not done yet. These changes aren't through the pipeline: ${held.map(describeLane).join("; ")}. Unblock them, or drop a branch that's no longer wanted with work_step; approving a landing, skipping verification and confirming a landed change works are the user's, on the work board.`);
      }
      // Closing an item settles what's left of its lanes.
      if (patch.status === "done" || patch.status === "dropped") {
        for (const lane of (item.lanes ?? []).filter(isOpenLane)) Object.assign(lane, { stage: patch.status, stuck: null, verifier: null, updatedAt: now });
      }
      if (patch.title?.trim()) item.title = patch.title.trim().slice(0, L.titleChars);
      if (patch.goal !== undefined) item.goal = patch.goal.trim().slice(0, L.goalChars);
      if (patch.status) setStatus(item, patch.status, "update_work", now);
      if (note !== undefined) item.note = note.slice(0, L.noteChars);
      if (patch.link) addLink(item, patch.link);
      const decision = patch.decision?.trim();
      if (decision) item.decisions = [...item.decisions, { at: now, text: decision.slice(0, L.decisionChars) }].slice(-L.decisions.open);
      item.updatedAt = now;
      return item;
    });
  }

  /** Rejects an unknown item before a worker is created for it. */
  async require(botId: string, id: string): Promise<WorkItem> {
    return find(await this.read(botId), id);
  }

  /** Records a worker on its item. Without an item, one is made, so no code change goes untracked. */
  assign(botId: string, workerId: string, target: { workId: string } | { title: string; goal: string }, branch?: { repo: string; branch: string; base?: string; start?: string; replaces?: string }): Promise<WorkItem> {
    return this.change(botId, (items) => {
      const now = new Date().toISOString();
      const item = "workId" in target ? find(items, target.workId) : (items.find((entry) => entry.workers.includes(workerId)) ?? insert(items, target.title, target.goal, "start_worker"));
      if (!item.workers.includes(workerId)) {
        item.workers.push(workerId);
        // Its first message carries the decisions so far.
        item.briefed[workerId] = now;
      }
      if (branch) {
        const lanes = (item.lanes ??= []);
        for (const lane of lanes) if (lane.worker === branch.replaces && isOpenLane(lane)) Object.assign(lane, { stage: "dropped", stuck: null, verifier: null, updatedAt: now });
        if (lanes.filter(isOpenLane).length >= LANE_LIMITS.open) throw new Error(`This item already has ${LANE_LIMITS.open} branches under way. Finish or drop one first, or use another item.`);
        if (!lanes.some((lane) => lane.worker === workerId)) lanes.push(newLane({ worker: workerId, ...branch }, now));
      }
      setStatus(item, "doing", "start_worker", now);
      item.updatedAt = now;
      return item;
    });
  }

  /**
   * A worker was sent more to do. A follow-up counts as passing on the decisions recorded before it was written,
   * since that's how the bot is told to pass them on.
   */
  resumed(botId: string, workerId: string, by: "message_worker" | "queued_follow_up" = "message_worker", writtenAt = new Date().toISOString()): Promise<void> {
    return this.change(botId, (items) => {
      const item = items.find((entry) => entry.workers.includes(workerId));
      if (!item) return;
      const since = item.briefed[workerId];
      if (since === undefined || since < writtenAt) item.briefed[workerId] = writtenAt;
      const lane = item.lanes?.find((entry) => entry.worker === workerId);
      if (lane) resumeLane(lane, new Date().toISOString());
      if (item.status === "doing") return;
      const now = new Date().toISOString();
      setStatus(item, "doing", by, now);
      item.updatedAt = now;
    });
  }

  /** A worker's turn ended: its result waits for the bot to check it. The bot, not the worker, calls it done. */
  reported(botId: string, workerId: string, result: { pullRequest: string | null }): Promise<WorkItem | null> {
    return this.change(botId, (items) => {
      const item = items.find((entry) => entry.workers.includes(workerId));
      if (!item) return null;
      const now = new Date().toISOString();
      if (result.pullRequest) addLink(item, result.pullRequest);
      // A lane's stage says how far the change is; the pipeline moves it.
      if (!item.lanes?.some((lane) => lane.worker === workerId && isOpenLane(lane)) && (item.status === "doing" || item.status === "todo")) setStatus(item, "review", "worker_report", now);
      item.updatedAt = now;
      return item;
    });
  }

  /** The open lane a session works on, as its author or its current verifier. */
  async laneOf(botId: string, agentId: string): Promise<{ item: WorkItem; lane: Lane; role: "worker" | "verifier" } | null> {
    for (const item of (await this.read(botId)).filter(isOpenWork)) {
      for (const lane of (item.lanes ?? []).filter(isOpenLane)) {
        if (lane.worker === agentId) return { item, lane, role: "worker" };
        if (lane.verifier === agentId) return { item, lane, role: "verifier" };
      }
    }
    return null;
  }

  /** Moves a worker's lane and brings the item's status along. Null when the lane is gone or finished. */
  moveLane<T>(botId: string, workerId: string, by: "pipeline" | "user", move: (lane: Lane, now: string) => T): Promise<{ item: WorkItem; lane: Lane; result: T } | null> {
    return this.change(botId, (items) => {
      const item = items.find((entry) => isOpenWork(entry) && entry.lanes?.some((lane) => lane.worker === workerId && isOpenLane(lane)));
      const lane = item?.lanes?.find((entry) => entry.worker === workerId && isOpenLane(entry));
      if (!item || !lane) return null;
      const now = new Date().toISOString();
      const result = move(lane, now);
      followLanes(item, by, now);
      item.updatedAt = now;
      return structuredClone({ item, lane, result });
    });
  }

  /** Marks a lane as needing someone: first the bot, later the person. */
  stick(botId: string, workerId: string, kind: StuckKind, text: string) {
    return this.moveLane(botId, workerId, "pipeline", (lane, now) => setStuck(lane, kind, text, now));
  }
}

/** The item's status as its lanes put it, for the sidebar and older clients. A question the bot put to the person stays. */
function followLanes(item: WorkItem, by: WorkChangeSource, now: string): void {
  if (item.status === "waiting_user") return;
  const lanes = (item.lanes ?? []).filter(isOpenLane);
  if (!lanes.length) setStatus(item, "review", by, now);
  else setStatus(item, lanes.some((lane) => !lane.stuck && (lane.stage === "build" || lane.stage === "verify")) ? "doing" : "review", by, now);
}

function find(items: WorkItem[], id: string): WorkItem {
  const item = items.find((entry) => entry.id === id);
  if (!item) throw new Error(`There's no work item ${id} on your board. Use list_work to see them.`);
  return item;
}

function insert(items: WorkItem[], title: string, goal: string, by: WorkChangeSource): WorkItem {
  if (items.filter(isOpenWork).length >= L.open) throw new Error(`The board already has ${L.open} open items. Close some first.`);
  const now = new Date().toISOString();
  const item: WorkItem = {
    id: `w-${randomBytes(4).toString("hex")}`, title: title.trim().slice(0, L.titleChars), goal: goal.trim().slice(0, L.goalChars), status: "todo", note: "",
    workers: [], links: [], history: [{ at: now, from: null, to: "todo", by }], decisions: [], briefed: {}, createdAt: now, updatedAt: now,
  };
  items.push(item);
  return item;
}

/** Changes the status and records it, if it changed. */
function setStatus(item: WorkItem, to: WorkStatus, by: WorkChangeSource, at: string): void {
  if (item.status === to) return;
  item.history = [...item.history, { at, from: item.status, to, by }].slice(-L.history.open);
  item.status = to;
}

function addLink(item: WorkItem, link: string): void {
  // A cut-off URL is no use, so one past the limit isn't kept.
  if (link.length > L.linkChars || item.links.includes(link)) return;
  item.links = [...item.links, link].slice(-L.links);
}

/** Open lanes, then the latest finished ones up to the limit, in the order they started. */
function keptLanes(lanes: readonly Lane[], open: boolean): Lane[] {
  const finished = lanes.filter((lane) => !isOpenLane(lane));
  const room = Math.max(0, (open ? LANE_LIMITS.open : LANE_LIMITS.closed) - (lanes.length - finished.length));
  const keep = new Set(room ? finished.slice(-room) : []);
  return lanes.filter((lane) => isOpenLane(lane) || keep.has(lane));
}

/**
 * The file as written: the closed items kept, and each item held to its limits. Older items and
 * entries go first; an item's oldest workers only once it has had more than the limit.
 */
export function serializeBoard(items: readonly WorkItem[]): string {
  const closed = items.filter((item) => !isOpenWork(item)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const drop = new Set(closed.slice(L.closed).map((item) => item.id));
  const kept = items.filter((item) => !drop.has(item.id)).map((item) => {
    const open = isOpenWork(item);
    const workers = item.workers.slice(-L.workers);
    const briefed = Object.fromEntries(Object.entries(item.briefed).filter(([id]) => workers.includes(id)));
    return {
      ...item,
      workers,
      links: item.links.slice(-L.links),
      history: item.history.slice(-(open ? L.history.open : L.history.closed)),
      decisions: item.decisions.slice(-(open ? L.decisions.open : L.decisions.closed)),
      briefed,
      ...(item.lanes ? { lanes: keptLanes(item.lanes, open) } : {}),
    };
  });
  return JSON.stringify({ version: 1, items: kept }, null, 2);
}
