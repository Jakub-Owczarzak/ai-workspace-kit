#!/usr/bin/env node
// Checks that the local model server behind the factory's local workers answers, before a long run starts.
// Usage: node scripts/local-llm-check.mjs [--root <dir>] [--timeout <seconds>] [--min-context <tokens>] [--json]
// Exit 0: a local server answered with the model loaded; 1: a problem, also when no worker is local or a worker is paid
// without being named in "allowPaidWorkers".
//
// It reads .claude/orchestrator.json, takes the workers that are local ("side": "local"), works out the model and the
// server from OPENCODE_CONFIG and OPENCODE_CONFIG_CONTENT (the worker's "env", else this shell's), and asks the server
// for its model list (GET <baseURL>/models). The first request after loading a model can be slow, so one request that
// times out is tried once more. It sends no prompt and never prints the API key.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocalWorker, localRunProblems, onLocalWorkers } from './tool-adapters.mjs';

export const DEFAULT_TIMEOUT_SECONDS = 30;
// The largest context a builder reached in a measured local run was about 204K tokens.
export const DEFAULT_MIN_CONTEXT = 131072;
// Free GPU memory below this (MiB) is named: a larger context, a browser or another app can fill it, and a server that runs out
// either crashes or spills into system memory and slows to a crawl (the Qwen4 run dipped to 379 MiB free at a 131K context).
export const GPU_FREE_NOTE_MIB = 1000;

/** Free memory (MiB) of each NVIDIA GPU, or null when nvidia-smi is not there. */
export function nvidiaFreeMemory() {
  const run = spawnSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 10000 });
  if (run.error || run.status !== 0) return null;
  const values = String(run.stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map(Number).filter(Number.isFinite);
  return values.length ? values : null;
}

const isThisMachine = (baseURL) => {
  try {
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(baseURL).hostname);
  } catch {
    return false;
  }
};

/** llama.cpp's own answer for the context it runs with (GET /props, next to /v1), when /models does not say. */
async function serverContext({ baseURL, apiKey }, timeoutSeconds, fetchFn) {
  try {
    const response = await fetchFn(`${baseURL.replace(/\/+$/, '').replace(/\/v1$/, '')}/props`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(Math.min(timeoutSeconds, 10) * 1000) });
    if (!response.ok) return undefined;
    const body = await response.json();
    const context = body?.default_generation_settings?.n_ctx ?? body?.n_ctx;
    return typeof context === 'number' ? context : undefined;
  } catch {
    return undefined;
  }
}

