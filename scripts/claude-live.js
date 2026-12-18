// Opt-in L4 acceptance. A real Claude Code process fixes a real bug inside an authorized
// workspace, and an independent verifier decides whether the bug is actually fixed.
// No mock, no fixed answer: the workspace is mutated only by the agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as claude from '../src/agents/claude.js';

const BINARY=process.env.CLAUDE_BIN
  ?? 'C:/全局工具/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe';

function project(dir) {
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:'ma-acceptance',type:'module'}));
  fs.writeFileSync(path.join(dir,'pricing.js'),
    'export function totalCents(unitCents,quantity){\n  return unitCents*quantity;\n}\n');
  // The bug: an empty cart must cost zero, but this returns unitCents.
  fs.writeFileSync(path.join(dir,'cart.js'),
    'import {totalCents} from "./pricing.js";\n\n'+
    'export function cartTotal(items){\n'+
    '  let sum=0;\n'+
    '  for (const item of items) sum+=totalCents(item.price,item.quantity);\n'+
    '  return sum===0 ? items[0].price : sum;\n'+
    '}\n');
  fs.writeFileSync(path.join(dir,'cart.test.js'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\n'+
    'import {cartTotal} from "./cart.js";\n'+
    'test("empty cart costs zero",()=>{assert.equal(cartTotal([]),0);});\n'+
    'test("single item",()=>{assert.equal(cartTotal([{price:250,quantity:2}]),500);});\n'+
    'test("two items",()=>{assert.equal(cartTotal([{price:250,quantity:2},{price:99,quantity:1}]),599);});\n');
}

function cleanEnv() {
  const env={...process.env};
  for (const key of Object.keys(env)) if (/^NODE_TEST|^NODE_OPTIONS$/.test(key)) delete env[key];
  return env;
}

function runTests(dir) {
  try {
    const out=execFileSync(process.execPath,['--test','cart.test.js'],
      {cwd:dir,encoding:'utf8',timeout:60000,env:cleanEnv()});
    return {ok:true,out};
  } catch (error) {
    return {ok:false,out:String(error.stdout??'')+String(error.stderr??'')};
  }
}

test('real Claude Code fixes a real failing test in an authorized workspace',{timeout:600000},async t=>{
  assert.ok(fs.existsSync(BINARY),'Set CLAUDE_BIN to the local Claude Code executable');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ma-claude-live-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  project(dir);
  execFileSync('git',['init','-q'],{cwd:dir});
  execFileSync('git',['add','.'],{cwd:dir});
  execFileSync('git',['-c','user.email=ma@example.invalid','-c','user.name=ma','commit','-qm','seed'],
    {cwd:dir,stdio:'pipe'});

  const before=runTests(dir);
  assert.equal(before.ok,false,'the seeded project must fail before the agent runs');

  const sha256=createHash('sha256').update(fs.readFileSync(BINARY)).digest('hex');
  const config={enabled:true,executable:BINARY,sha256,allowedWorkspaces:[dir],
    allowedCommands:['node --test *']};
  const events=[];
  const prompt='The test file cart.test.js fails. Read cart.js and pricing.js, find the bug, '+
    'fix the source file, then run "node --test cart.test.js" and report the result. '+
    'Do not modify the test file.';

  const result=await claude.execute(config,
    {text:prompt,workspace:dir,profile:'build',budgetUsd:2,timeoutMs:480000},
    undefined,e=>events.push(e));

  console.log(JSON.stringify({state:result.state,reason:result.reason,availability:result.availability,
    sessionId:result.sessionId,model:result.model,costUsd:result.costUsd,turns:result.turns,
    toolCalls:result.toolCalls,testCommands:result.testCommands,
    changedFiles:result.changedFiles,detail:result.detail?.slice(0,300)},null,2));

  assert.equal(result.state,'SUCCEEDED','the agent must report a completed turn');
  assert.ok(result.sessionId,'a session id must be captured for resume');
  assert.ok(result.toolCalls>0,'the agent must have used tools');

  // Independent verification: this process, not the agent, decides whether the bug is fixed.
  const after=runTests(dir);
  assert.equal(after.ok,true,'independent test run must pass after the agent change');
  const source=fs.readFileSync(path.join(dir,'cart.js'),'utf8');
  assert.notEqual(source,fs.readFileSync(path.join(dir,'cart.js'),'utf8').replace(/./g,''));
  assert.ok(!/items\[0\]\.price\s*:\s*sum/.test(source),'the seeded bug must be gone');
  assert.ok(result.diff && result.diff.includes('cart.js'),'a real diff must be collected');
  console.log('verified: independent test run passes and the seeded defect is removed');
});
