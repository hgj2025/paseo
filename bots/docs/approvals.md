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

A path counts as inside only when it provably lands there. Symlinks are resolved, `..` is followed, globs are expanded against the disk, and a variable or `$(…)` this can't work out counts as outside. `for f in a b` loops, plain assignments, `${v%%pat}`-style trims, `sys.argv`, and `$(basename …)`, `$(dirname …)`, `$(date +…)` and `$(mktemp -d)` are worked out; `$(mktemp)` with a template lands where the template says. `$$`, `${$}`, `$PPID`, `$BASHPID`, `$RANDOM` and `$SRANDOM` (and variables set from them) are a number the shell makes up, so they are worked out only in a name below the temp folders (here, or `/tmp` and `/var/tmp` on another machine, written without `..`): `rm -rf /tmp/run-$$` is inside, `rm -rf /w/$$` and `rm -rf /tmp/$X` are not. An assignment inside an `if` or a loop body leaves the variable unknown. The bot's shell may be in another folder than the agent's, so a relative path is read from the agent's folder.

## What still asks

Every request that asks is logged with a `category`.

| Category | What                                                                                                                                                                                                  | Asks          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `delete` | Deleting or overwriting outside the workspace: `rm`, `find -delete`, `rsync --delete`, `mv`/`cp`/`>`/a `Write` tool over an existing file or one it can't look at, SQL `DELETE`/`DROP`/`TRUNCATE`, HTTP `DELETE`, `docker rm/rmi/volume rm/prune`, `kubectl delete`, `redis-cli DEL/FLUSHALL`, the same on another machine | Always        |
| `release` | Pushing to `main`/`master`/release branches, force or deleting pushes, creating or pushing tags, `npm publish`, merging a pull request, deploys and `terraform apply`, sending a message or mail, sending a key or credential file to another machine                                                                     | Always        |
| `write`  | Other writes outside the workspace: `curl -X PUT/POST`, a config file changed on another machine, SQL `UPDATE`/`INSERT`, a new file or an in-place edit outside, `systemctl restart`, `networksetup -set…` | Only with the switch on |
| `unclear` | A command this can't read: a program named by a variable, code built at run time, a script it can't open                                                                                            | Always        |

On another machine every path is outside except named items under `/tmp` and `/var/tmp`, and a command that does more than read is a `write` unless it deletes. `/tmp/../etc` is `/etc`, and `/tmp/$X` with `$X` unknown is outside.

## The switches

Both are in `shared/approval-policy.ts`. Change one there, install, and reload the plugin.

| Switch                  | Default | What it decides                                                                                 |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `ASK_OUTSIDE_WRITES`    | `false` | `true` asks before every `write` above, shell commands and file tools alike                       |
| `REMOTE_TMP_IS_SCRATCH` | `true`  | `false` asks before deleting under `/tmp` and `/var/tmp` on another machine                       |

The approval log keeps a request's `category` either way.

## Scripts

A script the command runs is judged by what's in it, not by its name: `python3 - <<EOF`, `cat > /tmp/x.py <<EOF` followed by running it, `bash x.sh`, `sh /abs/x.sh` and `< x.sh` fed to a shell here or over `ssh`. A relative script is found from the agent's folder. Python and JavaScript are read for deletes, writes, subprocesses, HTTP methods and SQL; perl, ruby, php and lua only for the obvious calls. The approval log records the path, size and sha256 of each script read.

## Checking a change

Replay real requests through both checkouts and compare. The requests come from the approval logs in `~/.paseo/plugin-data/paseo-bots/approvals/` and the permission requests in a read-only copy of `~/.paseo/paseo.db`. For each request, run the path the plugin takes (main chat, worker, unattended) and tally the asks per category. Every request that was answered before and asks now needs a reason.
