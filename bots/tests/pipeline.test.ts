import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { snapshotLane, startCommit } from "../server/lane-git";
import { MainGuard } from "../server/main-guard";
import { Instructions, Pipeline, type LaneAction } from "../server/pipeline";
import { WorkBoard } from "../server/work-board";
import { startVerifier, WorkerReports } from "../server/workers";
import { laneChoices, workTimeline } from "../client/WorkPipeline";
import { docsOnly, laneNeedsPerson, MAX_ROUNDS, newLane, slowestLane, STUCK_TO_PERSON_MS, verifierResult, workerResult } from "../shared/pipeline";
import { groupWork } from "../shared/work-groups";
import { IN_PLACE_BRANCH, VERIFIER_METADATA, WORKER_LABEL, WORKER_METADATA, type WorkerOrigin } from "../shared/workers";
import { fakeHost, makeBot } from "./helpers";

vi.mock("@getpaseo/plugin/client", () => ({ useRpc: vi.fn() }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", Modal: "Modal", TextInput: "TextInput" }));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default } }));
vi.mock("../client/panel/controls", () => ({}));
vi.mock("../client/native", () => ({ errorText: String, confirmDialog: vi.fn() }));

const AT = "2027-01-01T00:00:00.000Z";
let temporary: string;
let repo: string;
let board: WorkBoard;

const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-C", repo, ...args], { encoding: "utf8" }).trim();
function commit(file: string, text: string | Buffer, message = file) {
  writeFileSync(join(repo, file), text);
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

beforeEach(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-pipeline-")));
  repo = join(temporary, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  commit("a.ts", "one\ntwo\nthree\n");
  git("checkout", "-q", "-b", "work");
  board = new WorkBoard(() => join(temporary, "work"));
});
afterEach(() => rm(temporary, { recursive: true, force: true }));

describe("what sessions say", () => {
  it("reads the verdict from the end of a reply, whatever Markdown is around it", () => {
    expect(workerResult("All good.\n\nRESULT: DONE")).toBe("DONE");
    expect(workerResult("Which one?\n**RESULT: BLOCKED**\n")).toBe("BLOCKED");
    expect(verifierResult("> `VERDICT: PASS`")).toBe("PASS");
    expect(verifierResult("VERDICT：ISSUES")).toBe("ISSUES");
  });

  it("doesn't take a mention, an early line or another word for one", () => {
    expect(workerResult("I'll end with RESULT: DONE when finished.")).toBeNull();
    expect(workerResult(`RESULT: DONE\n${"more\n".repeat(10)}`)).toBeNull();
    expect(verifierResult("VERDICT: PASSABLE")).toBeNull();
    expect(verifierResult("VERDICT: PASS\n...\nVERDICT: ISSUES")).toBe("ISSUES");
  });

  it("skips verification for prose only, not for instructions agents follow", () => {
    expect(docsOnly(["docs/a.md", "README.md"])).toBe(true);
    for (const file of ["a.ts", "CLAUDE.md", "skills/x/notes.md", ".claude/rules.md", "requirements.txt", "CMakeLists.txt"]) expect(docsOnly(["README.md", file]), file).toBe(false);
    expect(docsOnly([])).toBe(false);
  });
});

describe("what a branch holds", () => {
  const snap = () => snapshotLane(repo, { base: "main", start: "" });

  it("knows the same change after a rebase, and a different one after an edit", async () => {
    commit("b.ts", "new\n");
    const before = await snap();
    expect(before).toMatchObject({ files: ["b.ts"], uncommitted: [] });
    git("checkout", "-q", "main"); commit("c.ts", "elsewhere\n"); git("checkout", "-q", "work"); git("rebase", "-q", "main");
    const rebased = await snap();
    expect(rebased.sha).not.toBe(before.sha);
    expect(rebased.patch).toBe(before.patch);
    commit("b.ts", "new \n");
    expect((await snap()).patch).not.toBe(before.patch);
  });

  it("sees a binary file's contents change", async () => {
    commit("i.bin", Buffer.from([0, 1, 2]));
    const before = await snap();
    commit("i.bin", Buffer.from([0, 1, 3]));
    expect((await snap()).patch).not.toBe(before.patch);
  });

  it("starts from a base given as a full or short commit SHA", async () => {
    git("checkout", "-q", "main");
    const root = git("rev-parse", "HEAD");
    commit("later.ts", "on main, after the start\n");
    git("checkout", "-q", "-b", "from-sha", root);
    commit("b.ts", "new\n");
    for (const base of [root, root.slice(0, 7)]) {
      const start = await startCommit(repo, base);
      expect(start).toBe(root);
      expect(await snapshotLane(repo, { base, start: "" })).toMatchObject({ from: root, files: ["b.ts"] });
      expect(await snapshotLane(repo, { base, start })).toMatchObject({ from: root, files: ["b.ts"] });
    }
  });

  it("still knows where it started after its base branch is deleted", async () => {
    git("branch", "-q", "temp", "main");
    const start = await startCommit(repo, "temp");
    expect(start).toBe(git("rev-parse", "main"));
    commit("b.ts", "new\n");
    git("branch", "-q", "-D", "temp");
    expect(await snapshotLane(repo, { base: "temp", start })).toMatchObject({ from: start, files: ["b.ts"] });
  });

  it("reads a base that is both a branch name and a commit as the branch", async () => {
    const root = git("rev-parse", "HEAD");
    const name = root.slice(0, 7);
    git("checkout", "-q", "main");
    const tip = commit("later.ts", "on main\n");
    git("branch", "-q", name, tip);
    expect(await startCommit(repo, name)).toBe(tip);
    expect(await startCommit(repo, "no-such-branch")).toBe("");
  });

  it("reports no change, and changes that aren't committed", async () => {
    expect((await snap()).patch).toBe("");
    writeFileSync(join(repo, "a.ts"), "changed\n");
    expect((await snap()).uncommitted).toEqual(["a.ts"]);
  });
});

/** A bot with one item and one worker on a real branch; sessions are faked. */
async function setup(options: { verifyProvider?: string } = {}) {
  const bot = makeBot({ id: "lead", name: "Lead", model: "opus", cwd: repo, repos: [{ id: "r", name: "r", path: repo, hostId: null, role: "", verifyCommand: "npm test", baseBranch: "main", ...options }] });
  const host = fakeHost([bot]);
  const agents: Record<string, Record<string, unknown>> = {
    worker: { status: "idle", model: "opus", provider: "claude", metadata: { [WORKER_METADATA]: { botId: "lead", chatId: "chat", branch: "work", repo } } },
    chat: { status: "running", labels: { "paseo-bots.bot": "lead" } },
  };
  const replies: Record<string, { turnId: string; text: string }> = {};
  const sent: { id: string; text: string }[] = [];
  const create = vi.fn(async (input: { metadata: Record<string, unknown>; labels: Record<string, string>; config: { provider: string }; prompt: string }) => {
    const id = `verifier-${create.mock.calls.length}`;
    agents[id] = { status: "running", metadata: input.metadata, labels: input.labels, model: input.config.provider.split("/")[1] };
    return { id };
  });
  const paseo = {
    workspaces: { open: async () => ({ id: "w", agents: { create } }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "antigravity", enabled: true, status: "ready", models: [{ id: "gemini", isDefault: true }] }] }) },
    agents: {
      list: async () => ({ entries: [] }),
      ref: (id: string) => ({
        refresh: async () => (agents[id] ? { agent: { id, title: id, cwd: repo, updatedAt: AT, pendingPermissions: [], labels: { [WORKER_LABEL]: "lead" }, metadata: {}, ...agents[id] } } : null),
        send: async (text: string) => { sent.push({ id, text }); },
        archive: async () => { agents[id]!.archivedAt = AT; return { archivedAt: AT }; },
        unarchive: async () => { delete agents[id]!.archivedAt; },
        timeline: { refetch: async () => ({ entries: replies[id] ? [{ turnId: replies[id].turnId, item: { type: "assistant_message", text: replies[id].text } }] : [] }) },
      }),
    },
  } as never;
  host.attach(paseo);
  const reports = new WorkerReports(host, join(temporary, "reports"), board);
  const notice = vi.spyOn(reports, "notice").mockResolvedValue(true);
  const landed = vi.fn(async (): Promise<"remote" | "local" | null> => null);
  const pipeline = new Pipeline(host, board, reports, new Instructions(() => join(temporary, "instructions")), { snapshot: snapshotLane, landed, startVerifier });
  reports.pipeline = pipeline;
  const [created] = await board.add("lead", [{ title: "Login", goal: "No 500s" }]);
  await pipeline.instructions.add("worker", "Fix the login page.");
  await board.assign("lead", "worker", { workId: created!.id }, { repo, branch: "work", base: "main" });
  let turns = 0;
  const end = async (id: string, text: string, outcome: Record<string, unknown> = { kind: "completed" }) => {
    agents[id]!.status = "idle";
    replies[id] = { turnId: `t${++turns}`, text };
    await reports.finished({ agent: { id, title: id, metadata: agents[id]!.metadata as never }, turnId: `t${turns}`, outcome: outcome as never }, paseo);
  };
  const item = async () => (await board.list("lead", true)).find((entry) => entry.id === created!.id)!;
  const lane = async () => (await item()).lanes!.find((entry) => entry.worker === "worker")!;
  const act = async (action: LaneAction, text?: string) => pipeline.act(paseo, { botId: "lead", workId: created!.id, workerId: "worker", action, text, patch: (await lane()).target?.patch ?? "" });
  const step = (action: "submit" | "landed" | "drop") => pipeline.step(paseo, { botId: "lead", chatId: "chat", workId: created!.id, workerId: "worker", action, note: "checked" });
  /** What the bot has been told, delivered or waiting for its chat to be free. */
  const told = async () => { agents.chat!.status = "idle"; await reports.retry(); agents.chat!.status = "running"; return sent.filter((message) => message.id === "chat").map((message) => message.text); };
  const toWorker = () => sent.filter((message) => message.id === "worker").map((message) => message.text);
  return { bot, agents, create, paseo, reports, notice, landed, pipeline, end, item, lane, act, step, told, toWorker, id: created!.id };
}

