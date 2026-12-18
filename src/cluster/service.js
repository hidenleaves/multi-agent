import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import { createHash, X509Certificate } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Queue, tools } from './queue.js';

function identity(config) {
  return {
    key: fs.readFileSync(config.key),
    cert: fs.readFileSync(config.cert),
    ca: fs.readFileSync(config.ca),
    minVersion: 'TLSv1.3',
    rejectUnauthorized: true
  };
}

async function read(stream) {
  let body = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    body += chunk;
    if (body.length > 8192) throw Error('Oversized message');
  }
  return JSON.parse(body);
}

export function coordinator(config, queue) {
  return https.createServer({
    ...identity(config), requestCert:true, requestTimeout:10000,
    headersTimeout:8000, handshakeTimeout:8000
  }, async (req,res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/poll') throw Error('Invalid route');
      const fingerprint = req.socket.getPeerCertificate().fingerprint256;
      const {capabilities,receipt} = await read(req);
      if (!Array.isArray(capabilities) || capabilities.some(x => !tools.includes(x))) throw Error('Invalid capability');
      const packet = queue.poll(fingerprint,capabilities,receipt);
      res.end(JSON.stringify(packet));
    } catch {
      res.writeHead(403).end();
    }
  });
}

export function exchange(config, receipt) {
  const url = new URL('/v1/poll',config.url);
  if (url.protocol !== 'https:') throw Error('HTTPS required');
  const capabilities = config.file ? tools : ['resources'];
  return new Promise((resolve,reject) => {
    const req = https.request(url, {
      ...identity(config), method:'POST',agent:false,signal:AbortSignal.timeout(10000)
    }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(Error('Coordinator rejected worker'));
      } else read(res).then(resolve,reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({capabilities,receipt}));
  });
}

// The coordinator cannot supply a filename, executable, arguments or environment.
export async function execute(config, {job,token,tool}) {
  const result = {job,token,ok:true};
  try {
    if (tool === 'resources') {
      result.output = JSON.stringify({cpus:os.cpus().length,free:os.freemem(),total:os.totalmem()});
    } else if (tool === 'sha256' && config.file) {
      const stat = fs.lstatSync(config.file);
      if (!stat.isFile() || stat.size > 64*1024*1024) throw Error();
      const hash = createHash('sha256');
      for await (const bytes of fs.createReadStream(config.file,{signal:AbortSignal.timeout(10000)}))
        hash.update(bytes);
      result.output = hash.digest('hex');
    } else throw Error();
  } catch {
    result.ok = false;
    result.output = 'Unavailable or denied';
  }
  return result;
}

export async function worker(config) {
  let delay = 1000;
  let receipt;
  console.log('Worker active | Ctrl+C to exit | pause via',config.pauseFile);
  for (;;) {
    try {
      if (!fs.existsSync(config.pauseFile)) {
        const packet = await exchange(config,receipt);
        if (receipt && packet.ack) {
          console.log(receipt.job,packet.accepted ? 'recorded' : 'stale');
          receipt = undefined;
        } else if (!receipt && packet.job && !fs.existsSync(config.pauseFile)) {
          console.log(JSON.stringify({job:packet.job,tool:packet.tool}));
          receipt = await execute(config,packet);
          continue;
        }
      }
      delay = 1000;
    } catch (error) {
      console.error('Connection failed',error.code || 'request rejected');
      delay = Math.min(delay*2,30000);
    }
    await sleep(delay);
  }
}

export function main([action,path,id,value]) {
  const config = JSON.parse(fs.readFileSync(path,'utf8').replace(/^\uFEFF/,''));
  if (action === 'worker') {
    if (!config.pauseFile) throw Error('Missing pauseFile');
    return worker(config);
  }
  const queue = new Queue(config.db);
  if (action === 'serve') {
    const server = coordinator(config,queue);
    server.listen(config.port || 8443,config.host || '127.0.0.1',()=>console.log(server.address()));
    return;
  }
  if (action === 'pair') value = new X509Certificate(fs.readFileSync(value)).fingerprint256;
  console.log(JSON.stringify(action === 'status' ? queue.status() : queue.admin(action,id,value),null,2));
  queue.db.close();
}
