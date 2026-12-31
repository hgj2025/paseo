import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PullRequestWatch, readPullRequest, watchedPullRequests } from "../server/pr-watch";
import { tidyAll } from "../server/tidy";
import { WorkBoard } from "../server/work-board";
import { WorkerReports } from "../server/workers";
import { BOT_LABEL } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { fakeHost, makeBot } from "./helpers";

let temporary: string;
let board: WorkBoard;
beforeEach(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-prs-")));
  board = new WorkBoard(() => join(temporary, "work"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(temporary, { recursive: true, force: true });
});

const URL = "https://github.com/acme/web/pull/7";
const run = (name: string, conclusion: string | null, status = "COMPLETED") => ({ __typename: "CheckRun", name, status, conclusion });
function pr(patch: Record<string, unknown> = {}) {
  return { state: "OPEN", reviewDecision: "", headRefOid: "sha1", statusCheckRollup: [run("test", null, "IN_PROGRESS")], latestReviews: [], comments: [], ...patch };
}

describe("what a pull request looks like between looks", () => {
  it("reads check runs and commit statuses, and counts review bots but not passers-by", () => {
    const state = readPullRequest(pr({
      statusCheckRollup: [run("test", "FAILURE"), run("lint", "SUCCESS"), { __typename: "StatusContext", context: "ci/legacy", state: "ERROR" }, run("skip", "SKIPPED")],
      latestReviews: [
        { author: { login: "paseo-bot" }, authorAssociation: "CONTRIBUTOR", state: "CHANGES_REQUESTED" },
        { author: { login: "drive-by" }, authorAssociation: "NONE", state: "CHANGES_REQUESTED" },
      ],
      comments: [{ authorAssociation: "OWNER" }, { authorAssociation: "FIRST_TIME_CONTRIBUTOR" }, { authorAssociation: "CONTRIBUTOR" }],
    }));
    expect(state).toMatchObject({ ci: "fail", failed: ["ci/legacy", "test"], reviews: ["paseo-bot:CHANGES_REQUESTED"], comments: 2 });
    expect(readPullRequest(pr()).ci).toBe("pending");
    expect(readPullRequest(pr({ statusCheckRollup: [run("a", "SUCCESS"), { context: "b", state: "SUCCESS" }] })).ci).toBe("pass");
    expect(readPullRequest(pr({ statusCheckRollup: [] })).ci).toBe("none");
  });

  it("watches the GitHub pull requests of open items only", async () => {
    const [open, closed, gitlab] = await board.add("lead", [{ title: "Open" }, { title: "Closed" }, { title: "GitLab" }]);
    await board.update("lead", open!.id, { link: `${URL}/files` });
    await board.update("lead", closed!.id, { link: "https://github.com/acme/web/pull/8" });
    await board.update("lead", closed!.id, { status: "done", note: "merged" });
    await board.update("lead", gitlab!.id, { link: "https://gitlab.com/acme/web/-/merge_requests/3" });
    expect(watchedPullRequests(await board.list("lead", true)).map(({ url }) => url)).toEqual([URL]);
  });
});

describe("looking at pull requests on the tidy timer", () => {
  async function fixture() {
    const [item] = await board.add("lead", [{ title: "Login works" }]);
    await board.update("lead", item!.id, { status: "review", link: URL });
    let response: unknown = pr();
    const gh = vi.fn(async (_args: string[]) => JSON.stringify(response));
    const notice = vi.fn(async (_paseo: unknown, _botId: string, _key: string, _text: string) => true);
    const file = join(temporary, "pr-watch.json");
    const watch = () => new PullRequestWatch({ notice }, file, gh);
    const bot = { id: "lead", name: "Lead" };
    return { item: item!, gh, notice, file, watch, bot, set: (patch: Record<string, unknown>) => { response = pr(patch); } };
  }

  it("records a first look quietly, then tells the bot once per change, also after a restart", async () => {
    const f = await fixture();
    const watch = f.watch();
    expect(await watch.check(null as never, f.bot, board)).toEqual({ checked: 1, changed: 0 });
    expect(f.gh).toHaveBeenCalledWith(["pr", "view", URL, "--json", expect.any(String)]);
    expect(f.notice).not.toHaveBeenCalled();

    f.set({ statusCheckRollup: [run("test", "FAILURE")] });
    expect(await watch.check(null as never, f.bot, board)).toEqual({ checked: 1, changed: 1 });
    const text = f.notice.mock.calls[0]![3];
    expect(text).toContain(`${URL} (work item "Login works", id ${f.item.id}): CI failed: test.`);
    expect(text).toContain("didn't tell the workers or change the board");

    await watch.check(null as never, f.bot, board);
    await f.watch().check(null as never, f.bot, board);
    expect(f.notice).toHaveBeenCalledOnce();

    // A new push runs CI again: pending is no news, the same failure on the new commit is.
    f.set({ headRefOid: "sha2" });
    await watch.check(null as never, f.bot, board);
    expect(f.notice).toHaveBeenCalledOnce();
    f.set({ headRefOid: "sha2", statusCheckRollup: [run("test", "FAILURE")] });
    await watch.check(null as never, f.bot, board);
    expect(f.notice).toHaveBeenCalledTimes(2);

    f.set({ headRefOid: "sha3", statusCheckRollup: [run("test", "SUCCESS")], reviewDecision: "CHANGES_REQUESTED", latestReviews: [{ author: { login: "paseo-bot" }, authorAssociation: "CONTRIBUTOR", state: "CHANGES_REQUESTED" }] });
    await watch.check(null as never, f.bot, board);
    expect(f.notice.mock.calls[2]![3]).toContain("CI passed; review decision CHANGES_REQUESTED; new review from paseo-bot (CHANGES_REQUESTED).");

    // Someone without access comments: nothing to tell.
    f.set({ headRefOid: "sha3", statusCheckRollup: [run("test", "SUCCESS")], reviewDecision: "CHANGES_REQUESTED", latestReviews: [{ author: { login: "paseo-bot" }, authorAssociation: "CONTRIBUTOR", state: "CHANGES_REQUESTED" }], comments: [{ authorAssociation: "NONE" }] });
    await watch.check(null as never, f.bot, board);
    expect(f.notice).toHaveBeenCalledTimes(3);

    f.set({ state: "MERGED", headRefOid: "sha3", statusCheckRollup: [run("test", "SUCCESS")], reviewDecision: "CHANGES_REQUESTED", latestReviews: [{ author: { login: "paseo-bot" }, authorAssociation: "CONTRIBUTOR", state: "CHANGES_REQUESTED" }] });
    await watch.check(null as never, f.bot, board);
    expect(f.notice.mock.calls[3]![3]).toContain(": merged.");
    // Only the bot closes items.
    expect((await board.list("lead"))[0]!.status).toBe("review");
  });

  it("tries again next round when the bot couldn't be told", async () => {
    const f = await fixture();
    const watch = f.watch();
    await watch.check(null as never, f.bot, board);
    f.set({ statusCheckRollup: [run("test", "FAILURE")] });
    f.notice.mockResolvedValueOnce(false);
    expect((await watch.check(null as never, f.bot, board)).changed).toBe(0);
    await watch.check(null as never, f.bot, board);
    expect(f.notice).toHaveBeenCalledTimes(2);
    expect(f.notice.mock.calls[0]![2]).toBe(f.notice.mock.calls[1]![2]);
  });

  it("tells each change through the real reports, even in the same words, and a retried change once", async () => {
    const f = await fixture();
    const host = fakeHost([makeBot({ id: "lead" })]);
    const send = vi.fn(async (_id: string, _text: string, _options?: Record<string, unknown>) => {});
    const main = { id: "main", status: "idle", updatedAt: "2026-12-31T00:00:00Z", labels: { [BOT_LABEL]: "lead", [MAIN_CHAT_LABEL]: "true" }, pendingPermissions: [] };
    const paseo = {
      agents: {
        list: async () => ({ entries: [{ agent: main }] }),
        ref: (id: string) => ({ refresh: async () => (id === "main" ? { agent: main } : null), send: (text: string, options?: Record<string, unknown>) => send(id, text, options) }),
      },
    } as never;
    host.attach(paseo);
    const directory = join(temporary, "reports");
    let reports = new WorkerReports(host, directory);
    let watch = new PullRequestWatch(reports, f.file, f.gh);
    const comment = { authorAssociation: "OWNER" };
    const told = () => send.mock.calls.map((call) => call[1].split("\n")[1]);

    await watch.check(paseo, f.bot, board);
    f.set({ comments: [comment] });
    await watch.check(paseo, f.bot, board);
    f.set({ comments: [comment, comment] });
    await watch.check(paseo, f.bot, board);
    expect(told()).toEqual([expect.stringContaining(": 1 new comment."), expect.stringContaining(": 1 new comment.")]);

    // Failed, fixed, then the same failure again: the second failure is news too.
    const stay = { comments: [comment, comment] };
    f.set({ ...stay, statusCheckRollup: [run("test", "FAILURE")] });
    await watch.check(paseo, f.bot, board);
    f.set({ ...stay, statusCheckRollup: [run("test", "SUCCESS")] });
    await watch.check(paseo, f.bot, board);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error("socket closed"));
    f.set({ ...stay, statusCheckRollup: [run("test", "FAILURE")] });
    expect((await watch.check(paseo, f.bot, board)).changed).toBe(0);
    expect(error).toHaveBeenCalled();
    // Found again next round, after a retry of the kept note, and after a restart: still told once.
    await watch.check(paseo, f.bot, board);
    await reports.retry();
    await reports.stop();
    reports = new WorkerReports(host, directory);
    watch = new PullRequestWatch(reports, f.file, f.gh);
    await watch.check(paseo, f.bot, board);
    await reports.retry();
    expect(send).toHaveBeenCalledTimes(6);
    expect(told().slice(2)).toEqual([
      expect.stringContaining(": CI failed: test."),
      expect.stringContaining(": CI passed."),
      expect.stringContaining(": CI failed: test."),
      expect.stringContaining(": CI failed: test."),
    ]);
    expect(send.mock.calls[4]![2]!.messageId).toBe(send.mock.calls[5]![2]!.messageId);
    await reports.stop();
  });

  it("skips and logs a pull request gh can't read, and the rest of the round when rate limited", async () => {
    const f = await fixture();
    const [second] = await board.add("lead", [{ title: "Docs" }]);
    await board.update("lead", second!.id, { link: "https://github.com/acme/web/pull/9" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    f.gh.mockRejectedValueOnce(Object.assign(new Error("Command failed: gh pr view"), { stderr: "GraphQL: Could not resolve to a PullRequest" }));
    expect(await f.watch().check(null as never, f.bot, board)).toEqual({ checked: 1, changed: 0 });
    expect(error.mock.calls[0]![0]).toContain("Could not resolve");
    f.gh.mockClear();
    f.gh.mockRejectedValueOnce(Object.assign(new Error("Command failed"), { stderr: "API rate limit exceeded for user" }));
    expect(await f.watch().check(null as never, f.bot, board)).toEqual({ checked: 0, changed: 0 });
    expect(f.gh).toHaveBeenCalledOnce();
    expect(f.notice).not.toHaveBeenCalled();
  });

  it("keeps what it remembers within its limits", async () => {
    const f = await fixture();
    const old = Object.fromEntries(Array.from({ length: 260 }, (_, index) => [`other https://github.com/a/b/pull/${index}`, { botId: "other", at: Date.now() - index * 1000, state: "OPEN", ci: "pass", failed: [], sha: "", review: "", reviews: [], comments: 0 }]));
    old["other https://github.com/a/b/pull/999"] = { ...old["other https://github.com/a/b/pull/0"]!, at: Date.now() - 40 * 86_400_000 };
    await writeFile(f.file, JSON.stringify({ version: 1, prs: old }));
    await f.watch().check(null as never, f.bot, board);
    const saved = JSON.parse(await readFile(f.file, "utf8")).prs;
    expect(Object.keys(saved)).toHaveLength(200);
    expect(saved[`lead ${URL}`]).toBeDefined();
    expect(saved["other https://github.com/a/b/pull/999"]).toBeUndefined();
  });

  it("is part of tidying, for bots on this host only", async () => {
    const host = fakeHost([makeBot({ id: "lead" }), makeBot({ id: "remote", hostId: "srv_x" }), makeBot({ id: "old", archived: true })]);
    host.attach({ agents: { ref: () => ({ refresh: async () => null }) }, workspaces: { list: async () => ({ entries: [] }) } } as never);
    const check = vi.fn(async () => ({ checked: 0, changed: 0 }));
    await tidyAll(host, board, { check });
    expect(check.mock.calls.map((call) => (call as unknown[])[1] as { id: string }).map((bot) => bot.id)).toEqual(["lead"]);
  });
});

describe("a note from Paseo to a bot's main chat", () => {
  it("lands in the bot's current main chat once, and says when there's none", async () => {
    const host = fakeHost([makeBot({ id: "lead" })]);
    const send = vi.fn(async (_id: string, _text: string, _options?: Record<string, unknown>) => {});
    const agents: Record<string, Record<string, unknown>> = { main: { id: "main", status: "idle", updatedAt: "2026-12-31T00:00:00Z", labels: { [BOT_LABEL]: "lead", [MAIN_CHAT_LABEL]: "true" }, pendingPermissions: [] } };
    const paseo = {
      agents: {
        list: async () => ({ entries: Object.values(agents).map((agent) => ({ agent })) }),
        ref: (id: string) => ({ refresh: async () => (agents[id] ? { agent: agents[id] } : null), send: (text: string, options?: Record<string, unknown>) => send(id, text, options) }),
      },
    } as never;
    host.attach(paseo);
    const reports = new WorkerReports(host, join(temporary, "reports"));
    expect(await reports.notice(paseo, "lead", "k1", "CI failed")).toBe(true);
    expect(await reports.notice(paseo, "lead", "k1", "CI failed")).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toBe("main");
    expect(send.mock.calls[0]![2]).not.toHaveProperty("sourceAgentId");
    expect(send.mock.calls[0]![2]).toMatchObject({ messageId: expect.stringMatching(/^bots-worker-/) });
    delete agents.main;
    expect(await reports.notice(paseo, "lead", "k2", "merged")).toBe(false);
    await reports.stop();
  });
});
