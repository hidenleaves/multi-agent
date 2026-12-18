import { tools, providerFor } from '../cluster/tools.js';
import { NativeProvider } from './native.js';
import { LocalMcpProvider } from './openclaw.js';

function reason(error) {
  return ['DENIED','INCOMPATIBLE','INVALID_RESPONSE','TOOL_ERROR','TIMED_OUT'].includes(error?.message)
    ? error.message : 'UNAVAILABLE';
}

async function bounded(fn,ms) {
  const controller=new AbortController();
  let timer;
  try {
    return await Promise.race([fn(controller.signal),new Promise((_,reject)=>{
      timer=setTimeout(()=>{reject(Error('TIMED_OUT'));controller.abort();},ms);
    })]);
  } finally { clearTimeout(timer); }
}

export class ProviderRegistry {
  #entries=new Map();
  constructor(timeout=4000) { this.timeout=timeout; }
  register(provider) {
    if (provider.apiVersion!==1 || !tools.some(t=>providerFor(t)===provider.id) ||
        typeof provider.discoverCapabilities!=='function' || typeof provider.invokeCapability!=='function')
      throw Error('INCOMPATIBLE');
    if (this.#entries.has(provider.id)) throw Error('Duplicate provider');
    this.#entries.set(provider.id,{provider,report:{id:provider.id,online:false,capabilities:[]},until:0});
    return this;
  }
  async discover(force=false) {
    return Promise.all([...this.#entries.values()].map(async entry=>{
      const {provider}=entry;
      if (force || Date.now()>=entry.until) {
        try {
          const info=await bounded(signal=>provider.discoverCapabilities(signal),this.timeout);
          const capabilities=tools.filter(t=>providerFor(t)===provider.id && info.capabilities.includes(t));
          entry.report={...info,id:provider.id,online:true,capabilities};
        } catch(error) {
          entry.report={id:provider.id,online:false,error:reason(error),capabilities:[]};
        }
        entry.until=Date.now()+5000;
      }
      return structuredClone(entry.report);
    }));
  }
  async capabilities() { return (await this.discover()).flatMap(x=>x.capabilities); }
  cachedCapabilities() { return [...this.#entries.values()].flatMap(x=>x.report.capabilities); }
  async execute({job,token,tool},stop) {
    const entry=this.#entries.get(providerFor(tool));
    try {
      if (!entry || !(await this.capabilities()).includes(tool)) throw Error('DENIED');
      const output=await bounded(signal=>entry.provider.invokeCapability(tool,
        stop ? AbortSignal.any([signal,stop]) : signal),
        entry.provider.id==='native' ? 11000 : this.timeout);
      if (typeof output!=='string' || output.length>1024) throw Error('INVALID_RESPONSE');
      return {job,token,ok:true,output};
    } catch(error) {
      if (entry) entry.until=0;
      const code=reason(error);
      const uncertain=entry?.provider.id==='openclaw' && ['UNAVAILABLE','INVALID_RESPONSE'].includes(code);
      return {job,token,ok:false,output:uncertain ? 'UNKNOWN' : code};
    }
  }
}

export function providers(config) {
  const registry=new ProviderRegistry().register(new NativeProvider(config));
  if (config.openclaw?.allowDeviceInfo===true) registry.register(new LocalMcpProvider(config.openclaw));
  return registry;
}
