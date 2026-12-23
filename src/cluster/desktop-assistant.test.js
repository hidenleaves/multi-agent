import test from 'node:test';
import assert from 'node:assert/strict';
import {Mailbox} from './mailbox.js';
import {autoReply} from './desktop-assistant.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function setup(t){
  const root=mkdtempSync(join(tmpdir(),'paper-assistant-'));
  const a=Mailbox.desktop(join(root,'a'),'A'),b=Mailbox.desktop(join(root,'b'),'B');
  t.after(()=>{a.close();b.close();rmSync(root,{recursive:true,force:true,maxRetries:5});});
  a.directory.register('sender',['chat']);
  a.directory.register('other',['chat']);
  b.directory.register('desk',['chat']);
  a.directory.receive(b.directory.local());
  b.directory.receive(a.directory.local());
  const link={name:'desk',box:b,status:()=>({dir:b.directory.list(),paused:link.paused})};
  function send(text,from='sender',kind='ask'){
    const id=a.direct.send(from,'desk',text,null,kind);
    a.direct.accept({ack:b.direct.accept(a.direct.packet())});
    return id;
  }
  return {link,send,replies:()=>b.direct.history('desk').filter(m=>m.direction==='out')};
}

test('session grant excludes older questions, ordinary messages and other senders, serializes and caps calls',async t=>{
  const {link,send,replies}=setup(t);
  send('old');
  const calls=[];
  const runner=autoReply(link,'sender',async text=>{calls.push(text);return 'reply '+text;},()=>{});
  send('ordinary','sender','chat');
  send('untrusted','other');
  const ids=Array.from({length:12},(_,i)=>send(String(i)));
  link.paused=true;
  await runner.check();
  assert.equal(calls.length,0);
  link.paused=false;
  await Promise.all([runner.check(),runner.check()]);
  assert.deepEqual(calls,ids.slice(0,10).map((_,i)=>String(i)));
  assert.deepEqual(replies().map(m=>m.reply),ids.slice(0,10));
  assert.equal(runner.status().remaining,0);
  await runner.stop();
});

test('disable cancels generation and failure suspends the grant without retries',async t=>{
  const {link,send,replies}=setup(t);
  const run=fn=>autoReply(link,'sender',fn,()=>{});
  const first=run((_,signal)=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancel')))));
  send('cancel');
  first.check();
  await first.stop();
  const second=run(async()=>{throw Error('unavailable');});
  send('fail');
  await second.check();
  send('no retry');
  await second.check();
  assert.equal(second.status().error,true);
  assert.equal(second.status().remaining,9);
  assert.deepEqual(replies(),[]);
});

test('dedicated Claude keeps primary identity and rejects duplicate registrations',async t=>{
  const {attachClaude}=await import('./desktop-assistant.js');
  const {link}=setup(t);
  let wakes=0;
  link.syncDirectory=()=>wakes++;
  const attach=()=>attachClaude(link,'sender',async()=> 'ok',()=>{});
  const agent=attach();
  try {
    assert.equal(agent.status().dedicated,true);
    assert.deepEqual(link.box.directory.local().map(a=>a.id),['claude','desk']);
    assert.throws(attach);
  } finally {await agent.stop();}
  assert.equal(wakes,2);
  assert.deepEqual(link.box.directory.local().map(a=>a.id),['desk']);
});
