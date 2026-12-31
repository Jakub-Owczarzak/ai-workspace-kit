// The project's own checks: which commands prove that it still works, and what happens when they run. They come from the
// Commands block of AGENTS.md and from package.json. The factory and the package fix both use this.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const COMMAND_LABELS = [
  ['lint', /^lint\b/i],
  ['typecheck', /^(?:type[ -]?check|types?)\b/i],
  ['test', /^tests?\b/i],
  ['build', /^build\b/i],
];
// The usual checks of other stacks, for a block without comments. A command that rewrites files is no check.
const KNOWN_COMMANDS = [
  ['lint', /^(?:(?:uv|poetry|pipenv) run )?(?:ruff check|flake8|pylint)\b(?!.*--fix)|^dotnet format\b.*--verify-no-changes|^(?:go vet|golangci-lint run|cargo clippy)\b(?!.*--fix)/],
  ['typecheck', /^(?:(?:uv|poetry|pipenv) run )?(?:mypy|pyright)\b/],
  ['test', /^(?:(?:uv|poetry|pipenv) run )?(?:python3? -m )?pytest\b|^(?:dotnet|go|cargo) test\b/],
  ['build', /^(?:(?:uv|poetry) run )?python3? -m build\b|^(?:dotnet|go|cargo) build\b/],
];

/**
 * The project's lint, type check, test and build commands from the Commands block of AGENTS.md: lines inside a fenced
 * code block that end with a comment naming the command (`npm run lint   # lint`). Unfilled `<placeholder>` lines are
 * skipped. Returns `{ lint, typecheck, test, build }` with only the ones found.
 */
export function projectCommands(agentsText) {
  const found = {};
  let inFence = false;
  for (const line of String(agentsText ?? '').split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) continue;
    const match = line.match(/^\s*(\S.*?)(?:\s+#\s*(.+?))?\s*$/);
    if (!match || match[1].startsWith('<')) continue;
    const [, command, label = ''] = match;
    if (/^services?\b/i.test(label)) continue; // started before the checks, not one of them
    // The comment names the command (`npm run lint   # lint`); without a helpful comment the script name does
    // (`npm run typecheck`, `npm test`), which is how most projects write the block, or the tool's usual command.
    const byLabel = COMMAND_LABELS.find(([, pattern]) => pattern.test(label));
    const script = command.match(/^(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(lint|type-?check|test|build)\b/i);
    const known = /e2e|end[ -]to[ -]end/i.test(label) ? null : KNOWN_COMMANDS.find(([, pattern]) => pattern.test(command));
    const name = byLabel ? byLabel[0] : script ? script[1].toLowerCase().replace('-', '') : (known?.[0] ?? null);
    if (name && !found[name]) found[name] = command;
  }
  return found;
}

const MAIN_CHECKS = ['lint', 'typecheck', 'test', 'build'];
const CHECK_SCRIPT = /^check[:-]/i;
const CHANGES_FILES = /fix|write|watch|update/i;
const PLACEHOLDER_TEST = /no test specified/i;
const LOCK_FILES = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun']];

function packageManifest(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

function packageManager(root, manifest) {
  const named = String(manifest?.packageManager ?? '').match(/^(npm|pnpm|yarn|bun)@/);
  if (named) return named[1];
  return LOCK_FILES.find(([file]) => existsSync(join(root, file)))?.[1] ?? 'npm';
}

/**
 * Every command that proves the project still works, as `[{ name, command }]`: the ones AGENTS.md names, then what the
 * project's package.json offers on top (a lint, type check, test or build script AGENTS.md leaves out, and every
 * `check:*` script). Nobody has to list these in PLAN.md. A script that rewrites files is no check.
 */
export function projectChecks(root, agentsText) {
  const declared = projectCommands(agentsText);
  const manifest = packageManifest(root);
  const scripts = manifest?.scripts ?? {};
  const run = (script) => `${packageManager(root, manifest)} run ${script}`;

  const checks = Object.entries(declared).map(([name, command]) => ({ name, command }));
  for (const name of MAIN_CHECKS.filter((main) => !declared[main])) {
    const script = [name, ...(name === 'typecheck' ? ['type-check'] : [])].find((key) => scripts[key]);
    if (script && !PLACEHOLDER_TEST.test(scripts[script])) checks.push({ name, command: run(script) });
  }
  for (const script of Object.keys(scripts)) {
    if (!CHECK_SCRIPT.test(script) || CHANGES_FILES.test(script)) continue;
    const named = new RegExp(`\\s${script.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
    if (checks.some((check) => named.test(check.command))) continue;
    checks.push({ name: script, command: run(script) });
  }
  return checks;
}

// The shell or the package manager saying the command does not exist, as opposed to the check finding a problem.
const CANNOT_RUN = /command not found|is not recognized as an internal or external command|missing script:|ERR_PNPM_NO_SCRIPT|couldn't find a script named|script not found/i;
const NOT_FOUND_EXITS = [127, 9009];
// Out of file handles, memory or disk: the check did not get far enough to say anything.
const MACHINE_ERRORS = /\b(EMFILE|ENFILE|ENOMEM|ENOSPC)\b|(JavaScript heap out of memory)/;

export function machineError(exit, output) {
  if (exit === 0) return null;
  const found = MACHINE_ERRORS.exec(output);
  return found ? (found[1] ?? found[2]) : null;
}

/**
 * Runs every check of the project once and returns `{ commands: { <name>: { command, exit, tail, cannotRun?, machine?, flaky? } } }`.
 * `cannotRun` marks a command that does not exist. It writes nothing. `run` is replaceable for tests. Never throws.
 */
export function runProjectChecks(root, { run = defaultRun, timeoutMs = 600000 } = {}) {
  let agents = '';
  try {
    agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  } catch {
    // No AGENTS.md: package.json can still name checks.
  }
  const commands = {};
  for (const { name, command } of projectChecks(root, agents)) {
    const once = () => {
      const result = run(command, { cwd: root, timeoutMs });
      const everything = `${result.stdout ?? ''}${result.stderr ?? ''}`.trimEnd();
      const exit = result.status ?? 1;
      // A missing command says so in a few lines; a long output that happens to hold those words is a check that ran.
      const cannotRun = exit !== 0 && (NOT_FOUND_EXITS.includes(exit) || (everything.split(/\r?\n/).length <= 20 && CANNOT_RUN.test(everything)));
      const machine = machineError(exit, everything);
      return { command, exit, tail: everything.split(/\r?\n/).slice(-3).join('\n').slice(-400), ...(cannotRun ? { cannotRun } : {}), ...(machine ? { machine } : {}) };
    };
    let outcome = once();
    // One failed run of a flaky check would excuse it for the whole run, so a failure is tried once more.
    if (outcome.exit !== 0 && !outcome.cannotRun) {
      const again = once();
      outcome = again.exit === 0 ? { ...again, flaky: true } : again;
    }
    commands[name] = outcome;
  }
  return { commands };
}

export function defaultRun(command, { cwd, timeoutMs }) {
  return spawnSync(command, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
}
