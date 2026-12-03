import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { writeFile, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root=fileURLToPath(new URL("../",import.meta.url));
const baseline="8c0c7f26be58f439c0f339264483fb8cb2be2772";
const windows="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const macChrome="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const safari="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
const iphone="Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";
async function port() {
 const s=createServer();
 await new Promise((resolve,reject)=>{s.once("error",reject);s.listen(0,"127.0.0.1",resolve)});
 const p=s.address().port;
 await new Promise(resolve=>s.close(resolve));
 return p;
}
async function start(t,file,extra={}) {
 const p=await port();
 const child=spawn(process.execPath,[file],{cwd:root,env:{...process.env,PORT:String(p),DIRECT_PRINT_BROWSER_KEY:"",DIRECT_PRINT_AGENT_KEY:"",...extra},stdio:"ignore"});
 t.after(()=>{child.kill()});
 const url="http://127.0.0.1:"+p;
 for(let i=0;i<60;i++) {
  if(child.exitCode!==null)throw Error("Server exited with "+child.exitCode);
  try{if((await fetch(url+"/health")).ok)return url}catch{}
  await new Promise(r=>setTimeout(r,100));
 }
 throw Error("Server failed to start");
}
const path="/label?sku=C11192614&name=Fender%20MIJ%20Precision%20Bass&location=D3A&serial=P026916";
test("Windows Chrome default response is byte-for-byte identical to production, Apple opt-in is separate",async t=>{
 const file="src/server-baseline-ci.js";
 const baselineContent=execFileSync("git",["show",baseline+":src/server.js"],{cwd:root,encoding:"utf8"});
 await writeFile(root+file,baselineContent);
 t.after(()=>unlink(root+file));
 const before=await start(t,file);
 const after=await start(t,"src/server.js",{DIRECT_PRINT_BROWSER_KEY:"test-only-browser-key-0123456789012345",DIRECT_PRINT_AGENT_KEY:"test-only-agent-key-012345678901234567"});
 for(const agent of [windows,macChrome]){
  const h={"User-Agent":agent};
  const r1=await fetch(before+path,{headers:h}),r2=await fetch(after+path,{headers:h});
  assert.equal(r1.status,200);assert.equal(r2.status,200);
  assert.equal(r1.headers.get("content-type"),r2.headers.get("content-type"));
  const html1=await r1.text(),html2=await r2.text();
  assert.equal(html2,html1);
  assert.match(html2,/window\.print\(\)/);
 }
 for(const agent of [safari,iphone]){
  const r=await fetch(after+path,{headers:{"User-Agent":agent}});
  assert.equal(r.status,200);
  const page=await r.text();
  assert.match(page,/Print inventory label/);
  assert.match(page,/SHIPPING-PC/);
  assert.match(page,/Print label/);
 }
 const pdf=await fetch(after+path+"&format=pdf",{headers:{"User-Agent":safari}});
 assert.equal(pdf.headers.get("content-type"),"application/pdf");
 const bytes=Buffer.from(await pdf.arrayBuffer());
 assert.equal(bytes.subarray(0,4).toString(),"%PDF");
});
test("disabled direct printing retains Windows HTML and Mac PDF fallback",async t=>{
 const base=await start(t,"src/server.js");
 const chrome=await fetch(base+path,{headers:{"User-Agent":windows}});
 assert.match(chrome.headers.get("content-type"),/text\/html/);
 const mac=await fetch(base+path,{headers:{"User-Agent":safari}});
 assert.equal(mac.headers.get("content-type"),"application/pdf");
});
