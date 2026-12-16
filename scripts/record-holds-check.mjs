import assert from 'node:assert/strict';
import { createTestD1, loadServerModules, formRequest } from './helpers/test-d1.mjs';
import { createTestR2 } from './helpers/test-r2.mjs';

const test = createTestD1(), { db, sqlite } = test, load = loadServerModules();
const now = Math.floor(Date.now() / 1000), old = now - 400 * 86400;
const insert = (table, row) => {
  const keys = Object.keys(row);
  sqlite.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?')})`).run(...Object.values(row));
};
const holds = load('src/lib/server/recordHolds.ts');
const archive = load('src/lib/server/temperatureArchive.ts');
const count = (table, business) => sqlite.prepare(`SELECT COUNT(*) n FROM ${table} WHERE business_id = ?`).get(business).n;
const hold = (id, business) => insert('privacy_record_holds', { id, scope: 'workspace', business_id: business,
  reason_code: 'legal', created_by: 'operator', created_at: now });
try {
  insert('users', { id: 'operator', email: 'operator@example.invalid', email_normalized: 'operator@example.invalid', created_at: now, updated_at: now });
  for (const id of ['a', 'b']) {
    insert('businesses', { id, name: id, slug: id, created_at: now, updated_at: now });
    insert('announcement_history', { id, business_id: id, content: 'Preserved announcement', created_at: old });
    insert('checklist_completed_runs', { id, business_id: id, section_id: 'old', section_title_snapshot: 'Old', submitted_by_name_snapshot: 'Person', submitted_at: old });
    insert('checklist_completed_run_items', { run_id: id, business_id: id, item_id: 'old', item_name_snapshot: 'Task', completed_by_name_snapshot: 'Person' });
    insert('list_item_activity_events', { id, business_id: id, domain: 'checklists', section_id: 'old', item_id: 'old', item_name_snapshot: 'Task', event_type: 'checked', occurred_at: old });
    insert('operational_events', { id, business_id: id, event_type: 'test', category: 'onboarding', title: 'Event', body: 'Event', delivery_status: 'delivered', expires_at: old, created_at: old, updated_at: old });
    insert('platform_diagnostic_issues', { id, business_id: id, area: 'app', route_id: '/app', operation: 'GET', kind: 'server_error', status: 500, first_seen_at: old, last_seen_at: old, max_duration_ms: 0, last_request_id: 'synthetic-request' });
    insert('platform_request_metrics', { scope_key: 'business:' + id, business_id: id, bucket: old });
  }
  insert('platform_request_metrics', { scope_key: 'platform', bucket: old });
  hold('hold-a', 'a');
  insert('privacy_record_holds', { id: 'account-hold', scope: 'user', user_id: 'operator', reason_code: 'dispute', created_by: 'operator', created_at: now });
  assert.deepEqual([...(await holds.heldWorkspaceBusinesses(db, ['a', 'b']))], ['a']);
  assert.throws(() => holds.workspaceExpiryAllowed('untrusted; DELETE FROM users'), /Invalid hold scope/);

  const admin = load('src/lib/server/admin.ts');
  const addIdea = (id, business, status, reviewedAt) => {
    insert('whiteboard_posts', { id, business_id: business, content: 'Synthetic idea', created_at: old, updated_at: old });
    insert('whiteboard_review', { post_id: id, business_id: business, status, reviewed_at: reviewedAt });
  };
  addIdea('held-idea', 'a', 'rejected', old);
  addIdea('held-manual-release', 'a', 'approved', old);
  insert('whiteboard_votes', { post_id: 'held-idea', business_id: 'a', user_id: 'operator', created_at: old });
  for (let index = 0; index < 51; index++) addIdea('ordinary-' + index, 'b', 'rejected', old);
  addIdea('ordinary-approved', 'b', 'approved', old);
  addIdea('ordinary-pending', 'b', 'pending', old);
  addIdea('ordinary-recent', 'b', 'rejected', now);
  await admin.cleanupExpiredRejectedWhiteboardIdeas(db, 'a');
  const beforeWhiteboardQueries = test.queryCount;
  await admin.cleanupExpiredRejectedWhiteboardIdeas(db, 'b');
  assert.ok(test.queryCount - beforeWhiteboardQueries <= 2, 'Cleanup should use bounded queries, not one per idea');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_posts WHERE id='held-idea'").get().n, 1, 'A restaurant hold must preserve the idea');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_review WHERE post_id='held-idea'").get().n, 1, 'A hold must preserve its review');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_votes WHERE post_id='held-idea'").get().n, 1, 'A hold must preserve its votes');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_review WHERE business_id='b' AND status='rejected' AND reviewed_at=?").get(old).n, 1, 'Unheld cleanup remains limited to 50 old ideas');
  for (const id of ['ordinary-approved', 'ordinary-pending', 'ordinary-recent']) {
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM whiteboard_posts WHERE id=?').get(id).n, 1, id + ' must not expire');
  }

  const managerLocals = (businessId, database = db) => ({ DB: database, businessId, userId: 'operator', userRole: 'admin', businessRole: 'owner', businessPermissionTemplate: 'owner' });
  const removeIdea = (id, businessId, database = db) => admin.deleteWhiteboard(formRequest({ id }, '/admin'), managerLocals(businessId, database));
  assert.equal((await removeIdea('held-idea', 'a')).status, 409, 'Manual removal must respect a restaurant hold');
  assert.equal((await removeIdea('held-manual-release', 'a')).status, 409);
  assert.equal((await removeIdea('held-idea', 'b')).status, 404, 'Another restaurant cannot remove the idea');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_posts WHERE id='held-idea'").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_review WHERE post_id='held-idea'").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_votes WHERE post_id='held-idea'").get().n, 1);
  assert.equal((await removeIdea('ordinary-approved', 'b')).success, true, 'Unheld manual removal remains available');

  for (const id of ['whiteboard-race', 'whiteboard-failure', 'whiteboard-status', 'whiteboard-trigger', 'whiteboard-manual-race']) insert('businesses', { id, name: id, slug: id, created_at: now, updated_at: now });
  addIdea('manual-race-idea', 'whiteboard-manual-race', 'approved', old);
  insert('whiteboard_votes', { post_id: 'manual-race-idea', business_id: 'whiteboard-manual-race', user_id: 'operator', created_at: old });
  const manualRaceDb = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!/DELETE FROM whiteboard_posts/i.test(sql)) return statement;
    return { bind(...values) { const bound = statement.bind(...values); return { async run() {
      hold('whiteboard-manual-race-hold', 'whiteboard-manual-race');
      return bound.run();
    } }; } };
  }, batch: statements => db.batch(statements) };
  assert.equal((await removeIdea('manual-race-idea', 'whiteboard-manual-race', manualRaceDb)).status, 409);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_posts WHERE id='manual-race-idea'").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_votes WHERE post_id='manual-race-idea'").get().n, 1);
  addIdea('race-idea', 'whiteboard-race', 'rejected', old);
  const whiteboardRaceDb = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!/DELETE FROM whiteboard_posts/i.test(sql)) return statement;
    return { bind(...values) { const bound = statement.bind(...values); return { async run() {
      hold('whiteboard-race-hold', 'whiteboard-race');
      return bound.run();
    } }; } };
  }, batch: statements => db.batch(statements) };
  await admin.cleanupExpiredRejectedWhiteboardIdeas(whiteboardRaceDb, 'whiteboard-race');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_posts WHERE id='race-idea'").get().n, 1, 'A hold applied before deletion must win');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_review WHERE post_id='race-idea'").get().n, 1);

  addIdea('failure-idea', 'whiteboard-failure', 'rejected', old);
  const whiteboardFailureDb = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!/DELETE FROM whiteboard_posts/i.test(sql)) return statement;
    return { bind(...values) { statement.bind(...values); return { async run() { throw new Error('synthetic cleanup failure'); } }; } };
  }, batch: statements => db.batch(statements) };
  await assert.rejects(admin.cleanupExpiredRejectedWhiteboardIdeas(whiteboardFailureDb, 'whiteboard-failure'), /synthetic cleanup failure/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_posts WHERE id='failure-idea'").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_review WHERE post_id='failure-idea'").get().n, 1, 'A failed cleanup must not partially remove a review');
  addIdea('status-idea', 'whiteboard-status', 'rejected', old);
  const statusRaceDb = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!/DELETE FROM whiteboard_posts/i.test(sql)) return statement;
    return { bind(...values) { const bound = statement.bind(...values); return { async run() {
      sqlite.exec("UPDATE whiteboard_review SET status='approved' WHERE post_id='status-idea'");
      return bound.run();
    } }; } };
  }, batch: statements => db.batch(statements) };
  await admin.cleanupExpiredRejectedWhiteboardIdeas(statusRaceDb, 'whiteboard-status');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_posts WHERE id='status-idea'").get().n, 1, 'A newly approved idea must not expire');
  assert.equal(sqlite.prepare("SELECT status FROM whiteboard_review WHERE post_id='status-idea'").get().status, 'approved');

  addIdea('trigger-idea', 'whiteboard-trigger', 'rejected', old);
  insert('whiteboard_votes', { post_id: 'trigger-idea', business_id: 'whiteboard-trigger', user_id: 'operator', created_at: old });
  sqlite.exec("CREATE TRIGGER whiteboard_test_failure BEFORE DELETE ON whiteboard_posts WHEN OLD.id='trigger-idea' BEGIN SELECT RAISE(ABORT,'synthetic statement failure'); END");
  await assert.rejects(admin.cleanupExpiredRejectedWhiteboardIdeas(db, 'whiteboard-trigger'), /synthetic statement failure/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_posts WHERE id='trigger-idea'").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_review WHERE post_id='trigger-idea'").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_votes WHERE post_id='trigger-idea'").get().n, 1);
  sqlite.exec('DROP TRIGGER whiteboard_test_failure');
  console.log('PASS automatic and manual whiteboard deletion respect holds, preserve scope and votes, enforce limits and fail safely');
  await load('src/lib/server/checklistHistory.ts').cleanupChecklistHistory(db, now);
  await load('src/lib/server/platformDiagnostics.ts').cleanupPlatformDiagnostics(db, now);
  for (const business of ['a', 'b']) {
    await load('src/lib/server/announcements.ts').loadAnnouncementHistory(db, business);
    assert.equal(await load('src/lib/server/operationalEvents.ts').cleanupOperationalEvents(db, business, 250, now), business === 'a' ? 0 : 1);
  }
  for (const table of ['announcement_history', 'checklist_completed_runs', 'checklist_completed_run_items', 'list_item_activity_events', 'operational_events', 'platform_diagnostic_issues', 'platform_request_metrics']) {
    assert.equal(count(table, 'a'), 1, table + ' must preserve held restaurant evidence');
    assert.equal(count(table, 'b'), 0, table + ' must retain ordinary cleanup');
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM platform_request_metrics WHERE scope_key='platform'").get().n, 0);
  console.log('PASS held restaurant histories/diagnostics survive indexed cleanup; unheld restaurant and platform telemetry expire normally');

  const storage = createTestR2(), reading = { id: 1, sensor_id: 1, sensor_name: 'Cooler', temperature: 39, humidity_pct: 50, ts: old };
  for (const business of ['a', 'b']) await archive.archiveTemperatureReadings(storage.bucket, business, [reading], now);
  storage.objects.set('businesses/a/documents/keep.pdf', { body: 'Original', etag: 'original' });
  assert.equal(await archive.cleanupTemperatureArchives(storage.bucket, db, now), 1);
  assert.ok([...storage.objects.keys()].some(key => key.endsWith('/a.csv')));
  assert.ok(storage.objects.has('businesses/a/documents/keep.pdf'));
  const before = storage.calls.delete;
  await assert.rejects(archive.cleanupTemperatureArchives(storage.bucket, { prepare() { throw Error('Hold lookup unavailable'); } }, now), /Hold lookup unavailable/);
  assert.equal(storage.calls.delete, before, 'Hold lookup failure must never discard archives');

  const paginated = createTestR2(), cutoffDay = new Date((now - 61 * 86400) * 1000).toISOString().slice(0, 10);
  // Distinct held-day keys span more than one R2 page; the next restaurant must still expire.
  for (let index = 0; index < 1001; index++) {
    const day = new Date((now - (1100 - index) * 86400) * 1000).toISOString().slice(0, 10);
    paginated.objects.set(`temperature-reports/v1/${day}/a.csv`, { body: 'held', etag: String(index) });
  }
  const unheldKey = `temperature-reports/v1/${cutoffDay}/b.csv`;
  paginated.objects.set(unheldKey, { body: 'unheld', etag: 'unheld' });
  const pages = [...paginated.objects.keys()].sort();
  const pagingBucket = { ...paginated.bucket, async list({ cursor, limit }) {
    const offset = Number(cursor ?? 0), next = offset + limit;
    return { objects: pages.slice(offset, next).map(key => ({ key })), truncated: next < pages.length, cursor: String(next) };
  } };
  const queriesBefore = test.queryCount;
  assert.equal(await archive.cleanupTemperatureArchives(pagingBucket, db, now), 1);
  assert.equal(test.queryCount - queriesBefore, 2, 'Hold lookup must be one bound query per page, not per file');
  assert.equal(paginated.objects.has(unheldKey), false);
  assert.equal(paginated.objects.size, 1001);

  // A hold applied between operational-event selection and deletion must win.
  sqlite.exec("UPDATE privacy_record_holds SET released_at=1 WHERE id='hold-a'");
  const racingDb = { prepare(sql) {
    if (sql.startsWith('DELETE FROM operational_events')) {
      sqlite.exec("UPDATE privacy_record_holds SET released_at=NULL WHERE id='hold-a'");
    }
    return db.prepare(sql);
  }, batch: statements => db.batch(statements) };
  assert.equal(await load('src/lib/server/operationalEvents.ts').cleanupOperationalEvents(racingDb, 'a', 250, now), 0);
  assert.equal(count('operational_events', 'a'), 1);

  // Live temperature rotation stays bounded, but archives even very old held readings first.
  for (let index = 0; index < 25; index++) insert('temps', { business_id: 'a', sensor_id: 1, temperature: 39, ts: old + index * 1200 });
  assert.equal((await load('src/lib/server/retention.ts').cleanupExpiredTemps(db, storage.bucket, 'a', undefined, now)).removed, 1);
  assert.equal(count('temps', 'a'), 24);
  const saved = [...storage.objects.entries()].find(([key]) => key.endsWith('/a.csv'));
  assert.ok(archive.readTemperatureArchive(saved[1].body).some(row => row.ts === old));

  sqlite.exec("UPDATE privacy_record_holds SET released_at=1 WHERE id='hold-a'");
  assert.equal((await removeIdea('held-manual-release', 'a')).success, true, 'Manual removal resumes after hold release');
  await loadServerModules()('src/lib/server/admin.ts').cleanupExpiredRejectedWhiteboardIdeas(db, 'a');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_posts WHERE id='held-idea'").get().n, 0, 'Cleanup resumes after a hold is released');
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM whiteboard_votes WHERE post_id='held-idea'").get().n, 0);
  await load('src/lib/server/checklistHistory.ts').cleanupChecklistHistory(db, now);
  await load('src/lib/server/platformDiagnostics.ts').cleanupPlatformDiagnostics(db, now);
  await load('src/lib/server/announcements.ts').saveHomepageAnnouncement(db, 'a', 'operator', 'Updated');
  assert.equal(await load('src/lib/server/operationalEvents.ts').cleanupOperationalEvents(db, 'a', 250, now), 1);
  assert.equal(await archive.cleanupTemperatureArchives(storage.bucket, db, now), 1);
  assert.equal(count('checklist_completed_runs', 'a'), 0);
  assert.equal(count('platform_diagnostic_issues', 'a'), 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM announcement_history WHERE id='a'").get().n, 0);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  console.log('PASS archive hold/fail-closed lookups, commit-time hold race, 24-reading rotation with preserved CSVs, release resumes normal expiration');
} finally { test.close(); }
