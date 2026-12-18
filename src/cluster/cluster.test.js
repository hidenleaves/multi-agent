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
import {coordinator,exchange,execute} from './service.js';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'collab-'));
  const file = name=>path.join(dir,name);
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  function cert(name) {
    const key=file(name+'.key'), cert=file(name+'.crt');
    execFileSync(openssl(),['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
      '-nodes','-subj','/CN='+name,'-addext','subjectAltName=IP:127.0.0.1','-days','1','-keyout',key,'-out',cert],{stdio:'pipe'});
    return {key,cert};
  }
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
