import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable,PassThrough} from 'node:stream';
import {fixture} from '../../scripts/tls-fixture.js';
import {Mailbox} from './mailbox.js';
import {serveInbox} from './inbox-mcp.js';

test('session inbox limits routes, rejects replay, and delivers one authorized reply',async t=>{
  const boxes=[];
  t.after(()=>boxes.forEach(b=>b.close()));
  const {file,cert}=fixture(t);
  const a=cert('A'),b=cert('B');
  const x=new Mailbox({...a,ca:b.cert,db:file('a')});
  const y=new Mailbox({...b,ca:a.cert,db:file('b')});
  boxes.push(x,y);
  x.directory.register('codex',['chat']);
  x.directory.register('other',['chat']);
  y.directory.register('claude',['chat']);
  x.directory.receive(y.directory.local());
  y.directory.receive(x.directory.local());
  x.direct.ask('codex','claude','API only');
  x.direct.send('other','claude','different sender');
  const id=x.direct.send('codex','claude','你好');
  for(let i=0;i<3;i++) x.direct.accept({ack:y.direct.accept(x.direct.packet())});
  async function check(paused=false) {
    const frames=[{id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}},
      {method:'notifications/initialized'},{id:2,method:'tools/call',params:{name:'relay_new'}}];
    const input=Readable.from(frames.map(f=>JSON.stringify({jsonrpc:'2.0',...f})+'\n'));
    const output=new PassThrough();
    let log='';
    output.on('data',c=>log+=c);
    await serveInbox(y,'claude','codex',()=>paused,input,output);
    const result=JSON.parse(log.trim().split('\n').at(-1)).result;
    if (paused) return result.isError;
    return JSON.parse(result.content[0].text).messages;
  }
  assert.equal(await check(true),true);
  const notices=await check();
  assert.deepEqual(notices.map(x=>x.id),[id]);
  assert.equal('text' in notices[0],false);
  assert.deepEqual(await check(),[]);
  const reply={name:'relay_reply',arguments:{id,text:'收到'}};
  const packets=[['initialize',{protocolVersion:'2025-06-18'}],['notifications/initialized'],
    ['tools/list'],['tools/call',{name:'relay_inbox'}],['tools/call',{name:'agent.delegate'}],
    ['tools/call',reply],['tools/call',reply],['tools/call',{name:'relay_inbox'}]];
  const input=Readable.from(packets.map(([method,params],i)=>JSON.stringify({
    jsonrpc:'2.0',id:i===1?undefined:i,method,params})+'\n'));
  const output=new PassThrough();
  let log='';
  output.on('data',c=>log+=c);
  await serveInbox(y,'claude','codex',()=>false,input,output);
  const rows=log.trim().split('\n').map(s=>JSON.parse(s));
  assert.deepEqual(rows[1].result.tools.map(t=>t.name),['relay_new','relay_inbox','relay_reply']);
  const messages=i=>JSON.parse(rows[i].result.content[0].text).messages;
  assert.deepEqual(messages(2).map(m=>m.text),['你好']);
  assert.equal(rows[3].error.code,-32602);
  assert.equal(rows[4].result.isError,false);
  assert.equal(rows[5].result.isError,true);
  assert.deepEqual(messages(6),[]);
  x.direct.accept(y.direct.packet());
  assert.equal(x.direct.history('codex').at(-1).reply,id);
});

test('terminal watcher handles file events, restart and independent MCP notices', {timeout:8000}, async t=>{
  const {watchInbox}=await import('./watch-inbox.js');
  const {inbox}=await import('./inbox-mcp.js');
  const {setTimeout:sleep}=await import('node:timers/promises');
  const cleanup=[];
  t.after(()=>cleanup.reverse().forEach(fn=>fn()));
  const {file,cert}=fixture(t);
  const a=cert('A'),b=cert('B');
  const cfg={...b,ca:a.cert,db:file('b')};
  const x=new Mailbox({...a,ca:b.cert,db:file('a')});
  const y=new Mailbox(cfg), reader=new Mailbox(cfg);
  cleanup.push(()=>x.close(),()=>y.close(),()=>reader.close());
  x.directory.register('codex',['chat']);
  y.directory.register('workbuddy',['chat']);
  x.directory.receive(y.directory.local());
  y.directory.receive(x.directory.local());
  const events=[];
  const start=()=>watchInbox(reader,cfg.db+'.messages.db','workbuddy','codex',()=>false,e=>events.push(e));
  const stop=start();
  cleanup.push(stop);
  const id=x.direct.send('codex','workbuddy','secret text');
  y.direct.accept(x.direct.packet());
  for (let i=0;i<40 && !events.some(e=>e.messages?.length);i++) await sleep(100);
  stop();
  cleanup.push(start());
  assert.deepEqual(events.flatMap(e=>e.messages??[]).map(m=>m.id),[id]);
  assert.ok(!JSON.stringify(events).includes('secret text'));
  assert.equal(inbox(y,'workbuddy','codex',()=>false)('relay_new').messages[0].id,id);
});
