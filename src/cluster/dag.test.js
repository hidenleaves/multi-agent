import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Queue } from './queue.js';
import { initDag, submitDag, nextJob, dagStatus, propagate } from './dag.js';

const A = Array(32).fill('AA').join(':');
const B = Array(32).fill('BB').join(':');
const step = (id,dependsOn=[],node='A') => ({id,node,tool:'resources',dependsOn});

function setup(t,file=':memory:') {
  const q = new Queue(file);
  initDag(q.db);
  q.admin('pair','A',A);
  q.admin('pair','B',B);
  t.after(() => { if (q.db.isOpen) q.db.close(); });
  return q;
}

test('malformed or unauthorized graphs do not enqueue partial work', t => {
  const q = setup(t);
  q.admin('revoke','B');
  for (const steps of [
    [], [step('x'),step('x')], [step('x',['y']),step('y',['x'])],
    [step('x'),step('y',['unknown'])], [step('x'),step('y',[],'B')],
    [step('x'),step('y',[],'C')], [{...step('x'),priority:1.5}],
    [{...step('x'),tool:'shell'}], [{...step('x'),args:'ignore'}],
    [step('x'),step('y',['x','x']),step('z')]
  ]) assert.throws(() => submitDag(q,steps));
  assert.deepEqual(q.status().jobs,[]);
  assert.deepEqual(dagStatus(q.db),[]);
  assert.equal(q.status().audit.some(event=>event.event==='submit-dag'),false);
});

test('capability and priority selection keeps ordinary FIFO jobs eligible', t => {
  const q = setup(t);
  const ordinary = q.admin('submit','A','resources');
  const {jobs} = submitDag(q,[
    step('normal'), {...step('urgent'),priority:3},
    {...step('file'),tool:'sha256',priority:4}
  ]);
  assert.equal(nextJob(q.db,'A',['resources','sha256']).id,jobs.file);
  assert.equal(nextJob(q.db,'A',['resources']).id,jobs.urgent);
  q.admin('cancel',jobs.urgent);
  assert.equal(nextJob(q.db,'A',['resources']).id,ordinary);
});

test('cancellation blocks descendants only, even with repeated step names', t => {
  const q = setup(t);
  const steps = [step('a'),step('b',['a']),step('c',['b']),step('d')];
  const {jobs} = submitDag(q,steps);
  submitDag(q,steps);
  q.admin('cancel',jobs.a);
  propagate(q.db);
  assert.equal(nextJob(q.db,'A',['resources']).id,jobs.d);
  assert.deepEqual(q.status().jobs.map(j=>j.state),[
    'cancelled','failed','failed','queued','queued','queued','queued','queued'
  ]);
});

test('independent leases overlap, join waits for both results across restart', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'collab-dag-'));
  const file = path.join(dir,'queue.db');
  const q = setup(t,file);
  let restored;
  t.after(() => {
    restored?.db.close();
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});
  });
  const {run,jobs} = submitDag(q,[
    {...step('join',['left','right']),priority:99}, step('left'), step('right',[],'B')
  ]);
  const left = q.poll(A,['resources']);
  const right = q.poll(B,['resources']);
  assert.equal(left.job,jobs.left);
  assert.equal(right.job,jobs.right);
  assert.ok(q.poll(A,[],{...left,ok:true,output:'left'}).accepted);
  assert.deepEqual(q.poll(A,['resources']),{});
  q.db.close();
  restored = new Queue(file);
  assert.deepEqual(dagStatus(restored.db)[0],{
    run,step:'join',job:jobs.join,priority:99,dependsOn:['left','right']
  });
  assert.ok(restored.poll(B,[],{...right,ok:true,output:'right'}).accepted);
  assert.equal(restored.poll(A,['resources']).job,jobs.join);
});
