import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

const executable='C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
assert.ok(existsSync(executable),'This isolated check needs installed Edge');
const root=mkdtempSync(resolve('.wrangler/shared-terms-ui-'));
const path=file=>resolve(file).replaceAll('\\','/');
writeFileSync(resolve(root,'index.html'),'<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>');
writeFileSync(resolve(root,'main.js'),[
  "import {mount} from 'svelte';import Fixture from './Fixture.svelte';",
  "window.submissions=[];window.calls=[];window.clicked=0;window.serverAccepted=new URLSearchParams(location.search).has('already');",
  "if(new URLSearchParams(location.search).has('legacy')){HTMLDialogElement.prototype.showModal=undefined;HTMLDialogElement.prototype.close=undefined;HTMLFormElement.prototype.requestSubmit=undefined;}",
  "if(new URLSearchParams(location.search).has('missingSubmitter'))Object.defineProperty(SubmitEvent.prototype,'submitter',{configurable:true,get(){return null;}});",
  "window.fetch=async(input,init)=>{const url=String(input);window.calls.push(url);if(url.includes('?/status'))return new Response(JSON.stringify({type:'success',data:{accepted:window.serverAccepted}}));",
  "if(url.includes('?/accept')){window.serverAccepted=true;return new Response(JSON.stringify({type:'success',data:{accepted:true}}));}throw Error('Unexpected test fetch');};",
  "document.addEventListener('submit',event=>{window.submissions.push({id:event.target.id,fields:Object.fromEntries(new FormData(event.target)),submitterName:event.submitter?.name,submitterValue:event.submitter?.value,submitterAction:event.submitter?.getAttribute('formaction')});event.preventDefault();});",
  "mount(Fixture,{target:document.getElementById('app')});"
].join('\n'));
writeFileSync(resolve(root,'Fixture.svelte'),[
  '<script>',
  'import Terms from '+JSON.stringify(path('src/lib/components/ui/SharedContentTerms.svelte'))+';',
  'let businessId="a";window.switchBusiness=(value)=>businessId=value;',
  '</script>',
  '<Terms userId="one" {businessId} version="fixture" previouslyAccepted={false}/>',
  '<form id="schedule" method="POST" action="/admin/schedule?/publish"><button>Publish</button></form>',
  '<form id="recipe" method="POST" action="/admin/creator?/create_recipe"><input id="recipe-name" name="title" value="Soup"><button>Save</button></form>',
  '<form id="document" method="POST" action="/admin/creator?/create_document"><input name="title" value="Handbook"><button>Save</button></form>',
  '<form id="alternate" method="POST" action="/admin/creator?/other"><button name="intent" value="publish" formaction="/admin/creator?/create_recipe" on:click={() => window.clicked++}>Save</button></form>'
].join('\n'));
const server=await createServer({root,configFile:false,envDir:root,plugins:[svelte(),{
  name:'fixture-forms',resolveId(id){if(id==='$app/forms')return '\0fixture-forms';},
  load(id){if(id==='\0fixture-forms')return 'export function deserialize(text){return JSON.parse(text)}';}
}],resolve:{alias:{'#lib':resolve('src/lib')}},server:{host:'127.0.0.1',port:0,fs:{allow:[process.cwd()]}}});
await server.listen();
const origin=server.resolvedUrls.local[0];
const profile=mkdtempSync(resolve('.wrangler/shared-terms-browser-'));
const browser=spawn(executable,['--headless=new','--disable-gpu','--no-first-run','--disable-extensions','--disable-sync',
  '--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,origin],{windowsHide:true,stdio:['ignore','ignore','pipe']});
let diagnostics='',socket,nextId=0,pageLoads=0;
const pending=new Map(),errors=[];
browser.stderr.on('data',chunk=>{diagnostics+=chunk;});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function poll(read,label){for(let i=0;i<120;i++){const value=await read();if(value)return value;await pause(150);}throw Error('Browser timeout: '+label);}
function send(method,params={}){return new Promise((resolve,reject)=>{
  const id=++nextId,timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout: '+method));},20000);
  pending.set(id,{resolve:result=>{clearTimeout(timer);resolve(result);},reject});socket.send(JSON.stringify({id,method,params}));
});}
async function evaluate(expression){const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);return result.result.value;}
async function navigate(query=''){
  const before=pageLoads;await send('Page.navigate',{url:origin+query});
  await poll(()=>pageLoads>before,'page load');await poll(()=>evaluate('Boolean(document.querySelector("#recipe"))'),'fixture');
}
try{
  const port=await poll(()=>diagnostics.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1],'browser');
  const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
  socket=new WebSocket(tabs.find(tab=>tab.type==='page'&&tab.url.startsWith(origin)).webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve);socket.addEventListener('error',reject);});
  socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.method==='Page.loadEventFired')pageLoads++;
    if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.exception?.description||message.params.exceptionDetails.text);
    const job=pending.get(message.id);if(!job)return;pending.delete(message.id);message.error?job.reject(Error(message.error.message)):job.resolve(message.result);});
  await send('Runtime.enable');await send('Page.enable');
  for(const width of [1366,390]){
    await send('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:width===390});
    await navigate();
    await evaluate('document.querySelector("#schedule").requestSubmit()');
    assert.equal(await evaluate('window.submissions.length'),1);
    assert.equal(await evaluate('document.querySelector("dialog").open'),false);
    await evaluate('document.querySelector("#recipe-name").value="My soup";document.querySelector("#recipe").requestSubmit();document.querySelector("#recipe").requestSubmit()');
    await poll(()=>evaluate('document.querySelector("dialog").open'),'agreement prompt');
    assert.equal(await evaluate('window.submissions.length'),1);
    await evaluate('document.querySelector(".terms-actions button").click()');
    assert.equal(await evaluate('document.querySelector("#recipe-name").value'),'My soup');
    assert.equal(await evaluate('window.submissions.length'),1);
    await evaluate('document.querySelector("#recipe").requestSubmit()');
    await poll(()=>evaluate('document.querySelector("dialog").open'),'agreement retry');
    await evaluate('document.querySelector(".terms-actions .confirm").click()');
    await poll(()=>evaluate('window.submissions.length===2'),'resumed save');
    assert.equal(await evaluate('window.submissions[1].fields.title'),'My soup');
    assert.equal(await evaluate('window.calls.filter(x=>x.includes("?/accept")).length'),1);
    await evaluate('document.querySelector("#document").requestSubmit()');
    assert.equal(await evaluate('window.submissions.length'),3);
    assert.equal(await evaluate('document.querySelector("dialog").open'),false);
    assert.equal(await evaluate('document.documentElement.scrollWidth>innerWidth+1'),false);
    await navigate('?already=1');
    await evaluate('document.querySelector("#recipe").requestSubmit()');
    await poll(()=>evaluate('window.submissions.length===1'),'previously accepted save');
    assert.equal(await evaluate('document.querySelector("dialog").open'),false);
    assert.equal(await evaluate('window.calls.filter(x=>x.includes("?/accept")).length'),0);
  }
  await navigate('?legacy=1');
  await evaluate('document.querySelector("#recipe button").click()');
  await poll(()=>evaluate('document.querySelector("dialog").hasAttribute("open")'),'iOS 15.0-style fallback');
  assert.equal(await evaluate('document.querySelector("dialog").getAttribute("role")'),'dialog');
  assert.equal(await evaluate('Boolean(document.querySelector(".terms-fallback-backdrop"))'),true);
  await evaluate('document.querySelector("dialog").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
  assert.equal(await evaluate('document.querySelector("dialog").hasAttribute("open")'),false);
  assert.equal(await evaluate('window.submissions.length'),0);
  await evaluate('document.querySelector("#recipe button").click()');
  await poll(()=>evaluate('document.querySelector("dialog").hasAttribute("open")'),'fallback retry');
  await evaluate('document.querySelector(".terms-actions .confirm").click()');
  await poll(()=>evaluate('window.submissions.length===1'),'fallback accepted save');
  assert.equal(await evaluate('document.querySelector("dialog").hasAttribute("open")'),false);
  assert.equal(await evaluate('window.submissions[0].fields.title'),'Soup');
  await navigate('?legacy=1');
  await evaluate('document.querySelector("#alternate button").click()');
  await poll(()=>evaluate('document.querySelector("dialog").hasAttribute("open")'),'submitter-specific fallback');
  await evaluate('document.querySelector(".terms-actions .confirm").click()');
  await poll(()=>evaluate('window.submissions.length===1'),'submitter-specific resumed save');
  assert.equal(await evaluate('window.submissions[0].submitterName'),'intent');
  assert.equal(await evaluate('window.submissions[0].submitterValue'),'publish');
  assert.equal(await evaluate('window.submissions[0].submitterAction'),'/admin/creator?/create_recipe');
  assert.equal(await evaluate('window.clicked'),1);
  await navigate('?legacy=1&missingSubmitter=1');
  await evaluate('document.querySelector("#recipe button").click()');
  await poll(()=>evaluate('document.querySelector("dialog").hasAttribute("open")'),'older button submitter fallback');
  await evaluate('document.querySelector(".terms-actions .confirm").click()');
  await poll(()=>evaluate('window.submissions.length===1'),'older button resumed save');
  assert.equal(await evaluate('window.submissions[0].fields.title'),'Soup');
  assert.deepEqual(errors,[]);
  console.log('PASS real browser UI: one prompt, preserved input, single resumed save, submitter actions, simulated older-iOS dialog/form fallbacks and unchanged schedule');
}finally{
  if(socket?.readyState===WebSocket.OPEN){try{await send('Browser.close');}catch{}socket.close();}
  if(browser.exitCode===null)browser.kill();await server.close();
}
