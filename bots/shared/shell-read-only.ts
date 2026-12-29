import { isTempItem, showsWith } from "./command-safety";

// Whether a shell command only reads. It parses the command the way bash
// does (quotes, escapes, comments, heredocs, command substitution) and
// approves only what it fully understands; anything else counts as not
// read-only, which leaves it to the other rules or the person.
//
// The same check follows a command onto another machine: ssh joins its
// words with spaces and the remote shell parses that string again, so the
// remote command is rebuilt the same way and checked as a script. Scripts
// fed on stdin (`ssh host bash -s <<EOF`, `python3 - <<PY`) are checked too.
//
// Writes to named items in the temp folders count as scratch, not changes.

class Unsafe extends Error {}

interface Word {
  /** The value after quote removal; expansions are kept as written. */
  value: string;
  /** No expansion, glob or substitution outside single quotes: the value is exactly what the program gets. */
  literal: boolean;
  /** An expansion outside double quotes, which can split into more words. */
  splits: boolean;
  /** The first character, when it comes from literal text. */
  first: string | null;
  /** The variable a word starts with, when it's expanded inside double quotes. */
  startVar: string | null;
  /** Any quote character in the word (heredoc delimiters). */
  quoted: boolean;
  subs: Command[][];
}

interface Stdin {
  /** The text, or null when it comes from a pipe or a file. */
  text: string | null;
  /** An unquoted heredoc: `$` in it is expanded first. */
  expands: boolean;
}

interface Redirect {
  op: string;
  target: Word | null;
  heredoc?: { delimiter: string; strip: boolean; quoted: boolean; body: string | null };
}

interface Command {
  assigns: Word[];
  words: Word[];
  redirects: Redirect[];
  piped: boolean;
}

const MAX_DEPTH = 4;
const MAX_LENGTH = 64_000;

class Parser {
  private pos = 0;
  private pending: Redirect[] = [];

  constructor(private readonly text: string) {}

  parse(): Command[] {
    const commands = this.list(false);
    if (this.pending.length) this.readHeredocs();
    if (this.pending.some((redirect) => redirect.heredoc?.body === null)) throw new Unsafe();
    return commands;
  }

  private peek(offset = 0): string {
    return this.text[this.pos + offset] ?? "";
  }

  /** Commands up to the end, or up to the `)` closing a `$(`. */
  private list(inSubstitution: boolean): Command[] {
    const commands: Command[] = [];
    let current: Command = { assigns: [], words: [], redirects: [], piped: false };
    let piped = false;
    let groups = 0;
    const finish = (nextPiped: boolean) => {
      if (current.words.length || current.assigns.length || current.redirects.length) commands.push(current);
      else if (nextPiped) throw new Unsafe();
      piped = nextPiped;
      current = { assigns: [], words: [], redirects: [], piped };
    };
    for (;;) {
      const ch = this.peek();
      if (ch === "") {
        if (inSubstitution || groups) throw new Unsafe();
        finish(false);
        return commands;
      }
      if (ch === " " || ch === "\t" || ch === "\r") { this.pos++; continue; }
      if (ch === "\\" && this.peek(1) === "\n") { this.pos += 2; continue; }
      if (ch === "#") { while (this.peek() && this.peek() !== "\n") this.pos++; continue; }
      if (ch === "\n") { this.pos++; finish(false); this.readHeredocs(); continue; }
      if (ch === ";") {
        if (this.peek(1) === ";" || this.peek(1) === "&") throw new Unsafe();
        this.pos++; finish(false); continue;
      }
      if (ch === "&") {
        if (this.peek(1) === "&") { this.pos += 2; finish(false); continue; }
        if (this.peek(1) !== ">") throw new Unsafe();
      }
      if (ch === "|") {
        if (this.peek(1) === "|") { this.pos += 2; finish(false); continue; }
        this.pos += this.peek(1) === "&" ? 2 : 1;
        finish(true);
        continue;
      }
      if (ch === "(") {
        if (current.words.length || current.assigns.length) throw new Unsafe();
        this.pos++; groups++; continue;
      }
      if (ch === ")") {
        this.pos++;
        if (groups) { groups--; finish(false); continue; }
        if (!inSubstitution) throw new Unsafe();
        finish(false);
        return commands;
      }
      const redirect = this.redirect();
      if (redirect) { current.redirects.push(redirect); continue; }
      const word = this.word();
      if (!current.words.length) {
        // Reserved words only matter where a command starts; the commands inside them are checked one by one.
        if (word.literal && /^(if|then|elif|else|fi|do|done|while|until|\{|\}|!|time)$/.test(word.value) && !current.assigns.length) continue;
        if (word.literal && /^(case|esac|function|select|coproc)$/.test(word.value)) throw new Unsafe();
        const assign = /^[A-Za-z_][A-Za-z0-9_]*\+?=/.exec(word.value);
        if (assign && !word.value.slice(0, assign[0].length).includes("$")) { current.assigns.push(word); continue; }
      }
      current.words.push(word);
    }
  }

