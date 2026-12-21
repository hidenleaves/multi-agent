import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Availability,STATES,selectAgent} from './availability.js';

function setup(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  return new Availability(db);
}

test('installing an agent never implies availability',t=>{
  const a=setup(t);
  const status=a.state('claude');
  assert.equal(status.state,STATES.UNKNOWN);
  assert.equal(status.usable,false);
  assert.equal(status.reason,'NEVER_OBSERVED');
});

test('cooldown expires to UNKNOWN and success clears failures',t=>{
  const a=setup(t);
  const now=1_000_000;
  a.report('claude',STATES.QUOTA_EXHAUSTED,'usage limit','stderr: usage limit',now);
  const cooling=a.state('claude',now);
  assert.equal(cooling.state,STATES.QUOTA_EXHAUSTED);
  assert.equal(cooling.usable,false);
  assert.equal(cooling.failures,1);
  assert.equal(a.state('claude',now+1800001).state,STATES.UNKNOWN);
  a.report('claude',STATES.AVAILABLE,'turn completed','result record',now+2000000);
  const good=a.state('claude',now+2000000);
  assert.equal(good.usable,true);
  assert.equal(good.failures,0);
});

test('auth and unsupported states never cool down automatically',t=>{
  const a=setup(t);
  const now=5_000;
  a.report('codex',STATES.AUTH_REQUIRED,'not logged in','result',now);
  a.report('gemini',STATES.UNSUPPORTED,'missing flags','help',now);
  assert.equal(a.state('codex',now+10**9).state,STATES.AUTH_REQUIRED);
  assert.equal(a.state('gemini',now+10**9).state,STATES.UNSUPPORTED);
  assert.throws(()=>a.report('x','MADE_UP','d','e',now));
});

test('failover honours priority, skills, budget, busyness and failure caps',t=>{
  const a=setup(t);
  const now=9_000;
  a.report('claude',STATES.AVAILABLE,'ok','result',now);
  a.report('codex',STATES.QUOTA_EXHAUSTED,'usage limit','result',now);
  a.report('gemini',STATES.AVAILABLE,'ok','result',now);
  a.report('busy',STATES.AVAILABLE,'ok','result',now);
  const candidates=[
    {id:'codex',skills:['code'],costUsd:0.1},
    {id:'claude',skills:['code'],costUsd:0.5},
    {id:'gemini',skills:['code'],costUsd:0.2},
    {id:'busy',skills:['code'],busy:true},
    {id:'nope',skills:['code']}
  ];
  const first=selectAgent(a,candidates,{priority:['claude','gemini'],requiredSkill:'code',now});
  assert.equal(first.agent.id,'claude');
  assert.ok(first.rejected.some(r=>r.id==='codex' && r.why==='NOT_USABLE'));
  assert.ok(first.rejected.some(r=>r.id==='busy' && r.why==='BUSY'));
  assert.ok(first.rejected.some(r=>r.id==='nope' && r.why==='NOT_USABLE'));

  const cheap=selectAgent(a,candidates,{priority:['claude','gemini'],requiredSkill:'code',budget:0.3,now});
  assert.equal(cheap.agent.id,'gemini');

  const missing=selectAgent(a,candidates,{requiredSkill:'design',now});
  assert.equal(missing.agent,null);
  // Unusable agents are rejected before the skill check; usable ones fail on the skill.
  assert.ok(missing.rejected.some(r=>r.id==='claude' && r.why==='MISSING_SKILL'));
  assert.ok(missing.rejected.some(r=>r.id==='codex' && r.why==='NOT_USABLE'));
  assert.ok(missing.rejected.every(r=>['MISSING_SKILL','NOT_USABLE','BUSY'].includes(r.why)));

  a.report('claude',STATES.OFFLINE,'econnrefused','stderr',now+10);
  const after=selectAgent(a,candidates,{priority:['claude','gemini'],requiredSkill:'code',now:now+10});
  assert.equal(after.agent.id,'gemini');
});

test('repeated failures eventually exclude an agent',t=>{
  const a=setup(t);
  const now=2_000;
  for (let i=0;i<6;i++) a.report('flaky',STATES.UNKNOWN,'no result','timeout',now+i);
  a.report('flaky',STATES.AVAILABLE,'ok','result',now+10);
  // A success resets the counter, so the agent is usable again.
  assert.equal(a.state('flaky',now+10).usable,true);
  for (let i=0;i<6;i++) a.report('flaky',STATES.RATE_LIMITED,'429','stderr',now+100+i);
  const result=selectAgent(a,[{id:'flaky',skills:['x']}],{requiredSkill:'x',now:now+200,maxFailures:5});
  assert.equal(result.agent,null);
  assert.equal(result.rejected[0].why,'TOO_MANY_FAILURES');
});

test('unknown prices and invalid budgets never pass a budget filter',t=>{
  const a=setup(t);
  a.report('agent',STATES.AVAILABLE,'ok','result');
  const pick=(costUsd,budget)=>selectAgent(a,[{id:'agent',costUsd}],{budget});
  for (const price of [undefined,null,-1,NaN,Infinity,'0']) {
    assert.equal(pick(price,0).rejected[0].why,'UNKNOWN_COST');
  }
  for (const budget of [null,-1,NaN,Infinity,'0']) {
    assert.equal(pick(0,budget).rejected[0].why,'INVALID_BUDGET');
  }
  assert.equal(pick(0,0).agent.id,'agent');
  assert.equal(pick(undefined,undefined).agent.id,'agent');
});
