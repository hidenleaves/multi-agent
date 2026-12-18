// Opt-in smoke test. Two independent mesh-mcp processes claim and finish one root graph in parallel.
// No model account is used: the processes only move protocol messages over mTLS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {X509Certificate} from 'node:crypto';
import {fixture} from './tls-fixture.js';
import {Queue} from '../src/cluster/queue.js';
import {coordinator,meshCall} from '../src/cluster/service.js';

test('two independent mesh-mcp processes run one root graph in parallel over mTLS',{timeout:60000},async t=>{
  const deferred=[];
  const {file,cert}=fixture({after:fn=>deferred.push(fn)});
  const [s,a,b,x,y,z]=['server','A','B','requester','solverA','solverB'].map(cert);
  const pin=c=>new X509Certificate(fs.readFileSync(c.cert)).fingerprint256;
  const q=new Queue(file('queue.db'));
  q.admin('pair','A',pin(a));
  q.admin('pair','B',pin(b));
  fs.writeFileSync(file('ca'),[a,b].map(w=>fs.readFileSync(w.cert,'utf8')).join('\n'));
  const common={workspace:'live',kind:'test',devices:['A','B'],tools:[],budget:4};
  const server=coordinator({...s,ca:file('ca'),agents:[
    {...common,id:'requester',cert:x.cert,node:'A',skills:[],peers:['solverA','solverB'],root:true},
    {...common,id:'solverA',cert:y.cert,node:'A',skills:['solve'],peers:['requester'],budget:2},
    {...common,id:'solverB',cert:z.cert,node:'B',skills:['solve'],peers:['requester'],budget:2}
  ]},q);
  const children=[];
  t.after(async()=>{
    const exits=children.filter(child=>child.exitCode===null)
      .map(child=>{child.stdin.end();const ended=once(child,'exit');child.kill();return ended;});
    await Promise.allSettled(exits);
    server.closeAllConnections?.();
    server.close();
    try { q.db.close(); } catch {}
    for(const fn of deferred) fn();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base={url:'https://127.0.0.1:'+server.address().port,ca:s.cert};
  const ask=(method,args)=>meshCall({...base,...x},method,args);

  function agent(identity) {
    const cfg=file(identity.id+'.json');
    fs.writeFileSync(cfg,JSON.stringify({...base,...identity}));
    const child=spawn(process.execPath,[path.resolve('bin/cluster.js'),'mesh-mcp',cfg],{stdio:['pipe','pipe','inherit']});
    children.push(child);
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let id=0;
    const pending=new Map();
    const pump=(async()=>{
      for await (const line of lines) {
        const msg=JSON.parse(line);
        const resolve=pending.get(msg.id);
        if (resolve) {pending.delete(msg.id); resolve(msg);}
      }
    })();
    pump.catch(()=>{});
    const send=(method,params)=>new Promise(resolve=>{
      const next=++id;
      pending.set(next,resolve);
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:next,method,params})+'\n');
    });
    const call=async(name,args={})=>{
      const reply=await send('tools/call',{name,arguments:args});
      const payload=JSON.parse(reply.result.content[0].text);
      if (reply.result.isError) throw Error('denied '+name);
      return payload;
    };
    return {child,call,ready:async()=>{
      await send('initialize',{protocolVersion:'2025-06-18'});
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    }};
  }

  const solvers=[agent({id:'solverA',...y}),agent({id:'solverB',...z})];
  await Promise.all(solvers.map(s=>s.ready()));
  for(let i=0;i<80;i++){
    const online=(await ask('cluster.list_agents')).filter(p=>p.skills.includes('solve') && p.online);
    if(online.length===2) break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  const [first,second]=await Promise.all([
    ask('agent.delegate',{skill:'solve',key:'left',text:'left branch'}),
    ask('agent.delegate',{skill:'solve',key:'right',text:'right branch'})
  ]);
  assert.notEqual(first.agent,second.agent);

  const claims=await Promise.all(solvers.map(s=>s.call('agent.claim')));
  assert.deepEqual(claims.map(c=>c.job).sort(),[first.job,second.job].sort());
  const started=Date.now();
  await Promise.all(claims.map((claim,i)=>solvers[i].call('agent.progress',
    {job:claim.job,key:'p',text:'running'})));
  // Both processes hold a running job at the same time.
  assert.equal(q.db.prepare("SELECT count(*) AS n FROM jobs WHERE state='running'").get().n,2);
  await new Promise(resolve=>setTimeout(resolve,300));
  await Promise.all(claims.map((claim,i)=>solvers[i].call('agent.complete',
    {job:claim.job,key:'c',text:'done-'+i,ok:true})));

  const results=await Promise.all([first.job,second.job].map(job=>ask('agent.get_status',{job})));
  const proof=q.db.prepare("SELECT job,type,at FROM mesh_events ORDER BY at,rowid").all();
  const lastStart=Math.max(...proof.filter(e=>e.type==='TASK_PROGRESS').map(e=>e.at));
  const firstEnd=Math.min(...proof.filter(e=>e.type==='TASK_RESULT').map(e=>e.at));
  console.log({states:results.map(r=>r.state),overlapMs:firstEnd-lastStart,elapsedMs:Date.now()-started,
    types:proof.map(e=>e.type)});
  assert.ok(results.every(r=>r.state==='done'));
  assert.ok(firstEnd>lastStart);
});
