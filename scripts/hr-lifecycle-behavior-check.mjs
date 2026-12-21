import assert from 'node:assert/strict';
import { createTestD1, loadServerModules, formRequest } from './helpers/test-d1.mjs';

const now=Math.floor(Date.now()/1000), failures=[];
function fixture() {
  const test=createTestD1(),{db,sqlite}=test;
  const insert=(table,row)=>{const keys=Object.keys(row);sqlite.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(()=>'?')})`).run(...Object.values(row));};
  for(const id of ['a','b'])insert('businesses',{id,name:id,slug:id,status:'active',created_at:now,updated_at:now});
  for(const [id,business,role] of [['owner','a','owner'],['manager','a','manager'],['employee','a','staff'],['foreign','b','owner']]) {
    insert('users',{id,email:id+'@example.invalid',email_normalized:id+'@example.invalid',created_at:now,updated_at:now});
    insert('sessions',{id:id+'-session',user_id:id,session_token_hash:id+'-hash',created_at:now,last_seen_at:now,expires_at:now+3600});
    insert('business_users',{business_id:business,user_id:id,role,permission_template:role==='manager'?'general_manager':role,created_at:now,updated_at:now});
  }
  insert('employee_profiles',{business_id:'a',user_id:'employee',real_name:'Previous name',emergency_contact_name:'Previous contact',updated_at:now});
  insert('business_positions',{id:'staff-position',business_id:'a',name:'Team Member',account_type:'staff',base_template:'staff',created_at:now,updated_at:now});
  insert('employee_onboarding_packages',{id:'packet',business_id:'a',user_id:'employee',status:'in_progress',sent_at:now,updated_at:now});
  insert('employee_onboarding_items',{id:'personal',package_id:'packet',business_id:'a',user_id:'employee',item_type:'form',form_key:'personal_information',title:'Personal information',created_at:now});
  insert('employee_employment_records',{business_id:'a',user_id:'employee',employment_status:'onboarding',employment_type:'employee',onboarding_package_id:'packet',created_at:now,updated_at:now});
  const events=[],emails=[],objects=new Set(['businesses/a/employee-onboarding/template-a/handbook.pdf']);
  const load=loadServerModules({'#lib/server/observability.ts':{logOperationalError(){},logOperationalEvent(){}},
    '#lib/server/operationalEvents.ts':{async recordOperationalEventBestEffort(db,event){events.push(event);}},
    '#lib/server/email.ts':{isEmailConfigured(){return true;},async sendEmployeeOnboardingPackageEmail(value){emails.push(value);return{sent:true};},async sendInviteEmail(){return{sent:true};}}});
  const env={DB:db,SENSITIVE_DATA_KEY:'isolated-lifecycle-encryption-only-key-value',SENSITIVE_DATA_KEY_VERSION:'fixture',APP_BASE_URL:'https://criminiops.com'};
  const employee={DB:db,env,userId:'employee',sessionId:'employee-session',businessId:'a',businessRole:'staff',businessPermissionTemplate:'staff',userRole:'user'};
  const owner={...employee,userId:'owner',sessionId:'owner-session',businessRole:'owner',businessPermissionTemplate:'owner',userRole:'admin',businessName:'a',MEDIA_BUCKET:{async put(key){objects.add(key);},async delete(keys){for(const key of Array.isArray(keys)?keys:[keys])objects.delete(key);}}};
  const admin=load('src/lib/server/admin.ts');
  const form=(fields={})=>formRequest({item_id:'personal',signed_name:'Fixture Employee',legal_name:'Updated name',birthday:'1990-03-04',phone:'2025550111',address_line_1:'1 Example Lane',city:'Example',state:'CO',postal_code:'80000',...fields},'/onboarding');
  const packet=(fields={})=>formRequest({package_id:'packet',...fields},'/onboarding');
  const send=()=>admin.sendEmployeeOnboardingPackage(formRequest({user_id:'employee'},'/admin/onboarding'),owner,'https://criminiops.com',env);
  const clear=()=>sqlite.exec("DELETE FROM employee_onboarding_items;DELETE FROM employee_onboarding_packages;UPDATE employee_employment_records SET onboarding_package_id=NULL");
  const ready=()=>sqlite.exec("UPDATE employee_onboarding_items SET item_type='acknowledgement',form_key='',status='submitted',signed_name='Fixture Employee';UPDATE employee_onboarding_packages SET status='submitted',submitted_at=1");
  return{...test, get queryCount(){return test.queryCount;},insert,load,admin,env,employee,owner,form,packet,send,clear,ready,events,emails,objects};
}
async function check(label,run){const t=fixture();try{await run(t);assert.deepEqual(t.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);console.log('PASS '+label);}catch(error){failures.push(label);console.error('FAIL '+label+': '+error.message);}finally{t.close();}}
const positionRequest=(fields,capabilities=[])=>{
  const body=new FormData();for(const [key,value] of Object.entries(fields))body.set(key,String(value));
  for(const capability of capabilities)body.append('capabilities',capability);
  return new Request('https://criminiops.com/admin/users',{method:'POST',body});
};
await check('position creation rolls back when permission overrides fail',async t=>{
  t.sqlite.exec("CREATE TRIGGER fixture_position_failure BEFORE INSERT ON business_position_permissions BEGIN SELECT RAISE(ABORT,'isolated position permission failure'); END");
  let result;try{result=await t.admin.createBusinessPosition(positionRequest({name:'New Position',account_type:'staff'},['manage_schedule']),t.owner);}catch{}
  assert.equal(result?.status,503);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM business_positions WHERE business_id='a' AND name='New Position'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='business_position_created'").get().n,0);
});
await check('position update rolls back assignments when permission overrides fail',async t=>{
  t.sqlite.exec("UPDATE business_users SET position_id='staff-position' WHERE business_id='a' AND user_id='employee';CREATE TRIGGER fixture_position_failure BEFORE INSERT ON business_position_permissions BEGIN SELECT RAISE(ABORT,'isolated position permission failure'); END");
  let result;try{result=await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Changed Position',account_type:'manager'},['manage_schedule']),t.owner);}catch{}
  assert.equal(result?.status,503);
  assert.equal(t.sqlite.prepare("SELECT name FROM business_positions WHERE id='staff-position'").get().name,'Team Member');
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='employee'").get().role,'staff');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='business_position_updated'").get().n,0);
});
for(const [label,method,fields] of [
  ['creation','createBusinessPosition',{name:'New Position',account_type:'staff'}],
  ['update','updateBusinessPosition',{position_id:'staff-position',name:'Changed Position',account_type:'staff'}],
  ['archive','toggleBusinessPosition',{position_id:'staff-position'}]
]) await check('position '+label+' rejects session revocation at commit',async t=>{
  const prepare=t.db.prepare,batch=t.db.batch;let inBatch=false;
  t.db.prepare=sql=>{const statement=prepare(sql);if(/(?:INSERT INTO|UPDATE) business_positions/.test(sql)){
    const run=statement.run;statement.run=async()=>{if(!inBatch)t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return run();};
  }return statement;};
  t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");inBatch=true;try{return await batch(statements);}finally{inBatch=false;}};
  let result;try{result=await t.admin[method](positionRequest(fields,['manage_schedule']),t.owner);}catch{}
  assert.equal(result?.status,409);
  const row=t.sqlite.prepare("SELECT name,is_active FROM business_positions WHERE id='staff-position'").get();
  assert.equal(row.name,'Team Member');assert.equal(row.is_active,1);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM business_positions WHERE name='New Position'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action LIKE 'business_position_%'").get().n,0);
});
await check('position lifecycle commits matching permissions and audit',async t=>{
  assert.equal((await t.admin.createBusinessPosition(positionRequest({name:'Schedule Lead',account_type:'staff'},['manage_schedule']),t.owner)).success,true);
  const position=t.sqlite.prepare("SELECT id FROM business_positions WHERE business_id='a' AND name='Schedule Lead'").get();
  assert.equal(t.sqlite.prepare("SELECT is_enabled FROM business_position_permissions WHERE position_id=? AND permission_key='manage_schedule'").get(position.id).is_enabled,1);
  assert.equal((await t.admin.toggleBusinessPosition(positionRequest({position_id:position.id}),t.owner)).success,true);
  assert.equal(t.sqlite.prepare('SELECT is_active FROM business_positions WHERE id=?').get(position.id).is_active,0);
  assert.equal((await t.admin.toggleBusinessPosition(positionRequest({position_id:position.id}),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action LIKE 'business_position_%'").get().n,3);
});
await check('position update preserves another restaurants membership and shared role',async t=>{
  t.sqlite.exec("UPDATE business_users SET position_id='staff-position' WHERE business_id='a' AND user_id='employee'");
  t.insert('business_users',{business_id:'b',user_id:'employee',role:'manager',permission_template:'general_manager',created_at:now,updated_at:now});
  const foreignBefore=JSON.stringify(t.sqlite.prepare("SELECT * FROM business_users WHERE business_id='b' AND user_id='employee'").get());
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Updated Staff',account_type:'staff'}),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT role FROM users WHERE id='employee'").get().role,'admin');
  assert.equal(t.sqlite.prepare("SELECT job_title FROM employee_employment_records WHERE business_id='a' AND user_id='employee'").get().job_title,'Updated Staff');
  assert.equal(JSON.stringify(t.sqlite.prepare("SELECT * FROM business_users WHERE business_id='b' AND user_id='employee'").get()),foreignBefore);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE business_id='a' AND action='business_position_updated'").get().n,1);
});
await check('position update synchronizes login role from the effective permissions',async t=>{
  t.sqlite.exec("UPDATE business_users SET position_id='staff-position' WHERE business_id='a' AND user_id='employee'");
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Schedule Staff',account_type:'staff'},['manage_schedule']),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT role FROM users WHERE id='employee'").get().role,'admin');
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Schedule Staff',account_type:'staff'}),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT role FROM users WHERE id='employee'").get().role,'user');
});
await check('position updates roll back if shared login role update fails',async t=>{
  t.sqlite.exec("UPDATE business_users SET position_id='staff-position' WHERE business_id='a' AND user_id='employee';CREATE TRIGGER fixture_role_failure BEFORE UPDATE OF role ON users WHEN NEW.id='employee' BEGIN SELECT RAISE(ABORT,'isolated role failure');END");
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Uncommitted',account_type:'staff'},['manage_schedule']),t.owner)).status,503);
  assert.equal(t.sqlite.prepare("SELECT name FROM business_positions WHERE id='staff-position'").get().name,'Team Member');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM business_position_permissions WHERE position_id='staff-position'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='business_position_updated'").get().n,0);
});
for(const [label,mutation] of [
  ['position permissions',"INSERT INTO business_position_permissions(business_id,position_id,permission_key,is_enabled,updated_at) VALUES('a','staff-position','manage_permissions',1,1)"],
  ['assigned membership',"UPDATE business_users SET is_active=0 WHERE business_id='a' AND user_id='employee'"],
  ['other restaurant membership',"UPDATE business_users SET role='staff',permission_template='staff' WHERE business_id='b' AND user_id='employee'"],
  ['other restaurant permission',"INSERT INTO employee_role_permissions(business_id,user_id,permission_key,is_enabled,updated_at) VALUES('b','employee','manage_schedule',0,1)"]
]) await check('position update rejects a concurrently changed '+label,async t=>{
  t.sqlite.exec("UPDATE business_users SET position_id='staff-position' WHERE business_id='a' AND user_id='employee'");
  t.insert('business_users',{business_id:'b',user_id:'employee',role:'manager',permission_template:'general_manager',created_at:now,updated_at:now});
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec(mutation);return batch(statements);};
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Uncommitted',account_type:'staff'}),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT name FROM business_positions WHERE id='staff-position'").get().name,'Team Member');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='business_position_updated'").get().n,0);
});
await check('position update rejects a concurrently changed inactive employee template',async t=>{
  t.sqlite.exec("UPDATE business_users SET position_id='staff-position',is_active=0 WHERE business_id='a' AND user_id='employee'");
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE business_users SET permission_template='shift_lead' WHERE business_id='a' AND user_id='employee'");return batch(statements);};
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Uncommitted',account_type:'staff'}),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT name FROM business_positions WHERE id='staff-position'").get().name,'Team Member');
  assert.equal(t.sqlite.prepare("SELECT permission_template FROM business_users WHERE business_id='a' AND user_id='employee'").get().permission_template,'shift_lead');
});
await check('position update does not overwrite an assigned owner',async t=>{
  t.sqlite.exec("UPDATE business_users SET position_id='staff-position' WHERE business_id='a' AND user_id='owner'");
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Unsafe',account_type:'staff'}),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT role FROM business_users WHERE business_id='a' AND user_id='owner'").get().role,'owner');
});
await check('position update rejects a non-owner changing their own assigned position',async t=>{
  t.sqlite.exec("UPDATE business_users SET position_id='staff-position' WHERE business_id='a' AND user_id='manager'");
  const manager={...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'};
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Unsafe',account_type:'staff'}),manager)).status,403);
  assert.equal(t.sqlite.prepare("SELECT name FROM business_positions WHERE id='staff-position'").get().name,'Team Member');
});
await check('position creation cannot inherit rights the acting manager lacks',async t=>{
  t.insert('employee_role_permissions',{business_id:'a',user_id:'manager',permission_key:'view_reports',is_enabled:0,updated_at:now});
  const manager={...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'};
  assert.equal((await t.admin.createBusinessPosition(positionRequest({name:'External',account_type:'external'}),manager)).status,403);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM business_positions WHERE business_id='a' AND name='External'").get().n,0);
});
await check('position update cannot partially save if its audit fails',async t=>{
  t.sqlite.exec("UPDATE business_users SET position_id='staff-position' WHERE business_id='a' AND user_id='employee';CREATE TRIGGER fixture_position_audit_failure BEFORE INSERT ON account_audit_logs WHEN NEW.action='business_position_updated' BEGIN SELECT RAISE(ABORT,'isolated audit failure');END");
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Uncommitted',account_type:'staff'},['manage_schedule']),t.owner)).status,503);
  assert.equal(t.sqlite.prepare("SELECT name FROM business_positions WHERE id='staff-position'").get().name,'Team Member');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM business_position_permissions WHERE position_id='staff-position'").get().n,0);
});
await check('position update processes a large team without per-employee queries',async t=>{
  for(let i=0;i<100;i++){
    const id='team-'+i;
    t.insert('users',{id,email:id+'@example.invalid',email_normalized:id+'@example.invalid',created_at:now,updated_at:now});
    t.insert('business_users',{business_id:'a',user_id:id,role:'staff',permission_template:'staff',position_id:'staff-position',created_at:now,updated_at:now});
  }
  const before=t.queryCount;
  assert.equal((await t.admin.updateBusinessPosition(positionRequest({position_id:'staff-position',name:'Schedule Team',account_type:'staff'},['manage_schedule']),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM users WHERE id LIKE 'team-%' AND role='admin'").get().n,100);
  assert.ok(t.queryCount-before<50,'position save should not make per-employee database calls');
});
function limitedHrActor(t){
  for(const permission of ['manage_people','manage_permissions','view_sensitive_employee_data'])
    t.insert('employee_role_permissions',{business_id:'a',user_id:'manager',permission_key:permission,is_enabled:0,updated_at:now});
  return {...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager',
    businessCapabilities:['admin_access','view_people','manage_specials']};
}
await check('self-read access cannot edit own POS or HR verification records',async t=>{
  const actor=limitedHrActor(t);
  assert.equal((await t.admin.saveEmployeePosPermissions(formRequest({user_id:'manager',can_manager_override:'1'}),actor)).status,403);
  assert.equal((await t.admin.addEmployeeCertification(formRequest({user_id:'manager',title:'Fixture'}),actor)).status,403);
  assert.equal((await t.admin.addEmployeeVerificationCheck(formRequest({user_id:'manager',check_type:'Fixture',status:'approved'}),actor)).status,403);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_pos_permissions WHERE user_id='manager'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_certifications WHERE user_id='manager'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_verification_checks WHERE user_id='manager'").get().n,0);
});
await check('HR read-only and permission-only access cannot edit sensitive records',async t=>{
  const manager={...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'};
  t.insert('employee_role_permissions',{business_id:'a',user_id:'manager',permission_key:'manage_people',is_enabled:0,updated_at:now});
  assert.equal((await t.admin.addEmployeeCertification(formRequest({user_id:'employee',title:'Fixture'}),manager)).status,403);
  t.sqlite.exec("UPDATE employee_role_permissions SET permission_key='view_sensitive_employee_data' WHERE business_id='a' AND user_id='manager' AND permission_key='manage_people'");
  assert.equal((await t.admin.addEmployeeVerificationCheck(formRequest({user_id:'employee',check_type:'Fixture'}),manager)).status,403);
});
for(const [label,method,fields,sql] of [
  ['POS permissions','saveEmployeePosPermissions',{user_id:'employee',can_manager_override:'1'},'employee_pos_permissions'],
  ['certification','addEmployeeCertification',{user_id:'employee',title:'Fixture'},'employee_certifications'],
  ['verification','addEmployeeVerificationCheck',{user_id:'employee',check_type:'Fixture',status:'approved'},'employee_verification_checks']
]) await check(label+' write rejects revocation at commit',async t=>{
  const prepare=t.db.prepare,batch=t.db.batch;let inBatch=false;
  t.db.prepare=statementSql=>{const statement=prepare(statementSql);if(statementSql.includes('INSERT INTO '+sql)){
    const run=statement.run;statement.run=async()=>{if(!inBatch)t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return run();};
  }return statement;};
  t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");inBatch=true;try{return await batch(statements);}finally{inBatch=false;}};
  const result=await t.admin[method](formRequest(fields),t.owner);
  assert.equal(result.status,409);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM '+sql+" WHERE business_id='a' AND user_id='employee'").get().n,0);
});
await check('HR edits require the correct tenant and manager hierarchy',async t=>{
  const manager={...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'};
  assert.equal((await t.admin.addEmployeeCertification(formRequest({user_id:'foreign',title:'Fixture'}),t.owner)).status,404);
  assert.equal((await t.admin.addEmployeeCertification(formRequest({user_id:'owner',title:'Fixture'}),manager)).status,403);
  assert.equal((await t.admin.saveEmployeePosPermissions(formRequest({user_id:'manager',can_manager_override:'1'}),manager)).status,403);
});
await check('authorized HR and POS edits save and audit without changing another tenant',async t=>{
  const manager={...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'};
  assert.equal((await t.admin.saveEmployeePosPermissions(formRequest({user_id:'employee',can_use_pos:'1'}),t.owner)).success,true);
  assert.equal((await t.admin.addEmployeeCertification(formRequest({user_id:'employee',title:'Fixture'}),manager)).success,true);
  assert.equal((await t.admin.addEmployeeVerificationCheck(formRequest({user_id:'employee',check_type:'Fixture'}),manager)).success,true);
  const cert=t.sqlite.prepare("SELECT id FROM employee_certifications WHERE user_id='employee'").get();
  const verification=t.sqlite.prepare("SELECT id FROM employee_verification_checks WHERE user_id='employee'").get();
  assert.equal((await t.admin.updateEmployeeVerificationCheck(formRequest({check_id:verification.id,status:'approved'}),manager)).success,true);
  assert.equal((await t.admin.deleteEmployeeCertification(formRequest({certification_id:cert.id}),manager)).success,true);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action IN ('employee_pos_permissions_updated','employee_certification_added','employee_verification_added','employee_verification_updated','employee_certification_deleted')").get().n,5);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_pos_permissions WHERE business_id='b'").get().n,0);
});
for(const [label,scope] of [['workspace','workspace'],['employee','user']]) await check('held '+label+' records cannot be deleted or overwritten',async t=>{
  t.insert('employee_certifications',{id:'cert',business_id:'a',user_id:'employee',title:'Fixture',created_at:now,updated_at:now});
  t.insert('employee_verification_checks',{id:'check',business_id:'a',user_id:'employee',check_type:'Fixture',status:'pending',created_at:now,updated_at:now});
  t.insert('privacy_record_holds',{id:'hold',scope,user_id:scope==='user'?'employee':null,business_id:scope==='workspace'?'a':null,reason_code:'legal',created_at:now,created_by:'owner'});
  assert.equal((await t.admin.deleteEmployeeCertification(formRequest({certification_id:'cert'}),t.owner)).status,409);
  assert.equal((await t.admin.updateEmployeeVerificationCheck(formRequest({check_id:'check',status:'approved'}),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_certifications WHERE id='cert'").get().n,1);
  assert.equal(t.sqlite.prepare("SELECT status FROM employee_verification_checks WHERE id='check'").get().status,'pending');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action IN ('employee_certification_deleted','employee_verification_updated')").get().n,0);
});
await check('a newly added hold blocks an in-flight certification deletion',async t=>{
  t.insert('employee_certifications',{id:'cert',business_id:'a',user_id:'employee',title:'Fixture',created_at:now,updated_at:now});
  const batch=t.db.batch;t.db.batch=async statements=>{t.insert('privacy_record_holds',{id:'hold',scope:'workspace',user_id:null,business_id:'a',reason_code:'legal',created_at:now,created_by:'owner'});return batch(statements);};
  assert.equal((await t.admin.deleteEmployeeCertification(formRequest({certification_id:'cert'}),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_certifications WHERE id='cert'").get().n,1);
});
for(const [label,method,fields] of [
  ['certification deletion','deleteEmployeeCertification',{certification_id:'cert'}],
  ['verification update','updateEmployeeVerificationCheck',{check_id:'check',status:'approved'}]
]) await check(label+' rejects a revoked session at commit',async t=>{
  t.insert('employee_certifications',{id:'cert',business_id:'a',user_id:'employee',title:'Fixture',created_at:now,updated_at:now});
  t.insert('employee_verification_checks',{id:'check',business_id:'a',user_id:'employee',check_type:'Fixture',status:'pending',created_at:now,updated_at:now});
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return batch(statements);};
  assert.equal((await t.admin[method](formRequest(fields),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_certifications WHERE id='cert'").get().n,1);
  assert.equal(t.sqlite.prepare("SELECT status FROM employee_verification_checks WHERE id='check'").get().status,'pending');
});
for(const table of ['employee_pos_permissions','employee_certifications','employee_verification_checks',
  'employee_role_permissions','employee_document_access_audit','employee_compliance_documents'])
  await check('HR record read does not hide a '+table+' database failure',async t=>{
    const prepare=t.db.prepare;t.db.prepare=sql=>{
      const statement=prepare(sql);
      if(sql.includes('FROM '+table) && (table!=='employee_role_permissions'||sql.includes('SELECT is_enabled'))){
        statement.first=async()=>{throw Error('isolated read failure');};statement.all=async()=>{throw Error('isolated read failure');};
      }
      return statement;
    };
    await assert.rejects(()=>t.admin.loadEmployeeHrPosAccess(t.db,'employee','a'),/isolated read failure/);
  });
await check('employee records page reports unavailable HR data instead of a false empty list',async t=>{
  const prepare=t.db.prepare;t.db.prepare=sql=>{const statement=prepare(sql);if(sql.includes('FROM employee_certifications'))
    statement.all=async()=>{throw Error('isolated read failure');};return statement;};
  const page=t.load('src/routes/admin/users/[id]/+page.server.ts');
  const request=new Request('https://criminiops.com/admin/users/employee?section=documents');
  await assert.rejects(()=>page.load({locals:t.owner,params:{id:'employee'},url:new URL(request.url),request}),error=>error.status===503);
});
await check('employee records page opens a tenant-scoped I-9 activity page',async t=>{
  const page=t.load('src/routes/admin/users/[id]/+page.server.ts');
  const request=new Request('https://criminiops.com/admin/users/employee?section=documents&i9_activity=start');
  const result=await page.load({locals:t.owner,params:{id:'employee'},url:new URL(request.url),request});
  assert.equal(result.activeSection,'documents');assert.ok(result.i9Activity.cursor);assert.equal(result.i9Activity.next,null);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_i9_activity_viewed'").get().n,1);
});
await check('non-sensitive employee access page rejects a session revoked during loading',async t=>{
  t.insert('employee_role_permissions',{business_id:'a',user_id:'manager',permission_key:'view_sensitive_employee_data',is_enabled:0,updated_at:now});
  const manager={...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'};
  const prepare=t.db.prepare;t.db.prepare=sql=>{const statement=prepare(sql);if(sql.includes('FROM employee_pos_permissions')){
    const first=statement.first;statement.first=async()=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='manager-session'");return first();};
  }return statement;};
  const page=t.load('src/routes/admin/users/[id]/+page.server.ts');
  const request=new Request('https://criminiops.com/admin/users/employee?section=access');
  await assert.rejects(()=>page.load({locals:manager,params:{id:'employee'},url:new URL(request.url),request}),error=>error.status===409);
});
await check('genuinely empty HR records remain empty and usable',async t=>{
  const data=await t.admin.loadEmployeeHrPosAccess(t.db,'employee','a');
  assert.deepEqual(data.certifications,[]);assert.deepEqual(data.verificationChecks,[]);assert.equal(data.pos.can_use_pos,0);
});
await check('employee submission rejects a session revoked before the transaction',async t=>{
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='employee-session'");return batch(statements);};
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env)).status,409);
  assert.equal(t.sqlite.prepare("SELECT status FROM employee_onboarding_items WHERE id='personal'").get().status,'pending');
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_sensitive_record_vault').get().n,0);
});
await check('manager review rejects a session revoked before the transaction',async t=>{
  t.ready();const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return batch(statements);};
  assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT status FROM employee_onboarding_packages WHERE id='packet'").get().status,'submitted');
});
await check('onboarding page sends no data if its session is revoked before the read receipt',async t=>{
  const prepare=t.db.prepare;let interrupted=false;t.db.prepare=sql=>{const statement=prepare(sql);
    if(sql.includes('INSERT INTO employee_sensitive_record_audit')&&sql.includes('WHERE')){
      const run=statement.run;statement.run=async()=>{interrupted=true;t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='employee-session'");return run();};
    }return statement;};
  const page=t.load('src/routes/onboarding/+page.server.ts');
  await assert.rejects(()=>page.load({locals:t.employee,request:new Request('https://criminiops.com/onboarding')}),error=>error.status===409);
  assert.equal(interrupted,true);assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_onboarding_page_read'").get().n,0);
});
await check('manager employee-record page sends no data if permission changes before the read receipt',async t=>{
  const prepare=t.db.prepare;let interrupted=false;t.db.prepare=sql=>{const statement=prepare(sql);
    if(sql.includes('INSERT INTO employee_sensitive_record_audit')&&sql.includes('WHERE')){
      const run=statement.run;statement.run=async()=>{interrupted=true;t.sqlite.exec("UPDATE business_users SET is_active=0 WHERE user_id='owner'");return run();};
    }return statement;};
  const page=t.load('src/routes/admin/users/[id]/+page.server.ts');
  const request=new Request('https://criminiops.com/admin/users/employee?section=documents');
  await assert.rejects(()=>page.load({locals:t.owner,params:{id:'employee'},url:new URL(request.url),request}),error=>error.status===409);
  assert.equal(interrupted,true);assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_onboarding_page_read'").get().n,0);
});
await check('HR access toggle respects the owner hierarchy and cannot grant access to oneself',async t=>{
  const request=id=>formRequest({user_id:id});
  assert.equal((await t.admin.toggleEmployeeHrAccess(request('employee'),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT is_enabled FROM employee_role_permissions WHERE user_id='employee' AND permission_key='hr_sensitive_access'").get().is_enabled,1);
  assert.equal((await t.admin.toggleEmployeeHrAccess(request('employee'),t.owner)).success,true);
  const manager={...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'};
  assert.equal((await t.admin.toggleEmployeeHrAccess(request('manager'),manager)).status,403);
  assert.equal((await t.admin.toggleEmployeeHrAccess(request('owner'),manager)).status,400);
});
await check('HR access toggle cannot grant a permission the manager does not hold',async t=>{
  t.insert('employee_role_permissions',{business_id:'a',user_id:'manager',permission_key:'view_sensitive_employee_data',is_enabled:0,updated_at:now});
  const manager={...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'};
  assert.equal((await t.admin.toggleEmployeeHrAccess(formRequest({user_id:'employee'}),manager)).status,403);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_role_permissions WHERE user_id='employee' AND permission_key='hr_sensitive_access'").get().n,0);
});
await check('HR access toggle rejects revocation during the write and leaves no grant or audit',async t=>{
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return batch(statements);};
  assert.equal((await t.admin.toggleEmployeeHrAccess(formRequest({user_id:'employee'}),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_role_permissions WHERE user_id='employee' AND permission_key='hr_sensitive_access'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_hr_access_granted'").get().n,0);
});
await check('position assignment never restores a removed membership',async t=>{
  t.sqlite.exec("UPDATE business_users SET is_active=0 WHERE business_id='a' AND user_id='employee'");
  const result=await t.admin.updateUserBusinessPermissions(formRequest({user_id:'employee',position_id:'staff-position'}),t.owner);
  assert.ok([400,403,409].includes(result.status));
  assert.equal(t.sqlite.prepare("SELECT is_active FROM business_users WHERE business_id='a' AND user_id='employee'").get().is_active,0);
});
await check('position assignment rejects a session revoked before its commit',async t=>{
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return batch(statements);};
  const result=await t.admin.updateUserBusinessPermissions(formRequest({user_id:'employee',position_id:'staff-position'}),t.owner);
  assert.equal(result.status,409);
  assert.equal(t.sqlite.prepare("SELECT position_id FROM business_users WHERE business_id='a' AND user_id='employee'").get().position_id,null);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='business_position_assigned'").get().n,0);
});
await check('capability changes reject a session revoked before their commit',async t=>{
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return batch(statements);};
  const result=await t.admin.updateUserCapabilityOverrides(formRequest({user_id:'employee',capabilities:'view_sensitive_employee_data'}),t.owner);
  assert.equal(result.status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_role_permissions WHERE business_id='a' AND user_id='employee'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='business_capabilities_updated'").get().n,0);
});
await check('authorized position and capability changes commit their matching audit',async t=>{
  assert.equal((await t.admin.updateUserBusinessPermissions(formRequest({user_id:'employee',position_id:'staff-position'}),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT position_id FROM business_users WHERE business_id='a' AND user_id='employee'").get().position_id,'staff-position');
  assert.equal((await t.admin.updateUserCapabilityOverrides(formRequest({user_id:'employee',capabilities:'view_sensitive_employee_data'}),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT is_enabled FROM employee_role_permissions WHERE business_id='a' AND user_id='employee' AND permission_key='view_sensitive_employee_data'").get().is_enabled,1);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action IN ('business_position_assigned','business_capabilities_updated')").get().n,2);
});
for(const [label,mutation] of [
  ['target removal',"UPDATE business_users SET is_active=0 WHERE business_id='a' AND user_id='employee'"],
  ['position permissions change',"INSERT INTO business_position_permissions (business_id,position_id,permission_key,is_enabled,updated_at) VALUES ('a','staff-position','manage_permissions',1,1)"],
  ['actor authority change',"UPDATE business_users SET is_active=0 WHERE business_id='a' AND user_id='owner'"]
]) await check('position assignment rejects '+label+' at commit',async t=>{
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec(mutation);return batch(statements);};
  assert.equal((await t.admin.updateUserBusinessPermissions(formRequest({user_id:'employee',position_id:'staff-position'}),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT position_id FROM business_users WHERE business_id='a' AND user_id='employee'").get().position_id,null);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='business_position_assigned'").get().n,0);
});
await check('capability changes reject a concurrently changed target',async t=>{
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE business_users SET role='owner' WHERE business_id='a' AND user_id='employee'");return batch(statements);};
  assert.equal((await t.admin.updateUserCapabilityOverrides(formRequest({user_id:'employee',capabilities:'view_sensitive_employee_data'}),t.owner)).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_role_permissions WHERE business_id='a' AND user_id='employee'").get().n,0);
});
await check('permission and position changes cannot partially commit without their audit',async t=>{
  t.sqlite.exec("CREATE TRIGGER fixture_permission_audit_failure BEFORE INSERT ON account_audit_logs WHEN NEW.action IN ('business_position_assigned','business_capabilities_updated') BEGIN SELECT RAISE(ABORT,'isolated audit failure');END");
  assert.equal((await t.admin.updateUserBusinessPermissions(formRequest({user_id:'employee',position_id:'staff-position'}),t.owner)).status,503);
  assert.equal((await t.admin.updateUserCapabilityOverrides(formRequest({user_id:'employee',capabilities:'view_sensitive_employee_data'}),t.owner)).status,503);
  assert.equal(t.sqlite.prepare("SELECT position_id FROM business_users WHERE business_id='a' AND user_id='employee'").get().position_id,null);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_role_permissions WHERE business_id='a' AND user_id='employee'").get().n,0);
});
await check('employment records reject impossible dates before changing retention inputs',async t=>{
  for(const field of ['hire_date','start_date','termination_date']) {
    const result=await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'employee',[field]:'2025-02-29'}),t.owner);
    assert.equal(result.status,400);
  }
  const saved=t.sqlite.prepare("SELECT hire_date,start_date,termination_date FROM employee_employment_records WHERE business_id='a' AND user_id='employee'").get();
  assert.ok(!saved.hire_date && !saved.start_date && !saved.termination_date);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_employment_record_updated'").get().n,0);
});
await check('employment record edits reject a session revoked before commit',async t=>{
  const prepare=t.db.prepare,batch=t.db.batch;let inBatch=false;
  t.db.prepare=sql=>{const statement=prepare(sql);if(sql.includes('INSERT INTO employee_employment_records')){
    const run=statement.run;statement.run=async()=>{if(!inBatch)t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return run();};
  }return statement;};
  t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");inBatch=true;try{return await batch(statements);}finally{inBatch=false;}};
  const result=await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'employee',employment_status:'terminated',start_date:'2025-01-01',termination_date:'2025-12-01'}),t.owner);
  assert.equal(result.status,409);
  assert.equal(t.sqlite.prepare("SELECT employment_status FROM employee_employment_records WHERE business_id='a' AND user_id='employee'").get().employment_status,'onboarding');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_employment_record_updated'").get().n,0);
});
await check('authorized employment edits save valid dates and their audit together',async t=>{
  const result=await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'employee',employment_status:'terminated',start_date:'2024-02-29',termination_date:'2025-12-01'}),t.owner);
  assert.equal(result.success,true);
  const saved=t.sqlite.prepare("SELECT employment_status,start_date,termination_date FROM employee_employment_records WHERE business_id='a' AND user_id='employee'").get();
  assert.equal(saved.employment_status,'terminated');assert.equal(saved.start_date,'2024-02-29');assert.equal(saved.termination_date,'2025-12-01');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_employment_record_updated'").get().n,1);
});
await check('employment edits accept an active tenant department and reporting manager',async t=>{
  t.insert('schedule_departments',{id:'dept-a',business_id:'a',name:'Kitchen',created_at:now,updated_at:now});
  const result=await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'employee',primary_schedule_department:'Kitchen',manager_user_id:'manager'}),t.owner);
  assert.equal(result.success,true);
  const saved=t.sqlite.prepare("SELECT primary_schedule_department,manager_user_id FROM employee_employment_records WHERE business_id='a' AND user_id='employee'").get();
  assert.equal(saved.primary_schedule_department,'Kitchen');assert.equal(saved.manager_user_id,'manager');
});
await check('employment edit uses the same trimmed department name as the schedule selector',async t=>{
  t.insert('schedule_departments',{id:'dept-a',business_id:'a',name:' Kitchen ',created_at:now,updated_at:now});
  assert.equal((await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'employee',primary_schedule_department:'Kitchen'}),t.owner)).success,true);
});
for(const [label,mutation] of [
  ['department deactivation',"UPDATE schedule_departments SET is_active=0 WHERE id='dept-a'"],
  ['reporting manager removal',"UPDATE business_users SET is_active=0 WHERE business_id='a' AND user_id='manager'"],
  ['reporting manager demotion',"UPDATE business_users SET role='staff' WHERE business_id='a' AND user_id='manager'"]
]) await check('employment edit rejects '+label+' before commit',async t=>{
  t.insert('schedule_departments',{id:'dept-a',business_id:'a',name:'Kitchen',created_at:now,updated_at:now});
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec(mutation);return batch(statements);};
  const result=await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'employee',primary_schedule_department:'Kitchen',manager_user_id:'manager'}),t.owner);
  assert.equal(result.status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_employment_record_updated'").get().n,0);
});
await check('employment edit cannot target another restaurant',async t=>{
  assert.equal((await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'foreign'}),t.owner)).status,404);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_employment_records WHERE business_id='a' AND user_id='foreign'").get().n,0);
});
await check('employment edit can create an absent record for a tenant member',async t=>{
  t.sqlite.exec("DELETE FROM employee_employment_records WHERE business_id='a' AND user_id='employee'");
  assert.equal((await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'employee'}),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_employment_records WHERE business_id='a' AND user_id='employee'").get().n,1);
});
for(const [label,mutation] of [
  ['actor removal',"UPDATE business_users SET is_active=0 WHERE business_id='a' AND user_id='owner'"],
  ['target role change',"UPDATE business_users SET role='owner' WHERE business_id='a' AND user_id='employee'"],
  ['concurrent record edit',"UPDATE employee_employment_records SET job_title='Concurrent' WHERE business_id='a' AND user_id='employee'"]
]) await check('employment record edit rejects '+label+' before commit',async t=>{
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec(mutation);return batch(statements);};
  const result=await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'employee',employment_status:'terminated'}),t.owner);
  assert.equal(result.status,409);
  assert.equal(t.sqlite.prepare("SELECT employment_status FROM employee_employment_records WHERE business_id='a' AND user_id='employee'").get().employment_status,'onboarding');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_employment_record_updated'").get().n,0);
});
await check('employment record edit rolls back when its audit cannot be saved',async t=>{
  t.sqlite.exec("CREATE TRIGGER fixture_employment_audit_failure BEFORE INSERT ON account_audit_logs WHEN NEW.action='employee_employment_record_updated' BEGIN SELECT RAISE(ABORT,'isolated audit failure');END");
  const result=await t.admin.updateEmployeeEmploymentRecord(formRequest({user_id:'employee',employment_status:'terminated'}),t.owner);
  assert.equal(result.status,503);
  assert.equal(t.sqlite.prepare("SELECT employment_status FROM employee_employment_records WHERE business_id='a' AND user_id='employee'").get().employment_status,'onboarding');
});
await check('structured-form failure rolls profile, encrypted vault, compliance, item and audits back together',async t=>{
  t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON employee_compliance_documents BEGIN SELECT RAISE(ABORT,'isolated compliance failure');END");
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env)).status,503);
  assert.equal(t.sqlite.prepare('SELECT real_name FROM employee_profiles').get().real_name,'Previous name');
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_sensitive_record_vault').get().n,0);assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_items').get().status,'pending');
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM account_audit_logs').get().n,0);
});
await check('missing encryption never writes a personal profile before returning failure',async t=>{
  const result=await t.admin.submitEmployeeOnboardingItem(t.form(),{...t.employee,env:{DB:t.db}},{DB:t.db});assert.equal(result.status,503);
  assert.equal(t.sqlite.prepare('SELECT real_name FROM employee_profiles').get().real_name,'Previous name');
});
await check('packet submit and its audit cannot partially commit',async t=>{
  t.ready();t.sqlite.exec("UPDATE employee_onboarding_packages SET status='in_progress';CREATE TRIGGER fixture_failure BEFORE INSERT ON account_audit_logs BEGIN SELECT RAISE(ABORT,'isolated audit failure');END");
  assert.equal((await t.admin.submitEmployeeOnboardingPacket(t.packet(),t.employee)).status,503);
  assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_packages').get().status,'in_progress');assert.equal(t.events.length,0);
});
await check('packet acceptance and its audit cannot partially commit',async t=>{
  t.ready();t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON account_audit_logs BEGIN SELECT RAISE(ABORT,'isolated audit failure');END");
  assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).status,503);
  assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_packages').get().status,'submitted');assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_items').get().status,'submitted');assert.equal(t.events.length,0);
});
await check('standard packet installation is atomic on a late default insert failure',async t=>{
  t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON employee_onboarding_template_items WHEN NEW.form_key='federal_w4' BEGIN SELECT RAISE(ABORT,'isolated default failure');END");
  assert.equal((await t.admin.installStandardEmployeeOnboardingTemplate(t.packet(),t.owner)).status,503);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_onboarding_template_items').get().n,0);
});
await check('two concurrent sends create one packet version, one audit and one notification',async t=>{
  t.clear();const batch=t.db.batch;let release,started;const held=new Promise(resolve=>release=resolve),ready=new Promise(resolve=>started=resolve);let first=true;
  t.db.batch=async statements=>{if(first){first=false;started();await held;}return batch(statements);};
  const older=t.send();await ready;assert.equal((await t.send()).success,true);release();assert.equal((await older).status,409);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_onboarding_packages').get().n,1);assert.equal(t.emails.length,1);assert.equal(t.events.length,1);
});
await check('an in-flight packet sender cannot commit a deleted source template',async t=>{
  t.clear();const key='businesses/a/employee-onboarding/template-a/handbook.pdf',url='/api/documents/media/'+key;
  t.insert('employee_onboarding_template_items',{id:'handbook',business_id:'a',item_type:'acknowledgement',title:'Handbook',source_file_url:url,source_file_name:'handbook.pdf',created_at:now,updated_at:now});
  const batch=t.db.batch;let first=true;
  t.db.batch=async statements=>{if(first){first=false;assert.equal((await t.admin.deleteEmployeeOnboardingTemplateItem(formRequest({id:'handbook'}),t.owner)).success,true);}return batch(statements);};
  assert.equal((await t.send()).status,409);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_onboarding_packages').get().n,0);assert.equal(t.emails.length,0);assert.equal(t.objects.has(key),false);
});
await check('a saved contractor classification cannot be bypassed by the packet-send field',async t=>{
  t.clear();t.sqlite.exec("UPDATE employee_employment_records SET employment_type='contractor'");assert.equal((await t.send()).status,400);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_onboarding_packages').get().n,0);
});
await check('restricted readers cannot trigger personal-profile hydration writes',async t=>{
  t.sqlite.exec("UPDATE employee_profiles SET real_name='Stored name',phone='2025550111',birthday='1990-03-04',address_line_1='1 Lane',city='Example',state='CO',postal_code='80000'");
  await t.admin.loadEmployeeOnboarding(t.db,'employee','a',{env:t.env,actorUserId:'foreign',actorBusinessRole:'owner'});
  assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_items').get().status,'pending');assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_sensitive_record_vault').get().n,0);
});
await check('accepted packets are never hydrated or rewritten from later profile data',async t=>{
  t.sqlite.exec("UPDATE employee_profiles SET phone='2025550111',birthday='1990-03-04',address_line_1='1 Lane',city='Example',state='CO',postal_code='80000';UPDATE employee_onboarding_packages SET status='approved',locked_at=1");
  await t.admin.loadEmployeeOnboarding(t.db,'employee','a',{env:t.env,actorUserId:'employee',actorSessionId:'employee-session'});
  assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_items').get().status,'pending');assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_sensitive_record_vault').get().n,0);
});
await check('acceptance cannot approve a sensitive structured form without an encrypted record',async t=>{
  t.sqlite.exec("UPDATE employee_onboarding_items SET status='submitted';UPDATE employee_onboarding_packages SET status='submitted'");
  assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).status,400);assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_packages').get().status,'submitted');
});
await check('invite creation never leaves an unaudited invitation or sends mail after a failed save',async t=>{
  t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON account_audit_logs WHEN NEW.action='invite_created' BEGIN SELECT RAISE(ABORT,'isolated invite audit failure');END");
  const result=await t.admin.createUserInvite(formRequest({email:'new@example.invalid',position_id:'staff-position'}),t.owner,'https://criminiops.com',t.env);
  assert.equal(result.status,503);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM business_invites').get().n,0);
});
await check('invite revocation never partially commits when its audit fails',async t=>{
  t.insert('business_invites',{id:'invite',business_id:'a',email:'new@example.invalid',email_normalized:'new@example.invalid',invite_code:'ISOLATED-INVITE',role:'staff',permission_template:'staff',invited_by:'owner',created_at:now,expires_at:now+3600});
  t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON account_audit_logs WHEN NEW.action='invite_revoked' BEGIN SELECT RAISE(ABORT,'isolated revoke audit failure');END");
  assert.equal((await t.admin.revokeUserInvite(formRequest({invite_id:'invite'}),t.owner)).status,503);
  assert.equal(t.sqlite.prepare("SELECT revoked_at FROM business_invites WHERE id='invite'").get().revoked_at,null);
});
await check('invite creation rejects forged owner metadata for an ordinary employee',async t=>{
  assert.equal((await t.admin.createUserInvite(formRequest({email:'new@example.invalid',position_id:'staff-position'}),{...t.owner,userId:'employee'},'https://criminiops.com',t.env)).status,403);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM business_invites').get().n,0);
});
await check('HR copy-policy save and audit roll back together',async t=>{
  t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON account_audit_logs WHEN NEW.action='business_i9_policy_updated' BEGIN SELECT RAISE(ABORT,'isolated policy audit failure');END");
  assert.equal((await t.admin.saveBusinessHrSettings(formRequest({retain_i9_document_copies:1}),t.owner)).status,503);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM business_hr_settings').get().n,0);
});
async function holdFirstBatch(t,operation,during) {
  const batch=t.db.batch;let release,started;const held=new Promise(resolve=>release=resolve),ready=new Promise(resolve=>started=resolve);let first=true;
  t.db.batch=async statements=>{if(first){first=false;started();await held;}return batch(statements);};
  const pending=operation();pending.catch(()=>{});await ready;
  try{await during();}finally{release();}
  return pending;
}
await check('two standard-form installers cannot create duplicate form keys',async t=>{
  const install=()=>t.admin.installStandardEmployeeOnboardingTemplate(t.packet(),t.owner);
  assert.equal((await holdFirstBatch(t,install,async()=>{assert.equal((await install()).success,true);})).status,409);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_onboarding_template_items').get().n,4);
  assert.equal(t.sqlite.prepare('SELECT COUNT(DISTINCT form_key) n FROM employee_onboarding_template_items').get().n,4);
});
await check('structured forms encrypt data and keep profile and compliance metadata consistent',async t=>{
  const before=t.queryCount;assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env)).success,true);
  const item=t.sqlite.prepare('SELECT * FROM employee_onboarding_items').get(),vault=t.sqlite.prepare('SELECT * FROM employee_sensitive_record_vault').get();
  assert.equal(item.status,'submitted');assert.ok(!item.form_payload.includes('1 Example Lane'));assert.ok(!vault.encrypted_payload.includes('Updated name'));
  assert.equal(t.sqlite.prepare('SELECT real_name FROM employee_profiles').get().real_name,'Updated name');assert.equal(t.sqlite.prepare('SELECT status FROM employee_compliance_documents').get().status,'submitted');
  const state=await t.admin.loadEmployeeOnboarding(t.db,'employee','a',{env:t.env,actorUserId:'employee',actorSessionId:'employee-session'});
  assert.equal(JSON.parse(state.items[0].form_payload).legal_name,'Updated name');assert.ok(t.queryCount-before<=24,'bounded form save and authorized read');
});
await check('competing same-second form saves cannot silently overwrite the winner',async t=>{
  const save=name=>t.admin.submitEmployeeOnboardingItem(t.form({legal_name:name}),t.employee,t.env);
  assert.equal((await holdFirstBatch(t,()=>save('Older'),async()=>{assert.equal((await save('Winner')).success,true);})).status,409);
  assert.equal(t.sqlite.prepare('SELECT real_name FROM employee_profiles').get().real_name,'Winner');
  const state=await t.admin.loadEmployeeOnboarding(t.db,'employee','a',{env:t.env,actorUserId:'employee',actorSessionId:'employee-session'});assert.equal(JSON.parse(state.items[0].form_payload).legal_name,'Winner');
});
await check('personal and emergency form saves do not erase each other profile columns',async t=>{
  t.insert('employee_onboarding_items',{id:'emergency',package_id:'packet',business_id:'a',user_id:'employee',item_type:'form',form_key:'emergency_contact',title:'Emergency contact',created_at:now});
  const emergency=()=>t.admin.submitEmployeeOnboardingItem(t.form({item_id:'emergency',emergency_contact_name:'New contact',emergency_contact_phone:'2025550122',emergency_contact_relationship:'Friend'}),t.employee,t.env);
  const result=await holdFirstBatch(t,emergency,async()=>{assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env)).success,true);});
  if(result.status===409)assert.equal((await emergency()).success,true);else assert.equal(result.success,true);
  const profile=t.sqlite.prepare('SELECT * FROM employee_profiles').get();assert.equal(profile.real_name,'Updated name');assert.equal(profile.emergency_contact_name,'New contact');
});
await check('payroll saves keep bank references encrypted without editing ordinary profile fields',async t=>{
  t.sqlite.exec("UPDATE employee_onboarding_items SET form_key='payroll_setup',title='Payroll setup'");
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form({worker_classification:'employee',start_date:'2026-11-01',pay_type:'hourly',direct_deposit_authorized:1,bank_name:'Fixture bank',routing_last_four:'1234',account_last_four:'5678'}),t.employee,t.env)).success,true);
  const state=await t.admin.loadEmployeeOnboarding(t.db,'employee','a',{env:t.env,actorUserId:'employee',actorSessionId:'employee-session'});
  assert.equal(JSON.parse(state.items[0].form_payload).bank_name,'Fixture bank');assert.equal(t.sqlite.prepare('SELECT real_name FROM employee_profiles').get().real_name,'Previous name');
});
await check('acknowledgement requires explicit confirmation and typed name without HR payload writes',async t=>{
  t.sqlite.exec("UPDATE employee_onboarding_items SET item_type='acknowledgement',form_key=''");
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env)).status,400);
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form({acknowledged:1,signed_name:''}),t.employee,t.env)).status,400);
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form({acknowledged:1}),t.employee,t.env)).success,true);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_sensitive_record_vault').get().n,0);
});
await check('returned packets can be corrected, resubmitted and accepted exactly once',async t=>{
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env)).success,true);
  assert.equal((await t.admin.submitEmployeeOnboardingPacket(t.packet(),t.employee)).success,true);
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env)).status,400);
  assert.equal((await t.admin.returnEmployeeOnboardingPackage(t.packet({manager_note:'Please correct your address.'}),t.owner)).success,true);
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form({address_line_1:'2 Corrected Lane'}),t.employee,t.env)).success,true);
  assert.equal((await t.admin.submitEmployeeOnboardingPacket(t.packet(),t.employee)).success,true);
  assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).success,true);
  assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).status,400);
  assert.equal((await t.admin.returnEmployeeOnboardingPackage(t.packet({manager_note:'Cannot reopen'}),t.owner)).status,400);
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env)).status,400);
  const packet=t.sqlite.prepare('SELECT * FROM employee_onboarding_packages').get();assert.equal(packet.status,'approved');assert.ok(packet.locked_at);
  assert.equal(t.sqlite.prepare('SELECT status FROM employee_compliance_documents').get().status,'approved');assert.equal(t.sqlite.prepare('SELECT employment_status FROM employee_employment_records').get().employment_status,'active');
  const audit=t.sqlite.prepare("SELECT metadata_json FROM account_audit_logs WHERE action='employee_onboarding_packet_returned'").get();assert.ok(!audit.metadata_json.includes('Please correct'));
});
await check('acceptance preserves an immutable encrypted version when a replacement packet changes the profile',async t=>{
  await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env);await t.admin.submitEmployeeOnboardingPacket(t.packet(),t.employee);assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).success,true);
  const snapshot=t.sqlite.prepare('SELECT * FROM employee_onboarding_sensitive_snapshots').get();
  assert.equal((await t.send()).success,true);const next=t.sqlite.prepare('SELECT id,version,supersedes_package_id FROM employee_onboarding_packages WHERE id<>?').get('packet');
  assert.equal(next.version,2);assert.equal(next.supersedes_package_id,'packet');
  const item=t.sqlite.prepare("SELECT id FROM employee_onboarding_items WHERE package_id=? AND form_key='personal_information'").get(next.id);
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form({item_id:item.id,legal_name:'Later name'}),t.employee,t.env)).success,true);
  assert.deepEqual(t.sqlite.prepare('SELECT * FROM employee_onboarding_sensitive_snapshots').get(),snapshot);
  const decoded=await t.load('src/lib/server/sensitive.ts').decryptSensitiveJsonPayload(t.env,snapshot,{businessId:'a',userId:'employee',recordScope:'personal',recordType:'profile'});assert.equal(decoded.legal_name,'Updated name');
  assert.equal(t.sqlite.prepare("SELECT status FROM employee_onboarding_packages WHERE id='packet'").get().status,'approved');
});
await check('late snapshot failure rolls all acceptance writes and audits back',async t=>{
  await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env);await t.admin.submitEmployeeOnboardingPacket(t.packet(),t.employee);
  const before=t.sqlite.prepare('SELECT COUNT(*) n FROM account_audit_logs').get().n;
  t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON employee_onboarding_sensitive_snapshots BEGIN SELECT RAISE(ABORT,'isolated snapshot failure');END");
  assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).status,503);
  assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_packages').get().status,'submitted');assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_items').get().status,'submitted');
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM account_audit_logs').get().n,before);assert.equal(t.sqlite.prepare('SELECT status FROM employee_sensitive_record_vault').get().status,'active');
});
await check('an accepted legacy packet without its snapshot never falls back to a newer vault',async t=>{
  await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env);t.sqlite.exec("UPDATE employee_onboarding_packages SET status='approved',locked_at=1");
  const state=await t.admin.loadEmployeeOnboarding(t.db,'employee','a',{env:t.env,actorUserId:'employee',actorSessionId:'employee-session'});assert.ok(!state.items[0].form_payload.includes('Updated name'));assert.equal(state.items[0].sensitive_redacted,true);
});
await check('hydration failure is read-safe and leaves profile-backed forms pending',async t=>{
  t.sqlite.exec("UPDATE employee_profiles SET phone='2025550111',birthday='1990-03-04',address_line_1='1 Lane',city='Example',state='CO',postal_code='80000';CREATE TRIGGER fixture_failure BEFORE INSERT ON employee_compliance_documents BEGIN SELECT RAISE(ABORT,'isolated hydration failure');END");
  const state=await t.admin.loadEmployeeOnboarding(t.db,'employee','a',{env:t.env,actorUserId:'employee',actorSessionId:'employee-session'});assert.equal(state.items[0].status,'pending');assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_sensitive_record_vault').get().n,0);
});
for(const kind of ['submit','approve','return']) {
  await check(kind+' rejects access removed immediately before commit',async t=>{
    t.ready();if(kind==='submit')t.sqlite.exec("UPDATE employee_onboarding_packages SET status='in_progress'");
    const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.prepare('UPDATE business_users SET is_active=0 WHERE user_id=?').run(kind==='submit'?'employee':'owner');return batch(statements);};
    const result=kind==='submit'?await t.admin.submitEmployeeOnboardingPacket(t.packet(),t.employee):kind==='approve'?await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner):await t.admin.returnEmployeeOnboardingPackage(t.packet({manager_note:'Correction'}),t.owner);
    assert.equal(result.status,409);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM account_audit_logs').get().n,0);assert.equal(t.events.length,0);
  });
  await check(kind+' recovers a lost successful commit response without duplicate events',async t=>{
    t.ready();if(kind==='submit')t.sqlite.exec("UPDATE employee_onboarding_packages SET status='in_progress'");
    const batch=t.db.batch;t.db.batch=async statements=>{await batch(statements);throw Error('isolated lost response');};
    const result=kind==='submit'?await t.admin.submitEmployeeOnboardingPacket(t.packet(),t.employee):kind==='approve'?await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner):await t.admin.returnEmployeeOnboardingPackage(t.packet({manager_note:'Correction'}),t.owner);
    assert.equal(result.success,true);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM account_audit_logs').get().n,1);assert.equal(t.events.length,1);
  });
}
await check('competing acceptance and return cannot both succeed or unlock an accepted packet',async t=>{
  t.ready();const result=await holdFirstBatch(t,()=>t.admin.returnEmployeeOnboardingPackage(t.packet({manager_note:'Correction'}),t.owner),async()=>{assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).success,true);});
  assert.equal(result.status,409);assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_packages').get().status,'approved');assert.equal(t.events.length,1);
});
await check('final submit checks every item again at commit instead of relying on stale counts',async t=>{
  t.ready();t.sqlite.exec("UPDATE employee_onboarding_packages SET status='in_progress'");const batch=t.db.batch;
  t.db.batch=async statements=>{t.sqlite.exec("UPDATE employee_onboarding_items SET status='needs_changes'");return batch(statements);};
  assert.equal((await t.admin.submitEmployeeOnboardingPacket(t.packet(),t.employee)).status,409);assert.equal(t.sqlite.prepare('SELECT status FROM employee_onboarding_packages').get().status,'in_progress');
});
await check('old packet IDs cannot overwrite a newer version or become the latest through updated_at',async t=>{
  t.insert('employee_onboarding_packages',{id:'newer',business_id:'a',user_id:'employee',status:'sent',version:2,sent_at:now,updated_at:now-1});
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.form(),t.employee,t.env)).status,409);
  t.ready();assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).status,409);
  const state=await t.admin.loadEmployeeOnboarding(t.db,'employee','a',{env:t.env,actorUserId:'employee',actorSessionId:'employee-session'});assert.equal(state.package.id,'newer');
});
await check('HR review denies foreign IDs and an explicitly restricted manager despite forged owner metadata',async t=>{
  t.ready();assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),{...t.owner,businessId:'b',userId:'foreign'})).status,404);
  for(const [permission_key,is_enabled] of [['view_sensitive_employee_data',0],['hr_sensitive_access',1]])t.insert('employee_role_permissions',{business_id:'a',user_id:'manager',permission_key,is_enabled,updated_at:now});
  assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),{...t.owner,userId:'manager'})).status,403);
});
await check('owner packets remain optional and are created only on the explicit send action',async t=>{
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_onboarding_packages WHERE user_id='owner'").get().n,0);
  assert.equal((await t.admin.loadEmployeeOnboarding(t.db,'owner','a',{env:t.env,actorUserId:'owner'})).package,null);
  assert.equal((await t.admin.sendEmployeeOnboardingPackage(formRequest({user_id:'owner'}),t.owner,'https://criminiops.com',t.env)).success,true);
  assert.equal(t.sqlite.prepare("SELECT employment_type FROM employee_employment_records WHERE user_id='owner'").get().employment_type,'owner');
  const dashboard=await t.admin.loadEmployeeOnboardingDashboard(t.db,'a');assert.ok(dashboard.some(row=>row.user_id==='owner'&&row.package_status==='sent'));
});
await check('I-9 is not requested in new employee packets or recreated by standard setup',async t=>{
  assert.ok(!t.admin.buildEmployeeOnboardingRecommendations().some(item=>item.title.includes('I-9')));
  t.clear();t.insert('employee_onboarding_template_items',{id:'i9',business_id:'a',item_type:'document',form_key:'federal_i9',title:'Federal I-9',created_at:now,updated_at:now});
  assert.equal((await t.send()).success,true);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_onboarding_items WHERE form_key='federal_i9'").get().n,0);
  assert.ok(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_onboarding_items WHERE form_key='federal_w4'").get().n);
  assert.equal((await t.admin.createEmployeeOnboardingTemplateItem(formRequest({form_key:'federal_i9',item_type:'document',title:'I-9'}),t.owner)).status,400);
});
await check('packet review does not misreport an unsubmitted I-9 as accepted',async t=>{
  t.ready();t.insert('employee_onboarding_items',{id:'i9',package_id:'packet',business_id:'a',user_id:'employee',item_type:'document',form_key:'federal_i9',title:'Federal I-9',status:'pending',created_at:now});
  assert.equal((await t.admin.approveEmployeeOnboardingPackage(t.packet(),t.owner)).success,true);
  assert.equal(t.sqlite.prepare("SELECT status FROM employee_onboarding_items WHERE id='i9'").get().status,'pending');
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_i9_verifications').get().n,0);
});
await check('saved invitation departments and position are rechecked at commit',async t=>{
  const batch=t.db.batch; t.db.batch=async statements=>{t.sqlite.exec("UPDATE business_positions SET base_template='general_manager',account_type='manager' WHERE id='staff-position'");return batch(statements);};
  assert.equal((await t.admin.createUserInvite(formRequest({email:'new@example.invalid',position_id:'staff-position'}),t.owner,'https://criminiops.com',t.env)).status,409);assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM business_invites').get().n,0);
});
await check('invitation revoke rejects acceptance that wins the race',async t=>{
  t.insert('business_invites',{id:'invite',business_id:'a',email:'new@example.invalid',email_normalized:'new@example.invalid',invite_code:'ISOLATED-INVITE',role:'staff',permission_template:'staff',invited_by:'owner',created_at:now});
  const batch=t.db.batch;t.db.batch=async statements=>{t.sqlite.exec("UPDATE business_invites SET used_at=1,used_by_user_id='employee'");return batch(statements);};
  assert.equal((await t.admin.revokeUserInvite(formRequest({invite_id:'invite'}),t.owner)).status,409);assert.equal(t.sqlite.prepare('SELECT revoked_at FROM business_invites').get().revoked_at,null);
});
await check('default packet sending has bounded D1 work and no per-item network calls',async t=>{
  t.clear();const before=t.queryCount;assert.equal((await t.send()).success,true);assert.ok(t.queryCount-before<=35,'default packet send query budget');assert.equal(t.emails.length,1);assert.equal(t.events.length,1);
});
await check('manager packet overview counts only current versions without losing retained history',async t=>{
  t.insert('employee_onboarding_packages',{id:'archived',business_id:'a',user_id:'employee',status:'approved',sent_at:now-1,updated_at:now+1000,version:1});
  t.sqlite.exec("UPDATE employee_onboarding_packages SET version=2 WHERE id='packet'");
  t.insert('employee_onboarding_items',{id:'old-item',package_id:'archived',business_id:'a',user_id:'employee',item_type:'document',title:'Archived',status:'approved',created_at:now-1});
  const rows=await t.admin.loadEmployeeOnboardingDashboard(t.db,'a');const row=rows.find(row=>row.user_id==='employee');assert.equal(row.package_id,'packet');assert.equal(row.total_items,1);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_onboarding_packages').get().n,2);
});
for(const template of ['hr_manager','hr_consultant','consultant','contractor']) {
  await check(template+' respects its actual review and sensitive-access defaults',async t=>{
    t.ready();t.sqlite.prepare("UPDATE business_users SET role='external',permission_template=? WHERE user_id='manager'").run(template);
    const result=await t.admin.approveEmployeeOnboardingPackage(t.packet(),{...t.owner,userId:'manager',sessionId:'manager-session'});
    if(template==='hr_manager'||template==='hr_consultant')assert.equal(result.success,true);else assert.equal(result.status,403);
  });
}
await check('denied HR readers receive no correction notes or private source metadata from current or historical packets',async t=>{
  t.sqlite.exec("UPDATE employee_onboarding_items SET manager_note='PRIVATE ITEM NOTE',source_file_url='/api/documents/media/PRIVATE SOURCE',source_file_name='PRIVATE ID.pdf';UPDATE employee_onboarding_packages SET manager_note='PRIVATE PACKET NOTE'");
  t.insert('employee_onboarding_packages',{id:'historical',business_id:'a',user_id:'employee',status:'approved',manager_note:'PRIVATE HISTORY NOTE',sent_at:now-1,updated_at:now-1});
  const state=await t.admin.loadEmployeeOnboarding(t.db,'employee','a',{env:t.env,actorUserId:'foreign',actorBusinessRole:'owner'});
  assert.ok(!JSON.stringify(state).includes('PRIVATE'));assert.equal(state.items[0].source_file_url,'');assert.equal(state.items[0].source_file_name,'');
});
function scheduleAccessFixture(t) {
  for (const business of ['a', 'b']) for (const department of ['Kitchen', 'Service']) {
    t.insert('schedule_departments',{id:business+'-'+department,business_id:business,name:department,created_at:now,updated_at:now});
    t.insert('schedule_role_definitions',{id:business+'-'+department,business_id:business,department,role_name:'Team',created_at:now,updated_at:now});
  }
  t.insert('business_users',{business_id:'b',user_id:'employee',role:'staff',permission_template:'staff',created_at:now,updated_at:now});
  t.insert('user_schedule_departments',{business_id:'b',user_id:'employee',department:'Kitchen',updated_at:now});
  t.insert('user_schedule_roles',{business_id:'b',user_id:'employee',role_definition_id:'b-Kitchen',updated_at:now});
}
const scheduleDepartmentRequest = (user = 'employee', department = 'Kitchen') => formRequest({user_id:user,department});
const scheduleManager = t => ({...t.owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'});
function scheduleRace(t, mutation) {
  const prepare=t.db.prepare, batch=t.db.batch; let interrupted=false;
  const apply=()=>{if(!interrupted){interrupted=true;t.sqlite.exec(mutation);}};
  t.db.prepare=sql=>{const statement=prepare(sql);if(/(?:INSERT INTO|DELETE FROM) user_schedule_departments/.test(sql)){
    const run=statement.run;statement.run=async()=>{apply();return run();};
  }return statement;};
  t.db.batch=async statements=>{apply();return batch(statements);};
  return ()=>interrupted;
}
await check('schedule department assignment and removal retain other restaurant and department data',async t=>{
  scheduleAccessFixture(t);
  t.insert('user_schedule_departments',{business_id:'a',user_id:'employee',department:'Service',updated_at:now});
  t.insert('user_schedule_roles',{business_id:'a',user_id:'employee',role_definition_id:'a-Service',updated_at:now});
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest(),t.owner)).success,true);
  t.insert('user_schedule_roles',{business_id:'a',user_id:'employee',role_definition_id:'a-Kitchen',updated_at:now});
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest(),t.owner)).success,true);
  assert.deepEqual(t.sqlite.prepare("SELECT business_id,department FROM user_schedule_departments WHERE user_id='employee' ORDER BY business_id,department").all().map(row=>({...row})),
    [{business_id:'a',department:'Service'},{business_id:'b',department:'Kitchen'}]);
  assert.deepEqual(t.sqlite.prepare("SELECT business_id,role_definition_id FROM user_schedule_roles WHERE user_id='employee' ORDER BY business_id,role_definition_id").all().map(row=>({...row})),
    [{business_id:'a',role_definition_id:'a-Service'},{business_id:'b',role_definition_id:'b-Kitchen'}]);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE business_id='a' AND target_user_id='employee' AND action='employee_schedule_department_updated'").get().n,2);
});
await check('department-limited managers retain access only to their own departments',async t=>{
  scheduleAccessFixture(t);
  t.insert('user_schedule_departments',{business_id:'a',user_id:'manager',department:'Kitchen',updated_at:now});
  const manager=scheduleManager(t);
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest('employee','Service'),manager)).status,403);
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest('foreign','Kitchen'),manager)).status,404);
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest(),manager)).success,true);
});
await check('manager and owner hierarchy remains enforced for department access',async t=>{
  scheduleAccessFixture(t);
  t.insert('employee_role_permissions',{business_id:'a',user_id:'manager',permission_key:'manage_managers',is_enabled:0,updated_at:now});
  const manager=scheduleManager(t);
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest('owner'),manager)).status,403);
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest('manager'),manager)).status,403);
});
for(const [label,mutation] of [
  ['session revocation',"UPDATE sessions SET revoked_at=1 WHERE id='manager-session'"],
  ['permission revocation',"INSERT INTO employee_role_permissions(business_id,user_id,permission_key,is_enabled,updated_at) VALUES('a','manager','manage_schedule',0,1)"],
  ['feature disabled',"INSERT INTO app_feature_flags_business(business_id,feature_key,mode,updated_at) VALUES('a','scheduling','off',1)"],
  ['target role change',"UPDATE business_users SET role='owner' WHERE business_id='a' AND user_id='employee'"],
  ['target removal',"UPDATE business_users SET is_active=0 WHERE business_id='a' AND user_id='employee'"],
  ['department deactivation',"UPDATE schedule_departments SET is_active=0 WHERE id='a-Kitchen'"],
  ['manager scope change',"DELETE FROM user_schedule_departments WHERE business_id='a' AND user_id='manager';INSERT INTO user_schedule_departments(business_id,user_id,department,updated_at) VALUES('a','manager','Service',1)"]
]) await check('department assignment rejects concurrent '+label,async t=>{
  scheduleAccessFixture(t);
  t.insert('user_schedule_departments',{business_id:'a',user_id:'manager',department:'Kitchen',updated_at:now});
  const interrupted=scheduleRace(t,mutation);
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest(),scheduleManager(t))).status,409);
  assert.equal(interrupted(),true);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM user_schedule_departments WHERE business_id='a' AND user_id='employee'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_schedule_department_updated'").get().n,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM user_schedule_departments WHERE business_id='b' AND user_id='employee'").get().n,1);
});
await check('department assignment rejects a competing assignment',async t=>{
  scheduleAccessFixture(t);
  const interrupted=scheduleRace(t,"INSERT INTO user_schedule_departments(business_id,user_id,department,updated_at) VALUES('a','employee','Kitchen',1)");
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest(),t.owner)).status,409);
  assert.equal(interrupted(),true);
  assert.equal(t.sqlite.prepare("SELECT updated_at FROM user_schedule_departments WHERE business_id='a' AND user_id='employee' AND department='Kitchen'").get().updated_at,1);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_schedule_department_updated'").get().n,0);
});
await check('department removal rejects a concurrent change to affected schedule roles',async t=>{
  scheduleAccessFixture(t);
  t.insert('user_schedule_departments',{business_id:'a',user_id:'employee',department:'Kitchen',updated_at:now});
  t.insert('user_schedule_roles',{business_id:'a',user_id:'employee',role_definition_id:'a-Kitchen',updated_at:now});
  const interrupted=scheduleRace(t,"UPDATE user_schedule_roles SET updated_at=updated_at+1 WHERE business_id='a' AND user_id='employee' AND role_definition_id='a-Kitchen'");
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest(),t.owner)).status,409);
  assert.equal(interrupted(),true);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM user_schedule_departments WHERE business_id='a' AND user_id='employee'").get().n,1);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM user_schedule_roles WHERE business_id='a' AND user_id='employee'").get().n,1);
});
await check('department changes roll back when their audit receipt fails',async t=>{
  scheduleAccessFixture(t);
  t.sqlite.exec("CREATE TRIGGER fixture_schedule_audit_failure BEFORE INSERT ON account_audit_logs WHEN NEW.action='employee_schedule_department_updated' BEGIN SELECT RAISE(ABORT,'isolated audit failure');END");
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest(),t.owner)).status,503);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM user_schedule_departments WHERE business_id='a' AND user_id='employee'").get().n,0);
});
await check('department removal and its audit roll back when role cleanup fails',async t=>{
  scheduleAccessFixture(t);
  t.insert('user_schedule_departments',{business_id:'a',user_id:'employee',department:'Kitchen',updated_at:now});
  t.insert('user_schedule_roles',{business_id:'a',user_id:'employee',role_definition_id:'a-Kitchen',updated_at:now});
  t.sqlite.exec("CREATE TRIGGER fixture_schedule_role_failure BEFORE DELETE ON user_schedule_roles WHEN OLD.business_id='a' BEGIN SELECT RAISE(ABORT,'isolated role failure');END");
  assert.equal((await t.admin.toggleScheduleDepartmentApproval(scheduleDepartmentRequest(),t.owner)).status,503);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM user_schedule_departments WHERE business_id='a' AND user_id='employee'").get().n,1);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM user_schedule_roles WHERE business_id='a' AND user_id='employee'").get().n,1);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_schedule_department_updated'").get().n,0);
});
await check('People and onboarding packet loaders reuse the tenant roster query',async t=>{
  const countRosterReads=async run=>{
    let rosterReads=0;
    const tracedDb={
      prepare(sql){
        if(/FROM business_users bu\s+JOIN users u ON u\.id = bu\.user_id/i.test(sql))rosterReads++;
        return t.db.prepare(sql);
      },
      batch(statements){return t.db.batch(statements);}
    };
    await run(tracedDb);
    return rosterReads;
  };
  const peopleRoute=t.load('src/routes/admin/users/+page.server.ts');
  const onboardingRoute=t.load('src/routes/admin/onboarding/+page.server.ts');
  const locals={...t.owner,DB:null};
  assert.equal(await countRosterReads(db=>peopleRoute.load({locals:{...locals,DB:db},url:new URL('https://criminiops.com/admin/users?view=overview')})),1);
  assert.equal(await countRosterReads(db=>onboardingRoute.load({locals:{...locals,DB:db},url:new URL('https://criminiops.com/admin/onboarding?view=packets')})),1);
});
if(failures.length){console.error(failures.length+' lifecycle checks failed');process.exitCode=1;}
