import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, createHash } from 'node:crypto';

import { initDag, nextJob, propagate, dagStatus } from './dag.js';

import { tools, providerFor } from './tools.js';
import { initMesh } from '../mesh/dispatch.js';
export { tools };
const digest = code => createHash('sha256').update(code).digest('hex');
const validPin = pin => typeof pin === 'string' && /^([A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(pin);

export class Queue {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS nodes(id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE,
        seen INTEGER, capabilities TEXT, paused INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, node TEXT, tool TEXT,
        state TEXT, attempt INTEGER DEFAULT 0, token TEXT, deadline INTEGER, result TEXT);
      CREATE TABLE IF NOT EXISTS audit(at INTEGER, event TEXT, subject TEXT);
      CREATE TABLE IF NOT EXISTS invites(id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE,
        digest TEXT UNIQUE, expires INTEGER);
      CREATE TABLE IF NOT EXISTS retired(fingerprint TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS flags(name TEXT PRIMARY KEY);
    `);
    initDag(this.db);
    initMesh(this.db);
  }

  change(event, subject, fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (['submit','submit-dag','invite','pair'].includes(event) && this.halted())
        throw Error('Cluster halted');
      const value = fn();
      if (event) this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(Date.now(), event, subject);
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  halted() {
    return !!this.db.prepare("SELECT 1 FROM flags WHERE name='halt'").get();
  }

  // Local cancellation cannot attest that an external server actually stopped.
  stopJobs(filter, ...values) {
    return this.db.prepare(`UPDATE jobs SET state=CASE
      WHEN tool NOT IN ('resources','sha256') AND state<>'queued' THEN 'stop_pending'
      ELSE 'cancelled' END, token=NULL
      WHERE state IN ('queued','running','unknown') AND ${filter}`).run(...values);
  }

  admin(action, id, value) {
    if (action === 'halt' || action === 'unhalt') {
      return this.change(action,'cluster',()=>{
        if (action === 'unhalt')
          return this.db.prepare("DELETE FROM flags WHERE name='halt'").run();
        this.db.exec("INSERT OR IGNORE INTO flags VALUES('halt'); DELETE FROM invites;");
        return this.stopJobs('1');
      });
    }
    if (!id || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw Error('Invalid ID');
    return this.change(action, id, () => {
      if (action === 'withdraw') {
        return this.db.prepare('DELETE FROM invites WHERE id=?').run(id);
      }
      if (action === 'pair' || action === 'invite') {
        if (this.db.prepare('SELECT 1 FROM mesh_identities WHERE pin=?').get(value))
          throw Error('Agent certificate cannot be used for worker pairing');
        if (!validPin(value) || this.db.prepare('SELECT 1 FROM retired WHERE fingerprint=?').get(value))
          throw Error('Invalid or retired certificate');
        if (this.db.prepare('SELECT 1 FROM nodes WHERE id=? OR fingerprint=?').get(id,value))
          throw Error('Device or certificate already registered');
        this.db.prepare('DELETE FROM invites WHERE id=? OR fingerprint=? OR expires<=?').run(id,value,Date.now());
        if (action === 'invite') {
          const code = randomBytes(24).toString('base64url');
          this.db.prepare('INSERT INTO invites VALUES(?,?,?,?)').run(id,value,digest(code),Date.now()+300000);
          return code;
        }
        return this.db.prepare('INSERT INTO nodes(id,fingerprint) VALUES(?,?)').run(id,value);
      }
      if (action === 'cancel') {
        return this.stopJobs('id=?',id);
      }
      if (!this.db.prepare('SELECT id FROM nodes WHERE id=? AND fingerprint IS NOT NULL').get(id))
        throw Error('Unknown device');
      if (action === 'submit' && tools.includes(value)) {
        const job = randomUUID();
        this.db.prepare("INSERT INTO jobs(id,node,tool,state) VALUES(?,?,?,'queued')").run(job,id,value);
        return job;
      }
      if (action === 'pause' || action === 'resume')
        return this.db.prepare('UPDATE nodes SET paused=? WHERE id=?').run(Number(action==='pause'),id);
      if (action === 'revoke') {
        this.db.prepare('INSERT INTO retired SELECT fingerprint FROM nodes WHERE id=?').run(id);
        this.stopJobs('node=?',id);
        return this.db.prepare('UPDATE nodes SET fingerprint=NULL,paused=1 WHERE id=?').run(id);
      }
      throw Error('Invalid action or tool');
    });
  }

  enroll(fingerprint, code, now=Date.now()) {
    const result = this.change(null,null, () => {
      const invite = validPin(fingerprint) && typeof code === 'string' && /^[\w-]{32}$/.test(code)
        && this.db.prepare('DELETE FROM invites WHERE fingerprint=? AND digest=? AND expires>? RETURNING id')
          .get(fingerprint,digest(code),now);
      if (!invite) {
        this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(now,'enroll-denied',fingerprint);
        return null;
      }
      this.db.prepare('INSERT INTO nodes(id,fingerprint) VALUES(?,?)').run(invite.id,fingerprint);
      this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(now,'enrolled',invite.id);
      return {id:invite.id};
    });
    if (!result) throw Error('Denied');
    return result;
  }

  expire(now) {
    this.db.prepare(`UPDATE jobs SET state=CASE WHEN state='running' THEN 'unknown' ELSE 'timed_out' END
      WHERE state IN ('queued','running') AND id IN (SELECT job FROM mesh_jobs WHERE expires<=?)`).run(now);
    const expired=this.db.prepare(`UPDATE jobs SET state='unknown'
      WHERE state='running' AND deadline<=? AND tool NOT IN ('resources','sha256') RETURNING id`).all(now);
    for (const job of expired) this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(now,'unknown',job.id);
    this.db.prepare(`UPDATE jobs SET state=CASE WHEN attempt>=3 THEN 'failed' ELSE 'queued' END,
      token=NULL WHERE state='running' AND deadline<=?`).run(now);
    propagate(this.db);
  }

  active(fingerprint,{job,token},now=Date.now()) {
    if (typeof job!=='string' || typeof token!=='string') return false;
    return !!this.db.prepare(`SELECT 1 FROM jobs j JOIN nodes n ON j.node=n.id
      WHERE n.fingerprint=? AND j.id=? AND j.token=? AND j.state='running'
        AND j.deadline>? AND NOT EXISTS(SELECT 1 FROM flags WHERE name='halt')`)
      .get(fingerprint,job,token,now);
  }

  handshake(fingerprint) {
    const node=this.db.prepare('SELECT id,paused FROM nodes WHERE fingerprint=?').get(fingerprint);
    if (!node) throw Error('Denied');
    return {id:node.id,paused:!!node.paused,halted:!!this.halted()};
  }

  poll(fingerprint, capabilities, receipt, now=Date.now()) {
    return this.change(null,null, () => {
      const node = this.db.prepare('SELECT * FROM nodes WHERE fingerprint=?').get(fingerprint);
      if (!node) throw Error('Denied');
      const id = node.id;
      this.expire(now);
      this.db.prepare('UPDATE nodes SET seen=?,capabilities=? WHERE id=?').run(now,JSON.stringify(capabilities),id);
      if (receipt) {
        const {job,token,ok,output} = receipt;
        if (typeof job !== 'string' || typeof token !== 'string' || typeof ok !== 'boolean' || typeof output !== 'string' || output.length>1024) throw Error('Bad receipt');
        const state = ok ? 'done' : output==='TIMED_OUT' ? 'timed_out' :
          output==='UNKNOWN' ? 'unknown' : 'failed';
        const update = this.db.prepare(`UPDATE jobs SET state=?,result=? WHERE node=? AND id=? AND token=? AND (state='running' OR (state='unknown' AND result IS NULL))`)
          .run(state,output,id,job,token);
        if (update.changes) this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(now,state,job);
        if (update.changes) return {ack:true,accepted:true};
        const duplicate = this.db.prepare('SELECT 1 FROM jobs WHERE node=? AND id=? AND token=? AND state=? AND result=?')
          .get(id,job,token,state,output);
        if (!duplicate) this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(now,'receipt-denied',id);
        return {ack:true,accepted:!!duplicate};
      }
      if (this.halted() || node.paused || this.db.prepare("SELECT id FROM jobs WHERE node=? AND state='running' AND tool<>'mesh.agent'").get(id)) return {};
      const next = nextJob(this.db,id,capabilities);
      if (!next) return {};
      const token = randomUUID();
      this.db.prepare(`UPDATE jobs SET state='running',attempt=attempt+1,token=?,deadline=? WHERE id=?`)
        .run(token,now+30000,next.id);
      this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(now,'lease',next.id);
      return {job:next.id,tool:next.tool,token};
    });
  }

  devices(now=Date.now()) {
    const nodes=this.db.prepare(`SELECT id,seen,capabilities,paused,fingerprint IS NULL AS revoked,
      (SELECT id FROM jobs WHERE node=nodes.id AND state='running' LIMIT 1) AS currentJob
      FROM nodes`).all();
    return nodes.map(({capabilities,...node})=>{
      const online=!node.revoked && node.seen!==null && now-node.seen<15000;
      const active=online ? JSON.parse(capabilities ?? '[]') : [];
      return {...node,online,capabilities:active.map(tool=>({tool,provider:providerFor(tool)}))};
    });
  }

  status() {
    return this.change(null,null,()=>{
      this.expire(Date.now());
      return {
        halted:this.halted(),
        steps:dagStatus(this.db),
        nodes:this.db.prepare('SELECT id,seen,capabilities,paused,fingerprint IS NULL AS revoked FROM nodes').all(),
        jobs:this.db.prepare('SELECT id,node,tool,state,attempt,deadline,result FROM jobs').all()
          .map(job=>({...job,provider:job.tool==='mesh.agent'?'mesh':providerFor(job.tool)})),
        audit:this.db.prepare('SELECT * FROM audit ORDER BY rowid DESC LIMIT 50').all()
      };
    });
  }
}
