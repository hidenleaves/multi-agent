import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import {X509Certificate,createHash} from 'node:crypto';
import {fixture} from '../../scripts/tls-fixture.js';
import {relay,session,client} from './relay.js';
import {Queue} from './queue.js';
import {Mailbox} from './mailbox.js';
import {Assistant} from './assistant.js';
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
  const controller={...common,...a,ca:b.cert,db:file('a.db')};
  const serving=session(controller,q);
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
    const out=new Mailbox(controller);
    const inbox=new Mailbox({...cfg,pauseFile:file('pause')});
    try {
      const id=out.enqueue('你好，B');
      const aLease=out.directory.register('codex',['review']);
      inbox.directory.register('claude',['docs','test']);
      await link.poll([],undefined,inbox);
      assert.equal(inbox.history().length,0);
      q.admin('pause','B');
      await link.poll([],undefined,inbox);
      assert.equal(out.directory.list().fresh,false);
      assert.equal(inbox.history().length,0);
      q.admin('resume','B');
      await link.poll([],undefined,inbox);
      assert.equal(inbox.history()[0].body,'你好，B');
      assert.deepEqual(out.directory.list().peer,[{id:'claude',capabilities:['docs','test']}]);
      assert.deepEqual(inbox.directory.list().peer,[{id:'codex',capabilities:['review']}]);
      const directed=out.direct.send('codex','claude','请确认');
      await link.poll([],undefined,inbox);
      assert.equal(inbox.direct.history('claude')[0].text,'请确认');
      assert.deepEqual(inbox.direct.history('other'),[]);
      assert.equal(inbox.history().length,1);
      inbox.directory.register('other',['chat']);
      assert.throws(()=>inbox.direct.reply('other',directed,'冒名回复'));
      inbox.direct.reply('claude',directed,'确认');
      await link.poll([],undefined,inbox);
      assert.equal(out.direct.history('codex')[0].state,'replied');
      assert.equal(out.direct.history('codex')[1].text,'确认');
      assert.equal(inbox.direct.history('claude')[1].state,'delivered');
      const blocked=out.directory.register('away',['chat']);
      await link.poll([],undefined,inbox);
      inbox.direct.send('claude','away','等待上线');
      blocked.stop();
      inbox.direct.send('claude','codex','不被阻塞');
      await link.poll([],undefined,inbox);
      await link.poll([],undefined,inbox);
      assert.equal(out.direct.history('codex').at(-1).text,'不被阻塞');
      assert.deepEqual(out.direct.history('away'),[]);
      out.directory.register('helper',['chat']);
      inbox.directory.register('writer',['chat']);
      await link.poll([],undefined,inbox);
      out.direct.ask('helper','writer','测试问题');
      await link.poll([],undefined,inbox);
      const listener=new Assistant(inbox,'writer','helper');
      await listener.handle(listener.next(),true,async text=>'回复：'+text,new AbortController().signal);
      await link.poll([],undefined,inbox);
      assert.equal(out.direct.history('helper').at(-1).text,'回复：测试问题');
      assert.equal(listener.next(),undefined);
      assert.equal(new Assistant(out,'helper','writer').next(),undefined);
      aLease.stop();
      inbox.enqueue('已收到',id);
      await link.poll([],undefined,inbox);
      assert.equal(out.history()[0].state,'replied');
      assert.deepEqual(inbox.directory.list().peer.map(x=>x.id),['helper']);
      assert.equal(out.history()[1].body,'已收到');
      assert.equal(inbox.history()[1].state,'delivered');
    } finally { out.close(); inbox.close(); }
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

test('offline delivery survives restart, lost ACK and peer change',t=>{
  const {cert,file}=fixture(t);
  const a=cert('A'), b=cert('B'), c=cert('C');
  const config={...a,db:file('a'),ca:b.cert};
  let sender=new Mailbox(config);
  const id=sender.enqueue('offline');
  sender.close();
  sender=new Mailbox(config);
  const receiver=new Mailbox({...b,ca:a.cert,pauseFile:file('b')});
  const other=new Mailbox({...config,ca:c.cert});
  try {
    assert.equal(other.pending(),undefined);
    const message=sender.pending();
    assert.equal(receiver.accept({message}),id);
    assert.equal(receiver.accept({message}),id);
    assert.equal(receiver.history().length,1);
    assert.throws(()=>receiver.accept({message:{...message,body:'changed'}}));
    assert.throws(()=>receiver.enqueue('x'.repeat(4097)));
    assert.throws(()=>sender.enqueue('self reply',id));
    sender.accept({ack:id});
    assert.equal(sender.pending(),undefined);
    assert.equal(sender.history()[0].state,'delivered');
  } finally {sender.close();receiver.close();other.close();}
});
