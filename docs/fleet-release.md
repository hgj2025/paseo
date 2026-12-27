# Fleet release

`npm run fleet` rolls this checkout out to machines you own: Paseo itself (the npm packages, including the bundled web UI) and the Bots plugin. It does not publish anything; for public releases see [release.md](release.md). It does not replace the desktop app either: a change in `packages/app` reaches browsers through the daemon, and Paseo.app only through `npm run build:desktop`.

```bash
npm run fleet -- status                      # what each machine runs, compared with this checkout
npm run fleet -- ship                        # check, build, roll out everywhere, then sync model providers
npm run fleet -- ship sg --plugin-only       # one machine, no restart
npm run fleet -- rollback sg                 # undo the last plugin release (--daemon: the last Paseo release)
```

## Host list

The list stays outside the repository, in `~/.config/paseo-release/hosts.json`, because it names private machines.

```json
{
  "builder": { "ssh": "build-box" },
  "hosts": [
    {
      "name": "cloud",
      "ssh": "me@cloud",
      "node": "/usr/bin/node",
      "service": { "type": "systemd", "name": "paseo" }
    },
    {
      "name": "laptop",
      "node": "/opt/homebrew/bin/node",
      "service": { "type": "launchd", "name": "local.paseo" }
    }
  ]
}
```

- The order is the rollout order. The first failure stops the rest, so list the machine you can best afford to break first.
- Leave out `ssh` for the machine you run the command on.
- `root` (default `~/.local/share/paseo-private`), `home`, `port` and `plugin` can be overridden per host.
- The machine must already run Paseo from `<root>/current` as a user service, with the plugin configured as a directory source at `<root>/plugins/<plugin>`. The tool upgrades; it does not set up a new machine.

## Rules it enforces

- **Paseo restarts only when its own sources changed.** Its version is the last commit that touched them. A plugin change is a reload.
- **Paseo is built from a commit.** `--working-tree` applies to the plugin only.
- **The plugin's typecheck and tests pass on the builder before anything is uploaded.**
- **New code starts on a spare port first**, on the target machine, with an empty home. Never use a copy of the real home for this: its bots and schedules would run twice.
- **A restart waits for working agents** (`--wait`, 30 minutes by default) and gives up without changing anything. An agent on that machine can't ship to it with a restart: it would wait for itself.
- **A restart refuses to close open terminals.** Under systemd, `KillMode=control-group` kills the terminal worker along with the daemon. Set `KillMode=process` on the unit, or pass `--close-terminals`.
- **A plugin edited on the machine is not overwritten** unless you pass `--force`. This needs one earlier release by this tool to compare with.
- **A failed release puts the old one back**, including the daemon's data, which is copied while the daemon is stopped.

`rollback` restores code only. What bots and agents wrote since the release stays, so an old daemon has to be able to read it; the copy from before the release is under `<root>/backups`.

The work runs detached on the target, so a dropped connection or closed laptop does not interrupt it. Logs are in `<root>/jobs`, build logs in `~/.local/share/paseo-release/logs`. Old releases and backups are never deleted automatically.

## Model providers

`providers.json`, next to the host list, holds the providers every machine should have. A value starting with `$` is looked up in `keys.json`, which must be mode 0600. `hosts.<name>` holds what differs on one machine: `providers` overrides fields, a `null` environment value leaves it to that machine's Claude folder, and a disabled provider is written without its environment, so its key is not copied.

`ship` syncs the list after the rollout. To handle it alone:

- `npm run fleet -- providers` lists the differences by field name.
- `--apply` writes them and reloads without a restart. Providers outside the list are left alone.
- `renames` moves chats and bots to a provider's new id. It edits the database, so it needs `--rename` and a restart. Never point an existing id at another service without it: old chats would be sent there.

Scripts that name a provider are not covered; change them in the same sitting.
