import { approvalPolicy } from "./approval-policy";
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
  /** A local file redirected in (`< /abs/audit.sh`), read only when something runs it as a script. */
  path?: string;
}

/** Reads a local script given on stdin; the server sets it (the client never reads files). Null for a file it won't vouch for. */
let scriptReader: ((path: string) => string | null) | null = null;

export function setScriptReader(reader: ((path: string) => string | null) | null): void {
  scriptReader = reader;
}

/** A local script's text through the server's reader; null on the client or for a file it won't vouch for. */
export function readScript(path: string): string | null {
  return path.startsWith("/") ? (scriptReader?.(path) ?? null) : null;
}

/** `path` against `cwd`, with `.` and `..` taken out; null when it's relative and the folder isn't known. */
export function joinPath(cwd: string | null, path: string): string | null {
  if (!path.startsWith("/") && !cwd) return null;
  const parts: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${cwd}/${path}`).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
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
  /** Runs every time the script gets here, in this shell: not in an if, loop, group, pipeline or after && / ||. */
  unconditional: boolean;
  /** Sends its output down a pipe. */
  pipes?: boolean;
  /** The if/case blocks it's in, outermost first. */
  blocks?: number[];
  /** Straight in one arm of an if/case block, not nested any deeper, chained or piped: the block and which arm. */
  arm?: { block: number; arm: number };
  /** Part of an `a && b || c` list in this shell (not a subshell or substitution). */
  chain?: Chain;
  /** An `||` comes before it in its list, so it can run though a command before it didn't. */
  orBefore?: boolean;
  /** Not a command: marks where an if/case block ends, with its arm count and whether one arm always runs (`else`, `*)`). */
  closes?: { block: number; arms: number; exhaustive: boolean };
  /** Calls a shell function this script defined; its body was checked where it was defined. */
  calls?: boolean;
  /** Inside a function body: runs whenever the function is called, with arguments this can't know. */
  inFunction?: boolean;
}

/** One `a && b || c` list. Shared by its commands. */
export interface Chain {
  id: number;
  /** Whether its first command runs every time the script gets there. */
  base: boolean;
  /** It ends with `&`, so it runs in the background, in a subshell. */
  background: boolean;
}

/** An open if/case block while parsing. */
interface Branching {
  id: number;
  kind: "if" | "case";
  /** `nest` inside the block. */
  nest: number;
  groups: number;
  arms: number;
  inArm: boolean;
  exhaustive: boolean;
  unconditional: boolean;
}

const MAX_DEPTH = 4;
const MAX_LENGTH = 64_000;

class Parser {
  private pos = 0;
  private pending: Redirect[] = [];
  private ids = 0;
  /** Shell functions defined so far. */
  private readonly functions = new Set<string>();
  /** Open `{`/`(` bodies of function definitions, by the `nest`/`groups` inside them. */
  private bodies: { nest: number; groups: number }[] = [];
  /** A function name and `()` were read; its body (`{ …; }` or `( … )`) comes next. */
  private pendingBody = false;

  private defineFunction(name: string, nest: number, groups: number): void {
    if (this.pendingBody || nest + groups > 8) throw new Unsafe();
    this.functions.add(name);
    this.pendingBody = true;
  }

  constructor(private readonly text: string) {}

  parse(): Command[] {
    const commands = this.list(false);
    if (this.pendingBody || this.bodies.length) throw new Unsafe();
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
    let current: Command = { assigns: [], words: [], redirects: [], piped: false, unconditional: false };
    let piped = false;
    let groups = 0;
    /** Open if/while/until/for/{ blocks. */
    let nest = 0;
    /** The next command runs only depending on the one before (`&&`, `||`). */
    let chained = false;
    /** A `(…)` or `{ …; }` just closed, so a `|` pipes its output on. */
    let closed = false;
    /** The if/case blocks open here, innermost last. */
    const branches: Branching[] = [];
    /** The `&&`/`||` list the next command continues, if any. */
    let chain: Chain | null = null;
    /** An `||` came earlier in that list. */
    let orBefore = false;
    /** Right after `;;`: a case pattern or `esac` comes next. */
    let patterns = false;
    const empty = () => !current.words.length && !current.assigns.length && !current.redirects.length;
    /** Where the current command started: a `)` or `}` before it finishes doesn't move it out. */
    let at = { nest, groups, chained, piped };
    const start = () => {
      if (!empty()) return;
      current.unconditional = !inSubstitution && !nest && !groups && !chained && !piped;
      at = { nest, groups, chained, piped };
    };
    const place = (command: Command, where = at) => {
      if (branches.length) command.blocks = branches.map((branch) => branch.id);
      const top = branches.at(-1);
      if (top?.inArm && top.nest === where.nest && top.groups === where.groups && !where.chained && !where.piped && !command.pipes) command.arm = { block: top.id, arm: top.arms - 1 };
    };
    const finish = (nextPiped: boolean, link: "&&" | "||" | "&" | null = null) => {
      if (!empty()) {
        if (nextPiped) { current.unconditional = false; current.pipes = true; }
        if (current.words[0]?.literal && current.words[0].value === "for") nest++;
        if (current.words[0]?.literal && this.functions.has(current.words[0].value)) current.calls = true;
        if (this.bodies.length) { current.inFunction = true; current.unconditional = false; }
        place(current);
        // A list in this shell: its assignments last after it (a subshell's or substitution's don't).
        if (!inSubstitution && !groups && !at.groups && (chain || link === "&&" || link === "||")) {
          current.chain = chain ?? { id: this.ids++, base: current.unconditional, background: false };
          if (orBefore) current.orBefore = true;
          if (link === "&") current.chain.background = true;
        }
        commands.push(current);
      } else if (nextPiped && !closed) throw new Unsafe();
      closed = false;
      piped = nextPiped;
      if (!nextPiped) {
        chained = link !== null;
        chain = link === "&&" || link === "||" ? (current.chain ?? null) : null;
        orBefore = chain ? orBefore || link === "||" : false;
      }
      current = { assigns: [], words: [], redirects: [], piped, unconditional: false };
    };
    /** `word` as a command that only expands it (`: word`), so its `$(…)` is checked. */
    const expandOnly = (word: Word) => {
      const command: Command = { assigns: [], words: [{ value: ":", literal: true, splits: false, first: ":", startVar: null, quoted: false, subs: [] }, word], redirects: [], piped: false, unconditional: false };
      place(command, { nest, groups, chained: false, piped: false });
      commands.push(command);
    };
    const close = (branch: Branching) => {
      branches.pop();
      commands.push({ assigns: [], words: [], redirects: [], piped: false, unconditional: branch.unconditional, closes: { block: branch.id, arms: branch.arms, exhaustive: branch.exhaustive }, ...(branches.length ? { blocks: branches.map((open) => open.id) } : {}) });
    };
    const blank = () => {
      for (;;) {
        const ch = this.peek();
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") { this.pos++; if (ch === "\n") this.readHeredocs(); continue; }
        if (ch === "\\" && this.peek(1) === "\n") { this.pos += 2; continue; }
        if (ch === "#") { while (this.peek() && this.peek() !== "\n") this.pos++; continue; }
        return;
      }
    };
    /** Patterns up to `)`, or `esac`. */
    const casePatterns = () => {
      const branch = branches.at(-1);
      if (branch?.kind !== "case") throw new Unsafe();
      blank();
      const saved = this.pos;
      const head = this.word();
      if (head.literal && head.value === "esac") {
        nest = Math.max(0, nest - 1);
        close(branch);
        closed = true;
        return;
      }
      this.pos = saved;
      if (this.peek() === "(") this.pos++;
      for (;;) {
        blank();
        const pattern = this.word();
        if (!pattern.value && !pattern.quoted) throw new Unsafe();
        if (pattern.value === "*" && !pattern.quoted && !pattern.subs.length) branch.exhaustive = true;
        if (pattern.subs.length || !pattern.literal) expandOnly(pattern);
        blank();
        if (this.peek() === "|") { this.pos++; continue; }
        if (this.peek() === ")") { this.pos++; break; }
        throw new Unsafe();
      }
      branch.arms++;
      branch.inArm = true;
    };
    for (;;) {
      if (patterns) { patterns = false; casePatterns(); continue; }
      const ch = this.peek();
      if (ch === "") {
        if (inSubstitution || groups || branches.length) throw new Unsafe();
        finish(false);
        return commands;
      }
      if (ch === " " || ch === "\t" || ch === "\r") { this.pos++; continue; }
      if (ch === "\\" && this.peek(1) === "\n") { this.pos += 2; continue; }
      if (ch === "#") { while (this.peek() && this.peek() !== "\n") this.pos++; continue; }
      if (ch === "\n") { this.pos++; finish(false); this.readHeredocs(); continue; }
      if (ch === ";") {
        if (this.peek(1) === ";") {
          // `;;` ends a case arm; `;&` and `;;&` fall through, which this doesn't follow.
          const branch = branches.at(-1);
          if (branch?.kind !== "case" || branch.nest !== nest || groups !== branch.groups || this.peek(2) === "&") throw new Unsafe();
          this.pos += 2; finish(false); branch.inArm = false; patterns = true; continue;
        }
        if (this.peek(1) === "&") throw new Unsafe();
        this.pos++; finish(false); continue;
      }
      if (ch === "&") {
        if (this.peek(1) === "&") { this.pos += 2; finish(false, "&&"); continue; }
        // `a & b`: a runs in the background; both still run, so both are checked.
        if (this.peek(1) !== ">") { this.pos++; finish(false, "&"); continue; }
      }
      if (ch === "|") {
        if (this.peek(1) === "|") { this.pos += 2; finish(false, "||"); continue; }
        this.pos += this.peek(1) === "&" ? 2 : 1;
        finish(true);
        continue;
      }
      if (ch === "(") {
        // `name() { …; }`: the body is checked where it's defined; calls to it aren't programs.
        const name = current.words[0];
        if (current.words.length === 1 && !current.assigns.length && !current.redirects.length && name!.literal && !name!.quoted && /^[A-Za-z_][\w.:-]*$/.test(name!.value) && /^\(\s*\)/.test(this.text.slice(this.pos))) {
          this.pos += /^\(\s*\)/.exec(this.text.slice(this.pos))![0].length;
          this.defineFunction(name!.value, nest, groups);
          current = { assigns: [], words: [], redirects: [], piped: false, unconditional: false };
          continue;
        }
        if (current.words.length || current.assigns.length) throw new Unsafe();
        this.pos++; groups++;
        if (this.pendingBody) { this.pendingBody = false; this.bodies.push({ nest, groups }); }
        continue;
      }
      if (ch === ")") {
        this.pos++;
        if (groups) {
          groups--;
          finish(false);
          closed = true;
          if (this.bodies.at(-1)?.groups === groups + 1 && this.bodies.at(-1)?.nest === nest) this.bodies.pop();
          continue;
        }
        if (!inSubstitution) throw new Unsafe();
        finish(false);
        return commands;
      }
      start();
      const redirect = this.redirect();
      if (redirect) { current.redirects.push(redirect); continue; }
      const word = this.word();
      if (!current.words.length) {
        // Reserved words only matter where a command starts; the commands inside them are checked one by one.
        if (word.literal && /^(if|then|elif|else|fi|do|done|while|until|\{|\}|!|time)$/.test(word.value) && !current.assigns.length) {
          const top = branches.at(-1);
          const own = top?.kind === "if" && top.nest === nest && top.groups === groups ? top : null;
          if (this.pendingBody && word.value !== "{") throw new Unsafe();
          if (/^(if|while|until|\{)$/.test(word.value)) nest++;
          if (this.pendingBody) { this.pendingBody = false; this.bodies.push({ nest, groups }); }
          if (word.value === "if") branches.push({ id: this.ids++, kind: "if", nest, groups, arms: 0, inArm: false, exhaustive: false, unconditional: current.unconditional });
          if (own && word.value === "then") { own.arms++; own.inArm = true; }
          if (own && word.value === "elif") own.inArm = false;
          if (own && word.value === "else") { own.arms++; own.inArm = true; own.exhaustive = true; }
          if (/^(fi|done|\})$/.test(word.value)) {
            if (word.value === "}" && this.bodies.at(-1)?.nest === nest && this.bodies.at(-1)?.groups === groups) this.bodies.pop();
            nest = Math.max(0, nest - 1);
            closed = true;
            if (word.value === "fi") {
              const block = branches.at(-1);
              if (block?.kind !== "if" || block.nest !== nest + 1) throw new Unsafe();
              close(block);
            }
          }
          // `! x` and the commands after `then`/`do` don't run unconditionally either.
          current.unconditional = false;
          continue;
        }
        if (word.literal && word.value === "case" && !current.assigns.length) {
          // `case WORD in pat) …;; esac`: each arm's commands are checked like an if's.
          const unconditional = current.unconditional;
          blank();
          const subject = this.word();
          if (!subject.value && !subject.quoted) throw new Unsafe();
          blank();
          const keyword = this.word();
          if (!keyword.literal || keyword.value !== "in") throw new Unsafe();
          expandOnly(subject);
          nest++;
          branches.push({ id: this.ids++, kind: "case", nest, groups, arms: 0, inArm: false, exhaustive: false, unconditional });
          patterns = true;
          continue;
        }
        if (word.literal && word.value === "esac" && !current.assigns.length) {
          // The last arm may end without `;;`.
          const block = branches.at(-1);
          if (block?.kind !== "case" || block.nest !== nest) throw new Unsafe();
          nest = Math.max(0, nest - 1);
          close(block);
          closed = true;
          current.unconditional = false;
          continue;
        }
        if (word.literal && word.value === "function" && !current.assigns.length) {
          blank();
          const name = this.word();
          if (!name.literal || name.quoted || !/^[A-Za-z_][\w.:-]*$/.test(name.value)) throw new Unsafe();
          const parens = /^\s*\(\s*\)/.exec(this.text.slice(this.pos));
          if (parens) this.pos += parens[0].length;
          this.defineFunction(name.value, nest, groups);
          continue;
        }
        if (word.literal && /^(select|coproc)$/.test(word.value)) throw new Unsafe();
        const assign = /^[A-Za-z_][A-Za-z0-9_]*\+?=/.exec(word.value);
        if (assign && !word.value.slice(0, assign[0].length).includes("$")) { current.assigns.push(word); continue; }
      }
      if (this.pendingBody) throw new Unsafe();
      current.words.push(word);
    }
  }

  private redirect(): Redirect | null {
    // `<(cmd)` is a word (see word()), not a redirect.
    if (this.peek() === "<" && this.peek(1) === "(") return null;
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
      // `<(cmd)`: cmd runs in a subshell and the word becomes a /dev/fd path, unknown here.
      if (ch === "<" && this.peek(1) === "(" && !started) {
        this.pos += 2;
        word.subs.push(this.list(true));
        word.value += "<(…)";
        word.literal = false;
        if (word.first === null) word.first = "/";
        started = true;
        continue;
      }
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
      // `$'a\nb'`: quoted text with C escapes, expanded by nothing.
      if (ch === "$" && this.peek(1) === "'") {
        const content = this.ansi();
        word.quoted = true;
        if (content) { if (!started) word.first = content[0]!; word.value += content; }
        started = true;
        continue;
      }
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

  /** The text of a `$'…'` string; escapes other than the plain ones aren't read. */
  private ansi(): string {
    this.pos += 2;
    const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
    let out = "";
    for (;;) {
      const ch = this.peek();
      if (ch === "") throw new Unsafe();
      if (ch === "'") { this.pos++; return out; }
      if (ch !== "\\") { out += ch; this.pos++; continue; }
      const next = this.peek(1);
      if (next in simple) { out += simple[next]!; this.pos += 2; continue; }
      const hex = /^x([0-9a-fA-F]{1,2})/.exec(this.text.slice(this.pos + 1, this.pos + 4));
      if (hex) { out += String.fromCharCode(Number.parseInt(hex[1]!, 16)); this.pos += 1 + hex[0].length; continue; }
      const octal = /^[0-7]{1,3}/.exec(this.text.slice(this.pos + 1, this.pos + 4));
      if (octal) { out += String.fromCharCode(Number.parseInt(octal[0], 8)); this.pos += 1 + octal[0].length; continue; }
      throw new Unsafe();
    }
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
    if (next === "(" && this.peek(2) === "(") {
      // Arithmetic: a number. A command substitution in it (`$(( $(cat n) + 1 ))`) runs, and is read like any other.
      let depth = 0;
      this.pos += 3;
      for (;;) {
        const ch = this.peek();
        if (ch === "" || ch === "`") throw new Unsafe();
        if (ch === "$" && this.peek(1) === "(" && this.peek(2) !== "(") {
          this.pos += 2;
          word.subs.push(this.list(true));
          continue;
        }
        this.pos++;
        if (ch === "(") depth++;
        else if (ch === ")") {
          if (depth === 0) { if (this.peek() !== ")") throw new Unsafe(); this.pos++; break; }
          depth--;
        }
      }
      expanded("$((…))", null);
      return;
    }
    if (next === "(") {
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

export type { Command, Stdin, Word };

export function parse(text: string): Command[] | null {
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
  "sha1sum", "sha256sum", "shasum", "md5", "column", "fold", "tac", "strings", "od", "hexdump", "netstat", "lsof",
  "getent", "type", "wait", "shift", "exit", "return", "unset", "set", "read", "cd", "pushd", "popd", "local", "seq",
  "expr", "printenv", "groups", "last", "w", "who", "vm_stat", "sw_vers", "arch", "locale",
]);

