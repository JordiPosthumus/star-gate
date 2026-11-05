import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ClockControl,clockCommand,clockControlConfig} from './clock-control.mjs';

const config=(overrides={})=>clockControlConfig({
  enabled:true,
  min_mhz:300,
  max_mhz:2600,
  cooldown_seconds:10,
  workers:{spark1:{ssh:'Spark1-lan'},spark2:{ssh:'Spark2-lan',max_mhz:2200}},
  ...overrides,
});

test('clock configuration is an explicit enrollment with numeric bounds only',()=>{
  assert.equal(clockControlConfig(undefined).enabled,false);
  assert.equal(clockControlConfig({enabled:false}).enabled,false);
  const parsed=config();
  assert.equal(parsed.workers.get('spark1').max_mhz,2600);
  assert.equal(parsed.workers.get('spark2').max_mhz,2200);
  for(const bad of [
    {enabled:true,workers:{}},
    {enabled:true,workers:{'bad id':{ssh:'x'}}},
    {enabled:true,workers:{spark1:{ssh:'-oProxyCommand=sh'}}},
    {enabled:true,workers:{spark1:{ssh:'ok',command:'rm -rf /'}}},
    {enabled:true,workers:{spark1:{ssh:'ok'}},min_mhz:2000,max_mhz:1000},
    {enabled:true,workers:{spark1:{ssh:'ok'}},max_mhz:9000},
    {enabled:true,workers:{spark1:{ssh:'ok'}},timeout_ms:100},
  ]) assert.throws(()=>clockControlConfig(bad));
  assert.equal(clockCommand(1900),'sudo -n /usr/bin/nvidia-smi -lgc 0,1900 -i 0');
  assert.equal(clockCommand(null),'sudo -n /usr/bin/nvidia-smi -rgc -i 0');
  assert.throws(()=>clockCommand(0));
  assert.throws(()=>clockCommand(3001));
  assert.throws(()=>clockCommand('0,1900'));
});

test('a set counts only when the driver echo names the requested ceiling, and reset clears the record',async()=>{
  const calls=[];
  const control=new ClockControl({config:config(),now:()=>100000,execute:async(alias,command)=>{calls.push({alias,command});return {code:0,stdout:'GPU clocks set to "(gpuClkMin 0, gpuClkMax 1900)" for GPU 0000:01:00.0\nAll done.\n',stderr:''};}});
  const applied=await control.set('spark1',1900);
  assert.equal(applied.state,'applied');
  assert.equal(applied.applied_cap_mhz,1900);
  assert.deepEqual(calls,[{alias:'Spark1-lan',command:'sudo -n /usr/bin/nvidia-smi -lgc 0,1900 -i 0'}]);
  assert.equal(control.snapshot().machines.find(row=>row.id==='spark1').applied_cap_mhz,1900);
  assert.equal(control.enforcement('spark1',1900*1.01),'observed');
  assert.equal(control.enforcement('spark1',2100),'not_observed');

  control.now=()=>120000;
  const reset=await control.set('spark1',null);
  assert.equal(reset.state,'reset');
  assert.equal(control.snapshot().machines.find(row=>row.id==='spark1').applied_cap_mhz,null);
  assert.equal(calls.at(-1).command,'sudo -n /usr/bin/nvidia-smi -rgc -i 0');
});

test('exit zero without the echo is not enforcement, and range or cooldown refusals never run a command',async()=>{
  let calls=0;
  const control=new ClockControl({config:config(),now:()=>100000,execute:async()=>{calls++;return {code:0,stdout:'',stderr:''};}});
  await assert.rejects(()=>control.set('spark1',2900),/300–2600/);
  await assert.rejects(()=>control.set('unknown',1900),/not enrolled/);
  assert.equal(calls,0);
  const unconfirmed=await control.set('spark1',1900);
  assert.equal(unconfirmed.state,'unconfirmed');
  assert.equal(unconfirmed.applied_cap_mhz,null);
  assert.equal(control.snapshot().machines.find(row=>row.id==='spark1').applied_cap_mhz,null);
  control.now=()=>105000;
  await assert.rejects(()=>control.set('spark1',1800),/Wait 5s/);
  assert.equal(calls,1);
});

test('a failed or timed-out command names the reason and never claims a cap',async()=>{
  const control=new ClockControl({config:config(),now:()=>100000,execute:async()=>({code:1,stdout:'',stderr:'sudo: a password is required\n'})});
  const result=await control.set('spark1',1900);
  assert.equal(result.state,'failed');assert.equal(result.reason,'sudo_required');
  assert.equal(result.applied_cap_mhz,null);
  assert.match(control.snapshot().machines.find(row=>row.id==='spark1').last_error,/sudo_required/);
  control.now=()=>200000;
  const timeout=new ClockControl({config:config(),now:()=>200000,execute:async()=>({code:null,timedOut:true,stdout:'',stderr:''})});
  assert.equal((await timeout.set('spark1',1900)).reason,'timeout');
});

