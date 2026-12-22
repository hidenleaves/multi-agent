import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Directory} from './directory.js';

test('agent leases expire, isolate peers and cannot displace another registration',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const d=new Directory({db,scope:'one'});
  const other=new Directory({db,scope:'two'});
  const lease=d.register('codex',['review'],0);
  assert.throws(()=>d.register('codex',['test'],1));
  assert.equal(lease.beat(4000),true);
  assert.equal(d.local(18000).length,1);
  assert.equal(d.local(19000).length,0);
  const next=d.register('codex',['chat'],19000);
  lease.stop();
  assert.equal(lease.beat(19001),false);
  assert.equal(next.beat(19001),true);
  d.receive(d.local(19001),20000);
  assert.equal(d.list(34999).fresh,true);
  assert.deepEqual(other.list(20000).peer,[]);
  assert.deepEqual(d.list(35000).peer,[]);
  assert.throws(()=>d.receive([{id:'x',capabilities:['shell']}]));
  assert.throws(()=>d.receive(Array(9).fill({id:'x',capabilities:['chat']})));
  assert.throws(()=>d.register('../bad',['chat']));
});
