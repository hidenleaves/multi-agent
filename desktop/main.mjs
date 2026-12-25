import {app, BrowserWindow, Menu, Tray, protocol, dialog, globalShortcut} from 'electron';
import {readFileSync,existsSync,writeFileSync} from 'node:fs';
import {pairCode,issuerFile} from '../src/cluster/pair-code.js';
import {join,resolve,basename} from 'node:path';
import {Mailbox} from '../src/cluster/mailbox.js';
import {DesktopAgents} from '../src/cluster/desktop-agents.js';
import {openDesktopLink,pairedConfig,watchOutbox} from '../src/cluster/desktop-link.js';
import {attachClaude,autoReply,claudeReply,findClaude} from '../src/cluster/desktop-assistant.js';

const origin='paper://desk';
protocol.registerSchemesAsPrivileged([{scheme:'paper',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
app.setAppUserModelId('MultiAgent.PaperDesk');
const icon=join(app.getAppPath(),'desktop','paper.ico');
let window, tray, quitting=false, timer, paired;
const endpoints=[];
let refreshTimer,assistant,confirming=false,grantEpoch=0;
async function stopAssistant(){
  grantEpoch++;
  const old=assistant;
  assistant=null;
  await old?.stop();
  refresh();
}
function refresh(){
  if(refreshTimer||quitting)return;
  refreshTimer=setTimeout(()=>{
    refreshTimer=null;
    if(quitting)return;
    try{
      if(assistant&&paired.status().paused)void stopAssistant();
      else assistant?.check();
    }catch{void stopAssistant();}
    if(window&&!window.isDestroyed()&&!quitting)window.webContents.send('inbox-changed');
  },25);
}
function show(){
  if(!window)return;
  if(window.isMinimized())window.restore();
  window.show();window.focus();
}
function localInbox(){
  const file=join(app.getPath('home'),'.workbuddy','mcp.json');
  if(!existsSync(file)||process.argv.includes('--standalone'))return;
  const read=f=>JSON.parse(readFileSync(f,'utf8').replace(/^\uFEFF/,''));
  const server=read(file).mcpServers?.['multi-agent-inbox'];
  const dir=server?.env?.MULTI_AGENT_DIR;
  if(!dir||server.disabled||basename(dir)!=='local-inbox'||
     server.args?.slice(1).join('/')!=='B/workbuddy/codex'||basename(server.args[0])!=='inbox-mcp.js')return;
  // Only share the dedicated local fixture. Never take over a paired worker.
  const config=read(join(dir,'b.json'));
  if(Object.keys(config).sort().join()!=='ca,cert,db'||
    config.db!==resolve(dir,'B')||config.cert!==resolve(dir,'B.crt')||
    config.ca!==resolve(dir,'A.crt')||!existsSync(config.db+'.messages.db'))return;
  return {A:{cert:config.ca,ca:config.cert,db:join(dir,'A')},B:config,pause:join(dir,'PAUSE')};
}
function start(){
  const claude=findClaude();
  const root=app.getPath('userData');
  const profilePath=join(app.getAppPath(),'desktop','relay-profile.json');
  const profile=existsSync(profilePath)?JSON.parse(readFileSync(profilePath,'utf8')):null;
  const issuer=profile&&issuerFile(profile,join(app.getPath('appData'),'PaperDeskPair'));
  const saved=join(root,'last-pair.json');
  let pairing=null;
  app.on('before-quit',()=>pairing?.abort.abort());
  const arg=k=>process.argv.find(x=>x.startsWith('--'+k+'='))?.slice(k.length+3);
  const file=arg('paired');
  const config=file?pairedConfig(file,arg('relay')):null;
  paired=config?openDesktopLink(config,arg('agent')||(config.role==='A'?'codex':'workbuddy'),refresh,stopAssistant):null;
  let selected=file||'',address=config?.relay||'',agent=paired?.name||'',switching=false;
  if(!selected&&existsSync(saved)){
    try{
      const last=JSON.parse(readFileSync(saved,'utf8'));
      if(existsSync(last.file)){selected=last.file;address=last.address;agent=last.agent;}
    }catch{}
  }
  const bridge=paired?null:localInbox();
  const paused=()=>Boolean(bridge&&existsSync(bridge.pause));
  for(const [role,name] of [['A','codex'],['B','workbuddy']]){
    const box=bridge?new Mailbox(bridge[role]):Mailbox.desktop(join(root,role),role);
    // These two private databases have only one writer, guarded by the app lock.
    if(!bridge)box.db.prepare('DELETE FROM local_agents WHERE scope=?').run(box.scope);
    endpoints.push({box,role,name,lease:box.directory.register(name,['chat'])});
  }
  function sync(){
    if(paired)(paired.agents??=new DesktopAgents(paired)).tick();
    for(const e of endpoints){
      if(!e.lease.beat())e.lease=e.box.directory.register(e.name,['chat']);
      if(!bridge)(e.agents??=new DesktopAgents(e)).tick();
    }
    if(paired||paused())return;
    const [a,b]=endpoints.map(e=>e.box);
    a.directory.receive(b.directory.local());
    b.directory.receive(a.directory.local());
    for(const [x,y] of [[a,b],[b,a]]){
      const packet=x.direct.packet();
      if(packet.message){
        const {from,to}=x.direct.decode(packet.message.body);
        if(!bridge||from===(x===a?'codex':'workbuddy')&&to===(x===a?'workbuddy':'codex')){
          x.direct.accept({ack:y.direct.accept(packet)});
          refresh();
        }
      }
    }
  }
  sync();
  if(bridge){
    const stop=watchOutbox(endpoints[1].box,bridge.B.db+'.messages.db',()=>{if(!paired)sync();});
    app.once('before-quit',stop);
  }
  timer=setInterval(()=>{try{sync()}catch(e){console.error(e.message)}},2000);
  function details(){
    const role=selected?basename(selected)[0].toUpperCase():'';
    return {active:!!paired,role,file:selected?basename(selected):'',address,agent,
      service:profile?.url,canCreate:!!issuer&&existsSync(issuer),invite:pairing?.state};
  }
  async function configure(data){
    if(switching)throw Error('连接切换中');
    switching=true;
    try{
      if(data.action==='cancel'){
        pairing?.abort.abort();pairing=null;
      }else if(data.action==='finish'&&pairing?.file&&!paired){
        const next=pairing.file;
        const cfg=pairedConfig(next);
        const name=cfg.role==='A'?'codex':'workbuddy';
        writeFileSync(saved,JSON.stringify({file:next,address:cfg.relay,agent:name}),{mode:0o600});
        paired=openDesktopLink(cfg,name,refresh,stopAssistant);
        selected=next;agent=name;address=cfg.relay;pairing=null;
      }else if(pairing){
        throw Error('请先取消当前配对');
      }else if(['create','join'].includes(data.action)&&!paired&&profile){
        const token=data.action==='create'?readFileSync(issuer):null;
        const job={abort:new AbortController(),state:{phase:'正在连接配对服务…'}};
        pairing=job;
        pairCode({profile,root,token,code:data.code,signal:job.abort.signal,
          onCode:(code,expires)=>{job.state={code,expires,phase:'等待另一台电脑输入配对码'};}
        }).then(path=>{
          job.file=path;job.state={ready:true,phase:'配对成功，正在连接…'};
        }).catch(e=>{job.state={failed:true,phase:e.message};});
      }else if(data.action==='disconnect'&&paired){
        await stopAssistant();
        paired.agents?.close();await paired.close();paired=null;sync();
      }else if(data.action==='choose'&&!paired){
        const result=await dialog.showOpenDialog(window,{title:'选择已有配对文件 a.json 或 b.json',
          properties:['openFile'],filters:[{name:'配对配置',extensions:['json']}]});
        if(!result.canceled){
          const next=result.filePaths[0];
          if(!/^[ab]\.json$/i.test(basename(next)))throw Error('请选择 a.json 或 b.json');
          selected=next;
          agent=details().role==='A'?'codex':'workbuddy';
        }
      }else if(data.action==='connect'&&!paired){
        if(!selected)throw Error('请先选择配对文件');
        const cfg=pairedConfig(selected,data.address);
        if(!/^[a-z][a-z0-9_-]{0,31}$/.test(data.agent))throw Error('请输入有效的 Agent 名称');
        paired=openDesktopLink(cfg,data.agent,refresh,stopAssistant);
        address=cfg.relay;agent=data.agent;
      }else throw Error('连接状态已改变，请刷新');
      return details();
    }finally{switching=false;}
  }
  const page=readFileSync(join(app.getAppPath(),'bin','console.html'),'utf8')
    .replace('本机联调 · 可切换 A / B 身份','本机联调 · 两端均由你操作，未调用 AI')
    .replace('暂无消息','暂无消息。选择已登记的对端开始会话。');
  protocol.handle('paper',async req=>{
    const u=new URL(req.url);
    if(u.host!=='desk')return new Response(null,{status:403});
    if(u.pathname==='/'&&req.method==='GET')return new Response(page,{headers:{
      'Content-Type':'text/html; charset=utf-8',
      'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    }});
    if(u.pathname==='/connection'&&req.headers.get('x-console')==='1'){
      try{return Response.json(req.method==='GET'?details():await configure(await req.json()));}
      catch(err){return Response.json({error:err.message},{status:400});}
    }
    const e=paired?(u.pathname==='/'+paired.role?paired:null):endpoints.find(x=>'/'+x.role===u.pathname);
    if(paired&&!e&&req.method==='GET'&&req.headers.get('x-console')==='1')
      return Response.json({roles:[paired.role]},{status:404});
    if(!e||(!paired&&bridge&&e.role!=='A')||req.headers.get('x-console')!=='1')return new Response(null,{status:403});
    const {box,role,name}=e;
    try{
      if(paired)e.agents??=new DesktopAgents(e);
      if(req.method==='POST'){
        const {from,to,text,reply,ask,auto,dedicated,manage,id:agentId,caps}=await req.json();
        if(switching||paired&&e!==paired||!paired&&!endpoints.includes(e))throw Error('正在切换连接');
        if(manage!==undefined){
          if(!e.agents)throw Error('此模式由外部连接器管理');
          if(manage==='add')e.agents.add(agentId,caps);
          else if(manage==='remove')e.agents.remove(agentId);
          else throw Error('无效操作');
          if(paired)e.syncDirectory();else sync();
          refresh();
          return Response.json({ok:true});
        }
        if(paired){
          if(auto!==undefined){
            if(auto===false){await stopAssistant();return Response.json({ok:true});}
            if(auto!==true||assistant||confirming||!claude||!e.status().dir.peer.some(a=>a.id===to))
              throw Error('请检查 Claude CLI 和对端连接');
            const separate=dedicated===true;
            confirming=true;
            const epoch=grantEpoch;
            try{
              const answer=await dialog.showMessageBox(window,{type:'question',
                message:'允许 '+to+' 向本机 '+(separate?'独立 Claude':name)+' 发起 AI 提问？',
                detail:'仅处理开启后的新提问，最多 10 次。问题将交给本机 Claude CLI 配置的模型，可能产生费用。禁用工具，不附带聊天历史。断开连接或退出后关闭。\n'+claude,
                buttons:['取消','开启自动回复'],defaultId:0,cancelId:0});
              if(answer.response===1&&epoch===grantEpoch&&paired===e&&!switching&&!quitting&&e.status().dir.peer.some(a=>a.id===to)){
                assistant=(separate?attachClaude:autoReply)(e,to,claudeReply(claude),refresh);
                refresh();
              }
              return Response.json({ok:true});
            }finally{confirming=false;}
          }
          if(!e.agents.owns(from)||typeof text!=='string'||text.length>800)throw Error('无效消息');
          return Response.json({id:paired.send(to,text.trim(),reply,ask===true,from)});
        }
        if(paused())throw Error('已暂停');
        const target=endpoints.find(x=>x!==e);
        if(!(e.agents?.owns(from)??(from===name))||!(target.agents?.owns(to)??(to===target.name))||typeof text!=='string'||text.length>800)throw Error('无效消息');
        const id=box.direct.send(from,to,text.trim(),reply||null);
        try{sync();}catch(err){console.error(err.message);}
        return Response.json({id});
      }
      const agents=e.agents?.list();
      const identities=[name,...(agents??[]).filter(a=>a.active).map(a=>a.id)];
      const messages=identities.flatMap(id=>box.direct.history(id)).sort((a,b)=>a.at-b.at);
      if(paired)return Response.json({...paired.status(),identity:name,agents,messages,
        canAuto:!!claude,auto:assistant?.status()});
      return Response.json({role,agents,identity:name,local:!bridge,bridge:!!bridge,paused:paused(),dir:box.directory.list(),messages});
    }catch(err){return Response.json({error:err.message},{status:400});}
  });
  Menu.setApplicationMenu(null);
  window=new BrowserWindow({width:1440,height:960,minWidth:900,minHeight:660,icon,
    backgroundColor:'#f5f0e5',show:false,webPreferences:{preload:join(app.getAppPath(),'desktop','preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  window.webContents.on('will-navigate',ev=>ev.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
  window.on('close',ev=>{if(!quitting){ev.preventDefault();window.hide();}});
  window.once('ready-to-show',show);
  window.on('show',refresh);
  tray=new Tray(icon);
  tray.setToolTip('纸上工作室 · 双击打开');
  tray.on('double-click',show);
  const hot=globalShortcut.register('CommandOrControl+Shift+J',()=>window.isVisible()&&window.isFocused()?window.hide():show());
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:'打开纸上工作室'+(hot?'    Ctrl+Shift+J':''),click:show},
    {label:'隐藏窗口',click:()=>window.hide()},
    {type:'separator'},{label:'退出',click:()=>app.quit()}
  ]));
  return window.loadURL(origin+'/');
}
if(!app.requestSingleInstanceLock())app.quit();
else {
  app.on('second-instance',show);
  app.on('before-quit',()=>{quitting=true;});
  app.on('will-quit',()=>{
    clearInterval(timer);globalShortcut.unregisterAll();
    paired?.agents?.close();
    if(paired)void stopAssistant().finally(()=>paired.close());
    for(const e of endpoints){
      if(e.close)void e.close();
      else {e.agents?.close();e.lease.stop();e.box.close();}
    }
    tray?.destroy();
  });
  app.whenReady().then(start).catch(e=>{dialog.showErrorBox('纸上工作室',e.message);app.quit();});
}
