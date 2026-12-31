# Workspace kit

[![CI](https://github.com/Jakub-Owczarzak/ai-workspace-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/Jakub-Owczarzak/ai-workspace-kit/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/ai-workspace-kit)](https://www.npmjs.com/package/ai-workspace-kit)
[![License: MIT](https://img.shields.io/npm/l/ai-workspace-kit)](LICENSE)

Rules, skills, templates and checks that make an AI coding assistant work the way a careful engineer works: plan before building, keep the code and the docs true, prove what was done, get a second reader on the change, and ship with a clean history. Install with one `npx` command, answer a short questionnaire in your AI tool, and choose **solo**, **team** or **org**. It sits beside the skills, hooks and workflows a project already has, and never overwrites them. It follows Anthropic's [AI-native SDLC playbook](https://claude.com/resources/articles/the-ai-native-sdlc-playbook).

**New in 0.7.0:** [security checks](#security) for packages, secrets, code and GitHub workflows, while the assistant writes, during a factory run and on GitHub. Already installed? See [Upgrading](#upgrading). **New in 0.6.0:** a [script-driven factory](#the-factory-optional) (experimental), autonomous mode, a factory supervisor, a secret read guard and many [fixes](#fixed-in-060).

## What you get in each tool

- **Claude Code: the full kit.** Skills, rules, hooks, and the optional factory, with a fresh builder for each bucket and an independent reviewer who has not seen the conversation.
- **Cursor, Codex, OpenCode, Cline: a reduced version.** The same rules and skills, run by one agent. The review is the agent checking its own work, labelled `SELF-REVIEW`, which the review gate does not count as independent. A factory run costs more tokens this way ([Cost](docs/factory.md#cost)).
- **Proven and not proven.** Claude Code and browser e2e were run. OpenCode was tried on Windows. Cursor, Codex and Cline were written from their documentation and have not been run. Native e2e (Maestro) is experimental. Try the [checklist](docs/other-tools-checklist.md).

## Quick setup

Needs Node 18 or newer and git. Commands go in a terminal in your project folder; quoted prompts go into your AI tool, opened on that folder.

**1. Install the kit's files** (copies them into `.claude/workspace-kit/` and touches nothing else):

```text
npx ai-workspace-kit init
```

**2. Set up the workspace.** Paste this into your AI tool. It explains each option, shows a dry run, and installs only what you choose:

> Read `.claude/workspace-kit/skills/setup-workspace/SKILL.md` and follow it.

**3. Commit what was installed** (a factory run does not start with uncommitted kit files), then check it:

> Run `node scripts/workflow-config.mjs` and tell me which profile is active and what each control is set to.

**4. Plan your first piece of work:**

> Use the goal-first-planner skill. I want to <describe the goal>. Interview me, then plan it in small buckets.

**5. Optional: the factory.** The setup in step 2 asks about it right after the profile: **local** builds, tests, reviews and commits, then stops before any push; **pr** also pushes and opens pull requests. The default is no. With an approved `PLAN.md`, start it by hand with `/wk-run-factory` (Codex: `$wk-run-factory`). It never merges.

**6. Optional: end-to-end tests and screenshots:**

> Read the `wk-e2e-tests` skill and set `tests.e2e` to `browser` for this project. Tell me what it needs installed first.

**7. Change it later**, with the prompt below or in a terminal with `node .claude/workspace-kit/bin/cli.mjs config menu` ([the manager](docs/install-and-update.md#change-the-setup-later-the-manager)):

> Read `.claude/workspace-kit/skills/manage-workspace/SKILL.md` and follow it.

To have fewer "allow this command?" pop-ups, read [permissions](docs/permissions.md) first. It is your responsibility; the kit never writes these settings.

## Skills, rules and checks

| Skill | What it does |
|---|---|
| `/wk-goal-first-planner` | Interviews you for the goal, then plans and delivers in small buckets with checkpoints |
| `/wk-workspace-router` | Picks the right skill and docs for a task |
| `/wk-code-rules` (0.6.0) | Drafts code rules for your versions; saved after you approve. Not yet run with a model |
| `/wk-karpathy-explainer` (0.6.0) | Explains a topic, code or paper as text, diagram, page, video or cheat sheet ([chart](docs/profile-flows.md#explaining-something-the-explainer-skill)) |
| `/wk-wrap-up` (0.6.0) | Writes a handoff and the prompt for the next session |
| `/wk-security-check` (0.7.0) | Checks the whole project for security problems and fixes what you approve ([how](docs/security.md#check-an-existing-project-step-by-step)) |
| `/wk-pr-description`, `/wk-changelog-bump` | Pull request text from the diff; changelog entries and version bump |
| `/wk-readable-fix-plan`, `/wk-ultra-code-quality-review` | One scannable fix plan; a harsh maintainability review on request |
| `/wk-write-project-overview`, `/wk-figma-sync` | Keeps `AGENTS.md` true; turns UI changes into Figma frames (off by default) |
| `/wk-e2e-tests` | Browser (Playwright) or native (Maestro) tests, off by default ([how](docs/factory.md#end-to-end-tests-and-screenshots-testse2e)) |

- **Rules:** current docs before code, readable code, repo tidiness, fresh docs, commit gate, verification, test discipline. New in 0.6.0: current code, and UI markup (off by default).
- **Checks:** pre-commit and pre-push hooks, an independent [review gate](docs/review-gate.md), a [test-edit guard](docs/test-discipline.md), static checks on the kit's own files.
- **[Secret read guard](docs/config-checks.md#the-secret-read-guard-checksecret-read-guard) (0.6.0, Claude Code):** refuses to print `.env`, `.env.*`, `.dev.vars`, and a bare `env` or `printenv`. It is not a sandbox.

## Security

On in a new setup, each part with its own switch. Details and limits: [docs/security.md](docs/security.md). Charts: [where the checks run](docs/profile-flows.md#security-where-the-checks-run-and-the-check-that-you-start).

- **Any time, on an existing project too:** ask "is this project secure?" or type `/wk-security-check`. It checks everything, explains it with the most urgent first, and fixes what you approve on a separate branch. No factory needed ([step by step](docs/security.md#check-an-existing-project-step-by-step)). Without an assistant: `node scripts/security-check.mjs`.
- **While the assistant writes:** a short rule for safe code, and the reviewer looks at security and architecture. **Before a commit:** a new password, token or key blocks it.
- **In a factory run:** a new run first upgrades packages with a known high or critical vulnerability, and undoes an upgrade that breaks your checks. Packages, secrets and dangerous code that an agent adds are checked too.
- **On GitHub:** a pull request fails when it adds a vulnerable package, a secret or an unsafe workflow. The whole project is checked every week. No paid plan needed.

Apps with a chat or an agent get a guide and ten [prompt injection tests](docs/security.md#apps-with-a-chat-or-an-agent) that you start by hand. The kit uses OSV-Scanner, Gitleaks, Opengrep, Bandit and zizmor. A clean result does not prove that code is safe; a scan that could not run says NOT CHECKED. Dangerous C# code and GitLab are not covered.

## The factory (optional)

Agents carry an approved plan to pull requests: build, check, review, commit, push, watch CI. Details and proof: [docs/factory.md](docs/factory.md). Added in 0.6.0:

- **[Script-driven run](docs/factory.md#script-driven-experimental)** (experimental, GitHub only): `/wk-run-factory-driver` (`-local` for a local model through OpenCode). A script runs the plan with a fresh, clean worker per step; you choose the workers.
- **[Autonomous mode](docs/autonomous-mode.md)** (experimental, off by default): no questions, a decision policy, a deny list, a budget, and a wait through usage limits.
- **Supervisor** (experimental): a short worker for a [blocker no known repair covers](docs/autonomous-mode.md#recovery-a-stop-that-a-script-can-repair-is-repaired).
- **Design:** exact numbers are [saved before the first bucket](docs/design-sources.md), a [plan audit](docs/factory.md#checking-a-design) warns when plan and design disagree, and an [interaction check](docs/factory.md#interaction-crawl) (experimental) finds dead controls.
- **Review follow-up:** open items are kept in a [ledger](docs/factory.md#carry-forward-ledger) you can answer.
- **Control:** preflight, status, report, finish and [other commands](docs/autonomous-mode.md#watching-and-controlling-a-run-factory-guardmjs), a run log, token use per step, a token watcher and a local model check (both off by default).
- **Plans and checks:** new plan lines (`Changes tests:`, `Needs:`, `Time limit:` and others), `expected to fail until <what>`, flaky-test rerun, and [Python, .NET, Go and Rust commands](docs/factory.md#other-stacks-script-driven) (not run on a real project).
- **Repository:** stacked pull requests, finished-run cleanup, and a workflow that [deletes merged branches](docs/factory.md#merged-branches) (off by default).

## Fixed in 0.6.0

Old and new plans no longer mix, moved and ignored files no longer pollute a commit, a time-out ends everything a worker started, and `config` keeps the rules block of your `CLAUDE.md`. All changes, with pull request numbers: [CHANGELOG.md](CHANGELOG.md).

## Upgrading

Run `npx ai-workspace-kit@latest init --force`, then `npx ai-workspace-kit@latest apply --choices .claude/workspace-kit/choices.json --dry-run`, then the same without `--dry-run`. Files you edited are skipped. No new option is turned on for you: `apply` names the new ones, and [this list](docs/security.md#turn-them-on-in-an-existing-project) turns on the security checks. A model worker that needs a secret-looking variable must name it in `passEnv`. More: [updating](docs/install-and-update.md).

## Uninstall

One command takes out everything the setup installed, and nothing else:

```text
node .claude/workspace-kit/bin/cli.mjs uninstall          # a preview: shows what would go, changes nothing
node .claude/workspace-kit/bin/cli.mjs uninstall --yes    # removes it
```

Your own skills, scripts and hooks are never touched. Files you changed since the install are kept, and the command ends with a **prompt** for your AI tool, which asks you about each. To remove those too, run `uninstall --purge --yes`. Details: [Uninstall](docs/install-and-update.md#uninstall).

<!-- features-summary:start (generated by scripts/make-feature-matrix.mjs; do not edit by hand) -->
## What is on in each variant

Pick a profile (**Solo**, **Team**, **Org**) and say yes or no to the **factory**: six variants. The settings that differ most are below (— means not used without the factory); you can change every one of them.

| Setting | Solo | Team | Org | Factory Solo | Factory Team | Factory Org |
|---|:-:|:-:|:-:|:-:|:-:|:-:|
| Planning gates (`planning.gates`) | anchor | anchor | full | anchor | anchor | full |
| Test-first policy (`tests.tdd`) | bugs | on | on | bugs | on | on |
| Test-edit guard (`tests.guard`) | off | on | on | off | on | on |
| Independent review before push (`review.mode`) | advisory | advisory | required | advisory | advisory | required |
| Factory: confirm before pushing (`factory.pushConfirm`) | — | — | — | auto | auto | ask |
| Factory: small documentation fixes without a subagent (`factory.fastFix`) | — | — | — | docs | docs | off |
| Factory: an order found in text the builder reads (`factory.untrustedText`) | — | — | — | note | stop | stop |

Every other feature and setting, which ones the factory turns on and locks, and how to switch each one: **[all features and settings by variant](docs/features.md)**.
<!-- features-summary:end -->

## Where to go next

| You want | Read |
|---|---|
| What the kit is, and the workflow step by step | [concepts](docs/concepts.md), [workflow steps](docs/workflow-steps.md) |
| Solo, team and org [flow diagrams](docs/profile-flows.md#the-flow-in-each-profile-what-is-automated-what-needs-you): who does what, what blocks, where you decide | [profile flows](docs/profile-flows.md) |
| The factory, clean start, autonomous mode, design numbers | [factory](docs/factory.md), [clean start](docs/clean-start.md), [autonomous mode](docs/autonomous-mode.md), [design sources](docs/design-sources.md) |
| The security checks, what they send and what they miss | [security](docs/security.md) |
| Install, update, file layout and glossary | [install and update](docs/install-and-update.md), [reference](docs/reference.md) |
| Design principles, how it was checked, what is not proven | [design and evidence](docs/design-and-evidence.md) |

## Status and feedback

An early version (0.x), so expect rough edges. **Experimental** means run with stand-in workers or a few real runs only. [How it was checked](docs/design-and-evidence.md#11-how-it-was-checked-and-what-is-not-proven). How releases are made: [RELEASING.md](RELEASING.md). Contribute: [CONTRIBUTING.md](CONTRIBUTING.md). Feedback: [open an issue](https://github.com/Jakub-Owczarzak/ai-workspace-kit/issues/new/choose).

## Credits

[The AI-native SDLC playbook](https://claude.com/resources/articles/the-ai-native-sdlc-playbook), Louis Claxton, Anthropic, 2026-08-21; the quotes in `docs/playbook-mapping.md` are short and attributed. Built with Claude Code.
