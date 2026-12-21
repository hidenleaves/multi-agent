import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {X509Certificate} from 'node:crypto';
import fs from 'node:fs';
import {fixture} from '../../scripts/tls-fixture.js';
import {Queue} from '../cluster/queue.js';
import {coordinator,meshCall} from '../cluster/service.js';

const pin=c=>new X509Certificate(fs.readFileSync(c.cert)).fingerprint256;

function setup(t) {
  // Defer the fixture cleanup so the SQLite handle is closed before the directory is removed.
  const deferred=[];
  const {file,cert}=fixture({after:fn=>deferred.push(fn)});
  const c=Object.fromEntries(['s','a','b','x','y','z','w'].map(n=>[n,cert(n)]));
  const q=new Queue(file('q.db'));
  q.admin('pair','A',pin(c.a));
  q.admin('pair','B',pin(c.b));
  fs.writeFileSync(file('ca'),[c.a,c.b].map(w=>fs.readFileSync(w.cert,'utf8')).join('\n'));
  const common={workspace:'p',kind:'test',devices:['A','B'],tools:['resources'],budget:5};
  const base=[
    {...common,id:'x',cert:c.x.cert,node:'A',skills:['start'],peers:['y','z'],root:true},
    {...common,id:'y',cert:c.y.cert,node:'A',skills:['solve'],peers:['x','z'],budget:3},
    {...common,id:'z',cert:c.z.cert,node:'B',skills:['solve'],peers:['x','y'],budget:3}
  ];
  let server;
  t.after(()=>{
    try { server?.closeAllConnections?.(); server?.close(); } catch {}
    try { q.db.close(); } catch {}
    for (const fn of deferred) fn();
  });
  async function start(agents=base) {
    server=coordinator({...c.s,ca:file('ca'),agents},q);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const url='https://127.0.0.1:'+server.address().port;
    const client=id=>({...c[id],ca:c.s.cert,url});
    return {url,client,call:id=>(method,args)=>meshCall(client(id),method,args)};
  }
  async function stop() {
    if (!server) return;
    const ended=once(server,'close');
    server.closeAllConnections?.();
    server.close();
    server=undefined;
    await ended;
  }
  return {q,file,c,base,start,stop};
}

test('two agents run one root graph in parallel and a busy identity cannot claim again',async t=>{
  const s=setup(t);
  const {q,start}=s;
  const {call}=await start();
  const [x,y,z]=[call('x'),call('y'),call('z')];
  for(const agent of [x,y,z]) await agent('heartbeat');
  const [first,second]=await Promise.all([
    x('agent.delegate',{key:'p1',skill:'solve',text:'left'}),
    x('agent.delegate',{key:'p2',skill:'solve',text:'right'})
  ]);
  assert.notEqual(first.agent,second.agent);
  assert.deepEqual(new Set([first.agent,second.agent]),new Set(['y','z']));
  const claims=await Promise.all([y('agent.claim'),z('agent.claim')]);
  assert.deepEqual(claims.map(c=>c.job).sort(),[first.job,second.job].sort());
  const running=q.db.prepare("SELECT id FROM jobs WHERE state='running' ORDER BY id").all().map(r=>r.id);
  assert.equal(running.length,2);
  const owner=q.db.prepare('SELECT job,target FROM mesh_jobs').all();
  assert.equal(new Set(owner.map(r=>r.target)).size,2);
  // A queued third task must not be claimable while the identity still runs one.
  const third=await x('agent.delegate',{key:'p3',skill:'solve',text:'third',target:'y'});
  await assert.rejects(y('agent.claim'));
  await assert.rejects(z('agent.claim'));
  assert.equal((await y('agent.get_status',{job:third.job})).state,'queued');
  await Promise.all(claims.map((claim,i)=>(i===0?y:z)('agent.progress',
    {job:claim.job,key:'p',text:'working'})));
  await Promise.all(claims.map((claim,i)=>(i===0?y:z)('agent.complete',
    {job:claim.job,key:'c',text:'done-'+i,ok:true})));
  for(const job of [first.job,second.job]) {
    const status=await x('agent.get_status',{job});
    assert.equal(status.state,'done');
  }
  const types=(await x('agent.inbox')).map(e=>e.type);
  assert.ok(types.every(v=>['TASK_ACCEPTED','TASK_PROGRESS','TASK_RESULT'].includes(v)));
  assert.equal(q.db.prepare("SELECT count(*) AS n FROM audit WHERE event='mesh-denied'").get().n>=2,true);
  // The queued task becomes claimable only after the identity finishes its running job.
  const next=await y('agent.claim');
  assert.equal(next.job,third.job);
});

