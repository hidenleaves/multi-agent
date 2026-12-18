import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {initEvents,emit,inbox,ack} from './events.js';

const input={type:'TASK_REQUEST',sender:'A:codex',recipient:'B:worker',job:'job-42',
  scope:{tool:'review',budget:2},key:'request:job-42',text:'review'};
function setup(t,file=':memory:') {
  const db=new DatabaseSync(file);
  initEvents(db);
  t.after(()=>{if(db.isOpen) db.close();});
  return db;
}

test('event delivery survives reopen, ack is private and replays stay acknowledged',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mesh-event-'));
  const file=path.join(dir,'events.db');
  const first=setup(t,file);
  const event=emit(first,input);
  first.close();
  const db=setup(t,file);
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  assert.deepEqual(inbox(db,input.recipient),[event]);
  assert.deepEqual(inbox(db,input.sender),[]);
  assert.equal(ack(db,input.sender,event.id),false);
  assert.deepEqual(emit(db,{...input,scope:{budget:2,tool:'review'}}),event);
  assert.throws(()=>emit(db,{...input,text:'replace'}),/conflict/);
  assert.throws(()=>emit(db,{...input,recipient:'C'}),/conflict/);
  assert.equal(ack(db,input.recipient,event.id),true);
  const acknowledged=emit(db,input);
  assert.ok(acknowledged.ackedAt>=event.at);
  assert.equal(ack(db,input.recipient,event.id),true);
  assert.deepEqual(emit(db,input),acknowledged);
  assert.deepEqual(inbox(db,input.recipient),[]);
  assert.notEqual(emit(db,{...input,sender:'C'}).id,event.id);
});

test('event expiry excludes delivery and late acknowledgement without refreshing retries',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const db=setup(t);
  const data={...input,ttlMs:100};
  const event=emit(db,data);
  t.mock.timers.tick(100);
  assert.deepEqual(inbox(db,input.recipient),[]);
  assert.equal(ack(db,input.recipient,event.id),false);
  assert.deepEqual(emit(db,data),event);
});

test('message log rolls back with jobs and rejects unsafe inputs',t=>{
  const db=setup(t);
  db.exec('BEGIN IMMEDIATE');
  emit(db,input);
  db.exec('ROLLBACK');
  for (const invalid of [{type:'POWER'}, {sender:1}, {key:''}, {parent:[]}, {ttlMs:0},
      {ttlMs:Infinity},{ttlMs:604800001},{recipient:' '},{text:'x'.repeat(513)},
      {scope:null},{scope:{mode:undefined}},{scope:JSON.parse('{"__proto__":{}}')}])
    assert.throws(()=>emit(db,{...input,...invalid}));
  assert.deepEqual(inbox(db,input.recipient),[]);
});

test('bounded batches preserve order for all event types including escaped payloads',t=>{
  const db=setup(t);
  const types=['TASK_REQUEST','TASK_ACCEPTED','TASK_REJECTED','TASK_PROGRESS','TASK_RESULT',
    'HELP_REQUEST','REVIEW_REQUEST','REVIEW_RESULT','ARTIFACT_READY','APPROVAL_REQUIRED','TASK_CANCELLED'];
  for (const type of types) emit(db,{...input,type,key:type,text:'\u0001'.repeat(512)});
  const seen=[];
  for (let n=0;n<types.length;n++) {
    const page=inbox(db,input.recipient);
    if (!page.length) break;
    assert.ok(page.length<=3 && Buffer.byteLength(JSON.stringify(page))<=7500);
    for(const event of page) {
      seen.push(event.type);
      ack(db,input.recipient,event.id);
    }
  }
  assert.deepEqual(seen,types);
});
