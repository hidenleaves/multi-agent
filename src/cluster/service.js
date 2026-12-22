import https from 'node:https';
import fs from 'node:fs';
import { providers } from '../providers/registry.js';
import { providerFor } from './tools.js';
import { X509Certificate } from 'node:crypto';
import { worker as runWorker } from './worker.js';
import { submitDag } from './dag.js';
import { Queue, tools } from './queue.js';
import { Mesh } from '../mesh/dispatch.js';
import { serve } from '../mesh/mcp.js';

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
  const mesh=new Mesh(queue,config.agents??[]);
  const tls=identity(config);
  tls.ca=[tls.ca,...(config.agents??[]).map(p=>fs.readFileSync(p.cert))];
  return https.createServer({
    ...tls, requestCert:true, requestTimeout:10000,
    headersTimeout:8000, handshakeTimeout:8000
  }, async (req,res) => {
    try {
      if (req.method !== 'POST') throw Error('Invalid method');
      const fingerprint = req.socket.getPeerCertificate().fingerprint256;
      if (req.url==='/v1/mesh') {
        const {method,args}=await read(req);
        return res.end(JSON.stringify(mesh.dispatch(fingerprint,method,args)));
      }
      if (mesh.pins.has(fingerprint)) throw Error('Agent certificate cannot act as worker');
      if (req.url === '/v1/lease') {
        const active=queue.active(fingerprint,await read(req));
        return res.end(JSON.stringify({active}));
      }
      if (req.url === '/v1/enroll') {
        const {code} = await read(req);
        return res.end(JSON.stringify(queue.enroll(fingerprint,code)));
      }
      if (req.url !== '/v1/poll') throw Error('Invalid route');
      const {capabilities,receipt} = await read(req);
      if (!Array.isArray(capabilities) || capabilities.some(x => !tools.includes(x))) throw Error('Invalid capability');
      const packet = queue.poll(fingerprint,capabilities,receipt);
      res.end(JSON.stringify(packet));
    } catch {
      res.writeHead(403).end();
    }
  });
}

export async function exchange(config, receipt, registry=providers(config)) {
  const capabilities = receipt ? registry.cachedCapabilities() : await registry.capabilities();
  return post(config,'/v1/poll',{capabilities,receipt});
}

export function enroll(config, code) {
  return post(config,'/v1/enroll',{code});
}

export function meshCall(config,method,args={}) {
  return post(config,'/v1/mesh',{method,args});
}

function post(config,route,body,signal=AbortSignal.timeout(10000)) {
  const url = new URL(route,config.url);
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('HTTPS required');
  return new Promise((resolve,reject) => {
    const req = https.request(url, {
      ...identity(config), method:'POST',agent:false,signal
    }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(Error('Coordinator rejected worker'));
      } else read(res).then(resolve,reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

// The coordinator cannot supply a filename, executable, arguments or environment.
export function execute(config, packet) {
  return providers(config).execute(packet);
}

export function worker(config) {
  const registry=providers(config);
  return runWorker(config,(cfg,receipt)=>exchange(cfg,receipt,registry),
    (_,packet)=>runLease(config,registry,packet));
}

async function runLease(config,registry,packet) {
  if (providerFor(packet.tool)!=='openclaw') return registry.execute(packet);
  const {job,token}=packet;
  const stop=new AbortController();
  let timer;
  async function check() {
    try {
      const signal=AbortSignal.any([stop.signal,AbortSignal.timeout(1500)]);
      const lease=await post(config,'/v1/lease',{job,token},signal);
      if (!stop.signal.aborted && lease.active===true && !fs.existsSync(config.pauseFile)) {
        timer=setTimeout(check,500);
        return true;
      }
    } catch { /* If authorization cannot be verified, stop the call. */ }
    stop.abort();
    return false;
  }
  try {
    if (!await check()) return {job,token,ok:false,output:'DENIED'};
    return await registry.execute(packet,stop.signal);
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

export async function main([action,path,id,value]) {
  if (action==='detect-agents') {
    const {detectAll}=await import('../agents/detect.js');
    console.log(JSON.stringify(await detectAll(),null,2));
    return;
  }
  const config = JSON.parse(fs.readFileSync(path,'utf8').replace(/^\uFEFF/,''));
  if (['relay','relay-serve','relay-worker','relay-hello'].includes(action)) {
    const {runRelay} = await import('./relay.js');
    return runRelay(action,{...config,relay:config.relay ?? id,relayCA:config.relayCA ?? 'relay.crt'});
  }
  if (action==='mesh-once') {
    const {processOne}=await import('../mesh/runner.js');
    let result;
    try { result=await processOne(config.runner,(method,args)=>meshCall(config,method,args)); }
    finally { await meshCall(config,'disconnect').catch(()=>{}); }
    console.log(JSON.stringify(result));
    if (!['done','IDLE'].includes(result.state)) process.exitCode=1;
    return;
  }
  if (action==='mesh-mcp') {
    const beat=()=>meshCall(config,'heartbeat').catch(()=>{});
    await beat();
    const timer=setInterval(beat,10000);
    try { return await serve((method,args)=>meshCall(config,method,args)); }
    finally { clearInterval(timer); await meshCall(config,'disconnect').catch(()=>{}); }
  }
  if (action === 'providers') {
    console.log(JSON.stringify(await providers(config).discover(),null,2));
    return;
  }
  if (action === 'enroll') {
    if (process.stdin.isTTY) throw Error('Supply the invitation through stdin');
    let code = '';
    for await (const chunk of process.stdin) {
      code += chunk;
      if (code.length > 128) throw Error('Invalid invitation');
    }
    console.log(JSON.stringify(await enroll(config,code.trim())));
    return;
  }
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
  try {
    if (action==='reset-agent') {
      queue.change('mesh-reset',id,()=>{
        if (!queue.db.prepare('SELECT 1 FROM mesh_identities WHERE agent=?').get(id)) throw Error('Unknown agent');
        queue.db.prepare('DELETE FROM agent_availability WHERE agent=?').run(id);
      });
      return;
    }
    if (action === 'devices') {
      console.log(JSON.stringify(queue.devices(),null,2));
      return;
    }
    if (action === 'dag') {
      const steps = JSON.parse(fs.readFileSync(id,'utf8').replace(/^\uFEFF/,''));
      console.log(JSON.stringify(submitDag(queue,steps),null,2));
      return;
    }
    if (action === 'pair' || action === 'invite')
      value = new X509Certificate(fs.readFileSync(value)).fingerprint256;
    const result = action === 'status' ? queue.status() : queue.admin(action,id,value);
    console.log(action === 'invite' ? result : JSON.stringify(result,null,2));
  } finally {
    queue.db.close();
  }
}
