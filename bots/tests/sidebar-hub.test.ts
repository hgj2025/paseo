import { describe, expect, it } from "vitest";
import { automationRows, nextRunLabel } from "../shared/automations";
import type { Routine } from "../shared/bot";
import type { BotSummary, ManagedSessionSummary } from "../shared/rpc";
import { botLatestAt, botNeedsYou, botSummaryLine, botRowSelection, runsElsewhere, runsElsewhereNote, sessionDetail, sessionTitle, sessionTone, sidebarRowFill, workingSessions } from "../shared/sidebar-hub";
import type { WorkItem, WorkStatus } from "../shared/work";
import { groupWork, workItemTarget } from "../shared/work-groups";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

function session(id: string, patch: Partial<ManagedSessionSummary> = {}): ManagedSessionSummary {
  return {
    id, kind: "worker", title: `session ${id}`, subtitle: null, status: "idle", waitingForPermission: false, permissionSummary: null,
    targetBotId: null, stewardshipId: null, cwd: "/w", updatedAt: hoursAgo(1), archived: false, ...patch,
  };
}

function item(id: string, status: WorkStatus, updatedAt: string): WorkItem {
  return { id, title: id, goal: "", status, note: "", workers: [], links: [], history: [], decisions: [], briefed: {}, createdAt: hoursAgo(1000), updatedAt };
}

describe("child sessions under a bot", () => {
  it("lists only working sessions, in the server's order", () => {
    const sessions = [
      session("idle", { updatedAt: hoursAgo(0.1) }),
      session("perm", { waitingForPermission: true, updatedAt: hoursAgo(200) }),
      session("done", { status: "closed" }),
      session("run", { status: "running", updatedAt: hoursAgo(100) }),
      session("init", { status: "initializing" }),
      session("err", { status: "error" }),
      session("archived-idle", { archived: true }),
      session("archived-error", { archived: true, status: "error", updatedAt: hoursAgo(0.5) }),
      session("archived-running", { archived: true, status: "running" }),
      session("archived-perm", { archived: true, waitingForPermission: true }),
    ];
    expect(workingSessions(sessions).map((s) => s.id)).toEqual(["perm", "run", "init", "err"]);
  });

  it("shows the bot's other background sessions only while they're working", () => {
    const sessions = [
      session("channel-idle", { kind: "session" }),
      session("channel-running", { kind: "session", status: "running" }),
      session("handoff-idle", { kind: "handoff" }),
      session("delegated-waiting", { kind: "bot_chat", waitingForPermission: true }),
      session("delegated-done", { kind: "bot_chat", status: "idle" }),
    ];
    expect(workingSessions(sessions).map((s) => s.id)).toEqual(["channel-running", "delegated-waiting"]);
    // Nothing working leaves only 主对话 under the bot: no fold of older sessions either.
    expect(workingSessions([session("a"), session("b", { archived: true })])).toEqual([]);
  });

  it("titles three workers on one work item by their own task names, with the item on the second line", () => {
    const workTitle = "借鉴 Claude Projects：PR 盯守到可合并";
    const workers = [
      session("a", { title: "修 PR 重复变化不通知 + patrol.py 误判删除", subtitle: "paseo · bots/a", status: "running", workTitle }),
      session("b", { title: "冲突预检超时", subtitle: "paseo · bots/b", workTitle }),
      session("c", { title: "看板上限", subtitle: null, workTitle }),
    ];
    const titles = workers.map((worker) => sessionTitle(worker));
    expect(titles).toEqual(["修 PR 重复变化不通知 + patrol.py 误判删除", "冲突预检超时", "看板上限"]);
    expect(new Set(titles).size).toBe(3);
    expect(workers.map((worker) => sessionDetail(worker))).toEqual([
      `${workTitle} · paseo · bots/a`,
      `${workTitle} · paseo · bots/b`,
      workTitle,
    ]);
  });

  it("falls back to the work item when a worker has no name of its own", () => {
    expect(sessionTitle(session("w", { title: "未命名子会话", workTitle: "修复登录" }))).toBe("修复登录");
    expect(sessionTitle(session("w", { title: " ", workTitle: "修复登录" }))).toBe("修复登录");
    expect(sessionTitle(session("w", { workTitle: "  " }))).toBe("session w");
    // The work item isn't repeated under the title it already is.
    expect(sessionDetail(session("w", { title: "未命名子会话", workTitle: "修复登录", subtitle: "paseo · b" }))).toBe("paseo · b");
  });

  it("leaves other sessions and archived workers as they were", () => {
    expect(sessionTitle(session("s", { kind: "session", workTitle: "修复登录" }))).toBe("修复登录");
    expect(sessionDetail(session("s", { kind: "session", workTitle: "修复登录", subtitle: "paseo" }))).toBe("paseo");
    expect(sessionDetail(session("h", { kind: "bot_chat", subtitle: null }), "委派")).toBe("委派");
    const archived = session("w", { archived: true, status: "error", workTitle: "修复登录", subtitle: "paseo · b" });
    expect(sessionTitle(archived)).toBe("修复登录");
    expect(sessionDetail(archived)).toBe("已归档");
    expect(sessionDetail(session("p", { waitingForPermission: true, permissionSummary: "Bash", workTitle: "x" }))).toBe("Bash");
  });

  it("gives each status its own dot", () => {
    expect(sessionTone(session("r", { status: "running" }))).toBe("success");
    expect(sessionTone(session("i", { status: "initializing" }))).toBe("success");
    expect(sessionTone(session("p", { status: "running", waitingForPermission: true }))).toBe("warning");
    expect(sessionTone(session("e", { status: "error" }))).toBe("danger");
    expect(sessionTone(session("a", { status: "error", archived: true }))).toBe("muted");
    expect(sessionTone(session("q"))).toBe("muted");
  });
});

