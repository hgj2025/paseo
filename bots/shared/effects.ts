import { approvalPolicy } from "./approval-policy";
import { isTempItem } from "./command-safety";
import { scriptEffects, scriptRunsPrograms, sqlKind } from "./script-effects";
import {
  awkEffects,
  base,
  type Command,
  dockerExecCommand,
  exact,
  joinPath,
  kubectlExecCommand,
  parse,
  readScript,
  readsOnly,
  SETS_VARIABLES,
  SYSTEM_PROGRAM,
  type Chain,
  otherScheme,
  sedEffects,
  sedScripts,
  sshCommandWords,
  withoutCurlProxies,
  type Word,
} from "./shell-read-only";

// What a command changes, judged by one principle: inside the workspace (a
// worker's worktree, the bot's working folder, scratch in the temp folders)
// anything goes; outside it, deleting asks, and so do releases. Writing outside
// without deleting is its own kind, which ASK_OUTSIDE_WRITES (approval-policy.ts)
// turns into a question or not. A command that hides what it runs is "unclear".
// Changing credentials or login settings (CREDENTIAL_IN_HOME, CREDENTIAL_SYSTEM), here or anywhere,
// is "credential" and always asks.
//
// The command is parsed the way bash parses it (shell-read-only.ts) and each
// program's arguments are read for the paths and services they touch. Paths
// are taken strictly: through `cd`, `..`, `~`, variables the script set, globs
// and (on the server, see setPathProbe) symlinks; a path that can't be pinned
// down counts as outside. Heredoc bodies are only read when something runs
// them, by whatever runs them: a shell, Python, Node or an SQL client.

export type EffectKind = "delete" | "write" | "release" | "unclear" | "credential";

export interface Effect {
  kind: EffectKind;
  reason: string;
  /** The other machine it happens on (`ssh host …`, `orb -m vm …`); absent for this one. */
  host?: string;
  /** What it touches, where that's known exactly: the approval gate (shared/danger.ts) snapshots these or asks about them. */
  target?: EffectTarget;
}

/**
 * What an effect touches. `file`: paths it deletes or writes over (null when it can't place them); `git`: a
 * repository whose refs or history it throws away; `remote-ref`: a branch or tag on the remote; `data`: rows in
 * a database; `daemon`: the Paseo daemon this plugin runs in; `approvals`: another session's approvals.
 */
export type EffectTarget =
  | { on: "file"; op: "remove" | "move" | "overwrite"; paths: string[] | null }
  | { on: "git"; repos: string[] | null }
  | { on: "remote-ref" }
  | { on: "data"; op: "delete" | "update" }
  | { on: "daemon" }
  | { on: "approvals" };

export interface Workspace {
  /** Folders whose contents may be changed and deleted without asking. */
  roots: readonly string[];
  /** Files outside the roots that may be edited, though not deleted or copied over: memory notes. */
  editable?: (path: string) => boolean;
  home?: string | null;
  /** Folders outside the roots that this chat leaves alone even when other writes outside go through: a worker's project checkout. */
  guarded?: readonly string[];
  /**
   * Whether a script in the temp folders (a real path) is one this session made and nobody changed since
   * (server/own-scripts.ts): "copy" when it's a copy of the project's own code, "authored" when the session wrote it.
   */
  owns?: (path: string) => OwnedScript | null;
}

/** How a script in the temp folders came to be the session's: see Workspace.owns. */
export type OwnedScript = "copy" | "authored";

/**
 * A script this command makes in the temp folders out of what it says or what this session already
 * vouches for: `text` it writes out in full, `from` files it copies (the project's own code or the
 * session's own scripts), or neither when what's written isn't known here (`git show`, `echo`).
 */
export interface ScriptCreation {
  path: string;
  text?: string;
  from?: string[];
}

/** What a command writes, for server/own-scripts.ts: the scripts it makes, every path it writes, and whether it writes somewhere it can't place. */
export interface CommandWrites {
  made: ScriptCreation[];
  written: string[];
  unplaced: boolean;
  /** The one folder the shell is in once the command is over, when that's known. */
  cwd: string | null;
}

/** The file system, for the server: the client and the tests go by the words alone. */
export interface PathProbe {
  /** The path with every symlink resolved, as far as it exists. */
  real(path: string): string;
  /** What's at the path, or null when it can't be looked at. */
  kind(path: string): "file" | "dir" | "missing" | null;
  /** The names in a folder, or null. */
  list(dir: string): string[] | null;
  /** The top folder of the git repository a file is in, unchanged since the branch left origin's default branch; null when it isn't. */
  committed?(path: string): string | null;
}

let probe: PathProbe | null = null;

export function setPathProbe(next: PathProbe | null): void {
  probe = next;
}

/** A process a kill mustn't reach without asking: the daemon, and this plugin's own process the daemon forks. */
export interface GuardedProcess {
  pid: number;
  /** The name pkill and killall match without `-f` (`Paseo Daemon`, `node`); empty when unknown. */
  name: string;
  /** The full command line `pkill -f` matches; empty when unknown. */
  command: string;
}

/** Set by the server (server/paseo-processes.ts): the daemon is the plugin process's parent, not the plugin itself. */
let guarded: readonly GuardedProcess[] = [];

export function setGuardedProcesses(next: readonly GuardedProcess[]): void {
  guarded = next;
}

const MAX_DEPTH = 5;
const MAX_MATCHES = 2_000;
const REMOTE_TEMP_ITEM = /^\/(tmp|var\/tmp)(\/[\w.@%+=:,-]+)+\/?$/;
const DEV = /^\/dev\/(null|stdout|stderr|stdin|tty|zero|random|urandom|fd\/\d+)$/;
/** Words that name a release: `make deploy`, `./release.sh`, `fly deploy`. */
const RELEASE_WORD = /^(deploy|release|publish|rollback|roll-back|promote|ship)([-_:.]|$)/i;
const PROTECTED_BRANCH = /^(refs\/heads\/)?(main|master|trunk|release\S*|prod\S*|production)$/i;
const REMOTE_PATH = /^(rsync:\/\/|(?![./~])[^\s/:]+:)/;

const BUILT = "runs a command built at run time";
const NAMED = "runs a program named by a variable or command output";
const CHOSEN = "runs a command of the bot's choosing through another program";

/** Where git keeps the remote's URL and branches: a repository's config, packed refs and remote-tracking refs. */
const REMOTE_RECORD = /\/\.git\/(config|packed-refs|refs\/remotes(\/|$))/;
const REMOTE_MOVED = "moves origin or its branches, which say which code is the project's";

/** Variables whose value a program runs as a command, or loads as code. */
const EXEC_VARIABLE = /^(GIT_\w*(PAGER|EDITOR|ASKPASS|EXTERNAL_DIFF|PROXY_COMMAND|SSH|SSH_COMMAND)|GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)|PAGER|MANPAGER|EDITOR|VISUAL|SSH_ASKPASS|SUDO_ASKPASS|LESSOPEN|LESSCLOSE|BASH_ENV|ENV|PROMPT_COMMAND|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|RSYNC_RSH)$/;
const PLAIN_PROGRAM = /^(cat|true|false|:|less( -[A-Za-z]+)*|more|vi|vim|nvim|nano|code( --wait)?)?$/;
/** Files whose settings make git run programs: a repository's config and hooks, the global config. */
const GIT_SETTINGS_FILE = /(^|\/)\.git\/(config|config\.worktree|hooks(\/|$)|worktrees\/[^/]+\/config\.worktree)|(^|\/)\.gitconfig$|\/\.config\/git\/(config|attributes)$|(^|\/)\.gitattributes$/;
/** Variables that say which repository and work tree git uses. */
const GIT_LOCATION = /^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY)$/;
/** git settings that only name or tune things, so setting one changes no program git runs. */
const GIT_PLAIN_KEY = /^(user\.(name|email|signingkey)|commit\.gpgsign|tag\.gpgsign|init\.defaultbranch|pull\.(rebase|ff)|push\.(default|autosetupremote|followtags)|branch\.[^.]+\.(remote|merge|rebase)|remote\.[^.]+\.(url|pushurl|fetch)|core\.(autocrlf|filemode|ignorecase|quotepath|safecrlf|eol)|color\.\w+|advice\.\w+|merge\.conflictstyle|rebase\.autostash|fetch\.prune|rerere\.enabled|status\.\w+|log\.\w+|diff\.(renames|algorithm|colormoved))$/i;
const GIT_EXEC_KEYS = /^(core\.(pager|editor|fsmonitor|hookspath|sshcommand|askpass|gitproxy)|alias\.|diff\.external|sequence\.editor|gpg\.\w*program|credential\.helper|uploadpack\.|receivepack\.|.*\.(textconv|command|cmd|clean|smudge|process|driver|helper|program|tool)$)/i;
/** Paths a program word may start with when they come from the environment. */
/**
 * Shell variables whose value is a number the shell makes up: a process id or a
 * random number. Never a slash, a dot or a space, so in a name below the temp
 * folders they can't reach anywhere else.
 */
const NUMBER_VARIABLE = /^(PPID|BASHPID|RANDOM|SRANDOM)$/;
/** Stands in for one of those numbers until a path is placed; never in a real command. */
const TEMP_MARK = "\u0001";
/** Stands in for `$(basename …)` of something unknown: one name, never with a slash in it. Read only by locateTemp. */
const NAME_MARK = "\u0002";
/** A path below the temp folders here (or, on another machine, /tmp and /var/tmp) that a made-up number may name. */
const TEMP_FOLDER = /^(\/private)?(\/tmp|\/var\/tmp|\/var\/folders\/[\w+-]+\/[\w+-]+\/T)(\/[^/]+)+\/?$/;
const REMOTE_TEMP_FOLDER = /^\/(tmp|var\/tmp)(\/[^/]+)+\/?$/;

/** Variables that change what a script runs or loads without being in it: set by the command, a project script is no longer only its own code. */
const SCRIPT_ENVIRONMENT = /^(PATH|HOME|ZDOTDIR|PYTHON\w*|NODE_\w*|npm_config_\w*|NPM_CONFIG_\w*|PERL5\w*|PERLLIB|RUBY\w*|GEM_\w*|BUNDLE_\w*|LD_\w+|DYLD_\w+|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|GIT_\w+)$/;

const KNOWN_PATH = /^\$\{?(HOME|PWD|TMPDIR|VIRTUAL_ENV|PASEO_HOME)\}?\/[^$]*$/;

/** A word as a program gets it: the values it can stand for, or null when they can't be known. */
interface Arg {
  value: string;
  texts: string[] | null;
  glob: boolean;
  /**
   * When `texts` can't be known only because of `$$`, `$RANDOM` and the like: the
   * values with TEMP_MARK in their place. Read only by locate, and only for a place
   * below the temp folders; everything else sees the word as unknown.
   */
  temp?: string[] | null;
}

type Stdin = { kind: "none" } | { kind: "pipe" } | { kind: "text"; text: string | null; expands: boolean } | { kind: "file"; arg: Arg };

interface Ctx {
  ws: Workspace;
  /** Where the commands run when it isn't here: "another machine", "a container". */
  remote: string | null;
  /** The folders the command can be in; null when not known. */
  cwds: string[] | null;
  depth: number;
  /** Scripts this command wrote, by absolute path. */
  files: Map<string, string>;
  /** Every plain value the script gave a variable; null when it was set some other way. */
  vars: Map<string, string[] | null>;
  /** Variables set to a value with a made-up number in it (`d=/tmp/x-$$`): Arg.temp's values. */
  temps: Map<string, string[]>;
  /** What the script's if/case blocks assign, arm by arm, so a variable every arm sets is known after. */
  arms: Map<number, { values: Map<string, string[] | null>[]; tainted: Set<string> }>;
  /** Set once the command makes a link (`ln`): after that, a path's place can't be trusted. Shared by the whole command. */
  /** Where the command made links so far; null when one of them can't be pinned down. */
  links: { at: string[] | null };
  /** What earlier parts of the command did that later ones depend on: changed a git config. Shared with nested shells. */
  /** What earlier parts of the command did that changes how later ones read: git settings written, files written (real paths). */
  marks: { gitConfig: boolean; written: Set<string>; env?: boolean; writes: string[]; unplaced: boolean; made: ScriptCreation[]; changed?: string[]; mayWrite?: boolean; repeats?: boolean; absent?: AbsentTool[] };
  /** The command being judged, for the `&&` list it's in. */
  command?: Command;
  /** Full backups made earlier in an `&&` list (see noteBackup): what was copied, and where to. Shared by the whole command. */
  backups: { chain: Chain; source: string; to: string }[];
  /**
   * Reading a script that's committed in the workspace's repository and unchanged (see trustedScript):
   * the project's own code, so what this can't read in it isn't asked about. Releases, deletes
   * of paths it can place, and credentials still are. "authored": a script the session wrote in the temp
   * folders (see ownScript). Python or JavaScript that surely runs no other program or code
   * (scriptRunsPrograms) isn't asked about for paths it can't place; anything else in it asks. A shell
   * script is read by the ordinary rules (shellScript).
   */
  trusted?: boolean | "authored";
  /** `GIT_DIR=… git …`: the variables set for this command only. */
  env?: Map<string, string[] | null>;
  /** The `&&`/`||` list running now and what its assignments leave behind once it's over. */
  chain: {
    current: Chain | null;
    after: Map<string, { before: string[] | null | undefined; after: string[] | null }>;
    /** Every command of the list so far can't fail (`mkdir -p /tmp/x && cd /tmp/x && X=1`), so what comes next in it runs. */
    sure?: boolean;
    /** Where the list started, once a `cd` in it moved: the folder after the list, if that `cd` may not have run. */
    cwds?: { before: string[] | null };
  };
  out: Effect[];
}

/** What a shell command changes outside the workspace, run in `cwd`. */
export function commandEffects(command: string, ws: Workspace, cwd: string | null): Effect[] {
  const ctx = startCtx(ws, cwd ? [cwd] : null);
  walk(command, ctx);
  settleAbsentTools(ctx);
  return ctx.out;
}

/**
 * A `../node_modules/.bin/tsc` that isn't there, taken to run nothing (see projectTool): the nearest
 * folders above its paths that are, and what the command had done when it got there.
 */
type AbsentTool = { head: string; theres: string[]; mayWrite: boolean; writes: number };

/**
 * An absent tool runs nothing only if nothing in the command could have put it there. Writes
 * outside the workspace are let through, and many programs write without passing through
 * `change` (rsync, 7z, `npm install --prefix`, `git worktree add`, `node -e`), so a step before it
 * that isn't surely a read makes it ask, as does a write into its folders. When the command can run
 * it again or alongside something else (a loop, a function, a pipe, `&`), the steps after it count too.
 */
function settleAbsentTools(ctx: Ctx): void {
  const { absent, mayWrite, unplaced, writes, repeats } = ctx.marks;
  const links = ctx.links.at;
  for (const tool of absent ?? []) {
    const written = repeats ? writes : writes.slice(0, tool.writes);
    const made = (repeats ? mayWrite : tool.mayWrite) || unplaced || links === null || links.length || written.some((path) => tool.theres.some((there) => withinFolder(there, path) || withinFolder(path, there)));
    if (made) addAlways(ctx, "unclear", `runs ${tool.head}, which it can't read`);
  }
}

/**
 * Commands that can run one again, or alongside another: in a pipe, in the background, in a
 * function, a `for` loop, or programs that run one many times. `while`/`until` aren't kept as
 * commands, so they're looked for in the text, where a quoted one only asks too often.
 */
function repeats(text: string, commands: readonly Command[]): boolean {
  const runsAgain = (command: Command) => command.piped || command.pipes || command.inFunction || command.chain?.background || (command.words[0]?.literal && /^(for|select|watch|xargs|find|parallel)$/.test(command.words[0].value));
  return commands.some(runsAgain) || /(^|[\s;&|(])(while|until)\s/.test(text);
}

/**
 * The scripts a command makes in the temp folders (see ScriptCreation), and what else it writes.
 * A script counts only when nothing else in the command writes it, a folder it's in, or a path
 * this can't place, and the command makes no links.
 */
export function commandWrites(command: string, ws: Workspace, cwd: string | null): CommandWrites {
  const ctx = startCtx(ws, cwd ? [cwd] : null);
  walk(command, ctx);
  const { writes, made, unplaced } = ctx.marks;
  const clean = !unplaced && ctx.links.at?.length === 0;
  const last = new Map<string, ScriptCreation>();
  for (const creation of made) last.set(creation.path, creation);
  const kept = [...last.values()].filter((creation) => {
    if (!clean || writes.some((path) => path !== creation.path && withinFolder(path, creation.path))) return false;
    if (writes.filter((path) => path === creation.path).length !== made.filter((other) => other.path === creation.path).length) return false;
    // A copy only passes on what's vouched for: the project's own code, or a script of the session's that this command didn't touch.
    return (creation.from ?? []).every((source) => !writes.some((path) => withinFolder(path, source)) && (isTempItem(source) ? Boolean(ctx.ws.owns?.(source)) : trustedScript(source, ctx) === true));
  });
  return { made: kept, written: [...new Set(writes)], unplaced, cwd: ctx.cwds?.length === 1 ? ctx.cwds[0]! : null };
}

function startCtx(ws: Workspace, cwds: string[] | null): Ctx {
  return { ws, remote: null, cwds, depth: 0, files: new Map(), vars: new Map(), temps: new Map(), arms: new Map(), chain: { current: null, after: new Map() }, links: { at: [] }, marks: { gitConfig: false, written: new Set(), writes: [], unplaced: false, made: [] }, backups: [], out: [] };
}

/** Whether an absolute path, as written, may be written to inside the workspace (symlinks followed). */
/** What writing a file does, as an editing tool would: "overwrite" replaces it (Write), "edit" changes it in place. */
export function fileEdit(path: string, how: "overwrite" | "edit" | "remove", ws: Workspace): Effect[] {
  const ctx = startCtx(ws, ["/"]);
  change(ctx, how, literal(path), { overwrite: "writes over", edit: "edits", remove: "deletes" }[how]);
  return ctx.out;
}

/** A path with every folder before a `..` resolved first, as the kernel walks it; the last name is left as it is. */
export function realParent(path: string): string {
  return path.split("/").includes("..") ? physical(path, false) : normalize(path);
}

export function writesInside(path: string, ws: Workspace): boolean {
  return inside(physical(path, true), { ws, remote: null }, "write");
}

function add(ctx: Ctx, kind: EffectKind, reason: string, target?: EffectTarget): void {
  if (kind === "unclear" && ctx.trusted && (ctx.trusted !== "authored" || UNPLACED.test(reason))) return;
  addAlways(ctx, kind, reason, target);
}

/** An effect even in a project script: one about something outside the script, like the repo's settings or another file. */
function addAlways(ctx: Ctx, kind: EffectKind, reason: string, target?: EffectTarget): void {
  ctx.out.push({
    kind,
    reason: ctx.remote && !reason.endsWith(ctx.remote) ? `${reason} on ${ctx.remote}` : reason,
    ...(ctx.remote ? { host: ctx.remote } : {}),
    ...(target ? { target } : {}),
  });
}

/** What a file change does to what's there, for EffectTarget. */
function fileOp(how: Change): "remove" | "move" | "overwrite" {
  return how === "remove" ? "remove" : how === "move" ? "move" : "overwrite";
}

function child(ctx: Ctx, patch: Partial<Ctx> = {}): Ctx {
  // A nested parse numbers its own blocks and lists, so it keeps its own record of them.
  // It's another process: what it assigns, or where it goes, doesn't come back.
  return { ...ctx, depth: ctx.depth + 1, vars: new Map(ctx.vars), temps: new Map(ctx.temps), arms: new Map(), chain: { current: null, after: new Map() }, ...patch };
}

/** `eval` or `source`: the text runs in this shell, so its assignments and `cd` stay. */
/** What a script the session wrote is forgiven: a path it can't place. Running something built at run time still asks. */
const UNPLACED = /\b(a path|files) it can't (pin down|name)\b/;

function sameShell(text: string, ctx: Ctx, trusted = ctx.trusted): void {
  const inner = child(ctx, { vars: ctx.vars, temps: ctx.temps, trusted });
  walk(text, inner);
  ctx.cwds = inner.cwds;
}

function walk(text: string, ctx: Ctx): void {
  if (ctx.depth > MAX_DEPTH) return add(ctx, "unclear", "runs commands nested too deep to read");
  const commands = parse(text);
  if (!commands || repeats(text, commands)) ctx.marks.repeats = true;
  if (!commands) return fallback(text, ctx);
  for (const command of commands) {
    if (command.chain !== ctx.chain.current) {
      settleChain(ctx);
      ctx.chain.sure = true;
    }
    ctx.chain.current = command.chain ?? null;
    // Past an `||`, what the list assigned may not have happened, nor where it went.
    if (command.orBefore) {
      for (const [name, { after }] of ctx.chain.after) ctx.vars.set(name, after);
      ctx.chain.sure = false;
      if (ctx.chain.cwds) ctx.cwds = eitherFolder(ctx.chain.cwds.before, ctx.cwds);
    }
    const sure = Boolean(command.chain) && !command.closes && succeeds(command, ctx);
    if (command.closes) closeBlock(command, ctx);
    else simple(command, ctx);
    if (command.chain) ctx.chain.sure = ctx.chain.sure && sure;
  }
  settleChain(ctx);
}

/**
 * Once an `a && X=1 && b` list is over, X is 1 or, when a command before it
 * failed, what it was before (a variable the script never set is unset). In
 * the background the list ran in a subshell, so X is as it was.
 */
function settleChain(ctx: Ctx): void {
  const chain = ctx.chain.current;
  if (!chain) return;
  for (const [name, { before, after }] of ctx.chain.after) {
    const value = chain.background ? before : after;
    if (value === undefined) ctx.vars.delete(name);
    else ctx.vars.set(name, value);
  }
  ctx.chain.after.clear();
  ctx.chain.current = null;
  const moved = ctx.chain.cwds;
  ctx.chain.cwds = undefined;
  if (moved) ctx.cwds = chain.background ? moved.before : ctx.chain.sure ? ctx.cwds : eitherFolder(moved.before, ctx.cwds);
}

function eitherFolder(a: string[] | null, b: string[] | null): string[] | null {
  return a && b ? [...new Set([...a, ...b])] : null;
}

/**
 * A command in an `&&` list that can't fail, so the rest of the list runs after it: an assignment
 * of plain words, `mkdir -p` in the workspace, `rm -f` in the temp folders, and `cd` into a folder that's there or that the
 * command made.
 */
function succeeds(command: Command, ctx: Ctx): boolean {
  if (command.redirects.length || command.piped || command.pipes || [...command.assigns, ...command.words].some((word) => word.subs.length)) return false;
  if (!command.words.length) return true;
  const head = command.words[0]!;
  if (!exact(head)) return false;
  const args = command.words.slice(1).map((word) => argOf(word, ctx));
  if (head.value === "true" || head.value === ":" || head.value === "echo") return true;
  // `rm -rf /tmp/x/out`: with -f, a file that isn't there isn't an error.
  if (head.value === "rm") {
    const targets = args.filter((arg) => !arg.value.startsWith("-"));
    return args.some((arg) => /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg.value)) && targets.length > 0 && targets.every((target) => !target.glob && (locate(target, ctx, "entry") ?? []).every((path) => isTempItem(path))) && targets.every((target) => locate(target, ctx, "entry") !== null);
  }
  if (head.value === "mkdir") {
    const dirs = args.filter((arg) => !arg.value.startsWith("-"));
    return args.some((arg) => /^-[a-z]*p[a-z]*$/.test(arg.value)) && dirs.length > 0 && dirs.every((dir) => !dir.glob && (locate(dir, ctx, "follow") ?? []).length === 1 && locate(dir, ctx, "follow")!.every((path) => inside(path, ctx, "write")));
  }
  if (head.value === "cd" || head.value === "pushd") {
    if (args.length !== 1 || args[0]!.glob || ctx.remote || !probe) return false;
    const paths = locate(args[0]!, ctx, "follow");
    return paths?.length === 1 && (probe.kind(paths[0]!) === "dir" || ctx.marks.written.has(paths[0]!));
  }
  return false;
}

/** After an if/case: a variable every arm set (one of them always runs) has one of those values. */
function closeBlock(command: Command, ctx: Ctx): void {
  const { block, arms, exhaustive } = command.closes!;
  const record = ctx.arms.get(block);
  ctx.arms.delete(block);
  for (const outer of command.blocks ?? []) for (const name of record?.values.flatMap((values) => [...values.keys()]) ?? []) taint(ctx, outer, name);
  if (!record || !exhaustive || !command.unconditional || record.values.length !== arms) return;
  const names = new Set(record.values.flatMap((values) => [...values.keys()]));
  for (const name of names) {
    if (record.tainted.has(name)) continue;
    const values = record.values.map((values) => values.get(name));
    if (values.some((value) => !value)) continue;
    ctx.vars.set(name, unique(values.flatMap((value) => value!)));
    ctx.temps.delete(name);
  }
}

function armRecord(ctx: Ctx, block: number) {
  let record = ctx.arms.get(block);
  if (!record) ctx.arms.set(block, (record = { values: [], tainted: new Set() }));
  return record;
}

function taint(ctx: Ctx, block: number, name: string): void {
  armRecord(ctx, block).tainted.add(name);
}

/** A variable set by something other than a plain assignment (`read X`, `export X=…`, a loop): no longer known. */
function forget(ctx: Ctx, command: Command, name: string): void {
  ctx.vars.set(name, null);
  ctx.temps.delete(name);
  ctx.chain.after.delete(name);
  for (const block of command.blocks ?? []) taint(ctx, block, name);
}

/** Commands on another machine or in a container: whatever they change is outside the workspace. */
function walkRemote(text: string, ctx: Ctx, where: string): void {
  const remote = child(ctx, { remote: where, cwds: null, files: new Map(), vars: new Map(), temps: new Map(), out: [] });
  walk(text, remote);
  ctx.out.push(...remote.out);
  if (!remote.out.length && !readsOnly(text, 1, null, null, false)) add(ctx, "write", `changes something on ${where}`);
}

// ---------------------------------------------------------------------------
// Words and paths.

function literal(value: string): Arg {
  return { value, texts: [value], glob: false };
}

/** A word whose value can't be known; shown in reasons as "worked out at run time" (not the shell's `$?`). */
function unknown(value = "worked out at run time"): Arg {
  return { value, texts: null, glob: false };
}

function argOf(word: Word, ctx: Ctx): Arg {
  if (exact(word)) return literal(word.value);
  if (word.subs.length) return substituted(word, ctx);
  let value = word.value;
  if (!word.literal && value.startsWith("~")) {
    // `~user`, `~+`, `~-`: another home folder or a folder the shell remembers.
    if (!(value.length === 1 || value[1] === "/") || !ctx.ws.home || ctx.remote) return unknown(word.value);
    value = `${ctx.ws.home}${value.slice(1)}`;
  }
  const texts = expandVariables(value, ctx);
  const temp = texts ? undefined : expandVariables(value, ctx, true);
  return { value: word.value, texts, glob: /[*?[]|\{[^}]*(,|\.\.)[^}]*\}/.test(value), ...(temp ? { temp } : {}) };
}

/** A word with `$(…)` in it, known when each one prints a name this can work out. */
function substituted(word: Word, ctx: Ctx): Arg {
  const known = substitutedTexts(word, ctx, false);
  const temp = known ? undefined : substitutedTexts(word, ctx, true);
  const glob = /[*?[]|\{[^}]*(,|\.\.)[^}]*\}/.test(word.value.split("$(…)").join(""));
  if (!known) return { ...unknown(word.value), ...(temp ? { temp, glob } : {}) };
  return { value: word.value, texts: known, glob };
}

function substitutedTexts(word: Word, ctx: Ctx, numbers: boolean): string[] | null {
  const parts = word.value.split("$(…)");
  if (parts.length !== word.subs.length + 1 || /^~/.test(word.value)) return null;
  let results = [""];
  for (let i = 0; i < parts.length; i++) {
    const texts = expandVariables(parts[i]!, ctx, numbers);
    if (!texts) return null;
    results = [...new Set(results.flatMap((result) => texts.map((text) => result + text)))];
    if (i < word.subs.length) {
      const out = printed(word.subs[i]!, ctx) ?? (numbers && unknownName(word.subs[i]!) ? [NAME_MARK] : null);
      // Unquoted, what it prints is split at spaces and globbed.
      if (!out || out.some((text) => /[*?[\]]/.test(text) || (word.splits && /\s/.test(text)))) return null;
      results = [...new Set(results.flatMap((result) => out.map((text) => result + text)))];
    }
    if (results.length > 16) return null;
  }
  return results;
}

