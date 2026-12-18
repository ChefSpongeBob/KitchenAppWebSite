import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createTestD1 } from './helpers/test-d1.mjs';

const fixture = createTestD1();
const schema = ['users', 'businesses', 'business_users', 'user_preferences', 'push_notification_devices', 'idx_push_devices_business_user_token']
  .map(name => fixture.sqlite.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name)?.sql);
fixture.close();
assert.ok(schema.every(Boolean), 'Use the actual migrated fixture schema');
const require = createRequire(import.meta.url);
const runtimeTools = createRequire(require.resolve('wrangler/package.json'));
const { build } = runtimeTools('esbuild');
const { Miniflare } = runtimeTools('miniflare');
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const { outputFiles } = await build({ stdin: { resolveDir: process.cwd(), sourcefile: 'push-preference-runtime-fixture.ts', contents: `
  import {registerPushDevice,loadActivePushDevicesForUser,revokePushDevicesForUser} from './src/lib/server/pushNotifications.ts';
  import {POST as registerRoute} from './src/routes/api/push/register/+server.ts';
  let ready=false;
  export default {async fetch(request,env) {
    const db=env.DB;
    if(!ready){
      await db.batch(${JSON.stringify(schema)}.map(sql=>db.prepare(sql)));
      const now=Math.floor(Date.now()/1000);
      for(const id of ['a','b']) await db.prepare('INSERT INTO businesses (id,name,slug,created_at,updated_at) VALUES (?,?,?,?,?)').bind(id,id,id,now,now).run();
      for(const id of ['alice','bob']) await db.prepare('INSERT INTO users (id,email,email_normalized,created_at,updated_at) VALUES (?,?,?,?,?)').bind(id,id+'@example.invalid',id+'@example.invalid',now,now).run();
      for(const [business,user] of [['a','alice'],['b','alice'],['b','bob']]) await db.prepare("INSERT INTO business_users (business_id,user_id,role,created_at,updated_at) VALUES (?,?,'staff',?,?)").bind(business,user,now,now).run();
      await db.prepare("INSERT INTO user_preferences (user_id,push_updates,updated_at) VALUES ('alice',0,?),('bob',1,?)").bind(now,now).run();
      ready=true;
    }
    const body=await request.json();const user=body.user||'alice',business=body.business||'a';
    if(body.operation==='route') return registerRoute({request:new Request('https://fixture.invalid/api/push/register',{method:'POST',body:JSON.stringify({token:'synthetic-route-token'})}),locals:{DB:db,userId:user,businessId:business}});
    if(body.operation==='preference'){await db.prepare('UPDATE user_preferences SET push_updates=? WHERE user_id=?').bind(body.enabled,user).run();return Response.json({ok:true});}
    if(body.operation==='membership'){await db.prepare('UPDATE business_users SET is_active=? WHERE business_id=? AND user_id=?').bind(body.enabled,business,user).run();return Response.json({ok:true});}
    if(body.operation==='register'||body.operation==='race'){
      const target=body.operation==='race'?{prepare(sql){const stmt=db.prepare(sql);if(!sql.includes('INSERT INTO push_notification_devices'))return stmt;return {bind(...values){const bound=stmt.bind(...values);return {async run(){await db.prepare('UPDATE user_preferences SET push_updates=0 WHERE user_id=?').bind(user).run();return bound.run();}}}}}}:db;
      const hash=await registerPushDevice(target,{businessId:business,userId:user,token:body.token,platform:'ios'});
      return Response.json({registered:!!hash});
    }
    if(body.operation==='list')return Response.json({count:(await loadActivePushDevicesForUser(db,business,user)).length});
    if(body.operation==='revoke')return Response.json({count:await revokePushDevicesForUser(db,business,user)});
    const pref=await db.prepare('SELECT push_updates FROM user_preferences WHERE user_id=?').bind(user).first();
    const count=await db.prepare('SELECT COUNT(*) AS n FROM push_notification_devices').first();
    return Response.json({preference:pref?.push_updates??null,count:count.n});
  }};` }, bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false,
  conditions: ['workerd', 'node', 'production'], external: ['cloudflare:workers', 'node:crypto'],
  plugins: [{ name: 'fixture-environment', setup(build) {
    build.onResolve({ filter: /^\$app\/env$/ }, () => ({ path: 'env', namespace: 'fixture' }));
    build.onResolve({ filter: /^@sveltejs\/kit$/ }, () => ({ path: 'kit', namespace: 'fixture' }));
    build.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: path === 'env'
      ? 'export const dev=false;export const building=false;export const browser=false;'
      : 'export const json=(body,init)=>Response.json(body,init);' }));
  } }]
});
const runtime = new Miniflare({ host: '127.0.0.1', port: 0, cf: false, telemetry: { enabled: false }, workers: [{
  config: { name: 'push-preference-runtime', compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    env: { DB: { type: 'd1', id: 'isolated-push-preference' } }, manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: outputFiles[0].text } } } },
  dev: { outboundService: { type: 'fetcher', handler: () => { throw Error('Push tests must not send network requests'); } } }
}] });
const dispatch = (operation, fields = {}) => runtime.dispatchFetch('https://fixture.invalid', {
  method: 'POST', body: JSON.stringify({ operation, ...fields }), headers: { 'content-type': 'application/json' }
});
const action = async (operation, fields = {}) => { const response = await dispatch(operation, fields); assert.equal(response.status, 200); return response.json(); };
try {
  assert.equal((await dispatch('route')).status, 503);
  assert.deepEqual(await action('state'), { preference: 0, count: 0 });
  assert.equal((await action('register', { token: 'synthetic-off' })).registered, false);
  await action('preference', { enabled: 1 });
  assert.equal((await dispatch('route')).status, 503);
  assert.equal((await action('register', { token: 'synthetic-a' })).registered, true);
  assert.equal((await action('register', { business: 'b', token: 'synthetic-b' })).registered, true);
  assert.equal((await action('register', { user: 'bob', business: 'a', token: 'synthetic-foreign' })).registered, false);
  assert.equal((await action('register', { user: 'bob', business: 'b', token: 'synthetic-bob' })).registered, true);
  await action('preference', { enabled: 0 });
  assert.equal((await action('list')).count, 0);
  assert.equal((await action('list', { business: 'b' })).count, 0);
  assert.equal((await action('list', { user: 'bob', business: 'b' })).count, 1);
  assert.equal((await action('register', { business: 'b', token: 'synthetic-late' })).registered, false);
  assert.deepEqual(await action('state'), { preference: 0, count: 3 });
  await action('preference', { enabled: 1 });
  assert.equal((await action('race', { token: 'synthetic-race' })).registered, false);
  assert.deepEqual(await action('state'), { preference: 0, count: 3 });
  await action('preference', { enabled: 1 });
  assert.equal((await action('revoke')).count, 1);
  assert.equal((await action('list', { business: 'b' })).count, 1);
  assert.equal((await action('state')).preference, 1);
  await action('membership', { business: 'b', enabled: 0 });
  assert.equal((await action('list', { business: 'b' })).count, 0);
  assert.equal((await action('register', { business: 'b', token: 'synthetic-inactive' })).registered, false);
  assert.equal((await action('list', { user: 'bob', business: 'b' })).count, 1);
  console.log('PASS isolated Workers/D1: deferred registration, atomic opt-out, active membership and two-restaurant device isolation');
} finally { await runtime.dispose(); }