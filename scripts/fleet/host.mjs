// Runs on the machine being released to. No dependencies: it is copied there on its own.
// Reads one JSON request on stdin, prints one JSON answer on stdout.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGES = ["cli", "server", "client", "protocol", "plugin", "relay", "highlight"];
const NOT_SHIPPED = new Set(["node_modules", "docs", ".git", ".DS_Store", "__pycache__"]);
const BUSY_STATUSES = new Set(["running", "initializing"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const expand = (value) => value.replace(/^~(?=\/|$)/, os.homedir());
const readJson = (file, fallback) => {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8"));
};
const writeJson = (file, value) => {
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
};

export function shippedFiles(dir, prefix = "") {
  const files = [];
  for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    if (NOT_SHIPPED.has(entry.name)) continue;
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...shippedFiles(dir, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files.sort();
}

export function contentHash(dir) {
  const hash = createHash("sha256");
  for (const file of shippedFiles(dir)) {
    hash.update(`${file}\0`);
    hash.update(
      createHash("sha256")
        .update(fs.readFileSync(path.join(dir, file)))
        .digest(),
    );
  }
  return hash.digest("hex").slice(0, 12);
}

export const fileHash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

export function releasePackageJson(tarballs) {
  const names = PACKAGES.map((name) => `@getpaseo/${name}`);
  return {
    private: true,
    dependencies: Object.fromEntries(
      PACKAGES.map((name) => [`@getpaseo/${name}`, `file:${tarballs[name]}`]),
    ),
    // Every nested @getpaseo dependency must resolve to our tarball, never to the registry.
    overrides: Object.fromEntries(names.map((name) => [name, `$${name}`])),
  };
}

function layout(host) {
  const root = expand(host.root);
  return {
    root,
    current: path.join(root, "current"),
    releases: path.join(root, "releases"),
    plugin: path.join(root, "plugins", host.plugin),
    stagedPlugins: path.join(root, "staging", "plugins"),
    backups: path.join(root, "backups"),
    jobs: path.join(root, "jobs"),
    lock: path.join(root, "deploy.lock"),
    state: path.join(root, "release-state.json"),
    home: expand(host.home),
  };
}

function childEnv(host) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
  );
  const node = expand(host.node);
  env.PATH = [
    ...new Set([
      path.dirname(node),
      path.dirname(fs.realpathSync(node)),
      // Where Claude Code installs itself; a plain SSH command doesn't have it in PATH.
      expand("~/.local/bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      ...(process.env.PATH ?? "").split(":"),
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]),
  ].join(":");
  return env;
}

const cliOf = (release) => path.join(release, "node_modules", "@getpaseo", "cli", "bin", "paseo");

function paseo(host, release, home, args, timeout = 60_000) {
  return execFileSync(
    expand(host.node),
    ["--disable-warning=DEP0040", cliOf(release), ...args, "--home", home],
    { env: childEnv(host), encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] },
  );
}
const paseoJson = (host, release, home, args) =>
  JSON.parse(paseo(host, release, home, [...args, "--json"]));

async function healthy(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    return response.status === 200;
  } catch {
    return false;
  }
}
async function waitForHealth(port, wanted, seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if ((await healthy(port)) === wanted) return true;
    await sleep(1000);
  }
  return false;
}

function pluginStatus(host, release, home) {
  const found = paseoJson(host, release, home, ["plugin", "ls"]).find(
    (entry) => entry.id === host.plugin,
  );
  return found?.status ?? "missing";
}
async function waitForPlugin(host, release, home) {
  const end = Date.now() + (host.pluginWaitSeconds ?? 45) * 1000;
  let status = "unknown";
  while (Date.now() < end) {
    try {
      status = pluginStatus(host, release, home);
    } catch {
      status = "unreachable";
    }
    if (status === "running") return status;
    await sleep(1500);
  }
  return status;
}

