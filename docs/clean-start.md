# Clean start: run factory workers without your personal setup

A worker in the factory is a separate AI process that does one job (build, review or fix) from a prompt file. By default a worker started with `claude -p` also loads **your own** Claude Code setup: your global rules and memory, your user hooks, your plugins and skills, and your claude.ai connectors. None of that helps an unattended worker, and the model re-reads all of it on every turn.

A **clean start** gives the worker only the task and the project's own setup. On the benchmark below it cut the cost of a run by a third to two fifths.

**Status.** The numbers below are measured, on one small project, one run each, with the settings written out by hand. The script driver now applies them itself: every Claude Code worker starts clean unless you switch it off (see "In the script driver"). That built-in form, with the worker file the kit installs, ran end to end on two small bench projects (Windows, 2026-11-19): the two-bucket Expo task above cost $1.144 with every worker starting at 7.2K to 7.8K tokens of context, and a one-bucket plain Node task cost $0.17. Both passed their checks.

## Why it saves tokens

A model has no memory between turns. Each turn it is sent the whole conversation again, including everything loaded before the task began. The re-read is cheap per token (cache reads cost about a tenth of normal input), but a worker that takes 99 turns pays it 99 times.

Measured on the same task (a small Expo app, two buckets: a Settings tab and a welcome-card switch). All runs passed lint, typecheck, unit tests and the browser end-to-end test.

| What was measured | Normal | Clean start |
|---|---|---|
| First-turn context of a driver reviewer worker | 56,256 tokens | 7,359 tokens |
| First-turn context of the old factory's manager session | 62,935 tokens | 42,726 tokens |
| First-turn context of an old factory builder subagent | 19,262 tokens | 8,657 tokens |
| Script driver, cost of a whole run | $1.754 | $1.031 (41% less) |
| Old factory, cost of a whole run | $2.008 | $1.338 (33% less)* |

\* The old factory run with a clean start stopped at its last commit and the commit was made by hand. The commit itself uses no tokens.

Where the driver's saving came from (two calls each, same plan):

| Worker | Cost | Cache writes | Cache reads | Turns |
|---|---|---|---|---|
| Builder | $1.184 → $0.854 | 243K → 82K | 3.38M → 2.07M | 93 → 99 |
| Reviewer | $0.570 → $0.178 | 190K → 32K | 718K → 117K | 5 → 22 |

The builder took about as many turns, so its saving comes from lighter turns: an average of about 39K tokens of context per turn before, about 22K after (computed from the totals). The reviewer takes more turns because it now reads files itself instead of handing the reading to helper subagents, and it still costs far less.

**How far to trust this.** One run per row. Earlier repeated runs of the same setup differed by about 16% in dollars and 27% in token equivalents, so a gap smaller than that is noise. The saving also depends on how heavy your own setup is: the benchmark machine had many plugins and connectors. A light setup would save less. Review quality is not shown to be equal: three replays of the same review gave three different blocking verdicts, so one review does not measure it.

## Which orchestrator it applies to

| | Old factory (`/wk-run-factory`) | Script driver (`scripts/factory-run.mjs`) |
|---|---|---|
| Manager | One Claude session reading a skill file | A Node script, no AI model |
| Workers | Subagents started by that session | Separate processes started by the script |
| Where a clean start applies | Once, to the session when it is launched; its subagents inherit it | To each worker, through its command and `env` |
| Needs permissions set by you | Yes, a lot (see below) | Few: the script does the commits itself |

For the old factory the kit cannot do this for a person who runs the skill in their own chat. It is a way to launch the session headless.

## What a clean start changes for Claude Code

Every setting below was used in the measured runs, except the model alias (the runs named an explicit model id).

| Purpose | Setting |
|---|---|
| Skip your user settings, hooks, plugins and default model | `--setting-sources project,local` |
| Skip CLAUDE.md files and saved memory | environment `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` |
| Skip claude.ai connectors | `--settings` with `{"disableClaudeAiConnectors":true}` |
| Hand over no MCP servers | `--strict-mcp-config --mcp-config` with `{"mcpServers":{}}` |
| Skip all skills and slash commands (driver workers only; the old factory is a skill and needs them) | `--disable-slash-commands` |
| List only the tools the role needs | `--tools "Bash,Read,Write,Edit,MultiEdit,Glob,Grep"` (reviewer: `"Bash,Read,Glob,Grep"`) |
| Say which model to use | `--model sonnet` (see the warning below) |

**Skipping your user settings also drops your default model.** In the first test the worker silently ran on a larger, more expensive model. Always name the model.

In the measured runs `--mcp-config` and `--settings` were given as small JSON **files**. Passing the JSON inline in the worker command is expected to work (the driver starts workers without a shell, so there is no quoting problem) but is unverified. The same goes for the alias `--model sonnet`: the runs used an explicit model id.

## What you have to set yourself

Skipping your user settings also skips your personal permission rules. A worker that is refused a command stops or loses turns.

