#!/usr/bin/env bash
# Zero-Node operator CLI for StarGate `control.sock`.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
SOCK="${DSG_CONTROL_SOCKET:-$script_dir/runtime/control.sock}"
CMD="${1:-status}"

case "$CMD" in
  status|list)
    curl -fsS --unix-socket "$SOCK" http://localhost/workers | python3 -m json.tool
    ;;
  jobs)
    curl -fsS --unix-socket "$SOCK" http://localhost/current-jobs | python3 -m json.tool
    ;;
  drain|pause)
    shift
    [[ $# -ge 1 ]] || { echo "Usage: $0 drain <ring-id>..." >&2; exit 1; }
    IDS="$(python3 -c 'import json,sys; print(json.dumps({"workers": sys.argv[1:]}))' "$@")"
    curl -fsS --unix-socket "$SOCK" -X POST -H 'content-type: application/json' -d "$IDS" http://localhost/drain-workers | python3 -m json.tool
    ;;
  resume|unpause)
    shift
    [[ $# -ge 1 ]] || { echo "Usage: $0 resume <ring-id>..." >&2; exit 1; }
    IDS="$(python3 -c 'import json,sys; print(json.dumps({"workers": sys.argv[1:]}))' "$@")"
    curl -fsS --unix-socket "$SOCK" -X POST -H 'content-type: application/json' -d "$IDS" http://localhost/resume-workers | python3 -m json.tool
    ;;
  persona)
    RING_ID="${2:-}"
    PERSONA="${3:-}"
    UPSTREAM="${4:-}"
    [[ -n "$RING_ID" && -n "$PERSONA" ]] || { echo "Usage: $0 persona <ring-id> <auto|ds41f-ultra|nemochonk-tp3> [upstream-model-id]" >&2; exit 1; }
    PAYLOAD="$(python3 -c 'import json,sys; d={"id":sys.argv[1],"persona":sys.argv[2]};
if sys.argv[3]: d["upstream_model"]=sys.argv[3];
print(json.dumps(d))' "$RING_ID" "$PERSONA" "$UPSTREAM")"
    curl -fsS --unix-socket "$SOCK" -X POST -H 'content-type: application/json' -d "$PAYLOAD" http://localhost/set-worker-persona | python3 -m json.tool
    ;;
  *)
    echo "Usage: $0 {status|jobs|drain <id>...|resume <id>...|persona <id> <persona> [upstream-id]}" >&2
    exit 1
    ;;
esac
