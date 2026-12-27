#!/usr/bin/env node
// Passive, zero-PII thinking-pathology & workflow-shape telemetry for StarGate.
//
// Purpose (Loop B): identify which coarse workflow shapes (tool profile, code
// domain, context-size bucket, post-tool-error recovery) trigger long thinking
// spirals, high backtrack spin, client cancellations, or tool-error streaks in
// real daily usage — so clean-room MIT synthetic twin generators can target the
// highest-dividend regimes.
//
// Strict Privacy Rule: NEVER retain, store, or emit raw prompt text, answer
// text, file paths, tool arguments, or reasoning prose. Only closed-set enum
// tags, bounded numeric counters, and 12-hex session digests are kept.

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const TOOL_PROFILES = Object.freeze([
  'no_tools',
  'shell_edit',
  'browser_search',
  'vision',
  'other_tools',
]);

export const CODE_DOMAINS = Object.freeze([
  'ts_tsx',
  'python',
  'sql',
  'cad_3d',
  'rust_go_cpp',
  'other_code',
  'prose_only',
]);

export const PROMPT_BUCKETS = Object.freeze([
  'lt_4k',
  '4k_16k',
  '16k_64k',
  '64k_plus',
  'unknown',
]);

export const TURN_SIGNALS = Object.freeze([
  'initial_or_normal',
  'after_tool_error',
  'tool_chain',
]);

export const ANOMALY_REASONS = Object.freeze([
  'long_think_6k',
  'high_spin_pivots',
  'post_tool_error_spike',
  'tool_error_streak_3plus',
  'client_cancelled',
  'reasoning_loop_cut',
  'length_cap_hit',
]);

const PIVOT_RE = /\b(?:wait(?=[,!:\s])|actually(?=[,!:\s])|no,\s*wait\b|hmm,\s*wait\b|hold on(?=[,!:\s])|let me (?:re-?check|double[- ]check|re-?read|reconsider|start over)\b)/gi;
const TOOL_ERROR_RE = /(?:Traceback \(most recent call last\)|SyntaxError:|AssertionError|TypeError:|ValueError:|ReferenceError:|error TS\d{3,5}:|Command exited with code [1-9]|exit(?:ed with)? (?:status|code) [1-9]|\bFAIL(?:ED|URE)?\b.*(?:test|assert)|ENOENT:|EACCES:)/;

export function promptBucketForTokens(promptTokens) {
  if (!Number.isFinite(promptTokens) || promptTokens < 0) return 'unknown';
  if (promptTokens < 4096) return 'lt_4k';
  if (promptTokens < 16384) return '4k_16k';
  if (promptTokens < 65536) return '16k_64k';
  return '64k_plus';
}

function extractSafeContentSample(msg) {
  if (!msg || typeof msg !== 'object') return { textSample: '', hasImage: false };
  const c = msg.content;
  if (typeof c === 'string') return { textSample: c.slice(0, 8192), hasImage: false };
  if (Array.isArray(c)) {
    let hasImage = false;
    const parts = [];
    for (const item of c.slice(0, 16)) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'image_url' || item.type === 'image' || item.type === 'input_image') hasImage = true;
      else if (typeof item.text === 'string' && parts.length < 4) parts.push(item.text.slice(0, 2048));
    }
    return { textSample: parts.join('\n').slice(0, 8192), hasImage };
  }
  return { textSample: '', hasImage: false };
}

