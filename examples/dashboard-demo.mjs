import {PerformanceHistory} from '../ds4-gateway/performance-lights.mjs';
// Synthetic, clearly labelled telemetry for screenshots. No gateway, SSH, logs or secrets.
import { createDashboard } from '../ds4-gateway/dashboard.mjs';
import { workerConfig, assertUniqueWorker } from '../ds4-gateway/worker-config.mjs';
import { DeviceTelemetry } from '../ds4-gateway/telemetry.mjs';
import { isMain } from '../ds4-gateway/config.mjs';
import {FleetThroughput} from '../ds4-gateway/throughput.mjs';
import {FleetSpeed} from '../ds4-gateway/fleet-speed.mjs';
// Optional memory is supplied only by the isolated browser-test fixture. The
// ordinary demo has no persistent storage and reads no installation config.
export function createDemoServer({agentHold=false,quarantinedWorker=false,memory=null,chatFactory=null,operations=null,mediaDemo=false}={}) {
const now = Date.now();
const workers = [
  { id:'sparkA', is_healthy:true, drained:false, load:1, queued:1, active_seconds:84, completed:42, failed:0, assigned_sessions:4 },
  { id:'sparkB', is_healthy:true, drained:false, load:1, queued:0, active_seconds:37, completed:36, failed:1, assigned_sessions:3 },
  { id:'mac-ultra', is_healthy:true, drained:false, load:0, queued:0, active_seconds:0, completed:51, failed:0, assigned_sessions:2 },
];
workers.forEach((w,i)=>{w.url=`http://127.0.0.1:${39101+i}`;w.context_length=262144;});
if(mediaDemo)Object.assign(workers[0],{is_healthy:false,drained:true,load:0,queued:0});
const devices = workers.map((w,i) => ({
  id:w.id, connected:true, telemetry_source:i===2?'file':'journal', observed_since:now-900000, last_event:now-(i===2?120000:0), phase:i ? 'decode':'thinking',
  decode:{ time:now-(i===2?120000:1000), tps:[14.6,14.4,28.2][i], average:[14.5,14.3,27.9][i] },
  prefill:{ time:now-(i===2?180000:45000), tps:[853.2,824.8,460.3][i], average:[827.5,802.6,442.8][i] },
  rolling_rates:Object.fromEntries(['decode','prefill'].map(kind=>[kind,{mean_tps:kind==='decode'?[14.5,14.3,27.9][i]:[827.5,802.6,442.8][i],trend:['up','down','steady'][i],change_pct:[8,-7,1][i],recent_mean_tps:kind==='decode'?[15.1,13.8,28][i]:[860,774,445][i],previous_mean_tps:kind==='decode'?[14,14.8,27.7][i]:[796,832,441][i],samples:240,active_seconds:1200,history_span_ms:21600000,status:'ready'}])),
  prompt:{ prompt:i ? 42600:55300, cached:i ? 42402:53248, cache:i ? 'prefix reuse':'disk restore' },
  cache:{ starts:i ? 30:34, reused:i ? 28:31, cold:i ? 2:3, resident_misses:i ? 4:6, disk_restores:i ? 3:5 },
  // Synthetic measurement pauses demonstrate the red-dot chart connectors.
  series:Array.from({length:70},(_,j)=>[{time:now-(i===2?120000:1000)-(69-j)*11000,kind:'decode',tps:(i===2?27:13.8)+Math.sin(j*.8)*.35+j*.008}, {time:now-(i===2?180000:45000)-(69-j)*10000,kind:'prefill',tps:(i===2?440:790)+Math.sin(j*.65+i)*60}]).flat().filter((sample,index)=>!(Math.floor(index/2)>=28&&Math.floor(index/2)<=40&&(sample.kind==='prefill'||i===2))),
  hardware:{schema:1,configured:true,temperature_state:'connected',temperature_at:now-1000,temperature_current:{time:now-1000,temperatures:[{sensor:i===2?'smc_tf14':'nvidia_gpu',scope:'gpu',celsius:[72,75,49][i],time:now-1000}],...(i===2?{}:{thermal_throttling:false,thermal_sensor:'nvidia_gpu'})},temperature_series:Array.from({length:15},(_,j)=>({time:now-900000+j*60000,temperatures:[{sensor:i===2?'smc_tf14':'nvidia_gpu',scope:'gpu',celsius:[72,75,49][i]+Math.sin(j/3)*3,time:now-900000+j*60000}]})),adapter:i===2?'jsonl-file':'nvidia-linux',state:'connected',reason:null,last_sample_at:now-1000,current:{time:now-1000,memory_used_bytes:[91,98,112][i]*2**30,memory_total_bytes:[128,128,192][i]*2**30,memory_scope:'host_unified',accelerator_activity_pct:[82,68,4][i],accelerator_scope:i===2?'accelerator':'gpu_kernel_time',power_watts:[92,98,71][i],power_scope:i===2?'system':'compute_module',clock_mhz:[1500,1440,350][i],clock_scope:i===2?'accelerator':'sm'},series:Array.from({length:90},(_,j)=>({time:now-900000+j*10000,memory_used_bytes:([91,98,112][i]+Math.sin(j/12)*2)*2**30,memory_total_bytes:[128,128,192][i]*2**30,memory_scope:'host_unified',accelerator_activity_pct:Math.max(0,Math.min(100,[82,68,4][i]+Math.sin(j/8)*12)),accelerator_scope:i===2?'accelerator':'gpu_kernel_time',power_watts:[92,98,71][i]+Math.sin(j/9)*8,power_scope:i===2?'system':'compute_module',clock_mhz:[1500,1440,350][i]+Math.sin(j/10)*90,clock_scope:i===2?'accelerator':'sm'})),rejected:0},
  activity:['idle','prefill','thinking','decode','prefill',i===2?'idle':i?'decode':'thinking'].map((phase,j)=>({start:now-900000+j*150000,end:now-750000+j*150000,phase})),
  recent:[],
}));
workers[0].requested_thinking = { status:'specified', fields:{reasoning_effort:'low'}, served:{mode:'high',basis:'ds4_request_rules'} };
workers[1].requested_thinking = { status:'specified', fields:{thinking:false}, served:{mode:'none',basis:'ds4_request_rules'} };
workers[2].last_requested_thinking = { status:'specified', fields:{reasoning_effort:'high'}, served:{mode:'high',basis:'ds4_request_rules'} };
workers[2].last_request_finished_at = new Date(now-120000).toISOString();
const recovery={configured:true,automatic:false,workers:workers.slice(0,2).map(w=>({worker_id:w.id,state:'healthy',eligible:false,reason:'no_current_fatal_evidence'})),operations:[]};
const dataset={enabled:true,written:4200,bytes:18*1048576,pending:0,dropped:0,finished:312,missing_usage:2,truncated:3,failed_or_cancelled:1,last_write:now};
const genie={enabled:true,busy:false,source:'primary',memory,
  status(){return {configured:true,enabled:this.enabled,busy:this.busy,question:this.questionReceipt??null,source:this.source,fallback_available:true,last_served_by:'pool_assigned',provider_actions:[{id:'synthetic-assignment',time:now-60000,served_by:'pool_assigned',served_on:'mac-ultra'}],mode:'bounded-recovery',last_check:now-60000,memory:memory?{...memory.status(),...memory.retrieve(snapshot)}:null,
    hardening_notes:[{candidate_id:'f'.repeat(24),title:'Exercise incomplete-stream continuation',suggestion:'Change: Regression-test the existing incomplete-stream boundary.\nTest: End a scripted upstream stream without a terminal event.\nExpected (not yet verified): The client sees incomplete-stream evidence; no replay occurs.',failure_class:'request_failure',scope:'sparkB',reason:'incomplete_sse',observed_at:new Date(now-90000).toISOString(),continuity:'unknown',at:now-60000,revision:1,durable:true}],
    reports:[{id:'synthetic-review',time:now-60000,evidence_at:now-62000,source:'demo',text:'Synthetic demonstration, not a live assessment. One request is waiting at its session home while the Mac is idle. That preserves cache locality; it does not prove the fastest completion time. Compare warm-home wait against measured cache acquisition elsewhere before changing placement.',actions_taken:[]}],
    ticker:{state:this.enabled?'ready':'off',evidence_at:now-62000,entries:[
      {severity:'warning',text:'Demo: one request is waiting at a busy session home.',recommendation:'Compare its warm-cache wait with idle-server acquisition cost.'},
      {severity:'good',text:'Demo: three healthy servers; the Mac has a free request slot.'},
      {severity:'info',text:'Demo: operational request and cache evidence is synthetic.'}]}};},
  setEnabled(value){this.enabled=value===true;return this.status();},
  setSource(value){if(!['primary','pool'].includes(value))throw new Error('Unknown demo source');this.source=value;return this.status();},
  async ask(){return this.status();},
  submit(question){
    if(this.busy)throw new Error('Synthetic review is busy');this.busy=true;
    const receipt={id:'synthetic-question-'+Date.now(),state:'queued',submitted_at:Date.now()};this.questionReceipt=receipt;
    receipt.state='answered';receipt.finished_at=Date.now();this.busy=false;return {...receipt};
  }};
const events = Array.from({length:8},(_,i)=>({
  time:new Date(now-(8-i)*37000).toISOString(),event:'request_finished',node:workers[i%3].id,
  request_id:`${(0xa1b2c300+i).toString(16)}-0000-4000-8000-000000000000`,outcome:i===1?'client_cancelled':'complete',queue_ms:i===4?4200:0,elapsed_ms:12340+i*3700,
  usage:{prompt_tokens:28500+i*3800,cached_tokens:27000+i*3800,completion_tokens:160+i*23},
}));
const throughput=new FleetThroughput();
const fleetSpeed=new FleetSpeed();let speedEvent=1;
const speedRow=(node,time,kind,extra={})=>({sample_id:(speedEvent++).toString(16).padStart(64,'0'),node,time,kind,backend_epoch:'d'.repeat(64),...extra});
for(let worker=0;worker<workers.length;worker++){
  for(let hour=0;hour<24;hour++){
    const start=now-(24-hour)*3600000+120000,decodeRate=[14,15,31][worker],prefillRate=[820,790,430][worker];
    fleetSpeed.accept(speedRow(workers[worker].id,start,'start'));
    fleetSpeed.accept(speedRow(workers[worker].id,start+6000,'prefill',{processed:Math.round(prefillRate*6),seconds:6,tps:prefillRate}));
    fleetSpeed.accept(speedRow(workers[worker].id,start+12000,'prefill_done',{new_tokens:Math.round(prefillRate*12),seconds:12}));
    fleetSpeed.accept(speedRow(workers[worker].id,start+42000,'decode',{generated:Math.round(decodeRate*30),seconds:30,tps:decodeRate}));
    fleetSpeed.accept(speedRow(workers[worker].id,start+43000,'finish',{generated:Math.round(decodeRate*30)}));
  }
  // The future hardware lane samples at 10-15s in production. The synthetic
  // fixture uses 30s so the energy estimator can prove continuous coverage
  // without ever bridging a collector outage into invented consumption.
  for(let second=0;second<=86400;second+=30)fleetSpeed.accept(speedRow(workers[worker].id,now-86400000+second*1000,'hardware',{power_watts:[92,98,71][worker],power_scope:'system'}));
}
// Fictional completions, independent of the 12-row request-log illustration.
for(let i=0;i<30;i++)throughput.accept({schema:1,kind:'finish',run_id:'demo',request_id:`demo-usage-${i}`,node:workers[i%3].id,
  time:new Date(now-(i<12?i*250000:7200000+(i-12)*180000)).toISOString(),outcome:'complete',
  usage:i===0?null:{completion_tokens:i<12?6200+i*100:8500,prompt_tokens:60000,cached_tokens:54000}});
const relocationDiagnostics={schema:1,gateway_reason:null,idle_destinations:['mac-ultra'],sources:[{source:'sparkA',request_id:'12345678-1234-4234-8234-123456789abc',affinity:'existing',waiting_seconds:84,reason:'offer_ready',destination:'mac-ultra',conflicting_worker:null,automatic_reason:'automatic_wait_threshold',genie_reason:'genie_offer_ready'}],truncated:false};
const relocation={schema:1,automatic:true,automatic_scope:'first_unaffined_or_affinity_wait_expired',automatic_affinity_rebalance_min_wait_ms:300000,completed:2,rejected:0,diagnostics:relocationDiagnostics,offers:[{schema:1,evidence_id:'d'.repeat(64),request_id:'12345678-1234-4234-8234-123456789abc',source:'sparkA',destination:'mac-ultra',waiting_seconds:84,affinity:'existing',cache_locality:'unknown',automatic:false}]};
const clientWatch={schema:1,mode:'advisory',fresh_after_seconds:45,pre_gateway_after_seconds:20,runs:[
  {watch_ref:'4f9a2c6d0b31',client:'pi',state:'waiting_for_model',process_alive:true,fresh:true,last_seen_at:new Date(now-5000).toISOString(),last_seen_seconds:5,state_seconds:38,request:{state:'queued',age_seconds:34},diagnosis:'waiting_inside_dsg'},
  {watch_ref:'9c3e70a1d5f8',client:'pi',state:'local_tool',process_alive:true,fresh:true,last_seen_at:new Date(now-12000).toISOString(),last_seen_seconds:12,state_seconds:71,request:{state:'complete',age_seconds:78},diagnosis:'local_tool_active'},
]};
// Scripted timings feed the real comparator; these are synthetic UI examples.
const performanceHistory=new PerformanceHistory();let performanceSample=0;
for(const [i,node] of ['sparkA','sparkB'].entries())for(const minutes of [180,170,160,150,19,16,9,6,2]){
  const at=now-minutes*60000,recent=minutes<30,prefillSeconds=recent&&i===0?60:30,decodeRate=recent&&i===1?16:20;
  const add=(kind,time,extra={})=>performanceHistory.accept({node,kind,time,backend_epoch:'d'.repeat(64),sample_id:(++performanceSample).toString(16).padStart(64,'0'),...extra});
  add('start',at,{prompt:8192,cached:4096,new_tokens:4096});
  add('prefill_done',at+prefillSeconds*1000,{prompt:8192,cached:4096,new_tokens:4096,seconds:prefillSeconds});
  add('decode',at+(prefillSeconds+30)*1000,{generated:decodeRate*30,seconds:30});
  add('finish',at+(prefillSeconds+30)*1000+1);
}
const demoRingConsole={
  available:true,read_only:true,generated_at:now,
  recipe:{name:'spark-ds41f',repository:'christopherowen/spark-ds41f',baseline:'demo-baseline',model:'DeepSeek-V4.1-Flash-1017',served_model:'deepseek-v4.1-flash'},
  watchdog:{protection:'armed',armed:true,paused:false,launchd_label:'com.example.ring-watchdog',interval_ms:120000,last_probe_at:now-12000,stale:false},
  counts:{total:2,healthy:1,production:1,paused:1,down:0,unknown:0,thermal:2},
  notes:[{level:'info',text:'Demo ring B is paused; the watchdog does not restart a paused ring.'},{level:'info',text:'The demo watchdog is armed; no real process is connected.'},{level:'warn',text:'Demo ring A: Spark A is 86 °C ACPI vs 72 °C GPU; this is a synthetic thermal warning.'}],
  rings:[
    {id:'sparkA',label:'Demo ring A',shape:'tp3-triangle',head:'sparkA',production:true,health:{state:'healthy',label:'Healthy',reason:'Synthetic endpoint ready.'},
      nodes:[{name:'sparkA',role:'head',hardware_state:'connected',temperature_c:72,gpu_temperature_c:72,acpi_temperature_c:86,thermal_warning:true,thermal_note:'Synthetic ACPI thermal zone; not a labelled CPU package sensor.',clock_mhz:1500},{name:'sparkB',role:'worker',hardware_state:'connected',temperature_c:74,gpu_temperature_c:74,acpi_temperature_c:82,thermal_warning:true,thermal_note:'Synthetic ACPI thermal zone; not a labelled CPU package sensor.',clock_mhz:1440},{name:'sparkC',role:'worker',hardware_state:'connected',temperature_c:70,gpu_temperature_c:70,acpi_temperature_c:71,thermal_warning:false,clock_mhz:1500}],
      recipe:{checkout:'spark-ds41f-demo',profile:'config/site-demo-ring-a.local.json',vllm_tree:'24313745106071dfb824f8d8a545350bb478e5a1',image_cap:'off (demo)',image:'spark-ds41f:demo',image_observed_at:new Date(now-3600000).toISOString()},
      nominal:{context_length:1048576,max_num_seqs:8,max_num_batched_tokens:6144,long_prefill_token_threshold:6096,max_parallel_prefills:1,prefix_cache_retention_interval:512,kv_cache_memory_gb:5.27,kv_gate_tokens:5366846},
      context_policy:'Synthetic demo: the pool cap is intentionally smaller than the worker capability.',
      worker:{present:true,is_healthy:true,drained:false,archived:false,operator_paused:false,load:1,queued:1,assigned_sessions:4,served_model:'deepseek-v4.1-flash',context_length:1048576,max_concurrent_requests:8,last_probe:new Date(now-3000).toISOString(),probe_error:null,execution_capacity:{running:1,waiting:1,effective_dispatch:8,engine_execution:8,source:'manual_execution',mismatch:false},admission:{kv_gate:{enabled:true,pool_tokens:3885523,output_reserve_tokens:65536,peer_slots:7,output_discount:0.65},kv_cache_usage:0.1,headroom_tokens:3000000,reason:'fits',telemetry_at:new Date(now-2000).toISOString(),long_chat:{enabled:true,min_prompt_tokens:64000,slots:4,in_flight:1}}},
      watchdog:{protection:'armed',armed:true,paused:false,last_probe_at:now-12000,failures:0,last_restart_at:now-86400000,last_event:null,last_result:null,stale:false,launchd_label:'com.example.ring-watchdog'},
      cache:{completed:10,tokens:1000,prompt_tokens:900,cached_tokens:800,completion_tokens:300,cache_hit:0.88,cache_health:'green'},transplant:{enabled:true,mode:'active',paused:false,reason:null},alerts:[{level:'warn',kind:'thermal',text:'sparkA: 86 °C ACPI/CPU vs 72 °C GPU. Synthetic ACPI thermal zone; not a labelled CPU package sensor.'}],
      alignment:[{key:'context',label:'Context',live:'262,144',recipe:'1,048,576',state:'by-design',note:'Synthetic demo: the pool cap is retained deliberately.'},{key:'sequences',label:'Gateway slots',live:'8',recipe:'8',state:'match',note:'Gateway admission capacity matches the recipe sequence count.'},{key:'long_chat',label:'Long-chat admission',live:'4 slots @ 64,000',recipe:'1 prefill @ 4,048',state:'review',note:'Several long prompts can serialize behind one prefill.'},{key:'kv_gate',label:'KV gate',live:'3,885,523',recipe:'4,765,898',state:'review',note:'The gateway gate reserves output headroom.'},{key:'turns',label:'Conversation turns',live:'5',recipe:'8',state:'match',note:'The turn allowance is below the sequence count.'},{key:'queue',label:'Queue timeout',live:'20h',recipe:'—',state:'review',note:'A long queue wait is a policy choice, not extra capacity.'},{key:'prefix_cache',label:'Prefix retention',live:'not exposed',recipe:'512',state:'unknown',note:'The gateway does not expose the live engine value.'}]},
    {id:'sparkB',label:'Demo ring B',shape:'tp4-ring',head:'sparkD',production:false,health:{state:'paused',label:'Paused',reason:'Synthetic operator pause.'},
      nodes:[{name:'sparkD',role:'head',hardware_state:'connected',temperature_c:68,gpu_temperature_c:68,acpi_temperature_c:69,thermal_warning:false,clock_mhz:1500},{name:'sparkE',role:'worker',hardware_state:'connected',temperature_c:69,gpu_temperature_c:69,acpi_temperature_c:70,thermal_warning:false,clock_mhz:1500},{name:'sparkF',role:'worker',hardware_state:'connected',temperature_c:71,gpu_temperature_c:71,acpi_temperature_c:72,thermal_warning:false,clock_mhz:1440},{name:'sparkG',role:'worker',hardware_state:'connected',temperature_c:70,gpu_temperature_c:70,acpi_temperature_c:71,thermal_warning:false,clock_mhz:1500}],
      recipe:{checkout:'spark-ds41f-demo',profile:'config/site-demo-ring-b.local.json',image:null,image_observed_at:null},
      nominal:{context_length:1048576,max_num_seqs:16,max_num_batched_tokens:8192,long_prefill_token_threshold:8144,max_parallel_prefills:1,prefix_cache_retention_interval:8192,kv_cache_memory_gb:11.27,kv_gate_tokens:null},
      context_policy:'Synthetic demo: the pool cap is intentionally smaller than the worker capability.',
      worker:{present:true,is_healthy:true,drained:true,archived:false,operator_paused:true,load:0,queued:0,assigned_sessions:3,served_model:'deepseek-v4.1-flash',context_length:1048576,max_concurrent_requests:16,last_probe:new Date(now-3000).toISOString(),probe_error:null,execution_capacity:{running:0,waiting:0,effective_dispatch:16,engine_execution:16,source:'manual_execution',mismatch:false},admission:{kv_gate:{enabled:false,pool_tokens:null},kv_cache_usage:null,headroom_tokens:null,long_chat:{enabled:false,min_prompt_tokens:null,slots:null,in_flight:0}}},
      watchdog:{protection:'armed',armed:true,paused:false,last_probe_at:now-12000,failures:0,last_restart_at:null,last_event:null,last_result:null,stale:false,launchd_label:'com.example.ring-watchdog'},
      cache:null,transplant:{enabled:true,mode:'active',paused:false,reason:null},alerts:[{level:'info',text:'Demo ring B is paused; no traffic is routed.'},{level:'warn',text:'3 sessions are assigned to Demo ring B while it is not serving production.'}],
      alignment:[{key:'context',label:'Context',live:'262,144',recipe:'1,048,576',state:'by-design',note:'Synthetic demo: the pool cap is retained deliberately.'},{key:'sequences',label:'Gateway slots',live:'16',recipe:'16',state:'match',note:'Gateway admission capacity matches the recipe sequence count.'},{key:'long_chat',label:'Long-chat admission',live:'off',recipe:'1 prefill @ 8,144',state:'review',note:'Long-chat admission is off on this synthetic ring.'},{key:'kv_gate',label:'KV gate',live:'unknown',recipe:'unknown',state:'unknown',note:'The four-node demo has no KV-gate value.'},{key:'turns',label:'Conversation turns',live:'5',recipe:'16',state:'match',note:'The turn allowance is below the sequence count.'},{key:'queue',label:'Queue timeout',live:'20h',recipe:'—',state:'review',note:'A long queue wait is a policy choice, not extra capacity.'},{key:'prefix_cache',label:'Prefix retention',live:'not exposed',recipe:'8,192',state:'unknown',note:'The gateway does not expose the live engine value.'}]}
  ]
};
const snapshot = { version:1,demo:true,time:now,started:now-900000,read_only:false,worker_management:true,gateway_at:now,gateway_error:null,telemetry_error:null,
  ring_console:demoRingConsole,
  slot_history:{schema:1,window_ms:900000,generated_at:now,workers:[
    {id:'sparkA',last_sample_at:now,stale:false,slots:Array.from({length:8},(_,slot)=>({slot,status:'ready',samples:[
      {at:now-900000,state:'idle',phase:null},
      {at:now-780000+slot*12000,state:'active',phase:slot%3===0?'prefill':'decode'},
      {at:now-420000+slot*9000,state:'idle',phase:null},
      {at:now-180000+slot*5000,state:'active',phase:slot%2?'decode':'prefill'},
      {at:now-60000,state:'idle',phase:null},
    ]}))},
    {id:'sparkB',last_sample_at:now,stale:false,slots:Array.from({length:16},(_,slot)=>({slot,status:'ready',samples:[
      {at:now-900000,state:'idle',phase:null},
    ]}))},
  ]},
  rate_peaks:{schema:1,prefill:{tps:1250.5,time:now-86400000},decode:{tps:40.5,time:now-86400000},history_status:'ready',persistence_error:null,malformed_lines:0},
  cache_continuity:{schema:1,status:'ready',checked_at:now,interval_ms:15000,partial_history:false,workers:{sparkA:{candidate_pairs:12,assessed_pairs:10,high_suspicion_low_reuse:1,unconfirmed_low_reuse:1,last_low_reuse_at:now-120000,abstention_reasons:{worker_profile_changed:2}},sparkB:{candidate_pairs:8,assessed_pairs:8,high_suspicion_low_reuse:0,unconfirmed_low_reuse:0,abstention_reasons:{}},'mac-ultra':{candidate_pairs:0,assessed_pairs:0,high_suspicion_low_reuse:0,unconfirmed_low_reuse:0,abstention_reasons:{}}}},
  continuity_door:{service:'dwarf-star-gate-continuity-door',version:1,holding:false,held:0,active:2,core_ready:true,body_spooling:false,replay:false,last_transition:{action:'release',at:new Date(now-300000).toISOString()}},continuity_door_error:null,
  gateway:{model:'deepseek-v4-flash',context_length:262144,queue_timeout_ms:72000000000,conversation_turns:5,conversation_turn_idle_ms:2000,total:3,healthy:3,available:3,active:2,queued:1,draining:false,workers,dataset,recovery,client_watch_version:1,client_watch:clientWatch,
    continuity:{patient_wait:true,queued_relocation:true,automatic_relocation:true,automatic_relocation_scope:'first_unaffined_or_affinity_wait_expired',automatic_affinity_rebalance_min_wait_ms:300000,relocation:{completed:2,rejected:0,offers:1,diagnostics:relocationDiagnostics}}},devices,events };
const demoHardwareMachines=workers.map((worker,index)=>{
  const hardware=devices[index].hardware;
  if(index===2)return {id:worker.id,hardware:{...hardware,adapter:'macos-local',temperature_current:{...hardware.temperature_current,thermal_state:0}}};
  const board=[84,80][index];
  return {id:worker.id,hardware:{...hardware,temperature_current:{...hardware.temperature_current,temperatures:[...hardware.temperature_current.temperatures,{sensor:'acpitz0',scope:'board',celsius:board,critical_celsius:104.8,time:now-1000}]},temperature_series:hardware.temperature_series.map((row,j)=>({...row,temperatures:[...row.temperatures,{sensor:'acpitz0',scope:'board',celsius:board+Math.sin(j/3)*2,critical_celsius:104.8,time:row.time}]}))}};
});
snapshot.hardware_machines=demoHardwareMachines;
const demoTemperatureHistory={
  snapshot:(id,{hours=24}={})=>{
    const machine=demoHardwareMachines.find(row=>row.id===id);
    if(!machine)return {schema:1,node:id,status:'empty',hours,points:[],sensors:[]};
    const points=Array.from({length:1440},(_,i)=>{
      const time=Math.floor((now-(1439-i)*60000)/60000)*60000;
      const temperatures=machine.hardware.temperature_current.temperatures.map((row,j)=>({...row,time,celsius:row.celsius+Math.sin((i+j*7)/19)*3}));
      return {time,samples:1,temperatures};
    });
    const sensors=new Map();
    for(const point of points)for(const row of point.temperatures){
      const value=sensors.get(row.sensor)??{sensor:row.sensor,scope:row.scope,critical_celsius:row.critical_celsius??null,last_celsius:null,min_celsius:null,max_celsius:null,points:0};
      value.critical_celsius=row.critical_celsius??value.critical_celsius;value.last_celsius=row.celsius;value.min_celsius=value.min_celsius===null?row.celsius:Math.min(value.min_celsius,row.celsius);value.max_celsius=value.max_celsius===null?row.celsius:Math.max(value.max_celsius,row.celsius);value.points++;sensors.set(row.sensor,value);
    }
    return {schema:1,node:id,status:'ready',hours,bucket_ms:60000,retention_ms:86400000,last_sample_at:now,points:points.filter(point=>point.time>=now-hours*3600000),sensors:[...sensors.values()]};
  }
};
const currentJobs={read:async()=>({schema:1,demo:true,jobs:[

  {request_id:'demo-job-a',title:'Synthetic: repair export',state:'running',machine:'sparkA',waiting_ms:1200,running_ms:60000},
  {request_id:'demo-job-b',title:'Synthetic: background documentation',state:'running',machine:'sparkB',waiting_ms:5000,running_ms:30000},
  {request_id:'demo-job-c',title:'Synthetic: <review> next steps',state:'queued',machine:'sparkA',waiting_ms:45000,running_ms:null},
],jobs_truncated:false})};
const registry=()=>({model:'deepseek-v4-flash',minimum_context:snapshot.gateway.context_length,context_limit_control:true,context_limit_source:'saved',queue_timeout_ms:snapshot.gateway.queue_timeout_ms,conversation_turns:snapshot.gateway.conversation_turns,conversation_turn_idle_ms:2000,conversation_turns_control:true,conversation_turns_source:'saved',queue_timeout_control:true,queue_timeout_source:'saved',workers,recovery,queued_relocation:relocation});
if(agentHold)Object.assign(workers[2],{drained:true,operator_paused:false,holds:[{id:'demo-hold',owner_id:'test-agent',reason:'<DS4 compatibility test>'}]});
if(quarantinedWorker)Object.assign(workers[2],{is_healthy:false,quarantine:{reason:'repeated_inference_failures',at:new Date(now-600000).toISOString()}});
const managementAct=async(action,input)=>{
    if(action==='conversation-turns'){
      if(Object.keys(input).sort().join(',')!=='conversation_turns,expected_conversation_turns'||!Number.isSafeInteger(input.conversation_turns)||input.conversation_turns<1)throw new Error('Invalid conversation turn allowance');
      if(input.expected_conversation_turns!==snapshot.gateway.conversation_turns)throw new Error('Conversation turn allowance changed');
      snapshot.gateway.conversation_turns=input.conversation_turns;
    }else if(action==='queue-timeout'){
      if(Object.keys(input).sort().join(',')!=='expected_queue_timeout_ms,queue_timeout_ms'||!Number.isSafeInteger(input.queue_timeout_ms)||input.queue_timeout_ms<1)throw new Error('Invalid queue allowance');
      if(input.expected_queue_timeout_ms!==snapshot.gateway.queue_timeout_ms)throw new Error('Queue allowance changed');
      snapshot.gateway.queue_timeout_ms=input.queue_timeout_ms;
    }else if(action==='relocate') {
      const offer=relocation.offers[0];
      if(!offer||Object.keys(input).sort().join(',')!=='destination,evidence_id,request_id,source'||['destination','evidence_id','request_id','source'].some(k=>input[k]!==offer[k]))throw new Error('Synthetic handover offer changed');
      relocation.offers=[];relocation.completed++;workers[0].queued=0;workers[2].load=1;
      return {state:'relocated',schema:1,request_id:offer.request_id,source:offer.source,destination:offer.destination,actor:'operator',waiting_ms:offer.waiting_seconds*1000,dispatch_state:'not_dispatched',body_replayed:false,deadline_preserved:true,cache_locality:'unknown'};
    }else if(action==='context') {
      if(input.expected_context_length!==snapshot.gateway.context_length)throw new Error('Pool context changed; refresh before applying');
      if(!Number.isSafeInteger(input.context_length)||input.context_length<=0)throw new Error('Enter a positive whole token count');
      const enabled=workers.filter(w=>!w.drained);
      if(!enabled.length||enabled.some(w=>!w.is_healthy||w.context_length<input.context_length))throw new Error('Enabled servers do not support that context limit');
      snapshot.gateway.context_length=input.context_length;
    } else if(action==='add') {
      const w=workerConfig(input.worker,{registration:true});assertUniqueWorker(workers,w);
      workers.push({...w,is_healthy:true,drained:true,load:0,queued:0,context_length:300000,completed:0,failed:0,assigned_sessions:0});
    } else if(action==='remove') {
      const w=workers.find(w=>w.id===input.id);if(!w||!w.drained||w.load||w.queued||w.holds?.length||w.maintenance_locks?.length)throw new Error('Drain and release holds and maintenance locks before removal');
      workers.splice(workers.indexOf(w),1);
    } else if(action==='lock') {
      const w=workers.find(w=>w.id===input.worker_id);if(!w)throw new Error('Unknown demo worker');
      w.maintenance_locks=[...(w.maintenance_locks??[]),{id:input.request_id,name:input.name,reason:input.reason,created_at:Date.now(),review_at:input.review_after_hours===null?null:Date.now()+input.review_after_hours*3600000,control_channel:'dashboard'}];
      w.drained=true;w.operator_paused=false;
      return {result:{lock_id:w.maintenance_locks.at(-1).id,worker_id:w.id,routing_resumed:false,state:'maintenance_locked'}};
    } else if(action==='unlock') {
      const w=workers.find(candidate=>candidate.maintenance_locks?.some(lock=>lock.id===input.lock_id));if(!w)throw new Error('Unknown demo maintenance lock');
      w.maintenance_locks=w.maintenance_locks.filter(lock=>lock.id!==input.lock_id);w.drained=true;w.operator_paused=true;
      return {result:{lock_id:input.lock_id,worker_id:w.id,routing_resumed:false,state:'maintenance_released_paused'}};
    } else if(['drain','resume'].includes(action)) {
      for(const id of input.workers) {
        const w=workers.find(w=>w.id===id);if(!w)throw new Error('Unknown demo worker');
        if(action==='resume'&&w.holds?.length)throw new Error('Release agent holds first');
        if(action==='resume'&&w.maintenance_locks?.length)throw new Error('Release maintenance locks first');
        // Synthetic verification succeeds; never calls a real model endpoint.
        if(action==='resume'&&w.quarantine){w.quarantine=null;w.is_healthy=true;}
        w.operator_paused=action==='drain';
        w.drained=action==='drain';
        if(w.drained)setTimeout(()=>{w.load=0;w.queued=0;w.last_requested_thinking=w.requested_thinking;w.requested_thinking=null;w.last_request_finished_at=new Date().toISOString();},500);
      }
    } else throw new Error('This screenshot demo does not run recovery. No real services are connected.');
    return registry();
};

return createDashboard(()=>({...snapshot,time:Date.now(),gateway_at:Date.now(),
  performance_lights:performanceHistory.snapshot(Date.now(),workers.map(w=>({id:w.id,backend_epoch:'d'.repeat(64),connected:w.is_healthy,active:!!w.load,decode:{time:Date.now()-1000},prefill:{time:Date.now()-1000}}))),
  devices:workers.map(w=>{
    const d=devices.find(d=>d.id===w.id);if(!d)return new DeviceTelemetry(w.id).snapshot();
    const shift=Date.now()-now;
    return {...d,last_event:d.last_event+shift,decode:{...d.decode,time:d.decode.time+shift},prefill:{...d.prefill,time:d.prefill.time+shift},series:d.series.map(row=>({...row,time:row.time+shift}))};
  }),
  cache_continuity:{...snapshot.cache_continuity,checked_at:Date.now()},
  gateway:{...snapshot.gateway,total:workers.length,healthy:workers.filter(w=>w.is_healthy).length,available:workers.filter(w=>w.is_healthy&&!w.drained).length,active:workers.filter(w=>w.load).length,queued:workers.reduce((a,w)=>a+w.queued,0)}}),{
  // The dashboard takes a single options object. This demo used to pass its
  // handlers positionally, which silently stopped matching once the signature
  // changed: the management object landed on assetsDirectory, so the worker
  // registry answered {enabled:false} and every control route fell through to
  // 404/410. mediaTools carries the synthetic media panel; the custom Genie chat
  // API was removed from the dashboard, so no console is registered.
  mediaTools: {
  media:async()=>({jobs:mediaDemo?[{id:'00000000-0000-4000-8000-000000000002',kind:'video',state:'running',execution:{worker_id:'sparkA',operation_id:'00000000-0000-4000-8000-000000000001',active_job_id:'00000000-0000-4000-8000-000000000002',phase:'generating',native_progress:{connected:true,at:Date.now()-4000,node:'9',node_type:'KSampler',value:12,max:20},started_at:new Date(Date.now()-660000).toISOString(),changed_at:new Date(Date.now()-180000).toISOString(),heartbeat_at:new Date(Date.now()-2000).toISOString(),batch_index:2,batch_size:3}}]:[]}),
  read:async()=>registry(),
  act:managementAct,
  },
  management: {read:async()=>registry(), act:managementAct},
  temperatureHistory:demoTemperatureHistory,
  ringMediaPlan:({ringId,engineId})=>({schema:1,read_only:true,execution:'plan_only',ok:false,ring_id:ringId,from:'recipe',to:'media',blocked_by:['media_engine'],guards:[{id:'media_engine',ok:false,detail:`Synthetic demo: ${engineId} has no ring media target.`}],phases:[],note:'Synthetic demo; no ring is switched.'}),
  // Synthetic observed handovers, so the demo shows a populated panel without a
  // real dataset behind it. Marked demo so no one reads it as live evidence.
  requestHistory:()=>({demo:true,source:'observed_applied_relocations',counterfactual:'unknown',
    total:2,dispatched:2,completed:1,excluded:0,pending:1,
    rows:[{source:'sparkA',destination:'mac-ultra',actor:'operator',at:Date.now()-180000,waiting_before_move_ms:84000,
      post_move_wait_ms:1800,service_ms:null,service_state:'pending',cached_fraction:null},
      {source:'sparkB',destination:'sparkA',actor:'operator',at:Date.now()-600000,waiting_before_move_ms:41000,
      post_move_wait_ms:900,service_ms:15300,service_state:'complete',cached_fraction:0.42}],
    rejected_events:0,evicted_records:0,fleet_speed:{status:'ready',partial_history:false},
    note:'Synthetic demonstration rows. No real dataset is connected.'}),
  currentJobs,
  memory,
});
}
if(isMain(import.meta.url)) {
const server=createDemoServer();
server.listen(Number(process.env.DEMO_PORT??30011),'127.0.0.1',()=>console.log(`Demo only: http://127.0.0.1:${server.address().port}`));
const close = () => { server.closeAllConnections(); server.close(); };
process.on('SIGINT',close); process.on('SIGTERM',close);
}
