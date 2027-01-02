import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot } from "../shared/bot";
import { CHANNEL_LABEL } from "../shared/channels";
import { ROUTINE_LABEL } from "../shared/chat";
import { workerReason, workerWorkspace } from "../shared/coordination";
import { personOnly } from "../shared/person-only";
import { type Effect, withinFolder, type PermissionSubject, type Workspace } from "../shared/rules";
import { pluginDataPath } from "./bot-home";

type RoutineRequest = Parameters<typeof workerReason>[0];
type Paths = { data: () => string; home: () => string };

/** Temp folders, also by the names macOS resolves them to. */
const SCRATCH = () => [tmpdir(), "/tmp", `/private${tmpdir()}`, "/private/tmp"];

/**
 * Answers a scheduled or manual routine run's requests in the person's place.
 * Nobody watches a run, so it is judged exactly as a worker is: by
 * workerReason, with the run's workspace (its folder, the bot's folder and
 * repositories, the bot's own folder and /tmp) as the worker's folder. What
 * counts as needing the person, and any switch for it, lives there and nowhere
 * here. Requests only the person may answer still ask. A webhook's run carries
 * an outsider's words, so it keeps the narrower unattended rules
 * (MainGuard.approvesUnattended).
 */
export function approvesRoutine(
  bot: Bot,
  chat: { cwd: string; labels: Record<string, string> },
  request: RoutineRequest,
  subject: PermissionSubject,
  paths: Paths = { data: pluginDataPath, home: homedir },
): boolean {
  if (!judgedAsWorker(bot, chat)) return false;
  if (personOnly(request)) return false;
  return routineReason(bot, chat, request, subject, paths) === null;
}

/** Why a scheduled or manual run's request needs the person, judged by the worker rule against the run's workspace; undefined for any other chat. */
export function routineReason(
  bot: Bot,
  chat: { cwd: string; labels: Record<string, string> },
  request: RoutineRequest,
  subject: PermissionSubject,
  paths: Paths = { data: pluginDataPath, home: homedir },
): Effect | null | undefined {
  if (!judgedAsWorker(bot, chat)) return undefined;
  return workerReason(request, subject, null, { scratch: routineWorkspace(bot, chat.cwd, paths), home: paths.home() });
}

/** A scheduled or manual run's workspace, as routineReason judges it; undefined for any other chat (a webhook's run keeps the narrower rules). */
export function routineGateWorkspace(bot: Bot, chat: { cwd: string; labels: Record<string, string> }, paths: Paths = { data: pluginDataPath, home: homedir }): Workspace | undefined {
  if (!judgedAsWorker(bot, chat)) return undefined;
  return workerWorkspace(null, { scratch: routineWorkspace(bot, chat.cwd, paths), home: paths.home() });
}

/** Scheduled and manual routine runs; a webhook's run carries an outsider's words. */
function judgedAsWorker(bot: Bot, chat: { labels: Record<string, string> }): boolean {
  const routineId = chat.labels[ROUTINE_LABEL];
  if (!routineId || chat.labels[CHANNEL_LABEL]) return false;
  const routine = bot.routines.find((entry) => entry.id === routineId);
  return Boolean(routine && routine.schedule.kind !== "webhook");
}

/** The folders a routine run works in. A folder holding the whole home folder (a run started in ~ or /) is no workspace. */
export function routineWorkspace(bot: Bot, cwd: string, paths: Paths = { data: pluginDataPath, home: homedir }): string[] {
  const home = paths.home();
  const folders = [cwd, bot.cwd ?? "", ...bot.repos.map((repo) => repo.path.trim())].filter((folder) => folder.startsWith("/") && !withinFolder(folder, home));
  return [join(paths.data(), "shared", "Bots", bot.id), ...folders, ...SCRATCH()];
}
