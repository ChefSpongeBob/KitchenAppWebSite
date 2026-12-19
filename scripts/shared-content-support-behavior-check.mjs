import assert from 'node:assert/strict';
import { createTestD1, loadServerModules } from './helpers/test-d1.mjs';
const test=createTestD1(),{db,sqlite}=test,now=Math.floor(Date.now()/1000);
const load=loadServerModules();
const support=load('src/lib/server/platformSupport.ts');
const categories=load('src/lib/support.ts').SUPPORT_CATEGORIES;
const insert=(table,row)=>{const keys=Object.keys(row);sqlite.prepare(`INSERT INTO ${table} (${keys}) VALUES (${keys.map(()=>'?')})`).run(...Object.values(row));};
try {
  for(const id of ['a','b'])insert('businesses',{id,name:'Restaurant '+id,slug:id,created_at:now,updated_at:now});
  for(const id of ['reporter','manager','other','support']){
    insert('users',{id,email:id+'@example.invalid',email_normalized:id+'@example.invalid',created_at:now,updated_at:now});
    insert('business_users',{business_id:id==='other'?'b':'a',user_id:id,role:id==='manager'?'manager':'staff',
      permission_template:id==='manager'?'manager':'staff',created_at:now,updated_at:now});
    insert('sessions',{id:id+'-session',user_id:id,session_token_hash:'fixture-'+id,created_at:now,last_seen_at:now,expires_at:now+3600});
  }
  insert('platform_staff_members',{user_id:'support',staff_role:'support',created_at:now,updated_at:now});
  insert('platform_staff_step_up',{session_id:'support-session',user_id:'support',membership_revision:1,verified_at:now,email_verified_at:now});
  const context=async(id,businessId='a')=>support.customerSupportContext({DB:db,userId:id,sessionId:id+'-session',businessId});
  const reporter=await context('reporter'),manager=await context('manager'),other=await context('other','b');
  const staff=support.staffSupportContext({userId:'support',role:'support'},'support-session','a');
  const input={subject:'Private concern',body:'Please review this content.',category:'feedback',submission_id:crypto.randomUUID()};
  assert.match(categories.feedback,/report a concern/i);
  const id=await support.createSupportRequest(db,reporter,input,now);
  assert.equal(await support.createSupportRequest(db,reporter,input,now),id);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM platform_support_requests').get().n,1);
  const url=new URL('https://criminiops.com/support');
  assert.equal((await support.listSupportRequests(db,url,{customer:reporter})).requests.length,1);
  assert.equal((await support.listSupportRequests(db,url,{customer:manager})).requests.length,0);
  assert.equal((await support.listSupportRequests(db,url,{customer:other})).requests.length,0);
  await assert.rejects(support.loadSupportRequest(db,id,manager,url),{status:404});
  await assert.rejects(support.loadSupportRequest(db,id,other,url),{status:404});
  assert.equal((await support.loadSupportRequest(db,id,staff,url)).request.id,id);
  await support.updateSupportRequest(db,staff,id,{revision:1,body:'Private staff note',visibility:'internal',status:'waiting',priority:'normal'},now+1);
  assert.equal(JSON.stringify(await support.loadSupportRequest(db,id,reporter,url)).includes('Private staff note'),false);
  await support.updateSupportRequest(db,staff,id,{revision:2,body:'We are reviewing your concern.',visibility:'customer',status:'open',priority:'normal'},now+2);
  assert.equal((await support.loadSupportRequest(db,id,reporter,url)).messages.at(-1).body,'We are reviewing your concern.');
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  console.log('PASS support concern: existing form category, requester isolation from manager and other tenant, staff-only notes, idempotence and support reply');
}finally{test.close();}
