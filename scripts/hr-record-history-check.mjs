import assert from 'node:assert/strict';
import { createTestD1, loadServerModules, formRequest } from './helpers/test-d1.mjs';
import { pdfFile } from './helpers/test-files.mjs';

const now = Math.floor(Date.now() / 1000), failures = [];
function fixture() {
  const test = createTestD1(), { db, sqlite } = test;
  const insert = (table, row) => { const keys = Object.keys(row); sqlite.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?')})`).run(...Object.values(row)); };
  for (const id of ['a', 'b']) insert('businesses', { id, name: id, slug: id, status: 'active', created_at: now, updated_at: now });
  for (const [id, business, role] of [['owner','a','owner'], ['manager','a','manager'], ['employee','a','staff'], ['foreign','b','owner']]) {
    insert('users', { id, email: id + '@example.invalid', email_normalized: id + '@example.invalid', created_at: now, updated_at: now });
    insert('business_users', { business_id: business, user_id: id, role, permission_template: role === 'manager' ? 'general_manager' : role, created_at: now, updated_at: now });
    insert('sessions', { id: id + '-session', user_id: id, session_token_hash: id + '-fixture', created_at: now, last_seen_at: now, expires_at: now + 3600 });
  }
  insert('employee_role_permissions', { business_id: 'a', user_id: 'manager', permission_key: 'view_sensitive_employee_data', is_enabled: 0, updated_at: now });
  insert('employee_onboarding_packages', { id: 'packet', business_id: 'a', user_id: 'employee', status: 'in_progress', sent_at: now, updated_at: now });
  const oldKey = 'businesses/a/employee-onboarding/employee/original.pdf', oldUrl = '/api/documents/media/' + oldKey;
  insert('employee_onboarding_items', { id: 'item', package_id: 'packet', business_id: 'a', user_id: 'employee', item_type: 'document', form_key: 'federal_w4', title: 'Federal W-4',
    status: 'submitted', signed_name: 'Original signer', submitted_at: now - 30, file_url: oldUrl, file_name: 'original.pdf', created_at: now - 60 });
  const objects = new Map([[oldKey, 'original bytes']]);
  const bucket = { async put(key) { objects.set(key, 'new bytes'); }, async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key); },
    async get(key) { return objects.has(key) ? { body: objects.get(key), httpEtag: 'fixture', writeHttpMetadata(headers) { headers.set('content-type', 'application/pdf'); } } : null; } };
  const load = loadServerModules({ '#lib/server/observability.ts': { logOperationalError() {}, logOperationalEvent() {} },
    '#lib/server/operationalEvents.ts': { async recordOperationalEventBestEffort() {} } });
  const env = { DB: db, DOC_MEDIA: bucket, SENSITIVE_DATA_KEY: 'isolated-history-encryption-key-only-value', SENSITIVE_DATA_KEY_VERSION: 'fixture' };
  const owner = { DB: db, MEDIA_BUCKET: bucket, env, businessId: 'a', userId: 'owner', sessionId: 'owner-session', businessRole: 'owner', businessPermissionTemplate: 'owner', userRole: 'admin' };
  const employee = { ...owner, userId: 'employee', sessionId: 'employee-session', businessRole: 'staff', businessPermissionTemplate: 'staff', userRole: 'user' };
  const admin = load('src/lib/server/admin.ts'), records = load('src/lib/server/hrPacketRecords.ts'), history = load('src/lib/server/hrRecordHistory.ts');
  const request = () => { const body = new FormData(); for (const [key, value] of Object.entries({ item_id: 'item', signed_name: 'Corrected signer', official_form_confirmed: '1' })) body.set(key, value);
    body.set('file', pdfFile('corrected.pdf')); return new Request('https://criminiops.com/onboarding', { method: 'POST', body }); };
  const readRequest = new Request('https://criminiops.com/admin/users/employee?section=documents&packet=packet');
  const read = (actor = owner, revision) => records.readEmployeeHrPacket(actor, readRequest, 'employee', 'packet', revision);
  return { ...test, insert, load, admin, records, history, owner, employee, env, bucket, objects, oldKey, oldUrl, request, readRequest, read };
}
async function check(label, run) { const t = fixture(); try { await run(t); assert.deepEqual(t.sqlite.prepare('PRAGMA foreign_key_check').all(), []); console.log('PASS ' + label); }
  catch (error) { failures.push(label); console.error('FAIL ' + label + ': ' + error.stack); } finally { t.close(); } }

