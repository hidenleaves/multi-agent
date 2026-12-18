import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable,PassThrough} from 'node:stream';
import {serve} from './mcp.js';

const rpc=(id,method,params)=>JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n';
const init=rpc(0,'initialize',{protocolVersion:'2025-06-18'});
const ready=init+rpc(undefined,'notifications/initialized');
const op=(name,args,id=2)=>rpc(id,'tools/call',{name,arguments:args});
async function run(data,call=async()=>({})) {
  const stream=new PassThrough();
  let output='';
  stream.on('data',chunk=>output+=chunk);
  // Split UTF-8 characters and JSON tokens at arbitrary byte boundaries.
  const bytes=Buffer.from(data);
  const chunks=[];
  for (let i=0;i<bytes.length;i+=7) chunks.push(bytes.subarray(i,i+7));
  await serve(call,Readable.from(chunks),stream);
  return output.trim().split('\n').map(line=>JSON.parse(line));
}

test('negotiation, tools/list and asynchronous UTF-8 result',async()=>{
  const calls=[];
  const [hello,list,reply]=await run(ready+rpc(1,'tools/list')+
    op('agent.delegate',{skill:'review',key:'k',text:'代码审查',kind:'REVIEW_REQUEST'},'a'),
    async(method,args)=>{calls.push({method,args});return {text:'done\nfinished'};});
  assert.equal(hello.result.protocolVersion,'2025-06-18');
  assert.equal(hello.id,0);
  assert.equal(list.result.tools.length,11);
  assert.ok(list.result.tools.every(t=>t.inputSchema.additionalProperties===false));
  assert.equal(reply.id,'a');
  assert.deepEqual(JSON.parse(reply.result.content[0].text),{text:'done\nfinished'});
  assert.deepEqual(calls,[{method:'agent.delegate',args:{skill:'review',key:'k',text:'代码审查',kind:'REVIEW_REQUEST'}}]);
});

test('notifications, forged sender, missing arguments and unrecognized tools never dispatch',async()=>{
  let count=0;
  const complete={job:'j',text:'failed',key:'k',ok:false};
  const replies=await run(op('agent.claim',{})+init+op('agent.claim',{})+
    rpc(undefined,'notifications/initialized')+rpc(undefined,'tools/call',{name:'agent.claim'})+
    op('agent.claim',{sender:'admin'})+op('task.create',{tool:'resources'})+
    op('agent.complete',{...complete,ok:'true'})+op('agent.delegate',{skill:'a',key:'k',text:'x',kind:'ADMIN'})+
    op('agent.claim',JSON.parse('{"__proto__":{}}'))+op('system.run',{})+op('agent.complete',complete),
    async()=>{count++;return {accepted:true};});
  assert.equal(count,1);
  assert.deepEqual(replies.map(r=>r.error?.code),[-32002,undefined,-32002,...Array(6).fill(-32602),undefined]);
  assert.equal(replies.at(-1).result.isError,false);
});

test('malformed and oversized input recover, exceptions stay private',async()=>{
  const replies=await run('bad\n'+'x'.repeat(20000)+'\n'+ready+op('cluster.list_devices')+rpc(5,'ping'),
    async()=>{throw Error('token=private');});
  assert.deepEqual(replies.slice(0,2).map(x=>x.error.code),[-32700,-32700]);
  assert.equal(replies[3].result.isError,true);
  assert.ok(!JSON.stringify(replies).includes('private'));
  assert.deepEqual(replies[4].result,{});
});
