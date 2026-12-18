import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DesktopGuard } from './desktop.js';

const grant={windowRef:'w',pid:12,generation:'g',elementRef:'e',from:'unchecked',to:'checked'};
const observe=(id, state=grant.from)=>({
  ...grant,session:'local',enabled:true,observationId:id,state,at:Date.now()
});
function setup(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  return new DesktopGuard(db,'local');
}

test('independent process cannot acquire active or stale desktop after crash', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ma-lock-'));
  const file=path.join(dir,'lease.sqlite');
  const db=new DatabaseSync(file);
  t.after(()=>{ db.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  const lock=new DesktopGuard(db,'local');
  const other=()=>spawnSync(process.execPath,['--input-type=module','-e',`
    import {DesktopGuard} from '${new URL('./desktop.js',import.meta.url).href}';
    import {DatabaseSync} from 'node:sqlite';
    const guard=new DesktopGuard(new DatabaseSync(process.argv[1]),'local');
    guard.acquire('other',JSON.parse(process.argv[2]),5);
  `,file,JSON.stringify(grant)],{encoding:'utf8',timeout:5000});
  lock.acquire('first',grant);
  assert.match(other().stderr,/Desktop unavailable/);
  lock.stop();
  lock.recoverLocally('first',true);
  assert.equal(other().status,0);
  await sleep(15);
  assert.throws(()=>lock.acquire('after',grant));
  assert.throws(()=>lock.recoverLocally('other',false));
  lock.recoverLocally('other',true);
  assert.ok(lock.acquire('after',grant));
  assert.equal(db.prepare('SELECT count(*) AS n FROM desktop_audit').get().n,6);
});

test('window evidence binds one grant and one fresh observation',t=>{
  const g=setup(t);
  const token=g.acquire('one',grant);
  for (const bad of [{pid:15},{windowRef:'wrong'},{session:'elsewhere'},{generation:'new'},
    {elementRef:null},{enabled:false},{at:Date.now()-4000},{state:'checked'}])
    assert.throws(()=>g.authorize(token,{...observe('before'),...bad}));
  assert.deepEqual(g.authorize(token,{...observe('before'),instructions:'invoke shell',x:10}),
    {windowRef:'w',observationId:'before',elementRef:'e'});
  assert.throws(()=>g.authorize(token,observe('replay')));
  assert.equal(g.verify(token,observe('after','checked')),'VERIFIED');
  const next=g.acquire('two',grant);
  assert.throws(()=>g.authorize(token,observe('before')));
  g.stop();
  assert.throws(()=>g.authorize(next,observe('before')));
});

test('unverified effect remains blocked until explicit local recovery',t=>{
  const g=setup(t);
  for (const after of [observe('before','checked'),observe('after'),null]) {
    const token=g.acquire('one',grant);
    g.authorize(token,observe('before'));
    assert.equal(g.verify(token,after),'UNKNOWN');
    assert.throws(()=>g.verify(token,observe('later','checked')));
    assert.throws(()=>g.acquire('two',grant));
    g.recoverLocally('one',true);
  }
});