  private redirect(): Redirect | null {
    const match = /^(\d*)(<<<|<<-|<<|<>|<&|<|>>|>&|>\||>|&>>|&>)/.exec(this.text.slice(this.pos, this.pos + 6));
    if (!match) return null;
    // A digit run is only a file descriptor when the operator follows straight away.
    this.pos += match[0].length;
    const op = match[2]!;
    if (this.peek() === "(") throw new Unsafe();
    while (this.peek() === " " || this.peek() === "\t") this.pos++;
    if (op === "<<" || op === "<<-") {
      const delimiter = this.word();
      if (delimiter.subs.length || /[$`]/.test(delimiter.value)) throw new Unsafe();
      const redirect: Redirect = { op, target: null, heredoc: { delimiter: delimiter.value, strip: op === "<<-", quoted: delimiter.quoted, body: null } };
      this.pending.push(redirect);
      return redirect;
    }
    const target = this.word();
    if (!target.value && !target.quoted) throw new Unsafe();
    return { op, target };
  }

  private readHeredocs(): void {
    for (const redirect of this.pending) {
      const heredoc = redirect.heredoc!;
      const lines: string[] = [];
      while (this.pos < this.text.length) {
        const end = this.text.indexOf("\n", this.pos);
        const line = this.text.slice(this.pos, end < 0 ? undefined : end);
        this.pos = end < 0 ? this.text.length : end + 1;
        const compared = heredoc.strip ? line.replace(/^\t+/, "") : line;
        if (compared === heredoc.delimiter) break;
        lines.push(compared);
      }
      // bash reads to the end of the input when the delimiter never comes; so does this.
      heredoc.body = lines.join("\n");
      if (!heredoc.quoted && /`|\$\(/.test(heredoc.body)) throw new Unsafe();
    }
    this.pending = [];
  }

  private word(): Word {
    const word: Word = { value: "", literal: true, splits: false, first: null, startVar: null, quoted: false, subs: [] };
    let started = false;
    const literalChar = (ch: string) => {
      if (!started && word.first === null && word.startVar === null) word.first = ch;
      word.value += ch;
      started = true;
    };
    while (this.pos < this.text.length) {
      const ch = this.peek();
      if (/[\s;&|()<>]/.test(ch)) break;
      if (ch === "\\") {
        if (this.peek(1) === "\n") { this.pos += 2; continue; }
        if (this.pos + 1 >= this.text.length) throw new Unsafe();
        literalChar(this.peek(1));
        this.pos += 2;
        continue;
      }
      if (ch === "'") {
        const end = this.text.indexOf("'", this.pos + 1);
        if (end < 0) throw new Unsafe();
        const content = this.text.slice(this.pos + 1, end);
        word.quoted = true;
        if (content) { if (!started) word.first = content[0]!; word.value += content; }
        started = true;
        this.pos = end + 1;
        continue;
      }
      if (ch === '"') { this.double(word, started); started = true; continue; }
      if (ch === "`") throw new Unsafe();
      if (ch === "$") { this.dollar(word, false, started); started = true; continue; }
      const rest = this.text.slice(this.pos, this.pos + 4_096);
      // Globs, brace lists and `~` are expanded here before the program gets them.
      if (ch === "*" || ch === "?" || (ch === "[" && /^\[[^\s\]]*\]/.test(rest)) || (ch === "{" && /^\{[^}\s]*(,|\.\.)[^}\s]*\}/.test(rest))) {
        word.literal = false;
        word.splits = true;
      }
      // `~` becomes one word, the home folder.
      if (ch === "~" && !started) word.literal = false;
      literalChar(ch);
      this.pos++;
    }
    return word;
  }

  private double(word: Word, started: boolean): void {
    this.pos++;
    word.quoted = true;
    let first = !started;
    for (;;) {
      const ch = this.peek();
      if (ch === "") throw new Unsafe();
      if (ch === '"') { this.pos++; return; }
      if (ch === "`") throw new Unsafe();
      if (ch === "\\") {
        const next = this.peek(1);
        // Inside double quotes a backslash only escapes these; elsewhere it stays.
        if (next === "\n") { this.pos += 2; continue; }
        const kept = /[$`"\\]/.test(next) ? next : `\\${next}`;
        if (first) word.first = kept[0]!;
        word.value += kept;
        first = false;
        this.pos += 2;
        continue;
      }
      if (ch === "$") { this.dollar(word, true, !first); first = false; continue; }
      if (first) word.first = ch;
      word.value += ch;
      first = false;
      this.pos++;
    }
  }

  private dollar(word: Word, inDouble: boolean, started: boolean): void {
    const next = this.peek(1);
    const expanded = (text: string, variable: string | null) => {
      word.value += text;
      word.literal = false;
      if (!inDouble) word.splits = true;
      if (!started && inDouble && variable) word.startVar = variable;
    };
    if (next === "(") {
      if (this.peek(2) === "(") throw new Unsafe();
      this.pos += 2;
      word.subs.push(this.list(true));
      expanded("$(…)", null);
      return;
    }
    if (next === "{") {
      const end = this.text.indexOf("}", this.pos + 2);
      if (end < 0) throw new Unsafe();
      const inner = this.text.slice(this.pos + 2, end);
      if (/[`{]|\$\(/.test(inner)) throw new Unsafe();
      this.pos = end + 1;
      expanded(`\${${inner}}`, /^[A-Za-z_][A-Za-z0-9_]*/.exec(inner)?.[0] ?? null);
      return;
    }
    if ((next === "'" || next === '"') && !inDouble) throw new Unsafe();
    const name = /^([A-Za-z_][A-Za-z0-9_]*|[0-9?#@*!$-])/.exec(this.text.slice(this.pos + 1));
    if (name) {
      this.pos += 1 + name[0].length;
      expanded(`$${name[0]}`, /^[A-Za-z_]/.test(name[0]) ? name[0] : null);
      return;
    }
    if (!started && word.first === null) word.first = "$";
    word.value += "$";
    this.pos++;
  }
}

function parse(text: string): Command[] | null {
  if (!text.trim() || text.length > MAX_LENGTH) return null;
  try {
    return new Parser(text).parse();
  } catch (error) {
    if (error instanceof Unsafe) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// What a command does.

/** Variables whose value runs a program or changes how one runs. */
const RUNS_VARIABLE = /^(GIT_SSH(_COMMAND)?|GIT_\w*(EDITOR|PAGER|ASKPASS|EXEC_PATH|EXTERNAL_DIFF|CONFIG\w*|DIR|WORK_TREE|PROXY_COMMAND)|SSH_ASKPASS|PAGER|LESSOPEN|LESSCLOSE|EDITOR|VISUAL|BROWSER|LD_\w+|DYLD_\w+|BASH_ENV|ENV|PROMPT_COMMAND|SHELLOPTS|PATH|PYTHON\w*|NODE_OPTIONS|PERL5\w*|RUBY\w*|\w*_COMMAND|DOCKER_HOST|DOCKER_CONTEXT|DOCKER_CONFIG)$/;

/** Programs whose arguments can't make them write or run anything. */
const ANY_ARGS = new Set([
  "cat", "ls", "head", "tail", "wc", "cut", "tr", "pwd", "basename", "dirname", "realpath", "readlink", "stat", "file",
  "du", "df", "uname", "which", "echo", "printf", "grep", "egrep", "fgrep", "zgrep", "zcat", "jq", "nl", "rev", "paste",
  "comm", "ps", "id", "whoami", "uptime", "free", "nproc", "test", "[", "[[", "]]", "true", "false", ":", "sleep", "md5sum",
  "sha1sum", "sha256sum", "shasum", "md5", "column", "fold", "tac", "strings", "od", "hexdump", "ss", "netstat", "lsof",
  "getent", "type", "wait", "shift", "exit", "return", "unset", "set", "read", "cd", "pushd", "popd", "local", "seq",
  "expr", "printenv", "groups", "last", "w", "who", "vm_stat", "sw_vers", "arch", "locale",
]);

const GIT_READ_ONLY = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "ls-remote", "describe", "shortlog", "blame",
  "branch", "tag", "remote", "fetch", "for-each-ref", "show-ref", "rev-list", "merge-base", "cat-file", "name-rev",
  "diff-tree", "symbolic-ref", "check-ignore", "count-objects", "grep", "reflog", "worktree", "stash", "config", "help", "version",
]);
const GIT_BRANCH_WRITES = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy", "--force", "--set-upstream-to", "--unset-upstream", "--edit-description"]);
const GIT_FETCH_WRITES = new Set(["-f", "--force", "-p", "--prune", "--prune-tags", "--update-head-ok", "--write-fetch-head", "--upload-pack"]);

const DOCKER_READS = new Set(["ps", "logs", "inspect", "stats", "images", "version", "info", "top", "port", "history", "events", "diff"]);
const DOCKER_GROUP_READS: Record<string, Set<string>> = {
  container: new Set(["ls", "ps", "list", "inspect", "logs", "stats", "top", "port", "diff"]),
  image: new Set(["ls", "list", "inspect", "history"]),
  network: new Set(["ls", "list", "inspect"]),
  volume: new Set(["ls", "list", "inspect"]),
  system: new Set(["df", "info", "events"]),
  context: new Set(["ls", "list", "inspect", "show"]),
  compose: new Set(["ps", "logs", "config", "images", "top", "version", "ls"]),
};

const SAFE_PYTHON_IMPORTS = new Set([
  "sqlite3", "json", "glob", "re", "sys", "time", "datetime", "collections", "math", "csv", "itertools", "textwrap", "hashlib",
  "statistics", "base64", "functools", "operator", "string", "decimal", "fractions", "pprint", "typing", "dataclasses", "enum",
  "bisect", "heapq", "random", "ipaddress", "struct", "binascii", "uuid", "html", "urllib", "urllib.request", "urllib.parse",
  "urllib.error", "zoneinfo", "calendar", "difflib", "fnmatch", "unicodedata", "copy", "numbers", "shlex",
]);
/** What a Python script could use to write, run something, or hide that it does. */
const PYTHON_ACTS = /\b(exec|eval|(?<!re\.)compile|getattr|setattr|delattr|globals|locals|vars|input|breakpoint|__import__|importlib|subprocess|system|popen|spawn\w*|fork|unlink|rmdir|rename|chmod|chown|truncate|write_text|write_bytes|mkdir|makedirs|shutil|socket|ctypes|pickle|marshal|modules|Connection|iterdump|backup|enable_load_extension|load_extension|urlretrieve|build_opener|install_opener|HTTPHandler)\b|\b(attach|ATTACH|vacuum|VACUUM)\b|\bos\s*\.|\.\s*os\b|\.\s*(data|method)\s*=(?!=)/;
const SAFE_DUNDERS = new Set(["__name__", "__main__", "__doc__", "__len__", "__repr__", "__str__"]);

interface Context {
  depth: number;
  /** What a command reads when nothing else is given: the script fed to `bash -s` or `ssh`. */
  stdin: Stdin | null;
  /** Variables set in this script to a value that can't start with "-". */
  safeVars: Set<string>;
  /** Scratch files this command wrote from a heredoc, so running one later checks what's in it. */
  files: Map<string, string>;
}

function base(value: string): string {
  return value.slice(value.lastIndexOf("/") + 1);
}

/** A word a program gets as-is, or one that can't turn into an option or more words. */
function argSafe(word: Word, context: Context): boolean {
  if (word.literal) return true;
  if (word.splits) return false;
  if (word.first !== null) return word.first !== "-";
  return word.startVar !== null && context.safeVars.has(word.startVar);
}

/** Words the remote shell gets exactly, so they can be read again as a command. */
function exact(word: Word): boolean {
  return word.literal && !word.subs.length;
}

function writesTo(path: string): boolean {
  return path === "/dev/null" || path === "/dev/stdout" || path === "/dev/stderr" || path === "-" || isTempItem(path);
}

function pythonReads(script: string): boolean {
  if (script.length > MAX_LENGTH || PYTHON_ACTS.test(script)) return false;
  for (const dunder of script.match(/__\w+__/g) ?? []) if (!SAFE_DUNDERS.has(dunder)) return false;
  const imports = [...script.matchAll(/^\s*from\s+([\w.]+)\s+import\b|^\s*import\s+([\w., \t]+)/gm)].flatMap((match) =>
    match[1] ? [match[1]] : (match[2] ?? "").split(",").map((name) => name.trim().split(/\s+/)[0] ?? ""));
  if (imports.some((name) => name && !SAFE_PYTHON_IMPORTS.has(name))) return false;
  // Every database is opened read-only.
  // Counted by name, so `c = sqlite3.connect` can't be called later without mode=ro.
  const connects = script.match(/\bconnect\b/g)?.length ?? 0;
  const readOnly = [...script.matchAll(/\bconnect\s*\(([^()]*)\)/g)].filter((match) => /\?(.*&)?mode=ro\b/.test(match[1]!) && /\buri\s*=\s*True\b/.test(match[1]!)).length;
  if (connects !== readOnly) return false;
  // Files are opened for reading only.
  for (const call of callArguments(script, "open")) {
    if (call === null) return false;
    const [, mode, ...rest] = call;
    if (mode !== undefined && !/^(['"])[rbtU]*\1$/.test(mode) && !/^(encoding|errors|newline)\s*=/.test(mode)) return false;
    if (rest.some((arg) => !/^(encoding|errors|newline)\s*=/.test(arg))) return false;
  }
  // Web requests only fetch.
  if (/\burllib\b/.test(script)) {
    for (const call of callArguments(script, "Request")) if (call === null || call.slice(1).some((arg) => !/^headers\s*=/.test(arg))) return false;
    for (const call of callArguments(script, "urlopen")) if (call === null || call.slice(1).some((arg) => !/^(timeout|context)\s*=/.test(arg))) return false;
  }
  return true;
}

/** The arguments of every call to `name(`, split at top-level commas; null for a call this can't read. */
function callArguments(script: string, name: string): (string[] | null)[] {
  const calls: (string[] | null)[] = [];
  for (const match of script.matchAll(new RegExp(`\\b${name}\\s*\\(`, "g"))) {
    let depth = 0;
    let quote: string | null = null;
    let current = "";
    const args: string[] = [];
    let ok = false;
    for (let i = match.index + match[0].length; i < script.length; i++) {
      const ch = script[i]!;
      if (quote) {
        current += ch;
        if (ch === "\\") { current += script[++i] ?? ""; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; current += ch; continue; }
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0) { args.push(current.trim()); ok = true; break; }
        depth--;
      }
      if (ch === "," && depth === 0) { args.push(current.trim()); current = ""; continue; }
      current += ch;
    }
    calls.push(ok ? args.filter(Boolean) : null);
  }
  return calls;
}

/** SQL for the sqlite3 shell that only reads: no ATTACH, and only dot commands that show things. */
function sqliteReads(sql: string): boolean {
  if (/\battach\b|\bvacuum\b|\bload_extension\b/i.test(sql)) return false;
  return sql.split("\n").every((line) => {
    const dot = /^\s*\.(\w+)/.exec(line);
    return !dot || /^(tables|schema|headers|header|mode|indexes|indices|width|timeout|quit|exit|databases|fullschema|show|stats|separator|nullvalue|print|dump|count)$/.test(dot[1]!);
  });
}

function scriptText(stdin: Stdin | null): string | null {
  if (!stdin || stdin.text === null) return null;
  return stdin.expands && /\$/.test(stdin.text) ? null : stdin.text;
}

export function readsOnly(command: string, depth = 0, stdin: Stdin | null = null): boolean {
  if (depth > MAX_DEPTH) return false;
  const commands = parse(command);
  if (!commands) return false;
  const context: Context = { depth, stdin, safeVars: new Set(), files: new Map() };
  try {
    for (const entry of commands) checkCommand(entry, context);
    return true;
  } catch (error) {
    if (error instanceof Unsafe) return false;
    throw error;
  }
}

function checkSubs(words: readonly Word[], context: Context): void {
  for (const word of words) for (const sub of word.subs) for (const entry of sub) checkCommand(entry, { ...context, stdin: null, safeVars: new Set(context.safeVars), files: new Map(context.files) });
}

function checkCommand(command: Command, context: Context): void {
  checkSubs([...command.assigns, ...command.words, ...command.redirects.flatMap((redirect) => (redirect.target ? [redirect.target] : []))], context);
  let stdin: Stdin | null = command.piped ? { text: null, expands: false } : context.stdin;
  for (const redirect of command.redirects) {
    if (redirect.heredoc) stdin = { text: redirect.heredoc.body, expands: !redirect.heredoc.quoted };
    else if (redirect.op === "<<<") stdin = { text: exact(redirect.target!) ? `${redirect.target!.value}\n` : null, expands: false };
    else if (redirect.op === "<" || redirect.op === "<&") stdin = { text: null, expands: false };
    else if (redirect.op === ">&" && /^(\d+|-)$/.test(redirect.target!.value)) continue;
    else if (redirect.op === "<>" || !redirect.target!.literal || !writesTo(redirect.target!.value)) throw new Unsafe();
  }
  for (const assign of command.assigns) {
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(assign.value)![0];
    if (RUNS_VARIABLE.test(name)) throw new Unsafe();
    if (command.words.length) continue;
    // Remember which variables can't start with "-", so "$URL" or "${BASE}/x" can be passed on safely.
    const value = assign.value.slice(name.length).replace(/^\+?=/, "");
    const from = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)(\}|:-[^-$]|$)/.exec(value)?.[1];
    if ((value && !/^[-$]/.test(value)) || (from && context.safeVars.has(from))) context.safeVars.add(name);
    else context.safeVars.delete(name);
  }
  if (!command.words.length) return;
  checkProgram(command.words, stdin, context);
  // `cat > /tmp/check.py <<'EOF'` keeps the script, for when it's run.
  const program = base(command.words[0]!.value);
  const script = scriptText(stdin);
  if (script === null) return;
  const targets = program === "cat" && command.words.length === 1 ? command.redirects.filter((redirect) => redirect.op === ">" || redirect.op === ">|").map((redirect) => redirect.target!.value)
    : program === "tee" ? command.words.slice(1).filter((word) => !word.value.startsWith("-")).map((word) => word.value) : [];
  for (const target of targets) if (isTempItem(target)) context.files.set(target, script);
}

function checkProgram(words: readonly Word[], stdin: Stdin | null, context: Context): void {
  const [programWord, ...args] = words;
  if (!programWord || !exact(programWord)) throw new Unsafe();
  const program = base(programWord.value);
  const values = args.map((arg) => arg.value);
  const allSafe = () => { if (!args.every((arg) => argSafe(arg, context))) throw new Unsafe(); };
  const allExact = () => { if (!args.every(exact)) throw new Unsafe(); };
  const rest = (from: number) => { if (from >= args.length) throw new Unsafe(); checkProgram(args.slice(from), stdin, context); };

  if (program === "env" && !args.some((arg) => !arg.value.startsWith("-") && !/^[A-Za-z_]\w*=/.test(arg.value))) return;
  if (program === "hostname" && args.length === 0) return;
  if (ANY_ARGS.has(program)) {
    if (program === "printf" && values[0] === "-v" && args[1] && !/^[A-Za-z_]\w*$/.test(values[1]!)) throw new Unsafe();
    return;
  }
  switch (program) {
    case "for":
      if (!args[0] || !/^[A-Za-z_]\w*$/.test(values[0]!) || (args[1] && values[1] !== "in")) throw new Unsafe();
      return;
    case "export": case "declare": case "typeset": case "readonly": {
      for (const arg of args) {
        if (/^-[a-zA-Z]+$/.test(arg.value)) { if (/f/.test(arg.value)) throw new Unsafe(); continue; }
        const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(arg.value)?.[0];
        if (!name || RUNS_VARIABLE.test(name)) throw new Unsafe();
      }
      return;
    }
    case "command": case "builtin":
      if (values[0] === "-v" || values[0] === "-V") return;
      return rest(0);
    case "timeout": case "nice": case "time": case "stdbuf": {
      let i = 0;
      while (i < args.length && (/^-/.test(values[i]!) || (program === "timeout" && /^\d+(\.\d+)?[smhd]?$/.test(values[i]!)) || (program === "nice" && /^-?\d+$/.test(values[i]!)))) {
        if (program === "nice" && values[i] === "-n") i++;
        if (program === "timeout" && (values[i] === "-s" || values[i] === "-k" || values[i] === "--signal" || values[i] === "--kill-after")) i++;
        i++;
      }
      if (!args.slice(0, i).every(exact)) throw new Unsafe();
      return rest(i);
    }
    case "env": {
      let i = 0;
      while (i < args.length && (values[i]!.startsWith("-") || /^[A-Za-z_]\w*=/.test(values[i]!))) {
        if (values[i] === "-S" || values[i]!.startsWith("--split-string") || values[i] === "-C" || values[i] === "--chdir") throw new Unsafe();
        if (values[i] === "-u" || values[i] === "--unset") i++;
        const name = /^([A-Za-z_]\w*)=/.exec(values[i] ?? "")?.[1];
        if (name && RUNS_VARIABLE.test(name)) throw new Unsafe();
        i++;
      }
      return rest(i);
    }
    case "sudo": {
      let i = 0;
      while (i < args.length) {
        const value = values[i]!;
        if (value === "--") { i++; break; }
        if (!value.startsWith("-")) break;
        if (/^-[nEHPSkB]+$/.test(value)) { i++; continue; }
        if (value === "-u" || value === "-g" || value === "-C" || value === "-h" || value === "-p" || value === "-D") { i += 2; continue; }
        if (/^--(non-interactive|preserve-env|set-home)$/.test(value) || /^--(user|group)=/.test(value)) { i++; continue; }
        throw new Unsafe();
      }
      if (!args.slice(0, i).every(exact)) throw new Unsafe();
      return rest(i);
    }
    case "xargs": {
      let i = 0;
      while (i < args.length) {
        const value = values[i]!;
        if (value === "--") { i++; break; }
        if (/^-[nPLIJdsEa]$/.test(value)) { i += 2; continue; }
        if (value.startsWith("-")) { i++; continue; }
        break;
      }
      const target = args[i];
      // Input lines become arguments, so only programs no argument can turn into a writer.
      if (!target || !exact(target) || !ANY_ARGS.has(base(target.value))) throw new Unsafe();
      return;
    }
    case "sort":
      if (values.some((value) => /^-[^-]*o|^--output/.test(value))) throw new Unsafe();
      return allSafe();
    case "uniq":
      if (values.filter((value) => !value.startsWith("-")).length > 1) throw new Unsafe();
      return allSafe();
    case "tree": case "diff": case "rg":
      if (values.some((value) => /^-o$|^--output|^--pre\b/.test(value))) throw new Unsafe();
      return allSafe();
    case "date":
      if (values.some((value) => /^-[^-]*s|^--set/.test(value) || /^[^-+]/.test(value))) throw new Unsafe();
      return allSafe();
    case "find":
      if (values.some((value) => /^-(delete|exec|execdir|ok|okdir|fls|fprint\w*)$/.test(value))) throw new Unsafe();
      return allSafe();
    case "sed": case "gsed": {
      allSafe();
      if (values.some((value) => /^(-[a-zA-Z]*i|--in-place)/.test(value))) throw new Unsafe();
      // `w` writes a file, `e` runs one.
      if (values.some((value) => /(^|[;{}\s])[wWe](\s|;|$)|\/[gpIiMm0-9]*[wWe][gpIiMm0-9]*\s*($|[;}\s])/.test(value))) throw new Unsafe();
      return;
    }
    case "awk": case "gawk": case "mawk": case "nawk": {
      allSafe();
      if (values.some((value) => value === "-f" || value === "-i" || value.startsWith("--include") || value.startsWith("--load"))) throw new Unsafe();
      if (values.some((value) => /\bsystem\s*\(|getline|\|&|\bprintf?\b[^;}\n]*[>|]|\bclose\s*\(|\bfflush\b/.test(value))) throw new Unsafe();
      return;
    }
    case "git": return checkGit(args, context);
    case "docker": case "podman": case "docker-compose": return checkDocker(program, args, context);
    case "systemctl": case "journalctl":
      allExact();
      if (!showsWith(program, ` ${values.join(" ")}`)) throw new Unsafe();
      return;
    case "curl": return checkCurl(args, context);
    case "sqlite3": return checkSqlite(args, stdin, context);
    case "openssl":
      allSafe();
      if (!/^(x509|verify|version|crl|asn1parse|ciphers|s_client)$/.test(values[0] ?? "") || values.some((value) => /^-out$|^-keyout$/.test(value))) throw new Unsafe();
      return;
    case "paseo": {
      allExact();
      const [sub, sub2] = values;
      if (sub === "ls" || sub === "logs" || sub === "status" || (sub === "daemon" && sub2 === "status")) return;
      if ((sub === "plugin" || sub === "project" || sub === "script" || sub === "host") && (sub2 === "ls" || sub2 === "logs")) return;
      throw new Unsafe();
    }
    case "rm": case "mkdir": case "touch": case "tee": case "cp": case "mv": return checkScratch(program, args);
    case "bash": case "sh": case "zsh": case "dash": case "ksh": return checkShell(args, stdin, context);
    case "ssh": return checkSsh(args, stdin, context);
    case "orb": return checkOrb(args, stdin, context);
    default:
      if (/^python(3(\.\d+)?)?$/.test(program)) return checkPython(args, stdin, context);
      if (/^[A-Za-z0-9._-]+$/.test(program) && args.length > 0 && args.length <= 4 && values.some((value) => value === "--help" || value === "--version") && args.every(exact) && values.every((value) => /^[A-Za-z0-9._-]+$/.test(value))) return;
      throw new Unsafe();
  }
}

function checkGit(args: readonly Word[], context: Context): void {
  if (!args.every((arg) => argSafe(arg, context))) throw new Unsafe();
  const values = args.map((arg) => arg.value);
  let i = 0;
  while (i < values.length) {
    const value = values[i]!;
    if (value === "-C" || value === "--git-dir" || value === "--work-tree") { i += 2; continue; }
    if (value === "--no-pager" || value.startsWith("--git-dir=") || value.startsWith("--work-tree=")) { i++; continue; }
    break;
  }
  const sub = values[i];
  const rest = values.slice(i + 1);
  if (!sub || !GIT_READ_ONLY.has(sub)) throw new Unsafe();
  if (rest.some((value) => value.startsWith("--output") || value === "-O" || value.startsWith("--open-files-in-pager") || value.startsWith("--ext-diff") || value.startsWith("--upload-pack"))) throw new Unsafe();
  if (sub === "worktree" || sub === "stash") { if (rest[0] !== "list") throw new Unsafe(); return; }
  if (sub === "config") {
    if (!rest.some((value) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(value)) || rest.some((value) => /^--(unset|unset-all|add|replace-all|edit|rename-section|remove-section)$/.test(value))) throw new Unsafe();
    return;
  }
  if ((sub === "branch" || sub === "tag") && (rest.some((value) => GIT_BRANCH_WRITES.has(value)) || rest.some((value) => !value.startsWith("-")))) throw new Unsafe();
  if (sub === "remote" && rest.length && !/^(-v|--verbose|show|get-url)$/.test(rest[0]!)) throw new Unsafe();
  if (sub === "fetch" && rest.some((value) => GIT_FETCH_WRITES.has(value) || value.includes(":") || value.startsWith("+"))) throw new Unsafe();
  if (sub === "reflog" && rest.some((value) => /^(expire|delete|drop)$/.test(value))) throw new Unsafe();
}

function checkDocker(program: string, args: readonly Word[], context: Context): void {
  if (!args.every((arg) => argSafe(arg, context))) throw new Unsafe();
  const values = args.map((arg) => arg.value);
  // Global options (a remote host, a config folder) aren't read here.
  if (values[0]?.startsWith("-")) throw new Unsafe();
  const [sub, sub2] = program === "docker-compose" ? ["compose", values[0]] : [values[0], values[1]];
  if (!sub) throw new Unsafe();
  if (DOCKER_READS.has(sub)) return;
  const group = DOCKER_GROUP_READS[sub];
  if (group && sub2 && group.has(sub2)) return;
  throw new Unsafe();
}

const CURL_VALUE_FLAGS = new Set("AbcCdDeEFHKmoQrtTuUwxXyYz");

function checkCurl(args: readonly Word[], context: Context): void {
  if (!args.every((arg) => argSafe(arg, context))) throw new Unsafe();
  const values = args.map((arg) => arg.value);
  const forbid = (flag: string, value: string | undefined) => {
    if (flag === "X" || flag === "--request") { if (!/^(GET|HEAD)$/i.test(value ?? "")) throw new Unsafe(); return; }
    if (flag === "o" || flag === "--output" || flag === "D" || flag === "--dump-header" || flag === "c" || flag === "--cookie-jar" || flag === "--stderr") {
      if (!writesTo(value ?? "")) throw new Unsafe();
      return;
    }
    if (/^(d|F|T|K|Q|t|O|J)$/.test(flag)) throw new Unsafe();
    if (/^--(data|json|form|upload-file|config|quote|remote-name|remote-header-name|output-dir|create-dirs|trace|libcurl|etag-save|hsts|alt-svc|telnet-option|ftp-create-dirs)/.test(flag)) throw new Unsafe();
  };
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (value.startsWith("--")) {
      const [flag, inline] = value.split(/=(.*)/s);
      const takesValue = /^--(request|output|dump-header|cookie-jar|stderr|header|max-time|connect-timeout|user-agent|user|proxy|write-out|referer|cookie|retry|resolve|cacert|cert|key|range|interface|limit-rate)$/.test(flag!);
      forbid(flag!, inline ?? (takesValue ? values[i + 1] : undefined));
      if (takesValue && inline === undefined) i++;
      continue;
    }
    if (value.startsWith("-") && value.length > 1) {
      for (let at = 1; at < value.length; at++) {
        const flag = value[at]!;
        if (CURL_VALUE_FLAGS.has(flag)) {
          const inline = value.slice(at + 1);
          forbid(flag, inline || values[i + 1]);
          if (!inline) i++;
          break;
        }
        forbid(flag, undefined);
      }
    }
  }
}

function checkSqlite(args: readonly Word[], stdin: Stdin | null, context: Context): void {
  if (!args.every((arg) => argSafe(arg, context))) throw new Unsafe();
  const values = args.map((arg) => arg.value);
  let readonly = false;
  let database: string | null = null;
  const sql: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!.replace(/^--/, "-");
    if (database === null && value.startsWith("-")) {
      if (value === "-readonly") readonly = true;
      else if (value === "-cmd") sql.push(values[++i] ?? "");
      else if (/^-(separator|newline|nullvalue)$/.test(value)) i++;
      else if (!/^-(json|header|noheader|column|csv|line|list|markdown|table|box|html|batch|bail|echo|safe|nofollow)$/.test(value)) throw new Unsafe();
      continue;
    }
    if (database === null) { database = values[i]!; continue; }
    sql.push(values[i]!);
  }
  if (database === null) throw new Unsafe();
  if (!readonly && !/^file:[^?]*\?(.*&)?mode=ro(&|$)/.test(database)) throw new Unsafe();
  if (!sql.length) {
    const script = scriptText(stdin);
    if (script === null) throw new Unsafe();
    sql.push(script);
  }
  if (!sql.every(sqliteReads)) throw new Unsafe();
}

function checkPython(args: readonly Word[], stdin: Stdin | null, context: Context): void {
  const values = args.map((arg) => arg.value);
  let i = 0;
  while (i < values.length && /^-[IBEsSuqObd]+$/.test(values[i]!)) i++;
  while (i < values.length && (values[i] === "-X" || values[i] === "-W")) i += 2;
  const mode = values[i];
  let script: string | null;
  if (mode === "-c") {
    const code = args[i + 1];
    script = code && exact(code) ? code.value : null;
  } else if (mode === "-m") {
    // json.tool pretty-prints what it reads.
    if (values[i + 1] !== "json.tool" || values.slice(i + 2).some((value) => !value.startsWith("-"))) throw new Unsafe();
    return;
  } else if (mode === "-" || mode === undefined) {
    script = scriptText(stdin);
  } else {
    // A script file is only known when this command wrote it.
    script = mode !== undefined && args[i]!.literal ? (context.files.get(mode) ?? null) : null;
  }
  if (script === null || !pythonReads(script)) throw new Unsafe();
}

function checkShell(args: readonly Word[], stdin: Stdin | null, context: Context): void {
  const values = args.map((arg) => arg.value);
  let i = 0;
  let command: string | null = null;
  let fromStdin = false;
  while (i < values.length) {
    const value = values[i]!;
    if (value === "-o" || value === "+o") { i += 2; continue; }
    if (/^[-+][euxvlsiOc]+$/.test(value) && !value.includes("i")) {
      if (value.includes("c")) { const code = args[i + 1]; command = code && exact(code) ? code.value : null; if (command === null) throw new Unsafe(); i = values.length; break; }
      if (value.includes("s")) fromStdin = true;
      i++;
      continue;
    }
    if (value === "--") { i++; break; }
    break;
  }
  if (command !== null) { if (!readsOnly(command, context.depth + 1, stdin)) throw new Unsafe(); return; }
  // A script file is only known when this command wrote it; without one the shell reads its script from stdin.
  if (i < values.length && !fromStdin) {
    const written = args[i]!.literal ? context.files.get(values[i]!) : undefined;
    if (written === undefined || !readsOnly(written, context.depth + 1, null)) throw new Unsafe();
    return;
  }
  const script = scriptText(stdin);
  if (script === null || !readsOnly(script, context.depth + 1, null)) throw new Unsafe();
}

/** ssh options that take a value. */
const SSH_VALUE_OPTIONS = new Set("BbcDEeFIiJLlmOopQRSWw");
const SSH_FLAGS = new Set("46AaCgKknqTtVvXxYy");
const SSH_SAFE_OPTIONS = /^\s*(BatchMode|ConnectTimeout|ConnectionAttempts|ServerAliveInterval|ServerAliveCountMax|StrictHostKeyChecking|UserKnownHostsFile|LogLevel|Port|User|IdentityFile|IdentitiesOnly|Compression|ControlMaster|ControlPath|ControlPersist|AddressFamily|HostName|PreferredAuthentications|PasswordAuthentication|PubkeyAuthentication|NumberOfPasswordPrompts|RequestTTY|ForwardAgent|TCPKeepAlive|HashKnownHosts|CheckHostIP|GlobalKnownHostsFile|UpdateHostKeys|VisualHostKey|SetEnv|SendEnv|Ciphers|KexAlgorithms|MACs|HostKeyAlgorithms|ProxyJump)\s*[= ]/i;

/**
 * The words ssh runs remotely, from its arguments; null when they can't be
 * read with confidence: tunnels, control commands, a config file, options
 * that run local commands, or options this doesn't know.
 */
function sshCommandWords(args: readonly Word[]): { host: Word; command: Word[] } | null {
  let host: Word | null = null;
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    const value = arg.value;
    if (value === "--") { i++; if (host) break; continue; }
    if (value.startsWith("-") && value.length > 1) {
      if (!exact(arg)) return null;
      for (let at = 1; at < value.length; at++) {
        const flag = value[at]!;
        if (SSH_VALUE_OPTIONS.has(flag)) {
          const option = at + 1 < value.length ? { value: value.slice(at + 1), word: arg } : { value: args[i + 1]?.value, word: args[++i] };
          // Option values stay on this side; -o is read, so it has to be exact.
          if (option.value === undefined || !option.word || option.word.splits || option.word.subs.length || (flag === "o" && !exact(option.word))) return null;
          if ("DEFILORSWw".includes(flag)) return null;
          if (flag === "o" && !SSH_SAFE_OPTIONS.test(`${option.value} `)) return null;
          break;
        }
        if (!SSH_FLAGS.has(flag)) return null;
      }
      i++;
      continue;
    }
    // OpenSSH reads options after the host too, until the first word of the command.
    if (host) break;
    if (!exact(arg)) return null;
    host = arg;
    i++;
  }
  return host ? { host, command: args.slice(i) } : null;
}

