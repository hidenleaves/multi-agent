import {app, BrowserWindow, Menu, Tray, protocol, dialog, globalShortcut} from 'electron';
import {readFileSync,existsSync} from 'node:fs';
import {join,resolve,basename} from 'node:path';
import {Mailbox} from '../src/cluster/mailbox.js';

const origin='paper://desk';
protocol.registerSchemesAsPrivileged([{scheme:'paper',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
app.setAppUserModelId('MultiAgent.PaperDesk');
const icon=join(app.getAppPath(),'desktop','paper.ico');
let window, tray, quitting=false, timer;
const endpoints=[];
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
  const root=app.getPath('userData');
  const bridge=localInbox();
  const paused=()=>Boolean(bridge&&existsSync(bridge.pause));
  for(const [role,name] of [['A','codex'],['B','workbuddy']]){
    const box=bridge?new Mailbox(bridge[role]):Mailbox.desktop(join(root,role),role);
    // These two private databases have only one writer, guarded by the app lock.
    if(!bridge)box.db.prepare('DELETE FROM local_agents WHERE scope=?').run(box.scope);
    endpoints.push({box,role,name,lease:box.directory.register(name,['chat'])});
  }
  function sync(){
    for(const e of endpoints){
      if(!e.lease.beat())e.lease=e.box.directory.register(e.name,['chat']);
    }
    if(paused())return;
    const [a,b]=endpoints.map(e=>e.box);
    a.directory.receive(b.directory.local());
    b.directory.receive(a.directory.local());
    for(const [x,y] of [[a,b],[b,a]]){
      const packet=x.direct.packet();
      if(packet.message){
        const {from,to}=x.direct.decode(packet.message.body);
        if(from===(x===a?'codex':'workbuddy')&&to===(x===a?'workbuddy':'codex'))
          x.direct.accept({ack:y.direct.accept(packet)});
      }
    }
  }
  sync();
  timer=setInterval(()=>{try{sync()}catch(e){console.error(e.message)}},2000);
  const page=readFileSync(join(app.getAppPath(),'bin','console.html'),'utf8')
    .replace('本机联调 · 可切换 A / B 身份','本机联调 · 两端均由你操作，未调用 AI')
    .replace('暂无消息','暂无消息。发送后切换到另一端即可回复。');
  protocol.handle('paper',async req=>{
    const u=new URL(req.url);
    if(u.host!=='desk')return new Response(null,{status:403});
    if(u.pathname==='/'&&req.method==='GET')return new Response(page,{headers:{
      'Content-Type':'text/html; charset=utf-8',
      'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    }});
    const e=endpoints.find(x=>'/'+x.role===u.pathname);
    if(!e||(bridge&&e.role!=='A')||req.headers.get('x-console')!=='1')return new Response(null,{status:403});
    const {box,role,name}=e;
    try{
      if(req.method==='POST'){
        const {from,to,text,reply}=await req.json();
        if(paused())throw Error('已暂停');
        if(from!==name||to!==endpoints.find(x=>x!==e).name||typeof text!=='string'||text.length>800)throw Error('无效消息');
        const id=box.direct.send(from,to,text.trim(),reply||null);
        return Response.json({id});
      }
      const messages=box.direct.history(name);
      return Response.json({role,local:!bridge,bridge:!!bridge,paused:paused(),dir:box.directory.list(),messages});
    }catch(err){return Response.json({error:err.message},{status:400});}
  });
  Menu.setApplicationMenu(null);
  window=new BrowserWindow({width:1440,height:960,minWidth:900,minHeight:660,icon,
    backgroundColor:'#f5f0e5',show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  window.webContents.on('will-navigate',ev=>ev.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
  window.on('close',ev=>{if(!quitting){ev.preventDefault();window.hide();}});
  window.once('ready-to-show',show);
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
    for(const {lease,box} of endpoints){lease.stop();box.close();}
    tray?.destroy();
  });
  app.whenReady().then(start).catch(e=>{dialog.showErrorBox('纸上工作室',e.message);app.quit();});
}
