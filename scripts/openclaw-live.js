import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {X509Certificate} from 'node:crypto';
import {fixture} from './tls-fixture.js';
import {providers} from '../src/providers/registry.js';
import {coordinator} from '../src/cluster/service.js';
import {Queue} from '../src/cluster/queue.js';
import {submitDag} from '../src/cluster/dag.js';

test('Windows OpenClaw release components + mTLS Worker + SQLite DAG', {timeout:30000}, async t=>{
  const {file,cert}=fixture(t);
  const openclaw={port:Number(process.argv[2]),allowDeviceInfo:true,tokenFile:file('key')};
  let key='';
  for await(const part of process.stdin) key+=part;
  fs.writeFileSync(file('key'),'x'.repeat(40));
  const registry=providers({openclaw});
  assert.equal((await registry.discover())[1].error,'DENIED');
  fs.writeFileSync(file('key'),key.trim());
  const report=await registry.discover(true);
  console.log(report);
  assert.deepEqual(report[1].capabilities,['openclaw.device.info']);
  const a=cert('A'), b=cert('B');
  const q=new Queue(file('jobs.db'));
  const server=coordinator({...a,ca:b.cert},q);
  let child;
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    q.admin('pair','B',new X509Certificate(fs.readFileSync(b.cert)).fingerprint256);
    const {jobs}=submitDag(q,[
      {id:'before',node:'B',tool:'resources'},
      {id:'info',node:'B',tool:'openclaw.device.info',dependsOn:['before']},
      {id:'after',node:'B',tool:'resources',dependsOn:['info']}
    ]);
    fs.writeFileSync(file('worker.json'),JSON.stringify({...b,ca:a.cert,openclaw,
      url:'https://127.0.0.1:'+server.address().port,pauseFile:file('pause')}));
    child=spawn(process.execPath,['bin/cluster.js','worker',file('worker.json')],{stdio:'inherit'});
    for(let i=0;i<150 && q.status().jobs.some(x=>['queued','running'].includes(x.state));i++) await sleep(100);
    const status=q.status();
    console.log(status.jobs.map(x=>[x.provider,x.state,x.attempt]));
    assert.ok(status.jobs.every(x=>x.state==='done' && x.attempt===1));
    const result=JSON.parse(status.jobs.find(x=>x.id===jobs.info).result);
    assert.deepEqual(result,{systemName:'Windows'});
    console.log(result);
    assert.equal(status.nodes.length,1);
    const [device]=q.devices();
    assert.equal(device.id,'B');
    assert.equal(device.online,true);
    assert.deepEqual(device.capabilities.map(x=>x.provider),['native','openclaw']);
    console.log(device.capabilities);
    assert.ok(!JSON.stringify(status).includes(key.trim()));
  } finally {
    if(child && child.exitCode===null) { const ended=once(child,'exit'); child.kill(); await ended; }
    server.close();
    q.db.close();
  }
});
