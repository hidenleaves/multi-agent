import os from 'node:os';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

export class NativeProvider {
  id='native';
  apiVersion=1;
  constructor(config) { this.file=config.file; }
  discoverCapabilities() {
    return {capabilities:this.file ? ['resources','sha256'] : ['resources']};
  }
  async invokeCapability(tool) {
    if (tool === 'resources') {
      return JSON.stringify({cpus:os.cpus().length,free:os.freemem(),total:os.totalmem()});
    } else if (tool === 'sha256' && this.file) {
      const stat = fs.lstatSync(this.file);
      if (!stat.isFile() || stat.size > 64*1024*1024) throw Error();
      const hash = createHash('sha256');
      for await (const bytes of fs.createReadStream(this.file,{signal:AbortSignal.timeout(10000)}))
        hash.update(bytes);
      return hash.digest('hex');
    } else throw Error();
  }
}
