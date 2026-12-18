import assert from 'node:assert/strict';
import { createTestD1, loadServerModules, formRequest } from './helpers/test-d1.mjs';

const now = Math.floor(Date.now()/1000), origin='https://criminiops.com', password='Synthetic-lifecycle-password!';
const envBase={PASSWORD_PEPPER:'synthetic-lifecycle-pepper-not-a-real-secret',PASSWORD_PEPPER_VERSION:'fixture'};
const auth=loadServerModules()('src/lib/server/auth.ts'), hash=await auth.hashPassword(password,envBase);
let failures=0;
function fixture() {
  const t=createTestD1(), mail=[],delivery={sent:true,throws:false};
  const insert=(table,row)=>{const keys=Object.keys(row);t.sqlite.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(()=>'?')})`).run(...Object.values(row));};
  for(const id of ['a','b']) insert('businesses',{id,name:'Restaurant '+id,slug:id,created_at:now,updated_at:now});
  for(const id of ['operator','owner','employee','incoming','foreign']) {
    insert('users',{id,email:id+'@example.invalid',email_normalized:id+'@example.invalid',password_hash:hash,display_name:id,created_at:now,updated_at:now});
    insert('sessions',{id:id+'-session',user_id:id,session_token_hash:'synthetic-'+id,created_at:now,last_seen_at:now,expires_at:now+3600});
  }
  for(const [business,user,role] of [['a','owner','owner'],['a','employee','staff'],['a','incoming','staff'],['b','owner','owner'],['b','employee','manager'],['b','foreign','owner']])
    insert('business_users',{business_id:business,user_id:user,role,permission_template:role==='owner'?'owner':role==='manager'?'general_manager':'staff',created_at:now,updated_at:now});
  insert('platform_staff_members',{user_id:'operator',staff_role:'owner',created_at:now,updated_at:now});
  insert('platform_staff_step_up',{user_id:'operator',session_id:'operator-session',membership_revision:1,verified_at:now,email_verified_at:now});
  insert('employee_profiles',{business_id:'a',user_id:'employee',real_name:'Retained Employee',phone:'5555550101'});
  insert('employee_profiles',{business_id:'b',user_id:'employee',real_name:'Other Restaurant Employee'});
  insert('employee_onboarding_packages',{id:'packet',business_id:'a',user_id:'employee',sent_at:now,updated_at:now});
  insert('employee_onboarding_items',{id:'item',package_id:'packet',business_id:'a',user_id:'employee',item_type:'document',title:'Retained form',file_url:'/api/documents/media/businesses/a/employee-onboarding/employee/original.pdf',created_at:now});
  insert('user_preferences',{user_id:'employee',dark_mode:1,updated_at:now});
  insert('devices',{id:'employee-device',user_id:'employee',created_at:now,updated_at:now});
  insert('push_notification_devices',{id:'push',business_id:'a',user_id:'employee',device_token:'SYNTHETIC-PUSH-TOKEN',token_hash:'synthetic-push',created_at:now,updated_at:now});
  const env={...envBase,DB:t.db}, locals=user=>({DB:t.db,env,userId:user,sessionId:user+'-session',businessId:'a',businessRole:user==='owner'?'owner':'staff',userRole:user==='owner'?'admin':'user'});
  const load=loadServerModules({'#lib/server/email.ts':{async sendLifecycleEmail(message){mail.push(message);if(delivery.throws)throw Error('synthetic email outage');return {sent:delivery.sent,id:'synthetic-receipt'};}}});
  const api=load('src/lib/server/accountLifecycle.ts'), transfers=load('src/lib/server/ownershipTransfers.ts');
  const form=fields=>{const value=new FormData();for(const [key,v]of Object.entries(fields))value.set(key,String(v));return value;};
  const request=()=>formRequest({},'/account-deletion');
  const seed=(user='employee',scope='user',business='a',id='request')=>insert('account_deletion_requests',{id,email:user+'@example.invalid',request_scope:scope,requester_user_id:user,requester_business_id:business,requested_business_id:scope==='workspace'?business:null,created_at:now,updated_at:now});
  const verify=async(user='employee',scope='user',id='request')=>{
    seed(user,scope,'a',id);await api.sendDeletionVerification(locals(user),id,origin);
    const code=new URL(mail.at(-1).path,origin).searchParams.get('code');
    await api.confirmDeletionRequest(locals(user),request(),form({request_id:id,code,password}));
    return t.sqlite.prepare('SELECT * FROM account_deletion_requests WHERE id=?').get(id);
  };
  const fulfill=async(row)=>api.fulfillAccountDeletion(locals('operator'),row.id,form({review_revision:row.review_revision,confirm:'DELETE'}),origin);
  const start=async()=>{await transfers.beginOwnershipTransfer(locals('owner'),request(),form({business_id:'a',email:'incoming@example.invalid',password}),origin);
    const url=new URL(mail.at(-1).path,origin);return {transfer_id:url.searchParams.get('transfer'),code:url.searchParams.get('code'),password,confirm:'ACCEPT'};};
  const preserved=()=>['businesses','employee_profiles','employee_onboarding_packages','employee_onboarding_items'].map(table=>t.sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all());
  return {...t,insert,api,transfers,locals,env,mail,delivery,load,form,request,seed,verify,fulfill,start,preserved};
}
async function check(name,run){const t=fixture();try{await run(t);console.log('PASS '+name);}catch(e){failures++;console.error('FAIL '+name,e);}finally{t.close();}}
const denied=async(run,statuses=[400,401,403,409])=>assert.rejects(run,e=>statuses.includes(e.status));

const closureForm=(overrides={})=>({request_id:'request',business_id:'a',business_name:'Restaurant a',confirm:'CLOSE',understand:'yes',password,...overrides});
const staffForm=(t,overrides={})=>({closure_id:t.sqlite.prepare("SELECT id FROM account_business_closures WHERE status='requested'").get().id,review_revision:t.sqlite.prepare("SELECT review_revision FROM account_deletion_requests WHERE id='request'").get().review_revision,records_ready:'yes',confirm:'CLOSE',...overrides});
const requestClosure=async t=>t.api.requestAccountBusinessClosure(t.locals('owner'),t.request(),t.form(closureForm()));
const close=async t=>t.api.closeAccountBusiness(t.locals('operator'),'request',t.form(staffForm(t)));
const addTrial=(t,id)=>t.insert('business_trials',{business_id:id,owner_user_id:'owner',status:'active',trial_started_at:now,trial_ends_at:now,created_at:now,updated_at:now});
const addEntitlement=(t,id)=>t.insert('business_store_entitlements',{id:'ent-'+id,business_id:id,owner_user_id:'owner',store:'google_play',product_id:'fixture-plan',entitlement_key:'fixture',plan_tier:'growth',status:'active',expires_at:now+3600,created_at:now,updated_at:now});

await check('actual owner and Staff routes require explicit consent and record handoff',async t=>{
  t.sqlite.exec("DELETE FROM business_users WHERE business_id='b' AND user_id='owner'");
  await t.verify('owner','user');const ownerPage=t.load('src/routes/account-deletion/+page.server.ts');
  const url=new URL('/account-deletion?request=request',origin);
  const page=await ownerPage.load({locals:t.locals('owner'),url,setHeaders(){}});
  assert.equal(page.verification.closureBusinesses.items.length,1);assert.equal(page.verification.closureBusinesses.items[0].name,'Restaurant a');
  const send=fields=>ownerPage.actions.default({locals:t.locals('owner'),url,request:formRequest(fields,'/account-deletion?request=request'),getClientAddress:()=> '127.0.0.1'});
  assert.equal((await send({...closureForm({understand:'no'}),intent:'request_business_closure'})).status,400);
  assert.equal((await send({...closureForm(),intent:'request_business_closure'})).closureRequested,true);
  const staffPage=t.load('src/routes/staff/deletion-requests/+page.server.ts'),staffUrl=new URL('/staff/deletion-requests?request=request&/close_business',origin);
  const event=fields=>({locals:t.locals('operator'),url:staffUrl,request:formRequest(fields,staffUrl.pathname+staffUrl.search)});
  assert.equal((await staffPage.actions.close_business(event(staffForm(t,{records_ready:'no'})))).status,400);
  await assert.rejects(staffPage.actions.close_business(event(staffForm(t))),{status:303,location:'/staff/deletion-requests?request=request'});
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='a'").get().status,'canceled');
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='b'").get().status,'active');
  const row=t.sqlite.prepare("SELECT * FROM account_deletion_requests WHERE id='request'").get();
  assert.equal((await t.api.deletionPlan(t.db,row)).canFulfill,true);await t.fulfill(row);
  assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='foreign'").get().is_active,1);
});
await check('owner cannot close a foreign restaurant or one with another active owner',async t=>{
  await t.verify('owner','user');
  t.sqlite.exec("DELETE FROM business_users WHERE business_id='b' AND user_id='owner'");
  await denied(()=>t.api.requestAccountBusinessClosure(t.locals('owner'),t.request(),t.form(closureForm({business_id:'b',business_name:'Restaurant b'}))),[409]);
  t.sqlite.exec("UPDATE business_users SET role='owner' WHERE business_id='a' AND user_id='incoming'");
  await denied(()=>requestClosure(t),[409]);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM account_business_closures').get().n,0);
});
await check('withdrawal, stale revisions and changed names stop closure without removing records',async t=>{
  await t.verify('owner','user');await requestClosure(t);const form=staffForm(t),before=t.preserved();
  t.sqlite.exec("UPDATE businesses SET name='Changed' WHERE id='a'");
  await denied(()=>t.api.closeAccountBusiness(t.locals('operator'),'request',t.form(form)),[409]);
  t.sqlite.exec("UPDATE businesses SET name='Restaurant a' WHERE id='a'");
  await t.api.withdrawAccountBusinessClosure(t.locals('owner'),t.form({request_id:'request',closure_id:form.closure_id}));
  await denied(()=>t.api.closeAccountBusiness(t.locals('operator'),'request',t.form(form)),[409]);
  assert.deepEqual(t.preserved(),before);assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='a'").get().status,'active');
});
await check('late legal hold and newly active co-owner each prevent closure at commit',async t=>{
  await t.verify('owner','user');await requestClosure(t);const form=staffForm(t),batch=t.db.batch;
  t.db.batch=async statements=>{t.sqlite.exec("INSERT INTO privacy_record_holds(id,scope,business_id,reason_code,created_at,created_by) VALUES('late','workspace','a','legal',1,'operator')");return batch(statements);};
  await denied(()=>t.api.closeAccountBusiness(t.locals('operator'),'request',t.form(form)),[409]);
  t.db.batch=batch;t.sqlite.exec("UPDATE privacy_record_holds SET released_at=unixepoch() WHERE id='late';UPDATE business_users SET role='owner' WHERE business_id='a' AND user_id='incoming'");
  await denied(()=>t.api.closeAccountBusiness(t.locals('operator'),'request',t.form(form)),[409]);
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='a'").get().status,'active');
});
await check('revoked Staff proof and late write failure leave closure and restaurant unchanged',async t=>{
  await t.verify('owner','user');await requestClosure(t);const form=staffForm(t),batch=t.db.batch;
  t.db.batch=async statements=>{t.sqlite.exec("UPDATE platform_staff_step_up SET verified_at=1,email_verified_at=1");return batch(statements);};
  await denied(()=>t.api.closeAccountBusiness(t.locals('operator'),'request',t.form(form)),[409]);
  t.db.batch=batch;t.sqlite.exec("UPDATE platform_staff_step_up SET verified_at=unixepoch(),email_verified_at=unixepoch();CREATE TRIGGER fixture_close_fail BEFORE UPDATE OF status ON account_business_closures WHEN NEW.status='closed' BEGIN SELECT RAISE(ABORT,'fixture');END");
  await denied(()=>t.api.closeAccountBusiness(t.locals('operator'),'request',t.form(form)),[503]);
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='a'").get().status,'active');
  assert.equal(t.sqlite.prepare("SELECT status FROM account_business_closures").get().status,'requested');
});
await check('closed restaurant resists store refresh and direct reactivation without affecting another restaurant',async t=>{
  addTrial(t,'a');addEntitlement(t,'a');await t.verify('owner','user');await requestClosure(t);await close(t);
  const billing=t.load('src/lib/server/storeBilling.ts');
  assert.equal((await billing.applyVerifiedEntitlementsToBusiness(t.db,'a')).applied,false);
  assert.equal(t.sqlite.prepare("SELECT status FROM business_trials WHERE business_id='a'").get().status,'canceled');
  assert.throws(()=>t.sqlite.exec("UPDATE businesses SET status='active' WHERE id='a'"),/Closed restaurant/);
  assert.throws(()=>t.sqlite.exec("UPDATE business_trials SET status='active' WHERE business_id='a'"),/Closed restaurant/);
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='b'").get().status,'active');
});
await check('ordinary canceled restaurant can still reactivate through its existing entitlement',async t=>{
  addTrial(t,'a');addEntitlement(t,'a');t.sqlite.exec("UPDATE businesses SET status='canceled' WHERE id='a';UPDATE business_trials SET status='canceled' WHERE business_id='a'");
  assert.equal((await t.load('src/lib/server/storeBilling.ts').applyVerifiedEntitlementsToBusiness(t.db,'a')).applied,true);
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='a'").get().status,'active');
  assert.equal(t.sqlite.prepare("SELECT status FROM business_trials WHERE business_id='a'").get().status,'active');
});
await check('inactive owner membership no longer blocks account deletion, while other restaurant records remain',async t=>{
  t.sqlite.exec("UPDATE business_users SET role='manager' WHERE business_id='a' AND user_id='owner';UPDATE business_users SET is_active=0 WHERE business_id='b' AND user_id='owner'");
  const before=t.preserved(),row=await t.verify('owner','user');
  assert.equal((await t.api.deletionPlan(t.db,row)).canFulfill,true);await t.fulfill(row);assert.deepEqual(t.preserved(),before);
});
await check('closing one owned restaurant does not bypass ownership of another',async t=>{
  await t.verify('owner','user');await requestClosure(t);await close(t);
  const row=t.sqlite.prepare("SELECT * FROM account_deletion_requests WHERE id='request'").get();
  assert.equal((await t.api.deletionPlan(t.db,row)).canFulfill,false);await denied(()=>t.fulfill(row),[409]);
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='b'").get().status,'active');
  assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='owner'").get().is_active,1);
});
await check('a shared employee continues to resolve only the other active restaurant after closure',async t=>{
  await t.verify('owner','user');await requestClosure(t);await close(t);
  const context=await t.load('src/lib/server/business.ts').getUserBusinessContext(t.db,'employee','a');
  assert.equal(context.businessId,'b');
});
await check('owner session revocation immediately before request prevents consent',async t=>{
  await t.verify('owner','user');const batch=t.db.batch;
  t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return batch(statements);};
  await denied(()=>requestClosure(t),[409]);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM account_business_closures').get().n,0);
});
await check('withdrawn closure can be explicitly requested again',async t=>{
  await t.verify('owner','user');await requestClosure(t);const id=staffForm(t).closure_id;
  await t.api.withdrawAccountBusinessClosure(t.locals('owner'),t.form({request_id:'request',closure_id:id}));
  await requestClosure(t);assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_business_closures WHERE status='requested'").get().n,1);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_business_closures WHERE status='withdrawn'").get().n,1);
});
await check('local conversion cannot reopen a closed restaurant even with no trial row',async t=>{
  await t.verify('owner','user');await requestClosure(t);await close(t);
  const trial=t.load('src/lib/server/trial.ts');
  assert.equal(await trial.convertBusinessToPaid(t.db,{businessId:'a',ownerUserId:'owner',planTier:'growth',addOnTempMonitoring:false}),false);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM business_trials WHERE business_id='a'").get().n,0);
  assert.throws(()=>t.sqlite.exec("INSERT INTO business_trials(business_id,status,trial_started_at,trial_ends_at,created_at,updated_at) VALUES('a','active',1,1,1,1)"),/Closed restaurant/);
});
await check('local conversion still works for ordinary existing and missing trial rows',async t=>{
  addTrial(t,'a');const trial=t.load('src/lib/server/trial.ts');
  assert.equal(await trial.convertBusinessToPaid(t.db,{businessId:'a',ownerUserId:'owner',planTier:'growth',addOnTempMonitoring:false}),true);
  assert.equal(t.sqlite.prepare("SELECT plan_tier FROM businesses WHERE id='a'").get().plan_tier,'growth');
  assert.equal(await trial.convertBusinessToPaid(t.db,{businessId:'b',ownerUserId:'foreign',planTier:'starter',addOnTempMonitoring:false}),true);
  assert.equal(t.sqlite.prepare("SELECT status FROM business_trials WHERE business_id='b'").get().status,'active');
});
await check('closure lookups use the business and status index',async t=>{
  const plan=t.sqlite.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM account_business_closures WHERE business_id=? AND status='closed'").all('a');
  assert.ok(plan.some(row=>row.detail.includes('idx_account_business_closure_business_status')));
});
await check('retiring an inactive owner does not close or alter that restaurant',async t=>{
  t.sqlite.exec("UPDATE business_users SET role='manager' WHERE business_id='a' AND user_id='owner';UPDATE business_users SET is_active=0 WHERE business_id='b' AND user_id='owner';UPDATE business_users SET role='staff' WHERE business_id='b' AND user_id='foreign'");
  const row=await t.verify('owner','user'),before=t.preserved();assert.equal((await t.api.deletionPlan(t.db,row)).canFulfill,true);
  await t.fulfill(row);assert.deepEqual(t.preserved(),before);assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='b'").get().status,'active');
});
await check('owner and Staff closure lists paginate without losing or duplicating restaurants',async t=>{
  await t.verify('owner','user');
  for(let i=0;i<56;i++){
    const id='page-'+String(i).padStart(3,'0');
    t.insert('businesses',{id,name:id,slug:id,created_at:now,updated_at:now});
    t.insert('business_users',{business_id:id,user_id:'owner',role:'owner',created_at:now,updated_at:now});
    t.insert('account_business_closures',{id:'closure-'+String(i).padStart(3,'0'),request_id:'request',business_id:id,owner_user_id:'owner',business_name:id,status:'requested',requested_at:now,updated_at:now});
  }
  const first=await t.api.listOwnedClosureBusinesses(t.db,'request','owner'),second=await t.api.listOwnedClosureBusinesses(t.db,'request','owner',first.next);
  assert.equal(first.items.length,50);assert.equal(second.items.length,8);
  assert.equal(new Set([...first.items,...second.items].map(x=>x.id)).size,58);assert.equal(second.next,null);
  const c1=await t.api.listAccountClosures(t.db,'request','owner'),c2=await t.api.listAccountClosures(t.db,'request','owner',c1.next);
  assert.equal(c1.items.length,50);assert.equal(c2.items.length,6);assert.equal(new Set([...c1.items,...c2.items].map(x=>x.id)).size,56);
  const links=t.load('src/lib/lifecycleLinks.ts');
  assert.equal(links.lifecycleReturnPath('/account-deletion?request=request&closure_after=page-049'),'/account-deletion?request=request&closure_after=page-049');
  assert.equal(links.lifecycleReturnPath('/ownership-transfer?closure_after=page-049'),null);
  assert.equal(links.lifecycleReturnPath('/account-deletion?closure_after=page-001&closure_after=page-002'),null);
});
await check('closing a review withdraws pending closure without closing the restaurant',async t=>{
  await t.verify('owner','user');await requestClosure(t);
  const review=t.load('src/lib/server/deletionRequests.ts'),r=t.sqlite.prepare("SELECT review_revision FROM account_deletion_requests WHERE id='request'").get();
  await denied(()=>review.reviewDeletionRequest(t.locals('operator'),'request',t.form({status:'closed',review_revision:r.review_revision-1})),[400,409]);
  assert.equal(t.sqlite.prepare('SELECT status FROM account_business_closures').get().status,'requested');
  await review.reviewDeletionRequest(t.locals('operator'),'request',t.form({status:'closed',review_revision:r.review_revision}));
  assert.equal(t.sqlite.prepare('SELECT status FROM account_business_closures').get().status,'withdrawn');
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='a'").get().status,'active');
  await t.verify('owner','user','new-request');
  await t.api.requestAccountBusinessClosure(t.locals('owner'),t.request(),t.form(closureForm({request_id:'new-request'})));
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_business_closures WHERE status='requested'").get().n,1);
});
await check('ownership transfer withdraws prior closure consent and the new owner can decide independently',async t=>{
  await t.verify('owner','user');await requestClosure(t);const offer=await t.start();
  await t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(offer),origin);
  assert.equal(t.sqlite.prepare('SELECT status FROM account_business_closures').get().status,'withdrawn');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='account_business_closure_withdrawn'").get().n,1);
  await t.verify('incoming','user','incoming-request');
  await t.api.requestAccountBusinessClosure(t.locals('incoming'),t.request(),t.form(closureForm({request_id:'incoming-request'})));
  assert.equal(t.sqlite.prepare("SELECT owner_user_id FROM account_business_closures WHERE status='requested'").get().owner_user_id,'incoming');
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='a'").get().status,'active');
});
await check('account fulfillment withdraws an obsolete pending closure without closing the restaurant',async t=>{
  await t.verify('owner','user');await requestClosure(t);
  t.sqlite.exec("UPDATE business_users SET role='manager' WHERE user_id='owner'");
  const row=t.sqlite.prepare("SELECT * FROM account_deletion_requests WHERE id='request'").get();
  assert.equal((await t.api.deletionPlan(t.db,row)).canFulfill,true);await t.fulfill(row);
  assert.equal(t.sqlite.prepare('SELECT status FROM account_business_closures').get().status,'withdrawn');
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='a'").get().status,'active');
});
await check('another user cannot withdraw an owner closure request',async t=>{
  await t.verify('owner','user');await requestClosure(t);const id=staffForm(t).closure_id;
  await denied(()=>t.api.withdrawAccountBusinessClosure(t.locals('incoming'),t.form({request_id:'request',closure_id:id})),[409]);
  assert.equal(t.sqlite.prepare('SELECT status FROM account_business_closures').get().status,'requested');
});
await check('withdrawal immediately before Staff commit prevents closure',async t=>{
  await t.verify('owner','user');await requestClosure(t);const form=staffForm(t),batch=t.db.batch;
  t.db.batch=async statements=>{t.sqlite.exec("UPDATE account_business_closures SET status='withdrawn' WHERE id='"+form.closure_id+"'");return batch(statements);};
  await denied(()=>t.api.closeAccountBusiness(t.locals('operator'),'request',t.form(form)),[409]);
  assert.equal(t.sqlite.prepare("SELECT status FROM businesses WHERE id='a'").get().status,'active');
});
if(failures)process.exitCode=1;else console.log('Account closure behavior checks passed; synthetic records and mocked email only.');