function checkRemote(words: readonly Word[], stdin: Stdin | null, context: Context): void {
  // The remote shell parses the joined words again; anything this side would expand first can't be known.
  if (!words.every(exact)) throw new Unsafe();
  const remote = words.map((word) => word.value).join(" ");
  if (remote.trim()) {
    if (!readsOnly(remote, context.depth + 1, stdin)) throw new Unsafe();
    return;
  }
  // No command: the remote login shell runs what comes on stdin.
  const script = scriptText(stdin);
  if (script === null || !readsOnly(script, context.depth + 1, null)) throw new Unsafe();
}

function checkSsh(args: readonly Word[], stdin: Stdin | null, context: Context): void {
  const parsed = sshCommandWords(args);
  if (!parsed) throw new Unsafe();
  checkRemote(parsed.command, args.some((arg) => exact(arg) && /^-[^-]*n/.test(arg.value) && !arg.value.startsWith("--")) ? { text: "", expands: false } : stdin, context);
}

/** orbctl subcommands that change machines or settings; `run`, `exec` and `shell` run a command. */
const ORB_CHANGES = /^(clone|create|default|delete|export|import|pull|push|rename|restart|debug|docker|k8s|config|login|logout|report|reset|serial|start|stop|update|usb|top)$/;

/** `orb [-m machine] [-u user] command…` runs the command in a local OrbStack machine, as argv (`orbctl run`). */
function checkOrb(args: readonly Word[], stdin: Stdin | null, context: Context): void {
  let i = 0;
  while (i < args.length) {
    const value = args[i]!.value;
    if (value === "--") { i++; break; }
    if (/^-(m|u|w)$|^--(machine|user|workdir)$/.test(value)) { if (!args[i + 1] || !exact(args[i + 1]!)) throw new Unsafe(); i += 2; continue; }
    if (value.startsWith("-")) throw new Unsafe();
    break;
  }
  const first = args[i]?.value ?? "";
  if (i === 0 && /^(list|ls|info|status|version|logs|help|ssh|doctor)$/.test(first)) return;
  if (i === 0 && /^(run|exec|shell)$/.test(first)) i++;
  else if (i === 0 && ORB_CHANGES.test(first)) throw new Unsafe();
  // No command starts an interactive shell.
  if (i >= args.length || context.depth >= MAX_DEPTH) throw new Unsafe();
  checkProgram(args.slice(i), stdin, { ...context, depth: context.depth + 1 });
}

/** Scratch work: creating, copying into and removing named items in the temp folders. */
function checkScratch(program: string, args: readonly Word[]): void {
  if (!args.every(exact)) throw new Unsafe();
  const plain = args.map((arg) => arg.value).filter((value) => !value.startsWith("-"));
  if (!plain.length) throw new Unsafe();
  const written = program === "cp" ? plain.slice(-1) : plain;
  if ((program === "cp" || program === "mv") && plain.length < 2) throw new Unsafe();
  if (!written.every(isTempItem)) throw new Unsafe();
}
