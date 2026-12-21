import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdtemp,rm,lstat} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import * as buddy from './workbuddy.js';
import * as claudeAgent from '../agents/claude.js';
import {STATES} from '../agents/availability.js';
import {isolate} from './workspace.js';

const blocked={state:'BLOCKED'};
const unknown={state:'UNKNOWN'};

async function trustedCodex(cfg) {
  const file=cfg.executable;
  if (!path.isAbsolute(file) || !/^codex(?:\.exe)?$/i.test(path.basename(file)) ||
      /^[/\\]{2}/.test(file) || !(await lstat(file)).isFile()) return false;
  const h=createHash('sha256');
  for await (const part of createReadStream(file)) h.update(part);
  return h.digest('hex')===cfg.sha256;
}

// Fixed text exercises selected by the local owner. No remote file, command or model settings.
async function codex(cfg,text,signal) {
  if (!await trustedCodex(cfg) || signal.aborted) return blocked;
  const cwd=await mkdtemp(path.join(tmpdir(),'ma-codex-'));
  try {
    const args=['exec','--skip-git-repo-check','--json','--ephemeral','--ignore-user-config',
      '--sandbox','read-only','--disable','shell_tool','--disable','apps','--disable','multi_agent','-'];
    const {error,output,diagnostic}=await new Promise(resolve=>{
      const child=execFile(cfg.executable,args,{cwd,signal,timeout:90000,maxBuffer:524288,windowsHide:true,shell:false},
        (error,output,diagnostic)=>resolve({error,output,diagnostic}));
      child.stdin?.on('error',()=>{}).end('No tools. Only answer this exercise: '+text);
    });
    if (signal.aborted) return unknown;
    if (error) return {...unknown,availability:claudeAgent.classify(diagnostic+'\n'+output)};
    if (!output) return unknown;
    const records=output.trim().split('\n').map(x=>JSON.parse(x));
    if (records.at(-1)?.type!=='turn.completed' || records.some(x=>x.type==='turn.failed' ||
      x.item && !['reasoning','agent_message'].includes(x.item.type))) return unknown;
    const answer=records.findLast(x=>x.type==='item.completed' && x.item.type==='agent_message')?.item.text;
    return answer?.trim() && answer.length<=512 ? {state:'SUCCEEDED',text:answer.trim()} : unknown;
  } catch {return unknown;}
  finally {await rm(cwd,{recursive:true,force:true,maxRetries:3});}
}

// A workspace task is authorized by a local template. The coordinator only supplies the prompt
// text; the workspace, profile and budget never come from the network.
function resolveTask(cfg,text) {
  const templates=cfg.tasks;
  if (!Array.isArray(templates) || !templates.length) return null;
  const matches=templates.filter(t=>t && typeof t.prompt==='string' && t.prompt===text);
  if (matches.length!==1) return null;
  const template=matches[0];
  if (typeof template.workspace!=='string' || !path.isAbsolute(template.workspace)) return null;
  if (!['analyze','edit','build'].includes(template.profile??'analyze')) return null;
  return template;
}

export function summarize(result,base) {
  return JSON.stringify({changedFiles:result.changedFiles?.length??0,
    confirmedTests:result.testCommands?.length??0,toolCalls:result.toolCalls,base,
    trackedDiffSha256:result.diff ? createHash('sha256').update(result.diff).digest('hex') : null});
}

