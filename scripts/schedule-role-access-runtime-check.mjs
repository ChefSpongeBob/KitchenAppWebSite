import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createTestD1 } from './helpers/test-d1.mjs';
const fixture=createTestD1();
const schema=fixture.sqlite.prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
  ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`).all().map(row=>row.sql);fixture.close();
const require=createRequire(import.meta.url),runtimeTools=createRequire(require.resolve('wrangler/package.json'));
const {build}=runtimeTools('esbuild'),{Miniflare}=runtimeTools('miniflare');
const config=JSON.parse(readFileSync('wrangler.jsonc','utf8'));
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),sourcefile:'schedule-role-runtime.ts',contents:`
  import {saveUserScheduleRoleAccess} from './src/lib/server/schedules.ts';
  let pauseNext=false,waiting=false;
  export default {async fetch(request,bindings){
    const raw=bindings.DB,path=new URL(request.url).pathname,now=Math.floor(Date.now()/1000);
    const db={prepare:sql=>raw.prepare(sql),async batch(statements){
      if(pauseNext){pauseNext=false;waiting=true;for(let i=0;waiting&&i<1000;i++)await new Promise(r=>setTimeout(r,10));if(waiting)throw Error('Pause timeout');}
      return raw.batch(statements);
    }};
    const env={...bindings,DB:db,APP_BASE_URL:'https://criminiops.com'};
    const manager={DB:db,env,userId:'manager',sessionId:'manager-session',businessId:'a',businessRole:'manager',businessPermissionTemplate:'general_manager',userRole:'admin'};
    const owner={...manager,userId:'owner',sessionId:'owner-session',businessRole:'owner',businessPermissionTemplate:'owner'};
    if(path==='/setup'){
      await raw.batch(${JSON.stringify(schema)}.map(sql=>raw.prepare(sql)));const rows=[];
      for(const id of ['a','b'])rows.push(raw.prepare('INSERT INTO businesses(id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,id,id,now,now));
      for(const [id,business,role] of [['owner','a','owner'],['manager','a','manager'],['employee','a','staff'],['foreign','b','owner']]){
        rows.push(raw.prepare('INSERT INTO users(id,email,email_normalized,created_at,updated_at) VALUES(?,?,?,?,?)').bind(id,id+'@example.invalid',id+'@example.invalid',now,now));
        rows.push(raw.prepare('INSERT INTO sessions(id,user_id,session_token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)').bind(id+'-session',id,id+'-hash',now,now,now+3600));
        rows.push(raw.prepare('INSERT INTO business_users(business_id,user_id,role,permission_template,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(business,id,role,role==='manager'?'general_manager':role,now,now));
      }
      for(const b of ['a','b'])for(const d of ['Kitchen','Service']){
        rows.push(raw.prepare('INSERT INTO schedule_departments(id,business_id,name,created_at,updated_at) VALUES(?,?,?,?,?)').bind(b+'-'+d,b,d,now,now));
        rows.push(raw.prepare('INSERT INTO schedule_role_definitions(id,business_id,department,role_name,created_at,updated_at) VALUES(?,?,?,?,?,?)').bind(b+'-'+d,b,d,'Team',now,now));
      }
      rows.push(raw.prepare("INSERT INTO schedule_role_definitions(id,business_id,department,role_name,created_at,updated_at) VALUES('a-Chef','a','Kitchen','Chef',?,?)").bind(now,now));
      rows.push(raw.prepare("INSERT INTO business_users(business_id,user_id,role,permission_template,created_at,updated_at) VALUES('b','employee','staff','staff',?,?)").bind(now,now));
      for(const [b,u,d] of [['a','manager','Kitchen'],['a','employee','Kitchen'],['a','employee','Service'],['b','employee','Kitchen']]) rows.push(raw.prepare('INSERT INTO user_schedule_departments(business_id,user_id,department,updated_at) VALUES(?,?,?,?)').bind(b,u,d,now));
      for(const [b,r] of [['a','a-Kitchen'],['a','a-Service'],['b','b-Kitchen']])rows.push(raw.prepare("INSERT INTO user_schedule_roles(business_id,user_id,role_definition_id,updated_at) VALUES(?,'employee',?,?)").bind(b,r,now));
      for(const b of ['a','b'])rows.push(raw.prepare("INSERT INTO user_schedule_role_settings(business_id,user_id,restrict_to_selected,updated_at,updated_by) VALUES(?,'employee',1,?,?)").bind(b,now,b==='a'?'owner':'foreign'));
      await raw.batch(rows);return Response.json({ok:true});
    }
    if(path==='/pause'){pauseNext=true;return Response.json({ok:true});}if(path==='/waiting')return Response.json({waiting});if(path==='/release'){waiting=false;return Response.json({ok:true});}
    if(path==='/revoke'){await raw.exec("UPDATE sessions SET revoked_at=1 WHERE id='manager-session'");return Response.json({ok:true});}
    if(path==='/restore'){await raw.exec("UPDATE sessions SET revoked_at=NULL WHERE id='manager-session'");return Response.json({ok:true});}
    if(path==='/race'){await raw.exec("INSERT INTO user_schedule_roles(business_id,user_id,role_definition_id,updated_at) VALUES('a','employee','a-Chef',1)");return Response.json({ok:true});}
    if(path==='/fail'){await raw.exec("CREATE TRIGGER fixture_role_fail BEFORE INSERT ON user_schedule_roles WHEN NEW.business_id='a' BEGIN SELECT RAISE(ABORT,'fixture failure');END");return Response.json({ok:true});}
    if(path==='/clear'){await raw.exec('DROP TRIGGER IF EXISTS fixture_role_fail');return Response.json({ok:true});}
    if(path==='/save'||path==='/all'){
      const form=new FormData();form.set('user_id','employee');form.set('restrict_to_selected',path==='/all'?'0':'1');if(path==='/save')form.append('role_ids','a-Chef');
      const result=await saveUserScheduleRoleAccess(new Request('https://fixture.example.invalid/action',{method:'POST',body:form}),manager);
      return Response.json({status:result.status||200,success:result.success||false});
    }
    if(path==='/owner-all'){
      const form=new FormData();form.set('user_id','employee');form.set('restrict_to_selected','0');
      const result=await saveUserScheduleRoleAccess(new Request('https://fixture.example.invalid/action',{method:'POST',body:form}),owner);
      return Response.json({status:result.status||200,success:result.success||false});
    }
    return Response.json({roles:(await raw.prepare("SELECT business_id,role_definition_id FROM user_schedule_roles WHERE user_id='employee' ORDER BY business_id,role_definition_id").all()).results,
      setting:await raw.prepare("SELECT restrict_to_selected,updated_at,updated_by FROM user_schedule_role_settings WHERE business_id='a' AND user_id='employee'").first(),
      audit:(await raw.prepare("SELECT actor_user_id,target_user_id FROM account_audit_logs WHERE action='employee_schedule_roles_updated' ORDER BY rowid").all()).results,
      foreignKeys:(await raw.prepare('PRAGMA foreign_key_check').all()).results});
  }};`},bundle:true,format:'esm',platform:'neutral',conditions:['workerd','node','production'],mainFields:['module','main'],target:'es2022',write:false,external:['cloudflare:workers','node:crypto'],
  plugins:[{name:'fixture-env',setup(build){build.onResolve({filter:/^\$app\/env$/},()=>({path:'env',namespace:'fixture'}));build.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const dev=false;export const browser=false;export const building=false;'}));}}]});
const runtime=new Miniflare({host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{
  config:{name:'schedule-role-runtime',compatibilityDate:config.compatibility_date,compatibilityFlags:config.compatibility_flags,
    env:{DB:{type:'d1',id:'isolated-schedule-role'}},manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:outputFiles[0].text}}}},
  dev:{outboundService:{type:'fetcher',handler:()=>{throw Error('No external requests allowed');}}}
}]});
async function request(path){const response=await runtime.dispatchFetch('https://fixture.example.invalid'+path,{method:'POST'});assert.equal(response.status,200,await response.clone().text());return response.json();}
async function paused(path,during){await request('/pause');const pending=request(path);pending.catch(()=>{});let waiting=false;for(let i=0;i<100&&!waiting;i++){waiting=(await request('/waiting')).waiting;if(!waiting)await new Promise(r=>setTimeout(r,10));}assert.equal(waiting,true);try{await during();}finally{await request('/release');}return pending;}
try{
  await request('/setup');const initial=await request('/inspect');
  assert.equal((await request('/all')).status,403);assert.deepEqual(await request('/inspect'),initial);
  assert.equal((await paused('/save',async()=>{await request('/revoke');})).status,409);assert.deepEqual(await request('/inspect'),initial);await request('/restore');
  await request('/fail');assert.equal((await request('/save')).status,503);assert.deepEqual(await request('/inspect'),initial);await request('/clear');
  assert.equal((await request('/save')).success,true);let state=await request('/inspect');
  assert.deepEqual(state.roles,[{business_id:'a',role_definition_id:'a-Chef'},{business_id:'a',role_definition_id:'a-Service'},{business_id:'b',role_definition_id:'b-Kitchen'}]);
  assert.deepEqual(state.setting,initial.setting);assert.deepEqual(state.audit,[{actor_user_id:'manager',target_user_id:'employee'}]);
  assert.equal((await request('/owner-all')).success,true);state=await request('/inspect');assert.equal(state.setting.restrict_to_selected,0);
  assert.deepEqual(state.roles,[{business_id:'b',role_definition_id:'b-Kitchen'}]);assert.equal(state.audit.length,2);assert.deepEqual(state.foreignKeys,[]);
  console.log('PASS actual Workers/D1 scoped roles preserve other departments and tenants, reject revoked sessions, roll back failures and enforce global mode');
}finally{await runtime.dispose();}