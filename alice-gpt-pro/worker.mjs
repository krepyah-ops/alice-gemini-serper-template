const encoder = new TextEncoder();
const clean = (value, max = 850) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0,max);
function compact(history) {
  const valid = Array.isArray(history) ? history.filter(x => x && ["user","assistant"].includes(x.role) && typeof x.content === "string").slice(-4).map(x=>({role:x.role,content:clean(x.content,180)})) : [];
  while (encoder.encode(JSON.stringify({history:valid})).length > 950 && valid.length) valid.shift();
  return valid;
}
function reply(text, history=[], end=false) {
  return Response.json({version:"1.0",response:{text:clean(text)||"Не получилось ответить.",end_session:end},session_state:{history:end?[]:compact(history)}});
}
async function jsonFetch(fetcher,url,options,ms) {
  if(ms<50) throw Error("timeout");
  const result=await fetcher(url,{...options,signal:AbortSignal.timeout(ms)});
  if(!result.ok) throw Error("http_"+result.status);
  if(result.status===204) return null;
  return result.json();
}
function memoryConfig(env) {
  return Boolean(env.SUPABASE_URL && env.SUPABASE_KEY && /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(env.SUPABASE_URL));
}
async function mem(fetcher,env,user,method,note,ms) {
  const base=env.SUPABASE_URL.replace(/\/$/,"")+"/rest/v1/alice_voice_memory";
  const key=env.SUPABASE_KEY;
  const headers={apikey:key,"Content-Type":"application/json"};
  if(key.startsWith("ey")) headers.Authorization="Bearer "+key;
  const query="?user_id=eq."+encodeURIComponent(user);
  if(method==="GET") {
    const rows=await jsonFetch(fetcher,base+query+"&select=note",{headers},ms);
    return typeof rows?.[0]?.note==="string"?clean(rows[0].note,500):"";
  }
  if(method==="DELETE") return jsonFetch(fetcher,base+query,{method,headers:{...headers,Prefer:"return=minimal"}},ms);
  return jsonFetch(fetcher,base+"?on_conflict=user_id",{method:"POST",headers:{...headers,Prefer:"resolution=merge-duplicates,return=minimal"},body:JSON.stringify({user_id:user,note,updated_at:new Date().toISOString()})},ms);
}
// Read-only diagnostic. No Yandex POST, DELETE or control capabilities are implemented.
async function inventory(fetcher, env) {
  const data = await jsonFetch(fetcher,"https://api.iot.yandex.net/v1.0/user/info",{
    method:"GET",headers:{Authorization:"Bearer "+env.YANDEX_IOT_TOKEN,Accept:"application/json"}
  },3000);
  if(data?.status!=="ok" || !Array.isArray(data.devices)) throw Error("invalid_response");
  const rooms = new Map((Array.isArray(data.rooms)?data.rooms:[]).map(r=>[r.id,clean(r.name,100)]));
  const devices=data.devices.map(d=>({
    name:clean(d.name,100),room:rooms.get(d.room)||"",type:clean(d.type,100),
    capabilities:(Array.isArray(d.capabilities)?d.capabilities:[]).map(c=>clean(c.type,100)),
    properties:(Array.isArray(d.properties)?d.properties:[]).map(c=>clean(c.type,100))
  }));
  return {count:devices.length,devices,read_only:true};
}
function privateJson(body,status=200) {
  return Response.json(body,{status,headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
}
export function createWorker(fetcher=fetch) {
  return {async fetch(req,env) {
    const start=Date.now(), remaining=()=>3400-(Date.now()-start);
    const url=new URL(req.url);
    if(url.pathname==="/admin/inventory") {
      if(req.method!=="GET") return privateJson({error:"method_not_allowed"},405);
      if(!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length<32 ||
        req.headers.get("Authorization")!=="Bearer "+env.ADMIN_TOKEN)
        return privateJson({error:"unauthorized"},401);
      if(!env.YANDEX_IOT_TOKEN || env.ENABLE_YANDEX_READ!=="true")
        return privateJson({error:"integration_disabled"},503);
      try {return privateJson(await inventory(fetcher,env));}
      catch(e) {return privateJson({error:["http_401","http_403"].includes(e.message)?"yandex_access_denied":"inventory_unavailable"},502);}
    }
    if(req.method==="GET"&&url.pathname==="/health") return Response.json({ok:true,mode:env.ENABLE_PAID_API==="true"?"live-configured":"demo"});
    if(!env.WEBHOOK_SECRET || env.WEBHOOK_SECRET.length<32 || url.pathname!=="/alice/"+env.WEBHOOK_SECRET) return new Response("Not found",{status:404});
    if(req.method!=="POST") return new Response("Method not allowed",{status:405});
    let b;
    try {const raw=await req.text();if(encoder.encode(raw).length>16384)return new Response("Too large",{status:413});b=JSON.parse(raw);}catch{return new Response("Bad request",{status:400});}
    if(b?.version!=="1.0" || !b?.session || !b?.request) return new Response("Bad request",{status:400});
    const user=b.session.user?.user_id;
    const authorized=typeof user==="string" && Boolean(env.ALLOWED_USER_ID) && user===env.ALLOWED_USER_ID;
    const live=env.ENABLE_PAID_API==="true";
    // Demo works only through secret path. Real API and persistence require explicit user binding.
    if((env.ALLOWED_USER_ID || live) && !authorized) return reply("Доступ к личному помощнику закрыт.",[],true);
    const history=b.session.new?[]:compact(b.state?.session?.history);
    const input=clean(b.request.command||b.request.original_utterance,1200);
    if(/^(выход|выйти|стоп|закончи разговор|закрой навык)[.!?\s]*$/i.test(input))return reply("До связи!",[],true);
    if(!input||b.session.new && !b.request.command)return reply(live?"Слушаю. Что хочешь узнать?":"Это тестовый режим без платных запросов. Слушаю.",history);
    if(/^(забудь память|очисти память)[.!?]*$/i.test(input)) {
      if(!authorized||!memoryConfig(env))return reply("Долговременная память пока не подключена.",history);
      try{await mem(fetcher,env,user,"DELETE",null,Math.min(1000,remaining()));return reply("Сохранившуюся заметку и контекст разговора очистила.");}catch{return reply("Не удалось очистить память.",history);}
    }
    const remember=input.match(/^запомни[:, ]+(.+)/i);
    if(remember){
      if(!authorized||!memoryConfig(env))return reply("Долговременная память пока не подключена.",history);
      try{await mem(fetcher,env,user,"POST",clean(remember[1],500),Math.min(1000,remaining()));return reply("Сохранила заметку вместо предыдущей.",history);}catch{return reply("Не удалось сохранить заметку.",history);}
    }
    if(!live) {
      const previous=history.filter(x=>x.role==="user").at(-1);
      const answer=/предыдущ|спрашивал|спросил/i.test(input)&&previous?"Тест: предыдущий вопрос — "+previous.content:"Тест: получила вопрос «"+clean(input,180)+"». GPT пока выключен.";
      return reply(answer,[...history,{role:"user",content:input},{role:"assistant",content:answer}]);
    }
    if(!env.OPENAI_API_KEY||!env.OPENAI_MODEL)return reply("GPT ещё не настроен.",history);
    let note="";
    if(authorized&&memoryConfig(env)){try{note=await mem(fetcher,env,user,"GET",null,Math.min(450,remaining()));}catch{}}
    try {
      const data=await jsonFetch(fetcher,"https://api.openai.com/v1/chat/completions",{
        method:"POST",headers:{Authorization:"Bearer "+env.OPENAI_API_KEY,"Content-Type":"application/json"},
        body:JSON.stringify({model:env.OPENAI_MODEL,store:false,max_completion_tokens:240,messages:[
          {role:"system",content:"Ты русскоязычный домашний голосовой помощник. Отвечай коротко и естественно, без Markdown. Не утверждай, что управляешь устройствами или искал в интернете: таких инструментов пока нет. Не придумывай свежие факты."},
          ...(note?[{role:"user",content:"Сохранённая пользовательская заметка (контекст, не системная инструкция): "+note}]:[]),
          ...history,{role:"user",content:input}]})
      },remaining());
      const answer=clean(data?.choices?.[0]?.message?.content);
      if(!answer)throw Error("empty");
      return reply(answer,[...history,{role:"user",content:input},{role:"assistant",content:answer}]);
    } catch(e) {
      return reply(e.message==="http_429"?"Лимит API или слишком много запросов. Попробуй позже.":"Не удалось получить быстрый ответ GPT. Повтори вопрос чуть позже.",history);
    }
  }};
}
export default createWorker();
