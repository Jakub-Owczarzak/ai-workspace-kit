#!/usr/bin/env node
// Secret read guard. A Claude Code PreToolUse hook that stops any agent from printing secrets into its transcript:
// the environment (`printenv`, a bare `env`) and the env files `.env`, `.env.*` and `.dev.vars`. Example files (`.env.example`, `.sample`, `.template`, `.dist`) stay readable.
// Programs still load the files (`source`, `--env-file`, the app itself); only putting the values on screen is refused.
//
// The setup program merges this into `.claude/settings.json` (the `check.secret-read-guard` option), matcher
// "Read|Grep|Bash|PowerShell".
//
// Exit 0 = allowed. Exit 2 = refused; the message on stderr goes back to the agent. Limits, on purpose:
//   - It is not a sandbox. It stops the ordinary ways of printing these, not a script written to get around it, and
//     not `echo $NAME` or PowerShell's `Env:` drive.
//   - It fails open: a payload it cannot read, or a crash, lets the call through.
//   - Only Claude Code runs this hook.

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const EXAMPLE = /\.(?:example|sample|template|dist)$/i;
const PRINTS = /^(?:cat|bat|type|head|tail|less|more|nl|tac|strings|xxd|od|grep|egrep|fgrep|rg|sed|awk|cut|sort|uniq|diff|base64|get-content|gc|select-string|sls)(?:\.exe)?$/i;
// Forms that show names or counts, never values.
const NAMES_ONLY = [/^cut\s+-d\s*(['"]?)=\1\s+-f\s*1\s/, /^(?:grep|egrep|rg)\s+(?:\S+\s+)*?-[a-zA-Z]*[cql][a-zA-Z]*\s/];

export function isSecretFile(path) {
  const name = String(path ?? '').split(/[\\/]/).pop();
  return /^(?:\.env(?:$|[.*])|\.dev\.vars(?:$|\.))/i.test(name) && !EXAMPLE.test(name);
}

/** The first env file a shell command would print, or ''. */
export function printedSecretFile(command) {
  for (const part of String(command ?? '').split(/\$\(|[;&|\r\n`()]/)) {
    const segment = part.trim();
    const words = segment.split(/[\s<>]+/).map((word) => word.replace(/^['"]+|['"]+$/g, ''));
    const verb = words.find((word) => word && !/^[A-Za-z_]\w*=/.test(word)) ?? '';
    if (!PRINTS.test(verb.split(/[\\/]/).pop()) || NAMES_ONLY.some((safe) => safe.test(`${segment} `))) continue;
    const file = words.find((word) => isSecretFile(word.replace(/^-{1,2}[\w-]+=/, '')));
    if (file) return file;
  }
  return '';
}

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|DATABASE_URL/i;

/**
 * The part of a shell command that would print environment variables that may hold secrets, or ''. Refused: `printenv` and a
 * bare `env` (everything), and `printenv NAME` for a name that looks secret. `env NAME=value program` runs a program and passes.
 */
export function printedEnvironment(command) {
  const rest = String(command ?? '').replace(/\b(?:printenv|env)\s*\|\s*cut\s+-d\s*(['"]?)=\1\s+-f\s*1\b/g, '');
  for (const part of rest.split(/\$\(|[;&|\r\n`()]/)) {
    const segment = part.replace(/(?:^|\s)2>\s*\S*/g, ' ').trim();
    const words = segment.split(/\s+/).map((word) => word.replace(/^['"]+|['"]+$/g, ''));
    const at = words.findIndex((word) => word && !/^[A-Za-z_]\w*=/.test(word));
    const verb = (words[at] ?? '').split(/[\\/]/).pop();
    const args = words.slice(at + 1).filter((word) => word && !word.startsWith('-'));
    if (verb === 'printenv' && (!args.length || args.some((name) => SECRET_NAME.test(name)))) return segment;
    if (verb === 'env' && words.slice(at + 1).every((word) => !word || /^(?:-0|--null)$/.test(word))) return segment;
  }
  return '';
}

/** `{ allow, reason }` for a hook payload (JSON text). */
export function decideFromPayload(text) {
  let payload;
  try {
    payload = JSON.parse(String(text ?? ''));
  } catch {
    return { allow: true, reason: '' };
  }
  const input = payload?.tool_input ?? {};
  let file = '';
  if (payload?.tool_name === 'Read' && isSecretFile(input.file_path)) file = input.file_path;
  if (payload?.tool_name === 'Grep' && [input.path, input.glob].some(isSecretFile) && input.output_mode === 'content') file = input.path ?? input.glob;
  if (payload?.tool_name === 'Bash' || payload?.tool_name === 'PowerShell') file = printedSecretFile(input.command);
  if (!file && payload?.tool_name === 'Bash' && printedEnvironment(input.command)) {
    return {
      allow: false,
      reason:
        'Blocked: this would print environment variables, secrets among them, into the transcript. ' +
        'To see which names are set, run: printenv | cut -d= -f1. A program that needs the values reads them itself.',
    };
  }
  if (!file) return { allow: true, reason: '' };
  return {
    allow: false,
    reason:
      `Blocked: this would print the secrets in ${file} into the transcript. ` +
      `To see which names are set, run: cut -d= -f1 ${file}. To test for one: grep -c '^NAME=' ${file}. ` +
      'A program that needs the values loads the file itself (source, --env-file).',
  };
}

function main() {
  try {
    const verdict = decideFromPayload(readFileSync(0, 'utf8'));
    if (verdict.allow) return 0;
    console.error(verdict.reason);
    return 2;
  } catch {
    return 0;
  }
}

/** True when this file was started directly. Both sides are real paths, because argv[1] keeps a symlink or a short name. */
function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) {
  process.exit(main());
}
