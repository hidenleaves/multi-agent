import path from 'node:path';
import { main } from '../src/cluster/service.js';

const [action,url]=process.argv.slice(2);
if (!['hello','worker'].includes(action) || !/^wss:\/\/[^/?#@]+\/pair$/.test(url ?? '')) {
  console.error('Usage: node bin/relay-b.js hello|worker wss://host:9443/pair');
  process.exitCode=1;
} else {
  try {
    process.chdir(path.join(process.env.LOCALAPPDATA,'MultiAgent-LAN-7412115'));
    await main(['relay-'+action,'b.json',url]);
  } catch (error) {
    console.error(error.message);
    process.exitCode=1;
  }
}
