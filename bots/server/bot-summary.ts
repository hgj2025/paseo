import { BOT_LABEL, type Bot } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import type { BotSummary, ManagedSessionSummary } from "../shared/rpc";
import { slowestLane } from "../shared/pipeline";
import { isOpenWork, workNeedsPerson, type WorkItem } from "../shared/work";
import type { PaseoApi } from "./paseo";
import type { WorkBoard } from "./work-board";
import { pickActive, type ActiveAgents } from "./workers";

// The one line a bot's sidebar row shows, and how many things in it need the person.

const SUMMARY_CHARS = 120;

/** The main chat's part in a bot's summary. */
export interface MainChatState {
  activityAt: string | null;
  /** The first approval it's waiting for. */
  permission: string | null;
  errored: boolean;
}

interface ActivityFields {
  createdAt?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  attentionTimestamp?: string | null;
  activeTurn?: { startedAt?: string | null } | null;
}

const isRunning = (status: string) => status === "running" || status === "initializing";
/** What a waiting item wants from the person, in a few words. */
function waitingFor(item: WorkItem): string {
  const lane = slowestLane(item.lanes ?? []);
  if (item.status === "waiting_user" || (!lane && item.status !== "review")) return "等你决定";
  if (!lane) return "待核对";
  return lane.stuck ? "卡住" : lane.stage === "land" ? "等你同意落地" : "等你复验";
}
const clip = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, SUMMARY_CHARS);

function latest(values: readonly (string | null | undefined)[]): string | null {
  let best: string | null = null;
  let bestAt = -1;
  for (const value of values) {
    const at = value ? Date.parse(value) : NaN;
    if (Number.isFinite(at) && at > bestAt) {
      best = value!;
      bestAt = at;
    }
  }
  return best;
}

/**
 * When a chat last had conversation activity. updatedAt also moves on a title change or a
 * provider reopen, so it isn't used; a running turn counts from when it started.
 */
export function chatActivityAt(agent: ActivityFields): string | null {
  return latest([agent.createdAt, agent.lastUserMessageAt, agent.attentionTimestamp, agent.activeTurn?.startedAt]);
}

/** The newest work item a session is working on, by its title. */
export function workTitles(items: readonly WorkItem[]): Map<string, string> {
  const titles = new Map<string, string>();
  const newestFirst = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const item of newestFirst) {
    for (const worker of item.workers) if (!titles.has(worker)) titles.set(worker, item.title);
  }
  return titles;
}

/**
 * In order: an approval waiting, a work item waiting on the person, work in progress, a
 * running session. Archived sessions only count toward the time.
 */
export function summarizeBot(input: {
  sessions: readonly ManagedSessionSummary[];
  work: readonly WorkItem[];
  main: MainChatState | null;
}): BotSummary {
  const { sessions, work, main } = input;
  const live = sessions.filter((session) => !session.archived);
  const open = work.filter(isOpenWork);
  const newest = (a: { updatedAt: string }, b: { updatedAt: string }) => b.updatedAt.localeCompare(a.updatedAt);
  const waitingWork = open.filter((item) => workNeedsPerson(item)).sort(newest);
  const approvals = live.filter((session) => session.waitingForPermission).sort(newest);
  const errors = live.filter((session) => !session.waitingForPermission && session.status === "error").length;
  const at = latest([main?.activityAt, ...sessions.map((session) => session.updatedAt)]);
  const needsYou = approvals.length + (main?.permission ? 1 : 0) + errors + (main?.errored ? 1 : 0) + waitingWork.length;

  let text: string | null = null;
  const approval = main?.permission ? { what: main.permission } : approvals[0] ? { what: approvals[0].permissionSummary || approvals[0].title } : null;
  const waiting = waitingWork[0];
  const doing = open.filter((item) => item.status === "doing").sort(newest)[0];
  const running = live.filter((session) => isRunning(session.status)).sort(newest)[0];
  if (approval) text = `待批准：${approval.what}`;
  else if (waiting) text = `${waitingFor(waiting)}：${waiting.title}`;
  else if (doing) text = `进行中：${doing.title}`;
  else if (running) text = `运行中：${running.workTitle || running.title}`;

  return { text: text === null ? null : clip(text), at, mainAt: main?.activityAt ?? null, waitingWork: waitingWork.length, needsYou };
}

/** The bot's current main chat, by activity, if it has one. */
export async function mainChatState(paseo: PaseoApi, botId: string, active?: ActiveAgents | null): Promise<MainChatState | null> {
  const labels = { [BOT_LABEL]: botId, [MAIN_CHAT_LABEL]: "true" };
  const page = active
    ? { entries: pickActive(active.withBackground, labels, 5).map((agent) => ({ agent })) }
    : await paseo.agents
        .list({
          filter: { labels, includeArchived: false, includeBackground: true },
          sort: [{ key: "updated_at", direction: "desc" }],
          page: { limit: 5 },
        })
        .catch(() => null);
  let best: MainChatState | null = null;
  for (const { agent } of page?.entries ?? []) {
    if (agent.archivedAt) continue;
    const activityAt = chatActivityAt(agent as ActivityFields);
    if (best && (Date.parse(activityAt ?? "") || 0) <= (Date.parse(best.activityAt ?? "") || 0)) continue;
    const first = agent.pendingPermissions?.[0] as { title?: string | null; name?: string | null } | undefined;
    best = { activityAt, permission: first ? clip(first.title || first.name || "一个操作") : null, errored: agent.status === "error" };
  }
  return best;
}

/**
 * Adds each worker's work item title to its session and summarizes every bot listed.
 * One bot's board or chats failing to load leaves its summary out, not the rest.
 */
export async function summarizeBots(
  paseo: PaseoApi,
  bots: readonly Pick<Bot, "id">[],
  byBotId: Record<string, ManagedSessionSummary[]>,
  board: Pick<WorkBoard, "list">,
  /** The host's active agents already read for the session lists. */
  active?: ActiveAgents | null,
): Promise<Record<string, BotSummary>> {
  const entries = await Promise.all(
    bots
      .filter((bot) => byBotId[bot.id])
      .map(async (bot) => {
        try {
          const [work, main] = await Promise.all([board.list(bot.id, false), mainChatState(paseo, bot.id, active)]);
          const titles = workTitles(work);
          const sessions = byBotId[bot.id]!.map((session) => {
            const workTitle = titles.get(session.id);
            return workTitle ? { ...session, workTitle } : session;
          });
          byBotId[bot.id] = sessions;
          return [bot.id, summarizeBot({ sessions, work, main })] as const;
        } catch {
          return null;
        }
      }),
  );
  return Object.fromEntries(entries.filter((entry) => entry !== null));
}
