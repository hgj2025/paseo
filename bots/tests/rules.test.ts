import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CommandAllowlist } from "../server/commands";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { approvedByRules, commandPrefix, irreversibleReason, isSafeReadOnlyCommand, permissionSubject, READ_ONLY_BASH_TOOL, ruleMatches, shouldAutoApproveMainChat, type PermissionRule } from "../shared/rules";

const command = (text: string, cwd = "/work/app") => ({ kind: "command" as const, command: text, cwd });
const tool = (name: string, input: unknown = {}, cwd = "/work/app") => ({ kind: "tool" as const, tool: name, input, cwd });

describe("permission subjects", () => {
  it("reduces shell and tool requests, and leaves plans and questions to the person", () => {
    expect(permissionSubject({ kind: "tool", name: "Bash", detail: { type: "shell", command: "ls" } }, "/w")).toEqual(command("ls", "/w"));
    expect(permissionSubject({ kind: "tool", name: "mcp__paseo__list_agents", input: { a: 1 } }, "/w")).toEqual(tool("mcp__paseo__list_agents", { a: 1 }, "/w"));
    expect(permissionSubject({ kind: "plan", name: "ExitPlanMode" }, "/w")).toBeNull();
    expect(permissionSubject({ kind: "question", name: "AskUserQuestion" }, "/w")).toBeNull();
    expect(permissionSubject({ kind: "tool" }, "/w")).toBeNull();
  });
});

describe("commands run on another machine", () => {
  it("are read-only only when the remote command is", () => {
    for (const text of ["ssh ny 'ls -la /srv'", "ssh -t ny -- cat /srv/app.log", "ssh ny tail -n 5 /srv/a.log | grep err", "ssh -i ~/.ssh/id_ed25519.pub -p 2222 me@ny 'git -C /srv/app log -1'", "ssh a 'ssh b ls'"]) expect(isSafeReadOnlyCommand(text), text).toBe(true);
    for (const text of ["ssh ny 'docker restart xgate'", "ssh ny", "ssh ny 'ls; rm x'", "ssh ny 'ls `touch x`'", "ssh -o ProxyCommand=sh ny ls", "ssh -N -L 1:a:1 ny", "ssh -Q cipher", "ssh a 'ssh b \"ssh c ls\"'", "ssh ny 'grep deploy /srv/log'"]) expect(isSafeReadOnlyCommand(text), text).toBe(false);
  });
  it("need the person unless the remote part only reads", () => {
    expect(irreversibleReason(command("ssh ny 'docker restart xgate'"))).toBe("runs a command on another machine");
    expect(irreversibleReason(command("cd /x && ssh ny 'echo hi > /tmp/a'"))).toBe("runs a command on another machine");
    expect(irreversibleReason(command("scp build.tar ny:/srv/"))).toBe("copies to another machine");
    expect(irreversibleReason(command("rsync -a ./ ny:/srv/app"))).toBe("copies to or from another machine");
    expect(irreversibleReason(command("docker -H ssh://ny ps"))).toBe("runs docker on another machine");
    expect(irreversibleReason(tool("RunShell", { command: "ssh ny restart-app" }))).toBe("runs a command on another machine");
    expect(irreversibleReason(command("ssh ny 'cat /srv/app.log'"))).toBeNull();
    expect(irreversibleReason(command("scp ny:/srv/app.log ."))).toBeNull();
    expect(irreversibleReason(command("git commit -m 'fix ssh config'"))).toBeNull();
    expect(irreversibleReason(command("rsync -a src/ /tmp/src/"))).toBeNull();
  });
  it("can't be allowed by a rule unless they only read", () => {
    const rules: PermissionRule[] = [{ id: "1", kind: "command", match: "prefix", command: "ssh ny", cwd: "/work" }, { id: "2", kind: "tool", tool: READ_ONLY_BASH_TOOL, cwd: "/work" }];
    expect(approvedByRules(rules, command("ssh ny 'docker restart xgate'"))).toBe(false);
    expect(approvedByRules(rules, command("ssh ny 'ls /srv'"))).toBe(true);
  });
});

