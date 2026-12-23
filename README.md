# claude-gemini

Use Gemini models inside Claude Code, next to the Claude models. You keep the same Claude Code app, tools, MCP
servers and `CLAUDE.md`. Only the model answering changes, and you can switch between Claude and Gemini in the middle
of a chat. Plain `claude` is not changed.

## What you need

- A Mac. Linux works too: put the key in `GEMINI_API_KEY` instead of Keychain.
- Node.js 20 or newer, and Claude Code, logged in as usual.
- **Your own Gemini API key** from a Google Cloud project with **billing turned on**. Don't share keys: all usage is
  charged to the key's project. On Google's free tier, your prompts and code may be used to improve Google's products.

## Install

```bash
git clone https://github.com/priyanshdevx/claude-gemini.git
cd claude-gemini
./install.sh                              # asks you to paste your Gemini API key
# or, to create a Gemini-only key in your own GCP project with gcloud:
./install.sh --create-key YOUR_GCP_PROJECT_ID
```

The installer checks Node and Claude Code and runs the offline tests. It copies two files, saves your key in
Keychain, and makes one tiny test call to Gemini. You can run it again to update.

## Use

```bash
claude-gemini                    # starts on gemini-4-carbon
claude-gemini --model opus       # starts on Claude
```

Inside a session:

| Type | What happens |
|---|---|
| `/model opus` | Switch to Claude (your normal login) |
| `/model gemini-4-carbon` | Switch to Gemini (any `gemini-*` model name works) |

When you switch mid-chat, Claude Code asks "Switch model?". Press Enter to confirm.
To resume a Gemini session, use `claude-gemini --resume <id>`, not `claude --resume`.
To see each request live, with its route, model, time and tokens, run `tail -f ~/.claude-gemini/bridge.log`.

## How it works

```
claude-gemini  ->  Claude Code  ->  local bridge (127.0.0.1)  ->  claude-*  models: Anthropic, unchanged
                                                              ->  gemini-* models: Google Interactions API, translated
```

- The bridge is one file with no dependencies, `~/.claude-gemini/bridge.mjs`. It starts with `claude-gemini` and
  stops when Claude Code exits.
- It listens only on 127.0.0.1, behind a random token for each session. The Gemini key goes only to the bridge.
- Claude requests are passed to Anthropic byte for byte, with your own login.
- WebSearch while Gemini is active runs on `claude-sonnet-5-5`, because the search runs on Anthropic's servers.
- Gemini rejects a tool call's follow-up unless its "thought signatures" are sent back. The bridge saves them in
  `~/.claude-gemini/thoughts.jsonl`.

## Good to know

- **Speed.** Each Gemini request takes about 2.5–4 seconds, against about 1 second for Claude. Now and then one takes
  30–45 seconds on Google's side. Tasks with many tool steps feel slower than on Claude.
- **Models.** `gemini-4-carbon` is the default. `gemini-4-hydrogen` and `gemini-4-helium` are somewhat faster.
  `gemini-4-argon` is not available to new projects. To change the start model:
  `export CLAUDE_GEMINI_MODEL=gemini-4-hydrogen`.
- **Your default model.** `/model` saves your choice as the default for new sessions. When `claude-gemini` exits, it
  restores your previous default if a Gemini model was saved. While a `claude-gemini` session is open on Gemini, start
  plain Claude with `claude --model opus`.
- **Not shown.** Gemini's thinking does not appear in Claude Code.
- **Context.** Claude Code assumes a 1M-token window for Gemini models, which matches Gemini.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `CLAUDE_GEMINI_MODEL` | `gemini-4-carbon` | Model to start on |
| `CLAUDE_GEMINI_PORT` | `4099` | Port to try first (a free one is used if it is taken) |
| `BRIDGE_SEARCH_MODEL` | `claude-sonnet-5-5` | Claude model that runs WebSearch while Gemini is active |
| `CLAUDE_GEMINI_HOME` | `~/.claude-gemini` | Where the bridge and its files live |

## Troubleshooting

- **"no Gemini API key found"**: run `./install.sh` again, or set `GEMINI_API_KEY`.
- **A Gemini error in Claude Code**: the message starts with `Gemini:` and comes from Google. For example, "no longer
  available to new users" means the model is not offered to your project, so pick another.
- **"the bridge did not start"**: look at the end of `~/.claude-gemini/bridge.log`.
- The log never holds prompts, code or keys, so it is safe to share when you ask for help.

## Uninstall

```bash
./install.sh --uninstall
security delete-generic-password -s gemini-api-key   # removes the key from Keychain
```

## Development

```bash
node --test test/bridge.test.mjs    # offline tests: no network, no key
```
