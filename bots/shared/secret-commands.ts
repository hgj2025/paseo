import { commandSegments } from "./remote";

// Commands that print secrets without naming a secret file: environment dumps,
// container settings, searches for key names, and proxy logs, which carry
// request headers such as Authorization and X-Api-Key. Checked inside quoted
// commands too, so `ssh host 'docker inspect app'` counts.

const SEARCHERS = new Set(["grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ack", "awk", "gawk", "mawk", "sed", "perl", "cut", "jq", "yq"]);
/** Secret-looking names a search pulls out: `API_KEY=`, `GITHUB_TOKEN`, `MANAGEMENT_KEY`, `password`, `Authorization`. */
const SECRET_UPPER = /[A-Z0-9]_?KEY\b|_KEY=|\bKEY=|TOKEN/;
const SECRET_ANY_CASE = /password|passwd|secret|api[_-]?key|authorization|bearer|management_key/i;
const PROXIES = /caddy|nginx|traefik|haproxy|envoy/i;
const PROXY_LOGS = /\/var\/log\/(caddy|nginx|traefik|haproxy|envoy)\b/i;
/** A docker inspect format that doesn't print the environment or a whole object holding it. */
const SAFE_INSPECT_FORMAT = (format: string) => !/Env|\.Config\s*\}|\{\{\s*(json\s+)?\.\s*\}\}|\.Spec\b|\.Process/i.test(format);

function basename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

function inspectFormat(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-f" || arg === "--format") return args[i + 1] ?? null;
    if (arg.startsWith("--format=")) return arg.slice("--format=".length);
    if (/^-f./.test(arg)) return arg.slice(2);
  }
  return null;
}

function segmentHandsOverSecret(words: readonly string[]): boolean {
  const start = words.findIndex((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  if (start < 0) return false;
  for (let i = start; i < words.length; i++) {
    const name = basename(words[i]!);
    const rest = words.slice(i + 1);
    if (name === "printenv") return true;
    // `env` on its own prints everything; `env FOO=1 cmd` runs cmd.
    const runs = i === start || words.slice(start, i).some((word) => /^(exec|run|ssh|nsenter|chroot|sudo|su)$/.test(basename(word)));
    if (name === "env" && runs && rest.every((word) => word.startsWith("-"))) return true;
    if ((name === "export" || name === "declare" || name === "typeset") && rest.length && rest.every((word) => /^-[a-zA-Z]*[px]/.test(word))) return true;
    if (name === "set" && rest.length === 0 && i === start) return true;
  }
  const program = basename(words[start]!);
  const args = words.slice(start + 1);
  if (SEARCHERS.has(program) && args.some((arg) => SECRET_UPPER.test(arg) || SECRET_ANY_CASE.test(arg))) return true;
  if (program === "docker" || program === "podman" || program === "docker-compose") {
    const sub = args.filter((arg) => !arg.startsWith("-"));
    const inspect = sub[0] === "inspect" || (sub[0] === "container" && sub[1] === "inspect");
    if (inspect) {
      const format = inspectFormat(args);
      if (format === null || !SAFE_INSPECT_FORMAT(format)) return true;
    }
    if ((sub[0] === "compose" && sub[1] === "config") || (program === "docker-compose" && sub[0] === "config")) return true;
    const logs = sub[0] === "logs" || sub.slice(0, 2).join(" ") === "container logs" || sub.slice(0, 2).join(" ") === "compose logs" || sub.slice(0, 2).join(" ") === "service logs";
    if (logs && args.some((arg) => PROXIES.test(arg))) return true;
  }
  if ((program === "kubectl" || program === "journalctl") && args.some((arg) => arg === "logs" || arg.startsWith("-u") || arg === "--unit") && args.some((arg) => PROXIES.test(arg))) return true;
  return words.some((word) => PROXY_LOGS.test(word));
}

/** Whether a command prints secrets that no file name gives away. Looks into quoted commands a few levels deep. */
export function commandHandsOverSecret(command: string, depth = 0): boolean {
  if (depth > 3) return false;
  return commandSegments(command).some((words) => segmentHandsOverSecret(words) || words.some((word) => /\s/.test(word) && commandHandsOverSecret(word, depth + 1)));
}
