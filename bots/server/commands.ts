import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { isAbsolute, join } from "node:path";
import { redactSecrets } from "../shared/activity";
import { approvedByRules, irreversibleReason, isCompound, type PermissionRule, type PermissionSubject } from "../shared/rules";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, missingFile } from "./files";

// What a bot may do without asking: the person's own "always allow" choices,
// saved from approval cards. A rule is an exact command in a folder, a command
// prefix in a folder and below, or a tool in a folder and below. Rules live on
// this host apart from the bots' settings, so they're never exported.
//
// The file started as exact commands only ({id, botId, command, cwd}). Newer
// rules add `kind`, `match` and `tool`; an older plugin drops those fields and
// sees a prefix rule as an exact command, and a tool rule as an empty command,
// so a rollback only ever asks more.

const MAX_COMMAND_BYTES = 16_384;
const MAX_RULES_PER_BOT = 200;

export type CommandRule = PermissionRule;
export type NewRule =
  | { kind: "command"; match: "exact" | "prefix"; command: string; cwd: string }
  | { kind: "tool"; tool: string; cwd: string };

const StoredRule = z.object({
  id: z.string(),
  botId: z.string(),
  command: z.string(),
  cwd: z.string(),
  kind: z.enum(["command", "tool"]).optional(),
  match: z.enum(["exact", "prefix"]).optional(),
  tool: z.string().optional(),
});
type Stored = z.infer<typeof StoredRule>;
const StoredRules = z.object({ rules: z.array(StoredRule) });

function storePath(): string {
  return join(pluginDataPath(), "commands.json");
}

function toRule(stored: Stored): PermissionRule {
  if (stored.kind === "tool") return { id: stored.id, kind: "tool", tool: stored.tool ?? "", cwd: stored.cwd };
  return { id: stored.id, kind: "command", match: stored.match ?? "exact", command: stored.command, cwd: stored.cwd };
}

function toStored(botId: string, rule: PermissionRule): Stored {
  return rule.kind === "tool"
    ? { id: rule.id, botId, kind: "tool", tool: rule.tool, command: "", cwd: rule.cwd }
    : { id: rule.id, botId, kind: "command", match: rule.match, command: rule.command, cwd: rule.cwd };
}

function sameRule(a: PermissionRule, b: NewRule): boolean {
  if (a.kind === "tool" || b.kind === "tool") return a.kind === "tool" && b.kind === "tool" && a.tool === b.tool && a.cwd === b.cwd;
  return a.match === b.match && a.command === b.command && a.cwd === b.cwd;
}

/** Throws a message the person can act on when a rule can't be saved. */
function validateRule(rule: NewRule): void {
  if (!isAbsolute(rule.cwd) || rule.cwd.split(/[\\/]/).includes("..")) throw new Error("The folder must be an absolute path.");
  if (rule.kind === "tool") {
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(rule.tool)) throw new Error("That tool name can't be saved as a rule.");
    const reason = irreversibleReason({ kind: "tool", tool: rule.tool, input: null, cwd: rule.cwd });
    if (reason) throw new Error(`This tool always asks because it looks irreversible (${reason}).`);
    return;
  }
  const { command } = rule;
  if (!command.trim() || Buffer.byteLength(command, "utf8") > MAX_COMMAND_BYTES || /[\p{Cc}]/u.test(command.replace(/[\t\r\n]/g, ""))) {
    throw new Error("The command must be text of at most 16 KB.");
  }
  if (redactSecrets(command) !== command) throw new Error("Commands with credentials in them can't be saved. Use an environment variable instead.");
  const reason = irreversibleReason({ kind: "command", command, cwd: rule.cwd });
  if (reason) throw new Error(`This command always asks because it looks irreversible (${reason}).`);
  if (rule.match === "prefix" && (isCompound(command) || command.trim().split(/\s+/).length < 2)) {
    throw new Error("A command prefix must be at least two words and run a single program.");
  }
}

export class CommandAllowlist {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = storePath) {}

  private async load(): Promise<Stored[]> {
    try {
      return StoredRules.parse(JSON.parse(await readFile(this.path(), "utf8"))).rules;
    } catch (error) {
      if (missingFile(error)) return [];
      throw new Error("Couldn't read saved permission rules. The existing file was kept intact.", { cause: error });
    }
  }

  private change<T>(edit: (rules: Stored[]) => { rules: Stored[]; result: T }): Promise<T> {
    const run = async () => {
      const { rules, result } = edit(await this.load());
      await atomicWrite(this.path(), JSON.stringify({ version: 2, rules }, null, 2));
      return result;
    };
    const next = this.queue.then(run);
    this.queue = next.catch(() => {});
    return next;
  }

  async list(botId: string): Promise<PermissionRule[]> {
    return (await this.load()).filter((rule) => rule.botId === botId).map(toRule);
  }

  /** The original exact-command rule, kept for older app builds. */
  add(botId: string, command: string, cwd: string): Promise<PermissionRule> {
    return this.addRule(botId, { kind: "command", match: "exact", command, cwd });
  }

  async addRule(botId: string, input: NewRule): Promise<PermissionRule> {
    validateRule(input);
    return this.change((rules) => {
      const mine = rules.filter((rule) => rule.botId === botId).map(toRule);
      const same = mine.find((rule) => sameRule(rule, input));
      if (same) return { rules, result: same };
      if (mine.length >= MAX_RULES_PER_BOT) throw new Error(`A bot can have at most ${MAX_RULES_PER_BOT} permission rules.`);
      const rule: PermissionRule = { id: randomUUID(), ...input };
      return { rules: [...rules, toStored(botId, rule)], result: rule };
    });
  }

  remove(botId: string, id: string): Promise<boolean> {
    return this.change((rules) => {
      const next = rules.filter((rule) => rule.botId !== botId || rule.id !== id);
      return { rules: next, result: next.length !== rules.length };
    });
  }

  /** Whether the bot's rules approve this request; irreversible requests always ask. */
  async approves(botId: string, subject: PermissionSubject): Promise<boolean> {
    return approvedByRules(await this.list(botId), subject);
  }
}
