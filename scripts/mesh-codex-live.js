// Opt-in smoke test. Uses the signed-in Codex account for a single fixed arithmetic job.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {X509Certificate,createHash} from 'node:crypto';
import {fixture} from './tls-fixture.js';
import {Queue} from '../src/cluster/queue.js';
import {coordinator,meshCall} from '../src/cluster/service.js';

test('local Codex via '+(process.argv[3]==='--direct'?'direct CLI':'MCP')+' and mTLS, fixed input only',{timeout:110000},async t=>{
  const binary=process.argv[2];
  assert.ok(path.isAbsolute(binary));
  const {file,cert}=fixture(t);
  const a=cert('server'), b=cert('worker'), caller=cert('requester'), solver=cert('solver');
  const q=new Queue(file('queue.db'));
  q.admin('pair','local',new X509Certificate(fs.readFileSync(b.cert)).fingerprint256);
  const other=cert('other');
  const common={node:'local',workspace:'toy',budget:2};
  const server=coordinator({...a,ca:b.cert,agents:[
    {...common,cert:caller.cert,id:'requester',kind:'fixture',root:true,peers:['solver','other']},
    {...common,cert:solver.cert,id:'solver',kind:'codex',skills:['math']},
    {...common,cert:other.cert,id:'other',kind:'codex',skills:['math']}
  ]},q);
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const base={url:'https://127.0.0.1:'+server.address().port,ca:a.cert};
    const config=file('client.json');
    fs.writeFileSync(config,JSON.stringify({...base,...solver}));
    const ask=(method,args)=>meshCall({...base,...caller},method,args);
    if (process.argv[3]==='--direct') {
      const sha256=createHash('sha256').update(fs.readFileSync(binary)).digest('hex');
      const text='Compute 137 times 29. Respond only with the decimal integer.';
      const runner={kind:'codex',enabled:true,executable:binary,sha256,skill:'math',waitSeconds:20,allowedTexts:[text]};
      const children=[solver,other].map((identity,i)=>{
        const cfg=file('client'+i+'.json');
        fs.writeFileSync(cfg,JSON.stringify({...base,...identity,runner}));
        return spawn(process.execPath,['bin/cluster.js','mesh-once',cfg],{stdio:'inherit'});
      });
      const exits=children.map(c=>once(c,'exit'));
      try {
        for(let i=0;i<60;i++){
          const online=(await ask('cluster.list_agents')).filter(p=>p.skills.includes('math') && p.online);
          if(online.length===2) break;
          await new Promise(resolve=>setTimeout(resolve,150));
        }
        const requests=await Promise.all(['first','second'].map(key=>ask('agent.delegate',{skill:'math',key,text})));
        assert.notEqual(requests[0].agent,requests[1].agent);
        const codes=await Promise.all(exits);
        const results=await Promise.all(requests.map(({job})=>ask('agent.get_status',{job})));
        const proof=q.db.prepare("SELECT job,type,at FROM mesh_events ORDER BY at,rowid").all();
        const lastStart=Math.max(...proof.filter(e=>e.type==='TASK_PROGRESS').map(e=>e.at));
        const firstEnd=Math.min(...proof.filter(e=>e.type==='TASK_RESULT').map(e=>e.at));
        console.log({codes,states:results.map(x=>x.state),types:proof.map(x=>x.type),overlapMs:firstEnd-lastStart});
        assert.ok(codes.every(([code])=>code===0));
        assert.ok(results.every(x=>x.state==='done' && x.result===String(137*29)));
        assert.ok(Number.isFinite(firstEnd-lastStart) && firstEnd>lastStart);
        return;
      } finally {
        for(const child of children) if(child.exitCode===null) child.kill();
        await Promise.allSettled(exits);
      }
    }
    await meshCall({...base,...solver},'heartbeat');
    const {job}=await ask('agent.delegate',{skill:'math',text:'Compute 137 times 29. Respond only with the decimal integer.',key:'math1'});
    const cmd=JSON.stringify(process.execPath);
    const args=JSON.stringify([path.resolve('bin/cluster.js'),'mesh-mcp',config]);
    const cwd=file('empty');
    fs.mkdirSync(cwd);
    const proc=spawn(binary,['exec','--ephemeral','--ignore-user-config','--skip-git-repo-check','--json',
      '--sandbox','read-only','--disable','shell_tool','--disable','apps','--disable','multi_agent',
      '-c','mcp_servers.mesh.command='+cmd,'-c','mcp_servers.mesh.args='+args,
      '-c','mcp_servers.mesh.required=true','-'],{cwd,windowsHide:true,timeout:90000});
    proc.stdin.end('Use only the mesh MCP tools. Call agent.claim once. The assigned job is a fixed arithmetic exercise. Call agent.progress with the returned job ID, key p1 and text calculating. Solve mentally. Call agent.complete with the same job ID, key c1, ok true and text consisting only of the decimal answer. Never inspect files or use other tools. If unable to use MCP reply BLOCKED.');
    let output='',errors='';
    proc.stdout.on('data',x=>{output+=x;});
    proc.stderr.on('data',x=>{errors+=x;});
    const [exit]=await once(proc,'close');
    const result=await ask('agent.get_status',{job});
    const events=(await ask('agent.inbox')).map(x=>x.type);
    console.log('audit',q.status().audit.map(x=>x.event));
    for(const line of output.trim().split('\n')){
      try {
        const {item}=JSON.parse(line);
        if(item) console.log(item.type,item.tool,item.status,item.error?.message?.slice(0,160));
      } catch {}
    }
    console.log({exit,state:result.state,events,turnCompleted:output.includes('turn.completed'),
      diagnostics:(output+errors).match(/unauthorized|not logged in|connection refused|timed out|failed to start|model_not_found|stream disconnected|usage limit|invalid tool|permission denied|rate limit|invalid_request|sandbox error/ig)?.slice(0,5)});
    assert.equal(exit,0);
    assert.ok(output.includes('turn.completed'));
    assert.equal(result.state,'done');
    assert.equal(result.result,String(137*29));
    assert.deepEqual(events,['TASK_ACCEPTED','TASK_PROGRESS','TASK_RESULT']);
  } finally {
    server.close();
    q.db.close();
  }
});
