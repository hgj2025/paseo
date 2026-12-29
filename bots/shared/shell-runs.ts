import {
  awkEffects,
  base,
  type Command,
  dockerExecCommand,
  exact,
  findRuns,
  kubectlExecCommand,
  parse,
  readsOnly,
  sedEffects,
  sedScripts,
  shellJoin,
  subprocessCalls,
  type Word,
  wordsReadOnly,
  writesTo,
} from "./shell-read-only";
import { isTempItem } from "./command-safety";

// Commands that run, or write, something of the bot's choosing through a
// program that looks harmless: an option that names a command (`git
// --upload-pack`, `rg --pre`, `sort --compress-program`), a script language
// (sed `e`, awk `system()`), a command built at run time (`eval`, `$cmd`), or
// one run somewhere else (`docker exec`, `find -exec`). These ask the person
// even where unattended work is otherwise approved, unless what they run only
// reads.

/** Why a nested command needs the person: the rules' full check, applied to a command found inside this one. */
export type NestedReason = (command: string) => string | null;

const BUILT = "runs a command built at run time";
const NAMED = "runs a program named by a variable or command output";
const CHOSEN = "runs a command of the bot's choosing";
const IN_CONTAINER = "runs a command inside a container";

/** Variables whose value a program runs as a command, or loads as code. */
const EXEC_VARIABLE = /^(GIT_\w*(PAGER|EDITOR|ASKPASS|EXTERNAL_DIFF|PROXY_COMMAND)|GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)|PAGER|MANPAGER|EDITOR|VISUAL|SSH_ASKPASS|SUDO_ASKPASS|LESSOPEN|LESSCLOSE|BASH_ENV|ENV|PROMPT_COMMAND|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH)$/;
/** Values those variables commonly get that run nothing else. */
const PLAIN_PROGRAM = /^(cat|true|false|:|less( -[A-Za-z]+)*|more|vi|vim|nvim|nano|code( --wait)?)?$/;
/** git settings that run a command. */
const GIT_EXEC_KEYS = /^(core\.(pager|editor|fsmonitor|hookspath|sshcommand|askpass|gitproxy)|alias\.|diff\.external|sequence\.editor|gpg\.\w*program|credential\.helper|uploadpack\.|receivepack\.|.*\.(textconv|command|cmd|clean|smudge|process|driver|helper|program|tool)$)/i;
/** Paths a program word may start with when they come from the environment, not the bot. */
const KNOWN_PATH = /^\$\{?(HOME|PWD|TMPDIR|VIRTUAL_ENV|PASEO_HOME)\}?\/[^$]*$/;

