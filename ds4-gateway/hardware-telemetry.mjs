// Optional, low-rate and read-only hardware observations. Adapters emit one
// allowlisted numeric schema; paths, SSH aliases, commands and raw output never
// enter dashboard snapshots or metric rows.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {sampleMacHardware} from './macos-hardware.mjs';

const ID=/^[a-zA-Z0-9][\w-]{0,63}$/,SSH=/^[a-zA-Z0-9][\w.@-]{0,252}$/;
const MAX_LINE=4096,MAX_READ=256*1024,HISTORY_MS=15*60000,MAX_SAMPLES=180;
const ADAPTERS=new Set(['nvidia-linux','jsonl-file','macos-local']);
const MEMORY_SCOPES=new Set(['host','host_unified']);
const ACTIVITY_SCOPES=new Set(['gpu_kernel_time','accelerator']);
const POWER_SCOPES=new Set(['compute_module','system','gpu_only']);
const CLOCK_SCOPES=new Set(['sm','accelerator']);
const DISK_SCOPES=new Set(['root']);
const TEMPERATURE_SENSORS={smc_tf14:'gpu',smc_tf04:'cpu',nvidia_gpu:'gpu',cpu_package:'cpu',gpu:'gpu',ambient:'ambient',board:'board'};
const ACPI_SENSOR=/^acpitz\d+$/;
const temperatureScope=sensor=>Object.hasOwn(TEMPERATURE_SENSORS,sensor??'')?TEMPERATURE_SENSORS[sensor]:ACPI_SENSOR.test(String(sensor??''))?'board':null;

// This command is a source constant: configuration can choose the adapter and
// sample interval, but can never inject a command or SSH option. Spark's unified
// memory is read from /proc; nvidia-smi framebuffer memory is deliberately not
// used. Module power is accepted only when the driver exposes that exact field.
export function nvidiaLinuxCommand(intervalMs){
  const seconds=intervalMs/1000;
  if(!Number.isInteger(seconds)||seconds<10||seconds>60)throw new Error('Hardware interval must be whole seconds from 10–60');
  return `while :; do mem=$(awk '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}END{printf "%s,%s",t,a}' /proc/meminfo); gpu=$(timeout 3s nvidia-smi --query-gpu=module.power.draw.instant,power.draw,utilization.gpu,clocks.current.sm --format=csv,noheader,nounits -i 0 2>/dev/null | head -n 1 | tr -d ' '); case "$gpu" in *,*,*,*) ;; *) gpu=",$(timeout 3s nvidia-smi --query-gpu=power.draw,utilization.gpu,clocks.current.sm --format=csv,noheader,nounits -i 0 2>/dev/null | head -n 1 | tr -d ' ')" ;; esac; disk=$(df -Pk / 2>/dev/null | awk 'NR==2{printf "%s,%s",$2,$4}'); printf 'DSG_HW_V3|%s|%s|%s\\n' "$mem" "$gpu" "$disk"; sleep ${seconds}; done`;
}

export function nvidiaThermalCommand(intervalMs=60000){
  if(intervalMs!==60000)throw new Error('Thermal observer cadence is 60 seconds');
  return "while :; do thermal=$(timeout 3s nvidia-smi --query-gpu=temperature.gpu,clocks_event_reasons.hw_thermal_slowdown,clocks_event_reasons.sw_thermal_slowdown --format=csv,noheader,nounits -i 0 2>/dev/null | head -n 1); zones=$(for z in /sys/class/thermal/thermal_zone*; do [ -r \"$z/temp\" ] || continue; type=$(cat \"$z/type\" 2>/dev/null); [ \"$type\" = acpitz ] || continue; critical=$(cat \"$z/trip_point_0_temp\" 2>/dev/null); printf '%s:%s:%s,' \"${z##*thermal_zone}\" \"$(cat \"$z/temp\" 2>/dev/null)\" \"$critical\"; done); printf 'DSG_THERMAL_V2|%s|%s\\n' \"$thermal\" \"$zones\"; sleep 60; done";
}

