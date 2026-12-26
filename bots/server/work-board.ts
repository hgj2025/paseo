import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { isOpenWork, sortWork, WorkItemSchema, type WorkItem, type WorkStatus } from "../shared/work";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, readRegularText } from "./files";

const FileSchema = z.object({ version: z.literal(1), items: z.array(WorkItemSchema) });
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_OPEN = 100;
const KEEP_CLOSED = 100;
const MAX_LINKS = 20;

export interface WorkUpdate {
  title?: string;
  goal?: string;
  status?: WorkStatus;
  note?: string;
  link?: string;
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
    const text = await readRegularText(this.path(botId), MAX_BYTES);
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
        const closed = sortWork(items.filter((item) => !isOpenWork(item))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const drop = new Set(closed.slice(KEEP_CLOSED).map((item) => item.id));
        await atomicWrite(this.path(botId), JSON.stringify({ version: 1, items: items.filter((item) => !drop.has(item.id)) }, null, 2));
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
    return this.change(botId, (items) => entries.map((entry) => insert(items, entry.title, entry.goal ?? "")));
  }

  update(botId: string, id: string, patch: WorkUpdate): Promise<WorkItem> {
    return this.change(botId, (items) => {
      const item = find(items, id);
      // A closed or waiting item without a reason is no use to whoever reads the board next.
      const note = patch.note?.trim();
      if (patch.status === "done" && !note) throw new Error("Say in note how you verified it before marking it done.");
      if (patch.status === "waiting_user" && !note) throw new Error("Put the question for the user, and your recommendation, in note.");
      if (patch.title?.trim()) item.title = patch.title.trim();
      if (patch.goal !== undefined) item.goal = patch.goal.trim();
      if (patch.status) item.status = patch.status;
      if (note !== undefined) item.note = note;
      if (patch.link) addLink(item, patch.link);
      item.updatedAt = new Date().toISOString();
      return item;
    });
  }

  /** Rejects an unknown item before a worker is created for it. */
  async require(botId: string, id: string): Promise<WorkItem> {
    return find(await this.read(botId), id);
  }

  /** Records a worker on its item. Without an item, one is made, so no code change goes untracked. */
  assign(botId: string, workerId: string, target: { workId: string } | { title: string; goal: string }): Promise<WorkItem> {
    return this.change(botId, (items) => {
      const item = "workId" in target ? find(items, target.workId) : (items.find((entry) => entry.workers.includes(workerId)) ?? insert(items, target.title, target.goal));
      if (!item.workers.includes(workerId)) item.workers.push(workerId);
      item.status = "doing";
      item.updatedAt = new Date().toISOString();
      return item;
    });
  }

  /** A worker was sent more to do. */
  resumed(botId: string, workerId: string): Promise<void> {
    return this.change(botId, (items) => {
      const item = items.find((entry) => entry.workers.includes(workerId));
      if (!item || item.status === "doing") return;
      item.status = "doing";
      item.updatedAt = new Date().toISOString();
    });
  }

  /** A worker's turn ended: its result waits for the bot to check it. The bot, not the worker, calls it done. */
  reported(botId: string, workerId: string, result: { pullRequest: string | null }): Promise<WorkItem | null> {
    return this.change(botId, (items) => {
      const item = items.find((entry) => entry.workers.includes(workerId));
      if (!item) return null;
      if (result.pullRequest) addLink(item, result.pullRequest);
      if (item.status === "doing" || item.status === "todo") item.status = "review";
      item.updatedAt = new Date().toISOString();
      return item;
    });
  }
}

function find(items: WorkItem[], id: string): WorkItem {
  const item = items.find((entry) => entry.id === id);
  if (!item) throw new Error(`There's no work item ${id} on your board. Use list_work to see them.`);
  return item;
}

function insert(items: WorkItem[], title: string, goal: string): WorkItem {
  if (items.filter(isOpenWork).length >= MAX_OPEN) throw new Error(`The board already has ${MAX_OPEN} open items. Close some first.`);
  const now = new Date().toISOString();
  const item: WorkItem = { id: `w-${randomBytes(4).toString("hex")}`, title: title.trim(), goal: goal.trim(), status: "todo", note: "", workers: [], links: [], createdAt: now, updatedAt: now };
  items.push(item);
  return item;
}

function addLink(item: WorkItem, link: string): void {
  if (!item.links.includes(link)) item.links = [...item.links, link].slice(-MAX_LINKS);
}
