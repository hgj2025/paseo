import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  contentHash,
  digest,
  editedSince,
  fileHash,
  planHost,
  providerChanges,
  releasePackageJson,
  renameProviders,
} from "./host.mjs";
import { describeTarballs, loadConfig, pickHosts, providersFor } from "./release.mjs";

const HOST_TOOL = fileURLToPath(new URL("./host.mjs", import.meta.url));
const NAMES = ["cli", "server", "client", "protocol", "plugin", "relay", "highlight"];

// Stands in for the paseo CLI: serves health, records what it was asked, and can be a broken build.
const FAKE_CLI = `
const fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const args = process.argv.slice(2), home = args[args.indexOf("--home") + 1];
const command = args.filter((arg) => !arg.startsWith("--")).slice(0, 2).join(" ");
const config = JSON.parse(fs.readFileSync(path.join(home, "config.json")));
const pidFile = path.join(home, "pid"), real = !home.includes("paseo-smoke-");
const broken = BROKEN && real;
if (command === "daemon run") {
  fs.writeFileSync(path.join(home, "paseo.db"), VERSION);
  if (broken) process.exit(1);
  fs.writeFileSync(pidFile, String(process.pid));
  http.createServer((_, res) => res.end("ok")).listen(Number(config.daemon.listen.split(":")[1]), "127.0.0.1");
  process.on("SIGTERM", () => process.exit(0));
} else if (command === "daemon stop") {
  process.kill(Number(fs.readFileSync(pidFile)), "SIGTERM");
} else if (command.startsWith("plugin ls")) {
  const bad = fs.existsSync(path.join(config.plugins.bots.path, real ? "bad-live" : "bad"));
  console.log(JSON.stringify([{ id: "bots", status: bad ? "failed" : "running" }]));
} else if (command.startsWith("terminal ls")) {
  console.log(fs.existsSync(path.join(home, "terminals")) ? "[{}]" : "[]");
} else if (command.startsWith("ls")) {
  console.log(fs.existsSync(path.join(home, "busy")) ? '[{"status":"running"}]' : "[]");
}
`;
const FAKE_SYSTEMCTL = `#!/bin/sh
case "$2" in
  show) echo control-group ;;
  start) "$FAKE_NODE" "$FAKE_ROOT/current/node_modules/@getpaseo/cli/bin/paseo" daemon run --home "$FAKE_HOME" >/dev/null 2>&1 & ;;
esac
exit 0
`;

