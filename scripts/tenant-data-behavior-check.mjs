import assert from 'node:assert/strict';
import { createTestD1, loadServerModules, formRequest } from './helpers/test-d1.mjs';

const test = createTestD1();
const { sqlite, db } = test;
const now = Math.floor(Date.now() / 1000);
const events = [];
const load = loadServerModules({ '#lib/server/operationalEvents.ts': {
  async recordOperationalEventBestEffort(_db, event) { events.push(event); }
} });
function insert(table, row) {
  const fields = Object.keys(row);
  sqlite.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`)
    .run(...Object.values(row));
}
const availability = Array.from({ length: 7 }, (_, weekday) => ({ weekday, isAvailable: true, startTime: '08:00', endTime: '18:00' }));
const ids = business => Array.from({ length: 120 }, (_, index) => `${business}-${index}`);
try {
  assert.throws(() => db.prepare('SELECT 1').bind(...Array(101).fill(0)), /D1 bound-parameter limit/);
  for (const business of ['a', 'b']) {
    insert('businesses', { id: business, name: business, slug: business, created_at: now, updated_at: now });
    insert('schedule_departments', { id: `dept-${business}`, business_id: business, name: 'Kitchen', created_at: now, updated_at: now });
    insert('schedule_role_definitions', { id: `role-${business}`, business_id: business, department: 'Kitchen', role_name: 'Cook', created_at: now, updated_at: now });
    insert('list_sections', { id: `list-${business}`, business_id: business, domain: 'inventory', slug: 'daily', title: 'Daily', created_at: now, updated_at: now });
    insert('checklist_sections', { id: `check-${business}`, business_id: business, slug: 'closing', title: 'Closing', created_at: now, updated_at: now });
    insert('recipes', { id: business === 'a' ? 1 : 2, business_id: business, title: `Recipe ${business}`, category: 'Kitchen', ingredients: 'Rice', instructions: 'Cook' });
    for (const [index, id] of ids(business).entries()) {
      insert('users', { id, email: `${id}@example.invalid`, email_normalized: `${id}@example.invalid`, display_name: id, created_at: now, updated_at: now });
      insert('business_users', { business_id: business, user_id: id, role: 'staff', created_at: now, updated_at: now });
      insert('user_schedule_departments', { business_id: business, user_id: id, department: 'Kitchen', updated_at: now });
      insert('user_schedule_availability', { business_id: business, user_id: id, weekday: 0, is_available: 1, start_time: '', end_time: '', updated_at: now });
      insert('user_schedule_role_settings', { business_id: business, user_id: id, restrict_to_selected: 1, updated_at: now });
      insert('user_schedule_roles', { business_id: business, user_id: id, role_definition_id: `role-${business}`, updated_at: now });
      insert('user_schedule_availability_requests', { id, business_id: business, user_id: id, availability_json: JSON.stringify(availability), created_at: now + index, updated_at: now + index });
      insert('user_schedule_time_off_requests', { id, business_id: business, user_id: id, start_date: '2026-11-09', end_date: '2026-11-09', created_at: now, updated_at: now });
      insert('list_items', { id, business_id: business, section_id: `list-${business}`, content: `Item ${index}`, amount: 0, created_at: now, updated_at: now });
      insert('item_attachments', { id, business_id: business, source_type: 'list_item', source_item_id: id,
        target_type: 'recipe', target_id: business === 'a' ? '1' : '2', created_at: now });
      insert('creator_category_registry', { id, business_id: business, editor_type: 'document', category: `Category ${index}`, created_at: now });
      insert('documents', { id, business_id: business, slug: `doc-${index}`, title: `Document ${business}`, section: 'docs', category: `Category ${index}`, content: 'Body omitted from library payload', created_at: now, updated_at: now });
    }
  }
  const admin = load('src/lib/server/admin.ts');
  const announcements = load('src/lib/server/announcements.ts');
  const spotlight = load('src/lib/server/employeeSpotlight.ts');
  const ownerA = { DB: db, businessId: 'a', userId: 'a-0', userRole: 'admin', businessRole: 'owner', businessPermissionTemplate: 'owner' };
  insert('announcements', { id: 'a:homepage', business_id: 'b', content: 'Private B announcement', updated_at: now });
  insert('announcements', { id: 'b:homepage', business_id: 'b', content: 'Current B announcement', updated_at: now });
  insert('employee_spotlight', { id: 'a:homepage', business_id: 'b', employee_name: 'Private B employee', shoutout: 'Private B', updated_at: now });
  insert('employee_spotlight', { id: 'b:homepage', business_id: 'b', employee_name: 'Current B employee', shoutout: 'Current B', updated_at: now });
  assert.equal((await announcements.loadHomepageAnnouncement(db, 'a')).content, '');
  assert.equal((await spotlight.loadEmployeeSpotlight(db, 'a')).employeeName, '');
  assert.equal((await announcements.loadHomepageAnnouncement(db, 'b')).content, 'Current B announcement');
  assert.equal((await spotlight.loadEmployeeSpotlight(db, 'b')).employeeName, 'Current B employee');
  assert.equal((await admin.saveAnnouncement(formRequest({ content: 'Unsafe A' }, '/admin/announcements'), ownerA)).status, 409);
  assert.equal((await admin.saveEmployeeSpotlight(formRequest({ employee_name: 'Unsafe A', shoutout: 'Unsafe A' }, '/admin'), ownerA)).status, 409);
  assert.equal(sqlite.prepare("SELECT business_id FROM announcements WHERE id='a:homepage'").get().business_id, 'b');
  assert.equal(sqlite.prepare("SELECT business_id FROM employee_spotlight WHERE id='a:homepage'").get().business_id, 'b');
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM announcement_history').get().n, 0);
  sqlite.exec("DELETE FROM announcements WHERE id='a:homepage'; DELETE FROM employee_spotlight WHERE id='a:homepage'");
  assert.equal((await admin.saveAnnouncement(formRequest({ content: 'Current A announcement' }, '/admin/announcements'), ownerA)).success, true);
  assert.equal((await admin.saveEmployeeSpotlight(formRequest({ employee_name: 'Current A employee', shoutout: 'Current A' }, '/admin'), ownerA)).success, true);
  assert.equal((await announcements.loadHomepageAnnouncement(db, 'a')).content, 'Current A announcement');
  assert.equal((await spotlight.loadEmployeeSpotlight(db, 'a')).employeeName, 'Current A employee');
  assert.equal((await announcements.loadHomepageAnnouncement(db, 'b')).content, 'Current B announcement');
  assert.equal((await spotlight.loadEmployeeSpotlight(db, 'b')).employeeName, 'Current B employee');
  console.log('PASS announcement and spotlight reads/writes cannot cross restaurants through mismatched record IDs');
  const schedules = load('src/lib/server/schedules.ts');
  const before = test.queryCount;
  assert.equal((await schedules.loadScheduleDepartmentApprovalsByUser(db, ids('a'), 'a')).size, 120);
  assert.equal((await schedules.loadScheduleAvailabilityByUser(db, ids('a'), 'a')).size, 120);
  assert.equal((await schedules.loadScheduleRoleAccessByUser(db, 'a', ids('a'))).size, 120);
  assert.equal(await schedules.countPendingScheduleRequests(db, 'a', ids('a')), 240);
  assert.equal((await schedules.loadPendingScheduleAvailabilityRequests(db, 'a', ids('a'))).length, 100);
  assert.equal((await schedules.loadPendingScheduleTimeOffRequests(db, 'a', ids('a'))).length, 100);
  assert.equal(test.queryCount - before, 8, 'Bulk roster operations stay constant-query, not one query per person');
  assert.equal(await schedules.countPendingScheduleRequests(db, 'a', ids('b')), 0);
  assert.equal((await schedules.loadScheduleAvailabilityByUser(db, [], 'a')).size, 0);
  const attachments = load('src/lib/server/itemAttachments.ts');
  const attached = await attachments.loadItemAttachmentsForItems(db, 'a', 'list_item', [...ids('a'), ...ids('b')]);
  assert.equal(attached.size, 120);
  assert.ok([...attached.values()].flat().every(row => row.title === 'Recipe a'));
  const documents = await load('src/routes/docs/+page.server.ts').load({ locals: { DB: db, businessId: 'a' } });
  assert.equal(documents.docs.length, 120);
  assert.ok(documents.docs.every(doc => doc.title === 'Document a' && !('content' in doc)));
  const routeLocals = { DB: db, businessId: 'a', userId: 'a-0' };
  for (const route of [
    ['src/routes/lists/checklists/+page.server.ts', { slug: 'closing', title: 'Closing' }],
    ['src/routes/lists/inventory/+page.server.ts', { slug: 'daily', title: 'Daily' }]
  ]) {
    const result = await load(route[0]).load({ locals: routeLocals });
    assert.equal(result.sections.length, 1, `${route[0]} must return only the selected tenant's section`);
    assert.equal(result.sections[0].slug, route[1].slug);
    assert.equal(result.sections[0].title, route[1].title);
  }
  sqlite.prepare("UPDATE list_sections SET domain='orders', title='Daily Orders' WHERE id='list-a'").run();
  const orderSections = await load('src/routes/lists/orders/+page.server.ts').load({ locals: routeLocals });
  assert.deepEqual(orderSections.sections.map(section => ({ slug: section.slug, title: section.title })), [{ slug: 'daily', title: 'Daily Orders' }]);
  sqlite.prepare("UPDATE list_sections SET domain='inventory', title='Daily' WHERE id='list-a'").run();
  sqlite.prepare("UPDATE list_sections SET domain='preplists' WHERE id='list-a'").run();
  const prepSections = await load('src/routes/lists/preplists/+page.server.ts').load({ locals: routeLocals });
  assert.deepEqual(prepSections.sections.map(section => ({ slug: section.slug, title: section.title })), [{ slug: 'daily', title: 'Daily' }]);
  sqlite.prepare("UPDATE list_sections SET domain='inventory' WHERE id='list-a'").run();
  const recipeCategory = await load('src/routes/recipes/[category]/+page.server.ts').load({ locals: routeLocals,
    params: { category: 'Kitchen' }, url: new URL('https://criminiops.com/recipes/Kitchen?q=rice') });
  assert.equal(recipeCategory.recipes.length, 1);
  assert.ok(recipeCategory.recipes.every(recipe => recipe.title === 'Recipe a'));
  assert.equal(recipeCategory.query, 'rice');
  const documentDetail = await load('src/routes/docs/[slug]/+page.server.ts').load({ locals: routeLocals, params: { slug: 'doc-0' } });
  assert.equal(documentDetail.doc.title, 'Document a');
  assert.equal(documentDetail.doc.content, 'Body omitted from library payload');
  console.log('PASS actual list-category, recipe-category and document-detail loaders return selected-tenant rows only');
  assert.equal((await admin.loadAdminUsers(db, 'a')).length, 120);
  insert('list_items', { id: 'mismatched-list-child', business_id: 'b', section_id: 'list-a', content: 'PRIVATE B', created_at: now, updated_at: now });
  insert('checklist_items', { id: 'mismatched-check-child', business_id: 'b', section_id: 'check-a', content: 'PRIVATE B', created_at: now, updated_at: now });
  assert.equal(JSON.stringify(await admin.loadAdminSections(db, 'a')).includes('PRIVATE B'), false);
  assert.equal(JSON.stringify(await admin.loadAdminChecklists(db, 'a')).includes('PRIVATE B'), false);
  console.log('PASS >100-person/item/category reads obey D1 bindings, preserve complete results and tenant parent-child scope without N+1 queries');

  const features = load('src/lib/server/appFeatures.ts');
  const definitions = load('src/lib/features/appFeatures.ts');
  definitions.TEMPERATURE_MONITORING_RELEASED = false;
  const changes = () => sqlite.prepare('SELECT total_changes() n').get().n;
  const readChanges = changes();
  const readQueries = test.queryCount;
  assert.deepEqual(await features.loadAppFeatureModes(db, 'a'), { ...definitions.defaultAppFeatureModes, temps: 'off' });
  assert.equal(changes(), readChanges, 'Reading feature defaults must not issue seed writes');
  assert.equal(test.queryCount - readQueries, 1);
  definitions.TEMPERATURE_MONITORING_RELEASED = true;
  assert.deepEqual(await features.loadAppFeatureModes(db, 'a'), definitions.defaultAppFeatureModes);
  definitions.TEMPERATURE_MONITORING_RELEASED = false;
  await features.saveAppFeatureModes(db, { todo: 'off' }, null, 'b');
  const previous = await features.loadAppFeatureModes(db, 'a');
  sqlite.exec("CREATE TRIGGER test_feature_failure BEFORE INSERT ON app_feature_flags_business WHEN NEW.business_id='a' AND NEW.feature_key='whiteboard' BEGIN SELECT RAISE(ABORT,'feature failure'); END");
  await assert.rejects(features.saveAppFeatureModes(db, { todo: 'off', whiteboard: 'off' }, null, 'a'), /feature failure/);
  assert.deepEqual(await features.loadAppFeatureModes(db, 'a'), previous);
  sqlite.exec('DROP TRIGGER test_feature_failure');
  await features.saveAppFeatureModes(db, { todo: 'off', whiteboard: 'admin' }, null, 'a');
  assert.equal((await features.loadAppFeatureModes(db, 'a')).whiteboard, 'admin');
  assert.equal((await features.loadAppFeatureModes(db, 'b')).whiteboard, 'all');
  const business = load('src/lib/server/business.ts');
  const unavailable = { prepare() { return { bind() { return this; }, async all() { throw Error('permission lookup unavailable'); } }; } };
  await assert.rejects(business.loadBusinessCapabilityOverrides(unavailable, 'a', 'a-0'), /permission lookup unavailable/);
  console.log('PASS one-query/no-write feature defaults, atomic saves, immediate tenant-local reload and fail-closed individual-permission lookup');

  const list = load('src/lib/server/preplist.ts').createListPage('inventory', 'daily', 'Daily', {
    subtitle: '', valueLabel: 'Amount', submitLabel: 'Submit', resetLabel: 'Reset', adminSummaryLabel: 'Submitted', defaults: []
  });
  const locals = { DB: db, businessId: 'a', userId: 'a-0' };
  const submit = entries => list.actions.submit_prep_counts({ request: formRequest(entries), locals });
  const fields = Object.fromEntries(ids('a').map(id => [`amount_${id}`, '3']));
  const original = sqlite.prepare("SELECT amount FROM list_items WHERE business_id='a' ORDER BY id").all();
  const invalid = await submit({ ...fields, 'amount_a-119': 'invalid' });
  assert.equal(invalid.status, 400);
  assert.deepEqual(sqlite.prepare("SELECT amount FROM list_items WHERE business_id='a' ORDER BY id").all(), original);
  sqlite.exec("CREATE TRIGGER test_submission_failure BEFORE INSERT ON list_submission_items WHEN NEW.item_id='a-119' BEGIN SELECT RAISE(ABORT,'snapshot failure'); END");
  await assert.rejects(submit(fields), /snapshot failure/);
  assert.deepEqual(sqlite.prepare("SELECT amount FROM list_items WHERE business_id='a' ORDER BY id").all(), original);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM list_submission_batches').get().n, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM list_submission_items').get().n, 0);
  assert.equal(events.length, 0);
  sqlite.exec('DROP TRIGGER test_submission_failure');
  assert.equal((await submit({ ...fields, amount_b_0: '999' })).success, true);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM list_items WHERE business_id='a' AND amount=3").get().n, 120);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM list_items WHERE business_id='b' AND amount!=0").get().n, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM list_submission_batches').get().n, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM list_submission_items').get().n, 120);
  assert.equal(events.length, 1);
  // Also exercise the actual prep route's text quantities, rather than treating prep as numeric inventory.
  sqlite.exec("UPDATE list_sections SET domain='preplists' WHERE business_id='a'");
  const prep = load('src/routes/lists/preplists/[section]/+page.server.ts');
  const prepFields = Object.fromEntries(ids('a').map(id => [`amount_${id}`, '2 hotel pans']));
  sqlite.exec("CREATE TRIGGER test_prep_failure BEFORE INSERT ON list_submission_items WHEN NEW.item_id='a-119' BEGIN SELECT RAISE(ABORT,'prep rollback'); END");
  await assert.rejects(prep.actions.submit_prep_counts({ request: formRequest(prepFields), locals, params: { section: 'daily' } }), /prep rollback/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM list_items WHERE business_id='a' AND amount_text='2 hotel pans'").get().n, 0);
  sqlite.exec('DROP TRIGGER test_prep_failure');
  assert.equal((await prep.actions.submit_prep_counts({ request: formRequest(prepFields), locals, params: { section: 'daily' } })).success, true);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM list_items WHERE business_id='a' AND amount_text='2 hotel pans'").get().n, 120);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM list_submission_batches').get().n, 2);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM list_submission_items').get().n, 240);
  sqlite.prepare("UPDATE business_users SET role='owner',permission_template='owner' WHERE business_id='a' AND user_id='a-0'").run();
  const managerLocals = { ...locals, userRole: 'admin', businessRole: 'owner', businessPermissionTemplate: 'owner' };
  assert.equal((await admin.deleteListSection(formRequest({ section_id: 'list-b' }), managerLocals)).status, 404);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM item_attachments WHERE business_id='b'").get().n, 120);
  assert.equal((await admin.deleteListSection(formRequest({ section_id: 'list-a' }), managerLocals)).success, true);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM item_attachments WHERE business_id='a'").get().n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM item_attachments WHERE business_id='b'").get().n, 120);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM list_submission_items').get().n, 240);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  console.log('PASS whole-list validation and value/history rollback, 120-item atomic submission, post-commit event only and scoped attachment deletion');
} finally { test.close(); }
