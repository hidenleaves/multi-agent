import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

function identity(config) {
  const url = new URL(config.url);
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('HTTPS required');
  const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return JSON.stringify([url.origin, digest(config.cert), digest(config.ca)]);
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export async function worker(config, exchange, execute) {
  if (!config.pauseFile) throw Error('Missing pauseFile');
  const scope = identity(config);
  const db = new DatabaseSync(config.receiptDb ?? config.pauseFile + '.receipts.db');
  try {
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS outbox (
        scope TEXT PRIMARY KEY, receipt TEXT NOT NULL
      );
    `);
    const read = db.prepare('SELECT receipt FROM outbox WHERE scope=?');
    const write = db.prepare('INSERT INTO outbox VALUES(?,?)');
    const clear = db.prepare('DELETE FROM outbox WHERE scope=? AND receipt=?');
    let delay = 1000;
    console.log('Worker active | Ctrl+C to exit | pause via', config.pauseFile);
    for (;;) {
      if (fs.existsSync(config.pauseFile)) {
        await sleep(1000);
        continue;
      }
      // Never forward a pending result to a newly configured trust domain.
      if (identity(config) !== scope) throw Error('Certificate changed. Restart worker.');
      const pending = read.get(scope)?.receipt;
      const receipt = pending ? JSON.parse(pending) : undefined;
      let packet;
      try {
        packet = await exchange(config, receipt);
        if (receipt) {
          if (packet.ack !== true || typeof packet.accepted !== 'boolean') throw Error('Invalid ACK');
        } else if (packet.job !== undefined &&
          (typeof packet.job !== 'string' || !uuid.test(packet.job) ||
           typeof packet.token !== 'string' || !uuid.test(packet.token) ||
           typeof packet.tool !== 'string')) {
          throw Error('Invalid lease');
        }
      } catch (error) {
        console.error('Connection failed', error.code || 'request rejected');
        delay = Math.min(delay * 2, 30000);
        await sleep(delay);
        continue;
      }
      delay = 1000;
      if (receipt) {
        // Both accepted and stale are final for this particular lease.
        clear.run(scope, pending);
        console.log(receipt.job, packet.accepted ? 'recorded' : 'stale');
      } else if (packet.job && !fs.existsSync(config.pauseFile)) {
        console.log(JSON.stringify({job:packet.job, tool:packet.tool}));
        const result = await execute(config, packet);
        // Fail closed on a journal error instead of polling for more work.
        write.run(scope, JSON.stringify(result));
        continue;
      }
      await sleep(delay);
    }
  } finally {
    db.close();
  }
}
