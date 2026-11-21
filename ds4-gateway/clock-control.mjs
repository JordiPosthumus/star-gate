// Operator-initiated GPU clock ceiling for enrolled DGX Spark machines.
//
// NVIDIA exposes no getter for the locked-clock range: nvidia-smi -lgc sets a
// ceiling in driver state, -rgc clears it, and a reboot or driver reload clears
// it silently. Star Gate therefore treats its own echo-confirmed record as the
// only cap evidence and the measured SM clock as the only enforcement evidence.
// Commands are fixed strings built from a validated integer; configuration can
// choose an enrolled SSH alias and a numeric range, never command text.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';

const ID=/^[a-zA-Z0-9][\w-]{0,63}$/,SSH=/^[a-zA-Z0-9][\w.@-]{0,252}$/;
const ACTION=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const DEFAULT_TIMEOUT_MS=8000,MAX_HISTORY=24;
const MIN_CAP_MHZ=300,MAX_CAP_MHZ=3000;

export function clockControlConfig(raw={}){
  if(raw==null||raw===false)return {enabled:false,min_mhz:MIN_CAP_MHZ,max_mhz:2600,cooldown_seconds:60,timeout_ms:DEFAULT_TIMEOUT_MS,workers:new Map()};
  if(typeof raw!=='object'||Array.isArray(raw))throw new Error('clock_control must be an object or false');
  if(raw.enabled!==true)return {enabled:false,min_mhz:MIN_CAP_MHZ,max_mhz:2600,cooldown_seconds:60,timeout_ms:DEFAULT_TIMEOUT_MS,workers:new Map()};
  const allowed=['enabled','workers','min_mhz','max_mhz','cooldown_seconds','timeout_ms'];
  if(Object.keys(raw).some(key=>!allowed.includes(key)))throw new Error('Unsupported clock_control setting');
  const min=raw.min_mhz??MIN_CAP_MHZ,max=raw.max_mhz??2600,cooldown=raw.cooldown_seconds??60,timeout=raw.timeout_ms??DEFAULT_TIMEOUT_MS;
  if(!Number.isInteger(min)||min<MIN_CAP_MHZ||min>MAX_CAP_MHZ)throw new Error(`clock_control.min_mhz must be ${MIN_CAP_MHZ}–${MAX_CAP_MHZ}`);
  if(!Number.isInteger(max)||max<min||max>MAX_CAP_MHZ)throw new Error(`clock_control.max_mhz must be ${min}–${MAX_CAP_MHZ}`);
  if(!Number.isInteger(cooldown)||cooldown<10||cooldown>3600)throw new Error('clock_control.cooldown_seconds must be 10–3600');
  if(!Number.isInteger(timeout)||timeout<1000||timeout>30000)throw new Error('clock_control.timeout_ms must be 1000–30000');
  if(!raw.workers||typeof raw.workers!=='object'||Array.isArray(raw.workers))throw new Error('clock_control.workers must map enrolled machine ids to {ssh, max_mhz}');
  const workers=new Map();
  for(const [worker,value] of Object.entries(raw.workers)){
    if(!ID.test(worker))throw new Error('clock_control.workers keys must be machine ids');
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['ssh','max_mhz'].includes(key)))throw new Error(`clock_control.workers.${worker} must be {ssh, max_mhz}`);
    if(typeof value.ssh!=='string'||!SSH.test(value.ssh)||value.ssh.startsWith('-'))throw new Error(`clock_control.workers.${worker}.ssh must be a safe SSH alias`);
    const workerMax=value.max_mhz??max;
    if(!Number.isInteger(workerMax)||workerMax<min||workerMax>MAX_CAP_MHZ)throw new Error(`clock_control.workers.${worker}.max_mhz must be ${min}–${MAX_CAP_MHZ}`);
    workers.set(worker,{ssh:value.ssh,max_mhz:workerMax});
  }
  if(!workers.size)throw new Error('clock_control.workers must enroll at least one machine');
  return {enabled:true,min_mhz:min,max_mhz:max,cooldown_seconds:cooldown,timeout_ms:timeout,workers};
}

// A reset is the only safe revert; a non-zero floor is deliberately impossible.
export function clockCommand(capMhz){
  if(capMhz===null)return 'sudo -n /usr/bin/nvidia-smi -rgc -i 0';
  if(!Number.isSafeInteger(capMhz)||capMhz<MIN_CAP_MHZ||capMhz>MAX_CAP_MHZ)throw new Error(`Clock cap must be a whole number ${MIN_CAP_MHZ}–${MAX_CAP_MHZ} MHz`);
  return `sudo -n /usr/bin/nvidia-smi -lgc 0,${capMhz} -i 0`;
}

export function clockReason(result){
  const text=`${result?.stderr??''}\n${result?.stdout??''}`;
  if(result?.timedOut)return 'timeout';
  if(/a password is required|a terminal is required|sorry, a password|is not allowed to execute/i.test(text))return 'sudo_required';
  if(/NO_PERMISSION|Insufficient Permissions|Permission denied/i.test(text))return 'permission_denied';
  if(/not supported|unsupported|Invalid argument|Unknown option/i.test(text))return 'driver_rejected';
  return 'failed';
}

