import {readFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Mailbox,fingerprint} from '../src/cluster/mailbox.js';
import {watchOutbox} from '../src/cluster/desktop-link.js';
import {autoReply,claudeReply,findClaude} from '../src/cluster/desktop-assistant.js';

const [role,peer,option,count,...extra]=process.argv.slice(2);
if (!['A','B'].includes(role)||!peer||!/^[a-z][a-z0-9_-]{0,31}$/.test(peer)||
    option!=='--allow-questions'||!/^([1-9]|10)$/.test(count)||extra.length)
  throw Error('Usage: node bin/claude-live.js A|B PEER --allow-questions 1..10');
const exe=findClaude();
if(!exe)throw Error('Claude CLI unavailable. Windows requires claude.exe');
process.chdir(process.env.MULTI_AGENT_DIR || join(process.env.LOCALAPPDATA,'MultiAgent-LAN-7412115'));
const config=JSON.parse(readFileSync(role.toLowerCase()+'.json','utf8').replace(/^\uFEFF/,''));
const control=role==='A'?new DatabaseSync(config.db,{readOnly:true}):null;
const pin=fingerprint(config.ca);
const box=new Mailbox(config);
const file=resolve((config.db??config.pauseFile)+'.messages.db');
const name='claude';
const lease=box.directory.register(name,['chat']);
const status=()=>{
  const dir=box.directory.list();
  const node=control?.prepare("SELECT paused,EXISTS(SELECT 1 FROM flags WHERE name='halt') halted FROM nodes WHERE fingerprint=?").get(pin);
  const paused=existsSync(config.pauseFile??'PAUSE')||!!(control&&(!node||node.paused||node.halted));
  return {dir,paused};
};
let closing=false,last='',deadline=0;
const pending=new Set();
function report(){
  const state=runner.status();
  const line=JSON.stringify(state);
  if(line!==last){console.log(line);last=line;}
  if(closing||state.busy||(!state.error&&state.remaining))return;
  deadline ||= Date.now()+30000;
  const ack=box.db.prepare("SELECT 1 FROM messages WHERE scope=? AND direction='out' AND reply=? AND delivered IS NOT NULL");
  for(const id of pending)if(ack.get(box.direct.store.scope,id))pending.delete(id);
  if(!pending.size)void stop(state.error?'generation failed':'all replies delivered',state.error);
  else if(Date.now()>deadline)void stop('delivery unconfirmed; check inbox before retrying',true);
}
const runner=autoReply({box,name,status},peer,claudeReply(exe),()=>queueMicrotask(report),Number(count),id=>pending.add(id));
function check(){
  if(closing)return;
  try {
    const {dir,paused}=status();
    if(paused||!dir.fresh||!dir.peer.some(x=>x.id===peer&&x.capabilities.includes('chat')))
      return void stop('paused or peer offline',true);
    runner.check();
    report();
  } catch {void stop('local state unavailable',true);}
}
const unwatch=watchOutbox(box,file,check,'in');
const timer=setInterval(()=>{
  try {if(!lease.beat())return void stop('registration expired',true);check();}
  catch {void stop('registration failed',true);}
},2000);
async function stop(reason,failed=false){
  if(closing)return;
  closing=true;
  clearInterval(timer);unwatch();
  await runner.stop();
  lease.stop();box.close();control?.close();
  console.log(reason);
  if(failed)process.exitCode=1;
}
for(const event of ['SIGINT','SIGTERM'])process.once(event,()=>void stop(event));
console.log({role,name,peer,exe,limit:Number(count),stop:'Ctrl+C'});
check();
