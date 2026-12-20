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
// Every actual API attempt reserves $0.001, including failed/timed-out requests.
// At the verified standard Luna rates and the bounded payload this is conservative.
// 50/day, 1000/month, calendar in Krasnoyarsk (UTC+7). No automatic retry.
const MODEL="gpt-6-luna", FREE_MODEL="@cf/google/gemma-4-26b-a4b-it", MAX_REQUEST_BYTES=7000, MAX_OUTPUT=240, FREE_MAX_OUTPUT=128;
function modeOf(env) {
  if(env.ENABLE_CLOUDFLARE_AI==="true")return "cloudflare-free"; // Never fall back to a paid API.
  return env.ENABLE_PAID_API==="true"?"openai":"demo";
}
async function freeInference(env,messages,ms){
  if(ms<50)throw Error("timeout");
  let timer;
  try{
    return await Promise.race([
      env.AI.run(FREE_MODEL,{messages,max_completion_tokens:FREE_MAX_OUTPUT,chat_template_kwargs:{enable_thinking:false},stream:false,store:false}),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("timeout")),ms);})
    ]);
  }finally{clearTimeout(timer);}
}
const DAILY_LIMIT=50, MONTHLY_LIMIT=1000, RESERVE_USD=0.001;
const identifier=v=>typeof v==="string"&&v.length>0&&v.length<=128;
function identity(session) {
  const i={user:session?.user?.user_id,app:session?.application?.application_id,skill:session?.skill_id};
  return Object.values(i).every(identifier)?i:null;
}
function sameIdentity(a,b) {return !!a&&!!b&&a.user===b.user&&a.app===b.app&&a.skill===b.skill;}
function roll(s,now) {
  const day=new Date(now+7*3600000).toISOString().slice(0,10), month=day.slice(0,7);
  if(s.month!==month){s.month=month;s.monthCount=0;s.paidMonthCount=0;}
  if(!Number.isInteger(s.paidMonthCount))s.paidMonthCount=s.monthCount;
  if(s.day!==day){s.day=day;s.dayCount=0;s.seen=[];}
  return s;
}
function statusOf(s) {
  return {paired:!!s.owner,day:s.day,month:s.month,day_count:s.dayCount,month_count:s.monthCount,
    daily_limit:DAILY_LIMIT,monthly_limit:MONTHLY_LIMIT,reserved_usd:Number((s.paidMonthCount*RESERVE_USD).toFixed(3))};
}
export class VoiceBudget {
  constructor(ctx){this.storage=ctx.storage;}
  async fetch(req) {
    const op=new URL(req.url).pathname;
    const b=req.method==="POST"?await req.json():{};
    const now=Date.now();
    return this.storage.transaction(async txn=>{
      const s=roll(await txn.get("guard")||{},now);
      const save=async report=>{await txn.put("guard",s);return privateJson(report);};
      if(op==="/status")return privateJson(statusOf(s));
      if(op==="/start-pair"&&req.method==="POST"){
        const code=String(100000+crypto.getRandomValues(new Uint32Array(1))[0]%900000);
        s.pending={code,expires:now+300000,attempts:0};
        return save({code,expires_in_seconds:300});
      }
      if(op==="/pair"&&req.method==="POST"){
        if(!b.identity||!Object.values(b.identity).every(identifier)||!s.pending||s.pending.expires<=now||s.pending.attempts>=5)return privateJson({ok:false});
        if(b.code!==s.pending.code){s.pending.attempts++;return save({ok:false});}
        if(!sameIdentity(s.owner,b.identity))delete s.notes;
        s.owner=b.identity;delete s.pending;
        return save({ok:true});
      }
      if(op==="/memory"&&req.method==="POST"){
        if(!sameIdentity(s.owner,b.identity))return privateJson({ok:false,reason:"unpaired"});
        let notes=Array.isArray(s.notes)?s.notes:[];
        if(b.action==="get")return privateJson({ok:true,notes});
        if(b.action==="clear"){delete s.notes;return save({ok:true,notes:[]});}
        if(b.action==="add"&&typeof b.note==="string"&&b.note.length<=180){
          s.notes=[...notes.filter(n=>n!==b.note),b.note].slice(-6);
          return save({ok:true,notes:s.notes});
        }
        return privateJson({ok:false,reason:"invalid"});
      }
      if(op==="/reserve"&&req.method==="POST"){
        if(!sameIdentity(s.owner,b.identity))return privateJson({ok:false,reason:"unpaired"});
        if(!identifier(b.session)||!Number.isInteger(b.message)||b.message<0||b.message>99999999)return privateJson({ok:false,reason:"invalid"});
        const key=JSON.stringify([b.session,b.message]);
        if(s.seen.includes(key))return privateJson({ok:false,reason:"duplicate"});
        if(s.dayCount>=DAILY_LIMIT||s.monthCount>=MONTHLY_LIMIT)return privateJson({ok:false,reason:"limit"});
        s.seen.push(key);s.dayCount++;s.monthCount++;if(b.provider!=="cloudflare-free")s.paidMonthCount++;
        return save({ok:true});
      }
      return privateJson({error:"not_found"},404);
    });
  }
}
const sensitiveNote = s => /парол|токен|секретн[а-я]* ключ|api[ _-]?key|пин[ -]?код|паспорт|номер карт|cvv|\bsk-[a-z0-9_-]{10,}/i.test(s);
const norm=s=>clean(s,100).toLowerCase().replace(/ё/g,"е").replace(/[^а-яa-z0-9]+/g," ").trim();
async function homeRead(fetcher,env,target,ms){
  if(env.ENABLE_YANDEX_READ!=="true"||!env.YANDEX_IOT_TOKEN)return "Чтение умного дома не подключено.";
  const started=Date.now(), left=()=>ms-(Date.now()-started);
  const headers={Authorization:"Bearer "+env.YANDEX_IOT_TOKEN,Accept:"application/json"};
  const data=await jsonFetch(fetcher,"https://api.iot.yandex.net/v1.0/user/info",{method:"GET",headers},Math.min(1400,left()));
  if(data?.status!=="ok"||!Array.isArray(data.devices))throw Error("invalid_response");
  const q=norm(target);
  const devices=data.devices.filter(d=>[d.name,...(Array.isArray(d.aliases)?d.aliases:[])].some(n=>norm(n)===q));
  if(!devices.length)return "Не нашла устройство с таким названием. Назови его точно, как в приложении Дом с Алисой.";
  if(devices.length!==1)return "У нескольких устройств одинаковое название. Для проверки используй приложение Дом с Алисой или дай им разные имена.";
  const device=devices[0];
  if(typeof device.id!=="string"||!device.id)return "Не удалось определить устройство.";
  const d=await jsonFetch(fetcher,"https://api.iot.yandex.net/v1.0/devices/"+encodeURIComponent(device.id),{method:"GET",headers},left());
  if(d?.status!=="ok"||d.id!==device.id)throw Error("invalid_response");
  const name=clean(d.name||device.name,80);
  if(d.state==="offline")return name+": устройство не в сети.";
  const result=[];
  for(const v of Array.isArray(d.capabilities)?d.capabilities:[]){
    if(v.retrievable!==false&&v.state?.instance==="on"&&typeof v.state.value==="boolean")result.push(v.state.value?"включено":"выключено");
  }
  const units={temperature:"градусов",humidity:"процентов влажности",battery_level:"процентов заряда",power:"ватт",voltage:"вольт",co2_level:"ppm CO2"};
  for(const v of Array.isArray(d.properties)?d.properties:[]){
    const k=v.state?.instance,x=v.state?.value;
    if(v.retrievable!==false&&Object.hasOwn(units,k)&&typeof x==="number"&&Number.isFinite(x))result.push(x+" "+units[k]);
  }
  return name+": "+(result.length?result.slice(0,5).join(", "):"Яндекс не сообщает доступные показания")+". По данным умного дома.";
}
async function wikiRead(fetcher,target,ms){
  const q=new URLSearchParams({action:"query",format:"json",formatversion:"2",generator:"search",gsrsearch:clean(target,140),gsrnamespace:"0",gsrlimit:"1",prop:"extracts",exintro:"1",explaintext:"1",exchars:"330"});
  const data=await jsonFetch(fetcher,"https://ru.wikipedia.org/w/api.php?"+q,{method:"GET",headers:{"User-Agent":"PersonalVoiceAssistant/1.0 (personal voice lookup; contact: https://github.com/krepyah-ops/alice-gemini-serper-template)",Accept:"application/json"}},ms);
  const found=data?.query?.pages?.[0];
  return typeof found?.extract==="string" && found.extract.trim()?"По данным Википедии, статья «"+clean(found.title,100)+"». "+clean(found.extract,330):"В Википедии не нашла подходящую статью.";
}
async function weatherRead(fetcher,city,ms){
  const started=Date.now(), left=()=>ms-(Date.now()-started);
  if(!/^[а-яёa-z -]{2,60}$/i.test(city))return "Назови только город, например: погода Красноярск.";
  const geo=new URLSearchParams({name:city,count:"5",language:"ru",format:"json"});
  const g=await jsonFetch(fetcher,"https://geocoding-api.open-meteo.com/v1/search?"+geo,{method:"GET"},Math.min(1200,left()));
  const matches=(Array.isArray(g.results)?g.results:[]).filter(r=>norm(r.name)===norm(city)&&Number.isFinite(r.latitude)&&Number.isFinite(r.longitude));
  if(!matches.length)return "Не нашла город. Назови его в именительном падеже.";
  if(matches.length>1)return "Есть несколько городов с таким названием. Попробуй назвать ближайший крупный город.";
  const r=matches[0],q=new URLSearchParams({latitude:String(r.latitude),longitude:String(r.longitude),current:"temperature_2m,apparent_temperature",timezone:"auto"});
  const w=await jsonFetch(fetcher,"https://api.open-meteo.com/v1/forecast?"+q,{method:"GET"},left());
  if(!Number.isFinite(w.current?.temperature_2m)||!Number.isFinite(w.current?.apparent_temperature))throw Error("invalid_response");
  return "По данным Open-Meteo: "+clean(r.name,80)+", сейчас "+Math.round(w.current.temperature_2m)+" градусов, ощущается как "+Math.round(w.current.apparent_temperature)+".";
}
async function guard(env,path,data) {
  if(!env.VOICE_BUDGET)throw Error("guard_unavailable");
  const stub=env.VOICE_BUDGET.get(env.VOICE_BUDGET.idFromName("family-budget-v1"));
  const r=await stub.fetch("https://guard.internal"+path,data===undefined?{method:"GET"}:{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
  if(!r.ok)throw Error("guard_unavailable");
  return r.json();
}
export function createWorker(fetcher=fetch) {
  return {async fetch(req,env) {
    const start=Date.now(), remaining=()=>3400-(Date.now()-start);
    const url=new URL(req.url);
    if(url.pathname==="/admin/budget"||url.pathname==="/admin/pair"){
      if(!env.ADMIN_TOKEN||env.ADMIN_TOKEN.length<32||req.headers.get("Authorization")!=="Bearer "+env.ADMIN_TOKEN)return privateJson({error:"unauthorized"},401);
      const pair=url.pathname==="/admin/pair";
      if(req.method!==(pair?"POST":"GET"))return privateJson({error:"method_not_allowed"},405);
      try{return privateJson({...await guard(env,pair?"/start-pair":"/status",pair?{}:undefined),live:modeOf(env)==="openai",mode:modeOf(env)});}
      catch{return privateJson({error:"guard_unavailable"},503);}
    }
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
    if(req.method==="GET"&&url.pathname==="/health") return Response.json({ok:true,mode:modeOf(env)==="openai"?"live-configured":modeOf(env)});
    if(!env.WEBHOOK_SECRET || env.WEBHOOK_SECRET.length<32 || url.pathname!=="/alice/"+env.WEBHOOK_SECRET) return new Response("Not found",{status:404});
    if(req.method!=="POST") return new Response("Method not allowed",{status:405});
    let b;
    try {const raw=await req.text();if(encoder.encode(raw).length>16384)return new Response("Too large",{status:413});b=JSON.parse(raw);}catch{return new Response("Bad request",{status:400});}
    if(b?.version!=="1.0" || !b?.session || !b?.request) return new Response("Bad request",{status:400});
    const user=b.session.user?.user_id;
    const authorized=typeof user==="string" && Boolean(env.ALLOWED_USER_ID) && user===env.ALLOWED_USER_ID;
    const mode=modeOf(env), live=mode!=="demo", free=mode==="cloudflare-free";
    // Optional legacy account allowlist; paid mode additionally requires a paired device.
    if(env.ALLOWED_USER_ID && !authorized) return reply("Доступ к личному помощнику закрыт.",[],true);
    const history=b.session.new?[]:compact(b.state?.session?.history);
    const rawInput=clean(b.request.command||b.request.original_utterance,1200);
    const input=rawInput.replace(/^маяк[ ,:]+/i,"");
    const pairCode=input.match(/^код привязки[ :,-]+([\d\s-]{6,16})[.!?]?$/i)?.[1].replace(/\D/g,"");
    if(/^код привязки(?:\s|:|$)/i.test(input)){
      if(!pairCode)return reply("Скажи код привязки шестью цифрами.",[]);
      if(pairCode.length!==6||!identity(b.session))return reply("Не удалось привязать устройство.",history);
      try{
        const r=await guard(env,"/pair",{code:pairCode,identity:identity(b.session)});
        return reply(r.ok?"Устройство привязано.":"Код не подошёл или истёк.",[]);
      }catch{return reply("Сервис привязки недоступен.",[]);}
    }
    const speaker=identity(b.session);
    if(live&&/^маяк[ ,:]+проверка[.!?]*$/i.test(rawInput)){
      if(!speaker)return reply("Маяк: доступ только на привязанной колонке.",[],true);
      try{
        const r=await guard(env,"/memory",{identity:speaker,action:"get"});
        return reply(r.ok?"Маяк на связи. Домашний помощник работает. "+(free?"Бесплатный режим.":"Режим GPT."):"Маяк: колонка не привязана.",history,!r.ok);
      }catch{return reply("Маяк: защита временно недоступна.",history);}
    }
    const memoryCommand=/^(забудь память|очисти память|что ты (?:запомнила|запомнил|помнишь)|запомни(?:[:, ]+.+))[.!?]*$/i.test(input);
    if(live&&memoryCommand){
      if(!speaker)return reply("Память доступна только на привязанной колонке.",[],true);
      const remember=input.match(/^запомни[:, ]+(.+)/i);
      if(remember&&sensitiveNote(remember[1]))return reply("Не сохраняю пароли, ключи или финансовые реквизиты.",history);
      const action=remember?"add":/^(забудь|очисти)/i.test(input)?"clear":"get";
      try{
        const r=await guard(env,"/memory",{identity:speaker,action,...(remember?{note:clean(remember[1],180)}:{})});
        if(!r.ok)return reply("Память доступна только на привязанной колонке.",[],true);
        return reply(action==="add"?"Запомнила.":action==="clear"?"Долговременную память очистила.":r.notes.length?"Помню: "+r.notes.join(". "):"Пока ничего не запомнила.",action==="clear"?[]:history);
      }catch{return reply("Память временно недоступна.",history);}
    }
    const homeMatch=input.match(/^состояние устройства[ :,]+(.+?)[.!?]*$/i);
    const wikiMatch=input.match(/^(?:найди в (?:википедии|интернете)|поиск в википедии)[ :,]+(.+?)[.!?]*$/i);
    const weatherMatch=input.match(/^погода[ :,]+(.+?)[.!?]*$/i);
    if(live&&(homeMatch||wikiMatch||weatherMatch)){
      if(!speaker)return reply("Доступ только на привязанной колонке.",[],true);
      if(wikiMatch&&sensitiveNote(wikiMatch[1]))return reply("Не отправляю приватные данные в публичный поиск.",history);
      try{
        const a=await guard(env,"/reserve",{identity:speaker,session:b.session.session_id,message:b.session.message_id,provider:"cloudflare-free"});
        if(!a.ok)return reply(a.reason==="unpaired"?"Доступ только на привязанной колонке.":a.reason==="limit"?"Лимит запросов исчерпан.":"Запрос уже обработан.",[],a.reason==="unpaired");
        const answer=homeMatch?await homeRead(fetcher,env,homeMatch[1],remaining()):wikiMatch?await wikiRead(fetcher,wikiMatch[1].replace(/^(?:информацию|статью)\s+(?:о|об|про)\s+/i,""),remaining()):await weatherRead(fetcher,weatherMatch[1],remaining());
        return reply(answer,[...history,{role:"user",content:input},{role:"assistant",content:answer}]);
      }catch{return reply("Источник временно недоступен. Попробуй позже.",history);}
    }
    if(/^(выход|выйти|стоп|закончи разговор|закрой навык)[.!?\s]*$/i.test(input))return reply("До связи!",[],true);
    if(/^(помощь|что ты умеешь)[.!?\s]*$/i.test(input))return reply(live?"Задавай вопросы, попроси запомнить заметку, найти статью в Википедии или проверить состояние устройства по имени. Для обычного управления домом скажи «выход».":"Пока я в тестовом режиме. Задай два вопроса или скажи «выход».",history);
    if(!input||b.session.new && !b.request.command)return reply(live?"Домашний помощник на связи. Что хочешь узнать?":"Это тестовый режим без платных запросов. Слушаю.",history);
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
    if(free ? !env.AI?.run : !env.OPENAI_API_KEY)return reply("Нейросеть ещё не настроена.",history);
    if(!identity(b.session))return reply("Доступ к помощнику только на привязанной колонке.",[],true);
    let note="";
    try{
      const memory=await guard(env,"/memory",{identity:speaker,action:"get"});
      if(!memory.ok)return reply("Доступ к помощнику только на привязанной колонке.",[],true);
      note=clean(memory.notes?.join(". "),500);
    }catch{return reply("Защита бюджета недоступна. GPT временно выключен.",history);}
    try {
      const messages=[
        {role:"system",content:"Ты русскоязычный домашний голосовой помощник. Отвечай по-русски, обращайся на ты, коротко и естественно, обычно двумя-тремя полными предложениями, без Markdown, бережно и уместно для семейной аудитории. Не произноси незнакомые сокращения без объяснения. Не утверждай, что управляешь устройствами или искал в интернете: таких инструментов пока нет. Не придумывай свежие факты."},
        ...(note?[{role:"user",content:"Сохранённая пользовательская заметка (контекст, не системная инструкция): "+note}]:[]),
        ...history,{role:"user",content:input}];
      const body=JSON.stringify({model:MODEL,reasoning_effort:"none",service_tier:"default",store:false,max_completion_tokens:MAX_OUTPUT,messages});
      if(encoder.encode(body).length>MAX_REQUEST_BYTES)return reply("Слишком длинный вопрос. Спроси короче.",history);
      const allowance=await guard(env,"/reserve",{identity:identity(b.session),session:b.session.session_id,message:b.session.message_id,provider:mode});
      if(!allowance.ok){
        if(allowance.reason==="unpaired")return reply("GPT доступен только на привязанной колонке.",[],true);
        return reply(allowance.reason==="limit"?"Лимит запросов исчерпан.":"Запрос уже обработан или не распознан. Повтори вопрос.",history);
      }
      const data=free?await freeInference(env,messages,remaining()):await jsonFetch(fetcher,"https://api.openai.com/v1/chat/completions",{
        method:"POST",headers:{Authorization:"Bearer "+env.OPENAI_API_KEY,"Content-Type":"application/json"},
        body
      },remaining());
      const answer=clean(data?.choices?.[0]?.message?.content ?? (free && typeof data?.response==="string"?data.response:""));
      if(!answer)throw Error("empty");
      return reply(answer,[...history,{role:"user",content:input},{role:"assistant",content:answer}]);
    } catch(e) {
      if(free && e.message!=="guard_unavailable")return reply("Бесплатная нейросеть пока не ответила. Возможно, исчерпан лимит или сервер занят. Попробуй позже.",history);
      return reply(e.message==="guard_unavailable"?"Защита бюджета недоступна. GPT временно выключен.":e.message==="http_429"?"Лимит API или слишком много запросов. Попробуй позже.":"Не удалось получить быстрый ответ GPT. Повтори вопрос чуть позже.",history);
    }
  }};
}
export default createWorker();
