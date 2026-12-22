import http from 'node:http';
import {readFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {Mailbox} from '../src/cluster/mailbox.js';

const mode=process.argv[2];
if(!['A','B','local'].includes(mode)) throw Error('Usage: node bin/console.js A|B|local [directory] [port]');
const local=mode==='local';
const root=resolve(process.argv[3]||process.env.MULTI_AGENT_DIR||join(process.env.LOCALAPPDATA||'.','MultiAgent-LAN-7412115'));
process.chdir(root);
const boxes={}, leases=[];
for(const role of local?['A','B']:[mode]){
  const config=JSON.parse(readFileSync(role.toLowerCase()+'.json','utf8').replace(/^\uFEFF/,''));
  const box=new Mailbox(config);
  boxes[role]={box,pause:config.pauseFile||'PAUSE'};
}
const paused=()=>Object.values(boxes).some(v=>existsSync(v.pause));
function exchange(){
  if(!local||paused())return;
  const a=boxes.A.box,b=boxes.B.box;
  for(const [x,y] of [[a,b],[b,a]]){
    x.directory.receive(y.directory.local());
  }
  for(const [x,y] of [[a,b],[b,a]]){
    // Never forward unrelated local agents' messages.
    const p=x.direct.packet();
    if(!p.message)continue;
    const body=x.direct.decode(p.message.body);
    if(body.from!==(x===a?'codex':'workbuddy')||body.to!==(x===a?'workbuddy':'codex'))continue;
    x.direct.accept({ack:y.direct.accept(p)});
  }
}
if(local){
  for(const [role,id] of [['A','codex'],['B','workbuddy']])
    leases.push(boxes[role].box.directory.register(id,['chat']));
  exchange();
  setInterval(()=>{
    if(!leases.every(l=>l.beat()))process.exit(1);
    exchange();
  },2500);
}
const port=Number(process.argv[4]||4386);
const host='127.0.0.1:'+port;
const page=()=>readFileSync(new URL('./console.html',import.meta.url));
const server=http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('X-Content-Type-Options','nosniff');
  const json=(v,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(v));};
  if(req.headers.host!==host||(req.headers.origin&&req.headers.origin!=='http://'+host))return json({},403);
  if(req.method==='GET'&&req.url==='/'){
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(page());
  }
  if(req.headers['x-console']!=='1')return json({},403);
  try{
    const role=req.url.slice(1);
    if(!Object.hasOwn(boxes,role))return json({roles:Object.keys(boxes)},404);
    const {box}=boxes[role];
    if(req.method==='POST'){
      let data='';req.setEncoding('utf8');
      for await(const part of req){data+=part;if(data.length>12000)throw Error('内容过长');}
      const {from,to,text,reply}=JSON.parse(data);
      if(paused()||typeof text!=='string'||!text.trim())throw Error('已暂停或消息为空');
      const id=box.direct.send(from,to,text.trim(),reply||null);
      exchange();return json({id});
    }
    if(req.method!=='GET')return json({},405);
    const dir=box.directory.list();
    const messages=box.direct.store.history().map(({body,...row})=>({...row,...box.direct.decode(body)}));
    json({role,local,paused:paused(),dir,messages});
  }catch(e){json({error:e.message},400);}
});
process.on('exit',()=>{for(const l of leases)l.stop();for(const {box} of Object.values(boxes))box.close();});
process.on('SIGINT',()=>process.exit());
server.listen(port,'127.0.0.1',()=>console.log('http://'+host));
