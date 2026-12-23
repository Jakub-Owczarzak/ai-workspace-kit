# Plan: <name of the piece of work>

Used by the `goal-first-planner` skill. Updated at every checkpoint so a new session can resume. The plan is
updated in the same commit as the work it describes. The `reviewer` subagent reads it (the Intent Anchor and
the current bucket's "Done when") to check a change against what was agreed.

## Intent Anchor

**Goal:** <one or two sentences>

**Entry point** (for a project with screens: the route or screen a user opens first, and how they get from it to the work of this plan; delete when there is no UI)
- <for example: `/` is the home screen; Strategies is reached from the tab bar>

**Conventions:** <where new files go and how a component or module is laid out, or the file and section that say it>

**Layout check:** <optional: a command in backticks that fails when a layout rule is broken; a factory run runs it for every bucket; delete when there is none>

**Success criteria**
- <observable>

**Success measurements** (needed when `planning.gates` is `full`; otherwise delete)
- <metric: baseline → target, and how it is measured>

**Non-goals**
- <what we are not doing in this round>

**Constraints** (the user's own words, copied)
- <deadline, budget, stack, platforms, must-use or must-avoid>

**Assumptions** (not yet verified)
- <assumption>

**Top risks and unknowns**
- <risk>

## Decision policy

Questions that come up during the run are answered from this section, not by asking the owner. It is written with the owner while
planning and approved once with the plan. A worker that meets a minor question applies the rule, records it on a `Notes:` line
of its handoff as `Decision: <question> -> <choice> (rule: <which>)`, and goes on; the pull request lists every such decision
under Known gaps for the owner to read at the merge.

**Source order for any value** (the first that has it wins): saved design values (`design/figma-spec.json`, `design/sources/`),
the reference images, the written spec (a README, this plan), then the code that already exists.

**Minor questions the run answers itself**
- A written number differs from a saved value: use the saved value.
- A value is in no saved source: use the reference image, then the README, then the closest existing token; mark it unverified.
- A name, file location or small structure the plan does not fix: follow the pattern the repo already has.
- An icon or asset the design uses and the plan does not list: create it from the design pack, in the same pattern as the others.
- A stray untracked file left by an earlier run: leave it alone and list it.
- The screenshots of a bucket that ran e2e are published with `node scripts/e2e-shots.mjs publish` to the images-only branch `factory-screenshots`: that push is part of the run and not "another branch", and a pull request shows its bucket's screenshots.
- <the owner's own rules for this project>

**Hard stops** (the only reasons to stop and ask the owner; never answered by the run itself)
- Spending past the budget.
- Anything that touches the default branch, force-pushes, merges a pull request, or deletes files outside the run's own output.
- A missing credential or login.
- The design sources could not be saved (a `Sources:` stop of the sources step, or no `design/sources/` although `.claude/sources.json` names a source): never build without the saved design values, and never treat this as a minor question.
- A product decision the plan and the saved sources do not settle and that changes what is built (scope, a new feature, behaviour).
- A conflict between two saved values, or between a saved value and a constraint above.
- A check that still fails after the allowed fix rounds.
- <anything else the owner wants to decide personally>

## Bucket map

| # | Bucket | Output | Status |
|---|---|---|---|
| 1 | <name> | <what you can see or run> | todo |

## Current bucket

(For a factory run, keep one block like this for every pending bucket, each with its "Done when" line; the
factory refuses a bucket that has none. Blocks start with `**Bucket <id>: <name>**`.)

**Bucket N: <name>**
- Goal: <how it serves the Intent Anchor>
- Steps: <numbered, concrete; in code: files to touch>
- Output: <what the user will be able to see or run>
- Done when: <acceptance criteria>
- Journeys: <optional, for screens: how a user gets there, the clicks from the Entry point, for example "open the app, tap Strategies, sort by price">
- Figma: <optional: the links of the screens this bucket builds, as "Copy link to selection" gives them>
- Changes tests: <optional: existing test files whose expected behaviour this bucket changes on purpose, each with why>
- Review focus: <optional: failure modes this plan implies that no step tests>
- Consumes / Produces: <optional: what this bucket needs from earlier buckets and hands to later ones>
- Needs: <optional: programs and key names this bucket cannot run without, for example `stripe, STRIPE_SECRET_KEY_TEST in .env.test`; the factory reports what is missing before it starts>
- Risks and open questions: <bullets>
- Key decisions: <each with the chosen option, one line why, and the alternative>

## Decision log

| # | Decision | Chosen | Alternatives | Why | Bucket | Confirmed by user |
|---|---|---|---|---|---|---|
