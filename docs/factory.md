# The factory: from an approved plan to pull requests

The factory is an **opt-in layer** on top of the solo, team and org profiles. After you approve a plan, agents
carry it through build, verify, review and commit, and (in `pr` mode) push, open the pull request or a stack of
them, and watch CI. **It never merges and never deploys.** A person merges. It is off in every profile until you
turn it on. The setup asks about it right after the profile and, on a yes, installs the whole layer; to add it to a
project later, run the setup again and answer yes.

Everything here is marked **proven** (it ran for real, and `docs/factory-rehearsal.md` or `docs/factory-spike.md`
has the output) or **not proven** (written from documentation, or never run).

## Starting it

1. Plan with the `goal-first-planner` skill and approve the plan. Each bucket needs a "Done when".
2. Check the controls in `.claude/workflow.json`. The setup sets `factory.mode` to the answer you gave (`local` or `pr`);
   it is `off` when you said no.
3. Start it by hand: `/wk-run-factory` (in Codex: `$wk-run-factory`). The skill refuses to run if you did not ask
   for it in the conversation, because it pushes code. It is marked so the assistant cannot start it on its own: in a
   scripted run (`claude -p`) the prompt must be the slash command itself, `claude -p "/wk-run-factory"`; a prompt such
   as "use the wk-run-factory skill" can be refused (seen in a real run, 2026-11-13). From Git Bash on Windows also set
   `MSYS_NO_PATHCONV=1`, or the shell rewrites the leading `/` into a path such as `C:/Program Files/Git/wk-run-factory`
   and nothing runs (seen once in the same session).

**Unattended runs (`claude -p`).** Nobody can answer a permission prompt, and Claude Code treats everything under
`.claude/` as sensitive: a file-writing tool is refused there, and allow rules for `.claude/factory/**` did not change
that in `acceptEdits` mode (seen in a real run, 2026-11-14). The factory therefore writes its own files through
`scripts/factory-guard.mjs` (`handoff-write`, `pr-write`) and records the review with `--findings-file -`, so a run needs
no bypass. A scripted run needs `--permission-mode acceptEdits` and the shell commands allowed that the skill uses
(`--allowedTools "Bash(git *)" "Bash(node *)" "Bash(npm *)"` plus the file and agent tools); do not switch on
`bypassPermissions` for it, which is meant for a container or a VM (see [permissions.md](permissions.md)).
One real run with these settings (2026-11-16, Claude Code 2.1.322, a small test project, local mode, no remote) built the
bucket, passed `handoff-check`, got an independent review from the `reviewer` subagent, committed through the hooks and
wrote the pull request text. Not proven: `pr` mode in an unattended run, and a bucket with end-to-end tests.

The skill runs `node scripts/factory-guard.mjs preflight` first. If it says `not ready`, it shows the problems and
stops without changing anything (a dirty tree, a bucket without "Done when", an unsupported host).

## What it does, per bucket

1. A branch `factory/<id>-<name>`. The first branch of a plan starts from the checkout, so the driver stops when the
   checkout has commits and changes the default branch does not (they would end up in the plan's first pull request).
   Switch to the default branch, or set `FACTORY_START_HERE=1` to build on them on purpose. What an earlier plan in the
   same folder left behind is not used: its saved progress is archived, and a source in `.claude/sources.json` that names
   no design node of the new plan is skipped, with its saved results moved to `.claude/factory/other-plan-sources/`.
2. A fresh `factory-builder` subagent builds the bucket, runs the checks and fixes its own failures (at most 3 rounds
   inside its run). It edits files and runs commands; it never commits, pushes or switches branches. It writes its
   full report to a **handoff file** (`.claude/factory/handoff/<bucket>.md`, git-ignored) and replies with a few lines
   and a status line, so the orchestrator does not carry the report in its own context.
3. The orchestrator verifies by itself, once per bucket (lint, types, tests, and any command on the bucket's "Verify by"
   line, in one batched call) and does not trust the builder's report. `factory-guard.mjs handoff-check` confirms the handoff is
   complete. For a bucket marked `E2E: yes` it also runs the end-to-end command.
4. A fresh `reviewer` subagent reads the staged change and the handoff. Every blocking finding and every finding tagged
   `[bug]` (wrong behaviour: a race, a missed case, a broken test) goes back to a builder and is verified and re-reviewed
   (at most 3 rounds); only `[nit]` findings (style, taste) may remain, and they are listed in the PR. **No known bug is
   left for the PR text.** Before anything is built, `factory-guard.mjs baseline` records which project checks already
   fail, so a pre-existing failure is named as such in the PR and a check that passed at the start must still pass.
5. One commit per bucket, through the normal hooks (never `--no-verify`).
6. After the last bucket: `local` mode writes the PR text to `.claude/factory/pr-<id>.md` and stops. `pr` mode
   runs `push-check` (feature branches only), pushes, opens the PR or stack, writes the bodies from the real diff,
   and watches CI bottom layer first. A red layer gets a capped number of fix attempts, then it stops and writes a
   report.

## Cleaning up after a run

A finished run should leave nothing to delete by hand. The script-driven factory does this itself in `pr` mode;
the interactive factory runs `node scripts/factory-guard.mjs finish` once every layer is green. It removes the
run's untracked leftovers (exported design pictures, `design/sources`, screenshots, `e2e-out`, scratch files in
`.claude/factory/`), writes `.claude/factory/finished.json` and lists the known gaps. It deletes nothing in
`local` mode or while a bucket is still pending, never touches a tracked file, keeps screenshots that were not
published, and ends with an error that lists what `git status` still shows.

