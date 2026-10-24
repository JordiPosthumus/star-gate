// Passive, private evidence. No request/response bodies or arbitrary log fields.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeRequestedThinking } from './requested-thinking.mjs';
import { safeClientMetadata } from './client-metadata.mjs';
import {validCallId,rejectionReasons} from './continuity.mjs';

const number = x => Number.isFinite(x) && x >= 0 ? x : null;
const id = x => typeof x === 'string' && /^[\w-]{1,64}$/.test(x) ? x : null;
export const EVIDENCE_KINDS=Object.freeze(['decision','dispatch','finish','queued_cancel','queue_timeout','unavailable_before_dispatch','queue_relocation','routing_shadow','rejection','waiting']);
const kinds = new Set(EVIDENCE_KINDS);
const timingKeys=['worker_idle_ms','active_elapsed_ms','upstream_byte_age_ms','session_last_used_ms','session_last_finished_ms','intervening_requests','prior_prompt_tokens','prior_cached_tokens','observation_epoch'];
export function evidence(kind, raw) {
  if (!kinds.has(kind)) return null;
  const row = { kind, request_id:id(raw.request_id), node:id(raw.node) };
  if (!row.request_id) return null;
  if(kind==='waiting'){if(!rejectionReasons.has(raw.reason))return null;row.reason=raw.reason;row.dispatch_state='not_dispatched';}
  if(kind==='queue_relocation'){
    row.relocation_schema=1;row.source=id(raw.source);row.destination=id(raw.destination);
    row.actor=['operator','scheduler','genie'].includes(raw.actor)?raw.actor:null;row.dispatch_state=raw.dispatch_state==='not_dispatched'?'not_dispatched':null;
    row.body_replayed=raw.body_replayed===false?false:null;row.deadline_preserved=raw.deadline_preserved===true;row.cache_locality='unknown';row.waiting_ms=number(raw.waiting_ms);
    if(!row.source||!row.destination||!row.actor||!row.dispatch_state||row.body_replayed!==false||!row.deadline_preserved||row.waiting_ms===null)return null;
  }
  if(kind==='rejection'){
    if(!rejectionReasons.has(raw.reason)||!['draining','home_unavailable','no_healthy_workers','queue_full','state_unavailable','queue_timeout','kv_cannot_fit'].includes(raw.code)||raw.dispatch_state!=='not_dispatched')return null;
    Object.assign(row,{continuity_schema:1,call_id:validCallId(raw.call_id),code:raw.code,reason:raw.reason,dispatch_state:'not_dispatched',retry_class:['affinity_write_failed','cannot_fit'].includes(raw.reason)?'operator_required':'wait_then_retry',retry_after_ms:5000});
  }
  if(kind==='decision'){row.client_metadata=safeClientMetadata(raw.client_metadata??{schema:1,status:'missing'});row.call_id=validCallId(raw.call_id);}
  for (const k of ['queue_ms','service_ms','total_ms','first_body_byte_ms','request_bytes','context_length','admission_wait_ms']) if (k in raw) row[k]=number(raw[k]);
  if (['new','existing','none','reassigned'].includes(raw.affinity)) row.affinity=raw.affinity;
  if (['genie','unclassified'].includes(raw.traffic_class)) row.traffic_class=raw.traffic_class;
  if (typeof raw.session==='string' && /^[a-f0-9]{64}$/.test(raw.session)) row.session=raw.session;
  if (['complete','client_cancelled','upstream_error','upstream_stream_error','upstream_aborted','upstream_http_error','upstream_engine_error','upstream_stalled','incomplete_sse','sse_observation_limited','connection_closed','timeout','reasoning_loop'].includes(raw.outcome)) row.outcome=raw.outcome;
  if (raw.usage) row.usage=Object.fromEntries(['prompt_tokens','completion_tokens','cached_tokens'].map(k=>[k,number(raw.usage[k])]));
  if(kind==='finish')row.finish_reason=['stop','length','tool_calls','function_call','content_filter'].includes(raw.finish_reason)?raw.finish_reason:null;
  if(kind==='finish'){
    row.route=['/v1/chat/completions','/v1/completions','/v1/responses','/v1/messages'].includes(raw.route)?raw.route:null;
    row.response_format=['sse','json','other','no_response'].includes(raw.response_format)?raw.response_format:null;
    row.http_status=Number.isInteger(raw.http_status)&&raw.http_status>=100&&raw.http_status<=599?raw.http_status:null;
    if(typeof raw.client==='string'&&/^[a-z][a-z0-9_-]{0,23}$/.test(raw.client))row.client=raw.client;
    if(['hit','miss','unknown'].includes(raw.cache_state))row.cache_state=raw.cache_state;
    row.usage_observation=['observed','partial','not_reported','json_capture_limit','unsupported_format','invalid_json','unsupported_route','encoded_body'].includes(raw.usage_observation)?raw.usage_observation:null;
    for(const k of ['request_stream','requested_usage'])row[k]=typeof raw[k]==='boolean'?raw[k]:null;
    row.stream_end=['terminal','terminal_without_done','terminal_without_finish_reason','terminal_reason_unobserved','engine_error','clean_eof_no_terminal','partial_sse_event','observation_limited','encoded_unobserved'].includes(raw.stream_end)?raw.stream_end:null;
  }
  if(kind==='finish'&&raw.generation){
    row.generation=Object.fromEntries(['thinking_characters','answer_characters','tool_characters','first_semantic_ms'].map(k=>[k,number(raw.generation[k])]));
    for(const k of ['output_present','observation_complete'])row.generation[k]=typeof raw.generation[k]==='boolean'?raw.generation[k]:null;
  }
  if (raw.requested_thinking) row.requested_thinking=safeRequestedThinking(raw.requested_thinking);
  if(kind==='routing_shadow') {
    row.shadow_schema=1;
    row.reason=['admission','worker_free'].includes(raw.reason)?raw.reason:null;
    row.verdict=['would_move','would_stay','insufficient_evidence','handover_blocked','no_idle_alternative'].includes(raw.verdict)?raw.verdict:null;
    row.confidence='unvalidated';row.basis='prior_session_prompt_bucket_mixed_cache';
    row.source=id(raw.source);row.alternative=id(raw.alternative);row.session_busy=raw.session_busy===true;
    row.waiting_ms=number(raw.waiting_ms);row.saving_ms=number(raw.saving_ms);
  }
  if (Array.isArray(raw.candidates)) {
    row.candidates=raw.candidates.slice(0,128).map(w=>({node:id(w.node), healthy:w.healthy===true, paused:w.paused===true,
      active:number(w.active), queued:number(w.queued), assigned_sessions:number(w.assigned_sessions), context_length:number(w.context_length),
      profile:/^[a-f0-9]{64}$/.test(w.profile)?w.profile:null,
      ...(Number.isSafeInteger(w.max_concurrent_requests)&&w.max_concurrent_requests>0?{max_concurrent_requests:w.max_concurrent_requests}:{}),
      ...('worker_idle_ms' in w?Object.fromEntries(timingKeys.map(k=>[k,number(w[k])])):{}),
      ...('worker_idle_ms' in w?{cache_residence:'unknown',backend_epoch:null,
        active_request_id:/^[a-f0-9-]{36}$/.test(w.active_request_id)?w.active_request_id:null}:{}),
      ...(kind==='routing_shadow'?{eligible:w.eligible===true,...Object.fromEntries(['samples','remaining_ms','wait_ms','service_ms','completion_ms'].map(k=>[k,number(w[k])]))}:{})}));
    row.candidates_truncated=raw.candidates.length>128 || raw.candidates_truncated===true;
  }
  return row;
}