function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}
function writeRelease(root, id, { broken = false } = {}) {
  const dir = path.join(root, "releases", id);
  const cli = FAKE_CLI.replace("BROKEN", String(broken)).replace("VERSION", JSON.stringify(id));
  write(path.join(dir, "node_modules/@getpaseo/cli/bin/paseo"), cli);
  write(path.join(dir, "local-build.json"), "{}");
}
const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function machine(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-test-")));
  const [root, home, bin] = ["root", "home", "bin"].map((name) => path.join(base, name));
  const port = await freePort();
  const host = {
    name: "test",
    root,
    home,
    port,
    plugin: "bots",
    pluginWaitSeconds: 3,
    startWaitSeconds: 10,
    node: process.execPath,
    service: { type: "systemd", name: "paseo" },
  };
  writeRelease(root, "1.0.0-old");
  fs.symlinkSync(path.join(root, "releases/1.0.0-old"), path.join(root, "current"));
  write(path.join(root, "plugins/bots/index.js"), "old");
  write(
    path.join(home, "config.json"),
    JSON.stringify({
      daemon: { listen: `127.0.0.1:${port}` },
      plugins: { bots: { path: path.join(root, "plugins/bots") } },
    }),
  );
  write(path.join(bin, "systemctl"), FAKE_SYSTEMCTL, 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_NODE: process.execPath,
    FAKE_ROOT: root,
    FAKE_HOME: home,
  };
  const call = (request) => {
    const { stdout, stderr } = spawnSync(process.execPath, [HOST_TOOL], {
      env,
      encoding: "utf8",
      input: JSON.stringify({ ...request, host }),
    });
    assert.ok(stdout, stderr);
    return JSON.parse(stdout);
  };
  const run = async (request) => {
    const { answer, error } = call({ waitMinutes: 0, ...request });
    assert.equal(error, undefined);
    for (;;) {
      const { answer: update } = call({ action: "job", job: answer.job });
      if (update.result) return { ...update.result, log: update.log };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };
  spawnSync("systemctl", ["--user", "start", "paseo"], { env });
  for (let tries = 0; !call({ action: "inspect" }).answer.healthy; tries += 1)
    assert.ok(tries < 50);
  t.after(() => {
    try {
      process.kill(Number(fs.readFileSync(path.join(home, "pid"), "utf8")), "SIGKILL");
    } catch {
      // Already gone.
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const artifact = ({ daemon, files }) => {
    const dir = fs.mkdtempSync(path.join(base, "artifact-"));
    for (const [name, text] of Object.entries(files)) write(path.join(dir, "plugin", name), text);
    const manifest = { commit: "abc", plugin: { hash: contentHash(path.join(dir, "plugin")) } };
    if (daemon) manifest.daemon = { id: daemon, version: "1.0.0", packages: {} };
    write(path.join(dir, "manifest.json"), JSON.stringify(manifest));
    return dir;
  };
  return {
    root,
    home,
    run,
    artifact,
    inspect: () => call({ action: "inspect" }).answer,
    livePlugin: () => fs.readFileSync(path.join(root, "plugins/bots/index.js"), "utf8"),
  };
}

describe("on a machine", { concurrency: true }, () => {
  test("a plugin release leaves the daemon running and can be undone", async (t) => {
    const box = await machine(t);
    const pid = fs.readFileSync(path.join(box.home, "pid"), "utf8");
    const deployed = await box.run({
      action: "deploy",
      artifact: box.artifact({ files: { "index.js": "new" } }),
    });
    assert.equal(deployed.ok, true, deployed.message);
    assert.equal(box.livePlugin(), "new");
    const undone = await box.run({ action: "rollback", part: "plugin" });
    assert.equal(undone.ok, true, undone.message);
    assert.equal(box.livePlugin(), "old");
    assert.equal(fs.readFileSync(path.join(box.home, "pid"), "utf8"), pid);
  });

  test("a plugin that fails its smoke test never goes live", async (t) => {
    const box = await machine(t);
    const result = await box.run({
      action: "deploy",
      artifact: box.artifact({ files: { "index.js": "new", bad: "" } }),
    });
    assert.match(result.message, /smoke test: the plugin is failed/);
    assert.equal(box.livePlugin(), "old");
  });

  test("a plugin that only fails once live is put back", async (t) => {
    const box = await machine(t);
    const result = await box.run({
      action: "deploy",
      artifact: box.artifact({ files: { "index.js": "new", "bad-live": "" } }),
    });
    assert.match(result.message, /put the old plugin back/);
    assert.equal(box.livePlugin(), "old");
    assert.equal(box.inspect().pluginStatus, "running");
  });

  test("a daemon that fails once live is put back together with its data and plugin", async (t) => {
    const box = await machine(t);
    writeRelease(box.root, "1.0.0-new", { broken: true });
    const result = await box.run({
      action: "deploy",
      artifact: box.artifact({ daemon: "1.0.0-new", files: { "index.js": "new" } }),
    });
    assert.match(result.message, /put back 1\.0\.0-old/);
    const now = box.inspect();
    assert.equal(now.healthy, true);
    assert.equal(now.release, "1.0.0-old");
    assert.equal(box.livePlugin(), "old");
    assert.equal(fs.readFileSync(path.join(box.home, "paseo.db"), "utf8"), "1.0.0-old");
  });

  test("a daemon release restarts only an idle machine without terminals at risk", async (t) => {
    const box = await machine(t);
    writeRelease(box.root, "1.0.0-new");
    const request = () => ({
      action: "deploy",
      artifact: box.artifact({ daemon: "1.0.0-new", files: { "index.js": "old" } }),
    });
    write(path.join(box.home, "busy"), "");
    assert.match((await box.run(request())).message, /still busy/);
    fs.rmSync(path.join(box.home, "busy"));
    write(path.join(box.home, "terminals"), "");
    assert.match((await box.run(request())).message, /terminals would be closed/);
    assert.equal(box.inspect().release, "1.0.0-old");
    fs.rmSync(path.join(box.home, "terminals"));
    const result = await box.run(request());
    assert.equal(result.ok, true, result.message);
    assert.equal(box.inspect().release, "1.0.0-new");
    const undone = await box.run({ action: "rollback", part: "daemon" });
    assert.equal(undone.ok, true, undone.message);
    assert.equal(box.inspect().release, "1.0.0-old");
  });
});

test("plugin edits made on a machine are not overwritten silently", () => {
  const manifest = { plugin: { hash: "new" } };
  const edited = { release: "r", pluginHash: "edited", state: { plugin: { hash: "released" } } };
  assert.throws(() => planHost(manifest, edited), /edited on this machine/);
  assert.deepEqual(planHost(manifest, edited, { force: true }), { daemon: false, plugin: true });
  assert.deepEqual(planHost(manifest, { ...edited, pluginHash: "new" }), {
    daemon: false,
    plugin: false,
  });
});

test("the host list is validated and keeps its order", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hosts.json");
  const entry = { node: "/usr/bin/node", service: { type: "systemd", name: "paseo" } };
  const save = (...hosts) => write(file, JSON.stringify({ hosts }));
  save({ name: "a", ...entry }, { name: "b", ...entry });
  const { hosts } = loadConfig(file);
  assert.deepEqual(
    pickHosts(hosts, ["b", "a"]).map((host) => host.name),
    ["a", "b"],
  );
  assert.throws(() => pickHosts(hosts, ["c"]), /Unknown host/);
  save({ name: "a", ...entry, node: "node; rm" });
  assert.throws(() => loadConfig(file), /bad node path/);
});

test("a release is made only of our own tarballs, all of one version", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-tarballs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of NAMES) write(path.join(dir, `getpaseo-${name}-1.2.3.tgz`), name);
  const packages = describeTarballs(dir, "1.2.3");
  assert.deepEqual(Object.keys(packages).sort(), [...NAMES].sort());
  assert.equal(packages.cli.sha256, fileHash(path.join(dir, "getpaseo-cli-1.2.3.tgz")));
  assert.throws(() => describeTarballs(dir, "1.2.4"), /not version/);
  const files = Object.fromEntries(NAMES.map((name) => [name, `/t/${name}.tgz`]));
  const json = releasePackageJson(files);
  assert.equal(json.dependencies["@getpaseo/relay"], "file:/t/relay.tgz");
  assert.equal(json.overrides["@getpaseo/relay"], "$@getpaseo/relay");
});

test("each machine gets the shared providers, its own differences, and only the keys it uses", () => {
  const shared = {
    providers: {
      a: { label: "A", env: { TOKEN: "$A", URL: "u" } },
      b: { label: "B", env: { TOKEN: "$B" } },
    },
    hosts: {
      home: {
        providers: { a: { env: { TOKEN: null } }, b: { enabled: false } },
        renames: { x: "a" },
      },
    },
  };
  const keys = { A: "ka", B: "kb" };
  assert.deepEqual(providersFor(shared, keys, "sg").providers.b.env, { TOKEN: "kb" });
  const home = providersFor(shared, keys, "home");
  assert.deepEqual(home.providers.a.env, { URL: "u" });
  assert.deepEqual(home.providers.b, { label: "B", enabled: false });
  assert.deepEqual(home.renames, { x: "a" });
  assert.ok(!/ka|kb/.test(JSON.stringify(home)));
  assert.throws(() => providersFor(shared, {}, "sg"), /no key \$A/);
});

test("provider differences are named without their values", () => {
  const changes = providerChanges(
    { a: { label: "A", env: { TOKEN: "new-secret", SAME: "1" } }, b: {} },
    { a: { env: { SAME: "1", TOKEN: "old-secret" }, label: "Old" }, c: {} },
  );
  assert.deepEqual(changes, ["a: env TOKEN", "a: label", "b: new"]);
  assert.deepEqual(providerChanges({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } }), []);
});

