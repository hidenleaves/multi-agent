import { randomUUID } from 'node:crypto';
import { tools } from './tools.js';

export function initDag(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps(
      job TEXT PRIMARY KEY REFERENCES jobs(id), run TEXT NOT NULL,
      step TEXT NOT NULL, priority INTEGER NOT NULL, UNIQUE(run,step));
    CREATE TABLE IF NOT EXISTS edges(
      child TEXT REFERENCES steps(job), parent TEXT REFERENCES steps(job),
      PRIMARY KEY(child,parent));
    CREATE INDEX IF NOT EXISTS edges_parent ON edges(parent);
    CREATE INDEX IF NOT EXISTS jobs_node_state ON jobs(node,state);
  `);
}

function validate(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 256)
    throw Error('Expected an array of 1–256 steps');
  const graph = new Map();
  const validId = id => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);
  for (const step of steps) {
    const { id, node, tool, dependsOn = [], priority = 0 } = step ?? {};
    if (!validId(id) || !validId(node) || !tools.includes(tool) ||
        !Array.isArray(dependsOn) || dependsOn.length >= steps.length ||
        !dependsOn.every(validId) || new Set(dependsOn).size !== dependsOn.length ||
        !Number.isSafeInteger(priority) || graph.has(id) ||
        Object.keys(step).some(k => !['id','node','tool','dependsOn','priority'].includes(k)))
      throw Error('Invalid or duplicate step');
    graph.set(id, dependsOn);
  }
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw Error('Dependency cycle');
    if (!graph.has(id)) throw Error('Unknown dependency');
    visiting.add(id);
    for (const parent of graph.get(id)) visit(parent);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of graph.keys()) visit(id);
}

export function submitDag(queue, steps) {
  validate(steps);
  const run = randomUUID();
  const jobs = Object.fromEntries(steps.map(({id}) => [id,randomUUID()]));
  const { db } = queue;
  return queue.change('submit-dag', run, () => {
    const nodeExists = db.prepare('SELECT 1 FROM nodes WHERE id=? AND fingerprint IS NOT NULL');
    const enqueue = db.prepare("INSERT INTO jobs(id,node,tool,state) VALUES(?,?,?,'queued')");
    const addStep = db.prepare('INSERT INTO steps(job,run,step,priority) VALUES(?,?,?,?)');
    const addEdge = db.prepare('INSERT INTO edges(child,parent) VALUES(?,?)');
    for (const {id,node,tool,priority = 0} of steps) {
      if (!nodeExists.get(node)) throw Error('Unknown device');
      enqueue.run(jobs[id],node,tool);
      addStep.run(jobs[id],run,id,priority);
    }
    for (const {id,dependsOn = []} of steps)
      for (const parent of dependsOn) addEdge.run(jobs[id],jobs[parent]);
    return {run,jobs};
  });
}

// A failed prerequisite blocks its entire downstream branch, never its siblings.
export function propagate(db) {
  return db.prepare(`
    WITH RECURSIVE blocked(id) AS (
      SELECT e.child FROM edges e JOIN jobs p ON p.id=e.parent
        JOIN jobs c ON c.id=e.child
        WHERE p.state IN ('failed','cancelled','timed_out','stop_pending') AND c.state='queued'
      UNION
      SELECT e.child FROM edges e JOIN blocked b ON b.id=e.parent
    )
    UPDATE jobs SET state='failed', result='Prerequisite failed or cancelled'
    WHERE state='queued' AND id IN (SELECT id FROM blocked)
  `).run();
}

export function nextJob(db, id, capabilities) {
  return db.prepare(`
    SELECT j.id,j.tool FROM jobs j LEFT JOIN steps s ON s.job=j.id
    WHERE j.node=? AND j.state='queued' AND j.tool IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (
        SELECT 1 FROM edges e JOIN jobs p ON p.id=e.parent
        WHERE e.child=j.id AND p.state<>'done'
      )
    ORDER BY COALESCE(s.priority,0) DESC,j.rowid LIMIT 1
  `).get(id,JSON.stringify(capabilities));
}

export function dagStatus(db) {
  return db.prepare(`
    SELECT run,step,job,priority,(
      SELECT json_group_array(p.step ORDER BY e.rowid)
      FROM edges e JOIN steps p ON p.job=e.parent WHERE e.child=s.job
    ) AS dependsOn FROM steps s ORDER BY s.rowid
  `).all().map(row => ({...row,dependsOn:JSON.parse(row.dependsOn)}));
}
