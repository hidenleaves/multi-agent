import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Mailbox} from '../src/cluster/mailbox.js';

const [role,action,id,...caps]=process.argv.slice(2);
if (!['A','B'].includes(role) || !['list','announce'].includes(action))
  throw Error('Usage: node bin/agents.js A|B list | announce ID chat|review|code|test|docs ...');
process.chdir(process.env.MULTI_AGENT_DIR || join(process.env.LOCALAPPDATA,'MultiAgent-LAN-7412115'));
const box=new Mailbox(JSON.parse(readFileSync(role.toLowerCase()+'.json','utf8').replace(/^\uFEFF/,'')));
if (action==='list') {
  console.log(JSON.stringify(box.directory.list(),null,2));
  box.close();
} else {
  const lease=box.directory.register(id,caps);
  console.log('Advertising',id,caps,'to the paired device. Ctrl+C to withdraw. No task execution.');
  const timer=setInterval(()=>{
    if (!lease.beat()) { console.error('Registration expired'); process.exitCode=1; stop(); }
  },4000);
  function stop() {
    clearInterval(timer);
    lease.stop();
    box.close();
    process.off('SIGINT',stop);
    process.off('SIGTERM',stop);
  }
  process.on('SIGINT',stop);
  process.on('SIGTERM',stop);
}
