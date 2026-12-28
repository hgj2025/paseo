import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Bot } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { coordinates, EDIT_REFUSED, editsOutside, explainsRefusals, isDirectEditRequest, LOOKUPS_PER_TURN, LOOKUPS_REFUSED, projectEdit, workerMayRun } from "../shared/coordination";
import { drivesSignedInBrowser, personOnly } from "../shared/person-only";
import type { PermissionSubject } from "../shared/rules";
import { controlsPaseo } from "../shared/runaway";
import type { WorkerOrigin } from "../shared/workers";
import { pluginDataPath } from "./bot-home";

export type GuardDecision = { type: "allow" } | { type: "deny"; message: string } | { type: "ask" };

type GuardRequest = Parameters<typeof isDirectEditRequest>[0] & { id?: string };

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
  private readonly editing = new Set<string>();
  private readonly lookups = new Map<string, number>();
  /** Chats whose use of a signed-in browser the person agreed to, until the plugin restarts. */
  private readonly browsing = new Set<string>();
  /** Browser requests waiting for the person: request id to chat id. */
  private readonly asked = new Map<string, string>();

  constructor(private readonly paths = { data: pluginDataPath, home: homedir }) {}

  /** The person agreed to let this chat edit until its turn ends. */
  allowEdits(chatId: string): void { this.editing.add(chatId); }

  /** The person answered a request. */
  answered(requestId: string, allowed: boolean): void {
    const chatId = this.asked.get(requestId);
    this.asked.delete(requestId);
    if (chatId && allowed) this.browsing.add(chatId);
  }

  turnEnded(chatId: string): void {
    this.editing.delete(chatId);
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
    if (!workerMayRun(request, subject, worker.cwd === origin.repo ? null : worker.cwd, { scratch: SCRATCH, home: this.paths.home() })) return false;
    return !this.needsPerson(worker.id, request, subject);
  }

  /** Null leaves the request to the other rules; "ask" is for the person alone. */
  decide(bot: Bot, chat: { id: string; provider: string; cwd: string; labels: Record<string, string> }, request: GuardRequest, subject: PermissionSubject): GuardDecision | null {
    if (chat.labels[MAIN_CHAT_LABEL] !== "true") return null;
    const project = coordinates(bot);
    if (project && (isDirectEditRequest(request) || controlsPaseo(request))) return { type: "ask" };
    const data = this.paths.data();
    const home = this.paths.home();
    const roots = [bot.cwd ?? "", ...bot.repos.map((repo) => repo.path.trim()), join(dirname(dirname(data)), "worktrees")].filter(Boolean);
    if (project && !this.editing.has(chat.id)) {
      const target = projectEdit(request, subject, { roots, own: [data, ...SCRATCH], home });
      if (target && inRepository(target)) return { type: "deny", message: EDIT_REFUSED };
    }
    if (editsOutside(request, subject, [chat.cwd, data, ...SCRATCH, ...roots], home) || this.needsPerson(chat.id, request, subject)) return { type: "ask" };
    if (project && !this.editing.has(chat.id) && subject.kind === "command" && explainsRefusals(chat.provider)) {
      const count = (this.lookups.get(chat.id) ?? 0) + 1;
      this.lookups.set(chat.id, count);
      // Once per turn: a reminder, not a limit.
      if (count === LOOKUPS_PER_TURN + 1) return { type: "deny", message: LOOKUPS_REFUSED };
    }
    return null;
  }
}
