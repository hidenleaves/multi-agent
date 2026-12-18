import { randomUUID } from 'node:crypto';

function requireState(ok) {
  if (!ok) throw Error('Desktop unavailable or unverified');
}
const ref = x => typeof x === 'string' && x.length > 0 && x.length <= 256 && !/[\x00-\x1f]/.test(x);

// Worker-local policy. These are normalized observations, not raw OpenClaw RPC payloads.
// Never derive the session, grant or expected effect from a remote request or UI text.
export class DesktopGuard {
  #db;
  #session;
  constructor(db, session) {
    requireState(ref(session));
    this.#db=db;
    this.#session=session;
    db.exec(`
      CREATE TABLE IF NOT EXISTS desktop_guard(
        session TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, job TEXT NOT NULL,
        expires INTEGER NOT NULL, grantJson TEXT NOT NULL, phase TEXT NOT NULL,
        observed TEXT);
      CREATE TABLE IF NOT EXISTS desktop_audit(
        session TEXT, job TEXT, event TEXT, at INTEGER);
    `);
  }

  #change(fn) {
    const db=this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row=db.prepare('SELECT * FROM desktop_guard WHERE session=?').get(this.#session);
      const now=Date.now();
      const {event,job,value}=fn(row,now);
      db.prepare('INSERT INTO desktop_audit VALUES(?,?,?,?)').run(this.#session,job,event,now);
      db.exec('COMMIT');
      return value;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  acquire(job, grant, ttlMs=10000) {
    const {windowRef,pid,generation,elementRef,from,to}=grant;
    requireState([job,windowRef,generation,elementRef,from,to].every(ref) && from!==to &&
      Number.isSafeInteger(pid) && pid>0 && Number.isInteger(ttlMs) && ttlMs>=1 && ttlMs<=30000);
    return this.#change((row,now)=>{
      requireState(!row); // Even an expired lease can have an unconfirmed action in flight.
      const token=randomUUID();
      this.#db.prepare("INSERT INTO desktop_guard VALUES(?,?,?,?,?,'ready',NULL)")
        .run(this.#session,token,job,now+ttlMs,JSON.stringify({windowRef,pid,generation,elementRef,from,to,start:now}));
      return {job,event:'acquired',value:token};
    });
  }

  #matches(row, observation, now) {
    const grant=JSON.parse(row.grantJson);
    return observation?.session===this.#session && observation.pid===grant.pid &&
      observation.windowRef===grant.windowRef && observation.generation===grant.generation &&
      observation.elementRef===grant.elementRef && ref(observation.observationId) &&
      Number.isSafeInteger(observation.at) && observation.at<=now && now-observation.at<=2000;
  }

  // Consume the grant before dispatch. No replay or fallback to global focus/pixel coordinates.
  authorize(token, before) {
    return this.#change((row,now)=>{
      requireState(row && row.token===token && row.phase==='ready' && now<row.expires);
      const grant=JSON.parse(row.grantJson);
      requireState(this.#matches(row,before,now) && before.at>=grant.start && before.state===grant.from && before.enabled===true);
      this.#db.prepare("UPDATE desktop_guard SET phase='pending',observed=? WHERE token=?")
        .run(JSON.stringify({id:before.observationId,at:now}),token);
      return {job:row.job,event:'authorized',value:{
        windowRef:grant.windowRef,observationId:before.observationId,elementRef:grant.elementRef
      }};
    });
  }

  verify(token, after) {
    return this.#change((row,now)=>{
      requireState(row && row.token===token && row.phase==='pending');
      const prior=JSON.parse(row.observed);
      const confirmed=now<row.expires && this.#matches(row,after,now) &&
        after.observationId!==prior.id && after.at>=prior.at && after.state===JSON.parse(row.grantJson).to;
      if (confirmed) this.#db.prepare('DELETE FROM desktop_guard WHERE token=?').run(token);
      else this.#db.prepare("UPDATE desktop_guard SET phase='uncertain' WHERE token=?").run(token);
      const outcome=confirmed?'VERIFIED':'UNKNOWN';
      return {job:row.job,event:outcome,value:outcome};
    });
  }

  // Local supervisor only. Stopping dispatch cannot attest that input stopped.
  stop() {
    return this.#change(row=>{
      requireState(row);
      this.#db.prepare("UPDATE desktop_guard SET phase='stopped' WHERE session=?").run(this.#session);
      return {job:row.job,event:'stop_pending'};
    });
  }

  recoverLocally(job, confirmedIdle) {
    return this.#change((row,now)=>{
      requireState(row && row.job===job && confirmedIdle===true &&
        (now>=row.expires || row.phase==='stopped' || row.phase==='uncertain'));
      this.#db.prepare('DELETE FROM desktop_guard WHERE session=?').run(this.#session);
      return {job,event:'local_recovery'};
    });
  }
}
