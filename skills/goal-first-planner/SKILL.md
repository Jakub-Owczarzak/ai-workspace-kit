---
name: "goal-first-planner"
description: "Use when the user wants to plan a project or task before building: interview for the real goal, then plan and deliver in small buckets with checkpoints and drift checks."
---

# Goal-First Planner

Plan before building. First find the real goal, then break the work into small buckets, deliver one at a time, and stop at a checkpoint after each. Keep a written intent so the work never drifts from what the user actually wants.

**Hard rule:** once this skill is in use (the user asked for a plan, or the gate below applies), do not write production code or final content until the Intent Anchor and the Bucket Map are approved by the user.

**When this applies:** find the value of `planning.gates`: the one in `overrides` of `.claude/workflow.json` if it sets it, otherwise the profile's default (`solo` anchor, `team` anchor, `org` full; a missing file means `solo`). `node scripts/workflow-config.mjs` prints it. `off`: you plan when the user asks. `anchor`: non-trivial work needs an approved Intent Anchor in `PLAN.md` before any production code, even if the user did not ask for a plan. `full`: the same, plus success measurements. Routine work is exempt (a tight request, a small blast radius, code the tests already cover); say when you rely on that.

---

## Phase 0 — Gather context first (don't ask what you can find)

- In a codebase (Claude Code): explore the repo before asking anything — README, package/config files, folder structure, existing patterns, tests, recent commits. Note the stack and conventions.
- With attached files or docs: read them first.
- Only ask the user about things you could not determine yourself. Mention briefly what you already found so they can correct it.

## Phase 1 — Goal interview

Ask in **rounds of 3–5 questions max**, most important first. Use multiple-choice (AskUserQuestion) where options are obvious; open questions otherwise. Stop interviewing when you can state the goal in 1–2 sentences and the user confirms it — usually 1–3 rounds.

Cover, in roughly this order:
1. **Outcome** — What should be different when this is done, and for whom? (For analytical/research work: what decision will this drive?)
2. **Why now** — What problem or trigger makes this worth doing?
3. **Success criteria** — How will we know it worked? Prefer something observable or measurable.
4. **Non-goals** — What are we explicitly NOT doing in this round?
5. **Constraints** — Deadline, budget, tech stack, platforms, people, must-use/must-avoid.
6. **Users & context** — Who uses/reads it, in what situation?
7. **Risks & unknowns** — What is the user least sure about?

Probe vague answers once ("fast" → how fast? "users" → which users?). If the user says "you decide", pick a sensible default and record it as an assumption.

## Phase 2 — Intent Anchor (confirm before going on)

Write this short block and ask the user to confirm or edit it. Scripts read `PLAN.md`, so keep the headings and the
labels exactly as written here:

```
## Intent Anchor

**Goal:** <1–2 sentences>
**Entry point:** <for a project with screens: the route or screen a user opens first and how they reach this work; leave out when there is no UI>
**Success criteria:** <bullets, observable>
**Success measurements:** <only when planning.gates is full: metric, baseline → target, how measured>
**Non-goals:** <bullets>
**Constraints:** <bullets — the user's own words, copied, not paraphrased>
**Assumptions:** <bullets — things we're treating as true but haven't verified>
**Top risks/unknowns:** <bullets>
```

This is the reference every later checkpoint is checked against.

**Write the Decision policy with the Intent Anchor** (the `## Decision policy` section of `PLAN.md`, see the plan template).
It is what lets the factory run to the end without asking: during the run the questions a worker meets are answered from it,
and only its hard stops reach the user. Ask one round, with the defaults of the template proposed so the user only corrects:
1. **Source order** for any value (default: saved design values, then reference images, then the written spec, then the existing code).
2. **Minor questions the run may settle by itself** (default: a number that differs from a saved value, a value in no saved source,
   a name or place the plan does not fix, an icon the plan forgot, a stray untracked file) and any rule of the user's own.
3. **Hard stops**, the only reasons to stop and ask (default: the budget, the default branch or a merge or a delete outside the
   run, a missing credential, a product decision the plan and sources do not settle, a conflict between saved values, a check
   that still fails after the fix rounds) and anything else the user wants to decide personally.
The user approves the policy once, with the plan. Every decision a worker makes under it is listed in the pull request under
Known gaps, so the user reads them at the merge.

## Phase 3 — Bucket Map

Break the work into small, agile buckets. Rules:
- Each bucket produces something **visible or testable** (a working screen, a passing test, a draft section) — not "setup" with nothing to show, unless unavoidable.
- Order by value and risk: put the **riskiest assumption** in an early bucket so it gets tested cheaply.
- Keep buckets small enough to finish and review in one sitting.
- Usually 3–8 buckets. Later buckets can stay rough while you work bucket by bucket; a plan for the factory needs them all
  in full (see "A plan for the factory").