/** The number of slots a llama.cpp server runs (GET /props: total_slots), or undefined when it does not say. */
async function serverSlots({ baseURL, apiKey }, timeoutSeconds, fetchFn) {
  try {
    const response = await fetchFn(`${baseURL.replace(/\/+$/, '').replace(/\/v1$/, '')}/props`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(Math.min(timeoutSeconds, 10) * 1000) });
    if (!response.ok) return undefined;
    const slots = (await response.json())?.total_slots;
    return typeof slots === 'number' ? slots : undefined;
  } catch {
    return undefined;
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The model, server address and key a local worker is set up with: { model, modelId, baseURL, apiKey, configuredContext } or { problem }. */
export function localWorkerSettings(worker, shellEnv = {}) {
  // A worker without settings of its own gets the ones of the shell that starts the factory.
  const env = { OPENCODE_CONFIG: shellEnv.OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT: shellEnv.OPENCODE_CONFIG_CONTENT, ...worker?.env };
  let fromFile = null;
  if (env.OPENCODE_CONFIG) {
    fromFile = readJson(env.OPENCODE_CONFIG);
    if (!fromFile) return { problem: `its OPENCODE_CONFIG file (${env.OPENCODE_CONFIG}) is missing or not valid JSON.` };
  }
  let fromContent = null;
  if (env.OPENCODE_CONFIG_CONTENT) {
    try {
      fromContent = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    } catch {
      return { problem: 'its OPENCODE_CONFIG_CONTENT is not valid JSON.' };
    }
  }
  const command = Array.isArray(worker?.command) ? worker.command : [];
  const flag = command.findIndex((part) => part === '-m' || part === '--model');
  const model = fromContent?.model ?? fromFile?.model ?? (flag >= 0 ? command[flag + 1] : undefined);
  if (!model || typeof model !== 'string' || !model.includes('/')) return { problem: 'no model named "<provider>/<model>" was found (OPENCODE_CONFIG_CONTENT, OPENCODE_CONFIG or -m).' };
  const providerId = model.split('/')[0];
  const modelId = model.slice(providerId.length + 1);
  const a = fromFile?.provider?.[providerId];
  const b = fromContent?.provider?.[providerId];
  if (!a && !b) return { problem: `no provider "${providerId}" is defined for the model ${model}.` };
  const options = { ...a?.options, ...b?.options };
  const models = { ...a?.models, ...b?.models };
  if (!options.baseURL) return { problem: `the provider "${providerId}" has no options.baseURL.` };
  return { model, modelId, baseURL: String(options.baseURL), apiKey: options.apiKey ? String(options.apiKey) : '', configuredContext: models[modelId]?.limit?.context };
}

/** GET <baseURL>/models, once more if the first request times out. Returns { models } or { error }. */
async function askServer({ baseURL, apiKey }, timeoutSeconds, fetchFn) {
  const url = `${baseURL.replace(/\/+$/, '')}/models`;
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetchFn(url, { headers, signal: AbortSignal.timeout(timeoutSeconds * 1000) });
      if (!response.ok) return { error: `the server answered HTTP ${response.status}.` };
      const body = await response.json();
      const list = Array.isArray(body) ? body : body?.data;
      if (!Array.isArray(list)) return { error: 'the server answered, but not with a model list.' };
      return { models: list };
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      lastError = timedOut ? `the server did not answer within ${timeoutSeconds} s (tried twice).` : `could not connect (${error?.cause?.code ?? error?.code ?? error?.message}).`;
      if (!timedOut) break;
    }
  }
  return { error: lastError };
}

/**
 * The check itself: { ok, problems, notes, serverNotes, servers }. `serverNotes` are the notes about the running server (its
 * context, the free GPU memory): a run prints only these when it checks the server itself at its start.
 */
