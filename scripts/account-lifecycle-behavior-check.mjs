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

await check('verification requires the matching signed-in account, live session and current password',async t=>{
  t.seed();await denied(()=>t.api.sendDeletionVerification(t.locals('incoming'),'request',origin));
  await t.api.sendDeletionVerification(t.locals('employee'),'request',origin);const code=new URL(t.mail.at(-1).path,origin).searchParams.get('code');
  await denied(()=>t.api.confirmDeletionRequest(t.locals('incoming'),t.request(),t.form({request_id:'request',code,password})));
  await denied(()=>t.api.confirmDeletionRequest(t.locals('employee'),t.request(),t.form({request_id:'request',code,password:'wrong'})));
  assert.equal(t.sqlite.prepare('SELECT identity_verified_at FROM account_deletion_requests').get().identity_verified_at,null);
});
await check('verification is purpose-bound, expires, is single-use and does not erase records',async t=>{
  const before=t.preserved(),row=await t.verify();assert.ok(row.identity_verified_at);assert.equal(row.verification_token_hash,null);
  assert.deepEqual(t.preserved(),before);assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='employee'").get().is_active,1);
  const code=new URL(t.mail[0].path,origin).searchParams.get('code');
  await denied(()=>t.api.confirmDeletionRequest(t.locals('employee'),t.request(),t.form({request_id:'request',code,password})));
});
await check('restaurant requests verify actual owner authority rather than a supplied restaurant name',async t=>{
  t.seed('employee','workspace');await denied(()=>t.api.sendDeletionVerification(t.locals('employee'),'request',origin));
  t.sqlite.exec("UPDATE account_deletion_requests SET requester_user_id='owner',email='owner@example.invalid',requested_business_id='b'");
  await t.api.sendDeletionVerification(t.locals('owner'),'request',origin);
  t.sqlite.exec("UPDATE business_users SET role='staff' WHERE business_id='b' AND user_id='owner'");
  const code=new URL(t.mail.at(-1).path,origin).searchParams.get('code');
  await denied(()=>t.api.confirmDeletionRequest(t.locals('owner'),t.request(),t.form({request_id:'request',code,password})));
});
await check('account erasure removes credentials and device data but preserves both restaurants and their HR originals',async t=>{
  const before=t.preserved(),row=await t.verify();await t.fulfill(row);const user=t.sqlite.prepare("SELECT * FROM users WHERE id='employee'").get();
  assert.equal(user.password_hash,null);assert.equal(user.is_active,0);assert.equal(user.display_name,'');assert.ok(user.deleted_at);
  assert.equal(user.email,'');assert.match(user.email_normalized,/^deleted:/);assert.deepEqual(t.preserved(),before);
  for(const table of ['sessions','devices','user_preferences','push_notification_devices'])assert.equal(t.sqlite.prepare(`SELECT COUNT(*) n FROM ${table} WHERE user_id='employee'`).get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM business_users WHERE user_id='employee' AND is_active=1").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='foreign'").get().is_active,1);
  assert.deepEqual(t.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(t.sqlite.prepare('SELECT notice_status FROM account_deletion_requests').get().notice_status,'accepted');
});
await check('retired identities cannot be reactivated or have credentials restored',async t=>{
  await t.fulfill(await t.verify());
  for(const sql of ["is_active=1","password_hash='new'","email='employee@example.invalid'","email_normalized='employee@example.invalid'","deleted_at=NULL","display_name='Restored'"])
    assert.throws(()=>t.sqlite.exec(`UPDATE users SET ${sql} WHERE id='employee'`),/Retired account/);
  await denied(()=>t.api.lifecycleActor(t.locals('employee')));
});
await check('fresh Staff OTP, verification, retained-owner and Staff protections block unsafe fulfillment',async t=>{
  const row=await t.verify();await denied(()=>t.api.fulfillAccountDeletion(t.locals('owner'),'request',t.form({review_revision:row.review_revision,confirm:'DELETE'}),origin));
  t.sqlite.exec("UPDATE platform_staff_step_up SET verified_at=verified_at-901,email_verified_at=email_verified_at-901");await denied(()=>t.fulfill(row));
  t.sqlite.exec(`UPDATE platform_staff_step_up SET verified_at=${now},email_verified_at=${now};UPDATE business_users SET role='owner' WHERE user_id='employee' AND business_id='a'`);
  await denied(()=>t.fulfill(row));assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='employee'").get().is_active,1);
});
await check('holds block every request for that account and require scoped revision-checked release',async t=>{
  let row=await t.verify();await t.api.changeDeletionHold(t.locals('operator'),'request',t.form({review_revision:row.review_revision,reason_code:'legal'}));
  row=t.sqlite.prepare('SELECT * FROM account_deletion_requests').get();await denied(()=>t.fulfill(row));
  const hold=t.sqlite.prepare('SELECT * FROM privacy_record_holds').get();
  await denied(()=>t.api.changeDeletionHold(t.locals('operator'),'request',t.form({review_revision:row.review_revision,hold_id:hold.id,hold_revision:99})));
  await t.api.changeDeletionHold(t.locals('operator'),'request',t.form({review_revision:row.review_revision,hold_id:hold.id,hold_revision:hold.revision}));
  row=t.sqlite.prepare('SELECT * FROM account_deletion_requests').get();await t.fulfill(row);assert.ok(t.sqlite.prepare('SELECT released_at FROM privacy_record_holds').get().released_at);
});
await check('a hold in another associated restaurant blocks global deletion, including inactive membership',async t=>{
  const row=await t.verify(),before=t.preserved();
  t.sqlite.exec("UPDATE business_users SET is_active=0 WHERE business_id='b' AND user_id='employee'");
  t.insert('privacy_record_holds',{id:'other-hold',scope:'workspace',business_id:'b',reason_code:'legal',created_at:now,created_by:'operator'});
  const plan=await t.api.deletionPlan(t.db,row);assert.equal(plan.canFulfill,false);assert.ok(plan.holds.some(hold=>hold.id==='other-hold'));
  await denied(()=>t.fulfill(row));assert.deepEqual(t.preserved(),before);
  assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='employee'").get().is_active,1);
  t.sqlite.exec("UPDATE privacy_record_holds SET released_at=unixepoch() WHERE id='other-hold'");
  assert.equal((await t.api.deletionPlan(t.db,row)).canFulfill,true);await t.fulfill(row);
});
await check('retained HR records associate a hold even without a remaining membership',async t=>{
  const row=await t.verify();t.sqlite.exec("DELETE FROM business_users WHERE business_id='b' AND user_id='employee'");
  t.insert('privacy_record_holds',{id:'records-hold',scope:'workspace',business_id:'b',reason_code:'legal',created_at:now,created_by:'operator'});
  assert.equal((await t.api.deletionPlan(t.db,row)).canFulfill,false);await denied(()=>t.fulfill(row));
  assert.equal(t.sqlite.prepare("SELECT real_name FROM employee_profiles WHERE business_id='b' AND user_id='employee'").get().real_name,'Other Restaurant Employee');
});
await check('a directly uploaded HR record associates its restaurant hold without membership or profile',async t=>{
  const row=await t.verify();t.sqlite.exec("DELETE FROM business_users WHERE business_id='b' AND user_id='employee';DELETE FROM employee_profiles WHERE business_id='b' AND user_id='employee'");
  t.insert('employee_compliance_documents',{id:'direct-i9',business_id:'b',user_id:'employee',document_type:'i9_direct',status:'stored',created_at:now,updated_at:now});
  t.insert('privacy_record_holds',{id:'document-hold',scope:'workspace',business_id:'b',reason_code:'legal',created_at:now,created_by:'operator'});
  assert.equal((await t.api.deletionPlan(t.db,row)).canFulfill,false);await denied(()=>t.fulfill(row));
  assert.ok(t.sqlite.prepare("SELECT id FROM employee_compliance_documents WHERE id='direct-i9'").get());
});
await check('a hold for an unrelated restaurant does not block global deletion',async t=>{
  const row=await t.verify();t.insert('businesses',{id:'unrelated',name:'Unrelated',slug:'unrelated',created_at:now,updated_at:now});
  t.insert('privacy_record_holds',{id:'unrelated-hold',scope:'workspace',business_id:'unrelated',reason_code:'legal',created_at:now,created_by:'operator'});
  assert.equal((await t.api.deletionPlan(t.db,row)).canFulfill,true);await t.fulfill(row);
});
await check('a restaurant hold created after deletion review wins at the atomic commit',async t=>{
  const row=await t.verify(),before=t.preserved(),batch=t.db.batch;
  t.db.batch=async statements=>{t.sqlite.exec("INSERT INTO privacy_record_holds(id,scope,business_id,reason_code,created_at,created_by) VALUES('late-workspace','workspace','b','legal',1,'operator')");return batch(statements);};
  await denied(()=>t.fulfill(row));assert.deepEqual(t.preserved(),before);
  assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='employee'").get().is_active,1);
});
await check('workspace deletion stays blocked with no retention policy and does not touch D1 or R2 records',async t=>{
  const row=await t.verify('owner','workspace'),before=t.preserved();const plan=await t.api.deletionPlan(t.db,row);assert.equal(plan.canFulfill,false);
  await denied(()=>t.fulfill(row));assert.deepEqual(t.preserved(),before);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM businesses').get().n,2);
});
await check('late deletion failure rolls back erasure, memberships and receipt together',async t=>{
  const row=await t.verify(),before=t.preserved();t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE UPDATE OF fulfilled_at ON account_deletion_requests WHEN NEW.fulfilled_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
  await denied(()=>t.fulfill(row),[503]);assert.deepEqual(t.preserved(),before);assert.equal(t.sqlite.prepare("SELECT email FROM users WHERE id='employee'").get().email,'employee@example.invalid');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM platform_staff_audit WHERE action='account_deletion_fulfilled'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id='employee'").get().n,1);
});
await check('lost commit responses and retries do not erase twice or send duplicate completion notices',async t=>{
  const row=await t.verify(),batch=t.db.batch;t.db.batch=async statements=>{const result=await batch(statements);if(statements.length>10)throw Error('lost response');return result;};
  await t.fulfill(row);await t.fulfill(row);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM platform_staff_audit WHERE action='account_deletion_fulfilled'").get().n,1);
  assert.equal(t.mail.filter(m=>m.kind==='deletion_complete').length,1);
});
await check('permission, account and hold races are rechecked at the erasure commit',async t=>{
  const row=await t.verify(),batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("INSERT INTO privacy_record_holds(id,scope,user_id,reason_code,created_at,created_by) VALUES('late','user','employee','legal',1,'operator')");return batch(statements);};
  await denied(()=>t.fulfill(row));assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='employee'").get().is_active,1);
});
await check('only the current owner can request transfer to an existing active same-restaurant member',async t=>{
  for(const [user,email]of [['employee','incoming@example.invalid'],['owner','foreign@example.invalid'],['owner','owner@example.invalid']])
    await denied(()=>t.transfers.beginOwnershipTransfer(t.locals(user),t.request(),t.form({business_id:'a',email,password}),origin));
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM business_ownership_transfers').get().n,0);
});
await check('two-party acceptance changes only the selected restaurant and preserves billing identities',async t=>{
  const form=await t.start();assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='incoming'").get().role,'staff');
  await t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(form),origin);
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='incoming'").get().role,'owner');
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='owner'").get().role,'manager');
  assert.equal(t.sqlite.prepare("SELECT permission_template FROM business_users WHERE business_id='a' AND user_id='owner'").get().permission_template,'general_manager');
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='b' AND user_id='owner'").get().role,'owner');
  await denied(()=>t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(form),origin));
});
await check('transfer links deny wrong identities, changed credentials, revoked membership and replay',async t=>{
  const form=await t.start();await denied(()=>t.transfers.acceptOwnershipTransfer(t.locals('foreign'),t.request(),t.form(form),origin));
  t.sqlite.exec("UPDATE users SET password_hash='changed' WHERE id='owner'");
  await denied(()=>t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(form),origin));
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='owner'").get().role,'owner');
});
await check('late transfer failure leaves both roles and transfer pending',async t=>{
  const form=await t.start();t.sqlite.exec("CREATE TRIGGER fixture_transfer_failure BEFORE UPDATE OF status ON business_ownership_transfers WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
  await denied(()=>t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(form),origin),[503]);
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='owner'").get().role,'owner');
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='incoming'").get().role,'staff');
});
await check('owner cancellation invalidates the link without changing either restaurant',async t=>{
  const form=await t.start(),row=t.sqlite.prepare('SELECT * FROM business_ownership_transfers').get();
  await t.transfers.cancelOwnershipTransfer(t.locals('owner'),t.form({transfer_id:row.id,revision:row.revision}));
  await denied(()=>t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(form),origin));
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='owner'").get().role,'owner');
});
await check('only exact lifecycle paths and known bounded query fields can override post-login navigation',async t=>{
  const links=t.load('src/lib/lifecycleLinks.ts'),code='a'.repeat(64);
  assert.equal(links.lifecycleReturnPath('/account-deletion?request=request&code='+code),'/account-deletion?request=request&code='+code);
  assert.equal(links.lifecycleReturnPath('/ownership-transfer?business=a'),'/ownership-transfer?business=a');
  for(const value of ['https://evil.example/account-deletion','//evil.example/ownership-transfer','/app','/staff','/ownership-transfer?redirect=https://evil.example','/account-deletion?request=a&request=b','/ownership-transfer?code=short','/ownership-transfer#fragment'])assert.equal(links.lifecycleReturnPath(value),null);
  const target='/ownership-transfer?transfer=transfer&code='+code;
  const url=new URL('/login?lifecycle='+encodeURIComponent(target),origin);
  assert.equal(links.lifecycleLoginQuery(url),'&lifecycle='+encodeURIComponent(target));
  for(const prefix of ['staff=1&','invite=ADDITIONAL-INVITE&'])assert.equal(links.lifecycleLoginQuery(new URL('/login?'+prefix+url.searchParams.toString(),origin)),'');
  assert.equal(links.lifecycleLoginQuery(new URL('/login?lifecycle=https://evil.example',origin)),'');
});
await check('actual sign-in and account switching retain only the validated lifecycle destination',async t=>{
  const login=t.load('src/routes/login/+page.server.ts'), target='/ownership-transfer?business=a';
  const url=new URL('/login?/login&lifecycle='+encodeURIComponent(target),origin), values=new Map();
  const cookies={get:key=>values.get(key),set:(key,value)=>values.set(key,value),delete:key=>values.delete(key)};
  await assert.rejects(login.actions.login({locals:{DB:t.db,env:t.env},url,cookies,getClientAddress:()=> '127.0.0.1',
    request:formRequest({email:'incoming@example.invalid',password},url.pathname+url.search)}),{status:303,location:target});
  await assert.rejects(login.actions.not_you({locals:{DB:t.db,env:t.env},url,cookies,request:formRequest({},url.pathname+url.search)}),
    {status:303,location:'/login?switch=1&lifecycle='+encodeURIComponent(target)});
});
await check('confirmation GETs are read-only, private and expose no stored password/token proof',async t=>{
  const fields=await t.start(),route=t.load('src/routes/ownership-transfer/+page.server.ts'),headers={};
  const before=t.sqlite.prepare('SELECT * FROM account_audit_logs ORDER BY id').all();
  const result=await route.load({locals:t.locals('incoming'),url:new URL('/ownership-transfer?transfer='+fields.transfer_id+'&code='+fields.code,origin),setHeaders:value=>Object.assign(headers,value)});
  assert.equal(result.transfer.businessName,'Restaurant a');assert.equal(headers['cache-control'],'private, no-store');
  assert.equal(headers['referrer-policy'],'no-referrer');assert.equal(JSON.stringify(result).includes(hash),false);assert.equal(JSON.stringify(result).includes('authority_proof'),false);
  assert.deepEqual(t.sqlite.prepare('SELECT * FROM account_audit_logs ORDER BY id').all(),before);
  const anonymous=await route.load({locals:{DB:t.db},url:new URL('/ownership-transfer?transfer='+fields.transfer_id+'&code='+fields.code,origin),setHeaders(){}});
  assert.equal(anonymous.signedIn,false);assert.equal(anonymous.transfer,null);assert.deepEqual(anonymous.businesses,[]);
});
await check('the actual ownership page action redirects to an authorized stable receipt after acceptance',async t=>{
  const fields=await t.start(),route=t.load('src/routes/ownership-transfer/+page.server.ts');let location;
  await assert.rejects(route.actions.default({locals:t.locals('incoming'),url:new URL('/ownership-transfer?transfer='+fields.transfer_id+'&code='+fields.code,origin),
    request:formRequest({...fields,intent:'accept'},'/ownership-transfer')}),err=>{location=err.location;return err.status===303;});
  assert.equal(location,'/ownership-transfer?completed='+fields.transfer_id);
  const receipt=await route.load({locals:t.locals('incoming'),url:new URL(location,origin),setHeaders(){}});assert.equal(receipt.completed,true);
  const wrong=await route.load({locals:t.locals('foreign'),url:new URL(location,origin),setHeaders(){}});assert.equal(wrong.completed,false);
});
await check('account confirmation page keeps supplied context separate and never serializes verification hashes',async t=>{
  t.seed();await t.api.sendDeletionVerification(t.locals('employee'),'request',origin);
  const url=new URL(t.mail.at(-1).path,origin),route=t.load('src/routes/account-deletion/+page.server.ts');
  const loaded=await route.load({locals:t.locals('employee'),url,setHeaders(){}});assert.equal(loaded.verification.id,'request');
  assert.equal(JSON.stringify(loaded).includes('verification_token_hash'),false);assert.equal(JSON.stringify(loaded).includes(hash),false);
  const wrong=await route.load({locals:t.locals('incoming'),url,setHeaders(){}});assert.equal(wrong.verification,null);
  const anonymous=await route.load({locals:{DB:t.db},url,setHeaders(){}});assert.equal(anonymous.verification,null);assert.equal(anonymous.account,null);
});
await check('fulfilled Staff reviews cannot be relabeled or falsely fulfilled through the status selector',async t=>{
  const row=await t.verify();await t.fulfill(row);const review=t.load('src/lib/server/deletionRequests.ts');
  const current=t.sqlite.prepare('SELECT review_revision FROM account_deletion_requests').get();
  await denied(()=>review.reviewDeletionRequest(t.locals('operator'),'request',t.form({review_revision:current.review_revision,status:'pending'})));
  await denied(()=>review.reviewDeletionRequest(t.locals('operator'),'request',t.form({review_revision:current.review_revision,status:'fulfilled'})));
  assert.equal(t.sqlite.prepare('SELECT status FROM account_deletion_requests').get().status,'fulfilled');
});
await check('a new account may reuse a removed login email without reconnecting retained employment records',async t=>{
  await t.fulfill(await t.verify());t.insert('users',{id:'new-identity',email:'employee@example.invalid',email_normalized:'employee@example.invalid',password_hash:hash,created_at:now,updated_at:now});
  assert.equal(t.sqlite.prepare("SELECT id FROM users WHERE email_normalized='employee@example.invalid'").get().id,'new-identity');
  assert.equal(t.sqlite.prepare("SELECT user_id FROM employee_onboarding_packages WHERE id='packet'").get().user_id,'employee');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM business_users WHERE user_id='new-identity'").get().n,0);
});
await check('expired and replaced verification links cannot verify a request',async t=>{
  t.seed();await t.api.sendDeletionVerification(t.locals('employee'),'request',origin);
  const oldCode=new URL(t.mail.at(-1).path,origin).searchParams.get('code');
  t.sqlite.exec('UPDATE account_deletion_requests SET verification_expires_at=unixepoch(),verification_sent_at=1');
  await denied(()=>t.api.confirmDeletionRequest(t.locals('employee'),t.request(),t.form({request_id:'request',code:oldCode,password})));
  await t.api.sendDeletionVerification(t.locals('employee'),'request',origin);
  await denied(()=>t.api.confirmDeletionRequest(t.locals('employee'),t.request(),t.form({request_id:'request',code:oldCode,password})));
  const code=new URL(t.mail.at(-1).path,origin).searchParams.get('code');
  await t.api.confirmDeletionRequest(t.locals('employee'),t.request(),t.form({request_id:'request',code,password}));
});
await check('expired ownership offers can be replaced without reviving the old link',async t=>{
  const old=await t.start();t.sqlite.exec('UPDATE business_ownership_transfers SET expires_at=unixepoch()');
  await denied(()=>t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(old),origin));
  const fresh=await t.start();await denied(()=>t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(old),origin));
  await t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(fresh),origin);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM business_ownership_transfers WHERE status='accepted'").get().n,1);
});
await check('a recipient session revoked after password validation cannot complete a transfer',async t=>{
  const fields=await t.start(),batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE user_id='incoming'");return batch(statements);};
  await denied(()=>t.transfers.acceptOwnershipTransfer(t.locals('incoming'),t.request(),t.form(fields),origin));
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='owner'").get().role,'owner');
});
await check('an account changed after planning cannot be erased using its old verification',async t=>{
  const row=await t.verify(),batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE users SET password_hash='changed' WHERE id='employee'");return batch(statements);};
  await denied(()=>t.fulfill(row));assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='employee'").get().is_active,1);
});
await check('holds cannot be released through another account request',async t=>{
  const row=await t.verify();t.insert('privacy_record_holds',{id:'foreign-hold',scope:'user',user_id:'foreign',reason_code:'legal',created_by:'operator',created_at:now});
  await denied(()=>t.api.changeDeletionHold(t.locals('operator'),'request',t.form({review_revision:row.review_revision,hold_id:'foreign-hold',hold_revision:1})));
  assert.equal(t.sqlite.prepare("SELECT released_at FROM privacy_record_holds WHERE id='foreign-hold'").get().released_at,null);
});
await check('completion-email outages do not undo erasure and can be retried without deleting twice',async t=>{
  const row=await t.verify();t.delivery.sent=false;await t.fulfill(row);
  assert.equal(t.sqlite.prepare('SELECT notice_status FROM account_deletion_requests').get().notice_status,'failed');
  assert.equal(t.sqlite.prepare("SELECT is_active FROM users WHERE id='employee'").get().is_active,0);
  t.delivery.sent=true;await t.api.sendDeletionCompletion(t.locals('operator'),'request',origin);
  assert.equal(t.sqlite.prepare('SELECT notice_status FROM account_deletion_requests').get().notice_status,'accepted');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM platform_staff_audit WHERE action='account_deletion_fulfilled'").get().n,1);
});
await check('an undelivered ownership invitation stays cancelable without granting any role',async t=>{
  t.delivery.sent=false;await denied(()=>t.start(),[503]);const row=t.sqlite.prepare('SELECT * FROM business_ownership_transfers').get();
  assert.equal(row.status,'pending');assert.equal(row.sent_at,null);
  await t.transfers.cancelOwnershipTransfer(t.locals('owner'),t.form({transfer_id:row.id,revision:row.revision}));
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='incoming'").get().role,'staff');
});
await check('restaurant-deletion verification follows the explicit owned selection, not the active cookie or supplied name',async t=>{
  const route=t.load('src/routes/account-deletion/+page.server.ts'),locals={...t.locals('owner'),businessId:'b'};
  const result=await route.actions.default({locals,url:new URL('/account-deletion',origin),getClientAddress:()=> '198.51.100.2',
    request:formRequest({email:'owner@example.invalid',request_scope:'workspace',business_id:'a',workspace_name:'Supplied other restaurant'},'/account-deletion')});
  assert.equal(result.success,true);const row=t.sqlite.prepare('SELECT * FROM account_deletion_requests').get();
  assert.equal(row.requester_business_id,'b');assert.equal(row.requested_business_id,'a');
  const code=new URL(t.mail.at(-1).path,origin).searchParams.get('code');
  await t.api.confirmDeletionRequest(locals,t.request(),t.form({request_id:row.id,code,password}));
  assert.equal(t.sqlite.prepare('SELECT verified_business_id FROM account_deletion_requests').get().verified_business_id,'a');
});
await check('unscoped legacy restaurant requests are never guessed from a current membership',async t=>{
  t.seed('owner','workspace');t.sqlite.exec('UPDATE account_deletion_requests SET requested_business_id=NULL');
  await denied(()=>t.api.sendDeletionVerification(t.locals('owner'),'request',origin));
  assert.equal(t.sqlite.prepare('SELECT identity_verified_at FROM account_deletion_requests').get().identity_verified_at,null);
});
if(failures)process.exit(1);
console.log('Account lifecycle and ownership behavior checks passed; synthetic data only, no real emails or deletions.');