describe("a change on its way", () => {
  it("goes from commit through findings, a fix and a pass to the person, without the bot carrying messages", async () => {
    const f = await setup();
    commit("b.ts", "bug\n");
    await f.end("worker", "Did it.\nRESULT: DONE");
    expect(await f.lane()).toMatchObject({ stage: "verify", verifier: "verifier-1", target: { files: 1 } });
    const started = f.create.mock.calls[0]![0];
    expect(started.metadata).toMatchObject({ [VERIFIER_METADATA]: "worker", [WORKER_METADATA]: { branch: IN_PLACE_BRANCH } });
    expect(started.prompt).toContain("Fix the login page.");
    expect(started.prompt).toContain("`npm test`");
    expect(started.prompt).not.toContain("Did it.");
    expect(groupWork([await f.item()]).needsYou).toEqual([]);

    await f.end("verifier-1", "b.ts:1 crashes on empty input\nVERDICT: ISSUES");
    expect(await f.lane()).toMatchObject({ stage: "build", round: 1, verifier: null, verdict: { result: "ISSUES", session: "verifier-1" } });
    expect(f.toWorker()).toHaveLength(1);
    expect(f.toWorker()[0]).toContain("crashes on empty input");
    expect(await f.told()).toEqual([]);

    commit("b.ts", "fixed\n");
    await f.end("worker", "Fixed.\nRESULT: DONE");
    expect(await f.lane()).toMatchObject({ stage: "verify", verifier: "verifier-2" });
    expect(f.create.mock.calls[1]![0].prompt).toContain("crashes on empty input");
    await f.end("verifier-2", "Ran npm test: 3 passed.\nVERDICT: PASS");
    expect(await f.lane()).toMatchObject({ stage: "land", verdict: { result: "PASS", by: "opus" }, approved: null });
    expect(groupWork([await f.item()]).needsYou).toHaveLength(1);
    expect((await f.told()).join()).toContain("waits for the user to approve landing");
  });

  it("lets only the person approve, and only the patch they saw", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "VERDICT: PASS");
    await expect(f.step("landed")).rejects.toThrow("hasn't approved");
    await expect(board.update("lead", f.id, { status: "done", note: "merged it" })).rejects.toThrow("aren't through the pipeline");
    await expect(f.pipeline.act(f.paseo, { botId: "lead", workId: f.id, workerId: "worker", action: "approve", patch: "older" })).rejects.toThrow("刚刚变了");
    await f.act("approve");
    expect(f.notice.mock.calls[0]![3]).toContain(git("rev-parse", "HEAD"));
    expect(groupWork([await f.item()]).needsYou).toEqual([]);
    await f.step("landed");
    expect(await f.lane()).toMatchObject({ stage: "live", landed: { note: "checked" } });
    await expect(board.update("lead", f.id, { status: "done", note: "works" })).rejects.toThrow("confirming a landed change");
    await f.act("confirm");
    expect(await f.item()).toMatchObject({ status: "done", note: "你确认线上正常。" });
  });

  it("sends a landed change that doesn't work back to its author, and through every step again", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "VERDICT: PASS");
    await expect(f.act("broken", "too early")).rejects.toThrow("不在这一步");
    await f.act("approve");
    await f.step("landed");
    await expect(f.act("broken")).rejects.toThrow("哪里不对");
    await f.act("broken", "The list is still out of order");
    expect(await f.lane()).toMatchObject({ stage: "build", round: 0, approved: null, verdict: null, stuck: null });
    expect(f.toWorker().at(-1)).toContain("still out of order");
    expect(f.notice.mock.calls.at(-1)![3]).toContain("don't send it yourself");
    expect(workTimeline(await f.item())[0]!.text).toBe("决定：复验发现问题：The list is still out of order");
    // The same commit again isn't a fix that already passed.
    await f.end("worker", "RESULT: DONE");
    expect(await f.lane()).toMatchObject({ stage: "verify", verifier: "verifier-2" });
    expect(f.create.mock.calls[1]![0].prompt).toContain("still out of order");
  });

  it("has the bot start over when a broken change's worktree is gone", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "VERDICT: PASS");
    await f.act("approve");
    await f.step("landed");
    f.agents.worker!.cwd = join(temporary, "gone");
    await f.act("broken", "crashes");
    expect(await f.lane()).toMatchObject({ stage: "build", stuck: { kind: "stopped" } });
    expect(f.toWorker()).toEqual([]);
    expect(f.notice.mock.calls.at(-1)![3]).toContain("with replaces set to worker");
  });

  it("won't approve a branch that moved after it passed", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "VERDICT: PASS");
    commit("b.ts", "sneaked in\n");
    await expect(f.act("approve")).rejects.toThrow("验收之后分支又改了");
    expect(await f.lane()).toMatchObject({ approved: null, stuck: { kind: "question" } });
    await f.act("retry");
    expect(await f.lane()).toMatchObject({ stage: "verify", verifier: "verifier-2" });
  });

  it("checks again when the branch changed under the verifier", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    commit("b.ts", "y\n");
    await f.end("verifier-1", "VERDICT: PASS");
    expect(await f.lane()).toMatchObject({ stage: "verify", verifier: "verifier-2", verdict: null });
    // The first one has nothing more to say about it.
    await f.end("verifier-1", "VERDICT: PASS");
    expect(await f.lane()).toMatchObject({ stage: "verify", verifier: "verifier-2" });
  });

  it("keeps a pass and an approval through a rebase", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "VERDICT: PASS");
    await f.act("approve");
    git("checkout", "-q", "main"); commit("c.ts", "z\n"); git("checkout", "-q", "work"); git("rebase", "-q", "main");
    await board.resumed("lead", "worker", "message_worker");
    await f.end("worker", "Rebased.\nRESULT: DONE");
    expect(f.create).toHaveBeenCalledOnce();
    expect(await f.lane()).toMatchObject({ stage: "land", target: { sha: git("rev-parse", "HEAD") } });
    expect((await f.told()).at(-1)).toContain("the user approved landing");
  });

  it(`asks the person after ${MAX_ROUNDS} failed rounds, and goes on with what they say`, async () => {
    const f = await setup();
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      commit("b.ts", `try ${round}\n`);
      await f.end("worker", "RESULT: DONE");
      await f.end(`verifier-${round}`, "still broken\nVERDICT: ISSUES");
    }
    expect(await f.lane()).toMatchObject({ stage: "verify", stuck: { kind: "rounds" } });
    expect(f.toWorker()).toHaveLength(MAX_ROUNDS - 1);
    expect(groupWork([await f.item()]).needsYou).toHaveLength(1);
    await expect(f.act("return")).rejects.toThrow("要改什么");
    await f.act("return", "Drop the cache, keep it simple");
    expect(await f.lane()).toMatchObject({ stage: "build", round: 0, stuck: null });
    expect(f.toWorker().at(-1)).toContain("Drop the cache");
  });

  it("lets the person waive a check, with a reason", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "No network.\nVERDICT: BLOCKED");
    expect(await f.lane()).toMatchObject({ stuck: { kind: "verifier", text: "没法验收：No network." } });
    await expect(f.act("waive")).rejects.toThrow("为什么");
    await f.act("waive", "checked it myself");
    expect(await f.lane()).toMatchObject({ stage: "land", waived: { reason: "checked it myself" } });
    await f.act("approve");
  });

  it("lets the bot hand a change in again after its verifier broke", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await expect(f.step("submit")).rejects.toThrow("being verified already");
    await f.end("verifier-1", "", { kind: "failed", error: { message: "quota" } });
    expect(await f.lane()).toMatchObject({ stuck: { kind: "verifier" } });
    expect(await f.step("submit")).toContain("Handed in");
    expect(await f.lane()).toMatchObject({ stage: "verify", verifier: "verifier-2", stuck: null });
  });

  it("doesn't restart a check when someone chats with the author", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("worker", "As I said.\nRESULT: DONE");
    expect(f.create).toHaveBeenCalledOnce();
    expect(await f.lane()).toMatchObject({ verifier: "verifier-1" });
  });

  it.each([
    ["a question", "Which API?\nRESULT: BLOCKED", "question"],
    ["no marker", "I think so", "question"],
    ["nothing committed", "RESULT: DONE", "no_change"],
  ])("tells the bot about %s, and the person once it has waited", async (_name, reply, kind) => {
    const f = await setup();
    await f.end("worker", reply);
    const lane = await f.lane();
    expect(lane.stuck!.kind).toBe(kind);
    expect((await f.told()).join()).toContain("is stuck");
    expect(laneNeedsPerson(lane, Date.parse(lane.stuck!.at) + 1000)).toBe(false);
    expect(laneNeedsPerson(lane, Date.parse(lane.stuck!.at) + STUCK_TO_PERSON_MS + 1000)).toBe(true);
  });

  it("sends uncommitted work back to the bot, and a stopped session to a stop", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    writeFileSync(join(repo, "a.ts"), "left over\n");
    await f.end("worker", "RESULT: DONE");
    expect(await f.lane()).toMatchObject({ stuck: { kind: "uncommitted", text: expect.stringContaining("a.ts") } });
    await board.resumed("lead", "worker", "message_worker");
    await f.end("worker", "", { kind: "canceled" });
    expect(await f.lane()).toMatchObject({ stuck: { kind: "stopped" } });
  });

  it("needs no verifier for documents, but still the person", async () => {
    const f = await setup();
    commit("README.md", "words\n");
    await f.end("worker", "RESULT: DONE");
    expect(f.create).not.toHaveBeenCalled();
    expect(await f.lane()).toMatchObject({ stage: "land", verdict: { result: "SKIPPED" }, approved: null });
  });

  it("has the repository's provider check, and falls back to the bot's own model", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const other = await setup({ verifyProvider: "antigravity" });
    commit("b.ts", "x\n");
    await other.end("worker", "RESULT: DONE");
    expect(other.create.mock.calls[0]![0].config.provider).toBe("antigravity/gemini");
    other.create.mockRejectedValueOnce(new Error("signed out"));
    commit("b.ts", "y\n");
    await other.end("verifier-1", "VERDICT: PASS");
    expect(other.create.mock.calls.at(-1)![0].config.provider).toBe("claude/opus");
  });

  it.each([
    ["says it's out of quota", "You have exhausted your quota on this model.", undefined],
    ["fails", "", { kind: "failed", error: { message: "signed out" } }],
  ])("has the bot's own model check, once, when the repository's provider %s", async (_name, reply, outcome) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup({ verifyProvider: "antigravity" });
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", reply, outcome);
    expect(f.create.mock.calls.map(([input]) => input.config.provider)).toEqual(["antigravity/gemini", "claude/opus"]);
    expect(await f.lane()).toMatchObject({ stage: "verify", verifier: "verifier-2", stuck: null, round: 0 });
    expect(await f.told()).toEqual([]);
    await f.end("verifier-2", "Out of quota too.");
    expect(f.create).toHaveBeenCalledTimes(2);
    expect(await f.lane()).toMatchObject({ verifier: null, stuck: { kind: "verifier", text: expect.stringContaining("Out of quota too.") } });
  });

  it("keeps a verifier's reason for not being able to check", async () => {
    const f = await setup({ verifyProvider: "antigravity" });
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "HEAD moved.\nVERDICT: BLOCKED");
    expect(f.create).toHaveBeenCalledOnce();
    expect(await f.lane()).toMatchObject({ stuck: { kind: "verifier", text: expect.stringContaining("HEAD moved.") } });
  });

  it("lets a verifier build in the worktree it checks, and nowhere else in the project", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    const origin = f.create.mock.calls[0]![0].metadata[WORKER_METADATA] as WorkerOrigin;
    expect(origin).toMatchObject({ repo, branch: IN_PLACE_BRANCH });
    const guard = new MainGuard({ data: () => "/data", home: () => "/me" });
    const why = (path: string) => {
      const request = { name: "Write", detail: { type: "write", filePath: path } };
      return guard.workerReason({ ...origin, repo: "/repo" }, { cwd: "/wt" }, request, { kind: "tool", tool: "Write", input: { file_path: path }, cwd: "/wt" });
    };
    expect(why("/wt/dist/out.js")).toBeNull();
    expect(why("/repo/a.ts")).not.toBeNull();
  });

  it("drops a branch that was replaced", async () => {
    const f = await setup();
    await board.assign("lead", "second", { workId: f.id }, { repo, branch: "b2", replaces: "worker" });
    expect((await f.item()).lanes!.map((lane) => lane.stage)).toEqual(["dropped", "build"]);
  });
});

