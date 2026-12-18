import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Orchestrator } from './engine.js';
import { startCommand, completeCommand, failCommand } from '../commands/command.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Orchestrator(dir).registerAgent('wb', { type: 'workbuddy', pollInterval: 10 });
}

test('timeout fails pipeline and blocks dependents', async t => {
  const engine = setup(t);
  const result = await engine.executePipeline({ approval: 'user', steps: [
    { id: 'first', agent: 'wb', prompt: 'test', timeout: 5 },
    { id: 'second', agent: 'wb', prompt: 'test', depends_on: ['first'], timeout: 5 },
  ] });
  assert.equal(result.success, false);
  assert.match(result.results.first, /timed out/);
  assert.equal(result.results.second, undefined);
  assert.equal(result.needsApproval, false);
});

for (const success of [false, true]) {
  test('bridge propagates success=' + success, async t => {
    const engine = setup(t);
    const pending = engine.run('wb', 'test', { timeout: 2000 });
    const id = fs.readdirSync(path.join(engine.sharedDir, 'commands'))[0].split('.')[0];
    startCommand(engine.sharedDir, id, 'wb');
    (success ? completeCommand : failCommand)(engine.sharedDir, id, 'wb', 'response');
    const result = await pending;
    assert.equal(result.success, success);
    assert.equal(result.output ?? result.error, 'response');
  });
}

test('HTTP failure is not an agent result', async t => {
  const engine = setup(t).registerAgent('api', { type: 'continue' });
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 503 }));
  assert.match((await engine.run('api', 'test')).error, /503/);
});
