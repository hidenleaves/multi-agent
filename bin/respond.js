import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {createInterface} from 'node:readline/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {Mailbox} from '../src/cluster/mailbox.js';
import {Assistant,responder} from '../src/cluster/assistant.js';

const [role,id,peer,provider,model,mode='confirm',count='1',...extra]=process.argv.slice(2);
if (!['A','B'].includes(role) || ![id,peer].every(x=>x && /^[a-z][a-z0-9_-]{0,31}$/.test(x)) ||
    !['confirm','auto'].includes(mode) || !/^([1-9]|10)$/.test(count) || extra.length)
  throw Error('Usage: node bin/respond.js A|B LOCAL PEER openai|anthropic|deepseek|deepseek-claude MODEL [confirm|auto] [1-10]');
function claudeEnv() {
  try {
    const file=join(homedir(),'.claude','settings.json');
    const {env}=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    return {ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN:env.ANTHROPIC_AUTH_TOKEN,
      ANTHROPIC_API_KEY:env.ANTHROPIC_API_KEY};
  } catch {throw Error('Cannot read env from user Claude settings. Use deepseek with DEEPSEEK_API_KEY instead.');}
}
const generate=provider==='deepseek-claude'?responder('deepseek',model,claudeEnv()):responder(provider,model);
process.chdir(process.env.MULTI_AGENT_DIR || join(process.env.LOCALAPPDATA,'MultiAgent-LAN-7412115'));
const config=JSON.parse(readFileSync(role.toLowerCase()+'.json','utf8').replace(/^\uFEFF/,''));
const box=new Mailbox(config);
const agent=new Assistant(box,id,peer);
const stop=new AbortController();
const {signal}=stop;
const paused=()=>existsSync(config.pauseFile??'PAUSE');
const ui=mode==='confirm'?createInterface({input:process.stdin,output:process.stdout}):null;
process.once('SIGINT',()=>stop.abort());
ui?.on('SIGINT',()=>stop.abort());
ui?.on('close',()=>stop.abort());
console.log({id,peer,provider,model,mode,maxCalls:Number(count),stop:'Ctrl+C'});
try {
  for(let left=Number(count);left>0 && !signal.aborted;) {
    const item=paused()?null:agent.next();
    if (!item) {await sleep(1000,undefined,{signal});continue;}
    console.log(JSON.stringify(item));
    const approved=!ui || (await ui.question('Send question to model and return answer? [y/N] ',{signal})).trim()==='y';
    if (approved) left--;
    try {console.log(item.id,await agent.handle(item,approved,generate,signal,paused));}
    catch(e) {if(!signal.aborted) {console.error('Request failed:',e.message);process.exitCode=1;}}
  }
} catch(e) {if(!signal.aborted) throw e;}
finally {ui?.close();box.close();}
