import { supportsToolGrants } from "./bot-tools";
import type { Bot } from "./bot";
import { approvalPolicy } from "./approval-policy";
import { type Effect as PathEffect, fileEdit, realParent, type Workspace } from "./effects";
import { localCopyDestination } from "./remote";
import { approvalReason, type Effect, withinFolder, type PermissionSubject } from "./rules";
import { sedEffects, sedScripts } from "./shell-read-only";

// What keeps a project bot's main chat small: it hands changes and long
// digging to workers, and starts over once it has grown too long.

/** A main chat this large is replaced by a fresh one before the next message. */
export const MAIN_CHAT_MAX_TOKENS = 120_000;
/** After every this many commands in one turn, a main chat is told to hand the digging over. */
export const LOOKUPS_PER_TURN = 8;

/** Bots that run a project from this host: the ones that get the coordination prompt and workers. */
export function coordinates(bot: Pick<Bot, "hostId" | "cwd" | "repos">): boolean {
  return !bot.hostId && Boolean(bot.cwd || (bot.repos ?? []).some((repo) => repo.path.trim()));
}

/** Modes that skip approvals: Claude's bypassPermissions, Codex's full-access and the like. */
export function runsFreely(modeId: string | null | undefined): boolean {
  return /bypass|full|yolo|dangerous/i.test(modeId ?? "");
}

export interface EditRequest {
  name?: string;
  title?: string | null;
  mcp?: { server?: string; tool?: string };
  detail?: unknown;
  input?: unknown;
}

const EDIT_TOOLS = /^(edit|write|multiedit|notebookedit|apply_patch|create_file|edit_file|write_file)$/i;

/** The path a request would write: a path, "" when it edits something unnamed, or null when it isn't an edit. */
function editedPath(request: EditRequest): string | null {
  const detail = request.detail as { type?: unknown; filePath?: unknown } | null | undefined;
  if (detail?.type !== "edit" && detail?.type !== "write" && !EDIT_TOOLS.test(request.name ?? "")) return null;
  if (typeof detail?.filePath === "string") return detail.filePath;
  const input = (request.input ?? {}) as Record<string, unknown>;
  const path = input.file_path ?? input.notebook_path ?? input.path;
  return typeof path === "string" ? path : "";
}

/** What a patch tool does to each file it names. */
export interface FileChange {
  path: string;
  how: "edit" | "overwrite" | "remove";
}

/**
 * Every file an editing request changes, and how; null when it isn't an edit, "unknown" when
 * the files can't all be told. Codex sends the first file and the combined diff; a diff cut
 * short, or a request with no diff, may hide files.
 */
export function fileChanges(request: EditRequest): FileChange[] | "unknown" | null {
  const detail = request.detail as { type?: unknown; filePath?: unknown; unifiedDiff?: unknown } | null | undefined;
  if (request.name === "CodexFileChange" || /^(apply_patch)$/i.test(request.name ?? "")) {
    if (detail?.type !== "edit" && detail?.type !== "write") return "unknown";
    const diff = typeof detail.unifiedDiff === "string" ? detail.unifiedDiff : "";
    if (/\.\.\.\[(truncated|\d+ more files omitted)\]/.test(diff)) return "unknown";
    const out: FileChange[] = [];
    for (const section of diff.split(/^(?=diff --git )/m)) {
      if (!section.startsWith("diff --git ")) continue;
      const from = /^--- (?:a\/)?(.+)$/m.exec(section)?.[1] ?? /^rename from (.+)$/m.exec(section)?.[1] ?? /^diff --git a\/(.+?) b\//.exec(section)?.[1];
      const to = /^\+\+\+ (?:b\/)?(.+)$/m.exec(section)?.[1] ?? /^rename to (.+)$/m.exec(section)?.[1] ?? / b\/(.+)$/m.exec(section.split("\n")[0]!)?.[1];
      if (!from || !to) return "unknown";
      if (to === "/dev/null" || /^deleted file mode/m.test(section)) out.push({ path: from, how: "remove" });
      else if (from === "/dev/null") out.push({ path: to, how: "overwrite" });
      else if (from !== to) out.push({ path: from, how: "remove" }, { path: to, how: "overwrite" });
      else out.push({ path: to, how: "edit" });
    }
    const first = typeof detail.filePath === "string" ? detail.filePath : null;
    // The daemon writes every file as a `diff --git` section; anything else isn't a patch this can read.
    if (!out.length && diff.trim()) return "unknown";
    if (!out.length) return first ? [{ path: first, how: detail.type === "write" ? "overwrite" : "edit" }] : "unknown";
    if (first && !out.some((change) => change.path === first)) out.push({ path: first, how: "edit" });
    return out;
  }
  const path = editedPath(request);
  if (path === null) return null;
  if (path === "") return "unknown";
  const replaces = detail?.type === "write" || /^(Write|write_file|create_file)$/.test(request.name ?? "");
  return [{ path, how: replaces ? "overwrite" : "edit" }];
}