describe("the bot line", () => {
  const summary: BotSummary = { text: "等你决定：发布时间", at: hoursAgo(3), mainAt: hoursAgo(3), waitingWork: 1, needsYou: 3 };

  it("uses the host's summary when there is one", () => {
    const sessions = [session("a", { updatedAt: hoursAgo(1) })];
    expect(botNeedsYou(sessions, summary)).toBe(3);
    expect(botSummaryLine(sessions, summary)).toBe("等你决定：发布时间");
    // A session newer than the summary's time wins.
    expect(botLatestAt(sessions, summary)).toBe(hoursAgo(1));
  });

  it("works it out from live sessions on a host without summaries", () => {
    const sessions = [
      session("run", { status: "running", workTitle: "Fix login" }),
      session("err", { status: "error" }),
      session("old", { archived: true, status: "error" }),
    ];
    expect(botNeedsYou(sessions, undefined)).toBe(1);
    expect(botSummaryLine(sessions, undefined)).toBe("运行中：Fix login");
    expect(botSummaryLine([...sessions, session("p", { waitingForPermission: true, permissionSummary: "Bash" })], undefined)).toBe("待批准：Bash");
    expect(botLatestAt([], undefined)).toBeNull();
  });
});

describe("work board groups", () => {
  it("orders needs-you, in progress, planned, stalled and closed, newest first in each", () => {
    const groups = groupWork([
      item("todo-new", "todo", hoursAgo(5)),
      item("doing-old", "doing", hoursAgo(40)),
      item("doing-new", "doing", hoursAgo(2)),
      item("stale-doing", "doing", hoursAgo(24 * 4)),
      item("stale-todo", "todo", hoursAgo(24 * 10)),
      item("ask-old", "waiting_user", hoursAgo(24 * 20)),
      item("review", "review", hoursAgo(1)),
      item("done", "done", hoursAgo(3)),
      item("dropped", "dropped", hoursAgo(1)),
    ], NOW);
    expect(groups.needsYou.map((i) => i.id)).toEqual(["review", "ask-old"]);
    expect(groups.doing.map((i) => i.id)).toEqual(["doing-new", "doing-old"]);
    expect(groups.todo.map((i) => i.id)).toEqual(["todo-new"]);
    expect(groups.stale.map((i) => i.id)).toEqual(["stale-doing", "stale-todo"]);
    expect(groups.closed.map((i) => i.id)).toEqual(["dropped", "done"]);
  });
});

