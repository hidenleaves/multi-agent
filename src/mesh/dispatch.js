import fs from 'node:fs';
import { X509Certificate, randomUUID, createHash } from 'node:crypto';
import { initEvents, emit, inbox, ack } from './events.js';
import { tools } from '../cluster/tools.js';
import { metrics, rankAgents, rankDevices } from './routing.js';
import { Availability, STATES } from '../agents/availability.js';

const valid = s => typeof s==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
const check = ok => { if (!ok) throw Error('Mesh request denied'); };
const hash = s => createHash('sha256').update(s).digest('hex');
const text = s => typeof s==='string' && s.trim() && s.length<=512;
const fields = {
  heartbeat:[], disconnect:[],
  'cluster.list_agents':[], 'cluster.list_devices':[], 'agent.claim':[], 'agent.inbox':[],
  'agent.ack':['id'], 'agent.get_status':['job'], 'agent.cancel':['job'],
  'agent.complete':['job','text','key','ok','availability'], 'agent.progress':['job','text','key'],
  'agent.delegate':['target','skill','text','parent','key','kind','reviewOf'],
  'task.create':['node','tool','key','parent']
};

export function initMesh(db) {
  initEvents(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mesh_presence(agent TEXT PRIMARY KEY,pin TEXT,seen INTEGER,device TEXT);
    CREATE TABLE IF NOT EXISTS mesh_identities(agent TEXT PRIMARY KEY,pin TEXT UNIQUE,policy TEXT,device TEXT);
    CREATE TABLE IF NOT EXISTS mesh_jobs(
      job TEXT PRIMARY KEY REFERENCES jobs(id), owner TEXT, target TEXT, parent TEXT,
      root TEXT, depth INTEGER, kind TEXT, skill TEXT, prompt TEXT, expires INTEGER,
      ownerPin TEXT, targetPin TEXT);
    CREATE INDEX IF NOT EXISTS mesh_roots ON mesh_jobs(root);
    CREATE INDEX IF NOT EXISTS mesh_targets ON mesh_jobs(target);
    CREATE INDEX IF NOT EXISTS mesh_parent ON mesh_jobs(parent);
    CREATE TABLE IF NOT EXISTS mesh_reviews(job TEXT PRIMARY KEY REFERENCES jobs(id),
      source TEXT NOT NULL REFERENCES jobs(id),resultHash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mesh_keys(
      actor TEXT, k TEXT, digest TEXT, response TEXT, PRIMARY KEY(actor,k));
    CREATE TRIGGER IF NOT EXISTS mesh_cascade AFTER UPDATE OF state ON jobs
    WHEN NEW.state IN ('cancelled','stop_pending','failed','timed_out','unknown')
    BEGIN
      UPDATE jobs SET state=CASE WHEN state='queued' OR tool IN ('resources','sha256')
        THEN 'cancelled' ELSE 'stop_pending' END, token=NULL
      WHERE state IN ('queued','running') AND id IN (
        WITH RECURSIVE descendants(job) AS (
          SELECT job FROM mesh_jobs WHERE parent=NEW.id UNION
          SELECT m.job FROM mesh_jobs m JOIN descendants d ON m.parent=d.job
        ) SELECT job FROM descendants);
    END;
    CREATE TRIGGER IF NOT EXISTS mesh_revoke AFTER UPDATE OF fingerprint ON nodes
    WHEN NEW.fingerprint IS NULL
    BEGIN
      UPDATE jobs SET state=CASE WHEN state='queued' OR tool IN ('resources','sha256')
        THEN 'cancelled' ELSE 'stop_pending' END, token=NULL
      WHERE state IN ('queued','running') AND id IN
        (SELECT job FROM mesh_jobs WHERE ownerPin IN
          (SELECT pin FROM mesh_identities WHERE device=NEW.id));
    END;
    CREATE TRIGGER IF NOT EXISTS mesh_blocked AFTER UPDATE OF state ON jobs
    WHEN NEW.state='blocked'
    BEGIN
      UPDATE jobs SET state=CASE WHEN state='queued' OR tool IN ('resources','sha256')
        THEN 'cancelled' ELSE 'stop_pending' END, token=NULL
      WHERE state IN ('queued','running') AND id IN
        (SELECT job FROM mesh_jobs WHERE parent=NEW.id);
    END;`);
}

export class Mesh {
  constructor(queue, policies) {
    this.q=queue;
    this.db=queue.db;
    this.health=new Availability(this.db);
    this.members=new Map();
    this.pins=new Map();
    for (const spec of policies) {
      const p={skills:[],peers:[],devices:[],tools:[],budget:4,...spec};
      check(valid(p.id) && valid(p.node) && valid(p.kind) && valid(p.workspace));
      check([p.skills,p.peers,p.devices].every(a=>Array.isArray(a) && a.every(valid)));
      check(Array.isArray(p.tools) && p.tools.every(tool=>tools.includes(tool)));
      check(Number.isInteger(p.budget) && p.budget>=1 && p.budget<=64);
      const pin=new X509Certificate(fs.readFileSync(p.cert)).fingerprint256;
      check(!this.members.has(p.id) && !this.pins.has(pin));
      p.pin=pin;
      this.members.set(p.id,p);
      this.pins.set(pin,p);
    }
    // Protect old inboxes, replay keys and queued tasks from identity reassignment.
    queue.change(null,null,()=>{
      for (const p of this.members.values()) {
        check(!this.one('SELECT 1 FROM nodes WHERE fingerprint=?',p.pin) &&
          !this.one('SELECT 1 FROM retired WHERE fingerprint=?',p.pin));
        const digest=hash(JSON.stringify(p,Object.keys(p).sort()));
        const old=this.one('SELECT * FROM mesh_identities WHERE agent=? OR pin=?',p.id,p.pin);
        if (old) check(old.agent===p.id && old.pin===p.pin && old.policy===digest);
        else {
          this.run('INSERT INTO mesh_identities VALUES(?,?,?,?)',p.id,p.pin,digest,p.node);
          this.run('INSERT INTO audit VALUES(?,?,?)',Date.now(),'mesh-policy',p.id);
        }
      }
      for (const {agent,pin} of this.db.prepare('SELECT * FROM mesh_identities').all()) {
        if (!this.members.has(agent)) {
          queue.stopJobs('id IN (SELECT job FROM mesh_jobs WHERE ownerPin=? OR targetPin=?)',pin,pin);
          this.run('DELETE FROM mesh_presence WHERE pin=?',pin);
        }
      }
    });
  }

  one(sql,...values) { return this.db.prepare(sql).get(...values); }
  run(sql,...values) { return this.db.prepare(sql).run(...values); }

  dispatch(pin,method,args={}) {
    const me=this.pins.get(pin);
    try {
      return this.q.change(null,null,()=>{
        check(me && Object.hasOwn(fields,method) && args && typeof args==='object' &&
          !Array.isArray(args) && Object.keys(args).every(k=>fields[method].includes(k)
            && (k==='ok' ? typeof args[k]==='boolean' : typeof args[k]==='string')));
        check(this.one('SELECT 1 FROM nodes WHERE id=? AND paused=0 AND fingerprint IS NOT NULL',me.node));
        const now=Date.now();
        this.q.expire(now);
        if (method==='disconnect') {
          this.run('DELETE FROM mesh_presence WHERE pin=?',pin);
          return {online:false};
        }
        if (method==='heartbeat' || method==='agent.claim')
          this.run('INSERT OR REPLACE INTO mesh_presence(agent,pin,seen,device) VALUES(?,?,?,?)',me.id,pin,now,me.node);
        else this.run('UPDATE mesh_presence SET seen=? WHERE pin=?',now,pin);
        if (method==='heartbeat') return {online:true};
        if (this.q.halted()) check(['agent.get_status','agent.inbox','agent.ack'].includes(method));
        const keyed=fields[method].includes('key');
        let digest;
        if (keyed) {
          check(valid(args.key));
          digest=hash(method+JSON.stringify(args,Object.keys(args).sort()));
          const old=this.one('SELECT * FROM mesh_keys WHERE actor=? AND k=?',pin,args.key);
          if (old) {check(old.digest===digest);return JSON.parse(old.response);}
        }
        const result=this.handle(me,method,args,now);
        if (keyed) this.run('INSERT INTO mesh_keys VALUES(?,?,?,?)',pin,args.key,digest,JSON.stringify(result));
        this.run('INSERT INTO audit VALUES(?,?,?)',now,method,me.id+'/'+(result?.job??args.job??''));
        return result;
      });
    } catch {
      this.run('INSERT INTO audit VALUES(?,?,?)',Date.now(),'mesh-denied',me?.id??'unknown');
      throw Error('Mesh request denied');
    }
  }

  agents(me,now) {
    return [...this.members.values()].filter(p=>p.id===me.id || me.peers.includes(p.id)).map(p=>{
      const seen=this.one(`SELECT seen FROM mesh_presence m JOIN
        (SELECT id FROM nodes WHERE fingerprint IS NOT NULL AND paused=0) n ON n.id=m.device
        WHERE agent=? AND pin=? AND device=?`,p.id,p.pin,p.node)?.seen;
      const stats=this.one(`SELECT count(*) AS total,sum(j.state='done') AS passed,
        sum(j.state IN ('queued','running')) AS load,
        max(CASE WHEN j.state='running' THEN m.job END) AS currentJob
        FROM mesh_jobs m JOIN jobs j ON j.id=m.job WHERE targetPin=?`,p.pin);
      const availability=this.health.state(p.id,now).state;
      return {id:p.id,node:p.node,kind:p.kind,model:p.model??null,skills:p.skills,tools:p.tools,availability,
        workspace:p.workspace,online:!!seen && now-seen<30000,concurrency:1,
        budget:p.budget,autoStart:false,resume:false,...stats,load:stats.load??0};
    });
  }

  job(id) {
    check(valid(id));
    const row=this.one('SELECT m.*,j.state,j.result,j.node,j.tool FROM mesh_jobs m JOIN jobs j ON j.id=m.job WHERE m.job=?',id);
    check(row);
    const review=this.one('SELECT source,resultHash FROM mesh_reviews WHERE job=?',id);
    return review ? {...row,reviewOf:review.source,resultHash:review.resultHash} : row;
  }

  handle(me,method,a,now) {
    if (method==='cluster.list_agents') return this.agents(me,now);
    if (method==='cluster.list_devices') return this.q.devices(now)
      .filter(n=>me.devices.includes(n.id)).map(n=>({id:n.id,online:n.online,paused:n.paused,
        capabilities:n.capabilities.filter(c=>me.tools.includes(c.tool))}));
    if (method==='agent.inbox') return inbox(this.db,me.id);
    if (method==='agent.ack') return {ack:ack(this.db,me.id,a.id)};
    if (method==='agent.delegate' || method==='task.create') return this.create(me,a,now,method==='agent.delegate');
    if (method==='agent.claim') {
      check(this.eligible(me.id,now));
      check(!this.one("SELECT 1 FROM mesh_jobs m JOIN jobs j ON m.job=j.id WHERE targetPin=? AND state='running'",me.pin));
      const next=this.one(`SELECT m.job FROM mesh_jobs m JOIN jobs j ON m.job=j.id
        WHERE targetPin=? AND target=? AND j.node=? AND state='queued' ORDER BY j.rowid LIMIT 1`,me.pin,me.id,me.node);
      if (!next) return {idle:true};
      const row=this.job(next.job);
      const owner=this.members.get(row.owner);
      check(owner?.pin===row.ownerPin && owner.peers.includes(me.id) && me.skills.includes(row.skill));
      this.run("UPDATE jobs SET state='running',attempt=1,deadline=? WHERE id=?",row.expires,row.job);
      this.notify(row,'TASK_ACCEPTED',me.id,row.owner,'','accept');
      return {job:row.job,kind:row.kind,skill:row.skill,text:row.prompt,parent:row.parent,
        workspace:me.workspace,expires:row.expires,reviewOf:row.reviewOf,resultHash:row.resultHash};
    }
    const row=this.job(a.job);
    const owner=row.ownerPin===me.pin && row.owner===me.id;
    const target=row.targetPin===me.pin && row.target===me.id;
    check(owner || target);
    if (method==='agent.get_status') return {job:row.job,state:row.state,result:row.result,
      parent:row.parent,agent:row.target,node:row.node,expires:row.expires,
      reviewOf:row.reviewOf,resultHash:row.resultHash};
    if (method==='agent.cancel') {
      check(owner);
      const changed=this.q.stopJobs('id=?',row.job).changes;
      if (changed && row.target) this.notify(row,'TASK_CANCELLED',me.id,row.target,'','cancel');
      return {job:row.job,state:this.job(row.job).state};
    }
    check(target && row.state==='running' && text(a.text));
    if (method==='agent.progress') {
      check(this.one("SELECT count(*) AS n FROM mesh_events WHERE job=? AND type='TASK_PROGRESS'",row.job).n<32);
      this.notify(row,'TASK_PROGRESS',me.id,row.owner,a.text,'progress'+a.key);
      return {job:row.job,state:row.state};
    }
    check(method==='agent.complete' && typeof a.ok==='boolean');
    // An authenticated executor can only suppress its own future routing. It cannot
    // mark itself healthy or nominate another executor through a result payload.
    if (a.availability!==undefined) {
      check(!a.ok && [STATES.AUTH_REQUIRED,STATES.RATE_LIMITED,STATES.QUOTA_EXHAUSTED,
        STATES.OFFLINE,STATES.UNSUPPORTED].includes(a.availability));
      this.health.report(me.id,a.availability,'executor report',row.job,now);
      this.run('INSERT INTO audit VALUES(?,?,?)',now,'mesh-unavailable',me.id+'/'+a.availability);
    }
    check(!a.ok || !this.one(`SELECT 1 FROM mesh_jobs m JOIN jobs j ON m.job=j.id
      WHERE parent=? AND state<>'done'`,row.job));
    const state=a.ok?'done':a.text==='UNKNOWN'?'unknown':a.text==='BLOCKED'?'blocked':'failed';
    this.run('UPDATE jobs SET state=?,result=? WHERE id=?',state,a.text,row.job);
    this.notify(row,row.kind==='REVIEW_REQUEST'?'REVIEW_RESULT':'TASK_RESULT',me.id,row.owner,a.text,'result');
    return {job:row.job,state};
  }

  notify(row,type,sender,recipient,body,suffix) {
    emit(this.db,{type,sender,recipient,job:row.job,parent:row.parent,
      scope:row.skill,ttlMs:600000,key:hash(row.job+suffix),text:body});
  }

  eligible(id,now) {
    const {state}=this.health.state(id,now);
    return state===STATES.AVAILABLE || state===STATES.UNKNOWN;
  }

  create(me,a,now,delegate) {
    const id=randomUUID(), chain=[me];
    let root=id,depth=0,expires=now+300000;
    if (a.parent!==undefined) {
      let row=this.job(a.parent);
      check(row.targetPin===me.pin && row.state==='running' && row.depth<3);
      root=row.root; depth=row.depth+1; expires=row.expires;
      while (row) {
        const ancestor=this.members.get(row.owner);
        check(ancestor?.pin===row.ownerPin && row.state==='running');
        chain.push(ancestor);
        row=row.parent ? this.job(row.parent) : null;
      }
    } else {
      check(me.root===true && !this.one("SELECT 1 FROM mesh_jobs m JOIN jobs j ON j.id=m.job WHERE targetPin=? AND j.state='running'",me.pin));
    }
    const policy=chain.at(-1);
    const count=this.one('SELECT count(*) AS n FROM mesh_jobs WHERE root=?',root).n;
    check(count<Math.min(...chain.map(p=>p.budget)));
    check(this.one('SELECT count(*) AS n FROM mesh_jobs WHERE ownerPin=?',me.pin).n<me.budget);
    let node,target=null,skill,kind,body='',source;
    if (delegate) {
      skill=a.skill; kind=a.kind??'TASK_REQUEST'; body=a.text;
      check(valid(skill) && text(body) && ['TASK_REQUEST','HELP_REQUEST','REVIEW_REQUEST'].includes(kind));
      if (a.reviewOf!==undefined) {
        source=this.job(a.reviewOf);
        check(kind==='REVIEW_REQUEST' && source.ownerPin===me.pin && source.targetPin &&
          source.state==='done' && source.parent===(a.parent??null));
      }
      const candidates=this.agents(me,now).filter(p=>p.online && this.eligible(p.id,now) && p.skills.includes(skill) &&
        p.id!==source?.target &&
        (a.target===undefined || a.target===p.id) && p.workspace===policy.workspace &&
        chain.every(x=>x.id!==p.id && x.peers.includes(p.id)));
      target=this.members.get(rankAgents(candidates)[0]?.id);
      check(target);
      node=target.node;
    } else {
      skill=a.tool; kind='TASK_REQUEST';
      check(tools.includes(skill) && chain.every(p=>p.tools.includes(skill)));
      const candidates=this.q.devices(now).filter(n=>n.online && !n.paused &&
        (a.node===undefined || a.node===n.id) && chain.every(p=>p.devices.includes(n.id)) &&
        n.capabilities.some(c=>c.tool===skill));
      node=rankDevices(candidates.map(n=>({...n,...metrics(this.db,n.id)})))[0]?.id;
      check(node);
    }
    this.run("INSERT INTO jobs(id,node,tool,state) VALUES(?,?,?,'queued')",id,node,delegate?'mesh.agent':skill);
    this.run('INSERT INTO mesh_jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',id,me.id,target?.id??null,a.parent??null,
      root,depth,kind,skill,body,expires,me.pin,target?.pin??null);
    if (source) this.run('INSERT INTO mesh_reviews VALUES(?,?,?)',id,source.job,hash(source.result));
    if (target) this.notify(this.job(id),kind,me.id,target.id,body,'request');
    return {job:id,node,agent:target?.id??null,expires};
  }
}