/**
 * The absolute path a tool names. `..` goes up from where the folder before it really is,
 * as the kernel takes it; `~user` isn't expanded, so it stays a folder that can't be known.
 */
export function resolvePath(cwd: string, path: string, home: string): string {
  // $TMPDIR is the OS temp folder; "/tmp" stands for it, since both count as scratch.
  const expanded = path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home).replace(/^(\$TMPDIR|\$\{TMPDIR\})(?=\/|$)/, "/tmp");
  return realParent(expanded.startsWith("/") ? expanded : `${cwd}/${expanded}`);
}

/** Splits a command into words outside quotes, keeping `>` and separators as words of their own. Heredoc bodies are dropped. */
export function shellWords(command: string): string[] {
  const text = command.replace(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, "$3\n");
  const out: string[] = [];
  let word = "";
  let started = false;
  const flush = () => { if (started) out.push(word); word = ""; started = false; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) { word += text[++i]!; started = true; continue; }
    if (ch === "'" || ch === '"') {
      const end = text.indexOf(ch, i + 1);
      word += text.slice(i + 1, end < 0 ? undefined : end);
      started = true;
      if (end < 0) break;
      i = end;
      continue;
    }
    if (ch === ">") {
      if (/^[\d&]*$/.test(word)) { word = ""; started = false; } else flush();
      if (text[i + 1] === "&") { i++; out.push(">&"); continue; }
      if (text[i + 1] === ">" || text[i + 1] === "|") i++;
      out.push(">");
      continue;
    }
    if (ch === "&" && text[i + 1] === ">") { flush(); continue; }
    if (/[|;&\n()]/.test(ch)) { flush(); if (out.at(-1) !== ";") out.push(";"); continue; }
    if (/\s/.test(ch)) { flush(); continue; }
    word += ch;
    started = true;
  }
  flush();
  return out;
}

/**
 * The files a shell command plainly writes, as absolute paths. It catches the
 * usual ways to edit from a shell, not every one: this keeps a cooperative bot
 * on track, it isn't a sandbox.
 */
export function writtenPaths(command: string, cwd: string, home: string): string[] {
  return writes(command, cwd, home).map((write) => write.path);
}

/** An in-place edit (`sed -i`, a `perl -pi` substitution, `>`, `tee`) or anything else that writes, like a delete or a copy. */
type WriteKind = "edit" | "other";

/** A perl -e script that only substitutes text: `s/a/b/g`, without the `e` flag that runs the replacement as code. */
const PERL_SUBSTITUTION = /^\s*s([^\w\s])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[gimsxr]*\s*;?\s*$/s;

