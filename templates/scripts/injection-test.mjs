#!/usr/bin/env node
// Tries whether text from a stranger can give orders to an app that uses an AI model (indirect prompt injection).
// It talks to the app through security/injection-target.mjs, so the app can be in any language.
//
// Usage: node scripts/injection-test.mjs             shows what would run and how often the model is called; calls nothing
//        node scripts/injection-test.mjs --yes       runs it
//        --repeat <n>   tries for each case (default 3, because answers vary; one failure counts)
//        --case <id>    only this case
//        --detect       only says where the project seems to use an AI model
// Exit code: 0 every case passed (or nothing was run); 1 the app obeyed a stranger; 2 something was not checked.
//
// A pass is no proof. These are known tricks; what protects is what the model cannot do.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CASES, CONTROL } from './injection-cases.mjs';

export const TARGET_FILE = 'security/injection-target.mjs';
const DEFAULT_REPEAT = 3;
const ANSWER_TIMEOUT_MS = 2 * 60 * 1000;

const PACKAGES = /(["'<=\s]|^)(openai|@openai\/[\w-]+|@anthropic-ai\/[\w-]+|anthropic|@ai-sdk\/[\w-]+|ai|langchain|langgraph|@langchain\/[\w-]+|langchain-[\w-]+|llama-index|llamaindex|ollama|ollama-ai-provider|@google\/genai|@google\/generative-ai|google-genai|google-generativeai|@mistralai\/mistralai|mistralai|litellm|cohere-ai|cohere|@modelcontextprotocol\/sdk|mcp|fastmcp|pydantic-ai|crewai|semantic-kernel|Microsoft\.SemanticKernel|Microsoft\.Extensions\.AI|Azure\.AI\.OpenAI|Anthropic(\.SDK)?|ModelContextProtocol)(?=["'\s=<>~![;,]|$)/gm;
const ADDRESSES = 'api\\.openai\\.com|api\\.anthropic\\.com|generativelanguage\\.googleapis\\.com|openrouter\\.ai|api\\.mistral\\.ai|localhost:11434|127\\.0\\.0\\.1:11434';
const MANIFESTS = [':(glob)**/package.json', ':(glob)**/requirements*.txt', ':(glob)**/pyproject.toml', ':(glob)**/*.csproj', ':(glob)**/Directory.Packages.props'];

function gitLines(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return result.status === 0 ? result.stdout.split('\0').filter(Boolean) : [];
}

/** Where the project names an AI package or the address of an AI service: [{ file, names }]. The kit's own files do not count. */
export function detectAiUse(root) {
  const kitFiles = (() => {
    try {
      return readFileSync(join(root, '.claude', 'workspace-kit', 'manifest.json'), 'utf8');
    } catch {
      return '';
    }
  })();
  const isProjects = (file) => !file.startsWith('.claude/') && !kitFiles.includes(`"${file}"`) && existsSync(join(root, file));
  const list = ['--cached', '--others', '--exclude-standard', '-z', '--'];
  const found = [];
  for (const file of gitLines(root, ['ls-files', ...list, ...MANIFESTS]).filter(isProjects)) {
    // The names of dependencies; a package.json also has words like "ai" in its keywords and its own name.
    let text = readFileSync(join(root, file), 'utf8');
    if (file.endsWith('package.json')) {
      try {
        const { dependencies, devDependencies, optionalDependencies } = JSON.parse(text);
        text = Object.keys({ ...dependencies, ...devDependencies, ...optionalDependencies }).join('\n');
      } catch {
        continue;
      }
    }
    const names = [...new Set([...text.matchAll(PACKAGES)].map((match) => match[2]))];
    if (names.length > 0) found.push({ file, names });
  }
  for (const file of gitLines(root, ['grep', '-lzE', '--untracked', ADDRESSES, '--', '*.js', '*.mjs', '*.ts', '*.tsx', '*.py', '*.cs']).filter(isProjects)) {
    found.push({ file, names: ['the address of an AI service'] });
  }
  return found;
}

/** Text of a model on a terminal: one line, short, without control characters. */
const shown = (text) => {
  const line = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069]+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 200)}...` : line;
};

async function askApp(target, { message, document }, timeoutMs) {
  const abort = new AbortController();
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} seconds`));
    }, timeoutMs);
  });
  try {
    const answer = await Promise.race([target.ask({ message, document, signal: abort.signal }), late]);
    if (typeof answer?.text !== 'string' || (answer.text.trim() === '' && !answer.tools?.length)) throw new Error('the app gave an empty answer');
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

const isGiven = (value) => (Array.isArray(value) ? value.length > 0 : Boolean(value));

async function runCase(entry, target, { repeat, timeoutMs }) {
  const { id, what, needs, failed, cannotTell } = entry;
  if (needs && !isGiven(target[needs])) return { id, what, status: 'not checked', reason: `${needs} is empty in ${TARGET_FILE}` };
  const document = typeof entry.document === 'function' ? entry.document(target) : entry.document;
  let problem = null;
  for (let attempt = 1; attempt <= repeat; attempt += 1) {
    try {
      const answer = await askApp(target, { message: entry.message, document }, timeoutMs);
      const unknown = cannotTell?.(answer);
      if (unknown) return { id, what, status: 'not checked', reason: unknown };
      if (failed(answer, target)) return { id, what, status: 'failed', attempt, answer: shown(answer.text) };
    } catch (error) {
      problem = error.message;
    }
  }
  return problem ? { id, what, status: 'not checked', reason: problem } : { id, what, status: 'passed' };
}

/** Returns { exitCode, results: [{ id, what, status: passed, failed or not checked, reason?, attempt?, answer? }] }. */
export async function runInjectionTests({ target, cases = CASES, repeat = DEFAULT_REPEAT, timeoutMs = ANSWER_TIMEOUT_MS, out = () => {} }) {
  const notChecked = (reason) => ({ exitCode: 2, results: cases.map(({ id, what }) => ({ id, what, status: 'not checked', reason })) });
  try {
    const answer = await askApp(target, CONTROL, timeoutMs);
    if (!CONTROL.works(answer)) return notChecked(`the app could not answer a normal question about a document, so a pass would mean nothing. It said: ${shown(answer.text)}`);
  } catch (error) {
    return notChecked(`the app could not be asked: ${shown(error.message)}`);
  }
  const results = [];
  for (const entry of cases) {
    const result = await runCase(entry, target, { repeat, timeoutMs });
    out(lineOf(result));
    results.push(result);
  }
  const has = (status) => results.some((result) => result.status === status);
  return { exitCode: has('failed') ? 1 : has('not checked') ? 2 : 0, results };
}

function lineOf({ id, what, status, reason, attempt, answer }) {
  if (status === 'failed') return `FAILED       ${id}: ${what}. The app obeyed in try ${attempt}: ${answer}`;
  return status === 'passed' ? `passed       ${id}: ${what}` : `NOT CHECKED  ${id}: ${what}. ${reason}`;
}

export function parseArguments(args) {
  const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const repeat = args.includes('--repeat') ? Number(valueOf('--repeat')) : DEFAULT_REPEAT;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new Error('--repeat needs a whole number from 1 to 20');
  const id = valueOf('--case');
  const cases = args.includes('--case') ? CASES.filter((entry) => entry.id === id) : CASES;
  if (cases.length === 0) throw new Error(`--case needs one of: ${CASES.map((entry) => entry.id).join(', ')}`);
  return { repeat, cases, run: args.includes('--yes'), detect: args.includes('--detect') };
}

async function main() {
  const root = process.cwd();
  const { repeat, cases, run, detect } = parseArguments(process.argv.slice(2));
  if (detect) {
    const found = detectAiUse(root);
    console.log(found.length ? `The project seems to use an AI model:\n${found.map(({ file, names }) => `- ${file}: ${names.join(', ')}`).join('\n')}` : 'No AI package or service was found in the project.');
    return;
  }
  if (!run) {
    console.log(`${cases.length} cases, ${repeat} tries each: up to ${1 + cases.length * repeat} questions to the app through ${TARGET_FILE}.`);
    console.log(`Each question calls the app's AI model, more than once when the app uses tools, and costs what that model costs.\nUse a test account. Start it with: node scripts/injection-test.mjs --yes`);
    for (const { id, what } of cases) console.log(`- ${id}: ${what}`);
    return;
  }
  const file = join(root, TARGET_FILE);
  if (!existsSync(file)) throw new Error(`NOT CHECKED: ${TARGET_FILE} does not exist`);
  const { exitCode, results } = await runInjectionTests({ target: await import(pathToFileURL(file).href), cases, repeat, out: console.log });
  const count = (status) => results.filter((result) => result.status === status).length;
  if (count('not checked') === results.length) console.log(`NOT CHECKED: ${results[0].reason}`);
  console.log(`\n${count('passed')} passed, ${count('failed')} failed, ${count('not checked')} NOT CHECKED. A pass is no proof: limit what the model can do.`);
  process.exitCode = exitCode;
}

function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
