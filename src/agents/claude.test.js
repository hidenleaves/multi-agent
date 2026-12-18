import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm,chmod} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {classify,STATES} from './claude.js';

// Local protocol fixture only. No account, external service or real prompt.
async function fixture(t,mode='ok') {
  const dir=await mkdtemp(path.join(os.tmpdir(),'ma-claude-fixture-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}));
  const executable=path.join(dir,'claude.js');
  const source=`
    const mode=${JSON.stringify(mode)};
    const args=process.argv.slice(2);
    const has=f=>args.includes(f);
    if (has('--version')) { console.log('2.1.310 (Claude Code)'); process.exit(0); }
    if (has('--help')) {
      console.log(['--print','--output-format','--input-format','--permission-mode','--permission-prompts',
        '--allowedTools','--disallowedTools','--tools','--add-dir','--strict-mcp-config','--mcp-config',
        '--resume','--session-id','--max-budget-usd'].join(' '));
      process.exit(0);
    }
    const fail=(reason)=>{ console.log(JSON.stringify({type:'result',subtype:'error_during_execution',
      is_error:true,result:reason,session_id:'11111111-2222-3333-4444-555555555555'})); process.exit(1); };
    if (mode==='quota') fail('You have exceeded your current quota. usage limit reached.');
    if (mode==='auth') fail('Not logged in · Please run /login');
    if (mode==='rate') fail('429 rate limit exceeded');
    if (mode==='silent') process.exit(0);
    if (mode==='garbage') { console.log('not json'); process.exit(0); }
    if (mode==='denied') {
      console.log(JSON.stringify({type:'system',subtype:'init',session_id:'11111111-2222-3333-4444-555555555555'}));
      console.log(JSON.stringify({type:'user',message:{content:[{type:'tool_result',
        content:'Permission to use Bash has been denied'}]}}));
      console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,num_turns:1,
        total_cost_usd:0.01,result:'cannot run',session_id:'11111111-2222-3333-4444-555555555555'}));
      process.exit(0);
    }
    if (mode==='noshell') {
      console.log(JSON.stringify({type:'system',subtype:'init',model:'claude-opus-5',
        tools:['Edit','Glob','Grep','Read','Write'],mcp_servers:[],
        session_id:'11111111-2222-3333-4444-555555555555'}));
      console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,num_turns:1,
        total_cost_usd:0.01,result:'edited without a shell',session_id:'11111111-2222-3333-4444-555555555555'}));
      process.exit(0);
    }
    if (mode==='powershell') {
      console.log(JSON.stringify({type:'system',subtype:'init',model:'claude-opus-5',permissionMode:'acceptEdits',
        tools:['Edit','Glob','Grep','PowerShell','Read','Write'],mcp_servers:[],
        session_id:'11111111-2222-3333-4444-555555555555'}));
      console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'PowerShell',
        input:{command:'node --test lib.test.js'}}]}}));
      console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,num_turns:2,
        total_cost_usd:0.02,'result':'fixed with powershell',session_id:'11111111-2222-3333-4444-555555555555'}));
      process.exit(0);
    }
    const text=require('node:fs').readFileSync(0,'utf8');
    console.log(JSON.stringify({type:'system',subtype:'init',model:'claude-opus-5',permissionMode:'acceptEdits',
      tools:['Read','Edit'],mcp_servers:[],session_id:'11111111-2222-3333-4444-555555555555'}));
    console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'Read',
      input:{file_path:'lib.js'}}]}}));
    console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',
      input:{command:'node --test lib.test.js'}}]}}));
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,num_turns:3,
      total_cost_usd:0.02,modelUsage:{'claude-opus-5':{}},'result':'fixed '+text.slice(0,40),
      session_id:'11111111-2222-3333-4444-555555555555'}));
  `;
  await writeFile(executable,source);
  return {enabled:true,executable,sha256:createHash('sha256').update(source).digest('hex'),
    allowedWorkspaces:[dir],allowedCommands:['node --test *']};
}

const {probe,execute}=await import('./claude.js');

test('probe fails closed for disabled, unpinned, changed and unsupported CLIs',async t=>{
  assert.equal((await probe({})).state,'BLOCKED');
  assert.equal((await probe({enabled:true,executable:'claude',sha256:'0'.repeat(64)})).state,'BLOCKED');
  const cfg=await fixture(t);
  assert.equal((await probe(cfg)).state,'READY');
  assert.equal((await probe(cfg)).version,'2.1.310');
  assert.equal((await probe({...cfg,sha256:'0'.repeat(64)})).state,'BLOCKED');
  await writeFile(cfg.executable,'// changed');
  assert.equal((await probe(cfg)).state,'BLOCKED');
});

test('execute requires an authorized workspace, a known profile and bounded input',async t=>{
  const cfg=await fixture(t);
  const workspace=cfg.allowedWorkspaces[0];
  assert.equal((await execute(cfg,{text:'x',workspace:os.tmpdir()})).reason,'WORKSPACE_NOT_AUTHORIZED');
  assert.equal((await execute(cfg,{text:'x',workspace,profile:'root'})).reason,'UNSUPPORTED_PROFILE');
  assert.equal((await execute(cfg,{text:'',workspace})).reason,'INVALID_INPUT');
  assert.equal((await execute(cfg,{text:'x'.repeat(9000),workspace})).reason,'INVALID_INPUT');
  assert.equal((await execute({...cfg,allowedWorkspaces:[]},{text:'x',workspace})).reason,
    'WORKSPACE_NOT_AUTHORIZED');
  assert.equal((await execute(cfg,{text:'x',workspace,mcpConfig:'relative.json'})).reason,'INVALID_MCP_CONFIG');
  assert.equal((await execute({...cfg,allowedCommands:[]},{text:'x',workspace,profile:'build'})).reason,
    'NO_AUTHORIZED_COMMANDS');
});

test('structured events, session id, tool calls and test commands are reported',async t=>{
  const cfg=await fixture(t);
  const events=[];
  const result=await execute(cfg,{text:'fix the bug',workspace:cfg.allowedWorkspaces[0]},
    undefined,e=>events.push(e));
  assert.equal(result.state,'SUCCEEDED');
  assert.equal(result.sessionId,'11111111-2222-3333-4444-555555555555');
  assert.equal(result.toolCalls,2);
  assert.deepEqual(result.testCommands,['node --test lib.test.js']);
  assert.equal(result.costUsd,0.02);
  assert.deepEqual(events.map(e=>e.type),['session','tool','tool']);
  assert.equal(events[0].detail.model,'claude-opus-5');
});

test('quota, auth, rate limit and missing results are classified, never reported as success',async t=>{
  const workspace=async cfg=>cfg.allowedWorkspaces[0];
  for (const [mode,availability] of [['quota',STATES.QUOTA_EXHAUSTED],['auth',STATES.AUTH_REQUIRED],
    ['rate',STATES.RATE_LIMITED]]) {
    const cfg=await fixture(t,mode);
    const result=await execute(cfg,{text:'x',workspace:await workspace(cfg)});
    assert.equal(result.state,'UNKNOWN');
    assert.equal(result.availability,availability);
  }
  for (const mode of ['silent','garbage']) {
    const cfg=await fixture(t,mode);
    const result=await execute(cfg,{text:'x',workspace:await workspace(cfg)});
    assert.equal(result.state,'UNKNOWN');
  }
});

test('permission denials are recorded and cancellation stops the local process',async t=>{
  const cfg=await fixture(t,'denied');
  const result=await execute(cfg,{text:'x',workspace:cfg.allowedWorkspaces[0]});
  assert.equal(result.state,'SUCCEEDED');
  assert.equal(result.permissionDenials.length,1);

  const slow=await fixture(t);
  const controller=new AbortController();
  const pending=execute(slow,{text:'x',workspace:slow.allowedWorkspaces[0]},controller.signal);
  controller.abort();
  assert.equal((await pending).state,'CANCELLED');
});

test('build tasks need a granted shell tool and accept Bash or PowerShell',async t=>{
  const granted=await fixture(t,'powershell');
  const ok=await execute(granted,{text:'fix',workspace:granted.allowedWorkspaces[0],profile:'build'});
  assert.equal(ok.state,'SUCCEEDED');
  assert.deepEqual(ok.shellTools,['PowerShell']);
  assert.deepEqual(ok.testCommands,['node --test lib.test.js']);

  const missing=await fixture(t,'noshell');
  const blocked=await execute(missing,{text:'fix',workspace:missing.allowedWorkspaces[0],profile:'build'});
  assert.equal(blocked.state,'BLOCKED');
  assert.equal(blocked.reason,'SHELL_TOOL_UNAVAILABLE');

  // The same workspace without a shell tool is still fine for read-only and edit profiles.
  const edit=await execute(missing,{text:'fix',workspace:missing.allowedWorkspaces[0],profile:'edit'});
  assert.equal(edit.state,'SUCCEEDED');
});

test('classify keeps unknown failures unknown',()=>{
  assert.equal(classify('something odd happened',500),STATES.UNKNOWN);
  assert.equal(classify('Not logged in',null),STATES.AUTH_REQUIRED);
  assert.equal(classify('',429),STATES.RATE_LIMITED);
  assert.equal(classify('ECONNREFUSED 127.0.0.1',null),STATES.OFFLINE);
});
