import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import {X509Certificate,createHash} from 'node:crypto';
import {fixture} from '../../scripts/tls-fixture.js';
import {relay,session,client} from './relay.js';
import {Queue} from './queue.js';
import {execute} from './service.js';

test('WSS relay preserves paired identity, native hash and receipt', {timeout:12000},async t=>{
  const {cert,file}=fixture(t);
  const a=cert('A'), b=cert('B'), r=cert('relay');
  const server=relay({...r,controller:a.cert,worker:b.cert});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const common={relay:'wss://127.0.0.1:'+server.address().port+'/pair',relayCA:r.cert};
  const cfg={...common,...b,ca:a.cert,url:'https://127.0.0.1',file:file('challenge')};
  fs.writeFileSync(cfg.file,'hello');
  await assert.rejects(client({...cfg,relay:'ws://localhost/pair'}));
  await assert.rejects(client({...cfg,...cert('unpaired')}));
  const q=new Queue(':memory:');
  t.after(()=>q.db.close());
  q.admin('pair','B',new X509Certificate(fs.readFileSync(b.cert)).fingerprint256);
  q.admin('submit','B','sha256');
  const serving=session({...common,...a,ca:b.cert},q);
  serving.catch(()=>{});
  const link=await client(cfg);
  try {
    const paired={id:'B',version:1,paused:false,halted:false};
    assert.deepEqual(await link.hello(),paired);
    q.admin('pause','B');
    assert.deepEqual(await link.hello(),{...paired,paused:true});
    assert.equal(q.status().jobs[0].state,'queued');
    assert.equal(q.devices()[0].online,false);
    q.admin('resume','B');
    const job=await link.poll(['sha256']);
    assert.equal(job.tool,'sha256');
    const result=await execute(cfg,job);
    assert.equal((await link.poll([],result)).accepted,true);
    q.admin('revoke','B');
    await assert.rejects(link.hello());
    assert.match(JSON.stringify(q.status().jobs),new RegExp(createHash('sha256').update('hello').digest('hex')));
  } finally { link.close(); await serving.catch(e=>console.log(e.message)); }
});

test('CLI relay, controller and worker complete both tasks', {timeout:20000},async t=>{
  const {spawn}=await import('node:child_process');
  const {setTimeout:sleep}=await import('node:timers/promises');
  const cleanup=[];
  t.after(async()=>{for (const stop of cleanup.reverse()) await stop();});
  const {file,cert}=fixture(t);
  const a=cert('A'), b=cert('B'), r=cert('relay');
  const q=new Queue(file('jobs.db'));
  cleanup.push(()=>q.db.close());
  q.admin('pair','B',new X509Certificate(fs.readFileSync(b.cert)).fingerprint256);
  for (const tool of ['resources','sha256']) q.admin('submit','B',tool);
  fs.writeFileSync(file('challenge'),'local');
  const logs=[];
  function start(action,config) {
    const path=file(action+'.json');
    fs.writeFileSync(path,JSON.stringify(config));
    const p=spawn(process.execPath,['bin/cluster.js',action,path],{windowsHide:true});
    p.stderr.on('data',chunk=>logs.push(chunk.toString()));
    cleanup.push(async ()=>{ if (p.exitCode===null && !p.signalCode) {
      const done=once(p,'close'); p.kill(); await done;
    }});
    return p;
  }
  const server=start('relay',{...r,host:'127.0.0.1',port:0,controller:a.cert,worker:b.cert});
  const [out]=await once(server.stdout,'data');
  const port=out.toString().match(/port: (\d+)/)[1];
  const common={relay:'wss://127.0.0.1:'+port+'/pair',relayCA:r.cert};
  start('relay-serve',{...common,...a,ca:b.cert,db:file('jobs.db')});
  start('relay-worker',{...common,...b,ca:a.cert,url:'https://127.0.0.1',pauseFile:file('pause'),file:file('challenge')});
  for (let i=0;i<100;i++) {
    if (q.status().jobs.every(job=>job.state==='done')) return;
    await sleep(100);
  }
  assert.fail(logs.join(' '));
});