test('restart keeps identities; certificate, id and policy changes are refused',async t=>{
  const s=setup(t);
  const {q,c,base,start,stop}=s;
  let {call}=await start();
  for(const id of ['x','y','z']) await call(id)('heartbeat');
  const {job}=await call('x')('agent.delegate',{key:'k1',skill:'solve',text:'work'});
  const claimed=await call('y')('agent.claim');
  assert.equal(claimed.job,job);
  const before=(await call('x')('agent.inbox')).length;
  assert.ok(before>0);
  await stop();

  // Same policy restarts and keeps the authenticated inbox and running task.
  ({call}=await start());
  assert.equal((await call('x')('agent.inbox')).length,before);
  assert.equal((await call('y')('agent.get_status',{job})).state,'running');
  await stop();

  // Same agent id with a different certificate is refused.
  const rotated=base.map(p=>p.id==='y'?{...p,cert:c.w.cert}:p);
  assert.throws(()=>coordinator({...c.s,ca:s.file('ca'),agents:rotated},q),/Mesh request denied/);
  // Same certificate under a different agent id is refused.
  const renamed=base.map(p=>p.id==='y'?{...p,id:'y2'}:p);
  assert.throws(()=>coordinator({...c.s,ca:s.file('ca'),agents:renamed},q),/Mesh request denied/);
  // Any policy change for a bound identity is refused.
  const widened=base.map(p=>p.id==='y'?{...p,skills:['solve','shell']}:p);
  assert.throws(()=>coordinator({...c.s,ca:s.file('ca'),agents:widened},q),/Mesh request denied/);
  const rebudgeted=base.map(p=>p.id==='y'?{...p,budget:9}:p);
  assert.throws(()=>coordinator({...c.s,ca:s.file('ca'),agents:rebudgeted},q),/Mesh request denied/);
  assert.equal(q.db.prepare('SELECT count(*) AS n FROM mesh_identities').get().n,3);

  // A new identity with a new certificate is accepted and recorded.
  const extended=[...base,{id:'w',cert:c.w.cert,node:'B',kind:'test',workspace:'p',
    devices:['A','B'],tools:['resources'],skills:['solve'],peers:['x'],budget:2}];
  ({call}=await start(extended));
  assert.equal(q.db.prepare('SELECT count(*) AS n FROM mesh_identities').get().n,4);
  assert.equal(q.db.prepare("SELECT count(*) AS n FROM audit WHERE event='mesh-policy'").get().n,4);
  await stop();
});

test('removing an identity stops its work and isolates its inbox and replay keys',async t=>{
  const s=setup(t);
  const {q,c,base,start,stop}=s;
  let {call}=await start();
  for(const id of ['x','y','z']) await call(id)('heartbeat');
  const first=await call('x')('agent.delegate',{key:'k1',skill:'solve',text:'one',target:'y'});
  const second=await call('x')('agent.delegate',{key:'k2',skill:'solve',text:'two',target:'y'});
  const claimed=await call('y')('agent.claim');
  assert.equal(claimed.job,first.job);
  await stop();

  const remaining=base.filter(p=>p.id!=='y');
  ({call}=await start(remaining));
  assert.equal(q.db.prepare('SELECT count(*) AS n FROM mesh_presence WHERE agent=?').get('y').n,0);
  assert.equal((await call('x')('agent.get_status',{job:first.job})).state,'stop_pending');
  assert.equal((await call('x')('agent.get_status',{job:second.job})).state,'cancelled');
  // The removed certificate can no longer act, at TLS or at the mesh layer.
  await assert.rejects(call('y')('heartbeat'));
  // A different identity cannot read the removed agent's task, inbox or replay key.
  const replacement=[...remaining,{id:'w',cert:c.w.cert,node:'A',kind:'test',workspace:'p',
    devices:['A','B'],tools:['resources'],skills:['solve'],peers:['x'],budget:2}];
  await stop();
  ({call}=await start(replacement));
  await call('w')('heartbeat');
  await assert.rejects(call('w')('agent.get_status',{job:first.job}));
  assert.deepEqual(await call('w')('agent.inbox'),[]);
  assert.equal((await call('w')('agent.claim')).idle,true);
  // The owner still sees its own cancelled work and cannot resume it.
  await assert.rejects(call('x')('agent.delegate',{key:'k3',skill:'solve',text:'one',target:'y'}));
  assert.equal((await call('x')('agent.get_status',{job:first.job})).state,'stop_pending');
});

