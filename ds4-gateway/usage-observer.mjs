// Buffers at most one SSE line to observe usage and semantic progress across
// OpenAI (/v1/chat/completions, /v1/completions, /v1/responses) and Anthropic
// (/v1/messages). Forwarded bytes are never decoded/re-encoded. No answer or
// reasoning text is logged.
import {StringDecoder} from 'node:string_decoder';
import {outputShape} from './output-shape.mjs';

export class UsageObserver {
  phase = 'awaiting_content'; semanticCharacters = 0; lastSemanticAt = null;
  thinkingCharacters = 0; answerCharacters = 0; toolCharacters = 0; firstSemanticAt = null;
  outputPresent = false; shapeComplete = true;
  pending = ''; usage = undefined; done = false; finish_reason = null;
  skipping = false; limited = false; failed = false; decoder = new StringDecoder('utf8');
  eventBoundary = true; closed = false; afterCR = false;
  singleChoiceFinish = false; reasonEofAmbiguous = false; reasonEventDataLines = 0;

  constructor(route = '/v1/chat/completions', {loopObserver = null, thinkingObserver = null} = {}) {
    this.route = route;
    this.loopObserver = loopObserver;
    this.thinkingObserver = thinkingObserver;
  }

  accept(chunk) {
    if (this.closed) return;
    // Bound transient decoding even if accept receives one enormous chunk.
    // After overflow, discard through the actual newline, not just this chunk.
    for (let i = 0; i < chunk.length; i += 4096) {
      let text = this.decoder.write(chunk.subarray(i, i + 4096));
      if (!text.length) continue;
      // SSE accepts CR, LF and CRLF. A CR already ended the previous line;
      // swallow its optional LF even across input/decoder chunk boundaries.
      // Otherwise a split CRLF would invent a blank event boundary.
      if (this.afterCR && text.startsWith('\n')) text = text.slice(1);
      this.afterCR = text.endsWith('\r');
      for (const [j, part] of text.split(/\r\n|[\r\n]/).entries()) {
        if (j) {
          if (!this.skipping) { const blank = this.pending.trim().length === 0; this.line(); this.eventBoundary = blank; }
          else this.eventBoundary = false;
          this.pending = ''; this.skipping = false;
        }
        if (!this.skipping) {
          if (this.pending.length + part.length > 1048576) { this.pending = ''; this.skipping = true; this.limited = true; }
          else this.pending += part;
        }
      }
    }
  }

