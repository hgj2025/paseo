import { shellWords } from "./coordination";

// Second looks at commands whose first word says too little. Each answers yes
// only for what it recognizes, so anything unusual still reaches the person.

/** Programs that only show things, whatever their arguments. */
const SHOWS = /^(ls|cat|head|tail|wc|stat|file|du|df|ps|grep|egrep|fgrep|zgrep|zcat|ss|netstat|lsof|id|whoami|uptime|free)$/;
/** Programs that show things with these arguments. */
const SHOWS_WITH: Record<string, RegExp> = {
  systemctl: /^\s+(--no-pager\s+)?(status|is-active|is-enabled|is-failed|show|cat|list-\w[\w-]*)\b/,
  journalctl: /^(?!.*--(vacuum|rotate|flush|sync|relinquish|setup-keys|update-catalog))/,
  docker: /^\s+(ps|logs|inspect|port|images|stats|top|version|info)\b/,
  find: /^(?!.*\s-(delete|exec|execdir|ok|okdir|fls|fprint\w*)\b)/,
  sed: /^\s+-n\s+(\\?['"])[\d,$]+p\1(\s+[^-\s;|&]\S*)*\s*$/,
};

const SAFE_IMPORTS = new Set(["sqlite3", "json", "glob", "re", "sys", "time", "datetime", "collections", "math", "csv", "itertools", "textwrap", "hashlib"]);
/** Ways a Python script could write, run something, or hide that it does. */
const PYTHON_ACTS = /__|`|\$\(|\b(exec|eval|compile|getattr|setattr|globals|locals|vars|open|input|breakpoint|modules|os|Connection|iterdump|backup|enable_load_extension|load_extension)\b|\battach\b|\bvacuum\b/i;

/** Whether a Python script given in the command only opens SQLite databases read-only and computes. */
function readsDatabase(text: string): boolean {
  if (!/^\s+(-[IBEsSu]+\s+)*(-c\b|-['"\s]*<<)/.test(text) || PYTHON_ACTS.test(text)) return false;
  const imports = [...text.matchAll(/\bfrom\s+([\w.]+)\s+import\b|\bimport\s+([\w., \t]+)/g)].flatMap((match) => (match[1] ?? match[2] ?? "").split(",").map((name) => name.trim().split(/\s+/)[0] ?? ""));
  if (imports.some((name) => name && !SAFE_IMPORTS.has(name))) return false;
  const opened = [...text.matchAll(/\bconnect\(([^()]*)\)/g)].filter((match) => /\?mode=ro\b(?!.*mode=(?!ro\b))/.test(match[1]!) && /\buri\s*=\s*True\b/.test(match[1]!)).length;
  return opened === (text.match(/\bconnect\b/g) ?? []).length;
}

/** Whether everything a command runs with sudo only reads. True when it has no sudo. */
export function sudoOnlyReads(command: string): boolean {
  return [...command.matchAll(/\bsudo\b/g)].every((match) => {
    const run = /^(?:\s+(?:-[nEH]+|-u\s+[\w-]+|--))*\s+([\w./-]+)/.exec(command.slice(match.index + 4));
    if (!run) return false;
    const program = run[1]!.replace(/^\/(usr\/)?(local\/)?s?bin\//, "");
    const rest = command.slice(match.index + 4 + run[0].length);
    if (/^python3(\.\d+)?$/.test(program)) return readsDatabase(rest);
    // Up to the next command; what follows a pipe runs without sudo, or is looked at on its own.
    const args = /^[^;|&\n]*/.exec(rest.replace(/\s2?>\s*\/dev\/null|\s2>&1/g, " "))![0];
    if (/[>`]|\$\(/.test(args)) return false;
    return SHOWS.test(program) || (SHOWS_WITH[program]?.test(args) ?? false);
  });
}

const RECURSIVE_DELETE = /\brm\s+(-\S*r\S*f|-\S*f\S*r|--recursive\s+--force|--force\s+--recursive)\b/g;
/** One named folder or file below a temp folder, spelled out in full. */
const TEMP_ITEM = /^(\/private)?(\/tmp|\/var\/folders\/[\w+-]+\/[\w+-]+\/T)(\/[\w.@%+=:,-]+)+\/?$/;

/** Whether a path names one thing inside this computer's temp folders, spelled out in full. */
export function isTempItem(path: string): boolean {
  return TEMP_ITEM.test(path) && !path.split("/").includes("..");
}

/** Whether `systemctl`, `journalctl` and the like only show things with these arguments (joined, with a leading space). */
export function showsWith(program: string, args: string): boolean {
  return SHOWS_WITH[program]?.test(args) ?? false;
}

/** Whether every recursive delete in a command names only things in this computer's temp folders. */
export function deletesOnlyTemp(command: string): boolean {
  let safe = 0;
  let segment: string[] = [];
  const close = () => {
    const [program, ...args] = segment;
    segment = [];
    if (program !== "rm" || !`rm ${args.join(" ")}`.match(RECURSIVE_DELETE)) return;
    const paths = args.filter((arg) => !arg.startsWith("-"));
    if (paths.length > 0 && paths.every((path) => TEMP_ITEM.test(path) && !path.split("/").includes(".."))) safe += 1;
  };
  for (const word of shellWords(command)) {
    if (word === ";") close();
    else segment.push(word);
  }
  close();
  // One inside quotes (another host's shell, a script) isn't a command here, so the counts differ.
  return safe === (command.match(RECURSIVE_DELETE) ?? []).length;
}