describe("events that never came", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }); });
  afterEach(() => { vi.useRealTimers(); });
  const later = () => vi.setSystemTime(Date.now() + 10 * 60_000);

  it("picks up a turn that ended while the plugin reloaded, once", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    later();
    await f.pipeline.sweep(f.paseo); // still running
    expect(await f.lane()).toMatchObject({ verifier: "verifier-1", stuck: null });
    f.agents["verifier-1"]!.status = "closed";
    await f.pipeline.sweep(f.paseo);
    expect(await f.lane()).toMatchObject({ stuck: { kind: "stopped" } });
    await f.pipeline.sweep(f.paseo);
    expect(f.notice).toHaveBeenCalledOnce();
  });

  it("starts one verifier when two sweeps overlap on a change that has none", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await board.moveLane("lead", "worker", "pipeline", (lane) => { lane.verifier = null; });
    later();
    await Promise.all([f.pipeline.sweep(f.paseo), f.pipeline.sweep(f.paseo, { merged: true })]);
    expect(f.create).toHaveBeenCalledTimes(2);
  });

  it("notices an approved change was merged, and has the bot check it", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "VERDICT: PASS");
    f.landed.mockResolvedValue("remote");
    await f.pipeline.sweep(f.paseo, { merged: true });
    expect(await f.lane()).toMatchObject({ stage: "land" });
    await f.act("approve");
    await f.pipeline.sweep(f.paseo, { merged: true });
    expect(await f.lane()).toMatchObject({ stage: "live" });
    expect(f.notice.mock.calls.at(-1)![3]).toContain("is in its base branch");
    expect(await f.lane()).toMatchObject({ landed: { note: "已进目标分支" } });
  });

  it("notices a landing in a local branch on any sweep, and says it isn't pushed", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "VERDICT: PASS");
    await f.act("approve");
    f.landed.mockResolvedValue("local");
    await f.pipeline.sweep(f.paseo);
    expect(await f.lane()).toMatchObject({ stage: "live", landed: { note: "已进本地目标分支，还没推送" } });
    expect(f.notice.mock.calls.at(-1)![3]).toContain("not on the remote");
  });
});

