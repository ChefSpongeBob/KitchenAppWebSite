import assert from 'node:assert/strict';
import { createTestD1, loadServerModules } from './helpers/test-d1.mjs';

const test = createTestD1();
const { sqlite, db } = test;
const { deleteUnreferencedDocumentMedia, retryDocumentMediaCleanup } = loadServerModules()('src/lib/server/documentMediaCleanup.ts');
const now = Math.floor(Date.now() / 1000);
const objects = new Set();
const deleted = [];
const bucket = {
  async delete(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      deleted.push(key);
      objects.delete(key);
    }
  }
};
const url = key => `/api/documents/media/${key}`;
const key = (business, name) => `businesses/${business}/documents/${name}.pdf`;
const row = (business, object) => sqlite.prepare(`SELECT * FROM document_media_cleanup_retries WHERE business_id=? AND object_key=?`).get(business, object);
const hold = (id, business) => sqlite.prepare(`INSERT INTO privacy_record_holds
  (id, scope, business_id, reason_code, created_by, created_at) VALUES (?,'workspace',?,'legal','owner',?)`).run(id, business, now);
const release = id => sqlite.prepare('UPDATE privacy_record_holds SET released_at=? WHERE id=?').run(now, id);
const doc = (id, business, object) => sqlite.prepare(`INSERT INTO documents
  (id,business_id,slug,title,section,category,file_url,created_at,updated_at)
  VALUES (?,?,?,?,'Docs','Kitchen',?,?,?)`).run(id, business, id, id, url(object), now, now);
const unref = id => sqlite.prepare('DELETE FROM documents WHERE id=?').run(id);
const pending = object => ({ MEDIA_BUCKET: { async delete() { throw new Error('R2 unavailable'); } } });

try {
  sqlite.prepare(`INSERT INTO users (id,email,email_normalized,created_at,updated_at)
    VALUES ('owner','owner@example.invalid','owner@example.invalid',?,?)`).run(now, now);
  for (const business of ['a', 'b']) sqlite.prepare(`INSERT INTO businesses
    (id,name,slug,created_at,updated_at) VALUES (?,?,?,?,?)`).run(business, business, business, now, now);
  const failed = key('a', 'failed');
  const foreign = key('b', 'foreign');
  objects.add(failed); objects.add(foreign);
  doc('failed-doc', 'a', failed);
  doc('foreign-doc', 'b', foreign);
  unref('failed-doc');
  await assert.rejects(deleteUnreferencedDocumentMedia(db, pending(failed), 'a', [url(failed), url(foreign)]), /R2 unavailable/);
  assert.equal(row('a', failed).attempt_count, 1);
  await assert.rejects(deleteUnreferencedDocumentMedia(db, pending(failed), 'a', url(failed)), /R2 unavailable/);
  assert.equal(row('a', failed).attempt_count, 2, 'Repeated outages keep one retry row');
  assert.equal(row('b', foreign), undefined);
  assert.equal(objects.has(failed), true);
  assert.equal((await retryDocumentMediaCleanup(db, bucket, now)).processed, 0);
  assert.equal((await retryDocumentMediaCleanup(db, bucket, now + 301)).removed, 1);
  assert.equal(row('a', failed), undefined);
  assert.equal(objects.has(failed), false);
  assert.equal(objects.has(foreign), true);

  const referenced = key('a', 'referenced');
  objects.add(referenced);
  doc('referenced-doc', 'a', referenced);
  unref('referenced-doc');
  await assert.rejects(deleteUnreferencedDocumentMedia(db, pending(referenced), 'a', url(referenced)), /R2 unavailable/);
  doc('linked-doc', 'a', referenced);
  assert.equal((await retryDocumentMediaCleanup(db, bucket, now + 301)).referenced, 1);
  assert.equal(row('a', referenced), undefined);
  assert.equal(objects.has(referenced), true);
  unref('linked-doc');
  await deleteUnreferencedDocumentMedia(db, { MEDIA_BUCKET: bucket }, 'a', url(referenced));
  assert.equal(objects.has(referenced), false);

  const held = key('a', 'held');
  objects.add(held);
  doc('held-doc', 'a', held);
  unref('held-doc');
  hold('hold-a', 'a');
  await deleteUnreferencedDocumentMedia(db, { MEDIA_BUCKET: bucket }, 'a', url(held));
  assert.equal(objects.has(held), true);
  assert.equal(row('a', held).attempt_count, 0);
  assert.equal((await retryDocumentMediaCleanup(db, bucket, now + 3601)).deferred, 1);
  assert.equal(objects.has(held), true);
  release('hold-a');
  assert.equal((await retryDocumentMediaCleanup(db, bucket, now + 7202)).removed, 1);
  assert.equal(objects.has(held), false);

  const retryFailure = key('a', 'retry-failure');
  objects.add(retryFailure);
  await assert.rejects(deleteUnreferencedDocumentMedia(db, pending(retryFailure), 'a', url(retryFailure)), /R2 unavailable/);
  const first = row('a', retryFailure);
  assert.equal((await retryDocumentMediaCleanup(db, pending(retryFailure).MEDIA_BUCKET, now + 301)).failed, 1);
  assert.equal(row('a', retryFailure).attempt_count, 2);
  assert.ok(row('a', retryFailure).next_attempt_at > first.next_attempt_at);
  assert.equal((await retryDocumentMediaCleanup(db, bucket, now + 1202)).removed, 1);

  const interrupted = key('a', 'interrupted');
  objects.add(interrupted);
  const changedDb = { ...db, prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('SELECT value AS url FROM json_each')) return statement;
    return { bind(...args) { const bound = statement.bind(...args); return { async all() {
      const result = await bound.all();
      hold('hold-during-retry', 'a');
      return result;
    } }; } };
  } };
  await assert.rejects(deleteUnreferencedDocumentMedia(db, pending(interrupted), 'a', url(interrupted)), /R2 unavailable/);
  assert.equal((await retryDocumentMediaCleanup(changedDb, bucket, now + 301)).deferred, 1);
  assert.equal(objects.has(interrupted), true);
  release('hold-during-retry');
  assert.equal((await retryDocumentMediaCleanup(db, bucket, now + 3902)).removed, 1);

  const queryFailure = key('a', 'query-failure');
  objects.add(queryFailure);
  const unavailableDb = { ...db, prepare(sql) {
    if (sql.includes('SELECT value AS url FROM json_each')) throw new Error('D1 unavailable');
    return db.prepare(sql);
  } };
  await assert.rejects(deleteUnreferencedDocumentMedia(unavailableDb, { MEDIA_BUCKET: bucket }, 'a', url(queryFailure)), /D1 unavailable/);
  assert.equal(objects.has(queryFailure), true, 'Reference-check failure must not delete an object');
  assert.equal(row('a', queryFailure), undefined);
  objects.delete(queryFailure);

  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM document_media_cleanup_retries').get().n, 0);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(deleted.sort(), [failed, referenced, held, retryFailure, interrupted].sort());
  console.log('PASS document media retry: failed R2 delete, bounded backoff, tenant isolation, re-reference, hold/release and hold-arrival race');
} finally { test.close(); }
