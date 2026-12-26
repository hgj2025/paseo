import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { BOT_LABEL } from "../shared/bot";
import { pluginDataPath } from "./bot-home";
import type { PaseoApi } from "./paseo";

// The person's projects, as Paseo already knows them: every registered project,
// with what it takes to work in it and what's going on in it now. Nothing to
// configure; a project shows up once it's opened in Paseo.

const run = promisify(execFile);

export interface ProjectInfo {
  name: string;
  path: string;
  git: boolean;
  branch: string | null;
  baseBranch: string | null;
  checks: string[];
  sessions: { id: string; title: string; status: string; waiting: boolean; updatedAt: string }[];
  lastActiveAt: string | null;
}

async function git(path: string, args: string[]): Promise<string | null> {
  try {
    return (await run("git", ["-C", path, ...args], { timeout: 5_000 })).stdout.trim() || null;
  } catch {
    return null;
  }
}

/** How a project is usually checked, read from its manifest files. */
async function checks(path: string): Promise<string[]> {
  const found: string[] = [];
  try {
    const scripts = JSON.parse(await readFile(join(path, "package.json"), "utf8")).scripts ?? {};
    for (const name of ["test", "typecheck", "lint", "build"]) if (typeof scripts[name] === "string") found.push(`npm run ${name}`);
  } catch { /* not a Node project */ }
  const has = async (file: string) => readFile(join(path, file), "utf8").then(() => true, () => false);
  if (await has("go.mod")) found.push("go test ./...");
  if (await has("Cargo.toml")) found.push("cargo test");
  if ((await has("pyproject.toml")) || (await has("pytest.ini"))) found.push("pytest");
  if (await has("Makefile")) found.push("make test (if defined)");
  return found;
}

function inside(root: string, cwd: string): boolean {
  const base = root.replace(/\/+$/, "");
  return cwd === base || cwd.startsWith(`${base}/`);
}

export async function listProjects(paseo: PaseoApi): Promise<ProjectInfo[]> {
  const botsRoot = join(pluginDataPath(), "shared");
  const { projects } = await paseo.projects.list();
  const roots = projects
    .map((project) => ({ name: project.projectCustomName || project.projectDisplayName || project.projectRootPath.split("/").pop() || project.projectRootPath, path: project.projectRootPath }))
    .filter((project) => project.path && !inside(botsRoot, project.path));
  const page = await paseo.agents.list({ filter: { includeArchived: false }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 200 } });
  const agents = page.entries.map(({ agent }) => agent).filter((agent) => !agent.labels?.[BOT_LABEL]);
  // A session belongs to the deepest project that contains it (ip_wiki inside ip).
  const owner = (cwd: string) => roots.filter((root) => inside(root.path, cwd)).sort((a, b) => b.path.length - a.path.length)[0]?.path ?? null;
  const result: ProjectInfo[] = [];
  for (const root of roots) {
    const mine = agents.filter((agent) => owner(agent.cwd) === root.path);
    const isGit = (await git(root.path, ["rev-parse", "--is-inside-work-tree"])) === "true";
    const base = isGit ? (await git(root.path, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]))?.replace(/^origin\//, "") ?? null : null;
    result.push({
      name: root.name,
      path: root.path,
      git: isGit,
      branch: isGit ? await git(root.path, ["branch", "--show-current"]) : null,
      baseBranch: base,
      checks: await checks(root.path),
      sessions: mine.slice(0, 8).map((agent) => ({ id: agent.id, title: agent.title?.trim() || "Untitled session", status: agent.status, waiting: Boolean(agent.pendingPermissions?.length), updatedAt: agent.updatedAt })),
      lastActiveAt: mine[0]?.updatedAt ?? null,
    });
  }
  return result.sort((a, b) => (b.lastActiveAt ?? "").localeCompare(a.lastActiveAt ?? ""));
}