  line() {
    const line = this.pending.trim();
    if (!line) {
      if (!/^\r?$/.test(this.pending)) this.reasonEofAmbiguous = true;
      this.reasonEventDataLines = 0;
    }
    if (!line.startsWith('data:')) return;
    if (!this.pending.startsWith('data:')) this.reasonEofAmbiguous = true;
    if (++this.reasonEventDataLines > 1) this.reasonEofAmbiguous = true;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      if (['/v1/chat/completions', '/v1/completions'].includes(this.route)) this.done = true;
      return;
    }
    try {
      const parsed = JSON.parse(payload), u = parsed.usage, reason = parsed.choices?.[0]?.finish_reason;
      if (['/v1/chat/completions', '/v1/completions'].includes(this.route)) {
        const choices = parsed.choices;
        // A clean EOF after an explicit single-choice finish is accepted by Pi.
        // Retain [DONE] separately. Never infer completion from partial events,
        // multiple choices, malformed data, or more output after the finish.
        if (Array.isArray(choices) && choices.length === 0 && u && typeof u === 'object') {}
        else if (!Array.isArray(choices) || choices.length !== 1 || choices[0]?.index !== 0 || this.singleChoiceFinish) this.reasonEofAmbiguous = true;
        else if (['stop', 'length', 'tool_calls', 'function_call', 'content_filter'].includes(reason)) this.singleChoiceFinish = true;
        else if (reason != null) this.reasonEofAmbiguous = true;
      }
      const delta = parsed.choices?.[0]?.delta;
      const progress = (text, phase) => {
        if (typeof text === 'string' && text.length) {
          this.semanticCharacters += text.length; this.lastSemanticAt = performance.now(); this.firstSemanticAt ??= this.lastSemanticAt; this.phase = phase;
          if (phase === 'thinking') this.thinkingCharacters += text.length;
          else if (phase === 'answering') this.answerCharacters += text.length;
          else if (phase === 'tool_output') this.toolCharacters += text.length;
        }
      };
      if (delta) {
        // Loop & pathology observers read reasoning text in flight and retain
        // only hashes/counters; the text itself is never stored or reported.
        if (this.loopObserver || this.thinkingObserver) this.observeReasoning(delta.reasoning_content ?? delta.reasoning ?? delta.reasoning_text);
        const shape = outputShape(delta);
        this.outputPresent ||= shape.output_present;
        this.shapeComplete &&= shape.observation_complete;
        // Use lengths directly: observed text is never retained for reporting.
        for (const [key, phase] of [['thinking_characters', 'thinking'], ['answer_characters', 'answering'], ['tool_characters', 'tool_output']]) {
          const n = shape[key]; if (!n) continue;
          this.semanticCharacters += n; this.lastSemanticAt = performance.now(); this.firstSemanticAt ??= this.lastSemanticAt; this.phase = phase;
          if (phase === 'thinking') this.thinkingCharacters += n; else if (phase === 'answering') this.answerCharacters += n; else this.toolCharacters += n;
        }
      } else if (parsed.type === 'content_block_delta') {
        const d = parsed.delta;
        if (d?.type === 'thinking_delta') { progress(d.thinking, 'thinking'); if (this.thinkingObserver) this.observeReasoning(d.thinking); }
        else if (d?.type === 'text_delta') progress(d.text, 'answering');
        else if (d?.type === 'input_json_delta') progress(d.partial_json, 'tool_output');
      } else if (['response.output_text.delta', 'response.reasoning_summary_text.delta', 'response.reasoning_text.delta', 'response.function_call_arguments.delta'].includes(parsed.type)) {
        progress(parsed.delta, parsed.type.includes('reasoning') ? 'thinking' : parsed.type.includes('arguments') ? 'tool_output' : 'answering');
      }
      const count = x => Number.isFinite(x) && x >= 0 ? x : undefined;
      if (parsed.type === 'error' || parsed.error) this.failed = true;
      if (this.route === '/v1/messages') {
        if (parsed.type === 'message_start' && parsed.message?.usage && typeof parsed.message.usage === 'object') {
          const mu = parsed.message.usage;
          const input = count(mu.input_tokens), cacheRead = count(mu.cache_read_input_tokens), cacheCreate = count(mu.cache_creation_input_tokens), output = count(mu.output_tokens);
          const prompt = input !== undefined ? input + (cacheRead ?? 0) + (cacheCreate ?? 0) : undefined;
          this.usage = {prompt_tokens: prompt, completion_tokens: output, cached_tokens: cacheRead};
        }
        if (parsed.type === 'message_delta') {
          this.finish_reason = ({end_turn: 'stop', stop_sequence: 'stop', tool_use: 'tool_calls', max_tokens: 'length'})[parsed.delta?.stop_reason] ?? null;
          const du = parsed.usage;
          if (du && typeof du === 'object') {
            const output = count(du.output_tokens);
            const input = count(du.input_tokens), cacheRead = count(du.cache_read_input_tokens), cacheCreate = count(du.cache_creation_input_tokens);
            const prompt = input !== undefined ? input + (cacheRead ?? 0) + (cacheCreate ?? 0) : this.usage?.prompt_tokens;
            this.usage = {
              prompt_tokens: prompt,
              completion_tokens: output ?? this.usage?.completion_tokens,
              cached_tokens: cacheRead ?? this.usage?.cached_tokens,
            };
          }
        }
        if (parsed.type === 'message_stop') this.done = true;
        return;
      }
      if (this.route === '/v1/responses') {
        if (['response.completed', 'response.incomplete', 'response.failed'].includes(parsed.type)) {
          const r = parsed.response;
          if (!r || !['completed', 'incomplete', 'failed'].includes(r.status)) return;
          this.done = true;
          if (parsed.type === 'response.failed' || r.status === 'failed' || r.error) this.failed = true;
          else if (parsed.type === 'response.completed' && r.status === 'completed') this.finish_reason = 'stop';
          else if (['max_tokens', 'max_output_tokens'].includes(r.incomplete_details?.reason)) this.finish_reason = 'length';
          else this.finish_reason = null;
          if (r.usage) this.usage = {prompt_tokens: count(r.usage.input_tokens), completion_tokens: count(r.usage.output_tokens), cached_tokens: count(r.usage.input_tokens_details?.cached_tokens)};
        }
        return;
      }
      if (['stop', 'length', 'tool_calls', 'function_call', 'content_filter'].includes(reason)) this.finish_reason = reason;
      if (u) this.usage = {prompt_tokens: count(u.prompt_tokens), completion_tokens: count(u.completion_tokens), cached_tokens: count(u.prompt_tokens_details?.cached_tokens)};
    } catch { this.reasonEofAmbiguous = true; /* A telemetry failure must not affect inference. */ }
  }

  // Reasoning text arrives as partial deltas; a line is only complete when a
  // newline appears. Buffer the partial tail (bounded) and feed whole lines.
  observeReasoning(text) {
    if (typeof text !== 'string' || !text.length) return;
    if (this.loopTail === undefined) this.loopTail = '';
    this.loopTail += text;
    if (this.loopTail.length > 65536) this.loopTail = this.loopTail.slice(-8192);
    let index;
    while ((index = this.loopTail.indexOf('\n')) !== -1) {
      const line = this.loopTail.slice(0, index);
      this.loopTail = this.loopTail.slice(index + 1);
      this.thinkingObserver?.acceptLine(line);
      if (this.loopObserver) {
        this.loopObserver.acceptLine(line);
        if (this.loopObserver.detected) return;
      }
    }
  }

  finishState({cleanEOF = true} = {}) {
    if (!this.closed) {
      const tail = this.decoder.end(); this.closed = true;
      if (tail && !this.skipping) {
        if (this.pending.length + tail.length > 1048576) { this.pending = ''; this.skipping = true; this.limited = true; }
        else this.pending += tail;
      }
      if (this.loopTail && this.thinkingObserver) {
        this.thinkingObserver.acceptLine(this.loopTail);
        this.loopTail = '';
      }
    }
    if (this.failed) return 'engine_error';
    if (this.done) {
      // [DONE] proves the marker arrived, not that a strict harness accepted
      // the turn. Keep observation gaps distinct from a known absent reason.
      if (['/v1/chat/completions', '/v1/completions'].includes(this.route) && !this.finish_reason)
        return this.limited ? 'terminal_reason_unobserved' : 'terminal_without_finish_reason';
      return 'terminal';
    }
    if (this.limited) return 'observation_limited';
    if (this.skipping || this.pending.length > 0 || !this.eventBoundary) return 'partial_sse_event';
    if (cleanEOF && this.singleChoiceFinish && !this.reasonEofAmbiguous) return 'terminal_without_done';
    return 'clean_eof_no_terminal';
  }
}
