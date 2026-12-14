# Autonomous mode: a run that finishes without a person

The person is needed twice: to agree the plan at the start, and to merge at the end. In between, the factory should not stop to
ask. Three things make that possible, and none of them is on by default.

## 1. The plan answers the questions (`## Decision policy`)

The plan template has a `## Decision policy` section, written with the owner while planning (the `goal-first-planner` skill asks
one round) and approved once with the plan:

- **Source order** for any value: saved design values, then the reference images, then the written spec, then the existing code.
- **Minor questions the run settles itself** (a number that differs from a saved value, a value in no saved source, a name or a
  place the plan does not fix, an icon the plan forgot, a stray untracked file) and the owner's own rules.
- **Hard stops**, the only reasons to stop and ask: the budget, the default branch or a merge or a delete outside the run, a
  missing credential, a product decision the plan and the sources do not settle, a conflict between two saved values, a check that
  still fails after the fix rounds.

A worker that meets a minor question applies the rule and writes `Decision: <question> -> <choice> (rule: <which>)` on a
`Notes:` line of its handoff. The pull request lists every such line under **Known gaps** as "decided by the run, not by the
owner", so the owner reads them at the merge. In the script driver, a builder that still reports `blocked` gets **one** answer from
the policy (and a pointer to it); a second block is a stop.

## 2. No permission prompts, and a deny list that nothing switches off (`scripts/autonomy.mjs`)

A list of allowed commands cannot cover the shell a model writes (here-documents, pipes, `cd x && ...`): every miss is a stop.
Autonomous mode allows everything and denies the few things that must not happen unattended:

| List | Who | Denied |
|---|---|---|
| ALWAYS | every agent | force push, push to the default branch, `gh pr merge`, switching to the default branch, `git reset --hard`, `git clean`, deleting a branch, `rm -r`, reading `.env*`, `printenv`, anything naming `FIGMA_TOKEN` |
| WORKER | builder, fixer, escalation | ALWAYS, plus commit, push, checkout, switch, reset, stash, merge, rebase, renaming, copying or deleting a branch, tag, `gh`, `curl`, `wget` (read-only `git branch`, such as `git branch --show-current`, is allowed because the builder is told to run it; the script does the git work; an install is **not** denied, a plan may name a dependency) |
| MANAGER | the AI manager | ALWAYS only (it commits through `factory-guard.mjs commit` and pushes its own branches) |

The reviewer, the diagnoser and the pull request text writer keep their own read-only tool lists.

**Checked with Claude Code 2.1.332:** a deny rule is still enforced under `--permission-mode bypassPermissions`, also for a denied
command inside a compound one (`echo a && git push --force origin main` was refused by `Bash(git push *)`), and an ordinary
compound command ran. **Not checked:** OpenCode. A local worker through OpenCode already runs with `--auto`; the kit only sets
`"permission":{"question":"deny"}` for it, and no deny list is claimed for it.

- **Script driver:** add `"autonomy": "full"` at the top level of `.claude/orchestrator.json`. A Claude builder, fixer or
  escalation worker then runs without prompts and with the WORKER deny list; its own `--permission-mode` and `--allowedTools` are
  replaced. A command that already has `--disallowedTools` or a `plan`/`manual` mode is left as the owner wrote it. The driver also
  checks git state after every worker call, so a worker that commits anyway stops the run.
- **AI manager:** `node scripts/factory-manager.mjs [--budget 15] [--model sonnet] [--prefix <run>]`.

## 3. Start the AI manager clean (`scripts/factory-manager.mjs`)

One headless Claude Code session for `/wk-run-factory`:

- **Clean start** (see `docs/clean-start.md`): no personal `CLAUDE.md`, memory, hooks or settings, no claude.ai connectors, no MCP
  servers, only the tools the manager needs. The project's own skills still load.
- **No prompts, MANAGER deny list.**
- **Continue to the end by default.** The start text says: resume from the first bucket that is not committed, never start over,
  never ask what to do, decide minor questions from the plan. `--prefix <run>` names the bucket branches `factory/<run>-<id>-<name>`.
- **Carries `AGENTS.md` over** from another worktree of the repository when the fresh worktree lacks it (the file is git-ignored;
  `factory-guard.mjs borrow-local-files` does the same; the script driver does it before its preflight only with
  `"carryLocalFiles": true` in `.claude/orchestrator.json`: it does not touch files that are not its own unless asked).
- **Records** the stream under `.claude/factory/manager/`, the cost in `.claude/factory/usage.jsonl`, and moves an old stop report
  to `report.previous.md`.
