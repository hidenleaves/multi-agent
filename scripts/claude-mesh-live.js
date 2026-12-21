// Opt-in L3+L4 acceptance. A real coordinator delegates over mTLS to a real Worker process,
// which runs a real Claude Code turn in an authorized workspace. An independent verifier decides
// whether the bug is fixed. No mock agent, no fixed answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {spawn,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {X509Certificate} from 'node:crypto';
import {fixture} from './tls-fixture.js';
import {Queue} from '../src/cluster/queue.js';
import {coordinator,meshCall} from '../src/cluster/service.js';

const BINARY=process.env.CLAUDE_BIN
  ?? 'C:/全局工具/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe';
const editOnly=process.env.MESH_EDIT_ONLY==='1';
const PROMPT='cart.test.js fails. Read cart.js and pricing.js, fix the bug in the source file. '+
  (editOnly?'Only edit cart.js. Do not run commands. The caller runs tests independently.':
  'Run exactly "node --test cart.test.js" and report the result. Do not edit the test file.');

function cleanEnv() {
  const env={...process.env};
  for (const key of Object.keys(env)) if (/^NODE_TEST|^NODE_OPTIONS$/.test(key)) delete env[key];
  return env;
}

function runTests(dir) {
  try {
    execFileSync(process.execPath,['--test','cart.test.js'],
      {cwd:dir,encoding:'utf8',timeout:60000,env:cleanEnv()});
    return true;
  } catch { return false; }
}

function project(dir) {
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:'ma-mesh-live',type:'module'}));
  fs.writeFileSync(path.join(dir,'pricing.js'),
    'export function totalCents(unitCents,quantity){\n  return unitCents*quantity;\n}\n');
  fs.writeFileSync(path.join(dir,'cart.js'),
    'import {totalCents} from "./pricing.js";\n\nexport function cartTotal(items){\n'+
    '  let sum=0;\n  for (const item of items) sum+=totalCents(item.price,item.quantity);\n'+
    '  return sum===0 ? items[0].price : sum;\n}\n');
  fs.writeFileSync(path.join(dir,'cart.test.js'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\n'+
    'import {cartTotal} from "./cart.js";\n'+
    'test("empty cart costs zero",()=>{assert.equal(cartTotal([]),0);});\n'+
    'test("zero quantity costs zero",()=>{assert.equal(cartTotal([{price:12,quantity:0}]),0);});\n'+
    'test("single item",()=>{assert.equal(cartTotal([{price:250,quantity:2}]),500);});\n'+
    'test("two items",()=>{assert.equal(cartTotal([{price:250,quantity:2},{price:99,quantity:1}]),599);});\n');
}

