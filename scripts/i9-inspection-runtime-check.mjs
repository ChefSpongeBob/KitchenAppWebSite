import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { unzipSync, strFromU8 } from 'fflate';
import { createTestD1 } from './helpers/test-d1.mjs';

const fixture=createTestD1();
const schema=fixture.sqlite.prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
  ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`).all().map(row=>row.sql);
fixture.close();
const require=createRequire(import.meta.url),runtimeTools=createRequire(require.resolve('wrangler/package.json'));
const {build}=runtimeTools('esbuild'),{Miniflare}=runtimeTools('miniflare');
const config=JSON.parse(readFileSync('wrangler.jsonc','utf8'));
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),sourcefile:'i9-inspection-runtime.ts',contents:`
  import {GET} from './src/routes/admin/users/[id]/i9-records.zip/+server.ts';
  import {pdfFile} from './scripts/helpers/test-files.mjs';
  let pause=false,waiting=false;
  export default {async fetch(request,env) {
    const db=env.DB,url=new URL(request.url),now=Math.floor(Date.now()/1000),key='businesses/a/employee-onboarding/employee/one.pdf';
    if(url.pathname==='/setup') {
      await db.batch(${JSON.stringify(schema)}.map(sql=>db.prepare(sql)));
      const q=[];
      for(const id of ['a','b'])q.push(db.prepare('INSERT INTO businesses(id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,id,id,now,now));
      for(const [id,business,role] of [['owner','a','owner'],['employee','a','staff'],['foreign','b','owner']]){
        q.push(db.prepare('INSERT INTO users(id,email,email_normalized,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,id+'@example.invalid',id+'@example.invalid',now,now));
        q.push(db.prepare('INSERT INTO sessions(id,user_id,session_token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)').bind(id+'-session',id,id+'-hash',now,now,now+3600));
        q.push(db.prepare('INSERT INTO business_users(business_id,user_id,role,permission_template,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(business,id,role,role,now,now));
      }
      q.push(db.prepare("INSERT INTO employee_compliance_documents(id,business_id,user_id,document_type,status,file_url,file_name,submitted_at,created_at,updated_at) VALUES('one','a','employee','i9_direct','stored',?,'one.pdf',?,?,?)").bind('/api/documents/media/'+key,now,now,now));
      q.push(db.prepare("INSERT INTO employee_sensitive_record_audit(id,business_id,user_id,actor_user_id,action,metadata_json,created_at) VALUES('old','a','employee','owner','employee_i9_direct_uploaded','{}',?)").bind(now));
      await db.batch(q);await env.DOC_MEDIA.put(key,await pdfFile('one.pdf').arrayBuffer());return new Response('ok');
    }
    if(url.pathname==='/pause'){pause=true;return new Response('ok');}
    if(url.pathname==='/waiting')return Response.json({waiting});
    if(url.pathname==='/release'){waiting=false;return new Response('ok');}
    if(url.pathname==='/revoke'){await db.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return new Response('ok');}
    if(url.pathname==='/restore'){await db.exec("UPDATE sessions SET revoked_at=NULL WHERE id='owner-session'");return new Response('ok');}
    if(url.pathname==='/state')return Response.json(await db.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_i9_records_exported'").first());
    const actor=url.searchParams.get('actor')||'owner',businessId=actor==='foreign'?'b':'a';
    const bucket={async get(key){const result=await env.DOC_MEDIA.get(key);if(pause){pause=false;waiting=true;for(let i=0;waiting&&i<1000;i++)await new Promise(resolve=>setTimeout(resolve,10));if(waiting)throw Error('pause timeout');}return result;}};
    const locals={DB:db,env:{...env,DOC_MEDIA:bucket},businessId,userId:actor,sessionId:actor+'-session'};
    return GET({locals,request,params:{id:'employee'},url});
  }};`},bundle:true,format:'esm',platform:'neutral',conditions:['workerd','browser','production'],mainFields:['module','main'],target:'es2022',write:false,external:['cloudflare:workers','node:crypto'],plugins:[{name:'fixture-env',setup(build){build.onResolve({filter:/^\$app\/env$/},()=>({path:'env',namespace:'fixture'}));build.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const dev=false;export const browser=false;export const building=false;'}));}}]});
const mf=new Miniflare({host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{
  config:{name:'i9-inspection-runtime',compatibilityDate:config.compatibility_date,compatibilityFlags:config.compatibility_flags,
    env:{DB:{type:'d1',id:'isolated-i9-inspection'},DOC_MEDIA:{type:'r2',name:'isolated-i9-inspection'}},
    manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:outputFiles[0].text}}}},
  dev:{outboundService:{type:'fetcher',handler:()=>{throw Error('No external requests');}}}
}]});
const call=path=>mf.dispatchFetch('https://fixture.invalid'+path);
try {
  assert.equal((await call('/setup')).status,200);
  const ok=await call('/export');assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'private, no-store');
  const files=unzipSync(new Uint8Array(await ok.arrayBuffer()));assert.ok(files['forms/i9-001.pdf']);assert.match(strFromU8(files['activity.csv']),/employee_i9_direct_uploaded/);
  assert.equal((await call('/export?actor=foreign')).status,404);
  await call('/pause');const pending=call('/export');
  for(let i=0;i<100;i++){if((await (await call('/waiting')).json()).waiting)break;await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal((await (await call('/waiting')).json()).waiting,true);
  await call('/revoke');await call('/release');assert.equal((await pending).status,409);
  assert.equal((await (await call('/state')).json()).n,1);
  console.log('PASS actual Workers/D1/R2 I-9 archive, tenant denial, audit receipt and mid-read session revocation');
} finally {await mf.dispose();}
