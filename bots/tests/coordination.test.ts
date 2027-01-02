import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ApprovalLog, describeRequest, redactCredentials, scriptsField, sessionKind } from "../server/approval-log";
import { readLocalScript } from "../server/script-files";
import { readHandover } from "../server/handover";
import { MainGuard } from "../server/main-guard";
import { isMerged, landedIn, tidyWork } from "../server/tidy";
import { WorkBoard } from "../server/work-board";
import { BOT_LABEL, promptSections } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { handoverText, isMemoryPath, LOOKUPS_PER_TURN, MAIN_CHAT_MAX_TOKENS, mainChatIsFull, resolvePath, workerMayRun, workerReason, writtenPaths } from "../shared/coordination";
import { approvalPolicy, ASK_OUTSIDE_WRITES } from "../shared/approval-policy";
import { askingModeId } from "../shared/model-choice";
import { controlsPaseo, MAIN_TURN_MAX_REQUESTS, mainChatOptions, TURN_MAX_TOOLS, TurnMeter } from "../shared/runaway";
import { permissionSubject, shouldAutoApproveMainChat } from "../shared/rules";
import { setScriptReader } from "../shared/shell-read-only";
import { IN_PLACE_BRANCH, WORKER_LABEL, WORKER_METADATA } from "../shared/workers";
import { makeBot } from "./helpers";