- **A usage limit of the account** is not a failure of the work. After one the launcher waits for the reset (the time is read from the
  limit's own words, plus a minute) and runs the manager again, up to 3 times and never for a reset more than 6 hours away (a weekly
  limit is days away: it says when to start again). `--no-wait`, `--max-waits` and `--max-wait-hours` change that. The script driver
  reports a worker cut off by a limit as a limit, does not try the same call a second time and keeps its state; when the reset is
  at most 6 hours away it waits for it and goes on by itself, up to 3 times. (The first reports
  of a limit blamed the design server's login, and spent the second try on the same limit.)
- **Exit code:** 0 finished, 2 the usage limit of the account was reached (start the script again after the reset; the state is on
  disk), 1 anything else.

The manager verifies a bucket with one command, `node scripts/factory-guard.mjs verify --bucket <id> [--e2e]`. It runs the
handoff check and the project's commands and keeps what really ran in `.claude/factory/evidence/<id>.md`: a claim that a bucket was
verified can be checked against that file.

## Recovery: a stop that a script can repair is repaired

A run stops for what only a person can decide: the budget, the default branch, a login, a conflict between the plan and the design,
a product question. It should not stop for a broken install or a worker that left something out. When the driver
(`scripts/factory-run.mjs`) ends in a stop, it looks the reason up in a short table (`RECOVERIES`), repairs what it knows, logs the
repair (the output and `.claude/factory/recoveries.jsonl`), moves the stop report to `report.recovered.md` and starts again from the
saved state:

| Stop | Repair | Limit |
|---|---|---|
| The builder asks to reinstall the dependencies (`npm install`, `node_modules` broken) | Restores them from the lockfile only (`npm ci`, or `pnpm`, `yarn`, `bun` with `--frozen-lockfile`): nothing is added or upgraded. The builder is told to go on and not to install itself | 1 |
| The builder asks whether it may run a project command (tests, lint, the e2e command) | Answers yes for the commands of `AGENTS.md`; installing packages and git stay forbidden | 2 |
| A worker finished without its handoff, or the reviewer left out its `Blocking:` line, or the review was not recorded | Runs the worker again | 2 |

**The supervisor, for the stops the table does not know.** A stop that is not in the table and is not the owner's (the budget, the
default branch, merges, a login, a question about what to build, a conflict between the plan and the design) goes to one short
worker, `workers.supervisor` in `.claude/orchestrator.json` (the fixer, then the builder, when it is not there). It must reproduce the
failure, name the cause with the evidence, change the environment or the tooling with the smallest change, and show the failing
command working. It may not change product code, tests, the plan, the design files or the git history, install or upgrade a package
(it may restore the dependencies from the lockfile), or raise a budget. It ends with `Status: fixed: …`, `Status: not fixed: …` or
`Status: needs the owner: …`; on `fixed` the run starts again, otherwise it stays stopped and its diagnosis is in
`.claude/factory/supervisor/result-<n>.md`. A fourth ending, `Status: send to fixer: <instruction>`, is for a remedy that is a
change to a test, a screenshot or code (which the supervisor may not make) when the plan's Decision policy already settles what the
change is: the instruction is saved as `.claude/factory/supervisor/fixer-note.json`, the run starts again, and the driver gives it to
the fixer first (once, for that bucket), then runs the bucket's checks and review again. If the plan does not settle it, the
supervisor says `needs the owner`. A stop after the fix rounds are used up (the review still finds problems, the checks still
fail, or a fix left the failure as it was) goes to the supervisor too: there a defect in the bucket's code or tests needs no
rule of the Decision policy. Each call is capped at 1.5 dollars and counted in the run's cost. The number of calls is not
limited unless `factory.supervisorCalls` sets one; the counts are kept with the saved run, so a restart does not reset them, and
the same blocker is never handed to it more than twice. It is on unless `"supervisor": false` is set.

What it may change is checked after each call. Every change outside `.claude/factory/` and `e2e-out/` is put back, with a copy in
`.claude/factory/supervisor/reverted-<n>/`; that includes a file you edit yourself while it works. If it moved the git history,
the run stays stopped for you. A Claude supervisor also gets permission rules that deny git writes. In `PLAN.md` it may correct
only `Screenshots:`, `Design:`, `Design images:`, `Design nodes:`, `Sources:` and `E2E:` lines, never removing one or switching
tests off, and only by quoting a sentence of the plan that settles it (`Status: patched the plan: ...`). Each such change is in
`.claude/factory/supervisor/plan-patches.md` and named in the final report. When its fix is something a script could repeat, it writes a "Proposed recovery" to
`.claude/factory/supervisor/proposals.md`: that is how the table grows. The manager (`/wk-run-factory`) follows the same
procedure, written in section 4 of its skill. A new start names the last stop and moves its report to `report.stale.md`.