const services = {
  launchd: {
    domain: () => `gui/${process.getuid()}`,
    closesTerminals: () => false,
    stop(host) {
      spawnSync("launchctl", ["bootout", `${this.domain()}/${host.service.name}`]);
    },
    async start(host) {
      const plist = path.join(os.homedir(), "Library/LaunchAgents", `${host.service.name}.plist`);
      // launchd refuses a bootstrap for a few seconds after a bootout.
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (spawnSync("launchctl", ["bootstrap", this.domain(), plist]).status === 0) return;
        await sleep(2000);
      }
      throw new Error("launchd did not accept the service");
    },
  },
  systemd: {
    closesTerminals(host) {
      const mode = execFileSync(
        "systemctl",
        ["--user", "show", host.service.name, "-p", "KillMode", "--value"],
        { encoding: "utf8" },
      ).trim();
      return mode !== "process" && mode !== "none";
    },
    stop(host) {
      execFileSync("systemctl", ["--user", "stop", host.service.name]);
    },
    async start(host) {
      execFileSync("systemctl", ["--user", "start", host.service.name]);
    },
  },
};

async function inspect({ host }) {
  const at = layout(host);
  const release = fs.realpathSync(at.current);
  const up = await healthy(host.port);
  const answer = {
    platform: `${process.platform}-${process.arch}`,
    release: path.basename(release),
    healthy: up,
    pluginHash: fs.existsSync(at.plugin) ? contentHash(at.plugin) : null,
    state: readJson(at.state, {}),
    deploying: lockOwner(at) !== null,
  };
  if (!up) return answer;
  const agents = paseoJson(host, release, at.home, ["ls", "-a", "-g"]);
  return {
    ...answer,
    pluginStatus: pluginStatus(host, release, at.home),
    busy: agents.filter((agent) => BUSY_STATUSES.has(agent.status)).length,
    terminals: paseoJson(host, release, at.home, ["terminal", "ls", "--all"]).length,
    restartClosesTerminals: services[host.service.type].closesTerminals(host),
  };
}

function lockOwner(at) {
  const pid = Number(readJson(at.lock, null)?.pid);
  if (!pid) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}
function takeLock(at) {
  if (lockOwner(at) !== null) throw new Error("another deploy is running on this machine");
  fs.rmSync(at.lock, { force: true });
  fs.writeFileSync(at.lock, JSON.stringify({ pid: process.pid }), { flag: "wx" });
}

function prepareRelease(host, at, artifact, manifest, log) {
  const target = path.join(at.releases, manifest.daemon.id);
  if (fs.existsSync(path.join(target, "local-build.json"))) return target;
  // A directory without the marker is not one we finished; never build over it.
  if (fs.existsSync(target))
    throw new Error(`${target} exists but is incomplete; look at it first`);
  // npm records the tarball paths, so they must stay where the release was installed from.
  const tarballDir = path.join(at.root, "staging", `tarballs-${manifest.daemon.id}`);
  fs.mkdirSync(tarballDir, { recursive: true });
  const tarballs = {};
  for (const name of PACKAGES) {
    const { file, sha256 } = manifest.daemon.packages[name];
    const source = path.join(artifact, "tarballs", file);
    if (fileHash(source) !== sha256) throw new Error(`${file} is damaged`);
    tarballs[name] = path.join(tarballDir, file);
    fs.copyFileSync(source, tarballs[name]);
  }
  const partial = path.join(at.releases, `.partial-${manifest.daemon.id}-${process.pid}`);
  fs.mkdirSync(path.join(partial, "bin"), { recursive: true });
  writeJson(path.join(partial, "package.json"), releasePackageJson(tarballs));
  log(`installing ${manifest.daemon.id}`);
  execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: partial,
    env: childEnv(host),
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 15 * 60_000,
  });
  fs.symlinkSync("../node_modules/@getpaseo/cli/bin/paseo", path.join(partial, "bin", "paseo"));
  writeJson(path.join(partial, "local-build.json"), {
    commit: manifest.commit,
    version: manifest.daemon.version,
  });
  fs.renameSync(partial, target);
  return target;
}

