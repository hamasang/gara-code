<div align="right">

[한국어](README.ko.md) · **English**

</div>

# Gara

A **local coding CLI agent** powered by Ollama. It reads and edits files, searches, and runs shell commands to do the work for you. The default UI is in Korean, and it replies in English when you ask in English.

> **Public beta (`0.1.x`)** — suitable for local experimentation and small, reviewable coding tasks. Always review changes and command approvals, especially with smaller models.

- Zero runtime dependencies (Node built-in modules only)
- Backend: Ollama by default, with an optional OpenAI-compatible server
- Streaming output + Markdown rendering
- Tool execution / skills / conversation & file rewind / conversation recap (`/recap`)
- Image input (vision models) · multi-line input + cursor editing
- Lightweight mode for ≤8B models, with constrained context and recovery guardrails
- Automatic release checks and one-command self-update

---

## Requirements

- **Node.js ≥ 20**
- **Git** (used by installation and self-update)
- A local or remote **Ollama** server (default `http://localhost:11434`)

---

## Installation

> The build output (`dist/`) is committed to the repository, so it works even on a PC without build tools.

### Quick install (one-liner · recommended)

> Prerequisites: git and **Node.js ≥20**. GitHub authentication is not required for the public repository.
>
> If Node is too old or global install is blocked (`EACCES`), install Node 20 via **nvm**:
> ```bash
> curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
> export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; nvm install 20
> ```

**Windows (PowerShell)**

```powershell
$d="$env:TEMP\gara-code"; git clone --depth 1 -b release https://github.com/hamasang/gara-code.git $d; pushd $d; npm.cmd pack -s; npm.cmd install -g (gci *.tgz).FullName; popd; rm -r -fo $d
```

**macOS / Linux**

```bash
d="$(mktemp -d)"; git clone --depth 1 -b release https://github.com/hamasang/gara-code.git "$d" && (cd "$d" && npm pack -s >/dev/null && npm install -g ./*.tgz); rm -rf "$d"
```

> If you have already cloned the repo, running `install.ps1` (Windows) or `install.sh` (macOS/Linux) installs it the same way.

Fetches the `release` branch and installs globally **via tarball** (same as `gara update`). After that, update with `gara update`.

Gara checks the `release` branch at startup at most once per day (3-second timeout). If a newer commit is available, it prints a notice without interrupting your task.

---

### Option 1. Clone and install globally (manual)

```bash
git clone --branch release https://github.com/hamasang/gara-code.git
npm install -g ./gara-code
```

Update:

```bash
gara update --check  # check only; does not install
gara update          # check, confirm, and install
```

### Option 2. From source (development)

```bash
git clone https://github.com/hamasang/gara-code.git
cd gara-code
npm install        # install devDependencies
npm run build      # tsc → dist/
npm link           # register the global `gara` command
```

---

## First run / setup

```bash
gara
```

If there is no config file, the setup wizard launches automatically.

```text
Ollama/Open WebUI address [http://localhost:11434]:
Default model [gemma4:latest]:
Open WebUI API key, press Enter if none [none]:
Max agent steps [20]:
```

To reconfigure at any time:

```bash
gara setup
```

The setup wizard walks through 6 steps (language → backend → server → API key → model → agent steps) with arrow-key selection — the model list is fetched live from your server so you pick instead of typing. Esc cancels without saving.

Config file location: `~/.gara/config.json`

---

## Quick start (Ollama)

Interactive mode:

```bash
gara
```

Single command (one-shot):

```bash
gara "Summarize the current project"
gara --yes "Find the cause of the failing test"     # auto-approve file edits / shell commands
```

Options:

```text
-m, --model <name>      temporarily change the model
--host <url>            temporarily change the host
--api-key <token>       temporarily change the API key
--max-steps <number>    max agent steps
-y, --yes               auto-approve file edits / shell commands
-c, --resume            continue the last conversation in this workspace
-h, --help              help
```

---

## Interactive commands

