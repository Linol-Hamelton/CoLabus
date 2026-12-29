#!/usr/bin/env bash
# Keep this entry point for existing installations; logic lives in Node.
set -u
null_device=/dev
null_device+=/null

node24_unavailable() {
  printf '%s\n' '{"systemMessage":"NODE24-HEALTH: Node 24 or newer is required. Set OPS_NODE24 to its executable; session context is unavailable."}'
  exit 0
}
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || node24_unavailable
floor="$SCRIPT_DIR/../../.ai/bin/lib/node-floor.cjs"
if [[ ! -f "$floor" ]]; then
  printf '%s\n' '{"systemMessage":"NODE24-HEALTH: node-floor.cjs is missing, update the kernel"}'
  exit 0
fi
NODE_RUNTIME="${OPS_NODE24:-$(command -v node 2>"$null_device" || true)}"
[[ -n "$NODE_RUNTIME" ]] || node24_unavailable
NODE_RUNTIME="$("$NODE_RUNTIME" "$floor" <"$null_device")" || node24_unavailable
[[ -n "$NODE_RUNTIME" ]] || node24_unavailable
if command -v cygpath >"$null_device" 2>&1; then NODE_RUNTIME="$(cygpath -u "$NODE_RUNTIME")" || node24_unavailable; fi
[[ -f "$NODE_RUNTIME" && -x "$NODE_RUNTIME" ]] || node24_unavailable
export PATH="$(dirname "$NODE_RUNTIME"):$PATH"

exec "$NODE_RUNTIME" "$SCRIPT_DIR/protocol-hooks.cjs" SessionStart