const FILE_PATTERN=/^routing-\d{4}-\d{2}-\d{2}\.jsonl$/;
const dayFile=()=>`routing-${new Date().toISOString().slice(0,10)}.jsonl`;

export class Dataset {
  constructor(directory, {enabled=false, maxBytes=1024**3, maxPending=512}={}) {
    if(!Number.isSafeInteger(maxBytes)||maxBytes<1)throw new Error('Dataset maxBytes must be a positive whole number');
    this.directory=directory; this.enabled=enabled; this.maxBytes=maxBytes; this.maxPending=maxPending;
    this.run=randomUUID(); this.queue=[]; this.writing=null; this.closed=false;
    this.files=[];this.fileBytes=new Map();
    this.state={enabled,run_id:this.run,written:0,dropped:0,bytes:0,last_write:null,error:null,
      schema:1,raw_text:false,retention:'Rolling daily files; oldest files pruned at the byte budget',max_bytes:maxBytes,
      paused:false,paused_reason:null,pruned_files:0,last_write_age_ms:null,
      finished:0,missing_usage:0,truncated:0,failed_or_cancelled:0,observation_limited:0,reasoning_loops:0};
    this.ready=enabled ? this.initialize() : Promise.resolve();
  }
  async initialize() {
    try {
      await fs.mkdir(this.directory,{recursive:true,mode:0o700});
      const files=(await fs.readdir(this.directory)).filter(file=>FILE_PATTERN.test(file)).sort();
      for (const file of files) {
        const size=(await fs.stat(path.join(this.directory,file))).size;
        this.files.push(file);this.fileBytes.set(file,size);this.state.bytes+=size;
      }
      await this.prune();
      if(this.state.bytes>this.maxBytes)this.pauseForBudget();
    } catch {this.state.error='Dataset directory unavailable';}
  }
  pauseForBudget(){
    this.state.paused=true;this.state.paused_reason='storage_budget';
    this.state.error='Dataset storage budget reached; collection paused, inference unchanged';
  }
  // Retention is a rolling byte budget across daily files. The current day is
  // never deleted: if it alone exceeds the budget, collection pauses visibly
  // instead of silently discarding today's evidence or prior days.
  async prune(neededBytes=0) {
    const today=dayFile();
    while(this.state.bytes+neededBytes>this.maxBytes&&this.files.length){
      const oldest=this.files[0];
      if(oldest===today)break;
      try{await fs.unlink(path.join(this.directory,oldest));}
      catch{if(this.state.error===null)this.state.error='Dataset retention delete failed';break;}
      this.state.bytes-=this.fileBytes.get(oldest)??0;
      this.fileBytes.delete(oldest);this.files.shift();this.state.pruned_files++;
    }
    if(this.state.bytes<=this.maxBytes&&this.state.paused_reason==='storage_budget'){
      this.state.paused=false;this.state.paused_reason=null;
      if(this.state.error==='Dataset storage budget reached; collection paused, inference unchanged')this.state.error=null;
    }
  }
  record(kind, raw) {
    if (!this.enabled || this.closed) return;
    try {
      const row=evidence(kind,raw); if(!row)return;
      const event={schema:1,run_id:this.run,event_id:randomUUID(),time:new Date().toISOString(),...row},line=JSON.stringify(event)+'\n';
      if(Buffer.byteLength(line)>65536 || this.queue.length>=this.maxPending) {this.state.dropped++;return;}
      this.queue.push(line); this.flush();
      // Prediction failures cannot erase collected evidence or affect inference.
    } catch {this.state.dropped++;this.state.error='Evidence serialization failed';}
  }
  flush() {
    if(this.writing)return;
    this.writing=(async()=>{
      await this.ready;
      while(this.queue.length) {
        const lines=this.queue.splice(0,32), body=lines.join(''), bytes=Buffer.byteLength(body);
        if(this.state.bytes+bytes>this.maxBytes)await this.prune(bytes);
        if(this.state.bytes+bytes>this.maxBytes) {
          this.pauseForBudget(); this.state.dropped+=lines.length; continue;
        }
        let handle;
        try {
          const file=dayFile();
          if(!this.files.includes(file)){this.files.push(file);this.fileBytes.set(file,0);}
          handle=await fs.open(path.join(this.directory,file),'a',0o600);
          await handle.writeFile(body); await handle.sync();
          this.state.bytes+=bytes;this.fileBytes.set(file,(this.fileBytes.get(file)??0)+bytes);
          this.state.written+=lines.length;this.state.last_write=Date.now();
          if(this.state.paused_reason==='storage_budget'){this.state.paused=false;this.state.paused_reason=null;if(this.state.error==='Dataset storage budget reached; collection paused, inference unchanged')this.state.error=null;}
          for(const line of lines){const row=JSON.parse(line);if(row.kind==='finish'){
            this.state.finished++;if(row.usage?.prompt_tokens==null||row.usage?.completion_tokens==null)this.state.missing_usage++;
            if(row.finish_reason==='length')this.state.truncated++;
            if(row.outcome==='sse_observation_limited')this.state.observation_limited++;
            else if(row.outcome==='reasoning_loop')this.state.reasoning_loops=(this.state.reasoning_loops??0)+1;
            else if(row.outcome!=='complete')this.state.failed_or_cancelled++;
          }}
        } catch {this.state.error='Dataset write failed; inference unchanged';this.state.dropped+=lines.length;}
        finally {await handle?.close().catch(()=>{});}
      }
    })().catch(()=>{this.state.error='Dataset writer failed';}).finally(()=>{this.writing=null;if(this.queue.length)this.flush();});
  }
  snapshot() {return {...this.state,last_write_age_ms:this.state.last_write===null?null:Math.max(0,Date.now()-this.state.last_write),pending:this.queue.length};}
  async close() {this.closed=true;await this.ready;while(this.writing)await this.writing;}
}
