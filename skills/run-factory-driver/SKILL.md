---
name: "run-factory-driver"
description: "Started by hand only (/wk-run-factory-driver). Experimental. Starts the script-driven factory (node scripts/factory-run.mjs), which carries an approved PLAN.md through build, checks, review and commit with a fresh worker process per step, then reports what it did. Local mode only for now: it never pushes, opens a pull request, merges or deploys."
disable-model-invocation: true
---

# Run the script-driven factory

The plan is agreed with the user first. Then a **script**, not you, does the work: `scripts/factory-run.mjs` builds each
pending bucket with a worker it starts in a fresh process, runs the project's checks, has a reviewer worker look at the
staged change, sends findings to a fixer, and commits. Your job is small: check that it can start, start it, wait,
and tell the user plainly what happened. Keep your own context small; do not read the plan, the code or the workers'
prompts.

The user started this by hand, and that is the approval to run the plan in `PLAN.md`. Do not ask again.

**If the user did not ask you in this conversation to run the script-driven factory, do nothing and say so.**

## 1. Before the run

1. Check that `scripts/factory-run.mjs` and `.claude/orchestrator.json` exist. If one is missing, say which and stop:
   the script-driven level of the factory installs both (`.claude/orchestrator.json` is the list of workers; see
   `docs/clean-start.md` in the kit).
2. Run `node scripts/workflow-config.mjs` and find `factory.mode`.
   - `off`: say that the factory is off in `.claude/workflow.json` and stop.
   - `pr`: the script does not push yet. Tell the user once, before starting: "This run is local only: the branches
     are built and committed here, nothing is pushed and no pull request is opened." Start it with `--local`.
   - `local`: start it as it is.

## 2. Start it and wait

Run, from the project root:

```
node scripts/factory-run.mjs --local > .claude/factory/driver-output.txt 2>&1
```

(leave out `--local` when `factory.mode` is `local`; create `.claude/factory/` first if it does not exist). A run takes
minutes per bucket, often longer than one shell call may last. If your tool can run a command in the background and
tell you when it ends (Claude Code: `run_in_background`), do that and wait for the notice; do not poll and do not
sleep. Otherwise use the longest time limit it allows.

Running it again after a stop continues where it stopped; it never redoes a committed bucket. Do not start it a second
time on your own.

## 3. Read the result, not the exit code

The exit code is 0 when every bucket is done and 1 when the run stopped or could not start, but a finished command
proves nothing by itself. Check:

- the last 30 lines of `.claude/factory/driver-output.txt`: a line `Done: ...` means every bucket is done; a line
  starting with `problem:` means it did not start and changed nothing; `Report: ...` means it stopped;
- `git log --oneline -5` and `git status --short`: one commit per finished bucket, and a clean tree;
- on a stop, `.claude/factory/report.md`: why it stopped and what the user can do.

## 4. Report (about 15 lines)

After a finished run, `.claude/factory/summary.md` holds the script's own summary: start from it.

- Each bucket: done (branch name) or not, in plan order, and its PR text file (`.claude/factory/pr-<id>.md`, named in the
  summary) for the user to paste when they open the pull request.
- Findings in code the plan did not change (the summary lists them): name them; they were not fixed, and they are the
  user's to decide.
- On a stop or a problem: the reason in one or two lines, from the report or the `problem:` line, and the user's
  next step. Running the skill again continues the run.
- Cost: the `Paid total:` line under the token usage table at the end of the output (dollars as the tools reported
  them); for local models, the tokens. If there is no such line, say the cost was not reported.
- Any line starting with `Warning:` (for example a worker that started with a large context), word for word.
- "Nothing was pushed." In `pr` mode add: "Push the branches and open the pull requests yourself, or with
  /wk-run-factory later; this skill does not push yet."

## Never

- Never build, fix, review, stage or commit anything yourself, and never edit `PLAN.md`: the script does that, and it
  judges the work by the project's checks, not by what anyone says.
- Never push, open a pull request, merge, deploy, switch branches or reset anything.
- Never change `.claude/orchestrator.json`, `.claude/workflow.json` or a worker's budget to make a run go through.
- Never start `/wk-run-factory` on your own after this run.
