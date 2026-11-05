import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {TokenLedger,tokenContribution} from './token-ledger.mjs';

const now=Date.UTC(2026,10,3,12),day=new Date(now).toISOString().slice(0,10);
const line=row=>JSON.stringify({time:now,...row})+'\n';
const rows=[
  {kind:'endpoint_phase',node:'ring1',source:'vllm',phase:'decode',basis:'completed_request',tokens:100,seconds:2,start:now},
  {kind:'endpoint_phase',node:'ring1',source:'vllm',phase:'prefill',basis:'completed_request',tokens:500,seconds:1,start:now},
  {kind:'endpoint_phase',node:'ring1',source:'omlx',phase:'decode',basis:'sampled_rate',tokens:50,seconds:2,start:now-2000},
  {kind:'finish',node:'spark',generated:20,outcome:'stop'},
  {kind:'decode',node:'spark',generated:999,seconds:1},
  {kind:'prefill_done',node:'spark',new_tokens:30,seconds:1},
  {kind:'prefill',node:'spark',processed:999,seconds:1},
  {kind:'hardware',node:'spark',power_watts:70},
];
const write=(directory,list=rows)=>fs.writeFileSync(path.join(directory,`metrics-${day}.jsonl`),list.map(line).join(''));

test('token ledger counts exact decode and computed prefill, and keeps sampled estimates separate',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'token-ledger-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  write(directory);
  const ledger=new TokenLedger(directory,{now:()=>now});ledger.poll(now);
  const value=ledger.snapshot(now);
  assert.equal(value.status,'ready');
  assert.equal(value.generated_tokens,170);
  assert.equal(value.prompt_tokens,530);
  assert.equal(value.total_tokens,700);
  assert.equal(value.records,5);
  assert.equal(value.sampled_tokens,50);
  assert.equal(value.today.total,700);
  assert.equal(value.since,day);assert.equal(value.through,day);
  assert.match(value.note,/cached prompt tokens are excluded/);
  assert.deepEqual(tokenContribution({kind:'decode',generated:999}),null,'cumulative progress rows are not final tokens');
  assert.deepEqual(tokenContribution({kind:'prefill_done',new_tokens:1.5}),null);
  assert.deepEqual(tokenContribution({kind:'prefill',processed:10}),null);
});

test('restart restores cached totals without double counting and appended rows add once',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'token-ledger-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  write(directory);
  const first=new TokenLedger(directory,{now:()=>now});first.poll(now);
  assert.equal(first.snapshot(now).records,5);
  const restarted=new TokenLedger(directory,{now:()=>now+1000});restarted.poll(now+1000);
  assert.equal(restarted.snapshot(now+1000).total_tokens,700,'cached offset skips previously counted rows');
  fs.appendFileSync(path.join(directory,`metrics-${day}.jsonl`),line({kind:'finish',node:'spark',generated:7,outcome:'stop'}));
  restarted.poll(now+2000);
  assert.equal(restarted.snapshot(now+2000).total_tokens,707);
  assert.equal(restarted.snapshot(now+2000).records,6);
});

test('a replaced or truncated file is rescanned from zero instead of keeping old totals',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'token-ledger-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  write(directory);
  const ledger=new TokenLedger(directory,{now:()=>now});ledger.poll(now);
  const file=path.join(directory,`metrics-${day}.jsonl`);
  fs.rmSync(file);write(directory,[{kind:'finish',node:'spark',generated:3,outcome:'stop'}]);
  ledger.poll(now+1000);
  const value=ledger.snapshot(now+1000);
  assert.equal(value.total_tokens,3);
  assert.equal(value.records,1);
  assert.ok(value.rescans>=1);
});

test('damaged lines are counted but never invent tokens, and an unavailable directory is explicit',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'token-ledger-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  fs.writeFileSync(path.join(directory,`metrics-${day}.jsonl`),'{"kind":"finish","generated":\nnot json\n'+line({kind:'finish',node:'spark',generated:6,outcome:'stop'}));
  const ledger=new TokenLedger(directory,{now:()=>now});ledger.poll(now);
  const value=ledger.snapshot(now);
  assert.equal(value.generated_tokens,6);
  assert.equal(value.records,1);
  assert.equal(value.malformed_lines,1);
  const missing=new TokenLedger(path.join(directory,'missing'),{now:()=>now});missing.poll(now);assert.equal(missing.snapshot(now).status,'unavailable');
});
