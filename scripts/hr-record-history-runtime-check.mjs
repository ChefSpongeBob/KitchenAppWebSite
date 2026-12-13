import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createTestD1 } from './helpers/test-d1.mjs';

const fixture = createTestD1();
const schema = fixture.sqlite.prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
  ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`).all().map(row => row.sql);
fixture.close();
const require = createRequire(import.meta.url), runtimeTools = createRequire(require.resolve('wrangler/package.json'));
const { build } = runtimeTools('esbuild'), { Miniflare } = runtimeTools('miniflare');
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const { outputFiles } = await build({ stdin: { resolveDir: process.cwd(), sourcefile: 'hr-history-runtime.ts', contents: `
  import {submitEmployeeOnboardingItem} from './src/lib/server/admin.ts';
  import {readEmployeeHrPacket} from './src/lib/server/hrPacketRecords.ts';
  import {GET as summary} from './src/routes/admin/users/[id]/packet.csv/+server.ts';
  import {GET as media} from './src/routes/api/documents/media/[...key]/+server.ts';
  import {pdfFile} from './scripts/helpers/test-files.mjs';
  let pauseGet=false, waitingGet=false;
  export default {async fetch(request,bindings) {
    const db=bindings.DB,url=new URL(request.url),path=url.pathname,now=Math.floor(Date.now()/1000);
    const key='businesses/a/employee-onboarding/employee/original.pdf',fileUrl='/api/documents/media/'+key;
    const bucket={async get(key){const object=await bindings.DOC_MEDIA.get(key);if(pauseGet){pauseGet=false;waitingGet=true;
      for(let i=0;waitingGet&&i<1000;i++)await new Promise(resolve=>setTimeout(resolve,10));if(waitingGet)throw Error('Isolated media pause timed out');}return object;}};
    const env={...bindings,DOC_MEDIA:bucket,SENSITIVE_DATA_KEY:'isolated-history-runtime-encryption-only-key',SENSITIVE_DATA_KEY_VERSION:'fixture'};
    if(path==='/setup') {
      await db.batch(${JSON.stringify(schema)}.map(sql=>db.prepare(sql)));
      await db.batch([
        ...['a','b'].map(id=>db.prepare("INSERT INTO businesses(id,name,slug,status,created_at,updated_at) VALUES(?,?,?,'active',?,?)").bind(id,id,id,now,now)),
        ...['owner','employee','foreign'].map(id=>db.prepare('INSERT INTO users(id,email,email_normalized,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,id+'@example.invalid',id+'@example.invalid',now,now)),
        ...['owner','employee','foreign'].map(id=>db.prepare('INSERT INTO sessions(id,user_id,session_token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)').bind(id+'-session',id,id+'-fixture',now,now,now+3600)),
        ...[['owner','a','owner'],['employee','a','staff'],['foreign','b','owner']].map(([id,business,role])=>db.prepare('INSERT INTO business_users(business_id,user_id,role,permission_template,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(business,id,role,role,now,now)),
        db.prepare("INSERT INTO employee_onboarding_packages(id,business_id,user_id,status,sent_at,updated_at) VALUES('packet','a','employee','in_progress',?,?)").bind(now,now),
        db.prepare("INSERT INTO employee_onboarding_items(id,package_id,business_id,user_id,item_type,form_key,title,status,signed_name,submitted_at,file_url,file_name,created_at) VALUES('item','packet','a','employee','document','federal_w4','Federal W-4','submitted','Original signer',?,?,'original.pdf',?)").bind(now,fileUrl,now)
      ]);
      await bindings.DOC_MEDIA.put(key,await pdfFile('original.pdf').arrayBuffer(),{httpMetadata:{contentType:'application/pdf'}});
      return Response.json({ok:true});
    }
    if(path==='/fail'){await db.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON employee_onboarding_revisions BEGIN SELECT RAISE(ABORT,'isolated failure');END");return Response.json({ok:true});}
    if(path==='/clear'){await db.exec('DROP TRIGGER fixture_failure');return Response.json({ok:true});}
    if(path==='/auditfail'){await db.exec("CREATE TRIGGER fixture_audit_failure BEFORE INSERT ON employee_sensitive_record_audit BEGIN SELECT RAISE(ABORT,'isolated audit failure');END");return Response.json({ok:true});}
    if(path==='/auditclear'){await db.exec('DROP TRIGGER fixture_audit_failure');return Response.json({ok:true});}
    if(path==='/media-audits')return Response.json((await db.prepare("SELECT actor_user_id,user_id,metadata_json FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read' ORDER BY rowid").all()).results);
    if(path==='/pause-media'){pauseGet=true;return Response.json({ok:true});}
    if(path==='/waiting-media')return Response.json({waiting:waitingGet});
    if(path==='/release-media'){waitingGet=false;return Response.json({ok:true});}
    if(path==='/revoke-session'){await db.exec("UPDATE sessions SET revoked_at=1 WHERE id='employee-session'");return Response.json({ok:true});}
    if(path==='/restore-session'){await db.exec("UPDATE sessions SET revoked_at=NULL WHERE id='employee-session'");return Response.json({ok:true});}
    if(path==='/restore'){await db.exec("UPDATE business_users SET is_active=1 WHERE user_id='owner'");return Response.json({ok:true});}
    if(path==='/revoke'){await db.exec("UPDATE business_users SET is_active=0 WHERE user_id='owner'");return Response.json({ok:true});}
    const actor=url.searchParams.get('actor')||'owner';
    const locals={DB:db,env,MEDIA_BUCKET:bindings.DOC_MEDIA,userId:actor,sessionId:actor+'-session',businessId:actor==='foreign'?'b':'a',businessRole:actor==='employee'?'staff':'owner',businessPermissionTemplate:actor==='employee'?'staff':'owner'};
    if(path==='/submit') {
      const body=new FormData();for(const [k,v] of Object.entries({item_id:'item',signed_name:'Corrected signer',official_form_confirmed:'1'}))body.set(k,v);
      body.set('file',pdfFile('corrected.pdf'));
      const result=await submitEmployeeOnboardingItem(new Request(request.url,{method:'POST',body}),{...locals,userId:'employee',sessionId:'employee-session',businessId:'a',businessRole:'staff',businessPermissionTemplate:'staff'},env);
      return Response.json({status:result.status||200,success:result.success||false});
    }
    if(path==='/read') {
      const id=(await db.prepare('SELECT id FROM employee_onboarding_revisions ORDER BY corrected_at DESC,id DESC LIMIT 1').first())?.id;
      return Response.json(await readEmployeeHrPacket(locals,request,'employee','packet',id));
    }
    if(path==='/summary')return summary({locals,params:{id:'employee'},url:new URL('https://criminiops.com/admin/users/employee/packet.csv?packet=packet'),request});
    if(path==='/media')return media({locals,params:{key},request});
    return Response.json({objects:(await bindings.DOC_MEDIA.list()).objects.map(o=>o.key),
      item:await db.prepare("SELECT file_url,signed_name FROM employee_onboarding_items WHERE id='item'").first(),
      revisions:(await db.prepare('SELECT COUNT(*) n FROM employee_onboarding_revisions').first()).n,
      audits:(await db.prepare('SELECT COUNT(*) n FROM account_audit_logs').first()).n,
      foreignKeys:(await db.prepare('PRAGMA foreign_key_check').all()).results});
  }};` }, bundle: true, format: 'esm', platform: 'neutral', conditions: ['workerd','node','production'],
  mainFields: ['module','main'], target: 'es2022', write: false, external: ['cloudflare:workers','node:crypto'],
  plugins: [{ name: 'fixture-env', setup(build) {
    build.onResolve({ filter: /^\$app\/env$/ }, () => ({ path: 'env', namespace: 'fixture' }));
    build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const dev=false;export const browser=false;export const building=false;' }));
  } }]
});
const runtime = new Miniflare({ host: '127.0.0.1', port: 0, cf: false, telemetry: { enabled: false }, workers: [{
  config: { name: 'hr-history-runtime', compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    env: { DB: { type: 'd1', id: 'isolated-hr-history' }, DOC_MEDIA: { type: 'r2', name: 'isolated-hr-history' } },
    manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: outputFiles[0].text } } } },
  dev: { outboundService: { type: 'fetcher', handler: () => { throw Error('HR history tests must not send external requests'); } } }
}] });
const response = path => runtime.dispatchFetch('https://fixture.example.invalid' + path);
const json = async path => { const result = await response(path); assert.equal(result.status, 200); return result.json(); };
try {
  await json('/setup'); const before = await json('/inspect'); await json('/fail');
  assert.equal((await json('/submit')).status, 503); assert.deepEqual(await json('/inspect'), before); await json('/clear');
  assert.equal((await json('/submit')).success, true);
  const state = await json('/inspect'); assert.equal(state.revisions, 1); assert.equal(state.objects.length, 2); assert.deepEqual(state.foreignKeys, []);
  const read = await json('/read'); assert.equal(read.status, 200); assert.equal(read.selected.snapshot.record.signed_name, 'Original signer');
  assert.equal(read.packet.items[0].signed_name, 'Corrected signer');
  const file = await response('/media'); assert.equal(file.status, 200); assert.ok((await file.text()).startsWith('%PDF-'));
  const employeeFile = await response('/media?actor=employee'); assert.equal(employeeFile.status, 200); assert.ok((await employeeFile.text()).startsWith('%PDF-'));
  const mediaAudits = await json('/media-audits'); assert.equal(mediaAudits.length, 2);
  for (const [index, actor] of ['owner','employee'].entries()) {
    const audit=mediaAudits[index], metadata=JSON.parse(audit.metadata_json);
    assert.equal(audit.actor_user_id, actor); assert.equal(audit.user_id, 'employee');
    assert.equal(metadata.packageId, 'packet'); assert.equal(metadata.recordKind, 'revision'); assert.ok(metadata.recordId);
    assert.ok(!audit.metadata_json.includes('original.pdf'));
  }
  assert.equal((await response('/media?actor=foreign')).status, 404);
  assert.deepEqual(await json('/media-audits'),mediaAudits);
  await json('/auditfail');
  const unavailable=await response('/media?actor=employee'); assert.equal(unavailable.status,503);
  assert.equal(unavailable.headers.get('cache-control'),'private, no-store'); assert.ok(!(await unavailable.text()).includes('%PDF-'));
  await json('/auditclear'); assert.deepEqual(await json('/media-audits'),mediaAudits);
  for (const [actor, revoke, restore] of [['employee','/revoke-session','/restore-session'],['owner','/revoke','/restore']]) {
    await json('/pause-media'); const pending=response('/media?actor='+actor); pending.catch(()=>{}); let waiting=false;
    for(let i=0;i<100&&!waiting;i++){waiting=(await json('/waiting-media')).waiting;if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));}
    assert.equal(waiting,true);
    try { await json(revoke); } finally { await json('/release-media'); }
    const denied=await pending; assert.equal(denied.status,409); assert.ok(!(await denied.text()).startsWith('%PDF-'));
    await json(restore); assert.deepEqual(await json('/media-audits'),mediaAudits);
  }
  const exported = await response('/summary'); assert.equal(exported.status, 200); assert.equal(exported.headers.get('cache-control'), 'private, no-store');
  assert.ok((await exported.text()).includes('businesses/a/employee-onboarding/employee/original.pdf'));
  assert.equal((await response('/summary?actor=foreign')).status, 404);
  await json('/revoke'); assert.equal((await json('/read')).status, 403); assert.equal((await response('/summary')).status, 403);
  console.log('PASS actual Workers/D1/R2: encrypted correction history, atomic rollback, original-file retention/retrieval, HR-only summary and tenant/revocation denials');
} finally { await runtime.dispose(); }