function preparePlugin(host, at, artifact, manifest, log) {
  const staged = path.join(
    at.stagedPlugins,
    `${host.plugin}-${manifest.plugin.hash}-${process.pid}`,
  );
  fs.mkdirSync(at.stagedPlugins, { recursive: true });
  fs.cpSync(path.join(artifact, "plugin"), staged, { recursive: true });
  if (contentHash(staged) !== manifest.plugin.hash) throw new Error("the plugin copy is damaged");
  const lockOf = (dir) => {
    const file = path.join(dir, "npm-shrinkwrap.json");
    return fs.existsSync(file) ? fileHash(file) : "";
  };
  if (lockOf(staged) === "") return staged;
  const installed = path.join(at.plugin, "node_modules");
  if (fs.existsSync(installed) && lockOf(at.plugin) === lockOf(staged)) {
    fs.cpSync(installed, path.join(staged, "node_modules"), {
      recursive: true,
      verbatimSymlinks: true,
    });
    return staged;
  }
  log("the plugin's dependencies changed, installing them");
  execFileSync("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: staged,
    env: childEnv(host),
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 10 * 60_000,
  });
  return staged;
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/** Starts the new code on a spare port with an empty home: real bots and schedules are not in it. */
async function smokeTest(host, release, pluginDir, log) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-smoke-"));
  const port = await freePort();
  writeJson(path.join(home, "config.json"), {
    version: 1,
    daemon: { listen: `127.0.0.1:${port}`, relay: { enabled: false } },
    features: { dictation: { enabled: false }, voiceMode: { enabled: false } },
    pluginsEnabled: true,
    plugins: { [host.plugin]: { source: "directory", path: pluginDir, enabled: true } },
  });
  const output = fs.openSync(path.join(home, "smoke.out"), "w");
  const daemon = spawn(expand(host.node), [cliOf(release), "daemon", "run", "--home", home], {
    env: childEnv(host),
    stdio: ["ignore", output, output],
  });
  try {
    if (!(await waitForHealth(port, true, host.startWaitSeconds ?? 90)))
      throw new Error("smoke test: it did not start");
    const status = await waitForPlugin(host, release, home);
    if (status !== "running") throw new Error(`smoke test: the plugin is ${status}`);
    log("smoke test passed");
  } catch (error) {
    const tail = fs.readFileSync(path.join(home, "smoke.out"), "utf8").slice(-2000);
    throw new Error(`${error.message}\n${tail}`, { cause: error });
  } finally {
    const exited = new Promise((resolve) => daemon.once("exit", resolve));
    if (daemon.exitCode === null) {
      daemon.kill("SIGTERM");
      await Promise.race([exited, sleep(20_000)]);
      if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
    }
    fs.closeSync(output);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

async function waitUntilIdle(host, at, request, log) {
  const end = Date.now() + request.waitMinutes * 60_000;
  let said = 0;
  for (;;) {
    const now = await inspect({ host });
    if (!now.healthy) throw new Error("Paseo is not answering; not touching it");
    if (now.terminals > 0 && now.restartClosesTerminals && !request.closeTerminals)
      throw new Error(`${now.terminals} open terminals would be closed; pass --close-terminals`);
    if (now.busy === 0) return;
    if (Date.now() > end) throw new Error(`still busy: ${now.busy} agents are working`);
    if (now.busy !== said) log(`waiting for ${now.busy} working agents`);
    said = now.busy;
    await sleep(10_000);
  }
}

function pointCurrentAt(at, release) {
  const next = `${at.current}.next`;
  fs.rmSync(next, { force: true });
  fs.symlinkSync(release, next);
  fs.renameSync(next, at.current);
}

async function stopDaemon(host, at, release) {
  // Throwing from here means the old daemon still runs and nothing was changed.
  try {
    paseo(
      host,
      release,
      at.home,
      ["daemon", "stop", "--keep-terminals", "--timeout", "40"],
      60_000,
    );
  } catch (error) {
    // Never force: a forced stop closes every terminal.
    if (await healthy(host.port)) throw new Error("Paseo did not stop", { cause: error });
  }
}

async function verifyLive(host, at, release) {
  if (!(await waitForHealth(host.port, true, host.startWaitSeconds ?? 90)))
    throw new Error("it is not healthy");
  const status = await waitForPlugin(host, release, at.home);
  if (status !== "running") throw new Error(`the plugin is ${status}`);
  await sleep(5000);
  if (!(await healthy(host.port))) throw new Error("it stopped again after starting");
}

/** Replaces the live plugin directory and returns how to put the old one back. */
function swapPlugin(at, staged, backup) {
  const old = path.join(backup, "plugin");
  fs.renameSync(at.plugin, old);
  fs.renameSync(staged, at.plugin);
  return () => {
    fs.renameSync(at.plugin, path.join(backup, "plugin-failed"));
    fs.renameSync(old, at.plugin);
  };
}

function backUpHome(at, backup) {
  const skipped = new Set(["models", "worktrees"].map((name) => path.join(at.home, name)));
  fs.cpSync(at.home, path.join(backup, "home"), {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    filter: (source) => {
      if (skipped.has(source) || source.endsWith(".log")) return false;
      const stat = fs.lstatSync(source);
      return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
    },
  });
}
function restoreHome(at, backup) {
  const failed = path.join(backup, "failed-db");
  fs.mkdirSync(failed, { recursive: true });
  for (const name of fs.readdirSync(at.home).filter((entry) => entry.startsWith("paseo.db")))
    fs.renameSync(path.join(at.home, name), path.join(failed, name));
  fs.cpSync(path.join(backup, "home"), at.home, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
  });
}