const finite=(value,min,max)=>{
  if(value===null||value===undefined||typeof value==='string'&&!value.trim())return null;
  const number=typeof value==='number'?value:Number(String(value??'').trim());
  return Number.isFinite(number)&&number>=min&&number<=max?number:null;
};
const sampleShape=(raw,time=Date.now())=>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const at=finite(raw.time??time,1,Number.MAX_SAFE_INTEGER);if(at===null||at>time+5000)return null;
  const memoryTotal=finite(raw.memory_total_bytes,1,2**60),memoryUsed=finite(raw.memory_used_bytes,0,2**60);
  const diskTotal=finite(raw.disk_total_bytes,1,2**60),diskFree=finite(raw.disk_free_bytes,0,2**60);
  const activity=finite(raw.accelerator_activity_pct,0,100),power=finite(raw.power_watts,0,5000),clock=finite(raw.clock_mhz,0,100000);
  const sample={time:at};
  if(memoryTotal!==null&&memoryUsed!==null&&memoryUsed<=memoryTotal&&MEMORY_SCOPES.has(raw.memory_scope))Object.assign(sample,{memory_used_bytes:memoryUsed,memory_total_bytes:memoryTotal,memory_scope:raw.memory_scope});
  if(diskTotal!==null&&diskFree!==null&&diskFree<=diskTotal&&DISK_SCOPES.has(raw.disk_scope))Object.assign(sample,{disk_free_bytes:diskFree,disk_total_bytes:diskTotal,disk_scope:raw.disk_scope});
  if(activity!==null&&ACTIVITY_SCOPES.has(raw.accelerator_scope))Object.assign(sample,{accelerator_activity_pct:activity,accelerator_scope:raw.accelerator_scope});
  if(power!==null&&POWER_SCOPES.has(raw.power_scope))Object.assign(sample,{power_watts:power,power_scope:raw.power_scope});
  if(sample.power_watts!==undefined&&raw.power_sensor==='smc_pstr'&&raw.power_scope==='system')sample.power_sensor='smc_pstr';
  if(clock!==null&&CLOCK_SCOPES.has(raw.clock_scope))Object.assign(sample,{clock_mhz:clock,clock_scope:raw.clock_scope});
  if(Array.isArray(raw.temperatures)&&raw.temperatures.length<=8){
    const seen=new Set(),temperatures=[];
    for(const row of raw.temperatures){
      if(!row||typeof row!=='object')continue;
      const scope=temperatureScope(row.sensor),celsius=finite(row?.celsius,-50,150),critical=finite(row?.critical_celsius,-50,200),measured=finite(row?.time??at,1,at);
      if(scope===null||row.scope!==scope||celsius===null||measured===null||seen.has(row.sensor))continue;
      seen.add(row.sensor);temperatures.push({sensor:row.sensor,scope:row.scope,celsius,...(critical!==null&&critical>celsius?{critical_celsius:critical}:{}),time:measured});
    }
    if(temperatures.length)sample.temperatures=temperatures;
  }
  // macOS's own thermal verdict (0 nominal – 3 critical) rides along with the
  // SMC sample so the UI can colour the Mac by Apple's verdict, not a guess.
  if(Number.isInteger(raw.thermal_state)&&raw.thermal_state>=0&&raw.thermal_state<=3)sample.thermal_state=raw.thermal_state;
  if(typeof raw.thermal_throttling==='boolean'&&raw.thermal_sensor==='nvidia_gpu')Object.assign(sample,{thermal_throttling:raw.thermal_throttling,thermal_sensor:'nvidia_gpu'});
  return Object.keys(sample).length>1?sample:null;
};

export function parseNvidiaThermal(line,time=Date.now()){
  if(typeof line!=='string'||line.length>MAX_LINE)return null;
  const [tag,values,zones,...extra]=line.trim().split('|');if(!['DSG_THERMAL_V1','DSG_THERMAL_V2'].includes(tag)||extra.length)return null;
  const fields=(values??'').split(',').map(value=>value.trim()),sample={time};
  if(fields.length===3){
    const [temperature,hardware,software]=fields,celsius=finite(temperature,-50,150);
    if(celsius!==null)sample.temperatures=[{sensor:'nvidia_gpu',scope:'gpu',celsius,time}];
    if([hardware,software].every(value=>['Active','Not Active'].includes(value)))Object.assign(sample,{thermal_throttling:hardware==='Active'||software==='Active',thermal_sensor:'nvidia_gpu'});
  }
  if(tag==='DSG_THERMAL_V2'&&zones){
    const temperatures=sample.temperatures??[];
    for(const entry of zones.split(',').filter(Boolean)){
      const [index,raw,criticalRaw]=entry.split(':'),zone=Number(index),milli=finite(raw,0,150000),criticalMilli=criticalRaw?finite(criticalRaw,0,200000):null;
      if(!Number.isInteger(zone)||zone<0||milli===null)continue;
      const sensor=`acpitz${zone}`;
      if(temperatures.some(row=>row.sensor===sensor))continue;
      temperatures.push({sensor,scope:'board',celsius:milli/1000,...(criticalMilli!==null&&criticalMilli>milli?{critical_celsius:criticalMilli/1000}:{}),time});
    }
    if(temperatures.length)sample.temperatures=temperatures.slice(0,8);
  }
  return sampleShape(sample,time);
}

