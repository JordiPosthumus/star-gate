import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createGateway} from './gateway.mjs';
import {workerControl} from './worker-client.mjs';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,timeout=6000){
  const end=Date.now()+timeout;
  while(!fn()){if(Date.now()>end)throw new Error('fixture timed out');await delay(10);}
}
const metrics=usage=>[
  'vllm:num_requests_running 0',
  'vllm:num_requests_waiting 0',
  'vllm:generation_tokens_total 0',
  'vllm:request_generation_tokens_sum 0',
  'vllm:request_decode_time_seconds_sum 0',
  'vllm:request_prefill_kv_computed_tokens_sum 0',
  'vllm:request_prefill_time_seconds_sum 0',
  'vllm:request_generation_tokens_count 0',
  'vllm:prompt_tokens_total 0',
  'vllm:prompt_tokens_cached_total 0',
  `vllm:kv_cache_usage_perc{model_name="fixture"} ${usage}`,
].join('\n');

async function kvFixture(t,gate,{usage=0.9,kvMetric=true,controlSocket=null}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsg-kv-gate-'));
  const backend={usage,kvMetric,calls:[],server:null,url:null};
  backend.server=http.createServer((req,res)=>{
    if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:'fixture',context_length:262144}]}));
    if(req.url==='/metrics'){
      if(!backend.kvMetric){res.writeHead(404);res.end('no metrics');return;}
      res.setHeader('content-type','text/plain');return res.end(metrics(backend.usage));
    }
    if(req.url==='/api/status'){res.writeHead(404);res.end('no status');return;}
    const chunks=[];req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>{
      const body=Buffer.concat(chunks);backend.calls.push({body,headers:req.headers});
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({choices:[{index:0,message:{role:'assistant',content:'ok'},finish_reason:'stop'}]}));
    });
  });
  await new Promise(resolve=>backend.server.listen(0,'127.0.0.1',resolve));
  backend.url=`http://127.0.0.1:${backend.server.address().port}`;
  const stateFile=path.join(dir,'state.json');
  const config={host:'127.0.0.1',port:0,api_key:'fixture',model:'fixture',context_length:262144,
    state_file:stateFile,health_interval_ms:60000,
    ...(controlSocket?{control_socket:controlSocket}:{}),
    nodes:[{id:'worker',backend:'openai',url:`${backend.url}/v1`,context_length:262144,
      ...(gate?{admission:{kv_gate:gate}}:{})}]};
  const gateway=createGateway(config);
  const address=await gateway.start();
  const base=`http://127.0.0.1:${address.port}`;
  const post=(body,{headers={},signal}={})=>fetch(`${base}/v1/chat/completions`,{method:'POST',
    headers:{authorization:'Bearer fixture','content-type':'application/json',...headers},
    body:Buffer.isBuffer(body)?body:typeof body==='string'?body:JSON.stringify(body),signal});
  t.after(async()=>{
    await gateway.close();
    backend.server.closeAllConnections();
    await new Promise(resolve=>backend.server.close(resolve));
    fs.rmSync(dir,{recursive:true,force:true});
  });
  await until(()=>gateway.nodes.every(node=>node.healthy));
  return {gateway,backend,base,post,stateFile,config};
}

const gate=(overrides={})=>({enabled:true,pool_tokens:10000,output_reserve_tokens:100,peer_slots:1,output_discount:0.5,...overrides});
const chat=content=>({model:'fixture',messages:[{role:'user',content}],max_tokens:32});

