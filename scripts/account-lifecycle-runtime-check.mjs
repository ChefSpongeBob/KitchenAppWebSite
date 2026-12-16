import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createTestD1, loadServerModules } from './helpers/test-d1.mjs';

const t=createTestD1();
const schema=t.sqlite.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END").all().map(r=>r.sql);t.close();
const pepper='synthetic-workerd-lifecycle-pepper',password='Synthetic-workerd-password!';
const hash=await loadServerModules()('src/lib/server/auth.ts').hashPassword(password,{PASSWORD_PEPPER:pepper,PASSWORD_PEPPER_VERSION:'fixture'});
const require=createRequire(import.meta.url),runtimeTools=createRequire(require.resolve('wrangler/package.json'));
const {build}=runtimeTools('esbuild'),{Miniflare}=runtimeTools('miniflare'),config=JSON.parse(readFileSync('wrangler.jsonc','utf8'));
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),sourcefile:'account-lifecycle-runtime.ts',contents:`
  import {sendDeletionVerification,confirmDeletionRequest,fulfillAccountDeletion} from './src/lib/server/accountLifecycle.ts';
  import {beginOwnershipTransfer,acceptOwnershipTransfer} from './src/lib/server/ownershipTransfers.ts';
  import {readEmployeeHrPacket} from './src/lib/server/hrPacketRecords.ts';
  import {GET as media} from './src/routes/api/documents/media/[...key]/+server.ts';
  import {messages} from '#lib/server/email.ts';
  import {archiveTemperatureReadings,cleanupTemperatureArchives} from './src/lib/server/temperatureArchive.ts';
  import {cleanupChecklistHistory} from './src/lib/server/checklistHistory.ts';
  import {cleanupExpiredRejectedWhiteboardIdeas,deleteWhiteboard} from './src/lib/server/admin.ts';
  import {cleanupOperationalEvents} from './src/lib/server/operationalEvents.ts';
  const form=fields=>{const data=new FormData();for(const[key,value]of Object.entries(fields))data.set(key,String(value));return data;};
  const key='businesses/a/employee-onboarding/employee/original.pdf';
  export default {async fetch(request,bindings){
    const db=bindings.DB,path=new URL(request.url).pathname,now=Math.floor(Date.now()/1000);
    const env={...bindings,PASSWORD_PEPPER:${JSON.stringify(pepper)},PASSWORD_PEPPER_VERSION:'fixture',
      SENSITIVE_DATA_KEY:'synthetic-workerd-hr-retention-key',SENSITIVE_DATA_KEY_VERSION:'fixture'};
    const locals=user=>({DB:db,env,userId:user,sessionId:user+'-session',businessId:'a',businessRole:user==='owner'?'owner':'staff',userRole:user==='owner'?'admin':'user'});
    if(path==='/setup'){
      await db.batch(${JSON.stringify(schema)}.map(sql=>db.prepare(sql)));
      for(const id of ['a','b'])await db.prepare('INSERT INTO businesses(id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,id,id,now,now).run();
      for(const id of ['operator','owner','employee','incoming','foreign']){
        await db.prepare('INSERT INTO users(id,email,email_normalized,password_hash,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(id,id+'@example.invalid',id+'@example.invalid',${JSON.stringify(hash)},now,now).run();
        await db.prepare('INSERT INTO sessions(id,user_id,session_token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)').bind(id+'-session',id,'synthetic-'+id,now,now,now+3600).run();
      }
      for(const[business,user,role]of [['a','owner','owner'],['a','employee','staff'],['b','employee','staff'],['a','incoming','staff'],['b','foreign','owner']])
        await db.prepare('INSERT INTO business_users(business_id,user_id,role,permission_template,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(business,user,role,role,now,now).run();
      await db.batch([
        db.prepare("INSERT INTO platform_staff_members(user_id,staff_role,created_at,updated_at) VALUES('operator','owner',?,?)").bind(now,now),
        db.prepare("INSERT INTO platform_staff_step_up(session_id,user_id,membership_revision,verified_at,email_verified_at) VALUES('operator-session','operator',1,?,?)").bind(now,now),
        db.prepare("INSERT INTO employee_onboarding_packages(id,business_id,user_id,sent_at,updated_at) VALUES('packet','a','employee',?,?)").bind(now,now),
        db.prepare("INSERT INTO employee_onboarding_items(id,package_id,business_id,user_id,item_type,title,file_url,created_at) VALUES('item','packet','a','employee','document','Retained form',?,?)").bind('/api/documents/media/'+key,now),
        db.prepare("INSERT INTO employee_profiles(business_id,user_id,real_name) VALUES('a','employee','Retained Employee')"),
        db.prepare("INSERT INTO account_deletion_requests(id,email,request_scope,requester_user_id,requester_business_id,created_at,updated_at) VALUES('request','employee@example.invalid','user','employee','a',?,?)").bind(now,now)
      ]);await bindings.DOC_MEDIA.put(key,'retained-original');return Response.json({ok:true});
    }
    if(path==='/inspect')return Response.json({users:(await db.prepare('SELECT id,email,is_active,deleted_at FROM users ORDER BY id').all()).results,
      memberships:(await db.prepare('SELECT business_id,user_id,role,is_active FROM business_users ORDER BY business_id,user_id').all()).results,
      request:await db.prepare("SELECT status,fulfilled_at,notice_status FROM account_deletion_requests WHERE id='request'").first(),
      form:await db.prepare("SELECT * FROM employee_onboarding_items WHERE id='item'").first(),
      storedFile:await (await bindings.DOC_MEDIA.get(key)).text(),foreignKeys:(await db.prepare('PRAGMA foreign_key_check').all()).results});
    if(path==='/fail'){await db.exec("CREATE TRIGGER fixture_failure BEFORE UPDATE OF fulfilled_at ON account_deletion_requests WHEN NEW.fulfilled_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'synthetic failure');END");return Response.json({ok:true});}
    if(path==='/clear'){await db.exec('DROP TRIGGER fixture_failure');return Response.json({ok:true});}
    if(path==='/release-workspace-hold'){await db.exec("UPDATE privacy_record_holds SET released_at=unixepoch() WHERE id='late-workspace'");return Response.json({ok:true});}
    try{
      if(path==='/verify'){
        await sendDeletionVerification(locals('employee'),'request','https://criminiops.com');
        const code=new URL(messages.at(-1).path,'https://criminiops.com').searchParams.get('code');
        await confirmDeletionRequest(locals('employee'),request,form({request_id:'request',code,password:${JSON.stringify(password)}}));return Response.json({ok:true});
      }
      if(path==='/delete'){
        const row=await db.prepare("SELECT review_revision FROM account_deletion_requests WHERE id='request'").first();
        await fulfillAccountDeletion(locals('operator'),'request',form({review_revision:row.review_revision,confirm:'DELETE'}),'https://criminiops.com');return Response.json({ok:true});
      }
      if(path==='/delete-race'){
        const row=await db.prepare("SELECT review_revision FROM account_deletion_requests WHERE id='request'").first();
        const racingDb={prepare:db.prepare.bind(db),async batch(statements){
          await db.prepare("INSERT INTO privacy_record_holds(id,scope,business_id,reason_code,created_at,created_by) VALUES('late-workspace','workspace','b','legal',?,'operator')").bind(now).run();
          return db.batch(statements);
        }};
        await fulfillAccountDeletion({...locals('operator'),DB:racingDb},'request',form({review_revision:row.review_revision,confirm:'DELETE'}),'https://criminiops.com');
        return Response.json({ok:true});
      }
      if(path==='/read')return Response.json(await readEmployeeHrPacket(locals('owner'),request,'employee','packet'));
      if(path==='/media')return media({params:{key},locals:locals('owner'),request});
      if(path==='/hold-expiry'){
        const old=now-61*86400;
        for(const business of ['a','b']){
          await db.prepare("INSERT INTO checklist_completed_runs(id,business_id,section_id,section_title_snapshot,submitted_by_name_snapshot,submitted_at) VALUES(?,?,'old','Old','Employee',?)").bind('old-'+business,business,old).run();
          await archiveTemperatureReadings(bindings.DOC_MEDIA,business,[{id:1,sensor_id:1,sensor_name:'Cooler',temperature:39,humidity_pct:50,ts:old}],now);
        }
        await db.prepare("INSERT INTO privacy_record_holds(id,scope,business_id,reason_code,created_at,created_by) VALUES('runtime-hold','workspace','a','legal',?,'operator')").bind(now).run();
        await db.prepare("INSERT INTO operational_events(id,business_id,event_type,category,delivery_status,expires_at,created_at,updated_at) VALUES('expired-event','a','test','onboarding','delivered',?,?,?)").bind(old,old,old).run();
        await db.prepare("INSERT INTO operational_event_delivery_attempts(id,event_id,business_id,channel,status,attempted_at) VALUES('expired-attempt','expired-event','a','internal','sent',?)").bind(old).run();
        const heldEvents=await cleanupOperationalEvents(db,'a',250,now);
        const removed=await cleanupTemperatureArchives(bindings.DOC_MEDIA,db,now);
        await cleanupChecklistHistory(db,now);
        for(const business of ['a','b']){
          await db.batch([
            db.prepare("INSERT INTO whiteboard_posts(id,business_id,content,created_at,updated_at) VALUES(?,?,'Synthetic',?,?)").bind('whiteboard-'+business,business,old,old),
            db.prepare("INSERT INTO whiteboard_review(post_id,business_id,status,reviewed_at) VALUES(?,?,'rejected',?)").bind('whiteboard-'+business,business,old),
            db.prepare("INSERT INTO whiteboard_votes(post_id,business_id,user_id,created_at) VALUES(?,?,'operator',?)").bind('whiteboard-'+business,business,old)
          ]);
        }
        await cleanupExpiredRejectedWhiteboardIdeas(db,'a');
        await cleanupExpiredRejectedWhiteboardIdeas(db,'b');
        const whiteboard=(await db.prepare("SELECT business_id FROM whiteboard_posts WHERE id LIKE 'whiteboard-%' ORDER BY business_id").all()).results;
        const whiteboardVotes=(await db.prepare("SELECT business_id FROM whiteboard_votes WHERE post_id LIKE 'whiteboard-%' ORDER BY business_id").all()).results;
        for(const business of ['a','b']){
          await db.batch([
            db.prepare("INSERT INTO whiteboard_posts(id,business_id,content,created_at,updated_at) VALUES(?,?,'Synthetic manual',?,?)").bind('manual-'+business,business,old,old),
            db.prepare("INSERT INTO whiteboard_review(post_id,business_id,status,reviewed_at) VALUES(?,?,'approved',?)").bind('manual-'+business,business,old),
            db.prepare("INSERT INTO whiteboard_votes(post_id,business_id,user_id,created_at) VALUES(?,?,'operator',?)").bind('manual-'+business,business,old)
          ]);
        }
        const removeWhiteboard=(business,id)=>deleteWhiteboard(new Request('https://fixture.example.invalid/admin',{method:'POST',body:form({id})}),
          {...locals('owner'),businessId:business,businessRole:'owner',businessPermissionTemplate:'owner',userRole:'admin'});
        const manualBlocked=await removeWhiteboard('a','manual-a');
        const manualForeign=await removeWhiteboard('b','manual-a');
        const manualDeleted=await removeWhiteboard('b','manual-b');
        const manualRemaining=(await db.prepare("SELECT COUNT(*) n FROM whiteboard_votes WHERE post_id='manual-a'").first()).n;
        const held=(await db.prepare("SELECT business_id FROM checklist_completed_runs ORDER BY business_id").all()).results;
        const objects=(await bindings.DOC_MEDIA.list({prefix:'temperature-reports/'})).objects.map(o=>o.key);
        await db.prepare("UPDATE privacy_record_holds SET released_at=? WHERE id='runtime-hold'").bind(now).run();
        const manualReleased=await removeWhiteboard('a','manual-a');
        const released=await cleanupTemperatureArchives(bindings.DOC_MEDIA,db,now);
        const releasedEvents=await cleanupOperationalEvents(db,'a',250,now);
        await cleanupChecklistHistory(db,now);
        return Response.json({removed,held,objects,released,heldEvents,releasedEvents,whiteboard,whiteboardVotes,manualBlocked:manualBlocked.status,manualForeign:manualForeign.status,manualDeleted:manualDeleted.success,manualRemaining,manualReleased:manualReleased.success,attempts:(await db.prepare('SELECT COUNT(*) n FROM operational_event_delivery_attempts').first()).n,remaining:(await db.prepare('SELECT COUNT(*) n FROM checklist_completed_runs').first()).n});
      }
      if(path==='/transfer'){
        await beginOwnershipTransfer(locals('owner'),request,form({business_id:'a',email:'incoming@example.invalid',password:${JSON.stringify(password)}}),'https://criminiops.com');
        const url=new URL(messages.at(-1).path,'https://criminiops.com');
        await acceptOwnershipTransfer(locals('incoming'),request,form({transfer_id:url.searchParams.get('transfer'),code:url.searchParams.get('code'),confirm:'ACCEPT',password:${JSON.stringify(password)}}),'https://criminiops.com');
        return Response.json({ok:true});
      }
    }catch(error){if(error.status)return Response.json({status:error.status});throw error;}
    return new Response('Not found',{status:404});
  }};`},bundle:true,format:'esm',platform:'neutral',conditions:['workerd','node','production'],mainFields:['module','main'],target:'es2022',write:false,external:['cloudflare:workers','node:crypto'],
  plugins:[{name:'synthetic-boundaries',setup(build){
    build.onResolve({filter:/^\$app\/env$/},()=>({path:'env',namespace:'fixture'}));
    build.onResolve({filter:/^#lib\/server\/email\.ts$/},()=>({path:'mail',namespace:'fixture'}));
    build.onLoad({filter:/.*/,namespace:'fixture'},args=>({resolveDir:process.cwd(),contents:args.path==='mail'
      ? 'export * from '+JSON.stringify(resolve('src/lib/server/email.ts').replaceAll('\\','/'))+';export const messages=[];export async function sendLifecycleEmail(message){messages.push(message);return {sent:true,id:"synthetic-accepted"};}'
      : 'export const dev=false;export const browser=false;export const building=false;'}));
  }}]});