async function switchDaemon(host, at, { from, to, staged, backup, keepData, mutate, log }) {
  const service = services[host.service.type];
  let undoPlugin = null;
  let backedUp = false;
  log(`stopping ${path.basename(from)}`);
  await stopDaemon(host, at, from);
  try {
    service.stop(host);
    if (!(await waitForHealth(host.port, false, 45))) throw new Error("Paseo did not stop");
    if (!keepData) {
      backUpHome(at, backup);
      backedUp = true;
    }
    await mutate?.();
    if (staged) undoPlugin = swapPlugin(at, staged, backup);
    pointCurrentAt(at, to);
    await service.start(host);
    await verifyLive(host, at, to);
  } catch (error) {
    log(`ROLLING BACK: ${error.message}`);
    service.stop(host);
    await waitForHealth(host.port, false, 45);
    pointCurrentAt(at, from);
    undoPlugin?.();
    if (backedUp) restoreHome(at, backup);
    await service.start(host);
    await verifyLive(host, at, from);
    throw new Error(`${error.message} (put back ${path.basename(from)})`, { cause: error });
  }
}

async function switchPlugin(host, at, { release, staged, backup, log }) {
  const reload = () => paseo(host, release, at.home, ["plugin", "reload", host.plugin], 120_000);
  const undo = swapPlugin(at, staged, backup);
  try {
    reload();
    await verifyLive(host, at, release);
  } catch (error) {
    log(`ROLLING BACK the plugin: ${error.message}`);
    undo();
    reload();
    await verifyLive(host, at, release);
    throw new Error(`${error.message} (put the old plugin back)`, { cause: error });
  }
}

/** What this machine needs. Refuses to overwrite plugin edits that did not come from a release. */
export function planHost(manifest, now, { force = false } = {}) {
  const daemon = Boolean(manifest.daemon) && manifest.daemon.id !== now.release;
  const plugin = manifest.plugin.hash !== now.pluginHash;
  const known = now.state.plugin?.hash;
  const edited = plugin && known !== undefined && known !== now.pluginHash;
  if (edited && !force)
    throw new Error("the plugin was edited on this machine since the last release; pass --force");
  return { daemon, plugin };
}

function record(at, change) {
  const state = readJson(at.state, {});
  const entry = { at: new Date().toISOString(), ...change };
  writeJson(at.state, {
    ...state,
    daemon: change.daemon ?? state.daemon,
    plugin: change.plugin ?? state.plugin,
    providers: change.providers ?? state.providers,
    history: [entry, ...(state.history ?? [])].slice(0, 50),
  });
}