async function runClaude(cfg,assignment,call,job) {
  const template=resolveTask(cfg,assignment.text);
  if (!template || !cfg.workspaceId || cfg.workspaceId!==assignment.workspace ||
      assignment.skill!==cfg.skill || assignment.expires<=Date.now()) {
    await call('agent.complete',{job,key:'deny-'+job,text:'BLOCKED',ok:false});
    return blocked;
  }
  const stop=new AbortController();
  let timer;
  async function monitor() {
    try {
      const status=await call('agent.get_status',{job});
      if (status.state!=='running' || Date.now()>=assignment.expires) stop.abort();
      else if (!stop.signal.aborted) timer=setTimeout(monitor,1000);
    } catch {stop.abort();}
  }
  try {
    await call('agent.progress',{job,text:'Starting authorized workspace task',key:'start-'+job});
    await monitor();
    if (stop.signal.aborted) return unknown;
    let isolated;
    try { isolated=await isolate(cfg,template,job,stop.signal); }
    catch {
      if (stop.signal.aborted) return unknown;
      await call('agent.complete',{job,key:'deny-'+job,text:'BLOCKED',ok:false});
      return blocked;
    }
    let sequence=0;
    const result=await claudeAgent.execute({...cfg,allowedWorkspaces:[isolated.cwd]},{
      text:template.prompt,workspace:isolated.cwd,profile:template.profile??'analyze',
      budgetUsd:template.budgetUsd,timeoutMs:template.timeoutMs},stop.signal,
      event=>{
        if (event.type!=='tool' || stop.signal.aborted) return;
        if (sequence>=30) return;
        const detail='Workspace tool request '+(sequence+1);
        call('agent.progress',{job,text:detail,key:'tool-'+job+'-'+(sequence++)}).catch(()=>{});
      });
    if (stop.signal.aborted) return unknown;
    const ok=result.state==='SUCCEEDED';
    const receipt={job,key:'end-'+job,ok,text:ok ? summarize(result,isolated.base) : result.state};
    if (!ok && result.availability && result.availability!==STATES.UNKNOWN)
      receipt.availability=result.availability;
    const response=await call('agent.complete',receipt);
    return {job,state:response.state,availability:ok ? STATES.AVAILABLE : (result.availability??STATES.UNKNOWN),
      workspace:isolated.cwd,base:isolated.base,summary:result.text,reason:result.reason,
      sessionId:result.sessionId??null,changedFiles:result.changedFiles??[],
      testCommands:result.testCommands??[],costUsd:result.costUsd??null};
  } finally {
    stop.abort();
    clearTimeout(timer);
  }
}

export async function processOne(cfg,call) {
  if (!cfg || cfg.enabled!==true || !['codex','codebuddy','claude'].includes(cfg.kind)) return blocked;
  if (cfg.kind!=='claude' && (!Array.isArray(cfg.allowedTexts) || !cfg.allowedTexts.length))
    return blocked;
  if (cfg.kind==='codebuddy' && (await buddy.probe(cfg)).state!=='READY') return blocked;
  if (cfg.kind==='codex') {
    try { if (!await trustedCodex(cfg)) return blocked; } catch { return blocked; }
  }
  if (cfg.kind==='claude' && (await claudeAgent.probe(cfg)).state!=='READY') return blocked;
  const wait=cfg.waitSeconds??0;
  if (!Number.isInteger(wait) || wait<0 || wait>300) return blocked;
  const until=Date.now()+wait*1000;
  let assignment=await call('agent.claim',{});
  while (assignment.idle && Date.now()<until) {
    await sleep(1000);
    assignment=await call('agent.claim',{});
  }
  if (assignment.idle) return {state:'IDLE'};
  const {job,text,expires}=assignment;
  if (cfg.kind==='claude') return runClaude(cfg,assignment,call,job);
  if (!cfg.allowedTexts.includes(text) || assignment.skill!==cfg.skill || expires<=Date.now()) {
    await call('agent.complete',{job,key:'deny-'+job,text:'BLOCKED',ok:false});
    return blocked;
  }
  const stop=new AbortController();
  let timer;
  async function monitor() {
    try {
      const status=await call('agent.get_status',{job});
      if (status.state!=='running' || Date.now()>=expires) stop.abort();
      else if (!stop.signal.aborted) timer=setTimeout(monitor,1000);
    } catch {stop.abort();}
  }
  try {
    await call('agent.progress',{job,text:'Starting authorized text exercise',key:'start-'+job});
    await monitor();
    const run=cfg.kind==='codex'?codex:buddy.run;
    const result=await run(cfg,text,stop.signal);
    if (stop.signal.aborted) return unknown;
    const ok=result.state==='SUCCEEDED';
    const receipt={job,key:'end-'+job,ok,text:ok?result.text:result.state};
    if (!ok && result.availability && result.availability!==STATES.UNKNOWN)
      receipt.availability=result.availability;
    const response=await call('agent.complete',receipt);
    return {job,state:response.state};
  } finally {
    stop.abort();
    clearTimeout(timer);
  }
}
