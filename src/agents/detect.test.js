import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,chmod} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {detectOne,CANDIDATES} from './detect.js';
import {STATES} from './availability.js';

async function fakeBin(t,name,body) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'ma-detect-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}));
  const file=path.join(dir,name);
  await writeFile(file,body);
  return dir;
}

test('a missing binary is OFFLINE, never AVAILABLE',async t=>{
  const spec={id:'ghost',product:'Ghost',binaries:['definitely-not-installed-xyz'],
    versionFlag:'--version',required:[]};
  const result=await detectOne(spec);
  assert.equal(result.installed,false);
  assert.equal(result.state,STATES.OFFLINE);
  assert.equal(result.reason,'NOT_INSTALLED');
});

test('installation alone never yields AVAILABLE and quota stays unknown',async t=>{
  const dir=await fakeBin(t,'probe.js',`
    const args=process.argv.slice(2);
    if (args.includes('--version')) { console.log('9.9.9'); process.exit(0); }
    console.log('--print --output-format --mcp-config --resume --add-dir');
  `);
  const spec={id:'probe',product:'Probe',binaries:['probe.js'],versionFlag:'--version',
    required:['--print','--output-format','--mcp-config','--resume','--add-dir'],
    nonInteractive:'--print',structured:'--output-format',mcp:'--mcp-config',
    workspace:'--add-dir',resume:'--resume',cancel:'local-process-only'};
  const previous=process.env.PATH;
  process.env.PATH=dir+path.delimiter+previous;
  t.after(()=>{process.env.PATH=previous;});
  const result=await detectOne(spec);
  assert.equal(result.installed,true);
  assert.equal(result.version,'9.9.9');
  assert.equal(result.state,STATES.UNKNOWN);
  assert.equal(result.authenticated,null);
  assert.equal(result.quota,'unknown');
  assert.deepEqual(result.capabilities,
    {nonInteractive:true,structuredOutput:true,mcp:true,workspace:true,sessionResume:true,
      cancel:'local-process-only'});
});

test('missing flags are reported as UNSUPPORTED with the exact list',async t=>{
  const dir=await fakeBin(t,'weak.js',`
    const args=process.argv.slice(2);
    if (args.includes('--version')) { console.log('1.0.0'); process.exit(0); }
    console.log('--print');
  `);
  const spec={id:'weak',product:'Weak',binaries:['weak.js'],versionFlag:'--version',
    required:['--print','--output-format','--resume'],
    nonInteractive:'--print',structured:'--output-format',mcp:null,workspace:null,
    resume:'--resume',cancel:null};
  const previous=process.env.PATH;
  process.env.PATH=dir+path.delimiter+previous;
  t.after(()=>{process.env.PATH=previous;});
  const result=await detectOne(spec);
  assert.equal(result.state,STATES.UNSUPPORTED);
  assert.deepEqual(result.missing,['--output-format','--resume']);
  assert.equal(result.capabilities.structuredOutput,false);
  assert.equal(result.capabilities.workspace,false);
});

test('candidate table keeps the required fields and never claims a workspace for plain models',()=>{
  for (const spec of CANDIDATES) {
    assert.ok(spec.id && spec.product && Array.isArray(spec.binaries));
    assert.ok(Array.isArray(spec.required));
  }
  const ollama=CANDIDATES.find(s=>s.id==='ollama');
  assert.equal(ollama.workspace,null);
  assert.equal(ollama.structured,null);
  assert.match(ollama.note,/not a tool-using agent/);
});

test('undocumented capabilities and unprobed help are not advertised',async t=>{
  const dir=await fakeBin(t,'model.js',"console.log(process.argv.includes('--version')?'1.0.0':'run');");
  const previous=process.env.PATH;
  process.env.PATH=dir;
  t.after(()=>{process.env.PATH=previous;});
  const spec={...CANDIDATES.find(s=>s.id==='ollama'),binaries:['model.js']};
  const result=await detectOne(spec);
  assert.deepEqual(result.capabilities,{nonInteractive:true,structuredOutput:false,mcp:false,
    workspace:false,sessionResume:false,cancel:'local-process-only'});
  const skipped=await detectOne(spec,{help:false});
  assert.ok(Object.values(skipped.capabilities).every(v=>!v));
});

test('relative search paths, traversal and failed or oversized help do not authorize a probe',async t=>{
  const dir=await fakeBin(t,'error.js',`
    if(process.argv.includes('--version')) console.log('1.0.0');
    else { console.log('--print'); process.exitCode=1; }
  `.trim());
  await writeFile(path.join(dir,'large.js'),"console.log(process.argv.includes('--version')?'1.0.0':'--print '+'x'.repeat(300000));");
  const previous=process.env.PATH;
  t.after(()=>{process.env.PATH=previous;});
  const spec={...CANDIDATES.find(s=>s.id==='workbuddy'),binaries:['error.js']};
  process.env.PATH=path.relative(process.cwd(),dir);
  if (!path.isAbsolute(process.env.PATH)) assert.equal((await detectOne(spec)).installed,false);
  process.env.PATH=dir;
  assert.equal((await detectOne({...spec,binaries:['sub/../error.js']})).installed,false);
  for (const name of ['error.js','large.js']) {
    const result=await detectOne({...spec,binaries:[name]});
    assert.equal(result.reason,'HELP_UNAVAILABLE');
    assert.ok(Object.values(result.capabilities).every(v=>!v));
  }
});