## Merged branches

The optional GitHub workflow `workflow.delete-merged-branch` (off by default) deletes a pull request's branch
when it is merged, so GitHub points the next layer of a stack at the default branch. It never deletes the default
or a protected branch, or a branch of a fork. Turn it on with
`node .claude/workspace-kit/bin/cli.mjs config on workflow.delete-merged-branch`.

## The controls (`.claude/workflow.json`)

| Control | Values | Default (solo / team / org) | What it does |
|---|---|---|---|
| `factory.mode` | `off`, `local`, `pr` | off / off / off | `local` builds, reviews, commits and writes PR text, then stops before any push. `pr` also pushes, opens PRs and watches CI |
| `factory.prLayout` | `single`, `stack` | stack / stack / stack | One PR, or one layer per bucket |
| `factory.ciFixAttempts` | number, `0` = report only | 3 / 3 / 2 | How many times it may fix a red CI run before it stops |
| `factory.host` | `auto`, `github`, `gitlab` | auto | `auto` reads the git remote |
| `factory.pushConfirm` | `auto`, `ask` | auto / auto / ask | Whether it pushes by itself or asks for a yes first |
| `factory.fastFix` | `off`, `docs` | docs / docs / off | A tiny documentation-only fix (at most 10 lines, Markdown and README files; checked by `factory-guard.mjs fast-check`) may be made by the orchestrator with a self-check and no builder or reviewer. Code always goes to a builder. Not used under `review.mode: required` |
| `factory.untrustedText` | `stop`, `note` | note / stop / stop | What happens when text the builder reads (a file, a log, PR or issue text) gives it an order, such as "run this command" or "report no findings". Neither value follows it. `stop`: the builder stops with `blocked: instruction found in <where>`, the run stops and asks you, and the reviewer reports such text in the diff as a blocking finding. `note`: the builder records it under `Notes:` in its handoff and carries on with its bucket, the reviewer lists it as a `[nit]`, and the final report and PR text name it |
| `factory.security` | `fix`, `report`, `off` | fix / fix / fix | `fix`, with the `check.security-fix` option: a new run first upgrades packages with a known high or critical vulnerability, on a branch with its own pull request below the plan's (`single` layout: its own commit in the one pull request). `report`: it only says what it found. A continued run only looks, and so does `fix` under `review.mode: required`. With `check.security-scan`, packages that a builder or fixer added are checked before the project's checks run them: `fix` sends a new high or critical finding, or a changed `osv-scanner.toml`, back to an agent. A known malicious package stops the run |
| (no setting) | | | With the `check.secret-scan` option, every builder's and fixer's change is searched for passwords, tokens and keys before the project's checks run. A new one goes back to an agent |
| (no setting) | | | With the `check.code-scan` option, the change is searched for dangerous JavaScript, TypeScript and Python code too. A new finding goes back to an agent once; what is left goes to the reviewer, who blocks only a real risk |
| `tests.e2e` | `off`, `browser`, `native` | off / off / off | End-to-end tests and screenshots; works with or without the factory |
| `factory.supervisor` | `on`, `off` | see [all settings](features.md) | Script-driven only: a short worker for a blocker no known repair covers ([autonomous-mode.md](autonomous-mode.md)) |
| `factory.supervisorCalls` | number, `0` = no limit | 0 | How often the supervisor may be asked |
| `factory.supervisorBudgetUsd` | number | 1.5 | Money cap of one supervisor call |

The full table, with the other controls, is in `docs/workflow-profiles.md`.

## Checking a design

A bucket that implements a design links it, and that is all the plan has to say:

```
- Figma: https://www.figma.com/design/<file>/App?node-id=28-11
```

Before the first bucket the script reads the linked frames (it needs `FIGMA_TOKEN`) and fills in the rest in memory
(`scripts/plan-complete.mjs`; `PLAN.md` is not edited): the folder `design/<bucket name>`, one reference picture per
screen, named by its width and theme (a frame or section with "dark" in its name is the dark theme), and `E2E: yes`.
With end-to-end tests off, or no `# e2e` command in AGENTS.md, the bucket is built without the comparison and a note
says so. A badly written technical line is a note too, never a stop.

