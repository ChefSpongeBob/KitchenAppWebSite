import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { stringify, parse } from 'devalue';
const source=[...readFileSync('src/app.html','utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .find(([,script])=>script.includes('__CRIMINI_NATIVE__'))?.[1];
assert.ok(source);
for(const origin of ['https://localhost','capacitor://localhost']){
  const calls=[];
  const reply=JSON.stringify({type:'success',status:200,data:stringify({accepted:true})});
  const window={Capacitor:{isNativePlatform:()=>true},location:{href:origin+'/app',pathname:'/app'},
    fetch:async(input,init)=>{calls.push(new Request(input,init));return new Response(reply,{status:200,headers:{'x-sveltekit-version':'fixture'}});},
    history:{replaceState(){throw Error('Unrelated navigation');}}};
  runInNewContext(source,{window,URL,Request,Response,Headers});
  for(const name of ['status','accept']){
    const body=new URLSearchParams({business_id:'a',...(name==='accept'?{accepted:'1',version:'fixture'}:{})});
    const response=await window.fetch('/terms?/'+name,{method:'POST',headers:{'x-sveltekit-action':'true'},body});
    const req=calls.at(-1),result=await response.json();
    assert.equal(req.url,'https://criminiops.com/terms?/'+name);
    assert.equal(req.headers.get('x-crimini-native'),'1');assert.equal(req.headers.get('x-sveltekit-action'),'true');
    assert.equal(req.credentials,'include');assert.equal(parse(result.data).accepted,true);
    assert.match(await req.text(),/business_id=a/);
  }
}
console.log('PASS actual native transport: Terms status/accept use the existing authenticated Capacitor bridge for Android and iOS origins');
