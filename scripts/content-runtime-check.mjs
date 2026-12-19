import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createTestD1 } from './helpers/test-d1.mjs';
import { pdfFixture } from './helpers/test-files.mjs';

const fixture = createTestD1();
const schema = fixture.sqlite.prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
  ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`).all().map(row => row.sql);
fixture.close();
const require = createRequire(import.meta.url);
const runtimeTools = createRequire(require.resolve('wrangler/package.json'));
const { build } = runtimeTools('esbuild');
const { Miniflare } = runtimeTools('miniflare');
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const { outputFiles } = await build({ stdin: { resolveDir: process.cwd(), sourcefile: 'content-runtime-fixture.ts', contents: `
  import {createListSection,createRecipe,updateRecipe,createDocument,deleteDocument,deleteCreatorCategory,approveWhiteboard,createTodo,saveAnnouncement,saveEmployeeSpotlight} from './src/lib/server/admin.ts';
  import {loadHomepageAnnouncement} from './src/lib/server/announcements.ts';
  import {loadEmployeeSpotlight} from './src/lib/server/employeeSpotlight.ts';
  import {actions as branding} from './src/routes/admin/app-editor/+page.server.ts';
  import {setListItemCompletion} from './src/lib/server/history.ts';
  import {POST as whiteboard} from './src/routes/api/whiteboard/+server.ts';
  import {GET as getDocumentMedia} from './src/routes/api/documents/media/[...key]/+server.ts';
  let ready=false;const removed=[];
  export default {async fetch(request,env) {
    const db=env.DB;
    if (!ready) {
      await db.batch(${JSON.stringify(schema)}.map(sql=>db.prepare(sql)));
      const now=Math.floor(Date.now()/1000);
      for (const business of ['a','b']) {
        await db.prepare('INSERT INTO businesses (id,name,slug,created_at,updated_at) VALUES (?,?,?,?,?)').bind(business,business,business,now,now).run();
        await db.prepare('INSERT INTO users (id,email,email_normalized,created_at,updated_at) VALUES (?,?,?,?,?)').bind(business,business+'@example.invalid',business+'@example.invalid',now,now).run();
        await db.prepare("INSERT INTO business_users (business_id,user_id,role,permission_template,created_at,updated_at) VALUES (?,?,'owner','owner',?,?)").bind(business,business,now,now).run();
        await db.prepare("INSERT INTO list_sections (id,business_id,domain,slug,title,created_at,updated_at) VALUES (?,?,'preplists','daily','Daily',?,?)").bind(business,business,now,now).run();
        await db.prepare("INSERT INTO list_items (id,business_id,section_id,content,created_at,updated_at) VALUES (?,?,?,'Rice',?,?)").bind(business,business,business,now,now).run();
        await db.prepare("INSERT INTO whiteboard_posts (id,business_id,content,votes,created_by,created_at,updated_at) VALUES (?,?,'Idea',0,?,?,?)").bind(business,business,business,now,now).run();
        await db.prepare("INSERT INTO whiteboard_review (post_id,business_id,status,reviewed_at) VALUES (?,?,'approved',?)").bind(business,business,now).run();
      }
      ready=true;
    }
    const body=await request.json();
    if(body.operation==='seed-document-media') {
      const now=Math.floor(Date.now()/1000);
      for (const file of ['shared','unused']) {
        const key='businesses/a/documents/'+file+'.pdf';
        await env.MEDIA.put(key,'isolated fixture');
        await db.prepare("INSERT INTO documents (id,business_id,slug,title,section,category,file_url,created_at,updated_at) VALUES (?,? ,?,?,'Docs','Docs',?,?,?)")
          .bind('source-'+file,'a','source-'+file,'Source '+file,(file==='shared'?'https://criminiops.com':'')+'/api/documents/media/'+key,now,now).run();
      }
      return Response.json({ok:true});
    }
    if(body.operation==='seed-shared-logo') {
      const now=Math.floor(Date.now()/1000),key='businesses/a/branding/shared.jpg',url='/api/documents/media/'+key;
      await env.MEDIA.put(key,'isolated logo');
      await db.prepare('UPDATE businesses SET sidebar_logo_url=? WHERE id=?').bind(url,'a').run();
      await db.prepare("INSERT INTO documents (id,business_id,slug,title,section,category,file_url,created_at,updated_at) VALUES ('shared-logo','a','shared-logo','Shared logo','Docs','Docs',?,?,?)").bind(url,now,now).run();
      return Response.json({ok:true});
    }
    if(body.operation==='inspect-shared-logo') {
      const row=await db.prepare("SELECT sidebar_logo_url FROM businesses WHERE id='a'").first();
      return Response.json({logo:row.sidebar_logo_url,object:!!(await env.MEDIA.head('businesses/a/branding/shared.jpg'))});
    }
    if(body.operation==='document-hold') {
      const now=Math.floor(Date.now()/1000);
      await db.prepare("INSERT INTO privacy_record_holds (id,scope,business_id,reason_code,created_by,created_at) VALUES ('runtime-hold','workspace','a','legal','a',?)").bind(now).run();
      return Response.json({ok:true});
    }
    if(body.operation==='release-document-hold') {
      await db.prepare("UPDATE privacy_record_holds SET released_at=? WHERE id='runtime-hold'").bind(Math.floor(Date.now()/1000)).run();
      return Response.json({ok:true});
    }
    if(body.operation==='clear-document-fixture') {
      await db.prepare('DELETE FROM documents WHERE business_id=?').bind('a').run();
      const listed=await env.MEDIA.list();
      if(listed.objects.length) await env.MEDIA.delete(listed.objects.map(item=>item.key));
      return Response.json({ok:true});
    }
    if(body.operation==='inspect-media') {
      const listed=await env.MEDIA.list();
      return Response.json({keys:listed.objects.map(item=>item.key),
        contents:listed.objects.length ? await (await env.MEDIA.get(listed.objects[0].key)).text() : null});
    }
    if(body.operation==='inspect')return Response.json({
      sections:(await db.prepare('SELECT id,domain FROM list_sections ORDER BY id').all()).results,
      items:(await db.prepare('SELECT id,is_checked FROM list_items ORDER BY id').all()).results,
      activity:(await db.prepare('SELECT COUNT(*) n FROM list_item_activity_events').first()).n,
      votes:(await db.prepare('SELECT id,votes FROM whiteboard_posts ORDER BY id').all()).results,
      voteRows:(await db.prepare('SELECT COUNT(*) n FROM whiteboard_votes').first()).n,
      recipes:(await db.prepare('SELECT title FROM recipes').all()).results,
      categories:(await db.prepare('SELECT category FROM creator_category_registry').all()).results,
      tasks:(await db.prepare('SELECT COUNT(*) n FROM todos').first()).n,
      removed,
      foreignKeys:(await db.prepare('PRAGMA foreign_key_check').all()).results
    });
    const failures={first:"CREATE TRIGGER fixture_failure BEFORE INSERT ON list_items BEGIN SELECT RAISE(ABORT,'fixture rollback'); END",
      completion:"CREATE TRIGGER fixture_failure BEFORE INSERT ON list_item_activity_events BEGIN SELECT RAISE(ABORT,'fixture rollback'); END",
      recipe:"CREATE TRIGGER fixture_failure BEFORE INSERT ON creator_category_registry BEGIN SELECT RAISE(ABORT,'fixture rollback'); END",
      vote:"CREATE TRIGGER fixture_failure BEFORE UPDATE ON whiteboard_posts BEGIN SELECT RAISE(ABORT,'fixture rollback'); END"};
    if(body.failure)await db.exec(failures[body.failure]);
    if(body.operation==='clear'){await db.exec('DROP TRIGGER fixture_failure');return Response.json({ok:true});}
    const locals={DB:db,env,businessId:'a',userId:'a',userRole:'admin',businessRole:'owner',businessPermissionTemplate:'owner',
      MEDIA_BUCKET:{async head(key){return env.MEDIA.head(key);},async delete(keys){removed.push(...(Array.isArray(keys)?keys:[keys]));return env.MEDIA.delete(keys);}}};
    if(body.operation==='tenant-boundary') {
      const now=Math.floor(Date.now()/1000);
      for(const [table,columns,values] of [
        ['announcements','id,business_id,content,updated_at',['a:homepage','b','Private B announcement',now]],
        ['announcements','id,business_id,content,updated_at',['b:homepage','b','Current B announcement',now]],
        ['employee_spotlight','id,business_id,employee_name,shoutout,updated_at',['a:homepage','b','Private B employee','Private B',now]],
        ['employee_spotlight','id,business_id,employee_name,shoutout,updated_at',['b:homepage','b','Current B employee','Current B',now]]
      ]) await db.prepare('INSERT INTO '+table+' ('+columns+') VALUES ('+values.map(()=>'?').join(',')+')').bind(...values).run();
      const before={announcementA:(await loadHomepageAnnouncement(db,'a')).content,
        announcementB:(await loadHomepageAnnouncement(db,'b')).content,
        spotlightA:(await loadEmployeeSpotlight(db,'a')).employeeName,
        spotlightB:(await loadEmployeeSpotlight(db,'b')).employeeName};
      const blockedAnnouncement=await saveAnnouncement(new Request('https://fixture.example.invalid/admin/announcements',{
        method:'POST',body:new URLSearchParams({content:'Unsafe A'})}),locals);
      const blockedSpotlight=await saveEmployeeSpotlight(new Request('https://fixture.example.invalid/admin',{
        method:'POST',body:new URLSearchParams({employee_name:'Unsafe A',shoutout:'Unsafe A'})}),locals);
      const after={announcementOwner:(await db.prepare("SELECT business_id FROM announcements WHERE id='a:homepage'").first()).business_id,
        spotlightOwner:(await db.prepare("SELECT business_id FROM employee_spotlight WHERE id='a:homepage'").first()).business_id,
        history:(await db.prepare('SELECT COUNT(*) n FROM announcement_history').first()).n};
      await db.prepare("DELETE FROM announcements WHERE id='a:homepage'").run();
      await db.prepare("DELETE FROM employee_spotlight WHERE id='a:homepage'").run();
      const normalAnnouncement=await saveAnnouncement(new Request('https://fixture.example.invalid/admin/announcements',{
        method:'POST',body:new URLSearchParams({content:'Current A announcement'})}),locals);
      const normalSpotlight=await saveEmployeeSpotlight(new Request('https://fixture.example.invalid/admin',{
        method:'POST',body:new URLSearchParams({employee_name:'Current A employee',shoutout:'Current A'})}),locals);
      return Response.json({before,blockedAnnouncement:blockedAnnouncement.status,blockedSpotlight:blockedSpotlight.status,after,
        normalAnnouncement:normalAnnouncement.success,normalSpotlight:normalSpotlight.success,
        finalA:(await loadHomepageAnnouncement(db,'a')).content,finalB:(await loadHomepageAnnouncement(db,'b')).content});
    }
    if(body.operation==='open-shared') {
      const key='businesses/a/documents/shared.pdf';
      return getDocumentMedia({params:{key},locals:{...locals,env:{...env,DOC_MEDIA:env.MEDIA}},request:new Request('https://criminiops.com/api/documents/media/'+key)});
    }
    const upload=body.operation==='upload-document';
    if(upload) locals.MEDIA_BUCKET=body.fields.failPut ? {
      async put(key,stream,options){await env.MEDIA.put(key,stream,options);throw Error('lost upload response');},
      async delete(key){return env.MEDIA.delete(key);}
    } : env.MEDIA;
    const data=upload ? new FormData() : new URLSearchParams(body.fields??{});
    if(upload){
      data.set('title',body.fields.title);data.set('category','Docs');data.set('section','Docs');
      data.set('file',new File([body.fields.bytes],body.fields.name,{type:body.fields.mime}));
    }
    const form=new Request('https://fixture.example.invalid/admin/creator',{method:'POST',body:data});
    try{
      const result=body.operation==='first'?await createListSection(form,locals)
        :body.operation==='recipe'?await createRecipe(form,locals)
        :body.operation==='missing-recipe'?await updateRecipe(form,locals)
        :body.operation==='complete'?await setListItemCompletion(db,'a','preplists','a','a','a',1)
        :body.operation==='moderate'?await approveWhiteboard(form,locals)
        :body.operation==='todo'?await createTodo(form,locals)
        :body.operation==='document'||upload?await createDocument(form,locals)
        :body.operation==='delete-document'?await deleteDocument(form,locals)
        :body.operation==='remove-logo'?await branding.save_branding({request:form,locals})
        :body.operation==='delete-category'?await deleteCreatorCategory(form,locals)
        :await whiteboard({locals,request:new Request('https://fixture.example.invalid/api/whiteboard',{method:'POST',body:JSON.stringify(body.fields)})});
      return result instanceof Response?result:Response.json(result);
    }catch{return Response.json({error:'isolated transaction failure'},{status:500});}
  }};` }, bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false,
  conditions: ['workerd', 'node', 'production'], external: ['cloudflare:workers', 'node:crypto'],
  plugins: [{ name: 'fixture-environment', setup(build) {
    build.onResolve({ filter: /^\$app\/env$/ }, () => ({ path: 'env', namespace: 'fixture' }));
    build.onResolve({ filter: /^#lib\/server\/operationalEvents\.ts$/ }, () => ({ path: 'events', namespace: 'fixture' }));
    build.onLoad({ filter: /.*/, namespace: 'fixture' }, ({path}) => ({ contents: path==='env'
      ? 'export const dev=false;export const building=false;export const browser=false;'
      : 'export async function recordOperationalEventBestEffort(){}' }));
  } }]
});
const runtime = new Miniflare({ host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{
  config:{name:'content-runtime-check',compatibilityDate:config.compatibility_date,compatibilityFlags:config.compatibility_flags,
    env:{DB:{type:'d1',id:'isolated-content-runtime'},MEDIA:{type:'r2',name:'isolated-content-media'}},manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:outputFiles[0].text}}}},
  dev:{outboundService:{type:'fetcher',handler:()=>{throw Error('Content tests must not send network requests');}}}
}]});
const dispatch=(operation,fields={},failure)=>runtime.dispatchFetch('https://fixture.example.invalid',{
  method:'POST',body:JSON.stringify({operation,fields,failure}),headers:{'content-type':'application/json'}
});
const action=async(...args)=>{const response=await dispatch(...args);assert.equal(response.status,200);return response.json();};
const inspect=()=>action('inspect');
try{
  assert.deepEqual(await action('tenant-boundary'),{
    before:{announcementA:'',announcementB:'Current B announcement',spotlightA:'',spotlightB:'Current B employee'},
    blockedAnnouncement:409,blockedSpotlight:409,after:{announcementOwner:'b',spotlightOwner:'b',history:0},
    normalAnnouncement:true,normalSpotlight:true,finalA:'Current A announcement',finalB:'Current B announcement'
  });
  console.log('PASS actual Workers/D1 announcement and spotlight reads/writes reject mismatched tenant ownership without losing normal saves');
  assert.equal((await dispatch('first',{domain:'inventory',title:'Stock',first_item:'Rice'},'first')).status,500);
  assert.equal((await inspect()).sections.length,2);await action('clear');
  assert.equal((await action('first',{domain:'inventory',title:'Stock',first_item:'Rice'})).success,true);
  assert.equal((await action('first',{domain:'inventory',title:'Stock',first_item:'Rice'})).status,400);
  assert.equal((await dispatch('complete',{},'completion')).status,500);
  assert.equal((await inspect()).items.find(row=>row.id==='a').is_checked,0);await action('clear');
  await action('complete');await action('complete');assert.equal((await inspect()).activity,1);
  const recipe={title:'Rice',category:'Kitchen',ingredients:'Rice',instructions:'Cook'};
  assert.equal((await dispatch('recipe',recipe,'recipe')).status,500);
  assert.equal((await inspect()).recipes.length,0);await action('clear');
  assert.equal((await action('recipe',recipe)).success,true);
  assert.equal((await action('missing-recipe',{...recipe,id:999,category:'Ghost'})).status,404);
  assert.deepEqual((await inspect()).categories.map(row=>row.category),['Kitchen']);
  assert.equal((await action('moderate',{id:'b'})).status,404);
  assert.equal((await dispatch('vote',{action:'upvote',id:'b'})).status,404);
  assert.equal((await dispatch('vote',{action:'upvote',id:'a'},'vote')).status,500);
  assert.equal((await inspect()).voteRows,0);await action('clear');
  await action('vote',{action:'upvote',id:'a'});assert.equal((await dispatch('vote',{action:'upvote',id:'a'})).status,409);
  assert.equal((await inspect()).votes.find(row=>row.id==='a').votes,1);
  assert.equal((await action('todo',{title:'Task',assigned_to:'b'})).status,400);
  assert.equal((await inspect()).tasks,0);assert.deepEqual((await inspect()).foreignKeys,[]);
  await action('seed-document-media');
  const legacyMedia=await dispatch('open-shared');
  assert.equal(legacyMedia.status,200);assert.equal(await legacyMedia.text(),'isolated fixture');
  for(const [title,category,file] of [['Keep','Docs','shared'],['Remove','Docs','unused'],['Shared','Other','shared']]){
    assert.equal((await action('document',{title,category,file_url:'/api/documents/media/businesses/a/documents/'+file+'.pdf'})).success,true);
  }
  await action('document-hold');
  assert.equal((await action('delete-category',{editor_type:'document',category:'Docs',delete_with_content:1})).status,409);
  assert.deepEqual((await inspect()).removed,[]);
  await action('release-document-hold');
  assert.equal((await action('delete-category',{editor_type:'document',category:'Docs',delete_with_content:1})).success,true);
  assert.deepEqual((await inspect()).removed,['businesses/a/documents/unused.pdf']);
  assert.equal((await action('document',{title:'Stale link',file_url:'/api/documents/media/businesses/a/documents/unused.pdf'})).status,409);
  assert.deepEqual((await inspect()).foreignKeys,[]);
  await action('clear-document-fixture');
  await action('seed-shared-logo');
  assert.equal((await action('remove-logo',{business_name:'a',remove_logo:'1'})).success,true);
  assert.deepEqual(await action('inspect-shared-logo'),{logo:null,object:true});
  assert.equal((await action('delete-document',{id:'shared-logo'})).success,true);
  assert.deepEqual(await action('inspect-shared-logo'),{logo:null,object:false});
  assert.deepEqual((await inspect()).foreignKeys,[]);
  console.log('PASS actual Workers/D1/R2: removing a shared logo preserves its object until the final document reference is deleted');
  const file={title:'Uploaded handbook',name:'handbook.pdf',mime:'application/pdf'};
  assert.equal((await action('upload-document',{...file,bytes:'<html>not a PDF</html>'})).status,400);
  assert.deepEqual((await action('inspect-media')).keys,[]);
  assert.equal((await action('upload-document',{...file,bytes:pdfFixture(),failPut:true})).status,503);
  assert.deepEqual((await action('inspect-media')).keys,[]);
  assert.equal((await action('upload-document',{...file,bytes:pdfFixture()})).success,true);
  const media=await action('inspect-media');
  assert.equal(media.keys.length,1);assert.equal(media.contents,pdfFixture());
  console.log('PASS actual Workers/D1/R2: valid document bytes persist; malformed uploads and lost put responses leave no object');
  console.log('PASS actual Workers/D1 content: first-item/category/completion/vote atomicity, replay guards, tenant moderation and assignment denials; no network or production data');
}finally{await runtime.dispose();}
