import {watch} from 'node:fs';
import {basename,dirname} from 'node:path';
import {inbox} from './inbox-mcp.js';

export function watchInbox(box,file,local,peer,paused,notify,interval=15000) {
  const read=inbox(box,local,peer,paused,true);
  let watcher,timer,last,closed=false;
  function scan() {
    if (closed) return;
    try {
      if (paused()) {
        if (last!=='paused') notify({paused:true});
        last='paused';
        return;
      }
      let batch;
      do {
        batch=read('relay_new');
        const state=JSON.stringify(batch.status);
        if (last!==state || batch.messages.length) notify(batch);
        last=state;
      } while (batch.messages.length===10);
    } catch (e) {
      if (last!=='error') notify({error:e.code??'Inbox unavailable'});
      last='error';
    }
  }
  try {
    const name=basename(file);
    watcher=watch(dirname(file),(_,changed)=>{
      if (closed || timer || (changed && changed!==name && !changed.startsWith(name+'-') && changed!=='PAUSE')) return;
      timer=setTimeout(()=>{timer=undefined;scan();},200);
    });
    watcher.on('error',()=>{watcher.close();notify({fallback:true});});
  } catch {notify({fallback:true});}
  const fallback=setInterval(scan,interval);
  scan();
  return ()=>{closed=true;clearTimeout(timer);clearInterval(fallback);watcher?.close();};
}
