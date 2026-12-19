import assert from 'node:assert/strict';
import { createTestD1, loadServerModules, formRequest } from './helpers/test-d1.mjs';
import { pdfFile } from './helpers/test-files.mjs';

const test = createTestD1();
const { sqlite, db } = test;
const now = Math.floor(Date.now() / 1000);
const load = loadServerModules();
const admin = load('src/lib/server/admin.ts');
const objects = new Set();
const removed = [];
const bucket = { async put(key) { objects.add(key); }, async delete(key) { removed.push(key); objects.delete(key); } };
const locals = { DB: db, MEDIA_BUCKET: bucket, businessId: 'a', userId: 'owner-a', userRole: 'admin', businessRole: 'owner', businessPermissionTemplate: 'owner' };
const oldKey = 'businesses/a/documents/original.pdf';
const foreignKey = 'businesses/b/documents/private.pdf';
const oldUrl = `/api/documents/media/${oldKey}`;
function insert(table, row) {
  const fields = Object.keys(row);
  sqlite.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`).run(...Object.values(row));
}
function request(fields, upload = true) {
  const body = new FormData();
  for (const [key, value] of Object.entries({ id: 'doc-a', title: 'Handbook', slug: 'handbook', category: 'Kitchen', section: 'Docs', file_url: oldUrl, ...fields })) body.set(key, value);
  if (upload) body.set('file', upload instanceof File ? upload : pdfFile('handbook.pdf'));
  return new Request('https://criminiops.com/admin/creator', { method: 'POST', body });
}
try {
  for (const business of ['a', 'b']) insert('businesses', { id: business, name: business, slug: business, created_at: now, updated_at: now });
  insert('documents', { id: 'doc-a', business_id: 'a', title: 'Handbook', slug: 'handbook', section: 'Docs', category: 'Kitchen', file_url: oldUrl, created_at: now, updated_at: now });
  objects.add(oldKey); objects.add(foreignKey);
  for (const unsafeUrl of ['javascript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///private.pdf']) {
    assert.equal((await admin.createDocument(request({ slug: 'unsafe-url', file_url: unsafeUrl }, false), locals)).status, 400);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE slug='unsafe-url'").get().n, 0);
  }
  assert.equal((await admin.createDocument(request({ slug: 'normal-link', file_url: 'https://example.invalid/handbook.pdf' }, false), locals)).success, true);
  for (const badFile of [
    new File(['<html>not a PDF</html>'], 'handbook.pdf', { type: 'application/pdf' }),
    new File(['%PDF-1.7\nincomplete'], 'handbook.pdf', { type: 'application/pdf' }),
    new File(['not an image'], 'handbook.png', { type: 'image/png' })
  ]) {
    const before = new Set(objects);
    assert.equal((await admin.createDocument(request({ slug: 'invalid' }, badFile), locals)).status, 400);
    assert.equal((await admin.updateDocument(request({ existing_file_url: oldUrl }, badFile), locals)).status, 400);
    assert.deepEqual(objects, before, 'Invalid documents must never be written to storage');
    assert.equal(sqlite.prepare("SELECT file_url FROM documents WHERE id='doc-a'").get().file_url, oldUrl);
  }
  const failedPut = { ...bucket, async put(key) { await bucket.put(key); throw new Error('lost upload response'); } };
  const beforeFailedPut = new Set(objects);
  assert.equal((await admin.createDocument(request({ slug: 'failed-put' }), { ...locals, MEDIA_BUCKET: failedPut })).status, 503);
  assert.equal((await admin.updateDocument(request({ existing_file_url: oldUrl }), { ...locals, MEDIA_BUCKET: failedPut })).status, 503);
  assert.deepEqual(objects, beforeFailedPut, 'A failed upload response must not leave an unreferenced object');
  assert.equal(sqlite.prepare("SELECT file_url FROM documents WHERE id='doc-a'").get().file_url, oldUrl);
  sqlite.exec("CREATE TRIGGER test_document_failure BEFORE UPDATE ON documents BEGIN SELECT RAISE(ABORT,'document rollback'); END");
  await assert.rejects(admin.updateDocument(request({ existing_file_url: oldUrl }), locals), /document rollback/);
  assert.equal(sqlite.prepare("SELECT file_url FROM documents WHERE id='doc-a'").get().file_url, oldUrl);
  assert.deepEqual(objects, new Set([oldKey, foreignKey]), 'Failed D1 update must preserve old files and clean the newly uploaded orphan');
  sqlite.exec('DROP TRIGGER test_document_failure');
  assert.equal((await admin.updateDocument(request({ existing_file_url: `/api/documents/media/${foreignKey}` }), locals)).status, 409);
  assert.equal((await admin.updateDocument(request({ existing_file_url: oldUrl }), locals)).success, true);
  assert.equal(objects.has(oldKey), false, 'Only the authoritative old document media is cleaned after successful D1 update');
  assert.equal(objects.has(foreignKey), true, 'Submitted existing_file_url must never authorize another tenant media deletion');
  const savedUrl = sqlite.prepare("SELECT file_url FROM documents WHERE id='doc-a'").get().file_url;
  const savedKey = savedUrl.replace('/api/documents/media/', '');
  insert('documents', { id: 'shared-a', business_id: 'a', title: 'Shared', slug: 'shared', section: 'Docs', category: 'Kitchen', file_url: savedUrl, created_at: now, updated_at: now });
  assert.equal((await admin.updateDocument(request({}), locals)).success, true);
  assert.equal(objects.has(savedKey), true, 'A file still referenced by another document must be preserved');
  const before = new Set(objects);
  sqlite.exec("CREATE TRIGGER test_document_create_failure BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT,'create rollback'); END");
  await assert.rejects(admin.createDocument(request({ slug: 'new-handbook' }), locals), /create rollback/);
  assert.deepEqual(objects, before, 'Failed creation cleans its new upload without touching saved media');
  sqlite.exec('DROP TRIGGER test_document_create_failure');
  assert.equal((await admin.updateDocument(request({ id: 'missing' }), locals)).status, 404);
  assert.equal((await admin.updateDocument(request({ id: 'doc-a' }), { ...locals, businessId: 'b' })).status, 404);
  assert.equal(objects.has(foreignKey), true);

  const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  const beginPausedUpload = fields => {
    const started = deferred(); const release = deferred();
    const pending = admin.updateDocument(request(fields), { ...locals, MEDIA_BUCKET: { ...bucket,
      async put(key) { await bucket.put(key); started.resolve(key); await release.promise; }
    } });
    return { started: started.promise, release: release.resolve, pending };
  };
  const first = beginPausedUpload({ title: 'First replacement' });
  const firstKey = await first.started;
  assert.equal((await admin.updateDocument(request({ title: 'Winning replacement' }), locals)).success, true);
  const winner = sqlite.prepare("SELECT file_url FROM documents WHERE id='doc-a'").get().file_url;
  first.release();
  assert.equal((await first.pending).status, 409);
  assert.equal(sqlite.prepare("SELECT file_url FROM documents WHERE id='doc-a'").get().file_url, winner);
  assert.equal(objects.has(firstKey), false, 'The losing upload is cleaned, not the winning one');
  assert.equal(objects.has(winner.replace('/api/documents/media/', '')), true);
  assert.equal((await admin.updateDocument(request({ existing_file_url: oldUrl, file_url: oldUrl }, false), locals)).status, 409);
  assert.equal(sqlite.prepare("SELECT file_url FROM documents WHERE id='doc-a'").get().file_url, winner, 'A stale form cannot restore a removed file');

  const edited = beginPausedUpload({ title: 'Must not overwrite concurrent metadata' });
  const editedKey = await edited.started;
  sqlite.exec("UPDATE documents SET title='Concurrent metadata edit' WHERE id='doc-a'");
  edited.release();
  assert.equal((await edited.pending).status, 409, 'Same-second metadata edits must also be detected');
  assert.equal(objects.has(editedKey), false);

  insert('list_sections', { id: 'section-a', business_id: 'a', domain: 'preplists', slug: 'daily', title: 'Daily', created_at: now, updated_at: now });
  insert('list_items', { id: 'item-a', business_id: 'a', section_id: 'section-a', content: 'Prep', created_at: now, updated_at: now });
  insert('item_attachments', { id: 'attachment-a', business_id: 'a', source_type: 'list_item', source_item_id: 'item-a', target_type: 'document', target_id: 'doc-a', created_at: now });
  sqlite.exec("CREATE TRIGGER test_document_delete_failure BEFORE DELETE ON documents WHEN OLD.id='doc-a' BEGIN SELECT RAISE(ABORT,'delete rollback'); END");
  await assert.rejects(admin.deleteDocument(request({}, false), locals), /delete rollback/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM item_attachments WHERE id='attachment-a'").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE id='doc-a'").get().n, 1);
  sqlite.exec('DROP TRIGGER test_document_delete_failure');
  const deleting = beginPausedUpload({ title: 'Deleted during upload' });
  const deletingKey = await deleting.started;
  assert.equal((await admin.deleteDocument(request({}, false), locals)).success, true);
  deleting.release();
  assert.equal((await deleting.pending).status, 409);
  assert.equal(objects.has(deletingKey), false);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE id='doc-a'").get().n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM item_attachments WHERE id='attachment-a'").get().n, 0);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  console.log('PASS document replacement: authoritative tenant lookup, DB-failure preservation, new-upload rollback cleanup, shared-file safety and no cross-tenant R2 deletion');
  console.log('PASS overlapping replacements, same-second edits, delete during upload and atomic document/attachment deletion rollback');
} finally { test.close(); }


async function checkDocumentHoldsAndReferences() {
  const fixture = createTestD1();
  const { sqlite, db } = fixture;
  const admin = loadServerModules()('src/lib/server/admin.ts');
  const now = Math.floor(Date.now() / 1000);
  const objects = new Set();
  const bucket = {
    async head(key) { return objects.has(key) ? { key } : null; },
    async put(key) { objects.add(key); },
    async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key); }
  };
  const insert = (table, row) => {
    const keys = Object.keys(row);
    sqlite.prepare('INSERT INTO ' + table + ' (' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')')
      .run(...Object.values(row));
  };
  const local = (businessId, database = db, media = bucket) => ({ DB: database, MEDIA_BUCKET: media,
    businessId, userId: 'owner', userRole: 'admin', businessRole: 'owner', businessPermissionTemplate: 'owner' });
  const addHold = (businessId, id = 'hold-' + businessId) => insert('privacy_record_holds', {
    id, scope: 'workspace', business_id: businessId, reason_code: 'legal', created_by: 'owner', created_at: now
  });
  const addDoc = (businessId, id, category = 'Kitchen') => {
    const key = 'businesses/' + businessId + '/documents/' + id + '.pdf';
    objects.add(key);
    insert('documents', { id, business_id: businessId, title: id, slug: id, section: 'Docs', category,
      file_url: '/api/documents/media/' + key, created_at: now, updated_at: now });
    return { key, url: '/api/documents/media/' + key };
  };
  const docForm = (id, url, file) => {
    const body = new FormData();
    for (const [key, value] of Object.entries({ id, title: id, slug: id, section: 'Docs', category: 'Kitchen', existing_file_url: url })) body.set(key, value);
    if (file) body.set('file', file);
    return new Request('https://criminiops.com/admin/creator', { method: 'POST', body });
  };
  const create = (businessId, slug, url, media = bucket) => admin.createDocument(formRequest({
    title: slug, slug, section: 'Docs', category: 'Kitchen', file_url: url
  }), local(businessId, db, media));
  try {
    insert('users', { id: 'owner', email: 'owner@example.invalid', email_normalized: 'owner@example.invalid', created_at: now, updated_at: now });
    for (const id of ['a', 'b']) insert('businesses', { id, name: id, slug: id, created_at: now, updated_at: now });
    const held = addDoc('a', 'held');
    const foreign = addDoc('b', 'foreign');
    insert('list_sections', { id: 'section', business_id: 'a', domain: 'preplists', slug: 'daily', title: 'Daily', created_at: now, updated_at: now });
    insert('list_items', { id: 'item', business_id: 'a', section_id: 'section', content: 'Prep', created_at: now, updated_at: now });
    insert('item_attachments', { id: 'attachment', business_id: 'a', source_type: 'list_item', source_item_id: 'item', target_type: 'document', target_id: 'held', created_at: now });
    addHold('a');
    assert.equal((await admin.deleteDocument(formRequest({ id: 'held' }), local('a'))).status, 409);
    assert.equal((await admin.deleteCreatorCategory(formRequest({ editor_type: 'document', category: 'Kitchen', delete_with_content: '1' }), local('a'))).status, 409);
    assert.equal((await admin.updateDocument(docForm('held', held.url, pdfFile('replacement.pdf')), local('a'))).status, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE id='held'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM item_attachments WHERE id='attachment'").get().n, 1);
    assert.equal(objects.has(held.key), true);
    assert.equal(objects.has(foreign.key), true);
    assert.equal((await admin.updateDocument(docForm('held', held.url), local('a'))).success, true, 'Metadata-only edits stay available');
    sqlite.prepare("UPDATE privacy_record_holds SET released_at=? WHERE id='hold-a'").run(now);
    assert.equal((await admin.deleteDocument(formRequest({ id: 'held' }), local('a'))).success, true);
    assert.equal(objects.has(held.key), false);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM item_attachments WHERE id='attachment'").get().n, 0);
    assert.equal(objects.has(foreign.key), true);

    const heldAtCommit = addDoc('a', 'held-at-commit');
    let added = false;
    const racingDb = { ...db, async batch(statements) {
      if (!added) { added = true; addHold('a', 'hold-at-commit'); }
      return db.batch(statements);
    } };
    assert.equal((await admin.deleteDocument(formRequest({ id: 'held-at-commit' }), local('a', racingDb))).status, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE id='held-at-commit'").get().n, 1);
    assert.equal(objects.has(heldAtCommit.key), true);
    sqlite.prepare("UPDATE privacy_record_holds SET released_at=? WHERE id='hold-at-commit'").run(now);

    const heldDuringUpload = addDoc('a', 'held-during-upload');
    const uploadingBucket = { ...bucket, async put(key) { await bucket.put(key); addHold('a', 'hold-during-upload'); } };
    assert.equal((await admin.updateDocument(docForm('held-during-upload', heldDuringUpload.url, pdfFile('replacement.pdf')), local('a', db, uploadingBucket))).status, 409);
    assert.equal(sqlite.prepare("SELECT file_url FROM documents WHERE id='held-during-upload'").get().file_url, heldDuringUpload.url);
    assert.equal(objects.has(heldDuringUpload.key), true);
    assert.equal([...objects].filter(key => key.includes('/held-during-upload/')).length, 0, 'Rejected staged upload is cleaned');
    sqlite.prepare("UPDATE privacy_record_holds SET released_at=? WHERE id='hold-during-upload'").run(now);

    const categoryRace = addDoc('a', 'category-race', 'Race Category');
    let categoryHold = false;
    const categoryDb = { ...db, async batch(statements) {
      if (!categoryHold) { categoryHold = true; addHold('a', 'hold-category-race'); }
      return db.batch(statements);
    } };
    assert.equal((await admin.deleteCreatorCategory(formRequest({ editor_type: 'document', category: 'Race Category', delete_with_content: '1' }), local('a', categoryDb))).status, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE id='category-race'").get().n, 1);
    assert.equal(objects.has(categoryRace.key), true);
    sqlite.prepare("UPDATE privacy_record_holds SET released_at=? WHERE id='hold-category-race'").run(now);

    const shared = addDoc('a', 'shared');
    assert.equal((await create('a', 'shared-link', 'https://criminiops.com' + shared.url)).success, true);
    assert.equal(sqlite.prepare("SELECT file_url FROM documents WHERE slug='shared-link' AND business_id='a'").get().file_url, shared.url);
    assert.equal((await admin.deleteDocument(formRequest({ id: 'shared' }), local('a'))).success, true);
    assert.equal(objects.has(shared.key), true, 'Existing linked file is preserved');
    assert.equal((await create('b', 'foreign-attempt', shared.url)).status, 404);
    assert.equal((await create('a', 'external-link', 'https://example.invalid/handbook.pdf')).success, true);

    const uploadForm = new FormData();
    uploadForm.set('title', 'Ordinary upload'); uploadForm.set('file', pdfFile('ordinary.pdf'));
    const invalidOrigin = { ...local('a'), env: { APP_BASE_URL: 'not-a-url' } };
    assert.equal((await admin.createDocument(new Request('https://criminiops.com/admin/creator', { method: 'POST', body: uploadForm }), invalidOrigin)).success, true,
      'An optional malformed origin must not interrupt a normal upload');

    const legacy = addDoc('a', 'legacy-original');
    insert('documents', { id: 'legacy-alias', business_id: 'a', title: 'Legacy alias', slug: 'legacy-alias',
      section: 'Docs', category: 'Kitchen', file_url: 'https://criminiops.com' + legacy.url, created_at: now, updated_at: now });
    assert.equal((await admin.deleteDocument(formRequest({ id: 'legacy-original' }), local('a'))).success, true);
    assert.equal(objects.has(legacy.key), true, 'A previously saved absolute link still protects its file');
    assert.equal((await create('a', 'legacy-new-link', legacy.url)).success, true, 'A saved absolute source can still be linked');

    const stale = addDoc('a', 'stale');
    assert.equal((await admin.deleteDocument(formRequest({ id: 'stale' }), local('a'))).success, true);
    assert.equal((await create('a', 'stale-link', stale.url)).status, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE slug='stale-link' AND business_id='a'").get().n, 0);

    const raced = addDoc('a', 'raced');
    let racedCreation;
    const racingBucket = { ...bucket, async delete(keys) {
      racedCreation = await create('a', 'raced-link', raced.url);
      await bucket.delete(keys);
    } };
    assert.equal((await admin.deleteDocument(formRequest({ id: 'raced' }), local('a', db, racingBucket))).success, true);
    assert.equal(racedCreation.status, 409, 'A direct reference cannot resurrect a file after its last source is removed');
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE slug='raced-link' AND business_id='a'").get().n, 0);
    assert.equal(objects.has(raced.key), false);

    const missing = addDoc('a', 'missing-object');
    objects.delete(missing.key);
    assert.equal((await create('a', 'missing-object-link', missing.url)).status, 409);
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
    console.log('PASS document holds: individual/category deletion, replacement, metadata edits, release, tenant scope and commit-time races');
    console.log('PASS internal document links: existing/external links, deleted/missing objects, tenant scope and cleanup interleaving');
  } finally { fixture.close(); }
}

await checkDocumentHoldsAndReferences();


async function checkBrandingStorage() {
  async function check(name, run) {
    const fixture = createTestD1();
    const { sqlite, db } = fixture;
    const load = loadServerModules();
    const admin = load('src/lib/server/admin.ts');
    const editor = load('src/routes/admin/app-editor/+page.server.ts');
    const legal = load('src/lib/server/legal.ts');
    const now = Math.floor(Date.now() / 1000);
    const key = 'businesses/a/branding/original.jpg';
    const foreignKey = 'businesses/b/branding/private.jpg';
    const url = '/api/documents/media/' + key;
    const objects = new Set([key, foreignKey]);
    const bucket = {
      async head(k) { return objects.has(k) ? { key: k } : null; },
      async put(k) { objects.add(k); },
      async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k); }
    };
    const locals = { DB: db, MEDIA_BUCKET: bucket, businessId: 'a', userId: 'owner', userRole: 'admin',
      businessRole: 'owner', businessPermissionTemplate: 'owner' };
    const insert = (table, row) => {
      const fields = Object.keys(row);
      sqlite.prepare('INSERT INTO ' + table + ' (' + fields.join(',') + ') VALUES (' + fields.map(() => '?').join(',') + ')')
        .run(...Object.values(row));
    };
    for (const id of ['a', 'b']) insert('businesses', { id, name: id, slug: id, sidebar_logo_url: id === 'a' ? url : '/api/documents/media/' + foreignKey, created_at: now, updated_at: now });
    insert('users', { id: 'owner', email: 'owner@example.invalid', email_normalized: 'owner@example.invalid', created_at: now, updated_at: now });
    insert('business_users', { business_id: 'a', user_id: 'owner', role: 'owner', permission_template: 'owner', created_at: now, updated_at: now });
    insert('legal_agreements', { id: 'accepted', business_id: 'a', user_id: 'owner', agreement_key: legal.LIABILITY_AGREEMENT_KEY,
      agreement_version: legal.LIABILITY_AGREEMENT_VERSION, accepted_at: now, created_at: now });
    const form = ({ name: businessName = 'a', remove = false, file } = {}) => {
      const data = new FormData(); data.set('business_name', businessName);
      if (remove) data.set('remove_logo', '1');
      if (file) data.set('sidebar_logo', file);
      return new Request('https://criminiops.com/admin/app-editor', { method: 'POST', body: data });
    };
    const jpg = () => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], 'logo.jpg', { type: 'image/jpeg' });
    const save = (fields = {}, context = locals) => editor.actions.save_branding({ request: form(fields), locals: context });
    const addLink = (slug, context = locals) => admin.createDocument(formRequest({ title: slug, slug, category: 'Kitchen', section: 'Docs', file_url: url }), context);
    const current = () => sqlite.prepare("SELECT name, sidebar_logo_url FROM businesses WHERE id='a'").get();
    try {
      await run({ fixture, sqlite, db, now, key, foreignKey, url, objects, bucket, locals, insert, jpg, save, addLink, current, admin, load });
      assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
      console.log('PASS logo storage: ' + name);
    } finally { fixture.close(); }
  }
  await check('logo upload still requires the current Terms without changing saved branding', async ({ sqlite, key, foreignKey, objects, jpg, save, current, url }) => {
    sqlite.exec("DELETE FROM legal_agreements WHERE id='accepted'");
    assert.equal((await save({ file: jpg() })).status, 428);
    assert.equal(current().sidebar_logo_url, url);
    assert.deepEqual(objects, new Set([key, foreignKey]));
  });
  await check('a shared logo stays available until its final document reference is removed', async ({ insert, now, url, key, foreignKey, objects, save, current, admin, locals }) => {
    insert('documents', { id: 'shared-logo', business_id: 'a', title: 'Shared logo', slug: 'shared-logo', section: 'Docs', category: 'Kitchen', file_url: url, created_at: now, updated_at: now });
    assert.equal((await save({ remove: true })).success, true);
    assert.equal(current().sidebar_logo_url, null);
    assert.equal(objects.has(key), true);
    assert.equal((await admin.deleteDocument(formRequest({ id: 'shared-logo' }), locals)).success, true);
    assert.equal(objects.has(key), false);
    assert.equal(objects.has(foreignKey), true);
  });
  await check('replacement commits before cleaning an unshared old file', async ({ sqlite, url, key, foreignKey, objects, bucket, locals, jpg, save, current }) => {
    const checkingBucket = { ...bucket, async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) if (k === key) assert.notEqual(current().sidebar_logo_url, url, 'Do not delete before the DB commit');
      await bucket.delete(keys);
    } };
    assert.equal((await save({ file: jpg() }, { ...locals, MEDIA_BUCKET: checkingBucket })).success, true);
    assert.notEqual(current().sidebar_logo_url, url);
    assert.equal(objects.has(current().sidebar_logo_url.slice('/api/documents/media/'.length)), true);
    assert.equal(objects.has(key), false);
    assert.equal(objects.has(foreignKey), true);
  });
  await check('failed D1 save and failed upload preserve the old logo and clean the staged file', async ({ sqlite, url, key, foreignKey, objects, bucket, locals, jpg, save, current }) => {
    sqlite.exec("CREATE TRIGGER fail_branding BEFORE UPDATE ON businesses WHEN OLD.id='a' BEGIN SELECT RAISE(ABORT,'forced branding failure'); END");
    assert.equal((await save({ file: jpg() })).status, 503);
    assert.equal(current().sidebar_logo_url, url);
    assert.deepEqual(objects, new Set([key, foreignKey]));
    sqlite.exec('DROP TRIGGER fail_branding');
    const failedPut = { ...bucket, async put(k) { await bucket.put(k); throw new Error('lost put response'); } };
    assert.equal((await save({ file: jpg() }, { ...locals, MEDIA_BUCKET: failedPut })).status, 503);
    assert.equal(current().sidebar_logo_url, url);
    assert.deepEqual(objects, new Set([key, foreignKey]));
  });
  await check('cleanup outage does not misreport a committed save', async ({ url, key, objects, bucket, locals, jpg, save, current }) => {
    const failingDelete = { ...bucket, async delete() { throw new Error('storage unavailable'); } };
    assert.equal((await save({ file: jpg() }, { ...locals, MEDIA_BUCKET: failingDelete })).success, true);
    assert.notEqual(current().sidebar_logo_url, url);
    assert.equal(objects.has(key), true);
    assert.equal(objects.has(current().sidebar_logo_url.slice('/api/documents/media/'.length)), true);
  });
  await check('a document linked during upload protects the old file', async ({ key, objects, bucket, locals, jpg, save, addLink, current, url }) => {
    let release, started; const waiting = new Promise(resolve => { release = resolve; }); const uploaded = new Promise(resolve => { started = resolve; });
    const pausedBucket = { ...bucket, async put(k) { await bucket.put(k); started(); await waiting; } };
    const pending = save({ file: jpg() }, { ...locals, MEDIA_BUCKET: pausedBucket });
    await uploaded;
    assert.equal((await addLink('linked-before-save')).success, true);
    release();
    assert.equal((await pending).success, true);
    assert.notEqual(current().sidebar_logo_url, url);
    assert.equal(objects.has(key), true);
  });
  await check('a link cannot revive an unreferenced logo while cleanup is deleting it', async ({ sqlite, key, objects, bucket, locals, save, addLink }) => {
    let linked;
    const racingBucket = { ...bucket, async delete(keys) { linked = await addLink('too-late'); await bucket.delete(keys); } };
    assert.equal((await save({ remove: true }, { ...locals, MEDIA_BUCKET: racingBucket })).success, true);
    assert.equal(linked.status, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE slug='too-late'").get().n, 0);
    assert.equal(objects.has(key), false);
  });
  await check('an overlapping branding edit wins without a stale overwrite or orphan', async ({ key, objects, bucket, locals, jpg, save, current, url }) => {
    let release, started; const waiting = new Promise(resolve => { release = resolve; }); const uploaded = new Promise(resolve => { started = resolve; });
    const pausedBucket = { ...bucket, async put(k) { await bucket.put(k); started(k); await waiting; } };
    const pending = save({ name: 'Stale', file: jpg() }, { ...locals, MEDIA_BUCKET: pausedBucket });
    const staged = await uploaded;
    assert.equal((await save({ name: 'Winner' })).success, true);
    release();
    assert.equal((await pending).status, 409);
    assert.equal(current().name, 'Winner');
    assert.equal(current().sidebar_logo_url, url);
    assert.equal(objects.has(key), true);
    assert.equal(objects.has(staged), false);
  });
  await check('an interrupted database response never deletes the committed new logo', async ({ db, url, objects, bucket, locals, jpg, save, current }) => {
    const interruptedDb = { ...db, prepare(sql) {
      const statement = db.prepare(sql);
      if (!/UPDATE businesses\s+SET name/.test(sql)) return statement;
      return { bind(...values) { const bound = statement.bind(...values); return { async run() { await bound.run(); throw new Error('lost commit response'); } }; } };
    } };
    assert.equal((await save({ file: jpg() }, { ...locals, DB: interruptedDb })).status, 503);
    assert.notEqual(current().sidebar_logo_url, url);
    assert.equal(objects.has(current().sidebar_logo_url.slice('/api/documents/media/'.length)), true);
  });
  await check('older absolute logo URLs remain accessible and can be shared safely', async ({ sqlite, url, key, objects, locals, load, addLink, save }) => {
    sqlite.prepare("UPDATE businesses SET sidebar_logo_url=? WHERE id='a'").run('https://criminiops.com' + url);
    const media = load('src/routes/api/documents/media/[...key]/+server.ts');
    const result = await media.GET({ params: { key }, locals: { ...locals, env: { DB: locals.DB, DOC_MEDIA: {
      async get() { return { body: 'logo fixture', httpMetadata: { contentType: 'image/jpeg' }, httpEtag: 'fixture' }; }
    } } }, request: new Request('https://criminiops.com' + url) });
    assert.equal(result.status, 200);
    assert.equal((await addLink('legacy-logo-link')).success, true);
    assert.equal((await save({ remove: true })).success, true);
    assert.equal(objects.has(key), true);
  });
  await check('older HR template links also protect a shared logo', async ({ insert, now, key, url, objects, save, addLink, admin, locals }) => {
    insert('employee_onboarding_template_items', { id: 'legacy-template', business_id: 'a', title: 'Policy', source_file_url: 'https://criminiops.com' + url, created_at: now, updated_at: now });
    assert.equal((await save({ remove: true })).success, true);
    assert.equal(objects.has(key), true, 'The existing HR template still refers to the file');
    assert.equal((await addLink('linked-from-template')).success, true);
    assert.equal(objects.has(key), true, 'Creating the new document must not affect the shared file');
  });
  await check('foreign-tenant media is never deleted even for a bad legacy logo reference', async ({ sqlite, foreignKey, objects, save, current }) => {
    sqlite.prepare("UPDATE businesses SET sidebar_logo_url=? WHERE id='a'").run('/api/documents/media/' + foreignKey);
    assert.equal((await save({ remove: true })).success, true);
    assert.equal(current().sidebar_logo_url, null);
    assert.equal(objects.has(foreignKey), true);
  });
}

await checkBrandingStorage();

async function checkMediaReadOutage() {
  const fixture = createTestD1();
  const { sqlite, db } = fixture;
  const logs = [];
  const load = loadServerModules({ '#lib/server/observability.ts': {
    logOperationalEvent(entry) { logs.push(entry); }, logOperationalError(entry) { logs.push(entry); }
  } });
  const media = load('src/routes/api/documents/media/[...key]/+server.ts');
  const { defaultAppFeatureModes } = load('src/lib/features/appFeatures.ts');
  const now = Math.floor(Date.now() / 1000);
  const documentKey = 'businesses/a/documents/handbook/fixture.pdf';
  const menuKey = 'businesses/a/documents/menu/fixture.pdf';
  const logoKey = 'businesses/a/branding/fixture.jpg';
  const missingKey = 'businesses/a/documents/missing/fixture.pdf';
  const fileUrl = key => '/api/documents/media/' + key;
  const objects = new Map([[documentKey, 'handbook'], [menuKey, 'menu'], [logoKey, 'logo']]);
  let outage = true, reads = 0;
  const bucket = { async get(key) {
    reads++;
    if (outage) throw new Error('private storage provider details');
    return objects.has(key) ? { body: objects.get(key), httpMetadata: { contentType: 'application/pdf' }, httpEtag: 'fixture' } : null;
  } };
  const locals = { DB: db, env: { DB: db, DOC_MEDIA: bucket }, businessId: 'a', userId: 'owner', userRole: 'admin',
    businessRole: 'owner', businessPermissionTemplate: 'owner' };
  const read = (key, context = locals) => media.GET({ params: { key }, locals: context,
    request: new Request('https://criminiops.com' + fileUrl(key)) });
  try {
    for (const id of ['a', 'b']) sqlite.prepare('INSERT INTO businesses(id,name,slug,sidebar_logo_url,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(id, id, id, id === 'a' ? fileUrl(logoKey) : null, now, now);
    for (const [id, key, section] of [['document', documentKey, 'Docs'], ['menu', menuKey, 'Menu'], ['missing', missingKey, 'Docs']]) {
      sqlite.prepare('INSERT INTO documents(id,business_id,title,slug,section,category,file_url,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, 'a', id, id, section, 'Kitchen', fileUrl(key), now, now);
    }
    const changesBefore = sqlite.prepare('SELECT total_changes() AS n').get().n;
    for (const key of [documentKey, menuKey, logoKey]) {
      const response = await read(key);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(await response.text(), 'Document temporarily unavailable. Please try again.');
    }
    assert.equal(logs.filter(entry => entry.event === 'document_media_storage_unavailable').length, 3);
    assert.equal(JSON.stringify(logs).includes('private storage provider details'), false);
    assert.equal(sqlite.prepare('SELECT total_changes() AS n').get().n, changesBefore);
    const beforeForeign = reads;
    assert.equal((await read(documentKey, { ...locals, businessId: 'b' })).status, 404);
    assert.equal(reads, beforeForeign, 'Another restaurant must be denied before the bucket is accessed');
    assert.equal((await read(documentKey, { ...locals, featureModes: { ...defaultAppFeatureModes, documents: 'off' } })).status, 403);
    assert.equal((await read(menuKey, { ...locals, featureModes: { ...defaultAppFeatureModes, menus: 'off' } })).status, 403);
    assert.equal(reads, beforeForeign, 'Disabled document and menu features must be denied before the bucket is accessed');
    outage = false;
    for (const [key, body] of objects) {
      const response = await read(key);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(await response.text(), body);
    }
    assert.equal((await read(missingKey)).status, 404);
    assert.equal(sqlite.prepare('SELECT total_changes() AS n').get().n, changesBefore);
    console.log('PASS document/menu/logo read outage: private 503, no provider details or writes, tenant denial and successful recovery');
  } finally { fixture.close(); }
}

await checkMediaReadOutage();
