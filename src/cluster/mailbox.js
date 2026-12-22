import {DatabaseSync} from 'node:sqlite';
import {Directory} from './directory.js';
import {randomUUID,X509Certificate} from 'node:crypto';
import {readFileSync} from 'node:fs';

const uuid = x => typeof x==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(x);
export const fingerprint = path => new X509Certificate(readFileSync(path)).fingerprint256;

const localScope=Symbol('desktop-local');
export class Mailbox {
  static desktop(db,role) {
    if(!['A','B'].includes(role)) throw Error('Unknown local endpoint');
    return new Mailbox({db,[localScope]:'desktop-local/'+role});
  }
  constructor(c) {
    this.scope=c[localScope]??[fingerprint(c.cert),fingerprint(c.ca)].join('/');
    this.db=new DatabaseSync((c.db ?? c.pauseFile)+'.messages.db');
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS messages(
        scope TEXT, id TEXT, direction TEXT, at INTEGER, body TEXT, reply TEXT,
        delivered INTEGER, PRIMARY KEY(scope,id));
      CREATE INDEX IF NOT EXISTS outgoing ON messages(scope,direction,delivered);
    `);
    this.directory=new Directory(this);
    this.direct=new DirectMessages(this);
  }
  close() { this.db.close(); }
  enqueue(body,reply=null) {
    const id=randomUUID();
    this.insert('out',{id,at:Date.now(),body,reply});
    return id;
  }
  insert(direction,{id,at,body,reply=null}) {
    if (!uuid(id) || !Number.isSafeInteger(at) || at<0 || typeof body!=='string' ||
        !body.trim() || Buffer.byteLength(JSON.stringify(body))>4096 ||
        /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(body)) throw Error('Invalid text message');
    if (reply!==null && (!uuid(reply) || !this.db.prepare(
      'SELECT 1 FROM messages WHERE scope=? AND id=? AND direction<>?').get(this.scope,reply,direction)))
      throw Error('Unknown reply target');
    const result=this.db.prepare('INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?,?)')
      .run(this.scope,id,direction,at,body,reply,direction==='in'?Date.now():null);
    if (!result.changes && !this.db.prepare(
      'SELECT 1 FROM messages WHERE scope=? AND id=? AND direction=? AND at=? AND body=? AND reply IS ?')
      .get(this.scope,id,direction,at,body,reply)) throw Error('Conflicting message ID');
    return id;
  }
  pending() {
    return this.db.prepare(`SELECT id,at,body,reply FROM messages
      WHERE scope=? AND direction='out' AND delivered IS NULL ORDER BY rowid LIMIT 1`).get(this.scope);
  }
  accept({ack,message}) {
    if (ack!==undefined && !uuid(ack)) throw Error('Invalid message acknowledgement');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const id=message===undefined?undefined:this.insert('in',message);
      if (ack) this.db.prepare(`UPDATE messages SET delivered=? WHERE scope=? AND direction='out'
        AND id=? AND delivered IS NULL`).run(Date.now(),this.scope,ack);
      this.db.exec('COMMIT');
      return id;
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
  history() {
    return this.db.prepare(`SELECT id,direction,at,body,reply,delivered,
      CASE WHEN EXISTS(SELECT 1 FROM messages r WHERE r.scope=m.scope AND r.reply=m.id)
        THEN 'replied' WHEN direction='in' THEN 'received'
        WHEN delivered IS NULL THEN 'queued' ELSE 'delivered' END AS state
      FROM messages m WHERE scope=? ORDER BY rowid`).all(this.scope);
  }
}

// Reuse the transactional outbox under a separate scope, never visible to v1 peers.
class DirectMessages {
  constructor(box) {
    this.box=box;
    this.store=Object.create(box);
    this.store.scope=box.scope+'/direct-v1';
  }
  decode(body) {
    const {from,to,text,kind}=JSON.parse(body);
    if (![from,to].every(x=>typeof x==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(x)) ||
        typeof text!=='string' || !text.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text))
      throw Error('Invalid directed message');
    return {from,to,text,...(kind==='ask'?{kind}:{})};
  }
  parent(id,direction) {
    const row=this.box.db.prepare('SELECT body FROM messages WHERE scope=? AND id=? AND direction=?')
      .get(this.store.scope,id,direction);
    if (!row) throw Error('Unknown directed message');
    return this.decode(row.body);
  }
  ask(from,to,text) {
    return this.send(from,to,text,null,'ask');
  }
  send(from,to,text,reply=null,kind=undefined) {
    const {local,peer}=this.box.directory.list();
    if (!local.some(x=>x.id===from) || !peer.some(x=>x.id===to))
      throw Error('Both agents must be registered and the peer directory fresh');
    if (reply!==null) {
      const original=this.parent(reply,'in');
      if (original.to!==from || original.from!==to) throw Error('Reply route mismatch');
    }
    const body=JSON.stringify({from,to,text,kind});
    this.decode(body);
    return this.store.enqueue(body,reply);
  }
  reply(from,id,text) {
    return this.send(from,this.parent(id,'in').from,text,id);
  }
  history(id) {
    return this.store.history().map(({body,...row})=>({...row,...this.decode(body)}))
      .filter(row=>(row.direction==='in'?row.to:row.from)===id);
  }
  packet(ack) {
    const {local,peer}=this.box.directory.list();
    const ids=agents=>JSON.stringify(agents.map(x=>x.id));
    const message=this.box.db.prepare(`SELECT id,at,body,reply FROM messages
      WHERE scope=? AND direction='out' AND delivered IS NULL
      AND json_extract(body,'$.from') IN (SELECT value FROM json_each(?))
      AND json_extract(body,'$.to') IN (SELECT value FROM json_each(?))
      ORDER BY rowid LIMIT 1`).get(this.store.scope,ids(local),ids(peer));
    return {ack,message};
  }
  accept({ack,message}) {
    if (message) {
      const {from,to}=this.decode(message.body);
      if (message.reply!=null) {
        const original=this.parent(message.reply,'out');
        if (original.from!==to || original.to!==from) throw Error('Reply route mismatch');
      }
      const {local,peer}=this.box.directory.list();
      if (!local.some(x=>x.id===to) || !peer.some(x=>x.id===from))
        return this.store.accept({ack});
    }
    return this.store.accept({ack,message});
  }
}
