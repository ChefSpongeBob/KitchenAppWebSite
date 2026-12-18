import assert from 'node:assert/strict';
import { createTestD1, formRequest, loadServerModules } from './helpers/test-d1.mjs';

const fixture = createTestD1();
const { sqlite, db } = fixture;
const now = Math.floor(Date.now() / 1000);
function insert(table, row) {
  const keys = Object.keys(row);
  sqlite.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(row));
}
const preference = (id) => sqlite.prepare('SELECT * FROM user_preferences WHERE user_id=?').get(id);
const devices = () => sqlite.prepare('SELECT business_id,user_id,token_hash,is_active FROM push_notification_devices ORDER BY business_id,user_id,token_hash').all();
try {
  for (const id of ['a', 'b']) insert('businesses', { id, name: id, slug: id, created_at: now, updated_at: now });
  for (const id of ['alice', 'bob', 'no-preference']) insert('users', { id, email: `${id}@example.invalid`, email_normalized: `${id}@example.invalid`, created_at: now, updated_at: now });
  for (const [business_id, user_id] of [['a', 'alice'], ['b', 'alice'], ['b', 'bob'], ['a', 'no-preference']]) {
    insert('business_users', { business_id, user_id, role: 'staff', created_at: now, updated_at: now });
  }
  insert('user_preferences', { user_id: 'alice', push_updates: 0, email_updates: 1, sms_updates: 0, dark_mode: 1, updated_at: now });
  insert('user_preferences', { user_id: 'bob', push_updates: 1, email_updates: 0, sms_updates: 0, updated_at: now });
  const load = loadServerModules();
  const push = load('src/lib/server/pushNotifications.ts');
  const register = load('src/routes/api/push/register/+server.ts').POST;
  const settings = load('src/routes/settings/+page.server.ts').actions.save_app_settings;
  const request = (push_updates) => formRequest({ email_updates: 1, sms_updates: 0, push_updates, dark_mode: 1, language: 'en' }, '/settings');
  const locals = { DB: db, userId: 'alice', businessId: 'a', userRole: 'user', businessRole: 'staff' };
  const input = (businessId, userId, token) => ({ businessId, userId, token, platform: 'ios', deviceId: 'synthetic-device' });

  assert.equal(await push.registerPushDevice(db, input('a', 'alice', 'synthetic-off')), null);
  assert.equal(preference('alice').push_updates, 0);
  assert.equal(devices().length, 0);
  assert.equal(await push.registerPushDevice(db, input('a', 'no-preference', 'synthetic-no-preference')), null);
  assert.equal(preference('no-preference'), undefined);
  assert.equal(devices().length, 0);
  console.log('PASS off or missing preference cannot be switched on or register a token');

  assert.equal(await push.registerPushDevice(db, input('a', 'bob', 'synthetic-wrong-tenant')), null);
  sqlite.prepare("UPDATE user_preferences SET push_updates=1 WHERE user_id='alice'").run();
  sqlite.prepare("UPDATE business_users SET is_active=0 WHERE business_id='b' AND user_id='alice'").run();
  assert.equal(await push.registerPushDevice(db, input('b', 'alice', 'synthetic-inactive-member')), null);
  sqlite.prepare("UPDATE business_users SET is_active=1 WHERE business_id='b' AND user_id='alice'").run();
  sqlite.prepare("UPDATE users SET is_active=0 WHERE id='alice'").run();
  assert.equal(await push.registerPushDevice(db, input('a', 'alice', 'synthetic-inactive-account')), null);
  sqlite.prepare("UPDATE users SET is_active=1 WHERE id='alice'").run();
  sqlite.prepare("UPDATE user_preferences SET push_updates=0 WHERE user_id='alice'").run();
  assert.equal(devices().length, 0);
  console.log('PASS inactive accounts and foreign or inactive restaurant memberships cannot register');

  const noBodyRead = { json() { throw new Error('Deferred registration must not read the request body'); } };
  assert.equal((await register({ request: noBodyRead, locals: { DB: db } })).status, 401);
  for (const enabled of [0, 1]) {
    sqlite.prepare("UPDATE user_preferences SET push_updates=? WHERE user_id='alice'").run(enabled);
    const result = await register({ request: noBodyRead, locals });
    assert.equal(result.status, 503);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(preference('alice').push_updates, enabled);
    assert.equal(devices().length, 0);
  }
  console.log('PASS old-client registration is unavailable without reading tokens or changing preferences');

  for (const platform of ['ios', 'android']) {
    const calls = [];
    const unexpected = name => () => { calls.push(name); throw new Error('Unexpected native push call'); };
    const loadClient = loadServerModules({ '$app/env': { dev: false, browser: true, building: false },
      '@capacitor/core': { Capacitor: { getPlatform: () => platform } },
      '@capacitor/push-notifications': { PushNotifications: { checkPermissions: unexpected('check'),
        requestPermissions: unexpected('request'), addListener: unexpected('listen'), register: unexpected('register') } } });
    await loadClient('src/lib/client/pushNotifications.ts').registerNativePushNotifications();
    assert.deepEqual(calls, []);
  }
  console.log('PASS deferred native registration makes no iOS or Android permission/plugin calls');

  assert.equal((await settings({ request: request(1), locals })).success, true);
  assert.equal(preference('alice').push_updates, 1);
  assert.equal(preference('alice').email_updates, 1);
  assert.equal(preference('alice').dark_mode, 1);
  assert.ok(await push.registerPushDevice(db, input('a', 'alice', 'synthetic-a')));
  assert.ok(await push.registerPushDevice(db, input('b', 'alice', 'synthetic-b')));
  assert.ok(await push.registerPushDevice(db, input('b', 'bob', 'synthetic-bob')));
  assert.equal((await push.loadActivePushDevicesForUser(db, 'a', 'alice')).length, 1);
  assert.equal((await push.loadActivePushDevicesForUser(db, 'b', 'alice')).length, 1);
  assert.equal((await push.loadActivePushDevicesForUser(db, 'a', 'bob')).length, 0);
  sqlite.prepare("UPDATE business_users SET is_active=0 WHERE business_id='a' AND user_id='alice'").run();
  assert.equal((await push.loadActivePushDevicesForUser(db, 'a', 'alice')).length, 0);
  assert.equal((await push.loadActivePushDevicesForUser(db, 'b', 'alice')).length, 1);
  sqlite.prepare("UPDATE business_users SET is_active=1 WHERE business_id='a' AND user_id='alice'").run();
  sqlite.prepare("UPDATE users SET is_active=0 WHERE id='alice'").run();
  assert.equal((await push.loadActivePushDevicesForUser(db, 'b', 'alice')).length, 0);
  assert.equal((await push.loadActivePushDevicesForUser(db, 'b', 'bob')).length, 1);
  sqlite.prepare("UPDATE users SET is_active=1 WHERE id='alice'").run();
  assert.equal((await settings({ request: request(0), locals })).success, true);
  assert.equal(preference('alice').push_updates, 0);
  assert.equal(preference('alice').email_updates, 1);
  assert.equal(preference('alice').dark_mode, 1);
  assert.equal(devices().length, 3, 'Withdrawing the preference must not silently delete existing records');
  assert.equal((await push.loadActivePushDevicesForUser(db, 'a', 'alice')).length, 0);
  assert.equal((await push.loadActivePushDevicesForUser(db, 'b', 'alice')).length, 0);
  assert.equal((await push.loadActivePushDevicesForUser(db, 'b', 'bob')).length, 1);
  assert.equal(await push.registerPushDevice(db, input('b', 'alice', 'synthetic-late')), null);
  assert.equal(preference('alice').push_updates, 0);
  assert.equal(devices().length, 3);
  console.log('PASS settings opt-in/withdrawal preserves other choices and isolates restaurants and users');

  sqlite.prepare("UPDATE user_preferences SET push_updates=1 WHERE user_id='alice'").run();
  let switchedOffAtWrite = false;
  const raceDb = { ...db, prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('INSERT INTO push_notification_devices')) return statement;
    return { bind(...values) { const bound = statement.bind(...values); return { async run() {
      sqlite.prepare("UPDATE user_preferences SET push_updates=0 WHERE user_id='alice'").run();
      switchedOffAtWrite = true;
      return bound.run();
    } }; } };
  } };
  assert.equal(await push.registerPushDevice(raceDb, input('a', 'alice', 'synthetic-race')), null);
  assert.equal(switchedOffAtWrite, true);
  assert.equal(preference('alice').push_updates, 0);
  assert.equal(devices().length, 3);
  console.log('PASS a delayed registration cannot win after opt-out commits');

  sqlite.prepare("UPDATE user_preferences SET push_updates=1 WHERE user_id='alice'").run();
  assert.equal(await push.revokePushDevicesForUser(db, 'a', 'alice'), 1);
  assert.equal(preference('alice').push_updates, 1, 'Revoking one restaurant must not alter the global preference');
  assert.equal((await push.loadActivePushDevicesForUser(db, 'a', 'alice')).length, 0);
  assert.equal((await push.loadActivePushDevicesForUser(db, 'b', 'alice')).length, 1);
  assert.equal((await push.loadActivePushDevicesForUser(db, 'b', 'bob')).length, 1);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  console.log('PASS device revocation is restaurant-scoped and never silently changes the account preference');
} finally { fixture.close(); }