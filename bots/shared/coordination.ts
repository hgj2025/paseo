import { botToolName, supportsToolGrants } from "./bot-tools";
import type { Bot } from "./bot";
import { localCopyDestination } from "./remote";
import { irreversibleReason, withinFolder, type PermissionSubject } from "./rules";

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

interface EditRequest {
  name?: string;
  title?: string | null;
  mcp?: { server?: string; tool?: string };
  detail?: unknown;
  input?: unknown;
}

/** Whether a request is the bot asking to change files itself; only the person answers that. */
export function isDirectEditRequest(request: EditRequest): boolean {
  return request.mcp?.tool === "edit_here" || botToolName(request.name ?? "") === "edit_here" || /\bedit_here\b/.test(`${request.name ?? ""} ${request.title ?? ""}`);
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

export function resolvePath(cwd: string, path: string, home: string): string {
  // $TMPDIR is the OS temp folder; "/tmp" stands for it, since both count as scratch.
  const expanded = path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home).replace(/^(\$TMPDIR|\$\{TMPDIR\})(?=\/|$)/, "/tmp");
  const parts: string[] = [];
  for (const part of (expanded.startsWith("/") ? expanded : `${cwd}/${expanded}`).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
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
  const targets: string[] = [];
  let folder = cwd;
  let segment: string[] = [];
  const add = (path: string) => { if (!path.startsWith("/dev/")) targets.push(resolvePath(folder, path, home)); };
  const close = () => {
    const [program, ...args] = segment;
    segment = [];
    if (!program) return;
    const plain = args.filter((arg) => !arg.startsWith("-"));
    if (program === "cd" && plain[0]) folder = resolvePath(folder, plain[0], home);
    else if (program === "tee") plain.forEach(add);
    else if (program === "patch") add(".");
    else if (program === "rm") plain.forEach(add);
    // A move also takes the original away.
    else if (program === "mv") plain.forEach(add);
    else if (program === "cp" || program === "ln") { if (plain.length > 1) add(plain.at(-1)!); }
    // A copy to another machine is caught as remote (see remoteReason); one from there lands here.
    else if (localCopyDestination(program, plain) !== null) add(localCopyDestination(program, plain)!);
    else if ((program === "sed" || program === "perl") && args.some((arg) => /^(-[a-zA-Z]*i|--in-place)/.test(arg))) add(plain.at(-1) ?? ".");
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
    else if (word === ">") { const target = all[++i]; if (target && target !== ";") add(target); }
    else segment.push(word);
  }
  close();
  return targets;
}

/** The files a request would write, as absolute paths, as far as can be seen. */
function targets(request: EditRequest, subject: PermissionSubject, home: string): string[] {
  if (subject.kind === "command") return writtenPaths(subject.command, subject.cwd, home);
  const path = editedPath(request);
  return path === null ? [] : [resolvePath(subject.cwd, path, home)];
}

/** The one file a request to an editing tool would write; null for commands, other tools and edits that don't say where. */
export function editedFile(request: EditRequest, subject: PermissionSubject, home: string): string | null {
  return subject.kind !== "command" && editedPath(request) ? (targets(request, subject, home)[0] ?? null) : null;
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
 * Whether a worker may do this without the person: anything that can be taken
 * back and that writes, as far as can be seen, only in its own worktree.
 * `folder` is null for a worker in the project's own folder, which only looks.
 * Commands run on another machine count as irreversible unless they only read.
 */
export function workerMayRun(request: EditRequest, subject: PermissionSubject, folder: string | null, project: { scratch: readonly string[]; home: string }): boolean {
  if (irreversibleReason(subject)) return false;
  if (subject.kind !== "command" && editedPath(request) === "") return false;
  return targets(request, subject, project.home).every((entry) => [...(folder ? [folder] : []), ...project.scratch].some((root) => withinFolder(root, entry)));
}

/** Whether a refused command's reason reaches the model; elsewhere a refusal reads as the person saying no. */
export function explainsRefusals(provider: string): boolean {
  return supportsToolGrants(provider);
}

export const EDIT_REFUSED = "Not refused by the user: this is the main chat, which coordinates and doesn't change project files. Give the change to a worker with start_worker (or message_worker if one already has this task). Only if the user asked for the change to be made right here, call edit_here first.";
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
