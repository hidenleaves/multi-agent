import {generateKeyPair,randomBytes,X509Certificate,createHash} from 'node:crypto';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import fs from 'node:fs';
import forge from 'node-forge';
import WebSocket from 'ws';

async function identity(role){
  const {publicKey,privateKey}=await promisify(generateKeyPair)('rsa',{
    modulusLength:2048,publicKeyEncoding:{type:'spki',format:'pem'},
    privateKeyEncoding:{type:'pkcs8',format:'pem'}
  });
  const c=forge.pki.createCertificate();
  c.publicKey=forge.pki.publicKeyFromPem(publicKey);
  c.serialNumber='01'+randomBytes(15).toString('hex');
  c.validity.notBefore=new Date(Date.now()-300000);
  c.validity.notAfter=new Date(Date.now()+180*86400000);
  const dn=[{name:'commonName',value:'PaperDesk-'+role+'-'+c.serialNumber}];
  c.setSubject(dn);c.setIssuer(dn);
  c.setExtensions([{name:'basicConstraints',cA:true,pathLenConstraint:0},{name:'keyUsage',keyCertSign:true,digitalSignature:true,keyEncipherment:true},
    {name:'extKeyUsage',clientAuth:true,serverAuth:true},
    {name:'subjectAltName',altNames:[{type:2,value:'controller.paperdesk.invalid'}]}]);
  c.sign(forge.pki.privateKeyFromPem(privateKey),forge.md.sha256.create());
  return {cert:forge.pki.certificateToPem(c),key:privateKey};
}
function save(root,role,own,peer,profile){
  const other=new X509Certificate(peer);
  if(!other.verify(other.publicKey)||other.fingerprint256===new X509Certificate(own.cert).fingerprint256)
    throw Error('无效的对端证书');
  const dir=fs.mkdtempSync(join(root,'pair-'));
  const put=(name,value)=>fs.writeFileSync(join(dir,name),value,{flag:'wx',mode:0o600});
  put(role+'.key',own.key);put(role+'.crt',own.cert);
  put('peer.crt',other.toString());put('relay.crt',profile.ca);
  const config={cert:role+'.crt',key:role+'.key',ca:'peer.crt',relay:profile.url,pauseFile:'PAUSE'};
  if(role==='A'){
    config.db='cluster.db';
    const db=new DatabaseSync(join(dir,config.db));
    try{
      db.exec('CREATE TABLE nodes(id TEXT PRIMARY KEY,fingerprint TEXT UNIQUE,seen INTEGER,capabilities TEXT,paused INTEGER DEFAULT 0);CREATE TABLE flags(name TEXT PRIMARY KEY)');
      db.prepare('INSERT INTO nodes(id,fingerprint) VALUES(?,?)').run('B',other.fingerprint256);
    }finally{db.close();}
  }else config.url='https://controller.paperdesk.invalid';
  const name=role.toLowerCase()+'.json';
  put(name,JSON.stringify(config,null,2));
  return join(dir,name);
}
export function issuerFile(profile,folder){
  return join(folder,createHash('sha256').update(new X509Certificate(profile.ca).raw).digest('hex')+'.issuer');
}
export async function pairCode({profile,root,token,code,onCode,signal}){
  const role=token?'A':'B';
  if(!token&&!/^\d{12}$/.test(code))throw Error('请输入 12 位配对码');
  const url=new URL(profile.url);
  if(url.protocol!=='wss:'||url.pathname!=='/pair'||url.username||url.password||url.search||url.hash)throw Error('配对服务地址无效');
  url.pathname='/enroll';
  const own=await identity(role);
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket(url,{...own,ca:profile.ca,minVersion:'TLSv1.3',handshakeTimeout:10000,maxPayload:8192,perMessageDeflate:false});
    let done=false;
    function cancel(){finish(Error('配对已取消'));}
    function finish(error,file){
      if(done)return;
      done=true;clearTimeout(timeout);signal.removeEventListener('abort',cancel);
      ws.terminate();
      if(error)reject(error);else resolve(file);
    }
    const timeout=setTimeout(()=>finish(Error('配对超时，请重试')),token?315000:16000);
    signal.addEventListener('abort',cancel,{once:true});
    ws.on('error',()=>finish(Error('无法验证配对服务，请检查网络、端口和证书')));
    ws.on('close',(_,reason)=>finish(Error(reason.toString()==='expired'?'配对码已过期':'配对码无效、已使用或连接中断')));
    ws.on('open',()=>ws.send(JSON.stringify(token?{action:'create',token:token.toString('hex')}:{action:'join',code})));
    ws.on('message',raw=>{
      if(done)return;
      try{
        const msg=JSON.parse(raw.toString());
        if(token&&msg.code)return onCode(msg.code,msg.expires);
        finish(null,save(root,role,own,msg.peer,profile));
      }catch(e){finish(e);}
    });
  });
}