test("chats and bots follow their provider when ids trade places", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-rename-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(home, "paseo.db");
  let db = new DatabaseSync(file);
  db.exec(`create table agents (id text primary key, provider text, record_json text);
    create table agent_provider_sessions (agent_id text, provider text, session_id text, is_current integer, primary key (agent_id, provider, session_id, is_current));`);
  for (const [id, provider] of [
    ["1", "claude"],
    ["2", "oracle"],
    ["3", "codex"],
  ]) {
    const record = { provider, title: "claude", persistence: { metadata: { provider } } };
    db.prepare("insert into agents values (?, ?, ?)").run(id, provider, JSON.stringify(record));
    db.prepare("insert into agent_provider_sessions values (?, ?, 's', 1)").run(id, provider);
  }
  db.close();
  const settings = path.join(home, "plugin-settings/bots/bots.json");
  write(settings, JSON.stringify({ values: { bots: [{ name: "claude", provider: "oracle" }] } }));
  await renameProviders(home, "bots", { claude: "ark", oracle: "claude" });
  db = new DatabaseSync(file);
  const agents = db.prepare("select provider, record_json from agents order by id").all();
  assert.deepEqual(
    agents.map((row) => row.provider),
    ["ark", "claude", "codex"],
  );
  assert.deepEqual(JSON.parse(agents[0].record_json), {
    provider: "ark",
    title: "claude",
    persistence: { metadata: { provider: "ark" } },
  });
  const sessions = db
    .prepare("select provider from agent_provider_sessions order by agent_id")
    .all();
  assert.deepEqual(
    sessions.map((row) => row.provider),
    ["ark", "claude", "codex"],
  );
  db.close();
  const { values } = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.deepEqual(values.bots, [{ name: "claude", provider: "claude" }]);
});

test("a provider that is new to the list is not an edit made on the machine", () => {
  const hashes = { a: digest({ label: "A" }) };
  assert.equal(editedSince(undefined, { a: {} }), false);
  assert.equal(editedSince(hashes, { a: { label: "A" }, b: { label: "B" } }), false);
  assert.equal(editedSince(hashes, { a: { label: "changed" } }), true);
  assert.equal(editedSince(hashes, {}), true);
});
