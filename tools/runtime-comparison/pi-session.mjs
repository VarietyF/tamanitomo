import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir, mkdtemp, readFile} from "node:fs/promises";
import {join} from "node:path";
import {createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager} from "@earendil-works/pi-coding-agent";

const dir = await mkdtemp(join(process.cwd(), "fixture-"));
const requests = [];
const server = createServer(async (req, res) => {
  const buffers = [];
  for await (const data of req) buffers.push(data);
  requests.push(JSON.parse(Buffer.concat(buffers)));
  const base = {id:"mock", object:"chat.completion.chunk", created:1, model:"fixture"};
  res.writeHead(200, {"Content-Type": "text/event-stream"});
  for (const [delta, finish_reason] of [[{role:"assistant", content:"fixture reply"},null],[{},"stop"]]) {
    res.write("data: "+JSON.stringify({...base, choices:[{index:0,delta,finish_reason}]})+"\n\n");
  }
  res.end("data: [DONE]\n\n");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
try {
  const agentDir = join(dir, "agent");
  await mkdir(agentDir);
  const modelRuntime = await ModelRuntime.create({authPath:join(agentDir,"auth.json"),modelsPath:join(agentDir,"models.json")});
  modelRuntime.registerProvider("fixture", {
    baseUrl:"http://127.0.0.1:"+server.address().port+"/v1", apiKey:"fixture-key", api:"openai-completions",
    models:[{type:"chat", id:"fixture", name:"fixture", reasoning:false, input:["text"], cost:{input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:8192, maxTokens:1024}]
  });
  const model = modelRuntime.getModel("fixture","fixture");
  assert.ok(model);
  const settingsManager = SettingsManager.inMemory({compaction:{enabled:false}});
  const extension = pi => {
    pi.on("before_agent_start", event => ({message:{customType:"fixture-continuity",content:"snapshot:"+event.prompt,display:false}}));
    pi.on("context", event => {
      const last = event.messages.findLastIndex(msg => msg.customType === "fixture-continuity");
      return {messages:event.messages.filter((msg,index) => msg.customType !== "fixture-continuity" || index === last)};
    });
  };
  async function turn(sessionManager, prompt) {
    const loader = new DefaultResourceLoader({cwd:dir, agentDir, settingsManager, extensionFactories:[extension], noContextFiles:true, noSkills:true, systemPromptOverride:()=> "Fixture persona.", appendSystemPromptOverride:()=>[]});
    await loader.reload();
    const {session} = await createAgentSession({cwd:dir,agentDir,sessionManager,modelRuntime,model,resourceLoader:loader,settingsManager,noTools:true});
    const events=[];
    session.subscribe(event=>events.push(event.type === "message_update" ? event.assistantMessageEvent.type : event.type));
    try {
      await session.prompt(prompt);
      assert.equal(session.getLastAssistantText(),"fixture reply");
      assert.ok(events.includes("text_delta"));
      assert.ok(events.includes("agent_settled"));
      return sessionManager.getSessionFile();
    } finally {session.dispose();}
  }
  const file=await turn(SessionManager.create(dir,join(dir,"sessions")), "first");
  const second=await turn(SessionManager.open(file), "second");
  assert.equal(file,second);
  assert.equal(requests.length,2);
  assert.match(JSON.stringify(requests[0]),/snapshot:first/);
  assert.match(JSON.stringify(requests[1]),/snapshot:second/);
  assert.doesNotMatch(JSON.stringify(requests[1]),/snapshot:first/);
  const persisted=(await readFile(file,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
  assert.deepEqual(persisted.filter(line=>line.message?.role==="user").map(line=>line.message.content[0].text),["first","second"]);
  assert.match(JSON.stringify(persisted),/snapshot:first/);
  console.log("PASS: streamed text and settled event, file-backed reopen, original human messages unmodified, newest snapshot only in the second provider request");
} finally {server.close();}
