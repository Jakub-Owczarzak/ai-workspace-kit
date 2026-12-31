# Security: details

Read this when a change touches outside input, login or access, secrets, packages, agents, MCP servers or CI workflows.
The short rule is `security.md`.

## Before you write the code

Answer these four questions. When you cannot, ask the user.

1. **Where does untrusted data enter?** Requests, files, URLs, webhooks, database text that users wrote, model output.
2. **What could it reach?** A query, a shell, the file system, a page, another service, an agent's tools.
3. **Who may do this,** and where does the server check it?
4. **What happens when it fails?** The answer must be "access denied", never "access given".

## Safe and unsafe, by language

| Risk | Unsafe | Safe |
|---|---|---|
| SQL, JS/TS | ``db.query(`... id = ${id}`)`` | `db.query('... id = $1', [id])` |
| SQL, Python | `cursor.execute(f"... {name}")` | `cursor.execute("... %s", (name,))` |
| SQL, C# | `FromSqlRaw("... " + name)` | `FromSqlInterpolated($"... {name}")` |
| Shell, JS/TS | `` exec(`git log ${ref}`) `` | `execFile('git', ['log', '--end-of-options', ref])` |
| Shell, Python | `subprocess.run(command, shell=True)` | `subprocess.run(["git", "log", "--end-of-options", ref])` |
| HTML, React | `dangerouslySetInnerHTML` with user text | `{text}`, or a maintained sanitizer |
| Files | `join(folder, name)` with an outside name | resolve the path, then check it is still inside the folder |
| Unsafe loading, Python | `pickle.loads(data)`, `yaml.load(data)` | `json.loads(data)`, `yaml.safe_load(data)` |
| Unsafe loading, C# | `BinaryFormatter` | `System.Text.Json` with a known type |
| Random tokens | `Math.random()`, `random.random()` | `crypto.randomUUID()`, `secrets.token_urlsafe()` |
| Server requests | fetch any URL a user gives | allow listed hosts only, and refuse internal addresses |

## Login, access and data

- Use the framework's or provider's login. Store passwords only as a slow hash (Argon2id, scrypt or bcrypt).
- Look up a record by its id **and** its owner. An id from the client proves nothing.
- With a database the client can reach (for example Supabase), access rules on every table are the only protection.
- Values in a client bundle or a mobile app are public, whatever the variable is called.
- Error messages for users give no stack trace, query or path. Logs hold no tokens, passwords or personal data.
- Test the refusal too: another user, no login, a wrong type, a value that is too large.

## Packages

- Assistants sometimes invent package names, and attackers register them. Check the registry page, the repository and
  the exact spelling before you install.
- Keep the version in a lockfile. Do not add a package for something the language or an installed package already does.
- An install script runs with your rights. Be suspicious of a small package that has one.
- When the project has `scripts/security-scan.mjs`, run it after a change to packages. "NOT CHECKED" is not the same as
  clean.
- Never edit `osv-scanner.toml` to silence a finding. Which findings are accepted is the owner's decision.

## Findings of a code scan

- A finding is a reason to look. Write the code in the safe way its line names. When it is safe as it is, leave it and say
  why in your report. Do not add `nosemgrep` or `nosec`: they do not count.

## Secrets in the repository

- When a scan reports a secret in your change, take it out: read it from an environment variable, and keep the value in a
  file that git ignores. For a test, use a value that is clearly fake.
- Never add `gitleaks:allow`, and never edit `.gitleaks.toml` or `.gitleaksignore` to silence a finding. The owner decides that.
- A real secret that was pushed has leaked. Deleting it is not enough: tell the owner to revoke it.

## Agents, MCP servers and model calls

When the project has such a feature, `ai-features-details.md` beside this file says more.

- Give an agent or MCP server the smallest set of tools and rights that does the job, read-only where possible.
- An agent that reads untrusted text must not also hold secrets and a way to send data out. Split those jobs.
- Model output is untrusted input. Validate it before it reaches a query, a shell, a page or a tool.
- Check access in code, not in a prompt. A prompt can be talked out of a rule.
- Irreversible actions (delete, pay, publish, deploy) need a person's approval.
- Treat changes to agent instructions, skills, hooks and MCP settings like code changes: they steer every later run.

## GitHub workflows

- Give `permissions:` explicitly, starting from `contents: read`.
- Pin actions to a full commit SHA, with the version in a comment.
- Never put `${{ github.event... }}` text inside `run:`. Pass it through `env:` and quote the variable.
- Do not check out and run a pull request's code under `pull_request_target`.

## Sources

Written in the kit's own words. For more: OWASP Top 10 (https://top10.owasp.org/), OWASP Top 10 for Agentic Applications
(https://genai.owasp.org/top-10-for-agentic-applications-2026/), the OWASP cheat sheet Secure Coding with AI
(https://cheatsheetseries.owasp.org/), and MITRE ATLAS (https://atlas.mitre.org/): AML.T0051 prompt injection, AML.T0053
agent tool invocation, AML.T0010 supply chain compromise, AML.T0055 unsecured credentials.