/** When the command can't be parsed, these words in it still mean a run of the bot's choosing. */
const UNPARSED: readonly [RegExp, string][] = [
  [/(^|[\s;&|(`])eval\s/, BUILT],
  [/\$\{IFS\b/, BUILT],
  [/(^|[;&|\n({]\s*|\b(sudo|env|timeout|exec|command|xargs|nohup)\s+)("?(`|\$\(|\$\{?[A-Za-z_]))/, NAMED],
  [/--(upload-pack|receive-pack)\b|\bgit\b[^\n]*\s--(exec|config-env)\b|\bgit\s+(-\S+\s+)*-c\s/, CHOSEN],
  [/\brg\b[^\n]*\s--pre\b|--compress-program\b/, CHOSEN],
  [/\bfind\b[^\n]*\s-(exec|execdir|ok|okdir|delete)\b/, "runs a command on each file it finds"],
  [/\b(docker|podman|kubectl|oc)\b[^\n]*\sexec\s/, IN_CONTAINER],
  [/\bdocker\s+context\s+(use|create|update|rm|remove|import)\b/, "switches which machine docker talks to"],
  [/\bsed\b[^\n]*(['"\s;]\d*e\s|\/e\b|\/w\s)/, "runs a shell command or writes a file from sed"],
  [/\bawk\b[^\n]*\bsystem\s*\(/, "runs a shell command from awk"],
];

interface Walk {
  depth: number;
  nested: NestedReason;
  /** Scratch files this command wrote from a heredoc, so running one later checks what's in it. */
  files: Map<string, string>;
}

/** Why a command runs or writes something of the bot's choosing in a way the other checks can't see, or null. */
export function hiddenRunReason(command: string, nested: NestedReason, depth = 0): string | null {
  const commands = parse(command);
  if (!commands) {
    for (const [pattern, reason] of UNPARSED) if (pattern.test(command)) return reason;
    return null;
  }
  return walk(commands, { depth, nested, files: new Map() });
}

function walk(commands: readonly Command[], context: Walk): string | null {
  for (const command of commands) {
    const words = [...command.assigns, ...command.words, ...command.redirects.flatMap((redirect) => (redirect.target ? [redirect.target] : []))];
    for (const word of words) for (const sub of word.subs) {
      const reason = walk(sub, { ...context, files: new Map(context.files) });
      if (reason) return reason;
    }
    for (const assign of command.assigns) {
      const reason = assignmentReason(assign);
      if (reason) return reason;
    }
    let stdin: string | null = null;
    for (const redirect of command.redirects) {
      if (redirect.heredoc) stdin = redirect.heredoc.quoted || !/\$/.test(redirect.heredoc.body ?? "") ? redirect.heredoc.body : null;
      else if (redirect.op === "<<<") stdin = exact(redirect.target!) ? redirect.target!.value : null;
    }
    if (!command.words.length) continue;
    const reason = programReason(command.words, stdin, context);
    if (reason) return reason;
    // `cat > /tmp/run.sh <<'EOF'` keeps the script, for when it's run.
    if (stdin !== null && base(command.words[0]!.value) === "cat" && command.words.length === 1) {
      for (const redirect of command.redirects) if ((redirect.op === ">" || redirect.op === ">|") && isTempItem(redirect.target!.value)) context.files.set(redirect.target!.value, stdin);
    }
  }
  return null;
}

function assignmentReason(word: Word): string | null {
  const [, name, value] = /^([A-Za-z_]\w*)\+?=(.*)$/s.exec(word.value) ?? [];
  if (!name || !EXEC_VARIABLE.test(name)) return null;
  if (/^(LD_|DYLD_)/.test(name)) return value ? CHOSEN : null;
  return exact(word) && PLAIN_PROGRAM.test(value!) ? null : CHOSEN;
}

function programWordKnown(word: Word): boolean {
  return exact(word) || (!word.splits && !word.subs.length && KNOWN_PATH.test(word.value));
}

/** Options of programs that run the next word as a command, and which of them take a value. */
const WRAPPERS: Record<string, RegExp | null> = {
  sudo: /^-[ugChpDrtTUR]$|^--(user|group|chdir|host|prompt|role|type|other-user)$/,
  doas: /^-[uC]$/,
  timeout: /^-[sk]$|^--(signal|kill-after)$/,
  nice: /^-n$|^--adjustment$/,
  env: /^-[uP]$|^--unset$/,
  stdbuf: /^-[ioe]$/,
  xargs: /^-[IJLnPdsEa]$|^--(max-args|max-procs|delimiter|arg-file|replace|max-lines|max-chars|eof)$/,
  nohup: null,
  command: null,
  builtin: null,
  exec: /^-a$/,
  time: null,
  caffeinate: /^-[tw]$/,
  ionice: /^-[cnp]$/,
  chrt: null,
  taskset: null,
};

function programReason(words: readonly Word[], stdin: string | null, context: Walk): string | null {
  const [programWord, ...args] = words;
  if (!programWord) return null;
  if (!programWordKnown(programWord)) return NAMED;
  const program = base(programWord.value);
  const values = args.map((arg) => arg.value);
  const nested = (command: string) => (context.depth >= 4 ? "runs a command nested too deep to read" : context.nested(command));

  if (program in WRAPPERS) {
    const valueOption = WRAPPERS[program];
    let i = 0;
    while (i < args.length) {
      const value = values[i]!;
      if (value === "--") { i++; break; }
      if (program === "env" && /^-S|^--split-string/.test(value)) return args.slice(i).every(exact) && readsOnly(values.slice(i + 1).join(" ")) ? null : BUILT;
      if (program === "env" && /^[A-Za-z_]\w*=/.test(value)) {
        const reason = assignmentReason(args[i]!);
        if (reason) return reason;
        i++;
        continue;
      }
      if (program === "timeout" && /^\d+(\.\d+)?[smhd]?$/.test(value)) { i++; continue; }
      if (program === "nice" && /^-\d+$/.test(value)) { i++; continue; }
      if (!value.startsWith("-")) break;
      i += valueOption?.test(value) ? 2 : 1;
    }
    if (program === "command" && (values[0] === "-v" || values[0] === "-V")) return null;
    return i < args.length ? programReason(args.slice(i), stdin, context) : null;
  }

  switch (program) {
    case "eval":
      return args.every(exact) && readsOnly(values.join(" "), context.depth + 1) ? null : BUILT;
    case "source": case ".": {
      const file = args[0] && exact(args[0]) ? context.files.get(values[0]!) : undefined;
      return file === undefined ? null : nested(file);
    }
    case "bash": case "sh": case "zsh": case "dash": case "ksh": {
      const flag = values.findIndex((value) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(value));
      if (flag >= 0) {
        const code = args[flag + 1];
        return code && exact(code) ? nested(code.value) : BUILT;
      }
      const file = values.find((value) => !value.startsWith("-"));
      if (file !== undefined) {
        const written = context.files.get(file);
        return written === undefined ? null : nested(written);
      }
      return stdin === null ? null : nested(stdin);
    }
    case "watch": {
      let i = 0;
      while (i < args.length && values[i]!.startsWith("-")) i += /^-[nq]$|^--(interval|chgexit)$/.test(values[i]!) ? 2 : 1;
      const inner = args.slice(i);
      return inner.every(exact) && readsOnly(values.slice(i).join(" "), context.depth + 1) ? null : "runs a command repeatedly";
    }
    case "parallel":
      return "runs commands in parallel";
    case "git":
      return gitReason(args);
    case "rg":
      return values.some((value) => /^--pre(-glob)?(=|$)/.test(value)) ? "runs a program on every file it searches" : null;
    case "sed": case "gsed":
      return sedReason(args);
    case "awk": case "gawk": case "mawk": case "nawk":
      return awkReason(args);
    case "sort":
      if (values.some((value) => value.startsWith("--compress-program"))) return CHOSEN;
      return outputs(values, /^-[a-zA-Z]*o(.*)$/, "--output").every(writesTo) ? null : "writes to a file of the bot's choosing";
    case "tree":
      return outputs(values, /^-o(.*)$/, null).every(writesTo) ? null : "writes to a file of the bot's choosing";
    case "date":
      return dateReason(values);
    case "find":
      return findReason(args, context);
    case "docker": case "podman": case "docker-compose": {
      const context_ = program === "docker" && values[0] === "context" ? values[1] : undefined;
      if (context_ && /^(use|create|update|rm|remove|import)$/.test(context_)) return "switches which machine docker talks to";
      const inner = dockerExecCommand(program, args);
      if (inner) return wordsReadOnly(inner, context.depth + 1) ? null : IN_CONTAINER;
      return /^(exec)$/.test(values[0] ?? "") || (values[1] === "exec" && /^(container|compose)$/.test(values[0] ?? "")) ? IN_CONTAINER : null;
    }
    case "kubectl": case "oc": {
      if (values.includes("exec")) {
        const inner = kubectlExecCommand(args);
        return inner && wordsReadOnly(inner, context.depth + 1) ? null : IN_CONTAINER;
      }
      const config = values.indexOf("config");
      return config >= 0 && /^(use-context|use|set-context|set-cluster|set-credentials)$/.test(values[config + 1] ?? "") ? "switches which cluster kubectl talks to" : null;
    }
    default:
      if (/^python(3(\.\d+)?)?$/.test(program)) return pythonReason(args, stdin, context);
      return null;
  }
}

/** The files an option writes to: `-oFILE`, `-o FILE`, `--output=FILE`, `--output FILE`. */
function outputs(values: readonly string[], short: RegExp, long: string | null): string[] {
  const found: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (long && value.startsWith(`${long}=`)) found.push(value.slice(long.length + 1));
    else if (long && value === long) found.push(values[++i] ?? "");
    else if (!value.startsWith("--")) {
      const match = short.exec(value);
      if (match) found.push(match[1] || (values[++i] ?? ""));
    }
  }
  return found;
}

function gitReason(args: readonly Word[]): string | null {
  const values = args.map((arg) => arg.value);
  let i = 0;
  while (i < values.length && values[i]!.startsWith("-")) {
    const value = values[i]!;
    if (value === "-c" || /^-c./.test(value) || value.startsWith("--config-env") || value.startsWith("--exec-path=")) return CHOSEN;
    i += /^(-C|--git-dir|--work-tree|--namespace|--super-prefix)$/.test(value) ? 2 : 1;
  }
  const sub = values[i];
  const rest = values.slice(i + 1);
  if (rest.some((value) => /^--(upload-pack|receive-pack|exec)(=|$)/.test(value))) return CHOSEN;
  if ((sub === "ls-remote" || sub === "clone" || sub === "archive") && rest.includes("-u")) return CHOSEN;
  if (sub === "rebase" && rest.some((value) => value === "-x" || /^-[a-zA-Z]*x$/.test(value))) return CHOSEN;
  if (sub === "clone" && rest.some((value) => value === "-c" || value.startsWith("--config"))) return CHOSEN;
  if (sub === "grep" && rest.some((value) => value === "-O" || value.startsWith("--open-files-in-pager"))) return CHOSEN;
  if (sub === "config" && !rest.some((value) => /^(--get|--get-all|--get-regexp|--list|-l|get|list)$/.test(value)) && rest.some((value) => GIT_EXEC_KEYS.test(value))) return "sets git to run a command of the bot's choosing";
  if (!outputs(rest, /(?!)/, "--output").every(writesTo)) return "writes to a file of the bot's choosing";
  return null;
}

function sedReason(args: readonly Word[]): string | null {
  const parsed = sedScripts(args.map((arg) => arg.value));
  if (!parsed) return null;
  for (const script of parsed.scripts) {
    const word = args[script.index];
    if (!word || !exact(word)) continue;
    const effects = sedEffects(script.text);
    if (!effects) return "runs a sed script this can't read";
    if (effects.runs) return "runs a shell command from sed";
    if (!effects.writes.every(writesTo)) return "writes to a file from sed";
  }
  return null;
}

function awkReason(args: readonly Word[]): string | null {
  let i = 0;
  while (i < args.length) {
    const value = args[i]!.value;
    if (value === "--") { i++; break; }
    if (value === "-f" || value.startsWith("--file")) return null;
    if (/^-[Fv]$/.test(value)) { i += 2; continue; }
    if (!value.startsWith("-")) break;
    i++;
  }
  const program = args[i];
  if (!program || !exact(program)) return null;
  const effects = awkEffects(program.value);
  if (effects.runs) return "runs a shell command from awk";
  return effects.writes.every(writesTo) ? null : "writes to a file from awk";
}

function dateReason(values: readonly string[]): string | null {
  if (values.some((value) => /^-[a-zA-Z]*s/.test(value) || value.startsWith("--set"))) return "changes the system clock";
  // A plain date argument sets the clock, unless -j (BSD) only parses it.
  if (values.some((value) => /^-[a-zA-Z]*j/.test(value))) return null;
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (/^-[drfvzI]$/.test(value)) { i++; continue; }
    if (!value.startsWith("-") && !value.startsWith("+")) return "changes the system clock";
  }
  return null;
}

function findReason(args: readonly Word[], context: Walk): string | null {
  for (const run of findRuns(args)) if (!run.words || !wordsReadOnly(run.words, context.depth + 1)) return "runs a command on each file it finds";
  const values = args.map((arg) => arg.value);
  if (values.includes("-delete")) {
    const firstTest = values.findIndex((value) => /^[-(!]/.test(value));
    const starts = values.slice(0, firstTest < 0 ? values.length : firstTest);
    if (!starts.length || !starts.every(isTempItem)) return "deletes every file it finds";
  }
  for (let i = 0; i < values.length; i++) {
    if (!/^-(fprint|fprint0|fprintf|fls)$/.test(values[i]!)) continue;
    if (!writesTo(values[i + 1] ?? "")) return "writes to a file of the bot's choosing";
  }
  return null;
}

function pythonReason(args: readonly Word[], stdin: string | null, context: Walk): string | null {
  const values = args.map((arg) => arg.value);
  const flag = values.indexOf("-c");
  const script = flag >= 0 ? (args[flag + 1] && exact(args[flag + 1]!) ? values[flag + 1]! : null)
    : values.some((value) => !value.startsWith("-") && value !== "-") ? (context.files.get(values.find((value) => !value.startsWith("-"))!) ?? null)
      : stdin;
  if (script === null) return null;
  // A command the script runs from a plain argv list gets the same checks as one typed here.
  for (const call of subprocessCalls(script)) {
    if (!call.argv?.length) continue;
    const reason = context.nested(shellJoin(call.argv));
    if (reason) return reason;
  }
  return null;
}
