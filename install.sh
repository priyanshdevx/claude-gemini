#!/usr/bin/env bash
# Installs claude-gemini: Claude Code with Gemini models added next to the Claude models.
#
#   ./install.sh                          install; asks for your Gemini API key if none is saved yet
#   ./install.sh --create-key PROJECT_ID  install, and create a Gemini-only API key in your GCP project
#   ./install.sh --vertex PROJECT_ID [LOCATION]
#                                         install, and use Vertex AI in your GCP project with your
#                                         Google login instead of an API key (location: global)
#   ./install.sh --api-key                install, and switch back from Vertex to the API key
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
vertex_project=""
vertex_location="global"
vertex_new=false
# A Vertex setup saved by an earlier --vertex run stays in use when you run ./install.sh again.
backend=gemini-api
grep -qx 'CLAUDE_GEMINI_BACKEND=vertex' "$HOME_DIR/config" 2>/dev/null && backend=vertex
case "${1:-}" in
  "") ;;
  --create-key) project="${2:-}"; [ -n "$project" ] || fail "--create-key needs your GCP project id, e.g. ./install.sh --create-key my-project"
    backend=gemini-api ;;
  --vertex) vertex_project="${2:-}"; [ -n "$vertex_project" ] || fail "--vertex needs your GCP project id, e.g. ./install.sh --vertex my-project"
    vertex_location="${3:-global}"; backend=vertex; vertex_new=true ;;
  --api-key) backend=gemini-api ;;
  --uninstall)
    rm -f "$BIN_DIR/claude-gemini"
    for f in bridge.mjs bridge.log thoughts.jsonl default-model.json config; do rm -f "$HOME_DIR/$f"; done
    rmdir "$HOME_DIR" 2>/dev/null || true
    say "Removed claude-gemini."
    $IS_MAC && say "Your Gemini key is still in Keychain. Remove it with: security delete-generic-password -s $KEY_SERVICE"
    exit 0 ;;
  -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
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

# ---- Vertex AI ---------------------------------------------------------------------------------
# Prints "STATUS message" for one tiny request to MODEL on Vertex, using the bridge's own Google
# login code (Application Default Credentials, or else the gcloud CLI login).
# The first argument is a placeholder: with node -e, process.argv[1] is the first argument, and the
# bridge starts its server when that names bridge.mjs.
vertex_check() {
  node --input-type=module -e '
    const [bridge, project, location, model] = process.argv.slice(2);
    const { GoogleToken } = await import(bridge);
    let token;
    try { token = await new GoogleToken().get(); } catch (e) { console.log("401 " + e.message); process.exit(0); }
    const host = location === "global" ? "aiplatform.googleapis.com" : location + "-aiplatform.googleapis.com";
    const url = `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`;
    try {
      const r = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply with: ok" }] }], generationConfig: { maxOutputTokens: 200 } }) });
      const j = await r.json().catch(() => ({}));
      console.log(r.status + " " + (j.error?.message || "ok"));
    } catch (e) { console.log("0 " + e.message); }' vertex-check "$HOME_DIR/bridge.mjs" "$1" "$2" "$3"
}

if [ "$backend" = vertex ]; then
  if [ -z "$vertex_project" ]; then
    # Running again with a saved Vertex setup: read it back.
    vertex_project="$(sed -n 's/^CLAUDE_GEMINI_VERTEX_PROJECT=//p' "$HOME_DIR/config")"
    vertex_location="$(sed -n 's/^CLAUDE_GEMINI_VERTEX_LOCATION=//p' "$HOME_DIR/config")"
    vertex_location="${vertex_location:-global}"
  fi
  step "Setting up Vertex AI in GCP project $vertex_project ($vertex_location)"
  command -v gcloud >/dev/null 2>&1 || fail "Vertex needs the gcloud CLI: https://cloud.google.com/sdk"
  if $vertex_new; then
    gcloud services enable aiplatform.googleapis.com --project "$vertex_project" \
      || say "Warning: could not turn on the Vertex AI API. A project owner can turn it on, or run: gcloud auth login"
  fi
  result="$(vertex_check "$vertex_project" "$vertex_location" gemini-4-hydrogen)"
  if [ "${result%% *}" = 401 ]; then
    say "claude-gemini uses your Google login (Application Default Credentials) for Vertex."
    if [ -t 0 ]; then
      say "Opening the Google sign-in in your browser..."
      gcloud auth application-default login || fail "Google sign-in did not finish"
      result="$(vertex_check "$vertex_project" "$vertex_location" gemini-4-hydrogen)"
    else
      fail "sign in first with: gcloud auth application-default login   (then run this again)"
    fi
  fi
  case "$result" in
    "200 "*) say "Vertex answered with gemini-4-hydrogen. Your login and project work." ;;
    403*) fail "Vertex refused access: ${result#* }
Ask a project owner for the role \"Vertex AI User\" (roles/aiplatform.user) on $vertex_project." ;;
    *) fail "the Vertex test call failed: $result" ;;
  esac
  # Pick the start model: the first of these that this project can use on Vertex.
  start_model=""
  # Argon first: on Vertex, Carbon often answers 403 even when it worked a minute earlier.
  for m in "${CLAUDE_GEMINI_MODEL:-gemini-4-argon}" gemini-4-carbon gemini-4-hydrogen; do
    r="$(vertex_check "$vertex_project" "$vertex_location" "$m")"
    if [ "${r%% *}" = 200 ]; then start_model="$m"; break; fi
    say "Note: $m is not usable here right now: ${r#* }"
  done
  start_model="${start_model:-gemini-4-hydrogen}"
  umask 077
  printf 'CLAUDE_GEMINI_BACKEND=vertex\nCLAUDE_GEMINI_VERTEX_PROJECT=%s\nCLAUDE_GEMINI_VERTEX_LOCATION=%s\nCLAUDE_GEMINI_MODEL=%s\n' \
    "$vertex_project" "$vertex_location" "$start_model" > "$HOME_DIR/config"
  say "Saved in $HOME_DIR/config: Vertex, project $vertex_project, start model $start_model."
  step "Done"
  cat <<EOF
Start it:                claude-gemini          (Gemini through Vertex AI, starts on $start_model)
Switch to Claude:        /model opus
Pick a Gemini model:     /model
Watch requests live:     tail -f $HOME_DIR/bridge.log
Back to the API key:     ./install.sh --api-key
Plain 'claude' is not changed.
EOF
  exit 0
fi
rm -f "$HOME_DIR/config"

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