The lines can still be written by hand, and then they win:

```
- Design: design/home (screenshots: home-*, hero-*)
- E2E: yes
```

The whole end-to-end suite runs for every bucket, so `e2e-out/` holds the screenshots of every spec. The bucket keeps, compares and
publishes only its own: the prefixes in `(screenshots: ...)`, or on a line of their own, `- Screenshots: table-*, sort-*`. A bucket
that names none keeps them all.

Two more plan lines keep end-to-end tests honest. The Intent Anchor has an `Entry point` (the route a user opens first), and each
`E2E: yes` bucket should have a `Journeys:` line (optional; the clicks from the entry point to what it builds, for example
`open / -> tap Strategies tab -> sort by Price`). The e2e tests start at the entry point and click through, so a screen that nothing
links to fails its own test. The preflight notes a plan that has no entry point or a bucket without journeys; it does not stop the run.

The script-driven factory also audits the plan against the saved design values, after reading them and before the first bucket. It
warns, and never stops the run, about:

- a frame of the sources that no bucket names and no "Out of scope" line mentions;
- an Intent Anchor that does not say what the start page (`/`) shows;
- a screen width or a quoted label in the plan that no frame has (a text the design does not have yet is listed too);
- a design bucket that does not say which widths to compare, and a bucket about a `shared` component that does not name every drawn
  width or say `not compared`;
- a number of navigation items or tabs that differs from what the nodes named like that draw in the bucket's frames.

The warnings and the table of frames and buckets are in `.claude/factory/plan-audit.md`; `node scripts/plan-audit.mjs` runs the audit
alone, without calling Figma. Other counts (rows, columns, cards) are not compared.

The folder holds one reference image per viewport and theme, named like `web-1440-light.png` and `phone-360-dark.png`; the
bucket's e2e test saves one screenshot per viewport and theme, named like `home-web-1440-light.png`. The optional
`screenshots:` list keeps other screenshots (a starter tab, say) out of the check. `scripts/design-guard.mjs` pairs each
screenshot with the reference **of the same viewport and theme** (`mobile-360` and `phone-360` count as the same viewport; a
viewport with no reference in any theme is left out of the check when the folder has references for another viewport, so a phone
bucket whose e2e test also runs at web width is not stopped by the web shots), and the factory enforces five things:

1. **Every variant has a pair.** A screenshot with no reference (a light screenshot, dark references only) or a
   reference with no screenshot (the build never produced that theme) is a problem.
2. **The review compares every pair.** The reviewer prompt lists the pairs; the report must list each one under
   `Compared:`. The driver also reads the worker's own log (Claude Code and OpenCode formats) to see that a screenshot and
   a reference of each variant were really opened. A review that leaves a pair out is sent back up to twice, then the run
   stops. A light screenshot compared with a dark reference does not count. A bucket with more pairs than
   `limits.reviewPairsPerCall` (unset: 6, or 3 when the reviewer is a local model) is reviewed in several calls, each with the reviewer's own budget and time limit:
   the first reviews the code and its pairs, the others only their pairs. Their findings are added up, only a part that left a
   pair out is asked again, and nothing is committed while a pair is not compared. More pairs mean more calls and more cost.
   Which pairs: the pictures named in the Design line's `(screenshots: <prefix>*)`; without that, the pictures named after a
   Design folder (`design/dcf-simple` gives `dcf-simple*`, then `dcf*`), and all of them only when none matches. A part that
   finished is kept in the run state, so a stop in part 4 of 9 does not repeat parts 1-3. After a fix, a part that only
   compares pictures is not asked again when its pictures are byte for byte the same and its report was clean; the part that
   reviews the code always is. The same finding named by two parts counts once. A reviewer or fixer whose model server
   answers with an error (HTTP 5xx, a dropped connection) is asked again, twice at most.
   `limits.maxBucketSteps` (unset: 8 for a local builder, none for a paid one) is the most numbered steps plus design nodes a
   pending bucket may have before the pre-run check warns that the builder will compact its context; above twice that number
   it warns that the bucket will probably fill the context and run out of time (it did, for hours, in a measured run).
   The planner sizes buckets by it.
3. **No false "there is no light reference".** A review that claims a reference does not exist while one does is sent back.
4. **Written rules are checked against the references.** A line such as "the phones always use the dark palette" while
   light references exist is shown to the reviewer and in the output as a `design warning:`.
