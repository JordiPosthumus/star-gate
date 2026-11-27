import {gzip} from 'node:zlib';
import {createMemoryView} from './hermes-memory.mjs';
import {createBrainStore} from './hermes-brain.mjs';
import {createSoulStore,hermesHome} from './hermes-profile.mjs';
import {createNativeMediaStatus} from './native-media-status.mjs';
import {fleetMediaWorkloads} from './media-workloads.mjs';
import {machinesFor} from './fleet-machines.mjs';
import {createMediaResources} from './media-resources.mjs';
import {sparkInspectionSync} from './spark-inspection.mjs';
import {createFleetPowerService} from './fleet-power-service.mjs';
import {createRecipeTrials} from './recipe-trials.mjs';
import {createPowerRunner,createReadinessVerifier,powerWorkers,machineGroup} from './power-scripts.mjs';
import {buildCatalogue} from './ui/fleet-catalogue.js';
import {endpointHeaders} from './endpoint.mjs';
import {readService} from './service-control.mjs';
import {safeGenieThinking} from './fleet-thinking-status.mjs';
import {testingModeFile,testingSuspended} from './testing-mode.mjs';
import {doorControl} from './door-client.mjs';
import http from 'node:http';
import {EndpointTelemetry} from './endpoint-telemetry.mjs';
import {MonitoringHistory} from './monitoring-history.mjs';
import {TemperatureHistory} from './temperature-history.mjs';
import {SlotHistory} from './slot-history.mjs';
import {lanSharingDetails} from './lan-sharing.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { safeGatewayEvent, DeviceTelemetry, JournalReader } from './telemetry.mjs';
import { safeRequestedThinking } from './requested-thinking.mjs';
import { workerControl } from './worker-client.mjs';
import { FileLogReader, telemetryFiles } from './file-telemetry.mjs';
import { Activity } from './ui/activity.js';
import {ServerRecords} from './server-records.mjs';
import {createOperationService} from './operation-service.mjs';
import { safeQuarantine } from './generation-health.mjs';
import { RequestHistoryReader } from './request-history.mjs';
import {FleetSpeedReader,endpointFleetSamples} from './fleet-speed.mjs';
import {TokenLedger} from './token-ledger.mjs';
import {ClockControl,clockControlConfig,sshCommandRunner} from './clock-control.mjs';
import {PerformanceReader,performanceProfile,performanceActive} from './performance-lights.mjs';
import {RatePeaks} from './rate-peaks.mjs';
import {HardwareTelemetry, physicalMachineIds} from './hardware-telemetry.mjs';
import { estimateCacheCost } from './cache-cost.mjs';
import {CacheInventoryReader,cacheInventoryDirectories,loadCacheInventoryKey} from './cache-inventory.mjs';
import { loadConfig, dashboardPort, isMain, continuityEnabled, doorSocket } from './config.mjs';
import {continuityForDisplay,continuityDoorForDisplay} from './continuity.mjs';
import {dsgReport,invalidHttp} from './report.mjs';
import {EngineAttribution} from './attribution.mjs';
import {clientWatchForDisplay} from './client-watch.mjs';
import {piClientForDisplay} from './pi-client-reports.mjs';
import {readRingMetadata,readWatchdogState,ringConsoleForDisplay} from './ring-console.mjs';
import {ringMediaCatalog,planRingMedia} from './ring-media.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const managementStates=new Set(['local','pending','connecting','ssh_process_active','verified','ssh_error','retrying']);
const managementReasons=new Set(['adapter_timeout','adapter_output_limit','adapter_spawn_failed','adapter_dns_failure','adapter_host_key_failure','adapter_auth_failure','adapter_connect_timeout','adapter_connection_refused','adapter_route_unreachable','adapter_connection_reset','adapter_unreachable','adapter_check_failed']);
function safeManagementPath(raw){
  if(!raw||!['local','ssh_tunnel'].includes(raw.transport)||!managementStates.has(raw.state))return null;
  return {transport:raw.transport,state:raw.state,reason:managementReasons.has(raw.reason)?raw.reason:null,
    attempts:Number.isSafeInteger(raw.attempts)&&raw.attempts>=0?raw.attempts:0,
    route_count:Number.isSafeInteger(raw.route_count)&&raw.route_count>=0&&raw.route_count<=5?raw.route_count:0,
    changed_at:typeof raw.changed_at==='string'&&Number.isFinite(Date.parse(raw.changed_at))?raw.changed_at:null,
    last_verified_at:typeof raw.last_verified_at==='string'&&Number.isFinite(Date.parse(raw.last_verified_at))?raw.last_verified_at:null};
}
function safeAdmission(raw){
  if(!raw||typeof raw!=='object')return null;
  const kv=raw.kv_gate&&typeof raw.kv_gate==='object'?raw.kv_gate:{};
  const long=raw.long_chat&&typeof raw.long_chat==='object'?raw.long_chat:{};
  const int=value=>Number.isSafeInteger(value)&&value>=0?value:null;
  return {
    kv_gate:{enabled:kv.enabled===true,pool_tokens:int(kv.pool_tokens),output_reserve_tokens:int(kv.output_reserve_tokens),peer_slots:int(kv.peer_slots),output_discount:Number.isFinite(kv.output_discount)?kv.output_discount:null},
    kv_cache_usage:Number.isFinite(raw.kv_cache_usage)&&raw.kv_cache_usage>=0&&raw.kv_cache_usage<=1?raw.kv_cache_usage:null,
    headroom_tokens:int(raw.headroom_tokens),
    reason:typeof raw.reason==='string'?raw.reason.slice(0,80):null,
    telemetry_at:Number.isFinite(raw.telemetry_at)?new Date(raw.telemetry_at).toISOString():null,
    long_chat:{enabled:long.enabled===true,min_prompt_tokens:int(long.min_prompt_tokens),slots:int(long.slots),in_flight:int(long.in_flight)},
  };
}
function sessionTransplantForDisplay(raw){
  if(!raw||typeof raw!=='object'||raw.schema!==1)return null;
  const num=value=>Number.isFinite(value)?value:null;
  const int=value=>Number.isSafeInteger(value)&&value>=0?value:null;
  const str=(value,limit=64)=>typeof value==='string'?value.slice(0,limit):null;
  const turn=value=>value&&typeof value==='object'?{at:str(value.at,40),node:str(value.node,64),prompt_tokens:int(value.prompt_tokens),cached_tokens:int(value.cached_tokens),completion_tokens:int(value.completion_tokens),service_ms:num(value.service_ms),cache_hit:num(value.cache_hit),outcome:str(value.outcome,40)}:null;
  const rings=Array.isArray(raw.rings)?raw.rings.slice(0,8).map(ring=>({id:str(ring?.id,64),present:ring?.present===true,healthy:ring?.healthy===true,drained:ring?.drained===true,active:int(ring?.active),queued:int(ring?.queued),work_last_hour:{completed:int(ring?.work_last_hour?.completed),known_work:int(ring?.work_last_hour?.known_work),tokens:int(ring?.work_last_hour?.tokens),prompt_tokens:int(ring?.work_last_hour?.prompt_tokens),cached_tokens:int(ring?.work_last_hour?.cached_tokens),completion_tokens:int(ring?.work_last_hour?.completion_tokens),cache_known:int(ring?.work_last_hour?.cache_known),cache_hit:num(ring?.work_last_hour?.cache_hit),cache_health:['green','amber','unknown'].includes(ring?.work_last_hour?.cache_health)?ring.work_last_hour.cache_health:'unknown'}})):[];
  const ledger=Array.isArray(raw.ledger)?raw.ledger.slice(0,32).map(entry=>({at:str(entry?.at,40),session:str(entry?.session,16),source:str(entry?.source,64),destination:str(entry?.destination,64),prompt_tokens:int(entry?.prompt_tokens),turns_before:int(entry?.turns_before),client:str(entry?.client,40),route:str(entry?.route,64),state:str(entry?.state,24),note:str(entry?.note,80),baseline:entry?.baseline&&typeof entry.baseline==='object'?{cache_hit:num(entry.baseline.cache_hit),service_ms:num(entry.baseline.service_ms),per_token_ms:num(entry.baseline.per_token_ms),samples:int(entry.baseline.samples)}:null,first_turn:turn(entry?.first_turn),second_turn:turn(entry?.second_turn),observed_at:str(entry?.observed_at,40)})):[];
  const proposal=raw.proposal&&typeof raw.proposal==='object'?{at:str(raw.proposal.at,40),session:str(raw.proposal.session,16),source:str(raw.proposal.source,64),destination:str(raw.proposal.destination,64),prompt_tokens:int(raw.proposal.prompt_tokens),turns:int(raw.proposal.turns),count:int(raw.proposal.count),required:int(raw.proposal.required)}:null;
  const last=raw.last_evaluation&&typeof raw.last_evaluation==='object'?{at:str(raw.last_evaluation.at,40),reason:str(raw.last_evaluation.reason,64),source:str(raw.last_evaluation.source,64),destination:str(raw.last_evaluation.destination,64),share:num(raw.last_evaluation.share),retry_at:str(raw.last_evaluation.retry_at,40),candidate:raw.last_evaluation.candidate&&typeof raw.last_evaluation.candidate==='object'?{session:str(raw.last_evaluation.candidate.session,16),prompt_tokens:int(raw.last_evaluation.candidate.prompt_tokens),turns:int(raw.last_evaluation.candidate.turns)}:null}:null;
  const counters={};for(const key of ['evaluations','candidates','proposed','applied','observed','paid_back','regressed','failed','wasted','unverified','skipped','errors'])counters[key]=int(raw.counters?.[key]);
  return {schema:1,enabled:raw.enabled===true,disabled_reason:str(raw.disabled_reason,120),mode:raw.mode==='active'?'active':'observe',paused:raw.paused===true,paused_reason:str(raw.paused_reason,120),paused_at:str(raw.paused_at,40),rings,share:num(raw.share),threshold:{min_share:num(raw.threshold?.min_share),min_busy_finishes:int(raw.threshold?.min_busy_finishes),max_prompt_tokens:int(raw.threshold?.max_prompt_tokens),min_previous_turns:int(raw.threshold?.min_previous_turns),cooldown_ms:int(raw.threshold?.cooldown_ms),max_per_day:int(raw.threshold?.max_per_day),confirmations:int(raw.threshold?.confirmations),watchdog_ms:int(raw.threshold?.watchdog_ms),cache_hit_floor:num(raw.threshold?.cache_hit_floor),service_regression_factor:num(raw.threshold?.service_regression_factor)},last_evaluation:last,proposal,ledger,counters,last_move_at:str(raw.last_move_at,40),moves_last_24h:int(raw.moves_last_24h),ledger_error:str(raw.ledger_error,120)};
}
const assets = new Map([['/', ['index.html', 'text/html']], ['/ui.css', ['ui.css', 'text/css']], ['/brand.css', ['brand.css', 'text/css']], ['/ui.js', ['ui.js', 'text/javascript']], ['/logo.png', ['logo.png', 'image/png']]]);
assets.set('/memory.js',['memory.js','text/javascript']);
assets.set('/memory.css',['memory.css','text/css']);
assets.set('/brain.js',['brain.js','text/javascript']);
assets.set('/brain.css',['brain.css','text/css']);
assets.set('/soul.js',['soul.js','text/javascript']);
assets.set('/soul.css',['soul.css','text/css']);
assets.set('/activity.js',['activity.js','text/javascript']);
assets.set('/fleet-catalogue.js',['fleet-catalogue.js','text/javascript']);
assets.set('/logo.svg',['logo.svg','image/svg+xml']);
assets.set('/media.js',['media.js','text/javascript']);
assets.set('/video.js',['video.js','text/javascript']);
assets.set('/current-jobs.js',['current-jobs.js','text/javascript']);
assets.set('/routing-observation.js',['routing-observation.js','text/javascript']);
for(const [route,file,mime] of [
  ['favicon.ico','favicon.ico','image/x-icon'],['favicon-v2.ico','favicon.ico','image/x-icon'],
  ['favicon-v1.svg','favicon-v1.svg','image/svg+xml'],['favicon-v2.svg','favicon-v1.svg','image/svg+xml'],
  ['dsg-pinned-v1.svg','dsg-pinned-v1.svg','image/svg+xml'],['dsg-pinned-v2.svg','dsg-pinned-v1.svg','image/svg+xml'],
  ['favicon-v1.png','favicon-v1.png','image/png'],['favicon-v2.png','favicon-v1.png','image/png'],
  ['apple-touch-icon.png','apple-touch-icon.png','image/png'],['apple-touch-icon-v2.png','apple-touch-icon.png','image/png'],
])assets.set('/'+route,[file,mime]);
export async function submitVideoFromDashboard(config,input){
  if(!input||Object.keys(input).sort().join(',')!=='key,prompt'||typeof input.key!=='string'||typeof input.prompt!=='string')throw Error('A video prompt and request key are required.');
  const status=await workerControl(config.control_socket,'/media-jobs');
  if(!status.text_video_supported)throw Error('Text video submission is not connected to this gateway yet.');
  const response=await fetch(`http://127.0.0.1:${config.port}/v1/video/jobs`,{method:'POST',redirect:'error',headers:{authorization:`Bearer ${config.api_key}`,'content-type':'application/json','idempotency-key':input.key},body:JSON.stringify({prompt:input.prompt}),signal:AbortSignal.timeout(15000)});
  const result=await response.json();
  if(!response.ok)throw Error(result.error??'Video submission was not confirmed.');
  return result;
}
export function proxyMediaFile(config,req,res,route){
      const upstream=http.request({hostname:'127.0.0.1',port:config.port,path:route,method:'GET',headers:{authorization:`Bearer ${config.api_key}`,...(req.headers.range?{range:req.headers.range}:{}),...(req.headers['if-range']?{'if-range':req.headers['if-range']}:{})}},response=>{
        res.statusCode=response.statusCode;
        for(const name of ['content-type','content-length','content-range','accept-ranges','content-disposition'])if(response.headers[name])res.setHeader(name,response.headers[name]);
        response.on('error',()=>res.destroy());response.pipe(res);
      });
      upstream.on('error',()=>{if(!res.headersSent){res.writeHead(503,{'content-type':'text/plain'});res.end('Media file unavailable; retry when the gateway is ready.');}else res.destroy();});
      res.on('close',()=>upstream.destroy());upstream.end();
    }