test('a small chat is dispatched at high KV usage and a large prompt is held, then retried on telemetry refresh',async t=>{
  const r=await kvFixture(t,gate());
  await until(()=>r.gateway.stats().workers[0].admission.kv_cache_usage===0.9);
  const smallBody=JSON.stringify(chat('small'));
  const small=await r.post(smallBody);
  assert.equal(small.status,200);await small.text();
  assert.equal(r.backend.calls.length,1);
  assert.equal(r.backend.calls[0].body.toString(),smallBody,'gated body inspection preserves the exact bytes');
  const worker=r.gateway.stats().workers[0];
  assert.equal(worker.admission.kv_gate.enabled,true);
  assert.equal(worker.admission.kv_cache_usage,0.9);
  assert.equal(worker.admission.reserve_tokens,150);
  assert.equal(worker.admission.headroom_tokens,850);
  assert.equal(worker.admission.reason,'fits');

  const controller=new AbortController();t.after(()=>controller.abort());
  const large=r.post({...chat('x'.repeat(4000)),max_tokens:4000},{signal:controller.signal});
  await until(()=>r.gateway.stats().workers[0].admission.held_requests===1);
  assert.equal(r.backend.calls.length,1,'held work was not dispatched');
  const job=r.gateway.currentJobsStatus().jobs.find(row=>row.state==='blocked');
  assert.equal(job.request_reason,'kv_admission');
  assert.equal(job.kv_admission.held,true);
  assert.equal(job.kv_admission.reason,'insufficient_kv');
  assert.equal(job.kv_admission.kv_cache_usage,0.9);
  assert.equal(job.kv_admission.requested_max_tokens,4000);
  assert.equal(job.kv_admission.own_reserve_tokens,4000);
  assert.equal(job.kv_admission.peer_reserve_tokens,50);
  assert.equal(job.kv_admission.reserve_tokens,4050,'the reserve follows the requested output');
  assert.equal(job.kv_admission.prompt_tokens_estimate,1100,'the estimate comes from the inspected body text');
  assert.ok(job.kv_admission.headroom_tokens<0);

  r.backend.usage=0.1;
  const response=await large;
  assert.equal(response.status,200);await response.text();
  assert.equal(r.backend.calls.length,2);
  await until(()=>r.gateway.stats().workers[0].admission.held_requests===0);
  assert.equal(r.gateway.stats().workers[0].admission.kv_cache_usage,0.1);
});

test('the gate fails open when the worker has no KV metric',async t=>{
  const r=await kvFixture(t,gate(),{kvMetric:false});
  const response=await r.post(chat('x'.repeat(4000)));
  assert.equal(response.status,200);await response.text();
  assert.equal(r.backend.calls.length,1);
  assert.equal(r.gateway.stats().workers[0].admission.kv_cache_usage,null);
  assert.equal(r.gateway.stats().workers[0].admission.held_requests,0);
});

test('a gzip body falls back to Content-Length and never becomes cannot_fit',async t=>{
  const r=await kvFixture(t,gate({pool_tokens:10,output_reserve_tokens:1,peer_slots:1,output_discount:0}));
  const raw=JSON.stringify({...chat('x'.repeat(4000)),max_tokens:1000});
  const compressed=zlib.gzipSync(raw);
  assert.ok(Math.ceil(compressed.length/4)>10,'fixture fallback must exceed the pool');
  const response=await r.post(compressed,{headers:{'content-encoding':'gzip','content-type':'application/json'}});
  assert.equal(response.status,200);await response.text();
  assert.equal(r.backend.calls.length,1);
  assert.equal(r.gateway.stats().continuity.recent_rejections.length,0);
});

test('an over-read-ahead body falls back and never becomes cannot_fit',async t=>{
  const r=await kvFixture(t,gate({pool_tokens:10,output_reserve_tokens:1,peer_slots:1,output_discount:0}));
  const raw=JSON.stringify({...chat('x'.repeat(8*1024*1024+1024)),max_tokens:32});
  const response=await r.post(raw);
  assert.equal(response.status,200);await response.text();
  assert.equal(r.backend.calls.length,1);
  assert.equal(r.backend.calls[0].body.length,Buffer.byteLength(raw),'oversized upload is forwarded unchanged');
  assert.equal(r.gateway.stats().continuity.recent_rejections.length,0);
});

test('an unparseable chunked body fails open instead of cannot_fit',async t=>{
  const r=await kvFixture(t,gate());
  const response=await new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:new URL(r.base).port,path:'/v1/chat/completions',method:'POST',
      headers:{authorization:'Bearer fixture','content-type':'application/json'}},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString()}));
    });
    req.on('error',reject);req.write('not-json');req.end();
  });
  assert.equal(response.status,200);
  assert.equal(r.backend.calls.length,1);
  assert.equal(r.backend.calls[0].headers['content-length'],undefined);
  assert.equal(r.backend.calls[0].headers['transfer-encoding'],'chunked');
  assert.equal(r.gateway.stats().workers[0].admission.held_requests,0);
  assert.equal(r.gateway.stats().continuity.recent_rejections.length,0);
});

