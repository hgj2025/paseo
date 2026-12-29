import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listWorkTool, planWorkTool, setWorkBoard, updateWorkTool } from "../server/tools/work";
import { startWorkerTool } from "../server/tools/workers";
import { WorkBoard } from "../server/work-board";
import { startWorker, WorkerReports } from "../server/workers";
import { BOT_LABEL, promptSections } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { WORKER_LABEL, WORKER_METADATA } from "../shared/workers";
import { fakeHost, makeBot } from "./helpers";

let temporary: string;
let repo: string;
let board: WorkBoard;

beforeEach(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-work-")));
  repo = join(temporary, "repo");
  execFileSync("git", ["init", "-q", repo]);
  board = new WorkBoard(() => join(temporary, "work"));
  setWorkBoard(board);
});
afterEach(async () => {
  setWorkBoard(null);
  await rm(temporary, { recursive: true, force: true });
});

function fixture() {
  const lead = makeBot({ id: "lead", name: "Lead", provider: "claude", model: "opus", modeId: "auto", thinkingOptionId: "medium", cwd: repo });
  const other = makeBot({ id: "other", name: "Other" });
  const remote = makeBot({ id: "remote", name: "Remote", hostId: "srv_x" });
  const host = fakeHost([lead, other, remote]);
  const agentCreate = vi.fn(async (_options: Record<string, unknown>) => ({ id: "worker-1" }));
  const workspaceCreate = vi.fn(async (_options: Record<string, unknown>) => ({ id: "wks_1", agents: { create: agentCreate } }));
  const send = vi.fn(async (_text: string) => {});
  const paseo = {
    workspaces: { create: workspaceCreate },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", models: [{ id: "gpt", isDefault: true }] }] }) },
    agents: {
      list: async () => ({ entries: [{ agent: { id: "worker-1", title: "w", status: "running", cwd: repo, updatedAt: "now", metadata: {} } }] }),
      ref: () => ({
        refresh: async () => ({ agent: { id: "chat", status: "idle", labels: { [BOT_LABEL]: "lead" }, pendingPermissions: [] } }),
        send,
        timeline: { refetch: async () => ({ entries: [{ turnId: "t1", item: { type: "assistant_message", text: "Done https://github.com/a/b/pull/3" } }] }) },
      }),
    },
  } as never;
  host.attach(paseo);
  const caller = (bot = lead) => ({ bot, agentId: "chat", host, relay: null as never });
  return { lead, other, host, paseo, caller, agentCreate, workspaceCreate, send };
}

describe("work board", () => {
  it("survives a new process and puts what needs the person first", async () => {
    const [a, b] = await board.add("lead", [{ title: "A" }, { title: "B" }]);
    await board.update("lead", b!.id, { status: "waiting_user", note: "Keep the old API? I'd drop it." });
    const reopened = new WorkBoard(() => join(temporary, "work"));
    expect((await reopened.list("lead")).map((item) => item.id)).toEqual([b!.id, a!.id]);
    expect(await reopened.list("other")).toEqual([]);
  });

  it("asks for evidence before done and a question before waiting on the user", async () => {
    const [item] = await board.add("lead", [{ title: "A" }]);
    await expect(board.update("lead", item!.id, { status: "done" })).rejects.toThrow("how you verified");
    await expect(board.update("lead", item!.id, { status: "waiting_user", note: " " })).rejects.toThrow("question");
    await board.update("lead", item!.id, { status: "done", note: "tests pass" });
    expect(await board.list("lead")).toEqual([]);
    expect(await board.list("lead", true)).toHaveLength(1);
  });

  it("keeps every item when writes overlap", async () => {
    await Promise.all(Array.from({ length: 12 }, (_, index) => board.add("lead", [{ title: `T${index}` }])));
    expect(await board.list("lead")).toHaveLength(12);
  });

  it("keeps a damaged file instead of replacing it", async () => {
    await board.add("lead", [{ title: "A" }]);
    const path = join(temporary, "work", "lead.json");
    await writeFile(path, "{broken");
    await expect(board.add("lead", [{ title: "B" }])).rejects.toThrow("kept intact");
    expect(await readFile(path, "utf8")).toBe("{broken");
  });
});