export function parseNvidiaLinux(line,time=Date.now()){
  if(typeof line!=='string'||line.length>MAX_LINE)return null;
  const [tag,memory,gpu,...extra]=line.trim().split('|');
  if(!['DSG_HW_V1','DSG_HW_V2','DSG_HW_V3'].includes(tag))return null;
  if(tag!=='DSG_HW_V3'&&extra.length)return null;
  if(tag==='DSG_HW_V3'&&extra.length>1)return null;
  const fields=(gpu??'').split(','),gpuWatts=['DSG_HW_V2','DSG_HW_V3'].includes(tag)?fields.splice(1,1)[0]:null;
  const [totalKiB,availableKiB,...memoryExtra]=(memory??'').split(','),[watts,activity,clock,...gpuExtra]=fields;
  if(memoryExtra.length||gpuExtra.length)return null;
  const total=finite(totalKiB,1,2**50),available=finite(availableKiB,0,2**50),raw={time};
  if(total!==null&&available!==null&&available<=total)Object.assign(raw,{memory_used_bytes:(total-available)*1024,memory_total_bytes:total*1024,memory_scope:'host_unified'});
  if(tag==='DSG_HW_V3'&&extra[0]){
    const [diskTotalKiB,diskFreeKiB,...diskExtra]=extra[0].split(',');
    if(diskExtra.length)return null;
    const dTotal=finite(diskTotalKiB,1,2**50),dFree=finite(diskFreeKiB,0,2**50);
    if(dTotal!==null&&dFree!==null&&dFree<=dTotal)Object.assign(raw,{disk_total_bytes:dTotal*1024,disk_free_bytes:dFree*1024,disk_scope:'root'});
  }
  if(finite(activity,0,100)!==null)Object.assign(raw,{accelerator_activity_pct:Number(activity),accelerator_scope:'gpu_kernel_time'});
  if(finite(watts,0,5000)!==null)Object.assign(raw,{power_watts:Number(watts),power_scope:'compute_module'});
  else if(finite(gpuWatts,0,5000)!==null)Object.assign(raw,{power_watts:Number(gpuWatts),power_scope:'gpu_only'});
  if(finite(clock,0,100000)!==null)Object.assign(raw,{clock_mhz:Number(clock),clock_scope:'sm'});
  return sampleShape(raw,time);
}

export function hardwareTelemetryConfig(raw={}){
  if(raw==null||raw===false)return {enabled:false,interval_ms:10000,clock_ceiling_mhz:null,workers:new Map()};
  if(typeof raw!=='object'||Array.isArray(raw))throw new Error('hardware_telemetry must be an object or false');
  if(raw.enabled!==true)return {enabled:false,interval_ms:10000,clock_ceiling_mhz:null,workers:new Map()};
  if(Object.keys(raw).some(key=>!['enabled','interval_ms','clock_ceiling_mhz','workers'].includes(key)))throw new Error('Unsupported hardware_telemetry setting');
  const interval=raw.interval_ms??10000;
  if(!Number.isInteger(interval)||interval%1000||interval<10000||interval>60000)throw new Error('hardware_telemetry.interval_ms must be whole seconds from 10000–60000');
  // An operator-declared reference for the intended SM clock ceiling. It is only
  // ever compared against a measured clock for display; it never caps or commands
  // a GPU, and it is absent unless the operator sets it.
  const ceiling=raw.clock_ceiling_mhz??null;
  if(ceiling!==null&&(!Number.isInteger(ceiling)||ceiling<100||ceiling>100000))throw new Error('hardware_telemetry.clock_ceiling_mhz must be an integer 100–100000');
  if(!raw.workers||typeof raw.workers!=='object'||Array.isArray(raw.workers))throw new Error('hardware_telemetry.workers must be an object');
  const workers=new Map();
  for(const [id,value] of Object.entries(raw.workers)){
    if(!ID.test(id)||!value||typeof value!=='object'||Array.isArray(value)||!ADAPTERS.has(value.adapter))throw new Error('Invalid hardware telemetry worker');
    const allowed=value.adapter==='jsonl-file'?['adapter','path']:['adapter','ssh'];
    if(Object.keys(value).some(key=>!allowed.includes(key)))throw new Error('Unsupported hardware telemetry worker setting');
    if(value.ssh!==undefined&&(typeof value.ssh!=='string'||!SSH.test(value.ssh)||value.ssh.startsWith('-')))throw new Error('Invalid hardware telemetry SSH alias');
    if(value.adapter==='jsonl-file'&&(typeof value.path!=='string'||!path.isAbsolute(value.path)||value.path.length>4096||value.path.includes('\0')))throw new Error('jsonl-file hardware telemetry requires an absolute local path');
    workers.set(id,Object.freeze({...value}));
  }
  return {enabled:true,interval_ms:interval,clock_ceiling_mhz:ceiling,workers};
}