Present it as this table, with one sentence under it on why this order, and get approval. The last column is `Status`:
the factory writes `done` there.

```
## Bucket Map

| # | Bucket | Output | Status |
| --- | --- | --- | --- |
| 1 | <name> | <what you can see or test> | todo |
```

**The buckets of one plan become one stack of pull requests.** When the factory runs the plan, bucket 1's pull request
targets the branch the run started on and each next bucket's targets the branch of the bucket before it, so they are
reviewed one layer at a time and merged from the bottom up, and merging in that order cannot conflict. So put the buckets
in the order they build on each other, and keep work that does not build on the rest of the plan out of it: a separate
plan gets its own stack. GitHub's documentation on stacked pull requests:
https://docs.github.com/en/pull-requests/reference/stacked-pull-requests

**Planning ends with the plan.** Never start the factory yourself, not even when the plan was written for it: tell the
user which command starts it and stop. Starting it spends money or machine time and may push branches, so it is theirs.
Name the command that fits this project, from the skills installed in it:
- `.claude/orchestrator.json` has workers with `"side": "local"` and the `run-factory-driver-local` skill is installed:
  that one.
- otherwise, the `run-factory-driver` skill if it is installed.
- otherwise, the `run-factory` skill.

**A plan for the factory is finished only when every bucket has its own block.** This applies when the user says the
factory will build the plan, or `factory.mode` is not `off`. Write the block of Phase 4 for **every** bucket of the map
into `PLAN.md`, get them approved, and only then name the start command. An approved Bucket Map alone is not a finished
plan: the factory refuses a bucket that has no block.

## Phase 4 — Per-bucket loop

For the current bucket, present a plan **before doing it**:

```
**Bucket 1: <name>**
- Goal: <how it serves the Intent Anchor>
- Steps: <numbered, concrete; in code: files to touch>
- Output: <what the user will be able to see/run>
- Done when: <acceptance criteria>
- Verify by: <test, command, demo, or review method>
- TDD: <yes | no — yes when the acceptance criteria are fixed here and a mistake is costly; see the test-discipline rule when the project has it>
- E2E: <yes | no — yes when the bucket changes what a user sees or does and the project uses end-to-end tests (`tests.e2e` is not off); see the e2e-tests skill when the project has it>
- Journeys: <when E2E is yes — the clicks a user makes from the Entry point to what this bucket builds, one journey per line, e.g. `open / -> tap Strategies tab -> sort by Price`. E2E tests start at the entry point and follow them; opening the new screen by its URL does not prove a user can reach it. Ask the user how they would get there, and if nothing links to the screen, add that link to a bucket>
- Design: <optional — the folder of the reference images when the bucket implements a design: one image per viewport and theme, named like `web-1440-light.png` and `phone-360-dark.png`; needs E2E: yes. The factory pairs each e2e screenshot with the reference of its own viewport and theme, and the review must compare every pair. A bucket that checks the screens of earlier ones may name several folders, separated by commas, each holding references. End the line with `(screenshots: <prefix>*)` so only this bucket's screenshots are paired, not every screenshot of the app>
- Design images: <optional — when the plan has a `Sources:` line: `<node id> = <image name>, ...`, for example `28:11 = mobile-360-dark, 30:275 = mobile-360-light`. The factory exports each node from Figma as a PNG into the `Design:` folder before the bucket starts (needs `FIGMA_TOKEN`), so nobody exports the reference images by hand. Names are `<device>-<width>-<theme>` with an optional prefix; an image already in the folder is kept>
- Design nodes: <optional — when the plan has a `Sources:` line: the Figma node ids this bucket builds, separated by commas, so the factory gives its workers only that part of the saved design (a hero bucket does not carry the pricing section). Leave it out, or write `all`, for the whole design; list a shared node in every bucket that uses it>
- Review focus: <optional — failure modes this plan implies that no step tests>
- Consumes / Produces: <optional — what this bucket needs from earlier ones and hands to later ones>
- Risks / open questions: <bullets>
- Key decisions in this bucket: <each with chosen option + 1-line why + alternative>
```

Replace `1` with the bucket's number from the map.

**When a bucket implements a design, the images are the design.** Put the reference images in one folder, one per viewport
and theme, and name that folder on the bucket's `Design:` line. Before writing any rule about the design in the plan or a
README ("the phones are always dark"), open the image of every theme and viewport and check the rule against each one; a
rule that holds in one image and not in another is a spec conflict to settle with the user now, not a sentence to write.
The factory stops on a rule that contradicts a reference.

