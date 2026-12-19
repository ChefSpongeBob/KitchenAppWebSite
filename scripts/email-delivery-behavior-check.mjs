import assert from 'node:assert/strict';
import { createTestD1, loadServerModules } from './helpers/test-d1.mjs';

const test = createTestD1();
const { sqlite, db } = test;
const now = Math.floor(Date.now() / 1000);
const load = loadServerModules({ '#lib/server/observability.ts': { logOperationalEvent() {}, logOperationalError() {} } });
load('src/lib/features/appFeatures.ts').TEMPERATURE_MONITORING_RELEASED = false;
const email = load('src/lib/server/email.ts');
const events = load('src/lib/server/operationalEvents.ts');
const env = { RESEND_API_KEY: 'test-only-provider-key', RESEND_FROM_EMAIL: 'Crimini <test@example.invalid>', APP_BASE_URL: 'https://criminiops.com' };
const sent = [];
const originalFetch = globalThis.fetch;
let responseMode = 'accepted';
globalThis.fetch = async (url, options) => {
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'manual');
  assert.ok(options.signal instanceof AbortSignal);
  const headers = new Headers(options.headers);
  assert.equal(headers.get('authorization'), 'Bearer test-only-provider-key');
  sent.push({ body: JSON.parse(options.body), idempotencyKey: headers.get('idempotency-key') });
  if (responseMode === 'network-error') throw new Error('Simulated network error');
  if (responseMode === 'sensitive-error') return Response.json({ message: 'Sensitive code 123456' }, { status: 400 });
  if (responseMode.startsWith('redirect-')) return new Response(null, {
    status: Number(responseMode.slice('redirect-'.length)), headers: { location: 'https://untrusted.example.invalid' }
  });
  return Response.json(responseMode === 'missing-id' ? {} : { id: `test-provider-id-${sent.length}` });
};
function insert(table, row) {
  const columns = Object.keys(row);
  sqlite.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?')})`).run(...Object.values(row));
}
try {
  for (const businessId of ['a','b']) insert('businesses', { id: businessId, name: businessId, slug: businessId, created_at: now, updated_at: now });
  for (const [id, businessId, role, template, opted, department] of [
    ['owner-a','a','owner','owner',1,'Kitchen'], ['manager-kitchen','a','admin','boh_manager',1,'Kitchen'],
    ['manager-service','a','admin','foh_manager',1,'Service'], ['no-consent','a','owner','owner',0,'Kitchen'],
    ['employee-a','a','staff','staff',1,'Kitchen'], ['other-tenant','b','owner','owner',1,'Kitchen']
  ]) {
    insert('users', { id, email: `${id}@example.invalid`, email_normalized: `${id}@example.invalid`, display_name: '<Same Name>', created_at: now, updated_at: now });
    insert('business_users', { business_id: businessId, user_id: id, role, permission_template: template, created_at: now, updated_at: now });
    insert('user_preferences', { user_id: id, email_updates: opted, email_updates_consented_at: opted ? now : null, updated_at: now });
    insert('user_schedule_departments', { business_id: businessId, user_id: id, department, updated_at: now });
  }
  async function process(type, extra = {}) {
    sent.length = 0;
    await events.recordOperationalEventBestEffort(db, { businessId: 'a', eventType: type, category: type.split('.')[0],
      title: '<Test update>', targetUserId: 'employee-a', now, ...extra });
    return events.processOperationalEvents(db, { env, now });
  }
  assert.equal((await process('onboarding.package.submitted')).delivered, 1);
  assert.deepEqual(sent.map(row => row.body.to).sort(), ['manager-kitchen@example.invalid','owner-a@example.invalid']);
  assert.ok(sent.every(row => !row.body.html.includes('<Test update>') && row.idempotencyKey));
  for (const [id, department] of [['custom-kitchen', 'Kitchen'], ['custom-service', 'Service']]) {
    insert('business_positions', { id: `position-${id}`, business_id: 'a', name: id, account_type: 'manager', base_template: 'general_manager', created_at: now, updated_at: now });
    insert('users', { id, email: `${id}@example.invalid`, email_normalized: `${id}@example.invalid`, created_at: now, updated_at: now });
    insert('business_users', { business_id: 'a', user_id: id, role: 'manager', permission_template: 'general_manager', position_id: `position-${id}`, created_at: now, updated_at: now });
    insert('user_preferences', { user_id: id, email_updates: 1, email_updates_consented_at: now, updated_at: now });
    insert('user_schedule_departments', { business_id: 'a', user_id: id, department, updated_at: now });
  }
  assert.equal((await process('onboarding.package.submitted')).delivered, 1);
  assert.deepEqual(sent.map(row => row.body.to).sort(), [
    'custom-kitchen@example.invalid', 'manager-kitchen@example.invalid', 'owner-a@example.invalid'
  ], 'A custom manager position must only receive onboarding notices for its assigned department');
  sqlite.prepare("UPDATE business_users SET is_active = 0 WHERE business_id = 'a' AND user_id IN ('custom-kitchen', 'custom-service')").run();
  assert.equal((await process('temperature.high')).skipped, 1);
  assert.equal(sent.length, 0);
  assert.equal(sqlite.prepare(`SELECT a.error_message FROM operational_event_delivery_attempts a
    JOIN operational_events e ON e.id = a.event_id AND e.business_id = a.business_id
    WHERE e.event_type = 'temperature.high' AND e.business_id = 'a'`).get()?.error_message,
    'Feature disabled for this workspace.', 'The release pause must suppress queued temperature alerts');
  assert.equal((await process('schedule.published')).delivered, 1);
  assert.deepEqual(sent.map(row => row.body.to).sort(), ['employee-a@example.invalid','manager-kitchen@example.invalid','manager-service@example.invalid','owner-a@example.invalid']);
  assert.equal(sent.some(row => row.body.to.includes('other-tenant')), false);
  assert.equal((await process('schedule.published', { payload: { weekStart: '2026-11-02', departments: ['Kitchen'] } })).delivered, 1);
  assert.deepEqual(sent.map(row => row.body.to).sort(), ['employee-a@example.invalid','manager-kitchen@example.invalid','owner-a@example.invalid']);
  await load('src/lib/server/appFeatures.ts').saveAppFeatureModes(db, { scheduling: 'off' }, null, 'a');
  assert.equal((await process('schedule.published')).skipped, 1);
  assert.equal(sent.length, 0, 'Disabling a feature must also suppress its queued operational email');
  await load('src/lib/server/appFeatures.ts').saveAppFeatureModes(db, { scheduling: 'all' }, null, 'a');
  assert.equal((await process('onboarding.package.approved')).delivered, 1);
  assert.deepEqual(sent.map(row => row.body.to), ['employee-a@example.invalid']);
  sent.length = 0;
  const invite = await email.sendInviteEmail({ env, origin: 'https://ignored.invalid', inviteeEmail: 'employee-a@example.invalid',
    inviteCode: 'TEST-INVITE', expiresAt: now + 3600, businessName: '<Restaurant>', onboardingRequired: true });
  assert.equal(invite.sent, true);
  assert.ok(sent[0].body.html.includes('https://criminiops.com/register?invite=TEST-INVITE'));
  assert.equal(sent[0].body.html.includes('<Restaurant>'), false);
  await email.sendPasswordResetEmail({ env, origin: 'https://ignored.invalid', userEmail: 'employee-a@example.invalid', resetToken: 'test-reset-token' });
  assert.ok(sent[1].body.html.includes('https://criminiops.com/reset-password/test-reset-token'));
  for (const businessId of ['restaurant-one', 'restaurant-two']) {
    await email.sendSignupConfirmationEmail({ env, origin: env.APP_BASE_URL, ownerEmail: 'same-owner@example.invalid',
      ownerName: 'Owner', businessName: businessId, businessId, planTier: 'medium' });
  }
  assert.notEqual(sent[2].idempotencyKey, sent[3].idempotencyKey,
    'Distinct restaurant confirmations must not share a provider idempotency key');
  assert.ok(sent[2].body.html.includes('restaurant-one') && sent[3].body.html.includes('restaurant-two'));
  responseMode = 'missing-id';
  assert.equal((await email.sendTransactionalEmail({ env, to: 'employee-a@example.invalid', subject: 'Test', html: '', text: '' })).sent, false);
  const originalError = console.error;
  console.error = () => {};
  try {
    for (const status of [301, 302, 303, 307, 308]) {
      responseMode = `redirect-${status}`;
      const before = sent.length;
      const result = await email.sendTransactionalEmail({ env, to: 'employee-a@example.invalid', subject: 'Test', html: '', text: '' });
      assert.equal(result.sent, false);
      assert.equal(result.reason, 'Email provider returned an unexpected redirect.');
      assert.equal(sent.length, before + 1, 'Provider redirects must never forward credentials');
    }
    responseMode = 'network-error';
    assert.equal((await process('onboarding.package.approved')).retrying, 1);
  } finally { console.error = originalError; }
  const sensitiveLogs = [];
  console.error = (...args) => sensitiveLogs.push(args.join(' '));
  try {
    responseMode = 'sensitive-error';
    const failed = await email.sendTransactionalEmail({ env, to:'employee-a@example.invalid', subject:'Code', html:'123456', text:'123456', sensitive:true });
    assert.equal(failed.sent,false);
    assert.equal(JSON.stringify([failed,sensitiveLogs]).includes('123456'),false,'Provider error bodies must not leak a verification code');
  } finally { console.error = originalError; }
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM operational_events WHERE delivery_status='pending'").get().n, 1);
  const privateFixture = 'https://criminiops.com/reset-password/fixture-private-token?invite=fixture-private-invite employee-private@example.invalid';
  const failureLogs = [];
  console.error = (...args) => failureLogs.push(args.join(' '));
  try {
    for (const mode of ['json', 'text', 'exception', 'invalid-success-json']) {
      globalThis.fetch = async () => {
        if (mode === 'exception') throw new Error(privateFixture);
        if (mode === 'json') return Response.json({ message: privateFixture }, { status: 503 });
        return new Response(privateFixture, { status: mode === 'text' ? 503 : 200 });
      };
      for (const sensitive of [false, true]) {
        const failed = await email.sendTransactionalEmail({ env, to: 'employee-a@example.invalid', subject: 'Fixture', html: '', text: '', sensitive });
        assert.equal(failed.sent, false);
        assert.doesNotMatch(JSON.stringify([failed, failureLogs]), /fixture-private|employee-private/);
      }
      await email.sendInviteEmail({ env, origin: env.APP_BASE_URL, inviteeEmail: 'employee-a@example.invalid', inviteCode: 'fixture-private-invite', expiresAt: now + 3600 });
      await email.sendPasswordResetEmail({ env, origin: env.APP_BASE_URL, userEmail: 'employee-a@example.invalid', resetToken: 'fixture-private-token' });
      assert.doesNotMatch(JSON.stringify(failureLogs), /fixture-private|employee-private/);
    }
    globalThis.fetch = async () => Response.json({ message: privateFixture }, { status: 503 });
    await events.recordOperationalEvent(db, { businessId: 'a', eventType: 'onboarding.package.approved', category: 'onboarding', targetUserId: 'employee-a', now });
    await events.processOperationalEvents(db, { env, now, maxAttempts: 1 });
    assert.doesNotMatch(JSON.stringify(sqlite.prepare('SELECT error_message FROM operational_event_delivery_attempts').all()), /fixture-private|employee-private/);
  } finally { console.error = originalError; }
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  console.log('PASS provider rejection/exception/parse errors stay out of logs, returned reasons and queue receipts, including invite/reset mail');
  console.log('PASS real email/queue behavior: tenant/department/consent routing, approval target, escaped invite/reset links, idempotency, rejected redirects, missing receipt, retry, and no temperature email');
  console.log('Provider requests were intercepted; no real messages or production writes occurred.');
} finally { globalThis.fetch = originalFetch; test.close(); }