async function deploy(request, log) {
  const { host } = request;
  const at = layout(host);
  const artifact = expand(request.artifact);
  const manifest = readJson(path.join(artifact, "manifest.json"));
  const now = await inspect({ host });
  const plan = planHost(manifest, now, request);
  if (!plan.daemon && !plan.plugin) return "already up to date";
  const from = fs.realpathSync(at.current);
  const to = plan.daemon ? prepareRelease(host, at, artifact, manifest, log) : from;
  const staged = plan.plugin ? preparePlugin(host, at, artifact, manifest, log) : null;
  try {
    await smokeTest(host, to, staged ?? at.plugin, log);
    const backup = newBackup(at, "deploy");
    if (plan.daemon) {
      await waitUntilIdle(host, at, request, log);
      await switchDaemon(host, at, { from, to, staged, backup, log });
    } else {
      await switchPlugin(host, at, { release: from, staged, backup, log });
    }
    record(at, {
      commit: manifest.commit,
      backup,
      ...(plan.daemon && { daemon: { id: path.basename(to), previous: path.basename(from) } }),
      plugin: {
        hash: manifest.plugin.hash,
        ...(plan.plugin ? { previous: now.pluginHash, backup } : now.state.plugin),
      },
    });
  } finally {
    if (staged) fs.rmSync(staged, { recursive: true, force: true });
    const incoming = path.join(at.root, "staging", "incoming") + path.sep;
    if (artifact.startsWith(incoming)) fs.rmSync(artifact, { recursive: true, force: true });
  }
  return [
    plan.daemon && `Paseo ${path.basename(to)}`,
    plan.plugin && `plugin ${manifest.plugin.hash}`,
  ]
    .filter(Boolean)
    .join(" + ");
}

function newBackup(at, kind) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const backup = path.join(at.backups, `${stamp}-${kind}`);
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  return backup;
}

/** Undoes the last recorded change of one part. Code only: what bots wrote since then stays. */
async function rollback(request, log) {
  const { host, part } = request;
  const at = layout(host);
  const state = readJson(at.state, {});
  const last = state[part];
  if (!last?.previous) throw new Error(`no earlier ${part} is recorded on this machine`);
  const from = fs.realpathSync(at.current);
  const backup = newBackup(at, "rollback");
  if (part === "plugin") {
    const staged = path.join(at.stagedPlugins, `${host.plugin}-rollback-${process.pid}`);
    fs.mkdirSync(at.stagedPlugins, { recursive: true });
    fs.cpSync(path.join(last.backup, "plugin"), staged, {
      recursive: true,
      verbatimSymlinks: true,
    });
    await smokeTest(host, from, staged, log);
    await switchPlugin(host, at, { release: from, staged, backup, log });
    record(at, { rollback: part, plugin: { hash: last.previous, previous: last.hash, backup } });
    return `plugin ${last.previous}`;
  }
  const to = path.join(at.releases, last.previous);
  await smokeTest(host, to, at.plugin, log);
  await waitUntilIdle(host, at, request, log);
  await switchDaemon(host, at, { from, to, staged: null, backup, keepData: true, log });
  record(at, { rollback: part, daemon: { id: last.previous, previous: last.id } });
  return `Paseo ${last.previous}`;
}

const providersIn = (config) => config.agents?.providers ?? {};

/** The entry as this machine stores it: `~` in environment values is its own home folder. */
function localProvider(entry) {
  if (!entry.env) return entry;
  const env = Object.entries(entry.env).map(([key, value]) => [key, expand(value)]);
  return { ...entry, env: Object.fromEntries(env) };
}

const canonical = (value) =>
  JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
      : inner,
  );
export const digest = (value) =>
  createHash("sha256").update(canonical(value)).digest("hex").slice(0, 12);