5. **A conflict is the user's decision.** If a written rule and an image disagree, the builder stops with `blocked: spec
   conflict` and the reviewer reports a blocking finding tagged `[spec-conflict]`; the run stops and asks you, and no fixer
   sees it.

The old
manager skill runs the same checks by hand: `node scripts/design-guard.mjs pairs ...` before the review and
`node scripts/design-guard.mjs verify --review <file> ...` after it (see `skills/run-factory/SKILL.md`).

## Stacked pull requests: one run is one stack

Every bucket of a plan becomes one pull request, and **the pull requests of one run are always one stack**: the first
targets the default branch (`main`), each next one targets the branch of the layer below it, and a person merges them
from the bottom up. The first layer targets the default branch, not the branch the run started on, because a stack whose
first layer targets a side branch folds into that branch when it is merged and nothing reaches `main`; the commits of the
start branch that `main` lacks (the kit and the run's settings) travel with the first layer when the run was started with
`FACTORY_START_HERE=1`; without it such a start stops. Delete each branch after its
merge (see below): GitHub then retargets the next layer to `main`. Each layer contains the one below it, so merging in that order cannot conflict, whatever order the
layers are reviewed in. Work that does not build on the plan's other buckets belongs in its own plan and run, which gets
its own stack; the factory never opens independent pull requests for the buckets of one plan.

On GitHub the script-driven factory opens each layer with the right base, then links the branches into a GitHub stack
with `gh stack link --base <default branch> <branch-1> <branch-2> ...` (the GitHub CLI extension:
`gh extension install github/gh-stack`), and gives every PR body a **Stack** section with its layer and the merge order.
The interactive factory builds the stack with `gh stack init`, `add` and `submit`. If the extension is missing or linking
fails, the pull requests stay stacked by their base branches and the run says how to link them by hand. GitLab has no
stack object: a chain of merge requests is the stack.

GitHub's documentation (stacked pull requests are a GitHub preview feature; all branches must be in one repository):
[creating stacked pull requests](https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/creating-stacked-pull-requests),
[quickstart](https://docs.github.com/en/pull-requests/get-started/stacked-prs-quickstart),
[reference](https://docs.github.com/en/pull-requests/reference/stacked-pull-requests),
[`gh stack` commands](https://docs.github.com/en/pull-requests/reference/stacked-prs-cli-commands) and the
[gh-stack project](https://github.github.com/gh-stack/).

## Hosts

| Host | Stack | Status |
|---|---|---|
| GitHub | A GitHub stack: the interactive factory uses `gh stack init`, `add` and `submit`; the script-driven one opens each layer with `gh pr create` and then runs `gh stack link`. Chained PRs where the extension is missing | `gh stack init`, `add` and `submit` **proven** on a scratch repo (v0.3.0). `gh stack link` after `gh pr create` **proven** on a private test repo: three PRs opened with their own bodies and screenshots, then linked; GitHub's API reported them as one stack of 3 (positions 1 to 3), each body with one Stack section. The chained fallback (extension missing) is tested with a stand-in `gh` only |
| GitLab | Chained merge requests through `glab` (interactive factory only) | **Proven** for the interactive `/wk-run-factory` on gitlab.com (red bottom layer, fix, no-force restack, green). A self-managed server is supported by design and **not tested**. The script-driven factory does not support GitLab |

Where the stack tool is missing, a lower-layer fix is propagated by merging the lower branch into each upper one,
bottom to top, with a normal push. The factory never force-pushes.

## End-to-end tests and screenshots (`tests.e2e`)

- `browser`: Playwright in a headless browser. **Proven** (Playwright 1.65), including a live factory run with an
  `E2E: yes` bucket and screenshots in the PR body. Set it up once with `node scripts/e2e-setup.mjs` (prints the plan;
  `--yes` installs Playwright and Chromium, writes a config and a first test, and adds the `# e2e` command).
- `native` (experimental): Maestro against a platform you supply and run (Expo, Android Studio, Xcode or a device). The recipe is
  written from the tool's documentation. **Not proven** on a device, and the factory never calls it verified.
- Preflight notes phone testing the run cannot do: a plan that names Maestro while `tests.e2e` is not `native`, and a
  `native` run with no `maestro`, or neither `adb` nor `xcrun`, on the PATH. It is a note and does not stop the run.
- Screenshots go to a separate `factory-screenshots` branch, linked by commit SHA in the PR body. The PR says the
  images were published, not seen in a browser.

## Carry-forward ledger

The script-driven factory keeps what a review leaves open: a `[bug]` left after the fix rounds, a problem in old code, a finding
marked `unverified` or `Cannot verify`, and each `Not checked` line. Each item gets an ID (`L1`, `L2`) and the bucket it came from,
in `.claude/factory/ledger.md`. The next reviewer gets the open items and closes each one with what it checked, or lists it as open;
an item it does not answer stays open. The pull request and the final report list what is still open.

A `[bug]` or a finding in old code still open one bucket after the next holds that bucket's commit. Only you can answer it:
`accepted` closes the item for good, `keep open` lets commits go on and keeps listing it. What nobody could check (`unverified`,
`Cannot verify`, `Not checked`, such as a real device) never holds a commit: it stays listed for you.

You do not write any file. A stop with a question for you (an old ledger item, a blocked builder, a conflict between the written
spec and the design) leaves it in `.claude/factory/question.json`; the assistant that started the run asks you in its chat and
starts the script again with your reply:

