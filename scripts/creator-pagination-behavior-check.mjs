import assert from 'node:assert/strict';
import { createTestD1, loadServerModules } from './helpers/test-d1.mjs';

const test = createTestD1();
const { sqlite, db } = test;
const now = Math.floor(Date.now() / 1000);
const load = loadServerModules();
function insert(table, row) {
  const fields = Object.keys(row);
  sqlite.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`)
    .run(...Object.values(row));
}

try {
  for (const businessId of ['creator-a', 'creator-b']) {
    insert('businesses', { id: businessId, name: businessId, slug: businessId, created_at: now, updated_at: now });
    insert('users', { id: `owner-${businessId}`, email: `${businessId}@example.invalid`, email_normalized: `${businessId}@example.invalid`, created_at: now, updated_at: now });
    insert('business_users', { business_id: businessId, user_id: `owner-${businessId}`, role: 'owner', permission_template: 'owner', created_at: now, updated_at: now });
    insert('creator_category_registry', { id: `recipe-category-${businessId}`, business_id: businessId, editor_type: 'recipe', category: 'Kitchen', created_at: now });
    insert('creator_category_registry', { id: `document-category-${businessId}`, business_id: businessId, editor_type: 'document', category: 'Manuals', created_at: now });
  }

  for (let index = 0; index < 67; index++) {
    insert('recipes', {
      business_id: 'creator-a', title: `Recipe ${String(index).padStart(3, '0')}${index === 66 ? ' Needle' : ''}`,
      category: 'Kitchen', ingredients: `Ingredients ${index}`, instructions: `Instructions ${index}`, created_at: now + index
    });
  }
  insert('recipes', { business_id: 'creator-b', title: 'B private recipe', category: 'Kitchen', ingredients: 'Private', instructions: 'Private', created_at: now });

  for (let index = 0; index < 58; index++) {
    insert('documents', {
      id: `manual-a-${index}`, business_id: 'creator-a', slug: `manual-a-${index}`, title: `Manual ${String(index).padStart(3, '0')}${index === 57 ? ' Needle' : ''}`,
      section: 'Docs', category: 'Manuals', content: 'Document contents '.repeat(300), file_url: null, is_active: 1,
      created_at: now + index, updated_at: now + index
    });
  }
  insert('documents', { id: 'manual-b', business_id: 'creator-b', slug: 'manual-b', title: 'B private manual', section: 'Docs', category: 'Manuals', content: 'Private', is_active: 1, created_at: now, updated_at: now });
  for (let index = 0; index < 33; index++) {
    insert('documents', {
      id: `menu-a-${index}`, business_id: 'creator-a', slug: `menu-${index}`, title: `Menu ${String(index).padStart(3, '0')}`,
      section: 'Menu', category: 'Menu', content: 'Menu contents '.repeat(300), file_url: null, is_active: 1,
      created_at: now + index, updated_at: now + index
    });
  }

  const route = load('src/routes/admin/creator/+page.server.ts');
  const locals = businessId => ({ DB: db, businessId, userId: `owner-${businessId}`, userRole: 'admin', businessRole: 'owner', businessPermissionTemplate: 'owner' });
  const page = (businessId, query) => route.load({ locals: locals(businessId), url: new URL(`https://criminiops.com/admin/creator?${query}`) });

  const recipePage1 = await page('creator-a', 'editor=recipe&recipe_category=Kitchen');
  assert.equal(recipePage1.recipes.length, 25);
  assert.equal(recipePage1.recipeTotal, 67);
  assert.equal(recipePage1.recipePage, 1);
  const recipePage3 = await page('creator-a', 'editor=recipe&recipe_category=Kitchen&recipe_page=3');
  assert.equal(recipePage3.recipes.length, 17);
  assert.equal(recipePage3.recipePage, 3);
  assert.equal(recipePage3.recipes.at(-1).title, 'Recipe 066 Needle');
  const recipeSearch = await page('creator-a', 'editor=recipe&recipe_category=Kitchen&recipe_search=Needle');
  assert.deepEqual(recipeSearch.recipes.map(row => row.title), ['Recipe 066 Needle']);
  assert.equal(recipePage1.recipes.some(row => row.title === 'B private recipe'), false);
  const invalidPage = await page('creator-a', 'editor=recipe&recipe_category=Kitchen&recipe_page=99');
  assert.equal(invalidPage.recipePage, 3, 'Page numbers clamp to the last available page');

  const documentPage1 = await page('creator-a', 'editor=document&document_category=Manuals');
  assert.equal(documentPage1.documents.length, 25);
  assert.equal(documentPage1.documentTotal, 58);
  assert.equal(JSON.stringify(documentPage1.documents).includes('B private manual'), false);
  const documentSearch = await page('creator-a', 'editor=document&document_category=Manuals&document_search=Needle');
  assert.deepEqual(documentSearch.documents.map(row => row.title), ['Manual 057 Needle']);
  const menuPage1 = await page('creator-a', 'editor=menu');
  const menuPage2 = await page('creator-a', 'editor=menu&menu_page=2');
  assert.equal(menuPage1.documents.length, 25);
  assert.equal(menuPage1.menuTotal, 33);
  assert.equal(menuPage2.documents.length, 8);
  assert.ok(menuPage1.documents.every(row => row.category === 'Menu'));

  const disabledCreator = await route.load({
    locals: { ...locals('creator-a'), featureModes: { recipes: 'off', documents: 'off', menus: 'off' } },
    url: new URL('https://criminiops.com/admin/creator?editor=recipe&recipe_category=Kitchen')
  });
  assert.equal(disabledCreator.recipes.length, 0);
  assert.equal(disabledCreator.recipeCategory, '');
  assert.equal(disabledCreator.documentCategory, '');
  assert.equal(disabledCreator.creatorCatalog.menuTotal, 0);

  const admin = load('src/lib/server/admin.ts');
  const targets = await admin.searchAdminCreatorAttachmentTargets(db, 'creator-a', 'recipe', 'Kitchen', 'Needle', 1);
  assert.deepEqual(targets.items, [{ id: `recipe:${recipePage3.recipes.at(-1).id}`, title: 'Recipe 066 Needle' }]);
  assert.equal(targets.items.some(item => item.title === 'B private recipe'), false);
  assert.ok(targets.items.every(item => !('ingredients' in item) && !('instructions' in item)));

  const attachmentRoute = load('src/routes/admin/creator/attachment-targets/+server.ts');
  const response = await attachmentRoute.GET({
    locals: locals('creator-a'),
    url: new URL('https://criminiops.com/admin/creator/attachment-targets?type=recipe&category=Kitchen&q=Needle')
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual((await response.json()).items, targets.items);
  await assert.rejects(attachmentRoute.GET({
    locals: { ...locals('creator-a'), userRole: 'staff' },
    url: new URL('https://criminiops.com/admin/creator/attachment-targets?type=recipe&category=Kitchen')
  }), error => error.status === 303, 'Non-admins cannot use the attachment target search route');
  await assert.rejects(attachmentRoute.GET({
    locals: { ...locals('creator-a'), featureModes: { recipes: 'off' } },
    url: new URL('https://criminiops.com/admin/creator/attachment-targets?type=recipe&category=Kitchen')
  }), error => error.status === 403, 'Disabled recipe features cannot be searched as attachment targets');
  assert.equal(test.sqlite.prepare('PRAGMA foreign_key_check').all().length, 0);

  console.log('PASS Creator pagination: bounded recipe/document/menu pages, title search, page clamping, attachment lookup payload, and tenant isolation');
} finally {
  test.close();
}
