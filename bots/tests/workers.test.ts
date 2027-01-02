import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { checkWorkerTool, listWorkersTool, messageWorkerTool, setWorkerReports } from "../server/tools/workers";
import { listAllManagedSessions, listManagedSessions, startWorker, WorkerReports, replyPart } from "../server/workers";
import { BOT_LABEL } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { cleanSessionTitle, IN_PLACE_BRANCH, protectedBranch, pullRequestUrl, validBranch, WORKER_LABEL, WORKER_METADATA, workerBranch, workerPrompt } from "../shared/workers";
import { fakeHost, makeBot } from "./helpers";

let temporary: string;
let repo: string;
beforeAll(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-workers-")));
  repo = join(temporary, "repo");
  execFileSync("git", ["init", "-q", repo]);
});
afterAll(async () => { await rm(temporary, { recursive: true, force: true }); });

describe("worker branches and results", () => {
  it("accepts branch names git accepts and that can't be read as options", () => {
    expect(validBranch("bots/scout/fix-login-3f2a")).toBe(true);
    expect(validBranch("feature/a.b_c")).toBe(true);
    for (const bad of ["--force", "-f", "a..b", "a b", "a~1", "a:b", "a@{1}", "/a", "a/", "a.lock", "a//b", ".hidden", "a/.b", ""]) expect(validBranch(bad)).toBe(false);
  });

  it("keeps workers off main and release branches", () => {
    for (const name of ["main", "master", "trunk", "develop", "release/1.2", "production"]) expect(protectedBranch(name)).toBe(true);
    expect(protectedBranch("bots/scout/fix")).toBe(false);
  });

  it("names a branch after the bot and task", () => {
    expect(workerBranch("Scout", "Fix the Safari checkout click!\nmore", "3f2a")).toBe("bots/scout/fix-the-safari-checkout-click-3f2a");
    expect(validBranch(workerBranch("测试", "修复", "abcd"))).toBe(true);
  });

  it("finds the last pull request link", () => {
    expect(pullRequestUrl("Opened https://github.com/acme/web/pull/1287.")).toBe("https://github.com/acme/web/pull/1287");
    expect(pullRequestUrl("See https://gitlab.com/a/b/-/merge_requests/9 then https://github.com/a/b/pull/2")).toBe("https://github.com/a/b/pull/2");
    expect(pullRequestUrl("No link here")).toBeNull();
  });

  it("cleans boilerplate prompt prefixes out of worker and child session titles", () => {
    expect(cleanSessionTitle("总管: 任务：为「把 新流程 多协议回放分支合入 release/test」做准备——开一个合并分支", "总管")).toBe("把 新流程 多协议回放分支合入 release/test");
    expect(cleanSessionTitle("这是一个纯文档改动，只改 docs/readme.md")).toBe("docs/readme.md");
    expect(cleanSessionTitle("这是一个纯文档改动：在仓库里更新架构说明")).toBe("更新架构说明");
    expect(cleanSessionTitle("总管：有人在飞书上问我的问题", "总管")).toBe("有人在飞书上问我的问题");
  });

  it("tells the worker to push only its branch and report the link", () => {
    const prompt = workerPrompt({ botName: "Scout", task: "Fix it", repo: "/r", branch: "bots/scout/x" });
    expect(prompt.startsWith("Fix it")).toBe(true);
    expect(prompt).toContain("push only the branch bots/scout/x");
    expect(prompt).toContain("never merge");
  });
});

