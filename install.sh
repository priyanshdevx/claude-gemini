#!/usr/bin/env bash
# Installs claude-gemini: Claude Code with Gemini models added next to the Claude models.
#
#   ./install.sh                          install; asks for your Gemini API key if none is saved yet
#   ./install.sh --create-key PROJECT_ID  install, and create a Gemini-only API key in your GCP project
#   ./install.sh --uninstall              remove the command and the bridge (keeps your key)
#
# Safe to run again: it replaces the files and keeps your key, log and settings.

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HOME_DIR="${CLAUDE_GEMINI_HOME:-$HOME/.claude-gemini}"
BIN_DIR="${CLAUDE_GEMINI_BIN:-$HOME/.local/bin}"
MODEL="${CLAUDE_GEMINI_MODEL:-gemini-4-carbon}"
KEY_SERVICE="gemini-api-key"
IS_MAC=false
[ "$(uname -s)" = Darwin ] && IS_MAC=true

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
fail() { printf '\ninstall: %s\n' "$*" >&2; exit 1; }

project=""
case "${1:-}" in
  "") ;;
  --create-key) project="${2:-}"; [ -n "$project" ] || fail "--create-key needs your GCP project id, e.g. ./install.sh --create-key my-project" ;;
  --uninstall)
    rm -f "$BIN_DIR/claude-gemini"
    for f in bridge.mjs bridge.log thoughts.jsonl default-model.json; do rm -f "$HOME_DIR/$f"; done
    rmdir "$HOME_DIR" 2>/dev/null || true
    say "Removed claude-gemini."
    $IS_MAC && say "Your Gemini key is still in Keychain. Remove it with: security delete-generic-password -s $KEY_SERVICE"
    exit 0 ;;
  -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
  *) fail "unknown option: $1 (see ./install.sh --help)" ;;
esac

step "Checking what claude-gemini needs"
command -v node >/dev/null 2>&1 || fail "Node.js 20 or newer is needed: https://nodejs.org"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' \
  || fail "Node.js 20 or newer is needed (you have $(node -v))"
command -v claude >/dev/null 2>&1 || fail "Claude Code is not installed: https://claude.com/claude-code"
command -v curl >/dev/null 2>&1 || fail "curl is needed"
say "Node $(node -v), Claude Code $(claude --version 2>/dev/null | head -1)"

step "Running the bridge's offline tests"
node --test "$HERE/test/bridge.test.mjs" >/dev/null 2>&1 \
  || fail "the offline tests failed. Run: node --test $HERE/test/bridge.test.mjs"
say "All tests pass."

step "Installing files"
mkdir -p "$HOME_DIR" "$BIN_DIR"
chmod 700 "$HOME_DIR"
cp "$HERE/bridge.mjs" "$HOME_DIR/bridge.mjs"
cp "$HERE/claude-gemini" "$BIN_DIR/claude-gemini"
chmod +x "$BIN_DIR/claude-gemini"
say "$BIN_DIR/claude-gemini"
say "$HOME_DIR/bridge.mjs"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "Note: $BIN_DIR is not on your PATH. Add this line to your shell profile:"
     say "  export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac

# ---- Gemini API key --------------------------------------------------------------------------
saved_key() {
  if $IS_MAC; then security find-generic-password -s "$KEY_SERVICE" -w 2>/dev/null || true
  else printf '%s' "${GEMINI_API_KEY:-}"; fi
}

if [ -n "$project" ]; then
  step "Creating a Gemini API key in GCP project $project"
  command -v gcloud >/dev/null 2>&1 || fail "--create-key needs the gcloud CLI: https://cloud.google.com/sdk"
  billing="$(gcloud billing projects describe "$project" --format='value(billingEnabled)' 2>/dev/null || true)"
  if [ "$billing" != "True" ]; then
    say "Warning: billing is not on for $project. On Google's free tier your prompts and code may be used to"
    say "improve Google's products. Turn billing on for work code."
  fi
  gcloud services enable generativelanguage.googleapis.com apikeys.googleapis.com --project "$project"
  key_name="$(gcloud services api-keys create --project "$project" \
    --display-name="claude-gemini ($USER)" \
    --api-target=service=generativelanguage.googleapis.com \
    --format='value(response.name)')"
  [ -n "$key_name" ] || fail "gcloud did not return a key"
  new_key="$(gcloud services api-keys get-key-string "$key_name" --format='value(keyString)')"
  [ -n "$new_key" ] || fail "gcloud did not return the key text"
  if $IS_MAC; then
    security add-generic-password -U -a "$USER" -s "$KEY_SERVICE" -w "$new_key"
    say "Saved the key in Keychain (service: $KEY_SERVICE)."
  else
    say "Add this line to your shell profile, then open a new terminal:"
    say "  export GEMINI_API_KEY=$new_key"
    export GEMINI_API_KEY="$new_key"
  fi
  unset new_key
  say "Key: $key_name (works only for the Gemini API)"
  say "To delete it later: gcloud services api-keys delete $key_name"
elif [ -z "$(saved_key)" ]; then
  step "Adding your Gemini API key"
  if $IS_MAC; then
    say "Paste your Gemini API key when asked. What you type is hidden."
    say "(No key yet? Run ./install.sh --create-key YOUR_GCP_PROJECT instead.)"
    security add-generic-password -U -a "$USER" -s "$KEY_SERVICE" -w
  else
    fail "set GEMINI_API_KEY in your shell profile, or run ./install.sh --create-key YOUR_GCP_PROJECT"
  fi
else
  step "Using the Gemini API key you already saved"
fi

step "Checking the key with $MODEL"
key="$(saved_key)"
[ -n "$key" ] || fail "no Gemini API key found"
# A new key can take a minute to start working, so try a few times.
result=""
for attempt in 1 2 3 4 5 6; do
  result="$(GEMINI_API_KEY="$key" MODEL="$MODEL" node -e '
    fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "x-goog-api-key": process.env.GEMINI_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ model: process.env.MODEL, input: "Reply with: ok", store: false }),
    }).then(async (r) => {
      const j = await r.json().catch(() => ({}));
      console.log(r.status + " " + (j.error?.message || "ok"));
    }).catch((e) => console.log("0 " + e.message));')"
  case "$result" in
    "200 "*) break ;;
    400*|401*|403*) [ "$attempt" -lt 6 ] && { say "Not working yet ($result). Trying again in 10 seconds..."; sleep 10; } ;;
    *) break ;;
  esac
done
unset key
case "$result" in
  "200 "*) say "$MODEL answered. The key works." ;;
  404*) say "Warning: $MODEL is not available to this key's project: ${result#* }"
        say "Pick another Gemini model and set it, e.g.: export CLAUDE_GEMINI_MODEL=gemini-4-hydrogen" ;;
  *) say "Warning: the test call failed: $result"
     say "claude-gemini is installed, but check your key before using it." ;;
esac

step "Done"
cat <<EOF
Start it:                claude-gemini
Switch to Claude:        /model opus
Switch back to Gemini:   /model $MODEL
Resume a session:        claude-gemini --resume <id>
Watch requests live:     tail -f $HOME_DIR/bridge.log
Plain 'claude' is not changed.
EOF
