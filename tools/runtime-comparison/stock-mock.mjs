import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

if (process.argv.length !== 3) throw new Error('Supply the isolated Hermes benchmark directory.');
const root = resolve(process.argv[2]);
const rewrite = fileURLToPath(new URL('../../src/main.mjs', import.meta.url));
const python = join(root, 'reference/.venv/bin/python');
const hermes = join(root, 'reference/.venv/bin/hermes');
const home = join(root, 'stock-profile');
const providerKey = 'tamanitomo-mock-provider-key';
const gatewayKey = 'tamanitomo-mock-gateway-key';
const model = 'gpt-4o-mini';
const fixedReply = 'A grounded response from the loopback fixture. '.repeat(5).trim();
let liveSample;
const answers = new Map([['stock','fixture-'+randomUUID()]]);
let stockAuxiliary=0;
const provider = createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({object:'list',data:[{id:model,object:'model',context_length:128000}]}));
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  const input = JSON.parse(bytes);
  const currentUser = input.messages?.findLast(message=>message.role==='user');
  const mainRequest = Boolean(input.tools?.length && JSON.stringify(currentUser?.content ?? '')
    .includes('The owner provides routine details about a basil plant.'));
  if (!req.url.endsWith('/chat/completions') || (mainRequest && (!liveSample || !req.url.startsWith('/' + liveSample.arm + '/')))) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({error:{message:'Unexpected fixture request'}}));
  }
  assert.equal(input.model, model);
  const sample = liveSample;
  const toolBytes = Buffer.byteLength(JSON.stringify(input.tools ?? []));
  if (mainRequest) sample.requests.push({bodyBytes:bytes.length, dialogueBytes:Buffer.byteLength(JSON.stringify(input.messages)),
    toolBytes, toolCount: input.tools?.length ?? 0, toProviderMs: performance.now() - sample.started});
  else if (req.url.startsWith('/stock/')) stockAuxiliary++;
  const base = {id:'fixture',created:1,model};
  if (!input.stream) {
    res.writeHead(200, {'Content-Type':'application/json'});
    return res.end(JSON.stringify({...base, object:'chat.completion', choices:[{index:0,finish_reason:'stop',
      message:{role:'assistant',content:fixedReply}}]}));
  }
  res.writeHead(200, {'Content-Type':'text/event-stream'});
  for (const [delta, finish_reason] of [[{role:'assistant',content:fixedReply},null],[{},'stop']]) {
    res.write('data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  }
  res.end('data: [DONE]\n\n');
});
async function listen(server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return 'http://127.0.0.1:'+server.address().port;
}
const fixture = await listen(provider);
const stockPort = createServer();
const piPort = createServer();
const [gateway, pi] = await Promise.all([listen(stockPort), listen(piPort)]);
await Promise.all([new Promise(resolve => stockPort.close(resolve)), new Promise(resolve => piPort.close(resolve))]);
const env = {PATH:join(root,'reference/.venv/bin')+':/usr/bin:/bin',HERMES_HOME:home,COMPANION_HOME:home,
  XDG_CACHE_HOME:join(root,'cache'),PYTHONDONTWRITEBYTECODE:'1',API_SERVER_KEY:gatewayKey,OPENAI_API_KEY:providerKey};
execFileSync(python,['-c',`import os,pathlib,sys,yaml
p=pathlib.Path(os.environ['HERMES_HOME'])/'config.yaml'
assert p.is_file(), 'Run stock companion init first'
d=yaml.safe_load(p.read_text()) or {}
d['model']={'default':'gpt-4o-mini','provider':'custom','base_url':sys.argv[1]+'/stock/v1','api_mode':'chat_completions'}
d.setdefault('platforms',{})['api_server']={'enabled':True,'extra':{'host':'127.0.0.1','port':int(sys.argv[2])}}
p.write_text(yaml.safe_dump(d,sort_keys=False))
`,fixture,new URL(gateway).port],{cwd:root,env});
const child = spawn(hermes,['gateway','run','--accept-hooks'],{env,cwd:home,stdio:['ignore','pipe','pipe']});
let diagnostics = '';
child.stdout.on('data',data=>{ diagnostics = (diagnostics + data).slice(-6000); });
child.stderr.on('data',data=>{ diagnostics = (diagnostics + data).slice(-6000); });
const temp = await mkdtemp(join(root,'pi-trial-'));
const piChild = spawn(process.execPath, [rewrite], { cwd: temp, stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: env.PATH, TAMANITOMO_DATA: temp, TAMANITOMO_TOKEN: gatewayKey, TAMANITOMO_MODEL: model,
    TAMANITOMO_PORT: new URL(pi).port, TAMANITOMO_BASE_URL: fixture + '/pi/v1', TAMANITOMO_API_KEY: providerKey } });
