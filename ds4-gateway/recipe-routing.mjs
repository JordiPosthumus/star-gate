// Recipe-aware placement primitives for Star Gate + spark-ds41f.
//
// Grounded in live Spark TP3 ring physics (DeepSeek-V4.1-Flash on GB10):
//   - Concurrency 1-2 stays in the high-speed decode zone (~92-113 tok/s);
//     concurrency >= 3 crosses the MoE bandwidth cliff (~35-44 tok/s).
//   - spark-ds41f runs max_parallel_prefills=1 and chunked prefill (6144);
//     colliding two large prefills or injecting a large cold prefill into two
//     active decode streams degrades latency for every stream on that ring.
//   - Keyless multi-turn traffic (affinity: "none") carries large reusable
//     prefixes that benefit from soft prefix-fingerprint locality when the
//     preferred ring is still inside the fast-decode zone.
//
// Pure functions and bounded in-memory caches only; zero disk I/O, zero
// plaintext retention.
import {createHash} from 'node:crypto';

export const DEFAULT_PREFIX_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_PREFIX_MAX_ENTRIES = 1024;
export const DEFAULT_COLD_PREFILL_TOKENS = 16000;
export const DEFAULT_SESSION_PROMPT_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_SESSION_PROMPT_MAX_ENTRIES = 2048;
export const DEFAULT_WARM_DELTA_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_WARM_DELTA_MAX_TOKENS = 6144;
export const DEFAULT_COMPACTION_RATIO = 0.85;
export const DEFAULT_COMPACTION_MIN_PREV_TOKENS = 16384;
const MAX_PREFIX_CHARS = 8192;
const MIN_SYSTEM_TOOLS_CHARS = 256;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function extractText(content, budget) {
  if (budget.left <= 0 || content == null) return '';
  if (typeof content === 'string') {
    const slice = content.slice(0, budget.left);
    budget.left -= slice.length;
    return slice;
  }
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (budget.left <= 0) break;
    if (!isObject(part)) continue;
    // Skip raw base64 image payloads so fingerprints stay cheap and bounded.
    if (part.type === 'image_url' || part.type === 'input_image' || part.type === 'image') {
      parts.push('[image]');
      budget.left -= 7;
      continue;
    }
    if (typeof part.text === 'string' && part.text) {
      const slice = part.text.slice(0, budget.left);
      budget.left -= slice.length;
      parts.push(slice);
    }
  }
  return parts.join('\n');
}

// Compute a privacy-preserving SHA-256 fingerprint of a conversation's stable
// prefix (system/developer instructions + first user turn). Returns null when
// the body has no recognizable prefix text.
export function extractPrefixFingerprint(body) {
  if (!isObject(body)) return null;
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages || !messages.length) return null;
  const budget = {left: MAX_PREFIX_CHARS};
  const pieces = [];
  if (body.system !== undefined) {
    const sys = typeof body.system === 'string' ? body.system : extractText(body.system, budget);
    if (sys) {
      const slice = typeof body.system === 'string' ? sys.slice(0, budget.left) : sys;
      if (typeof body.system === 'string') budget.left -= slice.length;
      pieces.push(`sys:${slice}`);
    }
  }
  if (typeof body.developer === 'string' && body.developer && budget.left > 0) {
    const slice = body.developer.slice(0, budget.left);
    budget.left -= slice.length;
    pieces.push(`dev:${slice}`);
  }
  let sawUser = false;
  for (const msg of messages) {
    if (!isObject(msg) || budget.left <= 0) continue;
    const role = typeof msg.role === 'string' ? msg.role : '';
    if (role === 'system' || role === 'developer') {
      const text = extractText(msg.content, budget);
      if (text) pieces.push(`${role}:${text}`);
      continue;
    }
    if (role === 'user') {
      const text = extractText(msg.content, budget);
      if (text) pieces.push(`user:${text}`);
      sawUser = true;
      break;
    }
    // Stop if the conversation starts with an unusual role after system.
    break;
  }
  if (!sawUser && !pieces.length) return null;
  const joined = pieces.join('\0');
  if (joined.length < 16) return null;
  return createHash('sha256').update(joined).digest('hex');
}

