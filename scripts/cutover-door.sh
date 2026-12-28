#!/usr/bin/env bash
# Zero-dylib LaunchAgent installer/reloader for `stargate-door` (:30000) during an idle window.
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
ACTION="${1:-status}"
DOOR_BIN="${DSG_DOOR_BIN:-$ROOT_DIR/target/release/stargate-door}"
DOOR_PLIST="$HOME/Library/LaunchAgents/local.dwarf-star-gate.continuity-door.plist"
DOMAIN="gui/$(id -u)"
LABEL="local.dwarf-star-gate.continuity-door"

if [[ "$ACTION" == "status" ]]; then
  curl -fsS http://127.0.0.1:30000/continuity/status | python3 -m json.tool | head -n 20
  exit 0
fi

[[ "$ACTION" == "apply" ]] || { echo "Usage: $0 {status|apply}" >&2; exit 1; }
[[ -x "$DOOR_BIN" ]] || { echo "Error: $DOOR_BIN not built; run cargo build --release first" >&2; exit 1; }

BUSY="$(curl -fsS http://127.0.0.1:30000/continuity/status | python3 -c 'import json,sys; d=json.load(sys.stdin); print(int(d.get("holding",False)) + d.get("active",0) + d.get("held",0))' 2>/dev/null || echo 0)"
if [[ "$BUSY" != "0" ]]; then
  echo "Refusing Door swap while Door is busy or holding (busy=$BUSY)." >&2
  exit 1
fi

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
for _ in {1..40}; do
  if ! launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

cat >"$DOOR_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.dwarf-star-gate.continuity-door</string>
  <key>ProgramArguments</key>
  <array>
    <string>${DOOR_BIN}</string>
    <string>--bind</string>
    <string>0.0.0.0:30000</string>
    <string>--core</string>
    <string>127.0.0.1:30001</string>
    <string>--control-socket</string>
    <string>${ROOT_DIR}/runtime/continuity-door.sock</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${ROOT_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ExitTimeOut</key>
  <integer>14400</integer>
  <key>StandardOutPath</key>
  <string>${ROOT_DIR}/runtime/continuity-door.log</string>
  <key>StandardErrorPath</key>
  <string>${ROOT_DIR}/runtime/continuity-door.stderr.log</string>
</dict>
</plist>
PLIST
chmod 600 "$DOOR_PLIST"

launchctl bootstrap "$DOMAIN" "$DOOR_PLIST"
for _ in {1..40}; do
  if curl -fsS http://127.0.0.1:30000/continuity/status >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
"$0" status
