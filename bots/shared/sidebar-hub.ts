import type { BotSummary, ManagedSessionSummary } from "./rpc";
import { UNNAMED_SESSION } from "./workers";

// What a bot's rows in Paseo's main sidebar show: the bot line, and its child sessions
// under "主对话" with the older ones folded away.

/** Sessions with nothing pressing still show when they moved within this long. */
export const RECENT_SESSION_MS = 24 * 60 * 60 * 1000;
/** At most this many quiet sessions show before the fold; pressing ones always do. */
export const RECENT_SESSION_LIMIT = 5;

const isRunning = (status: string) => status === "running" || status === "initializing";

/** A live session that needs the person or is working right now. */
export function isPressing(session: ManagedSessionSummary): boolean {
  return !session.archived && (session.waitingForPermission || session.status === "error" || isRunning(session.status));
}

/**
 * A session's row title. A live worker goes by its own task name, the one the main chat's
 * 子会话 list shows, so several workers on one work item stay apart; the work item's title
 * only stands in when the worker has no name. Other sessions and archived workers go by
 * the work item they're on, when there is one.
 */
export function sessionTitle(session: ManagedSessionSummary): string {
  const work = session.workTitle?.trim();
  if (session.kind !== "worker" || session.archived) return work || session.title;
  const own = session.title.trim();
  return own && own !== UNNAMED_SESSION ? own : work || session.title;
}

/**
 * A session row's second line: what it waits on, else whether it's archived, else where it
 * works. A live worker named for itself puts its work item's title in front.
 */
export function sessionDetail(session: ManagedSessionSummary, kindTag: string | null = null): string | null {
  if (session.waitingForPermission) return session.permissionSummary || "待批准";
  if (session.archived) return "已归档";
  const work = session.workTitle?.trim();
  const where = session.subtitle || kindTag;
  if (session.kind !== "worker" || !work || work === sessionTitle(session)) return where;
  return where ? `${work} · ${where}` : work;
}

/** Which status colour a session's dot takes; the sidebar and the 子会话 list share it. */
export type SessionTone = "warning" | "danger" | "success" | "muted";

export function sessionTone(session: ManagedSessionSummary): SessionTone {
  if (session.archived) return "muted";
  if (session.waitingForPermission) return "warning";
  if (session.status === "error") return "danger";
  return isRunning(session.status) ? "success" : "muted";
}

/**
 * Pressing sessions, then recent quiet ones up to the limit, keep the server's order; the
 * rest go behind "hide older", newest first. Nothing is dropped.
 */
export function splitChildSessions(
  sessions: readonly ManagedSessionSummary[],
  now: number = Date.now(),
): { visible: ManagedSessionSummary[]; older: ManagedSessionSummary[] } {
  const visible: ManagedSessionSummary[] = [];
  const older: ManagedSessionSummary[] = [];
  let quiet = 0;
  for (const session of sessions) {
    if (isPressing(session)) {
      visible.push(session);
      continue;
    }
    const recent = now - (Date.parse(session.updatedAt) || 0) <= RECENT_SESSION_MS;
    if (recent && quiet < RECENT_SESSION_LIMIT) {
      visible.push(session);
      quiet += 1;
    } else older.push(session);
  }
  older.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { visible, older };
}

/** Approvals, errors and work waiting on the person. Older hosts send no summary, so their sessions are counted instead. */
export function botNeedsYou(sessions: readonly ManagedSessionSummary[], summary: BotSummary | undefined): number {
  if (summary) return summary.needsYou;
  return sessions.filter((session) => !session.archived && (session.waitingForPermission || session.status === "error")).length;
}

/** The newest activity across the bot's main chat and sessions; null when none is known. */
export function botLatestAt(sessions: readonly ManagedSessionSummary[], summary: BotSummary | undefined): string | null {
  let latest = summary?.at ?? null;
  for (const session of sessions) {
    if (!latest || session.updatedAt > latest) latest = session.updatedAt;
  }
  return latest;
}

/** The bot's second line. Older hosts send no summary, so it's worked out from the sessions alone. */
export function botSummaryLine(sessions: readonly ManagedSessionSummary[], summary: BotSummary | undefined): string | null {
  if (summary) return summary.text;
  const live = sessions.filter((session) => !session.archived);
  const approval = live.find((session) => session.waitingForPermission);
  // Like the host's summary (server/bot-summary.ts), the bot line names the work item.
  const named = (session: ManagedSessionSummary) => session.workTitle?.trim() || session.title;
  if (approval) return `待批准：${approval.permissionSummary || named(approval)}`;
  const running = live.find((session) => isRunning(session.status));
  return running ? `运行中：${named(running)}` : null;
}

/**
 * A bot whose settings live on this host but which is set to run on another. Its chats start
 * there, but child sessions and the work board are only tracked for bots on their own host,
 * so the sidebar says so instead of showing an empty bot.
 */
export function runsElsewhere(botHostId: string | null | undefined, selfHostId: string): boolean {
  return !!botHostId && botHostId !== selfHostId;
}

export function runsElsewhereNote(hostLabel: string): string {
  return `运行在 ${hostLabel}，此处不显示子会话`;
}

/**
 * Which row of a bot marks what's open. Every bot can unfold to at least its 主对话 row; unfolded,
 * that row marks the open main chat, folded, the bot line does. An open child session without
 * a visible row of its own marks its bot.
 */
export function botRowSelection(input: {
  /** The bot's page (main chat or home) is the open screen. */
  pageOpen: boolean;
  home: boolean;
  expanded: boolean;
  activeAgentId: string | null;
  sessionIds: readonly string[];
  visibleSessionIds: readonly string[];
}): { bot: boolean; main: boolean } {
  const { pageOpen, home, expanded, activeAgentId, sessionIds, visibleSessionIds } = input;
  const main = expanded && pageOpen && !home;
  const hiddenChildOpen = !!activeAgentId && sessionIds.includes(activeAgentId) && (!expanded || !visibleSessionIds.includes(activeAgentId));
  return { bot: (pageOpen && !main) || hiddenChildOpen, main };
}

/** A sidebar row's fill: the sidebar's selected surface, else the hover highlight. */
export function sidebarRowFill(state: { selected: boolean; hovered: boolean }, fills: { selected: string; hover: string }): string | undefined {
  if (state.selected) return fills.selected;
  return state.hovered ? fills.hover : undefined;
}
