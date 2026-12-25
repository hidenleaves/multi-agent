import {DatabaseSync} from 'node:sqlite';
import {readFileSync,existsSync,watch} from 'node:fs';
import {resolve,dirname,basename} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Mailbox,fingerprint} from './mailbox.js';
import {client,session} from './relay.js';

export function pairedConfig(file,relay){
  if(!/^[ab]\.json$/i.test(basename(file)))throw Error('请选择 a.json 或 b.json');
  const role=basename(file)[0].toUpperCase();
  let raw;
  try{raw=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));}
  catch{throw Error('无法读取配对文件，请检查 JSON 格式和权限');}
  for(const k of ['key','cert','ca',role==='A'?'db':'url'])
    if(typeof raw?.[k]!=='string'||!raw[k])throw Error('配对文件缺少字段 '+k);
  if(!URL.canParse(relay||raw.relay))throw Error('请输入完整的 WSS 中继地址');
  const url=new URL(relay||raw.relay);
  if(url.protocol!=='wss:'||url.pathname!=='/pair'||url.username||url.password||url.search||url.hash)
    throw Error('中继地址应为 wss://host:9443/pair');
  if(role==='B'&&(!URL.canParse(raw.url)||new URL(raw.url).protocol!=='https:'))throw Error('B 端缺少原配对地址');
  const path=p=>resolve(dirname(file),p);
  return {role,key:path(raw.key),cert:path(raw.cert),ca:path(raw.ca),
    db:raw.db?path(raw.db):undefined,pauseFile:path(raw.pauseFile||'PAUSE'),
    url:raw.url,relay:url.href,relayCA:path(raw.relayCA||'relay.crt')};
}

// MCP runs in another process. Ignore lease and peer-directory writes.
export function watchOutbox(box,file,notify,direction='out'){
  const latest=box.db.prepare("SELECT max(rowid) AS id FROM messages WHERE scope IN (?,?) AND direction=?");
  const tail=()=>latest.get(box.scope,box.direct.store.scope,direction).id;
  let seen=tail(),watcher,timer,closed=false;
  try{
    watcher=watch(dirname(file),(_,changed)=>{
      if(closed||timer||changed&&!changed.startsWith(basename(file)))return;
      timer=setTimeout(()=>{
        timer=null;
        try{
          const id=tail();
          if(id!==seen){seen=id;notify();}
        }catch{ /* Heartbeat retries after a database lock. */ }
      },25);
    });
    watcher.on('error',()=>watcher.close());
  }catch{ /* The heartbeat also covers filesystems without watchers. */ }
  return ()=>{closed=true;watcher?.close();clearTimeout(timer);};
}

// A desktop endpoint exchanges messages only. Never lease jobs or accept receipts.
export function openDesktopLink(c,name,onChange=()=>{},onDisconnect=()=>{}){
  const {role}=c;
  for(const f of [c.key,c.cert,c.ca,c.relayCA])if(!existsSync(f))throw Error('缺少配对文件 '+basename(f));
  const pin=fingerprint(c.ca);
  if(role==='A'&&!existsSync(c.db))throw Error('未找到 A 端配对数据库');
  const db=role==='A'?new DatabaseSync(c.db,{readOnly:true}):null;
  const controller=new AbortController();
  const {signal}=controller;
  let phase='等待对端',connected=false,blocked=false,lastSync=0,lease,box;
  function check(peer){
    if(peer!==pin)throw Error('证书不匹配');
    const row=db.prepare("SELECT id,paused,EXISTS(SELECT 1 FROM flags WHERE name='halt') AS halted FROM nodes WHERE fingerprint=?").get(peer);
    if(!row)throw Error('设备未配对或已撤销');
    return {id:row.id,paused:!!row.paused||existsSync(c.pauseFile),halted:!!row.halted};
  }
  try{
    if(db)check(pin);
    box=new Mailbox(c);
    lease=box.directory.register(name,['chat']);
  }catch(e){box?.close();db?.close();throw e;}
  function observe(state){
    if(!connected||blocked!==(state.paused||state.halted))onChange();
    blocked=state.paused||state.halted;
    connected=true;
    phase=blocked?'对端已暂停':'双向认证成功';
    return state;
  }
  let wake,realtime=false;
  const control={
    onMode(enabled){realtime=enabled;},
    subscribe(fn){wake=fn;return ()=>{wake=null;realtime=false;};},
    onSync:onChange,
    handshake:peer=>observe(check(peer)),
    poll(peer){observe(check(peer));return {};}
  };
  const file=(c.db??c.pauseFile)+'.messages.db';
  const stopWatching=watchOutbox(box,file,()=>{wake?.();onChange();});
  const wait=ms=>sleep(ms,undefined,{signal}).catch(()=>{});
  async function run(){
    while(!signal.aborted){
      let link;
      try{
        if(db)await session(c,control,signal);
        else{
          link=await client(c,signal);
          wake=()=>link.interrupt();
          let first=true,burst=0;
          while(!signal.aborted){
            if(!existsSync(c.pauseFile)){
              observe(await link.hello(true));
              realtime=link.realtime;
              if(!blocked&&!existsSync(c.pauseFile)){
                await link.poll([],undefined,box);
                onChange();
                if(realtime){
                  const bootstrap=first;
                  first=false;
                  if(bootstrap||link.needsSync||box.direct.packet().message||box.pending()){
                    if(++burst>=16){await wait(250);burst=0;}
                    continue;
                  }
                  burst=0;
                  await link.idle();
                  continue;
                }
              }else onChange();
            }
            await wait(1000);
          }
        }
      }catch(e){
        const reason=({ENOTFOUND:'中继域名无法解析',ECONNREFUSED:'中继拒绝连接',
          CERT_HAS_EXPIRED:'证书已过期',ERR_TLS_CERT_ALTNAME_INVALID:'证书与地址不符',
          ETIMEDOUT:'连接超时'})[e.code];
        phase=e.message==='设备未配对或已撤销'?e.message:(reason||'连接中断')+'，正在重试';
      }finally{
        wake=null;realtime=false;link?.close();connected=false;lastSync=Date.now();
        if(!signal.aborted){onDisconnect();onChange();}
      }
      if(!signal.aborted){if(phase==='双向认证成功')phase='连接中断，正在重试';await wait(2000);}
    }
  }
  lastSync=Date.now();
  const running=run();
  const timer=setInterval(()=>{
    if(!lease.beat()) {
      try{lease=box.directory.register(name,['chat']);}
      catch{phase='登记失效，请重启';controller.abort();clearInterval(timer);}
    }
  },3000);
  function status(){
    const dir=box.directory.list();
    let paused=blocked||existsSync(c.pauseFile);
    if(db){
      try{const s=check(pin);paused=s.paused||s.halted;}
      catch{paused=true;phase='设备未配对或已撤销';}
    }
    if(paused||!connected||!(dir.peerUpdated>lastSync)){dir.fresh=false;dir.peer=[];}
    return {role,dir,local:false,paused,transport:'WSS',realtime,phase:dir.fresh?'中继已同步':phase};
  }
  return {role,name,box,status,
    syncDirectory(){wake?.();onChange();},
    send(to,text,reply,ask=false,from=name){
      const s=status();
      if(s.paused||!s.dir.fresh)throw Error('对端未同步或已暂停');
      if(ask&&reply)throw Error('AI 提问不能引用其他消息');
      const id=ask?box.direct.ask(from,to,text):box.direct.send(from,to,text,reply||null);
      wake?.();
      return id;
    },
    async close(){
      clearInterval(timer);stopWatching();controller.abort();lease.stop();
      await running;box.close();db?.close();
    }
  };
}
