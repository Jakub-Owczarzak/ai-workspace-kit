# Changelog

What changes for a user of the kit, per release. Numbers in brackets are pull requests. **Experimental** means
it has run with stand-in workers or a few real runs only. Releases before 0.6.0 have no entry here.

## Unreleased

### Fixed

- Two runs testing in a browser on one machine share the workers. Before, each fitted them to the free memory on its own,
  so together they started up to sixteen browsers. [#135]
- Browser tests an agent starts by hand are limited too, with `factory-guard.mjs e2e`. The limit applied only to
  `verify --e2e`, so `playwright test` run directly started as many browsers as its own settings said.
- The browser limit keeps 3 GB of free memory aside instead of 1, for what starts after the tests do.

## 0.7.1 (2026-12-31)

### Upgrading

- Upgrade as before (see 0.6.0). No installed file changes: only the `ai-workspace-kit` command itself.

### Fixed

- `--help` and `-h` after a command (`init --help`, `uninstall --yes --help`) show the help and change nothing. Before, the
  command ran. [#130]

## 0.7.0 (2026-12-31)

### Upgrading

- Upgrade as before (see 0.6.0). Nothing new is turned on; `apply` names the new options once. To turn the security
  checks on, add them to `enabled` in `.claude/workspace-kit/choices.json`: the list is in
  [docs/security.md](docs/security.md#turn-them-on-in-an-existing-project).
- With the security rule on, the text that every session loads grows by about 250 tokens.

### Added: security checks

On in a new setup, each with its own switch. A scan that could not run says NOT CHECKED, never "clean". [#123]

- **A rule for safe code** (`rule.security`) with examples for JavaScript, Python and C#. The reviewer now follows outside
  input through the change and looks at access, secrets, architecture and weakened protections. [#114]
- **Vulnerable packages** (`check.security-scan`): OSV-Scanner lists known vulnerabilities and malicious packages. [#113]
- **A check of the whole project at any time** (`skill.security-check`): `/wk-security-check` runs every installed scan, explains
  the findings with the most urgent first and fixes what you approve on a branch of its own. It works on an existing repository,
  without the factory. `node scripts/security-check.mjs` gives the same report without an assistant. [#127]
  [Step by step](docs/security.md#check-an-existing-project-step-by-step), with new charts of where each check runs. [#128]
- **Package fixes** (`check.security-fix`): `node scripts/security-fix.mjs` upgrades packages with a known high or critical
  vulnerability, in a commit of its own. An upgrade that breaks your checks is undone. It works without the factory [#127]; a
  new factory run starts with it, and `factory.security` sets that to `fix`, `report` or `off`. [#115, #116]
- **Packages an agent adds** are checked during the run. A malicious one stops it. [#117]
- **Secrets** (`check.secret-scan`): a new password, token or key blocks the commit, and is found during a run. [#118]
  `node scripts/security-secrets.mjs --history` looks for secrets in old commits. [#127]
- **Dangerous code** (`check.code-scan`) in JavaScript, TypeScript, Python and GitHub workflows: a finding goes back to an
  agent once, then to the reviewer. Python and workflows need uv. [#119, #120]
- **Proof that the checks ran**: the factory's run log and the evidence of each bucket name the checks that found nothing. [#124]
- **Checks on GitHub** (`workflow.security`): every pull request and every week, with read-only rights and no paid plan. [#120]
- **Apps with a chat or an agent** (`rule.ai-features`, `check.injection-test`, off unless the project uses AI): a guide, and
  ten harmless prompt injection tests that run only when you start them. [#121]

### Fixed

- **What a factory worker leaves running** is ended also when the computer cannot list its processes in time. [#129]

### Changed

- `apply` names a new option together with the new options it needs, and says when an option fits only some projects.
- The release workflow that the kit installs pins its actions to full commit ids. [#120]
- The kit's own repository runs the same checks, and `SECURITY.md` says how to report a problem. [#122]

## 0.6.1 (2026-12-29)

### Changed

- The README, which is also the npm page, now lists the features and fixes and how to upgrade. The package
  description names the main features. No installed file changes, so there is nothing to upgrade. [#112]

## 0.6.0 (2026-12-29)

### Upgrading

- In the project: `npx ai-workspace-kit@latest init --force`, then
  `npx ai-workspace-kit@latest apply --choices .claude/workspace-kit/choices.json --dry-run`, then the same
  command without `--dry-run`. Skills and scripts you did not edit are updated; edited ones are skipped. [#55, #77]
- An upgrade turns no new option on. The secret read guard is on by default in a new install; in an existing one
  you get a notice, and you add `check.secret-read-guard` to `enabled` in `.claude/workspace-kit/choices.json`. [#79]
- Model workers no longer receive secret-looking shell variables. If a worker needs one (for example
  `NPM_TOKEN`), name it in `passEnv` in `.claude/orchestrator.json`. [#77]
- Commit the kit's changed files before a factory run; the factory does not start with them uncommitted. An
  unedited kit update is committed for you. [#59, #83, #104]
- The factory stays off until `factory.mode` is set. Autonomous mode is off unless `"autonomy": "full"` is set. [#18]

### Added: the factory

- **Script-driven factory (experimental, GitHub only).** `scripts/factory-run.mjs` takes an approved plan through
  build, checks, review, commit, push and pull requests. Start it with `/wk-run-factory-driver` or
  `/wk-run-factory-driver-local`. `--detach` keeps it running after the chat ends, `--wait` follows it and
  `--help` lists the options. [#18, #27, #49, #54, #62, #63, #66, #78]
- **Workers you configure** in `.claude/orchestrator.json`: Claude Code, or a local model through OpenCode. A
  Claude worker starts clean, without your CLAUDE.md, memory, hooks, settings or connectors, which costs fewer
  tokens. [#18, #49]
- **Autonomous mode (opt-in, experimental):** a decision policy in the plan, no permission prompts but a deny
  list, an AI manager that waits out a usage limit, and a budget for the whole run. See
  [autonomous mode](docs/autonomous-mode.md). [#18, #33, #66]
- **Supervisor (experimental):** a short worker for a blocker that no known repair covers (`factory.supervisor`,
  `factory.supervisorCalls`, `factory.supervisorBudgetUsd`). [#22, #43, #66]
- **Design numbers are saved before the first bucket**, in `design/sources/`, not committed by default. [#18, #20, #21, #68]
- **Plan audit:** warns when the plan and the design disagree. It never stops a run. [#41]
- **Interaction check (experimental):** clicks through a running web app and reports dead controls, headers
  without names and sideways scrolling. [#38, #40]
- **Review follow-up:** open review items are kept in a ledger you can answer; before the third fix round a
  read-only worker looks for the cause; a final report shows which design frames were built. [#42, #44, #46]
- **New plan lines:** `Changes tests:`, `Needs:`, `Time limit:`, `Layout check:`, `Conventions:`, several folders
  on a `Design:` line, a `Figma:` link on its own, and `# services` lines in `AGENTS.md`. [#29, #30, #52, #63, #65, #70, #75, #82]
- **`expected to fail until <what>`** on a command in `AGENTS.md`: the check runs, its failure does not count. [#105]
- **New `factory-guard.mjs` commands**, among them `verify`, `status`, `report`, `finish` and `reset-run`. [#18, #20, #25, #71, #81, #83, #86]
- Token use per step in the pull request text. [#18]
- The factory checks work with Python, .NET and Go projects, and recognise `cargo` commands for Rust (none of
  these run on a real project). [#45]
- Browser test setup in one script (`scripts/e2e-setup.mjs`, checked with Expo only) and a static server for
  end-to-end tests without packages (`scripts/e2e-serve.mjs`, not yet run with a real suite). [#74, #94]
- A run log in `.claude/factory/run-log.txt`, for interactive runs too. [#73, #86]
- **Token watcher** (`scripts/token-watcher.mjs`, off by default): a table of model turns and tokens per step, for
  the pull request text. [#18]
- **Local model server check** (`scripts/local-llm-check.mjs`, off by default): says whether the server is up with
  your model loaded, without sending a prompt. A local-only run also calls it at the start. [#18, #49]
- A reviewer or fixer call that fails because of the model server is asked again, up to twice. [#56]
- Before a run, `factory-guard.mjs preflight` warns about a bucket much larger than the finished ones, and about
  names in its steps that the code does not have. [#32, #56]
- More script options: `--local`, `--all-local`, `--require-local-workers`, `--push-approved`, `--sources-only`,
  `--budget` and `--answer`. `"cleanStart": false` in `.claude/orchestrator.json` turns the clean worker start off.
  [#18, #49]

### Added: skills, rules and options

- **Code rules** (`/wk-code-rules`, on by default): drafts code rules for your versions and saves them after your
  approval. Not yet run with a model. [#47]
- **Explainer** (`/wk-karpathy-explainer`, on by default): explains a topic, code or paper as controlled English,
  a diagram, an interactive page, a narrated video or a cheat sheet. [#108]
- **Wrap up** (`/wk-wrap-up`, on by default): writes a handoff and the prompt for the next session. [#98]
- **Current code rule** (on by default) and a fuller readable code rule. [#47]
- **UI markup rule** (off by default, for projects with a user interface). [#37]
- **Secret read guard** (on by default): see Security. [#79, #89]
- **Delete merged branches** (GitHub workflow, off by default). [#25]
- The builder and fixer can read official documentation on the web. [#58]
- The planner puts a private file it needs from you into `.gitignore` before it asks for it. [#95]

### Changed

- Pull requests are stacked and the first one targets the default branch, so a merged stack reaches `main`. [#25]
- Checks run the project's build, `check:*`, lint, type and test scripts in every bucket; a missing command stops
  the run before anything is built. [#62, #99]
- A failed test is run once more and reported as flaky when it passes. [#85, #92]
- Only bugs hold a commit; in an interactive run, bugs that do not block are recorded as known gaps after three
  fix rounds. [#65, #80]
- A test-first bucket runs its new tests on the old code first, and the reviewer is told the result. [#65]
- A test that an earlier bucket added may be updated with the new behaviour; removed, skipped or loosened checks
  still block. [#75, #76]
- Questions only you can answer (a login, a secret, a yes to a push or deploy) come to you. [#70, #72]
- Recovery may repair a crashing end-to-end test server, within limits, and names it in the pull request. [#93]
- Browser workers are limited by free memory (`limits.e2eWorkers` sets a number). [#64, #100, #101]
- A usage limit that resets within 6 hours is waited out. [#66]
- One run at a time per folder; a new start says why the last one stopped. [#27, #54, #81]
- A finished run removes what it left behind and lists the known gaps. [#46, #71, #84, #90]
- Design review compares table columns and scroll width, up to six screenshot-and-design pairs per reviewer call
  (three with a local reviewer). [#31, #36]
- Each screenshot is kept once; long pull request texts are cut to fit. [#50, #51, #60, #67, #96]
- A kit file that differs only in line endings counts as unchanged. [#73, #91]

### Fixed

- With several tools, `config` no longer cuts the rules block from a `CLAUDE.md` that git keeps while git ignores
  `AGENTS.md`; `apply` keeps both copies up to date. [#109]
- An upgrade no longer counts a new option as announced while something it requires is off; you hear about it
  once that is on. [#110]
- A new plan no longer takes over the progress of an old one, including when both share a bucket. [#63, #68]
- Moved files, ignored but tracked files, and files that appeared between two starts no longer break or pollute a
  bucket commit. [#27, #35, #102]
- A worker time-out ends everything the worker started; `adb` and the browser extension keep running. [#27, #103]
- A restarted builder gets the last open review and your answers. [#28]
- A stale lock is removed; a missing program or a stopped Docker stops the run instead of wasting fix rounds. [#73, #99]
- Workers no longer stop your database or Docker services, and tool-installed files stay out of commits. [#70, #72]
- Old test evidence, old handoffs and checks that could not run no longer give a wrong result. [#68, #88, #91]
- The final summary says what was pushed and waits for CI. [#50, #54]
- A misspelled argument starts nothing. [#78]

### Security

- **Secret read guard:** refuses to print `.env`, `.env.*` and `.dev.vars`, and a bare `env` or `printenv`. It is
  not a sandbox: it does not cover `echo $NAME` or PowerShell's `Env:`. [#79, #89]
- Autonomous mode keeps a deny list that nothing switches off. A local OpenCode worker has no such list. [#18, #49]
- The supervisor cannot switch tests off, and its edits outside the factory folder are undone. [#43]
- A commit is refused after a failed check; `--owner-accepted` overrides it and is logged. [#97]
