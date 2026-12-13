import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CommandAllowlist } from "../server/commands";
import { approvedByRules, commandPrefix, irreversibleReason, permissionSubject, ruleMatches, type PermissionRule } from "../shared/rules";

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

  it("flags tools by name, and command fields in their input only", () => {
    expect(irreversibleReason(tool("mcp__github__merge_pull_request"))).not.toBeNull();
    expect(irreversibleReason(tool("mcp__slack__send_message"))).not.toBeNull();
    expect(irreversibleReason(tool("run", { command: "git push --force" }))).not.toBeNull();
    expect(irreversibleReason(tool("exec", { argv: ["rm", "-rf", "/tmp/x"] }))).not.toBeNull();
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
