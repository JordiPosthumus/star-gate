#!/usr/bin/env bash
# Zero-downtime hot-swap of `stargate-core` (:30001 + :30010) behind `stargate-door` (:30000).
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
ACTION="${1:-status}"
DOOR_SOCK="${DSG_DOOR_SOCKET:-$ROOT_DIR/runtime/continuity-door.sock}"
CORE_BIN="${DSG_CORE_BIN:-$ROOT_DIR/target/release/stargate-core}"
GW_PLIST="$HOME/Library/LaunchAgents/local.dwarf-star-gate.gateway.plist"
DOMAIN="gui/$(id -u)"
LABEL="local.dwarf-star-gate.gateway"

if [[ "$ACTION" == "status" ]]; then
  echo "--- Continuity Door (:30000) ---"
  curl -fsS http://127.0.0.1:30000/continuity/status | python3 -c 'import json,sys; d=json.load(sys.stdin); print("engine:", d.get("engine","unknown"), "holding:", d["holding"], "core_ready:", d["core_ready"], "active:", d["active"])'
  echo "--- Gateway Core (:30001) ---"
  curl -fsS http://127.0.0.1:30001/gateway/status | python3 -c 'import json,sys; d=json.load(sys.stdin); print("engine:", d.get("engine","unknown"), "policy:", d.get("placement_policy"), "healthy:", d["healthy"], "available:", d["available"], "active:", d["active"])'
  exit 0
fi

if [[ "$ACTION" != "apply" ]]; then
  echo "Usage: $0 {status|apply}" >&2
  exit 1
fi

[[ -x "$CORE_BIN" ]] || { echo "Error: $CORE_BIN not built; run cargo build --release first" >&2; exit 1; }

CUR_DOOR="$(curl -fsS --unix-socket "$DOOR_SOCK" http://localhost/status)"
EXISTING_HOLD="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d.get("hold_id") or "") if d.get("holding") and d.get("hold_kind")=="manual" else print("")' "$CUR_DOOR")"
if [[ -n "$EXISTING_HOLD" ]]; then
  HOLD_ID="$EXISTING_HOLD"
else
  HOLD_JSON="$(curl -fsS --unix-socket "$DOOR_SOCK" -X POST \
    -H 'content-type: application/json' \
    -d '{"reason":"planned_gateway_core_restart","if_unheld":true}' \
    http://localhost/hold)"
  HOLD_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["hold_id"])' "$HOLD_JSON")"
fi

ACTIVE="1"
for _ in {1..120}; do
  ACTIVE="$(curl -fsS --max-time 2 http://127.0.0.1:30001/gateway/status | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("active",0)+d.get("queued",0))' 2>/dev/null || echo 0)"
  if [[ "$ACTIVE" == "0" ]]; then
    break
  fi
  sleep 0.5
done

if [[ "$ACTIVE" != "0" ]]; then
  echo "Active stream(s) still running on :30001 ($ACTIVE); releasing hold without interrupting in-flight work." >&2
  curl -fsS --unix-socket "$DOOR_SOCK" -X POST -H 'content-type: application/json' -d "{\"if_hold_id\":\"${HOLD_ID}\"}" http://localhost/release >/dev/null || true
  exit 2
fi

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
for _ in {1..40}; do
  if ! launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

mkdir -p "$ROOT_DIR/runtime/dashboard"
cat >"$GW_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.dwarf-star-gate.gateway</string>
  <key>ProgramArguments</key>
  <array>
    <string>${CORE_BIN}</string>
    <string>--config</string>
    <string>${ROOT_DIR}/config.local.json</string>
    <string>--enable-dashboard</string>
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
  <string>${ROOT_DIR}/runtime/gateway.log</string>
  <key>StandardErrorPath</key>
  <string>${ROOT_DIR}/runtime/gateway.stderr.log</string>
</dict>
</plist>
PLIST
chmod 600 "$GW_PLIST"

launchctl bootstrap "$DOMAIN" "$GW_PLIST"
READY=0
for _ in {1..60}; do
  if curl -fsS http://127.0.0.1:30001/health >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.5
done

[[ "$READY" == "1" ]] || { echo "ERROR: stargate-core did not pass /health; Door remains holding ($HOLD_ID)" >&2; exit 1; }

curl -fsS --unix-socket "$DOOR_SOCK" -X POST \
  -H 'content-type: application/json' \
  -d "{\"if_hold_id\":\"${HOLD_ID}\"}" \
  http://localhost/release >/dev/null

"$0" status