**When the design lives in a tool the factory can read (Figma, through its API or an MCP server), do not copy its numbers
into the plan.** Record where they are, not what they are. A number that passed through someone's words is how a percent was
read as pixels and a column width as the width of the phone inside it. In the plan's Intent Anchor add
`- Sources: figma <fileKey> nodes <ids>` (the script reads them with the `FIGMA_TOKEN` environment variable and saves
`design/figma-spec.json`), or list an MCP server and the exact calls to make in `.claude/sources.json` (`get_metadata` for
sizes and positions, `get_design_context` for the computed font size and letter spacing of each section, `get_variable_defs`
for the tokens; the unit of a variable can differ from the unit it renders in). The script makes the calls before the first
bucket and saves what the server returned, unchanged, under `design/sources/`. From then on the builders and reviewers take every
number from those files; the order is saved values, then the reference images, then written text. Never write a width, a size
or a spacing from memory or from a README into the plan. While you plan, check that the connection is possible (the token is
set, or the server is logged in for the worker tool) and say in the plan if it is not: a missing login is the one thing that
stops a run before it starts.

**When the workers run on a local model** (`node scripts/factory-workers.mjs` set local workers, or `.claude/orchestrator.json`
has `"side": "local"` ones), the context window is the scarce thing, and the plan has to fit it:
- Read the design one node at a time (the page's `get_metadata` first, then `get_design_context` for the frame you are
  planning), never a whole page in one call: in a measured run one whole-page read filled a 131K window and the planner had to
  start over.
- Size each bucket to what one builder can hold, about 100K tokens of reading and writing. A bucket with many numbered
  steps and many design nodes is split before the run, because a builder that runs out of time or room costs more than two
  small buckets. The room is the builder's context, not whether the model is paid or local: read `limits.maxBucketSteps` in
  `.claude/orchestrator.json`; when it is not set, a local builder (`workers.builder.side` is `local`, about 128K of context)
  gets at most 8 numbered steps plus design nodes in one bucket, and a paid builder is not limited by the script. The run
  warns about a pending bucket above that number (a local builder compacted its context four times on a bucket of that size).
- Write every technical line in its exact form. `Design images:` holds `<node id> = <name>` pairs and nothing else, never a
  sentence; the factory checks the line of every bucket when it starts, and a sentence there stops the run. A bucket that
  exports nothing of its own (a sweep that pairs the images other buckets exported) leaves the line out, or writes
  `Design images: none`; put the explanation in another line, such as `Goal:`.

Check the plan twice before presenting it: could an engineer who has never seen this conversation implement the change from the plan alone? And, for a plan of code work, is it shorter than the code it describes? (A plan longer than the code has written the code.)

Ask the user to approve or adjust any key decision explicitly. When approved, copy this block into the "Current bucket" section of `PLAN.md` (the `reviewer` subagent compares the change with its "Done when"), then execute the bucket. For a plan the factory will build, every pending bucket keeps its own block in `PLAN.md` (see "A plan for the factory").

## Phase 5 — Checkpoint (after every bucket)

Stop and report:
1. **What was done** and where to see it (file, link, command to run).
2. **Verification result** — tests/build output, or what was checked. Be honest about anything not verified.
3. **Drift check** against the Intent Anchor:
   - Still serving the goal? Any success criterion advanced?
   - Did anything touch a non-goal or break a constraint?
   - Did any assumption turn out false?
4. **New decisions made** → add to the Decision Log.
5. **Plan impact** — does the Bucket Map need to change? If yes, propose the change explicitly (never silently re-plan).
6. Ask: *proceed to the next bucket, adjust, or stop?* Wait for the answer.

## Decision Log

Keep a running log; append at each checkpoint:

```
| # | Decision | Chosen | Alternatives | Why | Bucket | Confirmed by user |
```

If a later request contradicts a logged decision or the Intent Anchor, point it out and ask which one wins before acting.

## Persistence

- **Claude Code:** keep the Intent Anchor, Bucket Map (with status), and Decision Log in `PLAN.md` at the project root (or the path the user prefers). Update it at every checkpoint so a new session can resume from it, and put the update in the same commit as the work it describes (status, decisions, changed steps), not in a later one. The `reviewer` subagent reads this file. On resume, read `PLAN.md` first and summarize where things stand.
- **Claude chat:** keep the three blocks in the conversation; if the plan is long or will be shared, offer to put it in a doc.

## Style

- Be concise; plans are for scanning — bullets and short tables.
- Ask one round of questions at a time; never dump 15 questions.
- Push back when the plan or a request conflicts with the stated goal — that's the point of the drift check.
- Match the user's language.