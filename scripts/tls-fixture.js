import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

function openssl() {
  if (process.env.OPENSSL) return process.env.OPENSSL;
  if (process.platform === 'win32') {
    const git = execFileSync('where.exe',['git.exe'],{encoding:'utf8'}).split('\n')[0].trim();
    const bundled = path.resolve(path.dirname(git),'../usr/bin/openssl.exe');
    if (fs.existsSync(bundled)) return bundled;
  }
  return 'openssl';
}

export function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'collab-'));
  const file = name=>path.join(dir,name);
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  function cert(name) {
    const key=file(name+'.key'), cert=file(name+'.crt');
    execFileSync(openssl(),['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
      '-nodes','-subj','/CN='+name,'-addext','subjectAltName=IP:127.0.0.1','-days','1','-keyout',key,'-out',cert],{stdio:'pipe'});
    return {key,cert};
  }
  return {file,cert};
}
