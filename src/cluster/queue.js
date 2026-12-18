import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export const tools = ['resources', 'sha256'];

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
    `);
  }

  change(event, subject, fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      if (event) this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(Date.now(), event, subject);
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  admin(action, id, value) {
    if (!id || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw Error('Invalid ID');
    return this.change(action, id, () => {
      if (action === 'pair' && /^([A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(value)) {
        return this.db.prepare('INSERT INTO nodes(id,fingerprint) VALUES(?,?)').run(id,value);
      }
      if (action === 'cancel') {
        return this.db.prepare("UPDATE jobs SET state='cancelled' WHERE id=? AND state IN ('queued','running')").run(id);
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
        this.db.prepare("UPDATE jobs SET state='cancelled' WHERE node=? AND state IN ('queued','running')").run(id);
        return this.db.prepare('UPDATE nodes SET fingerprint=NULL,paused=1 WHERE id=?').run(id);
      }
      throw Error('Invalid action or tool');
    });
  }

  expire(now) {
    this.db.prepare(`UPDATE jobs SET state=CASE WHEN attempt>=3 THEN 'failed' ELSE 'queued' END,
      token=NULL WHERE state='running' AND deadline<=?`).run(now);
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
        if (typeof ok !== 'boolean' || typeof output !== 'string' || output.length>1024) throw Error('Bad receipt');
        const state = ok ? 'done' : 'failed';
        const update = this.db.prepare(`UPDATE jobs SET state=?,result=? WHERE node=? AND id=? AND token=? AND state='running'`)
          .run(state,output,id,job,token);
        if (update.changes) this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(now,state,job);
        return {ack:true,accepted:!!update.changes};
      }
      if (node.paused || this.db.prepare("SELECT id FROM jobs WHERE node=? AND state='running'").get(id)) return {};
      const next = this.db.prepare(`SELECT id,tool FROM jobs WHERE node=? AND state='queued'
        AND tool IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT 1`).get(id,JSON.stringify(capabilities));
      if (!next) return {};
      const token = randomUUID();
      this.db.prepare(`UPDATE jobs SET state='running',attempt=attempt+1,token=?,deadline=? WHERE id=?`)
        .run(token,now+30000,next.id);
      this.db.prepare('INSERT INTO audit VALUES(?,?,?)').run(now,'lease',next.id);
      return {job:next.id,tool:next.tool,token};
    });
  }

  status() {
    this.expire(Date.now());
    return {
      nodes:this.db.prepare('SELECT id,seen,capabilities,paused,fingerprint IS NULL AS revoked FROM nodes').all(),
      jobs:this.db.prepare('SELECT id,node,tool,state,attempt,deadline,result FROM jobs').all(),
      audit:this.db.prepare('SELECT * FROM audit ORDER BY rowid DESC LIMIT 50').all()
    };
  }
}