// Compute a privacy-preserving SHA-256 fingerprint of just the shared harness
// prefix (system/developer instructions + tool definitions), excluding any user
// turns. Only hashes substantial prompts (>= 256 chars) so generic short system
// prompts never collapse unrelated conversations onto one ring.
export function extractSystemToolsFingerprint(body) {
  if (!isObject(body)) return null;
  const budget = {left: MAX_PREFIX_CHARS};
  const pieces = [];
  if (body.system !== undefined) {
    const sys = typeof body.system === 'string' ? body.system : extractText(body.system, budget);
    if (sys) {
      const slice = typeof body.system === 'string' ? sys.slice(0, budget.left) : sys;
      if (typeof body.system === 'string') budget.left -= slice.length;
      pieces.push(`sys:${slice}`);
    }
  }
  if (typeof body.developer === 'string' && body.developer && budget.left > 0) {
    const slice = body.developer.slice(0, budget.left);
    budget.left -= slice.length;
    pieces.push(`dev:${slice}`);
  }
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!isObject(msg) || budget.left <= 0) break;
      const role = typeof msg.role === 'string' ? msg.role : '';
      if (role !== 'system' && role !== 'developer') break;
      const text = extractText(msg.content, budget);
      if (text) pieces.push(`${role}:${text}`);
    }
  }
  if (Array.isArray(body.tools) && body.tools.length && budget.left > 0) {
    try {
      const serialized = JSON.stringify(body.tools);
      if (serialized && serialized.length > 2) {
        const slice = serialized.slice(0, budget.left);
        budget.left -= slice.length;
        pieces.push(`tools:${slice}`);
      }
    } catch { /* ignore non-serializable tools */ }
  }
  if (!pieces.length) return null;
  const joined = pieces.join('\0');
  if (joined.length < MIN_SYSTEM_TOOLS_CHARS) return null;
  return createHash('sha256').update(`sys-tools\0${joined}`).digest('hex');
}

// Bounded, TTL-evicting in-memory map: prefix SHA-256 -> {nodeId, updatedAt}.
export class PrefixAffinityCache {
  constructor({ttlMs = DEFAULT_PREFIX_TTL_MS, maxEntries = DEFAULT_PREFIX_MAX_ENTRIES, now = () => Date.now()} = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
  }

  get(fingerprint, at = this.now()) {
    if (typeof fingerprint !== 'string' || !fingerprint) return null;
    const entry = this.entries.get(fingerprint);
    if (!entry) return null;
    if (at - entry.updatedAt > this.ttlMs) {
      this.entries.delete(fingerprint);
      return null;
    }
    // Refresh LRU order on read.
    this.entries.delete(fingerprint);
    this.entries.set(fingerprint, entry);
    return entry.nodeId;
  }

  set(fingerprint, nodeId, at = this.now()) {
    if (typeof fingerprint !== 'string' || !fingerprint || typeof nodeId !== 'string' || !nodeId) return;
    this.entries.delete(fingerprint);
    this.entries.set(fingerprint, {nodeId, updatedAt: at});
    if (this.entries.size > this.maxEntries) {
      for (const [key, entry] of this.entries) {
        if (at - entry.updatedAt > this.ttlMs || this.entries.size > this.maxEntries) {
          this.entries.delete(key);
        }
        if (this.entries.size <= this.maxEntries) break;
      }
    }
  }

  size() {
    return this.entries.size;
  }
}

// Bounded in-memory tracker of each keyed session's last observed prompt size
// and worker. Used to distinguish warm short-delta continuations (which vLLM
// coalesces into a single chunked-prefill step) from heavy cold prefills, and
// to detect client-side prompt compaction where prefix locality is already lost.
export class SessionPromptTracker {
  constructor({
    ttlMs = DEFAULT_SESSION_PROMPT_TTL_MS,
    maxEntries = DEFAULT_SESSION_PROMPT_MAX_ENTRIES,
    now = () => Date.now(),
  } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
  }

