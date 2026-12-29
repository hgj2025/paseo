import { MAIN_CHAT_LABEL } from "./chat";
import { shellCommand } from "./commands";
import { deletesOnlyTemp, sudoOnlyReads } from "./command-safety";
import { remoteReason, writtenScriptsLeftOut } from "./remote";
import { readsOnly } from "./shell-read-only";
import { hiddenRunReason } from "./shell-runs";

// Permission rules: what a bot may do without asking. Every permission request
// is reduced to a subject (a shell command, or a named tool with its input) in a
// folder, whatever provider or tool produced it. Rules are the person's own
// "always allow" choices; nothing here knows about particular CLIs or services.
// Operations that look irreversible are never approved by a rule and can't be
// saved as one, so they always reach the person.

export type PermissionSubject =
  | { kind: "command"; command: string; cwd: string }
  | { kind: "tool"; tool: string; input: unknown; cwd: string };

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

// Generic signs of an operation that can't be taken back or reaches other
// people. They're deliberately broad: a false alarm costs one confirmation.
/** Pattern, reason, and optionally a closer look that clears a command the pattern caught. */
const IRREVERSIBLE_COMMANDS: readonly [RegExp, string, ((command: string) => boolean)?][] = [
  [/\bgit\s+push\b[^\n]*(\s--force\b|\s--force-with-lease\b|\s-f\b|\s--mirror\b|\s--delete\b|\s-d\b|\s\+\S)/, "force or deleting push"],
  [/\bgit\s+push\b[^\n]*(\s|:|\/)(main|master|release[^\s]*|prod[^\s]*)(\s|$)/, "push to a main or release branch"],
  [/\bgit\s+(reset\s+--hard|clean\s+-\S*f|branch\s+-D|tag\s+-d|filter-branch|filter-repo)\b/, "discards git history or files"],
  [/\brm\s+(-\S*r\S*f|-\S*f\S*r|--recursive\s+--force|--force\s+--recursive)\b/, "recursive delete", deletesOnlyTemp],
  [/\b(gh|glab)\s+(pr|mr)\s+merge\b/, "merges a pull request"],
  [/\b(gh|glab)\s+(release|repo)\s+(create|delete|edit)\b/, "changes a release or repository"],
  [/\b(npm|pnpm|yarn|cargo|twine|gem)\s+publish\b/, "publishes a package"],
  [/\b(kubectl|helm|oc)\s+(delete|apply|rollout|scale|uninstall|upgrade|install|create|patch|edit|replace|set|label|annotate|cordon|uncordon|drain|taint|run|expose|autoscale|cp|debug|rollback)\b/, "changes a cluster"],
  [/\bterraform\s+(apply|destroy)\b/, "changes infrastructure"],
  [/\b(drop|truncate)\s+(table|database|schema)\b/i, "drops data"],
  [/\bdelete\s+from\b/i, "deletes data"],
  [/(?<!['"])\b(deploy|rollback|roll-back|release|publish|promote)\b(?![/'"])/i, "deploys or releases"],
  [/\bsudo\b/, "system change", sudoOnlyReads],
  [/\b(shutdown|reboot|mkfs|dd\s+if=)\b/, "system change"],
  [/\bcurl\b[^\n]*\s-X\s*(POST|PUT|PATCH|DELETE)\b/i, "writes to a remote service"],
  [/\bpaseo\s+(permit\s+allow|agent\s+mode|terminal\s+send\S*)\b|\bpaseo\s[^\n]*--mode[\s=]+\S*(bypass|full|yolo|dangerous)/i, "lifts another session's approvals"],
];

const IRREVERSIBLE_TOOL_NAMES = /(kill|delete|remove|destroy|drop|deploy|rollback|release|publish|merge|send_?message|send_?mail|post|transfer|pay|archive)/i;

/** Why a request looks irreversible, or null. Checked before any rule, and before a rule is saved. Reading, secrets included, is never irreversible. */
export function irreversibleReason(subject: PermissionSubject): string | null {
  if (subject.kind === "command") return isSafeReadOnlyCommand(subject.command) ? null : commandReason(subject.command);
  const name = subject.tool.split(/__|\./).at(-1) ?? subject.tool;
  if (IRREVERSIBLE_TOOL_NAMES.test(name)) return `${name} changes something that can't be taken back`;
  // Tools that run commands carry them in their input. Only command-like fields
  // are checked, so editing a file that mentions "deploy" isn't flagged.
  for (const text of commandStrings(subject.input)) {
    const reason = readsOnly(text) ? null : commandReason(text);
    if (reason) return reason;
  }
  return null;
}

function patternReason(command: string): string | null {
  for (const [pattern, reason, harmless] of IRREVERSIBLE_COMMANDS) if (pattern.test(command) && !harmless?.(command)) return reason;
  return null;
}

function commandReason(command: string, depth = 0): string | null {
  if (depth > 4) return "runs a command nested too deep to read";
  const written = writtenScriptsLeftOut(command);
  // What runs on another machine is out of sight of the local checks; only a read-only remote command (see readsOnly) gets past.
  // So is what a harmless-looking program runs for the bot (`git --upload-pack`, `find -exec`, `eval`); see shell-runs.ts.
  return patternReason(written) ?? remoteReason(command) ?? hiddenRunReason(written, (inner) => (readsOnly(inner) ? null : commandReason(inner, depth + 1)), depth);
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
export function isSafeReadOnlyCommand(command: string): boolean {
  return readsOnly(command);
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
    return withinFolder(rule.cwd, subject.cwd) && isSafeReadOnlyCommand(subject.command);
  }
  return subject.kind === "tool" && subject.tool === rule.tool && withinFolder(rule.cwd, subject.cwd);
}

/** Whether rules approve the request: never for irreversible ones (except verified read-only search commands whose query text happens to mention words like "release"). */
export function approvedByRules(rules: readonly PermissionRule[], subject: PermissionSubject): boolean {
  if (subject.kind === "command" && rules.some((rule) => rule.kind === "tool" && rule.tool === READ_ONLY_BASH_TOOL && withinFolder(rule.cwd, subject.cwd)) && isSafeReadOnlyCommand(subject.command)) {
    return true;
  }
  if (irreversibleReason(subject)) return false;
  return rules.some((rule) => ruleMatches(rule, subject));
}

/**
 * The owner's persistent main chat (主对话) only receives direct owner instructions,
 * never external channel or stewardship input. Auto-approve non-irreversible actions
 * there so routine work doesn't prompt on every step, while still asking before
 * irreversible operations.
 */
export function shouldAutoApproveMainChat(labels: Record<string, string> | undefined, subject: PermissionSubject): boolean {
  return labels?.[MAIN_CHAT_LABEL] === "true" && !irreversibleReason(subject);
}
