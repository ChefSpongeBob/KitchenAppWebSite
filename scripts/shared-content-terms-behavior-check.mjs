import assert from 'node:assert/strict';
import { createTestD1, loadServerModules, serializeTestCookie, formRequest } from './helpers/test-d1.mjs';

const test = createTestD1(), { sqlite, db } = test;
const now = Math.floor(Date.now() / 1000);
const insert = (table, row) => {
  const keys = Object.keys(row);
  sqlite.prepare(`INSERT INTO ${table} (${keys}) VALUES (${keys.map(() => '?')})`).run(...Object.values(row));
};
const env = { DB: db, APP_BASE_URL:'https://criminiops.com', PASSWORD_PEPPER:'isolated-terms-fixture-only' };
const load = loadServerModules({
  'cloudflare:workers': { env, waitUntil() {} },
  '#lib/server/observability.ts': { logOperationalEvent() {}, logOperationalError() {} },
  '#lib/server/platformDiagnostics.ts': { async recordRequestDiagnostic() {} },
  '#lib/server/operationalEvents.ts': { async processOperationalEvents() {} }
});
try {
  const auth = load('src/lib/server/auth.ts');
  for (const id of ['one','two']) insert('users', { id, email:id+'@example.invalid', email_normalized:id+'@example.invalid',
    role:'admin', created_at:now, updated_at:now });
  for (const id of ['a','b']) {
    insert('businesses', { id, name:'Restaurant '+id, slug:id, status:'active', created_at:now, updated_at:now });
    insert('business_trials', { business_id:id, owner_user_id:id==='a'?'one':'two', status:'active',
      trial_started_at:now, trial_ends_at:now, created_at:now, updated_at:now });
    insert('business_users', { business_id:id, user_id:id==='a'?'one':'two', role:'owner', permission_template:'owner', created_at:now, updated_at:now });
  }
  const token='isolated-terms-session';
  insert('sessions', { id:'session-one', user_id:'one', session_token_hash:await auth.hashSessionToken(token),
    created_at:now, last_seen_at:now, expires_at:now+3600 });
  const locals={DB:db,env,userId:'one',sessionId:'session-one',businessId:'a',userRole:'admin',businessRole:'owner'};
  const terms=load('src/routes/terms/+page.server.ts');
  const legal=load('src/lib/server/legal.ts');
  const helper=load('src/lib/server/sharedContentTerms.ts');
  const request=(values,action='accept')=>({locals,request:formRequest(values,'/terms?/'+action)});

  assert.equal((await terms.actions.status(request({business_id:'a'},'status'))).accepted,false);
  for(const values of [
    {business_id:'a',accepted:'0',version:legal.LIABILITY_AGREEMENT_VERSION},
    {business_id:'a',accepted:'1',version:'old-version'},
    {business_id:'b',accepted:'1',version:legal.LIABILITY_AGREEMENT_VERSION}
  ]) assert.ok([400,409].includes((await terms.actions.accept(request(values))).status));
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM legal_agreements').get().n,0);

  const blocked = new Request('https://criminiops.com/admin/creator?/create_recipe', {
    method:'POST', headers:{'x-sveltekit-action':'true'}
  });
  const rejected=await helper.sharedContentTermsFailure(db,blocked,new URL(blocked.url),'one');
  assert.equal(rejected.status,428); assert.equal((await rejected.json()).type,'failure');
  for(const path of [
    '/app', '/admin/schedule?/publish', '/my-schedule?/request_time_off', '/lists/checklists/a?/toggle_checked',
    '/todo?/complete', '/support', '/admin/creator?/delete_recipe', '/admin/announcements?/delete_announcement_history',
    '/settings?/save_personal_info', '/admin/users/one?/update_employment', '/admin/creator?/update_recipe',
    '/admin/creator?/attach_target_to_item', '/admin/vendors?/update_vendor', '/admin?/update_reminder'
  ]) {
    const req=new Request('https://criminiops.com'+path,{method:'POST'});
    assert.equal(await helper.sharedContentTermsFailure(db,req,new URL(req.url),'one'),null,path);
  }
  for(const path of ['/admin/creator?/create_recipe','/admin/creator?/create_document','/admin/announcements?/save_announcement',
    '/admin?/create_todo','/specials?/save_specials','/tools/waste','/admin/vendors?/create_vendor']) {
    const req=new Request('https://criminiops.com'+path,{method:'POST'});
    assert.equal((await helper.sharedContentTermsFailure(db,req,new URL(req.url),'one')).status,428,path);
  }

  const noReplacement = formRequest({id:'fixture',title:'Existing'},'/admin/creator?/update_document');
  assert.equal(await helper.sharedContentTermsFailure(db,noReplacement,new URL(noReplacement.url),'one'),null);
  const form = new FormData(); form.set('file',new File(['fixture'],'new.pdf',{type:'application/pdf'}));
  const replacement = new Request('https://criminiops.com/admin/creator?/update_document',{method:'POST',body:form});
  assert.equal((await helper.sharedContentTermsFailure(db,replacement,new URL(replacement.url),'one')).status,428);
  assert.equal((await replacement.formData()).get('file').name,'new.pdf','The original upload must remain readable');

  const board=load('src/routes/api/whiteboard/+server.ts');
  const idea=()=>board.POST({locals,request:new Request('https://criminiops.com/api/whiteboard',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({action:'add',content:'Fixture idea'})})});
  assert.equal((await idea()).status,428);
  insert('whiteboard_posts',{id:'old',business_id:'a',content:'Existing',votes:0,created_by:'one',created_at:now,updated_at:now});
  insert('whiteboard_review',{post_id:'old',business_id:'a',status:'approved',reviewed_at:now});
  const vote=await board.POST({locals,request:new Request('https://criminiops.com/api/whiteboard',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({action:'upvote',id:'old'})})});
  assert.equal(vote.status,200);

  const hooks=load('src/hooks.server.ts');
  async function probe(path,method='GET') {
    const url=new URL(path,'https://criminiops.com'),cookies=new Map([['__Host_kitchen_session',token],['kitchen_active_business','a']]);
    const cookieName=load('src/lib/server/authCookies.ts').getSessionCookieName();
    cookies.set(cookieName,token);
    let resolved=false;
    const event={url,request:new Request(url,{method,headers:{origin:url.origin,'x-crimini-workspace':'a'}}),locals:{},
      cookies:{serialize:serializeTestCookie,get:key=>cookies.get(key),set:(key,value)=>cookies.set(key,value),delete:key=>cookies.delete(key)}};
    try {return {response:await hooks.handle({event,resolve:async()=>{resolved=true;return new Response('ok');}}),resolved,cookies};}
    catch(error){return {error,resolved,cookies};}
  }
  assert.equal((await probe('/app')).resolved,true);
  assert.equal((await probe('/admin/creator?/create_recipe','POST')).response.status,428);
  assert.equal((await probe('/admin/schedule?/publish','POST')).resolved,true);
  assert.equal((await probe('/lists/checklists/a?/toggle_checked','POST')).resolved,true);

  sqlite.exec("UPDATE sessions SET revoked_at=1 WHERE id='session-one'");
  const accepted={business_id:'a',accepted:'1',version:legal.LIABILITY_AGREEMENT_VERSION};
  assert.equal((await terms.actions.accept(request(accepted))).status,409);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM legal_agreements').get().n,0);
  sqlite.exec("UPDATE sessions SET revoked_at=NULL WHERE id='session-one'");
  assert.equal((await terms.actions.accept(request(accepted))).accepted,true);
  assert.equal((await terms.actions.accept(request(accepted))).accepted,true);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM legal_agreements').get().n,1);
  assert.equal(await legal.hasAcceptedCurrentTerms(db,'two'),false);
  assert.equal((await idea()).status,200);
  assert.equal((await probe('/admin/creator?/create_recipe','POST')).resolved,true);
  insert('business_users',{business_id:'b',user_id:'one',role:'staff',permission_template:'staff',created_at:now,updated_at:now});
  assert.equal(await legal.hasAcceptedCurrentTerms(db,'one'),true);
  assert.equal((await terms.actions.status({locals:{...locals,businessId:'b'},request:formRequest({business_id:'b'},'/terms?/status')})).accepted,true);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  console.log('PASS shared Terms: one account-level acceptance, active session, tenant isolation, blocked sharing, unchanged schedules/checklists/voting and actual request guard');
} finally { test.close(); }
