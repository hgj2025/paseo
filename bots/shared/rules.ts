import { approvalPolicy } from "./approval-policy";
import { MAIN_CHAT_LABEL } from "./chat";
import { shellCommand } from "./commands";
import { commandEffects, type Effect, type EffectKind, type Workspace } from "./effects";
import { readsOnly } from "./shell-read-only";

export type { Effect, EffectKind, Workspace };

// Permission rules: what a bot may do without asking. Every permission request
// is reduced to a subject (a shell command, or a named tool with its input) in a
// folder, whatever provider or tool produced it. Rules are the person's own
// "always allow" choices.
//
// What always needs the person is decided by one principle (docs/approvals.md):
// inside the workspace anything goes; deleting outside it asks, here or on
// another machine, and so do releases and commands that hide what they run.
// Writing outside without deleting asks while the ASK_OUTSIDE_WRITES switch is on. Such
// requests are never approved by a rule and can't be saved as one.

export type PermissionSubject =
  | { kind: "command"; command: string; cwd: string; owns?: Workspace["owns"] }
  | { kind: "tool"; tool: string; input: unknown; cwd: string; owns?: Workspace["owns"] };

export type PermissionRule =
  | { id: string; kind: "command"; match: "exact" | "prefix"; command: string; cwd: string }
  | { id: string; kind: "tool"; tool: string; cwd: string };

/** Tool and shell requests only: plans, questions and mode switches are always the person's. */
export function permissionSubject(request: { kind?: string; name?: string; detail?: unknown; input?: unknown }, fallbackCwd: string): PermissionSubject | null {
  if (request.kind !== undefined && request.kind !== "tool") return null;
  const shell = shellCommand(request, fallbackCwd);
  if (shell) return { kind: "command", ...shell };
  const tool = request.name?.trim();
  if (!tool) return null;
  return { kind: "tool", tool, input: request.input ?? null, cwd: fallbackCwd };
}

/** Commands that run more than one program, redirect, or substitute can't match a prefix rule. */
export function isCompound(command: string): boolean {
  return /[;&|`<>\n\r]|\$\(/.test(command);
}

/**
 * The prefix a person can allow for a command: its leading words up to the
 * first option, path, assignment or quoted word, at most three, at least two.
 * "gh pr view 12 --json state" → "gh pr view".
 */
export function commandPrefix(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed || isCompound(trimmed)) return null;
  const words: string[] = [];
  for (const word of trimmed.split(/\s+/)) {
    if (words.length === 3 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(word) || /^\d+$/.test(word)) break;
    words.push(word);
  }
  if (words.length < 2) return null;
  const prefix = words.join(" ");
  return prefix === trimmed ? null : prefix;
}

/** Tools whose name says what they do, by the kind of change. */
const TOOL_KINDS: readonly [RegExp, EffectKind][] = [
  [/(kill|delete|remove|destroy|drop|purge|wipe)/i, "delete"],
  // Sending to people and moving money go out like a release: nothing takes them back.
  [/(deploy|rollback|release|publish|merge|send_?message|send_?mail|transfer|pay)/i, "release"],
  [/(post|archive)/i, "write"],
];

/** The order a request's effects are reported in: the one that matters most first. */
const PRIORITY: readonly EffectKind[] = ["credential", "delete", "release", "unclear", "write"];

function pick(effects: readonly Effect[], writes = approvalPolicy.askOutsideWrites): Effect | null {
  // Stopping the daemon is a write by kind, and asks whether other writes do or not.
  const daemon = effects.find((effect) => effect.target?.on === "daemon");
  if (daemon) return daemon;
  for (const kind of PRIORITY) {
    if (kind === "write" && !writes) continue;
    const found = effects.find((effect) => effect.kind === kind);
    if (found) return found;
  }
  return null;
}

/** What in a shell command needs the person, in this workspace; null when nothing does. */
export function commandReason(command: string, cwd: string, workspace: Workspace, writes = approvalPolicy.askOutsideWrites): Effect | null {
  // The read-only check only clears a command the effects agree with: it reads paths as text, so a link in /tmp fools it.
  return pick(commandEffects(command, workspace, cwd), writes);
}

/**
 * Why a request needs the person, with its kind, or null. Without a workspace,
 * the request's own folder is it. Reading, secrets included, never needs the person.
 */
export function approvalReason(subject: PermissionSubject, workspace?: Workspace, writes = approvalPolicy.askOutsideWrites): Effect | null {
  // The session's own scripts in the temp folders (server/own-scripts.ts), whichever workspace it's judged in.
  const space = { ...(workspace ?? { roots: [subject.cwd] }), ...(subject.owns ? { owns: subject.owns } : {}) };
  if (subject.kind === "command") return commandReason(subject.command, subject.cwd, space, writes);
  const name = subject.tool.split(/__|\./).at(-1) ?? subject.tool;
  for (const [pattern, kind] of TOOL_KINDS) {
    if (!pattern.test(name)) continue;
    const effect = { kind, reason: `${name} changes something that can't be taken back` };
    if (pick([effect], writes)) return effect;
  }
  // Tools that run commands carry them in their input. Only command-like fields
  // are checked, so editing a file that mentions "deploy" isn't flagged.
  for (const text of commandStrings(subject.input)) {
    const effect = commandReason(text, subject.cwd, space, writes);
    if (effect) return effect;
  }
  return null;
}