```text
/help                 help
/models               model list
/model [name]         show / change model
/host [url]           show / change host
/key [token]          show / change API key status
/lang [ko|en]         show / change UI language
/doctor               diagnose server connection
/config [show|path]   show settings
/yes on|off           toggle auto-approve
/shell <command>      run a shell command after approval
/skills [name]        skill list / view body
/recap                show a summary of the conversation so far
/rewind [number]      revert conversation + files to an earlier point
/clear                reset conversation context + screen
/exit                 quit
```

### Input helpers

```text
/                 command hints
!cmd              run a shell command directly (e.g. !gradlew assembleDebug)
@<image path>     attach an image (e.g. what is this @/tmp/shot.png)
@clip / Ctrl+V    attach the clipboard image
← →               move cursor left / right
Home / End        start / end of line (Ctrl+A / Ctrl+E)
Backspace / Delete delete char before / at cursor
ESC               cancel while running / press twice when idle to quit
```

### Multi-line input

```text
\ + Enter      newline (does not send)
Alt + Enter    newline
Ctrl + J       newline
Enter          send
```

---

## Image input (vision models)

Write `@<image path>` in your prompt to attach that image to the model.

```text
What is this? @/tmp/shot.png
Tell me the difference between these two screens @a.png @b.png
Describe this screen @clip          # attach the clipboard image
```

- Both absolute and relative paths work; wrap paths with spaces like `@"my folder/a.png"`
- Supported extensions: `.png .jpg .jpeg .webp .gif .bmp`
- **Clipboard image**: use `@clip` (or `@clipboard`), or press **Ctrl+V** while typing.
  - Windows and macOS work with no extra install. **Linux requires `xclip` or `wl-clipboard`.**

> Image input currently targets Ollama vision models. Image input for the OpenAI-compatible backend is a roadmap item.

---

## Recap (conversation summary)

```text
/recap        summary of what was done / current state / next steps
```

---

## Language (i18n)

The UI supports **Korean and English**. It defaults to your **OS locale**, falling back to English.

- Pick a language in the first step of `gara setup`
- Switch instantly with `/lang ko` or `/lang en`
- Or set it with `gara config set language ko|en`

---

## Backend (provider)

The default backend is **Ollama**. You can switch to an OpenAI-compatible server.

```bash
# Switch to the OpenAI-compatible backend
gara config set provider openai-compatible

# Connection settings
gara config set host https://api.openai.com   # base URL (/v1 handled automatically)
gara config set model gpt-4o-mini
gara config set apiKey <API_KEY>
```

- Without `provider` set, it runs on Ollama (default).
- Switch back with `gara config set provider ollama`.
- The OpenAI-compatible backend is currently **non-streaming** (MVP): the response is printed once it completes.
- Prefer a base URL for `host` without `/v1`; a trailing `/v1` is handled without duplication.

### Connection check (`doctor`)

`gara doctor` (or `/doctor`) checks connectivity for the configured backend.

| provider | endpoint |
|---|---|
| `ollama` | `GET /api/version` |
| `openai-compatible` | `GET /v1/models` (status code only) |

---

## Skills

Save frequently used instructions as Markdown, and the agent loads them when needed.

- Global: `~/.gara/skills/<name>.md` or `~/.gara/skills/<name>/SKILL.md`
- Project: `<workspace>/.gara/skills/...`

```markdown
---
name: git-commit
description: Write a commit message for changes following the convention
---

Write the instructions the agent should follow here.
```

---

## Rewind (revert conversation + files)

```text
/rewind          list of points you can revert to
/rewind 2        revert conversation + files to point 2 (just before that request)
```

---

## Tools

Tools the agent uses to do the work.