**The first pull request targets the default branch, so the branch the run started on is not pushed.** A stack whose first pull request
targets a side branch folds into that branch when it is merged from the bottom up, and nothing reaches `main` (seen in round 5). The commits of
the start branch that the default branch lacks (the kit and the run's settings) are part of the first pull request, and the driver says
how many. A branch the run pushes is a bucket branch only, never a protected one, and with `factory.pushConfirm` `ask` it waits for your yes.

**Findings that are not blocking do not end a run.** After the 3 fix rounds, a review that reports `Blocking: 0` and leaves only `[bug]`
findings no longer stops the bucket: it is committed, and those findings are listed under Known gaps of its pull request ("Left after 3
fix rounds (not blocking, not fixed)") for the owner to read at the merge. A blocking finding after 3 rounds still stops the run,
after the supervisor has had its turn.

Four repairs at most in one run. When a repair fails, or the same stop comes back after its repair, the run stops with the reason
it stopped for the first time. A question about what to build ("which colour", "modal or page") is never answered here: it needs a
person or the plan's Decision policy. The scripts also turn `--root` into the canonical spelling of the folder, because on Windows
`c:/Users/x` and `C:/Users/x` are one folder and a tool that loads a module under both (vitest does) fails every test file.

## Design values that arrive as an outline

A design node the server calls too large comes back as an outline with no fills or text styles. The script asks for its parts
one by one (the first of several same-named leaf instances stands for the others, which the index lists as skipped) and keeps the
outline marked in `design/sources/<name>/index.json` (see `docs/design-sources.md`). **If the sources cannot be saved, nothing is
built:** the policy lists it as a hard stop, the manager's start text says so, and `verify` fails a bucket while a source declared in
`.claude/sources.json` is not saved. The pull request of a bucket lists its `Decision:` lines (`factory-guard.mjs decisions`) and
shows its screenshots (published to the images-only branch `factory-screenshots`, which is part of the run). The own fill, padding,
radius and border of such a node are **not** saved (`ownValuesSaved: false`); a builder records the closest value the images show as
a `Decision:`. After the sources are saved, the driver also lists the icons the design uses that the plan does not name.

## Watching and controlling a run (`factory-guard.mjs`)

- **A budget for the whole run.** The cost of a run is summed from `.claude/factory/usage.jsonl` (the sources step and every worker and
  manager session). With `"budgetUsd": 20` in `.claude/orchestrator.json` the driver starts no worker, and no source call, once the run
  has cost that much, and says how to go on. At 80 percent it warns once. `node scripts/factory-run.mjs --budget 30` sets the cap for one
  start without editing the file. `node scripts/factory-manager.mjs --total-budget 20` limits each session to what is left of
  the budget and starts none when under $0.50 is left (exit code 3). Each worker and each manager session keeps its own cap too.
- **Copied screenshots.** Verification fails when files named for two viewports hold the same picture, byte for byte.
- **`status [--json]`** shows where a run stands from what is on disk, with nothing started and no model: each bucket (handoff written,
  verified), the cost so far against the budget, the manager sessions, the last activity and a stop report if there is one.
- **`pr-check --bucket <id> --body-file <file|-> [--stack]`** checks a bucket's pull request text before it is opened: the Verification and
  Known gaps sections (and Stack), every `Decision:` line of the handoff in the text (not a pointer to a local file), an image for each
  screenshot of the bucket, and passing `verify` evidence. The manager is told to run it until it exits 0. Run on the pull requests of
  the first runs it found what a person would have had to open them to see: arm 1c's last PR showed 0 of 48 screenshots and pointed to a
  local file for its decision, and arm 1d's showed only part of each bucket's screenshots (4 of 8 in bucket 4, 12 of 48 in bucket 9).
- **`design-files [--json]`** lists the design inputs of the run that git tracks (the saved sources, the plan's `Design:` folders) with
  their sizes. They are build inputs, not part of the product; the saved sources are kept out of git by default (see
  `docs/design-sources.md`), and the reference pictures a project adds are the project's to remove. It changes nothing.
- **`reset-run --prefix <run> [--archive-dir <dir>] [--apply]`** starts a run over safely: the state folder moves next to the project as
  evidence (never deleted), the done marks of the bucket map in `PLAN.md` go back to pending, and the **local** branches
  `factory/<run>-*` are deleted. It touches no remote branch and no pull request, refuses while a tracked file has changes or a run
  branch is checked out, and does nothing without `--apply`.

## What this does not do

- It does not make a model's judgement right: a decision under the policy is the run's, listed for the owner, not the owner's.
- It does not remove the account's usage limit. The run stops cleanly and resumes (the launcher waits for a short limit and starts again,
  and says when to start again after a weekly one); it cannot spend what the account does not have.
- A manager session's own cap (`--budget`) does not cover the source calls, which are made by the driver script: set a budget for the
  whole run (below). The first complete run's source step cost more than its manager.
- OpenCode with a local model has no deny list (see above).
