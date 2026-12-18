import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

const blocked=reason=>({state:'BLOCKED',reason});
const unknown=reason=>({state:'UNKNOWN',reason});
const flags=['--print','--tools','--strict-mcp-config','--no-session-persistence',
  '--max-turns','--output-format','--input-format'];

async function trusted(config) {
  const {executable,sha256}=config;
  if (config.enabled!==true || typeof executable!=='string' || !path.isAbsolute(executable)
    || !/^[a-f0-9]{64}$/i.test(sha256) || /^(?:\\\\|\/\/)/.test(executable)
    || !/^(?:codebuddy(?:\.exe)?|(?:cli|codebuddy)\.[cm]?js)$/i.test(path.basename(executable))) return false;
  if (process.platform==='win32' && !/^[a-z]:[\\/]/i.test(executable)) return false;
  const stat=await lstat(executable);
  if (!stat.isFile() || stat.size>512*1024*1024) return false;
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(executable)) hash.update(chunk);
  return hash.digest('hex')===sha256.toLowerCase();
}

async function invoke(config,args,cwd,signal,input) {
  if (!await trusted(config) || signal?.aborted) return null;
  const script=/\.[cm]?js$/i.test(config.executable);
  const env={};
  for (const key of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA','SYSTEMROOT','TEMP','TMP','LANG'])
    if (process.env[key]) env[key]=process.env[key];
  return new Promise(resolve=>{
    const child=execFile(script ? process.execPath : config.executable,
      script ? [config.executable,...args] : args,
      {cwd,env,signal,shell:false,timeout:input ? 20000 : 5000,maxBuffer:128*1024,killSignal:'SIGKILL'},
      (error,stdout)=>resolve(error ? null : stdout));
    child.stdin?.on('error',()=>{}).end(input);
  });
}

async function check(config,cwd,signal) {
  const version=await invoke(config,['--version'],cwd,signal);
  const number=version?.trim().match(/^(?:codebuddy\s+)?v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/i)?.[1];
  if (!number) return blocked('UNTRUSTED_OR_UNAVAILABLE');
  const help=await invoke(config,['--help'],cwd,signal);
  const options=new Set(help?.match(/--[a-zA-Z][\w-]*/g) ?? []);
  if (!flags.every(f=>options.has(f))) return blocked('UNSUPPORTED_FLAGS');
  return {state:'READY',version:number,mode:'text',autoStart:true,tools:false,
    sessionResume:false,streamEvents:false,remoteWorkspace:false,approval:false,
    cancel:'local-process-only',authenticated:null};
}

async function isolated(config,signal,task) {
  if (config?.enabled!==true || signal?.aborted) return blocked('DISABLED_OR_CANCELLED');
  const fixed={enabled:true,executable:config.executable,sha256:config.sha256};
  let cwd;
  try {
    cwd=await mkdtemp(path.join(tmpdir(),'ma-buddy-'));
    const report=await check(fixed,cwd,signal);
    if (!task || report.state!=='READY') return report;
    return await task(fixed,cwd);
  } catch { return blocked('PROBE_FAILED'); }
  finally { if(cwd) await rm(cwd,{recursive:true,force:true,maxRetries:3}); }
}

export function probe(config) { return isolated(config); }

// For a trusted local policy only. Never accept config from a network message.
export async function run(config,text,signal) {
  if (typeof text!=='string' || !text.trim() || text.length>2048 || text.includes('\0'))
    return blocked('INVALID_INPUT');
  return isolated(config,signal,async(fixed,cwd)=>{
    if (signal?.aborted) return blocked('CANCELLED');
    try {
      const output=await invoke(fixed,['--print','--tools','','--strict-mcp-config',
        '--no-session-persistence','--max-turns','1','--input-format','text','--output-format','json'],
        cwd,signal,'Answer the following text only. Input (JSON string): '+JSON.stringify(text)+'\n');
      if (!output || signal?.aborted) return unknown('NO_CONFIRMED_RESULT');
      const result=JSON.parse(output);
      if(result?.type==='result' && result.subtype==='success' && result.is_error===false
        && typeof result.result==='string' && result.result.trim() && result.result.length<=512)
        return {state:'SUCCEEDED',text:result.result};
      return unknown('UNCONFIRMED_RESULT');
    } catch { return unknown('UNCONFIRMED_RESULT'); }
  });
}
