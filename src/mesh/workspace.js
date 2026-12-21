import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {realpath,mkdir,lstat} from 'node:fs/promises';
import path from 'node:path';

const exec=promisify(execFile);
const inside=(base,dir)=>{
  const rel=path.relative(base,dir);
  return rel==='' || (rel!=='..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel));
};

// Use an independent shallow checkout. Even a local commit cannot modify the source refs.
export async function isolate(cfg,template,job,signal) {
  if (!/^[a-f0-9-]{36}$/i.test(job) || !path.isAbsolute(template.workspace) ||
      !Array.isArray(cfg.allowedWorkspaces)) throw Error('Missing local grant');
  const source=await realpath(template.workspace);
  const allowed=await Promise.all(cfg.allowedWorkspaces.filter(p=>path.isAbsolute(p)).map(p=>realpath(p)));
  if (!allowed.some(base=>inside(base,source))) throw Error('Workspace denied');
  if (!template.profile || template.profile==='analyze') return {cwd:source};
  if (!path.isAbsolute(cfg.worktreeRoot)) throw Error('Missing output root');
  const root=await realpath(cfg.worktreeRoot);
  if (inside(source,root) || !((await lstat(root)).isDirectory())) throw Error('Invalid output root');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  async function git(cwd,...args) {
    const {stdout}=await exec('git',['-c','protocol.allow=never','-c','protocol.file.allow=always',...args],
      {cwd,env,signal,timeout:30000,windowsHide:true,maxBuffer:4194304});
    return stdout.trim();
  }
  if (await realpath(await git(source,'rev-parse','--show-toplevel'))!==source)
    throw Error('Grant must cover the project root');
  const base=await git(source,'rev-parse','--verify','HEAD^{commit}');
  if (!/^[0-9a-f]{40,64}$/.test(base) || await git(source,'status','--porcelain'))
    throw Error('Source must be clean and committed');
  const tree=await git(source,'ls-tree','-r',base);
  if (/^(120000|160000) /m.test(tree)) throw Error('Links and submodules require review');
  const cwd=path.join(root,job);
  await mkdir(cwd,{mode:0o700});
  await git(cwd,'init','--quiet');
  await git(cwd,'fetch','--quiet','--no-tags','--depth=1',source,base);
  await git(cwd,'checkout','--quiet','-b','mesh/'+job,base);
  return {cwd,base};
}