const GIT_READ_ONLY = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "ls-remote", "describe", "shortlog", "blame",
  "branch", "tag", "remote", "fetch", "for-each-ref", "show-ref", "rev-list", "merge-base", "cat-file", "name-rev",
  "diff-tree", "symbolic-ref", "check-ignore", "count-objects", "grep", "reflog", "worktree", "stash", "config", "help", "version",
]);
const GIT_BRANCH_WRITES = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy", "--force", "--set-upstream-to", "--unset-upstream", "--edit-description"]);
const GIT_FETCH_WRITES = new Set(["-f", "--force", "-p", "--prune", "--prune-tags", "--update-head-ok", "--write-fetch-head", "--upload-pack", "-u"]);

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
  /** Every value the script gives a variable, when they're all plain words; null when it's set some other way. */
  values: Map<string, Set<string> | null>;
  /** Variables the script has already set unconditionally, so they no longer hold whatever the environment gave them. */
  based: Set<string>;
  /** The folder relative paths start from, when it's known and the script runs on this machine. */
  cwd: string | null;
  /** Whether the script runs here, so the files it names are this machine's. */
  local: boolean;
}

/** A value `$VAR` can stand for as a program: plain words. */
const PLAIN_VALUE = /^([\w./:=@%+-]+( [\w./:=@%+-]+)*)?$/;
/** Builtins that set the variables they name. */
export const SETS_VARIABLES = /^(export|declare|typeset|local|readonly|read|mapfile|readarray|getopts|for|printf)$/;

