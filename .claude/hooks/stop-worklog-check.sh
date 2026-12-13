#!/usr/bin/env bash
# Warnings never block the user. Operational failures must remain visible.
set -u
null_device=/dev
null_device+=/null

node24_unavailable() {
  printf '%s\n' '{"systemMessage":"NODE24-HEALTH: Node 22 or newer is required. Set OPS_NODE24 to its executable; the handoff check is unavailable."}'
  exit 0
}
NODE_RUNTIME="${OPS_NODE24:-$(command -v node 2>"$null_device" || true)}"
[[ -n "$NODE_RUNTIME" ]] || node24_unavailable
NODE_RUNTIME="$("$NODE_RUNTIME" -p 'Number(process.versions.node.split(".")[0]) >= 22 ? process.execPath : ""' <"$null_device" 2>"$null_device")" || node24_unavailable
[[ -n "$NODE_RUNTIME" ]] || node24_unavailable
if command -v cygpath >"$null_device" 2>&1; then NODE_RUNTIME="$(cygpath -u "$NODE_RUNTIME")" || node24_unavailable; fi
[[ -f "$NODE_RUNTIME" && -x "$NODE_RUNTIME" ]] || node24_unavailable
export PATH="$(dirname "$NODE_RUNTIME"):$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || exit 1
exec "$NODE_RUNTIME" "$SCRIPT_DIR/protocol-hooks.cjs" Stop