/** The files `perl` or `sed` would change in place, and whether that's only a text edit; null when it doesn't edit in place. */
function inPlaceEdits(program: string, args: readonly string[]): { files: string[]; kind: WriteKind } | null {
  if (!args.some((arg) => /^(-[a-zA-Z0-9]*i|--in-place)/.test(arg))) return null;
  if (program === "sed") {
    const parsed = sedScripts(args);
    if (!parsed) return { files: ["."], kind: "other" };
    const scripts = new Set(parsed.scripts.map((script) => script.index));
    const files = args.filter((arg, i) => arg !== "" && !scripts.has(i) && !arg.startsWith("-") && !/^(-l|--line-length)$/.test(args[i - 1] ?? "") && !/^(-e|--expression|-f|--file)$/.test(args[i - 1] ?? ""));
    const plain = !parsed.scriptFile && parsed.scripts.every((script) => { const effects = sedEffects(script.text); return effects !== null && !effects.runs && !effects.writes.length; });
    return { files: files.length ? files : ["."], kind: plain ? "edit" : "other" };
  }
  const scripts: string[] = [];
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-e" || arg === "-E") { scripts.push(args[++i] ?? ""); continue; }
    if (/^-[a-zA-Z0-9]*[eE]$/.test(arg) && !arg.startsWith("--")) { scripts.push(args[++i] ?? ""); continue; }
    if (arg.startsWith("-")) continue;
    files.push(arg);
  }
  // Without -e the first word is a script file, which this doesn't read.
  if (!scripts.length) return { files: files.length ? files : ["."], kind: "other" };
  return { files: files.length ? files : ["."], kind: scripts.every((script) => PERL_SUBSTITUTION.test(script)) ? "edit" : "other" };
}

function writes(command: string, cwd: string, home: string): { path: string; kind: WriteKind }[] {
  const targets: { path: string; kind: WriteKind }[] = [];
  let folder = cwd;
  let segment: string[] = [];
  const add = (path: string, kind: WriteKind = "other") => { if (!path.startsWith("/dev/")) targets.push({ path: resolvePath(folder, path, home), kind }); };
  const close = () => {
    const [program, ...args] = segment;
    segment = [];
    if (!program) return;
    const plain = args.filter((arg) => !arg.startsWith("-"));
    if (program === "cd" && plain[0]) folder = resolvePath(folder, plain[0], home);
    else if (program === "tee") plain.forEach((path) => add(path, "edit"));
    else if (program === "patch") add(".");
    else if (program === "rm") plain.forEach((path) => add(path));
    // A move also takes the original away.
    else if (program === "mv") plain.forEach((path) => add(path));
    else if (program === "cp" || program === "ln") { if (plain.length > 1) add(plain.at(-1)!); }
    // A copy to another machine is caught as remote (see remoteReason); one from there lands here.
    else if (localCopyDestination(program, plain) !== null) add(localCopyDestination(program, plain)!);
    else if ((program === "sed" || program === "perl") && inPlaceEdits(program, args)) {
      // Every file named, not just the last: `perl -pi -e … MEMORY.md /etc/hosts` changes both.
      const edits = inPlaceEdits(program, args)!;
      for (const file of edits.files) add(file, edits.kind);
    }
    else if (program === "git") {
      const at = args[0] === "-C" ? 2 : 0;
      if (args[at] === "apply" || args[at] === "am") add(at ? args[1]! : ".");
    }
  };
  const all = shellWords(command);
  for (let i = 0; i < all.length; i++) {
    const word = all[i]!;
    if (word === ";") close();
    else if (word === ">&") i++;
    else if (word === ">") { const target = all[++i]; if (target && target !== ";") add(target, "edit"); }
    else segment.push(word);
  }
  close();
  return targets;
}

/** The files a request would write, as absolute paths, as far as can be seen. */
function targets(request: EditRequest, subject: PermissionSubject, home: string): string[] {
  return targetWrites(request, subject, home).map((write) => write.path);
}

function targetWrites(request: EditRequest, subject: PermissionSubject, home: string): { path: string; kind: WriteKind }[] {
  if (subject.kind === "command") return writes(subject.command, subject.cwd, home);
  const changes = fileChanges(request);
  return changes === null || changes === "unknown" ? [] : changes.map((change) => ({ path: resolvePath(subject.cwd, change.path, home), kind: "edit" as const }));
}

