import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Mailbox} from '../src/cluster/mailbox.js';

const [role,action,id,...caps]=process.argv.slice(2);
if (!['A','B'].includes(role) || !['list','announce','send','ask','reply','inbox'].includes(action))
  throw Error('Usage: node bin/agents.js A|B list | announce ID CAP... | send|ask FROM TO TEXT | reply FROM UUID TEXT | inbox ID');
process.chdir(process.env.MULTI_AGENT_DIR || join(process.env.LOCALAPPDATA,'MultiAgent-LAN-7412115'));
const box=new Mailbox(JSON.parse(readFileSync(role.toLowerCase()+'.json','utf8').replace(/^\uFEFF/,'')));
if (['send','ask','reply','inbox'].includes(action)) {
  try {
    if (!id) throw Error('Specify local agent ID');
    if (action==='inbox') console.log(JSON.stringify(box.direct.history(id),null,2));
    else {
      const [target,...text]=caps;
      const message=box.direct[action](id,target,text.join(' '));
      console.log(JSON.stringify({id:message,state:'queued'}));
    }
  } finally { box.close(); }
} else if (action==='list') {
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
