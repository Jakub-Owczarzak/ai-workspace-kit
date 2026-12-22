# GitHub operations for the factory

Status: proven in the rehearsals (a stack of three PRs, a red lower layer, a restack, screenshots in a PR body).
Needs the `gh` command, logged in. `gh stack` (an extension, v0.3.0 when tested) is optional.

Each heading is a **[host: ...]** step named in `SKILL.md`. Commands are run from the project root.

## The rule: one run is one stack

The pull requests of one run are always **one stack**. The first targets the **default branch** (not the branch the run
started on: a stack whose first layer targets a side branch folds into it when merged, and nothing reaches the default
branch), each next one targets the branch of the layer below it, and a person merges them from the bottom up (each layer
contains the one below it, so that order cannot conflict). The commits of the start branch that the default branch lacks
travel with the first layer. Never open independent pull requests for the buckets of one plan; work that
does not build on the other buckets goes in its own plan, with its own stack. A stack needs all branches in one
repository. GitHub documents it here (a preview feature):
[creating stacked pull requests](https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/creating-stacked-pull-requests),
[reference](https://docs.github.com/en/pull-requests/reference/stacked-pull-requests),
[`gh stack` commands](https://docs.github.com/en/pull-requests/reference/stacked-prs-cli-commands). Every PR body says
which layer it is and the merge order (a **Stack** section: "layer 2 of 3, merge bottom first, #4, then #5, then #6").

## branches

- `prLayout` `stack` and `gh stack` installed: the first bucket `gh stack init <branch>`, the next ones
  `gh stack add <branch>`. Commit with plain `git commit`, not `gh stack add -m`. The first branch must start at the
  start branch's commit, which holds the plan and the setup: `gh stack init` can create it from the default branch
  instead. Note `git rev-parse HEAD` before it; if the new branch is elsewhere and has no commit of its own, run
  `git merge --ff-only <start branch>` before the first builder. The stack's trunk is the default
  branch, also when the run starts on another branch (the first pull request then carries the start branch's own
  commits, which is intended: they have to reach the default branch too). Do not fall back to plain `gh pr create`
  just because of this: it gives chained PRs that GitHub does not show as a stack.
- `stack` without `gh stack`: `git switch -c <branch>` from the previous bucket's branch (the first one from the
  start branch). Each PR will target the branch below it.

## open

- `stack` with `gh stack`: `gh stack submit --auto --open`. This cannot set a body.
- Otherwise, for each branch from the bottom up: `git push -u origin <branch>`, then
  `gh pr create --base <branch below, or the default branch> --head <branch> --title "<title>" --body-file <file>`.
  When the last one exists, run this, a required last step of every run with more than one pull request, branches bottom to top:
  `node scripts/factory-guard.mjs stack-link --start <default branch> --branches <branch-1>,<branch-2>,...`.
  It puts the Stack section with every PR number into each body and links the branches into a GitHub stack with
  `gh stack link`. It prints `ok: linked N pull requests ...` or `not linked. To link them by hand: ...`. If it did not link,
  the pull requests are still stacked by their base branches; say so and give the command it printed.

## description

`gh pr edit <number> --body-file <file>`. Find the number with
`gh pr list --head <branch> --json number --jq '.[0].number'`.

## wait for CI

`gh pr checks <number> --watch --interval 5`. It blocks until the checks finish and exits 0 when they pass and 1
when one fails. Judge by the exit code, not the text (finished rows are printed twice).

## read the failure

Take the run id from the check URL (`.../actions/runs/<id>/...`), then `gh run view <id> --log-failed`, and pass
the output through `node scripts/factory-guard.mjs clean-log`.

## push a fix

`gh stack push` for a stack, `git push` for one branch.

## restack

After a fix on a lower layer of a stack: `gh stack rebase --upstack` from that layer, then `gh stack push`. Without
`gh stack`, restack by hand as `SKILL.md` describes.