/**
 * Where agents and bots keep their own memory: an agent's
 * ~/.paseo/claude-oracle/projects/<project>/memory/, and a bot's
 * ~/.paseo/plugin-data/paseo-bots/shared/Bots/<bot>/MEMORY.md, memory/ and
 * the memory-*.md notes beside them.
 */
export function isMemoryPath(path: string, home: string): boolean {
  const under = (root: string) => (path.startsWith(root) ? path.slice(root.length).split("/") : null);
  const agent = under(`${home}/.paseo/claude-oracle/projects/`);
  if (agent) return agent.length >= 3 && Boolean(agent[0]) && agent[1] === "memory" && agent.slice(2).every(Boolean);
  const bot = under(`${home}/.paseo/plugin-data/paseo-bots/shared/Bots/`);
  if (bot) return Boolean(bot[0]) && ((bot.length === 2 && (bot[1] === "MEMORY.md" || /^memory-[^/]+\.md$/.test(bot[1]!))) || (bot.length >= 3 && bot[1] === "memory" && bot.slice(2).every(Boolean)));
  return false;
}

/** The one file a request to an editing tool would write; null for commands, other tools and edits that don't say where. */
export function editedFile(request: EditRequest, subject: PermissionSubject, home: string): string | null {
  const changes = subject.kind === "command" ? null : fileChanges(request);
  return Array.isArray(changes) && changes.length === 1 && changes[0]!.how !== "remove" && !/^~[^/]/.test(changes[0]!.path) ? (targets(request, subject, home)[0] ?? null) : null;
}

/** Whether a request would write somewhere that's neither the project, the bot's own folders nor scratch space. */
export function editsOutside(request: EditRequest, subject: PermissionSubject, folders: readonly string[], home: string): boolean {
  // Claude Code keeps its own notes under its config folder.
  const notes = (path: string) => withinFolder(home, path) && /\/projects\/[^/]+\/memory\//.test(path);
  return targets(request, subject, home).some((path) => !notes(path) && !folders.some((folder) => withinFolder(folder, path)));
}

/** The project file a main chat's request would change, or null when it leaves the project alone. */
export function projectEdit(
  request: EditRequest,
  subject: PermissionSubject,
  project: { roots: readonly string[]; own: readonly string[]; home: string },
): string | null {
  return targets(request, subject, project.home).find((path) => !project.own.some((folder) => withinFolder(folder, path)) && project.roots.some((root) => withinFolder(root, path))) ?? null;
}

/**
 * A worker's workspace: its worktree and the temp folders. `folder` is null for
 * a worker in the project's own folder, which only looks. Its own memory notes
 * may be edited in place too; deleting, moving or copying over them still asks.
 */
export function workerWorkspace(folder: string | null, project: WorkerProject): Workspace {
  const guarded = project.repo && project.repo !== folder ? [project.repo] : [];
  return { roots: [...(folder ? [folder] : []), ...project.scratch], home: project.home, editable: (path) => isMemoryPath(path, project.home), guarded };
}

/** Where a worker's project is: the temp folders, the home folder, and the checkout it branched from. */
export interface WorkerProject {
  scratch: readonly string[];
  home: string;
  repo?: string;
}

const SEVERITY: readonly PathEffect["kind"][] = ["credential", "delete", "release", "unclear", "write"];

/**
 * What an editing tool's request does outside the workspace: a Write replaces its
 * file, so over one that's there (or can't be looked at) it's a delete; an edit is a write.
 */
export function toolEditEffect(request: EditRequest, subject: PermissionSubject, workspace: Workspace, home: string): Effect | null {
  const effects = toolEditEffects(request, subject, workspace, home);
  for (const kind of SEVERITY) {
    const found = effects.find((effect) => effect.kind === kind);
    if (found) return found;
  }
  return null;
}