// Physical machines are observed as independent read-only sensors. These are the
// hardware_telemetry entries that carry their own SSH alias, which is what lets a
// machine that serves no route by itself still report temperature and clock.
export function physicalMachineIds(raw={}){
  const config=hardwareTelemetryConfig(raw);
  // A machine is physical when it can be observed on its own: an entry carrying
  // its own SSH alias, or a macos-local sample of this very host. Worker-keyed
  // entries without either depend on a live registration and are not independent.
  return [...config.workers].filter(([,value])=>!!value.ssh||value.adapter==='macos-local').map(([id])=>id);
}

export class MacSource{
  constructor(accept,status,{sample=sampleMacHardware}={}){Object.assign(this,{accept,status,sample});this.pending=null;this.closed=false;}
  poll(){if(this.closed||this.pending)return;const controller=new AbortController();this.pending=controller;
    Promise.resolve().then(()=>this.sample({signal:controller.signal})).then(row=>{if(!this.closed){this.accept(row);this.status('connected',null);}},()=>{if(!this.closed)this.status('disconnected','macos_local_unavailable');}).finally(()=>{if(this.pending===controller)this.pending=null;});
  }
  close(){this.closed=true;this.pending?.abort();}
}

class FileSource{
  constructor(file,accept){this.file=file;this.accept=accept;this.identity=null;this.offset=0;this.fragment='';this.skipping=false;}
  poll(now){let fd;
    try{
      const before=fs.lstatSync(this.file);if(!before.isFile()||before.isSymbolicLink())throw new Error();
      fd=fs.openSync(this.file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);const stat=fs.fstatSync(fd);if(!stat.isFile())throw new Error();
      const identity=`${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      if(identity!==this.identity||stat.size<this.offset){this.identity=identity;this.offset=Math.max(0,stat.size-MAX_READ);this.fragment='';this.skipping=this.offset>0;}
      const length=Math.min(MAX_READ,Math.max(0,stat.size-this.offset)),buffer=Buffer.alloc(length),read=length?fs.readSync(fd,buffer,0,length,this.offset):0;this.offset+=read;
      const lines=(this.fragment+buffer.subarray(0,read).toString('utf8')).split('\n');this.fragment=lines.pop();
      for(const line of lines){if(this.skipping){this.skipping=false;continue;}if(Buffer.byteLength(line)>MAX_LINE)continue;try{const raw=JSON.parse(line),sample=sampleShape(raw,now);if(sample)this.accept(sample);}catch{/* Unrecognized producer rows cannot enter metrics. */}}
      if(Buffer.byteLength(this.fragment)>MAX_LINE){this.fragment='';this.skipping=true;}return {state:'connected',reason:null};
    }catch{return {state:'disconnected',reason:'adapter_unavailable'};}finally{if(fd!==undefined)fs.closeSync(fd);}
  }
  close(){}
}

class NvidiaSource{
  constructor(ssh,interval,accept,status,{spawnImpl=spawn,setTimer=setTimeout,clearTimer=clearTimeout,now=Date.now,command=nvidiaLinuxCommand,parse=parseNvidiaLinux}={}){
    Object.assign(this,{ssh,interval,accept,status,spawnImpl,setTimer,clearTimer,now,command,parse});this.child=null;this.retry=null;this.watchdog=null;this.closed=false;this.buffer='';this.bad=0;this.pendingReason=null;
  }
  start(){if(this.closed||this.child||this.retry)return;this.status('connecting',null);let child;try{child=this.spawnImpl('/usr/bin/ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2',this.ssh,this.command(this.interval)],{stdio:['ignore','pipe','ignore']});}catch{this.status('disconnected','adapter_spawn_failed');this.retry=this.setTimer(()=>{this.retry=null;this.start();},10000);return;}this.child=child;child.stdout.setEncoding('utf8');this.arm();
    child.stdout.on('data',data=>this.data(data));child.on('error',()=>this.finish('adapter_spawn_failed'));child.on('close',()=>this.finish(this.pendingReason??'adapter_unavailable'));
  }
  arm(){if(this.watchdog)this.clearTimer(this.watchdog);this.watchdog=this.setTimer(()=>{this.watchdog=null;this.pendingReason='adapter_timeout';this.status('disconnected',this.pendingReason);this.child?.kill();},Math.max(35000,this.interval*3+5000));}
  data(data){this.buffer+=data;if(Buffer.byteLength(this.buffer)>MAX_LINE*4){this.pendingReason='adapter_output_limit';this.status('disconnected',this.pendingReason);this.child?.kill();return;}let end;
    while((end=this.buffer.indexOf('\n'))>=0){const line=this.buffer.slice(0,end).replace(/\r$/,'');this.buffer=this.buffer.slice(end+1);const sample=this.parse(line,this.now());if(sample){this.bad=0;this.pendingReason=null;this.accept(sample);this.status('connected',null);this.arm();}else if(++this.bad>=3){this.pendingReason='adapter_invalid_output';this.status('disconnected',this.pendingReason);this.child?.kill();return;}}
  }
  finish(reason){if(!this.child)return;this.child=null;this.buffer='';this.pendingReason=null;if(this.watchdog){this.clearTimer(this.watchdog);this.watchdog=null;}if(this.closed)return;this.status('disconnected',reason);if(!this.retry)this.retry=this.setTimer(()=>{this.retry=null;this.start();},10000);}
  close(){this.closed=true;if(this.retry)this.clearTimer(this.retry);if(this.watchdog)this.clearTimer(this.watchdog);this.retry=this.watchdog=null;this.child?.kill();this.child=null;}
}

export class HardwareTelemetry{
  constructor(raw,save=()=>{},options={}){
    this.config=hardwareTelemetryConfig(raw);this.save=save;this.options=options;this.sources=new Map();this.states=new Map();this.sequence=0;this.nextPoll=0;
    for(const [id,config] of this.config.workers)this.states.set(id,{configured:true,adapter:config.adapter,state:'waiting',reason:null,last_sample_at:null,current:null,series:[],temperature_at:null,temperature_state:'waiting',temperature_reason:null,temperature_current:null,temperature_series:[],rejected:0});
  }
  status(id,state,reason=null){const value=this.states.get(id);if(value){value.state=state;value.reason=reason;}}
  accept(id,sample){const value=this.states.get(id),safe=sampleShape(sample,this.options.now?.()??Date.now());if(!value||!safe){if(value)value.rejected++;return;}
    const thermalOnly=Object.keys(safe).every(key=>['time','temperatures','thermal_throttling','thermal_sensor','thermal_state'].includes(key));
    const previous=thermalOnly?value.temperature_at:value.last_sample_at;
    if(previous!==null&&safe.time<=previous){value.rejected++;return;}
    const row={sample_id:createHash('sha256').update(`dsg-hardware-v1\0${id}\0${safe.time}\0${this.sequence++}\0${JSON.stringify(safe)}`).digest('hex'),observed_at:this.options.now?.()??Date.now(),node:id,kind:'hardware',...safe};
    if(!thermalOnly){value.current=safe;value.last_sample_at=safe.time;value.series.push(safe);value.series=value.series.filter(item=>safe.time-item.time<HISTORY_MS).slice(-MAX_SAMPLES);value.state='connected';value.reason=null;}
    if((safe.temperatures||typeof safe.thermal_throttling==='boolean')&&(value.temperature_at===null||safe.time>value.temperature_at)){
      const thermal={time:safe.time,...(safe.temperatures?{temperatures:safe.temperatures}:{}),...(typeof safe.thermal_throttling==='boolean'?{thermal_throttling:safe.thermal_throttling,thermal_sensor:safe.thermal_sensor}:{}),...(safe.thermal_state!==undefined?{thermal_state:safe.thermal_state}:{})};
      value.temperature_at=safe.time;value.temperature_current=thermal;value.temperature_state='connected';value.temperature_reason=null;
      value.temperature_series.push(thermal);value.temperature_series=value.temperature_series.filter(item=>safe.time-item.time<HISTORY_MS).slice(-MAX_SAMPLES);
    }
    this.save(row);
  }
  sync(definitions=[],workers=[]){if(!this.config.enabled)return;const active=new Set(workers.map(worker=>worker.id)),nodes=new Map(definitions.map(node=>[node.id,node]));
    for(const [id,config] of this.config.workers){const ssh=config.ssh??nodes.get(id)?.ssh;const signature=['nvidia-linux','macos-local'].includes(config.adapter)?`${config.adapter}:${ssh??''}`:`${config.adapter}:${config.path}`;const existing=this.sources.get(id);
      // A worker registered in the gateway is observed when it exposes an SSH
      // alias. A machine that is NOT a gateway worker is observed only when its
      // hardware_telemetry entry carries its own alias, so physical machines that
      // serve no route directly (idle ring members, the other half of a pair) can
      // still report temperature and clock read-only.
      // An SSH-keyed entry observes its machine regardless of gateway
      // registration; macos-local samples this host and needs neither. Only
      // worker-keyed entries without their own transport depend on a live
      // registration and are released when it disappears.
      if(!active.has(id)&&!ssh&&config.adapter!=='macos-local'){existing?.source.close();existing?.thermal?.close();this.sources.delete(id);this.status(id,'waiting','worker_not_registered');continue;}
      if(existing?.signature===signature)continue;existing?.source.close();existing?.thermal?.close();this.sources.delete(id);
      if(config.adapter==='nvidia-linux'){
        if(!SSH.test(ssh??'')||ssh.startsWith('-')){this.status(id,'disconnected','management_transport_unavailable');continue;}
        const source=new NvidiaSource(ssh,this.config.interval_ms,sample=>this.accept(id,sample),(state,reason)=>this.status(id,state,reason),this.options);
        const thermal=new NvidiaSource(ssh,60000,sample=>this.accept(id,sample),(state,reason)=>{const value=this.states.get(id);if(value){value.temperature_state=state;value.temperature_reason=reason;}},{...this.options,command:nvidiaThermalCommand,parse:parseNvidiaThermal});
        this.sources.set(id,{signature,source,thermal,adapter:config.adapter});source.start();thermal.start();
      }else if(config.adapter==='macos-local'){
        if(ssh){this.status(id,'disconnected','local_adapter_remote_worker');continue;}
        this.sources.set(id,{signature,source:new MacSource(sample=>this.accept(id,sample),(state,reason)=>this.status(id,state,reason)),adapter:config.adapter});
      }
      else this.sources.set(id,{signature,source:new FileSource(config.path,sample=>this.accept(id,sample)),adapter:config.adapter});
    }
  }
  poll(now=this.options.now?.()??Date.now()){if(!this.config.enabled||now<this.nextPoll)return;this.nextPoll=now+this.config.interval_ms;
    for(const [id,{source,adapter}] of this.sources)if(adapter==='macos-local')source.poll();else if(adapter==='jsonl-file'){const result=source.poll(now);if(result.state!=='connected')this.status(id,result.state,result.reason);}
  }
  snapshot(id,now=this.options.now?.()??Date.now()){
    const value=this.states.get(id);if(!value)return {schema:1,configured:false,state:'not_configured',reason:null,last_sample_at:null,current:null,series:[]};
    const stale=value.last_sample_at!==null&&now-value.last_sample_at>Math.max(60000,this.config.interval_ms*4);
    const temperatureStale=value.temperature_at!==null&&now-value.temperature_at>120000;
    return {schema:1,configured:true,adapter:value.adapter,state:stale?'stale':value.state,reason:stale?'sample_stale':value.reason,last_sample_at:value.last_sample_at,current:value.current,series:value.series.filter(sample=>now-sample.time<HISTORY_MS),rejected:value.rejected,
      temperature_state:temperatureStale?'stale':value.temperature_state,temperature_reason:temperatureStale?'sample_stale':value.temperature_reason,temperature_at:value.temperature_at,temperature_current:value.temperature_current,temperature_series:value.temperature_series.filter(sample=>now-sample.time<HISTORY_MS)};
  }
  close(){for(const {source,thermal} of this.sources.values()){source.close();thermal?.close();}this.sources.clear();}
}