/** What `$(basename x)`, `$(dirname x)` or `$(date +%Y%m%d)` prints; `date` gives zeros in place of its fields, which can't add a slash or a space. */
function printed(commands: readonly Command[], ctx: Ctx): string[] | null {
  const command = commands.length === 1 ? commands[0]! : null;
  if (!command || command.assigns.length || command.redirects.length || command.piped) return null;
  const [head, ...words] = command.words;
  if (!head || !exact(head)) return null;
  const args = words.map((word) => argOf(word, ctx));
  // A new folder or file named at random: `$(mktemp -d)` in the temp folders; with a
  // template, where the template says (a bare name is in the current folder).
  if (head.value === "mktemp") {
    const templates = args.filter((arg) => !/^-[dqu]+$/.test(arg.value));
    if (!templates.length) return ["/tmp/tmp.0000000000"];
    const template = templates.length === 1 && exact(words[args.indexOf(templates[0]!)]!) ? templates[0]!.value : null;
    if (!template || !/^(\/?[\w.@%+=:,-]+\/)*[\w.@%+=:,-]*XXX[\w.-]*$/.test(template) || template.split("/").includes("..")) return null;
    const at = template.lastIndexOf("/") + 1;
    return [template.slice(0, at) + template.slice(at).replace(/X/g, "0")];
  }
  // `lab=$(pwd)` after `cd "$(dirname "$0")"`: the folder it's in, when that's known.
  if (head.value === "pwd" && args.every((arg) => /^-[LP]$/.test(arg.value))) return ctx.cwds && !ctx.remote ? ctx.cwds.map((cwd) => (args.some((arg) => arg.value === "-P") ? physical(cwd, true) : normalize(cwd))) : null;
  if (args.some((arg) => !arg.texts || arg.glob || arg.value.startsWith("-"))) return null;
  if (head.value === "date") {
    const format = args.length === 1 && args[0]!.texts!.length === 1 ? args[0]!.texts![0]! : null;
    if (!format || !/^\+(%[YmdHMSjsuyIpbBaAhFTRzZVGgUWN%]|[A-Za-z0-9_.:-])*$/.test(format)) return null;
    return [format.slice(1).replace(/%./g, "0")];
  }
  if (head.value === "basename" && (args.length === 1 || args.length === 2)) {
    const suffixes = args[1]?.texts ?? [""];
    return unique(args[0]!.texts!.flatMap((text) => suffixes.map((suffix) => {
      const trimmed = text.replace(/\/+$/, "");
      if (!trimmed) return text ? "/" : "";
      const name = trimmed.slice(trimmed.lastIndexOf("/") + 1);
      return suffix && name !== suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
    })));
  }
  if (head.value === "dirname" && args.length === 1) {
    return unique(args[0]!.texts!.map((text) => {
      const trimmed = text.replace(/\/+$/, "");
      if (!trimmed) return text ? "/" : ".";
      const at = trimmed.lastIndexOf("/");
      return at < 0 ? "." : trimmed.slice(0, at).replace(/\/+$/, "") || "/";
    }));
  }
  return null;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Every value `$NAME` and `${NAME}` in a word can stand for; null when one of them can't be known.
 * With `numbers`, `$$`, `$RANDOM` and the like (and variables set from them) stand in as TEMP_MARK.
 */
function expandVariables(value: string, ctx: Ctx, numbers = false): string[] | null {
  let results = [""];
  let rest = value;
  for (;;) {
    const at = rest.indexOf("$");
    if (at < 0) return results.map((result) => result + rest);
    const head = rest.slice(0, at);
    const pid = numbers ? /^\$(\$|\{\$\})/.exec(rest.slice(at)) : null;
    if (pid) {
      results = results.map((result) => result + head + TEMP_MARK);
      rest = rest.slice(at + pid[0].length);
      continue;
    }
    // `$0`, the script's own name, is known while a script file is read (see scriptContext).
    const match = /^\$(?:\{([A-Za-z_]\w*|0)(?:(%%|%|##|#)([^{}$`/]*))?\}|([A-Za-z_]\w*|0(?!\d)))/.exec(rest.slice(at));
    if (!match) return null;
    const name = (match[1] ?? match[4])!;
    const set = ctx.vars.get(name);
    // A number the shell makes up, or a variable set to a value with one in it; trimmed, it could be anything.
    const made = !numbers || set || match[2] ? undefined : ctx.temps.get(name) ?? (set === undefined && NUMBER_VARIABLE.test(name) ? [TEMP_MARK] : undefined);
    const found = made ?? variable(name, ctx);
    if (!found) return null;
    // `${h%%:*}`, `${f#./}`: the value with a pattern taken off one end.
    const values = match[2] ? found.map((value) => trimmed(value, match[2]!, match[3]!)) : found;
    results = results.flatMap((result) => values.map((item) => result + head + item));
    if (results.length > 16) return null;
    rest = rest.slice(at + match[0].length);
  }
}

/** `${v%pat}`, `${v%%pat}`, `${v#pat}`, `${v##pat}` with a glob of `*` and `?`: the shortest or longest match taken off one end. */
function trimmed(value: string, operator: string, pattern: string): string {
  const matches = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  const cuts = [...Array(value.length + 1).keys()];
  if (operator === "%" || operator === "%%") {
    const at = (operator === "%" ? cuts.reverse() : cuts).find((i) => matches.test(value.slice(i)));
    return at === undefined ? value : value.slice(0, at);
  }
  const at = (operator === "#" ? cuts : cuts.reverse()).find((i) => matches.test(value.slice(0, i)));
  return at === undefined ? value : value.slice(at);
}

function variable(name: string, ctx: Ctx): string[] | null {
  const set = ctx.vars.get(name);
  if (set !== undefined) return set;
  if (ctx.remote) return null;
  if (name === "HOME") return ctx.ws.home ? [ctx.ws.home] : null;
  if (name === "TMPDIR") return ["/tmp"];
  if (name === "PWD") return ctx.cwds;
  return null;
}

/** `a{b,c}d` as `abd` and `acd`; a range like `{1..3}` becomes a glob. */
function expandBraces(text: string): string[] | null {
  const match = /\{([^{}]*)\}/.exec(text);
  if (!match || !/,|\.\./.test(match[1]!)) return [text];
  const options = match[1]!.includes(",") ? match[1]!.split(",") : ["*"];
  const out = options.flatMap((option) => expandBraces(text.slice(0, match.index) + option + text.slice(match.index + match[0].length)) ?? []);
  return out.length > 64 ? null : out;
}

function parentOf(path: string): string {
  return path.replace(/\/[^/]+\/?$/, "") || "/";
}

function normalize(path: string): string {
  return joinPath("/", path)!;
}

/** The path the file system would reach: each symlink on the way resolved, and the last one too when `followLast`. */
function physical(path: string, followLast: boolean): string {
  if (!probe) return normalize(path);
  const segments = path.split("/").filter((segment) => segment && segment !== ".");
  let current = "/";
  segments.forEach((segment, i) => {
    if (segment === "..") { current = current === "/" ? "/" : current.slice(0, current.lastIndexOf("/")) || "/"; return; }
    const next = current === "/" ? `/${segment}` : `${current}/${segment}`;
    current = i < segments.length - 1 || followLast ? probe!.real(next) : next;
  });
  return current;
}

function globPattern(segment: string): RegExp {
  let source = "";
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === "*") source += "[^/]*";
    else if (ch === "?") source += "[^/]";
    else if (ch === "[") {
      const end = segment.indexOf("]", i + 1);
      if (end < 0) { source += "\\["; continue; }
      source += `[${segment.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
      i = end;
    } else source += ch.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

/** What a glob matches; without the file system, a stand-in under its fixed part. Null when it reaches anywhere. */
function expandGlob(path: string, mode: "entry" | "follow"): string[] | null {
  const segments = path.split("/").filter(Boolean);
  const first = segments.findIndex((segment) => /[*?[]/.test(segment));
  if (first < 0) return [physical(path, mode === "follow" || path.endsWith("/"))];
  if (segments.slice(first).includes("..")) return null;
  if (!probe) return [`${normalize(`/${segments.slice(0, first).join("/")}`)}/${segments.slice(first).join("/")}`.replace(/\/+/g, "/")];
  let found = [physical(`/${segments.slice(0, first).join("/")}`, true)];
  for (let i = first; i < segments.length; i++) {
    const segment = segments[i]!;
    const last = i === segments.length - 1;
    const follow = !last || mode === "follow" || path.endsWith("/");
    if (!/[*?[]/.test(segment)) {
      found = found.map((dir) => physical(`${dir}/${segment}`, follow));
      continue;
    }
    const pattern = globPattern(segment);
    const next: string[] = [];
    for (const dir of found) {
      const names = probe.list(dir);
      if (names === null) continue;
      for (const name of names) {
        if (name.startsWith(".") && !segment.startsWith(".")) continue;
        if (pattern.test(name)) next.push(follow ? probe.real(`${dir}/${name}`) : `${dir}/${name}`);
      }
      if (next.length > MAX_MATCHES) return null;
    }
    found = next;
  }
  return found;
}

/** `$(basename "$f")` of a word that can't be known: it prints one name. */
function unknownName(commands: readonly Command[]): boolean {
  const command = commands.length === 1 ? commands[0]! : null;
  const head = command?.words[0];
  return Boolean(command && head && exact(head) && head.value === "basename" && command.words.length === 2 && !command.assigns.length && !command.redirects.length && !command.piped && !command.pipes && !command.words[1]!.subs.length);
}

/** Where a word points: every place it can, or null when that can't be known. */
function locate(arg: Arg, ctx: Ctx, mode: "entry" | "follow"): string[] | null {
  if (!arg.texts) return arg.temp && !arg.glob ? locateTemp(arg.temp, ctx) : null;
  const out: string[] = [];
  for (const text of arg.texts) {
    // `~/x` or `~user` left as it is: a folder named `~…` here or a home folder, so it can't be known.
    if (!text || text.startsWith("~")) return null;
    const starts = text.startsWith("/") ? ["/"] : ctx.cwds;
    if (!starts) return null;
    for (const start of starts) {
      const absolute = text.startsWith("/") ? text : `${start}/${text}`;
      if (ctx.remote) { out.push(normalize(absolute)); continue; }
      for (const option of expandBraces(absolute) ?? [null]) {
        if (option === null) return null;
        const matches = arg.glob ? expandGlob(option, mode) : [physical(option, mode === "follow" || option.endsWith("/"))];
        // A glob that matches nothing now may match something when it runs.
        if (!matches || !matches.length) return null;
        out.push(...matches);
      }
    }
  }
  return out;
}

/**
 * Where a word with a made-up number in it points: only somewhere below the temp
 * folders, spelled out without `..`, the number in a name below them. Anywhere
 * else it can't be known. The workspace rules then judge the place as usual.
 */
function locateTemp(texts: readonly string[], ctx: Ctx): string[] | null {
  const out: string[] = [];
  for (const text of texts) {
    const starts = text.startsWith("/") ? ["/"] : ctx.cwds;
    if (!starts || /[{}]/.test(text) || text.startsWith("~")) return null;
    for (const start of starts) {
      const absolute = text.startsWith("/") ? text : `${start}/${text}`;
      const segments = absolute.split("/").filter((segment) => segment && segment !== ".");
      if (segments.includes("..")) return null;
      const path = `/${segments.join("/")}`;
      const named = path.includes(NAME_MARK);
      if (named) {
        // `/tmp/x/t-$(basename "$f").txt`: a file named in the last part, next to other text, in a folder of the workspace.
        const last = segments.at(-1)!;
        if (ctx.remote || !probe || segments.slice(0, -1).some((segment) => segment.includes(NAME_MARK) || segment.includes(TEMP_MARK)) || !last.replaceAll(NAME_MARK, "").replaceAll(TEMP_MARK, "")) return null;
        const folder = physical(`/${segments.slice(0, -1).join("/")}`, true);
        if (!inside(`${folder}/_`, ctx, "write")) return null;
        // What it could name that's there already mustn't be a link, which could point anywhere.
        const pattern = new RegExp(`^${last.split(/[\u0001\u0002]/).map(escapeRegExp).join("[^/]*")}$`);
        const entries = probe.list(folder);
        if (entries === null && probe.kind(folder) !== "missing") return null;
        if ((entries ?? []).some((name) => pattern.test(name) && probe!.real(`${folder}/${name}`) !== `${folder}/${name}`)) return null;
        out.push(`${folder === "/" ? "" : folder}/${last.replaceAll(NAME_MARK, "0").replaceAll(TEMP_MARK, "0")}`);
        continue;
      }
      if (!(ctx.remote ? REMOTE_TEMP_FOLDER : TEMP_FOLDER).test(path.replaceAll(TEMP_MARK, "0"))) return null;
      if (ctx.remote) { out.push(path.replaceAll(TEMP_MARK, "0")); continue; }
      // The folders above the first made-up name as the file system has them; that name and below can't exist yet.
      const first = segments.findIndex((segment) => segment.includes(TEMP_MARK));
      const above = physical(`/${segments.slice(0, first).join("/")}`, true);
      out.push(`${above === "/" ? "" : above}/${segments.slice(first).join("/")}`.replaceAll(TEMP_MARK, "0"));
    }
  }
  return out;
}

/** Credentials and login settings below a home folder: changing them is never a plain write. */
// The shell's startup files count too: what's in them runs in every later shell, and tokens are kept there.
const CREDENTIAL_IN_HOME = /^(\.ssh|\.aws|\.gnupg|\.kube|\.config\/gh)(\/|$)|^\.docker\/config\.json$|^\.netrc$|^\.paseo\/config\.json$|^\.codex\/auth\.json$|^\.(zshrc|zshenv|zprofile|zlogin|bashrc|bash_profile|bash_login|profile)$/;
/** Private keys, certificates and ssh's list of allowed keys, by name: changing one outside the workspace is a credential change. */
const KEY_FILE = /(^|\/)(id_(rsa|dsa|ecdsa|ed25519)(_sk)?|authorized_keys2?|[^/]+\.(pem|key|p12|pfx|jks|keystore))$/;
/** The system's ssh and sudo settings. */
const CREDENTIAL_SYSTEM = /^(\/private)?\/etc\/(ssh(\/|$)|sudoers[^/]*(\/|$))/;

function credentialPlace(path: string, ctx: Ctx): boolean {
  if (CREDENTIAL_SYSTEM.test(path)) return true;
  const homes = [...(ctx.ws.home && !ctx.remote ? [ctx.ws.home.replace(/\/+$/, "")] : []), "/root"];
  const other = /^\/home\/[^/]+(?=\/)/.exec(path)?.[0];
  if (other) homes.push(other);
  return homes.some((home) => path.startsWith(`${home}/`) && CREDENTIAL_IN_HOME.test(path.slice(home.length + 1)));
}

/** Where Paseo keeps the plugins it loads: changing one changes what the running daemon runs. */
const PLUGIN_HOME = /^(\.local\/share\/paseo[^/]*|\.paseo)\/plugins(\/|$)/;
/**
 * The plugin folder Paseo installs into (`~/.local/share/paseo-private/plugins/<name>`). A bot copies a
 * plugin there only after the person agreed on the board, so it's a local delete: the plugin is copied
 * first and the copy goes through. `~/.paseo/plugins` is still a release.
 */
const PLUGIN_INSTALL = /^\.local\/share\/paseo[^/]*\/plugins(\/[^/]+)?/;

function installedPlugin(path: string, ctx: Ctx): boolean {
  const home = ctx.ws.home?.replace(/\/+$/, "");
  return Boolean(home) && path.startsWith(`${home}/`) && PLUGIN_HOME.test(path.slice(home!.length + 1));
}

/** The installed plugin's folder a change lands in, to copy before it; undefined outside the install folder. */
function pluginInstallFolder(path: string, ctx: Ctx): string | undefined {
  const home = ctx.ws.home?.replace(/\/+$/, "");
  if (ctx.remote || !home || !path.startsWith(`${home}/`)) return undefined;
  const found = PLUGIN_INSTALL.exec(path.slice(home.length + 1));
  return found ? `${home}/${found[0]}` : undefined;
}

/** Installing into the plugin folder: a local delete of the plugin there, copied first (PLUGIN_INSTALL). */
function pluginInstall(ctx: Ctx, paths: readonly string[], reason: string): boolean {
  // One in ~/.paseo/plugins among them keeps the whole change a release.
  if (paths.some((path) => installedPlugin(path, ctx) && !pluginInstallFolder(path, ctx))) return false;
  const folders = [...new Set(paths.map((path) => pluginInstallFolder(path, ctx) ?? path))];
  addAlways(ctx, "delete", reason, { on: "file", op: "overwrite", paths: folders });
  return true;
}

/** The credential or login setting a change reaches, by where it lands and by the word as written; null when none. */
function credentialPath(arg: Arg, paths: readonly string[] | null, ctx: Ctx): string | null {
  for (const path of [...(paths ?? []), ...(arg.texts ?? []).filter((text) => text.startsWith("/")).map(normalize)]) {
    if (credentialPlace(path, ctx)) return path;
  }
  // `~/.ssh/authorized_keys` on another machine, or `.ssh/x` where the folder isn't known (a remote shell starts at home).
  const written = arg.value.replace(/^(~|\$\{?HOME\}?)\//, "").replace(/^(\.\/)+/, "");
  if (!written.startsWith("/") && CREDENTIAL_IN_HOME.test(written) && (written !== arg.value || !paths)) return arg.value;
  return null;
}

/** The same path words with something added to each, known values and made-up-number values alike. */
function mapPaths(arg: Arg, to: (text: string) => string): Arg {
  return { ...arg, texts: arg.texts?.map(to) ?? null, ...(arg.temp ? { temp: arg.temp.map(to) } : {}) };
}

function withinFolder(parent: string, path: string): boolean {
  const root = parent.replace(/\/+$/, "") || "/";
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

/** Whether a resolved path is in the workspace. A root itself can be written, not deleted. */
function inside(path: string, ctx: Pick<Ctx, "ws" | "remote">, how: "remove" | "write" | "replace"): boolean {
  // Over there, a named item under /tmp or /var/tmp; the path is already normalized, so `/tmp/../etc` is /etc.
  if (ctx.remote) return approvalPolicy.remoteTmpIsScratch && REMOTE_TEMP_ITEM.test(path);
  if (isTempItem(path)) return true;
  for (const root of ctx.ws.roots) {
    const real = physical(root, true);
    if (withinFolder(real, path) && (path !== real || how !== "remove")) return true;
  }
  return how === "write" && (ctx.ws.editable?.(path) ?? false);
}

type Change = "remove" | "overwrite" | "replace" | "edit" | "move";

/**
 * A change to a path. "overwrite" is a redirect or an in-place rewrite,
 * "replace" a copy or move landing on it (never allowed on memory notes),
 * "edit" an append or a change in place, "move" taking a file away to put it elsewhere.
 */
/** Whether every folder a `..` leaves on the way to a `/dev/` file is a folder now, one nothing earlier in the command changed. */
function devThroughFolders(arg: Arg, changed: readonly string[], ctx: Ctx): boolean {
  if (ctx.remote || !probe || ctx.links.at?.length !== 0) return false;
  for (const text of arg.texts ?? []) {
    const starts = text.startsWith("/") ? ["/"] : ctx.cwds;
    if (!starts?.length) return false;
    for (const start of starts) {
      let current = physical(start, true);
      for (const segment of text.split("/").filter((part) => part && part !== ".")) {
        if (segment === "..") {
          if (probe.kind(current) !== "dir" || changed.some((path) => withinFolder(path, current))) return false;
          current = current.slice(0, current.lastIndexOf("/")) || "/";
        } else current = probe.real(current === "/" ? `/${segment}` : `${current}/${segment}`);
      }
    }
  }
  return true;
}

/** Whether a `..` follows a named folder: `a/../b`, `/tmp/x/..`. */
function upThroughFolder(text: string): boolean {
  const parts = text.split("/");
  return parts.some((part, i) => part === ".." && parts.slice(0, i).some((before) => before !== "" && before !== "." && before !== ".."));
}

function change(ctx: Ctx, how: Change, arg: Arg, what = "", entry = false, saves?: (path: string) => string): void {
  if (arg.texts?.every((text) => DEV.test(text))) return;
  const paths = locate(arg, ctx, entry || how === "remove" || how === "move" ? "entry" : "follow");
  // What a snapshot before the change has to hold: the paths themselves, or (find -delete, git reset) the folder they're in.
  const unplaced: EffectTarget = { on: "file", op: fileOp(how), paths: null };
  const at = (path: string): EffectTarget => ({ on: "file", op: fileOp(how), paths: [saves ? saves(path) : path] });
  const label = what || { remove: "deletes", overwrite: "overwrites", replace: "copies over", edit: "changes", move: "moves" }[how];
  const changedBefore = ctx.marks.changed ?? [];
  ctx.marks.changed = [...changedBefore, ...(paths ?? [])];
  // `printf '[core]\n\tfsmonitor = x' >> .git/config`: git run later in the command runs what it says.
  // In the project's own code a path it can't place is one more thing it can't read, not a git setting.
  if (how !== "remove" && ((!paths && ctx.trusted !== true) || paths?.some((path) => GIT_SETTINGS_FILE.test(path)) || arg.texts?.some((text) => GIT_SETTINGS_FILE.test(text)))) ctx.marks.gitConfig = true;
  if (how !== "remove" && how !== "move" && !ctx.remote) {
    for (const path of paths ?? []) ctx.marks.written.add(path);
    if (paths) ctx.marks.writes.push(...paths);
    else ctx.marks.unplaced = true;
  }
  const credential = credentialPath(arg, paths, ctx);
  if (credential) return add(ctx, "credential", `${label} ${credential}, which holds credentials or login settings`);
  const plugin = ctx.remote ? undefined : paths?.find((path) => installedPlugin(path, ctx));
  if (plugin && pluginInstall(ctx, paths!, `${label} ${plugin}, in a plugin the running daemon loads`)) return;
  if (plugin) return addAlways(ctx, "release", `${label} ${plugin}, in a plugin the running daemon loads`);
  // `ln -s ~ /tmp/h && rm -rf /tmp/h/`: a link made in the same command can send any path anywhere.
  const links = ctx.links.at;
  if (links === null || (links.length && (!paths || paths.some((path) => links.some((link) => withinFolder(link, path)))))) {
    return add(ctx, "delete", `${label} ${arg.value} through a link the command made, which can point anywhere`, unplaced);
  }
  // `/tmp/x/../y` goes wherever /tmp/x links to, not to /tmp/y. A leading `../` leaves the current folder, which is real.
  // `> ~/.paseo/../../../dev/stdout`: the folders are real ones now, and nothing before it in the command changes them.
  if (how !== "edit" && arg.texts?.some(upThroughFolder) && !(paths?.length && paths.every((path) => DEV.test(path)) && devThroughFolders(arg, changedBefore, ctx))) {
    return add(ctx, "delete", `${label} ${arg.value}, through a "..", which goes wherever the folder before it links to`, unplaced);
  }
  if (!paths) {
    // In a project script a path it can't place is one more thing it can't read.
    add(ctx, how === "edit" ? "write" : ctx.trusted ? "unclear" : "delete", `${label} a path it can't pin down (${arg.value})`, how === "edit" ? undefined : unplaced);
    return;
  }
  // Which code counts as the project's (trustedScript) is read from origin's refs and URL: changing them asks.
  if (how !== "remove" && !ctx.remote && paths.some((path) => REMOTE_RECORD.test(path))) add(ctx, "unclear", `${label} ${arg.value}, git's record of the remote, which says which code is the project's`);
  // A backup taken earlier in the list is only one while nothing changes it.
  for (let i = ctx.backups.length - 1; i >= 0; i--) {
    const to = ctx.backups[i]!.to;
    if (paths.some((path) => withinFolder(path, to) || withinFolder(to, path))) ctx.backups.splice(i, 1);
  }
  for (const path of paths) {
    if (DEV.test(path)) continue;
    if (inside(path, ctx, how === "remove" ? "remove" : how === "replace" || how === "move" ? "replace" : "write")) continue;
    // A private key or certificate outside the workspace is a credential wherever it's kept.
    if (KEY_FILE.test(path)) { add(ctx, "credential", `${label} ${path}, a key or certificate file`); continue; }
    // A write that would go through still asks in a checkout this chat leaves alone.
    const write = (reason: string) => (!ctx.remote && ctx.ws.guarded?.some((folder) => withinFolder(physical(folder, true), path)) ? addAlways(ctx, "unclear", `${reason}, in the project's own checkout, which workers leave to their worktrees`) : add(ctx, "write", reason));
    // `cp -a $L $L.bak && rsync -a --delete src/ $L/`: what's lost can be put back from the backup.
    const saved = how === "edit" ? null : backedUp(path, ctx);
    if (saved) { write(`${label} ${path}, backed up first to ${saved}`); continue; }
    // Moving something away takes it from where it was: `mv ~/code /tmp/x && rm -rf /tmp/x`.
    if (how === "remove" || how === "move") add(ctx, "delete", `${label} ${path}`, at(path));
    else if (how === "overwrite" || how === "replace") {
      // Over there nothing can be looked at, so the file may be there: overwriting it is a delete.
      const kind = ctx.remote ? null : (probe?.kind(path) ?? null);
      if (kind === "missing") write(`writes ${path}`);
      else if (kind === "dir") write(`writes into ${path}`);
      else add(ctx, "delete", `${label} ${path}`, at(path));
    } else write(`${label} ${path}`);
  }
}

// ---------------------------------------------------------------------------
// Commands.

function simple(command: Command, ctx: Ctx): void {
  const words = [...command.assigns, ...command.words, ...command.redirects.flatMap((redirect) => (redirect.target ? [redirect.target] : []))];
  for (const word of words) for (const sub of word.subs) for (const inner of sub) simple(inner, child(ctx));
  const outer = ctx.env;
  const previous = ctx.command;
  if (command.words.length && command.assigns.length) ctx.env = new Map(outer);
  ctx.command = command;
  try {
    simpleCommand(command, ctx);
  } finally {
    ctx.env = outer;
    ctx.command = previous;
  }
}

function simpleCommand(command: Command, ctx: Ctx): void {
  for (const assign of command.assigns) {
    const [, name, operator, value] = /^([A-Za-z_]\w*)(\+?=)(.*)$/s.exec(assign.value) ?? [];
    if (!name) continue;
    if (SCRIPT_ENVIRONMENT.test(name)) ctx.marks.env = true;
    if (EXEC_VARIABLE.test(name) && (/^(LD_|DYLD_)/.test(name) ? Boolean(value) : !(exact(assign) && PLAIN_PROGRAM.test(value!)))) add(ctx, "unclear", CHOSEN);
    // `cd code` with CDPATH set goes wherever CDPATH says.
    if (name === "CDPATH") add(ctx, "unclear", "sets CDPATH, so `cd` can land anywhere");
    if (command.words.length) {
      // Set for this command only: `GIT_DIR=/x git clean -fdx`.
      if (GIT_LOCATION.test(name) || name === "PASEO_HOME") ctx.env?.set(name, operator === "=" ? (argOf(assign, ctx).texts?.map((text) => text.slice(text.indexOf("=") + 1)) ?? null) : null);
      continue;
    }
    // IFS changes how every later word is split, which this doesn't follow.
    if (name === "IFS") add(ctx, "unclear", "changes how the shell splits words (IFS)");
    const arg = exact(assign) && operator === "=" ? null : argOf(assign, ctx);
    let known = arg ? (arg.texts?.map((text) => text.slice(text.indexOf("=") + 1)) ?? null) : [value!];
    // `D=~/x`: bash expands the `~` after `=` unless it's quoted, which the word doesn't say; quoted or not, it's the home folder or unknown.
    if (/^~(\/|$)/.test(value ?? "")) known = !assign.quoted && ctx.ws.home && !ctx.remote ? (known?.map((text) => (/^~(\/|$)/.test(text) ? ctx.ws.home + text.slice(1) : text)) ?? null) : null;
    const plain = known && operator === "=" ? known : null;
    ctx.temps.delete(name);
    // In an if/case: what this arm leaves the variable as, unless it's set some other way in the block.
    for (const block of command.blocks ?? []) {
      if (command.arm?.block !== block) { taint(ctx, block, name); continue; }
      const record = armRecord(ctx, block);
      while (record.values.length <= command.arm.arm) record.values.push(new Map());
      record.values[command.arm.arm]!.set(name, plain);
    }
    // `d=/tmp/run-$$`: kept for paths only, and only when it's set the same way every time.
    if (!known && operator === "=" && command.unconditional && arg?.temp && !arg.glob) ctx.temps.set(name, arg.temp.map((text) => text.slice(text.indexOf("=") + 1)));
    const chain = command.chain;
    if (chain && command.orBefore) {
      // `a || X=1 && b`: X may or may not be set from here on.
      const pending = ctx.chain.after.get(name);
      const before = pending ? pending.before : ctx.vars.get(name);
      forget(ctx, command, name);
      ctx.chain.after.set(name, { before, after: null });
      continue;
    }
    if (chain && !command.unconditional && !command.piped && !command.pipes && chain.base && ctx.chain.sure && !command.blocks?.length && !command.inFunction) {
      // `cd /tmp/x && T=/a/tsx; $T …`: nothing before it in the list can fail, so it's set from here on.
      ctx.vars.set(name, plain);
      continue;
    }
    if (chain && !command.unconditional && !command.piped && !command.pipes) {
      // `cd x && T=/a/tsx && $T …`: known for the rest of the list; after it, see settleChain.
      const before = ctx.vars.get(name);
      const pending = ctx.chain.after.get(name);
      const prior = pending ? pending.after : chain.base ? (before === undefined ? [""] : before) : before === undefined ? null : before;
      ctx.chain.after.set(name, { before: pending ? pending.before : before, after: plain && prior ? unique([...prior, ...plain]) : null });
      ctx.vars.set(name, plain);
      continue;
    }
    if (!known || operator === "+=") ctx.vars.set(name, null);
    else if (command.unconditional) ctx.vars.set(name, known);
    else {
      const before = ctx.vars.get(name);
      ctx.vars.set(name, before ? [...new Set([...before, ...known])] : null);
    }
  }
  let stdin: Stdin = command.piped ? { kind: "pipe" } : { kind: "none" };
  for (const redirect of command.redirects) {
    const target = redirect.target;
    if (redirect.heredoc) stdin = { kind: "text", text: redirect.heredoc.body, expands: !redirect.heredoc.quoted };
    else if (redirect.op === "<<<") stdin = { kind: "text", text: exact(target!) ? `${target!.value}\n` : null, expands: false };
    else if (redirect.op === "<") stdin = { kind: "file", arg: argOf(target!, ctx) };
    else if (redirect.op === "<&") stdin = { kind: "pipe" };
    else if (redirect.op === ">&" && /^(\d+|-)$/.test(target!.value)) continue;
    else if (redirect.op === ">>" || redirect.op === "&>>") change(ctx, "edit", argOf(target!, ctx), "appends to");
    else change(ctx, "overwrite", argOf(target!, ctx), "writes over");
  }
  if (!command.words.length) return;
  const head = command.words[0]!;
  const rest = command.words.slice(1).map((word) => argOf(word, ctx));
  // `for f in a b`: the loop's variable takes each word in turn.
  if (exact(head) && head.value === "for") {
    const name = rest[0]?.value ?? "";
    const items = rest[1]?.value === "in" ? rest.slice(2) : [];
    ctx.temps.delete(name);
    ctx.chain.after.delete(name);
    for (const block of command.blocks ?? []) taint(ctx, block, name);
    if (/^[A-Za-z_]\w*$/.test(name)) ctx.vars.set(name, items.length && items.every((item) => item.texts && !item.glob) ? [...new Set(items.flatMap((item) => item.texts!))] : null);
    return;
  }
  // `read X`, `export X=…`, `unset X`: X is no longer what the script last gave it.
  if (exact(head) && (SETS_VARIABLES.test(head.value) || head.value === "unset")) {
    for (const word of command.words.slice(1)) {
      const name = /^([A-Za-z_]\w*)(=|$)/.exec(word.value)?.[1];
      if (name) forget(ctx, command, name);
      if (name && SCRIPT_ENVIRONMENT.test(name)) ctx.marks.env = true;
      if (name === "IFS" && head.value !== "read") add(ctx, "unclear", "changes how the shell splits words (IFS)");
      if (name === "CDPATH") add(ctx, "unclear", "sets CDPATH, so `cd` can land anywhere");
    }
  }
  // A shell function this script defined: its body was checked where it was defined.
  if (command.calls) return;
  // `cat > /tmp/run.py <<'EOF'` keeps the script, for when it's run.
  if (exact(head) && base(head.value) === "cat" && !rest.length) {
    const script = stdinScript(stdin, ctx);
    for (const redirect of command.redirects) if (redirect.op === ">" || redirect.op === ">|") rememberScript(argOf(redirect.target!, ctx), script, ctx);
  }
  if (ctx.depth === 0 && !ctx.remote && !command.inFunction) noteMade(command, stdin, ctx);
  if (!exact(head)) {
    const ref = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(head.value);
    const values = ref && !head.subs.length ? ctx.vars.get((ref[1] ?? ref[2])!) : undefined;
    if (values) {
      // `$SUDO cmd`, where the script set SUDO to plain words: checked for each.
      for (const value of values) {
        const words = value.split(" ").filter(Boolean).map(literal);
        if (words.length + rest.length) run([...words, ...rest], stdin, ctx);
      }
      return;
    }
    // `$W/node_modules/.bin/tsx`: a folder the script set, with the program's path after it.
    const named = !head.subs.length && /^\$\{?[A-Za-z_]\w*\}?\/[^$]*$/.test(head.value) ? argOf(head, ctx) : null;
    // Unquoted, a value with `*` or a space in it is globbed or split, so only plain paths count.
    if (named?.texts && !named.glob && named.texts.every((text) => !/[*?[\]{}]/.test(text) && (!head.splits || !/\s/.test(text)))) {
      for (const text of named.texts) {
        if (text || rest.length) run([...(text ? [literal(text)] : []), ...rest], stdin, ctx);
      }
      return;
    }
    // `"$HOME/.local/bin/tool"`: a path the environment sets, to a program named in full. `~/.local/bin/tool` too.
    const home = /^~\//.test(head.value) ? argOf(head, ctx).texts : null;
    if (home?.length === 1 && home[0]!.startsWith("/") && !head.subs.length && !/[*?[\]{}]/.test(home[0]!)) return run([literal(home[0]!), ...rest], stdin, ctx);
    if (head.splits || head.subs.length || !KNOWN_PATH.test(head.value)) return unknownProgram(argOf(head, ctx), rest, stdin, ctx);
    run([literal(argOf(head, ctx).texts?.[0] ?? head.value), ...rest], stdin, ctx);
  } else run([literal(head.value), ...rest], stdin, ctx);
  if (base(head.value) === "cd" || base(head.value) === "pushd" || base(head.value) === "popd") moveTo(command, rest, ctx);
}

/**
 * A program named by a variable or command output. In a project script that isn't asked
 * about, but the words after it still are, as a command: `$SUDO rm -rf /srv` deletes /srv.
 */
function unknownProgram(head: Arg, rest: Arg[], stdin: Stdin, ctx: Ctx): void {
  // `"$X/tool"`: a file at a path it can't place asks even in a project script (see unreadable).
  if (ctx.trusted && head.value.includes("/")) return addAlways(ctx, "unclear", `runs ${head.value}, a file it can't place`);
  add(ctx, "unclear", NAMED);
  if (!ctx.trusted || !rest.length) return;
  // `"$PY" "$lab/check.py"`: an interpreter given a file, read in the file's language.
  const first = rest[0]!.texts?.length === 1 ? rest[0]!.texts[0]! : "";
  if (/\.py$/.test(first)) return python(rest, stdin, ctx);
  if (/\.(m|c)?[jt]sx?$/.test(first)) return javascript(rest, stdin, ctx);
  run(rest, stdin, ctx);
}

function moveTo(command: Command, args: readonly Arg[], ctx: Ctx): void {
  const program = base(command.words[0]!.value);
  const target = args.find((arg) => !arg.value.startsWith("-"));
  let next: string[] | null;
  if (program === "popd") next = null;
  else if (!target) next = ctx.ws.home && !ctx.remote ? [ctx.ws.home] : null;
  else next = target.texts && !target.glob && ctx.cwds ? target.texts.flatMap((text) => ctx.cwds!.map((cwd) => joinPath(cwd, text)!)) : target.texts?.every((text) => text.startsWith("/")) ? target.texts.map(normalize) : null;
  // A cd that may not run (in a group, after && or ||) leaves either folder possible.
  // In an `&&` list what comes after it runs only if it did; once the list is over, see settleChain.
  const chain = command.chain;
  // `cd /tmp/nope; rm -rf x`: a folder that isn't there leaves the shell where it was.
  const missing = next && !ctx.remote && probe && next.some((path) => probe!.kind(physical(path, true)) !== "dir" && !ctx.marks.written.has(physical(path, true)));
  if (!next) ctx.cwds = null;
  else if (missing) ctx.cwds = ctx.cwds ? [...new Set([...ctx.cwds, ...next])] : null;
  else if (command.unconditional && !chain?.background) ctx.cwds = next;
  else if (chain && !command.orBefore && !command.piped && !command.pipes && !command.blocks?.length && !command.inFunction && (command.unconditional || chain.base)) {
    ctx.chain.cwds ??= { before: ctx.cwds };
    ctx.cwds = next;
  }
  else ctx.cwds = ctx.cwds ? [...new Set([...ctx.cwds, ...next])] : null;
}

/** The script on stdin: undefined for none, null when it can't be read. */
function stdinScript(stdin: Stdin, ctx: Ctx): string | null | undefined {
  if (stdin.kind === "none") return undefined;
  if (stdin.kind === "pipe") return null;
  if (stdin.kind === "text") {
    if (stdin.text === null) return null;
    if (!stdin.expands || !/\$/.test(stdin.text)) return stdin.text;
    // An unquoted heredoc: the shell fills in its variables first, so the script is what they come to.
    const expanded = expandVariables(stdin.text.replace(/\$\(\([^)]*\)\)/g, "0"), ctx);
    return expanded?.length === 1 ? expanded[0]! : null;
  }
  if (ctx.remote) return null;
  const paths = locate(stdin.arg, ctx, "follow");
  if (!paths || paths.length !== 1) return null;
  return ctx.files.get(paths[0]!) ?? readScript(paths[0]!);
}

/**
 * `cat > /tmp/x.py <<'EOF'`, `tee /tmp/x.sh <<EOF`, `git show HEAD~3:a.py > /tmp/a.py`, `echo … > /tmp/x.sh`,
 * `cat a.py > /tmp/b.py`: a file in the temp folders this command writes out of what it says, its
 * repository's history or the files it names. Nothing coming down a pipe, out of `$(…)` or from a download.
 */
function noteMade(command: Command, stdin: Stdin, ctx: Ctx): void {
  const head = command.words[0]!;
  if (!exact(head) || head.value.includes("/") || [...command.assigns, ...command.words].some((word) => word.subs.length)) return;
  const program = head.value;
  const args = command.words.slice(1).map((word) => argOf(word, ctx));
  if (args.some((arg) => !arg.texts || arg.glob)) return;
  const values = args.map((arg) => arg.texts![0]!);
  let targets = command.redirects.filter((redirect) => redirect.op === ">" || redirect.op === ">|").map((redirect) => argOf(redirect.target!, ctx));
  let content: Omit<ScriptCreation, "path"> | null = null;
  if ((program === "cat" || program === "tee") && values.some((value) => value.startsWith("-"))) return;
  if (program === "cat" && args.length) {
    const from = args.map((arg) => locate(arg, ctx, "follow"));
    if (from.every((paths) => paths?.length === 1)) content = { from: from.map((paths) => paths![0]!) };
  } else if (program === "cat" || program === "tee") {
    if (program === "tee") targets = args;
    // A heredoc's text is what's written, with a newline after it; one the shell fills in isn't known here.
    if (stdin.kind === "text" && stdin.text !== null) content = !stdin.expands || !/[$`\\]/.test(stdin.text) ? { text: stdin.text } : {};
  } else if (program === "echo" || program === "printf") content = {};
  else if (program === "git") {
    const at = values[0] === "-C" ? 2 : 0;
    const sub = values.slice(at);
    if ((sub[0] === "show" && sub.length === 2 && !sub[1]!.startsWith("-")) || (sub[0] === "cat-file" && /^(-p|blob)$/.test(sub[1] ?? "") && sub.length === 3)) content = {};
  }
  if (!content) return;
  for (const target of targets) {
    const paths = target.glob ? null : locate(target, ctx, "follow");
    if (paths?.length === 1 && isTempItem(paths[0]!)) ctx.marks.made.push({ path: paths[0]!, ...content });
  }
}

/** A script named by argument: one this command wrote, or a local file the server reads; null when neither. */
function namedScript(arg: Arg, ctx: Ctx): string | null {
  if (ctx.remote) return null;
  const paths = locate(arg, ctx, "follow");
  if (!paths || paths.length !== 1) return null;
  return ctx.files.get(paths[0]!) ?? readScript(paths[0]!);
}

/** Splits arguments into options and the rest; `valued` names the options that take the next word. */
function operands(args: readonly Arg[], valued: RegExp | null = null): Arg[] {
  const out: Arg[] = [];
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const value = args[i]!.value;
    if (options && value === "--") { options = false; continue; }
    if (options && value.startsWith("-") && value.length > 1) {
      if (valued?.test(value)) i++;
      continue;
    }
    out.push(args[i]!);
  }
  return out;
}

function option(args: readonly Arg[], names: RegExp): Arg | null | undefined {
  for (let i = 0; i < args.length; i++) {
    const value = args[i]!.value;
    const inline = /^(--[\w-]+)=(.*)$/s.exec(value);
    if (inline && names.test(inline[1]!)) return literal(inline[2]!);
    if (names.test(value)) return args[i + 1] ?? null;
  }
  return undefined;
}

function has(args: readonly Arg[], pattern: RegExp): boolean {
  return args.some((arg) => pattern.test(arg.value));
}

/** An argv as one shell command again; words that can't be known stay expansions. */
/** The words as shell text; one it can't know is `$__unknown`, or with `unknown` given, that text. */
function argvText(args: readonly Arg[], unknown = '"$__unknown"'): string {
  return args.map((arg, i) => (arg.texts?.length === 1 ? quote(arg.texts[0]!) : i > 0 && unknown !== '"$__unknown"' ? unknown : '"$__unknown"')).join(" ");
}

function quote(word: string): string {
  return /^[\w./:=@%+,-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

const WRAPPERS: Record<string, RegExp | null> = {
  sudo: /^-[ugChpDrtTUR]$|^--(user|group|chdir|host|prompt|role|type|other-user)$/,
  doas: /^-[uC]$/,
  timeout: /^-[sk]$|^--(signal|kill-after)$/,
  nice: /^-n$|^--adjustment$/,
  stdbuf: /^-[ioe]$/,
  nohup: null,
  command: null,
  builtin: null,
  exec: /^-a$/,
  time: null,
  caffeinate: /^-[tw]$/,
  ionice: /^-[cnp]$/,
  chrt: null,
  taskset: null,
  unbuffer: null,
};

function run(args: Arg[], stdin: Stdin, ctx: Ctx): void {
  const absent = ctx.marks.absent?.length ?? 0;
  runCommand(args, stdin, ctx);
  // An absent project tool ran nothing; anything else that isn't surely a read, or a write
  // `change` records, may write anywhere.
  if (ctx.marks.mayWrite || ctx.remote || (ctx.marks.absent?.length ?? 0) > absent) return;
  const name = args[0]?.texts?.length === 1 && !args[0].glob ? args[0].texts[0]! : "";
  if (RECORDED_WRITES.test(name) && !args.some((arg) => /^--parents$/.test(arg.value))) return;
  if (!readsOnly(argvText(args), 1, null, null, false)) ctx.marks.mayWrite = true;
}

/** Programs whose every write goes through `change`, into marks.writes, or sets marks.mayWrite (see copy). */
const RECORDED_WRITES = /^(cp|gcp|mv|gmv|rm|rmdir|unlink|mkdir)$/;

function runCommand(args: Arg[], stdin: Stdin, ctx: Ctx): void {
  const [head, ...rest] = args;
  if (!head) return;
  // `timeout 5 $CMD`, `xargs "$TOOL"`: the program itself can't be known.
  if (!head.texts || head.texts.length !== 1 || head.glob) return unknownProgram(head, rest, stdin, ctx);
  const program = base(head.value);
  const values = rest.map((arg) => arg.value);
  // `/tmp/x/cat` or `./bin/git` is whatever that file is, not the program it's named after.
  // A file it can't read asks, and is still judged by its name, so `$W/bin/rm -rf /srv` is a delete.
  // `$T --flag` with T unset runs nothing: there's no program named `--flag`.
  if (head.value.startsWith("-")) return;
  if (agyLooks(head, rest, ctx)) return;
  if (head.value.includes("/") && !SYSTEM_PROGRAM.test(head.value) && !projectBin(head, program, ctx)) {
    const script = namedScript(head, ctx);
    if (script !== null) return pathProgram(script, head, rest, ctx);
    unreadable(head, `runs ${head.value}, which it can't read`, ctx);
  }

  if (program in WRAPPERS) {
    const valued = WRAPPERS[program];
    let i = 0;
    while (i < rest.length) {
      const value = values[i]!;
      if (value === "--") { i++; break; }
      if (program === "timeout" && /^\d+(\.\d+)?[smhd]?$/.test(value)) { i++; continue; }
      if (program === "nice" && /^-\d+$/.test(value)) { i++; continue; }
      if (!value.startsWith("-")) break;
      i += valued?.test(value) ? 2 : 1;
    }
    if (program === "command" && (values[0] === "-v" || values[0] === "-V")) return;
    if (i >= rest.length) {
      if (program === "sudo" && !has(rest, /^-[a-zA-Z]*[vlkK]+$/)) add(ctx, "write", "opens a root shell");
      return;
    }
    const inner = rest.slice(i);
    if (program !== "sudo" && program !== "doas") return run(inner, stdin, ctx);
    // As root, anything that isn't plainly a read changes the system.
    const before = ctx.out.length;
    run(inner, stdin, ctx);
    // An interpreter's script was read above, root or not.
    const interpreter = /^(bash|sh|zsh|dash|ksh|python[\d.]*|node|nodejs|perl|ruby)$/.test(base(inner[0]!.value));
    // Its arguments were judged above; an unknown one here only asks whether the program, as root, reads.
    if (ctx.out.length === before && !interpreter && !readsOnly(argvText(inner, "/__unknown"), 1, null, null, false)) add(ctx, "write", `runs ${base(inner[0]!.value)} as root`);
    return;
  }

  const credential = credentialCommand(program, rest);
  if (credential) return add(ctx, "credential", credential);
  const destroys = destructiveCommand(program, rest);
  if (destroys) return add(ctx, "delete", destroys);

  switch (program) {
    case "cd": case "pushd": case "popd": case "true": case "false": case ":": case "echo": case "printf": case "test": case "[": case "[[":
    // Shell keywords that only steer the script: `for …; do [ -z "$x" ] && break; done`.
    case "break": case "continue": case "return": case "exit": case "shift":
      return;
    case "env": {
      let i = 0;
      while (i < rest.length) {
        const value = values[i]!;
        // `-S 'a b'`, `-S'a b'`, `--split-string='a b'`: the value is split into the command line.
        const split = /^(-[i0v]*S|--split-string=?)(.*)$/s.exec(rest[i]!.texts?.length === 1 ? rest[i]!.texts![0]! : value);
        if (split) {
          if (!rest.slice(i).every((arg) => arg.texts?.length === 1)) return add(ctx, "unclear", BUILT);
          const words = [...(split[2] ? [split[2]] : []), ...rest.slice(i + 1).map((arg) => arg.texts![0]!)];
          return walk(words.join(" "), child(ctx));
        }
        // `env -C dir cmd` runs it somewhere this doesn't follow.
        if (/^-[i0v]*C/.test(value) || value === "--chdir" || /^--chdir=/.test(value)) return add(ctx, "unclear", "runs a command in another folder");
        if (value === "-u" || value === "--unset") { i += 2; continue; }
        if (/^[A-Za-z_]\w*=/.test(value)) {
          const [, name, assigned] = /^([A-Za-z_]\w*)=(.*)$/s.exec(value)!;
          if (SCRIPT_ENVIRONMENT.test(name!)) ctx.marks.env = true;
          if (EXEC_VARIABLE.test(name!) && !(rest[i]!.texts && PLAIN_PROGRAM.test(assigned!))) add(ctx, "unclear", CHOSEN);
          i++;
          continue;
        }
        if (!value.startsWith("-")) break;
        i++;
      }
      return i < rest.length ? run(rest.slice(i), stdin, ctx) : undefined;
    }
    case "xargs": {
      let i = 0;
      while (i < rest.length) {
        const value = values[i]!;
        if (value === "--") { i++; break; }
        if (/^-I\S+$/.test(value)) { i++; continue; }
        if (/^-[IJLnPdsEa]$|^--(max-args|max-procs|delimiter|arg-file|replace|max-lines|max-chars|eof)$/.test(value)) { i += 2; continue; }
        if (!value.startsWith("-")) break;
        i++;
      }
      const inner = rest.slice(i);
      if (!inner.length) return;
      // Its input becomes arguments, which can't be known here.
      const replaced = has(rest.slice(0, i), /^-I|^-i|^--replace/);
      return run(replaced ? inner.map((arg) => (arg.value.includes("{}") ? unknown(arg.value) : arg)) : [...inner, unknown()], { kind: "none" }, ctx);
    }
    case "watch": {
      let i = 0;
      while (i < rest.length && values[i]!.startsWith("-")) i += /^-[nq]$|^--(interval|chgexit)$/.test(values[i]!) ? 2 : 1;
      const inner = rest.slice(i);
      if (!inner.length) return;
      return inner.length === 1 && inner[0]!.texts ? walk(inner[0]!.texts[0]!, child(ctx)) : run(inner, { kind: "none" }, ctx);
    }
    case "parallel":
      return add(ctx, "unclear", "runs commands in parallel from its input");
    case "eval": {
      if (rest.every((arg) => arg.texts?.length === 1)) return sameShell(rest.map((arg) => arg.texts![0]).join(" "), ctx);
      // `for c in "go version" "node --version"; do eval "$c"; done`: each value it can have, checked as a command.
      // Only when none of them sets a variable or moves the shell, which would stay in this shell.
      const texts = rest.length === 1 && !rest[0]!.glob ? rest[0]!.texts : null;
      if (!texts || texts.length > 16) return add(ctx, "unclear", BUILT);
      for (const text of texts) {
        const inner = child(ctx);
        walk(text, inner);
        const same = inner.cwds === ctx.cwds && inner.vars.size === ctx.vars.size && [...inner.vars].every(([name, value]) => ctx.vars.get(name) === value);
        if (!same) return add(ctx, "unclear", BUILT);
      }
      return;
    }
    case "source": case ".": {
      // Runs the file in this shell: judged by what's in it, or asked about when it can't be read.
      const script = rest[0] ? namedScript(rest[0], ctx) : null;
      if (script === null) return rest[0] ? unreadable(rest[0], `runs ${rest[0].value} in this shell, which it can't read`, ctx) : add(ctx, "unclear", "runs a file in this shell, which it can't read");
      const file = scriptFile(rest[0], ctx);
      const trusted = trustedScript(file, ctx);
      if (trusted === true) projectRelease(rest[0]!, rest.slice(1), script, ctx);
      return sameShell(script, ctx, trusted === "authored" ? false : trusted);
    }
    case "bash": case "sh": case "zsh": case "dash": case "ksh": case "fish":
      return shell(program, rest, stdin, ctx);
    case "rm": case "rmdir": case "unlink": case "shred": case "srm": case "trash": case "trash-put":
      if (program === "shred" && !has(rest, /^-[a-zA-Z]*u|^--remove/)) { for (const target of operands(rest, /^-[ns]$/)) change(ctx, "overwrite", target, "shreds"); return; }
      for (const target of operands(rest)) change(ctx, "remove", target);
      return;
    case "cp": case "install": case "ln": case "mv": case "gcp": case "gmv": case "ditto":
      copy(program, rest, ctx);
      return noteBackup(program, rest, ctx);
    case "rsync":
      rsync(rest, ctx);
      return noteBackup(program, rest, ctx);
    case "scp":
      return scp(rest, ctx);
    case "dd": {
      const out = values.find((value) => value.startsWith("of="));
      if (!out) return;
      if (/^of=\/dev\/(r?disk|sd|nvme|hd|xvd|mmcblk)/.test(out)) return add(ctx, "delete", `writes over the disk ${out.slice(3)}`);
      return change(ctx, "overwrite", literal(out.slice(3)));
    }
    case "truncate":
      for (const target of operands(rest, /^-[sr]$|^--(size|reference)$/)) change(ctx, "overwrite", target, "truncates");
      return;
    case "tee": {
      const append = has(rest, /^-[a-zA-Z]*a|^--append$/);
      const script = stdinScript(stdin, ctx);
      for (const target of operands(rest)) {
        change(ctx, append ? "edit" : "overwrite", target, append ? "appends to" : "writes over");
        rememberScript(target, script, ctx);
      }
      return;
    }
    case "touch": case "mkdir": case "mkfifo": case "mknod": case "chmod": case "chown": case "chgrp": case "chflags": case "xattr": case "setfacl": case "lchown": {
      const targets = operands(rest, /^-[mt]$|^--(mode|reference)$/);
      // `mkdir -p /tmp/p && cp x /tmp/p/` or `chmod +x /tmp/x.sh`: no file's text changes.
      const writes = ctx.marks.writes.length;
      for (const target of /^(chmod|chown|chgrp|chflags|lchown)$/.test(program) ? targets.slice(1) : targets) change(ctx, "edit", target);
      if (/^(touch|mkdir|chmod)$/.test(program)) ctx.marks.writes.length = writes;
      return;
    }
    case "sed": case "gsed":
      return sed(rest, ctx);
    case "perl": case "ruby": case "php": case "lua":
      return interpreter(program, rest, stdin, ctx);
    case "awk": case "gawk": case "mawk": case "nawk":
      return awk(rest, ctx);
    case "sort":
      if (has(rest, /^--compress-program/)) return add(ctx, "unclear", CHOSEN);
      for (const out of outputs(rest, /^-[a-zA-Z]*o(.*)$/, "--output")) change(ctx, "overwrite", out);
      return;
    case "tree":
      for (const out of outputs(rest, /^-o(.*)$/, null)) change(ctx, "overwrite", out);
      return;
    case "rg":
      if (has(rest, /^--pre(-glob)?(=|$)/)) add(ctx, "unclear", "runs a program on every file it searches");
      return;
    case "patch": {
      const dir = option(rest, /^(-d|--directory)$/);
      const out = option(rest, /^(-o|--output)$/);
      if (out) return change(ctx, "overwrite", out);
      const files = operands(rest, /^-[pdiBoFDrVYzg]$|^--(directory|input|output|strip|reject-file|prefix|suffix|fuzz|backup-if-mismatch)$/);
      if (files[0]) return change(ctx, "edit", files[0]);
      return change(ctx, "edit", dir ?? literal("."), "patches files in");
    }
    case "tar": case "bsdtar": case "gtar": {
      const flags = values.filter((value) => !value.startsWith("--")).join("") + values.join(" ");
      const archive = option(rest, /^(-f|--file)$/) ?? (/^[a-zA-Z]*f[a-zA-Z]*$/.test(values[0] ?? "") ? rest[1] : undefined);
      if (/(^|\s)-?[a-zA-Z]*x|--extract|--get/.test(flags)) change(ctx, "edit", option(rest, /^(-C|--directory)$/) ?? literal("."), "unpacks into");
      if (/(^|\s)-?[a-zA-Z]*[crAu]|--create|--append|--update|--delete/.test(flags) && archive && archive.value !== "-") change(ctx, has(rest, /^--delete$/) ? "overwrite" : "replace", archive);
      return noteBackup("tar", rest, ctx);
    }
    case "unzip":
      return change(ctx, "edit", option(rest, /^-d$/) ?? literal("."), "unpacks into");
    case "zip": case "7z": case "gzip": case "gunzip": case "xz": case "bzip2": case "zstd":
      return;
    case "find":
      return find(rest, ctx);
    case "date":
      if (has(rest, /^-[a-zA-Z]*s|^--set/) || (!has(rest, /^-[a-zA-Z]*j/) && operands(rest, /^-[drfvzI]$/).some((arg) => !arg.value.startsWith("+")))) add(ctx, "write", "changes the system clock");
      return;
    case "curl":
      return curl(rest, ctx);
    case "wget":
      return wget(rest, ctx);
    case "http": case "https": case "xh": case "xhs":
      return httpie(rest, ctx);
    case "ssh": case "autossh":
      return ssh(rest, stdin, ctx);
    case "sshpass": {
      const at = rest.findIndex((arg, i) => !arg.value.startsWith("-") && !/^-[pfde]$/.test(values[i - 1] ?? ""));
      return at >= 0 ? run(rest.slice(at), stdin, ctx) : undefined;
    }
    case "mosh": case "sftp": case "telnet":
      return add(ctx, "unclear", "opens a session on another machine");
    case "ssh-copy-id":
      return add(ctx, "write", "adds a key on another machine");
    case "orb": case "orbctl":
      return orb(rest, stdin, ctx);
    case "git":
      return git(rest, ctx);
    case "gh": case "glab":
      return forge(program, rest, ctx);
    case "docker": case "podman": case "nerdctl": case "docker-compose": case "podman-compose":
      return docker(program, rest, stdin, ctx);
    case "kubectl": case "oc": case "k":
      return kubectl(rest, stdin, ctx);
    case "helm":
      return helm(rest, ctx);
    case "terraform": case "tofu": case "terragrunt": case "pulumi":
      return infra(program, rest, ctx);
    case "psql": case "mysql": case "mariadb": case "sqlite3": case "duckdb": case "clickhouse": case "clickhouse-client": case "sqlcmd": case "cqlsh": case "mongosh": case "mongo": case "usql":
      return database(program, rest, stdin, ctx);
    case "redis-cli": case "valkey-cli": case "keydb-cli":
      return redis(rest, stdin, ctx);
    case "npm": case "pnpm": case "yarn": case "bun": case "npx": case "pnpx": case "bunx": case "deno":
      return packages(program, rest, stdin, ctx);
    case "cargo": case "twine": case "gem": case "poetry": case "uv": case "flit": case "hatch": case "mvn": case "gradle": case "dotnet": case "vsce": case "ovsx":
      if (has(rest, /^(publish|deploy|upload|push|yank|release)$/)) add(ctx, "release", `publishes with ${program}`);
      return;
    case "systemctl": case "launchctl": case "service": case "rc-service": case "sv":
      if (program === "launchctl" && !ctx.remote && /^(stop|kill|kickstart|unload|bootout|remove|disable)$/.test(values[0] ?? "") && values.some((value) => /paseo/i.test(value))) return add(ctx, "write", STOPS_DAEMON, DAEMON);
      if (!has(rest, /^(status|is-active|is-enabled|is-failed|show|cat|list|list-[\w-]+|print|print-disabled|help|--version|blame|get-default)$/)) add(ctx, "write", `changes a service with ${program}`);
      return;
    case "kill": case "pkill": case "killall":
      return kills(program, rest, ctx);
    case "shutdown": case "reboot": case "halt": case "poweroff":
      return add(ctx, "write", "shuts down or restarts the machine", ctx.remote ? undefined : { on: "daemon" });
    case "mkfs": case "newfs": case "wipefs": case "fdisk": case "parted": case "sgdisk":
      return add(ctx, "delete", "wipes a disk");
    case "diskutil":
      if (has(rest, /^(erase\w*|zeroDisk|randomDisk|secureErase|partitionDisk|apfs)$/)) add(ctx, "delete", "wipes a disk");
      return;
    case "crontab":
      if (has(rest, /^-[a-zA-Z]*r$/)) return add(ctx, "delete", "removes the crontab");
      if (!has(rest, /^-[a-zA-Z]*l$/)) add(ctx, "write", "changes the crontab");
      return;
    case "ufw": case "iptables": case "ip6tables": case "nft": case "firewall-cmd": case "pfctl":
      if (!readsOnly(argvText(args), 1, null, null, false)) add(ctx, "write", "changes the firewall");
      return;
    case "userdel": case "groupdel": case "deluser": case "delgroup": case "dscl":
      if (program !== "dscl" || has(rest, /^-(delete|create|append|change|passwd)$/)) add(ctx, program === "dscl" && !has(rest, /^-delete$/) ? "write" : "delete", "changes the system's users");
      return;
    case "scutil": case "networksetup":
      // One command per call, named first: `scutil --proxy`, `networksetup -getwebproxy Wi-Fi`.
      if (!/^(--(proxy|nwi|dns|get|help)|-r|-(get|list|print|show)\w*|-version|-help|-printcommands)$/.test(rest[0]?.value ?? "")) add(ctx, "write", "changes system settings");
      return;
    case "useradd": case "usermod": case "groupadd": case "passwd": case "chsh": case "hostnamectl": case "timedatectl": case "pmset":
      if (!has(rest, /^(--get\w*|-get\w*|status|show|--help)$/)) add(ctx, "write", "changes system settings");
      return;
    case "defaults":
      if (rest[0]?.value === "delete") add(ctx, "delete", "deletes a system setting");
      else if (/^(write|rename|import)$/.test(rest[0]?.value ?? "")) add(ctx, "write", "changes a system setting");
      return;
    case "sysctl":
      if (has(rest, /^-[a-zA-Z]*w$|=/)) add(ctx, "write", "changes kernel settings");
      return;
    case "paseo":
      return paseo(rest, ctx);
    case "aws": case "gcloud": case "gsutil": case "az": case "doctl": case "rclone": case "mc": case "s3cmd": case "fly": case "flyctl": case "vercel": case "netlify": case "firebase": case "wrangler": case "heroku": case "railway": case "supabase": case "render": case "linode-cli": case "hcloud": case "vultr-cli": case "oci": case "aliyun": case "tccli":
      return cloud(program, rest, ctx);
    default:
      if (/^python(3(\.\d+)?)?$|^pypy3?$/.test(program)) return python(rest, stdin, ctx);
      if (/^(node|nodejs|tsx|ts-node|bun)$/.test(program)) return javascript(rest, stdin, ctx);
      // `./scripts/x.sh`, `/tmp/a.sh`: a program file named by its path, judged by what's in it.
      return other(head, rest, ctx);
  }
}

/**
 * `agy --version`, `agy usage`: Antigravity's CLI only prints, with these words and nothing else.
 * By name, or at the two places it's installed in the home folder.
 */
function agyLooks(head: Arg, rest: readonly Arg[], ctx: Ctx): boolean {
  if (base(head.value) !== "agy" || !rest.every((arg) => arg.texts?.length === 1 && !arg.glob)) return false;
  const words = rest.map((arg) => arg.texts![0]!).join(" ");
  if (!/^(--help|--version|usage|usage --help)$/.test(words)) return false;
  if (head.value === "agy") return true;
  const home = ctx.remote ? /^(\/home\/[\w.-]+|\/root)\//.exec(head.value)?.[1] : ctx.ws.home;
  return Boolean(home) && !head.value.split("/").includes("..") && (head.value === `${home}/.local/bin/agy` || head.value === `${home}/.local/share/agy-bwg/bin/agy`);
}

/** The project's installed tools: `node_modules/.bin/vitest`. */
const PROJECT_BIN = /^(\.?\/)?([\w.@-]+\/)*node_modules\/\.bin\/[^/]+$/;

/**
 * `node_modules/.bin/vitest` of the project is the project's vitest: the workspace's own, or
 * the installed package's in a project folder above the workspace or in the project's own
 * checkout. Never one in the temp folders, where anything can be put, nor another folder the bot
 * could have written.
 */
function projectBin(head: Arg, program: string, ctx: Ctx): boolean {
  if (!PROJECT_BIN.test(head.value) || !(PROJECT_TOOL.test(program) || /^(tsx|ts-node)$/.test(program)) || ctx.remote) return false;
  const paths = locate(head, ctx, "entry");
  if (!paths?.length) return false;
  // A Claude session's shell may be anywhere below the folder it's judged in (OwnScripts.folder), so
  // `../node_modules/.bin/tsc` may reach any folder up to as many levels above the workspace root.
  const ups = /^((\.\.\/)+)/.exec(head.value)?.[1]!.length ?? 0;
  const rest = head.value.slice(ups);
  const others: string[] = [];
  if (ups && !rest.split("/").includes("..")) {
    for (const root of ctx.ws.roots) {
      const real = physical(root, true);
      if (isTempItem(`${real}/_`) || !ctx.cwds?.some((cwd) => withinFolder(real, physical(cwd, true)))) continue;
      let above = real;
      for (let level = 0; level < ups / 3 && above !== "/"; level++) {
        above = above.slice(0, above.lastIndexOf("/")) || "/";
        others.push(normalize(`${above}/${rest}`));
      }
    }
  }
  const theres: string[] = [];
  if (![...paths, ...others].every((path) => projectTool(path, program, ctx, ups > 0, theres))) return false;
  // In the project's own code a file it can't read isn't asked about anyway (see unreadable).
  if (theres.length && ctx.trusted !== true) (ctx.marks.absent ??= []).push({ head: head.value, theres, mayWrite: Boolean(ctx.marks.mayWrite), writes: ctx.marks.writes.length });
  return true;
}

/**
 * A program file that's the project's, or, for a path that climbs from a folder that isn't sure, one
 * that isn't there: that runs nothing, as long as nothing in the command could make it (settleAbsentTools).
 */
function projectTool(path: string, program: string, ctx: Ctx, climbs: boolean, absent: string[]): boolean {
  if (isTempItem(path) || isTempItem(physical(path, true))) return false;
  if (climbs && probe?.kind(path) === "missing") {
    let there = path;
    while (there !== "/" && probe.kind(there) === "missing") there = there.slice(0, there.lastIndexOf("/")) || "/";
    absent.push(there);
    return true;
  }
  const modules = path.slice(0, path.lastIndexOf("/.bin/"));
  const home = physical(modules.slice(0, modules.lastIndexOf("/")) || "/", true);
  for (const root of ctx.ws.roots) {
    const real = physical(root, true);
    if (isTempItem(`${real}/_`)) continue;
    if (withinFolder(real, home)) return true;
    // A project folder above the workspace: `repo/` with its package.json, for a workspace in `repo/bots`.
    if (withinFolder(home, real) && probe?.kind(`${home}/package.json`) === "file" && installedBin(path, program)) return true;
  }
  // The project's own checkout, whose tools a worker's worktree shares.
  return Boolean(ctx.ws.guarded?.some((folder) => withinFolder(physical(folder, true), home))) && installedBin(path, program);
}

/** Programs installed by a package of another name: `node_modules/.bin/tsc` is typescript's. */
const BIN_PACKAGE: Record<string, string> = { tsc: "typescript", tsserver: "typescript", tsgo: "@typescript/native-preview" };

/** A `node_modules/.bin/tsx` that links into its own `node_modules/tsx/`: the installed package's program. */
function installedBin(path: string, program: string): boolean {
  const modules = path.slice(0, path.lastIndexOf("/.bin/"));
  if (!modules.endsWith("/node_modules") || isTempItem(modules) || isTempItem(physical(modules, true))) return false;
  const real = physical(path, true);
  const realModules = physical(modules, true);
  const owner = BIN_PACKAGE[program];
  if (owner && real.startsWith(`${realModules}/${owner}/`)) return true;
  return real.startsWith(`${realModules}/${program}/`) || new RegExp(`^${escapeRegExp(realModules)}/@[\\w.-]+/${escapeRegExp(program)}/`).test(real);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Programs whose arguments are data, so a word like "release" in them names nothing. */
const DATA_ARGS = /^(grep|egrep|fgrep|rg|ag|ack|cat|head|tail|echo|printf|jq|yq|sort|uniq|wc|ls|less|more|diff|tr|cut|column|man|which|type|file|stat|open|code|vim|vi|nano|basename|dirname|realpath|readlink|md5|shasum|sha256sum|base64|xxd|od|strings|tee|touch|mkdir|test|expr|seq|sleep|date|env|printenv|export|set|unset|local|declare|read|wait|kill|pkill|pgrep|ps|lsof|say|pbcopy|pbpaste|clear|history|hash|true|false)$/;

/** Programs that only look, or only print. Ones with a mode that changes something are in programModes. */
const KNOWN_PROGRAM = /^(wc|nl|tac|rev|fold|fmt|paste|join|comm|cmp|diff3|sdiff|colordiff|delta|difft|expand|unexpand|pr|numfmt|uname|whoami|id|groups|users|who|w|last|uptime|df|du|dust|duf|free|vm_stat|vmstat|iostat|top|nproc|getconf|locale|arch|sw_vers|system_profiler|lsb_release|lscpu|lsblk|blkid|findmnt|dmesg|ping|ping6|dig|nslookup|host|whois|traceroute|traceroute6|mtr|netstat|ss|nc|ncat|ssh-keyscan|tput|yes|bc|dc|jot|md5sum|sha1sum|sha224sum|sha384sum|sha512sum|b2sum|cksum|sum|hexdump|zcat|gzcat|zgrep|zless|bzcat|xzcat|zstdcat|lz4cat|fd|fdfind|bat|tokei|cloc|scc|shellcheck|nm|otool|objdump|readelf|ldd|mdfind|mdls|pstree|whereis|apropos|info|tldr|envsubst|getent|gron|htmlq|pwd|exa|eza|lsd|procs|cal|ioreg|pmap|nettop|sar|lsappinfo|sleep|printenv|mktemp|lastb|lastlog|tracepath|tracepath6)$/;

/**
 * The project's own build, test and lint tools. What they run is the project's
 * code, which is the workspace's; outside the workspace they're asked about.
 */
const PROJECT_TOOL = /^(tsc|tsgo|vitest|jest|mocha|ava|eslint|biome|prettier|oxlint|oxfmt|vite|webpack|esbuild|rollup|tsup|turbo|nx|playwright|storybook|pytest|ruff|mypy|black|isort|flake8|pylint|pyright|coverage|tox|nox|go|gofmt|golangci-lint|swift|swiftc|swiftlint|swiftformat|xcodebuild|gcc|g\+\+|clang|clang\+\+|cc|c\+\+|cmake|ninja|meson|rustc|rustfmt|zig|javac|java|kotlinc|wasm-pack|rspec|rubocop|phpunit|knip|madge|lefthook|zod-aot)$/;

/** A word that names a release, not a file about one: `deploy`, `release:prod`, `deploy.yml`, but not `release.test.ts` or `docs/release.md`. */
function releaseWord(word: string): boolean {
  if (word.startsWith("-") || word.includes("/") || /\.(test|spec)\./.test(word) || /\.(md|txt|log|json|ts|tsx|js|mjs|cjs|py|rs|go|java|kt|swift|css|html|lock|toml)$/i.test(word)) return false;
  return RELEASE_WORD.test(word);
}

/** A program this doesn't know: a release when its name or a subcommand says so. */
function other(head: Arg, rest: readonly Arg[], ctx: Ctx): void {
  const program = base(head.texts?.[0] ?? head.value);
  const words = operands(rest).slice(0, 3).map((arg) => arg.value);
  // A data program's words name nothing: `grep deploy log`.
  if (DATA_ARGS.test(program)) return;
  if (RELEASE_WORD.test(program.replace(/\.\w+$/, "")) || words.some(releaseWord)) return add(ctx, "release", `deploys or releases (${[program, ...words].join(" ")})`);
  if (program === "alias" && rest.some((arg) => arg.value.includes("="))) return add(ctx, "unclear", "defines an alias");
  if (program === "bundle" && rest[0]?.value === "exec") return run(rest.slice(1), { kind: "none" }, ctx);
  if (program === "ansible") return ansible(rest, ctx);
  const mode = programModes(program, rest);
  if (mode === "read") return;
  if (mode) return add(ctx, mode.kind, mode.reason);
  if (DATA_ARGS.test(program) || KNOWN_PROGRAM.test(program)) return;
  // The project's own build and test tools, run in the workspace.
  if (PROJECT_TOOL.test(program) && inWorkspace(ctx)) return;
  // `tsc --noEmit` only type-checks, wherever it is: a tsconfig runs nothing and, with no output, writes nothing.
  if (/^(tsc|tsgo)$/.test(program) && !ctx.remote && has(rest, /^--noEmit$/) && !has(rest, /^(-b|--build|-w|--watch|--generateTrace|--listEmittedFiles)$/)) return;
  // The person-only guard (shared/person-only.ts) asks before a chat's first use of a signed-in browser.
  if (/^(ego-browser|agent-browser|browser-use)$/.test(program)) return;
  // A command the read-only check knows only reads, on its own (its redirects are judged here).
  if (readsOnly(argvText([head, ...rest]), 1, null, null, false)) return;
  // Anything else could do anything: fail closed.
  add(ctx, "unclear", `runs ${program}, which this can't judge`);
}

/** `ansible web -a 'uptime'`: the command module's text is run on each host, and judged there. Other modules ask. */
function ansible(rest: readonly Arg[], ctx: Ctx): void {
  const hosts = operands(rest, /^-(m|a|i|u|e|f|l|c|t|B|P|M|T)$|^--(module-name|args|inventory|user|extra-vars|forks|limit|become-user|become-method|connection|tree|background|poll|module-path|timeout|private-key|vault-id|vault-password-file|ssh-common-args|ssh-extra-args|scp-extra-args|sftp-extra-args)$/)[0]?.value ?? "hosts";
  const module = option(rest, /^(-m|--module-name)$/);
  const name = module === undefined ? "command" : module?.texts?.length === 1 ? module.texts[0]! : null;
  if (name && /^(ansible\.builtin\.)?(ping|setup|gather_facts|debug)$/.test(name)) return;
  if (!name || !/^(ansible\.builtin\.)?(command|shell|raw)$/.test(name)) return add(ctx, "unclear", `runs the ansible module ${name ?? "it can't name"}`);
  const args = option(rest, /^(-a|--args)$/);
  if (!args?.texts || args.texts.length !== 1) return add(ctx, "unclear", "runs an ansible command it can't read");
  walkRemote(args.texts[0]!, ctx, `the ansible hosts ${hosts}`);
}

/** Programs that only look in one mode and change something in another. Undefined for programs not listed. */
function programModes(program: string, rest: readonly Arg[]): "read" | Effect | undefined {
  const values = rest.map((arg) => arg.texts?.length === 1 ? arg.texts[0]! : arg.value);
  const first = operands(rest)[0]?.value ?? "";
  const reads = (test: boolean, what: string): "read" | Effect => (test ? "read" : { kind: "unclear", reason: `${what} (${[program, ...values].join(" ").slice(0, 80)})` });
  switch (program) {
    case "journalctl": return reads(!values.some((value) => /^--(vacuum|rotate|flush|sync|relinquish|setup-keys|update-catalog)/.test(value)), "changes the system journal");
    case "hostname": return values.some((value) => !value.startsWith("-")) ? { kind: "write", reason: "changes the machine's name" } : "read";
    case "ifconfig": return reads(values.length <= 1 || values.every((value) => /^-[alLmuvd]+$/.test(value) || !/^(up|down|inet6?|alias|-alias|delete|mtu|ether|lladdr|add|create|destroy)$/.test(value)) && values.filter((value) => !value.startsWith("-")).length <= 1, "changes a network interface");
    case "ip": return reads(!values.some((value) => /^(add|del|delete|set|flush|change|replace|append|prepend|save|restore|exec)$/.test(value)), "changes the network setup");
    case "route": return reads(!values.some((value) => /^(add|delete|del|flush|change)$/.test(value)), "changes the routing table");
    case "openssl": return reads(!values.some((value) => /^-(out|keyout|outdir)$|^--out/.test(value)) && !/^(ca|req|x509|genrsa|genpkey|rand|enc|pkcs12)$/.test(first) || (values.includes("-noout") && !values.some((value) => /^-(out|keyout)$/.test(value))), "writes keys or certificates");
    case "plutil": return reads(values.some((value) => /^-(p|lint|help|type)$/.test(value)) && !values.some((value) => /^-(convert|insert|replace|remove|extract|o)$/.test(value)), "changes a property list");
    case "codesign": return reads(values.some((value) => /^(-d|-dv+|-v+|--verify|--display|-dvvv)$/.test(value)) && !values.some((value) => /^(-s|--sign|--remove-signature|-f|--force)$/.test(value)), "signs or changes a program's signature");
    case "brew": return /^(list|ls|info|search|--prefix|--cellar|--repository|--cache|config|doctor|outdated|deps|uses|leaves|--version|home|desc|log|cat|formulae|casks|commands|shellenv|missing|tap-info|services)$/.test(first) && (first !== "services" || /^(list|info)$/.test(operands(rest)[1]?.value ?? "list")) ? "read" : { kind: "write", reason: `changes installed software (brew ${first})` };
    case "tailscale": return reads(/^(status|ip|version|netcheck|ping|whois|bugreport|exit-node|dns|serve|funnel|switch)$/.test(first) && (!/^(serve|funnel|dns|exit-node|switch)$/.test(first) || /^(status|list|--list)$/.test(operands(rest)[1]?.value ?? values[1] ?? "")), "changes the tailnet connection");
    case "tmux": return reads(/^(ls|list-\w+|capture-pane|capturep|has-session|has|display-message|display|show-\w+|info|server-info|-V)$/.test(values[0] ?? ""), "runs or controls a terminal session");
    case "screen": return reads(/^-(ls|list|v|version)$/.test(values[0] ?? ""), "runs a terminal session");
    case "osascript": return { kind: "unclear", reason: "runs AppleScript, which can do anything" };
    case "ssh-add": return reads(values.length > 0 && values.every((value) => /^-[lLT]+$/.test(value)), "changes the keys ssh uses");
    case "ssh-keygen": return reads(values.some((value) => /^-[a-zA-Z]*[lFyL]/.test(value)) && !values.some((value) => /^-[a-zA-Z]*[RtNpcCAuIOKk]/.test(value)), "makes or changes ssh keys");
    case "shuf": case "iconv": case "xmllint": return reads(!values.some((value) => /^(-o|--output)(=|$)/.test(value)), "writes a file");
    case "uniq": return reads(operands(rest).length <= 1, "writes over its second file");
    // Testing or printing the configuration; without these flags each starts or controls a server.
    case "sshd": return reads(values.some((value) => /^-[a-zA-Z]*[TtV]/.test(value)), "runs or changes the ssh server");
    case "nginx": return reads(values.some((value) => /^-[tTvV]+$/.test(value)) && !values.includes("-s"), "runs or signals nginx");
    case "wg": return reads(/^(show|showconf|--version|--help)$/.test(values[0] ?? "show"), "changes a WireGuard interface");
    default: return undefined;
  }
}

/** Whether the command runs in the workspace (here, with every folder it can be in inside it). */
function inWorkspace(ctx: Ctx): boolean {
  // The project's own checkout counts: its tools run the same code there as in a worktree.
  return !ctx.remote && Boolean(ctx.cwds?.length) && ctx.cwds!.every((cwd) => {
    const real = physical(cwd, true);
    // The temp folders are scratch, not the project: anything can be put there.
    if (isTempItem(`${real}/_`) || isTempItem(`${normalize(cwd)}/_`)) return false;
    return inside(real, ctx, "write") || Boolean(ctx.ws.guarded?.some((folder) => withinFolder(physical(folder, true), real)));
  });
}

/** A program named by its path: a script it can read is judged by its first line and what's in it. */
function pathProgram(script: string, head: Arg, rest: readonly Arg[], ctx: Ctx): void {
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(script);
  const interpreter = shebang ? base(shebang[1] === "/usr/bin/env" || base(shebang[1]!) === "env" ? (shebang[2] ?? "") : shebang[1]!) : "sh";
  const file = scriptFile(head, ctx);
  const inner = scriptContext(file, ctx, head);
  if (inner.trusted === true) projectRelease(head, rest, script, ctx);
  if (/^(sh|bash|zsh|dash|ksh)$/.test(interpreter)) return walk(script, shellScript(inner));
  if (/^python(3(\.\d+)?)?$/.test(interpreter)) return scriptInto(inner, "python", script, ctx.cwds, [head, ...rest], file);
  if (/^(node|nodejs|tsx|bun|deno)$/.test(interpreter)) return scriptInto(inner, "javascript", script, ctx.cwds, [head, ...rest], file);
  addAlways(ctx, "unclear", `runs ${head.value} with ${interpreter || "an interpreter it can't tell"}`);
}

// Project scripts ------------------------------------------------------------

/**
 * Whether a script is the project's own code: in the workspace (not a temp folder,
 * where anything can be put) or the project's checkout, in the git repository the
 * workspace is in and the same as where its branch left origin's default branch
 * (a commit the bot made doesn't count). Not when the command set variables that change
 * what the script runs or loads (`PATH=…`).
 */
function trustedScript(path: string | undefined, ctx: Ctx): boolean | "authored" {
  if (!path || ctx.remote || !probe || ctx.marks.env) return false;
  const real = physical(path, true);
  if (isTempItem(real) || isTempItem(path)) return ownScript(real, ctx);
  if (!probe.committed) return false;
  const roots = [...ctx.ws.roots, ...(ctx.ws.guarded ?? [])].map((root) => physical(root, true)).filter((root) => !isTempItem(`${root}/_`)).filter((root) => withinFolder(root, real));
  if (!roots.length) return false;
  // The workspace's own repository: one the bot made inside it (`git init sub`) doesn't count.
  const top = probe.committed(real);
  return top !== null && roots.some((root) => withinFolder(top, root));
}

/**
 * A script in the temp folders counts like the project's own code when this session made it: written
 * out in full earlier in this command (`cat > /tmp/x.py <<'EOF'`), or made by an earlier request and
 * unchanged since (Workspace.owns). Not once the command writes it some other way, writes where it
 * can't place, or makes a link.
 */
function ownScript(real: string, ctx: Ctx): boolean | "authored" {
  if (!isTempItem(real) || ctx.marks.unplaced || ctx.links.at?.length !== 0) return false;
  const writes = ctx.marks.writes.filter((path) => withinFolder(path, real));
  if (!writes.length) {
    const owned = ctx.ws.owns?.(real);
    return owned === "copy" ? true : owned === "authored" ? "authored" : false;
  }
  const made = ctx.marks.made.filter((creation) => creation.path === real);
  const text = made.at(-1)?.text;
  return writes.every((path) => path === real) && writes.length === made.length && text !== undefined && ctx.files.get(real) === text ? "authored" : false;
}

/** A shell script the session wrote is read by the ordinary rules, command by command: it's forgiven nothing. */
function shellScript(inner: Ctx): Ctx {
  if (inner.trusted === "authored") inner.trusted = false;
  return inner;
}

/** Where a script's commands are read: trusted when it's the project's own code, whatever ran it; `$0` is its name as it was run. */
function scriptContext(file: string | undefined, ctx: Ctx, name?: Arg): Ctx {
  const inner = child(ctx, { trusted: trustedScript(file, ctx) });
  inner.vars.set("0", name?.texts?.length === 1 && !name.glob ? [name.texts[0]!] : null);
  return inner;
}

/**
 * A script that can't be read. It's another file, not the project script running it, so
 * it asks even there: one that's there, one the command wrote, and one at a path it can't
 * place, which the bot may have put anything at. One placed where nothing is runs nothing.
 */
function unreadable(arg: Arg, reason: string, ctx: Ctx): void {
  const file = scriptFile(arg, ctx);
  if (file !== undefined && probe?.kind(file) === "missing" && !ctx.marks.written.has(file)) return add(ctx, "unclear", reason);
  addAlways(ctx, "unclear", file === undefined && ctx.trusted ? `runs ${arg.value}, a file it can't place` : reason);
}

/** A release named in a project script's text, outside comments: `deploy`, `publish`, `release`, `rollback`, `promote` as words. */
const RELEASE_TEXT = /(^|[\s;&|(`'"=/])(deploy|release|publish|rollback|promote)(?=[\s;&|)`'":.-]|$)/im;

/** A project script still asks when its name, its first words, or its text says it releases. */
function projectRelease(head: Arg, rest: readonly Arg[], script: string, ctx: Ctx): void {
  const name = base(head.texts?.[0] ?? head.value);
  const words = operands(rest).slice(0, 3).map((arg) => arg.value);
  if (RELEASE_WORD.test(name.replace(/\.\w+$/, "")) || words.some(releaseWord)) return add(ctx, "release", `runs ${[name, ...words].join(" ")}, a project script that releases`);
  const text = script.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  const found = RELEASE_TEXT.exec(text);
  if (found) add(ctx, "release", `runs ${name}, a project script that mentions ${found[2]}`);
}

/** `python3 -m mod`: a few standard modules are known; anything else runs code this can't read. */
function pythonModule(module: Arg | undefined, rest: readonly Arg[], ctx: Ctx): void {
  const name = module?.texts?.length === 1 ? module.texts[0]! : "";
  if (/^(json\.tool|py_compile|tokenize|this|site|platform|sysconfig|timeit|calendar|base64|uu)$/.test(name)) return;
  if (name === "venv") { for (const target of operands(rest)) change(ctx, "edit", target, "makes a virtual environment in"); return; }
  if (/^(pytest|unittest|mypy|ruff|black|isort|pyflakes|pylint|coverage|doctest|compileall)$/.test(name) && inWorkspace(ctx)) return;
  if (name === "pip" && /^(list|show|freeze|check|--version|-V|help|debug|inspect)$/.test(rest[0]?.value ?? "")) return;
  add(ctx, "unclear", `runs the Python module ${name || "it can't name"}`);
}

function rememberScript(target: Arg, script: string | null | undefined, ctx: Ctx): void {
  if (typeof script !== "string") return;
  const paths = locate(target, ctx, "follow");
  if (paths?.length === 1) ctx.files.set(paths[0]!, script);
}

/** Where a script file named on the command line is, for `__file__` and `import.meta.url`. */
function scriptFile(arg: Arg | undefined, ctx: Ctx): string | undefined {
  const paths = arg && !ctx.remote ? locate(arg, ctx, "follow") : null;
  return paths?.length === 1 ? paths[0] : undefined;
}

function scriptInto(ctx: Ctx, language: "python" | "javascript" | "perl" | "ruby" | "php" | "lua", script: string, cwd = ctx.cwds, argv?: readonly Arg[], file?: string): void {
  if (ctx.trusted === "authored") {
    const runs = scriptRunsPrograms(language, script);
    if (runs) addAlways(ctx, "unclear", `runs ${file ?? "a script"}, which the session wrote and which ${runs}`);
  }
  for (const effect of scriptEffects(language, script, {
    ...(argv ? { argv: argv.map((arg) => (arg.glob ? null : arg.texts)) } : {}),
    ...(file ? { file } : {}),
    remote: ctx.remote !== null,
    cwds: cwd,
    home: ctx.ws.home ?? null,
    shell: (command, folder) => {
      const inner = child(ctx, { cwds: folder === undefined ? cwd : folder ? [folder] : null, out: [] });
      walk(command, inner);
      return inner.out;
    },
    change: (how, path) => {
      const inner = child(ctx, { cwds: cwd, out: [] });
      change(inner, how, path === null ? unknown() : literal(path));
      return inner.out;
    },
    database: (path) => {
      if (path === ":memory:" || path === "") return true;
      const inner = child(ctx, { cwds: cwd });
      const located = locate(literal(path.replace(/^file:/, "").replace(/\?.*$/, "")), inner, "follow");
      return Boolean(located?.every((place) => inside(place, inner, "remove")));
    },
  })) {
    const before = ctx.out.length;
    add(ctx, effect.kind, effect.reason, effect.target);
    if (effect.host && ctx.out.length > before) ctx.out[before]!.host ??= effect.host;
  }
}

// Shells and interpreters ---------------------------------------------------

function shell(program: string, args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  const values = args.map((arg) => arg.value);
  let i = 0;
  let fromStdin = false;
  while (i < values.length) {
    const value = values[i]!;
    if (value === "-o" || value === "+o" || value === "-O" || value === "+O") { i += 2; continue; }
    if (/^[-+][a-zA-Z]+$/.test(value)) {
      if (value.endsWith("o") || value.endsWith("O")) { if (value.includes("s")) fromStdin = true; i += 2; continue; }
      if (value.includes("c")) {
        const code = args[i + 1];
        if (!code?.texts || code.texts.length !== 1) return add(ctx, "unclear", BUILT);
        return walk(code.texts[0]!, child(ctx));
      }
      if (value.includes("s")) fromStdin = true;
      if (value.includes("i")) return add(ctx, "unclear", "opens an interactive shell");
      i++;
      continue;
    }
    if (value === "--") { i++; break; }
    if (value.startsWith("--")) { i++; continue; }
    break;
  }
  if (i < args.length && !fromStdin) {
    const file = args[i]!;
    if (RELEASE_WORD.test(base(file.value).replace(/\.\w+$/, ""))) add(ctx, "release", `runs ${base(file.value)}`);
    const script = namedScript(file, ctx);
    if (script === null) return unreadable(file, `runs ${file.value}, which it can't read`, ctx);
    const inner = scriptContext(scriptFile(file, ctx), ctx, file);
    if (inner.trusted === true) projectRelease(file, args.slice(i + 1), script, ctx);
    return walk(script, shellScript(inner));
  }
  const script = stdinScript(stdin, ctx);
  if (script === undefined) return;
  if (script === null) return add(ctx, "unclear", `runs a ${program} script it can't read`);
  walk(script, child(ctx));
}

function python(args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  const values = args.map((arg) => arg.value);
  let i = 0;
  while (i < values.length && /^-[IBEsSuqObdvRP]+$/.test(values[i]!)) i++;
  while (i < values.length && (values[i] === "-X" || values[i] === "-W")) i += 2;
  const mode = values[i];
  if (/^(-V|--version|-h|--help)$/.test(mode ?? "")) return;
  let script: string | null | undefined;
  let file: string | undefined;
  // sys.argv: the script's name ("-c" or "-"), then the words after it.
  const argv = mode === "-c" ? [literal("-c"), ...args.slice(i + 2)] : args.slice(i);
  if (mode === "-c") script = args[i + 1]?.texts?.length === 1 ? args[i + 1]!.texts![0]! : null;
  else if (mode === "-m") return pythonModule(args[i + 1], args.slice(i + 2), ctx);
  else if (mode === "-" || mode === undefined) script = stdinScript(stdin, ctx);
  else {
    if (RELEASE_WORD.test(base(mode).replace(/\.\w+$/, ""))) add(ctx, "release", `runs ${base(mode)}`);
    script = namedScript(args[i]!, ctx);
    if (script === null) return unreadable(args[i]!, `runs ${args[i]!.value}, which it can't read`, ctx);
    file = scriptFile(args[i], ctx);
  }
  if (script === undefined) return;
  if (script === null) return add(ctx, "unclear", "runs a Python script it can't read");
  const inner = file ? scriptContext(file, ctx) : ctx;
  if (file && inner.trusted === true) projectRelease(args[i]!, args.slice(i + 1), script, ctx);
  scriptInto(inner, "python", script, ctx.cwds, argv, file);
  // Python looks for imports first in the script's folder, or for `-c` and stdin the current one; -I and -P don't.
  if (!values.slice(0, i).some((value) => /^-[a-zA-Z]*[IP]/.test(value))) localImports(script, file ? [file.replace(/\/[^/]*$/, "") || "/"] : ctx.cwds, ctx, 0, inner.trusted === "authored");
}

/** `cd /tmp/p && python3 -c 'import evil'` runs /tmp/p/evil.py: a module next to the script is read like the script. */
function localImports(script: string, folders: readonly string[] | null, ctx: Ctx, depth: number, authored = false): void {
  if (ctx.remote || !probe || !folders) return;
  const names = new Set<string>();
  for (const statement of script.split(/[\n;]/)) {
    const from = /^\s*from\s+([A-Za-z_]\w*)/.exec(statement);
    if (from) names.add(from[1]!);
    const imported = /^\s*import\s+(.+)$/.exec(statement);
    for (const part of imported?.[1]!.split(",") ?? []) {
      const name = /^\s*([A-Za-z_]\w*)/.exec(part)?.[1];
      if (name) names.add(name);
    }
  }
  for (const name of names) {
    for (const folder of folders) {
      const real = physical(folder, true);
      if (probe.kind(`${real}/${name}`) === "dir") { addAlways(ctx, "unclear", `imports the package ${name} from ${real}, which it doesn't read`); continue; }
      const path = `${real}/${name}.py`;
      if (!ctx.files.has(path) && !ctx.marks.written.has(path) && probe.kind(path) !== "file") continue;
      // A script the session wrote runs no other file as code.
      if (authored) { addAlways(ctx, "unclear", `imports ${path}, another file run as code`); continue; }
      const code = ctx.files.get(path) ?? (ctx.marks.written.has(path) ? null : readScript(path));
      if (code === null || depth >= 3) { addAlways(ctx, "unclear", `imports ${path}, which it can't read`); continue; }
      scriptInto(scriptContext(path, ctx), "python", code, ctx.cwds, undefined, path);
      localImports(code, folders, ctx, depth + 1);
    }
  }
}

function javascript(args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  const values = args.map((arg) => arg.value);
  const evalAt = values.findIndex((value) => /^(-e|--eval|-p|--print)$/.test(value));
  let script: string | null | undefined;
  let file: string | undefined;
  if (evalAt >= 0) script = args[evalAt + 1]?.texts?.length === 1 ? args[evalAt + 1]!.texts![0]! : null;
  else {
    const at = args.findIndex((arg, i) => !arg.value.startsWith("-") && !/^(-r|--require|--import|--loader|-C|--conditions)$/.test(values[i - 1] ?? ""));
    if (at < 0 || values[at] === "-") script = stdinScript(stdin, ctx);
    else {
      script = namedScript(args[at]!, ctx);
      if (script === null) return unreadable(args[at]!, `runs ${args[at]!.value}, which it can't read`, ctx);
      file = scriptFile(args[at], ctx);
      const inner = scriptContext(file, ctx);
      if (inner.trusted === true) projectRelease(args[at]!, args.slice(at + 1), script, ctx);
      // Preloaded modules are other code run with a script the session wrote.
      if (inner.trusted === "authored" && values.slice(0, at).some((value) => /^(-r|--require|--import|--loader|--experimental-loader)(=|$)/.test(value))) addAlways(ctx, "unclear", `runs ${args[at]!.value} with modules loaded before it`);
      // process.argv: node, the script, then the words after it.
      return scriptInto(inner, "javascript", script, ctx.cwds, args.slice(at), file);
    }
  }
  if (script === undefined) return;
  if (script === null) return add(ctx, "unclear", "runs a JavaScript program it can't read");
  scriptInto(ctx, "javascript", script, ctx.cwds, undefined, file);
}

/** The flags of each substitution when a perl script is only `s/a/b/g; s/c/d/`, else null. */
function perlSubstitutions(script: string): string[] | null {
  const flags: string[] = [];
  let rest = script;
  while (rest.trim()) {
    const match = /^\s*s([^\w\s])(?:\\.|(?!\1).)*?\1(?:\\.|(?!\1).)*?\1([a-z]*)\s*(?:;|$)/s.exec(rest);
    if (!match) return null;
    flags.push(match[2]!);
    rest = rest.slice(match[0].length);
  }
  return flags.length ? flags : null;
}

function interpreter(program: string, args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  const language = program === "perl" ? "perl" : program === "ruby" ? "ruby" : program === "php" ? "php" : "lua";
  const values = args.map((arg) => arg.value);
  const scripts: string[] = [];
  const files: Arg[] = [];
  let unreadable = false;
  for (let i = 0; i < args.length; i++) {
    const value = values[i]!;
    if (/^-[a-zA-Z0-9]*[eE]$/.test(value) || value === "-r") {
      const code = args[i + 1];
      if (value !== "-r") { if (code?.texts?.length === 1) scripts.push(code.texts[0]!); else unreadable = true; }
      i++;
      continue;
    }
    if (value.startsWith("-")) continue;
    files.push(args[i]!);
  }
  // A substitution with the `e` flag runs its replacement as code.
  if (program === "perl" && scripts.some((script) => perlSubstitutions(script)?.some((flag) => flag.includes("e")))) return add(ctx, "unclear", "runs perl code from a substitution");
  const inPlace = has(args, /^-[a-zA-Z0-9]*i/);
  if (inPlace) {
    for (const file of scripts.length ? files : files.slice(1)) change(ctx, "edit", file);
    if (program === "perl" && scripts.length && scripts.every((script) => perlSubstitutions(script)?.every((flag) => /^[gimsxr]*$/.test(flag)))) return;
  }
  if (unreadable) return add(ctx, "unclear", `runs ${program} code it can't read`);
  if (!scripts.length) {
    const script = files[0] ? namedScript(files[0], ctx) : stdinScript(stdin, ctx);
    if (typeof script === "string") scripts.push(script);
    else if (inPlace) return add(ctx, "unclear", `edits files in place with ${program} code it can't read`);
    else if (script === null || files[0]) return add(ctx, "unclear", `runs ${program} code it can't read`);
    else return;
  }
  for (const script of scripts) scriptInto(ctx, language, script);
}

function sed(args: readonly Arg[], ctx: Ctx): void {
  const values = args.map((arg) => arg.value);
  const parsed = sedScripts(values);
  if (!parsed) return;
  for (const script of parsed.scripts) {
    // `sed "s|^|$f: |"` in `for f in a b`: each script it can be is read.
    const arg = args[script.index];
    const texts = arg?.texts?.length === 1 ? [script.text] : arg?.texts && !arg.glob ? arg.texts.map((text) => sedScripts(values.map((value, i) => (i === script.index ? text : value)))?.scripts.find((other) => other.index === script.index)?.text ?? null) : [null];
    const all = texts.length <= 16 ? texts : [null];
    for (const text of all) {
      const effects = text === null ? null : sedEffects(text);
      if (!effects) return add(ctx, "unclear", "runs a sed script it can't read");
      if (effects.runs) return add(ctx, "unclear", "runs a shell command from sed");
      for (const written of effects.writes) change(ctx, "overwrite", literal(written));
    }
  }
  if (!parsed.inPlace) return;
  const scripts = new Set(parsed.scripts.map((script) => script.index));
  args.forEach((arg, i) => {
    if (scripts.has(i) || arg.value === "" || arg.value.startsWith("-") || /^(-l|--line-length|-e|--expression|-f|--file)$/.test(values[i - 1] ?? "")) return;
    if (/^-[a-zA-Z]*i$/.test(values[i - 1] ?? "") && /^\.\w*$/.test(arg.value)) return;
    change(ctx, "edit", arg);
  });
}

function awk(args: readonly Arg[], ctx: Ctx): void {
  let i = 0;
  while (i < args.length) {
    const value = args[i]!.value;
    if (value === "--") { i++; break; }
    if (value === "-f" || value.startsWith("--file") || value === "-i" || value.startsWith("--include")) return;
    if (/^-[Fv]$/.test(value)) { i += 2; continue; }
    if (!value.startsWith("-")) break;
    i++;
  }
  const program = args[i];
  if (!program?.texts || program.texts.length !== 1) return;
  const effects = awkEffects(program.texts[0]!);
  if (effects.runs) return add(ctx, "unclear", "runs a shell command from awk");
  for (const written of effects.writes) change(ctx, "overwrite", written ? literal(written) : unknown());
}

/** The files an option writes to: `-oFILE`, `-o FILE`, `--output=FILE`, `--output FILE`. */
function outputs(args: readonly Arg[], short: RegExp, long: string | null): Arg[] {
  const found: Arg[] = [];
  for (let i = 0; i < args.length; i++) {
    const value = args[i]!.value;
    if (long && value.startsWith(`${long}=`)) found.push(literal(value.slice(long.length + 1)));
    else if (long && value === long) found.push(args[++i] ?? unknown());
    else if (!value.startsWith("--")) {
      const match = short.exec(value);
      if (match) found.push(match[1] ? literal(match[1]) : (args[++i] ?? unknown()));
    }
  }
  return found;
}

// Files --------------------------------------------------------------------

/** Short options that take a value, in copy's programs. */
const COPY_VALUED = "tSbmogV";

/** Options of cp and mv whose writes copy places: a target file, or a target folder (`-t`). Any other asks in a command that runs an absent tool (settleAbsentTools). */
const COPY_PLACED = /^-[RrafinpvLPHlsxudt]$|^--(force|recursive|archive|verbose|no-clobber|interactive|update(=[\w-]+)?|preserve(=[\w,]+)?|no-preserve=[\w,]+|dereference|no-dereference|link|symbolic-link|one-file-system|target-directory(=.*)?|strip-trailing-slashes|reflink(=\w+)?|sparse=\w+|attributes-only|remove-destination|copy-contents)$/s;

/** `-rt DIR`, `-t..`: short options one by one, a valued one's value as its own word (`-r -t DIR`, `-t ..`). */
function splitShortOptions(args: readonly Arg[]): Arg[] {
  const out: Arg[] = [];
  let options = true;
  for (const arg of args) {
    const text = arg.texts?.length === 1 && !arg.glob ? arg.texts[0]! : null;
    if (options && text === "--") options = false;
    if (!options || !text || text.length === 2 || !/^-[a-zA-Z]/.test(text)) { out.push(arg); continue; }
    for (let i = 1; i < text.length; i++) {
      out.push(literal(`-${text[i]}`));
      if (COPY_VALUED.includes(text[i]!)) {
        if (i + 1 < text.length) out.push(literal(text.slice(i + 1)));
        break;
      }
    }
  }
  return out;
}

function copy(program: string, raw: readonly Arg[], ctx: Ctx): void {
  const args = splitShortOptions(raw);
  const valued = /^-[tSbmogV]$|^--(target-directory|suffix|backup|mode|owner|group)$/;
  for (let i = 0; i < args.length; i++) {
    const value = args[i]!.value;
    if (value === "--") break;
    if (!value.startsWith("-") || value === "-") continue;
    if (!COPY_PLACED.test(value)) ctx.marks.mayWrite = true;
    if (value === "-t" || value === "--target-directory") i++;
  }
  const plain = operands(args, valued);
  const targetDir = option(args, /^(-t|--target-directory)$/);
  const move = program === "mv" || program === "gmv";
  if (program === "install" && has(args, /^-[a-zA-Z]*d$/)) { for (const dir of plain) change(ctx, "edit", dir); return; }
  if (program === "ln" && plain.length === 1 && !targetDir) {
    const link = literal(base(plain[0]!.value) || ".");
    change(ctx, "edit", link, "links");
    return noteLink(link, ctx);
  }
  const sources = targetDir ? plain : plain.slice(0, -1);
  const destination = targetDir ?? plain.at(-1);
  if (!destination || !sources.length) return;
  // ln without -f won't replace anything, and neither will `cp -n`, `--no-clobber` or `--update=none` (unless -f comes too).
  const forced = has(args, /^-[a-zA-Z]*f|^--force$/);
  const keeps = program !== "ln" && program !== "install" && program !== "ditto" && !forced && has(args, /^-[a-zA-Z]*n[a-zA-Z]*$|^--no-clobber$|^--update=none(-fail)?$/);
  const replaces = program === "ln" ? forced : !keeps;
  const into = targetDir !== undefined || sources.length > 1 || destination.value.endsWith("/") || kindOf(destination, ctx) === "dir";
  for (const source of sources) {
    if (move) change(ctx, "move", source);
    const name = source.texts?.length === 1 && !source.glob ? base(source.texts[0]!.replace(/\/+$/, "")) : null;
    const target = !into ? destination : name ? mapPaths(destination, (text) => `${text.replace(/\/+$/, "")}/${name}`) : null;
    // A move renames onto the destination's own entry: `mv x zlink` replaces the link, not the file it points to.
    if (target) {
      change(ctx, replaces ? "replace" : "edit", target, program === "ln" ? "links over" : undefined, move);
      if (/^(cp|gcp|install)$/.test(program) && !has(args, /^-[a-zA-Z]*[ls]|^--(link|symbolic-link)$/)) noteCopy(source, target, ctx);
    } else {
      // Files it can't name land somewhere it can't say: a tool run later may be one (settleAbsentTools).
      ctx.marks.mayWrite = true;
      if (!destinationInside(destination, ctx)) {
        const kind = !replaces ? "write" : ctx.trusted && !locate(destination, ctx, "follow") ? "unclear" : "delete";
        add(ctx, kind, `${move ? "moves" : "copies"} files it can't name into ${destination.value}`, kind === "delete" ? { on: "file", op: "overwrite", paths: locate(destination, ctx, "follow") } : undefined);
      }
    }
    if (program === "ln") {
      if (target) noteLink(target, ctx);
      else ctx.links.at = null;
    }
  }
}

/** `cp deploy/patrol.py /tmp/old/patrol.py`: one file copied into the temp folders (see commandWrites for which sources count). */
function noteCopy(source: Arg, target: Arg, ctx: Ctx): void {
  if (ctx.depth !== 0 || ctx.remote || !probe || ctx.command?.inFunction || source.glob || target.glob) return;
  const from = locate(source, ctx, "follow");
  const to = locate(target, ctx, "follow");
  if (from?.length === 1 && to?.length === 1 && isTempItem(to[0]!) && probe.kind(from[0]!) === "file") ctx.marks.made.push({ path: to[0]!, from });
}

/** `ln -s ~ /tmp/h && rm -rf /tmp/h/`: a path through a link made earlier in the command goes wherever it points. */
function noteLink(link: Arg, ctx: Ctx): void {
  const paths = ctx.remote ? null : locate(link, ctx, "entry");
  if (!paths) ctx.links.at = null;
  else ctx.links.at?.push(...paths);
}

function kindOf(arg: Arg, ctx: Ctx): "file" | "dir" | "missing" | null {
  if (ctx.remote || !probe) return null;
  const paths = locate(arg, ctx, "follow");
  return paths?.length === 1 ? probe.kind(paths[0]!) : null;
}

function destinationInside(arg: Arg, ctx: Ctx): boolean {
  const paths = locate(arg, ctx, "follow");
  return Boolean(paths?.every((path) => inside(path, ctx, "replace")));
}

/** Keys, tokens and credential stores: sending one to another machine gives it away, which can't be taken back. */
const SECRET_FILE = /(^|\/)\.ssh(\/(?!.*\.pub$|known_hosts|config$).*)?\/?$|(^|\/)\.(aws|gnupg|kube|docker|azure|config\/gcloud|config\/gh)(\/|$)|(^|\/)\.env(\.(?!example$|sample$|template$)[\w.-]+)?$|\.(pem|key|p12|pfx|keystore|jks)$|(^|\/)(credentials|secrets?)(\.\w+)?$|(^|\/)\.(netrc|git-credentials|npmrc|pypirc|pgpass)$|(^|\/)\.paseo(\/|$)/;

/** Whether what's sent to another machine may be a secret: one named as such, or a source this can't pin down. */
function sendsSecret(sources: readonly Arg[], ctx: Ctx): boolean {
  return sources.some((source) => {
    if (REMOTE_PATH.test(source.value)) return false;
    const texts = source.texts?.map((text) => (ctx.ws.home ? text.replace(/^~(?=\/|$)/, ctx.ws.home) : text));
    return !texts || texts.some((text) => SECRET_FILE.test(text) || (ctx.ws.home !== undefined && ctx.ws.home !== null && (text === ctx.ws.home || text === "~" || text === `${ctx.ws.home}/`)));
  });
}

function rsync(args: readonly Arg[], ctx: Ctx): void {
  const shellOption = option(args, /^(-e|--rsh)$/);
  if (shellOption !== undefined && !(shellOption?.texts?.length === 1 && /^ssh(\s+-[46CAqTvx]+|\s+-[pilo]\s*\S+)*$/.test(shellOption.texts[0]!))) return add(ctx, "unclear", CHOSEN);
  if (option(args, /^--rsync-path$/) !== undefined) return add(ctx, "unclear", CHOSEN);
  const plain = operands(args, /^-[eTBfM]$|^--(rsh|rsync-path|temp-dir|filter|exclude|include|exclude-from|include-from|files-from|partial-dir|backup-dir|suffix|chmod|chown|log-file|password-file|timeout|contimeout|port|bwlimit|max-size|min-size|compare-dest|copy-dest|link-dest|out-format)$/);
  if (plain.length < 2) return;
  const destination = plain.at(-1)!;
  // `--del` is rsync's own short name for `--delete-during`; `--remove-sent-files` the old name for `--remove-source-files`.
  const deletes = has(args, /^--del(ete\S*)?$/);
  if (has(args, /^--remove-(source|sent)-files$/)) for (const source of plain.slice(0, -1)) change(ctx, "move", source);
  if (REMOTE_PATH.test(destination.value) && sendsSecret(plain.slice(0, -1), ctx)) return add(ctx, "release", "sends a key or credential file to another machine");
  if (REMOTE_PATH.test(destination.value)) {
    const host = /^(?:rsync:\/\/)?(?:[^@/\s]+@)?([^:/\s]+)/.exec(destination.value)?.[1] ?? "another machine";
    ctx.out.push({ kind: deletes ? "delete" : "write", reason: deletes ? "deletes files on another machine to match a copy" : "copies to another machine", host: ctx.remote ?? host });
    return;
  }
  const at = locate(destination, ctx, "follow");
  const plugin = ctx.remote ? undefined : at?.find((path) => installedPlugin(path, ctx));
  if (plugin && pluginInstall(ctx, at!, `${deletes ? "deletes files in and copies into" : "copies into"} ${plugin}, a plugin the running daemon loads`)) return;
  if (plugin) return addAlways(ctx, "release", `copies into ${plugin}, a plugin the running daemon loads`);
  if (destinationInside(destination, ctx)) return;
  if (!at && ctx.trusted) return add(ctx, "unclear", `copies into a path it can't pin down (${destination.value})`);
  // Deleting what a backup earlier in the list holds: judged as the copy it is.
  if (deletes && at?.length && at.every((path) => inside(path, ctx, "replace") || backedUp(path, ctx))) return change(ctx, "edit", destination, "copies into");
  add(ctx, deletes ? "delete" : "write", `${deletes ? "deletes files in" : "copies into"} ${destination.value}`, deletes ? { on: "file", op: "remove", paths: at } : undefined);
}

// Backups ------------------------------------------------------------------

/**
 * `cp -a T B`, `cp -R T B`, `rsync -a T/ B/`, `tar czf B.tgz T`: a whole copy of T,
 * nothing left out. Only these options: anything else may copy part of it, link
 * instead of copying, or skip what's already there. Null when it isn't one.
 */
function fullBackup(program: string, args: readonly Arg[]): { sources: Arg[]; destination: Arg } | null {
  const plain: Arg[] = [];
  let recursive = false;
  let ended = false;
  if (program === "cp" || program === "gcp" || program === "rsync") {
    const rsync = program === "rsync";
    for (const arg of args) {
      const value = arg.value;
      if (!ended && value === "--") { ended = true; continue; }
      if (!ended && value.startsWith("-") && value !== "-") {
        if (rsync ? /^-[avrlptgoDhHzcqiPAXE]+$/.test(value) : /^-[aRrpPvfHLd]+$/.test(value)) { if (/[aRr]/.test(value)) recursive = true; continue; }
        if (/^--(archive|recursive)$/.test(value)) { recursive = true; continue; }
        if (rsync ? /^--(verbose|progress|human-readable|stats|checksum|hard-links|acls|xattrs|perms|times|links|quiet|itemize-changes)$/.test(value) : /^--(verbose|force|preserve(=[\w,]+)?|dereference|no-dereference)$/.test(value)) continue;
        return null;
      }
      plain.push(arg);
    }
    if (!recursive || plain.length !== 2 || (rsync && plain.some((arg) => REMOTE_PATH.test(arg.value)))) return null;
    return { sources: [plain[0]!], destination: plain[1]! };
  }
  if (program !== "tar" && program !== "gtar" && program !== "bsdtar") return null;
  let archive: Arg | undefined;
  let create = false;
  for (let i = 0; i < args.length; i++) {
    const value = args[i]!.value;
    // `tar czf B.tgz T`: the first word may be its letters without a dash. A cluster's `f` is last and takes the next word.
    const cluster = /^-?([czjJvpPha]*)(f?)$/.exec(value);
    if (!ended && cluster && (value.startsWith("-") || i === 0) && value !== "-" && value !== "") {
      if (cluster[1]!.includes("c")) create = true;
      if (cluster[2]) archive = args[++i];
      continue;
    }
    const file = /^--file(=(.*))?$/s.exec(value);
    if (!ended && file) { archive = file[1] ? literal(file[2]!) : args[++i]; continue; }
    if (!ended && value === "--create") { create = true; continue; }
    if (!ended && /^--(gzip|bzip2|xz|zstd|verbose|dereference|preserve-permissions|auto-compress)$/.test(value)) continue;
    if (!ended && value === "--") { ended = true; continue; }
    if (!ended && value.startsWith("-")) return null;
    plain.push(args[i]!);
  }
  if (!create || !archive || archive.value === "-" || !plain.length) return null;
  return { sources: plain, destination: archive };
}

/**
 * After a whole backup of T in an `&&` list, a later step there that deletes or
 * writes over something in T can be undone: if the backup fails, the list stops
 * before it. Only when nothing but `&&` comes between them (`;` or `||` would run
 * it anyway), the backup's own output isn't piped (the pipe's status would hide a
 * failure), T isn't a link (copied as a link, it holds nothing), and the backup
 * lands outside the workspace and outside T, where nothing in the list deletes it
 * without asking. Here, as found on the disk.
 */
function noteBackup(program: string, args: readonly Arg[], ctx: Ctx): void {
  const command = ctx.command;
  if (ctx.remote || !probe || !command?.chain || command.orBefore || command.pipes) return;
  const backup = fullBackup(program, args);
  if (!backup) return;
  const to = locate(backup.destination, ctx, "follow");
  const toEntries = locate(backup.destination, ctx, "entry");
  if (!to?.length || !toEntries?.length || backup.destination.glob) return;
  for (const source of backup.sources) {
    if (source.glob || source.texts?.length !== 1) continue;
    const found = locate(source, ctx, "entry");
    if (found?.length !== 1) continue;
    const path = found[0]!.replace(/\/+$/, "") || "/";
    const kind = probe.kind(path);
    if ((kind !== "file" && kind !== "dir") || physical(path, true) !== path) continue;
    if ([...to, ...toEntries].some((place) => withinFolder(path, place) || withinFolder(place, path) || inside(place, ctx, "remove"))) continue;
    ctx.backups.push({ chain: command.chain, source: path, to: to[0]! });
  }
}

/** Where a backup earlier in this `&&` list holds what's at `path`; null when none does. */
function backedUp(path: string, ctx: Ctx): string | null {
  const command = ctx.command;
  if (ctx.remote || !command?.chain || command.orBefore || touchesCredentials(path, ctx)) return null;
  return ctx.backups.find((backup) => backup.chain === command.chain && withinFolder(backup.source, path))?.to ?? null;
}

/** Whether a path is, or holds, credentials or login settings: those always ask, backed up or not. */
function touchesCredentials(path: string, ctx: Ctx): boolean {
  if (credentialPlace(path, ctx)) return true;
  const home = ctx.ws.home?.replace(/\/+$/, "");
  const places = [...(home ? [".ssh", ".aws", ".gnupg", ".kube", ".config/gh", ".docker/config.json", ".netrc", ".paseo/config.json"].map((name) => `${home}/${name}`) : []), "/etc/ssh", "/etc/sudoers", "/private/etc/ssh", "/private/etc/sudoers", "/root", "/home"];
  return places.some((place) => withinFolder(path, place));
}

function scp(args: readonly Arg[], ctx: Ctx): void {
  if (has(args, /^-[^-]*[S3]/) || args.some((arg) => /ProxyCommand|LocalCommand/i.test(arg.value))) return add(ctx, "unclear", CHOSEN);
  const plain = operands(args, /^-[PicoFJlS]$/);
  if (plain.length < 2) return;
  const destination = plain.at(-1)!;
  if (REMOTE_PATH.test(destination.value) && sendsSecret(plain.slice(0, -1), ctx)) return add(ctx, "release", "sends a key or credential file to another machine");
  if (REMOTE_PATH.test(destination.value)) return add(ctx, "write", "copies to another machine");
  copy("cp", [...plain.slice(0, -1), destination], ctx);
}

function find(args: readonly Arg[], ctx: Ctx): void {
  const values = args.map((arg) => arg.value);
  const firstTest = values.findIndex((value) => /^[-(!]/.test(value) && !/^-[HLP]$/.test(value));
  const starts = args.slice(0, firstTest < 0 ? args.length : firstTest).filter((arg) => !/^-[HLP]$/.test(arg.value));
  const roots = starts.length ? starts : [literal(".")];
  // A start that's a whole root counts as inside: find never removes the folder it starts from.
  const under = (arg: Arg): Arg => mapPaths(arg, (text) => `${text.replace(/\/+$/, "")}/x`);
  if (values.includes("-delete")) for (const start of roots) change(ctx, "remove", under(start), "deletes what it finds in", false, parentOf);
  for (let i = 0; i < values.length; i++) {
    if (/^-(fprint|fprint0|fprintf|fls)$/.test(values[i]!)) change(ctx, "overwrite", args[i + 1] ?? unknown());
    if (!/^-(exec|execdir|ok|okdir)$/.test(values[i]!)) continue;
    const end = args.findIndex((arg, at) => at > i && (arg.value === ";" || (arg.value === "+" && values[at - 1] === "{}")));
    if (end < 0 || end === i + 1) return add(ctx, "unclear", "runs a command on each file it finds");
    for (const start of roots) {
      const found = under(start);
      const inner = args.slice(i + 1, end).map((arg) => (arg.value === "{}" ? found : arg.value.includes("{}") ? unknown(arg.value) : arg));
      const before = ctx.out.length;
      run(inner, { kind: "none" }, ctx);
      // What `-exec rm {}` deletes is found in the folder it searches: that's what a snapshot has to hold.
      for (const effect of ctx.out.slice(before)) {
        if (effect.target?.on === "file" && effect.target.paths) effect.target = { ...effect.target, paths: effect.target.paths.map((path) => (path.endsWith("/x") ? parentOf(path) : path)) };
      }
    }
    i = end;
  }
}

// Web ----------------------------------------------------------------------

const CURL_VALUE_FLAGS = new Set("AbcCdDeEFHKmoQrtTuUwxXyYz");

function curl(args: readonly Arg[], ctx: Ctx): void {
  let method: string | null = null;
  let sends = false;
  const values = args.map((arg) => arg.value);
  if (withoutCurlProxies(values).some(otherScheme)) add(ctx, "unclear", "sends to a URL that isn't http or https, which can reach any port or file");
  const look = (flag: string, value: Arg | undefined) => {
    if (flag === "X" || flag === "--request") method = (value?.texts?.[0] ?? "?").toUpperCase();
    else if (flag === "o" || flag === "--output" || flag === "D" || flag === "--dump-header" || flag === "c" || flag === "--cookie-jar" || flag === "--stderr" || flag === "--trace" || flag === "--trace-ascii" || flag === "--libcurl") change(ctx, "overwrite", value ?? unknown());
    else if (flag === "O" || flag === "--remote-name" || flag === "J") change(ctx, "edit", option(args, /^--output-dir$/) ?? literal("."), "saves a download into");
    else if (/^(d|F|T|G)$/.test(flag) || /^--(data\S*|json|form\S*|upload-file|url-query)$/.test(flag)) sends = sends || flag !== "G";
    else if (flag === "K" || flag === "--config") add(ctx, "unclear", "reads its options from a file");
  };
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (value.startsWith("--")) {
      const [flag, inline] = value.split(/=(.*)/s);
      const takes = /^--(request|output|dump-header|cookie-jar|stderr|trace|trace-ascii|libcurl|data\S*|json|form\S*|upload-file|config|output-dir|header|max-time|connect-timeout|user-agent|user|proxy|preproxy|proxy-user|socks4|socks4a|socks5|socks5-hostname|write-out|referer|cookie|retry|resolve|cacert|cert|key|range|interface|limit-rate|url-query)$/.test(flag!);
      look(flag!, inline !== undefined ? literal(inline) : takes ? args[i + 1] : undefined);
      if (takes && inline === undefined) i++;
      continue;
    }
    if (value.startsWith("-") && value.length > 1) {
      for (let at = 1; at < value.length; at++) {
        const flag = value[at]!;
        if (CURL_VALUE_FLAGS.has(flag)) {
          const inline = value.slice(at + 1);
          look(flag, inline ? literal(inline) : args[i + 1]);
          if (!inline) i++;
          break;
        }
        look(flag, undefined);
      }
    }
  }
  web(ctx, method ?? (sends ? "POST" : "GET"), "curl");
}

function web(ctx: Ctx, method: string, program: string): void {
  if (method === "DELETE") add(ctx, "delete", `sends an HTTP DELETE with ${program}`);
  else if (!/^(GET|HEAD|OPTIONS)$/.test(method)) add(ctx, "write", `sends an HTTP ${method} with ${program}`);
}

function wget(args: readonly Arg[], ctx: Ctx): void {
  let method = "GET";
  let output: Arg | null = null;
  let spider = false;
  for (let i = 0; i < args.length; i++) {
    const value = args[i]!.value;
    const [flag, inline] = value.startsWith("--") ? value.split(/=(.*)/s) : [value, undefined];
    const next = () => (inline !== undefined ? literal(inline) : args[++i] ?? unknown());
    if (flag === "--method") method = (next().texts?.[0] ?? "?").toUpperCase();
    else if (/^--(post-data|post-file|body-data|body-file)$/.test(flag!)) { next(); if (method === "GET") method = "POST"; }
    else if (flag === "--output-document") output = next();
    else if (flag === "--directory-prefix") output = { ...next(), value: "dir" };
    else if (flag === "--spider") spider = true;
    else if (!value.startsWith("--") && value.startsWith("-") && /O/.test(value)) {
      const at = value.indexOf("O");
      output = value.slice(at + 1) ? literal(value.slice(at + 1)) : (args[++i] ?? unknown());
    }
  }
  web(ctx, method, "wget");
  if (spider) return;
  if (output && output.value !== "-" && output.texts?.[0] !== "-") change(ctx, output.value === "dir" ? "edit" : "overwrite", output);
  else if (!output) change(ctx, "edit", literal("."), "saves a download into");
}

function httpie(args: readonly Arg[], ctx: Ctx): void {
  const plain = operands(args, /^-[aov]$|^--(auth|output|session|session-read-only|verify|cert|cert-key|timeout|proxy)$/);
  const method = /^[A-Z]+$/.test(plain[0]?.value ?? "") ? plain[0]!.value : null;
  const items = plain.slice(method ? 2 : 1);
  web(ctx, method ?? (items.some((item) => /^[^=:@]+(=|:=|@)/.test(item.value)) ? "POST" : "GET"), "httpie");
}

// Other machines --------------------------------------------------------------

function ssh(args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  if (args.length === 2 && args[0]!.value === "-G") return;
  // `for h in a b; do ssh "$h" …`: checked for each value the word can take.
  const several = args.findIndex((arg) => (arg.texts?.length ?? 0) > 1 && !arg.glob);
  if (several >= 0) {
    for (const text of args[several]!.texts!) ssh(args.map((arg, i) => (i === several ? literal(text) : arg)), stdin, ctx);
    return;
  }
  if (sshControlOnly(args)) return;
  const words = args.map((arg) => (arg.texts?.length === 1 && !arg.glob ? wordOf(arg.texts[0]!) : wordOf(arg.value, false)));
  const parsed = sshCommandWords(words);
  if (!parsed) return add(ctx, "unclear", "opens a connection it can't read the purpose of");
  const host = parsed.host.value;
  if (!parsed.command.every(exact)) return add(ctx, "unclear", `runs a command on ${host} that's built here at run time`);
  const remote = parsed.command.map((word) => word.value).join(" ");
  const noStdin = args.some((arg) => /^-[46AaCfGgKkMNnqsTtVvXxYy]*n[46AaCfGgKkMNnqsTtVvXxYy]*$/.test(arg.value));
  if (remote.trim()) {
    // `ssh host bash -s < script` or `ssh host 'python3 -'`: the script on stdin runs there.
    const inner = parse(remote);
    const fed = inner?.length === 1 && !noStdin && /^(bash|sh|zsh|dash|ksh|sudo|python3?|perl|ruby|node)$/.test(base(inner[0]!.words[0]?.value ?? "")) ? stdinScript(stdin, ctx) : undefined;
    if (fed === undefined || fed === null) return walkRemote(remote, ctx, host);
    return walkRemote(`${remote} <<'__PASEO_STDIN__'\n${fed}\n__PASEO_STDIN__`, ctx, host);
  }
  if (noStdin) return;
  const script = stdinScript(stdin, ctx);
  if (script === undefined) return add(ctx, "unclear", `opens a shell on ${host}`);
  if (script === null) return add(ctx, "unclear", `runs a script on ${host} it can't read`);
  walkRemote(script, ctx, host);
}

/** ssh options that take a value, as `-oValue` or `-o Value`. */
const SSH_VALUED = new Set("BbcDEeFIiJLlmOopQRSWw");
/** `-o` settings that forward, run something here, or read settings from elsewhere. */
const SSH_ACTIVE_OPTION = /^(localforward|remoteforward|dynamicforward|tunnel|tunneldevice|localcommand|permitlocalcommand|proxycommand|knownhostscommand|remotecommand|include|forwardagent|forwardx11|forwardx11trusted|stdinnull|sessiontype|requesttty)$/i;

/**
 * `ssh -fN -o ControlMaster=yes host` and `ssh -O check|exit host`: only opens,
 * checks or closes a shared connection. Nothing runs and nothing is forwarded.
 */
function sshControlOnly(args: readonly Arg[]): boolean {
  const flags = new Set<string>();
  const values: [string, string][] = [];
  let host: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.texts || arg.texts.length !== 1 || arg.glob) return false;
    const text = arg.texts[0]!;
    if (host !== null) return false;
    if (!text.startsWith("-") || text === "-") { host = text; continue; }
    for (let at = 1; at < text.length; at++) {
      const flag = text[at]!;
      if (!SSH_VALUED.has(flag)) { flags.add(flag); continue; }
      const value = at + 1 < text.length ? text.slice(at + 1) : args[++i]?.texts?.length === 1 ? args[i]!.texts![0]! : null;
      if (value === null) return false;
      values.push([flag, value]);
      break;
    }
  }
  if (!host) return false;
  const control = values.filter(([flag]) => flag === "O").map(([, value]) => value);
  if (control.some((value) => !/^(check|exit|stop)$/.test(value))) return false;
  if (!flags.has("N") && !control.length) return false;
  if (values.some(([flag]) => /^[LRDWwEF]$/.test(flag)) || flags.has("A") || flags.has("X") || flags.has("Y") || flags.has("t")) return false;
  return values.every(([flag, value]) => flag !== "o" || /^[A-Za-z]+(=|\s)/.test(value) && !SSH_ACTIVE_OPTION.test(value.split(/[=\s]/)[0]!));
}

function wordOf(value: string, isLiteral = true): Word {
  return { value, literal: isLiteral, splits: !isLiteral, first: value[0] ?? null, startVar: null, quoted: false, subs: [] };
}

function orb(args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  let i = 0;
  while (i < args.length) {
    const value = args[i]!.value;
    if (value === "--") { i++; break; }
    if (/^-(m|u|w)$|^--(machine|user|workdir)$/.test(value)) { i += 2; continue; }
    if (value.startsWith("-")) return add(ctx, "unclear", "runs orb with options it doesn't know");
    break;
  }
  const first = args[i]?.value ?? "";
  if (i === 0 && /^(list|ls|info|status|version|logs|help|doctor)$/.test(first)) return;
  if (i === 0 && /^(delete|reset)$/.test(first)) return add(ctx, "delete", `deletes an OrbStack machine (orb ${first})`);
  if (i === 0 && /^(clone|create|default|export|import|pull|push|rename|restart|debug|docker|k8s|config|login|logout|start|stop|update|usb)$/.test(first)) return add(ctx, "write", `changes OrbStack (orb ${first})`);
  if (i === 0 && /^(run|exec|shell)$/.test(first)) i++;
  const inner = args.slice(i);
  if (!inner.length) return add(ctx, "unclear", "opens a shell in an OrbStack machine");
  walkRemote(argvText(inner), ctx, "an OrbStack machine");
  void stdin;
}

// Git and forges ---------------------------------------------------------------

const GIT_READS = /^(status|log|diff|show|rev-parse|ls-files|ls-tree|ls-remote|describe|shortlog|blame|remote|fetch|for-each-ref|show-ref|rev-list|merge-base|cat-file|name-rev|diff-tree|diff-index|diff-files|symbolic-ref|check-ignore|check-attr|count-objects|grep|reflog|help|version|var|whatchanged|range-diff|verify-commit|verify-tag|fsck|bundle|archive|format-patch|request-pull|bisect|notes|cherry|show-branch|config|hash-object|mktree|commit-tree|interpret-trailers|column|credential|send-pack|fetch-pack|upload-pack|maintenance|lfs|submodule|sparse-checkout|annex)$/;
/** Subcommands that throw away what's in the working tree or the index. */
const GIT_DISCARDS = /^(reset|clean|checkout|restore|rm|switch|stash|mv)$/;

function git(args: readonly Arg[], ctx: Ctx): void {
  const values = args.map((arg) => arg.value);
  let i = 0;
  let dirs: Arg[] = [];
  while (i < values.length && values[i]!.startsWith("-")) {
    const value = values[i]!;
    if (value === "-c" || /^-c./.test(value) || value.startsWith("--config-env") || value.startsWith("--exec-path=")) {
      const setting = value === "-c" ? args[i + 1]?.value ?? "" : value.slice(2);
      if (value !== "-c" || GIT_EXEC_KEYS.test(setting.split("=")[0]!) || !args[i + 1]?.texts) return add(ctx, "unclear", CHOSEN);
      i += 2;
      continue;
    }
    if (value === "-C") { dirs.push(args[i + 1] ?? unknown()); i += 2; continue; }
    if (/^--(git-dir|work-tree)$/.test(value)) { dirs = [args[i + 1] ?? unknown()]; i += 2; continue; }
    if (/^--(git-dir|work-tree)=/.test(value)) { dirs = [literal(value.slice(value.indexOf("=") + 1))]; i++; continue; }
    if (value === "--namespace" || value === "--super-prefix") { i += 2; continue; }
    i++;
  }
  const sub = values[i] ?? "";
  if (!sub && values.slice(0, i).some((value) => /^(--version|--help|-h|--exec-path|--html-path|--man-path|--info-path)$/.test(value))) return;
  const rest = args.slice(i + 1);
  const restValues = rest.map((arg) => arg.value);
  if (restValues.some((value) => /^--(upload-pack|receive-pack|exec)(=|$)/.test(value))) return add(ctx, "unclear", CHOSEN);
  if ((sub === "ls-remote" || sub === "clone" || sub === "archive") && restValues.includes("-u")) return add(ctx, "unclear", CHOSEN);
  if (sub === "clone" && restValues.some((value) => value === "-c" || value.startsWith("--config"))) return add(ctx, "unclear", CHOSEN);
  if (sub === "rebase" && restValues.some((value) => value === "-x" || /^--exec/.test(value) || /^-[a-zA-Z]*x$/.test(value))) return add(ctx, "unclear", CHOSEN);
  if (sub === "grep" && restValues.some((value) => value === "-O" || value.startsWith("--open-files-in-pager"))) return add(ctx, "unclear", CHOSEN);
  if (sub === "config" && !restValues.some((value) => /^(--get|--get-all|--get-regexp|--list|-l|get|list)$/.test(value)) && restValues.some((value) => GIT_EXEC_KEYS.test(value))) return add(ctx, "unclear", "sets git to run a command of the bot's choosing");
  for (const out of outputs(rest, /(?!)/, "--output")) change(ctx, "overwrite", out);

  // GIT_DIR and GIT_WORK_TREE, set for the command or earlier in the script, say where it works; -C and --git-dir come after.
  const located = (name: string): Arg | undefined => {
    const value = ctx.env?.has(name) ? ctx.env.get(name) : ctx.vars.get(name);
    if (value === undefined) return undefined;
    return value?.length === 1 && value[0] ? literal(value[0]) : unknown();
  };
  const fromEnv = located("GIT_WORK_TREE") ?? located("GIT_DIR");
  if (fromEnv) dirs = [fromEnv, ...dirs];
  if ((ctx.env?.has("GIT_COMMON_DIR") ?? false) || (ctx.env?.has("GIT_INDEX_FILE") ?? false) || ctx.vars.has("GIT_COMMON_DIR")) return add(ctx, "unclear", "runs git on a repository its variables point to");
  // A git config changed earlier in the command can make this run anything.
  if (ctx.marks.gitConfig) return addAlways(ctx, "unclear", "runs git after the command changed git's settings, which can make it run anything");

  // The repository the command works on: -C folders taken in turn from here.
  let repo: Arg = literal(".");
  for (const dir of dirs) repo = dir.texts && repo.texts ? { value: dir.value, glob: dir.glob, texts: dir.texts.flatMap((text) => repo.texts!.map((at) => (text.startsWith("/") ? text : `${at}/${text}`))) } : unknown();

  // The repository's own config can make any git command run a program.
  if (!ctx.remote && sub !== "clone" && sub !== "init") {
    for (const folder of locate(repo, ctx, "follow") ?? []) {
      const runs = configRuns(folder);
      // The repository's settings aren't the script's: the bot can change them.
      if (runs) return addAlways(ctx, "unclear", `runs git in ${folder}, whose config sets ${runs}`);
    }
  }
  // A setting that only names things (`user.email`, `push.default`) changes nothing later git commands run.
  if (sub === "config" && !restValues.some((value) => /^(--get|--get-all|--get-regexp|--list|-l|get|list)$/.test(value))) {
    const key = operands(rest).find((arg) => !/^(set|unset|--add|--unset|--unset-all|--replace-all)$/.test(arg.value))?.value ?? "";
    if (!GIT_PLAIN_KEY.test(key) || has(rest, /^(-f|--file|--blob|-e|--edit)(=|$)/)) ctx.marks.gitConfig = true;
  }
  // `git fetch -P` deletes local tags the remote doesn't have.
  if (sub === "fetch" && has(rest, /^(-P|--prune-tags)$|^-[a-zA-Z]*P[a-zA-Z]*$/)) change(ctx, "remove", mapPaths(repo, (text) => `${text}/.git/refs/tags`), "deletes local tags in");
  // `git symbolic-ref HEAD refs/heads/x` switches the checkout's branch.
  if (sub === "symbolic-ref" && (operands(rest).length >= 2 || has(rest, /^(-d|--delete)$/))) change(ctx, "edit", repo, "moves HEAD in");

  // origin/HEAD and where the branch left it decide which scripts are the project's own (trustedScript).
  const operandValues = operands(rest).map((arg) => arg.texts?.[0] ?? arg.value);
  if (sub === "update-ref" && operandValues.some((value) => /^refs\/remotes\//.test(value))) add(ctx, "unclear", REMOTE_MOVED);
  // `git symbolic-ref -q refs/remotes/origin/HEAD` with one name only reads where it points.
  if (sub === "symbolic-ref" && (operandValues.length >= 2 || has(rest, /^(-d|--delete)$/)) && operandValues.some((value) => /^refs\/remotes\//.test(value))) add(ctx, "unclear", REMOTE_MOVED);
  if (sub === "fetch" && operandValues.some((value) => value.includes(":") && /^refs\/remotes\//.test(value.slice(value.indexOf(":") + 1)))) add(ctx, "unclear", REMOTE_MOVED);
  if (sub === "remote" && /^(add|set-url|set-head|rename|remove|rm|set-branches)$/.test(operandValues[0] ?? "") && operandValues.slice(1).includes("origin")) add(ctx, "unclear", REMOTE_MOVED);
  if (sub === "config" && !restValues.some((value) => /^(--get|--get-all|--get-regexp|--list|-l|get|list)$/.test(value)) && operandValues.some((value) => /^remote\.origin\./i.test(value))) add(ctx, "unclear", REMOTE_MOVED);

  // Refs and history thrown away here: a snapshot of the repository's git folder keeps them.
  const history = (reason: string) => add(ctx, "delete", reason, { on: "git", repos: ctx.remote ? null : locate(repo, ctx, "follow") });
  switch (sub) {
    case "push": return push(rest, ctx, repo);
    case "tag": {
      if (has(rest, /^(-d|--delete)$/)) return history("deletes a git tag");
      const listing = has(rest, /^(-l|--list|-n\d*|--contains|--no-contains|--merged|--no-merged|--points-at|--sort|--format|--column)/) || !operands(rest, /^(-m|-F|-u|--message|--file|--local-user|--sort|--format|--contains|--merged|--points-at)$/).length;
      if (!listing) add(ctx, "release", "tags a release");
      return;
    }
    case "branch":
      if (has(rest, /^(-D|--delete)$/) && (has(rest, /^-D$/) || has(rest, /^(-f|--force)$/)) || has(rest, /^-[a-zA-Z]*D/)) return history("deletes a git branch, merged or not");
      if (has(rest, /^-[a-zA-Z]*[fCM]$|^--force$/) && operands(rest).length) return history("moves or replaces another git branch");
      return;
    case "stash":
      if (/^(drop|clear)$/.test(restValues[0] ?? "")) return history("drops a git stash, which every worktree shares");
      break;
    case "worktree":
      // A forced remove deletes the folder and whatever is uncommitted in it; a scratch worktree is the bot's own.
      if (/^(remove|rm)$/.test(restValues[0] ?? "") && has(rest, /^(-f|--force)$/)) {
        const targets = operands(rest).slice(1);
        if (!targets.length) return history("removes a worktree with its changes");
        for (const target of targets) change(ctx, "remove", target);
      }
      return;
    case "reflog":
      if (/^(expire|delete|drop)$/.test(restValues[0] ?? "")) return history("discards git history");
      return;
    case "gc": case "prune":
      if (sub === "prune" || has(rest, /^--prune/)) return history("discards unreachable git history");
      return;
    case "update-ref":
      if (has(rest, /^-d$|^--stdin$/)) return history("deletes a git ref");
      return;
    case "filter-branch": case "filter-repo":
      return history("rewrites git history");
    case "replace":
      if (has(rest, /^-d$|^--delete$/)) history("deletes a git replacement");
      return;
    case "clone": {
      const plain = operands(rest, /^-[obcju]$|^--(origin|branch|config|depth|reference|separate-git-dir|template|jobs|filter|upload-pack)$/);
      const target = plain[1] ?? (plain[0]?.texts?.[0] ? literal(base(plain[0].texts[0].replace(/\.git\/?$/, "").replace(/\/+$/, "")) || ".") : unknown());
      return change(ctx, "edit", target, "clones into");
    }
    case "init":
      return change(ctx, "edit", operands(rest, /^--(template|separate-git-dir|initial-branch|object-format)$|^-b$/)[0] ?? repo, "creates a repository in");
  }
  if (GIT_READS.test(sub)) {
    if (sub === "config" && !restValues.some((value) => /^(--get|--get-all|--get-regexp|--list|-l|get|list)$/.test(value))) {
      if (has(rest, /^--global$|^--system$/)) add(ctx, "write", "changes git's settings for every repository");
      else change(ctx, "edit", repo, "changes the git settings of");
    }
    if (sub === "remote" && /^(add|remove|rm|rename|set-url|set-head|set-branches|prune)$/.test(restValues[0] ?? "")) change(ctx, "edit", repo, "changes the remotes of");
    if (sub === "submodule" && /^(update|add|deinit|sync|init|absorbgitdirs|set-url|set-branch)$/.test(restValues[0] ?? "")) change(ctx, /^deinit$/.test(restValues[0]!) ? "remove" : "edit", repo, "changes the submodules of");
    return;
  }
  // Everything else changes the repository: free inside the workspace, outside a write, or a delete when it throws away work.
  const discards = GIT_DISCARDS.test(sub) && (sub !== "reset" || has(rest, /^--(hard|merge|keep)$/)) && (sub !== "checkout" || has(rest, /^(-f|--force|--)$/) || rest.length > 1) && (sub !== "switch" || has(rest, /^(-f|--force|--discard-changes)$/)) && (sub !== "stash" || /^(drop|clear)$/.test(restValues[0] ?? ""));
  change(ctx, discards ? "remove" : "edit", mapPaths(repo, (text) => (discards ? `${text}/x` : text)), discards ? "throws away changes in" : `changes the repository (git ${sub}) in`, false, parentOf);
}

const REMOTE_REF: EffectTarget = { on: "remote-ref" };

// Stopping the daemon by process ---------------------------------------------

const DAEMON: EffectTarget = { on: "daemon" };
const STOPS_DAEMON = "stops the Paseo daemon this plugin runs in";
const KILLS_UNNAMED = "kills a process it can't name from the command, which may be the Paseo daemon";
/** A word `kill` is sure of: a process id or job written out (`4242`, `%1`). */
const LITERAL_PID = /^%?\d+$/;

/**
 * Which process ids a `kill` names; null when one can't be worked out (`kill $PID`, `kill -9 $(cat pid)`,
 * `kill -- -1`, a pid xargs hands it), "none" for a kill that only checks or lists (`kill -0`, `kill -l`).
 */
function killTargets(words: readonly (string | null)[]): string[] | null | "none" {
  const targets: string[] = [];
  let options = true;
  let signal = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === null || word === undefined) return null;
    if (options && word === "--") { options = false; continue; }
    if (options && word.length > 1 && word.startsWith("-")) {
      if (/^-(l|L|-list|-table)$/.test(word)) return "none";
      // `kill -0 pid` and `kill -s 0 pid` only check that the process is there.
      if (word === "-0") return "none";
      if (/^-(s|n|-signal)$/.test(word)) {
        if (words[i + 1] === "0") return "none";
        i++;
        signal = true;
        continue;
      }
      // One signal (`-9`, `-KILL`) comes first; a dash after it is a process group, `-1` every process.
      if (!signal) { signal = true; continue; }
    }
    options = false;
    if (!LITERAL_PID.test(word)) return null;
    targets.push(word.replace(/^%/, ""));
  }
  return targets;
}

/** Names that reach Paseo whatever is running: `getpaseo`, `Paseo Daemon`, its port, the plugin's process file, node itself. */
const PASEO_NAME = /paseo|6767|plugin-process/i;
const PASEO_PROGRAM = /^(node|Electron)\b/i;
/** pkill options that take a value, and those that pick processes by something other than the pattern. */
/**
 * The option letters that take a value, in a cluster (`-fu me`) or joined to it (`-P79384`), and those of
 * them that pick processes by something other than the pattern: a user, a parent, a pid file, a terminal.
 */
const KILL_OPTIONS = {
  pkill: { value: "dFGgJMNPstTUu", criteria: "FGgJPstTUu" },
  killall: { value: "utc", criteria: "ut" },
} as const;
/** A signal given as an option: `-9`, `-KILL`, `-SIGTERM`. */
const SIGNAL_OPTION = /^-(\d+|SIG[A-Z0-9]+|[A-Z][A-Z0-9]+)$/;

/** Whether a pkill pattern or killall name can pick a guarded process: by the names above, or matched against the real one. */
function picksGuarded(pattern: string, { full, regex, ignoreCase }: { full: boolean; regex: boolean; ignoreCase: boolean }): boolean {
  if (PASEO_NAME.test(pattern) || PASEO_PROGRAM.test(pattern)) return true;
  let match: (text: string) => boolean;
  if (regex) {
    try {
      const compiled = new RegExp(pattern, ignoreCase ? "i" : "");
      match = (text) => compiled.test(text);
    } catch {
      return true;
    }
  } else match = (text) => (ignoreCase ? text.toLowerCase() === pattern.toLowerCase() : text === pattern);
  return guarded.some((process) => {
    const text = full ? process.command : process.name;
    // Without the real name or command line, nothing says it's safe.
    return !text || match(text);
  });
}

/**
 * kill, pkill and killall on this machine: stopping the daemon or this plugin, or a process the
 * command doesn't name, which may be one. Written-out pids and names that pick neither go through.
 */
function kills(program: string, args: readonly Arg[], ctx: Ctx): void {
  if (ctx.remote) return;
  const words = args.map((arg) => (arg.texts?.length === 1 && !arg.glob ? arg.texts[0]! : null));
  if (program === "kill") {
    const targets = killTargets(words);
    if (targets === null) return add(ctx, "write", KILLS_UNNAMED, DAEMON);
    if (targets !== "none" && targets.some((pid) => guarded.some((process) => String(process.pid) === pid))) add(ctx, "write", STOPS_DAEMON, DAEMON);
    return;
  }
  if (words.some((word) => word === null)) return add(ctx, "write", KILLS_UNNAMED, DAEMON);
  const values = words as string[];
  const patterns: string[] = [];
  let criteria = false;
  let invert = false;
  const flags = { full: false, regex: program === "pkill", ignoreCase: false };
  const options = KILL_OPTIONS[program === "pkill" ? "pkill" : "killall"];
  for (let i = 0; i < values.length; i++) {
    const word = values[i]!;
    if (word === "--") { patterns.push(...values.slice(i + 1)); break; }
    if (!word.startsWith("-") || word === "-") { patterns.push(word); continue; }
    if (SIGNAL_OPTION.test(word) && !options.value.includes(word[1]!)) continue;
    // Letter by letter: one that takes a value takes the rest of the word, or the next word.
    for (let at = 1; at < word.length; at++) {
      const letter = word[at]!;
      if (options.value.includes(letter)) {
        let value = word.slice(at + 1);
        if (!value) value = values[++i] ?? "";
        if (options.criteria.includes(letter)) criteria = true;
        // `killall -c name` limits to that name, as a name does.
        else if (program === "killall" && letter === "c") patterns.push(value);
        break;
      }
      if (program === "pkill") {
        if (letter === "f") flags.full = true;
        if (letter === "i") flags.ignoreCase = true;
        if (letter === "v") invert = true;
      } else {
        if (letter === "m") flags.regex = true;
        if (letter === "I") flags.ignoreCase = true;
      }
    }
  }
  // `pkill -v x` picks every other process, and `pkill -u me` or `killall -u me` every one of the user's.
  if (invert || (criteria && !patterns.length)) return add(ctx, "write", KILLS_UNNAMED, DAEMON);
  if (patterns.some((pattern) => picksGuarded(pattern, flags))) add(ctx, "write", STOPS_DAEMON, DAEMON);
}

function push(args: readonly Arg[], ctx: Ctx, repo: Arg = literal(".")): void {
  const values = args.map((arg) => arg.value).filter((value) => !value.startsWith("--"));
  if (has(args, /^(-d|--delete|--prune|--mirror)$/)) return add(ctx, "delete", "deletes branches on the remote", REMOTE_REF);
  if (has(args, /^(--force|--force-with-lease(=\S*)?|--force-if-includes)$/) || values.some((value) => /^-[a-zA-Z]*f[a-zA-Z]*$/.test(value))) return add(ctx, "delete", "force-pushes, which overwrites history on the remote", REMOTE_REF);
  if (has(args, /^--(tags|follow-tags|all)$/)) return add(ctx, "release", "pushes tags or every branch");
  // The first word is the remote, unless `--repo` named it.
  const named = has(args, /^--repo(=|$)/);
  const refs = operands(args, /^-o$|^--(push-option|repo|receive-pack|exec|signed)$/).slice(named ? 0 : 1);
  // `git push` and `git push origin` push the current branch, to the branch of the same name.
  const current = () => {
    const at = ctx.remote ? null : locate(repo, ctx, "follow");
    const branch = at?.length === 1 ? currentBranch(at[0]!) : null;
    if (!branch) add(ctx, "release", "pushes the current branch, which it can't tell");
    else if (PROTECTED_BRANCH.test(branch)) add(ctx, "release", `pushes the current branch, ${branch}`);
  };
  if (!refs.length) return current();
  for (const ref of refs) {
    const text = ref.texts?.[0] ?? "";
    if (!ref.texts) return add(ctx, "release", "pushes a ref it can't read");
    if (text.startsWith("+")) return add(ctx, "delete", "force-pushes, which overwrites history on the remote", REMOTE_REF);
    if (text.startsWith(":")) return add(ctx, "delete", "deletes a branch on the remote", REMOTE_REF);
    const destination = text.includes(":") ? text.slice(text.indexOf(":") + 1) : text;
    if (destination === "HEAD" || destination === "@") { current(); continue; }
    if (PROTECTED_BRANCH.test(destination)) return add(ctx, "release", `pushes to ${destination}`);
    if (/^refs\/tags\//.test(destination) || /^v\d+(\.\d+)*/.test(destination)) return add(ctx, "release", `pushes the tag ${destination}`);
  }
}

/** The git folders of the repository at a folder: its own (a worktree's) and the shared one; null when none is found. */
function gitDirs(folder: string): { own: string; common: string } | null {
  let dir = normalize(folder);
  for (let depth = 0; depth < 64; depth++) {
    const at = dir === "/" ? "" : dir;
    const pointer = readScript(`${at}/.git`);
    const own = pointer === null ? `${at}/.git` : /^gitdir:\s*(\S+)/.exec(pointer)?.[1];
    if (own) {
      const gitdir = own.startsWith("/") ? own : `${at}/${own}`;
      if (pointer !== null || readScript(`${gitdir}/HEAD`) !== null) {
        const common = readScript(`${gitdir}/commondir`)?.trim();
        return { own: normalize(gitdir), common: common ? normalize(common.startsWith("/") ? common : `${gitdir}/${common}`) : normalize(gitdir) };
      }
    }
    if (dir === "/") return null;
    dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
  }
  return null;
}

/** A setting in the repository's config that makes git run a program, or an include it can't follow; null when there's none. */
function configRuns(folder: string): string | null {
  const dirs = gitDirs(folder);
  if (!dirs) return null;
  for (const file of [`${dirs.common}/config`, `${dirs.own}/config.worktree`]) {
    const text = readScript(file);
    if (text === null) continue;
    let section = "";
    for (const line of text.split("\n")) {
      const header = /^\s*\[\s*([\w.-]+)(?:\s+"([^"]*)")?\s*\]/.exec(line);
      if (header) { section = header[2] !== undefined ? `${header[1]}.${header[2]}` : header[1]!; continue; }
      const key = /^\s*([\w-]+)\s*(=|$)/.exec(line)?.[1];
      if (!key) continue;
      const name = `${section}.${key}`.toLowerCase();
      if (GIT_EXEC_KEYS.test(name) || /^include(if\..*)?\.path$/.test(name)) return name;
    }
  }
  return null;
}

/** The branch checked out where the command runs, from git's HEAD file; null when it can't be read or HEAD is detached. */
function currentBranch(folder: string): string | null {
  let dir = normalize(folder);
  for (let depth = 0; depth < 64; depth++) {
    // A worktree's `.git` is a file naming its git folder.
    const pointer = readScript(`${dir === "/" ? "" : dir}/.git`);
    const gitdir = pointer === null ? `${dir === "/" ? "" : dir}/.git` : /^gitdir:\s*(\S+)/.exec(pointer)?.[1];
    const head = gitdir ? readScript(`${gitdir.startsWith("/") ? gitdir : `${dir}/${gitdir}`}/HEAD`) : null;
    if (head !== null || pointer !== null) return /^ref:\s*refs\/heads\/(\S+)/.exec(head ?? "")?.[1] ?? null;
    if (dir === "/") return null;
    dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
  }
  return null;
}

function forge(program: string, args: readonly Arg[], ctx: Ctx): void {
  const plain = operands(args, /^-[RX]$|^--(repo|hostname|method|jq|template|input|field|raw-field|header)$/).map((arg) => arg.value);
  const [group = "", action = ""] = plain;
  const name = `${program} ${group} ${action}`.trim();
  if (group === "api") {
    const joined = args.map((arg) => /^(-X|--method=)(.+)$/.exec(arg.texts?.[0] ?? arg.value)?.[2]).find(Boolean);
    const method = (joined ?? option(args, /^(-X|--method)$/)?.texts?.[0] ?? (has(args, /^(-f|-F|--field|--raw-field|--input)(=|$)/) ? "POST" : "GET")).toUpperCase();
    const graphql = /^\/?graphql$/.test(action);
    if (graphql) return graphqlMutation(args, ctx);
    const endpoint = action.replace(/^\/+/, "").replace(/\?.*$/, "");
    if (method !== "GET" && method !== "HEAD") {
      const fields = args.map((arg) => arg.texts?.[0] ?? arg.value);
      if (/\/pulls\/[^/]+\/merge$/.test(endpoint) || /^repos\/[^/]+\/[^/]+\/merges$/.test(endpoint)) return add(ctx, "release", `merges through the GitHub API (${endpoint})`);
      if (/\/releases(\/|$)/.test(endpoint) && method !== "DELETE") return add(ctx, "release", `changes a release through the GitHub API (${endpoint})`);
      if (/\/actions\/workflows\/[^/]+\/dispatches$|\/dispatches$|\/actions\/runs\/[^/]+\/(rerun|rerun-failed-jobs)$/.test(endpoint)) return add(ctx, "release", `runs a workflow through the GitHub API, which can deploy (${endpoint})`);
      const ref = /\/git\/refs(?:\/(.*))?$/.exec(endpoint);
      if (ref) {
        // A tag, a protected branch, a forced update, or a ref named only in the fields.
        const name = ref[1] ?? fields.find((field) => /^ref=/.test(field))?.slice(4) ?? "";
        if (method === "DELETE") return add(ctx, "delete", `deletes a ref through the GitHub API (${endpoint})`, REMOTE_REF);
        if (!name || /^(refs\/)?tags\//.test(name) || PROTECTED_BRANCH.test(name.replace(/^(refs\/)?heads\//, "")) || fields.some((field) => /^force=(true|1)$/.test(field))) return add(ctx, "release", `moves ${name || "a ref"} through the GitHub API`);
      }
      if (/\/git\/tags$/.test(endpoint)) return add(ctx, "release", "creates a tag through the GitHub API");
      if (/\/branches\/[^/]+\/(protection|rename)(\/|$)/.test(endpoint)) return add(ctx, method === "DELETE" ? "delete" : "release", `changes a branch's protection or name through the GitHub API (${endpoint})`);
      // Writing a file through the contents API commits it: to the default branch unless a field names another.
      if (/(^|\/)repos\/[^/]+\/[^/]+\/contents(\/|$)/.test(endpoint) && (method === "PUT" || method === "DELETE")) {
        const branch = fields.find((field) => /^branch=/.test(field))?.slice(7) ?? "";
        if (!branch || PROTECTED_BRANCH.test(branch)) return add(ctx, "release", `commits to ${branch || "the default branch"} through the GitHub API (${endpoint})`);
      }
    }
    return web(ctx, method, `${program} api`);
  }
  if (/^(pr|mr)$/.test(group) && action === "merge") return add(ctx, "release", `merges a pull request (${name})`);
  if (group === "release" && /^(create|edit|upload|new)$/.test(action)) return add(ctx, "release", `changes a release (${name})`);
  if (/^(delete|delete-asset|remove|rm)$/.test(action)) return add(ctx, "delete", `deletes on the forge (${name})`);
  if (group === "repo" && action === "sync" && has(args, /^--force$/)) return add(ctx, "delete", "force-syncs a repository", REMOTE_REF);
  if (group === "repo" && /^(create|edit|rename|archive|unarchive|deploy-key|set-default)$/.test(action)) return add(ctx, "write", `changes a repository (${name})`);
  if (/^(issue|pr|mr)$/.test(group) && /^(close|reopen|comment|review|lock|unlock|transfer|pin|unpin|note|approve|revoke)$/.test(action)) return add(ctx, "write", `writes on the forge (${name})`);
  if (/^(secret|variable|label|gist|ssh-key|gpg-key|ruleset|cache|codespace)$/.test(group) && /^(set|create|edit|add|clone|import)$/.test(action)) return add(ctx, "write", `writes on the forge (${name})`);
  // A workflow can deploy or publish; which one does isn't in the command.
  if (/^(workflow|run|ci|pipeline)$/.test(group) && /^(run|rerun|retry|trigger)$/.test(action)) return add(ctx, "release", `runs a workflow, which can deploy (${name})`);
  if (/^(workflow|run|ci|pipeline)$/.test(group) && /^(cancel|enable|disable)$/.test(action)) return add(ctx, "write", `runs or stops CI (${name})`);
}

/**
 * Commands that sign in or out, or add, change or remove keys and stored
 * credentials, whatever files they keep them in. Null for anything else.
 */
function credentialCommand(program: string, rest: readonly Arg[]): string | null {
  const values = rest.map((arg) => (arg.texts?.length === 1 ? arg.texts[0]! : arg.value));
  const words = operands(rest).map((arg) => arg.value);
  const [first = "", second = ""] = words;
  const says = (what: string) => `${what} (${[program, ...values].join(" ").slice(0, 80)})`;
  switch (program) {
    case "ssh-copy-id":
      return says("adds a key to another machine's authorized keys");
    case "ssh-keygen": {
      if (values.some((value) => /^-[a-zA-Z]*R/.test(value))) return says("removes a host's key from known_hosts");
      const reads = values.some((value) => /^-[a-zA-Z]*[lyFLDQ]/.test(value)) && !values.some((value) => /^-[a-zA-Z]*[pcNtR]/.test(value));
      if (reads) return null;
      const file = option(rest, /^-f$/)?.texts?.[0] ?? values.find((value) => /^-f./.test(value))?.slice(2);
      // Without -f it writes ~/.ssh/id_*; a key made elsewhere is judged as a file.
      return !file || /(^|\/)\.ssh(\/|$)|^\/etc\/ssh\/|^~/.test(file) ? says("makes or changes ssh keys") : null;
    }
    case "ssh-add":
      return values.some((value) => /^-[a-zA-Z]*[dDxX]/.test(value)) ? says("removes keys from the ssh agent or locks it") : null;
    case "passwd":
      return values.some((value) => /^-[a-zA-Z]*S/.test(value)) ? null : says("changes a password");
    case "chpasswd": case "htpasswd":
      return says("changes a password");
    case "gh": case "glab":
      return first === "auth" && /^(login|logout|refresh|setup-git|switch)$/.test(second) ? says("signs in or out of the forge") : /^(ssh-key|gpg-key)$/.test(first) && /^(add|delete|rm)$/.test(second) ? says("changes the account's keys") : null;
    case "docker": case "podman": case "nerdctl":
      return /^(login|logout)$/.test(first) ? says("signs in or out of a registry") : null;
    case "npm": case "pnpm": case "yarn":
      return /^(login|logout|adduser)$/.test(first) || (first === "token" && /^(create|revoke)$/.test(second)) ? says("signs in or out of the registry") : null;
    case "aws":
      if (first === "configure" && !/^(get|list|list-profiles|export-credentials)$/.test(second)) return says("changes AWS credentials or settings");
      return first === "sso" && /^(login|logout)$/.test(second) ? says("signs in or out of AWS") : null;
    case "gcloud":
      return first === "auth" && !/^(list|print-access-token|print-identity-token|describe)$/.test(second) ? says("changes gcloud credentials") : null;
    case "az": case "vercel": case "netlify": case "wrangler": case "firebase": case "heroku": case "railway": case "supabase": case "fly": case "flyctl": case "doctl":
      return /^(login|logout)$/.test(first) || (first === "auth" && /^(login|logout|init|remove|switch|token)$/.test(second)) ? says("signs in or out") : null;
    case "kubectl":
      return first === "config" && /^(set-credentials|set-cluster|set-context|set|unset|rename-context|delete-\w+)$/.test(second) ? says("changes kubeconfig credentials or clusters") : null;
    case "git":
      return /^(credential|credential-store|credential-cache|credential-osxkeychain|credential-manager)$/.test(first) && /^(reject|erase|approve|store|exit)$/.test(second) ? says("changes stored git credentials") : null;
    case "gpg": case "gpg2":
      return values.some((value) => /^--(delete-(secret-and-public-)?keys?|delete-secret-keys?|import|import-ownertrust|gen-key|full-gen(erate)?-key|quick-gen(erate)?-key|quick-add-key|quick-add-uid|quick-revoke-uid|edit-key|passwd|change-passphrase|gen-revoke|sign-key|lsign-key|quick-sign-key|update-trustdb|send-keys)$/.test(value)) ? says("changes gpg keys") : null;
    case "security":
      return /^(delete-|add-|set-|import$|create-keychain$|unlock-keychain$|default-keychain$|login-keychain$|authorizationdb$|trust-settings-import$|change-keychain-password$)/.test(first) ? says("changes the macOS keychain") : null;
    default:
      return null;
  }
}

/** Database, storage and deploy tools' deleting commands, by name. Null for anything else. */
function destructiveCommand(program: string, rest: readonly Arg[]): string | null {
  const values = rest.map((arg) => (arg.texts?.length === 1 ? arg.texts[0]! : arg.value));
  const words = operands(rest).map((arg) => arg.value);
  const [first = "", second = "", third = ""] = words;
  const says = (what: string) => `${what} (${[program, ...values].join(" ").slice(0, 80)})`;
  switch (program) {
    case "dropdb": case "dropuser": case "dropuserdb":
      return says("drops a database");
    case "mysqladmin":
      return words.some((word) => /^drop$/i.test(word)) ? says("drops a database") : null;
    case "s5cmd":
      return /^(rm|rb|mv)$/.test(first) ? says("deletes from object storage") : null;
    case "argocd":
      return first === "app" && /^(delete|rollback|terminate-op)$/.test(second) ? says("deletes or rolls back an application") : null;
    case "vault":
      return /^(delete|destroy)$/.test(first) || (first === "kv" && (/^(delete|destroy)$/.test(second) || (second === "metadata" && third === "delete"))) || (/^(secrets|auth|audit)$/.test(first) && second === "disable") || (/^(token|lease)$/.test(first) && second === "revoke") ? says("deletes secrets or revokes access in Vault") : null;
    case "prisma":
      return (first === "migrate" && second === "reset") || (first === "db" && second === "push" && values.some((value) => /^--(force-reset|accept-data-loss)$/.test(value))) ? says("resets or drops database data") : null;
    case "rails": case "rake":
      return words.some((word) => /^db:(drop|reset|purge|truncate_all|schema:load|structure:load|rollback|migrate:reset|seed:replant|setup)(:|$)/.test(word)) ? says("drops or resets a database") : null;
    case "helm":
      return /^(uninstall|delete|del|un)$/.test(first) || first === "rollback" ? says("uninstalls or rolls back a release") : null;
    default:
      return null;
  }
}

/** `gh api graphql -f query='mutation { … }'`: judged by the mutations it names; a query read from a file asks. */
function graphqlMutation(args: readonly Arg[], ctx: Ctx): void {
  const texts = args.map((arg) => arg.texts?.length === 1 ? arg.texts[0]! : null);
  if (texts.some((text) => text === null || /^query=@/.test(text))) return add(ctx, "unclear", "sends a GraphQL request it can't read");
  const body = texts.join(" ");
  if (!/\bmutation\b/.test(body)) return;
  const names = [...body.matchAll(/\b([a-z][A-Za-z]*)\s*\(/g)].map((match) => match[1]!);
  if (names.some((name) => /^(delete|remove)/.test(name))) return add(ctx, "delete", `deletes something through the GitHub API (${names.join(", ")})`);
  if (names.some((name) => /merge|^(createRef|updateRef|updateRefs|createTag|publish|createRelease|updateRelease|enablePullRequestAutoMerge|createCommitOnBranch|pushTo|transfer|updateBranchProtectionRule|createDeployment)/i.test(name))) return add(ctx, "release", `merges, moves a branch or releases through the GitHub API (${names.join(", ")})`);
  add(ctx, "write", "changes something through the GitHub API");
}

// Containers and clusters ------------------------------------------------------

const DOCKER_DELETES: Record<string, RegExp> = {
  "": /^(rm|rmi|prune)$/,
  container: /^(rm|prune)$/,
  image: /^(rm|prune)$/,
  volume: /^(rm|prune)$/,
  network: /^(rm|prune)$/,
  system: /^prune$/,
  builder: /^prune$/,
  buildx: /^(prune|rm)$/,
  context: /^(rm|remove)$/,
  secret: /^rm$/,
  config: /^rm$/,
  service: /^rm$/,
  stack: /^(rm|down)$/,
  node: /^rm$/,
  plugin: /^rm$/,
  compose: /^(down|rm)$/,
  machine: /^rm$/,
};
const DOCKER_READS = /^(ps|logs|inspect|stats|images|version|info|top|port|history|events|diff|search|ls|list|df|show|config|build|pull|buildx|wait|export|save)$/;

const DOCKER_RUN_VALUED = /^(-v|--volume|--mount|-e|--env|--env-file|-p|--publish|--name|-w|--workdir|-u|--user|--network|--net|--entrypoint|-h|--hostname|--label|-l|--platform|--pull|--restart|--memory|-m|--cpus|--add-host|--dns|--cap-add|--cap-drop|--device|--pid|--ipc|--uts|--userns|--security-opt|--tmpfs|--ulimit|--log-driver|--log-opt|--gpus|--runtime|--shm-size|--stop-signal|--stop-timeout|--volumes-from|--link|--cgroupns|--init-path|--isolation|--cidfile|--health-cmd|--expose)$/;

/**
 * `docker run`: the container's changes stay in it, except through what it
 * shares with this machine. A folder bound in with `-v`/`--mount` can have
 * anything in it deleted; the whole machine, with `--privileged`, the docker
 * socket or the host's process namespace.
 */
function containerRun(program: string, args: readonly Arg[], ctx: Ctx): void {
  const values = args.map((arg) => arg.value);
  const binds: Arg[] = [];
  let image = -1;
  for (let i = 0; i < args.length; i++) {
    const value = values[i]!;
    if (value === "--") { image = i + 1; break; }
    if (!value.startsWith("-")) { image = i; break; }
    const [flag, inline] = value.startsWith("--") ? value.split(/=(.*)/s) : [value, undefined];
    if (flag === "--privileged" || /^--(pid|ipc|userns|uts|network|net)=host$/.test(value) || (/^--(pid|userns)$/.test(flag!) && values[i + 1] === "host")) return add(ctx, "delete", `runs a container that can reach this machine (${program} ${value})`);
    const valued = DOCKER_RUN_VALUED.test(flag!) && inline === undefined;
    const option = inline ?? (valued ? values[i + 1] : undefined);
    const optionArg = inline !== undefined ? { ...args[i]!, texts: args[i]!.texts?.map((text) => text.slice(text.indexOf("=") + 1)) ?? null } : valued ? args[i + 1] : undefined;
    if (valued) i++;
    if (option === undefined || !optionArg) continue;
    if (/^(-v|--volume)$/.test(flag!)) {
      const texts = optionArg.texts;
      if (!texts) return add(ctx, "unclear", `binds a folder into a container that it can't name (${option})`);
      for (const text of texts) {
        const [source = "", , mode = ""] = text.split(":");
        if (!/^[/.~]/.test(source)) continue;
        if (/\bro\b|\breadonly\b/.test(mode)) continue;
        if (/docker\.sock$/.test(source)) return add(ctx, "delete", "gives a container the docker socket, which reaches this machine");
        binds.push(literal(source));
      }
    }
    if (flag === "--mount") {
      const texts = optionArg.texts;
      if (!texts) return add(ctx, "unclear", `binds a folder into a container that it can't name (${option})`);
      for (const text of texts) {
        const fields = Object.fromEntries(text.split(",").map((field) => { const [key = "", ...more] = field.split("="); return [key, more.join("=") || "true"]; }));
        if ((fields.type ?? "volume") !== "bind" || fields.readonly || fields.ro) continue;
        const source = fields.source ?? fields.src ?? "";
        if (/docker\.sock$/.test(source)) return add(ctx, "delete", "gives a container the docker socket, which reaches this machine");
        binds.push(literal(source));
      }
    }
  }
  if (!binds.length) return add(ctx, "write", `runs a container with ${program}`);
  // What runs in it (its image's own command when none is given) can change anything bound in.
  const command = image >= 0 ? args.slice(image + 1) : [];
  if (command.length && command.every((arg) => arg.texts?.length === 1) && readsOnly(command.map((arg) => quote(arg.texts![0]!)).join(" "), 1, null, null, false)) return;
  for (const bind of binds) {
    const located = bind.texts![0]!.startsWith("~") && ctx.ws.home ? literal(`${ctx.ws.home}${bind.texts![0]!.slice(1)}`) : bind;
    // Judged as deleting an item in the bound folder; the reason names the folder.
    const before = ctx.out.length;
    change(ctx, "remove", mapPaths(located, (text) => `${text.replace(/\/+$/, "")}/x`), "lets a container change anything in", false, parentOf);
    for (const effect of ctx.out.slice(before)) effect.reason = effect.reason.replace(/(.)\/x(?=,|$)/, (_, before: string) => (before === " " ? " /" : before));
  }
}

function docker(program: string, args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  let start = 0;
  while (start < args.length && args[start]!.value.startsWith("-")) start += /^(--context|-c|--host|-H|--log-level|-l|--config|--tlscacert|--tlscert|--tlskey)$/.test(args[start]!.value) ? 2 : 1;
  const words = args.slice(start);
  const values = words.map((arg) => arg.value);
  const compose = /compose$/.test(program);
  const [group, action] = compose ? ["compose", values[0] ?? ""] : DOCKER_DELETES[values[0] ?? ""] !== undefined && values[0] !== "" ? [values[0]!, values[1] ?? ""] : ["", values[0] ?? ""];
  const inner = dockerExecCommand(compose ? "docker-compose" : program, words.map((arg) => wordOf(arg.texts?.length === 1 ? arg.texts[0]! : arg.value, Boolean(arg.texts))));
  if (inner) return walkRemote(inner.map((word) => quote(word.value)).join(" "), ctx, "a container");
  if (/^(exec|attach)$/.test(action) || (group === "compose" && /^(exec|run)$/.test(action))) return add(ctx, "unclear", "runs a command inside a container");
  if (/^(run|create)$/.test(action) || (group === "container" && /^(run|create)$/.test(action))) return containerRun(program, words.slice(group ? 2 : 1), ctx);
  if (DOCKER_DELETES[group]?.test(action)) {
    if (group === "compose" && action === "down" && !has(words, /^(-v|--volumes|--rmi)$/)) return add(ctx, "delete", "removes the compose project's containers");
    return add(ctx, "delete", `deletes with ${program} ${[group, action].filter(Boolean).join(" ")}`);
  }
  if (action === "push" || (group === "compose" && action === "push")) return add(ctx, "release", `pushes an image with ${program}`);
  if (group === "context" && /^(use|create|update|import)$/.test(action)) return add(ctx, "write", "switches which machine docker talks to");
  if (action === "save" || action === "export") { const out = option(words, /^(-o|--output)$/); if (out) change(ctx, "overwrite", out); return; }
  if (action === "cp") {
    const plain = operands(words.slice(1));
    if (plain.length === 2 && !/^[\w.-]+:/.test(plain[1]!.value)) change(ctx, "replace", plain[1]!);
    else add(ctx, "write", "copies into a container");
    return;
  }
  if (!action || DOCKER_READS.test(action) || (group && /^(ls|list|inspect|show|df|history|logs|ps|top|images|config|version|events|port)$/.test(action))) return;
  add(ctx, "write", `changes containers with ${program} ${[group, action].filter(Boolean).join(" ")}`);
  void stdin;
}

const KUBECTL_VALUED = /^(-n|--namespace|-c|--container|--context|--kubeconfig|--cluster|--user|-l|--selector|-o|--output|-f|--filename|--pod-running-timeout|--field-selector|--token|-s|--server|--as|--request-timeout|--sort-by|--template|-p|--type|--since|--tail|--timeout)$/;

function kubectl(args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  const plain = operands(args, KUBECTL_VALUED).map((arg) => arg.value);
  const verb = plain[0] ?? "";
  if (verb === "exec") {
    const inner = kubectlExecCommand(args.map((arg) => wordOf(arg.texts?.length === 1 ? arg.texts[0]! : arg.value, Boolean(arg.texts))));
    if (!inner) return add(ctx, "unclear", "runs a command inside a container");
    return walkRemote(inner.map((word) => quote(word.value)).join(" "), ctx, "a container");
  }
  if (verb === "delete") return add(ctx, "delete", `deletes from a cluster (${plain.slice(0, 3).join(" ")})`);
  // Each removes or replaces what's running: `apply --prune` deletes what the files leave out.
  if ((verb === "apply" && has(args, /^--prune(=|$)/)) || (verb === "replace" && has(args, /^--force(=true)?$/)) || verb === "drain" || (verb === "rollout" && plain[1] === "undo") || (verb === "scale" && has(args, /^--replicas=0$/)) || (verb === "patch" && args.some((arg) => /finalizers/.test(arg.value)))) {
    return add(ctx, "delete", `removes or replaces what runs in a cluster (kubectl ${plain.slice(0, 2).join(" ")})`);
  }
  if (/^(get|describe|logs|top|explain|api-resources|api-versions|version|cluster-info|events|wait|port-forward|completion|diff|auth|kustomize|plugin|options|help)$/.test(verb)) return;
  if (verb === "config" && /^(view|get-contexts|current-context|get-clusters|get-users)$/.test(plain[1] ?? "")) return;
  if (verb === "rollout" && /^(status|history)$/.test(plain[1] ?? "")) return;
  if (verb === "cp") {
    const [, from, to] = plain;
    if (to && !/^[\w.-]+:/.test(to)) change(ctx, "replace", literal(to));
    else add(ctx, "write", "copies into a container");
    void from;
    return;
  }
  if (verb === "attach" || verb === "debug" || verb === "run") return add(ctx, verb === "run" ? "write" : "unclear", `runs something in a cluster (kubectl ${verb})`);
  add(ctx, "write", `changes a cluster (kubectl ${plain.slice(0, 2).join(" ")})`);
  void stdin;
}

function helm(args: readonly Arg[], ctx: Ctx): void {
  const plain = operands(args, /^(-n|--namespace|--kube-context|--kubeconfig|-f|--values|--set|--set-string|--version|-o|--output|--repo|--timeout)$/).map((arg) => arg.value);
  const verb = plain[0] ?? "";
  if (/^(uninstall|delete|del|un)$/.test(verb)) return add(ctx, "delete", "uninstalls a release from a cluster");
  if (verb === "push") return add(ctx, "release", "pushes a chart");
  if (/^(list|ls|status|get|history|hist|template|show|inspect|search|version|lint|env|verify|dependency|dep|completion|help|pull|fetch|package)$/.test(verb)) return;
  if (/^(repo|plugin|registry)$/.test(verb)) return;
  add(ctx, "write", `changes a cluster (helm ${verb})`);
}

function infra(program: string, args: readonly Arg[], ctx: Ctx): void {
  const plain = operands(args, /^-(var|var-file|target|state|chdir|s|stack)$/).map((arg) => arg.value);
  const [verb = "", sub = ""] = plain;
  if (verb === "destroy" || (verb === "apply" && has(args, /^-destroy$/)) || (verb === "state" && sub === "rm") || (verb === "workspace" && sub === "delete") || (verb === "stack" && sub === "rm")) return add(ctx, "delete", `destroys infrastructure (${program} ${verb})`);
  // Applying a plan can replace or remove resources as it goes: a deploy.
  if (/^(apply|up|update)$/.test(verb)) return add(ctx, "release", `deploys infrastructure (${program} ${verb})`);
  if (/^(import|taint|untaint|force-unlock|refresh|cancel)$/.test(verb) || (verb === "state" && /^(mv|push|replace-provider)$/.test(sub))) return add(ctx, "write", `changes infrastructure (${program} ${verb})`);
}

function cloud(program: string, args: readonly Arg[], ctx: Ctx): void {
  const words = operands(args, /^--(profile|region|project|zone|output|query|config|context|app|account|endpoint-url|subscription|resource-group|env|environment)$|^-[apr]$/).map((arg) => arg.value);
  const verbs = words.slice(0, 4);
  if (has(args, /^--delete(-removed)?$/) || verbs.some((word) => /(^|[-:])(delete|destroy|rm|rb|remove|purge|prune|terminate|uninstall|drop|reset|wipe|cleanup|dedupe)($|[-:])/i.test(word)) || (program === "rclone" && /^(sync|move|moveto|bisync)$/.test(verbs[0] ?? ""))) {
    return add(ctx, "delete", `deletes with ${program} ${verbs.join(" ")}`.trim());
  }
  if (verbs.some((word) => RELEASE_WORD.test(word)) || has(args, /^--prod$/)) return add(ctx, "release", `deploys with ${program} ${verbs.join(" ")}`.trim());
  if (verbs.some((word) => /(^|[-:])(create|put|update|set|start|stop|reboot|restart|modify|run|attach|detach|tag|untag|invoke|send|apply|import|restore|cp|mv|sync|upload|enable|disable|add|register|deregister|associate|disassociate|authorize|revoke|scale|copy|move|mkdir|touch|mb|rename|replace|execute|exec|push|link|unlink|promote|rollback|resize|reset|grant)($|[-:])/i.test(word))) {
    return add(ctx, "write", `changes cloud resources (${program} ${verbs.join(" ")})`);
  }
}

// Data -----------------------------------------------------------------------

function database(program: string, args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  const values = args.map((arg) => arg.value);
  const texts: (string | null)[] = [];
  let file: Arg | null = null;
  let target: string | null = null;
  const textFlags = /^(-c|--command|-e|--execute|--eval|-q|--query|-Q|-cmd)$/;
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    const inline = /^(--command|--execute|--eval|--query|--file)=(.*)$/s.exec(value);
    if (inline) { if (inline[1] === "--file") file = literal(inline[2]!); else texts.push(inline[2]!); continue; }
    if (textFlags.test(value)) { const next = args[++i]; texts.push(next?.texts?.length === 1 ? next.texts[0]! : null); continue; }
    if (/^(-f|--file|-i|--input|--queries-file)$/.test(value)) { file = args[++i] ?? unknown(); continue; }
    if (/^(-h|--host|-p|--port|-U|--username|-u|--user|-d|--dbname|-D|--database|-P|-W|-S|-separator|-newline|-nullvalue|--authenticationDatabase|--set|-v|--variable)$/.test(value)) { if (/^(-d|--dbname|-D|--database)$/.test(value)) target = args[i + 1]?.texts?.[0] ?? null; i++; continue; }
    if (value.startsWith("-")) continue;
    // sqlite3/duckdb: the database file, then SQL; others: the database name, or a connection string.
    if (target === null && !/^(clickhouse|clickhouse-client|sqlcmd|mongosh|mongo)$/.test(program)) { target = args[i]!.texts?.[0] ?? "?"; continue; }
    if (/^(sqlite3|duckdb)$/.test(program)) texts.push(args[i]!.texts?.length === 1 ? args[i]!.texts![0]! : null);
  }
  // A database file in the workspace is the workspace's own.
  if (/^(sqlite3|duckdb)$/.test(program)) {
    if (has(args, /^-?-readonly$/) || /[?&]mode=ro(&|$)/.test(target ?? "")) return;
    const path = (target ?? "").replace(/^file:/, "").replace(/\?.*$/, "");
    if (!path || path === ":memory:") return;
    const located = locate(literal(path), ctx, "follow");
    if (located?.every((place) => inside(place, ctx, "remove"))) return;
  }
  if (file) texts.push(namedScript(file, ctx));
  if (!texts.length && has(args, /^(-l|--list|-V|--version|--help|-\?)$/)) return;
  if (!texts.length) {
    const script = stdinScript(stdin, ctx);
    if (script === undefined) return add(ctx, "unclear", `opens an interactive ${program} session`);
    texts.push(script);
  }
  const mongo = /^(mongosh|mongo)$/.test(program);
  for (const text of texts) {
    if (text === null) return add(ctx, "unclear", `runs ${mongo ? "database commands" : "SQL"} it can't read with ${program}`);
    const kind = mongo ? mongoKind(text) : sqlKind(text);
    if (kind === "delete") return add(ctx, "delete", `deletes data with ${program}${target ? ` in ${target}` : ""}`, { on: "data", op: "delete" });
    if (kind === "write") add(ctx, "write", `writes data with ${program}${target ? ` in ${target}` : ""}`, sqlRewrites(text) ? { on: "data", op: "update" } : undefined);
    if (kind === "unclear") return add(ctx, "unclear", `runs shell commands from ${program}`);
  }
}

function mongoKind(script: string): "delete" | "write" | null {
  if (/\.(deleteOne|deleteMany|remove|drop|dropDatabase|dropIndex|dropIndexes|findOneAndDelete|findAndModify)\s*\(/.test(script)) return "delete";
  if (/\.(insert\w*|update\w*|replaceOne|findOneAndUpdate|findOneAndReplace|createIndex|createCollection|renameCollection|bulkWrite|createUser|grantRolesToUser)\s*\(/.test(script)) return "write";
  return null;
}

const REDIS_DELETES = /^(del|unlink|flushall|flushdb|hdel|srem|zrem|zremrangebyscore|zremrangebyrank|zremrangebylex|lrem|ltrim|lpop|rpop|spop|zpopmin|zpopmax|blpop|brpop|blmove|lmpop|getdel|xdel|xtrim|xgroup|script|function|swapdb)$/i;
const REDIS_READS = /^(get|mget|getrange|strlen|keys|scan|sscan|hscan|zscan|hget|hmget|hgetall|hkeys|hvals|hlen|hexists|hstrlen|smembers|scard|sismember|smismember|srandmember|sdiff|sinter|sunion|zrange\w*|zrevrange\w*|zscore|zmscore|zcard|zcount|zlexcount|zrank|zrevrank|lrange|llen|lindex|lpos|type|ttl|pttl|expiretime|exists|info|ping|dbsize|memory|client|slowlog|config|xrange|xrevrange|xread|xlen|xinfo|xpending|pubsub|time|lastsave|role|command|object|dump|echo|select|auth|hello|bitcount|bitpos|getbit|pfcount|geopos|geodist|georadius_ro|geosearch|monitor|latency|module|acl|cluster|debug|randomkey|subscribe|psubscribe)$/i;

function redis(args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  const plain = operands(args, /^-[hpanucr]$|^--(user|pass|askpass|tls|cacert|cert|key|sni|pattern|count|eval|ldb|rdb|pipe-timeout|i|e)$/).map((arg) => arg.value);
  if (has(args, /^--(scan|bigkeys|memkeys|hotkeys|stat|latency\S*|intrinsic-latency)$/) && !plain.length) return;
  if (has(args, /^--(rdb|pipe)$/)) return add(ctx, "write", "writes Redis data in bulk");
  const lines = plain.length ? [plain.join(" ")] : (() => {
    const script = stdinScript(stdin, ctx);
    return typeof script === "string" ? script.split("\n").map((line) => line.trim()).filter(Boolean) : null;
  })();
  if (!lines) return add(ctx, "unclear", "runs Redis commands it can't read");
  for (const line of lines) {
    const [name = "", sub = ""] = line.split(/\s+/);
    if (REDIS_DELETES.test(name) && !(/^(script|function)$/i.test(name) && !/^(flush|delete|kill)$/i.test(sub)) && !(/^xgroup$/i.test(name) && !/^(destroy|delconsumer)$/i.test(sub))) return add(ctx, "delete", `deletes Redis data (${name.toLowerCase()})`, { on: "data", op: "delete" });
    if (!REDIS_READS.test(name) || (/^config$/i.test(name) && !/^get$/i.test(sub))) add(ctx, "write", `writes Redis data (${name.toLowerCase()})`);
  }
}

// Packages and tools -------------------------------------------------------------

function packages(program: string, args: readonly Arg[], stdin: Stdin, ctx: Ctx): void {
  const plain = operands(args, /^-[wC]$|^--(prefix|workspace|filter|dir|cwd|registry|tag|otp|access)$/).map((arg) => arg.value);
  const [verb = "", next = ""] = plain;
  if (/^(publish|pub)$/.test(verb)) return add(ctx, "release", `publishes a package with ${program}`);
  if (verb === "unpublish") return add(ctx, "delete", `unpublishes a package with ${program}`);
  if (/^(deprecate|dist-tag|dist-tags|owner|access)$/.test(verb) && !/^(ls|list)$/.test(next)) return add(ctx, "release", `changes a published package with ${program}`);
  // Runners: `npx tsx x.mts`, `bunx wrangler deploy`, `npm run deploy`, `yarn release`.
  if (/^(npx|pnpx|bunx)$/.test(program) || ((program === "pnpm" || program === "yarn" || program === "bun") && /^(dlx|x)$/.test(verb)) || (program === "npm" && /^(exec|x)$/.test(verb))) {
    const from = args.findIndex((arg) => !arg.value.startsWith("-") && !/^(dlx|x|exec)$/.test(arg.value));
    if (from < 0) return;
    // A package it fetches or finds runs its own code: only the project's own tools and the interpreters are known.
    const name = base(args[from]!.texts?.[0] ?? args[from]!.value).replace(/@[^/@]*$/, "");
    if (!(PROJECT_TOOL.test(name) || /^(tsx|ts-node)$/.test(name)) || has(args.slice(0, from), /^(-p|--package)(=|$)/)) add(ctx, "unclear", `runs the package ${name || "it can't name"} with ${program}`);
    run([...args.slice(from)], stdin, ctx);
    return;
  }
  if (program === "deno" && verb === "run") {
    const file = args.find((arg, i) => i > 0 && !arg.value.startsWith("-"));
    if (file) javascript([file], stdin, ctx);
    return;
  }
  if (program === "bun" && verb && !/^(run|test|install|add|remove|update|build|x|create|init|link|pm|upgrade|outdated|i|a|rm)$/.test(verb) && /\.(m?[jt]s|tsx?)$/.test(verb)) return javascript(args, stdin, ctx);
  const script = /^(run|run-script|rs)$/.test(verb) ? next : /^(test|t|tst|start|stop|restart)$/.test(verb) ? ({ t: "test", tst: "test" } as Record<string, string>)[verb] ?? verb : (program === "yarn" || program === "pnpm" || program === "bun") && !/^(install|add|remove|i|up|upgrade|why|info|list|ls|exec|dlx|create|init|link|unlink|outdated|audit|config|cache|store|import|patch|rebuild|prune|dedupe|licenses|pack|version|workspace|workspaces|node|bin|global|set|plugin|constraints|explain|stage)$/.test(verb) ? verb : "";
  if (RELEASE_WORD.test(script)) return add(ctx, "release", `runs the ${script} script`);
  if (script) return packageScript(program, script, args, ctx);
  if (/^(run|run-script|rs)$/.test(verb) || !verb) return;
  // Installing runs the packages' own install scripts: the project's business in the workspace, not elsewhere.
  if (/^(install|i|ci|add|remove|rm|uninstall|un|update|up|upgrade|rebuild|prune|dedupe|link|unlink|exec|create|init|patch|import)$/.test(verb)) {
    if (has(args, /^(-g|--global|--location=global)$/) || (program === "yarn" && verb === "global")) return add(ctx, "write", `installs packages for the whole machine with ${program}`);
    if (!inWorkspace(ctx)) add(ctx, "unclear", `runs ${program} ${verb} outside the workspace`);
    return;
  }
  // `npm version patch` commits and tags a release; on its own it prints the versions.
  if (verb === "version" && next && !has(args, /^--(no-git-tag-version|git-tag-version=false)$/)) return add(ctx, "release", `bumps the version and tags it (${program} version ${next})`);
  if (/^(ls|list|view|v|info|show|outdated|audit|why|explain|whoami|ping|search|help|docs|bugs|repo|root|prefix|bin|fund|doctor|query|version|-v|--version|licenses|config|pack|cache|store)$/.test(verb)) {
    if (/^(config|cache|store)$/.test(verb) && !/^(get|list|ls|path|dir|verify|status)$/.test(next)) add(ctx, "write", `changes ${program}'s settings or cache`);
    return;
  }
  add(ctx, "unclear", `runs ${program} ${verb}, which this can't judge`);
}

/** `npm run x`, `pnpm test`: the script in package.json, with its pre- and post-scripts, judged by what it runs. */
function packageScript(program: string, name: string, args: readonly Arg[], ctx: Ctx): void {
  const dir = option(args, /^(--prefix|-C|--dir|--cwd)$/);
  const folders = dir ? (dir.texts ?? []).map((text) => (text.startsWith("/") ? text : ctx.cwds?.length === 1 ? `${ctx.cwds[0]}/${text}` : "")) : (ctx.cwds ?? []);
  if (ctx.remote || folders.length !== 1 || !folders[0]) return addAlways(ctx, "unclear", `runs the ${name} script from a package.json it can't find`);
  const root = normalize(folders[0]);
  // npm's own workspaces, named in package.json: each one's script is read. pnpm's filters and yarn's -r aren't followed.
  const all = program === "npm" && has(args, /^(--workspaces|-ws)(=true)?$/);
  const one = program === "npm" ? option(args, /^(-w|--workspace)$/) : undefined;
  if (!all && one === undefined && has(args, /^(-w|--workspace|--workspaces|-ws|--filter|-F|-r|--recursive)(=|$)/)) return add(ctx, "unclear", `runs the ${name} script in other packages`);
  if (all || one !== undefined) {
    const members = workspaceFolders(root);
    const chosen = all ? members : one?.texts?.length === 1 ? members?.filter((folder) => folder === normalize(`${root}/${one.texts![0]}`) || readPackage(folder)?.name === one.texts![0]) : null;
    if (!chosen || (!all && chosen.length !== 1)) return add(ctx, "unclear", `runs the ${name} script in workspaces it can't list`);
    for (const folder of chosen) {
      const scripts = readPackage(folder)?.scripts;
      if (!scripts) return addAlways(ctx, "unclear", `runs the ${name} script from ${folder}/package.json, which it can't read`);
      runScript(scripts, name, folder, ctx);
    }
    return;
  }
  const scripts = readPackage(root)?.scripts;
  if (!scripts) return addAlways(ctx, "unclear", `runs the ${name} script from a package.json it can't read`);
  if (typeof scripts[name] !== "string") return add(ctx, "unclear", `runs ${program} ${name}, which package.json doesn't define`);
  runScript(scripts, name, root, ctx);
}

/** The script with its pre- and post-scripts, judged as the project's own code when package.json is committed and unchanged. */
function runScript(scripts: Record<string, unknown>, name: string, folder: string, ctx: Ctx): void {
  const inner = child(ctx, { cwds: [folder], trusted: trustedScript(`${folder}/package.json`, ctx) });
  const parts = [scripts[`pre${name}`], scripts[name], scripts[`post${name}`]].filter((part): part is string => typeof part === "string");
  const found = inner.trusted ? parts.map((part) => RELEASE_TEXT.exec(part)).find(Boolean) : null;
  if (found) add(ctx, "release", `runs the ${name} script, which mentions ${found[2]}`);
  for (const part of parts) walk(part, inner);
}

function readPackage(folder: string): { name?: unknown; scripts?: Record<string, unknown>; workspaces?: unknown } | null {
  const text = readScript(`${folder}/package.json`);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { name?: unknown; scripts?: unknown; workspaces?: unknown };
    const scripts = parsed.scripts && typeof parsed.scripts === "object" ? (parsed.scripts as Record<string, unknown>) : {};
    return { name: parsed.name, scripts, workspaces: parsed.workspaces };
  } catch {
    return null;
  }
}

/** The folders package.json's `workspaces` names: plain paths and `dir/*`; null for anything else. */
function workspaceFolders(root: string): string[] | null {
  const listed = readPackage(root)?.workspaces;
  const patterns = Array.isArray(listed) ? listed : listed && typeof listed === "object" && Array.isArray((listed as { packages?: unknown }).packages) ? (listed as { packages: unknown[] }).packages : null;
  if (!patterns) return null;
  const out: string[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.split("/").includes("..")) return null;
    const star = /^(.*?)\/?\*$/.exec(pattern);
    if (star && !/[*?[{]/.test(star[1]!)) {
      const names = probe?.list(normalize(`${root}/${star[1]}`));
      if (!names) return null;
      for (const name of names) if (!name.startsWith(".") && probe?.kind(normalize(`${root}/${star[1]}/${name}/package.json`)) === "file") out.push(normalize(`${root}/${star[1]}/${name}`));
    } else if (/[*?[{!]/.test(pattern)) return null;
    else out.push(normalize(`${root}/${pattern}`));
  }
  return out;
}

/** Whether `paseo` is pointed at a daemon other than the home one (`~/.paseo`), by `--home` or PASEO_HOME, to a known folder. */
function otherPaseoHome(args: readonly Arg[], ctx: Ctx): boolean {
  const flag = option(args, /^--home$/);
  const inline = args.find((arg) => arg.value.startsWith("--home="));
  const values = flag !== undefined ? flag?.texts ?? null : inline ? [inline.value.slice(7)] : ctx.env?.has("PASEO_HOME") ? ctx.env.get("PASEO_HOME")! : ctx.vars.has("PASEO_HOME") ? ctx.vars.get("PASEO_HOME")! : undefined;
  if (values === undefined) return false;
  const home = ctx.ws.home?.replace(/\/+$/, "");
  return Boolean(values?.length) && values!.every((value) => {
    const path = normalize(home ? value.replace(/^~(?=\/|$)/, home) : value);
    return path.startsWith("/") && path !== `${home}/.paseo`;
  });
}

/** SQL that changes rows or tables already there, beyond adding to them. */
function sqlRewrites(sql: string): boolean {
  return /\bupdate\s+\S+\s+set\b|\balter\s+table\b|\breplace\s+into\b|\bmerge\s+into\b/i.test(sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ").replace(/'(?:''|[^'])*'/g, "''"));
}

function paseo(args: readonly Arg[], ctx: Ctx): void {
  const text = args.map((arg) => arg.value).join(" ");
  // `paseo permit allow --help` only prints how it's used.
  if (/^(permit\s+allow|agent\s+mode|terminal\s+send\S*)(\s+(--help|-h))+$/.test(text)) return;
  if (/^plugin\s+(install|uninstall|add|remove|rm|enable|disable|update|upgrade|link)\b/.test(text)) return addAlways(ctx, "release", `changes which plugins the running daemon loads (paseo ${args.slice(0, 2).map((arg) => arg.value).join(" ")})`);
  if (/^(permit\s+allow|agent\s+mode|terminal\s+send\S*)\b/.test(text) || /--mode[\s=]+\S*(bypass|full|yolo|dangerous)/i.test(text)) return addAlways(ctx, "unclear", "lifts another session's approvals", { on: "approvals" });
  if (/^((agent|workspace|schedule|host|project)\s+)?(kill|rm|delete|remove|archive|stop)\b/.test(text)) return add(ctx, "delete", `stops or removes something in Paseo (paseo ${args.slice(0, 2).map((arg) => arg.value).join(" ")})`);
  // PASEO_HOME or --home set elsewhere names another daemon (a checkout's dev daemon), which this plugin doesn't run in.
  if (/^daemon\s+(restart|stop)\b/.test(text)) return add(ctx, "write", "restarts the Paseo daemon", otherPaseoHome(args, ctx) ? undefined : { on: "daemon" });
}

// When bash's syntax beats the parser ---------------------------------------------

/** A command the parser gave up on: read word by word, everything it can't pin down counted as unknown. */
function fallback(text: string, ctx: Ctx): void {
  // What the parser can't follow (backticks, `<(…)`, arrays, …) is asked about; the words are still read for the reason.
  add(ctx, "unclear", "runs shell this can't fully read");
  const body = text.replace(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, "$3\n");
  if (/(^|[\s;&|(`])eval\s|\$\{IFS\b/.test(body)) add(ctx, "unclear", BUILT);
  const segments: string[][] = [[]];
  const redirects: { op: string; target: string }[] = [];
  for (const word of tokens(body)) {
    if (word === ";") segments.push([]);
    else segments.at(-1)!.push(word);
  }
  for (const segment of segments) {
    const words: string[] = [];
    for (let i = 0; i < segment.length; i++) {
      const word = segment[i]!;
      if (/^\d*[<>]/.test(word) && /^[\d<>&|]+$/.test(word)) {
        const target = segment[++i] ?? "";
        if (word.includes(">") && !(word.endsWith("&") && /^(\d+|-)$/.test(target))) redirects.push({ op: word.replace(/^\d+/, ""), target });
        continue;
      }
      words.push(word);
    }
    for (const { op, target } of redirects.splice(0)) change(ctx, op.includes(">>") ? "edit" : "overwrite", fuzzy(target, ctx));
    let at = 0;
    while (at < words.length && /^[A-Za-z_]\w*=/.test(words[at]!)) at++;
    if (at >= words.length) continue;
    if (/[`$]/.test(words[at]!)) { add(ctx, "unclear", NAMED); continue; }
    const args = words.slice(at).map((word) => fuzzy(word, ctx));
    // Anything fed on stdin was dropped with the heredocs, so a program reading a script from it can't be judged.
    const reads = /^(bash|sh|zsh|python3?|node|psql|mysql|sqlite3|redis-cli)$/.test(base(words[at]!)) && !words.slice(at + 1).some((word) => /^-[a-zA-Z]*[ce]$|^--(command|execute|eval)$/.test(word) || !word.startsWith("-"));
    run(args, reads ? { kind: "pipe" } : { kind: "none" }, ctx);
    if (/^(cd|pushd|popd)$/.test(base(words[at]!))) ctx.cwds = null;
  }
}

function fuzzy(word: string, ctx: Ctx): Arg {
  if (/[`]|\$\(/.test(word)) return unknown(word);
  if (/\$/.test(word)) return { value: word, texts: expandVariables(word, ctx), glob: /[*?[]/.test(word) };
  return { value: word, texts: [word.replace(/^~(?=\/|$)/, ctx.ws.home ?? "~")], glob: /[*?[]/.test(word) };
}

/** Words outside quotes, with separators and redirects as words of their own. */
function tokens(text: string): string[] {
  const out: string[] = [];
  let word = "";
  let started = false;
  const flush = () => { if (started) out.push(word); word = ""; started = false; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) { word += text[++i]!; started = true; continue; }
    if (ch === "'" || ch === '"') {
      const end = text.indexOf(ch, i + 1);
      word += text.slice(i + 1, end < 0 ? undefined : end);
      started = true;
      if (end < 0) break;
      i = end;
      continue;
    }
    if (ch === ">" || ch === "<") {
      const digits = /^\d*$/.test(word) ? word : "";
      if (!digits) flush(); else { word = ""; started = false; }
      let op = digits + ch;
      while (text[i + 1] === ch || text[i + 1] === "|" || text[i + 1] === "&") op += text[++i]!;
      out.push(op);
      continue;
    }
    if (/[|;&\n()]/.test(ch)) { flush(); if (out.at(-1) !== ";") out.push(";"); continue; }
    if (/\s/.test(ch)) { flush(); continue; }
    word += ch;
    started = true;
  }
  flush();
  return out;
}
