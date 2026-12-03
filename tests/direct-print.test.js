import {test} from "node:test";
import assert from "node:assert/strict";
import express from "express";
import bwipjs from "bwip-js";
import {createQueue} from "../src/print-queue.js";
import {registerDirectPrint} from "../src/direct-print.js";

test("queue: offline, expiry, dedupe, per-session status, one claim and no repeat",()=>{
 let time=0, seq=0;
 const q=createQueue({now:()=>time,id:()=>String(++seq)});
 assert.throws(()=>q.enqueue("a","one",{sku:"A1"}),{status:503});
 assert.equal(q.claim(),null);
 const j=q.enqueue("a","one",{sku:"A1"});
 assert.equal(q.enqueue("a","one",{sku:"A1"}).id,j.id);
 const other=q.enqueue("b","one",{sku:"A2"});
 assert.notEqual(other.id,j.id);
 assert.equal(q.status("b",j.id),null);
 assert.equal(q.claim().sku,"A1");
 assert.equal(q.claim(),null);
 assert.equal(q.finish(j.id,true,"spooled").state,"submitted");
 assert.equal(q.finish(j.id,false,"duplicate").state,"submitted");
 assert.equal(q.claim().id,other.id);
 time+=121000;
 assert.equal(q.status("b",other.id).state,"uncertain");
 assert.equal(q.claim(),null);
 const late=q.enqueue("a","two",{sku:"A3"});
 time+=61000;
 assert.equal(q.status("a",late.id).state,"expired");
 assert.equal(q.claim(),null);
});

const ORIGIN="https://print.example.test";
const browserKey="browser-pilot-test-key-not-for-production-01";
const agentKey="agent-pilot-test-key-not-for-production-02";
const headers={"Content-Type":"application/json","X-AFFOG-Print":"1",Origin:ORIGIN};
const bearer={Authorization:"Bearer "+agentKey};
const makeBarcode=sku=>bwipjs.toBuffer({bcid:"code128",text:sku,scale:4,height:14,includetext:false,paddingwidth:0,paddingheight:0});
async function fixture(t, enabled=true) {
 const app=express();
 const direct=registerDirectPrint(app,{json:express.json,makeBarcode,env:enabled?{DIRECT_PRINT_BROWSER_KEY:browserKey,DIRECT_PRINT_AGENT_KEY:agentKey,DIRECT_PRINT_ORIGIN:ORIGIN}:{}});
 const server=await new Promise(resolve=>{const s=app.listen(0,"127.0.0.1",()=>resolve(s))});
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const url="http://127.0.0.1:"+server.address().port;
 const get=(path,extra={})=>fetch(url+path,{headers:extra});
 const post=(path,body,extra={})=>fetch(url+path,{method:"POST",headers:{...headers,...extra},body:JSON.stringify(body)});
 return {direct,get,post};
}
test("feature disabled without two independent private keys",async t=>{
 const {direct,get}=await fixture(t,false);
 assert.equal(direct.enabled,false);
 assert.equal((await get("/direct/status")).status,503);
});
test("authenticated HTTP flow: authorization, offline guard, single job and privacy",async t=>{
 const {direct,get,post}=await fixture(t);
 assert.equal(direct.enabled,true);
 assert.equal((await get("/direct/status")).status,401);
 assert.equal((await post("/direct/enroll",{key:browserKey},{Origin:"https://untrusted.invalid"})).status,403);
 assert.equal((await post("/direct/enroll",{key:"incorrect"})).status,401);
 const enrolled=await post("/direct/enroll",{key:browserKey});
 assert.equal(enrolled.status,200);
 const setCookie=enrolled.headers.get("set-cookie");
 assert.match(setCookie,/HttpOnly/);assert.match(setCookie,/Secure/);assert.match(setCookie,/SameSite=Lax/);
 const Cookie=setCookie.split(";")[0];
 assert.equal((await get("/direct/status",{Cookie:Cookie+"bad"})).status,401);
 assert.deepEqual(await(await get("/direct/status",{Cookie})).json(),{online:false});
 const body={sku:"C11192614",name:"Fender MIJ Precision Bass",location:"D3A",serial:"P026916",requestId:"abc12345-0000-4000-8000-000000000000"};
 assert.equal((await post("/direct/jobs",body)).status,401);
 assert.equal((await post("/direct/jobs",body,{Cookie})).status,503);
 assert.equal((await post("/direct/agent/claim",{}, {Authorization:"Bearer wrong"})).status,401);
 assert.deepEqual(await(await post("/direct/agent/claim",{},bearer)).json(),{job:null});
 assert.deepEqual(await(await get("/direct/status",{Cookie})).json(),{online:true});
 const cross=await post("/direct/jobs",body,{Cookie,Origin:"https://untrusted.invalid"});
 assert.equal(cross.status,403);
 const invalid=await post("/direct/jobs",{...body,sku:"bad sku"},{Cookie});
 assert.equal(invalid.status,400);
 const first=await post("/direct/jobs",body,{Cookie});
 assert.equal(first.status,202);
 const queued=await first.json();
 const duplicate=await(await post("/direct/jobs",body,{Cookie})).json();
 assert.equal(queued.id,duplicate.id);
 const another=(await post("/direct/enroll",{key:browserKey})).headers.get("set-cookie").split(";")[0];
 assert.equal((await get("/direct/jobs/"+queued.id,{Cookie:another})).status,404);
 const {job}=await(await post("/direct/agent/claim",{},bearer)).json();
 assert.equal(job.id,queued.id);assert.equal(job.sku,body.sku);
 const png=Buffer.from(job.barcode,"base64");
 assert.equal(png.subarray(1,4).toString(),"PNG");
 assert.equal(png.readUInt32BE(16)%4,0);
 assert.deepEqual(await(await post("/direct/agent/claim",{},bearer)).json(),{job:null});
 const ack=await post("/direct/agent/jobs/"+job.id+"/result",{ok:true,detail:"spooled"},bearer);
 assert.equal(ack.status,200);
 const complete=await(await get("/direct/jobs/"+job.id,{Cookie})).json();
 assert.equal(complete.state,"submitted");
 assert.deepEqual(await(await post("/direct/agent/claim",{},bearer)).json(),{job:null});
 const html=direct.render({...body,name:"</script><script>danger()</script>"});
 assert.doesNotMatch(html,/<script>danger\(\)/);
 assert.match(html,/\\u003c\/script>/);
 assert.match(html,/Print label/);
});
test("all representative BWIP labels have four-pixel module alignment",async()=>{
 for(const sku of ["C11192614","A04062601","A08232604W","A08062612N2","AFFOG-TEST"]) {
  const png=await makeBarcode(sku);
  assert.equal(png.readUInt32BE(16)%4,0,sku);
  assert.ok(png.readUInt32BE(20)>0);
 }
});