export function sshCommandRunner({spawnProcess=spawn}={}){
  return (alias,command,timeoutMs)=>new Promise(resolve=>{
    let settled=false,stdout='',stderr='',timedOut=false;
    const child=spawnProcess('/usr/bin/ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ServerAliveInterval=10','-o','ServerAliveCountMax=2',alias,command],{stdio:['ignore','pipe','pipe'],windowsHide:true});
    const finish=code=>{
      if(settled)return;settled=true;clearTimeout(timer);
      resolve({code,timedOut,stdout:stdout.slice(-4000),stderr:stderr.slice(-4000)});
    };
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGTERM');},timeoutMs);
    child.stdout?.setEncoding('utf8');child.stderr?.setEncoding('utf8');
    child.stdout?.on('data',chunk=>{stdout+=chunk;});
    child.stderr?.on('data',chunk=>{stderr+=chunk;});
    child.once('error',error=>{stderr+=error.message;finish(null);});
    child.once('close',code=>finish(code));
  });
}

export class ClockControl {
  constructor({config,execute,directory=null,now=Date.now,historyLimit=MAX_HISTORY}={}){
    if(!config?.enabled)throw new Error('Clock control is not enabled');
    if(typeof execute!=='function')throw new Error('Clock control needs an SSH command runner');
    Object.assign(this,{config,execute,directory,now,historyLimit});
    this.machines=new Map([...config.workers].map(([id,row])=>[id,{
      max_mhz:row.max_mhz,pending:false,desired_cap_mhz:null,applied_cap_mhz:null,applied_at:null,
      state:'never_applied',last_error:null,last_attempt_at:null,
    }]));
    this.receipts=[];
    if(directory)this.load();
  }
  load(){
    try{fs.mkdirSync(this.directory,{recursive:true,mode:0o700});}catch{return;}
    let names=[];
    try{names=fs.readdirSync(this.directory);}catch{return;}
    const saved=[];
    for(const name of names){
      if(!/^[a-f0-9-]{36}\.json$/.test(name))continue;
      try{
        const file=path.join(this.directory,name),stat=fs.lstatSync(file);
        if(!stat.isFile()||stat.isSymbolicLink())continue;
        const value=JSON.parse(fs.readFileSync(file,'utf8'));
        if(!ACTION.test(value?.action_id??'')||value.action_id+'.json'!==name||!this.machines.has(value.worker)||!['set','reset'].includes(value.action))continue;
        saved.push(value);
      }catch{/* An unreadable receipt is not evidence; keep going. */}
    }
    // finished_at is an ISO string, so subtracting it yields NaN and leaves the
    // array in readdir order — the restore then takes an arbitrary historical
    // receipt per machine, reporting a cap that a newer receipt superseded.
    saved.sort((a,b)=>(Date.parse(b.finished_at??'')||0)-(Date.parse(a.finished_at??'')||0));
    this.receipts=saved.slice(0,this.historyLimit);
    // The driver state survives a DSG restart but not a reboot or reload.
    // Restore one echo-confirmed record per machine; a failed attempt does not
    // erase the cap that was already applied, so it is surfaced separately.
    const restored=new Set();
    for(const value of saved){
      if(restored.has(value.worker)||!['applied','reset'].includes(value.state))continue;
      restored.add(value.worker);
      const machine=this.machines.get(value.worker);
      machine.applied_cap_mhz=value.state==='reset'?null:value.applied_cap_mhz??null;
      machine.applied_at=value.finished_at??null;
      machine.state=value.state;
    }
    const attempted=new Set();
    for(const value of saved){
      if(attempted.has(value.worker))continue;
      attempted.add(value.worker);
      const machine=this.machines.get(value.worker);
      machine.last_attempt_at=Date.parse(value.finished_at??'')||null;
      if(!['applied','reset'].includes(value.state))machine.last_error=value.reason??value.state;
    }
  }
  save(value){
    if(!this.directory)return;
    try{
      const file=path.join(this.directory,value.action_id+'.json'),temp=`${file}.${randomUUID()}.tmp`;
      fs.writeFileSync(temp,JSON.stringify(value)+'\n',{mode:0o600,flag:'wx'});
      fs.renameSync(temp,file);
    }catch{/* The live record still answers; only persistence failed. */}
  }
  snapshot(){
    return {
      enabled:true,min_mhz:this.config.min_mhz,max_mhz:this.config.max_mhz,cooldown_seconds:this.config.cooldown_seconds,
      readback:'NVIDIA exposes no getter for a locked clock range. applied_cap_mhz is Star Gate\u2019s echo-confirmed record; a reboot or driver reload clears it without any readback. Compare the measured SM clock under load for enforcement.',
      machines:[...this.machines].map(([id,machine])=>({
        id,cap_min_mhz:this.config.min_mhz,cap_max_mhz:machine.max_mhz,desired_cap_mhz:machine.desired_cap_mhz,
        applied_cap_mhz:machine.applied_cap_mhz,applied_at:machine.applied_at,state:machine.state,
        last_error:machine.last_error,last_attempt_at:machine.last_attempt_at,
      })),
      receipts:this.receipts,
    };
  }
  async set(worker,capMhz){
    if(!this.machines.has(worker))throw new Error('Machine is not enrolled for clock control');
    const machine=this.machines.get(worker),cap=capMhz===null?null:Number(capMhz);
    if(cap!==null&&(!Number.isSafeInteger(cap)||cap<this.config.min_mhz||cap>machine.max_mhz))throw new Error(`Clock cap must be ${this.config.min_mhz}–${machine.max_mhz} MHz or null to reset`);
    if(machine.pending)throw new Error('A clock change for this machine is already running');
    const now=this.now();
    if(machine.last_attempt_at!==null&&now-machine.last_attempt_at<this.config.cooldown_seconds*1000)
      throw new Error(`Wait ${Math.ceil((this.config.cooldown_seconds*1000-(now-machine.last_attempt_at))/1000)}s before changing this machine again`);
    machine.pending=true;machine.last_attempt_at=now;machine.desired_cap_mhz=cap;
    const action=cap===null?'reset':'set';
    try{
      const result=await this.execute(this.config.workers.get(worker).ssh,clockCommand(cap),this.config.timeout_ms);
      const finished=this.now();
      const echo=cap!==null&&result.code===0&&new RegExp(`gpuClkMax\\s+0*${cap}(?:\\D|$)`).test(result.stdout??'');
      const state=cap===null?(result.code===0?'reset':'failed'):(echo?'applied':result.code===0?'unconfirmed':'failed');
      const receipt={
        action_id:randomUUID(),worker,action,requested_cap_mhz:cap,applied_cap_mhz:state==='applied'?cap:null,
        state,reason:state==='applied'||state==='reset'?null:clockReason(result),
        started_at:new Date(now).toISOString(),finished_at:new Date(finished).toISOString(),
      };
      if(state==='applied'){machine.applied_cap_mhz=cap;machine.applied_at=finished;machine.last_error=null;}
      else if(state==='reset'){machine.applied_cap_mhz=null;machine.applied_at=finished;machine.last_error=null;}
      else machine.last_error=receipt.reason;
      machine.state=state;
      this.receipts=[receipt,...this.receipts].slice(0,this.historyLimit);
      this.save(receipt);
      return receipt;
    }finally{
      machine.pending=false;
    }
  }
  // Apply one cap to every machine in a serving group (a ring) as a single
  // operator action. Preflight every member before touching any: a group must
  // not half-apply because one machine is unknown, out of range, cooling down
  // or already changing. The commands then run concurrently, so a TP ring does
  // not spend seconds with one node at the new ceiling and the others at the
  // old one. A transport failure still yields a partial result; it is reported
  // machine by machine and never rolled back automatically.
  async setGroup(workers,capMhz){
    if(!Array.isArray(workers)||!workers.length)throw new Error('A ring cap needs at least one enrolled machine');
    if(new Set(workers).size!==workers.length)throw new Error('A ring cap needs unique machine ids');
    const cap=capMhz===null?null:Number(capMhz);
    if(cap!==null&&!Number.isSafeInteger(cap))throw new Error('Clock cap must be a whole number or null to reset');
    const now=this.now();
    for(const worker of workers){
      if(typeof worker!=='string'||!worker)throw new Error('A ring cap needs machine ids');
      const machine=this.machines.get(worker);
      if(!machine)throw new Error(`Machine ${worker} is not enrolled for clock control`);
      if(cap!==null&&(cap<this.config.min_mhz||cap>machine.max_mhz))
        throw new Error(`Clock cap for ${worker} must be ${this.config.min_mhz}–${machine.max_mhz} MHz or null to reset`);
      if(machine.pending)throw new Error(`A clock change for ${worker} is already running`);
      if(machine.last_attempt_at!==null&&now-machine.last_attempt_at<this.config.cooldown_seconds*1000)
        throw new Error(`Wait ${Math.ceil((this.config.cooldown_seconds*1000-(now-machine.last_attempt_at))/1000)}s before changing ${worker} again`);
    }
    const settled=await Promise.allSettled(workers.map(worker=>this.set(worker,cap)));
    const results=settled.map((outcome,index)=>outcome.status==='fulfilled'
      ? {worker:workers[index],...outcome.value}
      : {worker:workers[index],state:'failed',reason:'not_applied',error:String(outcome.reason?.message??outcome.reason)});
    const changed=results.filter(row=>row.state===(cap===null?'reset':'applied')).length;
    const complete=changed===results.length;
    return {state:complete?(cap===null?'reset':'applied'):changed?'partial':'failed',action:cap===null?'reset':'set',requested_cap_mhz:cap,results};
  }

  // Informational only: compare the telemetry's measured clock with the record.
  enforcement(worker,observedMhz){
    const cap=this.machines.get(worker)?.applied_cap_mhz;
    if(cap===null||cap===undefined||!Number.isFinite(observedMhz))return 'unknown';
    return observedMhz<=cap*1.02?'observed':'not_observed';
  }
}
