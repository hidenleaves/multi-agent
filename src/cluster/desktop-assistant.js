import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {delimiter,isAbsolute,join} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {Assistant} from './assistant.js';

export function findClaude(){
  const win=process.platform==='win32';
  const exe=win?'claude.exe':'claude';
  const dirs=[join(homedir(),'.local','bin'),...(process.env.PATH||'').split(delimiter)];
  return dirs.filter(isAbsolute).flatMap(dir=>[
    join(dir,exe),join(dir,'node_modules','@anthropic-ai','claude-code','bin',exe)
  ]).find(existsSync);
}

export function claudeReply(executable){
  const args=['-p','--safe-mode','--tools','','--strict-mcp-config','--disable-slash-commands',
    '--no-session-persistence','--output-format','text','--system-prompt',
    'Answer only the supplied question in its language, in plain text under 500 characters. No tools or device access.'];
  return (text,signal)=>new Promise((resolve,reject)=>{
    const child=execFile(executable,args,{cwd:tmpdir(),signal,timeout:60000,
      windowsHide:true,maxBuffer:65536,encoding:'utf8'},(err,out)=>{
      if(err||!out.trim())return reject(Error('Claude CLI 调用失败'));
      resolve('【Claude CLI 自动回复】\n'+out.trim());
    });
    child.stdin.on('error',()=>{ /* Exit status is handled above. */ });
    child.stdin.end(text);
  });
}

// A grant is scoped to one live link, one sender and new questions only.
export function autoReply(link,peer,generate,notify,limit=10,onQueued=()=>{}){
  if(!Number.isInteger(limit)||limit<1||limit>10)throw Error('Expected 1 to 10 calls');
  const {box,name}=link;
  const marker=box.db.prepare('SELECT coalesce(max(rowid),0) AS id FROM messages').get().id;
  const agent=new Assistant(box,name,peer,marker);
  const controller=new AbortController();
  const {signal}=controller;
  let running,remaining=limit,error=false;
  function blocked(){
    const {paused,dir}=link.status();
    return paused||!dir.fresh||!dir.peer.some(a=>a.id===peer);
  }
  async function drain(){
    while(!signal.aborted&&remaining&&!blocked()){
      const item=agent.next();
      if(!item)return;
      const result=await agent.handle(item,true,(text,s)=>{
        remaining--;
        notify();
        return generate(text,s);
      },signal,blocked);
      if(result!=='queued')return;
      onQueued(item.id);
      notify();
    }
  }
  return {
    status:()=>({peer,remaining,error,busy:!!running}),
    check(){
      if(signal.aborted||error||!remaining||running)return running;
      if(blocked()||!agent.next())return;
      running=drain().catch(()=>{error=!signal.aborted;}).finally(()=>{
        running=null;
        if(!signal.aborted)notify();
      });
      return running;
    },
    stop(){controller.abort();return running;}
  };
}
