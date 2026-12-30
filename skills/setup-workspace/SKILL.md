---
name: setup-workspace
description: Set up the workspace kit in this project after `npx ai-workspace-kit init`. Asks which AI tools and which profile (solo, team, org) the project uses, explains every switchable rule, skill, hook and check in a line or two with its effect on the workflow, then installs only what was chosen. Use once per project, or again to add pieces or change tools and stack packs; to turn things off later use the manage-workspace skill. Never overwrites an existing file.
disable-model-invocation: true
---

# Set up the workspace kit in a project

Run in the **project root**. The kit was copied to `.claude/workspace-kit/` by
`npx ai-workspace-kit init` (call it `<KIT>`). This skill asks the questions and fills in the
project-specific parts; a small program, `<KIT>/bin/cli.mjs apply`, does the file work the same way on every
operating system, so you never copy files by hand.

**Ground rules (they exist because the project already has its own skills, hooks and files):**
- Never overwrite or reorder anything the user wrote. The program creates new files, adds marked blocks
  (`workspace-kit:start` ... `workspace-kit:end`) to instruction files, and skips anything that exists and
  differs. Report what it skipped.
- Kit skills are installed as `wk-<name>`, so they cannot collide with the project's own skills.
- Nothing is downloaded and nothing outside the project folder is touched.
- Do not depend on any skill, plugin or tool the user may not have. If a step needs one, say so and offer the
  manual alternative.
- Do not commit. The user reviews first.

## Step 0: check the kit is there

Look for `<KIT>/catalog/options.json` and `<KIT>/.kit-version`. If they are missing, stop and tell the user
to run `npx ai-workspace-kit init` in this folder first. Do not search elsewhere and do not
write kit files from memory. Say which kit version you found.

If the project already has an older copy of the kit, `init` writes nothing and lists the files that differ (this
skill itself may be the old one). Tell the user to run `init --force` (the kit folder is the kit's own; if it is
tracked in git, they review `git diff` afterwards) and then start the setup again.

## Step 1: look at the project (read-only, no questions)

