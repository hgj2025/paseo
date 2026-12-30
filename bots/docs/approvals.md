# Approvals

Bots answers a bot's permission requests for you unless they delete outside the bot's workspace, release something, or can't be read. Other writes outside the workspace go through unless you turn on the switch below.

## The workspace

| Chat           | Workspace                                                                                                                   | Also editable, never deleted or copied over                     |
| -------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Worker         | Its git worktree and the temp folders                                                                                        | Memory notes                                                    |
| Main chat      | The chat's folder, the bot's working folder, its repositories and the temp folders                                          | Plugin data, the worktrees folder, memory notes                 |
| Routine or bot-started chat | The folder it runs in                                                                                          | —                                                               |

Channel chats, where people message the bot from outside, are left to you whatever they do.

A worker never changes its project's own checkout: a write there that would otherwise go through asks as `unclear`.

Memory notes are `MEMORY.md` and `memory/` in a bot's folder, any `memory-*.md` directly in it, and an agent's `projects/<project>/memory/` folder.

Inside the workspace nothing is asked: `rm -rf`, overwrites, `git reset --hard`, `git clean`. A workspace root itself can be written to but not deleted.

A path counts as inside only when it provably lands there. Symlinks are resolved, `~` is the home folder (in `D=~/x` too, as bash expands it; a `~/x` that's left as it is counts as unknown, never as a folder named `~`), globs are expanded against the disk (one that matches nothing counts as unknown), and a variable or `$(…)` this can't work out counts as outside. `for f in a b` loops, plain assignments, `${v%%pat}`-style trims, `sys.argv`, and `$(basename …)`, `$(dirname …)`, `$(date +…)` and `$(mktemp -d)` are worked out; `$(mktemp)` with a template lands where the template says. `$$`, `${$}`, `$PPID`, `$BASHPID`, `$RANDOM` and `$SRANDOM` (and variables set from them) are a number the shell makes up, so they are worked out only in a name below the temp folders (here, or `/tmp` and `/var/tmp` on another machine, written without `..`): `rm -rf /tmp/run-$$` is inside, `rm -rf /w/$$` and `rm -rf /tmp/$X` are not. A delete or overwrite through a `..` that follows a named folder (`/tmp/x/../y`) asks, because the kernel follows `x` if it's a link; a leading `../` is fine. `~user`, `~+`, `~-` and `CDPATH` make a path unknown. Once a command has made a link with `ln`, every later delete or write in it asks as `delete`.

A variable every arm of an `if`/`else` or a `case` with a `*)` arm sets is known to hold one of those values, and each one is checked: `if …; then S=""; else S="sudo -n"; fi; $S cmd` is checked as `cmd` and as `sudo -n cmd`. An `if` without `else`, an arm that sets it any other way (a loop, `read`, a subshell), or a `case` that falls through leaves it unknown. In `a && X=1 && b`, `b` sees `X=1`; once the list is over, X is 1 or unset, because a step before it may have failed, so `cd x && D=/tmp/a; rm -rf $D/` still asks. Past an `||` the assignment may not have happened, and a list run with `&` or inside `( )` sets nothing here. Any other assignment inside an `if`, a loop body or after `&&` leaves the variable unknown, and so do `read`, `export`, `declare` and `unset`. A program named through a variable the script set (`$SUDO cmd`, `$W/bin/tool`) is checked as each program it can be. The bot's shell may be in another folder than the agent's, so a relative path is read from the agent's folder.

## What still asks

Every request that asks is logged with a `category`.

| Category | What                                                                                                                                                                                                  | Asks          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `delete` | Deleting or overwriting outside the workspace: `rm`, `find -delete`, `rsync --delete`, `mv`/`cp`/`>`/a `Write` tool over an existing file or one it can't look at, moving something out of where it was, SQL `DELETE`/`DROP`/`TRUNCATE`, HTTP `DELETE`, `docker rm/rmi/volume rm/prune`, `kubectl delete`, `apply --prune`, `replace --force`, `drain`, `rollout undo`, `scale --replicas=0`, `redis-cli DEL/FLUSHALL`, `dropdb`, `mysqladmin drop`, `aws s3 rm/rb`, `gsutil rm`, `s5cmd rm`, `helm uninstall/rollback`, `argocd app delete`, `vault kv delete`, `prisma migrate reset`, `rails db:drop`, GraphQL `delete*` mutations, the same on another machine (where writing over any file outside `/tmp` counts) | Always        |
| `release` | Pushing to `main`/`master`/release branches (a push that names no branch is judged by the branch checked out; one it can't read asks), force or deleting pushes, creating or pushing tags, `npm publish`, merging a pull request (`gh pr merge`, `gh api …/merge`, GraphQL `merge*`), moving `main` or forcing a ref through the API, running a workflow (`gh workflow run`, `gh run rerun`, a `dispatches` call), deploys and `terraform apply`, sending a message or mail, sending a key or credential file to another machine                                                                     | Always        |
| `write`  | Other writes outside the workspace: `curl -X PUT/POST`, a config file changed on another machine, SQL `UPDATE`/`INSERT`, a new file or an in-place edit outside, `systemctl restart`, `networksetup -set…` | Only with the switch on |
| `unclear` | A command this can't read: a program it doesn't know, a program named by a variable, code built at run time (`eval "$X"`, `alias`, `IFS` set before a command that changes something), a script or `package.json` script it can't open, `python3 -m` with a module it doesn't know, shell it can't parse | Always, but a saved rule can cover it |
| `credential` | Changing, moving or deleting credentials and login settings, inside the workspace or not: `~/.ssh/`, `~/.aws/`, `~/.gnupg/`, `~/.config/gh/`, `~/.kube/`, `~/.docker/config.json`, `~/.netrc`, `~/.paseo/config.json`, `/etc/ssh/`, `/etc/sudoers*`, and the same under `~`, `/root` and `/home/<user>` on another machine; signing in or out and changing keys whatever file they use: `ssh-copy-id`, `ssh-keygen -R` or into `~/.ssh`, `gh auth login/logout`, `docker login/logout`, `aws configure set`, `kubectl config set-credentials/delete-*`, `git credential reject`, `gpg --delete-*/--import`, `security delete-*/add-*`, `npm login`, `passwd`. Reading them is judged as any read | Always        |

On another machine every path is outside except named items under `/tmp` and `/var/tmp`, and a command that does more than read is a `write` unless it deletes. Nothing there can be looked at, so writing over a file (`>`, `cp`, `tee`, `truncate`) is a `delete`; appending and editing in place are writes. `ansible -a` is judged as that command on the hosts; other ansible modules ask. `ssh -fN -o ControlMaster=yes host` and `ssh -O check|exit host` only open, check or close a shared connection and ask nothing, unless they forward (`-L`, `-R`, `-D`, `-w`, `-W`, a `*Forward` or `Tunnel` setting), run something here (`ProxyCommand`, `LocalCommand`), or read another settings file (`-F`). `/tmp/../etc` is `/etc`, and `/tmp/$X` with `$X` unknown is outside.

Unknown programs ask. A program goes through only when it's known: a read-only command, a program judged by its arguments (`git`, `docker`, `kubectl`, `npm`, `ssh`, …), a short list of known harmless programs (`wc`, `df`, `dig`, `mktemp`, …), or one of the project's own build, test and lint tools (`tsc`, `vitest`, `eslint`, `pytest`, `go`, …) run in the workspace or the project's checkout. A program named by a path is that file: `./x.sh` is read like a script, and `/tmp/x/cat` is not `cat`. Only `/bin`, `/usr/bin`, `/usr/local/bin`, `/sbin`, `/usr/sbin` and Homebrew's `bin` folders, and `node_modules/.bin` in the workspace (or another checkout's, linking into its own package), name the program they hold. Widen the lists in `shared/effects.ts` (`KNOWN_PROGRAM`, `PROJECT_TOOL`, `programModes`) from replayed requests, not by guessing.

A shell function's body is checked where it's defined, and calling it adds nothing; a body that runs its arguments (`"$@"`) asks. `docker run`/`create` is judged by the host folders it binds: a writable `-v`/`--mount` bind outside the workspace is a `delete` of anything in it, unless what runs only reads; `--privileged`, the host's pid/ipc/network or the docker socket is a `delete`.

A rule the person saved covers `unclear` requests, since saving it was their decision about that command; `delete`, `release` and `credential` requests ask whatever the rules say, and can't be saved as rules. Routine runs and chats nobody is watching never approve `unclear`.

## The switches

Both are in `shared/approval-policy.ts`. Change one there, install, and reload the plugin.

| Switch                  | Default | What it decides                                                                                 |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `ASK_OUTSIDE_WRITES`    | `false` | `true` asks before every `write` above, shell commands and file tools alike                       |
| `REMOTE_TMP_IS_SCRATCH` | `true`  | `false` asks before deleting under `/tmp` and `/var/tmp` on another machine                       |

The approval log keeps a request's `category` either way.

## Scripts

A script the command runs is judged by what's in it, not by its name: `python3 - <<EOF`, `cat > /tmp/x.py <<EOF` followed by running it, `bash x.sh`, `sh /abs/x.sh`, `./x.sh` (by its `#!` line), `source x.sh` and `. x.sh`, and `< x.sh` fed to a shell here or over `ssh`. `npm test` and `npm run x` (and pnpm, yarn, bun) read the script, with its `pre` and `post` scripts, from `package.json`. A file on another machine can't be read, so running one asks. What `source` and `eval` assign and where they `cd` stays in the shell; what `bash -c`, `sh -s` or `$(…)` assigns doesn't. A relative script is found from the agent's folder. Python and JavaScript are read for deletes, writes, subprocesses, HTTP methods and SQL; perl, ruby, php and lua only for the obvious calls. The approval log records the path, size and sha256 of each script read.

## Checking a change

Replay real requests through both checkouts and compare. The requests come from the approval logs in `~/.paseo/plugin-data/paseo-bots/approvals/` and the permission requests in a read-only copy of `~/.paseo/paseo.db`. For each request, run the path the plugin takes (main chat, worker, unattended) and tally the asks per category. Every request that was answered before and asks now needs a reason.
