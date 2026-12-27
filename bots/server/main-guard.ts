import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Bot } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { coordinates, EDIT_REFUSED, explainsRefusals, isDirectEditRequest, LOOKUPS_PER_TURN, LOOKUPS_REFUSED, projectEdit, runsFreely, workerMayRun } from "../shared/coordination";
import type { PermissionSubject } from "../shared/rules";
import type { WorkerOrigin } from "../shared/workers";
import { pluginDataPath } from "./bot-home";

export type GuardDecision = { type: "allow" } | { type: "deny"; message: string } | { type: "ask" };

/** Worktrees can't be cut outside a repository, so there the main chat has to do the work itself. */
function inRepository(path: string): boolean {
  for (let folder = path; ; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) return true;
    if (dirname(folder) === folder) return false;
  }
}

/**
 * Keeps project changes out of a coordinating bot's main chat. The chat runs in
 * a mode that asks before acting, so every edit and command comes through here
 * whatever the provider; this answers for the person, who isn't bothered.
 */
export class MainGuard {
  private readonly editing = new Set<string>();
  private readonly lookups = new Map<string, number>();

  constructor(private readonly paths = { data: pluginDataPath, home: homedir }) {}

  /** The person agreed to let this chat edit until its turn ends. */
  allowEdits(chatId: string): void { this.editing.add(chatId); }

  turnEnded(chatId: string): void {
    this.editing.delete(chatId);
    this.lookups.delete(chatId);
  }

  /** Workers ask too (see workerMode); the person agreed to have these answered for them. */
  approvesWorker(origin: WorkerOrigin, cwd: string, request: Parameters<typeof isDirectEditRequest>[0], subject: PermissionSubject): boolean {
    return workerMayRun(request, subject, cwd === origin.repo ? null : cwd, { scratch: [tmpdir(), "/tmp"], home: this.paths.home() });
  }

  /** Null leaves the request to the other rules; "ask" is for the person alone. */
  decide(bot: Bot, chat: { id: string; provider: string; labels: Record<string, string> }, request: Parameters<typeof isDirectEditRequest>[0], subject: PermissionSubject): GuardDecision | null {
    if (chat.labels[MAIN_CHAT_LABEL] !== "true" || !coordinates(bot)) return null;
    if (isDirectEditRequest(request)) return { type: "ask" };
    if (!this.editing.has(chat.id)) {
      const data = this.paths.data();
      const target = projectEdit(request, subject, {
        roots: [bot.cwd ?? "", ...bot.repos.map((repo) => repo.path.trim()), join(dirname(dirname(data)), "worktrees")].filter(Boolean),
        own: [data, tmpdir()],
        home: this.paths.home(),
      });
      if (target && inRepository(target)) return { type: "deny", message: EDIT_REFUSED };
      if (subject.kind === "command" && explainsRefusals(chat.provider)) {
        const count = (this.lookups.get(chat.id) ?? 0) + 1;
        this.lookups.set(chat.id, count);
        // Once per turn: a reminder, not a limit.
        if (count === LOOKUPS_PER_TURN + 1) return { type: "deny", message: LOOKUPS_REFUSED };
      }
    }
    // The chat asks only so edits come through here; a bot the person lets run freely still does.
    return runsFreely(bot.modeId) ? { type: "allow" } : null;
  }
}
