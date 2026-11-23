// Display-only accounting of saved terminal usage, not GPU throughput or XGB.
const HOUR=3600000,DAY=24*HOUR;
const validId=x=>typeof x==='string'&&/^[\w-]{1,64}$/.test(x);
const tokens=x=>Number.isSafeInteger(x)&&x>=0?x:null;
const safe=n=>n<=BigInt(Number.MAX_SAFE_INTEGER)?Number(n):null;
const sum=(rows,key)=>safe(rows.reduce((n,r)=>n+BigInt(r[key]??0),0n));
// Prompt-length buckets for the completed-request prefill profile. The edges
// sit where this fleet's context sizes and long-chat admission change regime.
const LENGTH_BUCKETS=Object.freeze([
  {id:'lt8k',label:'< 8k',from:0,to:8192},
  {id:'8-32k',label:'8-32k',from:8192,to:32768},
  {id:'32-64k',label:'32-64k',from:32768,to:65536},
  {id:'64-128k',label:'64-128k',from:65536,to:131072},
  {id:'128-256k',label:'128-256k',from:131072,to:262144},
  {id:'gte256k',label:'256k+',from:262144,to:Number.POSITIVE_INFINITY},
]);
export const PREFILL_PROFILE_WINDOW_MS=6*HOUR;
const medianOf=values=>{
  if(!values.length)return null;
  const sorted=[...values].sort((a,b)=>a-b),middle=sorted.length>>1;
  return sorted.length%2?sorted[middle]:(sorted[middle-1]+sorted[middle])/2;
};
export class FleetThroughput {
  constructor({maxRecords=20000}={}){
    if(!Number.isInteger(maxRecords)||maxRecords<1||maxRecords>20000)throw new Error('Throughput record budget must be 1–20000');
    this.maxRecords=maxRecords;this.records=new Map();this.evicted=0;this.rejected=0;
  }
  accept(row){
    if(row?.kind!=='finish')return;
    const at=Date.parse(row.time);
    if(row.schema!==1||!validId(row.run_id)||!validId(row.request_id)||!validId(row.node)||!Number.isFinite(at)){this.rejected++;return;}
    const key=`${row.run_id}:${row.request_id}`,rawPrompt=tokens(row.usage?.prompt_tokens),rawCached=tokens(row.usage?.cached_tokens);
    // Keep a known prompt even when the cached split is missing or invalid:
    // the prompt length is still usable for bucketing, and only the computed-
    // token rate needs the split. Never invent a cached count.
    const prompt=rawPrompt!==null&&rawPrompt>0?rawPrompt:null;
    const cached=prompt!==null&&rawCached!==null&&rawCached<=prompt?rawCached:null;
    // A non-streaming response's first byte is the completed body, so only a
    // streaming first byte is evidence of time to first token.
    const ttft=row.request_stream===true&&Number.isFinite(row.first_body_byte_ms)&&row.first_body_byte_ms>0?row.first_body_byte_ms:null;
    // Wall time from first byte to the end of the response, and the whole
    // request, kept so a per-request decode rate can be computed and then
    // normalised by how many requests were in flight at the time.
    const totalMs=Number.isFinite(row.total_ms)&&row.total_ms>0?row.total_ms:null;
    const durationMs=ttft!==null&&totalMs!==null&&totalMs>ttft?totalMs-ttft:null;
    const r={at,node:row.node,complete:row.outcome==='complete',output:tokens(row.usage?.completion_tokens),prompt,cached,ttft,totalMs,durationMs};
    const prior=this.records.get(key);
    if(prior){if(JSON.stringify(prior)!==JSON.stringify(r)&&!prior.invalid){prior.invalid=true;this.rejected++;}return;}
    this.records.set(key,r);
    if(this.records.size>this.maxRecords){this.records.delete(this.records.keys().next().value);this.evicted++;}
  }
  snapshot(now=Date.now()){
    // Older rows are irrelevant to this display, not deleted from source files.
    for(const [key,r] of this.records)if(r.at<=now-DAY)this.records.delete(key);
    const all=[...this.records.values()].filter(r=>!r.invalid&&r.at<=now).sort((a,b)=>a.at-b.at);
    const completed=all.filter(r=>r.complete),recent=completed.filter(r=>r.at>now-HOUR);
    const output=recent.filter(r=>r.output!==null),cache=recent.filter(r=>r.cached!==null),known=completed.filter(r=>r.output!==null);
    let running=0n,peak=0n,left=0,end=null;
    for(let right=0;right<known.length;right++){
      running+=BigInt(known[right].output);
      while(known[left].at<=known[right].at-HOUR)running-=BigInt(known[left++].output);
      if(running>peak){peak=running;end=known[right].at;}
    }
    const cached=cache.length?sum(cache,'cached'):recent.length?null:0,prompt=cache.length?sum(cache,'prompt'):recent.length?null:0;
    return {schema:1,source:'gateway_finish_usage',as_of:now,window_ms:HOUR,peak_history_ms:DAY,
      completed_1h:recent.length,output_known_1h:output.length,output_tokens_1h:output.length?sum(output,'output'):recent.length?null:0,
      peak_output_tokens_1h:known.length?safe(peak):completed.length?null:0,peak_hour_end_at:end,
      completed_24h:completed.length,output_known_24h:known.length,cached_tokens_1h:cached,cache_known_1h:cache.length,
      cache_reuse_pct_1h:prompt>0&&cached!==null?100*cached/prompt:null,
      excluded_terminal_1h:all.filter(r=>!r.complete&&r.at>now-HOUR).length,
      oldest_observed_at:all[0]?.at??null,evicted_records:this.evicted,rejected_records:this.rejected};
  }
  // Per-request decode speed, normalised by the concurrency each request ran
  // under. The engine's own counter reports one number for a whole interval and
  // falls as requests pile up, so an idle worker and a busy one cannot be
  // compared with it. A per-request rate measured against the number of
  // requests in flight at that request's start can be.
  normalizedDecode(node, now=Date.now(), windowMs=HOUR){
    if(!validId(node)||!Number.isFinite(now)||!Number.isFinite(windowMs)||windowMs<=0||windowMs>DAY)return null;
    const from=now-windowMs;
    const rows=[];
    for(const record of this.records.values()){
      if(record.node!==node||record.invalid||record.at<=from||record.at>now)continue;
      if(record.output===null||record.output<8||!Number.isFinite(record.durationMs)||record.durationMs<=0)continue;
      if(!Number.isFinite(record.totalMs))continue;
      rows.push({start:record.at-record.totalMs,end:record.at,output:record.output,seconds:record.durationMs/1000});
    }
    if(!rows.length)return {window_ms:windowMs,basis:'client_observed_decode',samples:0,buckets:[]};
    const buckets=new Map([['solo',[]],['mild',[]],['busy',[]]]);
    for(const row of rows){
      const concurrent=rows.reduce((n,other)=>n+(other.start<=row.start&&row.start<other.end?1:0),0);
      const key=concurrent<=1?'solo':concurrent<=3?'mild':'busy';
      buckets.get(key).push(row.output/row.seconds);
    }
    const medianOf=values=>{const sorted=[...values].sort((a,b)=>a-b),middle=Math.floor(sorted.length/2);
      return sorted.length%2?sorted[middle]:(sorted[middle-1]+sorted[middle])/2;};
    const labels={solo:'1 in flight',mild:'2-3 in flight',busy:'4+ in flight'};
    const out=[];
    for(const [key,values] of buckets){
      if(!values.length)continue;
      out.push({id:key,label:labels[key],n:values.length,median_tps:medianOf(values),p90_tps:(()=>{const s=[...values].sort((a,b)=>a-b);return s[Math.min(s.length-1,Math.floor(s.length*0.9))];})()});
    }
    return {window_ms:windowMs,basis:'client_observed_decode',samples:rows.length,buckets:out};
  }
  // Completed-request prefill profile by prompt length. The rate is newly
  // computed prompt tokens (prompt minus cached prefix) over the dispatch-to-
  // first-byte interval, so it is a client-observed per-request speed that
  // includes engine queueing, cache lookup and transport. It is deliberately
  // not compared with the engine's own prefill histogram.
  prefillByLength(node, now=Date.now(), windowMs=PREFILL_PROFILE_WINDOW_MS){
    if(!validId(node)||!Number.isFinite(now)||!Number.isFinite(windowMs)||windowMs<=0||windowMs>DAY)return null;
    const from=now-windowMs;
    const cells=LENGTH_BUCKETS.map(bucket=>({bucket,n:0,cacheKnown:0,cachePrompt:0,cached:0,computed:0,computedSeconds:0,ttft:[]}));
    let computed=0,computedSeconds=0,cachePrompt=0,cached=0,cacheKnown=0,requests=0;
    const allTtft=[];
    for(const record of this.records.values()){
      if(record.node!==node||record.invalid||record.at<=from||record.at>now)continue;
      if(record.prompt===null||record.prompt<=0||!Number.isFinite(record.ttft)||record.ttft<=0)continue;
      const cell=cells.find(row=>record.prompt>=row.bucket.from&&record.prompt<row.bucket.to);
      if(!cell)continue;
      requests++;cell.n++;cell.ttft.push(record.ttft);allTtft.push(record.ttft);
      if(record.cached!==null){
        cacheKnown++;cell.cacheKnown++;
        cachePrompt+=record.prompt;cached+=record.cached;
        cell.cachePrompt+=record.prompt;cell.cached+=record.cached;
        const tokens=record.prompt-record.cached,seconds=record.ttft/1000;
        computed+=tokens;computedSeconds+=seconds;cell.computed+=tokens;cell.computedSeconds+=seconds;
      }
    }
    if(!requests)return null;
    const rate=(tokens,seconds)=>seconds>0?tokens/seconds:null;
    return {window_ms:windowMs,basis:'dispatch_to_first_response_byte',stream_only:true,
      requests,cache_known:cacheKnown,computed_tps:rate(computed,computedSeconds),
      cache_pct:cachePrompt>0?100*cached/cachePrompt:null,median_ttft_ms:medianOf(allTtft),
      buckets:cells.filter(cell=>cell.n>0).map(cell=>({id:cell.bucket.id,label:cell.bucket.label,n:cell.n,cache_known:cell.cacheKnown,
        computed_tps:rate(cell.computed,cell.computedSeconds),
        cache_pct:cell.cachePrompt>0?100*cell.cached/cell.cachePrompt:null,
        median_ttft_ms:medianOf(cell.ttft)}))};
  }
}
