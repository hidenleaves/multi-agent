import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {X509Certificate,createHash} from 'node:crypto';
import {Queue} from './queue.js';
import {coordinator,exchange,execute,enroll} from './service.js';

function openssl() {
  if (process.env.OPENSSL) return process.env.OPENSSL;
  if (process.platform === 'win32') {
    const git = execFileSync('where.exe',['git.exe'],{encoding:'utf8'}).split('\n')[0].trim();
    const bundled = path.resolve(path.dirname(git),'../usr/bin/openssl.exe');
    if (fs.existsSync(bundled)) return bundled;
  }
  return 'openssl';
}

const fp = Array(32).fill('AA').join(':');
test('leases expire, reject stale and foreign results, bound retries',()=>{
  const q = new Queue(':memory:');
  q.admin('pair','B',fp);
  const other = fp.replaceAll('A','B');
  q.admin('pair','C',other);
  assert.throws(()=>q.admin('submit','B','shell'));
  q.admin('submit','B','resources');
  const poll = (now,receipt)=>q.poll(fp,['resources'],receipt,now);
  q.admin('pause','B');
  assert.deepEqual(poll(0),{});
  q.admin('resume','B');
  const first = poll(1);
  const receipt = {...first,ok:true,output:'test'};
  assert.equal(q.poll(other,[],receipt,2).accepted,false);
  assert.deepEqual(poll(3),{});
  assert.notEqual(poll(31000).token,first.token);
  assert.equal(poll(32000,receipt).accepted,false);
  poll(62000);
  assert.deepEqual(poll(93000),{});
  assert.equal(q.status().jobs[0].state,'failed');
  q.db.close();
});

test('real TLS worker hashes local project file after queue restart', {timeout:20000},async t=>{
  const {file,cert} = fixture(t);
  const a=cert('A'), b=cert('B'), c=cert('C');
  const db=file('queue.db');
  let q = new Queue(db);
  q.admin('pair','B',new X509Certificate(fs.readFileSync(b.cert)).fingerprint256);
  q.admin('submit','B','sha256');
  q.db.close();
  q=new Queue(db);
  let server=coordinator({...a,ca:b.cert},q);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  let proc;
  try {
    const config={...b,ca:a.cert,url:'https://127.0.0.1:'+server.address().port,
      file:path.resolve('package.json'),pauseFile:file('pause')};
    await assert.rejects(exchange({...config,...c}));
    await assert.rejects(exchange({...config,ca:c.cert}));
    fs.writeFileSync(file('worker.json'),JSON.stringify(config));
    proc=spawn(process.execPath,['bin/cluster.js','worker',file('worker.json')],{stdio:'inherit'});
    for(let n=0;n<80 && q.status().jobs[0].state!=='done';n++) await sleep(100);
    const job=q.status().jobs[0];
    assert.equal(job.state,'done');
    assert.equal(job.result,createHash('sha256').update(fs.readFileSync(config.file)).digest('hex'));
    const port=server.address().port;
    server.close();
    await once(server,'close');
    q.db.close();
    await sleep(1600);
    q=new Queue(db);
    q.admin('submit','B','resources');
    server=coordinator({...a,ca:b.cert},q);
    server.listen(port,'127.0.0.1');
    await once(server,'listening');
    for(let n=0;n<60 && q.status().jobs[1].state!=='done';n++) await sleep(100);
    assert.ok(JSON.parse(q.status().jobs[1].result).cpus>0);
    q.admin('revoke','B');
    await assert.rejects(exchange(config));
    assert.equal((await execute({}, {tool:'shell'})).ok,false);
  } finally {
    if (proc && proc.exitCode===null) {proc.kill();await once(proc,'exit');}
    server.close();
    q.db.close();
  }
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'collab-'));
  const file = name=>path.join(dir,name);
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  function cert(name) {
    const key=file(name+'.key'), cert=file(name+'.crt');
    execFileSync(openssl(),['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
      '-nodes','-subj','/CN='+name,'-addext','subjectAltName=IP:127.0.0.1','-days','1','-keyout',key,'-out',cert],{stdio:'pipe'});
    return {key,cert};
  }
  return {file,cert};
}

test('invite expiry, withdrawal, rotation and retired keys', t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.db.close());
  const code=q.admin('invite','B',fp);
  assert.throws(()=>q.enroll(fp,code,Date.now()+300001));
  const second=q.admin('invite','B',fp);
  assert.throws(()=>q.enroll(fp,code));
  q.admin('withdraw','B');
  assert.throws(()=>q.enroll(fp,second));
  q.admin('pair','B',fp);
  q.admin('revoke','B');
  assert.throws(()=>q.admin('invite','C',fp));
  assert.throws(()=>q.admin('pair','C',fp));
  assert.ok(!JSON.stringify(q.status()).includes(code));
});

