import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ApprovalGate } from "../server/approval-gate";
import { ApprovalDigest, digestMarkdown } from "../server/approval-digest";
import type { ApprovalEntry } from "../server/approval-log";
import { gitFolder, Snapshots } from "../server/snapshots";
import { workerWorkspace } from "../shared/coordination";
import { gatePlan } from "../shared/danger";
import { commandEffects, setGuardedProcesses, setPathProbe } from "../shared/effects";
import { paseoProcesses } from "../server/paseo-processes";
import { approvalEffects, approvalReason, type PermissionSubject, type Workspace, shouldAutoApproveMainChat } from "../shared/rules";

// Every command here is a string handed to the rule functions. Nothing runs it: no child_process, no
// shell. The files the snapshot tests copy are made with fs in a folder under /tmp and nowhere else.

const base = mkdtempSync("/tmp/paseo-bots-gate-test-");
afterAll(() => {
  setPathProbe(null);
  setGuardedProcesses([]);
  rmSync(base, { recursive: true, force: true });
});

const HOME = "/me";
// As on a real machine: the daemon (named by its process title) forks the plugin, a node process.
const PLUGIN_COMMAND = "/opt/homebrew/Cellar/node@24/24.15.0/bin/node /me/.local/share/paseo-private/releases/0.22.4/node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js";
const PROCESSES = paseoProcesses({ pid: 19604, ppid: 79384, execPath: "/opt/homebrew/Cellar/node@24/24.15.0/bin/node", argv: [PLUGIN_COMMAND.split(" ")[0]!, PLUGIN_COMMAND.split(" ")[1]!], parent: { name: "Paseo Daemon", command: "Paseo Daemon" } });
const space: Workspace = { roots: ["/w", "/tmp"], home: HOME };
const command = (text: string, cwd = "/w"): PermissionSubject => ({ kind: "command", command: text, cwd });
const plan = (text: string, workspace: Workspace = space, context: Parameters<typeof gatePlan>[1] = {}) =>
  gatePlan(approvalEffects(command(text), workspace), { backups: ["/me/Backups/paseo-bots/before-delete", "/me/Backups/paseo-snapshots"], ...context });
const asks = (text: string, workspace?: Workspace) => [...new Set(plan(text, workspace).asks.map((entry) => entry.danger))];

