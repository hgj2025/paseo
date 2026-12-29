import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";

// Local scripts a command feeds to a shell on stdin (`ssh host 'bash -s' <
// /abs/audit.sh`). The read-only check reads the script and judges what's in
// it. The agent runs the command after the answer and reads the file again,
// so the file could change in between; only the agent's own files qualify
// (owned by this user, writable by no one else), and the approval log keeps
// the sha256 of what was judged.

const MAX_BYTES = 256 * 1024;
const REMEMBERED = 200;

export interface ScriptRead {
  path: string;
  sha256: string;
  bytes: number;
}

/** What was last read for each path, for the approval log. */
const reads = new Map<string, ScriptRead>();

/** A script's text, or null for a file that's missing, too large, binary, or that someone else could change. */
export function readLocalScript(path: string): string | null {
  if (!isAbsolute(path)) return null;
  let fd: number | null = null;
  try {
    // One open file: the checks and the bytes read are about the same file, even if the path is swapped afterwards.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
    if (stat.mode & 0o022) return null;
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    const bytes = buffer.subarray(0, offset);
    if (bytes.includes(0)) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    reads.delete(path);
    reads.set(path, { path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: offset });
    if (reads.size > REMEMBERED) reads.delete(reads.keys().next().value!);
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The scripts a command redirects in that were read for its check. */
export function scriptsReadFor(command: string): ScriptRead[] {
  return [...reads.values()].filter((read) => new RegExp(`<\\s*['"]?${read.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(['"\\s;|&)]|$)`).test(command));
}
