import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {fixture} from './tls-fixture.js';
import {Queue} from '../src/cluster/queue.js';
import {fingerprint} from '../src/cluster/mailbox.js';
import {relay} from '../src/cluster/relay.js';
import {openDesktopLink} from '../src/cluster/desktop-link.js';
import {attachClaude,claudeReply,findClaude} from '../src/cluster/desktop-assistant.js';

test('PaperDesk: independent Claude and WorkBuddy on one WSS connection',{timeout:90000},async t=>{
  const {file,cert}=fixture(t);
  const a=cert('A'),b=cert('B'),r=cert('relay');
  const server=relay({...r,controller:a.cert,worker:b.cert});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const common={relay:'wss://127.0.0.1:'+server.address().port+'/pair',relayCA:r.cert};
  const db=file('cluster.db'),q=new Queue(db);
  q.admin('pair','B',fingerprint(b.cert));
  let x,y,agent;
  async function until(fn,n=120){
    while(n--){if(fn())return;await sleep(100);}
    assert.fail('timeout '+fn);
  }
  try {
    x=openDesktopLink({...common,...a,role:'A',ca:b.cert,db,pauseFile:file('STOP')},'codex');
    y=openDesktopLink({...common,...b,role:'B',ca:a.cert,url:'https://127.0.0.1',pauseFile:file('pause')},
      'workbuddy',()=>agent?.check());
    await until(()=>x.status().dir.fresh&&y.status().dir.fresh);
    const exe=findClaude();
    assert.ok(exe);
    agent=attachClaude(y,'codex',claudeReply(exe),()=>{});
    await until(()=>x.status().dir.peer.length===2);
    x.send('workbuddy','普通消息');
    const start=Date.now();
    const id=x.send('claude','只回复 DESK-924',null,true);
    await until(()=>agent.status().error||x.box.direct.history('codex').some(m=>m.reply===id&&m.text.includes('DESK-924')),650);
    assert.equal(agent.status().error,false);
    t.diagnostic('Claude reply ms: '+(Date.now()-start));
    assert.equal(agent.status().remaining,9);
    assert.equal(y.box.direct.history('workbuddy').length,1);
    await agent.stop();
    await until(()=>x.status().dir.peer.length===1);
    assert.equal(x.status().dir.peer[0].id,'workbuddy');
  }finally{
    await agent?.stop();
    await Promise.all([x?.close(),y?.close()]);
    q.db.close();server.close();
  }
});