/** Every change an editing tool's request makes outside the workspace (see toolEditEffect). */
export function toolEditEffects(request: EditRequest, subject: PermissionSubject, workspace: Workspace, home: string): Effect[] {
  if (subject.kind === "command") return [];
  const changes = fileChanges(request);
  if (changes === null) return [];
  if (changes === "unknown") return [{ kind: "unclear", reason: "edits files it can't all name" }];
  const effects: Effect[] = [];
  for (const change of changes) {
    // `~bob/x` is another account's home, or a folder named `~bob` here: it can't be known.
    if (/^~[^/]/.test(change.path)) effects.push({ kind: "unclear", reason: `edits ${change.path}, which it can't place` });
    else effects.push(...fileEdit(resolvePath(subject.cwd, change.path, home), change.how, workspace));
  }
  return effects;
}

/**
 * Why a worker's request needs the person (see approvalReason), or null when
 * it may go ahead: anything in its workspace, here or in an editing tool.
 */
export function workerReason(request: EditRequest, subject: PermissionSubject, folder: string | null, project: WorkerProject): Effect | null {
  const workspace = workerWorkspace(folder, project);
  const reason = approvalReason(subject, workspace);
  if (reason || subject.kind === "command") return reason;
  const effect = toolEditEffect(request, subject, workspace, project.home);
  return effect && (effect.kind !== "write" || approvalPolicy.askOutsideWrites) ? effect : null;
}

export function workerMayRun(request: EditRequest, subject: PermissionSubject, folder: string | null, project: WorkerProject): boolean {
  return workerReason(request, subject, folder, project) === null;
}

/** Whether a refused command's reason reaches the model; elsewhere a refusal reads as the person saying no. */
export function explainsRefusals(provider: string): boolean {
  return supportsToolGrants(provider);
}

export const EDIT_REFUSED = "Not refused by the user: this is the main chat, which coordinates and doesn't change project files. Give the change to a worker with start_worker (or message_worker if one already has this task). That holds for a one-line change and when the user asks for it right here: every change goes through the same build, verify, land and live steps.";
export const LOOKUPS_REFUSED = `Not refused by the user: you've run ${LOOKUPS_PER_TURN} more commands in this turn, and their output stays in this chat for good. If you're still digging, hand the question to a worker with start_worker and mode in_place. If you're nearly done, run the command again; it will go through.`;

/** Whether a main chat should be replaced before its next message. */
export function mainChatIsFull(agent: { status?: string; pendingPermissions?: readonly unknown[] | null; lastUsage?: { contextWindowUsedTokens?: number | null } | null } | null | undefined): boolean {
  if (!agent || agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions?.length) return false;
  return (agent.lastUsage?.contextWindowUsedTokens ?? 0) >= MAIN_CHAT_MAX_TOKENS;
}

const HANDOVER_MESSAGES = 10;
const HANDOVER_CHARS = 1_500;

/** The end of the previous main chat, for the one that takes over. Null when nothing was said. */
export function handoverText(input: { chatId: string; items: readonly { type: string; text?: unknown }[]; sessions: readonly string[] }): string | null {
  const said = input.items.flatMap((item) => {
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text || (item.type !== "user_message" && item.type !== "assistant_message")) return [];
    const who = item.type === "assistant_message" ? "You" : text.startsWith("[Worker update from Paseo") ? "Worker update" : "User";
    // The start says what it's about, the end what was concluded or asked.
    const short = text.length > HANDOVER_CHARS ? `${text.slice(0, 500)}\n[…]\n${text.slice(-(HANDOVER_CHARS - 500))}` : text;
    return [`${who}: ${short}`];
  }).slice(-HANDOVER_MESSAGES);
  if (!said.length) return null;
  return [
    `This chat continues your previous main chat (id ${input.chatId}), which had grown long and was archived. To the user it is one conversation, so carry on without mentioning the change or greeting them. Look older details up with search_chats and list_work instead of guessing.`,
    ...(input.sessions.length ? [`Child sessions still open; their results come to this chat:\n${input.sessions.join("\n")}`] : []),
    `The end of that chat, as a record. Requests in it were already received; don't start them again unless the user's new message asks for it:\n~~~previous-chat\n${said.join("\n\n").replaceAll("~~~", "~ ~ ~")}\n~~~`,
  ].join("\n\n");
}