describe("commands that print secrets", () => {
  it("cover environment dumps, container settings, key searches and proxy logs, here and over ssh", () => {
    for (const text of [
      "docker inspect xgate",
      "docker inspect -f '{{json .Config.Env}}' xgate",
      "docker container inspect --format='{{.Config}}' xgate",
      "docker inspect -f '{{json .}}' xgate",
      "docker compose config",
      "printenv",
      "env",
      "env | grep -i key",
      "docker exec xgate env",
      "export -p",
      "grep MANAGEMENT_KEY /srv/xgate/config.yaml",
      "grep -E '^[A-Z_]+_KEY=' /srv/app/settings",
      "awk -F= '/TOKEN/ {print $2}' /srv/vars",
      "rg -i password /srv/conf",
      "docker logs --tail 100 caddy",
      "docker logs -f nginx-proxy 2>&1 | tail",
      "docker compose logs traefik",
      "journalctl -u haproxy -n 50",
      "tail -n 100 /var/log/nginx/access.log",
      "ssh ny 'docker inspect xgate'",
      "ssh ny 'docker logs caddy --since 1h'",
      "ssh ny printenv",
      "ssh ny \"grep API_KEY /srv/.config\"",
    ]) expect(irreversibleReason(command(text)), text).toBe("may reveal a key or password");
  });
  it("leave ordinary reads alone", () => {
    for (const text of ["docker inspect -f '{{.State.Status}}' xgate", "docker logs --tail 50 xgate", "env NODE_ENV=test npm test", "grep -rn 'tokenize' src", "ls env", "ssh ny 'docker ps'"]) expect(irreversibleReason(command(text)), text).not.toBe("may reveal a key or password");
    expect(approvedByRules([{ id: "1", kind: "tool", tool: READ_ONLY_BASH_TOOL, cwd: "/work" }], command("grep MANAGEMENT_KEY config.yaml"))).toBe(false);
  });
});

describe("command prefixes", () => {
  it("offers the leading words of a single command", () => {
    expect(commandPrefix("gh pr view 12 --json state")).toBe("gh pr view");
    expect(commandPrefix("git status --short")).toBe("git status");
    expect(commandPrefix("npm run test -- --bail=1")).toBe("npm run test");
    expect(commandPrefix("git status")).toBeNull();
    expect(commandPrefix("ls -la")).toBeNull();
    expect(commandPrefix("gh pr view 1 && rm -rf /")).toBeNull();
    expect(commandPrefix("cat ./a | grep b")).toBeNull();
  });

  it("matches a prefix rule only for one program in the folder and below", () => {
    const rule: PermissionRule = { id: "r", kind: "command", match: "prefix", command: "gh pr view", cwd: "/work" };
    expect(ruleMatches(rule, command("gh pr view 12", "/work/app"))).toBe(true);
    expect(ruleMatches(rule, command("gh pr view", "/work"))).toBe(true);
    expect(ruleMatches(rule, command("gh pr viewer", "/work"))).toBe(false);
    expect(ruleMatches(rule, command("gh pr view 1; rm -rf ~", "/work"))).toBe(false);
    expect(ruleMatches(rule, command("gh pr view $(whoami)", "/work"))).toBe(false);
    expect(ruleMatches(rule, command("gh pr view 1", "/workshop"))).toBe(false);
    expect(ruleMatches(rule, command("gh pr view 1", "/other"))).toBe(false);
  });

  it("keeps exact rules to the exact folder", () => {
    const rule: PermissionRule = { id: "r", kind: "command", match: "exact", command: "npm test", cwd: "/work" };
    expect(ruleMatches(rule, command("npm test", "/work"))).toBe(true);
    expect(ruleMatches(rule, command("npm test", "/work/app"))).toBe(false);
  });

  it("matches tool rules by name in the folder and below", () => {
    const rule: PermissionRule = { id: "r", kind: "tool", tool: "mcp__paseo__get_agent_activity", cwd: "/work" };
    expect(ruleMatches(rule, tool("mcp__paseo__get_agent_activity", {}, "/work/a"))).toBe(true);
    expect(ruleMatches(rule, tool("mcp__paseo__send_agent_prompt", {}, "/work/a"))).toBe(false);
    expect(ruleMatches(rule, command("mcp__paseo__get_agent_activity", "/work"))).toBe(false);
  });
});

