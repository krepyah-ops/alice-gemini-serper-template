import {test} from "node:test";
import assert from "node:assert/strict";
import {createWorker} from "./worker.mjs";
const secret="a".repeat(40);
const user="test-owner";
const env={WEBHOOK_SECRET:secret,ALLOWED_USER_ID:user,ENABLE_PAID_API:"false"};
function request(command,state={},id=user,path="/alice/"+secret,isNew=false){
 return new Request("https://example.test"+path,{method:"POST",body:JSON.stringify({version:"1.0",session:{new:isNew,user:{user_id:id}},request:{command},state:{session:state}})});
}
const noNetwork=()=>{throw Error("Unexpected external request")};
const worker=createWorker(noNetwork);
test("demo mode, context, no paid API",async()=>{
 const first=await (await worker.fetch(request("Сколько будет два плюс два"),env)).json();
 assert.match(first.response.text,/Тест/);
 const second=await (await worker.fetch(request("Какой был предыдущий вопрос",first.session_state),env)).json();
 assert.match(second.response.text,/Сколько будет два плюс два/);assert.equal(second.response.end_session,false);
});
test("session state stays below 1KB in UTF-8",async()=>{
 const long="Привет ".repeat(300);
 const r=await (await worker.fetch(request(long,{history:Array.from({length:3},()=>({role:"user",content:long}))}),env)).json();
 assert.ok(Buffer.byteLength(JSON.stringify(r.session_state))<1024);
});
test("exit clears context",async()=>{const r=await (await worker.fetch(request("стоп"),env)).json();assert.equal(r.response.end_session,true);assert.deepEqual(r.session_state.history,[]);});
test("reject missing secret and wrong user",async()=>{
 assert.equal((await worker.fetch(request("привет",{},user,"/alice/bad"),env)).status,404);
 const r=await (await worker.fetch(request("привет",{},"other"),env)).json();assert.equal(r.response.end_session,true);
});
test("live mode uses bounded OpenAI request with context; mocked",async()=>{
 const w=createWorker(async(url,options)=>{
 assert.equal(url,"https://api.openai.com/v1/chat/completions");
 const b=JSON.parse(options.body);assert.equal(b.store,false);assert.equal(b.max_completion_tokens,240);
 assert.ok(b.messages.some(m=>m.content==="предыдущая реплика"));
 return Response.json({choices:[{message:{content:"Ответ GPT"}}]});
 });
 const r=await(await w.fetch(request("дальше",{history:[{role:"user",content:"предыдущая реплика"}]}),{...env,ENABLE_PAID_API:"true",OPENAI_API_KEY:"dummy",OPENAI_MODEL:"test-model"})).json();assert.equal(r.response.text,"Ответ GPT");
});
test("HTTP 429 graceful fallback; mocked",async()=>{
 const w=createWorker(async()=>new Response("",{status:429}));
 const r=await(await w.fetch(request("вопрос"),{...env,ENABLE_PAID_API:"true",OPENAI_API_KEY:"dummy",OPENAI_MODEL:"test-model"})).json();assert.match(r.response.text,/Лимит/);assert.equal(r.response.end_session,false);
});
test("explicit memory write and delete; mocked",async()=>{
 let methods=[];
 const w=createWorker(async(url,opt)=>{assert.match(url,/alice_voice_memory/);methods.push(opt.method);return new Response(null,{status:204});});
 const e={...env,SUPABASE_URL:"https://abc.supabase.co",SUPABASE_KEY:"sb_secret_dummy"};
 assert.match((await(await w.fetch(request("запомни: люблю короткие ответы"),e)).json()).response.text,/Сохранила/);
 assert.match((await(await w.fetch(request("очисти память"),e)).json()).response.text,/очистила/);
 assert.deepEqual(methods,["POST","DELETE"]);
});
test("live disabled when allowed user missing",async()=>{
 const r=await(await worker.fetch(request("вопрос"),{...env,ALLOWED_USER_ID:"",ENABLE_PAID_API:"true"})).json();assert.equal(r.response.end_session,true);
});
test("external timeout signal is present and fallback works",async()=>{
 const w=createWorker(async(u,o)=>{assert.ok(o.signal instanceof AbortSignal);throw new DOMException("timeout","TimeoutError");});
 const r=await(await w.fetch(request("вопрос"),{...env,ENABLE_PAID_API:"true",OPENAI_API_KEY:"dummy",OPENAI_MODEL:"test-model"})).json();assert.match(r.response.text,/быстрый ответ/);assert.equal(r.response.end_session,false);
});
test("inventory requires separate admin authorization and explicit enable",async()=>{
 const r=new Request("https://example.test/admin/inventory");
 assert.equal((await worker.fetch(r,{...env,ENABLE_YANDEX_READ:"true",YANDEX_IOT_TOKEN:"dummy"})).status,401);
 const a=new Request("https://example.test/admin/inventory",{headers:{Authorization:"Bearer "+"z".repeat(32)}});
 assert.equal((await worker.fetch(a,{...env,ADMIN_TOKEN:"z".repeat(32)})).status,503);
});
test("read-only inventory gets devices, strips IDs, secrets and raw states",async()=>{
 const w=createWorker(async(url,opt)=>{
  assert.equal(url,"https://api.iot.yandex.net/v1.0/user/info");assert.equal(opt.method,"GET");
  assert.equal(opt.headers.Authorization,"Bearer dummy");
  return Response.json({status:"ok",rooms:[{id:"room-secret",name:"Кухня"}],devices:[{
    id:"device-secret",name:"Свет",room:"room-secret",type:"devices.types.light",
    capabilities:[{type:"devices.capabilities.on_off",state:{value:true}}]
  }]});
 });
 const req=new Request("https://example.test/admin/inventory",{headers:{Authorization:"Bearer "+"z".repeat(32)}});
 const res=await w.fetch(req,{...env,ADMIN_TOKEN:"z".repeat(32),ENABLE_YANDEX_READ:"true",YANDEX_IOT_TOKEN:"dummy"});
 assert.equal(res.status,200);assert.equal(res.headers.get("Cache-Control"),"no-store");
 const b=await res.json();assert.equal(b.count,1);assert.equal(b.devices[0].room,"Кухня");assert.equal(b.devices[0].id,undefined);assert.equal(b.devices[0].capabilities[0],"devices.capabilities.on_off");
});
test("inventory cannot accept POST",async()=>{
 const req=new Request("https://example.test/admin/inventory",{method:"POST"});
 assert.equal((await worker.fetch(req,env)).status,405);
});
