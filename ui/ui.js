import { capacity, phase } from './activity.js';
import { buildCatalogue } from './fleet-catalogue.js';
const $ = id => document.getElementById(id);
const fmt = n => Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 1 }) : '—';
const fmtWhole = n => Number.isFinite(n) ? Math.round(n).toLocaleString() : '—';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const age = (time, now) => !time ? 'no sample yet' : now - time < 5000 ? 'just now' : now - time < 60000 ? `${Math.floor((now-time)/1000)}s ago` : `${Math.floor((now-time)/60000)}m ago`;
const remaining = (time, now) => !time ? 'unknown' : time <= now ? 'expired' : time-now < 60000 ? `${Math.ceil((time-now)/1000)}s` : time-now < 3600000 ? `${Math.ceil((time-now)/60000)}m` : `${(Math.ceil((time-now)/360000)/10).toFixed(1).replace(/\.0$/,'')}h`;
const clock = t => {
  if(!['string','number'].includes(typeof t))return 'unknown';
  const date=new Date(t);
  return Number.isFinite(date.getTime())?date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }):'unknown';
};
const historyAxisTime = (t, span) => {
  const date=new Date(t);
  if(!Number.isFinite(date.getTime()))return 'unknown';
  return date.toLocaleString([], span>12*60*60*1000?{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}:{hour:'2-digit',minute:'2-digit'});
};
function knownWaiting(gateway,door) {
  const core=Number.isSafeInteger(gateway?.queued)&&gateway.queued>=0?gateway.queued:0;
  const held=door?.holding&&Number.isSafeInteger(door.held)&&door.held>=0?door.held:0;
  return {core,held,total:core+held};
}
function thinkingInfo(t) {
  if (!t) return { label:null, detail:'No thinking metadata observed.' };
  if (t.status === 'pending') return { label:null, detail:'Waiting for the request upload to finish.' };
  if (!['specified','not_specified'].includes(t.status)) return { label:null, detail:({capture_limit:'Upload exceeded the 8 MiB metadata observation budget. The full request still passes through unchanged.',encoded_body:'Encoded request body; not inspected.',invalid_json:'Request metadata could not be parsed.',incomplete_body:'Request upload did not finish.'})[t.reason] || 'Requested thinking metadata unavailable.' };
  const detail = Object.entries(t.fields || {}).map(([k,v])=>`${k}=${v}`).join('; ') || 'No thinking controls supplied';
  const requested=['chat_template_kwargs.reasoning_effort','reasoning_effort','reasoning.effort'].map(k=>t.fields?.[k]).find(v=>['none','minimal','low','medium','high','xhigh','max'].includes(v));
  const enabled=t.fields?.['chat_template_kwargs.enable_thinking']??t.fields?.enable_thinking;
  const mode=t.served?.basis==='ds4_request_rules' && ['none','minimal','low','medium','high','xhigh','max'].includes(t.served.mode) ? t.served.mode : null;
  const level=mode??requested??(typeof enabled==='boolean'?(enabled?'on':'off'):null);
  const shown=level==='none'?'Off':level?level.charAt(0).toUpperCase()+level.slice(1):null;
  return {label:shown,detail:`Requested: ${detail}. ${mode?'Serving mode derived from backend request rules and server context; not an engine-reported measurement.':'Effective engine mode is not reported; this is the requested setting only.'}`};
}
function thinkingIndicator(w, stale, now) {
  const current=thinkingInfo(w?.load?w.requested_thinking:w?.last_requested_thinking);
  let info=current,qualifier=stale?'Stale':w?.load?'':'Last';
  if(!current.label){const last=thinkingInfo(w?.last_requested_thinking);if(last.label){info=last;qualifier='Last';}}
  const scope=stale?'Stale snapshot.':w?.load?'Each concurrent request retains its own requested thinking settings; this is the oldest active request\'s metadata.':w?.last_request_finished_at?`Last request · ${age(Date.parse(w.last_request_finished_at),now)}.`:'No request observed yet.';
  return `<div class="requested-thinking" title="${esc(scope+' '+info.detail)}"><span class="label">Thinking:</span><strong>${esc(info.label??'—')}</strong>${qualifier?`<span class="thinking-scope">${qualifier}</span>`:''}${w?.load>1?`<span class="thinking-scope">${fmt(w.load)} active</span>`:''}</div>`;
}
function rateScales(devices,peaks,now){
  const scales=Object.fromEntries(['prefill','decode'].map(kind=>{
    const recorded=peaks?.[kind],values=[];
    if(Number.isFinite(recorded?.tps)&&recorded.tps>0&&Number.isFinite(recorded.time)&&recorded.time<=now)values.push(recorded.tps);
    for(const d of devices??[])for(const p of d.series??[])if(p.kind===kind&&Number.isFinite(p.tps)&&p.tps>0&&Number.isFinite(p.time)&&p.time<=now)values.push(p.tps);
    return [kind,values.length?values.reduce((max,value)=>Math.max(max,value),0):1];
  }));
  scales.detail=`Fleet record scale, seeded from retained engine chunk-speed telemetry and preserved across dashboard restarts; deleted history before tracking cannot be reconstructed. Historical scan: ${peaks?.history_status??'unavailable'}.${peaks?.persistence_error?' Peak persistence unavailable; new records may not survive restart.':''}${peaks?.malformed_lines?' Some historical rows could not be read.':''} No samples uses a 0–1 placeholder.`;
  return scales;
}
// Display-only trailing mean. Work on copies, retaining every raw observation.
// Sparse samples expire by timestamp; smoothing never borrows future values.
function smoothRates(samples) {
  let start=0,sum=0;
  return samples.map((sample,index)=>{
    if(index&&sample.scope!==samples[index-1].scope){start=index;sum=0;}
    sum+=sample.tps;
    while(start<index&&samples[start].time<=sample.time-20000)sum-=samples[start++].tps;
    return {...sample,tps:Math.max(0,sum/(index-start+1))};
  });
}
function chart(series, kind, now, ceiling) {
  const values = (series??[]).filter(s => s?.kind === kind && Number.isFinite(s.time) && Number.isFinite(s.tps) && s.tps>=0 && s.time<=now && now - s.time < 900000).sort((a,b)=>a.time-b.time);
  const max = Number.isFinite(ceiling)&&ceiling>0?ceiling:Math.max(1, ...values.map(s => s.tps));
  const groups=[];for(const sample of values){const current=groups.at(-1);if(!current||sample.time-current.at(-1).time>90000)groups.push([sample]);else current.push(sample);}
  const first=values[0],last=values.at(-1),leading=first&&first.time-(now-900000)>90000,trailing=last&&now-last.time>90000;
  const gapCount=Math.max(0,groups.length-1)+Number(!!leading)+Number(!!trailing),gapWidth=8;
  const durations=groups.map(g=>Math.max(1,g.at(-1).time-g[0].time)),total=durations.reduce((sum,n)=>sum+n,0);
  const available=294-gapCount*gapWidth,parts=[];let cursor=3,lastPoint=null;
  const marker=(x,ms,scope)=>{
    const label=`${Math.round(ms/1000)}s ${scope} collapsed. Idle-coloured separator marks missing rate measurements, not proof of idle; no interpolated speed.`;
    return `<g class="chart-gap" tabindex="0" role="img" aria-label="${label}"><title>${label}</title><line class="chart-gap-line" x1="${x.toFixed(1)}" y1="8" x2="${x.toFixed(1)}" y2="52"/></g>`;
  };
  // Give each missing interval one narrow separator. Only measured runs get
  // horizontal space; the x axis is deliberately not a shared wall-clock axis.
  if(!first)parts.push(marker(150,900000,'without rate samples'));
  if(leading){parts.push(marker(cursor+gapWidth/2,first.time-(now-900000),'before the first sample'));cursor+=gapWidth;}
  groups.forEach((rawGroup,index)=>{
    const group=smoothRates(rawGroup);
    if(index){parts.push(marker(cursor+gapWidth/2,group[0].time-groups[index-1].at(-1).time,'between rate measurements'));cursor+=gapWidth;}
    const width=available*durations[index]/total,start=group[0].time;
    const point=s=>`${(cursor+(group.length===1?width/2:(s.time-start)/durations[index]*width)).toFixed(1)},${(52-s.tps/max*44).toFixed(1)}`;
    lastPoint=point(group.at(-1)).split(',');
    parts.push(group.length===1?`<circle class="chart-point" cx="${lastPoint[0]}" cy="${lastPoint[1]}" r="2.5"/>`:`<polyline points="${group.map(point).join(' ')}"/>`);
    cursor+=width;
  });
  if(trailing)parts.push(marker(cursor+gapWidth/2,now-last.time,'since the last sample'));
  else if(lastPoint)parts.push(`<circle class="chart-last" cx="${lastPoint[0]}" cy="${lastPoint[1]}" r="3.2"/>`);
  return `<svg class="chart ${kind}" viewBox="0 0 300 60" preserveAspectRatio="none" role="img" aria-label="${kind} last 15 minutes, 20-second rolling average of samples, ${Number.isFinite(ceiling)&&ceiling>0?'shared':'sample'} speed scale zero to ${max} tokens per second; gaps collapsed to idle-coloured separators, horizontal positions are not wall-clock aligned"><line class="chart-grid" x1="0" y1="8" x2="300" y2="8"/><line class="chart-grid" x1="0" y1="30" x2="300" y2="30"/><line class="chart-baseline" x1="0" y1="52" x2="300" y2="52"/>${parts.join('')}</svg>`;
}
function hardwareMiniChart(series,value,ceiling,label,{now,gapMs=60000}={}){
  const rows=(series??[]).map(sample=>({time:sample.time,value:value(sample)})).filter(sample=>Number.isFinite(sample.time)&&Number.isFinite(sample.value)).sort((a,b)=>a.time-b.time),max=Math.max(1,ceiling??0,...rows.map(row=>row.value));
  const newest=now??rows.at(-1)?.time??Date.now(),from=newest-900000,point=row=>`${Math.max(0,(row.time-from)/900000*100).toFixed(1)},${(22-Math.min(1,row.value/max)*20).toFixed(1)}`;
  const groups=[];for(const row of rows.filter(row=>row.time>=from&&row.time<=newest)){const current=groups.at(-1);if(!current||row.time-current.at(-1).time>gapMs)groups.push([row]);else current.push(row);}
  return `<svg class="hardware-mini-chart" viewBox="0 0 100 24" preserveAspectRatio="none" role="img" aria-label="${esc(label)} over the last 15 minutes">${groups.map(group=>group.length===1?`<circle cx="${point(group[0]).split(',')[0]}" cy="${point(group[0]).split(',')[1]}" r="1.4"/>`:`<polyline points="${group.map(point).join(' ')}"/>`).join('')}</svg>`;
}
function temperatureHistoryChart(points,{value,critical=null,from,to,label}){
  const width=620,height=180,left=44,right=14,top=16,bottom=30;
  const rows=(points??[]).map(point=>({time:point.time,value:value(point)})).filter(row=>Number.isFinite(row.time)&&Number.isFinite(row.value)&&row.time>=from&&row.time<=to).sort((a,b)=>a.time-b.time);
  if(!rows.length)return `<p class="machine-history-empty">No ${esc(label.toLowerCase())} samples in this window.</p>`;
  const maxY=Number.isFinite(critical)&&critical>110?Math.ceil((critical+5)/10)*10:110;
  const x=t=>left+Math.max(0,Math.min(1,(t-from)/(to-from)))*(width-left-right);
  const y=v=>top+(1-Math.max(0,Math.min(maxY,v))/maxY)*(height-top-bottom);
  const groups=[];for(const row of rows){const current=groups.at(-1);if(!current||row.time-current.at(-1).time>5*60000)groups.push([row]);else current.push(row);}
  const lines=groups.map(group=>group.length===1?`<circle class="machine-history-point" cx="${x(group[0].time).toFixed(1)}" cy="${y(group[0].value).toFixed(1)}" r="2.4"/>`:`<polyline class="machine-history-line" points="${group.map(row=>`${x(row.time).toFixed(1)},${y(row.value).toFixed(1)}`).join(' ')}"/>`).join('');
  const grid=[0,25,50,75,100].map(v=>`<line class="machine-history-grid" x1="${left}" y1="${y(v).toFixed(1)}" x2="${width-right}" y2="${y(v).toFixed(1)}"/><text class="machine-history-axis" x="${left-6}" y="${(y(v)+3).toFixed(1)}" text-anchor="end">${v}</text>`).join('');
  const criticalLine=Number.isFinite(critical)&&critical<=maxY?`<line class="machine-history-critical" x1="${left}" y1="${y(critical).toFixed(1)}" x2="${width-right}" y2="${y(critical).toFixed(1)}"/><text class="machine-history-critical-label" x="${width-right}" y="${(y(critical)-4).toFixed(1)}" text-anchor="end">kernel critical ${fmt(critical)}°C</text>`:'';
  const ticks=[from,from+(to-from)/3,from+2*(to-from)/3,to].map((t,i)=>`<text class="machine-history-axis" x="${x(t).toFixed(1)}" y="${height-8}" text-anchor="${i===0?'start':i===3?'end':'middle'}">${esc(historyAxisTime(t,to-from))}</text>`).join('');
  return `<svg class="machine-history-chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)} over ${esc(historyAxisTime(from,to-from))} to ${esc(historyAxisTime(to,to-from))}; one-minute peak, 0 to ${maxY} degrees Celsius; gaps are not interpolated"><title>${esc(label)} · one-minute peak · 0–${maxY} °C</title>${grid}${criticalLine}${lines}${ticks}</svg>`;
}
function machineHistoryMarkup(snapshot,now){
  if(!snapshot||snapshot.schema!==1)return '<p class="machine-history-empty">Temperature history is unavailable.</p>';
  const points=snapshot.points??[],sensors=snapshot.sensors??[],hours=snapshot.hours??24,from=now-hours*60*60*1000,last=snapshot.last_sample_at;
  const ageText=last?age(last,now):'no sample';
  const status=snapshot.status==='stale'?`No sample in the last 5 minutes; last ${ageText}.` : snapshot.status==='ready'?`Last sample ${ageText}.` : 'No sample in this window.';
  const samples=points.reduce((sum,point)=>sum+(point.samples??1),0);
  const thermalState=points.at(-1)?.thermal_state;
  const stateLabel=Number.isInteger(thermalState)?['nominal','fair','serious','critical'][thermalState]:null;
  const throttle=points.some(point=>point.thermal_throttling===true);
  const summary=`<p class="machine-history-summary"><strong>${esc(status)}</strong> ${samples?`${fmt(samples)} sample${samples===1?'':'s'} · one-minute peak.`:'The collector records one point per minute when this machine reports.'}${stateLabel?` macOS thermal verdict: ${esc(stateLabel)}.`:''}${throttle?' GPU thermal throttling was flagged in at least one sample.':''}${points.length?' Gaps stay empty; no cooling diagnosis is inferred.':''}</p>`;
  if(!points.length)return summary;
  const chartFor=(scope,label)=>{
    const rows=sensors.filter(sensor=>sensor.scope===scope);
    if(!rows.length)return '';
    const critical=rows.map(row=>row.critical_celsius).filter(Number.isFinite).sort((a,b)=>b-a)[0]??null;
    const latest=rows.reduce((best,row)=>Number.isFinite(row.last_celsius)&&(!best||row.last_celsius>best.last_celsius)?row:best,null);
    const peak=rows.reduce((best,row)=>Number.isFinite(row.max_celsius)&&(!best||row.max_celsius>best.max_celsius)?row:best,null);
    const value=point=>{const values=(point.temperatures??[]).filter(row=>row.scope===scope).map(row=>row.celsius).filter(Number.isFinite);return values.length?Math.max(...values):null;};
    return `<div class="machine-history-chart"><div class="machine-history-chart-head"><strong>${esc(label)}</strong><span>${latest?`latest ${fmt(latest.last_celsius)} °C · ${hours}h peak ${fmt(peak?.max_celsius)} °C`:'no reading'}</span></div>${temperatureHistoryChart(points,{value,critical,from,to:now,label})}<small>${critical!==null&&latest?`Kernel critical trip ${fmt(critical)} °C; ${fmt(critical-latest.last_celsius)} °C margin at the latest reading.`:critical!==null?'Kernel critical trip reported, but the latest sensor reading is unavailable.':'Kernel critical trip not reported; no heat warning is inferred.'}</small></div>`;
  };
  const charts=[chartFor('gpu','GPU temperature')];
  const board=sensors.filter(sensor=>sensor.scope==='board');
  if(board.length)charts.push(chartFor('board',`Board/ACPI temperature · highest of ${board.length} zone${board.length===1?'':'s'}`));
  const cpu=sensors.filter(sensor=>sensor.scope==='cpu');
  if(cpu.length)charts.push(chartFor('cpu','CPU temperature'));
  return summary+(charts.filter(Boolean).join('')||'<p class="machine-history-empty">No chartable temperature sensor is present; the thermal verdict is shown above.</p>');
}
function temperatureMarkup(h,now){
  const current=h.temperature_current,temps=current?.temperatures??[];
  const reading=temps.find(row=>row.scope==='gpu')??temps.find(row=>row.scope==='cpu');
  const stale=!h.temperature_at||now-h.temperature_at>120000||h.temperature_state!=='connected';
  const label=reading?`${reading.scope==='cpu'?'CPU ':''}${fmtWhole(reading.celsius)}°C`:'°C —';
  const flag=current?.thermal_throttling;
  const detail=`${reading?`${reading.scope.toUpperCase()} sensor ${reading.sensor}, ${fmt(reading.celsius)} °C, sampled ${clock(reading.time)}.`:'No supported temperature sensor reading.'} ${stale?'Reading unavailable or stale.':''} Reported GPU thermal throttling: ${typeof flag==='boolean'?(flag?'active':'not active'):'unknown'}. Temperature alone does not establish throttling or dust buildup. Ambient temperature is unknown. Compare temperature, GPU activity and GPU clock at similar load before investigating cooling; CPU temperature is not a GPU temperature substitute.`;
  const clockRows=(h.series??[]).filter(row=>Number.isFinite(row.time)&&row.time>=now-900000&&row.time<=now&&Number.isFinite(row.clock_mhz));
  const clockCeiling=Math.max(1,...clockRows.map(row=>row.clock_mhz));
  const clockPlot=clockRows.length?`<strong>GPU clock · 0–${fmtWhole(clockCeiling)} MHz</strong>${hardwareMiniChart(clockRows,row=>row.clock_mhz,clockCeiling,'GPU clock in MHz',{now})}`:'<strong>GPU clock · unavailable</strong><p>No GPU clock samples in this time window.</p>';
  const plots=reading?`<div><strong>${esc(reading.scope.toUpperCase())} temperature · 0–150 °C</strong>${hardwareMiniChart(h.temperature_series,row=>row.temperatures?.find(t=>t.sensor===reading.sensor)?.celsius,150,'sensor temperature in Celsius',{now,gapMs:120000})}</div><div><strong>GPU activity · 0–100%</strong>${hardwareMiniChart(h.series,row=>row.accelerator_activity_pct,100,'GPU activity percent',{now})}</div><div>${clockPlot}</div><small>Shared wall-clock axis: ${clock(now-900000)} to ${clock(now)}. Each chart has its own labelled vertical scale. Gaps remain empty; no automatic correlation or cooling diagnosis is inferred.</small>`:'';
  return `<button type="button" class="temperature-reading${stale?' stale':''}" data-light-chart="${esc(plots)}" data-light="temperature" data-light-title="Temperature evidence" data-light-detail="${esc(detail)}">${esc(label)}${reading?hardwareMiniChart((h.temperature_series??[]).filter(row=>row.time<=now),row=>row.temperatures?.find(t=>t.sensor===reading.sensor)?.celsius,150,`${reading.scope} temperature in Celsius, scale 0 to 150`,{now,gapMs:120000}):''}</button>`;
}
function hardwareMarkup(h,now){
  if(!h?.configured)return '';
  const current=h.current??{},stale=h.state==='stale'||!h.last_sample_at||now-h.last_sample_at>60000,series=h.series??[];
  const memoryPct=Number.isFinite(current.memory_used_bytes)&&Number.isFinite(current.memory_total_bytes)&&current.memory_total_bytes>0?100*current.memory_used_bytes/current.memory_total_bytes:null;
  const activity=current.accelerator_activity_pct,power=current.power_watts,clockMhz=current.clock_mhz;
  const powerMax=Math.max(100,Math.ceil(Math.max(0,...series.map(sample=>sample.power_watts??0))/50)*50);
  const status=({waiting:'waiting for first sample',connecting:'connecting',disconnected:String(h.reason??'adapter unavailable').replaceAll('_',' '),stale:'sample stale',connected:`sample ${age(h.last_sample_at,now)}`})[stale?'stale':h.state]??'unavailable';
  const item=(kind,label,display,chart,secondary,detail)=>`<div class="hardware-reading ${kind}${stale?' stale':''}" title="${esc(`${detail} · ${status}`)}"><span>${label}</span><strong>${display}</strong>${chart}<small>${secondary}</small></div>`;
  return `<div class="hardware-strip" aria-label="Read-only hardware telemetry; ${esc(status)}">${item('memory','RAM',Number.isFinite(memoryPct)?fmtWhole(memoryPct)+'%':'—',hardwareMiniChart(series,s=>Number.isFinite(s.memory_used_bytes)&&Number.isFinite(s.memory_total_bytes)&&s.memory_total_bytes>0?100*s.memory_used_bytes/s.memory_total_bytes:null,100,'host memory used'),current.memory_scope==='host_unified'?'unified host':'host',current.memory_scope==='host_unified'?'Unified host memory used; not dedicated GPU RAM':'Host memory used')}${item('accelerator','GPU',Number.isFinite(activity)?fmtWhole(activity)+'%':'—',hardwareMiniChart(series,s=>s.accelerator_activity_pct,100,'accelerator activity'),`${Number.isFinite(clockMhz)?`${fmtWhole(clockMhz)} MHz${current.clock_scope==='sm'?' SM':''}`:'clock —'} ${temperatureMarkup(h,now)}`,current.accelerator_scope==='gpu_kernel_time'?'Share of the sample period with GPU kernels executing':'Accelerator activity')}${item('power','POWER',Number.isFinite(power)?fmtWhole(power)+' W':'—',hardwareMiniChart(series,s=>s.power_watts,powerMax,'measured power draw'),current.power_scope==='compute_module'?'compute module':current.power_scope==='system'?'whole system':current.power_scope==='gpu_only'?'GPU only':'scope —',current.power_scope==='compute_module'?'Measured compute-module power used for energy integration':current.power_scope==='system'?'Measured whole-system power used for energy integration':current.power_scope==='gpu_only'?'Measured GPU power only; excluded from whole-machine energy estimates':'Power unavailable; no TDP estimate is substituted')}</div>`;
}
// Physical machine temperature and clock, read-only. A Spark's ACPI zones expose
// the kernel's own critical trip point (104.8 °C on the current fleet); the card
// reports the margin to that trip, never an invented "normal" band. Apple
// machines keep macOS's own thermal verdict because Apple publishes no numeric
// throttle temperature.
const MACHINE_CRITICAL_MARGIN = 5, MACHINE_STALE_MS = 120000;
function machineHeat(temp, clock, ceiling, macVerdict, critical) {
  if (macVerdict !== undefined) {
    if (macVerdict === 0) return { key: 'ok', label: 'nominal', reason: 'macOS reports the system thermally nominal.' };
    if (macVerdict === 1) return { key: 'warn', label: 'thermal pressure: fair', reason: 'macOS reports thermal pressure “fair” — the system is actively managing heat. Normal under sustained inference; sustained readings here merit a look.' };
    if (macVerdict === 2 || macVerdict === 3) return { key: 'critical', label: `thermal pressure: ${macVerdict === 2 ? 'serious' : 'critical'}`, reason: `macOS reports thermal pressure “${macVerdict === 2 ? 'serious' : 'critical'}” — the system is throttling or near it. Investigate now.` };
    return { key: 'unknown', label: 'no verdict', reason: 'Apple publishes no throttle temperature and macOS gave no thermal verdict this sample, so the colour stays neutral instead of guessing.' };
  }
  if (!Number.isFinite(temp)) return { key: 'unknown', label: 'no reading', reason: 'No temperature sample has arrived yet.' };
  if (Number.isFinite(critical)) {
    const margin = critical - temp;
    if (margin <= MACHINE_CRITICAL_MARGIN) return { key: 'critical', label: 'at critical trip', reason: `${fmtWhole(temp)} °C is ${fmt(margin)} °C from the kernel critical trip ${fmt(critical)} °C. Investigate cooling now.` };
    if (Number.isFinite(clock) && Number.isFinite(ceiling) && clock > ceiling) return { key: 'warn', label: 'clock above ceiling', reason: `${fmtWhole(clock)} MHz exceeds the declared ${fmtWhole(ceiling)} MHz ceiling.` };
    return { key: 'ok', label: 'below critical trip', reason: `${fmtWhole(temp)} °C is ${fmt(margin)} °C below the kernel critical trip ${fmt(critical)} °C.` };
  }
  if (Number.isFinite(clock) && Number.isFinite(ceiling) && clock > ceiling) return { key: 'warn', label: 'clock above ceiling', reason: `${fmtWhole(clock)} MHz exceeds the declared ${fmtWhole(ceiling)} MHz ceiling.` };
  return { key: 'unknown', label: 'limit unknown', reason: `${fmtWhole(temp)} °C, but the kernel critical trip is not reported. No heat verdict is inferred.` };
}
function renderHardwareFleet(s, now) {
  const targets=[['hardware-fleet','hardware-fleet-status'],['rings-hardware','rings-hardware-status']]
    .map(([id,statusId])=>[$(id),$(statusId)]).filter(([container])=>container);
  const ringByMachine=new Map();
  for(const [index,ring] of (s.ring_console?.rings??[]).entries()){
    for(const node of ring.nodes??[]){
      if(typeof node.hardware!=='string'||ringByMachine.has(node.hardware))continue;
      ringByMachine.set(node.hardware,{index,id:ring.id,label:ring.label??ring.id});
    }
  }
  if(!targets.length)return;
  const rows = (s.hardware_machines ?? []).filter(m => m.hardware && m.hardware.configured !== false);
  const ceiling = Number.isFinite(s.hardware_clock_ceiling_mhz) ? s.hardware_clock_ceiling_mhz : null;
  if (!rows.length) {
    // No telemetry configured: both summary sections go away rather than
    // nagging about hardware_telemetry entries the owner deliberately does not run.
    for(const [container] of targets)container.closest('section')?.setAttribute('hidden', '');
    return;
  }
  const cards = rows.map(m => {
    const h = m.hardware, cur = h.current ?? {};
    const temps = h.temperature_current?.temperatures ?? [];
    const gpu = temps.find(t => t.sensor === 'nvidia_gpu') ?? temps.find(t => t.scope === 'gpu') ?? null;
    const hot = [...temps].filter(t => t.scope === 'board' || t.scope === 'cpu').sort((a, b) => b.celsius - a.celsius)[0] ?? gpu ?? temps[0] ?? null;
    // The GPU die leads: thermal clock reduction keys off it and it is the part
    // doing the work, so it is the reading that explains performance. The hottest
    // board/CPU zone is the safety reading — usually warmer, and the only one with
    // a kernel critical trip — so it stays visible as a fact, and the heat verdict
    // is taken from whichever sensor is hotter.
    const gpuTemp = Number.isFinite(gpu?.celsius) ? gpu.celsius : null;
    const zoneTemp = hot && Number.isFinite(hot.celsius) ? hot.celsius : null;
    const temp = gpuTemp ?? zoneTemp;
    const critical = hot && Number.isFinite(hot.critical_celsius) ? hot.critical_celsius : null;
    const judgeTemp = Number.isFinite(gpuTemp) && Number.isFinite(zoneTemp) ? Math.max(gpuTemp, zoneTemp) : (gpuTemp ?? zoneTemp);
    const clock = Number.isFinite(cur.clock_mhz) ? cur.clock_mhz : null;
    const at = Math.max(h.temperature_at ?? 0, h.last_sample_at ?? 0) || null;
    const stale = !at || now - at > MACHINE_STALE_MS;
    // Apple machines are judged by macOS's own thermal verdict, not by a
    // numeric band; the verdict travels with the newest thermal sample.
    const macVerdict = h.adapter === 'macos-local' ? h.temperature_current?.thermal_state : undefined;
    const heat = stale ? { key: 'unknown', label: 'stale', reason: `The newest sample is ${age(at, now)}; not used for a heat judgement.` } : machineHeat(judgeTemp, clock, ceiling, macVerdict, critical);
    const cap=(s.clock_caps?.machines??[]).find(row=>row.id===m.id)??null;
    const sensorLabel = gpuTemp !== null ? 'GPU' : hot && hot.scope === 'board' ? 'ZONE' : null;
    const diskFree=Number.isFinite(cur.disk_free_bytes)?cur.disk_free_bytes:null;
    const diskTotal=Number.isFinite(cur.disk_total_bytes)?cur.disk_total_bytes:null;
    return { id: m.id, label: machineLabel(m.id), ring: ringByMachine.get(m.id) ?? null, temp, gpuTemp, zoneTemp, sensorLabel, sensor: hot?.sensor ?? null, critical, clock, power: Number.isFinite(cur.power_watts) ? cur.power_watts : null, powerScope: cur.power_scope ?? null, activity: Number.isFinite(cur.accelerator_activity_pct) ? cur.accelerator_activity_pct : null, diskFree, diskTotal, clockSeries: h.series, cap, capEnabled: s.clock_caps?.enabled === true && s.worker_management === true, heat, throttle: h.temperature_current?.thermal_throttling, at };
  });
  cards.sort((a,b)=>(a.ring?.index??99)-(b.ring?.index??99)||(Number.isFinite(b.temp)?b.temp:-1)-(Number.isFinite(a.temp)?a.temp:-1));
  // Mini thermometer: tube fill rises from 30 °C to a full column at the
  // sensor's kernel critical trip (or 105 °C when none is exposed). Colour comes
  // from the card's heat verdict — for the Sparks only the 5 °C margin to that
  // trip is a warning; for the Mac it is macOS's own thermal verdict. When no
  // verdict exists the glyph stays neutral grey instead of inventing one.
  const thermo = (celsius, band, critical) => {
    const max = Number.isFinite(critical) ? critical : 105;
    const f = Number.isFinite(celsius) ? Math.min(1, Math.max(.08, (celsius - 30) / Math.max(1, max - 30))) : .08;
    const h = +(32.5 * f).toFixed(1), y = +(35 - h).toFixed(1);
    return { band, glyph: `<rect class="thermo-tube" x="3.5" y="1.5" width="5" height="33.5" rx="2.5"/><rect class="thermo-fill" x="4.75" y="${y}" width="2.5" height="${h}" rx="1.25"/><circle class="thermo-bulb" cx="6" cy="39" r="4"/>` };
  };
  const attention = cards.filter(c => c.heat.key === 'warn' || c.heat.key === 'critical');
  const lowDisk = cards.filter(c => Number.isFinite(c.diskFree) && c.diskFree < 25 * 1024 ** 3);
  const hottest = cards.reduce((best, c) => Number.isFinite(c.temp) && (!best || c.temp > best.temp) ? c : best, null);
  const level=cards.some(c => c.heat.key === 'critical') ? 'critical' : (attention.length || lowDisk.length) ? 'warn' : 'ok';
  const statusText=`${cards.length} machine${cards.length === 1 ? '' : 's'} reporting · hottest ${hottest ? `${hottest.label} at ${fmtWhole(hottest.temp)} °C${hottest.sensorLabel === 'GPU' ? ' GPU' : ' board zone'}` : 'unknown'}${ceiling ? ` · declared ceiling ${fmtWhole(ceiling)} MHz` : ''} · ${attention.length ? `${attention.length} needing attention` : 'none within 5 °C of the critical trip'}${lowDisk.length ? ` · ${lowDisk.length} low disk (<25 GiB free)` : ''}.`;
  const html = cards.map(c => {
    const t=thermo(c.temp,c.heat.key,c.critical);
    const diskGiB=Number.isFinite(c.diskFree)?c.diskFree/(1024**3):null;
    const diskTotGiB=Number.isFinite(c.diskTotal)?c.diskTotal/(1024**3):null;
    const diskLevel=diskGiB===null?'':diskGiB<10?' critical':diskGiB<25?' warn':'';
    const diskLabel=diskGiB===null?'':diskGiB>=1024?`${(diskGiB/1024).toFixed(1)}T`:`${Math.round(diskGiB)}G`;
    const facts=[
      Number.isFinite(c.power)?`<span title="Measured ${esc(c.powerScope??'power')} power. GPU-rail or module power is not wall power.">PWR <b>${fmt(c.power)} W</b></span>`:'',
      Number.isFinite(c.zoneTemp)&&c.zoneTemp!==c.temp?`<span title="Hottest ACPI/CPU/board zone. It reports a kernel critical trip; the heat verdict uses whichever sensor is hotter.">ZONE <b>${fmtWhole(c.zoneTemp)}°</b></span>`:'',
      Number.isFinite(c.activity)?`<span title="Share of the sample window with GPU kernels executing.">ACT <b>${fmtWhole(c.activity)}%</b></span>`:'',
      diskGiB!==null?`<span class="machine-disk${diskLevel}" title="Root filesystem free space: ${fmtWhole(Math.round(diskGiB))} GiB free${diskTotGiB?` of ${fmtWhole(Math.round(diskTotGiB))} GiB (${Math.round(100*diskGiB/diskTotGiB)}% free)`:''}.">DISK <b>${esc(diskLabel)}</b></span>`:'',
    ].filter(Boolean).join('');
    const clockRows=(c.clockSeries??[]).filter(row=>Number.isFinite(row.time)&&Number.isFinite(row.clock_mhz));
    const clockTrend=clockRows.length>1?`<span class="machine-clock-chart" title="Measured SM clock, last 15 minutes${Number.isFinite(ceiling)?`; declared ceiling ${fmtWhole(ceiling)} MHz`:''}.">${hardwareMiniChart(clockRows,row=>row.clock_mhz,Number.isFinite(ceiling)?ceiling:null,'SM clock',{now})}</span>`:'';
    const capState=c.cap?.state==='applied'?`DSG record: ${fmtWhole(c.cap.applied_cap_mhz)} MHz cap`
      :c.cap&&['failed','unconfirmed'].includes(c.cap.state)?`${c.cap.state}${c.cap.last_error?` · ${String(c.cap.last_error).replaceAll('_',' ')}`:''}`
      :'no DSG cap record';
    const capNote=c.capEnabled&&c.cap?`<small class="machine-cap-state" data-state="${esc(c.cap.state)}" title="The ring-level control is in the GPU clock ceiling panel. Applied is Star Gate's echo-confirmed record, not a driver readback.">${esc(capState)}</small>`:'';
    return `<div class="machine-item" role="listitem"><button type="button" class="machine ${esc(c.heat.key)}"${c.ring?` data-ring="${c.ring.index}"`:''} data-machine-history="${esc(c.id)}" data-machine-label="${esc(c.label)}" aria-label="Open temperature history for ${esc(c.label)}${c.ring?` (${esc(c.ring.label)})`:''}" title="${esc(`${c.label}${c.ring?` · ${c.ring.label}`:''}: ${c.heat.reason}${Number.isFinite(c.gpuTemp)?` GPU ${fmtWhole(c.gpuTemp)} °C.`:''}${Number.isFinite(c.zoneTemp)&&c.zoneTemp!==c.temp?` Hottest zone ${fmtWhole(c.zoneTemp)} °C.`:''}${Number.isFinite(c.power)?` ${fmt(c.power)} W ${c.powerScope??'power'}.`:''}${c.throttle===true?' · thermal throttling flagged':''} · Click for 1, 6 or 24-hour temperature history.`)}"><span class="machine-head"><span class="machine-name">${esc(c.label)}</span>${c.ring?`<span class="machine-ring" title="Member of ${esc(c.ring.label)}">${esc(c.ring.label)}</span>`:''}</span><div class="machine-values"><svg class="machine-thermo" viewBox="0 0 12 44" data-band="${t.band}" role="img" aria-label="temperature ${Number.isFinite(c.temp)?`${fmtWhole(c.temp)} degrees, ${t.band}`:'no verdict'}">${t.glyph}</svg><div class="machine-readings"><strong>${Number.isFinite(c.temp)?`${fmtWhole(c.temp)}<span>°C</span>${c.sensorLabel?`<em>${esc(c.sensorLabel)}</em>`:''}`:'—'}</strong><span class="machine-clock">${Number.isFinite(c.clock)?`${fmtWhole(c.clock)}<span>MHz</span>`:'—'}</span></div></div><div class="machine-facts">${facts}</div>${clockTrend}${c.throttle===true?'<small class="machine-throttle">throttling flagged</small>':''}</button>${capNote}</div>`;
  }).join('');
  for(const [container,status] of targets){
    container.closest('section')?.removeAttribute('hidden');
    container.dataset.level=level;
    if(status)status.textContent=statusText;
    container.innerHTML=html;
  }
}
let lastClockPanelSignature=null;
function clockCapSummary(rows){
  if(!rows.length)return 'no machines enrolled';
  const applied=rows.filter(row=>Number.isFinite(row.cap?.applied_cap_mhz));
  if(!applied.length){
    const failed=rows.filter(row=>['failed','unconfirmed'].includes(row.cap?.state));
    return failed.length?`${failed.length} of ${rows.length} last attempt failed`:'no DSG cap record';
  }
  const values=[...new Set(applied.map(row=>row.cap.applied_cap_mhz))];
  if(applied.length===rows.length&&values.length===1)return `${fmtWhole(values[0])} MHz on all ${rows.length}`;
  return rows.map(row=>`${machineLabel(row.id)} ${Number.isFinite(row.cap?.applied_cap_mhz)?fmtWhole(row.cap.applied_cap_mhz)+' MHz':'no record'}`).join(' · ');
}
// A ring is the whole unit the owner caps: three TP nodes must not spend time at
// different ceilings. This panel is deliberately outside the machine-card and
// ring-card re-render loops so a poll cannot replace the input while it is
// being typed into, and it never changes a cap on its own.
function renderClockControls(s){
  const section=$('clock-controls'),container=$('clock-ring-controls'),status=$('clock-controls-status');
  if(!section||!container||!status)return;
  const caps=s.clock_caps,rings=s.ring_console?.rings??[];
  if(!caps?.enabled||!workerControlsVisible){section.hidden=true;lastClockPanelSignature=null;return;}
  const rows=rings.map(ring=>{
    const ids=[...new Set((ring.nodes??[]).map(node=>node?.hardware).filter(id=>typeof id==='string'&&id))];
    return {id:ring.id,label:ring.label??ring.id,mode:ring.mode??'unknown',ids,
      rows:ids.map(id=>({id,cap:(caps.machines??[]).find(row=>row.id===id)??null}))};
  }).filter(row=>row.ids.length);
  if(!rows.length){section.hidden=true;lastClockPanelSignature=null;return;}
  section.hidden=false;
  const ready=workerControlsReady&&!workerUiStale;
  const signature=JSON.stringify({ready,min:caps.min_mhz,max:caps.max_mhz,rows});
  if(signature===lastClockPanelSignature)return;
  const active=document.activeElement;
  if(active&&typeof container.contains==='function'&&container.contains(active)&&/^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName))return;
  lastClockPanelSignature=signature;
  status.textContent=ready?`Applies one ceiling to every enrolled machine in a ring; ${fmtWhole((caps.machines??[]).length)} machines enrolled.`:'Operator controls are unavailable until live worker state returns.';
  container.innerHTML=rows.map(ring=>{
    const enrolled=ring.rows.filter(row=>row.cap);
    const missing=ring.rows.filter(row=>!row.cap).map(row=>machineLabel(row.id));
    const max=Math.min(...enrolled.map(row=>row.cap.cap_max_mhz).filter(Number.isFinite));
    const applied=enrolled.map(row=>row.cap.applied_cap_mhz).filter(Number.isFinite);
    const common=applied.length===enrolled.length&&enrolled.length>0&&new Set(applied).size===1?applied[0]:null;
    const disabled=!ready||missing.length>0||!enrolled.length;
    const note=missing.length?`Not enrolled for clock control: ${missing.join(', ')}.`:`DSG record: ${clockCapSummary(enrolled)}.`;
    return `<form class="clock-ring-form" data-clock-ring="${esc(ring.id)}" data-ring-label="${esc(ring.label)}" data-machine-count="${ring.ids.length}">
<div class="clock-ring-head"><strong>${esc(ring.label)}</strong><span>${fmtWhole(ring.ids.length)} machines · ${esc(ring.mode)}</span></div>
<label>CAP <input name="cap_mhz" type="number" inputmode="numeric" step="50" min="${caps.min_mhz}" max="${Number.isFinite(max)?max:caps.max_mhz}" value="${Number.isFinite(common)?common:''}" placeholder="${Number.isFinite(max)?max:caps.max_mhz}" aria-label="GPU clock cap for ${esc(ring.label)} in megahertz"${disabled?' disabled':''}></label><span>MHz</span>
<button type="submit" class="button"${disabled?' disabled':''}>Set ring</button><button type="button" class="button" data-clock-ring-reset${!ready||!enrolled.length?' disabled':''}>Reset ring</button>
<small class="clock-ring-note">${esc(note)}</small><small class="clock-ring-result" role="status"></small>
</form>`;
  }).join('');
}
function telemetryStatus(d) {
  if (d.telemetry_configured === false) return 'Engine timings not configured';
  return `${d.telemetry_source === 'file' ? 'Model log' : 'Journal'} ${d.connected ? 'connected' : 'disconnected'}`;
}
let requestHistoryState=null,requestHistoryLoading=false;
const fleetSpeedWindows=new Set(['1h','12h','24h']);let fleetSpeedWindow='12h';
try{const saved=globalThis.localStorage?.getItem('dsg-fleet-speed-window-v1');if(fleetSpeedWindows.has(saved))fleetSpeedWindow=saved;}catch{/* Browser privacy settings may deny storage; 12h remains the safe default. */}
function compactValue(n){return !Number.isFinite(n)?'—':n>=1000000?fmt(n/1000000)+'M':n>=1000?fmt(n/1000)+'k':fmtWhole(n);}
function renderFleetSpeed(a){
  const speed=a?.fleet_speed,ready=speed?.status==='ready'&&speed?.schema===1,window=ready?speed.windows?.[fleetSpeedWindow]:null;
  if($('fleet-speed-window').value!==fleetSpeedWindow)$('fleet-speed-window').value=fleetSpeedWindow;
  const setGauge=kind=>{
    const phase=window?.[kind],value=phase?.mean_tps,max=speed?.calibration?.[kind]?.max_tps??(value===0?1:null),valid=Number.isFinite(value)&&Number.isFinite(max)&&max>0;
    const gauge=$(`fleet-speed-${kind}`),fill=valid?Math.min(100,100*value/max):0,activity=Number.isFinite(phase?.activity_lower_bound_pct)?Math.min(100,phase.activity_lower_bound_pct):0;
    gauge.classList.toggle('has-speed',valid&&value>0);gauge.classList.toggle('has-activity',activity>0);gauge.style.setProperty('--speed-fill',String(fill));gauge.style.setProperty('--activity-fill',String(activity));$(`fleet-${kind}-speed`).textContent=valid?fmtWhole(value):'—';
    const label=valid?`${kind} observed mean ${fmtWhole(value)} tokens per second over ${fleetSpeedWindow}; gauge calibrated zero to ${fmtWhole(max)}; ${Number.isFinite(phase.activity_lower_bound_pct)?'at least '+fmt(activity)+' percent of fleet-hours observed in this phase':'phase occupancy unavailable'}; ${fmt(phase.samples)} timing intervals across ${fmt(phase.observed_workers)} workers`:`${kind} speed unavailable for ${fleetSpeedWindow}`;
    gauge.setAttribute('aria-label',label);
  };
  setGauge('decode');setGauge('prefill');
  const energy=window?.energy,estimated=energy?.estimated_kwh;
  const observed=new Set([...(window?.decode?.workers??[]),...(window?.prefill?.workers??[])]).size,total=window?.decode?.worker_count??0;
  const coverage=observed?`${observed}/${total} profiles sampled`:'Awaiting samples';
  const energyText=Number.isFinite(estimated)?`≈${fmt(estimated)} kWh`:energy?.measured_kwh>0?`${energy.measured_kwh.toFixed(3)} kWh*`:'Energy unavailable';
  $('fleet-speed-value').textContent=ready?`${coverage} · ${energyText}`:'Loading history…';
  const state=({catching_up:'Loading saved measurements.',rescanning:'Rebuilding saved measurements.',waiting:'No saved measurements yet.',unavailable:'Measurement history unavailable.'})[speed?.status]||'Measurement history unavailable.';
  const partial=!!(speed?.partial_history||speed?.malformed_lines||speed?.rejected_records||speed?.evicted_intervals);
  const detail=ready?`Observed average speed over ${fleetSpeedWindow}, not combined fleet throughput. vLLM uses total tokens divided by total phase seconds for requests completed within the window; cached prefill tokens are excluded. Native engines use token/time deltas. oMLX uses time-weighted samples of reported active rates; its prefill and decode rate scopes differ from vLLM. Missing history is excluded, not treated as zero. Profile counts indicate evidence present, not full-period coverage. Gauge ceilings use the padded 24-hour 95th percentile. Endpoint history starts when this collector was enabled; it is not reconstructed from lifetime averages. ${partial?'Some evidence is incomplete.':''}`:state;
  const energyButton=$('fleet-speed-value');
  energyButton.dataset.lightTitle=`Fleet history · ${fleetSpeedWindow}`;
  energyButton.dataset.lightDetail=energy?`${detail}\n\nDecode: ${window?.decode?.observed_workers??0}/${total} servers. Prefill: ${window?.prefill?.observed_workers??0}/${total} servers.\n* kWh is the measured subtotal when coverage is incomplete.\n\nPeriod ${new Date(energy.window_start).toLocaleString()} to ${new Date(energy.window_end).toLocaleString()}. Measured subtotal ${(energy.measured_kwh??0).toFixed(4)} kWh; fleet estimate ${Number.isFinite(estimated)?estimated.toFixed(4)+' kWh':'unavailable'}. Adjacent power readings are integrated trapezoidally; gaps over 60 seconds are excluded. Each worker needs at least 80% coverage and one measurement scope for extrapolation. System and compute-module measurements have different boundaries; this is not utility-meter energy. GPU-only readings are excluded.\n\n${(energy.workers??[]).map(row=>`${row.worker}: ${row.measured_kwh.toFixed(4)} kWh measured, ${fmt(row.coverage_pct)}% coverage; ${row.scopes.join(', ')||'no eligible scope'}${row.sensors.length?' ('+row.sensors.join(', ')+')':''}; ${row.status.replaceAll('_',' ')}.`).join('\n')}`:state;
  $('fleet-speed-summary').title=detail;$('fleet-speed-summary').setAttribute?.('aria-label',ready?`Fleet historical speed over ${fleetSpeedWindow}. Decode ${fmtWhole(window?.decode?.mean_tps)} tokens per second. Prefill ${fmtWhole(window?.prefill?.mean_tps)} tokens per second. ${Number.isFinite(estimated)?`Estimated energy ${fmt(estimated)} kilowatt hours.`:Number.isFinite(energy?.measured_kwh)&&energy.measured_kwh>0?`Measured energy subtotal ${energy.measured_kwh.toFixed(3)} kilowatt hours. Fleet estimate unavailable.`:'Energy unavailable.'}`:state);
}
const compactTokens=n=>!Number.isFinite(n)?'—':n>=1e12?`${(n/1e12).toFixed(2)}T`:n>=1e9?`${(n/1e9).toFixed(2)}B`:n>=1e6?`${(n/1e6).toFixed(1)}M`:n>=1e3?`${(n/1e3).toFixed(1)}k`:fmtWhole(n);
function tokenLedgerChart(days){
  const rows=(days??[]).filter(day=>Number.isFinite(day?.total)).slice(-30);
  if(!rows.length)return '';
  const max=Math.max(1,...rows.map(day=>day.total)),width=300,height=48,baseline=44,gap=1;
  const slot=width/rows.length,bars=rows.map((day,index)=>{
    const barWidth=Math.max(1,slot-gap),total=day.total/max*(baseline-6),generated=day.total>0?day.generated/day.total*total:0,prompt=total-generated,x=(index*slot+(slot-barWidth)/2).toFixed(1);
    const title=`${day.date}: ${fmtWhole(day.total)} tokens (${fmtWhole(day.generated)} generated, ${fmtWhole(day.prompt)} prompt computed), ${fmtWhole(day.records)} completed rows`;
    return `<g><title>${esc(title)}</title>${prompt>0?`<rect class="token-bar-prompt" x="${x}" y="${(baseline-total).toFixed(1)}" width="${barWidth.toFixed(1)}" height="${prompt.toFixed(1)}"/>`:''}<rect class="token-bar-generated" x="${x}" y="${(baseline-generated).toFixed(1)}" width="${barWidth.toFixed(1)}" height="${generated.toFixed(1)}"/></g>`;
  }).join('');
  return `<svg class="token-chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Daily token work, last ${rows.length} days; green generated, orange prompt computed"><line class="token-chart-baseline" x1="0" y1="${baseline}" x2="${width}" y2="${baseline}"/>${bars}</svg>`;
}
function renderTokenLedger(value,now){
  const container=$('token-ledger'),status=$('token-ledger-status');
  if(!container)return;
  const state=value?.schema===1?value.status:null;
  if(!state||state==='waiting'||state==='unavailable'){
    container.innerHTML='<p class="token-empty">No retained engine token rows are available yet. Direct and gateway-only work may not be counted here.</p>';
    if(status)status.textContent=state==='unavailable'?'Token history unavailable.':'Waiting for engine token rows…';
    return;
  }
  const catching=state==='catching_up',total=value.total_tokens;
  if(status)status.textContent=`${catching?'Catching up · ':''}${value.since??'no history'} to ${value.through??'—'} · ${fmtWhole(value.files_indexed)} metric file${value.files_indexed===1?'':'s'}${value.sampled_tokens?` · ${compactTokens(value.sampled_tokens)} estimated from sampled rates`:''}${value.record_error?` · ${String(value.record_error).replaceAll('_',' ')}`:''}`;
  if(!Number.isFinite(total)||total===0){
    container.innerHTML='<p class="token-empty">Engine rows are readable, but no completed token work has been recorded yet.</p>';
    return;
  }
  const today=value.today,spanDays=value.since&&value.through?Math.round((Date.parse(`${value.through}T00:00:00Z`)-Date.parse(`${value.since}T00:00:00Z`))/86400000)+1:null;
  const metric=(label,amount,note)=>`<div class="token-metric"><span>${label}</span><strong>${compactTokens(amount)}</strong><small>${esc(note)}</small></div>`;
  container.innerHTML=`<div class="token-headline" title="${esc(value.note??'')}"><span class="label">TOTAL OBSERVED${catching?' · PARTIAL':''}</span><strong>${compactTokens(total)}</strong><small>${fmtWhole(value.records)} completed engine rows${spanDays?` · ${fmtWhole(spanDays)} day${spanDays===1?'':'s'}`:''}</small></div><div class="token-metrics">${metric('GENERATED',value.generated_tokens,`${fmtWhole(value.generated_tokens)} decode tokens`)}${metric('PROMPT COMPUTED',value.prompt_tokens,'cached tokens excluded')}${metric('TODAY',today?.total??0,today?`${fmtWhole(today.records)} completed rows`:'no row yet')}</div><div class="token-trend">${tokenLedgerChart(value.days)}<span class="token-legend"><i class="generated"></i>generated <i class="prompt"></i>prompt computed · last 30 days</span></div>`;
}
async function loadRequestHistory() {
  if(requestHistoryLoading)return;requestHistoryLoading=true;
  try{const response=await fetch('/api/request-history');if(!response.ok)throw new Error();requestHistoryState=await response.json();}
  catch{requestHistoryState={...requestHistoryState,status:'unavailable'};}
  finally{requestHistoryLoading=false;renderFleetSpeed(requestHistoryState);}
}
function cacheCostText(result) {
  const part=p=>p?.estimated_ms===null||p?.estimated_ms===undefined?
    (p?.status==='insufficient_evidence'?`unknown (${fmt(p.samples)}/3 required matching samples)`:'unknown (not measured)'):
    `${fmt(p.estimated_ms/1000)} s (${fmt(p.samples)} samples${p.status==='no_cache_payload'?', no payload to load':Number.isFinite(p.observed_min_ms)?`, observed ${fmt(p.observed_min_ms/1000)}–${fmt(p.observed_max_ms/1000)} s`:''})`;
  return `Disk payload load: ${part(result.disk_load)}. Prefill: ${part(result.prefill)}. These are component estimates, not total acquisition or completion time. Prefix search, later engine synchronization and remote transfer are unmeasured. Cache existence is not verified; observed ranges are not confidence intervals.`;
}
function cacheEvidenceText(snapshot,stale=false) {
  if(stale)return 'Cache evidence health unavailable; no prior value is treated as current.';
  const devices=snapshot?.devices||[],configured=devices.filter(d=>d.telemetry_configured).length;
  const epochs=devices.filter(d=>d.telemetry_configured&&typeof d.backend_epoch==='string').length,a=snapshot?.attribution,counts=a?.counts;
  if(!a||!counts)return `${fmt(epochs)} / ${fmt(configured)} telemetry-enabled servers have an observed process epoch · request attribution unavailable.`;
  const quality=a.quality;
  if(quality?.schema===1&&Number.isFinite(quality.resolved_starts)&&Number.isFinite(quality.counts?.corroborated)){
    const gaps=Object.entries(quality.reason_counts||{}).slice(0,3).map(([reason,n])=>`${fmt(n)} ${reason.replaceAll('_',' ')}`).join(' · ');
    const rate=Number.isFinite(quality.corroboration_rate_pct)?`${fmt(quality.corroboration_rate_pct)}%`:'unknown';
    return `${fmt(epochs)} / ${fmt(configured)} telemetry-enabled servers have an observed process epoch · attribution yield: ${fmt(quality.counts.corroborated)} / ${fmt(quality.resolved_starts)} resolved starts corroborated (${rate}), ${fmt(quality.pending_starts)} pending, ${fmt(quality.counts.abstained)} abstained${gaps?` (${gaps})`:''}. Corroborated remains bounded shadow evidence, not protocol proof or a cache-hit verdict.`;
  }
  const reasons={};for(const row of a.recent||[])if(row.status==='abstained')reasons[row.reason]=(reasons[row.reason]||0)+1;
  const gaps=Object.entries(reasons).sort((a,b)=>b[1]-a[1]).slice(0,3).map(([reason,n])=>`${fmt(n)} ${reason.replaceAll('_',' ')}`).join(' · ');
  return `${fmt(epochs)} / ${fmt(configured)} telemetry-enabled servers have an observed process epoch · recent engine starts: ${fmt(counts.corroborated)} corroborated, ${fmt(counts.candidate)} pending candidates, ${fmt(counts.abstained)} abstained${gaps?` (${gaps})`:''}. Corroborated is still a bounded candidate, not protocol proof or a cache-hit verdict.`;
}
function relocationReason(row) {
  const worker=row.conflicting_worker?` on ${row.conflicting_worker}`:'';
  return ({gateway_stopping:'gateway is stopping',gateway_draining:'gateway is draining',source_not_active:'source became idle and should dispatch normally',cancelled_queue_head:'a cancelled queue head is still settling',already_dispatched:'request has already reached the model server',same_session_active:`the same session is still active${worker}`,same_session_queued:`the same session has earlier queued work${worker}`,same_session_waiting:'the same session has an earlier recovery wait',no_idle_destination:'no other model server is immediately free',durable_home_mismatch:'durable session ownership changed',offer_ready:'an exact handover offer is ready'})[row.reason]||`blocked by ${row.reason}`;
}
function relocationEmpty(diagnostics) {
  const rows=diagnostics?.sources??[];
  if(!rows.length)return 'No continuity-safe queued handover is currently available.';
  return `No safe handover right now — ${rows.slice(0,4).map(row=>`${row.source}: ${relocationReason(row)}`).join(' · ')}${rows.length>4?' · more queued work omitted':''}.`;
}
function compactWait(seconds) {
  if(!Number.isFinite(seconds)||seconds<0)return null;
  if(seconds<120)return `${Math.ceil(seconds)}s`;
  return `${Math.ceil(seconds/60)}m`;
}
function schedulingExplanation(g,workers,capacity) {
  if(!g||!capacity?.free||!g.queued)return '';
  const continuity=g.continuity,diagnostics=continuity?.relocation?.diagnostics,rows=diagnostics?.sources??[];
  const row=rows.find(item=>item.destination&&item.reason==='offer_ready')??rows[0];
  const idle=(diagnostics?.idle_destinations??[])[0]??workers.find(w=>w.is_healthy&&!w.drained&&!w.quarantine&&!w.load&&!w.queued)?.id;
  if(!row)return ` ${idle||'A server'} is free, but this snapshot has no safe-handover explanation; inspect Manage model servers.`;
  const route=idle?`${idle} is free; `:'';
  if(row.automatic_reason==='automatic_wait_threshold'){
    const threshold=continuity.automatic_affinity_rebalance_min_wait_ms,remaining=Number.isFinite(threshold)?threshold/1000-row.waiting_seconds:null,wait=compactWait(remaining);
    return ` ${route}${row.source}'s next queued session keeps its warm home${wait?` for up to ${wait} more`:''}; then the Star Gate core may hand it over automatically.`;
  }
  if(row.automatic_reason==='affinity_automatic_disabled')return ` ${route}strict affinity keeps ${row.source}'s queued session at home until an exact manual handover.`;
  if(row.automatic_reason==='automatic_ready')return ` ${route}${row.source}'s queued request is eligible for automatic core handover now.`;
  return ` ${route}${row.source}'s queue cannot move yet: ${relocationReason(row)}.`;
}
const capacitySlots=w=>Number.isSafeInteger(w.max_concurrent_requests)&&w.max_concurrent_requests>0?w.max_concurrent_requests:1;
// Chip label prefers the physical machine name ("M3 Ultra") and only appends the worker id
// when several profiles share that machine, so shared hardware stays unambiguous.
const capacityName=w=>{const machine=physicalMachines(w).map(machineLabel).join(' + ');return machine&&machine!==w.id?`${machine} · ${w.id}`:machine||w.id;};
// Full utilization is a healthy state, so occupancy is always rendered in the accent color.
// Amber is reserved for waiting work (a server's queue, or the Continuity Door holding
// requests) and hatching for offline capacity, which is excluded from the headline.
function renderCapacityPanel(g,cap,stale,door,doorError){
  const map=$('capacity-map');
  setDoorStatus(door,doorError);
  if(!cap){
    map.innerHTML='';
    map.setAttribute('aria-label','Slot map unavailable');
    $('capacity-value').textContent='—';
    $('capacity-note').textContent=stale?'Live gateway status is unavailable.':'Gateway status is unavailable';
    return;
  }
  const eligible=g.workers.filter(w=>w.is_healthy&&!w.drained&&!w.quarantine);
  const offline=g.workers.filter(w=>!(w.is_healthy&&!w.drained&&!w.quarantine));
  const loadOf=w=>Math.min(Math.max(0,w.load??0),capacitySlots(w));
  const segTitle=w=>{const slots=capacitySlots(w);return `${capacityName(w)} · ${loadOf(w)}/${slots} busy${w.queued?` · ${fmt(w.queued)} queued — next slot is spoken for`:''}`;};
  map.innerHTML=eligible.map(w=>{const slots=capacitySlots(w);return `<div class="capacity-seg${w.queued?' queued':''}" style="flex-grow:${slots}" title="${esc(segTitle(w))}"><div class="capacity-fill" style="width:${Math.round(100*loadOf(w)/slots)}%"></div></div>`;}).join('')
    +offline.map(w=>{const slots=capacitySlots(w);return `<div class="capacity-seg offline" style="flex-grow:${slots}" title="${esc(`${capacityName(w)} · paused or unavailable — ${slots} slot${slots===1?'':'s'} offline`)}"></div>`;}).join('');
  map.setAttribute('aria-label',`Slot map: ${eligible.map(w=>`${capacityName(w)} ${loadOf(w)} of ${capacitySlots(w)} busy${w.queued?`, ${fmt(w.queued)} queued`:''}`).join('; ')||'no eligible servers'}${offline.length?`. Offline: ${offline.map(w=>capacityName(w)).join(', ')}`:''}`);
  const offlineSlots=offline.reduce((sum,w)=>sum+capacitySlots(w),0);
  $('capacity-value').textContent=cap.eligible?`${cap.occupied} / ${cap.eligible}`:'—';
  $('capacity-note').textContent=cap.eligible?`slots busy · ${fmt(cap.free)} free${offlineSlots?` · ${fmt(offlineSlots)} offline`:''}`:'no eligible servers';
}
function setDoorStatus(door,doorError){
  const el=$('continuity-door-status');
  el.classList.toggle('holding',!!(door&&door.holding&&!doorError));
  el.title=doorError?`${doorError}.`:!door?'Continuity Door is not enabled.':door.holding?`Continuity Door holding ${fmt(door.held)} new request${door.held===1?'':'s'} while ${door.core_ready?'core dispatch is ready':'core dispatch is not ready (including when every eligible server is paused or unavailable)'}; existing streams remain connected.`:`Continuity Door ready · ${fmt(door.active)} active proxied stream${door.active===1?'':'s'} · no request-body spooling or replay.`;
  el.textContent=doorError?'Door status unavailable':!door?'Continuity Door is not enabled.':door.holding?`Door holding ${fmt(door.held)} request${door.held===1?'':'s'}`:`Door ready · ${fmt(door.active)} stream${door.active===1?'':'s'}`;
}
function timeline(d,now,lanes=1) {
  const rows=d.activity||[],start=now-900000,height=10*lanes;
  const band=phase=>phase==='working'?'working':phase==='mixed'?'mixed':phase==='prefill'?'prefill':phase==='thinking'||phase==='decode'?'decode':['idle','paused'].includes(phase)?'idle-off':'unknown';
  // Tensor-parallel pairs draw one strip with a mid divider: both machines run
  // the same phases together, so one strip plus the "×2" scope chip is honest
  // about pair coverage without pretending to be per-machine measurements.
  // Three states must stay visibly distinct, or an unobserved machine reads as an
  // idle one. Observed idle is a solid grey bar. An unknown phase, and any gap
  // where the gateway polled but could not classify the phase, is hatched. An
  // unreachable endpoint is reported by the card's own state word, never as grey.
  // The hatch needs a document-unique id, so it is generated per card instead of
  // shared. The fill has to be an inline style: brand.css sets every timeline rect
  // to a transparent fill, and a presentation attribute loses to that rule.
  const hatchId=`dsg-gap-${String(d.id).replace(/[^a-zA-Z0-9_-]/g,'-')}`;
  const hatch=`<defs><pattern id="${hatchId}" width="3" height="10" patternUnits="userSpaceOnUse"><rect class="gap-back" width="3" height="10"/><rect class="gap-line" width="1" height="10"/></pattern></defs>`;
  const gapBand=`<rect class="activity-gap" x="0" y="0" width="100" height="${height}" style="fill:url(#${hatchId})"/>`;
  const laneContent=lane=>rows.map(r=>{
    const left=Math.max(start,r.start),right=Math.min(now,r.end),width=Math.max(0,(right-left)/9000),x=Math.max(0,(left-start)/9000);
    if(width<=0)return '';
    if(r.phase==='mixed')return `<g class="timeline-segment" tabindex="0"><rect class="phase-prefill" x="${x}" width="${width}" y="${lane*10}" height="5"><title>Prefill and generation observed together</title></rect><rect class="phase-decode" x="${x}" width="${width}" y="${lane*10+5}" height="5"><title>Prefill and generation observed together</title></rect></g>`;
    return `<g class="timeline-segment" tabindex="0"><rect class="phase-${band(r.phase)}" x="${x}" width="${width}" y="${lane*10}" height="10"><title>${r.phase==='working'?'Busy; phase unavailable':esc(r.phase)} · ${Math.round((right-left)/1000)}s</title></rect></g>`;
  }).join('');
  return `<svg class="activity-timeline" viewBox="0 0 100 ${height}" preserveAspectRatio="none" role="img" aria-label="Observed activity over the last fifteen minutes: blue is prefill, green is decode or generation, amber is busy with phase unavailable, grey is idle or off, and empty gaps mean the phase is unavailable${lanes>1?'; one strip covering the two-machine pair, which runs the same phases together':''}">${gapBand}${Array.from({length:lanes},(_,lane)=>laneContent(lane)).join('')}${hatch}${lanes>1?`<line class="lane-divider" x1="0" x2="100" y1="10" y2="10"/>`:''}${(d.endpoint_metrics?.source==='vllm'?[]:d.activity_markers??[]).filter(row=>row.basis==='completed_request'&&Number.isFinite(row.time)&&row.time>=start&&row.time<=now&&row.phase==='prefill').map(row=>`<line class="prefill-evidence-marker" tabindex="0" x1="${(row.time-start)/9000}" x2="${(row.time-start)/9000}" y1="0" y2="${height}"><title>${row.basis==='completed_request'?'Completed request included':'Poll interval included'} ${fmtWhole(row.tokens)} computed prefill tokens. Tick marks observation time; prefill duration is not known.</title></line>`).join('')}</svg>`;
}
function routingInfo(w,{stale=false,recovering=false}={}) {
  if(stale||!w)return {level:'unknown',label:'STATUS UNKNOWN',detail:'Live gateway status is unavailable. Routing controls are disabled until it returns.',action:null};
  const busy=!!w.load||w.queued>0,held=!!w.holds?.length,locked=!!w.maintenance_locks?.length;
  const reasons=[];
  if(w.quarantine)reasons.push(({repeated_inference_failures:'Star Gate isolated this server after repeated inference failures.',fatal_accelerator_error:'Star Gate isolated this server after a fatal accelerator error.',accelerator_checkpoint_failure:'Star Gate isolated this server after an accelerator checkpoint failure.'})[w.quarantine.reason]||'Star Gate isolated this server after a generation fault.');
  if(w.operator_paused)reasons.push('An operator paused gateway routing.');
  if(w.last_operator_action){const action=w.last_operator_action,source=action.control_channel.replaceAll('_',' ');reasons.push(`Last local operator control: ${action.action} via ${source} at ${new Date(action.time).toLocaleString()}. The source label identifies the client path, not a human identity.`);}
  if(held)reasons.push(`Reserved by ${w.holds.map(h=>h.owner_id).join(', ')}. The owning agent must release its hold; Resume cannot override it.`);
  if(locked)reasons.push(`Maintenance lock${w.maintenance_locks.length===1?'':'s'}: ${w.maintenance_locks.map(lock=>lock.name).join(', ')}. Release each exact lock in Settings; routing remains paused until a separate checked Resume.`);
  if(recovering)reasons.push('Service recovery is in progress. Wait for its verification receipt.');
  if(!w.is_healthy&&!w.quarantine&&!recovering&&reasons.length)reasons.push('The last readiness check was also unavailable; resuming will recheck it.');
  const cause=w.quarantine?'quarantined':locked?'maintenance_lock':held?'reserved':recovering?'recovering':w.drained?'paused':!w.is_healthy?'unavailable':null;
  const excluded=w.drained||!!w.quarantine||!w.is_healthy||recovering;
  const label=w.quarantine?'QUARANTINED · NOT ROUTING':locked?'MAINTENANCE LOCK · NOT ROUTING':held?'RESERVED · NOT ROUTING':w.drained?(busy?'PAUSING · ADMITTED WORK FINISHING':'PAUSED · NOT ROUTING'):recovering?'RECOVERING · NOT ROUTING':!w.is_healthy?'UNAVAILABLE · NOT ROUTING':'ROUTING ENABLED';
  if(!reasons.length)reasons.push(w.drained?'Gateway routing is paused.':!w.is_healthy?managementDetail(w):'New requests may use this server. Pause stops new admission; admitted requests finish.');
  if(w.quarantine)reasons.push('Verify & readmit checks model/context and generates a small test response. It does not restart the model server; failed checks keep it isolated.');
  return {level:w.quarantine||!w.is_healthy?'bad':excluded?'paused':'ok',cause,label,detail:reasons.join(' '),excluded,
    action:excluded?'resume':'drain',button:w.quarantine?'Verify & readmit':excluded?'Resume routing':'Pause routing',
    blocked:held||locked||recovering||!!w.quarantine&&busy,
    title:locked?'Release the exact named maintenance lock in Settings first; review times never auto-release it.':held?'Release agent holds first.':recovering?'Wait for service recovery.':w.quarantine&&busy?'Wait for admitted work to settle before verification.':excluded?'Check readiness and return to routing. Does not start or restart the model server.':'Stop new gateway admission. Existing admitted work, model process and caches stay intact; the model listener remains running.'};
}
function workerModelName(s,id){const records=s?.server_records?.records;if(!Array.isArray(records))return null;const record=records.find(r=>r.worker_id===id);return record?.observed?.model?.name||record?.candidate?.model?.name||null;}
function managementDetail(w) {
  const probe={
    ECONNREFUSED:'The last model readiness connection was refused at the configured endpoint. This does not identify whether the listener, tunnel forwarding or another network boundary caused it.',
    ECONNRESET:'The last model readiness connection was reset. This observation alone does not prove that the model server crashed or establish the state of an inference request.',
    PROBE_TIMEOUT:'The last model readiness probe exceeded its deadline; the cause is not established.',
    model_or_context_mismatch:'The endpoint answered, but its model or context did not match the enrolled requirements.',
    invalid_model_response:'The endpoint answered without a valid model-readiness response.'
  }[w?.probe_error];
  return managementPathDetail(w)+(probe?' '+probe:'');
}
function recoveryReasonDetail(reason) {
  if(['adapter_local_interpreter_missing','adapter_local_identity_unverified','adapter_local_unavailable'].includes(reason))return managementPathDetail({management_path:{transport:'local',reason}});
  return (reason||'checking').replaceAll('_',' ');
}
function managementPathDetail(w) {
  const m=w?.management_path,reason=m?.reason;
  const reasons={
    adapter_local_interpreter_missing:'The Python interpreter configured for local recovery is missing. Repair its recovery binding; this does not mean the model server is down.',
    adapter_local_identity_unverified:'The local recovery helper or its configuration could not be verified. Model readiness is checked separately.',
    adapter_local_unavailable:'Local recovery is unavailable in the current platform or user context. Model readiness is checked separately.',
    adapter_dns_failure:'The SSH management path cannot resolve its configured host alias.',
    adapter_host_key_failure:'SSH rejected the configured host identity. Review the operator-owned known-host entry; Star Gate will not bypass host-key checking.',
    adapter_auth_failure:'SSH authentication failed for the configured management path.',
    adapter_connect_timeout:'The SSH management path timed out before a verified connection.',
    adapter_connection_refused:'The configured machine refused the SSH connection.',
    adapter_route_unreachable:'The configured machine has no reachable network route from this host.',
    adapter_connection_reset:'The SSH connection was reset or closed remotely.',
    adapter_spawn_failed:'The local SSH client could not be started.',
    adapter_timeout:'The verified recovery inspection exceeded its bounded deadline.',
    adapter_output_limit:'The recovery adapter exceeded its bounded output contract.',
    adapter_unreachable:'The SSH management path exited before verification.',
    adapter_check_failed:'The management path answered, but the enrolled recovery helper did not return a valid check.'};
  const routes=Number.isSafeInteger(m?.route_count)&&m.route_count>1?` Star Gate is automatically cycling through ${m.route_count} enrolled SSH routes.`:'';
  if(reasons[reason])return reasons[reason]+routes;
  if(m?.transport==='ssh_tunnel'&&m.state==='ssh_process_active')return 'The local SSH tunnel process exists, but the model readiness probe is not succeeding; login, forwarding and service health are not yet distinguished.';
  if(m?.transport==='ssh_tunnel'&&['connecting','retrying','ssh_error','pending'].includes(m.state))return 'The SSH tunnel is not verified; Star Gate is continuing its configured connection attempts.'+routes;
  if(m?.transport==='local')return 'The local model endpoint is not passing its readiness check.';
  return 'The server is not passing readiness checks. Check its model process or connection, then try again.';
}
function recoveryRecheckable(action){return !!(action?.restart_issued||action?.service_action_issued)&&['reconciliation_needed','failed'].includes(action.state);}
function recoveryIssuanceText(op){return !op.service_action_issued?'':op.service_action==='bootstrap'?(op.bootstrap_acknowledged===true?' · bootstrap acknowledged':' · bootstrap attempted · acknowledgement unknown'):` · ${op.service_action} issued`;}
// A blocked control must never be a silent dead end. A truly disabled button
// gets no click and no focus, so the operator sees the control "do nothing".
// Explainable blocks therefore use aria-disabled and carry their reason, and the
// click handler reports it instead of returning in silence.
// Attribute appended to a control (after data-action): the dashboard tests and
// the rest of this file read disabled state as `data-action="x" ... disabled`,
// so it is appended rather than prefixed. The explainable (soft) form carries
// aria-disabled + its reason so the click handler can report it instead of
// silently doing nothing.
const blockedTail=(reason,hardDisabled)=>hardDisabled
  ?` disabled title="${esc(reason)}"`
  :` aria-disabled="true" data-blocked-reason="${esc(reason)}" title="${esc(reason)}"`;
const blockedNotice=button=>button.getAttribute('aria-disabled')==='true'&&!!button.dataset.blockedReason;
// Archive is a Fleet-view control because that is where legacy recipe cards live.
// A worker must already be routing-paused to be archived; an archived card offers
// Restore instead, so the same button both hides and returns a lane in place.
function cardArchiveMarkup(w,{stale=false,controls=true}={}) {
  if(!controls||!w)return '';
  const busy=workerBusy||stale;
  if(w.archived===true){
    const title=`Return ${w.id} to the main Fleet view. Routing stays paused until a separate checked Resume.`;
    return `<button class="button device-archive" type="button" data-action="archive" data-id="${esc(w.id)}" data-archived="false" title="${esc(title)}"${busy?' disabled':''}>Restore</button>`;
  }
  if(!w.drained)return '';
  const title=`Hide ${w.id} from the Fleet view. Keeps its registration, sessions, scripts and history; routing and the model server are untouched.`;
  return `<button class="button device-archive" type="button" data-action="archive" data-id="${esc(w.id)}" data-archived="true" title="${esc(title)}"${busy?' disabled':''}>Archive</button>`;
}
function routingMarkup(w,{stale=false,controls=true,recovering=false,busy=workerBusy,blockedBy=[]}={}) {
  const info=routingInfo(w,{stale,recovering});
  if(!controls||!info.action)return `<span class="worker-routing" data-level="${info.level}" aria-label="${esc(info.label)}"></span>`;
  const name=String(w.id).replace(/^spark/i,'Spark '),at=w?.quarantine?.at;
  const recorded=at&&Number.isFinite(Date.parse(at))?` Excluded ${new Date(at).toLocaleString()}; recorded by Star Gate.`:'';
  const tooltip=`${info.label} for ${name}. ${info.detail}${recorded} ${info.title}${blockedBy.length?' Shared hardware is active on '+blockedBy.join(', ')+'. Manage that service before resuming this one.':''}`;
  const icon=info.action==='drain'?'<path d="M5 4h4v16H5zM15 4h4v16h-4z"/>':'<path d="M6 4l14 8-14 8z"/>';
  const blockedReason=blockedBy.length?` Shared hardware is active on ${blockedBy.join(', ')}. Manage that service before resuming this one.`:info.title;
  const blocked=stale||busy||info.blocked||!workerControlsReady||blockedBy.length&&info.action!=='drain';
  return `<span class="worker-routing" data-level="${info.level}"><button class="routing-toggle" type="button" data-action="${info.action}" data-id="${esc(w.id)}" data-tooltip="${esc(tooltip)}" aria-label="${esc(tooltip)}"${blocked?blockedTail(blockedReason,stale||busy||!workerControlsReady):''}><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${icon}</svg></button></span>`;
}
function updateRoutingNode(current,fresh) {
  // Keep the button DOM stable during normal polling so keyboard focus, hover
  // tooltips and click targets do not disappear every two seconds.
  current.dataset.level=fresh.dataset.level;
  if(current.innerHTML!==fresh.innerHTML){const focused=current.contains(document.activeElement);current.innerHTML=fresh.innerHTML;if(focused)current.querySelector('button:not(:disabled)')?.focus({preventScroll:true});}
}
function renderCatalogue(s,now){
  const container=$('fleet-catalogue');if(!container)return;
  const members=(s.fleet_machines??[]).filter(m=>showArchived||!archivedWorkers.includes(m.id));
  const {entries,warnings}=buildCatalogue({members,workers:s.gateway?.workers??[],devices:s.devices??[],media:fleetWorkloadsUnavailable?{workloads:[],native_engines:[]}:fleetWorkloads,routes:s.gateway?.model_routes??{},now});
  const wasOpen=container.querySelector('details')?.open??false;
  const rows=entries.map(e=>`<tr data-state="${e.state}"><td title="${esc(e.detail)}">${esc(e.id)}</td><td>${esc(e.machines.length?e.machines.join(' + '):'—')}</td><td><span class="catalogue-state" data-state="${e.state}">${e.state.replace(/-/g,' ')}</span> <span class="catalogue-detail">${esc(e.detail)}</span></td><td>${esc(e.routes.length?e.routes.join(', '):'—')}</td><td>${e.observed_at?esc(new Date(e.observed_at).toLocaleTimeString()):'—'}</td></tr>`).join('');
  container.innerHTML=`<details class="catalogue"${wasOpen?' open':''}><summary>Fleet catalogue — model to machine mapping${warnings.length?` · ${warnings.length} note${warnings.length===1?'':'s'}`:''}</summary>${warnings.length?`<ul class="catalogue-warnings">${warnings.map(w=>`<li>${esc(w)}</li>`).join('')}</ul>`:''}<table class="catalogue-table"><thead><tr><th scope="col">Model</th><th scope="col">Machines</th><th scope="col">State</th><th scope="col">Routes</th><th scope="col">Observed</th></tr></thead><tbody>${rows}</tbody></table></details>`;
}

function physicalMachines(worker){
  const values=worker?.physical_machines;
  return Array.isArray(values)&&values.length&&values.every(v=>typeof v==='string'&&v.trim())&&new Set(values).size===values.length?[...values]:[];
}
// Machine ids are physical ssh identities, not display names. Box 1's real alias
// is `Spark` with no trailing digit, while the retired GLM/ds4 lanes used
// `spark1`; both are the same box and both must read "Spark 1". Because labels
// collide by design, grouping and dedupe stay on raw ids in fleetPresentation
// and never on the output of this function.
const machineLabel=id=>{const text=String(id);const numbered=text.match(/^spark(\d+)$/i);if(numbered)return `Spark ${Number(numbered[1])}`;if(/^spark$/i.test(text))return 'Spark 1';if(/^m3-ultra$/i.test(text))return 'M3 Ultra';return text;};
function fleetPresentation(workers,mediaIds=[]){
  const media=new Set(mediaIds),nested=new Map(),owner=new Map(),conflicts=new Map(),sharedWith=new Map();
  const machines=new Map(workers.map(w=>[w.id,physicalMachines(w)]));
  const occupied=w=>w.load>0||media.has(w.id)||w.is_healthy===true&&w.drained!==true;
  const representative=new Map();
  for(const w of workers){
    const own=machines.get(w.id);if(!own.length)continue;
    const same=workers.filter(other=>machines.get(other.id).length===own.length&&own.every(m=>machines.get(other.id).includes(m)));
    const active=same.filter(occupied);
    // An unavailable endpoint must not turn one physical machine into two.
    // With no active profile, retain the most recently used one as the card.
    {
      const primary=(active.length?active:same).slice().sort((a,b)=>Number(b.is_healthy&&!b.drained&&!b.quarantine)-Number(a.is_healthy&&!a.drained&&!a.quarantine)||(Date.parse(b.last_request_finished_at)||0)-(Date.parse(a.last_request_finished_at)||0)||a.id.localeCompare(b.id))[0];
      representative.set(w.id,primary.id);
    }
  }
  for(const w of workers){
    const own=machines.get(w.id);if(!own.length)continue;
    const overlaps=workers.filter(other=>other.id!==w.id&&occupied(other)&&machines.get(other.id).some(m=>own.includes(m)));
    if(overlaps.length)sharedWith.set(w.id,overlaps.map(other=>other.id));
    if(occupied(w)&&overlaps.length)conflicts.set(w.id,overlaps.map(other=>other.id));
    const sameOwner=representative.get(w.id);
    if(sameOwner&&sameOwner!==w.id){
      owner.set(w.id,sameOwner);nested.set(sameOwner,[...(nested.get(sameOwner)??[]),w]);continue;
    }
    // Empty alternative profiles belong under their physical hardware's active
    // service. Paused single-machine records can also belong to a larger pair.
    // Keep active, queued, quarantined and ambiguous services visible.
    if(occupied(w)||w.load!==0||w.queued!==0||w.quarantine||w.maintenance_lock||w.maintenance_locks?.length||w.recovery_waiting||w.direct_reserved)continue;
    const candidates=workers.filter(other=>{
      const otherMachines=machines.get(other.id);
      if(other.id===w.id||!own.every(m=>otherMachines.includes(m)))return false;
      return otherMachines.length===own.length?representative.get(w.id)===other.id:
        otherMachines.length>own.length&&representative.get(other.id)===other.id&&w.drained===true&&(other.drained===false||occupied(other));
    });
    if(candidates.length===1){const parent=candidates[0];owner.set(w.id,parent.id);nested.set(parent.id,[...(nested.get(parent.id)??[]),w]);}
  }
  // Flatten alternatives if their representative itself belongs to a larger pair.
  for(const [id,parent] of owner){let root=parent;while(owner.has(root))root=owner.get(root);owner.set(id,root);}
  nested.clear();for(const w of workers)if(owner.has(w.id)){const root=owner.get(w.id);nested.set(root,[...(nested.get(root)??[]),w]);}
  return {owner,nested,conflicts,sharedWith};
}
function fleetAvailability(workers,mediaIds=[]){
  const {owner}=fleetPresentation(workers,mediaIds);
  const group=w=>owner.get(w.id)??w.id;
  return {total:new Set(workers.map(group)).size,
    available:new Set(workers.filter(w=>w.is_healthy===true&&!routingInfo(w).excluded).map(group)).size};
}
function alternativeServicesMarkup(records,parent,{controls=false,stale=false,devices=null,now=Date.now()}={}){
  if(!records.length)return '';
  return `<details class="device-alternatives"><summary>${records.length} alternative model${records.length===1?'':'s'}</summary><p>These are separate model endpoints on the same physical machines. Their endpoint status is not the health of the machines running ${esc(parent.id)}.</p>${records.map(w=>{
    const block=`Shared hardware is assigned to ${parent.id}. Manage the active group before resuming this alternative.`;
    const power=controls&&fleetPower?.enabled&&fleetPower.members?.some(m=>m.worker_id===w.id)?`<div class="device-power">${['status','start','stop'].map(action=>`<button type="button" class="power-button" data-power-action="${action}" data-power-worker="${esc(w.id)}"${action!=='status'||stale||fleetPowerBusy.has(w.id)?' disabled':''} title="${esc(action==='status'?'Read this alternative service status.':block)}">${{status:'Status',start:'Start',stop:'Stop'}[action]}</button>`).join('')}</div>`:'';
    return `<div class="alternative-service" data-service-id="${esc(w.id)}"><strong>${esc(physicalMachines(w).map(machineLabel).join(' + '))} · ${esc(w.id)}</strong><span>${esc(routingInfo(w,{stale}).label)}${w.load>0?' · '+fmt(w.load)+' active':''}${w.queued>0?' · '+fmt(w.queued)+' queued':''} · endpoint ${w.is_healthy===true?'ready':'unavailable'}</span>${w.probe_error?`<span>Last probe: ${esc(w.probe_error)}</span>`:''}<p>${esc(managementDetail(w))}</p>${controls?`<button class="button" type="button" disabled title="${esc(block)}">Resume routing</button>`:''}${power}<small>${esc(block)}</small>${devices?.get(w.id)?.hardware?hardwareMarkup(devices.get(w.id).hardware,now):'<p>Individual hardware telemetry unavailable; endpoint readiness does not establish machine health.</p>'}</div>`;
  }).join('')}</details>`;
}
function mediaWorkerIds(workers,now,devices=[]){return workers.filter(w=>{const engine=devices.find(d=>d.id===w.id)?.endpoint_metrics;return engine?.connected&&Number.isFinite(engine.at)&&now>=engine.at&&now-engine.at<15000&&engine.running>0||workloadInfo(w.id,now)||!fleetWorkloadsUnavailable&&(fleetWorkloads.native_engines??[]).some(row=>row.worker_id===w.id&&row.state==='busy'&&Number.isFinite(row.observed_at)&&now>=row.observed_at&&now-row.observed_at<20000)}).map(w=>w.id);}
// Reconcile the entire card without replacing focused buttons or disclosure state.
// Matching stable section classes also handles sections being inserted or removed.
function patchDeviceNode(current,fresh){
  if(current.nodeType===3||current.nodeType===8){if(current.nodeValue!==fresh.nodeValue)current.nodeValue=fresh.nodeValue;return;}
  if(current.classList?.contains('worker-routing')){updateRoutingNode(current,fresh);return;}
  for(const attr of [...current.attributes])if(!(current.tagName==='DETAILS'&&attr.name==='open')&&!fresh.hasAttribute(attr.name))current.removeAttribute(attr.name);
  for(const attr of [...fresh.attributes])if(!(current.tagName==='DETAILS'&&attr.name==='open')&&current.getAttribute(attr.name)!==attr.value)current.setAttribute(attr.name,attr.value);
  const key=node=>node.nodeType!==1?String(node.nodeType):[node.tagName,node.id,node.getAttribute('data-service-id'),node.getAttribute('data-power-action'),node.getAttribute('data-light'),node.classList?.[0]].join('|');
  let cursor=current.firstChild;
  for(const next of [...fresh.childNodes]){
    let match=cursor;
    while(match&&key(match)!==key(next))match=match.nextSibling;
    if(!match){current.insertBefore(next,cursor);continue;}
    if(match!==cursor)current.insertBefore(match,cursor);
    patchDeviceNode(match,next);cursor=match.nextSibling;
  }
  while(cursor){const next=cursor.nextSibling;cursor.remove();cursor=next;}
}
function renderArchiveToggle(count){
  const button=$('archive-toggle');if(!button)return;
  button.hidden=count===0&&!showArchived;
  button.textContent=showArchived?'Hide archived services':`Show ${count} archived service${count===1?'':'s'}`;
  button.setAttribute('aria-pressed',String(showArchived));
}
// Conversation transplants: the durable home moves, never the in-flight request.
// This is a read-only receipt view; it never triggers a move.
function renderSessionTransplant(st,now){
  if(!st)return `<details class="catalogue"><summary>Conversation transplants</summary><p class="routing-math-line muted">This core does not publish transplant status. No move is assumed, and the absence of a receipt is not evidence that none happened.</p></details>`;
  const fmtToken=value=>Number.isFinite(value)?fmtWhole(value):'—';
  const hit=turn=>Number.isFinite(turn?.cache_hit)?`${Math.round(turn.cache_hit*100)}%`:'—';
  const svc=turn=>Number.isFinite(turn?.service_ms)?`${fmt(Math.round(turn.service_ms/100)/10)}s`:'—';
  const when=value=>{const at=Date.parse(value);return Number.isFinite(at)?`${esc(age(at,now))} ago`:'—';};
  const stateLabel={applied:'applied · waiting for next turn',observed:'first turn observed · waiting for second',paid_back:'paid back · second turn warm',regressed:'regressed · cache or service worse',failed:'failed',wasted:'wasted · conversation did not return',unverified:'unverified · evidence missing'};
  const stateClass=state=>['paid_back','regressed','failed','wasted','unverified','applied','observed'].includes(state)?state:'unverified';
  const stat=(label,value,title)=>`<li title="${esc(title??'')}"><span>${esc(label)}</span><b>${esc(value)}</b></li>`;
  const mode=st.enabled?st.mode==='active'?'active':'observe only':st.disabled_reason?'disabled':'off';
  const sharePct=Number.isFinite(st.share)?Math.round(st.share*1000)/10:null;
  const floorPct=Number.isFinite(st.threshold?.min_share)?Math.round(st.threshold.min_share*1000)/10:null;
  const ringRows=(st.rings??[]).map(ring=>{
    const work=ring.work_last_hour??{},cache=Number.isFinite(work.cache_hit)?`${Math.round(work.cache_hit*100)}%`:'unknown';
    const light=['green','amber'].includes(work.cache_health)?work.cache_health:'unknown';
    return `<tr><td><span class="cache-light ${light}" title="${light==='green'?'Last-hour cached/prompt ratio is at least 50%.':light==='amber'?'Last-hour cached/prompt ratio is below 50% with enough samples to read; this is a ring-level warning, not proof of a defect.':'Not enough cache evidence to read this ring.'}"></span><b>${esc(ring.id)}</b></td><td>${ring.present?(ring.healthy?'ready':'unavailable'):'missing'}${ring.drained?' · paused':''}</td><td>${fmt(ring.active??0)}</td><td>${fmt(ring.queued??0)}</td><td>${fmtToken(work.tokens)}</td><td>${fmt(work.completed??0)} done · ${fmt(work.cache_known??0)} cache-known</td><td>${cache}</td></tr>`;
  }).join('');
  const last=st.last_evaluation;
  const busiest=(st.rings??[]).reduce((best,ring)=>!best||(ring.work_last_hour?.completed??0)>(best.work_last_hour?.completed??0)?ring:best,null);
  const reasonDetail=last?.reason==='insufficient_source_work'&&busiest?` (${fmt(busiest.work_last_hour?.completed??0)} / ${fmt(st.threshold?.min_busy_finishes??0)} completed on ${esc(busiest.id)})`:'';
  const reasonText=last?({work_is_balanced:'the rings are within the share floor',insufficient_source_work:'the busy ring has not completed enough work in the last hour',source_usage_unknown:'token usage is missing on the busy ring',destination_usage_unknown:'token usage is missing on the quiet ring',destination_busy:'the quiet ring is not idle',destination_has_queued_work:'the quiet ring has queued or parked work',destination_reserved:'the quiet ring is reserved for direct traffic',destination_no_dispatch_capacity:'the quiet ring has no dispatch capacity',no_active_candidate:'no active conversation with enough history and a bounded prompt',cooldown:'cooldown after the last move',daily_cap:'the rolling 24-hour move cap is reached',candidate:'a candidate is ready',paused:'the circuit breaker is paused',fewer_than_two_healthy_rings:'fewer than two configured rings are healthy and unpaused',no_distinct_rings:'the configured rings are not distinct',no_measured_work:'no measured token work in the last hour'}[last.reason]??last.reason):null;
  const proposal=st.proposal?`<p class="routing-math-line"><b>Proposed move</b> <code>${esc(st.proposal.session)}</code> · ${esc(st.proposal.source)} → ${esc(st.proposal.destination)} · ${fmtToken(st.proposal.prompt_tokens)} prompt tokens · confirmation ${fmt(st.proposal.count??0)} / ${fmt(st.proposal.required??0)}${st.mode!=='active'?' · observe only, no write':''}</p>`:'';
  const ledgerRows=(st.ledger??[]).map(entry=>{
    const baseline=entry.baseline&&Number.isFinite(entry.baseline.cache_hit)?`baseline cache ${Math.round(entry.baseline.cache_hit*100)}% · ${Number.isFinite(entry.baseline.service_ms)?fmt(Math.round(entry.baseline.service_ms/100)/10)+'s':'—'}`:'baseline unavailable';
    const title=`${baseline}; ${entry.baseline?.samples??0} source turn${entry.baseline?.samples===1?'':'s'} before the move. First turn is expected to be cold; the second turn is the paid-back signal.`;
    return `<tr title="${esc(title)}"><td>${when(entry.at)}</td><td><code>${esc(entry.session)}</code>${entry.client?` · ${esc(entry.client)}`:''}</td><td>${esc(entry.source)} → ${esc(entry.destination)}</td><td>${fmtToken(entry.prompt_tokens)}</td><td><span class="transplant-state ${stateClass(entry.state)}">${esc(stateLabel[entry.state]??entry.state)}</span>${entry.note?`<br><small class="muted">${esc(entry.note)}</small>`:''}</td><td>${entry.first_turn?`${hit(entry.first_turn)} · ${svc(entry.first_turn)}`:'—'}</td><td>${entry.second_turn?`${hit(entry.second_turn)} · ${svc(entry.second_turn)}`:'—'}</td></tr>`;
  }).join('');
  const ledger=ledgerRows?`<table class="catalogue-table routing-math-table"><thead><tr><th scope="col">When</th><th scope="col">Conversation</th><th scope="col">Move</th><th scope="col">Prompt</th><th scope="col">State</th><th scope="col">First turn</th><th scope="col">Second turn</th></tr></thead><tbody>${ledgerRows}</tbody></table><p class="routing-math-line">A cold first turn is expected: the new ring has to prefill the conversation once. <b>Paid back</b> means the second turn reused a prefix; <b>regressed</b> means it did not, or the per-token service time was worse than the source baseline. <b>Wasted</b> and <b>unverified</b> are not successes; they mean the conversation did not return or the usage evidence is missing.</p>`:'<p class="routing-math-line muted">No move yet. A receipt appears only after a candidate is confirmed; an empty ledger is not evidence that the system is working, only that it has not moved anything.</p>';
  const paused=st.paused?`<p class="routing-math-line routing-math-no"><b>Paused:</b> ${esc(st.paused_reason??'automatic moves stopped')}. Automatic moves are stopped; the ledger and ring evidence remain visible. Clear with the control socket <code>/session-transplant-resume</code> or a restart.</p>`:'';
  const health=st.enabled?(st.paused?'paused':mode):mode;
  return `<details class="catalogue" open><summary>Conversation transplants — ${esc(health)}</summary>
<p class="routing-math-line">${st.enabled?`The durable affinity home can move; the request that is already running stays on its current ring and is never replayed, cancelled, or delayed. One move per conversation, ${fmt(st.threshold?.confirmations??0)} consecutive confirmations, ${fmt(Math.round((st.threshold?.cooldown_ms??0)/60000))} min cooldown, ${fmt(st.threshold?.max_per_day??0)} moves per rolling 24h.`:st.disabled_reason?`Configured but disabled: ${esc(st.disabled_reason)}.`:'Off. Set <code>session_transplant_enabled</code> and restart to enable; no conversation is being moved.'}</p>
${paused}
<ul class="routing-math-counters">${[
    stat('Mode',mode,st.mode==='active'?'Automatic moves are allowed after the confirmation count.':'Observe only: candidates are reported, never written.') ,
    stat('Ring share',sharePct===null?'—':`${sharePct}%`,`The quiet ring's token work as a percentage of the busy ring's over the last hour. The floor is ${floorPct===null?'—':floorPct+'%'}. A low share is the trigger; it is not proof that a move is safe.`),
    stat('Moves / 24h',fmt(st.moves_last_24h??0),`Rolling 24-hour applied-move count; cap ${fmt(st.threshold?.max_per_day??0)}.`),
    stat('Last move',st.last_move_at?when(st.last_move_at):'none yet','A move is recorded only after the durable affinity write succeeds.'),
    stat('Applied',fmt(st.counters?.applied??0),'Successful durable home changes.'),
    stat('Paid back',fmt(st.counters?.paid_back??0),'Moved conversations whose second turn reused a prefix and did not regress on service time.'),
    stat('Regressed / failed',`${fmt(st.counters?.regressed??0)} / ${fmt(st.counters?.failed??0)}`,'A regression or failure pauses automatic moves until cleared.'),
    stat('Wasted / unverified',`${fmt(st.counters?.wasted??0)} / ${fmt(st.counters?.unverified??0)}`,'The conversation did not return, or the evidence needed to judge it is missing. Neither is counted as success.'),
  ].join('')}</ul>
${ringRows?`<table class="catalogue-table routing-math-table"><thead><tr><th scope="col">Ring</th><th scope="col">State</th><th scope="col">Active</th><th scope="col">Queued</th><th scope="col">Token work · 1h</th><th scope="col">Completed</th><th scope="col">Cache hit · 1h</th></tr></thead><tbody>${ringRows}</tbody></table><p class="routing-math-line">The cache light is the ring's last-hour cached/prompt ratio: green at 50% or more, amber below 50% once at least five cache-known completions exist, unknown when the engine did not report cache usage. It is a coarse ring signal; the per-move second-turn cache hit is the precise paid-back test.</p>`:''}
${last?`<p class="routing-math-line"><b>Last evaluation</b> ${esc(reasonText)}${reasonDetail}${last.source?` · ${esc(last.source)} → ${esc(last.destination??'—')}`:''}${Number.isFinite(last.share)?` · share ${Math.round(last.share*1000)/10}%`:''}${last.candidate?` · candidate <code>${esc(last.candidate.session)}</code> (${fmtToken(last.candidate.prompt_tokens)} prompt tokens, ${fmt(last.candidate.turns??0)} prior turns)`:''}${last.at?` · ${when(last.at)}`:''}</p>`:'<p class="routing-math-line muted">Waiting for the first evaluation. The timer is unref\'d and runs every 60 seconds by default.</p>'}
${proposal}
${ledger}
${st.ledger_error?`<p class="routing-math-line routing-math-no">Receipt ledger: ${esc(st.ledger_error)}. The durable one-way guard is still in the affinity store; this is a reporting gap, not a routing permission.</p>`:''}
</details>`;
}
// Load-balancing tab: what the gateway measures, what it fits, and what it did.
// Read-only display of values the core already publishes; it never changes routing.
function renderRoutingMath(s,now){
  const status=$('lb-status');if(!status)return;
  const g=s?.gateway,rt=g?.routing_time;
  const archivedIds=Array.isArray(g?.archived)?g.archived:[];
  const v2=g?.routing_v2&&typeof g.routing_v2==='object'?g.routing_v2:null;
  const v2LanesAll=(Array.isArray(v2?.lanes)?v2.lanes:[]).filter(l=>!archivedIds.includes(l.workerId));
  const num=value=>Number.isFinite(value)?fmt(Math.round(value*100)/100):'—';
  const secs=value=>Number.isFinite(value)?`${fmt(Math.round(value*10)/10)}s`:'—';
  const rate=value=>Number.isFinite(value)?`${fmtWhole(value)} t/s`:'—';
  const word=value=>esc(String(value??'—').replace(/_/g,' '));
  const panel=(title,body,extra)=>body?`<details class="catalogue"${extra?' open':''}><summary>${esc(title)}</summary>${body}</details>`:'';
  const stat=(label,value,title)=>`<li title="${esc(title??'')}"><span>${esc(label)}</span><b>${esc(value)}</b></li>`;
  if(!rt){
    status.textContent='Routing observations are unavailable in this snapshot.';
    for(const id of ['lb-parameters','lb-efficacy','lb-speeds','lb-decision','lb-transplant','lb-shadow'])$(id).innerHTML='';
    return;
  }
  const mode=rt.mode==='active'?'active':rt.enabled?'observation only':'off';
  status.textContent=`Placement is ${esc(g?.placement_policy??'time-based routing')} · ${mode}${Number.isFinite(rt.errors)&&rt.errors>0?` · ${fmt(rt.errors)} internal error${rt.errors===1?'':'s'}`:''}.`;

  // 1. Placement: describe the rule that is actually deciding. v2 is gated by
  // routing_time_enabled, so routing_v2_enabled alone can leave it inert.
  const fit=rt.fit;
  const fitLine=fit&&Number.isFinite(fit.mu)
    ?`Fitted output length: mean ${num(fit.mu)} tokens · sigma ${num(fit.sigma)} · ${fmt(fit.sampleCount)} completed samples`
    :'Fitted output length: not enough completed samples yet';
  const measuredDecisions=v2?.decisions_enabled===true;
  const placementRule=measuredDecisions
    ?`Every queued request is priced on every eligible lane: <b>predicted finish = prompt ÷ prefill speed + expected output ÷ decode speed</b>, with the solo blend standing in where a phase class is not trusted yet. The warm home keeps the request unless another lane finishes it sooner by more than the cost of re-prefilling the conversation there; an armed unmeasured lane earns one bounded probe.`
    :`Placement is <b>${esc(g?.placement_policy??'live_load_v1')}</b>. Eligible workers are ranked by free capacity, then by current active + queued work per slot, then rotated so two equally loaded servers alternate instead of one keeping every keyless request. Durable conversations keep their home worker. Measured-speed (v2) decisions are disabled in this run, so the finish estimate below is not steering placement.`;
  const recipeRouting=g?.recipe_routing&&typeof g.recipe_routing==='object'?g.recipe_routing:null;
  const softSlotsText=recipeRouting?(Number.isSafeInteger(recipeRouting.soft_decode_slots)&&recipeRouting.soft_decode_slots>0?`c ≤ ${fmt(recipeRouting.soft_decode_slots)}`:(recipeRouting.soft_decode_slots&&typeof recipeRouting.soft_decode_slots==='object'?Object.entries(recipeRouting.soft_decode_slots).map(([id,n])=>`${id} ≤ ${fmt(n)}`).join(' · ')||'off':'off')):'off';
  const recipeStats=recipeRouting?[
    stat('Fast-decode ceiling',softSlotsText,'Recipe-aware placement keeps each ring in its fast-decode concurrency band before spilling new work to peers.'),
    stat('Prefix affinity',recipeRouting.prefix_affinity_enabled?`on · ${fmt(recipeRouting.prefix_cache_size??0)} cached`:'off','Soft in-memory prompt-prefix hints for keyless requests; never overrides busy-ring protection.'),
  ]:[];
  $('lb-parameters').innerHTML=panel('Placement — the rule the router obeys now',
    `<p class="routing-math-rule">${placementRule}</p>
<p class="routing-math-line">Placement <b>${esc(g?.placement_policy??'—')}</b>${g?.capacity_basis?` · capacity basis <b>${esc(g.capacity_basis)}</b>`:''}${v2&&Number.isFinite(v2.hysteresis_seconds)?` · stickiness margin ${fmt(v2.hysteresis_seconds)}s`:''}${v2&&Number.isFinite(v2.sample_ttl_seconds)?` · samples expire after ${fmt(v2.sample_ttl_seconds)}s`:''}</p>
<ul class="routing-math-counters">${[
      stat('Placement',g?.placement_policy??'—',measuredDecisions?'completion_time_v2: the measured-speed planner below makes every placement decision.':'live_load_v1: capacity, then current load, then fair rotation.'),
      stat('Decisions',v2?.decisions_enabled?'enabled':'disabled','Whether the planner may move queued work, not only score it.'),
      stat('Stickiness margin',v2&&Number.isFinite(v2.hysteresis_seconds)?`${fmt(v2.hysteresis_seconds)}s`:'—','Minimum extra predicted saving a move must promise beyond the re-prefill cost.'),
      stat('Fleet output median',v2&&Number.isFinite(v2.fleet_output_median_tokens)?`${fmt(Math.round(v2.fleet_output_median_tokens))} tok`:'—','Expected output length used to weight decode time when pricing a request.'),
      ...recipeStats,
    ].join('')}</ul>${fit&&Number.isFinite(fit.mu)?`<details class="analytics-collection"><summary>Historical — legacy estimator fit</summary><p class="routing-math-line">${esc(fitLine)}</p></details>`:''}`,true);

  // 2. Evidence: how much the v2 planner actually knows right now.
  const measuredLanes=v2LanesAll.filter(l=>l.soloSamples>0);
  const prefillTrusted=v2LanesAll.filter(l=>l.prefillTokensPerSecond!==null).length;
  const decodeTrusted=v2LanesAll.filter(l=>l.decodeTokensPerSecond!==null).length;
  const totalSamples=v2LanesAll.reduce((sum,l)=>sum+(Number.isFinite(l.samples)?l.samples:0),0);
  $('lb-efficacy').innerHTML=panel('Evidence — how much the planner knows',
    `<p class="routing-math-line">${measuredLanes.length?`${fmt(measuredLanes.length)} of ${fmt(v2LanesAll.length)} live lanes measured · ${fmt(totalSamples)} samples banked · phase classes trusted: prefill on ${fmt(prefillTrusted)}, decode on ${fmt(decodeTrusted)}. Until a class is trusted, the solo blend prices that activity.`:'No live lane is measured yet; placement falls back to eligibility order until the first requests complete.'}${v2?.storage_error?` <span class="routing-math-no">${esc(v2.storage_error)}</span>`:''}</p>
<ul class="routing-math-counters">${[
      stat('Banked samples',fmt(totalSamples),'Level-1 completion records across all lanes; the raw solo price source.'),
      stat('Measured lanes',`${fmt(measuredLanes.length)} / ${fmt(v2LanesAll.length)}`,'Lanes with at least one banked sample.'),
      stat('Prefill classes',fmt(prefillTrusted),'Lanes with three fresh prefill samples; those lanes price prompts exactly.'),
      stat('Decode classes',fmt(decodeTrusted),'Lanes with three fresh decode samples; those lanes price generation exactly.'),
    ].join('')}</ul>`,true);

  // 3. Per-worker measured speeds, one row per server/phase so a lane's numbers
  // sit together. The estimator works per CONCURRENCY, so the concurrency levels
  // are the honest shape of the data: each is its own line with its own rate.
  // Showing a single pooled "measured" number (as this table used to) hid the
  // whole point — whether a box gets slower as it fills up, which is exactly the
  // tradeoff placement is deciding on. Seconds/1k is derived here for reading
  // only; it is not a stored measurement.
  const speeds=Array.isArray(rt.speed)?rt.speed:[];
  const cur=(row)=>Array.isArray(row.byConcurrency)?row.byConcurrency:[];
  const speedRows=speeds.map(row=>{
    const levels=cur(row);
    const detail=levels.length?levels.map(level=>{
      const tps=Number.isFinite(level.tokensPerSecond)?level.tokensPerSecond:null;
      return `<tr class="routing-math-sub"><td class="routing-math-sub-label">concurrency ${fmt(level.value)}</td><td>${rate(tps)}</td><td>${secs(tps?1000/tps:null)}</td><td class="muted">${fmt(level.count)} ${level.count===1?'row':'rows'}</td><td class="muted">${tps===null?'—':`×${fmt(Math.round(tps/(Number.isFinite(row.tokensPerSecond)?row.tokensPerSecond:1)*100)/100)} vs pooled`}</td></tr>`;
    }).join(''):'<tr class="routing-math-sub"><td class="routing-math-sub-label muted" colspan="5">No measurement at any concurrency on this lane yet.</td></tr>';
    return `<tr class="routing-math-group"><td><b>${esc(row.workerId)}</b></td><td>${esc(row.phase)}</td><td class="muted">${rate(row.tokensPerSecond)}</td><td class="muted">${secs(row.tokensPerSecond?1000/row.tokensPerSecond:null)}</td><td class="muted">pooled · ${fmt(row.samples)} rows</td></tr>${detail}`;
  }).join('');
  const liveRows=Array.isArray(g?.routing_capacity)?g.routing_capacity.filter(row=>!archivedIds.includes(row.id)).map(row=>`<tr><td>${esc(row.id)}</td><td>${row.connected?'<span class="routing-math-ok">connected</span>':'<span class="routing-math-no">unavailable</span>'}</td><td>${esc(row.source??'—')}</td><td>${esc(row.live_rate_scope??'—')}</td><td>${esc(row.phase??'—')}</td><td>${row.running===null?'—':fmt(row.running)}</td><td>${row.waiting===null?'—':fmt(row.waiting)}</td><td class="muted">${esc(row.error??'')}</td></tr>`).join(''):'';
  const v2Lanes=v2LanesAll;
  const v2Rows=v2Lanes.map(l=>{
    const suspect=l.measurement==='suspect';
    const effective=Number.isFinite(l.effectiveTokensPerSecond)?l.effectiveTokensPerSecond:l.soloTokensPerSecond;
    const engine=l.measurement==='engine';
    const state=suspect?`suspect · ${esc(l.suspectReason??'implausible')}`:engine?'engine-measured':l.measurement==='stale'?'stale':l.measurement==='cold'?'never measured':(l.measured?'fresh':'waiting');
    const hint=suspect?`Reading ${rate(l.soloTokensPerSecond)} t/s is not believable; priced at ${rate(l.effectiveTokensPerSecond)} t/s from its peers.`
      :engine?`Engine report: ${rate(l.engineDecodeTokensPerSecond)} t/s decode, ${rate(l.enginePrefillTokensPerSecond)} t/s prefill. Decode is cache-invariant, so this is the machine's own number.`:'';
    return `<tr${hint?` title="${hint}"`:''}><td><b>${esc(l.workerId)}</b></td><td>${rate(effective)}${suspect?' <span class="routing-math-no">⚠</span>':''}</td><td>${rate(l.prefillTokensPerSecond)}</td><td>${rate(l.decodeTokensPerSecond)}</td><td class="muted">${fmt(l.samples)}${l.rejectedSamples?` <span class="routing-math-no">(${fmt(l.rejectedSamples)} rejected)</span>`:''}</td><td class="muted">${state}</td></tr>`;
  }).join('');
  $('lb-speeds').innerHTML=panel('Measured speed — what placement sees right now (Routing v2)',
    `${v2Rows?`<table class="catalogue-table routing-math-table"><thead><tr><th scope="col">Server</th><th scope="col">Solo</th><th scope="col">Prefill</th><th scope="col">Decode</th><th scope="col">Samples</th><th scope="col">State</th></tr></thead><tbody>${v2Rows}</tbody></table>
<p class="routing-math-line"><b>Solo</b> is the blended fallback price used while a phase class is not trusted yet. <b>Prefill</b> and <b>Decode</b> appear once a lane holds at least three fresh samples of that phase, or immediately when the engine publishes its own counters (decode tokens over decode seconds is cache-invariant and outranks the stopwatch); they reset when measurement semantics change. A <b>suspect</b> lane is one whose readings are not believable (probe-sized sample, physically impossible rate, or more than the peer ratio above its same-model neighbours): it is priced at its peers' median speed until it re-earns its own number, and the samples that failed are counted, never averaged in.</p>`
      :'<p class="routing-math-line muted">No v2 lane measurements yet.</p>'}
<details class="analytics-collection"><summary>Legacy time-based estimator (historical)</summary>${speedRows?`<table class="catalogue-table routing-math-table"><thead><tr><th scope="col">Server</th><th scope="col">Rate</th><th scope="col">Per 1k</th><th scope="col">Rows</th><th scope="col">Note</th></tr></thead><tbody>${speedRows}</tbody></table>
<p class="routing-math-line">One line per <b>concurrency level</b>, because that is the unit the estimator compares on: a server asked to run two requests at once can be far slower per request than the same server running one. “Per 1k” is 1000 tokens ÷ that rate — reading only, not a stored measurement. The pooled row is the mean across every level and is <b>not</b> comparable between servers measured at different loads; the per-level lines are. A lane that only ever ran one request shows only concurrency 1, which is honest, not missing data. This estimator no longer steers placement; the table above does.</p>`
      :'<p class="routing-math-line muted">No measured speed row is in use yet. vLLM lanes report through their request histograms; other engines report per-request rates.</p>'}</details>
${liveRows?`<table class="catalogue-table routing-math-table"><thead><tr><th scope="col">Endpoint</th><th scope="col">Live</th><th scope="col">Source</th><th scope="col">Rate scope</th><th scope="col">Phase</th><th scope="col">Running</th><th scope="col">Waiting</th><th scope="col">Error</th></tr></thead><tbody>${liveRows}</tbody></table>
<p class="routing-math-line">Live endpoint readings are separate from the fitted rows above. Poll-interval throughput includes queueing and is not the same quantity as per-request engine work.</p>`:''}`,true);

  // 4. The last placement, as v2 actually decided it, with the legacy
  // estimator's receipt kept below the fold for history.
  const v2Last=v2?.last&&typeof v2.last==='object'?v2.last:null;
  const v2Decision=v2Last
    ?`<p class="routing-math-line"><b>Last placement</b> ${word(v2Last.action)} · ${word(v2Last.reason)} · ${esc(v2Last.currentWorkerId??'new request')} → ${esc(v2Last.destination??'—')}${Number.isFinite(v2Last.savingSeconds)?` · predicted saving ${secs(v2Last.savingSeconds)}`:' · no predicted saving'}</p>${Number.isFinite(v2Last.at)?`<p class="routing-math-line muted">Recorded ${esc(new Date(v2Last.at).toLocaleString())}${Number.isFinite(now)?` (${esc(age(v2Last.at,now))})`:''} · decided at the ${word(v2Last.decisionPoint)} point.</p>`:''}`
    :'<p class="routing-math-line muted">No v2 placement recorded yet — the next queued request fills this in.</p>';
  const v2Top=Array.isArray(v2Last?.top)?v2Last.top:[];
  const v2TopRows=v2Top.map(c=>`<tr><td>${esc(c.workerId??'—')}</td><td>${secs(c.completionSeconds)}</td><td class="muted">${Number.isFinite(c.runningCount)&&Number.isFinite(c.capacity)?`${fmt(c.runningCount)} / ${fmt(c.capacity)}`:'—'}</td></tr>`).join('');
  const v2TopBlock=v2TopRows?`<table class="catalogue-table routing-math-table"><thead><tr><th scope="col">Lane</th><th scope="col">Predicted finish</th><th scope="col">Running / capacity</th></tr></thead><tbody>${v2TopRows}</tbody></table><p class="routing-math-line muted">Measured lanes only, soonest finish first. Unmeasured lanes appear here only when a probe sends them work.</p>`:'';
  const last=rt.last;
  const legacyDecision=last
    ?`<p class="routing-math-line"><b>Last decision</b> ${word(last.action)} · ${word(last.reason)} · ${esc(last.source??'—')} → ${esc(last.destination??'—')}${Number.isFinite(last.savingSeconds)?` · predicted saving ${secs(last.savingSeconds)}`:' · no predicted saving'}${Number.isFinite(last.marginSeconds)?` · margin ${fmt(last.marginSeconds)}s`:''}</p>${
      Number.isFinite(last.at)?`<p class="routing-math-line muted">Recorded ${esc(new Date(last.at).toLocaleString())}${Number.isFinite(now)?` (${esc(age(last.at,now))})`:''}.</p>`:''}`
    :'<p class="routing-math-line muted">No legacy decision recorded.</p>';
  const candidates=Array.isArray(last?.candidates)?last.candidates:[];
  // Show the running count against the capacity the planner compared it with.
  // Without it a 'capacity_mismatch' row is unreadable — it looks like the lane
  // is over its limit when the numbers may be perfectly sane.
  const rows=candidates.map(c=>`<tr><td>${esc(c.workerId??'—')}</td><td>${c.eligible?'<span class="routing-math-ok">eligible</span>':'<span class="routing-math-no">excluded</span>'}</td><td>${secs(c.completionSeconds)}</td><td>${secs(c.waitingSeconds)}</td><td class="muted">${word(c.reason)}</td><td class="muted">${Number.isFinite(c.runningCount)&&Number.isFinite(c.capacity)?`${fmt(c.runningCount)} / ${fmt(c.capacity)}`:'—'}</td><td class="muted">${word(c.inputEvidence)} / ${word(c.speedEvidence)}</td></tr>`).join('');
  $('lb-decision').innerHTML=panel('Last placement — the lanes it priced and the one it chose',
    `${v2Decision}${v2TopBlock}<details class="analytics-collection"><summary>Historical — time-based estimator receipt</summary>${legacyDecision}${rows?`<table class="catalogue-table routing-math-table"><thead><tr><th scope="col">Server</th><th scope="col">Eligible</th><th scope="col">Est. completion</th><th scope="col">Est. wait</th><th scope="col">Reason</th><th scope="col">Running / capacity</th><th scope="col">Input / speed evidence</th></tr></thead><tbody>${rows}</tbody></table>`:''}</details>`,true);

  // 5. Conversation transplants: what moved, and whether it paid back.
  $('lb-transplant').innerHTML=renderSessionTransplant(g?.session_transplant,now);

  // 6. Shadow: what the router would have done, without doing it.
  const shadow=g?.routing_shadow;
  $('lb-shadow').innerHTML=shadow
    ?panel('Shadow evaluation — what it would have moved',
      `<p class="routing-math-line">${shadow.enabled?'A parallel pass scores queued work every time without moving it; the two answers are compared before any behaviour change is trusted.':'The shadow pass is off.'}</p>
<ul class="routing-math-counters">${[
        stat('Evaluations',fmt(shadow.evaluations),'Times the shadow pass scored a queued request.'),
        stat('Would move',fmt(shadow.would_move),'Occasions the shadow judged a move would have helped.'),
        stat('Insufficient evidence',fmt(shadow.insufficient_evidence),'Occasions the shadow abstained because timing was unknown.'),
        stat('Skipped',fmt(shadow.skipped),'Occasions the shadow declined to consider the request at all.'),
        stat('Errors',fmt(shadow.errors),'Exceptions inside the shadow pass.'),
        stat('Predictor',shadow.predictor??'—','Which predictor the shadow used. Unvalidated means it is not trusted for real moves.'),
      ].join('')}</ul>
${shadow.last?`<p class="routing-math-line"><b>Last shadow verdict</b> ${word(shadow.last.verdict)} · ${word(shadow.last.reason)} · ${esc(shadow.last.source??'—')} → ${esc(shadow.last.alternative??'no alternative')}${Number.isFinite(shadow.last.saving_ms)?` · predicted saving ${fmt(Math.round(shadow.last.saving_ms/100)/10)}s`:' · no predicted saving'}</p>`:''}`,false)
    :'';
}
function renderDevices(devices,workers,now,stale,scales,controls) {
  const viewport={x:window.scrollX,y:window.scrollY};
  const container=$('devices'),existing=new Map([...container.querySelectorAll('.device')].map(el=>[el.dataset.workerId,el]));
  if(!devices.length){container.innerHTML=`<article class="device onboarding"><h2>Add your first model server</h2><p>Register an already-running local endpoint or an endpoint reached through your existing SSH login. Star Gate checks model and context, then leaves routing paused until you enable it.</p>${controls?'<button type="button" class="button" data-add-first>Open server setup</button>':'<p class="muted">Enable local server controls in private Star Gate configuration to register from this dashboard.</p>'}</article>`;return;}
  if(!existing.size)container.replaceChildren();
  const existingOrder=new Map([...existing.keys()].map((id,index)=>[id,index]));
  const serving=d=>{
    const worker=workers.find(w=>w.id===d.id),media=workloadInfo(d.id,now);
    const nativeBusy=!fleetWorkloadsUnavailable&&(fleetWorkloads.native_engines??[]).some(row=>row.worker_id===d.id&&row.state==='busy'&&Number.isFinite(row.observed_at)&&now>=row.observed_at&&now-row.observed_at<20000);
    return Boolean(worker?.is_healthy&&!worker.drained&&!worker.quarantine||media&&!media.old&&!media.warning||nativeBusy);
  };
  const mediaIds=mediaWorkerIds(workers,now,devices);
  const presentation=fleetPresentation(workers.filter(w=>devices.some(d=>d.id===w.id)),mediaIds);presentation.devices=new Map(devices.map(d=>[d.id,d]));
  const ordered=devices.filter(d=>!presentation.owner.has(d.id)&&(showArchived||!archivedWorkers.includes(d.id))).sort((a,b)=>stale
    ?(existingOrder.get(a.id)??devices.length)-(existingOrder.get(b.id)??devices.length)
    :Number(serving(b))-Number(serving(a)));
  ordered.forEach((d,i)=>{
    const template=document.createElement('template');template.innerHTML=device(d,workers.find(w=>w.id===d.id),now,stale,i+1,scales,controls,presentation);
    const fresh=template.content.firstElementChild;let current=existing.get(d.id);
    if(!current)current=fresh;
    else{
      patchDeviceNode(current,fresh);
    }
    if(container.children[i]!==current)container.insertBefore(current,container.children[i]||null);
    existing.delete(d.id);
  });
  for(const el of existing.values())el.remove();
  // WebKit can move the viewport when replacing its anchor inside a card.
  // This synchronous refresh must not move the reader; no user input can occur
  // between this snapshot and restoration. User-initiated tab scrolling is separate.
  if(window.scrollX!==viewport.x||window.scrollY!==viewport.y)window.scrollTo(viewport.x,viewport.y);
}
function refreshRoutingControls() {
  const turnsApply=$('conversation-turn-apply');if(turnsApply)turnsApply.disabled=workerBusy||!workerControlsReady||workerUiStale||turnsExpected===null;
  // The fresh-install onboarding tile is not a worker and has no routing node.
  for(const el of $('devices').querySelectorAll('.device[data-worker-id]')){
    const w=visibleWorkers.find(w=>w.id===el.dataset.workerId),template=document.createElement('template');
    template.innerHTML=routingMarkup(w,{stale:workerUiStale,controls:workerControlsVisible,blockedBy:fleetPresentation(visibleWorkers,mediaWorkerIds(visibleWorkers,Date.now(),lastDevicesSpec?.devices??[])).sharedWith.get(w?.id)??[],recovering:recoveryState?.workers?.some(r=>r.worker_id===w?.id&&r.state==='recovering')});
    updateRoutingNode(el.querySelector('.worker-routing'),template.content.firstElementChild);
  }
}
function serverVerdict(d,w,now,stale=false) {
  if(stale||!w)return {level:'unknown',label:'Status stale',detail:'Live gateway status is unavailable; values are historical.'};
  if(w.quarantine)return {level:'bad',label:'Quarantined',detail:'Star Gate isolated this server after a generation fault. Use the recovery/readmission controls only after reviewing the evidence.'};
  if(w.maintenance_locks?.length)return {level:'paused',label:'Maintenance',detail:`Named lock${w.maintenance_locks.length===1?'':'s'} ${w.maintenance_locks.map(lock=>lock.name).join(', ')} prevent all routing and automatic recovery. Review deadlines only warn; they never auto-release.`};
  if(w.drained&&w.load===0&&!w.queued)return {level:'paused',label:'Paused',detail:`Routing is explicitly paused. Endpoint ${w.is_healthy?'ready':'unavailable'}; this does not establish physical-machine health. ${managementDetail(w)}`};
  if(!w.is_healthy)return {level:'bad',label:'LLM unavailable',detail:managementDetail(w)};
  if(w.drained)return {level:'paused',label:w.load?'Pausing':'Paused',detail:w.load?'No new work is admitted; an already admitted request is still finishing.':'No new gateway requests are admitted to this server.'};
  const waiting=Number.isSafeInteger(w.queued)?w.queued:0,oldest=Number.isFinite(w.oldest_queue_seconds)?w.oldest_queue_seconds:null;
  if(waiting>0)return {level:waiting>=3||oldest>=60?'warn':'busy',label:`Backed up · ${fmt(waiting)} waiting`,detail:`${fmt(waiting)} request${waiting===1?' is':'s are'} queued${oldest===null?'':`; oldest has waited ${fmt(oldest)} seconds`}.`};
  if(w.load)return {level:'busy',label:'Serving',detail:`${w.load===1?'One request is':fmt(w.load)+' requests are'} active and no request is waiting behind ${w.load===1?'it':'them'}.`};
  if(d?.backend==='openai'||d?.endpoint_metrics){
    const engine=d.endpoint_metrics,at=engine?.activity_at??engine?.at;
    const known=engine?.connected&&Number.isFinite(at)&&now>=at&&now-at<15000&&engine.live_activity!==false&&engine.phase==='idle'&&engine.running===0;
    return known?{level:'ok',label:'Ready · idle',detail:'The endpoint reports no active engine requests; gateway routing is enabled.'}:{level:'unknown',label:'Ready · engine activity unknown',detail:'Gateway routing is ready. Current engine activity is not established, including work from direct clients.'};
  }
  const eventAge=Number.isFinite(d?.last_event)?now-d.last_event:null;
  if(d?.telemetry_configured!==false&&(!d?.connected||eventAge>5*60000))return {level:'unknown',label:'Ready · telemetry stale',detail:'Routing is ready, but recent engine timing data is unavailable.'};
  return {level:'ok',label:'Ready · idle',detail:'Healthy, enabled and immediately free for a gateway request.'};
}
function cacheLight(d,now,stale) {
  const view=d.cache_continuity,worker=view?.status==='ready'&&Number.isFinite(view.checked_at)&&now-view.checked_at>=0&&now-view.checked_at<=15000?view.workers?.[d.id]:null;
  if(d.backend==='openai'||d.endpoint_metrics){
    const low=worker&&Number.isFinite(worker.last_low_reuse_at)&&now>=worker.last_low_reuse_at&&now-worker.last_low_reuse_at<=30*60000;
    return {level:low?'amber':'grey',details:`OpenAI cache evidence comes from completed Star Gate request usage, independently of engine activity. ${fmt(worker?.assessed_pairs)} consecutive request pairs assessed in retained audit history; ${fmt(worker?.reuse_observed)} with substantial reuse and ${fmt(worker?.partial_reuse)} with partial reuse. Checked ${age(view?.checked_at,now)}; latest assessed pair ${age(worker?.last_assessed_at,now)}. ${low?'Recent low reuse needs review.':'No current cache-health verdict is established.'} Direct-client requests are outside this evidence. Exact prefix equality, disk restore time and fault causality are unavailable.`};
  }
  const recent=(d.recent??[]).filter(row=>row.kind==='start'&&/^[a-f0-9]{64}$/.test(d.backend_epoch??'')&&row.backend_epoch===d.backend_epoch&&now-row.time>=0&&now-row.time<=30*60000);
  const hits=recent.filter(row=>row.cached>0).length;
  const fresh=!stale&&d.connected&&Number.isFinite(d.last_event)&&now-d.last_event>=0&&now-d.last_event<=15000;
  const low=worker&&Number.isFinite(worker.last_low_reuse_at)&&now-worker.last_low_reuse_at>=0&&now-worker.last_low_reuse_at<=30*60000;
  const level=!fresh?'grey':low?'amber':hits>=3?'green':'grey';
  const reason=low?'Recent low reuse needs review':hits>=3?'Repeated reuse observed':'Not enough recent reuse evidence';
  const spans=(d.cache_cost?.samples??[]).filter(row=>row.kind==='disk_load'&&Number.isFinite(row.ms)&&row.ms>=0&&now-row.time>=0&&now-row.time<=3600000);
  const load=spans.length?`${fmt(spans.reduce((sum,row)=>sum+row.ms,0)/1000)}s in ${spans.length} measured disk-load spans in the last hour.`:'Disk-load time unavailable.';
  const details=`${reason}. ${hits} starts reused a prefix among ${recent.length} retained starts in the last 30 minutes; at most 30 non-chunk engine events are retained. ${fmt(worker?.assessed_pairs)} consecutive request pairs assessed; checked ${age(view?.checked_at,now)}. ${fmt(worker?.high_suspicion_low_reuse)} stronger-suspicion and ${fmt(worker?.unconfirmed_low_reuse)} unconfirmed low-reuse pairs in retained audit history. ${load} Extra time caused by lost reuse: unknown. These counts do not prove a cache defect. A cold start or successful disk restore is not itself a problem. Confidence: bounded engine reuse observations; exact prefix equality and fault causality are unavailable. Next: ${low?'Check history edits, compaction, process changes and prefix evidence for the affected turn.':'Inspect a pair of completed same-session turns if reuse was expected but not observed.'} ${!fresh?'Live telemetry is stale or unavailable.':''}`;
  return {level,details};
}
function performanceLightDetail(value,kind,history,now) {
  const labels={matched_comparison:'Matched comparison',insufficient_matched_history:'Insufficient matched history',awaiting_sustained_confirmation:'Awaiting sustained confirmation',peer_configuration_unverified:'Equivalent peer configuration is unverified',history_reader_unavailable:'History reader unavailable',idle:'Idle',stale_or_unavailable:'Stale or unavailable'};
  const summary=comparison=>!comparison?'Unknown':comparison.level==='grey'?labels[comparison.reason]??'Unknown':`${fmtWhole(comparison.recent?.tps)} vs ${fmtWhole(comparison.baseline_tps)} t/s; ${fmt(Math.max(0,comparison.slowdown)*100)}% slower, ${fmt(comparison.recent?.requests)} recent requests, ${fmtWhole(comparison.recent?.seconds)} active seconds, ${fmt(comparison.matched_fraction*100)}% matched`;
  const basis=value?.configuration_basis==='operator_attested_profile'?'Matching operator-attested hardware, model, quantization, build and serial concurrency. Attestation is not live verification.':'Same backend process only; cross-restart build/configuration and equivalent hardware peers are unverified. No overlapping prompt starts are admitted to the comparison.';
  return [
    `${labels[value?.reason]??'Awaiting history'} · last 30 minutes. Self: ${summary(value?.self)}. Peers: ${summary(value?.peers)}. Verdict basis: ${(value?.basis??'none').replaceAll('_',' ')}. Measurement ${age(value?.as_of,now)}.`,
    kind==='decode'?'Accounting: generated-token deltas / active decode seconds, including thinking. Prefill, queue and idle are excluded. Context uses power-of-two token bands.':'Accounting: new-token deltas / active prefill seconds. Cold, cached suffix and restored suffix work are separate. Context and suffix use power-of-two token bands; disk-load time is excluded.',
    `Confidence: limited by workload bands and observed coverage. ${basis} Baseline: up to seven days, excluding recent work; oldest matching sample ${age(value?.history_from,now)}.`,
    `At least three requests and 60 active seconds per matched cohort; 80% of recent time must match. Slowdowns need two disjoint ten-minute blocks, each with two requests and 20 active seconds. Thresholds: ${fmt((history?.thresholds?.amber??.15)*100)}% amber / ${fmt((history?.thresholds?.red??.30)*100)}% red.`,
    history?.partial_history||history?.skipped_intervals?`Evidence exclusions: ${Object.entries(history?.exclusion_reasons??{}).map(([key,n])=>`${key.replaceAll('_',' ')} (${fmt(n)})`).join('; ')||'reader gaps or history limits'}.`:null,
    'Next: check workload/context, concurrency, build changes and hardware telemetry before attributing a slowdown to a server fault.'
  ].filter(Boolean).join('\n\n');
}
function performanceLightsMarkup(d,now,stale) {
  const history=d.performance_history,worker=history?.workers?.[d.id];
  const levels={green:'Normal',amber:'Review',red:'Slow',grey:'Unknown'};
  return `<div class="performance-lights" aria-label="Observed performance">${['decode','prefill','cache'].map(kind=>{
    const title=kind==='cache'?'Cache hits':kind==='decode'?'Decode':'Prefill';
    const value=kind==='cache'?cacheLight(d,now,stale):worker?.[kind];
    const endpoint=d.backend==='openai'||d.endpoint_metrics;
    const level=endpoint?(kind==='cache'?value.level:'grey'):stale?'grey':Object.hasOwn(levels,value?.level)?value.level:'grey';
    const detail=kind==='cache'?value.details:endpoint?'Matched performance comparisons are not available for this OpenAI backend. Live engine rates and engine-session averages are shown above; they do not establish a slowdown against equivalent workloads. Historical engine-log comparisons do not apply to this endpoint.':performanceLightDetail(value,kind,history,now);
    const label=kind==='cache'&&level==='green'?'Reuse':levels[level];
    return `<button type="button" class="performance-light" data-light="${kind}" data-level="${level}" data-light-title="${title}" data-light-detail="${esc(detail)}" title="${esc(detail)}" aria-label="${title}: ${label}. Open evidence"><span class="light-dot" aria-hidden="true"></span><span>${title}</span><small>${label}</small></button>`;
  }).join('')}</div>`;
}

function rollingRateNote(value){
  const known=Number.isFinite(value?.mean_tps),trend=['up','down','steady'].includes(value?.trend)?value.trend:'insufficient';
  const direction={up:'↑',down:'↓',steady:'→',insufficient:''}[trend];
  const span=Number.isFinite(value?.history_span_ms)?Math.min(6,value.history_span_ms/3600000):0;
  const comparison=Number.isFinite(value?.change_pct)?`${value.change_pct>=0?'+':''}${value.change_pct.toFixed(1)}%: latest 3h versus preceding 3h (${fmtWhole(value.recent_mean_tps)} versus ${fmtWhole(value.previous_mean_tps)} t/s).`:'Trend needs at least 3 timing intervals and 60 active seconds in each 3h half, with complete readable history.';
  const detail=known?`Rolling 6h: total observed tokens / active processing seconds; idle time excluded. ${value.samples} timing intervals, ${Math.round(value.active_seconds)} active seconds. Available measurement span: ${span.toFixed(2)}h of 6h${value.partial_history?'; partial history':''}. ${comparison} Changes under 5% are steady. Workload and context length affect observed speed.`:`Rolling 6h average unavailable (${value?.status??'awaiting history'}).`;
  return `<span class="rolling-rate" tabindex="0" title="${esc(detail)}">6h avg ${known?fmtWhole(value.mean_tps):'—'} t/s${direction?` <span class="rate-trend ${trend}" aria-label="${trend==='up'?'faster':trend==='down'?'slower':'steady'}">${direction}</span>`:''}</span>`;
}

let fleetWorkloads={observed_at:null,workloads:[]},fleetWorkloadsUnavailable=false;
function workloadInfo(id,now) {
  const rows=(fleetWorkloads.workloads??[]).filter(row=>row.worker_id===id);
  if(!rows.length)return null;
  const job=rows[0],routeOld=fleetWorkloadsUnavailable||!Number.isFinite(fleetWorkloads.observed_at)||now-fleetWorkloads.observed_at>15000;
  // Route age is not job age. observed_at is this poll's own timestamp and stays
  // current forever, so a record whose heartbeat stopped hours ago still reads
  // fresh when measured only against the route. Age each record on its own
  // clock instead, and classify a finished operation as finished work: a
  // completed job used to pin an engine name, "Media active" and an open drawer
  // onto an otherwise idle LLM worker indefinitely.
  const heartbeat=Date.parse(job.heartbeat_at??job.changed_at??job.started_at??'');
  const recordOld=!Number.isFinite(heartbeat)||heartbeat>now||now-heartbeat>15*60*1000;
  const terminal=['completed','failed','cancelled'].includes(job.state);
  const old=routeOld||(!terminal&&recordOld);
  const terminalLabels={completed:'Media operation finished',failed:'Media operation failed',cancelled:'Media operation cancelled'};
  const labels={starting:'Preparing',waiting_idle:'Waiting for LLM work to finish',starting_media:'Loading media engine',transferring_inputs:'Transferring reference files',generating:job.state==='queued'?'Queued in media engine':'Generating',observing_media:'Checking native job status',retaining_results:'Saving generated files',waiting_media_idle:'Waiting for other media work',restoring_llm:'Loading original LLM',checking_llm:'Verifying LLM and cache',needs_attention:'LLM return needs attention',observation_failed:'Operation status unavailable',launch_uncertain:'Runner launch unconfirmed'};
  const warning=old||rows.length>1||!labels[job.phase]||['needs_attention','observation_failed','launch_uncertain','observing_media'].includes(job.phase)||job.state==='uncertain';
  return {...job,old,terminal,warning,engine:job.kind==='video'?'MiniMax H3':job.kind==='music'?'ACE-Step':'Media',label:old?'Last known media operation':rows.length>1?'Conflicting operation records':job.state==='uncertain'?'Native submission unconfirmed':terminal?`${terminalLabels[job.state]}${labels[job.phase]?` · ${labels[job.phase]}`:''}`:labels[job.phase]??'Operation status unknown'};
}
function nativeMediaProgressMarkup(job,now) {
  const p=job.native_progress;
  if(!p||!Number.isFinite(p.at))return '<p class="muted">Waiting for native step progress. No completion estimate is available.</p>';
  const ageMs=now-p.at,live=!job.old&&p.connected&&ageMs>=0&&ageMs<30000;
  const measured=Number.isSafeInteger(p.value)&&Number.isSafeInteger(p.max)&&p.max>0&&p.value>=0&&p.value<=p.max;
  const sampler=['KSampler','KSamplerAdvanced'].includes(p.node_type),label=sampler?'Sampling steps':'Node progress';
  const nodeLabel=sampler?'Sampling':({VAEDecode:'Decoding video',VAEDecodeAudio:'Decoding audio',UNETLoader:'Loading video model',CLIPLoader:'Loading text/vision model'})[p.node_type]??p.node_type??(p.node?'Node '+p.node:'Between nodes');
  return `<div class="fleet-native-progress"><strong title="${esc(p.node_type??'')}">${esc(nodeLabel)}${measured?' · '+fmt(p.value)+' / '+fmt(p.max)+(sampler?' steps':''):''}</strong>${measured?`<progress value="${p.value}" max="${p.max}" aria-label="${label}: ${p.value} of ${p.max}"></progress>`:''}<p>${live?'Latest native update':'Last observed native update'} · ${age(p.at,now)}${!p.connected?' · progress connection unavailable':''}. Current node only; this is not whole-job completion.</p></div>`;
}
function workloadMarkup(job,w,now) {
  const elapsed=value=>{const t=Date.parse(value);return Number.isFinite(t)&&t<=now?`${Math.floor((now-t)/60000)}m ${Math.floor((now-t)%60000/1000)}s`:'Unknown';};
  const heartbeat=Date.parse(job.heartbeat_at),fresh=!job.old&&Number.isFinite(heartbeat)&&now>=heartbeat&&now-heartbeat<30000;
  const llm=job.phase==='waiting_idle'?'Finishing existing LLM work before switching.':job.phase==='checking_llm'?'Checking real responses and cache reuse before readmission.':job.phase==='restoring_llm'?'Original LLM is loading; return is not yet verified.':job.phase==='needs_attention'?'Return failed or needs attention. Inspect the operation.':'Original LLM will be restored and checked after media work.';
  return `<section class="fleet-media" aria-label="${esc(job.engine)} workload"><div class="fleet-media-heading"><strong>${esc(job.engine)}</strong><span>${esc(job.label)}</span></div><div class="fleet-media-facts"><div><span class="label">OPERATION ELAPSED</span><strong>${elapsed(job.started_at)}</strong></div><div><span class="label">CURRENT STAGE</span><strong>${elapsed(job.changed_at)}</strong></div><div><span class="label">BATCH</span><strong>${job.batch_size>1?`${fmt(job.batch_index)} / ${fmt(job.batch_size)}`:'Single job'}</strong></div></div><p class="fleet-media-job">Job <code>${esc(job.job_id)}</code> · ${esc(job.state)}${job.outputs_state?' · outputs '+esc(job.outputs_state):''}</p><p class="fleet-media-heartbeat" data-level="${fresh?'good':'warning'}">${fresh?'Runner heartbeat received':'Runner heartbeat unavailable or old'}${Number.isFinite(heartbeat)?' · '+age(heartbeat,now):''}. This is a runner check-in, not measured generation progress.</p>${['generating','observing_media'].includes(job.phase)?job.kind==='video'?nativeMediaProgressMarkup(job,now):'<p class="muted">Generation steps and completion time are not reported by this engine connection.</p>':''}<p class="fleet-media-return"><strong>Return to LLM:</strong> ${job.old?'Status is out of date; return is not confirmed.':esc(llm)}${w?.quarantine?' LLM is quarantined.':''}</p><a href="#media" data-media-engine="${job.kind==='video'?'h3':'ace-step'}">View ${job.kind==='video'?'video':'music'} jobs, results and errors →</a></section>`;
}
function nativeMediaMarkup(id,now,machines=[]){
  const rows=(fleetWorkloads.native_engines??[]).filter(row=>row.worker_id===id);
  if(!rows.length)return '';
  const observed=rows.map(row=>{
    const fresh=!fleetWorkloadsUnavailable&&Number.isFinite(row.observed_at)&&now>=row.observed_at&&now-row.observed_at<20000;
    const state=fresh?row.state:'unknown',name=row.engine==='comfyui'?'H3 / ComfyUI':row.engine==='ace-step'?'ACE-Step':'Media';
    const machine=(Number.isSafeInteger(row.member)?machines?.[row.member]:machines?.length===1?machines[0]:null);
    const host=machine?machine.replace(/^spark(\d+)$/i,'Spark $1'):Number.isSafeInteger(row.member)?`Member ${row.member+1}`:id;
    const counts=Number.isSafeInteger(row.running_count)&&Number.isSafeInteger(row.waiting_count);
    const label=!fresh?(row.observed_at==null?'Not checked':'Stale'):state==='busy'?(counts?`${row.running_count} running · ${row.waiting_count} queued`:'Busy'):state==='idle'?'Queue empty':'Unknown';
    const detail=!fresh?'Current queue observation unavailable.':state==='unknown'?(row.reason??'Native queue unavailable.'):state==='idle'?'Native queue observed empty.':label;
    return {row,state,name,host,label,detail};
  });
  const active=observed.filter(item=>item.state==='busy'),inactive=observed.filter(item=>item.state!=='busy');
  const uncertain=inactive.filter(item=>item.state!=='idle').length;
  const summary=rows.every(row=>row.observed_at==null)?'on demand':[active.length?`${active.length} active engine${active.length===1?'':'s'}`:null,uncertain?`${uncertain} unavailable`:null,!active.length&&!uncertain?'Queues empty':null].filter(Boolean).join(' · ');
  const rowMarkup=({row,state,name,host,label,detail})=>`<div class="fleet-native-row" data-state="${esc(state)}" title="${esc(detail)}"><span class="fleet-native-host">${esc(host)}</span><strong>${esc(name)}</strong><span class="fleet-native-state">${esc(label)}</span><span class="fleet-native-age">${Number.isFinite(row.observed_at)?age(row.observed_at,now):'—'}</span></div>`;
  return `<div class="fleet-native-media" aria-label="Native media engines">${active.map(rowMarkup).join('')}<details class="fleet-native-details"><summary${uncertain&&rows.some(row=>row.observed_at!=null)?' class="media-uncertain"':''}>Media · ${esc(summary)}</summary>${inactive.map(rowMarkup).join('')}<p>Idle status is checked on demand from the Media tab. Queues include direct clients. An empty queue does not prove whole-machine idleness or job completion.</p><dl>${observed.map(({row,name,host,detail})=>`<dt>${esc(host)} · ${esc(name)}</dt><dd>${esc(detail)}${row.state==='busy'&&Array.isArray(row.running)?` Native jobs: ${[...row.running,...(row.waiting??[])].map(esc).join(', ')}.`:''}</dd>`).join('')}</dl></details></div>`;
}
function device(d, w, now, stale, index = 1, scales={}, controls=false, presentation=null) {
  const workload=workloadInfo(d.id,now);
  const nativeActive=!stale&&!fleetWorkloadsUnavailable&&(fleetWorkloads.native_engines??[]).some(row=>row.worker_id===d.id&&row.state==='busy'&&Number.isFinite(row.observed_at)&&now>=row.observed_at&&now-row.observed_at<20000);
  if(workload&&stale){workload.old=true;workload.warning=true;workload.label='Last known media operation';}
  const engineBusy=!stale&&d.endpoint_metrics?.connected&&now-d.endpoint_metrics.at>=0&&now-d.endpoint_metrics.at<15000&&d.endpoint_metrics.running>0;
  const state = engineBusy&&['prefill','decode','mixed'].includes(d.endpoint_metrics.phase)?d.endpoint_metrics.phase:!w?.load&&engineBusy?'engine busy':phase(d,w,now,stale);
  const bad = workload?stale||workload.warning:stale || !w?.is_healthy;
  const verdict=workload?{level:workload.warning||stale?'unknown':'busy',label:workload.label,detail:'Star Gate media operation; LLM availability is shown separately.'}:nativeActive?{level:'busy',label:'Native media work',detail:'The enrolled media engine reports running or queued jobs, including direct clients.'}:!w?.load&&engineBusy?{level:'busy',label:'Engine reports activity',detail:'The endpoint reports active work, but Star Gate has no dispatched request on this worker. Direct clients and engine cleanup are outside Star Gate request accounting.'}:serverVerdict(d,w,now,stale);
  const metric = (kind, title) => {
    const endpoint=d.endpoint_metrics??(d.backend==='openai'?{}:null);
    if(endpoint){
      const live=!stale&&endpoint.connected&&Number.isFinite(endpoint.at)&&now-endpoint.at>=0&&now-endpoint.at<15000;
      const liveRate=live?endpoint['live_'+kind+'_tps']:null;
      const hasLive=Number.isFinite(liveRate)&&endpoint.running>0&&(endpoint.phase==='mixed'||endpoint.phase===kind||(kind==='decode'&&endpoint.phase==='thinking'));
      const rate=kind==='prefill'?endpoint.prefill_tps:hasLive?liveRate:endpoint[kind+'_tps'];
      // Decode is judged on completed requests over a window. A single poll
      // interval mixes concurrency, prefill gaps and scrape timing, so it stays
      // a secondary "instant" value instead of the headline.
      const history=kind==='decode'?d.rolling_rates?.decode:null,historyRate=Number.isFinite(history?.mean_tps)?history.mean_tps:null;
      const solo=Number.isFinite(history?.solo_tps)?history.solo_tps:null;
      const headline=historyRate!==null?historyRate:rate;
      const label=historyRate!==null?`6h phase mean · ${fmtWhole(history.samples)} req`
        :!live?'Historical · '+age(endpoint.at,now):hasLive&&kind!=='prefill'?'Instant':kind==='prefill'&&endpoint.source==='omlx'?'Average · incl. overhead':'Session average';
      const chunk=`${historyRate!==null?`<span class="metric-live-chunk">${solo!==null?`solo ${fmtWhole(solo)}`:'no solo evidence'}</span>`:''}${kind==='prefill'&&hasLive?`<span class="metric-live-chunk">${fmtWhole(liveRate)} live</span>`:historyRate!==null&&hasLive?`<span class="metric-live-chunk">${fmtWhole(liveRate)} instant</span>`:''}`;
      const detail=historyRate!==null?`Completed-request decode over the rolling 6h: generation tokens divided by summed per-request decode seconds, a duration-weighted ratio of sums, not a mean of per-request speeds. ${fmtWhole(history.samples)} completed requests, ${Math.round(history.active_seconds/60)} minutes of summed request decode time${solo!==null?`, solo ${fmt(solo)} t/s from ${history.solo_samples} intervals bracketed by at most one running request`:''}. Trend ${history.trend}.`:'';
      return `<div class="metric-block ${live?'':'metric-stale'}"><span class="label">${title}</span><div class="rate ${kind}">${fmtWhole(headline)}<em>t/s</em></div><div class="metric-scope" title="${esc(detail)}"><span>${label}</span>${chunk}</div>${chart(endpoint.series,kind,now)}<div class="chart-caption">15m · 20s avg · ${kind==='prefill'?(endpoint.source==='omlx'?'chunk speed':'completed-request prefill speed'):'instant poll rate, includes concurrency'}</div></div>`;
    }

    const noSamples=endpoint?!Number.isFinite(endpoint[kind+'_tps'])&&!(endpoint.series??[]).some(s=>s.kind===kind):!Number.isFinite(d[kind]?.tps)&&!(d.series??[]).some(s=>s.kind===kind);
    if(noSamples)return `<div class="metric-block metric-stale"><span class="label">${title}</span><p class="muted">No engine measurements yet.</p></div>`;
    const m = d[kind];
    const staleMetric=stale||!Number.isFinite(m?.time)||now-m.time>60000;
    const explanation=kind==='decode'?'Generation speed reported by the engine, including thinking and answer tokens.':'Prompt-processing speed reported by the engine.';
    const measured=`${staleMetric?'Last':'Latest'} measurement: ${age(m?.time,now)}. Values are engine observations, not a promise of current speed.`;
    return `<div class="metric-block ${staleMetric?'metric-stale':''}"><span class="label" title="${explanation}">${title}</span><div class="rate ${kind}">${fmtWhole(m?.tps)}<em>t/s</em></div><div class="metric-note" title="${esc(measured)}">${rollingRateNote(d.rolling_rates?.[kind])} · ${age(m?.time, now)}</div>${chart(d.series, kind, now,scales[kind])}<div class="chart-caption" title="${esc(scales.detail)} Exact ceiling: ${scales[kind]} t/s. Gaps compressed; not a shared wall-clock axis.">15m · 20s avg · 0–${fmtWhole(scales[kind])} t/s</div></div>`;
  };
  const gatewayActivity=(!stale&&w)?(controls?`<button type="button" class="request-chip" data-action="concurrency" data-id="${esc(d.id)}" title="Gateway requests active / configured slots${Number.isSafeInteger(w.queued)&&w.queued>0?`; ${fmt(w.queued)} queued in Star Gate`:''}. Click to edit the configured slots — the worker must be paused and idle first.${d.backend==='openai'&&!d.endpoint_metrics?.connected?' · native speed metrics unavailable':''}">${fmt(w.load??0)}/${fmt(w.max_concurrent_requests??1)}${Number.isSafeInteger(w.queued)&&w.queued>0?` · ${fmt(w.queued)}q`:''}</button>`:`<span class="request-chip" title="Gateway requests active / configured slots${Number.isSafeInteger(w.queued)&&w.queued>0?`; ${fmt(w.queued)} queued in Star Gate`:''}${d.backend==='openai'&&!d.endpoint_metrics?.connected?' · native speed metrics unavailable':''}">${fmt(w.load??0)}/${fmt(w.max_concurrent_requests??1)}${Number.isSafeInteger(w.queued)&&w.queued>0?` · ${fmt(w.queued)}q`:''}</span>`):'';
  const endpoint=d.endpoint_metrics;
  const metricsFresh=!stale&&endpoint?.connected&&Number.isFinite(endpoint.at)&&now>=endpoint.at&&now-endpoint.at<15000;
  const metricsInfo=endpoint?`<div class="server-metrics-status"><span>${metricsFresh?'Updated':'Unavailable'} · ${age(endpoint.at,now)}</span><details class="measurement-info"><summary>Metric details</summary><div><p>${esc(endpoint.source??'Endpoint')} · ${fmt(endpoint.running)} active · ${fmt(endpoint.waiting)} waiting · ${fmt(endpoint.requests)} completed</p><p>${endpoint.source==='omlx'?'Prefill is an engine-session average: newly processed tokens divided by time to first token, including setup, waiting and cache work. It is not pure compute speed. Live prefill and its chart show latest-chunk speed.':endpoint.source==='tensorfold'?'Prefill speed is a completed-request average: newly computed prompt tokens divided by engine prefill seconds, counted when requests finish. Cached tokens are excluded. Phase comes from the engine\'s own stream gauges (filling and decoding), sampled every two seconds. Decode rates use running-reply token changes over polling intervals.':'Prefill chart points use newly computed KV tokens divided by engine-reported prefill seconds for requests completed since the last sample. Cached tokens are excluded. Blue runs from scheduling to the first generated token; green follows generation. Phases are sampled every 2 seconds; a single completed request refines the blue duration from engine timings, with about one poll of placement uncertainty. Decode rates use token changes over polling intervals.'}</p><p>Decode includes thinking and answer tokens. Chart lines use a trailing 20-second average of samples. Raw measurements and headline speeds are unchanged. Charts cover 15 minutes with gaps compressed; missing samples do not prove idle.</p></div></details></div>`:'';
  const duration=!stale&&w?.load&&Number.isFinite(w.active_seconds)&&Math.floor(w.active_seconds/60)>0?`<span class="remaining-estimate" title="Elapsed time of the active Star Gate request; not an estimate">${fmtWhole(Math.floor(w.active_seconds/60))}m active</span>`:'';
  // The duration pill renders in the header chip row (see the return below), not
  // in device-engine: that row would otherwise sit mostly empty on every aligned
  // card. brand.css hides device-engine fleet-wide when no card has an engine chip.
  const engineTag=`<div class="device-engine">${workload?`<span class="engine-chip${workload.terminal?' is-terminal':''}">${esc(workload.engine)}</span>`:''}</div>`;
  const phaseRedundant=!!workload||['unavailable','paused'].includes(state)||nativeActive;
  const llmReadings=`${thinkingIndicator(w,stale,now)}<div class="metrics">${metric('decode','DECODE')}${metric('prefill','PREFILL')}</div>${metricsInfo}`;
  const offlineReadings=`<p class="muted">No LLM telemetry is available for this server right now${w?.is_healthy===false?' because Star Gate cannot reach its endpoint':''}. Hardware agents, media engines and power scripts are shown independently of LLM state.</p>`;
  const performance=performanceLightsMarkup(d,now,stale||!!workload||nativeActive||!(d.performance_history?.workers?.[d.id]?.active??w?.load));
  const unavailableLlm=!stale&&w&&!w.is_healthy&&!workload;
  const historicalLlm=unavailableLlm||nativeActive;
  const mediaWarning=fleetWorkloadsUnavailable?'<p class="fleet-media-warning">Media status unavailable; this machine’s workload cannot currently be confirmed.</p>':'';
  // Compact face: status dot + name + state word, one live line, conditional chips.
  const dotLevel={ok:'ok',busy:'busy',warn:'warn',bad:'bad',paused:'paused',unknown:'unknown'}[verdict.level]??'unknown';
  const thinkingLevel=(()=>{const info=thinkingInfo(w?.load?w.requested_thinking:w?.last_requested_thinking);return info.label&&info.label!=='—'?info.label.toLowerCase():null;})();
  const stateWord=!stale&&w?.quarantine?'quarantined':w?.direct_reserved===true?'direct use':w?.drained&&w.load===0&&!workload&&!nativeActive?'paused'+(w.is_healthy?'':' · endpoint unavailable'):!stale&&state==='unknown'&&w?.is_healthy===false?'endpoint unavailable':state==='mixed'?'prefill + generation':state==='decode'?(d.endpoint_metrics?'gen':'answering'):state==='thinking'?`thinking${thinkingLevel?` · ${thinkingLevel}`:''}`:state;
  const liveRates=(()=>{
    const e=d.endpoint_metrics;
    if(e){
      const live=!stale&&e.connected&&Number.isFinite(e.at)&&now-e.at>=0&&now-e.at<15000;
      const dLive=live?e.live_decode_tps:null,dHas=Number.isFinite(dLive)&&e.running>0&&(e.phase==='mixed'||e.phase==='decode'||e.phase==='thinking');
      const rolling=d.rolling_rates?.decode,stable=Number.isFinite(rolling?.mean_tps)?rolling.mean_tps:null;
      const decode=stable??(dHas?dLive:e.decode_tps),prefill=e.prefill_tps;
      const parts=[];
      if(Number.isFinite(decode)&&decode>0){
        const title=stable!==null?`6h completed-request decode mean, a per-request speed. ${fmtWhole(rolling.samples)} completed requests${Number.isFinite(rolling.solo_tps)?`; solo ${fmt(rolling.solo_tps)} t/s from ${rolling.solo_samples} single-stream intervals`:''}${dHas?`; instant fleet ${fmtWhole(dLive)} t/s`:''}. Includes thinking tokens.`:`Generation speed (${dHas?'live':'session average'}); includes thinking tokens`;
        parts.push(`<span class="rate-inline decode" title="${esc(title)}">↓${fmtWhole(decode)} t/s</span>`);
      }
      if(Number.isFinite(prefill)&&prefill>0)parts.push(`<span class="rate-inline prefill" title="Prompt-processing speed (${e.source==='omlx'?'engine-session average incl. overhead':'completed-request prefill'})">↑${fmtWhole(prefill)} t/s</span>`);
      return parts.join(' ');
    }
    const parts=[];
    for(const kind of ['decode','prefill']){const m=d[kind];if(Number.isFinite(m?.tps)&&m.tps>0&&!((stale||!Number.isFinite(m.time))||now-m.time>60000))parts.push(`<span class="rate-inline ${kind}" title="${kind==='decode'?'Generation':'Prompt-processing'} speed reported by the engine">${kind==='decode'?'↓':'↑'}${fmtWhole(m.tps)} t/s</span>`);}
    return parts.join(' ');
  })();
  const cacheUsage=(()=>{
    const u=d.cache_continuity?.usage,wu=u?.workers?.[d.id];
    if(!wu||!wu.requests)return '';
    const value=Number.isFinite(wu.recent_cached_fraction)?wu.recent_cached_fraction:wu.cached_fraction;
    const scope=Number.isFinite(wu.recent_cached_fraction)?`last ${fmt(wu.recent_requests)} request${wu.recent_requests===1?'':'s'}`:`${fmt(wu.requests)} requests`;
    const pair=d.cache_continuity?.workers?.[d.id];
    const caveat=pair?` Pair audit: ${fmt(pair.assessed_pairs)} consecutive pairs assessed${Number.isFinite(pair.last_assessed_at)?`, latest ${age(pair.last_assessed_at,now)}`:''}.`:' No consecutive-pair verdict established.';
    const title=`Share of prompt tokens returned as cached across completed Star Gate request usage (prompt-token-weighted, ${scope}). A first/cold turn is a natural miss; this is not a cache-health verdict.${caveat} Exact prefix equality and fault causality are unavailable.`;
    const low=pair&&Number.isFinite(pair.last_low_reuse_at)&&now-pair.last_low_reuse_at>=0&&now-pair.last_low_reuse_at<=30*60000;
    return `<span class="cache-chip${low?' warn':''}" title="${esc(title)}">⌀${value===null?'—':Math.round(value*100)+'%'} cache</span>`;
  })();
  const chips=thinkingIndicator(w,stale,now);
  const executionCapacityWarning=(()=>{const ec=w?.execution_capacity;if(stale||!ec?.unvalidated)return '';const n=ec.gateway_admissions;const label=`⚠ cap ${fmt(n)} unverified`;const title=`Star Gate admits up to ${fmt(n)} concurrent request${n===1?'':'s'} to this server, but the engine does not report its own execution limit, so this is a configured assumption, not a verified engine limit. Click to record the engine's real limit (this does not change the engine).`;return controls?`<button type="button" class="cache-chip warn" data-action="execution-capacity" data-id="${esc(d.id)}" title="${esc(title)}">${label}</button>`:`<span class="cache-chip warn" title="${esc(title)}">${label}</span>`;})();
  const liveLine=`<div class="device-live"><span class="state-word" data-level="${dotLevel}">${esc(stateWord)}</span><div class="device-rates">${liveRates}</div><div class="device-chips">${executionCapacityWarning}${cacheUsage}${mediaWarning?'<span class="cache-chip warn">media?</span>':''}</div></div>`;
  // One service-level activity strip, including for tensor-parallel pairs.
  // No independent machine/rank measurements are inferred.
  const mappedMachines=physicalMachines(w),machines=mappedMachines.length||1;
  const machineNote=machines>1?` This service maps to ${machines} physical machines. One strip shows service-level history, not separate machine measurements.`:!mappedMachines.length?' Physical machine mapping is unavailable.':'';
  const bar=`<div class="device-bar" data-lanes="1"><div class="bar-label">ACTIVITY · 15m</div>${timeline(d,now,1)}<span class="bar-note${machines>1?' pair':''}" title="Blue is prefill, green is decode or generation, amber is busy with phase unavailable, grey is idle or off, empty gaps mean the phase is unavailable.${esc(machineNote)}">${mappedMachines.length?'×'+machines:'scope ?'}</span><div class="activity-axis" aria-hidden="true"><span>−15m</span><span>−10m</span><span>−5m</span><span>now</span></div></div>`;
  const miniChart=kind=>{
    const e=d.endpoint_metrics;
    const svg=e?chart(e.series,kind,now):chart(d.series,kind,now,scales[kind]);
    const rate=e?(kind==='decode'?e.decode_tps:e.prefill_tps):d[kind]?.tps;
    const staleNote=e?'':(stale||!Number.isFinite(d[kind]?.time)||now-d[kind]?.time>60000?' · stale':'');
    return `<div class="mini-chart-block" title="${kind==='decode'?'Decode':'Prefill'} · last 15 minutes, 20-second rolling average${Number.isFinite(rate)?` · session average ${fmtWhole(rate)} t/s`:''}${staleNote}. Full block with methodology in Details."><span class="mini-label ${kind}">${kind==='decode'?'DEC':'PRE'}</span>${svg}</div>`;
  };
  const miniCharts=`<div class="device-minicharts">${miniChart('decode')}${miniChart('prefill')}</div>`;
  const detailBody=`<div class="metrics">${metric('decode','DECODE')}${metric('prefill','PREFILL')}</div>${metricsInfo}${hardwareMarkup(d.hardware,now)}${performance}`;
  const detailOpen=!!workload&&!workload.terminal;
  const alternatives=alternativeServicesMarkup(presentation?.nested.get(d.id)??[],w,{controls,stale,devices:presentation?.devices,now});
  const details=`<details class="device-details"${detailOpen?' open':''}><summary>Details${alternatives?` · ${(presentation?.nested.get(d.id)?.length??0)} alternative service${(presentation?.nested.get(d.id)?.length??0)===1?'':'s'}`:''}</summary>${workload?workloadMarkup(workload,w,now):''}${unavailableLlm?offlineReadings:''}${historicalLlm&&!unavailableLlm?llmReadings:detailOpen?llmReadings:detailBody}${alternatives}</details>`;
  const powerInfo=controls&&fleetPower?.enabled?fleetPower.members?.find(m=>m.worker_id===d.id):null;
  const latestReceipt=fleetPower?.recent?.find(r=>r.worker===d.id);
  const powerLabel=state=>({ready:'ready ✓',stopped:'stopped ✓',timeout:'timeout — unproven',failed:'failed ✗'}[state]??'');
  const powerLine=fleetPowerBusy.has(d.id)?'working…':latestReceipt?`${latestReceipt.action} · ${latestReceipt.verified&&latestReceipt.verified.state!=='unverified'?powerLabel(latestReceipt.verified.state):latestReceipt.ok?'ok':`exit ${latestReceipt.exit_code?? '?'}`} · ${new Date(latestReceipt.finished_at).toLocaleTimeString()}`:powerInfo?.busy?'working…':'';
  const offline=!workload&&!nativeActive&&(!endpoint||endpoint.connected!==true);
  // Connectivity describes this poll, not the retained activity window. Keep
  // its timeline visible; unknown phases remain gaps rather than invented idle.
  const compactBar=bar,compactCharts=offline?'<div class="device-minicharts"></div>':miniCharts;
  const sharedWith=presentation?.sharedWith.get(d.id)??[];
  const topologyWarning=presentation?.conflicts.has(d.id)?`<p class="device-topology-warning">Shared hardware also active: ${esc(presentation.conflicts.get(d.id).join(', '))}. Inspect the overlap.</p>`:sharedWith.length?`<p class="device-topology-warning">Hardware serving ${esc(sharedWith.join(', '))}; this is an alternative model profile.</p>`:'';
  const powerTitles={status:'Run the enrolled status script for this model.',start:'Start this model through its enrolled script. Readiness is verified against the endpoint before reporting Started.',stop:'Stop this model through its enrolled script. Refuses when gateway or direct work is active, when a same-hardware model still holds work, or when this is the last healthy LLM. Stopping a Spark pair stops both machines of that pair.'};
  const powerStrip=powerInfo?`<div class="device-power">${['status','start','stop'].map(a=>`<button type="button" class="power-button" data-power-action="${a}" data-power-worker="${esc(d.id)}"${fleetPowerBusy.has(d.id)||powerInfo.busy||a!=='status'&&sharedWith.length?' disabled':''} title="${esc(a!=='status'&&sharedWith.length?'Shared hardware is active on '+sharedWith.join(', ')+'. Manage the active services first.':powerTitles[a])}">${{status:'Status',start:'Start',stop:'Stop'}[a]}</button>`).join('')}<span class="power-status" title="${esc(latestReceipt?.output??'')}">${esc(powerLine)}</span></div>`:'';
  return `<article class="device ${workload&&!workload.terminal?'is-media':nativeActive?'is-native':''}" data-worker-id="${esc(d.id)}"><div class="device-top"><div class="device-identity"><span class="device-dot" data-level="${dotLevel}" title="${esc(verdict.detail)}"></span><span class="device-name-text" title="${esc(verdict.label)} — ${esc(verdict.detail)}${w?.served_model?` · serving ${esc(w.served_model)}`:''}">${esc(mappedMachines.length?mappedMachines.map(machineLabel).join(' + '):d.id.replace(/^spark/, 'Spark '))}</span></div><div class="device-header-status">${gatewayActivity}${duration}</div><div class="device-header-actions">${cardArchiveMarkup(w,{stale,controls})}${routingMarkup(w,{stale,controls,blockedBy:sharedWith,recovering:recoveryState?.workers?.some(r=>r.worker_id===w?.id&&r.state==='recovering')})}</div></div>${engineTag}${mappedMachines.length?`<div class="device-service" title="Worker ${esc(d.id)}${w?.served_model?` · ${esc(w.served_model)}`:''}"><span class="device-model">${(workload&&!workload.terminal||nativeActive)?'Media active · ':workload?.terminal?'Media finished · ':w?.is_healthy&&!w?.drained?'Serving ': 'Model profile: '}${w?.served_model?esc(w.served_model):'unreported'}</span></div>`:'<div class="device-service">Physical machine mapping unavailable</div>'}<div class="device-warnings">${topologyWarning}</div>${liveLine}${compactBar}${compactCharts}<div class="device-media">${mediaWarning}</div><div class="device-thinking">${offline?'':chips}</div><div class="device-footer">${nativeMediaMarkup(d.id,now,w?.physical_machines)}${powerStrip}</div>${details}</article>`;
}
const headlineSeverity=value=>['good','info','warning','critical'].includes(value)?value:'info';
function deterministicHealthAlerts(snapshot) {
  const gateway=snapshot?.gateway,workers=Array.isArray(gateway?.workers)?gateway.workers:[],recovery=Array.isArray(gateway?.recovery?.workers)?gateway.recovery.workers:[];
  const recoveryByWorker=new Map(recovery.map(worker=>[worker.worker_id,worker]));
  const alerts=[];
  for(const row of snapshot.generation_alerts?.rows??[])alerts.push({severity:'warning',text:`${row.worker}: a request ended at ${clock(row.at)} with ${row.kind==='reasoning_only_final'?'reasoning but no answer or tool output':'no observed answer, reasoning or tool output'}. This describes captured output only; no automatic retry or routing change was made.`});
  const fleet=`${fmt(gateway?.available)} of ${fmt(gateway?.total)} model servers are available`;
  for(const run of gateway?.client_watch?.runs??[])if(run.fresh&&run.process_alive&&run.diagnosis==='no_request_reached_dsg')alerts.push({severity:'warning',text:`${run.client} run ${run.watch_ref} reports waiting for a model, but no matching request reached Star Gate after ${fmt(run.state_seconds)}s. Recommendation: Inspect that client's provider transport; no model-server fault or frozen process is proven.`});
  for(const run of gateway?.client_watch?.runs??[])if(run.fresh&&run.process_alive&&run.diagnosis==='client_reported_error')alerts.push({severity:'warning',text:`${run.client} run ${run.watch_ref} reports a failed turn with no automatic continuation remaining. Recommendation: Inspect the client before resubmitting; this is not proof that replay is safe or that the model server failed.`});
  for(const worker of workers) {
    const name=String(worker?.id??'Unknown server').replace(/^spark/i,'Spark '),held=Array.isArray(worker?.holds)&&worker.holds.length>0;
    if(worker?.quarantine) {
      const waiting=Number.isSafeInteger(worker.recovery_waiting)&&worker.recovery_waiting>0?` ${fmt(worker.recovery_waiting)} request${worker.recovery_waiting===1?' is':'s are'} being held for this server.`:' ';
      const recoveryState=recoveryByWorker.get(worker.id),reason=recoveryState?.reason;
      const launchdAdvice={
        launchd_registration_absent:'The Mac service registration is missing. Ask the operator to inspect the established launcher; kickstart cannot restore a removed job, and Star Gate has no bootstrap authority.',
        launchd_gui_domain_unavailable:'The Mac GUI service domain is unavailable. Ask the operator to check the login/session state; this does not prove a model-server or accelerator fault.',
        launchd_state_unverified:'Mac service inspection could not establish the state. Check local permissions and service-manager output before taking action; absence is not proven.',
        launchd_native_disabled:'macOS explicitly disables this service. Respect that stop instruction; ask the operator before changing native service policy. Star Gate will not enable it.',
        launchd_disable_state_unverified:'The Mac native disable setting could not be verified. Check the enrolled helper version and launchctl inspection; unknown policy is not permission to start.'
      }[reason];
      const recommendation=launchdAdvice??(reason==='service_identity_or_profile_unverified'
        ?'Review and deliberately re-enroll the changed model service profile before recovery; simply enabling routing would bypass the safety boundary.'
        :reason==='profile_handback_confirmation_pending'
          ?'Leave the server idle while Star Gate confirms the same changed profile in a second inspection; no action has been authorized yet.'
          :reason==='profile_handback_disabled'
            ?'Review the changed profile, then enable verified profile hand-back or complete an operator-led enrollment.'
            :reason==='profile_handback_wait_for_admitted_work'
              ?'Wait for admitted work to finish; profile adoption and recovery cannot begin while a request is owned by this server.'
        :recoveryState?.eligible
          ?'Use the verified recovery control; Star Gate will restart only the enrolled service and test it before readmission.'
          :'Inspect the recovery blocker before readmission; do not simply enable routing.');
      alerts.push({severity:'critical',text:`${name} is quarantined after ${String(worker.quarantine.reason||'a generation fault').replaceAll('_',' ')}; ${fleet}.${waiting} Recommendation: ${recommendation}`});
      continue;
    }
    const overdue=(worker?.maintenance_locks??[]).filter(lock=>Number.isFinite(lock.review_at)&&lock.review_at<=Date.now());
    if(worker?.load>0&&Number.isFinite(worker.active_seconds)&&worker.active_seconds>=1800&&worker.queued>0){
      const d=snapshot.devices?.find(device=>device.id===worker.id),decode=d?.decode,now=snapshot.time??Date.now();
      const fresh=d?.connected&&Number.isFinite(decode?.time)&&now-decode.time>=0&&now-decode.time<=15000&&Number.isSafeInteger(decode.generated)&&decode.generated>=0;
      const progress=fresh?` Latest engine sample: ${fmt(decode.generated)} generated tokens${decode.thinking?' (thinking phase)':''}; ${fmtWhole(decode.tps)} t/s.`:' Fresh engine generation progress is unavailable.';
      alerts.push({severity:'warning',text:`${name}: one Star Gate request has held its slot for ${fmtWhole(Math.floor(worker.active_seconds/60))}m; ${fmt(worker.queued)} waiting.${progress} Recommendation: Review the long-running client request. Elapsed time alone does not prove a hang or authorize cancellation.`});
    }
    if(overdue.length)alerts.push({severity:'warning',text:`${name} remains protected by overdue maintenance lock${overdue.length===1?'':'s'} ${overdue.map(lock=>lock.name).join(', ')}. Recommendation: Confirm the external work is finished, then release the exact lock; Star Gate will keep routing paused until a separate checked Resume.`});
    // Operator pauses, maintenance locks and scoped agent holds are intentional capacity choices,
    // not faults. They stay explicit on the worker card without becoming alarms.
    if(worker?.drained||held)continue;
    if(worker?.is_healthy===false) {
      const waiting=Number.isSafeInteger(worker.recovery_waiting)&&worker.recovery_waiting>0?worker.recovery_waiting:0;
      alerts.push({severity:waiting>0?'critical':'warning',text:`${name} is enabled but unavailable; ${fleet}.${waiting?` ${fmt(waiting)} request${waiting===1?' is':'s are'} waiting for it.`:''} Recommendation: Inspect its readiness and verified management path before readmission.`});
    }
  }
  return alerts;
}
function renderPiClientSync(client){
  const panel=$('pi-client-sync');if(!panel)return;
  const reports=client?.reports??[];
  // Reports are an observation aid, never a control surface. Silence is not an
  // instruction and a failed report never authorizes a fleet change.
  $('pi-client-sync-status').textContent=reports.length?`${fmt(reports.length)} report${reports.length===1?'':'s'}${client?.malformed_lines?` · ${fmt(client.malformed_lines)} unreadable`:''}`:'No client reports';
  const items=$('pi-client-sync-items');
  if(!reports.length){items.innerHTML='<li class="muted">No client reports.</li>';return;}
  items.innerHTML=reports.slice(0,24).map(report=>{
    const client_os=report.client?.os??'unknown client';
    const version=report.client?.pi_version?` · Pi ${esc(report.client.pi_version)}`:'';
    const message=report.error_message??(report.steps??[]).find(step=>!step.ok)?.detail??null;
    return `<li data-activity="${report.ok?'idle':'unknown'}" data-level="${report.ok?'current':'attention'}"><time>${esc(age(Date.parse(report.at),Date.now()))}</time><strong>${esc(client_os)}${version} · ${esc(report.stage.replaceAll('_',' '))}</strong><span>${report.ok?'succeeded':'failed'}${report.error_code?` · ${esc(report.error_code)}`:''}${message?` · ${esc(message)}`:''}${report.duration_ms!=null?` · ${fmt(report.duration_ms)}ms`:''}</span></li>`;
  }).join('');
}
function renderAgentWatch(watch){
  const panel=$('agent-watch'),runs=watch?.runs??[];panel.hidden=!watch;
  if(!watch)return;
  const needsAttention=run=>run.fresh&&['no_request_reached_dsg','client_reported_error'].includes(run.diagnosis);
  const fresh=runs.filter(run=>run.fresh).length,attention=runs.filter(needsAttention).length;
  $('agent-watch-status').textContent=runs.length?`${fmt(runs.length)} enrolled · ${fmt(fresh)} fresh${attention?` · ${fmt(attention)} check`:''}`:'No enrolled clients reporting';
  const labels={local_tool_active:'tool execution',waiting_inside_dsg:'waiting inside Star Gate',model_response_active:'model response active',no_request_reached_dsg:'no request reached Star Gate',waiting_to_reach_dsg:'waiting to reach Star Gate',client_processing_after_dsg:'client processing after Star Gate',client_reported_error:'client reports a failed turn',heartbeat_stale_unknown:'heartbeat stale · state unknown',idle:'no local tool reported',done:'done',unknown:'state unknown'};
  $('agent-watch-items').innerHTML=runs.length?runs.slice(0,24).map(run=>`<li data-activity="${run.fresh&&run.process_alive&&run.state==='local_tool'&&run.diagnosis==='local_tool_active'?'tool':run.fresh&&run.process_alive&&run.state==='idle'?'idle':'unknown'}" data-level="${needsAttention(run)?'attention':run.fresh?'current':'unknown'}"><time>${esc(age(Date.parse(run.last_seen_at),Date.now()))}</time><strong>${esc(run.client)} · ${esc(run.watch_ref)}</strong><span>${esc(labels[run.diagnosis]??'state unknown')}${run.request?` · Star Gate ${esc(run.request.state.replaceAll('_',' '))}`:''}</span></li>`).join(''):'<li class="muted">No enrolled clients reporting.</li>';
}
function healthHeadlines(snapshot) {
  if(!snapshot?.gateway||snapshot.gateway_error)return {level:'unknown',label:'Gateway status',items:[{severity:'info',text:'Gateway status unavailable.'}]};
  const items=deterministicHealthAlerts(snapshot),g=snapshot.gateway;
  if(items.length)return {level:items.some(e=>e.severity==='critical')?'critical':'warn',label:'Star Gate safety alert · observed gateway evidence',items};
  return {level:'unknown',label:'Gateway status',items:[{severity:'info',text:`Fleet: ${g.healthy??'unknown'}/${g.total??'unknown'} servers healthy; ${g.active??'unknown'} running; ${g.queued??'unknown'} waiting.`}]};
}
let requestEvents=[],requestFilter='all';
function renderRequests(events) {
  const recent=events.filter(e=>e.event==='request_finished').reverse();
  const rows=recent.filter(e=>requestFilter==='problems'?!['complete','vision_guidance'].includes(e.outcome):requestFilter==='slow'?e.elapsed_ms>=300000||e.queue_ms>=60000:true).slice(0,12);
  $('requests').innerHTML = rows.length ? rows.map(e => `<tr><td>${e.time ? clock(e.time) : '—'}</td><td>${esc(e.node)}</td><td class="${e.outcome === 'complete' ? 'success' : e.outcome === 'vision_guidance' ? 'protected' : e.outcome === 'client_cancelled' ? 'cancelled' : 'failure'}">${esc(e.outcome?.replaceAll('_',' ') || 'unknown')}</td><td>${fmt(e.elapsed_ms / 1000)}s</td><td>${fmt(e.queue_ms)}ms</td><td>${fmt(e.usage?.cached_tokens)} / ${fmt(e.usage?.prompt_tokens)}</td><td>${fmt(e.usage?.completion_tokens)}</td><td class="mono" title="${esc(e.request_id)}">${esc(e.request_id?.slice(0,8))}</td></tr>`).join('') : `<tr><td colspan="8" class="muted">No requests match the current filter${requestFilter==='all'?' in the observed log tail':''}.</td></tr>`;
}
function configurationRows(row){
  const fields=[['Runtime','runtime.name'],['Runtime version','runtime.version'],['Build','runtime.build'],['Model','model.name'],['Quantization','model.quantization'],
    ['Context tokens','settings.context_length'],['Maximum output tokens','settings.max_output_tokens'],['Server concurrency','settings.server_concurrency'],['Prefill batch tokens','settings.prefill_batch_tokens'],
    ['KV cache precision','settings.kv_cache_dtype'],['Prefix caching','settings.prefix_caching'],['Speculative method','settings.speculative_decoding.method'],['Speculative tokens','settings.speculative_decoding.tokens'],
    ['Thinking enabled','serving_contract.chat_template_defaults.enable_thinking'],['Thinking preserved','serving_contract.chat_template_defaults.preserve_thinking'],['Reasoning effort','serving_contract.chat_template_defaults.reasoning_effort'],
    ['Suppress EOS during reasoning','serving_contract.reasoning.suppress_eos_in_reasoning'],['GPU memory fraction','serving_contract.gpu_memory_utilization'],
    ['Temperature','serving_contract.generation_defaults.temperature'],['Top-p','serving_contract.generation_defaults.top_p'],['Top-k','serving_contract.generation_defaults.top_k'],
    ['Min-p','serving_contract.generation_defaults.min_p'],['Repetition penalty','serving_contract.generation_defaults.repetition_penalty'],['Generation output default','serving_contract.generation_defaults.max_new_tokens']];
  return fields.map(([label,key])=>({label,values:['observed','approved','proposed'].map(kind=>{const record=row[kind];if(!record)return {present:false,value:null};return {present:true,value:key.split('.').reduce((v,k)=>v?.[k],record)??null};})})).filter(r=>r.values.some(v=>v.value!==null));
}
function renderServerRecords(value){
  const panel=$('server-records');if(!panel)return;panel.hidden=!value?.configured;
  const items=$('server-record-items');if(!value?.configured){items.replaceChildren();return;}
  const signature=JSON.stringify(value);if(items.dataset.signature===signature)return;items.dataset.signature=signature;items.replaceChildren();
  for(const row of value.records??[]){
    const entry=document.createElement('details'),heading=document.createElement('summary');heading.textContent=row.worker_id;entry.append(heading);
    for(const kind of ['observed','approved','proposed']){
      const record=row[kind],p=document.createElement('p');
      if(!record){p.textContent=kind==='approved'?'No owner-approved configuration recorded.':kind==='observed'?'No inspection recorded.':'No proposed change recorded.';entry.append(p);continue;}
      const settings=record.settings,parts=[record.runtime.name,record.runtime.version,record.model.name].filter(Boolean);
      if(settings.context_length!==undefined)parts.push(`context ${settings.context_length?.toLocaleString()??'unknown'}`);
      if(settings.server_concurrency!==undefined)parts.push(`server concurrency ${settings.server_concurrency??'unknown'}`);
      p.textContent=`${kind[0].toUpperCase()+kind.slice(1)} · ${new Date(record.recorded_at).toLocaleString()} · ${parts.join(' · ')}`;entry.append(p);
      const proof=document.createElement('p');proof.className='muted';proof.textContent=`Revision ${record.revision?.slice(0,12)??'unavailable'} · restore ${record.restoration.drill.status==='restored-in-drill'?'demonstrated in a recorded drill':'unproven'}`;entry.append(proof);
      if(record.discrepancies.length){const warning=document.createElement('p');warning.textContent='Differences to review: '+record.discrepancies.map(v=>({configured_route_differs:'startup route differs from the saved live route',recovery_binding_differs:'recovery enrollment uses a different route',launcher_differs:'launcher differs from the inspected process',source_has_local_changes:'runtime source has local modifications',runtime_settings_unverified:'some running settings remain unverified'})[v]).join('; ');entry.append(warning);}
    }
    const comparison=document.createElement('details'),label=document.createElement('summary');label.textContent='Compare recorded settings';comparison.append(label);
    const scope=document.createElement('p');scope.className='muted';scope.textContent='Recorded values only. Unknown is not a default, and a proposed value is not approval to apply it.';comparison.append(scope);
    const table=document.createElement('table'),head=document.createElement('thead'),header=document.createElement('tr');table.style.width='100%';table.style.tableLayout='fixed';
    for(const title of ['Setting','Observed','Approved','Proposed']){const th=document.createElement('th');th.style.whiteSpace='normal';th.textContent=title;header.append(th);}head.append(header);table.append(head);
    const body=document.createElement('tbody');for(const r of configurationRows(row)){const tr=document.createElement('tr'),name=document.createElement('th');name.scope='row';name.style.whiteSpace='normal';name.textContent=r.label;tr.append(name);for(const cell of r.values){const td=document.createElement('td');td.style.overflowWrap='anywhere';td.style.whiteSpace='normal';td.textContent=!cell.present?'No record':cell.value===null?'Unknown':typeof cell.value==='boolean'?(cell.value?'On':'Off'):String(cell.value);tr.append(td);}body.append(tr);}table.append(body);const wrap=document.createElement('div');wrap.className='table-wrap';wrap.tabIndex=0;wrap.setAttribute('role','region');wrap.setAttribute('aria-label',`Configuration comparison for ${row.worker_id}`);wrap.append(table);comparison.append(wrap);entry.append(comparison);
    items.append(entry);
  }
  if(value.unavailable?.length){const p=document.createElement('p');p.textContent='Some configuration records could not be read. Existing files were preserved.';items.append(p);}
}
function ringStateLabel(state){
  return ({healthy:'Healthy',down:'Down',degraded:'Unavailable',paused:'Paused',archived:'Archived',unknown:'Unknown'})[state]??String(state??'unknown');
}
function ringModeLabel(mode){
  return ({recipe:'Recipe',media:'Media',dev:'Dev',paused:'Paused'})[mode]??'Unknown';
}
function ringImageRoleLabel(role){
  return ({baseline:'baseline',candidate:'candidate',unknown:'role unknown'})[role]??'role unknown';
}
function ringNodeMarkup(node){
  const bits=[];
  if(node.role)bits.push(node.role);
  if(node.ssh)bits.push(`ssh ${node.ssh}`);
  if(node.hardware_state&&node.hardware_state!=='connected')bits.push(node.hardware_state);
  if(Number.isFinite(node.gpu_temperature_c))bits.push(`GPU ${fmt(node.gpu_temperature_c)} °C`);
  else if(Number.isFinite(node.temperature_c))bits.push(`GPU ${fmt(node.temperature_c)} °C`);
  if(Number.isFinite(node.acpi_temperature_c))bits.push(`ACPI ${fmt(node.acpi_temperature_c)} °C${Number.isFinite(node.thermal_critical_c)?` / ${fmt(node.thermal_critical_c)} limit`:''}${Number.isFinite(node.thermal_margin_c)?` · ${fmt(node.thermal_margin_c)} margin`:''}`);
  else if(Number.isFinite(node.cpu_temperature_c))bits.push(`CPU ${fmt(node.cpu_temperature_c)} °C${Number.isFinite(node.thermal_critical_c)?` / ${fmt(node.thermal_critical_c)} limit`:''}`);
  if(Number.isFinite(node.clock_mhz))bits.push(`${fmtWhole(node.clock_mhz)} MHz`);
  const state=node.thermal_warning?'warn':node.hardware_state??'unknown';
  return `<li class="ring-node" data-state="${esc(state)}" title="${esc(node.thermal_note??'')}"><strong>${esc(node.name??'Unknown node')}</strong><span>${esc(bits.join(' · ')||'hardware unknown')}</span></li>`;
}
function ringWatchdogLabel(protection){
  return protection==='canary_paused'?'Canary paused':protection==='armed'?'Armed':protection==='disarmed'?'Disarmed':'Unknown';
}
const ringWorkWidths=new Map();
let ringSlotWindowMs=null;
const ringSlotsExpanded=new Set();
let lastRingsSnapshot=null;
let ringsLiveJobs={available:false,observed_at:null,jobs:[]},ringsLiveJobsLoading=false;
function readSlotWindowMs(){
  if(ringSlotWindowMs!==null)return ringSlotWindowMs;
  try{const saved=Number(globalThis.localStorage?.getItem('dsg.slotWindowMs'));if(saved===120000||saved===900000)return ringSlotWindowMs=saved;}catch{/* ignore storage errors */}
  return 900000;
}

function slotSampleClass(sample){
  if(sample?.state==='active'&&sample.phase==='prefill')return 'prefill';
  if(sample?.state==='active'&&sample.phase==='decode')return 'decode';
  if(sample?.state==='reserved')return 'reserved';
  if(sample?.state==='idle')return 'idle';
  return 'unknown';
}
function slotHasRecentActivity(slot,now,windowMs){
  const start=now-windowMs;
  const samples=(slot?.samples??[]).filter(sample=>Number.isFinite(sample.at)&&sample.at<=now).sort((a,b)=>a.at-b.at);
  if(!samples.length)return false;
  let first=0;
  for(let i=0;i<samples.length;i++){if(samples[i].at<=start)first=i;else break;}
  return samples.slice(first).some(sample=>sample&&sample.state!=='idle');
}
function slotBandMarkup(slot,index,now,windowMs,fresh,ringId,quiet=false){
  const samples=(slot?.samples??[]).filter(sample=>Number.isFinite(sample.at)&&sample.at<=now).sort((a,b)=>a.at-b.at);
  const start=now-windowMs;
  let first=0;
  for(let i=0;i<samples.length;i++){if(samples[i].at<=start)first=i;else break;}
  const points=samples.slice(first),segments=[];
  const hatchId=`slot-hatch-${String(ringId??'ring').replace(/[^a-zA-Z0-9_-]/g,'-')}-${index}`;
  const span=value=>Math.max(0,Math.min(100,100*value/windowMs));
  const rect=(cls,from,to)=>`<rect class="slot-seg ${cls}" x="${span(from-start).toFixed(3)}" y="0" width="${span(to-from).toFixed(3)}" height="20"${cls==='unknown'?` fill="url(#${hatchId})"`:''}></rect>`;
  let cursor=start;
  for(let i=0;i<points.length;i++){
    const sample=points[i],segStart=Math.max(start,sample.at),next=points[i+1]?.at??(fresh?now:sample.at),segEnd=Math.min(now,next);
    if(segEnd<=segStart)continue;
    if(segStart>cursor)segments.push(rect('gap',cursor,segStart));
    segments.push(rect(slotSampleClass(sample),segStart,segEnd));
    cursor=segEnd;
  }
  if(cursor<now)segments.push(rect('gap',cursor,now));
  const current=points.at(-1),currentClass=fresh&&current?slotSampleClass(current):'idle',label=current?(current.state==='reserved'?'turn-hold':`${current.state}${current.phase?` · ${current.phase}`:''}`):'no samples';
  return `<div class="slot-row"${quiet?' data-quiet="true"':''} data-current="${esc(currentClass)}" title="Slot ${index+1}: ${esc(label)}"><span class="slot-index">${index+1}</span><svg class="slot-band" viewBox="0 0 100 20" preserveAspectRatio="none" role="img" aria-label="Slot ${index+1}, current ${esc(label)}"><defs><pattern id="${hatchId}" patternUnits="userSpaceOnUse" width="6" height="6"><rect width="6" height="6" fill="#252b27"></rect><path d="M0 6L6 0" stroke="#3a443c" stroke-width="2"></path></pattern></defs>${segments.join('')}</svg></div>`;
}

function ringSlotPhaseCounts(ring,slotHistory){
  const history=slotHistory?.workers?.find(worker=>worker.id===ring.id);
  const counts={prefill:0,decode:0,busy:0,reserved:0,idle:0,known:false};
  if(!history||history.stale===true||!Array.isArray(history.slots))return counts;
  counts.known=true;
  for(const slot of history.slots){
    const last=slot?.samples?.at(-1);
    if(!last||last.state==='idle'){counts.idle++;continue;}
    if(last.state==='active'&&last.phase==='prefill')counts.prefill++;
    else if(last.state==='active'&&last.phase==='decode')counts.decode++;
    else if(last.state==='reserved')counts.reserved++;
    else if(last.state==='active')counts.busy++;
  }
  return counts;
}

function ringActiveDecodeStreams(ring,slots){
  const active=Number.isFinite(ring?.telemetry?.active)?ring.telemetry.active:0;
  if(slots?.decode>0)return slots.decode;
  return active>0?active:0;
}

function svgMeterMarkup(className,segments,{title='',separators=[]}={}){
  let cursor=0;
  const rects=[];
  for(const seg of segments){
    const w=Number.isFinite(seg?.width)?Math.max(0,Math.min(100-cursor,seg.width)):0;
    if(w<=0)continue;
    rects.push(`<rect class="${esc(seg.cls)}" x="${cursor.toFixed(2)}" y="0" width="${w.toFixed(2)}" height="10"></rect>`);
    cursor+=w;
  }
  const seps=separators.filter(x=>Number.isFinite(x)&&x>0&&x<100).map(x=>`<line class="sep" x1="${x.toFixed(2)}" y1="0" x2="${x.toFixed(2)}" y2="10"></line>`);
  return `<svg class="${esc(className)}" viewBox="0 0 100 10" preserveAspectRatio="none"${title?` role="img" aria-label="${esc(title)}"`:' aria-hidden="true"'}>${title?`<title>${esc(title)}</title>`:''}${rects.join('')}${seps.join('')}</svg>`;
}

function ringPhaseInfo(ring,slotHistory){
  const worker=ring.worker??{},telemetry=ring.telemetry??{},rates=ring.rates??{};
  const slots=ringSlotPhaseCounts(ring,slotHistory);
  const active=Number.isFinite(telemetry.active)?telemetry.active:0;
  const queued=Number.isFinite(telemetry.queued)&&telemetry.queued>0?telemetry.queued:0;
  const cap=Number.isSafeInteger(worker.max_concurrent_requests)&&worker.max_concurrent_requests>0?worker.max_concurrent_requests:null;
  const engineRunning=Number.isFinite(telemetry.engine_running)?telemetry.engine_running:0;
  const liveDecode=Number.isFinite(rates.decode_live_tps)&&rates.decode_live_tps>0?rates.decode_live_tps:null;
  const livePrefill=Number.isFinite(rates.prefill_live_tps)&&rates.prefill_live_tps>0?rates.prefill_live_tps:null;
  const prefillActive=slots.prefill>0||rates.phase==='prefill'||(livePrefill!==null&&active>0);
  const decodeActive=slots.decode>0||rates.phase==='decode'||(liveDecode!==null&&active>0);
  let phaseKey='idle',phaseLabel='IDLE';
  if(!worker.present||!worker.is_healthy){phaseKey='down';phaseLabel='OFFLINE';}
  else if(worker.drained){phaseKey='paused';phaseLabel='PAUSED';}
  else if(prefillActive&&decodeActive){phaseKey='mixed';phaseLabel='PREFILL+DEC';}
  else if(prefillActive){phaseKey='prefill';phaseLabel='PREFILLING';}
  else if(decodeActive){phaseKey='decode';phaseLabel='DECODING';}
  else if(active>0||engineRunning>0||slots.busy>0){phaseKey='busy';phaseLabel='ACTIVE';}
  const slotText=cap!==null?`${fmtWhole(active)}/${fmtWhole(cap)}`:fmtWhole(active);
  const queueText=queued>0?` · +${fmtWhole(queued)}q`:'';
  const pillHtml=`<span class="ring-phase-pill" data-live-phase="${esc(phaseKey)}"><i class="ring-live-dot" aria-hidden="true"></i><b>${esc(phaseLabel)}</b><span>${esc(slotText+queueText)}</span></span>`;
  return {phaseKey,slots,pillHtml};
}

function ringSlotBands(ring,slotHistory,now){
  const at=Number.isFinite(now)?now:Date.now(),capacity=Number.isSafeInteger(ring.worker?.max_concurrent_requests)?Math.min(64,ring.worker.max_concurrent_requests):null;
  const active=Number.isFinite(ring.telemetry?.active)?fmtWhole(ring.telemetry.active):'—',queued=Number.isFinite(ring.telemetry?.queued)?fmtWhole(ring.telemetry.queued):'—';
  const history=slotHistory?.workers?.find(worker=>worker.id===ring.id);
  const fullWindow=slotHistory?.window_ms??900000;
  const windowMs=Math.min(fullWindow,readSlotWindowMs());
  const zoomed=windowMs<=120000;
  const expanded=ringSlotsExpanded.has(ring.id);
  const zoomToggle=`<span class="slot-zoom" role="group" aria-label="Slot timeline window"><button type="button" class="slot-zoom-btn" data-slot-window="120000" aria-pressed="${zoomed?'true':'false'}">2m</button><button type="button" class="slot-zoom-btn" data-slot-window="900000" aria-pressed="${zoomed?'false':'true'}">15m</button></span>`;
  const legend='<span class="slot-legend"><i class="prefill"></i>prefill<i class="decode"></i>decode<i class="reserved"></i>hold</span>';
  if(!capacity){
    const head=`<div class="ring-slots-head"><span class="label">SLOTS</span><strong>${active} / —</strong><span>${queued} queued</span>${legend}<span class="slot-controls">${zoomToggle}</span></div>`;
    return `<div class="ring-slots">${head}<p class="slot-empty">Gateway slot capacity is unavailable.</p></div>`;
  }
  if(!history||!history.slots?.length){
    const head=`<div class="ring-slots-head"><span class="label">SLOTS</span><strong>${active} / ${capacity}</strong><span>${queued} queued</span>${legend}<span class="slot-controls">${zoomToggle}</span></div>`;
    return `<div class="ring-slots">${head}<p class="slot-empty">Slot history is waiting for the gateway to report per-slot phase.</p></div>`;
  }
  const fresh=history.stale!==true;
  const slots=Array.from({length:capacity},(_,index)=>history.slots.find(slot=>slot.slot===index)??{slot:index,samples:[{at,state:'idle',phase:null}]});
  let lastTouched=-1;
  for(let i=0;i<slots.length;i++)if(slotHasRecentActivity(slots[i],at,windowMs))lastTouched=i;
  const visibleFloor=Math.min(capacity,Math.max(3,lastTouched+1,Number(ring.telemetry?.active)||0));
  const quietCount=capacity>visibleFloor?capacity-visibleFloor:0;
  const expandBtn=quietCount>=3?`<button type="button" class="slot-expand-btn" data-slot-expand="${esc(ring.id)}" aria-pressed="${expanded?'true':'false'}" title="Toggle full height for ${quietCount} trailing idle slots.">${expanded?'compact':`+${quietCount} idle`}</button>`:'';
  const head=`<div class="ring-slots-head"><span class="label">SLOTS</span><strong>${active} / ${capacity}</strong><span>${queued} queued</span>${legend}<span class="slot-controls">${expandBtn}${zoomToggle}</span></div>`;
  const engineRunning=ring.telemetry?.engine_running;
  const direct=Number.isFinite(engineRunning)&&Number.isFinite(ring.telemetry?.active)&&engineRunning>ring.telemetry.active;
  const axis=zoomed?'<span>−2m</span><span>−90s</span><span>−60s</span><span>−30s</span><span>now</span>':'<span>−15m</span><span>−10m</span><span>−5m</span><span>now</span>';
  return `<div class="ring-slots"${expanded?' data-expanded="true"':''}>${head}<div class="slot-bands">${slots.map((slot,index)=>slotBandMarkup(slot,index,at,windowMs,fresh,ring.id,quietCount>=3&&index>=visibleFloor)).join('')}</div><div class="slot-axis">${axis}</div>${direct?'<p class="slot-direct">Engine work exceeds gateway slots; direct clients are not in these bands.</p>':''}</div>`;
}
const historyWindow=ms=>Number.isFinite(ms)&&ms>0?`${Math.round(ms/3600000)}h`:'—';
function ringNormalisedInlineMarkup(normalised,activeCount=0){
  const buckets=normalised?.buckets??[];
  if(!buckets.length)return '';
  const activeKey=!Number.isFinite(activeCount)||activeCount<=0?null:activeCount===1?'solo':activeCount<=3?'mild':'busy';
  const shortTag={solo:'1×',mild:'2–3×',busy:'4+×'};
  const items=buckets.map(b=>{
    const med=Number.isFinite(b.median_tps)?Math.round(b.median_tps):null;
    const p90=Number.isFinite(b.p90_tps)?Math.round(b.p90_tps):null;
    const current=b.id===activeKey;
    const tag=shortTag[b.id]??b.label;
    return `<span class="ring-norm-chip"${current?' data-current-band="true"':''} title="1h median per-session speed at ${esc(b.label)} (${fmtWhole(b.n)} req${p90!==null?`, p90 ${fmtWhole(p90)} t/s`:''}).">${esc(tag)} <b>${med!==null?fmtWhole(med):'—'}</b></span>`;
  }).join('<span class="ring-norm-dot">·</span>');
  return `<div class="ring-norm-inline">${items}<span class="ring-norm-unit">t/s</span></div>`;
}
function ringRateMarkup(kind,label,rates,profile,series=null,now=null,activeStreams=0,normalised=null,activeCount=0,telemetry=null){
  const history=rates?.[`${kind}_history`],session=rates?.[`${kind}_tps`],live=rates?.[`${kind}_live_tps`];
  const hasLive=Number.isFinite(live)&&live>0;
  const baseline=Number.isFinite(history?.mean_tps)?history.mean_tps:Number.isFinite(session)?session:null;
  const headline=hasLive?live:(baseline??live);
  const counts=Number.isFinite(history?.samples)&&history.samples>0?` · ${fmtWhole(history.samples)} req`:'';
  const basis=Number.isFinite(history?.mean_tps)
    ?`${hasLive?`${fmt(history.mean_tps)} `:''}${historyWindow(history.window_ms)} phase mean${counts}`
    :Number.isFinite(session)?(rates.connected?`${hasLive?`${fmt(session)} `:''}session avg`:'session avg · stale')
    :'instant';
  const scope=Number.isFinite(history?.mean_tps)?`over the last ${historyWindow(history.window_ms)}`:`from ${Number.isFinite(session)?'the engine session average':'one poll interval'}`;
  const cacheNote=kind==='prefill'&&Number.isFinite(profile?.cache_pct)
    ?` Separately, the gateway's completed streaming requests reused ${Math.round(profile.cache_pct)}% of their prompt tokens from cache. The numerator counts only newly computed tokens, so higher reuse lowers this number at unchanged hardware speed.`
    :'';
  const title=kind==='decode'
    ?`Generation tokens divided by summed per-request decode seconds ${scope}. A duration-weighted ratio of sums, not a mean of per-request speeds and not aggregate throughput; idle gaps do not enter it.${history?.partial_history?' History is partial.':''}`
    :`Newly computed prompt tokens divided by summed per-request prefill seconds ${scope}. Completed requests only; cached prompt tokens are in neither the numerator nor a separate term.${cacheNote}${history?.partial_history?' History is partial.':''}`;
  const liveTag=hasLive?`<span class="ring-rate-live" title="Current live engine interval rate.">LIVE</span>`:'';
  const sessTag=kind==='decode'&&hasLive&&activeStreams>0?`<span class="ring-rate-sess" title="Live aggregate decode divided across ${activeStreams} active stream${activeStreams===1?'':'s'}.">~${fmt(live/activeStreams)}/sess</span>`:'';
  const specMult=kind==='decode'&&Number.isFinite(rates?.spec_tok_per_step)&&rates.spec_tok_per_step>1.02?rates.spec_tok_per_step:null;
  const specAcc=Number.isFinite(rates?.spec_accept_pct)?Math.round(rates.spec_accept_pct):null;
  const specWidth=Number.isFinite(rates?.spec_draft_width)?rates.spec_draft_width:null;
  const specKind=specWidth!==null&&specWidth<=2.15?'MTP':'spec';
  const specTag=specMult!==null?`<span class="ring-rate-spec" title="Speculative verification: ${specMult.toFixed(2)} tokens/step${specAcc!==null?` · ${specAcc}% draft acceptance`:''}${specWidth!==null?` (draft width ${specWidth.toFixed(1)})`:''}.">${specMult.toFixed(2)}× ${specKind}</span>`:'';
  const ttftTag=kind==='prefill'&&Number.isFinite(profile?.median_ttft_ms)?`<span class="ring-rate-ttft" title="Median time to first token (${fmtWhole(profile.requests??0)} req).">TTFT ${fmt(profile.median_ttft_ms/1000)}s</span>`:'';
  const normInline=kind==='decode'?ringNormalisedInlineMarkup(normalised,activeCount):'';
  const soloVal=Number.isFinite(history?.solo_tps)?`solo ${kind==='prefill'?fmtWhole(Math.round(history.solo_tps)):fmt(history.solo_tps)}`:'';
  const longVal=kind==='prefill'&&Number.isFinite(telemetry?.long_chat_in_flight)&&telemetry.long_chat_in_flight>0&&Number.isFinite(telemetry?.long_chat_slots)?`${fmtWhole(telemetry.long_chat_in_flight)}/${fmtWhole(telemetry.long_chat_slots)} ≥64k`:'';
  const p90Val=kind==='decode'&&!normInline&&Number.isFinite(history?.p90_tps)?`p90 ${fmt(history.p90_tps)}`:'';
  const sub2=normInline||([soloVal,p90Val,longVal].filter(Boolean).length?`<small class="ring-rate-sub">${esc([soloVal,p90Val,longVal].filter(Boolean).join(' · '))}</small>`:'');
  const hasSeries=Array.isArray(series)&&Number.isFinite(now)&&series.some(point=>point?.kind===kind&&Number.isFinite(point.tps)&&Number.isFinite(point.time)&&now-point.time<900000);
  const spark=hasSeries?`<span class="ring-rate-spark" title="Last 15 minutes of ${kind} rate samples (20s rolling average).">${chart(series,kind,now)}</span>`:'';
  const shownHeadline=Number.isFinite(headline)?(hasLive&&kind==='prefill'?`${fmtWhole(Math.round(headline))} <span>t/s</span>`:`${fmt(headline)} <span>t/s</span>`):'—';
  return `<div class="ring-rate ${kind}${liveTag?' is-live':''}" title="${esc(title)}"><span class="ring-rate-top"><span class="label">${label}</span><span class="ring-rate-badges">${sessTag}${specTag}${ttftTag}${liveTag}</span></span><strong>${shownHeadline}</strong><small class="ring-rate-basis">${esc(basis)}</small>${sub2}${spark}</div>`;
}
function ringCacheKvMarkup(telemetry){
  const t=telemetry??{};
  const shortTok=n=>!Number.isFinite(n)?'—':n>=1e9?`${(n/1e9).toFixed(2)}B`:n>=1e6?`${(n/1e6).toFixed(1)}M`:n>=1e5?`${Math.round(n/1e3)}k`:n>=1e3?`${(n/1e3).toFixed(1)}k`:fmtWhole(n);
  const cached=Number.isFinite(t.cached_tokens)&&t.cached_tokens>=0?t.cached_tokens:0;
  const prefill=Number.isFinite(t.prefill_tokens)&&t.prefill_tokens>=0?t.prefill_tokens:0;
  const decode=Number.isFinite(t.decode_tokens)&&t.decode_tokens>=0?t.decode_tokens:0;
  const total=cached+prefill+decode;
  const hitPct=Number.isFinite(t.cache_hit)?Math.round(t.cache_hit*100):(cached+prefill>0?Math.round(100*cached/(cached+prefill)):null);
  const kvPct=Number.isFinite(t.kv_cache_usage)?Math.max(0,Math.min(100,Math.round(t.kv_cache_usage*100))):null;
  const headroom=Number.isFinite(t.headroom_tokens)?shortTok(t.headroom_tokens):null;
  const kvPool=Number.isFinite(t.kv_pool_tokens)&&t.kv_pool_tokens>0?shortTok(t.kv_pool_tokens):null;
  const sessions=Number.isFinite(t.assigned_sessions)?fmtWhole(t.assigned_sessions):'—';
  const decW=total>0&&decode>0?Math.max(1.5,100*decode/total):0;
  const prefW=total>0&&prefill>0?Math.max(1.5,100*prefill/total):0;
  const cacheW=total>0&&cached>0?Math.max(0,100-decW-prefW):0;
  const kvBadge=kvPct!==null?`<span class="ring-rate-kv" title="Live KV cache pool usage${headroom?` (${headroom} free${kvPool?` of ${kvPool}`:''})`:''}.">KV ${kvPct}%</span>`:'';
  const splitLine=total>0?`${shortTok(cached)} hit · ${shortTok(prefill)} pref · ${shortTok(decode)} out`:'awaiting 1h token rows';
  const kvLine=[headroom?`${headroom}${kvPool?`/${kvPool}`:''} free`:'',`${sessions} sess`,Number.isFinite(t.work_share)?`${Math.round(t.work_share*100)}% share`:''].filter(Boolean).join(' · ');
  const bar=total>0?svgMeterMarkup('ring-work-bar',[{cls:'cached',width:cacheW},{cls:'prefill',width:prefW},{cls:'decode',width:decW}]):'';
  const title=`1h cache & token balance (${fmtWhole(t.completed??0)} turns): ${compactTokens(cached)} cached prompt tokens skipped, ${compactTokens(prefill)} newly prefilled, ${compactTokens(decode)} generated decode tokens.`;
  return `<div class="ring-rate cache" title="${esc(title)}"><span class="ring-rate-top"><span class="label">CACHE &amp; KV</span><span class="ring-rate-badges">${kvBadge}</span></span><strong>${hitPct!==null?`${hitPct}% <span>hit</span>`:'—'}</strong><small class="ring-rate-basis">${esc(splitLine)}</small><small class="ring-rate-sub">${esc(kvLine)}</small>${bar}</div>`;
}
// Completed-request prefill by prompt length. The rate is client-observed
// (dispatch to first byte), deliberately not the engine's prefill timer.
function ringPrefillMarkup(profile){
  if(!profile||!profile.buckets?.length)return '';
  const rows=profile.buckets.map(bucket=>`<tr><th scope="row">${esc(bucket.label)}</th><td>${fmtWhole(bucket.n)}</td><td>${Number.isFinite(bucket.computed_tps)?fmtWhole(bucket.computed_tps):'—'}</td><td>${Number.isFinite(bucket.cache_pct)?`${Math.round(bucket.cache_pct)}%`:'—'}</td><td>${Number.isFinite(bucket.median_ttft_ms)?`${fmt(bucket.median_ttft_ms/1000)} s`:'—'}</td></tr>`).join('');
  return `<div class="ring-prefill"><p class="ring-prefill-title">Prefill by prompt length · ${historyWindow(profile.window_ms)}${profile.partial_history?' · partial':''}</p>
<div class="table-wrap"><table class="catalogue-table ring-prefill-table"><thead><tr><th scope="col">Prompt</th><th scope="col">Req</th><th scope="col">New tok/s</th><th scope="col">Cache</th><th scope="col">TTFT p50</th></tr></thead><tbody>${rows}</tbody></table></div>
<p class="ring-prefill-note">Newly computed tokens (prompt minus cached prefix) ÷ dispatch-to-first-byte, bucketed by prompt length. Includes engine queueing, cache lookup and transport, so it is a client-observed speed, not the engine's prefill timer. Cache covers the requests that reported a cached-token count. A row near 100% cache has almost no computed tokens, so its rate approaches zero by construction — that is reuse, not a slow engine.</p></div>`;
}
function ringPrefillStrip(profile){
  if(!profile?.buckets?.length)return '';
  const cells=profile.buckets.map(bucket=>{
    const cachePct=Number.isFinite(bucket.cache_pct)?Math.max(0,Math.min(100,Math.round(bucket.cache_pct))):null;
    const ttft=Number.isFinite(bucket.median_ttft_ms)?`<span class="ring-prefill-ttft" title="Median time to first token (${fmtWhole(bucket.n)} req).">${fmt(bucket.median_ttft_ms/1000)}s</span>`:'';
    return `<span class="ring-prefill-cell"><span class="ring-prefill-cell-top"><b>${esc(bucket.label)}</b><em>${fmtWhole(bucket.n)}r</em></span><span class="ring-prefill-val"><span>${Number.isFinite(bucket.computed_tps)?fmtWhole(bucket.computed_tps):'—'}</span>${ttft}</span>${cachePct!==null?svgMeterMarkup('ring-prefill-bar',[{cls:'fill',width:cachePct}]):''}<small>${cachePct!==null?`${cachePct}% cache`:'cache unknown'}</small></span>`;
  }).join('');
  return `<div class="ring-prefill-strip" title="Newly computed prompt tokens ÷ dispatch-to-first-byte, by prompt length. Cache is the share of prompt tokens reused; a bucket near 100% has almost no computed tokens, so its rate approaches zero while TTFT stays fast."><span class="ring-prefill-head">PREFILL BY PROMPT LENGTH · NEW TOK/S · CACHE${profile.partial_history?' · PARTIAL':''}</span><div class="ring-prefill-cells">${cells}</div></div>`;
}
function formatShortElapsed(ms){
  if(!Number.isFinite(ms)||ms<0)return '—';
  if(ms<1000)return '<1s';
  if(ms<60000)return `${Math.floor(ms/1000)}s`;
  return `${Math.floor(ms/60000)}m ${Math.floor(ms/1000)%60}s`;
}
function ringSessionsTickerMarkup(ring,liveJobs,events,slots){
  const jobs=(Array.isArray(liveJobs)?liveJobs:[]).filter(job=>job&&job.machine===ring.id);
  const recent=(Array.isArray(events)?events:[]).filter(e=>e?.event==='request_finished'&&e.node===ring.id&&e.outcome==='complete'&&Number.isFinite(e.elapsed_ms)&&e.elapsed_ms>0).slice(-3).reverse();
  if(!jobs.length&&!recent.length)return '';
  const liveDecode=Number.isFinite(ring.rates?.decode_live_tps)&&ring.rates.decode_live_tps>0?ring.rates.decode_live_tps:null;
  const decStreams=ringActiveDecodeStreams(ring,slots);
  const perStreamEst=liveDecode!==null&&decStreams>0?liveDecode/decStreams:null;
  const shownJobs=jobs.slice(0,4);
  const liveChips=shownJobs.map(job=>{
    const tag=typeof job.chat==='string'&&job.chat.length>=4?`#${job.chat.slice(0,4)}`:typeof job.request_id==='string'?`req·${job.request_id.slice(0,4)}`:'req';
    const ctx=Number.isFinite(job.prompt_tokens_estimate)&&job.prompt_tokens_estimate>0?compactTokens(job.prompt_tokens_estimate):'';
    const state=job.state==='running'?'running':job.state==='queued'?'queued':'blocked';
    const dur=state==='running'?formatShortElapsed(job.running_ms):`wait ${formatShortElapsed(job.waiting_ms)}`;
    const paceTip=state==='running'&&perStreamEst!==null?` · ~${fmt(perStreamEst)} t/s`:'';
    return `<span class="sess-chip" data-state="${esc(state)}" title="Session ${esc(tag)} · ${esc(state)} (${esc(dur)})${ctx?` · ${esc(ctx)} ctx`:''}${esc(paceTip)}"><code>${esc(tag)}</code>${ctx?`<span>${esc(ctx)}</span>`:''}</span>`;
  }).join('');
  const moreTag=jobs.length>4?`<span class="sess-more" title="${fmtWhole(jobs.length-4)} more active sessions on this ring (see Activity tab).">+${fmtWhole(jobs.length-4)}</span>`:'';
  const leftHtml=jobs.length?`<span class="sess-live-group"><span class="sess-label">${fmtWhole(jobs.length)} live</span>${liveChips}${moreTag}</span>`:'<span class="sess-label">0 live</span>';
  let rightHtml='';
  if(recent.length){
    const last=recent[0];
    const tag=typeof last.session==='string'&&last.session.length>=4?`#${last.session.slice(0,4)}`:'turn';
    const outTok=Number.isFinite(last.usage?.completion_tokens)?last.usage.completion_tokens:null;
    const promptTok=Number.isFinite(last.usage?.prompt_tokens)?last.usage.prompt_tokens:null;
    const cachedTok=Number.isFinite(last.usage?.cached_tokens)?last.usage.cached_tokens:null;
    const secs=last.elapsed_ms/1000;
    const tps=outTok!==null&&secs>0?outTok/secs:null;
    const hit=promptTok&&promptTok>0&&cachedTok!==null?Math.round(100*cachedTok/promptTok):null;
    const tip=recent.map(e=>{
      const id=typeof e.session==='string'&&e.session.length>=4?`#${e.session.slice(0,4)}`:'turn';
      const o=Number.isFinite(e.usage?.completion_tokens)?e.usage.completion_tokens:null;
      const p=Number.isFinite(e.usage?.prompt_tokens)?e.usage.prompt_tokens:null;
      const c=Number.isFinite(e.usage?.cached_tokens)?e.usage.cached_tokens:null;
      const s=e.elapsed_ms/1000;
      const r=o!==null&&s>0?`${fmt(o/s)} t/s`:'done';
      const h=p&&p>0&&c!==null?` (${Math.round(100*c/p)}% cache)`:'';
      return `${id}: ${p!==null?compactTokens(p)+'→':''}${o!==null?compactTokens(o):'—'} in ${fmt(s)}s · ${r}${h}`;
    }).join('  |  ');
    rightHtml=`<span class="sess-last" title="Recent finished turns (end-to-end) — ${esc(tip)}">Last <code>${esc(tag)}</code>${tps!==null?` <b>${fmt(tps)} t/s</b>`:''}${hit!==null?` · ${hit}% cache`:''}</span>`;
  }
  return `<div class="ring-session-ticker">${leftHtml}${rightHtml}</div>`;
}
function ringNodePillMarkup(node){
  const gpu=Number.isFinite(node.gpu_temperature_c)?node.gpu_temperature_c:Number.isFinite(node.temperature_c)?node.temperature_c:null;
  const zone=Number.isFinite(node.acpi_temperature_c)?node.acpi_temperature_c:Number.isFinite(node.cpu_temperature_c)?node.cpu_temperature_c:null;
  const primary=gpu??zone;
  const critical=Number.isFinite(node.thermal_critical_c)?node.thermal_critical_c:104.8;
  const hotForBar=zone??gpu;
  const fillPct=Number.isFinite(hotForBar)?Math.max(8,Math.min(100,Math.round(100*(hotForBar-30)/Math.max(1,critical-30)))):8;
  const diskGiB=Number.isFinite(node.disk_free_bytes)?node.disk_free_bytes/(1024**3):null;
  const memUsedGiB=Number.isFinite(node.memory_used_bytes)?node.memory_used_bytes/(1024**3):null;
  const memTotGiB=Number.isFinite(node.memory_total_bytes)?node.memory_total_bytes/(1024**3):null;
  const memNote=memUsedGiB!==null&&memTotGiB!==null?` · ${memUsedGiB.toFixed(1)}/${memTotGiB.toFixed(1)} GiB unified RAM (${Math.max(0,memTotGiB-memUsedGiB).toFixed(1)} GiB free)`:'';
  const memBadge=memUsedGiB!==null?`<span title="Unified memory used">${Math.round(memUsedGiB)}G ram</span>`:'';
  const state=(node.thermal_warning||node.disk_warning)?'warn':node.hardware_state??'unknown';
  const primaryText=Number.isFinite(primary)?`${fmtWhole(primary)}°C`:'—';
  const zoneText=zone!==null&&gpu!==null?`${fmtWhole(zone)}°z`:'';
  const diskNote=diskGiB!==null?` · ${fmtWhole(Math.round(diskGiB))} GiB disk free`:'';
  const diskBadge=node.disk_warning&&diskGiB!==null?`<span class="ring-node-disk-warn">${Math.round(diskGiB)}G</span>`:diskGiB!==null?`<span>${diskGiB>=1024?`${(diskGiB/1024).toFixed(1)}T`:`${Math.round(diskGiB)}G`}</span>`:'';
  const facts=[
    Number.isFinite(node.accelerator_activity_pct)?`<span>${fmtWhole(node.accelerator_activity_pct)}%</span>`:'',
    Number.isFinite(node.clock_mhz)?`<span>${fmtWhole(node.clock_mhz)}MHz</span>`:'',
    Number.isFinite(node.power_watts)?`<span>${fmtWhole(node.power_watts)}W</span>`:'',
    memBadge||diskBadge,
  ].filter(Boolean).join('');
  const roleTag=node.role==='head'?'<em class="ring-spark-role" title="Ring head node">H</em>':'';
  const body=`<span class="ring-spark-top"><span class="ring-spark-name"><b>${esc(node.name??'node')}</b>${roleTag}</span><span class="ring-spark-temps"><span class="ring-spark-gpu">${esc(primaryText)}</span>${zoneText?`<span class="ring-spark-zone">${esc(zoneText)}</span>`:''}</span></span>${svgMeterMarkup('ring-spark-bar',[{cls:'fill',width:fillPct}])}${facts?`<span class="ring-spark-facts">${facts}</span>`:''}`;
  const title=`${node.thermal_note||`${node.name??'Node'} · ${state}`}${memNote}${diskNote}${node.hardware?' · Click for 1h/6h/24h temperature history.':''}`;
  const inner=node.hardware
    ?`<button type="button" class="ring-spark-btn" data-machine-history="${esc(node.hardware)}" data-machine-label="${esc(node.name??node.hardware)}" title="${esc(title)}">${body}</button>`
    :`<div class="ring-spark-inner" title="${esc(title)}">${body}</div>`;
  return `<li class="ring-node-pill" data-state="${esc(state)}">${inner}</li>`;
}
function ringsCockpitMarkup(s,rings,slotHistory,normalisedById,_devicesById,_now){
  if(!Array.isArray(rings)||!rings.length)return '';
  const waiting=knownWaiting(s?.gateway,s?.continuity_door);
  let activeTotal=0,capTotal=0,allCapTotal=0,liveDecodeSum=0,liveDecodeRings=0,livePrefillSum=0,meanDecodeSum=0,meanDecodeRings=0;
  let prefillWeightedTokens=0,prefillWeightedSecs=0,decStreamTotal=0;
  let prompt1h=0,cached1h=0,prefill1h=0,decode1h=0,completed1h=0,kvHeadroomTotal=0;
  const ringSlotSpecs=[],ringCapLabels=[],ringRateLabels=[];
  const personaIds=new Set(rings.map(r=>r.persona?.id).filter(Boolean));
  const multiModel=personaIds.size>1||rings.some(r=>r.persona?.joins_default_pool===false);
  const shortModel=ring=>{
    const b=ring?.persona?.badge??'';
    if(!multiModel||!b)return '';
    return b.replace(/\s+Ultra$/i,'').replace(/Flash$/i,'');
  };
  const shortLabel=(ring,i)=>{
    const base=(ring.label??ring.id).replace(/^Ring\s+/i,'R')||`R${i+1}`;
    const m=shortModel(ring);
    return m?`${base} ${m}`:base;
  };
  for(let idx=0;idx<rings.length;idx++){
    const ring=rings[idx],w=ring.worker??{},t=ring.telemetry??{},r=ring.rates??{};
    const serving=ring.production===true,tag=shortLabel(ring,idx);
    const cap=Number.isSafeInteger(w.max_concurrent_requests)&&w.max_concurrent_requests>0?w.max_concurrent_requests:0;
    const act=Number.isFinite(t.active)?t.active:0;
    const slots=ringSlotPhaseCounts(ring,slotHistory);
    if(serving&&cap>0){activeTotal+=act;capTotal+=cap;}
    if(cap>0)allCapTotal+=cap;
    const dCount=slots.known?slots.decode:0,pCount=slots.known?slots.prefill:0,rCount=slots.known?slots.reserved:0;
    const bCount=slots.known?slots.busy:Math.max(0,act-dCount-pCount);
    if(cap>0){
      ringSlotSpecs.push({label:ring.label??ring.id,serving,cap,act,dCount,pCount,bCount,rCount,mode:ring.mode??'paused'});
      ringCapLabels.push(`${tag} ${act}/${cap}`);
    }
    if(serving){
      if(Number.isFinite(r.decode_live_tps)&&r.decode_live_tps>0){
        liveDecodeSum+=r.decode_live_tps;liveDecodeRings++;
        decStreamTotal+=Math.max(1,ringActiveDecodeStreams(ring,slots));
        ringRateLabels.push(`${tag} ${fmt(r.decode_live_tps)}`);
      }else if(Number.isFinite(r.decode_history?.mean_tps)){
        ringRateLabels.push(`${tag} ${fmt(r.decode_history.mean_tps)}`);
      }
      if(Number.isFinite(r.prefill_live_tps)&&r.prefill_live_tps>0)livePrefillSum+=r.prefill_live_tps;
      if(Number.isFinite(r.decode_history?.mean_tps)){meanDecodeSum+=r.decode_history.mean_tps;meanDecodeRings++;}
      else if(Number.isFinite(r.decode_tps)&&r.decode_tps>0){meanDecodeSum+=r.decode_tps;meanDecodeRings++;}
      if(Number.isFinite(r.prefill_history?.mean_tps)&&Number.isFinite(r.prefill_history?.active_seconds)&&r.prefill_history.active_seconds>0){
        prefillWeightedTokens+=r.prefill_history.mean_tps*r.prefill_history.active_seconds;
        prefillWeightedSecs+=r.prefill_history.active_seconds;
      }
    }
    if(Number.isFinite(t.completed)&&t.completed>0){
      completed1h+=t.completed;
      if(Number.isFinite(t.prompt_tokens))prompt1h+=t.prompt_tokens;
      if(Number.isFinite(t.cached_tokens))cached1h+=t.cached_tokens;
      if(Number.isFinite(t.prefill_tokens))prefill1h+=t.prefill_tokens;
      if(Number.isFinite(t.decode_tokens))decode1h+=t.decode_tokens;
    }
    if(serving&&Number.isFinite(t.headroom_tokens))kvHeadroomTotal+=t.headroom_tokens;
  }
  const slotSegments=[],slotSeps=[];
  let slotCursor=0;
  for(let idx=0;idx<ringSlotSpecs.length;idx++){
    const sp=ringSlotSpecs[idx],span=allCapTotal>0?100*sp.cap/allCapTotal:0;
    if(idx>0)slotSeps.push(slotCursor);
    if(!sp.serving)slotSegments.push({cls:'offline',width:span});
    else{
      const unit=sp.cap>0?span/sp.cap:0;
      const pW=Math.min(span,sp.pCount*unit),dW=Math.min(Math.max(0,span-pW),sp.dCount*unit);
      const bW=Math.min(Math.max(0,span-pW-dW),sp.bCount*unit),rW=Math.min(Math.max(0,span-pW-dW-bW),sp.rCount*unit);
      const fW=Math.max(0,span-pW-dW-bW-rW);
      if(pW>0)slotSegments.push({cls:'prefill',width:pW});
      if(dW>0)slotSegments.push({cls:'decode',width:dW});
      if(bW>0)slotSegments.push({cls:'busy',width:bW});
      if(rW>0)slotSegments.push({cls:'reserved',width:rW});
      if(fW>0)slotSegments.push({cls:'bg',width:fW});
    }
    slotCursor+=span;
  }
  const waitTotal=waiting.total;
  const slotBarTitle=ringSlotSpecs.map(sp=>sp.serving?`${sp.label}: ${sp.act}/${sp.cap} active`:`${sp.label}: ${sp.mode}`).join(' · ');
  const concurrencyCell=`<div class="cockpit-cell${waitTotal>0?' is-warn':activeTotal>0?' is-live':''}"><span class="cockpit-eyebrow">Concurrency</span><strong>${capTotal>0?`${fmtWhole(activeTotal)} / ${fmtWhole(capTotal)}`:fmtWhole(activeTotal)}<span>slots</span></strong>${slotSegments.length?svgMeterMarkup('cockpit-slot-bar',slotSegments,{title:slotBarTitle,separators:slotSeps}):''}<small>${esc(ringCapLabels.join(' · '))}${waitTotal>0?` · +${fmtWhole(waitTotal)}q`:' · 0 queued'}</small></div>`;

  const prefillMean=prefillWeightedSecs>0?prefillWeightedTokens/prefillWeightedSecs:null;
  const isLive=liveDecodeRings>0||livePrefillSum>0;
  const aggHero=liveDecodeRings>0?`${fmt(liveDecodeSum)}<span>t/s</span>`
    :livePrefillSum>0?`${fmtWhole(Math.round(livePrefillSum))}<span>t/s pref</span>`
    :meanDecodeRings>0?`${fmt(meanDecodeSum)}<span>t/s 6h</span>`
    :'—';
  const speedSub=[ringRateLabels.join(' + '),prefillMean!==null?`Pref ${fmtWhole(Math.round(prefillMean))}`:''].filter(Boolean).join(' · ')||'idle';
  const throughputCell=`<div class="cockpit-cell throughput${isLive?' is-live':''}"><span class="cockpit-eyebrow">Aggregate Speed${isLive?' · LIVE':''}</span><strong>${aggHero}</strong><small>${esc(speedSub)}</small></div>`;

  const livePerSession=liveDecodeRings>0&&decStreamTotal>0?liveDecodeSum/decStreamTotal:null;
  const soloPairs=rings.map((ring,idx)=>{
    const norm=normalisedById.get(ring.id)??normalisedById.get(ring.worker?.id);
    const b=(norm?.buckets??[]).find(x=>x.id==='solo');
    const v=Number.isFinite(b?.median_tps)?Math.round(b.median_tps):Number.isFinite(ring.rates?.decode_history?.solo_tps)?Math.round(ring.rates.decode_history.solo_tps):null;
    return v!==null?{v,tag:shortModel(ring)||shortLabel(ring,idx)}:null;
  }).filter(Boolean).sort((a,b)=>b.v-a.v);
  const soloNums=soloPairs.map(p=>p.v);
  const soloLabeled=multiModel?soloPairs.map(p=>`${p.tag} ${p.v}`).join(' · '):soloNums.join('/');
  const sessHero=livePerSession!==null?`~${fmt(livePerSession)}<span>t/s</span>`
    :soloNums.length?`${soloNums.join(' / ')}<span>t/s</span>`:'—';
  const sessSub=livePerSession!==null
    ?`${fmtWhole(decStreamTotal)} stream${decStreamTotal===1?'':'s'}${soloNums.length?` · 1× ${soloLabeled} t/s`:''}`
    :multiModel&&soloPairs.length?`1× p50: ${soloLabeled}`:'1× solo p50 (1h)';
  const sessionCell=`<div class="cockpit-cell session-speed${livePerSession!==null?' is-live':''}"><span class="cockpit-eyebrow">Session Speed</span><strong>${sessHero}</strong><small>${esc(sessSub)}</small></div>`;

  const hitPct=prompt1h>0?100*cached1h/prompt1h:null;
  const cacheSub=[cached1h>0?`${compactTokens(cached1h)} saved`:'',kvHeadroomTotal>0?`KV ${compactTokens(kvHeadroomTotal)} free`:''].filter(Boolean).join(' · ')||`${fmtWhole(completed1h)} turns (1h)`;
  const cacheCell=`<div class="cockpit-cell cache"><span class="cockpit-eyebrow">Cache · 1h</span><strong>${hitPct!==null?`${hitPct.toFixed(1)}%`:'—'}<span>reused</span></strong><small>${esc(cacheSub)}</small></div>`;

  return concurrencyCell+throughputCell+sessionCell+cacheCell;
}
function ringCardMarkup(ring,slotHistory,now,normalised,device=null,liveJobs=null,events=null){
  const worker=ring.worker??{},health=ring.health??{},watchdog=ring.watchdog??{},telemetry=ring.telemetry??{},rates=ring.rates??{};
  const state=health.state??'unknown',mode=ring.mode??'recipe';
  const thermalCount=(ring.nodes??[]).filter(node=>node.thermal_warning).length;
  const activeCountNum=Number.isFinite(telemetry.active)?telemetry.active:0;
  const workText=Number.isFinite(telemetry.tokens)?`${fmtWhole(telemetry.tokens)} tokens`:'unknown';
  const workShare=Number.isFinite(telemetry.work_share)?`${Math.round(telemetry.work_share*100)}% of measured work`:'no measured work';
  const kvText=Number.isFinite(telemetry.headroom_tokens)?`${fmtWhole(telemetry.headroom_tokens)} headroom`:'no live sample';
  const longText=Number.isFinite(telemetry.long_chat_slots)?`${fmtWhole(telemetry.long_chat_slots)} slots · ${fmtWhole(telemetry.long_chat_in_flight)} in flight`:'no live sample';
  const watchdogLabel=ringWatchdogLabel(watchdog.protection??'unknown');
  const idleNow=worker.present===true&&worker.is_healthy===true&&worker.drained!==true&&telemetry.active===0&&telemetry.queued===0;
  const verdict=!worker.present?'Not registered with the gateway.'
    :!worker.is_healthy?'Endpoint unavailable.'
    :worker.drained?'Routing paused.'
    :idleNow?'Idle · ready for new work.'
    :'Serving normally.';
  const alignment=(ring.alignment??[]).map(row=>`<tr data-state="${esc(row.state??'unknown')}"><th scope="row">${esc(row.label)}</th><td>${esc(row.live??'unknown')}</td><td>${esc(row.recipe??'—')}</td><td>${esc(row.note??'')}</td></tr>`).join('');
  const alerts=(ring.alerts??[]).map(alert=>`<li data-level="${esc(alert.level??'info')}">${esc(alert.text)}</li>`).join('');
  const recipe=ring.recipe??{};
  const recipeBits=[recipe.checkout?`checkout ${recipe.checkout}`:null,recipe.profile?`profile ${recipe.profile}`:null,recipe.revision?`revision ${recipe.revision}`:null,recipe.vllm_tree?`tree ${recipe.vllm_tree}`:null,recipe.image_cap?`image cap ${recipe.image_cap}`:null,recipe.image?`image ${recipe.image} (${ringImageRoleLabel(recipe.image_role)})`:'image unknown'].filter(Boolean);
  const media=ring.media??{};
  const mediaNote=media.configured?`Media target ${media.target??'unknown'}; engine ${media.engine??'unknown'}; state ${media.state??'unknown'}.`:'No media target is configured.';
  const canRoute=workerControlsVisible&&worker.present===true&&worker.archived!==true;
  const routingAction=worker.drained||worker.quarantine?'resume':'drain';
  const routingLabel=worker.quarantine?'Verify & readmit':worker.drained?'Readmit ring':'Pause ring';
  const routingTitle=worker.quarantine
    ?'Run the gateway readiness check and readmit this ring. Failed checks keep it isolated; the model server and watchdog are untouched.'
    :worker.drained
      ?'Run the gateway readiness check and readmit this ring to new traffic. The model server and watchdog are untouched.'
      :'Stop new gateway admission to this ring. Admitted requests finish; the model server and watchdog are untouched.';
  const routingBlocked=workerUiStale||!workerControlsReady||workerBusy;
  const routingButton=canRoute?`<button type="button" class="button ring-routing-action" data-action="${routingAction}" data-id="${esc(ring.id)}" title="${esc(routingTitle)}${routingBlocked?' Controls are unavailable until live worker state returns.':''}"${routingBlocked?' disabled':''}>${esc(routingLabel)}</button>`:'';
  const nodePills=(ring.nodes??[]).length?`<ul class="ring-node-strip" aria-label="Ring nodes summary">${(ring.nodes??[]).map(ringNodePillMarkup).join('')}</ul>`:'';
  const phaseInfo=ringPhaseInfo(ring,slotHistory);
  const series=device?.endpoint_metrics?.series??device?.series??null;
  const decStreams=ringActiveDecodeStreams(ring,phaseInfo.slots);
  const persona=ring.persona??null;
  const isolated=persona?.joins_default_pool===false;
  const ctxText=Number.isFinite(persona?.context_length)&&persona.context_length>0?`${compactTokens(persona.context_length)} ctx`:'';
  const specSummary=Number.isFinite(rates?.spec_tok_per_step)&&rates.spec_tok_per_step>1.02
    ?`${rates.spec_tok_per_step.toFixed(2)}× ${Number.isFinite(rates?.spec_draft_width)&&rates.spec_draft_width<=2.15?'MTP':'spec'}${Number.isFinite(rates?.spec_accept_pct)?` (${Math.round(rates.spec_accept_pct)}% acc)`:''}`
    :'';
  const personaPill=persona?.badge?`<span class="ring-persona-pill" data-pool="${isolated?'isolated':'default'}" title="${esc(persona.display_name??persona.badge)} · routed via ${esc(persona.served_as??persona.badge)}">${esc(persona.badge)}</span>`:'';
  const personaStrip=persona?`<div class="ring-persona-strip" data-pool="${isolated?'isolated':'default'}"><span class="ring-persona-model">${esc(persona.display_name??persona.badge)}</span><span class="ring-persona-route">route <code>${esc(persona.served_as??worker.served_model??'PoolModel')}</code>${isolated?' · isolated pool':''}${ctxText?` · ${esc(ctxText)}`:''}${specSummary?` · ${esc(specSummary)}`:''}</span></div>`:'';
  const metaShape=esc(ring.base_shape??ring.shape??'unknown shape');
  return `<article class="ring-card" data-ring-id="${esc(ring.id)}" data-state="${esc(state)}" data-mode="${esc(mode)}" data-live-phase="${esc(phaseInfo.phaseKey)}"${isolated?' data-isolated-pool="true"':''}>
<div class="ring-card-head"><div class="ring-title-row"><h3>${esc(ring.label??ring.id)}</h3>${personaPill}<span class="ring-meta">${metaShape} · ${fmtWhole(ring.nodes?.length??0)} nodes · head ${esc(ring.head??'unknown')}</span></div><div class="ring-badges">${phaseInfo.pillHtml}${ring.worker?.drained===true?'<span class="ring-drained">drained</span>':''}${thermalCount?`<span class="ring-thermal" title="ACPI/CPU thermal warning; the gateway health badge is separate.">${fmtWhole(thermalCount)} hot</span>`:''}<span class="ring-state" data-state="${esc(state)}">${esc(ringStateLabel(state))}</span></div></div>
${personaStrip}
<div class="ring-rates">${ringRateMarkup('decode','DECODE',rates,ring.prefill_profile,series,now,decStreams,normalised,activeCountNum,telemetry)}${ringRateMarkup('prefill','PREFILL',rates,ring.prefill_profile,series,now,0,null,0,telemetry)}${ringCacheKvMarkup(telemetry)}</div>
${ringSlotBands(ring,slotHistory,now)}
${ringSessionsTickerMarkup(ring,liveJobs,events,phaseInfo.slots)}
${nodePills}
<div class="ring-footer"><p class="ring-verdict">${esc(verdict)}</p><div class="ring-actions">${routingButton}<button type="button" class="button ring-media-action" data-ring-media="${esc(ring.id)}" data-ring-media-label="${esc(ring.label??ring.id)}">Use for media</button></div></div>
<details class="ring-details"><summary>Ring details &amp; prompt-length prefill breakdown</summary>
${ringPrefillStrip(ring.prefill_profile)}
${ringPrefillMarkup(ring.prefill_profile)}
<dl class="ring-facts"><dt>Work · 1h</dt><dd>${esc(workShare)} · ${esc(workText)}</dd><dt>KV gate</dt><dd>${esc(kvText)}</dd><dt>Long chat</dt><dd>${esc(longText)}</dd><dt>Watchdog</dt><dd>${esc(watchdogLabel)} · ${esc(watchdog.mode_aware?'mode-aware':'recipe-only')}</dd><dt>Engine sample</dt><dd>${esc(rates.connected?'connected':'not connected')}${rates.error?` · ${esc(rates.error)}`:''}</dd></dl>
<p class="ring-recipe-line">${esc(recipeBits.join(' · ')||'recipe identity unavailable')}</p>
<p class="ring-recipe-line">Media mode: ${esc(mediaNote)}</p>
${alerts?`<ul class="ring-alerts">${alerts}</ul>`:''}
<ul class="ring-nodes" aria-label="Ring nodes">${(ring.nodes??[]).map(ringNodeMarkup).join('')||'<li class="ring-node">No node mapping.</li>'}</ul>
<div class="table-wrap"><table class="catalogue-table ring-alignment"><thead><tr><th scope="col">Setting</th><th scope="col">Live</th><th scope="col">Recipe</th><th scope="col">Note</th></tr></thead><tbody>${alignment||'<tr><td colspan="4" class="muted">No alignment rows.</td></tr>'}</tbody></table></div>
</details>
</article>`;
}
function renderRings(s,now){
  lastRingsSnapshot={s,now};
  const value=s.ring_console,status=$('rings-status'),attention=$('rings-attention'),cockpit=$('rings-cockpit'),grid=$('rings-grid'),details=$('rings-details');
  if(!value?.available){
    status.textContent=value?.error??'Ring console unavailable.';attention.hidden=true;attention.innerHTML='';if(cockpit){cockpit.hidden=true;cockpit.innerHTML='';}grid.innerHTML='';if(details)details.innerHTML='';
    return;
  }
  const counts=value.counts??{},recipe=value.recipe??{},watchdog=value.watchdog??{},rings=value.rings??[];
  const displayName=recipe.display_name??recipe.model??'Unknown model';
  const title=$('rings-title'),subtitle=$('rings-subtitle');
  if(title)title.textContent=displayName;
  if(subtitle)subtitle.textContent=[recipe.served_model?`served as ${recipe.served_model}`:null,recipe.model&&recipe.model!==displayName?recipe.model:null,recipe.topology??null].filter(Boolean).join(' · ')||'Recipe identity unavailable.';
  const serving=rings.filter(ring=>ring.production).length,paused=Number.isSafeInteger(counts.paused)?counts.paused:rings.filter(ring=>ring.mode==='paused').length,thermal=Number.isSafeInteger(counts.thermal)?counts.thermal:rings.reduce((total,ring)=>total+(ring.nodes??[]).filter(node=>node.thermal_warning).length,0);
  status.textContent=`${fmtWhole(counts.total)} rings · ${fmtWhole(serving)} serving${paused?` · ${fmtWhole(paused)} paused`:''}${thermal?` · ${fmtWhole(thermal)} hot nodes`:''}`;
  const items=[];
  if(thermal){
    let hottest=null;
    for(const ring of rings)for(const node of ring.nodes??[]){if(!node.thermal_warning)continue;const temperature=node.acpi_temperature_c??node.cpu_temperature_c;if(Number.isFinite(temperature)&&(!hottest||temperature>hottest.temperature))hottest={node,temperature};}
    items.push({level:'warn',text:`${fmtWhole(thermal)} node${thermal===1?'':'s'} hot${hottest?` · hottest ${hottest.node.name} ${fmt(hottest.temperature)} °C`:''}.`});
  }
  const lowDiskNodes=[];
  for(const ring of rings)for(const node of ring.nodes??[]){if(node.disk_warning&&Number.isFinite(node.disk_free_bytes))lowDiskNodes.push({name:node.name,gib:Math.round(node.disk_free_bytes/(1024**3))});}
  if(lowDiskNodes.length)items.push({level:'warn',text:`Low disk space: ${lowDiskNodes.map(n=>`${n.name} ${fmtWhole(n.gib)} GiB free`).join(' · ')}.`});
  const protection=watchdog.protection??'unknown';
  if(protection!=='armed')items.push({level:'warn',text:`Watchdog ${ringWatchdogLabel(protection).toLowerCase()}; restart protection is off.`});
  if((value.notes??[]).some(note=>/transplant is paused/i.test(note.text)))items.push({level:'info',text:'Conversation transplant is paused; no automatic moves.'});
  const visible=items.slice(0,3),rest=items.slice(3);
  attention.innerHTML=visible.map(item=>`<p data-level="${esc(item.level)}">${esc(item.text)}</p>`).join('')+(rest.length?`<details><summary>${fmtWhole(rest.length)} more</summary>${rest.map(item=>`<p data-level="${esc(item.level)}">${esc(item.text)}</p>`).join('')}</details>`:'');
  attention.hidden=items.length===0;
  const notes=(value.notes??[]).map(note=>`<li data-level="${esc(note.level??'info')}">${esc(note.text)}</li>`).join('');
  const images=rings.filter(ring=>ring.recipe?.image).map(ring=>`${ring.label}: ${ring.recipe.image} (${ringImageRoleLabel(ring.recipe.image_role)})`);
  if(details)details.innerHTML=`<div class="rings-detail-grid">
<div><h3>Recipe</h3><p>${esc(displayName)} · ${esc(recipe.repository??'repository unknown')}<br>baseline ${esc(recipe.baseline??'unknown')} · revision ${esc(recipe.revision??'unknown')}</p><p>${esc(images.join(' · ')||'No observed image')}</p></div>
<div><h3>Watchdog</h3><p>${esc(ringWatchdogLabel(protection))} · ${esc(watchdog.mode_aware?'mode-aware':'recipe-only')}<br>${esc(watchdog.launchd_label??'no LaunchAgent')} · ${Number.isFinite(watchdog.last_probe_at)?`probe ${age(watchdog.last_probe_at,now)}`:'probe unknown'}</p><p>${esc(watchdog.note??'')}</p></div>
</div><h3>All checks</h3><ul class="ring-notes">${notes||'<li>No checks recorded.</li>'}</ul>`;
  const slotHistory=s.slot_history??value.slot_history;
  const normalisedById=new Map((s.normalized_speed??[]).map(row=>[row.id,row]));
  const devicesById=new Map((s.devices??[]).filter(d=>d&&typeof d.id==='string').map(d=>[d.id,d]));
  const liveJobs=ringsLiveJobs.available&&Number.isFinite(ringsLiveJobs.observed_at)&&Math.abs(now-ringsLiveJobs.observed_at)<15000?ringsLiveJobs.jobs:null;
  if(cockpit){
    cockpit.hidden=rings.length===0;
    cockpit.innerHTML=ringsCockpitMarkup(s,rings,slotHistory,normalisedById,devicesById,now);
  }
  const openDetails=new Set(grid?.querySelectorAll?.('.ring-card .ring-details[open]')?[...grid.querySelectorAll('.ring-card .ring-details[open]')].map(el=>el.closest('.ring-card')?.dataset.ringId).filter(Boolean):[]);
  grid.innerHTML=rings.map(ring=>ringCardMarkup(ring,slotHistory,now,normalisedById.get(ring.id)??normalisedById.get(ring.worker?.id),devicesById.get(ring.id)??devicesById.get(ring.worker?.id),liveJobs,s.events)).join('')||'<p class="muted">No rings configured.</p>';
  if(openDetails.size&&grid?.querySelectorAll){for(const card of grid.querySelectorAll('.ring-card')){if(openDetails.has(card.dataset.ringId))card.querySelector('.ring-details')?.setAttribute('open','');}}
}
function render(s) {
  renderServerRecords(s.server_records);
  const g = s.gateway, now = s.time, stale = !!s.gateway_error;
  requestEvents=s.events??[];
  renderAgentWatch(g?.client_watch);
  renderPiClientSync(g?.pi_client);
  const rejected=g?.continuity?.recent_rejections??[];
  $('patient-wait-status').hidden=stale||!g?.continuity?.waiting;
  $('patient-wait-status').textContent=`Star Gate is holding ${fmt(g?.continuity?.waiting)} undispatched requests for recovery/readiness · oldest wait ${fmt(g?.continuity?.oldest_wait_seconds)}s · ${Object.entries(g?.continuity?.waiting_reasons??{}).map(([reason,n])=>`${fmt(n)} ${reason.replaceAll('_',' ')}`).join(' · ')}. They resume automatically when eligible; pauses remain respected.`;
  $('continuity-status').textContent=stale?'Historical evidence: gateway unavailable.':!g?.continuity?'This gateway version does not expose continuity receipts.':`${rejected.length} recent rejected attempts in this gateway run. Not dispatched means no inference started for that attempt, not that the client resumed. Long waits are not proof of a stall.`;
  $('continuity-rejections').innerHTML=rejected.slice(0,8).map(r=>`<p><time>${esc(clock(r.time))}</time> · ${esc(r.node||'pool')} · ${esc(r.reason?.replaceAll('_',' '))} · ${r.retry_class==='wait_then_retry'?'compatible client may wait/retry':'operator investigation required'} · <code title="${esc(r.request_id)}">${esc(r.request_id?.slice(0,8))}</code></p>`).join('');
  $('connection').textContent = s.demo ? '◉ Demo telemetry' : stale ? 'Status unavailable' : '● Live telemetry';
  $('warning').hidden = !s.gateway_error && !s.telemetry_error;
  $('warning').textContent = [s.gateway_error,s.telemetry_error].filter(Boolean).join(' · ');
  $('model').textContent = s.demo ? `${g?.model || 'Model gateway'} · illustrative data` : `${g?.model || 'Model gateway'}`;
  const door=s.continuity_door,waiting=knownWaiting(g,door);
  const fleetWorkers=(g?.workers??[]).filter(w=>s.devices.some(d=>d.id===w.id));
  const fleetCount=fleetAvailability(fleetWorkers,mediaWorkerIds(fleetWorkers,now,s.devices));
  $('active').textContent = fmt(g?.active); $('queued').textContent = g?fmt(waiting.total):'—';
  $('queued').title=door?.holding?`${fmt(waiting.core)} admitted in the gateway core + ${fmt(waiting.held)} held safely at the Continuity Door. Client work not yet sent to Star Gate is not visible here.`:'Requests known to Star Gate and not yet dispatched. Client work not yet sent to Star Gate is not visible here.';
  const cap=capacity(g,stale),scales=rateScales(s.devices,s.rate_peaks,now);
  renderCapacityPanel(g,cap,stale,door,s.continuity_door_error);
  visibleWorkers=g?.workers??[];workerUiStale=stale;workerControlsVisible=s.worker_management===true;
  // Archived services stay registered but leave the Fleet view. The toggle only
  // controls presentation; nothing about routing or the model server changes.
  // The list includes script-only entries that are not routing workers at all.
  archivedWorkers=s.archived_workers??[];
  renderArchiveToggle(archivedWorkers.length);
  renderRoutingMath(s,now);
  renderRings(s,now);
  renderClockControls(s);
  $('capacity-note').title=stale?'Live gateway status is unavailable.':!g?.total?'No model servers are registered. Open Settings to add your first endpoint.':schedulingExplanation(g,visibleWorkers,cap).trim();
  if(s.fleet_power?.control&&workerControlsReady&&!fleetPowerPolling){fleetPowerPolling=true;void fetch('/api/workers/power',{headers:{}}).then(r=>r.ok?r.json():null).then(p=>{fleetPower=p&&p.enabled!==undefined?p:null;renderDevices(lastDevicesSpec.devices,lastDevicesSpec.workers,lastDevicesSpec.now,lastDevicesSpec.stale,lastDevicesSpec.scales,lastDevicesSpec.controls);}).catch(()=>{}).finally(()=>{fleetPowerPolling=false;});}
  lastDevicesSpec={devices:s.devices.map(d=>({...d,cache_continuity:s.cache_continuity,performance_history:s.performance_lights})),workers:visibleWorkers,now,stale,scales,controls:workerControlsVisible};
  renderDevices(lastDevicesSpec.devices,lastDevicesSpec.workers,now,stale,scales,workerControlsVisible);
  renderCatalogue(s,now);
  renderTokenLedger(s.token_ledger,now);
  renderHardwareFleet(s,now);
  const ds=g?.dataset;
  $('cache-evidence-status').textContent=cacheEvidenceText(s,stale);
  const selector=$('cache-cost-worker'),selected=selector.value,options=(g?.workers||[]).map(w=>`<option value="${esc(w.id)}">${esc(w.id)}</option>`).join('');
  if(selector.innerHTML!==options){selector.innerHTML=options;if((g?.workers||[]).some(w=>w.id===selected))selector.value=selected;}
  $('dataset-status').textContent=stale?'Collector status stale':!ds?.enabled?'Collector not enabled':ds.error||'Collecting routing evidence';
  $('dataset-detail').textContent=ds?`${fmt(ds.written)} events saved this gateway run · ${fmt(ds.bytes/1048576)} MiB stored · ${fmt(ds.pending)} pending · ${fmt(ds.dropped)} dropped · ${fmt(ds.finished)} finishes (${fmt(ds.missing_usage)} missing usage, ${fmt(ds.truncated)} output-limited, ${fmt(ds.failed_or_cancelled)} failed/cancelled) · last write ${age(ds.last_write,now)}`:'Existing engine metrics are separate from the new request dataset.';
  $('worker-management').hidden = !s.worker_management;
  $('tab-settings').hidden=!s.worker_management;
  $('control-mode').closest('.read-only').hidden=!!s.worker_management;
  $('control-mode').hidden=!!s.worker_management;
  $('control-mode').textContent='[ read only ]';
  $('control-note').hidden=!!s.worker_management;
  $('control-note').textContent = 'No model controls.';
  if(s.worker_management) {
    if(globalThis.location?.hash==='#settings'&&currentWorkspace!=='settings')activateWorkspaceTab('settings');
    wireWorkerControls(); void loadWorkers();
  } else if(currentWorkspace==='settings')activateWorkspaceTab('rings',{updateHash:true});
  renderRequests(s.events);

  $('updated').textContent = `Gateway checked ${s.gateway_at ? clock(s.gateway_at) : '—'} · dashboard started ${clock(s.started)}`;
}
let lanSharingToken=null,lanSharingEnabled=false,lanSharingBusy=false;
function renderLanSharing(value){
  const panel=$('lan-sharing-control'),toggle=$('lan-sharing-toggle');if(!panel||!toggle)return;
  panel.hidden=!value?.available;if(!value?.available)return;
  lanSharingToken=value.csrf_token;lanSharingEnabled=value.enabled;
  toggle.disabled=lanSharingBusy;toggle.setAttribute('aria-checked',String(value.enabled));toggle.textContent=value.enabled?'On':'Off';
  $('lan-sharing-details').hidden=!value.enabled;
  $('lan-sharing-url').value=value.urls?.[0]??'No LAN address available';
  $('lan-sharing-key').value=value.api_key??'';
  $('lan-sharing-fallback').hidden=!value.hostname_url;
  $('lan-sharing-ip').value=value.ip_urls?.[0]??'';
  // The Pi client script is relative to the /v1 base URL (script_url in the bundle).
  const command=$('lan-sharing-pi-command');
  if(command)command.value=value.urls?.[0]?`powershell -c "irm ${value.urls[0]}/client/pi/install.ps1 | iex"`:'No LAN address available';
}
async function loadLanSharing(){
  if(lanSharingBusy||document.hidden||$('view-settings').hidden)return;
  try{const response=await fetch('/api/lan-sharing',{signal:AbortSignal.timeout(5000)});if(!response.ok)throw new Error();renderLanSharing(await response.json());}
  catch{const toggle=$('lan-sharing-toggle');if(toggle)toggle.disabled=true;}
}
async function toggleLanSharing(){
  if(lanSharingBusy||!lanSharingToken)return;lanSharingBusy=true;$('lan-sharing-toggle').disabled=true;$('lan-sharing-message').textContent='';
  try{
    const response=await fetch('/api/lan-sharing',{method:'POST',headers:{'content-type':'application/json','x-dsg-csrf':lanSharingToken},body:JSON.stringify({enabled:!lanSharingEnabled}),signal:AbortSignal.timeout(10000)});
    const value=await response.json();if(!response.ok)throw new Error(value.error||'LAN sharing change failed');renderLanSharing(value);
    $('lan-sharing-message').textContent=value.enabled?'Sharing on LAN.':'LAN sharing off. Active responses finish normally.';
  }catch(error){$('lan-sharing-message').textContent=error.message;}
  finally{lanSharingBusy=false;await loadLanSharing();}
}
let dashboardLanToken=null,dashboardLanEnabled=false,dashboardLanBusy=false;
function renderDashboardLan(value){
  const panel=$('dashboard-lan-control'),toggle=$('dashboard-lan-toggle');if(!panel||!toggle)return;
  panel.hidden=!value?.available;if(!value?.available)return;
  dashboardLanToken=value.csrf_token;dashboardLanEnabled=Boolean(value.enabled);
  toggle.disabled=dashboardLanBusy||(!value.has_api_key&&!dashboardLanEnabled);
  toggle.setAttribute('aria-checked',String(dashboardLanEnabled));toggle.textContent=dashboardLanEnabled?'On':'Off';
  $('dashboard-lan-details').hidden=!dashboardLanEnabled;
  $('dashboard-lan-url').value=value.urls?.join(' · ')||value.urls?.[0]||'No private LAN IPv4 address detected';
  if(!value.has_api_key&&!dashboardLanBusy)$('dashboard-lan-message').textContent='Configure an API key before serving the dashboard on the local network.';
  else if(value.restart_required&&!dashboardLanBusy)$('dashboard-lan-message').textContent='Saved. Restart stargate-core so the dashboard listener binds 0.0.0.0.';
}
async function loadDashboardLan(){
  if(dashboardLanBusy||document.hidden||$('view-settings').hidden)return;
  try{const response=await fetch('/api/dashboard-lan',{signal:AbortSignal.timeout(5000)});if(!response.ok)throw new Error();renderDashboardLan(await response.json());}
  catch{const toggle=$('dashboard-lan-toggle');if(toggle)toggle.disabled=true;}
}
async function toggleDashboardLan(){
  if(dashboardLanBusy||!dashboardLanToken)return;dashboardLanBusy=true;$('dashboard-lan-toggle').disabled=true;$('dashboard-lan-message').textContent='';
  try{
    const response=await fetch('/api/dashboard-lan',{method:'POST',headers:{'content-type':'application/json','x-dsg-csrf':dashboardLanToken},body:JSON.stringify({enabled:!dashboardLanEnabled}),signal:AbortSignal.timeout(10000)});
    const value=await response.json();if(!response.ok)throw new Error(value.error||'Dashboard LAN setting change failed');renderDashboardLan(value);
    $('dashboard-lan-message').textContent=value.enabled?(value.restart_required?'Enabled. Restart stargate-core to listen on the local network.':'Serving dashboard on the local network.'):'Dashboard LAN access disabled immediately.';
  }catch(error){$('dashboard-lan-message').textContent=error.message;}
  finally{dashboardLanBusy=false;await loadDashboardLan();}
}
let testingToken=null,testingEnabled=false,testingBusy=false;
function renderTesting(value){
  const toggle=$('testing-toggle'),line=$('testing-status');if(!toggle||!line)return;
  if(!value?.available){toggle.disabled=true;toggle.textContent='Testing unavailable';line.hidden=true;return;}
  testingToken=value.csrf_token;testingEnabled=value.testing.enabled;
  toggle.disabled=testingBusy;toggle.setAttribute('aria-checked',String(testingEnabled));toggle.textContent=testingEnabled?'Testing on':'Testing off';
  line.hidden=!testingEnabled;
  const draining=value.testing.normal_active>0||value.genie_draining;
  $('testing-summary').textContent=testingEnabled?`${draining?'Existing work finishing':'Testing active'} · ${value.testing.held} normal requests waiting`:'';
  const field=$('testing-url');if(field.value!==value.endpoint)field.value=value.endpoint;
}
async function loadTesting(){
  if(testingBusy||document.hidden||$('view-settings').hidden)return;
  try{const response=await fetch('/api/testing',{signal:AbortSignal.timeout(5000)});if(!response.ok)throw new Error();renderTesting(await response.json());}
  catch{const button=$('testing-toggle');if(button){button.disabled=true;button.textContent='Testing status unavailable';}}
}
async function toggleTesting(){
  if(testingBusy||!testingToken)return;testingBusy=true;$('testing-toggle').disabled=true;
  try{const response=await fetch('/api/testing',{method:'POST',headers:{'content-type':'application/json','x-dsg-csrf':testingToken},body:JSON.stringify({enabled:!testingEnabled}),signal:AbortSignal.timeout(10000)});const value=await response.json();if(!response.ok)throw new Error(value.error||'Testing change failed');renderTesting(value);}
  catch(error){$('testing-status').hidden=false;$('testing-summary').textContent=error.message;}
  finally{testingBusy=false;await loadTesting();}
}
async function loadFleetWorkloads(){
  const active=(fleetWorkloads.workloads?.length??0)>0||fleetWorkloads.native_engines?.some(row=>row.state==='busy');
  if(document.hidden||($('view-fleet').hidden&&$('view-media').hidden&&!active))return;
  try{
    const response=await fetch('/api/fleet-workloads',{cache:'no-store',signal:AbortSignal.timeout(2000)});
    if(!response.ok)throw Error();fleetWorkloads=await response.json();fleetWorkloadsUnavailable=false;
  }catch{fleetWorkloadsUnavailable=true;}
}
async function loadRingsLiveJobs(){
  if(ringsLiveJobsLoading||document.hidden||$('view-rings')?.hidden)return;
  if(ringsLiveJobs.observed_at&&Date.now()-ringsLiveJobs.observed_at<1800)return;
  ringsLiveJobsLoading=true;
  try{
    const response=await fetch('/api/current-jobs',{cache:'no-store',signal:AbortSignal.timeout(2000)});
    if(!response.ok)throw Error();
    const next=await response.json();
    if(next?.available&&next.schema===1&&Array.isArray(next.jobs)){
      ringsLiveJobs={
        available:true,
        observed_at:Date.now(),
        jobs:next.jobs.slice(0,128).map(job=>({
          request_id:typeof job?.request_id==='string'?job.request_id:null,
          chat:typeof job?.chat==='string'?job.chat:null,
          machine:typeof job?.machine==='string'?job.machine:null,
          state:typeof job?.state==='string'?job.state:'unknown',
          priority:typeof job?.priority==='string'?job.priority:'normal',
          waiting_ms:Number.isFinite(job?.waiting_ms)?job.waiting_ms:null,
          running_ms:Number.isFinite(job?.running_ms)?job.running_ms:null,
          prompt_tokens_estimate:Number.isSafeInteger(job?.kv_admission?.prompt_tokens_estimate)?job.kv_admission.prompt_tokens_estimate:null,
        })),
      };
    }else ringsLiveJobs={available:false,observed_at:null,jobs:[]};
  }catch{/* Optional live session detail; core status rendering continues unchanged. */}
  finally{ringsLiveJobsLoading=false;}
}
async function poll() {
  try {
    if(document.hidden)return;
    const [r]=await Promise.all([fetch('/api/status',{cache:'no-store',signal:AbortSignal.timeout(5000)}),
      loadFleetWorkloads(),loadRingsLiveJobs()]);
    if(!r.ok)throw Error();render(await r.json());
  }
  catch { workerUiStale=true;refreshRoutingControls();$('connection').textContent = 'Disconnected'; $('warning').hidden = false; $('warning').textContent = 'Dashboard connection lost. Values below are historical, not live.'; }
  finally { setTimeout(poll, document.hidden ? 10000 : 1000); }
}
let controlsWired = false, workerBusy = false, workersLoading = false, csrfToken = null,recoveryState=null;
let workerControlsReady=false,workerControlsVisible=false,workerUiStale=true,visibleWorkers=[];
let fleetPower=null,fleetPowerBusy=new Set(),fleetPowerPolling=false,lastDevicesSpec=null;
let archivedWorkers=[],showArchived=false;
let endpointEdit=null, registeredWorkers=[];
let contextDirty=false, contextExpected=null;
let queueDirty=false,queueExpected=null;
let marginDirty=false,marginExpected=null;
let turnsDirty=false,turnsExpected=null;
let visionProtectionEnabled=false;
let directReserveEnabled=false;
function workerMessage(text, error = false) {
  $('worker-message').textContent = text; $('worker-message').classList.toggle('error',error);
  $('routing-message').textContent=text;$('routing-message').classList.toggle('error',error);
  const rings=$('rings-message');if(rings){rings.textContent=text;rings.classList.toggle('error',error);}
}
function workerRows(workers) {
  return workers.map(w=>{
    const busy=!!w.load || w.queued>0;
    const holds=w.holds??[],held=holds.length>0,locks=w.maintenance_locks??[],locked=locks.length>0;
    const info=routingInfo(w,{recovering:recoveryState?.workers?.some(r=>r.worker_id===w.id&&r.state==='recovering')});
    const routing=info.label;
    const id=esc(w.id);
    const ownership=`${w.operator_paused?'<br><small>Operator pause</small>':''}${holds.map(h=>`<br><small>Held by ${esc(h.owner_id)}${h.reason?`: ${esc(h.reason)}`:''}</small>`).join('')}${locks.map(lock=>`<br><small class="maintenance-lock${Number.isFinite(lock.review_at)&&lock.review_at<=Date.now()?' overdue':''}">Maintenance: ${esc(lock.name)}${lock.reason?` · ${esc(lock.reason)}`:''}${Number.isFinite(lock.review_at)?` · review ${lock.review_at<=Date.now()?'overdue':`in ${remaining(lock.review_at,Date.now())}`}`:' · no automatic expiry'}</small>`).join('')}`;
    const routes=w.ssh?`<button class="button" title="Edit only the host-key-verified SSH fallback aliases. The current inference stream and primary route are not interrupted; the new list applies on the next reconnect." data-action="fallbacks" data-id="${id}" ${workerBusy?'disabled':''}>Routes ${fmt(1+(w.ssh_fallbacks?.length??0))}</button>`:'';
    const lockActions=locks.map(lock=>`<button class="button" title="Release only ${esc(lock.name)}. The server stays paused until a separate checked Resume." data-action="unlock" data-id="${id}" data-lock-id="${esc(lock.id)}" ${workerBusy?'disabled':''}>Release ${esc(lock.name)}</button>`).join('');
    const archiveAction=w.archived===true
      ? `<button class="button" title="Restore this service to the Fleet view. Routing stays paused until a separate checked Resume." data-action="archive" data-id="${id}" data-archived="false" ${workerBusy?'disabled':''}>Restore from archive</button>`
      : `<button class="button" title="Hide this paused service from the Fleet view. Keeps its registration, sessions, scripts and history; routing and the model server are untouched." data-action="archive" data-id="${id}" data-archived="true" ${(workerBusy||!w.drained||busy||w.recovery_waiting)?'disabled':''}>Archive</button>`;
    const archivedMark=w.archived===true?'<br><small class="muted">Archived — hidden from the Fleet view</small>':'';
    return `<tr><td>${id}${archivedMark}<br><small class="muted">${esc(w.url??'')}</small>${Object.entries(w.model_aliases??{}).map(([alias,id])=>`<br><small>Model: ${esc(alias)} → ${esc(id)}</small>`).join('')}</td><td>${fmt(w.context_length)}</td><td title="${esc(info.detail)}">${routing}${ownership}</td><td>Gateway: ${fmt(w.load)} active / ${fmt(w.queued)} queued<br><small>Engine: ${fmt(w.execution_capacity?.running)} running / ${fmt(w.execution_capacity?.waiting)} waiting</small><br><small>${w.execution_capacity?.engine_execution!=null?`${w.execution_capacity.source==='manual_execution'?'Manual':'Detected'} execution capacity: ${fmt(w.execution_capacity.engine_execution)}`:w.execution_capacity?.manual_stale?'<strong>⚠ Saved execution limit is stale; verify and re-enter it</strong>':w.execution_capacity?.unvalidated?`<strong>⚠ Execution capacity unvalidated (${fmt(w.execution_capacity.gateway_admissions)} configured); enter the engine's real limit</strong>`:'Execution capacity unverified; enter the engine limit below'}${w.execution_capacity?.mismatch?' · <strong>MISMATCH with gateway admissions</strong>':''}</small></td><td class="worker-actions"><button class="button" data-action="${info.action}" data-id="${id}"${(workerBusy||info.blocked)?blockedTail(info.title,workerBusy):''}>${info.button}</button><button class="button" title="Create a named durable maintenance lock. It immediately stops new admission and never auto-expires." data-action="lock" data-id="${id}" ${workerBusy?'disabled':''}>Maintenance lock</button>${lockActions}${held&&!w.operator_paused?`<button class="button" title="Keep an operator pause even after all agents release their holds." data-action="drain" data-id="${id}" ${workerBusy?'disabled':''}>Keep paused</button>`:''}${routes}${w.execution_capacity?.manual_identity?`<button class="button" data-action="execution-capacity" data-id="${id}" title="Record the engine execution limit for routing when detection is unavailable. Does not change the engine or interrupt running work." ${workerBusy?'disabled':''}>Manual execution limit ${fmt(w.execution_capacity.manual_execution)}</button>`:''}<button class="button" data-action="concurrency" data-id="${id}" title="Change gateway request capacity after this worker is paused and idle. Use capacity qualified for its model server." ${workerBusy||!w.drained||busy||w.recovery_waiting||!Number.isSafeInteger(w.max_concurrent_requests)?'disabled':''}>Gateway capacity ${fmt(w.max_concurrent_requests??1)}</button><button class="button" data-action="endpoint" data-id="${id}" ${workerBusy?'disabled':''}>Edit endpoint</button><button class="button" title="Remove registration only after draining and releasing all holds and maintenance locks. Does not stop the model server." data-action="remove" data-id="${id}" ${workerBusy||!w.drained||busy||held||locked?'disabled':''}>Remove</button>${archiveAction}</td></tr>`;
  }).join('') || '<tr><td colspan="5">No workers registered.</td></tr>';
}
async function loadWorkers() {
  if(workersLoading||workerBusy)return;
  workersLoading=true;
  try {
    const r=await fetch('/api/workers',{cache:'no-store',signal:AbortSignal.timeout(5000)}), data=await r.json();
    if(!r.ok||!data.enabled)throw new Error(data.error||'Worker controls unavailable');
    csrfToken=data.csrf_token;workerControlsReady=true;registeredWorkers=data.workers;
    // A transient startup/socket race must not leave a permanent red banner
    // after the authoritative control read succeeds. Preserve non-error action
    // receipts so the operator still sees what they just requested.
    if($('routing-message').classList.contains('error')||$('worker-message').classList.contains('error'))workerMessage('');
    renderRecovery(data.recovery);
    const rows=workerRows(data.workers);if($('worker-rows').innerHTML!==rows)$('worker-rows').innerHTML=rows;
    $('pool-context-form').hidden=!data.context_limit_control;
    $('pool-context-note').hidden=!data.context_limit_control;
    if(!contextDirty){contextExpected=data.minimum_context;$('pool-context-input').value=String(data.minimum_context);}
    $('queue-timeout-form').hidden=$('queue-timeout-note').hidden=!data.queue_timeout_control;
    if(data.queue_timeout_control){
      $('queue-timeout-current').textContent=`Current: ${fmt(data.queue_timeout_ms/3600000)} hours (${data.queue_timeout_source}).`;
      if(!queueDirty){queueExpected=data.queue_timeout_ms;$('queue-timeout-input').value=String(data.queue_timeout_ms/3600000);}
    }
    $('routing-margin-control').hidden=!data.routing_margin_control;
    if(data.routing_margin_control){
      $('routing-margin-current').textContent=`Current: ${fmt(data.routing_switching_margin_seconds)} seconds. ${data.routing_time_mode==='active'?'Time-based routing is active.':data.routing_time_mode==='observation_only'?'Observation only — placement still uses existing routing.':'Time-based routing is off.'}`;
      if(!marginDirty){marginExpected=data.routing_switching_margin_seconds;$('routing-margin-input').value=String(marginExpected);}
    }
    $('conversation-turn-control').hidden=!data.conversation_turns_control;
    if(data.conversation_turns_control){
      $('conversation-turn-current').textContent=`Up to ${fmt(data.conversation_turns)} consecutive model calls.`;
      $('conversation-turn-grace').textContent=`Wait up to ${fmt(data.conversation_turn_idle_ms/1000)} seconds for a continuation. Set 1 to use FIFO without this wait.`;
      if(!turnsDirty){turnsExpected=data.conversation_turns;$('conversation-turn-input').value=String(data.conversation_turns);}
    }
    const protection=data.protections?.vision_jpeg;
    $('vision-protection-control').hidden=!protection;
    if(protection){
      visionProtectionEnabled=protection.enabled===true;
      $('vision-protection-status').textContent=`${visionProtectionEnabled?'ON':'OFF'}${!protection.available?' · guidance only (configure a supported local converter for automatic repair)':''} · ${fmt(protection.rescued)} repaired · ${fmt(protection.guided)} resend notices · ${fmt(protection.failed)} ambiguous/failed retries`;
      $('vision-protection-toggle').textContent=visionProtectionEnabled?'Disable':'Enable';
      $('vision-protection-toggle').disabled=workerBusy;
    }
    const directReserve=data.direct_reserve_control===true;
    $('direct-reserve-control').hidden=!directReserve;
    if(directReserve){
      directReserveEnabled=data.direct_reserve_enabled===true;
      const reserved=(data.workers??[]).filter(w=>w.direct_reserved===true).map(w=>w.id);
      $('direct-reserve-status').textContent=`${directReserveEnabled?'ON':'OFF'}${reserved.length?` · reserved now: ${reserved.join(', ')}`:''}`;
      $('direct-reserve-toggle').textContent=directReserveEnabled?'Disable':'Enable';
      $('direct-reserve-toggle').disabled=workerBusy;
    }
    const offers=data.queued_relocation?.offers??[];
    $('relocation-controls').hidden=!data.queued_relocation;
    $('relocation-offers').replaceChildren(...(offers.length?offers.map(offer=>{
      const p=document.createElement('p'),button=document.createElement('button');
      p.append(document.createTextNode(`${offer.source} → ${offer.destination} · waiting ${fmt(offer.waiting_seconds)}s · `));
      button.type='button';button.className='button';button.dataset.relocation=JSON.stringify(offer);button.textContent='Move queued request';
      button.disabled=workerBusy;button.title='The request has not reached the model server. Preserve its client socket and deadline, but accept that the destination may not have its warm cache.';
      p.append(button);return p;
    }):[document.createTextNode(relocationEmpty(data.queued_relocation?.diagnostics))]));
  } catch(e) { workerControlsReady=false;workerMessage(e.message,true);$('worker-rows').querySelectorAll('button').forEach(b=>{b.disabled=true;});$('recovery-status').textContent='Recovery controls unavailable; last state is stale';$('recovery-toggle').disabled=true;$('recovery-handback-toggle').disabled=true; }
  finally { workersLoading=false;refreshRoutingControls(); }
}
async function workerAction(action, input) {
  if(workerBusy)return;
  if(!csrfToken||!workerControlsReady||workerUiStale){workerMessage('Live worker controls are unavailable; try again once connected.',true);return;}
  workerBusy=true;
  refreshRoutingControls();
  $('worker-form').querySelector('button[type=submit]').disabled=true;
  $('pool-context-form').querySelector('button').disabled=true;
  $('queue-timeout-form').querySelector('button').disabled=true;
  $('routing-margin-form').querySelector('button').disabled=true;
  $('conversation-turn-apply').disabled=true;
  if(action==='conversation-turns'){$('conversation-turn-message').textContent='Applying conversation turn allowance…';$('conversation-turn-message').classList.remove('error');}
  $('vision-protection-toggle').disabled=true;
  $('worker-rows').querySelectorAll('button').forEach(b=>{b.disabled=true;});
  $('relocation-offers').querySelectorAll('button').forEach(b=>{b.disabled=true;});
  const target=input.workers?.join(', ');
  workerMessage(action==='context'?'Checking enabled server capacities…':action==='add'||action==='endpoint'?'Checking model and context…':action==='fallbacks'?'Saving verified management-route fallbacks…':action==='resume'?`${target}: checking readiness and any required generation proof…`:'Updating worker routing…');
  try {
    const r=await fetch(`/api/workers/${action}`,{method:'POST',headers:{'content-type':'application/json','x-dsg-csrf':csrfToken},body:JSON.stringify(input),signal:AbortSignal.timeout(35000)});
    const data=await r.json();if(!r.ok)throw new Error(data.error||'Worker control failed');
    workerMessage(action==='lock'?`${data.result.worker_id}: durable maintenance lock created. Automatic recovery and routing are vetoed until its exact release.`:action==='unlock'?`${data.result.worker_id}: maintenance lock released; routing remains paused until a separate checked Resume.`:action==='recover'?`Recovery accepted: ${data.id}. See executor receipts below.`:action==='recovery-policy'?`Automatic recovery ${data.automatic?'enabled':'disabled'}.`:action==='recovery-handback-policy'?`Verified profile hand-back ${data.profile_handback_automatic?'enabled':'disabled'}. Automatic recovery remains ${data.automatic?'on':'off'}.`:action==='protection'?`Image compatibility protection ${data.vision_jpeg?.enabled?'enabled':'disabled'}. Existing requests and model-server settings are unchanged.`:action==='context'?`Pool limit saved: ${fmt(data.minimum_context)} tokens. Applied now; model servers and Pi unchanged.`:action==='fallbacks'?`Management fallbacks saved. Active inference was not interrupted; the list applies on the next reconnect.`:action==='add'?'Registered paused. Enable routing when ready.':action==='drain'?'Draining. New admission stopped; admitted requests finish. Removal is a separate step.':action==='remove'?'Removed from this gateway. Model server left running.':action==='relocate'?`${data.source} → ${data.destination}: undispatched request handed over with its original client and deadline.`:'Routing enabled after the readiness check passed.');
    if(action==='conversation-turns'){turnsDirty=false;turnsExpected=data.conversation_turns;const message=`Applied: ${fmt(data.conversation_turns)} turns.`;workerMessage('');$('conversation-turn-message').textContent=message;}
    if(action==='context'){contextDirty=false;contextExpected=data.minimum_context;}
    if(action==='queue-timeout'){queueDirty=false;queueExpected=data.queue_timeout_ms;workerMessage(`Queue allowance saved: ${fmt(data.queue_timeout_ms/3600000)} hours for new requests. Existing waits and model servers unchanged.`);}
    if(action==='routing-margin'){marginDirty=false;marginExpected=data.routing_switching_margin_seconds;workerMessage(`Switching margin saved: ${fmt(marginExpected)} seconds. ${data.routing_time_mode==='active'?'The new margin applies to subsequent routing comparisons.':data.routing_time_mode==='observation_only'?'Observation only; existing routing still places requests.':'Time-based routing remains off.'}`);}
    if(action==='execution-capacity')workerMessage(`${input.id}: manual engine limit recorded as ${fmt(input.capacity)}. Engine settings and running requests are unchanged.`);
    if(action==='concurrency')workerMessage(`${input.id}: capacity saved as ${fmt(data.workers?.find(w=>w.id===input.id)?.max_concurrent_requests??input.max_concurrent_requests)}. Routing remains paused.`);
    if(action==='endpoint'){endpointEdit=null;$('endpoint-edit-form').hidden=true;workerMessage('Endpoint saved. Server remains paused; resume routing when ready.');}
    if(action==='add')$('worker-form').reset();
    if(action==='resume')workerMessage(`${target}: routing enabled after checks passed. Model settings unchanged.`);
    if(action==='drain')workerMessage(`${target}: paused for new work. Admitted requests finish; Resume routing reverses this.`);
  } catch(e) { workerMessage(`${e.message}. Check the current setting before retrying.`,true);if(action==='routing-margin')marginDirty=false;if(action==='conversation-turns'){turnsDirty=false;$('conversation-turn-message').textContent=`${e.message}. Review the refreshed current value before applying again.`;$('conversation-turn-message').classList.add('error');} }
  finally { workerBusy=false;$('worker-form').querySelector('button[type=submit]').disabled=false;$('pool-context-form').querySelector('button').disabled=false;$('queue-timeout-form').querySelector('button').disabled=false;$('routing-margin-form').querySelector('button').disabled=false;updateConnectionFields();refreshRoutingControls();void loadWorkers(); }
}
function updateConnectionFields() {
  const form=$('worker-form'), remote=form.elements.connection.value==='ssh', generic=form.elements.backend.value==='openai';
  $('worker-context-field').hidden=!generic;$('worker-key-field').hidden=!generic;
  form.elements.context_length.disabled=!generic;form.elements.api_key_file.disabled=!generic;
  $('ssh-host-field').hidden=!remote;$('ssh-fallback-field').hidden=!remote;$('remote-port-field').hidden=!remote;
  form.elements.ssh.disabled=!remote;form.elements.ssh.required=remote;form.elements.ssh_fallbacks.disabled=!remote;form.elements.remote_port.disabled=!remote;
  $('endpoint-label').textContent=remote?'Local tunnel URL (free port)':generic?'API base URL':'Local server URL';
  form.elements.url.placeholder=remote?'http://127.0.0.1:38003':'http://127.0.0.1:8000';
}
function wireWorkerControls() {
  if(controlsWired)return;controlsWired=true;
  const editor=$('endpoint-edit-form');
  function editConnectionFields(){const remote=editor.elements.connection.value==='ssh';for(const id of ['edit-ssh-field','edit-remote-field','edit-fallback-field'])$(id).hidden=!remote;$('edit-url-label').textContent=remote?'Local tunnel URL':'API base URL';}
  editor.elements.connection.addEventListener('change',editConnectionFields);
  function connectionValues(fields){return fields.connection.value==='ssh'?{ssh:fields.ssh.value.trim(),remote_port:Number(fields.remote_port.value),ssh_fallbacks:fields.ssh_fallbacks.value.split(',').map(x=>x.trim()).filter(Boolean)}:{ssh:null};}
  async function testConnection(form,button,result) {
    if(!csrfToken||!workerControlsReady||workerUiStale)return;
    const fields=form.elements,worker={id:form===editor?endpointEdit.id:(fields.id.value.trim()||'connection-test'),url:fields.url.value.trim(),backend:fields.backend.value};
    if(fields.connection.value==='ssh')Object.assign(worker,connectionValues(fields));
    if(fields.context_length.value)worker.context_length=Number(fields.context_length.value);
    if(worker.backend==='openai'&&fields.api_key_file.value.trim())worker.api_key_file=fields.api_key_file.value.trim();
    button.disabled=true;result.textContent='Checking connection…';result.classList.remove('error');
    try{const response=await fetch('/api/workers/test',{method:'POST',headers:{'content-type':'application/json','x-dsg-csrf':csrfToken},body:JSON.stringify({worker}),signal:AbortSignal.timeout(35000)});const data=await response.json();if(!response.ok)throw new Error(data.error||'Connection failed');result.textContent=`Connected · ${data.model} · ${fmt(data.context_length)} tokens. No changes saved.`;}
    catch(error){result.textContent=error.message;result.classList.add('error');}finally{button.disabled=false;}
  }
  $('endpoint-test').addEventListener('click',()=>void testConnection(editor,$('endpoint-test'),$('endpoint-test-result')));
  $('worker-test').addEventListener('click',()=>void testConnection($('worker-form'),$('worker-test'),$('worker-test-result')));
  $('endpoint-edit-cancel').addEventListener('click',()=>{endpointEdit=null;editor.hidden=true;});
  editor.addEventListener('submit',e=>{e.preventDefault();if(!endpointEdit)return;const input={...endpointEdit,url:editor.elements.url.value.trim(),backend:editor.elements.backend.value,...connectionValues(editor.elements)};if(editor.elements.context_length.value)input.context_length=Number(editor.elements.context_length.value);if(input.backend==='openai')input.api_key_file=editor.elements.api_key_file.value.trim();void workerAction('endpoint',input);});
  const form=$('worker-form');form.elements.connection.addEventListener('change',updateConnectionFields);form.elements.backend.addEventListener('change',updateConnectionFields);
  $('pool-context-input').addEventListener('input',()=>{contextDirty=true;});
  $('conversation-turn-input').addEventListener('input',()=>{turnsDirty=true;$('conversation-turn-message').textContent='';});
  $('conversation-turn-form').addEventListener('submit',e=>{
    e.preventDefault();const value=Number($('conversation-turn-input').value);
    if(!Number.isSafeInteger(value)||value<1){$('conversation-turn-message').textContent='Enter a positive whole number of turns.';return;}
    void workerAction('conversation-turns',{conversation_turns:value,expected_conversation_turns:turnsExpected});
  });
  $('routing-margin-input').addEventListener('input',()=>{marginDirty=true;});
  $('routing-margin-form').addEventListener('submit',e=>{
    e.preventDefault();const value=Number($('routing-margin-input').value);
    if(!Number.isFinite(value)||value<0){workerMessage('Enter a finite non-negative number of seconds.',true);return;}
    void workerAction('routing-margin',{margin_seconds:value,expected_margin_seconds:marginExpected});
  });
  $('queue-timeout-input').addEventListener('input',()=>{queueDirty=true;});
  $('queue-timeout-form').addEventListener('submit',e=>{
    e.preventDefault();const hours=Number($('queue-timeout-input').value),ms=hours*3600000;
    if(!Number.isSafeInteger(hours)||hours<1||!Number.isSafeInteger(ms)){workerMessage('Enter a positive whole number of hours within the supported integer range.',true);return;}
    if(ms<queueExpected&&!window.confirm(`Reduce the queue waiting allowance to ${fmt(hours)} hours for new requests? They may expire sooner. Existing queued requests and active generations keep their current deadlines.`))return;
    void workerAction('queue-timeout',{queue_timeout_ms:ms,expected_queue_timeout_ms:queueExpected});
  });
  $('vision-protection-toggle').addEventListener('click',()=>void workerAction('protection',{id:'vision_jpeg',enabled:!visionProtectionEnabled}));
  $('direct-reserve-toggle').addEventListener('click',()=>void workerAction('direct-reserve',{enabled:!directReserveEnabled}));
  $('pool-context-form').addEventListener('submit',e=>{
    e.preventDefault();const value=Number($('pool-context-input').value);
    if(!Number.isSafeInteger(value)||value<=0){workerMessage('Enter a positive whole token count.',true);return;}
    if(value<contextExpected&&!window.confirm(`Lower the advertised pool context from ${fmt(contextExpected)} to ${fmt(value)} tokens? This can change client compaction behavior. Model servers and existing requests are not resized.`))return;
    void workerAction('context',{context_length:value,expected_context_length:contextExpected});
  });
  form.addEventListener('submit',e=>{
    e.preventDefault();const worker={id:form.elements.id.value.trim(),url:form.elements.url.value.trim()};
    if(form.elements.backend.value==='openai'){
      worker.backend='openai';
      if(form.elements.context_length.value)worker.context_length=Number(form.elements.context_length.value);
      if(form.elements.api_key_file.value.trim())worker.api_key_file=form.elements.api_key_file.value.trim();
    }
    if(form.elements.connection.value==='ssh'){
      worker.ssh=form.elements.ssh.value.trim();worker.remote_port=Number(form.elements.remote_port.value);
      const fallbacks=[...new Set(form.elements.ssh_fallbacks.value.split(',').map(v=>v.trim()).filter(Boolean))];if(fallbacks.length)worker.ssh_fallbacks=fallbacks;
    }
    void workerAction('add',{worker});
  });
  const handleWorkerClick=e=>{
    const button=e.target.closest('button[data-action]');if(!button||button.disabled)return;
    if(blockedNotice(button)){workerMessage(button.dataset.blockedReason,true);return;}
    const {action,id}=button.dataset;
    if(action==='concurrency'){
      const worker=registeredWorkers.find(w=>w.id===id);if(!worker)return;
      if(!worker.drained||((worker.load??0)>0)||((worker.queued??0)>0)||worker.recovery_waiting){
        workerMessage(`${id}: pause the worker and wait for its admitted requests to finish before changing capacity.`,true);return;
      }
      const before=worker.max_concurrent_requests??1;
      const answer=window.prompt(`Concurrent gateway requests for ${id}. Use a capacity already tested with this model server. The server stays paused after saving.`,String(before));if(answer===null)return;
      const value=Number(answer);if(!Number.isSafeInteger(value)||value<1){workerMessage('Enter a positive whole request capacity.',true);return;}
      void workerAction('concurrency',{id,expected_max_concurrent_requests:before,max_concurrent_requests:value});return;
    }
    if(action==='execution-capacity'){
      const worker=registeredWorkers.find(w=>w.id===id),current=worker?.execution_capacity;if(!current)return;
      const value=window.prompt(`How many requests can ${id}'s engine actually execute at once? This records a routing limit; it does not change the engine. Automatic detection takes precedence when available.`,String(current.manual_execution??current.engine_execution??worker.max_concurrent_requests));
      if(value===null)return;const capacity=Number(value);
      if(!Number.isSafeInteger(capacity)||capacity<1){workerMessage('Enter a positive whole execution capacity.',true);return;}
      void workerAction('execution-capacity',{id,capacity,expected_capacity:current.manual_execution,expected_identity:current.manual_identity});return;
    }
    if(action==='endpoint'){
      const worker=registeredWorkers.find(w=>w.id===id);if(!worker)return;
      endpointEdit={id,expected_url:worker.url};$('endpoint-test-result').textContent='';
      $('endpoint-edit-title').textContent=`Edit endpoint · ${id}`;
      editor.elements.connection.value=worker.ssh?'ssh':'local';editor.elements.ssh.value=worker.ssh??'';editor.elements.remote_port.value=worker.remote_port??8000;editor.elements.ssh_fallbacks.value=(worker.ssh_fallbacks??[]).join(', ');editConnectionFields();editor.elements.url.value=worker.url;editor.elements.backend.value=worker.backend??'ds4';editor.elements.context_length.value=worker.context_length??'';editor.elements.api_key_file.value=worker.api_key_file??'';editor.hidden=false;editor.scrollIntoView({block:'center',behavior:'smooth'});editor.elements.url.focus();return;
    }
    if(action==='archive'){
      const archived=button.dataset.archived==='true';
      const confirm=archived?`Archive ${id}? It leaves the Fleet view but keeps its registration, sessions, scripts and history. Routing stays paused and the model server is not touched.`:`Restore ${id} to the Fleet view? Routing stays paused until you resume it separately.`;
      if(!window.confirm(confirm))return;
      void workerAction('archive',{id,archived});return;
    }
    if(action==='lock'){
      const name=window.prompt(`Name this maintenance lock for ${id}. It will survive Star Gate restarts and never auto-expire.`,`maintenance-${id}`);if(name===null)return;
      const reason=window.prompt(`Why must ${id} stay out of Star Gate routing? Do not include secrets or conversation text.`,'External model-server testing in progress');if(reason===null)return;
      const review=window.prompt('Review reminder in whole hours (optional). This only warns; it never releases the lock.','24');if(review===null)return;
      const review_after_hours=review.trim()===''?null:Number(review);
      if((review_after_hours!==null)&&(!Number.isSafeInteger(review_after_hours)||review_after_hours<1||review_after_hours>8760)){workerMessage('Review reminder must be blank or 1–8760 whole hours.',true);return;}
      void workerAction('lock',{worker_id:id,name:name.trim(),reason:reason.trim(),review_after_hours,request_id:crypto.randomUUID()});return;
    }
    if(action==='unlock'){
      const reason=window.prompt(`Release this exact maintenance lock on ${id}? The server will remain paused until a separate checked Resume.`,'External maintenance completed and verified');if(reason===null)return;
      void workerAction('unlock',{lock_id:button.dataset.lockId,reason:reason.trim(),request_id:crypto.randomUUID()});return;
    }
    if(action==='fallbacks'){
      const worker=visibleWorkers.find(candidate=>candidate.id===id),before=worker?.ssh_fallbacks??[];
      const answer=window.prompt(`Fallback SSH aliases for ${id}, comma-separated. Primary route ${worker?.ssh} is unchanged. Leave empty to clear.`,before.join(', '));
      if(answer===null)return;
      const fallbacks=[...new Set(answer.split(',').map(value=>value.trim()).filter(Boolean))];
      void workerAction('fallbacks',{id,expected_ssh_fallbacks:before,ssh_fallbacks:fallbacks});return;
    }
    if(action==='remove'&&!window.confirm(`Remove ${id} from the gateway? Its model server and caches will be left running.`))return;
    if(action==='resume'&&visibleWorkers.find(w=>w.id===id)?.quarantine&&!window.confirm(`Verify and readmit ${id}? Star Gate will check model/context and generate a small test response. Failed checks keep it quarantined. This does not restart the model server or change its settings.`))return;
    void workerAction(action,action==='remove'?{id}:{workers:[id]});
  };
  $('worker-rows').addEventListener('click',handleWorkerClick);
  $('devices').addEventListener('click',handleWorkerClick);
  $('rings-grid').addEventListener('click',handleWorkerClick);
  $('rings-grid').addEventListener('click',e=>{
    const expand=e.target.closest('button[data-slot-expand]');
    if(expand){
      const id=expand.dataset.slotExpand;
      if(id){
        if(ringSlotsExpanded.has(id))ringSlotsExpanded.delete(id);else ringSlotsExpanded.add(id);
        if(lastRingsSnapshot)renderRings(lastRingsSnapshot.s,lastRingsSnapshot.now);
      }
      return;
    }
    const zoom=e.target.closest('button[data-slot-window]');if(!zoom)return;
    const ms=Number(zoom.dataset.slotWindow);
    if(ms===120000||ms===900000){
      ringSlotWindowMs=ms;
      try{globalThis.localStorage?.setItem('dsg.slotWindowMs',String(ms));}catch{/* ignore */}
      if(lastRingsSnapshot)renderRings(lastRingsSnapshot.s,lastRingsSnapshot.now);
    }
  });
  $('help-toggle')?.addEventListener('click',()=>{try{$('help-dialog').showModal();}catch{/* already open */}});
  $('help-close')?.addEventListener('click',()=>$('help-dialog').close());
  $('archive-toggle')?.addEventListener('click',()=>{
    showArchived=!showArchived;
    renderArchiveToggle(archivedWorkers.length);
    if(lastDevicesSpec)renderDevices(lastDevicesSpec.devices,lastDevicesSpec.workers,Date.now(),workerUiStale,lastDevicesSpec.scales,workerControlsVisible);
  });
  $('relocation-offers').addEventListener('click',e=>{
    const button=e.target.closest('button[data-relocation]');if(!button||button.disabled)return;
    const offer=JSON.parse(button.dataset.relocation);
    if(!window.confirm(`Move this undispatched request from ${offer.source} to ${offer.destination}? Its original client connection and deadline stay intact, but Star Gate cannot prove the destination has its warm cache.`))return;
    void workerAction('relocate',{request_id:offer.request_id,source:offer.source,destination:offer.destination,evidence_id:offer.evidence_id});
  });
}
const workspaceNames=['rings','media','video','activity','analytics','fleet','settings'];
let currentWorkspace='rings';
function activateWorkspaceTab(requested,{focus=false,updateHash=false}={}) {
  const name=workspaceNames.includes(requested)?requested:'rings';
  currentWorkspace=name;
  for(const button of document.querySelectorAll('[data-workspace-tab]')){
    const selected=button.dataset.workspaceTab===name;
    button.setAttribute('aria-selected',String(selected));button.tabIndex=selected?0:-1;
  }
  for(const panel of document.querySelectorAll('[data-workspace-view]'))panel.hidden=panel.dataset.workspaceView!==name;
  if(updateHash&&globalThis.history?.replaceState){
    const url=new URL(globalThis.location.href);url.hash=name==='fleet'?'':name;globalThis.history.replaceState(null,'',url);
  }
  if(focus)document.querySelector(`[data-workspace-tab="${name}"]`)?.focus({preventScroll:true});
  document.dispatchEvent(new CustomEvent('workspace:activated',{detail:name}));
  return name;
}
function setupWorkspaceTabs(){
  const list=document.querySelector('.workspace-tabs');
  activateWorkspaceTab(globalThis.location?.hash?.slice(1));
  list.addEventListener('click',event=>{const button=event.target.closest('[data-workspace-tab]');if(button)activateWorkspaceTab(button.dataset.workspaceTab,{updateHash:true});});
  list.addEventListener('keydown',event=>{
    const buttons=[...list.querySelectorAll('[data-workspace-tab]:not([hidden])')];
    const current=buttons.indexOf(event.target.closest('[data-workspace-tab]'));if(current<0)return;
    const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:event.key==='ArrowRight'||event.key==='ArrowDown'?(current+1)%buttons.length:event.key==='ArrowLeft'||event.key==='ArrowUp'?(current+buttons.length-1)%buttons.length:null;
    if(next===null)return;event.preventDefault();activateWorkspaceTab(buttons[next].dataset.workspaceTab,{focus:true,updateHash:true});
  });
  globalThis.addEventListener?.('hashchange',()=>activateWorkspaceTab(globalThis.location.hash.slice(1)));
}
poll();
$('lan-sharing-toggle')?.addEventListener('click',()=>void toggleLanSharing());
$('dashboard-lan-toggle')?.addEventListener('click',()=>void toggleDashboardLan());
for(const id of ['lan-sharing-url','lan-sharing-key','lan-sharing-ip','lan-sharing-pi-command','dashboard-lan-url'])$(id)?.addEventListener('click',event=>event.currentTarget.select());
new MutationObserver(()=>{void loadLanSharing();void loadDashboardLan();void loadTesting();}).observe($('view-settings'),{attributes:true,attributeFilter:['hidden']});
document.addEventListener('visibilitychange',()=>{void loadLanSharing();void loadDashboardLan();void loadTesting();});
void loadLanSharing();void loadDashboardLan();setInterval(()=>{if(!document.hidden){void loadLanSharing();void loadDashboardLan();}},5000);
$('testing-toggle')?.addEventListener('click',()=>void toggleTesting());
$('testing-url')?.addEventListener('click',event=>event.currentTarget.select());
$('testing-copy')?.addEventListener('click',async()=>{
  const field=$('testing-url'),result=$('testing-copy-result');
  try{await navigator.clipboard.writeText(field.value);result.textContent='Copied';}
  catch{field.focus();field.select();result.textContent='URL selected — press Ctrl+C or ⌘C to copy';}
});
void loadTesting();setInterval(()=>{if(!document.hidden)void loadTesting();},2000);
setupWorkspaceTabs();
$('request-filter').addEventListener('change',()=>{requestFilter=$('request-filter').value;renderRequests(requestEvents);});
function openServerSettings({focus=false}={}){activateWorkspaceTab('settings',{updateHash:true});const panel=$('worker-management');panel.scrollIntoView({behavior:'smooth',block:'start'});if(focus)panel.querySelector('input[name="id"]')?.focus({preventScroll:true});}
$('devices').addEventListener('click',event=>{if(!event.target.closest('[data-add-first]'))return;openServerSettings({focus:true});});
$('fleet-speed-window').addEventListener('change',()=>{const value=$('fleet-speed-window').value;if(!fleetSpeedWindows.has(value))return;fleetSpeedWindow=value;try{globalThis.localStorage?.setItem('dsg-fleet-speed-window-v1',value);}catch{/* Selection still works for this page. */}renderFleetSpeed(requestHistoryState);});
let cacheCostBusy=false;
$('cache-cost-form').addEventListener('submit',async event=>{
  event.preventDefault();if(cacheCostBusy)return;cacheCostBusy=true;
  const form=event.currentTarget,button=form.querySelector('button');button.disabled=true;
  const params=new URLSearchParams(new FormData(form));$('cache-cost-result').textContent='Reading measured component costs…';
  try{const r=await fetch('/api/cache-cost?'+params,{signal:AbortSignal.timeout(5000)}),data=await r.json();if(!r.ok)throw new Error(data.error||'Cost evidence unavailable');$('cache-cost-result').textContent=cacheCostText(data);}
  catch(e){$('cache-cost-result').textContent=e.message;}
  finally{button.disabled=false;cacheCostBusy=false;}
});
void loadRequestHistory();setInterval(()=>{if(!document.hidden&&(!$('view-fleet').hidden||!$('view-analytics').hidden))void loadRequestHistory();},10000);
function renderRecovery(state) {
  recoveryState=state;
  $('recovery-status').textContent=!state?.configured?'Not configured. Endpoint registration alone grants no restart authority.':`${state.automatic?'Automatic recovery ON · GG + known-fatal watcher':'Automatic recovery OFF · operator recovery available'} · verified profile hand-back ${state.profile_handback_automatic?'ON':'OFF'}`;
  $('recovery-toggle').textContent=state?.automatic?'Disable automatic recovery':'Enable automatic recovery';
  $('recovery-toggle').disabled=!state?.configured||workerBusy;
  $('recovery-handback-toggle').textContent=state?.profile_handback_automatic?'Disable verified profile hand-back':'Enable verified profile hand-back';
  $('recovery-handback-toggle').disabled=!state?.configured||workerBusy;
  $('recovery-workers').innerHTML=(state?.workers||[]).map(w=>`<p><strong>${esc(w.worker_id)}</strong> · ${esc(w.state)} · ${esc(w.eligible?(w.profile_handback?.candidate?'verified hand-back eligible':'recovery eligible'):recoveryReasonDetail(w.reason))}${w.profile_handback?.adopted?' · adopted profile active':''} <button type="button" class="button" data-recover="${esc(w.worker_id)}" ${!w.eligible||workerBusy?'disabled':''}>${w.profile_handback?.candidate?'Verify hand-back':'Recover'}</button>${recoveryRecheckable(w.last_action)?` <button type="button" class="button" data-recheck="${esc(w.last_action.id)}" ${workerBusy?'disabled':''}>Recheck only</button>`:''}</p>`).join('');
  // Plain text receipts, not another auto-collapsing disclosure panel.
  $('recovery-actions').replaceChildren(...(state?.operations||[]).slice(0,8).map(op=>{
    const p=document.createElement('p');p.textContent=`${clock(op.updated_at)} · ${op.worker_id} · ${op.actor}${recoveryIssuanceText(op)} · ${op.state.replaceAll('_',' ')}${op.error?` · ${op.error.replaceAll('_',' ')}`:''}${op.proof?` · ${op.proof.samples.map(s=>`${s.label}: ${s.cached_tokens}/${s.prompt_tokens} cached`).join(' · ')}`:''} · ${op.id}`;return p;
  }));
}
$('recovery-toggle').addEventListener('click',()=>{
  if(!recoveryState?.configured)return;
  if(!recoveryState.automatic&&!window.confirm('Allow GG and the known-fatal watcher to restart registered model services after identity and fault checks? RAM-resident caches are lost; server settings and disk caches are preserved.'))return;
  void workerAction('recovery-policy',{enabled:!recoveryState.automatic});
});
$('recovery-handback-toggle').addEventListener('click',()=>{
  if(!recoveryState?.configured)return;
  if(!recoveryState.profile_handback_automatic&&!window.confirm('Enable verified profile hand-back? With automatic recovery also on, Star Gate may adopt a stable changed profile on the same enrolled machine/service after all fixed ownership, fatal/replacement and verification gates pass. Pauses and agent holds still win.'))return;
  void workerAction('recovery-handback-policy',{enabled:!recoveryState.profile_handback_automatic});
});
$('recovery-workers').addEventListener('click',event=>{
  const recheck=event.target.closest('button[data-recheck]');if(recheck&&!recheck.disabled){void workerAction('recovery-recheck',{action_id:recheck.dataset.recheck});return;}
  const button=event.target.closest('button[data-recover]');if(!button||button.disabled)return;
  const worker=recoveryState?.workers.find(w=>w.worker_id===button.dataset.recover);
  if(worker?.eligible)void workerAction('recover',{worker_id:worker.worker_id,evidence_id:worker.evidence_id,action_id:crypto.randomUUID()});
});

async function powerAction(worker,action){
  if(!csrfToken||!workerControlsReady||workerUiStale){workerMessage('Live worker controls are unavailable; try again once connected.',true);return;}
  if(action==='stop'&&!window.confirm(`Stop ${worker} through its enrolled script?\n\nRefusals apply for active gateway or direct work and for the last healthy LLM. Stopping a Spark pair stops both machines of that pair, including any other model serving there. Shutdown is verified before the card reports Stopped.`))return;
  fleetPowerBusy.add(worker);
  if(lastDevicesSpec)renderDevices(lastDevicesSpec.devices,lastDevicesSpec.workers,Date.now(),workerUiStale,lastDevicesSpec.scales,workerControlsVisible);
  const actionId=crypto.randomUUID();
  try{
    const headers={'content-type':'application/json','x-dsg-csrf':csrfToken};
    if(action!=='status'){
      const check=await fetch('/api/workers/power',{method:'POST',headers,body:JSON.stringify({worker,power_action:action,action_id:actionId,mode:'check'}),signal:AbortSignal.timeout(30000)});
      const checkBody=await check.json().catch(()=>({}));
      if(!check.ok)throw new Error(checkBody.error||'Power preflight failed');
    }
    const run=await fetch('/api/workers/power',{method:'POST',headers,body:JSON.stringify({worker,power_action:action,action_id:actionId}),signal:AbortSignal.timeout(30000)});
    const runBody=await run.json().catch(()=>({}));
    if(!run.ok)throw new Error(runBody.error||'Power action failed');
    workerMessage(`${worker}: ${action} accepted; the card shows verified progress.`,false);
  }catch(e){workerMessage(`${worker} ${action}: ${e.message}`,true);}
  finally{
    fleetPowerBusy.delete(worker);
    if(lastDevicesSpec)renderDevices(lastDevicesSpec.devices,lastDevicesSpec.workers,Date.now(),workerUiStale,lastDevicesSpec.scales,workerControlsVisible);
  }
}

// Kept outside the polling card DOM so evidence remains readable and does not
// expand the machine card. Native dialog supplies keyboard/Escape behavior.
const performanceDialog=document.createElement('dialog');
performanceDialog.className='performance-dialog';
performanceDialog.setAttribute('aria-labelledby','performance-evidence-title');
performanceDialog.setAttribute('aria-describedby','performance-evidence-detail');
performanceDialog.innerHTML='<form method="dialog"><button class="button" aria-label="Close performance evidence">Close</button></form><h2 id="performance-evidence-title"></h2><p id="performance-evidence-detail"></p><div class="hardware-evidence-plots"></div>';
let performanceDialogTarget=null;
performanceDialog.addEventListener('close',()=>{
  if(performanceDialogTarget?.id){$(performanceDialogTarget.id)?.focus({preventScroll:true});return;}
  const card=[...document.querySelectorAll('.device')].find(el=>el.dataset.workerId===performanceDialogTarget?.worker);
  const source=performanceDialogTarget?.service?card?.querySelector(`[data-service-id="${CSS.escape(performanceDialogTarget.service)}"]`):card;
  source?.querySelector(`[data-light="${performanceDialogTarget?.kind}"]`)?.focus({preventScroll:true});
});
document.body.append(performanceDialog);

const machineHistoryDialog=document.createElement('dialog');
machineHistoryDialog.className='performance-dialog machine-history-dialog';
machineHistoryDialog.setAttribute('aria-labelledby','machine-history-title');
machineHistoryDialog.setAttribute('aria-describedby','machine-history-status');
machineHistoryDialog.innerHTML='<form method="dialog"><button class="button" aria-label="Close temperature history">Close</button></form><h2 id="machine-history-title">Temperature history</h2><p id="machine-history-status" class="machine-history-status"></p><div class="machine-history-controls" role="group" aria-label="History window"><button type="button" class="button" data-history-hours="1" aria-pressed="false">1 hour</button><button type="button" class="button" data-history-hours="6" aria-pressed="false">6 hours</button><button type="button" class="button" data-history-hours="24" aria-pressed="true">24 hours</button></div><div class="machine-history-plots"></div>';
let machineHistoryTarget=null,machineHistoryHours=24,machineHistoryRequest=0;
const machineHistoryButtons=()=>[...machineHistoryDialog.querySelectorAll('[data-history-hours]')];
const setMachineHistoryHours=hours=>{machineHistoryHours=hours;for(const button of machineHistoryButtons())button.setAttribute('aria-pressed',String(Number(button.dataset.historyHours)===hours));};
async function loadMachineHistory(){
  const target=machineHistoryTarget;if(!target)return;
  const request=++machineHistoryRequest,status=machineHistoryDialog.querySelector('#machine-history-status'),plots=machineHistoryDialog.querySelector('.machine-history-plots');
  status.textContent=`Loading ${machineHistoryHours}-hour history…`;plots.innerHTML='';
  try{
    const response=await fetch(`/api/hardware/${encodeURIComponent(target.id)}/temperature?hours=${machineHistoryHours}`,{headers:{accept:'application/json'}});
    const body=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(body.error||`History request failed (${response.status})`);
    if(body.node!==target.id)throw new Error('History response did not match this machine');
    if(request!==machineHistoryRequest)return;
    status.textContent='';plots.innerHTML=machineHistoryMarkup(body,Date.now());
  }catch(error){
    if(request!==machineHistoryRequest)return;
    status.textContent=`History unavailable: ${error.message}`;
  }
}
function openMachineHistory(button){
  machineHistoryTarget={button,id:button.dataset.machineHistory,label:button.dataset.machineLabel||button.dataset.machineHistory};
  machineHistoryDialog.querySelector('h2').textContent=`${machineHistoryTarget.label} · temperature history`;
  setMachineHistoryHours(24);
  machineHistoryDialog.showModal();
  void loadMachineHistory();
}
machineHistoryDialog.addEventListener('close',()=>{machineHistoryTarget?.button?.focus({preventScroll:true});});
machineHistoryDialog.addEventListener('click',event=>{const button=event.target.closest?.('[data-history-hours]');if(!button)return;setMachineHistoryHours(Number(button.dataset.historyHours));void loadMachineHistory();});
document.body.append(machineHistoryDialog);

const ringMediaDialog=document.createElement('dialog');
ringMediaDialog.className='performance-dialog ring-media-dialog';
ringMediaDialog.setAttribute('aria-labelledby','ring-media-title');
ringMediaDialog.setAttribute('aria-describedby','ring-media-status');
ringMediaDialog.innerHTML='<form method="dialog"><button class="button" aria-label="Close media ring dialog">Close</button></form><h2 id="ring-media-title">Use a ring for media</h2><p id="ring-media-status" class="ring-media-status"></p><div class="ring-media-engines" role="group" aria-label="Media model"></div><div class="ring-media-result"></div><div class="ring-media-actions"><button type="button" class="button" id="ring-media-acquire" hidden>Enter Media Mode</button><button type="button" class="button" id="ring-media-release" hidden>Reclaim for LLM</button><button type="button" class="button" id="ring-media-open-studio" hidden>Open Video Studio</button><button type="button" class="button" id="ring-media-preview" disabled>Preview switch</button><span class="muted" id="ring-media-note">Plan only. No ring is drained, stopped or switched here.</span></div>';
let ringMediaTarget=null,ringMediaRing=null,ringMediaStudio=null,ringMediaEngine=null,ringMediaRequest=0,ringMediaBusy=false;
const ringMediaEngines=()=>ringMediaRing?.media?.engines??[];
const setRingMediaEngine=id=>{ringMediaEngine=id;for(const button of ringMediaDialog.querySelectorAll('[data-ring-media-engine]'))button.setAttribute('aria-pressed',String(button.dataset.ringMediaEngine===id));const preview=ringMediaDialog.querySelector('#ring-media-preview');if(preview)preview.disabled=!id||ringMediaBusy;};
function renderRingMediaDialog(){
  const status=ringMediaDialog.querySelector('#ring-media-status'),engines=ringMediaDialog.querySelector('.ring-media-engines'),result=ringMediaDialog.querySelector('.ring-media-result');
  const acquireBtn=ringMediaDialog.querySelector('#ring-media-acquire'),releaseBtn=ringMediaDialog.querySelector('#ring-media-release'),openBtn=ringMediaDialog.querySelector('#ring-media-open-studio'),noteEl=ringMediaDialog.querySelector('#ring-media-note');
  acquireBtn.hidden=true;releaseBtn.hidden=true;openBtn.hidden=true;
  noteEl.textContent='Plan only. No ring is drained, stopped or switched here.';
  if(!ringMediaRing){status.textContent='This ring is not in the ring media catalog.';engines.replaceChildren();result.replaceChildren();return;}
  const studioMatches=Boolean(ringMediaStudio&&ringMediaStudio.ring_id===ringMediaRing.id);
  const studioElsewhere=Boolean(ringMediaStudio&&ringMediaStudio.ring_id&&ringMediaStudio.ring_id!==ringMediaRing.id);
  const studioMode=studioMatches?(ringMediaStudio.mode??'llm'):null;
  const videoLanesTotal=Number.isSafeInteger(ringMediaStudio?.video_lanes_total)?ringMediaStudio.video_lanes_total:2;
  const videoLanesBusy=Number.isSafeInteger(ringMediaStudio?.video_lanes_busy)?ringMediaStudio.video_lanes_busy:0;
  status.textContent=studioMatches
    ?`${ringMediaRing.label} · ${studioMode==='media'?'Media Mode (warm)':studioMode==='entering'?'Switching to Media Mode…':studioMode==='reclaiming'?'Reclaiming to LLM…':'LLM Mode (Studio ready)'} · head ${ringMediaRing.head??'unknown'}.`
    :`${ringMediaRing.label} · ${ringMediaRing.mode} · head ${ringMediaRing.head??'unknown'}.`;
  engines.replaceChildren(...ringMediaEngines().map(engine=>{
    const button=document.createElement('button');button.type='button';button.className='ring-media-engine';button.dataset.ringMediaEngine=engine.id;button.setAttribute('aria-pressed',String(engine.id===ringMediaEngine));
    const enrolledInStudio=studioMatches&&(engine.id==='h3'||engine.id==='ace-step');
    button.title=enrolledInStudio?(engine.id==='h3'?`${videoLanesTotal} parallel MiniMax H3 video lanes on ${ringMediaRing.label}`:`Classic ACE-Step 1.5 XL SFT + 5Hz-lm-4B music lane on ${ringMediaRing.label}`):(engine.reason??'');
    const strong=document.createElement('strong');strong.textContent=engine.label;
    const kind=document.createElement('span');kind.textContent=enrolledInStudio?(engine.id==='h3'?`${engine.kind} · ${videoLanesTotal} lanes`:`${engine.kind} · XL SFT`):engine.kind;
    const small=document.createElement('small');small.textContent=enrolledInStudio?(studioMode==='media'?'Warm & ready':'Enrolled in Studio'):(engine.configured?'Configured':'Not configured');
    button.append(strong,kind,small);return button;
  }));
  result.replaceChildren();
  if(studioMatches){
    openBtn.hidden=false;
    noteEl.textContent='Managed by Star Gate Media Studio (auto-reclaims after idle timeout or peer LLM queue pressure).';
    if(studioMode==='media'){
      releaseBtn.hidden=false;
      releaseBtn.disabled=ringMediaBusy||Boolean(ringMediaStudio.video_busy||ringMediaStudio.music_busy);
      const idleMin=Number.isFinite(ringMediaStudio.lease?.idle_remaining_s)?` · auto-reclaim in ${Math.ceil(ringMediaStudio.lease.idle_remaining_s/60)}m`:'';
      result.append(Object.assign(document.createElement('p'),{textContent:`Media Mode is warm on ${ringMediaRing.label}: ${videoLanesBusy}/${videoLanesTotal} MiniMax H3 video lanes busy · ${ringMediaStudio.music_busy?'ACE-Step rendering':'ACE-Step ready'}${idleMin}.`}));
    }else if(studioMode==='entering'||studioMode==='reclaiming'){
      result.append(Object.assign(document.createElement('p'),{textContent:ringMediaStudio.detail||`Transition in progress (${studioMode})…`}));
    }else{
      acquireBtn.hidden=false;
      const canEnter=ringMediaStudio.can_enter?.ok!==false;
      acquireBtn.disabled=ringMediaBusy||!canEnter;
      if(!canEnter){
        result.append(Object.assign(document.createElement('p'),{className:'media-ring-blocker',textContent:ringMediaStudio.can_enter?.reason||'Media Mode lease is currently blocked.'}));
      }else{
        result.append(Object.assign(document.createElement('p'),{textContent:`Studio 3-Spark Media Rack ready: ${videoLanesTotal}× MiniMax H3 parallel video lanes + 1× Classic ACE-Step 1.5 XL SFT music lane. Leasing drains ${ringMediaRing.label} safely while your primary TP4 ring keeps serving LLMs.`}));
      }
    }
  }else if(studioElsewhere){
    openBtn.hidden=false;
    noteEl.textContent=`Media Studio leases ${ringMediaStudio.ring_id}; this ring stays dedicated to LLM serving.`;
    result.append(Object.assign(document.createElement('p'),{textContent:`${ringMediaRing.label} is your primary LLM ring and stays online serving PoolModel. Use Ring 1 (${ringMediaStudio.ring_id}) or open Video Studio for 2× MiniMax H3 + ACE-Step 1.5 XL SFT media sessions.`}));
  }else{
    const blockers=ringMediaRing.media?.switch_blockers??[];
    if(blockers.length){const list=document.createElement('ul');list.className='ring-media-blockers';for(const text of blockers.slice(0,4)){const item=document.createElement('li');item.textContent=text;list.append(item);}result.append(list);}
    else result.append(Object.assign(document.createElement('p'),{textContent:'This ring is ready to plan a media switch. The executor is still plan-only.'}));
  }
  setRingMediaEngine(ringMediaEngines().find(engine=>engine.configured)?.id??ringMediaEngines()[0]?.id??null);
}
async function openRingMedia(button){
  ringMediaTarget={button,id:button.dataset.ringMedia,label:button.dataset.ringMediaLabel||button.dataset.ringMedia};
  ringMediaRing=null;ringMediaStudio=null;ringMediaEngine=null;ringMediaRequest++;
  ringMediaDialog.querySelector('h2').textContent=`${ringMediaTarget.label} · media`;
  ringMediaDialog.querySelector('#ring-media-status').textContent='Reading media status…';
  ringMediaDialog.querySelector('.ring-media-engines').replaceChildren();
  ringMediaDialog.querySelector('.ring-media-result').replaceChildren();
  ringMediaDialog.querySelector('#ring-media-preview').disabled=true;
  ringMediaDialog.querySelector('#ring-media-acquire').hidden=true;
  ringMediaDialog.querySelector('#ring-media-release').hidden=true;
  ringMediaDialog.querySelector('#ring-media-open-studio').hidden=true;
  ringMediaDialog.showModal();
  const request=ringMediaRequest;
  try{
    const [mediaRes,studioRes]=await Promise.all([
      fetch('/api/media',{headers:{accept:'application/json'}}),
      fetch('/api/studio/session',{headers:{accept:'application/json'},cache:'no-store'}).catch(()=>null),
    ]);
    const body=await mediaRes.json().catch(()=>({}));
    if(!mediaRes.ok)throw new Error(body.error||`Media status failed (${mediaRes.status})`);
    const studioBody=studioRes&&studioRes.ok?await studioRes.json().catch(()=>null):null;
    if(request!==ringMediaRequest)return;
    ringMediaRing=body.ring_media?.rings?.find(ring=>ring.id===ringMediaTarget.id)??null;
    ringMediaStudio=studioBody&&typeof studioBody==='object'&&typeof studioBody.ring_id==='string'?studioBody:null;
    renderRingMediaDialog();
  }catch(error){if(request===ringMediaRequest)ringMediaDialog.querySelector('#ring-media-status').textContent=`Media status unavailable: ${error.message}`;}
}
async function actRingMediaStudio(action){
  if(ringMediaBusy||!ringMediaTarget)return;
  ringMediaBusy=true;
  const result=ringMediaDialog.querySelector('.ring-media-result');
  renderRingMediaDialog();
  result.replaceChildren(Object.assign(document.createElement('p'),{textContent:action==='acquire'?'Draining Ring 1 and starting 2× H3 + ACE-Step 1.5 XL SFT…':'Reclaiming Ring 1 back to spark-ds41f LLM service…'}));
  try{
    const route=action==='acquire'?'/api/studio/session/acquire':'/api/studio/session/release';
    const payload=action==='acquire'?{owner:'dashboard',reason:'rings_dialog',idle_timeout_min:20}:{reason:'rings_dialog_release'};
    const response=await fetch(route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
    const next=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(next.error||`Studio action failed (${response.status})`);
    ringMediaStudio=next;
    renderRingMediaDialog();
  }catch(error){
    ringMediaBusy=false;
    renderRingMediaDialog();
    result.replaceChildren(Object.assign(document.createElement('p'),{className:'media-ring-blocker',textContent:error.message}));
    return;
  }
  ringMediaBusy=false;
  renderRingMediaDialog();
}
async function previewRingMedia(){
  if(!ringMediaTarget||!ringMediaEngine)return;
  const button=ringMediaDialog.querySelector('#ring-media-preview'),result=ringMediaDialog.querySelector('.ring-media-result');
  button.disabled=true;result.replaceChildren(Object.assign(document.createElement('p'),{textContent:'Building the plan…'}));
  try{
    const response=await fetch(`/api/rings/${encodeURIComponent(ringMediaTarget.id)}/media-plan?engine=${encodeURIComponent(ringMediaEngine)}`,{headers:{accept:'application/json'}}),plan=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(plan.error||`Plan failed (${response.status})`);
    result.replaceChildren();
    const title=document.createElement('p');title.textContent=plan.ok?'Plan ready. Nothing has been switched.':'Plan blocked. Nothing has been switched.';result.append(title);
    if(Array.isArray(plan.guards)&&plan.guards.some(guard=>!guard.ok)){const list=document.createElement('ul');list.className='ring-media-blockers';for(const guard of plan.guards.filter(row=>!row.ok)){const item=document.createElement('li');item.textContent=`${guard.id}: ${guard.detail}`;list.append(item);}result.append(list);}
    if(Array.isArray(plan.phases)&&plan.phases.length){const list=document.createElement('ol');list.className='ring-media-phases';for(const phase of plan.phases){const item=document.createElement('li');item.textContent=`${phase.phase}: ${phase.detail}`;list.append(item);}result.append(list);}
    if(plan.ok){const note=document.createElement('p');note.className='muted';note.textContent='The executor is not connected, so this dialog cannot switch the ring.';result.append(note);}
  }catch(error){result.replaceChildren(Object.assign(document.createElement('p'),{className:'media-ring-blocker',textContent:`Plan unavailable: ${error.message}`}));}
  finally{button.disabled=!ringMediaEngine;}
}
ringMediaDialog.addEventListener('close',()=>{ringMediaTarget?.button?.focus({preventScroll:true});});
ringMediaDialog.addEventListener('click',event=>{
  const engine=event.target.closest?.('[data-ring-media-engine]');if(engine){setRingMediaEngine(engine.dataset.ringMediaEngine);return;}
  if(event.target.closest?.('#ring-media-acquire')){void actRingMediaStudio('acquire');return;}
  if(event.target.closest?.('#ring-media-release')){void actRingMediaStudio('release');return;}
  if(event.target.closest?.('#ring-media-open-studio')){ringMediaDialog.close();activateWorkspaceTab('video',{focus:true,updateHash:true});return;}
  if(event.target.closest?.('#ring-media-preview'))void previewRingMedia();
});
document.body.append(ringMediaDialog);

async function clockCapAction(form,reset){
  const ring=form.dataset.clockRing,worker=form.dataset.worker,ringLabel=form.dataset.ringLabel||ring;
  const machineCount=Number(form.dataset.machineCount);
  const result=form.querySelector('.clock-ring-result, .machine-cap-result'),input=form.elements.cap_mhz,buttons=[...form.querySelectorAll('button')];
  result.classList.remove('error');
  if(!csrfToken||!workerControlsReady||workerUiStale){result.classList.add('error');result.textContent='Operator controls are unavailable; wait for live worker state.';return;}
  let cap=null;
  if(!reset){
    cap=Number(input.value);const min=Number(input.min),max=Number(input.max);
    if(!Number.isSafeInteger(cap)||cap<min||cap>max){result.classList.add('error');result.textContent=`Enter a whole ${fmtWhole(min)}–${fmtWhole(max)} MHz cap.`;input.focus();return;}
    if(ring){
      if(!window.confirm(`Set the GPU clock ceiling on all ${machineCount} machines in ${ringLabel} to ${cap} MHz?\n\nThis is host-global, applies to the whole ring at once, is lost on reboot or driver reload, and NVIDIA exposes no readback. No drain or pause is performed; running work stays where it is. Star Gate records its own echo-confirmed intent per machine.`))return;
    }else if(!window.confirm(`Set the GPU clock ceiling on ${worker} to ${cap} MHz?\n\nThis is host-global, applies immediately, is lost on reboot or driver reload, and NVIDIA exposes no readback. Star Gate records its own echo-confirmed intent.`))return;
  }else if(ring){
    if(!window.confirm(`Clear the GPU clock ceiling on all ${machineCount} machines in ${ringLabel}?\n\nThis runs -rgc and also clears a cap set outside Star Gate. A wedged low-clock state may need a physical power drain, not a reboot.`))return;
  }else if(!window.confirm(`Clear the GPU clock ceiling on ${worker}?\n\nThis runs -rgc and also clears a cap set outside Star Gate. A wedged low-clock state may need a physical power drain, not a reboot.`))return;
  buttons.forEach(button=>{button.disabled=true;});
  result.textContent='Applying…';
  try{
    const payload=ring?{ring,cap_mhz:cap}:{worker,cap_mhz:cap};
    const response=await fetch('/api/hardware/clock-cap',{method:'POST',headers:{'content-type':'application/json','x-dsg-csrf':csrfToken},body:JSON.stringify(payload),signal:AbortSignal.timeout(25000)});
    const value=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(value.error||'Clock change failed');
    result.classList.toggle('error',value.ok!==true);
    if(ring){
      const results=Array.isArray(value.results)?value.results:[];
      const changed=results.filter(row=>['applied','reset'].includes(row.state));
      const failed=results.filter(row=>!['applied','reset'].includes(row.state));
      const text=value.ok===true
        ?(cap===null?`Cleared on all ${changed.length} machines; driver acknowledged each reset.`:`Applied ${fmtWhole(cap)} MHz on all ${changed.length} machines; driver echo confirmed on each.`)
        :value.state==='failed'
          ?`Not applied on any of ${results.length} machines. ${failed.map(row=>`${machineLabel(row.worker)}: ${String(row.reason??row.error??row.state).replaceAll('_',' ')}`).join(' · ')}.`
          :`Partial: ${changed.length} of ${results.length} machines changed. ${failed.map(row=>`${machineLabel(row.worker)}: ${String(row.reason??row.error??row.state).replaceAll('_',' ')}`).join(' · ')}. Review each machine before retrying.`;
      result.textContent=text;workerMessage(text,value.ok!==true);
    }else{
      const receipt=value.receipt??{};
      result.textContent=receipt.state==='applied'?`Applied ${fmtWhole(receipt.applied_cap_mhz)} MHz; driver echo confirmed.`
        :receipt.state==='reset'?'Cap cleared; driver acknowledged the reset.'
        :`Not applied (${receipt.state??'unknown'}${receipt.reason?` · ${String(receipt.reason).replaceAll('_',' ')}`:''}).`;
    }
    lastClockPanelSignature=null;
  }catch(error){result.classList.add('error');result.textContent=error.message;workerMessage(error.message,true);}
  finally{buttons.forEach(button=>{button.disabled=false;});}
}
document.addEventListener('submit',event=>{
  const form=event.target.closest?.('form.clock-ring-form, form.machine-cap');if(!form)return;
  event.preventDefault();void clockCapAction(form,false);
});

document.addEventListener('click',event=>{
  const resetClock=event.target.closest?.('[data-clock-ring-reset], [data-clock-reset]');if(resetClock&&!resetClock.disabled){const form=resetClock.closest('form.clock-ring-form, form.machine-cap');if(form){event.preventDefault();void clockCapAction(form,true);return;}}
  const powerButton=event.target.closest?.('[data-power-action]');if(powerButton&&!powerButton.disabled){void powerAction(powerButton.dataset.powerWorker,powerButton.dataset.powerAction);return;}
  const ringMediaButton=event.target.closest?.('[data-ring-media]');if(ringMediaButton){void openRingMedia(ringMediaButton);return;}
  const machineButton=event.target.closest?.('[data-machine-history]');if(machineButton){void openMachineHistory(machineButton);return;}
  const button=event.target.closest?.('.performance-light, .temperature-reading, #fleet-speed-value');if(!button)return;
  performanceDialogTarget={id:button.id,worker:button.closest('.device')?.dataset.workerId,service:button.closest('.alternative-service')?.dataset.serviceId,kind:button.dataset.light};
  performanceDialog.querySelector('h2').textContent=button.dataset.lightTitle;
  performanceDialog.querySelector('p').textContent=button.dataset.lightDetail;
  performanceDialog.querySelector('.hardware-evidence-plots').innerHTML=button.dataset.lightChart??'';
  performanceDialog.showModal();
});

// Surface the existing SVG title on pointer hover and keyboard focus.
const timelineTooltip=document.createElement('div');
timelineTooltip.className='timeline-tooltip';timelineTooltip.id='timeline-tooltip';
timelineTooltip.setAttribute('role','tooltip');timelineTooltip.hidden=true;
document.body.append(timelineTooltip);
const timelineTarget=event=>event.target.closest?.('.timeline-segment, .prefill-evidence-marker');
const hideTimelineTooltip=()=>{timelineTooltip.hidden=true;};
function showTimelineTooltip(event){
  const segment=timelineTarget(event),title=segment?.querySelector('title')?.textContent;
  if(!title)return;
  timelineTooltip.textContent=title;timelineTooltip.hidden=false;
  const rect=segment.getBoundingClientRect(),tip=timelineTooltip.getBoundingClientRect();
  timelineTooltip.style.left=`${Math.max(8,Math.min(rect.left,innerWidth-tip.width-8))}px`;
  timelineTooltip.style.top=`${rect.bottom+tip.height+12<innerHeight?rect.bottom+8:Math.max(8,rect.top-tip.height-8)}px`;
}
$('devices').addEventListener('pointerover',showTimelineTooltip);
$('devices').addEventListener('focusin',showTimelineTooltip);
$('devices').addEventListener('pointerout',event=>{if(timelineTarget(event)&&!event.target.contains(event.relatedTarget))hideTimelineTooltip();});
$('devices').addEventListener('focusout',hideTimelineTooltip);
document.addEventListener('keydown',event=>{if(event.key==='Escape')hideTimelineTooltip();});
window.addEventListener('scroll',hideTimelineTooltip,true);