describe("automations", () => {
  const base = { prompt: "p", resultsChatId: null, createdAt: "2026-12-01T00:00:00.000Z" };
  const routines: Routine[] = [
    { ...base, id: "weekly", name: "巡视", enabled: true, schedule: { kind: "daily", time: "08:06", weekdays: [3], timeZone: "UTC" } },
    { ...base, id: "hourly", name: "", enabled: true, schedule: { kind: "interval", minutes: 60 } },
    { ...base, id: "paused", name: "整理记忆", enabled: false, schedule: { kind: "interval", minutes: 60 } },
    { ...base, id: "hook", name: "部署后检查", enabled: true, schedule: { kind: "webhook" } },
    { ...base, id: "past", name: "一次性", enabled: true, schedule: { kind: "once", at: "2026-12-02T00:00:00.000Z" } },
  ];

  it("lists each routine with its next run, soonest first", () => {
    const now = new Date(NOW);
    const rows = automationRows(routines, (id) => (id === "hourly" ? new Date(NOW - 30 * 60_000).toISOString() : null), "UTC", now);
    expect(rows.map((row) => row.id)).toEqual(["hourly", "weekly", "paused", "hook", "past"]);
    expect(rows[0]).toMatchObject({ name: "未命名任务", when: nextRunLabel(new Date(NOW + 30 * 60_000), now) });
    expect(rows[1]!.next?.toISOString()).toBe("2026-12-30T08:06:00.000Z");
    expect(rows.slice(2).map((row) => row.when)).toEqual(["已暂停", "收到事件时", "不再运行"]);
  });

  it("says today, tomorrow, the weekday within a week, then the date", () => {
    const now = new Date(2026, 11, 29, 12, 0); // Tuesday, local time
    expect(nextRunLabel(new Date(2026, 11, 29, 18, 5), now)).toBe("今天 18:05");
    expect(nextRunLabel(new Date(2026, 11, 30, 8, 6), now)).toBe("明天 08:06");
    expect(nextRunLabel(new Date(2027, 0, 2, 9, 0), now)).toBe("周六 09:00");
    expect(nextRunLabel(new Date(2027, 0, 5, 9, 0), now)).toBe("1月5日 09:00");
  });
});

describe("bots set to run on another host", () => {
  it("flags only a host other than the one listing the bot", () => {
    expect(runsElsewhere(null, "srv_mac")).toBe(false);
    expect(runsElsewhere("srv_mac", "srv_mac")).toBe(false);
    expect(runsElsewhere("srv_cloud", "srv_mac")).toBe(true);
    expect(runsElsewhereNote("devbox")).toBe("运行在 devbox，此处不显示子会话");
  });
});

describe("opening a work item", () => {
  it("goes to its latest worker, but a question for the person goes to the main chat", () => {
    expect(workItemTarget({ status: "doing", workers: ["w1", "w2"] })).toEqual({ kind: "agent", id: "w2" });
    expect(workItemTarget({ status: "review", workers: ["w1"] })).toEqual({ kind: "agent", id: "w1" });
    expect(workItemTarget({ status: "waiting_user", workers: ["w1"] })).toEqual({ kind: "main" });
    expect(workItemTarget({ status: "todo", workers: [] })).toEqual({ kind: "main" });
  });
});

describe("which bot row marks what's open", () => {
  const base = { pageOpen: false, home: false, expanded: true, activeAgentId: null, sessionIds: [], visibleSessionIds: [] };

  it("marks the 主对话 row when the bot unfolds, even with no child sessions", () => {
    expect(botRowSelection({ ...base, pageOpen: true })).toEqual({ bot: false, main: true });
  });

  it("marks the bot line when it's folded or its home is open", () => {
    expect(botRowSelection({ ...base, pageOpen: true, expanded: false })).toEqual({ bot: true, main: false });
    expect(botRowSelection({ ...base, pageOpen: true, home: true })).toEqual({ bot: true, main: false });
  });

  it("marks the bot line for an open child session with no visible row", () => {
    expect(botRowSelection({ ...base, activeAgentId: "w1", sessionIds: ["w1"], visibleSessionIds: [] })).toEqual({ bot: true, main: false });
    expect(botRowSelection({ ...base, activeAgentId: "w1", sessionIds: ["w1"], visibleSessionIds: ["w1"] })).toEqual({ bot: false, main: false });
    expect(botRowSelection({ ...base, expanded: false, activeAgentId: "w1", sessionIds: ["w1"], visibleSessionIds: ["w1"] })).toEqual({ bot: true, main: false });
    expect(botRowSelection({ ...base, activeAgentId: "other", sessionIds: ["w1"] })).toEqual({ bot: false, main: false });
  });

  it("fills a selected row with the sidebar's selected surface, which wins over hover", () => {
    const fills = { selected: "sel", hover: "hov" };
    expect(sidebarRowFill({ selected: true, hovered: true }, fills)).toBe("sel");
    expect(sidebarRowFill({ selected: false, hovered: true }, fills)).toBe("hov");
    expect(sidebarRowFill({ selected: false, hovered: false }, fills)).toBeUndefined();
  });
});
