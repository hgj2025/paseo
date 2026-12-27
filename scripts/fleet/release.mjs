// Builds this checkout once and rolls it out to your own machines, one after another.
// See docs/fleet-release.md.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isMainModule } from "../is-main-module.mjs";
import { contentHash, fileHash, planHost, shippedFiles } from "./host.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PLUGIN_SOURCE = "bots";
// What ends up inside the daemon's packages. Changes elsewhere don't need a new daemon.
const DAEMON_SOURCES = [
  "packages/highlight",
  "packages/relay",
  "packages/protocol",
  "packages/client",
  "packages/plugin",
  "packages/server",
  "packages/cli",
  "packages/app",
  "skills",
  "patches",
  "package-lock.json",
];
const STORE = path.join(os.homedir(), ".local/share/paseo-release");
const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const git = (...args) => execFileSync("git", args, { cwd: REPO, encoding: "utf8" }).trim();

export function loadConfig(file) {
  if (!fs.existsSync(file))
    throw new Error(`No host list at ${file}. docs/fleet-release.md shows the format.`);
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  const seen = new Set();
  const hosts = config.hosts.map((host) => {
    if (!/^[\w.-]+$/.test(host.name)) throw new Error(`Bad host name: ${host.name}`);
    if (seen.has(host.name)) throw new Error(`Host listed twice: ${host.name}`);
    seen.add(host.name);
    if (!["launchd", "systemd"].includes(host.service?.type) || !host.service.name)
      throw new Error(`${host.name}: service needs a type (launchd or systemd) and a name`);
    if (!/^[~\w./@-]+$/.test(host.node ?? "")) throw new Error(`${host.name}: bad node path`);
    return {
      root: "~/.local/share/paseo-private",
      home: "~/.paseo",
      port: 6767,
      plugin: "paseo-bots",
      ...host,
    };
  });
  return { ...config, hosts };
}

export function pickHosts(hosts, names) {
  for (const name of names)
    if (!hosts.some((host) => host.name === name)) throw new Error(`Unknown host: ${name}`);
  return names.length === 0 ? hosts : hosts.filter((host) => names.includes(host.name));
}

const shellPath = (value) => value.replace(/^~(?=\/|$)/, '"$HOME"');

function start(target, script, options = {}) {
  const [command, args] = target ? ["ssh", [...SSH, target, script]] : ["/bin/sh", ["-c", script]];
  return spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], ...options });
}
function finish(child, label) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} failed (${code})`));
    });
  });
}
async function send(target, script, input) {
  const child = start(target, script);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  await finish(child, target ?? "local");
  return output;
}

/** Streams a directory's files into a directory on the target. */
async function upload(source, target, destination) {
  // macOS tar would add its own metadata, which other systems warn about for every file.
  const plain = process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : [];
  const tar = spawn("tar", [...plain, "-cf", "-", "-C", source, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const to = shellPath(destination);
  const receive = start(target, `mkdir -p ${to} && tar -xf - -C ${to}`);
  tar.stdout.pipe(receive.stdin);
  receive.stdin.on("error", () => {});
  await Promise.all([finish(tar, "packing"), finish(receive, `upload to ${target ?? "local"}`)]);
}

const toolsOf = (host) => `${host.root}/release-tool`;
async function installTool(host) {
  const to = shellPath(toolsOf(host));
  const tool = fs.readFileSync(path.join(REPO, "scripts/fleet/host.mjs"));
  // Replaced by rename: a deploy that is already running keeps the file it started from.
  await send(
    host.ssh,
    `mkdir -p ${to} && cat > ${to}/host.mjs.$$ && mv ${to}/host.mjs.$$ ${to}/host.mjs`,
    tool,
  );
}
async function ask(host, request) {
  const output = await send(
    host.ssh,
    `${shellPath(host.node)} ${shellPath(toolsOf(host))}/host.mjs`,
    JSON.stringify({ ...request, host }),
  );
  // Login scripts on the target may print first; the answer is the last line.
  const { answer, error } = JSON.parse(output.trim().split("\n").at(-1));
  if (error) throw new Error(error);
  return answer;
}
async function inspectHost(host) {
  await installTool(host);
  return ask(host, { action: "inspect" });
}

export function daemonId(version, commit) {
  return `${version}-${commit.slice(0, 9)}`;
}
function sourceState() {
  const commit = git("rev-parse", "HEAD");
  const { version } = JSON.parse(git("show", "HEAD:package.json"));
  return {
    commit,
    version,
    id: daemonId(version, git("log", "-1", "--format=%H", "--", ...DAEMON_SOURCES)),
  };
}
function requireCommitted(paths) {
  const dirty = git("status", "--porcelain", "--", ...paths);
  if (dirty) throw new Error(`Commit these first:\n${dirty}`);
}

const BUILD_DAEMON = `
cd "$work/src"
git init -q .
export npm_config_audit=false npm_config_fund=false ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 CI=1
export NODE_OPTIONS=--max-old-space-size=6144
npm ci --loglevel=error
npm run build:server:clean
npm run build:daemon-web-ui
mkdir -p "$work/out"
for p in protocol relay highlight plugin client server cli; do
  npm pack --silent --ignore-scripts --pack-destination "$work/out" -w "packages/$p"
