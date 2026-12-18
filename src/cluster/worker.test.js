import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// Inject the transport at the process boundary. The worker and SQLite journal are real.
const child = `
  import { worker } from '${new URL('./worker.js',import.meta.url).href}';
  const {config, mode, lease} = JSON.parse(process.argv[1]);
  let calls = 0;
  await worker(config, async (cfg, receipt) => {
    if (mode === 'crash') {
      if (++calls === 1 && !receipt) return lease;
      process.exit(receipt?.job === lease.job ? 42 : 1);
    }
    if (mode === 'empty' || calls > 0) process.exit(receipt ? 2 : 0);
    if (receipt?.job !== lease.job || receipt.token !== lease.token ||
        receipt.output !== 'checkpoint' || !receipt.ok) process.exit(3);
    calls++;
    return {ack:true, accepted:mode === 'accepted'};
  }, async () => {
    if (mode !== 'crash') process.exit(4);
    return {job:lease.job, token:lease.token, ok:true, output:'checkpoint'};
  });
`;

test('worker replays a durable receipt after crash, only to the original peer', t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'collab-outbox-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const config = {
    url:'https://127.0.0.1:8443', pauseFile:path.join(dir,'pause'),
    cert:path.join(dir,'b.crt'), ca:path.join(dir,'a.crt')
  };
  fs.writeFileSync(config.cert,'B');
  fs.writeFileSync(config.ca,'A');
  const lease = {job:randomUUID(),token:randomUUID(),tool:'resources'};
  function run(mode, overrides={}) {
    const data = JSON.stringify({config:{...config,...overrides},mode,lease});
    const proc = spawnSync(process.execPath,['--input-type=module','-e',child,data],
      {encoding:'utf8',timeout:6000});
    assert.ifError(proc.error);
    assert.equal(proc.status, mode === 'crash' ? 42 : 0, mode + ': ' + proc.stderr);
  }
  run('crash');
  run('empty',{url:'https://127.0.0.1:8444'});
  run('empty',{cert:config.ca});
  run('empty',{ca:config.cert});
  run('accepted');
  run('crash');
  run('stale');
});