describe("what the board offers", () => {
  const lane = (patch: object) => ({ ...newLane({ worker: "w", repo: "/r", branch: "b" }, AT), ...patch });
  const acts = (patch: object, all = false) => laneChoices(lane(patch), all).map((choice) => choice.act);

  it("offers the decision the stage needs", () => {
    const target = { sha: "s", patch: "p", files: 1 };
    expect(acts({})).toEqual([]);
    expect(acts({ stage: "land", target })).toEqual(["approve", "return"]);
    expect(acts({ stage: "land", target, approved: { patch: "p", at: AT } })).toEqual(["landed"]);
    expect(acts({ stage: "live" })).toEqual(["confirm", "broken"]);
    expect(acts({ stuck: { kind: "rounds", text: "", at: AT } }, true)).toEqual(["return", "retry", "waive", "drop"]);
  });

  it("shows an item by its stuck or slowest branch", () => {
    const building = lane({ worker: "1" }); const landing = lane({ worker: "2", stage: "land" }); const stuck = lane({ worker: "3", stage: "land", stuck: { kind: "error", text: "", at: AT } });
    expect(slowestLane([landing, building])!.worker).toBe("1");
    expect(slowestLane([landing, building, stuck])!.worker).toBe("3");
    expect(slowestLane([lane({ stage: "done" })])).toBeNull();
  });

  it("tells an item's story newest first", async () => {
    const f = await setup();
    commit("b.ts", "x\n");
    await f.end("worker", "RESULT: DONE");
    await f.end("verifier-1", "VERDICT: PASS");
    await f.act("approve");
    const lines = workTimeline(await f.item()).map((entry) => entry.text);
    expect(lines).toContain("你同意落地");
    expect(lines.indexOf("你同意落地")).toBeLessThan(lines.indexOf("验收通过"));
    expect(lines.at(-1)).toBe("待开始（主对话）");
  });

  it("keeps the order of things that happened in the same millisecond", async () => {
    const item = { ...(await (await setup()).item()), lanes: [] };
    item.history = [{ at: AT, from: null, to: "todo", by: "plan_work" }, { at: AT, from: "todo", to: "doing", by: "user" }];
    item.decisions = [{ at: AT, text: "Sort by date" }];
    expect(workTimeline(item).map((entry) => entry.text)).toEqual(["决定：Sort by date", "进行中（你）", "待开始（主对话）"]);
  });
});
