// Agent availability, cooldown and failover selection.
// States come from observed evidence only. Installing a CLI never implies availability.
export const STATES=Object.freeze({
  AVAILABLE:'AVAILABLE', BUSY:'BUSY', AUTH_REQUIRED:'AUTH_REQUIRED',
  QUOTA_EXHAUSTED:'QUOTA_EXHAUSTED', RATE_LIMITED:'RATE_LIMITED', OFFLINE:'OFFLINE',
  UNSUPPORTED:'UNSUPPORTED', UNKNOWN:'UNKNOWN'
});

const COOLDOWN_MS=Object.freeze({
  QUOTA_EXHAUSTED:1800000, RATE_LIMITED:120000, OFFLINE:60000,
  AUTH_REQUIRED:0, UNSUPPORTED:0, UNKNOWN:60000, BUSY:0, AVAILABLE:0
});

const USABLE=new Set([STATES.AVAILABLE]);

export class Availability {
  #db;
  constructor(db) {
    this.#db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS agent_availability(
      agent TEXT PRIMARY KEY, state TEXT NOT NULL, reason TEXT, detail TEXT,
      since INTEGER NOT NULL, until INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
      evidence TEXT)`);
  }

  #row(agent) { return this.#db.prepare('SELECT * FROM agent_availability WHERE agent=?').get(agent); }

  state(agent,now=Date.now()) {
    const row=this.#row(agent);
    if (!row) return {agent,state:STATES.UNKNOWN,reason:'NEVER_OBSERVED',usable:false};
    const expired=row.until>0 && now>=row.until;
    const state=expired ? STATES.UNKNOWN : row.state;
    return {agent,state,reason:row.reason,detail:row.detail,since:row.since,
      until:expired?0:row.until,failures:row.failures,evidence:row.evidence,
      usable:USABLE.has(state)};
  }

  // Evidence is a local observation. A remote message can never set availability.
  report(agent,state,detail,evidence,now=Date.now()) {
    if (!Object.values(STATES).includes(state)) throw Error('Invalid availability state');
    const previous=this.#row(agent);
    const failures=state===STATES.AVAILABLE ? 0 : (previous?.failures??0)+1;
    const until=COOLDOWN_MS[state]>0 ? now+COOLDOWN_MS[state] : 0;
    this.#db.prepare(`INSERT INTO agent_availability(agent,state,reason,detail,since,until,failures,evidence)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(agent) DO UPDATE SET
      state=excluded.state,reason=excluded.reason,detail=excluded.detail,since=excluded.since,
      until=excluded.until,failures=excluded.failures,evidence=excluded.evidence`)
      .run(agent,state,state===STATES.AVAILABLE?null:detail,detail,now,until,failures,
        evidence?String(evidence).slice(0,256):null);
    return this.state(agent,now);
  }

  list(now=Date.now()) {
    return this.#db.prepare('SELECT agent FROM agent_availability ORDER BY agent').all()
      .map(({agent})=>this.state(agent,now));
  }
}

// Ordered failover. Only authorized, usable agents are eligible. Priority is a local setting.
export function selectAgent(availability,candidates,options={}) {
  const {priority=[],requiredSkill,now=Date.now(),maxFailures=5,budget}=options;
  const usable=[];
  const rejected=[];
  for (const candidate of candidates) {
    const status=availability.state(candidate.id,now);
    const base={id:candidate.id,state:status.state,reason:status.reason};
    if (status.failures>maxFailures) { rejected.push({...base,why:'TOO_MANY_FAILURES'}); continue; }
    if (!status.usable) { rejected.push({...base,why:'NOT_USABLE'}); continue; }
    if (requiredSkill && !candidate.skills?.includes(requiredSkill)) {
      rejected.push({...base,why:'MISSING_SKILL'}); continue;
    }
    if (budget!==undefined) {
      if (!Number.isFinite(budget) || budget<0) {
        rejected.push({...base,why:'INVALID_BUDGET'}); continue;
      }
      if (!Number.isFinite(candidate.costUsd) || candidate.costUsd<0) {
        rejected.push({...base,why:'UNKNOWN_COST'}); continue;
      }
      if (candidate.costUsd>budget) {
        rejected.push({...base,why:'OVER_BUDGET'}); continue;
      }
    }
    if (candidate.busy===true) { rejected.push({...base,why:'BUSY'}); continue; }
    usable.push({...candidate,status});
  }
  const rank=id=>{const index=priority.indexOf(id);return index<0?priority.length:index;};
  usable.sort((a,b)=>rank(a.id)-rank(b.id) || a.status.failures-b.status.failures
    || a.id.localeCompare(b.id));
  return {agent:usable[0]??null,rejected};
}
