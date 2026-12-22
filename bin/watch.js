import {readFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {Mailbox} from '../src/cluster/mailbox.js';
import {watchInbox} from '../src/cluster/watch-inbox.js';

const [role,local,peer]=process.argv.slice(2);
if (!['A','B'].includes(role)) throw Error('Usage: node bin/watch.js A|B LOCAL PEER');
process.chdir(process.env.MULTI_AGENT_DIR || join(process.env.LOCALAPPDATA,'MultiAgent-LAN-7412115'));
const config=JSON.parse(readFileSync(role.toLowerCase()+'.json','utf8').replace(/^\uFEFF/,''));
const box=new Mailbox(config);
const file=resolve((config.db??config.pauseFile)+'.messages.db');
const close=watchInbox(box,file,local,peer,()=>existsSync(config.pauseFile??'PAUSE'),event=>{
  if (event.messages?.length && process.stdout.isTTY) process.stdout.write('\x07');
  console.log(JSON.stringify({time:new Date().toISOString(),...event}));
});
function stop() {close();box.close();process.exitCode=0;}
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
