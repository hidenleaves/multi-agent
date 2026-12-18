import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {probe,run} from './workbuddy.js';

// Local protocol fixture only. No account, external service or real prompt.
async function fixture(t,mode) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'ma-wb-fixture-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}));
  const executable=path.join(dir,'cli.cjs');
  const source=`
    const mode=${JSON.stringify(mode)};
    const args=process.argv.slice(2);
    if(args[0]==='--version') console.log('1.2.3');
    else if(args[0]==='--help') console.log(mode==='legacy'?'--print':
      '--print --tools --strict-mcp-config --no-session-persistence --max-turns --output-format --input-format');
    else {
      require('node:assert/strict').deepEqual(args,['--print','--tools','','--strict-mcp-config',
        '--no-session-persistence','--max-turns','1','--input-format','text','--output-format','json']);
      const stdin=require('node:fs').readFileSync(0,'utf8');
      if(!stdin.includes('--NOT-AN-OPTION'))process.exit(2);
      if(mode==='empty')process.exit(0);
      if(mode==='partial') console.log('{"type":"assistant","result":"ack"}');
      else console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'ok'}));
      if(mode==='failed')process.exitCode=1;
    }`;
  await writeFile(executable,source);
  return {enabled:true,executable,sha256:createHash('sha256').update(source).digest('hex')};
}

test('WorkBuddy probe fails closed for disabled, missing, changed or legacy CLI',async t=>{
  assert.equal((await probe({})).state,'BLOCKED');
  const cfg=await fixture(t,'legacy');
  assert.equal((await probe(cfg)).reason,'UNSUPPORTED_FLAGS');
  assert.equal((await probe({...cfg,sha256:'0'.repeat(64)})).state,'BLOCKED');
  assert.equal((await run(cfg,'hello',AbortSignal.abort())).state,'BLOCKED');
  await rm(cfg.executable);
  assert.equal((await probe(cfg)).state,'BLOCKED');
});
test('mock CodeBuddy CLI requires terminal evidence and tool-free fixed arguments',async t=>{
  for(const mode of ['empty','partial','failed','ok']) {
    const cfg=await fixture(t,mode);
    const result=await run(cfg,'--NOT-AN-OPTION');
    if(mode==='ok')assert.deepEqual(result,{state:'SUCCEEDED',text:'ok'});
    else assert.equal(result.state,'UNKNOWN');
  }
});
