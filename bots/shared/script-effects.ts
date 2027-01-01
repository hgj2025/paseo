import type { Effect } from "./effects";

// What a Python, JavaScript, Perl, Ruby, PHP or Lua script changes, read from
// its calls: files it deletes, overwrites or edits, commands it runs, web
// requests and SQL it sends. Text inside string literals is data, so a script
// that writes code mentioning `rm -rf` or `DELETE FROM` into a file doesn't
// count as doing either; only calls do. A path the script builds from literals
// and plain variables is followed; one it can't pin down counts as outside.

export type Language = "python" | "javascript" | "perl" | "ruby" | "php" | "lua";

export interface ScriptHost {
  remote: boolean;
  home: string | null;
  cwds: string[] | null;
  /** Effects of a shell command the script runs, in `cwd` (undefined: the script's own folder). */
  shell(command: string, cwd?: string | null): Effect[];
  /** Effects of changing a path, as the shell's checks see it; null for a path that can't be known. */
  change(how: "remove" | "overwrite" | "replace" | "edit" | "move", path: string | null): Effect[];
  /** Whether a database file is the workspace's own. */
  database(path: string): boolean;
  /** The script file's own path, when it was run from one. */
  file?: string;
  /** Every value each of sys.argv's words can have (null for one that can't be known), when the command line is known. */
  argv?: (string[] | null)[];
}

const MAX_SCRIPT = 256 * 1024;

export function scriptEffects(language: Language, script: string, host: ScriptHost): Effect[] {
  if (script.length > MAX_SCRIPT) return [{ kind: "unclear", reason: "runs a script too long to read" }];
  if (language === "python") return pythonEffects(script, host);
  if (language === "javascript") return javascriptEffects(script, host);
  return roughEffects(language, script, host);
}

// ---------------------------------------------------------------------------
// Reading code: strings and comments set aside, calls found.

interface Literal {
  start: number;
  end: number;
  value: string;
  /** An f-string or template literal: `{name}` / `${name}` in it are filled in. */
  template: boolean;
}

interface Source {
  text: string;
  /** The text with string contents and comments blanked, offsets unchanged. */
  code: string;
  literals: Literal[];
}