export async function checkLocalLlm({ root, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS, minContext = DEFAULT_MIN_CONTEXT, fetchFn = fetch, env = process.env, freeMemory = nvidiaFreeMemory, allLocal = false } = {}) {
  const servers = [];
  const serverNotes = [];
  const written = readJson(join(root, '.claude', 'orchestrator.json'));
  if (!written) return { ok: false, problems: ['.claude/orchestrator.json is missing or not valid JSON.'], notes: [], servers };
  const { config, moved } = allLocal ? onLocalWorkers(written) : { config: written, moved: [] };
  const { problems, notes } = localRunProblems(config);
  if (moved.length) notes.push(`This run is all local: ${moved.join(', ')} use${moved.length === 1 ? 's' : ''} the local model instead of the paid worker in .claude/orchestrator.json.`);
  const local = Object.entries(config.workers ?? {}).filter(([, worker]) => isLocalWorker(worker));

  const asked = new Map();
  for (const [name, worker] of local) {
    const settings = localWorkerSettings(worker, env);
    if (settings.problem) {
      problems.push(`Worker ${name}: ${settings.problem}`);
      continue;
    }
    const program = worker.command?.[0];
    if (program && /[\\/]/.test(program) && !existsSync(program)) problems.push(`Worker ${name}: the program ${program} does not exist.`);

    const key = `${settings.baseURL}|${settings.modelId}`;
    if (!asked.has(key)) {
      const answer = await askServer(settings, timeoutSeconds, fetchFn);
      const entry = answer.models?.find((item) => item?.id === settings.modelId);
      const result = { baseURL: settings.baseURL, model: settings.modelId, workers: [], problem: '', context: undefined };
      if (answer.error) result.problem = `the model server at ${settings.baseURL}: ${answer.error} Is it started and is the model loaded?`;
      else if (!entry) result.problem = `the server at ${settings.baseURL} does not list the model ${settings.modelId}. It lists: ${answer.models.slice(0, 5).map((item) => item?.id).join(', ') || 'nothing'}.`;
      else if (entry.loaded === false || ['unloaded', 'not_loaded', 'loading'].includes(String(entry.status ?? '').toLowerCase())) result.problem = `the model ${settings.modelId} is listed but not loaded (status ${entry.status ?? 'unknown'}). Load it, then start again.`;
      else {
        let context = entry.context_length ?? entry.max_context_length;
        if (typeof context !== 'number') context = await serverContext(settings, timeoutSeconds, fetchFn);
        if (typeof context === 'number') {
          result.context = context;
          if (context < minContext) serverNotes.push(`The server runs the model with a context of ${context} tokens, below ${minContext}. A builder that fills it keeps cutting its own history and re-reading, and the bucket runs out of time (a server restarted at 65536 did that to a bucket in the Qwen4 run); builders reached 118000 to 204000 when they had room.`);
          if (typeof settings.configuredContext === 'number' && context < settings.configuredContext) serverNotes.push(`The worker config allows ${settings.configuredContext} tokens, but the server runs ${context}.`);
        }
        // The factory runs its workers one at a time. With several slots on one shared cache, a long review prompt and a picture
        // compete for it and the picture fails ("failed to process mtmd chunk", run 13: 11 failures in 25 minutes).
        const slots = await serverSlots(settings, timeoutSeconds, fetchFn);
        if (typeof slots === 'number' && slots > 1) serverNotes.push(`The server runs ${slots} slots, but the factory runs its workers one at a time. Start the server with --parallel 1, so the whole context goes to one worker: with ${slots} slots on one shared cache, a reviewer that reads pictures can run out of cache (HTTP 500 "failed to process mtmd chunk").`);
      }
      asked.set(key, result);
      servers.push(result);
    }
    asked.get(key).workers.push(name);
  }
  for (const result of servers) if (result.problem) problems.push(`Workers ${result.workers.join(', ')}: ${result.problem}`);
  // A server on this machine shares its GPU with everything else you run; name it when little is free.
  if (servers.some((result) => !result.problem && isThisMachine(result.baseURL))) {
    const free = freeMemory?.();
    if (free?.length && Math.min(...free) < GPU_FREE_NOTE_MIB) serverNotes.push(`The GPU has ${Math.min(...free)} MiB free. A browser, a larger context or another program can fill it, and then the model server crashes or slows to a crawl. Close what you do not need before a long run.`);
  }
  return { ok: problems.length === 0, problems, notes: [...notes, ...serverNotes], serverNotes, servers };
}

function parseArgs(argv) {
  const args = { root: process.cwd(), timeoutSeconds: DEFAULT_TIMEOUT_SECONDS, minContext: DEFAULT_MIN_CONTEXT, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--root') args.root = resolve(argv[(index += 1)]);
    else if (argv[index] === '--timeout') args.timeoutSeconds = Number(argv[(index += 1)]);
    else if (argv[index] === '--min-context') args.minContext = Number(argv[(index += 1)]);
    else if (argv[index] === '--json') args.json = true;
    else if (argv[index] === '--all-local') args.allLocal = true;
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const result = await checkLocalLlm(args);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    for (const server of result.servers) if (!server.problem) console.log(`ok: ${server.model} answers at ${server.baseURL} (workers ${server.workers.join(', ')}${server.context ? `, context ${server.context}` : ''}).`);
    for (const note of result.notes) console.log(`note: ${note}`);
    for (const problem of result.problems) console.log(`problem: ${problem}`);
    if (result.ok) console.log('The local model server is ready.');
  }
  process.exit(result.ok ? 0 : 1);
}
