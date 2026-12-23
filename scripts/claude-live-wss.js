import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {fixture} from './tls-fixture.js';
import {Queue} from '../src/cluster/queue.js';
import {fingerprint} from '../src/cluster/mailbox.js';
import {relay} from '../src/cluster/relay.js';
import {openDesktopLink} from '../src/cluster/desktop-link.js';

test('one explicitly authorized live Claude CLI question over loopback WSS',{timeout:90000},async t=>{
  const {file,cert}=fixture(t);
  const a=cert('A'),b=cert('B'),r=cert('relay');
  const server=relay({...r,controller:a.cert,worker:b.cert});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const common={relay:'wss://127.0.0.1:'+server.address().port+'/pair',relayCA:r.cert};
  const db=file('cluster.db'),q=new Queue(db);
  q.admin('pair','B',fingerprint(b.cert));
  const link=openDesktopLink({...common,...a,role:'A',ca:b.cert,db,pauseFile:file('STOP')},'codex');
  const children=[];
  function start(args){
    const p=spawn(process.execPath,args,{windowsHide:true,env:{...process.env,MULTI_AGENT_DIR:file('.')}});
    children.push(p);
    p.stdout.on('data',buf=>t.diagnostic(buf.toString().trim()));
    p.stderr.on('data',buf=>t.diagnostic(buf.toString().slice(0,200)));
    return p;
  }
  async function until(fn,limit=100){
    for(let i=0;i<limit;i++){if(fn())return;await sleep(100);}
    assert.fail('timeout '+fn);
  }
  try{
    writeFileSync(file('b.json'),JSON.stringify({...common,...b,url:'https://127.0.0.1',ca:a.cert,pauseFile:file('pause')}));
    start(['bin/cluster.js','relay-worker',file('b.json')]);
    await until(()=>link.status().dir.fresh);
    const p=start(['bin/claude-live.js','B','codex','--allow-questions','1']);
    await until(()=>link.status().dir.peer.some(x=>x.id==='claude'));
    const before=Date.now();
    const id=link.send('claude','只回复 LIVE-832',null,true);
    await until(()=>link.box.direct.history('codex').some(x=>x.reply===id&&x.text.includes('LIVE-832')),680);
    t.diagnostic('ask to reply ms: '+(Date.now()-before));
    await until(()=>p.exitCode!==null);
    assert.equal(p.exitCode,0);
  }finally{
    for(const p of children)if(p.exitCode===null){const done=once(p,'close');p.kill();await done;}
    await link.close();q.db.close();server.close();
  }
});