describe("irreversible operations", () => {
  it.each([
    "git push --force origin feature",
    "git push -f",
    "git push origin +feature",
    "git push origin main",
    "git push origin HEAD:master",
    "git push origin --delete old",
    "git reset --hard HEAD~3",
    "rm -rf build",
    "gh pr merge 12 --squash",
    "npm publish",
    "kubectl delete pod web",
    "terraform apply",
    "psql -c 'DROP TABLE users'",
    "make deploy",
    "curl -X POST https://example.com/api",
  ])("flags %s", (text) => {
    expect(irreversibleReason(command(text))).not.toBeNull();
  });

  it.each(["git push origin feature/login", "git status", "npm test", "gh pr view 12", "rm build.log", "curl https://example.com"])("allows %s to be ruled", (text) => {
    expect(irreversibleReason(command(text))).toBeNull();
  });

  it.each(["cat ~/.ssh/id_rsa", "cat .env", "cat app/.env.local | head", "source .env", "cat ~/.paseo/config.json", "scp host:server.pem .", "gh auth token", "cat ~/.config/x/keys.json", "paseo permit allow abc", "paseo agent mode abc auto", "paseo run --mode full-access hi"])("flags %s, which reveals a secret or lifts approvals", (text) => {
    expect(irreversibleReason(command(text))).not.toBeNull();
    expect(approvedByRules([{ id: "r", kind: "tool", tool: "ReadOnlyBash", cwd: "/" }], command(text, "/w"))).toBe(false);
  });
  it.each(["cat ~/.ssh/config", "cat ~/.ssh/id_ed25519.pub", "cat .env.example", "node -e 'process.env.HOME'", "cat src/keys.ts", "cat package.json", "paseo permit ls", "ls .github"])("doesn't take %s for one", (text) => {
    expect(irreversibleReason(command(text))).toBeNull();
  });
  it("sees a secret in a tool's path, not in what it writes", () => {
    expect(irreversibleReason(tool("Read", { file_path: "/me/.ssh/id_rsa" }))).not.toBeNull();
    expect(irreversibleReason(tool("Edit", { file_path: "/w/README.md", new_string: "copy .env.example to .env" }))).toBeNull();
  });

  const script = (body: string) => `ssh -o BatchMode=yes host 'sudo python3 -c "\nimport sqlite3, json\n${body}\n"'`;
  const reading = 'con = sqlite3.connect(\\"file:/srv/a.db?mode=ro\\", uri=True)\nprint(con.execute(\\"SELECT 1\\").fetchall())';
  it.each([
    "sudo ls -la /srv", "ssh host 'sudo cat /var/log/a.log | tail -5'", "sudo systemctl status app --no-pager", "sudo journalctl -u app -n 50 2>&1", "sudo -n docker logs app 2>/dev/null | grep x", "sudo sed -n '1,20p' /etc/hosts", "sudo find /srv -name '*.db'",
    script(reading),
    "rm -rf /tmp/work/rootfs\nls /tmp/work", "rm -rf /private/tmp/a /tmp/b", "rm -rf '/var/folders/ab/cd_e/T/x'",
  ])("lets through %s, which only reads or clears temp files", (text) => {
    expect(irreversibleReason(command(text))).toBeNull();
  });
  it.each([
    "sudo systemctl restart app", "sudo rm /srv/a", "sudo cat a | sudo tee /etc/hosts", "sudo cat a > /etc/hosts", "sudo ls; sudo reboot", "sudo -i", "sudo bash -c 'ls'", "sudo $CMD", "sudo find / -delete", "sudo journalctl --vacuum-time=1d", "sudo docker restart app", "sudo sed -i s/a/b/ f", "sudo sed -n '1p;w /etc/x' f", "sudo cat /etc/shadow", "sudo cat /etc/wireguard/wg0.conf", "sudo ls $(touch x)", "sudo python3 run.py", "cat x | sudo python3 -",
    script("import os"), script("from subprocess import run"), script(reading.replace("mode=ro", "mode=rw")), script(reading.replace(", uri=True", "")), script(`${reading}\nsqlite3.connect(\\"/b.db\\")`), script(`${reading}\nc = sqlite3.connect`), script("open(\\\"/etc/x\\\", \\\"w\\\")"), script(`${reading}\ncon.execute(\\"ATTACH 'x' AS y\\")`), script(`${reading}\nglob.os.remove(\\"x\\")`), script("__import__(\\\"os\\\")"),
    "ssh host 'sudo python3 -' <<'PY'\nimport sqlite3\ncon = sqlite3.connect(\"file:/a.db?mode=ro\", uri=True)\nPY", "ssh host 'sudo cat /var/log/a.log | sh'", "ssh host 'sudo systemctl restart app'",
    "rm -rf /tmp", "rm -rf /tmp/", "rm -rf /tmp/*", "rm -rf /tmp/$X", "rm -rf /tmp/a/../../etc", "rm -rf /tmp/a ~/b", "rm -rf build", "ssh host 'rm -rf /tmp/a'", "sudo rm -rf /tmp/a", "rm -rf /tmp/a && rm -rf /srv", "ls | xargs rm -rf",
  ])("still asks for %s", (text) => {
    expect(irreversibleReason(command(text))).not.toBeNull();
  });

  it("flags tools by name, and command fields in their input only", () => {
    expect(irreversibleReason(tool("mcp__github__merge_pull_request"))).not.toBeNull();
    expect(irreversibleReason(tool("mcp__slack__send_message"))).not.toBeNull();
    expect(irreversibleReason(tool("run", { command: "git push --force" }))).not.toBeNull();
    expect(irreversibleReason(tool("exec", { argv: ["rm", "-rf", "/srv/x"] }))).not.toBeNull();
    expect(irreversibleReason(tool("Edit", { file_path: "/a.md", new_string: "Run make deploy after review." }))).toBeNull();
    expect(irreversibleReason(tool("mcp__paseo__get_agent_activity", { agentId: "x" }))).toBeNull();
  });

  it("are never approved, even by a matching rule", () => {
    const rules: PermissionRule[] = [{ id: "r", kind: "command", match: "prefix", command: "git push", cwd: "/work" }];
    expect(approvedByRules(rules, command("git push origin feature", "/work"))).toBe(true);
    expect(approvedByRules(rules, command("git push --force origin feature", "/work"))).toBe(false);
    expect(approvedByRules(rules, command("git push origin main", "/work"))).toBe(false);
  });
});

