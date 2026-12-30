# Security checks

All of them are options, and off by default. `config` turns them on.

| Option | What it looks at | Where it runs |
|---|---|---|
| `check.security-scan` | packages with known vulnerabilities, malicious packages | by hand, in a factory run |
| `check.security-fix` | upgrades the vulnerable ones | at the start of a factory run |
| `check.secret-scan` | passwords, tokens and keys | before a commit, in a factory run |
| `check.code-scan` | dangerous JavaScript, TypeScript, Python and GitHub workflows | in a factory run |
| `workflow.security` | runs the scans above that are on | on GitHub: every pull request, every week |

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
  not found, although it has leaked.
- GitLab is not covered.

## Accept a finding

Each file counts once it is merged, so accept the finding first, in a change of its own.

- Package: `osv-scanner.toml` beside the lockfile.
- Secret: `.gitleaks.toml` or `.gitleaksignore` in the repository's root.
- Code and workflows: there is no list. Code only warns; a workflow has to be corrected, or merged against the red check.
