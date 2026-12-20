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
    insert('users',{id,email:id+'@example.invalid',email_normalized:id+'@example.invalid',display_name:id==='staff'?'Synthetic verifier':id,created_at:now,updated_at:now});
    insert('business_users',{business_id:business,user_id:id,role,permission_template:role,created_at:now,updated_at:now});
    insert('sessions',{id:id+'-session',user_id:id,session_token_hash:id+'-hash',created_at:now,last_seen_at:now,expires_at:now+3600});
  }
  const bytes = new Uint8Array(await pdfFile('one.pdf').arrayBuffer());
  const copyBytes = new Uint8Array(await pdfFile('passport.pdf').arrayBuffer());
  const key = 'businesses/a/employee-onboarding/employee/one.pdf';
  const copyKey = 'businesses/a/employee-onboarding/employee/passport.pdf';
  const foreignCopyKey = 'businesses/b/employee-onboarding/employee/foreign-passport.pdf';
  const objects = new Map([[key,bytes],[copyKey,copyBytes],[foreignCopyKey,copyBytes]]);
  const bucket = { async get(value) { const body=objects.get(value); return body ? {size:body.length,async arrayBuffer(){return body.slice().buffer;}} : null; } };
  const load=loadServerModules({'#lib/server/observability.ts':{logOperationalError(){},logOperationalEvent(){}}});
  const env={SENSITIVE_DATA_KEY:'isolated-i9-inspection-encryption-key-only-value',SENSITIVE_DATA_KEY_VERSION:'fixture'};
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');
  const evidence=await load('src/lib/server/i9AuditEvidence.ts').encryptI9UploadEvidence(env,'a','employee','previous',{
    actorId:'staff',actorName:'Example uploader',actorEmail:'staff@example.invalid',action:'employee_i9_direct_uploaded',documentId:'one',createdAt:now,sha256:hash});
  insert('employee_onboarding_packages',{id:'packet-a',business_id:'a',user_id:'employee',status:'submitted',sent_at:now,updated_at:now});
  insert('employee_onboarding_packages',{id:'packet-b',business_id:'b',user_id:'employee',status:'submitted',sent_at:now,updated_at:now});
  insert('employee_i9_verifications',{id:'verification-a',business_id:'a',user_id:'employee',package_id:'packet-a',status:'verified',created_at:now,updated_at:now});
  insert('employee_i9_verifications',{id:'verification-b',business_id:'b',user_id:'employee',package_id:'packet-b',status:'verified',created_at:now,updated_at:now});
  insert('employee_i9_document_copies',{id:'copy-one',business_id:'a',user_id:'employee',verification_id:'verification-a',file_url:'/api/documents/media/'+copyKey,file_name:'passport.pdf',uploaded_at:now,uploaded_by:'staff'});
  insert('employee_i9_document_copies',{id:'foreign-copy',business_id:'b',user_id:'employee',verification_id:'verification-b',file_url:'/api/documents/media/'+foreignCopyKey,file_name:'foreign-passport.pdf',uploaded_at:now,uploaded_by:'foreign'});
  insert('employee_compliance_documents',{id:'one',business_id:'a',user_id:'employee',document_type:'i9_direct',status:'stored',file_url:'/api/documents/media/'+key,file_name:'=one.pdf',submitted_at:now,created_at:now,updated_at:now,i9_upload_audit_id:'previous'});
  insert('employee_sensitive_record_audit',{id:'previous',business_id:'a',user_id:'employee',actor_user_id:'staff',action:'employee_i9_direct_uploaded',metadata_json:'{"recordId":"one"}',created_at:now,i9_evidence_json:evidence});
  const inspection=load('src/lib/server/i9Inspection.ts');
  const locals={DB:db,env:{...env,DOC_MEDIA:bucket},businessId:'a',userId:'owner',sessionId:'owner-session',businessRole:'owner'};
  const request=new Request('https://criminiops.com/admin/users/employee/i9-records.zip');
  return {...test,insert,load,inspection,locals,request,bucket,objects,key,bytes,copyKey,copyBytes};
}
async function check(label, fn) { const t=await fixture(); try {await fn(t);assert.deepEqual(t.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);console.log('PASS '+label);} catch(error) {failures.push(label);console.error('FAIL '+label+': '+error.stack);} finally {t.close();} }

