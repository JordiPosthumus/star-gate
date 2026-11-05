// Display-only sum of engine-reported token work from retained metric files.
// Counts exact completed-request rows; sampled rates are tracked separately and
// never presented as an exact measurement. No request content or identifiers
// enter this module. Cached prompt tokens are excluded from "computed" because
// the engine did not compute them.
import fs from 'node:fs';
import path from 'node:path';

const FILE=/^metrics-\d{4}-\d{2}-\d{2}\.jsonl$/,LINE_BYTES=64*1024;
const DEFAULT_READ=16*1024*1024,MAX_READ=64*1024*1024;
const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const empty=()=>({generated:0,prompt:0,records:0,sampled:0});

export function tokenContribution(row){
  if(!row||typeof row!=='object')return null;
  if(row.kind==='endpoint_phase'&&['decode','prefill'].includes(row.phase)){
    const tokens=count(row.tokens);
    if(tokens===null)return null;
    const sampled=row.basis==='sampled_rate';
    return {kind:row.phase,tokens,sampled};
  }
  // Native engine logs publish periodic cumulative `decode` progress rows for
  // the same request. Only the terminal `finish` row is a final token count;
  // summing progress rows would multiply one answer many times.
  if(row.kind==='finish'){
    const tokens=count(row.generated);
    return tokens===null?null:{kind:'decode',tokens,sampled:false};
  }
  if(row.kind==='prefill_done'){
    const tokens=count(row.new_tokens);
    return tokens===null?null:{kind:'prefill',tokens,sampled:false};
  }
  return null;
}

