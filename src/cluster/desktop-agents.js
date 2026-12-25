// Only identities created in this desktop profile can be used to send as another name.
export class DesktopAgents {
  constructor(endpoint) {
    this.endpoint=endpoint;
    this.leases=new Map();
    const {box}=endpoint;
    box.db.exec('CREATE TABLE IF NOT EXISTS desktop_agents(scope TEXT,id TEXT,caps TEXT,PRIMARY KEY(scope,id))');
    this.tick();
  }
  list(){
    const {box}=this.endpoint;
    return box.db.prepare('SELECT id,caps FROM desktop_agents WHERE scope=? ORDER BY id').all(box.scope)
      .map(({id,caps})=>({id,capabilities:JSON.parse(caps),active:this.leases.has(id)}));
  }
  tick(){
    const {box,name}=this.endpoint;
    for(const {id,capabilities} of this.list()){
      if(id===name||this.leases.get(id)?.beat())continue;
      this.leases.delete(id);
      try{this.leases.set(id,box.directory.register(id,capabilities));}
      catch(e){if(!/already registered|limit reached/.test(e.message))throw e;}
    }
  }
  add(id,caps){
    const {box,name}=this.endpoint;
    if(typeof id!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(id))throw Error('请输入 1–32 位小写英文 ID，以字母开头，可含数字、连字符和下划线');
    if(!Array.isArray(caps)||!caps.includes('chat'))throw Error('需要聊天能力');
    if(id===name||this.list().some(a=>a.id===id)||box.directory.local().some(a=>a.id===id))throw Error('此 ID 已登记，请换一个名称');
    if(box.directory.local().length>=8)throw Error('每端最多登记 8 个身份');
    const lease=box.directory.register(id,caps);
    try{box.db.prepare('INSERT INTO desktop_agents VALUES(?,?,?)').run(box.scope,id,JSON.stringify(caps));}
    catch(e){lease.stop();throw e;}
    this.leases.set(id,lease);
  }
  remove(id){
    const {box}=this.endpoint;
    if(!box.db.prepare('DELETE FROM desktop_agents WHERE scope=? AND id=?').run(box.scope,id).changes)
      throw Error('只能移除手动添加的身份');
    this.leases.get(id)?.stop();
    this.leases.delete(id);
  }
  owns(id){return id===this.endpoint.name||this.leases.get(id)?.beat()===true;}
  close(){for(const lease of this.leases.values())lease.stop();this.leases.clear();}
}
