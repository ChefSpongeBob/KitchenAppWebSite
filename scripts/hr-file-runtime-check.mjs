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
const templateKey = 'businesses/a/employee-onboarding/template-a/old.pdf';
const i9Key = 'businesses/a/employee-onboarding/employee/i9-old.pdf';
const foreignKey = 'businesses/b/employee-onboarding/foreign/private.pdf';
const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), sourcefile: 'hr-file-runtime.ts', contents: `
    import {updateEmployeeOnboardingTemplateItem,deleteEmployeeOnboardingTemplateItem,verifyEmployeeI9} from './src/lib/server/admin.ts';
    import {readI9AuditIdentity} from './src/lib/server/i9AuditEvidence.ts';
    import {actions as employeeActions} from './src/routes/admin/users/[id]/+page.server.ts';
    import {GET as media} from './src/routes/api/documents/media/[...key]/+server.ts';
    import {pdfFile} from './scripts/helpers/test-files.mjs';
    let pauseNext=false,waiting=false;
    export default {async fetch(request,bindings) {
      const db=bindings.DB,now=Math.floor(Date.now()/1000),url=new URL(request.url),path=url.pathname;
      const templateKey=${JSON.stringify(templateKey)},i9Key=${JSON.stringify(i9Key)},foreignKey=${JSON.stringify(foreignKey)};
      const fileUrl=key=>'/api/documents/media/'+key;
      if(path==='/setup') {
        await db.batch(${JSON.stringify(schema)}.map(sql=>db.prepare(sql)));
        const statements=[];
        for(const id of ['a','b']) statements.push(db.prepare('INSERT INTO businesses(id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,id,id,now,now));
        for(const [id,business,role] of [['owner','a','owner'],['employee','a','staff'],['direct','a','staff'],['manager','a','manager'],['foreign','b','owner']]) {
          statements.push(db.prepare('INSERT INTO users(id,email,email_normalized,display_name,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(id,id+'@example.invalid',id+'@example.invalid',id==='owner'?'Synthetic Owner':id,now,now));
          statements.push(db.prepare('INSERT INTO sessions(id,user_id,session_token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)').bind(id+'-session',id,id+'-fixture',now,now,now+3600));
          statements.push(db.prepare('INSERT INTO business_users(business_id,user_id,role,permission_template,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(business,id,role,role==='manager'?'general_manager':role,now,now));
        }
        statements.push(db.prepare("INSERT INTO employee_onboarding_template_items(id,business_id,item_type,title,source_file_url,source_file_name,created_at,updated_at,created_by) VALUES('template','a','acknowledgement','Handbook',?,'old.pdf',?,?,'owner')").bind(fileUrl(templateKey),now,now));
        statements.push(db.prepare("INSERT INTO employee_onboarding_packages(id,business_id,user_id,status,sent_at,submitted_at,updated_at) VALUES('packet','a','employee','submitted',?,?,?)").bind(now,now,now));
        statements.push(db.prepare("INSERT INTO employee_onboarding_items(id,package_id,business_id,user_id,item_type,form_key,title,status,source_file_url,created_at) VALUES('i9','packet','a','employee','document','federal_i9','Federal I-9','submitted',?,?)").bind(fileUrl(templateKey),now));
        statements.push(db.prepare("INSERT INTO employee_i9_verifications(id,business_id,user_id,package_id,status,completed_i9_file_url,completed_i9_file_name,created_at,updated_at) VALUES('verification','a','employee','packet','pending',?,'i9-old.pdf',?,?)").bind(fileUrl(i9Key),now,now));
        statements.push(db.prepare("INSERT INTO business_hr_settings(business_id,retain_i9_document_copies,updated_at) VALUES('a',1,?)").bind(now));
        statements.push(db.prepare("INSERT INTO employee_role_permissions(business_id,user_id,permission_key,is_enabled,updated_at) VALUES('a','manager','view_sensitive_employee_data',0,?)").bind(now));
        await db.batch(statements);
        for(const key of [templateKey,i9Key,foreignKey]) await bindings.DOC_MEDIA.put(key,'%PDF-1.7 isolated private fixture',{httpMetadata:{contentType:'application/pdf'}});
        return Response.json({ok:true});
      }
      if(path==='/fail') {await db.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON employee_i9_document_copies BEGIN SELECT RAISE(ABORT,'isolated copy failure'); END");return Response.json({ok:true});}
      if(path==='/clear') {await db.exec('DROP TRIGGER fixture_failure');return Response.json({ok:true});}
      if(path==='/pause') {pauseNext=true;return Response.json({ok:true});}
      if(path==='/waiting') return Response.json({waiting});
      if(path==='/release') {waiting=false;return Response.json({ok:true});}
      if(path==='/revoke') {await db.exec("UPDATE business_users SET is_active=0 WHERE user_id='owner'");return Response.json({ok:true});}
      if(path==='/restore') {await db.exec("UPDATE business_users SET is_active=1 WHERE user_id='owner'");return Response.json({ok:true});}
      if(path==='/revoke-session') {await db.exec("UPDATE sessions SET revoked_at=1 WHERE id='owner-session'");return Response.json({ok:true});}
      if(path==='/restore-session') {await db.exec("UPDATE sessions SET revoked_at=NULL WHERE id='owner-session'");return Response.json({ok:true});}
      const actor=url.searchParams.get('actor')||'owner',businessId=actor==='foreign'?'b':'a';
      const bucket={async put(...args){const result=await bindings.DOC_MEDIA.put(...args);if(pauseNext){pauseNext=false;waiting=true;for(let i=0;waiting&&i<1000;i++)await new Promise(resolve=>setTimeout(resolve,10));if(waiting)throw Error('Isolated upload pause timed out');}return result;},delete:keys=>bindings.DOC_MEDIA.delete(keys)};
      const locals={DB:db,env:{...bindings,SENSITIVE_DATA_KEY:'isolated-file-runtime-history-encryption-value',SENSITIVE_DATA_KEY_VERSION:'fixture'},MEDIA_BUCKET:bucket,userId:actor,sessionId:actor+'-session',businessId,businessRole:'owner',businessPermissionTemplate:'owner',userRole:'admin'};
      if(path==='/direct-upload') {
        const form=new FormData();form.set('file',pdfFile('completed-i9.pdf'));
        const result=await employeeActions.upload_completed_i9({request:new Request(request.url,{method:'POST',body:form}),locals,params:{id:'direct'}});
        return Response.json({status:result.status||200,success:result.success||false});
      }
      if(path==='/direct-state') return Response.json({
        records:(await db.prepare("SELECT id,file_url,status FROM employee_compliance_documents WHERE business_id='a' AND user_id='direct' AND document_type='i9_direct' ORDER BY rowid").all()).results,
        packets:(await db.prepare("SELECT COUNT(*) n FROM employee_onboarding_packages WHERE user_id='direct'").first()).n,
        audits:(await db.prepare("SELECT actor_user_id,metadata_json FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read' AND user_id='direct' ORDER BY rowid").all()).results});
      if(path==='/direct-media') {
        const record=await db.prepare("SELECT file_url FROM employee_compliance_documents WHERE business_id='a' AND user_id='direct' AND document_type='i9_direct' ORDER BY rowid LIMIT 1").first();
        return media({params:{key:record.file_url.replace('/api/documents/media/','')},locals,request});
      }
      if(path==='/alter-direct') {
        const record=await db.prepare("SELECT file_url FROM employee_compliance_documents WHERE business_id='a' AND user_id='direct' AND document_type='i9_direct' ORDER BY rowid LIMIT 1").first();
        await bindings.DOC_MEDIA.put(record.file_url.replace('/api/documents/media/',''),'%PDF-1.7 altered isolated content');
        return Response.json({ok:true});
      }
      if(path==='/template'||path==='/verify'||path==='/delete') {
        const form=new FormData(),pdf=name=>url.searchParams.has('invalid') ? new File(['not a PDF'],name,{type:'application/pdf'}) : pdfFile(name);
        if(path==='/template') {
          for(const [key,value] of Object.entries({id:'template',item_type:'acknowledgement',title:url.searchParams.get('title')||'Updated handbook',existing_source_file_url:fileUrl(foreignKey)}))form.set(key,value);
          form.set('source_file',pdf('handbook.pdf'));
        } else if(path==='/verify') {
          for(const [key,value] of Object.entries({package_id:'packet',document_selection:'list_a',employee_first_day:'2026-11-01',examined_at:'2026-11-02',verifier_name:url.searchParams.get('name')||'Example verifier',verifier_title:'Manager',attested:'1'}))form.set(key,value);
          form.set('completed_i9',pdf('completed.pdf'));form.set('document_copies',url.searchParams.has('invalidCopy') ? new File(['not a PDF'],'copy.pdf',{type:'application/pdf'}) : pdf('copy.pdf'));
        } else form.set('id','template');
        const action=path==='/template'?updateEmployeeOnboardingTemplateItem:path==='/verify'?verifyEmployeeI9:deleteEmployeeOnboardingTemplateItem;
        const result=await action(new Request(request.url,{method:'POST',body:form}),locals);
        return Response.json({status:result.status||200,success:result.success||false});
      }
      if(path==='/media') {
        const key=url.searchParams.get('foreign')?foreignKey:(await db.prepare("SELECT completed_i9_file_url FROM employee_i9_verifications WHERE id='verification'").first()).completed_i9_file_url.replace('/api/documents/media/','');
        const mediaLocals=url.searchParams.has('outage') ? {...locals,env:{...locals.env,DOC_MEDIA:{
          async get(){throw Error('synthetic provider detail must stay private');}
        }}} : locals;
        return media({params:{key},locals:mediaLocals,request});
      }
      if(path==='/retire-owner') {
        await db.prepare("UPDATE users SET display_name='',email='',email_normalized='deleted:owner',is_active=0,deleted_at=1 WHERE id='owner'").run();
        return Response.json({ok:true});
      }
      if(path==='/verify-identity') {
        const audit=await db.prepare("SELECT id,action,actor_user_id,metadata_json,created_at,i9_evidence_json FROM employee_sensitive_record_audit WHERE action='employee_i9_physically_verified'").first();
        return Response.json(await readI9AuditIdentity(locals.env,'a','employee',audit.id,audit.i9_evidence_json,
          audit.action,audit.actor_user_id,audit.created_at,audit.metadata_json));
      }
      return Response.json({template:await db.prepare("SELECT title,source_file_url FROM employee_onboarding_template_items WHERE id='template'").first(),
        verification:await db.prepare("SELECT status,verifier_name,completed_i9_file_url FROM employee_i9_verifications WHERE id='verification'").first(),
        verificationAudit:await db.prepare("SELECT id,action,actor_user_id,metadata_json,created_at,i9_evidence_json FROM employee_sensitive_record_audit WHERE action='employee_i9_physically_verified'").first(),
        copies:(await db.prepare('SELECT COUNT(*) n FROM employee_i9_document_copies').first()).n,
        audits:(await db.prepare('SELECT COUNT(*) n FROM account_audit_logs').first()).n,
        sensitiveAudits:(await db.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_i9_physically_verified'").first()).n,
        mediaAudits:(await db.prepare("SELECT COUNT(*) n FROM employee_sensitive_record_audit WHERE action='employee_onboarding_media_read'").first()).n,
        objects:(await bindings.DOC_MEDIA.list({limit:100})).objects.map(row=>row.key),
        foreignKeys:(await db.prepare('PRAGMA foreign_key_check').all()).results});
    }};` },
  bundle: true, format: 'esm', platform: 'neutral', conditions: ['workerd', 'node', 'production'],
  mainFields: ['module', 'main'], target: 'es2022', write: false, external: ['cloudflare:workers', 'node:crypto'],
  plugins: [{ name: 'fixture-env', setup(build) {
    build.onResolve({ filter: /^\$app\/env$/ }, () => ({ path: 'env', namespace: 'fixture' }));
    build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const dev=false;export const browser=false;export const building=false;' }));
  } }]
});
const runtime = new Miniflare({ host: '127.0.0.1', port: 0, cf: false, telemetry: { enabled: false }, workers: [{
  config: { name: 'hr-file-runtime', compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    env: { DB: { type: 'd1', id: 'isolated-hr-files' }, DOC_MEDIA: { type: 'r2', name: 'isolated-hr-files' } },
    manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: outputFiles[0].text } } } },
  dev: { outboundService: { type: 'fetcher', handler: () => { throw Error('HR file tests must not send external requests'); } } }
}] });
async function response(path) { return runtime.dispatchFetch('https://fixture.example.invalid' + path, { method: /^\/(template|verify|delete|direct-upload)/.test(path) ? 'POST' : 'GET' }); }
async function request(path) {
  const result = await response(path); assert.equal(result.status, 200, await result.clone().text()); return result.json();
}
async function paused(path, during) {
  await request('/pause'); const pending=request(path); pending.catch(()=>{});
  let waiting=false;
  for(let i=0;i<100&&!waiting;i++){waiting=(await request('/waiting')).waiting;if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(waiting,true);
  try {await during();} finally {await request('/release');}
  return pending;
}
try {
  await request('/setup');
  const beforeInvalid=await request('/inspect');
  const unavailable=await response('/media?outage=1');
  assert.equal(unavailable.status,503);
  assert.equal(unavailable.headers.get('cache-control'),'private, no-store');
  assert.equal(await unavailable.text(),'Document temporarily unavailable. Please try again.');
  assert.deepEqual(await request('/inspect'),beforeInvalid,'An unavailable private file must not create a read audit or change records');
  assert.equal((await response('/media?outage=1&actor=manager')).status,403);
  assert.equal((await response('/media?outage=1&foreign=1')).status,404);
  for(const path of ['/template?invalid=1','/verify?invalid=1','/verify?invalidCopy=1']) {
    assert.equal((await request(path)).status,400);
    assert.deepEqual(await request('/inspect'),beforeInvalid);
  }
  await request('/fail');
  assert.equal((await request('/verify')).status,503);
  const failed=await request('/inspect');
  assert.equal(failed.verification.status,'pending');assert.equal(failed.objects.length,3);assert.equal(failed.audits,0);assert.equal(failed.copies,0);assert.equal(failed.sensitiveAudits,0);
  await request('/clear');
  assert.equal((await paused('/template',async()=>{assert.equal((await request('/template?title=Winner')).success,true);})).status,409);
  const template=await request('/inspect');assert.equal(template.template.title,'Winner');assert.equal(template.objects.length,4);assert.ok(template.objects.includes(templateKey));assert.ok(template.objects.includes(foreignKey));
  assert.equal((await paused('/verify',async()=>{assert.equal((await request('/verify?name=Winner')).success,true);})).status,409);
  const verified=await request('/inspect');assert.equal(verified.verification.verifier_name,'Winner');assert.equal(verified.copies,1);assert.equal(verified.sensitiveAudits,1);assert.equal(verified.audits,2);assert.equal(verified.objects.length,6);assert.ok(verified.objects.includes(i9Key));
  assert.ok(verified.verificationAudit.i9_evidence_json);assert.doesNotMatch(verified.verificationAudit.i9_evidence_json,/Synthetic Owner|owner@example\.invalid/);
  assert.equal((await paused('/verify',async()=>{await request('/revoke');})).status,409);
  const revoked=await request('/inspect');assert.deepEqual(revoked,verified);await request('/restore');
  assert.equal((await request('/verify?actor=foreign')).status,404);
  assert.equal((await request('/template?actor=foreign')).status,404);
  const own=await response('/media');assert.equal(own.status,200);assert.equal(own.headers.get('cache-control'),'private, no-store');assert.equal(own.headers.get('x-content-type-options'),'nosniff');
  assert.equal((await response('/media?actor=manager')).status,403);assert.equal((await response('/media?foreign=1')).status,404);
  assert.equal((await request('/delete')).success,true);
  const deleted=await request('/inspect');assert.equal(deleted.template,null);assert.equal(deleted.objects.length,5);assert.ok(deleted.objects.includes(templateKey));assert.ok(deleted.objects.includes(foreignKey));assert.ok(deleted.objects.includes(i9Key));assert.deepEqual(deleted.foreignKeys,[]);
  assert.equal((await paused('/direct-upload',async()=>{await request('/revoke-session');})).status,409);
  assert.equal((await request('/direct-state')).records.length,0);await request('/restore-session');
  assert.equal((await request('/direct-upload')).success,true);assert.equal((await request('/direct-upload')).success,true);
  const direct=await request('/direct-state');assert.equal(direct.records.length,2);assert.equal(direct.packets,0);
  assert.notEqual(direct.records[0].file_url,direct.records[1].file_url);assert.ok(direct.records.every(row=>row.status==='stored'));
  for(const actor of ['owner','direct']) {const file=await response('/direct-media?actor='+actor);assert.equal(file.status,200);assert.ok((await file.text()).startsWith('%PDF-'));}
  assert.equal((await response('/direct-media?actor=manager')).status,403);assert.equal((await response('/direct-media?actor=foreign')).status,404);
  const audited=await request('/direct-state');assert.equal(audited.audits.length,2);
  for(const audit of audited.audits){const metadata=JSON.parse(audit.metadata_json);assert.equal(metadata.recordKind,'direct_i9');assert.equal(metadata.recordId,direct.records[0].id);assert.equal(metadata.packageId,null);}
  await request('/alter-direct');assert.equal((await response('/direct-media')).status,503);
  assert.equal((await request('/direct-state')).audits.length,2);
  await request('/retire-owner');
  const verifier=await request('/verify-identity');
  assert.deepEqual([verifier.actorId,verifier.actorName,verifier.actorEmail],['owner','Synthetic Owner','owner@example.invalid']);
  console.log('PASS actual Workers/D1 private media: storage outage returns a private 503 without changing records or granting access');
  console.log('PASS actual Workers/D1/R2 private I-9 media rejects an altered stored object before returning bytes');
  console.log('PASS actual Workers/D1/R2: atomic I-9 rollback, barrier-controlled template/verification races, revoked authority, retained files, scoped deletes and private media denial');
  console.log('PASS physical I-9 verification preserves encrypted verifier identity after synthetic account retirement');
} finally {await runtime.dispose();}