// Not under the system temp folder: the guard leaves that one alone.
let base: string;
let repo: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(homedir(), ".paseo-bots-test-")));
  repo = join(base, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const shell = (command: string) => ({ kind: "tool", name: "Bash", detail: { type: "shell", command } });
const edit = (filePath: string) => ({ kind: "tool", name: "Edit", detail: { type: "edit", filePath } });
const replace = (filePath: string) => ({ kind: "tool", name: "Write", detail: { type: "write", filePath } });
/** Runs a check with other writes outside the workspace asking, as when the person turns ASK_OUTSIDE_WRITES on. */
const writesAsked = (check: () => void) => {
  approvalPolicy.askOutsideWrites = true;
  try { check(); } finally { approvalPolicy.askOutsideWrites = ASK_OUTSIDE_WRITES; }
};

function setup(patch: Parameters<typeof makeBot>[0] = {}, provider = "claude", main = true) {
  const guard = new MainGuard({ data: () => join(base, "home/plugin-data/paseo-bots"), home: () => join(base, "me") });
  const bot = makeBot({ cwd: repo, modeId: "auto", ...patch });
  const labels: Record<string, string> = main ? { [MAIN_CHAT_LABEL]: "true" } : {};
  const decide = (request: { id?: string; kind: string; name: string; detail?: unknown; input?: unknown }) => guard.decide(bot, { id: "chat", provider, cwd: repo, labels }, request, permissionSubject(request, repo)!)?.type ?? null;
  return { guard, decide };
}

describe("files a command writes", () => {
  const paths = (command: string) => writtenPaths(command, "/p", "/me");
  it("finds redirects, in-place edits, tee and patches", () => {
    expect(paths("echo hi > a.txt")).toEqual(["/p/a.txt"]);
    expect(paths("cd src && cat x >> 'b c.txt'")).toEqual(["/p/src/b c.txt"]);
    expect(paths("cat > a.ts <<'EOF'\nif (a > b) {}\nEOF")).toEqual(["/p/a.ts"]);
    expect(paths("sed -i '' 's/a/b/' ../q/f.ts")).toEqual(["/q/f.ts"]);
    expect(paths("perl -pi -e 's/a/b/' f.ts")).toEqual(["/p/f.ts"]);
    expect(paths("ls | tee ~/log.txt")).toEqual(["/me/log.txt"]);
    expect(paths("git -C sub apply fix.diff")).toEqual(["/p/sub"]);
  });
  it("counts every file an in-place edit names", () => {
    expect(paths("perl -pi -e 's/a/b/' a.md /etc/hosts")).toEqual(["/p/a.md", "/etc/hosts"]);
    expect(paths("sed -i -e 's/a/b/' -e 's/c/d/' a.md b.md")).toEqual(["/p/a.md", "/p/b.md"]);
    expect(paths("sed -i.bak 's/a/b/' a.md")).toEqual(["/p/a.md"]);
  });
  it("doesn't mistake reading for writing", () => {
    for (const command of ["npm test 2>&1 | tail -5", "ls >/dev/null 2>/dev/null", "grep -rn '=> x' . | head", "echo \"a > b\"", "sed -n '1,20p' a.ts", "awk '$1 > 3' f", "git log --oneline", "grep -i foo a"]) expect(paths(command), command).toEqual([]);
  });
});

describe("a project bot's main chat", () => {
  it("is refused project edits however they're made, but keeps its memory and scratch files", () => {
    const { decide } = setup();
    expect(decide(edit(join(repo, "a.ts")))).toBe("deny");
    expect(decide(edit("a.ts"))).toBe("deny");
    expect(decide(shell("echo x > a.ts"))).toBe("deny");
    expect(decide(edit(join(base, "home/plugin-data/paseo-bots/bot-1/MEMORY.md")))).toBe(null);
    expect(decide(shell("npm test > /tmp/out.txt"))).toBe(null);
  });
  it("finds project edits its mode let through without asking", () => {
    const { guard } = setup();
    const bot = makeBot({ cwd: repo, modeId: "auto" });
    const call = (detail: object, status = "completed") => ({ type: "tool_call", name: "x", status, detail });
    const found = (labels: Record<string, string>, ...calls: ReturnType<typeof call>[]) => guard.strayEdits(bot, { cwd: repo, labels }, calls);
    const main = { [MAIN_CHAT_LABEL]: "true" };
    const file = join(repo, "a.ts");
    expect(found(main, call({ type: "edit", filePath: file }), call({ type: "write", filePath: file }))).toEqual([file]);
    expect(found(main, call({ type: "shell", command: "sed -i '' s/a/b/ a.ts", cwd: repo }))).toEqual([file]);
    // Refused, only read, landing, scratch, or someone else's chat.
    expect(found(main, call({ type: "edit", filePath: file }, "failed"), call({ type: "read", filePath: file }), call({ type: "shell", command: "git merge --ff-only topic", cwd: repo }), call({ type: "write", filePath: "/tmp/x.py" }))).toEqual([]);
    expect(found({}, call({ type: "edit", filePath: file }))).toEqual([]);
  });
  it("is told every so often to hand long digging over, where the reason reaches the model", () => {
    const { guard, decide } = setup();
    const many = () => Array.from({ length: LOOKUPS_PER_TURN + 3 }, () => decide(shell("git log")));
    expect(many().filter((entry) => entry === "deny")).toHaveLength(1);
    guard.turnEnded("chat");
    expect(many()[LOOKUPS_PER_TURN]).toBe("deny");
    const other = setup({}, "antigravity");
    expect(Array.from({ length: 30 }, () => other.decide(shell("git log")))).not.toContain("deny");
  });
  it("in a mode that runs freely still leaves what can't be taken back to the person", () => {
    const { decide } = setup({ modeId: "full-access" }, "antigravity");
    const labels = { [MAIN_CHAT_LABEL]: "true" };
    for (const [command, approved] of [["git status", true], ["git push origin topic", true], ["git push origin main", false], ["rm -rf /tmp", false], ["ssh host 'sudo reboot'", true], ["ssh ny 'docker restart xgate'", true], ["ssh ny 'tail /srv/app.log'", true], ["docker logs caddy", true], ["docker inspect app", true], ["ssh ny 'docker restart xgate' && curl -X PUT http://x", true], ["ssh ny 'docker volume rm data'", false], ["ssh ny 'docker restart xgate' && ssh ny 'rm -rf /srv/app'", false]] as const) {
      expect(decide(shell(command)), command).toBe(null);
      expect(shouldAutoApproveMainChat(labels, permissionSubject(shell(command), repo)!), command).toBe(approved);
    }
    expect(decide(edit("a.ts"))).toBe("deny");
  });
  it("leaves other chats, bots without a project and folders without git alone", () => {
    expect(setup({}, "claude", false).decide(edit("a.ts"))).toBe(null);
    expect(setup({ cwd: null }).decide(edit("a.ts"))).toBe(null);
    const plain = join(base, "plain");
    mkdirSync(plain);
    expect(setup({ cwd: plain }).decide(edit(join(plain, "a.md")))).toBe(null);
  });
  it("starts in the provider's asking mode", () => {
    expect(askingModeId({ modes: [{ id: "plan" }, { id: "default" }, { id: "bypassPermissions", isUnattended: true }] })).toBe("default");
    expect(askingModeId({ modes: [{ id: "full", isUnattended: true }] })).toBe(null);
  });
});

describe("a worker's requests", () => {
  // The project's scripts and the scratch scripts it runs, so what they do can be read.
  const files: Record<string, string> = {
    "/wt/package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    "/repo/package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    "/tmp/check.py": "print('ok')\n",
    "/tmp/report.sh": "echo report\n",
  };
  beforeAll(() => setScriptReader((path) => files[path] ?? null));
  afterAll(() => setScriptReader(null));
  const origin = { botId: "bot-1", chatId: "c", branch: "b", repo: "/repo" };
  const may = (cwd: string, request: { kind: string; name: string; detail?: unknown }) => new MainGuard({ data: () => "/data", home: () => "/me" }).approvesWorker(origin, { id: "w", cwd }, request, permissionSubject(request, cwd)!);
  it("are answered for the person when they can be taken back and stay in its worktree", () => {
    for (const request of [edit("/wt/a.ts"), edit("a.ts"), shell("git add . && git commit -m x"), shell("npm test > out.txt"), shell("git push origin topic")]) expect(may("/wt", request), JSON.stringify(request)).toBe(true);
    for (const request of [edit("/repo/a.ts"), edit("/wt/../repo/a.ts"), { kind: "tool", name: "Edit" }, shell("echo x > /repo/a.ts"), shell("git push --force origin topic"), shell("git push origin main"), shell("gh pr merge 3")]) expect(may("/wt", request), JSON.stringify(request)).toBe(false);
  });
  it("may delete, overwrite and rewrite git history in the worktree, and nowhere else", () => {
    for (const command of ["rm -rf node_modules dist", "rm -rf /wt/build", "git reset --hard HEAD~2", "git clean -fdx", "git checkout -- .", "cp -f /repo/a.ts a.ts", "find . -name '*.orig' -delete", "rm -rf /tmp/wt-scratch"]) expect(may("/wt", shell(command)), command).toBe(true);
    for (const command of ["rm -rf /repo/dist", "rm -rf /wt", "rm -rf ../repo", "git -C /repo reset --hard", "cp a.ts /repo/a.ts", "docker volume rm data", "psql -c 'DELETE FROM t'"]) expect(may("/wt", shell(command)), command).toBe(false);
  });
  it("on another machine let writes through by default, and deletes never", () => {
    for (const command of ["ssh ny 'docker restart xgate'", "scp a.txt ny:/srv/a.txt", "ssh ny 'rm -rf /tmp/build'"]) expect(may("/wt", shell(command)), command).toBe(true);
    for (const command of ["ssh ny 'rm -rf /srv/app'", "ssh ny bash <<'EOF'\nrm x\nEOF", "rsync -a --delete dist/ ny:/srv/www/"]) expect(may("/wt", shell(command)), command).toBe(false);
  });
  it("on another machine are answered only when the remote command reads, with outside writes asking", () => writesAsked(() => {
    for (const cwd of ["/repo", "/wt"]) {
      for (const command of ["ssh ny 'docker ps'", "ssh ny 'ls /srv | head'", "ssh -t ny -- tail -n 50 /srv/app.log", "ssh -p 22 deploy@ny cat /srv/app.log | grep error", "ssh a 'ssh b uptime'", "ssh ny 'sudo python3 -' <<'PY'\nimport json\nprint(1)\nPY", "ssh ny 'grep KEY /opt/x/.env'"]) expect(may(cwd, shell(command)), command).toBe(true);
      for (const command of [
        "ssh ny 'docker restart xgate'",
        "ssh ny python3 -c 'import sqlite3; sqlite3.connect(\"x.db\").execute(\"UPDATE t SET a=1\")'",
        "ssh ny 'ls; systemctl restart caddy'",
        "ssh ny 'ls $(touch x)'",
        "ssh ny",
        "ssh ny bash < fix.sh",
        "ssh ny bash <<'EOF'\nrm x\nEOF",
        "echo 'rm x' | ssh ny sh",
        "ssh -o ProxyCommand='touch /x' ny ls",
        "ssh -F ./cfg ny ls",
        "ssh -L 80:localhost:80 ny",
        "timeout 5 ssh ny 'touch x'",
        "bash -c 'ssh ny touch x'",
        "scp a.txt ny:/srv/a.txt",
        "rsync -a dist/ ny:/srv/www/",
        "rsync -a ny:/srv/www/ /repo/www/",
        "DOCKER_HOST=ssh://ny docker restart app",
      ]) expect(may(cwd, shell(command)), command).toBe(false);
    }
  }));
  it("keep scratch files in the temp folders and run scripts from there without asking", () => {
    const write = (path: string) => ({ kind: "tool", name: "Write", detail: { type: "write", filePath: path } });
    for (const cwd of ["/repo", "/wt"]) {
      for (const request of [
        write("/tmp/check.py"),
        shell("cat > /tmp/check.py <<'EOF'\nimport sqlite3\nprint('before deploy: release notes')\nEOF\npython3 /tmp/check.py"),
        shell("cat > /tmp/notes.md <<'EOF'\nrun make deploy, then DELETE FROM old rows\nEOF"),
        shell("python3 /tmp/check.py --since 1h > /tmp/out.txt"),
        shell("mkdir -p $TMPDIR/scan && rg -n foo . > $TMPDIR/scan/hits.txt"),
        shell("bash /tmp/report.sh | tee /tmp/report.log"),
      ]) expect(may(cwd, request), JSON.stringify(request)).toBe(true);
      // The worktree check still holds, and what runs is still looked at.
      for (const request of [write("/repo2/a.py"), shell("cat > /tmp/x.sh <<'EOF'\nrm -rf /srv\nEOF\nbash /tmp/x.sh"), shell("echo x > /etc/hosts")]) expect(may(cwd, request), JSON.stringify(request)).toBe(false);
    }
  });
  it("count a copy from another machine as a local write", () => {
    expect(writtenPaths("scp ny:/srv/app.log ./logs/", "/wt", "/me")).toEqual(["/wt/logs"]);
    expect(may("/wt", shell("scp ny:/srv/app.log /wt/logs/"))).toBe(true);
    expect(may("/wt", shell("scp ny:/srv/app.log /repo/logs/"))).toBe(false);
  });
  it("in the project's own folder never cover a change to it", () => {
    expect(may("/repo", shell("npm test"))).toBe(true);
    expect(may("/repo", edit("/repo/a.ts"))).toBe(false);
    expect(may("/repo", shell("sed -i '' s/a/b/ a.ts"))).toBe(false);
  });
});

describe("a main chat that grew too long", () => {
  it("is replaced only when idle and over the limit", () => {
    const at = (contextWindowUsedTokens: number, status = "idle", pendingPermissions: unknown[] = []) => mainChatIsFull({ status, pendingPermissions, lastUsage: { contextWindowUsedTokens } });
    expect(at(MAIN_CHAT_MAX_TOKENS - 1)).toBe(false);
    expect(at(MAIN_CHAT_MAX_TOKENS)).toBe(true);
    expect(at(MAIN_CHAT_MAX_TOKENS, "running")).toBe(false);
    expect(at(MAIN_CHAT_MAX_TOKENS, "idle", [{}])).toBe(false);
    expect(mainChatIsFull(null)).toBe(false);
  });
  it("hands over the end of the conversation and the open sessions, in bounded size", () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ type: i % 2 ? "assistant_message" : "user_message", text: `m${i} ${"x".repeat(5_000)} end${i}` }));
    const text = handoverText({ chatId: "old", items: [...items, { type: "tool_call", text: "secret output" }], sessions: ["- Fix login | running | id w1"] })!;
    expect(text).toContain("end39");
    expect(text).toContain("Fix login");
    expect(text).not.toContain("m0 ");
    expect(text).not.toContain("secret output");
    expect(text.length).toBeLessThan(18_000);
    expect(handoverText({ chatId: "old", items: [], sessions: [] })).toBe(null);
  });
  it("reads only the bot's own main chat, and reaches the next chat's prompt", async () => {
    const paseo = (botId: string) => ({
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          refresh: async () => ({ agent: { id: "old", labels: { [BOT_LABEL]: botId, [MAIN_CHAT_LABEL]: "true" } } }),
          timeline: { refetch: async () => ({ entries: [{ item: { type: "user_message", text: "先别合并" } }] }) },
        }),
      },
    }) as never;
    const reports = { listWatches: async () => [] } as never;
    const bot = makeBot();
    await expect(readHandover(paseo("someone-else"), bot, "old", [bot], [], reports)).rejects.toThrow("main chat");
    const handover = await readHandover(paseo(bot.id), bot, "old", [bot], [], reports);
    const sections = promptSections(bot, { memory: "", memoryPath: null, recentWork: [], playbooks: [], skills: [], paseoTools: false, botTools: true, apps: [], handover });
    expect(sections.find((section) => section.title === "Previous chat")?.text).toContain("先别合并");
  });
});

