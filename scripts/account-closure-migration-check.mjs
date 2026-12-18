import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestD1 } from './helpers/test-d1.mjs';

const t=createTestD1(),db=t.sqlite,migration=readFileSync('migrations/0122_account_business_closures.sql','utf8');
try{
  // Recreate the previous schema only inside this in-memory fixture.
  db.exec('DROP TRIGGER account_closure_block_business_reactivation; DROP TRIGGER account_closure_block_trial_reactivation; DROP TRIGGER account_closure_block_trial_insert; DROP TABLE account_business_closures;');
  db.exec("INSERT INTO users(id,email,email_normalized,created_at,updated_at) VALUES('owner','owner@example.invalid','owner@example.invalid',1,1),('employee','employee@example.invalid','employee@example.invalid',1,1)");
  db.exec("INSERT INTO businesses(id,name,slug,created_at,updated_at) VALUES('a','Synthetic A','a',1,1),('b','Synthetic B','b',1,1)");
  db.exec("INSERT INTO business_users(business_id,user_id,role,created_at,updated_at) VALUES('a','owner','owner',1,1),('b','employee','staff',1,1)");
  db.exec("INSERT INTO business_trials(business_id,owner_user_id,status,trial_started_at,trial_ends_at,created_at,updated_at) VALUES('a','owner','active',1,1,1,1)");
  db.exec("INSERT INTO employee_profiles(business_id,user_id,real_name) VALUES('b','employee','Synthetic retained profile')");
  db.exec("INSERT INTO account_deletion_requests(id,email,request_scope,requester_user_id,created_at,updated_at) VALUES('request','owner@example.invalid','user','owner',1,1)");
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row=>row.name);
  assert.ok(tables.every(name=>/^[a-zA-Z0-9_]+$/.test(name)));
  const snapshot=()=>tables.map(name=>[name,db.prepare('SELECT * FROM \"'+name+'\"').all()]);
  const before=snapshot();
  db.exec('BEGIN');
  db.exec(migration);
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='account_business_closures'").get());
  db.exec('ROLLBACK');
  assert.deepEqual(snapshot(),before);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='account_business_closures'").get(),undefined);
  db.exec(migration);
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  console.log('PASS additive closure migration: '+tables.length+' existing fixture tables preserve records through rollback and apply');
}finally{t.close();}