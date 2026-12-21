import fs from 'node:fs';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
const read = fs.readFileSync;
const pin = cert => new X509Certificate(cert).fingerprint256;
const keys = c => ({key:read(c.key), cert:read(c.cert), minVersion:'TLSv1.3'});
const limits = {maxPayload:65536, perMessageDeflate:false};
import { WebSocketServer, WebSocket } from 'ws';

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
