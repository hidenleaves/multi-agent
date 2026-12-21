import fs from 'node:fs';
import https from 'node:https';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket, { WebSocketServer, createWebSocketStream } from 'ws';
import { Queue } from './queue.js';
import { worker } from './worker.js';
import { providers } from '../providers/registry.js';

const read = fs.readFileSync;
const pin = cert => new X509Certificate(cert).fingerprint256;
const keys = c => ({key:read(c.key), cert:read(c.cert), minVersion:'TLSv1.3'});
const limits = {maxPayload:65536, perMessageDeflate:false};

// One fixed pair. Neither endpoint can choose a forwarding destination.
export function relay(c) {
  const ca = [read(c.controller), read(c.worker)];
  const pins = ca.map(pin);
  if (pins[0] === pins[1]) throw Error('Different endpoint certificates required');
  const server = https.createServer({...keys(c), ca, requestCert:true, rejectUnauthorized:true,
    handshakeTimeout:8000}, (_,res)=>res.writeHead(404).end());
  const sockets = [];
  const wss = new WebSocketServer({server, path:'/pair', ...limits});
  wss.on('connection',(ws,req)=>{
    ws.on('error',()=>ws.terminate());
    const role = pins.indexOf(req.socket.getPeerCertificate().fingerprint256);
    if (role < 0 || sockets[role]) return ws.close(1008);
    sockets[role] = ws;
    ws.on('close',()=>{
      sockets[role] = undefined;
      sockets[1-role]?.terminate();
    });
    ws.on('message',(data,binary)=>{
      const peer = sockets[1-role];
      if (!binary || peer?.readyState !== WebSocket.OPEN || peer.bufferedAmount > 131072)
        return ws.terminate();
      peer.send(data);
    });
    if (sockets[0] && sockets[1]) {
      sockets[0].send('ready');
      sockets[1].send('ready');
    }
  });
  return server;
}

async function connect(c, controller) {
  const url = new URL(c.relay);
  if (url.protocol !== 'wss:' || url.pathname !== '/pair' || url.username || url.password)
    throw Error('Expected wss://host:port/pair');
  const ws = new WebSocket(url,{...keys(c),...limits,ca:read(c.relayCA),handshakeTimeout:8000});
  ws.on('error',()=>ws.terminate());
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

export async function session(c,q) {
  const socket = await connect(c,true);
  try {
    const fingerprint = socket.getPeerCertificate().fingerprint256;
    for await (const {capabilities,receipt} of packets(socket)) {
      if (!Array.isArray(capabilities) || capabilities.some(x=>!native.includes(x)))
        throw Error('Invalid capabilities');
      if (!send(socket,q.poll(fingerprint,capabilities,receipt))) await once(socket,'drain');
    }
  } finally { socket.destroy(); }
}

export async function client(c) {
  const socket = await connect(c,false);
  const input = packets(socket);
  return {
    close:()=>socket.destroy(),
    async poll(capabilities,receipt) {
      send(socket,{capabilities,receipt});
      const {value,done} = await input.next();
      if (done) throw Error('Controller disconnected');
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
    const q = new Queue(c.db);
    for (;;) {
      try { await session(c,q); }
      catch (e) { console.error('Controller relay:',e.message); }
      await sleep(2000);
    }
  }
  const registry = providers(c);
  let link;
  return worker(c,async (_,receipt)=>{
    try {
      const caps = (await registry.capabilities()).filter(x=>native.includes(x));
      link ??= await client(c);
      return await link.poll(caps,receipt);
    } catch(e) { link?.close(); link=undefined; throw e; }
  },(_,packet)=>registry.execute(packet));
}
