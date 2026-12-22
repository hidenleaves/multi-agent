import {randomUUID} from 'node:crypto';

const ttl=15000;
const maxAgents=8;
const skills=['chat','review','code','test','docs'];

function validate(list) {
  if (!Array.isArray(list) || list.length>maxAgents) throw Error('Invalid agent list');
  const ids=new Set();
  return list.map(({id,capabilities})=>{
    if (typeof id!=='string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(id) || ids.has(id) ||
        !Array.isArray(capabilities) || !capabilities.length || capabilities.length>skills.length ||
        !capabilities.every(x=>skills.includes(x)) || new Set(capabilities).size!==capabilities.length)
      throw Error('Invalid agent ID or capabilities');
    ids.add(id);
    return {id,capabilities};
  });
}

export class Directory {
  constructor({db,scope}) {
    this.db=db;
    this.scope=scope;
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_agents(scope TEXT,id TEXT,token TEXT,caps TEXT,seen INTEGER,
        PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS peer_directory(scope TEXT PRIMARY KEY,agents TEXT,seen INTEGER);
    `);
  }
  register(id,capabilities,now=Date.now()) {
    validate([{id,capabilities}]);
    const token=randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM local_agents WHERE scope=? AND seen<=?').run(this.scope,now-ttl);
      if (this.local(now).length>=maxAgents) throw Error('Agent limit reached');
      const row=this.db.prepare('INSERT OR IGNORE INTO local_agents VALUES(?,?,?,?,?)')
        .run(this.scope,id,token,JSON.stringify(capabilities),now);
      if (!row.changes) throw Error('Agent already registered');
      this.db.exec('COMMIT');
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
    return {
      beat:(at=Date.now())=>this.db.prepare('UPDATE local_agents SET seen=? WHERE scope=? AND token=? AND seen>?')
        .run(at,this.scope,token,at-ttl).changes===1,
      stop:()=>this.db.prepare('DELETE FROM local_agents WHERE scope=? AND token=?').run(this.scope,token)
    };
  }
  local(now=Date.now()) {
    return this.db.prepare('SELECT id,caps FROM local_agents WHERE scope=? AND seen>? ORDER BY id')
      .all(this.scope,now-ttl).map(({id,caps})=>({id,capabilities:JSON.parse(caps)}));
  }
  receive(list,now=Date.now()) {
    const agents=JSON.stringify(validate(list));
    this.db.prepare('INSERT OR REPLACE INTO peer_directory VALUES(?,?,?)').run(this.scope,agents,now);
  }
  list(now=Date.now()) {
    const row=this.db.prepare('SELECT * FROM peer_directory WHERE scope=?').get(this.scope);
    const fresh=!!row && now>=row.seen && now-row.seen<ttl;
    return {local:this.local(now),peerUpdated:row?.seen??null,fresh,peer:fresh?JSON.parse(row.agents):[]};
  }
}
