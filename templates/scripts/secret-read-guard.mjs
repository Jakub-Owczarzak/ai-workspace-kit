#!/usr/bin/env node
// Secret read guard. A Claude Code PreToolUse hook that stops any agent from printing an env file into its transcript:
// `.env`, `.env.*` and `.dev.vars`. Example files (`.env.example`, `.sample`, `.template`, `.dist`) stay readable.
// Programs still load the files (`source`, `--env-file`, the app itself); only putting the values on screen is refused.
//
// The setup program merges this into `.claude/settings.json` (the `check.secret-read-guard` option), matcher
// "Read|Grep|Bash|PowerShell".
//
// Exit 0 = allowed. Exit 2 = refused; the message on stderr goes back to the agent. Limits, on purpose:
//   - It is not a sandbox. It stops the ordinary ways of reading a file, not a script written to get around it, and
//     not a command that prints the environment of a process.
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
