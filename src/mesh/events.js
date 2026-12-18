import { randomUUID } from 'node:crypto';

const types = new Set([
  'TASK_REQUEST', 'TASK_ACCEPTED', 'TASK_REJECTED', 'TASK_PROGRESS', 'TASK_RESULT',
  'HELP_REQUEST', 'REVIEW_REQUEST', 'REVIEW_RESULT', 'ARTIFACT_READY',
  'APPROVAL_REQUIRED', 'TASK_CANCELLED'
]);
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_.:@/-]{1,128}$/.test(value);

export function initEvents(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mesh_events(
      id TEXT PRIMARY KEY, type TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
      job TEXT NOT NULL, parent TEXT, scope TEXT NOT NULL, ttlMs INTEGER NOT NULL,
      key TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, expires INTEGER NOT NULL,
      ackedAt INTEGER, UNIQUE(sender,key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pending_events ON mesh_events(recipient,at) WHERE ackedAt IS NULL;
  `);
}

// This is a snapshot for audit, never an authorization source. Sort object keys
// for idempotency even if callers reconstruct equivalent JSON in a different order.
function canonical(value, depth=0) {
  if (depth > 8) throw Error('Invalid event scope');
  if (value===null || typeof value==='boolean' || Number.isFinite(value)) return value;
  if (typeof value==='string' && value.isWellFormed()) return value;
  if (Array.isArray(value)) return value.map(item=>canonical(item,depth+1));
  if (value && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype) {
    return Object.fromEntries(Object.keys(value).sort().map(key=>{
      if (['__proto__','constructor','prototype'].includes(key)) throw Error('Invalid scope key');
      return [key,canonical(value[key],depth+1)];
    }));
  }
  throw Error('Invalid event scope');
}

function decode(row) {
  return {...row,scope:JSON.parse(row.scope)};
}

// Use the caller's transaction so job state and its notifications commit together.
export function emit(db,{type,sender,recipient,job,parent=null,scope,ttlMs=300000,key,text=''}) {
  if (!types.has(type) || ![sender,recipient,job,key].every(validId) ||
      (parent!==null && !validId(parent)) || !Number.isSafeInteger(ttlMs) ||
      ttlMs<1 || ttlMs>604800000 || typeof text!=='string' || text.length>512 ||
      !text.isWellFormed() || text.includes('\0')) throw Error('Invalid event');
  if (!scope || (typeof scope==='string' ? scope.length>256 :
      typeof scope!=='object' || Array.isArray(scope))) throw Error('Invalid event scope');
  const snapshot=JSON.stringify(canonical(scope));
  if (Buffer.byteLength(snapshot)>512) throw Error('Event scope too large');
  const data={type,sender,recipient,job,parent,scope:snapshot,ttlMs,key,text};
  const at=Date.now();
  db.prepare(`INSERT INTO mesh_events(id,type,sender,recipient,job,parent,scope,ttlMs,key,text,at,expires)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(sender,key) DO NOTHING`)
    .run(randomUUID(),...Object.values(data),at,at+ttlMs);
  const row=db.prepare('SELECT * FROM mesh_events WHERE sender=? AND key=?').get(sender,key);
  if (Object.keys(data).some(k=>row[k]!==data[k])) throw Error('Event idempotency conflict');
  return decode(row);
}

export function inbox(db,recipient) {
  if (!validId(recipient)) throw Error('Invalid recipient');
  const rows=db.prepare(`SELECT * FROM mesh_events WHERE recipient=? AND ackedAt IS NULL
    AND expires>? ORDER BY at,rowid LIMIT 3`).all(recipient,Date.now());
  const events=[];
  for (const row of rows) {
    const next=decode(row);
    // Leave space for the transport envelope.
    if (Buffer.byteLength(JSON.stringify([...events,next]))>7500) break;
    events.push(next);
  }
  return events;
}

export function ack(db,recipient,id) {
  if (!validId(recipient) || !validId(id)) throw Error('Invalid acknowledgement');
  const now=Date.now();
  return !!db.prepare(`UPDATE mesh_events SET ackedAt=COALESCE(ackedAt,?)
    WHERE recipient=? AND id=? AND (expires>? OR ackedAt IS NOT NULL)`).run(now,recipient,id,now).changes;
}