/** Names what differs, never the values: they include keys. */
export function providerChanges(wanted, live) {
  const changes = [];
  for (const [id, entry] of Object.entries(wanted)) {
    if (!live[id]) {
      changes.push(`${id}: new`);
      continue;
    }
    const fields = new Set([...Object.keys(entry), ...Object.keys(live[id])]);
    for (const field of [...fields].sort()) {
      if (canonical(entry[field]) === canonical(live[id][field])) continue;
      if (field !== "env") {
        changes.push(`${id}: ${field}`);
        continue;
      }
      const [next, now] = [entry.env ?? {}, live[id].env ?? {}];
      for (const key of new Set([...Object.keys(next), ...Object.keys(now)]))
        if (next[key] !== now[key]) changes.push(`${id}: env ${key}`);
    }
  }
  return changes;
}

const openDatabase = async (file, options = {}) => {
  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(file, options);
};

const hashEach = (providers) =>
  Object.fromEntries(Object.entries(providers).map(([id, entry]) => [id, digest(entry)]));

/** Only entries an earlier sync wrote count: one that is new to the list was never ours. */
export const editedSince = (hashes = {}, live) =>
  Object.entries(hashes).some(([id, hash]) => hash !== digest(live[id] ?? null));

async function planProviders({ host, providers, renames = {} }) {
  const at = layout(host);
  const live = providersIn(readJson(path.join(at.home, "config.json"), {}));
  const wanted = Object.fromEntries(
    Object.entries(providers).map(([id, entry]) => [id, localProvider(entry)]),
  );
  const state = readJson(at.state, {}).providers;
  const pending = state?.renamed === digest(renames) ? {} : renames;
  const chats = {};
  const file = path.join(at.home, "paseo.db");
  if (Object.keys(pending).length && fs.existsSync(file)) {
    const db = await openDatabase(file, { readOnly: true });
    const count = db.prepare("select count(*) as n from agents where provider = ?");
    for (const id of Object.keys(pending)) chats[id] = count.get(id).n;
    db.close();
  }
  return {
    wanted,
    changes: providerChanges(wanted, live),
    renames: pending,
    chats,
    editedHere: editedSince(state?.hashes, live),
  };
}
async function comparePlan(request) {
  const { changes, renames, chats, editedHere } = await planProviders(request);
  return { changes, renames, chats, editedHere };
}

const renameIn = (value, renames) => {
  if (Array.isArray(value)) return value.map((entry) => renameIn(entry, renames));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "provider" && Object.hasOwn(renames, entry)
        ? renames[entry]
        : renameIn(entry, renames),
    ]),
  );
};

/** Moves chats and bots to their provider's new id. Only while the daemon is stopped. */
export async function renameProviders(home, plugin, renames) {
  const db = await openDatabase(path.join(home, "paseo.db"));
  try {
    db.exec("begin immediate");
    const update = db.prepare("update agents set provider = ?, record_json = ? where id = ?");
    for (const row of db.prepare("select id, provider, record_json from agents").all()) {
      const renamed = JSON.stringify(renameIn(JSON.parse(row.record_json), renames));
      const provider = renames[row.provider] ?? row.provider;
      if (provider !== row.provider || renamed !== row.record_json)
        update.run(provider, renamed, row.id);
    }
    // Two steps, because ids can trade places.
    const move = db.prepare("update agent_provider_sessions set provider = ? where provider = ?");
    for (const from of Object.keys(renames)) move.run(`renaming:${from}`, from);
    for (const [from, to] of Object.entries(renames)) move.run(to, `renaming:${from}`);
    db.exec("commit");
  } finally {
    db.close();
  }
  const settings = path.join(home, "plugin-settings", plugin, "bots.json");
  if (fs.existsSync(settings)) writeJson(settings, renameIn(readJson(settings), renames));
}

/** A separate Claude folder still gets the person's own instructions and skills. */
function prepareClaudeFolders(wanted) {
  const own = path.join(os.homedir(), ".claude");
  for (const { env } of Object.values(wanted)) {
    const folder = env?.CLAUDE_CONFIG_DIR;
    if (!folder || fs.existsSync(folder)) continue;
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const name of ["skills", "CLAUDE.md"])
      if (fs.existsSync(path.join(own, name)))
        fs.symlinkSync(path.join(own, name), path.join(folder, name));
  }
}

