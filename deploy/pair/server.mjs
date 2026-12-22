import https from 'node:https';
import {readFileSync,writeFileSync,renameSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomInt,X509Certificate,timingSafeEqual} from 'node:crypto';
import {WebSocketServer} from 'ws';

const credentials=process.env.CREDENTIALS_DIRECTORY;
const read=name=>readFileSync(join(credentials,name));
const issuer=read('issuer');
const file=join(process.env.STATE_DIRECTORY,'pairs.json');
const pairs=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):[];
const pending=new Map(),online=new Map(),attempts=new Map();
const now=()=>Date.now();
const wss=new WebSocketServer({noServer:true,maxPayload:65536,perMessageDeflate:false});
// Enrolment accepts locally generated identities. TLS proves key ownership;
// authorisation below uses the actual peer certificate, never a claimed ID.
const server=https.createServer({key:read('relay.key'),cert:read('relay.crt'),minVersion:'TLSv1.3',
  requestCert:true,rejectUnauthorized:false,handshakeTimeout:8000},(_,res)=>res.writeHead(404).end());
server.maxConnections=128;
server.headersTimeout=10000;
server.on('upgrade',(req,socket,head)=>{
  try{
    const raw=socket.getPeerCertificate().raw;
    if(!raw||raw.length>4096||!['/pair','/enroll'].includes(req.url))return socket.destroy();
    const cert=new X509Certificate(raw);
    if(!cert.verify(cert.publicKey)||Date.parse(cert.validFrom)>now()||Date.parse(cert.validTo)<=now())return socket.destroy();
    const id=cert.fingerprint256;
    const pair=pairs.find(p=>p.includes(id));
    if(req.url==='/pair'&&!pair)return socket.destroy();
    if(req.url==='/enroll'&&pair)return socket.destroy();
    wss.handleUpgrade(req,socket,head,ws=>{
      ws.on('error',()=>ws.terminate());
      if(pair)forward(ws,id,pair.find(x=>x!==id));
      else enroll(ws,id,cert.toString(),socket.remoteAddress);
    });
  }catch{socket.destroy();}
});
function forward(ws,id,other){
  if(online.has(id))return ws.close(1008);
  online.set(id,ws);
  const timeout=setTimeout(()=>{if(!online.has(other))ws.terminate();},65000);
  ws.on('close',()=>{
    clearTimeout(timeout);
    online.delete(id);online.get(other)?.terminate();
  });
  ws.on('message',(data,binary)=>{
    const peer=online.get(other);
    if(!binary||peer?.readyState!==1||peer.bufferedAmount>131072)return ws.terminate();
    peer.send(data);
  });
  const peer=online.get(other);
  if(peer?.readyState===1){ws.send('ready');peer.send('ready');}
}
setInterval(()=>attempts.clear(),60000).unref();
function enroll(ws,id,cert,ip){
  let code;
  const timer=setTimeout(()=>ws.terminate(),8000);
  ws.once('close',()=>{clearTimeout(timer);if(pending.get(code)?.ws===ws)pending.delete(code);});
  ws.once('message',buf=>{
    try{
      if(buf.length>512)throw Error();
      const data=JSON.parse(buf.toString());
      if(data.action==='create'){
        const token=Buffer.from(data.token,'hex');
        if(token.length!==issuer.length||!timingSafeEqual(token,issuer)||pending.size>=16)throw Error();
        do{code=randomInt(1e12).toString().padStart(12,'0');}while(pending.has(code));
        const expires=now()+300000;
        pending.set(code,{ws,id,cert,expires});
        clearTimeout(timer);
        const expiry=setTimeout(()=>ws.close(1000,'expired'),300000);
        ws.once('close',()=>clearTimeout(expiry));
        ws.send(JSON.stringify({code,expires}));
        return;
      }
      const tries=(attempts.get(ip)||0)+1;
      attempts.set(ip,tries);
      if(tries>12||data.action!=='join'||!/^\d{12}$/.test(data.code))throw Error();
      const a=pending.get(data.code);
      if(!a||a.expires<=now()||a.ws.readyState!==1||a.id===id||pairs.length>=128||
        pairs.some(p=>p.includes(id)||p.includes(a.id)))throw Error();
      const next=[a.id,id];
      writeFileSync(file+'.tmp',JSON.stringify([...pairs,next]),{mode:0o600});
      renameSync(file+'.tmp',file);
      pairs.push(next);pending.delete(data.code);
      a.ws.send(JSON.stringify({peer:cert}));ws.send(JSON.stringify({peer:a.cert}));
      a.ws.close();ws.close();
    }catch{ws.close(1008,'denied');}
  });
}
server.listen(Number(process.argv[3]||9444),process.argv[2]||'127.0.0.1');