Note: languages and build tools, the default branch, the lint / type-check / test / build commands, existing
assistant files (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.cursor/`, `.agents/`, `.opencode/`), existing skills
(list their names), existing git hooks (husky, lefthook, `.git/hooks`) and CI workflows, `CHANGELOG.md`, and a
framework that has a stack pack in `<KIT>/stacks/` (for example an `expo` dependency). Tell the user briefly
what you found so they can correct it.

## Step 2: the questionnaire (from the catalog, in rounds of at most four questions)

**Re-running the setup:** if `<KIT>/choices.json` exists, this is not a first install. Preselect from that recorded
choice (its `profile`, `enabled`, `overrides`, `tools`), not from the profile's defaults, and tell the user which
options are off now although the profile enables them by default (they were turned off earlier, with the manager or by
an answer of no). Leave those off unless the user says otherwise: `apply` turns on again whatever the choices include,
and says so. The profile in `<KIT>/choices.json` follows `.claude/workflow.json`; to change it afterwards use the manager.

Read `<KIT>/catalog/options.json`. **Use its `title`, `what` and `impact` text as written**; do not invent
explanations. Show each option as one line `title: what (effect: impact)`. Preselect each option's `default`
for the chosen profile.

1. **Round 1: tools and profile.** Which AI tools does this project use (Claude Code, Cursor, Codex,
   OpenCode, Cline)? Which profile (`solo`, `team`, `org`)? Quote each profile's `forWho` and `summary`.
   Default `solo`. If a stack pack matches, ask whether to add it. Tell the user where each tool will read
   the kit from (`<KIT>/adapters/<tool>.md`): with several tools the rules are written once, in `AGENTS.md`.
   **Round 1b: the factory layer** (one question, asked right after tools and profile are answered, because the
   answer depends on the tools). The factory is the optional layer where agents carry an approved plan through
   build, tests, review and commit without asking for each step (read the `what` and `impact` of
   `control.factory.mode`). Ask: "Add the factory layer?" with three answers: **No** (recommended; every profile
   defaults to off), **Yes, `local`** (builds, tests, reviews and commits, and stops before any push), **Yes, `pr`**
   (also pushes branches, opens the pull requests and watches CI; it never merges). Say what the chosen tools get:
   with Claude Code the builder and the reviewer are separate subagents; with any other tool one agent does all the
   work in separate passes, and its review is a SELF-REVIEW that a `required` review gate does not count
   (`wk-run-factory`, "Without subagents"), and it costs more tokens. On a yes: add `skill.run-factory` to `enabled`
   (the catalog's `requires` add `factory-core`, `review-gate`, `skill.pr-description` and `check.static`; say so)
   and put `factory.mode` in `overrides`. After `pr`, also ask `factory.host` (auto reads the git remote) and
   `factory.pushConfirm` (ask before every push, or auto); leave the other factory controls at their defaults and
   say they can be changed in Round 2. After `local` or `pr`, ask one more question about the **supervisor** (read the `what` and
   `impact` of `control.factory.supervisor`): when a run hits a blocker no known repair covers and that is not the user's to
   decide, a short supervisor worker may find the cause and fix the environment or tooling (or tell the fixer what to change in
   the code), instead of the run stopping; it costs
   money on every call. Ask: "Keep the supervisor on with its defaults (2 calls per run, 1.5 dollars per call), change its limits,
   or turn it off?" Four answers: **Keep the defaults** (recommended), **More calls** (ask for the number), **No limit** (sets
   `factory.supervisorCalls` to 0 and, with it, `factory.supervisorBudgetUsd` stays at its value unless the user also wants no cap
   of its own, which is 0; warn that the whole run is then bounded only by `budgetUsd` in `.claude/orchestrator.json`, and offer to
   set that), or **Off** (`factory.supervisor` to `off`: such a blocker stops the run). Record any change as `overrides`
   (`factory.supervisor`, `factory.supervisorCalls`, `factory.supervisorBudgetUsd`). Then ask about **autonomous mode**
   (`docs/autonomous-mode.md`): "Run the factory without permission prompts? A Claude builder, fixer or escalation worker
   then runs without asking and only a fixed deny list (`scripts/autonomy.mjs`) still applies; without it, a run waits
   for a person at every command the worker is not already allowed." Recommend **yes** for the factory, say that it is
   off by default and only changes Claude workers, and name the cost of a yes: the worker can run any command that is not
   on the deny list, so it belongs in a project and a folder the user is willing to let a run change. On a yes, set the
   top-level key `"autonomy": "full"` in `.claude/orchestrator.json` (add the key to the file when it exists; when it does
   not exist yet, tell the user to add the key when the file is created); on a no leave it out (the same as `"off"`).
   **If the script-driven factory is wanted** (`factory-driver`, `skill.run-factory-driver` or
   `skill.run-factory-driver-local`), ask **who does each job**, because chatting with a tool does not make the factory
   use it: "Which tool and model build, which review, and which supervise?" Offer the chosen tools; recommend a
   reviewer that differs from the builder where there is one, and say when it is the same (a self-review). Say which
   answers cost money (Claude Code is paid; a local model through OpenCode is not) and, for OpenCode, ask for the model
   as `<provider>/<model>` (`opencode models` lists them). For local workers enable `skill.run-factory-driver-local`,
   not `factory-driver-claude-config`. Keep the answers for Step 4, which writes them. Codex, Cursor and Cline cannot
   be set up by the script yet: say so, and that their worker entry is written by hand and is untested.
   On a no to the factory question, install no factory piece; running
   this setup again adds it later.
2. **Round 2: strictness.** List the controls (the catalog entries of kind `control`) with the profile's defaults
   (see the catalog `values`, and `docs/workflow-profiles.md`). Leave out the `factory.*` controls unless the answer to
   Round 1b was yes. Ask: keep the defaults, or change some? Only ask about the controls the user wants to change;
   record changes as `overrides`.
3. **Round 3: what to install.** One group per message, as a short list, then ask "accept the preselection or
   change it?": rules; skills; hooks and CI; review gate and checks; templates and settings. If the user
   wants changes, ask which ids. Options marked `appliesWhen` are off unless that condition is true for this
   project, whatever their `default` says: `check.security-fix` only after a yes in Round 1b (it would add the whole
   factory), `workflow.security` only when the git remote is on GitHub. When it is true, preselect those with `default` on
   and offer the others. For the two about AI models, `node .claude/workspace-kit/templates/scripts/injection-test.mjs --detect` shows
   what the project uses. Options in `requires` are added automatically; say which.
4. **Round 4: project facts for what was chosen.** Ask only for what a chosen option needs, using what you
   detected in Step 1 as the proposed answer:
   - commit hook: the lint, type-check and test commands (`project.commands`);
   - push hook or release workflow: the protected branch (`project.protectedBranch`; leave it out if the push
     hook should only run the review gate);
   - release workflow and changelog: the files that hold the version as `file:key`, for example
     `package.json:version` (`project.versionFiles`).
   Without these answers the program writes nothing for that piece and reports exactly what it needs.

If the user says "you decide", use the defaults and list them as assumptions in the summary.

## Step 3: preview, then apply

1. Write the answers to `<KIT>/answers.json`:
   `{ "profile": "...", "tools": ["claude-code", ...], "overrides": { "docs.check": "strict" },
   "enabled": ["rule.verification", "skill.pr-description", ...],
   "project": { "commands": { "lint": "...", "typecheck": "...", "test": "..." }, "protectedBranch": "main",
   "versionFiles": ["package.json:version"] } }` (ids from the catalog; `project` only for what was asked).
2. Preview: `node <KIT>/bin/cli.mjs apply --choices <KIT>/answers.json --dry-run`. Show the user the list
   (created, skipped, manual). Wait for a yes.
3. Apply: the same command without `--dry-run`. Never add `--force` unless the user asks to replace a file
   that the report listed as skipped, after you showed the difference.

## Step 4: finish what the program reports as MANUAL

**Workers of the script-driven factory**, when it was installed: write the answers of Round 1b with
`node scripts/factory-workers.mjs --builder <worker> --reviewer <worker> --supervisor <worker>` (add
`--autonomy full` on a yes to autonomous mode). A `<worker>` is `claude`, `claude:<model>` or
`opencode:<provider>/<model>`; the script's header lists the other options, such as `--opencode-config <path>`. Run it
with `--dry-run` first and show the result. An existing `.claude/orchestrator.json` is changed only with `--replace`,
and only after the user said yes to replacing their workers. For a local setup then run
`node scripts/local-llm-check.mjs` and show its lines.

An upgrade updates by itself the files that are still as the kit wrote them; what it skips was edited or has no
record. Read the `WARNING` lines first. A warning about older kit scripts means newer scripts may silently do nothing:
show the user the difference (`diff` each listed script against `<KIT>/templates/scripts/`), and only after they
agree run `apply` again with `--force`. That replaces kit-owned files only; `PLAN.md`, `CHANGELOG.md`,
`REVIEW.md`, `workflow.json` and the release workflow are never replaced. `NOTE` lines are information: for
example, plain-named skills from an earlier kit install now sit beside the `wk-` ones, and the user decides
whether to delete the old ones.

The program already did the hooks (a marked block chained into the project's own hook), the `.claude/settings.json`
keys (added, never replaced), the `.gitignore` block, the release workflow (a new file) and a `check:config`
script. Read the `MANUAL` and `SKIPPED` lines of the report and deal with each one the way its reason says.
Typical ones, with the same rules (new files only, marked blocks in existing files, show before writing):

- **Project overview:** if `AGENTS.md` does not exist and the overview was chosen, run
  `wk-write-project-overview` (create mode). Otherwise leave the user's `AGENTS.md` alone.
- **A hook the program could not edit** (lefthook, the Python `pre-commit` tool, a non-shell hook, a pre-push
  hook that reads stdin such as git-lfs): the `MANUAL` line is followed by the exact shell lines the kit would
  have added. Show them to the user to add to their own configuration. Do not rewrite their hook.
- **`.claude/settings.json` with comments:** show the two keys to add by hand.
- **Missing answers** (a protected branch, version files): ask, update `answers.json`, run `apply` again.
- **Placeholders:** fill the placeholders in the new template files (`PLAN.md`, `CHANGELOG.md`, ...) with what
  you detected, and ask about the ones you cannot fill. Leave no `<...>` behind.

## Step 5: verify (say what was run)

- The skill folders exist where each tool reads them, and each has a `SKILL.md`.
- If the config checks were installed: `node scripts/workflow-config.mjs` prints the chosen profile, and
  `node scripts/check-config.mjs` ends with no errors.
- If the changelog was installed: `node <skills folder>/wk-changelog-bump/scripts/changelog.mjs should-skip` runs.
  (Kit tests are not shipped to projects; do not look for them.)
- No leftover `<...>` placeholders in written files (search for them).
- Running the `apply` command a second time reports nothing created or updated.

## Step 6: summary

Report briefly: what was installed and where, what was skipped and why, the assumptions made, the files the
user still has to edit, and how to undo: `node <KIT>/bin/cli.mjs uninstall` shows a preview of everything the
setup added and `--yes` removes it (files the user edited since are kept, and a prompt lists them; `--purge` removes
those too). Suggest one first step; if the factory was added, say it is started by hand with the tool's own way of
starting `wk-run-factory`. Do not commit.

## Limits

- It does not download framework skills (for example Expo). A stack pack supplies routing rows and a rule; the
  skills come from the plugin or a repo-local copy.
- Hooks differ per project. Adapt; do not force one.
- Design sync needs the Figma connector and a Figma file; skip it for projects without a UI.