const runtime=new Miniflare({host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{config:{name:'account-lifecycle-runtime',
  compatibilityDate:config.compatibility_date,compatibilityFlags:config.compatibility_flags,
  env:{DB:{type:'d1',id:'isolated-account-lifecycle'},DOC_MEDIA:{type:'r2',name:'isolated-account-lifecycle'}},
  manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:outputFiles[0].text}}}},
  dev:{outboundService:{type:'fetcher',handler:()=>{throw Error('Lifecycle tests cannot send external requests');}}}}]});
const response=path=>runtime.dispatchFetch('https://fixture.example.invalid'+path);
const json=async path=>{const r=await response(path);assert.equal(r.status,200);return r.json();};
try{
  await json('/setup');await json('/verify');const before=await json('/inspect');
  assert.equal((await json('/delete-race')).status,409);assert.deepEqual(await json('/inspect'),before);
  assert.equal((await json('/delete')).status,409);assert.deepEqual(await json('/inspect'),before);await json('/release-workspace-hold');
  await json('/fail');
  assert.equal((await json('/delete')).status,503);assert.deepEqual(await json('/inspect'),before);await json('/clear');
  assert.equal((await json('/delete')).ok,true);const after=await json('/inspect');
  assert.equal(after.users.find(u=>u.id==='employee').is_active,0);assert.ok(after.request.fulfilled_at);assert.equal(after.request.notice_status,'accepted');
  assert.deepEqual(after.form,before.form);assert.equal(after.storedFile,before.storedFile);assert.deepEqual(after.foreignKeys,[]);
  assert.equal((await json('/read')).status,200);const file=await response('/media');assert.equal(file.status,200);assert.equal(await file.text(),'retained-original');
  assert.equal((await json('/transfer')).ok,true);const transferred=await json('/inspect');
  assert.equal(transferred.memberships.find(m=>m.business_id==='a'&&m.user_id==='owner').role,'manager');
  assert.equal(transferred.memberships.find(m=>m.business_id==='a'&&m.user_id==='incoming').role,'owner');
  assert.deepEqual(transferred.foreignKeys,[]);
  const expiry=await json('/hold-expiry');
  assert.equal(expiry.removed,1);assert.deepEqual(expiry.held,[{business_id:'a'}]);
  assert.equal(expiry.objects.length,1);assert.ok(expiry.objects[0].endsWith('/a.csv'));
  assert.equal(expiry.released,1);assert.equal(expiry.remaining,0);
  assert.equal(expiry.heldEvents,0);assert.equal(expiry.releasedEvents,1);assert.equal(expiry.attempts,0);
  assert.deepEqual(expiry.whiteboard,[{business_id:'a'}]);assert.deepEqual(expiry.whiteboardVotes,[{business_id:'a'}]);
  assert.equal(expiry.manualBlocked,409);assert.equal(expiry.manualForeign,404);assert.equal(expiry.manualDeleted,true);assert.equal(expiry.manualRemaining,1);assert.equal(expiry.manualReleased,true);
  console.log('PASS actual Workers/D1: automatic and manual whiteboard cleanup respect held, unheld, foreign and released restaurants');
  console.log('PASS actual Workers/D1/R2: workspace holds pause CSV/checklist expiration, isolate restaurants, and release resumes cleanup');
  console.log('PASS actual Workers/D1/R2: password/email verification, account erasure rollback, retained HR/file access, two-party ownership and isolation; no production requests or real emails');
}finally{await runtime.dispose();}
