import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createTestD1, loadServerModules } from './helpers/test-d1.mjs';

const fixture=createTestD1();
const names=['users','businesses','devices','sessions','business_users','business_trials','business_store_entitlements',
  'account_deletion_requests','account_audit_logs','platform_staff_members','platform_staff_step_up','platform_staff_audit',
  'privacy_record_holds','account_business_closures','security_rate_limits','employee_profiles','employee_onboarding_packages',
  'employee_sensitive_record_vault','employee_compliance_documents','idx_account_business_closure_open',
  'idx_account_business_closure_request','idx_account_business_closure_business_status','idx_account_business_closure_owner','account_closure_block_business_reactivation',
  'account_closure_block_trial_reactivation','account_closure_block_trial_insert'];
const schema=names.map(name=>fixture.sqlite.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name)?.sql);
fixture.close();assert.ok(schema.every(Boolean),'Use actual migrated schema');
const pepper='synthetic-closure-runtime-pepper',password='Synthetic-closure-password!';
const hash=await loadServerModules()('src/lib/server/auth.ts').hashPassword(password,{PASSWORD_PEPPER:pepper,PASSWORD_PEPPER_VERSION:'fixture'});
const require=createRequire(import.meta.url),runtimeTools=createRequire(require.resolve('wrangler/package.json'));
const {build}=runtimeTools('esbuild'),{Miniflare}=runtimeTools('miniflare'),config=JSON.parse(readFileSync('wrangler.jsonc','utf8'));
const source=`
  import { requestAccountBusinessClosure, closeAccountBusiness, deletionPlan } from './src/lib/server/accountLifecycle.ts';
  import { applyVerifiedEntitlementsToBusiness } from './src/lib/server/storeBilling.ts';
  import { convertBusinessToPaid } from './src/lib/server/trial.ts';
  import { sha256Hex } from './src/lib/server/auth.ts';
  const form=fields=>{const f=new FormData();for(const [k,v] of Object.entries(fields))f.set(k,String(v));return f;};
  let ready=false;
  export default {async fetch(request,bindings){
    const db=bindings.DB,now=Math.floor(Date.now()/1000),path=new URL(request.url).pathname;
    const env={...bindings,PASSWORD_PEPPER:${JSON.stringify(pepper)},PASSWORD_PEPPER_VERSION:'fixture'};
    const locals=(user,target=db)=>({DB:target,env,userId:user,sessionId:user+'-session',businessId:'a',businessRole:'owner',userRole:'user'});
    if(!ready){
      await db.batch(${JSON.stringify(schema)}.map(sql=>db.prepare(sql)));
      for(const id of ['a','b'])await db.prepare('INSERT INTO businesses(id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,'Restaurant '+id,id,now,now).run();
      for(const id of ['owner','operator','employee','foreign']){
        await db.prepare('INSERT INTO users(id,email,email_normalized,password_hash,created_at,updated_at) VALUES(?,?,?,?,?,?)')
          .bind(id,id+'@example.invalid',id+'@example.invalid',${JSON.stringify(hash)},now,now).run();
        await db.prepare('INSERT INTO sessions(id,user_id,session_token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)')
          .bind(id+'-session',id,'synthetic-'+id,now,now,now+3600).run();
      }
      for(const [business,user,role] of [['a','owner','owner'],['a','employee','staff'],['b','foreign','owner']])
        await db.prepare('INSERT INTO business_users(business_id,user_id,role,created_at,updated_at) VALUES(?,?,?,?,?)').bind(business,user,role,now,now).run();
      await db.prepare("INSERT INTO platform_staff_members(user_id,staff_role,created_at,updated_at) VALUES('operator','owner',?,?)").bind(now,now).run();
      await db.prepare("INSERT INTO platform_staff_step_up(session_id,user_id,membership_revision,verified_at,email_verified_at) VALUES('operator-session','operator',1,?,?)").bind(now,now).run();
      await db.prepare("INSERT INTO employee_profiles(business_id,user_id,real_name) VALUES('a','employee','Synthetic retained record')").run();
      await db.prepare("INSERT INTO business_trials(business_id,owner_user_id,status,trial_started_at,trial_ends_at,created_at,updated_at) VALUES('a','owner','active',?,?,?,?)").bind(now,now,now,now).run();
      await db.prepare("INSERT INTO business_store_entitlements(id,business_id,owner_user_id,store,product_id,entitlement_key,plan_tier,status,expires_at,created_at,updated_at) VALUES('ent','a','owner','google_play','fixture','fixture','growth','active',?,?,?)").bind(now+3600,now,now).run();
      await db.prepare("INSERT INTO business_trials(business_id,owner_user_id,status,trial_started_at,trial_ends_at,created_at,updated_at) VALUES('b','foreign','canceled',?,?,?,?)").bind(now,now,now,now).run();
      await db.prepare("INSERT INTO business_store_entitlements(id,business_id,owner_user_id,store,product_id,entitlement_key,plan_tier,status,expires_at,created_at,updated_at) VALUES('ent-b','b','foreign','google_play','fixture','fixture','growth','active',?,?,?)").bind(now+3600,now,now).run();
      await db.prepare("UPDATE businesses SET status='canceled' WHERE id='b'").run();
      const proof=await db.prepare("SELECT json_array(id,email,email_normalized,password_hash,display_name,COALESCE(is_active,1),updated_at,deleted_at) AS proof FROM users WHERE id='owner'").first();
      await db.prepare("INSERT INTO account_deletion_requests(id,email,request_scope,status,requester_user_id,verified_user_id,verified_account_proof,identity_verified_at,created_at,updated_at) VALUES('request','owner@example.invalid','user','in_review','owner','owner',?,?,?,?)")
        .bind(await sha256Hex(proof.proof),now,now,now).run();
      ready=true;
    }
    try{
      if(path==='/request'){
        await requestAccountBusinessClosure(locals('owner'),request,form({request_id:'request',business_id:'a',business_name:'Restaurant a',confirm:'CLOSE',understand:'yes',password:${JSON.stringify(password)}}));
        return Response.json({ok:true});
      }
      if(path==='/close'||path==='/close-race'||path==='/close-no-handoff'){
        const c=await db.prepare("SELECT id FROM account_business_closures WHERE status='requested'").first();
        const r=await db.prepare("SELECT review_revision FROM account_deletion_requests WHERE id='request'").first();
        const race=path==='/close-race'?{prepare:db.prepare.bind(db),async batch(statements){
          await db.prepare("INSERT INTO privacy_record_holds(id,scope,business_id,reason_code,created_at,created_by) VALUES('late','workspace','a','legal',?,'operator')").bind(now).run();
          return db.batch(statements);
        }}:db;
        await closeAccountBusiness(locals('operator',race),'request',form({closure_id:c.id,review_revision:r.review_revision,records_ready:path==='/close-no-handoff'?'no':'yes',confirm:'CLOSE'}));
        return Response.json({ok:true});
      }
      if(path==='/release'){await db.prepare("UPDATE privacy_record_holds SET released_at=? WHERE id='late'").bind(now).run();return Response.json({ok:true});}
      if(path==='/refresh')return Response.json(await applyVerifiedEntitlementsToBusiness(db,'a'));
      if(path==='/normal-refresh')return Response.json(await applyVerifiedEntitlementsToBusiness(db,'b'));
      if(path==='/convert-closed')return Response.json({converted:await convertBusinessToPaid(db,{businessId:'a',ownerUserId:'owner',planTier:'growth',addOnTempMonitoring:false})});
      if(path==='/convert-normal')return Response.json({converted:await convertBusinessToPaid(db,{businessId:'b',ownerUserId:'foreign',planTier:'starter',addOnTempMonitoring:false})});
      if(path==='/direct-reactivation'){await db.prepare("UPDATE businesses SET status='active' WHERE id='a'").run();return Response.json({ok:true});}
      const row=await db.prepare("SELECT * FROM account_deletion_requests WHERE id='request'").first();
      const a=await db.prepare("SELECT status FROM businesses WHERE id='a'").first();
      const b=await db.prepare("SELECT status FROM businesses WHERE id='b'").first();
      const trial=await db.prepare("SELECT status FROM business_trials WHERE business_id='a'").first();
      const closure=await db.prepare("SELECT status FROM account_business_closures WHERE business_id='a'").first();
      const record=await db.prepare("SELECT real_name FROM employee_profiles WHERE business_id='a' AND user_id='employee'").first();
      return Response.json({a:a.status,b:b.status,trial:trial.status,closure:closure?.status??null,record:record.real_name,canFulfill:(await deletionPlan(db,row)).canFulfill});
    }catch(e){return Response.json({error:'synthetic action denied'}, {status:e.status||500});}
  }};
`;
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),sourcefile:'account-closure-runtime.ts',contents:source},bundle:true,
  format:'esm',platform:'neutral',target:'es2022',write:false,conditions:['workerd','node','production'],
  external:['cloudflare:workers','node:crypto'],plugins:[{name:'fixture',setup(build){
    build.onResolve({filter:/^\$app\/env$/},()=>({path:'env',namespace:'fixture'}));
    build.onResolve({filter:/^@sveltejs\/kit$/},()=>({path:'kit',namespace:'fixture'}));
    build.onResolve({filter:/^#lib\/server\/email\.ts$/},()=>({path:'email',namespace:'fixture'}));
    build.onLoad({filter:/.*/,namespace:'fixture'},({path})=>({contents:path==='env'
      ? 'export const dev=false;export const building=false;export const browser=false;'
      : path==='email' ? 'export async function sendLifecycleEmail(){throw Error("No external mail allowed")} export function getAppBaseUrl(){throw Error("No external mail allowed")} export function renderCriminiEmail(){throw Error("No external mail allowed")} export async function sendTransactionalEmail(){throw Error("No external mail allowed")}'
      : 'export const error=(status,message)=>{throw Object.assign(new Error(message),{status})};export const fail=(status,data)=>({status,data});export const json=(body,init)=>Response.json(body,init);'}));
  }}]});
