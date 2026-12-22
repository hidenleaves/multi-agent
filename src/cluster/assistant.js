const instructions='Answer this question as plain text, in the language of the question. You have no tools or access to either device. Do not claim to perform actions. Keep your answer under 500 characters.';
export function deepseekConfig(env) {
  if (env.DEEPSEEK_API_KEY?.trim()) return {key:env.DEEPSEEK_API_KEY.trim(),source:'DEEPSEEK_API_KEY'};
  if (!/^https:\/\/api\.deepseek\.com\/anthropic\/?$/.test(env.ANTHROPIC_BASE_URL??''))
    throw Error('Expected DeepSeek official Anthropic endpoint. No credentials used.');
  const keys=[env.ANTHROPIC_AUTH_TOKEN,env.ANTHROPIC_API_KEY].filter(x=>x?.trim());
  if (new Set(keys).size!==1) throw Error('Missing or ambiguous DeepSeek credentials. Set DEEPSEEK_API_KEY locally.');
  return {key:keys[0].trim(),source:'Claude environment'};
}

export function responder(provider,model,env=process.env,request=fetch) {
  if (!['openai','anthropic','deepseek'].includes(provider) || !model) throw Error('Select openai, anthropic or deepseek and a model');
  const ds=provider==='deepseek';
  if (ds && !/^deepseek-[a-z0-9.-]+$/.test(model)) throw Error('Specify a DeepSeek model');
  const open=provider==='openai';
  const keyName=open?'OPENAI_API_KEY':'ANTHROPIC_API_KEY';
  const key=ds?deepseekConfig(env).key:env[keyName];
  if (!key) throw Error('Missing '+keyName);
  return async (text,signal)=>{
    const url=open?'https://api.openai.com/v1/responses':ds?
      'https://api.deepseek.com/anthropic/v1/messages':'https://api.anthropic.com/v1/messages';
    const headers=open?{authorization:'Bearer '+key}:{'x-api-key':key,'anthropic-version':'2023-06-01'};
    const body=open?{model,instructions,input:text,max_output_tokens:512,store:false,tools:[]}:
      {model,system:instructions,max_tokens:512,messages:[{role:'user',content:text}]};
    const response=await request(url,{method:'POST',redirect:'error',
      headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body),
      signal:AbortSignal.any([signal,AbortSignal.timeout(60000)])});
    if (!response.ok) throw Error('Model HTTP '+response.status);
    const data=await response.json();
    const parts=open?data.output?.filter(x=>x.type==='message').flatMap(x=>x.content):data.content;
    const answer=parts?.filter(x=>x.type===(open?'output_text':'text')).map(x=>x.text).join('\n').trim();
    if (!answer || data.status==='incomplete' || data.stop_reason==='max_tokens') throw Error('Incomplete model response');
    return answer;
  };
}

export class Assistant {
  constructor(box,id,peer,afterRow=0) {
    this.afterRow=afterRow;
    this.box=box;
    this.id=id;
    this.peer=peer;
    this.scope=box.direct.store.scope;
    box.db.exec(`CREATE TABLE IF NOT EXISTS assistant_requests(
      scope TEXT,id TEXT,state TEXT,at INTEGER,reply TEXT,PRIMARY KEY(scope,id))`);
  }
  next(now=Date.now()) {
    const {local,peer}=this.box.directory.list(now);
    if (!local.some(a=>a.id===this.id && a.capabilities.includes('chat')) ||
        !peer.some(a=>a.id===this.peer && a.capabilities.includes('chat'))) return;
    const row=this.box.db.prepare(`SELECT m.id,m.body,m.delivered FROM messages m
      WHERE m.scope=? AND m.rowid>? AND m.direction='in' AND m.reply IS NULL AND m.delivered BETWEEN ? AND ?
      AND json_extract(m.body,'$.to')=? AND json_extract(m.body,'$.from')=?
      AND json_extract(m.body,'$.kind')='ask'
      AND NOT EXISTS(SELECT 1 FROM assistant_requests a WHERE a.scope=m.scope AND a.id=m.id)
      AND NOT EXISTS(SELECT 1 FROM messages r WHERE r.scope=m.scope AND r.reply=m.id)
      ORDER BY m.rowid LIMIT 1`).get(this.scope,this.afterRow,now-300000,now,this.id,this.peer);
    if (row) return {id:row.id,text:JSON.parse(row.body).text};
  }
  async handle(item,approved,generate,signal,paused=()=>false) {
    const db=this.box.db;
    if (signal.aborted || paused() || this.next()?.id!==item.id) return 'skipped';
    const claimed=db.prepare('INSERT OR IGNORE INTO assistant_requests VALUES(?,?,?,?,NULL)')
      .run(this.scope,item.id,approved?'running':'declined',Date.now());
    if (!claimed.changes) return 'skipped';
    if (!approved) return 'declined';
    const finish=db.prepare('UPDATE assistant_requests SET state=?,reply=? WHERE scope=? AND id=?');
    try {
      const text=await generate(item.text,signal);
      signal.throwIfAborted();
      if (paused()) throw Error('Paused');
      db.exec('BEGIN IMMEDIATE');
      try {
        if (db.prepare('SELECT 1 FROM messages WHERE scope=? AND reply=?').get(this.scope,item.id))
          throw Error('Already answered');
        const reply=this.box.direct.reply(this.id,item.id,text);
        finish.run('queued',reply,this.scope,item.id);
        db.exec('COMMIT');
      } catch(e) { db.exec('ROLLBACK'); throw e; }
      return 'queued';
    } catch(e) { finish.run('failed',null,this.scope,item.id); throw e; }
  }
}