test('negative evidence only suppresses the reporting agent, persists and never replays work',async t=>{
  const s=setup(t);
  const {call}=await s.start();
  const x=call('x'),y=call('y'),z=call('z');
  await y('heartbeat');
  await z('heartbeat');
  const task={skill:'solve',text:'work'};
  const {job}=await x('agent.delegate',{...task,key:'before',target:'y'});
  await y('agent.claim');
  const report={job,key:'out',ok:false,text:'UNKNOWN'};
  await assert.rejects(y('agent.complete',{...report,availability:'AVAILABLE'}));
  const failure={...report,availability:'QUOTA_EXHAUSTED'};
  assert.equal((await y('agent.complete',failure)).state,'unknown');
  assert.equal((await y('agent.complete',failure)).state,'unknown');
  await y('heartbeat');
  await assert.rejects(y('agent.claim'));
  await assert.rejects(x('agent.delegate',{...task,key:'explicit',target:'y'}));
  assert.equal((await x('agent.delegate',{...task,key:'new'})).agent,'z');
  assert.equal((await x('agent.get_status',{job})).state,'unknown');
  assert.equal(s.q.status().jobs.length,2);
  await s.stop();
  const again=await s.start();
  const list=await again.call('x')('cluster.list_agents');
  assert.equal(list.find(p=>p.id==='y').availability,'QUOTA_EXHAUSTED');
  await again.call('z')('disconnect');
  await assert.rejects(again.call('x')('agent.delegate',{...task,key:'none'}));
});

test('blocked parent stops its descendants and agent keys cannot become worker keys',async t=>{
  const s=setup(t);
  const {call}=await s.start();
  const x=call('x'),y=call('y'),z=call('z');
  assert.throws(()=>s.q.admin('pair','C',pin(s.c.y)),/Agent certificate/);
  await y('heartbeat');
  await z('heartbeat');
  const task={skill:'solve',text:'work'};
  const {job}=await x('agent.delegate',{...task,key:'p',target:'y'});
  await y('agent.claim');
  const child=await y('agent.delegate',{...task,key:'c',parent:job,target:'z'});
  await y('agent.complete',{job,key:'block',ok:false,text:'BLOCKED'});
  assert.equal((await y('agent.get_status',{job:child.job})).state,'cancelled');
  assert.equal((await z('agent.claim')).idle,true);
});

test('linked review requires a completed job, original owner and separate authorized reviewer',async t=>{
  const {start}=setup(t);
  const {call}=await start();
  const [x,y,z]=['x','y','z'].map(call);
  await y('heartbeat');
  await z('heartbeat');
  const {job}=await x('agent.delegate',{key:'one',target:'y',skill:'solve',text:'work'});
  const review={key:'two',kind:'REVIEW_REQUEST',reviewOf:job,skill:'solve',text:'review evidence'};
  await assert.rejects(x('agent.delegate',review));
  await y('agent.claim');
  await y('agent.complete',{job,key:'done',ok:true,text:'evidence'});
  await assert.rejects(x('agent.delegate',{...review,target:'y'}));
  await assert.rejects(x('agent.delegate',{...review,kind:'TASK_REQUEST'}));
  const assignment=await x('agent.delegate',review);
  assert.equal(assignment.agent,'z');
  const claim=await z('agent.claim');
  assert.equal(claim.reviewOf,job);
  assert.match(claim.resultHash,/^[a-f0-9]{64}$/);
  await z('agent.complete',{job:claim.job,ok:true,text:'approved',key:'ok'});
  const status=await x('agent.get_status',{job:claim.job});
  assert.equal(status.reviewOf,job);
  assert.equal(status.resultHash,claim.resultHash);
  assert.equal(status.result,'approved');
  for(const event of await x('agent.inbox')) await x('agent.ack',{id:event.id});
  assert.ok((await x('agent.inbox')).some(event=>event.type==='REVIEW_RESULT' && event.job===claim.job));
});