export function createDashboard(getSnapshot, {assetsDirectory = path.join(here, 'ui'), management = null, requestHistory = null, currentJobs = null, testing = null, lanSharing = null, mediaTools = null, powerTools = null, soul = null, brain = null, memory = null, temperatureHistory = null, ringMediaPlan = null, clockControl = null, clockRing = null} = {}) {
  const csrf = randomBytes(32).toString('base64url');
  // Freeze one complete release in memory: edits on disk cannot expose half an
  // update to a live browser. Only the dashboard needs a reload to promote it.
  const bundle = new Map([...assets].map(([route, [file, mime]]) => [route, { bytes:fs.readFileSync(path.join(assetsDirectory,file)), mime }]));
  for (const match of bundle.get('/').bytes.toString('utf8').matchAll(/(?:src|href)="(\/[^"#]*)"/g))
    if (!bundle.has(match[1]) && !['/api/status', '/api/diagnostics'].includes(match[1])) throw new Error(`Unserved dashboard asset: ${match[1]}`);
  // Share a single in-flight read; a slow core must not stall chat or multiply polls.
  let workloadRead=null;
  return http.createServer((req, res) => {
    const port = res.socket.localPort;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" };
    // Loopback binding alone doesn't fence a browser's cross-origin/DNS-rebinding access.
    if (!hosts.includes(req.headers.host) || (req.headers.origin && !hosts.some(h => req.headers.origin === `http://${h}`)) || req.headers['sec-fetch-site'] === 'cross-site') {
      res.writeHead(403, headers); return res.end(dsgReport('Local same-origin dashboard only'));
    }
    const reply = (status, value) => { if (!res.destroyed && !res.headersSent) { res.writeHead(status,{...headers,'content-type':'application/json'}); res.end(JSON.stringify(status>=400&&typeof value.error==='string'?{...value,error:dsgReport(value.error)}:value)); } };
    // The video studio is a separate local process that owns the ring switch.
    // Proxy it under the dashboard origin so the CSP, loopback host check and
    // same-origin rules are unchanged; never let a slow studio stall this server.
    if (req.url === '/api/studio' || req.url?.startsWith('/api/studio/')) {
      const suffix = req.url.slice('/api/studio'.length);
      const target = suffix.startsWith('/clips/') ? suffix : `/api${suffix}`;
      const studioPort = Number(process.env.STUDIO_PORT ?? 30020);
      const forwarded = {...req.headers, host: `127.0.0.1:${studioPort}`};
      delete forwarded.origin;
      delete forwarded.referer;
      const upstream = http.request({
        host: '127.0.0.1',
        port: studioPort,
        path: target,
        method: req.method,
        timeout: 10000,
        headers: forwarded,
      }, up => {
        const type = up.headers['content-type'] ?? 'application/octet-stream';
        const ranged = {};
        for (const key of ['content-length', 'content-range', 'accept-ranges']) {
          if (up.headers[key]) ranged[key] = up.headers[key];
        }
        res.writeHead(up.statusCode ?? 502, {...headers, 'content-type': type, ...ranged});
        up.pipe(res);
      });
      upstream.on('timeout', () => upstream.destroy(new Error('studio timeout')));
      upstream.on('error', () => reply(503, {error: 'The video studio is not running. Start it with: npm run studio'}));
      req.pipe(upstream);
      return;
    }
    if(req.url==='/api/memory'){
      if(req.method!=='GET')return reply(405,{error:'Memory is read-only.'});
      if(!memory)return reply(503,{error:'Native Hermes profile is not configured.'});
      void memory.read().then(value=>reply(200,value)).catch(()=>reply(503,{error:'Could not read native Hermes memory files.'}));return;
    }
    if(req.url==='/api/brain/status'&&req.method==='GET')return reply(200,brain?.runtime()??{state:'unavailable'});
    if(req.url==='/api/brain'||req.url==='/api/brain/test'||req.url==='/api/brain/terminal'){
      if(!brain)return reply(503,{error:'Native Hermes profile is not configured.'});
      if(req.method==='GET'&&req.url==='/api/brain'){
        void brain.read().then(value=>reply(200,{...value,csrf_token:csrf})).catch(error=>reply(503,{error:error.message}));return;
      }
      if(!((req.method==='PUT'&&req.url==='/api/brain')||(req.method==='POST'&&['/api/brain/test','/api/brain/terminal'].includes(req.url))))return reply(405,{error:'Unsupported method.'});
      const token=Buffer.from(req.headers['x-dsg-csrf']??''),expected=Buffer.from(csrf);
      if(req.headers.origin!==`http://${req.headers.host}`||token.length!==expected.length||!timingSafeEqual(token,expected))return reply(403,{error:'Reload this local dashboard before changing brain settings.'});
      if(req.headers['content-type']!=='application/json')return reply(415,{error:'JSON required.'});
      let body='',ended=false;req.setEncoding('utf8');
      const timer=setTimeout(()=>{ended=true;reply(408,{error:'Request incomplete. Settings were not changed.'});},10000);
      req.on('aborted',()=>{ended=true;clearTimeout(timer);});req.on('error',()=>{ended=true;clearTimeout(timer);});
      req.on('data',chunk=>{if(ended)return;body+=chunk;if(Buffer.byteLength(body)>65536){ended=true;clearTimeout(timer);reply(413,{error:'Settings request is too large.'});}});
      req.on('end',()=>{clearTimeout(timer);if(ended)return;ended=true;
        let input;try{input=JSON.parse(body);}catch{return reply(400,{error:'Invalid JSON.'});}
        if(req.url==='/api/brain/terminal'){
          if(!brain.openTerminal)return reply(503,{error:'The native terminal launcher is unavailable.'});
          void brain.openTerminal(input).then(value=>reply(200,value)).catch(error=>reply(error.status??500,{error:error.status?error.message:'Terminal could not be opened. Use the launcher in startScripts.'}));return;
        }
        void (req.url==='/api/brain/test'?brain.test(input):brain.save(input)).then(value=>reply(200,{...value,csrf_token:csrf})).catch(error=>reply(error.status??500,{error:error.message}));
      });return;
    }
    if(req.url==='/api/soul') {
      if(!soul)return reply(503,{error:'Hermes profile is not configured.'});
      if(req.method==='GET') {
        try{return reply(200,{...soul.read(),csrf_token:csrf});}
        catch{return reply(500,{error:'Unable to read SOUL from the Hermes profile.'});}
      }
      if(req.method!=='PUT')return reply(405,{error:'Use GET or PUT.'});
      const token=Buffer.from(req.headers['x-dsg-csrf']??''),expected=Buffer.from(csrf);
      if(req.headers.origin!==`http://${req.headers.host}`||token.length!==expected.length||!timingSafeEqual(token,expected))
        return reply(403,{error:'Reload this local dashboard before saving SOUL.'});
      if(req.headers['content-type']!=='application/json')return reply(415,{error:'JSON required.'});
      let body='',ended=false;
      req.setEncoding('utf8');
      const timer=setTimeout(()=>{ended=true;reply(408,{error:'Save request was incomplete. Your draft has not been changed.'});},30000);
      req.on('error',()=>{ended=true;clearTimeout(timer);});
      req.on('aborted',()=>{ended=true;clearTimeout(timer);});
      req.on('data',chunk=>{if(ended)return;body+=chunk;if(Buffer.byteLength(body)>8*1024*1024){ended=true;clearTimeout(timer);body='';reply(413,{error:'Save request exceeds 8 MiB. The file has not been changed.'});}});
      req.on('end',()=>{
        clearTimeout(timer);if(ended)return;ended=true;
        let input;try{input=JSON.parse(body);}catch{return reply(400,{error:'Invalid JSON.'});}
        try{return reply(200,{...soul.save(input),csrf_token:csrf});}
        catch(error){return reply(error.status??500,{error:error.status?error.message:'SOUL could not be saved. Your draft is still here; check profile filesystem access.'});}
      });
      return;
    }
    if(req.url==='/api/genie'||req.url?.startsWith('/api/genie/'))return reply(410,{available:false,error:'The custom Genie API was removed. Gate Genie runs in native Hermes.'});

    if(req.method==='GET'&&/^\/api\/media\/(music|video)\/jobs\/[a-f0-9-]{36}\/files\/[a-f0-9-]{36}$/.test(req.url??'')){
      if(!management?.mediaFile)return reply(409,{error:'Media downloads are not connected.'});
      for(const [name,value] of Object.entries(headers))res.setHeader(name,value);
      management.mediaFile(req,res,req.url.replace('/api/media/','/v1/'));return;
    }
    if(req.url==='/api/fleet-workloads?refresh=1'&&req.method==='GET'){
      const timer=setTimeout(()=>reply(503,{error:'Media refresh timed out. Existing work is unchanged.'}),10000);
      void Promise.resolve().then(()=>management?.media?.()??{jobs:[]}).then(async value=>({
        ...fleetMediaWorkloads(value),native_engines:await management?.nativeMedia?.refresh?.(value)??[]
      })).then(value=>reply(200,value)).catch(()=>reply(503,{error:'Media status unavailable.'})).finally(()=>clearTimeout(timer));return;
    }
    if(req.url==='/api/fleet-workloads'&&req.method==='GET'){
      // Share in-flight I/O, but do not let it stall the separate Fleet telemetry endpoint.
      workloadRead??=Promise.resolve().then(()=>management?.media?.()??{jobs:[]}).then(value=>({...fleetMediaWorkloads(value),native_engines:management?.nativeMedia?.(value)??[]})).finally(()=>{workloadRead=null;});
      const timer=setTimeout(()=>reply(503,{error:'Media status unavailable; existing work may still be running.'}),1500);
      void workloadRead.then(value=>reply(200,value)).catch(()=>reply(503,{error:'Media status unavailable; existing work may still be running.'})).finally(()=>clearTimeout(timer));return;
    }
    if(req.url==='/api/media'&&req.method==='GET'){
      void (mediaTools?.tool?.({action:'status'})??mediaTools?.media?.()??management?.media?.()??Promise.resolve({configured:false,enabled:false,jobs:[],hosts:[]})).then(value=>{const snapshot=getSnapshot(),devices=snapshot.devices??[],ringMedia=ringMediaCatalog({rings:snapshot.ring_console?.rings??[],media:value,now:Date.now()});reply(200,{...value,hosts:(value.hosts??[]).map(host=>{const h=devices.find(d=>d.id===host.id)?.hardware,w=snapshot.gateway?.workers?.find(w=>w.id===host.id);return {...host,memory:h?.state==='connected'?h.current:null,llm_model:snapshot.gateway?.model??null,maintenance:(w?.maintenance_locks??[]).map(lock=>lock.name),holds:(w?.holds??[]).map(hold=>hold.name),paused:w?.drained===true,quarantined:!!w?.quarantine};}),ring_media:ringMedia,controls_enabled:!!management,csrf_token:csrf});}).catch(()=>reply(503,{error:'Media status is unavailable. Existing work may still be running.'}));return;
    }
    // Content-bearing previews belong only on this same-origin local surface.
    if(req.url==='/api/current-jobs'&&req.method==='GET'){
      if(!currentJobs)return reply(200,{available:false});
      void currentJobs.read().then(state=>reply(200,{...state,available:true,priority_edit_enabled:!!management&&state.queue_priority_version===1,csrf_token:csrf})).catch(()=>reply(503,{error:'Current Jobs core status unavailable'}));return;
    }
    if(req.url==='/api/lan-sharing'&&req.method==='GET'){
      if(!lanSharing)return reply(200,{available:false});
      void lanSharing.read().then(value=>reply(200,{available:true,...value,csrf_token:csrf})).catch(()=>reply(503,{error:'LAN sharing controls unavailable'}));return;
    }
    if(req.url==='/api/lan-sharing'&&req.method==='POST'){
      if(!lanSharing)return reply(409,{error:'LAN sharing requires the Continuity Door'});
      const token=Buffer.from(req.headers['x-dsg-csrf']||''),expected=Buffer.from(csrf);
      if(req.headers.origin!==`http://${req.headers.host}`||token.length!==expected.length||!timingSafeEqual(token,expected))return reply(403,{error:'Same-origin LAN sharing control session required'});
      if(req.headers['content-type']!=='application/json')return reply(415,{error:'JSON required'});
      let body='',ended=false;const timer=setTimeout(()=>{ended=true;reply(408,{error:'Incomplete LAN sharing request'});req.destroy();},5000);
      req.on('error',()=>{ended=true;clearTimeout(timer);});req.on('aborted',()=>{ended=true;clearTimeout(timer);});
      req.on('data',chunk=>{if(ended)return;body+=chunk;if(Buffer.byteLength(body)>1024){ended=true;clearTimeout(timer);reply(413,{error:'LAN sharing request too large'});req.destroy();}});
      req.on('end',()=>{clearTimeout(timer);if(ended)return;ended=true;let input;try{input=JSON.parse(body);}catch{return reply(400,{error:'Invalid JSON'});}
        if(!input||Object.keys(input).join(',')!=='enabled'||typeof input.enabled!=='boolean')return reply(400,{error:'Only boolean enabled is accepted'});
        void lanSharing.set(input.enabled).then(value=>reply(200,{available:true,...value,csrf_token:csrf})).catch(()=>reply(503,{error:'LAN sharing change could not be confirmed; refresh its status before retrying'}));
      });return;
    }
    if(req.url==='/api/testing'&&req.method==='GET'){
      if(!testing)return reply(200,{available:false});
      void testing.read().then(value=>reply(200,{available:true,...value,csrf_token:csrf})).catch(()=>reply(503,{error:'Testing controls unavailable'}));return;
    }
    if(req.url==='/api/testing'&&req.method==='POST'){
      if(!testing)return reply(409,{error:'Testing requires the Continuity Door'});
      const token=Buffer.from(req.headers['x-dsg-csrf']||''),expected=Buffer.from(csrf);
      if(req.headers.origin!==`http://${req.headers.host}`||token.length!==expected.length||!timingSafeEqual(token,expected))return reply(403,{error:'Same-origin testing control session required'});
      if(req.headers['content-type']!=='application/json')return reply(415,{error:'JSON required'});
      let body='',ended=false;const timer=setTimeout(()=>{ended=true;reply(408,{error:'Incomplete testing request'});req.destroy();},5000);
      req.on('error',()=>{ended=true;clearTimeout(timer);});req.on('aborted',()=>{ended=true;clearTimeout(timer);});
      req.on('data',chunk=>{if(ended)return;body+=chunk;if(Buffer.byteLength(body)>1024){ended=true;clearTimeout(timer);reply(413,{error:'Testing request too large'});req.destroy();}});
      req.on('end',()=>{clearTimeout(timer);if(ended)return;ended=true;let input;try{input=JSON.parse(body);}catch{return reply(400,{error:'Invalid JSON'});}
        if(!input||Object.keys(input).join(',')!=='enabled'||typeof input.enabled!=='boolean')return reply(400,{error:'Only boolean enabled is accepted'});
        void testing.set(input.enabled).then(value=>reply(200,{available:true,...value,csrf_token:csrf})).catch(()=>reply(503,{error:'Testing change could not be confirmed; refresh its status before retrying'}));
      });return;
    }
    if (req.url === '/api/workers' && req.method === 'GET') {
      if (!management) return reply(200, { enabled:false });
      void management.read().then(registry => reply(200,{enabled:true,csrf_token:csrf,...registry})).catch(() => reply(503,{error:'Worker controls unavailable'}));
      return;
    }
    if (req.url === '/api/workers/power' && req.method === 'GET') {
      if (!powerTools) return reply(200, { enabled:false });
      void Promise.resolve(powerTools.tool({action:'status'})).then(value => reply(200,{enabled:getSnapshot().gateway?.genie_capabilities?.fleet_power!==false,csrf_token:csrf,...value})).catch(e => reply(503,{error:e.message}));
      return;
    }
    if (req.url === '/api/fleet/catalogue' && req.method === 'GET') {
      void (management?.catalogue?.()??Promise.resolve({unavailable:true,entries:[],warnings:[]})).then(value => reply(200,value)).catch(e => reply(503,{error:e.message}));
      return;
    }
    if (clockControl && management && req.method === 'POST' && req.url === '/api/hardware/clock-cap') {
      const token = Buffer.from(req.headers['x-dsg-csrf'] || ''), expected = Buffer.from(csrf);
      if (req.headers.origin !== `http://${req.headers.host}` || token.length !== expected.length || !timingSafeEqual(token,expected)) return reply(403,{error:'Same-origin operator session required; refresh and retry'});
      if (req.headers['content-type'] !== 'application/json') return reply(415,{error:'JSON required'});
      let body = '', ended = false;
      const timer = setTimeout(() => { ended=true; reply(408,{error:'Incomplete clock-control request'}); req.destroy(); },5000);
      req.on('data', chunk => { if (ended) return; body += chunk; if (Buffer.byteLength(body)>2048) { ended=true;clearTimeout(timer);reply(413,{error:'Clock-control request too large'}); } });
      req.on('error',()=>{ended=true;clearTimeout(timer);});
      req.on('aborted',()=>{ended=true;clearTimeout(timer);});
      req.on('end',()=>{
        clearTimeout(timer); if(ended)return; ended=true;
        let input; try { input=JSON.parse(body); } catch { return reply(400,{error:'Invalid JSON'}); }
        const validId=value=>typeof value==='string'&&/^[a-zA-Z0-9][\w-]{0,63}$/.test(value);
        const shaped=input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).every(key=>['worker','ring','cap_mhz'].includes(key))&&Object.hasOwn(input,'cap_mhz')&&(input.cap_mhz===null||Number.isSafeInteger(input.cap_mhz));
        const hasWorker=shaped&&typeof input.worker==='string',hasRing=shaped&&typeof input.ring==='string';
        if(!shaped||hasWorker===hasRing||(hasWorker?!validId(input.worker):!validId(input.ring)))
          return reply(400,{error:'Specify one enrolled worker or ring, and cap_mhz as a whole number or null to reset'});
        const cap=input.cap_mhz===null?null:input.cap_mhz;
        if(hasWorker){
          void clockControl.set(input.worker,cap).then(receipt=>reply(200,{ok:receipt.state==='applied'||receipt.state==='reset',receipt,clock_caps:clockControl.snapshot()})).catch(e=>reply(400,{error:e.message}));
          return;
        }
        const ring=clockRing?.(input.ring);
        if(!ring||!Array.isArray(ring.machines)||!ring.machines.length)return reply(400,{error:'Ring is not configured or has no physical machines'});
        void clockControl.setGroup(ring.machines,cap).then(value=>reply(200,{ok:value.state==='applied'||value.state==='reset',ring:{id:ring.id,label:ring.label,machines:ring.machines},...value,clock_caps:clockControl.snapshot()})).catch(e=>reply(400,{error:e.message}));
      });
      return;
    }
    const actions = { '/api/media/video/jobs':'media-video-submit', '/api/media/setup':'media-setup', '/api/media/inspect':'media-inspect', '/api/media/eligibility':'media-eligibility', '/api/current-jobs/priority':'job-priority', '/api/workers/concurrency':'concurrency','/api/workers/kv-gate':'kv-gate','/api/workers/execution-capacity':'execution-capacity', '/api/workers/add':'add', '/api/workers/endpoint':'endpoint', '/api/workers/test':'test', '/api/workers/remove':'remove', '/api/workers/archive':'archive', '/api/workers/drain':'drain', '/api/workers/resume':'resume','/api/workers/lock':'lock','/api/workers/unlock':'unlock','/api/workers/fallbacks':'fallbacks', '/api/workers/context':'context','/api/workers/conversation-turns':'conversation-turns','/api/workers/queue-timeout':'queue-timeout','/api/workers/routing-margin':'routing-margin','/api/workers/protection':'protection','/api/workers/direct-reserve':'direct-reserve','/api/workers/relocate':'relocate', '/api/workers/recover':'recover', '/api/workers/genie-capability':'genie-capability','/api/workers/genie-thinking':'genie-thinking','/api/workers/recovery-policy':'recovery-policy','/api/workers/recovery-handback-policy':'recovery-handback-policy','/api/workers/recovery-recheck':'recovery-recheck','/api/workers/power':'power' };
    if (management && req.method === 'POST' && Object.hasOwn(actions,req.url)) {
      const token = Buffer.from(req.headers['x-dsg-csrf'] || ''), expected = Buffer.from(csrf);
      if (req.headers.origin !== `http://${req.headers.host}` || token.length !== expected.length || !timingSafeEqual(token,expected)) return reply(403,{error:'Same-origin worker-control session required; refresh and retry'});
      if (req.headers['content-type'] !== 'application/json') return reply(415,{error:'JSON required'});
      let body = '', ended = false;
      const timer = setTimeout(() => { ended=true; reply(408,{error:'Incomplete worker-control request'}); req.destroy(); },5000);
      req.on('data', chunk => { if (ended) return; body += chunk; if (Buffer.byteLength(body)>8192) { ended=true;clearTimeout(timer);reply(413,{error:'Worker configuration too large'}); } });
      req.on('error',()=>{ended=true;clearTimeout(timer);});
      req.on('aborted',()=>{ended=true;clearTimeout(timer);});
      req.on('end',()=>{
        clearTimeout(timer); if(ended)return; ended=true;
        let input; try { input=JSON.parse(body); } catch { return reply(400,{error:'Invalid JSON'}); }
        void management.act(actions[req.url],input).then(value=>reply(200,value)).catch(e=>reply(400,{error:e.message}));
      });
      return;
    }
    if (req.method !== 'GET') { res.writeHead(405, headers); return res.end(dsgReport('Read-only')); }
    if(req.method==='GET'&&req.url?.split('?')[0]==='/api/hardware/temperatures'){
      if(!temperatureHistory)return reply(503,{error:'Temperature history is not configured'});
      let hours=24;
      try{const params=new URL(req.url,'http://localhost').searchParams;if([...params.keys()].some(key=>key!=='hours'))throw new Error();if(params.has('hours')){if(!/^\d{1,2}$/.test(params.get('hours')))throw new Error();hours=Number(params.get('hours'));if(![1,6,24].includes(hours))throw new Error();}}catch{return reply(400,{error:'hours must be 1, 6 or 24'});}
      const bucketMs=hours===24?15*60*1000:hours===6?5*60*1000:60*1000;
      const ids=(getSnapshot().hardware_machines??[]).map(row=>row?.id).filter(id=>typeof id==='string');
      return reply(200,temperatureHistory.trends(ids,{hours,bucketMs}));
    }
    if(req.method==='GET'&&req.url?.split('?')[0]?.match(/^\/api\/hardware\/[\w-]{1,64}\/temperature$/)){
      if(!temperatureHistory)return reply(503,{error:'Temperature history is not configured'});
      const pathname=req.url.split('?')[0],id=pathname.split('/')[3];
      const machine=getSnapshot().hardware_machines?.find(row=>row.id===id);
      if(!machine)return reply(404,{error:'Unknown hardware machine'});
      let hours=24;
      try{const params=new URL(req.url,'http://localhost').searchParams;if([...params.keys()].some(key=>key!=='hours'))throw new Error();if(params.has('hours')){if(!/^\d{1,2}$/.test(params.get('hours')))throw new Error();hours=Number(params.get('hours'));if(![1,6,24].includes(hours))throw new Error();}}catch{return reply(400,{error:'hours must be 1, 6 or 24'});}
      return reply(200,temperatureHistory.snapshot(id,{hours}));
    }
    if(req.method==='GET'&&req.url?.split('?')[0]?.match(/^\/api\/rings\/[\w-]{1,64}\/media-plan$/)){
      if(!ringMediaPlan)return reply(503,{error:'Ring media planning is not configured'});
      const pathname=req.url.split('?')[0],id=pathname.split('/')[3];
      let engine=null,reason=null,idempotencyKey=null;
      try{const params=new URL(req.url,'http://localhost').searchParams;if([...params.keys()].some(key=>!['engine','reason','idempotency_key'].includes(key)))throw new Error();engine=params.get('engine');reason=params.get('reason');idempotencyKey=params.get('idempotency_key');if(!engine)throw new Error();}catch{return reply(400,{error:'engine is required; allowed query keys are engine, reason and idempotency_key'});}
      return reply(200,ringMediaPlan({ringId:id,engineId:engine,reason,idempotencyKey}));
    }
    if(req.url?.split('?')[0]==='/api/cache-cost') {
      try {
        const p=new URL(req.url,'http://localhost').searchParams;
        if([...p.keys()].some(k=>!['worker','tier','cached_tokens','prompt_tokens'].includes(k))||[...p.keys()].length!==4)throw new Error();
        if(!/^\d+$/.test(p.get('cached_tokens'))||!/^\d+$/.test(p.get('prompt_tokens')))throw new Error();
        const s=getSnapshot(),worker=s.gateway?.workers.find(w=>w.id===p.get('worker')),device=s.devices?.find(d=>d.id===p.get('worker'));
        if(!worker||!device)return reply(404,{error:'Unknown worker'});
        if(s.gateway_error||!worker.is_healthy||!device.connected)return reply(503,{error:'Fresh healthy-worker telemetry required'});
        if(Number.isSafeInteger(worker.context_length)&&Number(p.get('prompt_tokens'))>worker.context_length)return reply(400,{error:'Scenario exceeds the worker context capacity'});
        return reply(200,estimateCacheCost(device.cache_cost,{tier:p.get('tier'),cached_tokens:Number(p.get('cached_tokens')),prompt_tokens:Number(p.get('prompt_tokens'))}));
      }catch{return reply(400,{error:'Specify worker, tier, integer cached_tokens and prompt_tokens'});}
    }
    if (req.url === '/api/request-history') return reply(200,requestHistory?requestHistory():{enabled:false,status:'disabled',rows:[]});
    if (req.url === '/api/status' || req.url === '/api/diagnostics') {
      if (req.url === '/api/diagnostics') headers['content-disposition'] = 'attachment; filename="spark-gateway-diagnostics.json"';
      const body=JSON.stringify(getSnapshot());
      const acceptsGzip=(req.headers['accept-encoding']??'').split(',').some(value=>/^\s*gzip(?:\s*;|\s*$)/i.test(value)&&!/(?:;\s*)q=0(?:\.0*)?(?:\s*;|\s*$)/i.test(value));
      headers.vary='Accept-Encoding';
      if(acceptsGzip){gzip(body,{level:1},(error,bytes)=>{
        if(res.destroyed)return;
        if(error){res.writeHead(200,{...headers,'content-type':'application/json'});res.end(body);return;}
        res.writeHead(200,{...headers,'content-type':'application/json','content-encoding':'gzip','content-length':bytes.length});res.end(bytes);
      });return;}
      res.writeHead(200,{...headers,'content-type':'application/json'});return res.end(body);
    }
    const asset = bundle.get(req.url);
    if (!asset) { res.writeHead(404, headers); return res.end(dsgReport('Not found')); }
    res.writeHead(200, { ...headers, 'content-type': asset.mime.startsWith('text/') ? `${asset.mime}; charset=utf-8` : asset.mime });
    res.end(asset.bytes);
  }).on('clientError',invalidHttp);
}

export async function runDashboard(configPath, port) {
  const {config} = loadConfig(configPath);
  let operations=null;
  port ??= dashboardPort(config);
  const ringMetadata=readRingMetadata(config.rings_file?path.resolve(config.rings_file):path.join(path.dirname(config.state_file),'rings.json'));
  const fileSources = telemetryFiles(config.telemetry_files);
  const cacheSources=cacheInventoryDirectories(config.cache_directories);
  // includeLegacy: the DeepSeek TP3 rings are legacy native engines (no
  // `backend` field), and their vLLM /metrics carry the prefill/decode rates the
  // card renders. Without this the roster filter drops them, their telemetry is
  // discarded and the rings show no rates while openai-backed workers do.
  const endpointTelemetry=new EndpointTelemetry({includeLegacy:true,onSample:(id,value,now,previous)=>{
    const device=devices.get(id),worker=gateway?.workers?.find(row=>row.id===id);
    if(device&&worker)activity.observe({...device,endpoint_metrics:value},worker,now);
    for(const row of endpointFleetSamples(id,value,previous))appendMetric(row);
  }});
  const devices = new Map(), readers = new Map(),cacheReaders=new Map();
  const activity=new Activity();
  for (const node of config.nodes) {
    if (node.ssh && (!/^[\w.@-]+$/.test(node.ssh) || node.ssh.startsWith('-'))) throw new Error('Unsupported SSH alias');
    if (node.telemetry_service !== null && !/^[\w@.-]+\.service$/.test(node.telemetry_service || 'ds4-vision-q2.service')) throw new Error('Unsupported journal unit');
  }
  const runtime = path.join(path.dirname(config.state_file), 'dashboard');
  const requestHistory=new RequestHistoryReader(path.join(path.dirname(config.state_file),'requests'),{enabled:config.dataset_enabled===true});
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const monitoringHistory=new MonitoringHistory(path.join(runtime,'monitoring-history.json'));
  const temperatureHistory=new TemperatureHistory(path.join(runtime,'temperature-history.json'));
  const slotHistory=new SlotHistory();
  const fleetSpeed=new FleetSpeedReader(runtime);
  const tokenLedger=new TokenLedger(runtime);
  const performanceHistory=new PerformanceReader(runtime,config.performance_lights??{});
  const ratePeaks=new RatePeaks(runtime);
  let cacheInventoryKey=null,cacheInventoryError=null;
  if(cacheSources.size)try{cacheInventoryKey=loadCacheInventoryKey(runtime);}catch{cacheInventoryError='Cache inventory key unavailable';}
  let closed = false, gateway = null, gatewayAt = null, gatewayError = 'Waiting for gateway', writeError = null;
  let continuityDoor = null, continuityDoorError = continuityEnabled(config)?'Waiting for continuity door':null;
  let events = [], offset = null, inode = null, fragment = '', polling = false;
  const children = new Set(), timers = new Set();
  const appendMetric = entry => {
    try { fs.appendFileSync(path.join(runtime, `metrics-${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify(entry) + '\n', { mode: 0o600 }); }
    catch { writeError = 'Telemetry file could not be written; live monitoring continues'; }
  };
  const hardware=new HardwareTelemetry(config.hardware_telemetry,row=>{appendMetric(row);temperatureHistory.observe(row);});
  // Clock caps are an explicit per-machine enrollment; otherwise this stays
  // absent and the UI renders no control. A cap is host-global and has no
  // NVIDIA readback, so the controller's own echo-confirmed receipt is the
  // only evidence of intent.
  const clockSettings=clockControlConfig(config.clock_control);
  const clockControl=clockSettings.enabled?new ClockControl({config:clockSettings,execute:sshCommandRunner(),directory:path.join(path.dirname(config.state_file),'genie','clock-actions')}):null;
  // A ring action resolves its physical machine ids from the same private
  // metadata the Rings page renders. Enrollment, bounds and cooldown are
  // checked by ClockControl.setGroup before any command runs; an unmapped ring
  // is refused here rather than capped partially.
  const clockRing=ringId=>{
    const ring=(ringMetadata.rings??[]).find(row=>row?.id===ringId);
    if(!ring)return null;
    const machines=[...new Set((ring.nodes??[]).map(node=>node?.hardware).filter(id=>typeof id==='string'&&id))];
    return {id:ring.id,label:ring.label??ring.id,machines};
  };
  // Physical machines observed as independent read-only sensors. These are shown
  // on the home page as a machine temperature/clock panel; they are never added to
  // the gateway worker roster and never influence routing or readiness.
  const physicalMachines=physicalMachineIds(config.hardware_telemetry);
  const attribution=new EngineAttribution(appendMetric);
  const save = entry => {
    // Never stamp today's configuration onto journal backfill. Profiles are
    // optional operator attestations, not inferred live hardware/build proof.
    const profile=performanceProfile(config.performance_lights?.worker_profiles?.[entry.node]);
    if(profile&&entry.kind==='start'&&Date.now()-entry.time>=0&&Date.now()-entry.time<=15000)entry={...entry,performance_profile:profile};
    appendMetric(entry);ratePeaks.accept(entry);attribution.acceptEngine(entry);
  };
  function follow(node, device, reader, resetCursor = false) {
    if (closed || !node.ssh || readers.get(node.id)?.node !== node) return;
    if (!/^[\w.@-]+$/.test(node.ssh) || node.ssh.startsWith('-')) throw new Error('Unsupported SSH alias');
    const service = node.telemetry_service || 'ds4-vision-q2.service';
    if (!/^[\w@.-]+\.service$/.test(service)) throw new Error('Unsupported journal unit');
    const resume = reader.cursor && !resetCursor ? `--after-cursor='${reader.cursor}'` : reader.last_time ? `--since=@${Math.floor(reader.last_time / 1000)}` : '--since=-15min';
    const remote = `journalctl --user -u ${service} -f -n 2000 --no-pager -o json --output-fields=MESSAGE,__REALTIME_TIMESTAMP,__CURSOR,_SYSTEMD_INVOCATION_ID,_BOOT_ID,_PID ${resume}`;
    const child = spawn('/usr/bin/ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', node.ssh, remote], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.workerNode = node;
    children.add(child); let buffer = '', skipping = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      device.connected = true;
      buffer += data;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        if (skipping) { skipping = false; continue; }
        try {
          const j = JSON.parse(line);
          const e = reader.accept(j);
          if (e) save({ sample_id: createHash('sha256').update(`${node.id}:${j.__CURSOR}`).digest('hex'), observed_at: Date.now(), node: node.id, ...e });
        } catch { /* An unfamiliar journal record cannot affect the model or UI. */ }
      }
      if (buffer.length > 1048576) { buffer = ''; skipping = true; }
    });
    child.on('error', () => { device.connected = false; });
    child.on('close', code => {
      children.delete(child); device.connected = false;
      if (!closed && readers.get(node.id)?.node === node) {
        // A vacuumed cursor may be invalid: reconnect from now, without replaying counted history.
        const t = setTimeout(() => { timers.delete(t); follow(node, device, reader, code !== 0 && code !== 255); }, 10000);
        timers.add(t);
      }
    });
  }
  function syncDevices(workers) {
    let definitions = config.nodes;
    try { definitions = JSON.parse(fs.readFileSync(config.state_file,'utf8')).workers ?? definitions; }
    catch { /* Keep initial journal configuration; gateway status owns membership. */ }
    const ids = new Set(workers.map(w=>w.id));
    hardware.sync(definitions,workers);
    endpointTelemetry.sync(definitions.filter(n=>workers.some(w=>w.id===n.id)));
    monitoringHistory.sync(definitions.filter(n=>workers.some(w=>w.id===n.id)),activity,endpointTelemetry,fileSources);
    const signature = id => JSON.stringify({node:definitions.find(n=>n.id===id),file:fileSources.get(id)});
    for (const [id,entry] of readers) if (!ids.has(id) || signature(id)!==entry.signature) {
      readers.delete(id);
      devices.delete(id);
      for(const child of children) if(child.workerNode===entry.node) child.kill();
    }
    for (const id of devices.keys()) if(!ids.has(id)) devices.delete(id);
    for(const [id,reader] of cacheReaders)if(!ids.has(id)||reader.directory!==cacheSources.get(id))cacheReaders.delete(id);
    for(const w of workers) {
      if(!devices.has(w.id)) devices.set(w.id,new DeviceTelemetry(w.id));
      const device=devices.get(w.id), node=definitions.find(n=>n.id===w.id);
      device.backend=node?.backend==='openai'?'openai':'ds4';
      const file=device.backend==='openai'?null:fileSources.get(w.id);
      const cacheDirectory=cacheSources.get(w.id);
      device.cache_inventory_configured=!!cacheDirectory;
      if(cacheDirectory&&cacheInventoryKey){
        if(!cacheReaders.has(w.id))cacheReaders.set(w.id,new CacheInventoryReader(w.id,cacheDirectory,cacheInventoryKey));
        device.cache_inventory=cacheReaders.get(w.id).poll();
      }else device.cache_inventory={schema:1,worker:w.id,status:cacheDirectory?'unavailable':'not_configured',accepted:0,cohorts:[],...(cacheDirectory&&cacheInventoryError?{error:'key_unavailable'}:{})};
      device.telemetry_configured=device.backend!=='openai'&&(!!file || !!(node?.ssh && node.telemetry_service!==null));
      device.telemetry_source=file?'file':device.telemetry_configured?'journal':null;
      if(file) {
        if(!readers.has(w.id)) readers.set(w.id,{node,signature:signature(w.id),reader:new FileLogReader(device,file,save)});
        readers.get(w.id).reader.poll();
        continue;
      }
      if(device.telemetry_configured && !readers.has(w.id)) {
        // Validate before any dynamic journal-reader command is constructed.
        if(!/^[a-zA-Z0-9][\w.@-]{0,252}$/.test(node.ssh) || !/^[\w@.-]+\.service$/.test(node.telemetry_service || 'ds4-vision-q2.service')) {device.telemetry_configured=false;continue;}
        const reader=new JournalReader(device);
        readers.set(w.id,{node,signature:signature(w.id),reader}); follow(node,device,reader);
      }
    }
  }
  function readEvents() {
    const log = path.join(path.dirname(config.state_file), 'gateway.log');
    let fd;
    try {
      fd = fs.openSync(log, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const s = fs.fstatSync(fd);
      if (!s.isFile()) throw new Error('Gateway event source is not a regular file');
      if (offset === null || inode !== s.ino || s.size < offset) {
        offset = Math.max(0, s.size - 262144); inode = s.ino; fragment = '';
        // Initial tail starts mid-line; skip that first fragment.
        if (offset) fragment = '!';
      }
      const length = Math.min(262144, s.size - offset);
      if (!length) return;
      const buf = Buffer.alloc(length);
      const bytes = fs.readSync(fd, buf, 0, length, offset);
      offset += bytes;
      const lines = (fragment + buf.subarray(0, bytes).toString('utf8')).split('\n'); fragment = lines.pop();
      for (const line of lines) {
        try { const e = safeGatewayEvent(JSON.parse(line)); if (e) {events.push(e);attribution.acceptGateway(e);} } catch { /* partial line */ }
      }
      events = events.slice(-100);
      if (fragment.length > 1048576) fragment = '!';
    } catch { /* Status works even before a safe local gateway log exists. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  async function poll() {
    if (polling) return;
    polling = true; readEvents();requestHistory.poll();fleetSpeed.poll();tokenLedger.poll();performanceHistory.poll();ratePeaks.poll();
    if(continuityEnabled(config))try{
      const response=await fetch(`http://127.0.0.1:${config.port}/continuity/status`,{headers:{authorization:`Bearer ${config.api_key}`},signal:AbortSignal.timeout(3000)});
      if(!response.ok)throw new Error();continuityDoor=continuityDoorForDisplay(await response.json());continuityDoorError=continuityDoor?null:'Unsupported continuity door';
    }catch{continuityDoorError='Continuity door status unavailable';}
    try {
      const r = await fetch(`http://127.0.0.1:${config.port}/gateway/status`, { headers: { authorization: `Bearer ${config.api_key}` }, signal: AbortSignal.timeout(3000) });
      if (!r.ok) throw new Error('Status unavailable');
      const s = await r.json();
      if (s.version !== 1 || !Array.isArray(s.workers)) throw new Error('Unsupported gateway');
      gateway = { genie_thinking:safeGenieThinking(s.genie_thinking),genie_capabilities:s.genie_capabilities,genie_flexible_assignment:s.genie_flexible_assignment===true,genie_admission_version:s.genie_admission_version===1?1:null,model: s.model,model_routes:s.model_routes&&typeof s.model_routes==='object'?s.model_routes:null, context_length: s.context_length,direct_reserve_control:s.direct_reserve!==undefined,direct_reserve_enabled:s.direct_reserve?.enabled===true,direct_reserve_reserved:s.direct_reserve?.reserved??[],queue_timeout_ms:s.queue_timeout_ms,conversation_turns:s.conversation_turns,conversation_turn_idle_ms:s.conversation_turn_idle_ms,request_timeout_ms:s.request_timeout_ms, archived:Array.isArray(s.archived)?s.archived.slice(0,1024).filter(id=>typeof id==='string'):[],
        // The load-balancing math panel reads these directly; they are bounded
        // numeric counters plus the last decision's candidate evidence.
        routing_time:s.routing_time&&typeof s.routing_time==='object'?s.routing_time:null,
        recipe_routing:s.recipe_routing&&typeof s.recipe_routing==='object'?{soft_decode_slots:Number.isSafeInteger(s.recipe_routing.soft_decode_slots)?s.recipe_routing.soft_decode_slots:null,prefix_affinity_enabled:s.recipe_routing.prefix_affinity_enabled===true,prefix_cache_size:Number.isSafeInteger(s.recipe_routing.prefix_cache_size)?s.recipe_routing.prefix_cache_size:0,system_prefix_cache_size:Number.isSafeInteger(s.recipe_routing.system_prefix_cache_size)?s.recipe_routing.system_prefix_cache_size:0,system_prefix_hits:Number.isSafeInteger(s.recipe_routing.system_prefix_hits)?s.recipe_routing.system_prefix_hits:0,session_prompts_tracked:Number.isSafeInteger(s.recipe_routing.session_prompts_tracked)?s.recipe_routing.session_prompts_tracked:0,warm_short_delta_fast_paths:Number.isSafeInteger(s.recipe_routing.warm_short_delta_fast_paths)?s.recipe_routing.warm_short_delta_fast_paths:0,compaction_rehomes:Number.isSafeInteger(s.recipe_routing.compaction_rehomes)?s.recipe_routing.compaction_rehomes:0,pruned_sessions:Number.isSafeInteger(s.recipe_routing.pruned_sessions)?s.recipe_routing.pruned_sessions:0}:null,
        routing_v2:s.routing_v2&&typeof s.routing_v2==='object'?{decisions_enabled:s.routing_v2.decisions_enabled===true,lanes:Array.isArray(s.routing_v2.lanes)?s.routing_v2.lanes:[],hysteresis_seconds:s.routing_v2.hysteresis_seconds??null,probe_after_seconds:s.routing_v2.probe_after_seconds??null,sample_ttl_seconds:s.routing_v2.sample_ttl_seconds??null,fleet_output_median_tokens:s.routing_v2.fleet_output_median_tokens??null,storage_error:typeof s.routing_v2.storage_error==='string'?s.routing_v2.storage_error:null,notice:typeof s.routing_v2.notice==='string'?s.routing_v2.notice:null,min_prompt_tokens:s.routing_v2.min_prompt_tokens??null,min_sample_seconds:s.routing_v2.min_sample_seconds??null,max_plausible_tps:s.routing_v2.max_plausible_tps??null,peer_ratio:s.routing_v2.peer_ratio??null,rejected_samples:Number.isSafeInteger(s.routing_v2.rejected_samples)?s.routing_v2.rejected_samples:0,suspect_lanes:Array.isArray(s.routing_v2.suspect_lanes)?s.routing_v2.suspect_lanes.filter(x=>typeof x==='string').slice(0,64):[],last:s.routing_v2.last&&typeof s.routing_v2.last==='object'?s.routing_v2.last:null}:null,
        routing_shadow:s.routing_shadow&&typeof s.routing_shadow==='object'?{enabled:s.routing_shadow.enabled===true,mode:typeof s.routing_shadow.mode==='string'?s.routing_shadow.mode:null,predictor:typeof s.routing_shadow.predictor==='string'?s.routing_shadow.predictor:null,evaluations:Number.isSafeInteger(s.routing_shadow.evaluations)?s.routing_shadow.evaluations:0,would_move:Number.isSafeInteger(s.routing_shadow.would_move)?s.routing_shadow.would_move:0,insufficient_evidence:Number.isSafeInteger(s.routing_shadow.insufficient_evidence)?s.routing_shadow.insufficient_evidence:0,skipped:Number.isSafeInteger(s.routing_shadow.skipped)?s.routing_shadow.skipped:0,errors:Number.isSafeInteger(s.routing_shadow.errors)?s.routing_shadow.errors:0,last:s.routing_shadow.last&&typeof s.routing_shadow.last==='object'?{reason:typeof s.routing_shadow.last.reason==='string'?s.routing_shadow.last.reason:null,verdict:typeof s.routing_shadow.last.verdict==='string'?s.routing_shadow.last.verdict:null,source:typeof s.routing_shadow.last.source==='string'?s.routing_shadow.last.source:null,alternative:typeof s.routing_shadow.last.alternative==='string'?s.routing_shadow.last.alternative:null,saving_ms:Number.isFinite(s.routing_shadow.last.saving_ms)?s.routing_shadow.last.saving_ms:null}:null}:null,
        session_transplant:sessionTransplantForDisplay(s.session_transplant),
        placement_policy:typeof s.placement_policy==='string'?s.placement_policy:null,
        capacity_basis:typeof s.capacity_basis==='string'?s.capacity_basis:null,
        routing_capacity:Array.isArray(s.routing_metrics)?s.routing_metrics.flatMap(row=>row&&typeof row.id==='string'&&row.metrics&&typeof row.metrics==='object'?[{id:row.id,connected:row.metrics.connected===true,source:typeof row.metrics.source==='string'?row.metrics.source:null,model_ids:Array.isArray(row.metrics.model_ids)?row.metrics.model_ids.filter(x=>typeof x==='string').slice(0,8):[],live_rate_scope:typeof row.metrics.live_rate_scope==='string'?row.metrics.live_rate_scope:null,prefill_rate_scope:typeof row.metrics.prefill_rate_scope==='string'?row.metrics.prefill_rate_scope:null,phase:typeof row.metrics.phase==='string'?row.metrics.phase:null,phase_basis:typeof row.metrics.phase_basis==='string'?row.metrics.phase_basis:null,running:Number.isFinite(row.metrics.running)?row.metrics.running:null,waiting:Number.isFinite(row.metrics.waiting)?row.metrics.waiting:null,error:typeof row.metrics.error==='string'?row.metrics.error.slice(0,120):null}]:[]):null,
        total: s.total, healthy: s.healthy, available: s.available, active: s.active, queued: s.queued, draining: s.draining, dataset:s.dataset,recovery:s.recovery,protections:s.protections,agent_api_version:s.agent_api_version,maintenance_lock_version:s.maintenance_lock_version,client_watch_version:s.client_watch_version,client_watch:clientWatchForDisplay(s.client_watch),pi_client_version:1,pi_client:piClientForDisplay(s.pi_client),
        continuity:continuityForDisplay(s.continuity),
        workers: s.workers.map(w => ({ id: w.id, physical_machines:machinesFor(w.id,config), is_healthy: w.is_healthy, drained: w.drained, archived:w.archived===true, quarantine:safeQuarantine(w.quarantine), load: w.load, admission:safeAdmission(w.admission), max_concurrent_requests:Number.isSafeInteger(w.max_concurrent_requests)&&w.max_concurrent_requests>0?w.max_concurrent_requests:1, slot_activity:Array.isArray(w.slot_activity)?w.slot_activity.slice(0,64).map(row=>({slot:Number.isSafeInteger(row?.slot)?row.slot:null,state:['active','idle','reserved'].includes(row?.state)?row.state:'unknown',phase:['prefill','decode','unknown'].includes(row?.phase)?row.phase:null})).filter(row=>row.slot!==null):[], execution_capacity: w.execution_capacity&&typeof w.execution_capacity==='object'?{gateway_admissions:Number.isSafeInteger(w.execution_capacity.gateway_admissions)?w.execution_capacity.gateway_admissions:null,engine_execution:Number.isSafeInteger(w.execution_capacity.engine_execution)?w.execution_capacity.engine_execution:null,source:typeof w.execution_capacity.source==='string'?w.execution_capacity.source:null,manual_execution:Number.isSafeInteger(w.execution_capacity.manual_execution)?w.execution_capacity.manual_execution:null,manual_identity:typeof w.execution_capacity.manual_identity==='string'?w.execution_capacity.manual_identity:null,manual_stale:w.execution_capacity.manual_stale===true,running:Number.isFinite(w.execution_capacity.running)?w.execution_capacity.running:null,waiting:Number.isFinite(w.execution_capacity.waiting)?w.execution_capacity.waiting:null,effective_dispatch:Number.isSafeInteger(w.execution_capacity.effective_dispatch)?w.execution_capacity.effective_dispatch:null,mismatch:w.execution_capacity.mismatch===true,unvalidated:w.execution_capacity.unvalidated===true}:null, queued: w.queued, active_seconds: w.active_seconds, completed: w.completed, failed: w.failed, assigned_sessions: w.assigned_sessions,
          gateway_drained:w.gateway_drained,recovery_waiting:Number.isSafeInteger(w.recovery_waiting)?w.recovery_waiting:0,operator_paused:w.operator_paused,holds:Array.isArray(w.holds)?w.holds.slice(0,1024).map(h=>({id:h.id,owner_id:h.owner_id,created_at:h.created_at})):[],maintenance_locks:Array.isArray(w.maintenance_locks)?w.maintenance_locks.slice(0,1024).flatMap(l=>typeof l.id==='string'&&typeof l.name==='string'&&Number.isFinite(l.created_at)?[{id:l.id,name:l.name.slice(0,64),created_at:l.created_at,review_at:Number.isFinite(l.review_at)?l.review_at:null,control_channel:typeof l.control_channel==='string'?l.control_channel:null}]:[]):[],
          last_operator_action:w.last_operator_action&&['pause','resume'].includes(w.last_operator_action.action)&&typeof w.last_operator_action.time==='string'&&Number.isFinite(Date.parse(w.last_operator_action.time))&&typeof w.last_operator_action.control_channel==='string'&&/^[a-z][a-z0-9_]{0,31}$/.test(w.last_operator_action.control_channel)?{action:w.last_operator_action.action,time:w.last_operator_action.time,control_channel:w.last_operator_action.control_channel}:null,
          oldest_queue_seconds:w.oldest_queue_seconds??null,oldest_queue_remaining_seconds:w.oldest_queue_remaining_seconds??null,
          context_length:Number.isSafeInteger(w.context_length)?w.context_length:null, served_model:typeof w.served_model==='string'?w.served_model:null, requested_thinking: safeRequestedThinking(w.requested_thinking), last_requested_thinking: safeRequestedThinking(w.last_requested_thinking), direct_reserved:w.direct_reserved===true,
          health_probe_deferred:Number.isSafeInteger(w.health_probe_deferred)?w.health_probe_deferred:0,
          health_state_source:['model_probe','recent_upstream_progress'].includes(w.health_state_source)?w.health_state_source:null,
          management_path:safeManagementPath(w.management_path),
          probe_error:['PROBE_TIMEOUT','busy_probe_deferred','ECONNREFUSED','ECONNRESET','EHOSTUNREACH','ENETUNREACH','model_or_context_mismatch','invalid_model_response'].includes(w.probe_error)?w.probe_error:null,
          last_probe:typeof w.last_probe==='string'&&Number.isFinite(Date.parse(w.last_probe))?w.last_probe:null,
          last_request_finished_at: typeof w.last_request_finished_at === 'string' && Number.isFinite(Date.parse(w.last_request_finished_at)) ? w.last_request_finished_at : null })) };
      gatewayAt = Date.now(); gatewayError = null;
      slotHistory.observe(s.workers, Date.now());
      syncDevices(s.workers);
      endpointTelemetry.useShared(s.routing_metrics);
      hardware.poll();
      // Keep installed static targets intact. Only the local core supplies new
      // setup enrollments; an older core can continue without this endpoint.
      void sparkInspection?.refresh().catch(()=>{});

    } catch { gatewayError = 'Gateway status unavailable; last snapshot is stale'; }
    finally { activity.update([...devices.values()].map(d=>({...d,endpoint_metrics:endpointTelemetry.snapshot(d.id)})),gateway?.workers||[],Date.now(),!!gatewayError);if(config.control_socket&&gateway?.direct_reserve_enabled){const rows=(gateway?.workers??[]).filter(w=>!w.drained&&!w.quarantine).map(w=>{const e=endpointTelemetry.snapshot(w.id);return {id:w.id,connected:e?.connected===true,running:e?.running??0,at:e?.at??0};}).filter(r=>r.running>0||r.connected);void workerControl(config.control_socket,'/direct-activity',{rows:rows.filter(r=>r.running>0).length?rows:[]},{channel:'dashboard'}).catch(()=>{});}polling = false; }
  }
  const started = Date.now();
  const managementEnabled = config.ui_worker_management === true && !!config.control_socket;
  const sparkInspection=managementEnabled?sparkInspectionSync(config,()=>workerControl(config.control_socket,'/spark-services')):null;
  const serverRecords=new ServerRecords(config.server_records_directory);
  let cachedSnapshot=null,snapshotAt=0;
  const snapshot = () => {
    const now=Date.now();if(cachedSnapshot&&now-snapshotAt<500)return cachedSnapshot;
    snapshotAt=now;
    const hardwareMachines=physicalMachines.map(id=>({id,hardware:hardware.snapshot(id)}));
    const ringWatchdog=ringMetadata.available?readWatchdogState({metadata:ringMetadata,runtimeDir:path.dirname(config.state_file),now}):null;
    const ringDevices=[...devices.values()].map(d=>({id:d.id,endpoint_metrics:endpointTelemetry.snapshot(d.id)}));
    const ringConsole=ringConsoleForDisplay({metadata:ringMetadata,gateway,hardwareMachines,devices:ringDevices,watchdog:ringWatchdog,now,speed:id=>fleetSpeed.workerRates(id,now),prefill:id=>requestHistory.prefillProfile(id,now),clockCeiling:hardware.config.clock_ceiling_mhz});
    return cachedSnapshot=({server_records:serverRecords.snapshot(gateway?.workers?.map(w=>w.id)??[]),service:'dwarf-star-gate-dashboard', version: 1, time: now, started, read_only: !managementEnabled, worker_management:managementEnabled, gateway, gateway_at: gatewayAt, gateway_error: gatewayError, telemetry_error: writeError,monitoring_history:monitoringHistory.snapshot(),temperature_history:temperatureHistory.meta(),slot_history:slotHistory.snapshot(now),
    ring_console:ringConsole,
    clock_caps:clockControl?.snapshot()??null,
    token_ledger:tokenLedger.snapshot(now),
    continuity_door:continuityDoor,continuity_door_error:continuityDoorError,rate_peaks:ratePeaks.snapshot(),cache_continuity:requestHistory.cacheSnapshot(),generation_alerts:requestHistory.generationEvidence.snapshot(),
    performance_lights:performanceHistory.snapshot(Date.now(),[...devices.values()].map(d=>({...d.snapshot(),connected:d.connected&&!gatewayError,active:performanceActive(d,gateway?.workers?.find(w=>w.id===d.id))}))),
    fleet_power:powerTools?{enabled:isCapabilityEnabled('fleet_power'),control:true}:null,
    fleet_machines:powerWorkers().map(id=>({id,machine:machineGroup(id),scripts:['status','start','stop']})),
    // Archived services stay enrolled (scripts, sessions and history survive) but
    // leave the main Fleet view. The dashboard passes this set through to the UI
    // so the toggle can reveal them in place.
    archived_workers:gateway?.archived??[],
    hardware_clock_ceiling_mhz:(()=>{const ceiling=hardware.config.clock_ceiling_mhz;return Number.isFinite(ceiling)?ceiling:null;})(),
    normalized_speed:(()=>{try{const ids=(gateway?.workers??[]).map(w=>w.id);return ids.map(id=>({id,...(requestHistory.normalizedDecode(id,now)??{samples:0,buckets:[]})}));}catch{return [];}})(),
    hardware_machines:hardwareMachines,
    devices: [...devices.values()].map(d => ({...d.snapshot(),rolling_rates:fleetSpeed.workerRates(d.id),activity:activity.get(d.id),activity_markers:activity.getMarkers(d.id),hardware:hardware.snapshot(d.id),endpoint_metrics:(()=>{const value=endpointTelemetry.snapshot(d.id);if(!value)return null;const {request_rows,...display}=value;return display;})()})), events, attribution:attribution.snapshot(), notes: 'Engine-log rates are measurements from configured log collectors; OpenAI endpoint rates have separately labeled scopes. Cache counts cover observed prompt starts, not lifetime requests. Raw prompts and responses are excluded.' });
  };
  const isTesting=()=>continuityEnabled(config)&&testingSuspended(testingModeFile(config));
  const isCapabilityEnabled=key=>gateway?.genie_capabilities?.[key]!==false;
  operations=createOperationService(config,{directory:path.join(path.dirname(config.state_file),'genie','operations'),isTesting,isEnabled:()=>isCapabilityEnabled('server_changes')});
  const powerResolveEndpoint=managementEnabled?async worker=>{
    const registry=await workerControl(config.control_socket,'/workers',undefined,{channel:'dashboard'});
    const row=(registry?.workers??[]).find(w=>w.id===worker);
    if(!row?.url)return null;
    let headers={};try{headers=endpointHeaders(row);}catch{headers={};}
    return {url:row.url,headers,model:row.served_model};
  }:null;
  const rawPowerRunner=managementEnabled?createPowerRunner({verify:createReadinessVerifier({resolveEndpoint:powerResolveEndpoint})}):null;
  const recipeTrials=managementEnabled?createRecipeTrials({config,powerBusy:id=>rawPowerRunner.busy(id)}):null;
  const powerRunner=rawPowerRunner?{...rawPowerRunner,busy:id=>rawPowerRunner.busy(id)||recipeTrials.busy(id)}:null;
  const powerTools=managementEnabled?createFleetPowerService({runner:powerRunner,receiptDirectory:path.join(path.dirname(config.state_file),'genie','power-actions'),recipes:recipeTrials,read:()=>readService('gateway',config),isTesting,isEnabled:()=>isCapabilityEnabled('fleet_power'),directRunning:id=>{const s=endpointTelemetry.snapshot(id);return s?.connected&&Date.now()-s.at<10000&&Number.isFinite(s.running)&&Number.isFinite(s.waiting)?s.running+s.waiting:null;},catalogue:()=>fleetCatalogue(),control:(route,body)=>workerControl(config.control_socket,route,body,{channel:'gate_genie'})}):null;
  const nativeMedia=createNativeMediaStatus(config);
  const fleetCatalogue=async()=>{const s=snapshot();let media={workloads:[],native_engines:[]};try{if(managementEnabled&&config.control_socket){const value=await workerControl(config.control_socket,'/media-jobs',undefined,{channel:'dashboard'});media={...fleetMediaWorkloads(value),native_engines:nativeMedia?.(value)??[]};}}catch{/* Media evidence stays empty; the catalogue stays truthful about what it could observe. */}return buildCatalogue({members:s.fleet_machines??[],workers:s.gateway?.workers??[],devices:s.devices??[],media,routes:s.gateway?.model_routes??{},now:Date.now()});};

  const ringMediaPlan=input=>planRingMedia({rings:(ringMetadata.rings??[]).map(ring=>({...ring,watchdog:{mode_aware:ringMetadata.watchdog?.mode_aware===true}})),...input,now:Date.now()});
  const server = createDashboard(snapshot, {assetsDirectory:path.join(here,'ui'), management:managementEnabled ? {
    read:()=>workerControl(config.control_socket,'/workers',undefined,{channel:'dashboard'}),
    catalogue:()=>fleetCatalogue(),
    media:async()=>({...await workerControl(config.control_socket,'/media-jobs'),standard_setup:null}),
    nativeMedia,
    mediaFile:(req,res,route)=>proxyMediaFile(config,req,res,route),
    act:async(action,input)=>{if(action==='power'){if(input?.mode==='check')return powerTools.tool({...input,action:'power'});if(input?.power_action==='status'){void powerTools.tool({action:'power',worker:input.worker,power_action:'status',action_id:input.action_id}).catch(()=>{});return {started:true,worker:input.worker,power_action:'status'};}const check=await powerTools.tool({action:'power',mode:'check',worker:input.worker,power_action:input.power_action,action_id:input.action_id});void powerTools.tool({action:'power',worker:input.worker,power_action:input.power_action,action_id:input.action_id}).catch(()=>{});return {started:true,...check};}if(action==='media-video-submit')return submitVideoFromDashboard(config,input);if(action==='media-inspect')return createMediaResources(config,{isEnabled:()=>true}).inspect(input.worker_id,input.member);if(action==='media-setup')return workerControl(config.control_socket,'/genie-media-setup',input,{channel:'dashboard'});const value=await workerControl(config.control_socket,({'media-eligibility':'/media-host-eligibility','job-priority':'/set-job-priority',concurrency:'/set-worker-concurrency','kv-gate':'/set-kv-gate','execution-capacity':'/set-execution-capacity','direct-reserve':'/set-direct-reserve',add:'/add-worker',endpoint:'/edit-endpoint',test:'/check-endpoint',remove:'/remove-worker',archive:'/archive-worker',drain:'/drain-workers',resume:'/resume-workers',lock:'/maintenance-lock',unlock:'/release-maintenance-lock',fallbacks:'/set-ssh-fallbacks',context:'/set-context-limit','conversation-turns':'/set-conversation-turns','queue-timeout':'/set-queue-timeout','routing-margin':'/set-routing-margin',protection:'/set-protection',relocate:'/relocate-queued',recover:'/recover-worker','genie-capability':'/genie-capability','genie-thinking':'/set-genie-thinking','recovery-policy':'/recovery-policy','recovery-handback-policy':'/recovery-handback-policy','recovery-recheck':'/recovery-recheck'})[action],input,{channel:'dashboard'});if(action==='genie-capability'&&gateway)gateway.genie_capabilities=value;return value;},
  } : null, requestHistory:()=>({...requestHistory.snapshot(),dataset:(()=>{try{return snapshot()?.gateway?.dataset??null;}catch{return null;}})(),fleet_speed:fleetSpeed.snapshot(Date.now(),gateway?.workers?.map(worker=>worker.id)??[])}), temperatureHistory, ringMediaPlan, currentJobs:config.control_socket?{
    read:()=>workerControl(config.control_socket,'/current-jobs',undefined,{channel:'dashboard'}),
  }:null, testing:continuityEnabled(config)?{
    read:async()=>{const value=await doorControl(doorSocket(config),'/status');if(!value.testing)throw new Error('Testing mode not deployed');return {testing:value.testing,genie_draining:false,endpoint:`http://127.0.0.1:${config.port}/testing/v1`};},
    set:async enabled=>{const value=await doorControl(doorSocket(config),'/testing',{enabled});return {testing:value.testing,genie_draining:false,endpoint:`http://127.0.0.1:${config.port}/testing/v1`};},
  }:null, lanSharing:managementEnabled&&continuityEnabled(config)?{
    read:async()=>lanSharingDetails(await doorControl(doorSocket(config),'/lan-sharing'),config.port),
    set:async enabled=>lanSharingDetails(await doorControl(doorSocket(config),'/set-lan-sharing',{enabled}),config.port),
  }:null, powerTools, clockControl, clockRing, soul:createSoulStore(hermesHome(config)), brain:createBrainStore(hermesHome(config)), memory:createMemoryView(hermesHome(config))});
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  operations?.bind(server.address().port);
  await poll(); endpointTelemetry.poll(); const interval = setInterval(poll, 1000), endpointTimer=setInterval(()=>endpointTelemetry.poll(),1500), historyTimer=setInterval(()=>{monitoringHistory.save(activity,endpointTelemetry);temperatureHistory.save();},10000);
  const close = () => { monitoringHistory.save(activity,endpointTelemetry);temperatureHistory.save();endpointTelemetry.close(); closed = true; clearInterval(interval);clearInterval(endpointTimer);clearInterval(historyTimer);operations?.close();hardware.close(); for (const t of timers) clearTimeout(t); for (const child of children) child.kill(); server.closeAllConnections(); server.close(); process.removeListener('SIGTERM', close); process.removeListener('SIGINT', close); };

  process.once('SIGTERM', close); process.once('SIGINT', close);
  console.log(`Star Gate: http://127.0.0.1:${server.address().port} (${managementEnabled ? 'local worker controls' : 'read-only'})`);
  return { server, snapshot, close };
}
if (isMain(import.meta.url))
  runDashboard(process.argv[2]).catch(e => { console.error(e.message); process.exitCode = 1; });
