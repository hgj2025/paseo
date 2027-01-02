#!/bin/bash
# Hourly snapshot of the folders bots work in, kept 48 hours. See bots/docs/approvals.md ("Snapshots").
#
# Each run makes DEST/<YYYY-MM-DDTHHMMSS>/ holding every source at its full path
# (…/Users/me/code/…). Files unchanged since the previous snapshot are hard links
# to it (rsync --link-dest), so a run costs only what changed. The first run
# clones the sources (APFS clonefile: no data copied) and trims what's excluded.
#
# Settings, all optional:
#   PASEO_SNAPSHOT_SOURCES     folders, separated by ":"  (default ~/code:~/vmcode:~/.paseo)
#   PASEO_SNAPSHOT_DEST        where snapshots go         (default ~/Backups/paseo-snapshots)
#   PASEO_SNAPSHOT_KEEP_HOURS  how long they're kept      (default 48)
#
# Writes DEST/status.json (read by the approval gate: a delete it can't place goes
# through only while the last snapshot is under 90 minutes old) and appends one line
# per run to DEST/snapshots.jsonl (read by the daily approval report).

set -u
umask 077

SOURCES=${PASEO_SNAPSHOT_SOURCES:-"$HOME/code:$HOME/vmcode:$HOME/.paseo"}
DEST=${PASEO_SNAPSHOT_DEST:-"$HOME/Backups/paseo-snapshots"}
KEEP_HOURS=${PASEO_SNAPSHOT_KEEP_HOURS:-48}
RSYNC=${PASEO_SNAPSHOT_RSYNC:-rsync}

# Rebuilt by installing or building, or rewritten all the time and of no use restored.
EXCLUDES=(
  "node_modules/"
  ".pnpm-store/"
  "__pycache__/"
  ".venv/"
  ".turbo/"
  ".next/cache/"
  ".expo/"
  ".gradle/"
  "DerivedData/"
  ".cache/"
  ".DS_Store"
  "/daemon.log*"
)

fail() {
  echo "hourly-snapshot: $*" >&2
  exit 2
}

case "$DEST" in
  /*) ;;
  *) fail "PASEO_SNAPSHOT_DEST must be an absolute path: $DEST" ;;
esac
DEST=${DEST%/}
[ -n "$DEST" ] && [ "$DEST" != "$HOME" ] || fail "refusing to write snapshots to $DEST"
case "$KEEP_HOURS" in
  '' | *[!0-9]*) fail "PASEO_SNAPSHOT_KEEP_HOURS must be a whole number of hours" ;;
esac

IFS=: read -r -a LIST <<<"$SOURCES"
for src in "${LIST[@]}"; do
  case "$src" in /*) ;; *) fail "sources must be absolute paths: $src" ;; esac
  src=${src%/}
  # A snapshot inside what it copies would copy itself.
  case "$DEST/" in "$src"/*) fail "$DEST is inside $src" ;; esac
  case "$src/" in "$DEST"/*) fail "$src is inside $DEST" ;; esac
done

mkdir -p "$DEST" || fail "can't create $DEST"
LOCK="$DEST/.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  # A run that died leaves its lock; one older than three hours is stale.
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +180 2>/dev/null)" ]; then
    rm -rf "$LOCK" && mkdir "$LOCK" 2>/dev/null || fail "another run holds $LOCK"
  else
    echo "hourly-snapshot: another run is in progress" >&2
    exit 0
  fi
fi
trap 'rm -rf "$LOCK"' EXIT

EXCLUDE_FILE="$LOCK/excludes"
printf '%s\n' "${EXCLUDES[@]}" >"$EXCLUDE_FILE"

json_string() {
  local value=${1//\\/\\\\}
  value=${value//\"/\\\"}
  printf '"%s"' "${value//$'\n'/ }"
}

NAME=$(date +%Y-%m-%dT%H%M%S)
STARTED=$(date +%s)
PARTIAL="$DEST/.partial-$NAME"
PREV=""
if [ -L "$DEST/latest" ]; then
  PREV_NAME=$(readlink "$DEST/latest")
  [ -d "$DEST/$PREV_NAME" ] && PREV="$DEST/$PREV_NAME"
fi

ERRORS=""
WARNINGS=""
mkdir -p "$PARTIAL" || fail "can't create $PARTIAL"
for src in "${LIST[@]}"; do
  src=${src%/}
  if [ ! -d "$src" ]; then
    WARNINGS="$WARNINGS $src is missing;"
    continue
  fi
  target="$PARTIAL$src"
  mkdir -p "$(dirname "$target")"
  if [ -n "$PREV" ] && [ -d "$PREV$src" ]; then
    set -- --link-dest="$PREV$src"
  else
    # First snapshot of this source: an APFS clone costs no space; the rsync below trims it.
    cp -c -R -p "$src" "$target" 2>/dev/null || rm -rf "$target"
    set --
  fi
  "$RSYNC" -a --delete --delete-excluded --exclude-from="$EXCLUDE_FILE" "$@" "$src/" "$target/"
  code=$?
  case $code in
    0) ;;
    # 23: some files couldn't be read; 24: files vanished while copying. The rest is there.
    23 | 24) WARNINGS="$WARNINGS rsync exited $code for $src;" ;;
    *) ERRORS="$ERRORS rsync exited $code for $src;" ;;
  esac
done

SECONDS_TAKEN=$(($(date +%s) - STARTED))
NOW=$(date +%Y-%m-%dT%H:%M:%S%z)
LAST_OK=""
if [ -f "$DEST/status.json" ]; then
  LAST_OK=$(sed -n 's/.*"last_ok": *"\([^"]*\)".*/\1/p' "$DEST/status.json" | head -1)
  LAST_SNAPSHOT=$(sed -n 's/.*"snapshot": *"\([^"]*\)".*/\1/p' "$DEST/status.json" | head -1)