  get(sessionKey, at = this.now()) {
    if (typeof sessionKey !== 'string' || !sessionKey) return null;
    const entry = this.entries.get(sessionKey);
    if (!entry) return null;
    if (at - entry.updatedAt > this.ttlMs) {
      this.entries.delete(sessionKey);
      return null;
    }
    return entry;
  }

  record(sessionKey, {nodeId, promptTokens, cachedTokens = null} = {}, at = this.now()) {
    if (typeof sessionKey !== 'string' || !sessionKey) return;
    if (typeof nodeId !== 'string' || !nodeId) return;
    if (!Number.isSafeInteger(promptTokens) || promptTokens <= 0) return;
    this.entries.delete(sessionKey);
    this.entries.set(sessionKey, {
      nodeId,
      promptTokens,
      cachedTokens: Number.isSafeInteger(cachedTokens) && cachedTokens >= 0 ? cachedTokens : null,
      updatedAt: at,
    });
    if (this.entries.size > this.maxEntries) {
      for (const [key, entry] of this.entries) {
        if (at - entry.updatedAt > this.ttlMs || this.entries.size > this.maxEntries) {
          this.entries.delete(key);
        }
        if (this.entries.size <= this.maxEntries) break;
      }
    }
  }

  size() {
    return this.entries.size;
  }
}

// Classify an incoming keyed turn relative to the session's last recorded turn.
// - compacted: prompt shrank below `compactionRatio` of a >=16K previous prompt;
//   the client rewrote/truncated history so existing KV prefix locality is gone.
// - warm_short_delta: same worker within `warmWindowMs` and prompt grew by at
//   most `warmDeltaMaxTokens` (spark-ds41f 6,144-token coalescing chunk budget).
// - warm_large_delta: same worker, but a large new chunk must be prefilled.
export function classifySessionDelta(prev, {
  nodeId = null,
  promptTokens = null,
  now = Date.now(),
  warmWindowMs = DEFAULT_WARM_DELTA_WINDOW_MS,
  warmDeltaMaxTokens = DEFAULT_WARM_DELTA_MAX_TOKENS,
  compactionRatio = DEFAULT_COMPACTION_RATIO,
  compactionMinPrevTokens = DEFAULT_COMPACTION_MIN_PREV_TOKENS,
} = {}) {
  if (!prev || !Number.isFinite(promptTokens) || promptTokens < 0 || !Number.isFinite(prev.promptTokens) || prev.promptTokens <= 0) {
    return Object.freeze({
      kind: 'unknown',
      estimatedDeltaTokens: Number.isFinite(promptTokens) ? promptTokens : null,
      compacted: false,
      warmShortDelta: false,
      previousPromptTokens: prev?.promptTokens ?? null,
    });
  }
  if (prev.promptTokens >= compactionMinPrevTokens && promptTokens < prev.promptTokens * compactionRatio) {
    return Object.freeze({
      kind: 'compacted',
      estimatedDeltaTokens: promptTokens,
      compacted: true,
      warmShortDelta: false,
      previousPromptTokens: prev.promptTokens,
    });
  }
  const sameNode = typeof nodeId === 'string' && nodeId === prev.nodeId;
  const fresh = Number.isFinite(prev.updatedAt) && now >= prev.updatedAt && (now - prev.updatedAt) <= warmWindowMs;
  if (sameNode && fresh) {
    const delta = Math.max(0, promptTokens - prev.promptTokens);
    const warmShortDelta = delta <= warmDeltaMaxTokens;
    return Object.freeze({
      kind: warmShortDelta ? 'warm_short_delta' : 'warm_large_delta',
      estimatedDeltaTokens: delta,
      compacted: false,
      warmShortDelta,
      previousPromptTokens: prev.promptTokens,
    });
  }
  return Object.freeze({
    kind: 'cold_or_stale',
    estimatedDeltaTokens: promptTokens,
    compacted: false,
    warmShortDelta: false,
    previousPromptTokens: prev.promptTokens,
  });
}

