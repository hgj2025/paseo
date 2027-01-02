import { describe, expect, it } from "vitest";
import { chatActivityAt, summarizeBot, summarizeBots, workTitles, type MainChatState } from "../server/bot-summary";
import { BOT_LABEL } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import type { ManagedSessionSummary } from "../shared/rpc";
import type { WorkItem, WorkStatus } from "../shared/work";

function session(id: string, patch: Partial<ManagedSessionSummary> = {}): ManagedSessionSummary {
  return {
    id, kind: "worker", title: `session ${id}`, subtitle: null, status: "idle", waitingForPermission: false, permissionSummary: null,
    targetBotId: null, stewardshipId: null, cwd: "/w", updatedAt: "2026-12-29T08:00:00.000Z", archived: false, ...patch,
  };
}

function item(id: string, status: WorkStatus, updatedAt = "2026-12-29T07:00:00.000Z", workers: string[] = []): WorkItem {
  return { id, title: `item ${id}`, goal: "", status, note: "", workers, links: [], history: [], decisions: [], briefed: {}, createdAt: "2026-12-01T00:00:00.000Z", updatedAt };
}

const quietMain: MainChatState = { activityAt: "2026-12-29T09:00:00.000Z", permission: null, errored: false };

describe("summarizeBot", () => {
  it("puts a waiting approval first and counts everything that needs the person", () => {
    const summary = summarizeBot({
      sessions: [
        session("run", { status: "running" }),
        session("perm", { waitingForPermission: true, permissionSummary: "Bash: rm -rf build" }),
        session("err", { status: "error" }),
        session("old", { archived: true, status: "error", updatedAt: "2026-12-29T10:00:00.000Z" }),
      ],
      work: [item("ask", "waiting_user"), item("check", "review"), item("doing", "doing"), item("shipped", "done")],
      main: quietMain,
    });
    expect(summary.text).toBe("待批准：Bash: rm -rf build");
    // One approval, one errored live session, two work items; the archived error doesn't count.
    expect(summary.needsYou).toBe(4);
    expect(summary.waitingWork).toBe(2);
    // Archived sessions still count toward the time.
    expect(summary.at).toBe("2026-12-29T10:00:00.000Z");
    expect(summary.mainAt).toBe(quietMain.activityAt);
  });

  it("names the main chat's own approval and counts it", () => {
    const summary = summarizeBot({ sessions: [], work: [], main: { ...quietMain, permission: "Edit file" } });
    expect(summary.text).toBe("待批准：Edit file");
    expect(summary.needsYou).toBe(1);
  });

  it("falls back from a decision to work in progress to a running session", () => {
    const decision = summarizeBot({ sessions: [session("run", { status: "running" })], work: [item("a", "doing"), item("b", "review", "2026-12-29T07:30:00.000Z"), item("c", "waiting_user")], main: null });
    expect(decision.text).toBe("待核对：item b");
    const doing = summarizeBot({ sessions: [session("run", { status: "running" })], work: [item("old", "doing", "2026-12-28T00:00:00.000Z"), item("new", "doing")], main: null });
    expect(doing.text).toBe("进行中：item new");
    const running = summarizeBot({ sessions: [session("run", { status: "running", workTitle: "Fix login" })], work: [item("t", "todo")], main: null });
    expect(running.text).toBe("运行中：Fix login");
    const idle = summarizeBot({ sessions: [session("idle")], work: [item("t", "todo"), item("d", "done")], main: null });
    expect(idle).toMatchObject({ text: null, needsYou: 0, waitingWork: 0, at: "2026-12-29T08:00:00.000Z", mainAt: null });
  });

  it("keeps the line to one short sentence", () => {
    const summary = summarizeBot({ sessions: [], work: [{ ...item("long", "doing"), title: `第一行\n${"很长".repeat(200)}` }], main: null });
    expect(summary.text!.length).toBeLessThanOrEqual(120);
    expect(summary.text).not.toContain("\n");
  });
});

