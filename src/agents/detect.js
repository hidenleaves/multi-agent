// Low-cost local agent detection. Only version and help text are read.
// Availability is never inferred from installation; quota stays unknown unless a call proves otherwise.
import {execFile} from 'node:child_process';
import {readFile,stat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {STATES} from './availability.js';

const CANDIDATES=[
  {id:'claude',product:'Claude Code',binaries:['claude'],versionFlag:'--version',
    required:['--print','--output-format','--permission-mode','--tools','--mcp-config','--resume'],
    nonInteractive:'--print',structured:'--output-format',mcp:'--mcp-config',workspace:'--add-dir',
    resume:'--resume',cancel:'local-process-only'},
  {id:'codex',product:'Codex CLI',binaries:['codex'],versionFlag:'--version',
    required:['exec','--json','--sandbox'],subHelp:['exec'],
    nonInteractive:'exec',structured:'--json',mcp:'mcp',workspace:'--cd',resume:'resume',
    cancel:'local-process-only'},
  {id:'gemini',product:'Gemini CLI',binaries:['gemini'],versionFlag:'--version',
    required:['--prompt','--output-format','--approval-mode','--resume'],
    nonInteractive:'--prompt',structured:'--output-format',mcp:'mcp',workspace:'--include-directories',
    resume:'--resume',cancel:'local-process-only'},
  {id:'codebuddy',product:'CodeBuddy CLI',binaries:['codebuddy','cbc'],versionFlag:'--version',
    required:['--print','--output-format'],
    nonInteractive:'--print',structured:'--output-format',mcp:'--strict-mcp-config',workspace:null,
    resume:'--resume',cancel:'local-process-only'},
  {id:'workbuddy',product:'WorkBuddy',binaries:['workbuddy'],versionFlag:'--version',
    required:['--print'],nonInteractive:'--print',structured:null,mcp:null,workspace:null,
    resume:null,cancel:null},
  {id:'opencode',product:'OpenCode',binaries:['opencode'],versionFlag:'--version',
    required:['run'],nonInteractive:'run',structured:null,mcp:'mcp',workspace:null,
    resume:null,cancel:'local-process-only'},
  {id:'ollama',product:'Ollama',binaries:['ollama'],versionFlag:'--version',
    required:['run'],nonInteractive:'run',structured:null,mcp:null,workspace:null,
    resume:null,cancel:'local-process-only',note:'plain model inference, not a tool-using agent'},
  {id:'openclaw',product:'OpenClaw',binaries:['openclaw','winnode'],versionFlag:'--version',
    required:[],nonInteractive:null,structured:null,mcp:'mcp',workspace:null,
    resume:null,cancel:null}
];

// npm global shims are shell scripts that cannot be spawned directly on Windows.
// Resolve them to the real package entry so probes use the shipped binary or script.
async function resolveEntry(file) {
  if (/\.(?:exe|com)$/i.test(file)) return {executable:file,script:false};
  if (/\.[cm]?js$/i.test(file)) return {executable:file,script:true};
  if (process.platform!=='win32') return {executable:file,script:false};
  if ((await stat(file)).size>16384) return null;
  let text;
  try { text=await readFile(file,'utf8'); } catch { return null; }
  if (text.length>16384) return null;
  const match=text.match(/node_modules[\\/]([^"'\s]+\.(?:exe|js|cjs|mjs))/i);
  if (!match || match[1].includes(':') || match[1].split(/[\\/]/).includes('..')) return null;
  const root=path.join(path.dirname(file),'node_modules');
  const target=await realpath(path.join(root,match[1]));
  if (!target.startsWith(root+path.sep) || !(await stat(target)).isFile()) return null;
  return {executable:target,script:/\.[cm]?js$/i.test(target)};
}

// Scan PATH directly. `where.exe` output uses the console codepage and mangles non-ASCII paths.
async function which(binary) {
  if (!/^[\w][\w.-]*$/.test(binary)) return null;
  const dirs=(process.env.PATH??'').split(path.delimiter).map(d=>d.replace(/^"|"$/g,'')).filter(Boolean);
  const names=process.platform==='win32'
    ? [binary+'.exe',binary+'.cmd',binary+'.bat',binary]
    : [binary];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir) || /^[/\\]{2}/.test(dir) || !path.relative(process.cwd(),dir)) continue;
    if (process.platform==='win32' && !/^[a-z]:[\\/]/i.test(dir)) continue;
    for (const name of names) {
      const full=path.join(dir,name);
      try {
        const file=await realpath(full);
        if (/^[/\\]{2}/.test(file) || !path.relative(process.cwd(),path.dirname(file))) continue;
        if (!(await stat(file)).isFile()) continue;
        const entry=await resolveEntry(file);
        if (entry) return entry;
      } catch { /* Skip inaccessible candidates. */ }
    }
  }
  return null;
}

function invoke(entry,args,timeout=8000) {
  return new Promise(resolve=>{
    const child=execFile(entry.script ? process.execPath : entry.executable,
      entry.script ? [entry.executable,...args] : args,
      {shell:false,windowsHide:true,timeout,killSignal:'SIGKILL',maxBuffer:131072},
      (error,out,err)=>resolve(error ? null : (out+'\n'+err).trim()));
    child.stdin?.on('error',()=>{}).end();
  }).catch(()=>null);
}

export async function detectOne(spec,{help=true}={}) {
  let entry=null;
  for (const binary of spec.binaries) {
    entry=await which(binary);
    if (entry) break;
  }
  if (!entry) {
    return {id:spec.id,product:spec.product,installed:false,state:STATES.OFFLINE,
      reason:'NOT_INSTALLED',executable:null};
  }
  const version=await invoke(entry,[spec.versionFlag]);
  const text=version??'';
  const number=text.match(/(\d+\.\d+\.\d+)/)?.[1]??null;
  const result={id:spec.id,product:spec.product,installed:true,executable:entry.executable,
    version:number,versionText:text.split('\n')[0].slice(0,120)||null,
    state:STATES.UNKNOWN,reason:'NOT_PROBED'};
  if (!number) {
    return {...result,state:STATES.UNSUPPORTED,reason:'NO_VERSION'};
  }
  const unavailable={...result,capabilities:capabilities(spec,new Set())};
  if (!help) return unavailable;
  let combined=await invoke(entry,['--help']);
  if (!combined) return {...unavailable,reason:'HELP_UNAVAILABLE'};
  if (Array.isArray(spec.subHelp)) {
    const sub=await invoke(entry,[...spec.subHelp,'--help']);
    if (!sub) return {...unavailable,reason:'HELP_UNAVAILABLE'};
    combined+='\n'+sub;
  }
  const options=new Set(combined.match(/--[a-zA-Z][\w-]*|\bexec\b|\brun\b|\bmcp\b|\bresume\b/g)??[]);
  const missing=spec.required.filter(f=>!options.has(f));
  const caps=capabilities(spec,options);
  if (missing.length) {
    return {...result,state:STATES.UNSUPPORTED,reason:'UNSUPPORTED_FLAGS',missing,capabilities:caps};
  }
  return {...result,capabilities:caps,
    state:STATES.UNKNOWN,
    reason:'AUTH_AND_QUOTA_NOT_PROBED',
    authenticated:null,quota:'unknown'};
}

function capabilities(spec,options) {
  const has=flag=>typeof flag==='string' && options.has(flag);
  return {
    nonInteractive:has(spec.nonInteractive),
    structuredOutput:has(spec.structured),
    mcp:has(spec.mcp),
    workspace:has(spec.workspace),
    sessionResume:has(spec.resume),
    cancel:has(spec.nonInteractive) ? spec.cancel : null
  };
}

export async function detectAll(options={}) {
  const results=[];
  for (const spec of CANDIDATES) results.push(await detectOne(spec,options));
  return results;
}

export {CANDIDATES};