/**
 * Everything a request changes outside the workspace, writes included, in the order found: what the
 * approval gate (shared/danger.ts) sorts into asks, snapshots and the daily report. Editing tools'
 * files are added by the caller (coordination.ts toolEditEffects).
 */
export function approvalEffects(subject: PermissionSubject, workspace?: Workspace): Effect[] {
  const space = { ...(workspace ?? { roots: [subject.cwd] }), ...(subject.owns ? { owns: subject.owns } : {}) };
  if (subject.kind === "command") return commandEffects(subject.command, space, subject.cwd);
  const name = subject.tool.split(/__|\./).at(-1) ?? subject.tool;
  const kind = TOOL_KINDS.find(([pattern]) => pattern.test(name))?.[1];
  const named: Effect[] = kind ? [{ kind, reason: `${name} changes something that can't be taken back` }] : [];
  return [...named, ...commandStrings(subject.input).flatMap((text) => commandEffects(text, space, subject.cwd))];
}

/** What kind of change a request makes outside the workspace, writes included whatever the switch says; null when none. */
export function approvalCategory(subject: PermissionSubject, workspace?: Workspace): Effect | null {
  return approvalReason(subject, workspace, true);
}

/** Why a request needs the person, or null. Checked before any rule, and before a rule is saved. */
export function irreversibleReason(subject: PermissionSubject, workspace?: Workspace): string | null {
  return approvalReason(subject, workspace)?.reason ?? null;
}

/**
 * Why a saved rule can't cover a request, or null. A rule is the person's own
 * decision about a command, so one the checks only can't read (unclear) may be
 * saved and applied; deletes, releases and credentials always ask.
 */
export function ruleBlockReason(subject: PermissionSubject, workspace?: Workspace): string | null {
  const effect = approvalReason(subject, workspace);
  return effect && effect.kind !== "unclear" ? effect.reason : null;
}

const COMMAND_KEYS = /^(command|commands|cmd|script|shell|args|argv|run)$/i;

function commandStrings(value: unknown, depth = 0, underCommand = false): string[] {
  if (depth > 6) return [];
  if (typeof value === "string") return underCommand ? [value] : [];
  if (Array.isArray(value)) {
    // An argv array is one command.
    if (underCommand && value.every((entry) => typeof entry === "string")) return [value.join(" ")];
    return value.flatMap((entry) => commandStrings(entry, depth + 1, underCommand));
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, entry]) => commandStrings(entry, depth + 1, underCommand || COMMAND_KEYS.test(key)));
  }
  return [];
}

/** Whether `child` is `parent` or inside it (both absolute, already free of "..") . */
export function withinFolder(parent: string, child: string): boolean {
  const base = parent.replace(/[\\/]+$/, "");
  return child === base || child.startsWith(`${base}/`) || child.startsWith(`${base}\\`);
}

/** Special tool-rule name that auto-approves provably read-only Bash commands/pipelines. */
export const READ_ONLY_BASH_TOOL = "ReadOnlyBash";

/**
 * True when a shell command provably only reads (see readsOnly), here or,
 * over ssh, on another machine. Scratch files in the temp folders count as reads.
 */
export function isSafeReadOnlyCommand(command: string, cwd: string | null = null): boolean {
  // Both have to agree: the read-only check doesn't follow links, the effects don't know every read-only form.
  // What the read-only check can't read it has already refused; here only the paths matter.
  return readsOnly(command, 0, null, cwd) && commandEffects(command, { roots: [] }, cwd).every((effect) => effect.kind === "unclear");
}

/** Exact command rules keep their exact folder; prefix and tool rules cover the folder and below. */
export function ruleMatches(rule: PermissionRule, subject: PermissionSubject): boolean {
  if (rule.kind === "command") {
    if (subject.kind !== "command") return false;
    if (rule.match === "exact") return subject.command === rule.command && subject.cwd === rule.cwd;
    if (isCompound(subject.command) || !withinFolder(rule.cwd, subject.cwd)) return false;
    return subject.command === rule.command || subject.command.startsWith(`${rule.command} `);
  }
  if (rule.tool === READ_ONLY_BASH_TOOL && subject.kind === "command") {
    return withinFolder(rule.cwd, subject.cwd) && isSafeReadOnlyCommand(subject.command, subject.cwd);
  }
  return subject.kind === "tool" && subject.tool === rule.tool && withinFolder(rule.cwd, subject.cwd);
}

/** Whether rules approve the request: never for irreversible ones (except verified read-only search commands whose query text happens to mention words like "release"). */
export function approvedByRules(rules: readonly PermissionRule[], subject: PermissionSubject): boolean {
  if (subject.kind === "command" && rules.some((rule) => rule.kind === "tool" && rule.tool === READ_ONLY_BASH_TOOL && withinFolder(rule.cwd, subject.cwd)) && isSafeReadOnlyCommand(subject.command, subject.cwd)) {
    return true;
  }
  if (ruleBlockReason(subject)) return false;
  return rules.some((rule) => ruleMatches(rule, subject));
}

/**
 * The owner's persistent main chat (主对话) only receives direct owner instructions,
 * never external channel or stewardship input. Everything there is approved but
 * what needs the person, judged against the bot's workspace.
 */
export function shouldAutoApproveMainChat(labels: Record<string, string> | undefined, subject: PermissionSubject, workspace?: Workspace): boolean {
  return labels?.[MAIN_CHAT_LABEL] === "true" && !approvalReason(subject, workspace);
}