done
`;
// Checked outside the repository, the way a host loads it. Its dependencies are kept between runs.
const CHECK_PLUGIN = `
cd "$work/plugin"
installed="$cache/plugin-$(cksum < npm-shrinkwrap.json | tr ' ' -)"
if [ ! -d "$installed/node_modules" ]; then
  npm ci --no-audit --no-fund --loglevel=error
  mkdir -p "$installed"
  mv node_modules "$installed/node_modules"
fi
ln -s "$installed/node_modules" node_modules
npm run typecheck & types=$!
npm test & tests=$!
wait $types
wait $tests
`;

async function runOnBuilder(builder, scratch, { daemon, out }) {
  const cache = builder.dir ?? "~/.cache/paseo-release";
  const work = `${cache}/${process.pid}-${Date.now()}`;
  const target = builder.ssh;
  await upload(scratch, target, work);
  const script = [
    "set -euo pipefail",
    `cache=${shellPath(cache)}`,
    `work=${shellPath(work)}`,
    CHECK_PLUGIN,
    daemon ? BUILD_DAEMON : "",
  ].join("\n");
  const log = path.join(STORE, "logs", `${Date.now()}-build.log`);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const output = fs.openSync(log, "w");
  console.log(
    `Checking${daemon ? " and building" : ""} on ${target ?? "this machine"}; log: ${log}`,
  );
  try {
    // "bash -l" picks up the builder's usual Node setup.
    const child = start(target, "exec bash -l -s", { stdio: ["pipe", output, output] });
    child.stdin.end(script);
    await finish(child, "build").catch((error) => {
      throw new Error(`${error.message}\n${fs.readFileSync(log, "utf8").slice(-3000)}`, {
        cause: error,
      });
    });
    if (daemon) {
      fs.mkdirSync(out, { recursive: true });
      const packed = start(target, `tar -cf - -C ${shellPath(work)}/out .`);
      const untar = spawn("tar", ["-xf", "-", "-C", out], {
        stdio: ["pipe", "inherit", "inherit"],
      });
      packed.stdout.pipe(untar.stdin);
      await Promise.all([finish(packed, "download"), finish(untar, "unpacking")]);
    }
  } finally {
    fs.closeSync(output);
    await send(target, `rm -rf ${shellPath(work)}`, "").catch(() => {});
  }
}

function exportCommit(commit, to, paths = []) {
  fs.mkdirSync(to, { recursive: true });
  const tar = `${to}.tar`;
  execFileSync("git", ["archive", "-o", tar, commit, ...paths], { cwd: REPO });
  execFileSync("tar", ["-xf", tar, "-C", to]);
  fs.rmSync(tar);
}
function copyPlugin(from, to) {
  for (const file of shippedFiles(from)) {
    fs.mkdirSync(path.dirname(path.join(to, file)), { recursive: true });
    fs.copyFileSync(path.join(from, file), path.join(to, file));
  }
}

/** Returns the directory of a finished, checked artifact, building only what isn't built yet. */
async function build(config, options) {
  const { commit, version, id } = sourceState();
  const daemon = !options["plugin-only"];
  if (daemon) requireCommitted(DAEMON_SOURCES);
  if (!options["working-tree"]) requireCommitted([PLUGIN_SOURCE]);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-release-"));
  try {
    const plugin = path.join(scratch, "plugin");
    if (options["working-tree"]) {
      copyPlugin(path.join(REPO, PLUGIN_SOURCE), plugin);
    } else {
      const exported = path.join(scratch, "exported");
      exportCommit(commit, exported, [PLUGIN_SOURCE]);
      copyPlugin(path.join(exported, PLUGIN_SOURCE), plugin);
      fs.rmSync(exported, { recursive: true });
    }
    const hash = contentHash(plugin);
    const artifact = path.join(STORE, "artifacts", daemon ? `${id}+${hash}` : `plugin-${hash}`);
    if (fs.existsSync(path.join(artifact, "manifest.json"))) {
      console.log(`Already built: ${artifact}`);
      return artifact;
    }
    const tarballs = path.join(STORE, "tarballs", id);
    const buildDaemon = daemon && !fs.existsSync(path.join(tarballs, "done"));
    if (buildDaemon) {
      fs.rmSync(tarballs, { recursive: true, force: true });
      exportCommit(commit, path.join(scratch, "src"));
    }
    await runOnBuilder(config.builder ?? {}, scratch, { daemon: buildDaemon, out: tarballs });
    if (buildDaemon) fs.writeFileSync(path.join(tarballs, "done"), "");
    fs.rmSync(artifact, { recursive: true, force: true });
    copyPlugin(plugin, path.join(artifact, "plugin"));
    const manifest = {
      commit,
      uncommittedPlugin: Boolean(options["working-tree"]),
      plugin: { hash },
    };
    if (daemon) {
      fs.cpSync(tarballs, path.join(artifact, "tarballs"), { recursive: true });
      manifest.daemon = { id, version, packages: describeTarballs(tarballs, version) };
    }
    // Written last: an artifact without a manifest is an unfinished one.
    fs.writeFileSync(path.join(artifact, "manifest.json"), JSON.stringify(manifest, null, 2));
    return artifact;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function describeTarballs(dir, version) {
  const packages = {};
  for (const file of fs.readdirSync(dir)) {
    const name = /^getpaseo-([a-z]+)-(.+)\.tgz$/.exec(file);
    if (!name) continue;
    if (name[2] !== version) throw new Error(`${file} is not version ${version}`);
    packages[name[1]] = { file, sha256: fileHash(path.join(dir, file)) };
  }
  if (Object.keys(packages).length !== 7) throw new Error("The build is missing packages");
  return packages;
}

async function follow(host, job) {
  let offset = 0;
  let failures = 0;
  for (;;) {
    let update;
    try {
      update = await ask(host, { action: "job", job, offset });
      failures = 0;
    } catch (error) {
      // The work goes on without us, so a dropped connection is not a failed deploy.
      failures += 1;
      if (failures > 20)
        throw new Error(`lost contact; the deploy may still be running (${job})`, { cause: error });
      await sleep(5000);
      continue;
    }
    offset = update.offset;
    for (const line of update.log.split("\n").filter(Boolean))
      console.log(`  [${host.name}] ${line}`);
    if (update.result) {
      if (!update.result.ok) throw new Error(update.result.message);
      return update.result.message;
    }
    await sleep(2000);
  }
}

async function runOnHost(host, request) {
  const { job } = await ask(host, request);
  console.log(`✓ ${host.name}: ${await follow(host, job)}`);
}

async function deploy(hosts, artifact, options) {
  const manifest = JSON.parse(fs.readFileSync(path.join(artifact, "manifest.json"), "utf8"));
  for (const host of hosts) {
    // One at a time, in list order: the first failure stops the rest.
    const now = await inspectHost(host);
    const plan = planHost(manifest, now, options);
    if (!plan.daemon && !plan.plugin) {
      console.log(`✓ ${host.name}: already up to date`);
      continue;
    }
    const remote = `${host.root}/staging/incoming/${path.basename(artifact)}`;
    console.log(
      `→ ${host.name}: ${[plan.daemon && "Paseo (restart)", plan.plugin && "plugin"].filter(Boolean).join(" + ")}`,
    );
    await upload(artifact, host.ssh, remote);
    await runOnHost(host, {
      action: "deploy",
      artifact: remote,
      force: options.force,
      waitMinutes: Number(options.wait),
      closeTerminals: options["close-terminals"],
    });
  }
}

/** One machine's provider list: the shared entries, its own differences, and keys filled in. */
export function providersFor(shared, keys, name) {
  const own = shared.hosts?.[name] ?? {};
  const providers = {};
  for (const [id, entry] of Object.entries(shared.providers)) {
    const { env: ownEnv, ...rest } = own.providers?.[id] ?? {};
    const merged = { ...entry, ...rest };
    if (merged.enabled === false) {
      // Not used here, so its key doesn't go here either.
      delete merged.env;
      providers[id] = merged;
      continue;
    }
    // null leaves a value out: the machine's own Claude folder supplies it.
    const values = Object.entries({ ...entry.env, ...ownEnv }).filter(
      ([, value]) => value !== null,
    );
    const env = values.map(([key, value]) => {
      if (!value.startsWith("$")) return [key, value];
      if (!keys[value.slice(1)]) throw new Error(`${name}: no key ${value} for ${id}`);
      return [key, keys[value.slice(1)]];
    });
    providers[id] = { ...merged, ...(env.length && { env: Object.fromEntries(env) }) };
  }
  return { providers, renames: own.renames ?? {} };
}

async function syncProviders(hosts, configFile, options) {
  const folder = path.dirname(configFile);
  const read = (name) => JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"));
  if (fs.statSync(path.join(folder, "keys.json")).mode & 0o077)
    throw new Error("keys.json can be read by others; run chmod 600 on it");
  const [shared, keys] = [read("providers.json"), read("keys.json")];
  for (const host of hosts) {
    const wanted = providersFor(shared, keys, host.name);
    await installTool(host);
    const plan = await ask(host, { action: "providers.compare", ...wanted });
    const renames = Object.entries(plan.renames);
    if (!plan.changes.length && !renames.length) {
      console.log(`✓ ${host.name}: the same`);
      continue;
    }
    console.log(`→ ${host.name}:${plan.editedHere ? " (edited there since the last sync)" : ""}`);
    for (const change of plan.changes) console.log(`    ${change}`);
    for (const [from, to] of renames)
      console.log(`    rename ${from} -> ${to}, with its ${plan.chats[from] ?? 0} chats (restart)`);
    if (!options.apply) continue;
    await runOnHost(host, {
      action: "providers",
      ...wanted,
      rename: options.rename,
      force: options.force,
      waitMinutes: Number(options.wait),
      closeTerminals: options["close-terminals"],
    });
  }
}

async function status(hosts) {
  const { id } = sourceState();
  const hash = contentHash(path.join(REPO, PLUGIN_SOURCE));
  console.log(`checkout: Paseo ${id}, plugin ${hash}`);
  const answers = await Promise.allSettled(hosts.map(inspectHost));
  answers.forEach((entry, index) => {
    const { name } = hosts[index];
    if (entry.status === "rejected")
      return console.log(`${name}: unreachable (${entry.reason.message})`);
    const now = entry.value;
    const mark = (same) => (same ? "current" : "differs");
    console.log(
      `${name}: ${now.healthy ? "healthy" : "NOT ANSWERING"}; Paseo ${now.release} (${mark(now.release === id)}); plugin ${now.pluginHash} (${mark(now.pluginHash === hash)}, ${now.pluginStatus ?? "unknown"}); working agents ${now.busy ?? "?"}; terminals ${now.terminals ?? "?"}${now.restartClosesTerminals ? " (a restart closes them)" : ""}${now.deploying ? "; DEPLOYING" : ""}`,
    );
  });
}

const USAGE = `Usage: npm run fleet -- <command> [hosts...]

  status              what each machine runs, compared with this checkout
  ship                check, build and roll out, then sync model providers; machines in list
                      order, stop at the first failure
  build               check and build only
  providers           compare model providers with providers.json; --apply writes them
  rollback <host>     undo the last plugin release (--daemon: the last Paseo release)

  --plugin-only       leave Paseo itself alone (no restart)
  --working-tree      ship the plugin as it is on disk, committed or not
  --wait <minutes>    how long to wait for working agents before a restart (default 30)
  --close-terminals   allow a restart that closes open terminals
  --rename            with providers --apply: allow id changes, which restart Paseo
  --force             overwrite plugin or provider edits made on the machine
  --config <file>     host list (default ~/.config/paseo-release/hosts.json)`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "plugin-only": { type: "boolean", default: false },
      "working-tree": { type: "boolean", default: false },
      "close-terminals": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      rename: { type: "boolean", default: false },
      daemon: { type: "boolean", default: false },
      wait: { type: "string", default: "30" },
      config: {
        type: "string",
        default: path.join(os.homedir(), ".config/paseo-release/hosts.json"),
      },
    },
  });
  const [command, ...names] = positionals;
  if (!["status", "ship", "build", "providers", "rollback"].includes(command))
    return console.log(USAGE);
  if (!(Number(values.wait) >= 0)) throw new Error("--wait needs a number of minutes");
  const config = loadConfig(values.config);
  const hosts = pickHosts(config.hosts, names);
  if (command === "status") return status(hosts);
  if (command === "providers") return syncProviders(hosts, values.config, values);
  if (command === "build") return console.log(await build(config, values));
  if (command === "ship") {
    await deploy(hosts, await build(config, values), values);
    // A machine without the shared list keeps the providers it has.
    if (!fs.existsSync(path.join(path.dirname(values.config), "providers.json"))) return;
    console.log("Model providers:");
    return syncProviders(hosts, values.config, { ...values, apply: true });
  }
  if (names.length !== 1) throw new Error("Name exactly one machine to roll back");
  await inspectHost(hosts[0]);
  await runOnHost(hosts[0], {
    action: "rollback",
    part: values.daemon ? "daemon" : "plugin",
    waitMinutes: Number(values.wait),
    closeTerminals: values["close-terminals"],
  });
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    console.error(`✗ ${error.message}`);
    process.exitCode = 1;
  });
}