describe("what still asks", () => {
  it("asks about releases", () => {
    for (const text of ["git push origin main", "git push --force origin topic", "git push origin +topic", "git push origin :topic", "git push origin v1.2.3", "git push --tags", "npm publish", "gh pr merge 7 --merge", "gh workflow run deploy.yml", "terraform apply", "kubectl apply -f deploy.yaml", "helm upgrade web ./chart", "gh api -X PUT repos/o/r/contents/README.md -f message=x -f content=eA==", "make deploy", "cp -R bots ~/.paseo/plugins/x"]) {
      expect(asks(text), text).toEqual(["release"]);
    }
  });
  it("lets a tag or a version made here through: it's published only when pushed", () => {
    expect(asks('git tag -a v1.8.14 -m "Release"')).toEqual([]);
    expect(asks("npm version patch")).toEqual([]);
  });
  it("lets a script that only mentions a release through, and lists it as unreadable", () => {
    const words = gatePlan([{ kind: "release", reason: "runs tools/verify/full-regression.sh, a project script that mentions release" }]);
    expect(words.asks).toEqual([]);
    expect(words.notes.map((entry) => entry.note)).toEqual(["unreadable"]);
  });
  it("asks about deleting or rewriting database rows, here or over ssh", () => {
    for (const text of ['psql -h db.prod -c "DROP TABLE users"', 'psql -c "DELETE FROM users WHERE id = 1"', 'psql -c "TRUNCATE jobs"', 'psql -c "UPDATE users SET admin = true"', 'mysql -e "ALTER TABLE t DROP COLUMN c" prod', "redis-cli FLUSHALL", "dropdb app", "prisma migrate reset", `ssh prod 'psql -c "DELETE FROM jobs"'`]) {
      expect(asks(text), text).toEqual(["database"]);
    }
    // Adding rows is a write: listed in the report, not asked.
    expect(asks('psql -c "INSERT INTO log VALUES (1)"')).toEqual([]);
    expect(plan('psql -c "INSERT INTO log VALUES (1)"').notes.map((entry) => entry.note)).toEqual(["remote-write"]);
  });
  it("asks about deleting on another machine or in a service", () => {
    for (const text of ["ssh prod 'rm -rf /srv/app/releases/1'", "ssh prod rm /etc/nginx/sites-enabled/app", "rsync -a --delete dist/ prod:/srv/app/", "kubectl delete pod web-1", "aws s3 rm s3://bucket/key", "curl -X DELETE https://api.example.com/items/1", "helm uninstall web", "gh repo delete me/app --yes"]) {
      expect(asks(text), text).toEqual(["remote-delete"]);
    }
    // Writing over one file there replaces it: a remote write.
    const overwrite = plan("ssh prod 'echo ok > /srv/app/health.txt'");
    expect(overwrite.asks).toEqual([]);
    expect(overwrite.notes.map((entry) => entry.note)).toContain("remote-write");
  });
  it("asks about credentials", () => {
    for (const text of ["cp x ~/.ssh/config", "echo key >> ~/.ssh/authorized_keys", "ssh prod 'echo key >> ~/.ssh/authorized_keys'", "ssh prod 'sed -i s/no/yes/ /etc/ssh/sshd_config'", "cp new.pem /etc/ssl/private/site.pem", "rm ~/.aws/credentials", "scp ~/.ssh/id_ed25519 prod:/tmp/"]) {
      expect(asks(text), text).toEqual(["credential"]);
    }
    // A key file in the workspace is the workspace's.
    expect(asks("openssl genrsa -out /w/test.key 2048 && rm /w/test.key")).toEqual([]);
    // The shell's startup files run in every later shell and hold tokens.
    for (const text of ["echo 'export GH_TOKEN=x' >> ~/.zshrc", "cp zprofile ~/.zprofile", "echo 'alias k=kubectl' >> /me/.bashrc", "echo x > ~/.profile"]) {
      expect(asks(text), text).toEqual(["credential"]);
    }
    expect(asks("cat ~/.zshrc && grep PATH ~/.zprofile")).toEqual([]);
  });
  it("asks about stopping or restarting the daemon on 6767", () => {
    for (const text of ["paseo daemon restart", "paseo daemon stop", "kill $(lsof -ti :6767)", "lsof -ti:6767 | xargs kill -9", "pkill -f 'paseo daemon'", "killall node", "launchctl kickstart -k gui/501/sh.paseo.daemon", "ps aux | grep paseo | awk '{print $2}' | xargs kill", "sudo reboot"]) {
      expect(asks(text), text).toContain("daemon");
    }
    setGuardedProcesses(PROCESSES);
    // The daemon is the plugin process's parent; the plugin's own pid counts too.
    for (const text of ["kill 79384", "kill -9 79384", "kill -TERM 79384", "kill -9 4300 79384", "kill 19604"]) {
      expect(plan(text).asks, text).toEqual([{ danger: "daemon", reason: "stops the Paseo daemon this plugin runs in" }]);
    }
    // Picked by name or command line: the daemon's, the plugin's, or everyone's.
    for (const text of ["pkill -f @getpaseo/server", "pkill -f getpaseo", "pkill -f plugin-process", "pkill -f 'Paseo Daemon'", "pkill -f dist/server/server", "pkill -f '24.15.0/bin/node /me'", "pkill node", "killall 'Paseo Daemon'", "killall -m 'Pas.*'", "pkill -v vitest", "pkill -u dev", "killall -u dev"]) {
      expect(plan(text).asks.map((entry) => entry.danger), text).toEqual(["daemon"]);
    }
    // The same options in a cluster, or with the value joined on: the value isn't a pattern.
    for (const text of ["pkill -fu someone", "pkill -nu someone", "pkill -fU 501", "pkill -fP 79384", "pkill -P79384", "pkill -P 79384", "pkill -fF /tmp/x.pid", "pkill -usomeone", "pkill -9 -fu someone", "killall -usomeone", "killall -9 -u someone", "killall -c 'Paseo Daemon'", "pkill -fv vitest"]) {
      expect(plan(text).asks.map((entry) => entry.danger), text).toEqual(["daemon"]);
    }
    // A signal first, or an option with a pattern after it, still goes by the pattern.
    for (const text of ["pkill -TERM -f vitest", "pkill -USR1 vitest", "pkill -SIGTERM -f vitest", "pkill -9 -fu someone vitest", "killall -TERM Finder", "killall -c Finder"]) {
      expect(plan(text).asks, text).toEqual([]);
    }
    // Another daemon (a checkout's dev daemon), a kill of something else, a grep for the word.
    for (const text of ["PASEO_HOME=/tmp/dev-home paseo daemon restart", "paseo daemon restart --home /tmp/dev-home", "kill 4243", "pkill -f vitest", "pkill -f 'tsx watch'", "killall Finder", "killall -9 Finder", "grep kill ~/.paseo/daemon.log", "paseo daemon status"]) {
      expect(plan(text).asks, text).toEqual([]);
    }
    setGuardedProcesses([]);
  });
  it("guards the plugin's parent as the daemon, since the daemon forks the plugin", () => {
    expect(PROCESSES.map((process) => process.pid)).toEqual([19604, 79384]);
    expect(PROCESSES[0]!.command).toBe(PLUGIN_COMMAND);
    // Before ps has said what the parent is, any pkill asks; a parent of 1 means the daemon is gone.
    setGuardedProcesses(paseoProcesses({ pid: 19604, ppid: 79384, execPath: "/bin/node", argv: ["/bin/node", "/x/plugin-process.js"] }));
    expect(plan("pkill -f vitest").asks.map((entry) => entry.danger)).toEqual(["daemon"]);
    setGuardedProcesses([]);
    expect(paseoProcesses({ pid: 5, ppid: 1, execPath: "/bin/node", argv: ["/bin/node"] }).map((process) => process.pid)).toEqual([5]);
  });
  it("keeps a daemon stop off the quick ways through, where writes don't ask", () => {
    const main = { "paseo-bots.main": "true" };
    for (const text of ["paseo daemon restart", "sudo reboot", "kill $PID", "killall node"]) {
      expect(approvalReason(command(text), space)?.target, text).toEqual({ on: "daemon" });
      expect(shouldAutoApproveMainChat(main, command(text), space), text).toBe(false);
    }
  });
  it("asks about a kill whose target the command doesn't name, since it may be the daemon", () => {
    for (const text of ["kill -9 $(cat /tmp/some.pid)", "kill $PID", 'kill "$pid" 2>/dev/null || true', "kill -- -4300", "kill -9 -1", "kill `cat x.pid`", "pgrep -f vitest | xargs kill", "pkill -f \"$PATTERN\"", "sleep 1; kill %1 $CHILD"]) {
      expect(plan(text).asks, text).toEqual([{ danger: "daemon", reason: "kills a process it can't name from the command, which may be the Paseo daemon" }]);
    }
    // A kill in a script the command writes and runs is read too.
    expect(plan("cat > /tmp/stop.sh <<'EOF'\nkill $(cat /tmp/x.pid)\nEOF\nbash /tmp/stop.sh").asks.map((entry) => entry.danger)).toEqual(["daemon"]);
    // Written-out pids that aren't the daemon's, a job, a kill that only checks or lists.
    for (const text of ["kill 4300", "kill -9 4300 4301 2>/dev/null", "kill -s TERM 4300", "kill %1", "kill -0 $PID", "kill -s 0 $(cat pid)", "kill -l", "(sleep 2; kill 4300) &", "pkill -f vitest", "killall Finder", "ssh prod 'kill $(cat /run/app.pid)'"]) {
      expect(plan(text).asks, text).toEqual([]);
    }
    // Text that only mentions a kill: a heredoc written to a file nothing runs, a quoted string, a grep.
    for (const text of ["cat > /tmp/notes.md <<'EOF'\nkill $PID\nkillall node\nEOF", "echo 'kill $PID'", "grep -n 'kill $PID' /w/a.sh"]) {
      expect(plan(text).asks, text).toEqual([]);
    }
  });
  it("copies the plugin before an install into the plugin folder, which the person agreed to on the board", () => {
    for (const text of ["rsync -a --delete dist/ ~/.local/share/paseo-private/plugins/paseo-bots/", "cp -R bots/server /me/.local/share/paseo-private/plugins/paseo-bots/"]) {
      const result = plan(text);
      expect(result.asks, text).toEqual([]);
      expect(result.paths, text).toEqual(["/me/.local/share/paseo-private/plugins/paseo-bots"]);
      expect(result.notes.map((entry) => entry.note), text).toEqual(["outside-delete"]);
    }
  });
  it("asks about answering another session's approvals", () => {
    expect(asks("paseo permit allow b33047e permission-1")).toEqual(["approvals"]);
    expect(asks("paseo permit allow --help")).toEqual([]);
  });
});

