#!/bin/bash
# Installs, removes or shows the launchd job that runs hourly-snapshot.sh every hour.
#
#   bash hourly-snapshot-launchd.sh install     copy the script out of this checkout and start the job
#   bash hourly-snapshot-launchd.sh uninstall   stop the job and remove it (the snapshots stay)
#   bash hourly-snapshot-launchd.sh status      is it loaded, and the last run's status.json
#   bash hourly-snapshot-launchd.sh plist       print the job's plist and change nothing
#
# The job runs as you, at low priority, once at load and then every 3600 s. Settings
# (PASEO_SNAPSHOT_SOURCES, _DEST, _KEEP_HOURS) given to `install` are written into the plist.

set -eu

LABEL=sh.paseo.bots.hourly-snapshot
HERE=$(cd "$(dirname "$0")" && pwd)
INSTALLED="$HOME/Library/Application Support/paseo-bots/hourly-snapshot.sh"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DEST=${PASEO_SNAPSHOT_DEST:-"$HOME/Backups/paseo-snapshots"}

xml() {
  local value=${1//&/&amp;}
  value=${value//</&lt;}
  printf '%s' "${value//>/&gt;}"
}

plist() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$(xml "$INSTALLED")</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>PASEO_SNAPSHOT_DEST</key><string>$(xml "$DEST")</string>
$([ -n "${PASEO_SNAPSHOT_SOURCES:-}" ] && printf '    <key>PASEO_SNAPSHOT_SOURCES</key><string>%s</string>\n' "$(xml "$PASEO_SNAPSHOT_SOURCES")")
$([ -n "${PASEO_SNAPSHOT_KEEP_HOURS:-}" ] && printf '    <key>PASEO_SNAPSHOT_KEEP_HOURS</key><string>%s</string>\n' "$(xml "$PASEO_SNAPSHOT_KEEP_HOURS")")
  </dict>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>$(xml "$DEST/launchd.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$DEST/launchd.log")</string>
</dict>
</plist>
EOF
}

case "${1:-}" in
  plist)
    plist
    ;;
  install)
    mkdir -p "$(dirname "$INSTALLED")" "$(dirname "$PLIST")" "$DEST"
    install -m 700 "$HERE/hourly-snapshot.sh" "$INSTALLED"
    plist >"$PLIST"
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    echo "installed $LABEL: runs $INSTALLED every hour into $DEST"
    ;;
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST" "$INSTALLED"
    echo "removed $LABEL; snapshots already taken stay in $DEST"
    ;;
  status)
    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E '^\s*(state|last exit code|run interval)' || echo "$LABEL isn't loaded"
    cat "$DEST/status.json" 2>/dev/null || echo "no snapshot has run yet"
    ;;
  *)
    echo "usage: $0 install|uninstall|status|plist" >&2
    exit 2
    ;;
esac
