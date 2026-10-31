import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SIDECAR_SYSTEM_PROMPT } from './review.mjs';

const PROVIDER_EXTENSION = fileURLToPath(new URL('../extensions/provider.js', import.meta.url));
const GUARD_EXTENSION = fileURLToPath(new URL('../extensions/guard.js', import.meta.url));

export function helperPrompt(briefText, instructions = '') {
  const extra = typeof instructions === 'string' && instructions.trim()
    ? `\n\n## Operator instructions for this review\n${instructions.trim()}\n`
    : '';
  return `${SIDECAR_SYSTEM_PROMPT}${extra}\n\n---\n\n${briefText}\n`;
}

export function buildHelperInvocation({
  config,
  project,
  promptPath,
  model,
  route = null,
  sessionKey = null,
  providerModel = null,
  piBin = process.env.SIDECAR_PI_BIN || 'pi',
}) {
  if (!config || typeof config !== 'object') throw new Error('SideCar helper needs configuration');
  if (typeof project !== 'string' || !project) throw new Error('SideCar helper needs a project directory');
  if (typeof promptPath !== 'string' || !promptPath) throw new Error('SideCar helper needs a prompt file');
  if (typeof model !== 'string' || !model) throw new Error('SideCar helper needs a model');
  if (!config.api_key && !providerModel) throw new Error('SIDECAR_API_KEY is required unless the current Pi provider can be reused');
  const env = {
    ...process.env,
    SIDECAR_PROJECT: project,
    SIDECAR_SANDBOX: config.sandbox,
    SIDECAR_STARGATE_URL: config.stargate_url,
    ...(config.api_key ? { SIDECAR_API_KEY: config.api_key } : {}),
    SIDECAR_MODEL: model,
    SIDECAR_MODEL_CONTEXT: String(config.model_context),
    SIDECAR_MODEL_MAX_TOKENS: String(config.model_max_tokens),
    ...(route ? { SIDECAR_ROUTE: route } : {}),
    ...(sessionKey ? { SIDECAR_SESSION_KEY: sessionKey } : {}),
  };
  const args = [
    '--mode', 'json',
    '--print',
    '--no-session',
    '--no-extensions',
    ...(providerModel ? [] : ['--extension', PROVIDER_EXTENSION]),
    '--extension', GUARD_EXTENSION,
    '--no-context-files',
    '--no-skills',
    '--no-prompt-templates',
    '--no-mcp',
    '--tools', 'read,grep,find,ls,sidecar_readonly',
    '--model', providerModel ?? `sidecar-stargate/${model}`,
    '--thinking', config.helper_thinking,
    '--append-system-prompt', promptPath,
    'Task: Review the SideCar brief in your appended system prompt. Return JSON only.',
  ];
  return { command: piBin, args, env, cwd: project };
}

export function helperActivity(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'turn_start') return 'reviewing';
  if (event.type === 'tool_execution_start') {
    const args = event.args ?? {};
    const target = args.path ?? args.file_path ?? args.pattern ?? args.command;
    return `${event.toolName ?? 'tool'}${typeof target === 'string' ? ` ${target.slice(0, 80)}` : ''}`;
  }
  if (event.type === 'message_start' && event.message?.role === 'assistant') return 'writing review';
  return null;
}

export function parseHelperJsonLines(stdout) {
  const texts = [];
  let usage = null;
  let error = null;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === 'message_end' && event.message?.role === 'assistant') {
      const content = Array.isArray(event.message.content)
        ? event.message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n').trim()
        : '';
      if (content) texts.push(content);
      if (event.message.usage) usage = event.message.usage;
      if (event.message.stopReason === 'error') error = 'SideCar helper model returned an error';
    }
    if (event?.type === 'error' && typeof event.message === 'string') error = event.message;
  }
  return { text: texts.at(-1) ?? String(stdout ?? '').trim(), usage, error };
}

/** Spawn one ephemeral Pi helper. It has no write/edit/bash tools and no session. */
export async function runHelper(invocation, { timeout = 180_000, signal, maxOutput = 4_000_000, onEvent } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let lineBuffer = '';
    let timedOut = false;
    const consume = line => {
      if (!line.trim()) return;
      try { onEvent?.(JSON.parse(line)); } catch { /* ignore non-JSON diagnostics */ }
    };
    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => {
      child.kill('SIGTERM');
      finish(new Error('SideCar helper aborted'));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeout);
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      if (stdout.length < maxOutput) stdout += text;
      lineBuffer += text;
      let index;
      while ((index = lineBuffer.indexOf('\n')) >= 0) {
        consume(lineBuffer.slice(0, index));
        lineBuffer = lineBuffer.slice(index + 1);
      }
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < maxOutput) stderr += chunk.toString('utf8');
    });
    child.once('error', error => finish(new Error(`SideCar helper could not start: ${error.message}`)));
    child.once('close', code => {
      consume(lineBuffer);
      if (timedOut) return finish(new Error(`SideCar helper timed out after ${Math.round(timeout / 1000)}s`));
      if (code !== 0) return finish(new Error(`SideCar helper exited ${code}: ${stderr.trim().slice(-800) || 'no stderr'}`));
      const parsed = parseHelperJsonLines(stdout);
      if (parsed.error) return finish(new Error(parsed.error));
      if (!parsed.text) return finish(new Error('SideCar helper returned no assistant text'));
      finish(null, { ...parsed, exitCode: code });
    });
  });
}