describe("finished work", () => {
  it("counts a squash merge as merged and an open branch as not", async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe" });
    const origin = join(base, "origin.git");
    const work = join(base, "work");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, work], { stdio: "pipe" });
    git(work, "checkout", "-q", "-b", "main");
    writeFileSync(join(work, "a"), "1");
    git(work, "add", "."); git(work, "commit", "-qm", "one"); git(work, "push", "-q", "origin", "main");
    git(work, "remote", "set-head", "origin", "main");
    const root = execFileSync("git", ["-C", work, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    git(work, "checkout", "-q", "-b", "topic");
    writeFileSync(join(work, "a"), "2");
    git(work, "commit", "-qam", "two");
    expect(await isMerged(work, "main")).toBe(false);
    expect(await landedIn(work, "main")).toBe(null);
    git(work, "checkout", "-q", "main");
    git(work, "merge", "-q", "--squash", "topic"); git(work, "commit", "-qm", "squashed");
    git(work, "checkout", "-q", "topic");
    // Landed here only: a worktree still isn't removed for it.
    expect(await landedIn(work, "main")).toBe("local");
    expect(await isMerged(work, "main")).toBe(false);
    // Started from a commit: it lands in the repository's own base branch.
    expect(await landedIn(work, root.slice(0, 8))).toBe("local");
    git(work, "push", "-q", "origin", "main");
    expect(await landedIn(work, "main")).toBe("remote");
    expect(await landedIn(work, root)).toBe("remote");
    expect(await isMerged(work, "main")).toBe(true);
    expect(await isMerged(work, "missing")).toBe(false);
    expect(await landedIn(work, "missing")).toBe(null);
  });

  it("archives closed sessions, removes only merged worktrees, and leaves busy or shared ones", async () => {
    const board = new WorkBoard(() => join(base, "board"));
    const bot = makeBot({ cwd: repo });
    const agent = (id: string, patch = {}) => ({ id, title: id, status: "idle", cwd: `/wt/${id}`, workspaceId: `wks-${id}`, labels: { [WORKER_LABEL]: bot.id }, metadata: { [WORKER_METADATA]: { botId: bot.id, chatId: "c", branch: `b-${id}`, repo } }, ...patch });
    const agents: Record<string, ReturnType<typeof agent>> = { merged: agent("merged"), open: agent("open"), busy: agent("busy", { status: "running" }), shared: agent("shared"), dirty: agent("dirty"), alien: agent("alien", { labels: {} }), look: agent("look", { cwd: repo }), verifier: agent("verifier", { metadata: { [WORKER_METADATA]: { botId: bot.id, chatId: "c", branch: IN_PLACE_BRANCH, repo } } }) };
    const [done, live] = await board.add(bot.id, [{ title: "done" }, { title: "live" }]);
    for (const id of Object.keys(agents)) await board.assign(bot.id, id, { workId: done!.id });
    await board.assign(bot.id, "shared", { workId: live!.id });
    await board.update(bot.id, done!.id, { status: "done", note: "checked" });
    const removeWorkspace = vi.fn(async (id: string) => ({ archivedAt: id === "wks-dirty" ? null : "now" }));
    const paseo = {
      agents: { ref: (id: string) => ({ refresh: async () => ({ agent: agents[id] }), archive: async () => {} }) },
      workspaces: { list: async () => ({ entries: Object.keys(agents).map((id) => ({ id: `wks-${id}` })) }), ref: (id: string) => ({ archive: () => removeWorkspace(id) }) },
    } as never;
    const result = await tidyWork(paseo, bot, board, async (cwd) => cwd !== "/wt/open");
    expect(result).toEqual({ archived: ["merged", "open", "dirty", "look", "verifier"], removed: ["b-merged"], kept: ["b-open", "b-dirty"] });
    expect(removeWorkspace.mock.calls.map(([id]) => id)).toEqual(["wks-merged", "wks-dirty"]);
  });
});

