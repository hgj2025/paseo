import { BOT_LABEL } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { WORKER_LABEL } from "../shared/workers";

// Which bot lists an agent update makes stale. The host sends several agent updates a second
// while anything runs; most only move timestamps or usage. Refetching every list on each one
// queued thousands of agent list requests a minute and stalled the daemon, so an update only
// marks the lists of the bot it belongs to, only when something those lists show changed,
// and marked lists are refetched together at most once per `minGapMs`.

/** What an agent update carries that the lists read. */
export interface ObservedAgent {
  id: string;
  status?: string;
  title?: string | null;
  archivedAt?: string | null;
  cwd?: string;
  labels?: Record<string, string>;
  pendingPermissions?: readonly unknown[] | null;
}

/** Lists to refetch: a bot's chat list, a bot's managed sessions, or the all-bots sidebar list. */
export interface StaleLists {
  /** Bot ids whose chat lists changed; "*" for every bot. */
  chats: ReadonlySet<string>;
  /** Bot ids whose managed sessions changed; "*" for every bot. */
  managed: ReadonlySet<string>;
  /** The sidebar's all-bots session list and summaries. */
  all: boolean;
}

export interface ChatInvalidationOptions {
  refetch(stale: StaleLists): void;
  /** Wait after the first change, so a burst lands in one refetch. */
  delayMs?: number;
  /** Least time between two refetches. */
  minGapMs?: number;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

const ANY = "*";

export class ChatInvalidation {
  private readonly chats = new Set<string>();
  private readonly managed = new Set<string>();
  private all = false;
  private timer: unknown = null;
  private lastFlush = Number.NEGATIVE_INFINITY;
  /** Per agent: what the lists last saw of it, and which lists it belongs to. */
  private readonly seen = new Map<string, { chat: string; managed: string; chatsOf: string | null; managedOf: string[]; main: boolean }>();
  private readonly delayMs: number;
  private readonly minGapMs: number;
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;

  constructor(private readonly options: ChatInvalidationOptions) {
    this.delayMs = options.delayMs ?? 500;
    this.minGapMs = options.minGapMs ?? 3_000;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  /** An agent was created or changed. `activityAt` is the chat list's activity time for it. */
  upsert(agent: ObservedAgent, activityAt: string): void {
    const labels = agent.labels ?? {};
    const permissions = agent.pendingPermissions?.length ?? 0;
    const base = [agent.status ?? "", agent.title ?? "", agent.archivedAt ?? "", permissions];
    const chat = JSON.stringify([...base, activityAt]);
    const managed = JSON.stringify([...base, agent.cwd ?? ""]);
    const chatsOf = labels[BOT_LABEL] ?? null;
    const managedOf = [labels[WORKER_LABEL], labels[ASKED_BY_LABEL]].filter((id): id is string => !!id);
    const main = !!chatsOf && labels[MAIN_CHAT_LABEL] === "true";
    const previous = this.seen.get(agent.id);
    this.seen.set(agent.id, { chat, managed, chatsOf, managedOf, main });
    let changed = false;
    if (chatsOf && previous?.chat !== chat) {
      this.chats.add(chatsOf);
      // The sidebar row shows the main chat's activity, approvals and errors.
      if (main) this.all = true;
      changed = true;
    }
    if (managedOf.length > 0 && previous?.managed !== managed) {
      for (const id of managedOf) this.managed.add(id);
      this.all = true;
      changed = true;
    }
    if (changed) this.schedule();
  }

  /** An agent was deleted. One never seen may have been in any list. */
  remove(agentId: string): void {
    const previous = this.seen.get(agentId);
    this.seen.delete(agentId);
    if (!previous) {
      this.chats.add(ANY);
      this.managed.add(ANY);
      this.all = true;
    } else {
      if (!previous.chatsOf && previous.managedOf.length === 0) return;
      if (previous.chatsOf) this.chats.add(previous.chatsOf);
      for (const id of previous.managedOf) this.managed.add(id);
      if (previous.managedOf.length > 0 || previous.main) this.all = true;
    }
    this.schedule();
  }

  dispose(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.timer !== null) return;
    const wait = Math.max(this.delayMs, this.lastFlush + this.minGapMs - this.now());
    this.timer = this.setTimer(() => this.flush(), wait);
  }

  private flush(): void {
    this.timer = null;
    this.lastFlush = this.now();
    const stale: StaleLists = { chats: new Set(this.chats), managed: new Set(this.managed), all: this.all };
    this.chats.clear();
    this.managed.clear();
    this.all = false;
    if (stale.chats.size === 0 && stale.managed.size === 0 && !stale.all) return;
    this.options.refetch(stale);
  }
}

/** Whether a bot's list query key (`["paseo-bots", kind, host, botId]`) is among the stale bot ids. */
export function staleFor(ids: ReadonlySet<string>, queryKey: readonly unknown[]): boolean {
  return ids.has(ANY) || (typeof queryKey[3] === "string" && ids.has(queryKey[3]));
}
