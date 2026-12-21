import { relay } from './relay-server.mjs';
import { join } from 'node:path';
import { isIPv4 } from 'node:net';
const [host, rawPort] = process.argv.slice(2);
const port = Number(rawPort);
if (!isIPv4(host) || !Number.isInteger(port) || port < 1024 || port > 65535)
  throw Error('Expected bind IPv4 and non-privileged TCP port');
const file = name => join(process.env.CREDENTIALS_DIRECTORY, name);
const server = relay({key:file('relay.key'), cert:file('relay.crt'),
  controller:file('A.crt'), worker:file('B.crt')});
server.listen(port,host,()=>console.log('Relay listening',server.address()));