| tool | description |
|---|---|
| `list_files` | list workspace files |
| `read_file` | read a file (images attached for vision models) |
| `read_file_range` | read only a specific line range of a file |
| `search` | text search (grep style) |
| `edit_file` | find-and-replace edit (shows a diff) |
| `write_file` | write a whole file |
| `apply_patch` | apply a unified diff |
| `git_diff` | show the current workspace diff |
| `shell` | run a shell command |
| `use_skill` | load a saved skill's instructions |
| `update_plan` | track a step-by-step plan for multi-step tasks (shown as a live checklist) |
| `task` | delegate a self-contained subtask to a subagent with its own fresh context; only its final report returns |
| `fetch_url` | fetch a web page or API over HTTP GET; HTML is converted to readable text |

---

## Workspace context providers

Before handling a request, Gara gathers relevant workspace information and passes it to the model. Each provider runs under its own conditions and is skipped silently on failure.

| provider | behavior |
|---|---|
| `rag` | retrieves semantically close chunks from an indexed embedding store (needs `embedModel` + an index) |
| `git` | surfaces currently changed files as context |
| `filename` | matches request tokens against file paths and reads top candidates |
| `symbol` | matches TS/JS declaration (symbol) names against request tokens |

The RAG index needs an embedding model and is built with `gara index`.

```bash
gara config set embedModel nomic-embed-text   # set the embedding model
gara index            # index the workspace
gara index status     # index status
gara index add <path> # add an external path
```

Once built, the index **keeps itself fresh automatically**: before each retrieval Gara compares file mtimes/sizes against the index, re-embeds only what changed (up to 20 files per turn), and purges deleted files — no manual re-indexing. Retrieval queries also blend in your recent messages, so follow-ups like "add a timeout there" still find the right files.

When either the model tag or Ollama/Open WebUI metadata reports 8B parameters or fewer (for example `gemma4:8b`, or `gemma4:latest` whose metadata says 8.0B), Gara automatically enables lightweight mode. Workspace context is deduplicated by file and limited to 3 items / 4,000 characters, and native tool schemas are replaced by a simple JSON action protocol with seven core tools. For servers without a metadata API, override detection explicitly:

```bash
gara config set smallModelMode on    # force lightweight mode
gara config set smallModelMode off   # force full mode
gara config set smallModelMode auto  # detect from model tag/server metadata (default)
```

Lightweight mode also tolerates common small-model mistakes: top-level tool arguments, malformed JavaScript control characters produced through JSON, repeated failed commands, unreachable validation after `return`, and tests whose expected values drift from an explicit request. Exact-contract prompts receive one final requirements audit after verification.

These guardrails improve reliability; they do not make an 8B model equivalent to a larger coding model. Keep tasks focused and state return types, edge cases, filenames, and exact expected values. Multi-file refactors, ambiguous specifications, and complex debugging are better suited to a stronger model.

### Project instructions (AGENTS.md)

Put a `GARA.md` or `AGENTS.md` file in your workspace root to teach the agent project-specific rules — coding conventions, build commands, directories to avoid, anything. It is injected into the system prompt for every conversation (Gara-specific `GARA.md` wins when both exist), and edits take effect from the next conversation. Capped at 4,000 chars.

```markdown
# Rules
- Every JS file must start with: // PROJECT-X
- Run `npm run lint` after every change.
- Never modify the legacy/ directory.
```

### Environment awareness

At startup Gara detects the OS/platform and which common dev tools (python3, node, git, docker, java, go, …) are installed, and tells the model — so it uses OS-appropriate commands and never guesses at missing tools. Read-only probes (`which`, `where`, `command -v`) run without an approval prompt.

### Context auto-compaction

When a long conversation approaches the model's context window, Gara automatically summarizes older messages into a single recap (keeping the system prompt and the most recent turns) so long tasks can keep going without losing the thread.

```bash
gara config set contextWindow 32768   # your model's context size in tokens (default 8192)
```

---

## Safe patch workflow

File edits go through a reviewable flow.

1. Check current changes with `git_diff`.
2. Apply a unified diff with `apply_patch`.
3. `edit_file` results are shown as red/green diff lines.

- Writes outside the workspace are blocked.
- Without `--yes` (or `/yes on`), Gara asks for approval before editing files or running shell commands.

### Security model