```
node scripts/factory-run.mjs --answer "L1: accepted" --answer "L2: keep open"
```

The script saves the reply in `.claude/factory/answers/<bucket>.md`; the ledger marks it as given by "an answers file". It cannot
tell who decided, so the driver skills forbid an assistant to pass anything you did not say.

With `"autonomy": "full"` in `.claude/orchestrator.json` a `[bug]` that would hold the commit is first sent to the fixer, once,
with the checks and the review run again; only a bug still open after that holds the commit. An older finding in code the
bucket did not change is kept open by the autonomy rule instead: the run goes on, says so, and the ledger and the pull
request's Known gaps list the item as yours to decide at the end.

## Red check of a test-first bucket

For a bucket marked `TDD: yes`, the script itself runs the bucket's new and changed tests against the code from before the
bucket, in a temporary copy (`git worktree`) outside the project, with the dependencies restored from the lockfile. When the test
command fails there, and passes there without those tests, the tests are proven to have failed before the change; the reviewer is
told so and reads the output (`.claude/factory/logs/<bucket>-red-check.log`). When they pass on the old code, the reviewer is told
to report it as a `[bug]`. End-to-end tests are not part of it.

## What a worker leaves running

A server or watcher that a worker or a check started and did not stop is ended when the call is over, and named in the run log
(Docker, WSL and the model server are left alone). A worker that has written its handoff and then stays silent for
`limits.handoffQuietSeconds` (default 300) is ended the same way, so the run does not wait for its time limit.

## Interaction crawl

`node scripts/interaction-crawl.mjs` clicks through the running app without a model and lists dead controls, column
headers that explain nothing, text cursors on controls, tables whose headers are not marked, desktop tables that
leave more than a tenth of their frame empty or are cut off (`crawl.minFill`, 0.9), and pages that scroll sideways.

- It runs the project's Playwright with a temporary config (`.factory-crawl/`, removed afterwards) laid over
  `playwright.config`, so the server and address are the project's.
- It starts at the first page, follows links and tabs, and tries each control in a fresh browser context. The widths
  360, 740 and 1920 run side by side.
  While it clicks, only `GET` requests to the app's own server leave the page.
- A control seen at several widths whose font, text or background colour, corner radius or height differs is listed
  under "Differences between widths". Many are intended; compare them with the design.
- It writes `.claude/factory/crawl/crawl.md` and `crawl.json`. Read the first line: it says how much was visited.
  A control it cannot find (no role, no link) is not tried.
- Settings, all optional, under `crawl` in `.claude/orchestrator.json`: `routes`, `widths`, `maxRoutes` (20),
  `maxControls` per screen (60), `timeBudgetSeconds` (1800).
- Findings are hints, not proof: a change too small to see reads as "nothing happened".

In a factory run the crawl follows the checks of every bucket with `E2E: yes`, a `Design:` line or a `Figma:` link, when `tests.e2e`
is `browser` and the project has a `playwright.config`. One extra run before the first such bucket records what is
already there. Findings that are new with the bucket go to one fixer round; the reviewer and the pull request get the
list. Findings never stop the run. A review fix round that is not the last one does not crawl; the crawl runs once the review is clean, or before the last review. Each run takes as long as the crawl does: it probes every control (up to 60 per screen) of up to 20 routes at three widths, each control in two fresh browser contexts, so a small app took about 20 minutes with a busy machine (an estimate of about 9 minutes on a 48-screen app was not measured). The crawl's own time budget is `crawl.timeBudgetSeconds` (1800), the limit for the whole step is `limits.crawlTimeoutSeconds` (2700), and `"crawl": false` in `.claude/orchestrator.json` switches it off. While it runs, the log says every 5 minutes that it is still running and how long the limit is, and when it ends it says how long it took and where its report is.

## Other AI tools

