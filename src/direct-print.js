import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { createQueue } from "./print-queue.js";

const COOKIE = "affog_print_session";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const textField = (value, max) => typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0,max) : "";
const html = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const secureEqual = (a,b) => {
  const x=Buffer.from(String(a ?? "")), y=Buffer.from(String(b ?? ""));
  return x.length===y.length && timingSafeEqual(x,y);
};

export function registerDirectPrint(app, {json, makeBarcode, env=process.env, now=Date.now}={}) {
  const browserKey = env.DIRECT_PRINT_BROWSER_KEY || "";
  const agentKey = env.DIRECT_PRINT_AGENT_KEY || "";
  const origin = (env.DIRECT_PRINT_ORIGIN || "https://barcode-printing-production.up.railway.app").replace(/\/$/,"");
  const enabled = browserKey.length >= 32 && agentKey.length >= 32 && browserKey !== agentKey;
  const queue = createQueue({now, id:randomUUID});
  const failures = new Map();
  const jsonBody = json({limit:"8kb"});
  function mac(s) { return createHmac("sha256",browserKey).update(s).digest("base64url"); }
  function sign(owner, expires) {
    const data = owner + "." + expires;
    return data + "." + mac(data);
  }
  function getOwner(req) {
    if (!enabled) return null;
    const value = (req.get("cookie") || "").split(";").map(s=>s.trim()).find(s=>s.startsWith(COOKIE+"="))?.slice(COOKIE.length+1);
    if (!value) return null;
    const parts = value.split(".");
    if (parts.length !== 3 || !/^[0-9a-f-]{36}$/i.test(parts[0]) || !/^\d{13}$/.test(parts[1])) return null;
    const data=parts[0]+"."+parts[1];
    if (Number(parts[1]) <= now() || !secureEqual(parts[2],mac(data))) return null;
    return parts[0];
  }
  function noStore(req,res,next) { res.set("Cache-Control","no-store"); next(); }
  function available(req,res,next) {
    if (!enabled) return res.status(503).json({error:"Direct printing has not been configured."});
    next();
  }
  function sameOrigin(req,res,next) {
    // A non-simple header plus origin check prevents cross-site form or fetch submissions.
    const received = req.get("origin");
    if (req.get("X-AFFOG-Print")!=="1" || (received && received!==origin)) return res.status(403).json({error:"Cross-origin printing is not allowed."});
    next();
  }
  function browserAuth(req,res,next) {
    req.printOwner=getOwner(req);
    if (!req.printOwner) return res.status(401).json({error:"This browser needs to be authorized once."});
    next();
  }
  function agentAuth(req,res,next) {
    if (!secureEqual(req.get("authorization"),"Bearer "+agentKey)) return res.status(401).json({error:"Unauthorized print agent."});
    next();
  }
  const publicJob=j=>({id:j.id,state:j.state,detail:j.detail,createdAt:j.createdAt});

  app.post("/direct/enroll",noStore,available,sameOrigin,jsonBody,(req,res)=>{
    const t=now();
    // Bound the failure map and rate limit unsuccessful enrollment attempts.
    for (const [k,v] of failures) if (v.until<=t) failures.delete(k);
    const ip=req.ip || "unknown";
    const count=failures.get(ip) || {count:0,until:t+60000};
    if (count.count>=8) return res.status(429).json({error:"Too many attempts. Try later."});
    if (typeof req.body?.key!=="string" || !secureEqual(req.body.key,browserKey)) {
      if (failures.size<1000 || failures.has(ip)) { count.count++; failures.set(ip,count); }
      return res.status(401).json({error:"Incorrect authorization code."});
    }
    failures.delete(ip);
    const owner=randomUUID(), expires=t+SESSION_MS;
    res.set("Set-Cookie",COOKIE+"="+sign(owner,expires)+"; Max-Age="+(SESSION_MS/1000)+"; Path=/; Secure; HttpOnly; SameSite=Lax");
    res.json({ok:true,online:queue.online()});
  });
  app.get("/direct/test-barcode",noStore,available,async(req,res)=>{
    try { const png=await makeBarcode("AFFOG-TEST");res.json({barcode:png.toString("base64")}); }
    catch(error){res.status(500).json({error:"Unable to render test barcode."});}
  });
  app.get("/direct/status",noStore,available,browserAuth,(req,res)=>res.json({online:queue.online()}));
  app.post("/direct/jobs",noStore,available,sameOrigin,browserAuth,jsonBody,async(req,res)=>{
    try {
      const body=req.body || {};
      const requestId=textField(body.requestId,80);
      if (!/^[a-z0-9-]{16,80}$/i.test(requestId)) return res.status(400).json({error:"Invalid request identifier."});
      const sku=textField(body.sku,64);
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(sku)) return res.status(400).json({error:"Invalid inventory SKU."});
      const existing=queue.find(req.printOwner,requestId);
      if (existing) return res.json(publicJob(existing));
      if (!queue.online()) return res.status(503).json({error:"SHIPPING-PC is offline. Nothing was printed."});
      const barcode=await makeBarcode(sku);
      if (!Buffer.isBuffer(barcode) || barcode.length>300000) throw Error("Invalid barcode output.");
      const job=queue.enqueue(req.printOwner,requestId,{
        sku, name:textField(body.name,72)||sku, location:textField(body.location,24), serial:textField(body.serial,44), barcode:barcode.toString("base64")
      });
      return res.status(202).json(publicJob(job));
    } catch(error) {
      return res.status(error.status||500).json({error:error.status?error.message:"Unable to prepare the label. No new job was submitted."});
    }
  });
  app.get("/direct/jobs/:id",noStore,available,browserAuth,(req,res)=>{
    const j=queue.status(req.printOwner,req.params.id);
    return j?res.json(publicJob(j)):res.status(404).json({error:"Job status is no longer available. Check the printer before requesting another label."});
  });
  app.post("/direct/agent/claim",noStore,available,agentAuth,(req,res)=>res.json({job:queue.claim()}));
  app.post("/direct/agent/jobs/:id/result",noStore,available,agentAuth,jsonBody,(req,res)=>{
    if(typeof req.body?.ok!=="boolean")return res.status(400).json({error:"Invalid acknowledgment."});
    const j=queue.finish(req.params.id,req.body.ok,textField(req.body.detail,240));
    return j?res.json({ok:true,state:j.state}):res.status(404).json({error:"Job no longer exists."});
  });

  function render({sku,name,location,serial}) {
    const payload=JSON.stringify({sku,name,location,serial}).replace(/</g,"\\u003c").replace(/\u2028/g,"\\u2028").replace(/\u2029/g,"\\u2029");
    const pdfUrl="/label?"+new URLSearchParams({sku,name,location,serial,format:"pdf"});
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+html(sku)+' Label</title><style>'+
      'body{font:16px Arial,sans-serif;margin:0;background:#f1f3f5;color:#17212d}main{max-width:440px;margin:28px auto;padding:20px;background:white;border:1px solid #d8dee4;border-radius:12px}h1{font-size:20px;margin:0 0 10px}.label{box-sizing:border-box;max-width:100%;width:350px;aspect-ratio:3.5/1.1;border:1px solid #c5cbd1;padding:9px 12px;display:flex;flex-direction:column;justify-content:space-between;overflow:hidden;font-size:13px;font-weight:bold}.row{display:flex;gap:12px;justify-content:space-between;white-space:nowrap;overflow:hidden}.name{overflow:hidden;text-overflow:ellipsis}.barcode{height:48%;max-width:90%;object-fit:contain;align-self:center}button{background:#1665b5;color:#fff;border:0;border-radius:7px;padding:12px 18px;font:inherit;font-weight:bold;cursor:pointer}button:disabled{opacity:.5;cursor:default}input{box-sizing:border-box;width:100%;padding:11px;margin:7px 0 12px;border:1px solid #9aa5b2;border-radius:6px;font:inherit}#status{min-height:2.5em;line-height:1.4}a{color:#165caa}small{color:#536170}[hidden]{display:none!important}</style></head><body><main>'+
      '<h1>Print inventory label</h1><small>SHIPPING-PC / DYMO 450 Turbo</small><p></p><div class="label"><div class="row"><span class="name">'+html(name||sku)+'</span><span>'+html(location)+'</span></div><img class="barcode" src="/barcode?sku='+encodeURIComponent(sku)+'" alt="Barcode"><div class="row"><span>'+html(sku)+'</span><span>'+html(serial?"SN: "+serial:"")+'</span></div></div>'+
      '<p id="status" role="status" aria-live="polite">Checking printer connection…</p>'+
      '<form id="enroll" hidden><label for="key">Printer authorization code (one-time setup)</label><input id="key" type="password" autocomplete="off" required><button type="submit">Authorize browser</button></form>'+
      '<button id="print" disabled>Print label</button><p><small><a href="'+html(pdfUrl)+'">Print from PDF instead</a></small></p></main>'+
      '<script>const label='+payload+';const statusEl=document.getElementById("status"),button=document.getElementById("print"),form=document.getElementById("enroll");let requestId=crypto.randomUUID(),busy=false;'+
      'const headers={"Content-Type":"application/json","X-AFFOG-Print":"1"};async function api(url,body){const r=await fetch(url,{method:body===undefined?"GET":"POST",headers:body===undefined?{}:headers,body:body===undefined?undefined:JSON.stringify(body),cache:"no-store",credentials:"same-origin"});let j;try{j=await r.json()}catch(e){throw new Error("Unexpected server response.")}if(!r.ok){const e=new Error(j.error||"Request failed.");e.code=r.status;throw e}return j}'+
      'async function check(){try{const s=await api("/direct/status");form.hidden=true;button.disabled=busy||!s.online;statusEl.textContent=s.online?"Ready to print.":"SHIPPING-PC is offline. Use the PDF fallback or check the printer service."}catch(e){button.disabled=true;form.hidden=e.code!==401;statusEl.textContent=e.message}}'+
      'form.addEventListener("submit",async e=>{e.preventDefault();const key=document.getElementById("key");try{await api("/direct/enroll",{key:key.value});key.value="";await check()}catch(err){key.value="";statusEl.textContent=err.message}});'+
      'button.addEventListener("click",async()=>{if(busy)return;busy=true;button.disabled=true;statusEl.textContent="Sending label…";try{let j=await api("/direct/jobs",{...label,requestId});while(j.state==="queued"||j.state==="claimed"){statusEl.textContent=j.state==="queued"?"Queued for SHIPPING-PC…":"Sending to the Windows printer…";await new Promise(r=>setTimeout(r,700));j=await api("/direct/jobs/"+encodeURIComponent(j.id))}if(j.state==="submitted"){statusEl.textContent="Submitted to the DYMO print queue. Check the label.";button.textContent="Label submitted";return}statusEl.textContent=j.detail||"Printing did not complete. Check the printer before trying again."}catch(e){statusEl.textContent=e.message+" Check the printer before requesting another label."}finally{button.disabled=true}});check();</script></body></html>';
  }
  return {enabled,render};
}