describe("workers on the board", () => {
  it("follows an item from plan to worker report, and leaves done to the bot", async () => {
    const f = fixture();
    await planWorkTool.run({ items: [{ title: "Login works", goal: "No 500s" }] }, f.caller());
    const [item] = await board.list("lead");
    await startWorkerTool.run({ task: "Fix login", work_id: item!.id }, f.caller());
    expect((await board.list("lead"))[0]).toMatchObject({ status: "doing", workers: ["worker-1"] });
    expect(await listWorkTool.run({}, f.caller())).toContain("worker-1 (running)");

    const reports = new WorkerReports(f.host, join(temporary, "reports"), board);
    await reports.finished({
      agent: { id: "worker-1", title: "Fix login", metadata: { [WORKER_METADATA]: { botId: "lead", chatId: "chat", branch: "b", repo } } },
      turnId: "t1", outcome: { kind: "completed" },
    }, f.paseo);
    expect((await board.list("lead"))[0]).toMatchObject({ status: "review", links: ["https://github.com/a/b/pull/3"] });
    expect(f.send.mock.calls[0]![0]).toContain(`Work item: Login works (id ${item!.id}, now review). Goal: No 500s`);
    await reports.stop();
  });

  it("tracks a code change nobody planned, once, and refuses an unknown item before starting anything", async () => {
    const f = fixture();
    await startWorkerTool.run({ task: "Fix login" }, f.caller());
    await startWorkerTool.run({ task: "Fix login" }, f.caller());
    expect(await board.list("lead")).toHaveLength(1);
    f.workspaceCreate.mockClear();
    await expect(startWorkerTool.run({ task: "x", work_id: "w-nope" }, f.caller())).rejects.toThrow("no work item");
    expect(f.workspaceCreate).not.toHaveBeenCalled();
  });

  it("shows every bot's board on this host, unless the bot may not contact others", async () => {
    const f = fixture();
    await board.add("other", [{ title: "Ship docs" }]);
    const text = await listWorkTool.run({ all_bots: true }, f.caller());
    expect(text).toContain("## Other (id other)\n- [todo] Ship docs");
    expect(text).not.toContain("Remote");
    await expect(listWorkTool.run({ all_bots: true }, f.caller(makeBot({ id: "lead", contactBots: "off" })))).rejects.toThrow("isn't allowed");
  });

  it("archives an item's own worker sessions when it's done or dropped, and nothing else", async () => {
    const host = fakeHost([makeBot({ id: "lead", name: "Lead" })]);
    const agents: Record<string, { labels: Record<string, string>; archivedAt?: string | null }> = {
      w1: { labels: { [WORKER_LABEL]: "lead" } },
      w2: { labels: { [WORKER_LABEL]: "lead" } },
      gone: { labels: { [WORKER_LABEL]: "lead" }, archivedAt: "2026-12-28T00:00:00Z" },
      foreign: { labels: { [WORKER_LABEL]: "other" } },
      main: { labels: { [BOT_LABEL]: "lead", [MAIN_CHAT_LABEL]: "true" } },
      routine: { labels: { [BOT_LABEL]: "lead" } },
      broken: { labels: { [WORKER_LABEL]: "lead" } },
    };
    const archive = vi.fn(async (id: string) => {
      if (id === "broken") throw new Error("daemon said no");
      agents[id]!.archivedAt = "2026-12-29T00:00:00Z";
      return { archivedAt: "2026-12-29T00:00:00Z" };
    });
    host.attach({ agents: { ref: (id: string) => ({
      refresh: async () => (agents[id] ? { agent: { id, title: id, status: "idle", ...agents[id] } } : null),
      archive: () => archive(id),
    }) } } as never);
    const caller = { bot: makeBot({ id: "lead" }), agentId: "main", host, relay: null as never };
    const [done, dropped, open] = await board.add("lead", [{ title: "Done" }, { title: "Dropped" }, { title: "Open" }]);
    // "broken" first: a session that won't archive doesn't stop the rest.
    for (const id of ["broken", "w1", "gone", "foreign", "main", "routine", "missing"]) await board.assign("lead", id, { workId: done!.id });
    await board.assign("lead", "w2", { workId: dropped!.id });

    await updateWorkTool.run({ id: open!.id, status: "review", note: "looking" }, caller);
    expect(archive).not.toHaveBeenCalled();

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const text = await updateWorkTool.run({ id: done!.id, status: "done", note: "tests pass" }, caller);
    error.mockRestore();
    expect(text).toContain("[done]");
    expect(text).toContain("Archived sessions: w1.");
    expect(archive.mock.calls.map(([id]) => id).sort()).toEqual(["broken", "w1"]);
    for (const id of ["main", "routine", "foreign"]) expect(agents[id]!.archivedAt, id).toBeUndefined();
    expect(agents.w2!.archivedAt).toBeUndefined();

    await updateWorkTool.run({ id: dropped!.id, status: "dropped" }, caller);
    expect(agents.w2!.archivedAt).toBe("2026-12-29T00:00:00Z");
  });

  it("changes only the calling bot's items", async () => {
    const f = fixture();
    const [theirs] = await board.add("other", [{ title: "Theirs" }]);
    await expect(updateWorkTool.run({ id: theirs!.id, status: "dropped" }, f.caller())).rejects.toThrow("no work item");
  });
});