function detectCodeDomain(sample) {
  if (!sample) return 'prose_only';
  if (/(?:```(?:tsx?|typescript|jsx)\b|\.tsx?\b|\binterface\s+[A-Z]\w*|\bimport\s+type\b)/i.test(sample)) return 'ts_tsx';
  if (/(?:```(?:cad|scad)\b|\bbuild123d\b|\bcadquery\b|\bSolidCraft\b)/i.test(sample)) return 'cad_3d';
  if (/(?:```(?:py|python)\b|\bdef\s+\w+\s*\(|\bimport\s+(?:pytest|numpy|torch|mlx)\b|\.py\b)/i.test(sample)) return 'python';
  if (/(?:```sql\b|\bSELECT\s+.+\s+FROM\b|\bCREATE\s+TABLE\b)/i.test(sample)) return 'sql';
  if (/(?:```(?:rust|rs|go|golang|cpp|c\+\+|c)\b|\bfn\s+\w+\s*\(|\bstd::)/i.test(sample)) return 'rust_go_cpp';
  if (/```[a-z0-9_+-]+/i.test(sample)) return 'other_code';
  return 'prose_only';
}

export function classifyRequestShape(body) {
  const fallback = {
    tool_profile: 'no_tools',
    code_domain: 'prose_only',
    last_turn_signal: 'initial_or_normal',
    message_count_bucket: '1_2',
  };
  if (!body || typeof body !== 'object') return fallback;
  try {
    const msgs = Array.isArray(body.messages)
      ? body.messages
      : Array.isArray(body.input)
        ? body.input
        : [];
    const n = msgs.length;
    const message_count_bucket = n <= 2 ? '1_2' : n <= 8 ? '3_8' : n <= 24 ? '9_24' : '25_plus';

    let hasImage = false;
    const recentSamples = [];
    for (const m of msgs.slice(-4)) {
      const { textSample, hasImage: img } = extractSafeContentSample(m);
      if (img) hasImage = true;
      if (textSample) recentSamples.push(textSample);
    }

    const tools = Array.isArray(body.tools) ? body.tools : [];
    let tool_profile = 'no_tools';
    if (hasImage) {
      tool_profile = 'vision';
    } else if (tools.length > 0) {
      const names = tools
        .slice(0, 64)
        .map((t) => String(t?.function?.name ?? t?.name ?? '').toLowerCase())
        .join(' ');
      if (/(?:bash|shell|exec|run_command|edit|write|patch|apply_diff|pytest)/.test(names)) {
        tool_profile = 'shell_edit';
      } else if (/(?:browser|search|scrape|fetch|firecrawl|web)/.test(names)) {
        tool_profile = 'browser_search';
      } else {
        tool_profile = 'other_tools';
      }
    }

    let last_turn_signal = 'initial_or_normal';
    const tailMsg = msgs[msgs.length - 1];
    const tailRole = String(tailMsg?.role ?? '');
    if (tailRole === 'tool' || (tailRole === 'user' && Array.isArray(tailMsg?.content) && tailMsg.content.some((b) => b?.type === 'tool_result'))) {
      const { textSample } = extractSafeContentSample(tailMsg);
      last_turn_signal = TOOL_ERROR_RE.test(textSample) ? 'after_tool_error' : 'tool_chain';
    }

    const code_domain = detectCodeDomain(recentSamples.join('\n'));
    return { tool_profile, code_domain, last_turn_signal, message_count_bucket };
  } catch {
    return fallback;
  }
}

export class ThinkingTurnObserver {
  pivotCount = 0;
  linesObserved = 0;
  shingleTotal = 0;
  shingleRevisits = 0;
  #seenShingles = new Set();
  #wordTail = [];

  acceptLine(line) {
    if (typeof line !== 'string' || !line.length) return;
    this.linesObserved++;
    const matches = line.match(PIVOT_RE);
    if (matches) this.pivotCount += matches.length;

    const words = line
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!words.length) return;

    for (const w of words) {
      this.#wordTail.push(w);
      if (this.#wordTail.length >= 8) {
        if (this.#wordTail.length > 8) this.#wordTail.shift();
        // Stride every 4 words to keep overhead negligible on long streams.
        if ((this.shingleTotal + this.#wordTail.length) % 4 === 0 || this.shingleTotal === 0) {
          this.shingleTotal++;
          const digest = createHash('sha1').update(this.#wordTail.join(' ')).digest('hex').slice(0, 14);
          if (this.#seenShingles.has(digest)) {
            this.shingleRevisits++;
          } else if (this.#seenShingles.size < 1024) {
            this.#seenShingles.add(digest);
          }
        } else {
          this.shingleTotal++;
        }
      }
    }
  }

  summary() {
    const measured = Math.max(1, Math.floor(this.shingleTotal / 4));
    const revisitRatio = this.shingleTotal >= 32 ? Math.min(1, Number((this.shingleRevisits / measured).toFixed(3))) : 0;
    return {
      pivot_count: this.pivotCount,
      revisit_ratio: revisitRatio,
    };
  }
}

function medianOf(sorted) {
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function p90Of(sorted) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(0.9 * (sorted.length - 1)));
  return sorted[idx];
}

export class ThinkingAnomalyLedger {
  constructor({ filePath = null, maxAnomalies = 60, maxSamplesPerBucket = 256 } = {}) {
    this.filePath = filePath ? path.resolve(filePath) : null;
    this.maxAnomalies = maxAnomalies;
    this.maxSamplesPerBucket = maxSamplesPerBucket;
    this.startedAt = new Date().toISOString();
    this.updatedAt = this.startedAt;
    this.totalTurns = 0;
    this.totalAnomalyTurns = 0;
    this.reasonTotals = Object.fromEntries(ANOMALY_REASONS.map((k) => [k, 0]));
    this.buckets = new Map();
    this.recentAnomalies = [];
    this.sessionErrorStreaks = new Map();
    this.#saveTimer = null;
    if (this.filePath) this.#loadExisting();
  }
  #saveTimer;

  #loadExisting() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const doc = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (doc?.schema !== 1) return;
      this.startedAt = typeof doc.started_at === 'string' ? doc.started_at : this.startedAt;
      this.totalTurns = Number.isSafeInteger(doc.total_turns) ? doc.total_turns : 0;
      this.totalAnomalyTurns = Number.isSafeInteger(doc.total_anomaly_turns) ? doc.total_anomaly_turns : 0;
      for (const k of ANOMALY_REASONS) {
        if (Number.isSafeInteger(doc.reason_totals?.[k])) this.reasonTotals[k] = doc.reason_totals[k];
      }
      if (Array.isArray(doc.recent_anomalies)) {
        this.recentAnomalies = doc.recent_anomalies.slice(-this.maxAnomalies);
      }
      if (doc.buckets && typeof doc.buckets === 'object') {
        for (const [key, b] of Object.entries(doc.buckets)) {
          if (!b || typeof b !== 'object') continue;
          this.buckets.set(key, {
            tool_profile: TOOL_PROFILES.includes(b.tool_profile) ? b.tool_profile : 'other_tools',
            code_domain: CODE_DOMAINS.includes(b.code_domain) ? b.code_domain : 'prose_only',
            prompt_bucket: PROMPT_BUCKETS.includes(b.prompt_bucket) ? b.prompt_bucket : 'unknown',
            turns: Number.isSafeInteger(b.turns) ? b.turns : 0,
            anomaly_turns: Number.isSafeInteger(b.anomaly_turns) ? b.anomaly_turns : 0,
            pivot_sum: Number.isFinite(b.pivot_sum) ? b.pivot_sum : 0,
            samples: Array.isArray(b.samples) ? b.samples.filter((x) => Number.isFinite(x)).slice(-this.maxSamplesPerBucket) : [],
            reasons: Object.fromEntries(ANOMALY_REASONS.map((rk) => [rk, Number.isSafeInteger(b.reasons?.[rk]) ? b.reasons[rk] : 0])),
          });
        }
      }
      if ((doc.schema_patch ?? 1) < 2) {
        const cleanedRecent = [];
        for (const a of this.recentAnomalies) {
          const isNormalClose = a?.finish_reason === 'tool_calls' || a?.finish_reason === 'stop';
          const kept = Array.isArray(a?.reasons)
            ? a.reasons.filter((r) => !(isNormalClose && r === 'client_cancelled'))
            : [];
          if (kept.length > 0) cleanedRecent.push({ ...a, reasons: kept });
        }
        this.recentAnomalies = cleanedRecent;
        const realCancelByBucket = new Map();
        let realCancelTotal = 0;
        for (const a of cleanedRecent) {
          if (a.reasons.includes('client_cancelled')) {
            realCancelTotal++;
            const bk = `${a.tool_profile}|${a.code_domain}|${a.prompt_bucket}`;
            realCancelByBucket.set(bk, (realCancelByBucket.get(bk) ?? 0) + 1);
          }
        }
        this.reasonTotals.client_cancelled = realCancelTotal;
        let newTotalAnom = 0;
        for (const [bk, b] of this.buckets.entries()) {
          b.reasons.client_cancelled = realCancelByBucket.get(bk) ?? 0;
          const nonCancelSum = ANOMALY_REASONS.filter((r) => r !== 'client_cancelled')
            .reduce((acc, r) => acc + (b.reasons[r] ?? 0), 0);
          b.anomaly_turns = Math.min(b.turns, nonCancelSum + b.reasons.client_cancelled);
          newTotalAnom += b.anomaly_turns;
        }
        this.totalAnomalyTurns = newTotalAnom;
        this.#scheduleSave();
      }
    } catch {
      // Corrupt or partial state file never blocks gateway startup.
    }
  }

  record({
    client = 'unknown',
    worker = null,
    session = null,
    shape = null,
    usage = null,
    thinkingChars = 0,
    answerChars = 0,
    toolChars = 0,
    turnSummary = null,
    outcome = 'complete',
    finishReason = null,
  } = {}) {
    try {
      // Ignore background harvester probes if explicitly labeled so telemetry reflects real StarGate work.
      if (client === 'harvester' || client === 'tinyerc_harvester') return null;

      const safeShape = {
        tool_profile: TOOL_PROFILES.includes(shape?.tool_profile) ? shape.tool_profile : 'no_tools',
        code_domain: CODE_DOMAINS.includes(shape?.code_domain) ? shape.code_domain : 'prose_only',
        last_turn_signal: TURN_SIGNALS.includes(shape?.last_turn_signal) ? shape.last_turn_signal : 'initial_or_normal',
        message_count_bucket: ['1_2', '3_8', '9_24', '25_plus'].includes(shape?.message_count_bucket) ? shape.message_count_bucket : '1_2',
      };
      const promptTokens = Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : null;
      const completionTokens = Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : null;
      const prompt_bucket = promptBucketForTokens(promptTokens);

      const totalChars = Math.max(1, (thinkingChars || 0) + (answerChars || 0) + (toolChars || 0));
      const estThinkTokens =
        completionTokens !== null && thinkingChars > 0
          ? Math.round(completionTokens * (thinkingChars / totalChars))
          : Math.round((thinkingChars || 0) / 3.8);

      const pivotCount = Number.isSafeInteger(turnSummary?.pivot_count) ? turnSummary.pivot_count : 0;
      const revisitRatio = Number.isFinite(turnSummary?.revisit_ratio) ? turnSummary.revisit_ratio : 0;

      let errStreak = 0;
      const safeSession = typeof session === 'string' && /^[\da-f]{12}$/i.test(session) ? session.toLowerCase() : null;
      if (safeSession) {
        const prev = this.sessionErrorStreaks.get(safeSession) ?? 0;
        errStreak = safeShape.last_turn_signal === 'after_tool_error' ? prev + 1 : 0;
        this.sessionErrorStreaks.set(safeSession, errStreak);
        if (this.sessionErrorStreaks.size > 512) {
          this.sessionErrorStreaks.delete(this.sessionErrorStreaks.keys().next().value);
        }
      }

      const reasons = [];
      if (estThinkTokens >= 6000) reasons.push('long_think_6k');
      if (estThinkTokens >= 2500 && (pivotCount >= 18 || revisitRatio >= 0.35)) reasons.push('high_spin_pivots');
      if (safeShape.last_turn_signal === 'after_tool_error' && estThinkTokens >= 3000) reasons.push('post_tool_error_spike');
      if (errStreak >= 3) reasons.push('tool_error_streak_3plus');
      // SSE clients like `dsh` often close the socket immediately upon receiving a terminal
      // `finish_reason: "tool_calls"` or `"stop"` frame without waiting for `[DONE]`; only
      // count `client_cancelled` when no normal terminal finish_reason was reached.
      if (outcome === 'client_cancelled' && finishReason !== 'tool_calls' && finishReason !== 'stop') {
        reasons.push('client_cancelled');
      }
      if (outcome === 'reasoning_loop') reasons.push('reasoning_loop_cut');
      if (finishReason === 'length') reasons.push('length_cap_hit');

      this.totalTurns++;
      this.updatedAt = new Date().toISOString();
      if (reasons.length > 0) {
        this.totalAnomalyTurns++;
        for (const r of reasons) this.reasonTotals[r] = (this.reasonTotals[r] ?? 0) + 1;
      }

      const bKey = `${safeShape.tool_profile}|${safeShape.code_domain}|${prompt_bucket}`;
      let bucket = this.buckets.get(bKey);
      if (!bucket) {
        bucket = {
          tool_profile: safeShape.tool_profile,
          code_domain: safeShape.code_domain,
          prompt_bucket,
          turns: 0,
          anomaly_turns: 0,
          pivot_sum: 0,
          samples: [],
          reasons: Object.fromEntries(ANOMALY_REASONS.map((rk) => [rk, 0])),
        };
        this.buckets.set(bKey, bucket);
      }
      bucket.turns++;
      bucket.pivot_sum += pivotCount;
      bucket.samples.push(estThinkTokens);
      if (bucket.samples.length > this.maxSamplesPerBucket) bucket.samples.shift();
      if (reasons.length > 0) {
        bucket.anomaly_turns++;
        for (const r of reasons) bucket.reasons[r] = (bucket.reasons[r] ?? 0) + 1;
        this.recentAnomalies.push({
          time: this.updatedAt,
          client: typeof client === 'string' && /^[a-z0-9_-]{1,24}$/i.test(client) ? client : 'other',
          worker: typeof worker === 'string' && /^[\w-]{1,64}$/.test(worker) ? worker : null,
          session: safeSession,
          prompt_bucket,
          ...safeShape,
          est_think_tokens: estThinkTokens,
          completion_tokens: completionTokens,
          pivot_count: pivotCount,
          revisit_ratio: revisitRatio,
          outcome: typeof outcome === 'string' ? outcome : 'other',
          finish_reason: typeof finishReason === 'string' ? finishReason : null,
          reasons,
        });
        if (this.recentAnomalies.length > this.maxAnomalies) this.recentAnomalies.shift();
      }

      this.#scheduleSave();
      return { est_think_tokens: estThinkTokens, reasons };
    } catch {
      return null;
    }
  }

  #scheduleSave() {
    if (!this.filePath || this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.flushSync();
    }, 2000);
    this.#saveTimer.unref?.();
  }

  flushSync() {
    if (this.#saveTimer) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = null;
    }
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const rawBuckets = {};
      for (const [k, b] of this.buckets.entries()) rawBuckets[k] = b;
      const payload = JSON.stringify(
        {
          schema: 1,
          schema_patch: 2,
          started_at: this.startedAt,
          updated_at: this.updatedAt,
          total_turns: this.totalTurns,
          total_anomaly_turns: this.totalAnomalyTurns,
          reason_totals: this.reasonTotals,
          buckets: rawBuckets,
          recent_anomalies: this.recentAnomalies,
        },
        null,
        2,
      );
      const tmp = `${this.filePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, payload + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Telemetry persistence must never interrupt serving.
    }
  }

  snapshot() {
    const bucketRows = [];
    for (const [key, b] of this.buckets.entries()) {
      const sorted = [...b.samples].sort((x, y) => x - y);
      bucketRows.push({
        bucket_key: key,
        tool_profile: b.tool_profile,
        code_domain: b.code_domain,
        prompt_bucket: b.prompt_bucket,
        turns: b.turns,
        anomaly_turns: b.anomaly_turns,
        anomaly_rate: b.turns > 0 ? Number((b.anomaly_turns / b.turns).toFixed(3)) : 0,
        think_tokens_p50: medianOf(sorted),
        think_tokens_p90: p90Of(sorted),
        think_tokens_max: sorted.length ? sorted[sorted.length - 1] : 0,
        mean_pivots: b.turns > 0 ? Number((b.pivot_sum / b.turns).toFixed(2)) : 0,
        reasons: b.reasons,
      });
    }
    bucketRows.sort((a, b) => b.anomaly_turns - a.anomaly_turns || b.turns - a.turns);
    return {
      schema: 1,
      privacy: 'zero_raw_text_closed_enums_only',
      started_at: this.startedAt,
      updated_at: this.updatedAt,
      total_turns: this.totalTurns,
      total_anomaly_turns: this.totalAnomalyTurns,
      reason_totals: this.reasonTotals,
      by_workflow_bucket: bucketRows,
      recent_anomalies: [...this.recentAnomalies].reverse().slice(0, 25),
    };
  }
}

async function queryControlSocket(sockPath) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sockPath, () => {
      client.write('GET /thinking-anomalies HTTP/1.0\r\nHost: localhost\r\n\r\n');
    });
    const chunks = [];
    client.on('data', (c) => chunks.push(c));
    client.on('error', reject);
    client.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw.split('\r\n\r\n').slice(1).join('\r\n\r\n');
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const defaultSock = path.join(process.env.HOME || '', 'DSG', 'runtime', 'control.sock');
  const defaultFile = path.join(process.env.HOME || '', 'DSG', 'runtime', 'state', 'thinking-anomalies.json');
  try {
    const snap = fs.existsSync(defaultSock)
      ? await queryControlSocket(defaultSock)
      : new ThinkingAnomalyLedger({ filePath: defaultFile }).snapshot();
    console.log(JSON.stringify(snap, null, 2));
  } catch {
    const snap = new ThinkingAnomalyLedger({ filePath: defaultFile }).snapshot();
    console.log(JSON.stringify(snap, null, 2));
  }
}
