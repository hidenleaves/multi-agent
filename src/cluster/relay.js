import fs from 'node:fs';
import { relay } from './relay-server.mjs';
export { relay };
import tls from 'node:tls';
import { X509Certificate, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket, { createWebSocketStream } from 'ws';
import { Mailbox } from './mailbox.js';

const read = fs.readFileSync;
const keys = c => ({key:read(c.key), cert:read(c.cert), minVersion:'TLSv1.3'});
const limits = {maxPayload:65536, perMessageDeflate:false};

async function connect(c, controller, signal) {
  signal?.throwIfAborted();
  const url = new URL(c.relay);
  if (url.protocol !== 'wss:' || url.pathname !== '/pair' || url.username || url.password)
    throw Error('Expected wss://host:port/pair');
  const ws = new WebSocket(url,{...keys(c),...limits,ca:read(c.relayCA),handshakeTimeout:8000});
  ws.on('error',()=>ws.terminate());
  const cancel=()=>ws.terminate();
  signal?.addEventListener('abort',cancel,{once:true});
  ws.once('close',()=>signal?.removeEventListener('abort',cancel));
  const waiting = setTimeout(()=>ws.terminate(),60000);
  try {
    await new Promise((resolve,reject)=>{
      ws.once('close',()=>reject(Error('Relay disconnected')));
      ws.once('error',reject);
      ws.once('message',(data,binary)=>!binary && data.toString()==='ready'
        ? resolve() : reject(Error('Bad relay response')));
    });
    const stream = createWebSocketStream(ws);
    stream.on('error',()=>ws.terminate());
    const ca = read(c.ca);
    const opts = {...keys(c),ca,rejectUnauthorized:true};
    const socket = await new Promise((resolve,reject)=>{
      ws.once('close',()=>reject(Error('TLS closed')));
      if (controller) {
        const server = tls.createServer({...opts,requestCert:true,handshakeTimeout:8000},resolve);
        server.once('tlsClientError',reject);
        server.emit('connection',stream);
      } else {
        const conn = tls.connect({...opts,socket:stream,host:new URL(c.url).hostname});
        conn.once('error',reject);
        conn.once('secureConnect',()=>resolve(conn));
      }
    });
    socket.on('error',()=>ws.terminate());
    socket.on('close',()=>ws.terminate());
    ws.on('close',()=>socket.destroy());
    socket.setTimeout(15000,()=>socket.destroy(Error('Relay timeout')));
    const peer = socket.getPeerCertificate();
    const cert = new X509Certificate(ca);
    if (peer.fingerprint256 !== cert.fingerprint256 || Date.now() < Date.parse(cert.validFrom)
      || Date.now() >= Date.parse(cert.validTo)) throw Error('Peer certificate mismatch');
    return socket;
  } catch (e) { ws.terminate(); throw e; }
  finally { clearTimeout(waiting); }
}

async function* packets(socket) {
  let pending = '';
  socket.setEncoding('utf8');
  for await (const chunk of socket) {
    pending += chunk;
    let end;
    while ((end=pending.indexOf('\n')) >= 0) {
      if (end > 16384) throw Error('Packet too large');
      yield JSON.parse(pending.slice(0,end));
      pending = pending.slice(end+1);
    }
    if (pending.length > 16384) throw Error('Packet too large');
  }
}
const send = (socket,packet)=>socket.write(JSON.stringify(packet)+'\n');
const native = ['resources','sha256'];

export async function session(c,q,signal) {
  const socket = await connect(c,true,signal);
  let box, realtime=false, timer;
  // At most one outstanding idle request. A wake carries no message data.
  function wake(){
    if(!timer)return;
    clearTimeout(timer);timer=null;
    if(!socket.destroyed)send(socket,{wake:1});
  }
  const unsubscribe=q.subscribe?.(wake);
  try {
    const fingerprint = socket.getPeerCertificate().fingerprint256;
    for await (const {hello,capabilities,receipt,mailVersion,mail,idle,interrupt,pushVersion} of packets(socket)) {
      if(realtime && interrupt===1){wake();continue;}
      if(timer)throw Error('Outstanding idle request');
      if(realtime && idle===1){
        const state=q.handshake(fingerprint);
        timer=setTimeout(wake,5000);
        if(state.paused||state.halted||box?.direct.packet().message||box?.pending())wake();
        continue;
      }
      if (mail!==undefined) {
        if (!box || mailVersion!==1) throw Error('Mail not negotiated');
        const state=q.handshake(fingerprint);
        const response=state.paused || state.halted ? {} :
          {ack:box.accept(mail),message:box.pending()};
        if (!state.paused && !state.halted && mail.directory!==undefined) {
          box.directory.receive(mail.directory);
          response.directory=box.directory.local();
          if (mail.directVersion===1 && mail.direct) {
            response.direct=box.direct.packet(box.direct.accept(mail.direct));
          }
        }
        if (!send(socket,{mail:response})) await once(socket,'drain');
        q.onSync?.();
        continue;
      }
      if (hello !== undefined) {
        if (typeof hello !== 'string' || hello.length !== 36 || capabilities !== undefined || receipt !== undefined)
          throw Error('Invalid hello');
        realtime=pushVersion===1 && !!unsubscribe;
        q.onMode?.(realtime);
        if (!send(socket,{hello,version:1,pushVersion:realtime?1:undefined,...q.handshake(fingerprint)})) await once(socket,'drain');
        continue;
      }
      if (!Array.isArray(capabilities) || capabilities.some(x=>!native.includes(x)))
        throw Error('Invalid capabilities');
      const packet=q.poll(fingerprint,capabilities,receipt);
      if (mailVersion===1) {
        box ??= new Mailbox(c);
        packet.mailVersion=1;
        packet.directoryVersion=1;
        packet.directVersion=1;
      }
      if (!send(socket,packet)) await once(socket,'drain');
    }
  } finally { clearTimeout(timer);unsubscribe?.();box?.close();socket.destroy(); }
}

export async function client(c,signal) {
  const socket = await connect(c,false,signal);
  const input = packets(socket);
  let negotiated=false, directory=false, direct=false, ack, directAck, realtime=false, waiting=false;
  return {
    close:()=>socket.destroy(),
    get realtime(){return realtime;},
    get needsSync(){return !negotiated||!!ack||!!directAck;},
    async idle(){
      if(!realtime||waiting)throw Error('Invalid idle request');
      waiting=true;
      try{
        send(socket,{idle:1});
        const {value}=await input.next();
        if(value?.wake!==1)throw Error('Missing wake response');
      }finally{waiting=false;}
    },
    interrupt(){
      if(waiting&&!socket.destroyed)send(socket,{interrupt:1});
    },
    async hello(push=false) {
      const hello=randomUUID();
      send(socket,{hello,pushVersion:push?1:undefined});
      const {value}=await input.next();
      if (value?.hello!==hello || value.version!==1 || typeof value.id!=='string' ||
          typeof value.paused!=='boolean' || typeof value.halted!=='boolean')
        throw Error('Handshake failed. Check pairing and update the controller.');
      realtime=push&&value.pushVersion===1;
      return {id:value.id,version:value.version,paused:value.paused,halted:value.halted};
    },
    async poll(capabilities,receipt,box) {
      if (box && negotiated && !receipt) {
        send(socket,{mailVersion:1,mail:{ack,message:box.pending(),
          directVersion:direct?1:undefined,direct:direct?box.direct.packet(directAck):undefined,
          directory:directory?box.directory.local():undefined}});
        const response=await input.next();
        if (!response.value?.mail) throw Error('Missing mail response');
        ack=box.accept(response.value.mail);
        if (directory && response.value.mail.directory!==undefined)
          box.directory.receive(response.value.mail.directory);
        if (direct && response.value.mail.direct)
          directAck=box.direct.accept(response.value.mail.direct);
      }
      send(socket,{capabilities,receipt,mailVersion:box?1:undefined});
      const {value,done} = await input.next();
      if (done) throw Error('Controller disconnected');
      negotiated=value.mailVersion===1;
      directory=value.directoryVersion===1;
      direct=directory && value.directVersion===1;
      if (value.job && !native.includes(value.tool)) throw Error('Unsupported tool');
      return value;
    }
  };
}

export async function runRelay(action,c) {
  if (action === 'relay') {
    if (!c.host) throw Error('Specify relay bind address');
    const server = relay(c);
    return server.listen(c.port ?? 9443,c.host,()=>console.log(server.address()));
  }
  if (action === 'relay-serve') {
    const {Queue}=await import('./queue.js');
    const q = new Queue(c.db);
    for (;;) {
      try { await session(c,q); }
      catch (e) { console.error('Controller relay:',e.message); }
      await sleep(2000);
    }
  }
  if (action === 'relay-hello') {
    const link=await client(c);
    try {
      const result=await link.hello();
      console.log(JSON.stringify({...result,connected:true,localPause:fs.existsSync(c.pauseFile)}));
    } finally { link.close(); }
    return;
  }
  const {providers}=await import('../providers/registry.js');
  const {worker}=await import('./worker.js');
  const registry = providers(c);
  const box=new Mailbox(c);
  let link;
  try { return await worker(c,async (_,receipt)=>{
    try {
      const caps = (await registry.capabilities()).filter(x=>native.includes(x));
      link ??= await client(c);
      return await link.poll(caps,receipt,box);
    } catch(e) { link?.close(); link=undefined; throw e; }
  },(_,packet)=>registry.execute(packet));
  } finally { link?.close(); box.close(); }
}
