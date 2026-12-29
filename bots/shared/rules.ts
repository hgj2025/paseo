import { MAIN_CHAT_LABEL } from "./chat";
import { shellCommand } from "./commands";
import { deletesOnlyTemp, sudoOnlyReads } from "./command-safety";
import { remoteReason, sshRemoteCommand } from "./remote";
import { commandHandsOverSecret } from "./secret-commands";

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
  [/\b(kubectl|helm)\s+(delete|apply|rollout|scale|uninstall|upgrade|install)\b/, "changes a cluster"],
  [/\bterraform\s+(apply|destroy)\b/, "changes infrastructure"],
  [/\b(drop|truncate)\s+(table|database|schema)\b/i, "drops data"],
  [/\bdelete\s+from\b/i, "deletes data"],
  [/(?<!['"])\b(deploy|rollback|roll-back|release|publish|promote)\b(?![/'"])/i, "deploys or releases"],
  [/\bsudo\b/, "system change", sudoOnlyReads],
  [/\b(shutdown|reboot|mkfs|dd\s+if=)\b/, "system change"],
  [/\bcurl\b[^\n]*\s-X\s*(POST|PUT|PATCH|DELETE)\b/i, "writes to a remote service"],
  [/\bpaseo\s+(permit\s+allow|agent\s+mode|terminal\s+send\S*)\b|\bpaseo\s[^\n]*--mode[\s=]+\S*(bypass|full|yolo|dangerous)/i, "lifts another session's approvals"],
];

/** Files and commands that hand over a secret. Reading one can't be taken back once it has reached a model. */
const SECRETS: readonly RegExp[] = [
  /\.ssh\/(?!config\b|known_hosts\b|[\w.-]*\.pub\b)[\w*]/,
  /\/etc\/(g?shadow\b|sudoers|wireguard\/|ssl\/private\/|letsencrypt\/(live|archive)\/)|\/proc\/[^/\s]+\/environ\b/,
  /\bid_(rsa|dsa|ecdsa|ed25519)\b(?!\.pub)/,
  /\.(aws\/credentials|kube\/config|docker\/config\.json|gnupg\/|netrc\b|pypirc\b|npmrc\b|git-credentials\b|credentials\.json|codex\/auth\.json|paseo\/config\.json)/,
  /(~|\$HOME|\/(Users|home)\/[^/\s]+)\/\.claude\/settings[\w.]*\.json/,
  /\bgh\/hosts\.yml\b/,
  /(^|[\s/'"=<@])\.env(\.(?!example\b|sample\b|template\b)[\w-]+)?(?=$|[\s'"|;&<>)])/,
  /[\w*-]\.(pem|p12|pfx)\b/,
  /(^|[\s/'"])(keys|credentials|secrets?)\.(json|ya?ml|toml)\b/i,
  /\bLibrary\/Keychains\b|\bsecurity\s+(find-(generic|internet)-password|dump-keychain)\b|\bgh\s+auth\s+token\b/,
];
const PATH_KEYS = /(path|file|pattern|glob|uri)s?$/i;

function touchesSecret(subject: PermissionSubject): boolean {
  const texts = subject.kind === "command" ? [subject.command]
    : subject.input && typeof subject.input === "object" ? Object.entries(subject.input).flatMap(([key, value]) => (typeof value === "string" && PATH_KEYS.test(key) ? [value] : [])) : [];
  const commands = subject.kind === "command" ? [subject.command] : commandStrings(subject.input);
  return texts.some((text) => SECRETS.some((pattern) => pattern.test(text))) || commands.some((text) => commandHandsOverSecret(text));
}

const IRREVERSIBLE_TOOL_NAMES = /(kill|delete|remove|destroy|drop|deploy|rollback|release|publish|merge|send_?message|send_?mail|post|transfer|pay|archive)/i;

/** Why a request looks irreversible (or would reveal a secret), or null. Checked before any rule, and before a rule is saved. */
export function irreversibleReason(subject: PermissionSubject): string | null {
  if (touchesSecret(subject)) return "may reveal a key or password";
  if (subject.kind === "command") return isSafeReadOnlyCommand(subject.command) ? null : commandReason(subject.command);
  const name = subject.tool.split(/__|\./).at(-1) ?? subject.tool;
  if (IRREVERSIBLE_TOOL_NAMES.test(name)) return `${name} changes something that can't be taken back`;
  // Tools that run commands carry them in their input. Only command-like fields
  // are checked, so editing a file that mentions "deploy" isn't flagged.
  for (const text of commandStrings(subject.input)) {
    const reason = commandReason(text);
    if (reason) return reason;
  }
  return null;
}

function patternReason(command: string): string | null {
  for (const [pattern, reason, harmless] of IRREVERSIBLE_COMMANDS) if (pattern.test(command) && !harmless?.(command)) return reason;
  return null;
}

function commandReason(command: string): string | null {
  // What runs on another machine is out of sight of the local checks; only a read-only remote command (see isSafeTokens) gets past.
  return patternReason(command) ?? remoteReason(command);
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

const PURE_READ_ONLY_CMDS = new Set([
  "ls", "cat", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "pwd",
  "basename", "dirname", "realpath", "stat", "file", "du", "df", "date",
  "uname", "which", "echo", "printf", "rg", "grep", "egrep", "fgrep",
  "jq", "nl", "rev", "paste", "comm", "diff", "tree", "ps",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "ls-remote",
  "describe", "shortlog", "blame", "branch", "tag", "remote", "fetch",
  "for-each-ref", "show-ref", "rev-list", "merge-base", "cat-file", "name-rev",
  "diff-tree", "symbolic-ref", "check-ignore", "count-objects", "grep", "reflog",
]);

const GIT_MUTATING_FETCH_FLAGS = new Set([
  "-f", "--force", "-p", "--prune", "--prune-tags", "--update-head-ok", "--write-fetch-head",
]);

const GIT_MUTATING_REFLOG_SUBCOMMANDS = new Set(["expire", "delete", "drop"]);

const GIT_MUTATING_BRANCH_FLAGS = new Set([
  "-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy",
  "--force", "--set-upstream-to", "--unset-upstream", "--edit-description",
]);

const FIND_DANGEROUS_FLAGS = /^-(delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)$/;

/** Splits a shell command into pipeline/sequence segments outside quotes; returns null on unsafe syntax. */
function splitSafeSegments(command: string): string[] | null {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 8_192) return null;
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1] ?? "";
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < trimmed.length) {
      current += ch + next;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === "`" || (ch === "$" && next === "(")) return null;
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "`" || ch === "\n" || ch === "\r" || (ch === "$" && next === "(") || (ch === "<" && next === "(") || (ch === ">" && next === "(")) {
      return null;
    }
    // Strip benign stderr-only redirects: 2>/dev/null or 2>&1.
    if (ch === "2" && next === ">") {
      const rest = trimmed.slice(i);
      if (rest.startsWith("2>/dev/null")) { i += "2>/dev/null".length - 1; continue; }
      if (rest.startsWith("2>&1")) { i += "2>&1".length - 1; continue; }
      return null;
    }
    if (ch === ">" || ch === "<") return null;
    if (ch === "|" || ch === ";") {
      const seg = current.trim();
      if (!seg) return null;
      segments.push(seg);
      current = "";
      if (ch === "|" && next === "|") i++;
      continue;
    }
    if (ch === "&") {
      if (next !== "&") return null;
      const seg = current.trim();
      if (!seg) return null;
      segments.push(seg);
      current = "";
      i++;
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  const tail = current.trim();
  if (!tail) return null;
  segments.push(tail);
  return segments;
}

/** Tokenizes a single simple shell command respecting single/double quotes and backslash escapes. */
function tokenizeSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      inToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < segment.length) { current += segment[++i]!; }
      else if (ch === '"') quote = null;
      else current += ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[++i]!;
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(current); current = ""; inToken = false; }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens.length ? tokens : null;
}

/**
 * Whether a command run over ssh only reads. Besides what reads here, reading as
 * root counts: sudo parts sudoOnlyReads clears, next to parts that read on their
 * own, or one read-only SQLite script. A script fed on stdin isn't in the command, so it doesn't.
 */
function remoteOnlyReads(remote: string, depth: number): boolean {
  if (patternReason(remote)) return false;
  if (isSafeReadOnlyCommand(remote, depth + 1)) return true;
  if (!/(^|[|;&])\s*sudo\s/.test(remote)) return false;
  // sudoOnlyReads (through patternReason) vetted the whole script after `python3 -c`.
  if (/^\s*sudo\s+((-[nEH]+|-u\s+[\w-]+|--)\s+)*python3(\.\d+)?\s+(-[IBEsSu]+\s+)*-c\s/.test(remote)) return true;
  const segments = splitSafeSegments(remote);
  return segments !== null && segments.every((segment) => /^sudo\s/.test(segment) || isSafeReadOnlyCommand(segment, depth + 1));
}

/** How many ssh hops deep a read-only check follows (`ssh a 'ssh b ls'`). */
const MAX_REMOTE_DEPTH = 2;

function isSafeTokens(tokens: string[], allowXargs: boolean, depth: number): boolean {
  const program = tokens[0];
  if (!program || /^[A-Za-z_][A-Za-z0-9_]*=/.test(program)) return false;
  const args = tokens.slice(1);
  if (program === "ssh") {
    // Read-only only when the command it runs over there is, by the same rules.
    const remote = depth < MAX_REMOTE_DEPTH ? sshRemoteCommand(args) : null;
    return remote !== null && remoteOnlyReads(remote, depth);
  }
  if (PURE_READ_ONLY_CMDS.has(program)) {
    if (program === "sort" && args.some((a) => a === "-o" || a.startsWith("-o") || a === "--output" || a.startsWith("--output="))) return false;
    return true;
  }
  if (program === "find") {
    return !args.some((a) => FIND_DANGEROUS_FLAGS.test(a));
  }
  if (program === "sed") {
    // Allow read-only sed (no in-place edits and no file-writing scripts).
    if (args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place"))) return false;
    if (args.some((a) => /(^|[;\s])w\s+\S/.test(a))) return false;
    return true;
  }
  if (program === "git") {
    let i = 0;
    while (i < args.length) {
      const a = args[i]!;
      if (a === "-C" || a === "--git-dir" || a === "--work-tree") { i += 2; continue; }
      if (a === "--no-pager" || a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) { i++; continue; }
      break;
    }
    const sub = args[i];
    const rest = args.slice(i + 1);
    if (sub === "worktree" || sub === "stash") return rest[0] === "list";
    if (sub === "config") return rest.some((a) => a === "--get" || a === "--get-all" || a === "--list" || a === "-l") && !rest.some((a) => a === "--unset" || a === "--unset-all" || a === "--add" || a === "--replace-all");
    if (!sub || !GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return false;
    if (sub === "branch" || sub === "tag") {
      if (rest.some((a) => GIT_MUTATING_BRANCH_FLAGS.has(a))) return false;
      // Only allow listing/inspecting flags, not creating a new branch/tag by positional name.
      if (rest.some((a) => !a.startsWith("-"))) return false;
    }
    if (sub === "remote") {
      if (rest.length > 0 && rest[0] !== "-v" && rest[0] !== "--verbose" && rest[0] !== "show" && rest[0] !== "get-url") return false;
    }
    if (sub === "fetch") {
      if (rest.some((a) => GIT_MUTATING_FETCH_FLAGS.has(a) || a.includes(":") || a.startsWith("+"))) return false;
    }
    if (sub === "reflog") {
      if (rest.some((a) => GIT_MUTATING_REFLOG_SUBCOMMANDS.has(a))) return false;
    }
    return true;
  }
  if (/^[A-Za-z0-9._-]+$/.test(program) && args.length > 0 && args.length <= 4 && args.some((a) => a === "--help" || a === "--version") && args.every((a) => /^[A-Za-z0-9._-]+$/.test(a) || a === "--help" || a === "-h" || a === "--version")) {
    return true;
  }
  if (program === "paseo") {
    const sub = args[0];
    if (sub === "ls" || sub === "logs" || sub === "status") return true;
    const sub2 = args[1];
    if (sub === "daemon" && sub2 === "status") return true;
    if ((sub === "plugin" || sub === "project" || sub === "script" || sub === "host") && (sub2 === "ls" || sub2 === "logs")) return true;
    return false;
  }
  if (program === "xargs" && allowXargs) {
    let i = 0;
    while (i < args.length) {
      const a = args[i]!;
      if (a === "--") { i++; break; }
      if (a === "-n" || a === "-P" || a === "-L" || a === "-I" || a === "-J" || a === "-d" || a === "-s") { i += 2; continue; }
      if (a.startsWith("-")) { i++; continue; }
      break;
    }
    const target = args.slice(i);
    return target.length > 0 && target[0] !== "ssh" && isSafeTokens(target, false, depth);
  }
  return false;
}

/** True when a shell command consists strictly of verified read-only utilities/pipelines with no file writes or subshells. */
export function isSafeReadOnlyCommand(command: string, depth = 0): boolean {
  const segments = splitSafeSegments(command);
  if (!segments) return false;
  for (const segment of segments) {
    const tokens = tokenizeSegment(segment);
    if (!tokens || !isSafeTokens(tokens, true, depth)) return false;
  }
  return true;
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
  if (subject.kind === "command" && rules.some((rule) => rule.kind === "tool" && rule.tool === READ_ONLY_BASH_TOOL && withinFolder(rule.cwd, subject.cwd)) && !touchesSecret(subject) && isSafeReadOnlyCommand(subject.command)) {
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