const runtime=new Miniflare({host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{
  config:{name:'account-closure-runtime',compatibilityDate:config.compatibility_date,compatibilityFlags:config.compatibility_flags,
    env:{DB:{type:'d1',id:'isolated-account-closure'}},manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:outputFiles[0].text}}}},
  dev:{outboundService:{type:'fetcher',handler:()=>{throw Error('No external requests allowed');}}}
}]});
const action=path=>runtime.dispatchFetch('https://fixture.invalid'+path,{method:'POST'});
try{
  assert.equal((await (await action('/normal-refresh')).json()).applied,true);
  assert.equal((await (await action('/convert-normal')).json()).converted,true);
  assert.equal((await action('/request')).status,200);
  assert.equal((await action('/close-no-handoff')).status,400);
  assert.equal((await action('/close-race')).status,409);
  let state=await (await action('/state')).json();assert.equal(state.a,'active');assert.equal(state.closure,'requested');
  assert.equal((await action('/release')).status,200);assert.equal((await action('/close')).status,200);
  state=await (await action('/state')).json();assert.deepEqual(state,{a:'canceled',b:'active',trial:'canceled',closure:'closed',record:'Synthetic retained record',canFulfill:true});
  assert.equal((await (await action('/refresh')).json()).applied,false);
  assert.equal((await (await action('/convert-closed')).json()).converted,false);
  assert.equal((await action('/direct-reactivation')).status,500);
  state=await (await action('/state')).json();assert.equal(state.a,'canceled');assert.equal(state.b,'active');
  console.log('PASS isolated Workers/D1: consent, handoff, late hold, retained record, tenant isolation and billing reactivation guards');
}finally{await runtime.dispose();}