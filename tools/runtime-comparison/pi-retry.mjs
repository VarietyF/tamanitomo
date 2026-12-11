import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir, mkdtemp} from "node:fs/promises";
import {join} from "node:path";
import {createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager} from "@earendil-works/pi-coding-agent";

const dir = await mkdtemp(join(process.cwd(), "retry-fixture-"));
const requests = [];
let tools = 0;
const server = createServer(async (req, res) => {
  const buffers = [];
  for await (const data of req) buffers.push(data);
  const request = JSON.parse(Buffer.concat(buffers));
  requests.push(request);
  if (requests.length === 2) {
    res.writeHead(503, {"Content-Type":"application/json"});
    res.end(JSON.stringify({error:{message:"Service temporarily unavailable",type:"server_error"}}));
    return;
  }
  const base = {id:"mock", object:"chat.completion.chunk", created:1, model:request.model};
  const first = requests.length === 1;
  const delta = first ? {role:"assistant",tool_calls:[{index:0,id:"fixture-tool",type:"function",function:{name:"record_fixture",arguments:"{}"}}]} : {role:"assistant", content:"recovered"};
  res.writeHead(200, {"Content-Type": "text/event-stream"});
  for (const [part, finish_reason] of [[delta,null],[{}, first ? "tool_calls" : "stop"]]) {
    res.write("data: "+JSON.stringify({...base, choices:[{index:0,delta:part,finish_reason}]})+"\n\n");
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
    models:["primary","second"].map(id=>({type:"chat", id, name:id, reasoning:false, input:["text"], cost:{input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:8192, maxTokens:1024}))
  });
  const routings = [];
  modelRuntime.registerVirtualModel({provider:"fixture",id:"router",name:"router",route(event) {
    routings.push(event.reason);
    return {model:modelRuntime.getModel("fixture",event.reason === "retry" ? "second" : "primary"),thinkingLevel:"off"};
  }});
  const settingsManager = SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:true,maxRetries:1,baseDelayMs:50,provider:{maxRetries:0}}});
  const loader = new DefaultResourceLoader({cwd:dir,agentDir,settingsManager,noContextFiles:true,noSkills:true});
  await loader.reload();
  const {session}=await createAgentSession({cwd:dir,agentDir,sessionManager:SessionManager.inMemory(dir),modelRuntime,model:modelRuntime.getModel("fixture","router"),resourceLoader:loader,settingsManager,tools:["record_fixture"],customTools:[{
    name:"record_fixture",label:"Record fixture",description:"Record a simulated side effect",parameters:{type:"object",properties:{},additionalProperties:false},
    async execute(){tools++;return {content:[{type:"text",text:"saved"}]};}
  }]});
  try {
    await session.prompt("Once.");
    assert.equal(session.getLastAssistantText(),"recovered");
    assert.equal(tools,1);
    assert.deepEqual(requests.map(r=>r.model),["primary","primary","second"]);
    assert.deepEqual(routings,["user","continuation","retry"]);
    assert.equal(requests[2].messages.filter(message=>message.role === "tool").length,1);
    console.log("PASS: tool ran once, failed tool continuation retried via virtual model, tool result was included on the fallback request");
  } finally {session.dispose();}
} finally {server.close();}
