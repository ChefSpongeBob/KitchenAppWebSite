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
  import {GET as media} from './src/routes/api/documents/media/[...key]/+server.ts';
  import {uploadCompletedI9} from './src/lib/server/admin.ts';
  import {readI9ActivityPage} from './src/lib/server/i9Activity.ts';
  import {prepareI9ActorEvidence} from './src/lib/server/i9AuditEvidence.ts';
  import {pdfFile} from './scripts/helpers/test-files.mjs';
  let pause=false,waiting=false;
  export default {async fetch(request,env) {
    const db=env.DB,url=new URL(request.url),now=Math.floor(Date.now()/1000),key='businesses/a/employee-onboarding/employee/one.pdf',copyKey='businesses/a/employee-onboarding/employee/passport.pdf';
    if(url.pathname==='/setup') {
      await db.batch(${JSON.stringify(schema)}.map(sql=>db.prepare(sql)));
      const q=[];
      for(const id of ['a','b'])q.push(db.prepare('INSERT INTO businesses(id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,id,id,now,now));
      for(const [id,business,role] of [['owner','a','owner'],['uploader','a','manager'],['employee','a','staff'],['foreign','b','owner']]){
        q.push(db.prepare('INSERT INTO users(id,email,email_normalized,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,id+'@example.invalid',id+'@example.invalid',now,now));
        q.push(db.prepare('INSERT INTO sessions(id,user_id,session_token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)').bind(id+'-session',id,id+'-hash',now,now,now+3600));
        q.push(db.prepare('INSERT INTO business_users(business_id,user_id,role,permission_template,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(business,id,role,role==='manager'?'general_manager':role,now,now));
      }
      q.push(db.prepare("UPDATE users SET display_name='Example Uploader' WHERE id='uploader'"));
      q.push(db.prepare("INSERT INTO employee_onboarding_packages(id,business_id,user_id,status,sent_at,updated_at) VALUES('packet-a','a','employee','submitted',?,?)").bind(now,now));
      q.push(db.prepare("INSERT INTO employee_i9_verifications(id,business_id,user_id,package_id,status,created_at,updated_at) VALUES('verification-a','a','employee','packet-a','verified',?,?)").bind(now,now));
      q.push(db.prepare("INSERT INTO employee_i9_document_copies(id,business_id,user_id,verification_id,file_url,file_name,uploaded_at,uploaded_by) VALUES('copy-one','a','employee','verification-a',?,'passport.pdf',?,'owner')").bind('/api/documents/media/'+copyKey,now));
      q.push(db.prepare("INSERT INTO employee_compliance_documents(id,business_id,user_id,document_type,status,file_url,file_name,submitted_at,created_at,updated_at) VALUES('one','a','employee','i9_direct','stored',?,'one.pdf',?,?,?)").bind('/api/documents/media/'+key,now,now,now));
      q.push(db.prepare("INSERT INTO employee_sensitive_record_audit(id,business_id,user_id,actor_user_id,action,metadata_json,created_at) VALUES('old','a','employee','owner','employee_i9_direct_uploaded','{}',?)").bind(now));
      await db.batch(q);await env.DOC_MEDIA.put(key,await pdfFile('one.pdf').arrayBuffer());await env.DOC_MEDIA.put(copyKey,await pdfFile('passport.pdf').arrayBuffer());return new Response('ok');
    }
    if(url.pathname==='/pause'){pause=true;return new Response('ok');}
    if(url.pathname==='/waiting')return Response.json({waiting});
    if(url.pathname==='/release'){waiting=false;return new Response('ok');}
    if(url.pathname==='/revoke'){await db.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return new Response('ok');}
    if(url.pathname==='/restore'){await db.exec("UPDATE sessions SET revoked_at=NULL WHERE id='owner-session'");return new Response('ok');}
    if(url.pathname==='/state')return Response.json(await db.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_i9_records_exported'").first());
    if(url.pathname==='/many'){
      for(let start=0;start<2001;start+=100){const q=[];for(let i=start;i<Math.min(start+100,2001);i++)q.push(db.prepare("INSERT INTO employee_sensitive_record_audit(id,business_id,user_id,actor_user_id,action,metadata_json,created_at) VALUES(?, 'a', 'employee', 'owner', 'employee_i9_records_exported', '{}', ?)").bind('many-'+i,now));await db.batch(q);}
      return new Response('ok');
    }
    if(url.pathname==='/upload'){
      const body=new FormData();body.set('file',pdfFile('new.pdf'));
      const locals={DB:db,MEDIA_BUCKET:env.DOC_MEDIA,env:{...env,SENSITIVE_DATA_KEY:'isolated-i9-runtime-encryption-key-only-value',SENSITIVE_DATA_KEY_VERSION:'fixture'},
        businessId:'a',userId:'uploader',sessionId:'uploader-session'};
      const result=await uploadCompletedI9(new Request(request.url,{method:'POST',body}),locals,'employee');
      return Response.json({success:result.success||false,status:result.status||200});
    }
    if(url.pathname==='/retire-uploader'){
      await db.exec("UPDATE users SET display_name='',email='',email_normalized='deleted:uploader',is_active=0,deleted_at=1 WHERE id='uploader'");return new Response('ok');
    }
    if(url.pathname==='/alter-upload'){
      const row=await db.prepare("SELECT file_url FROM employee_compliance_documents WHERE i9_upload_audit_id IS NOT NULL LIMIT 1").first();
      const key=row.file_url.replace('/api/documents/media/','');
      await env.DOC_MEDIA.put(key,'%PDF-1.7 altered isolated content');return new Response('ok');
    }
    const actor=url.searchParams.get('actor')||'owner',businessId=actor==='foreign'?'b':'a';
    const bucket={async get(key){const result=await env.DOC_MEDIA.get(key);if(pause){pause=false;waiting=true;for(let i=0;waiting&&i<1000;i++)await new Promise(resolve=>setTimeout(resolve,10));if(waiting)throw Error('pause timeout');}return result;}};
    const locals={DB:db,env:{...env,DOC_MEDIA:bucket,SENSITIVE_DATA_KEY:'isolated-i9-runtime-encryption-key-only-value',SENSITIVE_DATA_KEY_VERSION:'fixture'},businessId,userId:actor,sessionId:actor+'-session',
      businessRole:actor==='uploader'?'manager':'owner',businessPermissionTemplate:actor==='uploader'?'general_manager':'owner'};
    if(url.pathname==='/protected-batch'){
      const start=Number(url.searchParams.get('start')),statements=[];
      for(let i=start;i<start+20;i++){
        const id='protected-'+i,action='employee_i9_records_exported',metadata='{}';
        const evidence=await prepareI9ActorEvidence(db,locals.env,'a','employee','owner',id,action,now,metadata);
        statements.push(db.prepare("INSERT INTO employee_sensitive_record_audit(id,business_id,user_id,actor_user_id,action,metadata_json,created_at,i9_evidence_json) VALUES(?, 'a', 'employee', 'owner', ?, ?, ?, ?)").bind(id,action,metadata,now,evidence.encrypted));
      }
      await db.batch(statements);return new Response('ok');
    }
    if(url.pathname==='/uploader-media'){
      const row=await db.prepare("SELECT file_url FROM employee_compliance_documents WHERE i9_upload_audit_id IS NOT NULL LIMIT 1").first();
      return media({params:{key:row.file_url.replace('/api/documents/media/','')},locals,request});
    }
    if(url.pathname==='/page')return Response.json(await readI9ActivityPage(locals,request,'employee',url.searchParams.get('cursor')||'start'));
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
  const files=unzipSync(new Uint8Array(await ok.arrayBuffer()));assert.ok(files['forms/i9-001.pdf']);assert.ok(files['copies/i9-copy-001.pdf']);assert.match(strFromU8(files['identity-copies.csv']),/copy-one/);assert.match(strFromU8(files['activity.csv']),/employee_i9_direct_uploaded/);
  assert.equal((await call('/export?actor=foreign')).status,404);
  const activity=await call('/export?activity=start');assert.equal(activity.status,200);
  assert.equal(activity.headers.get('cache-control'),'private, no-store');
  assert.match(strFromU8(unzipSync(new Uint8Array(await activity.arrayBuffer()))['activity.csv']),/employee_i9_direct_uploaded/);
  assert.equal((await call('/export?activity=start&actor=foreign')).status,404);
  assert.equal((await call('/export?activity=start&document=one')).status,400);
  await call('/pause');const pending=call('/export');
  for(let i=0;i<100;i++){if((await (await call('/waiting')).json()).waiting)break;await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal((await (await call('/waiting')).json()).waiting,true);
  await call('/revoke');await call('/release');assert.equal((await pending).status,409);
  assert.equal((await (await call('/state')).json()).n,1);
  assert.equal((await call('/restore')).status,200);
  assert.deepEqual(await (await call('/upload')).json(),{success:true,status:200});
  const mediaRead=await call('/uploader-media?actor=uploader');assert.equal(mediaRead.status,200);
  assert.ok((await mediaRead.text()).startsWith('%PDF-'));
  await call('/retire-uploader');
  const retained=await call('/export');assert.equal(retained.status,200);
  const retainedFiles=unzipSync(new Uint8Array(await retained.arrayBuffer()));
  assert.equal((strFromU8(retainedFiles['activity.csv']).match(/Example Uploader/g)||[]).length,2);
  assert.equal((strFromU8(retainedFiles['activity.csv']).match(/uploader@example\.invalid/g)||[]).length,2);
  assert.match(strFromU8(retainedFiles['index.csv']),/Matched/);
  await call('/alter-upload');assert.equal((await call('/export')).status,503);
  assert.equal((await call('/many')).status,200);
  const individual=await call('/export?document=one');assert.equal(individual.status,200);
  assert.match(strFromU8(unzipSync(new Uint8Array(await individual.arrayBuffer()))['read-me.txt']),/does not include the full activity history/);
  assert.equal((await call('/export')).status,413);
  let page=await (await call('/page?cursor=start')).json();const seen=[];
  for(let n=0;n<20;n++){
    assert.equal(page.status,200);const part=await call('/export?activity='+encodeURIComponent(page.cursor));assert.equal(part.status,200);
    const csv=strFromU8(unzipSync(new Uint8Array(await part.arrayBuffer()))['activity.csv']);
    seen.push(...Array.from(csv.matchAll(/^many-\d+(?=,)/gm),match=>match[0]));
    if(!page.next)break;page=await (await call('/page?cursor='+encodeURIComponent(page.next))).json();
  }
  assert.equal(seen.length,2001);assert.equal(new Set(seen).size,2001);
  for(let start=0;start<200;start+=20)assert.equal((await call('/protected-batch?start='+start)).status,200);
  const protectedPage=await call('/export?activity=start');assert.equal(protectedPage.status,200);
  const protectedCsv=strFromU8(unzipSync(new Uint8Array(await protectedPage.arrayBuffer()))['activity.csv']);
  assert.equal(Array.from(protectedCsv.matchAll(/^protected-\d+(?=,)/gm)).length,200);
  console.log('PASS actual Workers/D1 activity download reads a full page of 200 encrypted audit snapshots');
  console.log('PASS actual Workers/D1/R2 upload checksum and encrypted actor history survive login retirement and reject an altered object');
  console.log('PASS actual Workers/D1/R2 I-9 archive, tenant denial, audit receipt and mid-read session revocation');
} finally {await mf.dispose();}
