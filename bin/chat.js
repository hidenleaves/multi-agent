import {readFileSync,existsSync} from 'node:fs';
import {X509Certificate} from 'node:crypto';
import {join} from 'node:path';
import {Mailbox} from '../src/cluster/mailbox.js';

const [role,action,...args]=process.argv.slice(2);
if (!['A','B'].includes(role) || !['send','reply','history','certs'].includes(action))
  throw Error('Usage: node bin/chat.js A|B send TEXT | reply ID TEXT | history | certs');
process.chdir(process.env.MULTI_AGENT_DIR || join(process.env.LOCALAPPDATA,'MultiAgent-LAN-7412115'));
const c=JSON.parse(readFileSync(role.toLowerCase()+'.json','utf8').replace(/^\uFEFF/,''));
if (action==='certs') {
  for (const file of [c.cert,c.ca,c.relayCA??'relay.crt']) {
    if (!existsSync(file)) { console.error(file,'missing'); process.exitCode=1; continue; }
    const cert=new X509Certificate(readFileSync(file));
    const remaining=Date.parse(cert.validTo)-Date.now();
    const status=Date.now()<Date.parse(cert.validFrom)?'not yet valid':remaining<=0?'expired':
      remaining<=72*3600000?'renew soon':'valid';
    console.log(file,status,cert.validTo,cert.fingerprint256);
    if (status!=='valid') process.exitCode=1;
  }
} else {
  const box=new Mailbox(c);
  try {
    if (action==='history') console.log(JSON.stringify(box.history(),null,2));
    else {
      const reply=action==='reply'?args.shift():null;
      console.log(JSON.stringify({id:box.enqueue(args.join(' '),reply),state:'queued'}));
    }
  } finally { box.close(); }
}
