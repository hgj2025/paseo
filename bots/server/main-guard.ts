import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Bot } from "../shared/bot";
import { CHANNEL_LABEL } from "../shared/channels";
import { MAIN_CHAT_LABEL, ROUTINE_LABEL } from "../shared/chat";
import { approvalPolicy } from "../shared/approval-policy";
import { coordinates, EDIT_REFUSED, editedFile, editsOutside, explainsRefusals, isMemoryPath, LOOKUPS_PER_TURN, LOOKUPS_REFUSED, projectEdit, toolEditEffect, workerReason } from "../shared/coordination";
import { drivesSignedInBrowser, personOnly } from "../shared/person-only";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { type Effect, irreversibleReason, isSafeReadOnlyCommand, permissionSubject, withinFolder, type PermissionSubject, type Workspace } from "../shared/rules";
import { controlsPaseo } from "../shared/runaway";
import type { WorkerOrigin } from "../shared/workers";
import { pluginDataPath } from "./bot-home";

export type GuardDecision = { type: "allow" } | { type: "deny"; message: string } | { type: "ask" };

type GuardRequest = Parameters<typeof projectEdit>[0] & { id?: string };

/** A finished tool call, as the timeline keeps it. */
export interface ToolCall { type: string; name?: string; status?: string; detail?: unknown }

/** Worktrees can't be cut outside a repository, so there the main chat has to do the work itself. */
function inRepository(path: string): boolean {
  for (let folder = path; ; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) return true;
    if (dirname(folder) === folder) return false;
  }
}

/** Temp folders, also by the names macOS resolves them to. */
const SCRATCH = [tmpdir(), "/tmp", `/private${tmpdir()}`, "/private/tmp"];

/**
 * Answers a bot's requests in the person's place, and picks out the ones only
 * the person may answer. It also keeps project changes out of a coordinating
 * bot's main chat. Chats run in a mode that asks before acting, so every edit
 * and command comes through here whatever the provider.
 */
export class MainGuard {
  private readonly lookups = new Map<string, number>();
  /** Chats whose use of a signed-in browser the person agreed to, until the plugin restarts. */
  private readonly browsing = new Set<string>();
  /** Browser requests waiting for the person: request id to chat id. */
  private readonly asked = new Map<string, string>();

  constructor(private readonly paths = { data: pluginDataPath, home: homedir }) {}

  /** The temp folders, which every session may change. */
  get scratch(): readonly string[] { return SCRATCH; }

  /** The person answered a request. */
  answered(requestId: string, allowed: boolean): void {
    const chatId = this.asked.get(requestId);
    this.asked.delete(requestId);
    if (chatId && allowed) this.browsing.add(chatId);
  }

  turnEnded(chatId: string): void {
    this.lookups.delete(chatId);
    for (const [requestId, chat] of this.asked) if (chat === chatId) this.asked.delete(requestId);
  }

  /** Whether a request has to wait for the person, whatever the bot's mode. */
  private needsPerson(chatId: string, request: GuardRequest, subject: PermissionSubject): boolean {
    if (personOnly(request)) return true;
    if (!drivesSignedInBrowser(subject) || this.browsing.has(chatId)) return false;
    if (request.id) this.asked.set(request.id, chatId);
    return true;
  }

  /** Workers ask too (see workerMode); the person agreed to have these answered for them. */
  approvesWorker(origin: WorkerOrigin, worker: { id: string; cwd: string }, request: GuardRequest, subject: PermissionSubject): boolean {
    if (this.workerReason(origin, worker, request, subject)) return false;
    return !this.needsPerson(worker.id, request, subject);
  }

  /** Why a worker's request needs the person, judged against its worktree; for approving and for the log. */
  workerReason(origin: WorkerOrigin, worker: { cwd: string }, request: GuardRequest, subject: PermissionSubject): Effect | null {
    return workerReason(request, subject, worker.cwd === origin.repo ? null : worker.cwd, { scratch: SCRATCH, home: this.paths.home(), repo: origin.repo });
  }