describe("how a worker starts", () => {
  it("uses the bot's approval level and effort, but not on another provider", async () => {
    const f = fixture();
    await startWorker(f.paseo, f.lead, "chat", { task: "Fix" });
    expect(f.agentCreate.mock.calls[0]![0].config).toEqual({ provider: "claude/opus", modeId: "auto", thinkingOptionId: "medium" });
    await startWorker(f.paseo, f.lead, "chat", { task: "Fix", provider: "codex" });
    expect(f.agentCreate.mock.calls[1]![0].config).toEqual({ provider: "codex/gpt" });
  });

  it("starts from the repository's configured base, and an explicit base wins", async () => {
    const f = fixture();
    const bot = { ...f.lead, repos: [{ id: "r", name: "app", path: repo, hostId: null, role: "", verifyCommand: "", baseBranch: "feat/next" }] };
    await startWorker(f.paseo, bot, "chat", { task: "Fix" });
    expect(f.workspaceCreate.mock.calls[0]![0].source).toMatchObject({ baseBranch: "feat/next" });
    expect(f.agentCreate.mock.calls[0]![0].prompt).toContain("starts from feat/next");
    await startWorker(f.paseo, bot, "chat", { task: "Fix", base: "hotfix" });
    expect(f.workspaceCreate.mock.calls[1]![0].source).toMatchObject({ baseBranch: "hotfix" });
  });
});

describe("coordination prompt", () => {
  const context = { memory: "", memoryPath: null, recentWork: [], playbooks: [], skills: [], paseoTools: false, botTools: true, apps: [], openWork: ["- [doing] A"] };
  const titles = (bot: Parameters<typeof promptSections>[0], patch = {}) => promptSections(bot, { ...context, ...patch }).map((section) => section.title);

  it("goes to project bots that have the tools it names", () => {
    expect(titles(makeBot({ cwd: "/code" }))).toEqual(expect.arrayContaining(["Coordination", "Open work"]));
    expect(titles(makeBot())).not.toContain("Coordination");
    expect(titles(makeBot({ cwd: "/code" }), { botTools: false, openWork: [] })).not.toContain("Coordination");
  });
});
