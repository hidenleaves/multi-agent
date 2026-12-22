import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from '../../scripts/tls-fixture.js';
import {Mailbox} from './mailbox.js';
import {Assistant,responder} from './assistant.js';

test('only explicit questions from the selected peer, no loops or repeat calls',async t=>{
  const cleanup=[];
  t.after(()=>cleanup.forEach(box=>box.close()));
  const {file,cert}=fixture(t);
  const a=cert('A'),b=cert('B');
  const x=new Mailbox({...a,ca:b.cert,db:file('a')});
  const y=new Mailbox({...b,ca:a.cert,db:file('b')});
  cleanup.push(x,y);
  x.directory.register('codex',['chat']);
  y.directory.register('claude',['chat']);
  x.directory.receive(y.directory.local());
  y.directory.receive(x.directory.local());
  const agent=new Assistant(y,'claude','codex');
  const transfer=()=>{
    const ack=y.direct.accept(x.direct.packet());
    x.direct.accept({ack});
  };
  x.direct.send('codex','claude','/ask do not answer');
  transfer();
  assert.equal(agent.next(),undefined);
  const ask=()=>{x.direct.ask('codex','claude','question');transfer();return agent.next();};
  const signal=new AbortController().signal;
  let calls=0;
  const generate=async text=>{calls++;assert.equal(text,'question');return 'answer';};
  assert.equal(await agent.handle(ask(),false,generate,signal),'declined');
  const item=ask();
  assert.equal(new Assistant(y,'claude','other').next(),undefined);
  assert.equal(agent.next(Date.now()+310000),undefined);
  assert.equal(await agent.handle(item,true,generate,signal,()=>true),'skipped');
  assert.equal(calls,0);
  assert.deepEqual(await Promise.all([agent.handle(item,true,generate,signal),agent.handle(item,true,generate,signal)]),['queued','skipped']);
  assert.equal(calls,1);
  x.direct.accept(y.direct.packet());
  assert.equal(x.direct.history('codex').at(-1).text,'answer');
  assert.equal(new Assistant(x,'codex','claude').next(),undefined);
  assert.equal(agent.next(),undefined);
  await assert.rejects(agent.handle(ask(),true,async()=>{throw Error('offline');},signal));
  assert.equal(agent.next(),undefined);
});

test('text-only adapters bound output, reject redirects and omit history',async()=>{
  for (const provider of ['openai','anthropic']) {
    const generate=responder(provider,'model',{OPENAI_API_KEY:'test',ANTHROPIC_API_KEY:'test'},async(url,opts)=>{
      const body=JSON.parse(opts.body);
      assert.equal(opts.redirect,'error');
      assert.equal(body.max_tokens??body.max_output_tokens,512);
      assert.equal(body.input??body.messages[0].content,'hello');
      assert.deepEqual(body.tools??[],[]);
      return {ok:true,json:async()=>provider==='openai'?
        {output:[{type:'message',content:[{type:'output_text',text:'ok'}]}]}:
        {content:[{type:'text',text:'ok'}]}};
    });
    assert.equal(await generate('hello',new AbortController().signal),'ok');
  }
});

test('DeepSeek uses only matching credentials and a fixed endpoint',async()=>{
  const env={ANTHROPIC_BASE_URL:'https://api.deepseek.com/anthropic/',ANTHROPIC_AUTH_TOKEN:'test-token'};
  const request=async(url,opts)=>{
    assert.equal(url,'https://api.deepseek.com/anthropic/v1/messages');
    assert.equal(opts.headers['x-api-key'],'test-token');
    assert.equal(opts.redirect,'error');
    assert.equal(JSON.parse(opts.body).model,'deepseek-flash');
    return {ok:true,json:async()=>({content:[{type:'thinking',thinking:'private'},{type:'text',text:'你好'}]})};
  };
  for (const settings of [env,{DEEPSEEK_API_KEY:'test-token'},
    {ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,ANTHROPIC_API_KEY:'test-token'}]) {
    const answer=responder('deepseek','deepseek-flash',settings,request);
    assert.equal(await answer('hello',new AbortController().signal),'你好');
  }
  for (const base of [undefined,'http://api.deepseek.com/anthropic','https://api.deepseek.com.example.org/anthropic'])
    assert.throws(()=>responder('deepseek','deepseek-flash',{...env,ANTHROPIC_BASE_URL:base},request));
  assert.throws(()=>responder('deepseek','deepseek-flash',{...env,ANTHROPIC_API_KEY:'other'},request));
});
