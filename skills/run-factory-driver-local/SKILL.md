---
name: "run-factory-driver-local"
description: "Started by hand only (/wk-run-factory-driver-local). Experimental. The script-driven factory for a project whose workers run on a local model server (OpenCode with Unsloth or another OpenAI-compatible server): first checks that the server answers with the model loaded (node scripts/local-llm-check.mjs), then starts the same script as /wk-run-factory-driver (node scripts/factory-run.mjs), which carries an approved PLAN.md through build, checks, review and commit with a fresh worker process per step; then reports what it did. Never merges or deploys."
disable-model-invocation: true
---

# Run the script-driven factory on a local model

The plan is agreed with the user first. This is `/wk-run-factory-driver` for workers that run on a **local model server**:
the same script (`scripts/factory-run.mjs`) does the work, and this skill adds one step before it, a check that the
server is up. The script builds each pending bucket with a worker it starts in a fresh process, runs the project's
checks, has a reviewer worker look at the staged change, sends findings to a fixer, commits, writes the pull request
text, and in `pr` mode pushes and opens the pull requests. Your job is small: check that it can start, start it, wait,
pass on the one question it may ask (a yes to push), and tell the user plainly what happened. Keep your own context
small; do not read the plan, the code or the workers' prompts. Besides the push, a stop may leave a question for the
user (section 2): you ask it in the chat.

The user started this by hand, and that is the approval to run the plan in `PLAN.md`. Do not ask again, except for a
push when the script asks for it.

**If the user did not ask you in this conversation to run the script-driven factory on a local model, do nothing and
say so.**

## 1. Before the run

1. Check that `scripts/factory-run.mjs`, `scripts/local-llm-check.mjs` and `.claude/orchestrator.json` exist. If one is
   missing, say which and stop.
2. Run `node scripts/workflow-config.mjs` and find `factory.mode`.
   - `off`: say that the factory is off in `.claude/workflow.json` and stop.
   - `local`: the branches are built and committed here; nothing is pushed.
   - `pr`: after the builds the script pushes the branches and opens one pull request per branch on GitHub (GitLab is
     not supported by the script yet). It never merges. If the user asked for a local run, add `--local`.
3. **Check the workers and the model server:** run `node scripts/local-llm-check.mjs --all-local`. This run is all
   local: a paid worker in the config is replaced by the local model for this run only, so nothing costs money and there
   is nothing to ask about it.
   - Exit 0 and a line "The local model server is ready.": go on. Show the user any `note:` lines word for word.
   - Exit 1: show the `problem:` lines word for word and stop. Say plainly what the user must do (start the server,
     load the model, fix the address, or set local workers with `node scripts/factory-workers.mjs`), and that you start
     the run once they say it is ready. Do not start or load the server yourself, and do not change the config.
   - "no worker ... is local" means there is no local model to run on: do not start the run. If the user wants a mix of
     local and paid workers, that is `/wk-run-factory-driver`, which follows the config as written.

## 2. Start it and wait

Run, from the project root, first the start and then the wait:

```
node scripts/factory-run.mjs --all-local --detach
node scripts/factory-run.mjs --wait
```

Keep `--all-local` on every start of this run: without it the script follows the config, paid workers included.

`--detach` starts the run as a process of its own and returns at once, so the run goes on when your tool ends a long
command or this session closes. Always start it this way. If it prints a `problem:` line, show it and do not wait.

`--wait` blocks until the run ends, then prints its output. A run takes minutes per bucket, often longer than one shell
call may last. If your tool can run a command in the background and tell you when it ends (Claude Code:
`run_in_background`), do that with `--wait` and wait for the notice; do not poll and do not sleep. Otherwise use the
longest time limit it allows. If the wait is ended or times out, the run is still going: run `--wait` again. Never start
the run again because a wait ended. A run that meets a usage limit of the account waits for a reset up to 6 hours away
by itself: that is not a stop.

**Whether a run is already going is the script's decision: just start it.** It refuses with "another factory run is
already working in this folder" only when one is, and takes over what a dead one left. Do not look through the process
list and never stop another process: a `factory-run.mjs` you see there may be another project's run.

Running it again after a stop continues where it stopped; it never redoes a committed bucket. Do not start it a second
time on your own, with two exceptions:

**A question for the user.** When the run stops and `.claude/factory/question.json` exists, ask the user each of its
questions now, in the chat, with your question tool; where you have none, write the question and its choices and wait
for the reply. Say in plain words what each one is about (the item's text, what each choice does, which you would pick
and why); never tell the user to create or edit a file. Then start the script again (keeping
`--all-local`) with one `--answer "<reply>"` for each question they answered: where a question lists
`options`, pass the option they chose as written; otherwise pass their words. Pass nothing they did not say. With no
reply, do not start it.