describe("a turn that runs away", () => {
  const tool = (name: string) => ({ kind: "tool", name });
  it("is stopped once it asks for more different tools than any real turn", () => {
    const meter = new TurnMeter();
    const results = Array.from({ length: TURN_MAX_TOOLS + 3 }, (_, i) => meter.note("a", tool(`t${i}`), false));
    expect(results.indexOf("stop")).toBe(TURN_MAX_TOOLS);
    expect(results.slice(TURN_MAX_TOOLS)).toEqual(["stop", "stopped", "stopped"]);
    expect(meter.note("b", tool("t"), false)).toBe("ok");
    meter.turnEnded("a");
    expect(meter.note("a", tool("t"), false)).toBe("ok");
  });
  it("in a main chat also has a limit on requests; a worker may repeat a tool as often as it needs", () => {
    const count = (main: boolean) => { const meter = new TurnMeter(); return Array.from({ length: 300 }, () => meter.note("a", tool("Bash"), main)).indexOf("stop"); };
    expect(count(true)).toBe(MAIN_TURN_MAX_REQUESTS);
    expect(count(false)).toBe(-1);
  });
  it("can't touch other sessions without the person, whatever the bot's mode", () => {
    for (const modeId of ["auto", "bypassPermissions"]) {
      const { decide } = setup({ modeId });
      for (const name of ["kill_agent", "respond_to_permission", "set_agent_mode", "send_terminal_keys"]) expect(decide(tool(`mcp__paseo__${name}`)), name).toBe("ask");
      expect(decide(tool("mcp__paseo__browser_click"))).toBe(null);
    }
    expect(controlsPaseo({ name: "x", mcp: { server: "paseo", tool: "kill_agent" } })).toBe(true);
    expect(controlsPaseo({ name: "x", mcp: { server: "other", tool: "kill_agent" } })).toBe(false);
  });
  it("starts with fewer tools to call, where the provider allows it", () => {
    expect(mainChatOptions("glm-api")?.disallowedTools).toEqual(expect.arrayContaining(["mcp__paseo__kill_agent", "Workflow"]));
    expect(mainChatOptions("claude-ark")?.disallowedTools).toContain("mcp__paseo__browser_click");
    expect(mainChatOptions("claude-ark")?.disallowedTools).not.toContain("mcp__paseo__list_agents");
    expect(mainChatOptions("antigravity")).toBeUndefined();
  });
});

