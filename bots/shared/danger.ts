import type { Effect } from "./effects";

// The approval gate: what a bot session may do without asking. Everything goes
// through unless it can't be taken back (docs/approvals.md):
//
// - release: pushing main or another protected branch, force pushes, pushing
//   tags, publishing packages, merging pull requests, deploys, installing the
//   plugins the running daemon loads, sending messages;
// - database: deleting or rewriting rows or tables;
// - remote-delete: deleting on another machine or in a service (cloud, cluster, forge);
// - credential: changing keys, ~/.ssh, ~/.aws, authorized_keys, sshd's settings;
// - daemon: stopping or restarting the Paseo daemon this plugin runs in;
// - approvals: answering another session's approvals.
//
// A delete on this machine outside the workspace goes through once what it
// deletes has been copied (server/snapshots.ts); a path it can't place is
// covered by the hourly snapshot instead. Only when no snapshot can hold it does
// it ask (`snapshot`). The rest is logged, and the day's outside deletes, remote
// writes and unreadable commands go into a daily report (server/approval-digest.ts).

export type DangerClass = "release" | "database" | "remote-delete" | "credential" | "daemon" | "approvals" | "snapshot";

/** How each class is named to the person, in the notification and the report. */
export const DANGER_LABELS: Record<DangerClass, string> = {
  release: "发布",
  database: "数据库删改",
  "remote-delete": "远程删除",
  credential: "凭据",
  daemon: "停止或重启 Paseo daemon",
  approvals: "替别的会话批准",
  snapshot: "本机删除，拍不了快照",
};

/** What the daily report lists about a request that went through. */
export type GateNote = "outside-delete" | "remote-write" | "unreadable" | "checkout-write";

export interface GateAsk {
  danger: DangerClass;
  reason: string;
}

export interface GatePlan {
  asks: GateAsk[];
  /** Local files and folders to copy before the request goes through. */
  paths: string[];
  /** Repositories whose git folder to copy first. */
  repos: string[];
  /** A git delete whose repository isn't named: the one the request's folder is in. */
  repoHere: boolean;
  /** Local deletes of paths it can't place: only the hourly snapshot holds what they delete. */
  unplaced: string[];
  notes: { note: GateNote; reason: string }[];
}

export interface GateContext {
  /** The shell command, when the request is one: checked for ways of stopping the daemon the effects don't see. */
  command?: string;
  /** The tool's name, for a tool request: `mcp__server__tool`, `Edit`. */
  tool?: string;
  /** Whether the tool is Paseo's own (kill_agent, delete_schedule): its data lives in ~/.paseo, which the hourly snapshot holds. */
  paseoTool?: boolean;
  /** The daemon's process id: `kill <it>` stops the daemon. */
  daemonPid?: number;
  /** Where snapshots are kept: deleting there removes what the gate relies on. */
  backups?: readonly string[];
}

