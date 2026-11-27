import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {FleetThroughput} from './throughput.mjs';
import {RequestHistoryReader} from './request-history.mjs';
const HOUR=3600000,now=48*HOUR;
const finish=(id,at,usage={completion_tokens:100,prompt_tokens:1000,cached_tokens:800},extra={})=>({schema:1,run_id:'run-a',request_id:id,event_id:id,node:'worker-a',time:new Date(at).toISOString(),kind:'finish',outcome:'complete',usage,...extra});
test('rolling output, peak hour, token-weighted cache reuse and request counts have exact boundaries',()=>{
  const f=new FleetThroughput();
  for(const r of [finish('a',now-HOUR+1),finish('b',now-1,{completion_tokens:200,prompt_tokens:9000,cached_tokens:4500}),finish('boundary',now-HOUR),finish('past-a',now-3*HOUR),finish('past-b',now-3*HOUR+1,{completion_tokens:500,prompt_tokens:10,cached_tokens:0}),finish('old',now-24*HOUR),finish('future',now+1)])f.accept(r);
  const s=f.snapshot(now);assert.equal(s.completed_1h,2);assert.equal(s.output_tokens_1h,300);
  assert.equal(s.peak_output_tokens_1h,600);assert.equal(s.peak_hour_end_at,now-3*HOUR+1);
  assert.equal(s.cached_tokens_1h,5300);assert.equal(s.cache_reuse_pct_1h,53);assert.equal(s.completed_24h,5);
  assert.equal(f.snapshot(now+25*HOUR).completed_1h,0);
});
test('missing usage, failed work, invalid cached totals and genuine zeros stay distinct',()=>{
  const f=new FleetThroughput();f.accept(finish('none',now,null));let s=f.snapshot(now);
  assert.equal(s.output_tokens_1h,null);assert.equal(s.cached_tokens_1h,null);assert.equal(s.peak_output_tokens_1h,null);assert.equal(s.completed_1h,1);
  f.accept(finish('zero',now,{completion_tokens:0,prompt_tokens:100,cached_tokens:0}));f.accept(finish('failed',now,undefined,{outcome:'client_cancelled'}));
  f.accept(finish('bad-cache',now,{completion_tokens:10,prompt_tokens:100,cached_tokens:101}));
  s=f.snapshot(now);assert.equal(s.output_tokens_1h,10);assert.equal(s.cache_reuse_pct_1h,0);assert.equal(s.output_known_1h,2);assert.equal(s.cache_known_1h,1);assert.equal(s.excluded_terminal_1h,1);
  f.accept({...finish('fraction',now),usage:{completion_tokens:1.5,prompt_tokens:'100',cached_tokens:0}});assert.equal(f.snapshot(now).output_tokens_1h,10);
});
test('duplicates, conflicting terminal records, process runs and bounds cannot inflate totals',()=>{
  const f=new FleetThroughput({maxRecords:3}),a=finish('a',now);f.accept(a);f.accept(a);assert.equal(f.snapshot(now).completed_1h,1);
  f.accept({...a,usage:{completion_tokens:999}});assert.equal(f.snapshot(now).completed_1h,0);
  f.accept({...a,run_id:'run-b'});assert.equal(f.snapshot(now).completed_1h,1);
  f.accept(finish('b',now));f.accept(finish('c',now));assert.equal(f.records.size,3);assert.equal(f.snapshot(now).evicted_records,1);
  f.accept({...finish('bad',now),time:'invalid'});assert.equal(f.snapshot(now).rejected_records,2);
});
test('overflow is unknown and exports never contain worker/session/prompt/embedding content',()=>{
  const f=new FleetThroughput();for(const id of ['a','b'])f.accept(finish(id,now,{completion_tokens:Number.MAX_SAFE_INTEGER,prompt_tokens:1,cached_tokens:0},{session:'PRIVATE',prompt:'PRIVATE',vectors:'PRIVATE'}));
  const s=f.snapshot(now);assert.equal(s.output_tokens_1h,null);assert.equal(s.peak_output_tokens_1h,null);assert.ok(!/PRIVATE|worker-a|run-a/.test(JSON.stringify(s)));
  f.accept({...finish('bad',now),time:'invalid'});assert.equal(f.snapshot(now).rejected_records,1);
});
test('reader rebuilds counters after file replacement and survives a dashboard-reader restart without duplication',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsg-throughput-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'routing-2000-01-01.jsonl'),write=r=>fs.writeFileSync(file,JSON.stringify(r)+'\n');write(finish('a',now));
  const reader=new RequestHistoryReader(dir,{enabled:true});reader.poll(now);reader.poll(now);assert.equal(reader.snapshot(now).throughput.output_tokens_1h,100);
  const again=new RequestHistoryReader(dir,{enabled:true});again.poll(now);assert.equal(again.snapshot(now).throughput.output_tokens_1h,100);
  fs.renameSync(file,path.join(dir,'old'));write(finish('b',now,{completion_tokens:200,prompt_tokens:300,cached_tokens:200}));reader.poll(now);assert.equal(reader.status,'rescanning');reader.poll(now);assert.equal(reader.snapshot(now).throughput.output_tokens_1h,200);
  assert.equal(new RequestHistoryReader(dir).snapshot(now).status,'disabled');
});
const stream=(id,at,prompt,cached,ttft)=>finish(id,at,{completion_tokens:1,prompt_tokens:prompt,cached_tokens:cached},{request_stream:true,first_body_byte_ms:ttft});
test('prefill by prompt length weights computed tokens by first-token time, not by request count',()=>{
  const f=new FleetThroughput();
  f.accept(stream('short-a',now-3000,1000,500,1000));
  f.accept(stream('short-b',now-2000,3000,1500,3000));
  f.accept(stream('long',now-1000,200000,100000,4000));
  const p=f.prefillByLength('worker-a',now);
  assert.equal(p.requests,3);assert.equal(p.basis,'dispatch_to_first_response_byte');assert.equal(p.stream_only,true);
  const small=p.buckets.find(b=>b.id==='lt8k'),large=p.buckets.find(b=>b.id==='128-256k');
  assert.equal(small.n,2);assert.equal(small.computed_tps,500);assert.equal(small.cache_pct,50);assert.equal(small.median_ttft_ms,2000);
  assert.equal(large.n,1);assert.equal(large.computed_tps,25000);
  assert.equal(p.computed_tps,12750,'ratio of sums, not the 8,667 mean of the three request rates');
  assert.equal(p.cache_pct,50);
  assert.equal(f.prefillByLength('worker-a',now,0),null);
  assert.equal(f.prefillByLength('worker-a',now,8*24*HOUR),null);
  assert.equal(f.prefillByLength('other-worker',now),null);
});
test('prefill profile excludes non-streaming bodies and missing first-token timing, and never invents cache',()=>{
  const f=new FleetThroughput();
  f.accept(finish('no-stream',now,{prompt_tokens:5000,cached_tokens:0},{first_body_byte_ms:1000}));
  f.accept(stream('no-first-byte',now,5000,0));
  f.accept(stream('bad-cache',now,5000,6000,2000));
  f.accept(stream('zero-prefix',now,0,0,1000));
  const p=f.prefillByLength('worker-a',now);
  assert.equal(p.requests,1);assert.equal(p.cache_known,0);
  assert.equal(p.buckets.length,1);assert.equal(p.buckets[0].id,'lt8k');
  assert.equal(p.buckets[0].computed_tps,null);assert.equal(p.buckets[0].cache_pct,null);assert.equal(p.buckets[0].median_ttft_ms,2000);
  f.accept(stream('future',now+1,5000,0,1000));
  assert.equal(f.prefillByLength('worker-a',now).requests,1);
});
test('the rolling prefill window clips at exactly six hours and leaves old requests unknown',()=>{
  const f=new FleetThroughput();
  f.accept(stream('edge-old',now-6*HOUR,4000,0,1000));
  f.accept(stream('edge-in',now-6*HOUR+1,4000,0,2000));
  const p=f.prefillByLength('worker-a',now);
  assert.equal(p.window_ms,6*HOUR);assert.equal(p.requests,1);assert.equal(p.buckets[0].computed_tps,2000);
  assert.equal(f.prefillByLength('worker-a',now+6*HOUR-2),null,'the retained request is now outside the window');
});
test('the reader exposes a completed-request prefill profile only while enabled',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsg-prefill-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'routing-2000-01-01.jsonl');
  fs.writeFileSync(file,JSON.stringify(stream('a',now-2000,100000,50000,4000))+'\n');
  const reader=new RequestHistoryReader(dir,{enabled:true});reader.poll(now);reader.poll(now);
  const p=reader.prefillProfile('worker-a',now);
  assert.equal(p.buckets[0].id,'64-128k');assert.equal(p.buckets[0].n,1);assert.equal(p.computed_tps,12500);
  assert.equal(p.partial_history,false);
  assert.equal(new RequestHistoryReader(dir,{enabled:false}).prefillProfile('worker-a',now),null);
});
