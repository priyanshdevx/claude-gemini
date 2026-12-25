# claude-gemini

Use Gemini models inside Claude Code, next to the Claude models. You keep the same Claude Code app, tools, MCP
servers and `CLAUDE.md`. Only the model answering changes, and you can switch between Claude and Gemini in the middle
of a chat. Plain `claude` is not changed.

## What you need

- A Mac. Linux works too: put the key in `GEMINI_API_KEY` instead of Keychain.
- Node.js 20 or newer, and Claude Code, logged in as usual.
- **Your own Gemini API key** from a Google Cloud project with **billing turned on**. Don't share keys: all usage is
  charged to the key's project. On Google's free tier, your prompts and code may be used to improve Google's products.
- Or, instead of a key, **Vertex AI** with your own Google login. See [Vertex AI instead of a key](#vertex-ai-instead-of-a-key).

## Setup

### 1. Get the code

```bash
git clone https://github.com/priyanshdevx/claude-gemini.git
cd claude-gemini
```

### 2. Install with your Gemini key

Pick the case that fits you.

**A. You already have a Gemini API key (Mac)**

```bash
./install.sh
```

When the installer asks, paste your key. What you paste is hidden. The installer saves it in macOS Keychain under the
name `gemini-api-key`. If a key is already saved there under that name, it is used and you are not asked.

You can get a key from Google AI Studio, or from the Google Cloud console under APIs & Services › Credentials. Use a
project with billing turned on.

**B. You need a new key, and you have a GCP project with billing on (Mac)**

```bash
./install.sh --create-key YOUR_GCP_PROJECT_ID
```

This needs the `gcloud` CLI, logged in. The installer turns on the Gemini API in your project and creates a key that
works only for the Gemini API, named `claude-gemini (<your user name>)`. It then saves the key in Keychain. It also
prints the key's resource name and the command to delete it later.

**C. Linux**

Add this line to your shell profile (`~/.bashrc` or `~/.zshrc`), then open a new terminal:

```bash
export GEMINI_API_KEY=your-key
```

Then run `./install.sh`. The `claude-gemini` command reads the key from that variable, passes it only to the bridge,
and removes it from Claude Code's environment.

### 3. What the installer does

1. Checks for Node.js 20 or newer, Claude Code and curl.
2. Runs the offline tests.
3. Copies `claude-gemini` to `~/.local/bin` and `bridge.mjs` to `~/.claude-gemini`. If `~/.local/bin` is not on your
   PATH, it tells you the line to add.
4. Saves or creates your key, as above.
5. Makes one tiny test call to `gemini-4-carbon`. A new key can take a minute to start working, so it tries up to
   6 times, 10 seconds apart.

You can run `./install.sh` again at any time to update. It replaces the files and keeps your key, log and settings.
To update the code first, run `git pull`.

### 4. Check it works

```bash
claude-gemini -p "Reply with exactly: ok"
```

You should see `ok`. Then start a normal session with `claude-gemini`.

### Change your key later

On a Mac:

```bash
security add-generic-password -U -a "$USER" -s gemini-api-key -w
```

`-U` replaces the saved key, and the command asks for the new one. On Linux, change `GEMINI_API_KEY` in your shell
profile.

### Problems with a key

| Problem | What you see | Fix |
|---|---|---|
| The key is from AI Studio's **free tier** | It works, but Google may use your prompts and code to improve its products. Free-tier request limits are low, so long tasks hit errors and slow retries. | Use a key from a project with billing turned on |
| `gemini-4-carbon` is not offered to your project | The installer warns with Google's message, for example "no longer available to new users" | Pick another model: `export CLAUDE_GEMINI_MODEL=gemini-4-hydrogen` |
| The key is restricted to other Google APIs | The test call fails with 403 | Allow the "Generative Language API" on the key, or create a new key |
| The key was just created | The test call fails for about a minute | Wait. The installer already retries. |
| On a Mac, the key is only in `GEMINI_API_KEY` | The installer still asks you to paste it | Paste the same key once, and it is saved in Keychain |
| `claude-gemini: no Gemini API key found` | `claude-gemini` stops before starting | Run `./install.sh` again, or set `GEMINI_API_KEY` |

### Vertex AI instead of a key

`claude-gemini` can also reach Gemini through Vertex AI in your Google Cloud project. Then it uses your Google login
instead of an API key. Usage is billed to that project, under Google Cloud's terms.

You need:

- The `gcloud` CLI, logged in (`gcloud auth login`).
- A Google Cloud project with billing turned on.
- The role **Vertex AI User** (`roles/aiplatform.user`) on that project. A project owner already has it.

Steps:

1. Save a Google login that programs can use:

   ```bash
   gcloud auth application-default login
   ```

   Your browser opens. Choose your Google account and allow access. Wait until the terminal says "Credentials saved".

2. Install with your project ID:

   ```bash
   ./install.sh --vertex YOUR_GCP_PROJECT_ID
   ```

   The installer does these things:
   - Turns on the Vertex AI API in the project.
   - Checks your login and access.
   - Finds a start model your project can use.
   - Saves the setup in `~/.claude-gemini/config`.

   If your login is missing or expired, it runs step 1 for you.

3. Check it works:

   ```bash
   claude-gemini -p "Reply with exactly: ok"
   ```

What is different on Vertex:

- **Models.** In our tests on Vertex, `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-hydrogen` and `gemini-3.8-flash`
  answered. `gemini-4-argon` works only on Vertex, not with new API keys.
  - `gemini-4-carbon` often answers 403 "Access requires an eligible paid billing account in a supported region", even
    when it worked a minute before. So with Vertex, `claude-gemini` starts on `gemini-4-argon`.
  - `gemini-4-helium` and `gemini-4-neon` were not available, so the Vertex menu leaves them out. If your project can
    use them, add them with `CLAUDE_GEMINI_MODELS`.
- **Location.** These models are served only from the `global` location, which is the default.
- **Login.** The bridge refreshes your login by itself. If Google asks you to sign in again, Claude Code shows "Google
  login for Vertex failed". Run `gcloud auth application-default login` again.
- **Service account.** To use a service account key instead of your own login, set `GOOGLE_APPLICATION_CREDENTIALS`
  to the key file's path.

To go back to an API key, run `./install.sh --api-key`. To try Vertex once without changing your setup, run:

```bash
CLAUDE_GEMINI_BACKEND=vertex CLAUDE_GEMINI_VERTEX_PROJECT=YOUR_GCP_PROJECT_ID claude-gemini
```

## Use

```bash
claude-gemini                    # starts on gemini-4-carbon (gemini-4-argon with Vertex)
claude-gemini --model opus       # starts on Claude
```

Inside a session:

| Type | What happens |
|---|---|
| `/model` | Opens the menu. It lists the Claude models first, then the Gemini models (Carbon, Hydrogen, Helium, Neon, 3.8 Flash; with Vertex: Argon, Carbon, Hydrogen, 3.8 Flash) |
| `/model opus` | Switch to Claude (your normal login) |
| `/model gemini-4-carbon` | Switch to Gemini (any `gemini-*` model name works, listed in the menu or not) |

In the menu, the Haiku row reads "Gemini 4 Hydrogen", because Claude Code's haiku jobs run on it in `claude-gemini`.
To choose which Gemini models the menu lists, set `CLAUDE_GEMINI_MODELS`, for example
`export CLAUDE_GEMINI_MODELS="gemini-4-carbon gemini-4-helium"`. The menu change applies only inside `claude-gemini`.
Plain `claude` keeps its normal menu.

When you switch mid-chat, Claude Code asks "Switch model?". Press Enter to confirm.
To resume a Gemini session, use `claude-gemini --resume <id>`, not `claude --resume`.
To see each request live, with its route, model, time and tokens, run `tail -f ~/.claude-gemini/bridge.log`.

## How it works

```
claude-gemini  ->  Claude Code  ->  local bridge (127.0.0.1)  ->  claude-*  models: Anthropic, unchanged
                                                              ->  gemini-* models: Google, translated
                                                                  (Interactions API with a key, or Vertex AI)
```

- The bridge is one file with no dependencies, `~/.claude-gemini/bridge.mjs`. It starts with `claude-gemini` and
  stops when Claude Code exits.
- It listens only on 127.0.0.1, behind a random token for each session. The Gemini key goes only to the bridge.
  With Vertex, the bridge reads your Google login, keeps the access token in memory only and never logs it.
- Claude requests are passed to Anthropic byte for byte, with your own login.
- **WebSearch** while Gemini is active runs on Gemini with Google Search. Claude's own search runs on Anthropic's
  servers, so the bridge answers in the same format instead. It gives Claude Code the search queries, the source links
  and Gemini's summary. Google returns sources as redirect links named after the site. The bridge turns them into the
  real page addresses, so Claude Code can open them with WebFetch.
- **Claude Code's "haiku" jobs** also run on Gemini (`gemini-4-hydrogen`). These are small background tasks and
  subagents that ask for Haiku. The setting applies only inside `claude-gemini`, so plain `claude` keeps Claude Haiku.
- So in a session on Gemini, no model request goes to Anthropic. The only request that does is Claude Code's start-up
  connection check, and it uses no model. Claude models are used only when you choose one, for example `/model opus`.
- Gemini rejects a tool call's follow-up unless its "thought signatures" are sent back. The bridge saves them in
  `~/.claude-gemini/thoughts.jsonl`.

## Good to know

- **Speed.** Each Gemini request takes about 2.5–4 seconds, against about 1 second for Claude. Now and then one takes
  30–45 seconds on Google's side. Tasks with many tool steps feel slower than on Claude.
- **Models.** `gemini-4-carbon` is the default. `gemini-4-hydrogen` and `gemini-4-helium` are somewhat faster.
  `gemini-4-argon` is not available to new API-key projects, but works on Vertex. To change the start model:
  `export CLAUDE_GEMINI_MODEL=gemini-4-hydrogen`.
- **Your default model.** `/model` saves your choice as the default for new sessions. When `claude-gemini` exits, it
  restores your previous default if a Gemini model or the Haiku row was saved. While a `claude-gemini` session is open
  on Gemini, start plain Claude with `claude --model opus`.
- **Tools loaded later.** Newer Claude Code versions load some tools partway through a session, for example MCP tools
  found with ToolSearch. The bridge passes them to Gemini too.
- **Not shown.** Gemini's thinking does not appear in Claude Code.
- **Context.** Claude Code assumes a 1M-token window for Gemini models, which matches Gemini.
- **Web search on Gemini.**
  - Google bills each search query the model runs. Paid-tier projects have a default limit of 1,500 searches a day.
  - Google gives only the site name for each source, not the page title.
  - `allowed_domains` and `blocked_domains` are sent to Gemini as instructions, and the bridge also filters the
    source list.
  - Google's terms for Grounding with Google Search apply.
  - To use Claude's search instead, set `BRIDGE_SEARCH_MODEL=claude-sonnet-5-5`.
- **`/model haiku`** inside `claude-gemini` means `gemini-4-hydrogen`. To keep Claude Haiku there, set
  `CLAUDE_GEMINI_HAIKU_MODEL=claude`.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `CLAUDE_GEMINI_BACKEND` | `gemini-api` | `gemini-api` uses your API key. `vertex` uses Vertex AI with your Google login. `./install.sh --vertex` saves it |
| `CLAUDE_GEMINI_VERTEX_PROJECT` | gcloud's current project | Google Cloud project for Vertex |
| `CLAUDE_GEMINI_VERTEX_LOCATION` | `global` | Vertex location |
| `CLAUDE_GEMINI_MODEL` | `gemini-4-carbon` (`gemini-4-argon` with Vertex) | Model to start on |
| `CLAUDE_GEMINI_PORT` | `4099` | Port to try first (a free one is used if it is taken) |
| `CLAUDE_GEMINI_MODELS` | `gemini-4-carbon gemini-4-hydrogen gemini-4-helium gemini-4-neon gemini-3.8-flash` (with Vertex: `gemini-4-argon gemini-4-carbon gemini-4-hydrogen gemini-3.8-flash`) | Gemini models listed in the `/model` menu, separated by spaces |
| `CLAUDE_GEMINI_HAIKU_MODEL` | `gemini-4-hydrogen` | Model for Claude Code's "haiku" jobs. `claude` keeps Claude Haiku |
| `BRIDGE_SEARCH_MODEL` | (the model the search request asks for) | Model for WebSearch while Gemini is active. A `gemini-*` name searches with Google; a `claude-*` name uses Claude's own search |
| `CLAUDE_GEMINI_HOME` | `~/.claude-gemini` | Where the bridge and its files live |

A variable you set wins over the setup saved in `~/.claude-gemini/config`.

## Troubleshooting

- **Key problems**: see [Problems with a key](#problems-with-a-key).
- **A Gemini error in Claude Code**: the message starts with `Gemini:` and comes from Google. For example, "no longer
  available to new users" means the model is not offered to your project, so pick another.
- **Vertex errors**: "Google login for Vertex failed" means your login expired, so run
  `gcloud auth application-default login`. A 403 that names "Vertex AI User" means you need that role on the project.
  "Access requires an eligible paid billing account" means the model is not open to your project right now, so pick
  another with `/model`.
- **"the bridge did not start"**: look at the end of `~/.claude-gemini/bridge.log`.
- The log never holds prompts, code or keys, so it is safe to share when you ask for help.

## Uninstall

```bash
./install.sh --uninstall
security delete-generic-password -s gemini-api-key   # removes the key from Keychain
```

`--uninstall` also removes the saved Vertex setup. Your Google login stays. To remove it, run
`gcloud auth application-default revoke`.

## Development

```bash
node --test test/bridge.test.mjs    # offline tests: no network, no key
```