/** Release reasons that are guesses from a word in a script, not a release the command makes. */
const RELEASE_GUESS = /a project script that mentions|script, which mentions/;
/** Local, reversible: a tag or version made here isn't published until it's pushed. */
const RELEASE_LOCAL = /^(tags a release|bumps the version and tags it)/;
/** Deletes on this machine that no copy of a folder can hold. */
const MACHINE = /wipes a disk|writes over the disk|removes the crontab|system's users|deletes a system setting|OrbStack machine|\bvolume\b|\bprune\b|container that can reach this machine|docker socket/;
/** Containers and images: made again from their images and compose files. */
const CONTAINERS = /^(deletes with (docker|podman|nerdctl)\b|removes the compose project's containers)/;
/** Paseo's own records (agents, schedules, workspaces): they live in ~/.paseo. */
const PASEO_RECORDS = /^stops or removes something in Paseo/;
const DATA = /^deletes data\b|drops a database|Redis data|resets or drops database|drops or resets a database/;
/** Changing what runs in a cluster: a deploy. */
const CLUSTER_DEPLOY = /^changes a cluster \((kubectl (apply|create|replace|set|patch|rollout|scale|edit)|helm (install|upgrade))\b/;
/** Writes that reach another machine or a service. */
const REMOTE_WRITE = /\bHTTP\b|another machine|\bdata\b|\bRedis\b|\bAPI\b|\bcluster\b|infrastructure|OrbStack|\bimage\b|\bservice\b|firewall/i;

function withinFolder(parent: string, path: string): boolean {
  const root = parent.replace(/\/+$/, "") || "/";
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`) || root.startsWith(`${path.replace(/\/+$/, "")}/`);
}

/** Sorts a request's effects into what asks, what's copied first, and what the report lists. */
export function gatePlan(effects: readonly Effect[], context: GateContext = {}): GatePlan {
  const plan: GatePlan = { asks: [], paths: [], repos: [], repoHere: false, unplaced: [], notes: [] };
  const ask = (danger: DangerClass, reason: string) => {
    if (!plan.asks.some((entry) => entry.danger === danger && entry.reason === reason)) plan.asks.push({ danger, reason });
  };
  const note = (kind: GateNote, reason: string) => {
    if (!plan.notes.some((entry) => entry.note === kind && entry.reason === reason)) plan.notes.push({ note: kind, reason });
  };
  const mcp = context.tool !== undefined && /__|\./.test(context.tool);
  for (const effect of effects) {
    const { kind, reason, target, host } = effect;
    if (target?.on === "approvals") { ask("approvals", reason); continue; }
    if (target?.on === "daemon") { ask("daemon", reason); continue; }
    if (kind === "credential") { ask("credential", reason); continue; }
    if (kind === "release") {
      if (reason === "sends a key or credential file to another machine") ask("credential", reason);
      else if (RELEASE_GUESS.test(reason)) note("unreadable", reason);
      else if (!RELEASE_LOCAL.test(reason)) ask("release", reason);
      continue;
    }
    if (target?.on === "data") { ask("database", reason); continue; }
    if (kind === "unclear") {
      note(/in the project's own checkout/.test(reason) ? "checkout-write" : "unreadable", reason);
      continue;
    }
    if (kind === "write") {
      if (CLUSTER_DEPLOY.test(reason)) ask("release", reason);
      else if (host || REMOTE_WRITE.test(reason)) note("remote-write", reason);
      continue;
    }
    // Deletes.
    if (target?.on === "remote-ref") { ask("release", reason); continue; }
    if (host) {
      // Writing over one file there is a write: it's replaced, not removed; what asks is removing.
      if (target?.on === "file" && target.op === "overwrite") note("remote-write", reason);
      else ask("remote-delete", reason);
      continue;
    }
    if (DATA.test(reason)) { ask("database", reason); continue; }
    if (target?.on === "file") {
      note("outside-delete", reason);
      if (!target.paths) { plan.unplaced.push(reason); continue; }
      for (const path of target.paths) {
        if (context.backups?.some((folder) => withinFolder(folder, path))) ask("snapshot", `${reason}: the snapshots the approvals rely on`);
        else if (!plan.paths.includes(path)) plan.paths.push(path);
      }
      continue;
    }
    if (target?.on === "git") {
      note("outside-delete", reason);
      if (target.repos === null) plan.repoHere = true;
      else for (const repo of target.repos) if (!plan.repos.includes(repo)) plan.repos.push(repo);
      continue;
    }
    if (context.tool !== undefined && /changes something that can't be taken back$/.test(reason)) {
      // A tool named for deleting: Paseo's own records are in the hourly snapshot, an MCP server's are somewhere else, a built-in one (KillShell) stops a process.
      if (context.paseoTool) { note("outside-delete", reason); plan.unplaced.push(reason); }
      else if (mcp) ask("remote-delete", reason);
      continue;
    }
    if (MACHINE.test(reason)) { ask("snapshot", reason); continue; }
    if (CONTAINERS.test(reason)) { note("outside-delete", reason); continue; }
    if (PASEO_RECORDS.test(reason)) { note("outside-delete", reason); plan.unplaced.push(reason); continue; }
    if (/^unpublishes a package/.test(reason)) { ask("release", reason); continue; }
    // Clusters, clouds, forges, object storage, an HTTP DELETE, a vault: somewhere else.
    ask("remote-delete", reason);
  }
  if (context.command && stopsDaemon(context.command, context.daemonPid)) ask("daemon", "stops the Paseo daemon this plugin runs in");
  return plan;
}

/**
 * Ways of stopping the daemon that name it by process rather than by `paseo daemon`: killing it by
 * name, port or pid, killing every node process, or stopping its launchd job. Read from the words alone;
 * an indirect kill (a pid read from a file) isn't seen, and is covered by nothing but the daily report.
 */
export function stopsDaemon(command: string, daemonPid?: number): boolean {
  for (const segment of command.replace(/\\\n/g, " ").split(/;|&&|\|\||\n|&/)) {
    const pieces = segment.split("|");
    for (const [i, raw] of pieces.entries()) {
      const piece = raw.replace(/^[\s({$]+/, "").replace(/^((sudo|exec|command|nohup)(\s+-\S+)*\s+)+/, "");
      const [program = "", ...rest] = piece.trim().split(/\s+/);
      const name = program.replace(/^.*\//, "");
      const args = rest.join(" ");
      if (/^(kill|pkill|killall)$/.test(name)) {
        if (/\b(paseo|6767)\b/i.test(args)) return true;
        if (name !== "kill" && /(^|\s)["']?(node|Paseo|Electron)\b/.test(args)) return true;
        if (daemonPid !== undefined && name === "kill" && rest.some((word) => word.replace(/^%/, "") === String(daemonPid))) return true;
      }
      if (name === "xargs" && /\bkill\b/.test(args) && pieces.slice(0, i).some((before) => /\b(6767|paseo)\b/i.test(before))) return true;
      if (name === "launchctl" && /^(stop|kill|kickstart|unload|bootout|remove|disable)\b/.test(args) && /paseo/i.test(args)) return true;
    }
  }
  return false;
}
