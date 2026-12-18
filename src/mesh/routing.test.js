import test from 'node:test';
import assert from 'node:assert/strict';
import { Queue } from '../cluster/queue.js';
import { rankAgents,rankDevices,metrics } from './routing.js';

test('load precedes smoothed success, with deterministic ties and no mutation',()=>{
  const input=Object.freeze([
    {id:'busy',load:1,total:100,passed:100},
    {id:'poor',load:0,total:9,passed:1},
    {id:'new',load:0,total:0,passed:null},
    {id:'good',load:0,total:10,passed:9},
    {id:'another',load:0,total:NaN,passed:Infinity}
  ]);
  assert.deepEqual(rankAgents(input).map(a=>a.id),['good','another','new','poor','busy']);
  assert.equal(input[0].id,'busy');
  assert.deepEqual(rankAgents([]),[]);
});

test('device ranking ignores nonfinite values and uses heartbeat only for ties',()=>{
  const input=Object.freeze([
    {id:'busy',currentJob:'task',seen:400,capacity:1},
    {id:'invalid',seen:300,capacity:Infinity},
    {id:'older',seen:100,capacity:0.4},
    {id:'fresh',seen:200,capacity:0.4}
  ]);
  assert.deepEqual(rankDevices(input).map(n=>n.id),['fresh','older','invalid','busy']);
  assert.equal(input[0].id,'busy');
});

test('SQLite metrics use latest successful, recent, bounded report per device', t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.db.close());
  const insert=q.db.prepare('INSERT INTO jobs(id,node,tool,state,deadline,result) VALUES(?,?,?,?,?,?)');
  const now=Date.now();
  const data=JSON.stringify({cpus:16,free:50,total:100,private:'not exported'});
  insert.run('1','B','resources','done',now-100,data);
  insert.run('2','B','resources','failed',now,'{}');
  insert.run('3','B','sha256','running',now,null);
  insert.run('4','B','resources','queued',null,null);
  insert.run('5','B','sha256','cancelled',now,null);
  insert.run('6','C','resources','done',now-90000,data);
  assert.deepEqual(metrics(q.db,'B'),{load:2,total:2,passed:1,capacity:0.25});
  assert.deepEqual(metrics(q.db,'C'),{load:0,total:1,passed:1,capacity:0});
  assert.deepEqual(metrics(q.db,'D'),{load:0,total:0,passed:0,capacity:0});
  for(const [i,bad] of ['{','null','{"cpus":1e300,"free":1,"total":1}',
    '{"cpus":32,"free":2,"total":1}','{"cpus":32,"free":"1","total":1}'].entries()){
    insert.run('bad'+i,'B','resources','done',now+i,bad);
    assert.equal(metrics(q.db,'B').capacity,0);
  }
});
