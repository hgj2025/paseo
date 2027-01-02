import { execFile } from "node:child_process";
import { basename } from "node:path";
import type { GuardedProcess } from "../shared/effects";

// The processes a bot's kill mustn't reach without asking (shared/effects.ts kills). The daemon forks
// each plugin into a child process (packages/server/src/server/plugins/runtime.ts spawnPluginChild),
// so the daemon is this process's parent: process.pid is the plugin's own.

export interface ProcessFacts {
  pid: number;
  ppid: number;
  execPath: string;
  argv: readonly string[];
  /** What `ps` says about the parent, when it could be read. */
  parent?: { name: string; command: string } | null;
}

/** The plugin's own process, and its parent, the daemon; a parent of 1 means the daemon is gone. */
export function paseoProcesses(facts: ProcessFacts): GuardedProcess[] {
  const own: GuardedProcess = { pid: facts.pid, name: basename(facts.execPath), command: [facts.execPath, ...facts.argv.slice(1)].join(" ") };
  if (facts.ppid <= 1) return [own];
  return [own, { pid: facts.ppid, name: facts.parent?.name ?? "", command: facts.parent?.command ?? "" }];
}

/** Reads one field of a process with `ps`; empty when it can't. */
function psField(pid: number, field: "comm" | "command"): Promise<string> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", `${field}=`, "-p", String(pid)], { timeout: 5_000 }, (error, stdout) => resolve(error ? "" : stdout.trim()));
  });
}

/** The processes as they are now: the parent's name and command line come from `ps`. */
export async function currentPaseoProcesses(): Promise<GuardedProcess[]> {
  const ppid = process.ppid;
  const [comm, command] = ppid > 1 ? await Promise.all([psField(ppid, "comm"), psField(ppid, "command")]) : ["", ""];
  return paseoProcesses({ pid: process.pid, ppid, execPath: process.execPath, argv: process.argv, parent: { name: basename(comm), command } });
}