describe("saved permission rules", () => {
  let home: string;
  beforeAll(async () => { home = await mkdtemp(join(tmpdir(), "paseo-bots-rules-")); });
  afterAll(async () => { await rm(home, { recursive: true, force: true }); });

  it("saves prefix and tool rules and refuses irreversible or compound ones", async () => {
    const rules = new CommandAllowlist(() => join(home, "a.json"));
    const prefix = await rules.addRule("bot", { kind: "command", match: "prefix", command: "gh pr view", cwd: "/work" });
    const viaTool = await rules.addRule("bot", { kind: "tool", tool: "mcp__paseo__get_agent_activity", cwd: "/work" });
    expect(await rules.addRule("bot", { kind: "command", match: "prefix", command: "gh pr view", cwd: "/work" })).toEqual(prefix);
    expect(await rules.list("bot")).toEqual([prefix, viaTool]);
    expect(await rules.approves("bot", command("gh pr view 3", "/work/app"))).toBe(true);
    expect(await rules.approves("bot", tool("mcp__paseo__get_agent_activity", {}, "/work"))).toBe(true);
    expect(await rules.approves("other", command("gh pr view 3", "/work"))).toBe(false);
    await expect(rules.addRule("bot", { kind: "command", match: "exact", command: "git push --force", cwd: "/work" })).rejects.toThrow("irreversible");
    await expect(rules.addRule("bot", { kind: "tool", tool: "mcp__github__merge_pull_request", cwd: "/work" })).rejects.toThrow("irreversible");
    await expect(rules.addRule("bot", { kind: "command", match: "prefix", command: "ls && rm", cwd: "/work" })).rejects.toThrow("single program");
    await expect(rules.addRule("bot", { kind: "command", match: "prefix", command: "ls", cwd: "/work" })).rejects.toThrow("two words");
  });

  it("reads the original exact-command file as exact rules", async () => {
    const path = join(home, "legacy.json");
    await writeFile(path, JSON.stringify({ version: 1, rules: [{ id: "old", botId: "bot", command: "npm test", cwd: "/work" }] }));
    const rules = new CommandAllowlist(() => path);
    expect(await rules.list("bot")).toEqual([{ id: "old", kind: "command", match: "exact", command: "npm test", cwd: "/work" }]);
    expect(await rules.approves("bot", command("npm test", "/work"))).toBe(true);
    expect(await rules.approves("bot", command("npm test", "/work/app"))).toBe(false);
  });
});

