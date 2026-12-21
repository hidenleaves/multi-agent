import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {isolate} from './workspace.js';
import {summarize} from './runner.js';
import {createHash} from 'node:crypto';

test('review evidence covers the full tracked diff without exporting commands or local filenames',()=>{
  const diff='X'.repeat(70000)+'final change';
  const text=summarize({diff,changedFiles:['private.txt'],testCommands:['private command'],toolCalls:4},'abcd');
  assert.deepEqual(JSON.parse(text),{base:'abcd',changedFiles:1,confirmedTests:1,toolCalls:4,
    trackedDiffSha256:createHash('sha256').update(diff).digest('hex')});
  assert.ok(!text.includes('private'));
  assert.equal(JSON.parse(summarize({diff:null})).trackedDiffSha256,null);
});

function project(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mesh-source-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
  const workspace=path.join(root,'project');
  const cfg={allowedWorkspaces:[workspace],worktreeRoot:path.join(root,'jobs')};
  fs.mkdirSync(workspace);
  fs.mkdirSync(cfg.worktreeRoot);
  const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe'}).trim();
  git(workspace,'init','-q');
  fs.writeFileSync(path.join(workspace,'file'),'original');
  git(workspace,'add','file');
  git(workspace,'-c','user.name=mesh','-c','user.email=test@example.invalid','commit','-qm','initial');
  return {cfg,git,workspace};
}

test('simultaneous build and edit operate on isolated commits and never push',async t=>{
  const {cfg,workspace,git}=project(t);
  const [a,b]=await Promise.all(['edit','build'].map(profile=>isolate(cfg,{workspace,profile},randomUUID())));
  assert.equal(a.base,git(workspace,'rev-parse','HEAD'));
  assert.equal(b.base,a.base);
  assert.notEqual(a.cwd,b.cwd);
  assert.equal(git(a.cwd,'remote'),'');
  assert.match(git(a.cwd,'branch','--show-current'),/^mesh\//);
  fs.writeFileSync(path.join(a.cwd,'file'),'edited');
  assert.equal(fs.readFileSync(path.join(b.cwd,'file'),'utf8'),'original');
  assert.equal(git(workspace,'status','--porcelain'),'');
  await assert.rejects(isolate(cfg,{workspace,profile:'edit'},path.basename(a.cwd)));
});

test('reject unapproved roots, dirty projects, nested output, and paths as job IDs',async t=>{
  const {cfg,workspace}=project(t);
  const task={workspace,profile:'build'};
  await assert.rejects(isolate(cfg,task,'../outside'));
  await assert.rejects(isolate({...cfg,allowedWorkspaces:[]},task,randomUUID()));
  await assert.rejects(isolate({...cfg,worktreeRoot:workspace},task,randomUUID()));
  fs.writeFileSync(path.join(workspace,'file'),'uncommitted');
  await assert.rejects(isolate(cfg,task,randomUUID()),/clean/);
});
