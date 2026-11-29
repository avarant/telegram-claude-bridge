#!/usr/bin/env bash
# PreToolUse hook script — called by Claude Code before every tool use.
# Reads the hook payload from stdin, POSTs it to the bridge's localhost IPC
# server (authenticated with the bridge token) and prints the decision JSON.
# Fails closed: any error means "deny". Payloads are not logged, since tool
# input can contain secrets.

set -euo pipefail

PERMISSION_URL="http://127.0.0.1:${PERMISSION_PORT:-19275}/permission"
HEADER_FILE="${BRIDGE_IPC_HEADER_FILE:-$HOME/.config/telegram-claude-bridge/ipc-header}"
TIMEOUT=120

deny() {
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$1"
  exit 0
}

[ -r "$HEADER_FILE" ] || deny "Bridge IPC token missing"

RESPONSE=$(curl -sf --max-time "$TIMEOUT" \
  -X POST \
  -H "Content-Type: application/json" \
  -H @"$HEADER_FILE" \
  -H @<(printf 'X-Bridge-Session: %s\n' "${BRIDGE_SESSION_TOKEN:-}") \
  --data-binary @- \
  "$PERMISSION_URL" 2>/dev/null) || deny "Timeout or connection error"

echo "$RESPONSE"