- **Reviewer:** allow `Bash(npm run *)` so it can run lint, typecheck and tests. Without it the reviewer reports that it could not run them.
- **Builder and fixer:** the same allowed tools as before (`Bash(git *) Bash(node *) Bash(npm *) Bash(npx *) Read Write Edit MultiEdit Glob Grep`).
- **No `ANTHROPIC_API_KEY` in the environment.** With it set, `claude -p` bills the API instead of your subscription.
- **Old factory only:** the commit hook asks for `CHANGELOG_BUMP` and `CHANGELOG_ENTRY`. With no terminal it cannot ask, and setting them inline in a command was refused. Set them in the environment that launches the session. The hook rejects a repeated changelog entry, so one fixed value for a whole run stops the second commit; a run with several buckets needs a different entry each time. The script driver does not have this problem because it commits itself.

## In the script driver

**It is on by default.** For every worker whose `tool` is `claude` (or whose command starts with a `claude` program), the driver adds the settings in the table above when it starts the worker: the model, `--setting-sources project,local`, `--disable-slash-commands`, an empty MCP list, connectors off, the tools of the role (the reviewer gets only `Bash,Read,Glob,Grep`), and the two environment variables. It writes the two small JSON files itself, in `.claude/factory/clean/` (git-ignored). Anything your command or the worker's `env` block already sets is left as you wrote it, so you can override one setting without turning off the rest. The driver says what it changed in its output.

**The worker file.** The script-driven level of the factory installs `.claude/orchestrator.json` with a Claude Code builder and reviewer (the fixer is the builder). It is created once; after that it is your file and the kit never replaces it. It has the permissions the measured runs needed: the reviewer may run `npm run *`, so it can run lint, typecheck and tests.

**Per-worker settings:**

| In `.claude/orchestrator.json`, on a worker | Effect |
|---|---|
| no `cleanStart` key (the default) | clean start with the model `sonnet` |
| `"cleanStart": {"model": "opus"}` | clean start with that model |
| `"cleanStart": false` | off: the command runs exactly as written, with your personal setup |

A worker of another tool runs unchanged; if you set `cleanStart` on it, the driver notes that it has no clean start for that tool.

**Windows.** The driver starts workers without a shell, so it cannot start a `.cmd` file. Before any worker starts it checks that each program exists; if it finds only `claude.cmd` (an npm install), it says so and asks for the full path to `claude.exe` inside the package folder (`node_modules/@anthropic-ai/claude-code/bin/claude.exe`). Put that path as the first entry of each command.

**Starting context.** With `--output-format stream-json --verbose` (as in the installed file) the driver records how many tokens each worker carried on its first turn (`startTokens` in `.claude/factory/usage.jsonl`) and warns once per role when it is over 30,000, which usually means a personal setup is being loaded. To see what the clean start saved, the usage report (`.claude/factory/usage.md`) lists tokens and cost per worker. Compare a run with `"cleanStart": false` and one without.

## MCP servers for a worker

A clean-start worker gets no MCP servers, and your claude.ai connectors (Figma, Google Drive and so on) do not reach it:
they load only with your user settings, which a clean start skips. A worker that needs one names it in its own
`cleanStart.mcp`, in the usual `mcpServers` shape:

```json
"builder": { "tool": "claude", "side": "paid", "command": ["claude", "-p", "..."],
  "cleanStart": { "mcp": { "figma": { "type": "http", "url": "https://mcp.figma.com/mcp" } } } }
```

The driver writes only those servers into that worker's MCP file and allows their tools (`mcp__figma`); everything
else stays clean. A server that needs a login (Figma's does) uses the login stored on your machine, so log in once: in
the project folder, put the same entry in `.mcp.json`, run `claude`, type `/mcp`, pick the server and choose
Authenticate. After that every headless worker can use it (checked on Windows, 2026-11-19).

Cost to know about: a server's tool definitions are part of every turn's context. Figma's 45 tools took a worker's
starting context from about 7.8K to about 50K tokens (measured with Sonnet and Haiku; turning on tool search did not
change it). Give a server only to the workers that need it.

An OpenCode worker reads its MCP servers from the project's `opencode.json` instead: add one with
`opencode mcp add figma --url https://mcp.figma.com/mcp`, then log in once with `opencode mcp auth figma`.

## Other tools

Everything above is specific to Claude Code. Other tools have their own ways to start without personal setup, and none was measured. In one OpenCode run with a local model the first call carried about 13K tokens, so there was little to remove. To check your own tool, run one worker and read its first-turn context in the usage figures; if it is large, look in that tool's documentation for how to skip user configuration, plugins and tool servers.

## Not proven

- One run per measurement, on one small project.
- Review quality with a clean start (see above).
- Other tools, other projects, macOS and Linux.
- A bare `claude` as the program (the runs used the full path to `claude.exe`, which is not on that machine's PATH).