describe("starting a worker", () => {
  function paseoFake() {
    const agentCreate = vi.fn(async (_options: Record<string, unknown>) => ({ id: "worker-1" }));
    const workspaceCreate = vi.fn(async (_options: Record<string, unknown>) => ({ id: "wks_1", agents: { create: agentCreate } }));
    const paseo = { workspaces: { create: workspaceCreate }, providers: { snapshot: async () => ({ entries: [{ provider: "claude", models: [{ id: "sonnet", isDefault: true }] }] }) } } as never;
    return { paseo, agentCreate, workspaceCreate };
  }

  it("cuts a worktree on a new branch and starts the worker there, labeled for the bot", async () => {
    const f = paseoFake();
    const bot = makeBot({ id: "scout", name: "Scout", model: "opus" });
    const started = await startWorker(f.paseo, bot, "chat-1", { repo, task: "Fix the login bug" });
    expect(started).toEqual({ workerId: "worker-1", workspaceId: "wks_1", branch: expect.stringMatching(/^bots\/scout\/fix-the-login-bug-[a-f0-9]{6}$/), repo });
    expect(f.workspaceCreate).toHaveBeenCalledWith(expect.objectContaining({
      source: { kind: "worktree", cwd: repo, action: "branch-off", branchName: started.branch },
      idempotencyKey: expect.stringMatching(/^bots-worker-/),
    }));
    const agent = f.agentCreate.mock.calls[0]![0];
    expect(agent.config).toEqual({ provider: "claude/opus" });
    expect(agent.labels).toEqual({ [WORKER_LABEL]: "scout" });
    expect(agent.metadata).toEqual({ [WORKER_METADATA]: { botId: "scout", chatId: "chat-1", branch: started.branch, repo } });
    expect(agent.prompt).toContain("Fix the login bug");
    // The same chat asking again gets the same branch and creation key.
    await startWorker(f.paseo, bot, "chat-1", { repo, task: "Fix the login bug" });
    expect(f.workspaceCreate.mock.calls[1]![0]).toEqual(f.workspaceCreate.mock.calls[0]![0]);
  });

  it("defaults repo to bot.cwd when repo is omitted, and resolves multi-repo aliases with verifyCommand", async () => {
    const f = paseoFake();
    const bot = makeBot({
      id: "lead",
      name: "Lead",
      cwd: repo,
      domain: "交易核心",
      repos: [
        { id: "rp-1", name: "api", path: repo, hostId: null, role: "Go 主服务", verifyCommand: "go test ./...", baseBranch: "" },
      ],
    });
    const started = await startWorker(f.paseo, bot, "chat-2", { task: "Add unit tests" });
    expect(started.repo).toBe(repo);
    expect(f.workspaceCreate).toHaveBeenCalledWith(expect.objectContaining({
      source: { kind: "worktree", cwd: repo, action: "branch-off", branchName: started.branch },
    }));
    expect(f.agentCreate.mock.calls[0]![0].prompt).toContain("go test ./...");

    const byAlias = await startWorker(f.paseo, { ...bot, cwd: null }, "chat-3", { repo: "API", task: "Fix timeout" });
    expect(byAlias.repo).toBe(repo);
    expect(f.agentCreate.mock.calls[1]![0].prompt).toContain("go test ./...");

    const noCwdBot = makeBot({ id: "nocwd", name: "NoCwd", cwd: null, repos: [] });
    await expect(startWorker(f.paseo, noCwdBot, "chat-2", { task: "Add unit tests" })).rejects.toThrow("working folder");
  });

  it("refuses non-repositories, protected branches and option-like names", async () => {
    const f = paseoFake();
    const bot = makeBot();
    await expect(startWorker(f.paseo, bot, "c", { repo: temporary, task: "x" })).rejects.toThrow("isn't a git repository");
    await expect(startWorker(f.paseo, bot, "c", { repo: "relative", task: "x" })).rejects.toThrow("absolute path");
    await expect(startWorker(f.paseo, bot, "c", { repo, task: "x", branch: "main" })).rejects.toThrow("own branch");
    await expect(startWorker(f.paseo, bot, "c", { repo, task: "x", branch: "--force" })).rejects.toThrow("starts with");
    await expect(startWorker(f.paseo, bot, "c", { repo, task: "x", base: "-x" })).rejects.toThrow("base branch");
    expect(f.workspaceCreate).not.toHaveBeenCalled();
  });
});

