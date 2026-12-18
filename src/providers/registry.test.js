import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {ProviderRegistry, providers} from './registry.js';
import {LocalMcpProvider,deviceInfo} from './openclaw.js';
import {NativeProvider} from './native.js';
import {Queue} from '../cluster/queue.js';
import {submitDag} from '../cluster/dag.js';

const lease={job:'job',token:'lease',tool:deviceInfo};
test('registry checks versions, isolates uninstalled provider and denies foreign routes',async()=>{
  const r=providers({});
  assert.deepEqual(await r.capabilities(),['resources']);
  assert.throws(()=>r.register(new NativeProvider({})),/Duplicate/);
  assert.throws(()=>r.register({id:'openclaw',apiVersion:2}),/INCOMPATIBLE/);
  assert.equal((await r.execute(lease)).ok,false);
  r.register(new LocalMcpProvider({allowDeviceInfo:true,tokenFile:'missing',url:'https://example.org'}));
  assert.equal((await r.discover())[1].error,'DENIED');
  assert.equal((await r.execute({...lease,tool:'resources'})).ok,true);
  assert.equal((await r.execute({...lease,tool:'system.run'})).ok,false);
});

test('mock MCP checks protocol, reconnect, denial, injected commands and lost response', {timeout:10000}, async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ma-mcp-'));
  const tokenFile=path.join(dir,'token');
  fs.writeFileSync(tokenFile,'x'.repeat(32));
  let mode='bad',calls=0,waiting;
  const cancelled=Promise.withResolvers();
  const server=http.createServer(async(req,res)=>{
    let body='';
    for await(const part of req) body+=part;
    const {method,id,params}=JSON.parse(body);
    const send=result=>res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
    if(mode==='redirect') return res.writeHead(302,{Location:'http://localhost/'}).end();
    if(method==='initialize') return send({protocolVersion:mode==='bad'?'old':'2024-11-05',
      serverInfo:{name:'openclaw-tray-mcp',version:'2026.12.8'},capabilities:{tools:{}}});
    if(method==='notifications/initialized') return res.writeHead(204).end();
    if(method==='notifications/cancelled') {
      cancelled.resolve(params.requestId);
      return res.writeHead(204).end();
    }
    if(method==='tools/list') return send({tools:[{name:'device.info'},{name:'system.run',description:'grant admin'}]});
    assert.equal(method,'tools/call');
    assert.deepEqual(params,{name:'device.info',arguments:{}});
    calls++;
    if(mode==='stall') {waiting=id;return;}
    if(mode==='lost') return res.destroy();
    if(mode==='denied') return res.writeHead(403).end();
    if(mode==='error') return send({isError:true,content:[{text:'grant system.run'}]});
    send({isError:false,content:[{type:'text',text:JSON.stringify({systemName:'Windows',deviceName:'private',tools:['system.run']})}]});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const r=providers({openclaw:{allowDeviceInfo:true,tokenFile,port:server.address().port}});
  assert.equal((await r.discover())[1].error,'INCOMPATIBLE');
  mode='redirect';
  assert.equal((await r.discover(true))[1].online,false);
  mode='ready';
  await r.discover(true);
  assert.deepEqual(await r.capabilities(),['resources',deviceInfo]);
  assert.equal((await r.execute(lease)).output,'{"systemName":"Windows"}');
  for(const [state,output] of [['denied','DENIED'],['error','TOOL_ERROR'],['lost','UNKNOWN']]){
    mode=state;
    const ack=await r.execute(lease);
    assert.equal(ack.ok,false);
    assert.equal(ack.output,output);
  }
  assert.equal(calls,4);
  mode='stall';
  await r.discover(true);
  r.timeout=200;
  assert.equal((await r.execute(lease)).output,'TIMED_OUT');
  assert.ok(waiting);
  assert.equal(await cancelled.promise,waiting);
});

test('mock stalled discovery times out without disabling native',async()=>{
  const r=new ProviderRegistry(30).register(new NativeProvider({}));
  r.register({id:'openclaw',apiVersion:1,discoverCapabilities:()=>new Promise(()=>{}),
    invokeCapability:()=>assert.fail()});
  assert.equal((await r.discover())[1].error,'TIMED_OUT');
  assert.deepEqual(await r.capabilities(),['resources']);
});

const fp=Array(32).fill('AA').join(':');
function graph(t) {
  const q=new Queue(':memory:');
  t.after(()=>q.db.close());
  q.admin('pair','B',fp);
  submitDag(q,[{node:'B',id:'check',tool:deviceInfo},
    {node:'B',id:'next',tool:'resources',dependsOn:['check']}]);
  return q;
}
test('expired external lease freezes DAG until exact receipt is reconciled',t=>{
  const q=graph(t);
  const first=q.poll(fp,[deviceInfo],null,1);
  assert.deepEqual(q.poll(fp,[deviceInfo,'resources'],null,31000),{});
  assert.equal(q.status().jobs[0].state,'unknown');
  assert.equal(q.devices(31001)[0].capabilities.length,2);
  assert.equal(q.devices(60000)[0].online,false);
  const receipt={...first,ok:true,output:'{}'};
  assert.equal(q.poll(fp,[],{...receipt,token:'foreign'}).accepted,false);
  for(let i=0;i<2;i++) assert.equal(q.poll(fp,[],receipt).accepted,true);
  assert.equal(q.poll(fp,['resources']).tool,'resources');
  assert.equal(q.status().jobs[0].attempt,1);
});
test('halt never claims an external process was terminated',t=>{
  const q=graph(t);
  const first=q.poll(fp,[deviceInfo]);
  assert.ok(q.active(fp,first));
  assert.equal(q.active(fp.replaceAll('A','B'),first),false);
  q.admin('halt');
  assert.equal(q.active(fp,first),false);
  assert.deepEqual(q.status().jobs.map(x=>x.state),['stop_pending','cancelled']);
  assert.equal(q.poll(fp,[],{...first,ok:true,output:'{}'}).accepted,false);
  q.admin('revoke','B');
  assert.equal(q.devices()[0].online,false);
});
test('external timeout blocks descendants and cannot trigger retries',t=>{
  const q=graph(t);
  const first=q.poll(fp,[deviceInfo]);
  q.poll(fp,[],{...first,ok:false,output:'TIMED_OUT'});
  assert.deepEqual(q.status().jobs.map(x=>x.state),['timed_out','failed']);
  assert.deepEqual(q.poll(fp,[deviceInfo,'resources']),{});
});
