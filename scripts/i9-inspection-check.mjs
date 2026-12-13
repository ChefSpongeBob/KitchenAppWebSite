import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import { createTestD1, loadServerModules } from './helpers/test-d1.mjs';
import { pdfFile } from './helpers/test-files.mjs';

const now = Math.floor(Date.now() / 1000), failures = [];
async function fixture() {
  const test = createTestD1(), { sqlite, db } = test;
  const insert = (table, row) => { const keys = Object.keys(row); sqlite.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?')})`).run(...Object.values(row)); };
  for (const business of ['a','b']) insert('businesses',{id:business,name:business,slug:business,status:'active',created_at:now,updated_at:now});
  for (const [id,business,role] of [['owner','a','owner'],['employee','a','staff'],['staff','a','staff'],['foreign','b','owner']]) {
    insert('users',{id,email:id+'@example.invalid',email_normalized:id+'@example.invalid',created_at:now,updated_at:now});
    insert('business_users',{business_id:business,user_id:id,role,permission_template:role,created_at:now,updated_at:now});
    insert('sessions',{id:id+'-session',user_id:id,session_token_hash:id+'-hash',created_at:now,last_seen_at:now,expires_at:now+3600});
  }
  const bytes = new Uint8Array(await pdfFile('one.pdf').arrayBuffer());
  const key = 'businesses/a/employee-onboarding/employee/one.pdf';
  insert('employee_compliance_documents',{id:'one',business_id:'a',user_id:'employee',document_type:'i9_direct',status:'stored',file_url:'/api/documents/media/'+key,file_name:'=one.pdf',submitted_at:now,created_at:now,updated_at:now});
  insert('employee_sensitive_record_audit',{id:'previous',business_id:'a',user_id:'employee',actor_user_id:'owner',action:'employee_i9_direct_uploaded',metadata_json:'{"recordId":"one"}',created_at:now});
  const objects = new Map([[key,bytes]]);
  const bucket = { async get(value) { const body=objects.get(value); return body ? {size:body.length,async arrayBuffer(){return body.slice().buffer;}} : null; } };
  const load=loadServerModules({'#lib/server/observability.ts':{logOperationalError(){},logOperationalEvent(){}}});
  const inspection=load('src/lib/server/i9Inspection.ts');
  const locals={DB:db,env:{DOC_MEDIA:bucket},businessId:'a',userId:'owner',sessionId:'owner-session',businessRole:'owner'};
  const request=new Request('https://criminiops.com/admin/users/employee/i9-records.zip');
  return {...test,insert,load,inspection,locals,request,bucket,objects,key,bytes};
}
async function check(label, fn) { const t=await fixture(); try {await fn(t);assert.deepEqual(t.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);console.log('PASS '+label);} catch(error) {failures.push(label);console.error('FAIL '+label+': '+error.stack);} finally {t.close();} }

await check('I-9 archive contains original PDF, selected prior activity, escaped index and an export receipt',async t=>{
  const result=await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null);
  assert.equal(result.status,200);const entries=unzipSync(result.archive);
  assert.deepEqual(entries['forms/i9-001.pdf'],t.bytes);
  assert.match(strFromU8(entries['index.csv']),/'=one\.pdf/);
  assert.match(strFromU8(entries['activity.csv']),/employee_i9_direct_uploaded/);
  assert.match(strFromU8(entries['read-me.txt']),/selected related activity/);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_i9_records_exported'").get().n,1);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_records_exported'").get().n,1);
});
await check('foreign tenant, unprivileged actor, missing target and foreign session are denied',async t=>{
  assert.equal((await t.inspection.createI9InspectionExport({...t.locals,userId:'staff',sessionId:'staff-session'},t.request,'employee',null)).status,403);
  assert.equal((await t.inspection.createI9InspectionExport({...t.locals,userId:'foreign',sessionId:'foreign-session',businessId:'b'},t.request,'employee',null)).status,404);
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'foreign',null)).status,404);
  assert.equal((await t.inspection.createI9InspectionExport({...t.locals,sessionId:'staff-session'},t.request,'employee',null)).status,409);
});
for (const [label,change] of [
  ['session',"UPDATE sessions SET revoked_at=1 WHERE id='owner-session'"],
  ['membership',"UPDATE business_users SET is_active=0 WHERE user_id='owner'"],
  ['document reference',"UPDATE employee_compliance_documents SET file_url='changed' WHERE id='one'"],
  ['audit',"INSERT INTO employee_sensitive_record_audit(id,business_id,user_id,actor_user_id,action,metadata_json,created_at) VALUES('race','a','employee','owner','employee_i9_direct_uploaded','{}',1)"]
]) await check('I-9 archive rejects a changed '+label+' before returning bytes',async t=>{
  const get=t.bucket.get;t.bucket.get=async key=>{const value=await get(key);t.sqlite.exec(change);return value;};
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_records_exported'").get().n,0);
});
await check('missing files and failed audits never produce an archive',async t=>{
  t.objects.clear();assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
  t.objects.set(t.key,t.bytes);t.sqlite.exec("CREATE TRIGGER audit_failure BEFORE INSERT ON employee_sensitive_record_audit WHEN NEW.action='employee_i9_records_exported' BEGIN SELECT RAISE(ABORT,'audit failure'); END");
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_records_exported'").get().n,0);
});
await check('individual archive selection does not expose another employee or restaurant',async t=>{
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee','missing')).status,404);
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee','one')).status,200);
});
await check('I-9 retention guide keeps active and uncertain records and calculates the later federal minimum',async t=>{
  const {i9RetentionGuide:guide}=t.load('src/lib/server/i9Retention.ts');
  assert.deepEqual(guide({employment_status:'active',start_date:'2024-01-01',termination_date:''}),{kind:'current',until:null});
  assert.deepEqual(guide({employment_status:'inactive',start_date:'2024-01-01',termination_date:'2024-02-01'}),{kind:'unknown',until:null});
  assert.deepEqual(guide({employment_status:'terminated',start_date:'2024-01-01',termination_date:'2024-02-01'}),{kind:'minimum',until:'2027-01-01'});
  assert.deepEqual(guide({employment_status:'terminated',start_date:'2020-01-01',termination_date:'2025-02-01'}),{kind:'minimum',until:'2026-02-01'});
  assert.deepEqual(guide({employment_status:'terminated',start_date:'2024-02-29',termination_date:'2024-03-01'}),{kind:'minimum',until:'2027-03-01'});
  assert.equal(guide({employment_status:'terminated',start_date:'',termination_date:'2025-01-01'}).kind,'unknown');
});
if(failures.length) {console.error(`${failures.length} I-9 checks failed`);process.exitCode=1;}