  /**
   * A main chat's workspace: its folder, the bot's working folder and repositories,
   * and scratch. The plugin's data and the worktrees can be written there, not deleted.
   */
  mainWorkspace(bot: Bot, cwd: string): Workspace {
    const data = this.paths.data();
    const home = this.paths.home();
    const worktrees = join(dirname(dirname(data)), "worktrees");
    const roots = [cwd, bot.cwd ?? "", ...bot.repos.map((repo) => repo.path.trim()), ...SCRATCH].filter(Boolean);
    return { roots, home, editable: (path) => withinFolder(data, path) || withinFolder(worktrees, path) || isMemoryPath(path, home) || (withinFolder(home, path) && /\/projects\/[^/]+\/memory\//.test(path)) };
  }

  /**
   * Routine runs and chats another bot started have nobody watching, so what's
   * harmless shouldn't stop them: scratch files, the bot's own notes and, for a
   * routine, commands that only read. A channel's chat carries strangers' words.
   */
  approvesUnattended(bot: Bot, chat: { labels: Record<string, string> }, request: GuardRequest, subject: PermissionSubject): boolean {
    const routine = Boolean(chat.labels[ROUTINE_LABEL]);
    if ((!routine && !chat.labels[ASKED_BY_LABEL]) || chat.labels[CHANNEL_LABEL] || irreversibleReason(subject)) return false;
    if (subject.kind === "command") return routine && isSafeReadOnlyCommand(subject.command);
    const file = editedFile(request, subject, this.paths.home());
    if (!file) return false;
    // Skills and agent settings change what the bot does later, so they aren't notes.
    const own = join(this.paths.data(), "shared", "Bots", bot.id);
    const notes = withinFolder(own, file) && !/\/(\.[^/]+|skills)(\/|$)/i.test(file.slice(own.length));
    return notes || SCRATCH.some((folder) => file !== folder && withinFolder(folder, file));
  }

  private projectRoots(bot: Bot): string[] {
    return [bot.cwd ?? "", ...bot.repos.map((repo) => repo.path.trim()), join(dirname(dirname(this.paths.data())), "worktrees")].filter(Boolean);
  }

  /** The project file a coordinating bot's request would change, if any. */
  private changesProject(bot: Bot, request: GuardRequest, subject: PermissionSubject): string | null {
    if (!coordinates(bot)) return null;
    const target = projectEdit(request, subject, { roots: this.projectRoots(bot), own: [this.paths.data(), ...SCRATCH], home: this.paths.home() });
    return target && inRepository(target) ? target : null;
  }

  /**
   * Project files a main chat changed in a turn without being refused. Some modes approve edits
   * themselves, and then no request comes through decide().
   */
  strayEdits(bot: Bot, chat: { cwd: string; labels: Record<string, string> }, calls: readonly ToolCall[]): string[] {
    if (chat.labels[MAIN_CHAT_LABEL] !== "true") return [];
    const files = calls.flatMap((call) => {
      if (call.type !== "tool_call" || call.status !== "completed") return [];
      const request = { kind: "tool", name: call.name ?? "", detail: call.detail };
      const subject = permissionSubject(request, chat.cwd);
      return (subject && this.changesProject(bot, request, subject)) || [];
    });
    return [...new Set(files)];
  }

  /** Null leaves the request to the other rules; "ask" is for the person alone. */
  decide(bot: Bot, chat: { id: string; provider: string; cwd: string; labels: Record<string, string> }, request: GuardRequest, subject: PermissionSubject): GuardDecision | null {
    if (chat.labels[MAIN_CHAT_LABEL] !== "true") return null;
    const project = coordinates(bot);
    if (project && controlsPaseo(request)) return { type: "ask" };
    const data = this.paths.data();
    const home = this.paths.home();
    const roots = this.projectRoots(bot);
    if (this.changesProject(bot, request, subject)) return { type: "deny", message: EDIT_REFUSED };
    // Writing outside the bot's folders is the person's while ASK_OUTSIDE_WRITES is on; a Write over a file
    // outside, like a command deleting there (shouldAutoApproveMainChat), asks either way.
    const edit = toolEditEffect(request, subject, this.mainWorkspace(bot, chat.cwd), home);
    const outside = (edit !== null && edit.kind !== "write") || (approvalPolicy.askOutsideWrites && editsOutside(request, subject, [chat.cwd, data, ...SCRATCH, ...roots], home));
    if (outside || this.needsPerson(chat.id, request, subject)) return { type: "ask" };
    if (project && subject.kind === "command" && explainsRefusals(chat.provider)) {
      const count = (this.lookups.get(chat.id) ?? 0) + 1;
      this.lookups.set(chat.id, count);
      // A reminder every so often, not a limit.
      if (count % (LOOKUPS_PER_TURN + 1) === 0) return { type: "deny", message: LOOKUPS_REFUSED };
    }
    return null;
  }
}
