import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listProjects } from "../server/projects";
import { continueSessionTool } from "../server/tools/projects";
import { setSessionReports } from "../server/tools/projects";
import { startWorker, WorkerReports } from "../server/workers";
import { BOT_LABEL } from "../shared/bot";
import { WORKER_METADATA } from "../shared/workers";
import { fakeHost, makeBot } from "./helpers";

let temporary: string;
let repo: string;
beforeAll(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-projects-")));
  repo = join(temporary, "app");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  await writeFile(join(repo, "package.json"), JSON.stringify({ scripts: { test: "vitest", lint: "oxlint" } }));
});
afterAll(async () => { await rm(temporary, { recursive: true, force: true }); });

describe("projects", () => {
  it("lists Paseo's projects with their checks and open sessions, nested projects owning their own sessions", async () => {
    const nested = join(repo, "packages", "web");
    const paseo = {
      projects: { list: async () => ({ projects: [
        { projectRootPath: repo, projectDisplayName: "app" },
        { projectRootPath: nested, projectDisplayName: "web" },
        { projectRootPath: join(process.env.PASEO_HOME ?? join(process.env.HOME!, ".paseo"), "plugin-data", "paseo-bots", "shared", "Bots"), projectDisplayName: "Bots" },
      ] }) },
      agents: { list: async () => ({ entries: [
        { agent: { id: "s1", cwd: repo, title: "Fix login", status: "idle", pendingPermissions: [], updatedAt: "2026-12-19T01:00:00Z", labels: {} } },
        { agent: { id: "s2", cwd: join(nested, "src"), title: "Web build", status: "running", pendingPermissions: [{}], updatedAt: "2026-12-19T02:00:00Z", labels: {} } },
        { agent: { id: "b1", cwd: repo, title: "bot", status: "idle", updatedAt: "2026-12-19T03:00:00Z", labels: { [BOT_LABEL]: "x" } } },
      ] }) },
    } as never;
    const projects = await listProjects(paseo);
    expect(projects.map((project) => project.name)).toEqual(["web", "app"]);
    const app = projects.find((project) => project.name === "app")!;
    expect(app).toMatchObject({ git: true, branch: "main", checks: ["npm run test", "npm run lint"] });
    expect(app.sessions.map((session) => session.id)).toEqual(["s1"]);
    expect(projects[0]!.sessions[0]).toMatchObject({ id: "s2", waiting: true });
  });
});

describe("continuing a session", () => {
  function fixture(name: string) {
    const host = fakeHost([makeBot({ id: "lead", name: "Lead" })]);
    const agents: Record<string, { labels?: Record<string, string>; status?: string; archivedAt?: string | null; pendingPermissions?: unknown[]; cwd?: string; title?: string }> = {
      chat: { labels: { [BOT_LABEL]: "lead" }, status: "idle" },
      work: { status: "idle", cwd: "/w", title: "Fix login" },
      busy: { status: "running", cwd: "/w" },
      other: { labels: { [BOT_LABEL]: "x" }, status: "idle" },
    };
    const send = vi.fn(async (_id: string, _text: string, _options?: unknown) => {});
    const paseo = { agents: { ref: (id: string) => ({
      refresh: async () => (agents[id] ? { agent: { id, pendingPermissions: [], labels: {}, ...agents[id] } } : null),
      send: (text: string, options?: unknown) => send(id, text, options),
      timeline: { refetch: async () => ({ entries: [{ turnId: "t1", item: { type: "assistant_message", text: "Fixed and tested." } }] }) },
    }) } } as never;
    host.attach(paseo);
    const reports = new WorkerReports(host, join(temporary, name));
    setSessionReports(reports);
    const caller = { bot: makeBot({ id: "lead" }), agentId: "chat", host, relay: null as never };
    return { host, agents, send, paseo, reports, caller };
  }

  it("sends to an idle session and keeps reporting turns back to the asking chat until unwatched", async () => {
    const f = fixture("continue");
    expect(await continueSessionTool.run({ session_id: "work", message: "Also add a test." }, f.caller)).toContain("Fix login");
    expect(f.send).toHaveBeenCalledWith("work", "Also add a test.", undefined);
    expect(await f.reports.watchedBy("work")).toBe("lead");
    const turn = { agent: { id: "work", title: "Fix login", metadata: {} }, turnId: "t1", outcome: { kind: "completed" as const } };
    await f.reports.finished(turn, f.paseo);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[1]![0]).toBe("chat");
    expect(f.send.mock.calls[1]![1]).toContain("Fixed and tested.");
    // Stays tracked across subsequent turns until explicitly unwatched.
    expect(await f.reports.watchedBy("work")).toBe("lead");
    await f.reports.finished({ ...turn, turnId: "t2" }, f.paseo);
    expect(f.send).toHaveBeenCalledTimes(3);
    expect(await f.reports.unwatch("lead", "work")).toBe(true);
    expect(await f.reports.watchedBy("work")).toBeNull();
    await f.reports.finished({ ...turn, turnId: "t3" }, f.paseo);
    expect(f.send).toHaveBeenCalledTimes(3);
    await f.reports.stop();
  });

  it("refuses busy sessions, bot chats and missing ones", async () => {
    const f = fixture("refuse");
    await expect(continueSessionTool.run({ session_id: "busy", message: "x" }, f.caller)).rejects.toThrow("still working");
    await expect(continueSessionTool.run({ session_id: "other", message: "x" }, f.caller)).rejects.toThrow("bot chat");
    await expect(continueSessionTool.run({ session_id: "gone", message: "x" }, f.caller)).rejects.toThrow("doesn't exist");
    expect(f.send).not.toHaveBeenCalled();
    await f.reports.stop();
  });
});

describe("in-place workers", () => {
  it("open the project's own folder instead of cutting a worktree, and say not to change it", async () => {
    const agentCreate = vi.fn(async (_options: Record<string, unknown>) => ({ id: "w1" }));
    const open = vi.fn(async (_path: string) => ({ id: "wks_1", agents: { create: agentCreate } }));
    const create = vi.fn();
    const paseo = { workspaces: { open, create }, providers: { snapshot: async () => ({ entries: [] }) } } as never;
    const started = await startWorker(paseo, makeBot({ id: "lead", name: "Lead", model: "m" }), "chat", { repo, task: "Why is CI red?", mode: "in_place" });
    expect(open).toHaveBeenCalledWith(repo);
    expect(create).not.toHaveBeenCalled();
    expect(started.branch).toBe("（原目录）");
    const options = agentCreate.mock.calls[0]![0];
    expect(options.prompt).toContain("Don't edit, commit, switch branches or push here");
    expect((options.metadata as Record<string, { chatId: string }>)[WORKER_METADATA].chatId).toBe("chat");
  });
});
