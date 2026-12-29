import { shellWords } from "./coordination";

// Commands that run something on another machine. What a bot does over ssh is
// out of sight of every local check (the files it writes, the folder it's in),
// so a remote command is only approved for the person when the remote part is
// read-only too. Anything this can't read with confidence goes to the person.

/** ssh options that take a value. */
const SSH_VALUE_OPTIONS = new Set("BbcEeFIiJlmopQS");
/** ssh flags without a value that leave the command alone. */
const SSH_FLAGS = new Set("46AaCgKknqTtVvXxYy");
/** `-o` settings that run a local command or replace the remote one. */
const SSH_RUNS_SOMETHING = /^\s*(ProxyCommand|LocalCommand|PermitLocalCommand|RemoteCommand|KnownHostsCommand|Match)\b/i;

/**
 * The command an `ssh` invocation runs remotely, from its words after the
 * program name. Null when it can't be read with confidence: no command (a
 * shell, or one fed on stdin), tunnels, control sockets, subsystems, options
 * that run local commands, or options this doesn't know.
 */
export function sshRemoteCommand(args: readonly string[]): string | null {
  let host: string | null = null;
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--") { i++; if (host) break; continue; }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let at = 1; at < arg.length; at++) {
        const flag = arg[at]!;
        if (SSH_VALUE_OPTIONS.has(flag)) {
          const value = at + 1 < arg.length ? arg.slice(at + 1) : args[++i];
          if (value === undefined) return null;
          if (flag === "o" && SSH_RUNS_SOMETHING.test(value)) return null;
          // A config file can set ProxyCommand, -E writes a local file, -I loads a library.
          if (flag === "F" || flag === "E" || flag === "I") return null;
          break;
        }
        if (!SSH_FLAGS.has(flag)) return null;
      }
      i++;
      continue;
    }
    // OpenSSH reads options after the host too, until the first word of the command.
    if (host) break;
    host = arg;
    i++;
  }
  const command = args.slice(i).join(" ").trim();
  return host && command ? command : null;
}

const SHELLS = new Set(["ssh", "autossh", "mosh", "sftp", "sshpass", "ssh-copy-id"]);
const COPIERS = new Set(["scp", "rsync"]);
/** Programs that run the next word as the command. */
const WRAPPERS = new Set(["env", "timeout", "nohup", "command", "exec", "time", "nice", "stdbuf", "caffeinate", "xargs", "builtin"]);
/** `host:path`, `user@host:path`, `host::module` or `rsync://`, but not `/a:b` or `./a:b`. */
const REMOTE_PATH = /^(rsync:\/\/|(?![./~])[^\s/:]+:)/;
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