Gara can modify workspace files, call configured network endpoints, and execute shell commands after approval. Use `--yes` only in disposable or trusted workspaces, keep API keys out of project files and logs, and inspect diffs before committing. Writes outside the workspace are blocked, but commands you approve still run with your operating-system account's permissions. See [SECURITY.md](SECURITY.md) for reporting and operational guidance.

### Automatic verification after edits

When the agent edits files, Gara runs the project's check command before accepting the final answer — `npm run typecheck`/`build`/`test` (from package.json), `cargo check`, or `go build ./...`. If it fails, the output is fed back to the model to fix (up to 2 retries). Models can no longer claim "done" while the build is broken.

```bash
gara config set autoVerify false   # turn off
```

### Benchmarking models

`scripts/eval.mjs` runs 15 verifiable coding tasks against a model through the real CLI in isolated temp workspaces, and grades the results programmatically. Basics (create/edit files, fix a failing test, shell usage, honesty check, …) plus hard tasks for differentiating stronger models: multi-file bug tracing, cross-file refactoring, constraint obedience (frozen files), and spec-driven implementation. Graders verify that test/fixture files were not modified, so a model cannot pass by editing the test.

```bash
npm run build
npm run eval -- --model qwen2.5-coder:32b                # local Ollama
npm run eval -- --model m --host https://srv --provider openai-compatible --api-key K
npm run eval -- --mock                                   # validate the harness itself
npm run eval -- --model m --task fix-failing-test        # single task
npm run eval -- --model m --runs 3                       # repeat runs: per-task pass rates + median score
```

Local inference is not bit-deterministic even at temperature 0, so single-run scores wobble — use `--runs 3` (or more) when comparing models; flaky tasks are marked in the aggregate.

Prints per-task pass/time/tokens and a score; writes a JSON report for comparing models.

### Always-allow for shell commands

When asked to approve a shell command, press `a` to always allow that command prefix (e.g. `npm test`, `git status`) — it is saved to `allowedCommands` in the config and never asked again. Commands containing shell control characters (`;`, `&&`, `|`, `$(...)`, redirects) always require approval, even when the prefix is allowed.

```bash
gara config set allowedCommands "npm test,git status,ls"   # manage the list directly
gara config set allowedCommands none                       # clear the list
```

### Resuming a session

The conversation is saved per workspace (`.gara/session.json`) after every turn. Continue where you left off with:

```bash
gara --resume   # or -c
```

`/clear` resets the saved session too. Attached images are not persisted across restarts.
- `/rewind` reverts the conversation and files to an earlier point.

---

## Development

```bash
npm install        # install devDependencies
git config core.hooksPath .githooks   # (once) enable the pre-commit hook that auto-builds dist

npm run build      # tsc → dist/
npm run dev        # run src directly via tsx
npm run typecheck  # type checking
npm test           # unit tests (node:test)
```

The source is split under `src/`: `index.ts` (agent/CLI), `llm.ts` (backends), `protocol.ts` (shared types), `tools.ts`, `context.ts`. Tests live in `src/*.test.ts`, and the build output goes to `dist/`.

### Release (release branch)

Develop on `main`, and **only reflect to the `release` branch when publishing**.

```bash
# (first time only) create the release branch
git checkout -b release
git push -u origin release

# every release after that
git checkout release
git merge --ff-only main
git push origin release
git checkout main
```

---

## Project principles

- **Zero runtime dependencies** — Node built-in modules only (`tsx`/`typescript` are devDependencies for tests and builds).
- **Local-first default** — the default backend is local Ollama; an OpenAI-compatible server is optional.
- **Explicit approval for risky actions** — file edits and shell commands ask for approval before running unless `--yes` is set.

---

## Roadmap (deferred)

Not implemented yet; planned for later.

- **Streaming (SSE) output** for the OpenAI-compatible backend (currently non-streaming)
- **Multimodal image input** for the OpenAI-compatible backend
- **MCP (Model Context Protocol)** — currently deferred, not implemented
- Richer **symbol context**

---

## License

Apache-2.0
