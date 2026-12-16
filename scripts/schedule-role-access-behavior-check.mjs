import assert from 'node:assert/strict';
import { createTestD1, loadServerModules } from './helpers/test-d1.mjs';

const now = Math.floor(Date.now() / 1000), failures = [];
function fixture() {
  const test = createTestD1(), { db, sqlite } = test;
  const insert = (table, row) => { const keys = Object.keys(row); sqlite.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?')})`).run(...Object.values(row)); };
  for (const id of ['a','b']) insert('businesses', {id, name:id, slug:id, status:'active', created_at:now, updated_at:now});
  for (const [id,business,role] of [['owner','a','owner'],['manager','a','manager'],['employee','a','staff'],['foreign','b','owner']]) {
    insert('users', {id,email:id+'@example.invalid',email_normalized:id+'@example.invalid',created_at:now,updated_at:now});
    insert('sessions',{id:id+'-session',user_id:id,session_token_hash:id+'-hash',created_at:now,last_seen_at:now,expires_at:now+3600});
    insert('business_users',{business_id:business,user_id:id,role,permission_template:role==='manager'?'general_manager':role,created_at:now,updated_at:now});
  }
  for (const business of ['a','b']) for (const department of ['Kitchen','Service']) {
    insert('schedule_departments',{id:business+'-'+department,business_id:business,name:department,created_at:now,updated_at:now});
    insert('schedule_role_definitions',{id:business+'-'+department,business_id:business,department,role_name:'Team',created_at:now,updated_at:now});
  }
  insert('schedule_role_definitions',{id:'a-Chef',business_id:'a',department:'Kitchen',role_name:'Chef',created_at:now,updated_at:now});
  insert('business_users',{business_id:'b',user_id:'employee',role:'staff',permission_template:'staff',created_at:now,updated_at:now});
  for (const [business,user,department] of [['a','employee','Kitchen'],['a','employee','Service'],['a','manager','Kitchen'],['b','employee','Kitchen']])
    insert('user_schedule_departments',{business_id:business,user_id:user,department,updated_at:now});
  for (const [business,role] of [['a','a-Kitchen'],['a','a-Service'],['b','b-Kitchen']])
    insert('user_schedule_roles',{business_id:business,user_id:'employee',role_definition_id:role,updated_at:now});
  for (const business of ['a','b']) insert('user_schedule_role_settings',{business_id:business,user_id:'employee',restrict_to_selected:1,updated_at:now,updated_by:business==='a'?'owner':'foreign'});
  const events=[];
  const load=loadServerModules({'#lib/server/observability.ts':{logOperationalError(){},logOperationalEvent(){}},'#lib/server/operationalEvents.ts':{async recordOperationalEventBestEffort(db,event){events.push(event);}}});
  const env={DB:db,APP_BASE_URL:'https://criminiops.com'};
  const owner={DB:db,env,userId:'owner',sessionId:'owner-session',businessId:'a',businessRole:'owner',businessPermissionTemplate:'owner',userRole:'admin'};
  const manager={...owner,userId:'manager',sessionId:'manager-session',businessRole:'manager',businessPermissionTemplate:'general_manager'};
  const save=load('src/lib/server/schedules.ts').saveUserScheduleRoleAccess;
  return {...test, get queryCount(){return test.queryCount;}, insert, load, owner,manager,save,events};
}
function request({target='employee',mode='1',roles=[]}={}) {
  const body=new FormData();body.set('user_id',target);body.set('restrict_to_selected',mode);for(const role of roles)body.append('role_ids',role);
  return new Request('https://criminiops.com/admin/users/employee',{method:'POST',body,headers:{origin:'https://criminiops.com'}});
}
const rows=t=>t.sqlite.prepare("SELECT business_id,role_definition_id FROM user_schedule_roles WHERE user_id='employee' ORDER BY business_id,role_definition_id").all().map(row=>({...row}));
const mode=t=>t.sqlite.prepare("SELECT restrict_to_selected,updated_at,updated_by FROM user_schedule_role_settings WHERE business_id='a' AND user_id='employee'").get();
const audit=t=>t.sqlite.prepare("SELECT actor_user_id,target_user_id FROM account_audit_logs WHERE action='employee_schedule_roles_updated'").all().map(row=>({...row}));
const initial=[{business_id:'a',role_definition_id:'a-Kitchen'},{business_id:'a',role_definition_id:'a-Service'},{business_id:'b',role_definition_id:'b-Kitchen'}];
async function check(label, run) { const t=fixture();try{await run(t);assert.deepEqual(t.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);console.log('PASS '+label);}catch(error){failures.push(label);console.error('FAIL '+label+': '+error.message);}finally{t.close();} }
function beforeBatch(t, mutation) { const original=t.db.batch;let invoked=false;t.db.batch=async statements=>{if(!invoked){invoked=true;t.sqlite.exec(mutation);}return original(statements);};return()=>invoked; }
await check('limited manager changes only allowed department and keeps other tenant and global setting',async t=>{
  const previous={...mode(t)};assert.equal((await t.save(request({roles:['a-Chef']}),t.manager)).success,true);
  assert.deepEqual(rows(t),[{business_id:'a',role_definition_id:'a-Chef'},{business_id:'a',role_definition_id:'a-Service'},{business_id:'b',role_definition_id:'b-Kitchen'}]);
  assert.deepEqual({...mode(t)},previous);assert.deepEqual(audit(t),[{actor_user_id:'manager',target_user_id:'employee'}]);
});
await check('limited manager can clear own selections without clearing other departments',async t=>{
  assert.equal((await t.save(request(),t.manager)).success,true);assert.deepEqual(rows(t),[{business_id:'a',role_definition_id:'a-Service'},{business_id:'b',role_definition_id:'b-Kitchen'}]);
});
await check('limited manager cannot change global selected mode to all',async t=>{
  assert.equal((await t.save(request({mode:'0'}),t.manager)).status,403);assert.equal(mode(t).restrict_to_selected,1);assert.deepEqual(rows(t),initial);assert.equal(audit(t).length,0);
});
await check('limited manager cannot alter all mode or selections',async t=>{
  t.sqlite.exec("UPDATE user_schedule_role_settings SET restrict_to_selected=0 WHERE business_id='a' AND user_id='employee'");
  assert.equal((await t.save(request({roles:['a-Chef']}),t.manager)).status,403);assert.equal(mode(t).restrict_to_selected,0);assert.deepEqual(rows(t),initial);assert.equal(audit(t).length,0);
});
await check('limited manager cannot submit another department',async t=>{
  assert.equal((await t.save(request({roles:['a-Service']}),t.manager)).status,403);assert.deepEqual(rows(t),initial);
});
await check('limited manager cannot edit a target outside their departments',async t=>{
  t.sqlite.exec("DELETE FROM user_schedule_departments WHERE business_id='a' AND user_id='employee' AND department='Kitchen'");
  assert.equal((await t.save(request(),t.manager)).status,403);assert.deepEqual(rows(t),initial);
});
await check('owner may change global mode and selected roles without touching another restaurant',async t=>{
  assert.equal((await t.save(request({roles:['a-Chef','a-Service']}),t.owner)).success,true);
  assert.deepEqual(rows(t),[{business_id:'a',role_definition_id:'a-Chef'},{business_id:'a',role_definition_id:'a-Service'},{business_id:'b',role_definition_id:'b-Kitchen'}]);
  assert.equal((await t.save(request({mode:'0'}),t.owner)).success,true);assert.equal(mode(t).restrict_to_selected,0);assert.deepEqual(rows(t),[{business_id:'b',role_definition_id:'b-Kitchen'}]);assert.equal(audit(t).length,2);
});
await check('manager with full department access can change global mode',async t=>{
  t.sqlite.exec("DELETE FROM user_schedule_departments WHERE business_id='a' AND user_id='manager'");assert.equal((await t.save(request({mode:'0'}),t.manager)).success,true);assert.equal(mode(t).restrict_to_selected,0);
});
await check('manager hierarchy and restaurant membership are enforced',async t=>{
  t.sqlite.exec("INSERT INTO employee_role_permissions(business_id,user_id,permission_key,is_enabled,updated_at) VALUES('a','manager','manage_managers',0,1)");
  assert.equal((await t.save(request({target:'owner'}),t.manager)).status,403);assert.equal((await t.save(request({target:'manager'}),t.manager)).status,403);assert.equal((await t.save(request({target:'foreign'}),t.manager)).status,404);
});
for (const [label,mutation] of [
  ['session revoked',"UPDATE sessions SET revoked_at=1 WHERE id='manager-session'"],
  ['schedule permission revoked',"INSERT INTO employee_role_permissions(business_id,user_id,permission_key,is_enabled,updated_at) VALUES('a','manager','manage_schedule',0,1)"],
  ['feature disabled',"INSERT INTO app_feature_flags_business(business_id,feature_key,mode,updated_at) VALUES('a','scheduling','off',1)"],
  ['target promoted',"UPDATE business_users SET role='owner' WHERE business_id='a' AND user_id='employee'"],
  ['target removed',"UPDATE business_users SET is_active=0 WHERE business_id='a' AND user_id='employee'"],
  ['manager scope changed',"UPDATE user_schedule_departments SET department='Service' WHERE business_id='a' AND user_id='manager'"],
  ['target department changed',"DELETE FROM user_schedule_departments WHERE business_id='a' AND user_id='employee' AND department='Kitchen'"],
  ['selected definition deactivated',"UPDATE schedule_role_definitions SET is_active=0 WHERE id='a-Chef'"],
  ['role mode changed',"UPDATE user_schedule_role_settings SET restrict_to_selected=0 WHERE business_id='a' AND user_id='employee'"],
  ['selection changed',"INSERT INTO user_schedule_roles(business_id,user_id,role_definition_id,updated_at) VALUES('a','employee','a-Chef',1)"]
]) await check('concurrent '+label+' rejects stale save',async t=>{
  const interrupted=beforeBatch(t,mutation);assert.equal((await t.save(request({roles:['a-Chef']}),t.manager)).status,409);assert.equal(interrupted(),true);assert.equal(audit(t).length,0);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM user_schedule_roles WHERE business_id='b' AND user_id='employee' AND role_definition_id='b-Kitchen'").get().n,1);
});
for (const [label,trigger] of [
  ['audit',"CREATE TRIGGER fixture_fail BEFORE INSERT ON account_audit_logs WHEN NEW.action='employee_schedule_roles_updated' BEGIN SELECT RAISE(ABORT,'audit failure');END"],
  ['role deletion',"CREATE TRIGGER fixture_fail BEFORE DELETE ON user_schedule_roles WHEN OLD.business_id='a' BEGIN SELECT RAISE(ABORT,'delete failure');END"],
  ['role insertion',"CREATE TRIGGER fixture_fail BEFORE INSERT ON user_schedule_roles WHEN NEW.business_id='a' BEGIN SELECT RAISE(ABORT,'insert failure');END"]
]) await check(label+' failure rolls back selections and audit',async t=>{
  t.sqlite.exec(trigger);const before={...mode(t)};assert.equal((await t.save(request({roles:['a-Chef']}),t.manager)).status,503);assert.deepEqual(rows(t),initial);assert.deepEqual({...mode(t)},before);assert.equal(audit(t).length,0);
});
await check('explicitly assigned full-department manager changes the global mode',async t=>{
  t.insert('user_schedule_departments',{business_id:'a',user_id:'manager',department:'Service',updated_at:now});
  assert.equal((await t.save(request({mode:'0'}),t.manager)).success,true);assert.equal(mode(t).restrict_to_selected,0);
});
await check('revoked device rejects save at commit',async t=>{
  t.insert('devices',{id:'manager-device',user_id:'manager',created_at:now,updated_at:now});
  t.sqlite.exec("UPDATE sessions SET device_id='manager-device' WHERE id='manager-session'");
  beforeBatch(t,"UPDATE devices SET revoked_at=1 WHERE id='manager-device'");
  assert.equal((await t.save(request({roles:['a-Chef']}),t.manager)).status,409);assert.deepEqual(rows(t),initial);assert.equal(audit(t).length,0);
});
await check('full manager mode update failure rolls back deletion and audit',async t=>{
  t.sqlite.exec("CREATE TRIGGER fixture_setting_fail BEFORE UPDATE ON user_schedule_role_settings WHEN OLD.business_id='a' BEGIN SELECT RAISE(ABORT,'setting failure');END");
  const previous={...mode(t)};assert.equal((await t.save(request({mode:'0'}),t.owner)).status,503);assert.deepEqual(rows(t),initial);assert.deepEqual({...mode(t)},previous);assert.equal(audit(t).length,0);
});
await check('lost transaction response is recovered from the atomic receipt',async t=>{
  const original=t.db.batch;let first=true;t.db.batch=async statements=>{const result=await original(statements);if(first){first=false;throw Error('simulated lost response');}return result;};
  assert.equal((await t.save(request({roles:['a-Chef']}),t.manager)).success,true);assert.equal(audit(t).length,1);
  assert.deepEqual(rows(t),[{business_id:'a',role_definition_id:'a-Chef'},{business_id:'a',role_definition_id:'a-Service'},{business_id:'b',role_definition_id:'b-Kitchen'}]);
});
await check('role update uses bounded database statements as the selection grows',async t=>{
  assert.equal((await t.save(request({roles:['a-Chef']}),t.manager)).success,true);const start=t.queryCount;
  assert.equal((await t.save(request({roles:['a-Chef']}),t.manager)).success,true);const small=t.queryCount-start;
  const ids=[];for(let i=0;i<60;i++){const id='role-'+i;ids.push(id);t.insert('schedule_role_definitions',{id,business_id:'a',department:'Kitchen',role_name:'Role '+i,created_at:now,updated_at:now});}
  const before=t.queryCount;assert.equal((await t.save(request({roles:ids}),t.manager)).success,true);assert.equal(t.queryCount-before,small);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM user_schedule_roles WHERE business_id='a' AND user_id='employee'").get().n,61);
});
await check('employee record loader supplies scoped departments to the editor',async t=>{
  const route=t.load('src/routes/admin/users/[id]/+page.server.ts');const url=new URL('https://criminiops.com/admin/users/employee?section=employment');
  const page=await route.load({locals:t.manager,params:{id:'employee'},url,request:new Request(url)});
  assert.equal(page.canManageScheduleAssignments,true);assert.equal(page.canManageAllScheduleDepartments,false);
  assert.deepEqual(page.manageableScheduleDepartments,['Kitchen']);assert.deepEqual(page.scheduleRoleDepartments,['Kitchen']);
  const ownerPage=await route.load({locals:t.owner,params:{id:'employee'},url,request:new Request(url)});
  assert.equal(ownerPage.canManageAllScheduleDepartments,true);assert.deepEqual(ownerPage.scheduleRoleDepartments,['Kitchen','Service']);
});
await check('inactive departments do not grant a limited manager global mode access',async t=>{
  t.sqlite.exec("UPDATE schedule_departments SET is_active=0 WHERE business_id='a'");const previous={...mode(t)};
  assert.equal((await t.save(request({mode:'0'}),t.manager)).status,403);assert.deepEqual({...mode(t)},previous);assert.deepEqual(rows(t),initial);
  assert.equal((await t.save(request({mode:'0'}),t.owner)).success,true);assert.equal(mode(t).restrict_to_selected,0);
});
await check('custom scheduling permission does not grant non-managers global mode control',async t=>{
  t.insert('users',{id:'scheduler',email:'scheduler@example.invalid',email_normalized:'scheduler@example.invalid',created_at:now,updated_at:now});
  t.insert('sessions',{id:'scheduler-session',user_id:'scheduler',session_token_hash:'scheduler-hash',created_at:now,last_seen_at:now,expires_at:now+3600});
  t.insert('business_users',{business_id:'a',user_id:'scheduler',role:'staff',permission_template:'staff',created_at:now,updated_at:now});
  t.insert('employee_role_permissions',{business_id:'a',user_id:'scheduler',permission_key:'manage_schedule',is_enabled:1,updated_at:now});
  const scheduler={...t.owner,userId:'scheduler',sessionId:'scheduler-session',businessRole:'staff',businessPermissionTemplate:'staff',businessCapabilities:['manage_schedule']};
  assert.equal((await t.save(request({mode:'0'}),scheduler)).status,403);assert.equal(mode(t).restrict_to_selected,1);assert.deepEqual(rows(t),initial);
  assert.equal((await t.save(request({roles:['a-Chef']}),scheduler)).success,true);assert.equal(mode(t).restrict_to_selected,1);
});
if(failures.length){console.error(failures.length+' schedule role checks failed');process.exitCode=1;}