describe("chat activity and work titles", () => {
  it("dates a chat by conversation, not by updatedAt", () => {
    expect(chatActivityAt({ createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-29T12:00:00Z", lastUserMessageAt: "2026-12-28T00:00:00Z", attentionTimestamp: "2026-12-28T01:00:00Z" })).toBe("2026-12-28T01:00:00Z");
    expect(chatActivityAt({ createdAt: "2026-12-01T00:00:00Z", activeTurn: { startedAt: "2026-12-29T03:00:00Z" } })).toBe("2026-12-29T03:00:00Z");
    expect(chatActivityAt({})).toBeNull();
  });

  it("maps each worker to the newest item it works on", () => {
    const titles = workTitles([item("old", "done", "2026-12-20T00:00:00Z", ["w1"]), item("new", "doing", "2026-12-29T00:00:00Z", ["w1", "w2"])]);
    expect(titles.get("w1")).toBe("item new");
    expect(titles.get("w2")).toBe("item new");
    expect(titles.has("w3")).toBe(false);
  });
});

describe("summarizeBots", () => {
  it("reads each bot's board and main chat, labels its workers, and skips a bot whose board fails", async () => {
    const listCalls: unknown[] = [];
    const paseo = {
      agents: {
        list: async (options: { filter: { labels: Record<string, string> } }) => {
          listCalls.push(options.filter.labels);
          if (options.filter.labels[BOT_LABEL] !== "scout") return { entries: [] };
          return {
            entries: [
              { agent: { id: "m-old", status: "idle", createdAt: "2026-12-01T00:00:00Z", lastUserMessageAt: "2026-12-20T00:00:00Z", pendingPermissions: [] } },
              { agent: { id: "m-new", status: "idle", createdAt: "2026-12-01T00:00:00Z", lastUserMessageAt: "2026-12-29T09:30:00Z", pendingPermissions: [{ title: "Bash: git push" }] } },
              { agent: { id: "m-gone", status: "idle", createdAt: "2026-12-29T11:00:00Z", archivedAt: "2026-12-29T11:00:00Z", pendingPermissions: [] } },
            ],
          };
        },
      },
    } as never;
    const board = {
      list: async (botId: string) => {
        if (botId === "broken") throw new Error("bad file");
        return botId === "scout" ? [item("fix", "doing", "2026-12-29T07:00:00Z", ["w1"])] : [];
      },
    };
    const byBotId = { scout: [session("w1", { status: "running" })], quiet: [], broken: [session("x")] };
    const summaries = await summarizeBots(paseo, [{ id: "scout" }, { id: "quiet" }, { id: "broken" }, { id: "remote" }], byBotId, board);
    expect(Object.keys(summaries).sort()).toEqual(["quiet", "scout"]);
    expect(summaries.scout).toMatchObject({ text: "待批准：Bash: git push", mainAt: "2026-12-29T09:30:00Z", needsYou: 1 });
    expect(byBotId.scout[0]!.workTitle).toBe("item fix");
    expect(summaries.quiet).toMatchObject({ text: null, needsYou: 0, at: null });
    expect(listCalls).toContainEqual({ [BOT_LABEL]: "scout", [MAIN_CHAT_LABEL]: "true" });
  });

  it("takes main chats from the active agents already read, without another list per bot", async () => {
    const paseo = { agents: { list: async () => { throw new Error("should not list"); } } } as never;
    const main = { [BOT_LABEL]: "scout", [MAIN_CHAT_LABEL]: "true" };
    const withBackground = [
      { id: "other", status: "idle", createdAt: "2026-12-01T00:00:00Z", lastUserMessageAt: "2026-12-30T00:00:00Z", labels: { [BOT_LABEL]: "helper", [MAIN_CHAT_LABEL]: "true" }, pendingPermissions: [] },
      { id: "m-new", status: "idle", createdAt: "2026-12-01T00:00:00Z", lastUserMessageAt: "2026-12-29T09:30:00Z", labels: main, pendingPermissions: [{ title: "Bash: git push" }] },
      { id: "m-old", status: "idle", createdAt: "2026-12-01T00:00:00Z", lastUserMessageAt: "2026-12-20T00:00:00Z", labels: main, pendingPermissions: [] },
    ] as never[];
    const board = { list: async () => [] };
    const summaries = await summarizeBots(paseo, [{ id: "scout" }], { scout: [] }, board, { foreground: [], withBackground });
    expect(summaries.scout).toMatchObject({ text: "待批准：Bash: git push", mainAt: "2026-12-29T09:30:00Z" });
  });
});