// Estimate how many jobs on `node` are currently in the prefill phase.
// Combines gateway-observed active jobs that have not emitted a first semantic
// token yet with fresh vLLM engine phase counters when available.
export function activePrefillCount(node, activeJobsList = [], native = null, now = Date.now()) {
  let gatewayPrefills = 0;
  for (const job of activeJobsList) {
    if (!job || job.cancelled) continue;
    const phase = job.observer?.phase;
    if (phase === 'awaiting_content' || phase === undefined) gatewayPrefills++;
  }
  if (native && native.connected !== false && Number.isFinite(native.at) && now - native.at <= 5000) {
    if (Number.isSafeInteger(native.running) && Number.isSafeInteger(native.decoding_requests)) {
      const enginePrefills = Math.max(0, native.running - native.decoding_requests);
      return Math.max(gatewayPrefills, enginePrefills);
    }
  }
  return gatewayPrefills;
}

// Rank eligible workers with recipe-aware fast-decode-zone protection, soft
// prefix-fingerprint affinity for keyless traffic, and prefill-decode
// interference avoidance.
//
// When `softDecodeSlots` is null/disabled and no prefix/prefill hint applies,
// ordering is identical to the gateway's original load + fair-rotation policy.
export function chooseRecipePlacement(eligible, {
  hasCapacity,
  activeCount,
  requestCapacity,
  directReserved = () => false,
  sessionCount = () => 0,
  activeJobs = () => [],
  nativeTelemetry = () => null,
  softDecodeSlots = null,
  primaryNodeIds = null,
  preferredNodeId = null,
  prefixScope = 'conversation',
  incomingPromptTokens = null,
  isColdPrompt = false,
  coldPrefillThreshold = DEFAULT_COLD_PREFILL_TOKENS,
  now = Date.now(),
} = {}) {
  if (!Array.isArray(eligible) || !eligible.length) return undefined;
  const preferredPool = eligible.filter(node => !directReserved(node));
  const pool = preferredPool.length ? preferredPool : eligible;

  const softCapFor = nodeId => {
    if (Number.isSafeInteger(softDecodeSlots) && softDecodeSlots >= 1) return softDecodeSlots;
    if (softDecodeSlots && typeof softDecodeSlots === 'object') {
      const v = softDecodeSlots[nodeId];
      if (Number.isSafeInteger(v) && v >= 1) return v;
    }
    return null;
  };
  const anySoftCap = pool.some(n => softCapFor(n.id) !== null);
  const primaryRank = new Map(Array.isArray(primaryNodeIds) ? primaryNodeIds.map((id, i) => [id, i]) : []);
  const largeCold = isColdPrompt === true && Number.isFinite(incomingPromptTokens) && incomingPromptTokens >= coldPrefillThreshold;

  const meta = new Map();
  let minBand = Infinity;
  let minLoadCount = Infinity;
  for (const node of pool) {
    const active = activeCount(node);
    const queued = node.queue?.length ?? 0;
    const totalLoad = active + queued;
    const cap = Math.max(1, requestCapacity(node));
    const hasCap = hasCapacity(node);
    const nodeSoftCap = softCapFor(node.id);
    // Band 0: joining keeps this ring inside its high-speed decode zone (c <= nodeSoftCap).
    // Band 1: joining crosses the MoE decode cliff (c > nodeSoftCap).
    const band = nodeSoftCap !== null ? (totalLoad < nodeSoftCap ? 0 : 1) : 0;
    const pRank = primaryRank.has(node.id) ? primaryRank.get(node.id) : primaryRank.size;
    const prefills = activePrefillCount(node, activeJobs(node), nativeTelemetry(node), now);
    meta.set(node.id, {active, queued, totalLoad, cap, ratio: totalLoad / cap, hasCap, band, nodeSoftCap, pRank, prefills});
    if (hasCap) {
      if (band < minBand) minBand = band;
      if (totalLoad < minLoadCount) minLoadCount = totalLoad;
    }
  }

  // Soft prefix affinity applies only when the preferred ring has capacity,
  // stays inside the best available decode band (never drags a request over
  // the c=2->3 cliff when a peer is still in Band 0), and is not actively
  // bogged down in a colliding prefill while a peer is prefill-free.
  // Level-2 shared system+tools harness hints (`prefixScope === 'system'`)
  // strictly break equal-load ties (totalLoad <= minLoadCount) and never pack
  // load=1->2 onto a busy ring while a twin sits idle at load=0.
  const preferredMeta = preferredNodeId ? meta.get(preferredNodeId) : null;
  const minPrefillsInBestBand = Math.min(
    ...pool.filter(n => meta.get(n.id).hasCap && meta.get(n.id).band === minBand).map(n => meta.get(n.id).prefills),
    Infinity,
  );
  const prefSoftCap = preferredMeta?.nodeSoftCap ?? null;
  const withinPrefixLoadBudget = prefixScope === 'system'
    ? (preferredMeta?.totalLoad <= minLoadCount && (prefSoftCap === null || preferredMeta?.totalLoad < prefSoftCap))
    : (prefSoftCap !== null ? preferredMeta?.totalLoad < prefSoftCap : preferredMeta?.totalLoad <= minLoadCount);
  const honorPrefix = Boolean(
    preferredMeta &&
    preferredMeta.hasCap &&
    preferredMeta.band <= minBand &&
    withinPrefixLoadBudget &&
    preferredMeta.prefills <= minPrefillsInBestBand,
  );

  return [...pool].sort((a, b) => {
    const ma = meta.get(a.id), mb = meta.get(b.id);
    // 1. Hard dispatch capacity first.
    if (ma.hasCap !== mb.hasCap) return Number(!ma.hasCap) - Number(!mb.hasCap);
    // 2. Fast-decode-zone band protection (Band 0 < softDecodeSlots beats Band 1).
    if (ma.band !== mb.band) return ma.band - mb.band;
    // 3. Soft prefix affinity for keyless multi-turn conversations (within Band 0 / load tie).
    if (honorPrefix) {
      const aPref = a.id === preferredNodeId ? 0 : 1;
      const bPref = b.id === preferredNodeId ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
    }
    // 4. For large cold prompts, avoid injecting a long prefill stall into an
    //    actively decoding ring when a completely idle ring is available.
    if (largeCold) {
      const aIdle = ma.totalLoad === 0 ? 0 : 1;
      const bIdle = mb.totalLoad === 0 ? 0 : 1;
      if (aIdle !== bIdle) return aIdle - bIdle;
    }
    // 5. Avoid colliding prefills (spark-ds41f max_parallel_prefills = 1),
    //    unless doing so would invert severe Band-1 load skew (>25% ratio gap).
    if (anySoftCap && ma.prefills !== mb.prefills && (ma.band === 0 || Math.abs(ma.ratio - mb.ratio) <= 0.25)) {
      return ma.prefills - mb.prefills;
    }
    // 5b. Asymmetric primary-ring preference:
    //     - Inside Band 0: always fill primary (TP4 Ring 2) up to its wider soft zone first.
    //     - Inside Band 1: give primary a 0.15 capacity-ratio margin so its 4x KV pool
    //       and faster loaded decode absorb proportionally more sessions before pushing
    //       the smaller secondary/media ring past half capacity.
    if (ma.pRank !== mb.pRank && ((ma.band === 0 && mb.band === 0) || Math.abs(ma.ratio - mb.ratio) <= 0.15)) {
      return ma.pRank - mb.pRank;
    }
    // 6. Standard normalized load ratio.
    if (ma.ratio !== mb.ratio) return ma.ratio - mb.ratio;
    // 7. Fair rotation, then session count, then deterministic worker ID.
    return (a.placementSeq ?? 0) - (b.placementSeq ?? 0) ||
      sessionCount(a.id) - sessionCount(b.id) ||
      a.id.localeCompare(b.id);
  })[0];
}
