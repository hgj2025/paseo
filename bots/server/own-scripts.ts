import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { isTempItem } from "../shared/command-safety";
import { type EditRequest, fileChanges, resolvePath } from "../shared/coordination";
import { commandWrites, type OwnedScript, type ScriptCreation, type Workspace } from "../shared/effects";
import { approvalCategory, type PermissionSubject } from "../shared/rules";
import { committedInGit, fileProbe, lastReadSha, readLocalScript } from "./script-files";

// Scripts a session makes in the temp folders and then runs. The checks read
// a script in /tmp like any other, but what they can't read in it (a path it
// can't place, a program named by a variable) asks, since anything can be put
// in /tmp. A copy this session made there of the project's own code (`cp
// deploy/patrol.py /tmp/old/`) is read the way that code is (trustedScript in
// shared/effects.ts): releases, credentials and deletes it can place still ask.
// A script the session wrote itself (Write, an Edit of one it wrote, `cat > …
// <<'EOF'` that expands nothing) is its own only when it's Python or JavaScript
// that surely runs no other program or code (scriptRunsPrograms in
// shared/script-effects.ts); then it's forgiven the paths it can't place. A
// shell script it wrote is read by the ordinary rules, command by command.
//
// Only what the session asked to do is seen here, so a file counts once it's on
// disk as the session left it: its sha256 is taken and must be what the request
// said it would write. A creation whose content isn't known (`echo "$X" >`,
// `git show … >`, a patch) isn't recorded. A file someone else changes
// afterwards no longer matches and is judged as before. The records live in
// memory: a plugin reload forgets them, and every script is judged as before.

/** How long a file may take to appear after the request that makes it. */
const SETTLE_MS = 10 * 60_000;
/** A file written before the request was answered isn't what it made. mtime is coarse on some file systems. */
const CLOCK_SLACK_MS = 1_000;
const MAX_SESSIONS = 100;
const MAX_FILES = 200;
const MAX_BYTES = 256 * 1024;

interface Made {
  kind: OwnedScript;
  /** The sha256 of the file as the session left it; null until it's been seen. */
  sha256: string | null;
  /** The sha256 values what the request said the file would hold can have. */
  expected: string[];
  /** When the request that makes it went ahead. */
  since: number;
}

/** What a request would make and write, worked out before it's decided. */
export interface ScriptPlan {
  agentId: string;
  made: ScriptCreation[];
  written: string[];
  unplaced: boolean;
  /** Where the command leaves the shell, when that's known. */
  cwd?: string | null;
}

/**
 * The subject a Claude session's request is judged by. `subject` places relative paths from the
 * folder OwnScripts.folder followed, but a `cd` Claude allows by itself never reaches the plugin,
 * so the shell may be back in the agent's folder (or anywhere between). Judged from there too: when
 * that names a delete, write, release or credential, the request is judged from the agent's folder,
 * as it was before folders were followed, so a stale folder never places `../x` inside.
 */
export function judgedSubject(subject: PermissionSubject, agentCwd: string, workspace?: Workspace): PermissionSubject {
  if (subject.cwd === agentCwd) return subject;
  const fromAgent = { ...subject, cwd: agentCwd };
  const effect = approvalCategory(fromAgent, workspace);
  return effect && effect.kind !== "unclear" ? fromAgent : subject;
}

export class OwnScripts {
  private readonly sessions = new Map<string, Map<string, Made>>();
  private readonly waiting = new Map<string, ScriptPlan>();
  /** Where each session's shell was left by its last allowed command (see folder). */
  private readonly folders = new Map<string, string | null>();

  /**
   * The folder a Claude session's next command runs in. Its shell keeps the folder a `cd` left it in,
   * and goes back to the session's own folder when that's outside it, but the request doesn't say
   * which; this follows the commands that went through. The session's folder when it isn't known.
   */
  folder(agentId: string, agentCwd: string): string {
    const last = this.folders.get(agentId);
    if (!last || !(last === agentCwd || last.startsWith(`${agentCwd.replace(/\/+$/, "")}/`)) || fileProbe.kind(last) !== "dir") return agentCwd;
    return last;
  }

  /** Whether a script in the temp folders (a real path) is one this session made and nobody changed since. */
  owns(agentId: string): (path: string) => OwnedScript | null {
    return (path) => {
      const made = this.sessions.get(agentId)?.get(path);
      if (!made || !isTempItem(path)) return null;
      if (made.sha256 === null && !this.settleOne(agentId, path, made)) return null;
      // What the checks judged, and the file as it is now, both still what the session left.
      const judged = lastReadSha(path);
      if (readLocalScript(path) === null) return null;
      const now = lastReadSha(path);
      return now === made.sha256 && (judged === null || judged === now) ? made.kind : null;
    };
  }

  /** Takes the sha256 of files earlier requests made, now that they've run. Call before judging a session's next request. */
  settle(agentId: string): void {
    for (const [path, made] of this.sessions.get(agentId) ?? []) if (made.sha256 === null) this.settleOne(agentId, path, made);
  }