let piDiagnostics = '';
piChild.stdout.on('data', data => { piDiagnostics = (piDiagnostics + data).slice(-6000); });
piChild.stderr.on('data', data => { piDiagnostics = (piDiagnostics + data).slice(-6000); });
try {
  async function ready(origin, service, diagnostic) {
    for (let i = 0; i < 100 && service.exitCode === null; i++) {
      try {
        const models = await fetch(origin + '/v1/models', {
          headers: { Authorization: 'Bearer ' + gatewayKey }, signal: AbortSignal.timeout(800),
        });
        if (models.ok) return;
      } catch { /* Wait for the loopback listener. */ }
      await delay(150);
    }
    throw new Error('Gateway failed to start. ' + diagnostic());
  }
  await Promise.all([ready(gateway, child, () => diagnostics), ready(pi, piChild, () => piDiagnostics)]);
  const created = await fetch(pi + '/api/profiles', {
    method: 'POST', headers: { Authorization: 'Bearer ' + gatewayKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Lark', owner: 'Sam', persona: 'A practical and curious garden companion.' }),
  });
  assert.equal(created.status, 201);
  const { id: profile } = await created.json();
  for (let turn=1;turn<=50;turn++) {
    const text='Turn '+turn+' '+ 'The owner provides routine details about a basil plant. '.repeat(6).trim();
    for (const arm of turn%2 ? ['stock','pi'] : ['pi','stock']) {
      const sessionHeader = arm==='stock' ? 'X-Hermes-Session-Id' : 'X-Tamanitomo-Conversation';
      const session = answers.get(arm);
      const sample={arm,turn,started:performance.now(),requests:[]};
      liveSample=sample;
      const response=await fetch((arm==='stock'?gateway:pi)+'/v1/chat/completions',{
        method:'POST',headers:{Authorization:'Bearer '+gatewayKey,'Content-Type':'application/json',
          ...(session?{[sessionHeader]:session}:{}),'Idempotency-Key':'fixture-turn-'+turn},
        body: JSON.stringify({model:arm==='stock'?model:profile,messages:[{role:'user',content:text}],stream:true}),
        signal:AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(arm+' status '+response.status+' '+await response.text()+' '+diagnostics.slice(-2500));
      const nextSession=response.headers.get(sessionHeader);
      assert.ok(nextSession, arm+' continuity header missing');
      answers.set(arm,nextSession);
      const decoder=new TextDecoder();
      let pending='', reply='';
      for await (const chunk of response.body) {
        pending+=decoder.decode(chunk,{stream:true});
        const lines=pending.split('\n');
        pending=lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ') || line.trim()==='data: [DONE]') continue;
          const part=JSON.parse(line.slice(6));
          if (part.error) throw new Error(arm+' '+JSON.stringify(part.error)+' '+diagnostics.slice(-2500));
          const delta=part.choices?.[0]?.delta?.content;
          if (!delta) continue;
          sample.ttftMs ??=performance.now()-sample.started;
          reply+=delta;
        }
      }
      sample.totalMs=performance.now()-sample.started;
      delete sample.started;
      assert.equal(reply.trim(),fixedReply,arm+' turn '+turn+' '+diagnostics.slice(-2500));
      assert.equal(sample.requests.length,1,arm+' turn '+turn);
      console.log(JSON.stringify(sample));
    }
  }
  console.error('Stock auxiliary calls:',stockAuxiliary);
} finally {
  await Promise.all([child, piChild].map(async process => {
    if (process.exitCode !== null || process.signalCode !== null) return;
    const closed = once(process, 'close');
    process.kill('SIGTERM');
    await closed;
  }));
  await new Promise(resolve=>provider.close(resolve));
  await rm(temp,{recursive:true,force:true});
}
