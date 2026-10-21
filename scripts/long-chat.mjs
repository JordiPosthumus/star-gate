// Read-only check: is the LongChat limiter holding anything, and why?
//
// LongChat caps how many long prompts run at once on a worker. A request whose
// whole prompt is at or above the worker's threshold counts against the slot
// budget; anything beyond it waits in the queue instead of being dispatched.
// That protects host memory, which the engine exhausts before its own KV gauge
// or the memory guard reacts.
//
// This script prints the state of every worker and the recent hold/release
// events. It never sends inference traffic and never changes a setting.
//
// To change a setting:
//   workerControl(control_socket,'/set-long-chat',{id,enabled,min_prompt_tokens,slots})
// To turn it off entirely: the same call with {id,enabled:false}.
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const logPath = option('log', 'runtime/gateway.log');
// The dashboard payload omits per-worker admission detail; the gateway's own
// /workers endpoint is where the live counts live.
const statusUrl = option('status', 'http://127.0.0.1:30001/workers');
const events = Number(option('events', '10'));

const pad = (text, width) => String(text).padEnd(width);

// Settings live in the durable state file; live counts (in flight, held) come
// from the status payload. Reading both keeps this script read-only.
function readSettings() {
  const statePath = option('state', 'runtime/affinity.json');
  if (!fs.existsSync(statePath)) return new Map();
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  return new Map((state.workers ?? []).map(worker => [worker.id, worker.admission?.long_chat]));
}

async function readLive() {
  try {
    const response = await fetch(statusUrl);
    if (!response.ok) return new Map();
    const payload = await response.json();
    return new Map((payload.workers ?? payload.gateway?.workers ?? []).map(worker => [worker.id, worker]));
  } catch {
    return new Map();
  }
}

function describe(worker) {
  const longChat = worker.admission?.long_chat;
  if (!longChat || longChat.enabled !== true) return { row: [worker.id, 'off', '-', '-', '-'] };
  const threshold = Number.isSafeInteger(longChat.min_prompt_tokens) ? longChat.min_prompt_tokens : null;
  const slots = Number.isSafeInteger(longChat.slots) ? longChat.slots : null;
  return {
    row: [worker.id, 'on', `${longChat.in_flight}/${slots ?? '?'}`, longChat.held_requests ?? 0,
      threshold === null ? '?' : `${Math.round(threshold / 1000)}K`],
  };
}

async function readEvents() {
  if (!fs.existsSync(logPath)) return [];
  const lines = [];
  const stream = readline.createInterface({ input: fs.createReadStream(logPath), crlfDelay: Infinity });
  for await (const line of stream) {
    if (line.includes('request_long_chat_held') || line.includes('request_long_chat_resumed')
      || line.includes('worker_long_chat_changed')) lines.push(line);
  }
  stream.close();
  return lines.slice(-events);
}

function summarise(line) {
  try {
    const record = JSON.parse(line);
    const time = String(record.time ?? '').slice(11, 19);
    if (record.event === 'worker_long_chat_changed') {
      return `${time} ${record.node}: ${record.enabled ? `on (${record.slots} slots, ≥${record.min_prompt_tokens} tokens)` : 'off'}`;
    }
    const prompt = record.prompt_tokens === undefined ? '' : ` prompt=${record.prompt_tokens}`;
    return `${time} ${record.node}: ${record.event === 'request_long_chat_held' ? 'held' : 'released'}${prompt} (${record.reason ?? record.slots})`;
  } catch {
    return line.slice(0, 160);
  }
}

const settings = readSettings();
const live = await readLive();
if (!settings.size) {
  console.log('No workers declare admission settings.');
  process.exit(0);
}
const rows = [...settings].map(([id, longChat]) => {
  const worker = live.get(id) ?? { id };
  const liveSettings = worker.admission?.long_chat;
  const merged = liveSettings ? { ...longChat, in_flight: liveSettings.in_flight, held_requests: liveSettings.held_requests } : longChat;
  return describe({ ...worker, admission: { long_chat: merged } }).row;
});
console.log(`${pad('worker', 20)}${pad('long chat', 10)}${pad('in flight', 12)}${pad('waiting', 10)}threshold`);
for (const row of rows) console.log(pad(row[0], 20) + pad(row[1], 10) + pad(row[2], 12) + pad(row[3], 10) + row[4]);
console.log('\n"waiting" counts requests this limiter is holding. A held request is not dispatched and not rejected; it is released the moment a slot frees or the limiter is switched off.');
const history = await readEvents();
if (history.length) {
  console.log(`\nLast ${history.length} events:`);
  for (const line of history) console.log(`  ${summarise(line)}`);
} else {
  console.log('\nNo LongChat events recorded yet.');
}
