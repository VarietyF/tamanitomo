import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const scratch = await mkdtemp(join(process.cwd(), 'dsh-fixture-'));
const cwd = join(scratch, 'workspace');
const dshHome = join(scratch, 'dsh-home');
await mkdir(cwd);
await mkdir(dshHome);
const patchFile = join(scratch, "fixture.patch.yml");
const receipt = join(scratch, "tool-receipt.txt");
await writeFile(patchFile, "- insert:\n    - id: fixture-tool\n      name: "+JSON.stringify(join(process.cwd(),"fixture-tool.mjs"))+"\n");
const requests = [];
const srv = createServer(async (req, res) => {
  const buffers = [];
  for await (const chunk of req) buffers.push(chunk);
  const chunks = Buffer.concat(buffers).toString();
  requests.push({url:req.url, body:chunks && JSON.parse(chunks)});
  const initial = requests.length === 1;
  const fixture = requests.length === 2 ? 'Fixture first reply' : 'Fixture second reply';
  if (req.url.endsWith('/models')) {
    res.writeHead(200, {'Content-Type':'application/json'});
    return res.end(JSON.stringify({data:[{id:'deepseek-v4-flash'}]}));
  }
  res.writeHead(200, {'Content-Type':'text/event-stream'});
  if (req.url.includes('messages')) {
    const event = (type, fields) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');
    event('message_start',{message:{id:'fixture',type:'message',role:'assistant',content:[],model:'deepseek-v4-flash',stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
    if (initial) {
      event('content_block_start',{index:0,content_block:{type:'tool_use',id:'fixture-tool-call',name:'record_fixture',input:{}}});
      event('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:'{"name":"only-once"}'}});
    } else {
      event('content_block_start',{index:0,content_block:{type:'text',text:''}});
      event('content_block_delta',{index:0,delta:{type:'text_delta',text:fixture}});
    }
    event('content_block_stop',{index:0});
    event('message_delta',{delta:{stop_reason:initial?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:3}});
    event('message_stop',{});
  } else {
    const base={ id:'fixture',object:'chat.completion.chunk',created:1,model:'deepseek-v4-flash'};
    const delta = initial ? {role:'assistant',tool_calls:[{index:0,id:'fixture-tool-call',type:'function',function:{name:'record_fixture',arguments:'{"name":"only-once"}'}}]} : {role:'assistant',content:fixture};
    for (const [part, finish_reason] of [[delta,null],[{},initial?'tool_calls':'stop']])
      res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:part,finish_reason}]})+'\n\n');
    res.write('data: [DONE]\n\n');
  }
  res.end();
});
await new Promise(r=>srv.listen(0,'127.0.0.1',r));
const config = {
  profile:'sdk-minimal', patches:[patchFile], cwd, processCwd:cwd, dshHome, provider:'deepseek-official', model:'deepseek-v4-flash',
  env:{ PATH:process.env.PATH, DSH_FIXTURE_RECEIPT:receipt, DEEPSEEK_API_KEY:'synthetic-fixture-key',
    DEEPSEEK_BASE_URL:'http://127.0.0.1:'+srv.address().port, DSH_SYSTEM_PROMPT:'Synthetic fixture persona.'},
  initializeTimeoutMs:15000, requestTimeoutMs:15000
};
try {
  let first;
  const h=new DeepSeekHarness(config);
  try { first=await h.run('fixture-owner-first'); }
  finally {await h.close();}
  assert.equal(first.finalResponse,'Fixture first reply');
  assert.ok(first.sessionId);
  const h2=new DeepSeekHarness(config);
  let second;
  try { second=await (await h2.resumeSession(first.sessionId)).run('fixture-owner-second'); }
  finally {await h2.close();}
  assert.equal(second.finalResponse,'Fixture second reply');
  assert.equal(second.sessionId,first.sessionId);
  assert.match(JSON.stringify(requests.at(-1)),/fixture-owner-first/);
  assert.match(JSON.stringify(requests.at(-1)),/fixture-owner-second/);
  assert.equal(await readFile(receipt,"utf8"),"only-once\n");
  assert.match(JSON.stringify(requests[1]),/fixture committed/);
  console.log('PASS: DSH published SDK subprocess boot, custom Cordis tool registration and one receipt, result returned to model, graceful close, resume and prior history projected');
} finally {srv.close();}