function read(text: string, language: Language): Source {
  const code = text.split("");
  const literals: Literal[] = [];
  const hashComments = language !== "javascript" && language !== "lua";
  const blank = (from: number, to: number) => { for (let i = from; i < to; i++) if (code[i] !== "\n") code[i] = " "; };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if ((hashComments && ch === "#" && language !== "php") || (language === "php" && ch === "#")) {
      const end = text.indexOf("\n", i);
      blank(i, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end;
      continue;
    }
    if ((language === "javascript" || language === "php") && ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const end = text[i + 1] === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2) + 2;
      const stop = end <= 1 || end < 0 ? text.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (language === "lua" && ch === "-" && text[i + 1] === "-") {
      const end = text.indexOf("\n", i);
      blank(i, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (ch === "'" || ch === '"' || (ch === "`" && (language === "javascript" || language === "ruby" || language === "perl" || language === "php"))) {
      let prefix = "";
      if (language === "python") for (let back = i - 1; back >= 0 && back >= i - 2 && /[rbfuRBFU]/.test(text[back]!); back--) prefix = text[back]! + prefix;
      const triple = language === "python" && text.slice(i, i + 3) === ch.repeat(3);
      const quote = triple ? ch.repeat(3) : ch;
      const raw = /r/i.test(prefix);
      let j = i + quote.length;
      let value = "";
      while (j < text.length && text.slice(j, j + quote.length) !== quote) {
        if (text[j] === "\\" && !raw && j + 1 < text.length) {
          const next = text[j + 1]!;
          value += next === "n" ? "\n" : next === "t" ? "\t" : next;
          j += 2;
          continue;
        }
        if (!triple && text[j] === "\n" && ch !== "`") break;
        value += text[j];
        j++;
      }
      const end = Math.min(text.length, j + quote.length);
      literals.push({ start: i - prefix.length, end, value, template: /f/i.test(prefix) || ch === "`" });
      blank(i + quote.length, j);
      i = end;
      continue;
    }
    i++;
  }
  return { text, code: code.join(""), literals };
}

interface Call {
  /** The callee as written: `os.remove`, `.unlink` for a method on an expression. */
  name: string;
  start: number;
  /** The argument spans, split at top-level commas. */
  args: [number, number][];
  /** The expression a method is called on. */
  receiver: [number, number] | null;
  end: number;
}

function calls(source: Source): Call[] {
  const found: Call[] = [];
  const { code } = source;
  for (const match of code.matchAll(/(\.?\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const args: [number, number][] = [];
    let depth = 0;
    let from = open + 1;
    let end = -1;
    for (let i = open + 1; i < code.length; i++) {
      const ch = code[i]!;
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0) { if (code.slice(from, i).trim()) args.push([from, i]); end = i + 1; break; }
        depth--;
      } else if (ch === "," && depth === 0) { args.push([from, i]); from = i + 1; }
    }
    if (end < 0) continue;
    const name = match[1]!.replace(/\s+/g, "");
    let receiver: [number, number] | null = null;
    if (name.startsWith(".")) {
      // `Path("x").unlink()`, `p.unlink()`, `(base / "x").unlink()`.
      let at = match.index - 1;
      while (at >= 0 && /\s/.test(code[at]!)) at--;
      let start = at + 1;
      if (code[at] === ")" || code[at] === "]") {
        let level = 0;
        for (; at >= 0; at--) {
          if (code[at] === ")" || code[at] === "]") level++;
          else if (code[at] === "(" || code[at] === "[") { level--; if (level === 0) break; }
        }
        start = at;
        at--;
      }
      while (at >= 0 && /[\w$.]/.test(code[at]!)) at--;
      start = Math.min(start, at + 1);
      if (start <= match.index) receiver = [start, match.index];
    }
    found.push({ name, start: match.index, args, receiver, end });
  }
  return found;
}

function slice(source: Source, span: [number, number]): string {
  return source.code.slice(span[0], span[1]).trim();
}

/** A keyword argument's span: `mode="w"` → the span of `"w"`. */
function keyword(source: Source, call: Call, name: string): [number, number] | null {
  for (const span of call.args) {
    const text = source.code.slice(span[0], span[1]);
    const match = new RegExp(`^\\s*${name}\\s*[=:]\\s*`).exec(text);
    if (match) return [span[0] + match[0].length, span[1]];
  }
  return null;
}

function positional(source: Source, call: Call, index: number): [number, number] | null {
  const plain = call.args.filter((span) => !/^\s*[A-Za-z_]\w*\s*=(?!=)/.test(source.code.slice(span[0], span[1])));
  return plain[index] ?? null;
}

// ---------------------------------------------------------------------------
// Values: what an expression that names a path or a command comes to.

interface Scope {
  source: Source;
  host: ScriptHost;
  vars: Map<string, string[] | null>;
  language: Language;
}

function literalAt(scope: Scope, start: number, end: number): Literal | null {
  const text = scope.source.code.slice(start, end);
  const lead = start + (text.length - text.trimStart().length);
  const trail = end - (text.length - text.trimEnd().length);
  return scope.source.literals.find((literal) => literal.start === lead && literal.end === trail) ?? null;
}

function fill(scope: Scope, literal: Literal): string[] | null {
  if (!literal.template) return [literal.value];
  const pattern = scope.language === "javascript" ? /\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g : /\{\s*([A-Za-z_]\w*)\s*\}/g;
  if ((scope.language === "javascript" ? /\$\{/ : /\{/).test(literal.value.replace(pattern, ""))) return null;
  let results = [literal.value];
  for (const match of literal.value.matchAll(pattern)) {
    const values = scope.vars.get(match[1]!);
    if (!values) return null;
    results = results.flatMap((result) => values.map((value) => result.replace(match[0], value)));
    if (results.length > 16) return null;
  }
  return results;
}

/** Splits at a top-level operator, outside brackets; strings are already blank. */
function splitTop(text: string, operator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (depth === 0 && text.startsWith(operator, i) && !(operator === "/" && (text[i + 1] === "/" || text[i - 1] === "/"))) { parts.push(text.slice(from, i)); from = i + operator.length; }
  }
  parts.push(text.slice(from));
  return parts;
}

function joinPaths(parts: string[][]): string[] | null {
  let results = [""];
  for (const options of parts) {
    results = results.flatMap((result) => options.map((option) => (option.startsWith("/") || !result ? option : `${result.replace(/\/+$/, "")}/${option}`)));
    if (results.length > 16) return null;
  }
  return results;
}

/** Every value an expression in the script can have, or null when that can't be known. */
function evaluate(scope: Scope, start: number, end: number, depth = 0): string[] | null {
  if (depth > 8) return null;
  const { code } = scope.source;
  const raw = code.slice(start, end);
  const lead = start + (raw.length - raw.trimStart().length);
  const trail = end - (raw.length - raw.trimEnd().length);
  const text = code.slice(lead, trail);
  if (!text) return null;
  const literal = literalAt(scope, lead, trail);
  if (literal) return fill(scope, literal);
  if (/^\(.*\)$/s.test(text) && splitTop(text.slice(1, -1), ",").length === 1) return evaluate(scope, lead + 1, trail - 1, depth + 1);
  // `a + b` joins strings; `Path(a) / "b"` joins paths.
  for (const operator of ["+", "/"]) {
    const parts = splitTop(text, operator);
    if (parts.length < 2) continue;
    const values: string[][] = [];
    let at = lead;
    for (const part of parts) {
      const value = evaluate(scope, at, at + part.length, depth + 1);
      if (!value) return null;
      values.push(value);
      at += part.length + operator.length;
    }
    if (operator === "/") return joinPaths(values);
    let results = [""];
    for (const options of values) { results = results.flatMap((result) => options.map((option) => result + option)); if (results.length > 16) return null; }
    return results;
  }
  // `sys.argv[1]`, `process.argv[2]`: a word of the command line that ran the script.
  const argv = /^(?:sys\.argv|process\.argv)\s*\[\s*(\d+)\s*\]$/.exec(text);
  if (argv) {
    const index = Number(argv[1]) - (text.startsWith("process") ? 1 : 0);
    return index >= 0 ? (scope.host.argv?.[index] ?? null) : null;
  }
  // The script's own file: `__file__`, `__dirname`, `import.meta.url`.
  const file = scope.host.file && !scope.host.remote ? scope.host.file : null;
  if (/^(__file__|__filename|import\.meta\.filename)$/.test(text)) return file ? [file] : null;
  if (/^(__dirname|import\.meta\.dirname)$/.test(text)) return file ? [file.slice(0, file.lastIndexOf("/")) || "/"] : null;
  if (text === "import.meta.url") return file ? [`file://${file}`] : null;
  if (/^[A-Za-z_$][\w$]*$/.test(text)) return scope.vars.get(text) ?? null;
  const call = /^([A-Za-z_$][\w$.]*)\s*\(/.exec(text);
  const suffix = /^(.*)\.\s*(resolve|absolute|expanduser|as_posix|absolute_path|normalize)\s*\(\s*\)$/s.exec(text);
  if (suffix && !call?.[1]?.match(/^(path|os\.path)\./)) return evaluate(scope, lead, lead + suffix[1]!.length, depth + 1)?.map((value) => expandHome(scope, value)) ?? null;
  if (call && text.endsWith(")")) {
    const name = canonicalPath(scope, call[1]!);
    const inner = splitTop(text.slice(call[0].length, -1), ",");
    const args: string[][] = [];
    let at = lead + call[0].length;
    for (const part of inner) {
      if (part.trim() && !/^\s*[A-Za-z_]\w*\s*=/.test(part)) {
        const value = evaluate(scope, at, at + part.length, depth + 1);
        if (!value) return null;
        args.push(value);
      }
      at += part.length + 1;
    }
    // Node's path functions and Python's normpath/abspath settle `..` in the text, before the file system sees it.
    if (/^(path\.join|path\.posix\.join|path\.normalize|os\.path\.normpath)$/.test(name)) return args.length ? joinPaths(args)?.map(settle) ?? null : [""];
    if (/^(os\.path\.join|posixpath\.join|Path|pathlib\.Path|PurePath|PosixPath|pathlib\.PurePath|str|os\.fspath|String|File\.join)$/.test(name)) return args.length ? joinPaths(args) : [""];
    if (/^(os\.path\.(abspath|realpath)|path\.resolve)$/.test(name)) return joinPaths([...(scope.host.cwds ? [scope.host.cwds] : [[]]), ...args])?.map(settle) ?? null;
    if (/^(url\.)?fileURLToPath$/.test(name)) return args[0]?.every((value) => value.startsWith("file:///")) ? args[0].map((value) => value.slice("file://".length)) : null;
    if (/^(os\.path\.expanduser|File\.expand_path)$/.test(name)) return args[0]?.map((value) => expandHome(scope, value)) ?? null;
    if (/^(Path\.home|os\.homedir|pathlib\.Path\.home)$/.test(name)) return scope.host.home && !scope.host.remote ? [scope.host.home] : null;
    if (/^(os\.getcwd|Path\.cwd|process\.cwd|pathlib\.Path\.cwd|Dir\.pwd|getcwd)$/.test(name)) return scope.host.cwds;
    if (/^(os\.path\.dirname|path\.dirname)$/.test(name)) return args[0]?.map((value) => value.slice(0, value.lastIndexOf("/")) || "/") ?? null;
    if (/^(os\.path\.basename|path\.basename)$/.test(name)) return args[0]?.map((value) => value.slice(value.lastIndexOf("/") + 1)) ?? null;
  }
  return null;
}

/** `a/b/../c` as `a/c`, the way path.join and normpath write it. */
function settle(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") { if (out.length && out.at(-1) !== ".." && out.at(-1) !== "") out.pop(); else if (out.at(-1) !== "") out.push(".."); }
    else if (part !== "." || !out.length) out.push(part);
  }
  return out.join("/") || (path.startsWith("/") ? "/" : ".");
}

/** `join`, `resolve` and `dirname` imported from node's path module, as `path.join` and so on. */
function canonicalPath(scope: Scope, name: string): string {
  if (scope.language !== "javascript" || !/^(join|resolve|dirname|basename|normalize|fileURLToPath)$/.test(name)) return name;
  const imported = new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["'](node:)?(path|url)["']|\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=\\s*require\\(\\s*["'](node:)?(path|url)["']`);
  const match = imported.exec(scope.source.text);
  if (!match) return name;
  return (match[2] ?? match[4]) === "url" ? `url.${name}` : `path.${name}`;
}

function expandHome(scope: Scope, value: string): string {
  return scope.host.home && !scope.host.remote ? value.replace(/^~(?=\/|$)/, scope.host.home) : value;
}

/** Names the script gives plain values: `p = "src/a.ts"`, `const out = path.join(dir, "x")`. Any other assignment makes a name unknown. */
function variables(scope: Scope): Map<string, string[] | null> {
  const vars = scope.vars;
  const { code } = scope.source;
  const poison = (name: string) => vars.set(name, null);
  // A statement starts a line or follows a `;`.
  const assign = scope.language === "javascript" ? /(?:^|;)[ \t]*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/gm : /(?:^|;)[ \t]*([A-Za-z_]\w*)\s*(?::[^=\n;]+)?=(?!=)\s*/gm;
  for (const match of code.matchAll(assign)) {
    const name = match[1]!;
    const start = match.index + match[0].length;
    // A value can run over a few lines while its brackets are open: `resolve(\n  root,\n  "x",\n)`.
    const depthOf = (text: string) => text.split("").reduce((depth, ch) => depth + ("([{".includes(ch) ? 1 : ")]}".includes(ch) ? -1 : 0), 0);
    let end = code.indexOf("\n", start);
    if (end < 0) end = code.length;
    for (let lines = 0; lines < 12 && end < code.length && depthOf(code.slice(start, end)) > 0; lines++) {
      const next = code.indexOf("\n", end + 1);
      end = next < 0 ? code.length : next;
    }
    const line = splitTop(code.slice(start, end), ";")[0]!.trimEnd();
    const balanced = depthOf(line) === 0;
    const value = balanced ? evaluate(scope, start, start + line.length) : null;
    const before = vars.get(name);
    if (!value || before === null) poison(name);
    else vars.set(name, [...new Set([...(before ?? []), ...value])]);
  }
  const others = scope.language === "javascript"
    ? [/\b([A-Za-z_$][\w$]*)\s*(\+|-|\*|\/|\|\||&&|\?\?)=/g, /\bfor\s*\(\s*(?:const|let|var)?\s*([A-Za-z_$][\w$]*)/g, /\bfunction\s*[\w$]*\s*\(([^)]*)\)/g, /\(([^()]*)\)\s*=>/g, /\b([A-Za-z_$][\w$]*)\s*=>/g, /\b(?:const|let|var)\s*[[{]([^=]*)[\]}]\s*=/g]
    : [/\b([A-Za-z_]\w*)\s*(\+|-|\*|\/|\||&|%)=/g, /\bfor\s+([\w, ]+?)\s+in\b/g, /\bas\s+([A-Za-z_]\w*)/g, /\blambda\s+([^:]*):/g, /^[ \t]*([\w, ]+,[\w ]*)=(?!=)/gm, /\(\s*([A-Za-z_]\w*)\s*:=/g, /\bglobal\s+([\w, ]+)/g];
  for (const pattern of others) {
    for (const match of code.matchAll(pattern)) {
      // `for f in ["a.ts", "b.ts"]:` takes each of the values in turn.
      const values = scope.language === "python" && pattern.source.startsWith("\\bfor") ? loopValues(scope, match[1]!, match.index + match[0].length) : null;
      if (values) {
        const before = vars.get(match[1]!);
        if (before !== null) vars.set(match[1]!, [...new Set([...(before ?? []), ...values])]);
        continue;
      }
      for (const name of match[1]!.split(/[,\s=:]+/)) if (/^[A-Za-z_$][\w$]*$/.test(name)) poison(name);
    }
  }
  if (scope.language === "python") parameters(scope);
  else commandLine(scope);
  return vars;
}

/** The values of `for name in [a, b]:` (or a tuple), when there's one name and each item can be known. */
function loopValues(scope: Scope, name: string, at: number): string[] | null {
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  const { code } = scope.source;
  const open = at + (code.slice(at).length - code.slice(at).trimStart().length);
  const close = { "[": "]", "(": ")" }[code[open] ?? ""];
  if (!close) return null;
  let depth = 0;
  let end = -1;
  for (let i = open; i < code.length; i++) {
    if ("([{".includes(code[i]!)) depth++;
    else if (")]}".includes(code[i]!) && --depth === 0) { end = i; break; }
  }
  if (end < 0 || code[end] !== close || !/^[ \t]*:/.test(code.slice(end + 1))) return null;
  const out: string[] = [];
  let from = open + 1;
  for (const part of splitTop(code.slice(open + 1, end), ",")) {
    const to = from + part.length;
    if (part.trim()) {
      const value = evaluate(scope, from, to);
      if (!value) return null;
      out.push(...value);
    }
    from = to + 1;
  }
  return out.length && out.length <= 16 ? out : null;
}

/** `const [input, output] = process.argv.slice(2)`: words of the command line, when no other line gives those names a value. */
function commandLine(scope: Scope): void {
  const { code } = scope.source;
  for (const match of code.matchAll(/^[ \t]*(?:const|let|var)\s*\[([^\]=.]*)\]\s*=\s*process\.argv\.slice\(\s*(\d+)\s*\)\s*(?:as\s+[^;\n]+)?;?[ \t]*$/gm)) {
    const rest = code.slice(0, match.index) + code.slice(match.index + match[0].length);
    match[1]!.split(",").forEach((part, i) => {
      const name = part.trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) return;
      // Given a value anywhere else, it could be anything.
      if (new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}\\s*(\\+|-|\\*|\\/|\\|\\||&&|\\?\\?)?=(?![=>])`).test(rest) || new RegExp(`[[{,(][^\\]\\})]*\\b${name.replace(/\$/g, "\\$")}\\b[^\\]\\})]*[\\]\\}]\\s*=(?!=)`).test(rest)) return;
      const index = Number(match[2]) - 1 + i;
      scope.vars.set(name, scope.host.argv?.[index] ?? null);
    });
  }
}

/**
 * `def edit(p, pairs)` called only as `edit("a.ts", …)` and `edit("b.ts", …)`: p is one of those.
 * A parameter the script also assigns, gives a default, or passes on any other way is unknown.
 */
function parameters(scope: Scope): void {
  const { code } = scope.source;
  const all = calls(scope.source);
  const defs = [...code.matchAll(/\bdef\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/g)];
  const results = new Map<string, string[] | null>();
  for (const def of defs) {
    const params = def[2]!.split(",").map((param) => param.trim()).filter(Boolean);
    const sites = all.filter((call) => call.name === def[1] && !/\bdef\s*$/.test(code.slice(0, call.start)));
    const once = defs.filter((other) => other[1] === def[1]).length === 1 && !new RegExp(`(?<![\\w.])${def[1]}(?!\\s*\\()(?![\\w])`).test(code.replace(/\bdef\s+\w+/g, ""));
    params.forEach((param, index) => {
      const name = /^[A-Za-z_]\w*$/.test(param) ? param : null;
      if (!name) { for (const bad of param.split(/[^\w]+/)) if (bad) results.set(bad, null); return; }
      let values: string[] | null = once && sites.length && scope.vars.get(name) === undefined ? [] : null;
      for (const site of sites) {
        if (!values) break;
        if (site.args.length !== params.length || site.args.some((span) => /^\s*(\*|[A-Za-z_]\w*\s*=(?!=))/.test(code.slice(span[0], span[1])))) { values = null; break; }
        const value = evaluate(scope, site.args[index]![0], site.args[index]![1]);
        values = value ? [...values, ...value] : null;
      }
      const before = results.get(name);
      results.set(name, values && before !== null ? [...new Set([...(before ?? []), ...values])] : null);
    });
  }
  for (const [name, values] of results) scope.vars.set(name, values && values.length <= 16 ? values : null);
}

// ---------------------------------------------------------------------------
// Python.

const PY_REMOVE = /^(os\.(remove|unlink|rmdir|removedirs)|shutil\.rmtree|send2trash\.send2trash)$/;
const PY_COPY = /^shutil\.(copy|copy2|copyfile|copymode|copystat|copytree)$/;
const PY_MAKE = /^os\.(makedirs|mkdir|chmod|chown|lchown|utime|mkfifo|mknod|chflags)$/;
const PY_PROCESS = /^subprocess\.(run|call|check_call|check_output|Popen)$/;
const PY_SHELL = /^(os\.(system|popen)|subprocess\.(getoutput|getstatusoutput)|commands\.getoutput)$/;
const PY_OTHER_RUN = /^(os\.(exec\w*|spawn\w*|posix_spawnp?|startfile)|pty\.spawn|asyncio\.create_subprocess_(exec|shell))$/;
const HTTP_CLIENT = /^(requests|httpx|aiohttp|urllib3|session|sess|s|client|http|api|\w*(session|client|http|api)\w*)$/i;
const SQL_CALL = /^\.(execute|executemany|executescript|exec_driver_sql)$/;

/** `import os as o`, `from shutil import rmtree as r`: what each name in the script stands for. */
function aliases(code: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const match of code.matchAll(/^[ \t]*import\s+([\w., \t]+)$/gm)) {
    for (const part of match[1]!.split(",")) {
      const [module, alias] = part.trim().split(/\s+as\s+/);
      if (module) names.set(alias ?? module.split(".")[0]!, alias ? module : module.split(".")[0]!);
    }
  }
  for (const match of code.matchAll(/^[ \t]*from\s+([\w.]+)\s+import\s+\(?([\w, \t\n]+)\)?/gm)) {
    for (const part of match[2]!.split(",")) {
      const [name, alias] = part.trim().split(/\s+as\s+/);
      if (name) names.set(alias ?? name, `${match[1]}.${name}`);
    }
  }
  return names;
}

function canonical(name: string, names: Map<string, string>): string {
  if (name.startsWith(".")) return name;
  const [head, ...rest] = name.split(".");
  const target = names.get(head!);
  return target ? [target, ...rest].join(".") : name;
}

function pythonEffects(script: string, host: ScriptHost): Effect[] {
  const source = read(script, "python");
  const scope: Scope = { source, host, vars: new Map(), language: "python" };
  const out: Effect[] = [];
  const { code } = source;
  if (/(?<![.\w])(exec|eval|compile)\s*\(|__import__|\bimportlib\b|\bgetattr\s*\(\s*(os|shutil|subprocess|pathlib|sys)\b|\bctypes\b/.test(code)) {
    out.push({ kind: "unclear", reason: "runs Python code built at run time" });
  }
  variables(scope);
  const names = aliases(code);
  const indirect = pythonIndirect(code);
  if (indirect) out.push({ kind: "unclear", reason: `uses ${indirect} without calling it by name, so what it's called on can't be read` });
  const found = calls(source);
  const value = (span: [number, number] | null) => (span ? evaluate(scope, span[0], span[1]) : null);
  const paths = (how: Parameters<ScriptHost["change"]>[0], span: [number, number] | null) => {
    const values = value(span);
    if (!values) out.push(...host.change(how, null));
    else for (const path of values) out.push(...host.change(how, path));
  };
  // Databases opened from files in the workspace are the workspace's own.
  const connects = found.filter((call) => /^(sqlite3|duckdb)\.connect$/.test(canonical(call.name, names)) || /\.connect$/.test(call.name));
  const ownDatabase = connects.length > 0 && connects.every((call) => /^(sqlite3|duckdb)\.connect$/.test(canonical(call.name, names)) && (value(positional(source, call, 0))?.every((path) => host.database(path)) ?? false));
  for (const call of found) {
    const name = canonical(call.name, names);
    const first = positional(source, call, 0);
    const receiver = call.receiver;
    if (PY_REMOVE.test(name) || name === "os.truncate") paths(name === "os.truncate" ? "overwrite" : "remove", first);
    else if (/^\.(unlink|rmdir)$/.test(name) && receiver) paths("remove", receiver);
    // `p.unlink()` on a variable: wherever the variable can point.
    else if (/^[A-Za-z_]\w*\.(unlink|rmdir|write_text|write_bytes|rename|replace|touch|mkdir|chmod|symlink_to|hardlink_to)$/.test(name) && !names.has(name.split(".")[0]!) && !/^(os|shutil|str|self)\./.test(name)) {
      const [variable, method] = name.split(".") as [string, string];
      const how = /^(unlink|rmdir)$/.test(method) ? "remove" : /^(write_text|write_bytes)$/.test(method) ? "overwrite" : /^(rename|replace)$/.test(method) ? "move" : "edit";
      // A string's `.replace("a", "b")` isn't a path's.
      if (method === "replace" && positional(source, call, 1)) continue;
      // Nor is a `.rename(columns=…)` or a datetime's `.replace(tzinfo=…)`: a path's needs a target, or it raises.
      if ((method === "rename" || method === "replace") && !positional(source, call, 0) && !keyword(source, call, "target")) continue;
      const values = scope.vars.get(variable);
      if (!values) out.push(...host.change(how, null));
      else for (const path of values) out.push(...host.change(how, path));
      if (how === "move") paths("replace", first);
    }
    else if (/^(shutil\.move|os\.(rename|replace|renames))$/.test(name)) { paths("move", first); paths("replace", positional(source, call, 1)); }
    else if (/^\.(rename|replace)$/.test(name) && receiver && /^(Path|pathlib\.Path|PurePath)\s*\(/.test(slice(source, receiver))) { paths("move", receiver); paths("replace", first); }
    else if (/^(open|io\.open|codecs\.open|builtins\.open)$/.test(name) || (name === ".open" && receiver && !/^(webbrowser|tarfile|zipfile|gzip|bz2|lzma|wave|shelve|dbm)$/.test(slice(source, receiver)))) {
      const isMethod = name === ".open";
      const modeSpan = keyword(source, call, "mode") ?? positional(source, call, isMethod ? 0 : 1);
      const mode = modeSpan ? value(modeSpan) : ["r"];
      if (!mode) paths("overwrite", isMethod ? receiver : first);
      else if (mode.some((item) => /[wx]/.test(item))) paths("overwrite", isMethod ? receiver : first);
      else if (mode.some((item) => /[a+]/.test(item))) paths("edit", isMethod ? receiver : first);
    }
    else if (/^\.(write_text|write_bytes)$/.test(name) && receiver) paths("overwrite", receiver);
    else if (/^\.(touch|mkdir|chmod|symlink_to|hardlink_to|lchmod)$/.test(name) && receiver) paths("edit", receiver);
    else if (PY_COPY.test(name)) paths(name === "shutil.copytree" && !keyword(source, call, "dirs_exist_ok") ? "edit" : "replace", positional(source, call, 1));
    else if (PY_MAKE.test(name)) paths("edit", first);
    else if (/^os\.(symlink|link)$/.test(name)) paths("edit", positional(source, call, 1));
    else if (PY_PROCESS.test(name)) out.push(...pythonProcess(scope, call));
    else if (PY_SHELL.test(name)) {
      const command = value(first);
      if (!command || command.length !== 1) out.push({ kind: "unclear", reason: "runs a shell command it builds at run time" });
      else out.push(...host.shell(command[0]!));
    }
    else if (PY_OTHER_RUN.test(name)) out.push({ kind: "unclear", reason: `runs a program through ${name}` });
    else out.push(...webAndData(scope, call, name, ownDatabase));
  }
  return out;
}

/** Functions that change files, run programs or send requests. */
const PY_ACTING = "open|Request|urlopen|rmtree|remove|removedirs|unlink|rmdir|system|popen|Popen|rename|renames|truncate|write_text|write_bytes|check_call|check_output|getoutput|getstatusoutput|copyfile|copytree|move|send2trash|delete|execv|execvp|spawnv";

/** `f = open`, `(open)(…)`, `r = u.Request`: an acting function passed around, so its calls can't be read. */
function pythonIndirect(code: string): string | null {
  const body = code.replace(/(^|;)[ \t]*(import|from)\s[^;\n]*/gm, "$1");
  const match = new RegExp(`(?<![\\w])(?<!def\\s+)\\.?(${PY_ACTING})\\b(?!\\s*\\()(?!\\s*=(?!=))`).exec(body);
  return match ? match[1]! : null;
}

function pythonProcess(scope: Scope, call: Call): Effect[] {
  const { source, host } = scope;
  const first = positional(source, call, 0);
  if (!first) return [];
  const shell = keyword(source, call, "shell");
  const usesShell = shell !== null && /^True$/.test(slice(source, shell));
  const cwdSpan = keyword(source, call, "cwd");
  const cwd = cwdSpan ? evaluate(scope, cwdSpan[0], cwdSpan[1]) : undefined;
  const folder = cwd === undefined ? undefined : cwd && cwd.length === 1 ? resolveIn(host, cwd[0]!) : null;
  const text = slice(source, first);
  const built = /^[A-Za-z_]\w*$/.test(text) ? builtList(scope, text, first) : null;
  if (/^[[(]/.test(text) || built) {
    const words: string[] = [];
    const list = built?.list ?? first;
    const listText = slice(source, list);
    let at = list[0] + source.code.slice(list[0], list[1]).indexOf(listText[0]!) + 1;
    for (const part of splitTop(listText.slice(1, -1), ",")) {
      if (part.trim()) {
        const value = evaluate(scope, at, at + part.length);
        words.push(value?.length === 1 ? quote(value[0]!) : '"$__unknown"');
      }
      at += part.length + 1;
    }
    for (const span of built?.appended ?? []) {
      const value = evaluate(scope, span[0], span[1]);
      words.push(value?.length === 1 ? quote(value[0]!) : '"$__unknown"');
    }
    if (!words.length || words[0] === '"$__unknown"') return [{ kind: "unclear", reason: "runs a program it names at run time" }];
    return host.shell(usesShell ? words.map(unquote).join(" ") : words.join(" "), folder);
  }
  const value = evaluate(scope, first[0], first[1]);
  if (!value || value.length !== 1) return [{ kind: "unclear", reason: "runs a command it builds at run time" }];
  return host.shell(usesShell ? value[0]! : quote(value[0]!), folder);
}

/**
 * `args = ["curl", "-sS"]` then `args.append(url)` and `subprocess.run(args)`: the list it ends up as.
 * Only when the name is set once, to a list, and is otherwise only appended to or run.
 */
function builtList(scope: Scope, name: string, use: [number, number]): { list: [number, number]; appended: [number, number][] } | null {
  const { code } = scope.source;
  let list: [number, number] | null = null;
  const appended: [number, number][] = [];
  for (const match of code.matchAll(new RegExp(`(?<![\\w.])${name}(?!\\w)`, "g"))) {
    const at = match.index;
    if (at >= use[0] && at < use[1]) continue;
    const assigned = new RegExp(`^${name}\\s*=(?!=)\\s*\\[`).exec(code.slice(at));
    if (assigned && !list && /(^|\n)[ \t]*$/.test(code.slice(0, at))) {
      const open = at + assigned[0].length - 1;
      let depth = 0;
      for (let i = open; i < code.length; i++) {
        if ("([{".includes(code[i]!)) depth++;
        else if (")]}".includes(code[i]!) && --depth === 0) { list = [open, i + 1]; break; }
      }
      if (!list) return null;
      continue;
    }
    const append = new RegExp(`^${name}\\s*\\.\\s*append\\s*\\(`).exec(code.slice(at));
    const call = append ? calls(scope.source).find((found) => found.start <= at && found.end > at + append[0].length && found.name.endsWith(".append") && code.slice(found.start, at).trim() === "") : undefined;
    if (!call || call.args.length !== 1) return null;
    appended.push(call.args[0]!);
  }
  return list ? { list, appended } : null;
}

function resolveIn(host: ScriptHost, path: string): string | null {
  if (path.startsWith("/")) return path;
  return host.cwds?.length === 1 ? `${host.cwds[0]}/${path}` : null;
}

function quote(word: string): string {
  return /^[\w./:=@%+,-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

function unquote(word: string): string {
  return /^'.*'$/s.test(word) ? word.slice(1, -1).replace(/'\\''/g, "'") : word;
}

/** HTTP requests, API calls that delete, and SQL. */
function webAndData(scope: Scope, call: Call, name: string, ownDatabase: boolean): Effect[] {
  const { source } = scope;
  const receiver = call.receiver ? slice(source, call.receiver) : "";
  const method = (span: [number, number] | null) => (span ? evaluate(scope, span[0], span[1])?.[0]?.toUpperCase() ?? "?" : null);
  const http = (verb: string | null, how: string): Effect[] => {
    if (!verb || /^(GET|HEAD|OPTIONS)$/.test(verb)) return [];
    return [verb === "DELETE" ? { kind: "delete", reason: `sends an HTTP DELETE (${how})` } : { kind: "write", reason: `sends an HTTP ${verb === "?" ? "request it can't read the method of" : verb} (${how})` }];
  };
  const bare = name.replace(/^\./, "");
  const owner = name.startsWith(".") ? receiver.split(/[.(]/)[0] ?? "" : name.split(".").slice(0, -1).join(".");
  const last = bare.split(".").at(-1)!;
  if (/^(delete|post|put|patch)$/.test(last) && (HTTP_CLIENT.test(owner) || /^(requests|httpx|aiohttp|urllib3)$/.test(name.split(".")[0]!))) return http(last.toUpperCase(), name);
  if (last === "delete" && name.startsWith(".")) return [{ kind: "delete", reason: `deletes data through ${receiver || "an API"}` }];
  if (/^(delete_\w+|batch_delete\w*|flushall|flushdb|drop_table|drop_collection|drop_database|purge\w*|destroy)$/.test(last) && name.startsWith(".")) return [{ kind: "delete", reason: `deletes data through ${receiver || "an API"} (${last})` }];
  if (/^(put_object|put_item|upload_file|upload_fileobj|batch_write_item|update_item|insert_one|insert_many|update_one|update_many|replace_one)$/.test(last) && name.startsWith(".")) return [{ kind: "write", reason: `writes data through ${receiver || "an API"} (${last})` }];
  if (/^(delete_one|delete_many|find_one_and_delete|remove)$/.test(last) && /collection|coll|db\b|mongo/i.test(receiver)) return [{ kind: "delete", reason: `deletes data through ${receiver}` }];
  if (last === "request" && (HTTP_CLIENT.test(owner) || /^(requests|httpx|urllib3)/.test(name))) return http(method(positional(source, call, 0)), name);
  if (/^(urllib\.request\.urlopen|urlopen)$/.test(name) && (positional(source, call, 1) || keyword(source, call, "data"))) return http("POST", "urlopen with data");
  if (/^(urllib\.request\.Request|Request)$/.test(name)) return http(method(keyword(source, call, "method")) ?? (positional(source, call, 1) || keyword(source, call, "data") ? "POST" : null), "urllib Request");
  if (SQL_CALL.test(name) || /^\.(raw|sql|query|text)$/.test(name) || name === "text" || name === "sqlalchemy.text") {
    if (ownDatabase) return [];
    const first = positional(source, call, 0);
    const sql = first ? evaluate(scope, first[0], first[1]) : null;
    if (!sql) return SQL_CALL.test(name) ? [{ kind: "unclear", reason: "runs SQL it can't read" }] : [];
    for (const statement of sql) {
      const kind = sqlKind(statement);
      if (kind === "delete") return [{ kind: "delete", reason: "deletes data with SQL" }];
      if (kind === "write") return [{ kind: "write", reason: "writes data with SQL" }];
    }
  }
  return [];
}

/** What SQL does: deletes data, writes it, runs something else, or only reads. */
export function sqlKind(sql: string): "delete" | "write" | "unclear" | null {
  const code = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ").replace(/'(?:''|[^'])*'/g, "''").replace(/\$\$[\s\S]*?\$\$/g, "''");
  if (/^\s*\.(shell|system)\b|^\s*\\!/m.test(code)) return "unclear";
  if (/\bdelete\s+(\w+\s+)?from\b|\bdrop\s+\w+|\btruncate\b|\bdetach\s+delete\b|\bflushall\b|\bflushdb\b/i.test(code)) return "delete";
  if (/\b(insert\s+(or\s+\w+\s+)?into|update\s+\S+\s+set|replace\s+into|merge\s+into|upsert|alter\s+\w+|create\s+\w+|grant\b|revoke\b|copy\s+\S+\s+(from|to)|load\s+data|rename\s+\w+|attach\b|vacuum\b|reindex\b|call\s+\w+|lock\s+tables?|set\s+global)\b/i.test(code)) return "write";
  if (/^\s*\.(output|once|save|backup|import|restore)\b/m.test(code)) return "write";
  return null;
}

// ---------------------------------------------------------------------------
// JavaScript.

const FS_OWNER = /^(fs|fsp|fse|fsExtra|promises|fs\.promises|fsPromises|Deno|Bun)?$/;
const JS_REMOVE = /^(rmSync|rmdirSync|unlinkSync|removeSync|emptyDirSync|rimrafSync|remove|emptyDir|rimraf|del|deleteSync|deleteAsync)$/;
const JS_REMOVE_FS = /^(rm|rmdir|unlink)$/;
const JS_OVERWRITE = /^(writeFileSync|writeFile|outputFileSync|outputFile|writeJsonSync|writeJson|outputJsonSync|outputJson|truncateSync|truncate|createWriteStream|writeTextFile)$/;
const JS_APPEND = /^(appendFileSync|appendFile)$/;
const JS_COPY = /^(copyFileSync|copyFile|cpSync|cp|copySync|copy)$/;
const JS_MOVE = /^(renameSync|rename|moveSync|move)$/;
const JS_MAKE = /^(mkdirSync|mkdir|mkdirp|ensureDirSync|ensureDir|ensureFileSync|ensureFile|symlinkSync|symlink|chmodSync|chmod|chownSync|chown|utimesSync|utimes|linkSync|link)$/;
const JS_PROCESS = /^(exec|execSync|execFile|execFileSync|spawn|spawnSync|fork|execa|execaSync|execaCommand|execaCommandSync)$/;
const JS_HTTP_OWNER = /^(axios|got|ky|superagent|request|http\w*|api\w*|client\w*|\w*Client|\w*Api)$/i;

function javascriptEffects(script: string, host: ScriptHost): Effect[] {
  const source = read(script, "javascript");
  const scope: Scope = { source, host, vars: new Map(), language: "javascript" };
  const out: Effect[] = [];
  const { code } = source;
  // zx's $`…` and Bun.$ run shell text; eval and Function run code.
  if (/(?<![.\w$])(eval|Function)\s*\(|\bnew\s+Function\b|\bvm\.run\w*|\bBun\.\$/.test(code) || source.literals.some((literal) => literal.template && /\$\s*$/.test(script.slice(0, literal.start)))) {
    out.push({ kind: "unclear", reason: "runs JavaScript or shell built at run time" });
  }
  variables(scope);
  const indirect = javascriptIndirect(code, source.text);
  if (indirect) out.push({ kind: "unclear", reason: `uses ${indirect} in a way its calls can't be read` });
  const found = calls(source);
  const value = (span: [number, number] | null) => (span ? evaluate(scope, span[0], span[1]) : null);
  const paths = (how: Parameters<ScriptHost["change"]>[0], span: [number, number] | null) => {
    const values = value(span);
    if (!values) out.push(...host.change(how, null));
    else for (const path of values) out.push(...host.change(how, path));
  };
  const ownDatabase = (() => {
    const opened = [...code.matchAll(/\bnew\s+(?:\w+\.)?(Database|DatabaseSync)\s*\(/g)];
    if (!opened.length) return false;
    return opened.every((match) => {
      const call = found.find((item) => item.start >= match.index && item.start <= match.index + match[0].length);
      const first = call ? positional(source, call, 0) : null;
      return first ? (value(first)?.every((path) => host.database(path)) ?? false) : false;
    });
  })();
  for (const call of found) {
    const parts = call.name.replace(/^\./, "").split(".");
    const last = parts.at(-1)!;
    const owner = call.name.startsWith(".") ? (call.receiver ? slice(source, call.receiver) : "") : parts.slice(0, -1).join(".");
    const first = positional(source, call, 0);
    if (JS_REMOVE.test(last) || (JS_REMOVE_FS.test(last) && FS_OWNER.test(owner))) paths("remove", first);
    else if (JS_MOVE.test(last) && FS_OWNER.test(owner)) { paths("move", first); paths("replace", positional(source, call, 1)); }
    else if (JS_OVERWRITE.test(last) && FS_OWNER.test(owner)) paths(/createWriteStream/.test(last) && /flags\s*:\s*['"]a/.test(source.text.slice(call.start, call.end)) ? "edit" : "overwrite", first);
    else if (JS_APPEND.test(last) && FS_OWNER.test(owner)) paths("edit", first);
    else if (JS_COPY.test(last) && FS_OWNER.test(owner)) paths("replace", positional(source, call, 1));
    else if (JS_MAKE.test(last) && FS_OWNER.test(owner)) paths("edit", /^(symlink|link)/.test(last) ? positional(source, call, 1) : first);
    else if (JS_PROCESS.test(last) && /^(child_process|cp|childProcess|execa|)$/.test(owner)) out.push(...javascriptProcess(scope, call, last));
    else if (last === "fetch" && !owner) {
      const options = positional(source, call, 1);
      const verb = options ? /\bmethod\s*:\s*['"`](\w+)/.exec(source.text.slice(options[0], options[1]))?.[1]?.toUpperCase() ?? (/\bbody\s*:/.test(source.text.slice(options[0], options[1])) ? "POST" : "GET") : "GET";
      if (verb === "DELETE") out.push({ kind: "delete", reason: "sends an HTTP DELETE (fetch)" });
      else if (!/^(GET|HEAD|OPTIONS)$/.test(verb)) out.push({ kind: "write", reason: `sends an HTTP ${verb} (fetch)` });
    }
    else if (/^(delete|del)$/.test(last) && JS_HTTP_OWNER.test(owner.split(/[.(]/)[0] ?? "")) out.push({ kind: "delete", reason: `sends an HTTP DELETE (${owner}.${last})` });
    else if (/^(post|put|patch)$/.test(last) && JS_HTTP_OWNER.test(owner.split(/[.(]/)[0] ?? "")) out.push({ kind: "write", reason: `sends an HTTP ${last.toUpperCase()} (${owner}.${last})` });
    else if (/^(query|execute|exec|run|prepare|all|get)$/.test(last) && call.name.startsWith(".") && !ownDatabase) {
      const sql = first ? value(first) : null;
      for (const statement of sql ?? []) {
        const kind = sqlKind(statement);
        if (kind === "delete") out.push({ kind: "delete", reason: "deletes data with SQL" });
        else if (kind === "write") out.push({ kind: "write", reason: "writes data with SQL" });
      }
    }
  }
  return out;
}

const JS_ACTING = "rmSync|rm|rmdir|rmdirSync|unlink|unlinkSync|writeFile|writeFileSync|rename|renameSync|truncate|truncateSync|exec|execSync|spawn|spawnSync|execFile|execFileSync|fork|copyFile|copyFileSync|cp|cpSync|symlink|symlinkSync|createWriteStream|appendFile|appendFileSync";

/**
 * `fs["rm" + "Sync"](…)`, `const f = fs.rmSync`, `import { rmSync as r }`: a function picked
 * at run time or renamed, so its calls can't be read.
 */
function javascriptIndirect(code: string, text: string): string | null {
  if (/\]\s*\(/.test(code.replace(/\[\s*\d+\s*\]/g, ""))) return "a method named at run time";
  const passed = new RegExp(`\\.(${JS_ACTING})\\b(?!\\s*\\()`).exec(code);
  if (passed) return passed[1]!;
  const renamed = new RegExp(`\\b(${JS_ACTING})\\s+as\\s+[\\w$]+|[{,]\\s*(${JS_ACTING})\\s*:\\s*[\\w$]+[^}]*\\}\\s*=`).exec(text);
  return renamed ? (renamed[1] ?? renamed[2])! : null;
}

function javascriptProcess(scope: Scope, call: Call, name: string): Effect[] {
  const { source, host } = scope;
  const first = positional(source, call, 0);
  if (!first) return [];
  const options = source.text.slice(call.start, call.end);
  const cwdMatch = /\bcwd\s*:\s*(['"`])([^'"`$]*)\1/.exec(options);
  const folder = cwdMatch ? resolveIn(host, cwdMatch[2]!) : /\bcwd\s*:/.test(options) ? null : undefined;
  const command = evaluate(scope, first[0], first[1]);
  if (!command || command.length !== 1) return [{ kind: "unclear", reason: "runs a command it builds at run time" }];
  if (/^(exec|execSync|execaCommand|execaCommandSync)$/.test(name) || /\bshell\s*:\s*true\b/.test(options)) return host.shell(command[0]!, folder);
  const list = positional(source, call, 1);
  const words = [quote(command[0]!)];
  const text = list ? slice(source, list) : "";
  if (text.startsWith("[")) {
    let at = list![0] + source.code.slice(list![0], list![1]).indexOf("[") + 1;
    for (const part of splitTop(text.slice(1, -1), ",")) {
      if (part.trim()) {
        const value = evaluate(scope, at, at + part.length);
        words.push(value?.length === 1 ? quote(value[0]!) : '"$__unknown"');
      }
      at += part.length + 1;
    }
  } else if (list && !/^\{/.test(text)) words.push('"$__unknown"');
  return host.shell(words.join(" "), folder);
}

// ---------------------------------------------------------------------------
// Perl, Ruby, PHP and Lua: read for their usual ways to delete, write and run.

const ROUGH: Record<Exclude<Language, "python" | "javascript">, { remove: RegExp; run: RegExp; write: RegExp }> = {
  perl: { remove: /\b(unlink|rmtree|remove_tree|rmdir)\b/, run: /\b(system|exec)\b|`|\bqx\b|\bopen\s*\([^)]*\|/, write: /\bopen\s*\([^)]*['"]\s*\+?>|\bopen\s*\(\s*\w+\s*,\s*['"]\+?>/ },
  ruby: { remove: /\b(File\.(delete|unlink)|FileUtils\.(rm\w*|remove\w*)|Dir\.(rmdir|delete|unlink)|Pathname[^\n]*\.(delete|unlink|rmtree))\b/, run: /\b(system|exec|spawn)\b|`|%x|IO\.popen|Open3/, write: /\bFile\.(write|open\s*\([^)]*['"][wa])|FileUtils\.(cp|mv|mkdir|touch)/ },
  php: { remove: /\b(unlink|rmdir)\s*\(/, run: /\b(exec|shell_exec|system|passthru|proc_open|popen|pcntl_exec)\s*\(|`/, write: /\b(file_put_contents|fopen\s*\([^)]*['"][wax])\b|\b(copy|rename|mkdir|touch|chmod)\s*\(/ },
  lua: { remove: /\bos\.remove\b/, run: /\b(os\.execute|io\.popen)\b/, write: /\bio\.open\s*\([^)]*['"][wa]|\bos\.rename\b/ },
};

function roughEffects(language: Exclude<Language, "python" | "javascript">, script: string, host: ScriptHost): Effect[] {
  const source = read(script, language);
  const scope: Scope = { source, host, vars: new Map(), language };
  const patterns = ROUGH[language];
  const out: Effect[] = [];
  const { code } = source;
  if (patterns.remove.test(code)) {
    // The common case, a call with plain paths: `unlink "x"`, `FileUtils.rm_rf("x")`.
    const targets = [...code.matchAll(new RegExp(`${patterns.remove.source}\\s*\\(?`, "g"))].map((match) => {
      const start = match.index + match[0].length;
      const end = code.slice(start).search(/[;)\n]/);
      return evaluate(scope, start, end < 0 ? code.length : start + end);
    });
    for (const target of targets) {
      if (!target) out.push(...host.change("remove", null));
      else for (const path of target) out.push(...host.change("remove", path));
    }
  }
  if (patterns.run.test(code)) out.push({ kind: "unclear", reason: `runs commands from ${language}` });
  if (patterns.write.test(code)) out.push(...host.change("edit", null));
  return out;
}

// ---------------------------------------------------------------------------
// Whether a script runs no other program, for a script a session wrote itself
// in the temp folders (server/own-scripts.ts). Read from the raw text, strings
// and comments included, so a mention counts as a use: this only says "none"
// when it's sure. Anything that loads other code (a package, another file, a
// name picked at run time) can't be confirmed.

/** Node built-ins that run nothing but the script itself. */
const JS_SAFE_MODULE = /^(node:)?(assert|assert\/strict|buffer|console|crypto|dns|dns\/promises|events|fs|fs\/promises|http|https|net|os|path|path\/posix|path\/win32|perf_hooks|process|querystring|readline|readline\/promises|stream|stream\/promises|stream\/web|string_decoder|timers|timers\/promises|tls|tty|url|util|util\/types|zlib)$/;
const JS_RUNS = /child_process|\.\s*constructor\b|\[\s*['\"`]constructor|\b(eval|Function|Worker|WebAssembly|Reflect|Proxy|globalThis|global|mainModule|createRequire|_load|binding|_linkedBinding|dlopen|execve|execPath|Deno|Bun|vm|cluster|worker_threads|inspector|wasi|repl)\b|\bprocess\s*\[|\bmodule\s*\.\s*(require|constructor)|\$`/;
/** Python standard modules that run nothing but the script itself. */
const PY_SAFE_MODULE = /^(__future__|abc|argparse|array|base64|binascii|bisect|bz2|calendar|collections(\.abc)?|contextlib|copy|csv|dataclasses|datetime|decimal|difflib|enum|errno|fnmatch|fractions|functools|glob|gzip|hashlib|heapq|hmac|html|http\.client|io|itertools|json|locale|logging|lzma|math|numbers|os|os\.path|pathlib|pprint|queue|random|re|secrets|shlex|shutil|socket|sqlite3|stat|statistics|string|struct|sys|tarfile|tempfile|textwrap|threading|time|traceback|typing|unicodedata|urllib(\.(parse|request|error))?|uuid|warnings|zipfile|zlib)$/;
const PY_RUNS = /\b(subprocess|pty|eval|exec|__import__|importlib|getattr|setattr|delattr|globals|locals|vars|__dict__|__builtins__|__builtin__|__class__|__subclasses__|__globals__|__code__|sys\s*\.\s*modules|breakpoint|ctypes|runpy|pickle|marshal|shelve|multiprocessing|webbrowser|load_extension|enable_load_extension)\b|(?<![.\w])compile\b|\.\s*(system|popen|exec[lv]p?e?|spawn[lv]p?e?|posix_spawnp?|startfile|fork|forkpty)\b/;
/** Names that run a program, as imported from os, posix or nt. */
const PY_RUN_NAME = /\b(system|popen|exec[lv]p?e?|spawn[lv]p?e?|posix_spawnp?|startfile|fork|forkpty)\b/;

/** Why a script may run another program or other code, or null when it surely doesn't. */
export function scriptRunsPrograms(language: Language, script: string): string | null {
  if (script.length > MAX_SCRIPT) return "is too long to read";
  if (language === "javascript") return javascriptRuns(script);
  if (language === "python") return pythonRuns(script);
  return `is ${language}, which this can't confirm runs no programs`;
}

function javascriptRuns(script: string): string | null {
  const found = JS_RUNS.exec(script);
  if (found) return `uses ${found[0].trim()}, which can run programs or code`;
  // Every module it loads, by a literal name: `import … from "x"`, `import "x"`, `export … from "x"`, `import("x")`, `require("x")`.
  const loads = /\b(import|require)\b/g;
  for (let match = loads.exec(script); match; match = loads.exec(script)) {
    const rest = script.slice(match.index + match[0].length);
    if (match[1] === "import" && /^\s*\.\s*meta\b/.test(rest)) continue;
    const call = /^\s*\(\s*(['"])([^'"`$\\]*)\1\s*\)/.exec(rest);
    const from = match[1] === "import" ? /^(?:\s+type\b)?[\s\w${},*]*?(?:\bfrom\s*)?(['"])([^'"`$\\]*)\1/.exec(rest) : null;
    const name = call?.[2] ?? from?.[2];
    if (name === undefined) return `loads a module named at run time (${match[1]})`;
    if (/^\s+type\b/.test(rest) && from) continue;
    if (!JS_SAFE_MODULE.test(name)) return `loads ${name}, which this doesn't read`;
  }
  const exported = /\bexport\b[^;'"]*?\bfrom\s*(['"])([^'"]*)\1/g;
  for (let match = exported.exec(script); match; match = exported.exec(script)) if (!JS_SAFE_MODULE.test(match[2]!)) return `loads ${match[2]}, which this doesn't read`;
  return null;
}

function pythonRuns(script: string): string | null {
  const found = PY_RUNS.exec(script);
  if (found) return `uses ${found[0].replace(/\s+/g, "")}, which can run programs or code`;
  for (const statement of script.split(/[\n;]/)) {
    const from = /^\s*from\s+([\w.]+)\s+import\s+(.*)$/.exec(statement);
    if (from) {
      if (!PY_SAFE_MODULE.test(from[1]!)) return `imports ${from[1]}, which this doesn't read`;
      if (/\*/.test(from[2]!)) return `imports everything from ${from[1]}`;
      const named = PY_RUN_NAME.exec(from[2]!);
      if (named) return `imports ${named[0]} from ${from[1]}, which runs programs`;
      continue;
    }
    const imported = /^\s*import\s+(.+)$/.exec(statement);
    if (imported) {
      for (const part of imported[1]!.split(",")) {
        const name = /^\s*([\w.]+)/.exec(part)?.[1];
        if (!name || !PY_SAFE_MODULE.test(name)) return `imports ${name ?? "a module it can't name"}, which this doesn't read`;
      }
    } else if (/(^|[^\w.])(import|from)\s/.test(statement) && /\bimport\b/.test(statement)) {
      return "imports in a way this can't read";
    }
  }
  return null;
}
