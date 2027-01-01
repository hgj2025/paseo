import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { branchConflicts } from "../server/branch-conflicts";
import { listWorkTool, planWorkTool, setWorkBoard, updateWorkTool } from "../server/tools/work";
import { startWorkerTool } from "../server/tools/workers";
import { MAIN_MEMORY, memoryFilePath } from "../server/memory";
import { serializeBoard, WORK_LIMITS, WorkBoard } from "../server/work-board";
import { startWorker, WorkerReports } from "../server/workers";
import { BOT_LABEL, promptSections } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { newLane, LANE_LIMITS } from "../shared/pipeline";
import { describeWork, unseenDecisions, type WorkItem } from "../shared/work";
import { IN_PLACE_BRANCH, WORKER_LABEL, WORKER_METADATA, workerContext, workerPrompt } from "../shared/workers";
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
    workspaces: { create: workspaceCreate, open: async () => ({ id: "wks_2", agents: { create: agentCreate } }) },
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
  it("follows an item from plan to worker report, whose branch then moves with the pipeline", async () => {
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
    expect((await board.list("lead"))[0]).toMatchObject({ status: "doing", links: ["https://github.com/a/b/pull/3"], lanes: [{ worker: "worker-1", stage: "build" }] });
    expect(f.send.mock.calls[0]![0]).toContain(`Work item: Login works (id ${item!.id}, now doing). Goal: No 500s`);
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

  it("tells the bot to record changed requirements as decisions and pass them on itself", () => {
    const text = promptSections(makeBot({ cwd: "/code" }), context).find((section) => section.title === "Coordination")!.text;
    expect(text).toContain("record it on the item with update_work's decision, then pass it on with message_worker");
  });
});

