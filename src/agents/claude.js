import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,realpath} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';

const run=promisify(execFile);

export const STATES=Object.freeze({
  AVAILABLE:'AVAILABLE', BUSY:'BUSY', AUTH_REQUIRED:'AUTH_REQUIRED',
  QUOTA_EXHAUSTED:'QUOTA_EXHAUSTED', RATE_LIMITED:'RATE_LIMITED', OFFLINE:'OFFLINE',
  UNSUPPORTED:'UNSUPPORTED', UNKNOWN:'UNKNOWN'
});

// Shell tool names differ per platform: Git Bash installs expose Bash, plain Windows exposes
// PowerShell. Unknown names in --tools are silently dropped by the CLI, so both are requested and
// the session init record decides which one was actually granted.
const SHELL_TOOLS=Object.freeze(['Bash','PowerShell']);

// Permission profiles. None of them bypasses Claude Code approval.
const PROFILES=Object.freeze({
  analyze:{tools:['Read','Grep','Glob'],permissionMode:undefined},
  edit:{tools:['Read','Grep','Glob','Edit','Write'],permissionMode:'acceptEdits'},
  build:{tools:['Read','Grep','Glob','Edit','Write',...SHELL_TOOLS],permissionMode:'acceptEdits'}
});

const REQUIRED_FLAGS=['--print','--output-format','--input-format','--permission-mode',
  '--permission-prompts','--allowedTools','--disallowedTools','--tools','--add-dir',
  '--strict-mcp-config','--mcp-config','--resume','--session-id','--max-budget-usd'];

const blocked=reason=>({state:'BLOCKED',reason});
const cancelled=reason=>({state:'CANCELLED',reason});
const unknown=reason=>({state:'UNKNOWN',reason});

function pinned(config) {
  const {executable,sha256}=config??{};
  if (config?.enabled!==true || typeof executable!=='string' || !path.isAbsolute(executable)
    || !/^[a-f0-9]{64}$/i.test(sha256??'') || /^(?:\\\\|\/\/)/.test(executable)
    || !/^(?:claude(?:\.exe)?|(?:cli|claude)\.[cm]?js)$/i.test(path.basename(executable))) return false;
  if (process.platform==='win32' && !/^[a-z]:[\\/]/i.test(executable)) return false;
  return true;
}

async function digest(file) {
  const stat=await lstat(file);
  if (!stat.isFile() || stat.size>1024*1024*1024) return null;
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function trusted(config) {
  if (!pinned(config)) return false;
  try { return (await digest(config.executable))===config.sha256.toLowerCase(); }
  catch { return false; }
}

function invoke(config,args,cwd,signal,input,timeout=20000) {
  const script=/\.[cm]?js$/i.test(config.executable);
  return new Promise(resolve=>{
    const child=spawn(script ? process.execPath : config.executable,
      script ? [config.executable,...args] : args,
      {cwd,signal,shell:false,windowsHide:true,env:process.env});
    let out='',size=0,failed=false;
    const stop=()=>{ failed=true; child.kill(); child.stdout.destroy(); child.stderr.destroy(); };
    const timer=setTimeout(stop,timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      size+=chunk.length;
      if(size>1048576) stop();
      else out+=chunk;
    });
    child.stderr.resume();
    child.on('error',()=>{ clearTimeout(timer); resolve(null); });
    child.on('close',code=>{ clearTimeout(timer); resolve(failed || code!==0 ? null : {code,out}); });
    child.stdin?.on('error',()=>{}).end(input??'');
  });
}

// Low-cost health check only: version and help text. Never sends a prompt.
export async function probe(config,{cwd}={}) {
  if (!await trusted(config)) return blocked('UNTRUSTED_EXECUTABLE');
  const dir=cwd??process.cwd();
  const version=await invoke(config,['--version'],dir,undefined,'',10000).catch(()=>null);
  const number=version?.out?.trim().match(/^(\d+\.\d+\.\d+)/)?.[1];
  if (!number) return blocked('UNTRUSTED_OR_UNAVAILABLE');
  const help=await invoke(config,['--help'],dir,undefined,'',10000).catch(()=>null);
  const options=new Set(help?.out?.match(/--[a-zA-Z][\w-]*/g)??[]);
  const missing=REQUIRED_FLAGS.filter(f=>!options.has(f));
  if (missing.length) return {state:'UNSUPPORTED',reason:'UNSUPPORTED_FLAGS',missing};
  return {state:'READY',version:number,product:'Claude Code',
    nonInteractive:true,structuredOutput:true,streamEvents:true,mcp:true,
    workspace:true,sessionResume:true,cancel:'local-process-only',
    authenticated:null,quota:'unknown'};
}

export function classify(text,status) {
  const value=String(text??'');
  if (/usage limit|quota|credit balance|insufficient.*(credit|quota)|exceeded your current quota/i.test(value))
    return STATES.QUOTA_EXHAUSTED;
  if (/rate limit|429|too many requests/i.test(value) || status===429) return STATES.RATE_LIMITED;
  if (/not logged in|please run \/login|invalid api key|authentication|unauthorized|401|403/i.test(value)
      || status===401 || status===403) return STATES.AUTH_REQUIRED;
  if (/connection refused|network|econnrefused|enotfound|timed out|offline/i.test(value)) return STATES.OFFLINE;
  return STATES.UNKNOWN;
}

