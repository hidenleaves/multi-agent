import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const protocol = '2024-11-05';
export const deviceInfo = 'openclaw.device.info';
const fail = code => { throw new Error(code); };

// Numeric loopback only. No environment proxy, redirect handling or remote-supplied URL.
function request(port, token, payload, signal) {
  return new Promise((resolve,reject)=>{
    const req = http.request({
      host:'127.0.0.1', port, path:'/', method:'POST', agent:false, signal,
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+token}
    }, async res=>{
      try {
        if ([401,403].includes(res.statusCode)) fail('DENIED');
        if (!payload.id && res.statusCode===204) return resolve();
        if (res.statusCode!==200) fail('UNAVAILABLE');
        let data='';
        res.setEncoding('utf8');
        for await (const part of res) {
          data+=part;
          if (data.length>524288) fail('INVALID_RESPONSE');
        }
        const packet=JSON.parse(data);
        if (packet?.jsonrpc!=='2.0' || packet.id!==payload.id || packet.error ||
            !packet.result || typeof packet.result!=='object') fail('INVALID_RESPONSE');
        resolve(packet.result);
      } catch(error) {
        res.destroy();
        reject(error);
      }
    });
    req.on('error',reject);
    req.end(JSON.stringify({jsonrpc:'2.0',...payload}));
  });
}

export class LocalMcpProvider {
  id='openclaw';
  apiVersion=1;
  constructor(options) { this.options=options; }

  async rpc(method,params,signal) {
    const opts=this.options;
    const port=opts.port ?? 8765;
    if (!Number.isInteger(port) || port<1 || port>65535 || opts.allowDeviceInfo!==true ||
        Object.keys(opts).some(k=>!['port','tokenFile','allowDeviceInfo'].includes(k))) fail('DENIED');
    if(typeof opts.tokenFile!=='string') fail('DENIED');
    const token=(await readFile(opts.tokenFile,{encoding:'utf8',signal})).trim();
    if (!/^[A-Za-z0-9._~+/=-]{16,512}$/.test(token)) fail('DENIED');
    const id=method==='notifications/initialized' ? undefined : randomUUID();
    signal.throwIfAborted();
    const cancel=()=>request(port,token,{
      method:'notifications/cancelled',params:{requestId:id}
    },AbortSignal.timeout(750)).catch(()=>{});
    if (method==='tools/call') signal.addEventListener('abort',cancel,{once:true});
    try { return await request(port,token,{id,method,params},signal); }
    finally { signal.removeEventListener('abort',cancel); }
  }

  async discoverCapabilities(signal) {
    const hello=await this.rpc('initialize',{
      protocolVersion:protocol,capabilities:{},clientInfo:{name:'multi-agent',version:'1.0.0'}
    },signal);
    if (hello.protocolVersion!==protocol || hello.serverInfo?.name!=='openclaw-tray-mcp' ||
        !/^[0-9]+(?:\.[0-9]+){2,3}(?:[-+][\w.-]+)?$/.test(hello.serverInfo.version) ||
        !hello.capabilities?.tools) fail('INCOMPATIBLE');
    await this.rpc('notifications/initialized',{},signal);
    const {tools}=await this.rpc('tools/list',{},signal);
    if (!Array.isArray(tools)) fail('INVALID_RESPONSE');
    return {version:hello.serverInfo.version,protocol,advertised:tools.length,
      capabilities:tools.some(x=>x?.name==='device.info') ? [deviceInfo] : []};
  }

  async invokeCapability(tool,signal) {
    if (tool!==deviceInfo) fail('DENIED');
    const data=await this.rpc('tools/call',{name:'device.info',arguments:{}},signal);
    if (data.isError===true) fail('TOOL_ERROR');
    const item=data.content?.[0];
    if (data.isError!==false || item?.type!=='text') fail('INVALID_RESPONSE');
    const info=JSON.parse(item.text);
    if (info.systemName!=='Windows') fail('INVALID_RESPONSE');
    // No machine name, network addresses, locale or free-form remote instructions.
    return JSON.stringify({systemName:info.systemName});
  }
}