describe("what the board remembers", () => {
  const path = () => join(temporary, "work", "lead.json");
  const old = (items: Record<string, unknown>[]) => writeFile(path(), JSON.stringify({ version: 1, items }));

  it("reads a board from before history and decisions, and keeps its fields when a decision is added", async () => {
    await board.add("lead", [{ title: "seed" }]);
    const saved = { id: "w-old", title: "Old", goal: "g", status: "doing", note: "n", workers: ["x"], links: ["https://h/pull/1"], createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" };
    // A later version's status sources and states are plain strings here, so they don't break the read.
    await old([saved, { ...saved, id: "w-new", history: [{ at: "2026-12-02T00:00:00.000Z", from: "review", to: "landing", by: "pr_watch" }] }]);
    expect((await board.list("lead")).map((item) => item.id).sort()).toEqual(["w-new", "w-old"]);
    expect(await listWorkTool.run({}, fixture().caller())).toContain("- [doing] Old (id w-old)");
    const item = await board.update("lead", "w-old", { decision: "Only export the filtered rows" });
    expect(item).toMatchObject({ ...saved, updatedAt: expect.any(String), history: [], briefed: {}, decisions: [{ text: "Only export the filtered rows" }] });
    expect(JSON.parse(await readFile(path(), "utf8")).items[1].history[0].to).toBe("landing");
  });

  it("records each status change once, with what made it", async () => {
    const f = fixture();
    await planWorkTool.run({ items: [{ title: "Login" }] }, f.caller());
    const [item] = await board.list("lead");
    await startWorkerTool.run({ task: "Fix login", work_id: item!.id, mode: "in_place" }, f.caller());
    await board.reported("lead", "worker-1", { pullRequest: null });
    await board.reported("lead", "worker-1", { pullRequest: null });
    await board.resumed("lead", "worker-1", "message_worker");
    await board.resumed("lead", "worker-1", "message_worker");
    await board.reported("lead", "worker-1", { pullRequest: null });
    await board.update("lead", item!.id, { status: "done", note: "checked" });
    const [after] = await board.list("lead", true);
    expect(after!.history.map(({ from, to, by }) => `${from}>${to} ${by}`)).toEqual([
      "null>todo plan_work", "todo>doing start_worker", "doing>review worker_report", "review>doing message_worker", "doing>review worker_report", "review>done update_work",
    ]);
  });

  it("keeps the latest decisions, cut to length, and fewer once an item closes", async () => {
    const [item] = await board.add("lead", [{ title: "A" }]);
    for (let n = 1; n <= 12; n++) await board.update("lead", item!.id, { decision: `d${n} ${"长".repeat(600)}` });
    let [saved] = await board.list("lead");
    expect(saved!.decisions.map((decision) => decision.text.split(" ")[0])).toEqual(["d3", "d4", "d5", "d6", "d7", "d8", "d9", "d10", "d11", "d12"]);
    expect(saved!.decisions[0]!.text).toHaveLength(WORK_LIMITS.decisionChars);
    await board.update("lead", item!.id, { decision: "  " });
    expect((await board.list("lead"))[0]!.decisions).toHaveLength(10);
    await board.update("lead", item!.id, { status: "dropped" });
    [saved] = await board.list("lead", true);
    expect(saved!.decisions.map((decision) => decision.text.split(" ")[0])).toEqual(["d10", "d11", "d12"]);
  });

  it("keeps only the latest closed items", async () => {
    const items = await board.add("lead", Array.from({ length: 20 }, (_, n) => ({ title: `T${n}` })));
    for (const entry of [...items, ...(await board.add("lead", Array.from({ length: 20 }, (_, n) => ({ title: `U${n}` })))), ...(await board.add("lead", Array.from({ length: 20 }, (_, n) => ({ title: `V${n}` }))))]) {
      await board.update("lead", entry.id, { status: "dropped" });
    }
    const closed = await board.list("lead", true);
    expect(closed).toHaveLength(WORK_LIMITS.closed);
    expect(closed.map((entry) => entry.title)).not.toContain("T0");
  });

  it("at its limits, in three-byte characters, still fits what it can read back", () => {
    const L = WORK_LIMITS;
    const cjk = (chars: number) => "长".repeat(chars);
    const at = "2026-12-31T15:02:03.456Z";
    const full = (n: number, status: WorkItem["status"]): WorkItem => {
      const workers = Array.from({ length: L.workers + 5 }, (_, w) => `${String(n).padStart(8, "0")}-0000-4000-8000-${String(w).padStart(12, "0")}`);
      return {
        id: `w-${String(n).padStart(8, "0")}`, title: cjk(L.titleChars), goal: cjk(L.goalChars), status, note: cjk(L.noteChars),
        workers, links: Array.from({ length: L.links + 5 }, (_, k) => `${k}${cjk(L.linkChars - 1)}`),
        history: Array.from({ length: L.history.open + 5 }, () => ({ at, from: "waiting_user", to: "waiting_user", by: "queued_follow_up" })),
        decisions: Array.from({ length: L.decisions.open + 5 }, () => ({ at, text: cjk(L.decisionChars) })),
        briefed: Object.fromEntries(workers.map((id) => [id, at])), createdAt: at, updatedAt: at,
        lanes: Array.from({ length: LANE_LIMITS.open + LANE_LIMITS.closed }, (_, k) => ({
          ...newLane({ worker: workers[k]!, repo: cjk(200), branch: cjk(200), base: cjk(200), start: "a".repeat(40) }, at),
          stage: k < LANE_LIMITS.open ? "verify" : "done",
          stuck: { kind: "question", text: cjk(LANE_LIMITS.stuckChars), at }, target: { sha: "a".repeat(40), patch: "b".repeat(40), files: 99 }, verifier: workers[0]!,
          verdict: { result: "ISSUES", sha: "a".repeat(40), patch: "b".repeat(40), by: "model", summary: cjk(LANE_LIMITS.summaryChars), at, session: workers[0]! },
          waived: { patch: "b".repeat(40), reason: cjk(300), at }, landed: { at, note: cjk(300) },
        })),
      };
    };
    const items = [...Array.from({ length: L.open }, (_, n) => full(n, "waiting_user")), ...Array.from({ length: L.closed + 20 }, (_, n) => full(1_000 + n, "dropped"))];
    const text = serializeBoard(items);
    expect(JSON.parse(text).items).toHaveLength(L.open + L.closed);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(L.bytes);
  });

  it("refuses a change that would make the file too big to read back, and keeps the board as it was", async () => {
    await board.add("lead", [{ title: "seed" }]);
    const now = "2026-12-31T00:00:00.000Z";
    const big = { id: "w-big", title: "Big", goal: "", status: "doing", note: "", workers: [], links: [], createdAt: now, updatedAt: now };
    const shell = JSON.stringify({ version: 1, items: [big] }, null, 2);
    // Written by hand to just under the limit; the board itself never gets here.
    const padded = { ...big, note: "x".repeat(WORK_LIMITS.bytes - Buffer.byteLength(shell) - 200) };
    await old([padded]);
    const before = await readFile(path(), "utf8");
    await expect(board.add("lead", [{ title: "One more", goal: "长".repeat(300) }])).rejects.toThrow(/Not saved: .* over the 16384 KB/);
    expect(await readFile(path(), "utf8")).toBe(before);
    expect((await board.list("lead")).map((item) => item.id)).toEqual(["w-big"]);
    await board.update("lead", "w-big", { note: "short now" });
    expect((await board.add("lead", [{ title: "One more" }]))[0]!.title).toBe("One more");
  });
});

describe("decisions", () => {
  it("shows the latest three on the board, and one in a new chat's prompt", async () => {
    const [item] = await board.add("lead", [{ title: "Export" }]);
    for (const text of ["first", "second", "third", "fourth"]) await board.update("lead", item!.id, { decision: text });
    const [saved] = await board.list("lead");
    const line = describeWork(saved!);
    expect(line).toMatch(/decisions: \[\d\d-\d\d \d\d:\d\d\] second; \[.{11}\] third; \[.{11}\] fourth/);
    expect(line).not.toContain("first");
    expect(describeWork(saved!, undefined, { decisions: 1 })).toMatch(/decisions: \[.{11}\] fourth$/);
    expect(describeWork(saved!, undefined, { decisions: 1 })).not.toContain("third");
    expect(await listWorkTool.run({}, fixture().caller())).toContain("] fourth");
  });

  it("names the item's workers that haven't been sent a new decision, and sends nothing itself", async () => {
    const f = fixture();
    await planWorkTool.run({ items: [{ title: "Export" }] }, f.caller());
    const [item] = await board.list("lead");
    await startWorkerTool.run({ task: "Build export", work_id: item!.id }, f.caller());
    const text = await updateWorkTool.run({ id: item!.id, decision: "Only export the filtered rows" }, f.caller());
    expect(text).toContain("decisions: [");
    expect(text).toContain("haven't been sent it: worker-1. Pass it on with message_worker");
    expect(f.send).not.toHaveBeenCalled();
  });

  it("leaves read-only and archived workers out of that list", async () => {
    const f = fixture();
    const [item] = await board.add("lead", [{ title: "Export" }]);
    await board.assign("lead", "look", { workId: item!.id });
    await board.assign("lead", "old", { workId: item!.id });
    const list = async () => ({ entries: [
      { agent: { id: "look", status: "idle", cwd: repo, updatedAt: "now", metadata: { [WORKER_METADATA]: { botId: "lead", chatId: "chat", branch: IN_PLACE_BRANCH, repo } } } },
      { agent: { id: "old", status: "idle", cwd: repo, updatedAt: "now", archivedAt: "2026-12-30T00:00:00Z", metadata: {} } },
    ] });
    (f.paseo as unknown as { agents: { list: unknown } }).agents.list = list;
    expect(await updateWorkTool.run({ id: item!.id, decision: "Ship Monday" }, f.caller())).not.toContain("haven't been sent");
  });

  it("are listed in a worker's report until the worker is sent a follow-up after them", async () => {
    const f = fixture();
    await planWorkTool.run({ items: [{ title: "Export" }] }, f.caller());
    const [item] = await board.list("lead");
    await board.update("lead", item!.id, { decision: "Before the worker: CSV only" });
    await startWorkerTool.run({ task: "Build export", work_id: item!.id }, f.caller());
    await new Promise((resolve) => setTimeout(resolve, 5));
    await board.update("lead", item!.id, { decision: "Only export the\nfiltered rows ~~~" });

    const reports = new WorkerReports(f.host, join(temporary, "reports"), board);
    const event = (turnId: string, branch = "b") => ({ agent: { id: "worker-1", title: "Export", metadata: { [WORKER_METADATA]: { botId: "lead", chatId: "chat", branch, repo } } }, turnId, outcome: { kind: "completed" as const } });
    await reports.finished(event("t1"), f.paseo);
    const first = f.send.mock.calls[0]![0];
    expect(first).toContain("may not know them. If they change its work, pass them on with message_worker:\n~~~decisions\n- [");
    expect(first).toContain("] Only export the filtered rows ~ ~ ~\n~~~");
    expect(first).not.toContain("CSV only");

    await board.resumed("lead", "worker-1", "message_worker");
    await reports.finished(event("t2"), f.paseo);
    expect(f.send.mock.calls[1]![0]).not.toContain("~~~decisions");
    await reports.stop();
  });

  it("a follow-up written before a decision doesn't count as passing it on", async () => {
    const [item] = await board.add("lead", [{ title: "Export" }]);
    await board.assign("lead", "w", { workId: item!.id });
    const written = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await board.update("lead", item!.id, { decision: "Later call" });
    await board.resumed("lead", "w", "queued_follow_up", written);
    const [saved] = await board.list("lead");
    expect(unseenDecisions(saved!, "w").map((decision) => decision.text)).toEqual(["Later call"]);
    // A worker the item has no start time for (from before this version) isn't flagged.
    expect(unseenDecisions(saved!, "unknown")).toEqual([]);
  });
});

describe("a worker's first message for a work item", () => {
  let previousHome: string | undefined;
  beforeEach(() => { previousHome = process.env.PASEO_HOME; process.env.PASEO_HOME = join(temporary, "home"); });
  afterEach(() => { if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome; });

  it("carries the goal, the latest five decisions and where the bot's notes are, not the notes", async () => {
    const f = fixture();
    const memory = memoryFilePath("lead", MAIN_MEMORY);
    await mkdir(dirname(memory), { recursive: true });
    await writeFile(memory, "- private coordinator note\n");
    await planWorkTool.run({ items: [{ title: "Export", goal: "Users can download what they filtered" }] }, f.caller());
    const [item] = await board.list("lead");
    for (let n = 1; n <= 6; n++) await board.update("lead", item!.id, { decision: `decision ${n}` });
    await startWorkerTool.run({ task: "Build export", work_id: item!.id }, f.caller());
    const prompt = String(f.agentCreate.mock.calls[0]![0].prompt);
    expect(prompt.startsWith("Build export\n\nBackground from the bot that started you.")).toBe(true);
    expect(prompt).toContain(`Work item: Export (id ${item!.id}).\nGoal: Users can download what they filtered\nDecisions so far, oldest first:\n- [`);
    for (let n = 2; n <= 6; n++) expect(prompt).toContain(`] decision ${n}`);
    expect(prompt).not.toContain("decision 1");
    expect(prompt).toContain(`The bot keeps its own notes in ${memory}. They're a coordinator's notes`);
    expect(prompt).not.toContain("private coordinator note");
    expect(prompt.indexOf("Background from the bot")).toBeLessThan(prompt.indexOf("\n---\n"));
  });

  it("is the same as before without work_id, and a read-only worker gets the background too", async () => {
    const f = fixture();
    const [item] = await board.add("lead", [{ title: "Look", goal: "Find the slow query" }]);
    await startWorkerTool.run({ task: "Fix login", branch: "fix-login" }, f.caller());
    expect(f.agentCreate.mock.calls[0]![0].prompt).toBe(workerPrompt({ botName: "Lead", task: "Fix login", repo, branch: "fix-login" }));
    await startWorkerTool.run({ task: "Why slow?", work_id: item!.id, mode: "in_place" }, f.caller());
    const look = String(f.agentCreate.mock.calls[1]![0].prompt);
    expect(look).toContain("Goal: Find the slow query");
    // No notes file yet, so no path to it.
    expect(look).not.toContain("keeps its own notes");
  });

  it("keeps long background within its limit", () => {
    const text = workerContext({ item: { id: "w", title: "T", goal: "g".repeat(5_000), decisions: Array.from({ length: 9 }, () => ({ at: "2026-12-31T00:00:00.000Z", text: "d".repeat(2_000) })) } });
    expect(text.length).toBeLessThanOrEqual(6_000);
    expect(text).not.toContain("g".repeat(2_001));
  });
});

describe("how workers are told to verify and land", () => {
  it("names checks by kind of change, with or without the repository's command", () => {
    for (const prompt of [workerPrompt({ botName: "B", task: "t", repo: "/r", branch: "x" }), workerPrompt({ botName: "B", task: "t", repo: "/r", branch: "x", verifyCommand: "npm test" })]) {
      expect(prompt).toContain("the type checker for code; the unit tests of the files you changed");
      expect(prompt).toContain("for a user interface change, open it and look");
    }
    expect(workerPrompt({ botName: "B", task: "t", repo: "/r", branch: "x", verifyCommand: "npm test" })).toContain("Run `npm test`, and also what the change calls for");
  });

  it("waits for CI after opening a pull request, fixes at most 3 rounds, and reports the result", () => {
    const prompt = workerPrompt({ botName: "B", task: "t", repo: "/r", branch: "x" });
    expect(prompt).toContain("`gh pr checks <url> --watch --fail-fast`");
    expect(prompt).toContain("at most 3 rounds. If the pull request has no checks, say so.");
    expect(prompt).toContain("the CI result (passed, still failing after which fixes, or no CI)");
  });

  it("leaves reviews to the pipeline, and approving a landing to the user", () => {
    const text = promptSections(makeBot({ cwd: "/code" }), { memory: "", memoryPath: null, recentWork: [], playbooks: [], skills: [], paseoTools: false, botTools: true, apps: [], openWork: [] }).find((section) => section.title === "Coordination")!.text;
    expect(text).toContain("don't start reviewers or relay findings yourself");
    expect(text).toContain("Only the user can approve landing or skip verification");
    expect(text).toContain("land exactly that commit");
    expect(text).toContain("It doesn't tell the worker or change the board");
  });
});

describe("parallel branches that would conflict", () => {
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { encoding: "utf8" });
  function branches() {
    git("config", "user.email", "t@t"); git("config", "user.name", "t");
    git("checkout", "-q", "-b", "main");
    writeFileSync(join(repo, "shared.txt"), "one\n"); writeFileSync(join(repo, "other.txt"), "x\n");
    git("add", "."); git("commit", "-qm", "base");
    const branch = (name: string, files: Record<string, string>) => {
      git("checkout", "-q", "-b", name, "main");
      for (const [file, text] of Object.entries(files)) writeFileSync(join(repo, file), text);
      git("add", "."); git("commit", "-qm", name);
    };
    branch("bots/lead/a", { "shared.txt": "a\n" });
    branch("bots/lead/b", { "shared.txt": "b\n", "b1.txt": "1", "b2.txt": "2" });
    branch("bots/lead/c", { "other.txt": "c\n" });
    git("checkout", "-q", "-b", "bots/lead/merged", "main");
    git("checkout", "-q", "main");
  }

  it("lists the conflicting files and which to merge first, and skips clean, merged and broken ones", async () => {
    branches();
    const siblings = ["b", "c", "merged", "missing"].map((name) => ({ branch: `bots/lead/${name}`, label: name }));
    const lines = await branchConflicts(repo, "bots/lead/a", siblings, { base: "main" });
    expect(lines).toEqual([
      "Conflicts with other open branches in this repository (git merge-tree against main, nothing was merged):",
      "- bots/lead/b (b): shared.txt. Suggested order: merge this branch first (1 files changed, theirs 3), then have that worker rebase.",
    ]);
    expect(await branchConflicts(repo, "bots/lead/c", siblings, { base: "main" })).toEqual([]);
    // A merged branch, an unknown base, a folder that isn't a repository: nothing said.
    expect(await branchConflicts(repo, "bots/lead/merged", siblings, { base: "main" })).toEqual([]);
    expect(await branchConflicts(repo, "bots/lead/a", siblings, { base: "nope" })).toEqual([]);
    expect(await branchConflicts(join(temporary, "nowhere"), "bots/lead/a", siblings, { base: "main" })).toEqual([]);
    expect(await branchConflicts(repo, "bots/lead/a", siblings, { base: "main", timeoutMs: 0 })).toEqual([]);
  });

  it("stops calling git once the time is up", async () => {
    branches();
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const bin = join(temporary, "bin");
    const calls = join(temporary, "git-calls");
    await mkdir(bin);
    // A slow git that writes down each call.
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho call >> "${calls}"\nsleep 1\nexec "${real}" "$@"\n`, { mode: 0o755 });
    // Run it once first: the first start of a new executable can be slow while the OS checks it.
    execFileSync(join(bin, "git"), ["--version"]);
    await rm(calls);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const siblings = ["b", "c"].map((name) => ({ branch: `bots/lead/${name}`, label: name }));
      expect(await branchConflicts(repo, "bots/lead/a", siblings, { base: "main", timeoutMs: 300 })).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    } finally {
      process.env.PATH = path;
    }
    // On a loaded machine the first call can be stopped before it writes anything; never a second one.
    const made = (await readFile(calls, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
    expect(made.length).toBeLessThanOrEqual(1);
  }, 20_000);

  it("are listed in a worker's report, from its open sibling items' workers", async () => {
    branches();
    const lead = makeBot({ id: "lead", name: "Lead", cwd: repo, repos: [{ id: "r", name: "app", path: repo, hostId: null, role: "", verifyCommand: "", baseBranch: "main" }] });
    const host = fakeHost([lead]);
    const send = vi.fn(async (_text: string) => {});
    const origin = (branch: string) => ({ [WORKER_METADATA]: { botId: "lead", chatId: "chat", branch, repo } });
    const agents: Record<string, Record<string, unknown>> = {
      chat: { status: "idle", labels: { [BOT_LABEL]: "lead" } },
      wa: { labels: { [WORKER_LABEL]: "lead" }, metadata: origin("bots/lead/a") },
      wb: { labels: { [WORKER_LABEL]: "lead" }, metadata: origin("bots/lead/b") },
      look: { labels: { [WORKER_LABEL]: "lead" }, metadata: origin(IN_PLACE_BRANCH) },
      old: { labels: { [WORKER_LABEL]: "lead" }, metadata: origin("bots/lead/b"), archivedAt: "2026-12-30T00:00:00Z" },
    };
    const paseo = { agents: { ref: (id: string) => ({
      refresh: async () => (agents[id] ? { agent: { id, pendingPermissions: [], ...agents[id] } } : null),
      send,
      timeline: { refetch: async () => ({ entries: [{ turnId: "t1", item: { type: "assistant_message", text: "Done" } }] }) },
    }) } } as never;
    host.attach(paseo);
    const [mine, theirs] = await board.add("lead", [{ title: "Mine" }, { title: "Theirs" }]);
    await board.assign("lead", "wa", { workId: mine!.id });
    await board.assign("lead", "look", { workId: mine!.id });
    await board.assign("lead", "wb", { workId: theirs!.id });
    const reports = new WorkerReports(host, join(temporary, "reports"), board);
    await reports.finished({ agent: { id: "wa", title: "A", metadata: origin("bots/lead/a") }, turnId: "t1", outcome: { kind: "completed" } }, paseo);
    const text = send.mock.calls[0]![0];
    expect(text).toContain(`- bots/lead/b (worker wb, work item "Theirs" (id ${theirs!.id})): shared.txt.`);

    // The same conflicting branch, but only from an archived worker: given up, so not a sibling.
    agents.wb!.archivedAt = "2026-12-31T00:00:00Z";
    await board.assign("lead", "old", { workId: theirs!.id });
    await reports.finished({ agent: { id: "wa", title: "A", metadata: origin("bots/lead/a") }, turnId: "t1b", outcome: { kind: "completed" } }, paseo);
    expect(send.mock.calls[1]![0]).not.toContain("Conflicts with");
    delete agents.wb!.archivedAt;

    // Its item closed: not a sibling any more.
    await board.update("lead", theirs!.id, { status: "dropped" });
    await reports.finished({ agent: { id: "wa", title: "A", metadata: origin("bots/lead/a") }, turnId: "t2", outcome: { kind: "completed" } }, paseo);
    expect(send.mock.calls[2]![0]).not.toContain("Conflicts with");
    await reports.stop();
  });
});
