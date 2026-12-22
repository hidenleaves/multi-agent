import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import fs from 'node:fs';
import {fixture} from '../../scripts/tls-fixture.js';
import {Queue} from './queue.js';
import {fingerprint,Mailbox} from './mailbox.js';
import {relay} from './relay.js';
import {pairedConfig,openDesktopLink} from './desktop-link.js';

async function until(check){
  for(let i=0;i<120;i++){if(check())return;await sleep(100);}
  assert.fail('timeout: '+check);
}
test('desktop WSS: receipts, pause, reconnect, revoke, no job execution',{timeout:40000},async t=>{
  const {cert,file}=fixture(t);
  const a=cert('A'),b=cert('B'),r=cert('relay');
  const server=relay({...r,controller:a.cert,worker:b.cert});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='wss://127.0.0.1:'+server.address().port+'/pair';
  const q=new Queue(file('cluster.db'));
  let x,y;
  try{
    q.admin('pair','B',fingerprint(b.cert));
    q.admin('submit','B','sha256');
    fs.writeFileSync(file('a.json'),JSON.stringify({key:'A.key',cert:'A.crt',ca:'B.crt',db:'cluster.db'}));
    fs.writeFileSync(file('b.json'),JSON.stringify({key:'B.key',cert:'B.crt',ca:'A.crt',url:'https://127.0.0.1',pauseFile:'STOP'}));
    assert.throws(()=>pairedConfig(file('a.json'),url.replace('wss:','ws:')));
    const A=pairedConfig(file('a.json'),url),B=pairedConfig(file('b.json'),url);
    let changes=0;
    x=openDesktopLink(A,'codex');y=openDesktopLink(B,'workbuddy',()=>changes++);
    const ready=()=>x.status().dir.fresh&&y.status().dir.fresh;
    await until(ready);
    assert.ok(x.status().realtime&&y.status().realtime);
    await sleep(200);
    const before=changes,start=performance.now();
    const id=x.send('workbuddy','ping');
    await until(()=>y.box.direct.history('workbuddy').length===1);
    assert.ok(changes>before);
    assert.ok(performance.now()-start<2000,'A should wake B before heartbeat');
    await sleep(200);
    const replyStart=performance.now();
    y.send('codex','pong',id);
    await until(()=>x.box.direct.history('codex').some(m=>m.text==='pong'&&m.reply===id));
    assert.ok(performance.now()-replyStart<2000,'B should interrupt idle wait');
    await sleep(200);
    const external=new Mailbox(A);
    const burstStart=performance.now();
    try{
      for(let i=0;i<5;i++)external.direct.send('codex','workbuddy','mcp-'+i);
    }finally{external.close();}
    await until(()=>x.box.direct.history('codex').every(m=>m.delivered));
    const elapsed=Math.round(performance.now()-burstStart);
    t.diagnostic('5 external writes through final receipt: '+elapsed+'ms');
    assert.ok(elapsed<4000,'external outbox should drain before heartbeat');
    assert.deepEqual(y.box.direct.history('workbuddy').slice(2).map(m=>m.text),
      ['mcp-0','mcp-1','mcp-2','mcp-3','mcp-4']);
    q.admin('pause','B');
    assert.throws(()=>x.send('workbuddy','blocked'));
    await until(()=>y.status().paused);
    q.admin('resume','B');
    await until(ready);
    fs.writeFileSync(B.pauseFile,'');
    assert.throws(()=>y.send('codex','blocked'));
    fs.unlinkSync(B.pauseFile);
    await y.close();y=null;
    await until(()=>!x.status().dir.fresh);
    assert.throws(()=>x.send('workbuddy','offline'));
    // Simulate a committed outbox entry that missed the last transport session.
    const queued=x.box.direct.send('codex','workbuddy','retry once');
    y=openDesktopLink(B,'workbuddy');
    await until(ready);
    await until(()=>x.box.direct.history('codex').some(m=>m.id===queued&&m.delivered));
    assert.equal(y.box.direct.history('workbuddy').length,8);
    assert.equal(y.box.direct.history('workbuddy').filter(m=>m.id===queued).length,1);
    assert.equal(q.status().jobs[0].state,'queued');
    q.admin('revoke','B');
    assert.throws(()=>x.send('workbuddy','blocked'));
    await until(()=>!y.status().dir.fresh);
  }finally{
    await Promise.all([x?.close(),y?.close()]);q.db.close();server.close();
  }
});