describe("worker reports", () => {
  it("carries a long reply in parts that say how to read on", () => {
    const reply = "x".repeat(10_000) + "the end";
    expect(replyPart("short", "w")).toBe("short");
    expect(replyPart(reply, "w")).toContain("Characters 0-10000 of 10007");
    expect(replyPart(reply, "w")).toContain("worker_id w and offset 10000");
    expect(replyPart(reply, "w", 10_000)).toBe("the end");
  });
  function fixture(name: string) {
    const host = fakeHost([makeBot({ id: "scout", name: "Scout" })]);
    const agents: Record<string, { labels?: Record<string, string>; status?: string; archivedAt?: string | null; pendingPermissions?: unknown[]; metadata?: Record<string, unknown> }> = {
      chat: { labels: { [BOT_LABEL]: "scout" }, status: "running" },
      worker: { labels: { [WORKER_LABEL]: "scout" }, status: "idle" },
      stranger: { labels: { [WORKER_LABEL]: "other" }, status: "idle" },
    };
    const timeline = [
      { turnId: "t0", item: { type: "assistant_message", text: "old" } },
      { turnId: "t1", item: { type: "assistant_message", text: "Done. Tests pass. https://github.com/acme/web/pull/7" } },
    ];
    const send = vi.fn(async (_id: string, _text: string, _options?: unknown) => {});
    const archive = vi.fn(async (id: string) => {
      agents[id]!.archivedAt = "2026-12-29T00:00:00Z";
      return { archivedAt: "2026-12-29T00:00:00Z" };
    });
    const paseo = { agents: { ref: (id: string) => ({
      refresh: async () => (agents[id] ? { agent: { id, title: id, cwd: "/w", updatedAt: "now", pendingPermissions: [], metadata: {}, ...agents[id] } } : null),
      send: (text: string, options?: unknown) => send(id, text, options),
      archive: () => archive(id),
      timeline: { refetch: async () => ({ entries: [...timeline] }) },
    }) } } as never;
    host.attach(paseo);
    const reports = new WorkerReports(host, join(temporary, name));
    const origin = { botId: "scout", chatId: "chat", branch: "bots/scout/x", repo: "/r" };
    const event = { agent: { id: "worker", title: "Fix login", metadata: { [WORKER_METADATA]: origin } }, turnId: "t1", outcome: { kind: "completed" as const } };
    return { host, agents, send, archive, paseo, reports, event, timeline };
  }

  function inPlace(f: ReturnType<typeof fixture>) {
    const origin = { botId: "scout", chatId: "chat", branch: IN_PLACE_BRANCH, repo: "/r" };
    f.agents.worker!.metadata = { [WORKER_METADATA]: origin };
    return { ...f.event, agent: { ...f.event.agent, metadata: { [WORKER_METADATA]: origin } } };
  }

  it("archives a read-only worker once its findings land in the bot chat, and keeps a code worker", async () => {
    const f = fixture("in-place");
    const event = inPlace(f);
    await f.reports.finished(event, f.paseo);
    // The chat is busy: nothing delivered, so the worker stays.
    expect(f.archive).not.toHaveBeenCalled();
    f.agents.chat!.status = "idle";
    await f.reports.retry();
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.archive).toHaveBeenCalledExactlyOnceWith("worker");
    await f.reports.retry();
    expect(f.archive).toHaveBeenCalledOnce();

    const branch = fixture("branch-kept");
    branch.agents.chat!.status = "idle";
    branch.agents.worker!.metadata = branch.event.agent.metadata;
    await branch.reports.finished(branch.event, branch.paseo);
    expect(branch.send).toHaveBeenCalledOnce();
    expect(branch.archive).not.toHaveBeenCalled();
    await f.reports.stop();
    await branch.reports.stop();
  });

  it("keeps a read-only worker when its report can't be delivered, it failed, or it's busy again", async () => {
    const unknown = fixture("in-place-unknown");
    unknown.agents.chat!.status = "idle";
    unknown.send.mockRejectedValueOnce(new Error("agent_request_outcome_unknown"));
    await unknown.reports.finished(inPlace(unknown), unknown.paseo);
    expect(unknown.send).toHaveBeenCalledOnce();
    expect(unknown.archive).not.toHaveBeenCalled();

    const gone = fixture("in-place-gone");
    gone.agents.chat = { labels: { [BOT_LABEL]: "scout" }, status: "idle", archivedAt: "2026-12-28T00:00:00Z" };
    await gone.reports.finished(inPlace(gone), gone.paseo);
    expect(gone.send).not.toHaveBeenCalled();
    expect(gone.archive).not.toHaveBeenCalled();

    const thrown = fixture("in-place-throws");
    thrown.agents.chat!.status = "idle";
    thrown.send.mockRejectedValueOnce(new Error("socket closed"));
    await expect(thrown.reports.finished(inPlace(thrown), thrown.paseo)).rejects.toThrow("socket closed");
    expect(thrown.archive).not.toHaveBeenCalled();
    // The report waits on disk and lands later; only then does the worker go.
    await thrown.reports.retry();
    expect(thrown.send).toHaveBeenCalledTimes(2);
    expect(thrown.archive).toHaveBeenCalledOnce();

    const failed = fixture("in-place-failed");
    failed.agents.chat!.status = "idle";
    await failed.reports.finished({ ...inPlace(failed), outcome: { kind: "failed", error: { message: "boom" } } }, failed.paseo);
    expect(failed.send).toHaveBeenCalledOnce();
    expect(failed.archive).not.toHaveBeenCalled();

    const busy = fixture("in-place-busy");
    busy.agents.chat!.status = "idle";
    busy.agents.worker!.pendingPermissions = [{ name: "Bash" }];
    await busy.reports.finished(inPlace(busy), busy.paseo);
    expect(busy.send).toHaveBeenCalledOnce();
    expect(busy.archive).not.toHaveBeenCalled();
    const running = fixture("in-place-running");
    running.agents.chat!.status = "idle";
    running.agents.worker!.status = "running";
    await running.reports.finished(inPlace(running), running.paseo);
    expect(running.send).toHaveBeenCalledOnce();
    expect(running.archive).not.toHaveBeenCalled();

    const unnamed = fixture("in-place-no-turn");
    unnamed.agents.chat!.status = "idle";
    await unnamed.reports.finished({ ...inPlace(unnamed), turnId: null }, unnamed.paseo);
    expect(unnamed.send).toHaveBeenCalledOnce();
    expect(unnamed.archive).not.toHaveBeenCalled();
    for (const entry of [unknown, gone, thrown, failed, busy, running, unnamed]) await entry.reports.stop();
  });

  it("keeps a read-only worker when a report lands late, after the person followed up", async () => {
    const f = fixture("in-place-stale");
    // Turn t1 finishes while the bot chat is busy, so its report waits.
    await f.reports.finished(inPlace(f), f.paseo);
    expect(f.send).not.toHaveBeenCalled();
    // The person sends the worker more to do; that turn has finished too by the time the chat is free.
    f.timeline.push({ turnId: "t2", item: { type: "user_message", text: "also check the other branch" } as never }, { turnId: "t2", item: { type: "assistant_message", text: "Checked." } });
    f.agents.chat!.status = "idle";
    await f.reports.retry();
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]![2]).toMatchObject({ messageId: expect.stringContaining("bots-worker-") });
    expect(f.archive).not.toHaveBeenCalled();
    expect(f.agents.worker!.archivedAt).toBeUndefined();
    await f.reports.stop();
  });

  it("waits for the asking chat to be idle, then reports once with the pull request", async () => {
    const f = fixture("idle");
    await f.reports.finished(f.event, f.paseo);
    expect(f.send).not.toHaveBeenCalled();
    f.agents.chat!.status = "idle";
    await f.reports.retry();
    await f.reports.retry();
    await f.reports.finished(f.event, f.paseo);
    expect(f.send).toHaveBeenCalledOnce();
    const [target, text, options] = f.send.mock.calls[0]!;
    expect(target).toBe("chat");
    expect(text).toContain('Your worker "Fix login" (worker, branch bots/scout/x of /r) finished a turn.');
    expect(text).toContain("Pull request: https://github.com/acme/web/pull/7");
    expect(text).not.toContain("old");
    expect(options).toEqual({ sourceAgentId: "worker", messageId: expect.stringMatching(/^bots-worker-[a-f0-9]{64}$/), activeTurnBehavior: "steer" });
    await f.reports.stop();
  });

  it("drops reports for chats that aren't the bot's anymore, and ignores other sessions and canceled turns", async () => {
    const f = fixture("foreign");
    f.agents.chat = { labels: { [BOT_LABEL]: "someone-else" }, status: "idle" };
    await f.reports.finished(f.event, f.paseo);
    await f.reports.finished({ ...f.event, agent: { id: "plain", title: "x", metadata: {} } }, f.paseo);
    await f.reports.finished({ ...f.event, turnId: "t2", outcome: { kind: "canceled", reason: "user" } }, f.paseo);
    await f.reports.retry();
    expect(f.send).not.toHaveBeenCalled();
    await f.reports.stop();
  });

  it("lets a bot check and message only its own idle workers", async () => {
    const f = fixture("tools");
    const caller = { bot: makeBot({ id: "scout" }), agentId: "chat", host: f.host, relay: null as never };
    expect(await checkWorkerTool.run({ worker_id: "worker" }, caller)).toContain("Pull request: https://github.com/acme/web/pull/7");
    await expect(checkWorkerTool.run({ worker_id: "stranger" }, caller)).rejects.toThrow("isn't one of your workers");
    await expect(messageWorkerTool.run({ worker_id: "stranger", message: "hi" }, caller)).rejects.toThrow("isn't one of your workers");
    f.agents.worker!.status = "running";
    await expect(messageWorkerTool.run({ worker_id: "worker", message: "hi" }, caller)).rejects.toThrow("still working");
    f.agents.worker!.status = "idle";
    await messageWorkerTool.run({ worker_id: "worker", message: "Please add a test." }, caller);
    expect(f.send).toHaveBeenCalledWith("worker", "Please add a test.", undefined);
    await f.reports.stop();
  });

  it("queues follow-ups for a busy worker on disk and sends them in order, one per finished turn", async () => {
    const f = fixture("queue");
    const caller = { bot: makeBot({ id: "scout" }), agentId: "chat", host: f.host, relay: null as never };
    setWorkerReports(f.reports);
    try {
      f.agents.worker!.status = "running";
      expect(await messageWorkerTool.run({ worker_id: "worker", message: "First: add a test." }, caller)).toContain("Queued for worker worker");
      expect(await messageWorkerTool.run({ worker_id: "worker", message: "Second: update the docs." }, caller)).toContain("(2 in line)");
      expect(f.send).not.toHaveBeenCalled();
      // The line survives a plugin reload.
      const reloaded = new WorkerReports(f.host, join(temporary, "queue"));
      expect((await reloaded.queued("worker")).map((entry) => entry.message)).toEqual(["First: add a test.", "Second: update the docs."]);
      await reloaded.stop();
      // Still busy: a retry sends nothing.
      await f.reports.retry();
      expect(f.send).not.toHaveBeenCalled();

      // The turn ends: the report says a follow-up is on its way, and the first one goes.
      f.agents.worker!.status = "idle";
      f.agents.chat!.status = "idle";
      await f.reports.finished(f.event, f.paseo);
      const toWorker = () => f.send.mock.calls.filter(([id]) => id === "worker");
      expect(toWorker().map(([, text]) => text)).toEqual(["First: add a test."]);
      expect(toWorker()[0]![2]).toEqual({ messageId: expect.stringMatching(/^bots-queued-[a-f0-9]{32}$/) });
      const report = f.send.mock.calls.find(([id]) => id === "chat")![1];
      expect(report).toContain("You queued 2 follow-ups for it; the next one is being sent now");

      // It's working on the first; the second waits for that turn to end.
      f.agents.worker!.status = "running";
      await f.reports.retry();
      expect(toWorker()).toHaveLength(1);
      f.agents.worker!.status = "idle";
      await f.reports.finished({ ...f.event, turnId: "t2" }, f.paseo);
      expect(toWorker().map(([, text]) => text)).toEqual(["First: add a test.", "Second: update the docs."]);
      expect(await f.reports.queued("worker")).toEqual([]);

      // An idle worker with nothing waiting gets the follow-up straight away.
      expect(await messageWorkerTool.run({ worker_id: "worker", message: "Thanks." }, caller)).toBe("Sent to worker worker. Its result will come to this chat.");
    } finally {
      setWorkerReports(null);
      await f.reports.stop();
    }
  });

  it("tells the chat what was queued when the worker is archived, closed or stopped before taking it", async () => {
    for (const [name, change, why] of [
      ["queue-archived", (f: ReturnType<typeof fixture>) => { f.agents.worker!.archivedAt = "2026-12-29T01:00:00Z"; }, "was archived"],
      ["queue-closed", (f: ReturnType<typeof fixture>) => { f.agents.worker!.status = "closed"; }, "was closed"],
      ["queue-gone", (f: ReturnType<typeof fixture>) => { delete f.agents.worker; }, "is gone"],
    ] as const) {
      const f = fixture(name);
      f.agents.chat!.status = "idle";
      await f.reports.enqueue("worker", { botId: "scout", chatId: "chat", message: "Also fix the logout button." });
      change(f);
      await f.reports.retry();
      expect(f.send).toHaveBeenCalledOnce();
      const [target, text] = f.send.mock.calls[0]!;
      expect(target).toBe("chat");
      expect(text).toContain(`${why} before it could take the follow-up you queued for it, so it wasn't sent`);
      expect(text).toContain("Also fix the logout button.");
      expect(await f.reports.queued("worker")).toEqual([]);
      // Told once.
      await f.reports.retry();
      expect(f.send).toHaveBeenCalledOnce();
      await f.reports.stop();
    }

    // Someone stopped the worker: the follow-up doesn't start it again.
    const stopped = fixture("queue-stopped");
    stopped.agents.chat!.status = "idle";
    await stopped.reports.enqueue("worker", { botId: "scout", chatId: "chat", message: "One more thing." });
    await stopped.reports.finished({ ...stopped.event, outcome: { kind: "canceled", reason: "user" } }, stopped.paseo);
    expect(stopped.send.mock.calls.map(([id]) => id)).toEqual(["chat"]);
    expect(stopped.send.mock.calls[0]![1]).toContain("was stopped before it could take the follow-up");
    await stopped.reports.stop();
  });

  it("keeps a read-only worker that has follow-ups waiting", async () => {
    const f = fixture("queue-in-place");
    f.agents.chat!.status = "idle";
    await f.reports.enqueue("worker", { botId: "scout", chatId: "chat", message: "Check the other branch too." });
    await f.reports.finished(inPlace(f), f.paseo);
    expect(f.archive).not.toHaveBeenCalled();
    expect(f.send.mock.calls.map(([id]) => id).sort()).toEqual(["chat", "worker"]);
    await f.reports.stop();
  });

  it("reports to the bot's active 主对话 instead of an archived originating chat", async () => {
    const host = fakeHost([makeBot({ id: "scout", name: "Scout" })]);
    const agents: Record<string, { labels?: Record<string, string>; status?: string; archivedAt?: string | null; pendingPermissions?: unknown[]; metadata?: Record<string, unknown>; updatedAt?: string }> = {
      oldMain: { labels: { [BOT_LABEL]: "scout", [MAIN_CHAT_LABEL]: "true" }, status: "idle", archivedAt: "2026-12-25T00:00:00Z" },
      newMain: { labels: { [BOT_LABEL]: "scout", [MAIN_CHAT_LABEL]: "true" }, status: "idle", updatedAt: "2026-12-25T02:00:00Z" },
      worker: { labels: { [WORKER_LABEL]: "scout" }, status: "running", updatedAt: "2026-12-25T02:01:00Z" },
    };
    const send = vi.fn(async (_id: string, _text: string, _options?: unknown) => {});
    const paseo = {
      agents: {
        list: async () => ({
          entries: Object.entries(agents).map(([id, data]) => ({ agent: { id, title: id, cwd: "/w", updatedAt: "2026-12-25T01:00:00Z", pendingPermissions: [], metadata: {}, ...data } })),
        }),
        ref: (id: string) => ({
          refresh: async () => (agents[id] ? { agent: { id, title: id, cwd: "/w", updatedAt: "2026-12-25T01:00:00Z", pendingPermissions: [], metadata: {}, ...agents[id] } } : null),
          send: (text: string, options?: unknown) => send(id, text, options),
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
    } as never;
    host.attach(paseo);
    const reports = new WorkerReports(host, join(temporary, "perm-fallback"));
    const origin = { botId: "scout", chatId: "oldMain", branch: "bots/scout/x", repo: "/r" };
    await reports.finished({ agent: { id: "worker", title: "Scout: Fix test", metadata: { [WORKER_METADATA]: origin } }, turnId: "t1", outcome: { kind: "completed" } } as never, paseo);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toBe("newMain");
    await reports.stop();
  });

  it("keeps continued sessions persistently tracked and aggregates all managed child sessions", async () => {
    const scout = makeBot({ id: "scout", name: "总管" });
    const helper = makeBot({ id: "mock", name: "Mock 助手" });
    const host = fakeHost([scout, helper]);
    const workerOriginMeta = { botId: "scout", chatId: "main", branch: "bots/scout/fix", repo: "/work/api-server" };
    const allAgents: Record<string, { title: string; status: string; cwd: string; updatedAt: string; labels?: Record<string, string>; metadata?: Record<string, unknown>; pendingPermissions?: { name?: string }[]; archivedAt?: string | null }> = {
      w1: { title: "总管: 修 新流程 回归", status: "running", cwd: "/work/api-server", updatedAt: "2026-12-25T05:00:00Z", labels: { [WORKER_LABEL]: "scout" }, metadata: { [WORKER_METADATA]: workerOriginMeta } },
      s1: { title: "已有后端排查", status: "idle", cwd: "/work/web-app", updatedAt: "2026-12-25T04:00:00Z", pendingPermissions: [{ name: "Bash" }] },
      b1: { title: "查 mock 规则", status: "idle", cwd: "/bots/mock", updatedAt: "2026-12-25T03:00:00Z", labels: { [BOT_LABEL]: "mock", [ASKED_BY_LABEL]: "scout" } },
    };
    const send = vi.fn(async () => {});
    const paseo = {
      agents: {
        list: async ({ filter }: { filter?: { labels?: Record<string, string> } }) => ({
          entries: Object.entries(allAgents)
            .filter(([, a]) => !filter?.labels || Object.entries(filter.labels).every(([k, v]) => a.labels?.[k] === v))
            .map(([id, a]) => ({ agent: { id, pendingPermissions: [], metadata: {}, ...a } })),
        }),
        ref: (id: string) => ({
          refresh: async () => (allAgents[id] ? { agent: { id, pendingPermissions: [], metadata: {}, ...allAgents[id] } } : null),
          send,
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
    } as never;
    host.attach(paseo);
    const reports = new WorkerReports(host, join(temporary, "managed"));
    setWorkerReports(reports);
    try {
      await reports.watch("s1", { botId: "scout", chatId: "main", branch: "（已有会话）", repo: "/work/web-app" });
      const sessions = await listManagedSessions(paseo, scout, [scout, helper], [], reports);
      // Permission-waiting session comes first, then running worker, then idle delegated bot chat.
      expect(sessions.map((s) => [s.id, s.kind, s.waitingForPermission])).toEqual([
        ["s1", "session", true],
        ["w1", "worker", false],
        ["b1", "bot_chat", false],
      ]);
      expect(sessions[1]!.title).toBe("修 新流程 回归");
      expect(sessions[2]!.targetBotId).toBe("mock");
      expect(await listWorkersTool.run({}, { bot: scout, agentId: "main", host, relay: null as never })).toContain("已有后端排查");
      // Watch persists across reads and can be explicitly unwatched.
      expect(await reports.unwatch("scout", "s1")).toBe(true);
      const afterUnwatch = await listManagedSessions(paseo, scout, [scout, helper], [], reports);
      expect(afterUnwatch.map((s) => s.id)).toEqual(["w1", "b1"]);
      // Aggregated cockpit view includes active local bots and skips archived/remote bots.
      const archived = makeBot({ id: "old", name: "Old", archived: true });
      const remote = makeBot({ id: "cloud", name: "Cloud", hostId: "srv_remote" });
      const all = await listAllManagedSessions(paseo, [scout, helper, archived, remote], [], reports);
      expect(Object.keys(all).sort()).toEqual(["mock", "scout"]);
      expect(all.scout!.map((s) => s.id)).toEqual(["w1", "b1"]);
      expect(all.mock).toEqual([]);
      // A bot set to run on the very host that answers counts as local.
      const pinnedHere = makeBot({ id: "here", name: "Here", hostId: "srv_self" });
      const withSelf = await listAllManagedSessions(paseo, [scout, pinnedHere, remote], [], reports, undefined, "srv_self");
      expect(Object.keys(withSelf).sort()).toEqual(["here", "scout"]);
    } finally {
      setWorkerReports(null);
      await reports.stop();
    }
  });

  it("reads the host's active agents once for every bot in the sidebar list, with the same result", async () => {
    const bots = ["a", "b", "c", "d", "e", "f"].map((id) => makeBot({ id, name: id.toUpperCase() }));
    const host = fakeHost(bots);
    type Fake = { id: string; title: string; status: string; cwd: string; updatedAt: string; labels: Record<string, string>; archivedAt?: string | null; background?: boolean };
    const agents: Fake[] = [];
    bots.forEach((bot, index) => {
      for (let n = 0; n < 35; n++) agents.push({ id: `${bot.id}-w${n}`, title: `${bot.name}: w${n}`, status: n % 3 ? "idle" : "running", cwd: "/r", updatedAt: `2026-12-25T${String(n % 24).padStart(2, "0")}:${String(index).padStart(2, "0")}:00Z`, labels: { [WORKER_LABEL]: bot.id } });
      agents.push({ id: `${bot.id}-gone`, title: "gone", status: "idle", cwd: "/r", updatedAt: "2026-12-26T00:00:00Z", labels: { [WORKER_LABEL]: bot.id }, archivedAt: "2026-12-26T00:00:00Z" });
      // A worker in a background workspace: a plain worker list leaves it out.
      agents.push({ id: `${bot.id}-bg`, title: "bg", status: "idle", cwd: "/r", updatedAt: "2026-12-27T00:00:00Z", labels: { [WORKER_LABEL]: bot.id }, background: true });
      agents.push({ id: `${bot.id}-asked`, title: "asked", status: "idle", cwd: "/r", updatedAt: "2026-12-27T00:00:00Z", labels: { [BOT_LABEL]: "a", [ASKED_BY_LABEL]: bot.id }, background: true });
      agents.push({ id: `${bot.id}-main`, title: "main", status: "idle", cwd: "/r", updatedAt: "2026-12-27T00:00:00Z", labels: { [BOT_LABEL]: bot.id, [MAIN_CHAT_LABEL]: "true" } });
    });
    const calls: unknown[] = [];
    type Filter = { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean };
    const paseo = {
      agents: {
        list: async ({ filter, page }: { filter: Filter; page: { limit: number; cursor?: string } }) => {
          calls.push(filter);
          const matching = agents
            .filter((agent) => (filter.includeArchived || !agent.archivedAt) && (filter.includeBackground || !agent.background))
            .filter((agent) => Object.entries(filter.labels ?? {}).every(([key, value]) => agent.labels[key] === value))
            .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt));
          const start = Number(page.cursor ?? 0);
          const entries = matching.slice(start, start + page.limit).map((agent) => ({ agent: { pendingPermissions: [], metadata: {}, ...agent } }));
          const more = start + page.limit < matching.length;
          return { entries, pageInfo: { hasMore: more, nextCursor: more ? String(start + page.limit) : null } };
        },
        ref: () => ({ refresh: async () => null }),
      },
    } as never;
    host.attach(paseo);
    const reports = new WorkerReports(host, join(temporary, "shared-read"));
    try {
      const separately = await listAllManagedSessions(paseo, bots, [], reports, undefined, undefined, null);
      const separateCalls = calls.length;
      calls.length = 0;
      const shared = await listAllManagedSessions(paseo, bots, [], reports);
      expect(shared).toEqual(separately);
      expect(shared.a!.some((session) => session.id === "a-bg")).toBe(false);
      expect(shared.a!.filter((session) => session.kind === "worker" && !session.archived)).toHaveLength(30);
      expect(shared.b!.some((session) => session.id === "b-asked")).toBe(true);
      // Two reads of every active agent (two pages each here) plus one archived page per bot, instead of three per bot.
      expect(separateCalls).toBe(18);
      expect(calls.filter((filter) => !(filter as Filter).labels)).toHaveLength(4);
      expect(calls).toHaveLength(10);
    } finally {
      await reports.stop();
    }
  });

  it("adds the latest archived workers after open ones only when asked, marked archived", async () => {
    const scout = makeBot({ id: "scout", name: "Scout" });
    const host = fakeHost([scout]);
    const agents = [
      { id: "open", title: "Scout: open", status: "idle", updatedAt: "2026-12-25T01:00:00Z", archivedAt: null },
      { id: "gone1", title: "Scout: gone 1", status: "idle", updatedAt: "2026-12-25T05:00:00Z", archivedAt: "2026-12-25T05:00:00Z", pendingPermissions: [{ name: "Bash" }] },
      { id: "gone2", title: "Scout: gone 2", status: "error", updatedAt: "2026-12-25T04:00:00Z", archivedAt: "2026-12-25T04:00:00Z" },
      { id: "gone3", title: "Scout: gone 3", status: "idle", updatedAt: "2026-12-25T03:00:00Z", archivedAt: "2026-12-25T03:00:00Z" },
    ];
    const lists: { includeArchived?: boolean }[] = [];
    const paseo = {
      agents: {
        list: async ({ filter }: { filter: { labels: Record<string, string>; includeArchived?: boolean } }) => {
          lists.push({ includeArchived: filter.includeArchived });
          if (filter.labels && filter.labels[WORKER_LABEL] !== "scout") return { entries: [] };
          return { entries: agents.filter((agent) => filter.includeArchived || !agent.archivedAt).map((agent) => ({ agent: { cwd: "/w", pendingPermissions: [], metadata: {}, labels: { [WORKER_LABEL]: "scout" }, ...agent } })) };
        },
        ref: () => ({ refresh: async () => null }),
      },
    } as never;
    host.attach(paseo);
    const reports = new WorkerReports(host, join(temporary, "archived-workers"));
    try {
      const plain = await listManagedSessions(paseo, scout, [scout], [], reports);
      expect(plain.map((s) => s.id)).toEqual(["open"]);
      expect(lists.some((entry) => entry.includeArchived)).toBe(false);

      const withArchived = await listManagedSessions(paseo, scout, [scout], [], reports, 2);
      expect(withArchived.map((s) => [s.id, s.archived])).toEqual([["open", false], ["gone1", true], ["gone2", true]]);
      // An archived worker isn't waiting on anyone any more.
      expect(withArchived[1]).toMatchObject({ waitingForPermission: false, permissionSummary: null });

      const all = await listAllManagedSessions(paseo, [scout], [], reports);
      expect(all.scout!.map((s) => s.id)).toEqual(["open", "gone1", "gone2", "gone3"]);
    } finally {
      await reports.stop();
    }
  });
});
