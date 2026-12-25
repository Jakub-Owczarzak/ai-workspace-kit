---
name: "wrap-up"
description: "Use when the user asks to wrap up the session, hand over, or prepare the follow-up for a new session: saves the current state, what is open and where to start, so a session with no context can continue."
---

# Wrap up

End a session so that a new one, with none of this conversation, can carry on. Do only what was asked: wrapping up
is not permission to merge, install, release or delete anything.

## 1. Check the state now

Read it from the project, not from memory of the conversation:

- every repository touched: branch, uncommitted and untracked files, commits not pushed;
- open pull requests, their base branch and CI result;
- programs you started that still run (watchers, servers): stop them, and name any you leave running;
- factory runs, if any: the last lines of `.claude/factory/run-log.txt` and questions still waiting for the user.

## 2. Save the work

- Commit and push only what the user asked to have committed and pushed, on a branch, never the default branch.
- When asked for stacked pull requests, base each on the branch below it, bring the lower branch into the upper one
  with a merge (no force-push), and run the tests of the top branch.
- Leave unfinished work as it is and say where it is. Never discard or stash it to make the tree look clean.

## 3. Write the handoff

One file the next session reads first. Use the project's own place when it has one (a `PLAN.md`, a handoff or
follow-up folder, a memory the assistant keeps between sessions); otherwise `.claude/handoff.md`. Make sure git
ignores it unless the project commits such notes. Keep it short, with absolute dates, and no secret values.

1. **Goal:** what the user is trying to do, and the standing instructions they gave, in their words.
2. **State:** each repository and pull request, as checked in step 1.
3. **Waiting for the user:** each open question, with what is needed to answer it.
4. **Next steps:** in order, each concrete enough to start.
5. **Not verified:** what was not tested or not checked.
6. **Traps:** what went wrong in this session and would go wrong again.

## 4. Tell the user

In a few lines: what was saved and where, what waits for them, and the one prompt to start the next session with,
for example: `Read <path to the handoff> and continue from "Next steps".`