async function syncProviders(request, log) {
  const { host } = request;
  const at = layout(host);
  const { wanted, changes, renames, chats, editedHere } = await planProviders(request);
  const renaming = Object.keys(renames).length > 0;
  if (!changes.length && !renaming) return "providers already the same";
  if (editedHere && !request.force)
    throw new Error("providers were edited on this machine since the last sync; pass --force");
  if (renaming && !request.rename)
    throw new Error("ids change here, which needs a restart; pass --rename");
  const release = fs.realpathSync(at.current);
  const file = path.join(at.home, "config.json");
  prepareClaudeFolders(wanted);
  const write = () => {
    const config = readJson(file);
    const kept = Object.entries(providersIn(config)).filter(
      // An id that was renamed away and isn't used by the new list is gone.
      ([id]) => !(renaming && Object.hasOwn(renames, id) && !Object.hasOwn(wanted, id)),
    );
    config.agents = {
      ...config.agents,
      providers: { ...Object.fromEntries(kept), ...wanted },
    };
    writeJson(file, config);
  };
  const backup = newBackup(at, "providers");
  if (renaming) {
    await waitUntilIdle(host, at, request, log);
    const mutate = async () => {
      await renameProviders(at.home, host.plugin, renames);
      write();
    };
    await switchDaemon(host, at, { from: release, to: release, staged: null, backup, mutate, log });
    log(
      `moved chats: ${Object.entries(renames)
        .map(([from, to]) => `${from} -> ${to} (${chats[from] ?? 0})`)
        .join(", ")}`,
    );
  } else {
    fs.copyFileSync(file, path.join(backup, "config.json"));
    const reload = () => paseo(host, release, at.home, ["daemon", "reload"]);
    try {
      write();
      reload();
      await verifyLive(host, at, release);
    } catch (error) {
      log(`ROLLING BACK: ${error.message}`);
      fs.copyFileSync(path.join(backup, "config.json"), file);
      reload();
      throw error;
    }
  }
  record(at, {
    backup,
    providers: { hashes: hashEach(wanted), renamed: digest(request.renames ?? {}) },
  });
  return `providers ${Object.keys(wanted).join(", ")}`;
}

/** The work runs detached: it must outlive the SSH connection and the daemon it replaces. */
function startJob(request) {
  const at = layout(request.host);
  if (lockOwner(at) !== null) throw new Error("another deploy is running on this machine");
  const job = `${Date.now()}-${process.pid}`;
  const dir = path.join(at.jobs, job);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(path.join(dir, "request.json"), request);
  const log = fs.openSync(path.join(dir, "log"), "a");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--job", dir], {
    cwd: os.homedir(),
    detached: true,
    stdio: ["ignore", log, log],
  });
  child.unref();
  return { job };
}

async function runJob(dir) {
  const request = readJson(path.join(dir, "request.json"));
  // It can hold provider keys.
  fs.rmSync(path.join(dir, "request.json"));
  const at = layout(request.host);
  const log = (line) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
  let result;
  try {
    takeLock(at);
    try {
      const work = { rollback, deploy, providers: syncProviders }[request.action];
      result = { ok: true, message: await work(request, log) };
    } finally {
      fs.rmSync(at.lock, { force: true });
    }
  } catch (error) {
    result = { ok: false, message: error.message };
  }
  writeJson(path.join(dir, "result.json"), result);
}

function readJob({ host, job, offset = 0 }) {
  const dir = path.join(layout(host).jobs, path.basename(job));
  const log = fs.readFileSync(path.join(dir, "log"));
  return {
    log: log.subarray(offset).toString("utf8"),
    offset: log.length,
    result: readJson(path.join(dir, "result.json"), null),
  };
}

const actions = {
  inspect,
  deploy: startJob,
  rollback: startJob,
  "providers.compare": comparePlan,
  providers: startJob,
  job: readJob,
};

async function main() {
  if (process.argv[2] === "--job") return runJob(process.argv[3]);
  const request = JSON.parse(fs.readFileSync(0, "utf8"));
  try {
    console.log(JSON.stringify({ answer: await actions[request.action](request) }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
