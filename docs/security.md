# Security checks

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
