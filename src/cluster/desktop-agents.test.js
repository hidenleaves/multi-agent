import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Directory} from './directory.js';
import {DesktopAgents} from './desktop-agents.js';

test('manual identities persist within their pair and cannot take over existing agents',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  function endpoint(scope){
    const box={scope,db};
    box.directory=new Directory(box);
    return {box,name:'codex'};
  }
  const a=endpoint('pair1'),m=new DesktopAgents(a);
  a.box.directory.register('external',['chat']);
  assert.throws(()=>m.add('codex',['chat']));
  assert.throws(()=>m.add('external',['chat']));
  assert.throws(()=>m.add('bad id',['chat']));
  assert.throws(()=>m.add('bad',['chat','shell']));
  assert.throws(()=>m.remove('external'));
  assert.equal(m.owns('external'),false);
  m.add('reviewer',['chat','review']);
  assert.ok(m.owns('reviewer'));
  assert.deepEqual(new DesktopAgents(endpoint('pair2')).list(),[]);
  m.close();
  const restored=new DesktopAgents(a);
  assert.ok(restored.owns('reviewer'));
  restored.remove('reviewer');
  assert.equal(restored.owns('reviewer'),false);
  assert.deepEqual(restored.list(),[]);
  assert.deepEqual(a.box.directory.local().map(x=>x.id),['external']);
});