describe("what goes through", () => {
  it("lets commands the rules can't read through, marked for the report", () => {
    for (const text of ["bash tools/verify/devbox-codex-agy-parity.sh", "rdev test 'go test ./...'", "eval \"$X\"", "./unknown-tool --flag"]) {
      const result = plan(text);
      expect(result.asks, text).toEqual([]);
      expect(result.notes.map((entry) => entry.note), text).toContain("unreadable");
    }
  });
  it("copies what a delete outside the workspace removes before it goes through", () => {
    const result = plan("rm -rf ~/code/old-project && rsync -a --delete src/ ~/vmcode/site/");
    expect(result.asks).toEqual([]);
    expect(result.paths).toEqual(["/me/code/old-project", "/me/vmcode/site"]);
    expect([...new Set(result.notes.map((entry) => entry.note))]).toEqual(["outside-delete"]);
    // find -delete keeps the folder it searches.
    expect(plan("find ~/code/app -name '*.log' -delete").paths).toEqual(["/me/code/app"]);
    expect(plan("find ~/code/app -name '*.log' -exec rm {} +").paths).toEqual(["/me/code/app"]);
  });
  it("copies the git folder before a branch, stash or ref is thrown away", () => {
    for (const text of ["git -C /me/code/app branch -D old", "git -C /me/code/app stash drop", "git -C /me/code/app stash clear", "git -C /me/code/app branch -f main topic", "git -C /me/code/app reflog expire --all"]) {
      const result = plan(text);
      expect(result.asks, text).toEqual([]);
      expect(result.repos, text).toEqual(["/me/code/app"]);
    }
  });
  it("leaves a delete it can't place to the hourly snapshot", () => {
    const result = plan('rm -rf "$TARGET"');
    expect(result.asks).toEqual([]);
    expect(result.paths).toEqual([]);
    expect(result.unplaced).toHaveLength(1);
  });
  it("asks about deleting the snapshots themselves", () => {
    expect(asks("rm -rf ~/Backups/paseo-snapshots/2027-01-01T010000")).toEqual(["snapshot"]);
    expect(asks("rm -rf ~/Backups")).toEqual(["snapshot"]);
  });
  it("asks about a delete here that no copy can hold", () => {
    for (const text of ["docker volume rm pgdata", "diskutil eraseDisk APFS X disk4", "crontab -r"]) expect(asks(text), text).toEqual(["snapshot"]);
    expect(asks("docker rm -f web")).toEqual([]);
  });
  it("lets a Paseo tool that removes its own records through, and asks about another MCP server's delete", () => {
    const tool = (name: string) => gatePlan(approvalEffects({ kind: "tool", tool: name, input: {}, cwd: "/w" }, space), { tool: name, paseoTool: name.startsWith("mcp__paseo__") });
    expect(tool("mcp__paseo__archive_agent").asks).toEqual([]);
    expect(tool("mcp__paseo__delete_schedule").unplaced).toHaveLength(1);
    expect(tool("mcp__lark__delete_message").asks.map((entry) => entry.danger)).toEqual(["remote-delete"]);
    expect(tool("KillShell").asks).toEqual([]);
  });
  it("judges a worker in its worktree as before: anything goes inside it", () => {
    const worker = workerWorkspace("/wt", { scratch: ["/tmp"], home: HOME, repo: "/repo" });
    expect(plan("rm -rf /wt/build && git -C /wt reset --hard", worker).paths).toEqual([]);
    expect(plan("rm -rf /repo/src", worker).paths).toEqual(["/repo/src"]);
  });
  it("records the host a remote effect happens on", () => {
    expect(commandEffects("ssh prod 'rm -rf /srv/x'", space, "/w")).toEqual([expect.objectContaining({ kind: "delete", host: "prod" })]);
  });
});