await check('submitted document correction preserves encrypted evidence and original file', async t => {
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.request(), t.employee, t.env)).success, true);
  const prior = t.sqlite.prepare('SELECT * FROM employee_onboarding_revisions').get();
  assert.ok(prior); assert.ok(!JSON.stringify(prior).includes('Original signer')); assert.ok(t.objects.has(t.oldKey));
  const result = await t.read(t.owner, prior.id); assert.equal(result.status, 200);
  assert.equal(result.selected.snapshot.record.signed_name, 'Original signer'); assert.equal(result.selected.revision.file_url, t.oldUrl);
  assert.equal(result.packet.items[0].signed_name, 'Corrected signer');
  const media = t.load('src/routes/api/documents/media/[...key]/+server.ts');
  const response = await media.GET({ params: { key: t.oldKey }, locals: t.owner, request: t.readRequest });
  assert.equal(response.status, 200); assert.equal(await response.text(), 'original bytes');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});
await check('authorized employee and manager file reads are packet-scoped without storing file contents', async t => {
  const media = t.load('src/routes/api/documents/media/[...key]/+server.ts');
  for (const actor of [t.employee, t.owner]) {
    const response = await media.GET({ params: { key: t.oldKey }, locals: actor, request: t.readRequest });
    assert.equal(response.status, 200);
    const audit = t.sqlite.prepare(`SELECT * FROM employee_sensitive_record_audit
      WHERE actor_user_id=? AND action='employee_onboarding_media_read'`).get(actor.userId);
    assert.ok(audit);
    assert.equal(audit.user_id, 'employee');
    assert.deepEqual(JSON.parse(audit.metadata_json), {
      keyType: 'employee_onboarding', packageId: 'packet', recordKind: 'item', recordId: 'item'
    });
    assert.ok(!audit.metadata_json.includes(t.oldKey));
    assert.ok(!audit.metadata_json.includes('original bytes'));
  }
  const before = t.sqlite.prepare('SELECT COUNT(*) n FROM employee_sensitive_record_audit').get().n;
  assert.equal((await media.GET({ params: { key: t.oldKey }, locals: { ...t.owner, userId: 'manager' }, request: t.readRequest })).status, 403);
  assert.equal((await media.GET({ params: { key: t.oldKey }, locals: { ...t.owner, userId: 'foreign', businessId: 'b' }, request: t.readRequest })).status, 404);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_sensitive_record_audit').get().n, before);
  t.objects.delete(t.oldKey);
  assert.equal((await media.GET({ params: { key: t.oldKey }, locals: t.owner, request: t.readRequest })).status, 404);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_sensitive_record_audit').get().n, before);
});
await check('sensitive file audit failure never returns the requested document', async t => {
  const media = t.load('src/routes/api/documents/media/[...key]/+server.ts');
  t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON employee_sensitive_record_audit BEGIN SELECT RAISE(ABORT,'isolated audit failure');END");
  for (const actor of [t.employee, t.owner]) {
    const response = await media.GET({ params: { key: t.oldKey }, locals: actor, request: t.readRequest });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.ok(!(await response.text()).includes('original bytes'));
  }
});
await check('revoking a manager permission during storage retrieval prevents document delivery', async t => {
  t.sqlite.exec("UPDATE employee_role_permissions SET is_enabled=1 WHERE user_id='manager' AND permission_key='view_sensitive_employee_data'");
  const get = t.bucket.get;
  t.bucket.get = async key => { const object = await get(key); t.sqlite.exec("UPDATE employee_role_permissions SET is_enabled=0 WHERE user_id='manager' AND permission_key='view_sensitive_employee_data'"); return object; };
  const media=t.load('src/routes/api/documents/media/[...key]/+server.ts');
  const response=await media.GET({params:{key:t.oldKey},locals:{...t.owner,userId:'manager',sessionId:'manager-session'},request:t.readRequest});
  assert.equal(response.status,409); assert.ok(!(await response.text()).includes('original bytes'));
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read'").get().n,0);
});
await check('revoking a session or membership during storage retrieval prevents document delivery', async t => {
  const get=t.bucket.get;
  for(const change of ["UPDATE sessions SET revoked_at=1 WHERE id='employee-session'", "UPDATE business_users SET is_active=0 WHERE user_id='employee'"]) {
    t.sqlite.exec("UPDATE sessions SET revoked_at=NULL WHERE id='employee-session'; UPDATE business_users SET is_active=1 WHERE user_id='employee'");
    t.bucket.get=async key=>{const object=await get(key);t.sqlite.exec(change);return object;};
    const media=t.load('src/routes/api/documents/media/[...key]/+server.ts');
    const response=await media.GET({params:{key:t.oldKey},locals:t.employee,request:t.readRequest});
    assert.equal(response.status,409);assert.ok(!(await response.text()).includes('original bytes'));
  }
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read'").get().n,0);
});
await check('a removed file reference cannot be delivered after storage retrieval', async t => {
  const get=t.bucket.get;
  t.bucket.get=async key=>{const object=await get(key);t.sqlite.exec("UPDATE employee_onboarding_items SET file_url='' WHERE id='item'");return object;};
  const media=t.load('src/routes/api/documents/media/[...key]/+server.ts');
  const response=await media.GET({params:{key:t.oldKey},locals:t.owner,request:t.readRequest});
  assert.equal(response.status,409);assert.ok(!(await response.text()).includes('original bytes'));
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read'").get().n,0);
});
await check('direct employer I-9 access is audited and fails closed when its reference changes', async t => {
  t.sqlite.exec("UPDATE employee_onboarding_items SET file_url='' WHERE id='item'");
  t.insert('employee_compliance_documents',{id:'direct-i9',business_id:'a',user_id:'employee',document_type:'i9_direct',status:'stored',file_url:t.oldUrl,file_name:'fixture.pdf',created_at:now,updated_at:now});
  const media=t.load('src/routes/api/documents/media/[...key]/+server.ts');
  assert.equal((await media.GET({params:{key:t.oldKey},locals:t.owner,request:t.readRequest})).status,200);
  const audit=t.sqlite.prepare("SELECT metadata_json FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read'").get();
  assert.equal(JSON.parse(audit.metadata_json).recordKind,'direct_i9');
  const get=t.bucket.get;t.bucket.get=async key=>{const object=await get(key);t.sqlite.exec("UPDATE employee_compliance_documents SET file_url='' WHERE id='direct-i9'");return object;};
  assert.equal((await media.GET({params:{key:t.oldKey},locals:t.owner,request:t.readRequest})).status,409);
  assert.equal(t.sqlite.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read'").get().n,1);
});
await check('template-only access rechecks membership and assigned forms remain private', async t => {
  t.sqlite.exec("UPDATE employee_onboarding_items SET file_url='' WHERE id='item'");
  t.insert('employee_onboarding_template_items',{id:'template',business_id:'a',item_type:'document',title:'Fixture',source_file_url:t.oldUrl,created_at:now,updated_at:now});
  const media=t.load('src/routes/api/documents/media/[...key]/+server.ts');
  assert.equal((await media.GET({params:{key:t.oldKey},locals:t.employee,request:t.readRequest})).status,404);
  assert.equal((await media.GET({params:{key:t.oldKey},locals:t.owner,request:t.readRequest})).status,200);
  const get=t.bucket.get;t.bucket.get=async key=>{const object=await get(key);t.sqlite.exec("UPDATE business_users SET is_active=0 WHERE user_id='owner'");return object;};
  assert.equal((await media.GET({params:{key:t.oldKey},locals:t.owner,request:t.readRequest})).status,409);
});
await check('obsolete unscoped template-only file references cannot bypass HR access', async t => {
  const key='businesses/a/documents/obsolete-template.pdf',url='/api/documents/media/'+key;
  t.objects.set(key,'private fixture');
  t.insert('employee_onboarding_template_items',{id:'obsolete',business_id:'a',item_type:'document',title:'Fixture',source_file_url:url,created_at:now,updated_at:now});
  const media=t.load('src/routes/api/documents/media/[...key]/+server.ts');
  for(const locals of [t.employee,t.owner]) {
    const response=await media.GET({params:{key},locals,request:t.readRequest});
    assert.equal(response.status,404);assert.ok(!(await response.text()).includes('private fixture'));
  }
});
await check('a session belonging to another actor cannot read a private HR file', async t => {
  const media=t.load('src/routes/api/documents/media/[...key]/+server.ts');
  const response=await media.GET({params:{key:t.oldKey},locals:{...t.employee,sessionId:'owner-session'},request:t.readRequest});
  assert.equal(response.status,409);assert.ok(!(await response.text()).includes('original bytes'));
});
await check('employer I-9, retained copy and correction reads identify their actual packet record', async t => {
  const media = t.load('src/routes/api/documents/media/[...key]/+server.ts');
  t.sqlite.exec("UPDATE employee_onboarding_items SET file_url=''");
  t.insert('employee_i9_verifications', { id:'verification',business_id:'a',user_id:'employee',package_id:'packet',
    completed_i9_file_url:t.oldUrl,created_at:now,updated_at:now });
  const read = async (kind, id) => {
    assert.equal((await media.GET({params:{key:t.oldKey},locals:t.owner,request:t.readRequest})).status,200);
    const row=t.sqlite.prepare("SELECT metadata_json FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read' ORDER BY rowid DESC LIMIT 1").get();
    assert.deepEqual(JSON.parse(row.metadata_json), {keyType:'employee_onboarding',packageId:'packet',recordKind:kind,recordId:id});
  };
  await read('i9_verification','verification');
  t.sqlite.exec("UPDATE employee_i9_verifications SET completed_i9_file_url=''");
  t.insert('employee_i9_document_copies', {id:'copy',business_id:'a',user_id:'employee',verification_id:'verification',
    file_url:t.oldUrl,file_name:'copy.pdf',uploaded_at:now,uploaded_by:'owner'});
  await read('i9_document_copy','copy');
});
await check('an unsigned pending upload retains normal orphan cleanup without creating history', async t => {
  t.sqlite.exec("UPDATE employee_onboarding_items SET status='pending',submitted_at=NULL,signed_name=''");
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.request(), t.employee, t.env)).success, true);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_onboarding_revisions').get().n, 0); assert.ok(!t.objects.has(t.oldKey));
});
await check('shared assigned forms and retained originals use the requesting employee reference', async t => {
  const source = 'businesses/a/employee-onboarding/template-a/shared.pdf'; t.objects.set(source, 'shared form');
  t.sqlite.prepare('UPDATE employee_onboarding_items SET source_file_url=?').run('/api/documents/media/' + source);
  t.insert('users', { id:'second',email:'second@example.invalid',email_normalized:'second@example.invalid',created_at:now,updated_at:now });
  t.insert('business_users', { business_id:'a',user_id:'second',role:'staff',permission_template:'staff',created_at:now,updated_at:now });
  t.insert('sessions', { id:'second-session',user_id:'second',session_token_hash:'second-fixture',created_at:now,last_seen_at:now,expires_at:now+3600 });
  t.insert('employee_onboarding_packages', { id:'second-packet',business_id:'a',user_id:'second',sent_at:now,updated_at:now });
  t.insert('employee_onboarding_items', { id:'second-item',package_id:'second-packet',business_id:'a',user_id:'second',item_type:'document',title:'Assigned form',
    source_file_url:'/api/documents/media/'+source,created_at:now });
  const media = t.load('src/routes/api/documents/media/[...key]/+server.ts'), locals={...t.employee,userId:'second',sessionId:'second-session'};
  assert.equal((await media.GET({params:{key:source},locals,request:t.readRequest})).status,200);
  assert.equal((await media.GET({params:{key:t.oldKey},locals,request:t.readRequest})).status,403);
  await t.admin.submitEmployeeOnboardingItem(t.request(), t.employee, t.env);
  t.sqlite.prepare("UPDATE employee_onboarding_items SET source_file_url=''").run();
  const protectedHistory=t.sqlite.prepare('SELECT * FROM employee_onboarding_revisions').get();
  t.insert('employee_onboarding_revisions',{...protectedHistory,id:'second-history',audit_id:'second-audit',user_id:'second',package_id:'second-packet',source_id:'second-item'});
  assert.equal((await media.GET({params:{key:source},locals,request:t.readRequest})).status,200);
});
await check('history insertion failure rolls back correction, receipt and file changes', async t => {
  t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON employee_onboarding_revisions BEGIN SELECT RAISE(ABORT,'isolated failure');END");
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.request(), t.employee, t.env)).status, 503);
  assert.equal(t.sqlite.prepare('SELECT file_url FROM employee_onboarding_items').get().file_url, t.oldUrl);
  assert.equal(t.objects.size, 1); assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM account_audit_logs').get().n, 0);
});
await check('missing encryption cannot destroy a submitted original', async t => {
  const env = { DB: t.db, DOC_MEDIA: t.bucket };
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.request(), { ...t.employee, env }, env)).status, 503);
  assert.equal(t.objects.size, 1); assert.equal(t.sqlite.prepare('SELECT file_url FROM employee_onboarding_items').get().file_url, t.oldUrl);
});
await check('foreign actors, restricted managers and wrong person/packet/revision IDs are denied', async t => {
  await t.admin.submitEmployeeOnboardingItem(t.request(), t.employee, t.env);
  const id = t.sqlite.prepare('SELECT id FROM employee_onboarding_revisions').get().id;
  assert.equal((await t.read({ ...t.owner, userId: 'foreign', businessId: 'b' })).status, 404);
  assert.equal((await t.read({ ...t.owner, userId: 'manager', businessRole: 'manager' })).status, 403);
  assert.equal((await t.records.readEmployeeHrPacket(t.owner, t.readRequest, 'owner', 'packet', id)).status, 404);
  assert.equal((await t.read(t.owner, 'not-a-revision')).status, 404);
  const media = t.load('src/routes/api/documents/media/[...key]/+server.ts');
  assert.equal((await media.GET({ params: { key: t.oldKey }, locals: { ...t.owner, userId: 'manager' }, request: t.readRequest })).status, 403);
});
await check('former employee packet retrieval remains authorized without restoring membership', async t => {
  t.sqlite.exec("UPDATE business_users SET is_active=0 WHERE user_id='employee'");
  assert.equal((await t.read()).status, 200); assert.equal(t.sqlite.prepare("SELECT is_active FROM business_users WHERE user_id='employee'").get().is_active, 0);
});
await check('existing HR consultant permissions allow records without granting management powers', async t => {
  t.sqlite.exec("UPDATE business_users SET role='external',permission_template='hr_consultant' WHERE user_id='manager';DELETE FROM employee_role_permissions WHERE user_id='manager'");
  assert.equal((await t.read({ ...t.owner, userId: 'manager', sessionId: 'manager-session', businessRole: 'external', businessPermissionTemplate: 'hr_consultant' })).status, 200);
});
await check('employee I-9 submission is disabled in favor of employer upload', async t => {
  t.sqlite.exec("UPDATE employee_onboarding_items SET form_key='federal_i9'");
  t.insert('employee_i9_verifications', { id: 'verification', business_id: 'a', user_id: 'employee', package_id: 'packet', status: 'verified',
    verifier_name: 'Original verifier', verifier_title: 'Manager', attested_at: now - 20, completed_i9_file_url: t.oldUrl, created_at: now, updated_at: now });
  t.insert('employee_i9_document_copies', { id: 'copy', business_id: 'a', user_id: 'employee', verification_id: 'verification',
    file_url: t.oldUrl, file_name: 'retained.pdf', uploaded_at: now, uploaded_by: 'owner' });
  assert.equal((await t.admin.submitEmployeeOnboardingItem(t.request(), t.employee, t.env)).status, 400);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM employee_onboarding_revisions').get().n, 0);
  assert.equal(t.sqlite.prepare('SELECT status FROM employee_i9_verifications').get().status, 'verified');
  assert.ok(t.objects.has(t.oldKey));
});
await check('read receipt failure exposes no packet data', async t => {
  t.sqlite.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON employee_sensitive_record_audit BEGIN SELECT RAISE(ABORT,'isolated audit failure');END");
  const result = await t.read(); assert.equal(result.status, 503); assert.equal(result.packet, undefined);
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM account_audit_logs').get().n, 0);
});
await check('authority revoked between load and audited response rejects the response', async t => {
  const batch = t.db.batch;
  t.db.batch = async statements => { t.sqlite.exec("UPDATE business_users SET is_active=0 WHERE user_id='owner'"); return batch(statements); };
  const result = await t.read(); assert.equal(result.status, 409); assert.equal(result.packet, undefined);
});
await check('session revoked before packet read receipt rejects all packet data', async t => {
  const batch=t.db.batch;
  t.db.batch=async statements=>{t.sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return batch(statements);};
  const result=await t.read();assert.equal(result.status,409);assert.equal(result.packet,undefined);
});
await check('history is immutable, encrypted and bound to its tenant/person/revision identity', async t => {
  await t.admin.submitEmployeeOnboardingItem(t.request(), t.employee, t.env);
  const row = t.sqlite.prepare('SELECT * FROM employee_onboarding_revisions').get();
  assert.throws(() => t.sqlite.prepare('UPDATE employee_onboarding_revisions SET file_url=? WHERE id=?').run('different', row.id));
  const copied = { ...row, id: 'changed-identity', audit_id: 'changed-audit' }; t.insert('employee_onboarding_revisions', copied);
  await assert.rejects(() => t.history.loadHrRevision(t.db, t.env, 'a', 'employee', 'packet', copied.id));
  const invalid = { ...row, id: 'wrong-source', audit_id: 'invalid', source_id: 'missing' };
  assert.throws(() => t.insert('employee_onboarding_revisions', invalid));
});
await check('historical packet selection is read only and cannot fall back to latest on wrong IDs', async t => {
  t.sqlite.exec("UPDATE employee_onboarding_packages SET status='approved',locked_at=1");
  t.insert('employee_onboarding_packages', { id: 'new', business_id: 'a', user_id: 'employee', status: 'in_progress', version: 2, sent_at: now, updated_at: now });
  const result = await t.read(); assert.equal(result.status, 200); assert.equal(result.packet.package.id, 'packet'); assert.equal(result.packet.historical, true);
  assert.equal(t.sqlite.prepare("SELECT status FROM employee_onboarding_packages WHERE id='new'").get().status, 'in_progress');
  assert.equal((await t.records.readEmployeeHrPacket(t.owner, t.readRequest, 'employee', 'missing')).status, 404);
});
await check('structured corrections retain earlier encrypted form values after vault replacement', async t => {
  t.sqlite.exec("UPDATE employee_onboarding_items SET item_type='form',form_key='personal_information',title='Personal information',status='pending',submitted_at=NULL,file_url='',file_name=''");
  const form = name => formRequest({ item_id: 'item', signed_name: name, legal_name: name, birthday: '1990-03-04', phone: '2025550111', address_line_1: '1 Example Lane', city: 'Example', state: 'CO', postal_code: '80000' }, '/onboarding');
  assert.equal((await t.admin.submitEmployeeOnboardingItem(form('First Person'), t.employee, t.env)).success, true);
  assert.equal((await t.admin.submitEmployeeOnboardingItem(form('Second Person'), t.employee, t.env)).success, true);
  const id = t.sqlite.prepare('SELECT id FROM employee_onboarding_revisions').get().id;
  const result = await t.read(t.owner, id); assert.equal(result.status, 200);
  assert.equal(result.selected.snapshot.record.form_payload.legal_name, 'First Person');
  assert.equal(JSON.parse(result.packet.items[0].form_payload).legal_name, 'Second Person');
  assert.equal(result.selected.snapshot.vault, undefined);
});
await check('HR-only summary is safe CSV, private and distinct from original documents', async t => {
  t.sqlite.exec("UPDATE employee_onboarding_items SET title='=HYPERLINK(\"https://example.invalid\")'");
  const endpoint = t.load('src/routes/admin/users/[id]/packet.csv/+server.ts');
  const url = new URL('https://criminiops.com/admin/users/employee/packet.csv?packet=packet');
  const response = await endpoint.GET({ locals: t.owner, params: { id: 'employee' }, url, request: t.readRequest });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const text = await response.text(); assert.ok(text.includes("'=HYPERLINK")); assert.ok(text.includes('original.pdf')); assert.ok(!text.includes('encrypted_payload'));
  const denied = await endpoint.GET({ locals: { ...t.owner, userId: 'manager' }, params: { id: 'employee' }, url, request: t.readRequest });
  assert.equal(denied.status, 403);
});
await check('packet listing and correction pages have explicit bounds', async t => {
  assert.equal(t.records.hrRecordPageOffset('-1'), null); assert.equal(t.records.hrRecordPageOffset('0 OR 1=1'), null);
  assert.equal(t.records.hrRecordPageOffset('1'), 50);
  for (let n = 2; n <= 53; n++) t.insert('employee_onboarding_packages', { id: 'p' + n, business_id: 'a', user_id: 'employee', version: n, sent_at: now, updated_at: now });
  const first = await t.records.listEmployeeHrPackets(t.db, 'a', 'employee', 0), second = await t.records.listEmployeeHrPackets(t.db, 'a', 'employee', 50);
  assert.equal(first.rows.length, 50); assert.equal(first.hasMore, true); assert.equal(second.rows.length, 3); assert.equal(second.hasMore, false);
});
await check('packet activity is bounded and excludes other tenants, people and named packets', async t => {
  for (let n = 0; n < 55; n++) t.insert('account_audit_logs', { id: 'event-' + String(n).padStart(2, '0'), business_id: 'a', actor_user_id: 'owner',
    target_user_id: 'employee', action: 'employee_onboarding_item_submitted', metadata_json: JSON.stringify({ packageId: 'packet' }), created_at: now + n });
  t.insert('account_audit_logs', { id: 'other-packet', business_id: 'a', actor_user_id: 'owner', target_user_id: 'employee',
    action: 'employee_onboarding_item_submitted', metadata_json: JSON.stringify({ packageId: 'different' }), created_at: now + 100 });
  t.insert('account_audit_logs', { id: 'other-tenant', business_id: 'b', actor_user_id: 'foreign', target_user_id: 'employee',
    action: 'employee_onboarding_item_submitted', metadata_json: JSON.stringify({ packageId: 'packet' }), created_at: now + 100 });
  const result = await t.read(); assert.equal(result.status, 200); assert.equal(result.activity.rows.length, 50); assert.equal(result.activity.hasMore, true);
  assert.ok(!result.activity.rows.some(row => row.id.startsWith('other-')));
  const next = await t.records.readEmployeeHrPacket(t.owner, t.readRequest, 'employee', 'packet', undefined, 50);
  assert.equal(next.status, 200); assert.equal(next.activity.hasMore, false);
  assert.ok(result.activity.rows.every(row => !('metadata_json' in row) && !('ip_hash' in row)));
});
await check('a standalone I-9 read is not attributed to an unrelated packet', async t => {
  for(const [id,metadata] of [['direct',{packageId:null,recordKind:'direct_i9',recordId:'direct-record'}],
    ['packet-read',{packageId:'packet',recordKind:'item',recordId:'item'}]])
    t.insert('employee_sensitive_record_audit',{id,business_id:'a',user_id:'employee',actor_user_id:'owner',
      action:'employee_onboarding_media_read',metadata_json:JSON.stringify(metadata),created_at:now});
  const result=await t.read();assert.equal(result.status,200);
  assert.ok(result.activity.rows.some(row=>row.id==='packet-read'));
  assert.ok(!result.activity.rows.some(row=>row.id==='direct'));
});
if (failures.length) process.exitCode = 1;
else console.log('HR correction/history checks passed.');