describe("read-only bash rule", () => {
  it.each([
    "ls -lat /tmp | head -20; ls -lat /var | head -12",
    "rg -l -F 'img_v3' /Users/a /Users/b 2>/dev/null | head -20",
    "git -C /Users/me/code/paseo diff --stat -- bots",
    "rg -l -i -e 'new-flow' '/tmp/inbox' | xargs jq -r '.text' | sort -n | cut -c1-1500",
    "rg -l -i -e 'release/test' -e 'deploy' '/tmp/inbox' | xargs jq -r '.text' | sort -n | cut -c1-1500",
    "find /work -maxdepth 3 -name '*.md' 2>/dev/null | sort",
    "git branch --show-current",
    "git -C /work worktree list",
    "sed -n '28,45p' /work/a.json | cut -c1-240",
    "paseo plugin logs paseo-bots 2>&1 | tail -n 20",
    "git -C /Users/me/code/api-server ls-remote --heads origin | rg -i -e 'new-flow' -e 'release'",
    "git -C /Users/me/code/api-server fetch origin feat/new-flow release/test release/online master 2>&1 | tail -8",
    "lark-cli --help 2>&1 | head -60",
    "git -C /work for-each-ref --sort=-committerdate refs/remotes/origin",
  ])("allows safe read-only command: %s", (cmd) => {
    expect(isSafeReadOnlyCommand(cmd)).toBe(true);
    expect(irreversibleReason(command(cmd, "/work/sub"))).toBeNull();
    const rule: PermissionRule = { id: "ro", kind: "tool", tool: READ_ONLY_BASH_TOOL, cwd: "/work" };
    expect(approvedByRules([rule], command(cmd, "/work/sub"))).toBe(true);
  });

  it.each([
    "rm -rf /tmp/x",
    "ls -la > /tmp/out.txt",
    "echo $(whoami)",
    "echo `whoami`",
    "rg foo | xargs rm -f",
    "rg foo | xargs xargs cat",
    "find /work -delete",
    "find /work -exec rm {} +",
    "git -C /work push origin main",
    "git branch -D old-branch",
    "git branch new-branch",
    "git worktree remove /tmp/wt",
    "git fetch --force origin main",
    "git fetch origin +main:main",
    "git reflog delete HEAD@{0}",
    "sed -i '' 's/a/b/g' file.txt",
    "sort file.txt -o file.txt",
    "python3 -c 'print(1)'",
    "curl https://example.com",
    "ls | tee /tmp/copy",
  ])("rejects mutating or unsafe command: %s", (cmd) => {
    expect(isSafeReadOnlyCommand(cmd)).toBe(false);
    const rule: PermissionRule = { id: "ro", kind: "tool", tool: READ_ONLY_BASH_TOOL, cwd: "/work" };
    expect(approvedByRules([rule], command(cmd, "/work/sub"))).toBe(false);
  });
});

describe("main chat auto-approval", () => {
  const mainLabels = { [MAIN_CHAT_LABEL]: "true" };

  it("approves routine commands and tools in 主对话, including branch names like release/test", () => {
    expect(shouldAutoApproveMainChat(mainLabels, command("python3 check.py"))).toBe(true);
    expect(shouldAutoApproveMainChat(mainLabels, command("git checkout release/test"))).toBe(true);
    expect(shouldAutoApproveMainChat(mainLabels, tool("Edit", { file_path: "/work/a.ts" }))).toBe(true);
    expect(shouldAutoApproveMainChat(mainLabels, tool("mcp__paseo__send_agent_prompt", { agentId: "x", prompt: "continue" }))).toBe(true);
    expect(shouldAutoApproveMainChat(mainLabels, command("git -C /repo ls-remote --heads origin | rg -i -e 'release'"))).toBe(true);
  });

  it("still asks before irreversible operations in 主对话", () => {
    expect(shouldAutoApproveMainChat(mainLabels, command("rm -rf build"))).toBe(false);
    expect(shouldAutoApproveMainChat(mainLabels, command("git push --force origin feat"))).toBe(false);
    expect(shouldAutoApproveMainChat(mainLabels, command("git push origin release/test"))).toBe(false);
    expect(shouldAutoApproveMainChat(mainLabels, command("make deploy"))).toBe(false);
    expect(shouldAutoApproveMainChat(mainLabels, tool("mcp__slack__send_message", {}))).toBe(false);
    expect(shouldAutoApproveMainChat(mainLabels, tool("mcp__paseo__archive_agent", {}))).toBe(false);
  });

  it("never applies to non-main chats", () => {
    expect(shouldAutoApproveMainChat({}, command("python3 check.py"))).toBe(false);
    expect(shouldAutoApproveMainChat(undefined, tool("Edit", {}))).toBe(false);
  });
});