describe("snapshots before a delete", () => {
  const root = join(base, "backups", "before-delete");
  const hourlyRoot = join(base, "backups", "hourly");
  const snapshots = new Snapshots({ root: () => root, hourlyRoot: () => hourlyRoot });
  const files = join(base, "files");
  mkdirSync(join(files, "app", "node_modules", "dep"), { recursive: true });
  writeFileSync(join(files, "app", "a.txt"), "a");
  writeFileSync(join(files, "app", "node_modules", "dep", "i.js"), "x");
  writeFileSync(join(files, "note.md"), "n");

  it("copies files and folders, leaving node_modules and missing paths out", async () => {
    const taken = await snapshots.take({ paths: [join(files, "app"), join(files, "note.md"), join(files, "gone")], repos: [], label: { requestId: "r1" } });
    expect(taken.ok).toBe(true);
    if (!taken.ok) return;
    expect(readFileSync(join(taken.dir!, files, "app", "a.txt"), "utf8")).toBe("a");
    expect(readFileSync(join(taken.dir!, files, "note.md"), "utf8")).toBe("n");
    expect(existsSync(join(taken.dir!, files, "app", "node_modules"))).toBe(false);
    expect(taken.items.map((item) => item.kind)).toEqual(["dir", "file", "missing"]);
    expect(JSON.parse(readFileSync(join(taken.dir!, "manifest.json"), "utf8"))).toMatchObject({ requestId: "r1" });
  });
  it("has nothing to copy when nothing is there", async () => {
    expect(await snapshots.take({ paths: [join(files, "gone")], repos: [], label: {} })).toMatchObject({ ok: true, dir: null });
  });
  it("copies a worktree's shared git folder", async () => {
    const repo = join(base, "repo");
    mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
    mkdirSync(join(repo, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(repo, ".git", "refs", "heads", "old"), "abc\n");
    writeFileSync(join(repo, ".git", "worktrees", "wt", "commondir"), "../..\n");
    const worktree = join(base, "wt");
    mkdirSync(join(worktree, "src"), { recursive: true });
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`);
    expect(gitFolder(join(worktree, "src"))).toBe(join(repo, ".git"));
    const taken = await snapshots.take({ paths: [], repos: [worktree], label: {} });
    expect(taken.ok).toBe(true);
    if (taken.ok) expect(readFileSync(join(taken.dir!, repo, ".git", "refs", "heads", "old"), "utf8")).toBe("abc\n");
  });
  it("fails, so the request asks, when there's too much to copy or no repository", async () => {
    const small = new Snapshots({ root: () => root, hourlyRoot: () => hourlyRoot, maxEntries: 1 });
    expect(await small.take({ paths: [join(files, "app")], repos: [], label: {} })).toMatchObject({ ok: false, error: expect.stringContaining("more than 1") });
    expect(await snapshots.take({ paths: [], repos: [join(base, "nowhere")], label: {} })).toMatchObject({ ok: false });
  });
  it("keeps a link as a link", async () => {
    symlinkSync("/etc", join(files, "link"));
    const taken = await snapshots.take({ paths: [join(files, "link")], repos: [], label: {} });
    expect(taken.ok && taken.items[0]!.kind).toBe("link");
  });
  it("removes copies after 48 hours, and only folders it made", async () => {
    mkdirSync(join(root, "20260101-000000-0123abcd"), { recursive: true });
    mkdirSync(join(root, "keep-me"), { recursive: true });
    await new Snapshots({ root: () => root, hourlyRoot: () => hourlyRoot }).prune();
    expect(existsSync(join(root, "20260101-000000-0123abcd"))).toBe(false);
    expect(existsSync(join(root, "keep-me"))).toBe(true);
  });
  it("reads whether the hourly snapshot is fresh", () => {
    const now = new Date("2027-01-02T12:00:00+08:00");
    const at = (time: Date) => new Snapshots({ root: () => root, hourlyRoot: () => hourlyRoot, now: () => time });
    expect(at(now).hourly().fresh).toBe(false);
    mkdirSync(hourlyRoot, { recursive: true });
    writeFileSync(join(hourlyRoot, "status.json"), JSON.stringify({ last_ok: "2027-01-02T11:10:00+08:00", snapshot: "/b/2027-01-02T111000" }));
    expect(at(now).hourly()).toEqual({ fresh: true, at: "2027-01-02T11:10:00+08:00", snapshot: "/b/2027-01-02T111000" });
    expect(at(new Date("2027-01-02T13:00:00+08:00")).hourly().fresh).toBe(false);
  });
});

describe("the gate", () => {
  const root = join(base, "gate", "before-delete");
  const hourlyRoot = join(base, "gate", "hourly");
  const gate = new ApprovalGate(new Snapshots({ root: () => root, hourlyRoot: () => hourlyRoot }));
  const workspace: Workspace = { roots: [join(base, "gate", "ws")], home: HOME };
  const decide = (text: string, request: { name?: string; kind?: string; input?: unknown } = { name: "Bash" }) => gate.decide({ request, subject: command(text, workspace.roots[0]!), workspace, home: HOME, label: {} });

  it("lets ordinary and unreadable commands through with the reason logged", async () => {
    expect(await decide("ls -la && wc -l a.txt")).toMatchObject({ decision: "allow", policy: { verdict: "allow", why: "not one of the classes that ask" } });
    expect(await decide("./x.sh")).toMatchObject({ decision: "allow", policy: { notes: ["unreadable"] } });
  });
  it("asks about the classes, naming them for the notification", async () => {
    expect(await decide("git push origin main")).toMatchObject({ decision: "ask", category: "release", label: "发布", policy: { danger: ["release"] } });
    setGuardedProcesses(PROCESSES);
    expect(await decide("kill 79384")).toMatchObject({ decision: "ask", label: "停止或重启 Paseo daemon" });
    setGuardedProcesses([]);
  });
  // The gate's paths are made up (/me/…): /tmp is scratch, where deleting goes through without a copy.
  // What a copy holds is checked above, on real files under /tmp.
  it("copies first, then lets a delete outside the workspace through", async () => {
    const result = await decide("rm -rf /me/code/old-project");
    expect(result).toMatchObject({ decision: "allow", policy: { notes: ["outside-delete"], snapshot: { dir: null, paths: ["/me/code/old-project"] } } });
  });
  it("asks about a delete it can't place while the hourly snapshot isn't fresh", async () => {
    expect(await decide('rm -rf "$UNKNOWN"')).toMatchObject({ decision: "ask", policy: { danger: ["snapshot"] } });
    mkdirSync(hourlyRoot, { recursive: true });
    writeFileSync(join(hourlyRoot, "status.json"), JSON.stringify({ last_ok: new Date().toISOString(), snapshot: "/b/latest" }));
    expect(await decide('rm -rf "$UNKNOWN"')).toMatchObject({ decision: "allow", policy: { hourly: "/b/latest" } });
  });
  it("asks when the copy fails", async () => {
    expect(await decide("git -C /me/code/app branch -D old")).toMatchObject({ decision: "ask", policy: { danger: ["snapshot"], snapshot: { error: expect.stringContaining("isn't in a git repository") } } });
  });
  it("copies a file a Write tool replaces outside the workspace", async () => {
    const input = { file_path: "/me/notes.txt", content: "new" };
    const result = await gate.decide({ request: { kind: "tool", name: "Write", input }, subject: { kind: "tool", tool: "Write", input, cwd: workspace.roots[0]! }, workspace, home: HOME, label: {} });
    expect(result).toMatchObject({ decision: "allow", policy: { snapshot: { paths: ["/me/notes.txt"] } } });
  });
});

describe("the daily report", () => {
  const entry = (patch: Partial<ApprovalEntry>): ApprovalEntry => ({ time: "2027-01-01T10:00:00.000+08:00", botId: "b", agentId: "a", session: "worker", tool: "Bash", summary: "x", decision: "allow", decided_by: "policy", reason: null, ...patch });
  const entries = [
    entry({ summary: "git push origin main", decision: "ask", requestId: "r1", category: "release", policy: { verdict: "ask", danger: ["release"], why: "pushes to main" } }),
    entry({ summary: "git push origin main", decided_by: "person", requestId: "r1" }),
    entry({ summary: "rm -rf ~/code/old", policy: { verdict: "allow", why: "copied", notes: ["outside-delete"], snapshot: { dir: "/b/1", paths: ["/me/code/old"], ms: 3 } } }),
    entry({ summary: "ssh prod 'echo x >> /srv/log'", policy: { verdict: "allow", why: "x", notes: ["remote-write"] } }),
    ...["a", "b", "c"].map((name) => entry({ summary: `bash ${name}.sh`, policy: { verdict: "allow", why: `not one of the classes that ask; the rules can't read it (runs ${name}.sh, which it can't read)`, notes: ["unreadable"] } })),
    entry({ summary: "ls", decided_by: "worker" }),
  ];
  it("lists what asked with the answer, then what went through that's worth a look", () => {
    const text = digestMarkdown("2027-01-01", entries, [{ time: "2027-01-01T10:00:00+0800", ok: true, seconds: 40, snapshot: "/b/h1" }, { time: "2027-01-01T11:00:00+0800", ok: false, errors: "rsync exited 12" }]);
    expect(text).toContain("共 7 个请求：放行 6，问了你 1，拒绝 0");
    expect(text).toContain("[release] `git push origin main` → 你允许了");
    expect(text).toContain("`rm -rf ~/code/old` — 快照 /b/1");
    expect(text).toContain("## 放行的远程写入（1）");
    expect(text).toContain("- 3 次：runs …, which it can't read。例：`bash a.sh`");
    expect(text).toContain("每小时快照：成功 1 次，失败 1 次");
  });
  it("writes yesterday's report once, a little after midnight", async () => {
    const dir = join(base, "approvals");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "2027-01-01.jsonl"), entries.map((line) => JSON.stringify(line)).join("\n"));
    const at = (time: string) => new ApprovalDigest({ dir: () => dir, hourlyLog: () => join(base, "none.jsonl"), now: () => new Date(time) });
    expect(await at("2027-01-02T00:05:00").writeDue()).toBe(null);
    expect(await at("2027-01-02T09:00:00").writeDue()).toBe(join(dir, "digest-2027-01-01.md"));
    utimesSync(join(dir, "digest-2027-01-01.md"), new Date(0), new Date(0));
    expect(await at("2027-01-02T10:00:00").writeDue()).toBe(null);
    expect(readFileSync(join(dir, "digest-2027-01-01.md"), "utf8")).toContain("# 审批日报 2027-01-01");
  });
});