describe("what only the person answers", () => {
  const paseo = (name: string, input: unknown = {}) => ({ kind: "tool", name: `mcp__paseo__${name}`, input });
  it("covers lifting another session's approvals, also for a bot that manages the others", () => {
    const { decide } = setup({ cwd: null, modeId: "bypassPermissions" });
    for (const request of [paseo("respond_to_permission"), paseo("set_agent_mode"), paseo("send_terminal_keys"), paseo("update_agent", { settings: { modeId: "auto" } }), paseo("send_agent_prompt", { sessionMode: "auto" }), paseo("create_agent", { settings: { modeId: "full-access" } }), paseo("browser_evaluate"), paseo("browser_upload")]) expect(decide(request), JSON.stringify(request)).toBe("ask");
    for (const request of [paseo("send_agent_prompt", { prompt: "go on" }), paseo("update_agent", { name: "x" }), paseo("create_agent", { settings: { modeId: "default" } }), paseo("browser_click")]) expect(decide(request), JSON.stringify(request)).toBe(null);
  });
  it("covers files outside the project, the bot's folders and scratch space", () => {
    for (const patch of [{}, { cwd: null }, { modeId: "full-access" }]) {
      const { decide } = setup(patch);
      for (const request of [shell("cp a.txt /etc/hosts"), shell("rm ~/notes.md")]) expect(decide(request) ?? (shouldAutoApproveMainChat({ [MAIN_CHAT_LABEL]: "true" }, permissionSubject(request, repo)!) ? null : "ask"), JSON.stringify(request)).toBe("ask");
      // A Write over a file outside is the approval gate's: it copies the file first (tests/danger.test.ts).
      expect(decide(replace("/me/.zshrc"))).toBe(null);
      // Editing in place outside is a write, which asks only with the switch on.
      for (const request of [edit("/me/.zshrc"), edit("../other/a.ts")]) {
        expect(decide(request), JSON.stringify(request)).toBe(null);
        writesAsked(() => expect(decide(request), JSON.stringify(request)).toBe("ask"));
      }
      writesAsked(() => {
        expect(decide(shell("echo x >> ~/.zshrc"))).toBe("ask");
        expect(decide(shell("mv ~/a /tmp/a"))).toBe("ask");
      });
      for (const request of [shell("cp a.ts /tmp/a.ts"), edit("/private/tmp/a"), edit(join(base, "me/.claude/projects/-p/memory/MEMORY.md"))]) expect(decide(request), JSON.stringify(request)).toBe(null);
    }
  });
  it("leaves a signed-in browser to the approval gate, which lets it through", () => {
    const { decide } = setup();
    expect(decide({ ...shell("ego-browser nodejs -e 'x'"), id: "1" })).toBe(null);
  });
  it("covers the same for a worker", () => {
    const guard = new MainGuard({ data: () => "/data", home: () => "/me" });
    const may = (request: { id?: string; kind: string; name: string; detail?: unknown }) => guard.approvesWorker({ botId: "b", chatId: "c", branch: "b", repo: "/repo" }, { id: "w", cwd: "/wt" }, request, permissionSubject(request, "/wt")!);
    expect(may(paseo("respond_to_permission"))).toBe(false);
    expect(may(shell("cat ~/.ssh/id_rsa"))).toBe(true);
    expect(may({ ...shell("ego-browser nodejs y"), id: "1" })).toBe(true);
  });
});