/** What each variable in a script is set to, wherever that happens. */
function variableValues(commands: readonly Command[], values = new Map<string, Set<string> | null>()): Map<string, Set<string> | null> {
  const poison = (name: string) => values.set(name, null);
  for (const command of commands) {
    for (const word of [...command.assigns, ...command.words, ...command.redirects.flatMap((redirect) => (redirect.target ? [redirect.target] : []))]) {
      for (const sub of word.subs) variableValues(sub, values);
    }
    // `X=1 cmd` sets X for cmd only.
    if (!command.words.length) {
      for (const assign of command.assigns) {
        const [, name, operator, value] = /^([A-Za-z_]\w*)(\+?=)(.*)$/s.exec(assign.value) ?? [];
        if (!name) continue;
        if (!exact(assign) || operator === "+=" || !PLAIN_VALUE.test(value!)) { poison(name); continue; }
        const known = values.get(name);
        if (known !== null) values.set(name, new Set([...(known ?? []), value!]));
      }
    }
    const program = command.words[0];
    if (program?.literal && SETS_VARIABLES.test(program.value)) {
      for (const word of command.words.slice(1)) {
        const name = /^([A-Za-z_]\w*)(=|$)/.exec(word.value)?.[1];
        if (name) poison(name);
      }
    }
  }
  return values;
}

function literalWord(value: string): Word {
  return { value, literal: true, splits: false, first: value[0] ?? null, startVar: null, quoted: false, subs: [] };
}

/** Where the system and Homebrew keep programs, so `/usr/bin/git` is git and `/tmp/x/cat` is whatever that file is. */
export const SYSTEM_PROGRAM = /^\/(usr\/(local\/)?)?s?bin\/[^/]+$|^\/opt\/homebrew\/(s?bin|opt\/[^/]+\/bin)\/[^/]+$/;

/** env's options that change nothing about what runs. */
const ENV_FLAG = /^(-[i0v]+|--ignore-environment|--null|--debug|-)$/;
/** Programs that run a script or package named in their arguments. */
const RUNS_CODE = /^(node|nodejs|deno|bun|bunx|npx|pnpx|tsx|ts-node|ruby|perl|php|lua|go|java|python[\d.]*|pypy3?|uv|uvx|pipx|Rscript|julia|elixir|erl|swift|dotnet|cargo|make|rake|npm|pnpm|yarn)$/;

export function base(value: string): string {
  return value.slice(value.lastIndexOf("/") + 1);
}

/** Variables the environment always sets to a path, so they can't start with "-". */
const PATH_VARIABLES = new Set(["HOME", "PWD", "TMPDIR"]);

/** A word a program gets as-is, or one that can't turn into an option or more words. */
function argSafe(word: Word, context: Context): boolean {
  if (word.literal) return true;
  if (word.splits) return false;
  if (word.first !== null) return word.first !== "-";
  return word.startVar !== null && (context.safeVars.has(word.startVar) || PATH_VARIABLES.has(word.startVar));
}

/** Words the remote shell gets exactly, so they can be read again as a command. */
export function exact(word: Word): boolean {
  return word.literal && !word.subs.length;
}

