import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listBotPermissions } from "../server/bot-permissions";
import { listBotPermissionsTool, setWorkerReports } from "../server/tools/workers";
import { WorkerReports } from "../server/workers";
import { BOT_LABEL } from "../shared/bot";
import { botToolsPrompt, QUIET_TOOLS } from "../shared/bot-tools";
import { CHANNEL_LABEL } from "../shared/channels";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { IN_PLACE_BRANCH, WORKER_LABEL, WORKER_METADATA } from "../shared/workers";
import { fakeHost, makeBot } from "./helpers";

let temporary: string;
beforeAll(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-permissions-")));
});
afterAll(async () => {
  await rm(temporary, { recursive: true, force: true });
});

type Agent = {
  title: string;
  cwd: string;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
  archivedAt?: string | null;
  pendingPermissions?: Record<string, unknown>[];
};

const shell = (id: string, command: string) => ({ id, name: "Bash", kind: "tool", detail: { type: "shell", command }, input: { command } });

function fixture() {
  const agents: Record<string, Agent> = {
    main: { title: "主对话", cwd: "/bots/scout", labels: { [BOT_LABEL]: "scout", [MAIN_CHAT_LABEL]: "true" }, pendingPermissions: [shell("p-main", "git status")] },
    background: { title: "飞书: 发布群", cwd: "/bots/scout", labels: { [BOT_LABEL]: "scout", [CHANNEL_LABEL]: "feishu-1" }, pendingPermissions: [{ id: "p-bg", name: "Write", kind: "tool", input: { file_path: "/bots/scout/notes.md", content: "x" } }] },
    inPlace: {
      title: "Scout: 查日志",
      cwd: "/work/api",
      labels: { [WORKER_LABEL]: "scout" },
      metadata: { [WORKER_METADATA]: { botId: "scout", chatId: "main", branch: IN_PLACE_BRANCH, repo: "/work/api" } },
      pendingPermissions: [shell("p-look", "curl -H 'Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456' https://x")],
    },
    worktree: {
      title: "Scout: 修登录",
      cwd: "/work/api-wt",
      labels: { [WORKER_LABEL]: "scout" },
      metadata: { [WORKER_METADATA]: { botId: "scout", chatId: "main", branch: "bots/scout/fix-login", repo: "/work/api" } },
      pendingPermissions: [shell("p-wt", "npm test")],
    },
    asked: { title: "查 mock 规则", cwd: "/bots/mock", labels: { [BOT_LABEL]: "mock", [ASKED_BY_LABEL]: "scout" }, pendingPermissions: [{ id: "p-asked", name: "plan", kind: "plan", description: "Apply the mock rule" }] },
    continued: { title: "已有后端排查", cwd: "/work/web", pendingPermissions: [shell("p-cont", "ls")] },
    idle: { title: "Idle worker", cwd: "/w", labels: { [WORKER_LABEL]: "scout" }, pendingPermissions: [] },
    archived: { title: "Old", cwd: "/w", labels: { [BOT_LABEL]: "scout" }, archivedAt: "2026-12-01T00:00:00Z", pendingPermissions: [shell("p-archived", "ls")] },
    // Another bot's sessions, and the user's own.
    otherMain: { title: "Mock 主对话", cwd: "/bots/mock", labels: { [BOT_LABEL]: "mock", [MAIN_CHAT_LABEL]: "true" }, pendingPermissions: [shell("p-other-main", "rm -rf x")] },
    otherWorker: { title: "Mock: worker", cwd: "/w", labels: { [WORKER_LABEL]: "mock" }, pendingPermissions: [shell("p-other-worker", "ls")] },
    user: { title: "User session", cwd: "/u", pendingPermissions: [shell("p-user", "ls")] },
  };
  const list = vi.fn(async ({ filter }: { filter?: { labels?: Record<string, string>; includeBackground?: boolean } }) => ({
    entries: Object.entries(agents)
      .filter(([, agent]) => !filter?.labels || Object.entries(filter.labels).every(([key, value]) => agent.labels?.[key] === value))
      .map(([id, agent]) => ({ agent: { id, status: "idle", updatedAt: "2026-12-29T00:00:00Z", metadata: {}, ...agent } })),
  }));
  const paseo = {
    agents: {
      list,
      ref: (id: string) => ({
        refresh: async () => (agents[id] ? { agent: { id, status: "idle", updatedAt: "2026-12-29T00:00:00Z", metadata: {}, ...agents[id] } } : null),
      }),
    },
  } as never;
  return { paseo, list };
}

describe("a bot's own pending permissions", () => {
  it("lists main, background, worker and continued sessions, and none of another bot's", async () => {
    const f = fixture();
    const reports = new WorkerReports(fakeHost([]), join(temporary, "watches"));
    await reports.watch("continued", { botId: "scout", chatId: "main", branch: "（已有会话）", repo: "/work/web" });
    await reports.watch("user", { botId: "mock", chatId: "mock-main", branch: "（已有会话）", repo: "/u" });
    const found = await listBotPermissions(f.paseo, "scout", reports);
    expect(Object.fromEntries(found.map((entry) => [entry.requestId, [entry.sessionId, entry.sessionKind]]))).toEqual({
      "p-main": ["main", "main"],
      "p-bg": ["background", "channel"],
      "p-look": ["inPlace", "in_place_worker"],
      "p-wt": ["worktree", "worker"],
      "p-asked": ["asked", "asked_bot"],
      "p-cont": ["continued", "session"],
    });
    // Background sessions are asked for.
    for (const [input] of f.list.mock.calls) expect(input.filter?.includeBackground).toBe(true);
    const main = found.find((entry) => entry.requestId === "p-main")!;
    expect([main.tool, main.summary, main.sessionTitle]).toEqual(["Bash", "git status", "主对话"]);
    expect(found.find((entry) => entry.requestId === "p-bg")!.summary).toBe("/bots/scout/notes.md");
    expect(found.find((entry) => entry.requestId === "p-asked")!.summary).toBe("Apply the mock rule");
    expect(found.find((entry) => entry.requestId === "p-look")!.summary).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
    await reports.stop();
  });

  it("is a quiet, read-only tool the prompt points to instead of list_pending_permissions", async () => {
    const f = fixture();
    const scout = makeBot({ id: "scout", name: "Scout" });
    const host = fakeHost([scout]);
    host.attach(f.paseo);
    setWorkerReports(null);
    const text = await listBotPermissionsTool.run({}, { bot: scout, agentId: "main", host, relay: null as never });
    expect(text).toContain("主对话 (main chat, session id main) | Bash: git status | request id p-main");
    expect(text).toContain("request id p-wt");
    expect(text).not.toContain("p-other");
    expect(text).not.toContain("p-user");
    expect(await listBotPermissionsTool.run({}, { bot: makeBot({ id: "quiet" }), agentId: "x", host, relay: null as never })).toMatch(/^No approval requests/);
    expect(QUIET_TOOLS).toContain("list_bot_permissions");
    expect(botToolsPrompt(false, false)).toContain("list_bot_permissions");
    expect(botToolsPrompt(false, false)).toContain("list_pending_permissions only lists sessions created as your children");
  });
});