**The yes to push.** When the run stops with "Waiting for your yes to push" (`factory.pushConfirm` is `ask`), show the
user the list of branches from `.claude/factory/report.md` and ask plainly whether to push them (and open the pull
requests, or add a CI fix to one). Only on a clear yes, run it again with `--push-approved` added. On anything else,
stop: nothing was pushed. A yes covers that one push: after a CI fix the script asks again.

## 3. Read the result, not the exit code

The exit code is 0 when every bucket is done and 1 when the run stopped or could not start, but a finished command
proves nothing by itself. Check:

- the last 30 lines of `.claude/factory/run-log.txt` (the script's own copy of its output): a line `Done: ...` means every bucket is done; a line
  starting with `problem:` means it did not start and changed nothing; `Report: ...` means it stopped;
- `git log --oneline -5` and `git status --short`: one commit per finished bucket, and a clean tree;
- on a stop, `.claude/factory/report.md`: why it stopped and what the user can do. If a worker call timed out or failed
  to connect, run `node scripts/local-llm-check.mjs` again before suggesting a rerun.

## 4. Report (about 15 lines)

After a finished run, `.claude/factory/summary.md` holds the script's own summary: start from it.

- Each bucket: done (branch name) or not, in plan order; its pull request link (pr mode) or its PR text file
  (`.claude/factory/pr-<id>.md`, local mode).
- Findings in code the plan did not change (the summary lists them): name them; they were not fixed, and they are the
  user's to decide.
- On a stop or a problem: the reason in one or two lines and the user's next step.
- Cost: local workers cost no money; report the tokens and the time from the usage table at the end of the output. A
  `Paid total:` line, if there is one, covers the paid workers.
- The script's note that a review is a **self-review** (the reviewer runs the same command as the builder), word for
  word: a gate that wants an independent review will ask for one at push time.
- Any line starting with `Warning:`, word for word.
- What reached the remote: the `Done:` line says whether branches were pushed. Nothing was merged.
- The stack: in pr mode all the pull requests of the run are **one stack**, merged from the bottom up (each targets the
  branch of the layer below it; each body has a Stack section). The script links them into a GitHub stack with
  `gh stack link`: report its line `Linked N pull requests into a GitHub stack`, or, if linking failed, its line
  `not linked as a GitHub stack` word for word and tell the user that the pull requests are still stacked by their
  base branches. GitHub's documentation: https://docs.github.com/en/pull-requests/reference/stacked-pull-requests
- A design bucket (a `Design:` line in its plan): a stop that says the review did not compare the whole design, that a
  `[spec-conflict]` was found, or that the folder has no references or the bucket no screenshots: show the lines word for
  word and do not decide. The user corrects the design images, the written rule or the plan, then starts the script again.
  A `design warning:` line (a written rule that may contradict a reference) goes into the report word for word.
- A stop that starts with `Sources:` (the plan names a design source and the script could not read it: no `FIGMA_TOKEN`, a
  token Figma rejected, or an MCP server that is not logged in or returned nothing): show the lines word for word and the
  report's "What to do next". It is the one stop a run makes before its first bucket. Do not read the design yourself or
  copy numbers from it: the script saves them unchanged under `design/` and the workers take every number from there.

## When the user asks to fix the leftover items

The open rows of `.claude/factory/ledger.md` are fixed the way everything is: as a bucket. Add one to `PLAN.md`: a row
in the bucket map with the next number and status `todo`, and a block `**Bucket <number>: Fix leftover items**` with
`- Goal:`, numbered `- Steps:` (one per item the user wants fixed, with the item's id and its suggested fix) and
`- Done when:` (each is fixed and has a test). Leave out an item that needs a decision from the user, and ask for it.
Show the block, and on the user's yes start the script. Do not fix the code yourself.

## Never

- Never build, fix, review, stage or commit anything yourself: the script does that, and it judges the work by the
  project's checks, not by what anyone says. Never edit `PLAN.md`, except to add the bucket above.
- Never push, open a pull request, merge, deploy, switch branches or reset anything yourself. Never add
  `--push-approved` without the user's clear yes in this conversation.
- Never change `.claude/orchestrator.json`, `.claude/workflow.json` or a worker's budget to make a run go through.
- Never answer a ledger item, a builder's question, a design question or any other stop that says only the owner can go
  on, and never write a file in `.claude/factory/answers/` yourself. The script cannot tell who decided, so an answer
  of yours looks like the owner's. `--answer` carries only what the user replied to that question in this conversation;
  before their reply do not start the script again, not even in a scheduled check.
- Never start or load the model server yourself, and never start `/wk-run-factory` or `/wk-run-factory-driver` on your
  own after this run.