  /**
   * What a request would make in the temp folders. `workspace` says which code is the project's,
   * for copies of it; the session's subject carries `owns` for copies of its own scripts.
   */
  plan(agentId: string, request: EditRequest, subject: PermissionSubject, workspace: Workspace): ScriptPlan | null {
    if (subject.kind === "command") {
      const writes = commandWrites(subject.command, { ...workspace, ...(subject.owns ? { owns: subject.owns } : {}) }, subject.cwd);
      return { agentId, ...writes };
    }
    const changes = fileChanges(request);
    if (changes === null) return null;
    if (changes === "unknown") return { agentId, made: [], written: [], unplaced: true };
    const made: ScriptCreation[] = [];
    const written: string[] = [];
    const input = (request.input ?? {}) as Record<string, unknown>;
    for (const change of changes) {
      if (/^~[^/]/.test(change.path)) return { agentId, made: [], written: [], unplaced: true };
      const path = fileProbe.real(resolvePath(subject.cwd, change.path, workspace.home ?? ""));
      if (change.how === "remove") continue;
      written.push(path);
      if (!isTempItem(path)) continue;
      // Write says what the file will hold, and an Edit of the session's own file what it turns into;
      // anything else (a patch, several files) isn't recorded, since what it leaves can't be checked.
      if (changes.length !== 1) continue;
      if (change.how === "overwrite" && typeof input.content === "string") made.push({ path, text: input.content });
      else if (change.how === "edit" && subject.owns?.(path) === "authored") {
        const text = editedText(path, input);
        if (text !== null) made.push({ path, text });
      }
    }
    return { agentId, made, written, unplaced: false };
  }

  /** The request went ahead: what it makes is the session's, once it's on disk. */
  allowed(plan: ScriptPlan | null): void {
    if (!plan) return;
    const now = Date.now();
    if (plan.cwd !== undefined) {
      this.folders.delete(plan.agentId);
      this.folders.set(plan.agentId, plan.cwd);
      if (this.folders.size > MAX_SESSIONS) this.folders.delete(this.folders.keys().next().value!);
    }
    const session = this.session(plan.agentId);
    for (const [path, made] of session) {
      // Written again some other way, or maybe: no longer what the session made.
      if (plan.written.some((written) => written === path || path.startsWith(`${written}/`)) || (plan.unplaced && made.sha256 === null)) session.delete(path);
    }
    for (const creation of plan.made) {
      const found = expectedSha(creation, this.owns(plan.agentId));
      if (!found) continue;
      session.set(creation.path, { kind: found.kind, sha256: null, expected: found.expected, since: now });
      if (session.size > MAX_FILES) session.delete(session.keys().next().value!);
    }
  }

  /** A request that's asking the person: what it makes is recorded if they allow it. */
  wait(requestId: string | undefined, plan: ScriptPlan | null): void {
    if (!requestId || !plan) return;
    this.waiting.set(requestId, plan);
    if (this.waiting.size > MAX_FILES) this.waiting.delete(this.waiting.keys().next().value!);
  }

  answered(requestId: string, allow: boolean): void {
    const plan = this.waiting.get(requestId);
    this.waiting.delete(requestId);
    if (plan && allow) this.allowed(plan);
  }

  private session(agentId: string): Map<string, Made> {
    let session = this.sessions.get(agentId);
    if (session) {
      this.sessions.delete(agentId);
    } else {
      session = new Map();
    }
    this.sessions.set(agentId, session);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    return session;
  }

  /** Records the file once it's there as the request made it; false when it isn't (yet). */
  private settleOne(agentId: string, path: string, made: Made): boolean {
    const forget = () => {
      this.sessions.get(agentId)?.delete(path);
      return false;
    };
    const seen = ownFile(path);
    if (seen === "missing" || (seen && seen.mtimeMs < made.since - CLOCK_SLACK_MS)) return Date.now() - made.since > SETTLE_MS ? forget() : false;
    if (!seen || !made.expected.includes(seen.sha256)) return forget();
    made.sha256 = seen.sha256;
    return true;
  }
}

/**
 * What a creation comes to: the sha256 values it may have and how it's the
 * session's. Null when a source isn't one to pass on, or what it holds isn't known.
 */
function expectedSha(creation: ScriptCreation, owns: (path: string) => OwnedScript | null): { kind: OwnedScript; expected: string[] } | null {
  if (creation.text !== undefined) return { kind: "authored", expected: [sha256(creation.text), sha256(`${creation.text}\n`)] };
  // What it holds isn't known (`echo "$X" >`, a heredoc that expands): nothing to check the file against.
  if (!creation.from) return null;
  const parts: Buffer[] = [];
  let kind: OwnedScript = "copy";
  for (const source of creation.from) {
    // Checked again now: an asked request is allowed later, and its sources may have changed meanwhile.
    const owned = isTempItem(source) ? owns(source) : committedInGit(source) !== null ? "copy" : null;
    if (!owned) return null;
    if (owned === "authored") kind = "authored";
    try {
      parts.push(readFileSync(source));
    } catch {
      return null;
    }
  }
  return { kind, expected: [sha256(Buffer.concat(parts))] };
}

/** What an Edit or MultiEdit makes of the file as it is now, or null when that can't be told. */
function editedText(path: string, input: Record<string, unknown>): string | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [input];
  for (const edit of edits) {
    const from = edit.old_string;
    const to = edit.new_string;
    if (typeof from !== "string" || typeof to !== "string" || !from) return null;
    const count = text.split(from).length - 1;
    if (edit.replace_all === true) text = text.split(from).join(to);
    else if (count === 1) text = text.replace(from, () => to);
    else return null;
  }
  return text;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** A regular file of this user's that no one else can write, with its sha256; "missing"; or null for anything else. */
function ownFile(path: string): { sha256: string; mtimeMs: number } | "missing" | null {
  let fd: number | null = null;
  try {
    // O_NOFOLLOW: the record is for the file at this real path, not wherever a link put there points.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
    if (stat.mode & 0o022) return null;
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return { sha256: sha256(buffer.subarray(0, offset)), mtimeMs: stat.mtimeMs };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
