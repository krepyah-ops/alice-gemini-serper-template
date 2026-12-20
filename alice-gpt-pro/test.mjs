import {test} from "node:test";
import assert from "node:assert/strict";
import {createWorker,VoiceBudget} from "./worker.mjs";
const secret="a".repeat(40);
const user="test-owner";
const env={WEBHOOK_SECRET:secret,ALLOWED_USER_ID:user,ENABLE_PAID_API:"false"};
let messageId=0;
function request(command,state={},id=user,path="/alice/"+secret,isNew=false,app="midi",msg=messageId++){
 return new Request("https://example.test"+path,{method:"POST",body:JSON.stringify({version:"1.0",session:{new:isNew,user:{user_id:id},application:{application_id:app},skill_id:"skill",session_id:"session",message_id:msg},request:{command},state:{session:state}})});
}
function mockGuard(){
 const map=new Map();
 const storage={async transaction(fn){return fn({async get(k){return structuredClone(map.get(k));},async put(k,v){map.set(k,structuredClone(v));}});}};
 const object=new VoiceBudget({storage});
 const call=(path,body)=>object.fetch(new Request("https://guard.internal"+path,body===undefined?{}:{method:"POST",body:JSON.stringify(body)}));
 return {map,call,binding:{idFromName:n=>n,get:()=>({fetch:(url,init)=>object.fetch(new Request(url,init))})}};
}
async function paidEnv(g=mockGuard()){
 const code=(await(await g.call("/start-pair",{})).json()).code;
 assert.equal((await(await g.call("/pair",{code,identity:{user,app:"midi",skill:"skill"}})).json()).ok,true);
 return {...env,ENABLE_PAID_API:"true",OPENAI_API_KEY:"dummy",VOICE_BUDGET:g.binding};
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
 const b=JSON.parse(options.body);assert.equal(b.store,false);assert.equal(b.max_completion_tokens,240);assert.equal(b.model,"gpt-6-luna");assert.equal(b.reasoning_effort,"none");assert.equal(b.service_tier,"default");
 assert.ok(b.messages.some(m=>m.content==="предыдущая реплика"));
 return Response.json({choices:[{message:{content:"Ответ GPT"}}]});
 });
 const r=await(await w.fetch(request("дальше",{history:[{role:"user",content:"предыдущая реплика"}]}),await paidEnv())).json();assert.equal(r.response.text,"Ответ GPT");
});
test("HTTP 429 graceful fallback; mocked",async()=>{
 const w=createWorker(async()=>new Response("",{status:429}));
 const r=await(await w.fetch(request("вопрос"),await paidEnv())).json();assert.match(r.response.text,/Лимит/);assert.equal(r.response.end_session,false);
});
test("explicit memory write and delete; mocked",async()=>{
 let methods=[];
 const w=createWorker(async(url,opt)=>{assert.match(url,/alice_voice_memory/);methods.push(opt.method);return new Response(null,{status:204});});
 const e={...env,SUPABASE_URL:"https://abc.supabase.co",SUPABASE_KEY:"sb_secret_dummy"};
 assert.match((await(await w.fetch(request("запомни: люблю короткие ответы"),e)).json()).response.text,/Сохранила/);
 assert.match((await(await w.fetch(request("очисти память"),e)).json()).response.text,/очистила/);
 assert.deepEqual(methods,["POST","DELETE"]);
});
test("live disabled when user missing",async()=>{
 const r=await(await worker.fetch(request("вопрос",{},null),{...await paidEnv(),ALLOWED_USER_ID:""})).json();assert.equal(r.response.end_session,true);
});
test("external timeout signal is present and fallback works",async()=>{
 const w=createWorker(async(u,o)=>{assert.ok(o.signal instanceof AbortSignal);throw new DOMException("timeout","TimeoutError");});
 const r=await(await w.fetch(request("вопрос"),await paidEnv())).json();assert.match(r.response.text,/быстрый ответ/);assert.equal(r.response.end_session,false);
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
test("admin pairing stays private, connects actual speaker even in demo",async()=>{
 const g=mockGuard(),e={...env,VOICE_BUDGET:g.binding,ADMIN_TOKEN:"z".repeat(32)};
 const url="https://example.test/admin/pair";
 assert.equal((await worker.fetch(new Request(url,{method:"POST"}),e)).status,401);
 const a=await(await worker.fetch(new Request(url,{method:"POST",headers:{Authorization:"Bearer "+e.ADMIN_TOKEN}}),e)).json();
 assert.match(a.code,/^\d{6}$/);
 const wrong=a.code==="100000"?"100001":"100000";
 assert.match((await(await worker.fetch(request("код привязки "+wrong),e)).json()).response.text,/не подошёл/);
 assert.match((await(await worker.fetch(request("код привязки "+a.code),e)).json()).response.text,/привязано/);
 assert.match((await(await worker.fetch(request("код привязки "+a.code),e)).json()).response.text,/не подошёл/);
 assert.equal((await(await g.call("/status")).json()).paired,true);
});
test("wrong speaker, no guard, or duplicated session message never call OpenAI",async()=>{
 const g=mockGuard(),e=await paidEnv(g);
 const a=await(await worker.fetch(request("вопрос",{},user,"/alice/"+secret,false,"max"),e)).json();
 assert.match(a.response.text,/привязанной/);
 const b=await(await worker.fetch(request("вопрос"),{...e,VOICE_BUDGET:undefined})).json();
 assert.match(b.response.text,/Защита бюджета/);
 let calls=0;const w=createWorker(async()=>{calls++;return Response.json({choices:[{message:{content:"OK"}}]});});
 for(let i=0;i<2;i++)await w.fetch(request("вопрос",{},user,"/alice/"+secret,false,"midi",99),e);
 assert.equal(calls,1);
});
test("persistent 50/day, 1000/month cap, including timeouts; no reset when pairing",async()=>{
 const g=mockGuard(),e=await paidEnv(g);
 let calls=0; const w=createWorker(async()=>{calls++;throw Error("timeout");});
 for(let i=0;i<51;i++)await w.fetch(request("вопрос",{},user,"/alice/"+secret,false,"midi",i),e);
 assert.equal(calls,50);
 let status=(await(await g.call("/status")).json());assert.equal(status.day_count,50);assert.equal(status.reserved_usd,0.05);
 await paidEnv(g);
 assert.equal((await(await g.call("/status")).json()).day_count,50);
 const state=g.map.get("guard");state.dayCount=0;state.monthCount=1000;state.seen=[];g.map.set("guard",state);
 const r=await(await w.fetch(request("вопрос"),e)).json();assert.match(r.response.text,/Лимит запросов исчерпан/);assert.equal(calls,50);
});

test("free Gemma binding uses only paired identity, no OpenAI, no dollar reservations",async()=>{
 const g=mockGuard(),e=await paidEnv(g);
 let calls=0;
 const free={...e,ENABLE_CLOUDFLARE_AI:"true",AI:{async run(model,body){
   calls++;assert.equal(model,"@cf/google/gemma-4-26b-a4b-it");assert.equal(body.max_completion_tokens,128);assert.equal(body.chat_template_kwargs.enable_thinking,false);assert.equal(body.store,false);
   assert.ok(body.messages.some(m=>m.content==="предыдущая реплика"));
   return {choices:[{message:{content:"Бесплатный ответ"}}]};
 }}};
 const r=await(await worker.fetch(request("вопрос",{history:[{role:"user",content:"предыдущая реплика"}]}),free)).json();assert.equal(r.response.text,"Бесплатный ответ");
 const other=await(await worker.fetch(request("вопрос",{},user,"/alice/"+secret,false,"max"),free)).json();assert.match(other.response.text,/привязанной/);
 assert.equal(calls,1);
 const status=await(await g.call("/status")).json();assert.equal(status.day_count,1);assert.equal(status.reserved_usd,0);
});
test("free provider fails closed without AI binding or quota, retains shared daily cap",async()=>{
 const g=mockGuard(),e=await paidEnv(g);
 const free={...e,ENABLE_CLOUDFLARE_AI:"true",ENABLE_PAID_API:"false"};
 assert.match((await(await worker.fetch(request("вопрос"),free)).json()).response.text,/не настроена/);
 let calls=0;free.AI={async run(){calls++;throw Error("quota");}};
 let r=await(await worker.fetch(request("вопрос"),free)).json();assert.match(r.response.text,/Бесплатная нейросеть/);
 for(let i=0;i<50;i++)await worker.fetch(request("вопрос"),free);
 assert.equal(calls,50);
 const status=await(await g.call("/status")).json();assert.equal(status.day_count,50);assert.equal(status.reserved_usd,0);
});

test("persistent memory is explicit, private to paired identity, rejects secrets, can be cleared",async()=>{
 const g=mockGuard(),e={...await paidEnv(g),ENABLE_CLOUDFLARE_AI:"true",AI:{async run(_,b){assert.ok(b.messages.some(m=>m.content.includes("люблю короткие ответы")));return {choices:[{message:{content:"Хорошо!"}}]};}}};
 const ask=async(q,app="midi")=>(await(await worker.fetch(request(q,{},user,"/alice/"+secret,false,app),e)).json()).response.text;
 assert.match(await ask("запомни люблю короткие ответы"),/Запомнила/);
 assert.match(await ask("что ты помнишь"),/люблю короткие ответы/);
 assert.match(await ask("что ты помнишь","max"),/привязанной/);
 assert.match(await ask("запомни пароль 12345"),/Не сохраняю/);
 assert.equal(await ask("ответь"),"Хорошо!");
 assert.match(await ask("очисти память"),/очистила/);
 assert.match(await ask("что ты помнишь"),/ничего/);
 assert.equal((await(await g.call("/status")).json()).reserved_usd,0);
});
test("device query uses only GET and does not send private device details to AI",async()=>{
 const g=mockGuard(),e={...await paidEnv(g),ENABLE_CLOUDFLARE_AI:"true",ENABLE_YANDEX_READ:"true",YANDEX_IOT_TOKEN:"mock"};
 let calls=0;const w=createWorker(async(url,o)=>{
  calls++;assert.equal(o.method,"GET");assert.equal(o.headers.Authorization,"Bearer mock");
  if(url.endsWith("/user/info"))return Response.json({status:"ok",devices:[{id:"abc",name:"Настольная лампа"}]});
  assert.ok(url.endsWith("/devices/abc"));return Response.json({status:"ok",id:"abc",name:"Настольная лампа",state:"online",capabilities:[{state:{instance:"on",value:true}}]});
 });
 const r=await(await w.fetch(request("состояние устройства Настольная лампа"),e)).json();
 assert.match(r.response.text,/включено/);assert.equal(calls,2);
 await w.fetch(request("состояние устройства Настольная лампа",{},user,"/alice/"+secret,false,"max"),e);assert.equal(calls,2);
});
test("free Wikipedia and weather use only public endpoints with attribution",async()=>{
 const g=mockGuard(),e={...await paidEnv(g),ENABLE_CLOUDFLARE_AI:"true"};
 const w=createWorker(async(url,o)=>{
  assert.equal(o.method,"GET");assert.ok(!o.headers?.Authorization);
  if(url.startsWith("https://ru.wikipedia.org/w/api.php"))return Response.json({query:{pages:[{title:"Марс",extract:"Марс — планета."}]}});
  if(url.startsWith("https://geocoding-api.open-meteo.com/"))return Response.json({results:[{name:"Красноярск",latitude:56,longitude:92}]});
  assert.ok(url.startsWith("https://api.open-meteo.com/"));return Response.json({current:{temperature_2m:-10,apparent_temperature:-15}});
 });
 const a=await(await w.fetch(request("найди в википедии Марс"),e)).json();assert.match(a.response.text,/Википедии.*Марс/);
 const b=await(await w.fetch(request("погода Красноярск"),e)).json();assert.match(b.response.text,/Open-Meteo.*-10/);
 assert.equal((await(await g.call("/status")).json()).day_count,2);
});

test("unique lighthouse diagnostic and prefixed commands only on paired device",async()=>{
 const g=mockGuard(),e={...await paidEnv(g),ENABLE_CLOUDFLARE_AI:"true"};
 const w=createWorker(async(url,o)=>{
  assert.match(url,/wikipedia/);
  assert.equal(new URL(url).searchParams.get("gsrsearch"),"Марс");
  return Response.json({query:{pages:[{title:"Марс",extract:"Планета Красная."}]}});
 });
 const ask=async(q,app="midi")=>(await(await w.fetch(request(q,{},user,"/alice/"+secret,false,app),e)).json()).response.text;
 assert.match(await ask("маяк проверка"),/Маяк на связи.*Бесплатный режим/);
 assert.match(await ask("маяк проверка","max"),/не привязана/);
 assert.match(await ask("маяк запомни синий"),/Запомнила/);
 assert.match(await ask("маяк что ты помнишь"),/синий/);
 assert.match(await ask("маяк найди в википедии информацию про Марс"),/^По данным Википедии/);
});
