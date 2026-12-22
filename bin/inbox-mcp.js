import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {Mailbox} from '../src/cluster/mailbox.js';
import {serveInbox} from '../src/cluster/inbox-mcp.js';

const [role,local,peer]=process.argv.slice(2);
if (!['A','B'].includes(role)) throw Error('Usage: node bin/inbox-mcp.js A|B LOCAL PEER');
process.chdir(process.env.MULTI_AGENT_DIR || join(process.env.LOCALAPPDATA,'MultiAgent-LAN-7412115'));
const config=JSON.parse(readFileSync(role.toLowerCase()+'.json','utf8').replace(/^\uFEFF/,''));
const box=new Mailbox(config);
try {await serveInbox(box,local,peer,()=>existsSync(config.pauseFile??'PAUSE'));}
finally {box.close();}