test('coordinator delegates over mTLS to a real Claude Code worker that fixes a real bug',
  {timeout:600000},async t=>{
    assert.ok(fs.existsSync(BINARY),'Set CLAUDE_BIN to the local Claude Code executable');
    assert.ok(PROMPT.length<=512,'the mesh prompt limit is 512 characters');

    const deferred=[];
    const {file,cert}=fixture({after:fn=>deferred.push(fn)});
    const [s,a,x,y,z]=['server','A','requester','solver','reviewer'].map(cert);
    const pin=c=>new X509Certificate(fs.readFileSync(c.cert)).fingerprint256;
    const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'ma-mesh-ws-'));
    t.after(()=>fs.rmSync(workspace,{recursive:true,force:true,maxRetries:5}));
    project(workspace);
    execFileSync('git',['init','-q'],{cwd:workspace});
    execFileSync('git',['add','.'],{cwd:workspace});
    execFileSync('git',['-c','user.email=ma@example.invalid','-c','user.name=ma','commit','-qm','seed'],
      {cwd:workspace,stdio:'pipe'});
    assert.equal(runTests(workspace),false,'the seeded project must fail first');

    const q=new Queue(file('queue.db'));
    q.admin('pair','A',pin(a));
    const common={workspace:'live',kind:'test',devices:['A'],tools:[],budget:4};
    const server=coordinator({...s,ca:a.cert,agents:[
      {...common,id:'requester',cert:x.cert,node:'A',skills:[],peers:['solver','reviewer'],root:true},
      {...common,id:'solver',kind:'claude',cert:y.cert,node:'A',skills:['fix'],peers:['requester'],budget:2},
      {...common,id:'reviewer',kind:'codex',cert:z.cert,node:'A',skills:['review'],peers:[]}
    ]},q);
    let child;
    t.after(async()=>{
      if (child && child.exitCode===null) {
        const ended=once(child,'exit');
        child.kill();
        await Promise.allSettled([ended]);
      }
      server.closeAllConnections?.();
      const closed=once(server,'close');
      server.close();
      await Promise.allSettled([closed]);
      try { q.db.close(); } catch {}
      for (const fn of deferred) fn();
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const base={url:'https://127.0.0.1:'+server.address().port,ca:s.cert};
    const ask=(method,args)=>meshCall({...base,...x},method,args);

    await meshCall({...base,...y},'heartbeat');
    const sha256=createHash('sha256').update(fs.readFileSync(BINARY)).digest('hex');
    const config=file('solver.json');
    fs.writeFileSync(config,JSON.stringify({...base,...y,runner:{
      kind:'claude',enabled:true,executable:BINARY,sha256,skill:'fix',waitSeconds:60,
      workspaceId:'live',worktreeRoot:path.dirname(config),
      allowedWorkspaces:[workspace],allowedCommands:['node --test cart.test.js'],
      tasks:[{prompt:PROMPT,workspace,profile:editOnly?'edit':'build',budgetUsd:2,timeoutMs:240000}]
    }}));

    const {job}=await ask('agent.delegate',{skill:'fix',key:'fix-1',text:PROMPT});
    child=spawn(process.execPath,[path.resolve('bin/cluster.js'),'mesh-once',config],
      {stdio:['ignore','pipe','inherit']});
    let stdout='';
    child.stdout.on('data',chunk=>{stdout+=chunk.toString('utf8');});
    const [code]=await once(child,'exit');

    const status=await ask('agent.get_status',{job});
    // The inbox returns at most three unacknowledged events, so read the durable event log.
    const proof=q.db.prepare('SELECT type,at FROM mesh_events ORDER BY at,rowid').all();
    const types=proof.map(e=>e.type);
    console.log(JSON.stringify({exit:code,state:status.state,result:String(status.result).slice(0,300),
      eventTypes:types},null,2));

    assert.equal(code,0,'the worker process must exit cleanly');
    assert.equal(status.state,'done','the coordinator must record a completed task');
    assert.ok(types.includes('TASK_REQUEST'));
    assert.ok(types.includes('TASK_ACCEPTED'));
    assert.ok(types.includes('TASK_PROGRESS'));
    assert.ok(types.includes('TASK_RESULT'));

    // Independent verification by this process, not by the agent.
    const checkout=file(job);
    const evidence=JSON.parse(status.result);
    const diff=execFileSync('git',['diff','--no-color','--no-ext-diff','--no-textconv','--binary','HEAD'],
      {cwd:checkout,encoding:'utf8'});
    assert.equal(evidence.trackedDiffSha256,createHash('sha256').update(diff).digest('hex'));
    assert.equal(execFileSync('git',['status','--porcelain'],{cwd:workspace,encoding:'utf8'}),'');
    // A clean Windows checkout may use CRLF even if the seeded fixture uses LF.
    const testFile=dir=>fs.readFileSync(path.join(dir,'cart.test.js'),'utf8').replaceAll('\r\n','\n');
    assert.equal(testFile(checkout),testFile(workspace));
    assert.equal(runTests(workspace),false,'the original checkout must remain untouched');
    assert.equal(runTests(checkout),true,'the independent test run must pass');
    const source=fs.readFileSync(path.join(checkout,'cart.js'),'utf8');
    assert.ok(!/sum===0 \? items\[0\]\.price : sum/.test(source),'the seeded defect must be gone');
    console.log('verified: mesh delegation reached real Claude Code and the bug is fixed');
    if (!process.env.MESH_CODEX_BIN) return;
    // Only the generated fixture is eligible. No arbitrary diff, file or log leaves the workspace.
    const before=fs.readFileSync(path.join(workspace,'cart.js'),'utf8');
    const normalized=s=>s.replace(/\s+/g,'');
    assert.equal(normalized(source),normalized(before.replace('sum===0 ? items[0].price : sum','sum')));
    const text='Review ONLY the new cartTotal. Spec: sum price*quantity for nonnegative integer items, empty sum 0. '+
      'pricing.js exports totalCents(p,q)=p*q.\n'+source.trim()+
      '\nReturn PASS or FAIL for spec compliance, then computed totals for [] and [{price:12,quantity:0}], then a short reason. Space separated.';
    assert.ok(text.length<=512);
    const executable=process.env.MESH_CODEX_BIN;
    const reviewer=file('review.json');
    fs.writeFileSync(reviewer,JSON.stringify({...base,...z,runner:{kind:'codex',enabled:true,
      executable,sha256:createHash('sha256').update(fs.readFileSync(executable)).digest('hex'),
      skill:'review',allowedTexts:[text],waitSeconds:20}}));
    const reviewEnv=cleanEnv();
    if (process.env.MESH_REVIEW_PROXY) {
      reviewEnv.HTTPS_PROXY=process.env.MESH_REVIEW_PROXY;
      reviewEnv.NO_PROXY='127.0.0.1,localhost';
    }
    child=spawn(process.execPath,[path.resolve('bin/cluster.js'),'mesh-once',reviewer],
      {stdio:'inherit',env:reviewEnv});
    const exited=once(child,'exit');
    for(let i=0;i<70;i++) {
      if ((await ask('cluster.list_agents')).some(p=>p.id==='reviewer' && p.online)) break;
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    const review=await ask('agent.delegate',{kind:'REVIEW_REQUEST',reviewOf:job,key:'review-1',skill:'review',text});
    assert.equal((await exited)[0],0);
    const verdict=await ask('agent.get_status',{job:review.job});
    assert.equal(verdict.reviewOf,job);
    assert.equal(verdict.resultHash,createHash('sha256').update(status.result).digest('hex'));
    assert.equal(verdict.state,'done');
    console.log('Independent Codex review',JSON.stringify(verdict.result));
    assert.match(verdict.result,/^PASS 0 0\s+\S/,'Review disagreement requires human review. Never auto-merge.');
  });