export class TokenLedger {
  constructor(directory,{readBytes=DEFAULT_READ,now=Date.now}={}){
    if(typeof directory!=='string'||!path.isAbsolute(directory))throw new Error('Token ledger directory must be absolute');
    if(!Number.isInteger(readBytes)||readBytes<1024*1024||readBytes>MAX_READ)throw new Error('Token ledger read budget must be 1–64 MiB');
    Object.assign(this,{directory,readBytes,now});
    this.file=path.join(directory,'token-ledger.json');
    this.files=new Map();this.cursors=new Map();this.status='waiting';this.malformed=0;this.rescans=0;this.error=null;this.dirty=false;this.lastRead=null;
    this.load();
  }
  load(){
    let fd;
    try{
      const stat=fs.lstatSync(this.file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw new Error();
      fd=fs.openSync(this.file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      const value=JSON.parse(fs.readFileSync(fd,'utf8'));
      if(value?.schema!==1||!value.files||typeof value.files!=='object'||Array.isArray(value.files))throw new Error();
      for(const [name,row] of Object.entries(value.files)){
        if(!FILE.test(name)||!row||typeof row!=='object')continue;
        const totals={generated:count(row.generated)??0,prompt:count(row.prompt)??0,records:count(row.records)??0,sampled:count(row.sampled)??0};
        if(!Number.isSafeInteger(row.offset)||row.offset<0)continue;
        this.files.set(name,totals);
        this.cursors.set(name,{offset:row.offset,identity:typeof row.identity==='string'?row.identity:null,stamp:typeof row.stamp==='string'?row.stamp:null,anchor:typeof row.anchor==='string'?Buffer.from(row.anchor,'hex'):Buffer.alloc(0),fragment:Buffer.alloc(0),skipping:false});
      }
    }catch(error){if(error.code!=='ENOENT')this.error='ledger_record_unreadable';}
    finally{if(fd!==undefined)fs.closeSync(fd);}
  }
  resetFile(name){
    this.files.set(name,empty());
    this.rescans++;this.dirty=true;
  }
  accept(name,row){
    const contribution=tokenContribution(row);if(!contribution)return;
    const totals=this.files.get(name)??empty();
    if(contribution.kind==='decode')totals.generated+=contribution.tokens;else totals.prompt+=contribution.tokens;
    if(contribution.sampled)totals.sampled+=contribution.tokens;
    totals.records++;this.files.set(name,totals);this.dirty=true;
  }
  save(){
    let temporary;
    try{
      const files={};
      for(const [name,totals] of this.files){
        const cursor=this.cursors.get(name);
        if(!cursor)continue;
        files[name]={...totals,offset:cursor.offset,identity:cursor.identity,stamp:cursor.stamp,anchor:cursor.anchor.toString('hex')};
      }
      temporary=`${this.file}.${process.pid}.${this.now()}.tmp`;
      fs.writeFileSync(temporary,JSON.stringify({schema:1,files})+'\n',{mode:0o600,flag:'wx'});
      fs.renameSync(temporary,this.file);
      this.dirty=false;this.error=null;
    }catch{this.error='ledger_record_write_failed';}
    finally{if(temporary)try{fs.unlinkSync(temporary);}catch{}}
  }
  poll(now=Date.now()){
    try{
      const root=fs.lstatSync(this.directory);if(!root.isDirectory()||root.isSymbolicLink())throw new Error();
      const names=fs.readdirSync(this.directory).filter(name=>FILE.test(name)).sort();
      for(const name of this.cursors.keys())if(!names.includes(name)){this.cursors.delete(name);this.files.delete(name);this.dirty=true;}
      let budget=this.readBytes,backlog=false;
      for(const name of names){
        if(budget<=0){backlog=true;break;}
        const file=path.join(this.directory,name),named=fs.lstatSync(file,{bigint:true});
        if(!named.isFile()||named.isSymbolicLink())throw new Error();
        const stamp=[named.dev,named.ino,named.size,named.mtimeNs,named.ctimeNs].join(':');
        let cursor=this.cursors.get(name);
        if(cursor?.stamp===stamp)continue;
        const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        try{
          const stat=fs.fstatSync(fd);if(!stat.isFile())throw new Error();
          const identity=`${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
          if(!cursor){cursor={offset:0,identity,stamp:null,anchor:Buffer.alloc(0),fragment:Buffer.alloc(0),skipping:false};this.cursors.set(name,cursor);this.files.set(name,empty());this.dirty=true;}
          const anchor=cursor.anchor.length?Buffer.alloc(cursor.anchor.length):Buffer.alloc(0);
          const changed=stat.size<cursor.offset||cursor.identity!==identity||(anchor.length&&(fs.readSync(fd,anchor,0,anchor.length,cursor.offset-anchor.length)!==anchor.length||!anchor.equals(cursor.anchor)));
          if(changed){cursor.offset=0;cursor.fragment=Buffer.alloc(0);cursor.skipping=false;cursor.anchor=Buffer.alloc(0);cursor.identity=identity;this.resetFile(name);}
          const length=Math.min(budget,Math.max(0,stat.size-cursor.offset)),chunk=Buffer.alloc(length);
          const read=length?fs.readSync(fd,chunk,0,length,cursor.offset):0;
          cursor.offset+=read;budget-=read;
          const buffer=Buffer.concat([cursor.fragment,chunk.subarray(0,read)]);let from=0,end;
          while((end=buffer.indexOf(10,from))>=0){
            if(!cursor.skipping&&end-from<=LINE_BYTES){
              const raw=buffer.subarray(from,end);
              if(raw.indexOf('"kind":"endpoint_phase"')>=0||raw.indexOf('"kind":"finish"')>=0||raw.indexOf('"kind":"prefill_done"')>=0){
                try{this.accept(name,JSON.parse(raw.toString('utf8')));}catch{this.malformed++;}
              }
            }
            else if(!cursor.skipping)this.malformed++;
            cursor.skipping=false;from=end+1;
          }
          cursor.fragment=Buffer.from(buffer.subarray(from));
          if(cursor.fragment.length>LINE_BYTES||cursor.skipping){if(!cursor.skipping)this.malformed++;cursor.fragment=Buffer.alloc(0);cursor.skipping=true;}
          cursor.anchor=Buffer.alloc(Math.min(64,cursor.offset));
          if(cursor.anchor.length)fs.readSync(fd,cursor.anchor,0,cursor.anchor.length,cursor.offset-cursor.anchor.length);
          cursor.identity=identity;cursor.stamp=cursor.offset===stat.size?stamp:null;
          this.dirty=true;
          if(cursor.offset<stat.size){backlog=true;break;}
        }finally{fs.closeSync(fd);}
      }
      this.status=!names.length?'waiting':backlog?'catching_up':'ready';this.lastRead=now;
    }catch{this.status='unavailable';}
    if(this.dirty)this.save();
  }
  snapshot(now=Date.now()){
    let generated=0,prompt=0,records=0,sampled=0;
    const days=[];
    for(const [name,totals] of this.files){
      generated+=totals.generated;prompt+=totals.prompt;records+=totals.records;sampled+=totals.sampled;
      days.push({date:name.slice(8,18),generated:totals.generated,prompt:totals.prompt,total:totals.generated+totals.prompt,records:totals.records});
    }
    days.sort((a,b)=>a.date.localeCompare(b.date));
    const today=new Date(now).toISOString().slice(0,10),current=days.find(row=>row.date===today)??null;
    return {
      schema:1,status:this.status,as_of:now,
      generated_tokens:generated,prompt_tokens:prompt,total_tokens:generated+prompt,records,sampled_tokens:sampled,
      today:current,days:days.slice(-60),
      since:days[0]?.date??null,through:days.at(-1)?.date??null,
      files_indexed:this.files.size,malformed_lines:this.malformed,rescans:this.rescans,record_error:this.error,
      source:'engine_and_endpoint_metrics',basis:'completed_requests',
      note:'Engine-reported token work from retained metric files. Includes direct engine clients; cached prompt tokens are excluded from computed prompt tokens. Sampled-rate rows are estimated and counted separately. Numbers are observations since the oldest retained file, not lifetime model training or billing totals.',
    };
  }
}