test('an impossible request is refused before the queue instead of waiting forever',async t=>{
  const r=await kvFixture(t,gate({pool_tokens:1000,output_reserve_tokens:100,peer_slots:1,output_discount:0}));
  const response=await r.post({...chat('tiny'),max_tokens:5000},{headers:{'x-session-affinity':'cannot-fit'}});
  assert.equal(response.status,400);
  assert.equal(response.headers.get('x-dsg-dispatch-state'),'not_dispatched');
  const payload=await response.json();
  assert.equal(payload.error.code,'kv_cannot_fit');
  assert.match(payload.error.message,/needs \d+ tokens of KV/);
  assert.match(payload.error.message,/holds 1000/);
  assert.match(payload.error.message,/cannot be served at any point/);
  assert.equal(r.backend.calls.length,0);
  assert.equal(r.gateway.nodes[0].queue.length,0,'cannot_fit never enters the worker queue');
  assert.equal(r.gateway.stats().queued,0);
  assert.equal(r.gateway.stats().continuity.waiting,0);
  assert.equal(r.gateway.currentJobsStatus().jobs.length,0);
  assert.equal(r.gateway.stats().workers[0].admission.held_requests,0);
  assert.deepEqual(r.gateway.store.data.sessions??{}, {},'refused work does not create durable affinity');
  const rejection=r.gateway.stats().continuity.recent_rejections[0];
  assert.equal(rejection.code,'kv_cannot_fit');
  assert.equal(rejection.reason,'cannot_fit');
  assert.equal(rejection.dispatch_state,'not_dispatched');
  assert.equal(rejection.retry_class,'operator_required');
});

test('a disabled gate does not hold work or reject large outputs',async t=>{
  const r=await kvFixture(t,{enabled:false,pool_tokens:1000,output_reserve_tokens:10,peer_slots:1,output_discount:0.5},{usage:1});
  const response=await r.post({...chat('x'.repeat(4000)),max_tokens:100000});
  assert.equal(response.status,200);await response.text();
  assert.equal(r.backend.calls.length,1);
  const admission=r.gateway.stats().workers[0].admission;
  assert.equal(admission.kv_gate.enabled,false);
  assert.equal(admission.headroom_tokens,null);
  assert.equal(admission.held_requests,0);
});

test('the control action validates, persists and applies a live KV gate change',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsg-kv-control-'));
  const socket=path.join(dir,'control.sock');
  const r=await kvFixture(t,null,{usage:0.99,controlSocket:socket});
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.equal(r.gateway.stats().workers[0].admission.kv_gate.enabled,false);
  assert.equal(r.gateway.stats().routing_metrics,null);
  await assert.rejects(workerControl(socket,'/set-kv-gate',{id:'worker',bogus:1}),/Unknown kv_gate field/);
  await assert.rejects(workerControl(socket,'/set-kv-gate',{id:'worker',output_discount:2}),/output_discount/);
  await assert.rejects(workerControl(socket,'/set-kv-gate',{id:'worker',max_output_tokens:1}),/Unknown kv_gate field/);
  await assert.rejects(workerControl(socket,'/set-kv-gate',{id:'missing',enabled:true}),/Unknown worker/);

  let settings=gate({pool_tokens:10000});
  let updated=await workerControl(socket,'/set-kv-gate',{id:'worker',...settings});
  assert.equal(updated.kv_gate_control,true);
  assert.equal(r.gateway.stats().kv_gate_control,true);
  assert.equal(updated.workers[0].admission.kv_gate.enabled,true);
  assert.equal(updated.workers[0].admission.kv_gate.pool_tokens,10000);
  assert.equal(r.gateway.store.data.workers[0].admission.kv_gate.pool_tokens,10000);
  await until(()=>r.gateway.stats().workers[0].admission.kv_cache_usage===0.99);

  updated=await workerControl(socket,'/set-kv-gate',{id:'worker',output_discount:0.25});
  assert.equal(updated.workers[0].admission.kv_gate.output_discount,0.25);
  assert.equal(updated.workers[0].admission.kv_gate.peer_slots,1);
  assert.equal(updated.workers[0].admission.kv_gate.pool_tokens,10000);

  const controller=new AbortController();t.after(()=>controller.abort());
  const held=r.post(chat('small'),{signal:controller.signal});
  await until(()=>r.gateway.stats().workers[0].admission.held_requests===1);
  assert.equal(r.backend.calls.length,0);
  const job=r.gateway.currentJobsStatus().jobs.find(row=>row.state==='blocked');
  assert.equal(job.kv_admission.requested_max_tokens,32);
  assert.equal(job.kv_admission.reserve_tokens,125);

  updated=await workerControl(socket,'/set-kv-gate',{id:'worker',enabled:false});
  assert.equal(updated.workers[0].admission.kv_gate.enabled,false);
  assert.equal(updated.workers[0].admission.kv_gate.pool_tokens,10000,'disabled config remains inspectable');
  const response=await held;
  assert.equal(response.status,200);await response.text();
  assert.equal(r.backend.calls.length,1);
  assert.equal(r.gateway.stats().routing_metrics,null);
});