fi

if [ -z "$ERRORS" ]; then
  mv "$PARTIAL" "$DEST/$NAME" || ERRORS="couldn't move $PARTIAL into place;"
fi
if [ -z "$ERRORS" ]; then
  # -n replaces the link itself rather than writing into the folder it points to.
  ln -sfn "$NAME" "$DEST/latest"
  # The time as ISO 8601 with a colon in the offset, which Date.parse reads.
  LAST_OK=$(date +%Y-%m-%dT%H:%M:%S)$(date +%z | sed 's/\(..\)$/:\1/')
  LAST_SNAPSHOT="$DEST/$NAME"
  OK=true
else
  OK=false
fi

printf '{"last_ok": %s, "snapshot": %s, "last_run": %s, "ok": %s, "seconds": %s, "errors": %s, "warnings": %s}\n' \
  "$(json_string "$LAST_OK")" "$(json_string "${LAST_SNAPSHOT:-}")" "$(json_string "$NOW")" "$OK" "$SECONDS_TAKEN" \
  "$(json_string "$ERRORS")" "$(json_string "$WARNINGS")" >"$DEST/status.json.new" && mv -f "$DEST/status.json.new" "$DEST/status.json"
printf '{"time": %s, "snapshot": %s, "ok": %s, "seconds": %s, "errors": %s, "warnings": %s}\n' \
  "$(json_string "$NOW")" "$(json_string "$([ "$OK" = true ] && echo "$DEST/$NAME")")" "$OK" "$SECONDS_TAKEN" \
  "$(json_string "$ERRORS")" "$(json_string "$WARNINGS")" >>"$DEST/snapshots.jsonl"

# Older than KEEP_HOURS, by the time in the name; never the latest. Only folders named as above are removed.
CUTOFF=$(($(date +%s) - KEEP_HOURS * 3600))
LATEST=$(readlink "$DEST/latest" 2>/dev/null)
for dir in "$DEST"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]; do
  [ -d "$dir" ] || continue
  name=${dir##*/}
  [ "$name" = "$LATEST" ] && continue
  taken=$(date -j -f %Y-%m-%dT%H%M%S "$name" +%s 2>/dev/null) || continue
  [ "$taken" -lt "$CUTOFF" ] && rm -rf "$DEST/$name"
done
# A run that failed leaves its partial copy; the next one removes it.
for dir in "$DEST"/.partial-*; do
  [ -d "$dir" ] && [ "$dir" != "$PARTIAL" ] && rm -rf "$dir"
done
[ "$OK" = true ] || { rm -rf "$PARTIAL"; exit 1; }
exit 0
