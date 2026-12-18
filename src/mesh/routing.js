// Only rank candidates that have already passed identity, scope and capability checks.
// Device reports are weak tie-breakers. They never grant a capability.
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;

function headroom(result) {
  if (typeof result !== 'string' || result.length > 1024) return 0;
  try {
    const {free,total,cpus} = JSON.parse(result);
    if (!count(total) || !count(cpus) || count(free) !== free || free > total) return 0;
    // A bounded hint, not a claim that all logical processors are currently free.
    return Math.min(cpus,32) / 32 * free / total;
  } catch {
    return 0;
  }
}

export function metrics(db,nodeId) {
  const stats = db.prepare(`
    SELECT count(*) FILTER (WHERE state IN ('queued','running')) AS load,
      count(*) FILTER (WHERE state IN ('done','failed','timed_out')) AS total,
      count(*) FILTER (WHERE state='done') AS passed
    FROM jobs WHERE node=?
  `).get(nodeId);
  // Native jobs have 30 s leases. Discard old reports after a minute past lease end.
  const report = db.prepare(`
    SELECT result,deadline FROM jobs
    WHERE node=? AND tool='resources' AND state='done'
    ORDER BY deadline DESC,rowid DESC LIMIT 1
  `).get(nodeId);
  const capacity = report && report.deadline > Date.now()-60000 ? headroom(report.result) : 0;
  return {...stats,capacity};
}

function reliability(candidate) {
  const total = count(candidate.total);
  return (Math.min(count(candidate.passed),total)+1)/(total+2);
}

function compare(a,b) {
  return Math.max(count(a.load),Number(!!a.currentJob)) - Math.max(count(b.load),Number(!!b.currentJob))
    || reliability(b)-reliability(a);
}

export function rankAgents(candidates) {
  return [...candidates].sort((a,b)=>compare(a,b) || a.id.localeCompare(b.id));
}

const capacity = n => Number.isFinite(n) && n>=0 && n<=1 ? n : 0;

export function rankDevices(candidates) {
  return [...candidates].sort((a,b)=>compare(a,b)
    || capacity(b.capacity)-capacity(a.capacity)
    || count(b.seen)-count(a.seen)
    || a.id.localeCompare(b.id));
}
