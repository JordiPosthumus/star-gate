#!/usr/bin/env bash
set -euo pipefail
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
SOCK="${DSG_CONTROL_SOCKET:-$script_dir/runtime/control.sock}"
curl -fsS --unix-socket "$SOCK" http://localhost/agents | python3 -m json.tool
