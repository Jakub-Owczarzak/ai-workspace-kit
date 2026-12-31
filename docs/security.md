# Security checks

- [Check an existing project, step by step](#check-an-existing-project-step-by-step)
- [What there is, and where it runs](#what-there-is-and-where-it-runs)
- [Turn them on in an existing project](#turn-them-on-in-an-existing-project)
- [On GitHub](#on-github) · [Apps with a chat or an agent](#apps-with-a-chat-or-an-agent) · [Accept a finding](#accept-a-finding)

![Where the security checks run: any time when you ask, while the assistant writes, before a commit, in a factory run, on every pull request and every week on GitHub](diagrams/flow-security.svg)

## Check an existing project, step by step

You can do this at any time, for example before you start to build in a project that already exists. You need the kit, git and
Node, but no factory and no plan.

1. **Install the checks.** A new setup has them on. When the project had the kit before 0.7.0,
   [turn them on](#turn-them-on-in-an-existing-project). Then commit the kit's files.
2. **Ask your assistant**, in your own words or with the command:

   > /wk-security-check Check the whole repository, the old commits too.

3. **Read the list.** The most urgent finding is first, with the place and what could happen. Nothing has been changed yet.
4. **Say what to fix**: "fix all", or name them. The assistant works on a separate branch (`security/upgrade-<date>` or
   `security/fix-<date>`), then runs the scans and your tests again.
5. **Do what only you can do**: revoke a leaked key where it was made, look at the branch, push and merge it.

![Security check by hand: you ask, the scans check the whole project, the assistant explains the findings, you approve, it fixes on a separate branch, proves it and reports what is left](diagrams/flow-security-check.svg)

**Without an assistant** the same checks run in a terminal, in the top folder of the project:

| Command | What it does |
|---|---|
| `node scripts/security-check.mjs` | every installed scan on the whole project, one report. `--history` adds the old commits, `--json` gives data |
| `node scripts/security-fix.mjs --dry-run` | shows which packages can be upgraded safely; without `--dry-run` it does it, on a branch |
| `node scripts/security-scan.mjs` | packages only, with those of low and medium severity |
| `node scripts/security-secrets.mjs --all` | secrets only; `--history` for the old commits |
| `node scripts/security-code.mjs --all` | dangerous code and workflows only |

`security-check.mjs` ends with exit code 0 when everything was checked and nothing was found, 1 when something was found, and
2 when nothing was found but not everything could be checked.

- **The package fix** handles npm, pnpm and uv. It never takes a major version or one younger than 3 days, and needs a check of
  yours that passes (lint, types, tests or build), because that is what proves the upgrade. When one breaks, it undoes everything.
  For other package managers the scan names the version to take.
- **A deeper review** is offered at the end: the assistant reads the code for what no scan sees, such as a page that does not
  check who asks. It runs only when you ask, and uses far more tokens.
- **Tested** with Claude Code on a small JavaScript project with planted problems. The skill was not run in other AI tools, and
  the deeper review was not measured.

## What there is, and where it runs

Each one is an option with its own switch. A new setup preselects those marked "on"; `config` changes them later.

| Option | What it does | Where it runs | New setup |
|---|---|---|---|
| `rule.security` | tells the assistant how to write safe code | in every session | on |
| `check.security-scan` | finds packages with known vulnerabilities, and malicious packages | by hand, in a factory run | on |
| `check.security-fix` | upgrades the vulnerable ones | by hand, at the start of a factory run | on |
| `skill.security-check` | runs every scan above and below on the whole project, explains the findings and fixes what you approve | when you ask: `/wk-security-check` | on |
| `check.secret-scan` | finds passwords, tokens and keys | by hand, before a commit, in a factory run | on |
| `check.code-scan` | finds dangerous JavaScript, TypeScript, Python and GitHub workflows | by hand, in a factory run | on |
| `workflow.security` | runs the scans above that are on | on GitHub: every pull request, every week | on for a project on GitHub |
| `rule.ai-features` | tells the assistant how to build a chat or an agent safely | when such a feature changes | when the project uses AI |
| `check.injection-test` | tries whether a stranger's text can give orders to your own chat or agent | by hand | when the project uses AI |

- **Downloads:** the scanners go to a cache folder in your home at the first use, with a pinned version and checksum:
  OSV-Scanner about 60 MB, Gitleaks about 9 MB, Opengrep 42 MB on Windows and about 160 MB on macOS and Linux. Python and
  workflow checks need [uv](https://docs.astral.sh/uv/), which downloads Bandit and zizmor.
- **What leaves your computer:** the names and versions of your packages go to [OSV.dev](https://osv.dev). No source code does.
- **NOT CHECKED** means that a scan could not run, for example without a network. A commit still goes through then. It is
  never shown as "clean".
- **Languages:** packages and secrets are checked in every language the scanners know, C# included. There is no scan for
  dangerous C# code.

## Turn them on in an existing project

An upgrade turns nothing on. Add the ones you want to `enabled` in `.claude/workspace-kit/choices.json` and run `apply` again:

```text
"rule.security", "check.security-scan", "check.secret-scan", "check.code-scan", "check.security-fix", "skill.security-check", "workflow.security"
```

Leave out `workflow.security` without GitHub. Secrets and problems that are
already in the project block nothing: only new ones do. The weekly run on GitHub does turn red for a vulnerable package.

## On GitHub

A pull request is compared with its target branch.

| Found | Pull request | Weekly run |
|---|---|---|
| Known high or critical vulnerability, malicious package | fails when new | fails |
| Secret | fails when new | listed |
| High-severity workflow problem | fails when new | listed |
| Dangerous code | warning when new | listed |
| Not checked | listed | listed |

- A failed check stops a merge only when you mark "Security checks" as required in the repository's settings.
- The scan scripts are taken from the target branch, so a pull request cannot change them for its own check. It can change the
  workflow file itself: read such a change before you merge.
- Only the end result of a pull request is searched for secrets. One that an earlier commit added and a later one removed is
  not found, although it has leaked. `node scripts/security-check.mjs --history` finds it.
- GitLab is not covered.

## Apps with a chat or an agent

`rule.ai-features` tells the assistant how to build such a feature safely. `check.injection-test` tries the result:

1. Write `ask()` in `security/injection-target.mjs`: it sends a message and a document to your app and returns the answer.
   The app can be in any language.
2. `node scripts/injection-test.mjs` shows the cases and the number of questions. `--yes` runs them.

- Each question costs what your app's model costs. Use a test account.
- One failure in three tries counts. An app that is down or gives an error is NOT CHECKED, never passed.
- A pass is no proof: the cases are known tricks. What protects is what the model cannot do.

## Accept a finding

Each file counts once it is merged, so accept the finding first, in a change of its own.

- Package: `osv-scanner.toml` beside the lockfile.
- Secret: `.gitleaks.toml` or `.gitleaksignore` in the repository's root.
- Code and workflows: there is no list. Code only warns; a workflow has to be corrected, or merged against the red check.