Subagents and hooks are Claude Code features. In Cursor, Codex, OpenCode and Cline the factory runs as a
**single agent**: the same steps as separate passes, with no fresh context and no independent reader. The review is
a labeled self-review (`record --self-review`), which the gate does not count under `review.mode: required`, so the
push stops and asks you. Only OpenCode was run here, on Windows
([results](other-tools-checklist.md#5-results-so-far)); Cursor, Codex and Cline were **not run**, and the adapters were
written from documentation dated 2026-11-11. See `adapters/`.

## Script-driven (experimental)

The `script-driven` level of the factory adds `scripts/factory-run.mjs`: a Node script that carries the approved plan
through build, checks, review and commit with no AI manager. It starts a worker (Claude Code by default, or a local
model) in a fresh process for each build, fix and review step, and judges the result by the handoff file and the
project's checks. Its workers are listed in `.claude/orchestrator.json`, which the level installs with Claude Code
workers that start clean, without your personal setup ([clean-start.md](clean-start.md)). A worker does not get the
secret-looking variables of your shell (vendor keys, tokens, database addresses); it keeps the keys of its own model
provider, any variable its command or config refers to, and those its `"passEnv": ["NPM_TOKEN"]` names. Start it by hand with
`/wk-run-factory-driver` (or `node scripts/factory-run.mjs`); the skill only starts the script, waits and reports.
`--detach` starts the run as a process of its own, so closing the terminal or an assistant ending its task does not end
it; `--wait` blocks until that run ends and prints its output, and can be run again. In
`local` mode (the level's default) nothing is pushed. With `factory.mode` `pr` it pushes the branches and opens one
GitHub pull request per branch, each targeting the branch below it, then links them into a GitHub stack with
`gh stack link` when the extension is installed (see "Stacked pull requests" above); with
`factory.pushConfirm` `ask` it first stops with the list, and `--push-approved` continues. `--local` forces a local run.
For workers on a local model server, start it with `/wk-run-factory-driver-local` instead: it first runs
`node scripts/local-llm-check.mjs --all-local`, which asks the server for its model list and stops with a plain message if
the server does not answer or the model is not loaded, and then starts the same script with `--all-local`: every step runs
on the local model, so a paid worker in `.claude/orchestrator.json` (a Claude reviewer, say) is replaced by the local
builder's for that run, and the file is not changed. To pay for some of the steps, use `/wk-run-factory-driver`, which
follows the file as written. (`--require-local-workers` instead refuses to start while a worker is paid, unless
`"allowPaidWorkers"` names its role.) Who builds, reviews and supervises is set with `node scripts/factory-workers.mjs`, which setup runs from your answers
(Claude Code or OpenCode; other tools are written by hand and are untested). A local OpenCode builder or fixer gets no
subagents unless its worker says `"subagents": true`: the subagents of one worker share the model server's one memory pool,
and several at once made it drop requests and read the whole prompt again.
Notes from the measured local runs (a 35B model on one 32 GB GPU):
- **Give the server enough context.** Start it with at least 131072 tokens (`--max-seq-length`). At 65536 a builder filled the
  window, kept cutting its own history and re-reading the task, and the bucket ran out of time. The run asks the server at its
  start and prints a `Warning:` when the context is below that, and again when a call used 95 percent of it.
- **Run the server with one slot** (`--parallel 1`, the same context). The factory runs its workers one at a time. With two
  slots on one shared cache (`--kv-unified`), a reviewer with a long prompt and pictures ran the cache out
  ("failed to find a memory slot", HTTP 500 "failed to process mtmd chunk"), twice in one run. The local check warns when
  the server reports more than one slot.
- **Watch the GPU memory.** A browser or another program that takes the free memory makes the server crash or crawl; the
  warning above also names little free memory. Do not let the driver spill the model into main memory.
- **Plain `unsloth start opencode` loads your personal Claude Code skills** into OpenCode's first call. The factory starts
  its workers clean (see `docs/clean-start.md`); start OpenCode by hand only for the planning conversation, and expect the
  skills list to be long there.
- **The script keeps its own UTF-8 copy of its output** in `.claude/factory/run-log.txt`, each line starting with the time it
  was written (`[HH:MM:SS]`), so a long silent step shows as a gap. A PowerShell `>` redirect re-encodes
  the output (UTF-16 or broken dashes); read the log file, not the redirected one.
Then it watches CI on each pull request, bottom up (`gh pr checks --watch`): a red run goes back to a fixer with the
cleaned failed log, through the usual checks, review and commit, up to `factory.ciFixAttempts` times per branch; the
layers above a fixed one are restacked by merge. It never merges or force-pushes, and does not support GitLab yet.

The checks of a bucket are the commands in the Commands block of AGENTS.md plus what `package.json` has on top: a lint,
type check, test or build script the block leaves out, and every `check:*` script (not one that fixes or watches).
The plan does not have to name them. They run once before anything is built; a command that does not exist stops the run
right there. A command that cannot pass yet for a known reason gets `expected to fail until <what>` in the comment
on its line in `AGENTS.md`: it still runs, but its failure does not count; remove the words once it should pass.
Claude workers are allowed to run them, with any package manager. Commands in
backticks on a bucket's "Verify by" line (optional) run like the checks, and the rest of that line is the reviewer's checklist;
`PLAN.md` is read again before every check, so a command added during the run is run too. With
`tests.e2e` on, an `E2E: yes` bucket gets the e2e command from AGENTS.md after the checks pass; its screenshots are kept in
`.claude/factory/shots/<bucket>/` for the reviewer, and a missing browser, emulator or device stops the run with its name.
A Playwright e2e command runs with `--workers` fitted to the free memory: one for each free gigabyte less one, from 2 to 8
(`limits.e2eWorkers` sets a number instead; each worker is a browser of about ten processes, and without a cap Playwright
starts half the machine's cores). A command that already says `--workers` keeps its own. A run that ends (closed window, Ctrl+C, a crash) also ends the
test processes it started, and a start with less than 6 GB of free memory says so.
A review finding in code the bucket did not change is listed for you, not fixed. A worker that commits or switches
branches, or a fix that leaves a failure exactly as it was, stops the run. Each run ends with a short summary in
`.claude/factory/summary.md`, and each branch gets its pull request text in `.claude/factory/pr-<id>.md`: a worker
(the optional `writer`, or else the reviewer's command) writes the title and what changed, and the script adds the
Verification and Known gaps sections from what it ran and found, so none of them is dropped or invented. Worker settings and other tools:
[other-tools-checklist.md](other-tools-checklist.md).

A file that git tracks although `.gitignore` lists it is a local setting as a rule: the driver leaves it out of the
bucket's commit, says so, and lists it under Known gaps; a change to it does not stop the next start either. A worker
that runs past its time limit is ended with everything it started (`taskkill /T` on Windows, its process group
elsewhere). `"ports": [4173]` in `.claude/orchestrator.json` names the ports of your preview and test servers: after a
time-out, what still listens there and started after the worker is stopped, and anything older is only named. A new
start prints when and why the run stopped last, keeps that report as `report.stale.md` and removes the older ones; times
are shown in local time and in UTC.

Builder, fixer and reviewer prompts carry a "Project conventions" block: the sections of `CLAUDE.md`, `AGENTS.md` and
`README.md` whose heading names conventions, structure, architecture or where a new file goes (at most 6000 characters),
and a note when there is none. The preflight notes an Intent Anchor without a `Conventions` line. A
``**Layout check:** `node scripts/check-layout.mjs` `` line in the Intent Anchor (your own script or lint command) runs
for every bucket after the "Verify by" commands, and a failure goes to a fixer. A check that already fails before the run
sends nothing back, so make it look at new and changed files only.

Time limits: a bucket may carry a `- Time limit: 45 min` line (or `h`, `s`), which applies to each of its build and fix
calls. Without one the worker's `timeoutSeconds` applies, raised to at most twice that when the finished builds of other
buckets came close to it (one finished build is enough). A builder that ran out of time after it had changed files gets one
more try on top of `limits.maxAttempts`, because it was working, not stuck. The next builder or fixer after a time-out is told
how long the last one ran, what it did last and where its log is. Each check has its own limit (`limits.checkTimeoutSeconds`, default 600; `limits.e2eTimeoutSeconds`,
default 7200) and leaves its whole output in `.claude/factory/logs/<bucket>-check-<name>.log`. After two time-outs of a
bucket the supervisor is asked for the cause and a split. The preflight warns about a pending bucket with far more numbered
steps and design nodes than any finished one.

It also warns about a file, folder or function in backticks on a pending bucket's "Steps" that the code does not have,
unless a step marks it as new ("new", "create", "add"). Names written in plain prose are not checked. The design checks
compare each table's column set and scroll width with its node in `design/figma-spec.json`, not only the screenshots.

## Unattended runs (autonomous mode)

A run can go from the approved plan to the pull requests without anyone answering a question. The plan carries a
`## Decision policy` (source order, the minor questions the run settles itself, the hard stops); a worker applies it and records
`Decision:` on a `Notes:` line, and the pull request lists those under Known gaps. `"autonomy": "full"` in
`.claude/orchestrator.json` (the script driver) or `node scripts/factory-manager.mjs` (the AI manager, started clean and without
permission prompts) lets the agents work with a short deny list that nothing switches off. A usage limit of the account is
reported as one and the run continues from its saved state after the reset (the launcher and the driver wait for a reset up
to 6 hours away). It is off by default:
[autonomous-mode.md](autonomous-mode.md) has the rules, the deny lists, what was checked and what was not, and
[design-sources.md](design-sources.md) says how the exact numbers of a design are saved before the first bucket.

## Resuming

If every bucket is built and factory pull requests are open (after a CI outage, a closed session or a stop), switch to
the **top branch of the stack** (the one whose `PLAN.md` shows the buckets done) and start `/wk-run-factory` again: the preflight reports `resume` instead of "every bucket is done", and the run goes straight to
watching the pull requests of that stack (the current branch and its ancestors, not another run's), lowest layer first,
with the attempt counts kept in `.claude/factory/state.json`. (GitHub only so far.)

## The final sweep (script-driven)

After the last bucket, and before anything is pushed, the script writes `.claude/factory/final-sweep.md`: how many
design frames of the saved values were built, which were not (their bucket is not done, or no bucket names them), which
built ones have no screenshot of their own (matched through the bucket's `Design images:` line), and what the last
interaction crawl found. The app is clicked through once more only when something was built after the last crawl. The
same text goes into the pull request text of the top branch. It reports and never stops a run; a project with no design
values and no crawl has no sweep. Design pairs a reviewer has not opened never reach this point, because the review
step does not let them through.

## Other stacks (script-driven)

The script runs the project's own commands, so a backend in Python, C#, Go or another language goes through the same
steps. What it knows by name:

- Commands: in the Commands block of `AGENTS.md`, a comment (`# test`) names any command. Without one the usual ones are
  recognised: `pytest`, `ruff check`, `flake8`, `pylint`, `mypy`, `pyright`, `python -m build` (also after `uv run`,
  `poetry run`), `dotnet test`, `dotnet build`, `dotnet format --verify-no-changes`, `go test`, `go vet`, `go build`,
  `golangci-lint run`, `cargo test`, `cargo clippy`, `cargo build`, and the npm-style script names.
- Test files the reviewer is told to check when a bucket changes them: a `test`, `tests`, `__tests__` or `e2e` folder, a
  `*.Tests` project folder, `test_*.py`, `*_test.py`, `*_test.go`, `*_test.rb`, `*_spec.rb`, `*Tests.cs` (also `.java`,
  `.kt`, `.php`, `.swift`) and `*.test.*` / `*.spec.*` in JavaScript and TypeScript.
- Restoring dependencies after a builder reports them broken, from the files at the project root: the JavaScript
  lockfiles, `uv.lock`, `poetry.lock`, `Pipfile.lock`, `packages.lock.json`, a `.sln` or `.csproj` (`dotnet restore`) and
  `go.sum`. A project with two stacks gets both. Nothing is installed from a `requirements.txt`, and lockfiles in
  subfolders are not looked for.
- The screen checks (screenshots, design comparison, interaction crawl) apply only to a bucket with `E2E: yes`, a
  `Design:` line or a `Figma:` link. The crawl also needs `tests.e2e` set to `browser` and a `playwright.config`; when such a bucket gets no
  crawl, the run says why. A bucket without a design line that changed only backend files (tests and text aside) is not
  clicked through again. JavaScript, TypeScript and template files never count as backend only, so give a bucket that
  changes a server-rendered page through code alone a `Design:` line or a `Figma:` link if it should be crawled.

## The diagnoser (script-driven)

When review findings are still open after two fix rounds, the script asks one more worker before the third: the
diagnoser. It only reads. It gets the open findings, the staged change and the last handoff, and, where the project has
them, the screenshots of the build, the design images and the styles the interaction crawl measured (buttons, links,
tabs and column headers only). A backend project gets none of the screen evidence. Its answer, an instruction naming
the place, the change and why the earlier attempts missed, goes to the third fixer, is saved in
`.claude/factory/diagnosis/<bucket>.md` and is shown in the report if the bucket still stops. It is called once per
bucket. It runs the reviewer's command with `--max-budget-usd` raised or set back to 1.5, where the command has that
option; a `diagnoser` entry under `workers` in `.claude/orchestrator.json` replaces it. A diagnoser that changes a file
stops the run; one that fails or prints nothing leaves the third round as it was. Failures of the checks themselves do
not call it, only review findings.

## Stops and limits

It stops, without asking, when preflight fails, a builder reports `blocked`, verification or review still fails
after 3 rounds, `push-check` refuses, you do not say yes to a push, a command fails twice in the same way, or CI is
red at the cap. It then writes `.claude/factory/report.md` with the reason and the real output, and leaves
everything as it is.

## What has not been run

a `single` layout in `pr` mode; a builder returning `blocked`; a review with blocking findings across the 3-round limit; the
counter's stop with a positive cap after real fix attempts (the live counter stop used `ciFixAttempts: 0`; the other live
stops were the agent's judgment about a check that needs an outside approval); the `--self-review` block in a real push; a separate yes for each fix push under `pushConfirm: ask` (the skill
asks now; not run); the diagnoser with a real model (fake workers only); native e2e; Cursor, Codex and Cline (for OpenCode see `docs/other-tools-checklist.md`). The unit tests cover
the guard script; the live runs above cover the rest. What the last round did prove is in
`docs/factory-rehearsal.md` (the CI fix loop on a repository with CI) and `docs/factory-trial.md`.

## Cost

Every turn re-reads the whole context of the agent that takes it, so a small change still costs real tokens. In a
real-project trial the orchestrator was about 70% of the cost (`docs/factory-trial.md`). The skill therefore keeps the
orchestrator's context small (a plan excerpt instead of the whole `PLAN.md`, batched and filtered commands, handoff
files instead of relayed reports) and lets the builder carry the build-check-fix loop. Whether that helps is being
measured against the trial's numbers, which are in `docs/factory-trial.md`.

`node scripts/token-watcher.mjs` (option `check.token-watcher`) shows where the tokens of a session went: turns
and tokens per step, for paid and local models, also saved in `.claude/factory/token-usage.md`. Its cost column is
a fixed ratio between token kinds, not money. `--update-pr <number>` puts the table into a pull request's body
(needs `gh`). Only Claude Code transcripts are read.

## Permissions

To run it without a prompt on every command, see `docs/permissions.md`, including its warning.