async function workspaceRoot(config,workspace) {
  if (typeof workspace!=='string' || !path.isAbsolute(workspace)) return null;
  if (!Array.isArray(config.allowedWorkspaces) || !config.allowedWorkspaces.length) return null;
  let real;
  try { real=await realpath(workspace); } catch { return null; }
  for (const allowed of config.allowedWorkspaces) {
    if (typeof allowed!=='string' || !path.isAbsolute(allowed)) continue;
    let base;
    try { base=await realpath(allowed); } catch { continue; }
    if (real===base || real.startsWith(base+path.sep)) return real;
  }
  return null;
}

function collectDiff(cwd) {
  return run('git',['-C',cwd,'--no-pager','diff','--no-color','--no-ext-diff','--no-textconv','--binary','HEAD'],
    {maxBuffer:1048576,windowsHide:true,timeout:10000})
    .then(r=>r.stdout)
    .catch(()=>null);
}

function changedFiles(cwd) {
  return run('git',['-C',cwd,'status','--porcelain','--untracked-files=all'],{maxBuffer:262144,windowsHide:true})
    .then(r=>r.stdout.split('\n').filter(Boolean).slice(0,200))
    .catch(()=>[]);
}

// A trusted local policy only. The prompt, workspace and profile never come from a network message.
export async function execute(config,task,signal,onEvent=()=>{}) {
  if (!await trusted(config)) return blocked('UNTRUSTED_EXECUTABLE');
  if (signal?.aborted) return cancelled('CANCELLED');
  const {text,workspace,profile='analyze',resume,budgetUsd,mcpConfig,timeoutMs=600000}=task??{};
  if (typeof text!=='string' || !text.trim() || text.length>8192 || text.includes('\0'))
    return blocked('INVALID_INPUT');
  if (!Object.hasOwn(PROFILES,profile)) return blocked('UNSUPPORTED_PROFILE');
  const cwd=await workspaceRoot(config,workspace);
  if (!cwd) return blocked('WORKSPACE_NOT_AUTHORIZED');
  if (mcpConfig!==undefined && (typeof mcpConfig!=='string' || !path.isAbsolute(mcpConfig)))
    return blocked('INVALID_MCP_CONFIG');

  const spec=PROFILES[profile];
  const args=['-p','--output-format','stream-json','--verbose','--input-format','text',
    '--permission-prompts','none','--strict-mcp-config','--add-dir',cwd];
  if (spec.permissionMode) args.push('--permission-mode',spec.permissionMode);
  args.push('--tools',spec.tools.join(','));
  if (profile==='build') {
    const commands=config.allowedCommands??[];
    if (!Array.isArray(commands) || !commands.length) return blocked('NO_AUTHORIZED_COMMANDS');
    if (commands.some(c=>typeof c!=='string' || !/^[\w .\-/*:]{1,120}$/.test(c)))
      return blocked('INVALID_COMMAND_POLICY');
    args.push('--allowedTools',SHELL_TOOLS.flatMap(t=>commands.map(c=>t+'('+c+')')).join(','));
  }
  args.push('--disallowedTools','WebFetch,WebSearch,Task,Workflow');
  if (budgetUsd!==undefined) {
    if (!Number.isFinite(budgetUsd) || budgetUsd<=0 || budgetUsd>50) return blocked('INVALID_BUDGET');
    args.push('--max-budget-usd',String(budgetUsd));
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>1800000) return blocked('INVALID_TIMEOUT');
  if (signal?.aborted) return cancelled('CANCELLED');
  if (mcpConfig) args.push('--mcp-config',mcpConfig);
  if (typeof resume==='string' && /^[0-9a-f-]{36}$/i.test(resume)) args.push('--resume',resume);

  const script=/\.[cm]?js$/i.test(config.executable);
  let child;
  try {
    child=spawn(script ? process.execPath : config.executable,
      script ? [config.executable,...args] : args,
      {cwd,shell:false,windowsHide:true,env:process.env});
  } catch { return unknown('SPAWN_FAILED'); }
  let timedOut=false,invalid=false,spawnError=false;
  const closed=new Promise(resolve=>{
    child.once('error',()=>{ spawnError=true; });
    child.once('close',resolve);
  });
  const stop=()=>{
    try { child.kill('SIGKILL'); } catch {}
    child.stdout.destroy();
    child.stderr.destroy();
  };
  child.stderr.resume();
  child.stdout.setEncoding('utf8');
  signal?.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(()=>{ timedOut=true; stop(); },timeoutMs);
  const pendingTests=new Map(), seenTests=new Set();
  let failedTest=false;
  const testCommand=/^(?:node\s+--test|(?:npm|pnpm|yarn)\s+(?:run\s+)?test|(?:npx\s+)?(?:jest|vitest|mocha)|(?:python3?\s+-m\s+)?pytest)(?:\s|$)/i;
  let buffer='',sessionId=null,result=null,toolCalls=0,tests=[],denied=[],overflow=false;
  let sessionTools=[],mcpServers=[],shellTools=[];
  const emit=(type,detail)=>{ try { onEvent({type,detail,sessionId}); } catch {} };

  try {
    child.stdin?.on('error',()=>{}).end(text);
    for await (const chunk of child.stdout) {
      buffer+=chunk;
      if (buffer.length>4194304) { overflow=true; stop(); break; }
      let index;
      while ((index=buffer.indexOf('\n'))>=0) {
        const line=buffer.slice(0,index);
        buffer=buffer.slice(index+1);
        if (!line.trim()) continue;
        const record=JSON.parse(line);
        if (!record || typeof record.type!=='string' || result) throw Error('Invalid stream');
        if (record.session_id) sessionId=record.session_id;
        if (record.type==='system' && record.subtype==='init') {
          sessionTools=record.tools??[];
          shellTools=sessionTools.filter(t=>SHELL_TOOLS.includes(t));
          mcpServers=(record.mcp_servers??[]).map(s=>s.name);
          emit('session',{model:record.model,permissionMode:record.permissionMode,
            mcpServers,tools:sessionTools.length,shellTools});
        }
        if (record.type==='assistant') {
          for (const part of record.message?.content??[]) {
            if (part.type!=='tool_use') continue;
            toolCalls++;
            const command=part.input?.command;
            if (SHELL_TOOLS.includes(part.name) && typeof command==='string' && testCommand.test(command)) {
              if (!part.id || typeof part.id!=='string' || seenTests.has(part.id)) failedTest=true;
              else {
                seenTests.add(part.id);
                pendingTests.set(part.id,{command,shell:part.name});
              }
            }
            emit('tool',{name:part.name,target:part.input?.file_path??command??null});
          }
        }
        if (record.type==='user') {
          for (const part of record.message?.content??[]) {
            if (part.type!=='tool_result') continue;
            const content=typeof part.content==='string' ? part.content : JSON.stringify(part.content??'');
            if (/permission (?:to .*? )?(?:has been )?denied|permission[-_ ]denial|not allowed to use/i.test(content))
              denied.push('PERMISSION_DENIED');
            const pending=pendingTests.get(part.tool_use_id);
            if (pending) {
              pendingTests.delete(part.tool_use_id);
              const authorized=profile!=='build' || config.allowedCommands.some(rule=>
                rule===pending.command || (rule.endsWith(' *') && pending.command.startsWith(rule.slice(0,-1))));
              if (!authorized || /[;&|`$<>\r\n]/.test(pending.command) ||
                  part.is_error!==false || !shellTools.includes(pending.shell)) failedTest=true;
              else tests.push(pending.command.slice(0,200));
            }
          }
        }
        if (record.type==='result') result=record;
      }
    }
  } catch { invalid=true; stop(); }
  const code=await closed;
  clearTimeout(timer);
  signal?.removeEventListener('abort',stop);
  if (spawnError) return unknown('SPAWN_FAILED');
  if (timedOut) return unknown('TIMEOUT');
  if (signal?.aborted) return {state:'CANCELLED',reason:'LOCAL_PROCESS_STOPPED',sessionId};
  if (overflow) return unknown('OUTPUT_TOO_LARGE');
  if (invalid || buffer.trim()) return unknown('INVALID_STREAM');
  if (!result) return {state:'UNKNOWN',reason:'NO_RESULT_RECORD',sessionId,exitCode:code};
  // A build task without a granted shell tool cannot have run any test. Never report it as done.
  if (profile==='build' && !shellTools.length)
    return {state:'BLOCKED',reason:'SHELL_TOOL_UNAVAILABLE',sessionId,exitCode:code,
      grantedTools:sessionTools.slice(0,40)};

  const summary=typeof result.result==='string' ? result.result : '';
  const status=result.api_error_status??null;
  if (result.is_error===true || result.subtype!=='success') {
    const availability=classify(summary||result.terminal_reason,status);
    return {state:'UNKNOWN',reason:'AGENT_ERROR',availability,sessionId,exitCode:code,
      detail:summary.slice(0,512),terminalReason:result.terminal_reason??null};
  }
  if (code!==0 || result.is_error!==false || !summary.trim()) return unknown('UNCONFIRMED_RESULT');
  if (result.permission_denials?.length) denied.push('PERMISSION_DENIED');
  if (denied.length) return {state:'BLOCKED',reason:'PERMISSION_DENIED',sessionId,
    permissionDenials:denied.slice(0,20)};
  if (profile==='build' && (!tests.length || failedTest || pendingTests.size))
    return unknown('MISSING_SUCCESSFUL_TEST_RESULT');
  const diff=await collectDiff(cwd);
  const files=await changedFiles(cwd);
  return {state:'SUCCEEDED',text:summary.slice(0,4096),sessionId,exitCode:code,
    model:result.modelUsage ? Object.keys(result.modelUsage)[0]??null : null,
    costUsd:Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null,
    turns:result.num_turns??null,toolCalls,testCommands:tests,shellTools,
    permissionDenials:denied.slice(0,20),diff,changedFiles:files};
}