await check('I-9 archive contains original PDF, selected prior activity, escaped index and an export receipt',async t=>{
  const result=await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null);
  assert.equal(result.status,200);const entries=unzipSync(result.archive);
  assert.deepEqual(entries['forms/i9-001.pdf'],t.bytes);
  assert.deepEqual(entries['copies/i9-copy-001.pdf'],t.copyBytes);
  assert.match(strFromU8(entries['identity-copies.csv']),/copy-one/);
  assert.doesNotMatch(strFromU8(entries['identity-copies.csv']),/foreign-copy/);
  assert.match(strFromU8(entries['identity-copies.csv']),/Not recorded at upload/);
  assert.match(strFromU8(entries['index.csv']),/'=one\.pdf/);
  assert.match(strFromU8(entries['activity.csv']),/employee_i9_direct_uploaded/);
  assert.match(strFromU8(entries['index.csv']),/Matched/);
  assert.match(strFromU8(entries['read-me.txt']),/selected related activity/);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_i9_records_exported'").get().n,1);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_records_exported'").get().n,1);
});
await check('I-9 audit identity survives key rotation and account pseudonymization without exposing the encrypted snapshot',async t=>{
  const verificationMetadata=JSON.stringify({packageId:'packet-a',documentSelection:'list_a',copiesRetained:1,everifyPhotoMatch:false});
  const fixtureSecret=t.locals.env.SENSITIVE_DATA_KEY;
  const legacySecret='isolated-i9-legacy-actor-key-material-only-0001';
  const legacyEnv={SENSITIVE_DATA_KEY:legacySecret,SENSITIVE_DATA_KEY_VERSION:'i9-legacy-actor-v1'};
  const verificationEvidence=await t.load('src/lib/server/i9AuditEvidence.ts').prepareI9ActorEvidence(t.db,legacyEnv,'a','employee','staff',
    'verified-event','employee_i9_physically_verified',now,verificationMetadata);
  t.insert('employee_sensitive_record_audit',{id:'verified-event',business_id:'a',user_id:'employee',actor_user_id:'staff',
    action:'employee_i9_physically_verified',metadata_json:verificationMetadata,created_at:now,i9_evidence_json:verificationEvidence.encrypted});
  const currentEnv={SENSITIVE_DATA_KEY:'isolated-i9-current-rotated-key-material-only-0002',SENSITIVE_DATA_KEY_VERSION:'i9-current-v2',
    SENSITIVE_DATA_PREVIOUS_KEYS:JSON.stringify({fixture:fixtureSecret,'i9-legacy-actor-v1':legacySecret})};
  t.locals.env={...t.locals.env,...currentEnv};
  const row=t.sqlite.prepare("SELECT i9_evidence_json FROM employee_sensitive_record_audit WHERE id='previous'").get();
  assert.doesNotMatch(row.i9_evidence_json,/Example uploader|staff@example\.invalid/);
  t.sqlite.exec("UPDATE users SET display_name='',email='',email_normalized='deleted:staff',is_active=0,deleted_at=1 WHERE id='staff'");
  const result=await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null);
  assert.equal(result.status,200);const activity=strFromU8(unzipSync(result.archive)['activity.csv']);
  assert.match(activity,/Example uploader/);assert.match(activity,/staff@example\.invalid/);
  assert.match(activity,/Synthetic verifier/);assert.match(activity,/staff@example\.invalid/);
  assert.match(activity,/employee_i9_physically_verified/);
  const auditCount=t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_records_exported'").get().n;
  t.locals.env={...t.locals.env,SENSITIVE_DATA_PREVIOUS_KEYS:JSON.stringify({fixture:fixtureSecret})};
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_records_exported'").get().n,auditCount);
});
await check('I-9 export rejects changed file bytes, evidence and missing upload audit',async t=>{
  const changed=t.bytes.slice();changed[changed.length-2]^=1;t.objects.set(t.key,changed);
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
  t.objects.set(t.key,t.bytes);
  t.sqlite.exec("UPDATE employee_sensitive_record_audit SET i9_evidence_json='{}' WHERE id='previous'");
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
  t.sqlite.exec("DELETE FROM employee_sensitive_record_audit WHERE id='previous'");
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
});
await check('existing I-9 without original upload evidence is explicitly marked unverified',async t=>{
  t.sqlite.exec("UPDATE employee_compliance_documents SET i9_upload_audit_id=NULL WHERE id='one';UPDATE employee_sensitive_record_audit SET i9_evidence_json=NULL WHERE id='previous'");
  const result=await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null);
  assert.equal(result.status,200);assert.match(strFromU8(unzipSync(result.archive)['index.csv']),/Not recorded/);
});
await check('encrypted I-9 evidence cannot be decrypted in another tenant or event context',async t=>{
  const row=t.sqlite.prepare("SELECT i9_evidence_json FROM employee_sensitive_record_audit WHERE id='previous'").get();
  const decrypt=t.load('src/lib/server/i9AuditEvidence.ts').decryptI9UploadEvidence;
  await assert.rejects(()=>decrypt(t.locals.env,'b','employee','previous',row.i9_evidence_json));
  await assert.rejects(()=>decrypt(t.locals.env,'a','employee','different-event',row.i9_evidence_json));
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
  ['retained copy reference',"UPDATE employee_i9_document_copies SET file_url='changed' WHERE id='copy-one'"],
  ['audit',"INSERT INTO employee_sensitive_record_audit(id,business_id,user_id,actor_user_id,action,metadata_json,created_at) VALUES('race','a','employee','owner','employee_i9_direct_uploaded','{}',1)"]
]) await check('I-9 archive rejects a changed '+label+' before returning bytes',async t=>{
  const get=t.bucket.get;let changed=false;t.bucket.get=async key=>{const value=await get(key);if(!changed){changed=true;t.sqlite.exec(change);}return value;};
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_records_exported'").get().n,0);
});
await check('retained copies share the existing I-9 export payload cap',async t=>{
  const get=t.bucket.get;
  t.bucket.get=async key=>key===t.copyKey
    ? {size:15*1024*1024,async arrayBuffer(){return t.copyBytes.slice().buffer;}}
    : get(key);
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,413);
});
await check('invalid retained-copy bytes fail closed',async t=>{
  const invalid=t.copyBytes.slice();invalid[0]=0;t.objects.set(t.copyKey,invalid);
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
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
for(const [kind,marker] of [['document index','FROM (SELECT id,file_url'],['activity index','FROM employee_sensitive_record_audit a LEFT JOIN users']])
  for(const mode of ['missing result','database error']) await check('I-9 export reports unavailable '+kind+' as 503: '+mode,async t=>{
    if(kind==='activity index')t.sqlite.exec("UPDATE employee_compliance_documents SET i9_upload_audit_id=NULL WHERE id='one'");
    const prepare=t.db.prepare;let interrupted=false;t.db.prepare=sql=>{
      const statement=prepare(sql);
      if(sql.includes(marker)){statement.first=async()=>{interrupted=true;if(mode==='database error')throw Error('isolated database failure');return null;};}
      return statement;
    };
    assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
    assert.equal(interrupted,true);
    assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_records_exported'").get().n,0);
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
await check('individual I-9 remains downloadable after a large audit history',async t=>{
  const insert=t.sqlite.prepare("INSERT INTO employee_sensitive_record_audit(id,business_id,user_id,actor_user_id,action,metadata_json,created_at) VALUES(?, 'a', 'employee', 'owner', 'employee_i9_records_exported', '{}', ?)");
  t.sqlite.exec('BEGIN');for(let i=0;i<2001;i++)insert.run('extra-'+i,now);t.sqlite.exec('COMMIT');
  const result=await t.inspection.createI9InspectionExport(t.locals,t.request,'employee','one');
  assert.equal(result.status,200);
  const archive=unzipSync(result.archive);
  assert.deepEqual(archive['forms/i9-001.pdf'],t.bytes);
  assert.equal(archive['identity-copies.csv'],undefined);
  assert.match(strFromU8(archive['index.csv']),/Matched/);
  assert.match(strFromU8(archive['activity.csv']),/employee_i9_direct_uploaded/);
  assert.doesNotMatch(strFromU8(archive['activity.csv']),/extra-/);
  assert.match(strFromU8(archive['read-me.txt']),/does not include the full activity history/);
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,413);
});
await check('individual I-9 rejects an upload-evidence change while its file is being read',async t=>{
  const get=t.bucket.get;
  t.bucket.get=async key=>{const value=await get(key);t.sqlite.exec("UPDATE employee_sensitive_record_audit SET i9_evidence_json='{}' WHERE id='previous'");return value;};
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee','one')).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_records_exported'").get().n,0);
});
await check('individual I-9 without upload evidence remains explicitly unverified',async t=>{
  t.sqlite.exec("UPDATE employee_compliance_documents SET i9_upload_audit_id=NULL WHERE id='one'");
  const result=await t.inspection.createI9InspectionExport(t.locals,t.request,'employee','one');
  assert.equal(result.status,200);
  assert.match(strFromU8(unzipSync(result.archive)['index.csv']),/Not recorded/);
});
await check('bounded I-9 activity pages cover a fixed history without duplicate or skipped events',async t=>{
  const insert=t.sqlite.prepare("INSERT INTO employee_sensitive_record_audit(id,business_id,user_id,actor_user_id,action,metadata_json,created_at) VALUES(?, 'a', 'employee', 'owner', 'employee_i9_records_exported', '{}', ?)");
  t.sqlite.exec('BEGIN');for(let i=0;i<405;i++)insert.run('history-'+String(i).padStart(3,'0'),now);t.sqlite.exec('COMMIT');
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  const parse=t.load('src/lib/server/csv.ts').parseCsv;
  let current=await read(t.locals,t.request,'employee','start'), pages=0;const ids=[];
  const cursorLength=current.cursor.length;
  while(current.status===200){
    const downloaded=await read(t.locals,t.request,'employee',current.cursor,true);
    assert.equal(downloaded.status,200);const entries=unzipSync(downloaded.archive);
    assert.match(strFromU8(entries['read-me.txt']),/one page of recorded I-9 activity/);
    const rows=parse(strFromU8(entries['activity.csv']));ids.push(...rows.slice(1).map(row=>row[0]));pages++;
    if(!current.next)break;
    assert.equal(current.next.length,cursorLength);
    current=await read(t.locals,t.request,'employee',current.next);
  }
  assert.equal(pages,3);assert.equal(ids.length,406);assert.equal(new Set(ids).size,406);
  assert.ok(ids.includes('previous'));for(let i=0;i<405;i++)assert.ok(ids.includes('history-'+String(i).padStart(3,'0')));
});
await check('I-9 activity cursors reject tampering, foreign tenants and revoked sessions',async t=>{
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  const page=await read(t.locals,t.request,'employee','start');assert.equal(page.status,200);
  const middle=Math.floor(page.cursor.length/2), tampered=page.cursor.slice(0,middle)+(page.cursor[middle]==='A'?'B':'A')+page.cursor.slice(middle+1);
  assert.equal((await read(t.locals,t.request,'employee',tampered,true)).status,400);
  assert.equal((await read({...t.locals,userId:'foreign',sessionId:'foreign-session',businessId:'b'},t.request,'employee',page.cursor,true)).status,404);
  t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");
  assert.equal((await read(t.locals,t.request,'employee',page.cursor,true)).status,409);
});
await check('I-9 activity cursor cannot be reused for another actor or employee',async t=>{
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  const page=await read(t.locals,t.request,'employee','start');assert.equal(page.status,200);
  for(const id of ['owner2','employee2']){
    t.insert('users',{id,email:id+'@example.invalid',email_normalized:id+'@example.invalid',created_at:now,updated_at:now});
    t.insert('business_users',{business_id:'a',user_id:id,role:id==='owner2'?'owner':'staff',permission_template:id==='owner2'?'owner':'staff',created_at:now,updated_at:now});
    t.insert('sessions',{id:id+'-session',user_id:id,session_token_hash:id+'-hash',created_at:now,last_seen_at:now,expires_at:now+3600});
  }
  assert.equal((await read({...t.locals,userId:'owner2',sessionId:'owner2-session'},t.request,'employee',page.cursor,true)).status,400);
  assert.equal((await read(t.locals,t.request,'employee2',page.cursor,true)).status,400);
});
await check('I-9 activity rejects an audit change before its receipt commits',async t=>{
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  const prepare=t.db.prepare.bind(t.db);let changed=false;
  t.db.prepare=sql=>{const q=prepare(sql);if(!changed&&sql.includes('a.rowid <= ?')){
    const first=q.first.bind(q);q.first=async(...args)=>{const row=await first(...args);changed=true;
      t.sqlite.exec("UPDATE employee_sensitive_record_audit SET metadata_json='{}' WHERE id='previous'");return row;};
  }return q;};
  assert.equal((await read(t.locals,t.request,'employee','start',true)).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_activity_downloaded'").get().n,0);
});
await check('I-9 activity download fails closed for invalid upload evidence',async t=>{
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  t.sqlite.exec("UPDATE employee_sensitive_record_audit SET i9_evidence_json='{}' WHERE id='previous'");
  assert.equal((await read(t.locals,t.request,'employee','start',true)).status,503);
});
await check('I-9 activity cannot return bytes after session revocation or an audit write failure',async t=>{
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  const prepare=t.db.prepare.bind(t.db);let changed=false;
  t.db.prepare=sql=>{const q=prepare(sql);if(!changed&&sql.includes('a.rowid <= ?')){
    const first=q.first.bind(q);q.first=async(...args)=>{const row=await first(...args);changed=true;
      t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return row;};
  }return q;};
  assert.equal((await read(t.locals,t.request,'employee','start',true)).status,409);
  t.sqlite.exec("UPDATE sessions SET revoked_at=NULL WHERE id='owner-session'; CREATE TRIGGER fail_i9_activity BEFORE INSERT ON employee_sensitive_record_audit WHEN NEW.action='employee_i9_activity_downloaded' BEGIN SELECT RAISE(ABORT,'audit failure'); END");
  assert.equal((await read(t.locals,t.request,'employee','start',true)).status,503);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM account_audit_logs WHERE action='employee_i9_activity_downloaded'").get().n,0);
});
await check('I-9 activity reports unavailable storage instead of an empty history',async t=>{
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  const prepare=t.db.prepare.bind(t.db);
  t.db.prepare=sql=>{const q=prepare(sql);if(sql.includes('a.rowid <= ?'))q.first=async()=>{throw Error('fixture unavailable');};return q;};
  assert.equal((await read(t.locals,t.request,'employee','start',true)).status,503);
});
await check('I-9 reads and exports preserve encrypted actor identity after login retirement',async t=>{
  t.insert('users',{id:'reader',email:'reader@example.invalid',email_normalized:'reader@example.invalid',display_name:'Synthetic Reader',created_at:now,updated_at:now});
  t.insert('business_users',{business_id:'a',user_id:'reader',role:'manager',permission_template:'general_manager',created_at:now,updated_at:now});
  t.insert('sessions',{id:'reader-session',user_id:'reader',session_token_hash:'reader-hash',created_at:now,last_seen_at:now,expires_at:now+3600});
  const hr=t.load('src/lib/server/hrFileWrites.ts'),authority=await hr.readHrFileAuthority(t.db,'a','reader','media','employee');
  assert.ok(authority);
  assert.equal(await hr.confirmHrMediaRead(t.db,t.request,authority,{sessionId:'reader-session',targetUserId:'employee',condition:'1=1',values:[],
    metadata:{recordKind:'direct_i9',recordId:'one'},i9Actor:{env:t.locals.env}}),'saved');
  const reader={...t.locals,userId:'reader',sessionId:'reader-session'};
  assert.equal((await t.inspection.createI9InspectionExport(reader,t.request,'employee','one')).status,200);
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  assert.equal((await read(reader,t.request,'employee','start',true)).status,200);
  const snapshots=t.sqlite.prepare("SELECT i9_evidence_json FROM employee_sensitive_record_audit WHERE actor_user_id='reader'").all();
  assert.equal(snapshots.length,3);for(const row of snapshots){assert.ok(row.i9_evidence_json);assert.doesNotMatch(row.i9_evidence_json,/Synthetic Reader|reader@example\.invalid/);}
  t.sqlite.exec("UPDATE users SET display_name='',email='',email_normalized='deleted:reader',is_active=0,deleted_at=1 WHERE id='reader'");
  const activity=await read(t.locals,t.request,'employee','start',true);assert.equal(activity.status,200);
  const csv=strFromU8(unzipSync(activity.archive)['activity.csv']);
  assert.equal((csv.match(/Synthetic Reader/g)||[]).length,3);assert.equal((csv.match(/reader@example\.invalid/g)||[]).length,3);
  const archive=await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null);assert.equal(archive.status,200);
  assert.equal((strFromU8(unzipSync(archive.archive)['activity.csv']).match(/Synthetic Reader/g)||[]).length,3);
});
await check('I-9 actor evidence rejects unavailable encryption and changed identity',async t=>{
  const hr=t.load('src/lib/server/hrFileWrites.ts'),authority=await hr.readHrFileAuthority(t.db,'a','owner','media','employee');
  const options={sessionId:'owner-session',targetUserId:'employee',condition:'1=1',values:[],metadata:{recordKind:'direct_i9',recordId:'one'}};
  assert.equal(await hr.confirmHrMediaRead(t.db,t.request,authority,{...options,i9Actor:{env:{}}}),'unavailable');
  const prepare=t.db.prepare.bind(t.db);let changed=false;
  t.db.prepare=sql=>{const q=prepare(sql);if(!changed&&sql.startsWith('INSERT INTO employee_sensitive_record_audit')){
    const run=q.run.bind(q);q.run=async()=>{changed=true;t.sqlite.exec("UPDATE users SET display_name='Changed' WHERE id='owner'");return run();};
  }return q;};
  assert.equal(await hr.confirmHrMediaRead(t.db,t.request,authority,{...options,i9Actor:{env:t.locals.env}}),'changed');
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read'").get().n,0);
});
await check('I-9 export fails closed if an encrypted read-event snapshot is altered',async t=>{
  const hr=t.load('src/lib/server/hrFileWrites.ts'),authority=await hr.readHrFileAuthority(t.db,'a','owner','media','employee');
  assert.equal(await hr.confirmHrMediaRead(t.db,t.request,authority,{sessionId:'owner-session',targetUserId:'employee',condition:'1=1',values:[],
    metadata:{recordKind:'direct_i9',recordId:'one'},i9Actor:{env:t.locals.env}}),'saved');
  t.sqlite.exec("UPDATE employee_sensitive_record_audit SET metadata_json='{}' WHERE action='employee_onboarding_media_read'");
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  assert.equal((await read(t.locals,t.request,'employee','start',true)).status,503);
});
await check('I-9 activity fails closed if an encrypted event action is altered',async t=>{
  const hr=t.load('src/lib/server/hrFileWrites.ts'),authority=await hr.readHrFileAuthority(t.db,'a','owner','media','employee');
  assert.equal(await hr.confirmHrMediaRead(t.db,t.request,authority,{sessionId:'owner-session',targetUserId:'employee',condition:'1=1',values:[],
    metadata:{recordKind:'direct_i9',recordId:'one'},i9Actor:{env:t.locals.env}}),'saved');
  t.sqlite.exec("UPDATE employee_sensitive_record_audit SET action='other' WHERE action='employee_onboarding_media_read'");
  assert.equal((await t.inspection.createI9InspectionExport(t.locals,t.request,'employee',null)).status,503);
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  assert.equal((await read(t.locals,t.request,'employee','start',true)).status,503);
});
await check('I-9 activity uses the tenant and employee audit index',async t=>{
  const {readI9ActivityPage:read}=t.load('src/lib/server/i9Activity.ts');
  const prepare=t.db.prepare.bind(t.db);let indexed=false;
  t.db.prepare=sql=>{
    if(sql.trim().startsWith('SELECT json_group_array')&&sql.includes('a.rowid <= ?')){
      const plan=t.sqlite.prepare('EXPLAIN QUERY PLAN '+sql).all('a','employee',999,null,null,null,null);
      indexed=plan.some(row=>String(row.detail).includes('idx_sensitive_audit_hr_employee'));
    }
    return prepare(sql);
  };
  assert.equal((await read(t.locals,t.request,'employee','start')).status,200);assert.equal(indexed,true);
});
if(failures.length) {console.error(`${failures.length} I-9 checks failed`);process.exitCode=1;}
