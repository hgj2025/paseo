import { shellWords } from "./coordination";

// Commands that run something on another machine. What a bot does over ssh is
// out of sight of every local check (the files it writes, the folder it's in),
// so a remote command is only approved for the person when the remote part is
// read-only too (shell-read-only.ts decides that). Everything else that
// reaches another machine is named here, so it goes to the person.

const SHELLS = new Set(["ssh", "autossh", "mosh", "sftp", "sshpass", "ssh-copy-id"]);
const COPIERS = new Set(["scp", "rsync"]);
/** Programs that run the next word as the command. */
const WRAPPERS = new Set(["env", "timeout", "nohup", "command", "exec", "time", "nice", "stdbuf", "caffeinate", "xargs", "builtin"]);
/** `host:path`, `user@host:path`, `host::module` or `rsync://`, but not `/a:b` or `./a:b`. */
const REMOTE_PATH = /^(rsync:\/\/|(?![./~])[^\s/:]+:)/;
/** Settings that make git or another program run a command of the bot's choosing over ssh. */
const SSH_SETTINGS = /\b(GIT_SSH_COMMAND|GIT_SSH|RSYNC_RSH)=|\bcore\.sshCommand\b|\bsshCommand=/;
/** A remote shell started from inside a script fed on stdin. */
const REMOTE_IN_SCRIPT = /(^|[\s;&|(`'"])(ssh|autossh|mosh|sftp|sshpass|scp|rsync)\s/m;
const DOCKER_REMOTE = /\bDOCKER_HOST=\S*(ssh|tcp):\/\/|\bdocker\b[^\n]*\s(-H|--host)[\s=]+\S*(ssh|tcp):\/\/|\bdocker\s+(-c|--context)[\s=]/;

function basename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** The program a segment runs and its words, past variable assignments and wrappers like `timeout 5`. */
function programOf(segment: readonly string[]): { program: string; args: string[] } | null {
  let i = 0;
  while (i < segment.length) {
    const word = segment[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { i++; continue; }
    const name = basename(word);
    if (WRAPPERS.has(name)) {
      i++;
      while (i < segment.length && (segment[i]!.startsWith("-") || /^\d+[smhd]?$/.test(segment[i]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[i]!))) i++;
      continue;
    }
    return { program: name, args: segment.slice(i + 1) };
  }
  return null;
}

/** Splits shell words into the words of each simple command. */
export function commandSegments(command: string): string[][] {
  const segments: string[][] = [[]];
  for (const word of shellWords(command)) {
    if (word === ";") segments.push([]);
    else segments.at(-1)!.push(word);
  }
  return segments.filter((segment) => segment.length);
}

/**
 * Why a command reaches another machine in a way that needs the person, or
 * null when it runs only here. Copying from a remote into a local folder is
 * local (the destination counts as a written path); copying to a remote,
 * rsync to or from one, and every remote shell are not.
 */
export function remoteReason(command: string, depth = 0): string | null {
  if (DOCKER_REMOTE.test(command)) return "runs docker on another machine";
  if (SSH_SETTINGS.test(command)) return "runs a command on another machine";
  // shellWords drops heredoc bodies, and a body fed to a shell is a script of its own.
  const scripts = writtenScriptsLeftOut(command);
  if (/<</.test(scripts) && REMOTE_IN_SCRIPT.test(scripts.slice(scripts.indexOf("<<")))) return "runs a command on another machine";
  // Quoting this deep is a command built to be hard to read.
  if (depth > 3) return "runs a command nested too deep to read";
  for (const segment of commandSegments(command)) {
    const run = programOf(segment);
    if (!run) continue;
    if (SHELLS.has(run.program)) return "runs a command on another machine";
    if (run.program === "rsync" && run.args.some((arg) => REMOTE_PATH.test(arg) || /^(-e|--rsh|--rsync-path)/.test(arg))) return "copies to or from another machine";
    if (run.program === "scp") {
      const plain = run.args.filter((arg) => !arg.startsWith("-"));
      if (run.args.some((arg) => /^-[^-]*[S3]/.test(arg) || /ProxyCommand|LocalCommand/i.test(arg))) return "copies to or from another machine";
      if (plain.length && REMOTE_PATH.test(plain.at(-1)!)) return "copies to another machine";
    }
    // A command inside a quoted word: `bash -c "timeout 5 ssh …"`.
    for (const word of segment) {
      const nested = /\s/.test(word) ? remoteReason(word, depth + 1) : null;
      if (nested) return nested;
    }
  }
  return null;
}

/** Whether a copy program's destination is local, so it counts as a local write. */
export function localCopyDestination(program: string, plain: readonly string[]): string | null {
  if (!COPIERS.has(program) || plain.length < 2) return null;
  const destination = plain.at(-1)!;
  return REMOTE_PATH.test(destination) ? null : destination;
}

/**
 * The command without the bodies of heredocs it only writes to a file
 * (`cat > /tmp/check.py <<'EOF'`): words like "deploy" in a script being
 * saved don't do anything. A body that's run in the same command stays.
 */
export function writtenScriptsLeftOut(command: string): string {
  return command.replace(/(\b(?:cat|tee)\b[^\n]*?<<-?\s*(['"]?)([A-Za-z_]\w*)\2[^\n]*\n)([\s\S]*?\n)(\s*\3(?=\s|$))/g, (whole, head: string, _quote: string, _tag: string, _body: string, tail: string, offset: number) => {
    const target = /(?:>>?|\btee\s+(?:-a\s+)?)\s*(['"]?)([^\s'";|&<>]+)\1/.exec(head)?.[2];
    const after = command.slice(offset + whole.length);
    return target && !after.includes(target) ? `${head}${tail}` : whole;
  });
}
