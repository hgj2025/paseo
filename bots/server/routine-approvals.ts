import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot } from "../shared/bot";
import { CHANNEL_LABEL } from "../shared/channels";
import { ROUTINE_LABEL } from "../shared/chat";
import { editedFile, workerMayRun, writtenPaths } from "../shared/coordination";
import { drivesSignedInBrowser, personOnly } from "../shared/person-only";
import { withinFolder, type PermissionSubject } from "../shared/rules";
import { pluginDataPath } from "./bot-home";

type RoutineRequest = Parameters<typeof workerMayRun>[0];

/** Temp folders, also by the names macOS resolves them to. */
const SCRATCH = () => [tmpdir(), "/tmp", `/private${tmpdir()}`, "/private/tmp"];

/**
 * Answers a scheduled or manual routine run's requests in the person's place.
 * Nobody watches a run, so it gets what a worker gets: anything that can be
 * taken back and that writes, as far as can be seen, only in its workspace
 * (its folder, the bot's folders and repositories, the bot's notes and /tmp).
 * Deleting or writing anywhere else, irreversible steps and requests only the
 * person may answer still ask. A webhook's run carries an outsider's words, so
 * it keeps the narrower unattended rules (MainGuard.approvesUnattended).
 */
export function approvesRoutine(
  bot: Bot,
  chat: { cwd: string; labels: Record<string, string> },
  request: RoutineRequest,
  subject: PermissionSubject,
  paths: { data: () => string; home: () => string } = { data: pluginDataPath, home: homedir },
): boolean {
  const routineId = chat.labels[ROUTINE_LABEL];
  if (!routineId || chat.labels[CHANNEL_LABEL]) return false;
  const routine = bot.routines.find((entry) => entry.id === routineId);
  if (!routine || routine.schedule.kind === "webhook") return false;
  if (personOnly(request) || drivesSignedInBrowser(subject)) return false;
  const home = paths.home();
  const own = join(paths.data(), "shared", "Bots", bot.id);
  // Skills and agent settings change what the bot does later, so they aren't notes.
  const written = subject.kind === "command" ? writtenPaths(subject.command, subject.cwd, home) : [editedFile(request, subject, home)].filter((path): path is string => path !== null);
  if (written.some((path) => withinFolder(own, path) && /\/(\.[^/]+|skills)(\/|$)/i.test(path.slice(own.length)))) return false;
  // A folder holding the whole home folder (a chat started in ~ or /) is no workspace.
  const folders = [chat.cwd, bot.cwd ?? "", ...bot.repos.map((repo) => repo.path.trim())].filter((folder) => folder.startsWith("/") && !withinFolder(folder, home));
  const workspace = [own, ...folders, ...SCRATCH()];
  return workerMayRun(request, subject, null, { scratch: workspace, home });
}