test('mTLS invitation, concurrent leases, ACK loss and cross-device join', {timeout:20000}, async t=>{
  let server,q;
  t.after(()=>{server?.close();q?.db.close();});
  const {file,cert}=fixture(t);
  const a=cert('A'), b=cert('B'), c=cert('C');
  const ca=file('workers.pem'), db=file('coordinator.db');
  fs.writeFileSync(ca,[b,c].map(x=>fs.readFileSync(x.cert,'utf8')).join('\n'));
  fs.writeFileSync(file('a.json'),JSON.stringify({db}));
  const cli=(action,...args)=>execFileSync(process.execPath,
    ['bin/cluster.js',action,file('a.json'),...args],{encoding:'utf8'}).trim();
  q=new Queue(db);
  server=coordinator({...a,ca},q);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');

  const url='https://127.0.0.1:'+server.address().port;
  const clients=[b,c].map(x=>({...x,ca:a.cert,url}));
  const code=cli('invite','B',b.cert);
  await assert.rejects(exchange(clients[0]));
  await assert.rejects(enroll(clients[1],code));
  assert.deepEqual(await enroll(clients[0],code),{id:'B'});
  await assert.rejects(enroll(clients[0],code));
  const clientPath=file('client.json');
  fs.writeFileSync(clientPath,JSON.stringify(clients[1]));
  const invite=cli('invite','C',c.cert);
  const enrollment=spawn(process.execPath,['bin/cluster.js','enroll',clientPath],{stdio:['pipe','pipe','inherit']});
  let response='';
  enrollment.stdout.on('data',bytes=>{response+=bytes;});
  const closed=once(enrollment,'close');
  enrollment.stdin.end(invite+'\r\n');
  assert.equal((await closed)[0],0);
  assert.deepEqual(JSON.parse(response),{id:'C'});
  fs.writeFileSync(file('dag.json'),JSON.stringify([
    {id:'join',node:'B',tool:'resources',dependsOn:['left','right'],priority:9},
    {id:'left',node:'B',tool:'resources'},
    {id:'right',node:'C',tool:'resources'}
  ]));
  const {jobs}=JSON.parse(cli('dag',file('dag.json')));
  const leases=await Promise.all(clients.map(x=>exchange(x)));
  assert.deepEqual(leases.map(x=>x.job),[jobs.left,jobs.right]);
  assert.equal(q.status().jobs.filter(x=>x.state==='running').length,2);
  const [left,right]=await Promise.all(clients.map((x,i)=>execute(x,leases[i])));
  for(let i=0;i<2;i++) assert.equal((await exchange(clients[0],left)).accepted,true);
  assert.equal((await exchange(clients[0],{...left,output:'changed'})).accepted,false);
  assert.deepEqual(await exchange(clients[0]),{});
  await exchange(clients[1],right);
  const final=await exchange(clients[0]);
  assert.equal(final.job,jobs.join);
  await exchange(clients[0],await execute(clients[0],final));
  assert.ok(q.status().jobs.every(x=>x.state==='done' && x.attempt===1));
  assert.equal(q.status().audit.filter(x=>x.event==='done').length,3);

  // Run the same graph end to end through two independent daemon processes.
  const run=JSON.parse(cli('dag',file('dag.json')));
  const workers=[];
  try {
    for (const [i,client] of clients.entries()) {
      const config=file('worker-'+i+'.json');
      fs.writeFileSync(config,JSON.stringify({...client,pauseFile:file('pause-'+i)}));
      workers.push(spawn(process.execPath,['bin/cluster.js','worker',config],{stdio:'inherit'}));
    }
    for(let i=0;i<80 && q.status().jobs.some(x=>x.state!=='done');i++) await sleep(100);
    const completed=q.status().jobs.filter(x=>Object.values(run.jobs).includes(x.id));
    assert.equal(completed.length,3);
    assert.ok(completed.every(x=>x.state==='done' && x.attempt===1 && JSON.parse(x.result).cpus>0));
  } finally {
    await Promise.all(workers.map(async proc=>{
      if(proc.exitCode===null) {
        const end=once(proc,'exit');
        proc.kill();
        await end;
      }
    }));
  }
});

test('halt cancels leases and invitations and survives coordinator restart',t=>{
  const {file}=fixture(t);
  const db=file('queue.db');
  let q=new Queue(db);
  try {
    q.admin('pair','B',fp);
    const other=fp.replaceAll('A','B');
    const code=q.admin('invite','C',other);
    q.admin('submit','B','resources');
    q.admin('submit','B','resources');
    const lease=q.poll(fp,['resources']);
    assert.equal(q.admin('halt').changes,2);
    q.db.close();
    q=new Queue(db);
    assert.ok(q.status().halted);
    assert.throws(()=>q.admin('submit','B','resources'));
    assert.equal(q.poll(fp,[],{...lease,ok:true,output:'late'}).accepted,false);
    q.admin('unhalt');
    assert.throws(()=>q.enroll(other,code));
    assert.deepEqual(q.poll(fp,['resources']),{});
    assert.ok(q.status().jobs.every(x=>x.state==='cancelled'));
    q.admin('submit','B','resources');
    assert.equal(q.poll(fp,['resources']).tool,'resources');
  } finally { q.db.close(); }
});