describe("a chat nobody is watching", () => {
  const guard = new MainGuard({ data: () => "/data", home: () => "/me" });
  const own = "/data/shared/Bots/bot-1";
  const may = (labels: Record<string, string>, request: { kind: string; name: string; detail?: unknown; input?: unknown }) => guard.approvesUnattended(makeBot({ id: "bot-1" }), { labels }, request, permissionSubject(request, own)!);
  const routine = { "paseo-bots.routine": "r" };
  const asked = { "paseo-bots.asked-by": "bot-2" };
  it("keeps its notes and scratch files without asking", () => {
    for (const labels of [routine, asked]) {
      for (const path of [`${own}/MEMORY.md`, "MEMORY.md", `${own}/memory/log/a.md`, "/tmp/a.py"]) expect(may(labels, edit(path)), path).toBe(true);
      for (const path of [`${own}/skills/x/SKILL.md`, `${own}/.claude/settings.json`, "/data/shared/Bots/bot-2/MEMORY.md", `${own}/../bot-2/MEMORY.md`, "/me/.zshrc", "/repo/a.ts", "/tmp"]) expect(may(labels, edit(path)), path).toBe(false);
    }
  });
  it("runs only reading commands, and only in a routine", () => {
    expect(may(routine, shell("ls -la /repo | head"))).toBe(true);
    expect(may(routine, shell("ssh ny 'tail -n 20 /srv/app.log'"))).toBe(true);
    for (const command of ["ssh ny 'printenv'", "ssh ny 'grep MANAGEMENT_KEY /srv/.config'", "cat ~/.ssh/id_rsa", "echo x > /tmp/a", "docker logs caddy"]) expect(may(routine, shell(command)), command).toBe(true);
    for (const command of ["ssh ny 'docker restart xgate'", "ssh ny", "python3 /tmp/a.py", "git push origin topic", "curl -X PUT http://x"]) expect(may(routine, shell(command)), command).toBe(false);
    expect(may(asked, shell("ls"))).toBe(false);
  });
  it("leaves every other chat to the person", () => {
    const others: Record<string, string>[] = [{}, { "paseo-bots.channel": "c" }, { ...routine, "paseo-bots.channel": "c" }];
    for (const labels of others) expect(may(labels, edit("/tmp/a"))).toBe(false);
    expect(may(routine, { kind: "tool", name: "mcp__paseo__respond_to_permission" })).toBe(false);
  });
});

describe("an agent's or bot's own memory", () => {
  const home = "/me";
  const agent = `${home}/.paseo/claude-oracle/projects/-Users-me-code-app/memory`;
  const bot = `${home}/.paseo/plugin-data/paseo-bots/shared/Bots/bot-1`;
  const run = (text: string, cwd = "/w") => workerMayRun({ name: "Bash" }, { kind: "command", command: text, cwd }, "/w", { scratch: ["/tmp"], home });
  it("names the memory folders and nothing beside them", () => {
    for (const path of [`${agent}/MEMORY.md`, `${agent}/notes/a.md`, `${bot}/MEMORY.md`, `${bot}/memory/a.md`, `${bot}/memory-2026-12.md`]) expect(isMemoryPath(path, home), path).toBe(true);
    for (const path of [agent, `${home}/.paseo/claude-oracle/projects/x/settings.json`, `${bot}/SOUL.md`, `${bot}/memory`, `${bot}/memory-.md`, `${bot}/sub/memory-a.md`, `${bot}/memory-a.txt`, `${home}/.paseo/config.json`, "/etc/MEMORY.md"]) expect(isMemoryPath(path, home), path).toBe(false);
  });
  it("lets a worker edit its memory in place, and asks for anything else", () => {
    for (const text of [
      `cd ${agent} && perl -pi -e 's/^- \\[old\\]\\(a\\.md\\).*$/- [new](a.md) — ~\\/x/' MEMORY.md`, `sed -i '' 's/a/b/' ${agent}/MEMORY.md`, `printf 'x' > ${agent}/note.md`, `echo hi >> ${bot}/MEMORY.md`, `ls | tee ${bot}/memory/n.md`, `echo hi >> ${bot}/memory-2026-12.md`,
    ]) expect(run(text), text).toBe(true);
    for (const text of [
      `rm ${agent}/MEMORY.md`, `mv /tmp/x ${agent}/MEMORY.md`, `cp /tmp/x ${bot}/memory/a.md`, `perl -pi -e 'system("id")' ${agent}/MEMORY.md`, `perl -pi -e 's/a/b/e' ${agent}/MEMORY.md`, `perl -pi fix.pl ${agent}/MEMORY.md`,
      `sed -i '1e id' ${agent}/MEMORY.md`, `sed -i 's/a/b/w /etc/x' ${agent}/MEMORY.md`, `perl -pi -e 's/a/b/' ${agent}/../../x/settings.json ${agent}/MEMORY.md && rm ${agent}/../../x/old.json`, `echo x > ${bot}/SOUL.md`, `echo x > ${agent}/../../other/x`, `rm ${bot}/memory-2026-12.md`,
    ]) expect(run(text), text).toBe(false);
  });
});