test('only one change runs per machine and the receipt survives a restart per machine',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'clock-control-'));
  try{
    let release;
    const gate=new Promise(resolve=>{release=resolve;});
    const control=new ClockControl({config:config(),directory,now:()=>100000,execute:async(alias,command)=>{await gate;const cap=/0,(\d+)$/.exec(command.split(' -i ')[0])?.[1];return {code:0,stdout:`gpuClkMax ${cap}`,stderr:''};}});
    const first=control.set('spark1',1900);
    await assert.rejects(()=>control.set('spark1',2000),/already running/);
    release();
    assert.equal((await first).state,'applied');
    control.now=()=>120000;
    await control.set('spark2',1800);
    const restarted=new ClockControl({config:config(),directory,now:()=>130000,execute:async()=>{throw new Error('must not run on load');}});
    const rows=restarted.snapshot().machines;
    assert.equal(rows.find(row=>row.id==='spark1').applied_cap_mhz,1900);
    assert.equal(rows.find(row=>row.id==='spark2').applied_cap_mhz,1800);
    assert.equal(restarted.snapshot().receipts.length,2);
    const files=fs.readdirSync(directory);
    assert.equal(files.length,2);
    assert.ok(files.every(name=>/^[a-f0-9-]{36}\.json$/.test(name)));
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('a ring cap preflights every machine before it touches any',async()=>{
  const calls=[];
  const control=new ClockControl({config:config({workers:{spark1:{ssh:'Spark1-lan'},spark2:{ssh:'Spark2-lan'},spark3:{ssh:'Spark3-lan'}}}),now:()=>100000,execute:async(alias,command)=>{calls.push({alias,command});return {code:0,stdout:'',stderr:''};}});
  await assert.rejects(()=>control.setGroup(['spark1','spark2','spark3','spark4'],2000),/spark4.*not enrolled/);
  assert.equal(calls.length,0,'a missing member must stop the group before any command runs');
  control.now=()=>101000;
  await control.set('spark2',1900);
  assert.equal(calls.length,1);
  control.now=()=>105000;
  await assert.rejects(()=>control.setGroup(['spark1','spark2','spark3'],2000),/Wait \d+s before changing spark2/);
  assert.equal(calls.length,1,'a cooldown on one member must stop the whole group');
});

test('a ring cap applies one ceiling to every machine concurrently and reports each receipt',async()=>{
  const calls=[];
  const control=new ClockControl({config:config({workers:{spark1:{ssh:'Spark1-lan'},spark2:{ssh:'Spark2-lan'},spark3:{ssh:'Spark3-lan'}}}),now:()=>100000,execute:async(alias,command)=>{calls.push({alias,command});const cap=/0,(\d+)$/.exec(command.split(' -i ')[0])?.[1];return {code:0,stdout:`gpuClkMax ${cap}`,stderr:''};}});
  const result=await control.setGroup(['spark1','spark2','spark3'],2000);
  assert.equal(result.state,'applied');
  assert.equal(result.requested_cap_mhz,2000);
  assert.deepEqual(result.results.map(row=>row.worker),['spark1','spark2','spark3']);
  assert.ok(result.results.every(row=>row.state==='applied'&&row.applied_cap_mhz===2000));
  assert.equal(calls.length,3);
  assert.ok(calls.every(call=>call.command==='sudo -n /usr/bin/nvidia-smi -lgc 0,2000 -i 0'));
  const rows=control.snapshot().machines;
  assert.ok(rows.every(row=>row.applied_cap_mhz===2000));
});

test('a ring cap reports a partial result instead of pretending the whole ring changed',async()=>{
  const control=new ClockControl({config:config({workers:{spark1:{ssh:'Spark1-lan'},spark2:{ssh:'Spark2-lan'},spark3:{ssh:'Spark3-lan'}}}),now:()=>100000,execute:async(alias,command)=>{
    if(alias==='Spark2-lan')return {code:1,stdout:'',stderr:'sudo: a password is required\n'};
    const cap=/0,(\d+)$/.exec(command.split(' -i ')[0])?.[1];return {code:0,stdout:`gpuClkMax ${cap}`,stderr:''};
  }});
  const result=await control.setGroup(['spark1','spark2','spark3'],1900);
  assert.equal(result.state,'partial');
  const byWorker=Object.fromEntries(result.results.map(row=>[row.worker,row]));
  assert.equal(byWorker.spark1.state,'applied');
  assert.equal(byWorker.spark2.state,'failed');
  assert.equal(byWorker.spark2.reason,'sudo_required');
  assert.equal(byWorker.spark3.state,'applied');
});

test('a ring cap that changes nothing is failed, not partial',async()=>{
  const control=new ClockControl({config:config({workers:{spark1:{ssh:'Spark1-lan'},spark2:{ssh:'Spark2-lan'}}}),now:()=>100000,execute:async()=>({code:1,stdout:'',stderr:'sudo: a password is required\n'})});
  const result=await control.setGroup(['spark1','spark2'],1900);
  assert.equal(result.state,'failed');
  assert.ok(result.results.every(row=>row.state==='failed'&&row.reason==='sudo_required'));
});

test('a ring reset clears an externally applied cap even when Star Gate has no record',async()=>{
  const control=new ClockControl({config:config({workers:{spark1:{ssh:'Spark1-lan'},spark2:{ssh:'Spark2-lan'}}}),now:()=>100000,execute:async()=>({code:0,stdout:'',stderr:''})});
  assert.equal(control.snapshot().machines.every(row=>row.applied_cap_mhz===null),true);
  const result=await control.setGroup(['spark1','spark2'],null);
  assert.equal(result.state,'reset');
  assert.ok(result.results.every(row=>row.state==='reset'&&row.applied_cap_mhz===null));
  assert.equal(control.snapshot().machines.every(row=>row.state==='reset'),true);
});