/** Where writing is scratch: nowhere, or a named item in the temp folders. */
export function writesTo(path: string): boolean {
  return path === "/dev/null" || path === "/dev/stdout" || path === "/dev/stderr" || path === "-" || isTempItem(path);
}

const DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "-"]);
const REMOTE_TEMP_ITEM = /^\/(tmp|var\/tmp)(\/[\w.@%+=:,-]+)+\/?$/;

/** A named scratch item where the script runs: the temp folders here, or /tmp and /var/tmp over there while REMOTE_TMP_IS_SCRATCH is on. */
function scratchItem(path: string, context: Context): boolean {
  if (context.local) return isTempItem(path);
  return approvalPolicy.remoteTmpIsScratch && REMOTE_TEMP_ITEM.test(path) && !path.split("/").includes("..");
}

const SUBPROCESS_CALL = /\bsubprocess\s*\.\s*(run|Popen|check_output|check_call|call)\s*\(/g;
const SUBPROCESS_KEYWORD = /^(stdout|stderr|stdin)\s*=\s*(subprocess\s*\.\s*(PIPE|STDOUT|DEVNULL)|None)$|^(text|universal_newlines|check|capture_output)\s*=\s*(True|False)$|^timeout\s*=\s*[\d.]+$|^(encoding|errors)\s*=\s*(['"])[\w-]+\6$|^bufsize\s*=\s*-?\d+$/;
const PYTHON_ARGV = /^\[\s*((['"])[^'"\\\n]*\2\s*,\s*)*(['"])[^'"\\\n]*\3\s*,?\s*\]$/;

export interface SubprocessCall {
  start: number;
  end: number;
  /** The program and its arguments, when they're a list of plain strings with no shell and nothing else this can't read. */
  argv: string[] | null;
}

/** Every `subprocess.run/Popen/check_output/check_call/call(` in a Python script. */
export function subprocessCalls(script: string): SubprocessCall[] {
  return calls(script, SUBPROCESS_CALL).map(({ start, end, args }) => {
    const [first, ...keywords] = args ?? [];
    const literal = args !== null && first !== undefined && PYTHON_ARGV.test(first) && keywords.every((keyword) => SUBPROCESS_KEYWORD.test(keyword));
    return { start, end, argv: literal ? [...first.matchAll(/(['"])([^'"\\\n]*)\1/g)].map((match) => match[2]!) : null };
  });
}

/** An argv list as one shell command, each word quoted. */
export function shellJoin(argv: readonly string[]): string {
  return argv.map((word) => (/^[\w./:=@%+,-]+$/.test(word) ? word : `'${word}'`)).join(" ");
}

/** What a script may use from os: paths, file facts and listings, which only read. */
const OS_READS = /\bos\s*\.\s*(path\s*\.\s*\w+|path\b|stat|lstat|listdir|scandir|walk|getcwd|getenv|environ|cpu_count|sep|linesep|getpid|getuid|getgid|access|readlink|fspath|uname|curdir|pardir|devnull|R_OK|W_OK|X_OK|F_OK)\b/g;

/** The script with its reading uses of os taken out, or null when it uses os some other way or under another name. */
function withoutOsReads(script: string): string | null {
  if (/\bimport\s+[\w., \t]*\bos(\.path)?\s+as\b|\bfrom\s+os\s+import\s+(?!path\b\s*(?:$|[;#]))/m.test(script)) return null;
  const rest = script
    .replace(/^(\s*import\s+)([\w., \t]+?)(?=\s*(;|$))/gm, (_line, head: string, names: string) => {
      const kept = names.split(",").map((name) => name.trim()).filter((name) => name && name !== "os" && name !== "os.path");
      return kept.length ? `${head}${kept.join(", ")}` : "";
    })
    .replace(/^(\s*)from\s+os(\.path)?\s+import\s+[\w, \t]+?(?=\s*(;|$))/gm, "$1")
    .replace(OS_READS, "_os_read_");
  return /\bos\b/.test(withoutStrings(rest)) ? null : rest;
}

/** The script with one-line string literals emptied, so a word inside a string isn't read as code. */
function withoutStrings(script: string): string {
  return script.replace(/(['"])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
}

function pythonReads(script: string, depth: number): boolean {
  if (script.length > MAX_LENGTH) return false;
  if (/\bos\b/.test(withoutStrings(script))) {
    const rest = withoutOsReads(script);
    if (rest === null) return false;
    script = rest;
  }
  // A subprocess given a plain argv list, no shell, runs exactly that command; it may if the command only reads.
  if (/\bsubprocess\b/.test(script)) {
    const found = subprocessCalls(script);
    if (found.some((call) => call.argv === null || !call.argv.length || !readsOnly(shellJoin(call.argv), depth + 1, { text: null, expands: false }))) return false;
    for (const call of [...found].reverse()) script = `${script.slice(0, call.start)}None${script.slice(call.end)}`;
    script = script.replace(/^(\s*import\s+)([\w., \t]+?)(?=\s*(;|$))/gm, (_line, head: string, names: string) => {
      const kept = names.split(",").map((name) => name.trim()).filter((name) => name && name !== "subprocess");
      return kept.length ? `${head}${kept.join(", ")}` : "";
    });
    if (/\bsubprocess\b/.test(script)) return false;
  }
  if (PYTHON_ACTS.test(script)) return false;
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
  return calls(script, new RegExp(`\\b${name}\\s*\\(`, "g")).map((call) => call.args);
}

/** Each match of `opening` (ending in `(`), with where the call ends and its arguments; args is null for a call that never closes. */
function calls(script: string, opening: RegExp): { start: number; end: number; args: string[] | null }[] {
  const found: { start: number; end: number; args: string[] | null }[] = [];
  for (const match of script.matchAll(opening)) {
    let depth = 0;
    let quote: string | null = null;
    let current = "";
    const args: string[] = [];
    let end = -1;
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
        if (depth === 0) { args.push(current.trim()); end = i + 1; break; }
        depth--;
      }
      if (ch === "," && depth === 0) { args.push(current.trim()); current = ""; continue; }
      current += ch;
    }
    found.push({ start: match.index, end: end < 0 ? script.length : end, args: end < 0 ? null : args.filter(Boolean) });
  }
  return found;
}

/** What a sed script does besides editing the text it prints. */
export interface SedEffects {
  runs: boolean;
  writes: string[];
}

/** Reads a sed script the way GNU sed does; null when it can't be read. */
export function sedEffects(script: string): SedEffects | null {
  const effects: SedEffects = { runs: false, writes: [] };
  const n = script.length;
  let i = 0;
  const at = (offset = 0) => script[i + offset] ?? "";
  const blanks = () => { while (at() === " " || at() === "\t") i++; };
  const toLineEnd = () => { const start = i; while (i < n && at() !== "\n") i++; return script.slice(start, i); };
  /** Past the next unescaped `delimiter` on this line. */
  const past = (delimiter: string) => {
    while (i < n) {
      const ch = at();
      if (ch === "\\") { i += 2; continue; }
      if (ch === "\n") return false;
      i++;
      if (ch === delimiter) return true;
    }
    return false;
  };
  const address = () => {
    const ch = at();
    if (/[0-9]/.test(ch)) { while (/[0-9~]/.test(at())) i++; return true; }
    if (ch === "$") { i++; return true; }
    if (ch === "/" || ch === "\\") {
      const delimiter = ch === "/" ? "/" : at(1);
      if (!delimiter || delimiter === "\n") return false;
      i += ch === "/" ? 1 : 2;
      if (!past(delimiter)) return false;
      while (/[IM]/.test(at())) i++;
    }
    return true;
  };
  for (;;) {
    while (i < n && /[\s;}]/.test(at())) i++;
    if (i >= n) return effects;
    if (at() === "#") { toLineEnd(); continue; }
    if (!address()) return null;
    blanks();
    if (at() === ",") {
      i++;
      blanks();
      if (at() === "+" || at() === "~") { i++; while (/[0-9]/.test(at())) i++; }
      else if (!address()) return null;
      blanks();
    }
    while (at() === "!") { i++; blanks(); }
    const command = at();
    i++;
    if (command === "{") continue;
    if (command === "e") { effects.runs = true; toLineEnd(); continue; }
    if (command === "w" || command === "W") { effects.writes.push(toLineEnd().trim()); continue; }
    if (command === "r" || command === "R" || command === "v") { toLineEnd(); continue; }
    if (command === "a" || command === "i" || command === "c") {
      // The text runs to the end of the line; a backslash there carries it on.
      while (/\\$/.test(toLineEnd()) && i < n) i++;
      continue;
    }
    if (command === ":" || command === "b" || command === "t" || command === "T") { while (i < n && at() !== "\n" && at() !== ";") i++; continue; }
    if (command === "s" || command === "y") {
      const delimiter = at();
      if (!delimiter || delimiter === "\n" || delimiter === "\\") return null;
      i++;
      if (!past(delimiter) || !past(delimiter)) return null;
      if (command === "y") continue;
      while (/[gpiImMe0-9]/.test(at())) { if (at() === "e") effects.runs = true; i++; }
      if (at() === "w") { i++; effects.writes.push(toLineEnd().trim()); }
      continue;
    }
    if (command === "q" || command === "Q" || command === "l" || command === "L") { blanks(); while (/[0-9]/.test(at())) i++; continue; }
    if (command && "=dDgGhHnNpPxzF".includes(command)) continue;
    return null;
  }
}

/** The scripts a sed command line runs, by argument index, and the options that change what it touches. */
export function sedScripts(values: readonly string[]): { scripts: { index: number; text: string }[]; scriptFile: boolean; inPlace: boolean } | null {
  const scripts: { index: number; text: string }[] = [];
  const positional: number[] = [];
  let scriptFile = false;
  let inPlace = false;
  let options = true;
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (options && value === "--") { options = false; continue; }
    if (options && value.startsWith("--")) {
      const [flag, inline] = value.split(/=(.*)/s);
      if (flag === "--expression") { if (inline === undefined) i++; scripts.push({ index: i, text: inline ?? values[i] ?? "" }); }
      else if (flag === "--file") { scriptFile = true; if (inline === undefined) i++; }
      else if (flag === "--in-place") inPlace = true;
      else if (flag === "--line-length" && inline === undefined) i++;
      continue;
    }
    if (options && value.startsWith("-") && value.length > 1) {
      for (let at = 1; at < value.length; at++) {
        const flag = value[at]!;
        if (flag === "i") {
          inPlace = true;
          // BSD sed: `-i ''` or `-i .bak` gives the backup suffix as the next word.
          if (at === value.length - 1 && (values[i + 1] === "" || /^\.\w*$/.test(values[i + 1] ?? ""))) i++;
          break;
        }
        if (flag === "e" || flag === "f" || flag === "l") {
          const inline = value.slice(at + 1);
          if (!inline) i++;
          if (flag === "e") scripts.push({ index: i, text: inline || (values[i] ?? "") });
          if (flag === "f") scriptFile = true;
          break;
        }
      }
      continue;
    }
    positional.push(i);
  }
  if (!scripts.length && !scriptFile) {
    const first = positional[0];
    if (first === undefined) return null;
    scripts.push({ index: first, text: values[first]! });
  }
  return { scripts, scriptFile, inPlace };
}

/** What an awk program does besides printing to stdout. */
export function awkEffects(program: string): { runs: boolean; writes: string[] } {
  // String literals are set aside first, so a `>` or `|` in one isn't read as a redirect.
  const strings: string[] = [];
  const code = program.replace(/"((?:\\.|[^"\\])*)"/g, (_whole, text: string) => `"#${strings.push(text) - 1}"`);
  const runs = /\bsystem\s*\(|\|\s*getline|\|&|\b(print|printf)\b[^;}\n]*?(?<!\|)\|(?!\|)/.test(code);
  // A `>` after print is a redirect, unless it's in parentheses or part of `>=`.
  const writes: string[] = [];
  for (const match of code.matchAll(/\b(?:print|printf)\b/g)) {
    let depth = 0;
    for (let i = match.index + match[0].length; i < code.length; i++) {
      const ch = code[i]!;
      if (ch === ";" || ch === "}" || ch === "\n") break;
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === ">" && depth <= 0 && code[i + 1] !== "=") {
        const target = /^>?\s*("#(\d+)"|[^\s;})]+)/.exec(code.slice(i + 1));
        writes.push(target ? (target[2] !== undefined ? strings[Number(target[2])]! : target[1]!) : "");
        break;
      }
    }
  }
  return { runs, writes };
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
  if (stdin?.path !== undefined) return readScript(stdin.path);
  if (!stdin || stdin.text === null) return null;
  return stdin.expands && /\$/.test(stdin.text) ? null : stdin.text;
}

/**
 * Whether a command only reads. `cwd` is the folder it runs in, so a script it
 * names by a relative path (`bash x.sh`, `< x.sh`) can be read; scripts are only
 * read for commands that run on this machine.
 */
export function readsOnly(command: string, depth = 0, stdin: Stdin | null = null, cwd: string | null = null, local = true): boolean {
  if (depth > MAX_DEPTH) return false;
  const commands = parse(command);
  if (!commands) return false;
  const context: Context = { depth, stdin, safeVars: new Set(), files: new Map(), values: variableValues(commands), based: new Set(), cwd, local };
  try {
    for (const entry of commands) checkCommand(entry, context);
    return true;
  } catch (error) {
    if (error instanceof Unsafe) return false;
    throw error;
  }
}

/** Whether one program with these words, given nothing on stdin, only reads. */
export function wordsReadOnly(words: readonly Word[], depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  try {
    const context: Context = { depth, stdin: null, safeVars: new Set(), files: new Map(), values: new Map(), based: new Set(), cwd: null, local: false };
    checkSubs(words, context);
    checkProgram(words, { text: "", expands: false }, context);
    return true;
  } catch (error) {
    if (error instanceof Unsafe) return false;
    throw error;
  }
}

function checkSubs(words: readonly Word[], context: Context): void {
  for (const word of words) for (const sub of word.subs) for (const entry of sub) checkCommand(entry, { ...context, stdin: null, safeVars: new Set(context.safeVars), files: new Map(context.files), based: new Set(context.based) });
}

function checkCommand(command: Command, context: Context): void {
  checkSubs([...command.assigns, ...command.words, ...command.redirects.flatMap((redirect) => (redirect.target ? [redirect.target] : []))], context);
  let stdin: Stdin | null = command.piped ? { text: null, expands: false } : context.stdin;
  for (const redirect of command.redirects) {
    if (redirect.heredoc) stdin = { text: redirect.heredoc.body, expands: !redirect.heredoc.quoted };
    else if (redirect.op === "<<<") stdin = { text: exact(redirect.target!) ? `${redirect.target!.value}\n` : null, expands: false };
    else if (redirect.op === "<" && context.local && exact(redirect.target!) && joinPath(context.cwd, redirect.target!.value)) stdin = { text: null, expands: false, path: joinPath(context.cwd, redirect.target!.value)! };
    else if (redirect.op === "<" || redirect.op === "<&") stdin = { text: null, expands: false };
    else if (redirect.op === ">&" && /^(\d+|-)$/.test(redirect.target!.value)) continue;
    else if (redirect.op === "<>" || !redirect.target!.literal || !(DEVICES.has(redirect.target!.value) || scratchItem(redirect.target!.value, context))) throw new Unsafe();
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
    if (command.unconditional && exact(assign)) context.based.add(name);
  }
  if (!command.words.length) return;
  // `$SUDO cmd`, where the script set SUDO to "" or "sudo -n": checked once for each value it can have.
  const head = command.words[0]!;
  const ref = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(head.value);
  if (ref && !head.literal && !head.quoted && !head.subs.length) {
    const name = (ref[1] ?? ref[2])!;
    const values = context.values.get(name);
    if (!values || !context.based.has(name)) throw new Unsafe();
    for (const value of new Set(["", ...values])) {
      const words = [...value.split(" ").filter(Boolean).map(literalWord), ...command.words.slice(1)];
      if (words.length) checkProgram(words, stdin, context);
    }
    return;
  }
  checkProgram(command.words, stdin, context);
  // `cat > /tmp/check.py <<'EOF'` keeps the script, for when it's run.
  const program = base(command.words[0]!.value);
  if (program === "cd" || program === "pushd" || program === "popd") {
    const target = command.words[1];
    context.cwd = command.unconditional && program !== "popd" && target && exact(target) ? joinPath(context.cwd, target.value) : null;
  }
  const script = scriptText(stdin);
  if (script === null) return;
  const targets = program === "cat" && command.words.length === 1 ? command.redirects.filter((redirect) => redirect.op === ">" || redirect.op === ">|").map((redirect) => redirect.target!.value)
    : program === "tee" ? command.words.slice(1).filter((word) => !word.value.startsWith("-")).map((word) => word.value) : [];
  for (const target of targets) if (isTempItem(target)) context.files.set(target, script);
}

function checkProgram(words: readonly Word[], stdin: Stdin | null, context: Context): void {
  const [programWord, ...args] = words;
  if (!programWord || !exact(programWord)) throw new Unsafe();
  if (programWord.value.includes("/") && !SYSTEM_PROGRAM.test(programWord.value)) throw new Unsafe();
  const program = base(programWord.value);
  const values = args.map((arg) => arg.value);
  const allSafe = () => { if (!args.every((arg) => argSafe(arg, context))) throw new Unsafe(); };
  const allExact = () => { if (!args.every(exact)) throw new Unsafe(); };
  const rest = (from: number) => { if (from >= args.length) throw new Unsafe(); checkProgram(args.slice(from), stdin, context); };

  // `env` alone or with plain assignments prints; `-S`, joined or not, runs its value.
  if (program === "env" && args.every((arg) => ENV_FLAG.test(arg.value) || /^[A-Za-z_]\w*=/.test(arg.value))) return;
  if (program === "hostname" && args.length === 0) return;
  if (ANY_ARGS.has(program)) {
    if (program === "printf" && values[0] === "-v" && args[1] && !/^[A-Za-z_]\w*$/.test(values[1]!)) throw new Unsafe();
    return;
  }
  switch (program) {
    case "for":
      if (!args[0] || !/^[A-Za-z_]\w*$/.test(values[0]!) || (args[1] && values[1] !== "in")) throw new Unsafe();
      // `for f in /etc/a "$HOME/b"`: the variable is as safe to pass on as every word it takes.
      if (args.length > 2 && args.slice(2).every((arg) => argSafe(arg, context))) context.safeVars.add(values[0]!);
      else context.safeVars.delete(values[0]!);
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
        if (values[i] === "-u" || values[i] === "--unset") i++;
        else if (values[i]!.startsWith("-") && !ENV_FLAG.test(values[i]!) && !/^--unset=/.test(values[i]!)) throw new Unsafe();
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
      if (values.some((value) => /^-[^-]*o|^--output|^--compress-program/.test(value))) throw new Unsafe();
      return allSafe();
    case "ss":
      if (values.some((value) => /^-[^-]*K|^--kill/.test(value))) throw new Unsafe();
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
    case "find": {
      allSafe();
      // `-exec grep … {} \;` only reads when the command it runs does.
      for (const run of findRuns(args)) if (run.words === null) throw new Unsafe(); else checkProgram(run.words, { text: null, expands: false }, context);
      if (values.some((value) => /^-(delete|fls|fprint\w*)$/.test(value))) throw new Unsafe();
      return;
    }
    case "sed": case "gsed": {
      allSafe();
      const parsed = sedScripts(values);
      if (!parsed || parsed.inPlace || parsed.scriptFile) throw new Unsafe();
      for (const script of parsed.scripts) {
        const effects = exact(args[script.index]!) ? sedEffects(script.text) : null;
        if (!effects || effects.runs || !effects.writes.every(writesTo)) throw new Unsafe();
      }
      return;
    }
    case "awk": case "gawk": case "mawk": case "nawk": {
      allSafe();
      if (values.some((value) => value === "-f" || value === "-i" || value.startsWith("--include") || value.startsWith("--load"))) throw new Unsafe();
      for (const value of values) {
        const effects = awkEffects(value);
        if (effects.runs || !effects.writes.every(writesTo)) throw new Unsafe();
      }
      return;
    }
    case "ufw":
      allExact();
      if (values[0] !== "status" || values.slice(1).some((value) => !/^(verbose|numbered)$/.test(value))) throw new Unsafe();
      return;
    case "firewall-cmd":
      allExact();
      if (!values.some((value) => /^--(list|get|state|query|info)/.test(value)) || !values.every((value) => /^--(list-[\w-]+|get-[\w-]+|state|(query|info)-[\w-]+(=\S+)?|zone=[\w-]+|permanent)$/.test(value))) throw new Unsafe();
      return;
    case "iptables": case "ip6tables": case "iptables-legacy": case "iptables-nft": case "ip6tables-legacy": case "ip6tables-nft": {
      allExact();
      // Listing only: -S/-L with display flags, a table and a chain; -Z (zero counters) and every change are refused.
      let lists = false;
      for (let i = 0; i < values.length; i++) {
        const value = values[i]!;
        if (/^-[SLnvx]+$/.test(value)) { lists ||= /[SL]/.test(value); continue; }
        if (/^--(list|list-rules|numeric|verbose|exact|line-numbers|wait)$/.test(value)) { lists ||= value.startsWith("--list"); continue; }
        if (value === "-t" || value === "--table") { i++; continue; }
        if (value === "-w") continue;
        if (value.startsWith("-")) throw new Unsafe();
      }
      if (!lists) throw new Unsafe();
      return;
    }
    case "iptables-save": case "ip6tables-save":
      allExact();
      if (values.some((value, i) => !/^(-c|--counters|-t|--table)$/.test(value) && !/^(-t|--table)$/.test(values[i - 1] ?? ""))) throw new Unsafe();
      return;
    case "nft": {
      allExact();
      let i = 0;
      while (i < values.length && /^(-[anjsty]+|--(handle|numeric|json|stateless|terse))$/.test(values[i]!)) i++;
      if (values[i] !== "list") throw new Unsafe();
      return;
    }
    case "sshd":
      // -T and -t test and print the configuration, -V the version; without them sshd starts a server.
      allExact();
      if (values.length === 1 && values[0] === "-V") return;
      if (!values.some((value) => value === "-T" || value === "-t") || values.some((value, i) => !/^(-T|-t|-G|-C|-f)$/.test(value) && !/^(-C|-f)$/.test(values[i - 1] ?? ""))) throw new Unsafe();
      return;
    case "crontab":
      allExact();
      if (!values.includes("-l") || values.some((value, i) => value !== "-l" && value !== "-u" && values[i - 1] !== "-u")) throw new Unsafe();
      return;
    case "git": return checkGit(args, context);
    case "docker": case "podman": case "docker-compose": return checkDocker(program, args, stdin, context);
    case "kubectl": case "oc": {
      const inner = kubectlExecCommand(args);
      if (!inner || context.depth >= MAX_DEPTH) throw new Unsafe();
      return checkProgram(inner, { text: null, expands: false }, { ...context, depth: context.depth + 1, cwd: null, local: false });
    }
    case "systemctl": case "journalctl":
      allExact();
      if (!showsWith(program, ` ${values.join(" ")}`)) throw new Unsafe();
      return;
    case "curl": return checkCurl(args, context);
    case "wget": return checkWget(args, context);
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
    case "rm": case "mkdir": case "touch": case "tee": case "cp": case "mv": return checkScratch(program, args, context);
    case "bash": case "sh": case "zsh": case "dash": case "ksh": return checkShell(args, stdin, context);
    case "ssh": return checkSsh(args, stdin, context);
    case "orb": return checkOrb(args, stdin, context);
    default:
      if (/^python(3(\.\d+)?)?$/.test(program)) return checkPython(args, stdin, context);
      // `tool --version`: only options, so no script or package is named, and an interpreter only on its own.
      if (/^[A-Za-z0-9._-]+$/.test(program) && args.length > 0 && args.length <= 4 && values.some((value) => value === "--help" || value === "--version") && args.every(exact) && values.every((value) => /^-[A-Za-z0-9._-]+$/.test(value) && value !== "--") && (!RUNS_CODE.test(program) || args.length === 1)) return;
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
  if (rest.some((value) => value.startsWith("--output") || value === "-O" || value.startsWith("--open-files-in-pager") || value.startsWith("--ext-diff") || /^--(upload-pack|receive-pack|exec)(=|$)/.test(value)) || (sub === "ls-remote" && rest.includes("-u"))) throw new Unsafe();
  if (sub === "worktree" || sub === "stash") { if (rest[0] !== "list") throw new Unsafe(); return; }
  if (sub === "config") {
    if (!rest.some((value) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(value)) || rest.some((value) => /^--(unset|unset-all|add|replace-all|edit|rename-section|remove-section)$/.test(value))) throw new Unsafe();
    return;
  }
  if (sub === "branch" || sub === "tag") {
    if (rest.some((value) => GIT_BRANCH_WRITES.has(value) || (sub === "tag" && /^-[asumFfe]/.test(value)))) throw new Unsafe();
    // A word that isn't an option names a branch or tag to create, unless the command lists: `--list 'feat/*'`, `--contains HEAD`.
    const lists = rest.some((value) => /^(-l|--list|-a|--all|-r|--remotes|--contains|--no-contains|--merged|--no-merged|--points-at)(=|$)/.test(value) || /^-[arvl]+$/.test(value) && /l/.test(value));
    const takesValue = /^(--contains|--no-contains|--merged|--no-merged|--points-at|--sort|--format|--color|--column)$/;
    const named = rest.filter((value, at) => !value.startsWith("-") && !takesValue.test(rest[at - 1] ?? ""));
    if (named.length && !lists) throw new Unsafe();
  }
  if (sub === "remote" && rest.length && !/^(-v|--verbose|show|get-url)$/.test(rest[0]!)) throw new Unsafe();
  if (sub === "fetch" && rest.some((value) => GIT_FETCH_WRITES.has(value) || value.includes(":") || value.startsWith("+"))) throw new Unsafe();
  if (sub === "reflog" && rest.some((value) => /^(expire|delete|drop)$/.test(value))) throw new Unsafe();
}

/** docker's options before the subcommand that pick a machine or change logging, and whether they take a value. */
const DOCKER_GLOBAL = /^(--context|-c|--host|-H|--log-level|-l)$/;
const DOCKER_GLOBAL_FLAG = /^(-D|--debug|--context=\S+|--host=\S+|--log-level=\S+)$/;

function checkDocker(program: string, words: readonly Word[], stdin: Stdin | null, context: Context): void {
  // `docker --context prod ps`: reading on another machine is still reading.
  let start = 0;
  while (start < words.length && words[start]!.value.startsWith("-")) {
    if (!exact(words[start]!)) throw new Unsafe();
    if (DOCKER_GLOBAL.test(words[start]!.value)) { if (!words[start + 1] || !exact(words[start + 1]!)) throw new Unsafe(); start += 2; continue; }
    if (DOCKER_GLOBAL_FLAG.test(words[start]!.value)) { start++; continue; }
    throw new Unsafe();
  }
  const args = words.slice(start);
  const inner = dockerExecCommand(program, args);
  if (inner) {
    if (context.depth >= MAX_DEPTH) throw new Unsafe();
    const interactive = args.some((arg) => /^-[a-zA-Z]*i|^--interactive$/.test(arg.value));
    return checkProgram(inner, interactive ? stdin : { text: "", expands: false }, { ...context, depth: context.depth + 1, cwd: null, local: false });
  }
  const values = args.map((arg) => arg.value);
  const [sub, sub2] = program === "docker-compose" ? ["compose", values[0]] : [values[0], values[1]];
  if (!sub || !args[0] || !exact(args[0])) throw new Unsafe();
  // These only show things, whatever else they're given (`docker logs "$NAME"`): global options, the only ones that
  // pick another host, come before the subcommand.
  if (DOCKER_READS.has(sub)) return;
  const group = DOCKER_GROUP_READS[sub];
  const sub2Word = program === "docker-compose" ? args[0] : args[1];
  if (group && sub2 && sub2Word && exact(sub2Word) && group.has(sub2)) return;
  throw new Unsafe();
}

const DOCKER_EXEC_VALUES = /^(-e|--env|--env-file|-u|--user|-w|--workdir|--detach-keys|--index)$/;

/**
 * The command `docker exec`, `docker container exec` or `docker compose exec`
 * runs inside the container, as argv; null for any other docker command, or
 * when the words before it aren't exact.
 */
export function dockerExecCommand(program: string, args: readonly Word[]): Word[] | null {
  const values = args.map((arg) => arg.value);
  let i = 0;
  if (program === "docker-compose") {
    if (values[0] !== "exec") return null;
    i = 1;
  } else if (values[0] === "exec") i = 1;
  else if ((values[0] === "container" || values[0] === "compose") && values[1] === "exec") i = 2;
  else return null;
  for (; i < args.length; i++) {
    if (!exact(args[i]!)) return null;
    const value = values[i]!;
    if (value === "--") { i++; break; }
    if (!value.startsWith("-")) break;
    if (DOCKER_EXEC_VALUES.test(value)) i++;
  }
  // The container (or service), then the command.
  const target = args[i];
  if (!target || !exact(target)) return null;
  const inner = args.slice(i + 1);
  return inner.length ? inner : null;
}

/** The command `kubectl exec … -- command` runs in the pod; null for anything else, or when the words before it aren't exact. */
export function kubectlExecCommand(args: readonly Word[]): Word[] | null {
  const separator = args.findIndex((arg) => arg.value === "--" && arg.literal);
  if (separator < 0 || !args.slice(0, separator).every(exact)) return null;
  const before = args.slice(0, separator).map((arg) => arg.value);
  const valueOptions = /^(-n|--namespace|-c|--container|--context|--kubeconfig|--cluster|--user|-f|--filename|--pod-running-timeout)$/;
  const plain = before.filter((value, i) => !value.startsWith("-") && !valueOptions.test(before[i - 1] ?? ""));
  if (plain[0] !== "exec" || plain.length !== 2) return null;
  const inner = args.slice(separator + 1);
  return inner.length ? inner : null;
}

/** The commands `find -exec/-execdir/-ok/-okdir … ;` runs on what it finds; words is null when one has no end. */
export function findRuns(args: readonly Word[]): { words: Word[] | null }[] {
  const runs: { words: Word[] | null }[] = [];
  for (let i = 0; i < args.length; i++) {
    if (!/^-(exec|execdir|ok|okdir)$/.test(args[i]!.value)) continue;
    const end = args.findIndex((arg, at) => at > i && (arg.value === ";" || (arg.value === "+" && args[at - 1]?.value === "{}")));
    runs.push({ words: end < 0 || end === i + 1 ? null : args.slice(i + 1, end) });
    if (end < 0) break;
    i = end;
  }
  return runs;
}

/**
 * A URL curl sends to something other than a web server: `gopher://` and `dict://` write raw bytes to any port
 * (a Redis `FLUSHALL`), `file://` reads any file, `smb://` and `ftp://` upload. Only http and https are known.
 */
export function otherScheme(value: string): boolean {
  return [...value.matchAll(/([^\s=:'"]*):\/\//g)].some((match) => !/^https?$/i.test(match[1]!));
}

const CURL_VALUE_FLAGS = new Set("AbcCdDeEFHKmoQrtTuUwxXyYz");
const CURL_PROXY = /^--(proxy|preproxy|socks4|socks4a|socks5|socks5-hostname)$/;

/**
 * curl's words without its proxy options: `-x socks5://h:1080` names the proxy
 * the request goes through, whose scheme says how to reach it, not what's fetched.
 */
export function withoutCurlProxies(values: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (value.startsWith("--")) {
      const [flag, inline] = value.split(/=(.*)/s);
      if (CURL_PROXY.test(flag!)) { if (inline === undefined) i++; continue; }
      out.push(value);
      continue;
    }
    if (value.startsWith("-") && value.length > 1) {
      // The first flag in a cluster that takes a value takes the rest of it, or the next word.
      const at = [...value.slice(1)].findIndex((flag) => CURL_VALUE_FLAGS.has(flag)) + 1;
      if (at > 0 && value[at] === "x") {
        if (at === value.length - 1) i++;
        continue;
      }
    }
    out.push(value);
  }
  return out;
}

function checkCurl(args: readonly Word[], context: Context): void {
  if (!args.every((arg) => argSafe(arg, context))) throw new Unsafe();
  const values = args.map((arg) => arg.value);
  if (withoutCurlProxies(values).some(otherScheme)) throw new Unsafe();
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

/** wget that only fetches to stdout or scratch: `wget -qO- url`. */
function checkWget(args: readonly Word[], context: Context): void {
  if (!args.every((arg) => argSafe(arg, context))) throw new Unsafe();
  const values = args.map((arg) => arg.value);
  let output: string | null = null;
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (value.startsWith("--")) {
      const [flag, inline] = value.split(/=(.*)/s);
      if (flag === "--output-document") { output = inline ?? values[++i] ?? ""; continue; }
      if (flag === "--method" && /^(GET|HEAD)$/i.test(inline ?? values[i + 1] ?? "")) { if (inline === undefined) i++; continue; }
      if (/^--(quiet|no-verbose|verbose|spider|server-response|no-check-certificate|timeout|tries|wait|header|user-agent|max-redirect|https-only|inet4-only|inet6-only|show-progress|progress|no-hsts|retry-connrefused|read-timeout|connect-timeout|dns-timeout|compression)$/.test(flag!)) {
        if (inline === undefined && /^--(timeout|tries|wait|header|user-agent|max-redirect|progress|read-timeout|connect-timeout|dns-timeout|compression)$/.test(flag!)) i++;
        continue;
      }
      throw new Unsafe();
    }
    if (value.startsWith("-") && value.length > 1) {
      for (let at = 1; at < value.length; at++) {
        const flag = value[at]!;
        if (flag === "O") { output = value.slice(at + 1) || (values[++i] ?? ""); break; }
        if (flag === "T" || flag === "t" || flag === "U" || flag === "e") { if (at === value.length - 1) i++; break; }
        if (!"qvnS46".includes(flag)) throw new Unsafe();
      }
      continue;
    }
  }
  // Without -O, wget saves the page in the current folder.
  if (output === null || !writesTo(output)) throw new Unsafe();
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

/** A script a command names by path: one this command wrote, or a local file the server reads. */
function namedScript(word: Word, context: Context): string | null {
  if (!word.literal) return null;
  const written = context.files.get(word.value);
  if (written !== undefined) return written;
  const path = context.local ? joinPath(context.cwd, word.value) : null;
  return path ? readScript(path) : null;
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
    // A script file is known when this command wrote it, or the server can read it.
    script = mode !== undefined ? namedScript(args[i]!, context) : null;
  }
  if (script === null || !pythonReads(script, context.depth)) throw new Unsafe();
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
  if (command !== null) { if (!readsOnly(command, context.depth + 1, stdin, context.cwd, context.local)) throw new Unsafe(); return; }
  // A script file is known when this command wrote it, or the server can read it; without one the shell reads its script from stdin.
  if (i < values.length && !fromStdin) {
    const written = namedScript(args[i]!, context);
    if (written === null || !readsOnly(written, context.depth + 1, null, context.cwd, context.local)) throw new Unsafe();
    return;
  }
  const script = scriptText(stdin);
  if (script === null || !readsOnly(script, context.depth + 1, null, context.cwd, context.local)) throw new Unsafe();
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
export function sshCommandWords(args: readonly Word[]): { host: Word; command: Word[] } | null {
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
  // Files the remote script names are the other machine's, so none are read here.
  if (remote.trim()) {
    if (!readsOnly(remote, context.depth + 1, stdin, null, false)) throw new Unsafe();
    return;
  }
  // No command: the remote login shell runs what comes on stdin.
  const script = scriptText(stdin);
  if (script === null || !readsOnly(script, context.depth + 1, null, null, false)) throw new Unsafe();
}

function checkSsh(args: readonly Word[], stdin: Stdin | null, context: Context): void {
  // -G prints the configuration it would use and connects nowhere.
  if (args.length === 2 && args[0]!.value === "-G" && args.every(exact)) return;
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
  checkProgram(args.slice(i), stdin, { ...context, depth: context.depth + 1, cwd: null, local: false });
}

/** Scratch work: creating, copying into and removing named items in the temp folders. */
function checkScratch(program: string, args: readonly Word[], context: Context): void {
  if (!args.every(exact)) throw new Unsafe();
  const plain = args.map((arg) => arg.value).filter((value) => !value.startsWith("-"));
  if (!plain.length) throw new Unsafe();
  const written = program === "cp" ? plain.slice(-1) : plain;
  if ((program === "cp" || program === "mv") && plain.length < 2) throw new Unsafe();
  if (!written.every((path) => scratchItem(path, context))) throw new Unsafe();
}