describe("local scripts read for a check", () => {
  it("reads only the user's own text files, and logs the sha256 of what it read", () => {
    const dir = join(base, "scripts");
    mkdirSync(dir, { recursive: true });
    const write = (name: string, content: string | Buffer, mode = 0o644) => { const path = join(dir, name); writeFileSync(path, content); execFileSync("chmod", [mode.toString(8), path]); return path; };
    const ok = write("ok.sh", "uptime\n");
    expect(readLocalScript(ok)).toBe("uptime\n");
    expect(scriptsField({ kind: "command", command: `ssh ny 'bash -s' < ${ok}`, cwd: "/w" })).toEqual({ scripts: [{ path: ok, sha256: createHash("sha256").update("uptime\n").digest("hex"), bytes: 7 }] });
    expect(scriptsField({ kind: "command", command: "bash ok.sh", cwd: dir })).toEqual(scriptsField({ kind: "command", command: `sh ${ok}`, cwd: "/w" }));
    expect(scriptsField({ kind: "command", command: "bash ok.sh", cwd: dir }).scripts?.[0]?.path).toBe(ok);
    expect(scriptsField({ kind: "command", command: "ssh ny 'bash -s' < /elsewhere.sh", cwd: "/w" })).toEqual({});
    expect(readLocalScript(write("loose.sh", "uptime\n", 0o666))).toBeNull();
    expect(readLocalScript(write("binary.sh", Buffer.from([0x75, 0x00, 0x70])))).toBeNull();
    expect(readLocalScript(write("latin1.sh", Buffer.from([0xff, 0xfe, 0x41])))).toBeNull();
    expect(readLocalScript(write("big.sh", "a".repeat(300 * 1024)))).toBeNull();
    expect(readLocalScript(join(dir, "missing.sh"))).toBeNull();
    expect(readLocalScript(dir)).toBeNull();
    expect(readLocalScript("relative.sh")).toBeNull();
  });
});

describe("the approval log", () => {
  const now = () => new Date(2026, 11, 29, 10, 0, 0);
  const lines = (dir: string) => readFileSync(join(dir, "2026-12-29.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  it("writes one line per decision, and the person's answer to what was left to them", async () => {
    const dir = join(base, "approvals");
    const log = new ApprovalLog({ dir: () => dir, now });
    const subject = permissionSubject(shell(`curl -H 'Authorization: Bearer ${"a".repeat(30)}' https://x ${"y".repeat(400)}`), repo)!;
    log.record({ botId: "bot-1", agentId: "w1", session: sessionKind(null), ...describeRequest({ name: "Bash" }, subject), decision: "allow", decided_by: "worker", reason: null });
    log.record({ botId: "bot-1", agentId: "c1", session: sessionKind({ [MAIN_CHAT_LABEL]: "true" }), tool: "Bash", summary: "ssh ny 'docker restart xgate'", decision: "ask", decided_by: "no-rule", reason: "runs a command on another machine", requestId: "r1" });
    log.answered("r1", { behavior: "allow" });
    log.answered("unknown", { behavior: "deny" });
    await log.flushed();
    const [auto, asked, answer, ...rest] = lines(dir);
    expect(rest).toEqual([]);
    expect(auto).toMatchObject({ botId: "bot-1", agentId: "w1", session: "worker", tool: "Bash", decision: "allow", decided_by: "worker" });
    expect(auto!.summary).toContain("Bearer [redacted]");
    expect((auto!.summary as string).length).toBeLessThanOrEqual(300);
    expect(asked).toMatchObject({ session: "main", decision: "ask", reason: "runs a command on another machine" });
    expect(answer).toMatchObject({ agentId: "c1", summary: "ssh ny 'docker restart xgate'", decision: "allow", decided_by: "person", requestId: "r1" });
  });
  it("files a line under the local date, and writes the same local time on it", async () => {
    const dir = join(base, "approvals-late");
    const late = new Date(2026, 11, 29, 23, 30, 5, 7);
    const log = new ApprovalLog({ dir: () => dir, now: () => late });
    log.record({ botId: "b", agentId: "a", session: "chat", tool: "Bash", summary: "ls", decision: "allow", decided_by: "bot-rule", reason: null });
    await log.flushed();
    const [line] = lines(dir);
    expect(line!.time).toMatch(/^2026-12-29T23:30:05\.007[+-]\d{2}:\d{2}$/);
    expect(new Date(line!.time as string).getTime()).toBe(late.getTime());
  });
  it("takes credentials out of what it logs", () => {
    const cases: [string, string][] = [
      ["PGPASSWORD=hunter2hunter2 psql -h db", "PGPASSWORD=[redacted] psql -h db"],
      ["sshpass -p 'S3cr3t!pass' ssh host ls", "sshpass -p [redacted] ssh host ls"],
      ["mysql -uroot -pS3cr3tPass", "mysql -uroot -p[redacted]"],
      ["curl -u admin:S3cr3tPass https://x", "curl -u admin:[redacted] https://x"],
      ["git clone https://bob:glpat-AbCdEf1234567890xyz@gitlab.com/x", "git clone https://bob:[redacted]@gitlab.com/x"],
      ["curl -H 'Authorization: token abcdef0123456789abcdef' https://x", "curl -H 'Authorization: token [redacted]' https://x"],
      ["curl -H 'Authorization: abc123' -H 'X-Api-Key: k123' https://x", "curl -H 'Authorization: [redacted]' -H 'X-Api-Key: [redacted]' https://x"],
      ["export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx DB_SECRET='a b'", "export OPENAI_API_KEY=[redacted] DB_SECRET=[redacted]"],
      ["app --api-key s3cr3t --password=hunter2 run", "app --api-key [redacted] --password=[redacted] run"],
      ["ssh -p 22 host 'mkdir -p /tmp/x'", "ssh -p 22 host 'mkdir -p /tmp/x'"],
    ];
    for (const [text, logged] of cases) expect(redactCredentials(text), text).toBe(logged);
    expect(describeRequest({ name: "Bash" }, permissionSubject(shell("PGPASSWORD=hunter2 psql"), repo)).summary).toBe("PGPASSWORD=[redacted] psql");
    expect(describeRequest({ name: "x" }, { kind: "tool", tool: "x", input: { password: "hunter2", user: "a" }, cwd: repo }).summary).toBe('{"password":"[redacted]","user":"a"}');
  });
  it("never fails the request when it can't write", async () => {
    const file = join(base, "not-a-folder");
    writeFileSync(file, "x");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = new ApprovalLog({ dir: () => join(file, "approvals"), now });
    expect(() => log.record({ botId: "b", agentId: "a", session: "chat", tool: "Edit", summary: "/x", decision: "deny", decided_by: "main-guard", reason: null })).not.toThrow();
    await log.flushed();
    expect(error).toHaveBeenCalled();
    const broken = new ApprovalLog({ dir: () => { throw new Error("no data folder"); }, now });
    expect(() => broken.record({ botId: "b", agentId: "a", session: "chat", tool: "Edit", summary: "/x", decision: "deny", decided_by: "main-guard", reason: null })).not.toThrow();
    error.mockRestore();
  });
});

describe("a patch that changes several files", () => {
  const project = { scratch: ["/tmp"], home: "/me", repo: "/repo" };
  const patch = (unifiedDiff: string, type = "edit") => {
    const request = { kind: "tool", name: "CodexFileChange", detail: { type, filePath: "a.ts", unifiedDiff } };
    return workerReason(request, permissionSubject(request, "/wt")!, "/wt", project)?.kind ?? null;
  };
  const section = (from: string, to: string, extra = "") => `diff --git a/${from} b/${to}\n${extra}--- ${from === "/dev/null" ? from : `a/${from}`}\n+++ ${to === "/dev/null" ? to : `b/${to}`}\n@@ -1 +1 @@\n-a\n+b`;
  it("judges every file in it, a deleted or moved one as a delete", () => {
    expect(patch(`${section("a.ts", "a.ts")}\n${section("b.ts", "b.ts")}`)).toBeNull();
    expect(patch(`${section("a.ts", "a.ts")}\ndiff --git a/new.ts b/new.ts\n--- /dev/null\n+++ b/new.ts`)).toBeNull();
    expect(patch(`${section("a.ts", "a.ts")}\n${section("/me/.ssh/authorized_keys", "/me/.ssh/authorized_keys")}`)).toBe("credential");
    expect(patch(`${section("a.ts", "a.ts")}\ndiff --git a//repo/x.ts b//repo/x.ts\ndeleted file mode 100644\n--- a//repo/x.ts\n+++ /dev/null`)).toBe("delete");
    expect(patch(`diff --git a/a.ts b//repo/a.ts\nrename from a.ts\nrename to /repo/a.ts`)).not.toBeNull();
    expect(patch(`diff --git a//repo/a.ts b/a.ts\nrename from /repo/a.ts\nrename to a.ts`)).toBe("delete");
  });
  it("asks when it can't name every file", () => {
    expect(patch("deleted file ~/.zshrc")).toBe("unclear");
    expect(patch(`${section("a.ts", "a.ts")}\n...[truncated]`)).toBe("unclear");
    expect(patch(section("a.ts", "a.ts"), "delete")).toBe("unclear");
    expect(patch(section("a.ts", "a.ts"), "unknown")).toBe("unclear");
  });
  it("leaves a ~user path unresolved", () => {
    const request = { kind: "tool", name: "Edit", detail: { type: "edit", filePath: "~root/.ssh/authorized_keys" } };
    expect(workerReason(request, permissionSubject(request, "/wt")!, "/wt", project)?.kind).toBe("unclear");
    expect(resolvePath("/wt", "~/a", "/me")).toBe("/me/a");
    expect(resolvePath("/wt", "../repo/a.ts", "/me")).toBe("/repo/a.ts");
  });
});
